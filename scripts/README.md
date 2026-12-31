# Scripts Dotfiles Package

> 📖 See [`docs/WORKFLOW.md`](../docs/WORKFLOW.md) for how `hc` fits into the agentic workflow.

GNU Stow package for personal CLI helpers. Commands live under `scripts/.local/bin/` and stow to
`~/.local/bin/` (already on `$PATH`); support data lives under `scripts/.local/share/`.

Install / update:

```bash
make stow-scripts     # or: make restow-scripts to pick up new files
```

## Contents

- `ai-usage` (`aiu` alias) - show usage limits and reset times for all installed coding agents, ranked by what to use first, with a "Use first" suggestion.
  It reads Antigravity quota through `agy usage --json`.
  All callers share a private snapshot at `${XDG_CACHE_HOME:-~/.cache}/ai-usage/snapshot.json`, with refreshes serialized by `flock`.
  Entries refresh after five minutes by default.
  Use `--max-age <seconds>` to change that threshold or `--refresh` to request a fresh read.
  Failed reads keep the last good quota and mark it as cached.
  Failed sources wait until the provider allows a retry or back off from five minutes to an hour, including when you use `--refresh`.
  In `--json`, each pool has a `pace` and a zero-based `binding` index into its `rows`, or `null` if usage is unknown.
  Claude and Codex default-pool rows include `freeResets` (`available` and `nextExpiresAt`) when the provider reports unused limit resets.
  Each row reports `used` and `elapsed` as fractions from 0 to 1 when known, while the pool-level `left` remains a percentage.
  Claude and Codex manage their own login renewal.
  The active-account flag and Codex email used for Amp routing are derived at read time and kept out of the snapshot.
  See [OpenCode Go usage](../pi/README.md#opencode-go-usage) to enable its 5-hour, weekly, and monthly quotas.
- `ai-sessions` - search every agent CLI's local sessions and print the command that resumes each one ([details](#ai-sessions---search-every-clis-sessions)).
- `ai-account` - save and switch Claude Code and native Codex CLI logins without changing their shared settings or session history.
- `ai-launch` - run Claude Code and Codex workers with separate Personal or Work logins (and Alt or SPRDH for Claude), or use the usual Claude login.
- `ai-commit` (`commit` alias, lazygit Ctrl+A) - commit staged changes in the current repository and any child repositories with Conventional Commit messages written by Claude Code on a small model (`AI_COMMIT_MODEL`, default `haiku`); it never stages or pushes, and it does not call the model when nothing is staged.
- `codex-status` - focused status for the active native Codex account, with JSON and watch modes.
- `codex-resets` - show earned rate-limit reset credits, which are separate from normal quota usage.
- `amp-global-sync` - sync the orb-safe skill/plugin subset into local Amp Personal repository checkouts without committing or pushing.
- `agents-sync` - regenerate the Claude Code and Codex agent files in `agents/` from `agents/roles/` and `agents/models.json` (needs bun, writes files), link the shared skills into `~/.agents/skills` while removing stale links there and legacy ones in `~/.codex/skills`, and seed the Antigravity settings; run it from inside the repo after editing those sources, or with `--check` to only report stale or missing generated files.
- `verify-agent-workflow` - repo-wide self-check (needs bun) for agent and skill changes: skill frontmatter, JSON configs, `agents-sync --check`, bash script syntax plus shellcheck when installed, the workflow test suites, and the Amp guardrails plugin smoke test when Amp is installed; run it before pushing such changes.
- `check-app-updates` / `update-apps` - version check + interactive updater for apps installed
  outside pacman (see below).
- `anime-matrix-enable-ac-lid-display` - keep the Anime Matrix display lit while the laptop is plugged in with its lid closed, by installing a systemd-logind drop-in with pkexec (needs root) whose `HandleLidSwitchExternalPower=ignore` stops the laptop suspending on lid close while on AC, and by configuring `asusctl anime` to turn the display off on battery; the lid policy takes effect after the next reboot.
- `dropterm` - toggle the floating drop-down kitty terminal on niri (bound to Super + Grave); hiding it only closes the window, so the `herdr` session inside keeps its agent running for the next toggle.
- `pi-dns` (`dns-on`, `dns-off`, `dns-status` aliases) - switch this PC between Pi-hole DNS through Tailscale and the network's own DNS for when the Pi is down; Tailscale stays connected either way.
  `pi-dns-watch.timer` checks the Pi every minute and sends a desktop notification when its DNS goes down (after two failed checks) or comes back.
  Once per machine: `sudo tailscale set --operator=$USER`, then `systemctl --user enable --now pi-dns-watch.timer`.
- `noctalia-media` - run a media-key action (`next`, `previous`, `toggle`) through `noctalia msg media`, or straight over D-Bus to the playing MPRIS player when Noctalia privacy mode is hiding track metadata (needs python-dbus).

## Re-enable Kimi Code

Kimi Code support is intentionally disabled because it is not currently used.
The removed implementation remains recoverable from Git history, rather than being maintained as inactive executable code.

If Kimi is used again, restore and update its integration in these places:

- `scripts/.local/bin/ai-usage` - credentials, token refresh, usage request, and `Promise.all` entry.
- `zsh/.config/zsh/.exports`.

Use `git log -p -G 'kimi' -- <path>` to find the removed implementation for a particular file.
Confirm the current Kimi CLI and API contracts before restoring it, then update the workflow documentation and tests.
At minimum, verify `ai-usage --json` and `bun test tests/agent-workflow.test.ts tests/ai-account.test.ts`.

## ai-sessions - search every CLI's sessions

Answers "which session did I discuss X in?" across Claude Code, Codex, Pi, agy and Amp.

```sh
ai-sessions search "stall numbers"               # newest first, with the resume command
ai-sessions search 'push.?guard' --regex --tool codex --account work --since 14
ai-sessions search invoice --json --limit 5      # for other tools
ai-sessions open claude <session-id>             # print the resume command and folder
ai-sessions open claude <session-id> --hc        # and start it in a new hc terminal there
```

Only the text of user and assistant messages is searched, not tool output or thinking.
Matching ignores case.
Sessions stay where each CLI keeps them and are only read; credential files are never read.
A `--regex` search is stopped after 10 seconds (`AI_SESSIONS_REGEX_TIMEOUT_MS`).
`--json` prints `{"results": [...], "stats": {"skipped": [...]}}`.
A regex search that times out, or in which the engine gives up on a text, exits with status 1 and an `error` field: it is never reported as a plain no-match.
`lastActivity` is `null` when a transcript has no usable time; such sessions sort last and `--since` leaves them out.

The resume command keeps the login that used the session, through `ai-launch`, which clears inherited tokens.
Codex has no `default` login in `ai-launch`, so those commands use `env -u ...` to clear the same variables.
A session that is only in a login folder also resumes through `ai-launch`, which will first ask you to move that folder's history aside so it can be shared.
The same session id under two logins is listed once per login; `ai-sessions open ... --account <name>` picks one.

A private index under `${XDG_CACHE_HOME:-~/.cache}/ai-sessions/` holds a copy of that text.
It is updated from file modification times on every run, so the first run takes a while and later ones do not.
Delete the folder to rebuild it.
The index is refused if it, or one of its journal files, is a link, belongs to someone else or is not mode 0600.
A database there that this tool did not make is moved aside, not changed.

Limits:

- Transcripts over 256 MiB (on disk or decompressed), links inside a history and hard-linked files are not read.
  `--json` lists the oversized ones.
- Amp: only threads saved under `~/.local/share/amp/threads` are searched.
  Newer threads live on Amp's server; use `amp threads search` for those.
- agy: only conversations that have a transcript under `~/.gemini/antigravity-cli/brain` are searched.
- Account: Personal and Work share one history, so the account comes from the per-session files each login folder keeps.
  A session is listed as `default` when there are none, including old sessions whose files were cleaned up before the first index.
- Codex sessions moved to `~/.codex/archived_sessions` are not searched.

## ai-account - Claude and Codex login profiles

Import the account that is currently logged in, then log in to a second account:

```bash
ai-account save claude personal
ai-account login claude work

ai-account save codex personal
ai-account login codex work
```

Switch by name, or omit the name to choose with `fzf`:

```bash
claude-account personal
claude-account                 # interactive picker
codex-account work
ai-account list
```

`aiu` shows every saved Claude and native Codex profile by name.
Claude's custom status line also shows the active profile as `acct:<name>`.
When a session ID is available, it updates `~/.cache/claude-statusline/<session_id>.json` in the background after printing.
The cache contains the model, account, context percentage, five-hour and seven-day usage percentages, and an epoch millisecond timestamp.
Each snapshot is replaced atomically with mode `0600` in a `0700` directory.
Snapshots of sessions idle for over a day are removed on the next update.
Codex does not support a custom status-line account field, so use `ai-account current codex`; `codex-status` also labels its active-account output.

The profile files live under `~/.local/share/ai-accounts/` with mode `0600`.
Only `~/.claude/.credentials.json` or `~/.codex/auth.json` is swapped, so the normal settings and sessions remain shared.
The active credential is saved before every switch to retain refreshed tokens.
Switch only after existing sessions for that provider have exited, then start a new session.

## ai-launch - per-account worker sessions

For an isolated Personal or Work login, or Alt or SPRDH for Claude only, use the native CLI once so `~/.claude/projects` or `~/.codex/sessions` exists.
Then run `ai-launch claude <personal|work|alt|sprdh> [args...]` or `ai-launch codex <personal|work> [args...]`.
On first use, the launcher creates a private directory under `~/.local/share/ai-launch/` and prints the official login command.
Sign in to the selected account with that command, then rerun the launcher.
The launcher checks sign-in through the native CLI before opening a worker.

```sh
ai-launch claude default --model opus
ai-launch claude work --model sonnet
ai-launch codex work --no-daemon
```

`ai-launch claude default` starts Claude with its usual login and settings.
With `AI_LAUNCH_WORKER=1`, Claude requires completed first-run setup and adds the main Git checkout's `.agents/briefs` directory when present.
To finish setup, run `ai-launch claude <default|personal|work|alt|sprdh>` in a normal terminal with the worker flag unset.
Use `codex` directly for its usual login.

Both tools share their project instructions, skills, hooks, and account-neutral settings.
Claude also links agents, commands, and project transcripts.
Codex links the canonical `sessions` directory and uses `CODEX_SQLITE_HOME` for the canonical SQLite databases.
If an MCP server in the shared Codex config sets `CODEX_HOME`, the launcher overrides that value for the selected account at startup.
It replaces the default home in trusted-code roots with the selected account home and keeps the code directories needed by configured bundled services.
It reports other account-bound settings by key so the shared config can be reviewed.
The launcher checks these links before starting the CLI.
Keep the account folders at their original paths because the Codex index can store absolute paths through the account folder.

After the worker exits, use `claude --resume <id>` or `codex resume <id>` with the default home to reopen its session.
Use the session ID when the default picker omits a Work session.

## amp-global-sync - prepare Amp Personal Skills and Plugins

Keep the shared dotfiles skill directory as the canonical source while making portable behavior available in Amp orbs:

```bash
make amp-global-sync
```

The command clones or updates the Amp Personal Skills and Plugins repositories under `~/.cache/amp/repositories/`, validates the source configuration, and copies the managed subset.
It excludes `.system`, copies only `proposal-writing/SKILL.md` because global Amp Skills do not serve its binary DOCX assets, and installs only the custom `workflow-guardrails.ts` plugin.
It refuses to overwrite dirty checkouts or unmanaged entries with the same name, then prints the pending Git status and diff summary.
It never commits or pushes.

## check-app-updates / update-apps - non-pacman app version tracking + updates

Some desktop apps here were installed by hand instead of through pacman/AUR - AppImages dropped
under `/opt`, or a `.deb` extracted directly onto the filesystem because its packaging tool choked
(`debtap`/`namcap` crashing on modern Electron binaries, notably). `pacman -Syu` has no idea these
exist (or, for `command-code`, actively points at the wrong thing - see below). Two scripts share
per-app logic from `scripts/.local/share/manual-apps.sh`:

- **`check-app-updates`** - read-only. Compares each installed version against its real upstream
  source and reports what's stale.
- **`update-apps`** - actually updates them, the same way they were installed originally (AppImage
  replaced in place, `.deb` extracted by hand and merged onto `/` - never via `debtap`/pacman/paru).
  It also runs the own updater of every self-updating CLI and toolchain outside pacman (see below),
  so `paru -Syu` plus `update-apps --all` covers the whole system.

```bash
check-app-updates              # check all known apps
check-app-updates t3code       # check just one: t3code | chatgpt | command-code | herdr-app | claude-desktop | prime-wine | bw | <craft app>

update-apps                    # interactive fzf picker (Tab = multi-select, Enter = update)
update-apps t3code claude      # update specific apps/tools directly, no picker
update-apps --all              # update every outdated app and tool
```

`update-apps` prompts for sudo per app as needed (installs live under `/opt` and `/usr`). Requires
`fzf`, `curl`, `python3`, and `ar`/`tar` (binutils).

Currently covers:

- `t3code` - installed version from the `X-AppImage-Version` field in
  `~/.local/share/applications/t3code.desktop` (which `update-apps` rewrites after updating); latest
  + AppImage asset from the `pingdotgg/t3code` GitHub releases API.
- `chatgpt` - installed version from `~/.local/share/chatgpt-installed-version` (a marker file,
  written by `update-apps` and updated on every reinstall, since the app's own
  `/usr/lib/chatgpt/version` uses an internal build number, not the package version); latest from
  OpenAI's own apt repo index at `persistent.oaistatic.com`.
- `command-code` (the desktop GUI app, `@commandcode/desktop` from `commandcode.ai`/
  `CommandCodeAI/desktop`) - installed version from its `resources/app/package.json`; latest + `.deb`
  asset from the `CommandCodeAI/desktop` GitHub releases API. **Important:** this app happens to be
  installed as a pacman package literally named `command-code` (from a manual `debtap` build), but
  AUR also has an unrelated npm-CLI tool under that exact same name from a different author. Pacman
  matches by name only - running `paru -S command-code` would delete this GUI app's files and
  replace them with the unrelated CLI tool. `update-apps command-code` extracts the real `.deb` by
  hand instead, same as `chatgpt`; this leaves pacman's local db reporting the old version, which is
  cosmetic only (pacman just doesn't know about the manual reinstall - nothing depends on this
  package, so it's harmless).
- `herdr-app` - native Herdr GUI, installed per-user at `~/.local/share/herdr-app` by its official
  checksum-verifying installer. `update-apps herdr-app` reruns that installer. It is separate from
  the Herdr TUI and does not replace its server or sessions.
- `prime-wine` - Prime Video in HD through Brave under Wine (`NelloKudo/prime-wine`).
  Installed per-user as `~/Applications/PrimeWine.AppImage` (no sudo).
  The release ships no checksum file, so the download is verified against the sha256 digest GitHub records for the asset, then swapped in with an atomic rename.
  The bundled `prime-wine.desktop` and icon are installed with `Exec` pointed at the AppImage, an added `X-AppImage-Version` (the installed version is read from it), and a "Manage" action that runs `--manage`.
  First launch installs Wine, Brave and the prefix; Brave can't update itself under Wine, so use the app's own `--manage` > `update brave` now and then.
  Install it with `update-apps prime-wine`.
- `mattermost-desktop` - installs the upstream Mattermost Desktop AppImage per user without sudo.
  The updater verifies the GitHub release digest and adds a user launcher that takes precedence over the Arch package's launcher.
  Run `update-apps mattermost-desktop` for the first install and `check-app-updates mattermost-desktop` to check for a newer upstream release.
- `bw` - the Bitwarden CLI, as the official standalone binary at `~/.local/bin/bw` (no sudo, no Node dependency).
  Not the pacman `bitwarden-cli` package, which pins `nodejs-lts-*` and would replace the system `nodejs`.
  Latest is the newest `cli-v*` release in `bitwarden/clients` (that repo also ships the desktop and web apps, so its "latest" release isn't necessarily the CLI); the `bw-bit-linux-<ver>.zip` asset is the build Bitwarden's own download link serves.
  The zip is verified against the sha256 digest GitHub records for it, and the binary is swapped in with an atomic rename.
  Install it with `update-apps bw`.
- Craft apps (`photocraft`, `pdfcraft`, `wordcraft`, `deckcraft`, `gridcraft` - storytold's Craft App
  Suite) - one generic handler, since every app publishes the same release layout on GitHub
  (`storytold/<app>`: `<app>-<ver>-linux-x86_64.AppImage` + `SHA256SUMS.txt`). Installed per-user
  as `~/Applications/<app>.AppImage` (no sudo); the AppImage is verified against `SHA256SUMS.txt`
  and swapped in with an atomic rename, and its bundled `ai.storyteller.<app>.desktop` and icon are
  installed with `Exec` pointed at it. The installed version is that `.desktop`'s
  `X-AppImage-Version`. To add or drop an app, edit `CRAFT_LABEL`/`CRAFT_APPS` in
  `manual-apps.sh`; install a new one with `update-apps <app>` (`--all` only updates installed apps).
- Omarchy recipes (`hype`, `disktree-bin`) - apps whose authentic packaging is Omarchy's own
  recipe in `omacom/omarchy-pkgs`, written by the apps' authors.
  The Omarchy repo itself is not added to pacman.
  `update-apps <app>` fetches the recipe, builds it with `makepkg` (which checks the upstream
  source against the recipe's sha256), and installs the result with `pacman -U`.
  Installed version from `pacman -Q`; latest from the recipe's `pkgver`/`pkgrel`.
  Both must be listed in `IgnorePkg` in `/etc/pacman.conf`: the AUR's `hype` is an unrelated
  Twitch app with a higher version, and `paru -Syu` would otherwise replace these from the AUR.
  To add one, edit `OPR_LABEL`/`OPR_APPS` in `manual-apps.sh` and add it to `IgnorePkg`.

Self-updating tools - both scripts report their status, and `update-apps` runs each one's own
updater (`--all` runs the outdated ones, plus `agy`, whose status can't be checked; its updater is
a no-op when current):

| Key | Runs | Latest version from |
| --- | --- | --- |
| `claude` | `claude update` | npm `@anthropic-ai/claude-code` |
| `codex` | `codex update` | npm `@openai/codex` |
| `amp` | `amp update` | npm `@sourcegraph/amp` |
| `agy` | `agy update` | none - the updater endpoint isn't public, so it's reported as unknown |
| `herdr` | `herdr update` | `https://herdr.dev/latest.json` |
| `mise` | `mise upgrade` (runtimes + npm tools like `firebase-tools` in `~/.config/mise/config.toml`) | `mise outdated` |
| `rustup` | `rustup update` | `rustup check` |
| `uv` | `uv self update && uv tool upgrade --all` | `uv self update --dry-run` + `uv tool list --outdated` |

GitHub API lookups (release-based apps, `uv self update`) use the `gh` CLI's token when you're
logged in, since unauthenticated requests are limited to 60 an hour.

Bun's global install dir resolves to `~` here (`~/package.json`), which also holds the Playwright
the browser skill imports from `~/node_modules` - don't delete it as clutter.

It's read-only - it reports, it doesn't reinstall. When it flags something outdated, redo whatever
manual install step was used originally (re-download the `.deb`/AppImage, repeat the extraction).
**If you reinstall `chatgpt`, update the marker file** (`echo <new-version> >
~/.local/share/chatgpt-installed-version`) or every future check will report a false positive.

Exits `0` if everything's current, `1` if anything is outdated or unreachable.
