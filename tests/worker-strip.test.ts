import { describe, expect, mock, spyOn, test } from "bun:test";
import keys from "../herdr-app/.config/herdr-app/keys.json";
import workspace from "../herdr-app/.config/herdr-app/layouts/workspace.json";
import manifest from "../herdr-app/.config/herdr-app/mods/worker-strip/mod.json";

// The mod runs inside Herdr, so stand in for the modules only Herdr provides.
// Bun shares module mocks across test files, so keep these three lines the same in every mod test.
mock.module("gpui-kit", () => ({ div: () => {}, image: () => {}, PathBuilder: {}, svg: () => {}, View: class {} }));
mock.module("gpui-base", () => ({ h_flex: () => {}, ScrollHandle: class {}, Scrollbar: {}, Textarea: {}, TextareaState: class {}, v_flex: () => {}, v_virtual_list: () => {}, VirtualListScrollHandle: class { static new() { return new this(); } } }));
mock.module("herdr", () => ({ checking() {}, closeOverlay() {}, exec() {}, focused() {}, home() {}, layout() {}, nextCommand() {}, panes() {}, props() {}, readTextFile() {}, run() {}, settings() {}, spaces() {}, theme() {}, watchFolder() {}, window() {} }));

const strip = await import("../herdr-app/.config/herdr-app/mods/worker-strip/main.js");
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });

test("toggles the hidden strip under the terminals and beside the board", () => {
  expect(keys.global["ctrl-shift-u"]).toBe("layout.toggle:strip");
  expect(keys.global["ctrl-b u"]).toBe("layout.toggle:strip");
  expect(keys.terminal["ctrl-b u"]).toBe("layout.toggle:strip");
  const work = workspace.children.find(({ id }) => id === "work");
  const body = work?.children?.find(({ id }) => id === "work-body");
  const sheet = body?.children?.find(({ id }) => id === "sheet");
  const terminalArea = sheet?.children?.find(({ id }) => id === "terminal-area");
  expect(terminalArea).toMatchObject({
    type: "column",
    children: [
      { id: "main", content: { tab: "active" } },
      { id: "strip", hidden: true, size: { px: 32 }, content: { mod: "worker-strip" } },
    ],
  });
  expect(sheet?.children?.at(-1)?.id).toBe("board");
  expect(manifest).toMatchObject({ place: "none", focusable: true });
  expect(strip.stripVisible(workspace, true)).toBe(false);
});

test("polls only with the strip and window shown", async () => {
  const shown = { id: "root", children: [{ id: "strip" }] };
  expect(strip.stripVisible(shown, true)).toBe(true);
  expect(strip.stripVisible(shown, false)).toBe(false);
  expect(strip.stripVisible({ ...shown, hidden: true }, true)).toBe(false);
  expect(strip.stripVisible({ id: "root", children: [{ id: "strip", hidden: true }] }, true)).toBe(false);

  let visible = true;
  const exec = mock(async () => {
    visible = false; // The row was hidden while hc ls was in flight.
    return ok(JSON.stringify({ terminals: [{ address: "t2", state: "live", agent: "codex" }] }));
  });
  expect(await strip.loadWorkers({ exec, space: "s1", isCurrent: () => visible }))
    .toEqual({ workers: [], errors: [] });
  expect(exec).toHaveBeenCalledTimes(1);
});

test("resizes at worker-count transitions while respecting manual heights and hides", async () => {
  const herdr = await import("herdr");
  const block = { id: "strip", size: { px: 210 }, hidden: false };
  let haveWorker = false;
  let hideDuringPoll = false;
  let listingFails = false;
  const worker = {
    address: "t2", state: "live", agent: "codex", parent: "t1", labels: { "herdr.space": "s1" },
  };
  const run = spyOn(herdr, "run").mockImplementation((_, { px }) => {
    block.size = { px };
  });
  const spies = [
    run,
    spyOn(herdr, "layout").mockReturnValue({ id: "root", children: [block] }),
    spyOn(herdr, "window").mockReturnValue({ visible: true }),
    spyOn(herdr, "focused").mockReturnValue({ space: "s1" }),
    spyOn(herdr, "exec").mockImplementation(async (_, [command]) => {
      if (command === "get") return ok(JSON.stringify(worker));
      if (listingFails) return { code: 1, stdout: "", stderr: "core unavailable" };
      if (hideDuringPoll) block.hidden = true;
      return ok(JSON.stringify({ terminals: haveWorker ? [worker] : [] }));
    }),
  ];
  try {
    const view = new strip.default();
    Object.assign(view, { workerSpace: "s1", stripHasWorkers: null, tabsScroll: { scroll_to_item() {} }, refreshPreview() {} });
    const cx = { notify() {} };
    const refresh = () => {
      let pending: Promise<void> | undefined;
      view.refreshWorkers({ spawn: (task: (cx: { notify(): void }) => Promise<void>) => { pending = task(cx); } });
      return pending;
    };

    await refresh();
    expect(run).not.toHaveBeenCalled();
    expect(block.size.px).toBe(210);
    block.size.px = 70;
    await refresh();
    expect(run).not.toHaveBeenCalled();
    expect(block.size.px).toBe(70);

    haveWorker = true;
    hideDuringPoll = true;
    await refresh();
    expect(run).not.toHaveBeenCalled();
    expect(block.hidden).toBe(true);

    block.hidden = false;
    hideDuringPoll = false;
    await refresh();
    expect(run).toHaveBeenLastCalledWith("layout.resize", { id: "strip", px: 150 });
    block.size.px = 210;
    await refresh();
    expect(run).toHaveBeenCalledTimes(1);
    expect(block.size.px).toBe(210);

    listingFails = true;
    await refresh();
    expect(view.workerError).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    listingFails = false;
    await refresh();
    expect(view.workerError).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(block.size.px).toBe(210);

    haveWorker = false;
    await refresh();
    expect(run).toHaveBeenLastCalledWith("layout.resize", { id: "strip", px: 32 });
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

test.each([
  [210, true, []],
  [150, false, [["layout.resize", { id: "strip", px: 32 }]]],
  [150, true, []],
  [32, true, [["layout.resize", { id: "strip", px: 150 }]]],
] as const)("starts a shown strip at %i px with workers present: %s", async (px, hasWorkers, calls) => {
  const herdr = await import("herdr");
  const run = spyOn(herdr, "run").mockImplementation(() => {});
  const spies = [
    run,
    spyOn(herdr, "layout").mockReturnValue({ id: "strip", size: { px } }),
    spyOn(herdr, "window").mockReturnValue({ visible: true }),
  ];
  try {
    const view = new strip.default();
    view.stripHasWorkers = null;
    view.resizeStrip(hasWorkers);
    expect(run.mock.calls).toEqual(calls);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

test("makes the strip draggable against the terminals", () => {
  const work = workspace.children.find(({ id }) => id === "work");
  const body = work?.children?.find(({ id }) => id === "work-body");
  const sheet = body?.children?.find(({ id }) => id === "sheet");
  const terminalArea = sheet?.children?.find(({ id }) => id === "terminal-area");
  expect(terminalArea?.resizable).toBe(true);
  expect(terminalArea?.children?.find(({ id }) => id === "strip")).toMatchObject({ min: 32, max: 480 });
});

test("reads enough terminal output for the requested preview lines", async () => {
  const screen = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
  expect(strip.previewLines(screen, undefined, 3).map(({ text }) => text)).toEqual(["line 28", "line 29", "line 30"]);
  const exec = mock(async () => ok(screen));
  const { lines } = await strip.loadPreview(exec, "t2", undefined, 10);
  expect(exec.mock.calls[0][1]).toEqual(["read", "t2", "--lines", "20"]);
  expect(lines).toHaveLength(10);
});

test("reads 160 lines by default and keeps up to 80 nonblank terminal lines", async () => {
  const output = Array.from({ length: 90 }, (_, i) => `line ${i + 1}`);
  const screen = output.map((line, i) => i % 3 === 0 ? "\n" + line : line).join("\n");
  const exec = mock(async () => ok(screen));
  const { lines } = await strip.loadPreview(exec, "t2");
  expect(exec.mock.calls[0][1]).toEqual(["read", "t2", "--lines", "160"]);
  expect(lines.map(({ text }) => text)).toEqual(output.slice(-80));
});

describe("preview rows", () => {
  // The measured rows area leaves 78 px for text after the line number.
  const width = 98;

  test("keeps a short line in one numbered row", () => {
    const lines = [{ number: 3, text: "short" }];
    expect(strip.previewRows(lines, width)).toEqual(lines);
  });

  test("wraps at a space in the last third and numbers only the first row", () => {
    expect(strip.previewRows([{ number: 3, text: "alpha go beta gamma" }], width)).toEqual([
      { number: 3, text: "alpha go" },
      { number: null, text: "beta gamma" },
    ]);
  });

  test("hard-breaks a long line without spaces or with only an early space", () => {
    expect(strip.previewRows([{ number: 3, text: "abcdefghijkl" }], width)).toEqual([
      { number: 3, text: "abcdefghij" },
      { number: null, text: "kl" },
    ]);
    expect(strip.previewRows([{ number: 4, text: "hi abcdefghi" }], width)).toEqual([
      { number: 4, text: "hi abcdefg" },
      { number: null, text: "hi" },
    ]);
  });

  test("keeps the newest 80 rows after wrapping", () => {
    const older = Array.from({ length: 78 }, (_, index) => ({ number: index + 1, text: "older" }));
    const lines = [
      ...older,
      { number: 79, text: "alpha go beta gamma" },
      { number: 80, text: "newest" },
    ];
    expect(strip.previewRows(lines, width)).toEqual([
      ...older.slice(1),
      { number: 79, text: "alpha go" },
      { number: null, text: "beta gamma" },
      { number: 80, text: "newest" },
    ]);
  });

  test("uses a conservative text width for wrapping", () => {
    expect(strip.previewRows([{ number: 1, text: "abcdefghij" }], width - 1)).toEqual([
      { number: 1, text: "abcdefghi" },
      { number: null, text: "j" },
    ]);
  });
});

test("rewraps on width changes without refreshing the terminal read", () => {
  const view = new strip.default();
  const refreshPreview = mock(() => {});
  const notify = mock(() => {});
  Object.assign(view, { refreshPreview, previewWidth: 120 });
  const widerSize = { width: 200, height: 96 };
  view.previewSized(widerSize, { notify });
  expect(view.previewWidth).toBe(200);
  expect(notify).toHaveBeenCalledTimes(1);
  const tallerSize = { ...widerSize, height: 256 };
  view.previewSized(tallerSize, { notify });
  expect(notify).toHaveBeenCalledTimes(1);
  expect(refreshPreview).not.toHaveBeenCalled();
});

test("converts measured preview width to layout units at non-default zoom", async () => {
  const herdr = await import("herdr");
  const settings = spyOn(herdr, "settings").mockReturnValue({ zoom: 1.5 });
  try {
    const view = new strip.default();
    view.previewSized({ width: 147 }, { notify() {} });
    expect(view.previewWidth).toBe(98);
  } finally {
    settings.mockRestore();
  }
});

test("restores the height the user dragged to when workers reappear", async () => {
  const herdr = await import("herdr");
  const block = { id: "strip", size: { px: 150 }, hidden: false };
  const run = spyOn(herdr, "run").mockImplementation((_, { px }) => {
    block.size = { px };
  });
  const spies = [
    run,
    spyOn(herdr, "layout").mockReturnValue({ id: "root", children: [block] }),
    spyOn(herdr, "window").mockReturnValue({ visible: true }),
  ];
  try {
    const view = new strip.default();
    view.stripHasWorkers = null;
    view.resizeStrip(true);
    expect(run).not.toHaveBeenCalled();
    view.rememberHeight(260); // The user drags the strip taller.
    expect(view.userHeight).toBe(260);
    view.resizeStrip(false);
    expect(run).toHaveBeenLastCalledWith("layout.resize", { id: "strip", px: 32 });
    view.rememberHeight(32); // The compact size is not remembered.
    expect(view.userHeight).toBe(260);
    view.resizeStrip(true);
    expect(run).toHaveBeenLastCalledWith("layout.resize", { id: "strip", px: 260 });
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

test("stopping cancels the timer and invalidates both requests", () => {
  const view = new strip.default();
  const cancel = mock(() => {});
  Object.assign(view, { timer: { cancel }, workerRequest: {}, previewRequest: {} });
  view.stop();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(view.timer).toBeNull();
  expect(view.workerRequest).toBeNull();
  expect(view.previewRequest).toBeNull();
});

describe("worker tabs", () => {
  test("matches the board workers and order in the focused space", async () => {
    const details = {
      t1: { agent: "claude", brief: "coordinator" },
      t2: { agent: "codex", parent: "t1", status: "working" },
      t3: { agent: "claude-code", parent: "t1", status: "working", template: "reviewer-claude" },
      t4: { agent: "cmd", brief: "docs", status: "done", name: "docs" },
      t5: { agent: "agy", parent: "t1", status: "blocked" },
      t6: { agent: "bash", parent: "t1", status: "working" },
      t7: { agent: "codex", parent: "t1", status: "working", space: "s2" },
      t8: { agent: "claude", status: "working" },
      t9: { agent: "codex", parent: "t1", status: "error" },
      t10: { agent: "codex", parent: "t1", state: "finished" },
    };
    const terminals = Object.entries(details).map(([address, row]) => ({
      address, state: "state" in row ? row.state : "live", agent: row.agent,
      status: "status" in row ? row.status : null,
    }));
    const exec = mock(async (_command: string, [subcommand, address]: string[]) => {
      if (subcommand === "ls") return ok(JSON.stringify({ terminals }));
      const row = details[address as keyof typeof details];
      const labels = { "herdr.space": "space" in row ? row.space : "s1", brief: "brief" in row ? row.brief : null };
      return ok(JSON.stringify({ ...row, address, labels, status: "status" in row ? { state: row.status } : null }));
    });

    const { workers, errors } = await strip.loadWorkers({ exec, space: "s1" });
    expect(errors).toEqual([]);
    expect(workers.map((worker) => worker.name || worker.address)).toEqual(["t5", "t9", "t2", "t3", "docs"]);
    expect(workers.map(strip.workerDisplayState)).toEqual(["blocked", "error", "working", "reviewing", "done"]);
    expect(exec.mock.calls.map(([, args]) => args).flat()).not.toContain("t6");
    expect(exec.mock.calls.map(([, args]) => args).flat()).not.toContain("t10");
  });

  test("uses theme tones for worker states", () => {
    const theme = { blocked: "red", working: "amber", ansi5: "lilac", done: "green", dim: "grey" };
    const states = ["blocked", "error", "working", "reviewing", "done", "merged", "idle"];
    expect(states.map((state) => strip.workerColor(theme, state)))
      .toEqual(["red", "red", "amber", "lilac", "green", "green", "grey"]);
  });

  test("includes an hc run worker in a listed worktree without a space label", async () => {
    const main = "/home/me/repos/dotfiles";
    const tree = "/home/me/.herdr/worktrees/dotfiles/board-fixes";
    const terminals = [
      { address: "t2", cwd: tree },
      { address: "t3", cwd: main },
      { address: "t4", cwd: "/outside", foreground: { cwd: `${tree}/src` } },
      { address: "t5", cwd: `${tree}-other` },
      { address: "t6", cwd: "/outside", labels: { brief: "other", "herdr.space": "sp1" } },
      { address: "t7", cwd: tree, labels: { brief: "other-space", "herdr.space": "sp2" } },
    ].map((terminal) => ({
      state: "live", agent: "codex", where: "dotfiles / 1",
      labels: { brief: "board-fixes", pool: "codex-work", where: "dotfiles / 1" },
      ...terminal,
    }));
    const exec = async (_command: string, [subcommand, address]: string[]) => {
      if (subcommand === "rev-parse") return ok(`${main}/.git\n`);
      if (subcommand === "worktree") return ok(`worktree ${main}\0\0worktree ${tree}\0\0`);
      if (subcommand === "ls") return ok(JSON.stringify({ terminals }));
      return ok(JSON.stringify(terminals.find((terminal) => terminal.address === address)));
    };
    const result = await strip.loadWorkers({ exec, space: "sp1", cwd: tree });
    expect(result.errors).toEqual([]);
    expect(result.workers.map(({ address }) => address)).toEqual(["t2", "t3", "t4", "t6"]);
  });

  test("reuses the worktree list across folders in the same repo until it expires", async () => {
    const main = "/home/me/repos/dotfiles";
    const tree = "/home/me/.herdr/worktrees/dotfiles/board-fixes";
    const terminal = { address: "t2", cwd: tree, agent: "codex", state: "live", labels: { brief: "board-fixes" } };
    let exists = true;
    const exec = mock(async (_command: string, [subcommand]: string[]) => {
      if (subcommand === "rev-parse") return ok(`${main}/.git\n`);
      if (subcommand === "worktree") return ok(`worktree ${main}\0\0` + (exists ? `worktree ${tree}\0\0` : ""));
      if (subcommand === "ls") return ok(JSON.stringify({ terminals: [terminal] }));
      return ok(JSON.stringify(terminal));
    });
    const repoCache = { roots: new Map(), paths: new Map() };
    const poll = (now: number, cwd = main) => strip.loadWorkers({ exec, space: "sp1", cwd, repoCache, now });
    const reads = (subcommand: string) => exec.mock.calls.filter(([, args]) => args[0] === subcommand).length;

    expect((await poll(100_000)).workers).toHaveLength(1);
    expect((await poll(103_000)).workers).toHaveLength(1);
    expect(reads("rev-parse")).toBe(1);
    expect((await poll(106_000, `${tree}/src`)).workers).toHaveLength(1);
    expect(reads("worktree")).toBe(1);

    exists = false;
    expect((await poll(112_000)).workers).toEqual([]);
    expect(reads("worktree")).toBe(2);
  });
});

describe("worker preview", () => {
  test("uses the pool, hc turn, and worktree folder in the header", () => {
    const info = strip.parseHcGet(JSON.stringify({
      address: "t2", labels: { pool: "codex-work" }, turn: 4,
      foreground: { cwd: "/home/me/.herdr/worktrees/repo/launcher-core/subfolder" },
    }));
    expect(strip.previewHeader({ ...info, cwd: "/home/me/.herdr/worktrees/repo/launcher-core" }))
      .toBe("codex work · turn 4 · wt/launcher-core");
    expect(strip.previewHeader({ pool: "agy", turn: 0, cwd: "C:\\worktrees\\repo\\ui-check\\" }))
      .toBe("agy · turn 0 · wt/ui-check");
    expect(strip.previewHeader({ pool: null, turn: null, cwd: null })).toBe("");
    // The main checkout is not a worktree, and a subfolder still names its worktree.
    expect(strip.previewHeader({ pool: "codex-personal", turn: 3, cwd: "/home/me/dev/dotfiles" }))
      .toBe("codex personal · turn 3 · dotfiles");
    expect(strip.workerPlace("/home/me/.herdr/worktrees/repo/launcher-core/src/lib")).toBe("wt/launcher-core");
    expect(strip.workerPlace("/home/me/.herdr/worktrees/repo")).toBe("repo");
    // A repo named "worktrees" must not move the worktree root.
    expect(strip.workerPlace("/home/me/.herdr/worktrees/worktrees/strip-preview/")).toBe("wt/strip-preview");
    expect(strip.workerPlace("/home/me/.herdr/worktrees/worktrees/strip-preview/src/lib")).toBe("wt/strip-preview");
    expect(strip.workerPlace("C:\\Users\\me\\.herdr\\worktrees\\worktrees\\ui-check\\src")).toBe("wt/ui-check");
  });

  test("strips control sequences and numbers preview lines, keeping a prompt intact", async () => {
    const text = "discarded\r\n\x1b[32mWorking\x1b[0m\r\n\r\n" +
      "\x1b]8;;https://example.test\x1b\\Docs\x1b]8;;\x07\r\n" +
      "\x1bPmetadata\x1b\\Do you trust the contents of this project?\r\n" +
      "  \x9b33m❯ Yes, I trust this folder\x9b0m\r\n  No, exit\r\n\r\n";
    const exec = mock(async () => ok(text));

    expect(await strip.loadPreview(exec, "remote/t4")).toEqual({ error: false, lines: [
      { number: 1, text: "discarded" },
      { number: 2, text: "Working" },
      { number: 3, text: "Docs" },
      { number: 4, text: "Do you trust the contents of this project?" },
      { number: 5, text: "  ❯ Yes, I trust this folder" },
      { number: 6, text: "  No, exit" },
    ] });
    expect(exec).toHaveBeenCalledWith("hc", ["read", "remote/t4", "--lines", "160"], { timeout: 2500 });
  });

  test("keeps the last progress update and strips stray terminal controls", () => {
    const output = "Waiting\r\n\x1b[2K0%\r50%\r\x1b[32m100%\x1b[0m\tcomplete\b\x07\x00\x0b\x0c\x1f\r\nNext";
    expect(strip.stripAnsi(output)).toBe("Waiting\n100%\tcomplete\nNext");
    expect(strip.previewLines(output)).toEqual([
      { number: 1, text: "Waiting" },
      { number: 2, text: "100%\tcomplete" },
      { number: 3, text: "Next" },
    ]);
  });

  // Excerpts from hc read on live Claude Code, Codex, and Command Code terminals.
  test.each([
    {
      name: "Claude Code",
      earlier: [
        "─".repeat(106),
        "❯ trusted the folder, agy is running now",
        "✻ Churned for 4s · done 2:22 PM",
      ],
      output: [
        "  Ran 3 shell commands",
        "  shows it as working.",
        "  Two things I'll record from this pilot:",
        "  - With agy, hc run has to send the task only after the trust prompt is answered.",
        "    still stops on any prompt.",
        "✻ Baked for 41s · done 2:23 PM · 1 shell still running",
      ],
      footer: [
        "─".repeat(68) + " agentic setup with space coordinators on Herdr Core ─",
        "❯\u00a0what's pending now?",
        "─".repeat(106),
        "  Opus 5.5 | acct:personal | dotfiles | main | ctx █████░░░░░ 52% | 5h ██████░░░░ 61% | 7d ██████░░░░ 55%",
        "  ⏵⏵ auto mode on · 1 shell · ⧉ Agentic setup map · ↓ to manage",
        "[hc] only its screen: it is working; read again once it stops for its history",
      ],
    },
    {
      name: "Codex",
      earlier: [],
      output: [
        "    + Show details",
        "    ▸ Ran 4 commands",
        "• Testing notice stripping (3m 22s • esc to interrupt)",
      ],
      footer: [
        "⚠ 5h limit: 48% left · resets at 3:55 PM · /status".padStart(200),
        "› Ask Codex to do anything",
        "  board-gaps · fix/board-gaps · GPT-6.2-Sol high · Context 13% used · 63.7K used · 5h 48% left · weekly 63% left",
        "  ← for agents · ? for shortcuts" + "⚠ 2 warnings · f2 to view".padStart(168),
        "[hc] only its screen: it is working; read again once it stops for its history",
      ],
    },
    {
      name: "Command Code",
      earlier: [],
      output: [
        " │ tests/noctalia_media_test.py | 245 +++++++++++++++++++++++++++++++++++++++++++",
        " └  ... +1 lines [ctrl+o to expand]",
        "⠶ All checks pass. Let me do a final review of the complete test file to make sure it's clean, then commit item 1.",
        " READ  [tests/noctalia_media_test.py] 245 lines",
        "✻ Thinking… (5 lines) [ctrl+o to expand]",
        " ○ Researching…  esc to interrupt • 6m 54s • ↓ 43.5k",
      ],
      footer: [
        "─".repeat(200),
        "❯ Ask your question...",
        "─".repeat(200),
        "  » permission bypass on [shift+tab]",
        "  ? for shortcuts · taste on",
      ],
    },
  ])("shows $name output above the last input box", async ({ earlier, output, footer }) => {
    const screen = [...earlier, ...output, "", ...footer].join("\n");
    expect(await strip.loadPreview(async () => ok(screen), "t2", undefined, output.length)).toEqual({
      error: false,
      lines: output.map((text, index) => ({ number: index + 1, text })),
    });
  });

  test("keeps a plain shell prompt and drops interleaved Herdr notices", () => {
    const screen = [
      "❯ lg", "~/dev/github.com/mshiyaf/dotfiles main",
      "[hc] incomplete history", "[hc] restarted the task",
      "[hc] only its screen: it is blocked; read again once it stops for its history",
      "❯",
    ].join("\n");
    expect(strip.previewLines(screen).map(({ text }) => text)).toEqual([
      "❯ lg", "~/dev/github.com/mshiyaf/dotfiles main", "[hc] restarted the task", "❯",
    ]);
  });

  test.each([
    {
      name: "Codex draft with no shortcuts hint",
      agent: "codex",
      footer: [
        "⚠ 5h limit: 40% left · resets at 3:55 PM · /status",
        "› Can you check the second item",
        "  after the tests finish?",
        "  board-agy-quota · feat/board-agy-quota · GPT-6.2-Sol high · Context 17% used",
      ],
    },
    { name: "Codex draft with all hints hidden", agent: "codex", footer: ["› Can you check the second item?"] },
    {
      name: "Command Code prompt with an unindented status line",
      agent: "command-code",
      footer: ["─".repeat(70), "› Ask your question...", "Context 17% used", "? for shortcuts"],
    },
    {
      name: "Claude Code Bash mode",
      agent: "claude-code",
      footer: ["─".repeat(70), "!git status", "─".repeat(70), "  ! bash mode"],
    },
    {
      // https://code.claude.com/docs/en/permissions#permission-system
      name: "Claude Code permission dialog",
      agent: "claude-code",
      footer: [
        "─".repeat(70), " Bash command", "   npm test", " This command requires approval",
        " Do you want to proceed?", " ❯ 1. Yes", "   2. No", " Esc to cancel · Tab to amend",
      ],
    },
  ])("keeps worker output above a $name", async ({ agent, footer }) => {
    const output = "● I checked the focused tests.";
    const read = async () => ok([output, ...footer].join("\n"));
    expect(await strip.loadPreview(read, "t2", agent)).toEqual({
      error: false, lines: [{ number: 1, text: output }],
    });
  });

  test.each([
    {
      name: "an approval overlay",
      // https://github.com/openai/codex/issues/11583
      output: [
        "• Checking the strip.",
        "  Would you like to run the following command?",
        "  $ bun test",
        "› 1. Yes, proceed (y)",
        "  2. No, and tell Codex what to do differently (esc)",
        "  Press enter to confirm or esc to cancel",
      ],
    },
    {
      name: "a selection overlay with the cursor on the last option",
      output: ["• Checking the strip.", "Select a model", "  esc to go back", "› 1. GPT-6.2"],
    },
    { name: "only transcript output", output: ["• Checking the strip.", "  Running the focused tests."] },
  ])("keeps Codex output after a past message with $name", async ({ output }) => {
    const history = "› Check whether the strip opens";
    const read = async () => ok([history, "", ...output].join("\n"));
    const preview = await strip.loadPreview(read, "t2", "codex");
    expect(preview.lines.map(({ text }) => text)).toEqual([history, ...output]);
  });

  test("squeezes Codex right-aligned warning padding and long space runs", () => {
    const warning = "⚠ weekly limit: 16% left · resets at 1:30 PM on 10 Dec · /status";
    const screen = [
      "• Working (3m 12s • esc to interrupt)",
      "",
      " ".repeat(135) + warning + "   ",
      "› Improve documentation in @filename",
      "  gpt-6.2 high · Context 17% used",
      "  ? for shortcuts",
    ].join("\n");
    expect(strip.previewLines(screen, "codex").map(({ text }) => text)).toEqual([
      "• Working (3m 12s • esc to interrupt)",
      warning,
    ]);
    expect(strip.previewLines("      deep   indent\nname     value  ").map(({ text }) => text))
      .toEqual(["    deep  indent", "name  value"]);
  });

  test("shortens box-drawing rules before they can wrap into extra rows", () => {
    const piStatus = "── ⋮ Working " + "─".repeat(180);
    const screen = [
      piStatus,
      "═".repeat(9) + " heading " + "━".repeat(8),
      "┌" + "┄╍".repeat(9) + "┐",
    ].join("\n");
    const lines = strip.previewLines(screen);
    expect(lines.map(({ text }) => text)).toEqual([
      "── ⋮ Working " + "─".repeat(8),
      "═".repeat(8) + " heading " + "━".repeat(8),
      "┌" + "┄╍".repeat(4) + "┐",
    ]);
    expect(strip.previewRows(lines, 260)).toEqual(lines);
  });

  test("recognizes the ASCII input prompt below a rule", () => {
    const screen = "Worker output\n────────────────────\n> Ask your question...\nA keyboard hint";
    expect(strip.previewLines(screen)).toEqual([{ number: 1, text: "Worker output" }]);
  });

  test("distinguishes an empty preview from a failed read", async () => {
    expect(strip.previewLines("\x1b[0m\n  \n")).toEqual([]);
    expect(await strip.loadPreview(async () => ({ code: 1, stderr: "gone", stdout: "" }), "t2"))
      .toEqual({ error: true, lines: [] });
  });
});

test("focuses an existing worker pane or opens a temporary peek", async () => {
  const herdr = await import("herdr");
  const panes = spyOn(herdr, "panes").mockReturnValue([{ pane: "p2", terminal: "t2" }]);
  const run = spyOn(herdr, "run");
  try {
    const view = new strip.default();
    Object.assign(view, { workers: [{ address: "t2" }, { address: "t3" }] });

    view.open("t2");
    view.open("t3");

    expect(run.mock.calls).toEqual([
      ["pane.focus", { pane: "p2" }],
      ["terminal.peek", { terminal: "t3" }],
    ]);
  } finally {
    panes.mockRestore();
    run.mockRestore();
  }
});

test("cycles tabs in both directions and opens only on Enter release", () => {
  const view = new strip.default();
  const open = mock(() => {});
  const stop_propagation = mock(() => {});
  const cx = { stop_propagation, notify() {} };
  Object.assign(view, {
    workers: [{ address: "t2" }, { address: "t3" }],
    selected: "t2",
    tabsScroll: { scroll_to_item() {} },
    refreshPreview() {},
    open,
  });

  view.keyDown({ key: "tab", keystroke: "shift-tab" }, cx);
  expect(view.selected).toBe("t3");
  view.keyDown({ key: "tab", keystroke: "tab", is_held: true }, cx);
  expect(view.selected).toBe("t3");
  view.keyDown({ key: "tab", keystroke: "tab" }, cx);
  expect(view.selected).toBe("t2");
  view.keyDown({ key: "enter", keystroke: "enter" }, cx);
  view.keyDown({ key: "enter", keystroke: "enter", is_held: true }, cx);
  expect(open).not.toHaveBeenCalled();
  view.keyUp({ key: "enter", keystroke: "enter" }, cx);
  expect(open).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledWith("t2");
  view.keyDown({ key: "tab", keystroke: "ctrl-tab" }, cx);
  expect(stop_propagation).toHaveBeenCalledTimes(6);
});

test("hides on the first Escape press and cancels an armed Enter", async () => {
  const herdr = await import("herdr");
  const run = spyOn(herdr, "run");
  try {
    const view = new strip.default();
    const cancel = mock(() => {});
    const open = mock(() => {});
    const stop_propagation = mock(() => {});
    const cx = { stop_propagation };
    const escape = { key: "escape", keystroke: "escape" };
    const enter = { key: "enter", keystroke: "enter" };
    Object.assign(view, { selected: "t2", timer: { cancel }, open });

    view.keyDown(enter, cx);
    view.keyDown({ ...escape, is_held: true }, cx);
    expect(run).not.toHaveBeenCalled();

    view.keyDown(escape, cx);
    expect(run.mock.calls).toEqual([["layout.hide", { id: "strip" }]]);
    expect(cancel).toHaveBeenCalledTimes(1);

    view.keyUp(escape, cx);
    view.keyUp(enter, cx);
    expect(run).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    expect(stop_propagation).toHaveBeenCalledTimes(5);
  } finally {
    run.mockRestore();
  }
});

describe("spaces on another machine", () => {
  const terminals = [
    { address: "t2", state: "live", agent: "codex", cwd: "/repo" },
    { address: "t3", state: "live", agent: "claude", cwd: "/elsewhere" },
    { address: "vps/t2", state: "live", agent: "codex", cwd: "/repo" },
    { address: "vps/t3", state: "live", agent: "claude", cwd: "/elsewhere" },
  ];
  const details: Record<string, object> = {
    t2: { address: "t2", parent: "t1", status: { state: "working" } },
    t3: { address: "t3", parent: "t1", labels: { "herdr.space": "sp1" }, status: { state: "idle" } },
    "vps/t2": { address: "vps/t2", parent: "vps/t1", status: { state: "working" } },
    "vps/t3": { address: "vps/t3", parent: "vps/t1", labels: { "herdr.space": "sp1" }, status: { state: "idle" } },
  };
  const makeExec = () => mock(async (command: string, args: string[], _options?: { on?: string }) => {
    if (command === "git") return ok(args[0] === "rev-parse" ? "/repo/.git\n" : "worktree /repo\0");
    return ok(JSON.stringify(args[0] === "ls" ? { terminals } : details[args[1]]));
  });

  test("reads the space's machine and returns addresses this window can open", async () => {
    const exec = makeExec();
    const { workers, errors } = await strip.loadWorkers({ exec, space: "vps/sp1", cwd: "/repo" });
    expect(errors).toEqual([]);
    expect(workers.map(({ address }: { address: string }) => address)).toEqual(["vps/t2", "vps/t3"]);
    const on = (hc: boolean) => exec.mock.calls.filter(([command]) => (command === "hc") === hc).map(([, , options]) => options?.on);
    expect(new Set(on(false))).toEqual(new Set(["vps"]));
    expect(new Set(on(true))).toEqual(new Set([undefined])); // remote commands are limited, hc get is not
    expect(exec.mock.calls.some(([, args]) => args[1] === "t2")).toBe(false);
  });

  test("leaves a connected machine's workers out of a local space with the same folder", async () => {
    const exec = makeExec();
    const { workers } = await strip.loadWorkers({ exec, space: "sp1", cwd: "/repo" });
    expect(workers.map(({ address }: { address: string }) => address)).toEqual(["t2", "t3"]);
    expect(exec.mock.calls.some(([, , options]) => options && "on" in options)).toBe(false);
    expect(exec.mock.calls.some(([, args]) => args[1]?.startsWith("vps/"))).toBe(false);
  });
});
