import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const checker = join(root, 'scripts', 'check-coverage-scope.mjs');

function runtimeFiles(directory = 'lib') {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return runtimeFiles(path);
    return entry.isFile() && entry.name.endsWith('.mjs') ? [path] : [];
  });
}

function runChecker(...args) {
  return spawnSync(process.execPath, [checker, ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

test('coverage scope lists every runtime source and excludes tests and docs', () => {
  const result = runChecker('--list');
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const actual = JSON.parse(result.stdout);
  const expected = ['client.js', 'index.js', ...runtimeFiles()].sort();
  assert.deepEqual(actual, expected);
  assert.ok(actual.includes('client.js'));
  assert.ok(actual.includes('index.js'));
  assert.ok(actual.every((path) => !path.startsWith('test/') && !path.startsWith('docs/')));
});

test('coverage scope check fails when a runtime file is absent from the report', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-qa-coverage-'));
  try {
    const summary = Object.fromEntries(
      ['total', ...runtimeFiles(), 'index.js'].map((path) => [path, {}]),
    );
    delete summary['client.js'];
    const report = join(directory, 'coverage-summary.json');
    writeFileSync(report, JSON.stringify(summary));

    const result = runChecker('--check', report);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Missing runtime source: client\.js/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
