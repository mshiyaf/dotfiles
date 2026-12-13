import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

type FixtureEnv = Record<string, string | undefined>;

export function recordGuardPayload(payload: Uint8Array, env: FixtureEnv = {}) {
  const output = process.env.PUSH_GUARD_DIFF_FIXTURES;
  if (!output) return;
  const fixtureEnv = Object.fromEntries(Object.entries(env).filter(([key, value]) => value !== undefined && (
    ["PATH", "HOME", "XDG_CONFIG_HOME", "ALIAS_TEST_CALLS"].includes(key) || key.startsWith("GIT_CONFIG_")
  )));
  const config = fixtureEnv.GIT_CONFIG_GLOBAL;
  if (config && fixtureEnv.ALIAS_TEST_CALLS) {
    // Alias tests can rewrite the config between calls to the same command.
    const contents = readFileSync(config);
    const id = createHash("sha256").update(contents).digest("hex");
    const copy = resolve(dirname(output), `aliases-${id}`);
    writeFileSync(copy, contents, { mode: 0o600 });
    fixtureEnv.GIT_CONFIG_GLOBAL = copy;
  }
  appendFileSync(output, JSON.stringify({ payload: Buffer.from(payload).toString("base64"), env: fixtureEnv }) + "\n");
}

export function recordGuardCommand(command: unknown, tool_name = "Bash") {
  if (!process.env.PUSH_GUARD_DIFF_FIXTURES) return;
  recordGuardPayload(Buffer.from(JSON.stringify({ tool_name, tool_input: { command } })));
}

export function spawnGuardFixture(args: string[], options: { stdin: Uint8Array; env?: FixtureEnv; timeout?: number }) {
  recordGuardPayload(options.stdin, options.env);
  return Bun.spawnSync(args, options);
}
