# Agentic setup plan

Local copy of the Claude Docs plan (started 2026-12-03), rebuilt from the session that wrote it and updated to 2026-12-05.
This file is now the source of truth; the visual summary is the [Agentic setup map](https://claude.ai/artifact/4PJAFWL26uEwyBqihKfuY6).

## Summary

Use Herdr Core (`hc`) with one active coordinator per space and one portable brief per task.
Claude is the default coordinator, and Codex can take over when Claude reaches a usage limit and Codex has quota available.
Workers (Claude, Codex, Amp, Command Code, agy) each get their own worktree and report back through `hc`.
The coordinator merges locally on its own and asks you only for critical cases; pushing always stays with you.

Inputs: `TODO.md`, the Amp research [Agentic development setup: Herdr, Claude, and Pi](https://ampcode.com/artifacts/agentic-development-setup-herdr-claude-and-pi-2b8f8ca0-2250-44c5-b0fc-e056b9093c20) (public), and the ADE survey below.

## Decisions

| # | Date | Decision | Why |
| --- | --- | --- | --- |
| 1 | 12-03 | Agents work through Herdr Core (`hc`) unless told otherwise; the `herdr-core` skill loads `hc --skill` | One runtime for terminals, delegation, waiting and recovery |
| 2 | 12-03 | Time estimates follow the `effort-estimate` skill: size the delta over existing code, at agent pace | An inline estimate was 20x too high |
| 3 | 12-03 | `crew` is no longer used and will be removed | Replaced by `hc` delegation; it also targets the older Herdr TUI |
| 4 | 12-03 | One coordinator per Herdr space, no main Claude above the spaces; you talk to each coordinator | One space per project or task keeps context small |
| 5 | 12-03 | Every implementer gets its own git worktree and branch | Parallel work without collisions |
| 6 | 12-03, updated 12-16 | Default to Claude on the default login (Personal from 12-05). If Claude reaches a usage limit, Codex can take over from the shared brief when it has quota available. | Keep work moving when the default coordinator hits a limit |
| 7 | 12-03 | Workers are picked by remaining quota; model and effort by task size | Spread load across subscriptions |
| 8 | 12-03 | Second Claude and Codex accounts run as native workers with private account state and shared session history | `ai-account switch` changes one login for the whole machine |
| 9 | 12-03 | Any tool we adopt must run the real CLIs and leave sessions in their normal place; T3 Code is dropped | OpenCode history kept inside T3 Code couldn't be resumed elsewhere |
| 10 | 12-05 | Merge gate: read-only reviewer on another model, checks rerun, open brief items block; then the coordinator merges locally by itself and asks you only for critical cases | You want to be interrupted only when it matters |
| 11 | 12-05 | Briefs live in `.agents/briefs/<task>.md` in the main checkout, ignored globally by git | Durable, local, readable by the space board |
| 12 | 12-05 | Workers run interactively in background `hc` terminals; Command Code takes bounded `-p` tasks | Status, takeover and resume; `hc` can't see Command Code's status |
| 13 | 12-05 | Local launches are gated on free memory and load; overflow goes to Amp orbs or waits | 16 cores but 14 GB RAM: memory is the limit |
| 14 | 12-05 | Codex workers run `codex --yolo --no-daemon`, Command Code workers `cmd --yolo`; workers never push | Your standing choice |
| 15 | 12-05 | agy: official binary, one account, never switched, quota never read from outside; `ai-usage` skips it | Google's Antigravity terms |
| 16 | 12-07 | agy runs like other workers: started without asking, `implementer-agy` with `--dangerously-skip-permissions`, `reviewer-agy` in plan mode, quota read only through its own `agy usage --json`; token reuse, proxying and pooling stay banned | Google's 2026-12 statement: a violation disables only Antigravity, after a warning |
| 16 | 12-05 | Worker auto memory stays off; durable lessons go into each repo's `AGENTS.md` after merges | Repo memory that every agent and machine sees |
| 17 | 12-05 | Space board look approved: a dense working tool in the Herdr theme, colour only for status, no taglines or decoration | It is a daily tool, not a showcase |
| 18 | 12-23 | Phase 2 gate passed: two weeks of daily use (12-07 to 12-21) with no lost worker approvals and no overlapping writes | Every worker ran in its own worktree, and every prompt reached you through the coordinator |
| 19 | 12-23 | Phase 3 adoption: Command Code is the bulk tier for tests, docs, lint and renames; agy only for large-context reading and UI; Amp orbs are overflow capacity when the machine is busy; Pi on OpenCode Go runs `ai-commit` and bulk evaluation | Each saved time on its live pilot; none replaces Claude or Codex for code that needs review |
| 20 | 12-23 | `dropterm` stays on the Herdr TUI | It is a single dropdown shell, not an agent space, and the TUI starts faster |
| 21 | 12-23 | Build cross-CLI session search (`ai-sessions`) | Feature 9 below, the last open item worth taking |
| 22 | 12-24 | Coordination and workers move to texol: Claude Work workers, Codex Personal read-only reviews, fuzz and oracle gates at `--jobs 6`; the private corpus copied there privately | Keeps your PC free; usage stays per account |
| 23 | 12-25 | Push guard graduates (Phase 6): with the Go binary built the Go reading decides alone, `push-guard.py` is only the missing-binary fallback, and a failed real-path lookup denies | Hook p95 39.8 to 6.9 ms and the Python false positives stop; the gate and oracle found no push among the dropped denials |
| 24 | 12-25 | An inherited program word (`$g push`, `"$D/$t" x` where the text does not set them) stays allowed, as on main (your decision, 12-25) | Each agent Bash call starts a fresh shell; asking everywhere would prompt on `$EDITOR file` and similar; 13 of 41,880 fuzz settings with variables set push only this way |

## Current setup

| Layer | What is there (checked 2026-12-23) | Gap |
| --- | --- | --- |
| Runtime | `hc` (Herdr Core), `herdr-app`; Herdr TUI still installed | `dropterm` uses the TUI on purpose (decision 20) |
| Window | Herdr app mods: sessionizer, git-graph, float-space, agent-resume, agent-deck-overview, worktree-support, worktree-actions, space-board, worker-strip, pane-header | None |
| Agents | Claude Code (default coordinator and worker), Codex (backup coordinator and worker), Amp, Command Code, agy, Pi on OpenCode Go | Pi recovery after SIGKILL waits on herdr-core#565 |
| Instructions and skills | One `agents/AGENTS.md` linked into every agent; 62 shared skills incl. `herdr-core`; `make agents-sync` passes again | None |
| Worker templates | Six roles tracked in the `herdr-core` package | None (stowed; nine templates incl. Pi, agy and Command Code) |
| Accounts | `ai-account` tracks the default login | None: `ai-launch` starts native workers on the Personal and Work logins, plus Alt and SPRDH for Claude |
| Quota | `ai-usage --json` ranks Claude, Codex, Amp, Command Code, OpenCode Go and agy (`agy usage --json`) | None: one shared cache with rate-limit backoff |

The Phase 3 pilot updates decision 12 for Command Code.
With the `commandcode` package stowed, its user mod reports status to `hc` and bounded workers can run interactively.

## Space coordinator design

1. You open the space and talk to its active coordinator.
2. The coordinator writes the brief in `.agents/briefs/` and confirms the plan with you only when the task is ambiguous or risky.
3. It picks a pool with `ai-usage --json` and checks free memory and load.
4. It creates a worktree and branch from a recorded base SHA and starts the worker with `hc run --bg --label brief=<task> --label pool=<pool>`.
5. It waits with `hc wait --children any`; the worker reports with `hc send` and a path to its result.
6. A read-only reviewer on a different model checks the exact diff, and the coordinator reruns the checks itself.
7. Clean review, passing checks and no open brief items: the coordinator merges into the local branch.
8. Cleanup: `hc kill` and `hc rm` the worker, remove the merged worktree, add lessons to the repo's `AGENTS.md`.

You are asked only for: a blocking review finding still open after one fix round, a conflict it can't resolve safely, changes to secrets, auth, payments, data migrations or data deletion, an agent blocked on a permission prompt, and every push or deploy.

Ground rules from the Amp research:

- One writer per worktree; a worktree separates files, not ports, databases or merge conflicts.
- If two workers touch the same files, stop one and run them in order.
- A worker's "done" is a notification, not proof; git, tests and the report decide.
- Agent messages never approve a merge, push or deploy.

## Task brief contract

Every task gets one short brief that any fresh Claude, Codex, Amp or Pi session can pick up without the old transcript.

```markdown
# Task: <id> <one-line goal>
Acceptance: <checks that prove it is done>
Scope: <repo>, base <SHA>, worktree <path>, files in scope, non-goals
Approved: <what you approved and when>; still needs approval: <anything critical>
Owner: coordinator <space>; worker <agent/model/pool>, resume <session or thread ID>
Result: candidate <SHA>, checks run and skipped, artifact <link>
Next: <the single next action or decision>
```

A worker's report through `hc send` is one line: task ID, done or blocked, candidate SHA, path to its full report.
Test before relying on it: a fresh session given only the brief should name the next action.

## Workers and accounts

| Worker | Launch in `hc` | Good for | Watch out for |
| --- | --- | --- | --- |
| Claude Code | `ai-launch claude work` | Hard features, debugging, refactors, review | Auto memory off in workers |
| Codex | `ai-launch codex work --yolo --no-daemon` | Features, hard fixes, review on a different model | Yolo also disables its sandbox; workers never push |
| Amp | `amp`; overflow on an orb with `amp -ox` | Extra capacity, remote work when this machine is full | Its Claude route shares the same subscription windows; no extra Claude quota |
| Command Code | `implementer-cmd` template | Bulk edits: tests, docs, lint, renames | The `hc-status` mod reports worker status to `hc` |
| Pi | `implementer-pi` template | Evaluate OpenCode Go models on bounded worker tasks | Defaults to Kimi K3.1 Pro and reports status to `hc` directly |
| agy | `implementer-agy`, `reviewer-agy` | UI, large-context reading, research; third review model | Auto-approves in its worktree; quota from `agy usage --json` |

**Login-folder launcher.** `ai-launch claude <personal|work|alt|sprdh>` or `ai-launch codex <personal|work>` uses a private folder at `~/.local/share/ai-launch/<tool>-<account>/`.
It links an explicit list of author files and the transcript directory.
Credentials and other account-specific state stay local to each folder.
Codex opens the SQLite databases at the canonical default-home location and uses a fixed link to its sessions directory.
The default CLIs keep the Personal account and can reopen finished worker sessions by ID.
See [ai-launch setup](../scripts/README.md#ai-launch---per-account-worker-sessions).

**Resources.** This machine has 16 cores and 14 GB of RAM, with about 4 GB free in normal use, so memory is the limit.
Before each local launch the coordinator keeps `MemAvailable` above 3 GB, budgets about 1.5 GB per worker and keeps the 1-minute load below the core count.
Caps: 3 workers per space and 6 overall.
When the machine is short, the task waits or goes to an Amp orb.

**Amp orbs.** An orb is a cloud machine for one Amp thread: `amp -ox "<task>"` starts one, `--orb-size` picks the size, and `amp sync --apply <thread>` brings the branch into a local worktree.
Inference still runs on your linked providers (no Amp fee); runtime comes from the tier's included orb hours (750 a1.small hours a month on Megawatt, 620 left on 2026-12-05).
Amp allows a burst of 20 orbs, then one more every five minutes.
Caveats: orbs run in execute mode, which stops when a tool needs approval, and orbs should use the ChatGPT subscription, not Claude (see Terms).

**Command Code plan.** Decided 2026-12-07: stay on Command Code's Go plan and use OpenCode Go through Pi for bulk work instead of upgrading.
The GOAT notes below are kept for reference. Earlier proposal: take GOAT ($10 a month, up to $20 per 5 hours, $50 a week, $100 a month, API access included).
MOAT only pays off when credit spend beyond a plan is regular.
GOAT credits are per model; the best value for bulk work:

| Use | Model | Monthly credit on GOAT |
| --- | --- | --- |
| Mechanical edits, docs, lint | DeepSeek V4.1 Flash, GLM-5.3 Flash | $100 each |
| Normal features in existing patterns | GLM-5.3, GLM-5.2 | $70 each |
| Longer coding sessions | Kimi K2.7 Code | $60 |
| Harder tasks, sparingly | Qwen 3.8 Max, Kimi K3.1 Pro | $20 each |
| Avoid here | Claude Sonnet 5.5 ($10 credit) | Use native Claude instead |

**Terms.**

- Anthropic: its Claude Code legal page bars third-party apps from offering Claude.ai login or routing plan credentials, but its help article on the Agent SDK (updated 2026-10-07) says third-party apps built on the SDK draw from your plan limits.
  Amp's Claude support runs through the Agent SDK and works in orbs, so the linked Claude subscriptions stay (checked 2026-12-07).
  They add no extra quota: Amp's Claude use counts against the same 5-hour and weekly limits as Claude Code.
  Pi has no such route, so Claude logins never go into Pi.
- Antigravity (section 6 of Google's terms): calling the unmodified harness from another agent and headless `agy -p` are allowed; reusing its OAuth tokens, modifying or proxying it, and pooling access are not.
  The penalty is Antigravity access only, with an appeal.

## Herdr layout: the space board

A new herdr-app mod beside the coordinator pane, mocked up in the map (look approved 2026-12-05).

Look:

- Herdr theme colours; the gold accent only marks the active tab and the prompt.
- Colour is for status only: amber working, red needs you, green merged, blue on an orb, lilac reviewing.
- Compact sections with small uppercase labels and thin dividers; no cards, glows, gradients or taglines.
- Quota bars stay grey and turn amber past 50% used and red past 80%.
- A worker that needs you gets a red-tinted row with its prompt and an Enter-to-open hint.
- The coordinator pane header carries model, account, 5h and 7d quota, and context used.

Data:


- Brief: the checklist from the space's brief file, refreshed on change.
- Workers: `hc ls --json` children of the coordinator with their `brief=` and `pool=` labels, every 3 s while visible.
- Merge queue: worktrees and reviewer reports, every 10 s.
- Quota and resources: `ai-usage --json` every 5 minutes (agy excluded), plus free memory and load.
- Worker strip under the coordinator: worker tabs plus `hc read --lines 6` on the selected one; Tab cycles, Enter opens a split, Esc hides it.
- Toggle the board with `Ctrl+Shift+A` (`Ctrl+B a`) and the strip with `Ctrl+Shift+U` (`Ctrl+B u`); both pause polling while hidden.
  `Ctrl+Shift+B` stays the sidebar toggle.
  `Ctrl+Shift+D` stays the overview across spaces.

## Review and artifacts

- Diff review: [Plannotator TUI](https://github.com/plannotator/plannotator-tui) supports Herdr Core and sends line comments back with `hc send`.
- Claude artifacts are owned by the signed-in account; switching accounts with `ai-account` changes who owns new ones (this is why the original plan doc became unreachable from a Personal session).
  Link each artifact from the task brief, and keep the plan itself in this repo.
- Amp artifacts are tied to the Amp thread; the research artifact is public and shows `file://` paths from this machine.
- Keep test output and reports as local files referenced from the brief.

## ADE landscape: features worth taking

Checked on 2026-12-03 against the ADE tier list (Dec 2026), vendor docs and [CodeBrief's review of 32 coding agent apps](https://codebrief.com/2026/11/32-coding-agent-apps-reviewed/).
Nothing was installed by hand.
Caveats: CodeBrief's author ranks their own app first, and [Cloudroom's blog](https://www.cloudroom.dev/blog/t3-code-cloudroom-tier-list) describes a dispute over the tier list.

| # | Feature | Who has it | Value for us | How we get it |
| --- | --- | --- | --- | --- |
| 1 | A model routes prompts to the right session | Synara, Claude desktop, Cloudroom, Codealong | High | The coordinator plus the space board |
| 2 | Phone supervision with push | Paseo, T3 Code, Herdr apps | High | Herdr's phone app |
| 3 | Desktop alert when an agent needs you | Diri, Paradev, notch apps | High | Noctalia plugin reading `hc` |
| 4 | Several accounts per tool | T3 Code, bb | High | Login-folder launcher |
| 5 | Hand a task between agents mid-way | T3 Code, Synara | Medium | Brief plus branch |
| 6 | Tasks that outlive chats, todos that block merges | Traycer, Cloudroom, Diri, Conductor | Medium to high | Brief contract and merge gate |
| 7 | Automatic PR review | Orca, Paseo | Medium | Reviewer worker on every branch |
| 8 | Diff-line comments back to the agent | super.engineering | Medium | Plannotator |
| 9 | Search across every CLI's sessions | Orca, Codealong | Medium | [`ai-sessions`](../scripts/README.md#ai-sessions---search-every-clis-sessions) (decision 21) |
| 10 | Remote machines in one sidebar | Herdr, Diri, MonoCode, Zeron | Low | Already in Herdr |

Linux-ready apps: T3 Code (dropped, decision 9), Paseo, Cloudroom, super.engineering, Herdr.
Mac first or unstated: Synara, Diri, Tern, MonoCode, Orca, Traycer, Paradev, bb, Conductor.
Cloud or own agent: Capy, Replicas, Devin, Factory.

## Pi and Oh My Pi

Pi 1.8.0 is installed through mise and is the Phase 3 harness for evaluating OpenCode Go models in coordinator-managed worktrees.
It launches interactively via `implementer-pi` with Kimi K3.1 Pro, and the coordinator can select another Go model with a [direct launch](../herdr-core/README.md#start-pi-on-another-opencode-go-model).
The user signs in to Pi with an OpenCode Go API key. [Pi setup](../pi/README.md)

Pi reports native OSC 7501 status and registers OSC 7577 recovery commands for kept Herdr terminals.
It stores JSONL sessions under `~/.pi/agent/sessions/` by default, and `pi --session <id>` resumes a saved session.
In any Herdr pane, the Stow package loads the shared push guard for every Pi model Bash or PowerShell tool call.
User-entered `!cmd` commands skip the tool-call guard and still inherit the Pi process environment.
Recovered Herdr workers retain the shell-call guard and the extension restores the Git push URL backstop when `GIT_CONFIG_COUNT` is absent.
Before automatic dispatch, verify one live turn, a resume by ID from a second shell, and recovery of a kept terminal.

Oh My Pi (`omp`) stays out of the pilot and worker rotation.

### OpenCode Go roles (evaluation, 2026-12-07)

Go models take the many low-effort tasks, so Claude and Codex stay free for larger and complex work.
The 5-hour limit is one meter shared by every Go model, and each model's spend counts against it in proportion to its monthly credit: about 23% of a model's credit fills the meter.
So a $15-credit model fills it at about $3.5, Kimi K3.1 Pro at about $14, DeepSeek V4.1 Flash at about $23 and GLM-5.3 at about $45.
Models are picked by quality and meter share per task, not by dollar price.

| Role | Model | Backup | Meter per task | Evidence |
| --- | --- | --- | --- | --- |
| Bulk implementer (`implementer-pi`): tests, docs, renames | Kimi K3.1 Pro | GLM-5.3 when the meter is tight | about 2.4% (GLM-5.3 about 0.8%) | Blind grades 9 and 8 on two test tasks, no rule breaks; its docs task merged |
| One-shot text (`ai-commit`) | DeepSeek V4.1 Flash | none | under 0.1% | Every model wrote 8 of 8 commit messages correctly; DeepSeek cost $0.015 for all 8 |
| Routine second-opinion review | DeepSeek V4.1 Flash | none | under 0.1% | Found 5 of 6 planted bugs |
| Review that matters | Kimi K3.1 Pro | none | about 0.8% | Found all 6 planted bugs with no false alarms |
| Harder work | Claude or Codex | none | none | Not a Go role |

Left out of routine roles: Qwen4 Max, MiniMax M4 and GLM-5.4 score well but use 5 to 7% of the meter per task, and GLM-5.4 broke the brief's rules once.
DeepSeek is not used to write code unsupervised: its tests leaked the real `HOME` and `GIT_DIR`.
The bug-fix task was not decided: Kimi's fix added generated prompts under `agents/.opencode/agents/`, which Stow would install into `~/.opencode/agents/`, so it was not merged.

Run a read-only review with Pi:

```sh
git diff main...feat/example > review.patch
pi -p --provider opencode-go --model deepseek-v4.1-flash --thinking high --tools read,grep,find,ls @review.patch 'Review this diff. Findings first, severity-tagged.'
```

## Cleanup backlog

- [x] Retire `crew` and remove its CLI, integrations, and tests.
- [x] Fix `make agents-sync` (2026-12-05: AWS folders replaced with links; backups in `~/.local/share/agents-skills-backup-2026-12-05`).
- [x] Point the Noctalia agents plugin at `hc`.
- [x] Track `hc` worker templates in the `herdr-core` stow package.
- [x] Retire tools the coordinator replaced (2026-12-07): `gate` and its skills, `git-wt`/`wt`, `ai-branch-name`, `codex-account-login`, `tmux-agents`.
- [x] Harness-neutral layout (2026-12-07): shared skills in `agents/skills/`, role prompts in `agents/roles/`, `GATE_MANAGED` renamed to `AGENT_WORKER`.
- [x] Move the `commit` alias and lazygit's AI commit from OpenCode to `ai-commit` (Pi, DeepSeek V4.1 Flash on OpenCode Go).
- [x] Uninstall OpenCode 1.x and 2.x and drop the `opencode` package once nothing uses it (2026-12-07).

## Open questions

- [x] Command Code: stay on the Go plan; GOAT not taken, because OpenCode Go (through Pi) became the bulk pool (2026-12-07).

## Rollout

Each phase starts only after the one before works in daily use.

1. Phase 0, done 2026-12-06: Herdr Core default, legacy orchestrator removed, `hc` templates, login-folder launcher (`ai-launch`), brief format.
   Gate passed 2026-12-06: a fresh Claude Work worker from the `implementer-claude` template resumed a half-done task from its brief alone, with no prompts or extra context.
   The test first exposed three startup gaps, all fixed: the hc server's PATH lacked `~/.local/bin` and mise (now set in `zshenv`), new login folders stalled on Claude's first-run screens (workers now refuse until first-run is done), and briefs sat outside the worker's folder (Claude workers now get `.agents/briefs` only).
2. Phase 1, done 2026-12-06: one space, one coordinator, one worker, the full route including the merge gate.
   Gate passed 2026-12-06 on two real tasks (Noctalia sessions on `hc`, then its review follow-ups): workers resumed from briefs alone, a worker killed mid-task was replaced by a fresh one that continued from the brief's Progress lines, and a fix round ran from the brief alone.
   Lessons: briefs with numbered items, one commit per item and a Progress line after each make recovery reliable; `reviewer-codex` must not run tests in its read-only sandbox and reports in its final message if `hc send` fails.
3. Phase 2, now: several workers across pools, resource gate, reviewer worker, space board, Noctalia alerts.
   Built 2026-12-06: resource gate, reviewer worker, space board (board column, worker strip, Claude pane header).
   Built 2026-12-07: Noctalia "needs you" alert and a push guard every worker shares (a git-level block in the templates plus a PreToolUse hook), run as two workers on different pools at once.
   All Phase 2 features are built.
   Gate (a testing period after the features, not feature work): two weeks of daily use without lost approvals or overlapping writes.
   Gate passed 2026-12-23 (decision 18).
4. Phase 3: pilots: Command Code bulk tier, agy, Amp orb overflow, Pi; all four verified on live tasks 2026-12-07.
   Adopt only what saves time; keep the rest as fallbacks.
   Decided 2026-12-23 (decision 19): all four adopted for their narrow roles; Pi's automatic recovery after SIGKILL still waits on herdr-core#565.
5. Phase 4, done 2026-12-25: the shared push guard's Go reading (Phases 3a-3c and 4a-4c of `docs/push-guard-parser.md`) and its graduation (Phase 6, decision 23).
   Every merge went through a different-model review, one fix round and the coordinator's rerun of the corpus differential; the reviews caught blocking losses the tests missed in Phase 3a (2), 3b (4), 3c (1), 6 (5), the Command Code guard (2) and `ai-sessions` (4).
   The agentic setup in this plan is complete; open follow-ups are in `TODO.md`.
