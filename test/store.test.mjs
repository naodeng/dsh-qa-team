import assert from 'node:assert/strict';
import test from 'node:test';
import fs, { mkdtempSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createStore, initialsOf, KEEP_MESSAGES, MAX_SKILLS, MAX_SKILLS_ON, MAX_TEXT, newId, normalizeBot, PALETTE, pinyinInitial, slugify } from '../lib/store.mjs';

const dirOf = () => mkdtempSync(join(tmpdir(), 'dsh-store-'));

test('store helpers normalize handles, initials, skills, apps, avatars, and bot metadata', async () => {
  assert.match(newId('bot', 35), /^bot-z[a-z0-9]{5}$/);
  assert.equal(slugify(null), 'bot');
  assert.equal(slugify('Café · Atlas'), 'cafe-atlas');
  assert.equal(slugify('中文', 'qa-bot'), 'qa-bot');
  assert.equal(initialsOf(null), '?');
  assert.equal(initialsOf('DataBot'), 'DB');
  assert.equal(initialsOf('Data Scout'), 'DS');
  assert.equal(initialsOf('atlas'), 'AT');
  assert.equal(initialsOf('Q'), 'Q');
  assert.equal(initialsOf('東京'), 'DJ');
  assert.equal(pinyinInitial('一'), 'Y');
  assert.deepEqual(PALETTE.length, 10);

  const skills = Array.from({ length: MAX_SKILLS + 2 }, (_, i) => ({ id: `s${i}`, name: `skill-${i}`, source: 'own', enabled: true }));
  const capped = normalizeBot({ name: '  ', skills, apps: [
    { name: '', serverName: 'stdio', template: 'invalid value', enabled: false, values: { token: 'secret' }, config: { url: ' https://example.com ', headers: { Authorization: 'Bearer x' }, command: ' runner ', args: [1, null], env: { HOME: '/tmp', empty: null } } },
    { name: 'bad app', serverName: 'invalid.name' },
  ], avatar: { kind: 'image', url: '/__dsh_bots/avatar/abc', source: 'ai', color: ' #abc ' }, tools: { deny: ['x', '', 'x'], routerAllow: ['y', 'y'] }, model: { provider: 'vendor', model: 'm', reasoningEffort: 'high' }, sessionId: '', team: 'qa-team', roleId: 'qa.role', lead: true }, undefined, 2);
  assert.equal(capped.name, 'New bot');
  assert.equal(capped.handle, '');
  assert.equal(capped.skills.length, MAX_SKILLS);
  assert.equal(capped.skills.filter((skill) => skill.enabled).length, MAX_SKILLS_ON);
  assert.equal(capped.apps.length, 1);
  assert.equal(capped.apps[0].template, 'mcp-stdio');
  assert.equal(capped.apps[0].name, 'stdio');
  assert.deepEqual(capped.apps[0].config, { url: 'https://example.com', headers: { Authorization: 'Bearer x' }, command: 'runner', args: ['1', 'null'], env: { HOME: '/tmp' } });
  assert.deepEqual(capped.tools, { deny: ['x'], routerAllow: ['y'] });
  assert.deepEqual(capped.model, { provider: 'vendor', model: 'm', reasoningEffort: 'high' });
  assert.equal(capped.sessionId, null);
  assert.equal(capped.avatar.kind, 'image');
  assert.equal(capped.avatar.source, 'ai');
  assert.equal(capped.team, 'qa-team');
  assert.equal(capped.roleId, 'qa.role');
  assert.equal(capped.lead, true);

  const updated = normalizeBot({ team: 'new-team', name: '', skills: [null, {}, { name: 'DSH skill', source: 'dsh', content: 'discarded' }, { name: 'Imported', source: 'import', origin: 'https://example.com/s', dir: '/skills/s', linked: true, from: 'magpie' }, { name: 'Imported', source: 'import', origin: 'https://example.com/s', dir: '/skills/s' }], apps: [], tools: { deny: ['read'], routerAllow: [] }, model: { provider: 'p', model: 'm', reasoningEffort: 'NOT_OK' } }, { ...capped, skills: [] });
  assert.equal(updated.name, 'New bot');
  assert.equal(updated.skills.some((skill) => skill.name === 'DSH skill' && skill.content === ''), true);
  assert.equal(updated.skills.filter((skill) => skill.origin === 'https://example.com/s').length, 1);
  assert.equal(updated.skills.find((skill) => skill.name === 'Imported').linked, true);
  assert.equal(updated.skills.find((skill) => skill.name === 'Imported').from, 'magpie');
  assert.deepEqual(updated.tools, { deny: ['read'] });
  assert.deepEqual(updated.model, { provider: 'p', model: 'm' });
  assert.equal(updated.lead, undefined, 'a moved bot must be explicitly assigned as the new lead');
  assert.equal(updated.role, 'bot');
  assert.equal(normalizeBot({ team: 'qa', lead: true }, capped).lead, true, 'keeping the same team keeps its lead');
  assert.equal(normalizeBot({ lead: true }, capped).lead, true, 'an update that omits team leaves the team in place');
  const inheritedTeam = Object.assign(Object.create({ team: null }), { lead: true });
  assert.equal(normalizeBot(inheritedTeam, { id: 'lead', team: 'qa', lead: true, role: 'bot' }).lead, true);
  assert.equal(normalizeBot(null).name, 'New bot');
  assert.equal(normalizeBot({ skills: [{ name: 'Default source' }] }).skills[0].source, 'own');
  assert.equal(normalizeBot({ avatar: { text: ' xy ' } }).avatar.text, 'XY');
  assert.equal(normalizeBot({ avatar: { text: ' ' } }).avatar.text, undefined);
  assert.deepEqual(normalizeBot({ avatar: { kind: 'image', url: '/elsewhere/image.png', source: 'external' } }).avatar, { kind: 'initials', color: PALETTE[0] });
  assert.equal(normalizeBot({ apps: [{ serverName: 'http', template: 'mcp-http' }] }).apps[0].template, 'mcp-http');
  assert.equal(normalizeBot({ avatar: { kind: 'image', url: '/__dsh_bots/avatar/external', source: 'external' } }).avatar.source, undefined);

  const previous = skills.slice(0, 3).map((skill) => ({ ...skill, enabled: true }));
  const listed = [...previous.map((skill) => ({ ...skill })), ...skills.slice(3, MAX_SKILLS_ON + 1).map((skill) => ({ ...skill, enabled: true }))];
  const fair = normalizeBot({ name: 'Fair', skills: listed }, { id: 'keep', skills: previous }, 1).skills;
  assert.deepEqual(fair.slice(0, 3).map((skill) => skill.enabled), [true, true, true]);
  assert.ok(fair.filter((skill) => skill.enabled).length <= MAX_SKILLS_ON);
});

test('pinyin falls back to Han initials when the platform collation service is unavailable', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(Intl, 'Collator');
  try {
    Object.defineProperty(Intl, 'Collator', { ...descriptor, value: function CollatorUnavailable() { throw new Error('collation unavailable'); } });
    const fresh = await import(`../lib/store.mjs?collator-failure=${Date.now()}`);
    assert.equal(fresh.pinyinInitial('阿'), '');
    assert.equal(fresh.initialsOf('阿里'), '阿里');
    assert.equal(fresh.initialsOf('A 阿'), 'A阿');
  } finally {
    Object.defineProperty(Intl, 'Collator', descriptor);
  }
});

test('the roster store normalizes, validates, updates, and notifies without duplicate primaries or leads', () => {
  const dir = dirOf();
  const store = createStore(dir);
  const events = [];
  const off = store.onChange(() => events.push(store.version()));
  store.onChange(() => { throw new Error('listener failure'); });

  const first = store.save({ name: 'Atlas', team: 'qa', lead: true, sessionId: 'session-a' });
  assert.equal(first.role, 'primary');
  assert.equal(store.find(`@${first.handle}`).id, first.id);
  assert.equal(store.find(first.name).id, first.id);
  assert.equal(store.find(first.id).id, first.id);
  assert.equal(store.find(null), undefined);
  assert.equal(store.bySession('session-a').id, first.id);
  assert.equal(store.bySession(''), undefined);
  assert.equal(store.find(''), undefined);
  assert.equal(store.find('missing'), undefined);

  store.save({ name: 'Atlas-2', handle: 'atlas-2', team: 'qa', lead: true });
  const third = store.save({ name: 'Atlas' });
  assert.equal(third.handle, 'atlas-3');
  assert.equal(store.get(first.id).lead, undefined);
  assert.equal(store.primary().id, first.id);
  assert.throws(() => store.save({ id: 'missing', name: 'Missing' }), /no bot with id/);
  assert.throws(() => store.save({ name: 'Bad', handle: 'bad_handle' }), /must be lowercase/);
  assert.throws(() => store.save({ name: 'Duplicate explicit', handle: first.handle }), /is taken/);
  assert.throws(() => store.save({ name: 'Duplicate apps', apps: [{ serverName: 'same' }, { serverName: 'same' }] }), /two apps share/);
  assert.throws(() => store.save({ id: first.id, handle: third.handle }), /is taken/);

  const fourth = store.save({ name: 'Fourth', role: 'primary' });
  assert.equal(store.primary().id, fourth.id);
  assert.equal(store.get(first.id).role, 'bot');
  const revised = store.save({ id: first.id, name: 'Atlas Revised', team: 'qa', lead: true, role: 'primary' });
  assert.equal(revised.id, first.id);
  assert.equal(store.list().filter((bot) => bot.role === 'primary').length, 1);
  assert.equal(store.primary().id, first.id);
  assert.equal(store.patch('missing', { bio: 'missing' }), undefined);
  assert.equal(store.patch(first.id, { sessionId: 'session-b' }).sessionId, 'session-b');
  assert.equal(store.bySession('session-b').id, first.id);
  assert.equal(store.setPrimary('missing'), false);
  assert.equal(store.setPrimary(third.id), true);
  assert.equal(store.get(third.id).role, 'primary');
  assert.equal(store.get(third.id).lead, undefined);
  assert.equal(store.remove('missing'), undefined);
  assert.equal(store.remove(third.id).id, third.id);
  assert.equal(store.primary().id, first.id);
  assert.equal(events.length, store.version());
  assert.equal(off(), true);
  assert.equal(off(), false);
});

test('roster reload tolerates malformed files and sees valid external changes', () => {
  const invalidJson = dirOf();
  writeFileSync(join(invalidJson, 'bots.json'), '{broken');
  const malformed = createStore(invalidJson);
  assert.deepEqual(malformed.list(), []);
  assert.equal(malformed.messageCount(), 0);

  const invalidShape = dirOf();
  writeFileSync(join(invalidShape, 'bots.json'), JSON.stringify({ version: 5, bots: {} }));
  assert.deepEqual(createStore(invalidShape).list(), []);

  const missingVersion = dirOf();
  writeFileSync(join(missingVersion, 'bots.json'), JSON.stringify({ bots: [{ id: 'bot-no-version', name: 'No version', handle: 'no-version' }] }));
  assert.equal(createStore(missingVersion).version(), 0);

  const dir = dirOf();
  mkdirSync(join(dir, 'messages.jsonl'));
  assert.equal(createStore(dir).messageCount(), 0);
  fs.rmSync(join(dir, 'messages.jsonl'), { recursive: true });
  const store = createStore(dir);
  store.save({ name: 'First' });
  const file = join(dir, 'bots.json');
  const external = JSON.parse(readFileSync(file, 'utf8'));
  external.version += 1;
  external.bots.push({ id: 'bot-external', name: 'External', handle: 'external', role: 'bot' });
  writeFileSync(file, JSON.stringify(external));
  const future = new Date(Date.now() + 5000);
  utimesSync(file, future, future);
  assert.equal(store.find('External').id, 'bot-external');
});

test('message logs patch rows, filter chats, carry roots, and read replies', () => {
  const dir = dirOf();
  const rows = [
    { id: 'old-root', at: 1, from: 'bot-a', to: 'user', kind: 'user', text: 'Start' },
    { id: 'reply-a', at: 2, from: 'bot-a', to: 'user', kind: 'reply', text: 'Answer', topic: 'old-root' },
    { id: 'moved-a', at: 3, from: 'user', to: 'bot-a', chat: 'bot-a', kind: 'user', text: 'Moved', movedTo: 'old-root' },
    { id: 'hidden-a', at: 4, from: 'bot-a', to: 'user', hidden: true, text: 'Hidden' },
    { id: 'other-bot', at: 5, from: 'bot-b', to: 'user', chat: 'bot-b', text: 'Other' },
    { id: 'patched', at: 6, from: 'bot-a', to: 'user', text: 'Before' },
    { id: 'patch-missing', patch: true, text: 'ignored' },
    { id: 'bad-patch', patch: 'true', text: 'ordinary row' },
  ];
  writeFileSync(join(dir, 'messages.jsonl'), `${[...rows.map((row) => JSON.stringify(row)), { id: 'late', at: 7, from: 'bot-a', to: 'user', text: 'Late reply', topic: 'old-root' }].map((row) => typeof row === 'string' ? row : JSON.stringify(row)).concat(['{torn line}', 'null', JSON.stringify({ text: 'no id' }), JSON.stringify({ id: 'patched', patch: true, text: 'After', kind: 'reply' })]).join('\n')}\n`);
  const store = createStore(dir);
  assert.equal(store.messageCount(), 8);
  assert.equal(store.message('patched').text, 'After');
  assert.equal(store.message('absent'), undefined);
  assert.equal(store.patchMessage('absent', { text: 'No row' }), null);
  const patched = store.patchMessage('patched', { id: 'replaced', patch: true, text: 'Now' });
  assert.equal(patched.id, 'patched');
  assert.equal(patched.text, 'Now');

  const all = store.messages({ roots: false });
  assert.equal(all.length, 7);
  assert.equal(store.messages({ bot: 'bot-a' }).some((message) => message.id === 'hidden-a'), false);
  assert.equal(store.messages({ bot: 'bot-a' }).some((message) => message.id === 'other-bot'), false);
  assert.equal(store.messages({ topic: 'old-root' }).map((message) => message.id).join(','), 'old-root,reply-a,moved-a,late');
  assert.equal(store.messages({ main: true }).some((message) => message.id === 'reply-a'), false);
  assert.equal(store.messages({ main: true }).some((message) => message.id === 'old-root'), true);
  assert.deepEqual(store.messages({ limit: 0 }).slice(-1)[0].id, 'late');
  assert.equal(store.messages({ limit: '4000' }).length, 7);

  assert.equal(store.messages({ limit: 1, roots: false })[0].id, 'late');
  const rooted = store.messages({ limit: 1, roots: true });
  assert.equal(rooted[0].id, 'old-root');
  assert.equal(rooted.at(-1).id, 'late');
  assert.deepEqual(store.replies('bot-a', null).size, 0);
  const replies = store.replies('bot-a', ['old-root']);
  assert.deepEqual(replies.get('old-root').map((message) => message.id), ['reply-a', 'moved-a', 'late']);
  assert.equal(store.replies('bot-b', ['old-root']).size, 0);
});

test('message logging caps text, compacts history, and tolerates disk failures', () => {
  const dir = dirOf();
  const rows = Array.from({ length: KEEP_MESSAGES * 1.2 }, (_, i) => JSON.stringify({ id: `msg-${i}`, at: i, text: `Message ${i}` }));
  writeFileSync(join(dir, 'messages.jsonl'), `${rows.join('\n')}\n`);
  const store = createStore(dir);
  const latest = store.log({ text: `x${'a'.repeat(MAX_TEXT)}` });
  assert.equal(latest.text.length, MAX_TEXT);
  assert.equal(store.messageCount(), KEEP_MESSAGES);
  assert.equal(store.messages({ limit: 1 })[0].id, latest.id);
  assert.equal(readFileSync(join(dir, 'messages.jsonl'), 'utf8').trimEnd().split('\n').length, KEEP_MESSAGES);

  const appendOriginal = fs.appendFileSync;
  try {
    fs.appendFileSync = () => { throw new Error('disk full'); };
    syncBuiltinESMExports();
    assert.equal(store.log({ text: null }).text, '');
    assert.equal(store.patchMessage(latest.id, { text: 'Updated in memory' }).text, 'Updated in memory');
  } finally {
    fs.appendFileSync = appendOriginal;
    syncBuiltinESMExports();
  }
});
