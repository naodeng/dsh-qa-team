import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { readProjectText, scanProjectFiles } from '../lib/qa-project-files.mjs';

const roots = [];
async function tempProject() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-qa-files-'));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test('scan classifies text and Office files and hashes delegated sources without decoding them', async () => {
  const root = await tempProject();
  await writeFile(join(root, 'brief.md'), '# Requirements\n');
  await writeFile(join(root, 'cases.csv'), 'id,title\n1,login\n');
  await writeFile(join(root, 'contract.json'), '{"ok":true}\n');
  await writeFile(join(root, 'settings.yaml'), 'enabled: true\n');
  await writeFile(join(root, 'design.docx'), Buffer.from('docx-fixture'));
  await writeFile(join(root, 'diagram.pdf'), Buffer.from('pdf-fixture'));
  await writeFile(join(root, 'matrix.xlsx'), Buffer.from('xlsx-fixture'));
  await writeFile(join(root, 'binary.exe'), Buffer.from('binary'));

  const result = await scanProjectFiles(root);

  assert.deepEqual(result.readable.map((file) => file.path), ['brief.md', 'cases.csv', 'contract.json', 'settings.yaml']);
  assert.deepEqual(result.delegated.map((file) => file.path), ['design.docx', 'diagram.pdf', 'matrix.xlsx']);
  assert.equal(result.delegated[0].sha256.length, 64);
  assert.equal(result.delegated[0].bytes, Buffer.byteLength('docx-fixture'));
  assert.deepEqual(result.skipped.map((file) => [file.path, file.reason]), [['binary.exe', 'unsupported file type']]);
});

test('scan excludes symlinks, hidden content, git internals and secret files', async () => {
  const root = await tempProject();
  const outside = await tempProject();
  await writeFile(join(root, 'visible.md'), 'visible');
  await mkdir(join(root, '.hidden'));
  await writeFile(join(root, '.hidden', 'hidden.md'), 'hidden');
  await mkdir(join(root, '.git'));
  await writeFile(join(root, '.git', 'config'), 'private');
  await writeFile(join(root, '.env'), 'TOKEN=private');
  await writeFile(join(root, 'credentials.json'), '{"token":"private"}');
  await writeFile(join(outside, 'outside.md'), 'outside');
  await symlink(join(outside, 'outside.md'), join(root, 'linked.md'));
  await symlink(outside, join(root, 'linked-dir'));

  const result = await scanProjectFiles(root);

  assert.deepEqual(result.readable.map((file) => file.path), ['visible.md']);
  const skipped = new Map(result.skipped.map((file) => [file.path, file.reason]));
  assert.equal(skipped.get('linked.md'), 'symbolic links are not read');
  assert.equal(skipped.get('linked-dir'), 'symbolic links are not read');
  assert.equal(skipped.get('.hidden'), 'excluded hidden path');
  assert.equal(skipped.get('.git'), 'excluded directory');
  assert.equal(skipped.get('.env'), 'excluded sensitive file');
  assert.equal(skipped.get('credentials.json'), 'excluded sensitive file');
});

test('scan applies file-count and per-file and aggregate size limits without partial claims', async () => {
  const root = await tempProject();
  await writeFile(join(root, 'a.md'), '123456');
  await writeFile(join(root, 'b.md'), '1234');
  await writeFile(join(root, 'c.md'), '12');
  await writeFile(join(root, 'd.pdf'), Buffer.from('1234'));
  await writeFile(join(root, 'e.xlsx'), Buffer.from('12'));
  await writeFile(join(root, 'f.pdf'), Buffer.from('123456'));
  const result = await scanProjectFiles(root, {
    maxFiles: 10,
    maxTextFileBytes: 5,
    maxTextTotalBytes: 5,
    maxOfficeFileBytes: 5,
    maxOfficeTotalBytes: 5,
  });

  assert.deepEqual(result.readable.map((file) => file.path), ['b.md']);
  const skipped = new Map(result.skipped.map((file) => [file.path, file.reason]));
  assert.equal(skipped.get('a.md'), 'text file exceeds per-file size limit');
  assert.equal(skipped.get('c.md'), 'text files exceed total size limit');
  assert.equal(skipped.get('e.xlsx'), 'Office files exceed total size limit');
  assert.equal(skipped.get('f.pdf'), 'Office file exceeds per-file size limit');

  const countLimited = await scanProjectFiles(root, { maxFiles: 2, maxTextFileBytes: 100 });
  assert.equal(countLimited.readable.length + countLimited.delegated.length, 2);
  assert.equal(countLimited.skipped.some((file) => file.reason === 'file count limit exceeded'), true);
});

test('readProjectText returns content and rejects traversal, absolute, encoded and missing paths', async () => {
  const root = await tempProject();
  const outside = await tempProject();
  await writeFile(join(root, 'brief.md'), 'Requirement text');
  await writeFile(join(outside, 'secret.md'), 'secret');

  const result = await readProjectText(root, ['brief.md', '../secret.md', join(outside, 'secret.md'), '%2e%2e%2fsecret.md', 'missing.md']);

  assert.deepEqual(result.files.map((file) => ({ path: file.path, text: file.text, bytes: file.bytes })), [
    { path: 'brief.md', text: 'Requirement text', bytes: Buffer.byteLength('Requirement text') },
  ]);
  assert.equal(result.files[0].sha256.length, 64);
  const reasons = new Map(result.skipped.map((file) => [file.path, file.reason]));
  assert.equal(reasons.get('../secret.md'), 'path escapes project root');
  assert.equal(reasons.get(join(outside, 'secret.md')), 'absolute paths are not accepted');
  assert.equal(reasons.get('%2e%2e%2fsecret.md'), 'encoded paths are not accepted');
  assert.equal(reasons.get('missing.md'), 'file does not exist');
});

test('readProjectText refuses a scanned path that is a symbolic link', async () => {
  const root = await tempProject();
  const outside = await tempProject();
  await writeFile(join(outside, 'secret.md'), 'secret');
  await symlink(join(outside, 'secret.md'), join(root, 'link.md'));

  const result = await readProjectText(root, ['link.md']);

  assert.deepEqual(result.files, []);
  assert.equal(result.skipped[0].reason, 'symbolic links are not read');
});
