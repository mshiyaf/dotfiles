import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dir, "../scripts/.local/bin/ai-usage");
const endpoint = "https://opencode.ai/inference/go/v1/usage";
const key = "fake-opencode-go-test-key";
const roots: string[] = [];

const fetchStub = `
import fs from "node:fs";
globalThis.fetch = async (input, init) => {
  const authorization = init?.headers?.Authorization;
  fs.appendFileSync(process.env.FETCH_LOG, JSON.stringify({
    url: String(input),
    expectedBearer: authorization === "Bearer " + process.env.TEST_KEY,
    redirect: init?.redirect,
    hasTimeout: init?.signal instanceof AbortSignal,
  }) + "\\n");
  if (process.env.FETCH_STATUS === "throw") throw new Error(authorization);
  const status = Number(process.env.FETCH_STATUS);
  if (status !== 200) return new Response(authorization, { status });
  return Response.json(JSON.parse(process.env.FETCH_BODY));
};
`;

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(useXdg = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-usage-test-"));
  roots.push(root);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const config = useXdg ? path.join(root, "config") : path.join(home, ".config");
  const keyFile = path.join(config, "ai-usage", "opencode-go.key");
  const preload = path.join(root, "fetch-stub.ts");
  const fetchLog = path.join(root, "fetch.jsonl");
  fs.mkdirSync(bin);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(bin, "amp"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  fs.writeFileSync(preload, fetchStub);
  fs.writeFileSync(fetchLog, "");

  return {
    root,
    writeAgy(command: string) {
      fs.writeFileSync(path.join(bin, "agy"), [
        "#!/bin/sh",
        '[ "$#" -eq 2 ] && [ "$1" = usage ] && [ "$2" = --json ] || exit 64',
        command,
      ].join("\n"), { mode: 0o755 });
    },
    writeKey(mode = 0o600) {
      fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(keyFile, `  ${key}  \r\nignored second line\n`, { mode: 0o600 });
      fs.chmodSync(keyFile, mode);
    },
    run({ status = 200, body = {}, json = true }: { status?: number | "throw"; body?: unknown; json?: boolean } = {}) {
      const result = Bun.spawnSync([process.execPath, "--preload", preload, script, ...(json ? ["--json"] : [])], {
        cwd: root,
        env: {
          HOME: home,
          PATH: bin,
          XDG_CONFIG_HOME: useXdg ? config : "",
          OPENCODE_API_KEY: "ignored-test-pi-key",
          FETCH_LOG: fetchLog,
          FETCH_STATUS: String(status),
          FETCH_BODY: JSON.stringify(body),
          TEST_KEY: key,
          NO_COLOR: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 25_000,
      });
      const stdout = result.stdout.toString();
      const stderr = result.stderr.toString();
      expect(stdout.includes(key) || stderr.includes(key)).toBe(false);
      expect(result.exitCode, stderr).toBe(0);
      return { stdout, stderr };
    },
    requests() {
      return fs.readFileSync(fetchLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    },
  };
}

const pool = { agent: "OpenCode Go", account: "default", pool: "default" };
const goPool = (stdout: string) => JSON.parse(stdout).find(({ agent }: { agent: string }) => agent === pool.agent);
const unavailable = (note: string) => ({ ...pool, limit: "-", used: null, resetAt: null, note });

test.each([0, 33])("maps the OpenCode Go quota windows at %i percent rolling usage", (rolling) => {
  const env = fixture(true);
  env.writeKey(0o400);
  const rollingReset = new Date(Date.now() + 3600_000);
  const weeklyReset = new Date(Date.now() + 3 * 86400_000);
  const monthlyReset = new Date(Date.now() + 15 * 86400_000);
  const body = { usage: {
    rolling: { status: "ok", percent: rolling, resetsAt: rollingReset.toISOString() },
    weekly: { status: "ok", percent: 27, resetsAt: weeklyReset.toISOString() },
    monthly: { status: "ok", percent: 42, resetsAt: monthlyReset.toISOString() },
  } };

  const { stdout, stderr } = env.run({ body });
  expect(goPool(stdout)).toEqual({
    ...pool,
    left: 58,
    usageIncomplete: false,
    nextResetAt: (rolling ? rollingReset : weeklyReset).getTime(),
    status: "usable",
    rows: [
      { ...pool, limit: "5h", used: rolling, resetAt: rolling ? rollingReset.getTime() : null },
      { ...pool, limit: "7d", used: 27, resetAt: weeklyReset.getTime() },
      { ...pool, limit: "monthly", used: 42, resetAt: monthlyReset.getTime() },
    ],
  });
  expect(stderr).toBe("");
  expect(env.requests()).toEqual([{ url: endpoint, expectedBearer: true, redirect: "error", hasTimeout: true }]);
  expect(env.run({ body, json: false }).stdout).toContain("OpenCode Go");
});

test("treats a rate-limited window as exhausted even when reported usage is below 100 percent", () => {
  const env = fixture();
  env.writeKey();
  const rollingReset = new Date(Date.now() + 3600_000);
  const weeklyReset = new Date(Date.now() + 1800_000);
  const monthlyReset = new Date(Date.now() + 15 * 86400_000);
  const body = { usage: {
    rolling: { status: "rate-limited", percent: 0, resetsAt: rollingReset.toISOString() },
    weekly: { status: "ok", percent: 87, resetsAt: weeklyReset.toISOString() },
    monthly: { status: "ok", percent: 42, resetsAt: monthlyReset.toISOString() },
  } };

  const { stdout } = env.run({ body });
  expect(goPool(stdout)).toMatchObject({
    left: 0,
    nextResetAt: rollingReset.getTime(),
    status: "blocked",
    rows: [
      { limit: "5h", used: 100, resetAt: rollingReset.getTime() },
      { limit: "7d", used: 87, resetAt: weeklyReset.getTime() },
      { limit: "monthly", used: 42, resetAt: monthlyReset.getTime() },
    ],
  });
});

test.each(["640", "604"])("refuses a key file with mode %s", (mode) => {
  const env = fixture();
  env.writeKey(Number.parseInt(mode, 8));
  const { stdout, stderr } = env.run();

  expect(goPool(stdout)).toMatchObject({ status: "unknown", rows: [unavailable("key file must have mode 600 or stricter")] });
  expect(stderr.trim().split("\n")).toEqual(["ai-usage: OpenCode Go key file must have mode 600 or stricter"]);
  expect(env.requests()).toEqual([]);
});

test("shows one not logged in row when the OpenCode Go key file is missing", () => {
  const env = fixture();
  const { stdout, stderr } = env.run();

  expect(goPool(stdout)).toMatchObject({ status: "unknown", rows: [unavailable("not logged in")] });
  expect(stderr).toBe("");
  expect(env.requests()).toEqual([]);
});

test.each([401, 403])("shows HTTP %i without the response body", (status) => {
  const env = fixture();
  env.writeKey();
  const { stdout, stderr } = env.run({ status });

  expect(goPool(stdout)).toMatchObject({ status: "unknown", rows: [unavailable(`HTTP ${status}`)] });
  expect(stderr).toBe("");
  expect(env.requests()).toHaveLength(1);
});

test("keeps the key out of request errors", () => {
  const env = fixture();
  env.writeKey();
  const { stdout, stderr } = env.run({ status: "throw" });

  expect(goPool(stdout)).toMatchObject({ status: "unknown", rows: [unavailable("usage request failed")] });
  expect(stderr).toBe("");
  expect(env.requests()).toHaveLength(1);
});

const agyPool = { agent: "Antigravity", account: "default", pool: "default" };
const agyUsage = (stdout: string) => JSON.parse(stdout).find(({ agent }: { agent: string }) => agent === agyPool.agent);

test("reads each Antigravity quota bucket from agy usage --json", () => {
  const env = fixture();
  const reset = new Date("2026-12-14T08:52:50Z");
  const groups = [
    { name: "Gemini Models", buckets: [
      { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.59, reset_time: reset.toISOString() },
      { id: "gemini-hourly", window: "1h", remaining_fraction: 1 },
    ] },
    { name: "Other Models", buckets: [
      { id: "other-daily", window: "daily", remaining_fraction: 0, reset_time: reset.toISOString() },
    ] },
  ];
  env.writeAgy(`printf '%s\\n' '${JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } })}'`);

  const { stdout } = env.run();
  const { rows } = agyUsage(stdout);
  expect(rows).toEqual([
    { ...agyPool, limit: "weekly", used: expect.closeTo(41), resetAt: reset.getTime() },
    { ...agyPool, limit: "1h", used: 0, resetAt: null },
    { ...agyPool, limit: "daily", used: 100, resetAt: reset.getTime() },
  ]);
});

test("keeps waiting for Antigravity while another quota source can finish", () => {
  const env = fixture();
  env.writeKey();
  const groups = [{ buckets: [{ window: "weekly", remaining_fraction: 0.5 }] }];
  const response = JSON.stringify({ status: "SUCCESS", command: { data: { groups } } });
  env.writeAgy(`/bin/sleep 11\n[ -s fetch.jsonl ] || exit 4\nprintf '%s\\n' '${response}'`);

  const { stdout } = env.run();
  expect(agyUsage(stdout).rows).toEqual([{ ...agyPool, limit: "weekly", used: 50, resetAt: null }]);
  expect(env.requests()).toHaveLength(1);
}, 15_000);

test.each([
  ["missing command", null, "agy not found"],
  ["non-SUCCESS status", `printf '%s\\n' '{"status":"ERROR"}'`, "agy usage status: ERROR"],
  ["unsuccessful exit", "exit 3", "agy usage exited with code 3"],
  ["unsuccessful exit with a CLI status", `printf '%s\\n' '{"status":"UNAUTHENTICATED"}'; exit 3`, "agy usage status: UNAUTHENTICATED"],
  ["unsuccessful exit with invalid JSON", "printf 'not JSON'; exit 3", "agy usage exited with code 3"],
  ["unsuccessful exit with a SUCCESS status", `printf '%s\\n' '{"status":"SUCCESS"}'; exit 3`, "agy usage exited with code 3"],
  ["bad JSON", "printf 'not JSON'", "agy usage returned invalid JSON"],
  ["missing buckets", `printf '%s\\n' '{"status":"SUCCESS"}'`, "no quota buckets returned"],
] as const)("reports unknown Antigravity usage for %s", (_scenario, command, note) => {
  const env = fixture();
  if (command) env.writeAgy(command);

  const { stdout, stderr } = env.run();
  expect(agyUsage(stdout)).toMatchObject({
    status: "unknown",
    rows: [{ ...agyPool, limit: "-", used: null, resetAt: null, note }],
  });
  expect(stderr).toBe("");
});

test("kills the Antigravity child holding stdout open on timeout", () => {
  const env = fixture();
  const pidFile = path.join(env.root, "agy-child.pid");
  env.writeAgy('/bin/sleep 45 &\nprintf "%s\\n" "$!" > agy-child.pid\nwait');

  try {
    const { stdout, stderr } = env.run();
    expect(agyUsage(stdout)).toMatchObject({
      status: "unknown",
      rows: [{ ...agyPool, limit: "-", used: null, resetAt: null, note: "agy usage timed out after 20s" }],
    });
    expect(stderr).toBe("");

    const pid = fs.readFileSync(pidFile, "utf8").trim();
    const status = Bun.spawnSync(["ps", "-o", "stat=", "-p", pid]).stdout.toString().trim();
    expect(status).toMatch(/^(?:$|Z)/);
  } finally {
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, "SIGKILL"); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
    }
  }
}, 27_000);
