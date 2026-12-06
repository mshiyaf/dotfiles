import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { blockedCommandReason } from "../amp/.config/amp/plugins/workflow-guardrails";

const repo = resolve(import.meta.dir, "..");

// Every spelling of a push that each agent's guard must catch.
export const pushCommands = [
  "git push",
  "git push origin main",
  "/usr/bin/git push origin main",
  "git -C /tmp/repo push origin feature",
  'git -C "my repo" push',
  "git -c k=v push",
  "git --git-dir=/tmp/r/.git push",
  "git --git-dir /tmp/r/.git push",
  "git --work-tree /tmp/r push",
  "git --no-pager push",
  "git --no-pager -C /tmp/repo push",
  "printf ok && git push origin main",
  "printf ok; git -C d push",
  "printf ok | git push",
  "bash -c 'git push origin main'",
  'bash -lc "cd d && git -C e push"',
  "FOO=1 git push",
  "sudo git push",
];

// Spellings the tokenizer-based hooks (Claude, Codex, Command Code) must also catch.
export const deepPushCommands = [
  "git push>/dev/null",
  "git push 2>&1 | cat",
  'eval "git push"',
  "eval git push origin main",
  "bash --rcfile -lc -c 'git push'",
  "bash -o pipefail -c 'git push'",
  "zsh -lc 'git push'",
  "env -S 'git push'",
  "env -i FOO=1 git push",
  "timeout 5 git push",
  "xargs -a list.txt git push",
  "nohup nice -n 5 git push",
  "x=$(git push)",
  'echo "$(git -C d push)"',
  "echo `git push`",
  "bash <<< 'git push'",
  "find . -maxdepth 0 -exec git push ';'",
  "git -c alias.p=push p",
  "git --exec-path /x push",
  "if true; then git push; fi",
  "git status \\\n&& git push",
  "printf ok\ngit push",
];

// Commands that look similar but must not be flagged.
export const safeCommands = [
  "grep -c 'git push' notes.txt",
  'git commit -m "a; git push later"',
  "git log --grep=push",
  "git -c user.name=x commit -m wip",
  "git status",
  "git -C /tmp/repo status",
  "git log --grep push",
  'git commit -m "push later"',
  "git stash push",
  "git stash push -m wip",
  "git pushd",
];

// Safe because the text is only quoted; hooks that match the whole command string may differ.
export const quotedPushText = ["echo git push", "printf '%s\\n' 'git push origin main'"];

function runHook(script: string, command: string, env: Record<string, string> = {}) {
  const proc = Bun.spawnSync([resolve(repo, script)], {
    stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "Bash", tool_input: { command } })),
    env: { ...process.env, ...env },
  });
  expect(proc.exitCode).toBe(0);
  const out = proc.stdout.toString().trim();
  return out ? JSON.parse(out).hookSpecificOutput : null;
}

describe("Claude Code push guard hook", () => {
  const hook = "agents/.claude/hooks/push-guard.sh";

  test.each([...pushCommands, ...deepPushCommands])("asks for %s", (command) => {
    expect(runHook(hook, command)?.permissionDecision).toBe("ask");
  });

  test.each([...safeCommands, ...quotedPushText])("leaves %s alone", (command) => {
    expect(runHook(hook, command)).toBeNull();
  });

  test.each(["", "not json", "[]", '{"tool_name":"Bash","tool_input":{"nothing":1}}', '{"tool_name":"Bash","tool_input":{"command":"echo it\'s"}}'])(
    "fails closed to ask on %p",
    (input) => {
      const proc = Bun.spawnSync([resolve(repo, hook)], { stdin: new TextEncoder().encode(input) });
      expect(JSON.parse(proc.stdout.toString()).hookSpecificOutput.permissionDecision).toBe("ask");
    },
  );

  test("fails closed with valid JSON when python3 is not on PATH", () => {
    const proc = Bun.spawnSync(["/bin/bash", resolve(repo, hook), "deny"], {
      stdin: new TextEncoder().encode('{"tool_name":"Bash","tool_input":{"command":"ls"}}'),
      env: { PATH: "/nonexistent" },
    });
    expect(JSON.parse(proc.stdout.toString()).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test("settings register the hook for Bash and keep the literal ask rule", () => {
    const settings = JSON.parse(require("node:fs").readFileSync(resolve(repo, "agents/.claude/settings.json"), "utf8"));
    expect(settings.permissions.ask).toContain("Bash(git push*)");
    const entry = settings.hooks.PreToolUse.find((h: any) => h.matcher === "Bash");
    expect(entry.hooks[0].command).toContain("hooks/push-guard.sh");
  });
});

describe("Codex push guard rules", () => {
  const rules = resolve(repo, "agents/.codex/rules/default.rules");
  const hasCodex = Bun.spawnSync(["codex", "--version"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  const decision = (argv: string[]) => {
    const proc = Bun.spawnSync(["codex", "execpolicy", "check", "--rules", rules, "--resolve-host-executables", "--", ...argv]);
    expect(proc.exitCode).toBe(0);
    return JSON.parse(proc.stdout.toString()).decision ?? null;
  };

  test.skipIf(!hasCodex).each([
    ["git", "push"],
    ["git", "push", "origin", "main"],
    ["/usr/bin/git", "push", "origin", "main"],
    ["git", "--no-pager", "push"],
    ["git", "-P", "push"],
    ["git", "--paginate", "push"],
  ])("prompts for %p", (...argv) => {
    expect(decision(argv)).toBe("prompt");
  });

  test.skipIf(!hasCodex).each([
    ["git", "status"],
    ["git", "log", "--grep", "push"],
    ["git", "commit", "-m", "push later"],
    ["git", "stash", "push"],
    ["git", "--no-pager", "log"],
  ])("does not prompt for %p", (...argv) => {
    expect(decision(argv)).not.toBe("prompt");
  });

  // Known limit: prefix rules cannot wildcard an option value, so these are not caught by the rules file.
  test.skipIf(!hasCodex).each([
    ["git", "-C", "/tmp/repo", "push"],
    ["git", "-c", "k=v", "push"],
    ["git", "--git-dir=/tmp/r/.git", "push"],
    ["git", "--work-tree", "/tmp/r", "push"],
  ])("documents the known limit for %p", (...argv) => {
    expect(decision(argv)).toBeNull();
  });
});

describe("Command Code gate guard hook", () => {
  const hook = "commandcode/.commandcode/hooks/gate-guard.sh";
  const run = (command: string) => {
    const proc = Bun.spawnSync(["bash", resolve(repo, hook)], {
      stdin: new TextEncoder().encode(JSON.stringify({ tool_input: { command } })),
      env: { ...process.env, GATE_MANAGED: "1", PUSH_GUARD_PY: resolve(repo, "agents/.claude/hooks/push-guard.py") },
    });
    expect(proc.exitCode).toBe(0);
    return proc.stdout.toString().includes('"permissionDecision":"deny"');
  };

  test("falls back to a coarse deny when the shared helper is missing", () => {
    const proc = Bun.spawnSync(["bash", resolve(repo, hook)], {
      stdin: new TextEncoder().encode(JSON.stringify({ tool_input: { command: "git push>/dev/null" } })),
      env: { ...process.env, GATE_MANAGED: "1", PUSH_GUARD_PY: "/nonexistent/push-guard.py" },
    });
    expect(proc.stdout.toString()).toContain('"permissionDecision":"deny"');
  });

  test.each([...pushCommands, ...deepPushCommands, "git push>/dev/null"])("denies %s", (command) => {
    expect(run(command)).toBe(true);
  });

  test.each(safeCommands)("allows %s", (command) => {
    expect(run(command)).toBe(false);
  });
});

describe("OpenCode push guard permissions", () => {
  const config = JSON.parse(require("node:fs").readFileSync(resolve(repo, "opencode/.config/opencode/opencode.json"), "utf8"));
  const rules: [string, string][] = Object.entries(config.agent.build.permission.bash);
  // OpenCode matches each command against the rules in order; the last match wins.
  const decide = (command: string) => {
    let result = "ask";
    for (const [pattern, action] of rules) {
      const re = new RegExp("^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
      if (re.test(command)) result = action as string;
    }
    return result;
  };

  // OpenCode splits `a && b` and `a | b` into separate commands before matching, so only single commands apply.
  // `bash -c '...'` is not unwrapped, but it falls through to the catch-all "*": "ask".
  const single = [
    "git push",
    "git push origin main",
    "/usr/bin/git push origin main",
    "git -C /tmp/repo push origin feature",
    "git -c k=v push",
    "git --git-dir=/tmp/r/.git push",
    "git --git-dir /tmp/r/.git push",
    "git --work-tree /tmp/r push",
    "git --work-tree=/tmp/r push",
    "git --no-pager push",
    "bash -c 'git push origin main'",
  ];

  test.each(single)("asks for %s", (command) => {
    expect(decide(command)).toBe("ask");
  });

  test.each(["git status", "git log --grep push", "git diff --check", "git -C /tmp/repo status"])(
    "keeps %s allowed or unchanged",
    (command) => {
      const expected = command === "git -C /tmp/repo status" ? "ask" : "allow";
      expect(decide(command)).toBe(expected);
    },
  );

  test("stash push is not matched by the plain push rules", () => {
    expect(decide("git stash push")).toBe("ask"); // the catch-all, same as before this change
    expect(rules.filter(([p]) => p.startsWith("git push")).length).toBe(1);
  });

  test("the push rules are asks, never denies", () => {
    for (const [pattern, action] of rules) if (/push/.test(pattern)) expect(action).toBe("ask");
  });
});

describe("Amp push guard", () => {
  test.each([...pushCommands, "bash --rcfile -lc -c 'git push'", "bash -o pipefail -c 'git push'"])("blocks %s", (command) => {
    expect(blockedCommandReason(command)).not.toBeNull();
  });

  test.each([...safeCommands, ...quotedPushText])("allows %s", (command) => {
    expect(blockedCommandReason(command)).toBeNull();
  });
});

describe("Codex push guard hook (deny under --yolo)", () => {
  const hook = resolve(repo, "agents/.claude/hooks/push-guard.sh");
  const run = (toolInput: unknown) => {
    const proc = Bun.spawnSync([hook, "deny"], {
      stdin: new TextEncoder().encode(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "shell", tool_input: toolInput })),
    });
    expect(proc.exitCode).toBe(0);
    const out = proc.stdout.toString().trim();
    return out ? JSON.parse(out).hookSpecificOutput.permissionDecision : null;
  };

  test.each([...pushCommands, ...deepPushCommands])("denies string command %s", (command) => {
    expect(run({ command })).toBe("deny");
  });

  test.each([...pushCommands, ...deepPushCommands])("denies cmd field %s", (command) => {
    expect(run({ cmd: command })).toBe("deny");
  });

  test.each([
    [["git", "push"]],
    [["git", "-C", "/tmp/r", "push", "origin"]],
    [["/usr/bin/git", "--no-pager", "push"]],
    [["bash", "-lc", "git -C d push origin main"]],
    [["bash", "--rcfile", "-lc", "-c", "git push"]],
    [["env", "-i", "git", "-c", "k=v", "push"]],
    [["sh", "-c", "eval 'git push'"]],
  ])("denies argv array %p", (argv) => {
    expect(run({ command: argv })).toBe("deny");
  });

  test.each([...safeCommands, ...quotedPushText])("passes %s", (command) => {
    expect(run({ command })).toBeNull();
  });

  test("passes argv arrays that are not pushes", () => {
    expect(run({ command: ["git", "stash", "push"] })).toBeNull();
    expect(run({ command: ["bash", "-lc", "git status"] })).toBeNull();
  });

  test("passes non-shell tools and fails closed to deny for shell payloads it cannot read", () => {
    const other = Bun.spawnSync([hook, "deny"], {
      stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "apply_patch", tool_input: { input: "x" } })),
    });
    expect(other.stdout.toString().trim()).toBe("");
    expect(run({ path: "x" })).toBe("deny");
    const bad = Bun.spawnSync([hook, "deny"], { stdin: new TextEncoder().encode("not json") });
    expect(JSON.parse(bad.stdout.toString()).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test("hooks.json keeps both SessionStart entries and adds the deny hook", () => {
    const live = JSON.parse(require("node:fs").readFileSync(resolve(repo, "agents/.codex/hooks.json"), "utf8"));
    const cmds = live.hooks.SessionStart.flatMap((e: any) => e.hooks.map((h: any) => h.command));
    expect(cmds).toEqual([
      'if [ -n "${HC_TERMINAL_ID:-}" ]; then python3 ~/.config/herdr-app/mods/agent-resume/agent_resume.py hook codex; fi',
      "bash '/home/mshiyaf/.codex/herdr-agent-state.sh' session",
    ]);
    expect(live.hooks.PreToolUse[0].hooks[0].command).toBe("~/.claude/hooks/push-guard.sh deny");
  });
});
