import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { compactPrices, costOf, createPriceCatalog, priceOf } from '../lib/prices.mjs';

const temp = () => mkdtempSync(join(tmpdir(), 'dsh-qa-prices-'));
const priceFile = (dir) => join(dir, 'price-catalog.json');
const priceJson = JSON.stringify({ 'test/model': { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 } });
const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => body });

test('compactPrices rejects unusable rows and preserves preferred vendor aliases', () => {
  assert.deepEqual(compactPrices(null), { prices: {} });
  assert.deepEqual(compactPrices(5), { prices: {} });
  const { prices } = compactPrices({
    sample_spec: { input_cost_per_token: 1, output_cost_per_token: 1 },
    missing: null,
    image: { mode: 'image_generation', input_cost_per_token: 1, output_cost_per_token: 1 },
    zero: { input_cost_per_token: 0, output_cost_per_token: 0 },
    invalid: { input_cost_per_token: -1, output_cost_per_token: 'bad' },
    'reseller/shared': { input_cost_per_token: '0.000001', output_cost_per_token: '2e-6', litellm_provider: 'other' },
    'openai/shared': { input_cost_per_token: 3e-6, output_cost_per_token: 4e-6, litellm_provider: 'openai', cache_read_input_token_cost: 0, cache_creation_input_token_cost: 'bad' },
    'gemini/ordered': { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6, litellm_provider: 'gemini' },
    'openai/ordered': { input_cost_per_token: 2e-6, output_cost_per_token: 2e-6, litellm_provider: 'openai' },
    'bare-model': { mode: 'responses', input_cost_per_token: 1e-6, output_cost_per_token: 0, cache_creation_input_token_cost: 2e-6 },
    'provider-only': { mode: 'embedding', input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 },
  });
  assert.equal(prices.shared.input, 3);
  assert.equal(prices.ordered.input, 2, 'a higher ranked vendor replaces a lower ranked vendor alias');
  assert.equal(prices['reseller/shared'].input, 1);
  assert.deepEqual(prices['openai/shared'], { input: 3, output: 4, cacheRead: 0, currency: 'USD' });
  assert.equal(prices['bare-model'].cacheWrite, 2);
  assert.equal(prices['bare-model'].input, 1);
  assert.equal(prices['provider-only'], undefined);
});

test('priceOf checks normalized override and catalog suffixes, then longest approximate prefix', () => {
  const catalog = { prices: {
    'provider/model': { input: 1, output: 2 },
    model: { input: 3, output: 4 },
    'deepseek': { input: 5, output: 6 },
    'deepseek-chat': { input: 7, output: 8 },
  } };
  assert.equal(priceOf('', {}, catalog), null);
  assert.equal(priceOf(null, {}, catalog), null);
  assert.equal(priceOf(' provider/model ', {}, catalog).source, 'catalog');
  assert.equal(priceOf('prefix/provider/model', {}, catalog).input, 1);
  assert.deepEqual(priceOf('  AUTO/Model  ', { model: { input: 9, output: 10 } }, catalog), { input: 9, output: 10, source: 'user' });
  assert.equal(priceOf('unknown', {}, null), null);
  assert.equal(priceOf('unknown', {}, { prices: {} }), null);
  assert.equal(priceOf('deepseek-chat-0324', {}, catalog).input, 7);
  assert.equal(priceOf('deepseek-chat-0324', {}, catalog).approximate, true);
  assert.equal(priceOf('deepseekx', {}, catalog), null);
});

test('costOf handles missing token counts, optional cache prices and currencies', () => {
  assert.equal(costOf(null, {}), null);
  assert.deepEqual(costOf({ input: 2, output: 8, currency: 'CNY' }, {}), { amount: 0, currency: 'CNY' });
  assert.deepEqual(costOf({ input: 2, output: 8 }, { i: 1e6, cr: 2e6, cw: 1e6, o: 0.5e6 }), { amount: 12, currency: 'USD' });
  assert.deepEqual(costOf({ input: 2, output: 8, cacheRead: 0.5, cacheWrite: 1 }, { i: 1e6, cr: 2e6, cw: 1e6, o: 0.5e6 }), { amount: 8, currency: 'USD' });
});

test('price catalog reads fresh caches, supports disabled refresh, and writes downloaded prices', async () => {
  const dir = temp();
  const cached = { fetchedAt: 1_000, prices: { cached: { input: 1, output: 1 } } };
  writeFileSync(priceFile(dir), JSON.stringify(cached));
  let calls = 0;
  const catalog = createPriceCatalog(dir, { now: () => 1_000, enabled: false, fetch: async () => (calls++, response(priceJson)) });
  assert.deepEqual(catalog.current(), cached);
  assert.deepEqual(catalog.peek(), cached);
  assert.deepEqual(await catalog.refresh(true), cached);
  assert.equal(calls, 0);
  assert.deepEqual(catalog.status(), { name: 'LiteLLM', count: 1, fetchedAt: 1_000, loading: false, error: '' });

  const freshDir = join(temp(), 'nested');
  let now = 5_000;
  const downloaded = createPriceCatalog(freshDir, { sources: ['https://prices.test/list'], now: () => now, fetch: async () => response(priceJson) });
  const result = await downloaded.refresh();
  assert.equal(result.source, 'https://prices.test/list');
  assert.equal(result.fetchedAt, now);
  assert.equal(downloaded.current().prices['test/model'].output, 2);
  assert.equal(JSON.parse(readFileSync(priceFile(freshDir), 'utf8')).source, 'https://prices.test/list');
  assert.equal(existsSync(priceFile(freshDir)), true);
  now += 1;
  assert.equal(downloaded.peek(), result, 'fresh results do not trigger another request');
});

test('price catalog defaults the clock and global fetch when options omit them', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => response(priceJson);
    const catalog = createPriceCatalog(temp(), { enabled: false });
    assert.ok(catalog.status().fetchedAt === 0);
    const enabled = createPriceCatalog(temp(), { sources: ['https://prices.test'] });
    const result = await enabled.refresh();
    assert.ok(result.fetchedAt > 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('price catalog tries fallback sources and merges concurrent refreshes', async () => {
  const dir = temp();
  const urls = ['https://first.test/list', 'https://second.test/list'];
  let calls = 0;
  let resolveSecond;
  const fetch = async (url) => {
    calls += 1;
    if (url === urls[0]) return response('denied', 503);
    return new Promise((resolve) => { resolveSecond = () => resolve(response(priceJson)); });
  };
  const catalog = createPriceCatalog(dir, { sources: urls, fetch, now: () => 10 });
  const first = catalog.refresh();
  const joined = catalog.refresh(true);
  assert.equal(joined, first);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);
  resolveSecond();
  assert.equal(await first, catalog.current());
  assert.equal(catalog.status().error, '');
});

test('price catalog tolerates bad cache and download data, rate limits retries, and force retries', async () => {
  const dir = temp();
  writeFileSync(priceFile(dir), '{bad json');
  let now = 1_000;
  let calls = 0;
  const catalog = createPriceCatalog(dir, {
    sources: ['https://a.test', 'https://b.test'],
    now: () => now,
    fetch: async (url) => {
      calls += 1;
      if (url.endsWith('a.test')) return response('{broken');
      return response('{}');
    },
  });
  assert.equal(catalog.current(), null);
  assert.equal(await catalog.refresh(), null);
  assert.equal(calls, 2);
  assert.match(catalog.status().error, /no text models/);
  assert.equal(await catalog.refresh(), null);
  assert.equal(calls, 2, 'a recent failure is backed off');
  now += 10 * 60_000;
  await catalog.refresh(true);
  assert.equal(calls, 4, 'force retries both sources');

  const empty = createPriceCatalog(temp(), { sources: [], enabled: true, fetch: async () => response(priceJson), now: () => 12 });
  const result = await empty.refresh();
  assert.ok(result.source.startsWith('https://'));
});

test('price catalog keeps a stale cache on network failure and survives a cache write failure', async () => {
  const dir = temp();
  const stale = { fetchedAt: 1, prices: { old: { input: 1, output: 1 } } };
  writeFileSync(priceFile(dir), JSON.stringify(stale));
  let calls = 0;
  const catalog = createPriceCatalog(dir, { sources: ['https://bad.test'], now: () => 99, fetch: async () => { calls += 1; throw new Error('offline'); } });
  assert.deepEqual(catalog.peek(), stale);
  assert.deepEqual(await catalog.refresh(), stale);
  assert.equal(calls, 1);
  assert.match(catalog.status().error, /offline/);

  const old = { fetchedAt: 1, prices: { old: { input: 1, output: 1 } } };
  const expiredDir = temp();
  writeFileSync(priceFile(expiredDir), JSON.stringify(old));
  let refreshCalls = 0;
  const expired = createPriceCatalog(expiredDir, {
    sources: ['https://refresh.test'], now: () => 8 * 24 * 3600_000,
    fetch: async () => { refreshCalls += 1; return response(priceJson); },
  });
  assert.deepEqual(expired.peek(), old);
  await expired.refresh();
  assert.equal(refreshCalls, 1, 'peek starts a refresh for a cache older than seven days');

  const parent = join(temp(), 'not-a-directory');
  writeFileSync(parent, 'file');
  const noWrite = createPriceCatalog(parent, { sources: ['https://prices.test'], fetch: async () => response(priceJson), now: () => 42 });
  const inMemory = await noWrite.refresh();
  assert.equal(inMemory.fetchedAt, 42);
  assert.equal(noWrite.current(), inMemory);
  assert.equal(noWrite.status().error, '');
});

test('price catalog reports non-Error throws and does not fail when no sources are configured', async () => {
  const noSource = createPriceCatalog(temp(), { sources: [], enabled: true, fetch: async () => { throw null; }, now: () => 2 });
  assert.equal(await noSource.refresh(), null);
  assert.equal(noSource.status().error.includes('null'), true);
  assert.equal(noSource.status().loading, false);
});
