import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dir, "../scripts/.local/bin/ai-branch-name");
const temporaryDirectories: string[] = [];
const systemTools = ["bash", "tr", "sed", "cut", "awk", "timeout", "sleep"];

function executable(name: string) {
  const location = Bun.which(name);
  if (!location) throw new Error(`Required system tool not found: ${name}`);
  return location;
}

const bash = executable("bash");
const jq = Bun.which("jq");
const toolPaths = Object.fromEntries(systemTools.map((name) => [name, executable(name)]));

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function prompt(task: string) {
  return [
    "Generate exactly ONE git branch name for this task.",
    "Rules: lowercase, hyphen-separated words; add a conventional prefix",
    "(feat/ fix/ chore/ refactor/ docs/) only if clearly implied; keep it short.",
    "Output ONLY the branch name on a single line - no quotes, no explanation.",
    `Task: ${task}`,
  ].join("\n");
}

type StubOptions = {
  reply?: string;
  exitCode?: number;
  sleepSeconds?: number;
};

type RunResult = {
  exitCode: number;
  stdout: Buffer;
  stderr: Buffer;
};

function expectBranch(result: RunResult, expected: string) {
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString()).toBe(`${expected}\n`);
  expect(result.stderr.toString()).toBe("");
}

function fixture({ includeJq = true }: { includeJq?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-branch-name-test-"));
  temporaryDirectories.push(root);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const system = path.join(root, "system");
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  fs.mkdirSync(system);
  const availableTools = includeJq && jq ? { ...toolPaths, jq } : toolPaths;
  for (const [name, target] of Object.entries(availableTools)) {
    fs.symlinkSync(target, path.join(system, name));
  }

  const environment = {
    HOME: home,
    PATH: `${bin}:${system}`,
    LC_ALL: "C",
  };
  const extraEnv: Record<string, string> = {};

  function run(...args: string[]) {
    return Bun.spawnSync([bash, script, ...args], {
      cwd: root,
      env: { ...environment, ...extraEnv },
      stdout: "pipe",
      stderr: "pipe",
    });
  }

  function stub(name: string, options: StubOptions = {}) {
    const reply = options.reply ?? "feat/stub-output\n";
    const exitCode = options.exitCode ?? 0;
    const argumentsFile = path.join(root, `${name}-arguments`);
    const lines = [
      "#!/bin/sh",
      `printf '%s\\n' "$@" > ${shellQuote(argumentsFile)}`,
    ];
    if (options.sleepSeconds) lines.push(`sleep ${options.sleepSeconds}`);
    lines.push(`printf '%s' ${shellQuote(reply)}`, `exit ${exitCode}`, "");
    fs.writeFileSync(path.join(bin, name), lines.join("\n"), { mode: 0o700 });
    return argumentsFile;
  }

  return { home, bin, extraEnv, run, stub };
}

function expectArguments(argumentsFile: string, expected: string[]) {
  expect(fs.readFileSync(argumentsFile, "utf8")).toBe(`${expected.join("\n")}\n`);
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("ai-branch-name", () => {
  test("exits 2 with a stderr message when no task is given", () => {
    const { run } = fixture();
    const result = run();
    expect(result.exitCode).toBe(2);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toBe("ai-branch-name: no task given\n");
  });

  test("exits 2 with a stderr message for an unknown flag", () => {
    const { run } = fixture();
    const result = run("--unknown");
    expect(result.exitCode).toBe(2);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toBe("ai-branch-name: unknown flag: --unknown\n");
  });

  test("WT_AI_ENGINE selects the engine", () => {
    const { extraEnv, run, stub } = fixture();
    const argumentsFile = stub("claude", { reply: "feat/from-environment\n" });
    extraEnv.WT_AI_ENGINE = "claude";
    expectBranch(run("Environment Selection"), "feat/from-environment");
    expect(fs.existsSync(argumentsFile)).toBe(true);
  });

  test("--engine selects the engine", () => {
    const { run, stub } = fixture();
    const argumentsFile = stub("codex", { reply: "feat/from-flag\n" });
    expectBranch(run("--engine", "codex", "Flag Selection"), "feat/from-flag");
    expect(fs.existsSync(argumentsFile)).toBe(true);
  });

  test("--engine takes precedence over WT_AI_ENGINE", () => {
    const { extraEnv, run, stub } = fixture();
    const selectedArguments = stub("codex", { reply: "feat/flag-wins\n" });
    const otherArguments = stub("claude", { reply: "feat/environment-loses\n" });
    extraEnv.WT_AI_ENGINE = "claude";
    expectBranch(run("--engine", "codex", "Flag Priority"), "feat/flag-wins");
    expect(fs.existsSync(selectedArguments)).toBe(true);
    expect(fs.existsSync(otherArguments)).toBe(false);
  });

  test.each([
    { scenario: "the last non-empty line after a preamble", reply: "ignored preamble\n\nfinal-branch\n\n", expected: "final-branch" },
    { scenario: "a lowercase branch: prefix", reply: "branch: feature-name\n", expected: "feature-name" },
    { scenario: "a lowercase branch= prefix", reply: "branch=feature-name\n", expected: "feature-name" },
    { scenario: "backticks", reply: "`feature-name`\n", expected: "feature-name" },
    { scenario: "double quotes", reply: '"feature-name"\n', expected: "feature-name" },
    { scenario: "single quotes", reply: "'feature-name'\n", expected: "feature-name" },
    { scenario: "uppercase", reply: "FEATURE-NAME\n", expected: "feature-name" },
    { scenario: "spaces", reply: "feature name here\n", expected: "feature-name-here" },
    { scenario: "underscores", reply: "feature_name_here\n", expected: "feature-name-here" },
    { scenario: "a feat/ prefix", reply: "feat/feature-name\n", expected: "feat/feature-name" },
  ])("cleans $scenario in an engine reply", ({ reply, expected }) => {
    const { run, stub } = fixture();
    stub("opencode", { reply });
    expectBranch(run("Clean Reply"), expected);
  });

  test("cuts a cleaned engine reply to 50 characters", () => {
    const { run, stub } = fixture();
    stub("opencode", { reply: `${"A".repeat(60)}\n` });
    expectBranch(run("Long Reply"), "a".repeat(50));
  });

  test.each([
    { scenario: "the engine is missing", createStub: false, reply: "", exitCode: 0, sleepSeconds: 0 },
    { scenario: "the engine exits non-zero", createStub: true, reply: "feat/ignored\n", exitCode: 9, sleepSeconds: 0 },
    { scenario: "the engine prints nothing", createStub: true, reply: "", exitCode: 0, sleepSeconds: 0 },
    { scenario: "the engine prints only junk", createStub: true, reply: "*** !!! ???\n", exitCode: 0, sleepSeconds: 0 },
    { scenario: "the engine times out", createStub: true, reply: "feat/too-late\n", exitCode: 0, sleepSeconds: 2 },
  ])("falls back to the task slug when $scenario", ({ createStub, reply, exitCode, sleepSeconds }) => {
    const { extraEnv, run, stub } = fixture();
    extraEnv.WT_AI_TIMEOUT = "1";
    if (createStub) stub("opencode", { reply, exitCode, sleepSeconds });
    expectBranch(run("--engine", "opencode", "Fix Login Bug"), "fix-login-bug");
  });

  test.each([
    { scenario: "lowercase and punctuation removal", args: ["Fix, LOGIN!!!"], expected: "fix-login" },
    { scenario: "dash collapsing", args: ["One___Two------Three"], expected: "one-two-three" },
    { scenario: "leading and trailing dash and slash trimming", args: ["--", "---///Fix Login///---"], expected: "fix-login" },
    { scenario: "the six-word limit", args: ["One Two Three Four Five Six Seven Eight"], expected: "one-two-three-four-five-six" },
    { scenario: "a task with no slug characters", args: ["!!! ???"], expected: "task" },
  ])("slug fallback handles $scenario", ({ args, expected }) => {
    const { extraEnv, run } = fixture();
    extraEnv.WT_AI_ENGINE = "unknown-slug-engine";
    expectBranch(run(...args), expected);
  });

  test("cuts a fallback slug to 50 characters", () => {
    const { extraEnv, run } = fixture();
    extraEnv.WT_AI_ENGINE = "unknown-slug-engine";
    expectBranch(run("A".repeat(60)), "a".repeat(50));
  });

  test("an unknown engine falls back without calling the default engine", () => {
    const { run, stub } = fixture();
    const defaultArguments = stub("opencode", { reply: "feat/must-not-run\n" });
    expectBranch(run("--engine", "not-an-engine", "Unknown Engine"), "unknown-engine");
    expect(fs.existsSync(defaultArguments)).toBe(false);
  });

  test.skipIf(!jq)("opencode receives the configured small_model and full prompt", () => {
    const { home, run, stub } = fixture();
    const config = path.join(home, ".config/opencode/opencode.json");
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, JSON.stringify({ small_model: "fixture/small-model" }));
    const argumentsFile = stub("opencode", { reply: "feat/configured-model\n" });
    const task = "Configured Model";

    expectBranch(run("--engine", "opencode", task), "feat/configured-model");
    expectArguments(argumentsFile, ["run", prompt(task), "--model", "fixture/small-model"]);
  });

  test("opencode defaults to the documented model when its config is missing", () => {
    const { run, stub } = fixture();
    const argumentsFile = stub("opencode", { reply: "feat/default-model\n" });
    const task = "Default Model";

    expectBranch(run(task), "feat/default-model");
    expectArguments(argumentsFile, ["run", prompt(task), "--model", "openai/gpt-5.4-nano"]);
  });

  test.skipIf(!jq)("opencode defaults to the documented model when config omits small_model", () => {
    const { home, run, stub } = fixture();
    const config = path.join(home, ".config/opencode/opencode.json");
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, JSON.stringify({ other_model: "fixture/other-model" }));
    const argumentsFile = stub("opencode", { reply: "feat/default-without-small-model\n" });
    const task = "Config Without Small Model";

    expectBranch(run(task), "feat/default-without-small-model");
    expectArguments(argumentsFile, ["run", prompt(task), "--model", "openai/gpt-5.4-nano"]);
  });

  test("opencode defaults to the documented model when jq is missing from PATH", () => {
    const { home, run, stub } = fixture({ includeJq: false });
    const config = path.join(home, ".config/opencode/opencode.json");
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, JSON.stringify({ small_model: "fixture/must-not-be-read" }));
    const argumentsFile = stub("opencode", { reply: "feat/default-without-jq\n" });
    const task = "Missing Jq";

    expectBranch(run(task), "feat/default-without-jq");
    expectArguments(argumentsFile, ["run", prompt(task), "--model", "openai/gpt-5.4-nano"]);
  });

  const argumentTask = "Inspect CLI Arguments";
  const argumentPrompt = prompt(argumentTask);

  test.each([
    {
      engine: "claude",
      binary: "claude",
      expected: ["-p", argumentPrompt, "--model", "claude-haiku-4-5", "--output-format", "text"],
    },
    { engine: "codex", binary: "codex", expected: ["exec", argumentPrompt] },
    {
      engine: "amp",
      binary: "amp",
      expected: ["--no-notifications", "-m", "low", "-x", argumentPrompt],
    },
    {
      engine: "antigravity",
      binary: "agy",
      expected: ["--model", "gemini-3.8-flash-high", "-p", argumentPrompt],
    },
    {
      engine: "agy",
      binary: "agy",
      expected: ["--model", "gemini-3.8-flash-high", "-p", argumentPrompt],
    },
  ])("$engine receives the script's exact arguments", ({ engine, binary, expected }) => {
    const { run, stub } = fixture();
    const argumentsFile = stub(binary, { reply: "feat/exact-arguments\n" });
    expectBranch(run("--engine", engine, argumentTask), "feat/exact-arguments");
    expectArguments(argumentsFile, expected);
  });

  test("agy falls back to an antigravity executable when agy is missing", () => {
    const { run, stub } = fixture();
    const argumentsFile = stub("antigravity", { reply: "feat/antigravity-fallback\n" });
    const task = "Antigravity Fallback";

    expectBranch(run("--engine", "agy", task), "feat/antigravity-fallback");
    expectArguments(argumentsFile, ["--model", "gemini-3.8-flash-high", "-p", prompt(task)]);
  });
});
