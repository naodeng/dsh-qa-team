import assert from 'node:assert/strict';
import test from 'node:test';
import fs, { mkdirSync, mkdtempSync, readdirSync, statSync, readFileSync, writeFileSync } from 'node:fs';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CARD_REF_RE, cleanDir, cleanKey, createProjects, MAX_PROJECTS, normalizeProject, PROJECT_ID_RE, projectDefaultDir, suggestKey } from '../lib/projects.mjs';

const dirOf = () => mkdtempSync(join(tmpdir(), 'bots-projects-'));

test('a key is cleaned to capitals and digits, and suggested from a name', () => {
  assert.equal(cleanKey(' web-2 '), 'WEB2');
  assert.equal(cleanKey('2fast'), 'FAST', 'a key starts with a letter');
  assert.equal(cleanKey('abcdefgh'), 'ABCDEF');
  assert.equal(suggestKey('One-person company'), 'OPC');
  assert.equal(suggestKey('Website'), 'WEB');
  assert.equal(suggestKey('内容工作室'), 'NRGZS');
  assert.equal(suggestKey('One-person company', ['OPC']), 'OPC2');
  assert.equal(suggestKey('X'), 'XPR');
  assert.equal(suggestKey('!!'), 'PRJ');
  assert.match('OPC-12', CARD_REF_RE);
  assert.doesNotMatch('OPC-0', CARD_REF_RE);
  assert.doesNotMatch('opc-12', CARD_REF_RE);
});

test('a folder is a full path to a folder that exists; ~ is the home folder', () => {
  const home = dirOf();
  mkdirSync(join(home, 'code', 'app'), { recursive: true });
  writeFileSync(join(home, 'note.txt'), 'x');
  assert.equal(cleanDir('~/code/app/', home), join(home, 'code', 'app'));
  assert.equal(cleanDir('', home), '');
  assert.throws(() => cleanDir('code/app', home), /must be a full path/);
  assert.throws(() => cleanDir('~/nope', home), /there is no folder/);
  assert.throws(() => cleanDir('~/note.txt', home), /is a file, not a folder/);
  assert.throws(() => cleanDir('/', home), /cannot be the whole disk/);
});

test('projects are created with a suggested key, numbered cards, checked fields, and persist', () => {
  const dir = dirOf();
  const home = dirOf();
  let now = 1000;
  const projects = createProjects(dir, { now: () => now, home });
  const p = projects.create({ name: '  One-person   company ', brief: 'Ship weekly.', dir: home });
  assert.match(p.id, PROJECT_ID_RE);
  assert.deepEqual([p.key, p.name, p.brief, p.dir, p.last], ['OPC', 'One-person company', 'Ship weekly.', home, 0]);
  assert.throws(() => projects.create({ name: 'Other', key: 'opc' }), /the key OPC is taken/);
  assert.throws(() => projects.create({ name: 'Other', key: '1' }), /a project key is 2–6 capital letters/);
  assert.throws(() => projects.create({ name: '  ' }), /a project needs a name/);
  const newDir = join(home, 'created-on-save');
  const folderProject = projects.create({ name: 'Other', dir: newDir });
  assert.equal(folderProject.dir, newDir);
  assert.equal(fs.statSync(newDir).isDirectory(), true);
  projects.remove(folderProject.id);
  assert.equal(projects.get('opc').id, p.id, 'found by key in any case');
  assert.equal(projects.get(p.id).key, 'OPC');
  assert.equal(projects.take(p.id), 1);
  assert.equal(projects.take('OPC'), 2);
  now = 2000;
  const web = projects.update(p.id, { key: 'web', dir: '' });
  assert.deepEqual([web.key, web.dir, web.updatedAt, web.name], ['WEB', '', 2000, 'One-person company']);
  assert.equal(projects.update(p.id, { key: '' }).key, 'WEB');
  const second = projects.create({ name: 'Research desk' });
  assert.equal(second.key, 'RD');
  assert.deepEqual(projects.list().map((x) => x.key), ['RD', 'WEB']);
  // Read back by the next process; numbers go on where they were.
  const again = createProjects(dir, { home });
  assert.equal(again.get('WEB').last, 2);
  assert.equal(again.take('WEB'), 3);
  assert.equal(statSync(join(dir, 'projects.json')).mode & 0o777, 0o600);
  assert.equal(again.remove('RD').id, second.id);
  assert.equal(again.get('RD'), undefined);
});

test('a project\'s repository is owner/repo, or kept with its server on GitHub Enterprise', () => {
  const projects = createProjects(dirOf(), { home: dirOf() });
  assert.equal(projects.create({ name: 'Site', repo: 'https://github.com/acme/site.git' }).repo, 'acme/site');
  assert.equal(projects.create({ name: 'Empty repo', repo: null }).repo, '');
  const ghe = projects.create({ name: 'Portal', repo: 'https://GHE.corp.example/team/portal/issues' });
  assert.equal(ghe.repo, 'ghe.corp.example/team/portal');
  assert.equal(projects.update(ghe.id, { repo: 'ghe.corp.example/team/portal' }).repo, ghe.repo);
  assert.throws(() => projects.create({ name: 'Other', repo: 'git@ghe.corp.example:team/portal.git' }), /ghe\.corp\.example\/team\/portal belongs to project POR already/);
  assert.throws(() => projects.create({ name: 'Other', repo: 'not a repo' }), /GitHub Enterprise/);
  assert.equal(projects.update(ghe.id, { repo: '' }).repo, '');
});

test('a projects file that is not JSON is set aside, and the next write starts afresh', () => {
  const dir = dirOf();
  writeFileSync(join(dir, 'projects.json'), '{oops');
  const projects = createProjects(dir);
  assert.deepEqual(projects.list(), []);
  assert.ok(readdirSync(dir).some((f) => f.startsWith('projects.json.corrupt-')));
  projects.create({ name: 'Fresh' });
  assert.equal(createProjects(dir).list().length, 1);
});

test('project helpers and normalization cover empty, invalid, and defaulted fields', () => {
  const home = dirOf();
  assert.equal(cleanKey(null), '');
  assert.equal(suggestKey(null), 'PRJ');
  assert.equal(suggestKey('One-person company', ['OPC', ...Array.from({ length: 998 }, (_, i) => `OPC${i + 2}`)]), 'OPC');
  assert.equal(cleanDir(null, home), '');
  assert.equal(cleanDir('~', home), home);

  assert.equal(normalizeProject(null), null);
  assert.equal(normalizeProject({ id: 'bad', key: 'AA', name: 'Bad' }), null);
  assert.equal(normalizeProject({}), null);
  assert.equal(normalizeProject({ id: 'pjabcdefgh', key: 'AA', name: null }), null);
  const normalized = normalizeProject({ id: 'pjabcdefgh', key: 'a-a', name: 17, brief: 12, dir: 'relative', repo: 'not a repo', last: -1, createdAt: 0, updatedAt: 0 });
  assert.equal(normalized.key, 'AA');
  assert.equal(normalized.name, '17');
  assert.equal(normalized.brief, '');
  assert.equal(normalized.dir, '');
  assert.equal(normalized.repo, '');
  assert.equal(normalized.last, 0);
  assert.ok(normalized.createdAt > 0);
  assert.equal(normalized.updatedAt, normalized.createdAt);
});

test('project loading normalizes rows, skips duplicate ids and keys, and finds corrupt-name collisions', () => {
  const dir = dirOf();
  writeFileSync(join(dir, 'projects.json'), JSON.stringify({ projects: [
    { id: 'pjabcdefgh', key: 'AA', name: 'First', createdAt: 1, updatedAt: 1 },
    { id: 'pjabcdefgh', key: 'BB', name: 'Duplicate id', createdAt: 2, updatedAt: 2 },
    { id: 'pjijklmnop', key: 'AA', name: 'Duplicate key', createdAt: 3, updatedAt: 3 },
    { id: 'pjqrstuvwx', key: 'CC', name: 'Kept', createdAt: 4, updatedAt: 4 },
    { id: 'bad', key: 'DD', name: 'Invalid row' },
  ] }));
  const projects = createProjects(dir);
  assert.deepEqual(projects.list().map(({ id, key }) => [id, key]), [['pjabcdefgh', 'AA'], ['pjqrstuvwx', 'CC']]);

  const corruptDir = dirOf();
  writeFileSync(join(corruptDir, 'projects.json'), '{');
  writeFileSync(join(corruptDir, 'projects.json.corrupt-0'), 'older');
  writeFileSync(join(corruptDir, 'projects.json.corrupt-0-1'), 'also older');
  const recovered = createProjects(corruptDir, { now: () => 0 });
  assert.deepEqual(recovered.list(), []);
  assert.ok(readdirSync(corruptDir).includes('projects.json.corrupt-0-2'));
});

test('project recovery tolerates a failed quarantine and surfaces non-missing read errors', () => {
  const quarantineDir = dirOf();
  writeFileSync(join(quarantineDir, 'projects.json'), '{');
  assert.deepEqual(createProjects(quarantineDir, { now: () => { throw new Error('clock failed'); } }).list(), []);

  const directoryInsteadOfFile = dirOf();
  mkdirSync(join(directoryInsteadOfFile, 'projects.json'));
  assert.throws(() => createProjects(directoryInsteadOfFile).list(), /cannot read .*projects\.json \(EISDIR\)/);

  const readErrorDir = dirOf();
  const originalReadFileSync = fs.readFileSync;
  try {
    fs.readFileSync = () => { throw 'plain read failure'; };
    syncBuiltinESMExports();
    assert.throws(() => createProjects(readErrorDir).list(), /cannot read .*projects\.json \(plain read failure\)/);
  } finally {
    fs.readFileSync = originalReadFileSync;
    syncBuiltinESMExports();
  }
});

test('project writes survive disk failures, isolate listeners, and handle missing refs and the project cap', () => {
  const blockedDir = dirOf();
  const originalWriteFileSync = fs.writeFileSync;
  try {
    fs.writeFileSync = (file, ...args) => {
      if (String(file).endsWith('projects.json.tmp')) throw new Error('disk full');
      return originalWriteFileSync(file, ...args);
    };
    syncBuiltinESMExports();
    const projects = createProjects(blockedDir);
    const events = [];
    const unsubscribe = projects.onChange((project) => events.push(project?.key ?? null));
    projects.onChange(() => { throw new Error('listener failed'); });
    const made = projects.create({ name: 'Still in memory' });
    assert.equal(projects.get(made.id).id, made.id);
    assert.deepEqual(events, ['SIM']);
    unsubscribe();
    projects.create({ name: 'Second in memory' });
    assert.deepEqual(events, ['SIM']);
    assert.throws(() => projects.update('missing', { name: 'No project' }), /no such project/);
    assert.equal(projects.get(null), undefined);
    assert.equal(projects.get('   '), undefined);
    assert.equal(projects.take('missing'), 0);
    assert.equal(projects.remove('missing'), undefined);
  } finally {
    fs.writeFileSync = originalWriteFileSync;
    syncBuiltinESMExports();
  }

  const capped = createProjects(dirOf());
  for (let i = 0; i < MAX_PROJECTS; i += 1) capped.create({ name: `Project ${i}` });
  assert.equal(capped.list().length, MAX_PROJECTS);
  assert.throws(() => capped.create({ name: 'One too many' }), /at most 100 projects/);
});

test('project creation retries an id that already belongs to a stored row', () => {
  const dir = dirOf();
  writeFileSync(join(dir, 'projects.json'), JSON.stringify({ projects: [{ id: 'pj00000000', key: 'AA', name: 'Existing', createdAt: 1, updatedAt: 1 }] }));
  const originalRandomInt = crypto.randomInt;
  let calls = 0;
  try {
    crypto.randomInt = () => (calls++ < 8 ? 26 : 27);
    syncBuiltinESMExports();
    const created = createProjects(dir).create({ name: 'New project' });
    assert.equal(created.id, 'pj11111111');
    assert.equal(calls, 16);
  } finally {
    crypto.randomInt = originalRandomInt;
    syncBuiltinESMExports();
  }
});


test('new projects default to a safe folder and persist language, format, workflows and project-only role copies', () => {
  const dir = dirOf();
  const home = dirOf();
  const projects = createProjects(dir, { home });
  const defaultDir = projectDefaultDir(home, 'QAT');
  mkdirSync(defaultDir, { recursive: true });
  writeFileSync(join(defaultDir, 'existing.md'), 'keep existing project material');
  const originalHash = crypto.createHash('sha256').update(readFileSync(join(defaultDir, 'existing.md'))).digest('hex');
  const roleCopy = { id: 'requirement-analyst', name: { zh: '需求分析师', en: 'Requirement Analyst' }, skillIds: ['analysis/requirements'] };
  const project = projects.create({
    name: 'QA Toolkit',
    key: 'QAT',
    language: 'en',
    defaultOutputFormat: 'xlsx',
    workflowIds: ['qa-standard'],
    roleOverrides: { 'requirement-analyst': roleCopy },
  });
  assert.equal(project.dir, defaultDir);
  assert.deepEqual(project.workflowIds, ['qa-standard']);
  assert.deepEqual(project.roleOverrides['requirement-analyst'], roleCopy);
  assert.equal(project.language, 'en');
  assert.equal(project.defaultOutputFormat, 'xlsx');
  assert.equal(crypto.createHash('sha256').update(readFileSync(join(defaultDir, 'existing.md'))).digest('hex'), originalHash);

  const customDir = join(home, 'selected', 'project');
  const custom = projects.create({ name: 'Selected Workspace', key: 'SEL', dir: customDir, defaultOutputFormat: 'csv' });
  assert.equal(custom.dir, customDir);
  assert.equal(fs.statSync(customDir).isDirectory(), true);
  assert.deepEqual(custom.workflowIds, []);
  assert.deepEqual(custom.roleOverrides, {});
  assert.equal(custom.language, 'zh');
  assert.equal(custom.defaultOutputFormat, 'csv');

  const changed = projects.update(project.id, { roleOverrides: { 'requirement-analyst': { ...roleCopy, name: { zh: '高级需求分析师', en: 'Senior Requirement Analyst' } } } });
  assert.equal(changed.roleOverrides['requirement-analyst'].name.zh, '高级需求分析师');
  assert.equal(custom.roleOverrides['requirement-analyst'], undefined);
  const restored = createProjects(dir, { home }).get(project.id);
  assert.equal(restored.language, 'en');
  assert.equal(restored.defaultOutputFormat, 'xlsx');
  assert.equal(restored.roleOverrides['requirement-analyst'].name.en, 'Senior Requirement Analyst');
});

test('legacy projects default to Chinese Markdown and invalid QA metadata is normalized safely', () => {
  const legacy = normalizeProject({ id: 'pjabcdefgh', key: 'LEG', name: 'Legacy project' });
  assert.equal(legacy.language, 'zh');
  assert.equal(legacy.defaultOutputFormat, 'markdown');
  assert.deepEqual(legacy.workflowIds, []);
  assert.deepEqual(legacy.roleOverrides, {});
  const normalized = normalizeProject({ id: 'pjabcdefgh', key: 'LEG', name: 'Legacy project', language: 'fr', defaultOutputFormat: 'xls', workflowIds: 'bad', roleOverrides: [] });
  assert.equal(normalized.language, 'zh');
  assert.equal(normalized.defaultOutputFormat, 'markdown');
  assert.deepEqual(normalized.workflowIds, []);
  assert.deepEqual(normalized.roleOverrides, {});
});
