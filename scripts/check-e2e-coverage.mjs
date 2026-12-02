import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const matrix = JSON.parse(readFileSync(resolve(root, 'e2e/coverage-matrix.json'), 'utf8'));
const suite = readFileSync(resolve(root, 'e2e/qa-team.spec.mjs'), 'utf8');
const titles = new Set([...suite.matchAll(/\btest\(\s*(['\"])(.*?)\1\s*,/gs)].map((match) => match[2]));
const missing = [];

for (const journey of matrix.core ?? []) {
  for (const title of journey.tests ?? []) {
    if (!titles.has(title)) missing.push(journey.id + ': ' + title);
  }
}
for (const feature of matrix.nonCore ?? []) {
  for (const path of ['success', 'negative']) {
    if (!titles.has(feature[path])) missing.push(feature.feature + ' ' + path + ': ' + feature[path]);
  }
}

if (missing.length) {
  console.error('E2E coverage matrix is incomplete:');
  for (const item of missing) console.error('- ' + item);
  process.exitCode = 1;
} else {
  console.log('E2E coverage matrix: ' + matrix.core.length + '/8 core journeys and ' + matrix.nonCore.length + ' non-core success/negative pairs mapped.');
}
