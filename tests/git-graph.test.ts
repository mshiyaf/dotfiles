import { describe, expect, mock, test } from "bun:test";

// The mod runs inside Herdr, so stand in for the modules only Herdr provides.
// Bun shares module mocks across test files, so keep these three lines the same in every mod test.
mock.module("gpui-kit", () => ({ div: () => {}, image: () => {}, PathBuilder: {}, svg: () => {}, View: class {} }));
mock.module("gpui-base", () => ({ h_flex: () => {}, ScrollHandle: class {}, Scrollbar: {}, Textarea: {}, TextareaState: class {}, v_flex: () => {}, v_virtual_list: () => {}, VirtualListScrollHandle: class { static new() { return new this(); } } }));
mock.module("herdr", () => ({ agents() {}, checking() {}, closeOverlay() {}, exec() {}, focused() {}, hc() {}, home() {}, layout() {}, nextCommand() {}, notify() {}, openOverlay() {}, panes() {}, props() {}, readTextFile() {}, run() {}, setShared() {}, settings() {}, shared() {}, spaces() {}, terminals() {}, theme() {}, watchFolder() {}, window() {} }));

const { default: GitGraph, age, diffArgs, layoutLanes, logArgs, numstatArgs, parseLog, parseNumstat, parseRefs } = await import("../herdr-app/.config/herdr-app/mods/git-graph/main.js");

const commit = (hash: string, ...parents: string[]) => ({ hash, parents });

describe("git graph lanes", () => {
  test("a straight history stays in one lane", () => {
    const rows = layoutLanes([commit("c", "b"), commit("b", "a"), commit("a")]);
    expect(rows.map((r) => r.lane)).toEqual([0, 0, 0]);
    expect(rows[2].segments).toEqual([[0, 0, 0, 0.5, 0]]);
  });

  test("a merge opens a lane for its second parent and it closes at the fork", () => {
    const rows = layoutLanes([commit("m", "a", "b"), commit("b", "base"), commit("a", "base"), commit("base")]);
    expect(rows.map((r) => r.lane)).toEqual([0, 1, 0, 0]);
    expect(rows[0].segments).toContainEqual([0, 0.5, 1, 1, 1]);
    // Both lanes wait for the base, and lane 1 curves into it.
    expect(rows[3].segments).toContainEqual([1, 0, 0, 0.5, 1]);
    expect(rows[3].width).toBe(1);
  });

  test("branch tips that aren't reached yet take free lanes", () => {
    const rows = layoutLanes([commit("x", "base"), commit("y", "base"), commit("base")]);
    expect(rows.map((r) => r.lane)).toEqual([0, 1, 0]);
  });

  test("a closed lane is reused", () => {
    const rows = layoutLanes([commit("x", "base"), commit("y", "base"), commit("base", "root"), commit("z", "root"), commit("root")]);
    expect(rows[3].lane).toBe(1);
  });
});

describe("git graph navigation", () => {
  test.each([
    ["first", -1, "a"],
    ["last", 1, "b"],
  ])("keeps the %s commit selected at a boundary", (_boundary, by, selected) => {
    const view = new GitGraph();
    const select = mock(() => {});
    Object.assign(view, {
      rows: [{ commit: commit("a") }, { commit: commit("b") }],
      selected,
      select,
    });

    view.move(by, {});

    expect(select).not.toHaveBeenCalled();
    expect(view.selected).toBe(selected);
  });
});

describe("git graph parsing", () => {
  test("reads refs as git decorates them", () => {
    expect(parseRefs("HEAD -> main, tag: v1, origin/main, feat")).toEqual([
      { kind: "current", name: "main" },
      { kind: "tag", name: "v1" },
      { kind: "remote", name: "origin/main" },
      { kind: "branch", name: "feat" },
    ]);
    expect(parseRefs("")).toEqual([]);
  });

  test("reads log records, including a root commit", () => {
    const record = (...fields: string[]) => `${fields.join("\0")}\x01\n`;
    const [first, root] = parseLog(record("aaaa", "aa", "bbbb", "HEAD -> main", "Me", "me@x", "100", "subject one") + record("bbbb", "bb", "", "", "Me", "me@x", "90", "root"));
    expect(first).toMatchObject({ hash: "aaaa", short: "aa", parents: ["bbbb"], author: "Me", time: 100, subject: "subject one" });
    expect(root).toMatchObject({ hash: "bbbb", parents: [], refs: [], subject: "root" });
  });

  test("All branches is glola and Current is glol", () => {
    expect(logArgs({ all: true, remotes: true, limit: 300 })).toContain("--all");
    expect(logArgs({ all: true, remotes: false, limit: 300 })).toContain("--exclude=refs/remotes/*");
    expect(logArgs({ all: false, remotes: true, limit: 300 })).toContain("HEAD");
    expect(logArgs({ all: false, remotes: true, limit: 300 })).not.toContain("--all");
  });

  test("shortens ages", () => {
    expect([age(1000, 1030), age(1000, 1000 + 120), age(1000, 1000 + 7200), age(1000, 1000 + 86400 * 3)]).toEqual(["now", "2m", "2h", "3d"]);
  });

  test("reads NUL numstat records for plain edits", () => {
    expect(parseNumstat("1\t2\tsrc/a b.js\0-\t-\timg.png\0")).toEqual([
      { added: "1", removed: "2", path: "src/a b.js" },
      { added: "-", removed: "-", path: "img.png" },
    ]);
  });

  test.each([
    ["a literal arrow in a filename", "1\t2\tnotes => draft.md\0", { added: "1", removed: "2", path: "notes => draft.md" }],
    ["an arrow in a rename destination", "3\t4\t\0old.txt\0report => 2026.txt\0", { added: "3", removed: "4", path: "report => 2026.txt" }],
    ["literal braces in a rename destination", "5\t6\t\0dir/old/f\0dir/{new}/f\0", { added: "5", removed: "6", path: "dir/{new}/f" }],
    ["a plain rename", "7\t8\t\0dir/a/f\0dir/b/f\0", { added: "7", removed: "8", path: "dir/b/f" }],
  ])("reads %s from NUL numstat", (_name, stdout, file) => {
    expect(parseNumstat(stdout)).toEqual([file]);
  });
});

describe("git graph file diff", () => {
  test("passes the selected path as a literal pathspec", () => {
    expect(diffArgs("abc", "report[1] => 2026.txt").slice(-3)).toEqual(["abc", "--", ":(top,literal)report[1] => 2026.txt"]);
  });

  test("a literal pathspec selects only that file in a real repo", () => {
    const { spawnSync } = require("node:child_process");
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "git-graph-literal-"));
    try {
      const git = (...args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
      git("init", "-q");
      fs.writeFileSync(path.join(repo, "report[1].txt"), "a\n");
      fs.writeFileSync(path.join(repo, "report1.txt"), "b\n");
      git("add", ".");
      git("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "init");
      const out = git(...diffArgs("HEAD", "report[1].txt")).stdout;
      expect(out).toContain("report[1].txt");
      expect(out).not.toContain("report1.txt");
      fs.mkdirSync(path.join(repo, "sub"));
      const fromSub = spawnSync("git", diffArgs("HEAD", "report[1].txt"), { cwd: path.join(repo, "sub"), encoding: "utf8" }).stdout;
      expect(fromSub).toContain("report[1].txt");
      const relative = spawnSync("git", ["-c", "diff.relative=true", ...diffArgs("HEAD", "report[1].txt")], { cwd: path.join(repo, "sub"), encoding: "utf8" }).stdout;
      expect(relative).toContain("report[1].txt");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("every listed file opens a diff from a subfolder with diff.relative", () => {
    const { spawnSync } = require("node:child_process");
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "git-graph-listing-"));
    try {
      fs.mkdirSync(path.join(repo, "sub"));
      fs.writeFileSync(path.join(repo, "sub", "inner.txt"), "a\n");
      fs.writeFileSync(path.join(repo, "outer.txt"), "b\n");
      spawnSync("git", ["-C", repo, "init", "-q"]);
      spawnSync("git", ["-C", repo, "add", "."]);
      spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "init"]);
      const git = (...args: string[]) => spawnSync("git", ["-c", "diff.relative=true", ...args], { cwd: path.join(repo, "sub"), encoding: "utf8" });
      const files = parseNumstat(git(...numstatArgs("HEAD")).stdout);
      expect(files.map((f) => f.path).sort()).toEqual(["outer.txt", "sub/inner.txt"]);
      for (const { path: file } of files) {
        const out = git(...diffArgs("HEAD", file)).stdout;
        expect(out).toContain(file);
      }
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
