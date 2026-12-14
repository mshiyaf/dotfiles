# Herdr GUI (herdr-app)

Personal config for the native Herdr GUI.
The app itself is installed and updated by `update-apps herdr-app`, and the TUI config lives in the separate `herdr` package.

Only files that belong to you are tracked:

- `keys.json` - key bindings.
- `settings.json` - zoom, sounds, contrast, and the theme name.
- `themes/noctalia-tui.json` - the TUI's colors from `herdr/.config/herdr/config.toml`, on kitty's Noctalia background and ANSI palette.
  It is a snapshot, so it does not follow later Noctalia theme changes.
- `mods/sessionizer/` - opens `zsh/.config/zsh/herdr-sessionizer.sh` in a modal dialog on `Ctrl+B f`, the GUI's version of the TUI's `prefix+f`.
- `mods/git-graph/` - opens a read-only `glola`-style history graph for the focused terminal's repository on `Ctrl+Shift+G` or `Ctrl+B g`.
  It shows 300 commits at a time across all branches and remotes by default, with controls to show only the current branch, toggle remotes, reload, and load more.
  Click a commit or use `j`/`k` or the arrow keys for its message and changed files, then click a file for its diff.
  Click the selected commit again to hide its details; `Esc` steps back from a diff, commit details, then the graph.
  It runs read-only `git log` when opened or reloaded and watches the repository's common Git directory for `HEAD`, `packed-refs`, and ref changes, with no timer.
  Selecting a commit reads its body and numstat with `git show`, and selecting a file reads its diff with `git show`.
- `mods/last-pane/` - on `Ctrl+B ;`, remembers the current pane in `last-pane.pane` and focuses the pane where the binding was last used, if it still exists.
  It reads the focused pane, pane list, and shared value only when opened, with no polling.
  The first press in a new pair of panes only remembers where you are because moves made between presses are not tracked.
- `mods/float-space/` - toggles a floating scratch window on `Ctrl+Shift+Space`, with up to 12 independent background terminals and notes shared across spaces.
  Hiding the window keeps its shells running, while ending a tab kills that terminal.
  It reads the terminal list with `hc ls --json` when opening the window and when the window closes to drop ended tabs, with no periodic polling.
  It stores its state under `float-space.v1` and saves notes 400 ms after the latest edit.
- `mods/agent-resume/` - restores hook-recorded agent sessions after a reboot or core restart on `Ctrl+Shift+R`.
- `mods/space-board/` - shows worker briefs and states, the merge queue, machine capacity, and quotas on `Ctrl+Shift+A` or `Ctrl+B a`.
- `mods/worker-strip/` - shows worker tabs and the selected worker's terminal preview on `Ctrl+Shift+U` or `Ctrl+B u`.
- `mods/prefix/` - lists the terminal's `Ctrl+B` two-step bindings on `Ctrl+B ?` or `Ctrl+B Shift+/`, and any key closes the popup.
  It reads the `terminal` section of the app's `keys.json` once each time it opens and filters entries beginning with `ctrl-b `, with no background reads.
- `layouts/workspace.json` - a clone of the shipped `main` layout (0.1.19, the "sheet" look) with `worktree-support` as spaces, `workspace-tabs` as tabs, `pane-header` on panes, hidden `worker-strip` and `space-board` blocks, and a `window_buttons` option.
  Switch with `ctrl-shift-l`.
  The chosen layout is saved in the untracked `shared.json`, so a new machine starts on `main`: run `herdr-app do layout.switch --name workspace` there once.
  Clones never update, so after a Herdr release that changes `main`, rebuild it from the new `layouts/main.json` and reapply the Workspace layout changes, including the pane header override.
- `mods/workspace-tabs/` - a copy of the shipped `sheet-tabs` mod with keyboard tab reordering on `Alt+Shift+[` / `]` and the `Alt+{` / `}` key variants, plus the `window_buttons` option check.
  Mods cannot import across folders, so its blocks marked "Local" must be re-applied when taking a newer `sheet-tabs`.
- `mods/pane-header/` - a copy of the shipped `sheet-pane` mod with Claude model, account, quota and context details.
  Reapply its blocks marked "Local" when taking a newer `sheet-pane`.
  While the window is visible, the header checks a Claude terminal's `agent-resume` label via `hc get` when its address changes and at most once every 60 seconds afterward.
  It reads `~/.cache/claude-statusline/<session_id>.json` on the terminal's host for remote spaces at most once every 5 seconds and displays snapshots younger than 10 minutes.

Everything else in `~/.config/herdr-app` is written by the app, so it stays out of this package.
That includes shipped mods and layouts, which the app restores on start if edited.
To customize one, clone it with `herdr-app do layout.clone` or `herdr-app do mod.clone`, then move the clone in here and restow.

## Keys added by the mods

These mods have no install step.
Most are this repo's own code, written from the behaviour in public Herdr recipes, and [Vendored mods](#vendored-mods) lists the ones copied from other repos.

| Keys | Mod | What it does |
|---|---|---|
| `Ctrl+B`, then a key | `keys.json` | The TUI's prefix keys as two-step bindings with no popup, while `Ctrl+B Ctrl+B` sends a literal `Ctrl+B`. |
| `Ctrl+B ?` (or `Ctrl+B Shift+/`) | `prefix` | Lists the terminal prefix bindings from `keys.json`, and any key closes the popup. |
| `Ctrl+B f` | `sessionizer` | Opens the sessionizer script in a modal dialog. |
| `Ctrl+B ;` | `last-pane` | Focuses the pane where this binding was last used, with the first press in a new pair only recording the current pane. |
| `Alt+Shift+[` / `]` (or `Alt+{` / `}`) | `workspace-tabs` | Moves the current tab left or right. |
| `Ctrl+Shift+G` (or `Ctrl+B g`) | `git-graph` | A live, read-only `glola` where clicking a row or pressing `j`/`k` or the arrow keys shows details, and `Esc` steps back. |
| `Ctrl+Shift+Space` | `float-space` | A floating window with its own terminals and shared notes. |
| `Ctrl+Shift+R` | `agent-resume` | Brings back agents that a reboot or core restart took from their terminals. |
| `Ctrl+Shift+D` (or `Ctrl+B o`) | `agent-deck-overview` | A full-window board of agents by state, plus every terminal with the last two lines for non-agents or the last report for agents. |
| `Ctrl+Shift+A` (or `Ctrl+B a`) | `space-board` | Toggles the 340 px board column beside the terminals in the Workspace layout; focus the Board header or use pane navigation, then press `j`/`k` or the arrow keys to move, `Enter` to open the worker's terminal, and `Esc` to hide the board. |
| `Ctrl+Shift+U` (or `Ctrl+B u`) | `worker-strip` | Toggles the worker tabs and terminal preview beneath the terminal area in the Workspace layout. |

- `Ctrl+B` waits for a second key, so press it twice for tmux or Claude Code's "run in background".
- `Ctrl+B ;` (`last-pane` mod) jumps between the panes you press it in, since Herdr has no last-pane command.
  The first press in a new pair of panes only remembers where you are.
- `float-space` starts one shell on first open and keeps keyboard focus in its header: `c` new terminal, `n`/`p` switch, `x` end, `z` size, `m` type in notes, `Esc` hide.
  Click a terminal to type in it, because commands can't focus a terminal in an overlay.
- Click the worker strip or use pane navigation to focus it, then use `Tab` or `Shift+Tab` to cycle, `Enter` to show the worker, and `Esc` to hide the strip.
  Enter focuses an existing pane or opens a peek over the tab.
  Closing the peek leaves the worker running.
  Every 3 seconds while the strip and window are shown, it runs `hc ls --json` and `hc get` for worker tabs, uses 10-second cached Git repository and worktree lookups for unlabelled workers, and runs `hc read <terminal> --lines 12` for the selected worker's preview, which shows up to six lines with text and stops before an input box or a Claude permission prompt (a Codex approval stays in view, footer included).
- `agent-resume` learns sessions from hooks.
  Claude's hook is in `agents/.claude/settings.json`.
  Codex and Antigravity keep theirs in machine-local files, so add them with `python3 ~/.config/herdr-app/mods/agent-resume/agent_resume.py install-hooks`.
  It resumes without the original launch flags, so a permission bypass is never turned back on.
- `space-board` starts hidden in the Workspace layout and takes the repo from the focused terminal's folder (`git rev-parse --git-common-dir`).
  The board shows full checklists for briefs assigned to live workers in the active space, along with worker states and counts of working and blocked workers for the active space and across spaces.
  Both worker views use the space label when present and check the launch and foreground folders for unlabelled workers.
  It polls `hc ls --json`, `hc get`, memory, and load every 3 seconds and uses Herdr Core's status message on blocked or error rows.
  It watches the repo's `.agents/briefs` folder to refresh active brief checklists, and polls worktrees, the brief catalog, merges, and review reports every 10 seconds.
  The merge queue shows today's brief-linked merges on main from named Git merges, the reflog, and brief merge records, along with eligible worktrees and their review or worker state.
  A named merge with no matching brief is omitted.
  Archiving a brief hides its worktree even if it is unmerged.
  It shows up to five merged rows, newest first, with a count for any additional merges and a row for every eligible unmerged worktree.
  It matches archived brief filenames under `.agents/briefs/done/` to today's named Git merges.
  The Machine section queues unstaffed, unfinished briefs changed within seven days and shows how many more workers may start or which limit prevents a launch.
  That is at most 3 workers per space and 6 overall, 1.5 GB each while keeping 3 GB available, and one-minute load below the CPU count.
  The board reads the shared `ai-usage --json` snapshot every five minutes, shows Antigravity as `agy`, and omits Amp account details.
  Each bar shows usage for the window with the least quota left.
  The thin mark shows how much of that window has elapsed.
  Grey means on pace, amber means ahead of pace, red means hot or empty, and dim means pace is unknown.
  The dim line shows other windows and the age of cached quota after a fetch error, and the tooltip lists reset times.
  The board pauses polling and cancels its brief watcher while its column or the app window is hidden.
- In a space on another machine, `space-board` and `worker-strip` read that machine: its workers, briefs, merge queue, memory, load and quotas.
  Remote folders can't be watched, so remote briefs refresh on the 10-second timer.
  In a local space, terminals on connected machines are left out of the list and the worker limits.
- `worker-strip` uses one line when the space has no workers and expands to show tabs and a preview when workers appear.
  The toggle and Escape control whether the strip is visible.

## Vendored mods

These were read in full, then copied at a pinned commit with their licenses.
They do not update on their own, so take a new version by copying it over and reading the diff.

| Mod | Source | Commit | License | Local changes |
|---|---|---|---|---|
| `agent-deck-overview` | [zztalker/herdr-agent-deck](https://github.com/zztalker/herdr-agent-deck) | `eb7b7d4` | Apache-2.0 | Redesigned layout and cards, keyboard navigation |
| `worktree-support` | [natelandau/herdr-worktree-support](https://github.com/natelandau/herdr-worktree-support) | `711e079` | MIT | Refreshes worktrees on space changes and while the window is active |
| `worktree-actions` | [natelandau/herdr-worktree-support](https://github.com/natelandau/herdr-worktree-support) | `711e079` | MIT | "Reveal in Finder" is now "Open folder", using `xdg-open` |

- `agent-deck-overview` remembers the last tab, defaulting to Agents with the most urgent agent selected: arrows or `hjkl` move, `Enter` goes to it, `T` switches tab and `Esc` closes.
- `agent-deck-overview` refreshes `hc machine ls --json` every 30 seconds and, on its Terminals tab, runs `hc read` on non-agent terminals every 8 seconds.
- `worktree-support` runs read-only `git`, watches local `.git` folders, and polls `hc machine ls --json` every 15 seconds.
  It probes for VS Code and Cursor at startup and runs `gh pr list` at most once a minute per GitHub repo.
  It refreshes worktree lists when the window activates, when the active space changes, when a terminal or command ends, on `.git/worktrees` changes, and every three seconds while the window is active.
- `worktree-actions` opens VS Code or Cursor and uses `xdg-open` for local folders alongside space, tab, and pull request actions.
  Only the nested worktree row menu offers a repo's custom `git config herdr.worktreeRemove` command: "Remove worktree…" confirms and runs it via `sh -c` in a new tab.
  A linked worktree opened as a top-level space gets Herdr's built-in "Remove worktree" dialog.

## Verify board and strip changes

Run these from the checkout with your changes.

```bash
bun test
git diff --check
herdr-app check "$PWD/herdr-app/.config/herdr-app/mods/space-board"
herdr-app check "$PWD/herdr-app/.config/herdr-app/mods/worker-strip"
```

Once the live window has reloaded the changed mods from the stowed checkout, open the board and strip.
Check that the merge queue shows the task name, check mark, and short SHA for a brief archived that day.
The Workers header should show working and blocked counts against 3 per space and 6 overall.
Check the strip in spaces with and without workers, and confirm the shortcut still hides it.
Capture the live frame with `herdr-app shot /tmp/herdr-workspace.png`.

## Stow notes

The app writes through these symlinks, so changing zoom in the GUI shows up as a change in this repo.
To keep a different zoom on one machine, run `git update-index --skip-worktree herdr-app/.config/herdr-app/settings.json` there.
Restart the window after editing stowed key bindings or settings, since the app may miss edits to those files.
Editing or touching a mod source file in the repo does not reload the stowed mod.
To reload it, recreate the file's symlink in `~/.config/herdr-app/mods/<mod>/`.
For example, after editing the space board's entry point, run the following.

```bash
link="$HOME/.config/herdr-app/mods/space-board/main.js"
target=$(readlink "$link") &&
  ln -sfn "$target" "$link.new" && mv -T "$link.new" "$link"
```

If the live file is a real file, such as after the first launch on a new machine, `make stow` reports a conflict.
Move it aside and stow again:

```bash
rm ~/.config/herdr-app/keys.json ~/.config/herdr-app/settings.json
make restow PKG=herdr-app
```

The `ctrl-alt-shift-escape` escape hatch also sets `keys.json` aside, so the same steps apply after using it.
