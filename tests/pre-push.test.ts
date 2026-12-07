import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const hook = path.resolve(import.meta.dir, "../.githooks/pre-push");
const zero = "0".repeat(40);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function commit(repo: string, name: string): string {
  fs.writeFileSync(path.join(repo, name), `${name}\n`);
  git(repo, "add", name);
  git(repo, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", name);
  return git(repo, "rev-parse", "HEAD");
}

// A repo with one pushed commit and a fake gitleaks that records its arguments.
function fixture(gitleaksExit: number | undefined) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pre-push-test-"));
  roots.push(root);
  const repo = path.join(root, "repo");
  const bin = path.join(root, "bin");
  const calls = path.join(root, "calls");
  fs.mkdirSync(repo);
  fs.mkdirSync(bin);
  git(root, "init", "-q", "--bare", "remote.git");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "remote", "add", "origin", path.join(root, "remote.git"));
  const pushed = commit(repo, "a");
  git(repo, "push", "-q", "origin", "main");
  if (gitleaksExit !== undefined) {
    fs.writeFileSync(
      path.join(bin, "gitleaks"),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${calls}"\nexit ${gitleaksExit}\n`,
      { mode: 0o755 },
    );
  }
  for (const tool of ["git", "bash", "env"]) {
    const found = spawnSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    fs.symlinkSync(found, path.join(bin, tool));
  }
  const run = (stdin: string) =>
    spawnSync(hook, ["origin", path.join(root, "remote.git")], {
      cwd: repo,
      input: stdin,
      encoding: "utf8",
      env: { HOME: root, PATH: bin },
    });
  const recorded = () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n") : []);
  return { repo, pushed, run, recorded };
}

describe("pre-push secret scan", () => {
  test("scans only the commits between the remote and local tips", () => {
    const f = fixture(0);
    const local = commit(f.repo, "b");
    const result = f.run(`refs/heads/main ${local} refs/heads/main ${f.pushed}\n`);
    expect(result.status).toBe(0);
    expect(f.recorded()).toEqual([`git --no-banner --redact --log-opts=${f.pushed}..${local} ${fs.realpathSync(f.repo)}`]);
  });

  test("scans a new branch against everything the remote already has", () => {
    const f = fixture(0);
    git(f.repo, "switch", "-q", "-c", "topic");
    const local = commit(f.repo, "b");
    const result = f.run(`refs/heads/topic ${local} refs/heads/topic ${zero}\n`);
    expect(result.status).toBe(0);
    expect(f.recorded()[0]).toContain(`--log-opts=${local} --not --remotes=origin `);
  });

  test("stops the push when gitleaks finds a leak", () => {
    const f = fixture(1);
    const local = commit(f.repo, "b");
    const result = f.run(`refs/heads/main ${local} refs/heads/main ${f.pushed}\n`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("gitleaks flagged refs/heads/main");
  });

  test("stops the push when gitleaks is missing", () => {
    const f = fixture(undefined);
    const local = commit(f.repo, "b");
    const result = f.run(`refs/heads/main ${local} refs/heads/main ${f.pushed}\n`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("gitleaks is not installed");
  });

  test("skips a branch deletion", () => {
    const f = fixture(0);
    const result = f.run(`(delete) ${zero} refs/heads/old ${f.pushed}\n`);
    expect(result.status).toBe(0);
    expect(f.recorded()).toEqual([]);
  });

  test("passes the repo's gitleaks config when it has one", () => {
    const f = fixture(0);
    fs.writeFileSync(path.join(f.repo, ".gitleaks.toml"), "[extend]\nuseDefault = true\n");
    const local = commit(f.repo, "b");
    f.run(`refs/heads/main ${local} refs/heads/main ${f.pushed}\n`);
    expect(f.recorded()[0]).toStartWith(`git --config ${fs.realpathSync(f.repo)}/.gitleaks.toml `);
  });
});
