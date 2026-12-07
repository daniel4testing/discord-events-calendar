// External voyages: reads other crews' public calendar feeds (.ics) so their
// voyages can be shown on the site next to ours. They are only shown on the
// page: they are NOT added to our calendar.ics feed and the bot never announces them.

export const EXTERNAL_FEEDS = [
  {
    name: "Voyager",
    url: "https://voyages.alagesia.dev/calendar.ics",
    site: "https://voyages.alagesia.dev/",
  },
];

const CACHE_SECONDS = 600; // read each feed at most every 10 minutes
const DEFAULT_LENGTH_MINUTES = 120; // used when an event has no end time
const LOOKAHEAD_DAYS = 60; // how far ahead repeating events are listed
const MAX_REPEATS = 10; // most dates listed for one repeating event

let memo = { at: 0, data: null };

// Returns { events: [...], sources: [...] }. Never throws: a feed that fails
// is skipped, so our own events always still load.
export async function loadExternalEvents() {
  if (memo.data && Date.now() - memo.at < CACHE_SECONDS * 1000) return memo.data;

  const results = await Promise.all(
    EXTERNAL_FEEDS.map(async (feed) => {
      try {
        const res = await fetch(feed.url, {
          headers: { "User-Agent": "VoyagesCalendar (voyages.ostras.net)" },
          cf: { cacheTtl: CACHE_SECONDS, cacheEverything: true },
        });
        if (!res.ok) throw new Error(`${feed.url} returned ${res.status}`);
        const text = await res.text();
        return { ok: true, events: parseIcs(text, feed) };
      } catch (err) {
        console.error("External feed failed:", feed.name, err.message);
        return { ok: false, events: [] };
      }
    })
  );

  const anyOk = results.some((r) => r.ok);
  if (!anyOk && memo.data) return memo.data; // all feeds down: keep last good copy

  const data = {
    events: results.flatMap((r) => r.events).sort((a, b) => a.start.localeCompare(b.start)),
    sources: EXTERNAL_FEEDS.map((f, i) => ({ name: f.name, site: f.site, ok: results[i].ok })),
  };
  memo = { at: Date.now(), data };
  return data;
}

// ---------- .ics reading ----------

export function parseIcs(text, feed, now = Date.now()) {
  // Long lines in .ics files are split with a newline + space; join them back.
  const lines = text.replace(/\r\n|\r/g, "\n").replace(/\n[ \t]/g, "").split("\n");

  const raw = [];
  let cur = null;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") { cur = {}; continue; }
    if (line === "END:VEVENT") { if (cur) raw.push(cur); cur = null; continue; }
    if (!cur) continue;
    const m = line.match(/^([A-Za-z0-9-]+)((?:;[^:]*)?):(.*)$/);
    if (!m) continue;
    const name = m[1].toUpperCase();
    const params = {};
    for (const p of m[2].split(";").slice(1)) {
      const [k, ...v] = p.split("=");
      params[k.toUpperCase()] = v.join("=").replace(/^"|"$/g, "");
    }
    if (!(name in cur)) cur[name] = { value: m[3], params };
  }

  const out = [];
  for (const ev of raw) {
    if ((ev.STATUS?.value || "").toUpperCase() === "CANCELLED") continue;
    if (!ev.DTSTART) continue;

    const s = parseDate(ev.DTSTART);
    if (!s) continue;
    let e = ev.DTEND ? parseDate(ev.DTEND) : null;
    let lengthMs;
    if (e) lengthMs = e.ms - s.ms;
    else if (ev.DURATION) lengthMs = parseDuration(ev.DURATION.value);
    else lengthMs = s.allDay ? 86400000 : DEFAULT_LENGTH_MINUTES * 60000;
    if (!(lengthMs > 0)) lengthMs = DEFAULT_LENGTH_MINUTES * 60000;

    // Repeats are worked out in the event's own local time, so a 21:00 Lisbon
    // event stays at 21:00 Lisbon after the clocks change.
    const toUtc = s.tz ? (w) => zonedToUtc(wallParts(w), s.tz) : (w) => w;
    const starts = ev.RRULE ? expandRule(s.wall, ev.RRULE.value, lengthMs, now, toUtc) : [s.ms];
    const uid = ev.UID?.value || `${feed.name}-${s.ms}-${ev.SUMMARY?.value || ""}`;

    // Voyager posts blockades as events whose description starts with "Blockade ·"
    const description = unescape(ev.DESCRIPTION?.value || "");
    const blockadeLine = description.split("\n").find((l) => /^[\s"“”']*blockade\b/i.test(l));

    for (const startMs of starts) {
      const endMs = startMs + lengthMs;
      if (endMs <= now) continue; // already over
      out.push({
        id: `ext:${uid}:${startMs}`,
        name: unescape(ev.SUMMARY?.value || "Untitled voyage"),
        description,
        blockade: blockadeLine ? blockadeLine.replace(/^[\s"“”']+|[\s"“”']+$/g, "") : null,
        start: new Date(startMs).toISOString(),
        end: new Date(endMs).toISOString(),
        hasEnd: Boolean(ev.DTEND || ev.DURATION),
        allDay: s.allDay,
        live: startMs <= now && now < endMs,
        location: unescape(ev.LOCATION?.value || ""),
        interested: null,
        recurring: Boolean(ev.RRULE),
        url: safeLink(ev.URL?.value, feed.site),
        image: null,
        external: true,
        source: feed.name,
        sourceSite: feed.site,
      });
    }
  }
  return out;
}

// Only plain web links are used from someone else's feed
function safeLink(v, fallback) {
  try {
    const u = new URL((v || "").trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : fallback;
  } catch {
    return fallback;
  }
}

function unescape(v) {
  return v.replace(/\\([\\,;nN])/g, (_, c) => (c === "n" || c === "N" ? "\n" : c)).trim();
}

// Returns { ms, allDay } in UTC milliseconds.
function parseDate(prop) {
  const v = prop.value.trim();
  const d = v.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (d || prop.params.VALUE === "DATE") {
    const [, y, mo, da] = d || v.match(/^(\d{4})(\d{2})(\d{2})/);
    const ms = Date.UTC(+y, mo - 1, +da);
    return { ms, wall: ms, tz: null, allDay: true };
  }
  const t = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z?)$/);
  if (!t) return null;
  const [, y, mo, da, h, mi, se = "0", z] = t;
  const parts = [+y, mo - 1, +da, +h, +mi, +se];
  const wall = Date.UTC(...parts);
  if (z || !prop.params.TZID) return { ms: wall, wall, tz: null, allDay: false }; // UTC (or no zone given)
  return { ms: zonedToUtc(parts, prop.params.TZID), wall, tz: prop.params.TZID, allDay: false };
}

function wallParts(w) {
  const d = new Date(w);
  return [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()];
}

// Converts a wall-clock time in a named timezone (e.g. Europe/Lisbon) to UTC.
function zonedToUtc(parts, tz) {
  const guess = Date.UTC(...parts);
  try {
    const first = guess - offsetAt(guess, tz);
    return guess - offsetAt(first, tz);
  } catch {
    return guess; // unknown timezone name: treat as UTC
  }
}
function offsetAt(ms, tz) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
}

function parseDuration(v) {
  const m = v.match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return NaN;
  const [, sign, w = 0, d = 0, h = 0, mi = 0, s = 0] = m;
  const ms = ((+w * 7 + +d) * 86400 + +h * 3600 + +mi * 60 + +s) * 1000;
  return sign === "-" ? -ms : ms;
}

// Lists the upcoming dates of a repeating event (daily, weekly, monthly, yearly),
// which covers the repeat options Discord offers.
function expandRule(startMs, rule, lengthMs, now, toUtc) {
  const r = Object.fromEntries(rule.split(";").map((p) => p.split("=")).map(([k, v]) => [k.toUpperCase(), v]));
  const freq = r.FREQ;
  const interval = Math.max(1, parseInt(r.INTERVAL || "1", 10));
  const count = r.COUNT ? parseInt(r.COUNT, 10) : Infinity;
  const until = r.UNTIL ? parseDate({ value: r.UNTIL, params: {} })?.ms ?? Infinity : Infinity;
  const horizon = now + LOOKAHEAD_DAYS * 86400000;
  const days = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

  const base = new Date(startMs);
  const occurrences = [];
  let added = 0;

  const nthWeekday = (y, m, n, wd) => {
    // n = 1..4 or -1 (last); returns the day of the month, or null
    if (n > 0) {
      const first = new Date(Date.UTC(y, m, 1)).getUTCDay();
      const day = 1 + ((wd - first + 7) % 7) + (n - 1) * 7;
      return day <= new Date(Date.UTC(y, m + 1, 0)).getUTCDate() ? day : null;
    }
    const lastDate = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    const lastWd = new Date(Date.UTC(y, m, lastDate)).getUTCDay();
    return lastDate - ((lastWd - wd + 7) % 7);
  };

  const monthlyByDay = freq === "MONTHLY" && r.BYDAY && r.BYDAY.match(/^([+-]?\d)([A-Z]{2})$/);
  const weeklyDays = freq === "WEEKLY" && r.BYDAY
    ? r.BYDAY.split(",").map((d) => days.indexOf(d.slice(-2))).filter((d) => d >= 0)
    : null;

  for (let i = 0; i < 2000 && added < count; i++) {
    let candidates = [];
    if (freq === "DAILY") {
      candidates = [startMs + i * interval * 86400000];
    } else if (freq === "WEEKLY") {
      const weekStart = startMs + i * interval * 7 * 86400000;
      if (weeklyDays && weeklyDays.length) {
        const wd0 = new Date(weekStart).getUTCDay();
        candidates = weeklyDays
          .map((wd) => weekStart + ((wd - wd0 + 7) % 7) * 86400000)
          .sort((a, b) => a - b);
      } else candidates = [weekStart];
    } else if (freq === "MONTHLY" || freq === "YEARLY") {
      const months = freq === "MONTHLY" ? i * interval : i * interval * 12;
      const y = base.getUTCFullYear(), m = base.getUTCMonth() + months;
      const yy = y + Math.floor(m / 12), mm = ((m % 12) + 12) % 12;
      let day = base.getUTCDate();
      if (monthlyByDay) day = nthWeekday(yy, mm, parseInt(monthlyByDay[1], 10), days.indexOf(monthlyByDay[2]));
      else if (day > new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate()) day = null; // e.g. 31st in a short month
      if (day) candidates = [Date.UTC(yy, mm, day, base.getUTCHours(), base.getUTCMinutes(), base.getUTCSeconds())];
    } else {
      return [startMs]; // repeat type we don't know: just show the first date
    }

    for (const c of candidates) {
      if (c < startMs || added >= count) continue;
      const real = toUtc(c);
      if (real > until || real > horizon) return occurrences;
      added++;
      if (real + lengthMs > now) occurrences.push(real);
      if (occurrences.length >= MAX_REPEATS) return occurrences;
    }
  }
  return occurrences;
}
