/**
 * Read-only catalog metadata for the pinned awesome-qa-skills source. Skill bodies are fetched
 * only long enough to parse their front matter and calculate a hash; the cache keeps metadata only.
 *
 * @module dsh-qa-team/lib/qa-catalog
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { listGithubSkills } from './skills.mjs';

export const QA_SKILLS_SOURCE = Object.freeze({
  owner: 'naodeng',
  repo: 'awesome-qa-skills',
  ref: '8ba5194e1c9ea3449c067503aaf73871852a81ba',
  license: 'PolyForm Noncommercial 1.0.0',
});

const LANGUAGES = ['zh', 'en'];
const EXPECTED_PER_LANGUAGE = 176;
const CACHE_VERSION = 1;

function skillIdOf(path) {
  const parts = String(path).split('/');
  if (parts.length < 4 || parts[0] !== 'skills' || !LANGUAGES.includes(parts[1])) return null;
  return parts.slice(2).join('/');
}

function normalizeCache(value) {
  if (!value || value.version !== CACHE_VERSION || value.source?.ref !== QA_SKILLS_SOURCE.ref || !Array.isArray(value.entries)) return null;
  if (value.source.owner !== QA_SKILLS_SOURCE.owner || value.source.repo !== QA_SKILLS_SOURCE.repo || value.source.license !== QA_SKILLS_SOURCE.license || value.entries.length !== EXPECTED_PER_LANGUAGE * 2) return null;
  const seen = new Set();
  const counts = { zh: 0, en: 0 };
  for (const entry of value.entries) {
    if (!entry || typeof entry.skillId !== 'string' || !LANGUAGES.includes(entry.language) || typeof entry.path !== 'string' || skillIdOf(entry.path) !== entry.skillId || entry.path.split('/')[1] !== entry.language || !/^[a-f0-9]{64}$/.test(entry.contentSha256) || typeof entry.name !== 'string' || typeof entry.description !== 'string' || !Array.isArray(entry.availableLanguages) || !Array.isArray(entry.missingLanguages)) return null;
    const key = `${entry.skillId}:${entry.language}`;
    if (seen.has(key)) return null;
    seen.add(key);
    counts[entry.language] += 1;
  }
  if (LANGUAGES.some((lang) => counts[lang] !== EXPECTED_PER_LANGUAGE)) return null;
  return value;
}

/** A persistent, explicitly synchronized catalog; listing never makes a network request. */
export function createQACatalog({ cacheFile, fetchImpl = fetch, now = Date.now } = {}) {
  if (typeof cacheFile !== 'string' || !cacheFile) throw new Error('qa catalog needs a cache file');
  let loaded = false;
  let cache = null;
  let syncInFlight = null;

  const read = () => {
    if (loaded) return cache;
    loaded = true;
    if (!existsSync(cacheFile)) return null;
    try {
      cache = normalizeCache(JSON.parse(readFileSync(cacheFile, 'utf8')));
    } catch {
      cache = null;
    }
    return cache;
  };

  const summary = () => {
    const current = read();
    return {
      source: { ...QA_SKILLS_SOURCE },
      status: current ? 'synced' : 'not-synced',
      lastSyncedAt: current?.syncedAt ?? null,
      count: current?.entries.length ?? 0,
      cacheFile,
    };
  };

  const list = ({ query = '', lang = 'all', cursor = '', limit = 60 } = {}) => {
    if (!['all', ...LANGUAGES].includes(lang)) throw new Error('language must be all, zh or en');
    const current = read();
    const needle = String(query).trim().toLocaleLowerCase();
    const offset = /^\d+$/.test(String(cursor)) ? Number(cursor) : 0;
    const pageSize = Number.isInteger(Number(limit)) ? Math.max(1, Math.min(200, Number(limit))) : 60;
    const filtered = (current?.entries ?? []).filter((entry) => {
      if (lang !== 'all' && entry.language !== lang) return false;
      if (!needle) return true;
      return [entry.skillId, entry.name, entry.description, entry.path].some((field) => String(field).toLocaleLowerCase().includes(needle));
    });
    const items = filtered.slice(offset, offset + pageSize);
    return {
      items,
      total: filtered.length,
      nextCursor: offset + items.length < filtered.length ? String(offset + items.length) : null,
      ...summary(),
    };
  };

  const sync = async ({ sourceRef = QA_SKILLS_SOURCE.ref, signal } = {}) => {
    if (sourceRef !== QA_SKILLS_SOURCE.ref) throw new Error('the QA Skill source is pinned; update the source lock before syncing another commit');
    if (syncInFlight) return syncInFlight;
    const job = (async () => {
      const result = await listGithubSkills(
        { owner: QA_SKILLS_SOURCE.owner, repo: QA_SKILLS_SOURCE.repo, ref: sourceRef, path: 'skills' },
        { fetchImpl, signal, limit: 500, concurrency: 8, strict: true },
      );
      const entries = [];
      const languageCounts = { zh: 0, en: 0 };
      for (const skill of result.skills) {
        const skillId = skillIdOf(skill.path);
        const language = skill.path.split('/')[1];
        if (!skillId || !LANGUAGES.includes(language)) throw new Error(`unexpected QA Skill path: ${skill.path}`);
        languageCounts[language] += 1;
        entries.push({
          skillId,
          canonicalName: skillId.split('/').at(-1),
          language,
          path: skill.path,
          name: skill.name,
          description: skill.description,
          version: skill.version,
          contentSha256: skill.contentSha256,
          license: QA_SKILLS_SOURCE.license,
          fileCount: skill.files,
        });
      }
      if (result.truncated || entries.length !== EXPECTED_PER_LANGUAGE * 2 || LANGUAGES.some((lang) => languageCounts[lang] !== EXPECTED_PER_LANGUAGE)) {
        throw new Error(`incomplete QA Skill catalog: zh=${languageCounts.zh}, en=${languageCounts.en}`);
      }
      entries.sort((a, b) => a.skillId.localeCompare(b.skillId) || a.language.localeCompare(b.language));
      const paired = new Map();
      for (const entry of entries) {
        if (!paired.has(entry.skillId)) paired.set(entry.skillId, new Set());
        paired.get(entry.skillId).add(entry.language);
      }
      for (const entry of entries) {
        const languages = paired.get(entry.skillId);
        entry.availableLanguages = LANGUAGES.filter((lang) => languages.has(lang));
        entry.missingLanguages = LANGUAGES.filter((lang) => !languages.has(lang));
      }
      const next = { version: CACHE_VERSION, syncedAt: now(), source: { ...QA_SKILLS_SOURCE }, entries };
      mkdirSync(dirname(cacheFile), { recursive: true });
      const temporary = `${cacheFile}.tmp-${randomUUID()}`;
      try {
        writeFileSync(temporary, JSON.stringify(next), { encoding: 'utf8', mode: 0o600 });
        renameSync(temporary, cacheFile);
      } catch (error) {
        try { rmSync(temporary, { force: true }); } catch { /* Keep the original write error. */ }
        throw error;
      }
      cache = next;
      loaded = true;
      return summary();
    })();
    syncInFlight = job;
    try {
      return await job;
    } finally {
      if (syncInFlight === job) syncInFlight = null;
    }
  };

  return {
    list,
    all: () => (read()?.entries ?? []).map((entry) => ({ ...entry, availableLanguages: [...entry.availableLanguages], missingLanguages: [...entry.missingLanguages] })),
    hasSkill: (skillId) => Boolean(read()?.entries.some((entry) => entry.skillId === String(skillId ?? ''))),
    sync,
    version: summary,
  };
}
