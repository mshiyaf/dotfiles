# TODO

## Push guard

- [x] Fix the Python reading's crashes (ValueError) on comments with apostrophes (`echo a # don't`) and heredocs (`python3 - <<'PY'`, heredocs inside `hc run '...'`): 5 real false blocks in the shadow log 2026-12-09/10.
  Fail closed on a crash stays (decided 2026-12-10); the "trust Go when Python crashes" rule was dropped after two reviews found Go cannot see code in rc files, scripts run by path, variable `find -exec`, or git `include.path`.
  That work is kept on branch `park/push-guard-go-trust`; brief in `.agents/briefs/done/push-guard-false-blocks.md`.
- [x] Close four older gaps both readings allow on main: `git for-each-repo --config=<key> push`, `ssh host 'git push'` (Phase 3b), zsh glob qualifier `ls *(e:'git push':)`, `x="git push"; echo ${(e)x}` (Phase 3c, merged 2026-12-25 at `a78ae61`).
- [x] Push guard Phase 6 (graduation), merged 2026-12-25 at `eb9be20`: with the Go binary built the Go reading decides alone; `push-guard.py` runs only when the binary is missing.
  Hook p95 39.8 ms -> 6.9 ms; the Python false positives (`git -C $VAR` with VAR set in the text, ValueError on apostrophes and heredocs, the brace word limit for data programs) stop; corpus 126 of 522 main denials now allowed, none pushes in the oracle.
- [x] Decided 2026-12-25: an inherited program word (`$g push`, `"$D/$t" x` where the text does not set them) stays allowed, as on main.
  Each agent Bash call starts a fresh shell, so the agent cannot set the value in one call and use it in the next; always asking would prompt on `$EDITOR file`, `$PYTHON x` and similar.
  The Phase 6 fuzz with variables set found 13 of 41,880 settings that push only this way.
- [ ] Close the forms that neither the Go reading nor `push-guard.py` covers: programs that start a command later or elsewhere (`git submodule foreach 'git push'`, `git rebase --exec 'git push'`, `git bisect run git push`, `tmux new -d 'git push'`, `at`).
  Git itself in an inherited variable (`$g push`) stays allowed by decision (see above).
  Main allowed all of these before Phase 6 too; see "Phase 6 status" in `docs/push-guard-parser.md`.
- [x] Close the ai-account sign-in edge cases left open at merge (2026-12-11): cancel while waiting for the lock, failed daemon restart after commit, daemon status timeout, stale-lock race, panel switch timeout. Details in `.agents/briefs/done/agents-panel-fixes.md`.
  Follow-up NITs (review 2026-12-11): `switch` ignores Ctrl-C during the 45 s lock wait (ai-account:290); the panel's switching flag has no fallback if the stream ends without the exit marker (service.luau:345); the panel test only scrapes source.
- [x] (Done: the Command Code guard runs the shared wrapper with `--client commandcode`, which reads `args` and key aliases; since Phase 6 its own Python push check runs only when the Go binary is missing.) Command Code still uses the Python-only push guard, with known gaps: `tool_input.args` (`command: "git", args: ["push"]`) and key aliases (`cmd`, `script`, `shell`...) are not checked. Branch `park/cmd-push-guard-go` was parked after 4 reviews; restart with a tiny hook and the normalisation in the shared wrapper (details in `.agents/briefs/done/cmd-push-guard-go.md`).
- [x] (Done: Phase 4a, 4b, 4c and Phase 3a-3c are merged.) Push guard Phase 4 (gates) restart: part (a) merged 2026-12-13 at `fbf1f13` (corpus replay, report safety, Go-vs-Python comparison test, main-vs-branch differential, 7 add-an-ask Go fixes; corpus 93/39,684 extra Go asks).
  Next: (b) value and call inference that keeps main's reading and unions, recursively (11 parked commits sorted to (b) in `.agents/briefs/done/push-guard-p4a.md`, plus the `--shallow-file` gitOptions gap); (c) fuzz generator and an oracle whose end signal the tested command cannot forge (Claude builds, Codex reviews).
  Parked attempt on `park/push-guard-p4`, history in `.agents/briefs/done/push-guard-go-p4.md`. Phase 3 waits on (b) and (c).

## Requirements capture

- [ ] Build `transcribe` and the `req-doc` skill (parked 2026-12-09).
  Goal: drop audio, notes, PDFs and screenshots into `~/reqs/<space>/<topic>/sources/` (space: `sprdh`, `texol`, `personal`) and ask the Claude coordinator to "process" the folder.
  `transcribe` (in `scripts/`): ElevenLabs Scribe batch by default (about 4.5 free API hours a month, speaker labels, word timestamps), Soniox async with `--engine soniox` (no free API hours for new signups).
  It writes a speaker-turn transcript with timestamps next to each file and skips files already done.
  API keys live in files only the user creates; agents run the command but never read or print the key; tests use a fake server.
  `req-doc` skill: decides new requirement vs change to something existing (or the user says), then writes `requirement.md` in the topic folder.
  New: problem, goals, users, scope in and out, functional requirements, acceptance criteria, open questions.
  Change: current behaviour, what changes, what stays, impact, acceptance criteria, open questions.
  Both: sources list, each source's claims with timestamps, conflicts flagged, nothing approved until the user says so.
  The user decides per recording what may go to a cloud vendor.
- [ ] Finish the change-capture research (parked 2026-12-09), repo `~/dev/github.com/mshiyaf/change-capture`, its own Herdr space and coordinator.
  Briefs in its `.agents/briefs/`: A transcription and E pilot tools are written and reviewed, with fix rounds running (A: 7 minor, E: 9 blocking, then an Opus re-review); nothing merged to main yet.
  Not started: B Android capture (planned on Codex Work), C Drive and safety, D final MVP spec (after A, B, C and E merge).
  Findings so far: Galaxy AI transcription does not support Malayalam; Soniox API has no free hours for new signups; n8n is a poor fit (Docker, own OAuth client, stops when the laptop sleeps); Samsung Notes lost OneNote sync and has no Linux client.
  Resume: tell its coordinator to merge A and E after review, then launch B, C, then D.

## Herdr Core (`hc`) as the agent runtime

Agents work through Herdr Core by default (see `agents/AGENTS.md` and the `herdr-core` skill).
The workflow is one active coordinator per Herdr space, delegating through `hc`.
Plan, decisions and open questions: [docs/agentic-setup-plan.md](docs/agentic-setup-plan.md); visual summary: [Agentic setup map](https://claude.ai/artifact/4PJAFWL26uEwyBqihKfuY6).
Research it builds on: [Agentic development setup: Herdr, Claude, and Pi](https://ampcode.com/artifacts/agentic-development-setup-herdr-claude-and-pi-2b8f8ca0-2250-44c5-b0fc-e056b9093c20) (Amp, public).

- [x] Design a space-based coordinator: one coordinator agent per Herdr space (project or task), delegating to workers through `hc run --bg` with templates, `hc wait --children`, and `hc send` reports.
  Decided (2026-12-03): no main Claude above the spaces; the user talks to each space's coordinator directly and switches spaces to move between projects.
  Decided (2026-12-03): every implementer gets its own git worktree and branch; the coordinator reviews and merges each branch.
  Updated (2026-12-16): Claude is the default coordinator, and Codex can take over from the same brief when Claude reaches a usage limit and Codex has quota available.
  Phase 0 and Phase 1 done (gates passed 2026-12-06); Phase 2 features all built (2026-12-07): resource gate, reviewer worker, space board, Noctalia alert, push guard; the two-week gate passed 2026-12-23 (plan decision 18).
  Workers can be Claude (2 accounts), Codex (2 accounts) or Amp, chosen by remaining quota (`ai-usage --json`); model and effort are chosen by task complexity.
  Decided (2026-12-03): `ai-account switch` sets one login per tool for the whole machine, so second accounts run as native workers through a login-folder launcher, not through Amp.
  Hard requirement: every session, from any account, resumes from any terminal with plain `claude --resume` / `codex resume`.
  Amp stays an extra worker; `ai-usage` reports its quota as unknown.
  Decided (2026-12-03): any tool we adopt must run the real CLIs and leave sessions in their normal place.
  T3 Code is dropped: OpenCode history kept inside it couldn't be resumed elsewhere, and Herdr's phone app already opens the real terminal.
- [x] Pilot two extra worker pools (checked 2026-12-05; map: [Agentic setup map](https://claude.ai/artifact/4PJAFWL26uEwyBqihKfuY6)).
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
  Adopted 2026-12-23 for their narrow roles (plan decision 19).
  Orbs run on Amp's default mode (Opus on the Claude Personal subscription), so they add machine capacity, not quota; they see only pushed commits, and Amp's commit hook adds `Amp-Thread-ID` and `Co-authored-by` trailers that the coordinator strips before merging.
- [x] Pilot Pi as the OpenCode Go worker harness with `implementer-pi` (adopted 2026-12-23, plan decision 19).
  Pi is installed and the template defaults to Kimi K3.1 Pro (model evaluation, 2026-12-07).
  Verified 2026-12-07: a live turn, and a resume by session ID from a second shell (`pi -p --session <id>`).
  Waiting upstream: Herdr Core 0.1.23 discards Pi's registered resume command after SIGKILL, so automatic Pi recovery for that signal needs support from Herdr Core ([herdr-core#565](https://github.com/herdrdev/herdr-core/issues/565)).
  Verified manual recovery from the kept shell for a direct Pi launch and the worker command line. [Pi recovery steps](pi/README.md#recover-a-kept-worker-after-sigkill)
  See the [Pi setup](pi/README.md) and the [worker plan](docs/agentic-setup-plan.md#pi-and-oh-my-pi).
- [x] Build a "space board" herdr-app mod beside the coordinator pane: brief checklist, running workers (`hc ls --json` with `brief=` / `pool=` labels set at `hc run`), merge queue, quota (`ai-usage --json`, agy excluded) and a worker preview drawer (`hc read`).
  Toggle on `Ctrl+Shift+B`, pause polling while hidden. Look approved 2026-12-05; mock-up in the [Agentic setup map](https://claude.ai/artifact/4PJAFWL26uEwyBqihKfuY6), spec in the plan doc.
  Built 2026-12-06 (`space-board`, `worker-strip` and `pane-header` mods), in daily use.
- [x] Read live sessions from `hc` in the Noctalia agents plugin (`noctalia/.config/noctalia/local-plugins/agents/usage.py`).
- [x] Cross-CLI session search `ai-sessions` (plan decision 21): search Claude, Codex, Amp, Pi and agy sessions across every login folder and print the resume command.
