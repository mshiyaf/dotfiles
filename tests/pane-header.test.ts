import { expect, mock, spyOn, test } from "bun:test";

// The mod runs inside Herdr, so stand in for the modules only Herdr provides.
// Bun shares module mocks across test files, so keep these three lines the same in every mod test.
mock.module("gpui-kit", () => ({ div: () => {}, image: () => {}, PathBuilder: {}, svg: () => {}, View: class {} }));
mock.module("gpui-base", () => ({ h_flex: () => {}, ScrollHandle: class {}, Scrollbar: {}, Textarea: {}, TextareaState: class {}, v_flex: () => {}, v_virtual_list: () => {}, VirtualListScrollHandle: class { static new() { return new this(); } } }));
mock.module("herdr", () => ({ checking() {}, closeOverlay() {}, exec() {}, focused() {}, home() {}, layout() {}, nextCommand() {}, panes() {}, props() {}, readTextFile() {}, run() {}, settings() {}, spaces() {}, theme() {}, watchFolder() {}, window() {} }));

const header = await import("../herdr-app/.config/herdr-app/mods/pane-header/main.js");
const detail = (session: string) => JSON.stringify({
  labels: { "agent-resume": JSON.stringify({ agent: "claude", session }) },
});

test("finds a safe Claude session ID in the hc get label", () => {
  expect(header.sessionFromDetail(detail("37a2-test_1"))).toBe("37a2-test_1");
  expect(header.sessionFromDetail("{}")).toBeNull();
  expect(header.sessionFromDetail("{invalid")).toBeNull();
  expect(header.sessionFromDetail(JSON.stringify({ labels: { "agent-resume": "{invalid" } }))).toBeNull();
  expect(header.sessionFromDetail(detail("../outside"))).toBeNull();
});

test("formats fresh details and omits missing values", () => {
  const data = { model: "Opus 5.5", account: "personal", fiveHour: 61.1, sevenDay: 15, context: 38.4, at: 1_000_000 };
  expect(header.formatClaudeDetails(data, 1_599_999)).toBe("Opus 5.5 · personal · 5h 61% · 7d 15% · ctx 38%");
  expect(header.formatClaudeDetails({ ...data, account: null, fiveHour: 0, sevenDay: null, context: "38" }, 1_000_000))
    .toBe("Opus 5.5 · 5h 0%");
  expect(header.formatClaudeDetails(data, 1_600_000)).toBe("");
  expect(header.formatClaudeDetails(data, 999_999)).toBe("");
  expect(header.formatClaudeDetails({ model: "Opus 5.5" }, 1_000_000)).toBe("");
});

test("only Claude terminal panes have a cache target", () => {
  expect(header.claudeTerminal({ terminal: "t1", program: { key: "claude" } })).toBe("t1");
  expect(header.claudeTerminal({ terminal: "t2", program: { key: "codex" } })).toBeNull();
  expect(header.claudeTerminal({ terminal: null, program: { key: "claude" } })).toBeNull();
  expect(header.claudeTerminal(null)).toBeNull();
});

test("limits reads by address, cadence, and window visibility", async () => {
  const herdr = await import("herdr");
  let now = 1_000_000;
  let shown = true;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const window = spyOn(herdr, "window").mockImplementation(() => ({ visible: shown }));
  const home = spyOn(herdr, "home").mockReturnValue("/home/fixture");
  const exec = spyOn(herdr, "exec").mockImplementation(async (_command, args) => ({
    code: 0, stdout: detail(args[1] === "t1" ? "session-one" : "session-two"), stderr: "",
  }));
  const read = spyOn(herdr, "readTextFile").mockImplementation(async () =>
    JSON.stringify({ model: "Opus", at: now }));
  try {
    const view = new header.default();
    view.init();
    const cancel = mock(() => {});
    let tick!: (cx: any) => void;
    let pending: Promise<void> | undefined;
    const cx = {
      timer: { every(interval: number, callback: (cx: any) => void) {
        expect(interval).toBe(5_000);
        tick = callback;
        return { cancel };
      } },
      spawn(task: (cx: any) => Promise<void>) { pending = task(cx); },
      notify: mock(() => {}),
    };
    const claude = { terminal: "t1", program: { key: "claude" } };
    expect(view.claudeDetails({ terminal: "t2", program: { key: "codex" } }, cx)).toBe("");
    expect(exec).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();

    view.claudeDetails(claude, cx);
    await pending;
    expect(exec).toHaveBeenCalledWith("hc", ["get", "t1"], { timeout: 2_500 });
    expect(read).toHaveBeenCalledWith("/home/fixture/.cache/claude-statusline/session-one.json");
    expect(view.claudeDetails(claude, cx)).toBe("Opus");
    now += 4_999;
    tick(cx);
    await pending;
    expect(read).toHaveBeenCalledTimes(1);
    now += 1;
    tick(cx);
    await pending;
    expect(read).toHaveBeenCalledTimes(2);
    expect(exec).toHaveBeenCalledTimes(1);

    now += 55_000;
    tick(cx);
    await pending;
    expect(exec).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(3);
    shown = false;
    now += 5_000;
    tick(cx);
    expect(view.claudeDetails(claude, cx)).toBe("");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(3);

    shown = true;
    view.claudeDetails({ ...claude, terminal: "t3" }, cx);
    await pending;
    expect(exec).toHaveBeenLastCalledWith("hc", ["get", "t3"], { timeout: 2_500 });
    expect(read).toHaveBeenLastCalledWith("/home/fixture/.cache/claude-statusline/session-two.json");
  } finally {
    read.mockRestore();
    exec.mockRestore();
    home.mockRestore();
    window.mockRestore();
    clock.mockRestore();
  }
});
