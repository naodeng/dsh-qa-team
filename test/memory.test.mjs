import assert from 'node:assert/strict';
import test from 'node:test';
import fs, { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applyOps, cleanDay, createMemory, expired, isProjectScope, looksSecret, memoryText, normalizeOps, parseJsonReply, reflectionPrompt, dreamBotPrompt, dreamTeamPrompt, clip, languageOf, searchTickets } from '../lib/memory.mjs';
import { createSettings, normalizeSettings } from '../lib/settings.mjs';
import { compactPrices, costOf, priceOf } from '../lib/prices.mjs';
import { rangeOf, report, todayByBot, usageRow, promptTokens } from '../lib/usage.mjs';
import { createTopics, rotationReason } from '../lib/topics.mjs';
import { codexAuthFile, codexCredential, createCodexSync, detectLogins, discoverModels, endpointView, keyRefFor, profileFor, readCodexAuth, routeFor, writeCodexTokens } from '../lib/models.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'bots-mem-'));

// --- memory ------------------------------------------------------------------------------------

test('model edits are normalized and odd ones dropped', () => {
  const ops = normalizeOps([{ op: 'add', text: '  likes   tea ', kind: 'preference' }, { op: 'update', id: 'n-1', text: 'x' }, { op: 'delete', id: 'n-2' }, { op: 'merge', ids: ['a', 'b'], text: 'ab' }, { op: 'add', text: '' }, 'junk', { op: 'nope' }]);
  assert.deepEqual(ops, [{ op: 'add', text: 'likes tea', kind: 'preference' }, { op: 'update', id: 'n-1', text: 'x' }, { op: 'remove', id: 'n-2' }, { op: 'merge', ids: ['a', 'b'], text: 'ab' }]);
});

test('applyOps adds, dedupes, updates, merges, and protects pinned notes from machine edits', () => {
  const base = [
    { id: 'n-1', text: 'The user is Kada.', kind: 'person', source: 'user', at: 1, updated: 1, pinned: true },
    { id: 'n-2', text: 'Reports go out on Mondays.', kind: 'fact', source: 'auto', at: 2, updated: 2 },
    { id: 'n-3', text: 'Weekly reports: Monday', kind: 'fact', source: 'auto', at: 3, updated: 3 },
  ];
  const r = applyOps(base, normalizeOps([{ op: 'add', text: 'the user is kada' }, { op: 'remove', id: 'n-1' }, { op: 'merge', ids: ['n-2', 'n-3'], text: 'Weekly reports go out on Mondays.' }, { op: 'add', text: 'Prefers 中文 replies.', kind: 'preference' }]), { source: 'auto', now: 10 });
  assert.equal(r.notes.length, 3);
  assert.ok(r.notes.some((n) => n.id === 'n-1'), 'pinned note survives an auto remove');
  assert.equal(r.notes.find((n) => n.id === 'n-2').text, 'Weekly reports go out on Mondays.');
  assert.ok(!r.notes.some((n) => n.id === 'n-3'));
  assert.equal(r.added, 1);
  assert.equal(r.touched[0], 'n-1', 'the duplicate refreshed the existing note');
  // Only the user changes a pinned note; the bot's own tool leaves it alone.
  const byBot = applyOps(r.notes, [{ op: 'update', id: 'n-1', text: 'The user is someone else.' }], { source: 'tool' });
  assert.equal(byBot.notes.find((n) => n.id === 'n-1').text, 'The user is Kada.');
  const u = applyOps(r.notes, [{ op: 'update', id: 'n-1', text: 'The user is Kada Liao.' }], { source: 'user' });
  assert.equal(u.notes.find((n) => n.id === 'n-1').text, 'The user is Kada Liao.');
});

test('secrets never become notes, and the cap drops the oldest machine notes first', () => {
  assert.ok(looksSecret('key sk-abcdefghijklmnopqrstuvwx'));
  assert.ok(!looksSecret('The API lives at api.example.com'));
  const r = applyOps([], [{ op: 'add', text: 'token ghp_abcdefghijklmnopqrstuvwxyz123456' }]);
  assert.equal(r.notes.length, 0);
  const many = Array.from({ length: 5 }, (_, i) => ({ id: `n-${i}`, text: `note ${i}`, kind: 'fact', source: i === 0 ? 'user' : 'auto', at: i, updated: i }));
  const capped = applyOps(many, [{ op: 'add', text: 'newest' }], { cap: 4, now: 100 });
  assert.equal(capped.notes.length, 4);
  assert.ok(capped.notes.some((n) => n.id === 'n-0'), 'the user note outlives older machine notes');
  assert.ok(!capped.notes.some((n) => n.id === 'n-1'));
});

test('0.16: a note may have a last day; past it, it is not read and pruning removes it (a pinned one stays)', () => {
  assert.equal(cleanDay(' 2026-11-28 '), '2026-11-28');
  assert.equal(cleanDay('11/28'), '');
  assert.deepEqual(normalizeOps([{ op: 'add', text: 'Event on 11/28', until: '2026-11-28' }, { op: 'add', text: 'bad day', until: 'tomorrow' }, { op: 'update', id: 't-1', text: 'x', until: null }]), [
    { op: 'add', text: 'Event on 11/28', until: '2026-11-28' },
    { op: 'add', text: 'bad day' },
    { op: 'update', id: 't-1', text: 'x', until: '' },
  ]);
  let r = applyOps([], [{ op: 'add', text: 'Quote due', until: '2026-11-20' }], { prefix: 't' });
  assert.equal(r.notes[0].until, '2026-11-20');
  r = applyOps(r.notes, [{ op: 'update', id: r.notes[0].id, text: 'Quote due, signed', until: '' }], { prefix: 't' });
  assert.equal(r.notes[0].until, undefined);
  assert.equal(expired({ until: '2026-11-20' }, '2026-11-21'), true);
  assert.equal(expired({ until: '2026-11-20' }, '2026-11-20'), false, 'its last day still counts');
  assert.equal(expired({ until: '2026-11-20', pinned: true }, '2026-12-01'), false);
  const m = createMemory(tmp());
  m.put('team', { text: 'Quote due on 11/20.', until: '2026-11-20' });
  m.put('team', { text: 'Event on 11/28.', until: '2026-11-28' });
  m.put('team', { text: 'Pinned with a day.', until: '2026-11-01', pinned: true });
  m.put('team', { text: 'The founder lives in Beijing.' });
  const now = Date.parse('2026-11-21T12:00:00Z');
  const text = m.promptFor({ id: 'b1', name: 'A', handle: 'a' }, { now });
  assert.match(text, /Event on 11\/28\. \(until 2026-11-28\)/);
  assert.doesNotMatch(text, /Quote due/);
  assert.match(text, /Pinned with a day/);
  assert.match(text, /gets `until`, its last day \(YYYY-MM-DD\)/);
  assert.equal(m.prune('2026-11-21'), 1);
  assert.deepEqual(m.notes('team').map((n) => n.text).sort(), ['Event on 11/28.', 'Pinned with a day.', 'The founder lives in Beijing.'].sort());
  // The panel sets and clears a day.
  const ev = m.notes('team').find((n) => n.text === 'Event on 11/28.');
  assert.equal(m.put('team', { id: ev.id, until: '' }).until, undefined);
  assert.equal(m.put('team', { id: ev.id, until: '2026-11-29' }).until, '2026-11-29');
});

test('0.16: a project keeps notes of its own, read by its tasks, searched and dropped with it', () => {
  const dir = tmp();
  const m = createMemory(dir);
  const pid = 'pjabc12345';
  m.edit(pid, [{ op: 'add', text: 'Venue is the Yinmo bookstore.', kind: 'project' }], { source: 'auto' });
  m.put('team', { text: 'The founder lives in Beijing.' });
  const [note] = m.notes(pid);
  assert.match(note.id, /^p-/);
  assert.deepEqual(m.projectIds(), [pid]);
  const bot = { id: 'b1', name: 'A', handle: 'a' };
  const inProject = m.promptFor(bot, { project: { id: pid, key: 'EVT', name: 'Family day' } });
  assert.match(inProject, /### Project memory: EVT · Family day \(every task of this project reads it\)\n- \[p-[^\]]+\] Venue is the Yinmo bookstore\./);
  assert.match(inProject, /what concerns one project only goes in "project" \(here: EVT\)/);
  assert.doesNotMatch(m.promptFor(bot), /Project memory|Yinmo/, 'a conversation of no project reads none');
  assert.deepEqual(m.search('yinmo').notes, [], 'only the projects asked for');
  assert.deepEqual(m.search('yinmo', { projects: [pid] }).notes.map((n) => [n.scope, n.project]), [['project', pid]]);
  // Kept on disk, read back by the next process; a project id never reads as a bot's.
  const again = createMemory(dir);
  assert.equal(again.notes(pid)[0].text, 'Venue is the Yinmo bookstore.');
  assert.deepEqual(again.notes('b1'), []);
  again.dropProject(pid);
  assert.deepEqual(createMemory(dir).notes(pid), []);
});

test('0.16: the memory passes keep status, deliveries and the roster out, file project notes there, and give dates a last day', () => {
  const bot = { name: 'Forge', handle: 'forge' };
  const project = { key: 'EVT', name: 'Family day', notes: [{ id: 'p-1', text: 'Venue booked.', until: '2026-11-28' }] };
  const r = reflectionPrompt({ bot, notes: [], team: [], transcript: '[user] hi', trigger: 'a task', project, today: '2026-11-19' });
  assert.match(r.system, /"project": \[<edits to the project notes>\]/);
  assert.match(r.system, /Never note the state of work \(started, done, delivered, waiting, blocked\), where a deliverable or file is, or who is on the team/);
  assert.match(r.system, /What concerns project EVT \(Family day\) only — its decisions, conventions, contacts, links, dates — goes in the project notes\./);
  assert.match(r.system, /gets "until": the last day it matters \(YYYY-MM-DD\); after that it is forgotten\. Today is 2026-11-19\./);
  assert.match(r.user, /# Notes of project EVT \(Family day\)\n\[p-1\] Venue booked\. \(until 2026-11-28\)/);
  const none = reflectionPrompt({ bot, notes: [], team: [], transcript: '[user] hi', trigger: 'a task' });
  assert.doesNotMatch(none.system, /"project"/);
  assert.match(none.system, /Nothing that concerns one piece of work only goes in the team notes\./);
  const d = dreamTeamPrompt({ bots: [], team: [{ id: 't-1', text: 'Venue is the bookstore.' }], journal: [], date: '2026-11-19', projects: [project], today: '2026-11-19' });
  assert.match(d.system, /A team note about one of the projects below only moves there: remove it from the team notes and add it to that project\./);
  assert.match(d.system, /"projects": \{"<KEY>": \[<edits>\]\}/);
  assert.match(d.user, /# Projects\n## EVT · Family day\n\[p-1\] Venue booked\./);
  assert.match(dreamBotPrompt({ bot, notes: [], journal: [], today: '2026-11-19' }).system, /Drop notes that only say: the state of work/);
  assert.match(r.system, /it keeps its "until" unless you give a new one, or "until": null when it no longer has a last day/);
});

test('JSON replies are found inside fences and prose', () => {
  assert.deepEqual(parseJsonReply('Sure:\n```json\n{"summary":"ok","notes":[]}\n```'), { summary: 'ok', notes: [] });
  assert.deepEqual(parseJsonReply('{"a":"brace } in string","b":1} trailing'), { a: 'brace } in string', b: 1 });
  assert.equal(parseJsonReply('no json here'), null);
  assert.equal(parseJsonReply('{broken}'), null);
  assert.equal(parseJsonReply('{"unfinished": true'), null);
  assert.equal(parseJsonReply(null), null);
});

test('memory helpers cover empty scopes, inferred operations, pinned notes, and prompt fallbacks', () => {
  assert.equal(looksSecret(null), false);
  assert.equal(isProjectScope(null), false);
  assert.equal(isProjectScope('pjabcdefgh'), true);
  assert.deepEqual(normalizeOps(null), []);
  assert.deepEqual(normalizeOps([{ id: 'n-inferred', text: 'Updated without an op' }]), [{ op: 'update', id: 'n-inferred', text: 'Updated without an op' }]);
  assert.deepEqual(normalizeOps([{ text: 'Add inferred from the missing id' }]), [{ op: 'add', text: 'Add inferred from the missing id' }]);

  const duplicate = { id: 'n-duplicate', text: 'Same thing', source: 'auto', updated: 1 };
  let changed = applyOps([duplicate], [{ op: 'add', text: 'same thing', until: '2026-12-01' }], { now: 2 });
  assert.equal(changed.notes[0].until, '2026-12-01');
  changed = applyOps([{ ...duplicate, pinned: true }], [{ op: 'add', text: 'same thing', until: '2026-12-02' }], { now: 3 });
  assert.equal(changed.notes[0].until, '2026-12-01', 'machine edits leave a pinned duplicate unchanged');

  const notes = [
    { id: 'n-one', text: 'One', source: 'user', updated: 2 },
    { id: 'n-two', text: 'Two', source: 'user', updated: 1 },
  ];
  const updates = applyOps(notes, [
    { op: 'update', id: 'missing', text: 'No note' },
    { op: 'update', id: 'n-one', text: 'One updated', kind: 'lesson' },
    { op: 'merge', ids: ['missing'], text: 'No notes to merge' },
    { op: 'merge', ids: ['n-one', 'n-two'], text: 'Combined', kind: 'procedure', until: '2026-12-31' },
  ], { source: 'dream', now: 4 });
  assert.deepEqual(updates.notes.map(({ id, text, kind, until, source }) => ({ id, text, kind, until, source })), [
    { id: 'n-one', text: 'Combined', kind: 'procedure', until: '2026-12-31', source: 'dream' },
  ]);
  assert.equal(updates.updated, 2);
  assert.equal(updates.removed, 1);
  const allPinned = applyOps([{ id: 'n-pinned', text: 'Pinned', pinned: true }], [], { cap: 0 });
  assert.equal(allPinned.notes.length, 1, 'the cap never removes a pinned note');
  const userOnly = applyOps([
    { id: 'n-newer', text: 'Newer', source: 'user', updated: 2 },
    { id: 'n-older', text: 'Older', source: 'user', updated: 1 },
  ], [], { cap: 1 });
  assert.deepEqual(userOnly.notes.map((note) => note.id), ['n-newer'], 'when no machine note can be dropped, the oldest unpinned one goes first');

  const project = { key: 'EVT', name: 'Event' };
  const large = Array.from({ length: 60 }, (_, i) => ({ id: `n-${i}`, text: `team note ${i} ${'x'.repeat(80)}`, updated: i }));
  const projectLarge = large.slice(0, 45).map((note) => ({ ...note, id: `p-${note.id}` }));
  const text = memoryText({
    bot: {},
    notes: [{ id: 'n-pin', text: 'Pinned until the date.', pinned: true, until: '2026-12-01' }],
    team: large,
    journal: [{ at: 0, summary: '', title: 'Title fallback' }],
    digest: null,
    today: '2026-11-26',
    project: { ...project, notes: projectLarge },
  });
  assert.match(text, /\[n-pin\] Pinned until the date\. \(until 2026-12-01\)/);
  assert.match(text, /newest \d+ of 60/);
  assert.match(text, /newest \d+ of 45/);
  assert.match(text, /Title fallback/);
  assert.equal(memoryText({ bot: {}, notes: [], team: [], journal: [], project }).match(/nothing yet/g).length, 2);
  assert.equal(clip(null), '');
  assert.equal(languageOf(null), '');
  assert.equal(languageOf([null]), '');

  const sparseReflection = reflectionPrompt({ bot: { name: 'Ada', handle: 'ada' }, notes: [], team: [], transcript: '', trigger: 'empty', project });
  assert.match(sparseReflection.user, /# Notes of project EVT \(Event\)\n\(none\)/);
  const pinnedReflection = reflectionPrompt({ bot: { name: 'Ada', handle: 'ada' }, notes: [{ id: 'n-pin', text: 'Pinned', pinned: true, until: '2026-12-01' }], team: [], transcript: '', trigger: 'review' });
  assert.match(pinnedReflection.user, /\[n-pin\] \(pinned\) Pinned \(until 2026-12-01\)/);
  assert.match(dreamBotPrompt({ bot: { name: 'Ada', handle: 'ada', bio: 'reviewer' }, notes: [], journal: [] }).system, /— reviewer/);
  assert.match(dreamBotPrompt({ bot: { name: 'Ada', handle: 'ada' }, notes: [], journal: [] }).user, /\(none\)/);
  assert.match(dreamBotPrompt({ bot: { name: 'Ada', handle: 'ada' }, notes: [], journal: [{ at: 0, summary: '', title: 'Title fallback' }] }).user, /Title fallback/);
  const noProjects = dreamTeamPrompt({ bots: [], team: [], journal: [] });
  assert.match(noProjects.system, /one piece of work only that is over is dropped/);
  assert.match(noProjects.user, /\(nothing happened\)/);
  const removedBot = dreamTeamPrompt({ bots: [], team: [], date: '2026-11-26', journal: [{ at: 0, bot: 'gone', summary: '', title: 'Removed bot title' }] });
  assert.match(removedBot.user, /a removed bot: Removed bot title/);
  const projectWithoutNotes = dreamTeamPrompt({ bots: [], team: [], journal: [], projects: [project] });
  assert.match(projectWithoutNotes.user, /## EVT · Event\n\(none\)/);
});

test('ticket search handles empty input, report hits, missing rows, and limits', () => {
  assert.deepEqual(searchTickets(null, null), []);
  assert.deepEqual(searchTickets('  ', [{ id: 't1', title: 'No hit' }]), []);
  const results = searchTickets('release api', [
    null,
    { title: 'Missing id', reports: [{ text: 'release api' }] },
    { id: 't-empty', updatedAt: 6 },
    { id: 't-report', title: 'Other', updatedAt: 5, reports: [{ text: `prefix ${'x'.repeat(70)} release api ${'z'.repeat(250)}`, status: 'done' }, { status: 'unknown text' }] },
    { id: 't-title', title: 'Release API checks', updatedAt: 4, reports: [] },
    { id: 't-later', title: 'Release API follow-up', updatedAt: 3 },
  ], { limit: 2 });
  assert.deepEqual(results.map((result) => [result.ticket.id, result.where]), [['t-report', 'report'], ['t-title', 'title']]);
  assert.equal(results[0].status, 'done', 'the newest matching report is preferred');
  assert.match(results[0].snippet, /^…/);
  assert.match(results[0].snippet, /release api/);
  assert.ok(results[0].snippet.endsWith('…'));
  assert.deepEqual(searchTickets('release', [{ id: 't', title: 'Release now' }], { limit: 0 }), [{ ticket: { id: 't', title: 'Release now' }, where: 'title' }]);
  assert.deepEqual(searchTickets('needle', null), []);
  assert.deepEqual(searchTickets('needle', [{ id: 'missing-title' }]), []);
  assert.deepEqual(searchTickets('needle', [null, {}, { id: 'no-title' }]), []);
});

test('the memory store keeps bot and team notes, a journal, digests and finds them', () => {
  const dir = tmp();
  const m = createMemory(dir);
  m.edit('bot-a', [{ op: 'add', text: 'Kada prefers short answers.', kind: 'preference' }], { source: 'auto' });
  m.edit('team', [{ op: 'add', text: 'The company is called Acme.' }]);
  const pinned = m.put('bot-a', { text: 'Never email customers on weekends.', pinned: true });
  assert.equal(pinned.pinned, true);
  assert.throws(() => m.put('team', { text: 'password is sk-ant-abcdefghijklmnop' }), /secret/);
  m.addJournal({ bot: 'bot-a', task: 't1', title: 'Write the launch post', summary: 'Wrote the Acme launch post (800 words), saved to posts/launch.md.' });
  m.addDigest({ date: '2026-11-16', text: 'Shipped the launch post.' });
  const again = createMemory(dir);
  assert.equal(again.notes('bot-a').length, 2);
  assert.equal(again.notes('team').length, 1);
  const found = again.search('acme', { bot: 'bot-a' });
  assert.equal(found.notes.length, 1);
  assert.equal(found.journal.length, 1);
  const text = again.promptFor({ id: 'bot-a', name: 'A', handle: 'a' });
  assert.match(text, /### What you remember/);
  assert.match(text, /\[n-[a-z0-9]+\] Never email customers on weekends\./);
  assert.match(text, /### Team memory/);
  assert.match(text, /Wrote the Acme launch post/);
  assert.match(text, /Latest team digest \(2026-11-16\)/);
  assert.ok(again.remove('bot-a', pinned.id));
  again.dropBot('bot-a');
  assert.equal(again.notes('bot-a').length, 0);
});

test('the memory store normalizes damaged scopes, updates note controls, and isolates subscribers', () => {
  const dir = tmp();
  writeFileSync(join(dir, 'notes.json'), JSON.stringify({
    bots: { empty: 'not a list', bot: [null, { text: '   ' }, { text: 'Loaded note', source: 'unknown' }] },
    team: 'not a list',
    projects: { pjabcdefgh: 'not a list', invalid: [{ text: 'Ignored project' }] },
  }));
  const m = createMemory(dir);
  assert.equal(m.notes('bot')[0].source, 'user');
  assert.deepEqual(m.notes('empty'), []);
  assert.deepEqual(m.notes('team'), []);
  assert.deepEqual(m.notes('pjabcdefgh'), []);
  assert.deepEqual(m.projectIds(), []);

  const changes = [];
  const off = m.onChange(() => changes.push('change'));
  m.onChange(() => { throw new Error('listener failed'); });
  const note = m.put('bot', { text: 'Original note', kind: 'fact', until: '2026-12-01', pinned: true });
  assert.equal(note.pinned, true);
  assert.equal(m.put('bot', { id: note.id, text: '', kind: 'unknown', until: 'tomorrow', pinned: false }).text, 'Original note');
  assert.equal(m.notes('bot')[1].until, undefined);
  assert.equal(m.notes('bot')[1].pinned, undefined);
  assert.equal(m.put('bot', { id: note.id, text: 'Revised note', kind: 'person', until: '2026-12-02', pinned: true }).kind, 'person');
  assert.equal(m.notes('bot')[1].until, '2026-12-02');
  assert.equal(m.notes('bot')[1].pinned, true);
  const countAfterUpdates = changes.length;
  assert.equal(m.put('bot', { text: 'Revised note' }).id, note.id, 'a duplicate returns the existing note');
  assert.equal(changes.length, countAfterUpdates, 'a duplicate does not write again');
  assert.throws(() => m.put('bot', { id: 'missing', text: 'No note' }), /no such note/);
  assert.throws(() => m.put('bot', { text: '   ' }), /write the note first/);
  assert.equal(m.remove('bot', 'missing'), false);
  assert.equal(m.prune('2026-11-26'), 0);
  assert.deepEqual(m.edit('bot', []), { added: 0, updated: 0, removed: 0, touched: [] });
  m.edit('bot', [{ op: 'add', text: 'Added by edit' }]);
  assert.equal(m.remove('bot', m.notes('bot').find((n) => n.text === 'Added by edit').id), true);
  assert.equal(off(), true);
  assert.equal(off(), false);
  m.dropBot('missing');
  m.dropProject('missing');

  m.addDigest({ date: '2026-11-26', text: ' first ' });
  m.addDigest({ date: '2026-11-26', text: null });
  assert.deepEqual(m.digests().map((digest) => [digest.date, digest.text]), [['2026-11-26', '']]);
  m.setDreamState({ bot: 'dreamed' });
  assert.deepEqual(m.dreamState(), { bot: 'dreamed' });
  writeFileSync(join(dir, 'digests.json'), JSON.stringify({ not: 'an array' }));
  assert.deepEqual(m.digests(), []);
});

test('the memory store enforces project limits and searches null fields and missing scopes', () => {
  const projectMemory = createMemory(tmp());
  for (let i = 0; i < 61; i += 1) projectMemory.put('pjabcdefgh', { text: `Project note ${i}` });
  assert.equal(projectMemory.notes('pjabcdefgh').length, 60);

  const dir = tmp();
  writeFileSync(join(dir, 'digests.json'), JSON.stringify([{ date: '2026-11-26', text: null }]));
  const m = createMemory(dir);
  assert.deepEqual(m.search(null), { notes: [], journal: [], digests: [] });
  assert.deepEqual(m.search('needle', { projects: ['pjmissing1'] }), { notes: [], journal: [], digests: [] });
});

test('journal loading skips torn lines and failed writes still notify listeners', () => {
  const dir = tmp();
  const journalFile = join(dir, 'journal.jsonl');
  writeFileSync(journalFile, `${JSON.stringify({ id: 'j-good', at: 1, title: 'Kept', summary: 'Good line' })}\n{torn line}\n`);
  const m = createMemory(dir);
  assert.deepEqual(m.journal().map((row) => row.id), ['j-good']);
  const seen = [];
  m.onChange(() => { throw new Error('listener failed'); });
  m.onChange(() => seen.push('notified'));

  const originalAppend = fs.appendFileSync;
  try {
    fs.appendFileSync = () => { throw new Error('disk full'); };
    syncBuiltinESMExports();
    assert.equal(m.addJournal({ title: 'Could not persist', summary: 'Still returned' }).title, 'Could not persist');
  } finally {
    fs.appendFileSync = originalAppend;
    syncBuiltinESMExports();
  }
  assert.deepEqual(seen, ['notified']);

  const unreadableDir = tmp();
  mkdirSync(join(unreadableDir, 'journal.jsonl'));
  assert.deepEqual(createMemory(unreadableDir).journal(), []);
});

test('journal retention compacts past the configured threshold and keeps the newest 20000 rows', () => {
  const dir = tmp();
  const lines = Array.from({ length: 24_000 }, (_, i) => JSON.stringify({ id: `j-${i}`, at: i, title: `Task ${i}`, summary: '' }));
  writeFileSync(join(dir, 'journal.jsonl'), `${lines.join('\n')}\n`);
  const m = createMemory(dir);
  const last = m.addJournal({ title: 'Newest task', summary: 'Newest summary' });
  const rows = m.journal({ limit: 20_000 });
  assert.equal(rows.length, 20_000);
  assert.equal(rows[0].id, 'j-4001');
  assert.equal(rows.at(-1).id, last.id);
});

test('memory text stays within budget and says how many notes are hidden', () => {
  const notes = Array.from({ length: 200 }, (_, i) => ({ id: `n-${i}`, text: `note number ${i} `.repeat(4), updated: i }));
  const text = memoryText({ bot: {}, notes, team: [], journal: [], digest: null });
  assert.match(text, /newest \d+ of 200/);
  assert.ok(text.length < 9000);
});

test('prompts carry the notes, the transcript and the expected JSON shape', () => {
  const p = reflectionPrompt({ bot: { name: 'Ada', handle: 'ada', bio: 'writer' }, notes: [{ id: 'n-1', text: 'x' }], team: [], transcript: '[user] hi', trigger: 'a message from the user' });
  assert.match(p.system, /"summary"/);
  assert.match(p.user, /\[n-1\] x/);
  assert.match(p.user, /\[user\] hi/);
  const d = dreamTeamPrompt({ bots: [{ id: 'b1', handle: 'ada', name: 'Ada' }], team: [], journal: [{ at: 0, bot: 'b1', summary: 'did a thing' }], date: '2026-11-16' });
  assert.match(d.user, /@ada: did a thing/);
  assert.equal(clip('x'.repeat(100), 50).length < 120, true);
});

test('the user\'s language is told from what they wrote', () => {
  assert.equal(languageOf(['帮我把 landing page 改一下']), 'zh');
  assert.equal(languageOf(['用 Stripe 收款，年价 $33']), 'zh');
  assert.equal(languageOf(['Fix the pricing on the landing page']), 'en');
  assert.equal(languageOf(['Email 张三 about the launch']), 'en');
  // Code, links and handles don't count; too little is no answer.
  assert.equal(languageOf(['@forge `npm run build` https://example.com/some/long/path ok']), '');
  assert.equal(languageOf([]), '');
  assert.equal(languageOf(['Ship it', '好的', 'Send the invite emails today']), 'en');
});

test('memory prompts name the language to write in (an English team stays English)', () => {
  const bot = { name: 'Ada', handle: 'ada' };
  const journal = [{ at: 0, bot: 'b1', summary: 'Wrote the launch post.' }];
  const team = dreamTeamPrompt({ bots: [{ id: 'b1', handle: 'ada', name: 'Ada' }], team: [], journal, date: '2026-11-18', language: 'en' });
  assert.match(team.system, /in English, the language the user writes to the bots in/);
  assert.match(team.system, /another language is rewritten in English/);
  assert.doesNotMatch(team.system, /Chinese/);
  const own = dreamBotPrompt({ bot, notes: [], journal, language: 'zh' });
  assert.match(own.system, /in Simplified Chinese/);
  const after = reflectionPrompt({ bot, notes: [], team: [], transcript: '[user] hi', trigger: 'a message from the user', language: 'en' });
  assert.match(after.system, /in English/);
  assert.doesNotMatch(after.system, /rewritten/);
  // Not known: the old rule, without a guess.
  assert.match(dreamBotPrompt({ bot, notes: [], journal }).system, /in the language the user writes to the bots in/);
});

// --- settings ---------------------------------------------------------------------------------

test('settings default, clamp and save', () => {
  const s = normalizeSettings({ topics: { idleHours: -3, maxContextK: 'x' }, memory: { dreamTime: '25:00', auto: false }, prices: { 'GPT-X': { input: 1, output: 2 }, bad: { input: 'a' } } });
  assert.equal(s.topics.idleHours, 0);
  assert.equal(s.topics.maxContextK, 128);
  assert.equal(s.memory.dreamTime, '03:00');
  assert.equal(s.memory.auto, false);
  assert.deepEqual(Object.keys(s.prices), ['gpt-x']);
  const dir = tmp();
  const store = createSettings(dir);
  store.save({ topics: { idleHours: 2 } });
  store.save({ memory: { dreamTime: '4:30' } });
  const again = createSettings(dir).get();
  assert.equal(again.topics.idleHours, 2);
  assert.equal(again.topics.maxContextK, 128);
  assert.equal(again.memory.dreamTime, '04:30');
});

test('0.17: settings keep the teams of your own and your words for hired ones; a save replaces them whole', async () => {
  const { teamIdFor } = await import('../lib/teams.mjs');
  const s = normalizeSettings({ teams: { 'amazon-us': { name: '  Amazon   US ', tagline: 'Runs it', color: '#10B981', custom: true, at: 5 }, dev: { color: 'green', name: 'Builders' }, nameless: { custom: true }, 'Bad Id': { name: 'x' }, empty: {} } });
  assert.deepEqual(s.teams, { 'amazon-us': { name: 'Amazon US', tagline: 'Runs it', color: '#10b981', custom: true, at: 5 }, dev: { name: 'Builders' } });
  const store = createSettings(tmp());
  store.save({ teams: { a: { name: 'A', custom: true }, b: { name: 'B', custom: true } } });
  store.save({ teams: { a: { name: 'A', custom: true } } });
  assert.deepEqual(Object.keys(store.get().teams), ['a']);
  assert.equal(teamIdFor('Amazon US!', new Set()), 'amazon-us');
  assert.equal(teamIdFor('Amazon US', new Set(['amazon-us', 'amazon-us-2'])), 'amazon-us-3');
  assert.equal(teamIdFor('供应链', new Set()), 'team');
  assert.equal(teamIdFor('供应链', new Set(['team'])), 'team-2');
  assert.equal(teamIdFor('Café', new Set()), 'cafe');
  assert.equal(teamIdFor('x', new Set()), 'team-x');
});

// --- prices and usage ---------------------------------------------------------------------------

test('LiteLLM rows compact to text prices, and lookups try suffixes, overrides and prefixes', () => {
  const cat = compactPrices({
    'gpt-4o': { mode: 'chat', input_cost_per_token: 2.5e-6, output_cost_per_token: 1e-5, cache_read_input_token_cost: 1.25e-6, litellm_provider: 'openai' },
    'deepseek/deepseek-chat': { mode: 'chat', input_cost_per_token: 2.7e-7, output_cost_per_token: 1.1e-6, litellm_provider: 'deepseek' },
    'openrouter/deepseek/deepseek-chat': { mode: 'chat', input_cost_per_token: 9e-7, output_cost_per_token: 9e-7, litellm_provider: 'openrouter' },
    'dall-e-3': { mode: 'image_generation', input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 },
  });
  assert.deepEqual(cat.prices['gpt-4o'], { input: 2.5, output: 10, cacheRead: 1.25, currency: 'USD' });
  assert.equal(cat.prices['deepseek-chat'].input, 0.27, "the vendor's own row wins the bare name");
  assert.ok(!cat.prices['dall-e-3']);
  assert.equal(priceOf('auto/deepseek-chat', {}, cat).input, 0.27);
  assert.equal(priceOf('gpt-4o-2026-01-01', {}, cat).approximate, true);
  assert.equal(priceOf('deepseek-flash', { 'deepseek-flash': { input: 1, output: 2, currency: 'CNY' } }, cat).source, 'user');
  assert.equal(priceOf('mystery', {}, cat), null);
  const c = costOf({ input: 2, output: 8, cacheRead: 0.5 }, { i: 1_000_000, o: 500_000, cr: 2_000_000, cw: 0 });
  assert.equal(c.amount, 2 + 4 + 1);
});

test('usage report: totals, buckets in the viewer zone, per bot/model/kind, tasks and schedules', () => {
  const now = Date.UTC(2026, 10, 16, 12, 0); // 20:00 in UTC+8
  const tz = 480;
  const at = (h) => now - h * 3600_000;
  const calls = [
    usageRow({ at: at(1), botId: 'a', sessionId: 's1', taskId: 't1', provider: 'p', model: 'm1', usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 900 } }),
    usageRow({ at: at(2), botId: 'b', sessionId: 's2', taskId: 't2', provider: 'p', model: 'm2', usage: { inputTokens: 10, outputTokens: 10 } }),
    usageRow({ at: at(2), botId: 'a', sessionId: 's1', taskId: 't1', kind: 'memory', provider: 'p', model: 'm1', usage: { inputTokens: 40, outputTokens: 10 } }),
    usageRow({ at: at(30), botId: 'a', sessionId: 's1', provider: 'p', model: 'm1', usage: { inputTokens: 5, outputTokens: 5 } }),
    usageRow({ at: at(24 * 9), botId: 'a', sessionId: 's1', provider: 'p', model: 'm1', usage: { inputTokens: 7, outputTokens: 0 } }),
  ];
  const tasks = [
    { id: 't1', b: 'a', s: 's1', trigger: 'schedule', sched: 'sch-1', title: 'Morning brief', start: at(1.5), end: at(0.9), status: 'done' },
    { id: 't2', b: 'b', s: 's2', trigger: 'user', title: 'hello', start: at(2.1), end: at(1.9), status: 'done' },
  ];
  const price = (m) => (m === 'm1' ? { input: 1, output: 2, cacheRead: 0.1, currency: 'USD', source: 'user' } : null);
  const r = report({ calls, tasks, running: [] }, { range: '7d', tz, now, price, schedules: new Map([['sch-1', 'Morning brief']]) });
  assert.equal(r.series.length, 7);
  assert.equal(r.totals.calls, 4);
  assert.equal(r.totals.tokens, 1050 + 20 + 50 + 10);
  assert.equal(r.totals.tasks, 2);
  assert.equal(r.totals.unpriced, 20);
  assert.ok(r.totals.cost.USD > 0);
  assert.equal(r.prev.calls, 1, 'the call nine days back is in the previous week');
  assert.equal(r.bots[0].bot, 'a');
  assert.deepEqual(r.kinds.map((k) => k.kind).sort(), ['chat', 'memory']);
  assert.equal(r.models.find((m) => m.model === 'm2').priced, false);
  assert.equal(r.tasks[0].id, 't1');
  assert.equal(r.tasks[0].tokens, 1050 + 50);
  assert.deepEqual(r.schedules.map((s) => [s.title, s.runs]), [['Morning brief', 1]]);
  // The last bucket is today in UTC+8, starting at local midnight.
  assert.equal(r.series[6].t, Date.UTC(2026, 10, 15, 16, 0));
  const day = report({ calls, tasks }, { range: 'today', tz, now, price });
  assert.equal(day.series.length, 24);
  assert.equal(day.totals.calls, 3);
  const bot = report({ calls, tasks }, { range: '7d', bot: 'b', tz, now, price });
  assert.equal(bot.totals.calls, 1);
  assert.deepEqual(todayByBot(calls, tz, now), { a: 1050 + 50, b: 20 });
  assert.equal(promptTokens({ inputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 3 }), 6);
  assert.equal(rangeOf('30d', tz, now).to - rangeOf('30d', tz, now).from, 30 * 86_400_000);
});

// --- topics ---------------------------------------------------------------------------------------

test('a topic ends after a long quiet, or when big — never for size on a teammate message', () => {
  const rules = { idleHours: 6, maxContextK: 100 };
  const now = 1e12;
  assert.equal(rotationReason({ tasks: 0, lastActiveAt: 0, lastPrompt: 1e9 }, rules, { now }), '');
  assert.equal(rotationReason({ tasks: 3, lastActiveAt: now - 7 * 3600_000, lastPrompt: 0 }, rules, { now }), 'idle');
  const big = { tasks: 3, lastActiveAt: now - 60_000, lastPrompt: 150_000 };
  assert.equal(rotationReason(big, rules, { now, trigger: 'user' }), 'context');
  assert.equal(rotationReason(big, rules, { now, trigger: 'dm' }), '');
  assert.equal(rotationReason(big, rules, { now, trigger: 'sweep' }), '', 'too fresh for the sweep');
  assert.equal(rotationReason({ ...big, lastActiveAt: now - 3600_000 }, rules, { now, trigger: 'sweep' }), 'context');
  assert.equal(rotationReason(big, { idleHours: 0, maxContextK: 0 }, { now, trigger: 'user' }), '');
});

test('the topics file tracks the current topic and its history', () => {
  const dir = tmp();
  const t = createTopics(dir);
  t.current('bot-a', 's1');
  t.noteCall('bot-a', 's1', 5000);
  t.noteTask('bot-a', 's1', 'First task');
  t.rotate('bot-a', 's2', 'manual');
  const again = createTopics(dir);
  assert.equal(again.peek('bot-a').sessionId, 's2');
  assert.equal(again.history('bot-a')[0].sessionId, 's1');
  assert.equal(again.history('bot-a')[0].tasks, 1);
  assert.deepEqual(again.history('bot-a')[0].titles, ['First task']);
  assert.equal(again.history('bot-a')[0].reason, 'manual');
});

test('topics handle quiet defaults, invalid cache files, empty titles, and an offline index', () => {
  const now = 10_000;
  assert.equal(rotationReason({ tasks: 1, lastActiveAt: 0, lastPrompt: 0 }, { idleHours: 1, maxContextK: 0 }, { now }), '');

  const malformed = tmp();
  writeFileSync(join(malformed, 'topics.json'), JSON.stringify({ history: [] }));
  const empty = createTopics(malformed);
  assert.deepEqual(empty.history('missing'), []);
  assert.equal(empty.peek('missing'), null);

  const legacy = tmp();
  writeFileSync(join(legacy, 'topics.json'), JSON.stringify({ bots: { old: { current: { sessionId: 's-old', tasks: 0 }, history: [] } } }));
  const migrated = createTopics(legacy);
  migrated.noteTask('old', 's-old', 'Recovered title');
  assert.deepEqual(migrated.peek('old').titles, ['Recovered title']);

  const diskBlocker = join(tmp(), 'not-a-directory');
  writeFileSync(diskBlocker, 'file');
  const offline = createTopics(diskBlocker);
  offline.current('bot', 'session');
  offline.noteTask('bot', 'session', '');
  assert.deepEqual(offline.peek('bot').titles, []);
  assert.equal(offline.peek('bot').tasks, 1);
  assert.equal(offline.rotate('bot', null, 'closed'), null);
  assert.equal(offline.history('bot')[0].reason, 'closed');
  offline.drop('bot');
  assert.deepEqual(offline.history('bot'), []);
});

// --- model sources ------------------------------------------------------------------------------

test('a custom endpoint becomes a bots- route with a key reference', () => {
  assert.equal(routeFor('My Gateway!'), 'bots-my-gateway');
  assert.match(routeFor('本地模型'), /^bots-custom-[a-z0-9]+$/);
  assert.notEqual(routeFor('本地模型'), routeFor('公司网关'));
  assert.equal(routeFor('本地模型'), routeFor('本地模型'));
  assert.match(routeFor('Qwen 本地'), /^bots-qwen-[a-z0-9]+$/);
  assert.equal(keyRefFor('bots-my-gateway'), 'BOTS_MY_GATEWAY_API_KEY');
  const { route, profile } = profileFor({ name: 'My Gateway', api: 'anthropic-messages', baseURL: 'https://gw.example.com/v1/', models: ['m-1', { id: 'm-2', contextWindow: 200000 }, 'm-1'] });
  assert.equal(route, 'bots-my-gateway');
  assert.deepEqual(profile, { displayName: 'My Gateway', api: 'anthropic-messages', baseURL: 'https://gw.example.com/v1', apiKeyEnv: 'BOTS_MY_GATEWAY_API_KEY', models: [{ id: 'm-1' }, { id: 'm-2', contextWindow: 200000 }] });
  assert.throws(() => profileFor({ name: 'x', baseURL: 'ftp://x', models: ['a'] }), /http/);
  assert.throws(() => profileFor({ name: 'x', baseURL: 'https://x', models: [] }), /model/);
});

test('custom endpoint profiles normalize malformed, duplicate and bounded model metadata', () => {
  assert.equal(routeFor(null).startsWith('bots-custom-'), true);
  assert.throws(() => profileFor({ name: 'Gateway', route: 'other-route', api: 'bad', baseURL: 'https://host', models: [' one ', null, { id: '', name: 'ignored' }, { id: 'model-z', name: 'N'.repeat(130), contextWindow: 2049 }, { id: 'model-z', contextWindow: 500 }, { id: 'model-small', contextWindow: 1023 }, 'model-a'], }), /not a Bots endpoint/);

  const { route, profile } = profileFor({ name: '  ', route: 'bots-custom-route', api: 'not-supported', baseURL: ' https://host/// ', models: [' one ', null, { id: '', name: 'ignored' }, { id: 'model-z', name: 'N'.repeat(130), contextWindow: 2049 }, { id: 'model-z', contextWindow: 500 }, { id: 'model-small', contextWindow: 1023 }, 'model-a'] });
  assert.equal(route, 'bots-custom-route');
  assert.deepEqual(profile.models, [{ id: 'one' }, { id: 'model-z', name: 'N'.repeat(120), contextWindow: 2049 }, { id: 'model-small' }, { id: 'model-a' }]);
  assert.equal(profile.api, 'openai-completions');
  assert.equal(profile.displayName, route);
  assert.equal(profile.baseURL, 'https://host');
  assert.throws(() => profileFor({ name: 'No route', route: '', baseURL: 'https://host', models: [] }), /at least one model/);
  assert.throws(() => profileFor({ name: 'No models array', route: 'bots-empty', baseURL: 'https://host', models: 'm' }), /at least one model/);
  assert.equal(profileFor({ name: null, route: 'bots-unnamed', baseURL: 'https://host', models: ['m'] }).profile.displayName, 'bots-unnamed');

  assert.deepEqual(endpointView('bots-example', undefined, false), { route: 'bots-example', name: 'bots-example', api: 'openai-completions', baseURL: '', models: [], keyConfigured: false });
  assert.deepEqual(endpointView('bots-example', { models: ['m', { id: 'n', name: 'Named', contextWindow: 8192 }] }, 1).models, [{ id: 'm' }, { id: 'n', name: 'Named', contextWindow: 8192 }]);
});

test('model discovery reads OpenAI- and Anthropic-style lists', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, headers: init.headers });
    return { ok: true, json: async () => (url.includes('anthropic') ? { data: [{ id: 'claude-x', display_name: 'Claude X' }] } : { data: [{ id: 'b' }, { id: 'a' }] }) };
  };
  assert.deepEqual(await discoverModels({ api: 'openai-completions', baseURL: 'http://127.0.0.1:9/v1', key: 'k', fetchImpl }), [{ id: 'a' }, { id: 'b' }]);
  assert.equal(seen[0].url, 'http://127.0.0.1:9/v1/models');
  assert.equal(seen[0].headers.authorization, 'Bearer k');
  assert.deepEqual(await discoverModels({ api: 'anthropic-messages', baseURL: 'https://anthropic.example', key: 'k', fetchImpl }), [{ id: 'claude-x', name: 'Claude X' }]);
  assert.equal(seen[1].url, 'https://anthropic.example/v1/models?limit=1000');
  assert.equal(seen[1].headers['x-api-key'], 'k');
});

test('model discovery handles provider URL variants, response shapes and failures', async () => {
  const seen = [];
  const bodies = [
    { models: [{ name: 'models/gemini-pro', displayName: 'Gemini Pro' }, { name: 'models/gemini-mini' }, {}] },
    [{ name: 'models/alpha', display_name: 'Alpha' }, { id: 'beta', displayName: 'Beta' }, null],
    { unexpected: true },
  ];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    return { ok: true, json: async () => bodies.shift() };
  };
  assert.deepEqual(await discoverModels({ api: 'google-generative-ai', baseURL: 'https://g.example/v1beta', key: 'g-key', fetchImpl, signal: 'caller-signal' }), [{ id: 'gemini-mini' }, { id: 'gemini-pro', name: 'Gemini Pro' }]);
  assert.equal(seen[0].url, 'https://g.example/v1beta/models?pageSize=1000');
  assert.equal(seen[0].init.headers['x-goog-api-key'], 'g-key');
  assert.equal(seen[0].init.signal, 'caller-signal');

  assert.deepEqual(await discoverModels({ api: 'anthropic-messages', baseURL: 'https://a.example/v1', fetchImpl }), [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }]);
  assert.equal(seen[1].url, 'https://a.example/v1/models?limit=1000');
  assert.equal(seen[1].init.headers['anthropic-version'], '2023-06-01');
  assert.deepEqual(await discoverModels({ api: 'openai-responses', baseURL: 'https://o.example', fetchImpl, key: '' }), []);
  assert.equal(seen[2].url, 'https://o.example/models');
  assert.equal('authorization' in seen[2].init.headers, false);
  assert.match(String(seen[2].init.signal), /AbortSignal/);

  await assert.rejects(discoverModels({ api: 'openai-completions', baseURL: 'https://o.example', fetchImpl: async () => ({ ok: false, status: 401, statusText: 'Unauthorized' }) }), /401 Unauthorized/);
  await assert.rejects(discoverModels({ api: 'openai-completions', baseURL: 'https://o.example', fetchImpl: async () => ({ ok: false, status: 500 }) }), /500\s+from/);
  await assert.rejects(discoverModels({ api: 'openai-completions', baseURL: 'ftp://invalid', fetchImpl }), /base URL/);
  await assert.rejects(discoverModels({ api: 'openai-completions', baseURL: null, fetchImpl }), /base URL/);
  await discoverModels({ api: 'google-generative-ai', baseURL: 'https://g.example', fetchImpl });
  assert.equal(seen[3].url, 'https://g.example/v1beta/models?pageSize=1000');
});

const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
function codexHome(refresh = 'r1', access = jwt({ exp: 2_000_000_000, 'https://api.openai.com/auth': { chatgpt_account_id: 'acc', chatgpt_plan_type: 'pro' } })) {
  const home = tmp();
  mkdirSync(join(home, '.codex'));
  writeFileSync(join(home, '.codex', 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, last_refresh: 'x', tokens: { id_token: jwt({ email: 'k@example.com' }), access_token: access, refresh_token: refresh, account_id: 'acc' } }));
  return home;
}

test('a Codex CLI login is read without exposing tokens to the page, and Claude Code is not offered', () => {
  const home = codexHome();
  const a = readCodexAuth(join(home, '.codex', 'auth.json'));
  assert.equal(a.ok, true);
  assert.equal(a.email, 'k@example.com');
  assert.equal(a.plan, 'pro');
  assert.equal(a.expires, 2_000_000_000_000);
  assert.deepEqual(codexCredential(a), { type: 'oauth', access: a.access, refresh: 'r1', expires: a.expires, accountId: 'acc' });
  writeFileSync(join(home, '.claude.json'), '{}');
  const logins = detectLogins(home);
  const codex = logins.find((l) => l.id === 'codex');
  assert.equal(codex.found, true);
  assert.equal(codex.account, 'k@example.com');
  assert.ok(!JSON.stringify(logins).includes('r1'));
  const claude = logins.find((l) => l.id === 'claude-code');
  assert.equal(claude.found, true);
  assert.equal(claude.supported, false);
  assert.equal(readCodexAuth(join(tmp(), 'none.json')).reason, 'missing');
});

test('Codex auth handles damaged files, API-key-only files, and token claim fallbacks', () => {
  const home = tmp();
  mkdirSync(join(home, '.codex'));
  const file = join(home, '.codex', 'auth.json');
  writeFileSync(file, '{');
  assert.deepEqual(readCodexAuth(file), { ok: false, reason: 'unreadable' });

  writeFileSync(file, JSON.stringify({ OPENAI_API_KEY: 'present' }));
  assert.deepEqual(readCodexAuth(file), { ok: false, reason: 'api-key' });
  writeFileSync(file, JSON.stringify({ tokens: {} }));
  assert.deepEqual(readCodexAuth(file), { ok: false, reason: 'unreadable' });

  const access = jwt({ exp: 0, 'https://api.openai.com/auth': { chatgpt_account_id: 'claims-account' }, 'https://api.openai.com/profile': { email: 'claims@example.com' } });
  writeFileSync(file, JSON.stringify({ tokens: { access_token: access, id_token: jwt({}), refresh_token: 'r', account_id: '' } }));
  const claimsAuth = readCodexAuth(file);
  assert.deepEqual({ ...claimsAuth, expires: 0 }, { ok: true, email: 'claims@example.com', plan: '', accountId: 'claims-account', access, refresh: 'r', expires: 0 });
  assert.ok(Math.abs(claimsAuth.expires - (Date.now() + 3600_000)) < 100);

  writeFileSync(file, JSON.stringify({ tokens: { access_token: 'bad.jwt', id_token: 'also-bad', refresh_token: 'r', account_id: '' } }));
  const noClaims = readCodexAuth(file);
  assert.equal(noClaims.ok, true);
  assert.equal(noClaims.email, '');
  assert.equal(noClaims.accountId, '');
  assert.equal(noClaims.plan, '');
  assert.equal(noClaims.access, 'bad.jwt');
});

test('Codex token writes keep the rest of the file and use the secure mode if stat fails', () => {
  const home = tmp();
  const file = join(home, 'auth.json');
  writeFileSync(file, JSON.stringify({ auth_mode: 'chatgpt', tokens: null }));
  const originalStatSync = fs.statSync;
  try {
    fs.statSync = () => { throw new Error('stat unavailable'); };
    syncBuiltinESMExports();
    writeCodexTokens(file, { access: 'new-access', refresh: 'new-refresh', accountId: '' });
  } finally {
    fs.statSync = originalStatSync;
    syncBuiltinESMExports();
  }
  const updated = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(updated.auth_mode, 'chatgpt');
  assert.deepEqual(updated.tokens, { access_token: 'new-access', refresh_token: 'new-refresh' });
  assert.ok(updated.last_refresh);
});

test('login detection reports unreadable Codex auth and finds Gemini CLI and Copilot', () => {
  const home = tmp();
  mkdirSync(join(home, '.codex'));
  mkdirSync(join(home, '.gemini'));
  mkdirSync(join(home, '.config', 'github-copilot'), { recursive: true });
  writeFileSync(join(home, '.codex', 'auth.json'), '{');
  writeFileSync(join(home, '.gemini', 'oauth_creds.json'), '{}');
  writeFileSync(join(home, '.config', 'github-copilot', 'apps.json'), '{}');
  const logins = detectLogins(home);
  assert.deepEqual(logins.find((login) => login.id === 'codex'), { id: 'codex', name: 'Codex CLI', product: 'ChatGPT', found: false, note: 'unreadable', supported: true, route: 'openai-codex' });
  assert.equal(logins.find((login) => login.id === 'gemini-cli').found, true);
  assert.equal(logins.find((login) => login.id === 'copilot').found, true);
});

test('the Codex login stays in sync both ways', async () => {
  const home = codexHome('r1');
  const file = join(home, '.codex', 'auth.json');
  let record;
  const logs = [];
  const sync = createCodexSync({ file, readRecord: async () => record, writeRecord: async (c) => (record = c), log: (line) => logs.push(line) });
  assert.equal(await sync.syncOnce(), 'to-harness');
  assert.equal(record.refresh, 'r1');
  assert.equal(await sync.syncOnce(), 'same');
  record = { ...record, access: 'older-access', expires: undefined };
  assert.equal(await sync.syncOnce(), 'to-harness');
  assert.equal(record.access, readCodexAuth(file).access);
  // Harness refreshed: the new tokens go back to the Codex CLI, everything else in its file kept.
  record = { ...record, access: jwt({ exp: 2_100_000_000 }), refresh: 'r2', expires: 2_100_000_000_000 };
  assert.equal(await sync.syncOnce(), 'to-codex');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(raw.tokens.refresh_token, 'r2');
  assert.equal(raw.auth_mode, 'chatgpt');
  assert.ok(raw.tokens.id_token);
  // The Codex CLI refreshed: Harness takes its tokens.
  raw.tokens.refresh_token = 'r3';
  raw.tokens.access_token = jwt({ exp: 2_200_000_000 });
  writeFileSync(file, JSON.stringify(raw));
  assert.equal(await sync.syncOnce(), 'to-harness');
  assert.equal(record.refresh, 'r3');
  // Signed in to another ChatGPT account on one side: nothing is overwritten.
  record = { ...record, refresh: 'other', accountId: 'acc-other' };
  assert.equal(await sync.syncOnce(), 'conflict');
  assert.equal(logs.filter((line) => line.includes('different ChatGPT accounts')).length, 1);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).tokens.refresh_token, 'r3');
  assert.equal(record.refresh, 'other');
});

test('Codex sync defaults its auth path and imports old non-OAuth or incomplete records', async () => {
  const home = tmp();
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    const missing = createCodexSync({ readRecord: async () => undefined, writeRecord: async () => assert.fail('missing auth must not write') });
    assert.equal(await missing.syncOnce(), 'missing');
    assert.equal(codexAuthFile(), join(home, 'auth.json'));

    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: jwt({ exp: 2_100_000_000 }), refresh_token: 'r', account_id: 'acc' } }));
    let record = { type: 'api-key', refresh: 'old' };
    const sync = createCodexSync({ file: join(home, 'auth.json'), readRecord: async () => record, writeRecord: async (next) => (record = next) });
    assert.equal(await sync.syncOnce(), 'to-harness');
    record = { type: 'oauth', access: 'old-access' };
    assert.equal(await sync.syncOnce(), 'to-harness');

    let olderRecord = { type: 'oauth', access: 'old-access', refresh: 'old-refresh' };
    const firstComparison = createCodexSync({ file: join(home, 'auth.json'), readRecord: async () => olderRecord, writeRecord: async (next) => (olderRecord = next) });
    assert.equal(await firstComparison.syncOnce(), 'to-harness');
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  }
});
