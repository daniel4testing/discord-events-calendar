// Crew to-do board: the /todo slash commands, answered by this Worker.
// Discord sends every /todo command to https://<your site>/interactions.
// The board is saved as one entry ("todo:board") in the ANNOUNCED KV namespace,
// next to the announcement list, so no extra storage is needed.

const API = "https://discord.com/api/v10";
const BOARD_KEY = "todo:board";
const COMMANDS_KEY = "todo:commands-version";
const COMMANDS_VERSION = "1"; // bump this number whenever COMMANDS below change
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
    { type: 1, name: "unclaim", description: "Put a task back up for grabs", options: [pickTask("The task you're letting go")] },
    { type: 1, name: "done", description: "Mark a task as finished", options: [pickTask("The finished task")] },
    { type: 1, name: "remove", description: "Delete a task (whoever posted it, or a server manager)", options: [pickTask("The task to delete")] },
  ],
}];

// ---------- Entry points (called from worker.js) ----------

export async function handleInteraction(request, env) {
  const signature = request.headers.get("X-Signature-Ed25519");
  const timestamp = request.headers.get("X-Signature-Timestamp");
  const body = await request.text();
  // Discord requires us to reject anything not signed by Discord
  if (!signature || !timestamp || !(await verify(env.DISCORD_PUBLIC_KEY, signature, timestamp + body))) {
    return new Response("Bad request signature", { status: 401 });
  }

  const i = JSON.parse(body);
  if (i.type === 1) return reply({ type: 1 }); // Discord checking that the address works
  if (i.data?.name !== "todo") return reply(message("I don't know that command.", true));

  // Only allow /todo in the channel set in TODO_CHANNEL_ID (leave it empty to allow everywhere)
  if (env.TODO_CHANNEL_ID && i.channel_id !== env.TODO_CHANNEL_ID) {
    if (i.type === 4) return reply({ type: 8, data: { choices: [] } });
    return reply(message(`The to-do board lives in <#${env.TODO_CHANNEL_ID}>. Use \`/todo\` there.`, true));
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
    console.log("Registered the /todo commands");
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
      if (task.status === "doing") return message(`<@${task.owner}> is already on ${label(task)}. Ask them if they'd like a hand!`, true);
      task.status = "doing";
      task.owner = user;
      await save(env, board);
      return message(`⚓ <@${user}> is on ${label(task)}`);

    case "unclaim":
      if (task.status !== "doing") return message(`Nobody is working on ${label(task)}.`, true);
      if (task.owner !== user && !isManager) return message(`Only <@${task.owner}> or a server manager can put ${label(task)} back.`, true);
      task.status = "open";
      delete task.owner;
      await save(env, board);
      return message(`🧭 ${label(task)} is up for grabs again.`);

    case "done":
      if (task.status === "done") return message(`${label(task)} is already done.`, true);
      task.status = "done";
      task.doneBy = user;
      task.doneAt = Date.now();
      await save(env, board);
      return message(`✅ <@${user}> finished ${label(task)}`);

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
  const allowed = { claim: ["open"], unclaim: ["doing"], done: ["open", "doing"], remove: ["open", "doing", "done"] }[sub?.name] || [];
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
    doing.length ? doing.map((t) => `${line(t)} · <@${t.owner}>`).join("\n") : "_Nobody is working on anything right now._",
  ];
  if (done.length) parts.push("", "**✅ Recently done**", done.map((t) => `~~${line(t)}~~ · <@${t.doneBy}>`).join("\n"));

  let description = parts.join("\n");
  if (description.length > 4000) description = description.slice(0, 3990) + "\n…";
  return {
    title: "Crew to-do board",
    description,
    color: 0xb8860b,
    footer: { text: "/todo claim to take a task · /todo done when it's finished" },
  };
}

// ---------- Helpers ----------

const label = (t) => `**#${t.id}** ${t.text}`;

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

// Public messages by default; mentions are shown as names but never ping anyone
function message(content, ephemeral = false, embed = null) {
  return {
    type: 4,
    data: {
      ...(content ? { content } : {}),
      ...(embed ? { embeds: [embed] } : {}),
      allowed_mentions: { parse: [] },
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
