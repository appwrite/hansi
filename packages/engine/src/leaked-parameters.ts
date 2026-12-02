import type { z } from 'zod';

const OPEN = '<parameter name="';
const CLOSE = '</parameter>';

/**
 * Rejects a submission whose text carries another argument in tool-call markup.
 *
 * The SDK hands the model the validation error and the loop goes on, so the model submits again
 * with each argument in its own field: the leak never reaches the pull request. The error names
 * the argument that leaked so the model knows what to move.
 */
export function rejectingLeakedArguments<T extends z.ZodObject>(schema: T): T {
	const names = new Set(Object.keys(schema.shape));
	return schema.superRefine((value, ctx) => {
		for (const [key, text] of Object.entries(value as Record<string, unknown>)) {
			if (typeof text !== 'string') continue;
			const leaked = splitLeaked(text, key, names).leaked.map(([name]) => name);
			if (leaked.length === 0) continue;
			ctx.addIssue({
				code: 'custom',
				path: [key],
				message: `${key} contains tool-call markup and the ${leaked.join(', ')} argument. Submit again with ${key} as plain text only and ${leaked.join(', ')} as its own argument${leaked.length > 1 ? 's' : ''}, in JSON.`
			});
		}
	}) as T;
}

/**
 * Reads a submission tool call, repairing arguments the model wrote into another argument's text.
 *
 * Claude Haiku sometimes closes a string argument with its own tool-call markup and writes the
 * next arguments inside it, so `summary` arrives as
 * `Adds X.</summary>\n<parameter name="walkthrough">[{"path":…}]` and `walkthrough` is missing.
 * The summary then shows that markup and raw JSON on the pull request. It also sometimes sends an
 * array or object argument as a JSON string.
 *
 * `rejectingLeakedArguments` makes the model submit such a call again; this is the fallback for a
 * model that runs out of steps first. Calls are tried newest first, valid or not, so a call the
 * SDK rejected only because an argument leaked into another one is recovered. For each, the input is tried repaired (leaked arguments
 * moved to their own field and JSON strings decoded), then only stripped of the markup, then as
 * sent, and the first that matches the schema wins. Returns null when no call matches.
 */
export function submittedInput<T extends z.ZodObject>(
	calls: { toolName: string; input: unknown }[],
	toolName: string,
	schema: T
): z.output<T> | null {
	const names = new Set(Object.keys(schema.shape));
	for (const call of calls.toReversed()) {
		if (call.toolName !== toolName) continue;
		const input = decodeInput(call.input);
		const candidates = [
			repair(input, names, { move: true, decode: true }),
			repair(input, names, { move: true, decode: false }),
			repair(input, names, { move: false, decode: false }),
			input
		];
		for (const candidate of candidates) {
			const parsed = schema.safeParse(candidate);
			if (parsed.success) return parsed.data;
		}
	}
	return null;
}

/** A call the SDK could not parse may carry its input as the raw JSON text. */
function decodeInput(input: unknown): unknown {
	if (typeof input !== 'string') return input;
	try {
		return JSON.parse(input);
	} catch {
		return input;
	}
}

function repair(
	input: unknown,
	names: Set<string>,
	options: { move: boolean; decode: boolean }
): unknown {
	if (!isRecord(input)) return input;
	const output: Record<string, unknown> = { ...input };
	const leaked = new Map<string, string>();
	for (const [key, value] of Object.entries(input)) {
		if (typeof value !== 'string') continue;
		const split = splitLeaked(value, key, names);
		output[key] = split.text;
		for (const [name, raw] of split.leaked) {
			if (!leaked.has(name)) leaked.set(name, raw);
		}
	}
	if (options.move) {
		for (const [name, raw] of leaked) {
			if (isEmpty(output[name])) output[name] = parseJson(raw) ?? raw;
		}
	}
	if (options.decode) {
		for (const [key, value] of Object.entries(output)) {
			if (typeof value !== 'string') continue;
			const trimmed = value.trim();
			if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) continue;
			const parsed = parseJson(trimmed);
			if (parsed !== null && typeof parsed === 'object') output[key] = parsed;
		}
	}
	return output;
}

/**
 * Splits `text` at the first `<parameter name="…">` that names one of the tool's arguments and
 * follows a closing tag: `</key>` for this argument or `</parameter>`. That closing tag is what
 * a leak looks like; a summary that only quotes the markup, say in backticks, has none before it
 * and is left whole. What comes before the split is the argument's own text, without that tag.
 */
export function splitLeaked(
	text: string,
	key: string,
	names: Set<string>
): { text: string; leaked: [string, string][] } {
	let start = -1;
	for (let at = text.indexOf(OPEN); at !== -1; at = text.indexOf(OPEN, at + 1)) {
		if (names.has(leakedName(text, at) ?? '') && closesBefore(text, at, key)) {
			start = at;
			break;
		}
	}
	if (start === -1) return { text, leaked: [] };

	const leaked: [string, string][] = [];
	for (const part of text.slice(start + OPEN.length).split(OPEN)) {
		const end = part.indexOf('">');
		if (end === -1) continue;
		const name = part.slice(0, end);
		if (!names.has(name)) continue;
		leaked.push([name, stripClosing(part.slice(end + 2), [CLOSE, `</${name}>`])]);
	}
	return { text: stripClosing(text.slice(0, start), [`</${key}>`, CLOSE]), leaked };
}

function closesBefore(text: string, at: number, key: string): boolean {
	const before = text.slice(0, at).trimEnd();
	return before.endsWith(`</${key}>`) || before.endsWith(CLOSE);
}

function leakedName(text: string, at: number): string | null {
	const from = at + OPEN.length;
	const end = text.indexOf('">', from);
	return end === -1 ? null : text.slice(from, end);
}

/** Trims whitespace and any of `tags` from the end, in any order. */
function stripClosing(text: string, tags: string[]): string {
	let out = text.trimEnd();
	for (let changed = true; changed;) {
		changed = false;
		for (const tag of tags) {
			if (out.endsWith(tag)) {
				out = out.slice(0, -tag.length).trimEnd();
				changed = true;
			}
		}
	}
	return out.trimStart();
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

function isEmpty(value: unknown): boolean {
	return (
		value === undefined ||
		value === null ||
		value === '' ||
		(Array.isArray(value) && value.length === 0)
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}
