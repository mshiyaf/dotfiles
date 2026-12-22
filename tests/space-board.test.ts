import { describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import keys from "../herdr-app/.config/herdr-app/keys.json";
import workspace from "../herdr-app/.config/herdr-app/layouts/workspace.json";
import manifest from "../herdr-app/.config/herdr-app/mods/space-board/mod.json";

// The mod runs inside Herdr, so stand in for the modules only Herdr provides.
// Bun shares module mocks across test files, so keep their exports compatible.
mock.module("gpui-kit", () => ({ div: () => {}, image: () => {}, PathBuilder: {}, svg: () => {}, View: class {} }));
mock.module("gpui-base", () => ({ h_flex: () => {}, ScrollHandle: class {}, Scrollbar: {}, Textarea: {}, TextareaState: class {}, v_flex: () => {}, v_virtual_list: () => {}, VirtualListScrollHandle: class { static new() { return new this(); } } }));
mock.module("herdr", () => ({ checking() {}, closeOverlay() {}, exec() {}, focused() {}, home() {}, layout() {}, nextCommand() {}, panes() {}, props() {}, readTextFile() {}, run() {}, settings() {}, spaces() {}, theme() { return {}; }, watchFolder() {}, window() {} }));

const data = await import("../herdr-app/.config/herdr-app/mods/space-board/main.js");

async function renderSections(board: InstanceType<typeof data.default>) {
  const box = {
    id() { return this; }, size_full() { return this; }, min_h() { return this; }, min_w() { return this; },
    bg() { return this; }, text_size() { return this; }, text_color() { return this; },
    track_focus() { return this; }, on_key_down() { return this; }, on_key_up() { return this; },
    child() { return this; }, h() { return this; }, px() { return this; },
    flex_none() { return this; }, items_center() { return this; }, justify_between() { return this; },
    on_click() { return this; }, font_semibold() { return this; }, flex_1() { return this; },
    overflow_y_scrollbar() { return this; }, track_scroll() { return this; }, children() { return this; },
  };
  const base = await import("gpui-base");
  const spies = [
    spyOn(base, "h_flex").mockReturnValue(box),
    spyOn(base, "v_flex").mockReturnValue(box),
    spyOn(await import("gpui-kit"), "div").mockReturnValue(box),
  ];
  const sections = new Map<string, { rows: unknown[]; detail?: string }>();
  Object.assign(board, {
    tasks: [], workers: { rows: [] }, briefs: { rows: [] }, allWorkers: [], selected: null,
    machineRows: () => [], current: () => null, stateNote: () => null,
    mono: (value: unknown) => value, divider: () => box, note: (_theme: unknown, value: string) => value,
    poolRow: (_theme: unknown, pool: unknown) => pool, queueRow: (_theme: unknown, row: unknown) => row,
    section(_theme: unknown, title: string, rows: unknown[], options?: { detail?: string }) {
      sections.set(title, { rows, detail: options?.detail });
      return [];
    },
  });
  try {
    board.render({});
    return sections;
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

test("polls only for a shown board in a visible window", () => {
  const layout = (hidden: boolean) => ({ id: "root", children: [
    { id: "sidebar" },
    { id: "work", children: [{ id: "board", hidden }] },
  ] });
  expect(data.boardVisible(layout(false), true)).toBe(true);
  expect(data.boardVisible(layout(true), true)).toBe(false);
  expect(data.boardVisible(layout(false), false)).toBe(false);
  expect(data.boardVisible({ id: "root" }, true)).toBe(false);
});

test("both board shortcuts toggle the hidden column beside the terminals", () => {
  expect(keys.global["ctrl-shift-a"]).toBe("layout.toggle:board");
  expect(keys.global["ctrl-b a"]).toBe("layout.toggle:board");
  expect(keys.terminal["ctrl-b a"]).toBe("layout.toggle:board");

  const work = workspace.children.find(({ id }) => id === "work");
  const body = work?.children?.find(({ id }) => id === "work-body");
  const sheet = body?.children?.find(({ id }) => id === "sheet");
  const board = sheet?.children?.at(-1);
  expect(sheet?.type).toBe("row");
  expect(sheet?.children?.[0]).toMatchObject({
    id: "terminal-area", type: "column",
    children: [
      { id: "main", type: "block", content: { tab: "active" } },
      { id: "strip", type: "block", hidden: true },
    ],
  });
  expect(sheet?.divider).toEqual({ width: 1, color: "border", hover: "accent", active: "accent" });
  expect(board).toMatchObject({
    id: "board", type: "column", hidden: true, size: { px: 340 },
    children: [{ content: { mod: "space-board" } }],
  });
  expect(data.boardVisible(workspace, true)).toBe(false);
  expect(manifest).not.toHaveProperty("overlay");
});

test("stopping the board cancels its polling timers and folder watch", () => {
  const board = new data.default();
  const timer = { cancel: mock(() => {}) };
  const watch = { cancel: mock(() => {}) };
  Object.assign(board, { tasks: [timer], watch, runId: 1, watchGen: 1 });

  board.stop();

  expect(timer.cancel).toHaveBeenCalledTimes(1);
  expect(watch.cancel).toHaveBeenCalledTimes(1);
  expect(board.tasks).toEqual([]);
  expect(board.watch).toBeNull();
  expect(board.runId).toBe(2);
  expect(board.watchGen).toBe(2);
});

test("opens workers in their existing pane or a temporary peek", async () => {
  const herdr = await import("herdr");
  const panes = spyOn(herdr, "panes").mockReturnValue([{ pane: "p2", terminal: "t2" }]);
  const run = spyOn(herdr, "run");
  try {
    const board = new data.default();
    Object.assign(board, { workers: { rows: [{ address: "t2" }, { address: "t3" }] } });

    board.open("t2");
    board.open("t3");
    board.open(null);

    expect(run.mock.calls).toEqual([
      ["pane.focus", { pane: "p2" }],
      ["terminal.peek", { terminal: "t3" }],
    ]);
  } finally {
    panes.mockRestore();
    run.mockRestore();
  }
});

test("opens a blocked worker from its row click", async () => {
  let click: (() => void) | undefined;
  const element: Record<string, unknown> = {
    on_click(callback: () => void) { click = callback; return chain; },
    when(condition: unknown, apply: (value: unknown) => unknown) {
      if (condition) apply(chain);
      return chain;
    },
  };
  const chain = new Proxy(element, {
    get(target, property) {
      return target[property as string] ?? (() => chain);
    },
  });
  const base = await import("gpui-base");
  const kit = await import("gpui-kit");
  const spies = [
    spyOn(base, "h_flex").mockReturnValue(chain),
    spyOn(base, "v_flex").mockReturnValue(chain),
    spyOn(kit, "div").mockReturnValue(chain),
  ];
  try {
    const board = new data.default();
    const open = mock(() => {});
    Object.assign(board, {
      queue: { rows: [] }, open, mono: (value: unknown) => value, note: () => chain,
    });

    board.workerRow({}, { address: "t2", status: "blocked", msg: "Approval required" }, false);
    click?.();

    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith("t2");
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

// A box that accepts every builder call, so the real section and label code can run.
async function withBoxes<T>(run: (box: object) => T) {
  const box: object = new Proxy({}, {
    get: (_target, name) => name === "when"
      ? (condition: unknown, build: (el: object) => void) => { if (condition) build(box); return box; }
      : () => box,
  });
  const base = await import("gpui-base");
  const spies = [
    spyOn(base, "h_flex").mockReturnValue(box),
    spyOn(base, "v_flex").mockReturnValue(box),
    spyOn(await import("gpui-kit"), "div").mockReturnValue(box),
  ];
  try {
    return run(box);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

describe("collapsible board sections", () => {
  const rows = ["one", "two"];

  test("a folded section keeps only its header and a small gap", async () => {
    await withBoxes(() => {
      const board = new data.default();
      board.folded = new Set(["Machine"]);
      expect(board.section({}, "Workers", rows)).toHaveLength(2 + rows.length + 1);
      expect(board.section({}, "Machine", rows)).toHaveLength(3);
      expect(board.section({}, "Machine", rows, { first: true })).toHaveLength(2);
    });
  });

  test("toggling folds and unfolds, notifies, and keeps the choice", async () => {
    const board = new data.default();
    const notify = mock(() => {});
    board.folded = new Set();
    board.toggle("Machine", { notify });
    expect(board.isFolded("Machine")).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(board.isFolded("Workers")).toBe(false);
    board.toggle("Machine", { notify });
    expect(board.isFolded("Machine")).toBe(false);
  });

  test("a refresh does not unfold sections", async () => {
    await withBoxes(() => {
      const board = new data.default();
      board.folded = new Set(["Quota used"]);
      board.toggle("Workers", { notify() {} });
      Object.assign(board, { workers: { rows: [], loaded: true }, briefs: { rows: [] }, queue: { rows: [] }, quota: { rows: [], loaded: true } });
      board.workers = { rows: [{ address: "t2" }], loaded: true }; // new data after a refresh
      expect(board.isFolded("Quota used")).toBe(true);
      expect(board.isFolded("Workers")).toBe(true);
    });
  });

  test("space folds Workers, and arrows and Enter ignore the hidden rows", () => {
    const board = new data.default();
    const cx = { stop_propagation() {}, notify() {} };
    Object.assign(board, { workers: { rows: [{ address: "t2" }, { address: "t3" }] }, selected: "t2", folded: new Set(), rowIndex: {}, scroll: { scroll_to_item() {} } });
    board.key({ key: "space" }, cx);
    expect(board.isFolded("Workers")).toBe(true);
    board.key({ key: "down" }, cx);
    expect(board.selected).toBe("t2");
    board.key({ key: "enter" }, cx);
    expect(board.armed).toBeNull();
    board.key({ key: "space" }, cx);
    expect(board.isFolded("Workers")).toBe(false);
    board.key({ key: "down" }, cx);
    expect(board.selected).toBe("t3");
  });

  test("worker rows are found at the right index when sections above are folded", async () => {
    await withBoxes(() => {
      const make = (folded: string[]) => {
        const board = new data.default();
        Object.assign(board, {
          tasks: [], folded: new Set(folded), selected: "t3", allWorkers: [], machine: { loaded: true, rows: null },
          workers: { loaded: true, rows: [{ address: "t2", status: "working" }, { address: "t3", status: "working" }] },
          briefs: { loaded: true, rows: [{ name: "a", items: [{ text: "x", done: false }, { text: "y", done: false }] }] },
          queue: { loaded: true, rows: [] }, quota: { loaded: true, rows: [] },
          machineRows: () => [], stateNote: () => null, scroll: { scroll_to_item: mock(() => {}) },
        });
        board.render({});
        return board;
      };
      const open = make([]);
      const folded = make(["Brief · a"]);
      // The folded brief drops its two item rows, so the worker rows move up by two.
      expect(open.rowIndex.t3 - folded.rowIndex.t3).toBe(2);
      folded.move(-1, { notify() {} });
      expect(folded.scroll.scroll_to_item).toHaveBeenCalledWith(folded.rowIndex.t2);
      expect(make(["Workers"]).rowIndex).toEqual({});
    });
  });
});

test("opens the selected worker only when Enter is released", () => {
  const board = new data.default();
  const open = mock(() => {});
  const stop_propagation = mock(() => {});
  const cx = { stop_propagation };
  Object.assign(board, {
    workers: { rows: [{ address: "t2" }, { address: "t3" }] },
    selected: "t2",
    open,
  });

  board.key({ key: "enter" }, cx);
  board.key({ key: "enter", is_held: true }, cx);
  expect(open).not.toHaveBeenCalled();
  board.keyUp({ key: "enter" }, cx);
  expect(open).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledWith("t2");
  expect(stop_propagation).toHaveBeenCalledTimes(3);
});

test("does not open a worker removed before Enter is released", async () => {
  const herdr = await import("herdr");
  const panes = spyOn(herdr, "panes").mockReturnValue([]);
  const run = spyOn(herdr, "run");
  try {
    const board = new data.default();
    const cx = { stop_propagation() {} };
    Object.assign(board, {
      workers: { rows: [{ address: "t2" }] },
      selected: "t2",
    });

    board.key({ key: "enter" }, cx);
    board.workers.rows = [];
    board.keyUp({ key: "enter" }, cx);

    expect(run).not.toHaveBeenCalled();
  } finally {
    panes.mockRestore();
    run.mockRestore();
  }
});

test("keeps the last worker counts when a refresh fails", async () => {
  const board = new data.default();
  const counts = { here: 2, total: 5 };
  Object.assign(board, {
    workerCounts: counts, workerSpace: null, repo: null, briefNames: "",
    polling: () => true,
    ensureRepo: async () => null,
  });

  const notify = mock(() => {});
  let pending;
  board.refreshWorkers({ spawn: (task) => { pending = task({ notify }); } });
  await pending;

  expect(board.workers.error).toContain("hc ls");
  expect(board.workerCounts).toEqual(counts);
});

test("shows the worker counts against the space and overall limits", () => {
  const counts = { here: 2, total: 4 };
  expect(data.workerSummary(counts)).toBe("2 of 3 here · 4 of 6 total");
  expect(data.workerSummary({ here: 0, total: 0 }))
    .toBe("0 of 3 here · 0 of 6 total");
  expect(data.workerSummary({ ...counts, here: null })).toBe("4 of 6 total");
  expect(data.workerSummary(null)).toBeNull();
});

test.each([
  [{ here: 3, total: 3 }, 64 * 1024, 1.1, "space full · 3 of 3"],
  [{ here: 1, total: 6 }, 64 * 1024, 1.1, "6 of 6 workers"],
  [{ here: 0, total: 0 }, 4.5 * 1024, 1.1, "memory low"],
  [{ here: 0, total: 0 }, 64 * 1024, 16, "load high"],
  [{ here: 1, total: 2 }, 64 * 1024, 1.1, "room for 2 more"],
  [null, 64 * 1024, 1.1, null],
] as const)("renders the Machine hint for counts %j, memory %i, load %f", async (roomCounts, availableMb, load1, hint) => {
  const board = new data.default();
  Object.assign(board, {
    quota: { rows: [] }, queue: { rows: [] },
    machine: { rows: { availableMb, load1, cpus: 16 } }, roomCounts,
  });

  expect((await renderSections(board)).get("Machine")?.detail).toBe(hint);
});

describe("space board worker and resource parsers", () => {
  test("parses live terminals from the hc listing", () => {
    const worker = { address: "t7", agent: "claude-code", status: "working", where: "dotfiles / 1", cwd: "/home/dev/dotfiles" };
    const listing = { hidden_finished: 1, terminals: [
      { state: "live", ...worker },
      { state: "finished", ...worker, address: "t8" },
      null,
    ] };
    expect(data.parseHcLs(JSON.stringify(listing))).toEqual([worker]);
    expect(data.parseHcLs("invalid JSON")).toEqual([]);
    expect(data.parseHcLs('{"terminals":{}}')).toEqual([]);
  });

  test("extracts labels, status, and the foreground program from hc get", () => {
    const detail = data.parseHcGet(JSON.stringify({
      address: "t7", name: "check", parent: "t2", template: "reviewer-codex", status_ms: 1796570000000,
      labels: { brief: "space-board-data", pool: "codex-personal", "herdr.space": "sp123" },
      status: { state: "blocked", msg: "Approval required" },
      foreground: { name: "codex", cwd: "/home/dev/dotfiles" },
    }));
    expect(detail).toEqual({
      address: "t7", name: "check", parent: "t2", template: "reviewer-codex", statusMs: 1796570000000,
      brief: "space-board-data", pool: "codex-personal", space: "sp123", status: "blocked", msg: "Approval required", foreground: "codex", foregroundCwd: "/home/dev/dotfiles",
    });
    expect(data.parseHcGet("invalid JSON")).toBeNull();
    expect(data.parseHcGet('{"address":"t7"}')).toMatchObject({
      address: "t7", parent: null, brief: null, pool: null, status: null, foreground: null,
    });
  });

  test("maps and orders worker states", () => {
    const states = ["blocked", "error", "working", "idle", "done"] as const;
    expect(states.map(data.workerState)).toEqual([...states]);
    expect(states.map((state) => data.WORKER_ORDER[state])).toEqual([0, 1, 2, 3, 4]);
    expect(data.workerState(null)).toBe("idle");
    expect(data.workerState("unknown")).toBe("idle");
    expect(data.workerState("toString")).toBe("idle");
  });

  test("applies the herdr-core resource gate: 3 GB free, 1.5 GB each, load and worker caps", () => {
    const machine = { availableMb: 6 * 1024, load1: 1.1, cpus: 16 };
    const none = { here: 0, total: 0 };
    const slots = (...args: Parameters<typeof data.workerRoom>) => data.workerRoom(...args)?.slots ?? null;
    // MemAvailable must stay above 3 GB: landing exactly on it is refused.
    expect(slots({ ...machine, availableMb: 4.5 * 1024 }, none)).toBe(0);
    expect(slots({ ...machine, availableMb: 4.5 * 1024 + 1 }, none)).toBe(1);
    expect(slots(machine, none)).toBe(1);
    expect(slots({ ...machine, availableMb: machine.availableMb + 1 }, none)).toBe(2);
    expect(slots(machine, { here: null, total: 0 })).toBeNull();
    expect(slots({ ...machine, availableMb: 3 * 1024 }, none)).toBe(0);
    expect(slots({ ...machine, availableMb: 2 * 1024 }, none)).toBe(0);
    expect(slots({ ...machine, load1: 16 }, none)).toBe(0);
    const roomy = { ...machine, availableMb: 64 * 1024 };
    expect(slots(roomy, none)).toBe(3);
    expect(data.isAgentProgram("claude-code")).toBe(true);
    expect(data.isAgentProgram("cmd")).toBe(true);
    expect(data.isAgentProgram("bun")).toBe(false);
    expect(data.isAgentProgram("zsh")).toBe(false);
    expect(slots(roomy, { here: 2, total: 2 })).toBe(1);
    expect(slots(roomy, { here: 3, total: 3 })).toBe(0);
    expect(slots(roomy, { here: 0, total: 5 })).toBe(1);
    expect(slots(roomy, { here: 1, total: 7 })).toBe(0);
    expect(slots({ ...machine, cpus: null }, none)).toBeNull();
    expect(slots(machine, null)).toBeNull();
  });

  test("queues only briefs awaiting a live worker, result, and merge", () => {
    const now = Date.parse("2026-12-07T08:00:00Z");
    const cutoff = now - 7 * 86_400_000;
    const briefs = ["todo", "elsewhere", "live", "in-other-space", "unlabelled", "result", "merged", "stale", "unknown"].map((name) => ({
      name, hasResult: name === "result", merged: name === "merged",
      modifiedAt: name === "unknown" ? null : name === "stale" ? cutoff - 1 : cutoff,
    }));
    const worktrees = [{ path: "/worktrees/current/other" }];
    const workers = [
      { brief: "live", space: "sp1" },
      { brief: "elsewhere", space: "sp2", cwd: "/some/other/repo" },
      { brief: "in-other-space", space: "sp3", cwd: "/worktrees/current/other/src" },
      { brief: "unlabelled", cwd: "/worktrees/current/other/src" },
    ];
    expect(data.queuedBriefs(briefs, workers, "/repo", worktrees, "sp1", now)).toEqual(["todo", "elsewhere", "in-other-space"]);
  });

  test("reads usable memory in MiB and the one-minute load", () => {
    expect(data.parseMeminfo("MemTotal:  32768000 kB\nMemFree: 123 kB\nMemAvailable:  1024000 kB\n")).toEqual({
      totalMb: 32000, availableMb: 1000,
    });
    expect(data.parseMeminfo("MemTotal: 1536 kB\n")).toEqual({ totalMb: 1.5, availableMb: null });
    expect(data.parseLoadavg(" 0.42 0.64 1.12 1/384 89\n", 8)).toEqual({ load1: 0.42, cpus: 8 });
    expect(data.parseLoadavg("", 8)).toEqual({ load1: null, cpus: 8 });
  });
});

// Trimmed from the noctalia-hc-followups brief.
const followups = `# Brief: noctalia-hc-followups

## Acceptance
- [ ] 1. Show hc error as its own state.
- [ ] 2. Ignore shells with stale status.
- [x] One semantic line per sentence in Markdown.

## Progress
- Item 2: fc0ceed, unittest passes.
- Item 6: 6154e17, unittest passes.

## Result
- Checks all pass.

## Review round 1 (Codex GPT-6.2 Sol, reviewer-codex): FIX FIRST
- [ ] 6. Serialise the launch with a lock file.
- [ ] 7. Make the ten-second wait a hard bound.
- [ ] Rerun the checks from item 5.

## Result (review round 1)
- [ ] This is outside the checklist sections.

## Merged
Fast-forwarded into main at 25ecfd1.
`;

describe("space board brief parsers", () => {
  test("reads acceptance and review checklists, progress, and terminal sections", () => {
    expect(data.parseBrief(followups, "noctalia-hc-followups")).toEqual({
      name: "noctalia-hc-followups",
      items: [
        { n: 1, text: "Show hc error as its own state.", done: false },
        { n: 2, text: "Ignore shells with stale status.", done: true },
        { n: 3, text: "One semantic line per sentence in Markdown.", done: true },
        { n: 6, text: "Serialise the launch with a lock file.", done: true },
        { n: 7, text: "Make the ten-second wait a hard bound.", done: false },
        { n: 8, text: "Rerun the checks from item 5.", done: false },
      ],
      progress: ["Item 2: fc0ceed, unittest passes.", "Item 6: 6154e17, unittest passes."],
      merged: true,
      mergedDate: null,
      mergedSha: "25ecfd1",
      hasResult: true,
    });
  });

  test("reserves explicit item numbers used in later review rounds", () => {
    const brief = "## Acceptance\n- [ ] Unnumbered\n## Review round 1\n- [ ] 1) Explicit\n## Progress\nItem 1: a commit\n";
    expect(data.parseBrief(brief, "reviewed")).toMatchObject({
      items: [{ n: 2, done: false }, { n: 1, done: true }], merged: false, hasResult: false,
    });
  });

  test("shortens brief items to a title", () => {
    expect(data.itemTitle("Docked column: put the board in `layouts/workspace.json` as a column.")).toBe("Docked column");
    expect(data.itemTitle("(SHOULD-FIX) Quota rows (main.js about 193-204): Claude's windows show twice.")).toBe("Quota rows");
    expect(data.itemTitle("One semantic line per sentence in Markdown; no em dashes.")).toBe("One semantic line per sentence in Markdown");
    expect(data.itemTitle("Rerun the checks. Then report.")).toBe("Rerun the checks");
  });

  test("requires content beneath a Result heading", () => {
    expect(data.parseBrief("## Result\n \t\n## Next\nRerun checks.\n", "empty-result").hasResult).toBe(false);
    expect(data.parseBrief("## Result\n\n## Result (review round 1)\nAll checks passed.\n", "reviewed").hasResult).toBe(true);
  });

  test("ignores nested tasks and Markdown examples inside fences", () => {
    const brief = [
      "## Acceptance",
      "- [ ] 1. Top-level task",
      "  - [x] Nested task",
      "````markdown",
      "- [x] 2. Example task",
      "```",
      "## Merged",
      "## Result",
      "Example result",
      "````",
      "- [x] 2. Real second task",
      "~~~markdown",
      "## Progress",
      "- Item 1: example commit",
      "~~~",
      "## Review round 1: MERGE",
      "- [ ] 3. Review task",
    ].join("\n");
    expect(data.parseBrief(brief, "examples")).toEqual({
      name: "examples", items: [
        { n: 1, text: "Top-level task", done: false },
        { n: 2, text: "Real second task", done: true },
        { n: 3, text: "Review task", done: false },
      ], progress: [], merged: false, mergedDate: null, mergedSha: null, hasResult: false,
    });
  });

  test("reads the last verdict from a report or review headings", () => {
    expect(data.reviewVerdict("Verdict FIX FIRST, 0 BLOCKING.")).toBe("FIX FIRST");
    expect(data.reviewVerdict("## Review round 1: MERGE")).toBe("MERGE");
    expect(data.reviewVerdict("## Review round 1: MERGE\n## Review round 2: FIX FIRST")).toBe("FIX FIRST");
    expect(data.reviewVerdict('The previous verdict was "FIX FIRST".\n\nMERGE')).toBe("MERGE");
    expect(data.reviewVerdict("## Result\nFast-forwarded after review.")).toBeNull();
  });
});

describe("space board worktree and quota parsers", () => {
  test("keeps linked worktrees and preserves paths with spaces and detached heads", () => {
    const main = "/home/dev/repos/dotfiles";
    const branchPath = "/home/dev/.herdr/worktrees/dotfiles/active task";
    const detachedPath = "/home/dev/.herdr/worktrees/dotfiles/detached";
    const worktrees = `worktree ${main}
HEAD abc123
branch refs/heads/main

worktree ${branchPath}
HEAD abc124
branch refs/heads/feat/active
locked they are working on it

worktree ${detachedPath}
HEAD abc125
detached
`;
    expect(data.parseWorktrees(worktrees, main)).toEqual([
      { path: branchPath, branch: "feat/active", task: "active task" },
      { path: detachedPath, branch: null, task: "detached" },
    ]);
    expect(data.parseWorktrees("", main)).toEqual([]);
  });

  test("shows binding percentages and unit-based quotas without account details from Amp", () => {
    const pools = [
      { agent: "Codex", account: "work", pool: "default", rows: [], left: 82 },
      { agent: "Claude", account: "work", pool: "default", rows: [], left: 18 },
      { agent: "Claude", account: "personal", pool: "default", rows: [], left: 61 },
      { agent: "Amp", account: "me@example.com", pool: "chatgpt:plus", rows: [], left: 30 },
      { agent: "Amp", account: "me@example.com", pool: "claude:max", rows: [], left: 20 },
      { agent: "Amp", account: "me@example.com", pool: "orbs", rows: [{ note: "620h of 750h a1.small left" }], left: 83 },
      { agent: "CommandCode", account: "fake-user", pool: "default", rows: [{ note: "$96.00 credits" }], left: 96 },
    ];
    expect(data.parsePools(JSON.stringify(pools))).toEqual([
      { label: "Claude Work", used: 82, value: "18% left", tone: "dim" },
      { label: "Claude Personal", used: 39, value: "61% left", tone: "dim" },
      { label: "Codex Work", used: 18, value: "82% left", tone: "dim" },
      { label: "Amp orbs", used: 17, value: "620 h", tone: "dim" },
      { label: "Command Code", used: 4, value: "$96", tone: "dim" },
    ]);
    expect(data.parsePools("invalid JSON")).toEqual([]);
  });

  test("shows the binding window, both resets, and the other window quota", () => {
    const reset5h = Date.parse("2026-12-07T12:00:00Z");
    const reset7d = Date.parse("2026-12-11T14:00:00Z");
    const pools = [
      { agent: "Claude", account: "work", left: 51, binding: 1, rows: [
        { limit: "5h", used: 0.12, resetAt: reset5h },
        { limit: "7d", used: 0.49, resetAt: reset7d },
      ] },
      { agent: "CommandCode", left: 16, binding: 1, rows: [
        { limit: "7d", used: 0.38, resetAt: reset7d, note: "$7.71 credits" },
        { limit: "5h", used: 0.84, resetAt: 0, note: "$7.71 credits" },
      ] },
      { agent: "Amp", pool: "orbs", left: 83, binding: 0, rows: [
        { limit: "monthly", used: 0.17, resetAt: reset7d, note: "620h of 750h a1.small left" },
      ] },
    ];
    const now = Date.parse("2026-12-07T07:18:00Z");
    const [claude, amp, cmd] = data.parsePools(JSON.stringify(pools), now);

    expect(claude).toMatchObject({
      label: "Claude Work", used: 49, value: "51% left · 7d", detail: "resets in 4d 6h · 5h 88%",
    });
    expect(claude.tooltip).toContain(`5h: 88% left, resets in 4h 42m (${new Date(reset5h).toLocaleString()})`);
    expect(claude.tooltip).toContain(`7d: 51% left, resets in 4d 6h (${new Date(reset7d).toLocaleString()})`);
    expect(cmd).toMatchObject({ label: "Command Code", used: 84, value: "16% left · 5h" });
    expect(cmd.tooltip).toContain("5h: 16% left, reset unknown");
    expect(cmd.detail).toBe("7d 62%");
    expect(cmd.tooltip).toContain("$7.71");
    expect(amp).toMatchObject({ label: "Amp orbs", used: 17, value: "83% left · monthly" });
    expect(amp.detail).toBe("resets in 4d 6h");
    expect(amp.tooltip).toContain("620 h");
  });

  test.each([
    [30_000, "1m"], [12 * 60_000, "12m"], [60 * 60_000, "1h 0m"], [24 * 60 * 60_000, "1d 0h"],
  ])("counts down %d ms to a reset as %s", (left, text) => {
    const now = Date.parse("2026-12-07T12:00:00Z");
    const [row] = data.parsePools(JSON.stringify([{
      agent: "Codex", binding: 0, rows: [{ limit: "5h", used: 0.12, resetAt: now + left }],
    }]), now);
    expect(row.detail).toBe(`resets in ${text}`);
  });

  test("drops the countdown once the reset has passed", () => {
    const now = Date.parse("2026-12-07T12:00:00Z");
    const [row] = data.parsePools(JSON.stringify([{
      agent: "Codex", binding: 0, rows: [{ limit: "5h", used: 0.12, resetAt: now - 60_000 }],
    }]), now);
    expect(row.detail).toBeUndefined();
    expect(row.tooltip).toBe(`5h: 88% left, reset ${new Date(now - 60_000).toLocaleString()}`);
  });

  test("uses the supplied binding, pace and elapsed fields and labels stale values", () => {
    const now = Date.parse("2026-12-07T12:00:00Z");
    const [go] = data.parsePools(JSON.stringify([{
      agent: "OpenCode Go", account: "default", pool: "default", left: 25, binding: 0, pace: "on-pace",
      rows: [
        { limit: "5h", used: 0.75, elapsed: 0.4, stale: true, fetchedAt: now - 12 * 60_000 },
        { limit: "7d", used: 0.57, elapsed: 0.2 },
        { limit: "monthly", used: 0.9, elapsed: 0.3 },
      ],
    }]), now);
    expect(go).toMatchObject({
      label: "OpenCode Go", used: 75, value: "25% left · 5h", tone: "grey", elapsed: 0.4,
      detail: "7d 43% · mo 10% · cached 12m",
    });
  });

  test.each([
    ["empty", "red"], ["hot", "red"], ["ahead", "amber"], ["on-pace", "grey"], ["unknown", "dim"],
  ])("uses the %s pace tone even when the binding usage is low", (pace, tone) => {
    const [row] = data.parsePools(JSON.stringify([{
      agent: "Codex", binding: 0, pace,
      rows: [{ limit: "5h", used: 0.12, elapsed: 0 }],
    }]));
    expect(row).toMatchObject({ tone, used: 12, elapsed: 0 });
  });

  test("shows one live Antigravity quota bar with its window and reset", async () => {
    const resetAt = Date.parse("2026-12-14T08:52:50Z");
    const pools = data.parsePools(JSON.stringify([{
      agent: "Antigravity", account: "default", pool: "default", left: 59, binding: 0, pace: "ahead",
      rows: [{ limit: "weekly", used: 0.41, resetAt, elapsed: 0.3 }],
    }]), resetAt - 3 * 60 * 60_000);
    const board = new data.default();
    Object.assign(board, { quota: { rows: pools }, queue: { rows: [] }, machine: { rows: null } });

    const sections = await renderSections(board);
    expect(sections.get("Quota used")?.rows).toEqual([{
      label: "agy", used: 41, value: "59% left · 7d", tone: "amber", elapsed: 0.3,
      detail: "resets in 3h 0m",
      tooltip: `7d: 59% left, resets in 3h 0m (${new Date(resetAt).toLocaleString()})`,
    }]);
  });

  test.each(["7d", "monthly"])("shows the OpenCode Go %s binding window", (limit) => {
    const [go] = data.parsePools(JSON.stringify([{
      agent: "OpenCode Go", account: "default", pool: "default", left: 27, binding: limit === "7d" ? 1 : 2, rows: [
        { limit: "5h", used: 0, resetAt: null },
        { limit: "7d", used: limit === "7d" ? 0.73 : 0.32, resetAt: null },
        { limit: "monthly", used: limit === "monthly" ? 0.73 : 0.32, resetAt: null },
      ],
    }]));

    expect(go).toMatchObject({ label: "OpenCode Go", used: 73, value: `27% left · ${limit}` });
    expect(go.tooltip).toContain("5h: 100% left, reset unknown");
  });

  test("reserves the same fixed value width for every quota bar", async () => {
    const box = {
      gap() { return this; }, items_center() { return this; }, py() { return this; },
      child() { return this; }, w() { return this; }, flex_none() { return this; },
      truncate() { return this; }, flex_1() { return this; }, min_w() { return this; },
      text_right() { return this; }, id() { return this; }, tooltip() { return this; },
      when(condition: unknown, apply: (element: typeof box) => unknown) {
        if (condition) apply(this);
        return this;
      },
    };
    const flex = spyOn(await import("gpui-base"), "h_flex").mockReturnValue(box);
    const div = spyOn(await import("gpui-kit"), "div").mockReturnValue(box);
    const width = mock((_width: number) => box);
    try {
      const board = new data.default();
      board.bar = () => box;
      board.note = () => ({ ...box, w: width });
      board.poolRow({}, { label: "Amp orbs", used: 17, value: "83% left · monthly", tooltip: "Reset time" }, 0);
      board.poolRow({}, { label: "agy", used: 41, value: "59% left · 7d" }, 1);
      expect(width.mock.calls).toHaveLength(2);
      expect(width.mock.calls[0]).toEqual(width.mock.calls[1]);
      expect(width.mock.calls[0][0]).toBeGreaterThan(80);
    } finally {
      div.mockRestore();
      flex.mockRestore();
    }
  });

  test("uses the lowest known Claude quota for each account", () => {
    const pools = [
      { agent: "Claude", account: "work", pool: "default", left: 82 },
      { agent: "Claude", account: "personal", pool: "Sonnet", left: 74 },
      { agent: "Claude", account: "work", pool: "Opus", left: 18 },
      { agent: "Claude", account: "personal", pool: "default", left: 61 },
      { agent: "Claude", account: "work", pool: "Sonnet", left: null },
      { agent: "Claude", account: "personal", pool: "Opus", left: 91 },
    ];
    expect(data.parsePools(JSON.stringify(pools))).toEqual([
      { label: "Claude Work", used: 82, value: "18% left", tone: "dim" },
      { label: "Claude Personal", used: 39, value: "61% left", tone: "dim" },
    ]);
  });

  test("keeps unknown usage and parses shareless credit and decimal hour notes", () => {
    const pools = [
      { agent: "Claude", account: "work", rows: [{ note: "not logged in" }], left: null },
      { agent: "Amp", account: "private", pool: "credits", rows: [{ note: "$11.25 left" }], left: null },
      { agent: "Amp", account: "private", pool: "orbs", rows: [{ note: "17.5h of 50h a1.small left" }], left: 35 },
    ];
    expect(data.parsePools(JSON.stringify(pools))).toEqual([
      { label: "Claude Work", used: null, value: "unavailable", tone: "dim" },
      { label: "Amp orbs", used: 65, value: "17.5 h", tone: "dim" },
      { label: "Amp credits", used: null, value: "$11.25", tone: "dim" },
    ]);
  });
});

const home = "/home/dev";
const repo = { main: `${home}/repos/dotfiles`, name: "dotfiles" };
const worktreeRoot = `${home}/.herdr/worktrees/dotfiles`;
type Command = { command: string; args: string[]; cwd?: string; timeout: number };
type CommandResult = { code: number; stdout: string; stderr: string };

function stubExec(reply: (call: Command) => string | CommandResult) {
  const calls: Command[] = [];
  const exec = async (command: string, args: string[], options: { cwd?: string; timeout: number }) => {
    const call = { command, args, ...options };
    calls.push(call);
    expect(call.timeout).toBeGreaterThan(0);
    const result = reply(call);
    return typeof result === "string" ? { code: 0, stdout: result, stderr: "" } : result;
  };
  return { exec, calls };
}

describe("space board loaders", () => {
  test("resolves the main checkout even when launched in a worktree", async () => {
    const cwd = `${worktreeRoot}/active/nested`;
    const { exec, calls } = stubExec(() => `${repo.main}/.git\n`);
    expect(await data.loadRepo({ exec, cwd })).toEqual({ ...repo, errors: [] });
    expect(calls).toEqual([{
      command: "git", args: ["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd,
      timeout: expect.any(Number),
    }]);
    const bare = stubExec(() => "/home/dev/repos/dotfiles.git\n");
    expect(await data.loadRepo({ exec: bare.exec, cwd })).toEqual({ main: null, name: null, errors: [] });
  });

  test.each([
    {
      name: "parent directories",
      stderr: "fatal: not a git repository (or any of the parent directories): .git\n",
    },
    {
      name: "mount boundary",
      stderr: "fatal: not a git repository (or any parent up to mount point /mnt)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n",
    },
  ])("treats a terminal outside Git at a $name as having no repository", async ({ stderr }) => {
    const cwd = "/home/dev";
    const outside = stubExec(() => ({ code: 128, stdout: "", stderr }));
    expect(await data.loadRepo({ exec: outside.exec, cwd })).toEqual({ main: null, name: null, errors: [] });

    const failed = stubExec(() => ({ code: 128, stdout: "", stderr: "fatal: bad object HEAD\n" }));
    expect(await data.loadRepo({ exec: failed.exec, cwd })).toEqual({
      main: null,
      name: null,
      errors: [`git rev-parse --path-format=absolute --git-common-dir (${cwd}): fatal: bad object HEAD`],
    });
  });

  test("keeps an invalid GIT_DIR visible as an error", async () => {
    const cwd = "/home/dev/repo";
    const stderr = "fatal: not a git repository: '/missing/.git'\n";
    const broken = stubExec(() => ({ code: 128, stdout: "", stderr }));
    expect((await data.loadRepo({ exec: broken.exec, cwd })).errors).toEqual([
      `git rev-parse --path-format=absolute --git-common-dir (${cwd}): fatal: not a git repository: '/missing/.git'`,
    ]);
  });

  test("scopes workers by space and counts only working and blocked workers against caps", async () => {
    const terminal = (address: string, status: string, space: string, extra = {}) => ({
      address, state: "live", agent: "codex", cwd: repo.main, status, labels: { "herdr.space": space }, ...extra,
    });
    const terminals = [
      terminal("t1", "working", "sp1", { labels: { "herdr.space": "sp1", brief: "coordination" } }),
      terminal("t2", "blocked", "sp1", { parent: "t1", status: { state: "blocked", msg: "Approval required" } }),
      terminal("t3", "working", "sp2", { parent: "t5", cwd: "/another/repo" }),
      terminal("t4", "working", "sp1", { parent: "t1", name: "check", template: "reviewer-codex" }),
      terminal("t5", "done", "sp2"),
      terminal("t6", "done", "sp1", { labels: { "herdr.space": "sp1", brief: "done", pool: "codex-work" } }),
      terminal("t7", "working", "sp1"), // neither a child nor a brief worker
      terminal("t8", "working", "sp1", { parent: "t1", agent: "bun" }), // a background build, not an agent
      terminal("t9", "idle", "sp2", { parent: "t5" }),
      terminal("t10", "error", "sp2", { parent: "t5" }),
    ];
    const { exec, calls } = stubExec(({ args }) => {
      if (args[0] === "ls") return JSON.stringify({ terminals });
      if (args[0] === "get") return JSON.stringify(terminals.find(({ address }) => address === args[1]));
      throw new Error(`unexpected invocation: ${args.join(" ")}`);
    });
    const result = await data.loadWorkers({ exec, space: "sp1" });
    expect(result.errors).toEqual([]);
    expect(result.workers.map((worker) => [worker.address, data.workerDisplayState(worker)])).toEqual([
      ["t2", "blocked"], ["t4", "reviewing"], ["t6", "done"],
    ]);
    expect(result.workers[0]).toMatchObject({ space: "sp1", parent: "t1", msg: "Approval required" });
    expect(result.workers[1]).toMatchObject({ name: "check", template: "reviewer-codex" });
    expect(result.counts).toEqual({ here: 2, total: 3 });
    expect(calls.some(({ args }) => args[0] === "read")).toBe(false);

    // Without a known space there is no "here" count, so the board claims no room from it.
    const unscoped = await data.loadWorkers({ exec, space: null });
    expect(unscoped.counts).toEqual({ here: null, total: 3 });
  });

  test("formats worker pool labels and identifies reviewers by template", () => {
    expect(data.workerPool("codex-work")).toBe("codex work");
    expect(data.workerPool("claude-work")).toBe("claude work");
    expect(data.workerDisplayState({ template: "implementer-codex", brief: "review-docs", status: "working" })).toBe("working");
  });

  test("finds hc run brief workers via the checkout and listed worktrees", async () => {
    const tree = `${worktreeRoot}/board-fixes`;
    const terminal = (address: string, cwd: string, brief: string, extra = {}) => ({
      address, cwd, agent: "codex", state: "live", where: "dotfiles / 1",
      labels: { brief, pool: "codex-work", where: "dotfiles / 1" },
      status: { state: "working" }, ...extra,
    });
    const terminals = [
      terminal("t10", tree, "board-fixes"),
      terminal("t11", `${repo.main}/src`, "main-worker"),
      terminal("t12", "/outside", "foreground", { foreground: { cwd: `${tree}/src` } }),
      terminal("t13", `${tree}-other`, "other"),
      terminal("t14", "/outside", "labelled", { labels: { brief: "labelled", "herdr.space": "sp1" } }),
      terminal("t15", tree, "other-space", { labels: { brief: "other-space", "herdr.space": "sp2" } }),
    ];
    const { exec } = stubExec(({ args }) => {
      if (args[0] === "worktree") return `worktree ${repo.main}\0\0worktree ${tree}\0\0`;
      if (args[0] === "ls") return JSON.stringify({ terminals });
      if (args[0] === "get") return JSON.stringify(terminals.find(({ address }) => address === args[1]));
      throw new Error(`Unexpected command ${args.join(" ")}`);
    });

    const result = await data.loadWorkers({ exec, space: "sp1", repo });
    expect(result.errors).toEqual([]);
    expect(result.workers.map(({ address }) => address)).toEqual(["t10", "t11", "t12", "t14"]);
    expect(result.counts).toEqual({ here: 4, total: 6 });
    const brief = "## Acceptance\n- [ ] 1. Show this worker.";
    const briefs = await data.loadBriefs({
      repo, names: result.workers.map(({ brief }) => brief),
      readText: async () => brief,
    });
    expect(briefs.briefs[0]).toEqual(data.parseBrief(brief, "board-fixes"));
  });

  test("shares worktrees between worker and queue polls and refreshes after the cache expires", async () => {
    const tree = `${worktreeRoot}/board-fixes`;
    const terminal = { address: "t10", cwd: tree, agent: "codex", state: "live", labels: { brief: "board-fixes" } };
    let exists = true;
    const { exec, calls } = stubExec(({ args, cwd }) => {
      if (args[0] === "worktree") return `worktree ${cwd}\0\0` + (exists ? `worktree ${tree}\0\0` : "");
      if (args[0] === "ls") return JSON.stringify({ terminals: [terminal] });
      if (args[0] === "get") return JSON.stringify(terminal);
      return "";
    });
    const worktreeCache = new Map();
    const poll = (now: number) => data.loadWorkers({ exec, space: "sp1", repo, worktreeCache, now });
    const reads = () => calls.filter(({ args }) => args[0] === "worktree").length;
    const [first] = await Promise.all([
      poll(100_000),
      data.loadQueue({ exec, repo, readText: async () => null, worktreeCache, now: 100_000 }),
    ]);
    expect(first.workers).toHaveLength(1);
    expect(reads()).toBe(1);

    exists = false;
    expect((await poll(103_000)).workers).toHaveLength(1);
    expect(reads()).toBe(1);
    expect((await poll(112_000)).workers).toHaveLength(0);
    expect(reads()).toBe(2);
  });

  test("subtracts the hc status_ms epoch timestamp from now to find worker age", () => {
    const now = Date.parse("2026-12-06T16:00:00Z");
    const changed = data.parseHcGet(JSON.stringify({
      address: "t7", status_ms: Date.parse("2026-12-06T15:55:59Z"), status: { state: "working" },
    }));
    expect(data.statusAge(changed?.statusMs, now)).toBe("4m");
    expect(data.statusAge(changed?.statusMs, now + 3_600_000)).toBe("1h");
    expect(data.statusAge(null, now)).toBe("–");
  });

  test("returns an empty worker list and an error when hc fails or returns malformed JSON", async () => {
    const failed = stubExec(() => ({ code: 1, stdout: "", stderr: "core unavailable" }));
    expect(await data.loadWorkers({ exec: failed.exec, space: "sp1" })).toEqual({
      workers: [], allWorkers: [], counts: null, errors: [expect.stringContaining("core unavailable")],
    });
    const malformed = stubExec(() => "invalid JSON");
    expect(await data.loadWorkers({ exec: malformed.exec, space: "sp1" })).toEqual({
      workers: [], allWorkers: [], counts: null, errors: [expect.stringContaining("hc ls")],
    });
  });

  test.each([
    { name: "failed", detail: { code: 1, stdout: "", stderr: "terminal unavailable" }, error: "terminal unavailable" },
    { name: "malformed", detail: "invalid JSON", error: "invalid terminal detail" },
  ])("reports a $name hc get without treating an unknown terminal as a worker", async ({ detail, error }) => {
    const summary = { address: "t7", agent: "codex", where: "dotfiles / 1", status: "working", cwd: repo.main };
    const { exec } = stubExec(({ args }) => {
      if (args[0] === "ls") return JSON.stringify({ terminals: [{ state: "live", ...summary }] });
      if (args.join(" ") === "get t7") return detail;
      throw new Error(`unexpected argument list: ${args.join(" ")}`);
    });
    expect(await data.loadWorkers({ exec, space: "sp1" })).toEqual({
      workers: [],
      allWorkers: [],
      counts: null,
      errors: [expect.stringContaining(error)],
    });
  });

  test("returns available briefs and reports missing or rejected reads", async () => {
    const briefDir = `${repo.main}/.agents/briefs`;
    const readText = async (path: string) => {
      if (path === `${briefDir}/noctalia-hc-followups.md`) return followups;
      if (path === `${briefDir}/missing.md`) return null;
      throw new Error("read denied");
    };
    const { exec } = stubExec(({ args }) => args[1] === `${briefDir}/done/archived.md`
      ? "" : { code: 1, stdout: "", stderr: "" });
    const result = await data.loadBriefs({ exec, readText, repo, names: ["noctalia-hc-followups", "missing", "denied", "archived"] });
    expect(result.briefs).toEqual([data.parseBrief(followups, "noctalia-hc-followups")]);
    expect(result.errors).toEqual([expect.stringContaining("missing.md"), expect.stringContaining("read denied")]);
  });

  test("keeps today's merges after removal and prefers the brief's last review round over a report", async () => {
    const tasks = ["old-merge", "review-file", "report-only", "round-pending", "brief-review", "reader", "occupied", "unreviewed", "archived"];
    const worktrees = [`worktree ${repo.main}\nbranch refs/heads/main`, ...tasks.map((task) => (
      `worktree ${worktreeRoot}/${task}\nbranch refs/heads/feat/${task}`
    ))].join("\n\n");
    const { exec } = stubExec(({ command, args, cwd }) => {
      expect(cwd).toBe(repo.main);
      if (command === "git" && args.join(" ") === "worktree list --porcelain -z") {
        return worktrees.replaceAll("\n", "\0") + "\0\0";
      }
      if (command === "zsh") return [
        "old-merge.md", "today-merge.md", "review-file.md", "report-only.md", "round-pending.md", "brief-review.md",
        "review-file.review.md", "report-only.review.md", "round-pending.review.md", "done/archived.md",
      ].map((file) => file + "\0" + "1796570000" + "\0").join("");
      if (args[0] === "log" || args[0] === "reflog") return "";
      throw new Error(`unexpected argument list: ${args.join(" ")}`);
    });
    const files = {
      "old-merge.md": "## Merged\nFast-forwarded into main at abc1234 on 2026-12-05.",
      "today-merge.md": "## Merged\nFast-forwarded into main as a41c9e22 on 2026-12-06 (review ffffff1).",
      "review-file.md": "## Review round 1: MERGE",
      // A stale round 1 report: the brief's later round says MERGE, so the brief wins.
      "review-file.review.md": "Verdict FIX FIRST, 0 BLOCKING.",
      "report-only.md": "## Acceptance\n- [x] 1. Done.",
      "report-only.review.md": "Verdict FIX FIRST, 0 BLOCKING.",
      // Round 2 is under way with no verdict yet, so the older MERGE report must not show as ready.
      "round-pending.md": "## Review round 1: FIX FIRST\n## Review round 2 (Codex)",
      "round-pending.review.md": "Verdict: MERGE",
      "brief-review.md": "## Review round 1: FIX FIRST\n## Review round 2: MERGE\n```md\n## Review round 3: FIX FIRST\n```",
    };
    const readText = async (path: string) => files[path.split("/").at(-1)!] ?? null;
    const workers = [
      { cwd: `${worktreeRoot}/reader/src`, template: "reviewer-claude" },
      { cwd: `${worktreeRoot}/occupied`, template: "implementer-codex" },
    ];
    const result = await data.loadQueue({ exec, readText, repo, today: "2026-12-06" });
    expect(result.errors).toEqual([]);
    expect(result.queue.map((row) => [row.task, data.mergeQueueState(row, workers)])).toEqual([
      ["today-merge", "merged · a41c9e2"],
      ["review-file", "ready"],
      ["report-only", "review: FIX FIRST"],
      ["round-pending", "idle"],
      ["brief-review", "ready"],
      ["reader", "read-only"],
      ["occupied", "working"],
      ["unreviewed", "idle"],
    ]);
    const nextDay = await data.loadQueue({ exec, readText, repo, today: "2026-12-07" });
    expect(nextDay.queue.some(({ task }) => task === "today-merge")).toBe(false);
  });

  test("uses today's named Git merges for active and archived briefs", async () => {
    const today = "2026-12-07";
    const time = (date: string) => Date.parse(date) / 1000;
    const modified = time(today + "T08:00:00");
    const mergedAt = time(today + "T10:00:00");
    const yesterday = time("2026-12-06T22:30:00");
    const names = ["named-merge", "fast-forward", "earlier", "reused", "fallback", "unattributed", "off-main"];
    const worktrees = ["earlier", "reused"].map((name) => `worktree ${worktreeRoot}/${name}\0\0`).join("");
    const mergeCommits = [
      ["aaaaaaa1", mergedAt, "Merge branch 'fix/named-merge'"],
      ["aaaaaaa2", mergedAt, "Merge branch 'fix/reused'"],
      ["a3a3a3a3", mergedAt, "Merge branch 'fix/archived-merge'"],
    ] as const;
    const reflog = [
      ["bbbbbbb2", mergedAt, "merge feat/tools/fast-forward: Fast-forward"],
      ["b3b3b3b3", mergedAt, "merge fix/archived-fast-forward: Fast-forward"],
      ["fffffff6", mergedAt, "merge chore/off-main: Fast-forward"],
      ["ccccccc3", yesterday, "merge fix/earlier: Fast-forward"],
      ["ddddddd4", mergedAt, "merge ddddddd4: Fast-forward"],
    ] as const;
    const { exec, calls } = stubExec(({ command, args }) => {
      if (command === "zsh") return names.map((name) => {
        const mtime = name === "reused" ? mergedAt + 1 : modified;
        return `${name}.md\0${mtime}\0`;
      }).join("") + ["archived-merge", "archived-fast-forward", "reused"].map((name) => `done/${name}.md\0\0`).join("");
      if (args[0] === "worktree") return worktrees;
      if (args[0] === "log") {
        const rows = args.includes("--merges") ? mergeCommits : [
          ...mergeCommits.map(([sha, , subject]) => [sha, today, "p1 p2", subject]),
          ["bbbbbbb2", "2026-12-06", "p", "fix: committed before midnight"],
          ["ccccccc3", "2026-12-06", "p", "fix: previously merged"],
        ];
        return rows.map((fields) => fields.join("\0")).join("\n");
      }
      if (args[0] === "reflog") return reflog.map(([sha, at, action]) => (
        (args.includes("--date=unix") ? [sha, `main@{${at}}`, action] : [sha, action]).join("\0")
      )).join("\n");
      if (args[0] === "merge-base") return { code: args[2] === "fffffff6" ? 1 : 0, stdout: "", stderr: "" };
      throw new Error(`Unexpected command ${args.join(" ")}`);
    });
    const result = await data.loadQueue({
      exec, repo, today, readText: async (path: string) => path.endsWith("/fallback.md")
        ? `## Merged\nFast-forwarded into main at ddddddd4 on ${today}.`
        : path.endsWith("/fast-forward.md") ? `## Merged\nFast-forwarded into main at 0000000 on ${today}.` : "## Acceptance\n- [ ] Done",
    });

    expect(result.errors).toEqual([]);
    expect(result.queue.map(({ task, mergedSha }) => [task, mergedSha])).toEqual([
      ["named-merge", "aaaaaaa"], ["fast-forward", "bbbbbbb"],
      ["archived-merge", "a3a3a3a"], ["archived-fast-forward", "b3b3b3b"],
      ["fallback", "ddddddd"],
      ["earlier", undefined], ["reused", undefined],
    ]);
    expect(result.briefs.filter(({ merged }) => merged).map(({ name }) => name)).toEqual([
      "named-merge", "fast-forward", "fallback",
    ]);
    const queue = data.queuedBriefs(result.briefs, [], repo.main, result.worktrees, "sp1", (mergedAt + 5) * 1000);
    expect(queue).toEqual(["earlier", "reused", "unattributed", "off-main"]);
    for (const call of calls.filter(({ args }) => ["log", "reflog"].includes(args[0]))) {
      expect(call.args).toContain(`--since=${today} 00:00:00`);
    }
  });

  test("renders the five newest merges, one overflow line, and every unmerged worktree", async () => {
    const today = "2026-12-07";
    const morning = Date.parse(today + "T08:00:00") / 1000;
    const commits = [3, 1, 6, 5, 7, 2, 4].map((id) => [
      `aaaaaaa${id}`, morning + id * 60, `Merge branch 'fix/merge-${id}'`,
    ]);
    const active = ["in-progress", "awaiting-review"];
    const { exec } = stubExec(({ command, args }) => {
      if (command === "zsh") return commits.map(([, , subject]) => (
        `done/${subject.match(/merge-\d+/)?.[0]}.md\0\0`
      )).join("");
      if (args[0] === "log") return commits.map((entry) => entry.join("\0")).join("\n");
      if (args[0] === "reflog") return "";
      if (args[0] === "worktree") return active.map((name) => `worktree ${worktreeRoot}/${name}\0\0`).join("");
      throw new Error(`Unexpected command ${args.join(" ")}`);
    });
    const { queue } = await data.loadQueue({ exec, readText: async () => null, repo, today });
    const board = new data.default();
    Object.assign(board, { quota: { rows: [] }, queue: { rows: queue }, machine: { rows: null } });

    const rows = (await renderSections(board)).get("Merge queue")?.rows;
    expect(rows?.map((row) => typeof row === "string" ? row : (row as { task: string }).task)).toEqual([
      "merge-7", "merge-6", "merge-5", "merge-4", "merge-3", "2 more merged today", ...active,
    ]);
    expect(queue).toHaveLength(9);
  });

  test("shows today's Git merge candidates without opening archived brief bodies", async () => {
    const now = Date.parse("2026-12-07T08:00:00Z");
    const previousTz = process.env.TZ;
    const main = await mkdtemp(join(tmpdir(), "space-board-briefs-"));
    const briefDir = join(main, ".agents", "briefs");
    const recent = new Date(now - 60_000);
    const stale = new Date(now - 8 * 86_400_000);
    try {
      process.env.TZ = "UTC";
      setSystemTime(now);
      await mkdir(join(briefDir, "done"), { recursive: true });
      const briefs = [
        ["ready task.md", "## Result\n", recent],
        ["stale.md", "## Acceptance\n- [ ] Done", stale],
        ["finished.md", "## Result\nFinished.", recent],
        ["done/archived.md", "## Merged\nFast-forwarded into main at abc1234 on 2026-12-07.", recent],
        ["done/older.md", "## Merged\nFast-forwarded into main at def5678 on 2026-12-07.", recent],
        ["done/example.md", "~~~md\n## Merged at aaa1234 on 2026-12-07\n~~~", recent],
      ] as const;
      for (const [name, content, mtime] of briefs) {
        const file = join(briefDir, name);
        await writeFile(file, content);
        await utimes(file, mtime, mtime);
      }
      let listing = "";
      const exec = async (command: string, args: string[], options?: { cwd: string }) => {
        if (command === "git") {
          const stdout = args[0] === "worktree"
            ? `worktree ${main}\0\0worktree ${worktreeRoot}/archived\0\0worktree ${worktreeRoot}/older\0\0`
            : args[0] === "log"
              ? ["abc1234", now / 1000, "Merge branch 'feat/archived'"].join("\0") : "";
          return { code: 0, stdout, stderr: "" };
        }
        const proc = Bun.spawnSync([command, ...args], { cwd: options?.cwd });
        if (command === "zsh") listing = proc.stdout.toString();
        return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
      };
      const readText = mock(async (path: string) => {
        const file = Bun.file(path);
        return await file.exists() ? await file.text() : null;
      });
      const snapshot = await data.loadQueue({ exec, readText, repo: { main }, today: "2026-12-07" });

      expect(snapshot.errors).toEqual([]);
      expect(snapshot.queue.map((row) => [row.task, data.mergeQueueState(row, [])]))
        .toEqual([["archived", "merged · abc1234"]]);
      expect(listing).toContain("done/older.md\0");
      expect(listing).not.toContain("## Merged");
      expect(readText.mock.calls.map(([path]) => path)).toEqual(
        ["finished.md", "ready task.md", "stale.md"].map((name) => join(briefDir, name)),
      );
      expect(snapshot.briefs.map(({ name }) => name)).toEqual(["finished", "ready task", "stale"]);
      expect(await data.loadBriefs({ exec, readText, repo: { main }, names: ["archived"] }))
        .toEqual({ briefs: [], errors: [] });
      expect(data.queuedBriefs(snapshot.briefs, [], main, snapshot.worktrees, "sp1", now)).toEqual(["ready task"]);
    } finally {
      setSystemTime();
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
      await rm(main, { recursive: true, force: true });
    }
  });

  test("returns quota and preserves machine readings when one command rejects", async () => {
    const { exec, calls } = stubExec(({ command, args }) => {
      if (command === "zsh" && args[0] === "-c" && args[1] === "ai-usage --json") return JSON.stringify([
        { agent: "Claude", account: "work", left: 47, status: "usable", nextResetAt: null },
      ]);
      if (command === "cat" && args[0] === "/proc/meminfo") return "MemTotal: 4096000 kB\nMemAvailable: 2048000 kB\n";
      if (command === "cat" && args[0] === "/proc/loadavg") return "1.11 1.23 1.17 1/241 12\n";
      if (command === "nproc") throw new Error("could not run nproc");
      throw new Error(`unexpected command: ${command}`);
    });
    expect(await data.loadQuota({ exec })).toEqual({
      pools: [{ label: "Claude Work", used: 53, value: "47% left", tone: "dim" }], errors: [],
    });
    expect(calls).toEqual([{ command: "zsh", args: ["-c", "ai-usage --json"], timeout: 30_000 }]);
    expect(await data.loadMachine({ exec })).toEqual({
      machine: { totalMb: 4000, availableMb: 2000, load1: 1.11, cpus: null }, errors: [expect.stringContaining("could not run nproc")],
    });
  });
});

const okResult = (stdout: string) => ({ code: 0, stdout, stderr: "" });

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
    if (command === "git") return okResult(args[0] === "rev-parse" ? "/repo/.git\n" : "worktree /repo\0");
    return okResult(JSON.stringify(args[0] === "ls" ? { terminals } : details[args[1]]));
  });

  test("reads the space's machine and returns addresses this window can open", async () => {
    const exec = makeExec();
    const { workers, errors } = await data.loadWorkers({ exec, space: "vps/sp1", repo: { main: "/repo" } });
    expect(errors).toEqual([]);
    expect(workers.map(({ address }: { address: string }) => address)).toEqual(["vps/t2", "vps/t3"]);
    const on = (hc: boolean) => exec.mock.calls.filter(([command]) => (command === "hc") === hc).map(([, , options]) => options?.on);
    expect(new Set(on(false))).toEqual(new Set(["vps"]));
    expect(new Set(on(true))).toEqual(new Set([undefined])); // remote commands are limited, hc get is not
    expect(exec.mock.calls.some(([, args]) => args[1] === "t2")).toBe(false);
  });

  test("leaves a connected machine's workers out of a local space with the same folder", async () => {
    const exec = makeExec();
    const { workers } = await data.loadWorkers({ exec, space: "sp1", repo: { main: "/repo" } });
    expect(workers.map(({ address }: { address: string }) => address)).toEqual(["t2", "t3"]);
    expect(exec.mock.calls.some(([, , options]) => options && "on" in options)).toBe(false);
    expect(exec.mock.calls.some(([, args]) => args[1]?.startsWith("vps/"))).toBe(false);
  });
});

test("another machine's board drops the old machine's data and reads the new one", async () => {
  const herdr = await import("herdr");
  const focus = spyOn(herdr, "focused").mockReturnValue({ space: "vps/sp1", cwd: "/repo" } as never);
  const read = spyOn(herdr, "readTextFile").mockResolvedValue("brief" as never);
  try {
    const board = new data.default();
    Object.assign(board, { host: null, cwd: "/repo", repo: { main: "/repo" }, tasks: [{}], queue: { rows: ["old"] } });
    expect(board.followHost({ notify() {} })).toBe(true);
    expect(board).toMatchObject({ host: "vps", repo: null, queue: { rows: [], loaded: false }, machine: { rows: null } });
    expect(board.followHost({ notify() {} })).toBe(false);
    await board.readText()("/repo/a.md");
    expect(read).toHaveBeenCalledWith("/repo/a.md", { on: "vps" });
    Object.assign(board, { repo: { main: "/repo" }, polling: () => true });
    const spawn = mock(() => {});
    board.startWatch({ spawn });
    expect(spawn).not.toHaveBeenCalled();
    board.host = null;
    board.startWatch({ spawn });
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally {
    for (const spy of [focus, read]) spy.mockRestore();
  }
});
