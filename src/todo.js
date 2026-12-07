// Crew to-do board: the /todo slash commands, answered by this Worker.
// Discord sends every /todo command to https://<your site>/interactions.
// The board is saved as one entry ("todo:board") in the ANNOUNCED KV namespace,
// next to the announcement list, so no extra storage is needed.
// It also passes /notify (reminders.js) and /voyages (voyages.js) on, and
// registers all three commands together.

import { NOTIFY_COMMAND, handleNotify } from "./reminders.js";
import { VOYAGES_COMMAND, handleVoyages } from "./voyages.js";
import { handleRemindButton } from "./reminders.js";

const API = "https://discord.com/api/v10";
const BOARD_KEY = "todo:board";
const COMMANDS_KEY = "todo:commands-version";
const COMMANDS_VERSION = "7"; // bump this number whenever COMMANDS below change
const KEEP_DONE = 15; // finished tasks kept on the board (older ones are cleared)
const SHOW_DONE = 5; // finished tasks shown by /todo list
const EPHEMERAL = 64; // message only the person who ran the command can see
const MANAGER = (1n << 3n) | (1n << 5n); // Administrator or Manage Server

const pickTask = (description) => ({
  type: 3, name: "task", description, required: true, autocomplete: true,
});

const COMMANDS = [{
  name: "todo",
  description: "The crew's to-do board",
  type: 1,
  options: [
    { type: 1, name: "add", description: "Post a new task to the board",
      options: [{ type: 3, name: "task", description: "What needs doing", required: true, max_length: 200 }] },
    { type: 1, name: "list", description: "Show the board" },
    { type: 1, name: "claim", description: "Say you're working on a task", options: [pickTask("The task you're taking")] },
    { type: 1, name: "assign", description: "Give a task to someone (a server member, or a name for anyone else)",
      options: [
        pickTask("The task to give"),
        { type: 6, name: "member", description: "A member of this server" },
        { type: 3, name: "name", description: "Or a name, for someone who isn't on the server", max_length: 50 },
      ] },
    { type: 1, name: "unclaim", description: "Put a task back up for grabs", options: [pickTask("The task you're letting go")] },
    { type: 1, name: "done", description: "Mark a task as finished", options: [pickTask("The finished task")] },
    { type: 1, name: "remove", description: "Delete a task (whoever posted it, or a server manager)", options: [pickTask("The task to delete")] },
  ],
}, NOTIFY_COMMAND, VOYAGES_COMMAND];

// ---------- Entry points (called from worker.js) ----------

export async function handleInteraction(request, env, loadEvents) {
  const signature = request.headers.get("X-Signature-Ed25519");
  const timestamp = request.headers.get("X-Signature-Timestamp");
  const body = await request.text();
  // Discord requires us to reject anything not signed by Discord
  if (!signature || !timestamp || !(await verify(env.DISCORD_PUBLIC_KEY, signature, timestamp + body))) {
    return new Response("Bad request signature", { status: 401 });
  }

  const i = JSON.parse(body);
  if (i.type === 1) return reply({ type: 1 }); // Discord checking that the address works
  // "Remind me" button under an announcement
  if (i.type === 3 && String(i.data?.custom_id || "").startsWith("remind:")) {
    return reply(await handleRemindButton(i, env, loadEvents));
  }
  if (i.data?.name === "notify") return reply(await handleNotify(i, env));
  if (i.data?.name === "voyages") return reply(await handleVoyages(i, env, loadEvents));
  if (i.data?.name !== "todo") return reply(message("I don't know that command.", true));

  // Only allow /todo in the channels set in TODO_CHANNEL_ID, separated by commas
  // (e.g. "111,222"). Leave it empty to allow it everywhere. All channels share one board.
  const todoChannels = String(env.TODO_CHANNEL_ID || "").split(",").map((c) => c.trim()).filter(Boolean);
  if (todoChannels.length && !todoChannels.includes(i.channel_id)) {
    if (i.type === 4) return reply({ type: 8, data: { choices: [] } });
    return reply(message(`The to-do board lives in ${todoChannels.map((c) => `<#${c}>`).join(" and ")}. Use \`/todo\` there.`, true));
  }

  try {
    if (i.type === 4) return reply({ type: 8, data: { choices: await suggest(i, env) } });
    if (i.type === 2) return reply(await runCommand(i, env));
  } catch (err) {
    console.error("To-do command failed:", err);
    if (i.type === 4) return reply({ type: 8, data: { choices: [] } });
    return reply(message("Something went wrong with the board. Try again in a moment.", true));
  }
  return reply(message("I don't know that command.", true));
}

// Runs from the every-minute schedule: tells Discord about /todo once (and again after changes)
export async function registerTodoCommands(env) {
  if (!env.ANNOUNCED || !env.DISCORD_PUBLIC_KEY) return;
  try {
    if ((await env.ANNOUNCED.get(COMMANDS_KEY)) === COMMANDS_VERSION) return;
    const app = await api("/applications/@me", env);
    await api(`/applications/${app.id}/guilds/${env.GUILD_ID}/commands`, env, "PUT", COMMANDS);
    await env.ANNOUNCED.put(COMMANDS_KEY, COMMANDS_VERSION);
    console.log("Registered the /todo, /notify and /voyages commands");
  } catch (err) {
    console.error("Couldn't register the /todo commands (will retry next minute):", err);
  }
}

// ---------- Commands ----------

async function runCommand(i, env) {
  const sub = i.data.options?.[0];
  const opts = Object.fromEntries((sub?.options || []).map((o) => [o.name, o.value]));
  const user = (i.member?.user || i.user).id;
  const isManager = (BigInt(i.member?.permissions || "0") & MANAGER) !== 0n;
  const board = await load(env);

  if (sub?.name === "list") return message(null, false, boardEmbed(board));

  if (sub?.name === "add") {
    const text = String(opts.task || "").replace(/\s+/g, " ").trim().slice(0, 200);
    if (!text) return message("The task needs a few words.", true);
    const task = { id: board.next++, text, by: user, at: Date.now(), status: "open" };
    board.items.push(task);
    await save(env, board);
    return message(`📜 <@${user}> posted ${label(task)}\nTake it with \`/todo claim\`.`);
  }

  const task = findTask(board, opts.task);
  if (!task) return message("I can't find that task. `/todo list` shows the numbers.", true);

  switch (sub?.name) {
    case "claim":
      if (task.status === "done") return message(`${label(task)} is already done.`, true);
      if (task.status === "doing" && task.owner === user) return message(`${label(task)} is already yours.`, true);
      if (task.status === "doing") return message(`${who(task)} is already on ${label(task)}. Ask them if they'd like a hand!`, true);
      setOwner(task, { id: user });
      await save(env, board);
      return message(`⚓ <@${user}> is on ${label(task)}`);

    case "assign": {
      const memberId = opts.member;
      const name = String(opts.name || "").replace(/\s+/g, " ").trim().slice(0, 50);
      if (!memberId && !name) return message("Pick a `member`, or type a `name` for someone who isn't on the server.", true);
      if (memberId && name) return message("Use either `member` or `name`, not both.", true);
      if (memberId && i.data.resolved?.users?.[memberId]?.bot) return message("Bots can't take tasks.", true);
      if (task.status === "done") return message(`${label(task)} is already done.`, true);

      const next = memberId ? { id: memberId } : { name };
      if (sameOwner(task, next)) return message(`${label(task)} is already with ${who(task)}.`, true);
      // Taking a task away from someone who's on it: only them, whoever assigned it, or a manager
      if (task.status === "doing" && task.owner !== user && task.assignedBy !== user && !isManager) {
        return message(`${who(task)} is already on ${label(task)}. Only they, whoever assigned it, or a server manager can hand it to someone else.`, true);
      }
      setOwner(task, next, user);
      await save(env, board);
      // Ping the member so they get a notification, even if they're not in this channel
      return message(`📌 <@${user}> assigned ${label(task)} to ${who(task)}`, false, null, memberId ? [memberId] : []);
    }

    case "unclaim":
      if (task.status !== "doing") return message(`Nobody is working on ${label(task)}.`, true);
      if (task.owner !== user && task.assignedBy !== user && !isManager) {
        return message(`Only ${who(task)}, whoever assigned it, or a server manager can put ${label(task)} back.`, true);
      }
      task.status = "open";
      clearOwner(task);
      await save(env, board);
      return message(`🧭 ${label(task)} is up for grabs again.`);

    case "done": {
      if (task.status === "done") return message(`${label(task)} is already done.`, true);
      const forSomeoneElse = task.status === "doing" && task.owner !== user;
      task.status = "done";
      task.doneBy = user;
      task.doneAt = Date.now();
      await save(env, board);
      return message(forSomeoneElse
        ? `✅ <@${user}> marked ${label(task)} done, finished by ${who(task)}`
        : `✅ <@${user}> finished ${label(task)}`);
    }

    case "remove":
      if (task.by !== user && !isManager) return message(`Only <@${task.by}>, who posted it, or a server manager can remove ${label(task)}.`, true);
      board.items = board.items.filter((t) => t.id !== task.id);
      await save(env, board);
      return message(`🗑️ <@${user}> removed ${label(task)}`);
  }
  return message("I don't know that command.", true);
}

// Suggestions shown while typing the task: only the ones that make sense for each command
async function suggest(i, env) {
  const sub = i.data.options?.[0];
  const typed = String(sub?.options?.find((o) => o.focused)?.value || "").toLowerCase().replace(/^#/, "").trim();
  const allowed = {
    claim: ["open"], assign: ["open", "doing"], unclaim: ["doing"],
    done: ["open", "doing"], remove: ["open", "doing", "done"],
  }[sub?.name] || [];
  const board = await load(env);
  return board.items
    .filter((t) => allowed.includes(t.status))
    .filter((t) => !typed || String(t.id).startsWith(typed) || t.text.toLowerCase().includes(typed))
    .slice(0, 25)
    .map((t) => ({ name: `#${t.id} ${t.text}`.slice(0, 100), value: String(t.id) }));
}

function boardEmbed(board) {
  const line = (t) => `\`#${t.id}\` ${t.text}`;
  const open = board.items.filter((t) => t.status === "open");
  const doing = board.items.filter((t) => t.status === "doing");
  const done = board.items.filter((t) => t.status === "done").sort((a, b) => b.doneAt - a.doneAt).slice(0, SHOW_DONE);

  const parts = [
    "**🧭 Up for grabs**",
    open.length ? open.map(line).join("\n") : "_Nothing waiting. Post one with `/todo add`._",
    "",
    "**⚓ Underway**",
    doing.length ? doing.map((t) => `${line(t)} · ${who(t)}`).join("\n") : "_Nobody is working on anything right now._",
  ];
  if (done.length) {
    parts.push("", "**✅ Recently done**",
      done.map((t) => `~~${line(t)}~~ · ${t.owner || t.ownerName ? who(t) : `<@${t.doneBy}>`}`).join("\n"));
  }

  let description = parts.join("\n");
  if (description.length > 4000) description = description.slice(0, 3990) + "\n…";
  return {
    title: "Crew to-do board",
    description,
    color: 0xb8860b,
    footer: { text: "/todo claim or /todo assign to take a task · /todo done when it's finished" },
  };
}

// ---------- Helpers ----------

const label = (t) => `**#${t.id}** ${t.text}`;

// Who has a task: a server member (shown as a mention) or a typed name
const who = (t) => (t.owner ? `<@${t.owner}>` : `**${t.ownerName}**`);
const sameOwner = (t, o) => t.status === "doing" && (o.id ? t.owner === o.id : t.ownerName === o.name);

function setOwner(task, { id, name }, assignedBy) {
  clearOwner(task);
  task.status = "doing";
  if (id) task.owner = id;
  else task.ownerName = name;
  if (assignedBy) task.assignedBy = assignedBy;
}

function clearOwner(task) {
  delete task.owner;
  delete task.ownerName;
  delete task.assignedBy;
}

function findTask(board, value) {
  const id = parseInt(String(value || "").replace(/^#/, ""), 10);
  return board.items.find((t) => t.id === id);
}

async function load(env) {
  return (await env.ANNOUNCED.get(BOARD_KEY, "json")) || { next: 1, items: [] };
}

async function save(env, board) {
  const done = board.items.filter((t) => t.status === "done").sort((a, b) => b.doneAt - a.doneAt);
  const old = new Set(done.slice(KEEP_DONE).map((t) => t.id));
  board.items = board.items.filter((t) => !old.has(t.id));
  await env.ANNOUNCED.put(BOARD_KEY, JSON.stringify(board));
}

// Public messages by default. Mentions show as names but don't ping anyone,
// except the users listed in `ping` (used by /todo assign to notify the assignee).
function message(content, ephemeral = false, embed = null, ping = []) {
  return {
    type: 4,
    data: {
      ...(content ? { content } : {}),
      ...(embed ? { embeds: [embed] } : {}),
      allowed_mentions: { parse: [], users: ping },
      ...(ephemeral ? { flags: EPHEMERAL } : {}),
    },
  };
}

function reply(payload) {
  return new Response(JSON.stringify(payload), { headers: { "Content-Type": "application/json" } });
}

async function verify(publicKey, signature, data) {
  try {
    const key = await crypto.subtle.importKey("raw", hex(publicKey), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", key, hex(signature), new TextEncoder().encode(data));
  } catch {
    return false;
  }
}

function hex(s) {
  return new Uint8Array(s.match(/../g).map((b) => parseInt(b, 16)));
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
