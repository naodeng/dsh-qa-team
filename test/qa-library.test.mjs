import assert from 'node:assert/strict';
import fs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkWorkflowReadiness } from '../lib/qa-readiness.mjs';
import { createQALibrary, qaRolePresetsFromTemplate } from '../lib/qa-library.mjs';
import { getQAWorkflowPreset } from '../lib/qa-workflow-presets.mjs';

const role = (id = 'custom-analyst', skillIds = ['testing-types/test-strategy']) => ({
  id,
  name: { en: 'Custom Analyst', zh: '自定义分析师' },
  description: { en: 'Analyzes requirements.', zh: '分析需求。' },
  skillIds,
  version: '1.0.0',
});

function workflow(id = 'custom-flow', stages = []) {
  return {
    id,
    version: '1.0.0',
    name: { en: 'Custom Flow', zh: '自制流程' },
    description: { en: 'A custom flow.', zh: '自制流程。' },
    stages,
  };
}

const stage = (id, order, { dependsOn = [], roleIds = ['qa-lead'], manualReviewRequired = false } = {}) => ({
  id, order, dependsOn, roleIds, manualReviewRequired, required: true, inputs: [], outputs: [], evidenceKinds: [], failurePolicy: 'block',
});

test('QA role presets map localized Skills, legacy Skills, empty templates, and no template', () => {
  assert.deepEqual(qaRolePresetsFromTemplate(null), []);
  const mapped = qaRolePresetsFromTemplate({ bots: [
    { handle: 'localized', name: { en: 'Localized', zh: '本地化' }, bio: { en: 'Bio', zh: '简介' }, importSkillsByLanguage: { zh: [{ path: 'skills/zh/group/first' }] } },
    { handle: 'legacy', name: { en: 'Legacy', zh: '旧版' }, bio: { en: 'Bio', zh: '简介' }, importSkills: [{ path: 'skills/en/group/second' }] },
    { handle: 'empty', name: { en: 'Empty', zh: '空' }, bio: { en: 'Bio', zh: '简介' } },
  ] });
  assert.deepEqual(mapped.map(({ id, skillIds }) => [id, skillIds]), [
    ['localized', ['group/first']],
    ['legacy', ['group/second']],
    ['empty', []],
  ]);
  assert.equal(Object.isFrozen(mapped), true);
});

test('user roles persist atomically and reject Skills outside the synchronized catalog', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-library-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const validSkills = new Set(['testing-types/test-strategy']);
  const library = createQALibrary(root, { skillExists: (id) => validSkills.has(id) });
  const saved = library.saveRole(role());
  const file = join(root, 'qa-library.json');
  const before = readFileSync(file, 'utf8');
  assert.throws(() => library.saveRole(role('custom-analyst', ['testing-types/missing'])), /not in the synchronized QA catalog/);
  assert.throws(() => library.saveRole(role('qa-lead')), /reserved for a built-in preset/);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(createQALibrary(root).getRole('custom-analyst').version, saved.version);
});

test('the default QA catalog accepts user skills when no catalog callback is supplied', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-library-default-skills-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const library = createQALibrary(root);
  const { version: _version, ...withoutVersion } = role('user-skill-role', ['my-team/release-checks']);
  const saved = library.saveRole(withoutVersion);
  assert.deepEqual(saved.skillIds, ['my-team/release-checks']);
  assert.equal(saved.version, '1.0.0');
  assert.throws(() => createQALibrary(null), /needs a cache directory/);
});

test('workflow copies retain source, support ordered review settings, and reject missing roles and cycles', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-workflow-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const library = createQALibrary(root);
  const copied = library.clonePreset('sprint');
  assert.deepEqual(library.listWorkflows().map((item) => item.id), ['sprint-custom']);
  assert.equal(copied.source.kind, 'preset-copy');
  assert.equal(copied.source.ref, getQAWorkflowPreset('sprint').source.ref);
  assert.deepEqual(copied.stages.map((item) => item.order), [1, 2, 3, 4, 5]);
  const reordered = library.saveWorkflow(workflow('ordered-flow', [
    stage('later', 2, { roleIds: ['qa-reviewer'], manualReviewRequired: true }),
    stage('first', 1, { roleIds: ['qa-lead'] }),
  ]));
  assert.deepEqual(reordered.stages.map((item) => item.id), ['first', 'later']);
  assert.deepEqual(library.listWorkflows().map((item) => item.id), ['sprint-custom', 'ordered-flow']);
  assert.equal(reordered.stages[1].manualReviewRequired, true);
  const { version: _workflowVersion, ...workflowWithoutVersion } = workflow('default-version-flow', [stage('one', 1)]);
  assert.equal(library.saveWorkflow(workflowWithoutVersion).version, '1.0.0');
  assert.throws(() => library.saveWorkflow(workflow('missing-role-flow', [stage('a', 1, { roleIds: ['absent-role'] })])), /missing role/);
  assert.throws(() => library.saveWorkflow(workflow('cycle-flow', [
    stage('a', 1, { dependsOn: ['b'] }),
    stage('b', 2, { dependsOn: ['a'] }),
  ])), /dependency cycle/);
  assert.equal(library.deleteWorkflow('ordered-flow'), true);
  assert.equal(library.deleteWorkflow('ordered-flow'), false);
});

test('team drafts persist bilingual role mappings and reject a missing workflow', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-team-draft-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const library = createQALibrary(root);
  const draft = library.saveTeam({
    id: 'sprint-squad',
    name: { en: 'Sprint QA Squad', zh: '迭代测试小队' },
    description: { en: 'A team for sprint testing.', zh: '用于迭代测试的团队。' },
    roleIds: ['qa-requirement', 'qa-lead', 'qa-reviewer'],
    workflowId: 'sprint',
  });
  assert.deepEqual(library.listTeams().map((item) => item.id), ['sprint-squad']);
  assert.deepEqual(draft.roleIds, ['qa-requirement', 'qa-lead', 'qa-reviewer']);
  assert.equal(createQALibrary(root).getTeam('sprint-squad').name.zh, '迭代测试小队');
  assert.throws(() => library.saveTeam({ ...draft, workflowId: 'missing-flow' }), /workflow does not exist/);
  assert.throws(() => library.saveTeam({ ...draft, roleIds: [] }), /roles cannot be empty/);
});

test('corrupt library data is set aside before a new library can be saved', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-library-corrupt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'qa-library.json');
  writeFileSync(file, '{not json', 'utf8');
  const library = createQALibrary(root);
  assert.deepEqual(library.listRoles(), []);
  assert.equal(existsSync(file), false);
  assert.ok(readdirSync(root).some((name) => name.startsWith('qa-library.json.corrupt-')));
});

test('readiness prefers project role overrides and reports missing XLSX capability without mutation', () => {
  const sourceRef = '8ba5194e1c9ea3449c067503aaf73871852a81ba';
  const userRole = role('custom-analyst', ['testing-types/test-strategy']);
  const projectRole = role('custom-analyst', ['testing-types/test-case-writing']);
  projectRole.name = { en: 'Project Analyst', zh: '项目分析师' };
  projectRole.botId = 'project-bot';
  const workflowDef = workflow('readiness-flow', [stage('analysis', 1, { roleIds: ['custom-analyst'] })]);
  const catalog = ['test-strategy', 'test-case-writing'].map((name) => ({
    skillId: `testing-types/${name}`,
    language: 'zh',
    path: `skills/zh/testing-types/${name}`,
    version: '1.0.0',
    contentSha256: 'a'.repeat(64),
  }));
  const bots = [
    { id: 'user-bot', handle: 'custom-analyst', skills: [{ origin: `https://github.com/naodeng/awesome-qa-skills/tree/${sourceRef}/skills/zh/testing-types/test-strategy` }] },
    { id: 'project-bot', handle: 'project-analyst', skills: [{ origin: `https://github.com/naodeng/awesome-qa-skills/tree/${sourceRef}/skills/zh/testing-types/test-case-writing` }] },
  ];
  const inputs = { workflow: workflowDef, userRoles: [userRole], projectRoleOverrides: { 'custom-analyst': projectRole }, bots, catalog, lang: 'zh', outputFormat: 'xlsx' };
  const before = JSON.stringify(inputs);
  const result = checkWorkflowReadiness(inputs);
  assert.equal(result.ready, false);
  assert.equal(result.resolvedRoles['custom-analyst'].name, '项目分析师');
  assert.equal(result.resolvedRoles['custom-analyst'].bot.id, 'project-bot');
  assert.equal(result.missing.some((item) => item.kind === 'format-capability'), true);
  assert.equal(JSON.stringify(inputs), before);
});

test('roles, workflows, and teams update in place while preserving creation timestamps', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-library-update-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let time = 10;
  const library = createQALibrary(root, { now: () => time++ });
  const roleOne = library.saveRole({ ...role(), description: {}, botId: '   ' });
  const roleTwo = library.saveRole({ ...role(), description: { en: '', zh: '' }, botId: ' bot-1 ' });
  assert.equal(roleOne.createdAt, roleTwo.createdAt);
  assert.ok(roleTwo.updatedAt > roleOne.updatedAt);
  assert.equal(roleTwo.botId, 'bot-1');
  assert.equal(library.getRole('custom-analyst').id, 'custom-analyst');
  assert.equal(library.getRole('missing'), null);
  assert.deepEqual(library.listRolePresets().map((item) => item.source), Array(library.listRolePresets().length).fill('preset'));

  const flow = library.saveWorkflow(workflow('saved-flow', [stage('one', 1)]));
  const changedFlow = library.saveWorkflow({ ...workflow('saved-flow', [stage('one', 1, { manualReviewRequired: true })]), source: { kind: 'preset-copy', presetId: 'unknown' } });
  assert.equal(flow.createdAt, changedFlow.createdAt);
  assert.ok(changedFlow.updatedAt > flow.updatedAt);
  assert.equal(changedFlow.source.kind, 'user');
  assert.equal(library.getWorkflow('missing'), null);
  assert.equal(library.getWorkflow(null), null);

  const team = library.saveTeam({ id: 'team-one', name: { en: 'Team', zh: '团队' }, description: {}, roleIds: ['qa-lead'], workflowId: 'sprint', hostTeamId: 'qa-full' });
  const changedTeam = library.saveTeam({ ...team, hostTeamId: 'not valid!' });
  assert.equal(team.createdAt, changedTeam.createdAt);
  assert.ok(changedTeam.updatedAt > team.updatedAt);
  assert.equal(changedTeam.hostTeamId, null);
  assert.equal(library.getTeam('team-one').workflowId, 'sprint');
  assert.equal(library.getTeam('missing'), null);
  assert.equal(library.getTeam(null), null);
  assert.equal(library.getRole(null), null);
  assert.equal(library.deleteWorkflow(null), false);
});

test('library validators reject malformed role, workflow, and team definitions', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-library-validate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const library = createQALibrary(root, { skillExists: () => false });
  assert.throws(() => library.saveRole(null), /role needs a lowercase ID/);
  assert.throws(() => library.saveRole('not an object'), /role needs a lowercase ID/);
  assert.throws(() => library.saveRole({}), /role needs a lowercase ID/);
  assert.throws(() => library.saveWorkflow(null), /workflow needs a lowercase ID/);
  assert.throws(() => library.saveWorkflow('not an object'), /workflow needs a lowercase ID/);
  assert.throws(() => library.saveWorkflow({}), /workflow needs a lowercase ID/);
  assert.throws(() => library.saveTeam(null), /team needs a lowercase ID/);
  assert.throws(() => library.saveTeam('not an object'), /team needs a lowercase ID/);
  assert.throws(() => library.saveTeam({}), /team needs a lowercase ID/);
  assert.throws(() => library.saveRole({ ...role(), id: 'Bad ID' }), /lowercase ID/);
  assert.throws(() => library.saveRole({ ...role(), name: { en: 'Only English' } }), /both English and Chinese/);
  assert.throws(() => library.saveRole({ ...role(), skillIds: undefined }), /must be a list/);
  assert.throws(() => library.saveRole({ ...role(), skillIds: [3] }), /items must be text/);
  assert.throws(() => library.saveRole({ ...role(), skillIds: ['same', 'same'] }), /duplicates/);
  assert.throws(() => library.saveRole({ ...role(), skillIds: ['x'.repeat(161)] }), /may not exceed/);
  assert.throws(() => library.saveRole({ ...role(), skillIds: Array.from({ length: 101 }, (_, i) => `skill-${i}`) }), /at most 100/);
  assert.throws(() => library.saveRole({ ...role(), version: '1.0' }), /semantic version/);
  assert.throws(() => library.saveRole({ ...role(), skillIds: ['testing-types/not-in-catalog'] }), /not in the synchronized/);
  assert.throws(() => library.saveRole({ ...role('qa-lead') }), /reserved for a built-in preset/);

  assert.throws(() => library.saveWorkflow(workflow('sprint', [stage('one', 1)])), /reserved for a built-in preset/);
  assert.throws(() => library.saveWorkflow(workflow('Bad ID', [stage('one', 1)])), /lowercase ID/);
  assert.throws(() => library.saveWorkflow({ ...workflow(), version: 'beta', stages: [stage('one', 1)] }), /semantic version/);
  assert.throws(() => library.saveWorkflow(workflow('empty-flow', [])), /between 1 and 40/);
  assert.throws(() => library.saveWorkflow(workflow('too-many', Array.from({ length: 41 }, (_, i) => stage(`stage-${i}`, i + 1)))), /between 1 and 40/);
  assert.throws(() => library.saveWorkflow(workflow('bad-stage', [null])), /each workflow stage/);
  assert.throws(() => library.saveWorkflow(workflow('bad-stage-type', ['stage'])), /each workflow stage/);
  assert.throws(() => library.saveWorkflow(workflow('bad-stage-id', [{ ...stage('one', 1), id: 'Bad' }])), /each workflow stage/);
  assert.throws(() => library.saveWorkflow(workflow('missing-stage-id', [{ ...stage('one', 1), id: undefined }])), /each workflow stage/);
  assert.throws(() => library.saveWorkflow(workflow('bad-order', [stage('one', 0)])), /order from 1 to 40/);
  assert.throws(() => library.saveWorkflow(workflow('too-high-order', [stage('one', 41)])), /order from 1 to 40/);
  assert.throws(() => library.saveWorkflow(workflow('bad-review', [{ ...stage('one', 1), manualReviewRequired: 'yes' }])), /explicitly set manualReviewRequired/);
  assert.throws(() => library.saveWorkflow(workflow('bad-roles', [stage('one', 1, { roleIds: ['unknown-role'] })])), /missing role/);
  assert.throws(() => library.saveWorkflow(workflow('empty-roles', [stage('one', 1, { roleIds: [] })])), /cannot be empty/);
  assert.throws(() => library.saveWorkflow(workflow('duplicate-stage', [stage('one', 1), stage('one', 2)])), /duplicate stage IDs/);
  assert.throws(() => library.saveWorkflow(workflow('duplicate-order', [stage('one', 1), stage('two', 1)])), /duplicate stage order/);
  assert.throws(() => library.saveWorkflow(workflow('missing-dependency', [stage('one', 1, { dependsOn: ['absent'] })])), /depends on missing stage/);
  assert.throws(() => library.saveWorkflow(workflow('late-dependency', [stage('one', 1, { dependsOn: ['two'] }), stage('two', 2)])), /must appear before/);
  const normalized = library.saveWorkflow(workflow('normalized', [{ ...stage('one', 1), inputs: 'ignored', outputs: null, evidenceKinds: {}, failurePolicy: null }]));
  assert.deepEqual(normalized.stages[0].inputs, []);
  assert.equal(normalized.stages[0].failurePolicy, 'block');
  const clean = library.saveWorkflow(workflow('trimmed', [{ ...stage('one', 1), inputs: [' ', '  requirement  '] }]));
  assert.deepEqual(clean.stages[0].inputs, ['requirement']);

  assert.throws(() => library.saveTeam({ id: 'Bad', name: { en: 'Team', zh: '团队' }, roleIds: ['qa-lead'], workflowId: 'sprint' }), /lowercase ID/);
  assert.throws(() => library.saveTeam({ id: 'valid', name: { en: 'Team', zh: '团队' }, roleIds: [], workflowId: 'sprint' }), /cannot be empty/);
  assert.throws(() => library.saveTeam({ id: 'valid', name: { en: 'Team', zh: '团队' }, roleIds: ['absent'], workflowId: 'sprint' }), /missing role/);
  assert.throws(() => library.saveTeam({ id: 'valid', name: { en: 'Team', zh: '团队' }, roleIds: ['qa-lead'] }), /workflow does not exist/);
  assert.throws(() => library.saveTeam({ id: 'valid', name: { en: 'Team', zh: '团队' }, roleIds: ['qa-lead'], workflowId: 'absent' }), /workflow does not exist/);
  assert.throws(() => library.saveWorkflow(workflow('too-many-roles', [stage('one', 1, { roleIds: Array.from({ length: 21 }, (_, i) => `role-${i}`) })])), /at most 20/);
  assert.throws(() => library.saveWorkflow(workflow('long-role', [stage('one', 1, { roleIds: ['r'.repeat(65)] })])), /may not exceed 64/);
});

test('workflow graph validation handles shared dependencies and preset ID collisions', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-library-graph-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const library = createQALibrary(root);
  const graph = library.saveWorkflow(workflow('shared-graph', [
    { ...stage('base', 1), roleIds: ['qa-lead'], required: false },
    stage('left', 2, { dependsOn: ['base'] }),
    stage('right', 3, { dependsOn: ['base'] }),
  ]));
  assert.deepEqual(graph.stages.map((item) => item.required), [false, true, true]);
  const first = library.clonePreset('release');
  const second = library.clonePreset('release');
  assert.equal(second.id, 'release-custom-2');
  assert.equal(second.maturity, 'CUSTOM_FROM_PRESET');
  assert.throws(() => library.clonePreset('missing'), /no such QA workflow preset/);
  assert.equal(getQAWorkflowPreset(null), null);
  library.saveTeam({ id: 'uses-release', name: { en: 'Team', zh: '团队' }, roleIds: ['qa-lead'], workflowId: first.id });
  assert.throws(() => library.deleteWorkflow(first.id), /used by a saved team/);
  assert.equal(library.deleteWorkflow('not-saved'), false);
});

test('invalid library versions and duplicate persisted identities are set aside', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-library-persisted-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'qa-library.json');
  writeFileSync(file, JSON.stringify({ version: 99, roles: [], workflows: [] }));
  const invalidVersion = createQALibrary(root, { now: () => 42 });
  assert.deepEqual(invalidVersion.listRoles(), []);
  assert.equal(existsSync(`${file}.corrupt-42`), true);

  const validRole = { ...role(), createdAt: 11, updatedAt: 12 };
  writeFileSync(file, JSON.stringify({ version: 1, roles: [validRole, validRole], workflows: [], teams: [] }));
  const duplicate = createQALibrary(root, { now: () => 42 });
  assert.throws(() => duplicate.listRoles(), /duplicate role ID/);
  assert.equal(existsSync(`${file}.corrupt-42-1`), true);

  writeFileSync(file, JSON.stringify({ version: 1, roles: [], workflows: [{ ...workflow('one-flow', [stage('one', 1)]), createdAt: 1, updatedAt: 2 }, { ...workflow('one-flow', [stage('one', 1)]), createdAt: 1, updatedAt: 2 }], teams: [] }));
  assert.throws(() => createQALibrary(root).listTeams(), /duplicate workflow ID/);
  writeFileSync(file, JSON.stringify({ version: 1, roles: [], workflows: [], teams: {} }));
  assert.throws(() => createQALibrary(root).listTeams(), /not loaded because its file is invalid/);

  const team = { id: 'duplicate-team', name: { en: 'Team', zh: '团队' }, description: {}, roleIds: ['qa-lead'], workflowId: 'sprint' };
  writeFileSync(file, JSON.stringify({ version: 1, roles: [], workflows: [], teams: [team, team] }));
  assert.throws(() => createQALibrary(root).listTeams(), /duplicate team ID/);
});

test('persisted QA records replace zero timestamps with the current time', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-library-zero-times-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'qa-library.json');
  const savedRole = { ...role('persisted-role'), createdAt: 0, updatedAt: 0 };
  const savedWorkflow = { ...workflow('persisted-flow', [stage('stage', 1)]), createdAt: 0, updatedAt: 0 };
  const savedTeam = { id: 'persisted-team', name: { en: 'Team', zh: '团队' }, description: {}, roleIds: ['qa-lead'], workflowId: 'sprint', createdAt: 0, updatedAt: 0 };
  writeFileSync(file, JSON.stringify({ version: 1, roles: [savedRole], workflows: [savedWorkflow], teams: [savedTeam] }));
  const library = createQALibrary(root, { now: () => 42 });
  assert.equal(library.listRoles()[0].createdAt, 42);
  assert.equal(library.listRoles()[0].updatedAt, 42);
  assert.equal(library.listWorkflows()[0].createdAt, 42);
  assert.equal(library.listWorkflows()[0].updatedAt, 42);
  assert.equal(library.listTeams()[0].createdAt, 42);
  assert.equal(library.listTeams()[0].updatedAt, 42);
});

test('library cleanup preserves the prior file when an atomic save fails', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-library-save-failure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const library = createQALibrary(root);
  assert.deepEqual(library.listRoles(), []);
  const file = join(root, 'qa-library.json');
  mkdirSync(file);
  assert.throws(() => library.saveRole(role()), /EISDIR|directory/i);
  assert.deepEqual(readdirSync(root), ['qa-library.json']);
});

test('a temporary cleanup failure preserves the original atomic-save error', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-library-cleanup-failure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const library = createQALibrary(root);
  assert.deepEqual(library.listRoles(), []);
  mkdirSync(join(root, 'qa-library.json'));
  const originalRemove = fs.rmSync;
  fs.rmSync = (path, options) => {
    if (String(path).includes('.tmp-')) throw new Error('temporary cleanup failed');
    return originalRemove(path, options);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => library.saveRole(role()), /EISDIR|EEXIST/);
  } finally {
    fs.rmSync = originalRemove;
    syncBuiltinESMExports();
  }
});

test('corrupt QA library remains in place when its recovery timestamp fails', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-library-recovery-failure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'qa-library.json');
  writeFileSync(file, '{broken', 'utf8');
  const library = createQALibrary(root, { now: () => { throw new Error('clock unavailable'); } });
  assert.deepEqual(library.listRoles(), []);
  assert.equal(readFileSync(file, 'utf8'), '{broken');
});

test('readiness reports required gaps and optional warnings while accepting explicit host support', () => {
  const requiredFlow = { stages: [{ required: true, roleIds: ['absent-role', 'qa-lead'] }] };
  const missing = checkWorkflowReadiness({ workflow: requiredFlow });
  assert.equal(missing.ready, false);
  assert.ok(missing.missing.some((item) => item.kind === 'role' && item.roleId === 'absent-role'));
  assert.ok(missing.missing.some((item) => item.kind === 'bot' && item.roleId === 'qa-lead'));
  assert.ok(missing.missing.some((item) => item.kind === 'skill' && item.roleId === 'qa-lead'));

  const optionalFlow = { stages: [{ required: false, roleIds: ['absent-role', 'custom-role'] }] };
  const optional = checkWorkflowReadiness({ workflow: optionalFlow, userRoles: { 'custom-role': { id: 'different-role', skillIds: ['one'] } } });
  assert.equal(optional.missing.length, 0);
  assert.ok(optional.warnings.some((item) => item.kind === 'role' && !item.required));
  assert.ok(optional.warnings.some((item) => item.kind === 'role' && item.reason.includes('does not match')));

  const roleDef = { id: 'custom-role', name: { en: '', zh: '自定义' }, skillIds: ['testing-types/example'] };
  const sourceRef = '8ba5194e1c9ea3449c067503aaf73871852a81ba';
  const catalog = { items: [{ skillId: 'testing-types/example', language: 'zh', path: 'skills/zh/testing-types/example', version: '1.0.0', contentSha256: 'b'.repeat(64) }] };
  const ready = checkWorkflowReadiness({
    workflow: { stages: [{ roleIds: ['custom-role'] }], outputFormat: '.XLSX' },
    projectRoleOverrides: { 'custom-role': { role: { ...roleDef, botId: 'bot-1' } } },
    bots: [{ id: 'bot-1', skills: [{ source: `https://github.com/naodeng/awesome-qa-skills/tree/${sourceRef}/skills/zh/testing-types/example` }] }],
    catalog,
    lang: 'en',
    hostCapabilities: { nativeXlsx: { create: true }, nativeXlsxValidate: true },
  });
  assert.equal(ready.ready, true);
  assert.equal(ready.resolvedRoles['custom-role'].name, '自定义');
  assert.equal(ready.resolvedRoles['custom-role'].source, 'project');
  assert.equal(ready.resolvedRoles['custom-role'].skills[0].currentRef, true);

  const unsupported = checkWorkflowReadiness({
    workflow: { stages: [{ roleIds: ['custom-role'] }] },
    userRoles: [roleDef],
    bots: [{ handle: 'custom-role', skills: [{ origin: 'https://github.com/naodeng/awesome-qa-skills/tree/old/skills/zh/testing-types/example' }] }],
    catalog: catalog.items,
    outputFormat: 'xlsx',
    hostCapabilities: { formats: { xlsx: { create: true, validate: false } } },
  });
  assert.equal(unsupported.ready, false);
  assert.ok(unsupported.warnings.some((item) => item.kind === 'skill-version'));
  assert.ok(unsupported.missing.some((item) => item.kind === 'format-capability'));
});

test('readiness handles absent workflows, missing Skill variants, role formats, and workflow maturity', () => {
  assert.equal(checkWorkflowReadiness().missing[0].kind, 'workflow');
  assert.deepEqual(checkWorkflowReadiness({ workflow: { stages: [] }, userRoles: null, projectRoleOverrides: null, bots: null }).resolvedRoles, {});
  const catalog = [{ skillId: 'skill/one', language: 'zh', path: 'skills/zh/skill/one', version: '1.0.0', contentSha256: 'c'.repeat(64) }];
  const roleDef = { id: 'custom-role', name: { en: 'Role', zh: '' }, skillIds: ['skill/one', 'skill/missing'] };
  const result = checkWorkflowReadiness({
    workflow: { maturity: 'EXPERIMENTAL', stages: [{ roleIds: ['custom-role'] }] },
    userRoles: [null, roleDef],
    bots: [{ roleId: 'custom-role', skills: [{ origin: 'some-unrelated-origin' }] }],
    catalog,
    lang: 'en',
    outputFormat: '',
  });
  assert.ok(result.warnings.some((item) => item.kind === 'language' && item.requested === 'en'));
  assert.ok(result.warnings.some((item) => item.kind === 'workflow-maturity'));
  assert.ok(result.missing.some((item) => item.kind === 'skill' && item.skillId === 'skill/missing'));
  assert.ok(result.missing.some((item) => item.kind === 'skill' && item.language === 'zh'));

  const byObject = checkWorkflowReadiness({
    workflow: { stages: [{ roleIds: ['custom-role'] }], outputFormat: 'csv' },
    userRoles: { 'custom-role': { ...roleDef, skillIds: [] } },
    bots: [{ handle: 'custom-role' }],
    catalog: { items: [] },
    hostCapabilities: { nativeXlsxCreate: true, nativeXlsxValidate: true },
  });
  assert.ok(byObject.missing.some((item) => item.kind === 'skill' && item.reason.includes('no mapped')));

  const formatFlags = checkWorkflowReadiness({
    workflow: { stages: [] },
    hostCapabilities: { nativeXlsxCreate: true, nativeXlsxValidate: true },
    outputFormat: 'xlsx',
  });
  assert.equal(formatFlags.ready, true);
  assert.equal(checkWorkflowReadiness({ workflow: { stages: [] }, outputFormat: 'xlsx' }).missing[0].kind, 'format-capability');
});
