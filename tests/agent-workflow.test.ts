import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import workflowGuardrails, {
  blockedCommandReason as ampBlockedCommandReason,
  createLifecycleReporter,
  herdrReportingEnabled,
  orbSandboxEnabled,
} from "../amp/.config/amp/plugins/workflow-guardrails";

import { recordGuardCommand, spawnGuardFixture } from "./push_guard_differential_fixtures";

const repo = resolve(import.meta.dir, "..");

function blockedCommandReason(command: string, options?: Parameters<typeof ampBlockedCommandReason>[1]) {
  recordGuardCommand(command);
  return ampBlockedCommandReason(command, options);
}

describe("shared skill installation", () => {
  test("syncs shared skill directories into Codex's user scope without replacing third-party skills", () => {
    const home = mkdtempSync(resolve(tmpdir(), "agents-sync-"));
    const thirdParty = resolve(home, ".agents/skills/basecamp");
    const legacySkill = resolve(home, ".codex/skills/code-review/SKILL.md");
    const systemMarker = resolve(home, ".codex/skills/.system/marker");
    const movedSkill = resolve(home, ".agents/skills/handoff");
    const userAlias = resolve(home, ".agents/skills/my-review");
    mkdirSync(resolve(movedSkill, ".."), { recursive: true });
    symlinkSync(resolve(repo, "agents/skills/code-review"), userAlias);
    symlinkSync(resolve(repo, "agents/.config/opencode/skills/handoff"), movedSkill);
    mkdirSync(thirdParty, { recursive: true });
    mkdirSync(resolve(legacySkill, ".."), { recursive: true });
    mkdirSync(resolve(systemMarker, ".."), { recursive: true });
    symlinkSync(resolve(repo, "agents/.codex/skills/code-review/SKILL.md"), legacySkill);
    writeFileSync(systemMarker, "system");

    try {
      const result = Bun.spawnSync([resolve(repo, "scripts/.local/bin/agents-sync")], {
        cwd: repo,
        env: { ...process.env, HOME: home },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(readlinkSync(resolve(home, ".agents/skills/code-review"))).toContain("agents/skills/code-review");
      expect(readlinkSync(movedSkill)).toContain("agents/skills/handoff");
      expect(readlinkSync(movedSkill)).not.toContain(".config/opencode");
      expect(existsSync(thirdParty)).toBe(true);
      expect(readlinkSync(userAlias)).toBe(resolve(repo, "agents/skills/code-review"));
      expect(existsSync(resolve(home, ".agents/skills/.system"))).toBe(false);
      expect(() => lstatSync(legacySkill)).toThrow();
      expect(existsSync(systemMarker)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("generated agent files", () => {
  test("agents-sync --check reports stale or missing files", () => {
    const fixture = mkdtempSync(resolve(tmpdir(), "agents-sync-check-"));
    const runSync = (...args: string[]) => Bun.spawnSync([resolve(repo, "scripts/.local/bin/agents-sync"), ...args], {
      cwd: fixture,
      env: { ...process.env, HOME: resolve(fixture, "home") },
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      mkdirSync(resolve(fixture, "agents/roles"), { recursive: true });
      mkdirSync(resolve(fixture, "agents/skills"), { recursive: true });
      mkdirSync(resolve(fixture, "antigravity/.gemini/antigravity-cli"), { recursive: true });
      writeFileSync(resolve(fixture, "antigravity/.gemini/antigravity-cli/settings.json"), "{}\n");
      writeFileSync(resolve(fixture, "agents/models.json"), JSON.stringify({ reviewer: { claude: "claude", codex: "codex" } }));
      writeFileSync(resolve(fixture, "agents/roles/reviewer.md"), "---\ndescription: Reviews code.\n---\nReview with findings first.\n");

      const result = runSync();
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(runSync("--check").exitCode).toBe(0);

      for (const generated of ["agents/.claude/agents/reviewer.md", "agents/.codex/agents/reviewer.toml"]) {
        const file = resolve(fixture, generated);
        const content = readFileSync(file, "utf8");
        expect(content).toContain("Review with findings first.");

        writeFileSync(file, "stale\n");
        const stale = runSync("--check");
        expect(stale.exitCode).toBe(1);
        expect(stale.stderr.toString()).toContain(`stale: ${generated}`);

        rmSync(file);
        const missing = runSync("--check");
        expect(missing.exitCode).toBe(1);
        expect(missing.stderr.toString()).toContain(`stale: ${generated}`);
        writeFileSync(file, content);
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});

describe("Amp local command checks", () => {
  test.each([
    "git push origin main",
    "/usr/bin/git push origin main",
    "git -C /tmp/repo push origin feature",
    "git reset --hard HEAD~1",
    "git clean -fdx",
    "git branch -D feature",
    "git branch --delete --force feature",
    "git branch -df feature",
    "git --no-pager push origin main",
    String.raw`g\it push origin main`,
    String.raw`git pu\sh origin main`,
    "sudo apt install package",
    String.raw`s\udo apt install package`,
    "/usr/bin/sudo apt install package",
    "rm -rf /",
    'rm -fr "/"',
    "rm -r -f $HOME",
    'rm --recursive --force "$HOME/cache"',
    "bash -c 'git push origin main'",
    "printf ok && git push origin main",
  ])("blocks %s", (command) => {
    expect(blockedCommandReason(command, { legacyPushCheck: true })).not.toBeNull();
  });

  test.each([
    "git status --short",
    "git diff --check",
    "git clean -nfd",
    "rm -rf ./build",
    "rg sudo docs",
    "printf '%s\\n' 'git push origin main'",
    "bun test",
  ])("allows %s", (command) => {
    expect(blockedCommandReason(command)).toBeNull();
  });

  test("allows sandbox-local elevation in Amp orbs without weakening shared-state guards", () => {
    const orbPolicy = { allowSandboxElevation: true, legacyPushCheck: true };
    expect(blockedCommandReason("sudo apt-get install -y docker", orbPolicy)).toBeNull();
    expect(blockedCommandReason("bash -c 'sudo apt-get update'", orbPolicy)).toBeNull();
    expect(blockedCommandReason("git push origin main", orbPolicy)).not.toBeNull();
    expect(blockedCommandReason("git reset --hard HEAD~1", orbPolicy)).not.toBeNull();
    expect(blockedCommandReason("rm -rf $HOME", orbPolicy)).not.toBeNull();
  });

  test("detects Amp's documented orb environment", () => {
    expect(orbSandboxEnabled({ AMP_ORB: "1" })).toBe(true);
    expect(orbSandboxEnabled({})).toBe(false);
  });
});

describe("Amp shell tool integration", () => {
  const envKeys = ["HOME", "AGENT_WORKER", "AMP_ORB"] as const;
  let home: string;
  let hooks: string;
  let originalEnv: Array<string | undefined>;

  beforeEach(() => {
    originalEnv = envKeys.map((key) => process.env[key]);
    home = mkdtempSync(resolve(tmpdir(), "amp-push-guard-"));
    hooks = resolve(home, ".claude/hooks");
    process.env.HOME = home;
    process.env.AGENT_WORKER = "1";
    delete process.env.AMP_ORB;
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
    mkdirSync(hooks, { recursive: true });
    for (const file of ["push-guard.sh", "push-guard.py"]) {
      symlinkSync(resolve(repo, "agents/.claude/hooks", file), resolve(hooks, file));
    }
  }

  function writeGuard(body: string) {
    mkdirSync(hooks, { recursive: true });
    writeFileSync(resolve(hooks, "push-guard.sh"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }

  function check(command: string, tool = "shell_command", confirm: (options: { message: string }) => Promise<boolean> = async () => false) {
    recordGuardCommand(command, tool);
    let toolHandler: ((event: any, context: any) => Promise<any>) | undefined;
    const amp = {
      on(event: string, handler: any) {
        if (event === "tool.call") toolHandler = handler;
      },
      helpers: {
        shellCommandFromToolCall(event: any) {
          const command = event.input.command ?? event.input.cmd;
          return command ? { command } : null;
        },
      },
    };
    workflowGuardrails(amp as any);
    const input = tool === "Bash" ? { cmd: command } : { command };
    return toolHandler!({ toolUseID: "tool-test", tool, input, thread: { id: "thread-test" } }, { ui: { confirm } });
  }

  test.each(["$x git push", "PATH=/usr/bin:$PATH git push", "git push"])("uses the shared deny decision for %s", async (command) => {
    linkSharedGuard();
    expect(await check(command)).toMatchObject({
      action: "reject-and-continue",
      message: expect.stringContaining("push guard: this command publishes commits"),
    });
  });

  test("checks both shell tool shapes and still blocks destructive commands", async () => {
    linkSharedGuard();
    expect((await check("git push", "Bash")).message).toContain("push guard: this command publishes commits");
    expect((await check("git branch --delete --force feature", "Bash")).message).toContain("force-deletes a branch");
    expect(await check("echo $HOME")).toEqual({ action: "allow" });
  });

  // Amp does not say which shell runs its commands, and a cwd would only let
  // the guard allow unknown git subcommands it now rejects.
  test("runs the shared hook in both dialects without a cwd", async () => {
    const seen = resolve(home, "seen");
    writeGuard(`printf '%s\\n' "$*" > '${seen}'\ncat >> '${seen}'`);
    expect(await check("git status")).toEqual({ action: "allow" });
    const [args, payload] = readFileSync(seen, "utf8").split("\n");
    expect(args).toBe("deny --dialect both");
    expect(JSON.parse(payload)).toEqual({ tool_name: "shell_command", tool_input: { command: "git status" } });
  });

  test("preserves interactive approval and rejects managed worker pushes without prompting", async () => {
    linkSharedGuard();
    delete process.env.AGENT_WORKER;
    let prompts = 0;
    const approve = async () => {
      prompts += 1;
      return true;
    };
    const command = "git push origin main";
    expect((await check(command, "shell_command", approve)).action).toBe("allow");
    process.env.AGENT_WORKER = "1";
    expect((await check(command, "shell_command", approve)).action).toBe("reject-and-continue");
    expect(prompts).toBe(1);
  });

  test.each([
    ["a plain command", "git push"],
    ["a truncated Unicode command", "git push origin feature-" + "é😀".repeat(55)],
  ])("uses the real hook's push reason to offer approval for %s", async (_description, command) => {
    linkSharedGuard();
    delete process.env.AGENT_WORKER;
    const hook = spawnGuardFixture([resolve(hooks, "push-guard.sh"), "deny"], {
      stdin: Buffer.from(JSON.stringify({ tool_name: "shell_command", tool_input: { command } })),
    });
    expect(hook.exitCode, hook.stderr.toString()).toBe(0);
    const decision = JSON.parse(hook.stdout.toString()).hookSpecificOutput;
    expect(decision.permissionDecision).toBe("deny");
    const prompts: string[] = [];

    expect(await check(command, "shell_command", async ({ message }) => {
      prompts.push(message);
      return true;
    })).toEqual({ action: "allow" });
    expect(prompts).toEqual([`${command}\n\n${decision.permissionDecisionReason}`]);
  });

  test("rejects without prompting when a push reason does not match the hook's format", async () => {
    delete process.env.AGENT_WORKER;
    const reason = "push guard: this command publishes commits to a remote: an unexpected hook response";
    const output = JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: reason } });
    writeGuard(`printf '%s\\n' '${output}'`);
    let prompts = 0;

    expect(await check("git push", "shell_command", async () => {
      prompts += 1;
      return true;
    })).toMatchObject({ action: "reject-and-continue", message: expect.stringContaining(reason) });
    expect(prompts).toBe(0);
  });

  test("shows both guard reasons when a command combines a destructive action and a push", async () => {
    linkSharedGuard();
    delete process.env.AGENT_WORKER;
    const prompts: string[] = [];
    const command = "rm -rf $HOME && git push";
    const result = await check(command, "shell_command", async ({ message }) => {
      prompts.push(message);
      return false;
    });

    expect(prompts).toHaveLength(1);
    expect(result.action).toBe("reject-and-continue");
    for (const message of [prompts[0], result.message]) {
      expect(message).toContain("recursively deletes files from a root or home path");
      expect(message).toContain("push guard: this command publishes commits");
    }
  });

  test("rejects when the hook is missing even with interactive approval available", async () => {
    delete process.env.AGENT_WORKER;
    let prompts = 0;
    const approve = async () => {
      prompts += 1;
      return true;
    };
    expect(await check("echo $HOME", "Bash", approve)).toMatchObject({
      action: "reject-and-continue",
      message: expect.stringContaining("hook missing"),
    });
    expect(prompts).toBe(0);
  });

  test.each([
    ["exit 1", "hook exited"],
    ["echo 'invalid JSON'", "invalid hook output"],
    ["echo '{}'", "invalid hook output"],
    ["echo 'guard failed' >&2", "hook wrote to stderr"],
  ])("rejects when the hook runs %s", async (body, reason) => {
    writeGuard(body);
    expect(await check("echo $HOME")).toMatchObject({ action: "reject-and-continue", message: expect.stringContaining(reason) });
  });

  test("rejects when the hook times out", async () => {
    writeGuard("exec sleep 60");
    expect(await check("echo $HOME")).toMatchObject({
      action: "reject-and-continue",
      message: expect.stringContaining("hook timed out"),
    });
  }, 10_000);

  test.each([false, true])("preserves orb approval and sandbox elevation with shared hook installed=%s", async (installed) => {
    if (installed) linkSharedGuard();
    process.env.AMP_ORB = "1";
    delete process.env.AGENT_WORKER;
    expect(await check("sudo apt-get update")).toEqual({ action: "allow" });
    expect(await check("git status")).toEqual({ action: "allow" });
    const command = "git push origin HEAD:orb/amp-guard-shared";
    expect((await check(command)).action).toBe("reject-and-continue");
    expect((await check(command, "Bash", async () => true)).action).toBe("allow");
    process.env.AGENT_WORKER = "1";
    expect((await check(command, "Bash", async () => true)).action).toBe("reject-and-continue");
    expect((await check("git reset --hard HEAD~1")).action).toBe("reject-and-continue");
  });

  test("rejects when an orb's installed hook fails", async () => {
    process.env.AMP_ORB = "1";
    writeGuard("echo 'invalid JSON'");
    expect(await check("echo $HOME")).toMatchObject({
      action: "reject-and-continue",
      message: expect.stringContaining("invalid hook output"),
    });
  });

  test("rejects on a hook-reported parser failure without prompting", async () => {
    linkSharedGuard();
    delete process.env.AGENT_WORKER;
    let prompts = 0;
    const approve = async () => {
      prompts += 1;
      return true;
    };
    // The Go reading says "could not parse", the Python guard "could not check".
    expect(await check("echo 'unterminated", "Bash", approve)).toMatchObject({
      action: "reject-and-continue",
      message: expect.stringMatching(/could not (check this command|parse as)/),
    });
    expect(prompts).toBe(0);
  });

  test("rejects when an orb's hook exists but its interpreter is missing", async () => {
    process.env.AMP_ORB = "1";
    mkdirSync(hooks, { recursive: true });
    writeFileSync(resolve(hooks, "push-guard.sh"), "#!/nonexistent/amp-guard-test\n", { mode: 0o755 });
    expect(await check("echo $HOME")).toMatchObject({
      action: "reject-and-continue",
      message: expect.stringContaining("hook could not start"),
    });
  });
});

describe("Amp plugin lifecycle integration", () => {
  test("serializes overlapping Herdr lifecycle reports", async () => {
    const reports: string[] = [];
    let releaseFirst: (() => void) | undefined;
    const firstReport = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const lifecycle = createLifecycleReporter(async (state) => {
      calls += 1;
      if (calls === 1) await firstReport;
      reports.push(state);
    });

    const first = lifecycle.start("thread-a", "turn-a");
    const second = lifecycle.start("thread-b", "turn-b");
    const firstEnd = lifecycle.end("thread-a", "turn-a", "done");
    const secondEnd = lifecycle.end("thread-b", "turn-b", "done");
    expect(reports).toEqual([]);
    releaseFirst?.();
    await Promise.all([first, second, firstEnd, secondEnd]);
    expect(reports).toEqual(["working", "working", "working", "idle"]);
  });

  test("keeps managed worker activity out of the interactive Herdr reporter", () => {
    expect(herdrReportingEnabled({ HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", AGENT_WORKER: "1" })).toBe(false);
    expect(herdrReportingEnabled({ HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" })).toBe(true);
  });
});

describe("CommandCode guard registration", () => {
  const commandCodeGuard = ".commandcode/hooks/push-guard.sh";

  test("registers the CommandCode guard for shell calls", () => {
    const settings = JSON.parse(readFileSync(resolve(repo, "commandcode/.commandcode/settings.json"), "utf8"));
    expect(settings.hooks.PreToolUse).toContainEqual(expect.objectContaining({
      matcher: "shell",
      hooks: expect.arrayContaining([expect.objectContaining({
        type: "command",
        command: "$HOME/" + commandCodeGuard,
      })]),
    }));
  });
});

describe("CommandCode push guard hook", () => {
  const hook = resolve(repo, "commandcode/.commandcode/hooks/push-guard.sh");
  const runHook = (payload: string, env: Record<string, string> = {}) => {
    const childEnv: Record<string, string | undefined> = {
      ...process.env,
      // The repo's wrapper and helper, not the stowed ones.
      PUSH_GUARD_SH: resolve(repo, "agents/.claude/hooks/push-guard.sh"),
      PUSH_GUARD_PY: resolve(repo, "agents/.claude/hooks/push-guard.py"),
      ...env,
    };
    if (!("AGENT_WORKER" in env)) delete childEnv.AGENT_WORKER;
    const result = spawnGuardFixture(["bash", hook], {
      stdin: Buffer.from(payload),
      env: childEnv,
    });
    return result.stdout.toString();
  };
  const denied = (out: string) => out.includes('"permissionDecision":"deny"');

  test("blocks outward/destructive commands under AGENT_WORKER", () => {
    for (const command of ["git push origin HEAD", "sudo rm -rf /etc", "git reset --hard HEAD~1", "git clean -fdx", "rm -rf build"]) {
      expect(denied(runHook(JSON.stringify({ tool_input: { command } }), { AGENT_WORKER: "1" }))).toBe(true);
    }
  });

  test("allows ordinary commands under AGENT_WORKER", () => {
    for (const command of ["git commit -m wip", "git add -A", "bun test", "npm run build"]) {
      expect(denied(runHook(JSON.stringify({ tool_input: { command } }), { AGENT_WORKER: "1" }))).toBe(false);
    }
  });

  test("is a no-op outside AGENT_WORKER so interactive sessions are unaffected", () => {
    expect(runHook(JSON.stringify({ tool_input: { command: "git push origin HEAD" } }))).toBe("");
  });

  test("fails closed: malformed input under AGENT_WORKER is denied", () => {
    expect(denied(runHook("not json at all", { AGENT_WORKER: "1" }))).toBe(true);
  });
});
