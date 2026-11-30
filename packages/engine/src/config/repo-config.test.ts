import { describe, expect, test } from 'bun:test';
import { defaultRepoConfig, parseRepoConfig, readRepoConfig, severityAtLeast } from './repo-config';

describe('readRepoConfig', () => {
	const reader = (files: Record<string, string>) => {
		const asked: string[] = [];
		const read = async (path: string) => {
			asked.push(path);
			return files[path] ?? null;
		};
		return { read, asked };
	};

	test('reads appwrite.review.json without looking further', async () => {
		const { read, asked } = reader({
			'appwrite.review.json': '{"language":"de"}',
			'.hansi.json': '{"language":"fr"}'
		});
		expect(await readRepoConfig(read)).toEqual({
			path: 'appwrite.review.json',
			source: '{"language":"de"}'
		});
		expect(asked).toEqual(['appwrite.review.json']);
	});

	test('falls back to .hansi.json', async () => {
		const { read } = reader({ '.hansi.json': '{"language":"fr"}' });
		expect(await readRepoConfig(read)).toEqual({
			path: '.hansi.json',
			source: '{"language":"fr"}'
		});
	});

	test('keeps an empty appwrite.review.json instead of falling back', async () => {
		const { read } = reader({ 'appwrite.review.json': '', '.hansi.json': '{"language":"fr"}' });
		expect((await readRepoConfig(read))?.path).toBe('appwrite.review.json');
	});

	test('returns null when the repository has no config', async () => {
		expect(await readRepoConfig(reader({}).read)).toBeNull();
	});
});

describe('parseRepoConfig', () => {
	test('returns defaults for a missing file', () => {
		expect(parseRepoConfig(null)).toEqual({ ok: true, config: defaultRepoConfig });
		expect(defaultRepoConfig.reviews.profile).toBe('balanced');
	});

	test('merges partial config with defaults', () => {
		const result = parseRepoConfig(
			JSON.stringify({
				$schema: 'https://hansi.codes/schema.json',
				reviews: { profile: 'strict', pathFilters: ['!docs/**'] }
			})
		);
		expect(result.ok).toBe(true);
		expect(result.config.reviews.profile).toBe('strict');
		expect(result.config.reviews.pathFilters).toEqual(['!docs/**']);
		expect(result.config.reviews.maxComments).toBe(15);
	});

	test('falls back to defaults on invalid values', () => {
		const result = parseRepoConfig('{ "reviews": { "profile": "nitpicky" } }');
		expect(result.ok).toBe(false);
		expect(result.config).toEqual(defaultRepoConfig);
	});

	test('falls back to defaults on invalid JSON', () => {
		const result = parseRepoConfig('{ "reviews": ');
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.errors[0]).toStartWith('Invalid JSON');
	});
});

test('severityAtLeast', () => {
	expect(severityAtLeast('major', 'minor')).toBe(true);
	expect(severityAtLeast('info', 'minor')).toBe(false);
});

test('verdict settings default to approving and requesting changes on major findings', () => {
	expect(defaultRepoConfig.reviews.approve).toBe(true);
	expect(defaultRepoConfig.reviews.requestChanges).toBe('major');
	const commentOnly = parseRepoConfig(
		'{ "reviews": { "requestChanges": "never", "approve": false } }'
	);
	expect(commentOnly.ok).toBe(true);
	expect(commentOnly.config.reviews.requestChanges).toBe('never');
});

test('every review gets a sandbox; the repository can add setup or turn the network off', () => {
	expect(defaultRepoConfig.sandbox).toEqual({ setup: '', network: 'public' });
	const result = parseRepoConfig('{ "sandbox": { "setup": "npm ci", "network": "none" } }');
	expect(result.ok).toBe(true);
	expect(result.config.sandbox).toEqual({ setup: 'npm ci', network: 'none' });
});
