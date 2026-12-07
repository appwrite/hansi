import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import type { EngineContext } from './context';
import { summaryMarkerFor } from './scope';
import { git } from './git';
import type { ReviewJob } from './jobs';
import { runReviewJob } from './review-job';
import { MemoryGitHub, MemoryResultsSink } from './testing';

// The review job end to end against a local git remote, the in-memory GitHub and a scripted
// model: what lands on GitHub and in Appwrite.

const usage = {
	inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
	outputTokens: { total: 20, text: 20, reasoning: 0 }
};
const toolCall = (toolName: string, input: unknown) => ({
	content: [
		{ type: 'tool-call' as const, toolCallId: toolName, toolName, input: JSON.stringify(input) }
	],
	finishReason: { unified: 'tool-calls' as const, raw: 'tool_use' },
	usage,
	warnings: []
});
const finding = {
	path: 'src/math.ts',
	startLine: 2,
	endLine: 2,
	severity: 'major',
	category: 'bug',
	title: 'Division by zero',
	body: '`b` can be 0, and the result is Infinity.'
};

let remote: string;
let baseSha: string;
let headSha: string;

beforeAll(async () => {
	remote = await mkdtemp(join(tmpdir(), 'hansi-remote-'));
	const run = (...args: string[]) => git(args, { cwd: remote });
	await run('init', '--quiet', '--initial-branch=main');
	await run('config', 'user.email', 'test@example.com');
	await run('config', 'user.name', 'Test');
	await run('config', 'uploadpack.allowFilter', 'true');
	await run('config', 'uploadpack.allowAnySHA1InWant', 'true');
	await Bun.$`mkdir -p ${join(remote, 'src')}`;
	await writeFile(join(remote, 'src/math.ts'), 'export function divide(a, b) {\n  return 0;\n}\n');
	await run('add', '.');
	await run('commit', '--quiet', '-m', 'base');
	baseSha = (await run('rev-parse', 'HEAD')).trim();
	await writeFile(
		join(remote, 'src/math.ts'),
		'export function divide(a, b) {\n  return a / b;\n}\n'
	);
	await run('commit', '--quiet', '-am', 'divide');
	headSha = (await run('rev-parse', 'HEAD')).trim();
	await run('update-ref', 'refs/pull/7/head', headSha);
	await run('checkout', '--quiet', baseSha);
});
afterAll(() => rm(remote, { recursive: true, force: true }));

function setup(models: MockLanguageModelV4[] = []) {
	const github = new MemoryGitHub({
		number: 7,
		title: 'Divide for real',
		body: '',
		author: 'octocat',
		authorAssociation: 'MEMBER',
		botOnOwnBranch: false,
		draft: false,
		state: 'open',
		merged: false,
		baseRef: 'main',
		baseSha,
		headSha,
		cloneUrl: remote
	});
	const results = new MemoryResultsSink();
	const model = new MockLanguageModelV4({
		doGenerate: async () => {
			const next = models[0];
			throw new Error(`unexpected model call${next ? '' : ' (no script left)'}`);
		}
	});
	const context: EngineContext = {
		github,
		results,
		models: { review: { model: models[0] ?? model, provider: 'mock', modelId: 'mock-1' } },
		log: { info() {}, warn() {} }
	};
	return { github, results, context };
}

const repository = {
	projectId: 'project1',
	projectInternalId: '1',
	provider: 'github' as const,
	repositoryId: 'repo1',
	installationId: 'installation1',
	providerInstallationId: '2',
	providerRepositoryId: '3',
	owner: 'acme',
	name: 'math',
	consoleUrl: 'https://cloud.appwrite.io/console',
	imagesUrl: 'https://cloud.appwrite.io'
};
const job = (overrides: Partial<ReviewJob> = {}): ReviewJob => ({
	type: 'review',
	reviewId: 'review1',
	repository,
	pullNumber: 7,
	headSha: '',
	trigger: { kind: 'opened' },
	strength: 'normal',
	...overrides
});
const first = { attempts: 1, maxAttempts: 3 };

describe('runReviewJob', () => {
	test('posts the summary comment, a review linking to it, and a check run that follows the verdict', async () => {
		const model = new MockLanguageModelV4({
			doGenerate: [
				toolCall('submit_review', {
					summary: 'Divides for real.',
					findings: [finding],
					tier: 'B',
					walkthrough: [{ path: 'src/math.ts', change: 'Returns a / b.' }]
				}),
				toolCall('submit_verdicts', {
					verdicts: [{ id: 'F1', keep: true, reason: 'b is not checked' }]
				})
			]
		});
		const { github, results, context } = setup([model]);
		github.patches = [
			{
				path: 'src/math.ts',
				patch:
					'@@ -1,3 +1,3 @@\n export function divide(a, b) {\n-  return 0;\n+  return a / b;\n }'
			}
		];
		results.queue({ id: 'review1' });

		await runReviewJob(job(), context, first);

		const summary = github.summary();
		expect(summary).toStartWith(summaryMarkerFor('repo1'));
		expect(summary).toContain('Divides for real.');
		// The status images come from the Console, as in Appwrite's Sites and Functions comments.
		expect(summary).toContain(
			'srcset="https://cloud.appwrite.io/images/vcs/status-ready-dark.png"'
		);
		expect(summary).toContain('_Reviewed_');
		expect(summary).toContain('<code>@hansi review</code>');
		expect(summary).not.toContain('appwrite-hansi:status');

		expect(github.reviews).toHaveLength(1);
		const [review] = github.reviews;
		expect(review?.event).toBe('REQUEST_CHANGES');
		expect(review?.commitId).toBe(headSha);
		expect(review?.body).toContain('#issuecomment-');
		expect(review?.comments.map((c) => [c.path, c.line])).toEqual([['src/math.ts', 2]]);

		const [check] = github.checkRuns;
		expect(check?.name).toBe('Appwrite');
		expect(check?.outputs[0]?.title).toBe('Checking out the pull request');
		expect(check?.conclusion).toBe('failure');
		expect(check?.title).toStartWith('Tier B: ');
		expect(check?.detailsUrl).toBe(
			'https://cloud.appwrite.io/console/projects/project1/reviews/review1'
		);

		const stored = results.review('review1');
		expect(stored?.status).toBe('completed');
		expect(stored?.verdict).toBe('request_changes');
		expect(stored?.walkthrough).toEqual([{ path: 'src/math.ts', change: 'Returns a / b.' }]);
		const posted = results.findings.filter((f) => f.status === 'posted');
		expect(posted.map((f) => f.title)).toEqual(['Division by zero']);
		expect(posted[0]?.providerCommentId).toBe(github.reviewComments[0]!.id);
		expect(results.usage.map((u) => u.role)).toEqual(['review', 'verify']);
		expect(results.events.some((e) => e.type === 'review.posted')).toBe(true);
	});

	test('writes the trace while the review runs, so the Console can follow it live', async () => {
		let seenWhileRunning: string[] = [];
		const { github, results, context } = setup();
		const model = new MockLanguageModelV4({
			doGenerate: async () => {
				seenWhileRunning = results.events.map((e) => e.type);
				return toolCall('submit_review', {
					summary: 'Divides for real.',
					findings: [],
					tier: 'A',
					walkthrough: []
				});
			}
		});
		context.models = { review: { model, provider: 'mock', modelId: 'mock-1' } };
		github.patches = [
			{
				path: 'src/math.ts',
				patch:
					'@@ -1,3 +1,3 @@\n export function divide(a, b) {\n-  return 0;\n+  return a / b;\n }'
			}
		];
		results.queue({ id: 'review1' });

		await runReviewJob(job(), context, first);

		expect(seenWhileRunning).toContain('review.mode');
		expect(results.review('review1')?.status).toBe('completed');
	});

	test('a push that changes nothing after the blocking finding settled stops blocking the PR', async () => {
		const model = new MockLanguageModelV4({
			doGenerate: [
				toolCall('submit_review', {
					summary: 'Divides for real.',
					findings: [finding],
					tier: 'B',
					tier_reason: 'Division by zero is not handled.',
					walkthrough: [{ path: 'src/math.ts', change: 'Returns a / b.' }]
				}),
				toolCall('submit_verdicts', {
					verdicts: [{ id: 'F1', keep: true, reason: 'b is not checked' }]
				})
			]
		});
		const { github, results, context } = setup([model]);
		github.patches = [
			{
				path: 'src/math.ts',
				patch:
					'@@ -1,3 +1,3 @@\n export function divide(a, b) {\n-  return 0;\n+  return a / b;\n }'
			}
		];
		results.queue({ id: 'review1' });
		await runReviewJob(job(), context, first);
		expect(github.reviews[0]?.state).toBe('CHANGES_REQUESTED');
		expect(github.checkRuns[0]?.conclusion).toBe('failure');

		// A maintainer resolves the thread, then an empty commit re-runs the review.
		const run = (...args: string[]) => git(args, { cwd: remote });
		const rerun = (
			await run('commit-tree', `${headSha}^{tree}`, '-p', headSha, '-m', 're-run review')
		).trim();
		await run('update-ref', 'refs/pull/7/head', rerun);
		try {
			github.writers.add('maintainer');
			const root = github.reviewComments[0]!.id;
			github.resolved.add(root);
			github.resolvedBy.set(root, 'maintainer');
			github.pullRequest = { ...github.pullRequest, headSha: rerun };
			results.queue({ id: 'review2', trigger: 'synchronize' });

			await runReviewJob(
				job({ reviewId: 'review2', headSha: rerun, trigger: { kind: 'synchronize' } }),
				context,
				first
			);
		} finally {
			await run('update-ref', 'refs/pull/7/head', headSha);
		}

		expect(results.events.some((e) => e.type === 'review.merge_only')).toBe(true);
		const check = github.checkRuns.at(-1);
		expect(check?.conclusion).toBe('neutral');
		expect(check?.title).toStartWith('Tier S: ');
		expect(github.summary()).toContain('🟢 **S** · Ready to merge');
		expect(github.reviews[0]?.state).toBe('DISMISSED');
		expect(results.review('review2')).toMatchObject({ tier: 'S', verdict: 'comment' });
	});

	test('a push that reverts a file the stale review saw still gets a verdict', async () => {
		// The first commit edits a test file too; the head moves to a commit that reverts that edit
		// while the review runs, so the review of the first commit holds its approval back.
		const run = (...args: string[]) => git(args, { cwd: remote });
		await run('checkout', '--quiet', headSha);
		await writeFile(join(remote, 'src/math.test.ts'), 'test("divides", () => {});\n');
		await run('add', '.');
		await run('commit', '--quiet', '-m', 'add a test');
		const touched = (await run('rev-parse', 'HEAD')).trim();
		await run('rm', '--quiet', 'src/math.test.ts');
		await run('commit', '--quiet', '-m', 'drop the test');
		const reverted = (await run('rev-parse', 'HEAD')).trim();
		await run('checkout', '--quiet', baseSha);

		const approve = () =>
			toolCall('submit_review', {
				summary: 'Divides for real.',
				findings: [],
				tier: 'S',
				walkthrough: [{ path: 'src/math.ts', change: 'Returns a / b.' }]
			});
		const model = new MockLanguageModelV4({ doGenerate: [approve(), approve()] });
		const { github, results, context } = setup([model]);
		const mathPatch = {
			path: 'src/math.ts',
			patch: '@@ -1,3 +1,3 @@\n export function divide(a, b) {\n-  return 0;\n+  return a / b;\n }'
		};
		github.patches = [mathPatch, { path: 'src/math.test.ts', patch: '@@ -0,0 +1 @@\n+test' }];
		github.pullRequest = { ...github.pullRequest, headSha: touched };
		github.writers.add('octocat');
		try {
			await run('update-ref', 'refs/pull/7/head', touched);
			github.nextHeads.push(touched, reverted);
			results.queue({ id: 'review1' });
			await runReviewJob(job(), context, first);
			expect(results.review('review1')).toMatchObject({ headSha: touched, verdict: 'comment' });
			expect(github.reviews).toHaveLength(0);

			await run('update-ref', 'refs/pull/7/head', reverted);
			github.patches = [mathPatch];
			results.queue({ id: 'review2', trigger: 'synchronize' });
			await runReviewJob(
				job({ reviewId: 'review2', headSha: reverted, trigger: { kind: 'synchronize' } }),
				context,
				first
			);
		} finally {
			await run('update-ref', 'refs/pull/7/head', headSha);
		}

		expect(results.events.some((e) => e.type === 'review.widened')).toBe(true);
		expect(results.review('review2')).toMatchObject({
			status: 'completed',
			headSha: reverted,
			tier: 'S',
			verdict: 'approve'
		});
		expect(github.reviews.at(-1)).toMatchObject({ event: 'APPROVE', commitId: reverted });
		expect(github.checkRuns.at(-1)?.conclusion).toBe('success');
		expect(github.summary()).not.toContain('Newer commits exist');
	});

	test("hansi.codes' comments on the same pull request are left alone", async () => {
		const model = new MockLanguageModelV4({
			doGenerate: [
				toolCall('submit_review', { summary: 'Divides for real.', findings: [], tier: 'S' })
			]
		});
		const { github, results, context } = setup([model]);
		const theirs =
			'<!-- hans:summary -->\n\n<!-- hans:status -->\n> Reviewing\n<!-- /hans:status -->';
		github.issueComments.push({ id: '1', author: 'hansi-codes[bot]', isBot: true, body: theirs });
		results.queue({ id: 'review1' });

		await runReviewJob(job(), context, first);

		expect(github.issueComments[0]?.body).toBe(theirs);
		expect(github.issueComments).toHaveLength(2);
		expect(github.summary()).toContain('Divides for real.');
	});

	test('a mention of a closed pull request reacts and says why it is skipped', async () => {
		const { github, results, context } = setup();
		github.pullRequest = { ...github.pullRequest, state: 'closed', merged: true };
		results.queue({ id: 'review1', trigger: 'mention' });

		await runReviewJob(
			job({ trigger: { kind: 'mention', comment: { id: '55', kind: 'issue' } } }),
			context,
			first
		);

		expect(github.reactions).toEqual([{ id: '55', kind: 'issue' }]);
		expect(github.finishedReactions).toEqual([{ id: '55', kind: 'issue' }]);
		expect(github.issueComments.map((c) => c.body)).toEqual([
			"This pull request is merged, so Hansi doesn't review it anymore."
		]);
		expect(results.review('review1')?.status).toBe('skipped');
		expect(github.checkRuns).toHaveLength(0);
	});

	test('a push of a commit that is already reviewed is skipped quietly', async () => {
		const { github, results, context } = setup();
		results.queue({ id: 'earlier', status: 'completed', headSha, completedAt: '2026-10-01' });
		results.queue({ id: 'review1', trigger: 'synchronize' });

		await runReviewJob(job({ trigger: { kind: 'synchronize' } }), context, first);

		expect(results.review('review1')?.status).toBe('skipped');
		expect(results.review('review1')?.headSha).toBe(headSha);
		expect(github.issueComments).toHaveLength(0);
	});

	test('a superseded review does nothing', async () => {
		const { github, results, context } = setup();
		results.queue({ id: 'review1', status: 'superseded' });

		await runReviewJob(job(), context, first);

		expect(github.checkRuns).toHaveLength(0);
		expect(results.skipped).toHaveLength(0);
	});

	test('a failure settles the check run without quoting the error', async () => {
		const failing = new MockLanguageModelV4({
			doGenerate: async () => {
				throw new Error('provider exploded with secret details');
			}
		});
		const { github, results, context } = setup([failing]);
		results.queue({ id: 'review1' });

		await expect(runReviewJob(job(), context, { attempts: 3, maxAttempts: 3 })).rejects.toThrow();

		const [check] = github.checkRuns;
		expect(check?.status).toBe('completed');
		expect(check?.conclusion).toBe('neutral');
		expect(check?.title).toBe('Review failed');
		expect(check?.summary).toBe('The review did not finish.');
	});

	describe('when the provider refuses the review', () => {
		const unprocessable = (message: string) => Object.assign(new Error(message), { status: 422 });
		/** Reviews the division-by-zero pull request with a provider that refuses some submissions. */
		async function review(refuse: (input: { event: string; comments: unknown[] }) => Error | null) {
			const model = new MockLanguageModelV4({
				doGenerate: [
					toolCall('submit_review', {
						summary: 'Divides for real.',
						findings: [finding],
						tier: 'B'
					}),
					toolCall('submit_verdicts', {
						verdicts: [{ id: 'F1', keep: true, reason: 'b is not checked' }]
					})
				]
			});
			const { github, results, context } = setup([model]);
			github.patches = [
				{
					path: 'src/math.ts',
					patch:
						'@@ -1,3 +1,3 @@\n export function divide(a, b) {\n-  return 0;\n+  return a / b;\n }'
				}
			];
			results.queue({ id: 'review1' });
			const create = github.createReview.bind(github);
			const events: string[] = [];
			github.createReview = async (input) => {
				events.push(input.event);
				const error = refuse(input);
				if (error) throw error;
				return create(input);
			};
			const outcome = await runReviewJob(job(), context, first).then(
				() => null,
				(error: unknown) => error
			);
			return { github, results, events, outcome };
		}

		test("on the reviewer's own pull request, posts the inline comments as a comment", async () => {
			const { github, results, events } = await review(({ event }) =>
				event === 'COMMENT' ? null : unprocessable('reject your own pull is not allowed')
			);

			expect(events).toEqual(['REQUEST_CHANGES', 'COMMENT']);
			const [posted] = github.reviews;
			expect(posted?.event).toBe('COMMENT');
			expect(posted?.comments.map((c) => [c.path, c.line])).toEqual([['src/math.ts', 2]]);
			const [stored] = results.findings.filter((f) => f.status === 'posted');
			expect(stored?.providerCommentId).toBe(github.reviewComments[0]!.id);
		});

		test('with a comment the provider cannot place, still requests changes from the body', async () => {
			const { github, events } = await review(({ comments }) =>
				comments.length > 0 ? unprocessable('position is invalid') : null
			);

			expect(events).toEqual(['REQUEST_CHANGES', 'COMMENT', 'REQUEST_CHANGES']);
			const [posted] = github.reviews;
			expect(posted?.event).toBe('REQUEST_CHANGES');
			expect(posted?.comments).toEqual([]);
			expect(posted?.body).toContain('Division by zero');
		});

		test('any other error is not retried', async () => {
			const { github, events, outcome } = await review(() =>
				Object.assign(new Error('forbidden'), { status: 403 })
			);

			expect(events).toEqual(['REQUEST_CHANGES']);
			expect(github.reviews).toHaveLength(0);
			expect(outcome).toBeInstanceOf(Error);
		});
	});
});
