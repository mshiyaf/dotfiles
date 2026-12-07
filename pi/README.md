# Pi workers

The `pi` Stow package installs the worker push guard under `~/.pi/agent/extensions/`.
The guard checks Pi's Bash and PowerShell tool calls using `~/.claude/hooks/push-guard.sh deny` from the `agents` package.
It activates when Herdr sets `HC_TERMINAL_ID` or when `AGENT_WORKER=1`.
If the hook cannot check a command, Pi blocks the call.

## Set up OpenCode Go

Install Pi through mise and stow the worker packages.

```sh
mise use -g npm:@earendil-works/pi-coding-agent
make stow PKG="agents herdr-core pi"
```

Create an API key in your OpenCode Go workspace and paste it at the terminal prompt. [OpenCode's Pi setup](https://opencode.ai/docs/console/harnesses/pi/)

```sh
pi auth login opencode-go --api-key
```

Pi includes `opencode-go` and discovers `~/.agents/skills/` directly.
Worktrees under your home directory also inherit `~/AGENTS.md`.
Pi stores its user settings, credentials, and sessions locally in `~/.pi/agent/` by default.

### OpenCode Go usage

Create a dedicated personal API key in your OpenCode Go workspace for `ai-usage`.
Run this block and paste the key at the hidden prompt.

```sh
bash -c '
  set -e -C
  dir="${XDG_CONFIG_HOME:-$HOME/.config}/ai-usage"
  install -d -m 700 "$dir"
  umask 077
  IFS= read -rs -p "OpenCode Go API key: " key
  printf "\n"
  printf "%s\n" "$key" > "$dir/opencode-go.key"
  ls -l "$dir/opencode-go.key"
'
```

Check that the file shows `-rw-------`.
To rotate the key, remove the old file with `rm -- "${XDG_CONFIG_HOME:-$HOME/.config}/ai-usage/opencode-go.key"`, then rerun the setup block.
`ai-usage --json` and the space board show the 5-hour, weekly, and monthly quota windows once the key is saved.

## Launch a worker

The `implementer-pi` template launches Pi interactively with Kimi K3.1 Pro and high thinking.

```sh
hc run --bg --cwd /path/to/worktree implementer-pi 'Read /path/to/brief.md on branch feat/example. Report to t1wt.'
```

Run `pi --list-models opencode-go` after login to see the model IDs available on your setup.
Check which thinking levels the selected model supports before choosing a level.
For another model, use the [direct Herdr launch](../herdr-core/README.md#start-pi-on-another-opencode-go-model).

## Recover a kept worker after SIGKILL

With Herdr Core 0.1.23, `hc run --keep` reopens the terminal in a shell after `kill -9` ends Pi as its first process.
Herdr discards the saved resume command on SIGKILL, even after Pi has saved the session and registered the command.
A Linux out-of-memory (OOM) kill of Pi also delivers SIGKILL.
Run `hc --skill` and see the recovery notes for the signal behavior of your installed version.

In the recovered shell, run `pi --resume` from the worker's worktree and select its session, or open it directly with `pi --session <id>`.
If you launched Pi with `--session-dir`, pass the same directory when resuming.

### SIGTERM and SIGHUP

With a healthy holder, Herdr preserves the registered command for automatic resume when SIGTERM or SIGHUP terminates the first process.
Pi 1.8.0 handles both signals and exits with status 0, so Herdr marks the kept terminal finished.
Open a new terminal in the same worktree and resume the saved session there.
