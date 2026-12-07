import { expect, mock, spyOn, test } from "bun:test";

if (!process.env.HERDR_WORKTREE_SUPPORT_TEST_CHILD) {
  // Bun cannot add sidebar-specific exports to a Herdr mock that another test has loaded.
  test("drops a removed worktree on the first sidebar refresh after focus", async () => {
    const child = Bun.spawn([process.execPath, "test", import.meta.path], {
      env: { ...process.env, HERDR_WORKTREE_SUPPORT_TEST_CHILD: "1" },
      stderr: "pipe",
    });
    const [code, output] = await Promise.all([child.exited, child.stderr.text()]);
    if (code !== 0) throw new Error(output);
  });
} else {
  // Use the shared mod-test stubs plus the sidebar-specific APIs.
  mock.module("gpui-kit", () => ({ div: () => {}, image: () => {}, PathBuilder: {}, svg: () => {}, View: class {} }));
  mock.module("gpui-base", () => ({ h_flex: () => {}, ScrollHandle: class {}, Scrollbar: {}, Textarea: {}, TextareaState: class {}, v_flex: () => {}, v_virtual_list: () => {}, VirtualListScrollHandle: class { static new() { return new this(); } } }));
  mock.module("herdr", () => ({ checking() {}, closeOverlay() {}, exec() {}, focused() {}, hc() {}, home() {}, layout() {}, machines: () => [], nextCommand() {}, openOverlay() {}, panes() {}, props() {}, readTextFile() {}, run() {}, setShared() {}, settings() {}, shared() {}, spaces() {}, theme() {}, watchFolder() {}, window() {} }));

  const herdr = await import("herdr");
  const { default: Sidebar } = await import("../herdr-app/.config/herdr-app/mods/worktree-support/main.js");

  test("drops a removed worktree on the first sidebar refresh after focus", async () => {
    const main = "/repo";
    const path = "/worktrees/task";
    const repo = JSON.stringify([null, `${main}/.git`]);
    const mainKey = JSON.stringify([null, main]);
    const key = JSON.stringify([null, path]);
    const space = { id: "space", folder: main, active: true };
    let active = false;
    let exists = true;
    const window = spyOn(herdr, "window").mockImplementation(() => ({ active }));
    const spaces = spyOn(herdr, "spaces").mockReturnValue([space]);
    const panes = spyOn(herdr, "panes").mockReturnValue([]);
    const exec = spyOn(herdr, "exec").mockImplementation(async (_cmd, args) => {
      if (args[0] === "worktree") return { code: 0, stdout: `worktree ${main}\n\n`
        + (exists ? `worktree ${path}\nbranch refs/heads/fix/task\n\n` : "") };
      return { code: 1, stdout: "" };
    });
    try {
      const sidebar = new Sidebar();
      Object.assign(sidebar, {
        git: { [mainKey]: { repo, top: main }, [key]: { repo, top: path } },
        checked: { [mainKey]: Date.now(), [key]: Date.now() },
        trees: {},
        at: {}, busy: {}, ready: {}, shown: new Set([space.id]), born: {},
        pending: new Set(), relist: new Set(), pendingTrees: new Set(), watching: new Set(),
        folded: new Set(), repoFolded: new Set(), removeCmd: {}, activity: {}, sig: {}, loadPrs: async () => {},
      });
      let jobs: Promise<unknown>[] = [];
      const cx = { spawn: (task) => { jobs.push(task(cx)); }, notify() {} };
      await sidebar.listTrees(repo, cx);
      await Promise.all(jobs);
      expect(sidebar.ordered().map(({ wt }) => wt?.path).filter(Boolean)).toEqual([path]);

      sidebar.checkNew(cx);
      exists = false;
      active = true;
      jobs = [];
      sidebar.checkNew(cx);
      await Promise.all(jobs);
      expect(sidebar.ordered().map(({ wt }) => wt?.path).filter(Boolean)).toEqual([]);
      expect(sidebar.git).not.toHaveProperty(key);
    } finally {
      exec.mockRestore();
      panes.mockRestore();
      spaces.mockRestore();
      window.mockRestore();
    }
  });
}
