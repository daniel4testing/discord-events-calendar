// Blockades from the game's own blockade page (Emerald), read as JSON:
// https://emerald.puzzlepirates.com/yoweb/blockade/json.wm
//
// - Event blockades ("event": true) are left out everywhere.
// - Checked on the game's clock (US Pacific, so daylight saving is handled by itself):
//   every 10 minutes Thursday to Sunday, every 2 minutes on Friday 10:00–15:00 (when blockades
//   are declared), once a day Monday to Wednesday, every minute while a round is being played,
//   and every 5 minutes during the break between rounds (the page counts down to the next one).
// - What was read is kept in KV, and only saved again when something changed, to stay well
//   within the free plan's daily writes.
// The site shows the saved list, and reminders.js sends the alliance alerts from it.

export const OFFICIAL_JSON = "https://emerald.puzzlepirates.com/yoweb/blockade/json.wm";
export const OFFICIAL_PAGE = "https://emerald.puzzlepirates.com/yoweb/blockade/status.wm";
export const GAME_TIMEZONE = "America/Los_Angeles";
const KV_KEY = "blockades:official";
const LIVE_CAP_MS = 3 * 3600000; // a blockade is never live longer than this (3 rounds of ~45 min, 2 breaks, a reboot)
const START_WATCH_MS = 3 * 60000; // check every minute from 3 minutes before a round is due to start

// Our flag and the coalition's, by flag ID (the number after "flagid=" in a flag's Yoweb link).
// By ID, a flag that renames itself still counts. To add one: copy a line.
export const WATCH_FLAG_IDS = {
  10006353: "Imperial Coalition",
  10002675: "Black Flag",
  10007174: "Crash Out",
  10006304: "Don't Open Till Doomsday",
  10006494: "No Bamboozles",
};

// ---------- Reading the JSON ----------

/** The phase of a blockade: "upcoming", "round" (being played), "break" (between rounds), or "done". */
export function phaseOf(b) {
  if (b.state === "completed") return "done";
  if (b.roundStarted) return "round";
  const roundsPlayed = (b.teams || []).reduce((n, t) => n + (Number(t.roundsWon) || 0), 0);
  return roundsPlayed > 0 ? "break" : "upcoming";
}

/**
 * Turns the game's JSON into the list the site and the alerts use: event blockades left out,
 * flags we watch marked, and the first start time remembered from the previous list (the game
 * only gives the time of the next change: the start, a round's end, the next round, or the end).
 */
export function normalize(json, previous = [], now = Date.now()) {
  const before = new Map(previous.map((b) => [b.id, b]));
  const out = [];
  for (const b of json?.blockades || []) {
    if (b.event) continue; // event blockades aren't shown or alerted
    const phase = phaseOf(b);
    const prev = before.get(b.blockadeId);
    const at = Number(b.roundTime) || null;
    const start = prev?.start ?? (phase === "upcoming" ? at : null);
    const teams = (b.teams || []).map((t) => ({
      teamId: t.teamId,
      flagId: t.flagId,
      name: String(t.name || "Unknown flag"),
      role: t.role, // "attacker", "defender" or "brigand_king"
      points: Number(t.points) || 0,
      roundsWon: Number(t.roundsWon) || 0,
      ...(t.kingPower != null ? { kingPower: t.kingPower } : {}),
      watched: t.role !== "brigand_king" && Object.hasOwn(WATCH_FLAG_IDS, String(t.flagId)),
    }));
    out.push({
      id: b.blockadeId,
      island: String(b.island || "Unknown island"),
      phase,
      // The game counts rounds from 0 (round 0 is the first one): shown as 1, 2, 3
      round: Number.isFinite(Number(b.round)) && b.round !== null ? Number(b.round) + 1 : null,
      at, // the time of the next change (start, end of round, next round, end)
      start, // when round 1 started (or starts), if known
      liveSince: phase === "round" || phase === "break" ? prev?.liveSince ?? now : null,
      endedAt: phase === "done" ? at : null,
      winningBid: b.winningBid ?? null,
      pay: b.skilledSwabbiePay ?? null,
      shipBudget: b.influenceCap || null,
      winner: phase === "done" ? teams.find((t) => t.teamId === b.winner)?.name ?? null : null,
      teams,
    });
  }
  return out.sort((a, b) => (a.start ?? a.at ?? 0) - (b.start ?? b.at ?? 0));
}

// ---------- When to check ----------

/** The day of the week (0 = Sunday), hour and minute on the game's clock. */
export function gameClock(now) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: GAME_TIMEZONE, weekday: "short", hour: "numeric", minute: "numeric", hourCycle: "h23",
  }).formatToParts(new Date(now)).map((x) => [x.type, x.value]));
  return { day: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday), hour: Number(p.hour), minute: Number(p.minute) };
}

/** Whether to read the game's page this minute, given what we last saw. */
export function shouldCheck(now, saved) {
  if (!saved) return true; // never read yet
  const live = saved.blockades.filter((b) => (b.phase === "round" || b.phase === "break")
    && !(b.liveSince && now - b.liveSince > LIVE_CAP_MS)); // stuck "live" for too long: stop the minute checks
  // A round being played: every minute, so no points are missed
  if (live.some((b) => b.phase === "round")) return true;
  // A round (or the blockade) about to start, or due and not shown as started yet: every minute
  if (saved.blockades.some((b) => (b.phase === "upcoming" || b.phase === "break") && b.at
    && now >= b.at - START_WATCH_MS && now - b.at < 15 * 60000)) return true;
  const { day, hour, minute } = gameClock(now);
  if (live.length) return minute % 5 === 0; // between rounds
  if (day === 5 && hour >= 10 && hour < 15) return minute % 2 === 0; // Friday, around the declarations
  if (day === 4 || day === 5 || day === 6 || day === 0) return minute % 10 === 0; // Thursday to Sunday
  return hour === 6 && minute === 0; // Monday to Wednesday: once a day
}

// ---------- Reading and saving ----------

/** The saved list: { checkedAt, blockades: [...] }, or null if never read. */
export async function loadBlockades(env) {
  if (!env.ANNOUNCED) return null;
  return env.ANNOUNCED.get(KV_KEY, "json");
}

/**
 * Called every minute: reads the game's page when the schedule says so, and saves the list if it
 * changed. Never throws; returns the list to use (new or saved).
 */
export async function refreshBlockades(env, now = Date.now()) {
  let saved = null;
  try {
    saved = await loadBlockades(env);
    if (!shouldCheck(now, saved)) return saved;
    const res = await fetch(OFFICIAL_JSON, { headers: { "User-Agent": "VoyagesCalendar (voyages.ostras.net)" } });
    if (!res.ok) throw new Error(`the blockade page answered ${res.status}`);
    const blockades = normalize(await res.json(), saved?.blockades || [], now);
    const changed = JSON.stringify(blockades) !== JSON.stringify(saved?.blockades);
    const next = { checkedAt: now, blockades };
    if (changed || !saved) await env.ANNOUNCED.put(KV_KEY, JSON.stringify(next));
    return next;
  } catch (err) {
    console.error("Blockade check failed (tries again on the next check):", err.message);
    return saved;
  }
}

/** The start of a blockade that hasn't started yet (for the 35-minute alliance alert), or null. */
export const upcomingStart = (b) => (b.phase === "upcoming" ? b.at : null);
