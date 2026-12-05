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

The Claude template uses the separate Work login through `ai-launch claude work`.
Run that command once and follow the printed login command if Work is still signed out.
See the [ai-launch setup](../scripts/README.md#ai-launch---per-account-worker-sessions).
