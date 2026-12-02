/** Persistent QA run snapshots, stored beside their artifact manifest. */

import { lstatSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createArtifactIndex } from './qa-artifacts.mjs';
import { transitionRun } from './qa-run-state.mjs';

const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const checkedId = (value) => {
  const id = String(value ?? '');
  if (!RUN_ID_RE.test(id)) throw new Error('invalid run id');
  return id;
};

/** Persist runs under .ai-qa/runs/<run-id>/manifest.json without owning artifact files. */
export function createWorkflowRuns(projectDir, { now = Date.now } = {}) {
  const root = resolve(String(projectDir ?? ''));
  const artifacts = createArtifactIndex(root, { now });

  const get = (id) => {
    const runId = checkedId(id);
    return artifacts.getManifest(runId).run ?? null;
  };
  const create = (run) => {
    const runId = checkedId(run?.runId);
    if (!run || typeof run !== 'object' || !Array.isArray(run.stageRuns)) throw new Error('a workflow run snapshot is required');
    const manifest = artifacts.getManifest(runId);
    if (manifest.run) throw new Error(`run already exists: ${runId}`);
    if (manifest.artifacts.length) throw new Error('cannot start a run after artifacts were recorded');
    return artifacts.saveRunSnapshot(runId, run);
  };
  const update = (id, run) => {
    const runId = checkedId(id);
    const current = get(runId);
    if (!current) throw new Error(`no such run: ${runId}`);
    if (!run || run.runId !== runId) throw new Error('run identity cannot change');
    return artifacts.saveRunSnapshot(runId, run);
  };
  const list = () => {
    const runsRoot = join(root, '.ai-qa', 'runs');
    let entries;
    try {
      const info = lstatSync(runsRoot);
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('QA runs path must be a directory');
      entries = readdirSync(runsRoot, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    return entries
      .filter((entry) => entry.isDirectory() && RUN_ID_RE.test(entry.name))
      .map((entry) => get(entry.name))
      .filter(Boolean)
      .sort((a, b) => Number(a.createdAt) - Number(b.createdAt));
  };
  const recover = () => {
    const recovered = [];
    for (const run of list()) {
      if (run.status !== 'RUNNING') {
        recovered.push(run);
        continue;
      }
      const active = run.stageRuns.find((stage) => ['RUNNING', 'REWORK'].includes(stage.status));
      if (!active) {
        recovered.push(run);
        continue;
      }
      const blocked = transitionRun(run, 'block', {
        stageId: active.id,
        now,
        reason: 'host restart interrupted an active stage; verify ticket state before resuming',
      });
      update(run.runId, blocked);
      recovered.push(blocked);
    }
    return recovered;
  };

  return Object.freeze({ create, get, update, list, recover });
}
