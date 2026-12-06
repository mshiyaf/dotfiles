import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dir, "../scripts/.local/bin/ai-launch");
const herdrConfig = path.resolve(import.meta.dir, "../herdr-core/.config");
const templates = path.join(herdrConfig, "herdr-core/templates");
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
          ? { CLAUDE_CONFIG_DIR: toolHome, ANTHROPIC_API_KEY: "discarded fixture" }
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

  test("rejects unapproved profile names before creating a folder", () => {
    const { home, run } = fixture("claude", "../work");
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("<personal|work>");
    expect(fs.existsSync(path.join(home, ".local"))).toBe(false);
  });
});

describe("Herdr Core worker templates", () => {
  test.each(["implementer-claude.md", "reviewer.md"])("%s shares only the main checkout's briefs with Claude", (name) => {
    const { home, bin, profile, toolHome, extraEnv, login, run, spawn } = fixture("claude");
    const main = path.join(home, "main checkout");
    const worktree = path.join(home, "worker checkout");
    const briefs = path.join(main, ".agents/briefs");
    const command = templateCommand(name);
    const reviewer = name === "reviewer.md";
    fs.symlinkSync(script, path.join(bin, "ai-launch"));
    function git(...args: string[]) {
      const result = spawn(["git", ...args], home);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
    }
    git("init", "--quiet", main);
    git("-C", main, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
      "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "--allow-empty", "-m", "Initial commit");
    git("-C", main, "worktree", "add", "--quiet", "--detach", worktree);

    if (!reviewer) {
      expect(run().exitCode).toBe(1);
      login();
      const blocked = spawn(["/bin/sh", "-c", command], worktree);
      expect(blocked.exitCode).toBe(1);
      fs.writeFileSync(path.join(profile, ".claude.json"), '{"hasCompletedOnboarding":true}');
    }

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
    expect(claudeHome).toBe(reviewer ? toolHome : profile);
    expect(args.filter((arg: string) => arg === "--add-dir")).toHaveLength(1);
    expect(args[args.indexOf("--add-dir") + 1]).toBe(briefs);
    if (reviewer) {
      expect(fs.existsSync(profile)).toBe(false);
      expect(args[args.indexOf("--disallowedTools") + 1]).toBe("Edit Write NotebookEdit");
      expect(args[args.indexOf("--allowedTools") + 1]).toBe(
        "Read Grep Glob Bash(git diff:*) Bash(git log:*) Bash(git show:*) Bash(git status:*) Bash(hc send:*)",
      );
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

  test("the systemd PATH resolves every template command and the Bun shebang", () => {
    const home = temporaryHome();
    const localBin = path.join(home, ".local/bin");
    const shims = path.join(home, ".local/share/mise/shims");
    const basePath = "/usr/bin:/bin";
    const config = fs.readFileSync(path.join(herdrConfig, "environment.d/50-herdr-core-path.conf"), "utf8");
    const workerPath = config.match(/^PATH=(.+)$/m)?.[1]
      .replaceAll("${HOME}", home)
      .replaceAll("${PATH}", basePath);
    expect(workerPath).toBe(`${localBin}:${shims}:${basePath}`);

    fs.mkdirSync(localBin, { recursive: true });
    fs.mkdirSync(shims, { recursive: true });
    for (const name of ["ai-launch", "claude", "codex"]) {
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
