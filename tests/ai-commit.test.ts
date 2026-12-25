import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dir, "../scripts/.local/bin/ai-commit");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], {
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

function setup(options: { stub?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-commit-test-"));
  roots.push(root);
  const bin = path.join(root, "bin");
  const work = path.join(root, "work");
  fs.mkdirSync(bin);
  fs.mkdirSync(work);
  for (const tool of ["bash", "python3", "git", "mktemp", "rm", "cat", "cp", "env"]) {
    // Prefer system binaries: mise shims do not work from an isolated PATH.
    const found = fs.existsSync(`/usr/bin/${tool}`) ? `/usr/bin/${tool}` : Bun.which(tool);
    if (found) fs.symlinkSync(found, path.join(bin, tool));
  }
  if (options.stub !== false) {
    // Records every argument and saves the context from stdin, then exits 0.
    fs.writeFileSync(
      path.join(bin, "claude"),
      `#!/bin/bash\nfor a in "$@"; do printf '%s\\n---\\n' "$a" >> "${root}/args"; done\ncat > "${root}/context"\n`,
      { mode: 0o755 },
    );
  }
  return { root, bin, work };
}

function repo(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
}

function run(env: { root: string; bin: string; work: string }, extra: Record<string, string> = {}) {
  return Bun.spawnSync([script], {
    cwd: env.work,
    env: { PATH: env.bin, HOME: env.root, TMPDIR: env.root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...extra },
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("ai-commit", () => {
  test("sends the staged diff to Claude on the default small model", () => {
    const env = setup();
    repo(env.work);
    fs.writeFileSync(path.join(env.work, "a.txt"), "hello staged\n");
    git(env.work, "add", "a.txt");

    const result = run(env);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const args = fs.readFileSync(path.join(env.root, "args"), "utf8").split("\n---\n");
    expect(args.slice(0, 3)).toEqual(["-p", "--model", "haiku"]);
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(args[args.indexOf("--tools") + 1]).toBe("Bash");
    expect(args[args.indexOf("--") + 1]).toContain("Never push");
    const context = fs.readFileSync(path.join(env.root, "context"), "utf8");
    expect(context).toContain("## Repository: .");
    expect(context).toContain("+hello staged");
  });

  test("AI_COMMIT_MODEL overrides the model", () => {
    const env = setup();
    repo(env.work);
    fs.writeFileSync(path.join(env.work, "a.txt"), "x\n");
    git(env.work, "add", "a.txt");

    const result = run(env, { AI_COMMIT_MODEL: "sonnet" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const args = fs.readFileSync(path.join(env.root, "args"), "utf8").split("\n---\n");
    expect(args[2]).toBe("sonnet");
  });

  test("includes child repositories with staged changes", () => {
    const env = setup();
    repo(path.join(env.work, "child"));
    fs.writeFileSync(path.join(env.work, "child", "b.txt"), "child change\n");
    git(path.join(env.work, "child"), "add", "b.txt");

    const result = run(env);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const context = fs.readFileSync(path.join(env.root, "context"), "utf8");
    expect(context).toContain("## Repository: child");
    expect(context).toContain("+child change");
    const args = fs.readFileSync(path.join(env.root, "args"), "utf8").split("\n---\n");
    expect(args).toContain("Bash(git -C child commit *)");
    expect(args.filter((arg) => arg.startsWith("Bash(git -C *"))).toEqual([]);
  });

  test("does not call claude when nothing is staged", () => {
    const env = setup();
    repo(env.work);
    fs.writeFileSync(path.join(env.work, "a.txt"), "unstaged\n");

    const result = run(env);
    expect(result.exitCode).toBe(3);
    expect(result.stderr.toString()).toContain("nothing is staged");
    expect(fs.existsSync(path.join(env.root, "args"))).toBe(false);
  });

  test("does not call claude outside a git repository", () => {
    const env = setup();
    const result = run(env);
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain("no git repository");
    expect(fs.existsSync(path.join(env.root, "args"))).toBe(false);
  });

  test("fails clearly when claude is missing", () => {
    const env = setup({ stub: false });
    repo(env.work);
    const result = run(env);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("claude is not installed");
  });

  test("refuses to send a staged secret file to the model", () => {
    const env = setup();
    repo(env.work);
    fs.writeFileSync(path.join(env.work, ".env"), "TOKEN=abc\n");
    git(env.work, "add", ".env");

    const result = run(env);
    expect(result.exitCode).toBe(5);
    expect(result.stderr.toString()).toContain("refusing to send staged secrets");
    expect(result.stderr.toString()).toContain(".env");
    expect(fs.existsSync(path.join(env.root, "args"))).toBe(false);
  });

  test("refuses a staged private key block in any file", () => {
    const env = setup();
    repo(env.work);
    fs.writeFileSync(path.join(env.work, "notes.txt"), "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n");
    git(env.work, "add", "notes.txt");

    const result = run(env);
    expect(result.exitCode).toBe(5);
    expect(result.stderr.toString()).toContain("private key");
    expect(fs.existsSync(path.join(env.root, "args"))).toBe(false);
  });

  test("checks child repositories for secrets before sending anything", () => {
    const env = setup();
    repo(env.work);
    fs.writeFileSync(path.join(env.work, "a.txt"), "fine\n");
    git(env.work, "add", "a.txt");
    repo(path.join(env.work, "child"));
    fs.writeFileSync(path.join(env.work, "child", "id_ed25519"), "key\n");
    git(path.join(env.work, "child"), "add", "id_ed25519");

    const result = run(env);
    expect(result.exitCode).toBe(5);
    expect(result.stderr.toString()).toContain("child");
    expect(fs.existsSync(path.join(env.root, "args"))).toBe(false);
  });

  test("allows example env files", () => {
    const env = setup();
    repo(env.work);
    fs.writeFileSync(path.join(env.work, ".env.example"), "TOKEN=\n");
    git(env.work, "add", ".env.example");

    const result = run(env);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  });

  test("reports a git failure instead of treating it as staged changes", () => {
    const env = setup();
    repo(env.work);
    fs.writeFileSync(path.join(env.work, ".git", "index"), "corrupt");

    const result = run(env);
    expect(result.exitCode).toBe(4);
    expect(result.stderr.toString()).toContain("git failed");
    expect(fs.existsSync(path.join(env.root, "args"))).toBe(false);
  });

  test("removes its temporary context folder", () => {
    const env = setup();
    repo(env.work);
    fs.writeFileSync(path.join(env.work, "a.txt"), "x\n");
    git(env.work, "add", "a.txt");
    run(env);
    expect(fs.readdirSync(env.root).filter((name) => name.startsWith("ai-commit."))).toEqual([]);
  });
});
