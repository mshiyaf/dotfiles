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

## Launch a worker

The `implementer-pi` template launches Pi interactively with Kimi K3.1 Pro and high thinking.

```sh
hc run --bg --cwd /path/to/worktree implementer-pi 'Read /path/to/brief.md on branch feat/example. Report to t1wt.'
```

Run `pi --list-models opencode-go` after login to see the model IDs available on your setup.
Check which thinking levels the selected model supports before choosing a level.
For another model, use the [direct Herdr launch](../herdr-core/README.md#start-pi-on-another-opencode-go-model).
