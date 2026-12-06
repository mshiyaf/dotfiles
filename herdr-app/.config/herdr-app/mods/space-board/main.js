// Space board: the brief checklists, workers, merge queue and machine for the space's repo.
// Toggled with Ctrl+Shift+A or Ctrl+B a (`mod.open:space-board`); Esc hides it.
// Data and parsing live in ./data.js; this file only draws and schedules.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { exec, readTextFile, watchFolder, window, focused, home, checking, props, closeOverlay, run, theme } from "herdr";
import { loadRepo, loadWorkers, loadBriefs, loadQueue, loadQuota, loadMachine, quotaTone, workerState } from "./data.js";

const SECTIONS = ["Brief", "Workers", "Merge queue", "Machine and quota"];

// ai-usage reads logins, so it runs at most once per 5 minutes however often the board opens.
// Module scope: the last good answer outlives a hide and restore (and a reopened board).
const QUOTA_TTL = 300000;
let quotaCache = null; // { at, result }
let quotaLoad = null;
function cachedQuota() {
  if (quotaCache && Date.now() - quotaCache.at < QUOTA_TTL) return Promise.resolve(quotaCache.result);
  quotaLoad ??= loadQuota({ exec }).then((result) => {
    if (!result.errors?.length) quotaCache = { at: Date.now(), result };
    return result;
  }).finally(() => { quotaLoad = null; });
  return quotaLoad;
}

// A section's data: loading until the first answer, then ready with rows or an error.
const fresh = (rows) => ({ loaded: false, rows, error: null });

const visible = () => window()?.visible !== false; // no window (herdr-app check) counts as visible
const stateOf = (w) => w.state ?? workerState(w.status);
const needsYou = (w) => ["blocked", "error"].includes(stateOf(w));
const isReviewer = (w) => /review/i.test(`${w.brief ?? ""} ${w.pool ?? ""}`);
// "#rrggbb" plus an alpha byte; anything else is returned as it came.
const tint = (c, a) => (/^#[0-9a-f]{6}$/i.test(c ?? "") ? `${c}${a}` : c);
const gb = (mb) => `${(mb / 1024).toFixed(1)} GB`;

export default class SpaceBoard extends View {
  init(_props, cx) {
    this.cwd = focused()?.cwd ?? null; // read before the board takes the keyboard
    this.repo = null;
    this.repoLoad = null;
    this.workers = fresh([]);
    this.briefs = fresh([]);
    this.queue = fresh([]);
    this.machine = fresh(null);
    this.quota = fresh([]);
    this.scroll = ScrollHandle.new();
    this.rowIndex = {}; // worker address -> its child index in the scroll area
    this.armed = null; // the worker Enter was pressed on, opened when the key is released
    this.selected = null; // address of the worker row the keyboard is on
    this.tasks = [];
    this.watch = null;
    this.watching = false;
    this.watchGen = 0;
    this.runId = 0; // bumped by stop(): what started before it is stale
    this.briefNames = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.start(cx);
  }

  // Timers run only while the window is visible. They stop themselves when it is not,
  // and render starts them again as soon as it is drawn visible.
  start(cx) {
    if (this.tasks.length || checking()) return; // a check must not run the loaders (ai-usage reads logins)
    const tick = (ms, fn) => cx.timer.every(ms, (cx) => (visible() ? fn(cx) : this.stop()));
    this.tasks = [
      tick(3000, (cx) => { this.refreshWorkers(cx); this.refreshMachine(cx); }),
      tick(10000, (cx) => { this.refreshQueue(cx); if (!this.watching) this.refreshBriefs(cx); }),
      tick(300000, (cx) => this.refreshQuota(cx)),
    ];
    if (this.repo?.main) this.startWatch(cx); // the repo is cached across a hide and restore
    this.refreshWorkers(cx);
    this.refreshMachine(cx);
    this.refreshQueue(cx);
    this.refreshQuota(cx);
  }

  stop() {
    for (const t of this.tasks) t.cancel();
    this.tasks = [];
    this.runId++; // answers still in flight must not start anything
    this.stopWatch();
  }

  // The repo follows the focused terminal's folder; the board itself taking focus leaves it as it was.
  ensureRepo(cx) {
    const cwd = focused()?.cwd ?? null;
    if (cwd && cwd !== this.cwd) {
      this.cwd = cwd;
      this.repoLoad = null;
    }
    // One load at a time: the workers and queue ticks both ask.
    const runId = this.runId;
    this.repoLoad ??= loadRepo({ exec, cwd: this.cwd }).then((repo) => {
      if ((repo?.main ?? null) !== (this.repo?.main ?? null)) this.resetSections(); // another repo shows none of the old one
      this.repo = repo ?? null;
      if (!repo?.main) this.repoLoad = null; // a failed or timed-out lookup is asked again next tick
      if (runId === this.runId) this.startWatch(cx);
      return this.repo;
    });
    return this.repoLoad;
  }

  // Rows belong to one repo: switching repos drops them, and an answer for the old repo is ignored.
  resetSections() {
    this.workers = fresh([]);
    this.briefs = fresh([]);
    this.queue = fresh([]);
    this.briefNames = null;
    this.selected = null;
  }

  refreshWorkers(cx) {
    cx.spawn(async (cx) => {
      const repo = await this.ensureRepo(cx);
      const w = await loadWorkers({ exec, repo, home: home() });
      if (repo !== this.repo) return;
      this.setSection("workers", w.workers, w.errors);
      cx.notify();
      const names = [...new Set(w.workers.map((x) => x.brief).filter(Boolean))].sort();
      if (names.join("\n") !== this.briefNames) this.refreshBriefs(cx);
    });
  }

  refreshBriefs(cx) {
    if (!this.tasks.length) return; // hidden: nothing reloads until the board is shown again
    const names = [...new Set(this.workers.rows.map((x) => x.brief).filter(Boolean))].sort();
    this.briefNames = names.join("\n");
    const repo = this.repo;
    cx.spawn(async (cx) => {
      const b = await loadBriefs({ readText: readTextFile, repo, names });
      if (repo !== this.repo) return;
      this.setSection("briefs", b.briefs, b.errors);
      cx.notify();
    });
  }

  refreshQueue(cx) {
    cx.spawn(async (cx) => {
      const repo = await this.ensureRepo(cx);
      const q = await loadQueue({ exec, readText: readTextFile, repo });
      if (repo !== this.repo) return;
      this.setSection("queue", q.queue, q.errors);
      cx.notify();
    });
  }

  refreshMachine(cx) {
    cx.spawn(async (cx) => {
      const m = await loadMachine({ exec });
      const m0 = m.machine;
      const none = !m0 || (m0.availableMb == null && m0.load1 == null); // every probe failed
      this.setSection("machine", none ? null : m0, m.errors.length ? m.errors : none ? ["no machine data"] : []);
      cx.notify();
    });
  }

  refreshQuota(cx) {
    cx.spawn(async (cx) => {
      const q = await cachedQuota();
      this.setSection("quota", q.pools, q.errors);
      cx.notify();
    });
  }

  // Briefs reload when anything in the briefs folder changes. Cancelled with the timers.
  startWatch(cx) {
    this.stopWatch();
    if (!this.repo?.main || !this.tasks.length) return;
    const gen = ++this.watchGen;
    const dir = `${this.repo.main}/.agents/briefs`;
    cx.spawn(async (cx) => {
      while (gen === this.watchGen) {
        const p = watchFolder(dir);
        this.watch = p;
        this.watching = true;
        try {
          await p;
        } catch {
          this.watching = false; // no such folder: the queue timer reloads briefs instead
          return;
        }
        if (gen !== this.watchGen) return;
        this.refreshBriefs(cx);
      }
    });
  }

  stopWatch() {
    this.watchGen++;
    this.watch?.cancel?.();
    this.watch = null;
    this.watching = false;
  }

  async close() {
    this.stop();
  }

  setSection(key, rows, errors) {
    const has = Array.isArray(rows) ? rows.length > 0 : rows != null;
    this[key] = { loaded: true, rows, error: has || !errors?.length ? null : errors[0] };
  }

  // Opens the worker's terminal. It never types into it: a prompt is answered there, not here.
  open(address) {
    if (address) run("agent.focus", { terminal: address });
  }

  // The row the keyboard is on: the selected worker, else the first.
  current() {
    const rows = this.workers.rows;
    return rows.find((w) => w.address === this.selected) ?? rows[0] ?? null;
  }

  move(step, cx) {
    const rows = this.workers.rows;
    if (!rows.length) return;
    const i = Math.max(0, rows.findIndex((w) => w.address === this.current()?.address));
    this.selected = rows[Math.min(rows.length - 1, Math.max(0, i + step))].address;
    const at = this.rowIndex[this.selected];
    if (at != null) this.scroll.scroll_to_item(at);
    cx.notify();
  }

  // Every key the board handles is consumed, and a held key repeats nothing: Enter focuses
  // a terminal, so a repeat must never reach it (it could accept that terminal's prompt).
  key(e, cx) {
    const step = { up: -1, k: -1, down: 1, j: 1 }[e.key];
    if (!step && !["enter", "escape"].includes(e.key)) return;
    cx.stop_propagation();
    if (e.is_held) return;
    if (step) return this.move(step, cx);
    // Enter acts on release, so the key is up before the terminal takes the keyboard.
    if (e.key === "enter") { this.armed = this.current()?.address ?? null; return; }
    this.hide();
  }

  keyUp(e, cx) {
    if (e.key !== "enter") return;
    cx.stop_propagation();
    const address = this.armed;
    this.armed = null;
    this.open(address);
  }

  hide() {
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  label(t, text) {
    return div().text_size(10).font_semibold().text_color(t.dim).child(text.toUpperCase());
  }

  divider(t) {
    return div().h(1).w_full().bg(t.border).flex_none();
  }

  note(t, text, color) {
    return div().text_size(11).text_color(color ?? t.dim).child(text);
  }

  // Loading, error or empty note for a section, or null when it has rows to draw.
  stateNote(t, s, empty) {
    if (!s.loaded) return this.note(t, "Loading...");
    if (s.error) return this.note(t, `Could not load: ${s.error}`, t.blocked);
    if (!s.rows || (Array.isArray(s.rows) && !s.rows.length)) return this.note(t, empty);
    return null;
  }

  // A section is its label and rows as direct children of the scroll area (so a row can be scrolled to),
  // with a divider before every section but the first.
  section(t, name, body, first) {
    return [...(first ? [] : [this.divider(t).mt(4)]), this.label(t, name), ...body];
  }

  briefBlock(t, b) {
    const done = b.items.filter((i) => i.done).length;
    const open = b.items.filter((i) => !i.done);
    return v_flex().gap(2)
      .child(h_flex().gap(6).justify_between()
        .child(div().text_size(12).truncate().child(b.name))
        .child(div().text_size(11).text_color(done === b.items.length && b.items.length ? t.ansi2 : t.muted).child(`${done}/${b.items.length}`)))
      .children(open.map((i) => div().text_size(11).text_color(t.muted).truncate().child(`- ${i.n ? `${i.n}. ` : ""}${i.text}`)));
  }

  workerColor(t, w) {
    if (needsYou(w)) return t.blocked;
    if (stateOf(w) === "working") return isReviewer(w) ? t.ansi5 : t.working;
    if (stateOf(w) === "done") return t.ansi2;
    return t.dim;
  }

  workerRow(t, w, selected) {
    const color = this.workerColor(t, w);
    const state = needsYou(w) ? "needs you" : isReviewer(w) && stateOf(w) === "working" ? "reviewing" : stateOf(w);
    return v_flex().id(`w-${w.address}`).gap(2).px(6).py(4).rounded(3)
      .on_click(() => this.open(w.address))
      .when(selected && !needsYou(w), (el) => el.bg(t.selected))
      .when(needsYou(w), (el) => el.bg(tint(t.blocked, selected ? "40" : "22")))
      .child(h_flex().gap(6).items_center()
        .child(div().text_size(11).text_color(t.muted).child(w.address))
        .child(div().text_size(12).flex_1().truncate().child(w.agent ?? ""))
        .child(div().text_size(11).text_color(t.dim).child(w.pool ?? ""))
        .child(div().text_size(11).text_color(color).child(state)))
      .when(w.brief, (el) => el.child(div().text_size(11).text_color(t.dim).truncate().child(w.brief)))
      .when(needsYou(w) && w.prompt, (el) => el.child(div().text_size(11).text_color(t.foreground).child(w.prompt)))
      .when(needsYou(w), (el) => el.child(div().text_size(10).text_color(t.blocked).child("Enter to open")));
  }

  verdict(t, review) {
    if (review === "MERGE") return div().text_size(11).text_color(t.ansi2).child("MERGE");
    if (review === "FIX FIRST") return div().text_size(11).text_color(t.blocked).child("FIX FIRST");
    return div().text_size(11).text_color(t.dim).child("no review");
  }

  queueRow(t, q) {
    return h_flex().gap(6).items_center()
      .child(div().text_size(12).flex_1().truncate().child(q.task))
      .child(div().text_size(11).text_color(t.muted).child(q.ahead == null ? "-" : `+${q.ahead}`))
      .when(q.dirty, (el) => el.child(div().text_size(11).text_color(t.working).child("dirty")))
      .child(this.verdict(t, q.review));
  }

  bar(t, pct, tone) {
    const color = tone === "red" ? t.blocked : tone === "amber" ? t.working : t.dim;
    return div().h(4).w_full().rounded(2).bg(t.raised).child(div().h(4).rounded(2).bg(color).w(`${Math.max(0, Math.min(100, pct))}%`));
  }

  poolRow(t, p) {
    const tone = quotaTone(p.used);
    return v_flex().gap(3)
      .child(h_flex().gap(6).justify_between()
        .child(div().text_size(11).truncate().child(`${p.agent} ${p.account ?? ""}`.trim()))
        .child(div().text_size(11).text_color(t.muted).child(p.used == null ? "-" : `${Math.round(p.used)}%`)))
      .child(this.bar(t, p.used ?? 0, tone));
  }

  machineRows(t) {
    const m = this.machine.rows;
    const avail = m.availableMb;
    const cpus = m.cpus;
    const perCpu = cpus && m.load1 != null ? m.load1 / cpus : null;
    return [
      h_flex().justify_between().child(div().text_size(11).text_color(t.muted).child("Available memory")).child(div().text_size(11).child(avail == null ? "-" : gb(avail))),
      h_flex().justify_between().child(div().text_size(11).text_color(t.muted).child("Load per CPU")).child(div().text_size(11).child(perCpu == null ? "-" : perCpu.toFixed(2))),
    ];
  }

  render(cx) {
    if (visible() && !this.tasks.length) this.start(cx);
    const t = theme();
    const kids = [];

    const briefNote = this.stateNote(t, this.briefs, "No live worker has a brief");
    kids.push(...this.section(t, SECTIONS[0], briefNote ? [briefNote] : this.briefs.rows.map((b) => this.briefBlock(t, b)), true));

    const workerNote = this.stateNote(t, this.workers, "No workers in this repo");
    const head = kids.length + 2; // the divider and label come before the first worker row
    kids.push(...this.section(t, SECTIONS[1], workerNote ? [workerNote] : this.workers.rows.map((w) => this.workerRow(t, w, w.address === this.current()?.address))));
    this.rowIndex = Object.fromEntries(this.workers.rows.map((w, i) => [w.address, head + i]));

    const queueNote = this.stateNote(t, this.queue, "Nothing waiting to merge");
    kids.push(...this.section(t, SECTIONS[2], queueNote ? [queueNote] : this.queue.rows.map((q) => this.queueRow(t, q))));

    const machineNote = this.stateNote(t, this.machine, "No machine data");
    const quotaNote = this.stateNote(t, this.quota, "No quota data");
    kids.push(...this.section(t, SECTIONS[3], [
      ...(machineNote ? [machineNote] : this.machineRows(t)),
      ...(quotaNote ? [quotaNote] : this.quota.rows.map((p) => this.poolRow(t, p))),
    ]));

    return v_flex().id("space-board").size_full().bg(t.surface).px(10).text_size(12).text_color(t.foreground)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .on_key_up((e, cx) => this.keyUp(e, cx))
      .child(v_flex().id("space-board-scroll").flex_1().gap(6).py(8).overflow_y_scrollbar().track_scroll(this.scroll).children(kids));
  }
}
