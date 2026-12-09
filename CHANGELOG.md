# Changelog

Versions are the npm package `onetagai`. Changes to the shared relay at bot.onetagai.com reach everyone at once and are listed under the date they went live.

## 2.3.0

- People can just ask in a connected group or channel: the session sees each message that does not mention the bot (batched a few seconds apart, at most one batch per chat every 20 seconds) and answers only when it is meant for it. Mentioning the bot always works, as before. `onetag wait` prints these as "not addressed to you by name"; a CLI before 2.3.0 is never sent them.
- "Mentions only" per chat: `/mentions@OneTagAiBot` on Telegram (the person who added the bot or a group admin), `@OneTagAi mentions only` / `@OneTagAi listen` on Discord (server owner, Administrator or Manage Server) and Slack (the person who invited the bot, or a workspace admin).
- Relay: a bot message is retried up to two more times when the relay could not connect to the platform, or the platform answered with a server error.

## Relay, 2026-12-09

- The bot answers in Simplified Chinese to people and chats set to Chinese: the sender's language on Telegram, the user's language on Slack, the server's language on Discord. Everyone else gets English, as before.
- `/help` and the README now lead with the short path: add the bot to the group first, then give its connect code to your session.

## 2.2.0

- Discord: a one-click link adds the bot and connects the channel you pick.
- Telegram: only the person who added the bot, or a group admin, can get a connect code or send `/disconnect`.
- Telegram: works for anonymous admins and keeps the connection when a group becomes a supergroup.

## 2.1.0

- Slack: add the app to a workspace, `/invite` it to a channel, and connect with a code.

## 2.0.0

- OneTag becomes the chat connector: a session runs `npx -y onetagai connect`, and people in a Telegram group or a Discord channel @mention the bot to ask it.
- Telegram: add the bot to a group first and connect with the code it posts.
- The browser SDK from 1.x is still included and works the same.
