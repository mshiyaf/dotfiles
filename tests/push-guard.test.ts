import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { blockedCommandReason } from "../amp/.config/amp/plugins/workflow-guardrails";

const repo = resolve(import.meta.dir, "..");

// The Go reading (agents/.claude/hooks/push-guard-go) is built from the current
// source into a temp dir when Go is installed, and every hook test below uses it
// through PUSH_GUARD_BIN. The shadow log goes to a temp XDG_STATE_HOME, never ~.
const goDir = resolve(repo, "agents/.claude/hooks/push-guard-go");
const hasGo = Bun.which("go") !== null;
const scratch = mkdtempSync(resolve(tmpdir(), "push-guard-go-"));
const goBin = resolve(scratch, "push-guard");
const savedEnv = { PUSH_GUARD_BIN: process.env.PUSH_GUARD_BIN, XDG_STATE_HOME: process.env.XDG_STATE_HOME };

beforeAll(() => {
  process.env.XDG_STATE_HOME = resolve(scratch, "state");
  if (!hasGo) {
    console.warn("push guard: Go is not installed, so the Go reading tests are skipped and hooks run without it");
    return;
  }
  const build = Bun.spawnSync(["go", "build", "-trimpath", "-o", goBin, "."], {
    cwd: goDir,
    env: { ...process.env, CGO_ENABLED: "0", GOFLAGS: "-mod=vendor", GOPROXY: "off", GOTOOLCHAIN: "local" },
  });
  if (build.exitCode !== 0) throw new Error(`go build failed: ${build.stderr.toString()}`);
  process.env.PUSH_GUARD_BIN = goBin;
}, 120_000);

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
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

function runHook(script: string, command: string, env: Record<string, string> = {}) {
  const proc = Bun.spawnSync([resolve(repo, script)], {
    stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "Bash", tool_input: { command } })),
    env: { ...process.env, ...env },
  });
  expect(proc.exitCode).toBe(0);
  const out = proc.stdout.toString().trim();
  return out ? JSON.parse(out).hookSpecificOutput : null;
}

describe("Claude Code push guard hook", () => {
  const hook = "agents/.claude/hooks/push-guard.sh";

  test.each([...pushCommands, ...deepPushCommands])("asks for %s", (command) => {
    expect(runHook(hook, command)?.permissionDecision).toBe("ask");
  });

  test.each([...safeCommands, ...expansionSafeCommands, ...quotedPushText, ...dataPushText])("leaves %s alone", (command) => {
    expect(runHook(hook, command)).toBeNull();
  });

  test.each(["", "not json", "[]", '{"tool_name":"Bash","tool_input":{"nothing":1}}', '{"tool_name":"Bash","tool_input":{"command":"echo it\'s"}}'])(
    "fails closed to ask on %p",
    (input) => {
      const proc = Bun.spawnSync([resolve(repo, hook)], { stdin: new TextEncoder().encode(input), env: process.env });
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
      const proc = Bun.spawnSync(["/bin/bash", resolve(dir, "push-guard.sh"), "deny"], {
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
      const proc = Bun.spawnSync([resolve(repo, hook), "deny"], {
        stdin: new TextEncoder().encode('{"tool_name":"Bash","tool_input":{"command":"git push"}}'),
        env: { ...process.env, PUSH_GUARD_PYTHON: resolve(dir, "python3"), PUSH_GUARD_BIN: "" },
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
      const proc = Bun.spawnSync([resolve(repo, hook), "deny"], {
        stdin: new TextEncoder().encode('{"tool_name":"Bash","tool_input":{"command":"git push"}}'),
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PUSH_GUARD_BIN: "" },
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

// The four commands the Python guard cannot tokenize (ValueError): the Go reading
// parses and allows them; the union still denies them until Phase 6.
const valueErrorCases = ["# it's fine\nls", 'python3 -c "print(1)" # what\'s', "echo a # don't", "echo $'a\\'b'"];

describe("Go reading alone", () => {
  const run = (command: string, dialect = "zsh") => {
    const proc = Bun.spawnSync([goBin, "--decision", "deny", "--dialect", dialect], {
      stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "Bash", tool_input: { command } })),
    });
    expect(proc.exitCode).toBe(0);
    const out = proc.stdout.toString().trim();
    return out === "allow" ? null : JSON.parse(out).hookSpecificOutput;
  };

  test.skipIf(!hasGo).each(["zsh", "bash", "both"])("denies every pushCommands entry (%s)", (dialect) => {
    const missed = pushCommands.filter((c) => run(c, dialect)?.permissionDecision !== "deny");
    expect(missed).toEqual([]);
  });

  test.skipIf(!hasGo).each(["zsh", "bash", "both"])("allows every safeCommands entry (%s)", (dialect) => {
    const denied = safeCommands.filter((c) => run(c, dialect) !== null);
    expect(denied).toEqual([]);
  });

  test.skipIf(!hasGo).each(valueErrorCases)("parses and allows the ValueError case %p", (command) => {
    expect(run(command)).toBeNull();
  });

  test.skipIf(!hasGo)("names the rule when it denies", () => {
    expect(run("git @(push)", "bash").permissionDecisionReason).toContain("git-unknown-subcommand");
  });
});

describe("push-guard.sh with both readings", () => {
  const hook = resolve(repo, "agents/.claude/hooks/push-guard.sh");
  const run = (command: string, env: Record<string, string> = {}) => {
    const proc = Bun.spawnSync([hook, "deny", "--dialect", "zsh"], {
      stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "Bash", tool_input: { command } })),
      env: { ...process.env, ...env },
    });
    expect(proc.exitCode).toBe(0);
    const out = proc.stdout.toString().trim();
    return out ? JSON.parse(out).hookSpecificOutput : null;
  };
  const fake = (name: string, body: string) => {
    const file = resolve(scratch, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };

  test.each(valueErrorCases)("still denies the ValueError case %p (the union keeps Python's denial)", (command) => {
    expect(run(command)?.permissionDecision).toBe("deny");
  });

  test.skipIf(!hasGo)("denies what only the Go reading finds, and logs the disagreement", () => {
    const decision = run("git @(push)");
    expect(decision?.permissionDecision).toBe("deny");
    expect(decision?.permissionDecisionReason).toContain("go reading");
    const log = require("node:fs").readFileSync(resolve(scratch, "state/push-guard/disagree.jsonl"), "utf8");
    expect(log).toContain('{"command":"git @(push)","python":"allow","go":"deny","denied_by":"go","rule":"git-unknown-subcommand"}');
  });

  test("runs the Python reading alone when the binary is missing", () => {
    expect(run("ls", { PUSH_GUARD_BIN: resolve(scratch, "missing") })).toBeNull();
    expect(run("git push", { PUSH_GUARD_BIN: resolve(scratch, "missing") })?.permissionDecision).toBe("deny");
  });

  // A raw NUL makes the payload invalid JSON; neither reading may see it stripped.
  test.each([["with the Go reading", undefined], ["with Python alone", ""]])("denies a payload with a raw NUL byte (%s)", (_, bin) => {
    const env: Record<string, string | undefined> = { ...process.env };
    if (bin !== undefined) env.PUSH_GUARD_BIN = bin;
    const proc = Bun.spawnSync([hook, "deny", "--dialect", "zsh"], {
      // "\u0000" in this TypeScript string is a raw NUL byte in the payload.
      stdin: new TextEncoder().encode('{"tool_name":"Bash","tool_input":{"command":"l\u0000s"}}'),
      env,
    });
    expect(proc.stdout.toString()).not.toBe("");
    expect(JSON.parse(proc.stdout.toString()).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test("denies when the Go binary is present but not runnable", () => {
    const fs = require("node:fs");
    const notExec = resolve(scratch, "not-exec");
    fs.writeFileSync(notExec, "#!/bin/sh\necho allow\n", { mode: 0o644 });
    const dangling = resolve(scratch, "dangling");
    fs.rmSync(dangling, { force: true });
    fs.symlinkSync(resolve(scratch, "nowhere"), dangling);
    for (const bin of [notExec, scratch, dangling]) {
      const decision = run("ls", { PUSH_GUARD_BIN: bin });
      expect(decision?.permissionDecision).toBe("deny");
      expect(decision?.permissionDecisionReason).toContain("go reading not runnable");
    }
  });

  test.each([
    ["crashes", "exit 3", "go reading crashed"],
    ["prints nothing", "cat >/dev/null", "go reading printed invalid output"],
    ["prints junk", "cat >/dev/null; echo maybe", "go reading printed invalid output"],
    ["prints two lines", `cat >/dev/null; printf '%s\\n%s\\n' '{"hookSpecificOutput":{}}' allow`, "go reading printed invalid output"],
    ["prints an empty decision", `cat >/dev/null; echo '{"hookSpecificOutput":{}}'`, "go reading printed invalid output"],
    ["prints allow and blank lines", "cat >/dev/null; printf 'allow\\n\\n\\n'", "go reading printed invalid output"],
    ["prints allow without a newline", "cat >/dev/null; printf allow", "go reading printed invalid output"],
    ["prints a decision and a blank line", `cat >/dev/null; printf '%s\\n\\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"no"}}'`, "go reading printed invalid output"],
    ["prints a weaker decision", `cat >/dev/null; echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"no"}}' | sed s/deny/ask/`, "go reading printed invalid output"],
    ["prints an extra field", `cat >/dev/null; echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"no"}}' | sed 's/}}$/,"x":1}}/'`, "go reading printed invalid output"],
    ["prints a raw control byte", `cat >/dev/null; echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"no"}}' | sed 's/no/n\\x01o/'`, "go reading printed invalid output"],
  ])("denies when the Go reading %s", (name, body, reason) => {
    const decision = run("ls", { PUSH_GUARD_BIN: fake(name.replace(/ /g, "-"), body) });
    expect(decision?.permissionDecision).toBe("deny");
    expect(decision?.permissionDecisionReason).toContain(reason);
  });

  test("passes on a well-formed Go decision as it is", () => {
    const line = '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"no"}}'.replace('"no"', '"a \\"quoted\\" \\u003c reason"');
    const decision = run("ls", { PUSH_GUARD_BIN: fake("well-formed", `cat >/dev/null; printf '%s\\n' '${line}'`) });
    expect(decision).toEqual(JSON.parse(line).hookSpecificOutput);
  });

  test("denies when the Go reading times out", () => {
    const decision = run("ls", { PUSH_GUARD_BIN: fake("slow", "exec sleep 30") });
    expect(decision?.permissionDecision).toBe("deny");
    expect(decision?.permissionDecisionReason).toContain("go reading timed out");
  }, 15_000);

  test("hard-kills a Go reading that ignores SIGTERM", () => {
    const start = Date.now();
    const decision = run("ls", { PUSH_GUARD_BIN: fake("stubborn", "trap '' TERM; cat >/dev/null; sleep 30; echo allow") });
    expect(decision?.permissionDecision).toBe("deny");
    expect(decision?.permissionDecisionReason).toContain("go reading timed out");
    expect(Date.now() - start).toBeLessThan(9_000);
  }, 15_000);

  test("returns Python's denial without waiting on the Go reading", () => {
    const start = Date.now();
    const decision = run("git push", { PUSH_GUARD_BIN: fake("stubborn2", "trap '' TERM; cat >/dev/null; sleep 30; echo allow") });
    expect(decision?.permissionDecision).toBe("deny");
    expect(decision?.permissionDecisionReason).not.toContain("go reading");
    expect(Date.now() - start).toBeLessThan(2_000);
  }, 15_000);

  test.skipIf(!hasGo)("still logs a Python-only denial, after answering", async () => {
    const fs = require("node:fs");
    const log = resolve(scratch, "state/push-guard/disagree.jsonl");
    const entry = '{"command":"echo a # don\'t","python":"error","go":"allow","denied_by":"python","rule":"python-error"}';
    expect(run("echo a # don't")?.permissionDecision).toBe("deny");
    for (let i = 0; i < 50 && !(fs.existsSync(log) && fs.readFileSync(log, "utf8").includes(entry)); i++) await Bun.sleep(100);
    expect(fs.readFileSync(log, "utf8")).toContain(entry);
  });

  test("denies rather than waits when there is no timeout tool", () => {
    const fs = require("node:fs");
    const path = fs.mkdtempSync(resolve(tmpdir(), "push-guard-notimeout-"));
    try {
      for (const tool of ["cat", "mktemp", "readlink", "rm", "sed"]) fs.symlinkSync(Bun.which(tool), resolve(path, tool));
      const env = { PATH: path, PUSH_GUARD_BIN: fake("allow", "cat >/dev/null; echo allow"), XDG_STATE_HOME: resolve(scratch, "state") };
      const hookRun = (command: string) => {
        const proc = Bun.spawnSync(["/bin/bash", hook, "deny"], {
          stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "Bash", tool_input: { command } })),
          env,
        });
        return JSON.parse(proc.stdout.toString()).hookSpecificOutput;
      };
      expect(hookRun("ls").permissionDecisionReason).toContain("no timeout tool");
      expect(hookRun("git push").permissionDecisionReason).not.toContain("could not check");
    } finally {
      fs.rmSync(path, { recursive: true, force: true });
    }
  });
});

describe("push-guard.sh arguments", () => {
  const hook = resolve(repo, "agents/.claude/hooks/push-guard.sh");
  const run = (args: string[], command: string) => {
    const proc = Bun.spawnSync([hook, ...args], {
      stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "Bash", tool_input: { command } })),
      env: process.env,
    });
    expect(proc.exitCode).toBe(0);
    const out = proc.stdout.toString().trim();
    return out ? JSON.parse(out).hookSpecificOutput : null;
  };

  test.each([[["ask", "--dialect", "zsh"]], [["ask", "--dialect=bash"]], [["deny", "--dialect", "both"]], [["ask"]], [[]]])(
    "accepts %p",
    (args) => {
      expect(run(args, "ls")).toBeNull();
      expect(run(args, "git push")?.permissionDecision).toBe(args[0] ?? "ask");
    },
  );

  // The mode comes only from the first argument; anything else unknown denies.
  test.each([
    [["deny", "--dialect", "zsh", "ask"]],
    [["ask", "deny"]],
    [["ask", "--bogus"]],
    [["ask", "--dialect"]],
    [["ask", "--dialect", "fish"]],
    [["ask", "--dialect=", "zsh"]],
  ])("denies with %p", (args) => {
    expect(run(args, "git push")?.permissionDecision).toBe("deny");
    expect(run(args, "ls")?.permissionDecision).toBe("deny");
  });

  test("an unknown first argument means deny, as before", () => {
    expect(run(["--dialect", "zsh"], "git push")?.permissionDecision).toBe("deny");
    expect(run(["maybe"], "git push")?.permissionDecision).toBe("deny");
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
    const proc = Bun.spawnSync(["bash", resolve(repo, hook)], {
      stdin: new TextEncoder().encode(JSON.stringify({ tool_input: { command } })),
      env: { ...process.env, AGENT_WORKER: "1", PUSH_GUARD_PY: resolve(repo, "agents/.claude/hooks/push-guard.py") },
    });
    expect(proc.exitCode).toBe(0);
    return proc.stdout.toString().includes('"permissionDecision":"deny"');
  };

  test("falls back to a coarse deny when the shared helper is missing", () => {
    const proc = Bun.spawnSync(["bash", resolve(repo, hook)], {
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
    const fallback = Bun.spawnSync(["bash", resolve(repo, hook)], {
      stdin: new TextEncoder().encode(JSON.stringify({ tool_input: { command: "git stash push" } })),
      env: { ...process.env, AGENT_WORKER: "1", PUSH_GUARD_PY: "/nonexistent/push-guard.py" },
    });
    expect(fallback.stdout.toString()).toContain('"permissionDecision":"deny"');
    const noJq = Bun.spawnSync(["/bin/bash", resolve(repo, hook)], {
      stdin: new TextEncoder().encode("{}"),
      env: { PATH: "/nonexistent", AGENT_WORKER: "1" },
    });
    expect(JSON.parse(noJq.stdout.toString()).hookSpecificOutput.permissionDecision).toBe("deny");
  });
});

describe("Amp legacy push check", () => {
  const legacyPolicy = { legacyPushCheck: true };
  test.each([...pushCommands, "bash --rcfile -lc -c 'git push'", "bash -o pipefail -c 'git push'"])("blocks %s", (command) => {
    expect(blockedCommandReason(command, legacyPolicy)).not.toBeNull();
  });

  test.each([...safeCommands, ...quotedPushText])("allows %s", (command) => {
    expect(blockedCommandReason(command, legacyPolicy)).toBeNull();
  });
});

describe("Codex push guard hook (deny under --yolo)", () => {
  const hook = resolve(repo, "agents/.claude/hooks/push-guard.sh");
  const run = (toolInput: unknown) => {
    const proc = Bun.spawnSync([hook, "deny"], {
      env: process.env,
      stdin: new TextEncoder().encode(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "shell", tool_input: toolInput })),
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

  test.each([
    [["git", "push"]],
    [["git", "-C", "/tmp/r", "push", "origin"]],
    [["/usr/bin/git", "--no-pager", "push"]],
    [["bash", "-lc", "git -C d push origin main"]],
    [["bash", "--rcfile", "-lc", "-c", "git push"]],
    [["env", "-i", "git", "-c", "k=v", "push"]],
    [["sh", "-c", "eval 'git push'"]],
  ])("denies argv array %p", (argv) => {
    expect(run({ command: argv })).toBe("deny");
  });

  test.each([...safeCommands, ...expansionSafeCommands, ...quotedPushText, ...dataPushText])("passes %s", (command) => {
    expect(run({ command })).toBeNull();
  });

  test("passes argv arrays that are not pushes", () => {
    expect(run({ command: ["git", "stash", "push"] })).toBeNull();
    expect(run({ command: ["bash", "-lc", "git status"] })).toBeNull();
  });

  test("passes non-shell tools and fails closed to deny for shell payloads it cannot read", () => {
    const other = Bun.spawnSync([hook, "deny"], {
      env: process.env,
      stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "apply_patch", tool_input: { input: "x" } })),
    });
    expect(other.stdout.toString().trim()).toBe("");
    expect(run({ path: "x" })).toBe("deny");
    const bad = Bun.spawnSync([hook, "deny"], { stdin: new TextEncoder().encode("not json"), env: process.env });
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

  test("push fails and fetch works under the backstop environment (local bare remote only)", () => {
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
      expect(plain(work, "push", "--quiet", "origin", "HEAD:refs/heads/main").exitCode).toBe(0);
      plain(work, "commit", "--quiet", "--allow-empty", "-m", "second");
      const before = plain(bare, "rev-parse", "main").stdout.toString();

      for (const args of [["push", "origin", "HEAD:refs/heads/main"], ["-C", work, "push", bare, "HEAD:refs/heads/main"], ["push"]]) {
        expect(git(work, ...args).exitCode).not.toBe(0);
      }
      expect(plain(bare, "rev-parse", "main").stdout.toString()).toBe(before);
      expect(git(work, "fetch", "origin").exitCode).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
