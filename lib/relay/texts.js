'use strict';

// User-facing bot texts shared by the chat connectors, in English (verbatim
// from the plans), Simplified and Traditional Chinese. The default path
// everywhere: add the bot first, then connect.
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

// ---- Simplified Chinese -------------------------------------------------------

const ZH_HANS_TEXT = {
  announce: (s, username) =>
    `已连接到 ${s.owner} 的会话「${s.title}」。有问题请 @${username}。我会读这个聊天里的消息作为上下文。`,
  greet: (s) => `你正在和 ${s.owner} 的会话「${s.title}」对话。直接输入你的问题就行。`,
  used: '这个链接已经用过了。',
  expired: '这个链接已过期。请找会话主人要一个新的。',
  invalid: '这个链接无效。',
  boundElsewhere: '这个聊天已经连接了另一个会话。请先断开连接。',
  help: (username) =>
    [
      'OneTag：把你的 AI 会话拉进任何聊天。大家 @我 提问，回答来自会话主人电脑上运行的那个会话，带着它全部的上下文和记忆。',
      '',
      '连接你自己的会话（Claude Code）：',
      `1. 把我拉进一个群组。我会发一个连接码（发送 /connect@${username} 可以换一个新的）。`,
      '2. 让你的会话运行：npx -y onetagai connect <code>',
      `3. 在群组里 @${username} 提问，或者回复我的某条消息。`,
      '',
      '想要私聊？在会话里运行 "npx -y onetagai connect"，把它打印出的私聊链接发给别人。',
      `要断开群组的连接，由拉我进群的人或群管理员发送 /disconnect@${username}。在私聊里，发送 /disconnect。`,
      '',
      '收到别人发来的链接？打开它，输入你的问题。',
      '',
      '在已连接的聊天里，我会读消息，让会话有上下文。要停止，会话主人运行：npx -y onetagai stop',
    ].join('\n'),
  offline: (s) => `${s.owner} 的会话现在不在线。`,
  idle: (s) => `${s.owner} 的会话现在没有回应。你的问题已经保存，等它回来就会回答。`,
  disconnected: '这个聊天已经和它的会话断开了。',
  connectCode: (code, username) =>
    [
      '要把这个群组连接到你的 AI 会话，让会话运行：',
      '',
      'npx -y onetagai connect ' + code,
      '',
      '连接码只能用一次，15 分钟内有效。发送 /connect@' + username + ' 可以换一个新的。',
    ].join('\n'),
  joined: (code, username) =>
    '你好，我是 OneTag。我把 AI 会话带进这个聊天：大家 @我，回答来自会话主人电脑上的那个会话。\n\n' +
    ZH_HANS_TEXT.connectCode(code, username),
  alreadyConnected: (s) =>
    '这个聊天已经连接到 ' + s.owner + ' 的会话「' + s.title + '」。要切换，由会话主人运行：npx -y onetagai unlink',
  connectInGroup: '把我拉进一个群组，在那里发送 /connect：我会给你一个连接码，交给你的 AI 会话。',
  notConnected: (code, username) => '我在这里还没有连接会话。\n\n' + ZH_HANS_TEXT.connectCode(code, username),
  noCode: '只有拉我进群的人或群管理员才能拿到连接码。',
  noDisconnect: '只有拉我进群的人或群管理员才能断开连接。',
  disconnectDone: '已断开。发送 /connect 获取新的连接码。',
  disconnectDoneDm: '已断开。想再和会话聊，请打开会话主人给你的链接。',
  notBound: '这个聊天还没有连接。',
};

const ZH_HANS_DISCORD_TEXT = {
  announce: (s, username) =>
    `已连接到 ${s.owner} 的会话「${s.title}」。有问题请 @${username}。我会读这个频道里的消息作为上下文，从最近 50 条开始。`,
  threads: '我暂时不在子区里回答。请在频道里直接 @我。',
  noCode: 'OneTag 把 AI 会话连接到这个聊天。请找会话主人要一个链接。',
  notConnected:
    '我在这里还没有连接会话。在你的 AI 会话里运行 "npx -y onetagai connect"，然后把它打印出的那一行连接指令粘贴到这个频道。',
};

const ZH_HANS_SLACK_TEXT = {
  announce: (s, username) =>
    `已连接到 ${s.owner} 的会话「${s.title}」。有问题请 @${username}。我会读这个频道里的消息作为上下文，从最近 15 条开始。`,
  connectCode: (code) =>
    [
      '要把这个频道连接到你的 AI 会话，让会话运行：',
      '',
      'npx -y onetagai connect ' + code,
      '',
      '连接码只能用一次，15 分钟内有效。@我 可以换一个新的。',
    ].join('\n'),
  joined: (code) =>
    '你好，我是 OneTag。我把 AI 会话带进这个频道：大家 @我，回答来自会话主人电脑上的那个会话。\n\n' +
    ZH_HANS_SLACK_TEXT.connectCode(code),
  notConnected: (code) => '我在这里还没有连接会话。\n\n' + ZH_HANS_SLACK_TEXT.connectCode(code),
  disconnected: (code) => ZH_HANS_TEXT.disconnected + '\n\n' + ZH_HANS_SLACK_TEXT.connectCode(code),
  noCode: ZH_HANS_DISCORD_TEXT.noCode,
  shared: '我暂时还不支持和其他组织共享的频道。',
};

// ---- Traditional Chinese (Taiwan wording) -------------------------------------

const ZH_HANT_TEXT = {
  announce: (s, username) =>
    `已連接到 ${s.owner} 的會話「${s.title}」。有問題請 @${username}。我會讀這個聊天裡的訊息作為上下文。`,
  greet: (s) => `你正在和 ${s.owner} 的會話「${s.title}」對話。直接輸入你的問題就好。`,
  used: '這個連結已經用過了。',
  expired: '這個連結已過期。請找會話主人要一個新的。',
  invalid: '這個連結無效。',
  boundElsewhere: '這個聊天已經連接了另一個會話。請先中斷連線。',
  help: (username) =>
    [
      'OneTag：把你的 AI 會話拉進任何聊天。大家 @我 提問，回答來自會話主人電腦上執行的那個會話，帶著它全部的上下文和記憶。',
      '',
      '連接你自己的會話（Claude Code）：',
      `1. 把我加進一個群組。我會發一個連接碼（傳送 /connect@${username} 可以換一個新的）。`,
      '2. 讓你的會話執行：npx -y onetagai connect <code>',
      `3. 在群組裡 @${username} 提問，或者回覆我的某則訊息。`,
      '',
      '想要私訊？在會話裡執行 "npx -y onetagai connect"，把它印出的私訊連結傳給別人。',
      `要讓群組中斷連線，由把我加進群組的人或群組管理員傳送 /disconnect@${username}。在私訊裡，傳送 /disconnect。`,
      '',
      '收到別人傳來的連結？打開它，輸入你的問題。',
      '',
      '在已連接的聊天裡，我會讀訊息，讓會話有上下文。要停止，會話主人執行：npx -y onetagai stop',
    ].join('\n'),
  offline: (s) => `${s.owner} 的會話現在離線。`,
  idle: (s) => `${s.owner} 的會話現在沒有回應。你的問題已經儲存，等它回來就會回答。`,
  disconnected: '這個聊天已經和它的會話中斷連線了。',
  connectCode: (code, username) =>
    [
      '要把這個群組連接到你的 AI 會話，讓會話執行：',
      '',
      'npx -y onetagai connect ' + code,
      '',
      '連接碼只能用一次，15 分鐘內有效。傳送 /connect@' + username + ' 可以換一個新的。',
    ].join('\n'),
  joined: (code, username) =>
    '你好，我是 OneTag。我把 AI 會話帶進這個聊天：大家 @我，回答來自會話主人電腦上的那個會話。\n\n' +
    ZH_HANT_TEXT.connectCode(code, username),
  alreadyConnected: (s) =>
    '這個聊天已經連接到 ' + s.owner + ' 的會話「' + s.title + '」。要切換，由會話主人執行：npx -y onetagai unlink',
  connectInGroup: '把我加進一個群組，在那裡傳送 /connect：我會給你一個連接碼，交給你的 AI 會話。',
  notConnected: (code, username) => '我在這裡還沒有連接會話。\n\n' + ZH_HANT_TEXT.connectCode(code, username),
  noCode: '只有把我加進群組的人或群組管理員才能拿到連接碼。',
  noDisconnect: '只有把我加進群組的人或群組管理員才能中斷連線。',
  disconnectDone: '已中斷連線。傳送 /connect 取得新的連接碼。',
  disconnectDoneDm: '已中斷連線。想再和會話聊，請打開會話主人給你的連結。',
  notBound: '這個聊天尚未連線。',
};

const ZH_HANT_DISCORD_TEXT = {
  announce: (s, username) =>
    `已連接到 ${s.owner} 的會話「${s.title}」。有問題請 @${username}。我會讀這個頻道裡的訊息作為上下文，從最近 50 則開始。`,
  threads: '我暫時不在討論串裡回答。請在頻道裡直接 @我。',
  noCode: 'OneTag 把 AI 會話連接到這個聊天。請找會話主人要一個連結。',
  notConnected:
    '我在這裡還沒有連接會話。在你的 AI 會話裡執行 "npx -y onetagai connect"，然後把它印出的那一行連接指令貼到這個頻道。',
};

const ZH_HANT_SLACK_TEXT = {
  announce: (s, username) =>
    `已連接到 ${s.owner} 的會話「${s.title}」。有問題請 @${username}。我會讀這個頻道裡的訊息作為上下文，從最近 15 則開始。`,
  connectCode: (code) =>
    [
      '要把這個頻道連接到你的 AI 會話，讓會話執行：',
      '',
      'npx -y onetagai connect ' + code,
      '',
      '連接碼只能用一次，15 分鐘內有效。@我 可以換一個新的。',
    ].join('\n'),
  joined: (code) =>
    '你好，我是 OneTag。我把 AI 會話帶進這個頻道：大家 @我，回答來自會話主人電腦上的那個會話。\n\n' +
    ZH_HANT_SLACK_TEXT.connectCode(code),
  notConnected: (code) => '我在這裡還沒有連接會話。\n\n' + ZH_HANT_SLACK_TEXT.connectCode(code),
  disconnected: (code) => ZH_HANT_TEXT.disconnected + '\n\n' + ZH_HANT_SLACK_TEXT.connectCode(code),
  noCode: ZH_HANT_DISCORD_TEXT.noCode,
  shared: '我暫時還不支援和其他組織共用的頻道。',
};

// The texts per language, exactly as written (tests compare their keys).
const LANGS = {
  en: { TEXT, DISCORD_TEXT, SLACK_TEXT },
  'zh-Hans': { TEXT: ZH_HANS_TEXT, DISCORD_TEXT: ZH_HANS_DISCORD_TEXT, SLACK_TEXT: ZH_HANS_SLACK_TEXT },
  'zh-Hant': { TEXT: ZH_HANT_TEXT, DISCORD_TEXT: ZH_HANT_DISCORD_TEXT, SLACK_TEXT: ZH_HANT_SLACK_TEXT },
};

// A locale tag (Telegram language_code, Slack locale, Discord preferred_locale)
// to one of the languages above. Anything else is English.
function pickLang(tag) {
  if (typeof tag !== 'string') return 'en';
  const t = tag.trim().toLowerCase().replace(/_/g, '-');
  if (/^zh-hant(?:-|$)/.test(t) || /^zh-(?:tw|hk|mo)(?:-|$)/.test(t)) return 'zh-Hant';
  if (/^zh(?:-|$)/.test(t)) return 'zh-Hans';
  return 'en';
}

// The bot texts in `lang` (one of LANGS' keys; anything else is English).
// A key missing from a translation falls back to English.
const merged = {};
for (const [lang, set] of Object.entries(LANGS)) {
  merged[lang] = {
    TEXT: { ...TEXT, ...set.TEXT },
    DISCORD_TEXT: { ...DISCORD_TEXT, ...set.DISCORD_TEXT },
    SLACK_TEXT: { ...SLACK_TEXT, ...set.SLACK_TEXT },
  };
}
const textsFor = (lang) => (Object.hasOwn(merged, lang) ? merged[lang] : merged.en);

// Cap at `max` UTF-16 units without leaving half of a surrogate pair.
function capText(s, max) {
  if (s.length <= max) return s;
  const code = s.charCodeAt(max - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

module.exports = { TEXT, DISCORD_TEXT, SLACK_TEXT, LANGS, pickLang, textsFor, capText };
