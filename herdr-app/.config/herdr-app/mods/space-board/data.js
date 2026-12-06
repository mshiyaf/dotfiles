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

export function parseHcLs(json) {
  const listing = parseJson(json);
  if (!Array.isArray(listing?.terminals)) return [];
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

export function parseBrief(markdown, name) {
  const items = [];
  const progress = [];
  const completed = new Set();
  let section = "";
  let merged = false;
  let hasResult = false;

  for (const line of markdown.split(/\r?\n/)) {
    const heading = line.match(/^ {0,3}(#{1,2})[\t ]+(.+?)(?:[\t ]+#+)?\s*$/);
    if (heading) {
      section = heading[1] === "##" ? heading[2] : "";
      if (section === "Merged") merged = true;
      if (/^Result\b/.test(section)) hasResult = true;
      continue;
    }

    if (section === "Progress" && line.trim()) {
      const entry = line.trim().replace(/^[-*+]\s+/, "");
      progress.push(entry);
      const item = entry.match(/^Item\s+(\d+)\s*:/i);
      if (item) completed.add(Number(item[1]));
    }
    if (section === "Acceptance" || REVIEW_ROUND.test(section)) {
      const item = line.match(/^\s*-\s+\[([ xX])\]\s+(?:(\d+)[.)]?\s+)?(.+?)\s*$/);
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
  if (/\bFIX\s+FIRST\b/.test(text)) return "FIX FIRST";
  if (/\bMERGE\b/.test(text)) return "MERGE";
  return null;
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

export function parsePools(json) {
  const pools = parseJson(json);
  if (!Array.isArray(pools)) return [];
  return pools
    .filter((pool) => typeof pool?.agent === "string" && !/^(antigravity|agy)$/i.test(pool.agent))
    .map(({ agent, account, left, status, nextResetAt = null }) => {
      const used = Number.isFinite(left) ? 100 - left : null;
      return { agent, account, used, status, nextResetAt, tone: quotaTone(used) };
    });
}
