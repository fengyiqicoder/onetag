'use strict';

// User-facing bot texts shared by the chat connectors, in English (verbatim
// from the plans), Simplified Chinese and Japanese. The default path
// everywhere: add the bot first, then connect.
const TEXT = {
  announce: (s, username) =>
    `Connected to ${s.owner}'s session "${s.title}". Just ask here: the session answers when a message is meant for it, and mentioning @${username} always works. I read messages in this chat for context. For mentions only, send /mentions@${username}.`,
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
  // The "mentions only" toggle; `back` is how to switch again.
  mentionsOnly: (back) =>
    `Mentions only: the session answers here only when someone mentions me or replies to me. To have it answer whenever a message is meant for it, send ${back}`,
  listening: (back) =>
    `Listening: the session looks at every message here and answers when one is meant for it. Mentioning me always works. For mentions only, send ${back}`,
  noMentions: 'Only the person who added me or a group admin can change this.',
};

// Discord texts that differ from Telegram's (the shared ones come from TEXT).
const DISCORD_TEXT = {
  announce: (s, username) =>
    `Connected to ${s.owner}'s session "${s.title}". Just ask here: the session answers when a message is meant for it, and mentioning @${username} always works. I read messages in this channel for context, starting with the last 50. For mentions only, send: @${username} mentions only`,
  threads: "I don't answer inside threads yet. Mention me in the channel itself.",
  noCode: "OneTag connects an AI session to this chat. Ask the session's owner for a link.",
  // Telegram's not-connected text points at /help, which Discord does not have.
  notConnected:
    'I\'m not connected to a session here yet. In your AI session run "npx -y onetagai connect", then paste the connect line it prints into this channel.',
  noMentions: 'Only a server admin can change this.',
};

// Slack texts. Slack has no /connect command: a mention gets a new code.
const SLACK_TEXT = {
  announce: (s, username) =>
    `Connected to ${s.owner}'s session "${s.title}". Just ask here: the session answers when a message is meant for it, and mentioning @${username} always works. I read messages in this channel for context, starting with the last 15. For mentions only, send: @${username} mentions only`,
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
  noMentions: 'Only the person who added me or a workspace admin can change this.',
};

// ---- Simplified Chinese -------------------------------------------------------

const ZH_HANS_TEXT = {
  announce: (s, username) =>
    `已连接到 ${s.owner} 的会话「${s.title}」。直接在这里提问就行：会话会判断消息是不是问它的，是就回答；@${username} 一定会得到回答。我会读这个聊天里的消息作为上下文。如果只想让它在被 @ 时回答，请发送 /mentions@${username}。`,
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
  mentionsOnly: (back) => `已改为只在被 @ 时回答：只有 @我 或回复我的消息，会话才会回答。想让它重新留意每条消息、是问它的就回答，发送 ${back}`,
  listening: (back) => `已改为留意每条消息：会话会看这里的每条消息，是问它的就回答。@我 一定会得到回答。只想在被 @ 时回答，发送 ${back}`,
  noMentions: '只有拉我进群的人或群管理员才能更改这个设置。',
};

const ZH_HANS_DISCORD_TEXT = {
  announce: (s, username) =>
    `已连接到 ${s.owner} 的会话「${s.title}」。直接在这里提问就行：会话会判断消息是不是问它的，是就回答；@${username} 一定会得到回答。我会读这个频道里的消息作为上下文，从最近 50 条开始。如果只想让它在被 @ 时回答，请发送：@${username} mentions only`,
  threads: '我暂时不在子区里回答。请在频道里直接 @我。',
  noCode: 'OneTag 把 AI 会话连接到这个聊天。请找会话主人要一个链接。',
  notConnected:
    '我在这里还没有连接会话。在你的 AI 会话里运行 "npx -y onetagai connect"，然后把它打印出的那一行连接指令粘贴到这个频道。',
  noMentions: '只有服务器管理员才能更改这个设置。',
};

const ZH_HANS_SLACK_TEXT = {
  announce: (s, username) =>
    `已连接到 ${s.owner} 的会话「${s.title}」。直接在这里提问就行：会话会判断消息是不是问它的，是就回答；@${username} 一定会得到回答。我会读这个频道里的消息作为上下文，从最近 15 条开始。如果只想让它在被 @ 时回答，请发送：@${username} mentions only`,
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
  noMentions: '只有把我加进来的人或工作区管理员才能更改这个设置。',
};

// ---- Japanese -----------------------------------------------------------------

const JA_TEXT = {
  announce: (s, username) =>
    `${s.owner}のセッション「${s.title}」に接続しました。ここでそのまま質問してください。セッション宛てのメッセージにはセッションが答え、@${username} へのメンションには必ず答えます。文脈のためこのチャットのメッセージを読みます。メンションのみにしたい場合は /mentions@${username} を送信してください。`,
  greet: (s) => `${s.owner}のセッション「${s.title}」と話しています。質問をそのまま入力してください。`,
  used: 'このリンクはすでに使用されています。',
  expired: 'このリンクは期限切れです。所有者に新しいリンクを頼んでください。',
  invalid: 'このリンクは有効ではありません。',
  boundElsewhere: 'このチャットはすでに別のセッションに接続されています。先に切断してください。',
  help: (username) =>
    [
      'OneTagはAIセッションをチャットに接続します。みんなが私にメンションすると、所有者のコンピューターで動いているセッションが、その文脈と記憶すべてを使って答えます。',
      '',
      '自分のセッションを接続する（Claude Code）：',
      `1. 私をグループに追加してください。接続コードを投稿します（新しいコードは /connect@${username} を送信）。`,
      '2. セッションに次を実行させてください：npx -y onetagai connect <code>',
      `3. グループで @${username} にメンションして質問するか、私のメッセージに返信してください。`,
      '',
      'ダイレクトチャットがいいですか？セッションで "npx -y onetagai connect" を実行し、表示されるダイレクトリンクを誰かに送ってください。',
      `グループを切断するには、私を追加した人かグループ管理者が /disconnect@${username} を送信します。ダイレクトチャットでは /disconnect を送信してください。`,
      '',
      '誰かからリンクをもらいましたか？開いて質問を入力してください。',
      '',
      '接続されたチャットのメッセージを読み、セッションが文脈を持てるようにします。止めるには所有者が次を実行してください：npx -y onetagai stop',
    ].join('\n'),
  offline: (s) => `${s.owner}のセッションは現在オフラインです。`,
  idle: (s) => `${s.owner}のセッションは現在応答していません。質問は保存され、戻り次第回答されます。`,
  disconnected: 'このチャットはセッションから切断されました。',
  connectCode: (code, username) =>
    [
      'このグループをAIセッションに接続するには、セッションに次を実行させてください：',
      '',
      'npx -y onetagai connect ' + code,
      '',
      'コードは1回限り、15分間有効です。新しいコードは /connect@' + username + ' を送信してください。',
    ].join('\n'),
  joined: (code, username) =>
    'こんにちは、OneTagです。AIセッションをこのチャットに持ち込みます：みんなが私にメンションすると、所有者のコンピューター上のセッションが答えます。\n\n' +
    JA_TEXT.connectCode(code, username),
  alreadyConnected: (s) =>
    'このチャットはすでに ' + s.owner + ' のセッション「' + s.title + '」に接続されています。切り替えるには所有者が次を実行してください：npx -y onetagai unlink',
  connectInGroup: '私をグループに追加して、そこで /connect を送信してください。AIセッション用のコードをお渡しします。',
  notConnected: (code, username) => 'ここではまだセッションに接続されていません。\n\n' + JA_TEXT.connectCode(code, username),
  noCode: '私を追加した人かグループ管理者だけが接続コードを取得できます。',
  noDisconnect: '私を追加した人かグループ管理者だけが切断できます。',
  disconnectDone: '切断しました。新しいコードは /connect を送信してください。',
  disconnectDoneDm: '切断しました。再びセッションと話すには、セッション所有者からのリンクを開いてください。',
  notBound: 'このチャットは接続されていません。',
  mentionsOnly: (back) =>
    `メンションのみ：誰かが私にメンションするか返信したときだけ、セッションはここで答えます。セッション宛てのメッセージに答えるようにするには、${back} を送信してください`,
  listening: (back) =>
    `リスニング中：セッションはここのすべてのメッセージを見て、宛てられたものに答えます。私へのメンションには必ず答えます。メンションのみにするには、${back} を送信してください`,
  noMentions: '私を追加した人かグループ管理者だけがこれを変更できます。',
};

const JA_DISCORD_TEXT = {
  announce: (s, username) =>
    `${s.owner}のセッション「${s.title}」に接続しました。ここでそのまま質問してください。セッション宛てのメッセージにはセッションが答え、@${username} へのメンションには必ず答えます。文脈のためこのチャンネルのメッセージを、直近50件から読みます。メンションのみにしたい場合は次を送信してください：@${username} mentions only`,
  threads: 'スレッド内ではまだ回答しません。チャンネル自体でメンションしてください。',
  noCode: 'OneTagはAIセッションをこのチャットに接続します。セッションの所有者にリンクを頼んでください。',
  notConnected:
    'ここではまだセッションに接続されていません。AIセッションで "npx -y onetagai connect" を実行し、表示される接続行をこのチャンネルに貼り付けてください。',
  noMentions: 'サーバー管理者だけがこれを変更できます。',
};

const JA_SLACK_TEXT = {
  announce: (s, username) =>
    `${s.owner}のセッション「${s.title}」に接続しました。ここでそのまま質問してください。セッション宛てのメッセージにはセッションが答え、@${username} へのメンションには必ず答えます。文脈のためこのチャンネルのメッセージを、直近15件から読みます。メンションのみにしたい場合は次を送信してください：@${username} mentions only`,
  connectCode: (code) =>
    [
      'このチャンネルをAIセッションに接続するには、セッションに次を実行させてください：',
      '',
      'npx -y onetagai connect ' + code,
      '',
      'コードは1回限り、15分間有効です。新しいコードは私にメンションしてください。',
    ].join('\n'),
  joined: (code) =>
    'こんにちは、OneTagです。AIセッションをこのチャンネルに持ち込みます：みんなが私にメンションすると、所有者のコンピューター上のセッションが答えます。\n\n' +
    JA_SLACK_TEXT.connectCode(code),
  notConnected: (code) => 'ここではまだセッションに接続されていません。\n\n' + JA_SLACK_TEXT.connectCode(code),
  disconnected: (code) => JA_TEXT.disconnected + '\n\n' + JA_SLACK_TEXT.connectCode(code),
  noCode: JA_DISCORD_TEXT.noCode,
  shared: '他の組織と共有されたチャンネルではまだ動作しません。',
  noMentions: '私を追加した人かワークスペース管理者だけがこれを変更できます。',
};

// The texts per language, exactly as written (tests compare their keys).
const LANGS = {
  en: { TEXT, DISCORD_TEXT, SLACK_TEXT },
  'zh-Hans': { TEXT: ZH_HANS_TEXT, DISCORD_TEXT: ZH_HANS_DISCORD_TEXT, SLACK_TEXT: ZH_HANS_SLACK_TEXT },
  ja: { TEXT: JA_TEXT, DISCORD_TEXT: JA_DISCORD_TEXT, SLACK_TEXT: JA_SLACK_TEXT },
};

// A locale tag (Telegram language_code, Slack locale, Discord preferred_locale)
// to one of the languages above. Anything else is English.
function pickLang(tag) {
  if (typeof tag !== 'string') return 'en';
  const t = tag.trim().toLowerCase().replace(/_/g, '-');
  if (/^zh(?:-|$)/.test(t)) return 'zh-Hans';
  if (/^ja(?:-|$)/.test(t)) return 'ja';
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
