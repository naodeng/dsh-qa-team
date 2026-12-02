import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { chatMessageRef, createDiscussions, forkPoint, IDLE_ARCHIVE_MS, messageRef, positionOf, seqByTime } from '../lib/discussions.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'bots-discussions-'));

test('a discussion is found by its key, its Session and its root, and survives a reload', () => {
  const dir = tmp();
  try {
    let t = 1000;
    const d = createDiscussions(dir, { now: () => t });
    const rec = d.add({ key: 'panel:s1:pabc12345', botId: 'b1', sessionId: 'session-f1', rootId: 'pabc12345', source: { sessionId: 's1', seq: 12 }, title: 'token 账' });
    assert.equal(rec.createdAt, 1000);
    assert.deepEqual(d.get('panel:s1:pabc12345').source, { sessionId: 's1', seq: 12 });
    assert.equal(d.bySession('session-f1').key, 'panel:s1:pabc12345');
    assert.equal(d.byRoot('pabc12345').sessionId, 'session-f1');
    t = 2000;
    d.touch('panel:s1:pabc12345');
    d.flush();
    const again = createDiscussions(dir, { now: () => t });
    assert.equal(again.bySession('session-f1').lastAt, 2000);
    assert.equal(again.list({ botId: 'b1' }).length, 1);
    assert.equal(again.list({ botId: 'b2' }).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a discussion needs a key, a bot and a Session; adding the same key again keeps when it started', () => {
  const dir = tmp();
  try {
    let t = 1;
    const d = createDiscussions(dir, { now: () => t });
    assert.throws(() => d.add({ key: 'k', botId: 'b' }), /Session/);
    d.add({ key: 'k', botId: 'b', sessionId: 's-a' });
    t = 5;
    const next = d.add({ key: 'k', botId: 'b', sessionId: 's-b' });
    assert.equal(next.createdAt, 1);
    assert.equal(d.bySession('s-a'), undefined);
    assert.equal(d.bySession('s-b').key, 'k');
    assert.equal(d.remove('k'), true);
    assert.equal(d.bySession('s-b'), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idle discussions are listed for archiving; an archived one is not listed again', () => {
  const dir = tmp();
  try {
    let t = 0;
    const d = createDiscussions(dir, { now: () => t });
    d.add({ key: 'a', botId: 'b', sessionId: 's-a' });
    t = 10;
    d.add({ key: 'b', botId: 'b', sessionId: 's-b' });
    t = IDLE_ARCHIVE_MS + 5;
    assert.deepEqual(d.idle().map((x) => x.key), ['a']);
    d.patch('a', { archivedAt: t });
    assert.deepEqual(d.idle(), []);
    d.patch('a', { archivedAt: null });
    assert.equal(d.get('a').archivedAt, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('anchors keep the newest position; seen times only move forward', () => {
  const dir = tmp();
  try {
    const d = createDiscussions(dir);
    d.anchor(messageRef('p1'), { sessionId: 's', seq: 3 });
    d.anchor(messageRef('p1'), { sessionId: 's', seq: 9 });
    d.anchor(chatMessageRef('bot/app', 'c1', 'm1'), { sessionId: 's', seq: 'x' });
    assert.deepEqual(d.anchorOf('msg:p1'), { sessionId: 's', seq: 9 });
    assert.equal(d.anchorOf('chat:bot/app:c1:m1'), null);
    d.markSeen('p1', 50);
    d.markSeen('p1', 20);
    assert.equal(d.seenAt('p1'), 50);
    assert.equal(d.seenAt('p2'), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the fork point: the Thread\'s own last exchange, else the replied message, else the latest turn', () => {
  assert.deepEqual(forkPoint({ thread: { sessionId: 'h', seq: 40 }, root: { sessionId: 'h', seq: 12 }, fallback: 'h' }), { sessionId: 'h', seq: 40 });
  assert.deepEqual(forkPoint({ root: { sessionId: 'h', seq: 12 }, fallback: 'h' }), { sessionId: 'h', seq: 12 });
  assert.deepEqual(forkPoint({ root: { sessionId: 'h' }, fallback: 'h2' }), { sessionId: 'h2' });
  assert.equal(forkPoint({}), null);
  assert.equal(positionOf({ sessionId: 's', seq: -1 }), null);
});

test('a message without an anchor is found in the log by time: a bot\'s at its event, a person\'s at the end of its turn', () => {
  const events = [
    { seq: 0, time: 100, type: 'session/created' },
    { seq: 1, time: 200, type: 'user/message' },
    { seq: 2, time: 260, type: 'assistant/message' },
    { seq: 3, time: 270, type: 'turn/end' },
    { seq: 4, time: 500, type: 'user/message' },
    { seq: 5, time: 560, type: 'assistant/message' },
  ];
  assert.equal(seqByTime(events, { at: 261 }, 0), 2);
  assert.equal(seqByTime(events, { at: 200, fromPerson: true }, 0), 3);
  // Its turn still runs: the message itself.
  assert.equal(seqByTime(events, { at: 500, fromPerson: true }, 0), 4);
  assert.equal(seqByTime(events, { at: 50 }, 0), undefined);
  assert.equal(seqByTime([], { at: 50 }), undefined);
});

test('a person\'s message logged before a model took it is found by its own event, with the answer its turn gave', () => {
  const events = [
    { seq: 0, time: 100, type: 'user/message' },
    { seq: 1, time: 150, type: 'assistant/message' },
    { seq: 2, time: 160, type: 'turn/end' },
    // Sent at 300 while nothing ran; taken at 900.
    { seq: 3, time: 900, type: 'user/message' },
    { seq: 4, time: 950, type: 'assistant/message' },
    { seq: 5, time: 960, type: 'turn/end' },
  ];
  assert.equal(seqByTime(events, { at: 300, fromPerson: true }, 0), 5);
  // The log's tail starts after the message: its place is not known.
  assert.equal(seqByTime(events.slice(3), { at: 300, fromPerson: true }, 0), undefined);
});

test('legacy sequence lookup handles invalid logs, timestamps, sequence ids and missing person events', () => {
  assert.equal(seqByTime(null, { at: 0 }), undefined);
  assert.equal(seqByTime([{ seq: 1, time: 100 }], { at: Number.NaN }), undefined);
  assert.equal(seqByTime([{ seq: 'bad', time: 'not a date' }], { at: 100, fromPerson: false }, 0), undefined);
  assert.equal(seqByTime([{ seq: 5, time: null, type: 'assistant/message' }], { at: 100, fromPerson: false }, 0), 5);
  assert.equal(seqByTime([{ seq: 4, time: 100, type: 'assistant/message' }], { at: 100, fromPerson: true }, 0), 4);
  assert.equal(seqByTime([{ seq: 4, time: 100, type: 'assistant/message' }], { at: 100, fromPerson: true }, 0), 4);
  assert.equal(seqByTime([
    { seq: 4, time: 100, type: 'user/message' },
    { seq: 5, time: 110, type: 'assistant/message' },
  ], { at: 100, fromPerson: true }, 20), 4);
});

test('discussion stores tolerate damaged state, no-op invalid keys and persist changes in memory', () => {
  const invalidState = tmp();
  try {
    let now = 10;
    writeFileSync(join(invalidState, 'discussions.json'), JSON.stringify({ items: 0, anchors: null, seen: '', told: false, since: 0 }));
    const d = createDiscussions(invalidState, { now: () => now });
    assert.deepEqual(d.list(), []);
    assert.equal(d.toldAt('unknown'), now);
    assert.equal(d.get('unknown'), undefined);
    assert.equal(d.bySession('unknown'), undefined);
    assert.equal(d.byRoot('unknown'), undefined);
    assert.equal(d.anchorOf('unknown'), null);
    assert.equal(d.anchor('', { sessionId: 's', seq: 1 }), undefined);
    assert.equal(d.anchor('msg:bad', { sessionId: '', seq: 1 }), undefined);
    assert.equal(d.markSeen('', 100), undefined);
    assert.equal(d.markTold('', 100), undefined);
    assert.equal(d.patch('missing', { lastAt: 1 }), undefined);
    assert.equal(d.touch('missing'), undefined);
    assert.equal(d.remove('missing'), false);

    const added = d.add({ key: 'simple', botId: 'b', sessionId: 's', rootId: 'root' });
    assert.equal(added.source, undefined);
    assert.equal(added.title, undefined);
    assert.equal(d.add({ key: 'bad-seq', botId: 'b', sessionId: 's2', source: { sessionId: 'source', seq: 'bad' } }).source.seq, undefined);
    assert.equal(d.patch('simple', { key: 'ignored', sessionId: 'ignored', botId: 'ignored', title: 'new', archivedAt: null }).key, 'simple');
    assert.equal(d.get('simple').archivedAt, undefined);
    now = 20;
    assert.equal(d.touch('simple').lastAt, 20);
    d.markSeen('root', '30');
    d.markSeen('root', 'bad');
    d.markTold('b', '40');
    d.markTold('b', 'bad');
    assert.deepEqual([d.seenAt('root'), d.toldAt('b')], [30, 40]);
    d.flush();
  } finally {
    rmSync(invalidState, { recursive: true, force: true });
  }

  const corrupt = tmp();
  try {
    writeFileSync(join(corrupt, 'discussions.json'), '{broken');
    const d = createDiscussions(corrupt);
    assert.equal(d.add({ key: 'after-error', botId: 'b', sessionId: 's' }).key, 'after-error');
  } finally {
    rmSync(corrupt, { recursive: true, force: true });
  }

  const blocked = join(tmp(), 'not-a-directory');
  writeFileSync(blocked, 'file');
  const offline = createDiscussions(blocked);
  offline.add({ key: 'memory-only', botId: 'b', sessionId: 's' });
  offline.touch('memory-only');
  offline.flush();
  assert.equal(offline.get('memory-only').sessionId, 's');

  const zeroClock = createDiscussions(tmp(), { now: () => 0 });
  assert.equal(zeroClock.toldAt('nobody'), 0);
});

test('discussion indexes prune oldest anchors and archived discussions beyond their limits', () => {
  const dir = tmp();
  try {
    const anchors = Object.fromEntries(Array.from({ length: 4001 }, (_, i) => [`msg:a${i}`, { sessionId: 'source', seq: i, ...(i === 0 || i === 4000 ? {} : { at: i }) }]));
    const items = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => {
      const key = `d${i}`;
      return [key, { key, botId: 'b', sessionId: `s${i}`, rootId: `r${i}`, ...(i < 3 ? { archivedAt: 1 } : {}), ...(i === 0 ? { lastAt: 10 } : {}), ...(i === 2 ? { lastAt: 5 } : {}) }];
    }));
    writeFileSync(join(dir, 'discussions.json'), JSON.stringify({ items, anchors, seen: { r0: 1, r1: 1 }, told: {}, since: 1 }));
    const d = createDiscussions(dir, { now: () => 10 });
    d.anchor('msg:new', { sessionId: 'source', seq: 5000 });
    assert.equal(d.anchorOf('msg:a0'), null);
    assert.deepEqual(d.anchorOf('msg:new'), { sessionId: 'source', seq: 5000 });
    d.add({ key: 'new', botId: 'b', sessionId: 's-new', rootId: 'r-new' });
    assert.equal(d.get('d1'), undefined);
    assert.equal(d.get('d0').sessionId, 's0');
    assert.equal(d.seenAt('r0'), 1);
    assert.equal(d.seenAt('r1'), 0);
    assert.equal(d.bySession('s1'), undefined);
    assert.equal(d.bySession('s0').key, 'd0');
    assert.equal(d.bySession('s-new').key, 'new');
    assert.deepEqual(d.list({ archived: true }).map((item) => item.key), ['d0', 'd2']);
    assert.equal(d.list({ archived: false }).some((item) => item.key === 'new'), true);
    assert.equal(d.idle(-1).length, 1998);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the main chat hears of its threads from when the file began, then from the last time it heard', () => {
  const dir = tmp();
  try {
    let t = 500;
    const d = createDiscussions(dir, { now: () => t });
    assert.equal(d.toldAt('b1'), 500);
    t = 900;
    d.markTold('b1', 800);
    d.markTold('b1', 700);
    assert.equal(d.toldAt('b1'), 800);
    assert.equal(d.toldAt('b2'), 500);
    d.flush();
    const again = createDiscussions(dir, { now: () => 2000 });
    assert.deepEqual([again.toldAt('b1'), again.toldAt('b2')], [800, 500]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
