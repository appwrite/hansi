import { expect, test } from 'bun:test';
import { tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { z } from 'zod';
import { runToSubmission } from './agent-loop';
import { cachedPrompt } from './model-call';
import type { ReviewModel } from './review';

const usage = {
	inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
	outputTokens: { total: 20, text: 20, reasoning: 0 }
};
const call = (toolName: string, input: unknown, id: string) => ({
	content: [{ type: 'tool-call' as const, toolCallId: id, toolName, input: JSON.stringify(input) }],
	finishReason: { unified: 'tool-calls' as const, raw: 'tool_use' },
	usage,
	warnings: []
});

async function run(provider: string, modelId: string) {
	const mock = new MockLanguageModelV4({
		doGenerate: [
			call('read', { path: 'a.ts' }, 'r1'),
			call('read', { path: 'b.ts' }, 'r2'),
			call('submit', { ok: true }, 's1')
		]
	});
	const model = { provider, modelId, model: mock } as unknown as ReviewModel;
	await runToSubmission('submit', 10, model, {
		instructions: 'Review.',
		prompt: cachedPrompt(model, 'The diff.'),
		tools: {
			read: tool({
				inputSchema: z.object({ path: z.string() }),
				execute: async ({ path }) => `contents of ${path}`
			}),
			submit: tool({ inputSchema: z.object({ ok: z.boolean() }) })
		}
	});
	// Which messages of each step's prompt carry a cache point, by role.
	return mock.doGenerateCalls.map((options) =>
		options.prompt.flatMap((message) => (message.providerOptions ? [message.role] : []))
	);
}

test('each step caches the conversation up to its last message', async () => {
	const points = await run('amazon-bedrock', 'global.anthropic.claude-haiku-5-5');
	// The prompt stays cached, and the point after it moves to the newest tool result, so the
	// tool results of earlier steps are read from the cache instead of paid in full again.
	expect(points).toEqual([['user'], ['user', 'tool'], ['user', 'tool']]);
});

test('the moving cache point is never more than one on top of the prompt', async () => {
	const points = await run('anthropic', 'claude-haiku-5-5');
	expect(points.every((step) => step.length <= 2)).toBe(true);
});

test('providers that cache on their own get no cache points', async () => {
	const points = await run('openai', 'gpt-6-luna');
	expect(points).toEqual([[], [], []]);
});
