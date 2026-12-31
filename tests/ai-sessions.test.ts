import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dir, "../scripts/.local/bin/ai-sessions");
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const at = (day: number) => `2026-01-${String(day).padStart(2, "0")}T10:00:00.000Z`;
const lines = (...records: unknown[]) => records.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n";

function write(file: string, contents: string | Uint8Array) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

function link(target: string, file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.symlinkSync(target, file);
}

const claudeMessage = (type: "user" | "assistant", content: unknown, day: number, cwd: string, extra = {}) =>
  ({ type, cwd, timestamp: at(day), message: { role: type, content }, ...extra });

function codexRollout(id: string, cwd: string, day: number, user: string, reply: string) {
  const message = (role: string, type: string, text: string) =>
    ({ type: "response_item", timestamp: at(day), payload: { type: "message", role, content: [{ type, text }] } });
  return lines(
    { type: "session_meta", timestamp: at(day), payload: { id, cwd } },
    message("user", "input_text", "<environment_context>injected-context-marker</environment_context>"),
    message("user", "input_text", "# AGENTS.md instructions for /x\ninjected-context-marker"),
    message("user", "input_text", user),
    message("assistant", "output_text", reply),
  );
}

const ids = {
  claude: "11111111-1111-1111-1111-111111111111",
  claudeWork: "22222222-2222-2222-2222-222222222222",
  codex: "019aaaaa-0000-7000-8000-000000000001",
  codexZst: "019aaaaa-0000-7000-8000-000000000002",
  pi: "019bbbbb-0000-7000-8000-000000000003",
  agy: "33333333-3333-3333-3333-333333333333",
  amp: "T-019ccccc-0000-7000-8000-000000000004",
};

const codexDefault = (id: string) => ["env", "-u", "CODEX_HOME", "-u", "CODEX_SQLITE_HOME", "-u", "CODEX_API_KEY",
  "-u", "OPENAI_API_KEY", "-u", "OPENAI_BASE_URL", "codex", "resume", id];

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-sessions-test-"));
  temporaryDirectories.push(root);
  const home = path.join(root, "home");
  const work = path.join(root, "work dir");
  fs.mkdirSync(work, { recursive: true });
  const launch = path.join(home, ".local/share/ai-launch");

  const claudeProject = path.join(home, ".claude/projects", work.replace(/[^A-Za-z0-9]/g, "-"));
  const claudeFile = path.join(claudeProject, `${ids.claude}.jsonl`);
  write(claudeFile, lines(
    claudeMessage("user", "<local-command-stdout>noise</local-command-stdout>", 1, work),
    claudeMessage("user", "meta-only-marker", 1, work, { isMeta: true }),
    claudeMessage("user", "Plan the Zebra migration", 2, work),
    "{ this line is not json \"type\":\"user\"",
    claudeMessage("assistant", [{ type: "text", text: "The zebra plan has ünïcode STRIPES \u001b[31mred" }], 3, path.join(work, "sub")),
    claudeMessage("user", [{ type: "tool_result", content: "tool-output-marker" }], 3, work),
  ));
  write(path.join(claudeProject, ids.claude, "subagents", "agent-a1.jsonl"),
    lines(claudeMessage("assistant", [{ type: "text", text: "subagent-only-marker" }], 4, "/elsewhere")));
  write(path.join(claudeProject, `${ids.claudeWork}.jsonl`),
    lines(claudeMessage("user", "zebra question from the office", 5, work)));
  // The login folders share the default history through links, as ai-launch sets them up.
  for (const account of ["personal", "work"]) link(path.join(home, ".claude/projects"), path.join(launch, `claude-${account}`, "projects"));
  fs.mkdirSync(path.join(launch, "claude-work", "session-env", ids.claudeWork), { recursive: true });

  const codexDay = path.join(home, ".codex/sessions/2026/01/06");
  write(path.join(codexDay, `rollout-2026-01-06T10-00-00-${ids.codex}.jsonl`),
    codexRollout(ids.codex, work, 6, "Fix the okapi build", "okapi is fixed"));
  write(path.join(codexDay, `rollout-2026-01-07T10-00-00-${ids.codexZst}.jsonl.zst`),
    Bun.zstdCompressSync(Buffer.from(codexRollout(ids.codexZst, work, 7, "Review the okapi diff", "compressed-marker"))));
  link(path.join(home, ".codex/sessions"), path.join(launch, "codex-personal", "sessions"));
  write(path.join(launch, "codex-personal", "thread-writer-locks", `${ids.codex}.lock`), "");

  write(path.join(home, ".pi/agent/sessions/--x--", `2026-01-08_${ids.pi}.jsonl`), lines(
    { type: "session", id: ids.pi, cwd: work, timestamp: at(8) },
    { type: "message", timestamp: at(8), message: { role: "user", content: [{ type: "text", text: "<pasted_content id=\"1\">Trace the quokka bug" }] } },
    { type: "message", timestamp: at(8), message: { role: "assistant", content: [{ type: "thinking", thinking: "thinking-marker" }, { type: "text", text: "quokka traced" }] } },
    { type: "message", timestamp: at(8), message: { role: "toolResult", content: [{ type: "text", text: "tool-output-marker" }] } },
  ));

  const agy = path.join(home, ".gemini/antigravity-cli");
  write(path.join(agy, "brain", ids.agy, ".system_generated/logs/transcript.jsonl"), lines(
    { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: at(9), content: "<USER_REQUEST>\nDraw the narwhal flow\n</USER_REQUEST>\n<ADDITIONAL_METADATA>injected-context-marker</ADDITIONAL_METADATA>" },
    { type: "PLANNER_RESPONSE", source: "MODEL", created_at: at(9), content: "narwhal drawn" },
    { type: "VIEW_FILE", source: "MODEL", created_at: at(9), content: "tool-output-marker" },
  ));
  const summaries = new Database(path.join(agy, "conversation_summaries.db"), { create: true });
  summaries.run("CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT)");
  summaries.query("INSERT INTO conversation_summaries VALUES (?, ?)").run(ids.agy, JSON.stringify([Bun.pathToFileURL(work).href]));
  summaries.close();

  write(path.join(home, ".local/share/amp/threads", `${ids.amp}.json`), JSON.stringify({
    id: ids.amp, created: Date.parse(at(10)), env: { initial: { trees: [{ uri: Bun.pathToFileURL(work).href }] } },
    messages: [
      { role: "user", content: [{ type: "text", text: "Summarise the ibex notes" }], meta: { sentAt: Date.parse(at(10)) } },
      { role: "assistant", content: [{ type: "text", text: "ibex summarised" }] },
    ],
  }));
  write(path.join(home, ".local/share/amp/threads", "T-broken.json"), "{ not json");

  return { root, home, work, launch, claudeProject, claudeFile, cache: path.join(root, "cache") };
}

type Workspace = ReturnType<typeof workspace>;

function run(space: Workspace, args: string[], env: Record<string, string> = {}, preload?: string) {
  const command = preload ? [process.execPath, "--preload", preload, script, ...args] : [script, ...args];
  const result = Bun.spawnSync(command, {
    env: { ...process.env, HOME: space.home, XDG_CACHE_HOME: space.cache, ...env },
    stdout: "pipe", stderr: "pipe", timeout: 60_000,
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

// Logs every path the script opens through node:fs, and can run code on each of them.
function spy(space: Workspace, onOpen = "") {
  const log = path.join(space.root, "opened.log");
  const file = path.join(space.root, "spy.ts");
  write(file, `
    import fs from "node:fs";
    for (const name of ["openSync", "readFileSync", "createReadStream", "open", "readFile"]) {
      const original = (fs as any)[name];
      (fs as any)[name] = function (file: unknown, ...rest: unknown[]) {
        if (typeof file === "string") {
          fs.appendFileSync(${JSON.stringify(log)}, file + "\\n");
          ${onOpen}
        }
        return original.call(this, file, ...rest);
      };
    }
  `);
  return { file, opened: () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean), clear: () => fs.rmSync(log, { force: true }) };
}

function search(space: Workspace, query: string, ...flags: string[]) {
  const result = run(space, ["search", query, "--json", ...flags]);
  expect(result.err).toBe("");
  expect(result.code).toBe(0);
  return JSON.parse(result.out).results as Record<string, any>[];
}

describe("ai-sessions search", () => {
  test("finds every tool's sessions with folder, first message, snippet and resume command", () => {
    const space = workspace();
    const cases = [
      ["zebra migration", "claude", ids.claude, "Plan the Zebra migration", ["ai-launch", "claude", "default", "--resume", ids.claude]],
      ["okapi is FIXED", "codex", ids.codex, "Fix the okapi build", ["ai-launch", "codex", "personal", "resume", ids.codex]],
      ["compressed-marker", "codex", ids.codexZst, "Review the okapi diff", codexDefault(ids.codexZst)],
      ["quokka traced", "pi", ids.pi, "Trace the quokka bug", ["pi", "--session", ids.pi]],
      ["narwhal drawn", "agy", ids.agy, "Draw the narwhal flow", ["agy", "--conversation", ids.agy]],
      ["ibex summarised", "amp", ids.amp, "Summarise the ibex notes", ["amp", "threads", "continue", ids.amp]],
    ] as const;
    for (const [query, tool, id, first, resume] of cases) {
      const results = search(space, query);
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ tool, sessionId: id, cwd: space.work, firstMessage: first, resume: [...resume] });
      expect(results[0]!.snippet.toLowerCase()).toContain(query.toLowerCase());
      expect(results[0]!.resumeShell).toStartWith(`cd '${space.work}' && `);
    }
  });

  test("ignores tool output, injected context and thinking", () => {
    const space = workspace();
    for (const marker of ["tool-output-marker", "injected-context-marker", "thinking-marker", "meta-only-marker"]) {
      expect(search(space, marker)).toEqual([]);
    }
  });

  test("lists linked histories once, newest first, with the account that used them", () => {
    const space = workspace();
    const results = search(space, "a", "--limit", "100");
    expect(results.map((r) => r.sessionId)).toEqual(
      [ids.amp, ids.agy, ids.pi, ids.codexZst, ids.codex, ids.claudeWork, ids.claude]);
    const account = Object.fromEntries(results.map((r) => [r.sessionId, r.account]));
    expect(account[ids.claudeWork]).toBe("Work");
    expect(account[ids.codex]).toBe("Personal");
    expect(account[ids.claude]).toBe("default");
  });

  test("remembers the account after the CLI removes its per-session entry", () => {
    const space = workspace();
    search(space, "office");
    fs.rmSync(path.join(space.launch, "claude-work", "session-env"), { recursive: true });
    expect(search(space, "office")[0]!.account).toBe("Work");
  });

  test("credits subagent text to the parent session", () => {
    const space = workspace();
    const results = search(space, "subagent-only-marker");
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ sessionId: ids.claude, cwd: space.work, firstMessage: "Plan the Zebra migration" });
  });

  test("applies the tool, account, since and limit filters", () => {
    const space = workspace();
    const found = (...flags: string[]) => search(space, "zebra", ...flags).map((r) => r.sessionId);
    expect(found()).toEqual([ids.claudeWork, ids.claude]);
    expect(found("--limit", "1")).toEqual([ids.claudeWork]);
    expect(found("--account", "work")).toEqual([ids.claudeWork]);
    expect(found("--account", "Default")).toEqual([ids.claude]);
    expect(found("--tool", "codex")).toEqual([]);
    expect(found("--since", "1")).toEqual([]);
    expect(found("--since", "100000")).toHaveLength(2);
    expect(run(space, ["search", "x", "--tool", "vim"]).code).toBe(1);
    expect(run(space, ["search", "x", "--limit", "no"]).code).toBe(1);
  });

  test("matches non-ASCII text without regard to case, and regular expressions on request", () => {
    const space = workspace();
    expect(search(space, "ÜNÏCODE stripes")).toHaveLength(1);
    expect(search(space, "z.bra (plan|question)")).toEqual([]);
    expect(search(space, "z.bra (plan|question)", "--regex")).toHaveLength(2);
    expect(run(space, ["search", "(", "--regex"]).err).toContain("Invalid regular expression");
  });

  test("stops a regular expression that backtracks without end", () => {
    const space = workspace();
    write(path.join(space.home, ".pi/agent/sessions/slow.jsonl"), lines(
      { type: "session", id: "slow" },
      ...Array.from({ length: 30 }, () => ({ type: "message", message: { role: "user", content: `${"a".repeat(40)}!` } })),
    ));
    const started = Date.now();
    const result = run(space, ["search", "(a+)+$", "--regex"], { AI_SESSIONS_REGEX_TIMEOUT_MS: "2000" });
    expect(result.code).toBe(1);
    expect(result.err).toContain("took longer than 2 s");
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 90_000);

  test("treats impossible timestamps as unknown", () => {
    const space = workspace();
    write(path.join(space.home, ".local/share/amp/threads/T-far.json"), JSON.stringify({
      id: "T-far", created: 1e20,
      messages: [{ role: "user", content: [{ type: "text", text: "faraway-marker" }], meta: { sentAt: -5e18 } }],
    }));
    write(path.join(space.home, ".pi/agent/sessions/far.jsonl"), lines(
      { type: "session", id: "far" },
      { type: "message", timestamp: 9e15, message: { role: "user", content: "faraway-marker" } },
    ));
    const results = search(space, "faraway-marker");
    expect(results).toHaveLength(2);
    for (const result of results) expect(result.lastActivity).toBeNull();
    expect(search(space, "faraway-marker", "--since", "100000")).toEqual([]);
    const text = run(space, ["search", "faraway-marker"]);
    expect(text.code).toBe(0);
    expect(text.out).toContain("unknown time");
  });

  const slowSession = (space: Workspace, messages: number) =>
    write(path.join(space.home, ".pi/agent/sessions/slow.jsonl"), lines(
      { type: "session", id: "slow" },
      ...Array.from({ length: messages }, () => ({ type: "message", message: { role: "user", content: `${"a".repeat(40)}!` } })),
    ));

  test("applies the filters before the regular expression scans anything", () => {
    const space = workspace();
    slowSession(space, 30);
    const result = run(space, ["search", "(a+)+$|zebra", "--regex", "--tool", "claude", "--json"],
      { AI_SESSIONS_REGEX_TIMEOUT_MS: "3000" });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).results.length).toBeGreaterThan(0);
  }, 90_000);

  test("reports a search that did not finish as an error, in text and JSON", () => {
    const space = workspace();
    slowSession(space, 30);
    const timedOut = run(space, ["search", "(a+)+$", "--regex", "--json"], { AI_SESSIONS_REGEX_TIMEOUT_MS: "2000" });
    expect(timedOut.code).toBe(1);
    expect(JSON.parse(timedOut.out).error).toContain("took longer than 2 s");
  }, 90_000);

  test("does not report a clean no-match when the engine gives up on a message", () => {
    const space = workspace();
    slowSession(space, 1);
    const text = run(space, ["search", "(a+)+$", "--regex"]);
    expect(text.code).toBe(1);
    expect(text.err).toContain("incomplete");
    expect(text.out).not.toContain("No matching sessions");
    const json = run(space, ["search", "(a+)+$", "--regex", "--json"]);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out).error).toContain("incomplete");
  }, 60_000);

  test("keeps terminal escapes out of the text output", () => {
    const space = workspace();
    const result = run(space, ["search", "stripes"]);
    expect(result.out).toContain("STRIPES");
    expect(result.out).not.toContain("\u001b");
    expect(run(space, ["search", "no-such-thing"]).out).toBe("No matching sessions.\n");
  });

  test("rereads changed transcripts, drops removed ones and keeps the cache private", () => {
    const space = workspace();
    expect(search(space, "later-marker")).toEqual([]);
    fs.appendFileSync(space.claudeFile, lines(claudeMessage("assistant", [{ type: "text", text: "later-marker" }], 11, space.work)));
    expect(search(space, "later-marker")).toHaveLength(1);
    fs.rmSync(space.claudeFile);
    expect(search(space, "later-marker")).toEqual([]);
    const directory = path.join(space.cache, "ai-sessions");
    expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
    for (const file of fs.readdirSync(directory)) {
      expect(fs.statSync(path.join(directory, file)).mode & 0o777).toBe(0o600);
    }
  });
});

describe("ai-sessions credential files", () => {
  test("never opens a file named like a credential", () => {
    const space = workspace();
    const secret = lines(
      { type: "session", id: "leak", cwd: space.work },
      claudeMessage("user", "leaked-marker", 2, space.work),
      { type: "message", message: { role: "user", content: "leaked-marker" } },
    );
    const forbidden = [
      path.join(space.home, ".claude/.credentials.json"),
      path.join(space.home, ".claude/projects/p/.credentials.jsonl"),
      path.join(space.home, ".claude/projects/p/auth.jsonl"),
      path.join(space.home, ".codex/auth.json"),
      path.join(space.home, ".codex/sessions/api-token.jsonl"),
      path.join(space.home, ".pi/agent/auth.json"),
      path.join(space.home, ".pi/agent/sessions/credential.jsonl"),
      path.join(space.home, ".pi/agent/sessions/client-secret.jsonl"),
      path.join(space.home, ".pi/agent/sessions/private.key"),
      path.join(space.home, ".local/share/amp/secrets.json"),
      path.join(space.home, ".local/share/amp/threads/T-token.json"),
    ];
    for (const file of forbidden) write(file, secret);
    // Harmless names that lead to a credential file.
    link(path.join(space.home, ".codex/auth.json"), path.join(space.home, ".codex/sessions/innocent.jsonl"));
    link(path.join(space.home, ".pi/agent/auth.json"), path.join(space.home, ".pi/agent/sessions/notes.jsonl"));
    link(path.join(space.home, ".claude/.credentials.json"),
      path.join(space.home, ".gemini/antigravity-cli/brain/x/.system_generated/logs/transcript.jsonl"));

    const watch = spy(space);
    const result = run(space, ["search", "leaked-marker", "--json"], {}, watch.file);
    expect(result.err).toBe("");
    expect(JSON.parse(result.out).results).toEqual([]);
    const opened = watch.opened();
    // The spy does see transcript reads.
    expect(opened).toContain(space.claudeFile);
    const names = opened.map((file) => path.basename(fs.realpathSync(file)));
    expect(names.filter((name) => /auth|credential|secret|token|\.key$/i.test(name))).toEqual([]);
  });
});

describe("ai-sessions walk", () => {
  test("does not follow a folder that turns into a link while the history is walked", () => {
    const space = workspace();
    const outside = path.join(space.root, "outside");
    write(path.join(outside, "x.jsonl"), lines({ type: "session", id: "outside" }));
    const victim = path.join(space.home, ".pi/agent/sessions/victim");
    write(path.join(victim, "x.jsonl"), lines({ type: "session", id: "inside" }));
    const log = path.join(space.root, "opened.log");
    const swap = path.join(space.root, "swap.ts");
    write(swap, `
      import fs from "node:fs";
      let swapped = false;
      for (const name of ["openSync", "readdirSync"]) {
        const original = (fs as any)[name];
        (fs as any)[name] = function (file: unknown, ...rest: unknown[]) {
          if (typeof file === "string" && file.endsWith("/victim") && !swapped) {
            swapped = true;
            fs.renameSync(file, file + ".moved");
            fs.symlinkSync(${JSON.stringify(outside)}, file);
          }
          if (name === "openSync") fs.appendFileSync(${JSON.stringify(log)}, String(file) + "\\n");
          return original.call(this, file, ...rest);
        };
      }
    `);
    expect(run(space, ["search", "a"], {}, swap).code).toBe(0);
    expect(fs.lstatSync(victim).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(log, "utf8")).not.toContain("/victim/x.jsonl");
  });
});

describe("ai-sessions output", () => {
  test("never prints control characters that a transcript put there", () => {
    const space = workspace();
    const folder = path.join(space.root, "odd\u001b]0;title\u0007 \u009b31m\u202e'dir");
    write(path.join(space.home, ".pi/agent/sessions/odd.jsonl"), lines(
      { type: "session", id: "odd", cwd: folder },
      { type: "message", message: { role: "user", content: "odd-marker \u001b[2J \u009b \u007f \u202e end" } },
    ));
    const controls = /(?!\n)[\p{Cc}\p{Cf}]/u;
    for (const args of [["search", "odd-marker"], ["search", "odd-marker", "--json"], ["open", "pi", "odd"]]) {
      const result = run(space, args);
      expect(result.code).toBe(0);
      expect(result.out).not.toMatch(controls);
    }
    // Every field, including ones that do not come from the transcript.
    const login = path.join(space.launch, "claude-ev\nil\u001b[2J\u2028x");
    fs.mkdirSync(path.join(login, "session-env", ids.claude), { recursive: true });
    const listed = run(space, ["search", "zebra migration"]);
    expect(listed.out).not.toMatch(/(?!\n)[\p{Cc}\p{Cf}\p{Zl}]/u);
    expect(listed.out.trimEnd().split("\n")).toHaveLength(4);
    const failed = run(space, ["search", "x", "--tool", "no\nsuch\u001b"]);
    expect(failed.err.trimEnd()).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    // Escaped, not lost: JSON still carries the folder, and the shell form still means it.
    const [found] = search(space, "odd-marker");
    expect(found!.cwd).toBe(folder);
    const shell = found!.resumeShell.slice("cd ".length, found!.resumeShell.indexOf(" && "));
    expect(Bun.spawnSync(["bash", "-c", `printf %s ${shell}`], { env: { LC_ALL: "C.UTF-8" } }).stdout.toString()).toBe(folder);
  });
});

describe("ai-sessions transcript files", () => {
  test("does not read through links inside a history or from hard-linked files", () => {
    const space = workspace();
    const sessions = path.join(space.home, ".pi/agent/sessions");
    const leak = (id: string) => lines(
      { type: "session", id, cwd: space.work },
      { type: "message", message: { role: "user", content: "leaked-marker" } },
    );
    write(path.join(space.home, ".pi/agent/auth.json"), leak("hard"));
    fs.linkSync(path.join(space.home, ".pi/agent/auth.json"), path.join(sessions, "notes.jsonl"));
    write(path.join(space.root, "outside/file.jsonl"), leak("soft"));
    link(path.join(space.root, "outside/file.jsonl"), path.join(sessions, "linked.jsonl"));
    link(path.join(space.root, "outside"), path.join(sessions, "linked-folder"));
    link(path.join(space.root, "outside/file.jsonl"),
      path.join(space.home, ".gemini/antigravity-cli/brain/y/.system_generated/logs/transcript.jsonl"));
    expect(search(space, "leaked-marker")).toEqual([]);
  });
});

describe("ai-sessions index", () => {
  const index = (space: Workspace) => path.join(space.cache, "ai-sessions/index.sqlite");

  test("refuses an index, or journal, that is a link or not private", () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      const space = workspace();
      const target = path.join(space.root, "target");
      write(target, "keep me");
      fs.chmodSync(target, 0o600);
      link(target, `${index(space)}${suffix}`);
      const result = run(space, ["search", "zebra"]);
      expect(result.code).toBe(1);
      expect(result.err).toContain("Refusing");
      expect(fs.readFileSync(target, "utf8")).toBe("keep me");
    }
    const space = workspace();
    write(index(space), "");
    fs.chmodSync(index(space), 0o644);
    expect(run(space, ["search", "zebra"]).err).toContain("Refusing");
  });

  test("refuses a cache folder that is a link", () => {
    const space = workspace();
    const target = path.join(space.root, "target");
    fs.mkdirSync(target);
    link(target, path.join(space.cache, "ai-sessions"));
    expect(run(space, ["search", "zebra"]).code).toBe(1);
    expect(fs.readdirSync(target)).toEqual([]);
  });

  test("does not write to a foreign database, or its write-ahead log, while finding out", () => {
    const space = workspace();
    const origin = path.join(space.root, "origin.db");
    const db = new Database(origin, { create: true });
    db.run("PRAGMA journal_mode = WAL");
    db.run("CREATE TABLE files (keep TEXT)");
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    db.run("INSERT INTO files VALUES ('only-in-the-log')");
    fs.mkdirSync(path.dirname(index(space)), { recursive: true });
    const before = ["", "-wal"].map((suffix) => {
      fs.copyFileSync(origin + suffix, index(space) + suffix);
      fs.chmodSync(index(space) + suffix, 0o600);
      return fs.readFileSync(origin + suffix);
    });
    db.close();
    expect(run(space, ["search", "zebra"]).err).toContain("moved it to");
    const folder = path.dirname(index(space));
    const aside = fs.readdirSync(folder).find((name) => /^index\.sqlite\.aside-\d+$/.test(name))!;
    expect(["", "-wal"].map((suffix) => fs.readFileSync(path.join(folder, aside + suffix)))).toEqual(before);
  });

  test("moves a database it did not make aside without touching its tables", () => {
    for (const foreign of ["database", "text"]) {
      const space = workspace();
      fs.mkdirSync(path.dirname(index(space)), { recursive: true });
      if (foreign === "database") {
        const db = new Database(index(space), { create: true });
        db.run("CREATE TABLE files (keep TEXT)");
        db.run("INSERT INTO files VALUES ('foreign-row')");
        db.close();
      } else write(index(space), "not a database, but someone's file\n".repeat(20));
      fs.chmodSync(index(space), 0o600);
      const before = fs.readFileSync(index(space));
      const result = run(space, ["search", "zebra", "--json"]);
      expect(result.err).toContain("moved it to");
      expect(JSON.parse(result.out).results).toHaveLength(2);
      const aside = fs.readdirSync(path.dirname(index(space))).find((name) => /^index\.sqlite\.aside-\d+$/.test(name))!;
      expect(fs.readFileSync(path.join(path.dirname(index(space)), aside))).toEqual(before);
    }
  });
});

describe("ai-sessions concurrent runs", () => {
  test("do not overwrite a row that a later read stored in the meantime", () => {
    const space = workspace();
    search(space, "zebra");
    const index = path.join(space.cache, "ai-sessions/index.sqlite");
    fs.appendFileSync(space.claudeFile, lines(claudeMessage("assistant", "older-read", 11, space.work)));
    // Another run that read the file later stores its row while this one is still parsing.
    const watch = spy(space, `
      if (file === ${JSON.stringify(space.claudeFile)}) {
        const { Database } = require("bun:sqlite");
        const other = new Database(${JSON.stringify(index)});
        other.query("UPDATE files SET body = 'newer-read', mtime = mtime + 1000000 WHERE path = ?").run(file);
        other.close();
      }
    `);
    expect(run(space, ["search", "zebra"], {}, watch.file).code).toBe(0);
    const db = new Database(index);
    const row = db.query("SELECT body FROM files WHERE path = ?").get(space.claudeFile) as { body: string };
    db.close();
    expect(row.body).toBe("newer-read");
  });
});

describe("ai-sessions unusual files", () => {
  const limit = 256 * 1024 * 1024;

  test("skips a FIFO instead of waiting on it", () => {
    const space = workspace();
    const logs = path.join(space.home, ".gemini/antigravity-cli/brain/fifo/.system_generated/logs");
    fs.mkdirSync(logs, { recursive: true });
    expect(Bun.spawnSync(["mkfifo", path.join(logs, "transcript.jsonl")]).exitCode).toBe(0);
    expect(search(space, "narwhal")).toHaveLength(1);
  });

  test("skips transcripts over the size limit, plain or compressed, and says so", () => {
    const space = workspace();
    const big = path.join(space.home, ".pi/agent/sessions/big.jsonl");
    write(big, lines({ type: "session", id: "big" }, { type: "message", message: { role: "user", content: "oversize-marker" } }));
    fs.truncateSync(big, limit + 1);
    const packed = path.join(space.home, ".codex/sessions/rollout-packed.jsonl.zst");
    write(packed, Bun.zstdCompressSync(Buffer.alloc(limit + 1)));
    const output = () => JSON.parse(run(space, ["search", "oversize-marker", "--json"]).out);
    // Twice: the second run answers from the index.
    for (const result of [output(), output()]) {
      expect(result.results).toEqual([]);
      expect(result.stats.skipped.map((entry: any) => entry.path).sort()).toEqual([packed, big].sort());
    }
    expect(run(space, ["search", "oversize-marker"]).err).toContain("2 transcripts over 256 MiB were not searched");
  }, 120_000);

  test("does not hold the index write lock while reading transcripts", () => {
    const space = workspace();
    search(space, "zebra");
    const blocked = path.join(space.root, "blocked.log");
    const index = path.join(space.cache, "ai-sessions/index.sqlite");
    fs.appendFileSync(space.claudeFile, lines(claudeMessage("assistant", "changed", 11, space.work)));
    const watch = spy(space, `
      if (file.endsWith(".jsonl")) {
        const { Database } = require("bun:sqlite");
        const other = new Database(${JSON.stringify(index)});
        try {
          other.run("BEGIN IMMEDIATE");
          other.run("ROLLBACK");
        } catch {
          fs.writeFileSync(${JSON.stringify(blocked)}, "locked");
        }
        other.close();
      }
    `);
    expect(run(space, ["search", "zebra"], {}, watch.file).code).toBe(0);
    expect(watch.opened()).toContain(space.claudeFile);
    expect(fs.existsSync(blocked)).toBe(false);
  });
});

describe("ai-sessions memory", () => {
  test("reads a large transcript, plain or compressed, without holding it whole", () => {
    const space = workspace();
    const output = JSON.stringify({ type: "message", message: { role: "toolResult", content: "x".repeat(1 << 20) } }) + "\n";
    const said = JSON.stringify({ type: "message", message: { role: "user", content: "after-the-bulk" } }) + "\n";
    const big = Buffer.concat([...Array.from({ length: 200 }, () => Buffer.from(output)), Buffer.from(said)]);
    write(path.join(space.home, ".pi/agent/sessions/big.jsonl"),
      Buffer.concat([Buffer.from(lines({ type: "session", id: "big" })), big]));
    write(path.join(space.home, ".codex/sessions/rollout-big.jsonl.zst"), Bun.zstdCompressSync(Buffer.concat([
      Buffer.from(codexRollout("big-codex", space.work, 2, "packed-bulk", "ok")), big,
    ])));
    const report = path.join(space.root, "memory");
    const measure = path.join(space.root, "measure.ts");
    write(measure, `
      import fs from "node:fs";
      // VmHWM starts afresh here; maxRSS would include the test runner's own peak.
      process.on("exit", () => fs.writeFileSync(${JSON.stringify(report)},
        /VmHWM:\\s*(\\d+)/.exec(fs.readFileSync("/proc/self/status", "utf8"))![1]!));
    `);
    const result = run(space, ["search", "after-the-bulk", "--json"], {}, measure);
    expect(JSON.parse(result.out).results.map((r: any) => r.sessionId)).toEqual(["big"]);
    expect(search(space, "packed-bulk")).toHaveLength(1);
    const megabytes = Number(fs.readFileSync(report, "utf8")) / 1024;
    expect(megabytes).toBeLessThan(350);
  }, 60_000);
});

describe("ai-sessions agy summaries", () => {
  const database = (space: Workspace) => path.join(space.home, ".gemini/antigravity-cli/conversation_summaries.db");

  test("ignores a summaries database that is a link or has a second name", () => {
    for (const make of [fs.symlinkSync, fs.linkSync]) {
      const space = workspace();
      const elsewhere = path.join(space.root, "elsewhere.db");
      fs.renameSync(database(space), elsewhere);
      make(elsewhere, database(space));
      expect(search(space, "narwhal")[0]).toMatchObject({ sessionId: ids.agy, cwd: null });
    }
  });

  test("reads the database it checked, not one swapped in afterwards", () => {
    const space = workspace();
    const other = path.join(space.root, "other.db");
    const db = new Database(other, { create: true });
    db.run("CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT)");
    db.query("INSERT INTO conversation_summaries VALUES (?, ?)").run(ids.agy, JSON.stringify(["file:///swapped-in"]));
    db.close();
    const swap = path.join(space.root, "swap.ts");
    write(swap, `
      import fs from "node:fs";
      const original = fs.readlinkSync;
      (fs as any).readlinkSync = function (file: string, ...rest: any[]) {
        const target = original.call(this, file, ...rest) as string;
        // Right after the descriptor has been checked.
        if (target === ${JSON.stringify(database(space))}) fs.renameSync(${JSON.stringify(other)}, target);
        return target;
      };
    `);
    const result = run(space, ["search", "narwhal", "--json"], {}, swap);
    expect(fs.existsSync(other)).toBe(false);
    expect(JSON.parse(result.out).results[0].cwd).not.toBe("/swapped-in");
  });

  test("opens it only when agy is searched", () => {
    const space = workspace();
    const watch = spy(space);
    expect(run(space, ["search", "a", "--json"], {}, watch.file).code).toBe(0);
    expect(watch.opened()).toContain(database(space));
    watch.clear();
    expect(run(space, ["search", "a", "--tool", "pi", "--json"], {}, watch.file).code).toBe(0);
    expect(watch.opened()).not.toContain(database(space));
  });
});

describe("ai-sessions resume commands", () => {
  const resumeOf = (space: Workspace, query: string) => search(space, query)[0]!.resume;

  test("go through the login that used the session", () => {
    const space = workspace();
    expect(resumeOf(space, "office")).toEqual(["ai-launch", "claude", "work", "--resume", ids.claudeWork]);
    expect(resumeOf(space, "zebra migration")).toEqual(["ai-launch", "claude", "default", "--resume", ids.claude]);
    expect(search(space, "compressed-marker")[0]!.resume).toEqual(codexDefault(ids.codexZst));
  });

  test("go through ai-launch for the Claude alt login, which Codex does not have", () => {
    const space = workspace();
    fs.mkdirSync(path.join(space.launch, "claude-alt", "session-env", ids.claude), { recursive: true });
    write(path.join(space.launch, "codex-alt", "sessions/rollout-only.jsonl"),
      codexRollout("only-codex", space.work, 2, "lonely-codex", "ok"));
    expect(search(space, "zebra migration", "--account", "alt")[0]).toMatchObject({
      account: "Alt", resume: ["ai-launch", "claude", "alt", "--resume", ids.claude],
    });
    expect(resumeOf(space, "lonely-codex")).toEqual(
      ["env", `CODEX_HOME=${path.join(space.launch, "codex-alt")}`, "codex", "resume", "only-codex"]);
  });

  test("go through ai-launch for the Claude sprdh login", () => {
    const space = workspace();
    fs.mkdirSync(path.join(space.launch, "claude-sprdh", "session-env", ids.claude), { recursive: true });
    expect(search(space, "zebra migration", "--account", "sprdh")[0]).toMatchObject({
      account: "Sprdh", resume: ["ai-launch", "claude", "sprdh", "--resume", ids.claude],
    });
  });

  test("keep one row per login when two hold the same id, each with its own match", () => {
    const space = workspace();
    const claude = path.join(space.launch, "claude-work");
    fs.rmSync(path.join(claude, "projects"));
    fs.rmSync(path.join(claude, "session-env"), { recursive: true });
    write(path.join(claude, "projects/p", `${ids.claude}.jsonl`),
      lines(claudeMessage("user", "zebra copy at work", 12, space.work)));
    const codex = path.join(space.launch, "codex-work");
    write(path.join(codex, "sessions/rollout-only.jsonl"),
      codexRollout("only-codex", space.work, 2, "lonely-codex", "ok"));

    const work = search(space, "zebra", "--account", "work");
    expect(work).toHaveLength(1);
    expect(work[0]).toMatchObject({
      account: "Work", sessionId: ids.claude, snippet: "zebra copy at work",
      resume: ["ai-launch", "claude", "work", "--resume", ids.claude],
    });
    expect(search(space, "zebra migration")[0]).toMatchObject({ account: "default", sessionId: ids.claude });
    expect(search(space, "zebra").filter((r) => r.sessionId === ids.claude).map((r) => r.account)).toEqual(["Work", "default"]);
    expect(resumeOf(space, "lonely-codex")).toEqual(["ai-launch", "codex", "work", "resume", "only-codex"]);

    const both = run(space, ["open", "claude", ids.claude]);
    expect(both.out).toContain("ai-launch claude work --resume");
    expect(both.out).toContain("ai-launch claude default --resume");
    expect(run(space, ["open", "claude", ids.claude, "--hc"]).err).toContain("--account");
    expect(run(space, ["open", "claude", ids.claude, "--account", "work"]).out).not.toContain("claude default");
  });
});

describe("ai-sessions open", () => {
  test("prints the resume command and folder", () => {
    const space = workspace();
    const result = run(space, ["open", "codex", ids.codex]);
    expect(result.code).toBe(0);
    expect(result.out).toBe(
      `folder: ${space.work}\nresume: cd '${space.work}' && ai-launch codex personal resume ${ids.codex}\n`);
    expect(run(space, ["open", "codex", "nope"]).err).toContain("No codex session");
  });

  test("--hc starts the resume command in the session's folder", () => {
    const space = workspace();
    const bin = path.join(space.root, "bin");
    const log = path.join(space.root, "hc.log");
    write(path.join(bin, "hc"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\n`);
    fs.chmodSync(path.join(bin, "hc"), 0o755);
    const env = { PATH: `${bin}:${process.env.PATH}` };
    expect(run(space, ["open", "claude", ids.claude, "--hc"], env).code).toBe(0);
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(
      ["run", "--bg", "--keep", "--cwd", space.work, "--", "ai-launch", "claude", "default", "--resume", ids.claude]);

    fs.rmSync(log);
    fs.rmSync(space.work, { recursive: true });
    expect(run(space, ["open", "claude", ids.claude, "--hc"], env).code).toBe(1);
    expect(fs.existsSync(log)).toBe(false);
  });
});
