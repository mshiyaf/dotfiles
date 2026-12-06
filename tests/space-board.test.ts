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
