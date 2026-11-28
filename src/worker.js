// Discord Events Calendar: a Cloudflare Worker that reads a server's
// Scheduled Events from Discord and serves them as JSON (/api/events),
// as a subscribe-able calendar feed (/calendar.ics), plus the static page.
// It also answers the crew's /todo slash commands (see todo.js).

import { handleInteraction, registerTodoCommands } from "./todo.js";

const DISCORD_API = "https://discord.com/api/v10";
const CACHE_SECONDS = 60; // ask Discord at most once a minute per worker instance
const DEFAULT_LENGTH_MINUTES = 120; // used when an event has no end time

let memo = { at: 0, data: null };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Temporary server map for the revamp (delete afterwards)
    if (url.pathname === "/api/server-map") {
      if (!env.SERVER_MAP_KEY || url.searchParams.get("key") !== env.SERVER_MAP_KEY) {
        return new Response("Not found", { status: 404 });
      }
      try {
        return new Response(await serverMap(env), { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
      } catch (err) {
        return new Response("Couldn't build the map: " + err.message, { status: 500 });
      }
    }

    // Discord sends /todo commands here
    if (url.pathname === "/interactions" && request.method === "POST") {
      return handleInteraction(request, env);
    }

    if (url.pathname === "/api/events" || url.pathname === "/calendar.ics") {
      let data;
      try {
        data = await loadEvents(env);
      } catch (err) {
        console.error(err);
        return json(
          { error: "Events couldn't be loaded from Discord. Check the bot token, the server ID, and that the bot is in the server." },
          502
        );
      }

      if (url.pathname === "/api/events") return json(data);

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

  // Runs on the schedule in wrangler.toml ([triggers] crons):
  // announces new events and makes sure the /todo commands are registered
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(announceNewEvents(env));
    ctx.waitUntil(registerTodoCommands(env));
  },
};

async function loadEvents(env) {
  if (memo.data && Date.now() - memo.at < CACHE_SECONDS * 1000) return memo.data;
  try {
    const data = await fetchFromDiscord(env);
    memo = { at: Date.now(), data };
    return data;
  } catch (err) {
    if (memo.data) return memo.data; // Discord hiccup: serve the last good copy
    throw err;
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

  const list = events
    .filter((e) => e.status === 1 || e.status === 2) // 1 = scheduled, 2 = live now
    .map((e) => {
      const start = new Date(e.scheduled_start_time).toISOString();
      const end = e.scheduled_end_time
        ? new Date(e.scheduled_end_time).toISOString()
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
        hasEnd: Boolean(e.scheduled_end_time),
        live: e.status === 2,
        location,
        channelId: e.channel_id || null,
        interested: typeof e.user_count === "number" ? e.user_count : null,
        recurring: Boolean(e.recurrence_rule),
        url: `https://discord.com/events/${guild}/${e.id}`,
        image: e.image ? `https://cdn.discordapp.com/guild-events/${e.id}/${e.image}.png?size=512` : null,
      };
    })
    .sort((a, b) => a.start.localeCompare(b.start));

  return { name: env.CALENDAR_NAME || "Voyages", updated: new Date().toISOString(), events: list };
}

// ---------- Announcements ----------

// Posts a message in ANNOUNCE_CHANNEL_ID for every event the bot hasn't announced yet.
// The IDs already announced are kept in the ANNOUNCED KV namespace.
async function announceNewEvents(env) {
  if (!env.ANNOUNCE_CHANNEL_ID || !env.ANNOUNCED) return; // feature switched off

  const data = await fetchFromDiscord(env);
  memo = { at: Date.now(), data }; // the website gets the fresh list too

  const currentIds = data.events.map((e) => e.id);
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
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=60" },
  });
}

// ---- Temporary server map (delete after the revamp) ----
// Lists categories, channels, who can see/post where, and roles.

const MAP_TYPES = { 0: "text", 2: "voice", 4: "category", 5: "announcement", 13: "stage", 15: "forum", 16: "media" };
const MAP_VIEW = 1n << 10n;
const MAP_SEND = 1n << 11n;
const MAP_CONNECT = 1n << 20n;
const MAP_KEY_PERMS = [
  ["Administrator", 3n], ["Manage Server", 5n], ["Manage Channels", 4n], ["Manage Roles", 28n],
  ["Manage Messages", 13n], ["Kick", 1n], ["Ban", 2n], ["Timeout", 40n],
  ["Mention @everyone", 17n], ["Manage Events", 33n],
];

async function serverMap(env) {
  const gid = env.GUILD_ID;
  const get = async (path) => {
    const res = await fetch(`https://discord.com/api/v10${path}`, {
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` },
    });
    if (!res.ok) throw new Error(`${path} returned ${res.status}: ${await res.text()}`);
    return res.json();
  };

  const [guild, channels, roles] = await Promise.all([
    get(`/guilds/${gid}?with_counts=true`),
    get(`/guilds/${gid}/channels`),
    get(`/guilds/${gid}/roles`),
  ]);

  const roleName = Object.fromEntries(roles.map((r) => [r.id, r.name]));
  const out = [];

  // Server
  out.push(`SERVER: ${guild.name}`);
  out.push(`Members: ~${guild.approximate_member_count} (online now: ~${guild.approximate_presence_count})`);
  out.push(`Community mode: ${guild.features.includes("COMMUNITY") ? "ON" : "off"}`);
  out.push(`Rules channel set: ${guild.rules_channel_id ? "yes" : "no"}`);
  out.push(`Features: ${guild.features.join(", ") || "none"}`);
  out.push("");

  // Roles, top of the list first
  out.push("ROLES (top to bottom)");
  for (const r of [...roles].sort((a, b) => b.position - a.position)) {
    const perms = BigInt(r.permissions);
    const key = MAP_KEY_PERMS.filter(([, bit]) => perms & (1n << bit)).map(([n]) => n);
    const tags = [];
    if (r.managed) tags.push("bot/integration");
    if (r.hoist) tags.push("shown separately");
    if (r.mentionable) tags.push("mentionable");
    const color = r.color ? ` #${r.color.toString(16).padStart(6, "0")}` : "";
    out.push(`- ${r.name}${color}${tags.length ? ` [${tags.join(", ")}]` : ""}${key.length ? ` — ${key.join(", ")}` : ""}`);
  }
  out.push("");

  // Access rules on a channel or category
  const describe = (ch) => {
    const lines = [];
    let hidden = false;
    for (const o of ch.permission_overwrites || []) {
      const allow = BigInt(o.allow), deny = BigInt(o.deny);
      const who = o.type === 0 ? (o.id === gid ? "@everyone" : `@${roleName[o.id] || o.id}`) : `one member (${o.id})`;
      if (o.id === gid && deny & MAP_VIEW) hidden = true;
      const bits = [];
      if (allow & MAP_VIEW) bits.push("can see");
      if (deny & MAP_VIEW) bits.push("hidden");
      if (allow & MAP_SEND) bits.push("can post");
      if (deny & MAP_SEND) bits.push("can't post");
      if (allow & MAP_CONNECT) bits.push("can join voice");
      if (deny & MAP_CONNECT) bits.push("can't join voice");
      if (bits.length) lines.push(`${who}: ${bits.join(", ")}`);
    }
    return { hidden, lines };
  };
  const sameAccess = (a, b) => {
    const norm = (c) => JSON.stringify((c.permission_overwrites || []).map((o) => [o.id, o.allow, o.deny]).sort());
    return norm(a) === norm(b);
  };
  const isVoice = (c) => (c.type === 2 || c.type === 13 ? 1 : 0);
  const byPos = (a, b) => isVoice(a) - isVoice(b) || a.position - b.position;

  const printChannel = (ch, parent) => {
    const { hidden, lines } = describe(ch);
    const flags = [];
    if (hidden) flags.push("PRIVATE");
    if (ch.nsfw) flags.push("age-restricted");
    if (ch.rate_limit_per_user) flags.push(`slowmode ${ch.rate_limit_per_user}s`);
    const topic = ch.topic ? ` — "${ch.topic.replace(/\s+/g, " ").slice(0, 120)}"` : "";
    out.push(`   # ${ch.name} (${MAP_TYPES[ch.type] || `type ${ch.type}`})${flags.length ? ` [${flags.join(", ")}]` : ""}${topic}`);
    if (parent && sameAccess(ch, parent)) out.push("       access: same as category");
    else for (const l of lines) out.push(`       ${l}`);
  };

  out.push("CHANNELS");
  const categories = channels.filter((c) => c.type === 4).sort((a, b) => a.position - b.position);
  const loose = channels.filter((c) => c.type !== 4 && !c.parent_id).sort(byPos);
  if (loose.length) {
    out.push("(no category)");
    loose.forEach((ch) => printChannel(ch, null));
  }
  for (const cat of categories) {
    const { hidden, lines } = describe(cat);
    out.push("");
    out.push(`📁 ${cat.name}${hidden ? " [PRIVATE]" : ""}`);
    for (const l of lines) out.push(`   access: ${l}`);
    const kids = channels.filter((c) => c.parent_id === cat.id).sort(byPos);
    if (!kids.length) out.push("   (empty)");
    kids.forEach((ch) => printChannel(ch, cat));
  }
  out.push("");
  out.push(`Total: ${categories.length} categories, ${channels.length - categories.length} channels`);
  return out.join("\n");
}
