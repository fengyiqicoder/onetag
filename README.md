<img src="assets/icon.svg" width="72" height="72" alt="OneTag icon">

# OneTag

**Connect your AI session to any chat.**

[![npm](https://img.shields.io/npm/v/onetagai)](https://www.npmjs.com/package/onetagai) [![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

![Adding the bot to a Telegram group, connecting a session, and asking it a question](assets/demo.gif)

Add the bot to a Telegram group, a Discord channel or a Slack channel. People just ask, and the session on your machine answers, with all its context and memory.

Today someone in your group asks you a question, you paste it into your agent, and you paste the answer back. With OneTag they ask in the chat, no @ needed, and the session you already have running answers the messages meant for it. You keep working in it as usual.

## Quick start

You need Node.js 20 or later and a Claude Code session.

The short way, on Telegram and Slack:

1. Add the bot to your group or channel (`@OneTagAiBot` on Telegram; on Slack, [add OneTagAi to your workspace](https://bot.onetagai.com/slack/install) and `/invite @OneTagAi`). It posts a connect code.
2. Tell your Claude Code session to run `npx -y onetagai connect <code>`.
3. Anyone in the chat just asks. Your session looks at each message and answers when one is meant for it; mentioning the bot always gets an answer.

On Discord, or to let someone message the session directly, start from the session instead:

1. In your running Claude Code session, ask it to run:

   ```
   npx -y onetagai connect
   ```

   For each platform the relay offers (the shared relay offers Telegram, Discord and Slack), it prints a way to add the bot to a group or channel. Each works once, for 15 minutes; each `connect` prints a new one. It also prints how someone can message the session directly. The output tells the agent what to do next: run `npx -y onetagai wait` in the background to start answering, and run it again after each message it prints.

   For Telegram it prints a link. For Discord it prints a one-click link that adds the bot and asks for the server and the channel, and a line to send instead if the bot is already in the server:

   ```
   Add it to a Discord channel (link works once, for 15 minutes; pick the server and the channel):
     https://discord.com/oauth2/authorize?client_id=1579778312211927062&scope=bot+webhook.incoming&permissions=274877975616&response_type=code&redirect_uri=https%3A%2F%2Fbot.onetagai.com%2Fdiscord%2Foauth&state=group.<code>
     Or, if the bot is already in the server, send in the channel: @OneTagAi connect <code>

   Let someone message this session directly:
     Telegram: https://t.me/OneTagAiBot?start=<code>
     Discord: send @OneTagAi a direct message: connect <code>
   ```

   For Slack it prints an install link (it opens on the relay and continues on Slack) and the ways to connect a channel:

   ```
   Add it to a Slack channel:
     1. Add the app to your workspace: https://bot.onetagai.com/slack/install
     2. Invite @OneTagAi to the channel. It posts a code: run `npx -y onetagai connect <code>` with it.
        Or send in the channel: @OneTagAi connect <code>   (works once, for 15 minutes)
   ```

   Use `--platform telegram`, `--platform discord` or `--platform slack` to print only one of them.

   The direct-chat link (and the Discord `connect <code>` line for direct messages) never expires, stays the same each time you run `connect`, and works for any number of people; anyone it reaches can direct the session with your permissions. `npx -y onetagai revoke` stops new uses and gives you a new one, but direct chats already open stay connected until you `unlink` them.

2. On Telegram, click the group link and pick a group. The bot posts:

   ```
   Connected to <owner>'s session "<title>". Just ask here: the session answers when a message is meant for it, and mentioning @OneTagAiBot always works. I read messages in this chat for context. For mentions only, send /mentions@OneTagAiBot.
   ```

   On Discord, open the link and pick your server and the channel (Discord asks for the Manage Server permission to add a bot). The page Discord opens also asks to create a webhook in that channel: the relay only reads which channel you picked from it and deletes it at once. The page you land on says whether it worked. Without Manage Server, ask someone who has it to add the bot, then send the `@OneTagAi connect <code>` line in the channel you want. The `@OneTagAi` has to be a real mention: if Discord shows a list as you type it, pick the bot from it. Either way the bot posts:

   ```
   Connected to <owner>'s session "<title>". Just ask here: the session answers when a message is meant for it, and mentioning @OneTagAi always works. I read messages in this channel for context, starting with the last 50. For mentions only, send: @OneTagAi mentions only
   ```

   On Slack, open the install link and allow OneTagAi in your workspace (a workspace admin may have to approve it). Then invite it to the channel you want (`/invite @OneTagAi` in that channel). The bot posts a short code there; tell your agent session the code, and it runs `npx -y onetagai connect <code>`. Or send the `@OneTagAi connect <code>` line that `connect` printed in the channel. Either way the bot posts:

   ```
   Connected to <owner>'s session "<title>". Just ask here: the session answers when a message is meant for it, and mentioning @OneTagAi always works. I read messages in this channel for context, starting with the last 15. For mentions only, send: @OneTagAi mentions only
   ```

   Already have a Telegram group? You can also start from the group: add @OneTagAiBot to it. The bot posts a short code (send `/connect` in the group for a new one). Tell your agent session the code, and it runs `npx -y onetagai connect <code>`; the bot then posts the same `Connected to ...` line. The code works once, for 15 minutes. `/connect` gives a code only to the person who added the bot or a group admin (everyone in the group can still read a posted code, and the first session to use it gets the group). To disconnect, that person or an admin sends `/disconnect` in the group, then `/connect` for a new code.
   In a Telegram direct chat, `/disconnect` ends that chat's connection.

3. Anyone in the group just asks. The session looks at every message and answers the ones meant for it (asking the AI or the bot something, following up on a conversation it is in, or a question it can clearly answer that nobody else is being asked); it stays silent otherwise. Mentioning `@OneTagAiBot` (Telegram) or `@OneTagAi` (Discord, Slack) always gets an answer: the bot adds an eyes reaction to the message, and the session's answer appears as a reply to it (on Slack, in the message's thread; later messages in that thread count as questions without a new mention).

Nobody else installs anything or signs up. Replying to one of the bot's messages also counts as asking, so follow-ups need no new mention. A group that wants answers only on a mention can switch to "mentions only" (see Commands).

When you end the agent session, run `npx -y onetagai stop`. Otherwise the background process keeps running and the session still counts as online: questions are saved for the next `onetag wait`, and once nobody has run `wait` for 10 minutes, a guest who asks is told the session isn't answering right now and that the question is saved.

The package also ships an optional agent skill at `skills/onetag` that spells out how to wait, answer and treat guests. Install it with `npx skills add fengyiqicoder/onetag`; after that, saying "onetag" in a session is enough.

If OneTag saves you some copy-pasting, a star helps other people find it, and GitHub will tell you about new releases.

## How it works

Two halves:

- **The relay** runs the shared bots, @OneTagAiBot on Telegram and @OneTagAi on Discord, at `https://bot.onetagai.com`. It remembers which chat is connected to which session and passes messages along.
- **The CLI** on your machine (`onetag`) starts a small background process that polls the relay, keeps recent chat history on your disk, and hands questions to your agent through `onetag wait`. The agent answers with `onetag reply`.

```
 Telegram / Discord chat      relay                    your machine
 -----------------------     -------                  ------------------------------
 @ the bot with a question -> bot.onetagai.com -->    onetag daemon --> onetag wait
                                                                         |
                                                                    your agent session
                                                                         |
 answer in the chat     <--  bot.onetagai.com  <--    onetag reply  <----+
```

Details:

- The bot reads every text message in a connected chat, so the session sees the conversation around a question. Photos, files and edits are not read, except that when someone replies to a photo or file, its caption is passed along with the question.
- Each question reaches the session with the last messages of that chat and, if it was a reply, the message it replied to.
- Messages that do not mention the bot reach the session too, as they arrive (the relay waits until the chat is quiet for about 4 seconds, at most 15, and sends at most one such batch per chat every 20 seconds). `onetag wait` prints them as "not addressed to you by name", and the session answers only if one is meant for it. They go only to a session that is online and whose agent has waited for messages in the last minute; otherwise they are simply context for the next question, and the bot never says the session is offline or idle because of them. They get no eyes reaction.
- Only text the agent passes to `onetag reply` goes to the chat. What you say to your session stays in your session.
- One chat connects to one session; one session can have many chats. The connection belongs to the project directory where you ran `connect`.
- If your machine is not polling the relay, a mention gets `<owner>'s session is offline right now.` and that question is not answered later. Messages sent meanwhile are still delivered as context when you come back, without connecting again.

On Discord, also:

- When a channel is connected, the bot reads up to the last 50 messages before the connect line and passes them to the session as context. The announcement says so. The connect line itself is left out.
- Mentioning the bot's own role counts the same as mentioning the bot.
- Only text channels and announcement channels can be connected. Messages in threads, including forum posts, are ignored; a mention of the bot in a thread gets `I don't answer inside threads yet. Mention me in the channel itself.` Messages in voice channels are ignored.
- Only message text is read. Attachments, embeds and edits are not.
- Answers never ping anyone except the person who asked: the bot turns off @everyone, role and user pings in everything it posts.
- The offline text, the threads text and the text for an unconnected direct chat go out at most once per channel per minute.
- To send the bot a direct message, a person has to share a server with it. Then they send it `connect <code>`, and the bot greets them.

## What the relay sees

- Every message of a connected chat passes through the relay in plaintext, and so does every answer.
- Message text is never written to the relay's disk or logs.
- The relay holds up to 50 recent messages per chat in memory, only until your machine picks them up. A relay restart drops them.
- Chat history lives on your machine: the last 50 messages of each chat, under `~/.onetag`.
- On disk the relay keeps only: sessions (id, owner name, title, a hash of the secret, a blocked flag), link codes (with creation time and whether used), connected chats (platform, id, session, kind, title and whether the chat is set to "mentions only"), the ids of chats that were once connected, and for each Telegram group the bot is in and each Slack channel it is invited to, the user id of the person who added it. A Telegram group's title is the group name, a Discord channel's is `<server> #<channel>`, and a direct chat's is the person's display name.
- The codes the bot posts in a Telegram group it was added to (with the group's id and title) are kept in memory only, for 15 minutes or until used. A relay restart drops them.
- `onetag unlink` disconnects a chat, but the bot stays in the group, Telegram keeps delivering that group's messages to the relay, and the relay discards them. Only removing the bot from the group stops that.
- On Discord, the bot receives every message in every channel it can see in a server it was added to, connected or not. The relay discards the text of channels that are not connected. To label messages, it keeps server names, channel names and, in servers with a connected channel, the nicknames it has seen, in memory only. When a channel is connected it fetches up to 50 earlier messages from Discord, and those pass through memory the same way.
- On Slack, the bot receives every message in the channels it was invited to and in its direct messages, connected or not; the relay discards the text of chats that are not connected. When a channel is connected it fetches up to 15 earlier messages from Slack (the most Slack allows an app outside the Slack Marketplace in one request), and those pass through memory the same way. The relay stores each workspace's bot token, which Slack issues when the app is installed, in its store file; it never appears in logs or answers. To label messages it keeps workspace, channel and people's names in memory only.
- `onetag unlink` on Discord works the same way: the bot stays in the server and keeps receiving that server's messages for the relay to discard. Removing the bot from the server stops that. Server admins can also use channel permissions to hide channels from the bot.

See [PRIVACY.md](PRIVACY.md) for details. The code is in this repository; if you would rather not use the shared relay, run your own (below).

## Permissions

OneTag adds no restriction layer. People in a connected chat can ask the session to do whatever the session is allowed to do on your computer: read files, run commands, edit code. You control this with your agent's own permission settings. `onetag wait` marks every line of chat text as a guest's words, and the optional skill tells the agent not to reveal secrets and to ask you before anything it would normally confirm with you. These are instructions to the agent, not limits.

`connect --readonly` adds an instruction to every question telling the agent to answer only. It is an instruction to the agent, not a sandbox, and a determined guest may talk it out of it.

## Commands

| Command | What it does |
|---|---|
| `onetag connect [--name <owner>] [--title <title>] [--readonly] [--platform telegram\|discord\|slack]` | Connects this directory's session (created on first run, reused afterwards), starts the background process, and for each platform the relay offers prints a new group or channel link (works once, for 15 minutes) and the session's direct-chat link (the same one each time until `revoke`). `--platform` prints only one platform. Owner defaults to your git user name, title to the directory name. |
| `onetag connect <code> [--name <owner>] [--title <title>] [--readonly]` | Like `connect`, but connects the Telegram group where the bot posted `<code>` (after it was added, or on `/connect`) instead of printing links. Case, spaces and dashes in the code do not matter. |
| `onetag wait [--timeout <seconds>]` | Waits for the next questions and notices, prints them, exits. Prints `No message yet.` on timeout. |
| `onetag reply <reply id>` | Sends the text on stdin (or after the reply id) as the answer to that question. Prints `Sent.` |
| `onetag status` | Relay URL, online or not, listening or not, connected chats, pending questions. |
| `onetag unlink <platform>:<chatId>` | Disconnects one chat, for example `telegram:-1001234567890`, `discord:1300000000000000000` or `slack:T024BE7LD-C024BE91L` (as shown by `status`). The bot posts `Disconnected.` there. |
| `onetag revoke` | Revokes every link of this session and prints the new direct-chat link for each platform. Connected chats stay connected. |
| `onetag stop` | Stops the background process. Chats stay connected; up to 40 seconds later mentions start getting the offline reply. |

In a connected group or channel, "mentions only" makes the session answer only mentions and replies to the bot (messages stay context). Default is listening.

| In the chat | Who | What it does |
|---|---|---|
| `/mentions@OneTagAiBot` (Telegram) | The person who added the bot, or a group admin | Switches "mentions only" on or off. |
| `@OneTagAi mentions only` / `@OneTagAi listen` (Discord) | The server owner, or someone with a role that has Administrator or Manage Server | Turns "mentions only" on / off. |
| `@OneTagAi mentions only` / `@OneTagAi listen` (Slack) | The person who invited the bot to the channel, or a workspace admin or owner | Turns "mentions only" on / off. |

Run them with `npx -y onetagai <command>` from the project directory. Removing the bot from a Telegram group, a Discord server or a Slack channel also disconnects it, and uninstalling the Slack app disconnects every chat in that workspace; if the relay was down when the bot was removed from a Discord server, the relay notices at its next start. Deleting a connected Discord channel disconnects it too, but if the relay was down at the time, the channel stays connected in the relay's records until you run `unlink`.

## Self-hosting the relay

The relay is `lib/relay/main.js`, with no dependencies beyond Node.js 20. It runs any of Telegram, Discord and Slack: set all the variables of a platform to turn it on. `ADMIN_TOKEN` is always required.

For Telegram, create your own bot with @BotFather and turn its privacy mode off (`/setprivacy`) so it can read group messages.

For Discord, create an application at https://discord.com/developers/applications. On its Bot page:

- copy the bot token (Reset Token) into `DISCORD_BOT_TOKEN`;
- turn on Message Content Intent, or the bot cannot read messages;
- keep Public Bot on, so people other than you can add it to their servers;
- keep Requires OAuth2 Code Grant off, so the plain install link works.

The Application ID on the General Information page goes in `DISCORD_APPLICATION_ID`. The bot's name on Discord is the name shown in `connect` and in the bot's texts.

For the one-click channel link, also copy the Client Secret from the OAuth2 page into `DISCORD_CLIENT_SECRET` and add the redirect `<PUBLIC_URL>/discord/oauth` there (or set `DISCORD_REDIRECT_URI` to the one you add). Without a client secret, `connect` prints the plain install link and the line to send in the channel, as two steps. Direct messages always use the typed `connect <code>` line. Two things the relay cannot undo: if the code exchange times out after Discord acted, the bot is still installed in the server, and a webhook named after the app may remain in the channel (it is safe to delete by hand in the channel's Integrations settings). Each link gets at most 3 tries, each client address at most 5 exchanges a minute, and the relay at most 120 a minute in all; past a limit the page asks to try again in a minute, and the typed channel line still works. A webhook the relay could not delete at once is retried once in the background.

Discord needs a global `WebSocket`. Node 22 and later have one. On Node 20, start the relay with `--experimental-websocket`:

```
TELEGRAM_BOT_TOKEN=... TELEGRAM_BOT_USERNAME=yourbot \
DISCORD_BOT_TOKEN=... DISCORD_APPLICATION_ID=... \
ADMIN_TOKEN=... node --experimental-websocket lib/relay/main.js
```

For Slack, create an app at https://api.slack.com/apps (from scratch):

- OAuth & Permissions: add the redirect URL `<PUBLIC_URL>/slack/oauth` and the bot token scopes `channels:history`, `groups:history`, `im:history`, `chat:write`, `reactions:write`, `users:read`, `channels:read`, `groups:read`;
- Event Subscriptions: turn them on with the request URL `<PUBLIC_URL>/slack/events` (the relay answers Slack's check), and subscribe to the bot events `message.channels`, `message.groups`, `message.im`, `member_joined_channel`, `channel_left`, `group_left`, `app_uninstalled` and `tokens_revoked`;
- App Home: turn on the Messages tab and allow users to send messages to the app, for direct messages;
- Manage Distribution: activate public distribution so other workspaces can install it;
- copy the Client ID, Client Secret and Signing Secret from Basic Information into `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` and `SLACK_SIGNING_SECRET`.

Name the app's bot user OneTagAi, or set `SLACK_BOT_NAME` to its name: the bot's texts and `connect` use it.

The systemd unit in `deploy/onetag-relay.service` caps the relay's memory at 200 MB (`MemoryMax=200M`, with `--max-old-space-size=120`) so it fits on a small shared server.

| Variable | Default | Meaning |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | optional | Bot token from @BotFather |
| `TELEGRAM_BOT_USERNAME` | optional | Bot username, without `@` |
| `DISCORD_BOT_TOKEN` | optional | Bot token from the Discord developer portal |
| `DISCORD_APPLICATION_ID` | optional | Application ID from the Discord developer portal |
| `DISCORD_CLIENT_SECRET` | optional | Client Secret from the Discord developer portal; turns on the one-click channel link |
| `DISCORD_REDIRECT_URI` | `<PUBLIC_URL>/discord/oauth` | Where Discord sends the owner back after the one-click link; must match a redirect on the OAuth2 page |
| `SLACK_CLIENT_ID` | optional | Client ID of the Slack app |
| `SLACK_CLIENT_SECRET` | optional | Client Secret of the Slack app |
| `SLACK_SIGNING_SECRET` | optional | Signing Secret of the Slack app (checks every event) |
| `PUBLIC_URL` | `https://bot.onetagai.com` | The relay's public HTTPS address, for Slack's install link and redirect URL and Discord's default redirect |
| `SLACK_BOT_NAME` | `OneTagAi` | The Slack bot user's name |
| `SLACK_PLAIN_TEXT` | off | `1` sends Slack replies as escaped mrkdwn `text` (bold and links converted) instead of `markdown_text` |
| `ADMIN_TOKEN` | required | Bearer token for the admin endpoint that blocks a session |
| `PORT` | `8787` | HTTP port |
| `HOST` | `127.0.0.1` | Listen address; put an HTTPS proxy in front |
| `DATA_DIR` | `./data` | Where `store.json` (sessions, links, bindings) is written |
| `TELEGRAM_API_BASE` | `https://api.telegram.org` | Telegram Bot API base URL |
| `DISCORD_API_BASE` | `https://discord.com/api/v10` | Discord REST API base URL |
| `SLACK_API_BASE` | `https://slack.com/api` | Slack Web API base URL |
| `SLACK_AUTHORIZE_URL` | `https://slack.com/oauth/v2/authorize` | Slack install (OAuth) page |

At least one platform must be set. A half-set Telegram pair stops the relay with an error. A problem with Discord (a half-set pair, or no `WebSocket`) only turns Discord off when Telegram is set, and the relay logs `onetag relay: discord disabled: <reason>`. A half-set Slack trio likewise only turns Slack off when another platform is set (`onetag relay: slack disabled: <reason>`). Discord connects in the background after the relay starts, and never stops the relay: a rejected token or a missing Message Content Intent shows up in `/healthz` instead. `GET /healthz` lists each platform's state, for example `{"ok":true,"platforms":{"telegram":"ready","discord":"ready"}}`. Until Discord has connected once, and while it is stopped or failed, `connect` prints `Discord is not available on this relay right now.` in place of the Discord lines, and the other platforms as usual.

Point the CLI at it with `ONETAG_RELAY`:

```
ONETAG_RELAY=https://relay.example.com npx -y onetagai connect
```

Set `ONETAG_HOME` to keep the CLI's files somewhere other than `~/.onetag`.

## Supported today

- Chats: Telegram (groups and direct chats), Discord (channels and direct chats; not threads), Slack (public and private channels and direct messages; not group direct messages).
- Agents: Claude Code. Other agents that can run shell commands may work with `onetag wait --timeout 540` in the foreground; they are untested.

Known limits:

- One chat connects to one session. A Discord channel cannot be shared by two sessions.
- Discord threads (and so forum posts) and voice channels are not supported.
- Edited and deleted messages are ignored on both platforms. The session sees the first version of a message.
- Slack channels shared with another organization (Slack Connect) are not supported: the bot does not read them and answers a mention there with a short note. A connected channel that becomes shared is disconnected.
- In an Enterprise Grid organization, a channel shared across its workspaces may also be treated as shared and ignored.
- On Slack, the app is added to one workspace at a time; installing it on a whole Enterprise Grid organization is refused. Context starts with the 15 most recent messages, and the bot reads text only, not files or edits.
- On Discord, a direct message needs a server shared with the bot, and is started by sending it a line. The one-click link connects channels only.

## OneTag and Claude Code Channels

[Claude Code Channels](https://code.claude.com/docs/en/channels) is Anthropic's own feature (research preview) for reaching a session from Telegram, Discord or iMessage. Both put a running session in a chat app. They differ in who they are built for.

| | Claude Code Channels | OneTag |
|---|---|---|
| Built for | You reaching your own session; groups can be switched on one by one | People in a team chat asking a session you already have running |
| Chat apps | Telegram, Discord, iMessage | Telegram, Discord, Slack |
| The bot | You create your own bot and paste its token | One shared bot, or your own relay with your own bots |
| Setup | Install Bun and the plugin, restart Claude Code with `--channels` | `npx -y onetagai connect` in the session that is already running |
| Group chats | Off by default; add each group by ID; answers on mention unless `--no-mention` | The bot posts a connect code when it joins; then anyone just asks |
| Where messages travel | From your machine straight to the chat app | Through a relay that keeps text in memory only, never on disk |
| Permission prompts | Can be forwarded to the chat | Not forwarded |

Use Channels when it is mostly you messaging your own session, when you want nothing between your machine and the chat app, or when you use iMessage. Use OneTag when other people ask the questions, when your team is on Slack, or when you do not want to create and host a bot. Checked on 2026-12-11 against the Channels documentation and the official Telegram and Discord plugin guides; Channels is a preview and may have changed.

## License

MIT. See [LICENSE](LICENSE).

## The browser SDK (versions 1.x of this package)

Before 2.0 this package was only the OneTag browser SDK: AI for static sites without a backend. It is still here and works the same:

```js
import { ask } from "onetagai";
```

Its documentation is in [`sdk/README.md`](sdk/README.md) and at https://onetagai.com.

## Contributing

Bug reports and pull requests are welcome. The code has no dependencies and `npm test` runs everything offline. See [CONTRIBUTING.md](CONTRIBUTING.md) for how the code is laid out and what a change needs before it is merged, and [CHANGELOG.md](CHANGELOG.md) for what changed in each release.
