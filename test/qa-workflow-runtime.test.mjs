import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWorkflowRuns } from '../lib/qa-workflow-runs.mjs';
import { createWorkflowRuntime } from '../lib/qa-workflow-runtime.mjs';
import { createArtifactIndex } from '../lib/qa-artifacts.mjs';

const roots = [];
const makeRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-qa-runtime-'));
  roots.push(root);
  return root;
};
test.afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const workflow = (stages = [
  { id: 'analysis', order: 1, roleIds: ['analyst', 'reviewer'], required: true, manualReviewRequired: false },
  { id: 'cases', order: 2, roleIds: ['analyst'], required: true, manualReviewRequired: false },
]) => ({ id: 'test-flow', version: '1.0.0', stages });
const roles = [
  { id: 'analyst', botId: 'bot-analyst', skillIds: ['analysis/requirements'] },
  { id: 'reviewer', botId: 'bot-reviewer', skillIds: ['analysis/review'] },
];
const input = (overrides = {}) => ({
  runId: 'run-1', project: { id: 'pjabcdefgh', key: 'PAY', name: 'Payments' }, workflow: workflow(), roles,
  skills: [
    { skillId: 'analysis/requirements', version: '1.0.0' },
    { skillId: 'analysis/review', version: '1.0.0' },
  ], inputFiles: [], language: 'zh', outputFormat: 'markdown', ...overrides,
});
const reportText = (link, patch = {}) => JSON.stringify({
  id: `${link.runId}-${link.stageId}-${link.roleId}-${link.attempt}`,
  runId: link.runId, sourceId: 'pjabcdefgh', stageId: link.stageId, roleId: link.roleId, attempt: link.attempt,
  facts: [], evidence: [], findings: [], risks: [], gaps: [], questions: [], actions: [], confidence: 0.9,
  skillSnapshot: { skillId: link.roleId === 'reviewer' ? 'analysis/review' : 'analysis/requirements', version: '1.0.0' }, ...patch,
});

function harness({ openFailureFor = '' } = {}) {
  const root = makeRoot();
  const runs = createWorkflowRuns(root, { now: () => 100 });
  const artifacts = createArtifactIndex(root);
  const ticketsById = new Map();
  const dispatches = [];
  let nextTicket = 1;
  const tickets = {
    get: (id) => ticketsById.get(id),
    list: () => [...ticketsById.values()],
    patch(id, patch) {
      const ticket = { ...ticketsById.get(id), ...patch };
      ticketsById.set(id, ticket);
      return ticket;
    },
  };
  const runtime = createWorkflowRuntime({
    runs,
    tickets,
    ticketStatus: (ticket) => ticket.stage ?? 'queued',
    artifactsFor: () => artifacts,
    async openTicket(request) {
      dispatches.push(request);
      if (request.roleId === openFailureFor) throw new Error('ticket host unavailable');
      const ticket = { id: `ticket-${nextTicket++}`, botId: request.botId, qaRun: request.link, reports: [], stage: 'working' };
      ticketsById.set(ticket.id, ticket);
      return ticket;
    },
    now: () => 200,
  });
  return { runs, tickets, runtime, dispatches, artifacts, root };
}

async function finish(runtime, tickets, ticketId, text, status = 'done') {
  const ticket = tickets.get(ticketId);
  const updated = { ...ticket, stage: status === 'done' ? 'done' : 'failed', ended: status === 'done' ? { outcome: 'done' } : { outcome: 'failed' }, reports: [...ticket.reports, { at: 300, status, text }] };
  await runtime.onTicketChanged(updated);
  return updated;
}

test('starts a run by dispatching all assigned roles in parallel without hiring bots', async () => {
  const { runtime, runs, dispatches } = harness();
  const run = await runtime.start(input());
  assert.equal(run.status, 'RUNNING');
  assert.deepEqual(dispatches.map((item) => item.roleId).sort(), ['analyst', 'reviewer']);
  assert.ok(dispatches.every((item) => item.botId.startsWith('bot-')));
  assert.ok(dispatches.every((item) => item.idempotencyKey.includes('run-1:analysis:1:')));
  assert.deepEqual(runs.get('run-1').stageRuns[0].attempts[0].tickets.map((item) => item.roleId).sort(), ['analyst', 'reviewer']);
});

test('a completed stage waits for every role, then starts the next stage exactly once', async () => {
  const { runtime, tickets, runs, dispatches } = harness();
  await runtime.start(input());
  const initial = [...dispatches];
  for (const request of initial) {
    const ticket = tickets.list().find((item) => item.qaRun.roleId === request.roleId);
    await finish(runtime, tickets, ticket.id, reportText(ticket.qaRun));
  }
  assert.equal(runs.get('run-1').stageRuns[0].status, 'COMPLETED');
  assert.equal(runs.get('run-1').stageRuns[1].status, 'RUNNING');
  assert.equal(dispatches.length, 3);
  const last = tickets.list().find((ticket) => ticket.qaRun.stageId === 'cases');
  await finish(runtime, tickets, last.id, reportText(last.qaRun));
  await runtime.onTicketChanged(tickets.get(last.id));
  assert.equal(runs.get('run-1').status, 'COMPLETED');
  assert.equal(dispatches.length, 3);
});

test('invalid role reports block the run and do not start downstream work', async () => {
  const { runtime, tickets, runs, dispatches } = harness();
  await runtime.start(input());
  const ticket = tickets.list()[0];
  await finish(runtime, tickets, ticket.id, reportText(ticket.qaRun, { stageId: 'wrong-stage' }));
  assert.equal(runs.get('run-1').status, 'BLOCKED');
  assert.match(runs.get('run-1').blockReason, /report contract/i);
  assert.equal(dispatches.length, 2);
});

test('required ticket failure blocks the stage and leaves other runs untouched', async () => {
  const { runtime, tickets, runs, dispatches } = harness();
  await runtime.start(input());
  const ticket = tickets.list()[0];
  await finish(runtime, tickets, ticket.id, 'worker could not run', 'blocked');
  assert.equal(runs.get('run-1').status, 'BLOCKED');
  assert.match(runs.get('run-1').blockReason, /ticket .* failed/i);
  assert.equal(dispatches.length, 2);
});

test('manual review blocks progression until a hash-bound approval arrives', async () => {
  const { runtime, tickets, runs, dispatches } = harness();
  const value = input({ workflow: workflow([{ id: 'analysis', order: 1, roleIds: ['analyst'], required: true, manualReviewRequired: true }, { id: 'cases', order: 2, roleIds: ['reviewer'], required: true, manualReviewRequired: false }]) });
  await runtime.start(value);
  const ticket = tickets.list()[0];
  await finish(runtime, tickets, ticket.id, reportText(ticket.qaRun));
  const waiting = runs.get('run-1');
  assert.equal(waiting.status, 'WAITING_REVIEW');
  assert.equal(dispatches.length, 1);
  const approved = await runtime.decideReview({ runId: 'run-1', stageId: 'analysis', decision: 'PASS', actor: 'inao', comment: 'Reviewed' });
  assert.equal(approved.stageRuns[0].reviews[0].decision, 'PASS');
  assert.equal(approved.stageRuns[1].status, 'RUNNING');
  assert.equal(dispatches.length, 2);
});

test('role artifacts must cite run inputs and are hash-bound to manual review', async () => {
  const { runtime, tickets, runs, artifacts, root } = harness();
  const source = 'Requirement details';
  const sourceHash = createHash('sha256').update(source).digest('hex');
  writeFileSync(join(root, 'requirements.md'), source);
  await runtime.start(input({
    workflow: workflow([{ id: 'analysis', order: 1, roleIds: ['analyst'], required: true, manualReviewRequired: true }]),
    inputFiles: [{ path: 'requirements.md', sha256: sourceHash, bytes: source.length, readable: true }],
  }));
  const ticket = tickets.list()[0];
  const outputDir = join(root, '.ai-qa', 'runs', 'run-1');
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, 'analysis.md'), '# Analysis');
  const updated = await finish(runtime, tickets, ticket.id, reportText(ticket.qaRun, { artifacts: [{
    path: 'analysis.md', requestedFormat: 'markdown', sourcePaths: [{ path: 'requirements.md', sha256: sourceHash }],
    qualityStatus: 'UNKNOWN', formatValidation: { status: 'PASS', validator: 'qa-skill', checkedAt: '2026-12-01T00:00:00.000Z' },
  }] }));
  const waiting = runs.get('run-1');
  assert.equal(waiting.status, 'WAITING_REVIEW');
  assert.equal(artifacts.list('run-1').length, 1);
  assert.deepEqual(waiting.stageRuns[0].reviewArtifactHashes, [artifacts.list('run-1')[0].sha256]);
  await runtime.onTicketChanged(updated);
  assert.equal(artifacts.list('run-1').length, 1, 'replayed Ticket events do not duplicate saved artifacts');
});

test('artifact descriptors with hashes outside the run snapshot block without writing a partial index', async () => {
  const { runtime, tickets, runs, artifacts, root } = harness();
  await runtime.start(input({ workflow: workflow([{ id: 'analysis', order: 1, roleIds: ['analyst'], required: true, manualReviewRequired: false }]) }));
  const ticket = tickets.list()[0];
  const outputDir = join(root, '.ai-qa', 'runs', 'run-1');
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, 'analysis.md'), '# Analysis');
  await finish(runtime, tickets, ticket.id, reportText(ticket.qaRun, { artifacts: [{
    path: 'analysis.md', requestedFormat: 'markdown', sourcePaths: [{ path: 'other.md', sha256: 'f'.repeat(64) }],
    qualityStatus: 'UNKNOWN', formatValidation: { status: 'PASS', validator: 'qa-skill', checkedAt: '2026-12-01T00:00:00.000Z' },
  }] }));
  assert.equal(runs.get('run-1').status, 'BLOCKED');
  assert.match(runs.get('run-1').blockReason, /source hash is not in this run snapshot/);
  assert.deepEqual(artifacts.list('run-1'), []);
});

test('a later stage can cite an indexed artifact from an earlier stage', async () => {
  const { runtime, tickets, runs, artifacts, root } = harness();
  const stages = [
    { id: 'analysis', order: 1, roleIds: ['analyst'], required: true, manualReviewRequired: false },
    { id: 'cases', order: 2, roleIds: ['analyst'], required: true, manualReviewRequired: false },
  ];
  await runtime.start(input({ workflow: workflow(stages) }));

  const analysisPath = '.ai-qa/runs/run-1/analysis.md';
  mkdirSync(join(root, '.ai-qa', 'runs', 'run-1'), { recursive: true });
  writeFileSync(join(root, analysisPath), '# Requirement analysis');
  const analysisTicket = tickets.list()[0];
  await finish(runtime, tickets, analysisTicket.id, reportText(analysisTicket.qaRun, { artifacts: [{
    path: 'analysis.md', requestedFormat: 'markdown', sourcePaths: [],
    qualityStatus: 'UNKNOWN', formatValidation: { status: 'PASS', validator: 'qa-skill', checkedAt: 'now' },
  }] }));

  const casesTicket = tickets.list().find((ticket) => ticket.qaRun.stageId === 'cases');
  const analysisArtifact = artifacts.list('run-1')[0];
  writeFileSync(join(root, '.ai-qa', 'runs', 'run-1', 'cases.md'), '# Test cases');
  await finish(runtime, tickets, casesTicket.id, reportText(casesTicket.qaRun, { artifacts: [{
    path: 'cases.md', requestedFormat: 'markdown',
    sourcePaths: [{ path: analysisPath, sha256: analysisArtifact.sha256 }],
    qualityStatus: 'UNKNOWN', formatValidation: { status: 'PASS', validator: 'qa-skill', checkedAt: 'now' },
  }] }));

  assert.equal(runs.get('run-1').status, 'COMPLETED');
  assert.deepEqual(artifacts.list('run-1')[1].sourcePaths, [{ path: analysisPath, sha256: analysisArtifact.sha256 }]);
});

test('review decisions reject artifacts changed after the review snapshot', async () => {
  for (const decision of ['PASS', 'RETURN']) {
    const { runtime, tickets, runs, root } = harness();
    await runtime.start(input({ workflow: workflow([{ id: 'analysis', order: 1, roleIds: ['analyst'], required: true, manualReviewRequired: true }]) }));
    const artifactPath = join(root, '.ai-qa', 'runs', 'run-1', 'analysis.md');
    mkdirSync(join(root, '.ai-qa', 'runs', 'run-1'), { recursive: true });
    writeFileSync(artifactPath, '# Reviewed analysis');
    const ticket = tickets.list()[0];
    await finish(runtime, tickets, ticket.id, reportText(ticket.qaRun, { artifacts: [{
      path: 'analysis.md', requestedFormat: 'markdown', sourcePaths: [],
      qualityStatus: 'UNKNOWN', formatValidation: { status: 'PASS', validator: 'qa-skill', checkedAt: 'now' },
    }] }));
    assert.equal(runs.get('run-1').status, 'WAITING_REVIEW');
    writeFileSync(artifactPath, '# Changed after review started');

    await assert.rejects(runtime.decideReview({ runId: 'run-1', stageId: 'analysis', decision, targets: ['analyst'] }), /snapshot changed|artifact.*changed/i);
    assert.equal(runs.get('run-1').status, 'WAITING_REVIEW');
    assert.equal(runs.get('run-1').stageRuns[0].reviews.length, 0);
  }
});

test('review return creates a new attempt, keeps old report evidence, and applies its target', async () => {
  const { runtime, tickets, runs, dispatches } = harness();
  const value = input({ workflow: workflow([{ id: 'analysis', order: 1, roleIds: ['analyst', 'reviewer'], required: true, manualReviewRequired: true }]) });
  await runtime.start(value);
  const first = tickets.list();
  for (const ticket of first) {
    const facts = ticket.qaRun.roleId === 'analyst' ? ['REJECTED-REPORT-MARKER-91'] : [];
    await finish(runtime, tickets, ticket.id, reportText(ticket.qaRun, { facts }));
  }
  const returned = await runtime.decideReview({ runId: 'run-1', stageId: 'analysis', decision: 'RETURN', actor: 'inao', comment: 'REWORK-COMMENT-92: verify the requirement gaps', targets: ['analyst'] });
  assert.equal(returned.stageRuns[0].attempt, 2);
  assert.deepEqual(returned.stageRuns[0].attempts[0].reports.map((report) => report.roleId).sort(), ['analyst', 'reviewer']);
  assert.equal(dispatches.at(-1).roleId, 'analyst');
  assert.match(dispatches.at(-1).text, /REWORK-COMMENT-92/);
  assert.match(dispatches.at(-1).text, /REJECTED-REPORT-MARKER-91/);
  assert.equal(dispatches.length, 3);
});

test('missing role bindings and dispatch errors block instead of creating substitute bots', async () => {
  const missing = harness();
  await assert.rejects(missing.runtime.start(input({ roles: [roles[0]] })), /unassigned workflow role reviewer/);
  assert.equal(missing.dispatches.length, 0);
  assert.equal(missing.runs.get('run-1').status, 'BLOCKED');
  const failed = harness({ openFailureFor: 'analyst' });
  await assert.rejects(failed.runtime.start(input()), /ticket host unavailable/);
  assert.equal(failed.runs.get('run-1').status, 'BLOCKED');
});
