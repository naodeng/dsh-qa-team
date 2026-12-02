/**
 * Bounded project input discovery and text reading. Office documents are catalogued for an
 * authorized Skill or Harness reader; this module never decodes those formats.
 * @module dsh-qa-team/lib/qa-project-files
 */

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';

const DEFAULTS = Object.freeze({
  maxFiles: 200,
  maxTextFileBytes: 256 * 1024,
  maxTextTotalBytes: 5 * 1024 * 1024,
  maxOfficeFileBytes: 10 * 1024 * 1024,
  maxOfficeTotalBytes: 20 * 1024 * 1024,
});
const TEXT_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.csv', '.json', '.yaml', '.yml']);
const OFFICE_EXTENSIONS = new Set(['.docx', '.pdf', '.xlsx']);
const EXCLUDED_DIRECTORIES = new Set(['.git', '.ai-qa', 'node_modules', 'vendor', 'dist', 'build', 'coverage', '.cache', '.next', '.venv', 'venv']);
const SENSITIVE_NAMES = /(?:^|[._-])(?:env|secret|secrets|credential|credentials|token|tokens|password|passwd|private[_-]?key)(?:[._-]|$)/i;
const SENSITIVE_BASENAMES = new Set(['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', '.npmrc', '.pypirc', '.netrc']);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const slashPath = (value) => value.split(sep).join('/');
const isInside = (root, target) => target === root || !relative(root, target).startsWith(`..${sep}`) && relative(root, target) !== '..' && !isAbsolute(relative(root, target));
const limit = (value, fallback) => Number.isSafeInteger(value) && value >= 0 ? value : fallback;

function skip(path, reason) {
  return { path: path || '.', reason };
}

function extension(path) {
  const name = basename(path);
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot).toLowerCase();
}

function sensitive(path) {
  const name = basename(path).toLowerCase();
  return SENSITIVE_BASENAMES.has(name) || SENSITIVE_NAMES.test(name);
}

async function canonicalRoot(projectDir) {
  const root = await realpath(resolve(String(projectDir ?? '')));
  const info = await lstat(root);
  if (!info.isDirectory()) throw new Error('project path is not a directory');
  return root;
}

/** Open a regular file without following a final-component symlink, then verify its canonical path. */
async function readContainedFile(root, path) {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    return { reason: error?.code === 'ENOENT' ? 'file does not exist' : 'file could not be inspected' };
  }
  if (info.isSymbolicLink()) return { reason: 'symbolic links are not read' };
  if (!info.isFile()) return { reason: 'not a regular file' };
  let actual;
  try {
    actual = await realpath(path);
  } catch {
    return { reason: 'file could not be resolved' };
  }
  if (!isInside(root, actual)) return { reason: 'path escapes project root' };
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    if (!opened.isFile()) return { reason: 'not a regular file' };
    const confirmed = await realpath(path);
    if (!isInside(root, confirmed)) return { reason: 'path escapes project root' };
    return { bytes: await handle.readFile() };
  } catch (error) {
    if (error?.code === 'ELOOP') return { reason: 'symbolic links are not read' };
    return { reason: error?.code === 'ENOENT' ? 'file does not exist' : 'file could not be read' };
  } finally {
    await handle?.close().catch(() => {});
  }
}

function safeRelativePath(root, value) {
  if (typeof value !== 'string' || !value || value.includes('\\')) return { reason: 'invalid relative path' };
  if (isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)) return { reason: 'absolute paths are not accepted' };
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return { reason: 'encoded paths are not accepted' };
  }
  if (decoded !== value && (decoded.split(/[\\/]+/).includes('..') || decoded.includes('/') || decoded.includes('\\'))) {
    return { reason: 'encoded paths are not accepted' };
  }
  const normalized = resolve(root, value);
  if (!isInside(root, normalized)) return { reason: 'path escapes project root' };
  const rel = relative(root, normalized);
  if (!rel || rel === '.') return { reason: 'project root is not a file' };
  if (rel.split(sep).some((part) => part === '..')) return { reason: 'path escapes project root' };
  return { absolute: normalized, relative: slashPath(rel) };
}

/**
 * Lists bounded, supported inputs without reading project output, hidden data, secrets or links.
 * @param {string} projectDir
 * @param {Partial<typeof DEFAULTS>} options
 * @returns {Promise<{readable: object[], delegated: object[], skipped: object[]}>}
 */
export async function scanProjectFiles(projectDir, options = {}) {
  const root = await canonicalRoot(projectDir);
  const limits = Object.fromEntries(Object.entries(DEFAULTS).map(([key, value]) => [key, limit(options[key], value)]));
  const readable = [];
  const delegated = [];
  const skipped = [];
  let filesSeen = 0;
  let textBytes = 0;
  let officeBytes = 0;

  const walk = async (absoluteDir, relativeDir = '') => {
    let entries;
    try {
      entries = await readdir(absoluteDir, { withFileTypes: true });
    } catch {
      skipped.push(skip(relativeDir, 'directory could not be read'));
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (EXCLUDED_DIRECTORIES.has(entry.name.toLowerCase())) {
        skipped.push(skip(relativePath, 'excluded directory'));
        continue;
      }
      if (sensitive(relativePath)) {
        skipped.push(skip(relativePath, 'excluded sensitive file'));
        continue;
      }
      if (entry.name.startsWith('.')) {
        skipped.push(skip(relativePath, 'excluded hidden path'));
        continue;
      }
      const absolutePath = resolve(absoluteDir, entry.name);
      let info;
      try {
        info = await lstat(absolutePath);
      } catch {
        skipped.push(skip(relativePath, 'path could not be inspected'));
        continue;
      }
      if (info.isSymbolicLink()) {
        skipped.push(skip(relativePath, 'symbolic links are not read'));
        continue;
      }
      if (info.isDirectory()) {
        let actual;
        try {
          actual = await realpath(absolutePath);
        } catch {
          skipped.push(skip(relativePath, 'directory could not be resolved'));
          continue;
        }
        if (!isInside(root, actual)) {
          skipped.push(skip(relativePath, 'path escapes project root'));
          continue;
        }
        await walk(absolutePath, relativePath);
        continue;
      }
      if (!info.isFile()) {
        skipped.push(skip(relativePath, 'not a regular file'));
        continue;
      }
      filesSeen += 1;
      if (filesSeen > limits.maxFiles) {
        skipped.push(skip(relativePath, 'file count limit exceeded'));
        continue;
      }
      const ext = extension(relativePath);
      const isText = TEXT_EXTENSIONS.has(ext);
      const isOffice = OFFICE_EXTENSIONS.has(ext);
      if (!isText && !isOffice) {
        skipped.push(skip(relativePath, 'unsupported file type'));
        continue;
      }
      if (isText && info.size > limits.maxTextFileBytes) {
        skipped.push(skip(relativePath, 'text file exceeds per-file size limit'));
        continue;
      }
      if (isText && textBytes + info.size > limits.maxTextTotalBytes) {
        skipped.push(skip(relativePath, 'text files exceed total size limit'));
        continue;
      }
      if (isOffice && info.size > limits.maxOfficeFileBytes) {
        skipped.push(skip(relativePath, 'Office file exceeds per-file size limit'));
        continue;
      }
      if (isOffice && officeBytes + info.size > limits.maxOfficeTotalBytes) {
        skipped.push(skip(relativePath, 'Office files exceed total size limit'));
        continue;
      }
      const read = await readContainedFile(root, absolutePath);
      if (read.reason) {
        skipped.push(skip(relativePath, read.reason));
        continue;
      }
      const file = { path: relativePath, bytes: read.bytes.length, sha256: sha256(read.bytes) };
      if (isText) {
        readable.push(file);
        textBytes += file.bytes;
      } else {
        delegated.push(file);
        officeBytes += file.bytes;
      }
    }
  };

  await walk(root);
  return { readable, delegated, skipped };
}

/**
 * Reads selected supported text files, rechecking every path and byte limit at the read boundary.
 * @param {string} projectDir
 * @param {string[]} relativePaths
 * @returns {Promise<{files: object[], skipped: object[]}>}
 */
export async function readProjectText(projectDir, relativePaths = []) {
  const root = await canonicalRoot(projectDir);
  const files = [];
  const skipped = [];
  let totalBytes = 0;
  if (!Array.isArray(relativePaths)) return { files, skipped: [skip('', 'file paths must be a list')] };
  for (const requested of relativePaths) {
    const safe = safeRelativePath(root, requested);
    if (safe.reason) {
      skipped.push(skip(typeof requested === 'string' ? requested : '', safe.reason));
      continue;
    }
    if (sensitive(safe.relative)) {
      skipped.push(skip(safe.relative, 'excluded sensitive file'));
      continue;
    }
    if (safe.relative.split('/').some((part) => part.startsWith('.'))) {
      skipped.push(skip(safe.relative, 'excluded hidden path'));
      continue;
    }
    if (safe.relative.split('/').some((part) => EXCLUDED_DIRECTORIES.has(part.toLowerCase()))) {
      skipped.push(skip(safe.relative, 'excluded directory'));
      continue;
    }
    if (!TEXT_EXTENSIONS.has(extension(safe.relative))) {
      skipped.push(skip(safe.relative, 'unsupported file type'));
      continue;
    }
    const read = await readContainedFile(root, safe.absolute);
    if (read.reason) {
      skipped.push(skip(safe.relative, read.reason));
      continue;
    }
    if (read.bytes.length > DEFAULTS.maxTextFileBytes) {
      skipped.push(skip(safe.relative, 'text file exceeds per-file size limit'));
      continue;
    }
    if (totalBytes + read.bytes.length > DEFAULTS.maxTextTotalBytes) {
      skipped.push(skip(safe.relative, 'text files exceed total size limit'));
      continue;
    }
    files.push({ path: safe.relative, sha256: sha256(read.bytes), bytes: read.bytes.length, text: read.bytes.toString('utf8') });
    totalBytes += read.bytes.length;
  }
  return { files, skipped };
}
