import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import registerPushGuard from "../pi/.pi/agent/extensions/push-guard";

const sharedHooks = resolve(import.meta.dir, "../agents/.claude/hooks");
const envKeys = ["HOME", "GATE_MANAGED", "HC_TERMINAL_ID"] as const;
type ToolCall = { type: "tool_call"; toolName: string; toolCallId: string; input: { command: string } };
type ToolCallHandler = (event: ToolCall) => { block: boolean; reason?: string } | undefined;

describe("Pi push guard extension", () => {
  let home: string;
  let hooks: string;
  let originalEnv: Array<string | undefined>;

  beforeEach(() => {
    originalEnv = envKeys.map((key) => process.env[key]);
    home = mkdtempSync(join(tmpdir(), "pi-push-guard-"));
    hooks = join(home, ".claude/hooks");
    mkdirSync(hooks, { recursive: true });
    process.env.HOME = home;
    process.env.GATE_MANAGED = "1";
    delete process.env.HC_TERMINAL_ID;
  });

  afterEach(() => {
    envKeys.forEach((key, index) => {
      const value = originalEnv[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
    rmSync(home, { recursive: true, force: true });
  });

  function linkSharedGuard() {
    for (const file of ["push-guard.sh", "push-guard.py"]) {
      symlinkSync(join(sharedHooks, file), join(hooks, file));
    }
  }

  function check(command: string, toolName = "bash") {
    let handler: ToolCallHandler | undefined;
    const pi = {
      on(event: string, callback: ToolCallHandler) {
        if (event === "tool_call") handler = callback;
      },
    } as Parameters<typeof registerPushGuard>[0];
    registerPushGuard(pi);
    return handler?.({ type: "tool_call", toolName, toolCallId: "test-call", input: { command } });
  }

  test.each([
    "git push",
    "/usr/bin/git --no-pager push origin main",
    'git -C "my repo" push',
    "printf ok && git push>/dev/null",
    "bash -lc 'git -C d push'",
    "env -S 'git push'",
    'echo "$(git push)"',
    "git -c alias.p=push p",
  ])("blocks %s", (command) => {
    linkSharedGuard();
    expect(check(command)).toMatchObject({ block: true, reason: expect.stringContaining("publishes commits") });
  });

  test.each([
    "git status",
    "git stash push",
    "git commit -m 'Document $(git push)'",
    "cat <<EOF\ngit push\nEOF",
  ])("allows %s", (command) => {
    linkSharedGuard();
    expect(check(command)).toBeUndefined();
  });

  test("covers the PowerShell tool", () => {
    linkSharedGuard();
    expect(check("git push", "powershell")?.block).toBe(true);
  });

  test("also guards a Herdr terminal without GATE_MANAGED", () => {
    delete process.env.GATE_MANAGED;
    process.env.HC_TERMINAL_ID = "t1";
    linkSharedGuard();
    expect(check("git push")?.block).toBe(true);
  });

  test("is inactive outside a managed session", () => {
    process.env.GATE_MANAGED = "0";
    linkSharedGuard();
    expect(check("git push")).toBeUndefined();
  });

  test("ignores other tools even when the guard is missing", () => {
    expect(check("git push", "read")).toBeUndefined();
  });

  test("blocks if the guard script is missing", () => {
    expect(check("git status")?.block).toBe(true);
  });

  test("blocks if the shared parser cannot check the command", () => {
    linkSharedGuard();
    expect(check("echo 'unterminated")).toMatchObject({ block: true, reason: expect.stringContaining("could not check") });
  });

  test.each([
    "exit 1",
    "echo 'not JSON'",
    "echo '{}'",
    "echo 'guard failed' >&2",
  ])("blocks when the guard responds with %s", (body) => {
    writeFileSync(join(hooks, "push-guard.sh"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    expect(check("git status")?.block).toBe(true);
  });
});
