import assert from 'node:assert/strict';
import test from 'node:test';
import { createRunSnapshot, transitionRun, validateRoleReport } from '../lib/qa-run-state.mjs';

const input = () => ({
  runId: 'run-001',
  project: { id: 'pjabcdefgh', key: 'PAY', name: 'Payments QA', language: 'zh' },
  workflow: { id: 'qa-flow', name: { zh: 'QA 流程', en: 'QA Flow' }, stages: [
    { id: 'requirements', order: 1, roleIds: ['analyst'], manualReviewRequired: false },
    { id: 'test-cases', order: 2, roleIds: ['case-writer'], manualReviewRequired: false },
  ] },
  roles: [{ id: 'analyst', name: { zh: '需求分析师', en: 'Requirement Analyst' } }],
  skills: [{ skillId: 'analysis/requirements', version: '1.2.0', sourceCommit: 'abc123' }],
  inputFiles: [{ path: 'requirements.md', sha256: 'a'.repeat(64) }],
  language: 'zh',
  outputFormat: 'markdown',
  modelProvider: 'deepseek',
  hostCapabilities: { nativeXlsx: { create: true, validate: true } },
  autoFlow: true,
});

test('run snapshot copies and freezes workflow, roles, Skills and source evidence; execution starts unknown', () => {
  const source = input();
  const run = createRunSnapshot(source);
  source.project.name = 'Changed after start';
  source.workflow.stages[0].roleIds.push('other');
  assert.equal(run.project.name, 'Payments QA');
  assert.deepEqual(run.workflow.stages[0].roleIds, ['analyst']);
  assert.equal(run.status, 'READY');
  assert.equal(run.executionStatus, 'UNKNOWN');
  assert.equal(Object.isFrozen(run), true);
  assert.equal(Object.isFrozen(run.workflow.stages[0].roleIds), true);
  assert.deepEqual(run.stageRuns.map((stage) => [stage.id, stage.status, stage.attempt]), [
    ['requirements', 'QUEUED', 0],
    ['test-cases', 'QUEUED', 0],
  ]);
});

test('start and stage completion move through ordered stages without mutating the prior snapshot', () => {
  const ready = createRunSnapshot(input());
  const running = transitionRun(ready, 'start', { now: () => 10 });
  assert.equal(running.status, 'RUNNING');
  assert.deepEqual([running.stageRuns[0].status, running.stageRuns[0].attempt], ['RUNNING', 1]);
  const next = transitionRun(running, 'stage-complete', { stageId: 'requirements', now: () => 20 });
  assert.deepEqual(next.stageRuns.map((stage) => stage.status), ['COMPLETED', 'RUNNING']);
  assert.equal(ready.stageRuns[0].status, 'QUEUED');
  const done = transitionRun(next, 'stage-complete', { stageId: 'test-cases', now: () => 30 });
  assert.equal(done.status, 'COMPLETED');
  assert.equal(done.stageRuns[1].status, 'COMPLETED');
});

test('manual review waits for an explicit decision and records the reviewed report hash', () => {
  const source = input();
  source.workflow.stages[1].manualReviewRequired = true;
  let run = transitionRun(createRunSnapshot(source), 'start');
  run = transitionRun(run, 'stage-complete', { stageId: 'requirements' });
  run = transitionRun(run, 'stage-complete', { stageId: 'test-cases', reportHash: 'b'.repeat(64), artifactHashes: [] });
  assert.equal(run.status, 'WAITING_REVIEW');
  const approved = transitionRun(run, 'review-pass', { stageId: 'test-cases', reportHash: 'b'.repeat(64), artifactHashes: [], actor: 'user', comment: 'Looks good', now: () => 50 });
  assert.equal(approved.status, 'COMPLETED');
  assert.deepEqual(approved.stageRuns[1].reviews[0], {
    decision: 'PASS', actor: 'user', comment: 'Looks good', reportHash: 'b'.repeat(64), artifactHashes: [], at: 50,
  });
});

test('review return keeps attempts, targets rework and blocks after two retry rounds', () => {
  let run = transitionRun(createRunSnapshot(input()), 'start');
  run = transitionRun(run, 'wait-review', { stageId: 'requirements', reportHash: 'c'.repeat(64), artifactHashes: [] });
  run = transitionRun(run, 'review-return', { stageId: 'requirements', reportHash: 'c'.repeat(64), artifactHashes: [], targets: ['analyst'], comment: 'Clarify missing cases' });
  assert.equal(run.stageRuns[0].status, 'REWORK');
  assert.deepEqual(run.stageRuns[0].reworkTargets, ['analyst']);
  run = transitionRun(run, 'retry-stage', { stageId: 'requirements' });
  assert.equal(run.stageRuns[0].attempt, 2);
  assert.equal(run.stageRuns[0].attempts.length, 2);
  run = transitionRun(run, 'wait-review', { stageId: 'requirements', reportHash: 'd'.repeat(64), artifactHashes: [] });
  run = transitionRun(run, 'review-return', { stageId: 'requirements', reportHash: 'd'.repeat(64), artifactHashes: [] });
  run = transitionRun(run, 'retry-stage', { stageId: 'requirements' });
  run = transitionRun(run, 'wait-review', { stageId: 'requirements', reportHash: 'e'.repeat(64), artifactHashes: [] });
  const blocked = transitionRun(run, 'review-return', { stageId: 'requirements', reportHash: 'e'.repeat(64), artifactHashes: [] });
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(blocked.stageRuns[0].status, 'BLOCKED');
  assert.equal(blocked.stageRuns[0].attempts.length, 3);
});

test('illegal transitions, unknown stages and decisions leave the original run unchanged', () => {
  const ready = createRunSnapshot(input());
  assert.throws(() => transitionRun(ready, 'stage-complete', { stageId: 'requirements' }), /cannot complete a stage that is not running/);
  const running = transitionRun(ready, 'start');
  assert.throws(() => transitionRun(running, 'stage-complete', { stageId: 'unknown' }), /unknown stage/);
  assert.throws(() => transitionRun(running, 'review-pass', { stageId: 'requirements' }), /stage is not waiting for review/);
  assert.throws(() => transitionRun(running, 'unknown-event'), /unknown run event/);
  assert.equal(ready.status, 'READY');
  assert.equal(running.stageRuns[0].status, 'RUNNING');
});

test('resume does not create a new attempt, and block/cancel preserve unknown execution status', () => {
  let run = transitionRun(createRunSnapshot(input()), 'start');
  run = transitionRun(run, 'pause');
  const attempts = run.stageRuns[0].attempts.length;
  run = transitionRun(run, 'resume');
  assert.equal(run.status, 'RUNNING');
  assert.equal(run.stageRuns[0].attempts.length, attempts);
  const canceled = transitionRun(run, 'cancel');
  assert.equal(canceled.status, 'CANCELED');
  assert.equal(canceled.executionStatus, 'UNKNOWN');
});

test('role report validation checks run, source, stage, role and attempt identity', () => {
  const report = {
    id: 'report-1', runId: 'run-001', sourceId: 'ticket-1', stageId: 'requirements', roleId: 'analyst', attempt: 2,
    facts: [], evidence: [], findings: [], risks: [], gaps: [], questions: [], actions: [], confidence: 0.8,
    skillSnapshot: { skillId: 'analysis/requirements', version: '1.2.0' },
  };
  const expected = { runId: 'run-001', sourceId: 'ticket-1', stageId: 'requirements', roleId: 'analyst', attempt: 2 };
  assert.deepEqual(validateRoleReport(report, expected), { valid: true, errors: [] });
  const rejected = validateRoleReport({ ...report, stageId: 'test-cases', roleId: 'case-writer', attempt: 1 }, expected);
  assert.equal(rejected.valid, false);
  assert.match(rejected.errors.join(' '), /stageId.*roleId.*attempt/);
});

test('run snapshot rejects absent or duplicate stage identities and unsupported output formats', () => {
  const noStages = input();
  noStages.workflow.stages = [];
  assert.throws(() => createRunSnapshot(noStages), /workflow must have at least one stage/);
  const duplicate = input();
  duplicate.workflow.stages[1].id = 'requirements';
  assert.throws(() => createRunSnapshot(duplicate), /stage ids must be unique/);
  const invalidFormat = input();
  invalidFormat.outputFormat = 'xls';
  assert.throws(() => createRunSnapshot(invalidFormat), /unsupported output format/);
});

test('review decisions cannot be reused after report or artifact hashes change', () => {
  const source = input();
  source.workflow.stages[1].manualReviewRequired = true;
  let run = transitionRun(createRunSnapshot(source), 'start');
  run = transitionRun(run, 'stage-complete', { stageId: 'requirements' });
  run = transitionRun(run, 'stage-complete', { stageId: 'test-cases', reportHash: 'b'.repeat(64), artifactHashes: ['c'.repeat(64)] });
  assert.throws(() => transitionRun(run, 'review-pass', { stageId: 'test-cases', reportHash: 'd'.repeat(64), artifactHashes: ['c'.repeat(64)] }), /review snapshot changed/);
  assert.throws(() => transitionRun(run, 'review-pass', { stageId: 'test-cases', reportHash: 'b'.repeat(64), artifactHashes: ['e'.repeat(64)] }), /review snapshot changed/);
  assert.equal(run.status, 'WAITING_REVIEW');
  const approved = transitionRun(run, 'review-pass', { stageId: 'test-cases', reportHash: 'b'.repeat(64), artifactHashes: ['c'.repeat(64)] });
  assert.equal(approved.status, 'COMPLETED');
});
