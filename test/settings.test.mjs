import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createSettings, normalizePrice, normalizeSettings, normalizeTeamMeta } from '../lib/settings.mjs';

test('settings normalization handles empty inputs, optional cache prices, currencies, and invalid teams', () => {
  assert.equal(normalizePrice(null), null);
  assert.equal(normalizePrice({ input: -1, output: 2 }), null);
  assert.deepEqual(normalizePrice({ input: 1, output: 2, cacheRead: 0, cacheWrite: 3, currency: 'CNY' }), {
    input: 1, output: 2, cacheRead: 0, cacheWrite: 3, currency: 'CNY',
  });
  assert.equal(normalizeTeamMeta(null), null);
  assert.equal(normalizeTeamMeta({}), null);
  assert.equal(normalizeTeamMeta({ name: '  ', custom: true }), null);
  assert.equal(normalizeSettings(null).topics.maxContextK, 128);
  assert.deepEqual(normalizeSettings({ memory: { model: { provider: 'openai', model: 'gpt-5' } } }).memory.model, { provider: 'openai', model: 'gpt-5' });
  for (const model of [{}, { provider: '' }, { provider: 'openai' }, { provider: 'openai', model: '' }]) {
    assert.equal(normalizeSettings({ memory: { model } }).memory.model, null);
  }
  assert.equal(normalizeSettings({ leadNotice: 'dismissed' }).leadNotice, 'dismissed');
});

test('settings patches handle undefined, null, and array values while retaining normalized defaults', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = createSettings(dir);
  assert.deepEqual(settings.save(undefined).topics, { idleHours: 6, maxContextK: 128 });
  assert.deepEqual(settings.save({ memory: { model: { provider: 'openai', model: 'gpt-5' } } }).memory.model, { provider: 'openai', model: 'gpt-5' });
  assert.equal(settings.save(null).memory.dream, true);
  assert.equal(settings.save([]).tickets.maxWorking, 4);
});
