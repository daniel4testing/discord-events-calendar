# Discord Events Calendar

A small website that lists your Discord server's upcoming **Events** and gives people a calendar link to subscribe to, so the events show up in Google Calendar, Apple Calendar or Outlook and stay updated.

It runs as a Cloudflare Worker (free tier is plenty). There is no database and no bot process to keep online: the worker asks Discord's API for the server's events, at most every 5 minutes.

```
public/index.html   the calendar page
src/worker.js       reads events from Discord, serves /api/events and /calendar.ics
wrangler.toml       settings (server ID, calendar name)
```

## What you need

- Node.js 18 or newer
- A free Cloudflare account
- "Manage Server" permission on the Discord server, so you can add the bot

## 1. Create the Discord bot

1. Go to https://discord.com/developers/applications and click **New Application**. Name it whatever you like.
2. Open **Bot** in the left menu, click **Reset Token**, and copy the token. Keep it private; anyone with it controls the bot.
3. Open **OAuth2 › URL Generator**. Tick the `bot` scope, then the **View Channels** permission. Open the generated link and add the bot to your server.

The bot needs no other permissions and doesn't need any "Privileged Gateway Intents".

## 2. Get your server ID

In Discord: **User Settings › Advanced › Developer Mode** on. Then right-click your server icon › **Copy Server ID**.

## 3. Configure

Edit `wrangler.toml` and set:

- `GUILD_ID` to your server ID
- `CALENDAR_NAME` to the name people will see, like "Voyages" or your crew name

## 4. Run it locally (optional)

```bash
npm install
cp .dev.vars.example .dev.vars     # then paste your bot token into .dev.vars
npm run dev
```

Open http://localhost:8787.

## 5. Put it online

```bash
npx wrangler login
npx wrangler secret put DISCORD_BOT_TOKEN   # paste the token when asked
npm run deploy
```

Wrangler prints your site's address (something like `discord-events-calendar.yourname.workers.dev`). To use your own domain, add it in the Cloudflare dashboard under **Workers & Pages › your worker › Settings › Domains & Routes**.

## Adding events

Use Discord's own Events feature: open the server menu and choose **Create Event**. Anyone with the "Create Events" permission can do it. New events appear on the site within about 5 minutes. Cancelled and finished events drop off automatically.

## Good to know

- **Repeating events:** Discord only reports the next occurrence, so the site and feed show one at a time and the next appears after it ends.
- **Google Calendar is slow to refresh subscribed calendars** (often several hours). Apple Calendar and Outlook are quicker.
- **Events with no end time** get a 2-hour length in calendar apps. Change `DEFAULT_LENGTH_MINUTES` in `src/worker.js` if you want something else.
- **Events in private channels** only show if the bot can see that channel.
- **Look and feel:** colors and fonts are at the top of `public/index.html` as CSS variables, with separate values for dark mode.
