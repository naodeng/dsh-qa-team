import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { maskedApp, parseCodexMcp, scanExternalMcp, toApp } from '../lib/mcp-import.mjs';

const temp = () => mkdtempSync(join(tmpdir(), 'dsh-qa-mcp-'));
const put = (root, path, text) => {
  const file = join(root, path);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
  return file;
};

test('Codex MCP TOML accepts values, nested env/headers and skips unrelated or malformed lines', () => {
  const servers = parseCodexMcp(`# header\n\n[unrelated]\nignored = "x"\n[mcp_servers.local]\ncommand = "uv" # comment\nargs = ['run', "tool",]\nenabled = true\ndisabled = false\nnegative = -2\ndecimal = 1.5\nplain = token\narray_bad = [oops]\ninline = { key = "value", "quoted" = 'another' }\nhttp_headers = { Authorization = "Bearer x" }\ninvalid\n[mcp_servers.local.env]\nTOKEN = 'secret' # retained\nCOUNT = 5\n[mcp_servers.remote.headers]\nX-Test = "yes"\n[mcp_servers.remote.http_headers]\nAuth = "abc"`);
  assert.deepEqual(servers.local, {
    command: 'uv', args: ['run', 'tool'], enabled: true, disabled: false, negative: -2, decimal: 1.5,
    plain: 'token', array_bad: [], inline: { key: 'value', quoted: 'another' },
    headers: { Authorization: 'Bearer x' }, env: { TOKEN: 'secret', COUNT: '5' },
  });
  assert.deepEqual(servers.remote.headers, { 'X-Test': 'yes', Auth: 'abc' });
  assert.deepEqual(parseCodexMcp(null), {});
});

test('toApp accepts HTTP and stdio forms while skipping disabled, incomplete and SSE entries', () => {
  assert.equal(toApp('none', null, 'test'), null);
  assert.equal(toApp('disabled', { enabled: false, command: 'x' }, 'test'), null);
  assert.equal(toApp('disabled', { disabled: true, command: 'x' }, 'test'), null);
  assert.equal(toApp('sse', { type: 'Server-SSE', url: 'https://example.test/mcp' }, 'test'), null);
  assert.equal(toApp('bad-url', { url: '' }, 'test'), null);
  assert.equal(toApp('bad-command', { command: [''] }, 'test'), null);
  assert.equal(toApp('bad-command', { command: 3 }, 'test'), null);

  const http = toApp('needs spaces!', { serverUrl: 'https://example.test/mcp', headers: { token: 'secret' } }, 'Cursor');
  assert.deepEqual(http, { from: 'Cursor', name: 'needs spaces!', serverName: 'needs-spaces-', template: 'mcp-http', config: { url: 'https://example.test/mcp', headers: { token: 'secret' } } });
  assert.equal(toApp('', { httpUrl: 'https://example.test/mcp' }, 'test').serverName, 'server');

  const stdio = toApp('long'.repeat(12), { command: ['npx', '-y', 2], environment: { TOKEN: 'x' } }, 'opencode');
  assert.equal(stdio.serverName.length, 32);
  assert.deepEqual(stdio.config, { command: 'npx', args: ['-y', '2'], env: { TOKEN: 'x' } });
  assert.deepEqual(toApp('empty-args', { command: 'node', env: { EMPTY: '' } }, 'test').config, { command: 'node', args: [], env: { EMPTY: '' } });
});

test('scanExternalMcp reads all supported fixture formats, deduplicates, and ignores malformed files', () => {
  const home = temp();
  put(home, '.codex/config.toml', '[mcp_servers.shared]\nurl = "https://same.test/mcp"\n[mcp_servers.cli]\ncommand = "node"\nargs = ["server.js"]\n');
  put(home, '.claude.json', JSON.stringify({
    mcpServers: { shared: { url: 'https://same.test/mcp' }, user: { command: 'claude', args: ['mcp'] } },
    projects: { '/workspace/demo': { mcpServers: { project: { command: 'npx', args: ['project'] } } }, '/workspace/empty': {} },
  }));
  put(home, 'Library/Application Support/Claude/claude_desktop_config.json', JSON.stringify({ mcpServers: { desktop: { command: 'claude-desktop' } } }));
  put(home, '.cursor/mcp.json', '{ malformed');
  put(home, '.codeium/windsurf/mcp_config.json', JSON.stringify({ mcpServers: { windsurf: { command: ['uvx', 'server'] } } }));
  put(home, '.gemini/settings.json', JSON.stringify({ mcpServers: { gemini: { command: 'gemini-server' } } }));
  put(home, '.config/opencode/opencode.json', JSON.stringify({ mcp: { opencode: { command: ['opencode-server'] } } }));
  const previousHome = process.env.HOME;
  try {
    process.env.HOME = home;
    scanExternalMcp(); // A corrupt optional config is ignored.
    put(home, '.cursor/mcp.json', JSON.stringify({ mcpServers: { cursor: { url: 'https://cursor.test/mcp' } } }));
    const apps = scanExternalMcp();
    assert.deepEqual(apps.map((app) => `${app.from}/${app.name}`).sort(), [
      'Claude Code · demo/project', 'Claude Code/user', 'Claude Desktop/desktop', 'Codex/cli', 'Codex/shared', 'Cursor/cursor', 'Gemini CLI/gemini', 'Windsurf/windsurf', 'opencode/opencode',
    ].sort());
    assert.equal(apps.filter((app) => app.name === 'shared').length, 1);
    assert.ok(apps.some((app) => app.from === 'Claude Code · demo' && app.name === 'project'));
    assert.ok(apps.some((app) => app.from === 'opencode' && app.template === 'mcp-stdio'));
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});

test('scanExternalMcp uses its explicit home and maskedApp masks values but preserves empty fields', () => {
  const home = temp();
  put(home, '.claude.json', JSON.stringify({ mcpServers: { a: { command: 'node', env: { TOKEN: 'secret', EMPTY: '' } } } }));
  const [app] = scanExternalMcp(home);
  assert.deepEqual(maskedApp(app).config.env, { TOKEN: 'sec…', EMPTY: '' });
  assert.deepEqual(maskedApp({ name: 'bare', config: {} }), { name: 'bare', config: {} });
  const http = toApp('web', { url: 'https://example.test', headers: { Authorization: 'Bearer secret', Empty: '' } }, 'test');
  assert.deepEqual(maskedApp(http).config.headers, { Authorization: 'Bea…', Empty: '' });
});
