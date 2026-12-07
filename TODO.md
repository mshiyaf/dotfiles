# TODO

## Herdr Core (`hc`) as the agent runtime

Agents work through Herdr Core by default (see `agents/AGENTS.md` and the `herdr-core` skill).
The workflow is one Claude session that manages everything, delegating through `hc`.
Plan, decisions and open questions: [docs/agentic-setup-plan.md](docs/agentic-setup-plan.md); visual summary: [Agentic setup map](https://claude.ai/artifact/4PJAFWL26uEwyBqihKfuY6).
Research it builds on: [Agentic development setup: Herdr, Claude, and Pi](https://ampcode.com/artifacts/agentic-development-setup-herdr-claude-and-pi-2b8f8ca0-2250-44c5-b0fc-e056b9093c20) (Amp, public).

- [ ] Design a space-based coordinator: one coordinator agent per Herdr space (project or task), delegating to workers through `hc run --bg` with templates, `hc wait --children`, and `hc send` reports.
  Decided (2026-12-03): no main Claude above the spaces; the user talks to each space's coordinator directly and switches spaces to move between projects.
  Decided (2026-12-03): every implementer gets its own git worktree and branch; the coordinator reviews and merges each branch.
  Decided (2026-12-03): the coordinator is always Claude.
  Phase 0 and Phase 1 done (gates passed 2026-12-06); Phase 2 features all built (2026-12-07): resource gate, reviewer worker, space board, Noctalia alert, push guard; next the two-week gate (rollout in the plan doc).
  Workers can be Claude (2 accounts), Codex (2 accounts) or Amp, chosen by remaining quota (`ai-usage --json`); model and effort are chosen by task complexity.
  Decided (2026-12-03): `ai-account switch` sets one login per tool for the whole machine, so second accounts run as native workers through a login-folder launcher, not through Amp.
  Hard requirement: every session, from any account, resumes from any terminal with plain `claude --resume` / `codex resume`.
  Amp stays an extra worker; `ai-usage` reports its quota as unknown.
  Decided (2026-12-03): any tool we adopt must run the real CLIs and leave sessions in their normal place.
  T3 Code is dropped: OpenCode history kept inside it couldn't be resumed elsewhere, and Herdr's phone app already opens the real terminal.
- [ ] Pilot two extra worker pools (checked 2026-12-05; map: [Agentic setup map](https://claude.ai/artifact/4PJAFWL26uEwyBqihKfuY6)).
  Command Code (`cmd`): bulk tier for tests, docs, lint and renames on cheap open models on the Go plan (decided 2026-12-07: GOAT not taken; OpenCode Go through Pi is the bulk pool).
  The `implementer-cmd` template launches interactive workers and the `hc-status` mod reports their status.
  Verified 2026-12-07 on a live task (`noctalia-media` tests): good tests after one review round, about 2% of the weekly limit.
  agy: UI, large-context reading and research on its own Google quota.
  Google's terms (section 6) allow calling the unmodified harness from another agent and headless `agy -p`; they ban reusing its OAuth tokens, modifying or proxying it, and pooling access.
  So: official binary only, no login-folder launcher or account switching, and never its tokens in another tool.
  Decided 2026-12-07: agy workers start like any other with `implementer-agy` (`--dangerously-skip-permissions`), review with `reviewer-agy`, and quota comes from `agy usage --json`.
  Verified 2026-12-07 on a live task (Herdr README audit): accurate findings, but 41% of the Starter weekly limit, so large-context jobs only. Each new worktree asks the user to trust the folder before the first task arrives.
  Amp orb overflow: verified 2026-12-07 with `amp -ox --orb-size a1.small` and the task on stdin.
  A read-only check came back in under 3 minutes; a code task pushed one `orb/<task>` branch (user approved), which the coordinator fetched, scanned with gitleaks, reviewed and merged like any worker branch.
  Orbs run on Amp's default mode (Opus on the Claude Personal subscription), so they add machine capacity, not quota; they see only pushed commits, and Amp's commit hook adds `Amp-Thread-ID` and `Co-authored-by` trailers that the coordinator strips before merging.
- [ ] Pilot Pi as the OpenCode Go worker harness with `implementer-pi`.
  Pi is installed and the template defaults to Kimi K3.1 Pro (model evaluation, 2026-12-07).
  Verified 2026-12-07: a live turn, and a resume by session ID from a second shell (`pi -p --session <id>`).
  Open: Herdr Core 0.1.23 discards Pi's registered resume command after SIGKILL, so automatic Pi recovery for that signal needs support from Herdr Core ([herdr-core#565](https://github.com/herdrdev/herdr-core/issues/565)).
  Verified manual recovery from the kept shell for a direct Pi launch and the worker command line. [Pi recovery steps](pi/README.md#recover-a-kept-worker-after-sigkill)
  See the [Pi setup](pi/README.md) and the [worker plan](docs/agentic-setup-plan.md#pi-and-oh-my-pi).
- [ ] Build a "space board" herdr-app mod beside the coordinator pane: brief checklist, running workers (`hc ls --json` with `brief=` / `pool=` labels set at `hc run`), merge queue, quota (`ai-usage --json`, agy excluded) and a worker preview drawer (`hc read`).
  Toggle on `Ctrl+Shift+B`, pause polling while hidden. Look approved 2026-12-05; mock-up in the [Agentic setup map](https://claude.ai/artifact/4PJAFWL26uEwyBqihKfuY6), spec in the plan doc.
- [x] Read live sessions from `hc` in the Noctalia agents plugin (`noctalia/.config/noctalia/local-plugins/agents/usage.py`).
