import { describe, expect, mock, spyOn, test } from "bun:test";

// The mod runs inside Herdr, so stand in for the modules only Herdr provides.
// Bun shares module mocks across test files, so keep these three lines the same in every mod test.
mock.module("gpui-kit", () => ({ div: () => {}, image: () => {}, PathBuilder: {}, svg: () => {}, View: class {} }));
mock.module("gpui-base", () => ({ h_flex: () => {}, ScrollHandle: class {}, Scrollbar: {}, Textarea: {}, TextareaState: class {}, v_flex: () => {}, v_virtual_list: () => {}, VirtualListScrollHandle: class { static new() { return new this(); } } }));
mock.module("herdr", () => ({ agents() {}, checking() {}, closeOverlay() {}, exec() {}, focused() {}, hc() {}, home() {}, layout() {}, nextCommand() {}, notify() {}, openOverlay() {}, panes() {}, props() {}, readTextFile() {}, run() {}, setShared() {}, settings() {}, shared() {}, spaces() {}, terminals() {}, theme() {}, watchFolder() {}, window() {} }));

const { default: Overview } = await import("../herdr-app/.config/herdr-app/mods/agent-deck-overview/main.js");

describe("agent deck keyboard movement", () => {
  test.each(["up", "k", "down", "j", "left", "h", "right", "l"])("does nothing for %s with no live terminals", (key) => {
    const view = new Overview();
    const notify = mock(() => {});
    Object.assign(view, { tab: "terminals", grid: [[]], selected: null, scrolls: {} });

    expect(() => view.key({ key }, { notify })).not.toThrow();
    expect(view.selected).toBeNull();
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("agent deck terminal previews", () => {
  test("uses the configured terminal font", async () => {
    const herdr = await import("herdr");
    const configured = spyOn(herdr, "settings").mockReturnValue({ font: "Custom Mono", font_family: "Wrong Mono" });
    const fonts: string[] = [];
    let element: any;
    element = new Proxy({}, {
      get(_target, property) {
        if (property === "when") return (condition: boolean, callback: (element: unknown) => void) => {
          if (condition) callback(element);
          return element;
        };
        if (property === "font_family") return (font: string) => {
          fonts.push(font);
          return element;
        };
        return () => element;
      },
    });
    const base = await import("gpui-base");
    const kit = await import("gpui-kit");
    const spies = [
      configured,
      spyOn(base, "v_flex").mockReturnValue(element),
      spyOn(base, "h_flex").mockReturnValue(element),
      spyOn(kit, "div").mockReturnValue(element),
    ];
    const view = new Overview();
    Object.assign(view, { preview: { t1: ["last line"] }, selected: null });
    const terminal = {
      address: "t1",
      program: { shell: true },
      foreground: { argv: [], cwd: "/tmp" },
      status: "idle",
    };

    try {
      view.term({}, terminal, true, null, null, 0, () => {});
      expect(fonts).toEqual(["Custom Mono"]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
