# Hansi

AI code review for Appwrite Cloud. A TypeScript service on Bun that takes review and chat jobs from Appwrite, reviews GitHub and Origin pull requests with an agent loop (Vercel AI SDK), and writes results back to Appwrite and GitHub.

Appwrite owns everything around it: the GitHub App and its webhooks, which project reviews a repository (a `repositories` row with `resourceType = 'reviews'`), accounts, billing, model keys and the Console. This service owns everything between "review PR #N at SHA X" and "posted on GitHub".

The engine, the review and chat jobs and the GitHub helpers started as a port of `TorstenDittmann/hansi` (hansi.codes). Change them here directly; never import from it. Two differences let both review one pull request side by side: hidden comment markers use the `appwrite-hansi` namespace instead of `hans` (`MARKER_NAMESPACE` in `format.ts`), so neither edits the other's comments; and since several Appwrite projects can review one repository through the same app, `scope.ts` keys the summary comment, the check run and change-request dismissal by the `repositories` row, and a chat job leaves a thread on another project's finding alone.

## Commands

| Command           | Purpose                            |
| ----------------- | ---------------------------------- |
| `bun install`     | Install dependencies               |
| `bun run dev`     | Run the service with reload        |
| `bun run test`    | All tests (`bun test`)             |
| `bun test <path>` | One test file                      |
| `bun run check`   | Type-check every workspace (`tsc`) |
| `bun run lint`    | Prettier check + ESLint            |
| `bun run format`  | Apply Prettier                     |
| `bun run eval`    | Score reviews against `apps/eval`  |

Run `bun run format`, `bun run lint`, `bun run check` and `bun run test` before pushing; CI runs the last three.

The queue consumer is PHP (`apps/consumer`), on PHP 8.5 with Swoole as in `appwrite/base`. Without a local PHP 8.5, run its tests in that image: `docker run --rm -v "$PWD/apps/consumer:/app" -w /app appwrite/base:2.2.9 sh -c 'composer install && vendor/bin/phpunit tests'`.

## Layout

- **apps/service** -- the process: env, logger, health server, the jobs port the consumer hands deliveries to, the worker that runs them and decides retries, job handlers. It starts the consumer as its child, so the container runs and stops as one
- **apps/consumer** -- the queue consumer, in PHP on Appwrite's own utopia-php/queue: `Broker\Nats` on Cloud (adopting the queue Appwrite provisioned, with its attempts and backoff read from the work consumer, and waiting for it until Appwrite first publishes), `Broker\Redis` on a self-hosted Appwrite (where it runs the attempts itself). Each delivery is one `POST /v1/jobs` to the service on loopback, settled by the outcome it answers with
- **apps/eval** -- replays pull requests with known problems (`cases/`) through a real review with the service's models and scores recall, false alarms, verdicts and cost. `bun run eval`; see its README. Run it before and after a model or prompt change
- **packages/engine** -- the engine and the contracts it works against (`GitHubClient`, `SandboxClient`, `ResultsSink`, job types). Also the review itself: the agent loop on the Vercel AI SDK, its read-only tools over a local checkout (`git`, `rg`), the prompts, and the code that places, verifies and grades findings. In-memory fakes and a scripted model in `@hansi/engine/testing`. `runReviewJob` and `runChatJob` take a job from the pull request to what is posted on GitHub: the summary comment, the review, the check run, thread resolution and replies. Their only I/O of its own is git, for the checkout; everything else goes through the contracts
- **packages/appwrite** -- Appwrite adapters: results sink and installation tokens (internal API), job payload parsing
- **packages/github** -- GitHub client on octokit: the helpers ported from hansi.codes (`pulls.ts`), authenticated with installation tokens from Appwrite, renewed before they expire
- **packages/origin** -- the same client contract on Origin (Cursor's git host), over fetch. Origin threads have ids of their own, so where the engine keys a thread by its root comment, this client uses the thread id
- **packages/gitlab**, **packages/bitbucket**, **packages/gitea** -- the same contract on GitLab, Bitbucket Cloud and Gitea, over fetch, with the bot's token. Appwrite does not send their jobs yet. GitLab and Bitbucket have no review object, so a review there is its comments, a body comment and the approval; Gitea's reviews follow GitHub's. The check run is a commit status on all three. GitLab keys threads by discussion id, the other two by the root comment
- **packages/sandbox** -- sandboxes on the open-runtimes orchestrator, for the agent's `run_command`

The engine depends only on the contracts; adapters depend on the engine, never the other way round.

## Conventions

- Strict TypeScript, ESM, `import type` for types. Tabs, single quotes, 100 columns (Prettier).
- Tests sit next to the code as `*.test.ts`, written with `bun:test`. Use the in-memory fakes or a local `Bun.serve` instead of mocking modules; never call a real model, GitHub or Appwrite from tests.
- Env variables are `HANSI_*`, validated in `apps/service/src/env.ts`; the consumer reads `HANSI_QUEUE_*` itself. Never hardcode credentials.
- The queue's wire formats belong to utopia-php/queue. Never re-implement a broker's protocol here: the consumer uses the library, and the service only sees deliveries.
- Whatever a review touches is untrusted: file contents, PR text, comments and command output. Nothing from them reaches a sandbox's environment or the logs as a credential, and the sandbox URL is a capability that is never logged.
- Approval decisions are made by code, not by the model. The model proposes a tier; open findings cap it (`tier.ts`), and the verdict comes from `decideVerdict`.
- The tools need `git` and `rg` (ripgrep) on the path, in tests too.
