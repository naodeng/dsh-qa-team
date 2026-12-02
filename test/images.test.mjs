import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cleanRef, createImages, idList, imageId, imageNoteText, imageView, refsInContent } from '../lib/images.mjs';

const temp = () => mkdtempSync(join(tmpdir(), 'dsh-qa-images-'));
const ref = (id, extra = {}) => ({ attachmentId: id, mediaType: 'image/png', bytes: 100, width: 20, height: 10, ...extra });

test('image references validate ids, media, dimensions, names and original dimensions', () => {
  assert.equal(imageId(null), '');
  assert.equal(imageId(' image/shot_01 '), 'shot_01');
  assert.equal(imageId('bad/id'), '');
  assert.equal(cleanRef(null), null);
  assert.equal(cleanRef('image/shot01'), null);
  assert.equal(cleanRef(ref('valid01', { mediaType: 'image/bmp' })), null);
  assert.equal(cleanRef(ref('valid01', { width: -1 })), null);
  assert.equal(cleanRef(ref('valid01', { bytes: Infinity })), null);
  assert.equal(cleanRef(ref('valid01', { height: NaN })), null);
  assert.deepEqual(cleanRef(ref('shot01', {
    bytes: 1.7, width: 20.2, height: 10.8, name: '  image.png  ',
    originalDimensions: { width: 99.6, height: 51.3 }, ignored: 'not copied',
  })), {
    attachmentId: 'shot01', mediaType: 'image/png', bytes: 2, width: 20, height: 11, name: 'image.png', originalDimensions: { width: 100, height: 51 },
  });
  assert.deepEqual(cleanRef(ref('shot02', { name: '  ', originalDimensions: { width: -1, height: 2 } })), {
    attachmentId: 'shot02', mediaType: 'image/png', bytes: 100, width: 20, height: 10,
  });
  assert.equal(cleanRef(ref('shot03', { name: 'n'.repeat(205) })).name.length, 200);
});

test('content blocks and id lists preserve order while rejecting bad and duplicate ids', () => {
  assert.deepEqual(refsInContent(null), []);
  assert.deepEqual(refsInContent([{ type: 'text' }, null, { type: 'image', attachment: ref('img001') }, { type: 'image', attachment: { mediaType: 'image/bmp' } }]), [cleanRef(ref('img001'))]);
  assert.deepEqual(idList(undefined), []);
  assert.deepEqual(idList(null), []);
  assert.deepEqual(idList(''), []);
  assert.deepEqual(idList('image/img001'), ['img001']);
  assert.deepEqual(idList(['img001', 'image/img001', 'invalid/id', 'img002']), ['img001', 'img002']);
});

test('image references persist atomically, refresh on file changes, and return copies', () => {
  const dir = temp();
  const images = createImages(dir);
  assert.equal(images.size(), 0);
  assert.equal(images.get('missing'), undefined);
  assert.deepEqual(images.remember({ ...ref('img001'), name: 'first.png' }), [{ ...ref('img001'), name: 'first.png' }]);
  assert.equal(images.get('img001').name, 'first.png');
  const copy = images.get('img001');
  copy.name = 'changed outside';
  assert.equal(images.get('img001').name, 'first.png');
  const file = join(dir, 'images.json');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).images[0].attachmentId, 'img001');
  assert.deepEqual(images.remember([ref('img001', { name: 'first.png' }), { attachmentId: 'bad/id' }]), [cleanRef(ref('img001', { name: 'first.png' }))]);
  assert.equal(images.size(), 1, 'an identical row does not duplicate or rewrite the index');

  const changedAt = new Date(Date.now() + 2_000);
  utimesSync(file, changedAt, changedAt);
  writeFileSync(file, JSON.stringify({ images: [ref('img002'), ref('invalid/id'), null] }));
  const later = new Date(Date.now() + 4_000);
  utimesSync(file, later, later);
  assert.equal(images.get('img001'), undefined);
  assert.equal(images.get('img002').attachmentId, 'img002');
});

test('image index handles malformed files and keeps useful in-memory state when disk writes fail', () => {
  const dir = temp();
  writeFileSync(join(dir, 'images.json'), '{bad');
  const images = createImages(dir);
  assert.equal(images.size(), 0);
  assert.deepEqual(images.remember(ref('img101')), [cleanRef(ref('img101'))]);

  const fileParent = join(temp(), 'not-a-directory');
  writeFileSync(fileParent, 'file');
  const unsaved = createImages(fileParent);
  unsaved.remember(ref('img102'));
  assert.equal(unsaved.get('img102').attachmentId, 'img102');
  assert.equal(unsaved.size(), 1);

  const nonArrayDir = temp();
  writeFileSync(join(nonArrayDir, 'images.json'), JSON.stringify({ images: null }));
  assert.equal(createImages(nonArrayDir).size(), 0);
});

test('image index bounds its oldest references and image view/note text render named and unnamed images', () => {
  const dir = temp();
  const images = createImages(dir);
  const many = Array.from({ length: 5001 }, (_, i) => ref(`image-${String(i).padStart(5, '0')}`));
  images.remember(many);
  assert.equal(images.size(), 5000);
  assert.equal(images.get(many[0].attachmentId), undefined);
  assert.equal(images.get(many[1].attachmentId).attachmentId, many[1].attachmentId);

  assert.deepEqual(imageView(ref('shot:01', { name: '' }), '/base'), { id: 'shot:01', url: '/base/image/shot%3A01', width: 20, height: 10 });
  assert.deepEqual(imageView(ref('shot:02', { name: 'latest.png' }), '/base'), { id: 'shot:02', url: '/base/image/shot%3A02', width: 20, height: 10, name: 'latest.png' });
  assert.match(imageNoteText([ref('img001', { name: 'one.png' })]), /1 images?|Image attached/);
  assert.match(imageNoteText([ref('img001', { name: 'one.png' }), ref('img002')]), /2 images attached: img001 \(one.png\), img002/);
});
