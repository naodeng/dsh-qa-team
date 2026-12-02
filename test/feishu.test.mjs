import assert from 'node:assert/strict';
import test from 'node:test';

import { PRIVATE_TEXT, createChannels } from '../lib/channels.mjs';
import { catalog } from '../lib/apps.mjs';
import * as feishu from '../lib/channels/feishu.mjs';
import { MARKDOWN, TEXT_LIMIT, backoffDelay, createConnector, decodeFrame, encodeFrame, kind, links, normalizeEvent } from '../lib/channels/feishu.mjs';

const APP_ID = 'cli_a1b2c3d4e5f60718';
const LARK_APP = 'cli_f0e1d2c3b4a59687';
const SECRET = 'sEcReT-feishu-app-secret-do-not-leak';
const TICKET = 'tIcKeT-short-lived-do-not-leak';
const BOT = 'ou_bot00000000000000000000000000001';
const KADA = 'ou_kada0000000000000000000000000001';
const MAY = 'ou_may00000000000000000000000000001';
const FEISHU = 'http://feishu.test';
const LARK = 'http://lark.test';

const enc = new TextEncoder();
const dec = new TextDecoder();
const flush = async (n = 12) => {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r));
};
const reply = (status, body, headers = {}) => ({ status, headers: new Headers(headers), text: async () => (body == null ? '' : JSON.stringify(body)) });

/** Timers that only move when the test says so. */
function fakeClock() {
  let now = 1_700_000_000_000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms = 0) {
      const id = nextId++;
      timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    async tick(ms = 0) {
      const end = now + ms;
      for (;;) {
        let id = null;
        let t = null;
        for (const [k, v] of timers) if (v.at <= end && (!t || v.at < t.at)) [id, t] = [k, v];
        if (!t) break;
        timers.delete(id);
        now = t.at;
        t.fn();
        await flush();
      }
      now = end;
      await flush();
    },
    delays: () => [...timers.values()].map((v) => v.at - now).sort((a, b) => a - b),
  };
}

/**
 * The Open API and the long-connection endpoint of Feishu and Lark. `apps`
 * says which App IDs each platform knows; `routes` overrides an answer:
 * {'GET /open-apis/bot/v3/info': (call) => reply(...)}.
 */
function fakePlatform({ apps = { feishu: { [APP_ID]: SECRET }, lark: {} }, routes = {} } = {}) {
  const calls = [];
  const tokens = new Set();
  let n = 0;
  const p = { calls, tokens, apps, routes };
  p.of = (method, path) => calls.filter((c) => c.method === method && (typeof path === 'string' ? c.path === path : path.test(c.path)));
  p.fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const base = u.origin === LARK ? 'lark' : 'feishu';
    const call = { base, method: init.method ?? 'GET', path: u.pathname, search: u.search, body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers?.authorization ?? '' };
    calls.push(call);
    const key = `${call.method} ${call.path}`;
    for (const [k, fn] of Object.entries(routes)) {
      const [m, path] = k.split(' ');
      if (m === call.method && (path === call.path || (path.endsWith('*') && call.path.startsWith(path.slice(0, -1))))) {
        const r = await fn(call, p);
        if (r) return r;
      }
    }
    const known = apps[base] ?? {};
    if (key === 'POST /open-apis/auth/v3/tenant_access_token/internal') {
      if (!(call.body.app_id in known)) return reply(200, { code: 10014, msg: 'app id not exists' });
      if (known[call.body.app_id] !== call.body.app_secret) return reply(200, { code: 10015, msg: 'wrong app secret' });
      const token = `t-${base}-${(n += 1)}-token-value`;
      tokens.add(token);
      return reply(200, { code: 0, msg: 'ok', tenant_access_token: token, expire: 7200 });
    }
    if (key === 'POST /callback/ws/endpoint') {
      if (known[call.body.AppID] !== call.body.AppSecret) return reply(200, { code: 1000040345, msg: 'app_id or app_secret is invalid', data: { URL: '' } });
      return reply(200, { code: 0, msg: 'ok', data: { URL: `wss://${base}.ws.test/ws/v2?device_id=dev1&service_id=77&ticket=${TICKET}`, ClientConfig: { PingInterval: 120, ReconnectCount: -1, ReconnectInterval: 120, ReconnectNonce: 30 } } });
    }
    if (!tokens.has(call.auth.replace(/^Bearer /, ''))) return reply(400, { code: 99991663, msg: 'Invalid access token for authorization.' });
    if (key === 'GET /open-apis/bot/v3/info') return reply(200, { code: 0, msg: 'ok', bot: { activate_status: 2, app_name: 'Acme Team', open_id: BOT } });
    if (/^GET \/open-apis\/contact\/v3\/users\//.test(key)) {
      const id = decodeURIComponent(call.path.split('/').pop());
      return reply(200, { code: 0, data: { user: { open_id: id, name: id === MAY ? 'May' : 'Kada Liao' } } });
    }
    if (/^GET \/open-apis\/im\/v1\/chats\//.test(key)) return reply(200, { code: 0, data: { name: 'Launch room' } });
    if (key === 'POST /open-apis/im/v1/messages' || /^POST \/open-apis\/im\/v1\/messages\/[^/]+\/reply$/.test(key)) return reply(200, { code: 0, data: { message_id: `om_sent${(n += 1)}` } });
    if (/\/reactions$/.test(call.path) && call.method === 'POST') return reply(200, { code: 0, data: { reaction_id: `react${(n += 1)}` } });
    if (/\/reactions\//.test(call.path) && call.method === 'DELETE') return reply(200, { code: 0, data: {} });
    return reply(404, { code: 404, msg: 'not found' });
  };
  return p;
}

/** WebSockets that the test opens, feeds and drops by hand. */
function socketKit() {
  const sockets = [];
  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.listeners = {};
      this.closedWith = null;
      sockets.push(this);
    }
    addEventListener(type, fn) {
      (this.listeners[type] ??= []).push(fn);
    }
    emit(type, ev) {
      for (const fn of this.listeners[type] ?? []) fn(ev);
    }
    send(bytes) {
      const f = decodeFrame(bytes);
      this.sent.push(f);
      // Feishu answers every ping with a pong.
      if (this.autoPong !== false && f.method === 0 && f.headers[0]?.value === 'ping') queueMicrotask(() => this.push({ SeqID: 0, LogID: 0, service: f.service, method: 0, headers: [{ key: 'type', value: 'pong' }] }));
    }
    close(code = 1000) {
      this.closedWith = code;
      this.emit('close', { code, reason: '' });
    }
    open() {
      this.emit('open', {});
    }
    /** A frame from Feishu. */
    push(frame) {
      const bytes = encodeFrame(frame);
      this.emit('message', { data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
    }
    drop(code = 1006) {
      this.emit('close', { code, reason: '' });
    }
    acks() {
      return this.sent.filter((f) => f.method === 1);
    }
    pings() {
      return this.sent.filter((f) => f.method === 0);
    }
  }
  return { sockets, FakeSocket };
}

function harness({ platform = fakePlatform(), appId = APP_ID, secret = SECRET, socketKit: kit = socketKit(), ...opts } = {}) {
  const clock = fakeClock();
  const { sockets, FakeSocket } = kit;
  const h = { clock, sockets, platform, statuses: [], messages: [], logs: [] };
  h.c = createConnector({
    token: secret,
    values: { appId, appSecret: secret },
    onMessage: (m) => h.messages.push(m),
    onStatus: (s) => h.statuses.push(s),
    log: (line) => h.logs.push(line),
    fetchImpl: platform.fetchImpl,
    WebSocketImpl: FakeSocket,
    apiBase: FEISHU,
    larkApiBase: LARK,
    setTimeoutImpl: clock.setTimeout,
    clearTimeoutImpl: clock.clearTimeout,
    random: () => 0.5,
    now: clock.now,
    ...opts,
  });
  h.last = () => sockets.at(-1);
  h.states = () => h.statuses.map((s) => s.state);
  return h;
}

/** Start and open the first socket; resolves with the account. */
async function online(h) {
  const started = h.c.start();
  await flush();
  h.last().open();
  await flush();
  return started;
}

let seq = 0;
function eventFrame(data, { sum, seqNo, msgId } = {}) {
  seq += 1;
  return {
    SeqID: BigInt(seq),
    LogID: 9007199254740993n + BigInt(seq),
    service: 77,
    method: 1,
    headers: [
      { key: 'type', value: 'event' },
      { key: 'message_id', value: msgId ?? `frame-${seq}` },
      { key: 'sum', value: String(sum ?? 1) },
      { key: 'seq', value: String(seqNo ?? 0) },
      { key: 'trace_id', value: `trace-${seq}` },
    ],
    payload: enc.encode(JSON.stringify(data)),
  };
}
let msgN = 0;
function receive({ chatId = 'oc_dm_kada', chatType = 'p2p', text = 'hello', type = 'text', content, mentions, from = KADA, senderType = 'user', id, time, parent, root, thread } = {}) {
  msgN += 1;
  const created = String(time ?? 1_700_000_000_000 + msgN);
  return {
    schema: '2.0',
    header: { event_id: `ev-${msgN}`, event_type: 'im.message.receive_v1', create_time: created, token: '', app_id: APP_ID, tenant_key: 'tenant1' },
    event: {
      sender: { sender_id: { open_id: from, union_id: 'on_1', user_id: 'u1' }, sender_type: senderType, tenant_key: 'tenant1' },
      message: {
        message_id: id ?? `om_in${msgN}`,
        ...(root ? { root_id: root } : {}),
        ...(parent ? { parent_id: parent } : {}),
        create_time: created,
        chat_id: chatId,
        ...(thread ? { thread_id: thread } : {}),
        chat_type: chatType,
        message_type: type,
        content: content ?? JSON.stringify({ text }),
        ...(mentions ? { mentions } : {}),
      },
    },
  };
}
const mention = (n, openId, name, type = 'user') => ({ key: `@_user_${n}`, id: { open_id: openId, union_id: 'on', user_id: 'u' }, mentioned_type: type, name, tenant_key: 'tenant1' });

/** Nothing the connector reported or threw carries the App Secret, a tenant token or the connection ticket. */
function assertNoSecrets(h, ...extra) {
  const seen = JSON.stringify([h.statuses, h.logs, ...extra.map((e) => (e instanceof Error ? e.message : e))]);
  assert.equal(seen.includes(SECRET), false, 'the App Secret leaked');
  assert.equal(seen.includes(TICKET), false, 'the connection ticket leaked');
  assert.equal(/t-(feishu|lark)-\d+-token-value/.test(seen), false, 'a tenant token leaked');
}

// --- module ---------------------------------------------------------------------------

test('module contract: kind, limit, Markdown, and the AppLink to the bot chat', () => {
  assert.equal(kind, 'feishu');
  assert.equal(TEXT_LIMIT, 4000);
  assert.equal(MARKDOWN, true);
  assert.deepEqual(links({ values: { appId: APP_ID, appSecret: SECRET } }), { link: `https://applink.feishu.cn/client/bot/open?appId=${APP_ID}` });
  assert.deepEqual(links({ values: { appId: 'not an id' } }), {});
  assert.deepEqual(links({}), {});
  assert.equal(backoffDelay(0, () => 0.5), 1000);
  assert.equal(backoffDelay(10, () => 0.5), 60_000);
});

test('frames: the protobuf round-trips, 64-bit ids exactly, unknown fields skipped', () => {
  const f = { SeqID: 18446744073709551000n, LogID: 9007199254740993n, service: -2, method: 1, headers: [{ key: 'type', value: 'event' }, { key: 'sum', value: '1' }], payloadEncoding: 'gzip', payloadType: 'json', payload: enc.encode('{"x":"中文"}'), LogIDNew: 'L1' };
  const back = decodeFrame(encodeFrame(f));
  assert.equal(back.SeqID, f.SeqID);
  assert.equal(back.LogID, f.LogID);
  assert.equal(back.service, -2);
  assert.equal(back.method, 1);
  assert.deepEqual(back.headers, f.headers);
  assert.equal(dec.decode(back.payload), '{"x":"中文"}');
  assert.equal(back.payloadEncoding, 'gzip');
  assert.equal(back.LogIDNew, 'L1');
  // field 15 (varint) and field 16 (bytes) from a newer server are skipped
  const extra = Uint8Array.from([...encodeFrame({ SeqID: 1, LogID: 2, service: 3, method: 0 }), 15 << 3, 0x96, 0x01, (16 << 3) | 2, 0x02, 0x01, 0x02]);
  assert.equal(decodeFrame(extra).service, 3);
  assert.throws(() => decodeFrame(Uint8Array.from([(8 << 3) | 2, 0x05, 0x01])), /truncated/);
});

test('frames: defaults, binary input, fixed-width unknown fields, malformed values and nested unknown fields', () => {
  assert.deepEqual(decodeFrame(encodeFrame({})), { SeqID: 0n, LogID: 0n, service: 0, method: 0, headers: [] });
  const buffer = encodeFrame({ payload: 'plain text' }).buffer;
  assert.equal(dec.decode(decodeFrame(buffer).payload), 'plain text');

  const header = Uint8Array.from([0x18, 0x01, 0x19, ...Array(8).fill(0), 0x1d, 1, 2, 3, 4]);
  const frame = Uint8Array.from([0x2a, header.length, ...header, 0x51, ...Array(8).fill(0), 0x5d, 1, 2, 3, 4]);
  assert.deepEqual(decodeFrame(frame).headers, [{ key: '', value: '' }]);
  assert.throws(() => decodeFrame(Uint8Array.from(Array(10).fill(0x80))), /malformed varint/);
  assert.throws(() => decodeFrame(Uint8Array.from([0x53])), /unknown wire type/);
  assert.throws(() => decodeFrame(Uint8Array.from([0x51, 0])), /truncated/);
  assert.throws(() => decodeFrame(Uint8Array.from([0x5d, 0])), /truncated/);
  assert.throws(() => decodeFrame(Uint8Array.from([0x2a, 1, 0x1b])), /unknown wire type/);
});

test('normalizeEvent: direct and group text, mentions resolved, other types and senders ignored', () => {
  const dm = normalizeEvent(receive({ text: 'plan the launch', id: 'om_1', time: 1_700_000_000_123 }).event, { botOpenId: BOT });
  assert.deepEqual(dm, { chatId: 'oc_dm_kada', messageId: 'om_1', order: '1700000000123', userId: KADA, text: 'plan the launch', isDirect: true, mentioned: true });

  const group = (text, mentions, extra = {}) => normalizeEvent(receive({ chatId: 'oc_grp', chatType: 'group', text, mentions, ...extra }).event, { botOpenId: BOT, sentIds: new Set(['om_bot_said']) });
  assert.deepEqual(
    [group('@_user_1 plan it', [mention(1, BOT, 'Acme Team', 'bot')]), group('hey @_user_1, ask @_user_2 to review', [mention(1, BOT, 'Acme Team', 'bot'), mention(2, MAY, 'May')]), group('@_user_1，帮我看看', [mention(1, BOT, 'Acme', 'bot')])].map((m) => [m.text, m.isDirect, m.mentioned]),
    [
      ['plan it', false, true],
      ['hey, ask @May to review', false, true],
      ['帮我看看', false, true],
    ],
  );
  assert.equal(group('@_user_1 not for us', [mention(1, MAY, 'May')]).mentioned, false);
  assert.equal(group('@_user_1 @forge fix it', [mention(1, BOT, 'Acme Team', 'bot')]).text, '@forge fix it', 'a typed @handle stays for routing');
  assert.equal(group('and the docs', undefined, { parent: 'om_bot_said' }).mentioned, true, 'a reply to the bot addresses it');
  assert.equal(group('@_all standup', []).text, '@all standup');
  // no open_id known yet: a bot mention counts
  assert.equal(normalizeEvent(receive({ chatType: 'group', text: '@_user_1 hi', mentions: [mention(1, BOT, 'Acme', 'bot')] }).event).mentioned, true);

  const post = normalizeEvent(
    receive({
      type: 'post',
      content: JSON.stringify({
        title: 'Launch',
        content: [
          [{ tag: 'at', user_id: '@_user_1', user_name: 'Acme' }, { tag: 'text', text: ' see ' }, { tag: 'a', text: 'the doc', href: 'https://example.com/d' }],
          [{ tag: 'img', image_key: 'img_1' }],
          [{ tag: 'code_block', language: 'JS', text: 'run()' }],
        ],
      }),
      mentions: [mention(1, BOT, 'Acme', 'bot')],
    }).event,
    { botOpenId: BOT },
  );
  assert.equal(post.text, 'Launch\nsee the doc (https://example.com/d)\n[image]\n\n```js\nrun()\n```', 'an image reads as [image] where it was');
  assert.deepEqual(post.images, ['img_1'], 'and its key comes along');
  const localized = normalizeEvent(receive({ type: 'post', content: JSON.stringify({ zh_cn: { title: '', content: [[{ tag: 'text', text: '你好' }]] } }) }).event, { botOpenId: BOT });
  assert.equal(localized.text, '你好');

  assert.equal('threadId' in dm, false, 'a message that answers nothing has no threadId');
  assert.equal('images' in dm, false, 'a message without images has none');
  assert.equal(normalizeEvent(receive({ senderType: 'app' }).event, { botOpenId: BOT }), null);
  assert.equal(normalizeEvent(receive({ from: BOT }).event, { botOpenId: BOT }), null);
  assert.equal(normalizeEvent(receive({ text: '@_user_1', mentions: [mention(1, BOT, 'Acme', 'bot')] }).event, { botOpenId: BOT }), null, 'nothing left to read');
  assert.equal(normalizeEvent(receive({ content: '{broken' }).event, { botOpenId: BOT }), null);
});

test('normalizeEvent: validates envelopes and reads all post elements and locale shapes', () => {
  const base = receive({ chatType: 'group', text: 'hello' }).event;
  const make = (message) => normalizeEvent({ ...base, message }, { botOpenId: BOT });
  assert.equal(normalizeEvent(null), null);
  assert.equal(normalizeEvent({ message: base.message }), null, 'a sender is required');
  assert.equal(make({}), null, 'a message and user sender are required');
  assert.equal(normalizeEvent({ ...base, sender: null }), null);
  assert.equal(normalizeEvent({ ...base, sender: { ...base.sender, sender_type: 'app' } }), null);
  assert.equal(normalizeEvent({ ...base, sender: { ...base.sender, sender_id: {} } }), null);
  assert.equal(make({ ...base.message, chat_id: '' }), null);
  assert.equal(make({ ...base.message, message_id: '' }), null);
  assert.equal(normalizeEvent({ ...base, sender: { ...base.sender, sender_id: { open_id: BOT } } }, { botOpenId: BOT }), null);
  assert.equal(make({ ...base.message, content: '{bad json' }), null);
  assert.equal(make({ ...base.message, message_type: 'unknown' }), null);
  assert.equal(make({ ...base.message, message_type: 'text', content: { text: '  @_user_1,\n\n\ncheck it  ' }, mentions: [mention(1, MAY, '')], create_time: 'x', parent_id: 'om_sent1' }).text, 'check it', 'an unnamed mention is removed and empty lines close up');

  const post = (content, mentions = []) => make({ ...base.message, message_type: 'post', content, mentions, create_time: 'not-numeric', chat_type: 'group' });
  const rich = post({
    title: '  Release  ',
    content: [
      [{ tag: 'a', text: 'plain link' }, { tag: 'a', href: 'https://a.test' }, { tag: 'a', text: 'https://b.test', href: 'https://b.test' }, { tag: 'a', text: 'doc', href: 'https://c.test' }],
      [{ tag: 'at', user_id: '@_user_1', user_name: 'Guest' }, { tag: 'at', user_id: '@_user_2' }, { tag: 'at', user_id: '@_all' }],
      [{ tag: 'emotion', emoji_type: 'SMILE' }, { tag: 'emotion' }, { tag: 'hr' }, { tag: 'video', text: 'ignored' }, { tag: 'img', image_key: 'bad/path' }],
      'not an array',
    ],
  }, [null, mention(1, MAY, 'May')]);
  assert.equal(rich.text, 'Release\nplain linkhttps://a.testhttps://b.testdoc (https://c.test)\n@May @all\n[SMILE]\n---\n[image]');
  assert.equal(rich.mentioned, false);
  assert.equal('order' in rich, false);
  assert.equal('images' in rich, false);

  const en = post({ en_us: { title: 'English', content: [[{ tag: 'text', text: 'body' }]] } });
  assert.equal(en.text, 'English\nbody');
  const ja = post({ ja_jp: { content: [[{ tag: 'md', text: '日本語' }]] } });
  assert.equal(ja.text, '日本語');
  const anyLocale = post({ other: { title: 'Fallback', content: [[{ tag: 'text', text: 'locale' }]] } });
  assert.equal(anyLocale.text, 'Fallback\nlocale');
  assert.equal(post({ title: 1, content: [null, { text: 'ignored' }] }), null);

  const objectContent = { ...base.message, message_type: 'text', content: { text: 'hello @_user_1,\n\n\nworld' }, mentions: [mention(1, BOT, 'Bot', 'bot')], create_time: 'x' };
  assert.deepEqual(make(objectContent), {
    chatId: base.message.chat_id,
    messageId: base.message.message_id,
    userId: KADA,
    text: 'hello,\n\nworld',
    isDirect: false,
    mentioned: true,
  });

  const unlistedMention = make({ ...base.message, message_type: 'text', content: { text: 'hello @_user_9 world' }, mentions: null });
  assert.equal(unlistedMention.text, 'hello world', 'a missing mentions list removes an unknown placeholder safely');
  const noKnownBot = normalizeEvent(receive({ chatType: 'group', text: 'hello @_user_1', mentions: [mention(1, MAY, 'May', 'user')] }).event);
  assert.equal(noKnownBot.text, 'hello @May');
  assert.equal(noKnownBot.mentioned, false, 'without a known bot id, a user mention does not count as a bot mention');
  const topic = make({ ...base.message, message_type: 'text', content: { text: 'inside' }, thread_id: 'thread-root' });
  assert.equal(topic.threadId, base.message.message_id, 'a topic opener names itself as the thread root');
});

test('normalizeEvent reads sparse links and code blocks and drops posts without readable content', () => {
  const value = {
    title: '  Links  ',
    content: [[
      { tag: 'a', text: 'same', href: 'same' },
      { tag: 'a', text: '', href: 'https://href-only.test' },
      { tag: 'a', text: 'plain', href: 7 },
      { tag: 'code_block', text: 'run()' },
      { tag: 'at' },
      { tag: 'emotion' },
      { tag: 'unknown', text: 'not readable' },
    ]],
  };
  const post = normalizeEvent(receive({ type: 'post', content: JSON.stringify(value) }).event, { botOpenId: BOT });
  assert.match(post.text, /^Links\nsamehttps:\/\/href-only\.testplain/);
  assert.match(post.text, /```\nrun\(\)\n```/);
  assert.doesNotMatch(post.text, /not readable|\[undefined\]/);
  assert.equal(normalizeEvent(receive({ type: 'post', content: 'null' }).event, { botOpenId: BOT }), null);

  const mentionedPost = receive({ type: 'post', content: JSON.stringify({ content: [[{ tag: 'at', user_id: '@_user_8', user_name: 'Fallback name' }]] }), mentions: [{ key: '@_user_8' }] });
  assert.equal(normalizeEvent(mentionedPost.event, { botOpenId: BOT }).text, '@Fallback name');
  const noText = receive({ content: '{}' });
  assert.equal(normalizeEvent(noText.event, { botOpenId: BOT }), null, 'a text message without readable content is ignored');
  const noCreatedAt = receive({ text: 'still readable' });
  delete noCreatedAt.event.message.create_time;
  assert.equal('order' in normalizeEvent(noCreatedAt.event, { botOpenId: BOT }), false, 'messages without a creation time have no ordering key');
});

test('normalizeEvent: images read as [image] where they are, with their keys; an image alone is a message', () => {
  const image = normalizeEvent(receive({ type: 'image', content: JSON.stringify({ image_key: 'img_v2_abc-123' }), id: 'om_pic' }).event, { botOpenId: BOT });
  assert.equal(image.text, '[image]');
  assert.deepEqual(image.images, ['img_v2_abc-123']);
  const post = (content) => normalizeEvent(receive({ type: 'post', content: JSON.stringify(content) }).event, { botOpenId: BOT });
  const mixed = post({ zh_cn: { title: '', content: [[{ tag: 'text', text: 'before ' }, { tag: 'img', image_key: 'img_a' }, { tag: 'text', text: ' after' }], [{ tag: 'img', image_key: 'img_b' }], [{ tag: 'img', image_key: 'img_a' }]] } });
  assert.equal(mixed.text, 'before [image] after\n[image]\n[image]');
  assert.deepEqual(mixed.images, ['img_a', 'img_b'], 'each image once, in order');
  const only = post({ title: '', content: [[{ tag: 'img', image_key: 'img_only' }]] });
  assert.equal(only.text, '[image]', 'a post of images alone is not dropped');
  assert.deepEqual(only.images, ['img_only']);
  const many = post({ title: 'shots', content: Array.from({ length: 12 }, (_, i) => [{ tag: 'img', image_key: `img_${i}` }]) });
  assert.equal(many.images.length, 10, 'at most ten');
  assert.equal((many.text.match(/\[image\]/g) ?? []).length, 12, 'every one keeps its place');
  const odd = post({ title: '', content: [[{ tag: 'img', image_key: '../../x' }, { tag: 'img' }]] });
  assert.equal(odd.text, '[image][image]');
  assert.equal('images' in odd, false, 'a key that is no image key is not kept');
  // Images of other messages (a quoted one, a topic, a forward) stay placeholders.
  const apiPost = { msg_type: 'post', body: { content: JSON.stringify({ title: '', content: [[{ tag: 'text', text: 'see ' }, { tag: 'img', image_key: 'img_q' }]] }) } };
  assert.equal(feishu.messageText(apiPost), 'see [image]');
});

test('normalizeEvent: threadId is the root message of a reply chain or topic, never the topic id', () => {
  const at = [mention(1, BOT, 'Acme Team', 'bot')];
  const t = (extra) => normalizeEvent(receive({ chatId: 'oc_grp', chatType: 'group', text: '@_user_1 go', mentions: at, ...extra }).event, { botOpenId: BOT })?.threadId;
  assert.equal(t({ id: 'om_top' }), undefined, 'a top-level message');
  assert.equal(t({ id: 'om_r2', root: 'om_top', parent: 'om_bot1' }), 'om_top', 'a reply chain: its root, not the message it answers');
  assert.equal(t({ id: 'om_t2', root: 'om_top', parent: 'om_top', thread: 'omt_1' }), 'om_top', 'a reply in a topic: the same root');
  assert.equal(t({ id: 'om_topic', thread: 'omt_2', chatType: 'topic_group' }), 'om_topic', 'the first message of a topic is its own root');
  assert.equal(t({ id: 'om_p', parent: 'om_q' }), 'om_q', 'a parent without a root names the root');
  const dmReply = normalizeEvent(receive({ text: 'about that', root: 'om_dm_first', parent: 'om_dm_first' }).event, { botOpenId: BOT });
  assert.equal(dmReply.threadId, 'om_dm_first', 'a reply chain in a DM too');
});

// --- connecting -----------------------------------------------------------------------

test('start: App ID checked on Feishu without the secret, token, long connection, bot info; pings with the service id', async () => {
  const h = harness();
  const me = await online(h);
  assert.deepEqual(me, { id: APP_ID, username: 'Acme Team', name: 'Acme Team' });
  const tokenCalls = h.platform.of('POST', '/open-apis/auth/v3/tenant_access_token/internal');
  assert.equal(tokenCalls.length, 2);
  assert.notEqual(tokenCalls[0].body.app_secret, SECRET, 'the first look-up carries no secret');
  assert.equal(tokenCalls[1].body.app_secret, SECRET);
  assert.ok(h.platform.calls.every((c) => c.base === 'feishu'), 'nothing went to Lark');
  assert.deepEqual(h.platform.of('POST', '/callback/ws/endpoint')[0].body, { AppID: APP_ID, AppSecret: SECRET });
  assert.match(h.last().url, /^wss:\/\/feishu\.ws\.test\/ws\/v2\?/);
  assert.match(h.platform.of('GET', '/open-apis/bot/v3/info')[0].auth, /^Bearer t-feishu-/);
  const ping = h.last().pings()[0];
  assert.deepEqual([ping.service, ping.method, ping.headers], [77, 0, [{ key: 'type', value: 'ping' }]]);
  assert.deepEqual(h.states(), ['connecting', 'connected']);
  // the next ping follows the interval from ClientConfig (120 s)
  await h.clock.tick(119_000);
  assert.equal(h.last().pings().length, 1);
  h.last().push({ SeqID: 0, LogID: 0, service: 77, method: 0, headers: [{ key: 'type', value: 'pong' }], payload: enc.encode(JSON.stringify({ PingInterval: 30, ReconnectCount: -1, ReconnectInterval: 120, ReconnectNonce: 30 })) });
  await h.clock.tick(1000);
  assert.equal(h.last().pings().length, 2);
  await h.clock.tick(29_000);
  assert.equal(h.last().pings().length, 2, 'the pong carried a new interval: the next ping comes after 30 s');
  h.last().push({ SeqID: 0, LogID: 0, service: 77, method: 0, headers: [{ key: 'type', value: 'pong' }] });
  await h.clock.tick(1000);
  assert.equal(h.last().pings().length, 3);
  assertNoSecrets(h);
  await h.c.stop();
  await h.c.stop();
  assert.equal(h.states().at(-1), 'stopped');
  assert.equal(h.last().closedWith, 1000);
  await assert.rejects(h.c.start(), /stopped/);
});

test('a Lark app: Feishu does not know the App ID, so the secret goes to Lark only; messages say Lark', async () => {
  const platform = fakePlatform({ apps: { feishu: {}, lark: { [LARK_APP]: SECRET } } });
  const h = harness({ platform, appId: LARK_APP });
  const me = await online(h);
  assert.equal(me.id, LARK_APP);
  const toFeishu = platform.calls.filter((c) => c.base === 'feishu');
  assert.equal(toFeishu.length, 1, 'one look-up on Feishu');
  assert.notEqual(toFeishu[0].body.app_secret, SECRET);
  assert.equal(JSON.stringify(toFeishu).includes(SECRET), false, 'the secret never went to Feishu');
  assert.match(h.last().url, /^wss:\/\/lark\.ws\.test\//);
  h.last().push(eventFrame(receive({ text: 'hi from Lark' })));
  await flush();
  assert.equal(h.messages[0].source, 'Lark');
  assert.deepEqual(links({ values: { appId: LARK_APP } }), { link: `https://applink.larksuite.com/client/bot/open?appId=${LARK_APP}` });
  await h.c.stop();
});

test('a wrong App Secret is fatal with hint "secret"; no connection, and the secret never shows', async () => {
  const h = harness({ secret: 'not-the-right-secret-value' });
  const err = await h.c.start().catch((e) => e);
  assert.equal(err.fatal, true);
  assert.match(err.message, /Feishu rejected the App Secret/);
  assert.deepEqual(h.statuses.at(-1), { state: 'error', detail: err.message, fatal: true, hint: 'secret' });
  assert.equal(h.sockets.length, 0);
  assert.equal(h.platform.of('POST', '/callback/ws/endpoint').length, 0);
  assert.equal(JSON.stringify([h.statuses, h.logs, err.message]).includes('not-the-right-secret-value'), false);
});

test('an App ID neither platform knows is fatal with hint "appId"; a malformed one fails before any request', async () => {
  const h = harness({ platform: fakePlatform({ apps: { feishu: {}, lark: {} } }) });
  const err = await h.c.start().catch((e) => e);
  assert.equal(err.fatal, true);
  assert.match(err.message, /Neither Feishu nor Lark knows this App ID/);
  assert.equal(h.statuses.at(-1).hint, 'appId');

  const bad = harness({ appId: SECRET });
  const e2 = await bad.c.start().catch((e) => e);
  assert.equal(e2.fatal, true);
  assert.equal(bad.statuses.at(-1).hint, 'appId');
  assert.equal(bad.platform.calls.length, 0);
  assertNoSecrets(bad, e2);

  // a disabled app
  const off = harness({ platform: fakePlatform({ routes: { 'POST /open-apis/auth/v3/tenant_access_token/internal': () => reply(200, { code: 10014, msg: 'app unauthorized' }) } }) });
  const e3 = await off.c.start().catch((e) => e);
  assert.equal(off.statuses.at(-1).hint, 'disabled');
  assert.equal(e3.fatal, true);
});

test('network errors at sign-in back off and retry; the error never carries the secret', async () => {
  let downs = 2;
  const platform = fakePlatform({
    routes: {
      'POST /open-apis/auth/v3/tenant_access_token/internal': () => {
        if (downs-- > 0) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
        return null;
      },
    },
  });
  const h = harness({ platform });
  const started = h.c.start();
  await flush();
  assert.match(h.statuses.at(-1).detail, /could not reach Feishu \(\/open-apis\/auth\/v3\/tenant_access_token\/internal: ECONNREFUSED\); retrying in 1 s/);
  assert.equal(h.statuses.at(-1).fatal, undefined);
  await h.clock.tick(1000);
  assert.match(h.statuses.at(-1).detail, /retrying in 2 s/);
  await h.clock.tick(2000);
  h.last().open();
  await flush();
  assert.equal((await started).id, APP_ID);
  assertNoSecrets(h);
  await h.c.stop();
});

test('stop wakes a sign-in retry and cancels its timer', async () => {
  const platform = fakePlatform({ routes: { 'POST /open-apis/auth/v3/tenant_access_token/internal': () => { throw new Error('offline'); } } });
  const h = harness({ platform });
  const starting = h.c.start();
  await flush();
  assert.ok(h.clock.delays().includes(1000));
  await h.c.stop();
  await assert.rejects(starting, /connector was stopped/);
  assert.deepEqual(h.clock.delays(), []);
});

test('startup validates credentials and host capabilities before making requests', async () => {
  const missing = createConnector({ values: {}, fetchImpl: async () => assert.fail('must not fetch'), WebSocketImpl: class {} });
  await assert.rejects(missing.start(), /Fill in the App ID and the App Secret/);
  const noSocket = createConnector({ values: { appId: APP_ID, appSecret: SECRET }, fetchImpl: async () => assert.fail('must not fetch'), WebSocketImpl: {} });
  await assert.rejects(noSocket.start(), /runtime has no WebSocket/);
  const noFetch = createConnector({ values: { appId: APP_ID, appSecret: SECRET }, fetchImpl: {}, WebSocketImpl: class {} });
  await assert.rejects(noFetch.start(), /runtime has no fetch/);
});

test('the connector uses Harness global fetch and WebSocket defaults when overrides are absent', async () => {
  const previousFetch = globalThis.fetch;
  const previousWebSocket = globalThis.WebSocket;
  const kit = socketKit();
  const platform = fakePlatform();
  const clock = fakeClock();
  const statuses = [];
  const logs = [];
  globalThis.fetch = platform.fetchImpl;
  globalThis.WebSocket = kit.FakeSocket;
  try {
    const c = createConnector({
      values: { appId: APP_ID, appSecret: SECRET },
      apiBase: FEISHU,
      larkApiBase: LARK,
      setTimeoutImpl: clock.setTimeout,
      clearTimeoutImpl: clock.clearTimeout,
      random: () => 0.5,
      onStatus: (status) => statuses.push(status),
      log: (line) => logs.push(line),
    });
    const started = c.start();
    await flush(50);
    assert.equal(kit.sockets.length, 1, JSON.stringify({ statuses, logs, requests: platform.calls }));
    kit.sockets.at(-1).open();
    assert.equal((await started).name, 'Acme Team');
    assert.equal(platform.of('GET', '/open-apis/bot/v3/info').length, 1);
    await c.stop();
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.WebSocket = previousWebSocket;
  }
});

test('the connector accepts nested bot metadata and token responses without an expiry', async () => {
  const platform = fakePlatform({ routes: {
    'POST /open-apis/auth/v3/tenant_access_token/internal': () => reply(200, { code: 0, tenant_access_token: 'short-lived-token' }),
    'GET /open-apis/bot/v3/info': () => reply(200, { code: 0, data: { bot: { open_id: BOT } } }),
  } });
  const h = harness({ platform });
  const starting = h.c.start();
  await flush();
  h.last().open();
  assert.deepEqual(await starting, { id: APP_ID, username: '', name: '' });
  assert.equal(platform.of('POST', '/open-apis/auth/v3/tenant_access_token/internal').length, 2, 'probes the platform, then requests a token for the configured secret');
  await h.c.stop();
});

test('logging and status listeners cannot prevent startup from reporting its real error', async () => {
  const h = createConnector({ values: {}, log: () => { throw new Error('logger unavailable'); }, onStatus: () => { throw new Error('status listener unavailable'); } });
  await assert.rejects(h.start(), /Fill in the App ID and the App Secret/);
});

test('sign-in reports timeout, cause, message and empty network errors, then stops cleanly', async () => {
  const cases = [
    { error: Object.assign(new Error('ignored timeout message'), { name: 'TimeoutError' }), expected: 'timed out' },
    { error: new Error('outer', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }), expected: 'ECONNRESET' },
    { error: new Error('outer', { cause: new Error('underlying connection failure') }), expected: 'underlying connection failure' },
    { error: new Error('plain connection failure'), expected: 'plain connection failure' },
    { error: null, expected: 'network error' },
  ];
  for (const { error, expected } of cases) {
    const clock = fakeClock();
    const statuses = [];
    let connector;
    connector = createConnector({
      values: { appId: APP_ID, appSecret: SECRET },
      apiBase: FEISHU,
      larkApiBase: '',
      fetchImpl: async () => { throw error; },
      WebSocketImpl: class {},
      setTimeoutImpl: clock.setTimeout,
      clearTimeoutImpl: clock.clearTimeout,
      random: () => 0.5,
      onStatus(status) {
        statuses.push(status);
        if (status.state === 'error') void connector.stop();
      },
    });
    await assert.rejects(connector.start(), /connector was stopped/);
    assert.ok(statuses.some((status) => status.detail?.includes(expected)), `reports ${expected}`);
    await connector.stop();
  }
});

test('fatal sign-in errors distinguish missing, malformed, disabled and rejected app credentials', async () => {
  const authPath = 'POST /open-apis/auth/v3/tenant_access_token/internal';
  for (const { code, msg, expected } of [
    { code: 10014, msg: 'app id not exists', expected: /Neither Feishu nor Lark knows this App ID/ },
    { code: 10014, msg: 'application is disabled', expected: /will not sign this app/ },
    { code: 10003, msg: 'malformed credentials', expected: /App ID or App Secret is malformed/ },
    { code: 10015, msg: 'wrong app secret', expected: /rejected the App Secret/ },
    { code: 99991662, msg: 'app disabled', expected: /will not sign this app/ },
    { code: 99991673, msg: 'app disabled', expected: /will not sign this app/ },
  ]) {
    const platform = fakePlatform({ routes: { [authPath]: () => reply(200, { code, msg }) } });
    const h = harness({ platform });
    await assert.rejects(h.c.start(), expected, `${code}: ${msg}`);
    await h.c.stop();
  }
});

test('empty token responses and success codes without a token remain diagnosable', async () => {
  for (const response of [
    { make: () => ({ status: 502, headers: new Headers(), text: async () => '' }), expected: /HTTP 502/ },
    { make: () => reply(200, { code: 0 }), expected: /HTTP 200/ },
  ]) {
    const platform = fakePlatform({ routes: { 'POST /open-apis/auth/v3/tenant_access_token/internal': response.make } });
    const h = harness({ platform, larkApiBase: '' });
    const starting = h.c.start();
    await flush();
    assert.match(h.statuses.at(-1).detail, response.expected);
    await h.c.stop();
    await assert.rejects(starting, /connector was stopped/);
  }
});

test('an unknown App ID with Lark disabled reports the Feishu-specific setup hint', async () => {
  const platform = fakePlatform({ routes: { 'POST /open-apis/auth/v3/tenant_access_token/internal': () => reply(200, { code: 10014, msg: 'app id not exists' }) } });
  const h = harness({ platform, larkApiBase: '' });
  await assert.rejects(h.c.start(), /Feishu does not know this App ID/);
  await h.c.stop();
});

test('a Feishu lookup that says unknown after a failed probe falls through to Lark', async () => {
  const platform = fakePlatform({
    apps: { feishu: {}, lark: { [APP_ID]: SECRET } },
    routes: {
      'POST /open-apis/auth/v3/tenant_access_token/internal': (call) => {
        if (call.base === 'feishu' && call.body.app_secret === SECRET) return reply(200, { code: 10014, msg: 'app id not exists' });
        if (call.base === 'feishu') return reply(200, { code: 10015, msg: 'probe secret rejected' });
        return null;
      },
    },
  });
  const h = harness({ platform });
  assert.equal((await online(h)).name, 'Acme Team');
  assert.equal(platform.of('POST', '/open-apis/auth/v3/tenant_access_token/internal').filter((call) => call.base === 'lark').length, 1);
  assert.equal(h.statuses.at(-1).state, 'connected');
  await h.c.stop();
});

test('the bot capability is off: hint "bot" while the connection stays up, then it connects by itself', async () => {
  let enabled = false;
  const platform = fakePlatform({ routes: { 'GET /open-apis/bot/v3/info': () => (enabled ? null : reply(400, { code: 10003, msg: 'bot not found' })) } });
  const h = harness({ platform });
  let done = false;
  const started = h.c.start().then((me) => ((done = true), me));
  await flush();
  h.last().open();
  await flush();
  assert.equal(done, false);
  assert.equal(h.statuses.at(-1).state, 'error');
  assert.equal(h.statuses.at(-1).hint, 'bot');
  assert.notEqual(h.statuses.at(-1).fatal, true);
  assert.equal(h.last().pings().length, 1, 'the long connection is online, so the console can save long-connection mode');
  await h.clock.tick(15_000);
  assert.equal(platform.of('GET', '/open-apis/bot/v3/info').length, 2);
  enabled = true;
  await h.clock.tick(15_000);
  assert.equal((await started).name, 'Acme Team');
  assert.equal(h.statuses.at(-1).state, 'connected');
  await h.c.stop();
});

test('temporary bot-info server errors back off, then load the bot normally', async () => {
  let attempts = 0;
  const platform = fakePlatform({
    routes: {
      'GET /open-apis/bot/v3/info': () => {
        attempts += 1;
        if (attempts === 1) return reply(503, { code: 500, msg: 'temporarily unavailable' });
        if (attempts === 2) return reply(200, { code: 0, data: {} });
        return null;
      },
    },
  });
  const h = harness({ platform });
  const starting = h.c.start();
  await flush();
  h.last().open();
  await flush();
  assert.ok(h.clock.delays().includes(1000));
  await h.clock.tick(1000);
  assert.ok(h.statuses.some((s) => s.hint === 'bot'), 'an app with no bot capability waits for setup');
  await h.clock.tick(15_000);
  assert.equal((await starting).name, 'Acme Team');
  assert.equal(attempts, 3);
  await h.c.stop();
});

test('a fatal endpoint error before the socket opens rejects the pending start', async () => {
  const platform = fakePlatform({ routes: { 'POST /callback/ws/endpoint': () => reply(200, { code: 1000040345, msg: 'invalid app credentials', data: { URL: '' } }) } });
  const h = harness({ platform });
  await assert.rejects(h.c.start(), /rejected the App ID or App Secret/);
  assert.ok(h.statuses.some((s) => s.fatal && s.hint === 'secret'));
});

test('an inactive bot logs its publish hint; endpoint 403 retries and 514 stops', async () => {
  const inactivePlatform = fakePlatform({ routes: {
    'GET /open-apis/bot/v3/info': () => reply(200, { code: 0, bot: { open_id: BOT, app_name: 'Draft App', activate_status: 1 } }),
  } });
  const inactive = harness({ platform: inactivePlatform });
  const inactiveStart = inactive.c.start();
  await flush();
  inactive.last().open();
  assert.equal((await inactiveStart).name, 'Draft App');
  assert.ok(inactive.logs.some((line) => line.includes('activate_status is 1')));
  await inactive.c.stop();

  let endpointAttempts = 0;
  const limitedPlatform = fakePlatform({ routes: {
    'POST /callback/ws/endpoint': () => endpointAttempts++ === 0 ? reply(403, { code: 403, msg: 'long connection refused' }) : null,
  } });
  const limited = harness({ platform: limitedPlatform });
  const limitedStart = limited.c.start();
  await flush();
  assert.ok(limited.statuses.at(-1).detail.includes('reconnecting in 60 s'));
  assert.ok(limited.clock.delays().includes(60_000));
  await limited.clock.tick(60_000);
  assert.equal(limited.sockets.length, 1);
  limited.last().open();
  assert.equal((await limitedStart).id, APP_ID);
  await limited.c.stop();

  const badEndpoint = fakePlatform({ routes: {
    'POST /callback/ws/endpoint': () => reply(200, { code: 514, msg: 'invalid long connection credentials' }),
  } });
  const fatal = harness({ platform: badEndpoint });
  await assert.rejects(fatal.c.start(), /rejected the App ID or App Secret/);
  assert.ok(fatal.statuses.some((status) => status.fatal && status.hint === 'secret'));
  await fatal.c.stop();
});

// --- events ---------------------------------------------------------------------------

test('events: acked at once with the same frame, names looked up, duplicates dropped, other events ignored', async () => {
  const h = harness();
  await online(h);
  const frame = eventFrame(receive({ text: 'hello', id: 'om_a', time: 1_700_000_000_500 }));
  h.last().push(frame);
  await flush();
  const ack = h.last().acks()[0];
  assert.equal(ack.SeqID, frame.SeqID);
  assert.equal(ack.LogID, frame.LogID, 'a LogID above 2^53 comes back exactly');
  assert.equal(ack.service, 77);
  assert.deepEqual(ack.headers.slice(0, 5), frame.headers);
  assert.equal(ack.headers[5].key, 'biz_rt');
  assert.deepEqual(JSON.parse(dec.decode(ack.payload)), { code: 200 });
  assert.deepEqual(h.messages[0], { chatId: 'oc_dm_kada', messageId: 'om_a', order: '1700000000500', userId: KADA, text: 'hello', isDirect: true, mentioned: true, userName: 'Kada Liao' });
  // Feishu pushes the same message again: acked, not delivered twice
  h.last().push(eventFrame(receive({ text: 'hello', id: 'om_a', time: 1_700_000_000_500 })));
  await flush();
  assert.equal(h.last().acks().length, 2);
  assert.equal(h.messages.length, 1);
  // the name is cached
  h.last().push(eventFrame(receive({ text: 'again' })));
  await flush();
  assert.equal(h.platform.of('GET', /^\/open-apis\/contact\/v3\/users\//).length, 1);
  assert.equal(h.messages[1].userName, 'Kada Liao');
  // other events and unreadable payloads are acked and dropped
  h.last().push(eventFrame({ schema: '2.0', header: { event_type: 'im.chat.member.bot.added_v1' }, event: {} }));
  h.last().push({ ...eventFrame({}), payload: enc.encode('{not json') });
  await flush();
  assert.equal(h.last().acks().length, 5);
  assert.equal(h.messages.length, 2);
  await h.c.stop();
});

test('events split over frames are merged, then acked once', async () => {
  const h = harness();
  await online(h);
  const whole = enc.encode(JSON.stringify(receive({ text: 'a long message '.repeat(20).trim() })));
  const cut = 100;
  const one = eventFrame({}, { sum: 2, seqNo: 0, msgId: 'big' });
  const two = eventFrame({}, { sum: 2, seqNo: 1, msgId: 'big' });
  h.last().push({ ...two, payload: whole.slice(cut) });
  await flush();
  assert.equal(h.last().acks().length, 0, 'not acked until complete');
  h.last().push({ ...one, payload: whole.slice(0, cut) });
  await flush();
  assert.equal(h.last().acks().length, 1);
  assert.equal(h.messages.length, 1);
  assert.match(h.messages[0].text, /^a long message a long message/);
  // bad numbering is dropped
  h.last().push(eventFrame({}, { sum: 2, seqNo: 5, msgId: 'bad' }));
  await flush();
  assert.equal(h.last().acks().length, 1);
  await h.c.stop();
});

test('socket inputs, malformed control frames, encrypted events and optional listeners stay contained', async () => {
  const h = harness({ onStatus: () => { throw new Error('status listener failed'); }, log: () => { throw new Error('logger failed'); }, onMessage: undefined });
  await online(h);
  const ws = h.last();
  const emit = (data) => ws.emit('message', { data });
  const bytes = encodeFrame({ method: 0, headers: [{ key: 'type', value: 'pong' }], payload: enc.encode('{bad json') });
  emit(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  emit({ arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
  emit(new Blob([encodeFrame({ method: 1, headers: [{ key: 'type', value: 'event' }], payload: enc.encode('{}') })]));
  emit({ arrayBuffer: async () => { throw new Error('unreadable message data'); } });
  emit('unsupported');
  emit(Uint8Array.from([0x53]));
  emit(encodeFrame({ method: 2 }).buffer);
  ws.emit('error', {});
  ws.push(eventFrame({ encrypt: 'opaque' }));
  ws.push(eventFrame({ encrypt: 'opaque' }));
  ws.push(eventFrame(receive({ text: 'delivered to the optional no-op callback' })));
  await flush(30);
  assert.equal(h.last().acks().length, 4, 'each complete data event is acknowledged, including a Blob payload');
  assert.deepEqual(h.messages, []);
  assert.equal(h.statuses.length, 0, 'listener errors do not escape the connector');
  await h.c.stop();
});

test('a malformed lookup response leaves a group message readable without its title', async () => {
  const platform = fakePlatform({ routes: { 'GET /open-apis/im/v1/chats/oc_no_title': () => ({ status: 200, headers: new Headers(), text: async () => '{bad json' }) } });
  const h = harness({ platform });
  await online(h);
  h.last().push(eventFrame(receive({ chatId: 'oc_no_title', chatType: 'group', text: '@_user_1 continue', mentions: [mention(1, BOT, 'Bot', 'bot')] })));
  await flush(30);
  assert.equal(h.messages[0].text, 'continue');
  assert.equal('chatTitle' in h.messages[0], false);
  await h.c.stop();
});

test('an empty group name lookup leaves the message readable and is retried on the next message', async () => {
  const platform = fakePlatform({ routes: { 'GET /open-apis/im/v1/chats/oc_empty_name': () => reply(200, { code: 0, data: {} }) } });
  let lookupNow = 1_700_000_000_000;
  const h = harness({ platform, now: () => lookupNow });
  await online(h);
  const message = () => eventFrame(receive({ chatId: 'oc_empty_name', chatType: 'group', text: '@_user_1 continue', mentions: [mention(1, BOT, 'Bot', 'bot')] }));
  h.last().push(message());
  await flush(30);
  lookupNow += 10 * 60_000 + 1;
  h.last().push(message());
  await flush(30);
  assert.equal(h.messages.length, 2);
  assert.ok(h.messages.every((row) => row.text === 'continue' && !('chatTitle' in row)));
  assert.equal(platform.of('GET', '/open-apis/im/v1/chats/oc_empty_name').length, 2, 'an empty title uses the short retry interval');
  assert.equal(h.logs.filter((line) => /came back empty/.test(line)).length, 1, h.logs.join('\n'));
  await h.c.stop();
});

test('groups: mentions decide, the group name is looked up; no contact permission falls back to a short id, asked once', async () => {
  const platform = fakePlatform({ routes: { 'GET /open-apis/contact/v3/users/*': () => reply(400, { code: 99991672, msg: 'Access denied. One of the following scopes is required: [contact:user.base:readonly]' }) } });
  const h = harness({ platform });
  await online(h);
  h.last().push(eventFrame(receive({ chatId: 'oc_grp', chatType: 'group', text: '@_user_1 ship it', mentions: [mention(1, BOT, 'Acme Team', 'bot')] })));
  h.last().push(eventFrame(receive({ chatId: 'oc_grp', chatType: 'group', text: '@_user_1 hi May', mentions: [mention(1, MAY, 'May')] })));
  await flush(30);
  assert.deepEqual(
    h.messages.map((m) => [m.text, m.mentioned, m.chatTitle, m.userName]),
    [
      ['ship it', true, 'Launch room', `user ${KADA.slice(-6)}`],
      ['@May hi May', false, 'Launch room', `user ${KADA.slice(-6)}`],
    ],
  );
  assert.equal(platform.of('GET', /^\/open-apis\/contact\/v3\/users\//).length, 1, 'a missing permission stops the look-ups');
  assert.equal(platform.of('GET', /^\/open-apis\/im\/v1\/chats\//).length, 1, 'the group name is cached');
  assert.equal(h.logs.filter((l) => /contact:user\.base:readonly/.test(l)).length, 1);
  await h.c.stop();
});

test('a slow name lookup does not hold messages up, and messages keep their order', async () => {
  let release;
  const platform = fakePlatform({ routes: { 'GET /open-apis/contact/v3/users/*': () => new Promise((r) => (release = r)).then(() => null) } });
  const h = harness({ platform });
  await online(h);
  h.last().push(eventFrame(receive({ text: 'first' })));
  h.last().push(eventFrame(receive({ text: 'second' })));
  await flush();
  assert.equal(h.messages.length, 0);
  await h.clock.tick(4000);
  assert.deepEqual(h.messages.map((m) => [m.text, m.userName]), [['first', `user ${KADA.slice(-6)}`], ['second', `user ${KADA.slice(-6)}`]]);
  release();
  await flush();
  h.last().push(eventFrame(receive({ text: 'third' })));
  await flush();
  assert.equal(h.messages[2].userName, 'Kada Liao', 'the late answer is used next time');
  await h.c.stop();
});

// --- sending --------------------------------------------------------------------------

const sends = (p) => p.calls.filter((c) => c.method === 'POST' && /^\/open-apis\/im\/v1\/messages(\/[^/]+\/reply)?$/.test(c.path));
const mdOf = (call) => JSON.parse(call.body.content).zh_cn.content[0][0];

test('send: Markdown as a post md element, replies answer the message, long text splits, mentions defused', async () => {
  const h = harness();
  await online(h);
  await h.c.send('oc_dm_kada', '**Done.** See <at user_id="all"></at> and ![chart](https://x.test/c.png)');
  const [first] = sends(h.platform);
  assert.equal(first.path, '/open-apis/im/v1/messages');
  assert.equal(first.search, '?receive_id_type=chat_id');
  assert.equal(first.body.receive_id, 'oc_dm_kada');
  assert.equal(first.body.msg_type, 'post');
  assert.match(first.body.uuid, /^[0-9a-f-]{36}$/);
  assert.deepEqual(mdOf(first), { tag: 'md', text: '**Done.** See <​at user_id="all"></​at> and [chart](https://x.test/c.png)' });
  await h.c.send('oc_dm_kada', '![](https://x.test/empty-alt.png)');
  assert.deepEqual(mdOf(sends(h.platform).at(-1)), { tag: 'md', text: '[https://x.test/empty-alt.png](https://x.test/empty-alt.png)' }, 'an image without alt text keeps its destination readable');

  await h.c.send('oc_grp', `${'a'.repeat(3990)}\n\n${'b'.repeat(3990)}`, { replyTo: 'om_in7' });
  const [r1, r2] = sends(h.platform).slice(2);
  assert.equal(r1.path, '/open-apis/im/v1/messages/om_in7/reply');
  assert.equal(mdOf(r1).text.length, 3990);
  assert.equal(r2.path, '/open-apis/im/v1/messages', 'only the first part answers');
  assert.equal(r2.body.receive_id, 'oc_grp');

  await h.c.stop();
});

test('send splits at UTF-16 boundaries without breaking supplementary characters', async () => {
  const h = harness();
  await online(h);
  const emoji = '😀'.repeat(3000);
  const result = await h.c.send('oc_dm_kada', emoji);
  const sent = sends(h.platform);
  assert.ok(sent.length > 1);
  assert.equal(result.ids.length, sent.length);
  assert.equal(sent.map((x) => JSON.parse(x.body.content).zh_cn.content[0][0].text).join(''), emoji);
  assert.ok(sent.every((x) => Buffer.byteLength(x.body.content) < 28_000));
  await h.c.stop();
});

test('API retries network and server errors with the configured backoff', async () => {
  let networkAttempts = 0;
  let serverAttempts = 0;
  let rateAttempts = 0;
  const platform = fakePlatform({
    routes: {
      'POST /open-apis/im/v1/messages': (call) => {
        if (call.body.receive_id === 'oc_network' && networkAttempts++ === 0) throw new Error('temporary socket reset');
        if (call.body.receive_id === 'oc_server' && serverAttempts++ === 0) return reply(503, { code: 500, msg: 'temporarily unavailable' });
        if (call.body.receive_id === 'oc_rate_no_reset' && rateAttempts++ === 0) return reply(400, { code: 99991400, msg: 'request trigger frequency limit' });
        return null;
      },
    },
  });
  const h = harness({ platform });
  await online(h);
  let sending = h.c.send('oc_network', 'retry network');
  await flush();
  assert.ok(h.clock.delays().includes(1000));
  await h.clock.tick(1000);
  await sending;
  assert.equal(networkAttempts, 2);

  sending = h.c.send('oc_server', 'retry server');
  await flush();
  assert.ok(h.clock.delays().includes(1000));
  await h.clock.tick(1000);
  await sending;
  assert.equal(serverAttempts, 2);

  sending = h.c.send('oc_rate_no_reset', 'retry rate limit');
  await flush();
  assert.ok(h.clock.delays().includes(1000), 'uses backoff when the rate-limit response has no reset header');
  await h.clock.tick(1000);
  await sending;
  assert.equal(rateAttempts, 2);
  await h.c.stop();
});

test('an exhausted API network retry returns the last network error', async () => {
  const platform = fakePlatform({ routes: { 'POST /open-apis/im/v1/messages': () => { throw new Error('connection reset'); } } });
  const h = harness({ platform });
  await online(h);
  const sending = h.c.send('oc_network_fail', 'give up');
  const rejected = assert.rejects(sending, /could not reach Feishu.*connection reset/);
  await flush();
  await h.clock.tick(1000);
  await h.clock.tick(2000);
  await rejected;
  await h.c.stop();
});

test('a fatal token renewal stops API calls and reports the credential hint', async () => {
  let renewed = false;
  let authCalls = 0;
  const platform = fakePlatform({
    routes: {
      'POST /open-apis/im/v1/messages': () => reply(400, { code: 99991663, msg: 'Invalid access token for authorization.' }),
      'POST /open-apis/auth/v3/tenant_access_token/internal': () => {
        if (authCalls++ === 0) return null;
        renewed = true;
        return reply(200, { code: 10015, msg: 'wrong app secret' });
      },
    },
  });
  const h = harness({ platform, larkApiBase: '' });
  await online(h);
  await assert.rejects(h.c.send('oc_dm_kada', 'stop on bad credentials'), /rejected the App Secret/);
  assert.equal(renewed, true);
  assert.ok(h.statuses.some((s) => s.fatal && s.hint === 'secret'));
  await h.c.stop();
});

test('send rejects before sign-in and after stop', async () => {
  const h = harness();
  await assert.rejects(h.c.send('oc_dm_kada', 'early'), /not signed in yet/);
  await h.c.stop();
  await assert.rejects(h.c.send('oc_dm_kada', 'late'), /connector is stopped/);
});

test('long-connection URL parsing and optional WebSocket properties are best effort', async () => {
  const kit = socketKit();
  class ReadonlyBinaryTypeSocket extends kit.FakeSocket {
    set binaryType(_value) { throw new Error('read only'); }
  }
  const platform = fakePlatform({
    routes: {
      'POST /callback/ws/endpoint': () => reply(200, { code: 0, data: { URL: 'wss://%', ClientConfig: null } }),
    },
  });
  const h = harness({ platform, socketKit: kit, WebSocketImpl: ReadonlyBinaryTypeSocket });
  const starting = h.c.start();
  await flush();
  h.last().open();
  assert.equal((await starting).name, 'Acme Team');
  assert.equal(h.last().pings()[0].service, 0, 'an invalid URL has no service id');
  h.last().close = () => { throw new Error('already closed'); };
  await h.c.stop();
});

test('a synchronous message-handler error is logged and does not escape the socket callback', async () => {
  const h = harness({ onMessage: () => { throw new Error('handler failed'); } });
  await online(h);
  h.last().push(eventFrame(receive({ text: 'process me' })));
  await flush(30);
  assert.ok(h.logs.some((line) => line.includes('a message handler failed: handler failed')));
  await h.c.stop();
});

test('a ping send error is contained by the event guard', async () => {
  const clock = fakeClock();
  const h = harness({ setTimeoutImpl: clock.setTimeout, clearTimeoutImpl: clock.clearTimeout });
  const starting = h.c.start();
  await flush();
  h.last().send = () => { throw new Error('socket send failed'); };
  h.last().open();
  await starting;
  assert.ok(h.logs.some((line) => line.includes('could not send a frame: socket send failed')));
  await h.c.stop();
});

test('a synchronous socket callback failure is contained by the event guard', async () => {
  const clock = fakeClock();
  const h = harness({
    setTimeoutImpl: (fn, ms) => {
      if (ms === 120_000) throw new Error('timer unavailable');
      return clock.setTimeout(fn, ms);
    },
    clearTimeoutImpl: clock.clearTimeout,
  });
  const starting = h.c.start();
  await flush();
  h.last().open();
  await starting;
  assert.ok(h.logs.some((line) => line.includes('timer unavailable')));
  await h.c.stop();
});

test('a bot-disabled send reports the hint and recovers after a successful send', async () => {
  let disabled = true;
  let includeMessage = true;
  const platform = fakePlatform({
    routes: {
      'POST /open-apis/im/v1/messages': () => {
        if (disabled) {
          disabled = false;
          return reply(400, { code: 230006, ...(includeMessage ? { msg: 'bot feature disabled' } : {}) });
        }
        return null;
      },
    },
  });
  const h = harness({ platform });
  await online(h);
  await assert.rejects(h.c.send('oc_dm_kada', 'first'), /bot feature disabled/);
  assert.ok(h.statuses.some((s) => s.state === 'error' && s.hint === 'bot'));
  await h.c.send('oc_dm_kada', 'recovered');
  assert.equal(h.statuses.at(-1).state, 'connected');
  disabled = true;
  includeMessage = false;
  await assert.rejects(h.c.send('oc_dm_kada', 'fallback detail'));
  assert.match(h.statuses.at(-1).detail, /HTTP 400/);
  await h.c.stop();
});

test('a WebSocket constructor failure and an open timeout remain retryable until stop', async () => {
  const kit = socketKit();
  class BrokenSocket extends kit.FakeSocket {
    constructor(url) {
      super(url);
      throw new Error('constructor failed');
    }
  }
  const h = harness({ socketKit: kit, WebSocketImpl: BrokenSocket });
  const starting = h.c.start();
  await flush();
  assert.match(h.statuses.at(-1).detail, /could not open the Feishu connection: constructor failed/);
  await h.c.stop();
  await assert.rejects(starting, /connector was stopped/);

  const h2 = harness();
  const neverOpened = h2.c.start();
  await flush();
  await h2.clock.tick(20_000);
  assert.match(h2.statuses.at(-1).detail, /did not open within 20 s/);
  await h2.c.stop();
  await assert.rejects(neverOpened, /connector was stopped/);
});

test('in a group, a reply to a message the bot sent addresses it without an @', async () => {
  const platform = fakePlatform({ routes: { 'POST /open-apis/im/v1/messages': () => reply(200, { code: 0, data: { message_id: 'om_bot_question' } }) } });
  const h = harness({ platform });
  await online(h);
  await h.c.send('oc_grp', 'Which date?');
  h.last().push(eventFrame(receive({ chatId: 'oc_grp', chatType: 'group', text: 'Friday', parent: 'om_bot_question' })));
  h.last().push(eventFrame(receive({ chatId: 'oc_grp', chatType: 'group', text: 'unrelated', parent: 'om_someone_else' })));
  await flush(30);
  assert.deepEqual(h.messages.map((m) => [m.text, m.mentioned]), [['Friday', true], ['unrelated', false]]);
  await h.c.stop();
});

test('send: a recalled message is answered in the chat; a post Feishu refuses goes as plain text; rate limits wait', async () => {
  let limited = 1;
  const platform = fakePlatform({
    routes: {
      'POST /open-apis/im/v1/messages/om_gone/reply': () => reply(400, { code: 230011, msg: 'The message is recalled.' }),
      'POST /open-apis/im/v1/messages': (call) => {
        if (call.body.receive_id === 'oc_rate' && limited-- > 0) return reply(400, { code: 99991400, msg: 'request trigger frequency limit' }, { 'x-ogw-ratelimit-reset': '2' });
        if (call.body.msg_type === 'post' && /BROKEN/.test(call.body.content)) return reply(400, { code: 230001, msg: 'invalid post' });
        return null;
      },
    },
  });
  const h = harness({ platform });
  await online(h);
  await h.c.send('oc_grp', 'answer', { replyTo: 'om_gone' });
  assert.deepEqual(sends(platform).map((c) => c.path), ['/open-apis/im/v1/messages/om_gone/reply', '/open-apis/im/v1/messages']);
  await h.c.send('oc_grp', '# BROKEN **table**');
  const [post, text] = sends(platform).slice(2);
  assert.equal(post.body.msg_type, 'post');
  assert.deepEqual([text.body.msg_type, JSON.parse(text.body.content).text], ['text', 'BROKEN table']);
  const sending = h.c.send('oc_rate', 'later');
  await flush();
  assert.ok(h.clock.delays().includes(2000), 'waits the reset Feishu gave');
  await h.clock.tick(2000);
  await sending;
  const rated = sends(platform).filter((c) => c.body.receive_id === 'oc_rate');
  assert.equal(rated.length, 2);
  assert.equal(rated[0].body.uuid, rated[1].body.uuid, 'a retry keeps its uuid, so Feishu sends it once');
  await h.c.stop();
});

test('a reply error unrelated to a removed message is returned without posting to the chat', async () => {
  const platform = fakePlatform({ routes: { 'POST /open-apis/im/v1/messages/om_forbidden/reply': () => reply(403, { code: 99991672, msg: 'not allowed' }) } });
  const h = harness({ platform });
  await online(h);
  await assert.rejects(h.c.send('oc_grp', 'answer', { replyTo: 'om_forbidden' }), /not allowed/);
  assert.deepEqual(sends(platform).map((call) => call.path), ['/open-apis/im/v1/messages/om_forbidden/reply'], 'permission failures do not silently change the destination');
  await h.c.stop();
});

test('threads: messages carry the root; send with threadId answers the root with every part, replyTo first', async () => {
  const platform = fakePlatform({
    routes: {
      'POST /open-apis/im/v1/messages/om_recalled/reply': () => reply(400, { code: 230011, msg: 'The message is recalled.' }),
      'POST /open-apis/im/v1/messages/om_root_gone/reply': () => reply(400, { code: 231003, msg: 'The message is not found.' }),
    },
  });
  const h = harness({ platform });
  await online(h);
  const at = [mention(1, BOT, 'Acme Team', 'bot')];
  h.last().push(eventFrame(receive({ chatId: 'oc_grp', chatType: 'group', text: '@_user_1 in the topic', mentions: at, id: 'om_t3', root: 'om_root', parent: 'om_root', thread: 'omt_9' })));
  h.last().push(eventFrame(receive({ chatId: 'oc_grp', chatType: 'group', text: '@_user_1 top level', mentions: at, id: 'om_top' })));
  await flush(30);
  assert.deepEqual(h.messages.map((m) => [m.messageId, m.threadId]), [['om_t3', 'om_root'], ['om_top', undefined]]);

  const long = `${'a'.repeat(3990)}\n\n${'b'.repeat(3990)}\n\n${'c'.repeat(100)}`;
  const paths = (from) => sends(platform).slice(from).map((c) => c.path);
  let n = sends(platform).length;
  await h.c.send('oc_grp', long, { threadId: 'om_root' });
  assert.deepEqual(paths(n), Array(3).fill('/open-apis/im/v1/messages/om_root/reply'), 'every part in the topic');
  assert.ok(sends(platform).slice(n).every((c) => c.body.reply_in_thread === undefined), 'the root decides: a topic stays a topic, a chain a chain');

  n = sends(platform).length;
  await h.c.send('oc_grp', long, { threadId: 'om_root', replyTo: 'om_t3' });
  assert.deepEqual(paths(n), ['/open-apis/im/v1/messages/om_t3/reply', '/open-apis/im/v1/messages/om_root/reply', '/open-apis/im/v1/messages/om_root/reply']);

  n = sends(platform).length;
  await h.c.send('oc_grp', 'answer', { threadId: 'om_root', replyTo: 'om_recalled' });
  assert.deepEqual(paths(n), ['/open-apis/im/v1/messages/om_recalled/reply', '/open-apis/im/v1/messages/om_root/reply'], 'a recalled replyTo: the root');

  n = sends(platform).length;
  await h.c.send('oc_grp', long, { threadId: 'om_root_gone' });
  assert.deepEqual(paths(n), ['/open-apis/im/v1/messages/om_root_gone/reply', '/open-apis/im/v1/messages', '/open-apis/im/v1/messages', '/open-apis/im/v1/messages'], 'a root that is gone: the chat, asked once');
  assert.equal(sends(platform).at(-1).body.receive_id, 'oc_grp');
  await h.c.stop();
});

test('send without the permission to send: hint "scopes" until a send works again', async () => {
  let allowed = false;
  let includeMessage = true;
  const platform = fakePlatform({ routes: { 'POST /open-apis/im/v1/messages': () => (allowed ? null : reply(400, { code: 99991672, ...(includeMessage ? { msg: 'Access denied. One of the following scopes is required: [im:message:send_as_bot]' } : {}) })) } });
  const h = harness({ platform });
  await online(h);
  await assert.rejects(h.c.send('oc_dm_kada', 'hi'), /99991672/);
  assert.equal(h.statuses.at(-1).state, 'error');
  assert.equal(h.statuses.at(-1).hint, 'scopes');
  assert.match(h.statuses.at(-1).detail, /im:message:send_as_bot/);
  allowed = true;
  await h.c.send('oc_dm_kada', 'hi');
  assert.equal(h.statuses.at(-1).state, 'connected');
  allowed = false;
  includeMessage = false;
  await assert.rejects(h.c.send('oc_dm_kada', 'fallback detail'));
  assert.match(h.statuses.at(-1).detail, /HTTP 400/);
  await h.c.stop();
});

test('the tenant token is cached, renewed before expiry, and renewed once when Feishu rejects it', async () => {
  let reject = 0;
  const platform = fakePlatform({ routes: { 'POST /open-apis/im/v1/messages': () => (reject-- > 0 ? reply(400, { code: 99991663, msg: 'Invalid access token for authorization.' }) : null) } });
  const h = harness({ platform });
  await online(h);
  const tokenCount = () => platform.of('POST', '/open-apis/auth/v3/tenant_access_token/internal').length;
  const before = tokenCount();
  await h.c.send('oc_dm_kada', 'one');
  await h.c.send('oc_dm_kada', 'two');
  assert.equal(tokenCount(), before, 'cached');
  await h.clock.tick(101 * 60_000);
  await h.c.send('oc_dm_kada', 'three');
  assert.equal(tokenCount(), before + 1, 'renewed 20 minutes before the 2 h expiry');
  reject = 1;
  await h.c.send('oc_dm_kada', 'four');
  assert.equal(tokenCount(), before + 2, 'a rejected token is renewed and the call retried');
  assert.equal(sends(platform).filter((c) => JSON.parse(c.body.content).zh_cn.content[0][0].text === 'four').length, 2);
  await h.c.stop();
});

test('typing: a "Typing" reaction on the person\'s message, once; gone after the reply or when the work stops', async () => {
  const h = harness();
  await online(h);
  h.last().push(eventFrame(receive({ text: 'plan it', id: 'om_task' })));
  await flush();
  await h.c.typing('oc_dm_kada');
  await h.c.typing('oc_dm_kada');
  const adds = h.platform.of('POST', '/open-apis/im/v1/messages/om_task/reactions');
  assert.equal(adds.length, 1);
  assert.deepEqual(adds[0].body, { reaction_type: { emoji_type: 'Typing' } });
  await h.c.send('oc_dm_kada', 'Here is the plan.');
  await flush();
  assert.equal(h.platform.of('DELETE', /^\/open-apis\/im\/v1\/messages\/om_task\/reactions\/react\d+$/).length, 1);
  await h.c.typing('oc_dm_kada');
  assert.equal(h.platform.of('POST', /\/reactions$/).length, 1, 'not again for the same message');
  // a new message; the work stops without a reply: the reaction goes after 15 s of silence
  h.last().push(eventFrame(receive({ text: 'and this', id: 'om_task2' })));
  await flush();
  await h.c.typing('oc_dm_kada');
  await h.clock.tick(10_000);
  await h.c.typing('oc_dm_kada');
  await h.clock.tick(14_000);
  assert.equal(h.platform.of('DELETE', /om_task2\/reactions\//).length, 0, 'still working');
  await h.clock.tick(1000);
  assert.equal(h.platform.of('DELETE', /om_task2\/reactions\//).length, 1);
  // no chat message to react to: nothing
  await h.c.typing('oc_other');
  assert.equal(h.platform.of('POST', /\/reactions$/).length, 2);
  await h.c.stop();
});

test('typing without the reaction permission stops trying; stop removes a reaction still showing', async () => {
  const platform = fakePlatform({ routes: { 'POST /open-apis/im/v1/messages/om_x/reactions': () => reply(400, { code: 99991672, msg: 'Access denied. One of the following scopes is required: [im:message.reactions:write_only]' }) } });
  const h = harness({ platform });
  await online(h);
  h.last().push(eventFrame(receive({ text: 'a', id: 'om_x' })));
  await flush();
  await h.c.typing('oc_dm_kada');
  h.last().push(eventFrame(receive({ text: 'b', id: 'om_y', chatId: 'oc_dm_may', from: MAY })));
  await flush();
  await h.c.typing('oc_dm_may');
  assert.equal(platform.of('POST', /\/reactions$/).length, 1);
  assert.ok(h.logs.some((l) => /im:message\.reactions:write_only/.test(l)));

  const h2 = harness();
  await h2.c.typing('oc_dm_kada');
  await online(h2);
  h2.last().push(eventFrame(receive({ text: 'a', id: 'om_z' })));
  await flush();
  await h2.c.typing('oc_dm_kada');
  await h2.c.stop();
  await h2.c.typing('oc_dm_kada');
  assert.equal(h2.platform.of('DELETE', /om_z\/reactions\//).length, 1);
  await h.c.stop();

  const h3 = harness({ platform: fakePlatform({ routes: { 'POST /open-apis/im/v1/messages/om_generic_error/reactions': () => reply(400, { code: 999999, msg: 'temporary reaction failure' }) } }) });
  await online(h3);
  h3.last().push(eventFrame(receive({ text: 'a', id: 'om_generic_error' })));
  await flush();
  await h3.c.typing('oc_dm_kada');
  assert.ok(h3.logs.some((line) => /typing reaction:.*temporary reaction failure/.test(line)));
  await h3.c.stop();
});

// --- the connection over time ---------------------------------------------------------

test('a dropped connection reconnects with backoff on a fresh endpoint; an unanswered ping counts as dropped', async () => {
  const h = harness();
  await online(h);
  h.last().drop(1006);
  await flush();
  assert.equal(h.statuses.at(-1).state, 'connecting', 'the first drop reads as reconnecting');
  assert.match(h.statuses.at(-1).detail, /Feishu closed the connection \(1006\); reconnecting in 1 s/);
  await h.clock.tick(1000);
  assert.equal(h.sockets.length, 2);
  assert.equal(h.platform.of('POST', '/callback/ws/endpoint').length, 2);
  h.last().drop(1006);
  await flush();
  assert.equal(h.statuses.at(-1).state, 'error', 'repeated failures read as an error');
  assert.match(h.statuses.at(-1).detail, /reconnecting in 2 s/);
  await h.clock.tick(2000);
  h.last().autoPong = false;
  h.last().open();
  await flush();
  assert.equal(h.statuses.at(-1).state, 'connected');
  // no frame at all for 30 s after a ping: dead connection
  await h.clock.tick(30_000);
  assert.match(h.statuses.at(-1).detail, /did not answer a ping within 30 s/);
  assert.equal(h.sockets[2].closedWith, 1000);
  await h.clock.tick(1000);
  assert.equal(h.sockets.length, 4);
  assertNoSecrets(h);
  await h.c.stop();
  await h.clock.tick(120_000);
  assert.equal(h.sockets.length, 4, 'nothing reconnects after stop');
});

test('a close event without a code is still reported and reconnectable', async () => {
  const h = harness();
  await online(h);
  h.last().emit('close', {});
  await flush();
  assert.match(h.statuses.at(-1).detail, /closed the connection \(no code\); reconnecting in 1 s/);
  await h.c.stop();
  await h.clock.tick(1000);
  assert.equal(h.sockets.length, 1, 'stop cancels the reconnect after an unclassified close');
});

test('too many connections waits a minute (hint "connlimit"); rejected credentials after start are fatal', async () => {
  let mode = 'ok';
  const platform = fakePlatform({
    routes: {
      'POST /callback/ws/endpoint': () =>
        mode === 'limit' ? reply(200, { code: 1000040350, msg: 'exceed connection limit', data: { URL: '' } }) : mode === 'bad' ? reply(200, { code: 1000040345, msg: 'app_id or app_secret is invalid', data: { URL: '' } }) : null,
    },
  });
  const h = harness({ platform });
  await online(h);
  mode = 'limit';
  h.last().drop(1006);
  await flush();
  await h.clock.tick(1000);
  assert.equal(h.statuses.at(-1).hint, 'connlimit');
  assert.match(h.statuses.at(-1).detail, /reconnecting in 60 s/);
  mode = 'bad';
  await h.clock.tick(60_000);
  assert.deepEqual([h.statuses.at(-1).state, h.statuses.at(-1).fatal, h.statuses.at(-1).hint], ['error', true, 'secret']);
  const n = h.sockets.length;
  await h.clock.tick(300_000);
  assert.equal(h.sockets.length, n, 'no reconnects after a fatal error');
  await assert.rejects(h.c.send('oc_dm_kada', 'x'), /stopped/);
  assertNoSecrets(h);
  await h.c.stop();
});

test('stop while connecting rejects the start; a socket that never opens is retried', async () => {
  const h = harness();
  const started = h.c.start();
  await flush();
  await h.clock.tick(20_000);
  assert.match(h.statuses.at(-1).detail, /did not open within 20 s/);
  await h.clock.tick(1000);
  assert.equal(h.sockets.length, 2);
  await h.c.stop();
  await assert.rejects(started, /stopped/);
});

test('BOTS_FEISHU_API sets the base, and with no Lark base nothing goes to Lark', async () => {
  const platform = fakePlatform();
  const before = { f: process.env.BOTS_FEISHU_API, l: process.env.BOTS_LARK_API };
  process.env.BOTS_FEISHU_API = `${FEISHU}/`;
  delete process.env.BOTS_LARK_API;
  try {
    const clock = fakeClock();
    let sock;
    const c = createConnector({
      token: SECRET,
      values: { appId: APP_ID, appSecret: SECRET },
      onMessage() {},
      fetchImpl: platform.fetchImpl,
      WebSocketImpl: class {
        constructor() {
          sock = this;
          this.l = {};
        }
        addEventListener(t, fn) {
          this.l[t] = fn;
        }
        send() {}
        close() {}
      },
      setTimeoutImpl: clock.setTimeout,
      clearTimeoutImpl: clock.clearTimeout,
    });
    const started = c.start();
    await flush();
    sock.l.open();
    await started;
    const tokenCalls = platform.of('POST', '/open-apis/auth/v3/tenant_access_token/internal');
    assert.equal(tokenCalls.length, 1, 'no probe: there is no other platform to tell apart');
    assert.ok(platform.calls.every((x) => x.base === 'feishu'));
    await c.stop();
  } finally {
    for (const [k, v] of [['BOTS_FEISHU_API', before.f], ['BOTS_LARK_API', before.l]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

// --- images ---------------------------------------------------------------------------

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(24).fill(1)]);
const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...new Array(24).fill(2)]);
const GIF_BYTES = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
const WEBP_BYTES = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]);
const bytesReply = (bytes, type = 'image/png', headers = {}) => new Response(bytes, { status: 200, headers: { 'content-type': type, ...headers } });

test('images: read by message id and image key, each on its own; one that fails, is too big or no image is left out', async () => {
  let rejectOnce = true;
  const platform = fakePlatform({
    routes: {
      'GET /open-apis/im/v1/messages/om_pic/resources/*': (call, p) => {
        assert.equal(call.search, '?type=image');
        assert.ok(p.tokens.has(call.auth.replace(/^Bearer /, '')), 'with the tenant token');
        const key = call.path.split('/').pop();
        if (key === 'img_png') return bytesReply(PNG_BYTES);
        if (key === 'img_jpg') return bytesReply(JPEG_BYTES, 'application/octet-stream');
        if (key === 'img_gone') return reply(400, { code: 234003, msg: 'File not in msg.' });
        if (key === 'img_text') return bytesReply(enc.encode('hello'), 'text/plain');
        if (key === 'img_big') return bytesReply(PNG_BYTES, 'image/png', { 'content-length': String(30 * 1024 * 1024) });
        if (key === 'img_renew' && rejectOnce) {
          rejectOnce = false;
          return reply(400, { code: 99991663, msg: 'Invalid access token for authorization.' });
        }
        if (key === 'img_renew') return bytesReply(PNG_BYTES);
        if (key === 'img_retry_fail') return reply(400, { code: 99991663, msg: 'Invalid access token for authorization.' });
        if (key === 'img_network') throw Object.assign(new Error('socket reset'), { cause: { code: 'ECONNRESET' } });
        if (key === 'img_timeout') throw Object.assign(new Error('deadline'), { name: 'TimeoutError' });
        if (key === 'img_cause_message') throw Object.assign(new Error('outer error'), { cause: { message: 'cause message' } });
        if (key === 'img_message') throw new Error('transport message');
        if (key === 'img_unknown') throw null;
        return null;
      },
    },
  });
  const h = harness({ platform });
  await online(h);
  assert.deepEqual(await h.c.readImages({ messageId: 'om_pic' }), [], 'a message without an image list needs no download');
  const got = await h.c.readImages({ messageId: 'om_pic', images: ['img_png', 'img_gone', 'img_jpg', 'img_text', 'img_big', 'img_renew', 'img_retry_fail', 'img_network', 'img_timeout', 'img_cause_message', 'img_message', 'img_unknown'] });
  assert.deepEqual(
    got.map((x) => [x.mediaType, x.data.length]),
    [
      ['image/png', PNG_BYTES.length],
      ['image/jpeg', JPEG_BYTES.length],
      ['image/png', PNG_BYTES.length],
    ],
    'the type comes from the bytes; a rejected token is renewed once',
  );
  assert.ok(got[0].data instanceof Uint8Array);
  assert.deepEqual(Buffer.from(got[1].data), Buffer.from(JPEG_BYTES));
  await h.c.readImages({ messageId: 'om_pic', images: ['img_message', 'img_unknown'] });
  const notRead = h.logs.filter((l) => /an image of a message was not read/.test(l));
  assert.equal(notRead.length, 9, notRead.join('\n'));
  assert.match(notRead.join('\n'), /File not in msg/);
  assert.match(notRead.join('\n'), /larger than 20 MB/);
  assert.match(notRead.join('\n'), /not a PNG, JPEG, WebP or GIF/);
  assert.match(notRead.join('\n'), /Invalid access token/);
  assert.match(notRead.join('\n'), /ECONNRESET/);
  assert.match(notRead.join('\n'), /timed out/);
  assert.match(notRead.join('\n'), /outer error/);
  assert.match(notRead.join('\n'), /transport message/);
  assert.match(notRead.join('\n'), /network error/);
  assert.match(notRead.join('\n'), /transport message/);
  assert.match(notRead.join('\n'), /network error/);
  assert.equal(platform.of('GET', /\/resources\/img_retry_fail$/).length, 2, 'a rejected renewal is tried once, then reported');
  // Nothing to read: nothing asked.
  const before = platform.calls.length;
  assert.deepEqual(await h.c.readImages({ messageId: 'om_pic', images: [] }), []);
  assert.deepEqual(await h.c.readImages({ messageId: 'om_pic', images: ['../../etc'] }), []);
  assert.equal(platform.calls.length, before);
  assertNoSecrets(h);
  await h.c.stop();
});

test('images: stopping during a rejected download prevents its token retry', async () => {
  let releaseBody;
  const body = new Promise((resolve) => { releaseBody = resolve; });
  const platform = fakePlatform({
    routes: {
      'GET /open-apis/im/v1/messages/om_stop/resources/img_retry': () => ({
        status: 400,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: () => body,
      }),
    },
  });
  const h = harness({ platform });
  await online(h);
  const reading = h.c.readImages({ messageId: 'om_stop', images: ['img_retry'] });
  await flush();
  await h.c.stop();
  releaseBody(JSON.stringify({ code: 99991663, msg: 'Invalid access token for authorization.' }));
  assert.deepEqual(await reading, []);
  assert.ok(h.logs.some((line) => /connector was stopped/.test(line)));
  assert.equal(platform.of('GET', /\/resources\/img_retry$/).length, 1);
});

test('images without the permission: the message goes on, the advice is logged once, and it stops asking', async () => {
  const platform = fakePlatform({
    routes: { 'GET /open-apis/im/v1/messages/*': () => reply(400, { code: 99991672, msg: 'Access denied. One of the following scopes is required: [im:message:readonly]' }) },
  });
  const h = harness({ platform });
  await online(h);
  assert.deepEqual(await h.c.readImages({ messageId: 'om_a', images: ['img_1'] }), []);
  assert.deepEqual(await h.c.readImages({ messageId: 'om_b', images: ['img_2'] }), []);
  assert.equal(platform.of('GET', /\/resources\//).length, 1, 'a missing permission stops the downloads');
  assert.equal(h.logs.filter((l) => /no images/.test(l) && /im:message:readonly/.test(l)).length, 1);
  assertNoSecrets(h);
  await h.c.stop();
});

test('images accept streamed and array-buffer bodies, identify GIF and WebP, and reject oversized or JSON responses', async () => {
  const oversize = new ArrayBuffer(20 * 1024 * 1024 + 1);
  const arrayReply = (bytes, type) => ({
    status: 200,
    headers: new Headers({ 'content-type': type }),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  });
  const platform = fakePlatform({
    routes: {
      'GET /open-apis/im/v1/messages/om_kinds/resources/*': (call) => {
        const key = call.path.split('/').pop();
        if (key === 'img_gif') return arrayReply(GIF_BYTES, 'application/octet-stream');
        if (key === 'img_webp') return arrayReply(WEBP_BYTES, 'image/webp');
        if (key === 'img_too_big') return arrayReply(new Uint8Array(oversize), 'image/png');
        if (key === 'img_stream_big') return {
          status: 200,
          headers: new Headers({ 'content-type': 'image/png' }),
          body: { getReader: () => ({ read: async () => ({ done: false, value: { length: 20 * 1024 * 1024 + 1 } }), cancel: async () => {} }) },
        };
        if (key === 'img_json') return { status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{bad json' };
        return null;
      },
    },
  });
  const h = harness({ platform });
  assert.deepEqual(await h.c.readImages({ messageId: 'om_kinds', images: ['img_gif'] }), [], 'a connector without a signed-in domain does not fetch');
  await online(h);
  const got = await h.c.readImages({ messageId: 'om_kinds', images: ['img_gif', 'img_webp', 'img_too_big', 'img_stream_big', 'img_json'] });
  assert.deepEqual(got.map((x) => x.mediaType), ['image/gif', 'image/webp']);
  assert.ok(h.logs.some((line) => /image is larger than 20 MB/.test(line)));
  assert.ok(h.logs.some((line) => /HTTP 200/.test(line)));
  assert.deepEqual(await h.c.readImages({ images: ['img_gif'] }), []);
  await h.c.stop();
  assert.deepEqual(await h.c.readImages({ messageId: 'om_kinds', images: ['img_gif'] }), []);
});

// --- with the channel hub ---------------------------------------------------------------

test('with the hub: pairing in a DM, a stranger ignored, Markdown replies, a group answered in place, no replays', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const file = join(mkdtempSync(join(tmpdir(), 'bots-feishu-')), 'channels.json');
  const platform = fakePlatform();
  const kit = socketKit();
  const entries = catalog();
  const roster = [
    { id: 'atlas', handle: 'atlas', name: 'Atlas', role: 'primary', persona: '', apps: [{ id: 'fs', template: 'feishu-chat', serverName: 'feishu-chat', enabled: true, values: { appId: APP_ID, appSecret: SECRET } }] },
    { id: 'forge', handle: 'forge', name: 'Forge', role: 'bot', persona: '', apps: [] },
  ];
  const delivered = [];
  const logs = [];
  const loadConnector = async () => ({
    ...feishu,
    createConnector: (o) => feishu.createConnector({ ...o, fetchImpl: platform.fetchImpl, WebSocketImpl: kit.FakeSocket, apiBase: FEISHU, larkApiBase: LARK }),
  });
  const deps = {
    file,
    bots: () => roster,
    entries: () => entries,
    deliver: async (bot, msg) => {
      delivered.push({ bot: bot.id, ...msg });
      return `session-${bot.id}`;
    },
    running: () => false,
    loadConnector,
    log: (line) => logs.push(line),
    typingEveryMs: 60_000,
  };
  const hub = createChannels(deps);
  hub.sync();
  await flush();
  kit.sockets.at(-1).open();
  await flush(20);
  const view = hub.view(roster[0]).fs;
  assert.equal(view.state, 'connected');
  assert.deepEqual(view.account, { username: 'Acme Team', name: 'Acme Team' });
  assert.equal(view.link, `https://applink.feishu.cn/client/bot/open?appId=${APP_ID}`);
  const code = view.code.code;
  const ws = kit.sockets.at(-1);
  const sentTo = (chat) => sends(platform).filter((c) => c.body.receive_id === chat || c.path.includes('/reply')).map((c) => ({ path: c.path, chat: c.body.receive_id, type: c.body.msg_type, text: c.body.msg_type === 'post' ? mdOf(c).text : JSON.parse(c.body.content).text }));

  // a stranger is told once that the bot is private
  ws.push(eventFrame(receive({ chatId: 'oc_dm_may', from: MAY, text: 'hi there' })));
  ws.push(eventFrame(receive({ chatId: 'oc_dm_may', from: MAY, text: 'hello?' })));
  await flush(30);
  assert.deepEqual(sentTo('oc_dm_may').map((m) => m.text), [PRIVATE_TEXT]);
  assert.equal(delivered.length, 0);

  // Kada sends the code from a DM
  ws.push(eventFrame(receive({ text: code.toLowerCase() })));
  await flush(30);
  assert.match(sentTo('oc_dm_kada')[0].text, /^Paired\. What you send here goes to Atlas \(@atlas\)/);
  assert.deepEqual(hub.view(roster[0]).fs.paired.map((p) => [p.name, p.direct]), [['Kada Liao', true]]);

  // a DM: delivered with its header, "Typing" shows, the reply goes out as Markdown and clears it
  ws.push(eventFrame(receive({ text: 'plan the launch', id: 'om_plan', time: 1_800_000_000_000 })));
  await flush(30);
  assert.deepEqual(delivered.at(-1), { bot: 'atlas', header: '[Feishu · Kada Liao]', body: 'plan the launch' });
  assert.equal(platform.of('POST', '/open-apis/im/v1/messages/om_plan/reactions').length, 1);
  hub.noteUserMessage('session-atlas', roster[0], 'user', '[Feishu · Kada Liao]\nplan the launch');
  hub.noteReply('session-atlas', '## Plan\n\n- **Forge** builds it');
  await flush(30);
  assert.deepEqual(sentTo('oc_dm_kada').at(-1), { path: '/open-apis/im/v1/messages', chat: 'oc_dm_kada', type: 'post', text: '## Plan\n\n- **Forge** builds it' });
  assert.equal(platform.of('DELETE', /om_plan\/reactions\//).length, 1);
  // That turn is over: the next one answers its own chat (0.8 keeps a turn's chats until it ends).
  hub.noteTurnEnd('session-atlas');

  // a group: only when the bot is @-mentioned, and the reply answers that message
  ws.push(eventFrame(receive({ chatId: 'oc_grp', chatType: 'group', text: 'talking among ourselves' })));
  ws.push(eventFrame(receive({ chatId: 'oc_grp', chatType: 'group', text: '@_user_1 status?', id: 'om_grp_q', mentions: [mention(1, BOT, 'Acme Team', 'bot')], time: 1_800_000_000_100 })));
  await flush(30);
  assert.deepEqual(delivered.at(-1), { bot: 'atlas', header: '[Feishu · Kada Liao · Launch room]', body: 'status?' });
  hub.noteUserMessage('session-atlas', roster[0], 'user', '[Feishu · Kada Liao · Launch room]\nstatus?');
  hub.noteReply('session-atlas', 'On track.');
  await flush(30);
  assert.deepEqual(sentTo('oc_grp').at(-1), { path: '/open-apis/im/v1/messages/om_grp_q/reply', chat: undefined, type: 'post', text: 'On track.' });

  // Feishu pushes the DM again, now and after a restart: it is not handled twice
  const count = delivered.length;
  ws.push(eventFrame(receive({ text: 'plan the launch', id: 'om_plan', time: 1_800_000_000_000 })));
  await flush(30);
  await hub.stopAll();
  const again = createChannels({ ...deps });
  again.sync();
  await flush();
  kit.sockets.at(-1).open();
  await flush(20);
  kit.sockets.at(-1).push(eventFrame(receive({ text: 'plan the launch', id: 'om_plan', time: 1_800_000_000_000 })));
  kit.sockets.at(-1).push(eventFrame(receive({ text: 'and the budget', time: 1_800_000_000_200 })));
  await flush(30);
  assert.deepEqual(delivered.slice(count).map((d) => d.body), ['and the budget']);
  await again.stopAll();

  const everything = JSON.stringify([logs, hub.view(roster[0]), again.view(roster[0])]);
  assert.equal(everything.includes(SECRET), false);
  assert.equal(everything.includes(TICKET), false);
});

test('with the hub: a paired person\'s images reach the bot with the text; a stranger\'s, an unaddressed and a repeated message\'s are never read', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const file = join(mkdtempSync(join(tmpdir(), 'bots-feishu-img-')), 'channels.json');
  const platform = fakePlatform({
    routes: {
      'GET /open-apis/im/v1/messages/*': (call) => {
        if (!call.path.includes('/resources/')) return null;
        return call.path.endsWith('/img_bad') ? reply(400, { code: 234003, msg: 'File not in msg.' }) : bytesReply(PNG_BYTES);
      },
    },
  });
  const kit = socketKit();
  const roster = [{ id: 'atlas', handle: 'atlas', name: 'Atlas', role: 'primary', persona: '', apps: [{ id: 'fs', template: 'feishu-chat', serverName: 'feishu-chat', enabled: true, values: { appId: APP_ID, appSecret: SECRET } }] }];
  const delivered = [];
  const hub = createChannels({
    file,
    bots: () => roster,
    entries: () => catalog(),
    deliver: async (bot, msg) => {
      delivered.push({ bot: bot.id, ...msg });
      return `session-${bot.id}`;
    },
    running: () => false,
    loadConnector: async () => ({ ...feishu, createConnector: (o) => feishu.createConnector({ ...o, fetchImpl: platform.fetchImpl, WebSocketImpl: kit.FakeSocket, apiBase: FEISHU, larkApiBase: LARK }) }),
    typingEveryMs: 60_000,
  });
  hub.sync();
  await flush();
  kit.sockets.at(-1).open();
  await flush(20);
  const ws = kit.sockets.at(-1);
  const downloads = () => platform.of('GET', /\/resources\//).length;
  const pic = (extra) => receive({ type: 'image', content: JSON.stringify({ image_key: 'img_s' }), ...extra });

  // a stranger's image is not read
  ws.push(eventFrame(pic({ chatId: 'oc_dm_may', from: MAY })));
  await flush(30);
  assert.equal(downloads(), 0);
  ws.push(eventFrame(receive({ text: hub.view(roster[0]).fs.code.code })));
  await flush(30);

  // a post with text and images: the text with [image] in place, and the images that could be read
  const content = JSON.stringify({ zh_cn: { title: '', content: [[{ tag: 'text', text: 'why does it look like this?' }], [{ tag: 'img', image_key: 'img_ok' }], [{ tag: 'img', image_key: 'img_bad' }]] } });
  ws.push(eventFrame(receive({ type: 'post', content, id: 'om_post', time: 1_800_000_000_000 })));
  await flush(40);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].body, 'why does it look like this?\n[image]\n[image]');
  assert.deepEqual(delivered[0].images.map((i) => i.mediaType), ['image/png'], 'the one Feishu would not give is left out');
  assert.deepEqual(Buffer.from(delivered[0].images[0].data), Buffer.from(PNG_BYTES));
  assert.equal(platform.of('GET', '/open-apis/im/v1/messages/om_post/resources/img_ok').length, 1);

  // an image alone is a message
  ws.push(eventFrame(pic({ id: 'om_pic', time: 1_800_000_000_100 })));
  await flush(40);
  assert.deepEqual([delivered[1].body, delivered[1].images.length], ['[image]', 1]);

  // the same message again, and an image in a group that is not for the bot: nothing read
  const before = downloads();
  ws.push(eventFrame(pic({ id: 'om_pic', time: 1_800_000_000_100 })));
  ws.push(eventFrame(pic({ chatId: 'oc_grp', chatType: 'group', id: 'om_grp_pic', time: 1_800_000_000_200 })));
  await flush(40);
  assert.equal(downloads(), before);
  assert.equal(delivered.length, 2);
  await hub.stopAll();
});

// --- chat context ---------------------------------------------------------------------

/** A message as the Open API returns it (`GET /open-apis/im/v1/messages/…`). */
const apiMsg = (id, { type = 'text', text = '', content, from = MAY, senderType = 'user', time = 1_700_000_000_000, upper, mentions } = {}) => ({
  message_id: id,
  msg_type: type,
  create_time: String(time),
  chat_id: 'oc_grp',
  sender: { id: from, id_type: senderType === 'user' ? 'open_id' : 'app_id', sender_type: senderType, tenant_key: 'tenant1' },
  body: { content: content ?? JSON.stringify({ text }) },
  ...(upper ? { upper_message_id: upper } : {}),
  ...(mentions ? { mentions } : {}),
});
const items = (...list) => reply(200, { code: 0, data: { items: list, has_more: false } });

test('messageText: every message type reads as text or a placeholder; cards give their words', () => {
  assert.equal(feishu.messageText(apiMsg('a', { text: '@_user_1 look at this', mentions: [{ key: '@_user_1', name: 'May' }] })), '@May look at this');
  assert.equal(feishu.messageText(apiMsg('b', { type: 'post', content: JSON.stringify({ title: 'Q3', content: [[{ tag: 'text', text: 'numbers ' }, { tag: 'a', text: 'doc', href: 'https://x.feishu.cn/docx/abc' }]] }) })), 'Q3\nnumbers doc (https://x.feishu.cn/docx/abc)');
  const card = { title: 'Build failed', elements: [[{ tag: 'text', text: 'main #42' }], [{ tag: 'a', text: 'logs', href: 'https://ci' }]] };
  assert.equal(feishu.messageText(apiMsg('c', { type: 'interactive', content: JSON.stringify(card) })), 'Build failed\nmain #42\nlogs');
  assert.equal(feishu.messageText(apiMsg('d', { type: 'file', content: JSON.stringify({ file_key: 'k', file_name: 'plan.pdf' }) })), '[file: plan.pdf]');
  assert.equal(feishu.messageText(apiMsg('e', { type: 'image', content: JSON.stringify({ image_key: 'img' }) })), '[image]');
  assert.equal(feishu.messageText({ ...apiMsg('f', { text: 'gone' }), deleted: true }), '[recalled]');
  assert.equal(feishu.messageText(apiMsg('g', { type: 'merge_forward', content: '"Merged and Forwarded Message"' })), feishu.FORWARDED_TEXT);
  assert.equal(feishu.messageText(apiMsg('h', { type: 'system', content: '{}' })), '');
  assert.equal(feishu.messageText(apiMsg('i18n-card', { type: 'interactive', content: JSON.stringify({ i18n: { zh_cn: { title: 'Localized card' } } }) })), 'Localized card');
});

test('messageText: reads remaining placeholders, empty values, nested card text and malformed content', () => {
  const read = (type, content = '{}') => feishu.messageText(apiMsg(`type-${type}`, { type, content }));
  assert.equal(read('folder', JSON.stringify({ file_name: 'docs' })), '[folder: docs]');
  assert.equal(read('folder'), '[folder]');
  assert.equal(read('audio'), '[voice message]');
  assert.equal(read('media', JSON.stringify({ file_name: 'demo.mp4' })), '[video: demo.mp4]');
  assert.equal(read('media'), '[video]');
  assert.equal(read('sticker'), '[sticker]');
  assert.equal(read('share_chat'), '[a shared group]');
  assert.equal(read('share_user'), '[a shared contact]');
  assert.equal(read('location', JSON.stringify({ name: 'Office' })), '[location: Office]');
  assert.equal(read('location'), '[location]');
  assert.equal(read('todo', JSON.stringify({ summary: { title: 'Review', elements: [{ text: 'check edge cases' }] } })), '[task: Review\ncheck edge cases]');
  assert.equal(read('todo', JSON.stringify({ summary: {} })), '[task]');
  assert.equal(read('interactive'), '[card]');
  assert.equal(read('other_kind'), '[other_kind]');
  assert.equal(feishu.messageText(apiMsg('empty-type', { type: '', content: 'not json' })), '');
  assert.equal(feishu.messageText(apiMsg('nameless-mention', { text: '@_user_8', mentions: [null, { key: '@_user_8' }] })), '');

  const post = { zh_cn: null, en_us: null, ja_jp: null, custom: { content: [[{ tag: 'text', text: 'custom locale' }]] } };
  assert.equal(read('post', JSON.stringify(post)), 'custom locale');

  assert.equal(feishu.messageText(null), '', 'missing messages have no type or content');
  assert.equal(
    feishu.messageText({ msg_type: 'text', body: { content: JSON.stringify({ text: '@_all and @_user_8' }) }, mentions: null }),
    '@all and',
    'unlisted mentions are removed while @all stays readable',
  );
  assert.equal(
    read('post', JSON.stringify({ content: [[{ tag: 'a', text: 'https://same.test', href: 'https://same.test' }, { tag: 'a', href: 'https://only.test' }, { tag: 'a', text: 'plain' }]] })),
    'https://same.testhttps://only.testplain',
    'links keep an identical label, a bare destination, or plain text without a destination',
  );
  assert.equal(read('interactive', '{broken'), '[card]');
  assert.equal(read('todo', JSON.stringify({ summary: null, title: 'Fallback task' })), '[task: Fallback task]');
});

test('chat context: the message a person replies to and the start of its chain are read, with names', async () => {
  const platform = fakePlatform({
    routes: {
      'GET /open-apis/im/v1/messages/om_quoted': () => items(apiMsg('om_quoted', { text: 'the Q3 numbers are in the sheet', from: MAY })),
      'GET /open-apis/im/v1/messages/om_start': () => items(apiMsg('om_start', { text: 'build failed on main', senderType: 'app', from: 'cli_other' })),
    },
  });
  const h = harness({ platform });
  await online(h);
  const at = [mention(1, BOT, 'Acme Team', 'bot')];
  h.last().push(eventFrame(receive({ chatId: 'oc_grp', chatType: 'group', text: '@_user_1 summarize this', mentions: at, id: 'om_ask', parent: 'om_quoted', root: 'om_start' })));
  await flush(40);
  assert.equal(h.messages[0].text, 'summarize this');
  assert.deepEqual(h.messages[0].context, [
    { kind: 'root', who: 'a bot', text: 'build failed on main' },
    { kind: 'quoted', who: 'May', text: 'the Q3 numbers are in the sheet' },
  ]);
  // a message that answers nothing reads nothing
  const before = platform.of('GET', /^\/open-apis\/im\/v1\/messages/).length;
  h.last().push(eventFrame(receive({ text: 'hello' })));
  await flush(30);
  assert.equal(h.messages[1].context, undefined);
  assert.equal(platform.of('GET', /^\/open-apis\/im\/v1\/messages/).length, before);
  // nor does a group message that is not for the bot
  h.last().push(eventFrame(receive({ chatId: 'oc_grp', chatType: 'group', text: 'among ourselves', parent: 'om_quoted' })));
  await flush(30);
  assert.equal(platform.of('GET', /^\/open-apis\/im\/v1\/messages/).length, before);
  await h.c.stop();
});

test('chat context falls back through English, nickname and user ID when a profile has no display name', async () => {
  const profiles = {
    ou_en_name: { name: '', en_name: 'English Name', nickname: 'nickname' },
    ou_nickname: { name: '', en_name: '', nickname: 'Nickname' },
    ou_no_name: { name: '', en_name: '', nickname: '' },
  };
  const quoted = [
    ['om_name_first', apiMsg('om_name_first', { text: 'first', from: 'ou_name_first' })],
    ['om_name_english', apiMsg('om_name_english', { text: 'english', from: 'ou_en_name' })],
    ['om_name_nickname', apiMsg('om_name_nickname', { text: 'nickname', from: 'ou_nickname' })],
    ['om_name_missing', apiMsg('om_name_missing', { text: 'missing', from: 'ou_no_name' })],
  ];
  const routes = Object.fromEntries(quoted.map(([id, item]) => [`GET /open-apis/im/v1/messages/${id}`, () => items(item)]));
  routes['GET /open-apis/contact/v3/users/*'] = (call) => {
    const id = decodeURIComponent(call.path.split('/').at(-1));
    return reply(200, { code: 0, data: { user: { open_id: id, name: id === 'ou_name_first' ? 'Display Name' : '', ...(profiles[id] ?? {}) } } });
  };
  const h = harness({ platform: fakePlatform({ routes }) });
  await online(h);
  for (const [index, [parent]] of quoted.entries()) {
    h.last().push(eventFrame(receive({ chatId: 'oc_grp', chatType: 'group', text: '@_user_1 check', mentions: [mention(1, BOT, 'Bot', 'bot')], parent, id: `om_name_request_${index}` })));
    await flush(35);
  }
  assert.deepEqual(h.messages.map((message) => message.context[0].who), ['Display Name', 'English Name', 'Nickname', 'user o_name']);
  await h.c.stop();
});

test('quoted context is clipped at the character limit without splitting emoji', async () => {
  const longQuote = '🧪'.repeat(2500);
  const platform = fakePlatform({ routes: { 'GET /open-apis/im/v1/messages/om_long_quote': () => items(apiMsg('om_long_quote', { text: longQuote, from: MAY })) } });
  const h = harness({ platform });
  await online(h);
  h.last().push(eventFrame(receive({ chatId: 'oc_grp', chatType: 'group', text: '@_user_1 summarize', mentions: [mention(1, BOT, 'Bot', 'bot')], parent: 'om_long_quote' })));
  await flush(40);
  assert.equal([...h.messages[0].context[0].text].length, 2000);
  assert.ok(h.messages[0].context[0].text.endsWith('…'));
  assert.equal(h.messages[0].context[0].text.length, 3999, 'the limit counts Unicode characters, not UTF-16 code units');
  await h.c.stop();
});

test('a context lookup failure does not block its incoming message', async () => {
  let failClock = false;
  const platform = fakePlatform({ routes: { 'GET /open-apis/im/v1/messages/om_clock_quote': () => items(apiMsg('om_clock_quote', { text: 'quoted text', from: MAY })) } });
  const h = harness({
    platform,
    now: () => {
      if (failClock && new Error().stack.includes('senderOf')) throw new Error('synthetic clock failure');
      return 1_700_000_000_000;
    },
  });
  await online(h);
  failClock = true;
  h.last().push(eventFrame(receive({ text: 'reply still arrives', parent: 'om_clock_quote', root: 'om_clock_quote' })));
  await flush(40);
  assert.equal(h.messages[0].text, 'reply still arrives');
  assert.equal(h.messages[0].context, undefined);
  assert.ok(h.logs.some((line) => line.includes('no chat context (synthetic clock failure)')));
  await h.c.stop();
});

test('chat context: a message in a topic comes with the topic\'s start and its earlier messages, oldest first', async () => {
  const platform = fakePlatform({
    routes: {
      'GET /open-apis/im/v1/messages/om_root': () => items(apiMsg('om_root', { text: 'should we ship Friday?', from: KADA, time: 1_700_000_000_001 })),
      'GET /open-apis/im/v1/messages/om_root2': () => items(apiMsg('om_root2', { text: 'topic root', senderType: 'system' })),
      'GET /open-apis/im/v1/messages/om_quote2': () => items(apiMsg('om_quote2', { text: 'quoted item', senderType: 'system' })),
      'GET /open-apis/im/v1/messages': (call) => {
        const q = new URLSearchParams(call.search);
        assert.equal(q.get('container_id_type'), 'thread');
        assert.equal(q.get('sort_type'), 'ByCreateTimeDesc');
        if (q.get('container_id') === 'omt_7') {
          return items(
            apiMsg('om_later', { text: 'written after', time: 1_700_000_009_999 }),
            apiMsg('om_now', { text: 'the message itself', from: KADA, time: 1_700_000_000_500 }),
            apiMsg('om_2', { text: 'QA is still on it', time: 1_700_000_000_003 }),
            apiMsg('om_1', { text: 'the migration is done', time: 1_700_000_000_002 }),
          );
        }
        assert.equal(q.get('container_id'), 'omt_8');
        return items(apiMsg('om_previous2', { text: 'earlier topic message' }));
      },
    },
  });
  const h = harness({ platform });
  await online(h);
  const at = [mention(1, BOT, 'Acme Team', 'bot')];
  h.last().push(eventFrame(receive({ chatId: 'oc_grp', chatType: 'group', text: '@_user_1 what do you think?', mentions: at, id: 'om_now', parent: 'om_root', root: 'om_root', thread: 'omt_7', time: 1_700_000_000_500 })));
  await flush(40);
  assert.deepEqual(h.messages[0].context, [
    { kind: 'topic', who: 'Kada Liao', text: 'should we ship Friday?' },
    { kind: 'topic', who: 'May', text: 'the migration is done' },
    { kind: 'topic', who: 'May', text: 'QA is still on it' },
  ]);
  h.last().push(eventFrame(receive({ chatId: 'oc_grp', chatType: 'group', text: '@_user_1 follow up', mentions: at, id: 'om_current2', parent: 'om_quote2', root: 'om_root2', thread: 'omt_8', time: 1_700_000_000_600 })));
  await flush(40);
  assert.deepEqual(h.messages[1].context, [
    { kind: 'topic', who: 'someone', text: 'topic root' },
    { kind: 'topic', who: 'May', text: 'earlier topic message' },
    { kind: 'quoted', who: 'someone', text: 'quoted item' },
  ]);
  await h.c.stop();
});

test('chat context: chat history forwarded to the bot is read, and stands as the message', async () => {
  const platform = fakePlatform({
    routes: {
      'GET /open-apis/im/v1/messages/om_fwd': () =>
        items(
          apiMsg('om_fwd', { type: 'merge_forward', content: '"Merged and Forwarded Message"', from: KADA }),
          apiMsg('om_c1', { text: 'can we move the launch?', upper: 'om_fwd' }),
          apiMsg('om_c2', { type: 'file', content: JSON.stringify({ file_name: 'timeline.xlsx' }), from: KADA, upper: 'om_fwd' }),
        ),
    },
  });
  const h = harness({ platform });
  await online(h);
  h.last().push(eventFrame(receive({ type: 'merge_forward', content: '"Merged and Forwarded Message"', id: 'om_fwd' })));
  await flush(40);
  assert.equal(h.messages[0].text, feishu.FORWARDED_TEXT);
  assert.equal(h.messages[0].forwarded, true);
  assert.deepEqual(h.messages[0].context, [
    { kind: 'forwarded', who: 'May', text: 'can we move the launch?' },
    { kind: 'forwarded', who: 'Kada Liao', text: '[file: timeline.xlsx]' },
  ]);
  await h.c.stop();
});

test('chat context without the permission: the message goes on without it, the advice is logged once, and it stops asking', async () => {
  const platform = fakePlatform({
    routes: { 'GET /open-apis/im/v1/messages/*': () => reply(400, { code: 99991672, msg: 'Access denied. One of the following scopes is required: [im:message:readonly]' }) },
  });
  const h = harness({ platform });
  await online(h);
  h.last().push(eventFrame(receive({ text: 'about this', parent: 'om_q1', root: 'om_q1' })));
  h.last().push(eventFrame(receive({ text: 'and this', parent: 'om_q2', root: 'om_q2' })));
  await flush(40);
  assert.deepEqual(h.messages.map((m) => [m.text, m.context]), [['about this', undefined], ['and this', undefined]]);
  assert.equal(platform.of('GET', /^\/open-apis\/im\/v1\/messages\//).length, 1, 'a missing permission stops the look-ups');
  assert.equal(h.logs.filter((l) => /im:message:readonly/.test(l) && /no chat context/.test(l)).length, 1);
  assertNoSecrets(h);
  await h.c.stop();
});

test('chat context that is slow does not hold the message up', async () => {
  const platform = fakePlatform({ routes: { 'GET /open-apis/im/v1/messages/om_slow': () => new Promise(() => {}) } });
  const h = harness({ platform });
  await online(h);
  h.last().push(eventFrame(receive({ text: 'about that', parent: 'om_slow', root: 'om_slow' })));
  await flush(30);
  assert.equal(h.messages.length, 0);
  await h.clock.tick(6000);
  assert.deepEqual(h.messages.map((m) => [m.text, m.context]), [['about that', undefined]]);
  await h.c.stop();
});

test('message text handles missing bodies and empty post links', () => {
  assert.equal(feishu.messageText({ msg_type: 'text' }), '');
  const post = normalizeEvent(
    receive({ type: 'post', content: JSON.stringify({ title: 'Release notes', content: [[{ tag: 'a', text: '', href: '' }]] }) }).event,
    { botOpenId: BOT },
  );
  assert.equal(post.text, 'Release notes');
});

test('socket and message handlers contain null throws and rejected promises', async () => {
  let behavior = 'async-null';
  const h = harness({ onMessage: () => {
    if (behavior === 'async-null') return Promise.reject(null);
    if (behavior === 'async-error') return Promise.reject(new Error('async handler failed'));
    throw null;
  } });
  await online(h);
  const ws = h.last();
  ws.send = () => { throw null; };
  ws.push(eventFrame(receive({ id: 'om_async_failure' })));
  ws.emit('message', { data: { arrayBuffer: async () => { throw null; } } });
  await flush(30);
  assert.ok(h.logs.includes('feishu: a message handler failed: null'));
  assert.ok(h.logs.includes('feishu: null'));
  assert.ok(h.logs.includes('feishu: could not send a frame: null'));

  behavior = 'async-error';
  ws.push(eventFrame(receive({ id: 'om_async_error' })));
  await flush(30);
  assert.ok(h.logs.includes('feishu: a message handler failed: async handler failed'));

  behavior = 'sync-null';
  ws.push(eventFrame(receive({ id: 'om_sync_failure' })));
  await flush(30);
  assert.ok(h.logs.includes('feishu: a message handler failed: null'));
  await h.c.stop();
});

test('a synchronous socket callback can contain a thrown value without a message', async () => {
  const clock = fakeClock();
  const h = harness({
    setTimeoutImpl: (fn, ms) => {
      if (ms === 120_000) throw null;
      return clock.setTimeout(fn, ms);
    },
    clearTimeoutImpl: clock.clearTimeout,
  });
  const starting = h.c.start();
  await flush();
  h.last().open();
  await starting;
  assert.ok(h.logs.includes('feishu: null'));
  await h.c.stop();
});

test('a WebSocket constructor failure without a message remains retryable', async () => {
  class NullThrowSocket {
    constructor() { throw null; }
  }
  const h = harness({ WebSocketImpl: NullThrowSocket });
  const starting = h.c.start();
  await flush();
  assert.ok(h.statuses.at(-1).detail.includes('could not open the Feishu connection: null'));
  await h.c.stop();
  await assert.rejects(starting, /connector was stopped/);
});

test('inbound and sender-name caches evict their oldest entries at capacity', async () => {
  const h = harness();
  await online(h);
  const total = 2001;
  const first = { chatId: 'oc_cache_0', from: 'ou_cache_0', id: 'om_cache_0' };
  for (let i = 0; i < total; i += 1) {
    h.last().push(eventFrame(receive({ chatId: `oc_cache_${i}`, from: `ou_cache_${i}`, id: `om_cache_${i}` })));
  }
  for (let i = 0; i < 30_000 && h.messages.length < total; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.messages.length, total, 'all unique inbound messages are delivered');
  assert.equal(h.platform.of('GET', /^\/open-apis\/contact\/v3\/users\//).length, total);

  h.last().push(eventFrame(receive(first)));
  for (let i = 0; i < 100 && h.messages.length < total + 1; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.messages.length, total + 1, 'the oldest message id is accepted after it leaves the bounded replay cache');
  assert.equal(h.platform.of('GET', /^\/open-apis\/contact\/v3\/users\//).length, total + 1, 'the oldest sender name is fetched again after cache eviction');
  await h.c.stop();
});

test('stopping during pending sign-in or bot metadata calls settles startup without reconnecting', async () => {
  let releaseSignIn;
  const signInPlatform = fakePlatform({ routes: {
    'POST /open-apis/auth/v3/tenant_access_token/internal': () => new Promise((resolve) => { releaseSignIn = resolve; }),
  } });
  const signingIn = harness({ platform: signInPlatform, larkApiBase: '' });
  const signInStart = signingIn.c.start();
  await flush();
  assert.equal(typeof releaseSignIn, 'function');
  await signingIn.c.stop();
  releaseSignIn(reply(200, { code: 10015, msg: 'expired during shutdown' }));
  await assert.rejects(signInStart, /connector was stopped/);

  for (const response of [
    { code: 99991663, msg: 'token expired during shutdown' },
    { code: 0, bot: { open_id: BOT, app_name: 'Acme Team', activate_status: 2 } },
  ]) {
    let releaseBot;
    const platform = fakePlatform({ routes: {
      'GET /open-apis/bot/v3/info': () => new Promise((resolve) => { releaseBot = resolve; }),
    } });
    const h = harness({ platform });
    const starting = h.c.start();
    await flush();
    h.last().open();
    await flush();
    assert.equal(typeof releaseBot, 'function');
    await h.c.stop();
    releaseBot(reply(200, response));
    await assert.rejects(starting, /connector was stopped/);
  }
});

test('endpoint errors use HTTP diagnostics and a valid URL without service_id uses zero', async () => {
  for (const { status, body, expected } of [
    { status: 502, body: null, expected: 'HTTP 502' },
    { status: 500, body: { code: 12001 }, expected: 'HTTP 500 (code 12001)' },
  ]) {
    const platform = fakePlatform({ routes: {
      'POST /callback/ws/endpoint': () => reply(status, body),
    } });
    const h = harness({ platform });
    const starting = h.c.start();
    await flush();
    assert.match(h.statuses.at(-1).detail, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    await h.c.stop();
    await assert.rejects(starting, /connector was stopped/);
  }

  const platform = fakePlatform({ routes: {
    'POST /callback/ws/endpoint': () => reply(200, { code: 0, data: { URL: 'wss://socket.test/ws/v2', ClientConfig: {} } }),
  } });
  const h = harness({ platform });
  const starting = h.c.start();
  await flush();
  h.last().open();
  await starting;
  assert.equal(h.last().pings()[0].service, 0);
  await h.c.stop();
});

test('event frames tolerate omitted headers and payloads, expire fragments, and read legacy event types', async () => {
  const h = harness();
  await online(h);
  const ws = h.last();
  ws.push({ SeqID: 1, LogID: 1, service: 77, method: 1, headers: [] });
  await flush();
  assert.ok(h.logs.some((line) => line.includes('ignored an unreadable event (no type)')));
  assert.equal(ws.acks().length, 1);

  const part = () => ({
    SeqID: 2,
    LogID: 2,
    service: 77,
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'sum', value: '2' }, { key: 'seq', value: '0' }],
    payload: enc.encode('{'),
  });
  ws.push(part());
  await flush();
  await h.clock.tick(10_001);
  ws.push(part());
  await flush();

  const legacy = receive({ id: 'om_legacy_event_type', text: 'legacy event envelope' });
  delete legacy.header;
  legacy.event.type = 'im.message.receive_v1';
  ws.push(eventFrame(legacy));
  await flush(30);
  assert.ok(h.messages.some((message) => message.messageId === 'om_legacy_event_type'));
  await h.c.stop();
});

test('a message received before bot metadata loads uses the empty bot-id fallback', async () => {
  let releaseBot;
  const platform = fakePlatform({ routes: {
    'GET /open-apis/bot/v3/info': () => new Promise((resolve) => { releaseBot = resolve; }),
  } });
  const h = harness({ platform });
  const starting = h.c.start();
  await flush();
  h.last().open();
  await flush();
  assert.equal(typeof releaseBot, 'function');
  h.last().push(eventFrame(receive({ id: 'om_before_bot_metadata', text: 'hello early' })));
  await flush(30);
  assert.ok(h.messages.some((message) => message.messageId === 'om_before_bot_metadata'));
  releaseBot(reply(200, { code: 0, bot: { open_id: BOT, app_name: 'Acme Team', activate_status: 2 } }));
  await starting;
  await h.c.stop();
});

test('stopping during chat-context lookup prevents delivery when the lookup returns', async () => {
  let releaseContext;
  const platform = fakePlatform({ routes: {
    'GET /open-apis/im/v1/messages/om_pending_context': () => new Promise((resolve) => { releaseContext = resolve; }),
  } });
  const h = harness({ platform });
  await online(h);
  h.last().push(eventFrame(receive({ id: 'om_context_parent', parent: 'om_pending_context', root: 'om_pending_context', text: 'reply' })));
  await flush(30);
  assert.equal(typeof releaseContext, 'function');
  await h.c.stop();
  releaseContext(items(apiMsg('om_pending_context', { text: 'parent context' })));
  await flush(40);
  assert.equal(h.messages.length, 0);
});

test('stopping as the socket opens prevents bot metadata loading', async () => {
  const h = harness();
  const starting = h.c.start();
  await flush();
  h.last().open();
  const stopping = h.c.stop();
  await stopping;
  await assert.rejects(starting, /connector was stopped/);
  assert.equal(h.platform.of('GET', '/open-apis/bot/v3/info').length, 0);
});

test('a stop during endpoint lookup ignores its eventual success or failure', async () => {
  for (const result of [
    reply(200, { code: 0, data: { URL: 'wss://socket.test/ws/v2' } }),
    reply(502, null),
  ]) {
    let releaseEndpoint;
    const platform = fakePlatform({ routes: {
      'POST /callback/ws/endpoint': () => new Promise((resolve) => { releaseEndpoint = resolve; }),
    } });
    const h = harness({ platform });
    const starting = h.c.start();
    await flush();
    assert.equal(typeof releaseEndpoint, 'function');
    await h.c.stop();
    releaseEndpoint(result);
    await assert.rejects(starting, /connector was stopped/);
    assert.equal(h.sockets.length, 0);
  }
});

test('late callbacks and timers from a replaced WebSocket are ignored', async () => {
  const tasks = [];
  const kit = socketKit();
  const h = harness({
    socketKit: kit,
    setTimeoutImpl: (fn, ms) => {
      const task = { fn, ms };
      tasks.push(task);
      return task;
    },
    clearTimeoutImpl: () => {},
  });
  const starting = h.c.start();
  await flush();
  const old = h.last();
  old.open();
  await starting;
  const oldPing = tasks.at(-1);
  assert.equal(oldPing.ms, 120_000);
  let releaseBytes;
  old.emit('message', { data: { arrayBuffer: () => new Promise((resolve) => { releaseBytes = resolve; }) } });
  await flush();
  old.emit('close', { code: 1008, reason: 'replaced by a new connection' });
  assert.ok(h.statuses.some((status) => status.detail?.includes('replaced by a new connection')));
  const reconnect = tasks.at(-1);
  assert.equal(reconnect.ms, 1000);
  reconnect.fn();
  await flush(30);
  assert.equal(h.sockets.length, 2);

  old.open();
  old.emit('close', { code: 1006, reason: 'late close' });
  old.push(eventFrame(receive({ id: 'om_stale_socket' })));
  const pending = encodeFrame(eventFrame(receive({ id: 'om_stale_bytes' })));
  releaseBytes(pending.buffer.slice(pending.byteOffset, pending.byteOffset + pending.byteLength));
  await flush(30);
  oldPing.fn();
  assert.equal(old.acks().length, 0);
  assert.equal(h.messages.length, 0);
  await h.c.stop();
});

test('a stop while renewing a rejected tenant token suppresses the later fatal transition', async () => {
  let secretCalls = 0;
  let releaseToken;
  const platform = fakePlatform({ routes: {
    'POST /open-apis/auth/v3/tenant_access_token/internal': (call) => {
      if (call.body.app_secret !== SECRET) return null;
      secretCalls += 1;
      if (secretCalls === 2) return new Promise((resolve) => { releaseToken = resolve; });
      return null;
    },
    'POST /open-apis/im/v1/messages': () => reply(200, { code: 99991663, msg: 'expired' }),
  } });
  const h = harness({ platform });
  await online(h);
  const sending = h.c.send('oc_dm_kada', 'hello');
  await flush(30);
  assert.equal(typeof releaseToken, 'function');
  await h.c.stop();
  releaseToken(reply(200, { code: 10015, msg: 'secret rejected after stop' }));
  await assert.rejects(sending, /secret rejected after stop/);
  assert.ok(h.statuses.some((status) => status.state === 'stopped'));
});

test('generic credential failures retain platform codes', async () => {
  const platform = fakePlatform({ routes: {
    'POST /open-apis/auth/v3/tenant_access_token/internal': () => reply(200, { code: 12001 }),
  } });
  const h = harness({ platform, larkApiBase: '' });
  const starting = h.c.start();
  await flush();
  assert.ok(h.statuses.at(-1).detail.includes('sign-in failed: HTTP 200 (code 12001)'));
  await h.c.stop();
  await assert.rejects(starting, /connector was stopped/);
});

test('chat context tolerates null senders, duplicate ids, missing ids and malformed API shapes', async () => {
  const forwardId = 'om_sparse_forward';
  const platform = fakePlatform({ routes: {
    'GET /open-apis/bot/v3/info': () => reply(200, { code: 0, bot: { open_id: BOT, app_name: '', activate_status: 2 } }),
    'GET /open-apis/contact/v3/users/*': () => reply(200, { code: 0, data: null }),
    'GET /open-apis/im/v1/messages/*': (call) => {
      const id = call.path.split('/').at(-1);
      if (id === forwardId) {
        return items(
          apiMsg('om_our_app', { text: 'from our app', upper: forwardId, senderType: 'app', from: APP_ID }),
          apiMsg('om_external_app', { text: 'from another app', upper: forwardId, senderType: 'app', from: 'cli_other' }),
          { msg_type: 'text', body: { content: JSON.stringify({ text: 'without a message id' }) }, sender: { sender_type: 'app', id: 'cli_other' }, upper_message_id: forwardId },
          apiMsg('om_duplicate', { text: 'first copy', upper: forwardId, senderType: 'app', from: 'cli_other' }),
          apiMsg('om_duplicate', { text: 'duplicate copy', upper: forwardId, senderType: 'app', from: 'cli_other' }),
          { message_id: 'om_null_sender', msg_type: 'text', body: { content: JSON.stringify({ text: 'unknown sender' }) }, sender: null, upper_message_id: forwardId },
          apiMsg('om_no_words', { type: 'system', content: '{}', upper: forwardId }),
          null,
        );
      }
      return reply(200, { code: 0, data: { items: { invalid: 'not an array' } } });
    },
    'GET /open-apis/im/v1/messages': () => reply(200, { code: 0, data: { items: { invalid: 'not an array' } } }),
  } });
  const h = harness({ platform });
  await online(h);
  h.last().push(eventFrame(receive({ type: 'merge_forward', content: '"Forwarded"', id: forwardId })));
  await flush(40);
  assert.equal(h.messages[0].userName, `user ${KADA.slice(-6)}`);
  assert.deepEqual(h.messages[0].context, [
    { kind: 'forwarded', who: 'this bot', text: 'from our app' },
    { kind: 'forwarded', who: 'a bot', text: 'from another app' },
    { kind: 'forwarded', who: 'a bot', text: 'without a message id' },
    { kind: 'forwarded', who: 'a bot', text: 'first copy' },
    { kind: 'forwarded', who: 'someone', text: 'unknown sender' },
  ]);

  h.last().push(eventFrame(receive({ type: 'merge_forward', content: '"Forwarded"', id: 'om_bad_items' })));
  h.last().push(eventFrame(receive({ thread: 'omt_bad_items', text: 'topic list shape' })));
  await flush(40);
  assert.equal(h.messages.length, 3);
  assert.equal(h.messages[1].context, undefined);
  assert.equal(h.messages[2].context, undefined);
  await h.c.stop();
});

test('a missing topic-read permission turns off later topic list requests', async () => {
  let lists = 0;
  const platform = fakePlatform({ routes: {
    'GET /open-apis/im/v1/messages': () => {
      lists += 1;
      return reply(403, { code: 99991672, msg: 'scope required: im:message.group_msg' });
    },
  } });
  const h = harness({ platform });
  await online(h);
  h.last().push(eventFrame(receive({ thread: 'omt_first', text: 'topic one' })));
  h.last().push(eventFrame(receive({ thread: 'omt_second', text: 'topic two' })));
  await flush(40);
  assert.equal(h.messages.length, 2);
  assert.equal(lists, 1);
  assert.ok(h.logs.some((line) => line.includes('no chat context (Feishu topic lookup')));
  await h.c.stop();
});

test('topic context keeps the newest entries within the shared text budget', async () => {
  const threadId = 'omt_budget';
  const parentId = 'om_topic_start';
  const long = 'x'.repeat(800);
  const platform = fakePlatform({ routes: {
    'GET /open-apis/im/v1/messages/om_topic_start': () => items(apiMsg(parentId, { text: long, senderType: 'app', from: 'cli_other' })),
    'GET /open-apis/im/v1/messages': () => items(...Array.from({ length: 10 }, (_, i) => apiMsg(`om_topic_${i}`, { text: long, time: 1_699_999_000_000 + i, upper: undefined, senderType: 'app', from: 'cli_other' }))),
  } });
  const h = harness({ platform });
  await online(h);
  h.last().push(eventFrame(receive({ thread: threadId, parent: parentId, root: parentId, text: 'review this topic' })));
  await flush(50);
  assert.equal(h.messages.length, 1);
  assert.equal(h.messages[0].context.length, 10);
  assert.ok(h.messages[0].context.every((item) => item.text.length === 800));
  await h.c.stop();
});

test('a context-only clock failure is contained and does not block the incoming message', async () => {
  let armed = false;
  let calls = 0;
  const clock = fakeClock();
  const platform = fakePlatform({ routes: {
    'GET /open-apis/im/v1/messages/om_clock_quote': () => items(apiMsg('om_clock_quote', { text: 'quoted context', from: MAY })),
  } });
  const h = harness({
    platform,
    now: () => {
      if (armed && ++calls === 4) throw null;
      return clock.now();
    },
  });
  await online(h);
  h.last().push(eventFrame(receive({ id: 'om_clock_warmup', text: 'warm name cache' })));
  await flush(30);
  armed = true;
  h.last().push(eventFrame(receive({ id: 'om_clock_failure', parent: 'om_clock_quote', root: 'om_clock_quote', text: 'still delivered' })));
  await flush(40);
  assert.ok(h.logs.includes('feishu: no chat context (null)'));
  assert.ok(h.messages.some((message) => message.messageId === 'om_clock_failure'));
  await h.c.stop();
});

test('a context API failure with no Error message is logged safely', async () => {
  let armed = false;
  let calls = 0;
  const clock = fakeClock();
  const h = harness({
    now: () => {
      if (armed && ++calls === 5) throw { code: 99991672 };
      return clock.now();
    },
  });
  await online(h);
  h.last().push(eventFrame(receive({ id: 'om_context_error_warmup' })));
  await flush(30);
  armed = true;
  h.last().push(eventFrame(receive({ id: 'om_context_error', parent: 'om_missing_quote', root: 'om_missing_quote' })));
  await flush(40);
  assert.ok(h.logs.some((line) => line.includes('no chat context ([object Object])') && line.includes('im:message:readonly')), JSON.stringify(h.logs));
  assert.ok(h.messages.some((message) => message.messageId === 'om_context_error'));
  await h.c.stop();
});

test('image and typing APIs tolerate empty successful data and non-Error failures', async () => {
  let noReactionId = true;
  let failImageWithMarker = true;
  const platform = fakePlatform();
  const fetchImpl = async (url, init) => {
    if (init?.method === 'POST' && /\/reactions$/.test(new URL(url).pathname)) {
      return noReactionId ? reply(200, { code: 0, data: null }) : reply(200, { code: 12001, msg: 'temporary reaction failure' });
    }
    if (String(url).includes('/resources/')) {
      if (failImageWithMarker) throw { answered: true };
      return reply(200, { code: 0 });
    }
    return platform.fetchImpl(url, init);
  };
  const h = harness({ platform, fetchImpl });
  await online(h);
  h.last().push(eventFrame(receive({ id: 'om_typing_empty_reaction' })));
  await flush(30);
  await h.c.typing('oc_dm_kada');
  assert.equal((await h.c.readImages({ messageId: 'om_image_marker', images: ['img_marker'] })).length, 0);
  assert.ok(h.logs.some((line) => line.includes('[object Object]')));

  await h.clock.tick(20_000);
  noReactionId = false;
  h.last().push(eventFrame(receive({ id: 'om_typing_failure' })));
  await flush(30);
  await h.c.typing('oc_dm_kada');
  assert.ok(h.logs.some((line) => line.includes('typing reaction: Feishu typing reaction: temporary reaction failure')));
  await h.c.stop();
});

test('typing reports a host rejection that has no Error message', async () => {
  let armed = false;
  let calls = 0;
  const clock = fakeClock();
  const h = harness({
    now: () => {
      if (armed && ++calls === 2) throw { code: 12001 };
      return clock.now();
    },
  });
  await online(h);
  h.last().push(eventFrame(receive({ id: 'om_typing_host_rejection' })));
  await flush(30);
  armed = true;
  await h.c.typing('oc_dm_kada');
  assert.ok(h.logs.includes('feishu: typing reaction: [object Object]'));
  await h.c.stop();
});

test('retry callbacks after stop and a constructor racing with stop do not reopen the socket', async () => {
  const tasks = [];
  class FailingSocket {
    constructor() { throw new Error('socket unavailable'); }
  }
  const h = harness({
    WebSocketImpl: FailingSocket,
    setTimeoutImpl: (fn, ms) => {
      const task = { fn, ms };
      tasks.push(task);
      return task;
    },
    clearTimeoutImpl: () => {},
  });
  const starting = h.c.start();
  await flush();
  const retry = tasks.at(-1);
  assert.equal(retry.ms, 1000);
  await h.c.stop();
  retry.fn();
  await flush();
  await assert.rejects(starting, /connector was stopped/);
  assert.equal(h.sockets.length, 0);

  let racing;
  class StopThenFailSocket {
    constructor() {
      void racing.c.stop();
      throw new Error('socket lost during shutdown');
    }
  }
  racing = harness({ WebSocketImpl: StopThenFailSocket });
  await assert.rejects(racing.c.start(), /connector was stopped/);
  assert.equal(racing.sockets.length, 0);
  assert.ok(racing.statuses.some((status) => status.state === 'stopped'));
});
