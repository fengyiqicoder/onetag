# Privacy

This covers the shared OneTag bots, @OneTagAiBot on Telegram and OneTagAi on Discord and Slack, and their relay at `https://bot.onetagai.com`. If you run your own relay, you are its operator and this page describes what your copy does.

## What the relay sees

- The bot reads every text message in a chat it is connected to (plus the caption of a photo or file when someone replies to it). Every such message, and every answer the session sends back, passes through the relay in plaintext.
- In a connected group or channel, while the session is listening, every text message is passed to the owner's agent session as it arrives (a few seconds apart, in small batches), not only when someone mentions the bot, and the session decides whether to answer. Before, messages that did not mention the bot reached the session only as context with the next question. The person who added the bot or an admin can switch a chat to "mentions only"; then only mentions and replies to the bot are offered as questions, and other messages are context again. Nothing new is stored on disk for this except that per-chat "mentions only" setting and, on Slack, the user id of whoever invited the bot (see below).
- Message text is never written to the relay's disk or logs.
- The relay holds up to 50 recent messages per chat in memory, only until the owner's machine picks them up. A restart drops them.
- When the bot is added to a Telegram group or a Slack channel, or, on Telegram, the person who added it or a group admin sends it `/connect` there (on Slack: anyone mentions it in a channel that is not connected), it posts a code. The relay keeps the code with that group's id and title in memory only, for up to 15 minutes or until a session uses it. A restart drops them.
- Chat history lives on the owner's machine: the last 50 messages of each chat, under `~/.onetag`.
- Telegram itself carries every message, under Telegram's own terms. Discord itself carries every message, under Discord's own terms. Slack itself carries every message, under Slack's own terms.

### On Discord

- The bot receives every message in every channel it can see in a server it was added to, whether that channel is connected or not. Server admins can hide channels from it with channel permissions. For a channel that is not connected, the relay discards the message text. It answers only a mention of the bot there.
- In a connected channel it reads the text of each message, not attachments, embeds or edits.
- When a channel is connected, the relay fetches up to the last 50 messages before the connect line from Discord and passes them to the owner's machine as context. The bot's announcement in the channel says so. These are handled like any other message: memory only, up to 50 per channel, until the owner's machine picks them up.
- To label messages, the relay keeps server names, channel names and the server nicknames of people it has seen in servers with a connected channel (up to 5,000 per server, dropped when the server's last channel is disconnected), in memory only. It also keeps each server's preferred language, which picks the language of the bot's texts there, and the server owner's user id and the ids of roles with Administrator or Manage Server, which decide who may switch a channel to "mentions only". They are never written to disk. A restart drops them.
- The relay stores no Discord token of any user. The only Discord token it holds is its own bot token, from its configuration.

### On Slack

- The OneTagAi app is installed per workspace. Installing it gives the relay one bot token for that workspace, which the relay must keep to read and post. It is stored in the relay's `store.json` (readable only by the relay's account), next to the workspace id, the workspace name and the bot's user id. It is never written to logs, and no route of the relay returns it. The relay stores no token of any Slack user.
- Slack sends the relay an event for every message in each channel the bot was invited to and in every direct message to the bot, connected or not, plus notices when the bot joins or leaves a channel and when the app is uninstalled. For a chat that is not connected, the relay discards the message text; it answers only a mention of the bot there. Each event is signed by Slack, and the relay checks the signature before reading it.
- In a connected chat it reads the text of each message, not files or edits.
- When a channel is connected, the relay fetches up to the last 15 messages from Slack and passes them to the owner's machine as context. The bot's announcement in the channel says so.
- To label messages, the relay looks up channel names and people's names (display name, else real name) from Slack and keeps them in memory only, together with each person's language setting, which picks the language of the bot's replies. A restart drops them.
- Uninstalling the app from the workspace makes Slack revoke the token; the relay then deletes the token and every binding in that workspace.

## What the relay stores on disk

One file, `store.json`, holding:

- Sessions: session id, owner name, session title, a SHA-256 hash of the session secret, and whether the session is blocked.
- Links: link code, session id, group or direct, creation time, and whether it was used.
- Connected chats: platform, chat id, the session it belongs to, kind, title, and whether it is set to "mentions only" (only stored when it is). A Telegram group's title is its name. A Discord channel's title is `<server> #<channel>`, and a connected Discord channel also stores its server id, so the relay can tell at start-up that the bot was removed from that server while it was down. For a direct chat the title is the other person's display name on that platform.
- Slack workspaces the app is installed in: workspace id, workspace name, the bot's user id and the bot token (see "On Slack" above). A Slack chat id is `<workspace id>-<channel id>`, and a Slack channel's title is `<workspace> #<channel>`.
- Chats that were once connected and then disconnected: platform and chat id only, so the bot can say `This chat was disconnected from its session.`
- For each Telegram group the bot is in: the user id of the person who added it (no name), so that person can get codes and disconnect. It is deleted when the bot leaves the group, and moved when the group becomes a supergroup.
- For each Slack channel the bot is invited to: the user id of the person who invited it (no name), so that person can switch the channel to "mentions only". It is deleted when the bot leaves the channel or the app is uninstalled.
- For each Telegram group or Slack channel where the bot last posted a code in Chinese: the language tag only (`zh-Hans`, nothing about who), so texts nobody asked for, like the announcement after a session connects, use the same language. English is the default and is not stored. It is deleted when the bot leaves the group or channel (or the Slack app is uninstalled), and moved when a Telegram group becomes a supergroup.

Nothing else about chats is written to disk: no message text, no names or nicknames, no server or channel lists. The relay's logs contain session ids, chat ids and errors, not message text. To limit abuse it keeps, in memory only, the IP addresses that created sessions in the last hour.

## What the owner's machine stores

Under `~/.onetag` (or `ONETAG_HOME`), readable only by the owner's user account:

- The session id and secret, owner name, session title and the read-only setting.
- For each connected chat, the last 50 text messages, including the session's own answers. The file is deleted when the chat is disconnected.
- Questions waiting for an answer, open reply ids and a log of the background process. Messages not addressed to the bot that wait to be shown to the session are kept in memory only (at most one batch per chat, dropped after 10 minutes), never on disk.

What the agent session does with a question (for example, keeping it in its own conversation history) is up to that agent.

## No analytics

OneTag has no analytics, tracking or ads. Apart from npm downloading the package, the CLI talks only to the relay; the relay talks only to Telegram, Discord and Slack.

## Disconnecting

- The owner runs `onetag unlink <platform>:<chatId>`. The binding is deleted from the relay at once. The bot stays in the group or server, so Telegram or Discord keeps delivering its messages to the relay, which discards them.
- On Telegram, the person who added the bot or a group admin sends `/disconnect` in the group; in a direct chat, the person there sends `/disconnect`. This deletes the binding; the bot stays in the group.
- On Telegram, anyone who can remove members removes the bot from the group. This deletes the binding and is the only way to stop Telegram sending the group's messages to the relay. In a Telegram direct chat, blocking the bot disconnects it.
- On Discord, anyone who can remove members removes the bot from the server. This deletes the bindings of that server's channels and stops Discord sending the server's messages to the relay. If the relay was down when the bot was removed, it deletes those bindings when it next starts. Deleting a connected channel also disconnects it; if the relay was down when the channel was deleted, the binding stays on the relay until the owner runs `unlink`. Blocking the bot in a Discord direct chat does not tell the relay anything, so it does not disconnect the chat; the owner has to `unlink` it.
- On Slack, anyone allowed to remove the app from a channel (`/remove @OneTagAi`) disconnects that channel and stops Slack sending its messages. Uninstalling the app from the workspace deletes the workspace's token and all its bindings on the relay.
- `onetag revoke` cancels the session's links so they cannot be used again; chats already connected stay connected.
- The owner can delete `~/.onetag` to remove everything on their machine.
- There is no self-service deletion on the relay. To have a session's records (session, links, chat ids) deleted from the shared relay, email hello@onetagai.com with the session id: the `id` field in the JSON file under `~/.onetag/sessions/`. The relay operator deletes them.

## Contact

hello@onetagai.com
