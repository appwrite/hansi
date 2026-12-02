import { parseRepoConfig, readRepoConfig } from './config';
import { runChat, type ThreadMessage } from './chat';
import {
	chatFinding,
	chatReplyFields,
	findingsNamedIn,
	openBodyFindings,
	openFindings,
	settledFindings,
	type ChatFindingRow
} from './chat-finding';
import { isTrustedCommenter } from './chat-policy';
import { isBotAuthor, repliesToBot } from './chat-reply';
import type { Attempt, EngineContext } from './context';
import { absolutizeLinks, MARKER_NAMESPACE } from './format';
import { checkoutPullRequest } from './git';
import { filesUrl } from './github';
import type { ChatJob } from './jobs';
import { chatFailureReply } from './public-failure';
import type { ChatRef, ModelUsage, PullRef } from './results';
import { lazySandbox, openSandbox } from './review-sandbox';
import { reviewedByAnotherRepository, scopeToRepository } from './scope';
import { modelUsage, statusImagesOrigin, withWorkdir } from './shared';
import { refreshSummaryAfterSettlement } from './summary';

// One answer to a comment on a pull request. It follows hansi.codes' worker step for step;
// Appwrite's Reviews API stands in for hansi.codes' database.

/** Hidden in every answer, so a retry can tell the comment was already answered. */
export function replyMarker(commentId: string): string {
	return `<!-- ${MARKER_NAMESPACE}:reply:${commentId} -->`;
}

export async function runChatJob(
	job: ChatJob,
	context: EngineContext,
	attempt: Attempt,
	signal?: AbortSignal
): Promise<void> {
	const { results, log } = context;
	const { comment } = job;
	const pull: PullRef = {
		projectId: job.repository.projectId,
		repositoryId: job.repository.repositoryId,
		pullNumber: job.pullNumber
	};

	// Findings GitHub would not take inline have no thread; a conversation comment answers them.
	// With a mention it can answer an inline finding too, which then settles in its thread.
	const findings = await results.listFindings(pull, { limit: 200 });
	const bodyFindings =
		comment.kind !== 'issue'
			? []
			: job.unmentioned
				? openBodyFindings(findings)
				: openFindings(findings);
	if (job.unmentioned && comment.kind === 'issue' && bodyFindings.length === 0) {
		log.info('conversation comment without a mention and no open body findings, skipping');
		return;
	}

	const connection = scopeToRepository(
		await context.github.forRepository(job.repository),
		job.repository
	);
	const { github, app } = connection;
	const mention = `@${app.slug}`;

	// The conversation up to the comment being answered: replies posted after it was queued are
	// not part of the question, and the prompt answers the last message it is given.
	const threadOf = async () =>
		comment.kind === 'review'
			? upTo(
					await github.getReviewThread(job.pullNumber, comment.rootCommentId ?? comment.id),
					comment.id
				)
			: github.getRecentIssueComments(job.pullNumber, undefined, comment.id);
	// A reply without a mention is answered only when it replies to Hansi. Checked before the 👀,
	// so people talking among themselves in a review thread see nothing from Hansi.
	const early =
		job.unmentioned || bodyFindings.length > 0 || comment.kind === 'review'
			? await threadOf()
			: undefined;
	if (
		early &&
		comment.kind === 'review' &&
		job.unmentioned &&
		!repliesToBot(early, comment.id, mention)
	) {
		log.info('review-thread reply is not to Hansi, skipping');
		return;
	}
	// Every project reviewing the repository gets this job. A thread on a finding is answered by
	// the project that posted it; another project's finding is not in this one's database.
	const root = early?.[0];
	if (
		comment.kind === 'review' &&
		root &&
		isBotAuthor(root, mention) &&
		!chatFinding(findings, root.id)
	) {
		log.info("thread is on another project's finding, skipping");
		return;
	}
	// The comment being answered can settle a finding by quoting its title or line, or, with a
	// mention, the only open one without naming it. Every project reviewing the repository gets
	// the comment, and each sees only its own findings, so that guess is made only where no other
	// project has reviewed the pull request.
	const answered = early?.find((c) => c.id === comment.id)?.body ?? '';
	let named = findingsNamedIn(answered, bodyFindings, { mentioned: false });
	if (named.length === 0 && !job.unmentioned && bodyFindings.length > 0) {
		const conversation = await github.getRecentIssueComments(
			job.pullNumber,
			Number.MAX_SAFE_INTEGER
		);
		if (!reviewedByAnotherRepository(conversation, job.repository.repositoryId)) {
			named = findingsNamedIn(answered, bodyFindings, { mentioned: true });
		}
	}
	if (job.unmentioned && comment.kind === 'issue' && named.length === 0) {
		log.info('conversation comment does not name an open finding, skipping');
		return;
	}

	// The 👀 says Hansi is on it, so it turns into 👍 once the comment is answered, or will not be.
	const unacknowledge = () =>
		github
			.finishAcknowledgement(job.pullNumber, { id: comment.id, kind: comment.kind })
			.catch((error: unknown) => log.warn('could not finish reaction', { err: error }));

	// A settled finding's thread is closed. A failure is retried while attempts remain, so the
	// retry closes it; the answer is not posted twice.
	const resolveThreads = async (threads: string[]) => {
		if (!threads.length) return;
		try {
			await github.resolveReviewThreads(job.pullNumber, threads);
		} catch (error) {
			if (attempt.attempts < attempt.maxAttempts) throw error;
			log.warn('could not resolve thread', { err: error });
		}
	};

	// A retry after GitHub took the answer but the delivery did not settle must not answer twice.
	const marker = replyMarker(comment.id);
	if (attempt.attempts > 1) {
		const posted =
			comment.kind === 'review'
				? await github.getReviewThread(job.pullNumber, comment.rootCommentId ?? comment.id)
				: // Every conversation comment: an answer can be followed by many newer ones.
					await github.getRecentIssueComments(job.pullNumber, Number.MAX_SAFE_INTEGER);
		if (posted.some((c) => c.isBot && c.body.includes(marker))) {
			log.info('chat reply already posted, skipping');
			// The attempt that answered may have settled a finding and then failed to close its
			// thread: close it now. The comment is read again, as the findings it named are no
			// longer open. A mention that named none settled the only open one, whose title other
			// settled findings may not share, so every settled finding's thread is closed then:
			// each belongs closed, and closing one twice does nothing.
			const settled = settledFindings(findings);
			const text = posted.find((c) => c.id === comment.id)?.body ?? answered;
			const named = findingsNamedIn(text, settled, { mentioned: false });
			const threads =
				comment.kind === 'review'
					? settled.some((f) => f.providerCommentId === comment.rootCommentId)
						? [comment.rootCommentId!]
						: []
					: threadsOf(named.length || job.unmentioned ? named : settled);
			await resolveThreads(threads);
			await unacknowledge();
			return;
		}
	}

	if (attempt.attempts === 1) {
		await github
			.acknowledgeComment(job.pullNumber, { id: comment.id, kind: comment.kind })
			.catch((error: unknown) => log.warn('could not react to comment', { err: error }));
	}

	const repository = filesUrl(connection, job.repository);
	const files = { headSha: '' };
	const reply = async (body: string) => {
		const text = files.headSha ? absolutizeLinks(body, repository, files.headSha) : body;
		if (comment.kind === 'review') {
			await github.replyToReviewComment(job.pullNumber, comment.rootCommentId ?? comment.id, text);
		} else {
			await github.createIssueComment(job.pullNumber, text);
		}
	};

	const usage: ModelUsage[] = [];
	const chat: ChatRef = { ...pull, commentId: comment.id };
	// Set once the answer resolved or dismissed a finding. Appwrite bills such a chat nothing.
	let settled = false;
	try {
		const pr = await github.getPullRequest(job.pullNumber);
		files.headSha = pr.headSha;
		// Settings and guidelines come from the base branch, which the PR author cannot change.
		const configFile = await readRepoConfig((path) => github.getFileContent(path, pr.baseSha));
		const { config } = parseRepoConfig(configFile?.source);

		const comments = early ?? (await threadOf());
		const thread: ThreadMessage[] = comments.map((c) => ({
			author: c.author,
			body: c.body,
			fromBot: c.isBot
		}));
		const root = comments[0];
		const bodyFinding = named[0];
		const focus =
			comment.kind === 'review' && root?.path
				? { path: root.path, line: root.line ?? undefined, diffHunk: root.diffHunk }
				: bodyFinding
					? { path: bodyFinding.path, line: bodyFinding.endLine }
					: undefined;

		// Replies on an open finding Hansi posted can resolve or dismiss that finding. One that is
		// already settled is not offered again: a settled answer is free, so settling the same
		// finding twice would make every later reply in its thread free too.
		const replyFinding = chatFinding(findings, comment.rootCommentId);
		const finding: ChatFindingRow | undefined =
			(replyFinding && isOpen(findings, replyFinding.id) ? replyFinding : undefined) ?? bodyFinding;
		const findingIds = finding ? (named.length ? named.map((f) => f.id) : [finding.id]) : [];

		// The people who may approve the pull request settle a finding, as its author does: anyone
		// with write access to the repository. Anyone else gets an answer.
		const canSettle =
			comment.author.toLowerCase() === pr.author.toLowerCase() ||
			isTrustedCommenter(comment.authorAssociation);
		const learnings = await results.listLearnings(job.repository);

		const token = await github.getInstallationToken();
		const { sandboxes } = context;
		const answer = await withWorkdir(context.workdir, async (repoDir) => {
			const diff = await checkoutPullRequest({
				dir: repoDir,
				cloneUrl: pr.cloneUrl,
				token,
				pullNumber: pr.number,
				baseSha: pr.baseSha,
				headSha: pr.headSha,
				headRef: pr.headRef
			});
			// Most replies need no commands, so the sandbox starts only when the first one runs.
			const sandbox = sandboxes
				? lazySandbox(async () =>
						openSandbox({
							client: sandboxes,
							repoDir,
							config,
							emit: () => {},
							log
						})
					)
				: undefined;
			return runChat({
				repoDir,
				repository,
				headSha: pr.headSha,
				pullRequest: pr,
				diff,
				thread,
				focus,
				learnings,
				trustedSource: { ref: pr.baseSha, token },
				language: config.language,
				...chatReplyFields(comment, finding),
				model: context.models.review,
				onModelCall: (call) => {
					usage.push(modelUsage(call));
				},
				signal,
				onRemember: async (rule) => {
					await results.createLearning(job.repository, {
						body: rule,
						author: comment.author,
						sourceUrl: comment.url
					});
				},
				onMarkFinding:
					finding && canSettle
						? async (status, reason) => {
								// Only findings still open move, so one settled meanwhile by
								// another answer keeps the outcome it was given.
								await results.updateFindings(pull, findingIds, {
									status,
									reason,
									from: 'posted'
								});
								settled = true;
							}
						: undefined,
				sandbox: sandbox?.runner
			}).finally(() => sandbox?.close());
		});

		await reply(`${answer}\n\n${marker}`);
		await unacknowledge();
		// A finding settled in the conversation (fixed, or intended) closes its thread after the
		// answer: the one replied in, or the threads of the inline findings a conversation comment
		// named.
		if (settled) {
			const threads = comment.rootCommentId ? [comment.rootCommentId] : threadsOf(named);
			// Keep the summary, grade, check run and approval in sync with the settled finding.
			await refreshSummaryAfterSettlement({
				results,
				connection,
				pull,
				repository,
				consoleUrl: job.repository.consoleUrl,
				images: statusImagesOrigin(job.repository),
				config,
				log
			}).catch((error: unknown) =>
				log.warn('could not refresh summary after settlement', { err: error })
			);
			await resolveThreads(threads);
		}
		log.info('chat reply posted');
	} catch (error) {
		// Tell the person the answer failed, once retries are exhausted. The reply is fixed:
		// the error can name a provider or include request details, and it stays in the logs.
		const notice = chatFailureReply(attempt);
		if (notice) {
			await reply(notice).catch(() => {});
			await unacknowledge();
		}
		throw error;
	} finally {
		if (usage.length) {
			await results
				.recordChatUsage(chat, usage, { settled })
				.catch((error: unknown) => log.warn('could not record chat usage', { err: error }));
		}
	}
}

/** Whether a finding of the pull request is still open, neither resolved nor dismissed. */
function isOpen(findings: readonly { id: string; status: string }[], id: string): boolean {
	return findings.some((f) => f.id === id && f.status === 'posted');
}

/** The threads of inline findings, each once; findings listed in a review body have none. */
function threadsOf(findings: readonly { providerCommentId: string | null }[]): string[] {
	return [...new Set(findings.flatMap((f) => (f.providerCommentId ? [f.providerCommentId] : [])))];
}

/**
 * A thread, oldest first, up to and including one comment. Ids are opaque, so the cut goes by
 * position; a thread without the comment is kept whole.
 */
export function upTo<T extends { id: string }>(thread: T[], commentId: string): T[] {
	const index = thread.findIndex((c) => c.id === commentId);
	return index === -1 ? thread : thread.slice(0, index + 1);
}
