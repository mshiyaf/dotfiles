# Herdr Core worker templates

After installing the `herdr-core` package, run `hc templates` to list its worker roles.

| Template | Role |
| --- | --- |
| `implementer` | Implement and verify a scoped change with Codex GPT-6.2 Sol |
| `implementer-claude` | Implement and verify a scoped change with Claude Sonnet on the Work login |
| `implementer-cmd` | Handle bounded tests, docs, lint, and renames with Command Code and DeepSeek V4.1 Flash |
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
