// Voyage history: keeps our crew's finished voyages for 6 months, so the
// calendar can show past months. Saved in the ANNOUNCED KV namespace:
//   "history:active"   the voyages seen on the last check (to notice when one finishes)
//   "history:2026-12"  the finished voyages of that month (deleted by itself after 6 months)

const ACTIVE_KEY = "history:active";
const MONTH_PREFIX = "history:";
export const KEEP_MONTHS = 6;

// Runs every minute (worker.js) with the fresh event list from Discord.
// A voyage counts as sailed when it disappears from Discord after its start time,
// or when a repeating voyage moves on to its next date. Voyages deleted before
// they start are cancellations and aren't kept.
export async function recordHistory(env, data, now = Date.now()) {
  if (!env.ANNOUNCED) return;
  const before = await env.ANNOUNCED.get(ACTIVE_KEY, "json");
  const current = Object.fromEntries(data.events.map((e) => [e.id, slim(e)]));

  if (before) {
    const sailed = Object.values(before).filter((old) => {
      if (Date.parse(old.start) > now) return false; // hadn't started yet
      const cur = current[old.id];
      return !cur || cur.start !== old.start;
    });
    if (sailed.length) await addToMonths(env, sailed);
  }

  if (!before || JSON.stringify(before) !== JSON.stringify(current)) {
    await env.ANNOUNCED.put(ACTIVE_KEY, JSON.stringify(current));
  }
}

// What /api/history?month=2026-11 returns
export async function getHistoryMonth(env, month) {
  if (!env.ANNOUNCED) return [];
  return (await env.ANNOUNCED.get(MONTH_PREFIX + month, "json")) || [];
}

async function addToMonths(env, list) {
  const byMonth = new Map();
  for (const ev of list) {
    const month = ev.start.slice(0, 7);
    if (!byMonth.has(month)) byMonth.set(month, []);
    byMonth.get(month).push(ev);
  }
  for (const [month, add] of byMonth) {
    const [y, m] = month.split("-").map(Number);
    // Kept until 6 full months after that month ends, then deleted by Cloudflare
    const expiration = Math.floor(Date.UTC(y, m + KEEP_MONTHS, 1) / 1000);
    if (expiration * 1000 < Date.now() + 60000) continue; // already too old to keep
    const key = MONTH_PREFIX + month;
    const saved = (await env.ANNOUNCED.get(key, "json")) || [];
    const have = new Set(saved.map((e) => `${e.id}|${e.start}`));
    for (const ev of add) if (!have.has(`${ev.id}|${ev.start}`)) saved.push(ev);
    saved.sort((a, b) => a.start.localeCompare(b.start));
    await env.ANNOUNCED.put(key, JSON.stringify(saved), { expiration });
  }
}

// Only what the calendar needs, to keep the stored months small
function slim(e) {
  return {
    id: e.id,
    name: e.name,
    start: e.start,
    end: e.end,
    hasEnd: e.hasEnd,
    location: e.location || "",
    interested: e.interested ?? null,
    recurring: e.recurring || false,
    hostName: e.hostName || null,
  };
}
