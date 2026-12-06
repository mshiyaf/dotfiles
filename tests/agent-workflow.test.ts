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
      expect(readlinkSync(resolve(home, ".agents/skills/code-review"))).toContain(
        "agents/.config/opencode/skills/code-review",
      );
      expect(existsSync(thirdParty)).toBe(true);
      expect(existsSync(resolve(home, ".agents/skills/.system"))).toBe(false);
      expect(() => lstatSync(legacySkill)).toThrow();
      expect(existsSync(systemMarker)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("OpenCode subagent permissions", () => {
  const config = JSON.parse(readFileSync(resolve(repo, "opencode/.config/opencode/opencode.json"), "utf8"));

  test("allows routine read-only Git inspection outside the build agent", () => {
    expect(config.permission.bash).toMatchObject({
      "*": "ask",
      "git status*": "allow",
      "git diff*": "allow",
      "git log*": "allow",
      "git branch*": "allow",
      "git remote*": "allow",
      "git merge-base*": "allow",
      "git rev-parse*": "allow",
    });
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
    const previousGateManaged = process.env.GATE_MANAGED;
    delete process.env.GATE_MANAGED;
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

      process.env.GATE_MANAGED = "1";
      expect((await toolHandler?.(push, approve))?.action).toBe("reject-and-continue");
      expect(prompts).toBe(1);
    } finally {
      if (previousGateManaged === undefined) delete process.env.GATE_MANAGED;
      else process.env.GATE_MANAGED = previousGateManaged;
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

  test("keeps Gate activity out of the interactive Herdr reporter", () => {
    expect(herdrReportingEnabled({ HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", GATE_MANAGED: "1" })).toBe(false);
    expect(herdrReportingEnabled({ HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" })).toBe(true);
  });
});

describe("Gate agent execution", () => {
  const gate = resolve(repo, "scripts/.local/bin/gate");
  const ampGuard = ".config/amp/plugins/workflow-guardrails.ts";
  const commandCodeGuard = ".commandcode/hooks/gate-guard.sh";

  function runGateAgent(entrypoint: string, installedGuard?: string) {
    const home = mkdtempSync(resolve(tmpdir(), "gate-agent-test-"));
    try {
      if (installedGuard) {
        const hook = resolve(home, installedGuard);
        mkdirSync(resolve(hook, ".."), { recursive: true });
        writeFileSync(hook, "", { mode: 0o700 });
      }
      return Bun.spawnSync(
        ["bash", "-c", `
          source "$1"
          amp() { printf 'amp=%s\\n' "$GATE_MANAGED"; }
          commandcode() { printf 'commandcode=%s\\n' "$GATE_MANAGED"; }
          gate_review_prompt() { printf 'review'; }
          GATE_PROMPT=fix "$2"
        `, "test", gate, entrypoint],
        {
          env: {
            HOME: home,
            PATH: process.env.PATH,
            GATE_AMP_SETTINGS: resolve(repo, "scripts/.local/share/agentic/amp-settings.json"),
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  test.each([
    ["gate_review_amp", "Amp workflow guard plugin not found"],
    ["gate_fix_amp", "Amp workflow guard plugin not found"],
    ["gate_fix_commandcode", "CommandCode gate guard hook not found"],
  ])("%s refuses to launch without its guard", (entrypoint, message) => {
    const result = runGateAgent(entrypoint);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain(message);
  });

  test.each([
    ["gate_review_amp", ampGuard, "amp=1"],
    ["gate_fix_amp", ampGuard, "amp=1"],
    ["gate_fix_commandcode", commandCodeGuard, "commandcode=1"],
  ])("%s launches with managed guardrails", (entrypoint, installedGuard, output) => {
    const result = runGateAgent(entrypoint, installedGuard);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString().trim()).toBe(output);
  });

  test("registers the CommandCode Gate guard for shell calls", () => {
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

describe("CommandCode gate guard hook", () => {
  const hook = resolve(repo, "commandcode/.commandcode/hooks/gate-guard.sh");
  const runHook = (payload: string, env: Record<string, string> = {}) => {
    const childEnv: Record<string, string | undefined> = { ...process.env, ...env };
    if (!("GATE_MANAGED" in env)) delete childEnv.GATE_MANAGED;
    const result = Bun.spawnSync(["bash", hook], {
      stdin: Buffer.from(payload),
      env: childEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    return result.stdout.toString();
  };
  const denied = (out: string) => out.includes('"permissionDecision":"deny"');

  test("blocks outward/destructive commands under GATE_MANAGED", () => {
    for (const command of ["git push origin HEAD", "sudo rm -rf /etc", "git reset --hard HEAD~1", "git clean -fdx", "rm -rf build"]) {
      expect(denied(runHook(JSON.stringify({ tool_input: { command } }), { GATE_MANAGED: "1" }))).toBe(true);
    }
  });

  test("allows ordinary commands under GATE_MANAGED", () => {
    for (const command of ["git commit -m wip", "git add -A", "bun test", "npm run build"]) {
      expect(denied(runHook(JSON.stringify({ tool_input: { command } }), { GATE_MANAGED: "1" }))).toBe(false);
    }
  });

  test("is a no-op outside GATE_MANAGED so interactive sessions are unaffected", () => {
    expect(runHook(JSON.stringify({ tool_input: { command: "git push origin HEAD" } }))).toBe("");
  });

  test("fails closed: malformed input under GATE_MANAGED is denied", () => {
    expect(denied(runHook("not json at all", { GATE_MANAGED: "1" }))).toBe(true);
  });
});
