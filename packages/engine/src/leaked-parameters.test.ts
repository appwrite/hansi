import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { rejectingLeakedArguments, submittedInput } from './leaked-parameters';

const schema = z.object({
	summary: z.string(),
	findings: z.array(z.object({ title: z.string() })),
	walkthrough: z
		.array(z.object({ path: z.string(), change: z.string() }))
		.nullish()
		.transform((entries) => entries ?? []),
	latest_changes: z.string().optional()
});

const call = (input: unknown, invalid?: boolean) => ({
	toolName: 'submit_review',
	input,
	...(invalid && { invalid })
});

describe('submittedInput', () => {
	test('moves a walkthrough leaked into the summary, as Claude Haiku sent it', () => {
		// From a production review of appwrite/appwrite#16426.
		const summary =
			'Bumps the console image\'s transitive `glob` override from ^14.0.2 to ^14.0.6. No application code changes.</summary>\n<parameter name="walkthrough">[{"path":"apps/console/package.json","change":"Raises the glob override."},{"path":"apps/console/bun.lock","change":"Updates the lock entries."}]';

		const submitted = submittedInput([call({ summary, findings: [] })], 'submit_review', schema);

		expect(submitted).toEqual({
			summary:
				"Bumps the console image's transitive `glob` override from ^14.0.2 to ^14.0.6. No application code changes.",
			findings: [],
			walkthrough: [
				{ path: 'apps/console/package.json', change: 'Raises the glob override.' },
				{ path: 'apps/console/bun.lock', change: 'Updates the lock entries.' }
			]
		});
	});

	test('recovers several leaked arguments, with closing tags', () => {
		const summary =
			'Adds X.</summary>\n<parameter name="walkthrough">[{"path":"a.ts","change":"New."}]</parameter>\n<parameter name="latest_changes">Renames Y.</parameter>';

		const submitted = submittedInput([call({ summary, findings: [] })], 'submit_review', schema);

		expect(submitted?.summary).toBe('Adds X.');
		expect(submitted?.walkthrough).toEqual([{ path: 'a.ts', change: 'New.' }]);
		expect(submitted?.latest_changes).toBe('Renames Y.');
	});

	test('recovers a call the SDK rejected because a required argument leaked', () => {
		const summary = 'Adds X.</summary>\n<parameter name="findings">[{"title":"Bug"}]';

		const submitted = submittedInput([call({ summary }, true)], 'submit_review', schema);

		expect(submitted?.summary).toBe('Adds X.');
		expect(submitted?.findings).toEqual([{ title: 'Bug' }]);
	});

	test('keeps the argument the model sent over a leaked copy', () => {
		const summary =
			'Adds X.</summary>\n<parameter name="walkthrough">[{"path":"b.ts","change":"Leaked."}]';
		const walkthrough = [{ path: 'a.ts', change: 'Sent.' }];

		const submitted = submittedInput(
			[call({ summary, findings: [], walkthrough })],
			'submit_review',
			schema
		);

		expect(submitted?.summary).toBe('Adds X.');
		expect(submitted?.walkthrough).toEqual(walkthrough);
	});

	test('decodes an array argument sent as a JSON string', () => {
		const submitted = submittedInput(
			[
				call(
					{ summary: 'Adds X.', findings: '[]', walkthrough: '[{"path":"a.ts","change":"New."}]' },
					true
				)
			],
			'submit_review',
			schema
		);

		expect(submitted?.findings).toEqual([]);
		expect(submitted?.walkthrough).toEqual([{ path: 'a.ts', change: 'New.' }]);
	});

	test('strips the markup when the leaked value cannot be read', () => {
		const summary = 'Adds X.</summary>\n<parameter name="walkthrough">[{"path": broken';

		const submitted = submittedInput([call({ summary, findings: [] })], 'submit_review', schema);

		expect(submitted?.summary).toBe('Adds X.');
		expect(submitted?.walkthrough).toEqual([]);
	});

	test('leaves a quoted tag of one of the tool arguments whole', () => {
		const summary = 'Handles a leaked `<parameter name="walkthrough">` in the summary.';

		const submitted = submittedInput([call({ summary, findings: [] })], 'submit_review', schema);

		expect(submitted?.summary).toBe(summary);
		expect(rejectingLeakedArguments(schema).safeParse({ summary, findings: [] }).success).toBe(
			true
		);
	});

	test('leaves markup that names no argument of the tool', () => {
		const summary = 'Documents the `<parameter name="model">` tag of the tool-call format.';

		const submitted = submittedInput([call({ summary, findings: [] })], 'submit_review', schema);

		expect(submitted?.summary).toBe(summary);
	});

	test('takes the newest call that matches, and null when none does', () => {
		const calls = [
			call({ summary: 'First.', findings: [] }),
			call({ summary: 'Second.', findings: [] })
		];

		expect(submittedInput(calls, 'submit_review', schema)?.summary).toBe('Second.');
		expect(submittedInput([call({ findings: [] }, true)], 'submit_review', schema)).toBeNull();
		expect(submittedInput(calls, 'submit_verdicts', schema)).toBeNull();
	});
});

describe('rejectingLeakedArguments', () => {
	const strict = rejectingLeakedArguments(schema);

	test('rejects an argument written into another one, naming both', () => {
		const result = strict.safeParse({
			summary: 'Adds X.</summary>\n<parameter name="walkthrough">[]',
			findings: []
		});

		expect(result.success).toBe(false);
		expect(result.error?.issues[0]?.path).toEqual(['summary']);
		expect(result.error?.issues[0]?.message).toContain('the walkthrough argument');
	});

	test('accepts text that quotes markup naming no argument', () => {
		const summary = 'Documents the `<parameter name="model">` tag.';

		expect(strict.safeParse({ summary, findings: [] }).success).toBe(true);
	});

	test('still lets submittedInput repair a rejected call', () => {
		const summary =
			'Adds X.</summary>\n<parameter name="walkthrough">[{"path":"a.ts","change":"New."}]';

		const submitted = submittedInput(
			[call({ summary, findings: [] }, true)],
			'submit_review',
			strict
		);

		expect(submitted?.summary).toBe('Adds X.');
		expect(submitted?.walkthrough).toEqual([{ path: 'a.ts', change: 'New.' }]);
	});
});
