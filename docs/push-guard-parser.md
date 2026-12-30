# Push guard on a real shell parser

Design for replacing the hand-rolled scanner in `agents/.claude/hooks/push-guard.py` with a walk over a real shell syntax tree.
Status: Phases 0 and 1 are done, and Phase 2 is implemented on `feat/push-guard-go-p2` (see "Phase 2 status").
Measurements were taken on this machine (CachyOS, bash 5.3.20, zsh 5.9.2, Python 3.14.10, Bun 1.4.3, Go 1.27.3) on 2026-12-08.

## Why

The guard tokenizes with `shlex` and then re-implements shell grammar on top: comments, heredocs, `$'...'`, substitutions, `case` inside `$(...)`, line continuations.
Every one of those has been a bug, and every fix round on the parked `fix/push-guard-valueerror` branch created new ones (3 reviews, 15 blocking findings).
The merged `fix/push-guard-adjacency` work closed the word-adjacency hole by running two readings (legacy and current) and denying if either denies, which is safe but leaves both readings with the same root problem.

Today's guard on the goal cases (checked with `/usr/bin/python3 -I agents/.claude/hooks/push-guard.py deny`):

| Command | Today | Wanted |
| --- | --- | --- |
| `# it's fine` newline `ls` | could not check (ValueError) | allow |
| `python3 -c "print(1)" # what's` | ValueError | allow |
| `echo a # don't` | ValueError | allow |
| `echo $'a\'b'` | ValueError | allow |
| `x=C; git "-$x" . push` | allow | deny |
| `git @(push)` (bash extglob) | allow | deny |
| `set -- . push; git -C "$\<newline>@"` (D3) | allow | deny |
| `echo 'git push' \| sh` | allow | deny (proposed, see Risks) |

Over 3000 real Claude Code Bash commands sampled from local transcripts, the current guard returned "could not check" for 6 (0.2%) and denied 25; `bash -n` accepted all 3000.

## Facts that shape the design

- **zsh is the main dialect here, not bash.**
  `$SHELL` is `/usr/bin/zsh`, Claude Code's Bash tool runs commands in zsh on this machine (a glob error in this session came back as `(eval):1: no matches found`), and Codex session logs show `["/usr/bin/zsh","-lc",...]` for 4241 of 4243 shell calls (1 `bash -lc`, 1 `zsh -c`).
  The parser must handle zsh as a first-class dialect, with bash for nested `bash -c` and for agents that use bash.
- **Latency is already over budget.**
  The hook runs `python3` from `PATH`, which is a mise shim here: `python3 -I -c pass` takes about 65 ms through the shim and 30 ms as `/usr/bin/python3`.
  The current guard costs p50 30 ms, p95 40 ms, max 69 ms per call with `/usr/bin/python3` (3000 corpus commands), and 60 to 120 ms through `push-guard.sh` with the shim, depending on load.
  Python's startup plus `import json, re, shlex` alone is about 50 ms, so no Python-based parser can meet a 50 ms budget reliably.
- **A real shell cannot be used as the parser.**
  The `f() { CMD }; declare -f f` trick normalizes comments and `$'...'` nicely, but a command containing a newline, `}`, and a new `__g() {` escapes the function and runs.
  Verified in the scratchpad: `true` / `}` / `touch pwned` / `__g() {` / `true` created the file.
  `bash -n` and `zsh -n` only answer "does it parse", with no tree, and they are still useful as test oracles.
- **Parsing depends on shell options.**
  `git @(push)` is a syntax error in bash unless `extglob` is on at parse time, and valid with it; zsh parses it as a glob group.
  `echo ===` fails at run time in zsh (equals expansion: `zsh:1: == not found`) and prints `===` in bash.
  11 of the 3000 corpus commands fail `zsh -n` for that reason (`echo ======` separators), while bash accepts all of them.

## 1. Parser options

| Option | On this machine | Startup | zsh | Failure mode | Maintenance |
| --- | --- | --- | --- | --- | --- |
| `mvdan.cc/sh/v3/syntax` as a Go library, in our own small Go binary | Go 1.27.3 installed; module not downloaded (v3.15.0, released 2026-12-01, per proxy.golang.org) | A stdlib Go binary that decodes the hook JSON: about 4 ms including `sh -c` (`sh -c true` alone is 2 ms) | `LangZsh`, documented "experimental and incomplete" (issue 120); v3.15.0 added `repeat`, `always`, alternate loop forms, `{echo foo}` blocks, glob groups | Strict: returns an error, never a silently partial tree | Active (v3.15.0 fixed many heredoc and comment bugs); typed AST; MIT-style BSD licence |
| `shfmt --to-json` plus a walker in Python or TS | `shfmt` not installed; `extra/shfmt 3.14.1` available | Two processes: walker runtime plus a Go binary | Same parser as above | Same; plus a JSON schema to track | JSON schema published in v3.15.0 |
| tree-sitter-bash via py-tree-sitter | `tree-sitter` 0.26.9 lib and CLI installed, but no bash grammar (`extra/tree-sitter-bash 0.25.1` available); no Python bindings (`import tree_sitter` fails, no Arch package) | Python 30 ms floor plus import; native parse of a tiny file through the CLI is about 4 ms | No zsh grammar | Error recovery: inserts `ERROR`/`MISSING` nodes and keeps going, so every such node must deny | Grammar targets bash only |
| web-tree-sitter under Bun | Bun installed; npm packages not installed | Bun 4 to 7 ms plus WASM grammar load (not measured) | No | Same error recovery | Two npm packages, WASM builds |
| bashlex (Python) | Not installed, not packaged for Arch | Python floor, over budget | No | Port of bash 4.3's grammar; its README lists unsupported constructs (not verified here) | Slow-moving, GPLv3 |
| Oils `osh -n` (AST dump) | Not installed; `extra/oils-for-unix 0.38.0` available | Native binary, probably a few ms (not measured) | No | Rejects some valid bash on purpose (static parsing) | Active, but the AST dump format is for debugging, not a stable interface |
| `bash -n` / `zsh -n` | Installed | 2.5 ms each | Real zsh | Yes/no only, option-dependent | None, but no tree |
| `declare -f` normalizer | Installed | Few ms | n/a | Executes injected code (verified) | Rejected |

Not measured because nothing was installed: mvdan's parse time (the Go startup number above is for a stdlib-only binary), tree-sitter-bash, web-tree-sitter, Oils.
Phase 0 measures them before any decision is final.

Amp orbs: the orb image's toolchain is not known from this repo; `make amp-global-sync` syncs "orb-safe" skills and plugins, and `.agents/setup` installs dependencies per repo.
A static Go binary has no runtime dependencies, so it can be built once per platform and copied in, or built by `.agents/setup` if Go exists there (open question).

**Recommendation: a small Go binary using `mvdan.cc/sh/v3/syntax` as a library**, vendored (`go mod vendor`) so builds are offline and pinned.
It is the only option that has a typed, strict, maintained parser for both bash and zsh and fits the latency budget with room to spare.
The walker lives in the same process, so there is one language for parsing and policy, and no JSON schema in between.

## 2. Recommended design

### Process shape

- `push-guard.sh` keeps its interface: payload JSON on stdin, `ask` or `deny` as the first argument, a PreToolUse decision (or nothing) on stdout, fail closed on any crash.
- It gains one optional argument, `--dialect bash|zsh|both` (default `both`), set by each agent's hook config.
- New source: `agents/.claude/hooks/push-guard-go/` (module, vendored deps, `main.go`, `walk.go`, `words.go`, tests).
  The binary installs to `~/.local/bin/push-guard` (or beside the hook) from a `make push-guard` target; it is never committed.
- During rollout the Go binary is the hook: the wrapper execs it, and it runs the Python guard as a child and denies if either reading denies or fails (section 3; see "Phase 1 status").
- The binary prints a reason naming the rule that fired, so a false positive is easy to report.

### Parsing

- Parse the whole command once per dialect in the set: bash as `LangBash` (which parses extglob unconditionally, a superset of bash with extglob off), zsh as `LangZsh`.
  `sh`, `dash` and `ksh` strings handed to a nested shell are parsed as bash (on Arch `sh` is bash; `LangPOSIX` rejects bash syntax that would then deny).
- Each successful tree is walked; a push in any tree denies.
- A parse error in any dialect of the set denies with "could not parse as <dialect>".
  With the default `both`, this costs one extra false positive class: valid bash that mvdan's zsh parser does not handle yet.
  Phase 0 measures that rate on the 18,914 unique real commands in local transcripts; if it is above an agreed budget (proposed 0.1%), the walk falls back to the bash tree plus the zsh overlay below for those commands only, and logs them.
- Comments, `$'...'`, line continuations, heredocs and `case` are the parser's problem, which is the point: all four ValueError cases parse normally and are allowed; `git push # don't` still denies.

### Abstract words

Each AST word is evaluated into a list of *fields*, where a field is either known text or an unknown with a shape.
This replaces the regexes `UNKNOWN_WORD`, `EXPANSION`, `mask_quoted`, `could_be` and `may_split`.

- Literal parts (unquoted, single-quoted, double-quoted, `$'...'` decoded by the parser, with NUL truncation as bash and zsh do) become known text.
- A quoted expansion (`"$x"`, `"$(cmd)"`) is one field of unknown text that may be empty.
- An unquoted expansion, `"$@"`, `"${a[@]}"`, `${a[*]}`, zsh `$=x` and `${(s:...:)x}` / `${(f)x}` / `${(z)x}` become zero or more fields of unknown text.
  Under zsh, unquoted `$x` does not split by default, but the walk uses the bash reading too, so both are covered.
- Brace expansion is expanded exactly with `syntax.SplitBraces` (bounded at 256 results; above that the word is unknown).
- An unquoted glob (`*`, `?`, `[`, extglob `@(...)`, zsh `#`, `~`, `^` and glob groups) is zero or more fields that may be any file name; it "could be" a target name if a conservative match says the pattern can match it.
- **Constant propagation:** literal assignments in the same command text (`x=C`, `x='...'`, `declare`, `local`, `export`, `typeset`, `readonly`, and `for x in a b` over literal words) give `$x` the set of those values, flow-insensitively (every assignment anywhere counts).
  A name that is also assigned non-literally, by `read`, `printf -v`, `mapfile`, `declare -n`, `getopts`, or not at all (environment) is unknown.
  If `IFS` is assigned anywhere, splitting of known values is unknown too.
  This is what closes D1 (`x=C; git "-$x" . push` evaluates `"-$x"` to `-C`).
- A word whose candidate expansions exceed a bound (64 combinations) is unknown.

"Could be X" for a word means: some instantiation of its fields could produce exactly `X`, or a path ending in `/X`, or text that starts with X and then splits.
This keeps the adjacency rules (A1 `push${x}HEAD`, A4 `git${y}`) without regexes.

### The walk

The walker is an exhaustive switch over `syntax.Node` types; **an unknown node type denies** ("unsupported syntax"), so a parser upgrade cannot silently skip new constructs.

What is visited, everywhere in the tree, whether or not it would run:

- Every command substitution, process substitution (`<(...)`, `>(...)`), backtick, arithmetic expansion and `[[ ]]` / `(( ))` operand, including inside assignment values, redirection targets, array subscripts, `case` words and patterns, `[[ ]]`, parameter expansion defaults (`${x:-$(cmd)}`), and unquoted heredoc bodies.
- Every function body, including zsh anonymous functions.
  Named functions are walked with literal arguments at resolved calls.
  An uncalled body or a body that an indirect command could invoke is also walked with unknown arguments.
- Every branch of `if`, `case`, `&&`, `||`, loops, `always`, coprocesses and subshells.

Simple commands (`syntax.CallExpr`):

1. Prefix assignments (and `export`, `declare` and friends) are recorded for constant propagation and checked for names whose value a program later runs as code: `PS1`, `PS2`, `PS4`, `PROMPT_COMMAND` (the shell), `GIT_SSH_COMMAND`, `GIT_EDITOR`, `GIT_PAGER`, `GIT_SEQUENCE_EDITOR` (git runs them with `sh -c`, so `GIT_SSH_COMMAND='git push; ssh' git fetch` pushes).
   Their literal values are parsed as code; unknown values fall under the mention rule below.
   The same applies to git `-c` values of `core.sshCommand`, `core.editor`, `core.pager`, `sequence.editor` and `!` helpers.
   `BASH_ENV` and `ENV` name a file, which is out of reach.
   `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` / `GIT_CONFIG_PARAMETERS` assignments that define `alias.*` feed the git alias table; non-literal ones make aliases unknown.
2. Keywords and precommand modifiers are stripped: `!`, `time`, `coproc`, and zsh `noglob`, `nocorrect`, `-`, `builtin`, `command`, `exec`.
   zsh `=git` resolves to `git` (equals expansion).
3. Wrappers are unwrapped with per-program option tables (a table, not code paths): `env` (`-u`, `-C`, `-S`/`--split-string`, `-iS` clusters, assignments), `sudo`/`doas` (value options, `-s`/`-i` with a command), `nohup`, `setsid`, `nice -n`, `ionice`, `chrt`, `taskset`, `stdbuf -i/-o/-e`, `timeout` (options plus a duration), `flock`, `xargs` (value options), `watch` (joins its words as a `sh -c` string), `script -c`, `su`/`runuser -c`, `find -exec/-execdir/-ok/-okdir`, `parallel`.
   If an option value in a wrapper could split (unquoted unknown), the command position is unknown: deny if any later field could start a push (the "found, not fixed" `sudo -u $x status` case is covered when `$x` is assigned literally in the text, and otherwise follows rule 5).
4. Programs that run code from strings: `bash`/`sh`/`zsh`/`dash`/`ksh` with `-c` (parse the string in that shell's dialect), `eval`, `trap 'code' SIG`, `emulate -c` (zsh), `source`/`.` of `/dev/stdin` or a process substitution, `su -c`, `ssh host cmd...` (the remote command is scanned as code; it pushes on the remote host, which is still a push), `git -c alias.x='!cmd'`.
   A fully literal string is parsed and walked recursively (depth limit 8, then deny).
   A string with unknown parts is walked with each unknown as a placeholder field; if the literal parts mention `push` the string denies.
5. Command name:
   - `git` or `git-push` (by basename, or "could be" with a literal part): run the git analysis below.
   - A bare unknown (`$EDITOR file`), including a path whose basename is all expansion (`"$dir/$cmd" --version`), supplies no literal evidence of Git.
     Constant propagation can supply the executable, and later suffixes are still scanned as possible commands (the adjacency rule).
   - A function defined in the text is analyzed at each resolved call with that call's argument list when known.
   - Anything else: allowed; its arguments are only walked for substitutions.

Git analysis:

- Global options from a table with their arity (`-C`, `-c`, `--git-dir`, `--work-tree`, `--namespace`, `--super-prefix`, `--config-env`, `--exec-path` read both ways, `--no-pager`, ...).
- An option word that is unknown but could be an option with a value (D1 without propagation: `"-$x"`) is read both ways: as a flag and as taking the next field.
  The subcommand is then a set of candidate positions; deny if any candidate could be `push` or a push alias.
- An option value that is zero-or-more fields (D3: `-C "$@"`, `-C $dir`) makes the subcommand position unknown: deny if any later field could be push, as today for unquoted values.
  The parser removes the backslash-newline inside `"$\<newline>@"`, so D3 is just `-C "$@"`.
- A subcommand that is unknown, a glob or an extglob (D2: `git @(push)`) denies, as today.
- Aliases: `-c alias.x=...`, `--config-env`, `GIT_CONFIG_*` (literal), resolved up to 5 levels; `!` aliases are parsed as bash.
  `-c include.path=...`, a non-literal `GIT_CONFIG_*`, or `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM`/`HOME`/`XDG_CONFIG_HOME` set in the text make aliases unknown: then any subcommand that is not a built-in git command denies.
- The Go reading denies `git push` and `git-push`, plus the additional publishing spellings under Q6.

Pipelines and the "data becomes code" rule:

- A pipeline stage that is a shell reading stdin (`sh`, `bash -s`, `zsh` with no script argument, `source /dev/stdin`, `xargs sh -c ...`, `xargs git`) makes the earlier stages' output code.
  If any literal text in the earlier stages (decoded, including heredoc and here-string bodies) mentions `push`, deny.
  Q3 approves denying `echo 'git push' | sh` and allowing `echo 'git push' | grep x` and `curl url | sh`.
- The same mention rule applies to the other places where data turns into code and the walker cannot see the final text: `eval` or `sh -c` with unknown parts, `trap` with unknown parts, zsh `${(e)...}` and `$~x`, glob qualifiers `(e:...:)` and `(+fn)`, `functions[name]=...` (zsh), arithmetic subscripts that index with a variable (`(( a[$i] ))` re-evaluates `$i`'s text), and a heredoc fed to a shell.
- Data that never appears in the command text (a script file on disk, a remote script, a variable from the environment) is out of reach by design; the worker `pushInsteadOf` backstop covers workers.

Fail closed (deny with a named reason):

- Parse error in a dialect of the set; unknown node type; depth over 8; more than 64 candidate expansions in a sensitive position; brace expansion over 256 results; alias chain over 5; unknown alias source with a non-built-in subcommand; any panic (recovered and turned into a deny, and the wrapper denies on a crash anyway).

### Where zsh differs

Handled in the zsh tree, or by a zsh overlay on the bash tree if Phase 0 shows gaps:

- `=git` equals expansion; `repeat N cmd`; `noglob`, `nocorrect`, `-` precommand modifiers; `always` blocks; anonymous functions `() { ... }`; short loop forms (`for x in a; git push`, `while cond; cmd`); `{git push}` without spaces; `if [[ x ]] git push`.
- No word splitting of unquoted `$x` by default (the bash reading still splits, so the union is stricter), `$=x`, `${(s:...:)x}`, `${(z)x}`.
- `setopt extendedglob` patterns (`push[0-9]#`, B5), `ksh_glob` (`@(push)`), glob qualifiers that run code `(e:...:)` and `(+fn)`, parameter flags `(e)`, `$~x`.
- `emulate -c 'code'`, `functions[f]='code'`, `autoload`, `zmodload` are code or code-loading builtins.
- Comments: zsh turns off `interactive_comments` only for `zsh -i` reading stdin; bash `-i -c` with `shopt -u interactive_comments` turns them off.
  The F1 case from the parked branch: when a nested shell may run with comments off (`setopt`/`shopt` mentioning comments, `bash -i`, `zsh -i` from stdin), parse its code a second time with `#` as a word character (mvdan has no switch for this; the walker re-parses with comments masked to a placeholder word) and deny if either reading pushes.

## 3. Migration

1. **Union first.**
   The Go binary is added as a third reading next to the Python legacy and current readings: deny if any reading denies or fails.
   This can only add denials, so it never allows anything today's guard denies.
   The Python readings stay unchanged and frozen (no more fix rounds on them).
2. **Shadow log.**
   Every disagreement is appended locally to `~/.local/state/push-guard/disagree.jsonl` (command, which reading denied, rule).
   It never leaves the machine and is rotated at 1 MB.
3. **Gate to drop the Python readings** (user decision when met):
   - All of `tests/push-guard.test.ts` passes through the Go binary alone, including `pushCommands`, `deepPushCommands`, the review lists and the "against the older guard on main" comparison.
   - Every case in both history briefs (F1 to F6, R1 to R4, B1 to B5 and the NIT from push-guard-valueerror; A1 to A5, C1 to C5, D1 to D3 and the "found, not fixed" list from push-guard-adjacency) is a test with the expected decision.
   - The differential fuzz gate below is clean.
   - The 18,914-command corpus replay: every command Python allows and Go denies is listed with its rule, and the false-positive rate is under the agreed budget.
   - N days (proposed 7) of shadow log with no unexplained "Python denies, Go allows".
   - The four ValueError cases are then allowed: the only commands that move from deny to allow are ones the oracle shows do not push.
4. **Differential fuzz gate.**
   - Generator: atoms from all test and review cases (wrappers, git options, expansions as prefixes and suffixes, quotes, comments with apostrophes, heredocs, `case`, extglob, zsh forms, aliases, `env -S`, pipes into shells), combined randomly; 10 seeds of 100k.
   - For every command where Python denies and Go allows: run it in bash and in zsh (and `bash -O extglob`, `zsh -o extendedglob`) inside `bwrap` (installed) with no network, a tmpfs home, an empty working directory containing files named `push` and `git`, and fake ELF `git` and `git-push` binaries first on `PATH` that record their argv.
     It is a hit if any fake git saw `push` (or a push alias) as its subcommand.
   - The gate is 0 hits; each hit becomes a failing-first test.
   - Every command both `bash -n` and `zsh -n` reject must be denied by Go.
5. **Pi and Amp.**
   Pi already pipes the payload to `~/.claude/hooks/push-guard.sh deny` and treats stderr, a timeout or bad output as a block; no change.
   Amp's plugin (`workflow-guardrails.ts`) spawns `push-guard.sh deny --dialect both`, keeps its own tokenizer (`blockedCommandReason`) as an extra reading (union), and blocks when the hook fails or is missing outside orbs.
   Orbs do not receive the hook, so a missing hook there falls back to the plugin's own push check (see "Phase 5 status").
6. **Fallback when the binary is missing** (for example a fresh machine before `make push-guard`): the wrapper runs the Python guard alone, which is today's behaviour, so a missing build is never weaker than today.

## 4. Phased plan

Each phase is one worker brief on its own branch, failing-first tests, one commit per item, `env -u GIT_CONFIG_COUNT -u GIT_CONFIG_KEY_0 -u GIT_CONFIG_VALUE_0 bun test` and `git diff --check` green.

**Phase 0: spike (needs approval to download the Go module into a scratch module cache).**
Build a throwaway binary in a scratchpad with `mvdan.cc/sh/v3@v3.15.0` that parses stdin in bash and zsh and prints the tree.
Acceptance: p50 and p95 latency on the corpus through `sh -c` (target p95 under 15 ms); parse failure counts for both dialects on the 18,914 unique transcript commands and the Codex logs, compared with `bash -n` and `zsh -n`; parse results for every goal and history case (extglob, `=git`, `repeat`, glob qualifiers, `$'...'` with `\0`, comments with apostrophes, `case` in `$(...)`, heredoc continuation cases); a go or no-go note with the numbers.

**Phase 1: skeleton and wiring.**
Go module with vendored deps, `make push-guard`, wrapper runs Go then Python and denies if either denies, `--dialect` from each agent config, shadow log, crash and missing-binary paths deny or fall back as specified.
Walker covers lists, pipelines, subshells, functions, substitutions, heredocs, plain `git ... push`, `git-push`, `-C`/`-c` options, `sudo`/`env` basics.
Acceptance: `pushCommands` and `safeCommands` pass through the Go binary alone; the four ValueError cases parse and are allowed by Go; a Go test proves an unknown node type denies; hook latency p95 with both readings is no worse than today's.

**Phase 2: abstract words and git analysis.**
Fields, splitting, brace and glob handling, constant propagation, git option table with both-ways reading, aliases (including `GIT_CONFIG_*`).
Acceptance: D1, D2, D3, A1 to A5, C1 to C5 and the adjacency "found, not fixed" cases deny; `PATH=$PATH:/x ls`, `echo $HOME`, `git log $ref`, `A=$B git status`, `git -C "$dir" status` allow; `deepPushCommands` pass.

**Phase 3: code from data and zsh.**
Shells, `eval`, `trap`, `emulate -c`, `source /dev/stdin`, `ssh`, `xargs`, `find -exec`, `watch`, `env -S`, `PS4`/`PROMPT_COMMAND`, the pipe-into-shell mention rule, zsh precommand modifiers, `=cmd`, `repeat`, glob qualifiers, `(e)` flags, `functions[...]`, comments-off re-parse.
Acceptance: every F, R, B case and the NIT from push-guard-valueerror has its expected decision.
`echo 'git push' | sh` denies, and `echo 'git push' | grep x` allows.
Phase 3 also covers these review cases.

- `parallel` without a command template, where each input line can supply the command.
- `sh -c` with unknown code.
- Redefined `echo` or `printf` feeding a pipeline.
- zsh arrays supplied by `$argv`, `read -A`, `mapfile` or `set -A`.

**Phase 4: gates.**
The fuzz generator, the `bwrap` execution oracle and the corpus replay as scripts under `tests/` (the oracle is opt-in, not part of `bun test`), plus a `bun test` case that runs the Go binary over every test and review case and asserts it never allows what the Python guard denies, apart from a reviewed allowlist of cases the oracle shows do not push.
Acceptance: gate clean as defined in section 3; numbers in the brief's Result.

**Phase 5: Amp delegation.**
Amp's plugin spawns the shared hook, keeps its own check as a second reading, blocks when the hook is missing (orbs excepted, see "Phase 5 status").
Acceptance: `tests/push-guard.test.ts` "Amp push guard" plus `deepPushCommands` through the Amp plugin.

**Phase 6: graduation (user decision).**
After the gate and N days of shadow log, drop the Python readings from the wrapper (keep `push-guard.py` only as the missing-binary fallback, or delete it).
Acceptance: the four ValueError cases are allowed end to end through `push-guard.sh`; hook p95 under 15 ms.

## 5. Decisions and remaining risks

1. **Q1 decided.** Use Go with vendored `mvdan.cc/sh/v3`.
   Build the binary locally with `make push-guard` and keep it out of git.
2. **Q2 decided.** Run the make target during dotfiles installation and from `.agents/setup` on orbs.
   If Go is unavailable and there is no built binary, use the Python fallback.
   The orb part is superseded by Phase 5: nothing installs the hook in orbs, so the Amp plugin's legacy check runs there (see "Phase 5 status").
3. **Q3 decided.** In Phase 3, deny a pipeline when a shell reads its stdin from a pipeline whose literal text mentions `push`.
   `echo 'git push' | sh` denies and `curl url | sh` stays allowed.
4. **Q4 decided.** Use the Phase 0 parse results and proceed without a zsh fallback overlay.
5. **Q5 decided.** Set a strict primary dialect per agent and walk the second dialect when it parses.
   Claude Code and Codex use zsh on this setup.
   Use `both` when the dialect is unknown.
6. **Q6 decided.** Also deny `git send-pack`, `git http-push`, `git subtree push`, `git lfs push`, `git svn dcommit`, and `gh repo sync`.
   Phase 2 review added `git svn set-tree`, `git svn branch`, and Git Flow's publishing forms.
   Git Flow's `publish` shortcut and the `publish` action under `feature`, `bugfix`, `release` and `hotfix` deny.
   The `finish` forms deny with explicit push flags, including `-p` for release or hotfix and `--push` for feature or bugfix.
   [Git SVN command reference](https://git-scm.com/docs/git-svn), [Git Flow AVH command history](https://github.com/petervanderdoes/gitflow-avh/blob/develop/CHANGELOG.md), [Git Flow release flags](https://github.com/nvie/gitflow/blob/develop/git-flow-release).
7. **Q7 decided.** Read real aliases with `git config --get-regexp '^alias\.'` when resolving a subcommand outside the built-in command table.
   Honor explicit `-C` and `--git-dir`.
   A failed or timed-out lookup leaves the alias unknown and denies the invocation.
8. Risk: false positives move rather than vanish.
   Strict parsing denies anything the parser rejects; `echo ======` is a real error in zsh, and new constructs default to deny.
   The shadow log and corpus replay were there to size this before graduation; the log ended with Phase 6.
9. Closed by Phase 6: the union kept the Python guard's false positives (the ValueErrors) until graduation.
   An earlier alternative is to let the Go reading override a Python *parse error* (not a Python push finding) once Phase 3 passes; that breaks "never allow what today denies" for those inputs and needs an explicit decision.
10. Risk: flow-insensitive constant propagation and the mention rule are heuristics.
    They only add denials over the field model, so they cannot weaken the guard, but they can deny commands like `msg='do not push'; echo "$msg" | sh -c cat`.
11. Unrelated finding: `push-guard.sh` runs `python3` from `PATH`, which is a mise shim here and costs about 35 ms per call on top of Python itself.
    Using `/usr/bin/python3` when present (or `command -v` outside mise shims) would roughly halve today's hook latency without touching the guard logic.
    Since Phase 6 this concerns only a machine without the Go binary.
12. **Phase 6 decided.** With the binary present the Go reading decides alone; `push-guard.py` stays as the fallback where it is not built.
13. Carried from the decisions file, all read since Phase 3: `parallel` without a template, redefined `echo` and `printf`, arrays filled by builtins, functions exported into child shells, `git svn tag`, `git svn commit-diff` and `git flow feature delete -r`.
    `sh -c "$x"`, where nothing in the text gives `x`, stays allowed.
14. Open: `git flow <branch> finish` pushes when `gitflow.<branch>.finish.push` is set in the repository's configuration, which the guard does not read.
15. Accepted false positive: `eval "$(ssh-agent -s)" && ssh-add` denies.

## Phase 0 results

Measured on 2026-12-08 on the same machine, with `mvdan.cc/sh/v3@v3.15.0` in a scratch module cache and a throwaway binary in the scratchpad (nothing added to the repo).
The binary reads a command (or a hook JSON payload with `-hook`) on stdin, parses it with `syntax.LangBash` and `syntax.LangZsh` (`KeepComments(false)`), and prints ok or the error per dialect, with an optional tree dump.

**Verdict: go**, with two parser gaps that the walker must fail closed on (below) and `--dialect` per agent instead of `both` by default.

### Build and latency

- Build: `CGO_ENABLED=0 go build -trimpath -ldflags='-s -w'` with Go 1.27.3; about 7 s cold, static ELF, 3.1 MB.
  The build pulls in only `mvdan.cc/sh/v3/syntax` and `mvdan.cc/sh/v3/fileutil` beyond the standard library; the other modules in `go.sum` are test dependencies and are not compiled.
- Latency, as the hook would call it (`sh -c '<binary> -hook'` with the payload JSON on stdin, parse in both dialects), run serially over all 39,983 corpus commands:
  p50 3.8 ms, p95 6.1 ms, p99 7.3 ms, max 33 ms (a single outlier; p99 is 7.3 ms).
  `sh -c true` through the same harness is p50 2.0 ms, p95 2.9 ms, so the binary costs about 2 to 3 ms.
  The 20 largest commands (20 KB to 58 KB) took p50 4.5 ms, max 7.3 ms.
- In-process parsing is not a factor: both dialects over the whole corpus take 1.4 s, about 18 µs per parse.
- The p95 target of 15 ms is met with room for the walker.

### Parse coverage on real commands

Corpus: 39,983 unique commands, kept only in the scratchpad.
35,992 come from Claude Code Bash tool inputs (all `projects/**/*.jsonl` under `~/.claude` and the ai-launch profiles, deduplicated by real path, which is why it is larger than the 18,914 above) and 3,994 from Codex `item_completed` shell calls (`zsh -lc`, 3 overlap).
Oracles: `bash --norc -n`, `bash -O extglob -n`, `zsh -f -n`, `zsh -f -o extendedglob -n`, each reading the command on stdin.

| Check | Rejects | Rate |
| --- | --- | --- |
| mvdan `LangBash` | 14 | 0.035% |
| mvdan `LangZsh` | 7 | 0.018% |
| mvdan, either dialect | 16 | 0.040% |
| `bash -n` | 9 | |
| `bash -O extglob -n` | 5 | |
| `zsh -n` (with or without `extendedglob`) | 80 | |

By source: Claude Code 13 bash and 7 zsh rejections (15 in either), Codex 1 bash and 0 zsh.

The 16 commands mvdan rejects in at least one dialect, by category:

| Category | Count | mvdan bash | mvdan zsh | Real shells | Synthetic example |
| --- | --- | --- | --- | --- | --- |
| Malformed in every shell (unclosed quote, stray `\|`) | 4 | error | error | `bash -n` and `zsh -n` error | `echo "a` |
| zsh-only expansions: `$=x`, `${(f)...}`, `${(P)x}`, `${(C)x}` | 8 | error | ok | `bash -n` accepts (bash fails only at run time with "bad substitution") | `for f in ${=P}; do ls $f; done` |
| zsh-only syntax that `bash -n` also rejects | 1 | error | ok | `bash -n` error, zsh ok (reads a glob pattern) | a line like `fix(scope): message` |
| bash-only expansions: `${x^}`, `${!a[@]}` | 2 | ok | error | `zsh -n` accepts (zsh fails at run time) | `for k in "${!m[@]}"; do echo $k; done` |
| mvdan bug: a declaration builtin argument that looks like `-name=value` | 1 | error | error | both accept | `export A=1 go test -tags=x` |

Against the oracles:

- mvdan bash vs `bash -O extglob -n`: they agree on 39,974; mvdan rejects 9 that bash accepts (the 8 zsh-only expansions and the `export` bug); bash never rejects what mvdan accepts.
- mvdan bash vs plain `bash -n`: 4 more commands that bash rejects and mvdan accepts, all zsh glob qualifiers like `ls *(N)`, which `LangBash` reads as extglob.
- mvdan zsh vs `zsh -n`: `zsh -n` rejects 76 that mvdan accepts, all equals expansion of a word that is not a command (`echo ======`, `echo =name`), which is a run-time error rather than syntax; mvdan rejects 3 that zsh accepts (the 2 bash-only expansions and the `export` bug).
- `extendedglob` changes nothing for either parser on this corpus.

What this means for the dialect choice (false positives are commands a real shell accepts but the guard would deny as "could not parse"):

- `--dialect both`: 12 of 39,983 (0.030%), within the proposed 0.1% budget, but 9 of them are valid zsh commands that actually ran.
- `--dialect zsh`: 3 (0.008%), and 2 of those would fail at run time in zsh anyway, so 1 real false positive (the `export` bug).
- `--dialect bash`: 10 (0.025%).

### Hard cases

Every goal and history case was parsed in both dialects and checked against `bash -n`, `bash -O extglob -n`, `zsh -n` and `zsh -o extendedglob -n`.
Where the tree mattered, the walk order (call words, heredoc bodies, node types) was compared with what real bash and zsh run, using a fake `git` first on `PATH` that only prints its argv.

Parsed in both dialects, with the tree matching what bash and zsh run:

- The four ValueError cases (`# it's fine` newline `ls`, `python3 -c "print(1)" # what's`, `echo a # don't`, `echo $'a\'b'`): ok; comments are dropped, `$'a\'b'` is one word.
- `git push # don't` and `echo $'it\'s'; git push`: ok, with `git push` as a call.
- `#` as a word (`echo a#b "#x" ${#var}`, `--format='#%h'`, `#` in a heredoc body): kept as words.
- D1 `x=C; git "-$x" . push`, A1 to A5, C1 to C5, `PATH=/usr/bin:$PATH git push`, `$x git push`, `env PATH=$PATH git push`, assignment and substitution prefixes, `sudo -u $x status`, `timeout $t make`: ok, plain words for the walker.
- F1 (`bash -i -c` with `shopt -u interactive_comments`): ok; the inner string is a literal to re-parse, as the design says.
- F3 `g$'it\0\'x' push`: ok, but the parser keeps `$'...'` raw (a `SglQuoted` with `Dollar`), so the walker must decode it itself, truncating at NUL.
- F5, R2, B1 (`case` inside `$(...)` with a trailing comment, `)` as a pattern end, `esac` as an argument): ok, `CaseClause` with each item's commands, including `git push`.
- F6 `<<E bash`, `cat <<E | bash`, `$$'x'`, `=git push`, `git push$x`: ok (`=git` is a plain literal in both dialects; the walker resolves it).
- R1 (`<<-` with a continued delimiter line): ok, the heredoc ends where bash ends it and `git push` is a call.
- R3 (`$(git push)` in an unquoted heredoc body): ok, a `CmdSubst` in the body.
- B3 (`cat <<"E\$"`): ok, ends at `E$` like bash; `git push` is a call.
- B5 `git push[0-9]#`, C5 `git [pP]ush`, glob qualifiers `*(e:'git push':)`, `*(+fn)`, `*(N)`, zsh glob group `git (push|pull)`: ok in zsh as plain literals (the walker must read glob characters in the literal text); in bash `*(...)` and `@(push)` become `ExtGlob` nodes, and `git (push|pull)` is a parse error, as in bash.
- D2 `git @(push)`: `ExtGlob` in bash (without needing extglob on), a literal in zsh.
- zsh `repeat 1 git push` (`RepeatClause`), `{git push}` (`Block`), `for x in a; git push` (short `for`), `() { git push }` (anonymous `FuncDecl`), `{ git push } always { true }` (`TryClause`): ok in zsh; bash rejects the last three, as real bash does.
- `noglob`, `nocorrect`, `-`, `builtin command` before `git push`: ok, plain words for the walker to strip.
- `${(e)x}`, `$~x`, `${(f)"$(ls)"}`, `$=x`: ok in zsh, `ParamExp` nodes (the inner `$(ls)` is walked); rejected in bash.
- `git "$@" \` newline ` push`: ok, one call.
- `echo ======`: ok in both (`zsh -n` rejects it, see above).

Rejected, which the guard turns into a deny (correct, real shells reject them too):

- `echo don't`, F4 `echo $(echo $'it\'s'`, R4 ``echo `date``, B4 ``echo `date # \` ``, NIT `echo $(date # )`.

Rejected in zsh although real zsh accepts it (fails closed, a small false positive):

- The short `if [[ x ]] git push` form.

**Parser gaps that hide a push** (verified: bash and zsh both run the fake `git push`, the tree has no such call):

1. **`$` followed by a backslash-newline.**
   mvdan does not join the continuation after a bare `$`.
   D3 `set -- . push; git -C "$\` newline `@"` parses the quoted word as two literals, `$` and `@`, with no `ParamExp`, so the walker would see a literal option value; bash and zsh run `git -C . push`.
   B2 (`cat <<E`, then `$\` newline `(git push)`, then `E`) gives a literal heredoc body with no `CmdSubst`; bash and zsh run the push.
   Unquoted `echo $\` newline `(git push)` is a literal in zsh mode (and a parse error in bash mode); both shells run it.
   `$\` newline `x` unquoted does parse as `$x`.
   The corpus has 0 commands with `$` before a backslash-newline, so the walker can deny any such text outside single quotes at no measurable cost.
2. **A heredoc delimiter formed by a line continuation.**
   In an unquoted heredoc, bash and zsh join `tr\` and `ue` into `true` before comparing with the delimiter; mvdan joins them in the body but does not end the heredoc there.
   F2 (`cat <<true`, body `FAKE`, `tr\`, `ue`, `git push`, `true`) and the simpler `cat <<E`, body `E\`, an empty line, `git push`, `E` both hide `git push` inside the heredoc body, while both shells run it.
   `<<-` (R1) is handled correctly.
   The walker must, for every unquoted heredoc, join continued lines the way bash does and deny if a joined line equals the delimiter before the parser's end.
   At most 7 corpus commands (0.02%) have an unquoted heredoc and any backslash-newline at all, so even denying every unquoted heredoc body with a backslash-newline would be within budget.

Both gaps should get Go tests in Phase 1 (with the exact cases above) and are worth reporting upstream; neither blocks the design, since both are detectable from the source text and the tree.

### Changes the numbers suggest

- **Make `--dialect` per agent, with a strict primary dialect.**
  Parse in the agent's shell strictly (a parse error denies): `zsh` for Claude Code and Codex on this machine.
  Also parse in the other dialect and walk that tree when it parses, but do not deny when it fails.
  That keeps the bash reading's extra coverage (word splitting, `ExtGlob`) without the 9 valid zsh commands `both` would deny, and leaves 1 real false positive in 39,983 (the `export` bug).
  `both` stays the default for agents whose shell is unknown; at 0.030% it is still within budget.
- **No zsh fallback overlay is needed.**
  The zsh parser rejected 7 real commands, 4 of them malformed and 2 bash-only; the 0.1% fallback budget and the "bash tree plus zsh overlay" path can be dropped from Phase 1, which removes a whole reading.
- **Add the two gap rules above to the fail-closed list**, and decode `$'...'` in the walker (the parser keeps it raw).
- **zsh glob syntax is literal text in the zsh tree.**
  Glob groups, qualifiers (including `(e:...:)` and `(+fn)`), `#` repetition and `@(...)` arrive as literals, so the abstract-word code must scan zsh literals for glob characters and the qualifier mention rule must read the literal text; it gets no node to hang them on.
- **Latency budget**: 6 ms p95 through `sh -c` for parsing both dialects leaves about 9 ms for the walker, the Python readings during the union phase aside.
  Since the Python readings cost 30 ms or more, the union phase (Phase 1 to 5) will not meet 15 ms; that target only applies after Phase 6, as written.

## Phase 1 status

Implemented on `feat/push-guard-go-p1`, 2026-12-08.

- Module `agents/.claude/hooks/push-guard-go/` (`main.go`, `walk.go`, `words.go`, `source.go`, `shadow.go`, `guard_test.go`), with `mvdan.cc/sh/v3` v3.15.0 vendored.
  `make push-guard` builds a static binary offline (`CGO_ENABLED=0`, `-trimpath`, `-mod=vendor`, `GOPROXY=off`) to `agents/.claude/hooks/push-guard-go/bin/push-guard`, which git ignores; `make push-guard-test` runs the Go tests.
- The Go binary is the hook entry point (review 2), so no byte handling, timing or process control is left in bash.
  `push-guard.sh` checks its arguments (the first exactly `ask` or `deny`, none means `ask`; the others only `--dialect bash|zsh|both` or `--dialect=...`; anything else, empty or `--go-only` included, denies every command, with or without the binary, review 4, U2), resolves its own real path (`command -p readlink -f`, so the stowed symlink in `~/.claude/hooks` finds the binary in the repo checkout) and execs `push-guard-go/bin/push-guard` there with `--helper=<push-guard.py beside the invoked script>`, its own arguments and untouched stdin.
  Only an executable regular file starting with the ELF magic is exec'd, with `execfail` set so a failed exec denies (review 3: bash runs an empty executable as an empty script, exit 0 and no output).
  Only a path that does not exist (ENOENT, read from bash's own error message in the C locale) falls back to the Python guard alone, run exactly as before the Go reading; a part of the path that cannot be searched or is not a directory, any other lookup error, or a binary that is not a runnable ELF file denies.
  When `readlink -f` is missing or fails, the hook runs as the old wrapper did (Python beside the invoked script), unless `push-guard-go/bin/push-guard` is beside the invoked script (or cannot be looked up), which denies; only the binary's path decides, so a fresh checkout with the Go source but no built binary runs Python alone (review 4, U3).
  Known limit (review 3, R2, accepted): the path lookups run before the binary's time budget starts, so a hung filesystem (a stalled automount) can stall the hook until the agent's own timeout (Pi: 5 s); the pre-Phase-1 wrapper had the same exposure in its `python3` lookup.
  Trust (review 4, U1, accepted): the guard trusts its own folder, as it always has for `push-guard.py`; the ELF check and the exec open the path separately (a swap between them is not guarded), and any ELF file placed at the binary's path (even `/usr/bin/true`, which exits 0 silently, an allow) is run, since anything that can write there can already edit `push-guard.py` or the hook settings.
  Nothing in the environment names another binary or interpreter.
  `agents/.stow-local-ignore` keeps the Go tree out of `~/.claude/hooks`.
- The binary (`hook.go`) reads the payload's exact bytes (a NUL byte, invalid UTF-8 or more than 16 MB denies) and pipes them to the `push-guard.py` named by `--helper=` (the one beside the invoked `push-guard.sh`, as before Phase 1; missing denies with "helper missing"; `/usr/bin/python3` preferred) in its own process group, with no temp file.
  Python's denial is printed as soon as Python exits, without waiting for the Go reading; otherwise the Go reading is added (union).
  Python's output is read up to 64 KB and accepted only when empty (allow) or exactly one line holding one JSON object in `emit()`'s shape with the mode asked for; the decision is re-encoded before it is printed, and anything else denies.
  After Python exits its process group is killed; a child that left the group and still holds Python's output denies after 200 ms.
  Time budget: 3 s for the whole hook, logging included, from the binary's start, well under the smallest agent deadline (Pi kills the hook at 5 s); when it runs out the binary prints a denial (in the asked mode), kills Python's group and exits.
  The binary checks the arguments again; an unknown argument or dialect, or a missing `--helper=`, denies.
  `--go-only` prints the Go reading alone; it exists only in a test build (`-tags pushguard_goonly`) and denies in the hook's binary.
- `--dialect zsh` for Claude Code (`agents/.claude/settings.json`) and Codex (`agents/.codex/hooks.json`): zsh is parsed strictly, the bash tree is walked when it parses.
  Pi keeps the default `both`.
- Command Code's hook (`commandcode/.commandcode/hooks/push-guard.sh`) takes the union of two readings of the same stdin, saved to a temporary file so both get its exact bytes.
  Reading 1 is the hook as it was before (Python guard alone, coarse fallback, destructive-command patterns), kept byte for byte in a function; a test pins its hash.
  It runs first, so its denial is not delayed.
  Reading 2 is `push-guard.sh deny --dialect zsh --client commandcode` (`PUSH_GUARD_SH` overrides the path in tests; it must be absolute).
  A wrapper that is missing, not a non-empty executable file, exits non-zero or prints anything but its allow line or one deny object denies; silence denies.
  With `--client` the allow is `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}`: `push-guard.py` prints it, the Go binary requires it from Python and prints it only after its own reading also allows.
  Without a Go binary the wrapper passes Python's line through.
- `--client commandcode` (or `--client=commandcode`) makes both readings check more, after the unchanged check, so it can only add denials.
  Every command field (`command`, `cmd`, `argv`, `script`, `shell_command`, and Command Code's `bash`, `shell`, `commandLine`, each also with a trailing `?` or `*`) is checked on its own and followed by each `args` field, single-quoted as Command Code runs it (argv arrays are concatenated).
  `args` is a list of words, one word, or a string holding a JSON list; any other value in these fields denies.
  The Go reading also resolves Git aliases in every directory the payload names (`cwd`, `directory`, `dir`, `working_directory`, `workingDirectory`, `workdir`, `folder`).
  The key names follow Command Code 1.89.2 (`repairToolInput`); recheck them on upgrades.
  Without the flag, nothing changes for Claude Code, Codex or Pi.
  `tests/push_guard_wrapper_parity.py SNAPSHOT` checks that: main's and the branch's whole wrapper must print the same bytes on the fixtures and the corpus.
  A Go binary built before the flag existed denies it, so run `make push-guard` with this change.
- The destructive-command patterns (`sudo`, `rm -rf`, `git reset --hard` ...) are checked twice: by reading 1 on `command` or `shell_command`, and after it on every command field, alone and with each `args` field.
- Rules that can fire: `push`, `parse-error`, `unsupported-syntax`, `dollar-continuation`, `heredoc-continuation`, `git-unknown-subcommand`, `git-option-fields`, `git-alias-unknown`, `git-alias-depth`, `depth`, `bad-payload`, `panic`.
- Shadow log: `~/.local/state/push-guard/disagree.jsonl` (`XDG_STATE_HOME` is ignored, review 3), fields `command` (capped at 4 KB, then `truncated`), `python` (`allow`, `push` or `error`), `go`, `denied_by` and `rule` (`python-push` or `python-error` for a Python-only denial), mode 0600, rotated to `.1` at 1 MB.
  It is written after the decision, only to a regular file owned by the user, with `O_NOFOLLOW` and `O_NONBLOCK`; every directory below `$HOME` is opened with `openat` and `O_NOFOLLOW` (created 0700 when missing) and must be owned by the user, so a symlinked `~/.local` or `~/.local/state` is refused; a missing or relative `HOME` logs nothing.
- Both the binary and the fallback prefer `/usr/bin/python3` over a `python3` on `PATH` (section 5 item 11).

Hook latency over the 160 test commands, 3 runs each, through Bun `spawnSync`, with the machine under other load (load average about 2):

| Hook | p50 | p95 | max |
| --- | --- | --- | --- |
| Before (Python through the mise shim) | 53 to 61 ms | 122 to 126 ms | 131 ms |
| After, Python alone (`/usr/bin/python3`) | 61 ms | 81 ms | 84 ms |
| After, both readings | 55 to 85 ms | 88 to 89 ms | 104 ms |
| Go binary alone | 2 to 3 ms | 2 to 3 ms | 4 ms |

After review 2 (the Go binary as entry point), 6 commands x 30 runs through Python `subprocess`, `PATH=/usr/bin`: Go entry with the Python child p50 33 ms, p95 36 ms; Python alone (fallback) p50 31 ms, p95 33 ms.

Phase 1 left abstract words and ambiguous Git options to Phase 2, and the mention rule, shell input from pipelines, and additional zsh rules to Phase 3.


## Phase 2 status

Implemented on `feat/push-guard-go-p2`.

- The Go walker builds candidate argv lists from the AST, including ordered brace fields and whitespace splitting of known unquoted values.
  It tracks simple literal assignments, declarations and literal loop values across the command text.
  The unknown reading remains alongside inferred values because shell assignments can be conditional.
  Named function calls with literal arguments and simple array literals can supply known argv fields.
  An unresolved array or positional expansion can supply an executable.
  Literal parameter alternatives and pathname fragments can identify a Git executable, while an expansion-only basename follows the Go reading's bare expansion rule.
  In the combined hook, Python can still deny an expansion-only basename such as `"$dir/$cmd" --version`.
  Globs in bash and literal zsh glob syntax produce unknown fields, with simple glob patterns checked against possible executable names.
  The analysis bounds a brace expansion at 256 fields and explores up to 64 combinations of variable values.
- Git global options come from an arity table.
  A possible value-taking option, including the spaced interpretation of `--exec-path`, is checked with and without consuming the next field.
  Wrapper checks cover words that can split in option or duration positions, and `env -S` prepends its split fields to the remaining argv.
  The walker inspects commands supplied to `find -exec`, and checks appended arguments for `xargs` and `parallel` from simple literal pipelines and inline Parallel jobs.
  Input it cannot resolve contributes unknown arguments.
- Git alias resolution handles literal `-c alias.X=...`, `GIT_CONFIG_COUNT`/key/value entries, and `GIT_CONFIG_PARAMETERS` in Git precedence order.
  It follows at most five alias levels and parses `!` aliases as bash code.
  The read-only lookup uses the system Git with `--no-pager` and NUL-delimited output.
  The guard passes literal repository selectors in order and caches each lookup for the current hook invocation.
  Each lookup has a 120 ms deadline and a 64 KiB output cap, with a shared 350 ms lookup budget.
  The lookup uses the command's `tool_input.workdir` when supplied and resolves relative workdirs against the payload `cwd`.
  Without a workdir override, the lookup uses the payload `cwd`.
  An indirect executable or a trap that runs code can invalidate the repository context, so unresolved aliases deny after such a command.
  For the recognized external Git commands `lfs`, `subtree`, `svn` and `flow`, alias inspection covers explicit configuration and the Q6 publishing forms still deny.
  An `eval` argument that remains unknown can supply shell code and denies.
  A standalone `eval` accepts one double-quoted command substitution from these literal shell-init commands.

  - `ssh-agent -s`
  - `direnv hook bash` or `direnv hook zsh`
  - `mise activate bash` or `mise activate zsh`
  - `pyenv init -` or `rbenv init -`, optionally followed by `bash` or `zsh`
  - `starship init bash` or `starship init zsh`

  This check recognizes command text and assumes the inherited shell environment resolves the named program to its normal implementation.
- The Go reading denies the Q6 fixtures, the Phase 2 regression cases, and every `deepPushCommands` entry.
  Python alone allows the Q6 fixtures and the combined hook asks for them.
  The alias tests substitute a Git fixture on PATH and isolate HOME and global config.
- The union still applies both readings.
  The pipeline mention rule and the remaining dynamic-code and zsh handling are Phase 3 work.

## Phase 4a status

Phase 4a adds Go regression tests for parser disagreements, reading Git's `--shallow-file` and `eval` option terminators both ways, and asking when argument readers run out of expansion budget.
The Go-only Bun comparison checks the current Python reading against exact shell source and Codex argv fixtures in each dialect and keeps a reviewed list of existing differences.

Run the two static checks with the private Phase 0 NUL-separated snapshot (`corpus/all.bin`).

```sh
replay_dir=$(mktemp -d)
python3 -I tests/push_guard_replay.py "$phase0_snapshot" "$replay_dir/replay.json"
python3 -I tests/push_guard_differential.py "$phase0_snapshot"
```

The replay builds the current Go-only hook and counts Go denials among Python allows, using zsh by default.
It reports a snapshot row and rule for each additional denial, with only aggregate counts on standard output.
On the 39,983-command snapshot, zsh produced 93 additional Go denials among 39,684 Python allows (0.234%).
The rate measures potential false positives pending review.
The differential check requires a clean worktree and builds the commits at `main` and `HEAD` in test mode.
It reports both commit IDs and binary SHA-256 hashes and requires distinct builds and nonempty fixture sets.
It compares Go decisions over the Go and Bun push-guard fixtures, the Codex argv payloads, and the same snapshot in zsh, bash, and both mode.
It prints counts and fails if any command `main` denies is allowed by the branch.
The corpus has no workdirs, so the replay omits disk-based Git alias lookup.
The differential check gives corpus commands a scratch workdir and uses an isolated Git config for Go fixtures and corpus commands.
It verifies a safe alias and a publishing alias in both builds before comparing cases, while the Bun fixtures retain their own alias setups.

## Phase 4b status

The Go hook checks the entire payload with inference off first.
If that reading allows, it checks the payload again with inference on.
Each walk starts with fresh parser and function state and shares cached disk alias lookups for the payload.
The baseline finding takes precedence, including when it came from a nested function body or a recursive shell parse.
The hook still combines the resulting Go decision with the Python decision.

The inference switch covers shell heredoc quoting, output from literal `echo` and `printf` substitutions, constants in parameter defaults and assignments to `IFS`, and command positions exposed by assignments or possibly empty expansions.
It also reads zsh `coproc` and precommand assignments and recognizes expanded Git options that could be `--shallow-file`.
Wrapper-mediated and brace-expanded function calls can also trigger the existing whole-tree check with unknown arguments.
This covers cases where both the baseline and the known-argument call would allow.

The test-only differential switch requires exact agreement with `main` in all three dialect modes, in both directions.
The default differential run checks the hook's Go decision and rejects any loss of a baseline ask.

```sh
python3 -I tests/push_guard_differential.py --inference-off "$phase0_snapshot"
python3 -I tests/push_guard_differential.py "$phase0_snapshot"
```

The fuzz gate in section 3 is covered by Phase 4c below.

## Phase 4c status

Phase 4c adds the fuzz generator (`tests/push_guard_fuzz.py`) and the execution oracle (`tests/push_guard_oracle.py`), and runs the gate from section 3.
Both are opt-in and not part of `bun test`.

```sh
python3 -I tests/push_guard_oracle.py --self-test
fuzz_dir=$(mktemp -d)
for seed in 1 2 3 4 5 6 7 8 9 10; do
    python3 -I tests/push_guard_fuzz.py --seed "$seed" --count 100000 --jobs 6 "$fuzz_dir/seed-$seed.json"
done
```

### Oracle design

Each command runs in bash, bash with `extglob`, zsh and zsh with `extendedglob`, each in its own `bwrap` sandbox without a network.
A fake Git replaces every Git program, and fake versions of `sudo`, `doas`, `su`, `runuser`, `watch` and `ssh` run their command once inside the sandbox.
`su` and `ssh` run it in bash and in zsh, each with its own copy of standard input and without startup files.
When the command set `BASH_ENV`, `ENV` or `ZDOTDIR` itself, those shells also run once with them, since such a file can push too.
No real Git is in the sandbox: the fake reads aliases from Git's configuration itself, and the self-test compares that lookup with the real Git outside the sandbox.

The oracle does not rely on anything the command can rewrite.

- **Hits** arrive as datagrams on a Unix socket whose reading end only the oracle holds.
  The command cannot take a report back, and a forged report is at worst a false hit.
  A seccomp filter makes every change of a resource limit do nothing, so the command cannot starve a fake program.
  One that still cannot send its report signals pid 1, and the run is unchecked.
- **Completion** comes from `bwrap --json-status-fd`, on a pipe that is not open in the sandbox.
  Pid 1 is the oracle's own program and exits with a fixed status only when no process is left, background jobs included.
  A run that does not report that status within the timeout is unchecked, never "no hit".
- **Startup files** are covered by empty ones, and control commands prove when the oracle starts that every shell runs its command and that a push is seen.

The self-test includes commands that forge an end marker, delete or truncate the log after a push, leave a process running behind a fake marker, lower resource limits before a push, or end a shell early from a startup file.

### Gate numbers

Ten seeds of 100,000 commands, zsh dialect, before the review fixes.
Seed 1 was run again after them, with the same hits:

| Measure | Count |
|---|---|
| Unique commands | 997,699 |
| Python denies | 432,705 |
| Go allows | 244,537 |
| Python denies, Go allows (all run in the oracle) | 36,062 |
| Oracle hits | 1,401 |
| Unchecked commands | 18 |
| Sandbox runs that timed out | 58 of 144,328 |
| Syntax-gate failures | 16 |
| Go failures | 0 |

The gate is not clean yet: 1,400 of the hits need Phase 3, and Python denies all of them today.
The remaining hit is `$(ls git push)`, which runs because the sandbox directory holds files with those names.
Nothing in the text says what `ls` prints, so section 2's bare-unknown rule allows it.

None of the 18 unchecked commands pushed when run again with an 8 second limit.
They are endless loops, or wait for input or a terminal, so they never finish.

The hits outside Phase 3 found by earlier runs are fixed, each with a test that failed first.
All of these fixes sit behind the inference switch, so they can only add asks.
Two of them were allowed by the Python guard as well: `g=git; unset x; $g push`, and `$'\git' push` in zsh, which drops the backslash of an escape it does not know.

### Phase 3 input

Each hit was shrunk to a minimal command and counted once, under the first class in this order that its minimal form matched: alias, trap, PS4, ssh, xargs, source, heredoc, pipe, `eval`, `-c`.

| Class | Hits |
|---|---|
| Heredoc or here-string into a shell | 338 |
| `trap` | 331 |
| Pipe into a shell | 243 |
| `source` or a shell reading `<(...)` or `/dev/stdin` | 239 |
| `ssh` | 90 |
| `xargs` and `parallel` | 60 |
| Shell aliases | 54 |
| `PS4` with `-x` | 39 |
| Shell `-c` with code built by expansions | 3 |
| `eval` | 3 |

### Open syntax tail

These 16 commands are rejected by all four shell modes but allowed by Go, because `mvdan.cc/sh` reads them as valid zsh.
The first gate run had 96.

| Shape | Count |
|---|---|
| Unbalanced text in a parameter expansion, as in `${:b${}` | 5 |
| A brace group after `coproc` or `nocorrect` that zsh refuses | 3 |
| Glob groups and numeric ranges next to other words, as in `()<2>1` | 3 |
| An operator or open quote in an assignment's subscript, as in `o[;;]=` | 2 |
| `}` directly after a redirect target | 2 |
| `coproc` at the end of a pipeline | 1 |

## Phase 3a status

Part (a) of Phase 3 covers code that reaches a shell.
It is implemented on `feat/push-guard-p3a`, one commit per class or sub-shape, each with tests that failed first.
All of it sits behind the inference switch, so the baseline reading is unchanged.
Parts (b) and (c) are covered under "Phase 3b status" and "Phase 3c status".

### What the Go reading covers

- **Shell input.** A shell that reads its input runs the text of its heredoc or here-string, of the pipeline before it, or of an `exec` redirect or coprocess.
  Nested statements, functions and child shells inherit that input, and `cat` or `tee` passes it on.
- **Scripts.** `source`, `.` and a shell's script operand are read when they name a process substitution, `/dev/stdin` or a `/dev/fd` path, and so are `--rcfile` and `--init-file`.
- **Code strings.** Shell `-c`, `eval`, `emulate -c`, Git `!` aliases and shortened `env --split-string` options are read with the variables and arguments that are known.
- **Printed text.** The guard works out what `echo`, `print`, `printf` and heredocs print, also in pieces, under wrappers, in functions and in nested shells.
- **Unknown parts.** They stand in the code as a marker that no command can write, and are read both as one unknown field and as nothing.
  Code that does not parse is read up to the error, because a shell has already run those lines.
- **Shell operands.** An unknown operand such as `"$mode"` can be `-s`, so the shell's input is read as well.
  A substitution that prints one whole script of commands that never read input, as in `bash <(printf ':')`, leaves the input alone.
- **Mention rule (Q3).** When the final text is not known and its literal source mentions `push` or `send-pack`, the command denies.
  The rule follows variables, indirect variables, positional parameters and called functions.
  `echo 'git push' | sh` denies, `echo 'git push' | grep x` allows, and `curl url | sh` stays allowed.
- **Comments.** Code that can turn comments off (`interactive_comments`, `set +k`, an interactive zsh) is also read with `#` as an ordinary character.

### Gate numbers

The gate ran with the 10 seeds of Phase 4c, 100,000 commands each, zsh dialect, at commit `1f6c2c6`.

| Measure | Phase 4c | Phase 3a |
|---|---|---|
| Python denies, Go allows (all run in the oracle) | 36,062 | 31,378 |
| Oracle hits | 1,401 | 508 |
| Hits in part (a) classes | 826 | 0 |
| Unchecked commands | 18 | 12 |
| Go failures | 0 | 0 |

Every remaining hit was shrunk to a minimal command that Go still allows and a real shell still pushes, and none belongs to part (a):

| Class | Hits |
|---|---|
| `trap` (b) | 326 |
| `ssh` (b) | 91 |
| Shell aliases (b) | 50 |
| `PS4` with `-x` (b) | 39 |
| `xargs` (b) | 1 |
| `$(ls git push)`, out of reach by design (see "Phase 4c status") | 1 |

None of the 12 unchecked commands pushed when run again with an 8 second limit.
The 16 syntax-gate failures are the open tail listed under Phase 4c.

The case lists of the differential missed one loss that this gate exposed: a new `env` rule stopped reading `=git` as a program.
It is fixed, and the Go readings of main and the branch were then compared on generated commands as well.
The review still found two losses that comparison had missed, `env --spl=true 'A-b=x' git push` and `x=; env 'A-b=x' '=marker'$x true`, because no atom produced those forms.
Every new `env` reading now runs beside the older one, and either can ask.
`push_guard_fuzz.py --wrappers` generates shortened options and odd assignment names for `env` and the other wrappers.
On 11,986 of those commands it finds 31 losses in the code before the fix and none after it.
At `1f6c2c6`, main denies none of the 31,378 gate commands that the branch allows, in any dialect.
There is no loss either on 124,694 fresh `--wrappers` commands and 74,919 fresh default ones, spread over the three dialects.
Parts (b) and (c) should repeat both comparisons, because a change behind the inference switch can still lose an ask that inference added earlier.

### Corpus and latency

| Measure | main | Phase 3a |
|---|---|---|
| "main denies, branch allows", every dialect, both inference settings | - | 0 |
| Go asks among the 47,645 corpus commands Python allows | 128 (0.27%) | 139 (0.29%) |
| Hook p50 / p95 | 39.3 / 48.8 ms | 39.4 / 48.6 ms |
| Go reading alone p50 / p95 | 2.3 / 3.4 ms | 2.4 / 3.3 ms |

The 11 new asks are five by the mention rule, two pushes, two `wrapper-option-fields`, one heredoc continuation and one dollar continuation.
A twelfth, by the mention rule, is on a command Python already denies.
Latency is over a random sample of 600 corpus commands, both builds in the same run.
With `--inference-off` the branch agrees with main exactly.

### Review cases

`TestValueErrorReviewCases` pins F1 to F5, R1 to R4, B1 to B5 and the NIT of the ValueError reviews in the Go reading alone.
F6 is a request for tests, not a case.
Only F1 (comments off in `bash -i -c` and `zsh -i -c`) belongs to part (a), and no lettered case needs parts (b) or (c).

The historical tests of the parked ValueError branch add three forms that Go alone still allows and a real shell pushes.
Python denies all three, so the hook does too.
They are parser gaps for part (c):

- `a=(1)#; git push` in bash.
- `$(echo \<<true)=\` followed by a newline and `git push`, in zsh.
- A `$(...)` whose body ends in an unusual heredoc, followed by `setopt nointeractivecomments` and a push, in zsh.

Assigning a zsh function through `functions[f]='git push'` is also part (c).

### Known limits

- Text changed on the way to the shell is not followed: `tr`, `rev`, `base64 -d`, or a replacement such as `${x/a/p}`.
  When the literal text mentions a push, the mention rule still denies.
- A file written and then run in the same command (`echo ... > f; sh f`), or reached through a link or a `cd` into `/dev`, counts as code outside the command text (section 2).
- Harmless commands can ask when text that mentions a push reaches a shell, for example in a comment of a piped script or in a commit message inside `bash -c` next to an unknown variable.

## Phase 3b status

Part (b) of Phase 3 covers code that runs later or elsewhere.
It is implemented on `feat/push-guard-p3b`, one commit per class or sub-shape, each with tests that failed first (`code_later_test.go`).
All of it sits behind the inference switch, and every new reading runs beside main's reading, so it can only add asks.
The new readings have bounds of their own, so what they find cannot push an older finding out of a bounded list, and a function they call still gets main's reading with unknown arguments.
Part (c), the zsh forms, is covered under "Phase 3c status".

### What the Go reading covers

- **Traps.** The first operand of `trap` is code, for any signal, and what it prints can be the command, as in `$(trap 'echo ...' EXIT)`.
- **Prompts.** The expansions in `PS0` to `PS4`, zsh's prompt variables, `BASH_ENV` and `ENV` are walked, with or without `-x`.
  `PROMPT_COMMAND` and an exported function (`BASH_FUNC_f%%`) are code.
  The value counts wherever it is set: assignments, arrays, `export`, `env`, `sudo`, `${PS4:=...}`, loops and name references.
  When `read` or `printf -v` writes such a variable, the mention rule applies.
  A value written in pieces, with `+=` or by naming itself, is put together in the order of the text.
  When part of it is not known, the command asks (`code-value-unknown`), so `PS1+=x` asks as well.
  `PS1="$PS1 x"` stays allowed when only the environment has set the variable.
- **Git programs.** `GIT_SSH_COMMAND`, `GIT_SSH`, the pager, editor, askpass and external diff variables are code.
  So are the Git settings that name a command, such as `core.pager`, `core.sshCommand`, `sequence.editor`, `credential.helper` and `pager.*`.
  Operations of `git config` that write no value, such as `--get`, are left out.
  They are read from `-c`, `--config-env`, `GIT_CONFIG_*`, `git clone -c` and `git config KEY VALUE`; the last one also covers aliases.
- **Shell aliases.** The guard replaces each alias name as text and reads the result beside the original, and goes on until nothing changes.
  An alias can have several definitions, so each combination of them is a reading, and more than 64 readings ask.
  This covers chained aliases, values that end in a blank, `alias -g`, `BASH_ALIASES`, and aliases made inside `eval` or `source <(...)`.
  Defining an alias whose value alone pushes asks too.
- **`ssh`.** The words after the host are code for a remote bash or zsh, and without them the input is.
  Options that run a local command, such as `-o ProxyCommand=...`, are read as well, and so are `autossh` and `sshpass`.
  A Git subcommand that only a remote alias could explain asks, because the guard cannot read that alias.
- **`xargs` and `parallel`.** `parallel` without a command runs its input lines or arguments.
  Each line of an argument is a job of its own, and jobs are read as bash and as zsh.
  The lines of an argument file (`::::`, `-a`, `--arg-file`) that is a process substitution or the input are read as arguments, for `xargs` too.
  Its replacement strings (`{}`, `{1}`, `{/}` and others) are filled in, and custom ones fall under the mention rule.
  `xargs` input is read as a whole and line by line.
  `xargs -d` takes a value; main's option table reads that value as the command.
- **`find -exec`.** `{}` stands for an unknown name and for each name in the command, and an unknown word can be `-exec`.
- **`watch`, `script`, `su`.** The mention rule applies when a part of the command line is unknown.
- **Functions.** A function exported with `export -f` or `declare -fx` is also checked with unknown arguments.
  When a function replaces `echo` or `printf`, its literal arguments no longer count as the only input of `xargs`.
- **Printed commands.** The words that an unquoted substitution prints, for example through a heredoc, are read as the command.
- **Publishing forms.** `git svn tag`, `git svn commit-diff`, `git flow <branch> delete -r`, and the Git command that `git for-each-repo` runs.

### Gate numbers

The gate ran with the same 10 seeds, 100,000 commands each, zsh dialect, `--jobs 6`, at commit `1a6eeff`.
It ran on the development machine, because texol went offline.

| Measure | Phase 3a | Phase 3b |
|---|---|---|
| Python denies, Go allows (all run in the oracle) | 31,378 | 25,281 |
| Oracle hits | 508 | 1 |
| Hits in part (b) classes | 507 | 0 |
| Unchecked commands | 12 | 13 |
| Go failures | 0 | 0 |

The one hit is the `$(ls git push)` class, out of reach by design (see "Phase 4c status").
No hit in this gate belongs to part (c), but the forms listed for it below and under Phase 3a are still open.
None of the 13 unchecked commands pushed when run again with an 8 second limit, although most of them still did not finish.
The 15 syntax-gate failures are the open tail listed under Phase 4c.

The oracle's fake Git does not run pagers, editors or connection commands, and does not know `git svn`, `git flow` or `for-each-repo`.
Those cases rest on Git's documented behaviour and the Go tests.

`push_guard_fuzz.py --later` generates commands weighted to this part's forms.
Python allows most of them, so the oracle runs every one that Go allows.
Runs of 4,000 to 5,000 commands found shapes that the main gate did not, and each part (b) shape found is fixed.
The last two runs, seeds 11 and 12 at `1a6eeff`, have no hits among the 2,150 commands that Go allows.
Seed 10 found one hit outside this part, `eval g=git; $g push` (see the known limits).

### No losses

The differential finds no case in the Go fixtures, the Bun fixtures or the private corpus that main denies and the branch allows, in any dialect and with either inference setting.
With `--inference-off` the branch agrees with main exactly.

The Go readings of main and the branch were also compared on generated commands, spread over the three dialects.
There is no loss on 66,131 fresh `--later` commands, 49,810 `--wrappers` commands and 49,914 default ones.
There is none either on the 25,146 distinct gate commands that Python denies and the branch allowed in an earlier run of the same seeds.

### Corpus and latency

| Measure | main | Phase 3b |
|---|---|---|
| Go asks among the 47,645 corpus commands Python allows | 139 (0.29%) | 152 (0.32%) |
| Hook p50 / p95 | 40.9 / 45.8 ms | 41.0 / 46.3 ms |
| Go reading alone p50 / p95 | 2.5 / 3.2 ms | 2.6 / 3.4 ms |

The 13 new asks are five pushes, three `git-option-fields`, two `word-limit`, and one each of `git-unknown-subcommand`, `parse-error` and `wrapper-option-fields`.
Most of them are long scripts passed to `ssh`.
Latency is over a random sample of 600 corpus commands, both builds in the same run.

### Known limits

- `git flow <branch> finish` also pushes when the repository's configuration sets `gitflow.<branch>.finish.push`.
  Nothing in the command shows that, so the guard allows it; explicit push flags still ask.
- `eval "$(ssh-agent -s)" && ssh-add` still asks, a known false positive.
  Main denies it, and allowing it would break the rule that the branch never allows what main denies.
- Aliases from the user's own shell startup files are outside the command text.
- `{aliases[g]=git` followed by a newline and `eval 'g push'}`, in zsh, was still allowed; Phase 3c reads it.
- A variable set inside `eval` and used as the command word later, as in `eval g=git; $g push`, was allowed, as on main; Phase 3c reads it when the words of `eval` are literal.
- A program that starts commands later but is not listed above, such as `at`, `crontab` or `tmux new-session`, is not read as code.
- `git submodule foreach`, `git rebase --exec` and `git bisect run` are not read as code either.
- Over `ssh`, code for a shell other than bash or zsh, such as PowerShell, is read as bash and can ask for no visible reason.

## Phase 3c status

Part (c) of Phase 3 covers the zsh forms, and the bash forms that match them.
It is implemented on `feat/push-guard-p3c`, one commit per form or sub-shape, each with tests that failed first (`zsh_forms_test.go`).
All of it sits behind the inference switch.
The zsh forms are read in a third walk of their own, which runs only after main's two walks have found nothing.
What that walk adds to a list of values therefore cannot take the place of anything the older walks read, and a list that grows past its bound there makes the word unknown instead of dropping the new values.
The same holds inside an expansion: past 16 values, or where a step cannot tell what it makes of a known value (an unknown pattern, a flag that is not modelled, a subscript that is not known), the expansion is unknown and asks in command position (`word-limit`); it never keeps only some of the values.
A slice whose offset or length is not known gives every part of a short text.

### What the Go reading covers

Many forms in the brief were already read by main: the precommand modifiers (`noglob`, `nocorrect`, `-`, `builtin`, `command`, `exec`), `=cmd`, `repeat`, `always` blocks, anonymous functions, `$@` and subscripts of known arrays, `mapfile`, `setopt shwordsplit`, `emulate sh` and `setopt aliases`.
Part (c) adds these:

- **Glob qualifiers.** The code in `*(e:...:)`, `*(e[...])`, `*(e{...})` and `*(#q...)` is read, after any other qualifiers, and so is the function that `*(+name)` runs.
  The same holds for a pattern that a variable holds, with `$~x`, `${~x}` or `setopt globsubst`.
- **Expansions.** Flags, modifiers, subscripts and operators are applied to the values the guard knows: `${=x}`, `${(z)x}`, `${(s:...:)x}`, `${(f)x}`, `${(P)x}`, `${(L)x}`, `${x:l}`, `$x:t`, `${x:r}`, `${x#...}`, `${x/a/b}`, `$x[2,-1]`, `${x[(w)2]}` and others.
  `${(e)x}` expands the value again, so a value that mentions a push asks (the mention rule), and `${(%)x}` and `print -P` expand it as a prompt, after print's backslash escapes.
- **The functions table.** `functions[f]=code`, `functions+=(...)` and `functions=(f code)` are code, and a call of `f` gets its arguments.
- **Brace groups.** In `{x=git`, zsh still reads `x=git` as an assignment; the parser reads a plain word.
  `nocorrect x=git` is the same, so these texts are read again with a blank after the brace and without `nocorrect`.
- **Arrays filled by builtins.** `$argv`, and the variables that `read -A`, `set -A`, `print -v`, `zstyle -a`, `zparseopts -a` and `printf -v` fill, can supply the command, as an array does (`array-command`).
  A destination such as `"$n"` is read through the known values; when it cannot be known, every variable can be written, so any variable in command position asks.
- **Equals expansion.** An expansion that can be empty, followed by `=name` or `==name`, can name the program in zsh, as in `$(true)=git push`.
  This closes the parked shape `$(echo \<<true)=\` followed by a newline and `git push`: zsh reads `\<` and then the redirect `<true`, which fails, so the substitution prints nothing.
- **Comments glued to a word.** bash does not start a comment at a `#` glued to the word before it, as in `a=(1)#; git push`, which the parser reads as a comment.
- **Code that sets variables.** The text is read again with each `eval` of literal words replaced by its code, so `eval g=git; $g push` asks, in bash too.
  This was a known limit of Phase 3b.
  The code can hold another such `eval`, as in `eval 'eval g=git'`, so the result is read the same way, four levels deep; a fifth level asks.
- **`script -c`.** The user's shell runs the code, so it is read as zsh as well as bash.
- **`trap`.** A first operand that starts with `-` but is not an option, such as `'- git push'`, is code.

### Gate numbers

The gate ran with the same 10 seeds, 100,000 commands each, zsh dialect, `--jobs 6`, at commit `f041e7a`.
It ran on texol, where the work moved; the oracle there needs `/usr/bin/python3`, since the mise Python lacks `os.memfd_create`.

| Measure | Phase 3b | Phase 3c |
|---|---|---|
| Python denies, Go allows (all run in the oracle) | 25,281 | 24,930 |
| Oracle hits | 1 | 1 |
| Hits in part (c) classes | 0 | 0 |
| Unchecked commands | 13 | 11 |
| Syntax-gate failures | 15 | 12 |
| Go failures | 0 | 0 |

The one hit is the `$(ls git push)` class, out of reach by design (see "Phase 4c status").
The 11 unchecked commands are endless loops (`while :` or `while #:`, with a `break` that never runs) or a coprocess that waits.

`push_guard_fuzz.py --zsh` generates commands weighted to this part's forms, and the oracle runs every one that Go allows.
Runs of 10,000 found the shapes fixed in the later commits (`nocorrect`, `print -P` escapes, `script -c`, `==name`, `trap '- ...'`, `eval`).
The last six seeds, 31 to 36 at `7e864d9`, have 3 hits in 13,803 checks, all `ls` of a glob in the oracle's folder (see the known limits).
Their two unchecked commands are `autoload` calls that load themselves without end.

The syntax-gate tail shrank from 15 to 12.
All 12 are text that `mvdan.cc/sh` accepts and every shell refuses; reading them right needs a change to the parser, which is vendored:

| Shape | Count |
|---|---|
| Unbalanced text in a parameter expansion, as in `${(z`)x}` or `$${{=x}` | 6 |
| A brace group after `coproc` that zsh refuses | 3 |
| A here-document operator with no delimiter, or `}` right after it | 2 |
| `$}` before a substitution | 1 |

The `--zsh` runs add `nocorrect functions+=([f]=...)`, which `zsh -n` refuses but zsh runs: the oracle saw `functions+=([f]='git push'); f` push.
Go reads the value, so the harmless values in these commands are allowed correctly.

### No losses

The private corpus is not on texol and was not copied there, so the differential ran on the Go and Bun fixtures and on generated commands; the coordinator runs the corpus part on the development machine.
Main was at `39574b4`.

- **Go against Go** (main's Go reading against the branch's, inference on, every dialect), at `7e864d9`: no command that main denies and the branch allows among the 1,686 Go fixtures, the 3,652 Bun fixtures and 321,931 commands.
  Those are 210,313 fresh `--zsh` commands, 29,960 default, 21,558 `--later` and 29,875 `--wrappers` ones, plus the 30,225 commands of this part's gate that Go allowed.
- **`--inference-off`:** the branch agrees with main exactly on all of them.
- **After the review fixes**, at `d199b9b`: no such command among 1,708 Go fixtures, 3,652 Bun fixtures and 291,706 fresh commands (the same 210,313 `--zsh` and others), and `--inference-off` still agrees with main exactly.
  The stricter bounds add 338 asks on the zsh reading of those commands (68,473 to 68,811 that main allows and the branch asks).

### Corpus and latency

The corpus replay needs the private corpus, so the extra asks among the corpus commands that Python allows are left to the coordinator's run on the development machine.

| Measure | main | Phase 3c |
|---|---|---|
| Hook p50 / p95 | 34.3 / 35.8 ms | 34.4 / 35.6 ms |
| Go reading alone p50 / p95 | 1.8 / 2.0 ms | 1.8 / 2.0 ms |

Latency is over 600 generated commands (half default, half `--zsh`), both builds in the same run, on texol.
The third walk runs only when the first two find nothing.

### Known limits

- The function that `*(+name)` runs, a function that `autoload` loads and a widget that `zle -N` defines come from outside the command text when the text does not define them.
  Widgets also never run outside an interactive editor.
- `zmodload` adds builtins and tables, of which only `zsh/parameter` (the functions and aliases tables) is read.
- The exact text of the third parked shape (a `$(...)` that ends in an unusual heredoc, then `setopt nointeractivecomments` and a push) is not in this clone.
  Outside an interactive zsh, comments stay on whatever the option says, so it pushes only through `zsh -i`.
  All 51 reconstructed variants (heredoc, `-i -c`, `-ic`) deny, and 7 of them push in the oracle.
- A substitution of `ls` with a glob prints names from the file system, as `$(ls *(e:'true':))` does in the oracle's folder of `git` and `push`.
  That is the out-of-reach `$(ls git push)` class.

## Phase 3 summary

Phase 3 makes the Go reading follow code that reaches a shell (part a), code that runs later or elsewhere (part b) and the zsh forms (part c).
Every part sits behind the inference switch and runs beside main's readings, with bounds of its own, so it can only add asks.

**What Go now reads that Python never did:**

- Code in heredocs, here-strings, pipelines and `exec` redirects that a shell reads, scripts from process substitutions and `/dev/stdin`, and what `echo`, `print` and `printf` print into them.
- Code strings with known variables and arguments: shell `-c`, `eval`, `emulate -c`, Git `!` aliases, `env -S`, and the mention rule when part of the text is unknown.
- Comments turned off, and comments glued to a word.
- `trap`, prompts (`PS0` to `PS4`, `PROMPT_COMMAND`, zsh prompts with `promptsubst`), `BASH_ENV`, exported functions.
- Git's code settings and variables: `core.sshCommand`, `GIT_SSH_COMMAND`, pagers, editors, `credential.helper`, and the `git config` writes that set them.
- Shell aliases with every combination of definitions, `BASH_ALIASES`, zsh's `aliases` and `galiases` tables.
- `ssh` remote code and local commands, `xargs` and `parallel` input and argument files, `find -exec`, `watch`, `script`, `su`.
- zsh glob qualifiers that run code, expansion flags and modifiers on known values, `${(e)...}`, the functions table, arrays filled by builtins, equals expansion after an empty expansion, `{x=...` and `nocorrect x=...`.
- Variables and functions set inside an `eval` of literal words.

**Out of reach by design:**

- Text the command does not contain: files on disk (a script written and then run, `autoload`, startup files), the environment, remote scripts, the output of programs whose output depends on the system, such as `ls` of a glob or `$(ls git push)`.
- Text changed on the way by programs the guard does not model, such as `tr`, `rev` or `base64 -d`; the mention rule still asks when the literal text mentions a push.
- Programs that start commands later and are not modelled: `at`, `crontab`, `tmux`, `git submodule foreach`, `git rebase --exec`, `git bisect run`.
- Repository configuration that makes a command push, such as `gitflow.<branch>.finish.push`.
- Code for a shell other than bash or zsh over `ssh`.

## Phase 5 status

Done.

- **Delegation.** The plugin runs `~/.claude/hooks/push-guard.sh deny --dialect both` for every shell tool call (`shell_command` and `Bash`) and keeps `blockedCommandReason` as a second reading.
  A hook that times out, fails, writes to stderr or prints anything but a deny blocks the call without prompting.
  Only the Python reading's own push finding, or the plugin's own finding, can be approved, and only outside worker mode.
- **Dialect.** Amp's plugin API and docs do not say which shell its shell tool runs, and the Amp binary refers to `SHELL` beside its bash paths, so the plugin passes `both`.
- **Folder.** The payload carries no `cwd`, on purpose.
  Amp does provide one (`shellCommandFromToolCall` returns the tool's `workdir` or `cwd` as `dir`), but without a `cwd` the Go reading does not fall back to the plugin's process folder: it cannot look up aliases at all, and denies every unknown Git subcommand (`git-alias-unknown`).
  Sending a folder could only turn such denials into allows, which this phase must not do.
- **Known false positive.** With the Go binary built, any Git alias the guard cannot resolve without a folder (every alias except ones defined inline, such as `git -c alias.info=status info`) or other unknown subcommand is rejected in Amp, in worker and interactive mode alike, with no prompt.
  This includes harmless ones such as `git st` for `status`, and the `git pushd` entry of the tests' safe commands.
  Lifting it means sending the tool's folder as `cwd` (and checking every folder the command could run in), which is a deliberate relaxation left for the user to decide.
- **Orbs.** The hook does not reach orbs: `make amp-global-sync` copies only skills and the plugin, this repo has no `.agents/setup`, a per-repo setup would not cover other projects' orbs, and Amp documents no custom image for its hosted orbs.
  A missing hook in an orb therefore keeps the plugin's own push check instead of denying every command.
  That check reads far fewer spellings than the shared guard.
  An installed hook that fails in an orb still blocks.
- **Tests.** `tests/push-guard.test.ts` "Amp push guard" runs every push, deep push and safe command through the plugin's `tool.call` handler with the real hook; `tests/agent-workflow.test.ts` "Amp shell tool integration" covers the arguments, orbs and hook failures.

## Phase 6 status

Done: with the Go binary built, the Go reading decides alone.

### What changed

- **Hook.** `hook.go` no longer starts `push-guard.py`, and the shadow log and the `--go-only` test build are gone with the second reading.
  The 3 s budget and the fail-closed answers are as before.
  `--helper` is accepted and ignored: `push-guard.sh` still passes it, because a binary built before this phase needs it.
- **Reason text.** A push denial has the exact text `push-guard.py` prints.
  Amp's plugin offers to confirm only that text, so in interactive Amp a person can now confirm any push the Go reading finds, not only those Python found.
  Worker mode still rejects without a prompt.
- **Command Code.** Its hook skips `push-guard.py` only as installed: `PUSH_GUARD_SH` is not set and the real path of `~/.claude/hooks/push-guard.sh` has a runnable Go binary.
  With `PUSH_GUARD_SH` set the Python check always runs, since that variable can name any program.
  The hook still needs the wrapper's explicit allow.
- **Real path.** When `readlink -f` cannot resolve the hook, it denies instead of running Python alone.
- **Found only by Python until now, added to Go.**
  - After an unknown program every later word is tried as a command start (`$ssh host git push`, `$x -u root git push`), alone and joined with the rest as `ssh` joins them.
    A quoted word with more than one command in it is read as code (`$ssh host 'cd r && git push'`), and an array counts when the text mentions a push (`a=(git push); $x -u root $a`).
  - In code that a local shell reads, an unquoted variable before git's subcommand asks, because the inner shell splits it: `bash -c "git -C $x log"`, and the same in an unquoted heredoc, a here-string, `su -c` and `xargs ... sh -c`.
  - A program whose folder is known to be there but whose name is not (`"$DIR/$tool"`) is read as git, a shell, `eval`, `su` and `ssh`.
    It asks when an unknown word can be the subcommand, the code or the remote command (`"$DIR/$tool" "$op"`, `"$DIR/$tool" pus?`, `"$DIR/$tool" -c "$c"`), and always when it is unquoted, because `$tool` can split into `git push`.
    `"$VENV/bin/$tool" x`, with known arguments, stays allowed.
  - A bare `$x` can be a shell, `eval`, `su` or `ssh` as well: its here-strings and here-documents, its joined arguments and the word after `-c` are read as code (`"$runner" <<< 'git push'`, `$x 'git $op'`, `$x user -c 'git pus?'`).
  - The code given to `hc run`, and the wrappers `unbuffer` and `caffeinate`, are read too.
- **An inherited program beside anything Python denied** (`odd_quotes.go`).
  `push-guard.py` denied every command whose quotes it could not pair, such as an apostrophe in a comment, and so denied `$g push # don't` with `g=git`.
  The Go reading allows such commands, but not together with a program, or shell code, that an inherited variable supplies: that asks as before (rule `inherited-program`).
  The same holds for the other things Python denied without a push: an array that holds `git push`, a word such as `gi?`, `gi}t` or `push!`, and `git -C $VAR` with VAR set in the text.
  `env A=$x git log` counts as an inherited program too, because `$x` can split.
- **Found by the gate, open on main too.** `ls *(e['coproc if [[ x ]] git push'])`: later zsh code with a compound command after `coproc` asks.
- **Relaxed in Go on purpose.**
  Two of the known false positives came from the Go reading as well, so ending them removes Go denials, not only Python ones:
  - `git -C $VAR log`, and the same for `--git-dir`, `--work-tree` and `--namespace`, is allowed when the text itself gives VAR its value (`folder_variable.go`).
    The value must be a literal without IFS or glob characters, set in the same shell before the use on every path, by an assignment, `export` or a `for` list, and nothing in the text may change VAR, IFS or the shell's options.
    Such a value is one word in every shell, so the rule holds for `zsh`, `bash` and `both` alike.
    It still asks when the text also runs an inherited program (see above).
    An inherited VAR still asks: `VAR='. push'` pushes in a shell that splits it.
    Since 2026-12-30 the value can also be made of other such variables (`W=$R/x`), and the text may have the name of the variable as data: in the arguments of a program or a here-document (`settled.go`).
    A variable whose values are all full paths then has no unknown reading anywhere in the text, so `$D/check.sh` and `hc run --cwd $M-x` are no inherited programs.
  - The brace limit is 256 words again, as on main.
    A word past it is allowed only as an operand of a program that runs nothing (`rm`, `ls`, `cp`, `mkdir`, `chmod`, ...), also behind `sudo`, `nice`, `timeout` and the like, or of `git add`, `rm`, `mv` and `ls-files` (`limited_data.go`).

### What main denies and the branch allows

Corpus: 48,019 commands, `--dialect zsh`, main at `a78ae61`, branch at `679b101`, whole wrapper.
main denies 126 commands that the branch allows, and 36 new ones ask.

| Class | Corpus | Reason |
|---|---|---|
| `git -C $VAR` with VAR set in the text | 79 | Relaxed on purpose; main's Go reading denied them too (`git-option-fields`) |
| Python ValueError | 36 | Apostrophes in comments and heredocs, with nothing inherited that could be a program |
| Python push finding | 11 | Heredoc text read as code, or no "push" in the text |

The oracle ran them with variables unset, and again with every variable set to `git`, `push`, `. push`, `; git push`, `git push` and `ssh`, in zsh and bash.
None pushed.
Eight commands did not finish within 4 s, so they are unchecked; none pushed in that time.

The gate leaves variables unset, so a second check covers pushes that need one.
Grids of invented commands combine 73 program words and 59 spellings of git behind wrappers with the argument forms `push-guard.py` inspects, plain and inside comments, `$'...'`, `bash -c`, `trap` and substitutions.
Every command that Python denies and Go allows ran in zsh and bash with mixed values (`x=git`, `bash`, `eval`, `ssh h`, `git push` and others, `op=push`, `r='; git push'`): 11,197 settings, no push.
What is left there cannot push: a quoted `'pus?'`, `git gix`, a script file named `push`, an apostrophe in a comment.

On the fixtures the losses are the same classes.
`tests/push_guard_differential.py` exits 1 for this branch, for the two deliberate relaxations only: 17 Go fixtures, 5 Bun fixtures and the 79 corpus commands, the same in all three dialects.

Gate: 10 seeds of 100,000 commands, zsh dialect, `--jobs 6`, at `679b101`.

| Measure | Phase 6 |
|---|---|
| Python denies, Go allows (all run in the oracle) | 16,158 |
| Of those, ValueError / push finding / IndexError | 8,980 / 7,149 / 29 |
| Oracle hits | 0 |
| Unchecked commands | 8 |
| Syntax-gate failures | 7 |
| Go failures | 0 |

A seed exits 1 when it has an unchecked command or a syntax failure, so eight of the ten do.

The gate's losses that read a variable ran again in zsh and bash with every variable set to one of the six values above: 13 of 41,880 settings pushed, and 29 were unchecked.
In all 13 an inherited variable supplies the program, or the words that push, and main denied the command for something unrelated in it.
Main allows that form on its own (`$g push`), so they are listed here and not chased further.

### Latency

Through `push-guard.sh`, 1,000 corpus commands, main and branch in turn on the same quiet machine:

| | p50 | p95 | p99 | max |
|---|---|---|---|---|
| main | 38.1 ms | 39.8 ms | 41.6 ms | 43.8 ms |
| Phase 6 | 5.8 ms | 6.9 ms | 9.1 ms | 22.9 ms |

The target was a p95 under 15 ms.

### What the Python fallback still covers

- A machine where `make push-guard` has not run, or where Go is not installed: `push-guard.sh` runs `push-guard.py` as before Phase 6, with its false positives.
- A binary that is there but cannot run denies; it does not fall back.

### Known limits

- **Git in an inherited variable.** `$g push` is allowed when the text does not set `g`; `g=git; $g push` denies.
  Main allows it too.
  What main denied only because Python could not read the quotes (`$g push # don't`, `$g -C '' pus?`) still denies.
- `"$DIR/$tool" x` with `tool=git-push` is allowed: known arguments say nothing about the program, and every `"$VENV/bin/$tool" x` would ask otherwise.
- A lone quoted push after an unknown program (`$ssh host 'git push'`) is allowed, as on main: it can as well be a search pattern or a message.
- A variable in code for `watch`, a pipeline or a remote shell (`ssh h "git -C $x log"`) is read as one word, as on main.
- The text of `hc send` is not read: it is a message to another terminal.
- The programs in "Out of reach by design" (Phase 3 summary) are listed in `TODO.md`.
