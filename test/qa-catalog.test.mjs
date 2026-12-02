import assert from 'node:assert/strict';
import fs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createQACatalog, QA_SKILLS_SOURCE } from '../lib/qa-catalog.mjs';
import { listGithubSkills } from '../lib/skills.mjs';

const skillIds = (count, prefix = 'testing-types/skill') => Array.from({ length: count }, (_, index) => `${prefix}-${String(index).padStart(3, '0')}`);

function fakeSource({ zhIds = skillIds(176), enIds = zhIds, truncated = false, failTree = false, delay = false } = {}) {
  const tree = ['zh', 'en'].flatMap((lang) => (lang === 'zh' ? zhIds : enIds).flatMap((id) => [
    { type: 'blob', path: `skills/${lang}/${id}/SKILL.md`, size: 80 },
    { type: 'blob', path: `skills/${lang}/${id}/assets/template.md`, size: 20 },
  ]));
  let active = 0;
  let peak = 0;
  const fetchImpl = async (url) => {
    const value = String(url);
    if (value.includes('/git/trees/')) {
      if (failTree) return { ok: true, json: async () => ({ truncated: true, tree: [] }) };
      return { ok: true, json: async () => ({ truncated, tree }) };
    }
    active += 1;
    peak = Math.max(peak, active);
    if (delay) await new Promise((resolve) => setTimeout(resolve, 1));
    active -= 1;
    const path = decodeURIComponent(value.slice(value.indexOf('/skills/') + 1).replace(/\/SKILL\.md.*$/, ''));
    const name = path.split('/').at(-1);
    return {
      ok: true,
      text: async () => `---\nname: ${name}\ndescription: Description for ${name}.\nversion: 1.2.3\n---\nBODY_NOT_STORED`,
    };
  };
  return { fetchImpl, get peak() { return peak; } };
}

test('GitHub skill listing keeps its default 60 item limit', async () => {
  const source = fakeSource({ zhIds: skillIds(70), enIds: [] });
  const result = await listGithubSkills({ owner: 'example', repo: 'skills', ref: 'main' }, { fetchImpl: source.fetchImpl });
  assert.equal(result.skills.length, 60);
});

test('GitHub listing counts all files when the selected repository root is itself a Skill', async () => {
  const fetchImpl = async (url) => String(url).includes('/git/trees/')
    ? { ok: true, json: async () => ({ tree: [{ type: 'blob', path: 'SKILL.md' }, { type: 'blob', path: 'assets/template.md' }] }) }
    : { ok: true, text: async () => '---\nname: root-skill\ndescription: A root skill.\n---\nBody' };
  const result = await listGithubSkills({ owner: 'example', repo: 'skills', ref: 'main' }, { fetchImpl });
  assert.equal(result.skills[0].files, 2);
});

test('QA catalog syncs all pinned bilingual Skill metadata without caching bodies', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-catalog-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = fakeSource({ delay: true });
  const cacheFile = join(root, 'qa-skills-catalog.json');
  const catalog = createQACatalog({ cacheFile, fetchImpl: source.fetchImpl, now: () => 1234 });
  assert.equal(catalog.version().status, 'not-synced');
  const result = await catalog.sync();
  assert.equal(result.count, 352);
  assert.equal(source.peak, 8);
  assert.equal(catalog.list({ lang: 'zh', limit: 200 }).total, 176);
  assert.equal(catalog.list({ lang: 'en', limit: 200 }).total, 176);
  const chinese = catalog.list({ query: 'testing-types/skill-000', lang: 'zh' }).items[0];
  assert.equal(chinese.skillId, 'testing-types/skill-000');
  assert.equal(chinese.name, 'skill-000');
  assert.equal(chinese.version, '1.2.3');
  assert.match(chinese.contentSha256, /^[a-f0-9]{64}$/);
  assert.equal(chinese.license, QA_SKILLS_SOURCE.license);
  assert.deepEqual(chinese.availableLanguages, ['zh', 'en']);
  assert.equal(existsSync(cacheFile), true);
  assert.equal(readFileSync(cacheFile, 'utf8').includes('BODY_NOT_STORED'), false);
  assert.equal(createQACatalog({ cacheFile }).list({ lang: 'zh', limit: 200 }).total, 176, 'cache can be read offline');
});

test('QA catalog marks a missing language variant instead of inventing one', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-catalog-locale-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const zhIds = skillIds(176);
  const enIds = [...zhIds.slice(1), 'testing-types/en-only'];
  const catalog = createQACatalog({ cacheFile: join(root, 'catalog.json'), fetchImpl: fakeSource({ zhIds, enIds }).fetchImpl });
  await catalog.sync();
  assert.deepEqual(catalog.list({ query: zhIds[0], lang: 'zh' }).items[0].missingLanguages, ['en']);
  assert.deepEqual(catalog.list({ query: 'testing-types/en-only', lang: 'en' }).items[0].missingLanguages, ['zh']);
});

test('invalid or truncated source trees retain the last valid catalog cache', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-catalog-atomic-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let source = fakeSource();
  const cacheFile = join(root, 'catalog.json');
  const catalog = createQACatalog({ cacheFile, fetchImpl: (url, options) => source.fetchImpl(url, options) });
  await catalog.sync();
  const before = readFileSync(cacheFile, 'utf8');
  source = fakeSource({ truncated: true });
  await assert.rejects(catalog.sync(), /incomplete tree/);
  assert.equal(readFileSync(cacheFile, 'utf8'), before);
  assert.equal(catalog.version().count, 352);
});

test('QA catalog rejects invalid options, tolerates a corrupt cache, and pages/filter results offline', async (t) => {
  assert.throws(() => createQACatalog(), /needs a cache file/);
  const root = mkdtempSync(join(tmpdir(), 'qa-catalog-invalid-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cacheFile = join(root, 'catalog.json');
  const catalog = createQACatalog({ cacheFile });
  assert.throws(() => catalog.list({ lang: 'fr' }), /language must be all, zh or en/);
  assert.equal(catalog.hasSkill('testing-types/unknown'), false);
  assert.deepEqual(catalog.all(), []);

  writeFileSync(cacheFile, '{broken', 'utf8');
  const corrupt = createQACatalog({ cacheFile });
  assert.equal(corrupt.version().status, 'not-synced');
  assert.deepEqual(corrupt.list().items, []);

  const source = fakeSource();
  const synced = createQACatalog({ cacheFile, fetchImpl: source.fetchImpl });
  await synced.sync();
  assert.equal(synced.hasSkill('testing-types/skill-000'), true);
  assert.equal(synced.hasSkill('testing-types/not-there'), false);
  assert.equal(synced.hasSkill(null), false);
  assert.equal(synced.list({ cursor: 'bad', limit: 'bad' }).items.length, 60);
  assert.equal(synced.list({ cursor: '1', limit: 1 }).nextCursor, '2');
  assert.equal(synced.list({ cursor: '9999', limit: 1 }).nextCursor, null);
  assert.equal(synced.list({ lang: 'zh', limit: 999 }).items.length, 176);
  assert.equal(synced.list({ lang: 'zh', limit: -5 }).items.length, 1);
  const all = synced.all();
  all[0].availableLanguages.push('fr');
  assert.equal(synced.all()[0].availableLanguages.includes('fr'), false);
});

test('QA catalog sync is pinned, shares concurrent work, and clears its in-flight job after failure', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-catalog-sync-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let trees = 0;
  const base = fakeSource({ delay: true });
  const fetchImpl = async (url, options) => {
    if (String(url).includes('/git/trees/')) trees += 1;
    return base.fetchImpl(url, options);
  };
  const catalog = createQACatalog({ cacheFile: join(root, 'catalog.json'), fetchImpl });
  await assert.rejects(catalog.sync({ sourceRef: 'main' }), /source is pinned/);
  const [first, second] = await Promise.all([catalog.sync(), catalog.sync()]);
  assert.equal(first.count, 352);
  assert.equal(second.count, 352);
  assert.equal(trees, 1);

  const bad = createQACatalog({ cacheFile: join(root, 'bad.json'), fetchImpl: async (url) => {
    if (String(url).includes('/git/trees/')) return { ok: true, json: async () => ({ tree: [{ type: 'blob', path: 'skills/fr/example/SKILL.md' }] }) };
    return { ok: true, text: async () => ['---', 'name: example', 'description: test', '---', 'body'].join(String.fromCharCode(10)) };
  } });
  await assert.rejects(bad.sync(), /unexpected QA Skill path/);
  await assert.rejects(bad.sync(), /unexpected QA Skill path/);
});

test('QA catalog refuses an incomplete bilingual inventory without writing a cache', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-catalog-incomplete-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cacheFile = join(root, 'catalog.json');
  const source = fakeSource({ enIds: skillIds(175) });
  const catalog = createQACatalog({ cacheFile, fetchImpl: source.fetchImpl });
  await assert.rejects(catalog.sync(), /incomplete QA Skill catalog: zh=176, en=175/);
  assert.equal(existsSync(cacheFile), false);

  const uneven = createQACatalog({ cacheFile: join(root, 'uneven.json'), fetchImpl: fakeSource({ zhIds: skillIds(175), enIds: skillIds(177) }).fetchImpl });
  await assert.rejects(uneven.sync(), /incomplete QA Skill catalog: zh=175, en=177/);
});

test('QA catalog rejects malformed caches and duplicates without trusting their metadata', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-catalog-cache-validation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seedFile = join(root, 'valid.json');
  await createQACatalog({ cacheFile: seedFile, fetchImpl: fakeSource().fetchImpl, now: () => 42 }).sync();
  const valid = JSON.parse(readFileSync(seedFile, 'utf8'));
  const copy = () => JSON.parse(JSON.stringify(valid));
  const invalid = [
    ['null value', null],
    ['version', { ...copy(), version: 2 }],
    ['missing source reference', { ...copy(), source: null }],
    ['source reference', { ...copy(), source: { ...valid.source, ref: 'other' } }],
    ['entries shape', { ...copy(), entries: {} }],
    ['source owner', { ...copy(), source: { ...valid.source, owner: 'other' } }],
    ['source repository', { ...copy(), source: { ...valid.source, repo: 'other' } }],
    ['source license', { ...copy(), source: { ...valid.source, license: 'other' } }],
    ['entry count', { ...copy(), entries: valid.entries.slice(1) }],
  ];
  const badEntry = (label, edit) => {
    const value = copy();
    edit(value.entries[0], value.entries);
    invalid.push([label, value]);
  };
  badEntry('null entry', (_entry, entries) => { entries[0] = null; });
  badEntry('Skill ID type', (entry) => { entry.skillId = 1; });
  badEntry('language', (entry) => { entry.language = 'fr'; });
  badEntry('path type', (entry) => { entry.path = 1; });
  badEntry('Skill ID path mismatch', (entry) => { entry.path = 'skills/zh/unrelated'; });
  badEntry('path language mismatch', (entry) => { entry.path = entry.path.replace(`skills/${entry.language}/`, `skills/${entry.language === 'zh' ? 'en' : 'zh'}/`); });
  badEntry('content hash', (entry) => { entry.contentSha256 = 'not-a-sha'; });
  badEntry('name type', (entry) => { entry.name = 1; });
  badEntry('description type', (entry) => { entry.description = null; });
  badEntry('available language list', (entry) => { entry.availableLanguages = null; });
  badEntry('missing language list', (entry) => { entry.missingLanguages = null; });
  const duplicate = copy();
  duplicate.entries[1] = { ...duplicate.entries[0] };
  invalid.push(['duplicate language entry', duplicate]);
  const uneven = copy();
  const zh = uneven.entries.find((entry) => entry.language === 'zh');
  zh.skillId = 'testing-types/extra-entry';
  zh.language = 'en';
  zh.path = 'skills/en/testing-types/extra-entry';
  invalid.push(['language inventory counts', uneven]);

  for (const [index, [label, value]] of invalid.entries()) {
    const cacheFile = join(root, `invalid-${index}.json`);
    writeFileSync(cacheFile, JSON.stringify(value), 'utf8');
    const catalog = createQACatalog({ cacheFile });
    assert.equal(catalog.version().status, 'not-synced', label);
    assert.deepEqual(catalog.all(), [], label);
  }
});

test('QA catalog retains the destination when its atomic rename cannot replace a directory', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-catalog-rename-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cacheFile = join(root, 'catalog.json');
  mkdirSync(cacheFile);
  const catalog = createQACatalog({ cacheFile, fetchImpl: fakeSource().fetchImpl });
  await assert.rejects(catalog.sync());
  assert.equal(readdirSync(cacheFile).length, 0);
  assert.equal(readdirSync(root).some((name) => name.startsWith('catalog.json.tmp-')), false);
  assert.equal(catalog.version().status, 'not-synced');
});

test('a temporary cleanup failure preserves the original catalog sync error', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qa-catalog-cleanup-failure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cacheFile = join(root, 'catalog.json');
  const catalog = createQACatalog({ cacheFile, fetchImpl: fakeSource().fetchImpl });
  assert.equal(catalog.version().status, 'not-synced');
  mkdirSync(cacheFile);
  const originalRemove = fs.rmSync;
  fs.rmSync = (path, options) => {
    if (String(path).includes('.tmp-')) throw new Error('temporary cleanup failed');
    return originalRemove(path, options);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(catalog.sync(), /EISDIR|EEXIST/);
  } finally {
    fs.rmSync = originalRemove;
    syncBuiltinESMExports();
  }
});
