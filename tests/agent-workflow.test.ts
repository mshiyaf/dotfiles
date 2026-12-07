import { describe, expect, test } from "bun:test";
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
  blockedCommandReason,
  createLifecycleReporter,
  herdrReportingEnabled,
  orbSandboxEnabled,
} from "../amp/.config/amp/plugins/workflow-guardrails";

const repo = resolve(import.meta.dir, "..");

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

describe("Amp workflow guardrails", () => {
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
    expect(blockedCommandReason(command)).not.toBeNull();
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
    const orbPolicy = { allowSandboxElevation: true };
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

describe("Amp plugin integration", () => {
  test("registers shell policy for both shell tool shapes", async () => {
    const previousGateManaged = process.env.AGENT_WORKER;
    delete process.env.AGENT_WORKER;
    try {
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
        activeThread: { current: null },
      };
      workflowGuardrails(amp as any);

      const context = { ui: { confirm: () => Promise.resolve(false) } };
      for (const [tool, input] of [
        ["shell_command", { command: "git push origin main" }],
        ["Bash", { cmd: "git branch --delete --force feature" }],
      ] as const) {
        const result = await toolHandler?.(
          { toolUseID: "tool-test", tool, input, thread: { id: "thread-test" } },
          context,
        );
        expect(result?.action).toBe("reject-and-continue");
      }

      const push = { toolUseID: "tool-test", tool: "shell_command", input: { command: "git push origin main" }, thread: { id: "thread-test" } };
      let prompts = 0;
      const approve = { ui: { confirm: () => { prompts += 1; return Promise.resolve(true); } } };
      expect((await toolHandler?.(push, approve))?.action).toBe("allow");
      expect(prompts).toBe(1);

      process.env.AGENT_WORKER = "1";
      expect((await toolHandler?.(push, approve))?.action).toBe("reject-and-continue");
      expect(prompts).toBe(1);
    } finally {
      if (previousGateManaged === undefined) delete process.env.AGENT_WORKER;
      else process.env.AGENT_WORKER = previousGateManaged;
    }
  });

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
    const childEnv: Record<string, string | undefined> = { ...process.env, ...env };
    if (!("AGENT_WORKER" in env)) delete childEnv.AGENT_WORKER;
    const result = Bun.spawnSync(["bash", hook], {
      stdin: Buffer.from(payload),
      env: childEnv,
      stdout: "pipe",
      stderr: "pipe",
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
