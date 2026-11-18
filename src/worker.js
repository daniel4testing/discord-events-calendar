// Discord Events Calendar: a Cloudflare Worker that reads a server's
// Scheduled Events from Discord and serves them as JSON (/api/events),
// as a subscribe-able calendar feed (/calendar.ics), plus the static page.

const DISCORD_API = "https://discord.com/api/v10";
const CACHE_SECONDS = 30; // ask Discord at most every 30 seconds per worker instance
const DEFAULT_LENGTH_MINUTES = 120; // used when an event has no end time

let memo = { at: 0, data: null };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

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

async function discord(path, env) {
  const res = await fetch(DISCORD_API + path, {
    headers: {
      Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
      "User-Agent": "DiscordBot (https://github.com/discord-events-calendar, 1.0)",
    },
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
        interested: typeof e.user_count === "number" ? e.user_count : null,
        recurring: Boolean(e.recurrence_rule),
        url: `https://discord.com/events/${guild}/${e.id}`,
        image: e.image ? `https://cdn.discordapp.com/guild-events/${e.id}/${e.image}.png?size=512` : null,
      };
    })
    .sort((a, b) => a.start.localeCompare(b.start));

  return { name: env.CALENDAR_NAME || "Voyages", updated: new Date().toISOString(), events: list };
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
