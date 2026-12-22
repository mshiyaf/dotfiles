import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dir, "../scripts/.local/bin/check-app-updates");
const roots: string[] = [];
const green = "\u001b[1;32m";
const yellow = "\u001b[1;33m";
const red = "\u001b[1;31m";
const reset = "\u001b[0m";
const t3codeUrl = "https://api.github.com/repos/pingdotgg/t3code/releases/latest";

const probeStub = `#!/usr/bin/env python3
import json
import os
import re
import sys
import time

program = os.path.basename(sys.argv[0])
with open(os.environ["PROBE_LOG"], "a", encoding="utf-8") as log:
    log.write(json.dumps({"program": program, "args": sys.argv[1:]}) + "\\n")
key = "STUB_" + re.sub(r"[^A-Za-z0-9]", "_", program).upper() + "_OUTPUT"
if key in os.environ:
    print(os.environ[key], flush=True)
    delay_key = key + "_DELAY"
    if delay_key in os.environ:
        time.sleep(float(os.environ[delay_key]))
        print("delayed extra output", flush=True)
else:
    sys.exit(1)
`;

const curlStub = `#!/usr/bin/env python3
import json
import os
import sys

with open(os.environ["PROBE_LOG"], "a", encoding="utf-8") as log:
    log.write(json.dumps({"program": "curl", "args": sys.argv[1:]}) + "\\n")
if os.environ.get("CURL_FAIL") == "1":
    sys.exit(22)
responses = json.loads(os.environ.get("CURL_RESPONSES", "{}"))
url = sys.argv[-1]
if url not in responses:
    sys.exit(22)
sys.stdout.write(responses[url])
`;

// A version command without a pipeline, so the probe itself is what fails or gets drained.
const directCodexVersion = 'TOOL_VERSION[codex]="codex --version"\n';

type Fixture = {
  root: string;
  home: string;
  bin: string;
  probeLog: string;
};

type Probe = {
  program: string;
  args: string[];
};

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "check-app-updates-test-"));
  roots.push(root);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const probeLog = path.join(root, "probes.jsonl");
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  fs.writeFileSync(probeLog, "");

  for (const tool of [
    "awk", "bash", "cat", "cut", "dirname", "grep", "head", "paste", "python3", "readlink", "sed",
  ]) {
    // Prefer system binaries: mise shims do not work from an isolated PATH.
    const found = fs.existsSync(`/usr/bin/${tool}`) ? `/usr/bin/${tool}` : Bun.which(tool);
    if (!found) throw new Error(`Missing system tool: ${tool}`);
    fs.symlinkSync(found, path.join(bin, tool));
  }

  for (const tool of [
    "agy", "amp", "bun", "claude", "codex", "gh", "herdr", "mise", "npm",
    "pacman", "rustc", "rustup", "uv",
  ]) {
    fs.writeFileSync(path.join(bin, tool), probeStub, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(bin, "curl"), curlStub, { mode: 0o755 });

  return { root, home, bin, probeLog };
}

function run(env: Fixture, app: string, extra: Record<string, string> = {}, scriptPath = script) {
  const result = Bun.spawnSync([scriptPath, app], {
    cwd: env.root,
    env: {
      HOME: env.home,
      PATH: env.bin,
      PROBE_LOG: env.probeLog,
      TMPDIR: env.root,
      ...extra,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function probes(env: Fixture, program?: string): Probe[] {
  const entries = fs.readFileSync(env.probeLog, "utf8").trim();
  const parsed = entries ? entries.split("\n").map((line) => JSON.parse(line) as Probe) : [];
  return program ? parsed.filter((probe) => probe.program === program) : parsed;
}

function isolatedScript(env: Fixture, overrides = "") {
  const sourceBin = path.dirname(script);
  const targetBin = path.join(env.root, "scripts/.local/bin");
  const targetShare = path.join(env.root, "scripts/.local/share");
  fs.mkdirSync(targetBin, { recursive: true });
  fs.mkdirSync(targetShare, { recursive: true });
  const scriptPath = path.join(targetBin, "check-app-updates");
  fs.copyFileSync(script, scriptPath);
  fs.copyFileSync(
    path.join(sourceBin, "../share/manual-apps.sh"),
    path.join(targetShare, "manual-apps.sh"),
  );
  // Keep the all-apps integration test isolated from the real /opt installation.
  fs.appendFileSync(path.join(targetShare, "manual-apps.sh"), `\ncommand_code_local() { return 1; }\n${overrides}`);
  return scriptPath;
}

function installT3code(env: Fixture, version: string) {
  const applications = path.join(env.home, ".local/share/applications");
  fs.mkdirSync(applications, { recursive: true });
  fs.writeFileSync(
    path.join(applications, "t3code.desktop"),
    `[Desktop Entry]\nName=t3code\nX-AppImage-Version=${version}\n`,
  );
}

function t3codeRelease(version: string) {
  return JSON.stringify({
    tag_name: `v${version}`,
    assets: [{
      name: `t3code-${version}-x86_64.AppImage`,
      browser_download_url: `https://example.test/t3code-${version}.AppImage`,
    }],
  });
}

function t3codeEnvironment(version: string) {
  return { CURL_RESPONSES: JSON.stringify({ [t3codeUrl]: t3codeRelease(version) }) };
}

describe("check-app-updates", () => {
  test("rejects an unknown app name", () => {
    const env = fixture();

    const result = run(env, "not-an-app");

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      `${red}✗ unknown app: not-an-app (expected t3code|chatgpt|command-code|herdr-app|claude-desktop|prime-wine|mattermost-desktop|bw|photocraft|pdfcraft|wordcraft|deckcraft|gridcraft|claude|codex|amp|agy|herdr|mise|rustup|uv)${reset}\n`,
    );
    expect(probes(env, "curl")).toEqual([]);
  });

  test("reports a current app with exact output", () => {
    const env = fixture();
    installT3code(env, "1.2.3");

    const result = run(env, "t3code", t3codeEnvironment("1.2.3"));

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(`${green}✓ t3code: 1.2.3 (up to date)${reset}\n`);
    expect(result.stderr).toBe("");
  });

  test("reports an outdated app with exact output and exit 1", () => {
    const env = fixture();
    installT3code(env, "1.2.3");

    const result = run(env, "t3code", t3codeEnvironment("2.0.0"));

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe(
      `${yellow}⚠ t3code: 1.2.3 -> 2.0.0 available (run: update-apps t3code)${reset}\n` +
      "    download: https://github.com/pingdotgg/t3code/releases/latest\n",
    );
    expect(result.stderr).toBe("");
  });

  test("reports an unknown latest version when upstream cannot be fetched", () => {
    const env = fixture();
    installT3code(env, "1.2.3");

    const result = run(env, "t3code", { CURL_FAIL: "1" });

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe(
      `${yellow}⚠ t3code: installed 1.2.3, couldn't reach upstream to check latest${reset}\n`,
    );
    expect(result.stderr).toBe("");
  });

  test("checking one app runs only that app's installed and latest-version probes", () => {
    const env = fixture();

    const result = run(env, "claude", {
      GITHUB_TOKEN: "fixture-token",
      STUB_CLAUDE_OUTPUT: "1.2.3 (Claude Code)",
      STUB_NPM_OUTPUT: "1.2.3",
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(`${green}✓ claude: 1.2.3 (up to date)${reset}\n`);
    expect(result.stderr).toBe("");
    expect(probes(env)).toEqual([
      { program: "claude", args: ["--version"] },
      { program: "npm", args: ["view", "@anthropic-ai/claude-code", "version"] },
    ]);
  });

  test("reports a failed tool version check and continues with the next tool", () => {
    const env = fixture();
    for (const tool of ["agy", "claude", "gh", "herdr", "mise", "pacman", "rustc", "rustup", "uv"]) {
      fs.rmSync(path.join(env.bin, tool));
    }

    const result = run(env, "all", {
      GITHUB_TOKEN: "fixture-token",
      STUB_AMP_OUTPUT: "2.0.0 (released today)",
      STUB_NPM_OUTPUT: "2.0.0",
    }, isolatedScript(env, directCodexVersion));

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain(`${yellow}⚠ codex: ? (version check failed)${reset}\n`);
    expect(result.stdout).toContain(`${green}✓ amp: 2.0.0 (up to date)${reset}\n`);
    expect(result.stderr).toBe("");
    expect(probes(env).filter(({ program }) => program !== "curl")).toEqual([
      { program: "codex", args: ["--version"] },
      { program: "amp", args: ["--version"] },
      { program: "npm", args: ["view", "@sourcegraph/amp", "version"] },
    ]);
  });

  test("reports a failed version command inside a pipeline as unknown", () => {
    const env = fixture();

    const result = run(env, "claude", {
      GITHUB_TOKEN: "fixture-token",
      STUB_NPM_OUTPUT: "1.2.3",
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe(`${yellow}⚠ claude: ? (version check failed)${reset}\n`);
    expect(result.stderr).toBe("");
    expect(probes(env)).toEqual([
      { program: "claude", args: ["--version"] },
    ]);
  });

  test("accepts delayed extra output from a successful version probe", () => {
    const env = fixture();

    const result = run(env, "codex", {
      GITHUB_TOKEN: "fixture-token",
      STUB_CODEX_OUTPUT: "1.2.3",
      STUB_CODEX_OUTPUT_DELAY: "0.1",
      STUB_NPM_OUTPUT: "1.2.3",
    }, isolatedScript(env, directCodexVersion));

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(`${green}✓ codex: 1.2.3 (up to date)${reset}\n`);
    expect(result.stderr).toBe("");
  });

  test("accepts delayed extra output from a successful upstream probe", () => {
    const env = fixture();

    const result = run(env, "claude", {
      GITHUB_TOKEN: "fixture-token",
      STUB_CLAUDE_OUTPUT: "1.2.3 (Claude Code)",
      STUB_NPM_OUTPUT: "1.2.3",
      STUB_NPM_OUTPUT_DELAY: "0.1",
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(`${green}✓ claude: 1.2.3 (up to date)${reset}\n`);
    expect(result.stderr).toBe("");
  });

  test("reports an unknown tool when its upstream check fails", () => {
    const env = fixture();

    const result = run(env, "claude", {
      GITHUB_TOKEN: "fixture-token",
      STUB_CLAUDE_OUTPUT: "1.2.3 (Claude Code)",
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe(`${yellow}⚠ claude: 1.2.3 (couldn't reach upstream)${reset}\n`);
    expect(result.stderr).toBe("");
    expect(probes(env)).toEqual([
      { program: "claude", args: ["--version"] },
      { program: "npm", args: ["view", "@anthropic-ai/claude-code", "version"] },
    ]);
  });

  test.each([
    { token: undefined, expectedArgs: ["-fsSL", t3codeUrl] },
    {
      token: "fixture-token",
      expectedArgs: ["-fsSL", "-H", "Authorization: Bearer fixture-token", t3codeUrl],
    },
  ])("sends the GitHub authorization header only when GITHUB_TOKEN is set", ({ token, expectedArgs }) => {
    const env = fixture();
    installT3code(env, "1.2.3");
    const extra = t3codeEnvironment("1.2.3");
    if (token !== undefined) extra.GITHUB_TOKEN = token;

    const result = run(env, "t3code", extra);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(`${green}✓ t3code: 1.2.3 (up to date)${reset}\n`);
    expect(result.stderr).toBe("");
    expect(probes(env, "curl")).toEqual([{ program: "curl", args: expectedArgs }]);
    expect(probes(env, "gh")).toEqual(token === undefined ? [{ program: "gh", args: ["auth", "token"] }] : []);
  });

  test("uses the pacman stub for an Omarchy recipe's installed version", () => {
    const env = fixture();
    const url = "https://raw.githubusercontent.com/omacom/omarchy-pkgs/master/pkgbuilds/hype/PKGBUILD";

    const result = run(env, "hype", {
      CURL_RESPONSES: JSON.stringify({ [url]: "pkgver=1.2.3\npkgrel=1\n" }),
      STUB_PACMAN_OUTPUT: "hype 1.2.3-1",
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(`${green}✓ hype: 1.2.3-1 (up to date)${reset}\n`);
    expect(result.stderr).toBe("");
    expect(probes(env, "pacman")).toEqual([{ program: "pacman", args: ["-Q", "hype"] }]);
    expect(probes(env, "curl")).toEqual([{ program: "curl", args: ["-fsSL", url] }]);
  });
});
