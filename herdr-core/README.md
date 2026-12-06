# Herdr Core worker templates

After installing the `herdr-core` package, run `hc templates` to list its worker roles.

| Template | Role |
| --- | --- |
| `implementer` | Implement and verify a scoped change with Codex GPT-6.2 Sol |
| `implementer-claude` | Implement and verify a scoped change with Claude Sonnet on the Work login |
| `reviewer` | Review a Codex-written branch read-only with Claude Opus |
| `reviewer-codex` | Review a Claude-written branch read-only with Codex GPT-6.2 Sol |
| `simplifier` | Simplify a branch while preserving behavior |

Give the worker a branch, an existing worktree, an absolute brief path, and a coordinator terminal ID.

```sh
hc run --bg --cwd /path/to/worktree implementer 'Read /path/to/brief.md on branch feat/example. Report to t1wt.'
```

The Claude implementer template uses the separate Work login through `ai-launch claude work`.
Both Claude templates use Git's common directory to locate the main checkout and add its `.agents/briefs` directory to the session when present.

## Worker exits with status 127

On Linux, the `herdr-core` Stow package installs `~/.config/environment.d/50-herdr-core-path.conf` to put `~/.local/bin` and the mise shims on the user manager's PATH.
Run these commands from a normal terminal outside Herdr after updating the checkout.

```sh
make stow PKG="scripts herdr-core"
systemctl --user daemon-reload
systemctl --user show-environment | sed -n '/^PATH=/p'
systemd-run --user --wait --collect --pipe "$HOME/.local/bin/hc" server restart --fresh
```

`systemctl --user daemon-reload` reruns the user environment generators, so the updated PATH is available to subsequently started services in the current login session.
See [systemd.environment-generator(7)](https://www.freedesktop.org/software/systemd/man/latest/systemd.environment-generator.html).
The running Herdr Core server keeps its previous PATH until you restart it with `--fresh`.
The last command restarts it with the reloaded user manager's environment for new workers.

## Claude stalls on first-run or trust

Run `ai-launch claude work` in a normal terminal and complete first-run setup yourself.
For another account, use its name in place of `work`.
If the launcher prints a sign-in command, follow it and rerun the launcher to finish setup.
Review workspace trust prompts yourself before approving them, then launch the worker again.
See the [ai-launch setup](../scripts/README.md#ai-launch---per-account-worker-sessions).
