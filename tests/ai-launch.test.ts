import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dir, "../scripts/.local/bin/ai-launch");
const temporaryDirectories: string[] = [];
const tools = {
  claude: {
    config: "settings.json",
    configContents: "{}",
    instructions: "CLAUDE.md",
    history: "projects",
    credential: ".credentials.json",
    shared: ["CLAUDE.md", "agents", "commands", "hooks", "projects", "settings.json", "skills"],
  },
  codex: {
    config: "config.toml",
    configContents: 'model = "gpt-6.2-sol"',
    instructions: "AGENTS.md",
    history: "sessions",
    credential: "auth.json",
    shared: ["AGENTS.md", "config.toml", "hooks", "sessions", "skills"],
  },
} as const;

type Tool = keyof typeof tools;

function fixture(tool: Tool, account = "work") {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ai-launch-test-"));
  temporaryDirectories.push(home);
  const toolHome = path.join(home, `.${tool}`);
  const profile = path.join(home, ".local/share/ai-launch", `${tool}-${account}`);
  const bin = path.join(home, "bin");
  const defaults = tools[tool];
  fs.mkdirSync(toolHome);
  fs.mkdirSync(bin);
  for (const name of defaults.shared) {
    const target = path.join(toolHome, name);
    if (name === defaults.config) fs.writeFileSync(target, defaults.configContents);
    else if (name === defaults.instructions) fs.writeFileSync(target, "# Test instructions");
    else fs.mkdirSync(target);
  }
  fs.writeFileSync(path.join(toolHome, defaults.credential), "default fixture only", { mode: 0o600 });
  fs.writeFileSync(path.join(bin, tool), `#!/usr/bin/env bun
console.log(JSON.stringify({
  args: process.argv.slice(2),
  claudeHome: process.env.CLAUDE_CONFIG_DIR,
  codexHome: process.env.CODEX_HOME,
  sqliteHome: process.env.CODEX_SQLITE_HOME,
  inheritedAuth: Boolean(process.env.ANTHROPIC_API_KEY || process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY),
}));
`, { mode: 0o700 });

  function run(...args: string[]) {
    return Bun.spawnSync([process.execPath, script, tool, account, ...args], {
      env: {
        HOME: home,
        PATH: `${bin}:${process.env.PATH}`,
        ...(tool === "claude"
          ? { CLAUDE_CONFIG_DIR: toolHome, ANTHROPIC_API_KEY: "discarded fixture" }
          : { CODEX_HOME: toolHome, CODEX_SQLITE_HOME: "/ignored", OPENAI_API_KEY: "discarded fixture" }),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
  }

  return { home, toolHome, profile, defaults, run };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe("ai-launch", () => {
  test.each(["claude", "codex"] as const)("%s creates approved links and prints the native no-login command", (tool) => {
    const { home, toolHome, profile, defaults, run } = fixture(tool);
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain(tool === "claude"
      ? `CLAUDE_CONFIG_DIR='${profile}' claude auth login`
      : `CODEX_HOME='${profile}' CODEX_SQLITE_HOME='${toolHome}' codex -c 'cli_auth_credentials_store="file"' login`);
    expect(fs.statSync(profile).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(profile).sort()).toEqual([...defaults.shared]);
    for (const name of defaults.shared) {
      expect(fs.readlinkSync(path.join(profile, name))).toBe(path.join(toolHome, name));
    }
    expect(fs.existsSync(path.join(home, ".local/share/ai-accounts"))).toBe(false);
  });

  test.each(["claude", "codex"] as const)("%s keeps a private login and forwards arguments idempotently", (tool) => {
    const { toolHome, profile, defaults, run } = fixture(tool, "personal");
    expect(run().exitCode).toBe(1);
    const login = path.join(profile, defaults.credential);
    fs.writeFileSync(login, "isolated fixture only", { mode: 0o600 });
    const originalLogin = fs.statSync(login);
    const link = path.join(profile, defaults.history);
    const originalLink = fs.lstatSync(link);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = run("--model", "a model", "a prompt");
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toEqual(tool === "claude"
        ? { args: ["--model", "a model", "a prompt"], claudeHome: profile, inheritedAuth: false }
        : { args: ["--model", "a model", "a prompt"], codexHome: profile, sqliteHome: toolHome, inheritedAuth: false });
      expect(fs.statSync(login).ino).toBe(originalLogin.ino);
      expect(fs.lstatSync(link).ino).toBe(originalLink.ino);
    }
  });

  test("fails closed for a linked private file and launches again after its removal", () => {
    const { toolHome, profile, defaults, run } = fixture("claude");
    expect(run().exitCode).toBe(1);
    const privateFile = path.join(profile, defaults.credential);
    fs.writeFileSync(privateFile, "isolated fixture only", { mode: 0o600 });
    expect(run().exitCode).toBe(0);

    const sharedState = path.join(profile, ".claude.json");
    fs.symlinkSync(path.join(toolHome, defaults.config), sharedState);
    const blocked = run();
    expect(blocked.exitCode).toBe(1);
    expect(blocked.stdout.toString()).toBe("");
    expect(blocked.stderr.toString()).toContain("Unexpected link");
    expect(fs.lstatSync(sharedState).isSymbolicLink()).toBe(true);

    fs.unlinkSync(sharedState);
    expect(run().exitCode).toBe(0);
  });

  test("rejects a Codex sessions link to any other directory and leaves it in place", () => {
    const { profile, defaults, run } = fixture("codex");
    expect(run().exitCode).toBe(1);
    fs.writeFileSync(path.join(profile, defaults.credential), "isolated fixture only", { mode: 0o600 });
    const link = path.join(profile, defaults.history);
    fs.unlinkSync(link);
    fs.symlinkSync(profile, link);

    const blocked = run();
    expect(blocked.exitCode).toBe(1);
    expect(blocked.stdout.toString()).toBe("");
    expect(blocked.stderr.toString()).toContain("Unexpected target");
    expect(fs.readlinkSync(link)).toBe(profile);
  });

  test.each([
    ["claude", '{"apiKeyHelper":"example-auth-helper"}'],
    ["codex", 'forced_chatgpt_workspace_id = "example-workspace"'],
  ] as const)("refuses to share %s settings that select credentials or accounts", (tool, config) => {
    const { toolHome, profile, defaults, run } = fixture(tool);
    fs.writeFileSync(path.join(toolHome, defaults.config), config);
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("account-specific");
    expect(result.stdout.toString()).toBe("");
    expect(fs.existsSync(profile)).toBe(false);
  });

  test("sets the selected home for every MCP server with a pinned CODEX_HOME", () => {
    const { toolHome, profile, defaults, run } = fixture("codex");
    const config = [
      '[mcp_servers.first-server]',
      'command = "first"',
      '[mcp_servers.first-server.env]',
      `CODEX_HOME = ${JSON.stringify(toolHome)}`,
      `NODE_REPL_TRUSTED_CODE_PATHS = ${JSON.stringify(toolHome + ":/opt/node")}`,
      '[mcp_servers.other_server]',
      'command = "other"',
      '[mcp_servers.other_server.env]',
      `CODEX_HOME = ${JSON.stringify(toolHome)}`,
    ].join("\n");
    fs.writeFileSync(path.join(toolHome, defaults.config), config);
    expect(run().exitCode).toBe(1);
    fs.writeFileSync(path.join(profile, defaults.credential), "isolated fixture only", { mode: 0o600 });
    const result = run("mcp", "list");
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString()).args).toEqual([
      "-c", `mcp_servers.first-server.env.CODEX_HOME=${JSON.stringify(profile)}`,
      "-c", `mcp_servers.other_server.env.CODEX_HOME=${JSON.stringify(profile)}`,
      "mcp", "list",
    ]);
    expect(fs.readFileSync(path.join(toolHome, defaults.config), "utf8")).toBe(config);
  });

  test("refuses another MCP setting that points into the default Codex home", () => {
    const { toolHome, profile, defaults, run } = fixture("codex");
    fs.writeFileSync(path.join(toolHome, defaults.config), [
      '[mcp_servers.example]',
      'command = "example"',
      '[mcp_servers.example.env]',
      `CODEX_HOME = ${JSON.stringify(toolHome)}`,
      `OTHER_PATH = ${JSON.stringify(path.join(toolHome, "auth.json"))}`,
    ].join("\n"));
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain("mcp_servers.example.env.OTHER_PATH");
    expect(fs.existsSync(profile)).toBe(false);
  });

  test("rejects unapproved profile names before creating a folder", () => {
    const { home, run } = fixture("claude", "../work");
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("<personal|work>");
    expect(fs.existsSync(path.join(home, ".local"))).toBe(false);
  });
});
