// Discord Events Calendar: a Cloudflare Worker that reads a server's
// Scheduled Events from Discord and serves them as JSON (/api/events),
// as a subscribe-able calendar feed (/calendar.ics), plus the static page.
// It also answers the crew's /todo slash commands (see todo.js) and adds
// other crews' public voyages to the page (see external.js), and blockades
// from the game's own blockade page (see blockades.js).

import { handleInteraction, registerTodoCommands } from "./todo.js";
import { loadExternalEvents } from "./external.js";
import { sendReminders, remindButton } from "./reminders.js";
import { recordHistory, getHistoryMonth } from "./history.js";
import { refreshBlockades, loadBlockades, OFFICIAL_PAGE } from "./blockades.js";

const DISCORD_API = "https://discord.com/api/v10";
const CACHE_SECONDS = 60; // ask Discord at most once a minute per worker instance
const DEFAULT_LENGTH_MINUTES = 120; // used when an event has no end time

let memo = { at: 0, data: null };
// The last good copy from Discord, shared by every copy of the worker in a data centre (Cache API),
// so a busy page doesn't make each copy ask Discord, and a Discord hiccup still serves the list
const SHARED_KEY = "https://voyages-cache.internal/discord-events";
const SHARED_KEEP_SECONDS = 24 * 3600;
// The copy of Discord's list that the every-minute job keeps in KV, for every other reader
const COPY_KEY = "discord-events-copy";
let lastCopySig = null;
const MAX_WAIT_SECONDS = 15; // on a 429, wait this long at most and try once more

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Discord sends the slash commands (/todo, /notify, /voyages) here
    if (url.pathname === "/interactions" && request.method === "POST") {
      return handleInteraction(request, env, () => loadEvents(env));
    }

    // Past voyages for the calendar, one month at a time: /api/history?month=2026-11
    if (url.pathname === "/api/history") {
      const month = url.searchParams.get("month") || "";
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return json({ error: "Ask for a month like ?month=2026-11." }, 400);
      try {
        return json({ month, events: await getHistoryMonth(env, month) });
      } catch (err) {
        console.error(err);
        return json({ error: "Past voyages couldn't be loaded." }, 502);
      }
    }

    if (url.pathname === "/api/events" || url.pathname === "/calendar.ics") {
      const discordError = "Events couldn't be loaded from Discord. Check the bot token, the server ID, and that the bot is in the server.";
      let data;
      try {
        data = await loadEvents(env);
      } catch (err) {
        console.error(err);
        // The page still gets the blockades (live score) when Discord fails; only the calendar feed stops
        if (url.pathname !== "/api/events") return json({ error: discordError }, 502);
        data = { name: env.CALENDAR_NAME || "Voyages", events: null, eventsError: discordError };
      }

      if (url.pathname === "/api/events") {
        // Other crews' voyages go to the page only: never into calendar.ics or announcements
        const [external, official] = await Promise.all([loadExternalEvents(), loadBlockades(env).catch(() => null)]);
        return json({
          ...data, external: external.events, externalSources: external.sources,
          // Blockades come from the game's own page (event blockades left out)
          blockades: official?.blockades || [], blockadesCheckedAt: official?.checkedAt ?? null, blockadePage: OFFICIAL_PAGE,
        });
      }

      return new Response(buildIcs(data, url.host), {
        headers: {
          "content-type": "text/calendar; charset=utf-8",
          "content-disposition": 'inline; filename="calendar.ics"',
          "cache-control": `public, max-age=${CACHE_SECONDS}`,
        },
      });
    }

    // Everything else is the static site in /public
    return env.ASSETS.fetch(request);
  },

  // Runs on the schedule in wrangler.toml ([triggers] crons): announces new events,
  // posts reminders before voyages, and makes sure the slash commands are registered
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(everyMinute(env));
    ctx.waitUntil(registerTodoCommands(env));
  },
};

// Only the every-minute job asks Discord for the list (announceNewEvents). Everyone else
// (the page, calendar.ics, /voyages, reminders) reads the copy it saves, so the number of
// calls to Discord stays the same however many people have the page open.
// Discord's event list allows about one call every few seconds; two callers at once got 429s.
async function loadEvents(env) {
  if (memo.data && Date.now() - (memo.checked || memo.at) < CACHE_SECONDS * 1000) return memo.data;
  let shared = null;
  try {
    const hit = await caches.default.match(SHARED_KEY);
    if (hit) shared = await hit.json();
  } catch {}
  if (shared?.data && Date.now() - shared.at < CACHE_SECONDS * 1000) {
    memo = shared;
    return shared.data;
  }
  // The copy the every-minute job keeps in KV (rewritten only when the list changes)
  let saved = null;
  try {
    saved = env.ANNOUNCED ? await env.ANNOUNCED.get(COPY_KEY, "json") : null;
  } catch {}
  const best = [memo, shared, saved].filter((m) => m?.data).sort((a, b) => b.at - a.at)[0];
  if (best) {
    // Keep the copy's own time (so a newer copy always wins); look again in a minute
    memo = { at: best.at, data: best.data, checked: Date.now() };
    return best.data;
  }
  // No copy anywhere yet (first run): ask Discord once ourselves
  const data = await fetchFromDiscord(env);
  await rememberEvents(data);
  return data;
}

async function rememberEvents(data, env = null) {
  memo = { at: Date.now(), data };
  try {
    await caches.default.put(SHARED_KEY, new Response(JSON.stringify(memo), {
      headers: { "content-type": "application/json", "cache-control": `public, max-age=${SHARED_KEEP_SECONDS}` },
    }));
  } catch {} // no shared cache here (e.g. workers.dev): the per-copy memo still works
  if (!env?.ANNOUNCED) return;
  // KV allows ~1,000 writes a day, so only write when something on the list changed
  const { updated, ...rest } = data;
  const sig = JSON.stringify(rest);
  if (sig === lastCopySig) return;
  try {
    const old = await env.ANNOUNCED.get(COPY_KEY, "json");
    if (old?.data) {
      const { updated: _u, ...oldRest } = old.data;
      if (JSON.stringify(oldRest) === sig) { lastCopySig = sig; return; }
    }
    await env.ANNOUNCED.put(COPY_KEY, JSON.stringify(memo));
    lastCopySig = sig;
  } catch (err) {
    console.error("Couldn't save the copy of the voyage list:", err);
  }
}

async function discord(path, env, options = {}) {
  const res = await fetch(DISCORD_API + path, {
    method: options.method || "GET",
    headers: {
      Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
      "User-Agent": "DiscordBot (https://github.com/discord-events-calendar, 1.0)",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  if (res.status === 429 && !options.retried) {
    // Too many requests: Discord says how long to wait (usually a few seconds). Wait, then try once more
    const body = await res.json().catch(() => ({}));
    const wait = Number(body.retry_after ?? res.headers.get("retry-after") ?? 1);
    if (wait <= MAX_WAIT_SECONDS) {
      console.warn(`Discord ${path} asked to wait ${wait}s; trying again after that`);
      await new Promise((r) => setTimeout(r, Math.ceil(wait * 1000) + 250));
      return discord(path, env, { ...options, retried: true });
    }
    throw new Error(`Discord ${path} returned 429: ${JSON.stringify(body)}`);
  }
  if (!res.ok) throw new Error(`Discord ${path} returned ${res.status}: ${await res.text()}`);
  return res.json();
}

async function fetchFromDiscord(env) {
  const guild = env.GUILD_ID;
  const [events, channels] = await Promise.all([
    discord(`/guilds/${guild}/scheduled-events?with_user_count=true`, env),
    discord(`/guilds/${guild}/channels`, env).catch(() => []), // only used for nicer location names
  ]);

  const channelNames = new Map(channels.map((c) => [c.id, c.name]));

  const active = events.filter((e) => e.status === 1 || e.status === 2); // 1 = scheduled, 2 = live now
  const list = active
    .map((e) => {
      // A recurring event keeps its series: cancelling or moving one date only adds an "exception".
      // The exception's id is a snowflake holding that date's original start time.
      const exception = (e.guild_scheduled_event_exceptions || []).find(
        (x) => snowflakeTime(x.event_exception_id) === Date.parse(e.scheduled_start_time)
      );
      if (exception?.is_canceled) return null; // this date was cancelled in Discord
      const startRaw = exception?.scheduled_start_time || e.scheduled_start_time; // moved to another time
      const endRaw = exception?.scheduled_start_time ? exception.scheduled_end_time : e.scheduled_end_time;
      const start = new Date(startRaw).toISOString();
      const end = endRaw
        ? new Date(endRaw).toISOString()
        : new Date(Date.parse(start) + DEFAULT_LENGTH_MINUTES * 60000).toISOString();

      let location = "";
      if (e.entity_type === 3) location = e.entity_metadata?.location || "";
      else if (channelNames.has(e.channel_id)) location = `#${channelNames.get(e.channel_id)}`;
      else location = "Discord";

      return {
        id: e.id,
        name: e.name,
        description: e.description || "",
        start,
        end,
        hasEnd: Boolean(endRaw),
        live: e.status === 2,
        location,
        channelId: e.channel_id || null,
        interested: typeof e.user_count === "number" ? e.user_count : null,
        hostName: e.creator?.global_name || e.creator?.username || null, // who posted the event
        recurring: Boolean(e.recurrence_rule),
        url: `https://discord.com/events/${guild}/${e.id}`,
        image: e.image ? `https://cdn.discordapp.com/guild-events/${e.id}/${e.image}.png?size=512` : null,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.start.localeCompare(b.start));

  // ids: every active event, cancelled dates included, so a series isn't announced again later
  return { name: env.CALENDAR_NAME || "Voyages", updated: new Date().toISOString(), events: list, ids: active.map((e) => e.id) };
}

// Discord ids carry their creation time: milliseconds since 2015-01-01
function snowflakeTime(id) {
  try {
    return Number((BigInt(id) >> 22n) + 1420070400000n);
  } catch {
    return NaN;
  }
}

async function everyMinute(env) {
  try {
    await announceNewEvents(env);
  } catch (err) {
    console.error("Announcements failed:", err);
  }
  let official = null;
  try {
    official = await refreshBlockades(env); // reads the game's blockade page when the schedule says so
  } catch (err) {
    console.error("Blockades failed:", err);
  }
  try {
    await sendReminders(env, await loadEvents(env), await loadExternalEvents(), official);
  } catch (err) {
    console.error("Reminders failed:", err);
  }
  try {
    await recordHistory(env, await loadEvents(env));
  } catch (err) {
    console.error("History failed:", err);
  }
}

// ---------- Announcements ----------

// Posts a message in ANNOUNCE_CHANNEL_ID for every event the bot hasn't announced yet.
// The IDs already announced are kept in the ANNOUNCED KV namespace.
async function announceNewEvents(env) {
  // Always refresh the list (the website, /voyages and reminders read this copy), even with announcements off
  const data = await fetchFromDiscord(env);
  await rememberEvents(data, env);
  if (!env.ANNOUNCE_CHANNEL_ID || !env.ANNOUNCED) return; // announcements switched off

  const currentIds = data.ids || data.events.map((e) => e.id);
  const stored = await env.ANNOUNCED.get("announced", "json");

  // Very first run: remember what already exists instead of announcing all of it at once
  if (stored === null) {
    await env.ANNOUNCED.put("announced", JSON.stringify(currentIds));
    return;
  }

  const seen = new Set(stored);
  const fresh = data.events.filter((e) => !seen.has(e.id));

  for (const ev of fresh) {
    try {
      await postAnnouncement(ev, env);
      seen.add(ev.id);
    } catch (err) {
      console.error(`Couldn't announce event ${ev.id}:`, err); // retried on the next run
    }
  }

  // Keep only events that still exist, so the list never grows forever
  const next = currentIds.filter((id) => seen.has(id));
  if (fresh.length || next.length !== stored.length) {
    await env.ANNOUNCED.put("announced", JSON.stringify(next));
  }
}

async function postAnnouncement(ev, env) {
  const when = Math.floor(Date.parse(ev.start) / 1000);
  const where = ev.channelId ? `<#${ev.channelId}>` : ev.location;
  const role = env.ANNOUNCE_ROLE_ID;

  const lines = [];
  if (role) lines.push(`<@&${role}>`);
  lines.push(`⚓ **New voyage posted: ${ev.name}**`);
  // <t:…:F> and <t:…:R> show in each reader's own timezone, e.g. "in 3 hours"
  lines.push(`Sets sail <t:${when}:F> (<t:${when}:R>)`);
  if (where) lines.push(`Where: ${where}`);
  if (env.SITE_URL) lines.push(`Full schedule: <${env.SITE_URL}>`);
  lines.push(ev.url); // Discord turns this link into the event card with the "Interested" button

  await discord(`/channels/${env.ANNOUNCE_CHANNEL_ID}/messages`, env, {
    method: "POST",
    body: {
      content: lines.join("\n"),
      // Only ever ping the role set in ANNOUNCE_ROLE_ID, never @everyone from an event name
      allowed_mentions: { parse: [], roles: role ? [role] : [] },
      components: [remindButton(ev.id)], // the "Remind me" button
    },
  });
}

// ---------- iCalendar (.ics) ----------

function buildIcs(data, host) {
  const stamp = icsDate(new Date().toISOString());
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Discord Events Calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${esc(data.name)}`,
    "REFRESH-INTERVAL;VALUE=DURATION:PT1H",
    "X-PUBLISHED-TTL:PT1H",
  ];

  for (const ev of data.events) {
    const description = [ev.description, `Event on Discord: ${ev.url}`].filter(Boolean).join("\n\n");
    lines.push(
      "BEGIN:VEVENT",
      `UID:${ev.id}@${host}`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${icsDate(ev.start)}`,
      `DTEND:${icsDate(ev.end)}`,
      `SUMMARY:${esc(ev.name)}`,
      `DESCRIPTION:${esc(description)}`,
      ...(ev.location ? [`LOCATION:${esc(ev.location)}`] : []),
      `URL:${ev.url}`,
      "STATUS:CONFIRMED",
      "END:VEVENT"
    );
  }

  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}

function icsDate(iso) {
  // 2026-11-20T19:00:00.000Z -> 20261120T190000Z
  return new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function esc(text) {
  return String(text)
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

// iCalendar lines must be folded at 75 bytes; continuation lines start with a space
function fold(line) {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  const parts = [];
  let current = "";
  let bytes = 0;
  let limit = 75;
  for (const ch of line) {
    const size = enc.encode(ch).length;
    if (bytes + size > limit) {
      parts.push(current);
      current = "";
      bytes = 0;
      limit = 74; // leave room for the leading space
    }
    current += ch;
    bytes += size;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
