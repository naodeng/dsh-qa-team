import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWorkflowRuns } from '../lib/qa-workflow-runs.mjs';
import { createRunSnapshot, transitionRun } from '../lib/qa-run-state.mjs';
import { createArtifactIndex } from '../lib/qa-artifacts.mjs';

const roots = [];
const tempProject = () => {
  const path = mkdtempSync(join(tmpdir(), 'dsh-qa-runs-'));
  roots.push(path);
  return path;
};
test.afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});
const runInput = () => ({
  runId: 'run-001', project: { id: 'pjabcdefgh', key: 'PAY', name: 'Payments QA' },
  workflow: { id: 'qa-flow', stages: [{ id: 'requirements', order: 1, roleIds: ['analyst'], manualReviewRequired: false }] },
  roles: [{ id: 'analyst', botId: 'bot-1', skillIds: ['analysis/requirements'] }],
  skills: [{ skillId: 'analysis/requirements', version: '1.0.0' }],
  inputFiles: [], language: 'zh', outputFormat: 'markdown', autoFlow: true,
});

test('workflow run snapshots persist in the project run manifest and survive a new store instance', () => {
  const projectDir = tempProject();
  const store = createWorkflowRuns(projectDir, { now: () => 10 });
  const run = createRunSnapshot(runInput());
  store.create(run);
  const running = transitionRun(run, 'start', { now: () => 20 });
  store.update(run.runId, running);
  const restored = createWorkflowRuns(projectDir).get(run.runId);
  assert.equal(restored.status, 'RUNNING');
  assert.equal(restored.stageRuns[0].attempt, 1);
  assert.equal(createWorkflowRuns(projectDir).list()[0].runId, run.runId);
  const manifest = JSON.parse(readFileSync(join(projectDir, '.ai-qa', 'runs', run.runId, 'manifest.json'), 'utf8'));
  assert.equal(manifest.run.status, 'RUNNING');
  assert.deepEqual(manifest.artifacts, []);
});

test('workflow run creation rejects duplicate IDs and updates cannot change the run identity', () => {
  const projectDir = tempProject();
  const store = createWorkflowRuns(projectDir);
  const run = createRunSnapshot(runInput());
  store.create(run);
  assert.throws(() => store.create(run), /run already exists/);
  assert.throws(() => store.update(run.runId, { ...run, runId: 'run-other' }), /run identity cannot change/);
  assert.equal(store.get(run.runId).status, 'READY');
});

test('recovery blocks interrupted running work without changing attempts or replaying tickets', () => {
  const projectDir = tempProject();
  const store = createWorkflowRuns(projectDir, { now: () => 500 });
  let run = createRunSnapshot(runInput());
  run = transitionRun(run, 'start', { now: () => 100 });
  store.create(run);
  const recovered = createWorkflowRuns(projectDir, { now: () => 500 }).recover();
  assert.equal(recovered[0].status, 'BLOCKED');
  assert.equal(recovered[0].stageRuns[0].status, 'BLOCKED');
  assert.equal(recovered[0].stageRuns[0].attempt, 1);
  assert.equal(recovered[0].stageRuns[0].attempts.length, 1);
  assert.match(recovered[0].blockReason, /restart/i);
});

test('recovery preserves a run waiting for a user review', () => {
  const projectDir = tempProject();
  const store = createWorkflowRuns(projectDir);
  let run = createRunSnapshot(runInput());
  run = transitionRun(run, 'start');
  run = transitionRun(run, 'wait-review', { stageId: 'requirements', reportHash: 'a'.repeat(64), artifactHashes: [] });
  store.create(run);
  assert.equal(store.recover()[0].status, 'WAITING_REVIEW');
});

test('run updates preserve artifacts recorded by the separate artifact index', () => {
  const projectDir = tempProject();
  const store = createWorkflowRuns(projectDir);
  const artifacts = createArtifactIndex(projectDir);
  const run = createRunSnapshot(runInput());
  store.create(run);
  const outputDir = join(projectDir, '.ai-qa', 'runs', run.runId);
  const output = 'summary.md';
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, output), '# Summary');
  artifacts.recordArtifact({
    runId: run.runId, stageId: 'requirements', roleId: 'analyst', path: output, requestedFormat: 'markdown',
    skillSnapshot: { skillId: 'analysis/requirements', version: '1.0.0' }, sourcePaths: [], qualityStatus: 'UNKNOWN',
    formatValidation: { status: 'PASS', validator: 'qa-skill', checkedAt: '2026-12-01T00:00:00.000Z' },
  });
  store.update(run.runId, transitionRun(run, 'start'));
  const manifest = JSON.parse(readFileSync(join(projectDir, '.ai-qa', 'runs', run.runId, 'manifest.json'), 'utf8'));
  assert.equal(manifest.run.status, 'RUNNING');
  assert.equal(manifest.artifacts.length, 1);
});
