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
if (process.env.TEST_NOW) Date.now = () => Number(process.env.TEST_NOW);
const parseJson = JSON.parse;
JSON.parse = (...args) => {
  const value = parseJson(...args);
  if (process.env.FETCH_STATUS === "local-error" && value?.localError) {
    Object.defineProperty(value, "usage", { get() { throw new TypeError("local profile parsing bug"); } });
  }
  return value;
};
globalThis.fetch = async (input, init) => {
  new Request(input, init);
  const authorization = init?.headers?.Authorization;
  fs.appendFileSync(process.env.FETCH_LOG, JSON.stringify({
    url: String(input),
    expectedBearer: authorization === "Bearer " + process.env.TEST_KEY,
    // The shared test key is checked by expectedBearer; other tokens are logged to tell logins apart.
    bearer: authorization === "Bearer " + process.env.TEST_KEY ? undefined : authorization?.replace(/^Bearer /, ""),
    method: init?.method,
    body: init?.body,
    redirect: init?.redirect,
    userAgent: init?.headers?.["User-Agent"],
    hasTimeout: init?.signal instanceof AbortSignal,
  }) + "\\n");
  if (process.env.FETCH_STATUS === "throw") throw new Error(authorization);
  if (String(input).endsWith("/v1/oauth/token")) {
    const tokenStatus = Number(process.env.TOKEN_STATUS || 500);
    return tokenStatus === 200 ? Response.json(parseJson(process.env.TOKEN_BODY)) : new Response(null, { status: tokenStatus });
  }
  if (process.env.RESETS_STATUS && String(input).endsWith("reset-credits")) {
    return new Response(null, { status: Number(process.env.RESETS_STATUS) });
  }
  if (process.env.FETCH_DELAY) await Bun.sleep(Number(process.env.FETCH_DELAY));
  if (process.env.FETCH_STATUS === "invalid-json") return new Response("invalid JSON");
  if (process.env.FETCH_STATUS === "local-error") return new Response(process.env.FETCH_BODY);
  const status = Number(process.env.FETCH_STATUS);
  if (status !== 200) return new Response(authorization, {
    status,
    headers: process.env.FETCH_RETRY_AFTER ? { "Retry-After": process.env.FETCH_RETRY_AFTER } : undefined,
  });
  return Response.json(parseJson(process.env.FETCH_BODY));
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
  fs.symlinkSync(Bun.which("flock")!, path.join(bin, "flock"));
  fs.writeFileSync(path.join(bin, "amp"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  fs.writeFileSync(preload, fetchStub);
  fs.writeFileSync(fetchLog, "");

  const cache = path.join(root, "cache");
  const snapshotFile = path.join(cache, "ai-usage", "snapshot.json");
  const command = ({ status = 200, body = {}, json = true, args = [], delay = 0, retryAfter = "", now, resetsStatus, tokenStatus, tokenBody }: {
    status?: number | "throw" | "invalid-json" | "local-error"; body?: unknown; json?: boolean; args?: string[]; delay?: number; retryAfter?: string; now?: number; resetsStatus?: number;
    tokenStatus?: number; tokenBody?: unknown;
  } = {}) => ({
    cmd: [process.execPath, "--preload", preload, script, ...(json ? ["--json"] : []), ...args],
    cwd: root,
    env: {
      HOME: home,
      PATH: bin,
      XDG_CACHE_HOME: cache,
      XDG_CONFIG_HOME: useXdg ? config : "",
      OPENCODE_API_KEY: "ignored-test-pi-key",
      FETCH_LOG: fetchLog,
      FETCH_STATUS: String(status),
      FETCH_BODY: JSON.stringify(body),
      FETCH_DELAY: String(delay),
      FETCH_RETRY_AFTER: retryAfter,
      RESETS_STATUS: resetsStatus ? String(resetsStatus) : "",
      TOKEN_STATUS: tokenStatus ? String(tokenStatus) : "",
      TOKEN_BODY: JSON.stringify(tokenBody ?? {}),
      TEST_KEY: key,
      TEST_NOW: now === undefined ? "" : String(now),
      NO_COLOR: "1",
    },
    stdout: "pipe" as const,
    stderr: "pipe" as const,
  });
  return {
    root,
    snapshotFile,
    editSnapshot(edit: (snapshot: Record<string, any>) => void) {
      const snapshot = JSON.parse(fs.readFileSync(snapshotFile, "utf8"));
      edit(snapshot);
      fs.writeFileSync(snapshotFile, JSON.stringify(snapshot));
    },
    writeClaudeAccounts(rateLimitTiers: Record<string, string> = {}) {
      const dir = path.join(home, ".local/share/ai-accounts/claude");
      fs.mkdirSync(dir, { recursive: true });
      for (const account of ["personal", "work"]) {
        const rateLimitTier = rateLimitTiers[account];
        fs.writeFileSync(path.join(dir, `${account}.json`), JSON.stringify({
          claudeAiOauth: { accessToken: `test-claude-${account}`, subscriptionType: "max", rateLimitTier },
        }));
      }
    },
    writeClaudeToken(token: string) {
      const dir = path.join(home, ".local/share/ai-accounts/claude");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "personal.json"), JSON.stringify({
        claudeAiOauth: { accessToken: token, subscriptionType: "max" },
      }));
    },
    // A saved ai-account profile, or with `launch` the account's ai-launch login.
    writeClaudeLogin(account: string, auth: Record<string, unknown>, { launch = false, active = false } = {}) {
      const file = launch
        ? path.join(home, ".local/share/ai-launch", `claude-${account}`, ".credentials.json")
        : path.join(home, ".local/share/ai-accounts/claude", `${account}.json`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: auth }));
      if (active) {
        fs.writeFileSync(path.join(home, ".local/share/ai-accounts/claude/.active"), `${account}\n`);
        fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
        fs.writeFileSync(path.join(home, ".claude/.credentials.json"), JSON.stringify({ claudeAiOauth: auth }));
      }
      return file;
    },
    writeCommandCodeAccount() {
      const dir = path.join(home, ".commandcode");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify({
        apiKey: "fake-commandcode-key", userName: "test",
      }));
    },
    writeExpiredCodex() {
      const file = path.join(home, ".codex", "auth.json");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const claims = (payload: object) => `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
      const profile = JSON.stringify({ tokens: {
        access_token: claims({ exp: 42 }),
        id_token: claims({ email: "work@example.com" }),
        refresh_token: "fake-refresh-token",
        account_id: "fake-account-id",
      } });
      fs.writeFileSync(file, profile);
      return { file, profile };
    },
    spawn: (options?: Parameters<typeof command>[0]) => Bun.spawn(command(options)),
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
    run(options?: Parameters<typeof command>[0]) {
      const result = Bun.spawnSync({ ...command(options), timeout: 25_000 });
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

const rollingUsage = (percent: number) => ({ usage: { rolling: { percent } } });

test("reuses fresh quota in a private snapshot and honors explicit refresh", () => {
  const env = fixture();
  env.writeKey();
  expect(goPool(env.run({ body: rollingUsage(31) }).stdout).left).toBe(69);
  expect(goPool(env.run({ body: rollingUsage(55) }).stdout).left).toBe(69);
  expect(env.requests()).toHaveLength(1);
  expect(fs.statSync(env.snapshotFile).mode & 0o777).toBe(0o600);
  expect(fs.readFileSync(env.snapshotFile, "utf8")).not.toContain(key);
  expect(goPool(env.run({ body: rollingUsage(55), args: ["--refresh"] }).stdout).left).toBe(45);
  expect(env.requests()).toHaveLength(2);
});

test.each([
  ["HTTP 401", 401],
  ["invalid usage response", "invalid-json"],
  ["no usage returned", 200],
] as const)("reuses a fresh remote failure and refetches it at max age (%s)", (note, status) => {
  const env = fixture();
  env.writeKey();
  const now = Date.parse("2026-02-15T00:00:00Z");
  const live = goPool(env.run({ status, now }).stdout);
  const cached = goPool(env.run({ status, now: now + 29_999, args: ["--max-age", "30"] }).stdout);
  expect(env.requests()).toHaveLength(1);
  expect(live).toMatchObject({ status: "unknown", rows: [unavailable(note)] });
  expect(cached).toEqual(live);
  expect(cached.rows[0].retryAt).toBeUndefined();

  const recovered = env.run({ body: rollingUsage(50), now: now + 30_000, args: ["--max-age", "30"] });
  expect(goPool(recovered.stdout).left).toBe(50);
  expect(env.requests()).toHaveLength(2);
});

test.each([
  [["personal", "work"], "run ai-account login codex work"],
  [[], "run codex login"],
] as const)("suggests the Codex sign-in that keeps saved logins (profiles %p)", (profiles, hint) => {
  const env = fixture();
  const { profile } = env.writeExpiredCodex();
  if (profiles.length) {
    const dir = path.join(env.root, "home/.local/share/ai-accounts/codex");
    fs.mkdirSync(dir, { recursive: true });
    for (const name of profiles) fs.writeFileSync(path.join(dir, `${name}.json`), name === "work" ? profile : "{}");
    fs.writeFileSync(path.join(dir, ".active"), "work\n");
  }
  const { stdout } = env.run({ status: 401, json: false });
  expect(stdout).toContain(hint);
  expect(stdout.includes("run codex login")).toBe(profiles.length === 0);
});

test("retries an unexpected local exception instead of caching it", () => {
  const env = fixture();
  env.writeKey();
  const now = Date.parse("2026-02-15T00:00:00Z");
  const options = { status: "local-error" as const, body: { localError: true }, now };
  const live = goPool(env.run(options).stdout);
  const retry = goPool(env.run(options).stdout);
  expect(live.rows).toMatchObject([unavailable("invalid usage response")]);
  expect(retry).toEqual(live);
  expect(env.requests()).toHaveLength(2);

  const snapshot = JSON.parse(fs.readFileSync(env.snapshotFile, "utf8"));
  expect(snapshot[JSON.stringify([pool.agent, pool.account])].failedAt).toBeUndefined();
  const recovered = env.run({ body: rollingUsage(50), now: now + 1 });
  expect(goPool(recovered.stdout).left).toBe(50);
  expect(env.requests()).toHaveLength(3);
});

test("caches null provider JSON as an invalid usage response", () => {
  const env = fixture();
  env.writeClaudeAccounts();
  const now = Date.parse("2026-02-15T00:00:00Z");
  const live = JSON.parse(env.run({ now, body: null }).stdout);
  const cached = JSON.parse(env.run({ now: now + 1, body: null }).stdout);

  for (const account of ["personal", "work"]) {
    const select = (pools: any[]) => pools.find((pool) => pool.agent === "Claude" && pool.account === account);
    expect(select(live).rows).toMatchObject([{ note: "invalid usage response", lastError: "invalid usage response", used: null }]);
    expect(select(cached)).toEqual(select(live));
  }
  expect(env.requests()).toHaveLength(2);
  expect(JSON.parse(fs.readFileSync(env.snapshotFile, "utf8"))).toMatchObject({
    [JSON.stringify(["Claude", "personal"])]: { failedAt: now },
    [JSON.stringify(["Claude", "work"])]: { failedAt: now },
  });
});

test.each([
  ["Codex", "default", "writeExpiredCodex", {
    rate_limit: { primary_window: { used_percent: 30, limit_window_seconds: { toString: null } } },
  }],
  ["Claude", "personal", "writeClaudeToken", {
    five_hour: { utilization: 30, resets_at: [] },
  }],
  ["CommandCode", "test", "writeCommandCodeAccount", {
    windowLimits: { fiveHour: { used: 3, cap: "10" } },
  }],
  ["OpenCode Go", "default", "writeKey", {
    usage: { rolling: { percent: 30, status: {} } },
  }],
] as const)("caches a malformed nested field in the %s usage response", (agent, account, setUp, body) => {
  const env = fixture();
  if (setUp === "writeClaudeToken") env.writeClaudeToken("fake-claude-token");
  else env[setUp]();
  const now = Date.parse("2026-02-15T00:00:00Z");
  const select = (stdout: string) => JSON.parse(stdout).find((entry: any) => entry.agent === agent && entry.account === account);
  const live = select(env.run({ now, body }).stdout);
  const cached = select(env.run({ now: now + 1 }).stdout);
  expect(env.requests()).toHaveLength(1);
  expect(live.rows).toMatchObject([{ note: "invalid usage response", lastError: "invalid usage response", used: null }]);
  expect(cached).toEqual(live);
});

test("refresh bypasses a fresh remote failure recorded in the same millisecond", () => {
  const env = fixture();
  env.writeKey();
  const now = Date.parse("2026-02-15T00:00:00Z");
  env.run({ status: 401, now });
  const refreshed = env.run({ body: rollingUsage(50), now, args: ["--refresh"] });
  expect(goPool(refreshed.stdout).left).toBe(50);
  expect(env.requests()).toHaveLength(2);
});

test("refreshes only older account entries at the requested max age", () => {
  const env = fixture();
  env.writeKey();
  env.writeAgy(`printf '%s\\n' '{"status":"SUCCESS","command":{"data":{"groups":[{"buckets":[{"window":"weekly","remaining_fraction":0.5}]}]}}}'`);
  env.run({ body: rollingUsage(31) });
  const snapshot = JSON.parse(fs.readFileSync(env.snapshotFile, "utf8"));
  const go = Object.values(snapshot).find((entry: any) => entry.rows[0]?.agent === pool.agent) as { fetchedAt: number };
  go.fetchedAt -= 45_000;
  fs.writeFileSync(env.snapshotFile, JSON.stringify(snapshot));
  env.writeAgy("exit 4");

  const { stdout } = env.run({ body: rollingUsage(55), args: ["--max-age", "30"] });
  expect(goPool(stdout).left).toBe(45);
  expect(agyUsage(stdout).left).toBe(50);
  expect(env.requests()).toHaveLength(2);
});

test.each([
  ["a non-array with an active backoff", { rows: { length: 1 }, lastError: "HTTP 429", retryAt: 1_771_113_900_000 }],
  ["a null row", { rows: [null] }],
  ["an invalid retry timestamp", { lastError: "HTTP 429", retryAt: "1771113900000" }],
] as const)("refetches a corrupt snapshot entry with %s", (_name, invalid) => {
  const env = fixture();
  env.writeKey();
  env.writeClaudeAccounts();
  const now = Date.parse("2026-02-15T00:00:00Z");
  env.run({ now, body: { ...rollingUsage(25), five_hour: { utilization: 30 } } });
  const goKey = JSON.stringify([pool.agent, pool.account]);
  env.editSnapshot((snapshot) => Object.assign(snapshot[goKey], invalid));

  const { stdout } = env.run({ now: now + 1, body: rollingUsage(50) });
  expect(goPool(stdout).left).toBe(50);
  expect(env.requests().slice(3).map((request) => request.url)).toEqual([endpoint]);
  const saved = JSON.parse(fs.readFileSync(env.snapshotFile, "utf8"));
  expect(saved[goKey].fetchedAt).toBe(now + 1);
  expect(saved[goKey].rows[0].used).toBe(50);
});

test.each([200, 401])("concurrent callers share one refresh (HTTP %i)", async (status) => {
  const env = fixture();
  env.writeKey();
  const callers = [1, 2].map(() => env.spawn({ status, body: rollingUsage(31), delay: 300 }));
  for (const caller of callers) {
    const stdout = await new Response(caller.stdout).text();
    expect(await caller.exited, await new Response(caller.stderr).text()).toBe(0);
    if (status === 200) expect(goPool(stdout).left).toBe(69);
    else expect(goPool(stdout).rows).toMatchObject([unavailable("HTTP 401")]);
  }
  expect(env.requests()).toHaveLength(1);
});

test.each(["seconds", "HTTP date"])("preserves last good quota and respects Retry-After %s", (format) => {
  const env = fixture();
  env.writeKey();
  env.run({ body: rollingUsage(31) });
  const now = Date.now();
  const retryAfter = format === "seconds" ? "480" : new Date(now + 480_000).toUTCString();
  const { stdout } = env.run({ status: 429, retryAfter, args: ["--refresh"] });
  const quota = goPool(stdout);
  expect(quota.left).toBe(69);
  expect(quota.rows[0].stale).toBe(true);
  expect(quota.rows[0].fetchedAt).toBeLessThanOrEqual(now);
  expect(quota.rows[0].retryAt).toBeGreaterThan(now + 478_000);
  expect(quota.rows[0].retryAt).toBeLessThan(now + 482_000);
  expect(env.run({ status: 429, json: false }).stdout).toContain("rate limited, retry in 8 min");
  expect(env.requests()).toHaveLength(2);
});

test.each(["zero seconds", "past HTTP date"])("uses the backoff floor for Retry-After with %s", (format) => {
  const env = fixture();
  env.writeKey();
  const now = Date.parse("2026-02-15T00:00:00Z");
  const retryAfter = format === "zero seconds" ? "0" : new Date(now - 60_000).toUTCString();
  const { stdout } = env.run({ status: 429, retryAfter, now });
  expect(goPool(stdout).rows[0].retryAt).toBe(now + 5 * 60_000);
  env.run({ status: 429, retryAfter, now: now + 1 });
  env.run({ status: 429, retryAfter, now: now + 1, args: ["--refresh"] });
  expect(env.requests()).toHaveLength(2);
});

test("backs off failed fetches at 5, 10, 20, 40 and 60 minutes until recovery", () => {
  const env = fixture();
  env.writeKey();
  env.run({ body: rollingUsage(31) });
  const goKey = JSON.stringify([pool.agent, pool.account]);
  const expireBackoff = () => env.editSnapshot((snapshot) => { snapshot[goKey].retryAt = Date.now() - 1; });
  for (const minutes of [5, 10, 20, 40, 60, 60]) {
    const now = Date.now();
    const { stdout } = env.run({ status: "throw", args: ["--refresh"] });
    const { rows } = goPool(stdout);
    expect(rows[0]).toMatchObject({ used: 0.31, stale: true, lastError: "usage request failed" });
    expect(rows[0].retryAt - now).toBeGreaterThanOrEqual(minutes * 60_000);
    expect(rows[0].retryAt - now).toBeLessThan(minutes * 60_000 + 2_000);
    expireBackoff();
  }
  expect(env.run({ status: "throw", json: false, args: ["--refresh"] }).stdout).toContain("cached 0 min ago");
  expireBackoff();
  const { stdout } = env.run({ body: rollingUsage(55), args: ["--refresh"] });
  expect(goPool(stdout).rows[0].stale).toBeUndefined();
  const next = goPool(env.run({ status: "throw", args: ["--refresh"] }).stdout).rows[0];
  expect(next.retryAt - Date.now()).toBeLessThanOrEqual(5 * 60_000);
  expect(fs.readFileSync(env.snapshotFile, "utf8")).not.toContain(key);
});

test("explicit refresh bypasses transient HTTP backoff", () => {
  const env = fixture();
  env.writeKey();
  const now = Date.parse("2026-02-15T00:00:00Z");
  env.run({ now, status: 429, retryAfter: "480" });

  const cached = goPool(env.run({ now: now + 1, body: rollingUsage(50) }).stdout);
  expect(cached.rows[0].lastError).toBe("HTTP 429");
  expect(env.requests()).toHaveLength(1);

  const refreshed = goPool(env.run({ now: now + 1, body: rollingUsage(50), args: ["--refresh"] }).stdout);
  expect(refreshed.left).toBe(50);
  expect(env.requests()).toHaveLength(2);
});

test.each([
  [503, "", 3600],
  [503, "7200", 7201],
  [401, "", 3600],
] as const)("keeps the later backoff deadline when refresh returns HTTP %i (Retry-After %s)", (status, retryAfter, seconds) => {
  const env = fixture();
  env.writeKey();
  const now = Date.parse("2026-02-15T00:00:00Z");
  const retryAt = now + seconds * 1000;
  env.run({ now, status: 429, retryAfter: "3600" });
  const refreshed = goPool(env.run({ now: now + 1000, status, retryAfter, args: ["--refresh"] }).stdout);
  expect(refreshed.rows[0]).toMatchObject({ lastError: `HTTP ${status}`, retryAt });

  const cached = goPool(env.run({ now: retryAt - 1, body: rollingUsage(50) }).stdout);
  expect(cached).toEqual(refreshed);
  expect(env.requests()).toHaveLength(2);

  const recovered = goPool(env.run({ now: retryAt, body: rollingUsage(50) }).stdout);
  expect(recovered.left).toBe(50);
  expect(env.requests()).toHaveLength(3);
});

test("a local refresh error leaves the previous remote backoff in place", () => {
  const env = fixture();
  env.writeKey();
  const now = Date.parse("2026-02-15T00:00:00Z");
  const limited = goPool(env.run({ now, status: 429, retryAfter: "3600" }).stdout);
  const local = goPool(env.run({
    now: now + 1000, status: "local-error", body: { localError: true }, args: ["--refresh"],
  }).stdout);
  expect(local.rows[0].lastError).toBe("invalid usage response");
  expect(local.rows[0].retryAt).toBeUndefined();
  expect(goPool(env.run({ now: now + 2000, body: rollingUsage(50) }).stdout)).toEqual(limited);
  expect(env.requests()).toHaveLength(2);
});

test("rejects malformed request headers as local errors without backoff", () => {
  const env = fixture();
  env.writeClaudeToken("bad\ntoken");
  const now = Date.parse("2026-02-15T00:00:00Z");
  const failed = JSON.parse(env.run({ now }).stdout)
    .find((pool: any) => pool.agent === "Claude" && pool.account === "personal");
  expect(failed.rows[0].note).toBe("invalid usage response");
  expect(failed.rows[0].retryAt).toBeUndefined();
  const key = JSON.stringify(["Claude", "personal"]);
  expect(JSON.parse(fs.readFileSync(env.snapshotFile, "utf8"))[key]).toMatchObject({
    lastError: "invalid usage response",
    retryAt: null,
  });
  expect(JSON.parse(fs.readFileSync(env.snapshotFile, "utf8"))[key].failedAt).toBeUndefined();

  env.writeClaudeToken("fixed-test-token");
  const recovered = JSON.parse(env.run({
    now: now + 1,
    body: { five_hour: { utilization: 50 } },
    args: ["--refresh"],
  }).stdout).find((pool: any) => pool.agent === "Claude" && pool.account === "personal");
  expect(recovered.left).toBe(50);
  expect(env.requests()).toHaveLength(1);
});

test.each([undefined, 0o640])("recovers from a local key error immediately (mode %s)", (mode) => {
  const env = fixture();
  if (mode !== undefined) env.writeKey(mode);
  const now = Date.parse("2026-02-15T00:00:00Z");
  const failed = goPool(env.run({ now }).stdout);
  expect(failed.rows[0].note).toBe(mode === undefined ? "not logged in" : "key file must have mode 600 or stricter");
  expect(failed.rows[0].retryAt).toBeUndefined();
  const goKey = JSON.stringify([pool.agent, pool.account]);
  env.editSnapshot((snapshot) => { snapshot[goKey].retryAt = now + hour; });
  env.writeKey();
  const recovered = env.run({ body: rollingUsage(25), now: now + 1 });
  expect(goPool(recovered.stdout).left).toBe(75);
  expect(env.requests()).toHaveLength(1);
});

test.each([400, 401, 403, 500, 503])("backs off only transient HTTP failures (HTTP %i)", (status) => {
  const env = fixture();
  env.writeKey();
  const now = Date.parse("2026-02-15T00:00:00Z");
  env.run({ now, body: rollingUsage(25) });
  const { stdout } = env.run({ now: now + 1, status, args: ["--refresh"], retryAfter: "480" });
  const retryAt = status >= 500 ? now + 1 + 480_000 : undefined;
  expect(goPool(stdout).rows[0]).toMatchObject({ stale: true, fetchedAt: now, lastError: `HTTP ${status}` });
  expect(goPool(stdout).rows[0].retryAt).toBe(retryAt);
  const cached = env.run({ now: now + 2, body: rollingUsage(50) });
  expect(goPool(cached.stdout)).toEqual(goPool(stdout));
  expect(env.requests()).toHaveLength(2);
});

test.each([200, 401, 403, 429, 500])("renders cached Claude errors and adds an auth refresh hint (HTTP %i)", (status) => {
  const env = fixture();
  env.writeClaudeAccounts();
  const now = Date.parse("2026-02-15T00:00:00Z");
  const { stdout } = env.run({ status, now, json: false });
  const cached = env.run({ status, now: now + 1, json: false });
  expect(stdout.includes("run claude /login")).toBe(status === 401 || status === 403);
  expect(stdout.includes("rate limited")).toBe(status === 429);
  const expectedCached = status === 401 || status === 403
    ? stdout.replaceAll("run claude /login", "run claude /login; ai-usage --refresh rechecks now")
    : stdout;
  expect(cached.stdout).toBe(expectedCached);
  expect(env.requests()).toHaveLength(2);
  const lastError = status === 200 ? "no limits returned" : `HTTP ${status}`;
  expect(JSON.parse(fs.readFileSync(env.snapshotFile, "utf8"))).toMatchObject({
    [JSON.stringify(["Claude", "personal"])]: { lastError },
    [JSON.stringify(["Claude", "work"])]: { lastError },
  });
});

test("keeps the cached auth refresh hint after a quota window expires", () => {
  const env = fixture();
  env.writeClaudeAccounts();
  const now = Date.parse("2026-02-15T00:00:00Z");
  const body = { five_hour: { utilization: 25, resets_at: new Date(now + 1_000).toISOString() } };
  env.run({ now, body, json: false });
  const { stdout } = env.run({ now: now + 2_000, status: 401, json: false, args: ["--refresh"] });
  const cached = env.run({ now: now + 2_001, status: 401, json: false });

  expect(stdout).toContain("run claude /login");
  expect(stdout).not.toContain("ai-usage --refresh rechecks now");
  const expected = stdout.replaceAll("run claude /login", "run claude /login; ai-usage --refresh rechecks now");
  expect(cached.stdout).toBe(expected);
  expect(env.requests()).toHaveLength(4);
});

test("reports each Claude Max tier alongside cached quota", () => {
  const env = fixture();
  env.writeClaudeAccounts({ work: "default_claude_max_20x", personal: "default_claude_max_5x" });
  env.run({ body: { five_hour: { utilization: 25 } } });
  const { stdout } = env.run({ status: 429, args: ["--refresh"] });
  const pools = JSON.parse(stdout);
  for (const [account, plan] of [["work", "max_20x"], ["personal", "max_5x"]]) {
    const quota = pools.find((entry: any) => entry.agent === "Claude" && entry.account === account);
    expect(quota.plan).toBe(plan);
    expect(quota.rows[0]).toMatchObject({ stale: true, lastError: "HTTP 429" });
  }
  expect(fs.readFileSync(env.snapshotFile, "utf8")).not.toContain("default_claude_max");
});

test("queries quota for the native Codex login without renewing or writing credentials", () => {
  const env = fixture();
  const { file, profile } = env.writeExpiredCodex();
  const { stdout } = env.run({ body: { rate_limit: { primary_window: { used_percent: 30, limit_window_seconds: 18000 } } } });
  expect(env.requests().map((request) => request.url)).toEqual([
    "https://chatgpt.com/backend-api/wham/usage",
    "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
  ]);
  expect(JSON.parse(stdout).find((entry: any) => entry.agent === "Codex")).toMatchObject({
    active: true, email: "work@example.com", rows: [{ id: "primary", used: 0.3 }],
  });
  expect(fs.readFileSync(file, "utf8")).toBe(profile);
  const snapshot = fs.readFileSync(env.snapshotFile, "utf8");
  expect(snapshot).not.toContain("fake-refresh-token");
  expect(snapshot).not.toContain("work@example.com");
});

test("reports and caches unused Codex resets with the earliest expiry", () => {
  const env = fixture();
  env.writeExpiredCodex();
  const body = {
    rate_limit: { primary_window: { used_percent: 30, limit_window_seconds: 18000 } },
    available_count: 2,
    credits: [
      { status: "available", expires_at: "2027-01-20T00:00:00Z" },
      { status: "available", expires_at: "2027-01-10T00:00:00Z" },
      { status: "redeemed", expires_at: "2027-01-01T00:00:00Z" },
    ],
  };
  const freeResets = { available: 2, nextExpiresAt: Date.parse("2027-01-10T00:00:00Z") };
  const codex = (stdout: string) => JSON.parse(stdout).find((entry: any) => entry.agent === "Codex");
  expect(codex(env.run({ body }).stdout).rows[0].freeResets).toEqual(freeResets);
  const requests = env.requests().length;
  expect(codex(env.run({ body }).stdout).rows[0].freeResets).toEqual(freeResets);
  expect(env.requests()).toHaveLength(requests);
});

test("keeps Codex quota when the reset request fails", () => {
  const env = fixture();
  env.writeExpiredCodex();
  const { stdout } = env.run({ resetsStatus: 500, body: { rate_limit: { primary_window: { used_percent: 30 } } } });
  const [row] = JSON.parse(stdout).find((entry: any) => entry.agent === "Codex").rows;
  expect(row.used).toBe(0.3);
  expect(row).not.toHaveProperty("freeResets");
  expect(row).not.toHaveProperty("lastError");
});

const claudeUsage = { five_hour: { utilization: 25 }, seven_day: { utilization: 60 } };
const claudeLogin = (token: string, expiresAt: number, extra: Record<string, unknown> = {}) => ({
  accessToken: token, refreshToken: `${token}-refresh`, expiresAt, accountUuid: "account-1", subscriptionType: "pro", ...extra,
});
const claudeQuota = (stdout: string, account: string) =>
  JSON.parse(stdout).find((entry: any) => entry.agent === "Claude" && entry.account === account);
const claudeRequests = (env: ReturnType<typeof fixture>) =>
  env.requests().filter((request) => /anthropic|claude\.com/.test(request.url));

test("renews an expired saved Claude profile and keeps the new tokens", () => {
  const env = fixture();
  const now = Date.now();
  const file = env.writeClaudeLogin("personal", claudeLogin("old", now - 1000, { scopes: ["user:inference"] }));
  env.writeClaudeLogin("work", claudeLogin("live", now + 3_600_000), { active: true });
  const { stdout } = env.run({
    body: claudeUsage, tokenStatus: 200,
    tokenBody: { access_token: "new", refresh_token: "new-refresh", expires_in: 28800 },
  });
  expect(claudeQuota(stdout, "personal").rows[0]).toMatchObject({ limit: "5h", used: 0.25 });
  const renewal = claudeRequests(env).find((request) => request.url.endsWith("/v1/oauth/token"));
  expect(renewal).toMatchObject({ method: "POST" });
  expect(JSON.parse(renewal.body)).toMatchObject({ grant_type: "refresh_token", refresh_token: "old-refresh" });
  expect(claudeRequests(env).filter((request) => request.url.includes("/usage")).map((request) => request.bearer).sort())
    .toEqual(["live", "new"]);
  const saved = JSON.parse(fs.readFileSync(file, "utf8")).claudeAiOauth;
  expect(saved).toMatchObject({ accessToken: "new", refreshToken: "new-refresh", scopes: ["user:inference"], accountUuid: "account-1" });
  expect(saved.expiresAt).toBeGreaterThan(now + 28_000_000);
  expect((fs.statSync(file).mode & 0o777).toString(8)).toBe("600");
  expect(fs.readFileSync(env.snapshotFile, "utf8")).not.toContain("new-refresh");
});

test("prefers a newer ai-launch login over the saved Claude profile", () => {
  const env = fixture();
  const now = Date.now();
  const file = env.writeClaudeLogin("work", claudeLogin("saved", now - 1000));
  env.writeClaudeLogin("work", claudeLogin("launched", now + 3_600_000), { launch: true });
  env.writeClaudeLogin("personal", claudeLogin("other", now + 3_600_000, { accountUuid: "account-2" }));
  env.writeClaudeLogin("personal", claudeLogin("foreign", now + 7_200_000), { launch: true });
  const { stdout } = env.run({ body: claudeUsage });
  expect(claudeQuota(stdout, "work").rows[0].used).toBe(0.25);
  expect(claudeRequests(env).map((request) => request.bearer).sort()).toEqual(["launched", "other"]);
  expect(JSON.parse(fs.readFileSync(file, "utf8")).claudeAiOauth.accessToken).toBe("saved");
});

test("reports a refused Claude renewal as an expired login without retrying it", () => {
  const env = fixture();
  env.writeClaudeLogin("personal", claudeLogin("old", Date.now() - 1000));
  for (const json of [true, false]) {
    const { stdout } = env.run({ body: claudeUsage, tokenStatus: 400, json });
    if (json) expect(claudeQuota(stdout, "personal").rows[0]).toMatchObject({ lastError: "login expired" });
    else expect(stdout).toContain("run ai-account login claude personal");
  }
  expect(claudeRequests(env).map((request) => request.url)).toEqual(["https://platform.claude.com/v1/oauth/token"]);
});

test("does not renew an expired live Claude login", () => {
  const env = fixture();
  env.writeClaudeLogin("work", claudeLogin("live", Date.now() - 1000), { active: true });
  const { stdout } = env.run({ body: claudeUsage, tokenStatus: 200 });
  expect(claudeQuota(stdout, "work").rows[0]).toMatchObject({ lastError: "login expired" });
  expect(claudeRequests(env)).toEqual([]);
});

test("checks a cached Claude failure again once the login changes", () => {
  const env = fixture();
  const now = Date.now();
  env.writeClaudeLogin("personal", claudeLogin("first", now + 3_600_000));
  env.run({ status: 429, retryAfter: "3600" });
  env.run({ status: 429 });
  expect(claudeRequests(env)).toHaveLength(1);
  env.writeClaudeLogin("personal", claudeLogin("second", now + 3_600_000));
  const { stdout } = env.run({ body: claudeUsage });
  expect(claudeQuota(stdout, "personal").rows[0]).not.toHaveProperty("lastError");
  expect(claudeRequests(env).map((request) => request.bearer)).toEqual(["first", "second"]);
});

test("reports unused Claude resets only on the default pool", () => {
  const env = fixture();
  env.writeClaudeToken("test-claude-token");
  const { stdout } = env.run({ body: {
    five_hour: { utilization: 25 }, seven_day_opus: { utilization: 10 },
    cedar_ember: { eligible: true, grants: [
      { resets_left: 2, ends_at: "2027-01-20T00:00:00Z" },
      { resets_left: 0, ends_at: "2027-01-01T00:00:00Z" },
    ] },
    juniper_tide: { available: true },
  } });
  const pools = JSON.parse(stdout).filter((entry: any) => entry.agent === "Claude");
  const rows = (pool: string) => pools.find((entry: any) => entry.pool === pool).rows;
  expect(rows("default")[0].freeResets).toEqual({ available: 3, nextExpiresAt: Date.parse("2027-01-20T00:00:00Z") });
  expect(rows("Opus")[0]).not.toHaveProperty("freeResets");
  const request = env.requests().find(({ url }) => url.includes("api.anthropic.com"));
  expect(request.url).toContain("at_wall=1");
  expect(request.userAgent).toMatch(/^claude-cli\/\d+\.\d+\.\d+ /);
});

const hour = 3600_000;
const day = 24 * hour;
const paceNow = Date.parse("2026-02-15T00:00:00Z");

test.each([
  [100, 0.25, 10, "empty", 0],
  [81, 2, 10, "hot", 0],
  [80, 2, 10, "ahead", 0],
  [85, 0.5, 51, "ahead", 0],
  [98, 0.5, 50, "on-pace", 0],
  [40, 2, 60, "ahead", 1],
] as const)("reports %s%% 5h usage with %s hours to reset and %s%% weekly as %s", (used, resetIn, weekly, pace, binding) => {
  const env = fixture();
  env.writeKey();
  const { stdout } = env.run({ now: paceNow, body: { usage: {
    rolling: { percent: used, resetsAt: new Date(paceNow + resetIn * hour).toISOString() },
    weekly: { percent: weekly, resetsAt: new Date(paceNow + 3.5 * day).toISOString() },
    monthly: { percent: 30, resetsAt: "2026-03-01T00:00:00Z" },
  } } });
  const quota = goPool(stdout);
  expect(quota).toMatchObject({ binding, pace });
  expect(quota.rows[0]).toMatchObject({
    windowMs: 5 * hour, used: used / 100, elapsed: 1 - resetIn / 5,
    ahead: used / 100 > 1 - resetIn / 5, resetsInMs: resetIn * hour, resetSoon: resetIn <= 0.5,
  });
  expect(quota.rows[1]).toMatchObject({ windowMs: 7 * day, elapsed: 0.5, used: weekly / 100, ahead: weekly > 50 });
  expect(quota.rows[2]).toMatchObject({ windowMs: 28 * day, elapsed: 0.5, resetsInMs: 14 * day, used: 0.3 });
});

test("recomputes pace on cache hits and keeps missing resets unknown", () => {
  const env = fixture();
  env.writeKey();
  const original = goPool(env.run({ now: paceNow, body: rollingUsage(40) }).stdout);
  expect(original).toMatchObject({ pace: "unknown", binding: 0 });
  expect(original.rows[0]).toMatchObject({ used: 0.4, windowMs: 5 * hour, elapsed: null, resetsInMs: null, resetSoon: false, ahead: false });

  const body = { usage: { rolling: { percent: 80, resetsAt: new Date(paceNow + hour).toISOString() } } };
  const refreshed = env.run({ now: paceNow + 1, body, args: ["--refresh"] });
  expect(goPool(refreshed.stdout).pace).toBe("on-pace");
  const cached = env.run({ now: paceNow + 60_000 });
  expect(goPool(cached.stdout).rows[0].resetsInMs).toBe(hour - 60_000);
  expect(env.requests()).toHaveLength(2);
});

test.each([
  [100, undefined, null, null, "unknown"],
  [100, 55, 45, 1, "unknown"],
  [95, 97, 3, 1, "on-pace"],
] as const)("ignores stale %s%% quota after its reset with weekly usage %s", (used, weekly, left, binding, pace) => {
  const env = fixture();
  env.writeKey();
  const resetAt = paceNow + 5 * 60_000;
  env.run({ now: paceNow, body: { usage: {
    rolling: { percent: used, resetsAt: new Date(resetAt).toISOString() },
    ...(weekly === undefined ? {} : { weekly: { percent: weekly, resetsAt: new Date(paceNow + hour).toISOString() } }),
  } } });
  const now = resetAt + 10 * 60_000;
  const { stdout } = env.run({ now, status: 429 });
  const quota = goPool(stdout);
  expect(quota).toMatchObject({ left, binding, pace, status: left === null ? "unknown" : "usable" });
  expect(quota.rows[0]).toMatchObject({
    used: null, resetAt: null, windowMs: 5 * hour, ahead: false, stale: true, fetchedAt: paceNow,
  });
  expect(env.run({ now, json: false }).stdout).not.toContain("no known reset");
  expect(env.requests()).toHaveLength(2);
});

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
  expect(goPool(stdout)).toMatchObject({
    ...pool,
    left: 58,
    usageIncomplete: false,
    nextResetAt: (rolling ? rollingReset : weeklyReset).getTime(),
    status: "usable",
    rows: [
      { ...pool, limit: "5h", used: rolling / 100, resetAt: rolling ? rollingReset.getTime() : null },
      { ...pool, limit: "7d", used: 0.27, resetAt: weeklyReset.getTime() },
      { ...pool, limit: "monthly", used: 0.42, resetAt: monthlyReset.getTime() },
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
      { limit: "5h", used: 1, resetAt: rollingReset.getTime() },
      { limit: "7d", used: 0.87, resetAt: weeklyReset.getTime() },
      { limit: "monthly", used: 0.42, resetAt: monthlyReset.getTime() },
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
  const reset = new Date(Math.floor(Date.now() / 1000) * 1000 + 7 * 86400_000);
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
  expect(rows).toMatchObject([
    { ...agyPool, limit: "weekly", used: expect.closeTo(0.41), resetAt: reset.getTime() },
    { ...agyPool, limit: "1h", used: 0, resetAt: null },
    { ...agyPool, limit: "daily", used: 1, resetAt: reset.getTime() },
  ]);
});

test("keeps waiting for Antigravity while another quota source can finish", () => {
  const env = fixture();
  env.writeKey();
  const groups = [{ buckets: [{ window: "weekly", remaining_fraction: 0.5 }] }];
  const response = JSON.stringify({ status: "SUCCESS", command: { data: { groups } } });
  env.writeAgy(`/bin/sleep 11\n[ -s fetch.jsonl ] || exit 4\nprintf '%s\\n' '${response}'`);

  const { stdout } = env.run();
  expect(agyUsage(stdout).rows).toMatchObject([{ ...agyPool, limit: "weekly", used: 0.5, resetAt: null }]);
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

function childState(pid: number) {
  return Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim();
}

function killChild(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try { process.kill(pid, "SIGKILL"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

const lingeringAgyChild = '/bin/sleep 45 >/dev/null &\nprintf "%s\\n" "$!" > agy-child.pid';

test("kills the Antigravity process group after a successful usage response", () => {
  const env = fixture();
  const pidFile = path.join(env.root, "agy-child.pid");
  env.writeAgy(`${lingeringAgyChild}\nprintf '%s\\n' '{"status":"SUCCESS","command":{"data":{"groups":[{"buckets":[{"window":"weekly","remaining_fraction":0.5}]}]}}}'`);

  const { stdout } = env.run();
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  try {
    expect(agyUsage(stdout).left).toBe(50);
    expect(childState(pid)).toMatch(/^(?:$|Z)/);
  } finally {
    killChild(pid);
  }
});

test.each([["SIGINT", 130], ["SIGTERM", 143]] as const)("kills the Antigravity process group on %s", async (signal, code) => {
  const env = fixture();
  const pidFile = path.join(env.root, "agy-child.pid");
  env.writeAgy(`${lingeringAgyChild}\nwait`);
  const caller = env.spawn();
  try {
    const stopWaitingAt = Date.now() + 2000;
    while (!fs.existsSync(pidFile) && Date.now() < stopWaitingAt) await Bun.sleep(10);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    process.kill(caller.pid, signal);
    const exit = await caller.exited;
    expect(exit).toBe(code);
    expect(caller.signalCode).toBeNull();
    expect(childState(pid)).toMatch(/^(?:$|Z)/);
  } finally {
    if (caller.exitCode === null && caller.signalCode === null) caller.kill("SIGKILL");
    if (fs.existsSync(pidFile)) killChild(Number(fs.readFileSync(pidFile, "utf8")));
  }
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
