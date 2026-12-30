import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import registerPushGuard from "../pi/.pi/agent/extensions/push-guard";
import { recordGuardCommand } from "./push_guard_differential_fixtures";

const sharedHooks = resolve(import.meta.dir, "../agents/.claude/hooks");
const envKeys = [
  "HOME",
  "AGENT_WORKER",
  "HC_TERMINAL_ID",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_KEY_0",
  "GIT_CONFIG_VALUE_0",
] as const;
type ToolCall = { type: "tool_call"; toolName: string; toolCallId: string; input: { command: unknown } };
type GuardDecision = { block: boolean; reason?: string } | undefined;
type ToolCallHandler = (event: ToolCall) => GuardDecision | Promise<GuardDecision>;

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
    process.env.AGENT_WORKER = "1";
    delete process.env.HC_TERMINAL_ID;
    delete process.env.GIT_CONFIG_COUNT;
    delete process.env.GIT_CONFIG_KEY_0;
    delete process.env.GIT_CONFIG_VALUE_0;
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

  function writeGuard(body: string) {
    writeFileSync(join(hooks, "push-guard.sh"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }

  function check(command: unknown, toolName = "bash") {
    recordGuardCommand(command, toolName);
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
  ])("blocks %s", async (command) => {
    linkSharedGuard();
    expect(await check(command)).toMatchObject({ block: true, reason: expect.stringContaining("publishes commits") });
  });

  test.each([
    "git status",
    "git stash push",
    "git commit -m 'Document $(git push)'",
    "cat <<EOF\ngit push\nEOF",
  ])("allows %s", async (command) => {
    linkSharedGuard();
    expect(await check(command)).toBeUndefined();
  });

  test("covers the PowerShell tool", async () => {
    linkSharedGuard();
    expect((await check("git push", "powershell"))?.block).toBe(true);
  });

  test("restores both push guards in a recovered Herdr terminal", async () => {
    delete process.env.AGENT_WORKER;
    process.env.HC_TERMINAL_ID = "t1";
    linkSharedGuard();
    expect((await check("git push"))?.block).toBe(true);
    expect(process.env.AGENT_WORKER).toBe("1");

    execFileSync("git", ["init", "-q", home]);
    execFileSync("git", ["-C", home, "remote", "add", "origin", "https://example.invalid/pi.git"]);
    const pushUrl = execFileSync("git", ["-C", home, "remote", "get-url", "--push", "origin"], {
      encoding: "utf8",
    });
    expect(pushUrl.trim()).toBe("workers-never-push:///https://example.invalid/pi.git");
  });

  test.each(["", "1"])("preserves inherited Git settings with GIT_CONFIG_COUNT=%j", async (count) => {
    delete process.env.AGENT_WORKER;
    process.env.HC_TERMINAL_ID = "t1";
    process.env.GIT_CONFIG_COUNT = count;
    process.env.GIT_CONFIG_KEY_0 = "user.name";
    process.env.GIT_CONFIG_VALUE_0 = "Pi Test";
    linkSharedGuard();

    expect((await check("git push"))?.block).toBe(true);
    expect(process.env.GIT_CONFIG_COUNT).toBe(count);
    expect(process.env.GIT_CONFIG_KEY_0).toBe("user.name");
    expect(process.env.GIT_CONFIG_VALUE_0).toBe("Pi Test");
    expect(process.env.AGENT_WORKER).toBeUndefined();
  });

  test("is inactive outside a managed session", async () => {
    process.env.AGENT_WORKER = "0";
    linkSharedGuard();
    expect(await check("git push")).toBeUndefined();
    expect(process.env.GIT_CONFIG_COUNT).toBeUndefined();
  });

  test("ignores other tools even when the guard is missing", async () => {
    expect(await check("git push", "read")).toBeUndefined();
  });

  test("blocks if the guard script is missing", async () => {
    expect((await check("git status"))?.block).toBe(true);
  });

  test("blocks if the shared parser cannot check the command", async () => {
    linkSharedGuard();
    // The Go reading says "could not parse", the Python guard "could not check".
    expect(await check("echo 'unterminated")).toMatchObject({ block: true, reason: expect.stringMatching(/could not (check this command|parse as)/) });
  });

  test("blocks a non-string command before running the guard", async () => {
    writeGuard("exit 0");
    expect(await check(["git status"])).toEqual({ block: true, reason: "push guard: could not check this command" });
  });

  test("keeps the event loop available and blocks if the guard times out", async () => {
    writeGuard("exec sleep 60");
    let settled = false;
    const pending = Promise.resolve(check("git status")).then((decision) => {
      settled = true;
      return decision;
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    expect(await pending).toEqual({ block: true, reason: "push guard: could not check this command" });
  }, 10_000);

  test.each([
    "exit 1",
    "echo 'not JSON'",
    "echo '{}'",
    "echo 'guard failed' >&2",
  ])("blocks when the guard responds with %s", async (body) => {
    writeGuard(body);
    expect((await check("git status"))?.block).toBe(true);
  });
});
