import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const bin = path.resolve(import.meta.dir, "../scripts/.local/bin");
const roots: string[] = [];

// Replaces the network: logs every request and never hands out refreshed tokens.
const fetchStub = `
import fs from "node:fs";
globalThis.fetch = (async (input: any, init: any) => {
  const url = String(input);
  const authorization = init?.headers?.Authorization ?? "";
  fs.appendFileSync(process.env.FETCH_LOG!, JSON.stringify({ url, authorization }) + "\\n");
  if (url.includes("/oauth/token")) return new Response("{}", { status: 500 });
  return Response.json({ rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18000 } } });
}) as typeof fetch;
`;

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function token(accountId: string) {
  const claims = { exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: accountId } };
  return `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-credentials-test-"));
  roots.push(root);
  const home = path.join(root, "home");
  const stubs = path.join(root, "bin");
  fs.mkdirSync(home);
  fs.mkdirSync(stubs);
  fs.writeFileSync(path.join(stubs, "amp"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  fs.writeFileSync(path.join(root, "fetch-stub.ts"), fetchStub);
  const fetchLog = path.join(root, "fetch.jsonl");
  fs.writeFileSync(fetchLog, "");

  const write = (file: string, value: unknown) => {
    fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    fs.writeFileSync(path.join(home, file), JSON.stringify(value));
  };
  const run = (script: string, ...args: string[]) => {
    const result = Bun.spawnSync(
      [process.execPath, "--preload", path.join(root, "fetch-stub.ts"), path.join(bin, script), ...args],
      { cwd: root, env: { HOME: home, PATH: stubs, FETCH_LOG: fetchLog, NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe" },
    );
    return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };
  const requests = () => fs.readFileSync(fetchLog, "utf8").trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { url: string; authorization: string });
  return { write, run, requests };
}

const codexRows = (stdout: string) =>
  (JSON.parse(stdout) as { agent: string; account: string }[]).filter(({ agent }) => agent === "Codex").map(({ account }) => account);

describe("Codex credential sources", () => {
  test("every tool uses the native Codex login", () => {
    const env = fixture();
    const native = token("native");
    env.write(".codex/auth.json", { tokens: { access_token: native, refresh_token: "native-refresh", account_id: "native" } });

    const usage = env.run("ai-usage", "--json");
    expect(usage.exitCode, usage.stderr).toBe(0);
    expect(codexRows(usage.stdout)).toEqual(["default"]);

    const resets = env.run("codex-resets");
    expect(resets.exitCode, resets.stderr).toBe(0);

    const status = env.run("codex-status", "--json");
    expect(status.exitCode, status.stderr).toBe(0);

    // ai-usage asks for both the quota and the limit resets.
    expect(env.requests().map(({ authorization }) => authorization)).toEqual(Array(4).fill(`Bearer ${native}`));
  });

  test("lists saved native profiles", () => {
    const env = fixture();
    env.write(".local/share/ai-accounts/codex/work.json", { tokens: { access_token: token("work"), refresh_token: "r", account_id: "work" } });

    const usage = env.run("ai-usage", "--json");
    expect(usage.exitCode, usage.stderr).toBe(0);
    expect(codexRows(usage.stdout)).toEqual(["work"]);

    const resets = env.run("codex-resets");
    expect(resets.exitCode, resets.stderr).toBe(0);
    expect(resets.stdout).toContain("work");
  });

  test("without a Codex login every tool reports logged out", () => {
    const env = fixture();

    const usage = env.run("ai-usage", "--json");
    expect(usage.exitCode, usage.stderr).toBe(0);
    expect(codexRows(usage.stdout)).toEqual([]);

    for (const script of ["codex-resets", "codex-status"]) {
      const result = env.run(script);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain(".codex/auth.json");
    }
    expect(env.requests()).toEqual([]);
  });

  // Guards the removal: unexpired tokens, so any loader that reads these would send a request.
  test("ignores credentials left behind by the retired OpenCode app", () => {
    const env = fixture();
    const profile = { type: "oauth", access: token("leftover"), refresh: "leftover-refresh", expires: Date.now() + 3_600_000, accountId: "leftover" };
    env.write(".local/share/opencode/auth.json", { openai: profile });
    env.write(".local/share/opencode/openai-accounts/leftover.json", profile);

    const usage = env.run("ai-usage", "--json");
    expect(usage.exitCode, usage.stderr).toBe(0);
    expect(codexRows(usage.stdout)).toEqual([]);

    for (const script of ["codex-resets", "codex-status"]) {
      const result = env.run(script);
      expect(result.exitCode, result.stdout).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("codex login");
    }
    expect(env.requests()).toEqual([]);
  });
});
