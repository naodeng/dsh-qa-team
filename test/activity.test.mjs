import assert from 'node:assert/strict';
import test from 'node:test';

const { clipLine, createActivity, scrub, summarizeCall } = await import('../lib/activity.mjs');

test('a tool call reads as what it works on: a command, a file, a search, a page, the bot work goes to', () => {
  assert.deepEqual(summarizeCall('bash', JSON.stringify({ command: 'cd app\nnpm test -- --watch=false' })), { tool: 'bash', detail: 'cd app' });
  assert.deepEqual(summarizeCall('bash', { command: '\n  npm test  ' }), { tool: 'bash', detail: 'npm test' });
  assert.deepEqual(summarizeCall('read', { path: '/Users/me/src/app.ts' }), { tool: 'read', detail: 'app.ts' });
  assert.deepEqual(summarizeCall('edit', { file_path: 'C:\\work\\notes.md' }), { tool: 'edit', detail: 'notes.md' });
  assert.deepEqual(summarizeCall('web_search', { query: 'parks for kids in Beijing' }), { tool: 'web_search', detail: 'parks for kids in Beijing' });
  assert.deepEqual(summarizeCall('web_fetch', { url: 'https://example.com/a/b?token=1#x' }), { tool: 'web_fetch', detail: 'example.com/a/b' });
  assert.deepEqual(summarizeCall('mcp__tavily__tavily_search', { query: 'q' }), { tool: 'mcp__tavily__tavily_search', detail: 'q' });
  assert.deepEqual(summarizeCall('bot_send_message', { to: 'Forge', text: 'Build it' }, { handleOf: (ref) => (ref === 'Forge' ? '@forge' : '') }), { tool: 'bot_send_message', detail: '@forge' });
  assert.deepEqual(summarizeCall('bot_send_message', { to: 'scout', text: 'x' }), { tool: 'bot_send_message', detail: '@scout' });
  assert.deepEqual(summarizeCall('bot_send_message', { status: 'done', text: 'All done' }), { tool: 'bot_send_message' });
  // Tools the panel does not know show by name only: their arguments may hold anything.
  assert.deepEqual(summarizeCall('ask_user_question', { questions: [{ question: 'Blue or green?' }] }), { tool: 'ask_user_question' });
  assert.deepEqual(summarizeCall('some_mcp_tool', { password: 'hunter2', text: 'x' }), { tool: 'some_mcp_tool' });
  assert.deepEqual(summarizeCall('generate_image', { prompt: 'a fox' }), { tool: 'generate_image' });
  // Long ones are clipped.
  const long = summarizeCall('bash', { command: `echo ${'x'.repeat(200)}` });
  assert.equal([...long.detail].length, 80);
  assert.ok(long.detail.endsWith('…'));
  assert.equal(clipLine('a\n  b\tc'), 'a b c');
});

test('tool summaries cover supported aliases, fallbacks, invalid URLs and empty inputs', () => {
  assert.deepEqual(summarizeCall(null, null), { tool: 'tool' });
  assert.deepEqual(summarizeCall('bash', 'null'), { tool: 'bash' });
  assert.deepEqual(summarizeCall('', {}), { tool: 'tool' });
  assert.deepEqual(summarizeCall('exec', { cmd: '  pwd\nls' }), { tool: 'exec', detail: 'pwd' });
  assert.deepEqual(summarizeCall('bash', { command: '  ' }), { tool: 'bash' });
  assert.deepEqual(summarizeCall('mcp__files__create_file', { target: '/tmp/a.txt' }), { tool: 'mcp__files__create_file', detail: 'a.txt' });
  assert.deepEqual(summarizeCall('read', {}), { tool: 'read' });
  assert.deepEqual(summarizeCall('grep', { glob: '*.mjs' }), { tool: 'grep', detail: '*.mjs' });
  assert.deepEqual(summarizeCall('search', { queries: ['first', 1, 'second'] }), { tool: 'search', detail: 'first · second' });
  assert.deepEqual(summarizeCall('search', { queries: [] }), { tool: 'search' });
  assert.deepEqual(summarizeCall('search', {}), { tool: 'search' });
  assert.deepEqual(summarizeCall('fetch', { url: 'not a URL' }), { tool: 'fetch', detail: 'not a URL' });
  assert.deepEqual(summarizeCall('open_url', { url: 'https://example.com/' }), { tool: 'open_url', detail: 'example.com' });
  assert.deepEqual(summarizeCall('bot_send_message', { to: '@already' }), { tool: 'bot_send_message', detail: '@already' });
  assert.deepEqual(summarizeCall('bot_send_message', { ticket: 'task/abc' }), { tool: 'bot_send_message', detail: '#abc' });
  assert.deepEqual(summarizeCall('load_skill', { skill: 'webapp-testing' }), { tool: 'load_skill', detail: 'webapp-testing' });
  assert.deepEqual(summarizeCall('memory_search', { q: 'billing' }), { tool: 'memory_search', detail: 'billing' });
  assert.deepEqual(summarizeCall('bot_recall', { ref: 'ticket/abc' }), { tool: 'bot_recall', detail: 'ticket/abc' });
  assert.deepEqual(summarizeCall('task', { title: 'Review it' }), { tool: 'task', detail: 'Review it' });
  assert.deepEqual(summarizeCall('tool', { x: 1 }), { tool: 'tool' });
  assert.equal(clipLine('   '), '');
  assert.equal(clipLine(null), '');
  assert.equal(scrub(null), '');
});

test('secrets never reach a summary: tokens the plugin knows, key shapes, and anything named like a key', () => {
  const s = (cmd, secrets) => summarizeCall('bash', { command: cmd }, { secrets }).detail;
  assert.equal(s('OPENAI_API_KEY=sk-12345678901234567890 npm test'), 'OPENAI_API_KEY=<redacted> npm test');
  assert.equal(s('curl -H "Authorization: Bearer abc.def.ghi" https://x.y'), 'curl -H "Authorization: <redacted> <redacted>" https://x.y');
  assert.equal(s('gh auth login --token abc123def'), 'gh auth login --token <redacted>');
  assert.equal(s('git push https://kada:p4ssw0rd@github.com/x/y'), 'git push https://kada:<redacted>@github.com/x/y');
  assert.equal(s('echo ghp_abcdefghijklmnop1234'), 'echo <redacted>');
  assert.equal(s('notify --chat 42 MYTELEGRAMSECRET', ['MYTELEGRAMSECRET']), 'notify --chat 42 <token>');
  // Ordinary words stay.
  assert.equal(s('git log --author kada'), 'git log --author kada');
  assert.equal(scrub('npm test'), 'npm test');
});

test('activity follows a turn: thinking, a tool with its summary, thinking again, the step count, and nothing once it ends', () => {
  let now = 1000;
  const a = createActivity({ now: () => now });
  const ev = (type, data = {}) => a.note('s1', { type, data });
  assert.equal(a.get('s1'), undefined);
  ev('turn/start', { turn: 1 });
  ev('step/start', { turn: 1, step: 1 });
  assert.deepEqual(a.get('s1'), { kind: 'thinking', startedAt: 1000, stepAt: 1000, steps: 1 });
  now = 3000;
  ev('tool/call', { callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) });
  // The assistant message names the same call: it is not counted twice.
  ev('assistant/message', { message: { content: [{ type: 'tool-call', id: 'c1', name: 'bash', argsRaw: '{"command":"npm test"}' }] } });
  assert.deepEqual(a.get('s1'), { kind: 'tool', tool: 'bash', detail: 'npm test', startedAt: 1000, stepAt: 3000, steps: 1 });
  now = 9000;
  ev('tool/result', { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'SECRET OUTPUT' }] } });
  assert.deepEqual(a.get('s1'), { kind: 'thinking', startedAt: 1000, stepAt: 9000, steps: 1 });
  assert.doesNotMatch(JSON.stringify(a.get('s1')), /SECRET OUTPUT/);
  ev('step/start', { turn: 1, step: 2 });
  ev('tool/call', { callId: 'c2', name: 'read', arguments: '{"path":"/a/b/c.md"}' });
  ev('tool/call', { callId: 'c3', name: 'web_search', arguments: '{"query":"cats"}' });
  assert.equal(a.get('s1').detail, 'cats', 'the latest call shows');
  ev('tool/result', { message: { toolCallId: 'c3' } });
  assert.equal(a.get('s1').detail, 'c.md', 'then the one still running');
  ev('tool/result', { message: { toolCallId: 'c2' } });
  ev('step/start', { turn: 1, step: 3 });
  now = 12000;
  ev('assistant/message', { message: { content: [{ type: 'text', text: 'Here you go.' }] } });
  assert.deepEqual(a.get('s1'), { kind: 'writing', startedAt: 1000, stepAt: 12000, steps: 3 });
  assert.deepEqual(a.sessions(), ['s1']);
  ev('turn/end', { turn: 1, reason: { kind: 'completed' } });
  assert.equal(a.get('s1'), undefined);
  // A turn this process joined midway (no turn/start), counted by its assistant messages; an idle Agent clears it.
  a.note('s2', { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', name: 'bot_send_message', argsRaw: '{"to":"@forge","text":"x"}' }] } } });
  assert.deepEqual(a.get('s2'), { kind: 'tool', tool: 'bot_send_message', detail: '@forge', startedAt: 12000, stepAt: 12000, steps: 1 });
  a.clear('s2');
  assert.equal(a.get('s2'), undefined);
});

test('activity ignores malformed events and unwinds calls by explicit id or oldest pending call', () => {
  let now = 10;
  const a = createActivity({ now: () => now });
  assert.equal(a.note('', { type: 'turn/start' }), false);
  assert.equal(a.note('s', null), false);
  assert.equal(a.note('s', { type: 'unknown', data: {} }), false);
  assert.equal(a.note('s', { type: 'tool/result' }), false);
  assert.equal(a.note('missing', { type: 'turn/end' }), false);
  assert.equal(a.note('s', { type: 'turn/start' }), true);
  assert.equal(a.get(''), undefined);
  assert.equal(a.get('not-running'), undefined);
  a.note('s', { type: 'tool/call', data: { callId: 'one', name: 'read', arguments: { path: 'one.md' } } });
  now = 20;
  a.note('s', { type: 'tool/call', data: { callId: 'two', name: 'write', arguments: { path: 'two.md' } } });
  a.note('s', { type: 'tool/result', data: { callId: 'unknown' } });
  assert.equal(a.get('s').detail, 'two.md');
  a.note('s', { type: 'tool/result', data: {} });
  assert.equal(a.get('s').kind, 'thinking');
  a.note('s', { type: 'user/message', data: {} });
  assert.equal(a.get('s').kind, 'thinking');
  a.note('s', { type: 'tool/call', data: { name: 'ask_user_question', arguments: {} } });
  assert.equal(a.get('s').detail, undefined);
  assert.equal(a.clear('s'), true);
  assert.equal(a.clear('s'), false);
});

test('activity reads older assistant call shapes, marks prose as writing and uses default options', () => {
  const a = createActivity();
  assert.equal(a.note('s', { type: 'assistant/message', data: { message: { content: [
    { type: 'tool-call', toolCallId: 'fallback-id', toolName: 'run_command', arguments: '{"cmd":"echo hi"}' },
    { type: 'tool-call', callId: 'last-id', toolName: 'bot_send_message', args: { ticket: 'ticket/t-1' } },
    { type: 'tool-call', toolName: 'bot_send_message', input: { ticket: 'ticket/t-1' } },
  ] } } }), true);
  assert.deepEqual(a.get('s'), { kind: 'tool', tool: 'bot_send_message', detail: '#t-1', startedAt: a.get('s').startedAt, stepAt: a.get('s').startedAt, steps: 1 });
  a.note('s', { type: 'tool/result', data: { toolCallId: 'fallback-id' } });
  a.note('s', { type: 'tool/result', data: { message: { toolCallId: 'last-id' } } });
  a.note('s', { type: 'tool/result', data: {} });
  a.note('s', { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } });
  assert.equal(a.get('s').kind, 'writing');
  a.note('s', { type: 'user/message', data: {} });
  assert.equal(a.get('s').kind, 'thinking');
  a.note('s', { type: 'assistant/message', data: { message: { content: 'not an array' } } });
  assert.equal(a.get('s').kind, 'thinking');
  a.note('s', { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '  ' }] } } });
  assert.equal(a.get('s').kind, 'thinking');
  a.note('s', { type: 'assistant/message', data: { message: { content: [{ type: 'text' }] } } });
  assert.equal(a.get('s').kind, 'thinking');
  a.note('s', { type: 'assistant/message', data: { message: { content: [{ type: 'image', text: 'ignored' }] } } });
  assert.equal(a.get('s').kind, 'thinking');
});

test('tool summaries receive live secret values and recipient labels from activity options', () => {
  const a = createActivity({ secrets: () => ['TOPSECRET'], handleOf: (ref) => (ref === 'Juno' ? '@juno' : '') });
  a.note('s', { type: 'tool/call', data: { name: 'bash', arguments: { command: 'echo TOPSECRET' } } });
  assert.equal(a.get('s').detail, 'echo <token>');
  a.note('s', { type: 'step/start' });
  a.note('s', { type: 'tool/call', data: { name: 'bot_send_message', arguments: { to: 'Juno' } } });
  assert.equal(a.get('s').detail, '@juno');
});
