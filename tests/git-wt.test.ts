import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dir, "../scripts/.local/bin/git-wt");
const temporaryDirectories: string[] = [];

function temporaryDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "git-wt-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function fixture() {
  const root = temporaryDirectory();
  const home = path.join(root, "home");
  const parent = path.join(root, "checkout");
  const repo = path.join(parent, "repo");
  fs.mkdirSync(home);
  fs.mkdirSync(repo, { recursive: true });

  const environment = {
    HOME: home,
    PATH: process.env.PATH ?? "",
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    GIT_CONFIG_SYSTEM: "/dev/null",
  };

  function spawn(command: string[], cwd = repo) {
    return Bun.spawnSync(command, { cwd, env: environment, stdout: "pipe", stderr: "pipe" });
  }

  function git(...args: string[]) {
    const result = spawn(["git", ...args]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result;
  }

  function run(...args: string[]) {
    return spawn(["bash", script, ...args]);
  }

  function branches() {
    return git("branch", "--format=%(refname:short)").stdout.toString().trim().split("\n").filter(Boolean);
  }

  function headBranch(directory: string) {
    const result = spawn(["git", "rev-parse", "--abbrev-ref", "HEAD"], directory);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  }

  function pathFor(branch: string) {
    return path.join(parent, "repo.worktrees", branch.replaceAll("/", "-"));
  }

  git("init", "--quiet", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  git("commit", "--quiet", "--allow-empty", "-m", "Initial commit");

  return { root, home, parent, repo, spawn, git, run, branches, headBranch, pathFor };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe("git-wt", () => {
  test("new creates a sibling worktree and a new branch", () => {
    const { parent, repo, run, branches, headBranch, pathFor } = fixture();
    const worktree = pathFor("feature");

    const result = run("new", "feature");
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString()).toContain(worktree);

    expect(path.dirname(worktree)).toBe(path.join(parent, "repo.worktrees"));
    expect(fs.existsSync(worktree)).toBe(true);
    expect(branches()).toContain("feature");
    expect(headBranch(worktree)).toBe("feature");
    expect(headBranch(repo)).toBe("main");
  });

  test("new on an existing branch reuses it", () => {
    const { git, run, headBranch, pathFor } = fixture();
    git("branch", "existing");
    const worktree = pathFor("existing");

    const result = run("new", "existing");
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(fs.existsSync(worktree)).toBe(true);
    expect(headBranch(worktree)).toBe("existing");
  });

  test("list shows the worktree", () => {
    const { run, pathFor } = fixture();
    const worktree = pathFor("feature");
    expect(run("new", "feature").exitCode).toBe(0);

    const result = run("list");
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString()).toContain(worktree);
    expect(result.stdout.toString()).toContain("[feature]");
  });

  test("path prints the worktree path", () => {
    const { run, pathFor } = fixture();
    const worktree = pathFor("feature");
    expect(run("new", "feature").exitCode).toBe(0);

    const result = run("path", "feature");
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString().trim()).toBe(worktree);
  });

  test("rm removes the worktree and keeps the branch", () => {
    const { run, branches, pathFor } = fixture();
    const worktree = pathFor("feature");
    expect(run("new", "feature").exitCode).toBe(0);

    const result = run("rm", "feature");
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(fs.existsSync(worktree)).toBe(false);
    expect(branches()).toContain("feature");
  });

  test("rm -D also deletes the branch", () => {
    const { run, branches, pathFor } = fixture();
    const worktree = pathFor("feature");
    expect(run("new", "feature").exitCode).toBe(0);

    const result = run("rm", "feature", "-D");
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(fs.existsSync(worktree)).toBe(false);
    expect(branches()).not.toContain("feature");
  });

  test("rm refuses uncommitted work without --force", () => {
    const { run, pathFor } = fixture();
    const worktree = pathFor("feature");
    expect(run("new", "feature").exitCode).toBe(0);
    fs.writeFileSync(path.join(worktree, "scratch.txt"), "private fixture\n");

    const refused = run("rm", "feature");
    expect(refused.exitCode).not.toBe(0);
    expect(fs.existsSync(path.join(worktree, "scratch.txt"))).toBe(true);

    const forced = run("rm", "feature", "--force");
    expect(forced.exitCode, forced.stderr.toString()).toBe(0);
    expect(fs.existsSync(worktree)).toBe(false);
  });

  test("prune exits zero", () => {
    const { run } = fixture();
    expect(run("new", "feature").exitCode).toBe(0);

    const result = run("prune");
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  });

  test("help exits zero and prints usage", () => {
    const { run } = fixture();
    const result = run("help");
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString()).toContain("sibling git worktree manager");
    expect(result.stdout.toString()).toContain("Usage:");
  });

  test("an unknown command exits non-zero", () => {
    const { run } = fixture();
    const result = run("not-a-command");
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("unknown command");
  });

  test("new runs an executable post-create hook inside the worktree", () => {
    const { repo, run, pathFor } = fixture();
    fs.writeFileSync(path.join(repo, ".worktrees-setup"),
      '#!/usr/bin/env bash\nprintf "%s\\n%s\\n" "$1" "$GIT_WT_MAIN" > hook-ran.txt\n', { mode: 0o755 });
    const worktree = pathFor("hooked");

    const result = run("new", "hooked");
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(fs.readFileSync(path.join(worktree, "hook-ran.txt"), "utf8")).toBe(`hooked\n${repo}\n`);
  });

  test("new --no-setup skips the post-create hook", () => {
    const { repo, run, pathFor } = fixture();
    fs.writeFileSync(path.join(repo, ".worktrees-setup"),
      '#!/usr/bin/env bash\nprintf "%s\\n" "$1" > hook-ran.txt\n', { mode: 0o755 });
    const worktree = pathFor("skipped");

    const result = run("new", "skipped", "--no-setup");
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(fs.existsSync(path.join(worktree, "hook-ran.txt"))).toBe(false);
  });
});
