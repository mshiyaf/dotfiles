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

test("reopening retains an addition that completes while the terminal list loads", async () => {
  const herdr = await import("herdr");
  const start = deferred();
  const list = deferred();
  let stored: any = { tabs: [], active: null, page: "terminal", notes: "", size: 1, sequence: 0, started: true };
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
  Object.assign(live, { window: null, generation: 0, returnPane: null });
  const pending: Promise<void>[] = [];
  const cx = { spawn: (task: () => Promise<void>) => { pending.push(task()); } };

  try {
    new FloatSpace().add(cx);
    new FloatSpace().init({}, cx);

    start.resolve({ code: 0, stdout: JSON.stringify({ address: "t201" }), stderr: "" });
    await pending[0];
    expect(stored.tabs.map((tab: { address: string }) => tab.address)).toEqual(["t201"]);

    list.resolve({ code: 0, stdout: JSON.stringify({ terminals: [{ address: "t201" }] }), stderr: "" });
    await pending[1];
    expect(stored.tabs.map((tab: { address: string }) => tab.address)).toEqual(["t201"]);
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
