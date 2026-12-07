// Reminders: the bot posts in ANNOUNCE_CHANNEL_ID 10 minutes before a voyage starts.
// - Our crew's Discord events get a reminder automatically.
// - Other crews' voyages (from external.js) only get one when a manager sets it with /notify.
// Tags in an event's name pick which roles are pinged; no tag means no ping.
// - People who click "Remind me" on an announcement also get a DM at the same time.
// - Blockades where our flag or a coalition flag fights get an alert automatically
//   (the roles are pinged on the first alert of the day only).
// Everything is kept in the ANNOUNCED KV namespace, next to the announcement list.

import { loadExternalEvents } from "./external.js";

// Tag in the event name -> role(s) to ping. Upper/lower case doesn't matter.
// To add a tag: copy a line and change the tag and the role ID.
export const TAG_ROLES = {
  "[SMH]": ["1576078614192070766"],
  "[Pillage]": ["1576078748275441684"],
  "[Cadesim]": ["1576079352494424155"],
  "[KH]": ["1576078692692656230"],
  "[Social]": ["1576078831113207968"],
};

// Blockade alerts: our flag and our coalition's flags, as written in the blockade text
export const WATCH_FLAGS = [
  "Imperial Coalition",
  "Black Flag",
  "Crash Out",
  "Don't Open Till Doomsday",
  "No Bamboozles",
  "Poor Life Decisions",
];
const BLOCKADE_PING_ROLES = ["889599196036997150", "835229734152831006"];
const PING_DAY_TIMEZONE = "UTC"; // "once a day" is counted in this timezone (e.g. "Europe/Lisbon")
const BLOCKADE_SENT_KEY = "blockade:alerted";
const PING_DAY_KEY = "blockade:last-ping-day";

const LEAD_MINUTES = 10; // how long before the start the reminder is posted
const BLOCKADE_LEAD_MINUTES = 35; // blockades: jobbing opens 30 minutes before, so alert 5 minutes ahead of that
const JOBBING_MINUTES = 30; // jobbing opens this long before a blockade starts
const leadFor = (ev) => (ev?.blockade ? BLOCKADE_LEAD_MINUTES : LEAD_MINUTES);
const SENT_KEY = "remind:sent"; // crew reminders already posted
const DM_PREFIX = "dm:"; // "dm:<event id>:<user id>" = that person wants a DM for that voyage
const DM_PER_RUN = 20; // DMs sent per minute at most (Cloudflare limits requests per run); the rest go next minute
const DM_LATE_MINUTES = 5; // still send a DM up to 5 minutes after the start (e.g. after a hiccup)
const NOTIFY_KEY = "notify:list"; // reminders set with /notify
const EPHEMERAL = 64;
const MANAGER = (1n << 3n) | (1n << 5n); // Administrator or Manage Server
const API = "https://discord.com/api/v10";

// The /notify command (registered together with /todo in todo.js)
export const NOTIFY_COMMAND = {
  name: "notify",
  description: "Reminders for other crews' voyages",
  type: 1,
  default_member_permissions: String(1 << 5), // only shown to people who can Manage Server
  options: [
    { type: 1, name: "add", description: `Reminder before another crew's voyage (${LEAD_MINUTES} min) or a blockade (${BLOCKADE_LEAD_MINUTES} min)`,
      options: [
        { type: 3, name: "event", description: "The voyage (start typing to search)", required: true, autocomplete: true },
        { type: 8, name: "role", description: "A role to ping (tags like [SMH] in the name are pinged anyway)" },
      ] },
    { type: 1, name: "list", description: "Show the reminders that are set" },
    { type: 1, name: "remove", description: "Cancel a reminder",
      options: [{ type: 3, name: "event", description: "The reminder to cancel", required: true, autocomplete: true }] },
  ],
};

// ---------- Every minute (called from worker.js) ----------

export async function sendReminders(env, crew, external) {
  if (!env.ANNOUNCE_CHANNEL_ID || !env.ANNOUNCED) return; // feature switched off
  const now = Date.now();
  const lead = LEAD_MINUTES * 60000;
  const due = (start, minutes = LEAD_MINUTES) => now >= start - minutes * 60000 && now < start;

  // 1. Our crew's events: automatic
  const sent = (await env.ANNOUNCED.get(SENT_KEY, "json")) || [];
  const sentKeys = new Set(sent.map((s) => s.k));
  let sentChanged = false;
  for (const ev of crew.events) {
    const start = Date.parse(ev.start);
    // DMs for people who clicked "Remind me"
    if (now >= start - lead && now < start + DM_LATE_MINUTES * 60000) {
      try {
        await sendDMs(env, ev);
      } catch (err) {
        console.error(`Couldn't send the DMs for ${ev.id} (will retry next minute):`, err);
      }
    }
    // The start time is part of the key, so each date of a repeating event gets its own reminder
    const k = `${ev.id}|${ev.start}`;
    if (ev.live || !due(start) || sentKeys.has(k)) continue;
    try {
      await postReminder(env, ev, rolesFor(ev.name));
      sent.push({ k, start });
      sentKeys.add(k);
      sentChanged = true;
    } catch (err) {
      console.error(`Couldn't post the reminder for ${ev.id} (will retry next minute):`, err);
    }
  }
  const keep = sent.filter((s) => s.start > now - 86400000); // forget anything older than a day
  if (sentChanged || keep.length !== sent.length) await env.ANNOUNCED.put(SENT_KEY, JSON.stringify(keep));

  // 2. Blockades with our flags in them: automatic
  let alerted = new Set();
  try {
    alerted = await sendBlockadeAlerts(env, external, now, due);
  } catch (err) {
    console.error("Blockade alerts failed (will retry next minute):", err);
  }

  // 3. Other crews' voyages: only the ones set with /notify
  const list = await loadList(env);
  if (!list.length) return;
  const feedOk = external.sources.every((s) => s.ok);
  const next = [];
  let listChanged = false;
  for (const n of list) {
    // Follow the voyage if its crew moved it; drop the reminder if they cancelled it
    const current = findCurrent(n, external.events);
    if (current && alerted.has(current.id)) { listChanged = true; continue; } // the blockade alert covered it
    if (current) {
      if (current.start !== n.start || current.name !== n.name) listChanged = true;
      Object.assign(n, { id: current.id, start: current.start, name: current.name, url: current.url });
    } else if (feedOk) {
      listChanged = true;
      continue;
    }
    const start = Date.parse(n.start);
    if (now >= start) { listChanged = true; continue; } // already started (missed while offline)
    if (due(start, leadFor(current || n))) {
      try {
        const roles = [...new Set([...rolesFor(n.name), ...(n.role ? [n.role] : [])])];
        if (current?.blockade) await postBlockadeAlert(env, [{ ev: current, fight: parseFight(current.blockade) }], roles);
        else await postReminder(env, { ...n, external: true }, roles);
        listChanged = true;
        continue; // posted: remove it from the list
      } catch (err) {
        console.error(`Couldn't post the /notify reminder for ${n.name} (will retry next minute):`, err);
      }
    }
    next.push(n);
  }
  if (listChanged) await env.ANNOUNCED.put(NOTIFY_KEY, JSON.stringify(next));
}

export function rolesFor(name) {
  const lower = String(name).toLowerCase();
  return [...new Set(Object.entries(TAG_ROLES)
    .filter(([tag]) => lower.includes(tag.toLowerCase()))
    .flatMap(([, roles]) => roles))];
}

async function postReminder(env, ev, roles) {
  const when = Math.floor(Date.parse(ev.start) / 1000);
  const lines = [];
  if (roles.length) lines.push(roles.map((r) => `<@&${r}>`).join(" "));
  lines.push(ev.external
    ? `⏰ **Starting soon: ${ev.name}** (a ${ev.source} voyage)`
    : `⏰ **Starting soon: ${ev.name}**`);
  // <t:…:t> and <t:…:R> show in each reader's own timezone, e.g. "in 10 minutes"
  lines.push(`Sets sail at <t:${when}:t> (<t:${when}:R>)`);
  if (!ev.external) {
    const where = ev.channelId ? `<#${ev.channelId}>` : ev.location;
    if (where) lines.push(`Where: ${where}`);
  }
  lines.push(ev.url);
  await api(`/channels/${env.ANNOUNCE_CHANNEL_ID}/messages`, env, "POST", {
    content: lines.join("\n"),
    // Only ever ping the roles picked above, never @everyone from an event name
    allowed_mentions: { parse: [], roles },
  });
}

// ---------- Blockade alerts ----------

// Returns the IDs of blockades that have had their alert (so /notify doesn't post them again)
async function sendBlockadeAlerts(env, external, now, due) {
  const sent = (await env.ANNOUNCED.get(BLOCKADE_SENT_KEY, "json")) || [];
  const sentIds = new Set(sent.map((s) => s.k));

  const ours = external.events
    .filter((ev) => ev.blockade && due(Date.parse(ev.start), BLOCKADE_LEAD_MINUTES))
    .map((ev) => ({ ev, fight: parseFight(ev.blockade) }))
    .filter(({ fight }) => fight && (isWatched(fight.attacker) || isWatched(fight.defender)));
  const fresh = ours.filter(({ ev }) => !sentIds.has(ev.id));

  if (fresh.length) {
    // Several blockades starting together go out as one message; roles only on the day's first
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: PING_DAY_TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
    const ping = (await env.ANNOUNCED.get(PING_DAY_KEY)) !== today;
    await postBlockadeAlert(env, fresh, ping ? BLOCKADE_PING_ROLES : []);
    if (ping) await env.ANNOUNCED.put(PING_DAY_KEY, today);
    for (const { ev } of fresh) sent.push({ k: ev.id, start: Date.parse(ev.start) });
  }

  const keep = sent.filter((s) => s.start > now - 86400000);
  if (fresh.length || keep.length !== sent.length) await env.ANNOUNCED.put(BLOCKADE_SENT_KEY, JSON.stringify(keep));
  return new Set([...keep.map((s) => s.k), ...ours.map(({ ev }) => ev.id)]);
}

async function postBlockadeAlert(env, items, roles) {
  const lines = [];
  if (roles.length) lines.push(roles.map((r) => `<@&${r}>`).join(" "));
  lines.push(items.length === 1 ? "⚔️ **Blockade coming up**" : `⚔️ **${items.length} blockades coming up**`);
  for (const { ev, fight } of items) {
    const when = unix(ev.start);
    const jobbing = when - JOBBING_MINUTES * 60;
    const side = (name) => (isWatched(name) ? `**${md(name)}**` : md(name));
    lines.push("", `**[${md(ev.name)}](${ev.url})** · starts <t:${when}:t> (<t:${when}:R>)`);
    if (fight) lines.push(`${side(fight.attacker)} attacking ${side(fight.defender)}`);
    lines.push(`Jobbing opens <t:${jobbing}:t> (<t:${jobbing}:R>)`);
  }
  if (env.SITE_URL) lines.push("", `All blockades: <${env.SITE_URL.replace(/\/$/, "")}/#blockades>`);
  await api(`/channels/${env.ANNOUNCE_CHANNEL_ID}/messages`, env, "POST", {
    content: lines.join("\n").slice(0, 2000),
    allowed_mentions: { parse: [], roles },
  });
}

// "Blockade · (scheduled) · Black Flag attacking Ice Wyrm's Brood (Brigand King, power 2) · winning bid …"
export function parseFight(text) {
  const m = String(text).match(/·\s*([^·]+?)\s+attacking\s+([^·]+?)\s*(?:\([^)]*\))?\s*(?:·|$)/i);
  return m ? { attacker: m[1].trim(), defender: m[2].trim() } : null;
}

const norm = (s) => String(s).toLowerCase().replace(/[’‘`´]/g, "'").replace(/\s+/g, " ").trim();
const WATCHED = new Set(WATCH_FLAGS.map(norm));
const isWatched = (name) => WATCHED.has(norm(name));
const md = (s) => String(s).replace(/([*_~`|\\[\]])/g, "\\$1");

// ---------- "Remind me" button ----------

// The button added under each new-voyage announcement (worker.js)
export function remindButton(eventId) {
  return {
    type: 1,
    components: [{ type: 2, style: 2, label: "Remind me", emoji: { name: "🔔" }, custom_id: `remind:${eventId}` }],
  };
}

// Someone clicked "Remind me": turn their DM on, or off if it was already on
export async function handleRemindButton(i, env, loadEvents) {
  const user = (i.member?.user || i.user).id;
  const id = String(i.data.custom_id).slice("remind:".length);
  try {
    const ev = (await loadEvents()).events.find((e) => e.id === id);
    if (!ev) return message("That voyage isn't on the schedule any more.", true);
    const key = `${DM_PREFIX}${id}:${user}`;
    const when = unix(ev.start);

    if (await env.ANNOUNCED.get(key)) {
      await env.ANNOUNCED.delete(key);
      return message(`🔕 Okay, no DM for **${ev.name}**.`, true);
    }
    if (Date.parse(ev.start) - Date.now() <= LEAD_MINUTES * 60000) {
      return message(`**${ev.name}** sets sail <t:${when}:R>, so there's no time for a reminder. Hop aboard!`, true);
    }
    // Kept for 60 days at most, in case the voyage is deleted and the DM never goes out
    await env.ANNOUNCED.put(key, "1", { expirationTtl: 60 * 86400 });
    return message(`🔔 I'll DM you ${LEAD_MINUTES} minutes before **${ev.name}** (<t:${when}:f>).
` +
      `Changed your mind? Click **Remind me** again to cancel.`, true);
  } catch (err) {
    console.error("Remind me failed:", err);
    return message("Something went wrong saving your reminder. Try again in a moment.", true);
  }
}

async function sendDMs(env, ev) {
  const prefix = `${DM_PREFIX}${ev.id}:`;
  const { keys } = await env.ANNOUNCED.list({ prefix });
  if (!keys.length) return;
  const when = unix(ev.start);
  const where = ev.channelId ? `<#${ev.channelId}>` : ev.location;
  const content = [
    `⏰ **${ev.name}** sets sail at <t:${when}:t> (<t:${when}:R>)`,
    ...(where ? [`Where: ${where}`] : []),
    ev.url,
    "-# You asked for this with the Remind me button.",
  ].join("\n");

  for (const { name } of keys.slice(0, DM_PER_RUN)) {
    const user = name.slice(prefix.length);
    try {
      const dm = await api("/users/@me/channels", env, "POST", { recipient_id: user });
      await api(`/channels/${dm.id}/messages`, env, "POST", { content, allowed_mentions: { parse: [] } });
    } catch (err) {
      // 50007 = they don't accept DMs from the bot: nothing to retry. Anything else: try next minute
      if (!/"code":\s*50007/.test(err.message)) {
        console.error(`Couldn't DM ${user} about ${ev.id}:`, err.message);
        continue;
      }
    }
    await env.ANNOUNCED.delete(name);
  }
}

// ---------- /notify ----------

export async function handleNotify(i, env) {
  const isManager = (BigInt(i.member?.permissions || "0") & MANAGER) !== 0n;
  try {
    if (i.type === 4) {
      return { type: 8, data: { choices: isManager ? await suggest(i, env) : [] } };
    }
    if (!isManager) return message("Only server managers can set voyage reminders.", true);
    return await runNotify(i, env);
  } catch (err) {
    console.error("/notify failed:", err);
    if (i.type === 4) return { type: 8, data: { choices: [] } };
    return message("Something went wrong with the reminders. Try again in a moment.", true);
  }
}

async function runNotify(i, env) {
  const sub = i.data.options?.[0];
  const opts = Object.fromEntries((sub?.options || []).map((o) => [o.name, o.value]));
  const user = (i.member?.user || i.user).id;
  const list = await loadList(env);

  if (sub?.name === "list") {
    if (!list.length) return message("No reminders set. Add one with `/notify add`.", true);
    const lines = list
      .sort((a, b) => a.start.localeCompare(b.start))
      .map((n) => {
        const pings = [...new Set([...rolesFor(n.name), ...(n.role ? [n.role] : [])])];
        return `• <t:${unix(n.start)}:f> · **${n.name}** (${n.source})` +
          `${pings.length ? ` · pings ${pings.map((r) => `<@&${r}>`).join(" ")}` : " · no ping"} · set by <@${n.by}>`;
      });
    return message(`🔔 **Voyage reminders**\n${lines.join("\n")}`.slice(0, 2000), true);
  }

  if (sub?.name === "remove") {
    const n = list.find((x) => x.key === opts.event);
    if (!n) return message("I can't find that reminder. `/notify list` shows the ones that are set.", true);
    await saveList(env, list.filter((x) => x !== n));
    return message(`🔕 <@${user}> cancelled the reminder for **${n.name}**.`);
  }

  if (sub?.name === "add") {
    const external = await loadExternalEvents();
    const ev = external.events.find((e) => shortKey(e.id) === opts.event);
    if (!ev) return message("I can't find that voyage. Pick one from the list while typing.", true);
    if (Date.parse(ev.start) <= Date.now()) return message(`**${ev.name}** has already set sail.`, true);
    const role = opts.role && opts.role !== env.GUILD_ID ? opts.role : null; // never @everyone

    const entry = {
      key: shortKey(ev.id), uid: uidOf(ev.id), recurring: ev.recurring, id: ev.id,
      name: ev.name, start: ev.start, url: ev.url, source: ev.source, role, by: user,
    };
    const existing = list.find((x) => x.key === entry.key);
    if (existing) Object.assign(existing, { role, by: user });
    else list.push(entry);
    await saveList(env, list);

    const pings = [...new Set([...rolesFor(ev.name), ...(role ? [role] : [])])];
    const pingText = pings.length ? `, pinging ${pings.map((r) => `<@&${r}>`).join(" ")}` : ", without a ping";
    const lead = leadFor(ev);
    const soon = Date.parse(ev.start) - Date.now() <= lead * 60000 ? " It's due already, so it'll go out within a minute." : "";
    // Mentions show as names here but don't ping anyone yet
    return message(`🔔 <@${user}> set a reminder for **${ev.name}** (${ev.source}, <t:${unix(ev.start)}:f>). ` +
      `It'll post in <#${env.ANNOUNCE_CHANNEL_ID}> ${lead} minutes before${ev.blockade ? " (5 minutes before jobbing opens)" : ""}${pingText}.${soon}`);
  }
  return message("I don't know that command.", true);
}

// Suggestions while typing: upcoming voyages for "add", set reminders for "remove"
async function suggest(i, env) {
  const sub = i.data.options?.[0];
  const typed = String(sub?.options?.find((o) => o.focused)?.value || "").toLowerCase().trim();
  const matches = (name) => !typed || name.toLowerCase().includes(typed);

  if (sub?.name === "remove") {
    const list = await loadList(env);
    return list
      .filter((n) => matches(n.name))
      .slice(0, 25)
      .map((n) => ({ name: clip(`${utcLabel(n.start)} · ${n.name}`), value: n.key }));
  }

  const [external, list] = await Promise.all([loadExternalEvents(), loadList(env)]);
  const set = new Set(list.map((n) => n.key));
  const now = Date.now();
  return external.events
    .filter((e) => Date.parse(e.start) > now && matches(e.name))
    .slice(0, 25)
    .map((e) => {
      const key = shortKey(e.id);
      return { name: clip(`${set.has(key) ? "🔔 " : ""}${utcLabel(e.start)} · ${e.name} (${e.source})`), value: key };
    });
}

// ---------- Helpers ----------

// The external event ID is "ext:<uid>:<start>"; the uid stays the same if its crew moves the voyage
const uidOf = (id) => id.slice(4, id.lastIndexOf(":"));

function findCurrent(n, events) {
  const same = events.filter((e) => uidOf(e.id) === n.uid);
  if (n.recurring) return same.find((e) => e.id === n.id) || null; // a repeating voyage: that exact date
  return same[0] || null;
}

// Discord limits choice values to 100 characters, so each voyage gets a short code
function shortKey(id) {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

const unix = (iso) => Math.floor(Date.parse(iso) / 1000);
const clip = (s) => (s.length > 100 ? s.slice(0, 99) + "…" : s);
const utcLabel = (iso) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
    .format(new Date(iso)) + " UTC";

async function loadList(env) {
  return (await env.ANNOUNCED.get(NOTIFY_KEY, "json")) || [];
}
async function saveList(env, list) {
  await env.ANNOUNCED.put(NOTIFY_KEY, JSON.stringify(list));
}

function message(content, ephemeral = false) {
  return {
    type: 4,
    data: { content, allowed_mentions: { parse: [] }, ...(ephemeral ? { flags: EPHEMERAL } : {}) },
  };
}

async function api(path, env, method = "GET", body) {
  const res = await fetch(API + path, {
    method,
    headers: {
      Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
      "User-Agent": "DiscordBot (https://github.com/discord-events-calendar, 1.0)",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw new Error(`Discord ${method} ${path} answered ${res.status}: ${await res.text()}`);
  return res.json();
}
