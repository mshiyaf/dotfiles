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

  for (const tool of ["bash", "cat", "dirname", "git", "jq", "mkdir", "readlink", "rm", "rmdir", "sort"]) {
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
  "repo clone") mkdir -p "$4" ;;
  *) exit 1 ;;
esac`);
  fake("fzf", String.raw`
if [[ " $* " == *" --print-query "* ]]; then
  cat > "$HOME/picker-rows"
  printf '%s\n' "$@" > "$HOME/picker-args"
  case "$TEST_PICKER_KEY" in
    ctrl-n) [[ " $* " == *"ctrl-n:transform["*"print(ctrl-n)+accept"* ]] || exit 1 ;;
    force-github) [[ " $* " == *"ctrl-g:print(force-github)+accept"* ]] || exit 1 ;;
    "") ;;
    *) exit 1 ;;
  esac
  printf '%s\n' "$TEST_PICKER_QUERY"
  [[ -z "$TEST_PICKER_KEY" ]] || printf '%s\n' "$TEST_PICKER_KEY"
  [[ -n "$TEST_PICKER_SELECTION" ]] || exit 1
  printf '%s\n' "$TEST_PICKER_SELECTION"
  exit 0
fi

if [[ " $* " == *" --prompt=gh > "* ]]; then
  printf '%s\n' "$@" > "$HOME/github-args"
  printf '%s\n' "$TEST_GITHUB_REPO"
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

  function options(env: Record<string, string>) {
    return {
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
        TEST_PICKER_KEY: "ctrl-n",
        TEST_PICKER_QUERY: "",
        TEST_PICKER_SELECTION: "",
        TEST_GITHUB_REPO: "",
        ...env,
      },
      stdout: "pipe" as const,
      stderr: "pipe" as const,
    };
  }

  function run(args: string[], env: Record<string, string> = {}) {
    const result = Bun.spawnSync([script, ...args], options(env));
    return {
      exitCode: result.exitCode,
      stderr: result.stderr.toString(),
      herdrCalls: readFileSync(calls, "utf8").trimEnd().split("\n").filter(Boolean)
        .map((line) => line.split("\t")),
    };
  }

  return { home, projects, options, run };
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
    expect(result.stderr).not.toContain("Press any key to close.");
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
  { failure: "user/orgs", configuredLogin: "local-login", expected: "my-login" },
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

test("ctrl-n keeps an invalid name visible until a key is pressed", async () => {
  const env = fixture();
  const child = Bun.spawn([script], {
    ...env.options({ TEST_PICKER_QUERY: ".hidden" }),
    stdin: "pipe",
  });

  try {
    const reader = child.stderr.getReader();
    const decoder = new TextDecoder();
    let error = "";
    while (!error.includes("Press any key to close.")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      error += decoder.decode(chunk.value, { stream: true });
    }

    expect(error).toContain("Invalid project name .hidden");
    expect(error).toContain("Press any key to close.");
    const exitedBeforeKeypress = await Promise.race([
      child.exited.then(() => true),
      Bun.sleep(50).then(() => false),
    ]);
    expect(exitedBeforeKeypress).toBe(false);
    child.stdin.write("x");
    await child.stdin.flush();

    expect(await child.exited).toBe(1);
    expect(existsSync(env.projects)).toBe(false);
    expect(readFileSync(join(env.home, "herdr-calls"), "utf8")).toBe("");
  } finally {
    child.kill();
    await child.exited;
  }
});

test("ctrl-g sends the typed query to GitHub search even with a highlighted local project", () => {
  const env = fixture();
  const existing = join(env.projects, "other", "searchable-local");
  const target = join(env.projects, "org-one", "searchable");
  mkdirSync(existing, { recursive: true });
  const result = env.run([], {
    TEST_PICKER_KEY: "force-github",
    TEST_PICKER_QUERY: "searchable",
    TEST_PICKER_SELECTION: existing,
    TEST_GITHUB_REPO: "org-one/searchable",
  });

  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(env.home, "github-args"), "utf8")).toContain("--query\nsearchable\n");
  expect(readFileSync(join(env.home, "gh-calls"), "utf8")).toBe(`repo clone org-one/searchable ${target}\n`);
  expect(result.herdrCalls).toEqual([["do", "space.new", "--name", "searchable", "--folder", target]]);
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

test("the first picker lists uncloned GitHub repos and clones the chosen one", () => {
  const env = fixture();
  const target = join(env.projects, "org-one", "remote-only");
  mkdirSync(join(env.projects, "org-one", "cloned"), { recursive: true });
  mkdirSync(join(env.home, ".cache/github-repos"), { recursive: true });
  writeFileSync(
    join(env.home, ".cache/github-repos/repos.tsv"),
    "org-one/cloned\tprivate\t\norg-one/remote-only\tprivate\tA description\n",
  );
  const result = env.run([], {
    TEST_PICKER_KEY: "",
    TEST_PICKER_QUERY: "remote",
    TEST_PICKER_SELECTION: "gh:org-one/remote-only",
  });

  expect(result.exitCode).toBe(0);
  const rows = readFileSync(join(env.home, "picker-rows"), "utf8");
  expect(rows).toContain("\tgh:org-one/remote-only\n");
  expect(rows).not.toContain("gh:org-one/cloned");
  expect(readFileSync(join(env.home, "gh-calls"), "utf8")).toBe(`repo clone org-one/remote-only ${target}\n`);
  expect(result.herdrCalls).toEqual([["do", "space.new", "--name", "remote-only", "--folder", target]]);
});

test.each([
  { gh: "printf 'org-one/entaura\\t5\\nstranger/entaura\\t9\\n'", last: "public stranger/entaura" },
  { gh: "exit 1", last: "error " },
])("GitHub search shows partial matches in your repos first, then: $last", ({ gh, last }) => {
  const home = mkdtempSync(join(tmpdir(), "github-repos-test-"));
  roots.push(home);
  mkdirSync(join(home, "github-repos"));
  writeFileSync(join(home, "github-repos/repos.tsv"), "org-one/other\tprivate\t\norg-one/entaura\tprivate\t\n");
  writeFileSync(join(home, "gh"), `#!/usr/bin/env bash\n${gh}\n`, { mode: 0o755 });
  const result = Bun.spawnSync([join(script, "../github-repos.sh"), "search", "one enta"], {
    env: { HOME: home, XDG_CACHE_HOME: home, PATH: `${home}:${process.env.PATH}` },
  });

  const rows = Bun.stripANSI(result.stdout.toString()).trimEnd().split("\n")
    .map((row) => row.split("\t").slice(0, 2).join(" "));
  expect(rows).toEqual(["mine org-one/entaura", last]);
});
