import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dir, "../scripts/.local/bin/update-apps");
const roots: string[] = [];

const probeStub = `#!/usr/bin/env python3
import os
import re
import sys

program = os.path.basename(sys.argv[0])
key = "STUB_" + re.sub(r"[^A-Za-z0-9]", "_", program).upper() + "_OUTPUT"
if key in os.environ:
    print(os.environ[key])
else:
    sys.exit(1)
`;

type Fixture = {
  root: string;
  home: string;
  bin: string;
  script: string;
  fzfCapture: string;
};

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "update-apps-test-"));
  roots.push(root);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const targetBin = path.join(root, "scripts/.local/bin");
  const targetShare = path.join(root, "scripts/.local/share");
  const fzfCapture = path.join(root, "fzf-input");
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  fs.mkdirSync(targetBin, { recursive: true });
  fs.mkdirSync(targetShare, { recursive: true });

  for (const tool of [
    "awk", "bash", "cat", "cut", "dirname", "grep", "head", "paste", "python3", "readlink", "sed",
  ]) {
    const found = fs.existsSync(`/usr/bin/${tool}`) ? `/usr/bin/${tool}` : Bun.which(tool);
    if (!found) throw new Error(`Missing system tool: ${tool}`);
    fs.symlinkSync(found, path.join(bin, tool));
  }
  for (const tool of ["bun", "npm", "opencode", "opencode2"]) {
    fs.writeFileSync(path.join(bin, tool), probeStub, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(bin, "curl"), "#!/usr/bin/env bash\nexit 22\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(bin, "fzf"),
    "#!/usr/bin/env bash\ncat > \"$FZF_CAPTURE\"\nexit 1\n",
    { mode: 0o755 },
  );

  const scriptPath = path.join(targetBin, "update-apps");
  fs.copyFileSync(script, scriptPath);
  fs.copyFileSync(
    path.join(path.dirname(script), "../share/manual-apps.sh"),
    path.join(targetShare, "manual-apps.sh"),
  );
  // Keep the interactive-menu integration test isolated from the real /opt installation.
  fs.appendFileSync(path.join(targetShare, "manual-apps.sh"), "\ncommand_code_local() { return 1; }\n");

  return { root, home, bin, script: scriptPath, fzfCapture };
}

describe("update-apps", () => {
  test("keeps building the tool menu after a version check fails", () => {
    const env = fixture();
    const result = Bun.spawnSync([env.script], {
      cwd: env.root,
      env: {
        HOME: env.home,
        PATH: env.bin,
        TMPDIR: env.root,
        GITHUB_TOKEN: "fixture-token",
        FZF_CAPTURE: env.fzfCapture,
        STUB_OPENCODE2_OUTPUT: "v2.0.0",
        STUB_NPM_OUTPUT: "2.0.0",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe("");
    const toolLines = fs.readFileSync(env.fzfCapture, "utf8").split("\n").filter((line) =>
      line.startsWith("opencode\t") || line.startsWith("opencode2\t")
    );
    expect(toolLines).toEqual([
      "opencode\tOpenCode  (?, version check failed)",
      "opencode2\tOpenCode 2 (beta)  (2.0.0, up to date)",
    ]);
  });
});
