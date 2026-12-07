import { expect, mock, spyOn, test } from "bun:test";

// The mod runs inside Herdr, so stand in for the modules only Herdr provides.
// Bun shares module mocks across test files, so keep these three lines the same in every mod test.
mock.module("gpui-kit", () => ({ div: () => {}, image: () => {}, PathBuilder: {}, svg: () => {}, View: class {} }));
mock.module("gpui-base", () => ({ h_flex: () => {}, ScrollHandle: class {}, Scrollbar: {}, Textarea: {}, TextareaState: class {}, v_flex: () => {}, v_virtual_list: () => {}, VirtualListScrollHandle: class { static new() { return new this(); } } }));
mock.module("herdr", () => ({ agents() {}, checking() {}, closeOverlay() {}, exec() {}, focused() {}, hc() {}, home() {}, layout() {}, nextCommand() {}, notify() {}, openOverlay() {}, panes() {}, props() {}, readTextFile() {}, run() {}, setShared() {}, settings() {}, shared() {}, spaces() {}, terminals() {}, theme() {}, watchFolder() {}, window() {} }));

const { default: FloatSpace } = await import("../herdr-app/.config/herdr-app/mods/float-space/main.js");

function deferred() {
  let resolve!: (value: { code: number, stdout: string, stderr: string }) => void;
  const promise = new Promise<{ code: number, stdout: string, stderr: string }>((done) => { resolve = done; });
  return { promise, resolve };
}

function tabState(count: number) {
  const tabs = Array.from({ length: count }, (_, index) => ({ address: `t${index + 1}`, title: `Terminal ${index + 1}` }));
  return { tabs, active: tabs[0]?.address ?? null, page: "terminal", notes: "", size: 1, sequence: count, started: true };
}

test("concurrent adds reserve the last available tab", async () => {
  const herdr = await import("herdr");
  const starts = [deferred(), deferred()];
  let stored: any = tabState(11);
  let startCount = 0;
  const spies = [
    spyOn(herdr, "shared").mockImplementation(() => stored),
    spyOn(herdr, "setShared").mockImplementation((_key, next) => { stored = next; }),
    spyOn(herdr, "hc").mockImplementation(() => starts[startCount++].promise),
    spyOn(herdr, "openOverlay").mockReturnValue("float-window"),
    spyOn(herdr, "panes").mockReturnValue([]),
    spyOn(herdr, "focused").mockReturnValue(null),
    spyOn(herdr, "spaces").mockReturnValue([]),
    spyOn(herdr, "home").mockReturnValue("/tmp"),
  ];
  const live = (globalThis as any).__floatSpace;
  const previousLive = { ...live };
  Object.assign(live, { window: null, generation: 0, returnPane: null, pending: 0 });
  const pending: Promise<void>[] = [];
  const cx = { spawn: (task: () => Promise<void>) => { pending.push(task()); } };
  const view = new FloatSpace();

  try {
    view.add(cx);
    view.add(cx);
    starts[0].resolve({ code: 0, stdout: JSON.stringify({ address: "t301" }), stderr: "" });
    starts[1].resolve({ code: 0, stdout: JSON.stringify({ address: "t302" }), stderr: "" });
    await Promise.all(pending);

    expect(startCount).toBe(1);
    expect(stored.tabs).toHaveLength(12);
    expect(stored).toMatchObject({ active: "t301", sequence: 12 });
  } finally {
    for (const spy of spies) spy.mockRestore();
    Object.assign(live, previousLive);
  }
});

test("a failed launch releases its reserved tab", async () => {
  const herdr = await import("herdr");
  const starts = [deferred(), deferred()];
  let stored: any = tabState(11);
  let startCount = 0;
  const spies = [
    spyOn(herdr, "shared").mockImplementation(() => stored),
    spyOn(herdr, "setShared").mockImplementation((_key, next) => { stored = next; }),
    spyOn(herdr, "hc").mockImplementation(() => starts[startCount++].promise),
    spyOn(herdr, "openOverlay").mockReturnValue("float-window"),
    spyOn(herdr, "panes").mockReturnValue([]),
    spyOn(herdr, "focused").mockReturnValue(null),
    spyOn(herdr, "spaces").mockReturnValue([]),
    spyOn(herdr, "home").mockReturnValue("/tmp"),
  ];
  const live = (globalThis as any).__floatSpace;
  const previousLive = { ...live };
  Object.assign(live, { window: null, generation: 0, returnPane: null, pending: 0 });
  const pending: Promise<void>[] = [];
  const cx = { spawn: (task: () => Promise<void>) => { pending.push(task()); } };
  const view = new FloatSpace();

  try {
    view.add(cx);
    starts[0].resolve({ code: 1, stdout: "", stderr: "launch failed" });
    await pending[0];

    view.add(cx);
    expect(startCount).toBe(2);
    starts[1].resolve({ code: 0, stdout: JSON.stringify({ address: "t303" }), stderr: "" });
    await pending[1];
    expect(stored.tabs).toHaveLength(12);
    expect(stored).toMatchObject({ active: "t303", sequence: 12 });
  } finally {
    for (const spy of spies) spy.mockRestore();
    Object.assign(live, previousLive);
  }
});

test("reopening retains an addition that completes while the terminal list loads", async () => {
  const herdr = await import("herdr");
  const start = deferred();
  const list = deferred();
  let stored: any = tabState(1);
  const spies = [
    spyOn(herdr, "shared").mockImplementation(() => stored),
    spyOn(herdr, "setShared").mockImplementation((_key, next) => { stored = next; }),
    spyOn(herdr, "hc").mockImplementation((args) => args[0] === "run" ? start.promise : list.promise),
    spyOn(herdr, "openOverlay").mockReturnValue("float-window"),
    spyOn(herdr, "panes").mockReturnValue([]),
    spyOn(herdr, "focused").mockReturnValue(null),
    spyOn(herdr, "spaces").mockReturnValue([]),
    spyOn(herdr, "home").mockReturnValue("/tmp"),
    spyOn(herdr, "props").mockReturnValue({ role: "toggle" }),
  ];
  const live = (globalThis as any).__floatSpace;
  const previousLive = { ...live };
  Object.assign(live, { window: "float-window", generation: 0, returnPane: null });
  const pending: Promise<void>[] = [];
  const cx = { spawn: (task: () => Promise<void>) => { pending.push(task()); } };

  try {
    new FloatSpace().add(cx);
    new FloatSpace().init({}, cx); // hide
    await pending[1];
    expect(live.window).toBeNull();
    new FloatSpace().init({}, cx);
    expect(herdr.hc).toHaveBeenCalledWith(["ls", "--json"]);

    start.resolve({ code: 0, stdout: JSON.stringify({ address: "t201" }), stderr: "" });
    await pending[0];
    expect(stored.tabs.map((tab: { address: string }) => tab.address)).toEqual(["t1", "t201"]);

    list.resolve({ code: 0, stdout: JSON.stringify({ terminals: [{ address: "t1" }] }), stderr: "" });
    await pending[2];
    expect(stored.tabs.map((tab: { address: string }) => tab.address)).toEqual(["t1", "t201"]);
    expect(stored.active).toBe("t201");
  } finally {
    for (const spy of spies) spy.mockRestore();
    Object.assign(live, previousLive);
  }
});

test("concurrent adds retain both terminal tabs", async () => {
  const herdr = await import("herdr");
  const starts = [deferred(), deferred()];
  let stored: any = { tabs: [], active: null, page: "terminal", notes: "", size: 1, sequence: 0, started: true };
  let startCount = 0;
  const spies = [
    spyOn(herdr, "shared").mockImplementation(() => stored),
    spyOn(herdr, "setShared").mockImplementation((_key, next) => { stored = next; }),
    spyOn(herdr, "hc").mockImplementation(() => starts[startCount++].promise),
    spyOn(herdr, "openOverlay").mockReturnValue("float-window"),
    spyOn(herdr, "panes").mockReturnValue([]),
    spyOn(herdr, "focused").mockReturnValue(null),
    spyOn(herdr, "spaces").mockReturnValue([]),
    spyOn(herdr, "home").mockReturnValue("/tmp"),
  ];
  const previousLive = (globalThis as any).__floatSpace;
  (globalThis as any).__floatSpace = { window: null, generation: 0, returnPane: null };
  const pending: Promise<void>[] = [];
  const cx = { spawn: (task: () => Promise<void>) => { pending.push(task()); } };
  const view = new FloatSpace();

  try {
    view.add(cx);
    view.add(cx);
    expect(startCount).toBe(2);

    starts[0].resolve({ code: 0, stdout: JSON.stringify({ address: "t101" }), stderr: "" });
    starts[1].resolve({ code: 0, stdout: JSON.stringify({ address: "t102" }), stderr: "" });
    await Promise.all(pending);

    expect(stored.tabs.map((tab: { address: string }) => tab.address)).toEqual(["t101", "t102"]);
    expect(stored).toMatchObject({ active: "t102", sequence: 2 });
  } finally {
    for (const spy of spies) spy.mockRestore();
    if (previousLive === undefined) delete (globalThis as any).__floatSpace;
    else (globalThis as any).__floatSpace = previousLive;
  }
});

test("closing an exited terminal saves a replacement even when the tab count stays the same", async () => {
  const herdr = await import("herdr");
  const start = deferred();
  const list = deferred();
  const nextStart = deferred();
  let stored = tabState(11);
  const surviving = stored.tabs.slice(1);
  const starts = [start, nextStart];
  let startCount = 0;
  const spies = [
    spyOn(herdr, "shared").mockImplementation(() => stored),
    spyOn(herdr, "setShared").mockImplementation((_key, next) => { stored = next; }),
    spyOn(herdr, "hc").mockImplementation((args) => args[0] === "run" ? starts[startCount++].promise : list.promise),
    spyOn(herdr, "openOverlay").mockReturnValue("float-window"),
    spyOn(herdr, "panes").mockReturnValue([]),
    spyOn(herdr, "focused").mockReturnValue(null),
    spyOn(herdr, "spaces").mockReturnValue([]),
    spyOn(herdr, "home").mockReturnValue("/tmp"),
    spyOn(herdr, "props").mockReturnValue({ role: "bar", generation: 1 }),
  ];
  const live = (globalThis as any).__floatSpace;
  const previousLive = { ...live };
  Object.assign(live, { window: "float-window", generation: 1, returnPane: null, pending: 0 });
  const pending: Promise<void>[] = [];
  const cx = { spawn: (task: () => Promise<void>) => { pending.push(task()); } };
  const view = new FloatSpace();
  view.role = "bar";

  try {
    view.add(cx);
    const closing = view.close();
    expect(herdr.hc).toHaveBeenCalledWith(["ls", "--json"]);

    start.resolve({ code: 0, stdout: JSON.stringify({ address: "t401" }), stderr: "" });
    await pending[0];
    list.resolve({ code: 0, stdout: JSON.stringify({ terminals: [...surviving, { address: "t401" }] }), stderr: "" });
    await closing;
    expect(stored.tabs.map((tab) => tab.address)).toEqual([...surviving.map((tab) => tab.address), "t401"]);
    expect(stored.active).toBe("t401");

    view.add(cx);
    expect(startCount).toBe(2);
    nextStart.resolve({ code: 0, stdout: JSON.stringify({ address: "t402" }), stderr: "" });
    await pending[1];
    expect(stored.tabs).toHaveLength(12);
  } finally {
    for (const spy of spies) spy.mockRestore();
    Object.assign(live, previousLive);
  }
});

test("overlapping first opens share one initial terminal launch", async () => {
  const herdr = await import("herdr");
  const start = deferred();
  const list = deferred();
  let stored = { ...tabState(0), started: false };
  let startCount = 0;
  const spies = [
    spyOn(herdr, "shared").mockImplementation(() => stored),
    spyOn(herdr, "setShared").mockImplementation((_key, next) => { stored = next; }),
    spyOn(herdr, "hc").mockImplementation((args) => {
      if (args[0] === "ls") return list.promise;
      startCount++;
      return start.promise;
    }),
    spyOn(herdr, "openOverlay").mockReturnValue("float-window"),
    spyOn(herdr, "panes").mockReturnValue([]),
    spyOn(herdr, "focused").mockReturnValue(null),
    spyOn(herdr, "spaces").mockReturnValue([]),
    spyOn(herdr, "home").mockReturnValue("/tmp"),
    spyOn(herdr, "props").mockReturnValue({ role: "toggle" }),
  ];
  const live = (globalThis as any).__floatSpace;
  const previousLive = { ...live };
  Object.assign(live, { window: null, generation: 0, returnPane: null, pending: 0 });
  const pending: Promise<void>[] = [];
  const cx = { spawn: (task: () => Promise<void>) => { pending.push(task()); } };

  try {
    new FloatSpace().init({}, cx);
    new FloatSpace().init({}, cx);
    list.resolve({ code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" });
    start.resolve({ code: 0, stdout: JSON.stringify({ address: "t501" }), stderr: "" });
    await Promise.all(pending);

    expect(startCount).toBe(1);
    expect(stored.tabs.map((tab) => tab.address)).toEqual(["t501"]);
    expect(stored).toMatchObject({ active: "t501", started: true });
  } finally {
    for (const spy of spies) spy.mockRestore();
    Object.assign(live, previousLive);
  }
});
