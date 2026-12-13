# Working on the Voyages calendar

The crew calendar site (voyages.ostras.net) and its Discord bot, as one Cloudflare Worker with a KV
namespace. It lists the server's Discord events, announces new ones, posts reminders, alerts the
alliance about blockades, and answers `/voyages`, `/todo` and `/notify`. `README.md` explains it all.

## The owner

- The owner plays Puzzle Pirates as **Pengybr** (Imperial Coalition, Emerald). They are not a
  developer: explain in plain words, give numbered steps, and say *why* when you find a problem.
- **Diagnose before fixing.** Reproduce a reported problem in a test before changing code.
- When they say "wait" or "nono", stop and listen: they know how voyages and blockades really work.
- **Ask before building something big**, offering 2–3 clear options. Don't over-ask on small fixes.
- **Be honest about limits:** say what couldn't be tested here (a live blockade, real Discord pings).

## Rules

- **Storage writes are limited.** Cloudflare's free plan allows about 1,000 KV writes a day and the
  Worker runs every minute. Only write when something changed; never write on every run.
- **Pings:** the blockade roles are pinged only on the day's first alert, and never `@everyone`.
- **Game time is US Pacific** (America/Los_Angeles). Times shown to players use their own time zone.
- **The official blockade page** (emerald.puzzlepirates.com) is read politely: identify the bot in
  the User-Agent, check often only while a blockade is live, and keep the last good copy if it fails.
- `wrangler.toml` holds the owner's channel and server IDs and the KV link. Change only what a task
  needs, starting from the current file, and say so in the pull request. Secrets are never in it.
- Logs keep errors and warnings only (`invocation_logs = false`): no visitors' IP addresses or
  locations. Code must `console.error` its own errors, because uncaught ones aren't recorded.
- The Worker only answers on voyages.ostras.net (`workers_dev = false`). Discord's Interactions
  Endpoint URL uses that address.

## How changes ship

1. Work on a branch and open a pull request with a plain-language summary: what changes, why, what
   was checked, and what the owner does after merging.
2. The owner merges. Merging to `main` redeploys the Worker on Cloudflare by itself.

## Tests

Run every test before saying something works, and report the real numbers. Never loosen a test to
make it pass: if the code is wrong, fix the code.
