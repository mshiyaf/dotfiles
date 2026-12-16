# Agentic Development Workflow

A practical guide to the agentic setup in these dotfiles - **what to run when**, and **what
every piece is for**. Its shared instruction and skill layer spans six AI coding tools
(Claude Code, Codex, Kimi Code, Amp, CommandCode, Google Antigravity) and four
stow packages (`agents/`, `scripts/`, `commandcode/`, `antigravity/`).

- New here? Read **Part 1** (the mental model) once, then keep **Part 2** (playbooks) open while you work.
- Looking up a specific skill, role, or config? Jump to **Part 3** (reference).
- Package-level details live in [`agents/README.md`](../agents/README.md) and
  [`scripts/README.md`](../scripts/README.md).

---

## Part 1 - The mental model

### Six tools, one shared brain

| Layer | Shared across all 6? | Where it lives |
|---|---|---|
| **Instructions** (`AGENTS.md` / `CLAUDE.md` / `GEMINI.md`) | ✅ identical | `agents/AGENTS.md` → linked into each tool; Amp reads `~/AGENTS.md` |
| **Skills** (59) | ✅ identical | `agents/skills/` → linked into each tool; Codex and Pi discover `~/.agents/skills`; Amp discovers `~/.claude/skills`; CommandCode discovers `~/.commandcode/skills`; Antigravity discovers `~/.gemini/antigravity-cli/skills` |
| **Subagents** (10 generated roles + native built-ins) | partly | `agents/roles/` prompts → generated Claude/Codex files; Kimi, Amp, CommandCode, and Antigravity compose skills with native agents/tools |
| **Config** | ❌ per-tool | Claude `settings.json` / Codex `config.toml` / Kimi `config.toml` / Amp `settings.json` / CommandCode `settings.json` / Antigravity `settings.json` |

Skills are the shared command layer.
Subagent prompts are canonical in `agents/roles/` and generated into Claude Code and Codex formats with per-harness model maps.
Kimi composes those shared skills with its native `coder`, `explore`, and `plan` subagents using
the conditional role-routing rules in `agents/AGENTS.md`.
Kimi Code does not currently document a mechanism for independently model-pinned custom role
agents equivalent to the generated Claude and Codex role files, so Kimi roles use the active
session model.
Amp uses the shared skills with native tools such as `Task`, Oracle, Finder, and Librarian rather
than generated custom role files.
CommandCode reads the shared `AGENTS.md` and skills directly and composes them with its native agents and taste-learning layer.

### The layers - what fires when

- **Skills** = portable *knowledge* (a checklist / lens / procedure). Available in all six
  tools. In Claude a skill is invocable as a slash (`/ceo-review`) or auto-activates by
  description; in Codex it is invocable as `$ceo-review`;
  in Kimi use `/skill:ceo-review`; in Amp ask for the skill or let the model select it;
  in CommandCode use `/skills` or ask for it (import the shared set once with `/import claude`).
  **Rule: want a capability everywhere → make it a skill.**
- **Subagents** = named *roles* (`reviewer`, `critic`, `architect`…) generated for Claude Code and Codex.
  `agents/roles/` is canonical for prompts; each harness gets its own generated files.
  Kimi uses shared skills plus native subagents rather than generated custom role files.
- **Scripts** (`scripts/.local/bin`, on `$PATH`) = plain CLI tools the human or an agent runs:
  `ai-usage`, `ai-account`, `ai-launch`, `agents-sync`.
- **Herdr Core** provides the separately installed `hc` CLI for coordinating workers in parallel.

### The sprint shape

```
Think → Align → Plan → Plan-review → Build → Review → Test → Ship → Handoff/Reflect
```

### Model routing

`agents/models.json` maps each role to a model per harness; see [Subagents](#subagents---two-harnesses).

---

## Part 2 - Playbooks

Each step names the skill to use and, where it helps, the role that suits it.
Invoke skills as shown in [Part 4](#part-4---cross-tool-cheatsheet).

### Optional front door - Grill requirements

*Goal: resolve consequential decisions before planning or implementation.*

Use `grill-me` only when you explicitly want a thorough interview.
Serial mode asks one dependency-aware question at a time; frontier mode batches all currently
independent questions.
The agent investigates facts itself, recommends an answer for each decision, tracks assumptions,
and waits for confirmation before acting.

### 1. Planning a product

*Goal: decide whether and what to build before designing anything.*

1. Use `grill-me` first when the problem, users, constraints, or success criteria need deliberate alignment.
2. `research` - gather live context (`researcher`).
3. `autoplan` - produce verified facts, decisions, assumptions,
   acceptance criteria, test seams, and dependency-ordered vertical slices (`architect`).
4. `ceo-review` on the idea - founder lens: is the problem real, who's the user, what to
   cut, stronger alternatives (`critic`). **Framing before features.**
5. Capture the agreed scope + non-goals in the repo's `AGENTS.md` (seed with `init-agents-md`).

### 2. Client proposal / estimation

*Goal: turn requirements into commercially safe estimates and proposal text without hiding scope risk.*

1. `effort-estimate` - structured effort, timeline, and cost estimate. Defaults to INR unless another currency is specified.
2. `proposal-writing` - draft a business proposal from requirements, notes, or sample references.
3. `proposal-writing` again as a review - clarity, missing sections, scope ambiguity, assumptions, exclusions, and timeline consistency.
4. Commercial review with `proposal-writing` and `effort-estimate` - pricing, AMC, hosting, payment terms, third-party costs, add-ons, and commercial risk.
5. `prototyping-proposals` - create a prototype plan, HTML prototype, or image prompts from the reviewed proposal for the initial client conversation.
6. Use `eng-review` for complex technical feasibility and `ceo-review` for final business/scope sanity before sending numbers.

### 3. Planning a feature

*Goal: a locked, reviewed implementation plan - no code yet.*

1. Use `grill-me` when important product or architecture decisions remain unresolved.
2. `autoplan` - implementation plan with observable acceptance criteria, test seams,
   assumptions, and independently verifiable vertical slices (`architect`).
3. `eng-review` - architecture, data flow, edge cases, tests, failure modes (`architect`).
4. `design-review` - if there's UI: flow, design-system fit, a11y, AI-slop.
5. `ceo-review` - scope/value gut-check (`critic`).
6. Lock the plan; only then build.

### 4. Building

*Goal: implement in small, isolated, repo-patterned changes.*

1. Work in your main agent session.
2. Use the **`grounding`** skill when touching unfamiliar APIs/versions - forces verification
   against real code instead of hallucinating signatures.
3. Give each worker a brief with desired behavior, acceptance
   criteria, non-goals, authority, exact verification, relevant artifacts, and blockers.
4. Isolate the work in a worktree so it never disturbs your main checkout → **Playbook 10**.

### 5. Fixing a bug

*Goal: reproduce first, then fix, then prove it's fixed.*

1. `investigate` - establish one deterministic red-capable command before
   theorizing, then find the root cause with **`systematic-debugging`** (`debugger`).
2. Fix it.
3. Rerun both the minimized regression and the original, unminimized user scenario.
4. Exercise the changed behavior and report what still breaks (`tester`).
5. `code-review` - catch regressions (`reviewer`).
6. `second-pass` - after fixes, confirm resolved + no new regressions.

### 6. Refactoring

1. `refactor-planner` - safe sequencing + verification points.
2. Apply in small steps.
3. `code-review` and run the tests after each step.

### 7. Reviewing a change (human-in-the-loop)

*Goal: deep review before you merge.*

1. Establish a fixed review snapshot and the source requirement or accepted plan.
2. `code-review` - review independent **Spec** fidelity and **Standards** correctness axes (`reviewer`).
3. `security-review` - auth, data handling, dependencies, risky code (`security-reviewer`).
4. `design-review` - if UI: visual hierarchy, states, tokens.
5. `ceo-review` - is this the right change / right scope (`critic`).
6. `critique` on a different model for an independent second opinion.
7. `second-pass` - after you apply fixes, re-check.

### 8. Testing

1. `test-writer` - write a practical test plan, then the tests (`tester`).
2. Use **`test-driven-development`** when a failing test can define the behavior first.
3. Test behavior without code changes; for web use the **`browser`** skill
   (headless: fetch text, screenshot, click, fill, assert, axe a11y).
4. Use **`adversarial-verification`** for guardrails, validators, hooks, permissions, and invariants:
   prove valid pass → controlled violation fail → restored valid pass.

### 9. Reflect

- `critique` - an independent gut-check on your analysis or a review, to
  surface what the first pass missed (`critic`).
- Use `handoff` when pausing, changing tools, resetting context, or transferring work.
  It records decisions, repository state, exact verification, risks, and the next action in a
  redacted temporary artifact without modifying the project.

### Playbook 10 - Parallel multi-agent development (`hc`)

*Run several agents at once, each in its own worktree, without them clobbering each other.*

Talk to the active coordinator in the project's Herdr space.
Claude is the default, and Codex can take over from the same task brief when Claude reaches a usage limit and Codex has quota available.
The coordinator writes a brief in `.agents/briefs/` and uses `ai-usage --json` to choose a worker with quota available.
It creates a worktree and branch, starts the worker from an `hc` template, reviews the result on a different model, and merges locally.
Pushing always stays with you.
See [`docs/agentic-setup-plan.md`](agentic-setup-plan.md) for the full route and the worker templates.

---

## Part 3 - Reference

### Skills

This reference covers 33 of the 59 shared skills.

| Skill | For |
|---|---|
| `ceo-review` | Founder lens: framing, scope, value, alternatives |
| `design-review` | UI/UX review: flow, tokens, a11y, AI-slop |
| `eng-review` | Architecture, edge cases, failure modes, tests |
| `second-pass` | Re-review after fixes |
| `code-review` | Findings-first correctness/regression review |
| `security-review` | Security review checklist |
| `database-review` | Schema/migration/query/index review |
| `api-design` | HTTP API / interface / schema review |
| `frontend-design` | Building UI: layout, a11y, responsive |
| `effort-estimate` | Structured effort, timeline, cost, budget, and phase estimates |
| `proposal-writing` | Client proposal drafting/review: scope, commercials, AMC, payment terms, assumptions, exclusions |
| `prototyping-proposals` | Proposal-aligned prototype plans, HTML prototypes, image briefs, and image-generation prompts |
| `debugging` | Lightweight diagnosis (escalates to systematic) |
| `systematic-debugging` | Root-cause investigation |
| `test-writer` | Create/update/review tests |
| `test-driven-development` | Failing-test-first for behavior changes |
| `refactor-planner` | Plan safe incremental refactors |
| `grounding` | Verify APIs/versions instead of hallucinating |
| `git-commit` | Conventional-commit messages |
| `pull-request` | PR title/body/test-plan |
| `release-notes` | Changelogs / release notes |
| `documentation` | READMEs, docs, setup instructions |
| `browser` | Headless web QA (`browser-cli.ts`) |
| `find-skills` | Find/evaluate public skills before installing |
| `grill-me` | Explicit, dependency-aware requirements interview in serial or frontier mode |
| `handoff` | Redacted cross-agent or cross-session continuation artifact |
| `adversarial-verification` | Pass-fail-pass proof for guardrails, validators, permissions, and invariants |
| `autoplan` | End-to-end implementation, feature, and agentic workflow plans |
| `investigate` | Read-only bug/failure investigation before fixes |
| `research` | External/web research with citations |
| `critique` | Adversarial second opinion |
| `explain` | Explain code/behavior with file references |
| `init-agents-md` | Bootstrap per-repo `AGENTS.md` and `CLAUDE.md` symlink |

Available everywhere: in **Claude** as `/skill-name` or auto-activated; in **Codex** as `$skill-name`;
in **Kimi Code** as `/skill:skill-name`; and in **Amp** by asking for it or automatic selection.

### Subagents - two harnesses

Canonical prompts live in `agents/roles/*.md`.
Run `make agents-sync` to regenerate `agents/.claude/agents/*.md` and `agents/.codex/agents/*.toml` from those prompts plus `agents/models.json`.
Run `agents-sync --check` to verify generated files are current.

Claude Code reads `~/.claude/agents/*.md`.
Codex reads `~/.codex/agents/*.toml`.

| Agent | Claude | Codex | Role | Can edit? |
|---|---|---|---|---|
| `architect` | opus | gpt-5.6-sol | Architecture / plan reviews | no |
| `debugger` | sonnet | gpt-5.6-sol | Investigate bugs / failing tests | yes |
| `tester` | sonnet | gpt-5.6-terra | Test plans / tests / QA | yes |
| `reviewer` | opus | gpt-5.6-sol | Code/UI/ship review, findings-first | no |
| `security-reviewer` | opus | gpt-5.6-sol-pro | Security review | no |
| `docs-writer` | haiku | gpt-5.6-luna (low effort) | Docs / README | yes |
| `pr-writer` | haiku | gpt-5.6-luna (low effort) | Commits, PR bodies, changelogs | yes |
| `refactor-planner` | opus | gpt-5.6-sol | Refactor planning | no |
| `researcher` | sonnet | gpt-5.6-sol (low effort) | Live web research | no |
| `critic` | opus | gpt-5.6-sol-pro | Founder/critique/second-opinion | no |

### Scripts (`scripts/.local/bin`, on `$PATH`)

| Tool | Subcommands | Purpose |
|---|---|---|
| `codex-status` | `--json`, `--watch` | ChatGPT/Codex usage + rate-limit meter |

Full usage: [`scripts/README.md`](../scripts/README.md).

### Config files - what each controls, who reads it

| File | Read by | Controls |
|---|---|---|
| `~/AGENTS.md` (→ `agents/AGENTS.md`) | all six tools | Global behavioral instructions (short, shared) |
| Claude `settings.json` | Claude Code | Model, enabled plugins, marketplaces, permissions, statusline |
| Codex `config.toml` | Codex | Model, per-project trust levels, features; not stowed |
| Codex `rules/default.rules` | Codex | Exec-policy allow/forbid rules for shell approvals |
| `~/.config/amp/settings.json` | Amp | Runtime preferences and commit attribution |
| `~/.config/amp/plugins/workflow-guardrails.ts` | Amp | Approval gate for risky shell commands plus Herdr agent-state reporting |
| `~/.commandcode/settings.json` | CommandCode | Registers the `AGENT_WORKER`-gated PreToolUse guard hook (no-op for interactive use) |
| `~/.gemini/antigravity-cli/settings.json` | Antigravity | Machine-local trust state; seeded once by `agents-sync`, not stowed |
| `~/.commandcode/hooks/push-guard.sh` | CommandCode | Fail-closed push guard for `--yolo` workers (push/sudo/hard-reset/clean/rm) |
| project `AGENTS.md` (per repo) | all six tools | Project-specific stack, commands, conventions, pitfalls |

---

## Part 4 - Cross-tool cheatsheet

**Same capability, six tools** (skills are shared; only the trigger differs):

| Capability | Claude Code | Codex | Kimi Code | Amp | CommandCode | Google Antigravity |
|---|---|---|---|---|---|---|
| CEO review | `/ceo-review` or ask | `$ceo-review` | `/skill:ceo-review` | ask for `ceo-review` | `/skills` or ask | ask for `ceo-review` |
| Design review | `/design-review` or ask | `$design-review` | `/skill:design-review` | ask for `design-review` | `/skills` or ask | ask for `design-review` |
| Eng review | `/eng-review` or ask | `$eng-review` | `/skill:eng-review` | ask for `eng-review` | `/skills` or ask | ask for `eng-review` |
| Code review | `/code-review` or ask | `$code-review` | `/skill:code-review` | ask for `code-review` | `/skills` or ask | ask for `code-review` |
| Re-review | `/second-pass` or ask | `$second-pass` | `/skill:second-pass` | ask for `second-pass` | `/skills` or ask | ask for `second-pass` |
| Requirements grill | `/grill-me` | `$grill-me` | `/skill:grill-me` | ask for `grill-me` | `/skills` or ask | ask for `grill-me` |
| Handoff | `/handoff` | `$handoff` | `/skill:handoff` | ask for `handoff` | `/skills` or ask | ask for `handoff` |
| Adversarial verification | `/adversarial-verification` | `$adversarial-verification` | `/skill:adversarial-verification` | ask for it | `/skills` or ask | ask for it |
| Web QA | `browser` skill | `$browser` | `/skill:browser` | ask for `browser` | `/skills` or ask | `browser` skill |

**Rule of thumb:** want a capability in every tool → make it a **skill**.

### Verify your setup

```bash
# generated subagents are current
make agents-sync && git diff --exit-code agents/
agents-sync --check
make verify-agent-workflow

# in Claude Code: /reload-skills  → should list your user skills

# shared symlinks resolve to one canonical source
readlink -f ~/AGENTS.md ~/.claude/CLAUDE.md ~/.codex/AGENTS.md ~/.commandcode/AGENTS.md ~/.gemini/antigravity-cli/AGENTS.md | sort -u
readlink -f ~/.claude/skills ~/.commandcode/skills ~/.gemini/antigravity-cli/skills   # -> the shared skills dir
readlink -f ~/.agents/skills/code-review/SKILL.md                                     # -> the canonical shared skill
readlink -f ~/.claude/settings.json ~/.claude/agents/reviewer.md ~/.codex/agents/reviewer.toml
test -L ~/.claude/settings.json

# CommandCode push guard is deployed and executable
test -x ~/.commandcode/hooks/push-guard.sh && echo "commandcode guard ok"

# engines on PATH
command -v hc pi claude-statusline cmd agy
```
