# Herdr Core worker templates

After installing the `herdr-core` package, run `hc templates` to list its worker roles.

| Template | Role |
| --- | --- |
| `implementer` | Implement and verify a scoped change with Codex GPT-6.2 Sol |
| `implementer-claude` | Implement and verify a scoped change with Claude Sonnet on the Work login |
| `implementer-cmd` | Handle bounded tests, docs, lint, and renames with Command Code and DeepSeek V4.1 Flash |
| `implementer-pi` | Handle bounded work with Pi and OpenCode Go, defaulting to Kimi K3.1 Pro |
| `reviewer` | Review a Codex-written branch read-only with Claude Opus |
| `reviewer-codex` | Review a Claude-written branch read-only with Codex GPT-6.2 Sol |
| `simplifier` | Simplify a branch while preserving behavior |

Give the worker a branch, an existing worktree, an absolute brief path, and a coordinator terminal ID.

```sh
hc run --bg --cwd /path/to/worktree implementer 'Read /path/to/brief.md on branch feat/example. Report to t1wt.'
```

The Claude implementer template uses the separate Work login through `ai-launch claude work`.
The reviewer uses the normal Claude login through `ai-launch claude default`.
Both Claude templates use Git's common directory to locate the main checkout and add its `.agents/briefs` directory to the session when present.
Stow the `commandcode` package to install the Command Code mod that reports worker status to `hc`.
Stow the `pi` package and complete the [OpenCode Go setup](../pi/README.md) before launching a Pi worker.

## Start Pi on another OpenCode Go model

The `implementer-pi` template fixes the model at `kimi-k3.1-pro`.
When the Go meter is tight, use GLM-5.3 instead: it counts far less against the shared 5-hour meter.
To select another model, launch Pi directly with the same worker environment.
Check which thinking levels the selected model supports before choosing a level.

```sh
hc run --bg --name pi-go --cwd /path/to/worktree -- env \
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=url.workers-never-push:///.pushInsteadOf GIT_CONFIG_VALUE_0= \
  AGENT_WORKER=1 pi --provider opencode-go --model glm-5.3 --thinking high
```

When `hc get pi-go` reports `idle`, send the brief and coordinator address.

```sh
hc send pi-go 'Read /path/to/brief.md on branch feat/example. Work within the brief. Never push, merge, or start other agents. Report to t1wt.'
```

## Worker exits with status 127

The `zshenv` Stow package puts `~/.local/bin` and the mise shims first on the login shell's PATH.
Niri imports the login shell's environment into the systemd user manager, and Herdr Core captures the non-interactive login shell's PATH for workers.
After updating the checkout, run `make stow PKG="zshenv zsh scripts herdr-core"` and log out and back in to refresh the desktop session.
To refresh a running Herdr Core directly, open a new normal terminal outside Herdr and run `hc server restart --fresh`.
Check that a Herdr terminal can find both launchers.

```sh
hc run /bin/sh -c 'command -v ai-launch && command -v bun'
```

## Claude stalls on first-run or trust

Run `ai-launch claude work` in a normal terminal and complete first-run setup yourself.
For another account, use its name in place of `work`.
If the launcher prints a sign-in command, follow it and rerun the launcher to finish setup.
Review workspace trust prompts yourself before approving them, then launch the worker again.
See the [ai-launch setup](../scripts/README.md#ai-launch---per-account-worker-sessions).
