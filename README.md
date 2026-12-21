# Ember • Trycord Status Bot

A small, self-hostable reference bot using the public `@trycord/bot` SDK.
It posts as a real Trycord bot account. It doesn't read chat, impersonate
your account, or expose a public send endpoint.

## Run it

1. On your Trycord instance, create a **community bot** in the developer portal.
   Give it `messages:write` and permission to send in one test channel. Use the
   community bot credential, not an installed-community REST-only credential.
2. Copy `.env.example` to `.env` and set your API instance URL, the bot token,
   and the test community and channel IDs. Keep this file private.
3. Run these with Node.js 20.6 or newer:

```sh
npm ci
npm test
node --env-file=.env bot.mjs ping
```

Look for one plain message from **Status Bot**. For a real embed instead:

```sh
node --env-file=.env bot.mjs card
```

Cards require the embed-capable Trycord backend and web client. If a hosted
instance hasn't deployed both, use the plain ping to check the bot credentials
and channel access. The card command doesn't silently send text instead.

## Host it

Use `npm start` or `node bot.mjs serve`. On Node 20.12 or newer, Ember
automatically reads the `.env` file beside `bot.mjs`, even if the host starts
it from a different directory. Set `TRYCORD_ENV_FILE` to an absolute path for
a file elsewhere (e.g. `/home/container/.env`); host environment variables
take precedence. On Node 20.6–20.11, use `node --env-file=.env bot.mjs serve`
from the Ember directory or supply actual process environment variables.

Set `TRYCORD_BASE_URL` to the API instance root (hosted Trycord:
`https://api.trycord.dev`), not the marketing site or a URL ending in
`/app` or `/api/v1`. Ember never follows redirects on credentialed requests.

Ember validates the bot credential once at startup and
exposes only `GET /health` (process health, not Trycord uptime). Long-running
mode never posts on boot or reads chat. It does not send
anything automatically unless Status Watch is enabled, and only handles live slash commands when explicitly enabled. The ping and card
commands are explicit, one-shot checks. Use `HOST=0.0.0.0` only if a container
health checker needs to reach the port; the default bind is loopback.

## Optional Status Watch

First run the manual ping in a dedicated **unencrypted test channel**. Then
set `TRYCORD_WATCH_ENABLED=true` on the bot host and restart the bot. Keep the
same channel IDs and restrict the bot to that channel. No second instance,
additional credentials, or public webhook is required.

- The bot makes one credential-free `GET /api/health` per interval to the
  configured Trycord instance. It follows no redirects. A healthy response
  must say both `ok: true` and `db: "ok"`.
- After two healthy checks establish the baseline, three failures in a row
  mark an outage. Two healthy checks in a row send one plain recovery notice
  using the bot credential. Startup and brief failures stay quiet.
- A down instance cannot receive an alert about its own outage. This is a
  recovery notifier, not an external outage pager. It keeps state in memory;
  rebooting the bot starts a new silent baseline. If it cannot confirm the
  recovery post, it logs one warning and does not retry the same notice.
- The check interval defaults to 30 seconds; set
  `TRYCORD_WATCH_INTERVAL_SECONDS` to an integer from 10 to 3600.
  Ctrl+C or normal host shutdown stops the watcher. To turn off notices,
  remove `TRYCORD_WATCH_ENABLED` or set it to `false` and restart the bot.

## Test slash commands

As the app owner, supply `TRYCORD_APPLICATION_ID` and a temporary
`TRYCORD_COMMAND_ADMIN_TOKEN` to a **local** shell only, with the permissions
required to register commands. Never put this operator token on the bot host.
Run `npm run register:commands` locally. Trycord runs these static replies
itself; they work even when the Ember host is offline:

| Command | Result |
| --- | --- |
| `/status-help` | Lists the available commands. |
| `/status-ping` | Checks that Trycord can answer a slash command, not overall uptime. |
| `/status-about` | Explains what Ember tracks and which actions are manual. |
| `/status-check` | Gives a safe incident-reporting checklist to share with your operator. |

Re-running registration updates these four same-named commands. It does not
remove other commands. None of these commands polls the instance, publishes
an alert, or takes operator actions. Remove them in the developer portal if
you no longer want them.

## Optional live slash command

On a Trycord server with the interactions API, use an **account-owned bot
application** installed in your community with permission to post. Keep its
bot token in your environment as usual. From the Ember directory run
`npm run register:live` once, then set `TRYCORD_INTERACTIONS_ENABLED=true`
on the bot host and start Ember. Type `/status-live` to check the configured
Trycord API and database on demand. No admin token is needed for this command.

Ember polls only its own pending commands, not chat history. It sends a
single bot reply to the original channel and never broadcasts a health check
on startup. Keep one command worker per application. On an older API, leave
this setting off: the existing static status commands, health endpoint and
optional recovery watcher continue working.
