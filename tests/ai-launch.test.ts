import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dir, "../scripts/.local/bin/ai-launch");
const templates = path.resolve(import.meta.dir, "../herdr-core/.config/herdr-core/templates");
const zsh = Bun.which("zsh");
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
    shared: ["AGENTS.md", "config.toml", "hooks", "hooks.json", "sessions", "skills"],
  },
} as const;

type Tool = keyof typeof tools;
const fileAuthArgs = ["-c", 'cli_auth_credentials_store="file"'];

function temporaryHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ai-launch-test-"));
  temporaryDirectories.push(home);
  return home;
}

function templateCommand(name: string) {
  const template = fs.readFileSync(path.join(templates, name), "utf8");
  const frontmatter = template.match(/^---\n([\s\S]*?)\n---/m)?.[1];
  const command = frontmatter?.match(/^command:[ \t]*(.+)$/m)?.[1].trim();
  if (!command) throw new Error(`No command in template ${name}`);
  return command;
}

function fixture(tool: Tool, account = "work") {
  const home = temporaryHome();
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
    else if (name === "hooks.json") fs.writeFileSync(target, "{}");
    else fs.mkdirSync(target);
  }
  fs.writeFileSync(path.join(toolHome, defaults.credential), "default fixture only", { mode: 0o600 });
  fs.writeFileSync(path.join(bin, tool), `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args.join(" ").includes("auth status")) {
  console.log(JSON.stringify({ loggedIn: process.env.FIXTURE_LOGGED_OUT !== "1" }));
  process.exit(0);
}
if (args.includes("app-server")) {
  for await (const line of console) {
    const request = JSON.parse(line);
    if (request.method === "initialize") console.log(JSON.stringify({ id: request.id, result: {} }));
    if (request.method === "account/read") {
      const result = process.env.FIXTURE_LOGGED_OUT === "1" ? {} : { account: { type: "chatgpt" }, userId: "fixture-user" };
      console.log(JSON.stringify({ id: request.id, result }));
    }
  }
  process.exit(0);
}
console.log(JSON.stringify({
  args,
  claudeHome: process.env.CLAUDE_CONFIG_DIR,
  codexHome: process.env.CODEX_HOME,
  sqliteHome: process.env.CODEX_SQLITE_HOME,
  inheritedAuth: Boolean(process.env.ANTHROPIC_API_KEY || process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY),
  inheritedSelectors: Object.keys(process.env).filter((name) => [
    "ANTHROPIC_CUSTOM_HEADERS", "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDECODE", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "OPENAI_ORG", "OPENAI_PROJECT", "CODEX_BEARER_TOKEN",
  ].includes(name)).sort(),
}));
`, { mode: 0o700 });

  const extraEnv: Record<string, string> = {};

  function spawn(command: string[], cwd?: string) {
    return Bun.spawnSync(command, {
      cwd,
      env: {
        HOME: home,
        PATH: `${bin}:${process.env.PATH}`,
        ...(tool === "claude"
          ? {
            ANTHROPIC_API_KEY: "fixture",
            ...(account === "default" ? {} : { CLAUDE_CONFIG_DIR: toolHome }),
          }
          : { CODEX_HOME: toolHome, CODEX_SQLITE_HOME: "/ignored", OPENAI_API_KEY: "discarded fixture" }),
        ...extraEnv,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
  }

  function run(...args: string[]) {
    return spawn([process.execPath, script, tool, account, ...args]);
  }

  function login(content = "isolated fixture only", mode = 0o600) {
    fs.writeFileSync(path.join(profile, defaults.credential), content, { mode });
  }

  return { home, toolHome, profile, bin, defaults, extraEnv, login, run, spawn };
}

function worktreeFixture(home: string, spawn: ReturnType<typeof fixture>["spawn"]) {
  const main = path.join(home, "main checkout");
  const worktree = path.join(home, "worker checkout");
  const briefs = path.join(main, ".agents/briefs");
  function git(...args: string[]) {
    const result = spawn(["git", ...args], home);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  }
  git("init", "--quiet", main);
  git("-C", main, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "--allow-empty", "-m", "Initial commit");
  git("-C", main, "worktree", "add", "--quiet", "--detach", worktree);
  return { main, worktree, briefs, git };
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

  test.each([
    ["claude", "personal"], ["claude", "alt"], ["claude", "sprdh"], ["codex", "personal"],
  ] as const)("%s %s keeps a private login and forwards arguments idempotently", (tool, account) => {
    const { toolHome, profile, defaults, run } = fixture(tool, account);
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
        ? { args: ["--model", "a model", "a prompt"], claudeHome: profile, inheritedAuth: false, inheritedSelectors: [] }
        : { args: [...fileAuthArgs, "--model", "a model", "a prompt"], codexHome: profile, sqliteHome: toolHome, inheritedAuth: false, inheritedSelectors: [] });
      expect(fs.statSync(login).ino).toBe(originalLogin.ino);
      expect(fs.lstatSync(link).ino).toBe(originalLink.ino);
    }
  });

  test.each([
    ["missing state", undefined],
    ["missing key", '{"other":"private fixture"}'],
    ["false", '{"hasCompletedOnboarding":false,"other":"private fixture"}'],
    ["string true", '{"hasCompletedOnboarding":"true","other":"private fixture"}'],
    ["malformed state", '{"other":"private fixture"'],
  ])("refuses to start a Claude worker with %s", (_label, state) => {
    const { profile, extraEnv, login, run } = fixture("claude", "personal");
    expect(run().exitCode).toBe(1);
    login();
    if (state !== undefined) fs.writeFileSync(path.join(profile, ".claude.json"), state);
    extraEnv.AI_LAUNCH_WORKER = "1";

    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain(profile);
    expect(result.stderr.toString()).toContain("ai-launch claude personal");
    expect(result.stderr.toString()).not.toContain("private fixture");
  });

  test("lets a person start Claude to finish onboarding", () => {
    const { profile, login, run } = fixture("claude");
    expect(run().exitCode).toBe(1);
    login();
    fs.writeFileSync(path.join(profile, ".claude.json"), '{"hasCompletedOnboarding":false}');
    const result = run();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString()).args).toEqual([]);
  });

  test("Claude alt accepts a login folder that was linked by hand", () => {
    const { toolHome, profile, defaults, login, run } = fixture("claude", "alt");
    fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(profile), 0o700);
    for (const name of defaults.shared) fs.symlinkSync(path.join(toolHome, name), path.join(profile, name));
    for (const name of ["sessions", "plugins"]) fs.mkdirSync(path.join(profile, name));
    login();
    const entries = fs.readdirSync(profile).sort();
    const result = run("--model", "opus");
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual({
      args: ["--model", "opus"], claudeHome: profile, inheritedAuth: false, inheritedSelectors: [],
    });
    expect(fs.readdirSync(profile).sort()).toEqual(entries);
  });

  test("Claude default runs the native CLI without creating an account folder", () => {
    const { home, toolHome, run } = fixture("claude", "default");
    fs.rmdirSync(path.join(toolHome, "projects"));
    const result = run("--model", "opus");
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual({
      args: ["--model", "opus"], inheritedAuth: true, inheritedSelectors: [],
    });
    expect(fs.existsSync(path.join(home, ".local"))).toBe(false);
  });

  test("Claude default drops an inherited CLAUDE_CONFIG_DIR", () => {
    const { toolHome, extraEnv, run } = fixture("claude", "default");
    extraEnv.CLAUDE_CONFIG_DIR = path.join(toolHome, "other-account");
    const result = run();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString()).claudeHome).toBeUndefined();
  });

  test("Codex work ignores AI_LAUNCH_WORKER even with briefs present", () => {
    const { home, profile, toolHome, extraEnv, login, run, spawn } = fixture("codex");
    const { worktree, briefs } = worktreeFixture(home, spawn);
    fs.mkdirSync(briefs, { recursive: true });
    expect(run().exitCode).toBe(1);
    login();
    extraEnv.AI_LAUNCH_WORKER = "1";
    const result = spawn([process.execPath, script, "codex", "work", "--no-daemon", "Prompt"], worktree);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual({
      args: [...fileAuthArgs, "--no-daemon", "Prompt"], codexHome: profile, sqliteHome: toolHome,
      inheritedAuth: false, inheritedSelectors: [],
    });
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
      ...fileAuthArgs,
      "-c", `mcp_servers.first-server.env.CODEX_HOME=${JSON.stringify(profile)}`,
      "-c", `mcp_servers.first-server.env.NODE_REPL_TRUSTED_CODE_PATHS=${JSON.stringify(profile + ":/opt/node")}`,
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

  test.each([
    ["claude", ["ANTHROPIC_CUSTOM_HEADERS", "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDECODE", "CLAUDE_SECURESTORAGE_CONFIG_DIR"]],
    ["codex", ["OPENAI_ORG", "OPENAI_PROJECT", "CODEX_BEARER_TOKEN"]],
  ] as const)("%s drops inherited authentication and account selectors", (tool, names) => {
    const { extraEnv, login, run } = fixture(tool);
    expect(run().exitCode).toBe(1);
    login();
    for (const name of names) extraEnv[name] = "discarded fixture";
    const result = run();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString()).inheritedSelectors).toEqual([]);
  });

  test("allows Claude output limits and AWS profiles in the shared settings", () => {
    const { toolHome, defaults, login, run } = fixture("claude");
    fs.writeFileSync(path.join(toolHome, defaults.config), JSON.stringify({
      env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "2048", AWS_PROFILE: "default" },
    }));
    expect(run().exitCode).toBe(1);
    login();
    const result = run();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  });

  test("refuses an account selector in the Claude settings environment", () => {
    const { toolHome, defaults, run } = fixture("claude");
    fs.writeFileSync(path.join(toolHome, defaults.config), '{"env":{"ANTHROPIC_CUSTOM_HEADERS":"fixture"}}');
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("env.ANTHROPIC_CUSTOM_HEADERS");
  });

  test.each(["claude", "codex"] as const)("%s refuses to launch when native status reports a logged-out profile", (tool) => {
    const { extraEnv, login, run } = fixture(tool);
    expect(run().exitCode).toBe(1);
    login("{}");
    extraEnv.FIXTURE_LOGGED_OUT = "1";
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain(`No login for ${tool} work`);
  });

  test("rejects a hard link to the default login", () => {
    const { profile, toolHome, defaults, run } = fixture("claude");
    expect(run().exitCode).toBe(1);
    fs.linkSync(path.join(toolHome, defaults.credential), path.join(profile, defaults.credential));
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("Unexpected hard link");
  });

  test("rejects a login file readable by other users", () => {
    const { profile, defaults, login, run } = fixture("claude");
    expect(run().exitCode).toBe(1);
    login();
    fs.chmodSync(path.join(profile, defaults.credential), 0o644);
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("Expected a private, regular login file");
  });

  test("rejects local SQLite state in the Codex account folder", () => {
    const { profile, login, run } = fixture("codex");
    expect(run().exitCode).toBe(1);
    login();
    fs.writeFileSync(path.join(profile, "state_5.sqlite-wal"), "");
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("Expected Codex databases in the default home");
  });

  test.each(["claude", "codex"] as const)("%s requires the default transcript directory", (tool) => {
    const { toolHome, defaults, run } = fixture(tool);
    fs.rmdirSync(path.join(toolHome, defaults.history));
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("Expected an existing shared session directory");
  });

  test("rejects a non-private launcher root", () => {
    const { profile, login, run } = fixture("codex");
    expect(run().exitCode).toBe(1);
    login();
    const root = path.dirname(profile);
    fs.chmodSync(root, 0o755);
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(`Expected a private directory owned by the current user at ${root}`);
  });

  test("preserves internal links and rejects a nested link to the default plugins", () => {
    const { profile, toolHome, login, run } = fixture("claude");
    expect(run().exitCode).toBe(1);
    login();
    const ownDir = path.join(profile, "plugins", "cache");
    const sharedPlugins = path.join(toolHome, "plugins");
    fs.mkdirSync(ownDir, { recursive: true });
    fs.mkdirSync(sharedPlugins);
    fs.writeFileSync(path.join(ownDir, "local"), "");
    fs.symlinkSync("local", path.join(ownDir, "internal"));
    expect(run().exitCode).toBe(0);

    const external = path.join(ownDir, "external");
    fs.symlinkSync(sharedPlugins, external);
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(`Link leaves the account folder: ${external}`);
    fs.unlinkSync(external);
    expect(run().exitCode).toBe(0);
  });

  test("Codex's executable alias can point to Codex and cannot point to account state", () => {
    const { bin, profile, toolHome, defaults, login, run } = fixture("codex");
    expect(run().exitCode).toBe(1);
    login();
    const aliases = path.join(profile, "tmp/arg0-linux/codex-arg0test");
    fs.mkdirSync(aliases, { recursive: true });
    const alias = path.join(aliases, "apply_patch");
    fs.symlinkSync(path.join(bin, "codex"), alias);
    expect(run().exitCode).toBe(0);

    fs.unlinkSync(alias);
    fs.symlinkSync(path.join(toolHome, defaults.credential), alias);
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(`Link leaves the account folder: ${alias}`);
  }, 30_000); // Three launches took over Bun's 5 s limit under load.

  const helpers = ["apply_patch", "applypatch", "codex-linux-sandbox"];

  function staleArg0Fixture() {
    const codex = fixture("codex");
    expect(codex.run().exitCode).toBe(1);
    codex.login();
    const previousCodex = path.join(codex.bin, "old-codex");
    fs.copyFileSync(path.join(codex.bin, "codex"), previousCodex);
    const aliases = path.join(codex.profile, "tmp/arg0-linux/codex-arg0abc");
    const lock = path.join(aliases, ".lock");
    fs.mkdirSync(aliases, { recursive: true });
    fs.writeFileSync(lock, "");
    for (const name of helpers) fs.symlinkSync(previousCodex, path.join(aliases, name));
    return { ...codex, aliases, lock, previousCodex };
  }

  test("removes unlocked Codex arg0 helpers for an older executable before launch", () => {
    const { aliases, previousCodex, run } = staleArg0Fixture();
    const result = run();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(fs.existsSync(aliases)).toBe(false);
    expect(fs.existsSync(previousCodex)).toBe(true);
  });

  test("unlinks a stale Codex arg0 helper without traversing its target directory", () => {
    const { aliases, home, run } = staleArg0Fixture();
    const target = path.join(home, "outside");
    const helper = path.join(aliases, "apply_patch");
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "keep"), "keep this");
    fs.unlinkSync(helper);
    fs.symlinkSync(target, helper);
    const result = run();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(fs.existsSync(aliases)).toBe(false);
    expect(fs.readFileSync(path.join(target, "keep"), "utf8")).toBe("keep this");
  });

  test("preserves a replacement Codex arg0 directory after the inode check", () => {
    const { aliases, home, spawn } = staleArg0Fixture();
    const moved = path.join(home, "displaced-arg0");
    const retained = path.join(aliases, "apply_patch");
    const preload = path.join(home, "swap-arg0.ts");
    // Swap the name after reading its inode to exercise the race without relying on timing.
    fs.writeFileSync(preload, `import fs from "node:fs";
const lstat = fs.lstatSync;
fs.lstatSync = ((file, options) => {
  const stat = lstat(file, options);
  if (options?.bigint && stat?.isDirectory() && String(file).startsWith("/proc/self/fd/") &&
      String(file).endsWith(${JSON.stringify("/" + path.basename(aliases))})) {
    fs.lstatSync = lstat;
    fs.renameSync(${JSON.stringify(aliases)}, ${JSON.stringify(moved)});
    fs.mkdirSync(${JSON.stringify(aliases)});
    fs.writeFileSync(${JSON.stringify(retained)}, "keep this");
  }
  return stat;
}) as typeof fs.lstatSync;
`);
    const result = spawn([process.execPath, "--preload", preload, script, "codex", "work"]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(fs.readFileSync(retained, "utf8")).toBe("keep this");
    expect(fs.readdirSync(moved)).toEqual([]);
  });

  test("preserves a Codex arg0 directory before helpers are published", () => {
    const { aliases, previousCodex, run } = staleArg0Fixture();
    for (const name of helpers) fs.unlinkSync(path.join(aliases, name));

    const beforePublication = run();
    expect(beforePublication.exitCode, beforePublication.stderr.toString()).toBe(0);
    expect(fs.readdirSync(aliases)).toEqual([".lock"]);

    fs.symlinkSync(previousCodex, path.join(aliases, "apply_patch"));
    const afterPublication = run();
    expect(afterPublication.exitCode, afterPublication.stderr.toString()).toBe(0);
    expect(fs.existsSync(aliases)).toBe(false);
  });

  test("preserves Codex arg0 helpers while their lock is held", () => {
    const { aliases, lock, run } = staleArg0Fixture();
    const fd = fs.openSync(lock, "r+");
    try {
      const locker = Bun.spawnSync(["/usr/bin/flock", "-xn", "3"], { stdio: ["ignore", "ignore", "pipe", fd] });
      expect(locker.exitCode, locker.stderr.toString()).toBe(0);
      expectRefused(run, aliases + path.sep);
      expect(fs.readdirSync(aliases).sort()).toEqual([".lock", ...helpers]);
    } finally {
      fs.closeSync(fd);
    }
    const result = run();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(fs.existsSync(aliases)).toBe(false);
  });

  test("preserves an unlocked Codex arg0 directory with an extra file", () => {
    const { aliases, run } = staleArg0Fixture();
    const extra = path.join(aliases, "extra");
    fs.writeFileSync(extra, "keep this");
    expectRefused(run, aliases + path.sep);
    expect(fs.readFileSync(extra, "utf8")).toBe("keep this");
    fs.unlinkSync(extra);
    const result = run();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(fs.existsSync(aliases)).toBe(false);
  });

  test("preserves a directory named like a Codex arg0 helper", () => {
    const { aliases, run } = staleArg0Fixture();
    const helper = path.join(aliases, "apply_patch");
    fs.unlinkSync(helper);
    fs.mkdirSync(helper);
    const extra = path.join(helper, "extra");
    fs.writeFileSync(extra, "keep this");
    expectRefused(run, aliases + path.sep);
    expect(fs.readFileSync(extra, "utf8")).toBe("keep this");
  });

  test.each(["tmp", "tmp/arg0-linux", "tmp/arg0-linux/codex-arg0abc"])(
    "does not clean stale Codex arg0 helpers through a symlink at %s",
    (name) => {
      const { aliases, home, profile, run } = staleArg0Fixture();
      const link = path.join(profile, name);
      const moved = path.join(home, "moved");
      fs.renameSync(link, moved);
      fs.symlinkSync(moved, link);
      if (name === "tmp") {
        const result = run();
        expect(result.exitCode).toBe(1);
        expect(result.stderr.toString()).toContain(`Unexpected link at ${link}`);
      } else {
        expectRefused(run, link);
      }
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(fs.readdirSync(path.join(moved, path.relative(link, aliases))).sort()).toEqual([".lock", ...helpers]);
    },
  );

  test("does not use a symlink as a Codex arg0 lock", () => {
    const { aliases, lock, home, run } = staleArg0Fixture();
    const target = path.join(home, "outside-lock");
    fs.renameSync(lock, target);
    fs.symlinkSync(target, lock);
    expectRefused(run, aliases + path.sep);
    expect(fs.lstatSync(lock).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(target)).toBe(true);
  });

  test.each([
    "tmp/elsewhere/codex-arg0abc",
    "tmp/arg0-linux/nested/codex-arg0abc",
    "tmp/arg0-linux/codex-arg0abc-other",
  ])("refuses stale helper links in %s", (name) => {
    const { aliases, profile, run } = staleArg0Fixture();
    const moved = path.join(profile, name);
    fs.mkdirSync(path.dirname(moved), { recursive: true });
    fs.renameSync(aliases, moved);
    expectRefused(run, moved + path.sep);
    expect(fs.readdirSync(moved).sort()).toEqual([".lock", ...helpers]);
  });

  const bundledCodex = "/usr/lib/chatgpt/resources/codex";
  // Tests cannot create root-owned files, so system files stand in for the packaged binary.
  const rootExecutable = fs.realpathSync("/usr/bin/true");

  // The launcher has no setting for the bundled path, so tests run a copy with the constant replaced.
  function bundledFixture(bundled?: string, preload?: string) {
    const codex = fixture("codex");
    expect(codex.run().exitCode).toBe(1);
    codex.login();
    const aliases = path.join(codex.profile, "tmp/arg0-linux/codex-arg0test");
    fs.mkdirSync(aliases, { recursive: true });
    let launcher = script;
    if (bundled) {
      const source = fs.readFileSync(script, "utf8");
      expect(source.split(`"${bundledCodex}"`)).toHaveLength(2);
      launcher = path.join(codex.home, "ai-launch-copy.ts");
      fs.writeFileSync(launcher, source.replace(`"${bundledCodex}"`, () => JSON.stringify(bundled)));
    }
    const options = preload ? ["--preload", preload] : [];
    const launch = () => codex.spawn([process.execPath, ...options, launcher, "codex", "work"]);
    return { ...codex, aliases, launch };
  }

  function expectRefused(launch: ReturnType<typeof bundledFixture>["launch"], link: string) {
    const result = launch();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(`Link leaves the account folder: ${link}`);
  }

  test("accepts Codex helper links to the bundled and the PATH codex side by side", () => {
    const { aliases, bin, profile, launch } = bundledFixture(rootExecutable);
    const pathAliases = path.join(profile, "tmp/arg0-linux/codex-arg0other");
    fs.mkdirSync(pathAliases);
    for (const name of helpers) {
      fs.symlinkSync(rootExecutable, path.join(aliases, name));
      fs.symlinkSync(path.join(bin, "codex"), path.join(pathAliases, name));
    }
    const result = launch();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  });

  test.skipIf(!fs.existsSync(bundledCodex))("accepts helper links to the installed ChatGPT app's codex", () => {
    const { aliases, launch } = bundledFixture();
    for (const name of helpers) fs.symlinkSync(bundledCodex, path.join(aliases, name));
    const result = launch();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  });

  test.each([
    "tmp/arg0-linux/codex-arg0test/codex",
    "tmp/arg0-linux/codex-arg0test/nested/apply_patch",
    "tmp/arg0-linux/other/apply_patch",
    "tmp/apply_patch",
  ])("refuses a link to the bundled codex at %s", (name) => {
    const { profile, launch } = bundledFixture(rootExecutable);
    const link = path.join(profile, name);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(rootExecutable, link);
    expectRefused(launch, link);
  });

  test("refuses a helper link to any other root-owned executable", () => {
    const { aliases, launch } = bundledFixture(rootExecutable);
    const link = path.join(aliases, "apply_patch");
    fs.symlinkSync(fs.realpathSync("/usr/bin/env"), link);
    expectRefused(launch, link);
  });

  // A fake packaged install: a test-only preload reports this tree and its ancestors as root-owned.
  // Modes inside the tree stay real; ancestors such as /tmp are reported as not writable by others.
  function packagedFixture() {
    const root = fs.realpathSync(temporaryHome());
    const resources = path.join(root, "chatgpt/resources");
    const bundled = path.join(resources, "codex");
    fs.mkdirSync(resources, { recursive: true });
    fs.writeFileSync(bundled, "#!/bin/sh\n");
    for (const entry of [root, path.dirname(resources), resources, bundled]) fs.chmodSync(entry, 0o755);

    function preload(userOwned?: string) {
      // Fixed so the case stays non-root when the tests themselves run as root.
      const nonRootUid = 65534;
      const file = path.join(root, "fake-owner.ts");
      fs.writeFileSync(file, `import fs from "node:fs";
const root = ${JSON.stringify(root)};
const lstat = fs.lstatSync;
fs.lstatSync = ((file, options) => {
  const stat = lstat(file, options);
  const name = String(file);
  const above = name === "/" || root.startsWith(name + "/");
  if (stat && (above || name === root || name.startsWith(root + "/"))) {
    const uid = name === ${JSON.stringify(userOwned ?? "")} ? ${nonRootUid} : 0;
    Object.defineProperty(stat, "uid", { value: uid });
    if (above) Object.defineProperty(stat, "mode", { value: Number(stat.mode) & ~0o022 });
  }
  return stat;
}) as typeof fs.lstatSync;
`);
      return file;
    }

    function launcher(userOwned?: string) {
      const codex = bundledFixture(bundled, preload(userOwned));
      const link = path.join(codex.aliases, "apply_patch");
      fs.symlinkSync(bundled, link);
      return { ...codex, link };
    }

    return { root, resources, bundled, launcher };
  }

  test("accepts a bundled codex that only root can change", () => {
    const { launch } = packagedFixture().launcher();
    const result = launch();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  });

  test.each([
    ["the file is group-writable", "chatgpt/resources/codex", 0o775],
    ["the file is other-writable", "chatgpt/resources/codex", 0o757],
    ["its folder is group-writable", "chatgpt/resources", 0o775],
    ["a higher folder is other-writable", "chatgpt", 0o757],
  ])("refuses a bundled codex when %s", (_, name, mode) => {
    const packaged = packagedFixture();
    fs.chmodSync(path.join(packaged.root, name), mode);
    const { launch, link } = packaged.launcher();
    expectRefused(launch, link);
  });

  test.each([
    ["file", "chatgpt/resources/codex"],
    ["folder", "chatgpt/resources"],
    ["higher folder", "chatgpt"],
  ])("refuses a bundled codex when the %s is not owned by root", (_, name) => {
    const packaged = packagedFixture();
    const { launch, link } = packaged.launcher(path.join(packaged.root, name));
    expectRefused(launch, link);
  });

  test.each(["PATH codex", "bundled codex", "bundled path linking to the PATH codex"])(
    "refuses a helper link that goes through another link to the %s",
    (destination) => {
      const linked = destination === "bundled path linking to the PATH codex";
      const bundled = linked ? path.join(fs.realpathSync(temporaryHome()), "codex") : rootExecutable;
      const { aliases, bin, home, launch } = bundledFixture(bundled);
      if (linked) fs.symlinkSync(path.join(bin, "codex"), bundled);
      const hop = path.join(home, "hop");
      fs.symlinkSync(destination === "PATH codex" ? path.join(bin, "codex") : bundled, hop);
      const link = path.join(aliases, "apply_patch");
      fs.symlinkSync(hop, link);
      expectRefused(launch, link);
    },
  );

  test("refuses a helper link that hides a linked folder behind ..", () => {
    const { aliases, bin, home, launch } = bundledFixture(rootExecutable);
    fs.mkdirSync(path.join(home, "other"));
    fs.symlinkSync(path.join(home, "other"), path.join(home, "hop"));
    const link = path.join(aliases, "apply_patch");
    // Normalized as text this is the PATH codex, but the kernel follows "hop" first.
    fs.symlinkSync(`${home}/hop/../${path.basename(bin)}/codex`, link);
    expectRefused(launch, link);
  });

  test("accepts a relative helper link that points directly at the PATH codex", () => {
    const { aliases, bin, launch } = bundledFixture(rootExecutable);
    const target = fs.realpathSync(path.join(bin, "codex"));
    fs.symlinkSync(path.relative(fs.realpathSync(aliases), target), path.join(aliases, "apply_patch"));
    const result = launch();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  });

  test.each(["absolute", "relative"])("refuses a helper link (%s) naming a bundled path that links to the PATH codex", (spelling) => {
    const bundled = path.join(fs.realpathSync(temporaryHome()), "codex");
    const { aliases, bin, launch } = bundledFixture(bundled);
    fs.symlinkSync(path.join(bin, "codex"), bundled);
    const link = path.join(aliases, "apply_patch");
    fs.symlinkSync(spelling === "absolute" ? bundled : path.relative(fs.realpathSync(aliases), bundled), link);
    expectRefused(launch, link);
  });

  test("applies only the bundled guard when the PATH codex is at the bundled path", () => {
    const bundled = path.join(fs.realpathSync(temporaryHome()), "codex");
    const { aliases, bin, extraEnv, launch } = bundledFixture(bundled);
    fs.copyFileSync(path.join(bin, "codex"), bundled);
    // Writable by others, so the guard refuses it whoever runs the tests.
    fs.chmodSync(bundled, 0o757);
    extraEnv.PATH = `${path.dirname(bundled)}:${process.env.PATH}`;
    const link = path.join(aliases, "apply_patch");
    fs.symlinkSync(bundled, link);
    expectRefused(launch, link);
  });

  test("refuses a root-owned bundled codex that is not executable", () => {
    const bundled = fs.realpathSync("/etc/passwd");
    const { aliases, launch } = bundledFixture(bundled);
    const link = path.join(aliases, "apply_patch");
    fs.symlinkSync(bundled, link);
    expectRefused(launch, link);
  });

  test("prints a safe move command when a late default source conflicts with a real directory", () => {
    const { profile, toolHome, login, run } = fixture("claude");
    const defaultHooks = path.join(toolHome, "hooks");
    const workHooks = path.join(profile, "hooks");
    fs.rmdirSync(defaultHooks);
    expect(run().exitCode).toBe(1);
    login();
    fs.mkdirSync(workHooks);
    fs.mkdirSync(defaultHooks);
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(
      `mv -n -- '${workHooks}' '${profile}-hooks.backup'`,
    );
    expect(fs.lstatSync(workHooks).isDirectory()).toBe(true);
  });

  test("refuses an author file that is a hard link to the credential file", () => {
    const { toolHome, defaults, run } = fixture("codex");
    fs.rmSync(path.join(toolHome, "hooks.json"));
    fs.linkSync(path.join(toolHome, defaults.credential), path.join(toolHome, "hooks.json"));
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("Refusing to share");
    expect(result.stderr.toString()).toContain("hooks.json");
  });

  test("refuses an author file with more than one hard link", () => {
    const { toolHome, home, run } = fixture("codex");
    fs.linkSync(path.join(toolHome, "hooks.json"), path.join(home, "other-name"));
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("Refusing to share");
  });

  test("prints a removal command for a dangling approved optional link", () => {
    const { profile, toolHome, login, run } = fixture("claude");
    expect(run().exitCode).toBe(1);
    login();
    fs.rmdirSync(path.join(toolHome, "hooks"));
    const link = path.join(profile, "hooks");
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(`rm -- '${link}'`);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  test.each([
    ['[mcp_servers.example]\ncommand = "example"\nenv_vars = ["EXAMPLE_TOKEN"]', 'mcp_servers.example.env_vars'],
    ['[shell_environment_policy.set]\nOPENAI_PROJECT = "fixture"', 'shell_environment_policy.set.OPENAI_PROJECT'],
    ['[mcp_servers."bad.name"]\ncommand = "example"\n[mcp_servers."bad.name".env]\nCODEX_HOME = "fixture"', 'invalid override key'],
  ])("rejects an unsafe Codex config field %s", (content, field) => {
    const { toolHome, defaults, run } = fixture("codex");
    fs.writeFileSync(path.join(toolHome, defaults.config), content);
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(field);
  });

  test("allows trusted service code paths and rejects trusted service state paths", () => {
    const { toolHome, defaults, login, run } = fixture("codex");
    const config = path.join(toolHome, defaults.config);
    function setTrustedService(servicePath: string) {
      fs.writeFileSync(config, [
        '[mcp_servers.example]',
        'command = "example"',
        '[mcp_servers.example.env]',
        `NODE_REPL_TRUSTED_SERVICES = ${JSON.stringify(JSON.stringify({ example: servicePath }))}`,
      ].join("\n"));
    }
    setTrustedService(path.join(toolHome, "plugins/cache/example/service.mjs"));
    expect(run().exitCode).toBe(1);
    login();
    expect(run().exitCode).toBe(0);
    setTrustedService(path.join(toolHome, "auth.json"));
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("mcp_servers.example.env.NODE_REPL_TRUSTED_SERVICES");
  });

  test.each([
    ["claude", "../work"], ["codex", "alt"], ["codex", "sprdh"], ["codex", "default"],
  ] as const)("rejects the unapproved account %s %s before creating a folder", (tool, account) => {
    const { home, run } = fixture(tool, account);
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("ai-launch claude <default|personal|work|alt|sprdh>");
    expect(result.stderr.toString()).toContain("ai-launch codex <personal|work>");
    expect(fs.existsSync(path.join(home, ".local"))).toBe(false);
  });
});

describe("Herdr Core worker templates", () => {
  test.each(["implementer-claude.md", "reviewer.md"])("%s shares only the main checkout's briefs with Claude", (name) => {
    const reviewer = name === "reviewer.md";
    const { home, bin, profile, extraEnv, login, run, spawn } = fixture("claude", reviewer ? "default" : "work");
    const { main, worktree, briefs, git } = worktreeFixture(home, spawn);
    const command = templateCommand(name);
    fs.symlinkSync(script, path.join(bin, "ai-launch"));

    if (!reviewer) {
      expect(run().exitCode).toBe(1);
      login();
    }
    const onboardingFolder = reviewer ? home : profile;
    const blocked = spawn(["/bin/sh", "-c", command], worktree);
    expect(blocked.exitCode).toBe(1);
    expect(blocked.stderr.toString()).toContain(onboardingFolder);
    expect(blocked.stderr.toString()).toContain(`ai-launch claude ${reviewer ? "default" : "work"}`);
    fs.writeFileSync(path.join(onboardingFolder, ".claude.json"), '{"hasCompletedOnboarding":true}');

    function launch(cwd: string) {
      const result = spawn(["/bin/sh", "-c", command], cwd);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(result.stderr.toString()).toBe("");
      return JSON.parse(result.stdout.toString());
    }
    expect(launch(home).args).not.toContain("--add-dir");
    expect(launch(worktree).args).not.toContain("--add-dir");

    fs.mkdirSync(briefs, { recursive: true });
    const { args, claudeHome } = launch(worktree);
    expect(claudeHome).toBe(reviewer ? undefined : profile);
    expect(args.filter((arg: string) => arg === "--add-dir")).toHaveLength(1);
    expect(args[args.indexOf("--add-dir") + 1]).toBe(briefs);
    if (reviewer) {
      expect(fs.existsSync(profile)).toBe(false);
      expect(args[args.indexOf("--disallowedTools") + 1]).toBe("Edit Write NotebookEdit");
      expect(args[args.indexOf("--allowedTools") + 1]).toBe(
        "Read Grep Glob Bash(git diff:*) Bash(git log:*) Bash(git show:*) Bash(git status:*) Bash(hc send:*)",
      );
      const bare = path.join(home, "bare.git");
      const bareWorktree = path.join(home, "bare worktree");
      fs.mkdirSync(path.join(home, ".agents/briefs"), { recursive: true });
      git("clone", "--quiet", "--bare", main, bare);
      git("-C", bare, "worktree", "add", "--quiet", "--detach", bareWorktree);
      expect(launch(bareWorktree).args).not.toContain("--add-dir");
    } else {
      const personalArgs = [process.execPath, script, "claude", "work"];
      const interactive = spawn([...personalArgs, "Prompt"], worktree);
      expect(interactive.exitCode, interactive.stderr.toString()).toBe(0);
      expect(JSON.parse(interactive.stdout.toString()).args).toEqual(["Prompt"]);

      extraEnv.AI_LAUNCH_WORKER = "1";
      const worker = spawn([...personalArgs, "--", "Prompt"], worktree);
      expect(worker.exitCode, worker.stderr.toString()).toBe(0);
      expect(JSON.parse(worker.stdout.toString()).args).toEqual(["--add-dir", briefs, "--", "Prompt"]);
    }
  });

  test.skipIf(!zsh)("zsh login PATH prepends worker directories and finds template launcher stubs", () => {
    const home = temporaryHome();
    const localBin = path.join(home, ".local/bin");
    const shims = path.join(home, ".local/share/mise/shims");
    const basePath = "/usr/bin:/bin";
    fs.copyFileSync(path.resolve(import.meta.dir, "../zshenv/.zshenv"), path.join(home, ".zshenv"));
    function loginPath(PATH: string, command = 'print -r -- "$PATH"') {
      const result = Bun.spawnSync([zsh!, "-lc", command], { env: { HOME: home, ZDOTDIR: home, PATH } });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return result.stdout.toString().trimEnd();
    }
    const workerPath = loginPath(basePath);
    expect(workerPath.split(":").slice(0, 4)).toEqual([localBin, shims, ...basePath.split(":")]);
    expect(loginPath(`${shims}:${localBin}:${workerPath}:${localBin}`)).toBe(workerPath);
    expect(loginPath(basePath, 'PATH="$PATH:$PATH"; print -r -- "$PATH"')).toBe(workerPath);

    fs.mkdirSync(localBin, { recursive: true });
    fs.mkdirSync(shims, { recursive: true });
    for (const name of ["agy", "ai-launch", "claude", "codex", "cmd", "pi"]) {
      fs.writeFileSync(path.join(localBin, name), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    }
    fs.writeFileSync(path.join(shims, "bun"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    expect(Bun.which("bun", { PATH: workerPath })).toBe(path.join(shims, "bun"));

    for (const name of fs.readdirSync(templates).filter((entry) => entry.endsWith(".md"))) {
      const [first, ...args] = templateCommand(name).split(/\s+/);
      expect(Bun.which(first, { PATH: workerPath }), name).not.toBeNull();
      if (first === "env") {
        const wrapped = args.find((arg) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg));
        expect(wrapped, name).toBeDefined();
        expect(Bun.which(wrapped!, { PATH: workerPath }), name).not.toBeNull();
      }
    }
  });
});
