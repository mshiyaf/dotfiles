import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dir, "../scripts/.local/bin/amp-global-sync");
const gitBinary = fs.existsSync("/usr/bin/git") ? "/usr/bin/git" : Bun.which("git")!;
const roots: string[] = [];

const skillsUrl = "https://ampcode.example/mshiyaf/amp/-/skills";
const pluginsUrl = "https://githost.example:8443/mshiyaf/plugins/-/plugins";
const manifestHeader = "# Managed by amp-global-sync. Do not edit in this checkout.";
const guardrails = "export default function guardrails() {}\n";
const execData = JSON.stringify({
  toolUseID: "tool-test",
  tool: "shell_command",
  input: { command: "git status --short" },
  thread: { id: "T-00000000-0000-0000-0000-000000000000" },
});

const env = { PATH: "", HOME: "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync([gitBinary, "-C", cwd, ...args], {
    env: { PATH: process.env.PATH, HOME: os.tmpdir(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

function skill(root: string, name: string, options: { declared?: string; files?: Record<string, { content: string; mode?: number }> } = {}) {
  const directory = path.join(root, "repo/agents/skills", name);
  const files = {
    "SKILL.md": { content: `---\nname: ${options.declared ?? name}\ndescription: Use the ${name} skill.\n---\n# ${name}\n` },
    ...options.files,
  };
  for (const [file, { content, mode }] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    fs.writeFileSync(path.join(directory, file), content, { mode });
  }
}

function setup(options: { amp?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "amp-global-sync-test-"));
  roots.push(root);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const repo = path.join(root, "repo");
  const run = path.join(repo, "scripts/.local/bin");
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  fs.mkdirSync(run, { recursive: true });
  fs.mkdirSync(path.join(repo, "amp/.config/amp/plugins"), { recursive: true });
  // The script locates the repository from its own path, so a copy runs against the fake repository.
  fs.copyFileSync(script, path.join(run, "amp-global-sync"));
  fs.writeFileSync(path.join(repo, "amp/.config/amp/plugins/workflow-guardrails.ts"), guardrails);
  fs.writeFileSync(path.join(run, "verify-agent-workflow"), `#!/bin/bash
printf '%s\\n' "$*" >> "${root}/verify-args"
if [ -f "${root}/verify-fails" ]; then echo "workflow check failed" >&2; exit 1; fi
echo "agent workflow ok"
`, { mode: 0o755 });
  // Logs every call the script makes before running the real git.
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/bash
printf '%s\\t%s\\n' "$PWD" "$*" >> "${root}/git-args"
exec ${gitBinary} "$@"
`, { mode: 0o755 });
  const output = (name: string, text: string) => fs.writeFileSync(path.join(root, name), text);
  output("skills-output", `User skills repository (writable): ${skillsUrl}\n`);
  output("plugins-output", `User plugins repository (writable): ${pluginsUrl}\n`);
  if (options.amp !== false) {
    // Records its arguments and prints whatever the test put in the output files.
    fs.writeFileSync(path.join(bin, "amp"), `#!/bin/bash
printf '%s\\n' "$@" >> "${root}/amp-args"
echo --- >> "${root}/amp-args"
case "$1 $2" in
  "skill repositories") printf '%s\n' "$(<"${root}/skills-output")" ;;
  "plugins repositories") printf '%s\n' "$(<"${root}/plugins-output")" ;;
  "clone "*)
    ${gitBinary} init -q "$3" || exit 1
    printf 'Cloned %s repository.\\n' "$2" > "$3/README.md"
    ${gitBinary} -C "$3" -c user.name=Fixture -c user.email=fixture@example.test add README.md
    ${gitBinary} -C "$3" -c user.name=Fixture -c user.email=fixture@example.test commit -q -m clone
    ;;
  "plugins exec") exit 0 ;;
  *) echo "unexpected amp call: $*" >&2; exit 2 ;;
esac
`, { mode: 0o755 });
  }
  skill(root, "alpha", { files: {
    "references/guide.md": { content: "# Guide\n" },
    "scripts/run.sh": { content: "#!/bin/sh\necho run\n", mode: 0o755 },
  } });
  skill(root, "proposal-writing", { files: { "templates/template.md": { content: "# Template\n" } } });
  skill(root, "synced");
  skill(root, ".hidden");

  function spawn(extra: Record<string, string> = {}) {
    return Bun.spawnSync([process.execPath, path.join(run, "amp-global-sync")], {
      cwd: repo,
      env: { PATH: bin, HOME: home, TMPDIR: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...extra },
      stdout: "pipe",
      stderr: "pipe",
    });
  }
  const lines = (name: string) => fs.existsSync(path.join(root, name))
    ? fs.readFileSync(path.join(root, name), "utf8").split("\n").filter(Boolean)
    : [];
  const ampArgs = () => {
    const text = fs.readFileSync(path.join(root, "amp-args"), "utf8");
    return text.split("\n---\n").filter((call) => call).map((call) => call.split("\n").filter(Boolean));
  };
  return { root, home, repo, run, spawn, output, lines, ampArgs };
}

// A clean checkout with one commit, optionally tracking a local bare origin.
function checkout(root: string, name: string, options: { origin?: boolean } = {}) {
  const directory = path.join(root, name);
  fs.mkdirSync(directory);
  git(directory, "init", "-q", "-b", "main");
  commit(directory, "README.md", "Personal checkout\n");
  let origin: string | undefined;
  if (options.origin) {
    origin = path.join(root, `${name}-origin.git`);
    git(root, "clone", "-q", "--bare", directory, origin);
    git(directory, "remote", "add", "origin", origin);
    git(directory, "fetch", "-q", "origin");
    git(directory, "branch", "--set-upstream-to=origin/main", "main");
  }
  return { directory, origin };
}

function commit(directory: string, file: string, content: string) {
  fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
  fs.writeFileSync(path.join(directory, file), content);
  git(directory, "add", file);
  git(directory, "-c", "user.name=Personal", "-c", "user.email=personal@example.test", "commit", "-q", "-m", `add ${file}`);
}

describe("amp-global-sync", () => {
  test("fails before checking anything when amp is missing", () => {
    const fixture = setup({ amp: false });
    const result = fixture.spawn();
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain("amp is required");
    expect(fs.existsSync(path.join(fixture.root, "verify-args"))).toBe(false);
    expect(fs.existsSync(path.join(fixture.home, ".cache"))).toBe(false);
  });

  test("stops when verify-agent-workflow fails, before any amp call", () => {
    const fixture = setup();
    fs.writeFileSync(path.join(fixture.root, "verify-fails"), "");
    const result = fixture.spawn();
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain(`${path.join(fixture.run, "verify-agent-workflow")} exited 1`);
    expect(result.stderr.toString()).toContain("workflow check failed");
    expect(fs.readFileSync(path.join(fixture.root, "verify-args"), "utf8")).toBe("\n");
    expect(fs.existsSync(path.join(fixture.root, "amp-args"))).toBe(false);
    expect(fixture.lines("git-args")).toEqual([]);
    expect(fs.existsSync(path.join(fixture.home, ".cache"))).toBe(false);
  });

  test("parses repository URLs from amp and clones into the default checkouts", () => {
    const fixture = setup();
    const skills = path.join(fixture.home, ".cache/amp/repositories/ampcode.example-user-skills");
    const plugins = path.join(fixture.home, ".cache/amp/repositories/githost.example-8443-user-plugins");
    const result = fixture.spawn();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stderr.toString()).toBe("");
    expect(fixture.lines("verify-args")).toEqual([]);
    expect(fixture.ampArgs()).toEqual([
      ["skill", "repositories"],
      ["plugins", "repositories"],
      ["clone", "user-skills", skills],
      ["clone", "user-plugins", plugins],
      ["plugins", "exec", path.join(plugins, "workflow-guardrails.ts"), "tool.call", "--data", execData],
    ]);
    expect(fixture.lines("git-args")).toEqual([
      `${skills}\tdiff --check`,
      `${skills}\tstatus --short`,
      `${skills}\tdiff --stat`,
      `${plugins}\tdiff --check`,
      `${plugins}\tstatus --short`,
      `${plugins}\tdiff --stat`,
    ]);
    expect(result.stdout.toString()).toBe([
      "agent workflow ok",
      "",
      `Personal Skills (2 managed): ${skills}`,
      "?? .dotfiles-managed-skills",
      "?? alpha/",
      "?? proposal-writing/",
      "",
      `Personal Plugins (1 managed): ${plugins}`,
      "?? .dotfiles-managed-plugins",
      "?? workflow-guardrails.ts",
      "",
      "Sync complete. Nothing was committed or pushed.",
      "",
    ].join("\n"));
    for (const directory of [skills, plugins]) {
      expect(git(directory, "log", "--format=%s")).toBe("clone");
      expect(git(directory, "status", "--short")).not.toContain("README.md");
    }
  });

  test("copies skills and the plugin into the checkouts and writes the manifests", () => {
    const fixture = setup();
    const skills = path.join(fixture.home, ".cache/amp/repositories/ampcode.example-user-skills");
    const plugins = path.join(fixture.home, ".cache/amp/repositories/githost.example-8443-user-plugins");
    const result = fixture.spawn();
    expect(result.exitCode, result.stderr.toString()).toBe(0);

    const skillSource = path.join(fixture.repo, "agents/skills");
    expect(fs.readdirSync(skills).sort()).toEqual([".dotfiles-managed-skills", ".git", "README.md", "alpha", "proposal-writing"]);
    expect(fs.readFileSync(path.join(skills, ".dotfiles-managed-skills"), "utf8")).toBe(`${manifestHeader}\nalpha\nproposal-writing\n`);
    expect(fs.readFileSync(path.join(skills, "alpha/SKILL.md"), "utf8")).toBe(fs.readFileSync(path.join(skillSource, "alpha/SKILL.md"), "utf8"));
    expect(fs.readFileSync(path.join(skills, "alpha/references/guide.md"), "utf8")).toBe("# Guide\n");
    expect(fs.readFileSync(path.join(skills, "alpha/scripts/run.sh"), "utf8")).toBe("#!/bin/sh\necho run\n");
    expect(fs.statSync(path.join(skills, "alpha/scripts/run.sh")).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(path.join(skills, "proposal-writing/SKILL.md"), "utf8")).toBe(
      fs.readFileSync(path.join(skillSource, "proposal-writing/SKILL.md"), "utf8"),
    );
    // proposal-writing ships binaries, so only its SKILL.md is copied; `synced` and dot directories are local only.
    expect(fs.readdirSync(path.join(skills, "proposal-writing"))).toEqual(["SKILL.md"]);
    expect(fs.existsSync(path.join(skills, "synced"))).toBe(false);
    expect(fs.existsSync(path.join(skills, ".hidden"))).toBe(false);

    expect(fs.readdirSync(plugins).sort()).toEqual([".dotfiles-managed-plugins", ".git", "README.md", "workflow-guardrails.ts"]);
    expect(fs.readFileSync(path.join(plugins, ".dotfiles-managed-plugins"), "utf8")).toBe(`${manifestHeader}\nworkflow-guardrails.ts\n`);
    expect(fs.readFileSync(path.join(plugins, "workflow-guardrails.ts"), "utf8")).toBe(guardrails);
  });

  test.each([
    ["skills", "skills-output", "skills"],
    ["plugins", "plugins-output", "plugins"],
  ] as const)("fails when amp reports no writable %s repository", (_kind, output, word) => {
    const fixture = setup();
    fixture.output(output, `No writable ${word} repository configured. Run amp login.\n`);
    const result = fixture.spawn();
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("agent workflow ok\n");
    expect(result.stderr.toString()).toContain(`Amp did not report a writable User ${word} repository`);
    // Both repositories are looked up before either checkout is created.
    expect(fixture.ampArgs()).toEqual(word === "skills" ? [["skill", "repositories"]] : [["skill", "repositories"], ["plugins", "repositories"]]);
    expect(fs.existsSync(path.join(fixture.home, ".cache"))).toBe(false);
  });

  test("uses the AMP_GLOBAL_*_DIR checkouts instead of cloning and fast-forwards them", () => {
    const fixture = setup();
    const skills = checkout(fixture.root, "skills-checkout", { origin: true });
    const plugins = checkout(fixture.root, "plugins-checkout");
    const remote = path.join(fixture.root, "skills-remote-work");
    git(fixture.root, "clone", "-q", skills.origin!, remote);
    commit(remote, "remote.txt", "from origin\n");
    git(remote, "push", "-q", "origin", "main");
    const localHead = git(skills.directory, "rev-parse", "HEAD");

    const result = fixture.spawn({ AMP_GLOBAL_SKILLS_DIR: skills.directory, AMP_GLOBAL_PLUGINS_DIR: plugins.directory });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stderr.toString()).toMatch(
      new RegExp(`^From \\S+\n   ${localHead.slice(0, 7)}\\.\\.${git(remote, "rev-parse", "HEAD").slice(0, 7)}  main       -> origin/main\n$`),
    );
    expect(fixture.ampArgs()).toEqual([
      ["skill", "repositories"],
      ["plugins", "repositories"],
      ["plugins", "exec", path.join(plugins.directory, "workflow-guardrails.ts"), "tool.call", "--data", execData],
    ]);
    expect(fixture.lines("git-args")).toEqual([
      `${skills.directory}\tstatus --porcelain`,
      `${skills.directory}\tremote get-url origin`,
      `${skills.directory}\tfetch origin`,
      `${skills.directory}\trev-parse --abbrev-ref --symbolic-full-name @{upstream}`,
      `${skills.directory}\tmerge --ff-only origin/main`,
      `${plugins.directory}\tstatus --porcelain`,
      `${plugins.directory}\tremote get-url origin`,
      `${skills.directory}\tdiff --check`,
      `${skills.directory}\tstatus --short`,
      `${skills.directory}\tdiff --stat`,
      `${plugins.directory}\tdiff --check`,
      `${plugins.directory}\tstatus --short`,
      `${plugins.directory}\tdiff --stat`,
    ]);
    expect(result.stdout.toString()).toBe([
      "agent workflow ok",
      `Updating ${localHead.slice(0, 7)}..${git(remote, "rev-parse", "HEAD").slice(0, 7)}`,
      "Fast-forward",
      " remote.txt | 1 +",
      " 1 file changed, 1 insertion(+)",
      " create mode 100644 remote.txt",
      "",
      `Personal Skills (2 managed): ${skills.directory}`,
      "?? .dotfiles-managed-skills",
      "?? alpha/",
      "?? proposal-writing/",
      "",
      `Personal Plugins (1 managed): ${plugins.directory}`,
      "?? .dotfiles-managed-plugins",
      "?? workflow-guardrails.ts",
      "",
      "Sync complete. Nothing was committed or pushed.",
      "",
    ].join("\n"));
    expect(git(skills.directory, "rev-parse", "HEAD")).toBe(git(remote, "rev-parse", "HEAD"));
    expect(fs.readFileSync(path.join(skills.directory, "remote.txt"), "utf8")).toBe("from origin\n");
    expect(git(plugins.directory, "rev-parse", "HEAD")).not.toBeUndefined();
    expect(fs.existsSync(path.join(fixture.home, ".cache"))).toBe(false);
  });

  test("refuses to touch a checkout with pending changes", () => {
    const fixture = setup();
    const skills = checkout(fixture.root, "skills-checkout");
    const plugins = checkout(fixture.root, "plugins-checkout");
    fs.writeFileSync(path.join(skills.directory, "README.md"), "edited\n");

    const result = fixture.spawn({ AMP_GLOBAL_SKILLS_DIR: skills.directory, AMP_GLOBAL_PLUGINS_DIR: plugins.directory });
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("agent workflow ok\n");
    expect(result.stderr.toString()).toContain(`Refusing to overwrite pending changes in ${skills.directory}:\nM README.md`);
    expect(fixture.lines("git-args")).toEqual([`${skills.directory}\tstatus --porcelain`]);
    expect(fs.existsSync(path.join(skills.directory, ".dotfiles-managed-skills"))).toBe(false);
    expect(fs.existsSync(path.join(plugins.directory, ".dotfiles-managed-plugins"))).toBe(false);
  });

  test("initialises an empty remote with git init -b main, the amp credential helper and an origin", () => {
    const fixture = setup();
    fixture.output("skills-output", `No skills yet. Your writable skills repository is ${skillsUrl}\n`);
    fixture.output("plugins-output", `NO PLUGINS YET\nIt will be created at ${pluginsUrl}\n`);
    const skills = path.join(fixture.home, ".cache/amp/repositories/ampcode.example-user-skills");
    const plugins = path.join(fixture.home, ".cache/amp/repositories/githost.example-8443-user-plugins");
    const result = fixture.spawn();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stderr.toString()).toBe("");
    expect(fixture.ampArgs()).toEqual([
      ["skill", "repositories"],
      ["plugins", "repositories"],
      ["plugins", "exec", path.join(plugins, "workflow-guardrails.ts"), "tool.call", "--data", execData],
    ]);
    expect(fixture.lines("git-args")).toEqual([
      `${skills}\tinit -b main`,
      `${skills}\tconfig credential.helper !amp git-credential-helper`,
      `${skills}\tremote add origin ${skillsUrl}`,
      `${plugins}\tinit -b main`,
      `${plugins}\tconfig credential.helper !amp git-credential-helper`,
      `${plugins}\tremote add origin ${pluginsUrl}`,
      `${skills}\tdiff --check`,
      `${skills}\tstatus --short`,
      `${skills}\tdiff --stat`,
      `${plugins}\tdiff --check`,
      `${plugins}\tstatus --short`,
      `${plugins}\tdiff --stat`,
    ]);
    for (const [directory, url] of [[skills, skillsUrl], [plugins, pluginsUrl]] as const) {
      expect(git(directory, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
      expect(git(directory, "remote", "get-url", "origin")).toBe(url);
      expect(git(directory, "config", "credential.helper")).toBe("!amp git-credential-helper");
      expect(git(directory, "rev-list", "--all", "--count")).toBe("0");
    }
    expect(result.stdout.toString()).toBe([
      "agent workflow ok",
      `Initialized empty Git repository in ${skills}/.git/`,
      `Initialized empty Git repository in ${plugins}/.git/`,
      "",
      `Personal Skills (2 managed): ${skills}`,
      "?? .dotfiles-managed-skills",
      "?? alpha/",
      "?? proposal-writing/",
      "",
      `Personal Plugins (1 managed): ${plugins}`,
      "?? .dotfiles-managed-plugins",
      "?? workflow-guardrails.ts",
      "",
      "Sync complete. Nothing was committed or pushed.",
      "",
    ].join("\n"));
  });

  test("removes a skill dropped from the repository only when the manifest lists it", () => {
    const fixture = setup();
    skill(fixture.root, "beta");
    const skills = checkout(fixture.root, "skills-checkout");
    const plugins = checkout(fixture.root, "plugins-checkout");
    const overrides = { AMP_GLOBAL_SKILLS_DIR: skills.directory, AMP_GLOBAL_PLUGINS_DIR: plugins.directory };
    const first = fixture.spawn(overrides);
    expect(first.exitCode, first.stderr.toString()).toBe(0);
    const manifest = path.join(skills.directory, ".dotfiles-managed-skills");
    expect(fs.readFileSync(manifest, "utf8")).toBe(`${manifestHeader}\nalpha\nbeta\nproposal-writing\n`);
    // The person commits both syncs, then adds a skill of their own, before the next sync.
    for (const directory of [skills.directory, plugins.directory]) {
      git(directory, "add", "-A");
      git(directory, "-c", "user.name=Personal", "-c", "user.email=personal@example.test", "commit", "-q", "-m", "sync");
    }
    commit(skills.directory, "gamma/SKILL.md", "---\nname: gamma\n---\n# Mine\n");
    fs.rmSync(path.join(fixture.repo, "agents/skills/beta"), { recursive: true });
    const head = git(skills.directory, "rev-parse", "HEAD");

    const second = fixture.spawn(overrides);
    expect(second.exitCode, second.stderr.toString()).toBe(0);
    expect(fs.readdirSync(skills.directory).sort()).toEqual([
      ".dotfiles-managed-skills", ".git", "README.md", "alpha", "gamma", "proposal-writing",
    ]);
    expect(fs.readFileSync(path.join(skills.directory, "gamma/SKILL.md"), "utf8")).toBe("---\nname: gamma\n---\n# Mine\n");
    expect(fs.readFileSync(manifest, "utf8")).toBe(`${manifestHeader}\nalpha\nproposal-writing\n`);
    expect(second.stdout.toString()).toBe([
      "agent workflow ok",
      "",
      `Personal Skills (2 managed): ${skills.directory}`,
      "M .dotfiles-managed-skills",
      " D beta/SKILL.md",
      ".dotfiles-managed-skills | 1 -",
      " beta/SKILL.md            | 5 -----",
      " 2 files changed, 6 deletions(-)",
      "",
      `Personal Plugins (1 managed): ${plugins.directory}`,
      "  no changes",
      "",
      "Sync complete. Nothing was committed or pushed.",
      "",
    ].join("\n"));
    expect(git(skills.directory, "rev-parse", "HEAD")).toBe(head);
    // initial commit, the person's sync commit and their own skill; the second sync added none.
    expect(git(skills.directory, "rev-list", "--count", "HEAD")).toBe("3");
    expect(fixture.lines("git-args").filter((line) => /\t(commit|push)\b/.test(line))).toEqual([]);
  });

  test("refuses to replace an entry the manifest does not manage", () => {
    const fixture = setup();
    const skills = checkout(fixture.root, "skills-checkout");
    commit(skills.directory, "alpha/SKILL.md", "---\nname: alpha\n---\n# Written by hand\n");
    const result = fixture.spawn({ AMP_GLOBAL_SKILLS_DIR: skills.directory, AMP_GLOBAL_PLUGINS_DIR: path.join(fixture.root, "plugins-checkout") });
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("agent workflow ok\n");
    expect(result.stderr.toString()).toContain(`Refusing to replace unmanaged global entry: ${path.join(skills.directory, "alpha")}`);
    expect(fs.readFileSync(path.join(skills.directory, "alpha/SKILL.md"), "utf8")).toBe("---\nname: alpha\n---\n# Written by hand\n");
    expect(fs.existsSync(path.join(skills.directory, ".dotfiles-managed-skills"))).toBe(false);
    expect(fs.readdirSync(path.join(fixture.root, "plugins-checkout")).sort()).toEqual([".git", "README.md"]);
  });

  test("rejects a skill whose SKILL.md declares another name", () => {
    const fixture = setup();
    skill(fixture.root, "beta", { declared: "beta-helper" });
    const result = fixture.spawn();
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("agent workflow ok\n");
    expect(result.stderr.toString()).toContain(
      `${path.join(fixture.home, ".cache/amp/repositories/ampcode.example-user-skills/beta")}/SKILL.md declares beta-helper`,
    );
    expect(result.stdout.toString()).not.toContain("Sync complete");
  });
});
