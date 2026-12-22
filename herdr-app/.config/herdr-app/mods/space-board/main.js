// Space board: the brief checklists, workers, merge queue and machine for the space's repo.
// Toggled with Ctrl+Shift+A or Ctrl+B a (`layout.toggle:board`); Esc hides it.
// Herdr only loads mod imports that resolve inside the mod folder, and stow links each file into the repo, so the data layer lives here too.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import * as herdr from "herdr";

const { exec, readTextFile, watchFolder, window, focused, checking, run, settings, theme } = herdr;

// ---- Data: parsers and loaders (side effects are passed in, so tests run without Herdr) ----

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

export function parseHcLs(json) {
  return readHcListing(json) ?? [];
}

export function parseHcGet(json) {
  const row = parseJson(json);
  if (typeof row?.address !== "string" || !row.address) return null;
  return {
    address: row.address,
    name: row.name ?? null,
    parent: row.parent ?? null,
    template: row.template ?? null,
    statusMs: Number.isFinite(row.status_ms) ? row.status_ms : null,
    brief: row.labels?.brief ?? null,
    pool: row.labels?.pool ?? null,
    space: row.labels?.["herdr.space"] ?? null,
    status: row.status?.state ?? null,
    msg: row.status?.msg ?? null,
    foreground: row.foreground?.name ?? null,
    foregroundCwd: row.foreground?.cwd ?? null,
  };
}

export const WORKER_ORDER = Object.freeze({ blocked: 0, error: 1, working: 2, idle: 3, done: 4, merged: 5 });

export function workerState(status) {
  return Object.hasOwn(WORKER_ORDER, status) ? status : "idle";
}

export function parseMeminfo(text) {
  const total = text.match(/^MemTotal:[\t ]+(\d+)[\t ]+kB\b/m);
  const available = text.match(/^MemAvailable:[\t ]+(\d+)[\t ]+kB\b/m);
  return {
    totalMb: total ? Number(total[1]) / 1024 : null,
    availableMb: available ? Number(available[1]) / 1024 : null,
  };
}

export function parseLoadavg(text, cpus) {
  const field = text.trim().split(/\s+/, 1)[0];
  const load1 = field ? Number(field) : NaN;
  return { load1: Number.isFinite(load1) ? load1 : null, cpus };
}

const REVIEW_ROUND = /^Review round\b/i;
const BRIEF_HEADING = /^ {0,3}(#{1,2})[\t ]+(.+?)(?:[\t ]+#+)?\s*$/;

function* briefLines(markdown) {
  let openFence = null;
  for (const line of markdown.split(/\r?\n/)) {
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (openFence) {
      if (fence && fence[1][0] === openFence[0] && fence[1].length >= openFence.length && !fence[2].trim()) {
        openFence = null;
      }
    } else if (fence && (fence[1][0] === "~" || !fence[2].includes("`"))) {
      openFence = fence[1];
    } else {
      yield line;
    }
  }
}

export function parseBrief(markdown, name) {
  const items = [];
  const progress = [];
  const completed = new Set();
  let section = "";
  let merged = false;
  let mergedDate = null;
  let mergedSha = null;
  let hasResult = false;

  for (const line of briefLines(markdown)) {
    const heading = line.match(BRIEF_HEADING);
    if (heading) {
      section = heading[1] === "##" ? heading[2] : "";
      if (/^Merged\b/.test(section)) {
        merged = true;
        const meta = section.slice("Merged".length);
        mergedDate ??= meta.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0] ?? null;
        mergedSha ??= meta.replace(/\b\d{4}-\d{2}-\d{2}\b/g, "").match(/\b[0-9a-f]{7,40}\b/i)?.[0].slice(0, 7) ?? null;
      }
      continue;
    }

    if (/^Merged\b/.test(section) && /^\s*(?:Merged|Fast-forwarded)\b/i.test(line)) {
      mergedDate ??= line.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0] ?? null;
      mergedSha ??= line.match(/\b(?:as|at)\s+`?([0-9a-f]{7,40})\b/i)?.[1].slice(0, 7) ?? null;
    }
    if (/^Result\b/.test(section) && line.trim()) hasResult = true;
    if (section === "Progress" && line.trim()) {
      const entry = line.trim().replace(/^[-*+]\s+/, "");
      progress.push(entry);
      const item = entry.match(/^Item\s+(\d+)\s*:/i);
      if (item) completed.add(Number(item[1]));
    }
    if (section === "Acceptance" || REVIEW_ROUND.test(section)) {
      const item = line.match(/^-\s+\[([ xX])\]\s+(?:(\d+)[.)]?\s+)?(.+?)\s*$/);
      if (item) items.push({ n: item[2] ? Number(item[2]) : null, text: item[3], done: item[1] !== " " });
    }
  }

  const reserved = new Set(items.map(({ n }) => n));
  let next = 1;
  for (const item of items) {
    if (item.n === null) {
      while (reserved.has(next)) next++;
      item.n = next++;
    } else {
      next = Math.max(next, item.n + 1);
    }
    item.done ||= completed.has(item.n);
  }

  return { name, items, progress, merged, mergedDate, mergedSha, hasResult };
}

export function reviewVerdict(text) {
  const verdict = text.match(/\b(?:FIX\s+FIRST|MERGE)\b/g)?.at(-1);
  return verdict?.replace(/\s+/, " ") ?? null;
}

// undefined when the brief has no review round yet; otherwise the last round's verdict, or null
// while that round has none (a review in progress), so an older report never stands in for it.
function briefReviewVerdict(markdown) {
  let latest;
  for (const line of briefLines(markdown)) {
    const heading = line.match(BRIEF_HEADING);
    if (heading?.[1] === "##" && REVIEW_ROUND.test(heading[2])) latest = reviewVerdict(heading[2]);
  }
  return latest;
}

export function parseWorktrees(porcelain, mainPath) {
  const fields = porcelain.includes("\0") ? porcelain.split("\0") : porcelain.split(/\r?\n/);
  const worktrees = [];
  let current = null;

  for (const field of fields) {
    if (field.startsWith("worktree ")) {
      const path = field.slice("worktree ".length);
      current = path && path !== mainPath ? { path, branch: null, task: path.split("/").at(-1) } : null;
      if (current) worktrees.push(current);
    } else if (current && field.startsWith("branch ")) {
      current.branch = field.slice("branch ".length).replace(/^refs\/heads\//, "");
    }
  }

  return worktrees;
}

const QUOTA_LABELS = [
  "Claude Work", "Claude Personal", "Codex Work", "Codex Personal",
  "Amp orbs", "Amp agent", "Amp credits", "Amp Free", "Amp", "Command Code", "OpenCode Go", "agy",
];

function poolLabel({ agent, account, pool }) {
  if (agent === "Amp") {
    return { orbs: "Amp orbs", agent: "Amp agent", credits: "Amp credits", daily: "Amp Free", default: "Amp" }[pool ?? "default"];
  }
  if (agent === "CommandCode") return "Command Code";
  if (agent === "OpenCode Go") return "OpenCode Go";
  if (agent === "Antigravity") return "agy";
  if (agent === "Claude" || agent === "Codex") {
    if (account === "work") return `${agent} Work`;
    if (account === "personal") return `${agent} Personal`;
    return agent;
  }
  return null;
}

function quotaUnits({ rows, agent, pool }) {
  if (!Array.isArray(rows)) return null;
  const notes = rows.map((row) => row?.note).filter((note) => typeof note === "string");
  for (const note of notes) {
    if (agent === "Amp" && pool === "orbs") {
      const hours = note.match(/^(\d+(?:\.\d+)?)\s*h(?:\s+of\b|$)/)?.[1];
      if (hours) return `${Number(hours)} h`;
    } else if (agent === "Amp" || agent === "CommandCode") {
      const credit = note.match(/(?:^|: )\$(\d+(?:\.\d+)?)(?:\s+(?:of|left|credits)\b|$)/)?.[1];
      if (credit) return `$${Number(credit)}`;
    }
  }
  return null;
}

const clampPercent = (value) => Math.max(0, Math.min(100, value));
const percentLeft = (used) => `${Math.round(100 - clampPercent(used))}%`;
const windowLabel = (limit) => limit === "weekly" ? "7d" : limit;
const quotaTones = new Map([["empty", "red"], ["hot", "red"], ["ahead", "amber"], ["on-pace", "grey"]]);

// "4d 12h", "4h 42m", "12m", as in the Noctalia agents panel; null when unknown or already past.
function resetCountdown(resetAt, now) {
  if (!Number.isFinite(resetAt) || resetAt <= now) return null;
  const minutes = Math.max(1, Math.floor((resetAt - now) / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days) return `${days}d ${hours}h`;
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

function quotaWindowDetail({ limit, used, resetAt }, now) {
  const remaining = Number.isFinite(used) ? `${percentLeft(used * 100)} left` : "usage unavailable";
  const countdown = resetCountdown(resetAt, now);
  const reset = !Number.isFinite(resetAt) || resetAt <= 0 ? "reset unknown"
    : countdown ? `resets in ${countdown} (${new Date(resetAt).toLocaleString()})`
      : `reset ${new Date(resetAt).toLocaleString()}`;
  return `${limit}: ${remaining}, ${reset}`;
}

function readPools(json, now = Date.now()) {
  const pools = parseJson(json);
  if (!Array.isArray(pools)) return null;
  const rows = [];
  const claudeAccounts = new Map();
  for (const pool of pools) {
    if (!pool || typeof pool.agent !== "string") continue;
    // Amp's linked subscription names and account are private. Only show its own pools.
    const label = poolLabel(pool);
    if (typeof label !== "string") continue;
    const sourceRows = Array.isArray(pool.rows) ? pool.rows : [];
    const binding = Number.isInteger(pool.binding) ? sourceRows[pool.binding] : null;
    const windows = sourceRows.filter((row) => typeof row?.limit === "string" && row.limit && row.limit !== "-");
    const used = Number.isFinite(binding?.used) ? clampPercent(binding.used * 100)
      : Number.isFinite(pool.left) ? 100 - clampPercent(pool.left) : null;
    const units = quotaUnits(pool);
    const value = binding && used !== null ? `${percentLeft(used)} left · ${windowLabel(binding.limit)}`
      : units ?? (used === null ? "unavailable" : `${percentLeft(used)} left`);
    const row = { label, used, value, tone: quotaTones.get(pool.pace) ?? "dim" };
    if (Number.isFinite(binding?.elapsed)) row.elapsed = binding.elapsed;
    const detail = windows.filter((window) => window !== binding).map(({ limit, used }) => {
      const short = limit === "monthly" ? "mo" : windowLabel(limit);
      return `${short} ${Number.isFinite(used) ? percentLeft(used * 100) : "unavailable"}`;
    });
    const countdown = resetCountdown(binding?.resetAt, now);
    if (countdown) detail.unshift(`resets in ${countdown}`);
    const stale = sourceRows.find((window) => window?.stale && Number.isFinite(window.fetchedAt));
    if (stale) detail.push(`cached ${Math.max(0, Math.floor((now - stale.fetchedAt) / 60_000))}m`);
    if (detail.length) row.detail = detail.join(" · ");
    if (windows.length) {
      const details = windows.map((window) => quotaWindowDetail({ ...window, limit: windowLabel(window.limit) }, now));
      if (binding && units) details.push(units);
      row.tooltip = details.join("\n");
    }
    if (pool.agent === "Claude") {
      const previous = claudeAccounts.get(pool.account);
      if (!previous || (used != null && (previous.used == null || used > previous.used))) {
        claudeAccounts.set(pool.account, row);
      }
    } else {
      rows.push(row);
    }
  }
  rows.push(...claudeAccounts.values());
  const order = (label) => QUOTA_LABELS.includes(label) ? QUOTA_LABELS.indexOf(label) : QUOTA_LABELS.length;
  return rows.sort((a, b) => order(a.label) - order(b.label));
}

// Brief items are full sentences; the board shows a short title per row, as in the mockup:
// the text before the first colon, without a leading (SEVERITY) tag, (file about N) notes or backticks.
export function itemTitle(text) {
  const plain = String(text ?? "").replace(/^\((?:BLOCKING|SHOULD-FIX|NIT)\)\s*/i, "")
    .replace(/\s*\([^)]*\)/g, "").replace(/`/g, "").trim();
  const colon = plain.indexOf(":");
  if (colon > 0 && colon <= 60) return plain.slice(0, colon).trim();
  return plain.split(/(?<=[.;])\s/)[0].replace(/[.;]$/, "").trim();
}

export function parsePools(json, now) {
  return readPools(json, now) ?? [];
}

const COMMAND_TIMEOUT = 2500;
const QUOTA_TIMEOUT = 30_000;
const WORKTREE_TTL = 10_000;

// A remote space's id and its terminals' addresses start with the machine ("vps/sp1", "vps/t2").
// hc takes those addresses here; other commands run on the machine. Keep hc out of execOn:
// Herdr allows 16 remote commands at once, and a poll looks up every terminal together.
export function machineOf(id) {
  const slash = id?.lastIndexOf("/") ?? -1;
  return slash < 0 ? null : id.slice(0, slash);
}

const localId = (id) => id?.slice(id.lastIndexOf("/") + 1) ?? null;

function execOn(exec, machine) {
  return machine ? (command, args, options) => exec(command, args, { ...options, on: machine }) : exec;
}

async function commandOutput(exec, errors, command, args, options = {}) {
  const { ignoreError, ...execOptions } = options;
  const label = [command, ...args].join(" ");
  const context = options.cwd ? ` (${options.cwd})` : "";
  try {
    const result = await exec(command, args, { timeout: COMMAND_TIMEOUT, ...execOptions });
    if (result.code === 0 && typeof result.stdout === "string") return result.stdout;
    if (ignoreError?.(result)) return null;
    errors.push(`${label}${context}: ${result.stderr?.trim() || `exit ${result.code}`}`);
  } catch (error) {
    errors.push(`${label}${context}: ${error?.message ?? String(error)}`);
  }
  return null;
}

async function briefText(readText, errors, main, file, required = false) {
  const path = `${main}/.agents/briefs/${file}`;
  try {
    const text = await readText(path);
    if (typeof text === "string") return text;
    if (required) errors.push(`${path}: file not found`);
  } catch (error) {
    errors.push(`${path}: ${error?.message ?? String(error)}`);
  }
  return null;
}

function nonnegativeInteger(text) {
  if (!/^\d+$/.test(text ?? "")) return null;
  const number = Number(text);
  return Number.isSafeInteger(number) ? number : null;
}

export async function loadRepo({ exec, cwd }) {
  const errors = [];
  const output = cwd ? await commandOutput(exec, errors, "git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd,
    ignoreError: (result) => result.code === 128
      && /^fatal: not a git repository \(or any (of the parent directories|parent up to mount point)/.test(result.stderr?.trim() ?? ""),
  }) : null;
  const commonDir = output?.trimEnd();
  const main = commonDir?.endsWith("/.git") ? commonDir.slice(0, -5) || "/" : null;
  const name = main?.split("/").at(-1) || null;
  return { main, name, errors };
}

const isReviewer = (worker) => worker.template?.startsWith("reviewer") === true;
const needsYou = (worker) => ["blocked", "error"].includes(worker.status);

export function workerDisplayState(worker) {
  const state = workerState(worker.status);
  return state === "working" && isReviewer(worker) ? "reviewing" : state;
}

export function workerPool(pool) {
  return pool?.replaceAll("-", " ") ?? "";
}

export function statusAge(statusMs, now = Date.now()) {
  if (!Number.isFinite(statusMs)) return "–";
  const seconds = Math.max(0, Math.floor((now - statusMs) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

// hc reports the foreground program as `agent`, so a background build or a shell left after an
// agent exits is not a worker. Same list as the Noctalia agents plugin (usage.py HC_AGENTS).
const AGENT_ALIASES = { "claude-code": "claude", cmd: "commandcode", "command-code": "commandcode" };
const AGENT_PROGRAMS = new Set(["claude", "codex", "amp", "commandcode", "agy", "antigravity", "pi",
  "gemini", "gemini-cli", "kimi", "kimi-code"]);
export function isAgentProgram(name) {
  return typeof name === "string" && AGENT_PROGRAMS.has(AGENT_ALIASES[name] ?? name);
}

export async function loadWorkers({ exec, space: spaceId, repo, worktreeCache, now = Date.now() }) {
  const errors = [];
  const machine = machineOf(spaceId);
  const space = localId(spaceId); // labels omit the machine
  const output = await commandOutput(exec, errors, "hc", ["ls", "--json"]);
  if (output === null) return { workers: [], allWorkers: [], counts: null, errors };
  const listing = readHcListing(output);
  if (listing === null) return { workers: [], allWorkers: [], counts: null, errors: ["hc ls: invalid terminal listing"] };

  // The listing holds every connected machine's terminals. Another machine's folders and slots don't count here.
  // It omits parent and labels, so every live terminal needs its detail for the total.
  const rows = await Promise.all(listing.filter((row) => machineOf(row.address) === machine).map(async (terminal) => {
    const output = await commandOutput(exec, errors, "hc", ["get", terminal.address]);
    const detail = parseHcGet(output);
    if (!detail || detail.address !== terminal.address) {
      if (output !== null) errors.push(`hc get ${terminal.address}: invalid terminal detail`);
      return null;
    }
    return { ...terminal, ...detail, status: workerState(detail.status ?? terminal.status) };
  }));
  const known = rows.filter((row) => row && isAgentProgram(row.agent));
  const parents = new Set(known.map((worker) => worker.parent).filter(Boolean));
  const all = known.filter((worker) => worker.parent || (worker.brief && !parents.has(worker.address)));
  const worktrees = space && repo?.main && all.some((worker) => !worker.space)
    ? await loadWorktrees(execOn(exec, machine), errors, repo.main, worktreeCache, now) : [];
  const paths = [repo?.main, ...worktrees.map(({ path }) => path)];
  const workers = all.filter((worker) => space && belongsToSpace(worker, space, paths))
    .sort((a, b) => WORKER_ORDER[a.status] - WORKER_ORDER[b.status]);
  const holdsSlot = (worker) => worker.status === "working" || worker.status === "blocked";
  const counts = errors.length ? null : {
    here: space ? workers.filter(holdsSlot).length : null,
    total: all.filter(holdsSlot).length,
  };
  return { workers, allWorkers: all, counts, errors };
}

export async function loadBriefs({ exec: runCommand = exec, readText, repo, names = [] }) {
  const briefs = [];
  const errors = [];
  if (!repo?.main) return { briefs, errors };
  for (const name of new Set(names)) {
    if (typeof name !== "string" || !name || /[/\0]/.test(name)) {
      errors.push(`Invalid brief name: ${String(name)}`);
      continue;
    }
    const readErrors = [];
    const text = await briefText(readText, readErrors, repo.main, `${name}.md`, true);
    if (text !== null) {
      briefs.push(parseBrief(text, name));
      continue;
    }
    const archived = await commandOutput(runCommand, [], "test", ["-f", `${repo.main}/.agents/briefs/done/${name}.md`]);
    if (archived === null) errors.push(...readErrors);
  }
  return { briefs, errors };
}

function localDate(date = new Date()) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function worksIn(worker, path) {
  return !!path && [worker.foregroundCwd, worker.cwd]
    .some((cwd) => cwd === path || cwd?.startsWith(`${path.replace(/\/$/, "")}/`));
}

function belongsToSpace(worker, space, paths) {
  return worker.space ? worker.space === space : paths.some((path) => worksIn(worker, path));
}

const BRIEF_MAX_AGE = 7 * 24 * 60 * 60 * 1000;

export function queuedBriefs(briefs, workers, main, worktrees, space, now = Date.now()) {
  const paths = [main, ...worktrees.map(({ path }) => path)].filter(Boolean);
  const staffed = new Set(workers
    .filter((worker) => belongsToSpace(worker, space, paths))
    .map(({ brief }) => brief));
  return briefs.filter((brief) => !brief.hasResult && !brief.merged && !staffed.has(brief.name)
      && Number.isFinite(brief.modifiedAt) && brief.modifiedAt >= now - BRIEF_MAX_AGE && brief.modifiedAt <= now)
    .map(({ name }) => name);
}

export function mergeQueueState(row, workers) {
  if (row.merged) return row.mergedSha ? `merged · ${row.mergedSha}` : "merged";
  if (row.review === "FIX FIRST") return "review: FIX FIRST";
  if (row.review === "MERGE") return "ready";
  const occupants = workers.filter((worker) => worksIn(worker, row.path));
  if (!occupants.length) return "idle";
  return occupants.every(isReviewer) ? "read-only" : "working";
}

async function loadWorktrees(exec, errors, main, cache, now) {
  let entry = cache?.get(main);
  if (!entry || now >= entry.expiresAt) {
    const lookupErrors = [];
    const result = commandOutput(exec, lookupErrors, "git", ["worktree", "list", "--porcelain", "-z"], { cwd: main })
      .then((output) => ({ worktrees: parseWorktrees(output ?? "", main), lookupErrors }));
    entry = { result, expiresAt: now + WORKTREE_TTL };
    cache?.set(main, entry);
  }
  const { worktrees, lookupErrors } = await entry.result;
  if (lookupErrors.length && cache?.get(main) === entry) cache.delete(main);
  errors.push(...lookupErrors);
  return worktrees;
}

// zsh supplies active mtimes in seconds without depending on the platform's stat flags.
const LIST_BRIEFS = [
  "zmodload zsh/stat || exit",
  "for file in .agents/briefs/*.md(N.); do",
  '  mtime=$(zstat +mtime -- "$file" 2>/dev/null) || mtime=;',
  '  printf "%s\\0%s\\0" "${file#.agents/briefs/}" "$mtime"',
  "done",
  "for file in .agents/briefs/done/*.md(N.); do",
  '  printf "%s\\0\\0" "${file#.agents/briefs/}"',
  "done",
].join("\n");

const branchTask = (branch) => branch?.split("/").at(-1);

async function gitMerges({ exec, history, reflog, catalog, today, options }) {
  const byCommit = new Map();
  for (const entry of history.split("\n")) {
    const [sha, time, subject] = entry.split("\0");
    const branch = subject?.match(/^Merge (?:branch|remote-tracking branch) '([^']+)'|^Merge pull request #\d+ from (\S+)$/)
      ?.slice(1).find(Boolean);
    const task = branchTask(branch);
    if (catalog.has(task)) byCommit.set(sha, { task, at: Number(time) * 1000 });
  }
  const reflogMerges = new Map();
  for (const entry of reflog.split("\n")) {
    const [sha, selector, action] = entry.split("\0");
    const branch = action?.match(/^merge ([^\s~^:?*\[\\]+): (?:Fast-forward|Merge made by\b)/)?.[1];
    if (!branch || branch === "HEAD" || /^[a-f0-9]{4,64}$/i.test(branch) || reflogMerges.has(sha)) continue;
    const task = branchTask(branch);
    const time = nonnegativeInteger(selector?.match(/@\{(\d+)\}$/)?.[1]);
    if (time !== null && catalog.has(task) && localDate(new Date(time * 1000)) === today) {
      reflogMerges.set(sha, { task, at: time * 1000 });
    }
  }
  // A reset can leave an entry in the reflog after the commit has left main.
  // Confirm only the named candidates, including tips committed before today.
  const confirmed = await Promise.all([...reflogMerges].map(async ([sha, merge]) => {
    const onMain = byCommit.has(sha) || await commandOutput(exec, [], "git",
      ["merge-base", "--is-ancestor", sha, "refs/heads/main"], options) !== null;
    return onMain ? [sha, merge] : null;
  }));
  for (const entry of confirmed) if (entry) byCommit.set(...entry);

  const merges = new Map();
  for (const [sha, { task, at }] of byCommit) {
    const { brief, archived } = catalog.get(task);
    const modifiedAt = brief?.modifiedAt;
    // Active briefs can reuse a task name. Archived ones have no active mtime to compare.
    if (localDate(new Date(at)) === today && (archived || (Number.isFinite(modifiedAt) && at > modifiedAt))
      && (!merges.has(task) || at > merges.get(task).at)) {
      merges.set(task, { at, sha: sha.slice(0, 7) });
    }
  }
  return merges;
}

export async function loadQueue({ exec, readText, repo, worktreeCache, now = Date.now(), today = localDate(new Date(now)) }) {
  const errors = [];
  if (!repo?.main) return { queue: [], briefs: [], worktrees: [], errors };
  const options = { cwd: repo.main };
  // A glob with a metacharacter matches the exact ref and also handles repos without main.
  const mainRef = "--branches=mai[n]";
  const since = `--since=${today} 00:00:00`;
  const [worktrees, files, history, reflog] = await Promise.all([
    loadWorktrees(exec, errors, repo.main, worktreeCache, now),
    commandOutput(exec, errors, "zsh", ["-fc", LIST_BRIEFS], options),
    commandOutput(exec, errors, "git", ["log", "--first-parent", "--merges", since, mainRef, "--format=%H%x00%ct%x00%s", "--"], options),
    commandOutput(exec, errors, "git", ["reflog", "show", since, mainRef, "--date=unix", "--format=%H%x00%gD%x00%gs", "--"], options),
  ]);
  const filesByTask = new Map();
  const fields = (files ?? "").split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const file = fields[i];
    if (!file.endsWith(".md") || file.endsWith(".review.md")) continue;
    const archived = file.startsWith("done/");
    const name = file.slice(archived ? 5 : 0, -3);
    if (archived && filesByTask.has(name)) continue;
    filesByTask.set(name, { file, archived, details: fields[i + 1] });
  }
  const catalog = new Map(await Promise.all([...filesByTask].map(async ([name, { file, archived, details }]) => {
    // Archive filenames identify tasks for Git history and hide their old worktrees.
    if (archived) return [name, { text: null, brief: null, archived }];
    const text = await briefText(readText, errors, repo.main, file);
    const mtime = nonnegativeInteger(details);
    const brief = text === null ? null : { ...parseBrief(text, name), modifiedAt: mtime === null ? null : mtime * 1000 };
    return [name, { text, brief, archived }];
  })));
  const merges = await gitMerges({ exec, history: history ?? "", reflog: reflog ?? "", catalog, today, options });
  const merged = [];
  for (const [task, { brief, archived }] of catalog) {
    const merge = merges.get(task);
    if (merge || brief?.mergedDate === today) {
      merged.push({ task, merged: true, mergedSha: merge?.sha ?? brief?.mergedSha, archived });
    }
    if (merge && brief) brief.merged = true;
  }
  // Brief records that carry only a date follow merges with a known time.
  merged.sort((a, b) => (merges.get(b.task)?.at ?? 0) - (merges.get(a.task)?.at ?? 0));
  const hiddenTask = (task) => merges.has(task) || catalog.get(task)?.brief?.merged || catalog.get(task)?.archived;
  const active = worktrees.filter(({ task, branch }) => !hiddenTask(task) && !hiddenTask(branchTask(branch)));
  const rows = await Promise.all(active.map(async (worktree) => {
    const report = await briefText(readText, errors, repo.main, `${worktree.task}.review.md`);
    // The coordinator records each review round in the brief after reading the report, so the
    // brief's last round wins; a .review.md report only counts while the brief has no round yet.
    const fromBrief = briefReviewVerdict(catalog.get(worktree.task)?.text ?? "");
    const review = fromBrief !== undefined ? fromBrief : reviewVerdict(report ?? "");
    return { ...worktree, review };
  }));
  const briefs = [...catalog.values()].filter(({ brief, archived }) => brief && !archived).map(({ brief }) => brief);
  return { queue: [...merged, ...rows], briefs, worktrees, errors };
}

export async function loadQuota({ exec }) {
  const errors = [];
  // Through zsh so ~/.zshenv sets PATH: Herdr finds ai-usage but passes the app's own PATH on,
  // and ai-usage's `#!/usr/bin/env bun` needs the mise shims.
  const output = await commandOutput(exec, errors, "zsh", ["-c", "ai-usage --json"], { timeout: QUOTA_TIMEOUT });
  if (output === null) return { pools: [], errors: ["ai-usage failed"] };
  const pools = readPools(output);
  if (pools === null) errors.push("ai-usage: invalid quota listing");
  return { pools: pools ?? [], errors };
}

// The resource gate from the herdr-core skill ("Check resources before every local launch"):
// at most 3 workers per space and 6 overall, MemAvailable kept above 3 GB with about 1.5 GB
// per new worker, and the 1-minute load below the core count. Keep the two in step.
export const WORKER_LIMITS = { perSpace: 3, total: 6, keepFreeMb: 3 * 1024, perWorkerMb: 1.5 * 1024 };

export function workerSummary(counts) {
  if (!counts) return null;
  const total = `${counts.total} of ${WORKER_LIMITS.total} total`;
  return counts.here == null ? total : `${counts.here} of ${WORKER_LIMITS.perSpace} here · ${total}`;
}

// How many more workers may start in this space, with the limiting reason when there is no room.
// Return null when a reading or the counts are unknown,
// so the board never claims room it cannot vouch for.
export function workerRoom({ availableMb, load1, cpus }, counts) {
  if (![availableMb, load1, cpus].every(Number.isFinite) || cpus <= 0) return null;
  if (!counts || ![counts.here, counts.total].every(Number.isFinite)) return null;
  const spaceSlots = WORKER_LIMITS.perSpace - counts.here;
  const totalSlots = WORKER_LIMITS.total - counts.total;
  if (spaceSlots <= 0) return { slots: 0, reason: `space full · ${counts.here} of ${WORKER_LIMITS.perSpace}` };
  if (totalSlots <= 0) return { slots: 0, reason: `${counts.total} of ${WORKER_LIMITS.total} workers` };
  if (load1 >= cpus) return { slots: 0, reason: "load high" };
  // MemAvailable must stay above the floor after the new workers, so a launch that lands exactly on it is refused.
  const share = (availableMb - WORKER_LIMITS.keepFreeMb) / WORKER_LIMITS.perWorkerMb;
  const memory = share > 0 ? Math.ceil(share) - 1 : 0;
  if (memory === 0) return { slots: 0, reason: "memory low" };
  return { slots: Math.min(memory, spaceSlots, totalSlots) };
}

export async function loadMachine({ exec }) {
  const errors = [];
  const [meminfo, loadavg, coreCount] = await Promise.all([
    commandOutput(exec, errors, "cat", ["/proc/meminfo"]),
    commandOutput(exec, errors, "cat", ["/proc/loadavg"]),
    commandOutput(exec, errors, "nproc", []),
  ]);
  const cpus = nonnegativeInteger(coreCount?.trim()) || null;
  const memory = parseMeminfo(meminfo ?? "");
  const load = parseLoadavg(loadavg ?? "", cpus);
  if (meminfo !== null && (memory.totalMb === null || memory.availableMb === null)) errors.push("/proc/meminfo: missing memory data");
  if (loadavg !== null && load.load1 === null) errors.push("/proc/loadavg: invalid load average");
  if (coreCount !== null && cpus === null) errors.push("nproc: invalid CPU count");
  return { machine: { ...memory, ...load }, errors };
}

// ---- View ----

// Poll the shared ai-usage snapshot at most once per five minutes while the board is visible.
// Module scope: the last attempt outlives a hide and restore (and a reopened board).
const QUOTA_TTL = 300000;
const MERGED_ROW_LIMIT = 5;
// Each machine has its own logins, so its own entry.
const quotaCache = new Map(); // machine -> { at, result }
const quotaLoads = new Map(); // machine -> the load in flight
const quotaDue = (machine) => !quotaCache.has(machine) || Date.now() - quotaCache.get(machine).at >= QUOTA_TTL;

function cachedQuota(machine) {
  if (!quotaDue(machine)) return Promise.resolve(quotaCache.get(machine).result);
  const at = Date.now();
  if (!quotaLoads.has(machine)) {
    quotaLoads.set(machine, loadQuota({ exec: execOn(exec, machine) }).then((result) => {
      quotaCache.set(machine, { at, result });
      return result;
    }).finally(() => { quotaLoads.delete(machine); }));
  }
  return quotaLoads.get(machine);
}

// A section's data: loading until the first answer, then ready with rows or an error.
const fresh = (rows) => ({ loaded: false, rows, error: null });

export function boardVisible(node, windowVisible) {
  if (!windowVisible || !node || node.hidden) return false;
  return node.id === "board" || (node.children ?? []).some((child) => boardVisible(child, windowVisible));
}

// layout() includes saved visibility changes from layout.toggle. Hidden copies keep their timers.
const visible = () => boardVisible(herdr.layout(), window()?.visible);
// "#rrggbb" plus an alpha byte; anything else is returned as it came.
const tint = (c, a) => (/^#[0-9a-f]{6}$/i.test(c ?? "") ? `${c}${a}` : c);
const gb = (mb) => `${(mb / 1024).toFixed(1)} GB`;

const FOLDED_KEY = "folded";

function readFolded() {
  try {
    const names = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "[]");
    return new Set(Array.isArray(names) ? names.filter((name) => typeof name === "string") : []);
  } catch {
    return new Set();
  }
}

function storeFolded(folded) {
  try {
    localStorage.setItem(FOLDED_KEY, JSON.stringify([...folded]));
  } catch {
    // Without storage, folds last until the mod reloads.
  }
}

export default class SpaceBoard extends View {
  init(_props, cx) {
    this.cwd = focused()?.cwd ?? null;
    this.host = machineOf(focused()?.space); // the machine the space is on, null for this one
    this.repo = null;
    this.repoLoad = null;
    this.worktreeCache = new Map();
    this.workers = fresh([]);
    this.workerCounts = null;
    this.roomCounts = null;
    this.workerSpace = null;
    this.allWorkers = [];
    this.briefs = fresh([]);
    this.queue = fresh([]);
    this.queueData = null;
    this.machine = fresh(null);
    this.quota = fresh([]);
    this.scroll = ScrollHandle.new();
    this.folded = readFolded(); // names of the sections shown as a header only
    this.rowIndex = {}; // worker address -> its child index in the scroll area
    this.armed = null; // the worker Enter was pressed on, opened when the key is released
    this.selected = null; // address of the worker row the keyboard is on
    this.tasks = [];
    this.watch = null;
    this.watchGen = 0;
    this.runId = 0; // bumped by stop(): what started before it is stale
    this.briefNames = null;
    this.handle = cx.focus_handle();
    if (checking()) return;
    cx.spawn(async () => {
      for (;;) {
        const command = await herdr.nextCommand();
        if (command === "focus") this.handle.focus();
      }
    });
  }

  // The next timer tick cancels all timers and the watcher if the board was hidden.
  // Its first visible render starts them again.
  start(cx) {
    if (this.tasks.length || checking()) return; // a check must not run the loaders (ai-usage reads logins)
    const tick = (ms, fn) => cx.timer.every(ms, (cx) => (visible() ? fn(cx) : this.stop()));
    this.tasks = [
      tick(3000, (cx) => {
        this.refreshWorkers(cx);
        this.refreshMachine(cx);
        const host = this.host ?? null;
        if (!quotaLoads.has(host) && quotaDue(host)) this.refreshQuota(cx);
      }),
      tick(10000, (cx) => {
        this.refreshQueue(cx);
        this.refreshBriefs(cx); // also covers changes the folder watcher misses
        if (!this.watch) this.startWatch(cx);
      }),
    ];
    this.briefNames = null;
    this.followHost(cx);
    this.refreshWorkers(cx);
    this.refreshMachine(cx);
    this.refreshQueue(cx);
    this.refreshQuota(cx);
  }

  stop() {
    for (const t of this.tasks) t.cancel();
    this.tasks = [];
    this.runId++; // answers still in flight must not start anything
    this.repoLoad = null;
    this.armed = null;
    this.stopWatch();
  }

  // Two machines can hold the same folder, so nothing read on one is kept for the other.
  followHost(cx) {
    const focus = herdr.focused();
    const host = machineOf(focus?.space);
    if (!focus?.space || host === (this.host ?? null)) return false;
    this.host = host;
    this.cwd = focus.cwd ?? null;
    this.repo = null;
    this.repoLoad = null;
    this.worktreeCache = new Map();
    this.stopWatch();
    this.resetSections();
    this.machine = fresh(null);
    this.quota = fresh([]);
    cx.notify();
    return true;
  }

  // The repo follows the focused terminal's folder; the board itself taking focus leaves it as it was.
  ensureRepo(cx) {
    if (this.followHost(cx)) {
      this.refreshMachine(cx);
      this.refreshQuota(cx);
    }
    const cwd = focused()?.cwd ?? null;
    if (cwd && cwd !== this.cwd) {
      this.cwd = cwd;
      this.repoLoad = null;
    }
    // One load at a time: the workers and queue ticks both ask.
    const runId = this.runId;
    const folder = this.cwd;
    const host = this.host ?? null;
    this.repoLoad ??= loadRepo({ exec: execOn(exec, host), cwd: folder }).then((repo) => {
      if (runId !== this.runId || folder !== this.cwd || host !== (this.host ?? null) || !this.polling()) return null;
      if ((repo?.main ?? null) !== (this.repo?.main ?? null)) {
        this.stopWatch();
        this.resetSections(); // another repo shows none of the old one
      }
      this.repo = repo ?? null;
      if (!repo?.main) this.repoLoad = null; // a failed or timed-out lookup is asked again next tick
      if (!this.watch) this.startWatch(cx);
      if (!this.repo?.main) this.setSection("briefs", [], repo?.errors);
      return this.repo;
    });
    return this.repoLoad;
  }

  // Rows belong to one repo: switching repos drops them, and an answer for the old repo is ignored.
  resetSections() {
    this.workers = fresh([]);
    this.workerCounts = null;
    this.roomCounts = null;
    this.workerSpace = null;
    this.allWorkers = [];
    this.briefs = fresh([]);
    this.queue = fresh([]);
    this.queueData = null;
    this.briefNames = null;
    this.selected = null;
  }

  polling(runId = this.runId) {
    return runId === this.runId && this.tasks.length > 0 && visible();
  }

  refreshWorkers(cx) {
    const runId = this.runId;
    cx.spawn(async (cx) => {
      if (!this.polling(runId)) return;
      const repo = await this.ensureRepo(cx);
      if (!this.polling(runId) || repo !== this.repo) return;
      const space = focused()?.space ?? null;
      if (space !== this.workerSpace) {
        this.workerSpace = space;
        this.workers = fresh([]);
        this.briefs = fresh([]);
        this.briefNames = null;
        this.workerCounts = null;
        this.roomCounts = null;
        this.selected = null;
        cx.notify();
      }
      const w = await loadWorkers({ exec, space, repo, worktreeCache: this.worktreeCache });
      if (!this.polling(runId) || repo !== this.repo || space !== (focused()?.space ?? null)) return;
      if (w.counts) this.workerCounts = w.counts;
      // The header may keep the last good counts, but room is only claimed from this poll's counts.
      this.roomCounts = w.counts;
      this.allWorkers = w.allWorkers;
      this.setSection("workers", w.workers, w.errors);
      cx.notify();
      const names = [...new Set(w.workers.map((x) => x.brief).filter(Boolean))].sort();
      if (names.join("\n") !== this.briefNames) this.refreshBriefs(cx);
    });
  }

  readText() {
    const host = this.host;
    return host ? (path) => herdr.readTextFile(path, { on: host }) : readTextFile;
  }

  refreshBriefs(cx) {
    if (!this.polling()) return;
    const runId = this.runId;
    const names = [...new Set(this.workers.rows.map((x) => x.brief).filter(Boolean))].sort();
    const key = names.join("\n");
    this.briefNames = key;
    const space = this.workerSpace;
    const repo = this.repo;
    cx.spawn(async (cx) => {
      if (!this.polling(runId)) return;
      const b = await loadBriefs({ exec: execOn(exec, this.host), readText: this.readText(), repo, names });
      if (!this.polling(runId) || repo !== this.repo || space !== this.workerSpace || key !== this.briefNames) return;
      this.setSection("briefs", b.briefs, [...(repo?.errors ?? []), ...b.errors]);
      cx.notify();
    });
  }

  refreshQueue(cx) {
    const runId = this.runId;
    cx.spawn(async (cx) => {
      if (!this.polling(runId)) return;
      const repo = await this.ensureRepo(cx);
      if (!this.polling(runId) || repo !== this.repo) return;
      const q = await loadQueue({ exec: execOn(exec, this.host), readText: this.readText(), repo, worktreeCache: this.worktreeCache });
      if (!this.polling(runId) || repo !== this.repo) return;
      const errors = [...(repo?.errors ?? []), ...q.errors];
      this.queueData = { ...q, errors };
      this.setSection("queue", q.queue, errors);
      cx.notify();
    });
  }

  refreshMachine(cx) {
    const runId = this.runId;
    cx.spawn(async (cx) => {
      if (!this.polling(runId)) return;
      const host = this.host ?? null;
      const m = await loadMachine({ exec: execOn(exec, host) });
      if (!this.polling(runId) || host !== (this.host ?? null)) return;
      const m0 = m.machine;
      const none = !m0 || (m0.availableMb == null && m0.load1 == null); // every probe failed
      this.setSection("machine", none ? null : m0, m.errors.length ? m.errors : none ? ["no machine data"] : []);
      cx.notify();
    });
  }

  refreshQuota(cx) {
    const runId = this.runId;
    cx.spawn(async (cx) => {
      if (!this.polling(runId)) return;
      const host = this.host ?? null;
      const q = await cachedQuota(host);
      if (!this.polling(runId) || host !== (this.host ?? null)) return;
      this.setSection("quota", q.pools, q.errors);
      cx.notify();
    });
  }

  // Briefs reload when anything in the briefs folder changes. Cancelled with the timers.
  startWatch(cx) {
    this.stopWatch();
    // Only this machine's folders can be watched. Remote briefs refresh on the queue timer.
    if (this.host || !this.repo?.main || !this.polling()) return;
    const gen = ++this.watchGen;
    const dir = `${this.repo.main}/.agents/briefs`;
    cx.spawn(async (cx) => {
      try {
        while (gen === this.watchGen && this.polling()) {
          this.watch = watchFolder(dir);
          await this.watch;
          if (gen !== this.watchGen) return;
          this.refreshBriefs(cx);
        }
      } catch {
        // A missing or unwatched folder still refreshes on the queue timer.
      } finally {
        if (gen === this.watchGen) this.watch = null;
      }
    });
  }

  stopWatch() {
    this.watchGen++;
    this.watch?.cancel?.();
    this.watch = null;
  }

  async close() {
    this.stop();
  }

  setSection(key, rows, errors) {
    this[key] = { loaded: true, rows, error: errors?.[0] ?? null };
  }

  // Match the worker strip: focus a visible pane, else peek without typing into the terminal.
  open(address) {
    if (!address || !this.workers?.rows?.some((worker) => worker.address === address)) return;
    const pane = herdr.panes().find((pane) => pane.terminal === address);
    if (pane) herdr.run("pane.focus", { pane: pane.pane });
    else herdr.run("terminal.peek", { terminal: address });
  }

  // The row the keyboard is on: the selected worker, else the first.
  current() {
    const rows = this.workers.rows;
    return rows.find((w) => w.address === this.selected) ?? rows[0] ?? null;
  }

  isFolded(name) {
    return this.folded?.has(name) === true;
  }

  toggle(name, cx) {
    this.folded ??= new Set();
    if (!this.folded.delete(name)) this.folded.add(name);
    storeFolded(this.folded);
    cx.notify();
  }

  move(step, cx) {
    const rows = this.workers.rows;
    if (!rows.length || this.isFolded("Workers")) return;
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
    const fold = e.key === "space" || e.key === " ";
    if (!step && !fold && !["enter", "escape"].includes(e.key)) return;
    cx.stop_propagation();
    if (e.is_held) return;
    if (step) return this.move(step, cx);
    if (fold) return this.toggle("Workers", cx);
    // Enter acts on release, so the key is up before the terminal takes the keyboard.
    // A folded Workers section hides its rows, so Enter must not open one unseen.
    if (e.key === "enter") { this.armed = this.isFolded("Workers") ? null : this.current()?.address ?? null; return; }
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
    this.stop();
    run("layout.hide", { id: "board" });
  }

  // The header toggles its section. The title shrinks and truncates first; the detail keeps up to 60%.
  label(t, text, detail, folded = false) {
    return h_flex().id(`fold-${text}`).role("button").accessibility_label(`${text}, ${folded ? "folded" : "open"}`)
      .gap(8).items_center().justify_between().w_full().min_w(0).px(14).pt(9).pb(5)
      .on_click((_event, cx) => this.toggle(text, cx))
      .child(div().w(8).flex_none().text_size(9).text_color(t.dim).child(folded ? "▸" : "▾"))
      .child(div().flex_1().min_w(0).truncate().text_size(10.5).font_semibold().text_color(t.dim).child(text.toUpperCase()))
      .when(detail, (el) => el.child(this.note(t, detail).max_w("60%").min_w(0).truncate().text_right()));
  }

  divider(t) {
    return div().h(1).w_full().bg(t.border).flex_none();
  }

  note(t, text, color = t.dim) {
    return div().text_size(11).text_color(color).child(text);
  }

  mono(el) {
    const font = settings()?.font;
    return el.font_family(typeof font === "string" ? font : "JetBrains Mono");
  }

  stateNote(t, state, empty, errorLabel) {
    if (!state.loaded) return this.note(t, "Loading…");
    if (state.error) return this.note(t, errorLabel, t.blocked);
    if (!state.rows || (Array.isArray(state.rows) && !state.rows.length)) return this.note(t, empty);
    return null;
  }

  // Keep worker rows as direct scroll children so keyboard selection can reveal one.
  section(t, name, body, { first = false, detail = null } = {}) {
    const folded = this.isFolded(name);
    return [
      ...(first ? [] : [this.divider(t)]),
      this.label(t, name, detail, folded),
      ...(folded ? [] : body.map((row) => v_flex().w_full().min_w(0).px(14).child(row))),
      div().h(folded ? 4 : 10).flex_none(),
    ];
  }

  briefBlock(t, brief, first, warning) {
    const done = brief.items.filter((item) => item.done).length;
    const rows = brief.items.map((item) => h_flex().gap(4).items_start().py(2)
      .child(div().w(12).flex_none().text_color(item.done ? t.done : t.dim).child(item.done ? "✓" : "○"))
      .child(div().min_w(0).truncate().text_color(item.done ? t.foreground : t.muted).child(itemTitle(item.text))));
    if (!rows.length) rows.push(this.note(t, "No checklist items"));
    if (warning) rows.push(warning);
    return this.section(t, `Brief · ${brief.name}`, rows, { first, detail: `${done} of ${brief.items.length}` });
  }

  workerColor(t, state) {
    if (state === "blocked" || state === "error") return t.blocked;
    if (state === "working") return t.working;
    if (state === "reviewing") return t.ansi5;
    if (state === "done" || state === "merged") return t.done;
    return t.dim;
  }

  workerRow(t, w, selected) {
    const merged = w.status === "done" && this.queue.rows.some((row) => row.merged && !row.archived && row.task === w.brief);
    const state = merged ? "merged" : workerDisplayState(w);
    const color = this.workerColor(t, state);
    const pool = workerPool(w.pool);
    const name = div().min_w(0).truncate().child(w.name || w.address);
    if (!w.name) this.mono(name);
    return v_flex().id(`w-${w.address}`).gap(2).px(6).py(4).mx(-6).rounded(6)
      .on_click(() => this.open(w.address))
      .when(selected && !needsYou(w), (el) => el.bg(t.selected))
      .when(needsYou(w), (el) => el.bg(tint(t.blocked, selected ? "40" : "22")))
      .child(h_flex().gap(8).items_center()
        .child(div().size(7).flex_none().rounded(4).bg(color))
        .child(h_flex().gap(6).items_center().flex_1().min_w(0)
          .child(name)
          .when(pool, (el) => el.child(this.note(t, pool).min_w(0).truncate())))
        .child(this.note(t, state, color).flex_none())
        .child(this.note(t, statusAge(w.statusMs)).w(30).flex_none().text_right()))
      .when(needsYou(w), (el) => el.child(h_flex().gap(6).pl(15).items_start().justify_between()
        .when(w.msg, (row) => row.child(this.note(t, w.msg, t.muted).min_w(0).truncate()))
        .child(this.note(t, "↵ open", t.foreground).px(4).rounded(3).bg(t.raised).flex_none())));
  }

  queueRow(t, q) {
    const state = mergeQueueState(q, this.allWorkers);
    const color = q.merged || state === "ready" ? t.done
      : state === "review: FIX FIRST" ? t.blocked : state === "working" ? t.working : t.dim;
    return h_flex().gap(6).items_center().py(2)
      .child(h_flex().w(14).flex_none().items_center()
        .child(q.merged ? div().text_color(color).child("✓") : div().size(7).rounded(4).bg(color)))
      .child(this.mono(div()).flex_1().min_w(0).truncate().child(q.task))
      .child(this.note(t, state, t.muted).flex_none().max_w("45%").truncate());
  }

  bar(t, pct, tone, elapsed) {
    const color = tone === "red" ? t.blocked : tone === "amber" ? t.working : tone === "dim" ? t.dim : t.muted;
    return div().relative().h(4).w_full().rounded(2).bg(t.raised)
      .child(div().h(4).rounded(2).bg(color).w(`${clampPercent(pct)}%`))
      .when(Number.isFinite(elapsed), (bar) => {
        const mark = div().absolute().top(-1).w(1).h(6).bg(t.foreground);
        return bar.child(elapsed >= 1 ? mark.right(0) : mark.left(`${clampPercent(elapsed * 100)}%`));
      });
  }

  poolRow(t, pool, index) {
    const row = this.barRow(t, pool.label, pool.used ?? 0, pool.value, pool.tone, {
      tooltip: pool.tooltip, id: `quota-pool-${index}`, valueWidth: 112, elapsed: pool.elapsed,
    });
    return pool.detail ? v_flex().child(row).child(this.note(t, pool.detail).text_right()) : row;
  }

  barRow(t, label, pct, value, tone = "grey", { tooltip, id, valueWidth = 80, elapsed } = {}) {
    return h_flex().gap(10).items_center().py(2.5)
      .when(tooltip, (row) => row.id(id).tooltip(tooltip))
      .child(div().w(96).flex_none().truncate().child(label))
      .child(div().flex_1().min_w(0).child(this.bar(t, pct, tone, elapsed)))
      .child(this.note(t, value, t.muted).w(valueWidth).flex_none().text_right());
  }

  machineRows(t) {
    const m = this.machine.rows;
    const available = m?.availableMb;
    const memoryUsed = m?.totalMb > 0 && available != null ? 100 * (1 - available / m.totalMb) : 0;
    const loadPerCpu = m?.cpus && m.load1 != null ? 100 * m.load1 / m.cpus : 0;
    const load = m?.load1 != null && m.cpus ? `${m.load1.toFixed(1)} / ${m.cpus}` : "–";
    const backlog = this.queueData && this.workerCounts && !this.workers.error && !this.queueData.errors.length
      ? queuedBriefs(this.queueData.briefs, this.allWorkers, this.repo?.main, this.queueData.worktrees, localId(this.workerSpace))
      : null;
    return [
      this.barRow(t, "Memory", memoryUsed, available == null ? "–" : `${gb(available)} free`),
      this.barRow(t, "Load", loadPerCpu, load),
      h_flex().gap(10).items_start().justify_between().py(2)
        .child(div().child("Queue"))
        .child(this.note(t, backlog?.join(", ") || (backlog ? "none" : "–"), t.muted).flex_1().min_w(0).text_right()),
    ];
  }

  render(cx) {
    if (!checking() && visible()) this.start(cx);
    else if (this.tasks.length) this.stop();
    const t = theme();
    const kids = [];

    const briefNote = this.stateNote(t, this.briefs, "No live worker has a brief", "Could not load one or more briefs");
    if (!this.briefs.rows.length) {
      kids.push(...this.section(t, "Brief", [briefNote], { first: true }));
    } else {
      const last = this.briefs.rows.length - 1;
      this.briefs.rows.forEach((brief, i) => kids.push(...this.briefBlock(t, brief, i === 0, i === last ? briefNote : null)));
    }

    const workerNote = this.stateNote(t, this.workers, "No workers in this space", "Could not load all worker details");
    const head = kids.length + 2; // the divider and label come before the first worker row
    const selected = this.current()?.address;
    const workerRows = this.workers.rows.map((w) => this.workerRow(t, w, w.address === selected));
    if (workerNote) workerRows.push(workerNote);
    kids.push(...this.section(t, "Workers", workerRows, { detail: workerSummary(this.workerCounts) }));
    // A folded section has no rows to scroll to; the rows shift up when sections above are folded.
    this.rowIndex = this.isFolded("Workers") ? {}
      : Object.fromEntries(this.workers.rows.map((w, i) => [w.address, head + i]));

    const queueNote = this.stateNote(t, this.queue, "Nothing waiting to merge", "Could not load the full merge queue");
    const merged = this.queue.rows.filter((row) => row.merged);
    const queueRows = merged.slice(0, MERGED_ROW_LIMIT).map((row) => this.queueRow(t, row));
    const more = merged.length - MERGED_ROW_LIMIT;
    if (more > 0) queueRows.push(this.note(t, `${more} more merged today`, t.muted));
    for (const row of this.queue.rows) {
      if (!row.merged) queueRows.push(this.queueRow(t, row));
    }
    if (queueNote) queueRows.push(queueNote);
    kids.push(...this.section(t, "Merge queue", queueRows, { detail: "asks you only if critical" }));

    const room = this.machine.rows && workerRoom(this.machine.rows, this.roomCounts);
    const machineNote = this.stateNote(t, this.machine, "No machine data", "Some machine readings are unavailable");
    const machineRows = this.machineRows(t);
    if (machineNote) machineRows.push(machineNote);
    const roomHint = room && (room.reason ?? `room for ${room.slots} more`);
    kids.push(...this.section(t, "Machine", machineRows, { detail: roomHint }));

    const quotaNote = this.stateNote(t, this.quota, "No quota data", "Could not load quota from ai-usage");
    const quotaRows = this.quota.rows.map((pool, index) => this.poolRow(t, pool, index));
    if (quotaNote) quotaRows.push(quotaNote);
    kids.push(...this.section(t, "Quota used", quotaRows, { detail: "ai-usage · 5 min" }));

    return v_flex().id("space-board").size_full().min_h(0).min_w(0).bg(t.background).text_size(12).text_color(t.foreground)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .on_key_up((e, cx) => this.keyUp(e, cx))
      .child(h_flex().id("space-board-header").h(30).px(14).flex_none().items_center().justify_between()
        .on_click(() => this.handle.focus())
        .child(div().font_semibold().child("Board"))
        .child(this.mono(this.note(t, "⌃⇧A", t.muted))))
      .child(this.divider(t))
      .child(v_flex().id("space-board-scroll").flex_1().min_h(0).min_w(0).overflow_y_scrollbar().track_scroll(this.scroll).children(kids));
  }
}
