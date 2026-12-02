import assert from 'node:assert/strict';
import test from 'node:test';

import { catalog, mcpConfigFor, publicCatalog } from '../lib/apps.mjs';

test('publicCatalog copies field rows without exposing host functions', () => {
  const source = [{ id: 'x', lookup: () => 'private', fields: [{ key: 'TOKEN', nested: { value: 1 } }] }, { id: 'y' }];
  const publicRows = publicCatalog(source);
  assert.equal(publicRows[0].lookup, source[0].lookup);
  assert.notEqual(publicRows[0].fields[0], source[0].fields[0]);
  assert.deepEqual(publicRows[1].fields, []);
  publicRows[0].fields[0].key = 'changed';
  assert.equal(source[0].fields[0].key, 'TOKEN');
});

test('mcpConfigFor maps custom apps and excludes channel connectors', () => {
  const entries = catalog('/tmp/ocu');
  assert.equal(mcpConfigFor({ template: 'feishu-chat' }, entries), null);
  assert.deepEqual(mcpConfigFor({ template: 'mcp-http', serverName: 'remote' }, entries), {
    serverName: 'remote', transport: 'streamable-http', url: undefined, headers: {}, reconnect: { maxAttempts: 3 },
  });
  assert.deepEqual(mcpConfigFor({ template: 'mcp-stdio', serverName: 'local', config: { command: 'uvx', args: ['srv'], env: { TOKEN: 'x' } } }, entries), {
    serverName: 'local', transport: 'stdio', command: 'uvx', args: ['srv'], env: { TOKEN: 'x' }, reconnect: { maxAttempts: 3 },
  });
  assert.deepEqual(mcpConfigFor({ template: 'unknown', serverName: 'old' }, entries), {
    serverName: 'old', transport: 'stdio', command: undefined, args: [], env: {}, reconnect: { maxAttempts: 3 },
  });
});

test('mcpConfigFor builds Streamable HTTP headers and query values and rejects missing required values', () => {
  const entries = catalog();
  const exa = mcpConfigFor({ template: 'exa', serverName: 'exa', values: { exaApiKey: ' key ' } }, entries);
  assert.equal(new URL(exa.url).searchParams.get('exaApiKey'), 'key');
  assert.deepEqual(exa.headers, {});
  const exaEmpty = mcpConfigFor({ template: 'exa', serverName: 'exa' }, entries);
  assert.equal(new URL(exaEmpty.url).searchParams.has('exaApiKey'), false);
  const stripe = mcpConfigFor({ template: 'stripe', serverName: 'stripe', values: { STRIPE_KEY: 'sk_test' } }, entries);
  assert.equal(stripe.headers.Authorization, 'Bearer sk_test');
  assert.throws(() => mcpConfigFor({ template: 'stripe', serverName: 'stripe' }, entries), (error) => error.code === 'APP_INCOMPLETE');

  const noPrefix = mcpConfigFor({ template: 'headers', serverName: 'headers', values: { token: 'abc' } }, [{
    id: 'headers', name: { en: 'Headers' }, transport: 'streamable-http', url: 'https://api.example.test',
    fields: [{ key: 'token', header: 'X-Token', required: false }],
  }]);
  assert.deepEqual(noPrefix.headers, { 'X-Token': 'abc' });
  assert.equal(mcpConfigFor({ template: 'empty-http', serverName: 'empty' }, [{ id: 'empty-http', name: { en: 'Empty' }, transport: 'streamable-http', url: 'https://api.example.test' }]).url, 'https://api.example.test/');
});

test('mcpConfigFor builds stdio env and both flagged and positional argument fields', () => {
  const entries = catalog();
  const feishu = mcpConfigFor({ template: 'feishu', serverName: 'feishu', values: { appId: ' id ', appSecret: ' secret ' } }, entries);
  assert.deepEqual(feishu.args.slice(-4), ['-a', 'id', '-s', 'secret']);
  assert.equal(feishu.command, 'npx');
  assert.deepEqual(feishu.env, {});

  const customEntries = [{ id: 'custom', name: { en: 'Custom' }, transport: 'stdio', command: 'node', fields: [
    { key: 'KEY', required: false, env: 'API_KEY', default: 'token-{bot}' },
    { key: 'REPOS', arg: true, multi: true, default: 'one\n\n two\n' },
    { key: 'PLAIN', arg: true, default: 'positional' },
    { key: 'FALLBACK', env: 'FALLBACK', default: 'for-{bot}' },
    { key: 'EMPTY', arg: true, required: false },
    { key: 'NOOP', required: false },
  ] }];
  const result = mcpConfigFor({ template: 'custom', serverName: 'custom' }, customEntries, { bot: 'QA' });
  assert.deepEqual(result, {
    serverName: 'custom', transport: 'stdio', command: 'node', args: ['one', 'two', 'positional'], env: { API_KEY: 'token-QA', FALLBACK: 'for-QA' }, reconnect: { maxAttempts: 3 },
  });
  const defaultBot = mcpConfigFor({ template: 'bot-default', serverName: 'default' }, [{
    id: 'bot-default', name: { en: 'Bot default' }, transport: 'stdio', command: 'node', fields: [{ key: 'bot', env: 'BOT_NAME', default: '{bot}' }],
  }]);
  assert.deepEqual(defaultBot.env, { BOT_NAME: 'bot' });
  const noArgs = mcpConfigFor({ template: 'bare', serverName: 'bare' }, [{ id: 'bare', name: { en: 'Bare' }, transport: 'stdio', command: 'node' }]);
  assert.deepEqual(noArgs.args, []);
});

test('open-computer-use uses an installed path override and its longer tool timeout', () => {
  const entry = catalog('/custom/ocu').find((e) => e.id === 'open-computer-use');
  const rows = [entry];
  const app = { template: 'open-computer-use', serverName: 'ocu', config: { command: '/alternate/ocu' }, values: {} };
  const configured = mcpConfigFor(app, rows);
  assert.equal(configured.command, '/alternate/ocu');
  assert.equal(configured.toolCallTimeoutMs, 180_000);
  assert.equal(mcpConfigFor({ ...app, config: {} }, rows).command, '/custom/ocu');
});
