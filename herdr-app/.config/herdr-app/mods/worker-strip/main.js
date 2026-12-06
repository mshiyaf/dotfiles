import { div, View } from "gpui-kit";
import { h_flex, ScrollHandle, v_flex } from "gpui-base";
import { checking, exec, focused, layout, settings, theme, window } from "herdr";

const COMMAND_TIMEOUT = 2500;
const POLL_INTERVAL = 3000;

// The hc parsers, command helper, worker selection, status order and visibility
// guard come from space-board. Stowed mods cannot import from sibling folders.
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function readHcListing(json) {
  const listing = parseJson(json);
  if (!Array.isArray(listing?.terminals)) return null;
  return listing.terminals
    .filter((row) => row?.state === "live" && typeof row.address === "string" && row.address)
    .map(({ address, agent = null, status = null, where = null, cwd = null }) => (
      { address, agent, status, where, cwd }
    ));
}

export function parseHcGet(json) {
  const row = parseJson(json);
  if (typeof row?.address !== "string" || !row.address) return null;
  return {
    address: row.address,
    name: row.name ?? null,
    parent: row.parent ?? null,
    template: row.template ?? null,
    brief: row.labels?.brief ?? null,
    pool: row.labels?.pool ?? null,
    space: row.labels?.["herdr.space"] ?? null,
    status: row.status?.state ?? null,
    foregroundCwd: row.foreground?.cwd ?? null,
  };
}

export const WORKER_ORDER = Object.freeze({ blocked: 0, error: 1, working: 2, idle: 3, done: 4, merged: 5 });

export function workerState(status) {
  return Object.hasOwn(WORKER_ORDER, status) ? status : "idle";
}

async function commandOutput(exec, errors, command, args) {
  const label = [command, ...args].join(" ");
  try {
    const result = await exec(command, args, { timeout: COMMAND_TIMEOUT });
    if (result.code === 0 && typeof result.stdout === "string") return result.stdout;
    errors.push(`${label}: ${result.stderr?.trim() || `exit ${result.code}`}`);
  } catch (error) {
    errors.push(`${label}: ${error?.message ?? String(error)}`);
  }
  return null;
}

// hc reports the foreground program as `agent`, so a background build or a shell left after an
// agent exits is not a worker. Same list as the Noctalia agents plugin (usage.py HC_AGENTS).
const AGENT_ALIASES = { "claude-code": "claude", cmd: "commandcode", "command-code": "commandcode" };
const AGENT_PROGRAMS = new Set(["claude", "codex", "amp", "commandcode", "agy", "antigravity", "opencode", "pi",
  "gemini", "gemini-cli", "kimi", "kimi-code"]);
export function isAgentProgram(name) {
  return typeof name === "string" && AGENT_PROGRAMS.has(AGENT_ALIASES[name] ?? name);
}

export async function loadWorkers({ exec, space, isCurrent = () => true }) {
  const errors = [];
  const output = await commandOutput(exec, errors, "hc", ["ls", "--json"]);
  if (output === null || !isCurrent()) return { workers: [], errors };
  const listing = readHcListing(output);
  if (listing === null) return { workers: [], errors: ["hc ls: invalid terminal listing"] };

  // The listing omits parent and labels. Only known agent programs can be workers.
  const rows = await Promise.all(listing.filter((row) => isAgentProgram(row.agent)).map(async (terminal) => {
    const output = await commandOutput(exec, errors, "hc", ["get", terminal.address]);
    const detail = parseHcGet(output);
    if (!detail || detail.address !== terminal.address) {
      if (output !== null) errors.push(`hc get ${terminal.address}: invalid terminal detail`);
      return null;
    }
    return { ...terminal, ...detail, status: workerState(detail.status ?? terminal.status) };
  }));
  const known = rows.filter(Boolean);
  const parents = new Set(known.map((worker) => worker.parent).filter(Boolean));
  const all = known.filter((worker) => worker.parent || (worker.brief && !parents.has(worker.address)));
  const workers = all.filter((worker) => space && worker.space === space)
    .sort((a, b) => WORKER_ORDER[a.status] - WORKER_ORDER[b.status]);
  return { workers, errors };
}

// Reviewer templates and status colors follow the space board.
const isReviewer = (worker) => worker.template?.startsWith("reviewer") === true;

export function workerDisplayState(worker) {
  const state = workerState(worker.status);
  return state === "working" && isReviewer(worker) ? "reviewing" : state;
}

export function workerColor(t, state) {
  if (state === "blocked" || state === "error") return t.blocked;
  if (state === "working") return t.working;
  if (state === "reviewing") return t.ansi5;
  if (state === "done" || state === "merged") return t.done;
  return t.dim;
}

function mono(el) {
  const font = settings()?.font;
  return el.font_family(typeof font === "string" ? font : "JetBrains Mono");
}

export function stripVisible(node, windowVisible) {
  if (!windowVisible || !node || node.hidden) return false;
  return node.id === "strip" || (node.children ?? []).some((child) => stripVisible(child, windowVisible));
}

const visible = () => stripVisible(layout(), window()?.visible);

export default class WorkerStrip extends View {
  init() {
    this.workerSpace = null;
    this.workers = null;
    this.workerError = false;
    this.workerRequest = null;
    this.timer = null;
    this.selected = null;
    this.tabsScroll = ScrollHandle.new();
  }

  start(cx) {
    if (this.timer) return;
    this.timer = cx.timer.every(POLL_INTERVAL, (cx) => {
      if (visible()) this.refreshWorkers(cx);
      else this.stop();
    });
    this.refreshWorkers(cx);
  }

  stop() {
    this.timer?.cancel();
    this.timer = null;
    this.workerRequest = null;
  }

  close() {
    this.stop();
  }

  refreshWorkers(cx) {
    const space = this.workerSpace;
    if (!space || this.workerRequest) return;
    const request = {};
    const isCurrent = () => this.workerRequest === request && visible() && focused()?.space === space;
    this.workerRequest = request;
    cx.spawn(async (cx) => {
      try {
        if (!isCurrent()) return;
        const { workers, errors } = await loadWorkers({ exec, space, isCurrent });
        if (!isCurrent()) return;
        const previousIndex = this.workers?.findIndex((worker) => worker.address === this.selected);
        this.workers = workers;
        const index = Math.max(0, workers.findIndex((worker) => worker.address === this.selected));
        this.selected = workers[index]?.address ?? null;
        if (index !== previousIndex) this.tabsScroll.scroll_to_item(index);
        this.workerError = errors.length > 0;
        cx.notify();
      } finally {
        if (this.workerRequest === request) this.workerRequest = null;
      }
    });
  }

  selectWorker(index, cx) {
    this.selected = this.workers[index].address;
    this.tabsScroll.scroll_to_item(index);
    cx.notify();
  }

  renderTabs(t) {
    const tabs = this.workers.map((worker, index) => {
      const selected = worker.address === this.selected;
      const label = div().min_w(0).truncate().child(worker.name || worker.address);
      return h_flex().id(`worker-${worker.address}`).flex_none().max_w(160)
        .items_center().gap(6).px(9).py(3).rounded(5)
        .text_color(selected ? t.foreground : t.muted)
        .when(selected, (el) => el.bg(t.selected))
        .hover((el) => el.bg(t.hover))
        .on_click((_event, cx) => this.selectWorker(index, cx))
        .child(div().size(7).rounded(4).flex_none().bg(workerColor(t, workerDisplayState(worker))))
        .child(worker.name ? label : mono(label));
    });
    return h_flex().gap(8).items_center().px(8).pt(5).flex_none()
      .child(h_flex().id("worker-tabs").flex_1().min_w(0).items_center().gap(2)
        .overflow_x_scroll().track_scroll(this.tabsScroll).children(tabs))
      .child(div().text_size(11).text_color(t.dim).max_w("50%").truncate()
        .child("Tab next · Enter split · Esc hide"));
  }

  render(cx) {
    const space = focused()?.space ?? null;
    if (space !== this.workerSpace) {
      this.stop();
      this.workerSpace = space;
      this.workers = null;
      this.selected = null;
      this.workerError = false;
    }
    // Hidden layout blocks retain their view instances and timers.
    if (!checking() && visible()) this.start(cx);
    else this.stop();

    const t = theme();
    const root = v_flex().size_full().min_h(0).min_w(0).bg(t.background).text_size(12)
      .child(div().h(1).w_full().flex_none().bg(t.border));
    const note = this.workerError ? "Could not load all worker details"
      : !space || checking() || this.workers?.length === 0 ? "No workers in this space"
      : this.workers === null ? "Loading…" : null;
    return root.when(this.workers?.length > 0, (el) => el.child(this.renderTabs(t)))
      .when(note, (el) => el.child(div().px(14).py(8).text_size(11)
      .text_color(this.workerError ? t.blocked : t.dim).child(note)));
  }
}
