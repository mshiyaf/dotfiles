import { expect, mock, spyOn, test } from "bun:test";

// The mod runs inside Herdr, so stand in for the modules only Herdr provides.
// Bun shares module mocks across test files, so keep these three lines the same in every mod test.
mock.module("gpui-kit", () => ({ div: () => {}, image: () => {}, PathBuilder: {}, svg: () => {}, View: class {} }));
mock.module("gpui-base", () => ({ h_flex: () => {}, ScrollHandle: class {}, Scrollbar: {}, Textarea: {}, TextareaState: class {}, v_flex: () => {}, v_virtual_list: () => {}, VirtualListScrollHandle: class { static new() { return new this(); } } }));
mock.module("herdr", () => ({ agents() {}, checking() {}, closeOverlay() {}, exec() {}, focused() {}, hc() {}, home() {}, layout() {}, nextCommand() {}, notify() {}, openOverlay() {}, panes() {}, props() {}, readTextFile() {}, run() {}, setShared() {}, settings() {}, shared() {}, spaces() {}, terminals() {}, theme() {}, watchFolder() {}, window() {} }));

const { default: FloatSpace } = await import("../herdr-app/.config/herdr-app/mods/float-space/main.js");

type CommandResult = { code: number, stdout: string, stderr: string };

function deferred() {
  return Promise.withResolvers<CommandResult>();
}

function launched(address: string) {
  return { code: 0, stdout: JSON.stringify({ address }), stderr: "" };
}

function listed(addresses: string[]) {
  return { code: 0, stdout: JSON.stringify({ terminals: addresses.map((address) => ({ address })) }), stderr: "" };
}

function tabState(count: number) {
  const tabs = Array.from({ length: count }, (_, index) => ({ address: `t${index + 1}`, title: `Terminal ${index + 1}` }));
  return { tabs, active: tabs[0]?.address ?? null, page: "terminal", notes: "", size: 1, sequence: count, started: true };
}

async function setup(initial: ReturnType<typeof tabState>, starts: Promise<CommandResult>[], list?: Promise<CommandResult>) {
  const herdr = await import("herdr");
  let stored = initial;
  let startCount = 0;
  const hc = spyOn(herdr, "hc").mockImplementation((args: string[]) => {
    const response = args[0] === "run" ? starts[startCount++] : args[0] === "ls" ? list : undefined;
    if (!response) throw new Error(`Unexpected hc call: ${args.join(" ")}`);
    return response;
  });
  const props = spyOn(herdr, "props").mockReturnValue({ role: "toggle" });
  // The live terminal list mirrors the saved tabs unless a test overrides it.
  const terminals = spyOn(herdr, "terminals").mockImplementation(
    () => stored.tabs.map((tab) => ({ address: tab.address, state: "live" })),
  );
  const notify = spyOn(herdr, "notify").mockImplementation(() => {});
  const focused = spyOn(herdr, "focused").mockReturnValue(null);
  const panes = spyOn(herdr, "panes").mockReturnValue([]);
  const run = spyOn(herdr, "run").mockImplementation(() => {});
  const spies = [
    hc, props, terminals, notify, focused, panes, run,
    spyOn(herdr, "shared").mockImplementation(() => stored),
    spyOn(herdr, "setShared").mockImplementation((_key, next) => { stored = next; }),
    spyOn(herdr, "openOverlay").mockReturnValue("float-window"),
    spyOn(herdr, "spaces").mockReturnValue([]),
    spyOn(herdr, "home").mockReturnValue("/tmp"),
  ];
  const live = (globalThis as typeof globalThis & { __floatSpace: Record<string, unknown> }).__floatSpace;
  const previousLive = { ...live };
  Object.assign(live, { window: null, generation: 0, returnPane: null, pending: 0, key: undefined, freshAddresses: new Set() });
  const pending: Promise<void>[] = [];
  const cx = {
    spawn: (task: () => Promise<void>) => { pending.push(task()); },
    focus_handle: () => ({ focus() {} }),
    stop_propagation() {},
  };

  return {
    cx, hc, live, pending, props, terminals, notify, focused, panes, run,
    get stored() { return stored; },
    get startCount() { return startCount; },
    restore() {
      for (const spy of spies) spy.mockRestore();
      for (const key of Object.keys(live)) {
        if (!(key in previousLive)) delete live[key];
      }
      Object.assign(live, previousLive);
    },
  };
}

test("concurrent adds reserve the last available tab", async () => {
  const first = deferred();
  const second = deferred();
  const mod = await setup(tabState(11), [first.promise, second.promise]);
  const view = new FloatSpace();

  try {
    view.add(mod.cx);
    view.add(mod.cx);
    first.resolve(launched("t301"));
    second.resolve(launched("t302"));
    await Promise.all(mod.pending);

    expect(mod.startCount).toBe(1);
    expect(mod.stored.tabs).toHaveLength(12);
    expect(mod.stored).toMatchObject({ active: "t301", sequence: 12 });
  } finally {
    mod.restore();
  }
});

test("a background terminal that died does not fill the tab limit", async () => {
  const start = deferred();
  const mod = await setup(tabState(12), [start.promise]);
  // t1 ended while the window stayed open; the other eleven are still live.
  mod.terminals.mockImplementation(() => mod.stored.tabs.map((tab) => ({ address: tab.address, state: tab.address === "t1" ? "finished" : "live" })));
  const view = new FloatSpace();

  try {
    view.add(mod.cx);
    expect(mod.startCount).toBe(1);
    start.resolve(launched("t901"));
    await mod.pending[0];
    expect(mod.stored.active).toBe("t901");
  } finally {
    mod.restore();
  }
});

test("a saved tab still holds its slot while the terminal list lags", async () => {
  const first = deferred();
  const second = deferred();
  const mod = await setup(tabState(11), [first.promise, second.promise]);
  // terminals() keeps listing only the original eleven after the new tab is saved.
  const listed = mod.stored.tabs.map((tab) => tab.address);
  mod.terminals.mockImplementation(() => listed.map((address) => ({ address, state: "live" })));
  const view = new FloatSpace();

  try {
    view.add(mod.cx);
    expect(mod.startCount).toBe(1);
    first.resolve(launched("t701"));
    await mod.pending[0];
    expect(mod.stored.tabs).toHaveLength(12);

    // The new tab is not in terminals() yet, but it still fills the last slot.
    view.add(mod.cx);
    expect(mod.startCount).toBe(1);
  } finally {
    mod.restore();
  }
});

test("a launched tab frees its slot after it is seen and disappears", async () => {
  const first = deferred();
  const second = deferred();
  const mod = await setup(tabState(11), [first.promise, second.promise]);
  const original = mod.stored.tabs.map((tab) => tab.address);
  let visible = original;
  mod.terminals.mockImplementation(() => visible.map((address) => ({ address, state: "live" })));
  const view = new FloatSpace();

  try {
    view.add(mod.cx);
    first.resolve(launched("t701"));
    await mod.pending[0];

    // The unseen launch still reserves the last slot.
    view.add(mod.cx);
    expect(mod.startCount).toBe(1);

    // Once listed as live, the address is no longer treated as freshly launched.
    visible = [...original, "t701"];
    view.add(mod.cx);
    expect(mod.startCount).toBe(1);

    // Its later disappearance frees the slot without waiting for show() to reconcile.
    visible = original;
    view.add(mod.cx);
    expect(mod.startCount).toBe(2);
    second.resolve(launched("t702"));
    await Promise.all(mod.pending);
  } finally {
    mod.restore();
  }
});

test("a reconciled launch frees its slot after it later disappears", async () => {
  const first = deferred();
  const second = deferred();
  const list = deferred();
  const mod = await setup(tabState(11), [first.promise, second.promise], list.promise);
  const original = mod.stored.tabs.map((tab) => tab.address);
  // The new address is absent before reconciliation and removed again afterward.
  mod.terminals.mockImplementation(() => original.map((address) => ({ address, state: "live" })));
  const view = new FloatSpace();

  try {
    view.add(mod.cx);
    first.resolve(launched("t701"));
    await mod.pending[0];
    expect(mod.stored.tabs).toHaveLength(12);

    // Reopening reconciles the launch while the user is away.
    view.key({ key: "escape", modifiers: {} }, mod.cx);
    view.init({}, mod.cx);
    list.resolve(listed([...original, "t701"]));
    await mod.pending[1];

    // Its later external removal must free the slot without another seen-by-Add cycle.
    view.add(mod.cx);
    expect(mod.startCount).toBe(2);
    second.resolve(launched("t702"));
    await mod.pending[2];
    expect(mod.stored.active).toBe("t702");
  } finally {
    mod.restore();
  }
});

test("a launch seen by reconciliation before its reply frees its slot after removal", async () => {
  const first = deferred();
  const second = deferred();
  const list = deferred();
  const mod = await setup(tabState(11), [first.promise, second.promise], list.promise);
  const original = mod.stored.tabs.map((tab) => tab.address);
  let visible = original;
  mod.terminals.mockImplementation(() => visible.map((address) => ({ address, state: "live" })));
  const view = new FloatSpace();

  try {
    view.add(mod.cx);
    expect(mod.startCount).toBe(1);

    // Reopen while the launch reply is still pending, after the terminal appears.
    visible = [...original, "t701"];
    view.init({}, mod.cx);
    list.resolve(listed(visible));
    await mod.pending[1];
    expect(mod.stored.tabs).toHaveLength(11);

    first.resolve(launched("t701"));
    await mod.pending[0];
    expect(mod.stored.tabs).toHaveLength(12);

    visible = original;
    view.add(mod.cx);
    expect(mod.startCount).toBe(2);
    second.resolve(launched("t702"));
    await mod.pending[2];
    expect(mod.stored.active).toBe("t702");
  } finally {
    mod.restore();
  }
});

test("a launch without an address saves nothing and reports an error", async () => {
  const start = deferred();
  const mod = await setup(tabState(1), [start.promise]);
  const view = new FloatSpace();

  try {
    view.add(mod.cx);
    // hc run exits 0 but its JSON has no address.
    start.resolve({ code: 0, stdout: JSON.stringify({}), stderr: "" });
    await mod.pending[0];

    expect(mod.stored.tabs.map((tab) => tab.address)).toEqual(["t1"]);
    expect(mod.notify).toHaveBeenCalledTimes(1);
    const [notification] = mod.notify.mock.calls[0] as [{ level: string, body: string }];
    expect(notification.level).toBe("error");
    expect(notification.body).toContain("address");

    // The rejected launch released its slot.
    view.add(mod.cx);
    expect(mod.startCount).toBe(2);
  } finally {
    mod.restore();
  }
});

test("a launch that finishes after hiding keeps the pane to return to", async () => {
  const start = deferred();
  const mod = await setup(tabState(1), [start.promise]);
  mod.panes.mockReturnValue([{ pane: "A" }, { pane: "B" }]);
  Object.assign(mod.live, { window: "float-window", generation: 1, returnPane: "A" });
  mod.focused.mockReturnValue({ pane: "A" });
  const view = new FloatSpace();

  try {
    view.add(mod.cx); // `+` while the window is open on pane A
    view.key({ key: "escape", modifiers: {} }, mod.cx); // Esc hides, focus returns to A
    expect(mod.live.window).toBeNull();

    // The user moves to pane B before the new shell finishes starting.
    mod.focused.mockReturnValue({ pane: "B" });
    start.resolve(launched("t601"));
    await mod.pending[0];
    expect(mod.live.returnPane).toBe("B");

    // Closing again returns focus to B, where the user is now.
    view.key({ key: "escape", modifiers: {} }, mod.cx);
    expect(mod.run).toHaveBeenLastCalledWith("pane.focus", { pane: "B" });
  } finally {
    mod.restore();
  }
});

test("a launch that finishes as the window closes keeps a known return pane", async () => {
  const start = deferred();
  const list = deferred();
  const mod = await setup(tabState(1), [start.promise], list.promise);
  Object.assign(mod.live, { window: "float-window", generation: 1, returnPane: "A" });
  mod.props.mockReturnValue({ role: "bar", generation: 1 });
  // Right after the overlay closes there may be no focused pane.
  mod.focused.mockReturnValue(null);
  const view = new FloatSpace();

  try {
    view.init({}, mod.cx);
    view.add(mod.cx);
    const closing = view.close(); // clears live.window, then waits for the terminal list
    expect(mod.live.window).toBeNull();

    start.resolve(launched("t801"));
    await mod.pending[0];
    // The known pane survives a null focus instead of being cleared.
    expect(mod.live.returnPane).toBe("A");

    list.resolve(listed(["t1", "t801"]));
    await closing;
  } finally {
    mod.restore();
  }
});

test("a failed launch releases its reserved tab", async () => {
  const first = deferred();
  const second = deferred();
  const mod = await setup(tabState(11), [first.promise, second.promise]);
  const view = new FloatSpace();

  try {
    view.add(mod.cx);
    first.resolve({ code: 1, stdout: "", stderr: "launch failed" });
    await mod.pending[0];

    view.add(mod.cx);
    expect(mod.startCount).toBe(2);
    second.resolve(launched("t303"));
    await mod.pending[1];
    expect(mod.stored.tabs).toHaveLength(12);
    expect(mod.stored).toMatchObject({ active: "t303", sequence: 12 });
  } finally {
    mod.restore();
  }
});

test("reopening retains an addition that completes while the terminal list loads", async () => {
  const start = deferred();
  const list = deferred();
  const mod = await setup(tabState(1), [start.promise], list.promise);
  mod.live.window = "float-window";

  try {
    new FloatSpace().add(mod.cx);
    new FloatSpace().init({}, mod.cx); // hide
    await mod.pending[1];
    expect(mod.live.window).toBeNull();
    new FloatSpace().init({}, mod.cx);
    expect(mod.hc).toHaveBeenCalledWith(["ls", "--json"]);

    start.resolve(launched("t201"));
    await mod.pending[0];
    expect(mod.stored.tabs.map((tab) => tab.address)).toEqual(["t1", "t201"]);

    list.resolve(listed(["t1"]));
    await mod.pending[2];
    expect(mod.stored.tabs.map((tab) => tab.address)).toEqual(["t1", "t201"]);
    expect(mod.stored.active).toBe("t201");
  } finally {
    mod.restore();
  }
});

test("concurrent adds retain both terminal tabs", async () => {
  const first = deferred();
  const second = deferred();
  const mod = await setup(tabState(0), [first.promise, second.promise]);
  const view = new FloatSpace();

  try {
    view.add(mod.cx);
    view.key({ key: "c", modifiers: {} }, mod.cx);
    expect(mod.startCount).toBe(2);

    first.resolve(launched("t101"));
    second.resolve(launched("t102"));
    await Promise.all(mod.pending);

    expect(mod.stored.tabs.map((tab) => tab.address)).toEqual(["t101", "t102"]);
    expect(mod.stored).toMatchObject({ active: "t102", sequence: 2 });
  } finally {
    mod.restore();
  }
});

test("closing an exited terminal saves a replacement even when the tab count stays the same", async () => {
  const start = deferred();
  const list = deferred();
  const nextStart = deferred();
  const initial = tabState(11);
  const surviving = initial.tabs.slice(1).map((tab) => tab.address);
  const mod = await setup(initial, [start.promise, nextStart.promise], list.promise);
  const view = new FloatSpace();
  Object.assign(mod.live, { window: "float-window", generation: 1 });
  mod.props.mockReturnValue({ role: "bar", generation: 1 });

  try {
    view.init({}, mod.cx);
    view.add(mod.cx);
    const closing = view.close();
    expect(mod.hc).toHaveBeenCalledWith(["ls", "--json"]);

    start.resolve(launched("t401"));
    await mod.pending[0];
    const expected = [...surviving, "t401"];
    list.resolve(listed(expected));
    await closing;
    expect(mod.stored.tabs.map((tab) => tab.address)).toEqual(expected);
    expect(mod.stored.active).toBe("t401");

    view.add(mod.cx);
    expect(mod.startCount).toBe(2);
    nextStart.resolve(launched("t402"));
    await mod.pending[1];
    expect(mod.stored.tabs).toHaveLength(12);
  } finally {
    mod.restore();
  }
});

test("overlapping first opens share one initial terminal launch", async () => {
  const start = deferred();
  const list = deferred();
  const mod = await setup({ ...tabState(0), started: false }, [start.promise], list.promise);

  try {
    new FloatSpace().init({}, mod.cx);
    new FloatSpace().init({}, mod.cx);
    list.resolve(listed([]));
    start.resolve(launched("t501"));
    await Promise.all(mod.pending);

    expect(mod.startCount).toBe(1);
    expect(mod.stored.tabs.map((tab) => tab.address)).toEqual(["t501"]);
    expect(mod.stored).toMatchObject({ active: "t501", started: true });
  } finally {
    mod.restore();
  }
});
