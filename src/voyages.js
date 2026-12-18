// /voyages: shows the next few voyages right in Discord. Only the person who
// asked sees the answer, and Discord shows every time in their own timezone.

import { loadExternalEvents } from "./external.js";
import { loadBlockades, OFFICIAL_PAGE } from "./blockades.js";
import { fightLine } from "./reminders.js";

const SHOW = 5; // how many voyages to list
const EPHEMERAL = 64;

export const VOYAGES_COMMAND = {
  name: "voyages",
  description: "See the next voyages (only you see the answer)",
  type: 1,
  options: [{
    type: 3, name: "show", description: "What to list (our crew's voyages if you leave it out)",
    choices: [
      { name: "Our crew", value: "ours" },
      { name: "Our crew + other crews", value: "all" },
      { name: "Blockades", value: "blockades" },
    ],
  }],
};

// loadEvents is the site's own loader (passed in from worker.js), so it shares its cache
export async function handleVoyages(i, env, loadEvents) {
  const show = i.data.options?.find((o) => o.name === "show")?.value || "ours";
  try {
    const now = Date.now();
    const upcoming = (list) => list.filter((ev) => Date.parse(ev.end) > now);
    let events;

    if (show === "blockades") {
      // From the game's own blockade page (event blockades are already left out)
      const list = ((await loadBlockades(env))?.blockades || []).filter((b) => b.phase !== "done");
      const site = env.SITE_URL ? `${env.SITE_URL.replace(/\/$/, "")}/#blockades` : null;
      if (!list.length) return reply("No blockades on the horizon right now." + (site ? `\nFull schedule: <${site}>` : ""));
      return {
        type: 4,
        data: {
          embeds: [{
            title: "⚔️ Next blockades",
            url: site || OFFICIAL_PAGE,
            description: list.slice(0, SHOW).map(blockadeEntry).join("\n\n").slice(0, 4000),
            color: 0x9a3b2c,
            footer: { text: "Times are shown in your own timezone" },
          }],
          allowed_mentions: { parse: [] },
          flags: EPHEMERAL,
        },
      };
    }

    if (show === "ours") {
      events = upcoming((await loadEvents()).events);
    } else {
      const [ours, external] = await Promise.all([
        show === "all" ? loadEvents() : null,
        loadExternalEvents(),
      ]);
      // Skip other crews' copies of a voyage we posted too (same name, same start minute)
      const same = (ev) => `${ev.name.trim().toLowerCase()}|${ev.start.slice(0, 16)}`;
      const taken = new Set(ours.events.map(same));
      events = upcoming([
        ...ours.events,
        ...external.events.filter((ev) => !taken.has(same(ev))),
      ]).sort((a, b) => a.start.localeCompare(b.start));
    }

    const title = { ours: "⚓ Next crew voyages", all: "⚓ Next voyages, all crews", blockades: "⚔️ Next blockades" }[show];
    const site = env.SITE_URL ? `${env.SITE_URL.replace(/\/$/, "")}/${show === "blockades" ? "#blockades" : ""}` : null;

    if (!events.length) {
      const none = show === "blockades"
        ? "No blockades on the horizon right now."
        : "No voyages posted yet. Post one from the server menu with **Create Event**.";
      return reply(none + (site ? `\nFull schedule: <${site}>` : ""));
    }

    const lines = events.slice(0, SHOW).map((ev) => entry(ev, now));
    const more = events.length > SHOW ? `\n_…and ${events.length - SHOW} more on the site._` : "";
    return {
      type: 4,
      data: {
        embeds: [{
          title,
          ...(site ? { url: site } : {}),
          description: (lines.join("\n\n") + more).slice(0, 4000),
          color: show === "blockades" ? 0x9a3b2c : 0x1f6870,
          footer: { text: "Times are shown in your own timezone" },
        }],
        allowed_mentions: { parse: [] },
        flags: EPHEMERAL,
      },
    };
  } catch (err) {
    console.error("/voyages failed:", err);
    return reply("The voyage list couldn't be loaded just now. Try again in a minute.");
  }
}

function entry(ev, now) {
  const t = Math.floor(Date.parse(ev.start) / 1000);
  const live = Date.parse(ev.start) <= now;
  const lines = [];

  let head = `**[${md(ev.name)}](${ev.url})**`;
  if (ev.external) head += ` · ${md(ev.source)}`;
  else if (ev.location) head += ` · ${ev.channelId ? `<#${ev.channelId}>` : md(ev.location)}`;
  lines.push(head);

  lines.push(live
    ? `🟢 Under way now, started <t:${t}:R>`
    : ev.allDay ? `<t:${t}:D> · all day` : `<t:${t}:F> · <t:${t}:R>`);
  if (!ev.external && ev.interested) lines.push(`${ev.interested} signed on`);
  return lines.join("\n");
}

// One blockade: island, who fights, and when (or the score while a round is being played)
function blockadeEntry(b) {
  const lines = [`**${md(b.island)}**`, fightLine(b)];
  const t = b.at ? Math.floor(b.at / 1000) : null;
  if (b.phase === "round") {
    lines.push(`🟢 Round ${b.round} under way: ` + b.teams.map((t) => `${md(t.name)} ${t.points.toLocaleString("en-US")} pts (${t.roundsWon} won)`).join(" · "));
  } else if (b.phase === "break") {
    lines.push(`⏸️ Between rounds` + (t ? `, next round <t:${t}:R>` : "") + ": " + b.teams.map((t) => `${md(t.name)} ${t.roundsWon}`).join(" · ") + " rounds won");
  } else if (t) {
    lines.push(`<t:${t}:F> · <t:${t}:R>`);
  }
  return lines.join("\n");
}

// Stops names with * _ ~ ` | [ ] from breaking Discord's formatting
const md = (s) => String(s).replace(/([*_~`|\\[\]])/g, "\\$1");

function reply(content) {
  return { type: 4, data: { content, allowed_mentions: { parse: [] }, flags: EPHEMERAL } };
}
