/**
 * Durable index for QA run artifacts. Files are produced by the assigned Skill or Harness tool;
 * this module only validates and records them.
 * @module dsh-qa-team/lib/qa-artifacts
 */

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const FORMATS = new Set(['markdown', 'csv', 'xlsx']);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isInside = (root, target) => {
  const rel = relative(root, target);
  return target === root || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

function checkedRunId(value) {
  const runId = String(value ?? '');
  if (!RUN_ID_RE.test(runId)) throw new Error('invalid run id');
  return runId;
}

function runDirectory(projectRoot, runId, create) {
  let current = projectRoot;
  for (const segment of ['.ai-qa', 'runs', runId]) {
    current = resolve(current, segment);
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw new Error(`cannot inspect QA run folder (${error?.code ?? error?.message ?? error})`, { cause: error });
      if (!create) return null;
      try {
        mkdirSync(current, { mode: 0o700 });
        info = lstatSync(current);
      } catch (createError) {
        if (createError?.code === 'EEXIST') info = lstatSync(current);
        else throw new Error(`cannot create QA run folder (${createError?.code ?? createError?.message ?? createError})`, { cause: createError });
      }
    }
    if (info.isSymbolicLink()) throw new Error('symbolic links are not accepted in QA run folders');
    if (!info.isDirectory()) throw new Error('QA run path is not a directory');
    const actual = realpathSync(current);
    if (!isInside(projectRoot, actual)) throw new Error('QA run folder escapes project root');
  }
  return current;
}

function manifestFor(projectRoot, runId, create) {
  const runDir = runDirectory(projectRoot, runId, create);
  if (!runDir) return { runDir: resolve(projectRoot, '.ai-qa', 'runs', runId), manifest: { version: 1, runId, artifacts: [] } };
  const path = join(runDir, 'manifest.json');
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return { runDir, manifest: { version: 1, runId, artifacts: [] } };
    throw new Error(`cannot inspect QA run manifest (${error?.code ?? error?.message ?? error})`, { cause: error });
  }
  if (info.isSymbolicLink() || !info.isFile()) throw new Error('QA run manifest must be a regular file');
  if (!isInside(runDir, realpathSync(path))) throw new Error('QA run manifest escapes its run folder');
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error('QA run manifest is unreadable', { cause: error });
  }
  if (!manifest || manifest.version !== 1 || manifest.runId !== runId || !Array.isArray(manifest.artifacts)) {
    throw new Error('QA run manifest has an unsupported shape');
  }
  return { runDir, manifest };
}

function writeManifest(runDir, manifest, now) {
  const target = join(runDir, 'manifest.json');
  const temp = join(runDir, `.manifest-${process.pid}-${now()}.tmp`);
  writeFileSync(temp, JSON.stringify(manifest), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  try {
    renameSync(temp, target);
  } catch (error) {
    try { unlinkSync(temp); } catch {}
    throw error;
  }
}

function sourceSnapshots(input, runId) {
  if (!Array.isArray(input)) throw new Error('source paths with SHA-256 hashes are required');
  return input.map((source) => {
    const path = typeof source?.path === 'string' ? source.path : '';
    const hash = String(source?.sha256 ?? '').toLowerCase();
    const parts = path.replaceAll('\\', '/').split('/');
    const isIndexedArtifact = parts[0] === '.ai-qa' && parts[1] === 'runs' && parts[2] === runId
      && parts.length > 3 && parts.slice(3).every((part) => part && part !== '.' && part !== '..' && !part.startsWith('.'));
    const isProjectInput = parts.every((part) => part && part !== '.' && part !== '..' && !part.startsWith('.'));
    if (!path || isAbsolute(path) || (!isProjectInput && !isIndexedArtifact) || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new Error('source path and SHA-256 hash are invalid');
    }
    return { path: parts.join('/'), sha256: hash };
  });
}

function artifactPath(projectRoot, runDir, inputPath) {
  if (typeof inputPath !== 'string' || !inputPath || inputPath.includes('\\')) throw new Error('artifact path is invalid');
  const parts = inputPath.split('/');
  if (!isAbsolute(inputPath) && parts.some((part) => part === '..')) throw new Error('artifact path must stay inside its run folder');
  const fromProject = resolve(projectRoot, inputPath);
  const fromRun = resolve(runDir, inputPath);
  const absolute = isAbsolute(inputPath) ? resolve(inputPath) : isInside(runDir, fromProject) ? fromProject : fromRun;
  if (!isInside(runDir, absolute) || absolute === runDir) throw new Error('artifact path must stay inside its run folder');
  return absolute;
}

function readArtifact(projectRoot, runDir, path) {
  let current = runDir;
  const tail = relative(runDir, path).split(sep);
  for (const part of tail) {
    current = resolve(current, part);
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      throw new Error(error?.code === 'ENOENT' ? 'artifact file does not exist' : 'artifact path cannot be inspected', { cause: error });
    }
    if (info.isSymbolicLink()) throw new Error('symbolic links are not accepted for artifacts');
    if (current !== path && !info.isDirectory()) throw new Error('artifact parent is not a directory');
  }
  const actual = realpathSync(path);
  if (!isInside(runDir, actual) || !isInside(projectRoot, actual)) throw new Error('artifact path must stay inside its run folder');
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    if (!fstatSync(fd).isFile()) throw new Error('artifact must be a regular file');
    if (!isInside(runDir, realpathSync(path))) throw new Error('artifact path must stay inside its run folder');
    return readFileSync(fd);
  } catch (error) {
    if (error?.code === 'ELOOP') throw new Error('symbolic links are not accepted for artifacts', { cause: error });
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function extensionMatches(filePath, requestedFormat) {
  const ext = extname(filePath).toLowerCase();
  return requestedFormat === 'markdown' ? ['.md', '.markdown'].includes(ext) : requestedFormat === 'csv' ? ext === '.csv' : ext === '.xlsx';
}

function validateFormat(requestedFormat, validation, hostCapabilities) {
  if (!validation || validation.status !== 'PASS' || typeof validation.validator !== 'string' || !validation.validator.trim() || typeof validation.checkedAt !== 'string' || !validation.checkedAt.trim()) {
    throw new Error('successful format validation is required');
  }
  if (requestedFormat === 'xlsx') {
    const xlsx = hostCapabilities.nativeXlsx ?? hostCapabilities.formats?.xlsx ?? {};
    const canCreate = xlsx.create === true || hostCapabilities.nativeXlsxCreate === true;
    const canValidate = xlsx.validate === true || hostCapabilities.nativeXlsxValidate === true;
    if (!canCreate || !canValidate) throw new Error('native XLSX creation and workbook validation are both required');
    if (validation.nativeWorkbook !== true) throw new Error('validator did not confirm a native workbook');
  }
  return { ...validation };
}

/**
 * Creates an artifact index for one project; paths and manifest state are scoped to that project.
 * @param {string} projectDir
 * @param {{hostCapabilities?: object, now?: () => number}} options
 */
export function createArtifactIndex(projectDir, { hostCapabilities = {}, now = Date.now } = {}) {
  const projectRoot = realpathSync(resolve(String(projectDir ?? '')));
  if (!lstatSync(projectRoot).isDirectory()) throw new Error('project path is not a directory');

  const prepareRun = (id) => {
    const runId = checkedRunId(id);
    return manifestFor(projectRoot, runId, true);
  };
  const list = (id) => {
    const runId = checkedRunId(id);
    const { manifest } = manifestFor(projectRoot, runId, false);
    return JSON.parse(JSON.stringify(manifest.artifacts));
  };
  const getManifest = (id) => {
    const runId = checkedRunId(id);
    const { manifest } = manifestFor(projectRoot, runId, false);
    return JSON.parse(JSON.stringify(manifest));
  };
  const hashes = (id, stageId) => {
    const runId = checkedRunId(id);
    const { runDir, manifest } = manifestFor(projectRoot, runId, false);
    return manifest.artifacts
      .filter((artifact) => stageId === undefined || artifact.stageId === stageId)
      .map((artifact) => {
        const path = artifactPath(projectRoot, runDir, artifact.path);
        const hash = sha256(readArtifact(projectRoot, runDir, path));
        if (hash !== artifact.sha256) throw new Error(`artifact changed after it was recorded: ${artifact.path}`);
        return hash;
      })
      .sort();
  };
  const saveRunSnapshot = (id, run) => {
    const runId = checkedRunId(id);
    if (!run || typeof run !== 'object' || Array.isArray(run) || run.runId !== runId) throw new Error('run snapshot identity does not match manifest');
    const { runDir, manifest } = prepareRun(runId);
    manifest.run = JSON.parse(JSON.stringify(run));
    writeManifest(runDir, manifest, now);
    return JSON.parse(JSON.stringify(manifest.run));
  };
  const recordArtifacts = (inputs = []) => {
    if (!Array.isArray(inputs) || inputs.length === 0) throw new Error('at least one artifact descriptor is required');
    const runId = checkedRunId(inputs[0]?.runId);
    if (inputs.some((input) => checkedRunId(input?.runId) !== runId)) throw new Error('one artifact batch must belong to one run');
    const { runDir, manifest } = prepareRun(runId);
    const paths = new Set(manifest.artifacts.map((artifact) => artifact.path));
    const ids = new Set(manifest.artifacts.map((artifact) => artifact.id));
    const entries = inputs.map((input, index) => {
      const stageId = String(input.stageId ?? '').trim();
      const roleId = String(input.roleId ?? '').trim();
      if (!stageId || !roleId) throw new Error('artifact stage and role are required');
      const requestedFormat = String(input.requestedFormat ?? '').toLowerCase();
      if (!FORMATS.has(requestedFormat)) throw new Error('unsupported artifact format');
      const path = artifactPath(projectRoot, runDir, input.path);
      if (!extensionMatches(path, requestedFormat)) throw new Error('file extension does not match requested format');
      const relativePath = relative(projectRoot, path).split(sep).join('/');
      if (paths.has(relativePath)) throw new Error('artifact path is already recorded');
      paths.add(relativePath);
      const skillSnapshot = input.skillSnapshot;
      if (!skillSnapshot || typeof skillSnapshot !== 'object' || Array.isArray(skillSnapshot)) throw new Error('Skill snapshot is required');
      const sources = sourceSnapshots(input.sourcePaths, runId);
      const validation = validateFormat(requestedFormat, input.formatValidation, hostCapabilities);
      const qualityStatus = String(input.qualityStatus ?? 'UNKNOWN').trim();
      if (!qualityStatus) throw new Error('artifact quality status is required');
      const bytes = readArtifact(projectRoot, runDir, path);
      const id = String(input.id ?? `${runId}-${stageId}-${roleId}-${manifest.artifacts.length + index + 1}`);
      if (!id || ids.has(id)) throw new Error('artifact ID is empty or already recorded');
      ids.add(id);
      return {
        id, runId, stageId, roleId, path: relativePath, requestedFormat,
        sha256: sha256(bytes), bytes: bytes.length,
        skillSnapshot: JSON.parse(JSON.stringify(skillSnapshot)), sourcePaths: sources,
        qualityStatus, formatValidation: validation, recordedAt: new Date(now()).toISOString(),
      };
    });
    manifest.artifacts.push(...entries);
    writeManifest(runDir, manifest, now);
    return JSON.parse(JSON.stringify(entries));
  };
  const recordArtifact = (input = {}) => recordArtifacts([input])[0];

  return Object.freeze({ prepareRun, list, getManifest, hashes, saveRunSnapshot, recordArtifact, recordArtifacts });
}
