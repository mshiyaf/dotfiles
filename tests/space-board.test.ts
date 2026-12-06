import { describe, expect, mock, test } from "bun:test";

mock.module("herdr", () => ({ exec() {} }));

const data = await import("../herdr-app/.config/herdr-app/mods/space-board/data.js");

describe("space board worker and resource parsers", () => {
  test("changes quota tone only past the thresholds", () => {
    expect([null, 0, 50, 50.1, 80, 80.1, 100].map(data.quotaTone)).toEqual([
      "grey", "grey", "grey", "amber", "amber", "red", "red",
    ]);
  });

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
      address: "t7", parent: "t2",
      labels: { brief: "space-board-data", pool: "codex-personal", "herdr.space": "sp123" },
      status: { state: "blocked", msg: "Approval required" },
      foreground: { name: "codex", cwd: "/home/dev/dotfiles" },
    }));
    expect(detail).toEqual({
      address: "t7", parent: "t2", brief: "space-board-data", pool: "codex-personal",
      space: "sp123", status: "blocked", msg: "Approval required", foreground: "codex",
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
      hasResult: true,
    });
  });

  test("reserves explicit item numbers used in later review rounds", () => {
    const brief = "## Acceptance\n- [ ] Unnumbered\n## Review round 1\n- [ ] 1) Explicit\n## Progress\nItem 1: a commit\n";
    expect(data.parseBrief(brief, "reviewed")).toMatchObject({
      items: [{ n: 2, done: false }, { n: 1, done: true }], merged: false, hasResult: false,
    });
  });

  test("reads verdicts in reports and review headings with FIX FIRST taking priority", () => {
    expect(data.reviewVerdict("Verdict FIX FIRST, 0 BLOCKING.")).toBe("FIX FIRST");
    expect(data.reviewVerdict("## Review round 1: MERGE")).toBe("MERGE");
    expect(data.reviewVerdict("## Review round 1: MERGE\n## Review round 2: FIX FIRST")).toBe("FIX FIRST");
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

  test("reads usage from the binding quota and drops Antigravity", () => {
    const nextResetAt = 1796570000000;
    const pools = [
      { agent: "Codex", account: "personal", pool: "default", rows: [], left: 12, status: "usable", nextResetAt },
      { agent: "Claude", account: "work", pool: "default", rows: [], left: null, status: "unknown", nextResetAt: null },
      { agent: "Antigravity", account: "default", pool: "default", rows: [], left: null, status: "unknown", nextResetAt: null },
    ];
    expect(data.parsePools(JSON.stringify(pools))).toEqual([
      { agent: "Codex", account: "personal", used: 88, status: "usable", nextResetAt, tone: "red" },
      { agent: "Claude", account: "work", used: null, status: "unknown", nextResetAt: null, tone: "grey" },
    ]);
    expect(data.parsePools("invalid JSON")).toEqual([]);
  });
});
