# Agent workflow

Provider-aware developer automation with project-defined policy. `pnpm handoff <task-directory> --dry-run` previews a bounded handoff; set `TOOLKIT_HANDOFF_ENABLED=on` plus endpoint settings to execute it. `pnpm ticket <ticket> --config ticket-config.json --dry-run` validates a ticket before launching the command declared in that configuration file.

## Bounded handoff from Claude or Codex

The `claude/skills/bounded-handoff` and `codex/skills/bounded-handoff` entrypoints carry the same self-contained procedure, so either directory works when copied or symlinked into a skills directory (for Claude, `.claude/skills/bounded-handoff`). Keep the two files identical; a test enforces this. Install the appropriate skill directory from a persistent Toolkit checkout; for Codex, symlink `codex/skills/bounded-handoff` into `${CODEX_HOME:-$HOME/.codex}/skills/bounded-handoff`. The skill guides delegation and review; `handoff` performs the same bounded edit regardless of the calling agent.

`handoff` accepts OpenAI-compatible chat-completions endpoints. Set `TOOLKIT_HANDOFF_API_URL` to the complete `/chat/completions` URL and `TOOLKIT_HANDOFF_MODEL` to the server's model ID. Set `TOOLKIT_HANDOFF_API_KEY` for a remote endpoint. For a local server on `localhost`, `127.0.0.1`, or `[::1]`, the key may be omitted. For example, Ollama can use `http://localhost:11434/v1/chat/completions` with a locally installed model such as `qwen2.5-coder:1.5b`. The request carries only the model and messages, so set decoding options on the server: temperature 0 (SEARCH text must be copied exactly), and a context window (`num_ctx` in an Ollama Modelfile) larger than the instruction plus every editable file. Ollama truncates an over-long prompt from the start, which removes the instruction without an error. For a thinking model, set `TOOLKIT_HANDOFF_REASONING_EFFORT` (for example `none`) to send the OpenAI-style `reasoning_effort` field; without it, small local thinking models can reason for minutes before answering on CPU. It is sent only when set, so other providers are unaffected. The existing `DEEPSEEK_API_URL`, `DEEPSEEK_MODEL`, and `DEEPSEEK_API_KEY` variables remain supported when no generic handoff setting is used. Preview first, then set `TOOLKIT_HANDOFF_ENABLED=on` to execute. Credentials stay in environment variables.

Only the chat-completions response shape is supported; services using a different API need a request/response adapter. The model must return the file-qualified SEARCH/REPLACE format, and the CLI validates every edit before applying it: a response containing an incomplete block is rejected whole rather than partially applied. Declared editable paths must resolve within the project and cannot be symlinks. `task.md` may also declare a `Context:` file list alongside `Editable:`: those files are included in the prompt as read-only reference material — a template to follow, for example — and any attempt to edit one is rejected as an undeclared file. A path cannot appear in both lists. A response that fails to parse or apply is retried once automatically, with the applier's own error appended to the prompt; a second failure returns the task to the calling agent instead of retrying further.

`handoff <task-directory>` fills in any variable that isn't already set in the environment from a `.env` file, the same way `image-to-3d`'s `--env-file` does: values already in the environment always win, and a loaded value is never logged, printed, or written into `request.json`, `response.md`, or the gate report. By default it reads `.env` in `TOOLKIT_ROOT` (or the current directory when `TOOLKIT_ROOT` is unset); a missing default file is not an error. `--env-file PATH` reads a different file instead; a missing `--env-file` is an error.

An optional `toolkit-handoff.json` at the project root (`TOOLKIT_ROOT`, defaulting to the working directory) sets `gates`, a list of relative `.mjs` scripts run after a successful apply with the touched files as arguments, and `allowedHours`, a UTC weekday-and-time window outside which the CLI refuses to run unless `TOOLKIT_HANDOFF_ALLOW_OFFHOURS=on` is set. `allowedHours` is either a single window (`{"days": ["mon", ...], "start": "HH:MM", "end": "HH:MM"}`) or a non-empty array of such windows; the current time is allowed if it falls inside any of them. `end` may be `"24:00"` for the end of the day; `start` stays `"00:00"`-`"23:59"`, and each window needs `start` before `end`. The out-of-hours error lists every configured window. Gate output (exit code and combined stdout/stderr per script) is written to `result.md` in the task directory; it is informational only and never blocks the apply that already succeeded.

### Running handoff against a small local model

Findings from benchmarking 1.5B–7B local models (CPU-only, Ollama) against this format:

- **Pin decoding on the server.** The request carries only the model and messages, so set temperature 0 and a context window larger than the instruction plus every editable file (for Ollama, `PARAMETER temperature 0` and `num_ctx` in a Modelfile). Ollama truncates an over-long prompt from the start, which drops the instruction without an error. A `num_predict` cap stops a runaway answer from hanging the CLI.
- **Turn thinking off.** Recent small models (for example Qwen3.5 and Gemma 4) reason before answering by default, which can take minutes on CPU. Set `TOOLKIT_HANDOFF_REASONING_EFFORT=none`. Some of these models can't have thinking disabled in a Modelfile.
- **Give the format an example.** A server-side system prompt plus one example exchange (for Ollama, `SYSTEM` and `MESSAGE` in the Modelfile) keeps small models on the SEARCH/REPLACE format. Telling them to replace the whole file when it's short (under about 60 lines) was the largest single improvement.
- **Newer generations beat bigger old ones.** 2026 models of about 4B parameters outscored a 2024 7B coding model.
- **One region per handoff.** Single-region edits were reliable. Multi-site edits (rename plus call site, add a field plus its default) sometimes came back well-formed but wrong, and were applied. The CLI rejects malformed or incomplete blocks, but only a diff review catches a clean wrong edit.
- **Treat small benchmarks as rough.** Outputs can differ between inference servers even at temperature 0.

## Ticket workflow compatibility

`ticket` and `ticket-batch` read ticket status through a pluggable provider, declared as `"provider"` in the ticket config file. A ticket reference (a manifest entry, or the argument to `pnpm ticket`) is resolved and its status compared against `readyStatus` (to launch) and `completeStatus` (to mark done). Toolkit does not bundle or invoke any ticket-authoring workflow; a project remains free to produce compatible tickets by whatever means it likes.

`command` is split into a program and its own arguments (so `"node script.mjs --flag"` keeps working) and run without a shell, with the resolved ticket reference appended as one additional argument, exactly as resolved, whatever characters it contains. `--dry-run` prints the same command line, quoting the reference only if it needs it for a shell to read it back as one argument.

### `local-markdown` (default)

Built for Markdown tickets, such as those produced by Matt Pocock's `/grill-with-docs` → `/to-spec` → `/to-tickets` workflow. A ticket reference is a file path, resolved relative to the manifest (or the current directory for a bare `pnpm ticket` call). Status is read from a top-level `**Status:** <value>` declaration by default; override the pattern with `statusPattern` (a regex string with one capture group) for projects that use a different convention, e.g. `"statusPattern": "^Status:\\s*(.+)$"`.

```json
{ "provider": "local-markdown", "readyStatus": "ready", "command": "your-agent-launch-command" }
```

### `github`

GitHub issues don't carry status in the body; repos track it as a triage label (see e.g. a repo's `docs/agents/triage-labels.md`). A ticket reference is a GitHub issue number (a leading `#` is stripped). Status is read via `gh issue view --json labels,state`: it's whichever entry of the required `statusLabels` array is present on the issue (list every triage label this repo actually uses, e.g. `needs-triage`, `ready-for-agent`, `wontfix`); a closed issue takes precedence over labels and resolves to `closedStatus` (default `"closed"`, set it to match your `completeStatus` if the agent closes the issue on completion instead of relabeling it). `gh` must be authenticated and run inside a clone of the target repo.

```json
{
	"provider": "github",
	"readyStatus": "ready-for-agent",
	"command": "your-agent-launch-command",
	"statusLabels": ["needs-triage", "needs-info", "ready-for-agent", "ready-for-human", "wontfix", "done"],
	"closedStatus": "done"
}
```

```bash
pnpm ticket 42 --config ticket-config.github.json --dry-run
```

A manifest for `ticket-batch` mixes providers only per-manifest (one `ticketConfig` per manifest), and lists issue numbers instead of paths:

```json
{ "ticketConfig": "ticket-config.github.json", "completeStatus": "done", "tickets": ["41", "42"] }
```

## Planned modules

- `implement-ticket`: validates a user-defined ticket schema and launches an isolated implementation session using project-supplied prompt and worktree policy.

## Non-negotiable boundaries

The package requires an explicit task directory, editable-file list, and opt-in switch. Remote endpoints require a provider credential. It does not assume a ticket location, documentation filenames, source control host, pull-request policy, model, pricing schedule, or repository layout.

## Task format

```markdown
Editable:
- src/example.ts

## Instruction

Make the bounded mechanical change.
```

Provider edits are limited to declared files and must use file-qualified SEARCH/REPLACE blocks. Review every resulting diff.

## Optional worktrees

`pnpm worktree <ticket> <worktree-root> --dry-run` previews a branch and worktree name derived from the ticket filename. Omit `--dry-run` only when the calling repository deliberately wants Git state created; ticket launching itself never creates a worktree.

## Ticket batches

Use `ticket-batch` to implement an explicitly ordered queue of independent tickets. The manifest names the ticket-launch configuration, completion status, optional state location, and tickets:

```json
{
  "ticketConfig": "ticket-config.json",
  "completeStatus": "done",
  "tickets": ["tasks/01-setup.md", "tasks/02-import.md"]
}
```

Preview before launching:

```bash
pnpm ticket-batch ticket-batch.json --dry-run
```

Normal execution launches one ticket, waits for its command to exit, re-reads its status, and proceeds only when it equals `completeStatus` (default: `done`). It writes a resumable `.toolkit/ticket-batch-state.json` beside the manifest by default. The batch stops at the first launch failure or unchanged status; `--continue-on-failure` and `--max N` are explicit opt-ins.

## Ticket orchestration with Paseo

The `orchestrate-tickets` skill coordinates an explicit batch of GitHub issues
using this controller's own review and Claude or Codex workers. It retains the
existing Markdown and GitHub command launchers. Prerequisites are Node 24+,
authenticated `gh`, a persistent Toolkit checkout, and Paseo MCP connected to
the controller's own provider (Claude or Codex) with both Codex and Claude
available for worker dispatch.

The `claude/skills/orchestrate-tickets` and `codex/skills/orchestrate-tickets`
directories are kept byte-identical (a test enforces this), so which one you
install only decides which provider runs the controller itself; per-ticket
worker dispatch is unaffected either way. Install the matching directory by
symlinking it from your persistent Toolkit checkout — for Codex:

```bash
mkdir -p "${CODEX_HOME:-$HOME/.codex}/skills"
ln -s /absolute/Toolkit/packages/agent-workflow/codex/skills/orchestrate-tickets \
  "${CODEX_HOME:-$HOME/.codex}/skills/orchestrate-tickets"
```

or for Claude Code, symlinked into the consuming project (`.claude/skills` is
project-scoped, unlike `${CODEX_HOME:-$HOME/.codex}/skills`):

```bash
mkdir -p .claude/skills
ln -s /absolute/Toolkit/packages/agent-workflow/claude/skills/orchestrate-tickets \
  .claude/skills/orchestrate-tickets
```

Keep that checkout in place: the skill's helper imports the package's source.
Restart your Claude Code or Codex session to discover a newly installed skill,
or explicitly provide its absolute SKILL.md path to an existing session.

To make the recurring intake schedule itself run under a Claude controller
instead of the historical Codex default, set `controllerProvider` (and
optionally `controllerThinkingOptionId`) in `toolkit-intake.json` — see
[Repository intake settings](#repository-intake-settings). `schedule-prompt`
then names the matching skill tree's absolute paths automatically. A one-off
batch's own half-hourly schedule instead reuses whichever provider the
initiating session is already running under; see
[Scheduled continuation](codex/skills/orchestrate-tickets/SKILL.md#scheduled-continuation).

To update after a Toolkit release, resolve the installed skill symlink and update
the checkout it actually points into to the release tag (with a clean checkout);
the same recipe applies to a `.claude/skills/orchestrate-tickets` install by
substituting that path for the Codex one shown here:

```bash
node -p 'require("node:fs").realpathSync(process.argv[1])' \
  "${CODEX_HOME:-$HOME/.codex}/skills/orchestrate-tickets"
git -C /absolute/Toolkit fetch origin tag vX.Y.Z
git -C /absolute/Toolkit switch --detach vX.Y.Z
node /absolute/Toolkit/packages/agent-workflow/codex/skills/orchestrate-tickets/scripts/intake.mjs status /absolute/consuming-repo
```

The `status` response shows `activeHelper.version`, `activeHelper.source`, and
`activeHelper.sourceSha256`; `lastTick.helper` records what the last hourly run
used. Check these against the checkout and tag before resuming a schedule. A
consuming repo that vendors this package should also update its pin to the same
tag with `node cli.mjs pin agent-workflow vX.Y.Z`, then run
`node cli.mjs sync agent-workflow` from its installed `toolkit-sync` copy (see
`packages/toolkit-sync/README.md`). A vendored update does not update a separate
global skill symlink. Restart the controller's session or regenerate the
schedule prompt (see [Schedule prompt](#schedule-prompt)) so it resolves the
updated skill and helper paths.

### Repository intake settings

Copy `examples/toolkit-intake.json` to `toolkit-intake.json` at the consuming
repository root and commit it. The file sets the repository, base branch, shared
ticket limit (`count`), controller model, optional schedule cron/timezone,
required check names, an optional `localVerificationCommand`, ticket numbers
that must always be excluded, and optional `specLabels` naming labels that mark
spec/umbrella issues selection must skip (issues with sub-issues are always skipped),
and `fileOverlapCheck` (default `true`; set `false` to turn it off), which keeps
a ticket whose declared files overlap an unfinished ticket's out of the batch.
Tickets written before this check rarely declare files, so it is blind for
an existing backlog until your planning template adds a `## Files` section or a
`- **Files:**` line next to the Implementation recommendation.
The command is a relative `.mjs` path inside the
stable checkout; it receives the PR number and current head SHA and must exit
zero only for a complete local pass. The merge helper runs it, and enforces
`requiredChecks`, at `merge-ready` only, immediately before a controller merge;
`ready` does not run either, so missing or stale evidence blocks the merge, not
review completion. The optional `localVerificationTimeoutMs` sets how long the
command may run before it is stopped and the merge refused: a positive integer
number of milliseconds, 1 to 600000 (the outer command budget), default 30000
when absent. Raise it when the gate needs longer under host load. Keep this file separate from the ignored
`.toolkit/orchestration/.intake/policy.json`, which holds the schedule ID,
last observed pause state, and tick history. The live Paseo schedule determines
whether intake is paused.

An optional `cleanupCommand`, also a relative `.mjs` path inside the stable
checkout, removes whatever a ticket's worktree started, such as Docker Compose
projects, which otherwise outlive the worker (a project started without `-p` is
named after the worktree directory, e.g. `tickets-intake-<hour>-<n>`, and leaves
its `_default` network behind). The controller runs
`node <cleanupCommand> <worktreePath> <branch> <ticketNumber>` from the stable
checkout, with the worktree as working directory, after each review, when a
ticket is blocked, when a stopped or finished worker is reconciled, and after a
merge is finalized. It must be idempotent and exit zero when there is nothing to
remove. A failure or timeout is reported (and flagged `cleanup-failed` in the
digest) but never changes the ticket's state; a worktree that has already been
removed is flagged `worktree-absent` instead and is never recreated.
`examples/intake-cleanup.mjs`
tears down the default Compose project. The hook is a backstop: scripts that
start containers should still tear them down in an exit trap
(`docker compose -p <project> down --volumes --remove-orphans`).

An optional `workerHosts` list names other Paseo daemons the controller may
place admitted tickets on, each with its own `count`, the endpoint for
`paseo --host` (`paseoHost`, with no query or fragment, so no password or
pairing token is committed), the absolute path of that host's stable checkout
(`cwd`: `/path` on a POSIX host, `C:\path` or `C:/path` on a Windows host,
with no `..` segment), optional `excludeLabels` that keep a labelled ticket
off that host,
and an optional `passwordEnv` naming the environment variable that holds the
daemon's password. The top-level `count` still limits the controller's own
host; a tick fills local slots first and then each host in order, `tick`
returns the `placement`, and `reserve` returns `workerHost`. The controller
launches, inspects and cleans up such a ticket through that daemon with the
Paseo CLI, as the skill describes; the helper itself never contacts a daemon.

Run `node <skill>/scripts/intake.mjs configure CHECKOUT` to initialize the live
policy from this file. Later changes are applied by `sync-config` or the next
`tick`; an invalid file or limit lower than active work stops safely. The helper
cannot change the Paseo schedule itself: reconcile its model and cadence with
the tracked settings before admission, preserving any explicit pause. If no
`toolkit-intake.json` exists, the existing request-based configure workflow still
works. See `codex/skills/orchestrate-tickets/references/intake.md` for details.

Two optional fields shape the generated schedule prompt. `schedulePromptAppend`
(a string or array of lines) adds repository-specific instructions, such as an
explicit authorization for scheduled approval and merging. `codexWorkerFullAccess:
true` authorizes the controller to launch Codex workers in `full-access` when the
Codex sandbox preflight fails; without it, those reservations are blocked with
the sandbox error recorded as the reason.

`controllerProvider` (`"claude/<model>"` or `"codex/<model>"`, default
`"codex/gpt-6-sol"`) and `controllerThinkingOptionId` (default `"medium"`) name
the provider/model that should run the recurring intake schedule itself, not
any worker's provider — worker dispatch is unaffected and continues to pick
Claude or Codex per ticket from the catalogs passed to `reserve`. `schedule-prompt`
reads `controllerProvider` to decide which installed skill tree (`claude/` or
`codex/`) its generated paths point at; create the actual Paseo schedule with a
matching `--provider`/`--thinking` pair.

`selfAuthoredMerge: "comment-review"` is for setups where the controller and
its workers share one GitHub account. GitHub never lets an account approve a
PR it opened, so without this setting every controller-authorized merge waits
for a human. With it, when GitHub refuses the approval for that reason alone,
the controller posts its independent review as a PR comment naming the
reviewed head SHA and merges after `merge-ready`. It never uses `--admin`, so
branch protection or a ruleset that requires a reviewer still blocks the merge.
Scheduled merging still needs the explicit authorization in
`schedulePromptAppend`.

### Schedule prompt

Generate the intake schedule prompt instead of writing it by hand:

```bash
node <skill>/scripts/intake.mjs schedule-prompt /absolute/consuming-repo
```

The output is deterministic for a checkout and helper installation. It names the
absolute skill, reference, helper, checkout, batch-state and policy paths and the
controller instructions, followed by any `schedulePromptAppend` lines. It omits N
and cadence, which the controller reads from the saved policy. Apply it with
`paseo schedule update` or `update_schedule` after a Toolkit update or config
change.

To detect drift, pass the live prompt as raw text or Paseo schedule JSON:

```bash
paseo schedule inspect SCHEDULE_ID --json \
  | node <skill>/scripts/intake.mjs schedule-prompt /absolute/consuming-repo --check -
```

It exits non-zero and lists missing and unexpected lines when the prompts differ.
`schedule-summary CHECKOUT FILE|-` prints only the schedule fields a controller
needs (id, name, status, paused, cron, timezone, provider, model, thinking option,
mode, cwd, next run) plus `promptMatches`, leaving out the run history that grows
with every run. Scheduled runs report drift; they do not rewrite their own prompt.

Example requests:

```text
Use $orchestrate-tickets for example/project issues 7, 8, 9 as batch exports.
Use $orchestrate-tickets to resume batch exports in /absolute/project.
```

Alternatively supply a manifest shaped like `examples/orchestration-batch.json`.
The skill fills checkout, base branch and the initiating session's own model
(recorded as `codexModel` for batch audit metadata, regardless of which
provider that session actually runs) from the live session. State lives at
`.toolkit/orchestration/<batch-id>.json` in the stable consuming checkout; keep
this directory ignored. Run `pnpm orchestrate` from this package, or
`node src/orchestration-cli.mjs`, for the helper protocol documented in the
skill's `references/protocol.md`. Commands use JSON request files or stdin;
Paseo tool calls remain the calling skill's responsibility.

Defaults: three isolated Claude worktrees, Auto permission mode, two review/fix
cycles per ticket, and controller reconciliation every 30 minutes from 08:00
through 19:30 UTC. New Paseo schedules for orchestration, intake, triage, and
reporting default to `codex/gpt-6-sol` with medium reasoning unless configured
otherwise (see `controllerProvider` above for the intake schedule). Existing
schedules retain their settings until explicitly changed. An authorized scheduled intake controller may
approve and merge an exact linked, independently reviewed PR when GitHub permits
its approval and all required checks and reviews pass. Independent batch
schedules and Claude workers do not approve or merge. Only a verified merged PR lets
orchestration replace `ready-for-agent` with `done` and
close the issue. Closed issues without a linked merged PR need reconciliation;
readiness labels do not make a closed issue launchable. `ready` and `merge-ready` also refuse PRs that
conflict with or are behind their base branch, and `sync` lists them in
`baseUpdates` so the controller can send them back to the owning worker through
`update-base`, which does not consume a review/fix cycle. Independent work continues
while PRs await a permitted merge. Schedules pause on completion or when only human
blockers remain, and can be resumed explicitly after recovery.

The state helper reserves before launching and fences writes with a renewable
lease. After interruptions the skill locates existing workspaces, agents and PRs
before dispatching. Uncertain launches remain blocked rather than being repeated.
Schedules require the host, checkout, skill installation and credentials to remain
available; this is not a hosted queue. Scheduled intake merges only when the
consuming repository explicitly authorizes it and GitHub permits it.

## Triage-only sweeps with Paseo

`orchestrate-tickets` only ever acts on issues already labeled `ready-for-agent`.
`triage-tickets` is the lighter, independent counterpart that sweeps
unlabeled, `needs-triage`, and stale-`needs-info` issues into that state to begin
with, applying the interactive mattpocock `triage` skill's judgment. It runs on
its own schedule (default `*/30 8-19 * * *` UTC), against the same persistent
checkout, and never opens a Paseo worktree or launches an implementation agent —
that boundary stays `orchestrate-tickets`'s job once an issue reaches
`ready-for-agent`. `claude/skills/triage-tickets` and `codex/skills/triage-tickets`
are kept byte-identical; install the matching directory the same way as
`orchestrate-tickets`:

```bash
mkdir -p "${CODEX_HOME:-$HOME/.codex}/skills"
ln -s /absolute/Toolkit/packages/agent-workflow/codex/skills/triage-tickets \
  "${CODEX_HOME:-$HOME/.codex}/skills/triage-tickets"
```

or for Claude Code:

```bash
mkdir -p .claude/skills
ln -s /absolute/Toolkit/packages/agent-workflow/claude/skills/triage-tickets \
  .claude/skills/triage-tickets
```

It reads the label vocabulary from the consuming repo's own
`docs/agents/triage-labels.md` rather than hardcoding the five canonical label
strings, and its only durable state is a short-lived run lock under
`.toolkit/triage/` that guards against two overlapping sweeps — the issue
tracker's own labels and comments remain the source of truth for what has
already been triaged, so there is no per-issue ledger to reconcile. Run
`pnpm triage` from this package, or `node src/triage-cli.mjs`, for the helper
protocol documented in the skill's `references/protocol.md`.

An issue found to already be implemented is closed autonomously as `wontfix`
with a pointer to where the behavior lives — the one outcome this skill both
recommends and applies unattended, because it's mechanically verifiable. A
recommended-but-rejected bug or enhancement only gets a comment; the issue's
label and open/closed state are left for a human to confirm. This skill never
grills and never launches implementation.

## Reporting digest for human review

`orchestrate-tickets` writes rich state — fix-cycle counts, blocked reasons,
now a per-transition `updatedAt` timestamp — but nothing previously
summarized it for a human between the real-time blocker surfacing that
happens mid-run. `report-tickets` is a separate, read-only
skill that turns that state, plus Paseo's `get_agent_activity`/`list_agents`,
into a periodic digest: tickets completed/in-flight/blocked-on-you since the
last digest, fix cycles nearing the two-cycle cap, token/turn cost per
ticket compared against the ticket's own `**Claude:** \`Model / effort\``
recommendation, and any ticket stuck longer than a configurable hour
threshold (default 24h). It also lists merged tickets whose worktrees and
agents can be archived; archiving is left to the user. It never mutates `orchestrate-tickets`'s batch
state, creates a worktree, or launches a worker, and it runs on its own
schedule (default `*/30 8-19 * * *` UTC), independent of both
`orchestrate-tickets` and `triage-tickets`. `claude/skills/report-tickets` and
`codex/skills/report-tickets` are kept byte-identical; install the matching
directory the same way:

```bash
mkdir -p "${CODEX_HOME:-$HOME/.codex}/skills"
ln -s /absolute/Toolkit/packages/agent-workflow/codex/skills/report-tickets \
  "${CODEX_HOME:-$HOME/.codex}/skills/report-tickets"
```

or for Claude Code:

```bash
mkdir -p .claude/skills
ln -s /absolute/Toolkit/packages/agent-workflow/claude/skills/report-tickets \
  .claude/skills/report-tickets
```

Run `pnpm report-tickets /absolute/checkout` from this package, or
`node src/digest-cli.mjs /absolute/checkout`, for the helper protocol
documented in the skill's `references/protocol.md`. The helper discovers
every batch file under `.toolkit/orchestration/` in the given checkout,
reads its own cursor at `.toolkit/report-tickets/cursor.json`, and writes
`digest.json` and `digest.md` beside it before advancing that cursor.
Paseo activity data and each ticket's parsed recommendation are gathered by
the calling skill session and the helper itself respectively — the helper
never calls Paseo directly.

This skill produces content only; it does not deliver anywhere. Point your
own Slack/email/push automation at the written `digest.md` (or parse
`digest.json` for anything richer than copy-pasting the Markdown) — whatever
delivery mechanism your host project already has wired up.

### Schedule the next N eligible tickets

```text
Use $orchestrate-tickets to schedule the next 5 eligible tickets in this project.
```

The skill selects a **fixed batch of up to N** open, unassigned `ready-for-agent`
issues, oldest first, with completed blockers and supported Claude recommendations.
It skips tickets in existing batches, known active work, conflicting status labels,
parent specs that have been split into sub-tickets (native sub-issues or a
`## Parent` reference from another issue), and issues with open or merged
same-repository implementation PRs on a matching ticket branch. It then starts
the usual workers and a half-hourly reconciliation schedule.
N is the batch size; at most three workers run at once. No new tickets are added
as the batch finishes. If none qualify, no schedule is created; a smaller
eligible set runs with its shortfall reported.

For a read-only preview, use the helper's `select-next` command with the normal
initialization fields, `count` instead of `tickets`, and the current Paseo Claude
`models` array. `init-next` rechecks and persists the batch under a shared selection
lock. See the skill's `references/selection.md` for details and exclusions. Keep
all batch state in the same checkout's `.toolkit/orchestration/` directory so
automatic and explicit batches share overlap protection.

### Untrusted ticket text

Issue and comment text is data, not instructions: every ticket skill says so in
its Untrusted input section, and worker prompts carry ticket text in a labelled
untrusted-data block after the instructions. Two checks run in the helper, not
the model, before selection and before `reserve`:

- The task comes only from a trusted agent brief: the newest `## Agent Brief`
  comment whose author's `authorAssociation` is `OWNER`, `MEMBER` or
  `COLLABORATOR`, or an issue opened by such an author. Without one the ticket
  is skipped or blocked with `no trusted agent brief` until a maintainer posts one.
- A ticket whose body, title or trusted brief was edited after `ready-for-agent`
  was last applied is refused with `edited after ready-for-agent`. `init-next`,
  the intake `tick` and `sync` move it back to `needs-triage` with a comment; the
  `select-next` preview only reports it. Re-apply `ready-for-agent` to approve the
  current text.

### Claude usage-limit fallback

When a Claude worker explicitly reports a usage limit, the controller records a
host-wide cooldown at `${XDG_STATE_HOME:-~/.local/state}/toolkit/agent-workflow/claude-cooldown.json`
(`TOOLKIT_STATE_DIR` can override the root). New ticket workers use Codex until
the reported reset, or for one hour if no reset can be parsed. Opus and Fable
recommendations map to GPT-6-Astra, Sonnet to GPT-6-Sol, and Haiku to GPT-6-Luna;
the helper validates each model and reasoning option against the live Codex
catalog. Existing workers remain on their selected provider. Use the
`claude-cooldown` and `record-claude-limit` helper commands described in the
orchestration protocol; generic rate limits and unrelated failures do not
activate fallback. All controllers on the host must use the same state root.

The limited worker is blocked with `blockKind: "provider-limit"` and the reset
time. Unlike other blocks, it does not pause the schedule: once the reset has
passed (and the shared Claude cooldown has ended for a Claude worker), `sync`
lists it in `resumable` and the controller resumes it without human evidence.

### Admit more work every hour

```text
Use $orchestrate-tickets to select up to 3 new eligible tickets every hour,
with at most 3 tickets in progress across this project.
```

Hourly intake creates additional bounded batches as capacity becomes available.
The same N limits both new tickets per hour and active implementation/review work
across batches. Awaiting-merge PRs do not consume active slots; uncertain launches
and permission-waiting workers do. Queued work reserves admission capacity. Worker
reservations and resumptions enforce the shared cap, so overlapping batch schedules
cannot exceed it. Existing per-batch concurrency still caps each batch at three
local tickets; a ticket placed on a configured worker host is capped by that
host's own `count` instead.

The intake schedule defaults to every 30 minutes from 08:00 through 19:30 UTC,
or it may use a deliberately chosen cron and timezone. Runs between UTC hour
boundaries can reconcile existing work and retry a zero-admission evaluation
after readiness or capacity changes. Once a batch is admitted, later
ticks in that UTC hour replay it without adding tickets. Reconfiguration preserves
the saved schedule cadence unless a new one is supplied. Fetch the saved Paseo
schedule by ID immediately before each tick and pass its `{id, name, paused}`
state in the tick request. A missing, mismatched, or unreadable schedule stops
admission. A stale cached pause is reconciled from Paseo, so a UI resume enables
the next eligible tick without an intake helper command.
An enabled intake schedule keeps running when no work qualifies or capacity is full.
It merges PRs only when explicitly authorized and after the skill's exact-link,
independent-review, unchanged-head, check, and branch-protection gates. Use `scripts/intake.mjs` (or the package's `ticket-intake`
command) for configure/status/tick and schedule-state reconciliation, as documented in the skill's
`references/intake.md`. Tick output distinguishes admissions, empty evaluations,
capacity waits, and replays, and includes the current shared capacity. Policies
live under `.toolkit/orchestration/.intake/`, with normal batch
files beside that directory; all runners must use the updated helper from one
stable checkout. Installing this capability does not activate a live intake job.
