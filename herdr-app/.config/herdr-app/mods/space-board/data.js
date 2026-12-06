function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function quotaTone(usedPercent) {
  if (usedPercent > 80) return "red";
  if (usedPercent > 50) return "amber";
  return "grey";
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
    parent: row.parent ?? null,
    brief: row.labels?.brief ?? null,
    pool: row.labels?.pool ?? null,
    space: row.labels?.["herdr.space"] ?? null,
    status: row.status?.state ?? null,
    msg: row.status?.msg ?? null,
    foreground: row.foreground?.name ?? null,
  };
}

export const WORKER_ORDER = Object.freeze({ blocked: 0, error: 1, working: 2, idle: 3, done: 4 });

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
  let hasResult = false;

  for (const line of briefLines(markdown)) {
    const heading = line.match(BRIEF_HEADING);
    if (heading) {
      section = heading[1] === "##" ? heading[2] : "";
      if (section === "Merged") merged = true;
      continue;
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

  return { name, items, progress, merged, hasResult };
}

export function reviewVerdict(text) {
  const verdict = text.match(/\b(?:FIX\s+FIRST|MERGE)\b/g)?.at(-1);
  return verdict?.replace(/\s+/, " ") ?? null;
}

function briefReviewVerdict(markdown) {
  let latest = null;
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

function readPools(json) {
  const pools = parseJson(json);
  if (!Array.isArray(pools)) return null;
  return pools
    .filter((pool) => typeof pool?.agent === "string" && !/^(antigravity|agy)$/i.test(pool.agent))
    .map(({ agent, account, left, status, nextResetAt = null }) => {
      const used = Number.isFinite(left) ? 100 - left : null;
      return { agent, account, used, status, nextResetAt, tone: quotaTone(used) };
    });
}

export function parsePools(json) {
  return readPools(json) ?? [];
}

const COMMAND_TIMEOUT = 2500;
const QUOTA_TIMEOUT = 30_000;

async function commandOutput(exec, errors, command, args, options = {}) {
  const label = [command, ...args].join(" ");
  const context = options.cwd ? ` (${options.cwd})` : "";
  try {
    const result = await exec(command, args, { timeout: COMMAND_TIMEOUT, ...options });
    if (result.code === 0 && typeof result.stdout === "string") return result.stdout;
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
  const output = cwd ? await commandOutput(exec, errors, "git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd }) : null;
  const commonDir = output?.trimEnd();
  const main = commonDir?.endsWith("/.git") ? commonDir.slice(0, -5) || "/" : null;
  const name = main?.split("/").at(-1) || null;
  return { main, name, errors };
}

// Keep the same agent names as the Noctalia hc session list. hc can retain a
// status after an agent returns to its shell, so status alone is insufficient.
const HC_AGENTS = new Set([
  "claude", "claude-code", "codex", "amp", "cmd", "command-code", "commandcode",
  "agy", "antigravity", "opencode", "pi", "gemini", "gemini-cli", "kimi", "kimi-code",
]);
const EMPTY_WORKER_DETAIL = {
  brief: null, pool: null, space: null, parent: null, msg: null, foreground: null,
};

export async function loadWorkers({ exec, repo, home }) {
  const errors = [];
  if (!repo?.main) return { workers: [], errors };
  const output = await commandOutput(exec, errors, "hc", ["ls", "--json"]);
  if (output === null) return { workers: [], errors };
  const listing = readHcListing(output);
  if (listing === null) return { workers: [], errors: ["hc ls: invalid terminal listing"] };

  const agents = listing.filter(({ agent, cwd }) => HC_AGENTS.has(agent) && typeof cwd === "string");
  const worktreeSuffix = repo.name ? `/.herdr/worktrees/${repo.name}/` : null;
  const worktreeRoot = worktreeSuffix && typeof home === "string" && home.startsWith("/")
    ? `${home.replace(/\/+$/, "")}${worktreeSuffix}` : null;
  const mainPrefix = `${repo.main.replace(/\/+$/, "")}/`;
  const inRepo = agents.filter(({ cwd }) => cwd === repo.main
    || cwd.startsWith(mainPrefix)
    || (worktreeRoot && cwd.startsWith(worktreeRoot))
    || (worktreeSuffix && cwd.startsWith(`~${worktreeSuffix}`)));

  const rows = await Promise.all(inRepo.map(async (worker) => {
    const output = await commandOutput(exec, errors, "hc", ["get", worker.address]);
    const detail = parseHcGet(output);
    if (output !== null && !detail) errors.push(`hc get ${worker.address}: invalid terminal detail`);
    if (detail?.foreground && !HC_AGENTS.has(detail.foreground)) return null;

    const status = workerState(detail?.status ?? worker.status);
    let prompt = null;
    if (status === "blocked") {
      const screen = await commandOutput(exec, errors, "hc", ["read", worker.address, "--lines", "6"]);
      // A blocked terminal can return the whole visible screen instead of the requested tail.
      prompt = screen?.trim().split(/\r?\n/).slice(-6).join("\n") || null;
    }
    return { ...worker, ...(detail ?? EMPTY_WORKER_DETAIL), status, prompt };
  }));
  const workers = rows.filter(Boolean).sort((a, b) => WORKER_ORDER[a.status] - WORKER_ORDER[b.status]);
  return { workers, errors };
}

export async function loadBriefs({ readText, repo, names = [] }) {
  const briefs = [];
  const errors = [];
  if (!repo?.main) return { briefs, errors };
  for (const name of new Set(names)) {
    if (typeof name !== "string" || !name || /[/\0]/.test(name)) {
      errors.push(`Invalid brief name: ${String(name)}`);
      continue;
    }
    const text = await briefText(readText, errors, repo.main, `${name}.md`, true);
    if (text !== null) briefs.push(parseBrief(text, name));
  }
  return { briefs, errors };
}

export async function loadQueue({ exec, readText, repo }) {
  const errors = [];
  if (!repo?.main) return { queue: [], errors };
  const output = await commandOutput(exec, errors, "git", ["worktree", "list", "--porcelain", "-z"], { cwd: repo.main });
  if (output === null) return { queue: [], errors };
  const worktrees = parseWorktrees(output, repo.main);
  if (!worktrees.length) return { queue: [], errors };

  const baseRefs = ["refs/heads/main", "refs/heads/master"];
  const refs = await commandOutput(exec, errors, "git", ["for-each-ref", "--format=%(refname)", ...baseRefs], { cwd: repo.main });
  const availableRefs = (refs ?? "").split(/\r?\n/);
  const baseRef = baseRefs.find((ref) => availableRefs.includes(ref));

  const rows = await Promise.all(worktrees.map(async (worktree) => {
    const { task, path } = worktree;
    const brief = await briefText(readText, errors, repo.main, `${task}.md`);
    if (brief !== null && parseBrief(brief, task).merged) return null;

    const [counts, status, report] = await Promise.all([
      baseRef ? commandOutput(exec, errors, "git", ["rev-list", "--count", `${baseRef}..HEAD`], { cwd: path }) : null,
      commandOutput(exec, errors, "git", ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal"], { cwd: path }),
      briefText(readText, errors, repo.main, `${task}.review.md`),
    ]);
    const ahead = nonnegativeInteger(counts?.trim());
    if (counts !== null && ahead === null) errors.push(`git rev-list (${path}): invalid commit count`);
    const dirty = status === null ? null : status.length > 0;
    const review = reviewVerdict(report ?? "") ?? briefReviewVerdict(brief ?? "");
    return { ...worktree, ahead, dirty, review };
  }));

  return { queue: rows.filter(Boolean), errors };
}

export async function loadQuota({ exec }) {
  const errors = [];
  const output = await commandOutput(exec, errors, "ai-usage", ["--json"], { timeout: QUOTA_TIMEOUT });
  if (output === null) return { pools: [], errors };
  const pools = readPools(output);
  if (pools === null) errors.push("ai-usage: invalid quota listing");
  return { pools: pools ?? [], errors };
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
