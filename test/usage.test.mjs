import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createLedger, promptTokens, rangeOf, report, ticketUsage, todayByBot, usageRow } from '../lib/usage.mjs';

const temp = () => mkdtempSync(join(tmpdir(), 'dsh-qa-usage-'));
const row = (t, extra = {}) => ({ t, b: 'bot', s: 'home', r: 'chat', p: 'provider', m: 'model', i: 1, o: 2, cr: 0, cw: 0, ...extra });

test('usage rows normalize missing and invalid values and promptTokens sums cache work', () => {
  const fallback = usageRow({ at: 0, botId: 'b' });
  assert.ok(fallback.t > 0);
  assert.deepEqual(fallback, { ...fallback, b: 'b', s: '', r: 'chat', p: '', m: '', i: 0, o: 0, cr: 0, cw: 0 });
  assert.equal('k' in fallback, false);
  assert.equal('tk' in fallback, false);
  assert.equal(promptTokens({ inputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 }), 9);
  assert.equal(promptTokens(null), 0);
  const normalized = usageRow({ at: 10, botId: 'b', sessionId: null, taskId: 'run', ticketId: 'ticket', kind: 'memory', provider: null, model: null, usage: { inputTokens: 1.4, outputTokens: -2, cacheReadTokens: '3', cacheWriteTokens: 'bad' } });
  assert.deepEqual(normalized, { t: 10, b: 'b', s: '', k: 'run', tk: 'ticket', r: 'memory', p: '', m: '', i: 1, o: 0, cr: 3, cw: 0 });
  assert.equal(usageRow({ at: 10, botId: 'b', provider: 'p', model: 'm', usage: {} }).r, 'chat');
});

test('ledger reads torn JSONL lines, notices external changes, appends, and compacts old rows', () => {
  const dir = temp();
  const callsFile = join(dir, 'usage.jsonl');
  writeFileSync(callsFile, `${JSON.stringify(row(1))}\nnot-json\n${JSON.stringify(row(2))}\n`);
  const ledger = createLedger(dir);
  assert.equal(ledger.calls().length, 2);
  ledger.record(row(Date.now()));
  assert.equal(ledger.calls().length, 3);
  writeFileSync(callsFile, `${JSON.stringify(row(Date.now(), { i: 99 }))}\n`);
  const changed = new Date(Date.now() + 2000);
  utimesSync(callsFile, changed, changed);
  assert.equal(ledger.calls()[0].i, 99);
  ledger.finishTask({ id: 'done', b: 'bot', start: 1, end: 2 });
  assert.deepEqual(ledger.tasks().map((task) => task.id), ['done']);

  const compactDir = temp();
  const oldRows = Array.from({ length: 5001 }, (_, i) => row(i + 1));
  oldRows.push(row(Date.now()));
  writeFileSync(join(compactDir, 'usage.jsonl'), `${oldRows.map(JSON.stringify).join('\n')}\n`);
  const compact = createLedger(compactDir);
  compact.record(row(Date.now(), { i: 7 }));
  assert.equal(compact.calls().length, 2);
  assert.equal(readFileSync(join(compactDir, 'usage.jsonl'), 'utf8').trim().split('\n').length, 2);
});

test('ledger task retention compacts at its cap and write failures do not lose in-memory rows', () => {
  const dir = temp();
  const tasksFile = join(dir, 'tasks.jsonl');
  const tasks = Array.from({ length: 55_001 }, (_, i) => JSON.stringify({ id: `task-${i}`, b: 'b', start: 0 }));
  writeFileSync(tasksFile, `${tasks.join('\n')}\n`);
  const ledger = createLedger(dir);
  ledger.finishTask({ id: 'latest', b: 'b', start: Date.now() });
  assert.equal(ledger.tasks().length, 50_000);
  assert.equal(ledger.tasks().at(-1).id, 'latest');

  const fileParent = join(temp(), 'not-a-directory');
  writeFileSync(fileParent, 'file');
  const offline = createLedger(fileParent);
  offline.record(row(1));
  offline.finishTask({ id: 'memory-only' });
  assert.equal(offline.calls().length, 1);
  assert.equal(offline.tasks()[0].id, 'memory-only');
});

test('rangeOf supports every range and the default seven day window', () => {
  const now = Date.UTC(2026, 10, 25, 12);
  assert.equal(rangeOf('today', 0, now).to - rangeOf('today', 0, now).from, 86_400_000);
  assert.equal(rangeOf('30d', 0, now).to - rangeOf('30d', 0, now).from, 30 * 86_400_000);
  assert.equal(rangeOf('90d', 0, now).to - rangeOf('90d', 0, now).from, 90 * 86_400_000);
  assert.equal(rangeOf('all', 0, now).from, 0);
  assert.equal(rangeOf('unknown', 0, now).to - rangeOf('unknown', 0, now).from, 7 * 86_400_000);
});

test('reports handle defaults, empty totals, old all-time rows, tasks and ticket metadata', () => {
  const now = Date.UTC(2026, 10, 25, 12);
  const empty = report({ calls: [], tasks: [] }, { price: () => null });
  assert.equal(empty.totals.cacheRate, 0);
  assert.equal(empty.range.name, '7d');
  assert.deepEqual(empty.tickets, []);

  const calls = [
    row(now - 200 * 86_400_000, { b: 'old', k: 'old-run', tk: 'ticket', i: 0, o: 2, r: 'chat' }),
    row(now - 1000, { b: 'new', k: 'run-1', tk: 'ticket', i: 10, cr: 2, cw: 1, r: 'chat' }),
    row(now - 500, { b: 'new', tk: 'ticket', i: 0, o: 0, r: 'memory' }),
  ];
  const tasks = [
    { id: 'run-1', b: 'new', t: 'ticket', trigger: 'user', title: 'Current run', start: now - 2000, via: 'panel', from: 'Ada', status: null },
    { id: 'run-2', b: 'new', t: 'ticket', trigger: 'schedule', sched: 'schedule', title: 'Scheduled', start: now - 1000, end: now - 600, status: null },
    { id: 'outside', b: 'old', trigger: 'user', title: 'out', start: now - 500 * 86_400_000 },
  ];
  const running = [{ id: 'live', b: 'new', t: 'ticket', trigger: 'dm', title: 'Waiting', start: now - 300, status: null }];
  const r = report({ calls, tasks, running }, {
    range: 'all', now, price: (model) => (model === 'model' ? { input: 1, output: 2, currency: 'USD', source: 'user' } : null),
    tickets: new Map([['ticket', { botId: 'new', title: 'Ticket title' }]]),
  });
  assert.equal(r.range.bucket, 7 * 86_400_000);
  assert.equal(r.totals.calls, 3);
  assert.equal(r.totals.cacheRate, 2 / 13);
  assert.equal(r.tasks[0].status, 'running');
  assert.equal(r.tasks[1].status, 'done');
  assert.ok(r.tasks.some((task) => task.via === 'panel' && task.from === 'Ada'));
  assert.deepEqual(r.schedules.map((schedule) => schedule.title), ['Scheduled']);
  assert.equal(r.tickets[0].bot, 'new');
  assert.equal(r.tickets[0].title, 'Ticket title');
  assert.equal(r.tickets[0].runs, 3);

  const noMeta = report({ calls: [row(now - 1, { tk: 'orphan' })], tasks: [] }, { now, range: 'today', price: () => null });
  assert.equal(noMeta.models[0].priceSource, null);
  assert.equal(noMeta.totals.cacheRate, 0);

  const from = rangeOf('7d', 0, now).from;
  const detail = report({
    calls: [
      row(from - 1000, { b: 'keep', k: 'previous' }),
      row(from - 7 * 86_400_000, { b: 'keep' }),
      row(now - 1000, { b: 'keep', k: 'work', tk: 'known', i: 2 }),
      row(now - 500, { b: 'keep', k: 'work-2', tk: 'unknown', i: 1 }),
      row(rangeOf('7d', 0, now).to, { b: 'keep' }),
      row(now - 200, { b: 'skip' }),
    ],
    tasks: [
      { id: 'old', b: 'keep', trigger: 'user', title: 'Previous', start: from - 2000, end: from - 1000 },
      { id: 'work', b: 'keep', t: 'known', sched: 'nightly', trigger: 'schedule', title: 'First', start: now - 2000, end: now - 1500 },
      { id: 'work-2', b: 'keep', t: 'unknown', sched: 'nightly', trigger: 'schedule', title: 'Second', start: now - 1000, end: now - 500 },
    ],
    running: [{ id: 'live', b: 'keep', trigger: 'dm', title: 'Live', start: now }, { id: 'excluded', b: 'skip', trigger: 'dm', title: 'Excluded', start: now }],
  }, {
    now, range: '7d', bot: 'keep',
    price: () => ({ input: 1, output: 1, currency: 'USD', source: 'user' }),
    schedules: new Map([['nightly', 'Nightly schedule']]),
    tickets: new Map([['known', { botId: 'mapped', title: 'Known ticket' }]]),
  });
  assert.equal(detail.totals.calls, 2);
  assert.equal(detail.prev.calls, 2);
  assert.equal(detail.prev.tasks, 1);
  assert.deepEqual(detail.schedules.map(({ title, runs, cost }) => ({ title, runs, cost })), [{ title: 'Nightly schedule', runs: 2, cost: { USD: 0.000007 } }]);
  assert.equal(detail.tickets.find((ticket) => ticket.id === 'known').bot, 'mapped');
  assert.equal(detail.tickets.find((ticket) => ticket.id === 'known').title, 'Known ticket');
  assert.equal(detail.tickets.find((ticket) => ticket.id === 'unknown').bot, 'keep');
  assert.equal(detail.tickets.find((ticket) => ticket.id === 'unknown').title, '');

  const filteredAll = report({ calls: [row(now - 1, { b: 'keep' }), row(now - 1, { b: 'skip' })], tasks: [] }, {
    range: 'all', bot: 'keep', now, price: () => null,
  });
  assert.equal(filteredAll.totals.calls, 1);
});

test('ticket usage lists finished and running runs with priced and unpriced calls', () => {
  const calls = [row(1, { tk: 't', k: 'run', i: 2 }), row(2, { tk: 't', i: 4, m: 'unpriced' }), row(3, { tk: 'other' })];
  const data = {
    calls,
    tasks: [{ id: 'run', t: 't', trigger: 'user', title: 'Done', start: 1, end: 2, status: null }, { id: 'empty', t: 't', trigger: 'schedule', title: 'No calls', start: 3 }],
    running: [{ id: 'live', t: 't', trigger: 'dm', title: 'Live', start: 4 }],
  };
  const result = ticketUsage(data, 't', (model) => (model === 'model' ? { input: 1, output: 1 } : null));
  assert.equal(result.calls, 2);
  assert.equal(result.tokens, 10);
  assert.equal(result.unpriced, 6);
  assert.deepEqual(result.runs.map((run) => run.status), ['done', 'running', 'running']);
  assert.equal(result.runs[1].tokens, 0);
  assert.deepEqual(ticketUsage({ calls: [], tasks: [] }, 'missing', () => null), { runs: [], tokens: 0, calls: 0, cost: {}, unpriced: 0 });
});

test('todayByBot includes timestamps within the local day range', () => {
  const now = Date.UTC(2026, 10, 25, 12);
  assert.deepEqual(todayByBot([row(now - 1, { b: 'a' }), row(now - 20 * 86_400_000, { b: 'old' }), row(now + 1, { b: 'future' })], 0, now), { a: 3, future: 3 });
});
