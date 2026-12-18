# Voyages: crew calendar and Discord bot

The crew's sailing schedule website (**voyages.ostras.net**) and the Discord bot behind it, in one Cloudflare Worker.

It reads the Discord server's **Events** and shows them on a Puzzle Pirates–themed page, gives people a calendar link to subscribe to, and runs a bot that announces voyages, posts reminders, alerts the coalition about blockades and answers a few slash commands.

There is no server to keep online. Cloudflare runs the Worker when someone opens the site, when Discord sends a command, and once every minute on a schedule.

---

## What it does

### The website

- **Voyages tab.** Upcoming crew voyages from Discord, plus other crews' voyages from the Voyager calendar (voyages.alagesia.dev), marked with a "Voyager" tag. Each visitor can switch to **Our crew only**.
- **Blockades tab.** Blockades from the game's own blockade page for Emerald (`yoweb/blockade/json.wm`), showing attacker ⚔ defender (Brigand Kings with their power), when it starts and when jobbing opens, bid, pay and ship budget. While a blockade is live it shows the round, each flag's **points** and rounds won, refreshed every minute; between rounds, when the next round starts. Finished blockades stay for 12 hours with the winner. **Event blockades are left out.** Blockades from the Voyager feed are ignored. The link `voyages.ostras.net/#blockades` opens straight on this tab.
- **List or Calendar view.** A switch at the right of the tabs. The calendar shows a month at a time, with dots instead of names on phones. Tapping a day lists its events.
- **Past months.** On the Voyages tab, the calendar goes back 6 months. Past voyages show as "Sailed", and each month has a summary line (voyages sailed, who posted the most).
- **Timezone picker.** Times are shown in the visitor's timezone, and they can pick another one.
- **Calendar subscription.** Buttons to add the crew calendar to Google, Apple or Outlook. Only crew voyages go into it, never other crews' events or blockades.

### The bot, automatically (every minute)

- **Announces new voyages** in the announcement channel and pings the announcement role. Each announcement has a 🔔 **Remind me** button.
- **Reminds 10 minutes before each crew voyage** in the announcement channel. Tags in the event name pick which roles are pinged (see [Event tags](#event-tags-and-the-roles-they-ping)). No tag means no ping.
- **DMs** everyone who clicked **Remind me**, 10 minutes before the start.
- **Blockade alerts.** When our flag or a coalition flag (by flag ID, so renames don't matter) is the attacker or defender in a blockade on the game's blockade page, it posts an alert **35 minutes before** the start (jobbing opens 30 minutes before). Event blockades and Brigand Kings never trigger one. Blockades starting at the same time are grouped into one message. The roles are pinged only on the **first alert of the day**, to avoid spam.
- **Keeps voyage history.** It notes each crew voyage when it finishes and keeps 6 months of them for the calendar.
- **Registers the slash commands** with Discord whenever they change.

### Slash commands

| Command | Who | What it does |
|---|---|---|
| `/voyages` | Everyone | Lists the next 5 voyages. Only the person who asked sees the answer. The `show` option switches between our crew, all crews, or blockades. |
| `/todo add`, `list`, `claim`, `assign`, `unclaim`, `done`, `remove` | Everyone (some actions: managers) | The crew's to-do board. Only works in the to-do channel. |
| `/notify add`, `list`, `remove` | Managers only | Sets a reminder for another crew's voyage (10 minutes before). Coalition blockades are alerted automatically. |

"Managers" means members with the **Administrator** or **Manage Server** permission.

---

## Files

```
public/index.html   the website (one page: list, calendar, tabs, styles)
src/worker.js       the main entry: website data, calendar feed, announcements, the every-minute schedule
src/external.js     reads the Voyager calendar feed (other crews' voyages; its blockades are ignored)
src/blockades.js    reads the game's blockade page on a schedule, keeps the list and live score
src/reminders.js    10-minute reminders, Remind me DMs, blockade alerts, /notify
src/todo.js         the /todo board, and where all slash commands arrive and get registered
src/voyages.js      the /voyages command
src/history.js      saves finished voyages and serves past months
wrangler.toml       Worker settings: name, schedule, storage, settings
package.json        project info for Cloudflare's build
```

### Web addresses the Worker answers

| Address | What it is |
|---|---|
| `/` | The website |
| `/api/events` | Upcoming voyages as data (used by the page) |
| `/api/history?month=2026-11` | Finished crew voyages for one month (used by the calendar) |
| `/calendar.ics` | The subscribe-able crew calendar |
| `/interactions` | Where Discord sends slash commands and button clicks |

---

## Settings

### Variables and secrets

These are set in the Cloudflare dashboard (Worker › **Settings** › **Variables and Secrets**) or under `[vars]` in `wrangler.toml`. Secrets are only ever set in the dashboard, never in a file on GitHub.

| Name | Type | What it is |
|---|---|---|
| `DISCORD_BOT_TOKEN` | **Secret** | The bot's token (Discord Developer Portal › your app › Bot). |
| `DISCORD_PUBLIC_KEY` | Variable | The app's public key (Developer Portal › General Information). Used to check that commands really come from Discord. |
| `GUILD_ID` | Variable | The Discord server's ID. |
| `CALENDAR_NAME` | Variable | The site title and calendar name, e.g. `Voyages`. |
| `ANNOUNCE_CHANNEL_ID` | Variable | Channel for announcements, reminders and blockade alerts. Leave it empty to switch all of those off. |
| `ANNOUNCE_ROLE_ID` | Variable | Role pinged when a new voyage is announced. |
| `TODO_CHANNEL_ID` | Variable | The only channel where `/todo` works. Leave it empty to allow it everywhere. |
| `SITE_URL` | Variable | `https://voyages.ostras.net`, used for links in Discord messages. |

### Storage (KV)

The Worker uses one KV namespace, **voyages-announced**, bound as `ANNOUNCED`. Everything the bot remembers lives there:

| Key | What it holds |
|---|---|
| `announced` | Events already announced, so nothing is announced twice |
| `todo:board` | The to-do board |
| `todo:commands-version` | Which version of the slash commands Discord has |
| `remind:sent` | Crew reminders already posted |
| `dm:<event>:<user>` | One per Remind me click; deleted once the DM is sent |
| `notify:list` | Reminders set with `/notify` |
| `blockades:official` | The blockades last read from the game's page (only saved when something changed) |
| `blockade:alerted` | Blockade alerts already posted |
| `blockade:last-ping-day` | The day roles were last pinged for blockades |
| `history:active` | Voyages seen on the last check (to notice when one finishes) |
| `history:2026-11` | Finished voyages of that month; deletes itself after 6 months |

You can look at these in Cloudflare (Storage & Databases › KV › voyages-announced). Deleting `todo:commands-version` makes the bot register the slash commands again on the next minute.

### The schedule

`wrangler.toml` has a cron trigger that runs the Worker **every minute**. Announcements, reminders, DMs, blockade alerts and history all depend on it.

---

## Changing things

All of these are edits to one line on GitHub, followed by **Commit changes**. Cloudflare redeploys automatically.

### Event tags and the roles they ping

At the top of `src/reminders.js`, in `TAG_ROLES`:

```js
"[SMH]": ["1576078614192070766"],
"[Pillage]": ["1576078748275441684"],
"[Cadesim]": ["1576079352494424155"],
"[KH]": ["1576078692692656230"],
"[Social]": ["1576078831113207968"],
```

To add a tag, copy a line and change the tag and the role ID. A tag can ping several roles: `["111", "222"]`. Upper or lower case doesn't matter, and the tag can be anywhere in the event name.

### Coalition flags for blockade alerts

- In `src/blockades.js`, `WATCH_FLAG_IDS` lists our flag and the coalition's by **flag ID**: the number after `flagid=` in the flag's Yoweb link. To add one, copy a line.
- In `src/reminders.js`, `BLOCKADE_PING_ROLES` holds the roles pinged on the day's first alert.
- `PING_DAY_TIMEZONE` sets where "a day" starts and ends (`"UTC"`, or e.g. `"Europe/Lisbon"`).

### Reminder timing

In `src/reminders.js`, `LEAD_MINUTES` (default 10) is for crew voyages, other crews' voyages and DMs. `BLOCKADE_LEAD_MINUTES` (default 35) is for blockades.

### Other crews' calendars

In `src/external.js`, `EXTERNAL_FEEDS` lists the calendar feeds to show. To add another crew, copy the Voyager block and change the name, the feed address (`.ics`) and the site link.

### How long history is kept

Change `KEEP_MONTHS` in `src/history.js` **and** `HISTORY_MONTHS` in `public/index.html` to the same number.

### Slash command text or options

If you change anything in a command's definition (names, descriptions, options), raise `COMMANDS_VERSION` in `src/todo.js` by one, e.g. `"5"` → `"6"`. That tells the bot to send the new version to Discord.

---

## Discord setup

These are already done for this server, and are here in case something has to be set up again.

1. **The app** (discord.com/developers/applications):
   - Bot token → `DISCORD_BOT_TOKEN`. Public key → `DISCORD_PUBLIC_KEY`.
   - **Interactions Endpoint URL**: `https://voyages.ostras.net/interactions`. Discord tests the address when you save, so the Worker must already be deployed.
2. **Inviting the bot**: use the `bot` and `applications.commands` scopes, with these permissions: View Channels, Send Messages, Embed Links, and "Mention @everyone, @here, and All Roles". Or skip the last one and instead turn on **Allow anyone to @mention this role** on every role the bot pings.
3. **Channel access**: the bot must be able to see and post in the announcement channel.

---

## When something isn't working

- **Look at the logs first:** Cloudflare › your Worker › **Observability**. Every error the bot hits is written there.
- **A slash command doesn't show up:** wait a minute after deploying, then press Ctrl+R in Discord. If it's still missing, delete the `todo:commands-version` key in KV.
- **Reminders post, but nobody gets pinged:** the role isn't mentionable. See Discord setup, step 2.
- **Someone didn't get their Remind me DM:** they have DMs from server members turned off (Discord privacy settings). The bot skips them.
- **Discord says the Interactions Endpoint URL is invalid, or commands fail:** check that the latest `src/worker.js` and `src/todo.js` are on GitHub and the deploy succeeded.
- **Other crews' voyages are missing:** the Voyager site may be down. The page shows a note when it can't reach them, and they come back by themselves.
- **Blockades are missing or the score is stuck:** the game's blockade page may be down; the last list read is kept, and it's read again on the next check. The page is read on the game's clock (US Pacific): every 10 minutes Thursday to Sunday, every 2 minutes on Friday 10:00–15:00 (declarations), once a day Monday to Wednesday, every minute during a round, and every 5 minutes between rounds.
- **"429" in the logs:** Discord asked the bot to slow down. Anything skipped is retried on the next minute.
- **A deploy failed:** open the failed build in Cloudflare (Deployments) and read the build log. It usually points to a file uploaded to the wrong folder.

## Updating files

Files are edited on GitHub in the browser. Open the folder (`src` or `public`), choose **Add file › Upload files**, drag in the new version with the **same name**, and commit. Check the folder path before committing, since a file in the wrong folder is the most common cause of a broken deploy.
