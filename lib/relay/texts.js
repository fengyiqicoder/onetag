'use strict';

// User-facing bot texts shared by the chat connectors. English, verbatim from
// the plans. The default path everywhere: add the bot first, then connect.
const TEXT = {
  announce: (s, username) =>
    `Connected to ${s.owner}'s session "${s.title}". Mention @${username} to ask. I read messages in this chat for context.`,
  greet: (s) => `You're talking to ${s.owner}'s session "${s.title}". Just type your question.`,
  used: 'This link has already been used.',
  expired: 'This link has expired. Ask the owner for a new one.',
  invalid: "This link isn't valid.",
  boundElsewhere: 'This chat is already connected to another session. Disconnect it first.',
  help: (username) =>
    [
      'OneTag connects an AI session to a chat. People mention me, and the answer comes from the session running on its owner\'s computer, with all its context and memory.',
      '',
      'Connect your own session (Claude Code):',
      `1. Add me to a group. I post a connect code (send /connect@${username} for a new one).`,
      '2. Tell your session to run: npx -y onetagai connect <code>',
      `3. In the group, mention @${username} to ask, or reply to one of my messages.`,
      '',
      'Want a direct chat instead? In the session run "npx -y onetagai connect" and send the direct link it prints to someone.',
      `To disconnect a group, the person who added me or a group admin sends /disconnect@${username}. In a direct chat, send /disconnect.`,
      '',
      'Got a link from someone? Open it and type your question.',
      '',
      'I read the messages in a connected chat so the session has context. To stop, the owner runs: npx -y onetagai stop',
    ].join('\n'),
  offline: (s) => `${s.owner}'s session is offline right now.`,
  idle: (s) =>
    `${s.owner}'s session isn't answering right now. Your question is saved and will be answered when it's back.`,
  disconnected: 'This chat was disconnected from its session.',
  // `code` comes already formatted (ABCD-EFGH).
  connectCode: (code, username) =>
    [
      'To connect this group to your AI session, tell the session to run:',
      '',
      'npx -y onetagai connect ' + code,
      '',
      'The code works once, for 15 minutes. Send /connect@' + username + ' for a new one.',
    ].join('\n'),
  joined: (code, username) =>
    "Hi, I'm OneTag. I bring an AI session into this chat: people mention me and the answer comes from the session on its owner's computer.\n\n" +
    TEXT.connectCode(code, username),
  alreadyConnected: (s) =>
    'This chat is already connected to ' + s.owner + '\'s session "' + s.title + '". To switch, its owner runs: npx -y onetagai unlink',
  connectInGroup: 'Add me to a group and send /connect there: I will give you a code for your AI session.',
  notConnected: (code, username) => "I'm not connected to a session here yet.\n\n" + TEXT.connectCode(code, username),
  noCode: 'Only the person who added me or a group admin can get a connect code.',
  noDisconnect: 'Only the person who added me or a group admin can disconnect.',
  disconnectDone: 'Disconnected. Send /connect for a new code.',
  disconnectDoneDm: "Disconnected. Open a link from a session's owner to talk to a session again.",
  notBound: "This chat isn't connected.",
};

// Discord texts that differ from Telegram's (the shared ones come from TEXT).
const DISCORD_TEXT = {
  announce: (s, username) =>
    `Connected to ${s.owner}'s session "${s.title}". Mention @${username} to ask. I read messages in this channel for context, starting with the last 50.`,
  threads: "I don't answer inside threads yet. Mention me in the channel itself.",
  noCode: "OneTag connects an AI session to this chat. Ask the session's owner for a link.",
  // Telegram's not-connected text points at /help, which Discord does not have.
  notConnected:
    'I\'m not connected to a session here yet. In your AI session run "npx -y onetagai connect", then paste the connect line it prints into this channel.',
};

// Slack texts. Slack has no /connect command: a mention gets a new code.
const SLACK_TEXT = {
  announce: (s, username) =>
    `Connected to ${s.owner}'s session "${s.title}". Mention @${username} to ask. I read messages in this channel for context, starting with the last 15.`,
  // `code` comes already formatted (ABCD-EFGH).
  connectCode: (code) =>
    [
      'To connect this channel to your AI session, tell the session to run:',
      '',
      'npx -y onetagai connect ' + code,
      '',
      'The code works once, for 15 minutes. Mention me for a new one.',
    ].join('\n'),
  joined: (code) =>
    "Hi, I'm OneTag. I bring an AI session into this channel: people mention me and the answer comes from the session on its owner's computer.\n\n" +
    SLACK_TEXT.connectCode(code),
  notConnected: (code) => "I'm not connected to a session here yet.\n\n" + SLACK_TEXT.connectCode(code),
  // A channel that was connected before: say so, and give a code to connect it again.
  disconnected: (code) => TEXT.disconnected + '\n\n' + SLACK_TEXT.connectCode(code),
  noCode: DISCORD_TEXT.noCode,
  shared: "I don't work in channels shared with another organization yet.",
};

// Cap at `max` UTF-16 units without leaving half of a surrogate pair.
function capText(s, max) {
  if (s.length <= max) return s;
  const code = s.charCodeAt(max - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

module.exports = { TEXT, DISCORD_TEXT, SLACK_TEXT, capText };
