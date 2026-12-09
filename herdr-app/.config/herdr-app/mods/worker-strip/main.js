import { div, View } from "gpui-kit";
import { h_flex, ScrollHandle, v_flex } from "gpui-base";
import { checking, exec, focused, layout, nextCommand, panes, run, settings, theme, window } from "herdr";

const COMMAND_TIMEOUT = 2500;
const POLL_INTERVAL = 3000;
const WORKTREE_TTL = 10_000;
const PREVIEW_LINES = 6;
const EXTRA_PREVIEW_ROWS = 4;
const LINE_HEIGHT = 16;
const PREVIEW_PADDING = 14;
const LINE_NUMBER_WIDTH = 20;
const MONO_CHAR_WIDTH = 7.8; // Budget 0.65 em per character at the strip's 12 px font size.
const HEIGHT_KEY = "height";
// Keep the compact size in step with the initial strip size in the Workspace layout.
const COMPACT_HEIGHT = 32;
const PREVIEW_HEIGHT = 150;

// Count complete rows in the measured area below the header.
export function previewCapacity(height) {
  if (!Number.isFinite(height)) return PREVIEW_LINES;
  return Math.max(0, Math.floor(height / LINE_HEIGHT));
}

function previewRowLimit(height) {
  const capacity = previewCapacity(height);
  return capacity > 0 ? capacity + EXTRA_PREVIEW_ROWS : 0;
}

function readStoredHeight() {
  try {
    const height = Number(localStorage.getItem(HEIGHT_KEY));
    return Number.isFinite(height) && height > COMPACT_HEIGHT ? height : null;
  } catch {
    return null;
  }
}

function storeHeight(height) {
  try {
    localStorage.setItem(HEIGHT_KEY, String(height));
  } catch {
    // Without storage the height is only kept until the mod reloads.
  }
}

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
    .map(({ address, agent = null, status = null, cwd = null }) => (
      { address, agent, status, cwd }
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
    turn: Number.isInteger(row.turn) && row.turn >= 0 ? row.turn : null,
    foregroundCwd: row.foreground?.cwd ?? null,
  };
}

export const WORKER_ORDER = Object.freeze({ blocked: 0, error: 1, working: 2, idle: 3, done: 4, merged: 5 });

export function workerState(status) {
  return Object.hasOwn(WORKER_ORDER, status) ? status : "idle";
}

async function commandOutput(exec, errors, command, args, options = {}) {
  const label = [command, ...args].join(" ");
  try {
    const result = await exec(command, args, { timeout: COMMAND_TIMEOUT, ...options });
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
const AGENT_PROGRAMS = new Set(["claude", "codex", "amp", "commandcode", "agy", "antigravity", "pi",
  "gemini", "gemini-cli", "kimi", "kimi-code"]);
export function isAgentProgram(name) {
  return typeof name === "string" && AGENT_PROGRAMS.has(AGENT_ALIASES[name] ?? name);
}

async function cachedRepoLookup(cache, key, now, read) {
  let entry = cache?.get(key);
  if (!entry || now >= entry.expiresAt) {
    entry = { result: read(), expiresAt: now + WORKTREE_TTL };
    cache?.set(key, entry);
  }
  const result = await entry.result;
  if (result.errors?.length && cache?.get(key) === entry) cache.delete(key);
  return result;
}

async function repoPaths(exec, errors, cwd, cache, now) {
  const { main } = await cachedRepoLookup(cache?.roots, cwd, now, async () => {
    // A space can be outside Git and still have workers labelled with its space ID.
    const output = await commandOutput(exec, [], "git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd });
    const commonDir = output?.trimEnd();
    return { main: commonDir?.endsWith("/.git") ? commonDir.slice(0, -5) || "/" : null };
  });
  if (!main) return [];
  const result = await cachedRepoLookup(cache?.paths, main, now, async () => {
    const errors = [];
    const listing = await commandOutput(exec, errors, "git", ["worktree", "list", "--porcelain", "-z"], { cwd: main });
    const fields = (listing ?? "").split("\0").filter((field) => field.startsWith("worktree "));
    return { errors, paths: [main, ...fields.map((field) => field.slice("worktree ".length))] };
  });
  errors.push(...result.errors);
  return result.paths;
}

function worksIn(worker, path) {
  return !!path && [worker.foregroundCwd, worker.cwd]
    .some((cwd) => cwd === path || cwd?.startsWith(`${path.replace(/\/$/, "")}/`));
}

export async function loadWorkers({ exec, space, cwd, repoCache, now = Date.now(), isCurrent = () => true }) {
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
  const paths = space && cwd && all.some((worker) => !worker.space)
    ? await repoPaths(exec, errors, cwd, repoCache, now) : [];
  const workers = all.filter((worker) => space && (worker.space ? worker.space === space : paths.some((path) => worksIn(worker, path))))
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

export function workerPool(pool) {
  return pool?.replaceAll("-", " ") ?? "";
}

// Where the worker runs: `wt/<task>` inside a worktree (`.../worktrees/<repo>/<task>/...`,
// subfolders included), else just the folder name, since the main checkout is not a worktree.
export function workerPlace(cwd) {
  const parts = String(cwd ?? "").split(/[/\\]+/).filter(Boolean);
  // Anchor on Herdr's own .herdr/worktrees, else the first "worktrees", so a repo or task that is
  // itself named "worktrees" cannot move the root.
  const herdr = parts.findIndex((part, i) => part === ".herdr" && parts[i + 1] === "worktrees");
  const at = herdr >= 0 ? herdr + 1 : parts.indexOf("worktrees");
  if (at >= 0 && parts.length > at + 2) return "wt/" + parts[at + 2];
  return parts.at(-1) ?? null;
}

export function previewHeader(worker) {
  // The launch directory stays at the worktree root if the agent changes folders.
  const place = workerPlace(worker.cwd ?? worker.foregroundCwd);
  return [
    workerPool(worker.pool),
    worker.turn == null ? null : "turn " + worker.turn,
    place,
  ].filter(Boolean).join(" · ");
}

export function stripAnsi(text) {
  return text
    // OSC supports BEL or ST. Other control strings terminate with ST.
    .replace(/(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c)/g, "")
    .replace(/(?:\x1b[P_X^]|[\x90\x98\x9e\x9f])[\s\S]*?(?:\x1b\\|\x9c)/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]|[\x7f-\x9f]/g, "")
    .replace(/\r\n/g, "\n")
    // A lone carriage return starts a new update on the same output line.
    .replace(/(^|\n)[^\n]*\r/g, "$1")
    .replace(/[\x00-\x08\x0b-\x1f]/g, "");
}

const INPUT_RULE = /^(?:─{3,}|━{3,}|-{5,}\s*$)/;

function permissionBoxStart(lines, footer) {
  const question = lines.findLastIndex((line, i) => i < footer && /^Do you want to .+\?$/.test(line.trim()));
  if (question === -1 || !lines.slice(question + 1, footer).some((line) => /^\s*❯\s*\d+\./.test(line))) return null;
  const rule = lines.findLastIndex((line, i) => i < question && INPUT_RULE.test(line.trimStart()));
  return rule === -1 ? question : rule;
}

function previewEnd(lines, agent) {
  const claude = agent === "claude" || AGENT_ALIASES[agent] === "claude";
  if (agent === "codex" && /^\s*Press enter to confirm or esc to cancel\b/.test(lines.at(-1) ?? "")) {
    return lines.length;
  }
  const codexHint = lines.findLastIndex((line) => /^\s*(?:← for agents · )?\? for shortcuts\b/.test(line));
  // Only wrapped draft text and footer rows can follow the composer.
  const codexPrompt = lines.findLastIndex((line, i) => i !== codexHint && /^\S/.test(line) && !/^› \d+\./.test(line));
  for (let i = lines.length - 1; i >= 0; i--) {
    const prompt = lines[i].trimStart();
    if (claude && /^Esc to cancel\b/.test(prompt)) {
      const start = permissionBoxStart(lines, i);
      if (start !== null) return start;
    }
    const bashPrompt = claude && lines[i].startsWith("!");
    if (!bashPrompt && !/^(?:[❯›](?=\s|$)|> Ask your question\b)/.test(prompt)) continue;
    const previous = lines[i - 1]?.trimStart() ?? "";

    if (prompt.startsWith("›") && (agent === "codex" || i < codexHint || prompt === "› Ask Codex to do anything")) {
      if (i === codexPrompt) {
        return INPUT_RULE.test(previous) || /^⚠ \d+h limit: .* · \/status\s*$/.test(previous) ? i - 1 : i;
      }
      if (agent === "codex") continue;
    }
    if (INPUT_RULE.test(previous)) return i - 1;
  }
  return lines.length;
}

const MAX_INDENT = 4;
const RIGHT_ALIGNED_INDENT = 12;

// Space padding and long horizontal rules can wrap into extra preview rows.
function compactPreviewLine(line) {
  const indent = /^ */.exec(line)[0].length;
  const lead = indent > RIGHT_ALIGNED_INDENT ? "" : " ".repeat(Math.min(indent, MAX_INDENT));
  return lead + line.slice(indent).trimEnd()
    .replace(/ {3,}/g, "  ")
    .replace(/[─━┄┅┈┉╌╍═╴╶╸╺╼╾]{9,}/g, (rule) => rule.slice(0, 8));
}

export function previewLines(text, agent, limit = PREVIEW_LINES) {
  const lines = stripAnsi(text).trimEnd().split("\n")
    .filter((line) => line.trim() && !/^\s*\[hc\] (?:incomplete|only its screen)\b/.test(line));
  return lines.slice(0, previewEnd(lines, agent)).slice(-limit)
    .map(compactPreviewLine).filter(Boolean)
    .map((line, index) => ({ number: index + 1, text: line }));
}

export function previewRows(lines, width, height) {
  const limit = previewRowLimit(height);
  if (limit === 0) return [];
  const columns = Number.isFinite(width)
    ? Math.max(1, Math.floor((width - LINE_NUMBER_WIDTH) / MONO_CHAR_WIDTH))
    : 80;
  const rows = [];
  for (const { number, text } of lines) {
    const characters = [...text];
    let start = 0;
    while (start < characters.length) {
      let end = Math.min(start + columns, characters.length);
      if (end < characters.length) {
        const lastThird = end - Math.floor(columns / 3);
        // Include a space immediately after a full row so the whole word fits.
        const space = characters.slice(lastThird, end + 1).lastIndexOf(" ");
        if (space !== -1) end = lastThird + space;
      }
      rows.push({ number: start === 0 ? number : null, text: characters.slice(start, end).join("") });
      start = end;
      while (characters[start] === " ") start++;
    }
  }
  return rows.slice(-limit);
}

export async function loadPreview(exec, address, agent, limit = PREVIEW_LINES) {
  const errors = [];
  // Read more than we show, so blank screen lines can be dropped and enough real ones remain.
  const output = await commandOutput(exec, errors, "hc", ["read", address, "--lines", String(limit * 2)]);
  return { lines: output === null ? [] : previewLines(output, agent, limit), error: errors.length > 0 };
}

function findShownStrip(node) {
  if (!node || node.hidden) return null;
  if (node.id === "strip") return node;
  for (const child of node.children ?? []) {
    const strip = findShownStrip(child);
    if (strip) return strip;
  }
  return null;
}

export function stripVisible(node, windowVisible) {
  return !!windowVisible && !!findShownStrip(node);
}

const visible = () => stripVisible(layout(), window()?.visible);

export default class WorkerStrip extends View {
  init(_props, cx) {
    this.workerSpace = null;
    this.repoCache = { roots: new Map(), paths: new Map() };
    this.workers = null;
    this.workerError = false;
    this.workerRequest = null;
    this.stripHasWorkers = null;
    this.previewHeight = 0;
    this.previewWidth = null;
    this.lineLimit = PREVIEW_LINES + EXTRA_PREVIEW_ROWS;
    this.userHeight = readStoredHeight();
    this.timer = null;
    this.selected = null;
    this.preview = null;
    this.previewRequest = null;
    this.tabsScroll = ScrollHandle.new();
    this.armed = null;
    this.handle = cx.focus_handle();
    if (checking()) return;
    cx.spawn(async () => {
      for (;;) {
        if (await nextCommand() === "focus") this.handle.focus();
      }
    });
  }

  start(cx) {
    if (this.timer) return;
    this.timer = cx.timer.every(POLL_INTERVAL, (cx) => {
      if (visible()) this.refresh(cx);
      else this.stop();
    });
    this.refresh(cx);
  }

  stop() {
    this.timer?.cancel();
    this.timer = null;
    this.workerRequest = null;
    this.previewRequest = null;
    this.armed = null;
  }

  close() {
    this.stop();
  }

  refresh(cx) {
    this.refreshWorkers(cx);
    this.refreshPreview(cx);
  }

  resizeStrip(hasWorkers) {
    if (hasWorkers === this.stripHasWorkers) return;
    const strip = window()?.visible && findShownStrip(layout());
    if (!strip) return;
    const firstPoll = this.stripHasWorkers === null;
    this.stripHasWorkers = hasWorkers;
    const savedHeight = strip.size?.px;
    // Preserve heights set by dragging the strip before startup.
    if (firstPoll && savedHeight != null && savedHeight !== COMPACT_HEIGHT && savedHeight !== PREVIEW_HEIGHT) {
      if (hasWorkers) this.rememberHeight(savedHeight);
      return;
    }
    const px = hasWorkers ? this.userHeight ?? PREVIEW_HEIGHT : COMPACT_HEIGHT;
    if (savedHeight !== px) run("layout.resize", { id: strip.id, px });
  }

  // Remember the height the user dragged to while workers are shown. The compact size is not theirs.
  rememberHeight(height) {
    if (!this.stripHasWorkers || !(height > COMPACT_HEIGHT) || height === this.userHeight) return;
    this.userHeight = height;
    storeHeight(height);
  }

  previewSized(size, cx) {
    // The size callback reports window pixels. Row styles use units before app zoom.
    const zoom = settings()?.zoom ?? 1;
    const width = size.width / zoom;
    const height = size.height / zoom;
    const rowLimit = previewRowLimit(height);
    const rowsChanged = width !== this.previewWidth || rowLimit !== previewRowLimit(this.previewHeight);
    this.previewWidth = width;
    this.previewHeight = height;

    const limit = Math.max(1, rowLimit);
    if (limit !== this.lineLimit) {
      this.lineLimit = limit;
      this.previewRequest = null;
      this.refreshPreview(cx);
    }
    if (rowsChanged) cx.notify();
  }

  refreshWorkers(cx) {
    const space = this.workerSpace;
    if (!space) {
      if (this.stripHasWorkers !== null) this.resizeStrip(false);
      return;
    }
    if (this.workerRequest) return;
    const cwd = focused()?.cwd ?? this.cwd;
    const request = {};
    const isCurrent = () => this.workerRequest === request && visible() && focused()?.space === space
      && (focused()?.cwd ?? this.cwd) === cwd;
    this.workerRequest = request;
    cx.spawn(async (cx) => {
      try {
        if (!isCurrent()) return;
        const { workers, errors } = await loadWorkers({ exec, space, cwd, repoCache: this.repoCache, isCurrent });
        if (!isCurrent()) return;
        const previousIndex = this.workers?.findIndex((worker) => worker.address === this.selected);
        this.workers = workers;
        const index = Math.max(0, workers.findIndex((worker) => worker.address === this.selected));
        this.selectWorker(workers[index]?.address ?? null, cx);
        if (workers.length && index !== previousIndex) this.tabsScroll.scroll_to_item(index);
        this.workerError = errors.length > 0;
        if (!this.workerError) this.resizeStrip(workers.length > 0);
        cx.notify();
      } finally {
        if (this.workerRequest === request) this.workerRequest = null;
      }
    });
  }

  refreshPreview(cx) {
    const address = this.selected;
    if (!address || this.previewRequest) return;
    const agent = this.workers?.find((worker) => worker.address === address)?.agent;
    const request = {};
    const isCurrent = () => this.previewRequest === request && visible() && focused()?.space === this.workerSpace;
    this.previewRequest = request;
    cx.spawn(async (cx) => {
      try {
        if (!isCurrent()) return;
        const preview = await loadPreview(exec, address, agent, this.lineLimit);
        if (!isCurrent()) return;
        this.preview = preview;
        cx.notify();
      } finally {
        if (this.previewRequest === request) this.previewRequest = null;
      }
    });
  }

  selectWorker(address, cx) {
    if (address === this.selected) return;
    this.selected = address;
    this.preview = null;
    this.previewRequest = null;
    this.refreshPreview(cx);
  }

  move(step, cx) {
    const count = this.workers?.length ?? 0;
    if (!count) return;
    const current = this.workers.findIndex((worker) => worker.address === this.selected);
    const next = (current + step + count) % count;
    this.selectWorker(this.workers[next].address, cx);
    this.tabsScroll.scroll_to_item(next);
    cx.notify();
  }

  open(address) {
    if (!address || !this.workers?.some((worker) => worker.address === address)) return;
    const pane = panes().find((pane) => pane.terminal === address);
    if (pane) run("pane.focus", { pane: pane.pane });
    else run("terminal.peek", { terminal: address });
  }

  keyDown(event, cx) {
    const key = event.keystroke;
    if (!["tab", "shift-tab", "enter", "escape"].includes(key)) return;
    cx.stop_propagation();
    if (event.is_held) return;
    if (key === "tab" || key === "shift-tab") {
      this.move(key === "tab" ? 1 : -1, cx);
      return;
    }
    if (key === "escape") {
      this.stop();
      run("layout.hide", { id: "strip" });
      return;
    }
    // Open after Enter is released so a repeat cannot reach the worker.
    this.armed = this.selected;
  }

  keyUp(event, cx) {
    const address = event.key === "enter" ? this.armed : null;
    if (!address && !["tab", "shift-tab", "enter", "escape"].includes(event.keystroke)) return;
    cx.stop_propagation();
    if (!address) return;
    this.armed = null;
    this.open(address);
  }

  renderTabs(t, monoFont) {
    const tabs = this.workers.map((worker, index) => {
      const selected = worker.address === this.selected;
      const name = worker.name || worker.address;
      const state = workerDisplayState(worker);
      const label = div().min_w(0).truncate().child(name);
      return h_flex().id(`worker-${worker.address}`).flex_none().max_w(160)
        .items_center().gap(6).px(9).py(3).rounded(5)
        .role("tab").aria_selected(selected).set_position(index + 1, this.workers.length)
        .accessibility_label(name + ", " + state)
        .when(selected, (el) => el.aria_active_descendant())
        .text_color(selected ? t.foreground : t.muted)
        .when(selected, (el) => el.bg(t.selected))
        .hover((el) => el.bg(t.hover))
        .on_click((_event, cx) => {
          this.selectWorker(worker.address, cx);
          cx.notify();
        })
        .child(div().size(7).rounded(4).flex_none().bg(workerColor(t, state)))
        .child(worker.name ? label : label.font_family(monoFont));
    });
    return h_flex().gap(8).items_center().px(8).pt(5).flex_none()
      .child(h_flex().id("worker-tabs").role("tab_list").accessibility_label("Workers").flex_1().min_w(0).items_center().gap(2)
        .overflow_x_scroll().track_scroll(this.tabsScroll).children(tabs))
      .child(div().text_size(11).text_color(t.dim).max_w("50%").truncate()
        .child("Tab next · Enter open · Esc hide"));
  }

  renderPreview(t, monoFont, worker) {
    const header = previewHeader(worker);
    const previewNote = !this.preview ? "Loading…"
      : this.preview.error ? "Could not read worker preview"
      : this.preview.lines.length === 0 ? "No preview yet" : null;
    const rows = previewRows(this.preview?.lines ?? [], this.previewWidth, this.previewHeight);
    return v_flex().flex_1().px(PREVIEW_PADDING).pt(4).min_h(0).overflow_hidden()
      .child(h_flex().h(17).flex_none().gap(8).justify_between().text_size(11.5)
        .child(div().min_w(0).truncate().text_color(t.dim).child(header))
        .when(this.workerError, (el) => el.child(div().max_w("50%").truncate().text_color(t.blocked)
          .child("Could not load all worker details"))))
      .when(previewNote, (el) => el.child(div().text_size(11)
        .text_color(this.preview?.error ? t.blocked : t.dim).child(previewNote)))
      .child(div().id("preview-rows").relative().flex_1().min_h(0).overflow_hidden()
        .on_size_change((size, cx) => this.previewSized(size, cx))
        // Keep the newest row at the bottom and clip surplus older rows above the viewport.
        .child(v_flex().absolute().bottom(0).left(0).right(0).h(rows.length * LINE_HEIGHT)
          .children(rows.map(({ number, text }) => h_flex().h(LINE_HEIGHT).flex_none().items_center()
            .font_family(monoFont).line_height(LINE_HEIGHT)
            .child(div().w(LINE_NUMBER_WIDTH).flex_none().whitespace_nowrap().overflow_hidden()
              .text_color(t.dim).child(number === null ? "" : String(number)))
            .child(div().flex_1().min_w(0).whitespace_nowrap().overflow_hidden()
              .text_color(t.muted).child(text))))));
  }

  render(cx) {
    const focus = focused();
    const space = focus?.space ?? null;
    if (space !== this.workerSpace) {
      this.stop();
      this.workerSpace = space;
      this.cwd = null;
      this.workers = null;
      this.selected = null;
      this.preview = null;
      this.workerError = false;
    }
    this.cwd = focus?.cwd ?? this.cwd;
    // Hidden layout blocks retain their view instances and timers.
    if (!checking() && visible()) this.start(cx);
    else this.stop();

    const t = theme();
    const root = v_flex().id("worker-strip").size_full().min_h(0).min_w(0).bg(t.background).text_size(12)
      .track_focus(this.handle)
      .on_size_change(({ height }) => this.rememberHeight(height))
      .on_mouse_down("left", (_event, cx) => {
        this.handle.focus();
        cx.notify();
      })
      .on_key_down((event, cx) => this.keyDown(event, cx))
      .on_key_up((event, cx) => this.keyUp(event, cx))
      .child(div().h(1).w_full().flex_none().bg(this.handle.is_focused() ? t.accent : t.border));
    const worker = this.workers?.find((worker) => worker.address === this.selected);
    if (worker) {
      const monoFont = cx.theme().typography.mono;
      return root.child(this.renderTabs(t, monoFont)).child(this.renderPreview(t, monoFont, worker));
    }
    const note = this.workerError ? "Could not load worker details"
      : space && !checking() && this.workers === null ? "Loading…" : "No workers in this space";
    return root.child(div().px(14).py(8).text_size(11)
      .text_color(this.workerError ? t.blocked : t.dim).child(note));
  }
}
