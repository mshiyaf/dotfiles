import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dir, "../scripts/.local/bin/ai-account");
const claudeStatusline = path.resolve(import.meta.dir, "../scripts/.local/bin/claude-statusline");
const temporaryDirectories: string[] = [];

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-account-test-"));
  temporaryDirectories.push(root);
  return {
    root,
    home: path.join(root, "home"),
    accounts: path.join(root, "accounts"),
  };
}

function run(home: string, accounts: string, ...arguments_: string[]) {
  return runWith({}, home, accounts, ...arguments_);
}

function runWith(env: Record<string, string>, home: string, accounts: string, ...arguments_: string[]) {
  return Bun.spawnSync([script, ...arguments_], {
    env: { ...process.env, HOME: home, AI_ACCOUNT_HOME: accounts, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
}

function claudeCredential(token: string) {
  return { claudeAiOauth: { accessToken: `${token}-access`, refreshToken: `${token}-refresh` } };
}

function codexCredential(token: string) {
  return { auth_mode: "chatgpt", tokens: { access_token: `${token}-access`, refresh_token: `${token}-refresh` } };
}

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

// Mirrors Codex 0.175.0: `login` revokes whatever login its home already holds.
function fakeCodex(root: string, home: string) {
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "codex"), `#!/bin/sh
case "$*" in
  "app-server daemon version")
    [ ! -f "$HOME/status-times-out" ] || exec sleep 30
    [ ! -f "$HOME/daemon-stopped" ] || exit 1
    echo '{"status":"running"}' ;;
  "app-server daemon "*)
    lock=unlocked; [ -d "$AI_ACCOUNT_HOME/.lock" ] && lock=locked
    if [ -f "$AI_ACCOUNT_HOME/.account.lock" ] && ! flock -nx "$AI_ACCOUNT_HOME/.account.lock" true; then lock=locked; fi
    echo "$3 $lock" >> "$HOME/daemon.log"
    if [ "$3" = stop ]; then
      [ ! -f "$HOME/stop-times-out" ] || exec sleep 30
      while [ -f "$HOME/stop-waits" ]; do sleep .02; done
      if [ -f "$HOME/daemon-stopped" ]; then echo '{"status":"notRunning"}'
      else echo '{"status":"stopped"}'; fi
    else
      [ ! -f "$HOME/start-fails" ] || exit 1
      echo '{"status":"started"}'
    fi ;;
  *login)
    folder="\${CODEX_HOME:-$HOME/.codex}"
    if [ -f "$folder/auth.json" ]; then cat "$folder/auth.json" >> "$HOME/revoked.log"; rm "$folder/auth.json"; fi
    if [ -f "$HOME/login-waits" ]; then
      [ "$(cat "$HOME/login-waits")" = ignore-term ] && trap '' TERM
      echo "$$" > "$HOME/login.pid"
      exec sleep 30
    fi
    [ -f "$HOME/next-login.json" ] || exit 1
    cp "$HOME/next-login.json" "$folder/auth.json" ;;
esac
`, { mode: 0o755 });
  return { PATH: `${bin}:${process.env.PATH}`, CODEX_HOME: path.join(home, ".codex") };
}

const readJsonFile = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const daemonLog = (home: string) => {
  const file = path.join(home, "daemon.log");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
};

// A Codex home with "personal" saved and active, and a "work" login ready to be signed in to.
function codexWorkspace() {
  const { root, home, accounts } = workspace();
  const env = { ...fakeCodex(root, home), AI_ACCOUNT_HOME: accounts };
  const live = path.join(home, ".codex/auth.json");
  writeJson(live, codexCredential("personal"));
  expect(runWith(env, home, accounts, "save", "codex", "personal").exitCode).toBe(0);
  writeJson(path.join(home, "next-login.json"), codexCredential("work"));
  const saved = (name: string) => path.join(accounts, "codex", `${name}.json`);
  const run = (...arguments_: string[]) => runWith(env, home, accounts, ...arguments_);
  return { root, home, accounts, env, live, saved, run };
}

// Run ai-account with one filesystem call failing for the active-profile marker, as a full disk would.
function runFailing(operation: "writeFileSync" | "renameSync", space: ReturnType<typeof codexWorkspace>, ...arguments_: string[]) {
  const preload = path.join(space.root, "disk-full.ts");
  fs.writeFileSync(preload, `
import fs from "node:fs";
const real = fs.${operation};
let failed = false;
fs.${operation} = (...args) => {
  const target = String(args[${operation === "renameSync" ? 1 : 0}]);
  if (!failed && target.includes("/.active")) {
    failed = true;
    throw new Error("ENOSPC: no space left on device");
  }
  return real(...args);
};
`);
  return Bun.spawnSync([process.execPath, "--preload", preload, script, ...arguments_], {
    env: { ...process.env, HOME: space.home, ...space.env },
    stdout: "pipe",
    stderr: "pipe",
  });
}

const filesUnder = (directory: string) => (fs.readdirSync(directory, { recursive: true }) as string[]).sort();

function instrumentedAccount(space: ReturnType<typeof codexWorkspace>, marker: string, ...args: string[]) {
  const preload = path.join(space.root, "observe-account.ts");
  if (!fs.existsSync(preload)) fs.writeFileSync(preload, `
import fs from "node:fs";
const markLockWait = () => {
  if (process.env.TEST_LOCK_ATTEMPT) fs.writeFileSync(process.env.TEST_LOCK_ATTEMPT, "");
};
const mkdirSync = fs.mkdirSync;
fs.mkdirSync = (target, ...args) => {
  if (String(target).endsWith("/.lock")) markLockWait();
  return mkdirSync(target, ...args);
};
const spawn = Bun.spawn;
Bun.spawn = (cmd, opts) => {
  if (cmd[0].endsWith("/flock")) markLockWait();
  if (cmd[1] === "app-server" && fs.existsSync(process.env.HOME + "/stop-times-out")) {
    opts = { ...opts, timeout: 100 };
  }
  return spawn(cmd, opts);
};
const spawnSync = Bun.spawnSync;
Bun.spawnSync = (cmd, opts) => {
  if (cmd[1] === "app-server" && fs.existsSync(process.env.HOME + "/status-times-out")) {
    opts = { ...opts, timeout: 100 };
  }
  return spawnSync(cmd, opts);
};
`);
  return Bun.spawn([process.execPath, "--preload", preload, script, ...args], {
    env: { ...process.env, HOME: space.home, ...space.env, TEST_LOCK_ATTEMPT: marker },
    stdout: "pipe",
    stderr: "pipe",
  });
}

function holdAccountLock(accounts: string) {
  const fd = fs.openSync(path.join(accounts, ".account.lock"), "a", 0o600);
  const result = Bun.spawnSync(["flock", "-xn", "3"], { stdio: ["ignore", "ignore", "pipe", fd] });
  if (result.exitCode !== 0) {
    fs.closeSync(fd);
    throw new Error("could not lock account fixture");
  }
  return fd;
}

async function waitFor(condition: () => boolean) {
  for (let attempt = 0; attempt < 150 && !condition(); attempt++) await Bun.sleep(20);
  expect(condition()).toBe(true);
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe("ai-account", () => {
  test.each([
    ["claude", ".claude/.credentials.json", claudeCredential],
    ["codex", ".codex/auth.json", codexCredential],
  ] as const)("switches %s credentials and preserves refreshed active credentials", (provider, livePath, credential) => {
    const { root, home, accounts } = workspace();
    const live = path.join(home, livePath);
    const env = provider === "codex" ? fakeCodex(root, home) : {};
    const account = (...args: string[]) => runWith(env, home, accounts, ...args);

    writeJson(live, credential("personal"));
    expect(account("save", provider, "personal").exitCode).toBe(0);
    writeJson(live, credential("work"));
    expect(account("save", provider, "work").exitCode).toBe(0);
    expect(account("switch", provider, "personal").exitCode).toBe(0);
    expect(JSON.parse(fs.readFileSync(live, "utf8"))).toEqual(credential("personal"));

    writeJson(live, credential("personal-refreshed"));
    expect(account("switch", provider, "work").exitCode).toBe(0);
    expect(JSON.parse(fs.readFileSync(live, "utf8"))).toEqual(credential("work"));
    expect(JSON.parse(fs.readFileSync(path.join(accounts, provider, "personal.json"), "utf8"))).toEqual(
      credential("personal-refreshed"),
    );
    expect(fs.statSync(live).mode & 0o777).toBe(0o600);
  });

  test("signing in to another Codex account does not revoke the saved one", () => {
    const { root, home, accounts } = workspace();
    const env = fakeCodex(root, home);
    const live = path.join(home, ".codex/auth.json");
    writeJson(live, codexCredential("personal"));
    expect(runWith(env, home, accounts, "save", "codex", "personal").exitCode).toBe(0);
    writeJson(path.join(home, "next-login.json"), codexCredential("work"));

    const result = runWith(env, home, accounts, "login", "codex", "work");
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(fs.existsSync(path.join(home, "revoked.log"))).toBe(false);
    expect(readJsonFile(live)).toEqual(codexCredential("work"));
    expect(readJsonFile(path.join(accounts, "codex/personal.json"))).toEqual(codexCredential("personal"));
    expect(readJsonFile(path.join(accounts, "codex/work.json"))).toEqual(codexCredential("work"));
    expect(runWith(env, home, accounts, "current", "codex").stdout.toString()).toBe("work\n");
    expect(fs.readFileSync(path.join(home, "daemon.log"), "utf8")).toBe("stop locked\nstart locked\n");
    expect(fs.statSync(live).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(accounts).sort()).toEqual([".account.lock", "codex"]);
  });

  test("a cancelled Codex sign-in leaves the current login untouched", () => {
    const { root, home, accounts } = workspace();
    const env = fakeCodex(root, home);
    const live = path.join(home, ".codex/auth.json");
    writeJson(live, codexCredential("personal"));
    expect(runWith(env, home, accounts, "save", "codex", "personal").exitCode).toBe(0);

    const result = runWith(env, home, accounts, "login", "codex", "work");
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("failed or was cancelled");
    expect(fs.existsSync(path.join(home, "revoked.log"))).toBe(false);
    expect(readJsonFile(live)).toEqual(codexCredential("personal"));
    expect(fs.existsSync(path.join(accounts, "codex/work.json"))).toBe(false);
    expect(fs.existsSync(path.join(home, "daemon.log"))).toBe(false);
    expect(fs.readdirSync(accounts).sort()).toEqual([".account.lock", "codex"]);
  });

  test.each(["writeFileSync", "renameSync"] as const)("a Codex sign-in that cannot be installed changes nothing (%s)", (operation) => {
    const space = codexWorkspace();
    const before = filesUnder(space.accounts);

    const result = runFailing(operation, space, "login", "codex", "work");
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("ENOSPC");
    expect(readJsonFile(space.live)).toEqual(codexCredential("personal"));
    expect(space.run("current", "codex").stdout.toString()).toBe("personal\n");
    expect(readJsonFile(space.saved("personal"))).toEqual(codexCredential("personal"));
    expect(filesUnder(space.accounts)).toEqual(before);
    expect(fs.readdirSync(path.dirname(space.live))).toEqual(["auth.json"]);
    expect(fs.readFileSync(path.join(space.home, "daemon.log"), "utf8")).toBe("stop locked\nstart locked\n");
  });

  test.each(["writeFileSync", "renameSync"] as const)("a failed switch keeps the live login and active profile together (%s)", (operation) => {
    const space = codexWorkspace();
    writeJson(space.saved("work"), codexCredential("work"));

    expect(runFailing(operation, space, "switch", "codex", "work").exitCode).toBe(1);
    expect(readJsonFile(space.live)).toEqual(codexCredential("personal"));
    expect(space.run("current", "codex").stdout.toString()).toBe("personal\n");

    expect(space.run("switch", "codex", "work").exitCode).toBe(0);
    expect(readJsonFile(space.saved("personal"))).toEqual(codexCredential("personal"));
    expect(readJsonFile(space.saved("work"))).toEqual(codexCredential("work"));
  });

  test.each([
    ["SIGTERM", "wait"],
    ["SIGINT", "wait"],
    ["SIGHUP", "wait"],
    ["SIGTERM", "ignore-term"],
  ] as const)("%s during a Codex sign-in stops it and installs nothing (%s)", async (signal, mode) => {
    const space = codexWorkspace();
    fs.writeFileSync(path.join(space.home, "login-waits"), mode);
    const wrapper = Bun.spawn([script, "login", "codex", "work"], {
      env: { ...process.env, HOME: space.home, ...space.env },
      stdout: "ignore",
      stderr: "pipe",
    });
    const pidFile = path.join(space.home, "login.pid");
    let child = 0;
    try {
      for (let i = 0; i < 200 && !child; i++) {
        await Bun.sleep(20);
        child = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, "utf8")) : 0;
      }
      expect(child).toBeGreaterThan(0);
      wrapper.kill(signal);

      const exitCode = await Promise.race([wrapper.exited, Bun.sleep(6_000).then(() => "still running")]);
      expect(exitCode).toBe(1);
      expect(await new Response(wrapper.stderr).text()).toContain(`stopped by ${signal}`);
      expect(() => process.kill(child, 0)).toThrow();
      expect(readJsonFile(space.live)).toEqual(codexCredential("personal"));
      expect(fs.readdirSync(space.accounts).sort()).toEqual([".account.lock", "codex"]);
      expect(fs.existsSync(space.saved("work"))).toBe(false);
      expect(fs.existsSync(path.join(space.home, "daemon.log"))).toBe(false);
    } finally {
      wrapper.kill("SIGKILL");
      try {
        if (child) process.kill(child, "SIGKILL");
      } catch {}
    }
  }, 15_000);

  test.each(["switch", "login"] as const)("reports a committed %s and a failed daemon restart separately", (command) => {
    const space = codexWorkspace();
    if (command === "switch") writeJson(space.saved("work"), codexCredential("work"));
    fs.writeFileSync(path.join(space.home, "start-fails"), "");

    const result = space.run(command, "codex", "work");
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain(command === "login" ? 'Signed in to Codex as "work"' : 'Switched Codex to "work"');
    expect(result.stderr.toString()).toContain("daemon restart failed");
    expect(result.stderr.toString()).toContain("codex app-server daemon start");
    expect(result.stdout.toString()).not.toContain("restarted");
    expect(readJsonFile(space.live)).toEqual(codexCredential("work"));
    expect(readJsonFile(space.saved("work"))).toEqual(codexCredential("work"));
    expect(space.run("current", "codex").stdout.toString()).toBe("work\n");
  });

  test("cancelling a sign-in while it waits for the lock wins over installation", async () => {
    const space = codexWorkspace();
    const fd = holdAccountLock(space.accounts);
    const legacyLock = path.join(space.accounts, ".lock");
    fs.mkdirSync(legacyLock);
    const marker = path.join(space.root, "lock-waiting");
    const wrapper = instrumentedAccount(space, marker, "login", "codex", "work");
    try {
      await waitFor(() => fs.existsSync(marker));
      wrapper.kill("SIGHUP");
      // Require cancellation to complete before the lock becomes available.
      expect(await Promise.race([wrapper.exited, Bun.sleep(800).then(() => "still waiting")])).toBe(1);
      expect(await new Response(wrapper.stderr).text()).toContain("stopped by SIGHUP");
      expect(readJsonFile(space.live)).toEqual(codexCredential("personal"));
      expect(fs.existsSync(space.saved("work"))).toBe(false);
      expect(daemonLog(space.home)).toBe("");
    } finally {
      wrapper.kill("SIGKILL");
      await wrapper.exited;
      fs.closeSync(fd);
    }
  });

  test("cancelling during daemon shutdown restores the daemon and keeps the old login", async () => {
    const space = codexWorkspace();
    const release = path.join(space.home, "stop-waits");
    fs.writeFileSync(release, "");
    const wrapper = instrumentedAccount(space, "", "login", "codex", "work");
    try {
      await waitFor(() => daemonLog(space.home).includes("stop locked"));
      wrapper.kill("SIGHUP");
      await Bun.sleep(100);
      fs.unlinkSync(release);
      expect(await wrapper.exited).toBe(1);
      expect(await new Response(wrapper.stderr).text()).toContain("stopped by SIGHUP");
      expect(readJsonFile(space.live)).toEqual(codexCredential("personal"));
      expect(fs.existsSync(space.saved("work"))).toBe(false);
      expect(daemonLog(space.home)).toBe("stop locked\nstart locked\n");
    } finally {
      fs.rmSync(release, { force: true });
      wrapper.kill("SIGKILL");
      await wrapper.exited;
    }
  });

  test("daemon status and stop timeouts leave accounts untouched", async () => {
    const space = codexWorkspace();
    fs.writeFileSync(path.join(space.home, "status-times-out"), "");
    fs.writeFileSync(path.join(space.home, "stop-times-out"), "");
    const wrapper = instrumentedAccount(space, "", "login", "codex", "work");

    expect(await wrapper.exited).toBe(1);
    expect(await new Response(wrapper.stderr).text()).toContain("Could not confirm the Codex app-server daemon was stopped");
    expect(daemonLog(space.home)).toBe("stop locked\n");
    expect(readJsonFile(space.live)).toEqual(codexCredential("personal"));
    expect(fs.existsSync(space.saved("work"))).toBe(false);
  });

  test("a daemon already known to be stopped stays stopped after sign-in", () => {
    const space = codexWorkspace();
    fs.writeFileSync(path.join(space.home, "daemon-stopped"), "");

    expect(space.run("login", "codex", "work").exitCode).toBe(0);
    expect(readJsonFile(space.live)).toEqual(codexCredential("work"));
    expect(daemonLog(space.home)).toBe("stop locked\n");
  });

  test("concurrent switches share an atomic lock even with an abandoned legacy lock", async () => {
    const space = codexWorkspace();
    writeJson(space.saved("work"), codexCredential("work"));
    writeJson(space.saved("other"), codexCredential("other"));
    const legacyLock = path.join(space.accounts, ".lock");
    fs.mkdirSync(legacyLock);
    const stale = new Date(Date.now() - 60_000);
    fs.utimesSync(legacyLock, stale, stale);
    let fd: number | undefined = holdAccountLock(space.accounts);
    const markers = ["work", "other"].map((profile) => path.join(space.root, profile + "-waiting"));
    const waiters = ["work", "other"].map((profile, index) =>
      instrumentedAccount(space, markers[index]!, "switch", "codex", profile));
    try {
      await waitFor(() => markers.every((marker) => fs.existsSync(marker)));
      await Bun.sleep(100);
      expect(daemonLog(space.home)).toBe("");
      expect(readJsonFile(space.live)).toEqual(codexCredential("personal"));
      fs.closeSync(fd);
      fd = undefined;

      expect(await Promise.all(waiters.map((waiter) => waiter.exited))).toEqual([0, 0]);
      expect(daemonLog(space.home)).toBe("stop locked\nstart locked\nstop locked\nstart locked\n");
      const active = space.run("current", "codex").stdout.toString().trim();
      expect(["work", "other"]).toContain(active);
      expect(readJsonFile(space.live)).toEqual(readJsonFile(space.saved(active)));
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      for (const waiter of waiters) waiter.kill("SIGKILL");
      await Promise.all(waiters.map((waiter) => waiter.exited));
    }
  });

  test("the panel streams a switch until the CLI reports its result", async () => {
    const service = fs.readFileSync(path.resolve(import.meta.dir,
      "../noctalia/.config/noctalia/local-plugins/agents/service.luau"), "utf8");
    const switchSource = service.split("local function switchAccount(", 2)[1]!.split("\nend", 1)[0]!;
    expect(switchSource).toContain("noctalia.runStream(cmd");
    expect(switchSource).toContain("elseif exitCode == 2");
    const command = switchSource.match(/local cmd = shared\.userCommand\(`([^`]+)`\)/)![1]!
      .replace("{provider}", "codex").replace("{profile}", "work").replaceAll("\\\\", "\\");

    const { root, home } = workspace();
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(root, "ai-account"), `#!/bin/sh
touch "$HOME/switch-started"
while [ ! -f "$HOME/finish-switch" ]; do sleep .02; done
printf 'switched, daemon restart failed\\n' >&2
exit 2
`, { mode: 0o755 });
    const worker = Bun.spawn(["sh", "-c", command], {
      env: { ...process.env, HOME: home, PATH: root + ":" + process.env.PATH },
      stdout: "pipe",
    });
    try {
      await waitFor(() => fs.existsSync(path.join(home, "switch-started")));
      expect(worker.exitCode).toBeNull();
      fs.writeFileSync(path.join(home, "finish-switch"), "");
      expect(await new Response(worker.stdout).text()).toBe("switched, daemon restart failed\n\n__ai_account_exit__=2\n");
      expect(await worker.exited).toBe(0);
    } finally {
      fs.writeFileSync(path.join(home, "finish-switch"), "");
      await worker.exited;
    }
  });

  test("rejects a malformed profile without replacing live credentials", () => {
    const { home, accounts } = workspace();
    const live = path.join(home, ".claude/.credentials.json");
    writeJson(live, claudeCredential("current"));
    writeJson(path.join(accounts, "claude/broken.json"), { nope: true });

    const result = run(home, accounts, "switch", "claude", "broken");
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("not valid for this provider");
    expect(JSON.parse(fs.readFileSync(live, "utf8"))).toEqual(claudeCredential("current"));
  });

  test("shows the active Claude profile in the Claude status line", () => {
    const { home, accounts } = workspace();
    writeJson(path.join(home, ".claude/.credentials.json"), claudeCredential("work"));
    expect(run(home, accounts, "save", "claude", "work").exitCode).toBe(0);

    const result = Bun.spawnSync([claudeStatusline], {
      env: { ...process.env, HOME: home, AI_ACCOUNT_HOME: accounts },
      stdin: new Blob([JSON.stringify({ model: { display_name: "Claude" }, cwd: home })]),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("acct:work");
  });

  test("shows the ai-launch login folder's account over the active profile", () => {
    const { home, accounts } = workspace();
    writeJson(path.join(home, ".claude/.credentials.json"), claudeCredential("personal"));
    expect(run(home, accounts, "save", "claude", "personal").exitCode).toBe(0);
    const statusline = (configDir?: string) => Bun.spawnSync([claudeStatusline], {
      env: { ...process.env, HOME: home, AI_ACCOUNT_HOME: accounts, CLAUDE_CONFIG_DIR: configDir ?? "" },
      stdin: new Blob([JSON.stringify({ model: { display_name: "Claude" }, cwd: home })]),
      stdout: "pipe",
      stderr: "pipe",
    }).stdout.toString();

    expect(statusline(path.join(home, ".local/share/ai-launch/claude-work"))).toContain("acct:work");
    expect(statusline(path.join(home, ".local/share/ai-launch/claude-work") + "/")).toContain("acct:work");
    expect(statusline(path.join(home, ".local/share/ai-launch/claude-alt"))).toContain("acct:alt");
    expect(statusline(path.join(home, ".local/share/ai-launch/claude-sprdh"))).toContain("acct:sprdh");
    expect(statusline(path.join(home, ".local/share/ai-launch/claude-work/nested"))).toContain("acct:personal");
    expect(statusline(path.join(home, "elsewhere/claude-work"))).toContain("acct:personal");
    expect(statusline()).toContain("acct:personal");
    expect(statusline(path.join(home, ".local/share/ai-launch/claude-work-backup"))).toContain("acct:personal");

    // ai-launch resolves a symlinked home, so the status line matches the resolved folder too.
    const linkedHome = `${home}-link`;
    fs.symlinkSync(home, linkedHome);
    const linked = Bun.spawnSync([claudeStatusline], {
      env: { ...process.env, HOME: linkedHome, AI_ACCOUNT_HOME: accounts, CLAUDE_CONFIG_DIR: path.join(home, ".local/share/ai-launch/claude-work") },
      stdin: new Blob([JSON.stringify({ model: { display_name: "Claude" }, cwd: home })]),
      stdout: "pipe",
      stderr: "pipe",
    }).stdout.toString();
    expect(linked).toContain("acct:work");
  });
});

describe("Claude status line cache", () => {
  const status = {
    model: { display_name: "Opus 5.5" },
    context_window: { used_percentage: 38.4 },
    rate_limits: { five_hour: { used_percentage: 61 }, seven_day: { used_percentage: 15 } },
  };

  function statusline(
    { root, home, accounts }: ReturnType<typeof workspace>,
    data: Record<string, unknown>,
    background = true,
  ) {
    fs.mkdirSync(home, { recursive: true });
    // Sourcing lets the test wait for the exporter before it inspects or removes the fixture.
    const command = background ? ["bash", "-c", 'source "$1"; wait', "statusline-test", claudeStatusline] : [claudeStatusline];
    return Bun.spawnSync(command, {
      env: {
        ...process.env, HOME: home, AI_ACCOUNT_HOME: accounts,
        CLAUDE_CONFIG_DIR: path.join(home, ".local/share/ai-launch/claude-personal"),
      },
      stdin: new Blob([JSON.stringify({ cwd: root, ...data })]),
      stdout: "pipe",
      stderr: "pipe",
    });
  }

  test("writes only private header fields and preserves the exact status line", () => {
    const fixture = workspace();
    const before = Date.now();
    const original = statusline(fixture, status, false);
    const cached = statusline(fixture, { ...status, session_id: "session-one", ignored: "unused" });
    expect(cached.exitCode).toBe(0);
    expect(cached.stdout.toString()).toBe(original.stdout.toString());
    expect(cached.stderr.toString()).toBe("");
    const folder = path.join(fixture.home, ".cache/claude-statusline");
    const file = path.join(folder, "session-one.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(data).toEqual({
      model: "Opus 5.5", account: "personal", context: 38.4, fiveHour: 61, sevenDay: 15,
      at: expect.any(Number),
    });
    expect(data.at).toBeGreaterThanOrEqual(before);
    expect(data.at).toBeLessThanOrEqual(Date.now());
    expect(Number.isInteger(data.at)).toBe(true);
    expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  test("atomically replaces a complete snapshot and leaves no temporary file", () => {
    const fixture = workspace();
    const folder = path.join(fixture.home, ".cache/claude-statusline");
    const file = path.join(folder, "session-two.json");
    const original = { model: "Earlier" };
    writeJson(file, original);
    const reader = fs.openSync(file, "r");
    try {
      expect(statusline(fixture, { session_id: "session-two" }).exitCode).toBe(0);
      expect(JSON.parse(fs.readFileSync(reader, "utf8"))).toEqual(original);
      expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
        model: null, account: "personal", context: null, fiveHour: null, sevenDay: null, at: expect.any(Number),
      });
      expect(fs.readdirSync(folder)).toEqual(["session-two.json"]);
    } finally {
      fs.closeSync(reader);
    }
  });

  test("removes snapshots of sessions idle for over a day and keeps recent ones", () => {
    const fixture = workspace();
    const folder = path.join(fixture.home, ".cache/claude-statusline");
    const stale = path.join(folder, "old-session.json");
    const recent = path.join(folder, "recent-session.json");
    writeJson(stale, { model: "Old" });
    writeJson(recent, { model: "Recent" });
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
    fs.utimesSync(stale, twoDaysAgo, twoDaysAgo);
    expect(statusline(fixture, { ...status, session_id: "session-now" }).exitCode).toBe(0);
    expect(fs.readdirSync(folder).sort()).toEqual(["recent-session.json", "session-now.json"]);
  });

  test("refuses a symlinked cache folder and writes nothing through it", () => {
    const fixture = workspace();
    const target = path.join(fixture.root, "elsewhere");
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(path.join(fixture.home, ".cache"), { recursive: true });
    fs.symlinkSync(target, path.join(fixture.home, ".cache/claude-statusline"));
    expect(statusline(fixture, { ...status, session_id: "session-link" }).exitCode).toBe(0);
    expect(fs.readdirSync(target)).toEqual([]);
  });

  test("skips the export when the session ID is missing or unsafe", () => {
    const fixture = workspace();
    expect(statusline(fixture, status).exitCode).toBe(0);
    expect(statusline(fixture, { ...status, session_id: "../../outside" }).exitCode).toBe(0);
    expect(fs.existsSync(path.join(fixture.home, ".cache"))).toBe(false);
  });

  test("prints the normal status line when the cache folder cannot be written", () => {
    const fixture = workspace();
    const blocked = path.join(fixture.home, ".cache/claude-statusline");
    fs.mkdirSync(path.dirname(blocked), { recursive: true });
    fs.writeFileSync(blocked, "a file occupies the cache directory");
    const original = statusline(fixture, status, false);
    const result = statusline(fixture, { ...status, session_id: "session-blocked" });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(original.stdout.toString());
    expect(result.stderr.toString()).toBe("");
    expect(fs.readFileSync(blocked, "utf8")).toBe("a file occupies the cache directory");
  });
});
