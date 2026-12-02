import assert from 'node:assert/strict';
import test from 'node:test';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { importGithubSkill, importUrlSkill, inMagpieLibrary, isLocalOrigin, linkLocalSkill, listGithubSkills, listLocalSkills, listMagpieSkills, magpieLibraryDir, mergeImported, parseGithub, parseSkillMd, readLinkedSkill, resolveLocalPath } from '../lib/skills.mjs';

const dirOf = (prefix = 'dsh-skills-') => mkdtempSync(join(tmpdir(), prefix));
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const text = (body, status = 200) => ({ ok: status < 400, status, text: async () => body, arrayBuffer: async () => Buffer.from(body) });

test('Skill front matter and GitHub locations accept common shapes and safe fallbacks', () => {
  assert.deepEqual(parseSkillMd(null), { name: '', description: '', version: '', body: '' });
  assert.deepEqual(parseSkillMd('---\r\nname: "Quoted skill"\r\ndescription: |\r\n  first line\r\n  second line\r\nmetadata:\r\n  version: \'2.1\'\r\n---\r\nBody'), { name: 'Quoted skill', description: 'first line\nsecond line', version: '2.1', body: 'Body' });
  assert.deepEqual(parseSkillMd('---\nname: folded\ndescription: >-\n  first\n\n  second\n---\nBody'), { name: 'folded', description: 'first  second', version: '', body: 'Body' });
  assert.equal(parseSkillMd('no front matter').body, 'no front matter');

  assert.deepEqual(parseGithub(null), null);
  assert.deepEqual(parseGithub('owner/repo'), { owner: 'owner', repo: 'repo', ref: '', path: '' });
  assert.deepEqual(parseGithub('owner/repo/path/SKILL.md'), { owner: 'owner', repo: 'repo', ref: '', path: 'path' });
  assert.deepEqual(parseGithub('https://github.com/o/r/blob/v2/skills/pdf/SKILL.md'), { owner: 'o', repo: 'r', ref: 'v2', path: 'skills/pdf' });
  assert.deepEqual(parseGithub('https://github.com/o/r/'), { owner: 'o', repo: 'r', ref: '', path: '' });
  assert.equal(parseGithub('owner/repo.git').repo, 'repo');
  assert.equal(parseGithub('https://example.com/o/r'), null);
  assert.equal(parseGithub('owner/repo with spaces'), null);
});

test('GitHub Skill listing resolves branches, counts folder files, and reports bad downloads', async () => {
  const tree = { truncated: true, tree: [
    { type: 'blob', path: 'skills/SKILL.md', size: 10 },
    { type: 'blob', path: 'skills/a/SKILL.md', size: 10 },
    { type: 'blob', path: 'skills/a/ref.md', size: 3 },
    { type: 'blob', path: 'outside/SKILL.md', size: 10 },
    null,
  ] };
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/repos/o/r')) return json({ default_branch: 'main' });
    if (url.includes('/git/trees/')) return json(tree);
    if (url.endsWith('/skills/SKILL.md')) return text('---\nname: Base\ndescription: Base skill.\n---\n# Base');
    if (url.endsWith('/skills/a/SKILL.md')) return text('not metadata');
    return text('', 404);
  };
  const listing = await listGithubSkills({ owner: 'o', repo: 'r', path: 'skills' }, { fetchImpl, limit: -1, concurrency: 0, signal: 'caller-signal' });
  assert.equal(listing.ref, 'main');
  assert.equal(listing.truncated, true);
  assert.deepEqual(listing.skills.map((skill) => [skill.name, skill.files, skill.description]), [['a', 2, ''], ['Base', 3, 'Base skill.']]);
  assert.equal(listing.skills[1].contentSha256.length, 64);
  assert.equal(calls[0].init.signal, 'caller-signal');
  assert.ok(calls[0].url.includes('/repos/o/r'));

  const strictListing = await listGithubSkills({ owner: 'o', repo: 'r', ref: 'main', path: 'skills' }, { strict: true, fetchImpl: async (url) => url.includes('/git/trees/') ? json({ tree: [{ type: 'blob', path: 'skills/SKILL.md' }] }) : text('---\nname: Root\ndescription: Root skill.\n---\n# Root') });
  assert.equal(strictListing.skills[0].name, 'Root');
  await assert.rejects(listGithubSkills({ owner: 'o', repo: 'r', path: 'skills' }, { strict: true, fetchImpl: async () => json({ default_branch: '' }) }), /did not return a branch/);
  await assert.rejects(listGithubSkills({ owner: 'o', repo: 'r', ref: 'main' }, { strict: true, fetchImpl: async () => json({ truncated: true, tree: [] }) }), /incomplete tree/);
  await assert.rejects(listGithubSkills({ owner: 'o', repo: 'r', ref: 'main' }, { strict: true, fetchImpl: async () => json({ tree: [null] }) }), /invalid tree entry/);
  await assert.rejects(listGithubSkills({ owner: 'o', repo: 'r', ref: 'main' }, { strict: true, fetchImpl: async () => json({ tree: [{ path: 'a/SKILL.md', type: 'blob' }, { path: 'a/SKILL.md', type: 'blob' }] }) }), /duplicate path/);
  await assert.rejects(listGithubSkills({ owner: 'o', repo: 'r', ref: 'main' }, { strict: true, fetchImpl: async () => json({ tree: [{ path: 'a/SKILL.md', type: 'blob' }, { path: 'a/skill.md', type: 'blob' }] }) }), /duplicate Skill folders/);
  await assert.rejects(listGithubSkills({ owner: 'o', repo: 'r', ref: 'main' }, { strict: true, fetchImpl: async (url) => url.includes('/git/trees/') ? json({ tree: [{ path: 'a/SKILL.md', type: 'blob' }] }) : text('---\nname: missing description\n---\n') }), /metadata is incomplete/);
  await assert.rejects(listGithubSkills({ owner: 'o', repo: 'r', ref: 'main' }, { strict: true, fetchImpl: async (url) => url.includes('/git/trees/') ? json({ tree: [{ path: 'a/SKILL.md', type: 'blob' }] }) : text('---\ndescription: no name\n---\n') }), /metadata is incomplete/);
  await assert.rejects(listGithubSkills({ owner: 'o', repo: 'r', ref: 'main' }, { strict: true, fetchImpl: async (url) => url.includes('/git/trees/') ? json({ tree: [{ path: 'SKILL.md', type: 'blob' }] }) : text('---\nname: Root\n---\n') }), /metadata is incomplete: r/);
  await assert.rejects(listGithubSkills({ owner: 'o', repo: 'r', ref: 'main' }, { strict: true, concurrency: 1, fetchImpl: async (url) => url.includes('/git/trees/') ? json({ tree: [{ path: 'a/SKILL.md', type: 'blob' }] }) : text('', 503) }), /could not download/);
  await assert.rejects(listGithubSkills({ owner: 'o', repo: 'r', ref: 'main' }, { fetchImpl: async () => json({}, 502) }), /GitHub answered 502/);
  assert.deepEqual((await listGithubSkills({ owner: 'o', repo: 'r', ref: 'main' }, { fetchImpl: async () => json({ tree: 'invalid' }) })).skills, []);
  const failed = await listGithubSkills({ owner: 'o', repo: 'r', ref: 'main' }, { fetchImpl: async (url) => url.includes('/git/trees/') ? json({ tree: [{ path: 'a/SKILL.md', type: 'blob' }] }) : text('', 404) });
  assert.equal(failed.skills[0].name, 'a');
  const rootSkill = await listGithubSkills({ owner: 'o', repo: 'r', ref: 'main' }, { fetchImpl: async (url) => url.includes('/git/trees/') ? json({ tree: [{ path: 'SKILL.md', type: 'blob' }] }) : text('', 404) });
  assert.equal(rootSkill.skills[0].name, 'r');
  const inferredName = await listGithubSkills({ owner: 'o', repo: 'r', ref: 'main' }, { fetchImpl: async (url) => url.includes('/git/trees/') ? json({ tree: [{ path: 'skills/custom/SKILL.md', type: 'blob' }] }) : text('---\ndescription: No explicit name.\n---\n# Skill') });
  assert.equal(inferredName.skills[0].name, 'custom');
  const rootNoName = await listGithubSkills({ owner: 'o', repo: 'r', ref: 'main' }, { fetchImpl: async (url) => url.includes('/git/trees/') ? json({ tree: [{ path: 'SKILL.md', type: 'blob' }] }) : text('---\ndescription: Root skill.\n---\n# Skill') });
  assert.equal(rootNoName.skills[0].name, 'r');
  await assert.rejects(listGithubSkills({ owner: 'o', repo: 'r', ref: 'main' }, { strict: true, fetchImpl: async (url) => url.includes('/git/trees/') ? json({ tree: [{ path: 'a/SKILL.md', type: 'blob' }] }) : text('plain text without metadata') }), /metadata is incomplete/);
  await listGithubSkills({ owner: 'o', repo: 'r', ref: 'main' }, { fetchImpl: async () => json({ tree: [{ path: '/', type: 'blob' }] }) });
});

test('GitHub imports copy a skill folder and reject missing, oversized, or unsafe payloads', async () => {
  const root = dirOf();
  const tree = { tree: [
    { type: 'blob', path: 'skills/a/SKILL.md', size: 30 },
    { type: 'blob', path: 'skills/a/scripts/run.py', size: 10 },
    { type: 'blob', path: 'skills/a/.git/config', size: 2 },
    { type: 'blob', path: 'skills/a/scripts/.cache/config', size: 2 },
    { type: 'blob', path: 'skills/a/..', size: 2 },
    { type: 'tree', path: 'skills/a/sub' },
  ] };
  const fetchImpl = async (url) => {
    if (url.endsWith('/repos/o/r')) return json({ default_branch: 'v1' });
    if (url.includes('/git/trees/')) return json(tree);
    if (url.endsWith('/skills/a/SKILL.md')) return text('---\ndescription: A skill.\n---\n# Body');
    if (url.endsWith('/skills/a/scripts/run.py')) return text('print(1)');
    return text('should not be fetched');
  };
  const imported = await importGithubSkill({ owner: 'o', repo: 'r', path: 'skills/a' }, root, 'skill-a', { fetchImpl });
  assert.deepEqual([imported.name, imported.description, imported.content, imported.origin], ['a', 'A skill.', '# Body', 'https://github.com/o/r/tree/v1/skills/a']);
  assert.equal(readFileSync(join(imported.dir, 'scripts', 'run.py'), 'utf8'), 'print(1)');
  assert.equal(existsSync(join(imported.dir, '.git', 'config')), true);
  assert.equal(existsSync(join(imported.dir, 'scripts', '.cache', 'config')), false);
  assert.equal(existsSync(join(root, 'escape.txt')), false);

  await assert.rejects(importGithubSkill({ owner: 'o', repo: 'r', ref: 'main', path: 'missing' }, root, 'missing', { fetchImpl: async () => json({ tree: [] }) }), /no SKILL.md/);
  await assert.rejects(importGithubSkill({ owner: 'o', repo: 'r', ref: 'main', path: 'skills/a' }, root, 'many', { fetchImpl: async () => json({ tree: [{ path: 'skills/a/SKILL.md', type: 'blob' }, ...Array.from({ length: 300 }, (_, i) => ({ path: `skills/a/${i}.txt`, type: 'blob' }))] }) }), /at most 300/);
  await assert.rejects(importGithubSkill({ owner: 'o', repo: 'r', ref: 'main', path: 'skills/a' }, root, 'large', { fetchImpl: async () => json({ tree: [{ path: 'skills/a/SKILL.md', type: 'blob', size: 20 * 1024 * 1024 + 1 }] }) }), /larger than 20 MB/);
  await assert.rejects(importGithubSkill({ owner: 'o', repo: 'r', ref: 'main', path: 'skills/a' }, root, 'fetch-failure', { fetchImpl: async (url) => url.includes('/git/trees/') ? json({ tree: [{ path: 'skills/a/SKILL.md', type: 'blob' }] }) : text('', 503) }), /could not download/);
  const rootImport = await importGithubSkill({ owner: 'o', repo: 'r', ref: 'main', path: '' }, root, 'root-skill', { fetchImpl: async (url) => url.includes('/git/trees/') ? json({ tree: [{ path: 'SKILL.md', type: 'blob' }, { path: 'readme.txt', type: 'blob' }, { path: 'directory', type: 'tree' }] }) : text('---\ndescription: Root.\n---\n# Root') });
  assert.equal(rootImport.name, 'r');
  await assert.rejects(importGithubSkill({ owner: 'o', repo: 'r', ref: 'main', path: '' }, root, 'missing-tree', { fetchImpl: async () => json({}) }), /no SKILL.md/);
});

test('URL Skills report server and size errors and derive a fallback name', async () => {
  const signal = new AbortController().signal;
  const imported = await importUrlSkill('x', { signal, fetchImpl: async (_url, options) => (assert.equal(options.signal, signal), text('# Plain Markdown')) });
  assert.deepEqual(imported, { name: 'skill', description: '', content: '# Plain Markdown', origin: 'x' });
  await assert.rejects(importUrlSkill('https://example.com/skill.md', { fetchImpl: async () => text('', 404) }), /could not download .*\(404\)/);
  await assert.rejects(importUrlSkill('https://example.com/large.md', { fetchImpl: async () => text('x'.repeat(400_001)) }), /larger than 400 KB/);
});

test('local folders resolve, scan, link live, and tolerate missing or unreadable files', () => {
  const home = dirOf('skills-home-');
  const root = join(home, 'library');
  const skill = join(root, 'voice');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: voice\ndescription: Voice work.\n---\n# Voice v1');
  mkdirSync(join(skill, 'scripts'));
  mkdirSync(join(skill, 'scripts', 'fixtures'));
  writeFileSync(join(skill, 'scripts', 'fixtures', 'run.py'), 'print("voice")');
  symlinkSync(join(root, 'missing-target'), join(skill, 'broken-link'));
  symlinkSync(skill, join(skill, 'loop'));
  writeFileSync(join(root, 'README.md'), 'not a skill folder');
  assert.equal(resolveLocalPath(` "file://${join(skill, 'SKILL.md')}" `, home), skill);
  assert.equal(resolveLocalPath(null, home), '');
  assert.throws(() => listLocalSkills(''), /give a folder/);
  assert.throws(() => listLocalSkills(join(root, 'missing')), /no such folder/);
  assert.throws(() => listLocalSkills(join(root, 'README.md')), /not a folder/);
  assert.throws(() => linkLocalSkill(''), /no such folder/);
  const listed = listLocalSkills(root);
  assert.deepEqual(listed.skills.map((item) => item.name), ['voice']);
  assert.equal(readLinkedSkill(skill).content, '# Voice v1');
  assert.equal(linkLocalSkill(join(skill, 'SKILL.md'), { home }).linked, true);
  assert.equal(readLinkedSkill(join(root, 'missing')), null);
  assert.throws(() => linkLocalSkill(root), /no SKILL.md/);
  assert.throws(() => linkLocalSkill(join(root, 'missing')), /no such folder/);

  const nestedRoot = join(home, 'nested');
  mkdirSync(join(nestedRoot, 'group', 'skill'), { recursive: true });
  writeFileSync(join(nestedRoot, 'group', 'skill', 'SKILL.md'), '---\nname: nested\n---\n# Nested');
  assert.equal(listLocalSkills(nestedRoot).skills[0].path, join(nestedRoot, 'group', 'skill'));

  const oversized = join(root, 'large');
  mkdirSync(oversized, { recursive: true });
  writeFileSync(join(oversized, 'SKILL.md'), '---\nname: large\n---\n# Large');
  for (let i = 0; i <= 300; i += 1) writeFileSync(join(oversized, `ref-${i}.txt`), 'x');
  assert.ok(listLocalSkills(oversized).skills[0].files <= 301);

  const many = join(root, 'many');
  for (let i = 0; i <= 200; i += 1) {
    const dir = join(many, `skill-${String(i).padStart(3, '0')}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: skill-${i}\n---\n# Skill`);
  }
  const limited = listLocalSkills(many);
  assert.equal(limited.skills.length, 200);
  assert.equal(limited.truncated, true);

  const depth = join(root, 'deep', 'a', 'b', 'c', 'd', 'e');
  mkdirSync(depth, { recursive: true });
  writeFileSync(join(depth, 'SKILL.md'), '---\nname: deep\n---\n# Deep');
  assert.equal(listLocalSkills(join(root, 'deep')).skills.length, 0);

  const realRead = fs.readFileSync;
  try {
    fs.readFileSync = (path, ...args) => String(path) === join(skill, 'SKILL.md') ? (() => { throw new Error('unreadable'); })() : realRead(path, ...args);
    syncBuiltinESMExports();
    assert.equal(listLocalSkills(skill).skills[0].name, 'voice');
    assert.equal(readLinkedSkill(skill), null);
  } finally {
    fs.readFileSync = realRead;
    syncBuiltinESMExports();
  }

  const originalRealpath = fs.realpathSync;
  const realpathFailure = join(root, 'unresolved');
  mkdirSync(realpathFailure);
  try {
    fs.realpathSync = (path, ...args) => String(path) === realpathFailure ? (() => { throw new Error('gone'); })() : originalRealpath(path, ...args);
    syncBuiltinESMExports();
    assert.deepEqual(listLocalSkills(realpathFailure).skills, []);
  } finally {
    fs.realpathSync = originalRealpath;
    syncBuiltinESMExports();
  }
  let realpathCalls = 0;
  try {
    fs.realpathSync = (path, ...args) => String(path) === skill && ++realpathCalls === 2 ? (() => { throw new Error('gone while counting'); })() : originalRealpath(path, ...args);
    syncBuiltinESMExports();
    assert.equal(listLocalSkills(skill).skills[0].files, 0);
  } finally {
    fs.realpathSync = originalRealpath;
    syncBuiltinESMExports();
  }
  const brokenLink = join(root, 'broken');
  symlinkSync(join(root, 'missing-target'), brokenLink);
  assert.throws(() => listLocalSkills(brokenLink), /no such folder/);
});

test('Magpie skill listings read both install locations, handle malformed indexes, and attach agents', () => {
  const home = dirOf('magpie-skills-home-');
  const config = join(home, '.config', 'magpie');
  const root = join(config, 'library', 'skills');
  const skill = join(root, 'internal-name');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: visible-name\n---\n# Skill');
  writeFileSync(join(config, 'library.json'), JSON.stringify({ skills: [{ name: 20, agents: ['bad'] }, { name: 'visible-name', agents: ['claude', 10, 'codex'] }] }));
  assert.equal(magpieLibraryDir({ home, env: {} }), root);
  const listed = listMagpieSkills({ home, env: {} });
  assert.deepEqual(listed.skills[0].agents, ['claude', 'codex']);
  assert.equal(inMagpieLibrary(join(root, 'internal-name'), { home, env: {} }), true);
  assert.equal(inMagpieLibrary(root, { home, env: {} }), false);
  assert.equal(inMagpieLibrary(null, { home, env: {} }), false);
  assert.equal(inMagpieLibrary(join(home, 'other'), { home, env: {} }), false);
  assert.equal(magpieLibraryDir({ home: dirOf(), env: {} }), '');
  assert.equal(magpieLibraryDir({ home: dirOf(), env: { XDG_CONFIG_HOME: config } }), '');
  assert.throws(() => listMagpieSkills({ home: dirOf(), env: {} }), /no Magpie skill library/);

  writeFileSync(join(config, 'library.json'), '{broken');
  assert.deepEqual(listMagpieSkills({ home, env: {} }).skills[0].agents, []);
  writeFileSync(join(config, 'library.json'), JSON.stringify({ skills: 'not-an-array' }));
  assert.deepEqual(listMagpieSkills({ home, env: {} }).skills[0].agents, []);
  writeFileSync(join(config, 'library.json'), JSON.stringify({ skills: [{ name: 'visible-name', agents: 'not-an-array' }] }));
  assert.deepEqual(listMagpieSkills({ home, env: {} }).skills[0].agents, []);
});

test('import merging keeps identity, drops replaced folders, and reports duplicates and limits', () => {
  const old = { id: 'old', name: 'Voice', source: 'import', origin: 'https://github.com/o/r/tree/main/voice', dir: '/old/voice', enabled: false };
  const current = [old, { id: 'local', name: 'Local', source: 'own', content: 'Mine' }];
  const merged = mergeImported(current, [
    { id: 'new', name: 'voice', source: 'import', origin: old.origin, dir: '/new/voice', enabled: true },
    { id: 'other', name: 'Voice', source: 'import', origin: 'https://github.com/o/r/tree/other/voice', dir: '/other/voice' },
    { id: 'again', name: 'voice', source: 'import', origin: old.origin, dir: '/again/voice' },
    { id: 'fresh', name: 'Fresh', source: 'import', origin: '/local/fresh', dir: '/local/fresh', enabled: false },
  ], { limit: 5, maxOn: 1 });
  assert.deepEqual([merged.updated, merged.added, merged.off], [['voice'], ['Fresh'], []]);
  assert.deepEqual(merged.skipped, [{ name: 'Voice', reason: 'exists' }, { name: 'voice', reason: 'exists' }]);
  assert.deepEqual(merged.dropped, [old, { id: 'other', name: 'Voice', source: 'import', origin: 'https://github.com/o/r/tree/other/voice', dir: '/other/voice' }, { id: 'again', name: 'voice', source: 'import', origin: old.origin, dir: '/again/voice' }]);
  assert.deepEqual([merged.skills[0].id, merged.skills[0].enabled, merged.skills[0].dir], ['old', false, '/new/voice']);
  assert.equal(isLocalOrigin('/Users/me/skill'), true);
  assert.equal(isLocalOrigin('HTTPS://example.com/skill'), false);
  assert.equal(isLocalOrigin(null), false);
  const full = mergeImported([{ id: 'one', name: 'one', enabled: true }], [{ name: 'two', enabled: true }], { limit: 1, maxOn: 0 });
  assert.deepEqual([full.skipped, full.dropped], [[{ name: 'two', reason: 'full' }], [{ name: 'two', enabled: true }]]);
  const off = mergeImported([], [{ name: 'disabled', enabled: false }], { maxOn: 0 });
  assert.deepEqual([off.added, off.off, off.skills[0].enabled], [['disabled'], [], false]);
});
