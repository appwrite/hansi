import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogle } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createXai } from '@ai-sdk/xai';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import {
	reasoningEfforts,
	type EngineContext,
	type ReasoningEffort,
	type ReviewModel,
	type Strength
} from '@hansi/engine';
import type { Env } from './env';

/** The variables models are built from, so tools outside the service (the eval) can build them. */
export type ModelEnv = Pick<
	Env,
	| 'HANSI_AI_SECRET'
	| 'HANSI_AI_REGION'
	| 'HANSI_AI_BASE_URL'
	| 'HANSI_REVIEW_MODEL'
	| 'HANSI_VERIFY_MODEL'
	| 'HANSI_REVIEW_REASONING'
	| 'HANSI_VERIFY_REASONING'
	| 'HANSI_MAX_OUTPUT_TOKENS'
	| 'HANSI_BASIC_REVIEW_MODEL'
	| 'HANSI_BASIC_VERIFY_MODEL'
	| 'HANSI_EXPERT_REVIEW_MODEL'
	| 'HANSI_EXPERT_VERIFY_MODEL'
>;

// Model ids name their provider, as `provider:model` (`bedrock:global.anthropic.claude-…`).
// Both models use one provider and one credential, `HANSI_AI_SECRET`, the way Appwrite will hand
// one over once it serves model keys.

export const providerIds = [
	'openai',
	'anthropic',
	'xai',
	'google',
	'openrouter',
	'bedrock',
	'openai-compatible'
] as const;
export type ProviderId = (typeof providerIds)[number];

export function isProviderId(id: string): id is ProviderId {
	return (providerIds as readonly string[]).includes(id);
}

/** Splits `provider:model` on its first colon: Bedrock and Ollama model ids have their own. */
export function parseModelId(id: string): { provider: string; model: string } {
	const separator = id.indexOf(':');
	return separator === -1
		? { provider: '', model: id }
		: { provider: id.slice(0, separator), model: id.slice(separator + 1) };
}

/** The AI SDK's reasoning levels. Unset leaves the provider's default. */
export { reasoningEfforts, type ReasoningEffort };

export type BedrockAuth =
	{ apiKey: string } | { accessKeyId: string; secretAccessKey: string; sessionToken?: string };

/**
 * A Bedrock API key, or an IAM key pair written as `ACCESS_KEY_ID:SECRET_ACCESS_KEY[:SESSION_TOKEN]`,
 * told apart by the access key's AKIA (long-term) or ASIA (temporary) prefix.
 */
export function parseBedrockSecret(secret: string): BedrockAuth {
	const value = secret.trim();
	const [accessKeyId, secretAccessKey, ...session] = value.split(':');
	const iam = accessKeyId?.startsWith('AKIA') || accessKeyId?.startsWith('ASIA');
	if (!iam || !secretAccessKey) return { apiKey: value };
	const sessionToken = session.join(':');
	return { accessKeyId: accessKeyId!, secretAccessKey, ...(sessionToken && { sessionToken }) };
}

/** The variables the provider still needs, or none when it is ready. */
export function missingConfig(
	provider: ProviderId,
	env: Pick<Env, 'HANSI_AI_SECRET' | 'HANSI_AI_REGION' | 'HANSI_AI_BASE_URL'>
): string[] {
	switch (provider) {
		case 'bedrock':
			return [
				...(env.HANSI_AI_SECRET ? [] : ['HANSI_AI_SECRET']),
				...(env.HANSI_AI_REGION ? [] : ['HANSI_AI_REGION'])
			];
		case 'openai-compatible':
			// Local servers often take no key.
			return env.HANSI_AI_BASE_URL ? [] : ['HANSI_AI_BASE_URL'];
		default:
			return env.HANSI_AI_SECRET ? [] : ['HANSI_AI_SECRET'];
	}
}

/**
 * The provider's model with the credential from the environment, named the way hansi.codes names
 * it: the engine reads the provider for prompt caching and the reasoning setting.
 */
export function createReviewModel(
	env: ModelEnv,
	id: string,
	reasoning?: ReasoningEffort
): ReviewModel {
	const { provider, model } = parseModelId(id);
	return {
		model: providerModel(env, id),
		provider: provider === 'bedrock' ? 'amazon-bedrock' : provider,
		modelId: model,
		reasoningEffort: reasoning ?? null,
		maxOutputTokens: env.HANSI_MAX_OUTPUT_TOKENS
	};
}

function providerModel(env: ModelEnv, id: string) {
	const { provider, model } = parseModelId(id);
	const apiKey = env.HANSI_AI_SECRET;
	const baseURL = env.HANSI_AI_BASE_URL;

	switch (provider as ProviderId) {
		case 'openai':
			return createOpenAI({ apiKey, baseURL })(model);
		case 'anthropic':
			return createAnthropic({ apiKey, baseURL })(model);
		case 'xai':
			return createXai({ apiKey, baseURL })(model);
		case 'google':
			return createGoogle({ apiKey, baseURL })(model);
		case 'openrouter':
			return createOpenRouter({ apiKey, baseURL })(model);
		case 'bedrock':
			return createAmazonBedrock({
				region: env.HANSI_AI_REGION,
				baseURL,
				...parseBedrockSecret(apiKey ?? '')
			})(model);
		case 'openai-compatible':
			return createOpenAICompatible({ name: 'openai-compatible', apiKey, baseURL: baseURL! })(
				model
			);
	}
}

export function createModels(env: ModelEnv): EngineContext['models'] {
	return modelsFor(env, {
		review: env.HANSI_REVIEW_MODEL,
		verify: env.HANSI_VERIFY_MODEL,
		reviewReasoning: env.HANSI_REVIEW_REASONING,
		verifyReasoning: env.HANSI_VERIFY_REASONING
	});
}

/** What a review at one strength runs with. */
export interface StrengthConfig {
	models: EngineContext['models'];
	/** Whether the reviewer may hand parts of the review to subagents that run in parallel. */
	subagents: boolean;
	/** Whether the agents may run commands in a sandbox, when the service has sandboxes. */
	sandboxes: boolean;
}

/**
 * Every strength's models, subagents and sandboxes. Only the models are configured, since their
 * ids depend on the provider; the rest is what the strength is:
 * - basic: cheaper models that only read the code, without a sandbox;
 * - normal: the default models, with a sandbox;
 * - expert: stronger models, with a sandbox and subagents.
 * A strength without a review model of its own reviews with the normal models, so an Appwrite
 * that sends strengths works before they are configured. Every strength reasons as normal does.
 */
export function createStrengths(env: ModelEnv): Record<Strength, StrengthConfig> {
	const normal = createModels(env);
	const models = (review: string | undefined, verify: string | undefined) =>
		review
			? modelsFor(env, {
					review,
					verify,
					reviewReasoning: env.HANSI_REVIEW_REASONING,
					verifyReasoning: env.HANSI_VERIFY_REASONING
				})
			: normal;
	return {
		basic: {
			models: models(env.HANSI_BASIC_REVIEW_MODEL, env.HANSI_BASIC_VERIFY_MODEL),
			subagents: false,
			sandboxes: false
		},
		normal: { models: normal, subagents: false, sandboxes: true },
		expert: {
			models: models(env.HANSI_EXPERT_REVIEW_MODEL, env.HANSI_EXPERT_VERIFY_MODEL),
			subagents: true,
			sandboxes: true
		}
	};
}

/** Without a verify model or reasoning of its own, the engine verifies with the review model. */
function modelsFor(
	env: ModelEnv,
	ids: {
		review: string;
		verify?: string;
		reviewReasoning?: ReasoningEffort;
		verifyReasoning?: ReasoningEffort;
	}
): EngineContext['models'] {
	return {
		review: createReviewModel(env, ids.review, ids.reviewReasoning),
		verify:
			ids.verify || ids.verifyReasoning
				? createReviewModel(
						env,
						ids.verify ?? ids.review,
						ids.verifyReasoning ?? ids.reviewReasoning
					)
				: undefined
	};
}
