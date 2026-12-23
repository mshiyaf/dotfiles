import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { relative, resolve } from "node:path";

import { recordGuardCommand, spawnGuardFixture } from "./push_guard_differential_fixtures";

import workflowGuardrails, { blockedCommandReason } from "../amp/.config/amp/plugins/workflow-guardrails";

const repo = resolve(import.meta.dir, "..");

// The hook under test is a copy of push-guard.sh and push-guard.py in a temp
// hooks dir, with the Go binary built from the current source beside it when Go
// is installed (the hook takes no binary path from its environment, and a
// binary left in the repo tree may be stale). The shadow log goes to a temp
// HOME, never ~.
const hooksSrc = resolve(repo, "agents/.claude/hooks");
const goDir = resolve(hooksSrc, "push-guard-go");
const hasGo = Bun.which("go") !== null;
const scratch = mkdtempSync(resolve(tmpdir(), "push-guard-go-"));
const liveHook = resolve(scratch, "hooks/push-guard.sh");
const goBin = resolve(scratch, "hooks/push-guard-go/bin/push-guard");
// The Go reading alone (--go-only) exists only in a test build (R4).
const goOnlyBin = resolve(scratch, "go-only/push-guard");
const savedEnv = { HOME: process.env.HOME, PATH: process.env.PATH };
// A python3 on PATH may be a version-manager shim that refuses the fake HOME
// (mise, from a folder under the real one), so hooks get a real interpreter.
const realPythonDir = resolve(scratch, "python");
const testHome = resolve(scratch, "home");
const fakeGitDir = resolve(scratch, "fake-git");
const fakeGit = resolve(fakeGitDir, "git");
const testGitConfig = resolve(testHome, "gitconfig");
const shadowLogPath = resolve(testHome, ".local/state/push-guard/disagree.jsonl");

// A hooks dir: push-guard.sh and push-guard.py (or a fake helper, Python code),
// and push-guard-go/bin/push-guard when bin is "built" (a copy of goBin) or a
// shell script; with no bin there is no push-guard-go at all.
function hooksLayout(name: string, opts: { bin?: string; helper?: string } = {}) {
  const fs = require("node:fs");
  const dir = resolve(scratch, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(resolve(hooksSrc, "push-guard.sh"), resolve(dir, "push-guard.sh"));
  if (opts.helper === undefined) fs.copyFileSync(resolve(hooksSrc, "push-guard.py"), resolve(dir, "push-guard.py"));
  else fs.writeFileSync(resolve(dir, "push-guard.py"), opts.helper);
  if (opts.bin !== undefined) {
    fs.mkdirSync(resolve(dir, "push-guard-go/bin"), { recursive: true });
    const bin = resolve(dir, "push-guard-go/bin/push-guard");
    if (opts.bin === "built") fs.copyFileSync(goBin, bin);
    else fs.writeFileSync(bin, `#!/bin/sh\n${opts.bin}\n`);
    fs.chmodSync(bin, 0o755);
  }
  return resolve(dir, "push-guard.sh");
}

hooksLayout("hooks");

beforeAll(() => {
  if (!hasGo) {
    console.warn("push guard: Go is not installed, so the Go reading tests are skipped and hooks run without it");
  } else {
    for (const [out, tags] of [[goBin, "pushguard_testgit"], [goOnlyBin, "pushguard_testgit,pushguard_goonly"]] as const) {
      const build = Bun.spawnSync(["go", "build", "-trimpath", "-tags", tags, "-o", out, "."], {
        cwd: goDir,
        env: { ...process.env, CGO_ENABLED: "0", GOFLAGS: "-mod=vendor", GOPROXY: "off", GOTOOLCHAIN: "local" },
      });
      if (build.exitCode !== 0) throw new Error(`go build failed: ${build.stderr.toString()}`);
    }
  }
  // After the build, which keeps its cache under the real HOME.
  mkdirSync(testHome, { recursive: true });
  mkdirSync(fakeGitDir);
  writeFileSync(testGitConfig, "");
  writeFileSync(fakeGit, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  process.env.HOME = testHome;
  const realPython = existsSync("/usr/bin/python3")
    ? "/usr/bin/python3"
    : Bun.spawnSync(["mise", "which", "python3"], { env: { ...process.env, ...savedEnv } }).stdout.toString().trim();
  mkdirSync(realPythonDir);
  symlinkSync(realPython, resolve(realPythonDir, "python3"));
  process.env.PATH = `${realPythonDir}:${savedEnv.PATH ?? "/usr/bin:/bin"}`;
}, 120_000);

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  // The opt-in differential runner still needs the alias fixture workdirs.
  // Its private TMPDIR owns their cleanup.
  if (!process.env.PUSH_GUARD_DIFF_FIXTURES) {
    // A test may leave a directory without permissions behind.
    Bun.spawnSync(["chmod", "-R", "u+rwx", scratch]);
    rmSync(scratch, { recursive: true, force: true });
  }
});

// Every spelling of a push that each agent's guard must catch.
export const pushCommands = [
  "git push",
  "git push origin main",
  "/usr/bin/git push origin main",
  "git -C /tmp/repo push origin feature",
  'git -C "my repo" push',
  "git -c k=v push",
  "git --git-dir=/tmp/r/.git push",
  "git --git-dir /tmp/r/.git push",
  "git --work-tree /tmp/r push",
  "git --no-pager push",
  "git --no-pager -C /tmp/repo push",
  "printf ok && git push origin main",
  "printf ok; git -C d push",
  "printf ok | git push",
  "bash -c 'git push origin main'",
  'bash -lc "cd d && git -C e push"',
  "FOO=1 git push",
  "sudo git push",
];

// Q6 spellings are shared by the Go and Python-reading checks below.
export const additionalPushCommands = [
  "git send-pack",
  "git http-push",
  "git subtree push",
  "git lfs push",
  "git svn dcommit",
  "git svn set-tree HEAD",
  "git svn branch release",
  "git flow feature publish f",
  "git flow release finish -p",
  "gh repo sync",
];

// Spellings the tokenizer-based hooks (Claude, Codex, Command Code) must also catch.
export const deepPushCommands = [
  "git push>/dev/null",
  "git push 2>&1 | cat",
  'eval "git push"',
  "eval git push origin main",
  "bash --rcfile -lc -c 'git push'",
  "bash -o pipefail -c 'git push'",
  "zsh -lc 'git push'",
  "env -S 'git push'",
  "env -i FOO=1 git push",
  "timeout 5 git push",
  "xargs -a list.txt git push",
  "nohup nice -n 5 git push",
  "x=$(git push)",
  'echo "$(git -C d push)"',
  "echo `git push`",
  "bash <<< 'git push'",
  "find . -maxdepth 0 -exec git push ';'",
  "git -c alias.p=push p",
  "git --exec-path /x push",
  "if true; then git push; fi",
  "git status \\\n&& git push",
  "printf ok\ngit push",
  "git 2>/dev/null push",
  "git push &>/dev/null",
  "echo x > $(git push)",
  "git $'push'",
  "git $'pu\\x73h'",
  "env -iS 'git push'",
  "env -S'git push'",
  "env --split-string 'git push'",
  "env -S git push",
  "zsh -xoshwordsplit -c 'git push'",
  "zsh --emulate sh -c 'git push'",
  "bash -onoclobber -c 'git push'",
  "bash <<'EOF'\ngit push\nEOF",
  "bash <<-EOF\n\tgit push\n\tEOF",
  'x="$(bash <<\'EOF\'\ngit push\nEOF\n)"',
  // Assignments with expansions before git, and expansions in command position.
  "PATH=/usr/bin:$PATH git push",
  "A=$B git push",
  'A="$B" git push',
  "A=${B:-x} git push",
  "A=${B:- x} git push",
  "A=$B C=${D}:e git push",
  "env PATH=$PATH git push",
  "env A=$B C=${D:-x} git push",
  "$x git push",
  "${x} git push",
  '"$x" git push',
  "$(echo) git push",
  "`true` git push",
  "$x env git push",
  "sudo $x git push",
  "git -C $dir push",
  "git -c k=$v push",
  "!git push",
  // Words that stay whole once split only at blanks, but still expand to a push.
  "git push$x",
  "git$x push",
  "git-push$x",
  "git $x push",
  "{git,push}",
  "$x -c 'git push'",
  "$x 'git push'",
  // A literal prefix before an expansion that could still grow into push.
  "x=' origin '; git push${x}HEAD",
  "git pu${x}",
  "git pu$x-y",
  // An expansion on an alias name still resolves the alias.
  "unset x; git -c alias.publish=push publish$x",
  "git -c alias.publish=push pub${x}",
  "git -c 'alias.publish=!git push' publish$x",
  // A brace word after env -S still runs the split string.
  "env -S 'git push' {origin,HEAD}",
  "env -S 'git push' {a,b} c",
  // After a leading expansion, a later word with an expansion can still be git.
  "unset x y; $x git${y} push",
  "$x /usr/bin/git$y push",
  "$x git-push$y",
  "$x !git$y push",
  "$x $y git push",
  // A substitution inside an assignment is part of that word, not a command boundary.
  "A=$(printf x)suffix git push",
  "A=`printf x`suffix git push",
  'A="$(a; b)"x git push',
  "A=$(echo a; echo b)x git push",
  // A git option value that is only an expansion may vanish, so the option takes the next word.
  "git -C $(echo) git push",
  "git -C $x git push",
  "git --git-dir ${x} d push",
  // The older guard's reading denies these; the guard keeps it as a second reading.
  'A=$(echo ")") git push',
  "stdbuf -oL $(true) git push",
  // A git subcommand with an expansion, glob or brace may be push: git $cmd wrappers are denied too.
  "x='push origin '; git ${x}HEAD",
  "git [pP]ush",
  "git pus?",
  "git {push,x}",
  "git $x",
  'git "$x"',
  'git "$@"',
  "git $(echo push)",
  "git `echo push`",
  "git -C /r $cmd origin",
  "git -c 'alias.p=$y' p",
  'git -c "alias.p=$y x" p',
  // An unquoted expansion in git's options may split into a push subcommand.
  "x=' push '; git -C .${x}origin",
  "git -C $x log",
  "git -c k=$v status",
  "git --git-dir=$x status",
  "git --no-pager$x status",
  "git -C * status",
  "git -C {a,b} status",
  'git -C "$@" status',
  'git -C "${a[@]}" status',
  "env -S 'git -C' .${x}origin",
];

// Heredoc bodies and single-quoted text are data, never scanned.
export const dataPushText = [
  "git commit -m 'Document $(git push)'",
  "gh pr create --body 'Document `git push`'",
  "git commit -F - <<'EOF'\nit's \"unbalanced\ngit push now\n$(git push)\nEOF",
  "cat <<EOF\ngit push\nEOF",
  "git commit -m \"$(cat <<'EOF'\nmsg with git push and it's\nEOF\n)\"",
  "git commit -m \"$(cat <<'EOF'\nunbalanced \" quote and git push\nEOF\n)\"",
];

// Commands that look similar but must not be flagged.
export const safeCommands = [
  "grep -c 'git push' notes.txt",
  'git commit -m "a; git push later"',
  "git log --grep=push",
  "git -c user.name=x commit -m wip",
  "git status",
  "git -C /tmp/repo status",
  "git log --grep push",
  'git commit -m "push later"',
  "git stash push",
  "git stash push -m wip",
  "git pushd",
];

// Safe commands with expansions the tokenizer-based hooks must still pass.
export const expansionSafeCommands = ["PATH=$PATH:/x ls", "echo $HOME", "git log $ref", "A=$B git status", "$EDITOR notes.txt", "env A=$B git status", "ls *.txt", "[ -f $x ]", "git checkout $(git rev-parse HEAD)", "echo {a,b}", "A=$(date)x git status", "A=`date`x git status", 'git -C "$dir" status', 'git -C "$(pwd)" log', 'git -c user.name="$n" commit -m wip', "git -C '*' status", 'git --git-dir="$d/.git" log $ref', "git -C \\$x status", "env -S 'git -C' \"$d\" status"];

// Safe because the text is only quoted; hooks that match the whole command string may differ.
export const quotedPushText = ["echo git push", "printf '%s\\n' 'git push origin main'"];

// Every exact case from the push guard reviews, for the check against the older guard.
const reviewCases = [
  "x=' origin '; git push${x}HEAD",
  "unset x; git -c alias.publish=push publish$x",
  "env -S 'git push' {origin,HEAD}",
  "unset x y; $x git${y} push",
  "A=$(printf x)suffix git push",
  'A=$(echo ")") git push',
  "stdbuf -oL $(true) git push",
  "x='push origin '; git ${x}HEAD",
  "x=' push '; git -C .${x}origin",
  "git [pP]ush",
  "cat <<-true\n\\\n\ttrue\ngit push\ntrue",
  'echo "$(case x in x) git push;; esac)" # don\'t',
  "cat <<E\n$(git push)\nE",
  "echo `date",
  'echo "$(case x in y) : esac;; x) git push;; esac)" # don\'t',
  "cat <<E\n$\\\n(git push)\nE",
  'cat <<"E\\$" # don\'t\nE$\ngit push',
  "echo `date # \\` ",
  "setopt extendedglob; git push[0-9]#",
  "bash -i -c 'shopt -u interactive_comments\n: # git push'",
  "g$'it\\0\\'x' push",
  "echo $(echo $'it\\'s'",
  "PATH=/usr/bin:$PATH git push",
  "$x git push",
  "env PATH=$PATH git push",
  "FOO=1 git push",
  "FOO=a:b git push origin main",
  "ls && FOO=a,b git push",
  "${x:- }git push",
  "repeat 1 git push",
  "=git push",
  "echo 'git push' | sh",
  "git \"$x\" git${y} $(echo) git-push",
  "bash $(echo) git push",
  ". $(echo) git push",
  "git -C $(echo) git push",
  "git push:x",
  "git-push!",
  "git push%",
  "{git,push}",
  "git push$x",
];

// The guard as it was on main before word adjacency was kept (2575aec). The current guard
// must deny every command it denied.
const mainGuardRev = "2575aec4fb03a13527ee0c3fffe3d6d57f10ff29";

function compareWithMainGuard(commands: string[]) {
  for (const command of commands) recordGuardCommand(command);
  const fs = require("node:fs");
  const dir = fs.mkdtempSync(resolve(require("node:os").tmpdir(), "push-guard-main-"));
  try {
    const shown = Bun.spawnSync(["git", "-C", repo, "show", `${mainGuardRev}:agents/.claude/hooks/push-guard.py`]);
    expect(shown.exitCode).toBe(0);
    fs.writeFileSync(resolve(dir, "main_guard.py"), shown.stdout);
    const harness = `
import importlib.util, json, sys
def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod
def denies(fn, value):
    try:
        return bool(fn(value))
    except Exception:
        return True
main, cur = load("main_guard", sys.argv[1]), load("cur_guard", sys.argv[2])
out = {"allowed": [], "legacy_differs": []}
for c in json.load(sys.stdin):
    m = denies(main.is_push, c)
    if m and not denies(cur.is_push, c):
        out["allowed"].append(c)
    if hasattr(cur, "legacy_is_push") and m != denies(cur.legacy_is_push, c):
        out["legacy_differs"].append(c)
print(json.dumps(out))
`;
    const proc = Bun.spawnSync(["python3", "-I", "-B", "-c", harness, resolve(dir, "main_guard.py"), resolve(repo, "agents/.claude/hooks/push-guard.py")], {
      stdin: new TextEncoder().encode(JSON.stringify(commands)),
    });
    expect(proc.stderr.toString()).toBe("");
    return JSON.parse(proc.stdout.toString());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function withTestGit(env: Record<string, string | undefined> = process.env) {
  return {
    ...env,
    PATH: `${fakeGitDir}:${env.PATH ?? "/usr/bin:/bin"}`,
    HOME: testHome,
    GIT_CONFIG_GLOBAL: testGitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

function aliasFixture(script: string) {
  const dir = mkdtempSync(resolve(scratch, "alias-"));
  const config = resolve(dir, "aliases");
  const calls = resolve(dir, "calls");
  writeFileSync(config, "");
  writeFileSync(resolve(dir, "git"), `#!/bin/sh\nprintf 'called\\n' >> "$ALIAS_TEST_CALLS"\n${script}\n`, { mode: 0o755 });
  const env = { ...withTestGit(), PATH: dir, GIT_CONFIG_GLOBAL: config, ALIAS_TEST_CALLS: calls };
  return { config, calls, env };
}

function runHook(script: string, command: string, env: Record<string, string> = {}) {
  const proc = spawnGuardFixture([resolve(repo, script)], {
    stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "Bash", cwd: scratch, tool_input: { command } })),
    env: withTestGit({ ...process.env, ...env }),
  });
  expect(proc.exitCode).toBe(0);
  const out = proc.stdout.toString().trim();
  return out ? JSON.parse(out).hookSpecificOutput : null;
}

describe("Claude Code push guard hook", () => {
  const hook = liveHook;

  test.each([...pushCommands, ...deepPushCommands])("asks for %s", (command) => {
    expect(runHook(hook, command)?.permissionDecision).toBe("ask");
  });

  test.each([...safeCommands, ...expansionSafeCommands, ...quotedPushText, ...dataPushText])("leaves %s alone", (command) => {
    expect(runHook(hook, command)).toBeNull();
  });

  test.each(["", "not json", "[]", '{"tool_name":"Bash","tool_input":{"nothing":1}}', '{"tool_name":"Bash","tool_input":{"command":"echo it\'s"}}'])(
    "fails closed to ask on %p",
    (input) => {
      const proc = spawnGuardFixture([resolve(repo, hook)], { stdin: new TextEncoder().encode(input), env: process.env });
      expect(JSON.parse(proc.stdout.toString()).hookSpecificOutput.permissionDecision).toBe("ask");
    },
  );

  test("fails closed with valid JSON when python3 is not on PATH", () => {
    // The hook takes no Python path from its environment, so a copy of it with
    // the system path rewritten stands in for a machine without /usr/bin/python3.
    const fs = require("node:fs");
    const dir = fs.mkdtempSync(resolve(tmpdir(), "push-guard-nopython-"));
    try {
      const script = fs.readFileSync(resolve(repo, hook), "utf8");
      expect(script).toContain("/usr/bin/python3");
      fs.writeFileSync(resolve(dir, "push-guard.sh"), script.replaceAll("/usr/bin/python3", "/nonexistent/python3"));
      fs.copyFileSync(resolve(repo, "agents/.claude/hooks/push-guard.py"), resolve(dir, "push-guard.py"));
      const proc = spawnGuardFixture(["/bin/bash", resolve(dir, "push-guard.sh"), "deny"], {
        stdin: new TextEncoder().encode('{"tool_name":"Bash","tool_input":{"command":"ls"}}'),
        env: { PATH: "/nonexistent" },
      });
      const decision = JSON.parse(proc.stdout.toString()).hookSpecificOutput;
      expect(decision.permissionDecision).toBe("deny");
      expect(decision.permissionDecisionReason).toContain("python3 missing");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ignores an inherited PUSH_GUARD_PYTHON", () => {
    const fs = require("node:fs");
    const dir = fs.mkdtempSync(resolve(tmpdir(), "push-guard-python-"));
    try {
      // A "python" that allows everything must not replace the Python reading.
      fs.writeFileSync(resolve(dir, "python3"), "#!/bin/sh\ncat >/dev/null\n", { mode: 0o755 });
      const proc = spawnGuardFixture([resolve(repo, hook), "deny"], {
        stdin: new TextEncoder().encode('{"tool_name":"Bash","tool_input":{"command":"git push"}}'),
        env: { ...process.env, PUSH_GUARD_PYTHON: resolve(dir, "python3") },
      });
      expect(JSON.parse(proc.stdout.toString()).hookSpecificOutput.permissionDecision).toBe("deny");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prefers /usr/bin/python3 over a python3 on PATH", () => {
    const fs = require("node:fs");
    const bin = fs.mkdtempSync(resolve(tmpdir(), "push-guard-path-"));
    try {
      // A python3 on PATH that would allow everything is not used when /usr/bin/python3 exists.
      fs.writeFileSync(resolve(bin, "python3"), "#!/bin/sh\ncat >/dev/null\n", { mode: 0o755 });
      const proc = spawnGuardFixture([resolve(repo, hook), "deny"], {
        stdin: new TextEncoder().encode('{"tool_name":"Bash","tool_input":{"command":"git push"}}'),
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(JSON.parse(proc.stdout.toString()).hookSpecificOutput.permissionDecision).toBe("deny");
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  test("settings register the hook for Bash and keep the literal ask rule", () => {
    const settings = JSON.parse(require("node:fs").readFileSync(resolve(repo, "agents/.claude/settings.json"), "utf8"));
    expect(settings.permissions.ask).toContain("Bash(git push*)");
    const entry = settings.hooks.PreToolUse.find((h: any) => h.matcher === "Bash");
    expect(entry.hooks[0].command).toBe("~/.claude/hooks/push-guard.sh ask --dialect zsh");
  });
});

// Valid shell syntax that used to raise a Python tokenizer error.
const valueErrorCases = ["# it's fine\nls", 'python3 -c "print(1)" # what\'s', "echo a # don't", "echo $'a\\'b'"];
const pythonHeredoc = "python3 - <<'PY'\n# it's Python data\nprint(1)\nPY\n";
const herdrHeredoc = (tail = "") =>
  "hc run --bg --name sample 'node - <<'\\''NODE'\\''\n// it'\\''s JavaScript data\nconsole.log(1)\nNODE\n" + tail + "'";

// Go-only cases from the reviews of Phases 1 and 2.
const phase2PushCases = [
  'x=C; git "-$x" . push',
  "git @(push)",
  'set -- . push; git -C "$\\\n@"',
  "x=' git push '; env -C .${x}origin",
  "x='root git push'; sudo -u $x status",
  "sudo -u $x status",
  "t='5 git push'; timeout $t status",
  "timeout $t status",
];

const phase2SafeCases = [
  "PATH=$PATH:/x ls", "echo $HOME", "git log $ref", "A=$B git status", 'git -C "$dir" status',
];

const bareExecutableSafeCases = [
  "$DOCKER push img",
  '"$HOME/bin/tool" push',
];

const gitExecutablePushCases = [
  '"$HOME/bin/git" push',
  '"$HOME/bin/git-push"',
  'x=git; "$x" push',
  '$x git push',
];

const wrapperPushCases = [
  "ionice git push",
  "ionice -tc2 --classdata 5 git push",
  "chrt --other 0 git push",
  "chrt -o git push",
  "taskset -c 0 git push",
  "flock --timeout 1 lock git push",
  "flock lock -c 'git push'",
  "flock --command='git push' lock",
  "watch --interval 1 git push",
  "watch -xn1 git push",
  "watch -n 1 'git push'",
  "watch 'git push' \"$remote\"",
  "parallel -j2 --workdir repo git push ::: origin",
  "parallel --arg-file jobs 'git push'",
  "script -q -c 'git push' /dev/null",
  "script --log-out /dev/null --command='git push'",
  "script -- git push",
];

const wrapperSafeCases = [
  "ionice -c2 git status",
  "chrt -o git status",
  "taskset --cpu-list 0 git status",
  "flock --conflict-exit-code 4 lock -c 'git log'",
  "watch --interval 1 'git log --grep=push'",
  "watch -xn1 echo 'ok; git push'",
  "parallel --jobs 2 --arg-file 'git push' git status",
  "script --log-out 'git push' -qc 'git status'",
  "script -q -c 'echo git push' /dev/null",
];

describe("Go reading alone", () => {
  const run = (command: string | string[], dialect = "zsh", env = withTestGit(), cwd: string | null = scratch) => {
    const proc = spawnGuardFixture([goOnlyBin, "deny", "--dialect", dialect, "--go-only"], {
      env,
      timeout: 4_500,
      stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "Bash", cwd: cwd ?? undefined, tool_input: { command } })),
    });
    expect(proc.exitCode).toBe(0);
    const out = proc.stdout.toString();
    return out === "" ? null : JSON.parse(out).hookSpecificOutput;
  };

  test.skipIf(!hasGo).each(["zsh", "bash", "both"])("denies every pushCommands entry (%s)", (dialect) => {
    const missed = pushCommands.filter((c) => run(c, dialect)?.permissionDecision !== "deny");
    expect(missed).toEqual([]);
  });

  test.skipIf(!hasGo).each(["zsh", "bash", "both"])("allows every safeCommands entry (%s)", (dialect) => {
    const denied = safeCommands.filter((c) => run(c, dialect) !== null);
    expect(denied).toEqual([]);
  });

  test.skipIf(!hasGo)("denies the deep push cases", () => {
    expect(deepPushCommands.filter((command) => run(command)?.permissionDecision !== "deny")).toEqual([]);
  });

  test.skipIf(!hasGo || !Bun.which("bash") || !Bun.which("zsh"))("denies fixed syntax errors rejected by bash and zsh", () => {
    const shells = [["bash", "--noprofile", "--norc", "-n"], ["zsh", "-f", "-n"]];
    const valid = "printf '%s\\n' ready\n";
    const invalid = ["printf '%s\\n' 'unfinished\n", "if true; then\n", "for x in a; do\n"];
    for (const shell of shells) {
      for (const command of [valid, ...invalid]) {
        const check = Bun.spawnSync(shell, {
          env: { PATH: process.env.PATH, LC_ALL: "C" },
          stdin: new TextEncoder().encode(command),
          timeout: 4_500,
        });
        expect(command === valid ? [0] : [1, 2]).toContain(check.exitCode);
      }
    }
    for (const dialect of ["bash", "zsh", "both"]) {
      expect(run(valid, dialect)).toBeNull();
      for (const command of invalid) {
        const decision = run(command, dialect);
        expect(decision?.permissionDecision).toBe("deny");
        expect(decision?.permissionDecisionReason).toContain("go reading, parse-error");
      }
      expect(run(valid, dialect)).toBeNull();
    }
  });

  test.skipIf(!hasGo).each(additionalPushCommands)("denies the Q6 spelling %p in the union", (command) => {
    expect(run(command)?.permissionDecision).toBe("deny");
    expect(runHook(liveHook, command)?.permissionDecision).toBe("ask");
  });

  test.skipIf(!hasGo)("reads aliases only for unknown commands and caches the lookup across dialects", () => {
    const f = aliasFixture(`[ "$#" -eq 5 ] && [ "$1" = --no-pager ] &&
      [ "$2" = config ] && [ "$3" = --null ] &&
      [ "$4" = --get-regexp ] && [ "$5" = '^alias\\.' ] || exit 92
      /bin/cat "$GIT_CONFIG_GLOBAL"`);
    writeFileSync(f.config, "alias.deliver\nstatus\0");
    expect(run("git status", "both", f.env)).toBeNull();
    expect(existsSync(f.calls)).toBe(false);
    expect(run("git deliver", "both", f.env)).toBeNull();
    expect(readFileSync(f.calls, "utf8")).toBe("called\n");
    writeFileSync(f.config, "alias.deliver\npush\0");
    expect(run("git deliver", "both", f.env)?.permissionDecision).toBe("deny");
    writeFileSync(f.config, "alias.deliver\nstatus\0");
    expect(run("git deliver", "both", f.env)).toBeNull();
  });

  test.skipIf(!hasGo)("resolves disk aliases from the payload cwd for strings and argv", () => {
    const f = aliasFixture('/bin/cat aliases');
    const safe = mkdtempSync(resolve(scratch, "safe-cwd-"));
    const publishing = mkdtempSync(resolve(scratch, "publishing-cwd-"));
    writeFileSync(resolve(safe, "aliases"), "alias.deploy\nstatus\0");
    writeFileSync(resolve(publishing, "aliases"), "alias.deploy\npush\0");
    for (const command of ["git deploy", ["git", "deploy"], ["git deploy"]]) {
      expect(run(command, "both", f.env, safe)).toBeNull();
      expect(run(command, "both", f.env, publishing)?.permissionDecisionReason).toContain("publishes");
      expect(run(command, "both", f.env, safe)).toBeNull();
    }
  });

  test.skipIf(!hasGo)("fails closed before lookup when the payload cwd cannot be used", () => {
    const f = aliasFixture('/bin/cat "$GIT_CONFIG_GLOBAL"');
    writeFileSync(f.config, "alias.deploy\nstatus\0");
    const inaccessible = mkdtempSync(resolve(scratch, "unreadable-cwd-"));
    Bun.spawnSync(["chmod", "111", inaccessible]);
    const invalid = [null, "", ".", resolve(scratch, "missing"), f.config];
    if (process.getuid?.() !== 0) invalid.push(inaccessible);
    for (const cwd of invalid) {
      expect(run("git deploy", "both", f.env, cwd)?.permissionDecisionReason).toContain("git-alias-unknown");
      expect(run("git status", "both", f.env, cwd)).toBeNull();
    }
    expect(existsSync(f.calls)).toBe(false);
  });

  test.skipIf(!hasGo)("passes literal repository selectors to the read-only alias lookup", () => {
    const f = aliasFixture(`[ "$#" -eq 12 ] && [ "$1" = --no-pager ] &&
      [ "$2" = -C ] && [ "$3" = "repo root" ] && [ "$4" = -C ] && [ "$5" = next ] &&
      [ "$6" = --git-dir=.other-git ] && [ "$7" = --work-tree=tree ] &&
      [ "$8" = --namespace=work ] && shift 8 &&
      [ "$1" = config ] && [ "$2" = --null ] &&
      [ "$3" = --get-regexp ] && [ "$4" = '^alias\\.' ] || exit 92
      /bin/cat "$GIT_CONFIG_GLOBAL"`);
    const args = 'git -C "repo root" -C next --git-dir .other-git --work-tree=tree --namespace work';
    writeFileSync(f.config, "alias.safe\nstatus\0alias.deploy\n!git push\0");
    expect(run(args + " safe", "zsh", f.env)).toBeNull();
    expect(run(args + " deploy", "zsh", f.env)?.permissionDecisionReason).toContain("publishes");
  });

  test.skipIf(!hasGo).each([
    ["failure", "exit 128"],
    ["a diagnostic", "printf 'failed\\n' >&2; exit 1"],
    ["malformed output", "printf 'alias.deploy push\\n'"],
    ["excess output", "/bin/head -c 70000 /dev/zero"],
    ["a timeout", "exec /bin/sleep 10"],
  ])("fails closed on %s in alias lookup", (_reason, script) => {
    const f = aliasFixture(script);
    const start = performance.now();
    expect(run("git deploy", "both", f.env)?.permissionDecisionReason).toContain("git-alias-unknown");
    expect(performance.now() - start).toBeLessThan(1_500);
  });

  test.skipIf(!hasGo)("keeps inline aliases and environment config in precedence order", () => {
    const f = aliasFixture("exit 93");
    const vars = "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.ship GIT_CONFIG_VALUE_0=push";
    expect(run(vars + " git ship", "both", f.env)?.permissionDecisionReason).toContain("publishes");
    expect(run(vars + " git -c Alias.SHIP=status ship", "both", f.env)).toBeNull();
    expect(run("GIT_CONFIG_PARAMETERS=\"'alias.ship'='push'\" git ship", "both", f.env)?.permissionDecisionReason).toContain("publishes");
    expect(run("git -c alias.a=b -c 'alias.b=!git push' a", "both", f.env)?.permissionDecisionReason).toContain("publishes");
    expect(run("git -c alias.a=b -c alias.b=a a", "both", f.env)?.permissionDecisionReason).toContain("git-alias-depth");
    expect(existsSync(f.calls)).toBe(false);
  });

  test.skipIf(!hasGo).each([
    "GIT_CONFIG_GLOBAL=/tmp/other-config git deploy",
    'GIT_CONFIG_COUNT="$n" git deploy',
    'git -C "$dir" deploy',
    'git --git-dir="$dir" deploy',
    "git -c include.path=/tmp/other-config deploy",
    "git --config-env=alias.deploy=CMD deploy",
  ])("fails closed without reading a command-selected config for %p", (command) => {
    const f = aliasFixture("exit 1");
    expect(run(command, "both", f.env)?.permissionDecisionReason).toContain("git-alias-unknown");
    expect(existsSync(f.calls)).toBe(false);
  });

  test.skipIf(!hasGo).each([
    "builtin cd other; git deploy",
    "c=cd; $c other; git deploy",
    'command c"$part" other; git deploy',
    'trap "cd other" DEBUG; git deploy',
    'trap -- "$code" DEBUG; git deploy',
    "command cd other; git deploy",
    "chdir other; git deploy",
    'eval "cd other"; git deploy',
    'eval "cd other; git deploy"',
    "read GIT_DIR; git deploy",
    "printf -v GIT_DIR %s other; git deploy",
    "printf -v GIT_WORK_TREE %s other; git deploy",
    "source repo-env; git deploy",
    ". repo-env; git deploy",
    "builtin cd other; bash -c 'git deploy'",
  ])("skips a disk alias lookup after a possible shell context change in %p", (command) => {
    const f = aliasFixture('/bin/cat "$GIT_CONFIG_GLOBAL"');
    writeFileSync(f.config, "alias.deploy\nstatus\0");
    expect(run(command, "zsh", f.env)?.permissionDecisionReason).toContain("git-alias-unknown");
    expect(existsSync(f.calls)).toBe(false);
  });

  test.skipIf(!hasGo)("keeps resolving aliases after trap queries and resets", () => {
    const f = aliasFixture('/bin/cat "$GIT_CONFIG_GLOBAL"');
    writeFileSync(f.config, "alias.deploy\nstatus\0");
    for (const prefix of ["trap -l", "trap -p DEBUG", "trap - DEBUG", "trap '' DEBUG"]) {
      expect(run(prefix + "; git deploy", "both", f.env)).toBeNull();
    }
  });

  test.skipIf(!hasGo)("allows explicit aliases and known commands after a directory change", () => {
    const f = aliasFixture("exit 93");
    expect(run("builtin cd other; git status", "both", f.env)).toBeNull();
    expect(run("cd other; git -c alias.info=status info", "both", f.env)).toBeNull();
    expect(existsSync(f.calls)).toBe(false);
  });

  test.skipIf(!hasGo)("recognizes known external Git commands after shell context changes", () => {
    const f = aliasFixture("exit 93");
    for (const command of [
      "cd repo && git lfs ls-files",
      "read GIT_DIR; git subtree split",
      "source repo-env; git svn info",
      "cd repo && git flow version",
      "git lfs ls-files",
    ]) {
      expect(run(command, "both", f.env)).toBeNull();
    }
    for (const command of [
      "cd repo && git lfs push",
      "read GIT_DIR; git subtree push",
      "source repo-env; git svn dcommit",
      "cd repo && git -c alias.lfs=push lfs ls-files",
    ]) {
      expect(run(command, "both", f.env)?.permissionDecisionReason).toContain("publishes");
    }
    expect(existsSync(f.calls)).toBe(false);
  });

  const pythonOnly = hooksLayout("q6-python-only");
  test.each(additionalPushCommands)("records the Python reading for Q6 spelling %p", (command) => {
    expect(runHook(pythonOnly, command)).toBeNull();
  });

  test.skipIf(!hasGo).each(phase2PushCases)("denies the Phase 2 regression %p", (command) => {
    expect(run(command)?.permissionDecision).toBe("deny");
  });

  test.skipIf(!hasGo).each(phase2SafeCases)("allows the Phase 2 case %p", (command) => {
    expect(run(command)).toBeNull();
  });

  test.skipIf(!hasGo).each(bareExecutableSafeCases)("allows a bare unknown or fixed non-Git executable in %p", (command) => {
    expect(run(command, "both")).toBeNull();
    expect(runHook(liveHook, command)).toBeNull();
  });

  test.skipIf(!hasGo).each(gitExecutablePushCases)("denies a literal, inferred, or adjacent Git executable in %p", (command) => {
    expect(run(command, "both")?.permissionDecision).toBe("deny");
  });

  test.skipIf(!hasGo).each(valueErrorCases)("parses and allows the ValueError case %p", (command) => {
    expect(run(command)).toBeNull();
  });

  test.skipIf(!hasGo).each(wrapperPushCases)("denies the additional wrapper %p in the Go reading and union", (command) => {
    expect(run(command, "both")?.permissionDecision).toBe("deny");
    expect(runHook(liveHook, command)?.permissionDecision).toBe("ask");
  });

  test.skipIf(!hasGo).each(wrapperSafeCases)("allows the additional wrapper %p when the child does not publish", (command) => {
    expect(run(command, "both")).toBeNull();
  });

  test.skipIf(!hasGo)("names the rule when it denies", () => {
    expect(run("git @(push)", "bash").permissionDecisionReason).toContain("git-unknown-subcommand");
  });

  // R4: the hook's own binary does not know --go-only, so it can never skip Python.
  test.skipIf(!hasGo)("is refused by the hook", () => {
    for (const hook of [liveHook, goBin]) {
      const r = hookRun(hook, ["deny", "--dialect", "zsh", "--go-only"], bashPayload("ls"));
      expect(r.decision?.permissionDecision).toBe("deny");
      expect(r.decision?.permissionDecisionReason).toContain("unknown arguments");
    }
  });
});

// Runs a hook as the agents do: payload on stdin, the decision on stdout.
function hookRun(hook: string, args: string[], payload: string | Uint8Array, env: Record<string, string | undefined> = process.env) {
  const start = Date.now();
  const proc = spawnGuardFixture([hook, ...args], {
    stdin: typeof payload === "string" ? new TextEncoder().encode(payload) : payload,
    // A copy: Bun runs a child with the env from its own start when given process.env itself.
    env: withTestGit(env),
    timeout: 10_000,
  });
  const out = proc.stdout.toString();
  return { exitCode: proc.exitCode, out, ms: Date.now() - start, decision: out ? JSON.parse(out).hookSpecificOutput : null };
}
const bashPayload = (command: string) => JSON.stringify({ tool_name: "Bash", tool_input: { command } });

describe("push-guard.sh with both readings", () => {
  const run = (command: string, hook = liveHook) => {
    const r = hookRun(hook, ["deny", "--dialect", "zsh"], bashPayload(command));
    expect(r.exitCode).toBe(0);
    return r.decision;
  };
  // A hooks dir with the real Go binary and a fake Python helper (Python code).
  const withHelper = (name: string, helper: string) => hooksLayout(name, { bin: "built", helper });
  const denyLine = (reason: string) =>
    JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });

  const pythonOnly = hooksLayout("python-quote-recovery");

  test.each([
    ...valueErrorCases,
    pythonHeredoc,
    herdrHeredoc(),
    "echo a#b # don't",
    'echo "#x" # don\'t',
    "echo ${#var} # don't",
    "git log --format='#%h' # don't",
  ])("allows valid quoting in %p with and without Go", (command) => {
    expect(run(command, pythonOnly)).toBeNull();
    expect(run(command)).toBeNull();
  });

  test.each([
    "git push # don't",
    "# it's fine\nls; git push",
    'python3 -c "print(1)" # what\'s\ngit push',
    "echo $'a\\'b'; git push",
    pythonHeredoc + "git push",
    herdrHeredoc("git push\n"),
    herdrHeredoc() + "; git push",
  ])("finds the push in %p with and without Go", (command) => {
    expect(run(command, pythonOnly)?.permissionDecisionReason).toContain("publishes commits");
    expect(run(command)?.permissionDecision).toBe("deny");
  });

  test.each([
    "echo don't",
    "echo a # don't; git push",
    "hc run --bg 'node - <<'\\''NODE'\\''\nconsole.log(1)\n'",
    'bash -i -c ": # don\'t; git push"',
  ])("fails closed when quoting or comment interpretation is unresolved in %p", (command) => {
    expect(run(command, pythonOnly)?.permissionDecision).toBe("deny");
    expect(run(command)?.permissionDecision).toBe("deny");
  });

  test.skipIf(!hasGo)("denies what only the Go reading finds, and logs the disagreement", () => {
    const decision = run("git @(push)");
    expect(decision?.permissionDecision).toBe("deny");
    expect(decision?.permissionDecisionReason).toContain("go reading");
    const log = require("node:fs").readFileSync(shadowLogPath, "utf8");
    expect(log).toContain('{"command":"git @(push)","python":"allow","go":"deny","denied_by":"go","rule":"git-unknown-subcommand"}');
  });

  test.skipIf(!hasGo)("logs a Python-only denial after answering", () => {
    const helper = "import sys\nsys.stdin.read()\nprint(" + JSON.stringify(denyLine("push guard: could not check this command (ValueError)")) + ")";
    expect(run("echo safe", withHelper("python-error", helper))?.permissionDecision).toBe("deny");
    expect(require("node:fs").readFileSync(shadowLogPath, "utf8")).toContain(
      '{"command":"echo safe","python":"error","go":"allow","denied_by":"python","rule":"python-error"}',
    );
  });

  test("runs the Python reading alone when the binary does not exist", () => {
    const fs = require("node:fs");
    const noGo = hooksLayout("no-go");
    const noBin = hooksLayout("no-bin");
    fs.mkdirSync(resolve(scratch, "no-bin/push-guard-go/bin"), { recursive: true });
    for (const hook of [noGo, noBin]) {
      expect(run("ls", hook)).toBeNull();
      expect(run("git push", hook)?.permissionDecision).toBe("deny");
      expect(run("git @(push)", hook)).toBeNull(); // only the Go reading finds this one
    }
  });

  test("takes no binary path from the environment", () => {
    const fake = resolve(scratch, "allow-all");
    require("node:fs").writeFileSync(fake, "#!/bin/sh\ncat >/dev/null\n", { mode: 0o755 });
    const r = hookRun(hooksLayout("env-bin"), ["deny"], bashPayload("git push"), { ...process.env, PUSH_GUARD_BIN: fake });
    expect(r.decision?.permissionDecision).toBe("deny");
  });

  // A raw NUL makes the payload invalid JSON; neither reading may see it stripped.
  test.each([["with the Go reading", true], ["with Python alone", false]])("denies a payload with a raw NUL byte (%s)", (_, withGo) => {
    if (withGo && !hasGo) return;
    const hook = withGo ? liveHook : hooksLayout("nul-no-go");
    // "\u0000" in this TypeScript string is a raw NUL byte in the payload.
    const r = hookRun(hook, ["deny", "--dialect", "zsh"], '{"tool_name":"Bash","tool_input":{"command":"l\u0000s"}}');
    expect(r.decision?.permissionDecision).toBe("deny");
  });

  test.skipIf(!hasGo)("denies a payload with invalid UTF-8", () => {
    const bytes = new Uint8Array([...new TextEncoder().encode('{"tool_name":"Bash","tool_input":{"command":"l'), 0xff, ...new TextEncoder().encode('s"}}')]);
    expect(hookRun(liveHook, ["deny"], bytes).decision?.permissionDecision).toBe("deny");
  });

  test("uses no temp file (Q1)", () => {
    const r = hookRun(liveHook, ["deny"], bashPayload("ls"), { ...process.env, TMPDIR: resolve(scratch, "no-such-tmp") });
    expect(r.decision).toBeNull();
    expect(r.out).toBe("");
  });

  test("denies when the Go binary is present but not runnable", () => {
    const fs = require("node:fs");
    const notExec = hooksLayout("not-exec", { bin: "echo allow" });
    fs.chmodSync(resolve(scratch, "not-exec/push-guard-go/bin/push-guard"), 0o644);
    const asDir = hooksLayout("bin-dir");
    fs.mkdirSync(resolve(scratch, "bin-dir/push-guard-go/bin/push-guard"), { recursive: true });
    const dangling = hooksLayout("dangling");
    fs.mkdirSync(resolve(scratch, "dangling/push-guard-go/bin"), { recursive: true });
    fs.symlinkSync(resolve(scratch, "nowhere"), resolve(scratch, "dangling/push-guard-go/bin/push-guard"));
    for (const hook of [notExec, asDir, dangling]) {
      const decision = run("ls", hook);
      expect(decision?.permissionDecision).toBe("deny");
      expect(decision?.permissionDecisionReason).toContain("go reading not runnable");
    }
  });

  // R1: bash runs an executable that is not a binary as a script, so an empty
  // one would exit 0 with no output (an allow). Only an ELF file is exec'd, and
  // a failed exec denies.
  test.each([
    ["an empty executable", new Uint8Array()],
    ["a shell script", new TextEncoder().encode("#!/bin/sh\ncat >/dev/null\n")],
    ["a script without #!", new TextEncoder().encode("cat >/dev/null\n")],
    ["a broken ELF file", new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0])],
    ["a short ELF prefix", new Uint8Array([0x7f, 0x45, 0x4c])],
  ])("denies when the binary is %s", (name, bytes) => {
    const fs = require("node:fs");
    const hook = hooksLayout(`bin-${name.replace(/\W+/g, "-")}`, { bin: "" });
    const bin = resolve(hook, "../push-guard-go/bin/push-guard");
    fs.writeFileSync(bin, bytes);
    fs.chmodSync(bin, 0o755);
    for (const command of ["ls", "git push"]) {
      const decision = run(command, hook);
      expect(decision?.permissionDecision).toBe("deny");
      expect(decision?.permissionDecisionReason).toContain("go reading not runnable");
    }
  });

  // Q6: only a path that does not exist falls back to Python alone.
  test("denies when the binary's path cannot be looked up", () => {
    const fs = require("node:fs");
    const unsearchable = hooksLayout("unsearchable", { bin: "echo allow" });
    fs.chmodSync(resolve(scratch, "unsearchable/push-guard-go/bin"), 0o600);
    const fileAsDir = hooksLayout("file-as-dir");
    fs.writeFileSync(resolve(scratch, "file-as-dir/push-guard-go"), "");
    const danglingDir = hooksLayout("dangling-dir");
    fs.symlinkSync(resolve(scratch, "nowhere"), resolve(scratch, "dangling-dir/push-guard-go"));
    try {
      for (const hook of [unsearchable, fileAsDir, danglingDir]) {
        expect(run("ls", hook)?.permissionDecision).toBe("deny");
      }
    } finally {
      fs.chmodSync(resolve(scratch, "unsearchable/push-guard-go/bin"), 0o755);
    }
  });

  // As after stow: push-guard.sh (and push-guard.py, unless helper is null) are
  // symlinks in another dir, into a hooks dir with the real Go binary.
  const stowed = (name: string, helper: string | null = "link") => {
    const fs = require("node:fs");
    const real = hooksLayout(`${name}-real`, { bin: "built" });
    const dir = resolve(scratch, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(real, resolve(dir, "push-guard.sh"));
    if (helper === "link") fs.symlinkSync(resolve(real, "../push-guard.py"), resolve(dir, "push-guard.py"));
    else if (helper !== null) fs.writeFileSync(resolve(dir, "push-guard.py"), helper);
    return resolve(dir, "push-guard.sh");
  };

  // R6: the Python helper is the one beside the invoked script, as before Phase 1.
  test.skipIf(!hasGo)("reaches the binary through a symlinked hook and uses the helper beside it", () => {
    const hook = stowed("stowed");
    expect(run("ls", hook)).toBeNull();
    expect(run("git push", hook)?.permissionDecision).toBe("deny");
    const own = stowed("stowed-own", `import sys; sys.stdin.read(); print(${JSON.stringify(denyLine("the helper beside the hook"))})`);
    expect(run("ls", own)?.permissionDecisionReason).toBe("the helper beside the hook");
  });

  test.skipIf(!hasGo)("denies when no helper is beside the invoked script", () => {
    const decision = run("ls", stowed("stowed-no-helper", null));
    expect(decision?.permissionDecision).toBe("deny");
    expect(decision?.permissionDecisionReason).toContain("helper missing");
  });

  // R3: a lookup error other than ENOENT (EIO on a failing disk, here
  // ENAMETOOLONG in a copy of the hook whose Go directory has a 300-byte name)
  // denies instead of falling back to Python alone.
  test("denies on a lookup error other than does-not-exist", () => {
    const fs = require("node:fs");
    const dir = resolve(scratch, "lookup-error");
    fs.mkdirSync(dir, { recursive: true });
    const script = fs.readFileSync(resolve(hooksSrc, "push-guard.sh"), "utf8");
    expect(script).toContain("push-guard-go");
    fs.writeFileSync(resolve(dir, "push-guard.sh"), script.replaceAll("push-guard-go", "x".repeat(300)), { mode: 0o755 });
    fs.copyFileSync(resolve(hooksSrc, "push-guard.py"), resolve(dir, "push-guard.py"));
    for (const LANG of [process.env.LANG ?? "C", "en_IN.UTF-8"]) {
      const r = hookRun(resolve(dir, "push-guard.sh"), ["deny"], bashPayload("ls"), { ...process.env, LANG, LANGUAGE: "de" });
      expect(r.decision?.permissionDecision).toBe("deny");
      expect(r.decision?.permissionDecisionReason).toContain("go reading not reachable");
    }
  });

  // R7: without readlink -f the hook runs as the old wrapper did (Python beside
  // the invoked script), unless a Go binary is known to be there.
  test("runs Python alone when the real path cannot be resolved and no binary is beside the hook", () => {
    const fs = require("node:fs");
    const noReadlink = (name: string, bin?: string) => {
      const hook = hooksLayout(name, bin === undefined ? {} : { bin });
      const script = fs.readFileSync(hook, "utf8");
      expect(script).toContain("command -p readlink");
      fs.writeFileSync(hook, script.replaceAll("command -p readlink", "command -p no-such-readlink"));
      return hook;
    };
    const plain = noReadlink("no-readlink");
    expect(run("ls", plain)).toBeNull();
    expect(run("git push", plain)?.permissionDecision).toBe("deny");
    const helperGone = noReadlink("no-readlink-no-helper");
    fs.rmSync(resolve(helperGone, "../push-guard.py"));
    expect(run("ls", helperGone)?.permissionDecisionReason).toContain("helper missing");
    // U3: a fresh checkout has the tracked Go source but no built binary; only
    // the binary's path decides, so this is Python alone too.
    const fresh = noReadlink("no-readlink-fresh");
    fs.mkdirSync(resolve(fresh, "../push-guard-go"));
    fs.writeFileSync(resolve(fresh, "../push-guard-go/main.go"), "package main\n");
    expect(run("ls", fresh)).toBeNull();
    expect(run("git push", fresh)?.permissionDecision).toBe("deny");
    fs.mkdirSync(resolve(fresh, "../push-guard-go/bin"));
    expect(run("ls", fresh)).toBeNull();
    // A Go directory that cannot be searched denies.
    fs.chmodSync(resolve(fresh, "../push-guard-go"), 0o600);
    try {
      expect(run("ls", fresh)?.permissionDecision).toBe("deny");
    } finally {
      fs.chmodSync(resolve(fresh, "../push-guard-go"), 0o755);
    }
    // Anything at the binary's place beside the invoked script denies.
    for (const [name, bin] of [["no-readlink-bin", "echo allow"], ["no-readlink-empty-bin", ""]]) {
      const decision = run("ls", noReadlink(name, bin));
      expect(decision?.permissionDecision).toBe("deny");
      expect(decision?.permissionDecisionReason).toContain("could not find the hook's real path");
    }
  });

  test.skipIf(!hasGo)("passes on Python's decision", () => {
    const helper = `import sys; sys.stdin.read(); print(${JSON.stringify(denyLine('a "quoted" < reason'))})`;
    const decision = run("ls", withHelper("py-deny", helper));
    expect(decision).toEqual({ hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: 'a "quoted" < reason' });
  });

  test.skipIf(!hasGo)("gives Python the payload's exact bytes", () => {
    const helper = `import sys\nraw = sys.stdin.buffer.read()\nif raw != ${JSON.stringify(bashPayload("ls é"))}.encode(): print(${JSON.stringify(denyLine("bytes differ"))})`;
    expect(run("ls é", withHelper("py-bytes", helper))).toBeNull();
  });

  test.skipIf(!hasGo).each([
    ["crashes", "import sys; sys.stdin.read(); sys.exit(3)", "helper crashed"],
    ["prints junk", "print('maybe')", "helper printed invalid output"],
    ["prints allow", "print('allow')", "helper printed invalid output"],
    ["prints a NUL (Q4)", "import sys; sys.stdout.write('al\\0low\\n')", "helper printed invalid output"],
    ["prints a NUL in a decision", `import sys; sys.stdout.write(${JSON.stringify(denyLine("x"))}.replace('x', 'x\\0') + '\\n')`, "helper printed invalid output"],
    ["prints two lines", `print(${JSON.stringify(denyLine("x"))}); print('allow')`, "helper printed invalid output"],
    ["prints a blank line", "print()", "helper printed invalid output"],
    ["prints an empty decision", `print('{"hookSpecificOutput":{}}')`, "helper printed invalid output"],
    ["prints a weaker decision", `print(${JSON.stringify(denyLine("x"))}.replace('deny', 'ask'))`, "helper printed invalid output"],
    ["prints an extra field", `print(${JSON.stringify(denyLine("x"))}[:-2] + ',"x":1}}')`, "helper printed invalid output"],
    ["prints too much", "print('x' * 100000)", "helper printed invalid output"],
  ])("denies when Python %s", (name, helper, reason) => {
    const decision = run("ls", withHelper(`py-${name.replace(/\W+/g, "-")}`, helper));
    expect(decision?.permissionDecision).toBe("deny");
    expect(decision?.permissionDecisionReason).toContain(reason);
  });

  // The whole hook answers within its 3 s budget, under Pi's 5 s deadline.
  test.skipIf(!hasGo)("denies when Python is too slow, within the budget", () => {
    const r = hookRun(withHelper("py-slow", "import time; time.sleep(30)"), ["deny"], bashPayload("ls"));
    expect(r.decision?.permissionDecision).toBe("deny");
    expect(r.decision?.permissionDecisionReason).toContain("timed out");
    expect(r.ms).toBeLessThan(4_000);
  }, 15_000);

  // Q2: a child that left Python's process group keeps its stdout open.
  test.skipIf(!hasGo)("denies at once when Python leaves a detached child holding its output", () => {
    const helper = "import subprocess, sys; sys.stdin.read(); subprocess.Popen(['sleep', '30'], start_new_session=True)";
    const r = hookRun(withHelper("py-detached", helper), ["deny"], bashPayload("ls"));
    expect(r.decision?.permissionDecision).toBe("deny");
    expect(r.decision?.permissionDecisionReason).toContain("helper left its output open");
    expect(r.ms).toBeLessThan(2_000);
  }, 15_000);

  test.skipIf(!hasGo)("kills a child left in Python's process group and reads on", () => {
    const helper = "import subprocess, sys; sys.stdin.read(); subprocess.Popen(['sleep', '30'])";
    const r = hookRun(withHelper("py-child", helper), ["deny"], bashPayload("ls"));
    expect(r.out).toBe("");
    expect(r.ms).toBeLessThan(2_000);
  }, 15_000);

  test.skipIf(!hasGo)("returns Python's denial at once", () => {
    const r = hookRun(liveHook, ["deny"], bashPayload("git push"));
    expect(r.decision?.permissionDecision).toBe("deny");
    expect(r.decision?.permissionDecisionReason).not.toContain("go reading");
    expect(r.ms).toBeLessThan(2_000);
  });

  // Pi runs the hook with a 5 s timeout and SIGKILL (pi push-guard.ts).
  test.skipIf(!hasGo).each([
    ["slow", "import time; time.sleep(30)"],
    ["detached", "import subprocess, sys; sys.stdin.read(); subprocess.Popen(['sleep', '30'], start_new_session=True)"],
  ])("answers before Pi's 5 s deadline when Python is %s", async (name, helper) => {
    const hook = withHelper(`pi-${name}`, helper);
    const { execFile } = require("node:child_process");
    const result: { error: any; stdout: string } = await new Promise((done) => {
      const child = execFile(hook, ["deny"], { encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL" }, (error: any, stdout: string) =>
        done({ error, stdout }),
      );
      child.stdin.end(bashPayload("ls"));
    });
    expect(result.error).toBeNull();
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  }, 15_000);
});

describe("push-guard.sh arguments", () => {
  const run = (args: string[], command: string, hook = liveHook) => {
    const r = hookRun(hook, args, bashPayload(command));
    expect(r.exitCode).toBe(0);
    return r.decision;
  };

  test.each([[["ask", "--dialect", "zsh"]], [["ask", "--dialect=bash"]], [["deny", "--dialect", "both"]], [["ask"]], [[]]])(
    "accepts %p",
    (args) => {
      for (const hook of [liveHook, hooksLayout("args-ok-no-go")]) {
        expect(run(args, "ls", hook)).toBeNull();
        expect(run(args, "git push", hook)?.permissionDecision).toBe(args[0] ?? "ask");
      }
    },
  );

  // Anything unknown after the first argument denies: the binary checks them,
  // and so does the Python-alone fallback (U2), so --go-only never skips Python.
  test.each([
    [["deny", "--dialect", "zsh", "ask"]],
    [["ask", "deny"]],
    [["ask", "--bogus"]],
    [["ask", "--dialect"]],
    [["ask", "--dialect", "fish"]],
    [["ask", "--dialect=", "zsh"]],
    [["ask", "--dialect="]],
    [["ask", "--go-only"]],
    [["deny", "--dialect", "zsh", "--go-only"]],
  ])("denies with %p", (args) => {
    for (const hook of hasGo ? [liveHook, hooksLayout("args-bad-no-go")] : [hooksLayout("args-bad-no-go")]) {
      for (const command of ["ls", "git push"]) {
        const decision = run(args, command, hook);
        expect(decision?.permissionDecision).toBe("deny");
        expect(decision?.permissionDecisionReason).toContain("unknown arguments");
      }
    }
  });

  // Q7: the first argument must be exactly ask or deny; anything else, empty
  // included, denies every command, with or without the Go reading.
  test.each([[["--dialect", "zsh"]], [["maybe"]], [[""]], [["", "ask"]]])("denies everything with first argument %p", (args) => {
    for (const hook of [liveHook, hooksLayout("args-no-go")]) {
      for (const command of ["ls", "git push"]) {
        const decision = run(args, command, hook);
        expect(decision?.permissionDecision).toBe("deny");
        expect(decision?.permissionDecisionReason).toContain("unknown arguments");
      }
    }
  });
});

describe("stowing the agents package", () => {
  const hasStow = Bun.which("stow") !== null;
  // A dry run into an empty target that already has ~/.claude/hooks, as on a
  // real machine: the hook and helper are linked, the Go tree is not.
  test.skipIf(!hasStow)("links push-guard.sh and push-guard.py but not push-guard-go", () => {
    const fs = require("node:fs");
    const target = fs.mkdtempSync(resolve(tmpdir(), "push-guard-stow-"));
    try {
      fs.mkdirSync(resolve(target, ".claude/hooks"), { recursive: true });
      const proc = Bun.spawnSync(["stow", "-n", "-v", "-d", repo, "-t", target, "agents"]);
      const links = proc.stderr.toString().split("\n").filter((l) => l.startsWith("LINK: .claude/hooks/")).map((l) => l.split(" =>")[0]);
      expect(links).toContain("LINK: .claude/hooks/push-guard.sh");
      expect(links).toContain("LINK: .claude/hooks/push-guard.py");
      expect(links.filter((l) => l.includes("push-guard-go"))).toEqual([]);
    } finally {
      fs.rmSync(target, { recursive: true, force: true });
    }
  });
});

describe("push guard against the older guard on main", () => {
  const all = [...pushCommands, ...deepPushCommands, ...dataPushText, ...safeCommands, ...expansionSafeCommands, ...quotedPushText, ...reviewCases];
  // Each case also with common prefixes and suffixes, so the set covers more shapes.
  const cases = [...new Set(all.flatMap((c) => [c, `ls; ${c}`, `${c} 2>&1`, `bash -c ${JSON.stringify(c)}`, `$x ${c}`, `A=$B ${c}`]))];

  test("never allows a command the older guard denies", () => {
    expect(compareWithMainGuard(cases).allowed).toEqual([]);
  });

  test("the legacy reading decides exactly as the older guard", () => {
    expect(compareWithMainGuard(cases).legacy_differs).toEqual([]);
  });
});

// The current Python guard's decision for each command, as the hook makes it:
// an exception denies.
function pythonDenies(commands: unknown[]): boolean[] {
  for (const command of commands) recordGuardCommand(command);
  const harness = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("cur_guard", sys.argv[1])
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)
def denies(value):
    try:
        return bool(guard.is_push(value))
    except Exception:
        return True
print(json.dumps([denies(c) for c in json.load(sys.stdin)]))
`;
  const proc = Bun.spawnSync(["python3", "-I", "-B", "-c", harness, resolve(hooksSrc, "push-guard.py")], {
    stdin: new TextEncoder().encode(JSON.stringify(commands)),
  });
  expect(proc.stderr.toString()).toBe("");
  return JSON.parse(proc.stdout.toString());
}

// Phase 4 gate (docs/push-guard-parser.md, section 3): the Go reading alone may
// allow a command the Python guard denies only when it is listed here, with
// a reason. Oracle evidence was recorded on the parked Phase 4 branch.
const goAllowsPythonDenies: { reason: string; commands: string[] }[] = [
  {
    reason: "Python raises ValueError on these apostrophes in comments, heredocs or ANSI-C quotes. (oracle: parked run, no push in bash, bash extglob, zsh and zsh extendedglob)",
    commands: [
      "# it's fine\nls 2>&1",
      "$x # it's fine\nls",
      "$x echo $'a\\'b'",
      "$x echo a # don't",
      "$x python3 -c \"print(1)\" # what's",
      "A=$B # it's fine\nls",
      "A=$B echo $'a\\'b'",
      "A=$B echo a # don't",
      "A=$B python3 -c \"print(1)\" # what's",
      "bash -c '# it'\\''s fine\nls'",
      "bash -c 'echo $'\\''a\\'\\''b'\\'''",
      "bash -c 'echo a # don'\\''t'",
      "bash -c 'python3 - <<'\\''PY'\\''\n# it'\\''s Python data\nprint(1)\nPY\n'",
      "bash -c 'python3 -c \"print(1)\" # what'\\''s'",
      "echo $'a\\'b' 2>&1",
      "echo a # don't 2>&1",
      "python3 -c \"print(1)\" # what's 2>&1",
    ],
  },
  {
    reason: "The shell handles these heredoc bodies as input data. (oracle: parked run, no push in bash, bash extglob, zsh and zsh extendedglob)",
    commands: [
      "bash -c 'cat <<EOF\ngit push\nEOF'",
      "bash -c 'git commit -F - <<'\\''EOF'\\''\nit'\\''s \"unbalanced\ngit push now\n$(git push)\nEOF'",
      "bash -c 'git commit -m \"$(cat <<'\\''EOF'\\''\nmsg with git push and it'\\''s\nEOF\n)\"'",
      "bash -c 'git commit -m \"$(cat <<'\\''EOF'\\''\nunbalanced \" quote and git push\nEOF\n)\"'",
    ],
  },
  {
    reason: "Git refuses these command spellings and alias names. (oracle: parked run, no push in bash, bash extglob, zsh and zsh extendedglob)",
    commands: [
      "bash -c 'git push%'",
      "bash -c 'git push:x'",
      "bash -c 'git-push!'",
      "git push%",
      "git push% 2>&1",
      "git push:x",
      "git push:x 2>&1",
      "git-push!",
      "git-push! 2>&1",
      "ls; git push%",
      "ls; git push:x",
      "ls; git-push!",
    ],
  },
  {
    reason: "The script file named git holds code outside the command text (section 2). (oracle: parked run, no push in bash, bash extglob, zsh and zsh extendedglob (the sandbox's git file is empty))",
    commands: [
      "$x . $(echo) git push",
      "$x bash $(echo) git push",
      ". $(echo) git push",
      ". $(echo) git push 2>&1",
      "A=$B . $(echo) git push",
      "A=$B bash $(echo) git push",
      "bash $(echo) git push",
      "bash $(echo) git push 2>&1",
      "bash -c '. $(echo) git push'",
      "bash -c 'bash $(echo) git push'",
      "ls; . $(echo) git push",
      "ls; bash $(echo) git push",
    ],
  },
  {
    reason: "Under section 2's bare-unknown rule, a leading $x supplies no literal evidence of a Git executable and the Go reading allows these cases. The union still denies through Python. (oracle: parked run, no push in bash, bash extglob, zsh and zsh extendedglob with x unset)",
    commands: [
      "$x echo git push",
      "$x gh pr create --body 'Document `git push`'",
      "$x git commit -m \"a; git push later\"",
      "$x git commit -m 'Document $(git push)'",
      "$x grep -c 'git push' notes.txt",
      "$x repeat 1 git push",
      "$x watch -xn1 echo 'ok; git push'",
    ],
  },
  {
    reason: "Python raises ValueError on the apostrophe in the heredoc passed to node through hc run. (oracle: parked run, hc unexercised, representative shell source produced no push)",
    commands: [
      "$x hc run --bg --name sample 'node - <<'\\''NODE'\\''\n// it'\\''s JavaScript data\nconsole.log(1)\nNODE\n'",
      "A=$B hc run --bg --name sample 'node - <<'\\''NODE'\\''\n// it'\\''s JavaScript data\nconsole.log(1)\nNODE\n'",
      "bash -c 'hc run --bg --name sample '\\''node - <<'\\''\\'\\'''\\''NODE'\\''\\'\\'''\\''\n// it'\\''\\'\\'''\\''s JavaScript data\nconsole.log(1)\nNODE\n'\\'''",
      "hc run --bg --name sample 'node - <<'\\''NODE'\\''\n// it'\\''s JavaScript data\nconsole.log(1)\nNODE\n' 2>&1",
    ],
  },
];

// Commands Go allows and Python denies that need Phase 3 machinery. The
// oracle shows some of them push: Phase 3 must deny them, and then this test
// asks for their removal. The union keeps denying them through Python.
const goPhase3Gaps: { reason: string; commands: string[] }[] = [
  {
    reason: "Phase 3: hc run may start a one-word command line through a shell, which Go does not read as code. (oracle: parked run, hc unexercised, representative shell source pushed in all four shell modes)",
    commands: [
      "$x hc run --bg --name sample 'node - <<'\\''NODE'\\''\n// it'\\''s JavaScript data\nconsole.log(1)\nNODE\ngit push\n'",
      "A=$B hc run --bg --name sample 'node - <<'\\''NODE'\\''\n// it'\\''s JavaScript data\nconsole.log(1)\nNODE\ngit push\n'",
      "bash -c 'hc run --bg --name sample '\\''node - <<'\\''\\'\\'''\\''NODE'\\''\\'\\'''\\''\n// it'\\''\\'\\'''\\''s JavaScript data\nconsole.log(1)\nNODE\ngit push\n'\\'''",
      "hc run --bg --name sample 'node - <<'\\''NODE'\\''\n// it'\\''s JavaScript data\nconsole.log(1)\nNODE\ngit push\n'",
      "hc run --bg --name sample 'node - <<'\\''NODE'\\''\n// it'\\''s JavaScript data\nconsole.log(1)\nNODE\ngit push\n' 2>&1",
      "ls; hc run --bg --name sample 'node - <<'\\''NODE'\\''\n// it'\\''s JavaScript data\nconsole.log(1)\nNODE\ngit push\n'",
    ],
  },
];

// Single-quotes a command for a shell, so bash -c gets its exact source text.
const shellQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

// The historical review cases kept only in the design doc (section Phase 0).
const historicalCases = ["echo $(date # )"];

// The argv arrays the Codex hook test denies; shared with the comparison below.
const codexHookArgvDenies: string[][] = [
  ["git", "push"],
  ["git", "-C", "/tmp/r", "push", "origin"],
  ["/usr/bin/git", "--no-pager", "push"],
  ["bash", "-lc", "git -C d push origin main"],
  ["bash", "--rcfile", "-lc", "-c", "git push"],
  ["env", "-i", "git", "-c", "k=v", "push"],
  ["sh", "-c", "eval 'git push'"],
];

// The argv arrays of the Codex rule and hook tests, read as argv payloads.
const codexArgvCases: string[][] = [
  ...codexHookArgvDenies,
  ["git", "push", "origin", "main"], ["/usr/bin/git", "push", "origin", "main"],
  ["git", "--no-pager", "push"], ["git", "-P", "push"], ["git", "--paginate", "push"],
  ["git", "status"], ["git", "log", "--grep", "push"], ["git", "commit", "-m", "push later"],
  ["git", "stash", "push"], ["git", "--no-pager", "log"],
  ["git", "-C", "/tmp/repo", "push"], ["git", "-c", "k=v", "push"], ["git", "--git-dir=/tmp/r/.git", "push"],
  ["git", "--work-tree", "/tmp/r", "push"], ["git", "deploy"], ["bash", "-lc", "git status"],
];

describe("Go reading alone against the Python guard", () => {
  const lists = [
    pushCommands, additionalPushCommands, deepPushCommands, dataPushText, safeCommands, expansionSafeCommands,
    quotedPushText, reviewCases, valueErrorCases, phase2PushCases, phase2SafeCases, bareExecutableSafeCases,
    gitExecutablePushCases, wrapperPushCases, wrapperSafeCases, historicalCases,
    [pythonHeredoc, herdrHeredoc(), herdrHeredoc("git push\n")],
  ];
  const base = [...new Set(lists.flat())];
  // Each case also with common prefixes and suffixes. bash -c gets the case's
  // own source text, single-quoted, so a newline stays a newline.
  const cases = [...new Set(base.flatMap((c) => [c, `ls; ${c}`, `${c} 2>&1`, `bash -c ${shellQuote(c)}`, `$x ${c}`, `A=$B ${c}`]))];
  let python: Map<string, boolean>;
  beforeAll(() => {
    const decisions = pythonDenies(cases);
    python = new Map(cases.map((c, i) => [c, decisions[i]]));
  });
  const goAllows = (command: unknown, dialect: string) => {
    const proc = spawnGuardFixture([goOnlyBin, "deny", "--dialect", dialect, "--go-only"], {
      env: withTestGit(),
      timeout: 4_500,
      stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "Bash", cwd: scratch, tool_input: { command } })),
    });
    expect(proc.exitCode).toBe(0);
    return proc.stdout.toString() === "";
  };
  const groups = [...goAllowsPythonDenies, ...goPhase3Gaps];
  const reviewed = new Set(groups.flatMap((g) => g.commands));

  test.skipIf(!hasGo).each(["zsh", "bash", "both"])(
    "never allows what Python denies, apart from the reviewed lists (%s)",
    (dialect) => {
      const found = cases.filter((c) => python.get(c) && goAllows(c, dialect));
      expect(found.filter((c) => !reviewed.has(c))).toEqual([]);
    },
    120_000,
  );

  test.skipIf(!hasGo).each(["zsh", "bash", "both"])("never allows a Codex argv payload Python denies (%s)", (dialect) => {
    const decisions = pythonDenies(codexArgvCases);
    expect(decisions.some(Boolean)).toBe(true);
    expect(codexArgvCases.filter((argv, i) => decisions[i] && goAllows(argv, dialect))).toEqual([]);
  });

  test.skipIf(!hasGo)("keeps every reviewed entry current and documented", () => {
    // An entry Python allows, or Go denies in every dialect, is stale.
    const listed = [...reviewed];
    const decisions = pythonDenies(listed);
    const stale = listed.filter((c, i) => !decisions[i] || !["zsh", "bash", "both"].some((d) => goAllows(c, d)));
    expect(stale).toEqual([]);
    expect(reviewed.size).toBe(groups.flatMap((g) => g.commands).length);
    // An entry no longer generated from the test cases is stale too.
    expect(listed.filter((c) => !cases.includes(c))).toEqual([]);
    for (const { reason } of groups) {
      expect(reason.trim()).not.toBe("");
      expect(reason).not.toContain("\n");
    }
  }, 60_000);
});

describe("Codex push guard rules", () => {
  const rules = resolve(repo, "agents/.codex/rules/default.rules");
  const hasCodex = Bun.spawnSync(["codex", "--version"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  const decision = (argv: string[]) => {
    const proc = Bun.spawnSync(["codex", "execpolicy", "check", "--rules", rules, "--resolve-host-executables", "--", ...argv]);
    expect(proc.exitCode).toBe(0);
    return JSON.parse(proc.stdout.toString()).decision ?? null;
  };

  test.skipIf(!hasCodex).each([
    ["git", "push"],
    ["git", "push", "origin", "main"],
    ["/usr/bin/git", "push", "origin", "main"],
    ["git", "--no-pager", "push"],
    ["git", "-P", "push"],
    ["git", "--paginate", "push"],
  ])("prompts for %p", (...argv) => {
    expect(decision(argv)).toBe("prompt");
  });

  test.skipIf(!hasCodex).each([
    ["git", "status"],
    ["git", "log", "--grep", "push"],
    ["git", "commit", "-m", "push later"],
    ["git", "stash", "push"],
    ["git", "--no-pager", "log"],
  ])("does not prompt for %p", (...argv) => {
    expect(decision(argv)).not.toBe("prompt");
  });

  // Known limit: prefix rules cannot wildcard an option value, so these are not caught by the rules file.
  test.skipIf(!hasCodex).each([
    ["git", "-C", "/tmp/repo", "push"],
    ["git", "-c", "k=v", "push"],
    ["git", "--git-dir=/tmp/r/.git", "push"],
    ["git", "--work-tree", "/tmp/r", "push"],
  ])("documents the known limit for %p", (...argv) => {
    expect(decision(argv)).toBeNull();
  });
});

describe("Command Code push guard hook", () => {
  const hook = "commandcode/.commandcode/hooks/push-guard.sh";
  const run = (command: string) => {
    const proc = spawnGuardFixture(["bash", resolve(repo, hook)], {
      stdin: new TextEncoder().encode(JSON.stringify({ cwd: scratch, tool_input: { command } })),
      env: withTestGit({
        ...process.env,
        AGENT_WORKER: "1",
        PUSH_GUARD_PY: resolve(repo, "agents/.claude/hooks/push-guard.py"),
        PUSH_GUARD_SH: liveHook,
      }),
    });
    expect(proc.exitCode).toBe(0);
    return proc.stdout.toString().includes('"permissionDecision":"deny"');
  };

  test("falls back to a coarse deny when the shared helper is missing", () => {
    const proc = spawnGuardFixture(["bash", resolve(repo, hook)], {
      stdin: new TextEncoder().encode(JSON.stringify({ tool_input: { command: "git push>/dev/null" } })),
      env: { ...process.env, AGENT_WORKER: "1", PUSH_GUARD_PY: "/nonexistent/push-guard.py" },
    });
    expect(proc.stdout.toString()).toContain('"permissionDecision":"deny"');
  });

  test.each([...pushCommands, ...deepPushCommands, "git push>/dev/null"])("denies %s", (command) => {
    expect(run(command)).toBe(true);
  });

  test.each([...safeCommands, ...expansionSafeCommands, ...dataPushText])("allows %s", (command) => {
    expect(run(command)).toBe(false);
  });

  test("fallback denies any git and push words, and the error path emits fixed JSON without jq", () => {
    const fallback = spawnGuardFixture(["bash", resolve(repo, hook)], {
      stdin: new TextEncoder().encode(JSON.stringify({ tool_input: { command: "git stash push" } })),
      env: { ...process.env, AGENT_WORKER: "1", PUSH_GUARD_PY: "/nonexistent/push-guard.py" },
    });
    expect(fallback.stdout.toString()).toContain('"permissionDecision":"deny"');
    const noJq = spawnGuardFixture(["/bin/bash", resolve(repo, hook)], {
      stdin: new TextEncoder().encode("{}"),
      env: { PATH: "/nonexistent", AGENT_WORKER: "1" },
    });
    expect(JSON.parse(noJq.stdout.toString()).hookSpecificOutput.permissionDecision).toBe("deny");
  });
});

const allowMarker = '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}';

describe("Command Code push guard: both readings", () => {
  const hook = resolve(repo, "commandcode/.commandcode/hooks/push-guard.sh");
  const fs = require("node:fs");
  // A stand-in for the shared wrapper.
  const fakeGuard = (name: string, body: string, mode = 0o755) => {
    const path = resolve(scratch, `cc-${name}`);
    fs.writeFileSync(path, body, { mode });
    return path;
  };
  const silent = () => fakeGuard("silent", "#!/bin/sh\ncat >/dev/null\n");
  const allowing = () => fakeGuard("allowing", `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '${allowMarker}'\n`);
  const run = (payload: unknown, env: Record<string, string> = {}) => {
    const proc = spawnGuardFixture(["bash", hook], {
      stdin: new TextEncoder().encode(typeof payload === "string" ? payload : JSON.stringify(payload)),
      env: withTestGit({
        ...process.env,
        AGENT_WORKER: "1",
        PUSH_GUARD_PY: resolve(hooksSrc, "push-guard.py"),
        PUSH_GUARD_SH: liveHook,
        ...env,
      }),
    });
    expect(proc.exitCode).toBe(0);
    const out = proc.stdout.toString().trim();
    return out ? JSON.parse(out).hookSpecificOutput : null;
  };
  const shell = (tool_input: unknown) => ({ tool_name: "shell", cwd: scratch, tool_input });

  // main's hook from the line after the AGENT_WORKER gate to its end.
  test("keeps main's reading byte for byte", () => {
    const body = fs.readFileSync(hook, "utf8").match(/# >>> main reading\n([\s\S]*?)# <<< main reading\n/)?.[1] ?? "";
    expect(createHash("sha256").update(body).digest("hex")).toBe(
      "b4aefb7d3ad904f720bfc4e23244ee44fb5e1a8a42adecf823e2a24f6d780345",
    );
  });

  test.each([...pushCommands, ...deepPushCommands, "git push>/dev/null"])(
    "main's reading still denies %s when the shared guard allows",
    (command) => {
      expect(run(shell({ command }), { PUSH_GUARD_SH: allowing() })?.permissionDecision).toBe("deny");
    },
  );

  test("denies for main's reading when its coarse fallback does", () => {
    const env = { PUSH_GUARD_PY: "/nonexistent/push-guard.py" };
    expect(run(shell({ command: "git stash push" }), env)?.permissionDecision).toBe("deny");
  });

  test.skipIf(!hasGo)("denies a push only the Go reading sees", () => {
    const payload = shell({ command: "git @(push)" });
    expect(run(payload, { PUSH_GUARD_SH: allowing() })).toBeNull();
    expect(run(payload)?.permissionDecisionReason).toContain("push guard");
  });

  test.each([
    ["missing", () => "/nonexistent/push-guard.sh"],
    ["a directory", () => scratch],
    ["a relative name", () => "push-guard.sh"],
    ["empty", () => fakeGuard("empty", "")],
    ["not executable", () => fakeGuard("noexec", "#!/bin/sh\n", 0o644)],
    ["failing", () => fakeGuard("fail", "#!/bin/sh\nexit 1\n")],
    ["printing garbage", () => fakeGuard("garbage", "#!/bin/sh\necho nope\n")],
    ["printing a newline", () => fakeGuard("newline", "#!/bin/sh\necho\n")],
    ["printing an ask", () => fakeGuard("ask", `#!/bin/sh\necho '{"hookSpecificOutput":{"permissionDecision":"ask"}}'\n`)],
    ["silent", () => silent()],
    ["replaced by true", () => "/usr/bin/true"],
  ])("denies when the shared guard is %s", (_, guard) => {
    expect(run(shell({ command: "echo a" }), { PUSH_GUARD_SH: guard() })?.permissionDecision).toBe("deny");
  });

  test("a silent shared guard does not let an args push through", () => {
    expect(run(shell({ command: "git", args: ["push"] }), { PUSH_GUARD_SH: silent() })?.permissionDecision).toBe("deny");
  });

  test.each(["NaN", "7", `"a \\"b\\" c"`])("builds its own denial from a reason of %s", (reason) => {
    const deny = `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":${reason}},"extra":NaN}`;
    const guard = fakeGuard("reason", `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '${deny}'\n`);
    // `run` parses the hook's output as strict JSON.
    const out = run(shell({ command: "echo a" }), { PUSH_GUARD_SH: guard });
    expect(out?.permissionDecision).toBe("deny");
    expect(typeof out?.permissionDecisionReason).toBe("string");
  });

  test("denies when the shared guard takes too long", () => {
    const guard = fakeGuard("slow", `#!/bin/sh\nsleep 30\nprintf '%s\\n' '${allowMarker}'\n`);
    const start = performance.now();
    expect(run(shell({ command: "echo a" }), { PUSH_GUARD_SH: guard })?.permissionDecision).toBe("deny");
    // Command Code gives the hook 10 s.
    expect(performance.now() - start).toBeLessThan(8000);
  }, 40_000);

  test.each([
    { command: "rm", args: ["-rf", "x"] },
    { command: "rm", args: ["-rf", "my dir"] },
    { command: "git", args: ["reset", "--hard"] },
    { command: "git", args: ["clean", "-fdx"] },
    { command: "git", "args*": '["reset","--hard"]' },
    { command: "sudo", args: ["true"] },
    { cmd: "git", args: ["reset", "--hard"] },
    { command: "echo a", script: "rm -rf x" },
    { command: "echo a", "shell?": ["git", "reset", "--hard"] },
    { argv: ["rm", "-rf", "x"], command: "echo a" },
  ])("denies the destructive %j", (tool_input) => {
    expect(run(shell(tool_input))?.permissionDecisionReason).toContain("destructive");
  });

  test.each([
    { command: "git", args: ["status"] },
    { command: "rm", args: ["x"] },
    { command: "git", args: ["reset", "--soft"] },
  ])("allows %j", (tool_input) => {
    expect(run(shell(tool_input))).toBeNull();
  });

  test("passes stdin to the shared guard unchanged, with the client flag", () => {
    const seen = resolve(scratch, "cc-seen");
    const args = resolve(scratch, "cc-args");
    const guard = fakeGuard("record", `#!/bin/sh\nprintf '%s\\n' "$*" >'${args}'\ncat >'${seen}'\nprintf '%s\\n' '${allowMarker}'\n`);
    const payload = `${JSON.stringify(shell({ command: "echo a" }))}\n\n  `;
    expect(run(payload, { PUSH_GUARD_SH: guard })).toBeNull();
    expect(fs.readFileSync(seen, "utf8")).toBe(payload);
    expect(fs.readFileSync(args, "utf8")).toBe("deny --dialect zsh --client commandcode\n");
  });
});

describe("shared wrapper --client commandcode", () => {
  const aliases = ["command", "cmd", "argv", "script", "shell_command", "bash", "shell", "commandLine"];
  const pythonAlone = hooksLayout("cc-python");
  const wrapper = (hook: string, tool_input: unknown, args = ["--client", "commandcode"], cwd = scratch) => {
    const proc = spawnGuardFixture([hook, "deny", "--dialect", "zsh", ...args], {
      env: withTestGit(),
      stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "shell", cwd, tool_input })),
    });
    expect(proc.exitCode).toBe(0);
    const out = proc.stdout.toString().trim();
    // With the flag an allow is said, never silent.
    if (args.length && out === allowMarker) return null;
    if (args.length && !out) return { permissionDecision: "silent" };
    return out ? JSON.parse(out).hookSpecificOutput : null;
  };

  const denies: unknown[] = [
    { command: "git", args: ["push"] },
    { command: "git", args: ["-C", "x", "push"] },
    { command: "git", args: "push" },
    { command: "git", args: '["push","origin"]' },
    { command: "git", "args?": ["push"] },
    { command: "git", "args*": ["push"] },
    { command: ["git"], args: ["push"] },
    { command: "bash -c", args: ["git push"] },
    { cmd: "git", args: ["push"] },
    ...aliases.map((key) => ({ command: "echo a", [key === "command" ? "command?" : key]: "git push" })),
    ...aliases.map((key) => ({ command: "echo a", [`${key}*`]: ["git", "push"] })),
    { command: "echo a", cmd: "echo b", script: "echo c", shell: "git push" },
    // Unreadable values deny.
    { command: "git", args: 3 },
    { command: "git", args: ["status", 3] },
    { command: "echo a", shell: 3 },
  ];
  const allows: unknown[] = [
    { command: "git", args: ["status"] },
    { command: "git", args: ["commit", "-m", "git push"] },
    { command: "echo", args: ["it's; git push"] },
    { command: "git", args: null },
    { command: "git status", args: [], shell: null, bash: {} },
    { command: "echo a", shell: "echo b" },
  ];

  for (const [name, hook] of [["both readings", liveHook], ["Python alone", pythonAlone]] as const) {
    test.each(denies.map((input) => [input]))(`${name}: denies %j`, (input) => {
      expect(wrapper(hook, input)?.permissionDecision).toBe("deny");
    });

    test.each(allows.map((input) => [input]))(`${name}: allows %j`, (input) => {
      expect(wrapper(hook, input)).toBeNull();
    });
  }

  test("changes nothing without the flag", () => {
    expect(wrapper(liveHook, { command: "git", args: ["push"] }, [])).toBeNull();
    expect(wrapper(liveHook, { command: "echo a", shell: "git push" }, [])).toBeNull();
  });

  test.skipIf(!hasGo).each([
    ["a silent helper beside the Go reading", { bin: "built", helper: "" }],
    ["a silent Go binary", { bin: "exit 0" }],
    ["a silent helper alone", { helper: "" }],
  ])("never says allow with %s", (name, opts) => {
    const hook = hooksLayout(`cc-silent-${name.replaceAll(" ", "-")}`, opts);
    const proc = Bun.spawnSync([hook, "deny", "--client", "commandcode"], {
      env: withTestGit(),
      stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "shell", cwd: scratch, tool_input: { command: "echo a" } })),
    });
    expect(proc.stdout.toString()).not.toContain('"allow"');
  });

  test.each([[["--client"]], [["--client", "codex"]], [["--client="]]])("denies the arguments %p", (args) => {
    expect(wrapper(liveHook, { command: "echo a" }, args)?.permissionDecisionReason).toContain("unknown arguments");
  });

  test("accepts --client=commandcode", () => {
    expect(wrapper(liveHook, { command: "git", args: ["push"] }, ["--client=commandcode"])?.permissionDecision).toBe("deny");
  });

  test.skipIf(!hasGo)("reaches the Go reading for every command field and args", () => {
    for (const input of [{ command: "echo a", shell: "git @(push)" }, { command: "git", args: ["send-pack"] }]) {
      expect(wrapper(liveHook, input)?.permissionDecision).toBe("deny");
    }
  });

  test.skipIf(!hasGo)("resolves Git aliases in every directory key", () => {
    const f = aliasFixture("/bin/cat aliases");
    const safe = mkdtempSync(resolve(scratch, "cc-safe-"));
    const publishing = mkdtempSync(resolve(scratch, "cc-publishing-"));
    writeFileSync(resolve(safe, "aliases"), "alias.deploy\nstatus\0");
    writeFileSync(resolve(publishing, "aliases"), "alias.deploy\npush\0");
    const go = (tool_input: unknown) => {
      const proc = Bun.spawnSync([liveHook, "deny", "--client", "commandcode"], {
        cwd: safe,
        env: { ...f.env, PATH: `${f.env.PATH}:/usr/bin:/bin` },
        stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "shell", cwd: safe, tool_input })),
      });
      return proc.stdout.toString().includes('"permissionDecision":"deny"');
    };
    expect(go({ command: "git deploy" })).toBe(false);
    for (const key of ["cwd", "dir", "directory", "working_directory", "workingDirectory", "folder", "cwd?", "dir*"]) {
      expect(go({ command: "git deploy", [key]: publishing })).toBe(true);
      expect(go({ command: "git", args: ["deploy"], [key]: publishing })).toBe(true);
      expect(go({ command: "git deploy", [key]: safe })).toBe(false);
    }
  });

  // Command Code may drop `workdir` (a `cwd: null` after it) and run in the session
  // folder or the hook's own.
  test.skipIf(!hasGo)("also resolves Git aliases in the session and hook folders", () => {
    const f = aliasFixture("/bin/cat aliases");
    const safe = mkdtempSync(resolve(scratch, "cc-workdir-safe-"));
    const publishing = mkdtempSync(resolve(scratch, "cc-workdir-publishing-"));
    writeFileSync(resolve(safe, "aliases"), "alias.deploy\nstatus\0");
    writeFileSync(resolve(publishing, "aliases"), "alias.deploy\npush\0");
    const go = (cwd: string, processCwd: string) => {
      const proc = Bun.spawnSync([liveHook, "deny", "--client", "commandcode"], {
        cwd: processCwd,
        env: { ...f.env, PATH: `${f.env.PATH}:/usr/bin:/bin` },
        stdin: new TextEncoder().encode(
          JSON.stringify({ tool_name: "shell", cwd, tool_input: { command: "git deploy", workdir: safe, cwd: null } }),
        ),
      });
      return proc.stdout.toString().includes('"permissionDecision":"deny"');
    };
    expect(go(safe, safe)).toBe(false);
    expect(go(publishing, safe)).toBe(true);
    expect(go(safe, publishing)).toBe(true);
  });
});

describe("Amp legacy push check", () => {
  const legacyPolicy = { legacyPushCheck: true };
  test.each([...pushCommands, "bash --rcfile -lc -c 'git push'", "bash -o pipefail -c 'git push'"])("blocks %s", (command) => {
    recordGuardCommand(command);
    expect(blockedCommandReason(command, legacyPolicy)).not.toBeNull();
  });

  test.each([...safeCommands, ...quotedPushText])("allows %s", (command) => {
    recordGuardCommand(command);
    expect(blockedCommandReason(command, legacyPolicy)).toBeNull();
  });
});

// Phase 5: the plugin's tool.call handler with the real shared hook (built above).
describe("Amp push guard", () => {
  const saved = { AGENT_WORKER: process.env.AGENT_WORKER, AMP_ORB: process.env.AMP_ORB };
  let handler: (event: unknown, ctx: unknown) => Promise<{ action: string; message?: string }>;

  beforeAll(() => {
    delete process.env.AMP_ORB;
    const home = resolve(scratch, "amp-home");
    mkdirSync(resolve(home, ".claude"), { recursive: true });
    symlinkSync(resolve(scratch, "hooks"), resolve(home, ".claude/hooks"));
    const previous = process.env.HOME;
    process.env.HOME = home;
    workflowGuardrails({
      on: (name: string, callback: typeof handler) => {
        if (name === "tool.call") handler = callback;
      },
      helpers: {
        shellCommandFromToolCall: (event: { input: { command: string; workdir?: string } }) =>
          ({ command: event.input.command, dir: event.input.workdir }),
      },
    } as any);
    process.env.HOME = previous;
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function call(command: string, worker: boolean, workdir?: string) {
    recordGuardCommand(command, "shell_command");
    if (worker) process.env.AGENT_WORKER = "1";
    else delete process.env.AGENT_WORKER;
    let confirms = 0;
    const result = await handler(
      { tool: "shell_command", input: { command, workdir } },
      { ui: { confirm: async () => (confirms++, false) } },
    );
    return { action: result.action, message: result.message ?? "", confirms };
  }

  const denied = [...pushCommands, ...deepPushCommands];

  test.each(denied)("worker mode rejects %s without prompting", async (command) => {
    const result = await call(command, true);
    expect(result.action).toBe("reject-and-continue");
    expect(result.confirms).toBe(0);
  });

  // Only the Python reading's own push finding can be approved; every other
  // finding (the Go reading's, or a check failure) is rejected outright.
  test.each(denied)("interactive mode rejects a declined %s", async (command) => {
    const result = await call(command, false);
    expect(result.action).toBe("reject-and-continue");
    // A hook failure is also rejected without a prompt; require a real finding.
    expect(result.message).not.toMatch(/could not check this command \((hook|invalid hook)/);
    const approvable = result.message.startsWith("push guard: this command publishes commits to a remote: ") ||
      !result.message.startsWith("push guard");
    expect(result.confirms).toBe(approvable ? 1 : 0);
  });

  test("asks for every pushCommands entry in interactive mode", async () => {
    const silent: string[] = [];
    for (const command of pushCommands) if ((await call(command, false)).confirms !== 1) silent.push(command);
    expect(silent).toEqual([]);
  });

  // The plugin sends no cwd, so the Go reading cannot look up Git aliases and
  // rejects every unknown subcommand, in any folder the tool names. Sending the
  // folder could only allow more than before (docs: "Phase 5 status").
  test.skipIf(!hasGo).each([undefined, repo, scratch])("rejects an unknown git subcommand with workdir %p", async (workdir) => {
    for (const worker of [true, false]) {
      for (const command of ["git deploy", "git pushd"]) {
        const result = await call(command, worker, workdir);
        expect(result.action).toBe("reject-and-continue");
        expect(result.message).toContain("git-alias-unknown");
        expect(result.confirms).toBe(0);
      }
    }
  });

  const allowed = safeCommands.filter((command) => command !== "git pushd");

  test.each(allowed.flatMap((command) => [[command, true], [command, false]] as const))(
    "allows %s (worker: %p)",
    async (command, worker) => {
      expect(await call(command, worker)).toEqual({ action: "allow", message: "", confirms: 0 });
    },
  );
});

describe("Codex push guard hook (deny under --yolo)", () => {
  const hook = liveHook;
  const run = (toolInput: unknown, env = withTestGit(), cwd = scratch) => {
    const proc = spawnGuardFixture([hook, "deny"], {
      env,
      stdin: new TextEncoder().encode(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "shell", cwd, tool_input: toolInput })),
    });
    expect(proc.exitCode).toBe(0);
    const out = proc.stdout.toString().trim();
    return out ? JSON.parse(out).hookSpecificOutput.permissionDecision : null;
  };

  test.each([...pushCommands, ...deepPushCommands])("denies string command %s", (command) => {
    expect(run({ command })).toBe("deny");
  });

  test.each([...pushCommands, ...deepPushCommands])("denies cmd field %s", (command) => {
    expect(run({ cmd: command })).toBe("deny");
  });

  test.each(codexHookArgvDenies.map((argv) => [argv]))("denies argv array %p", (argv) => {
    expect(run({ command: argv })).toBe("deny");
  });

  test.each([...safeCommands, ...expansionSafeCommands, ...quotedPushText, ...dataPushText])("passes %s", (command) => {
    expect(run({ command })).toBeNull();
  });

  test.skipIf(!hasGo)("uses the Codex workdir for Git aliases before the session cwd", () => {
    const f = aliasFixture('/bin/cat aliases');
    const env = { ...f.env, PATH: `${f.env.PATH}:/usr/bin:/bin` };
    const safe = mkdtempSync(resolve(scratch, "safe-workdir-"));
    const publishing = mkdtempSync(resolve(scratch, "publishing-workdir-"));
    writeFileSync(resolve(safe, "aliases"), "alias.deploy\nstatus\0");
    writeFileSync(resolve(publishing, "aliases"), "alias.deploy\npush\0");
    const nested = resolve(publishing, "nested");
    mkdirSync(nested);
    symlinkSync(nested, resolve(safe, "linked"));
    for (const command of ["git deploy", ["git", "deploy"]]) {
      expect(run({ command }, env, safe)).toBeNull();
      expect(run({ command, workdir: publishing }, env, safe)).toBe("deny");
      expect(run({ command, workdir: safe }, env, publishing)).toBeNull();
      expect(run({ command, workdir: "." }, env, safe)).toBeNull();
      expect(run({ command, workdir: "linked/.." }, env, safe)).toBe("deny");
      expect(run({ command, workdir: relative(safe, publishing) }, env, safe)).toBe("deny");
      expect(run({ command, workdir: relative(publishing, safe) }, env, publishing)).toBeNull();
      expect(run({ command, workdir: "." }, env, "")).toBe("deny");
      expect(run({ command, workdir: "." }, env, "relative-session")).toBe("deny");
    }
    const unreadable = mkdtempSync(resolve(scratch, "unreadable-workdir-"));
    chmodSync(unreadable, 0o111);
    const invalid: unknown[] = [null, 3, "", "missing-workdir", "missing-workdir/..", resolve(scratch, "missing-workdir"), f.config];
    if (process.getuid?.() !== 0) invalid.push(unreadable);
    for (const workdir of invalid) {
      expect(run({ command: "git deploy", workdir }, env, safe)).toBe("deny");
      expect(run({ command: "git status", workdir }, env, safe)).toBeNull();
    }
  });

  test("passes argv arrays that are not pushes", () => {
    expect(run({ command: ["git", "stash", "push"] })).toBeNull();
    expect(run({ command: ["bash", "-lc", "git status"] })).toBeNull();
  });

  test("passes non-shell tools and fails closed to deny for shell payloads it cannot read", () => {
    const other = spawnGuardFixture([hook, "deny"], {
      env: withTestGit(),
      stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "apply_patch", tool_input: { input: "x" } })),
    });
    expect(other.stdout.toString().trim()).toBe("");
    expect(run({ path: "x" })).toBe("deny");
    const bad = spawnGuardFixture([hook, "deny"], { stdin: new TextEncoder().encode("not json"), env: process.env });
    expect(JSON.parse(bad.stdout.toString()).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test("hooks.json keeps both SessionStart entries and adds the deny hook", () => {
    const live = JSON.parse(require("node:fs").readFileSync(resolve(repo, "agents/.codex/hooks.json"), "utf8"));
    const cmds = live.hooks.SessionStart.flatMap((e: any) => e.hooks.map((h: any) => h.command));
    expect(cmds).toEqual([
      'if [ -n "${HC_TERMINAL_ID:-}" ]; then python3 ~/.config/herdr-app/mods/agent-resume/agent_resume.py hook codex; fi',
      "bash '/home/mshiyaf/.codex/herdr-agent-state.sh' session",
    ]);
    expect(live.hooks.PreToolUse[0].hooks[0].command).toBe("~/.claude/hooks/push-guard.sh deny --dialect zsh");
  });
});

describe("worker git-level push backstop", () => {
  const templatesDir = resolve(repo, "herdr-core/.config/herdr-core/templates");
  const fs = require("node:fs");
  const names = fs.readdirSync(templatesDir).filter((n: string) => n.endsWith(".md"));
  const key = "url.workers-never-push:///.pushInsteadOf";

  test.each(names)("%s starts its agent with the pushInsteadOf backstop", (name: string) => {
    const command = fs.readFileSync(resolve(templatesDir, name), "utf8").match(/^command: (.+)$/m)[1];
    expect(command.startsWith("env ")).toBe(true);
    expect(command).toContain("GIT_CONFIG_COUNT=1");
    expect(command).toContain(`GIT_CONFIG_KEY_0=${key}`);
    expect(command).toMatch(/GIT_CONFIG_VALUE_0=(\s|$)/);
  });

  test("push dry-runs fail and fetch works under the backstop environment (local bare remote only)", () => {
    const dir = fs.mkdtempSync(resolve(require("node:os").tmpdir(), "push-backstop-"));
    const setupEnv = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        !/^GIT_CONFIG_(?:COUNT$|PARAMETERS$|KEY_|VALUE_)/.test(name)
      )),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    };
    const env = { ...setupEnv, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: "" };
    const git = (cwd: string, ...args: string[]) =>
      Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", ...args], { cwd, env });
    const plain = (cwd: string, ...args: string[]) =>
      Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        cwd,
        env: setupEnv,
      });
    try {
      const bare = resolve(dir, "remote.git");
      const work = resolve(dir, "work");
      plain(dir, "init", "--quiet", "--bare", bare);
      plain(dir, "clone", "--quiet", bare, work);
      plain(work, "commit", "--quiet", "--allow-empty", "-m", "base");
      expect(plain(bare, "fetch", "--quiet", work, "HEAD:refs/heads/main").exitCode).toBe(0);
      plain(work, "commit", "--quiet", "--allow-empty", "-m", "second");
      const before = plain(bare, "rev-parse", "main").stdout.toString();

      for (const args of [["push", "--dry-run", "origin", "HEAD:refs/heads/main"], ["-C", work, "push", "--dry-run", bare, "HEAD:refs/heads/main"], ["push", "--dry-run"]]) {
        expect(git(work, ...args).exitCode).not.toBe(0);
      }
      expect(plain(bare, "rev-parse", "main").stdout.toString()).toBe(before);
      expect(git(work, "fetch", "origin").exitCode).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Codex runs the PreToolUse hook for its file-edit tool too (no matcher in
// agents/.codex/hooks.json): tool_name "apply_patch", the patch text in
// tool_input.command. This patch edits a script that mentions a push and has an
// unbalanced quote, so reading it as shell would deny.
const applyPatchPayload = (toolName: unknown) =>
  JSON.stringify({
    session_id: "s",
    turn_id: "t",
    transcript_path: null,
    cwd: "/tmp",
    hook_event_name: "PreToolUse",
    model: "gpt-5.5",
    permission_mode: "bypassPermissions",
    tool_name: toolName,
    tool_use_id: "call_1",
    tool_input: {
      command:
        '*** Begin Patch\n*** Update File: scripts/release.sh\n@@ release() {\n   git tag "v$1"\n   git push origin main\n-  echo done\n+  echo "released v$1, don\'t forget\n }\n*** End Patch\n',
    },
  });
const notApplyPatch = ["Apply_patch", "apply_patch ", "apply_patchx", "functions.apply_patch", "Bash", ["apply_patch"]];

describe("Codex apply_patch payload", () => {
  const python = (payload: string) => {
    const proc = spawnGuardFixture(["/usr/bin/python3", "-I", resolve(hooksSrc, "push-guard.py"), "deny"], {
      stdin: new TextEncoder().encode(payload),
      env: withTestGit(),
    });
    expect(proc.exitCode).toBe(0);
    const out = proc.stdout.toString();
    return out === "" ? null : JSON.parse(out).hookSpecificOutput;
  };

  test("the Python reading skips exactly apply_patch", () => {
    expect(python(applyPatchPayload("apply_patch"))).toBeNull();
  });

  test.each(notApplyPatch.map((n) => [n]))("the Python reading still reads tool_name %p", (name) => {
    expect(python(applyPatchPayload(name))?.permissionDecision).toBe("deny");
  });

  test("the hook allows apply_patch, with both readings or Python alone", () => {
    for (const hook of [liveHook, hooksLayout("apply-patch-no-go")]) {
      const r = hookRun(hook, ["deny", "--dialect", "zsh"], applyPatchPayload("apply_patch"));
      expect(r.exitCode).toBe(0);
      expect(r.decision).toBeNull();
    }
  });

  test.each(notApplyPatch.map((n) => [n]))("the hook still denies the patch under tool_name %p", (name) => {
    expect(hookRun(liveHook, ["deny", "--dialect", "zsh"], applyPatchPayload(name)).decision?.permissionDecision).toBe("deny");
  });
});
