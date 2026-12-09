# Contributing to OneTag

Bug reports, ideas and pull requests are all welcome.

## Run it locally

You need Node.js 20 or later. There are no dependencies to install.

```
git clone https://github.com/fengyiqicoder/onetag
cd onetag
npm test
```

`npm test` runs every test offline, against fakes of Telegram, Discord and Slack. It needs no bot token.

## Where things are

- `bin/onetag.js` and `lib/cli/`: the command a session runs (`connect`, `wait`, `reply`, `status`, `stop`, `unlink`).
- `lib/relay/`: the relay server. One file per platform (`telegram.js`, `discord.js`, `slack.js`), `texts.js` for everything the bot says, `store.js` for what is kept on disk.
- `lib/shared/`: code both sides use.
- `test/`: one test file per module.
- `deploy/`: what the shared relay at bot.onetagai.com runs with. See "Self-hosting the relay" in the README.

## Before you open a pull request

- `npm test` passes.
- New behaviour has a test.
- No new dependencies. The package installs with `npx` in a second because it has none.
- If the bot says something new, add it to `lib/relay/texts.js` in English and Simplified Chinese.
- If the relay stores or reads something new, update `PRIVACY.md`.

Small pull requests get reviewed fastest. For a larger change, open an issue first so we can agree on the shape.

## Good places to start

Issues labelled [good first issue](https://github.com/fengyiqicoder/onetag/labels/good%20first%20issue) are small and self-contained. Adding a language to `texts.js` is another: copy the Simplified Chinese block, translate it, and add the language to `pickLang`.

## Reporting a security problem

Please do not open a public issue. Use [GitHub's private vulnerability report](https://github.com/fengyiqicoder/onetag/security/advisories/new).
