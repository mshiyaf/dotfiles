import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "../zsh/.config/zsh/herdr-sessionizer.sh");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "herdr-sessionizer-test-"));
  roots.push(home);
  const bin = join(home, "bin");
  const projects = join(home, "dev/github.com");
  const calls = join(home, "herdr-calls");
  mkdirSync(bin);
  writeFileSync(calls, "");
  writeFileSync(join(home, ".gitconfig"), "[init]\n\tdefaultBranch = fixture-main\n");

  for (const tool of ["bash", "cat", "git", "jq", "mkdir", "rm", "rmdir", "sort"]) {
    const path = Bun.which(tool);
    if (!path) throw new Error(`Missing system tool: ${tool}`);
    symlinkSync(path, join(bin, tool));
  }

  function fake(tool: string, body: string) {
    writeFileSync(join(bin, tool), `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 });
  }

  fake("gh", String.raw`
printf '%s\n' "$*" >> "$HOME/gh-calls"
[[ "$2" != "$TEST_GH_FAILURE" ]] || exit 1
case "$1 $2" in
  "api user") printf '%s\n' my-login ;;
  "api user/orgs") printf '%s\n' org-one org-two ;;
  *) exit 1 ;;
esac`);
  fake("fzf", String.raw`
if [[ " $* " == *" --print-query "* ]]; then
  cat >/dev/null
  printf '%s\n' "$@" > "$HOME/picker-args"
  [[ " $* " == *"ctrl-n:transform["*"print(ctrl-n)+accept"* ]] || exit 1
  printf '%s\n' "$TEST_PICKER_QUERY" ctrl-n
  [[ -n "$TEST_PICKER_SELECTION" ]] || exit 1
  printf '%s\n' "$TEST_PICKER_SELECTION"
  exit 0
fi

cat > "$HOME/owner-choices"
printf '%s\n' "$@" > "$HOME/owner-args"
case "$TEST_OWNER_SELECTION" in
  cancel) exit 130 ;;
  default) IFS= read -r owner < "$HOME/owner-choices"; printf '%s\n' "$owner" ;;
  *) printf '%s\n' "$TEST_OWNER_SELECTION" ;;
esac`);
  fake("herdr-app", String.raw`
case "$1" in
  status) ;;
  ls) printf '%s\n' "$TEST_GUI_SPACES" ;;
  do) printf '%s\t' "$@" >> "$TEST_HERDR_CALLS"; printf '\n' >> "$TEST_HERDR_CALLS" ;;
  *) exit 1 ;;
esac`);
  fake("herdr", String.raw`
case "$1 $2" in
  "workspace list") printf '%s\n' '{"result":{"workspaces":[]}}' ;;
  "pane list") printf '%s\n' '{"result":{"panes":[]}}' ;;
  "agent list") printf '%s\n' '{"result":{"agents":[]}}' ;;
  "workspace create" | "workspace focus")
    printf '%s\t' "$@" >> "$TEST_HERDR_CALLS"; printf '\n' >> "$TEST_HERDR_CALLS" ;;
  *) exit 1 ;;
esac`);

  function run(args: string[], env: Record<string, string> = {}) {
    const result = Bun.spawnSync([script, ...args], {
      cwd: home,
      env: {
        HOME: home,
        PATH: bin,
        GIT_CONFIG_NOSYSTEM: "1",
        HC_TERMINAL_ID: "test",
        TEST_HERDR_CALLS: calls,
        TEST_GUI_SPACES: '{"spaces":[]}',
        TEST_GH_FAILURE: "",
        TEST_OWNER_SELECTION: "default",
        TEST_PICKER_QUERY: "",
        TEST_PICKER_SELECTION: "",
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: result.exitCode,
      stderr: result.stderr.toString(),
      herdrCalls: readFileSync(calls, "utf8").trimEnd().split("\n").filter(Boolean)
        .map((line) => line.split("\t")),
    };
  }

  return { home, projects, run };
}

test("--new owner/name initializes a local repo and opens its GUI space", () => {
  const env = fixture();
  const target = join(env.projects, "my-org", "new-project");
  const result = env.run(["--new", "my-org/new-project"]);

  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(target, ".git/HEAD"), "utf8")).toBe("ref: refs/heads/fixture-main\n");
  expect(readFileSync(join(target, ".git/config"), "utf8")).not.toContain("[remote ");
  expect(result.herdrCalls).toEqual([["do", "space.new", "--name", "new-project", "--folder", target]]);
  expect(existsSync(join(env.home, "gh-calls"))).toBe(false);
  expect(existsSync(join(env.home, "owner-choices"))).toBe(false);
});

test("--new owner/name uses the existing TUI workspace command", () => {
  const env = fixture();
  const target = join(env.projects, "my-org", "new-project");
  const result = env.run(["--new", "my-org/new-project"], { HERDR_ENV: "1" });

  expect(result.exitCode).toBe(0);
  expect(result.herdrCalls).toEqual([
    ["workspace", "create", "--cwd", target, "--label", "my-org_new-project", "--focus"],
  ]);
});

test("--new opens an existing folder without initializing Git", () => {
  const env = fixture();
  const target = join(env.projects, "my-org", "existing");
  mkdirSync(target, { recursive: true });
  const result = env.run(["--new", "my-org/existing"]);

  expect(result.stderr).toContain("already exists");
  expect(result.exitCode).toBe(0);
  expect(existsSync(join(target, ".git"))).toBe(false);
  expect(result.herdrCalls).toEqual([["do", "space.new", "--name", "existing", "--folder", target]]);
});

test("--new focuses the existing folder's space when another owner uses the same name", () => {
  const env = fixture();
  const target = join(env.projects, "my-org", "existing");
  mkdirSync(target, { recursive: true });
  const result = env.run(["--new", "my-org/existing"], {
    TEST_GUI_SPACES: JSON.stringify({ spaces: [
      { id: "other-space", name: "existing", folder: join(env.projects, "other", "existing"), tabs: [] },
      { id: "target-space", name: "existing", folder: target, tabs: [] },
    ] }),
  });

  expect(result.exitCode).toBe(0);
  expect(result.herdrCalls).toEqual([["do", "space.select", "--id", "target-space"]]);
});

test.each(["..", "a/b/c", "-x", "a b", ".hidden", "../valid", "/valid", "valid/"])(
  "--new rejects the invalid project reference %j",
  (name) => {
    const env = fixture();
    const result = env.run(["--new", name]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/invalid project (name|owner)/i);
    expect(existsSync(env.projects)).toBe(false);
    expect(result.herdrCalls).toEqual([]);
  },
);

test("--new name offers the GitHub login first and only lists its orgs", () => {
  const env = fixture();
  mkdirSync(join(env.projects, "another-owner", "a-clone"), { recursive: true });
  const target = join(env.projects, "org-two", "new-project");
  const result = env.run(["--new", "new-project"], { TEST_OWNER_SELECTION: "org-two" });

  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(env.home, "owner-choices"), "utf8")).toBe("my-login\norg-one\norg-two\n");
  expect(existsSync(join(target, ".git"))).toBe(true);
  expect(result.herdrCalls).toEqual([["do", "space.new", "--name", "new-project", "--folder", target]]);
});

test.each([
  { failure: "user", configuredLogin: "local-login", expected: "local-login" },
  { failure: "user", configuredLogin: "", expected: "mshiyaf" },
  { failure: "user/orgs", configuredLogin: "local-login", expected: "local-login" },
])("--new uses $expected when GitHub $failure fails", ({ failure, configuredLogin, expected }) => {
  const env = fixture();
  if (configuredLogin) {
    writeFileSync(join(env.home, ".gitconfig"), `[github]\n\tuser = ${configuredLogin}\n`, { flag: "a" });
  }
  const result = env.run(["--new", "offline-project"], { TEST_GH_FAILURE: failure });

  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(env.home, "owner-choices"), "utf8")).toBe(`${expected}\n`);
  expect(readFileSync(join(env.home, "owner-args"), "utf8")).toMatch(/\x1b\[2m.*GitHub.*unavailable/i);
  expect(existsSync(join(env.projects, expected, "offline-project", ".git"))).toBe(true);
});

test("Esc in the owner picker exits successfully without creating a project", () => {
  const env = fixture();
  const result = env.run(["--new", "canceled"], { TEST_OWNER_SELECTION: "cancel" });

  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(env.home, "owner-choices"), "utf8")).toBe("my-login\norg-one\norg-two\n");
  expect(existsSync(env.projects)).toBe(false);
  expect(result.herdrCalls).toEqual([]);
});

test("ctrl-n uses the query instead of the highlighted project", () => {
  const env = fixture();
  const existing = join(env.projects, "other", "typed-project-mirror");
  mkdirSync(existing, { recursive: true });
  const target = join(env.projects, "my-login", "typed-project");
  const result = env.run([], {
    TEST_PICKER_QUERY: "typed-project",
    TEST_PICKER_SELECTION: existing,
  });

  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(env.home, "picker-args"), "utf8")).toContain("ctrl-n new");
  expect(existsSync(join(target, ".git"))).toBe(true);
  expect(result.herdrCalls).toEqual([["do", "space.new", "--name", "typed-project", "--folder", target]]);
});

test("ctrl-n with owner/name skips the owner picker even with no matching row", () => {
  const env = fixture();
  const target = join(env.projects, "my-org", "typed-project");
  const result = env.run([], { TEST_PICKER_QUERY: "my-org/typed-project" });

  expect(result.exitCode).toBe(0);
  expect(existsSync(join(target, ".git"))).toBe(true);
  expect(existsSync(join(env.home, "owner-choices"))).toBe(false);
  expect(result.herdrCalls).toEqual([["do", "space.new", "--name", "typed-project", "--folder", target]]);
});

test("ctrl-n with an empty query leaves the highlighted project alone", () => {
  const env = fixture();
  const existing = join(env.projects, "other", "highlighted");
  mkdirSync(existing, { recursive: true });
  const result = env.run([], { TEST_PICKER_SELECTION: existing });

  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(env.home, "picker-args"), "utf8")).toContain("ctrl-n new");
  expect(existsSync(join(env.home, "owner-choices"))).toBe(false);
  expect(result.herdrCalls).toEqual([]);
});
