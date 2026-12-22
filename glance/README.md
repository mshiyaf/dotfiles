# Glance

Your day under the bar: today's Google Calendar events, Todoist tasks and Gmail inbox in one panel, plus a week view you can edit.
Modelled on [mingolladaniele/glance](https://github.com/mingolladaniele/glance), a Windows tray app, rebuilt for niri and Noctalia.

## Pieces

| Piece | Path | Role |
|---|---|---|
| Panel | `.config/quickshell/glance/` | A separate Quickshell process: day panel, mail preview, event form, week view |
| Backend | `.local/bin/glance` | Python (stdlib only): Google sign-in, sync and every write |
| Launcher | `.local/bin/glance-ctl` | Starts the panel if needed, then calls its IPC |
| Bar button | `noctalia/.config/noctalia/local-plugins/glance/` | The Noctalia widget `mshiyaf/glance:next` |

The panel is not a Noctalia plugin because Noctalia's declarative UI has no free pointer dragging or absolute positioning, which the week view needs.
It follows Noctalia's palette by watching `~/.config/noctalia/colors.json`.

## Setup

1. In [Google Cloud](https://console.cloud.google.com/apis/credentials), create a project, enable the **Google Calendar API** and **Gmail API**, configure the OAuth consent screen with yourself as a test user, and create an OAuth client of type **Desktop app**.
2. In Todoist, copy your API token from Settings > Integrations > Developer.
3. Run `glance setup` in a terminal.
   It writes the client id and secret to `~/.config/glance/config.json` (mode 0600), stores the Todoist token in the keyring, and opens the Google sign-in.

Until then the panel shows sample data, and writes go nowhere.
While the Google app stays in testing mode, Google expires the sign-in after 7 days; the panel then offers to reconnect.

## Use

- Click the bar button for the day panel, right-click for the week view.
  From a terminal or a keybind: `glance-ctl toggle`, `glance-ctl toggleWeek`.
- **Day panel:** `←` `→` change the day, `T` today, `W` week view, `N` new event, `A` add a task (`p1`-`p4` in the title sets its priority), `Ctrl+Z` undo, `Ctrl+R` refresh, `Esc` close.
  Click a task's circle to complete it.
  Click its title for details: edit the name, description, priority and due date (Today, Tomorrow, Next week, No date, or typed like "fri 3pm" or "every mon"), or open it in Todoist.
  Double-click the title to open it in Todoist directly.
  Hover a mail to preview it, click to pin the preview, double-click to open it in Gmail.
- **Week view:** drag an event to move it, drag its top or bottom edge to resize it, drag on empty space to create one, double-click to edit or create, right-click for Edit, Duplicate, Join, Open and Delete.
  Keys: `←` `→` week, `↑` `↓` select, `Alt`+arrows nudge by 15 minutes or a day, `Enter` edit, `Delete` delete, `Ctrl+D` duplicate, `N` new, `T` this week.
  Everything snaps to 15 minutes.
- Changing a recurring event asks whether to change this event or the whole series (`Enter` or `A`).
  Events you cannot change (read-only calendars, or meetings someone else organises) open read-only.

## Data and safety

- Tokens: the Google refresh token and the Todoist token are in the Secret Service (`service=glance`), never in files.
- The access token and the last sync live in `$XDG_RUNTIME_DIR/glance` (memory only, mode 0600).
- Before the first write in each panel session the backend saves the visible week to `~/.local/state/glance/backups/`.
- Every write is appended to `~/.local/state/glance/writes.log`.
- A refused write is rolled back by a fresh sync, and the header shows Google's or Todoist's reason.
- `glance disconnect` forgets the Google sign-in.

Backend commands print one JSON object each; `glance --help` lists them.
Tests: `python3 -m unittest tests/glance_test.py`.
