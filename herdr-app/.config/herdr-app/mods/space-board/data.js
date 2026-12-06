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
