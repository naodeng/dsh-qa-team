import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createArtifactIndex } from '../lib/qa-artifacts.mjs';

const projects = [];
const projectOf = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qa-artifacts-'));
  projects.push(dir);
  return dir;
};
test.afterEach(() => {
  for (const dir of projects.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const hash = (text) => createHash('sha256').update(text).digest('hex');
const sourcePaths = [{ path: 'requirements.md', sha256: hash('requirements') }];
const skillSnapshot = { skillId: 'testing-types/test-case-writing', language: 'zh', version: '2.1.0', sourceCommit: 'abc123' };
const validArtifact = (projectDir, overrides = {}) => {
  const file = join(projectDir, '.ai-qa', 'runs', 'run-001', 'cases.md');
  mkdirSync(join(projectDir, '.ai-qa', 'runs', 'run-001'), { recursive: true });
  writeFileSync(file, '# Test cases\n');
  return {
    runId: 'run-001',
    stageId: 'test-cases',
    roleId: 'case-writer',
    path: '.ai-qa/runs/run-001/cases.md',
    requestedFormat: 'markdown',
    skillSnapshot,
    sourcePaths,
    qualityStatus: 'UNKNOWN',
    formatValidation: { status: 'PASS', validator: 'qa-skill', checkedAt: '2026-12-01T00:00:00.000Z' },
    ...overrides,
  };
};

test('records a validated artifact, source hashes and quality state in the durable run manifest', () => {
  const projectDir = projectOf();
  writeFileSync(join(projectDir, 'requirements.md'), 'requirements');
  const index = createArtifactIndex(projectDir);
  const artifact = index.recordArtifact(validArtifact(projectDir));
  const manifestPath = join(projectDir, '.ai-qa', 'runs', 'run-001', 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.equal(artifact.path, '.ai-qa/runs/run-001/cases.md');
  assert.equal(artifact.requestedFormat, 'markdown');
  assert.equal(artifact.sha256, hash('# Test cases\n'));
  assert.deepEqual(artifact.sourcePaths, sourcePaths);
  assert.equal(artifact.qualityStatus, 'UNKNOWN');
  assert.deepEqual(manifest.artifacts, [artifact]);
  assert.equal(index.list('run-001').length, 1);
});

test('records an artifact batch only after every file passes validation', () => {
  const projectDir = projectOf();
  const index = createArtifactIndex(projectDir);
  const first = validArtifact(projectDir);
  const invalid = validArtifact(projectDir, { path: '.ai-qa/runs/run-001/notes.txt', requestedFormat: 'csv' });
  assert.throws(() => index.recordArtifacts([first, invalid]), /file extension does not match/);
  assert.deepEqual(index.list('run-001'), [], 'a bad later descriptor does not leave a partial manifest');

  const csv = join(projectDir, '.ai-qa', 'runs', 'run-001', 'notes.csv');
  writeFileSync(csv, 'id,title\n1,Login\n');
  const second = { ...invalid, path: '.ai-qa/runs/run-001/notes.csv' };
  const saved = index.recordArtifacts([first, second]);
  assert.equal(saved.length, 2);
  assert.deepEqual(index.list('run-001').map((item) => item.path), [first.path, second.path]);
});

test('requires native XLSX creation and workbook validation capability', () => {
  const projectDir = projectOf();
  const index = createArtifactIndex(projectDir, { hostCapabilities: {} });
  const input = validArtifact(projectDir, {
    path: '.ai-qa/runs/run-001/cases.xlsx',
    requestedFormat: 'xlsx',
    formatValidation: { status: 'PASS', validator: 'office-skill', checkedAt: '2026-12-01T00:00:00.000Z', nativeWorkbook: true },
  });
  writeFileSync(join(projectDir, input.path), 'PK\u0003\u0004workbook');
  assert.throws(() => index.recordArtifact(input), /native XLSX creation and workbook validation are both required/);
  assert.deepEqual(index.list('run-001'), []);
});

test('rejects a text file renamed to xlsx when the validator does not confirm a native workbook', () => {
  const projectDir = projectOf();
  const index = createArtifactIndex(projectDir, { hostCapabilities: { nativeXlsx: { create: true, validate: true } } });
  const input = validArtifact(projectDir, {
    path: '.ai-qa/runs/run-001/cases.xlsx',
    requestedFormat: 'xlsx',
    formatValidation: { status: 'PASS', validator: 'office-skill', checkedAt: '2026-12-01T00:00:00.000Z', nativeWorkbook: false },
  });
  writeFileSync(join(projectDir, input.path), 'case_id,title\n1,login\n');
  assert.throws(() => index.recordArtifact(input), /validator did not confirm a native workbook/);
  assert.deepEqual(index.list('run-001'), []);
});

test('blocks missing or failed format validation and mismatched file extensions', () => {
  const projectDir = projectOf();
  const index = createArtifactIndex(projectDir);
  const missing = validArtifact(projectDir, { formatValidation: undefined });
  assert.throws(() => index.recordArtifact(missing), /successful format validation is required/);
  const failed = validArtifact(projectDir, { formatValidation: { status: 'FAIL', validator: 'qa-skill', checkedAt: 'now' } });
  assert.throws(() => index.recordArtifact(failed), /successful format validation is required/);
  const wrongExtension = validArtifact(projectDir, { path: '.ai-qa/runs/run-001/cases.csv' });
  assert.throws(() => index.recordArtifact(wrongExtension), /file extension does not match requested format/);
  assert.deepEqual(index.list('run-001'), []);
});

test('rejects output outside its run folder and leaves it unchanged', () => {
  const projectDir = projectOf();
  const outside = join(projectDir, 'final.md');
  writeFileSync(outside, 'do not replace');
  const index = createArtifactIndex(projectDir);
  const input = validArtifact(projectDir, { path: outside });
  assert.throws(() => index.recordArtifact(input), /artifact path must stay inside its run folder/);
  assert.equal(readFileSync(outside, 'utf8'), 'do not replace');
});

test('duplicate output paths and output symlinks are rejected without replacing prior files', () => {
  const projectDir = projectOf();
  const index = createArtifactIndex(projectDir);
  const input = validArtifact(projectDir);
  index.recordArtifact(input);
  const before = readFileSync(join(projectDir, input.path), 'utf8');
  assert.throws(() => index.recordArtifact(input), /artifact path is already recorded/);
  assert.equal(readFileSync(join(projectDir, input.path), 'utf8'), before);

  const outside = join(projectDir, 'outside.md');
  writeFileSync(outside, 'private');
  const linked = join(projectDir, '.ai-qa', 'runs', 'run-001', 'linked.md');
  symlinkSync(outside, linked);
  assert.throws(() => index.recordArtifact(validArtifact(projectDir, { path: '.ai-qa/runs/run-001/linked.md' })), /symbolic links are not accepted/);
  assert.equal(readFileSync(outside, 'utf8'), 'private');
});

test('listing a run refuses a symbolic-link run directory', () => {
  const projectDir = projectOf();
  const outside = projectOf();
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'manifest.json'), JSON.stringify({ version: 1, runId: 'run-evil', artifacts: [{ path: 'private.md' }] }));
  mkdirSync(join(projectDir, '.ai-qa', 'runs'), { recursive: true });
  symlinkSync(outside, join(projectDir, '.ai-qa', 'runs', 'run-evil'));
  const index = createArtifactIndex(projectDir);
  assert.throws(() => index.list('run-evil'), /symbolic links are not accepted/);
});
