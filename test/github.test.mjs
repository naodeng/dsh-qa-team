import assert from 'node:assert/strict';
import test from 'node:test';

import { MARKER, TOKEN_REJECTED, VOUCHED, apiBaseOf, cleanRepo, createConnector, kind, repoParts, repoUrl, reposOf } from '../lib/channels/github.mjs';

const T0 = Date.parse('2026-11-19T10:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const res = (status, body, headers = {}) => ({ status, ok: status < 300, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, json: async () => body });

/** A GitHub REST stand-in: answers by path; records every call. `issues` and `comments` per repo. */
function fakeGitHub({ user = { id: 9, login: 'acme-bots', name: 'Acme bots' }, repos = ['acme/site'], collaborators = ['kada'], token = 'ghp_good' } = {}) {
  const calls = [];
  const state = { issues: {}, comments: {}, events: {}, posted: [], etags: 0 };
  const api = {
    calls,
    state,
    fetchImpl: async (url, init) => {
      const u = new URL(url);
      const path = u.pathname.replace(/^\//, '');
      const call = { method: init.method, path, query: Object.fromEntries(u.searchParams), headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined };
      calls.push(call);
      if (init.headers.authorization !== `Bearer ${token}`) return res(401, { message: 'Bad credentials' });
      if (path === 'user') return res(200, user);
      let m = /^repos\/([^/]+\/[^/]+)$/.exec(path);
      if (m) return repos.includes(m[1]) ? res(200, { full_name: m[1] }) : res(404, { message: 'Not Found' });
      m = /^repos\/([^/]+\/[^/]+)\/collaborators\/([^/]+)$/.exec(path);
      if (m) return collaborators.includes(m[2]) ? res(204, null) : res(404, { message: 'Not a collaborator' });
      m = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/events$/.exec(path);
      if (m) return res(200, state.events[`${m[1]}#${m[2]}`] ?? []);
      m = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/.exec(path);
      if (m && init.method === 'POST') {
        state.posted.push({ repo: m[1], number: Number(m[2]), body: call.body.body });
        return res(201, { id: 5000 + state.posted.length });
      }
      m = /^repos\/([^/]+\/[^/]+)\/issues\/comments$/.exec(path);
      if (m) {
        const since = Date.parse(call.query.since);
        const list = (state.comments[m[1]] ?? []).filter((c) => Date.parse(c.updated_at) >= since);
        const etag = `"c${list.map((c) => c.id).join('-')}"`;
        if (init.headers['if-none-match'] === etag) return res(304, null);
        return res(200, list, { etag });
      }
      m = /^repos\/([^/]+\/[^/]+)\/issues$/.exec(path);
      if (m) {
        const since = Date.parse(call.query.since);
        const list = (state.issues[m[1]] ?? []).filter((i) => Date.parse(i.updated_at) >= since && i.labels.some((l) => l.name === call.query.labels));
        const etag = `"i${list.map((i) => `${i.number}@${i.updated_at}`).join('-')}"`;
        if (init.headers['if-none-match'] === etag) return res(304, null);
        return res(200, list, { etag });
      }
      return res(404, { message: 'Not Found' });
    },
  };
  return api;
}
const issue = (number, over = {}) => ({ id: 1000 + number, number, title: `Issue ${number}`, body: `Body of ${number}`, html_url: `https://github.com/acme/site/issues/${number}`, user: { login: 'kada' }, author_association: 'OWNER', labels: [{ name: 'bots' }], updated_at: iso(T0 + 60_000), ...over });
const comment = (id, number, over = {}) => ({ id, body: `Comment ${id}`, user: { login: 'kada' }, author_association: 'OWNER', issue_url: `https://api.github.com/repos/acme/site/issues/${number}`, created_at: iso(T0 + 120_000), updated_at: iso(T0 + 120_000), ...over });

function connector(api, { now: start = T0, memoStart = {}, ...extra } = {}) {
  const seen = { messages: [], statuses: [], memo: memoStart };
  let clock = start;
  const c = createConnector({
    token: 'ghp_good',
    values: { repos: 'acme/site', label: 'bots' },
    fetchImpl: api.fetchImpl,
    apiBase: 'https://api.github.test/',
    onMessage: (m) => seen.messages.push(m),
    onStatus: (s) => seen.statuses.push(s),
    log: () => {},
    memo: { read: () => JSON.parse(JSON.stringify(seen.memo)), write: (m) => (seen.memo = JSON.parse(JSON.stringify(m))) },
    now: () => clock,
    loop: false,
    ...extra,
  });
  return { c, seen, tick: (ms) => (clock += ms) };
}

test('module contract: kind, vouching, the marker; repositories from text', () => {
  assert.equal(kind, 'github');
  assert.equal(VOUCHED, true);
  assert.equal(MARKER, '<!-- dsh-bots -->');
  assert.deepEqual(reposOf(' acme/site, https://github.com/acme/api.git\nnot a repo, acme/site '), ['acme/site', 'acme/api']);
});

test('repository helpers handle absent and malformed values', () => {
  assert.equal(cleanRepo(null), '');
  assert.equal(cleanRepo('   '), '');
  assert.deepEqual(repoParts(null), { host: '', path: '' });
  assert.deepEqual(repoParts('acme/site'), { host: '', path: 'acme/site' });
  assert.deepEqual(repoParts('ghe.corp/acme/site'), { host: 'ghe.corp', path: 'acme/site' });
  assert.deepEqual(reposOf(null), []);
  assert.equal(apiBaseOf(null), 'https://api.github.com/');
});

test('a repository on github.com is owner/repo; on GitHub Enterprise it keeps its server', () => {
  const cases = {
    'acme/site': 'acme/site',
    'https://github.com/acme/site.git': 'acme/site',
    'https://www.github.com/acme/site/issues/12': 'acme/site',
    'git@github.com:acme/site.git': 'acme/site',
    'https://GHE.Corp.example/acme/site': 'ghe.corp.example/acme/site',
    'https://ghe.corp.example:8443/acme/site/tree/main?x=1': 'ghe.corp.example:8443/acme/site',
    'ghe.corp.example/acme/site': 'ghe.corp.example/acme/site',
    'git@ghe.corp.example:acme/site.git': 'ghe.corp.example/acme/site',
    'ssh://git@ghe.corp.example:2222/acme/site.git': 'ghe.corp.example/acme/site',
    'https://octo.ghe.com/acme/site': 'octo.ghe.com/acme/site',
    'acme/site/extra': '',
    'acme': '',
    'not a repo': '',
    'https://ghe.corp.example/acme': '',
    'https://bad_host/acme/site': '',
    '../site': '',
  };
  Object.assign(cases, { 'https://ghe/acme/site': '', 'git@ghe:acme/site.git': '', 'https://ghe:8443/acme/site': 'ghe:8443/acme/site' });
  for (const [text, want] of Object.entries(cases)) {
    assert.equal(cleanRepo(text), want, text);
    // What is kept reads back the same (projects and channels clean it again at every load).
    if (want) assert.equal(cleanRepo(want), want, `again: ${want}`);
  }
  assert.equal(apiBaseOf(''), 'https://api.github.com/');
  assert.equal(apiBaseOf('ghe.corp.example'), 'https://ghe.corp.example/api/v3/');
  assert.equal(apiBaseOf('octo.ghe.com'), 'https://api.octo.ghe.com/');
  assert.equal(repoUrl('acme/site'), 'https://github.com/acme/site');
  assert.equal(repoUrl('ghe.corp.example/acme/site'), 'https://ghe.corp.example/acme/site');
  assert.deepEqual(reposOf('https://ghe.corp.example/acme/site, ghe.corp.example/acme/api, GHE.corp.example/acme/site'), ['ghe.corp.example/acme/site', 'ghe.corp.example/acme/api']);
});

test('a channel on GitHub Enterprise talks to its server and names its repositories with it', async () => {
  const api = fakeGitHub();
  const { c, seen } = connector(api, { values: { repos: 'https://ghe.corp.example/acme/site', label: 'bots' } });
  await c.start();
  // The API is asked for owner/repo; the server is in the address (next test).
  assert.ok(api.calls.every((x) => x.path === 'user' || x.path.startsWith('repos/acme/site')));
  assert.deepEqual(seen.memo.repos['ghe.corp.example/acme/site'], { since: iso(T0), comments: iso(T0), lastComment: 0, issues: [] });
  api.state.issues['acme/site'] = [issue(12, { html_url: 'https://ghe.corp.example/acme/site/issues/12' })];
  await c.pollNow();
  assert.deepEqual([seen.messages[0].chatId, seen.messages[0].chatTitle, seen.messages[0].issue.repo], ['ghe.corp.example/acme/site', 'ghe.corp.example/acme/site', 'ghe.corp.example/acme/site']);
  await c.send('ghe.corp.example/acme/site', 'On it.', { threadId: '12' });
  assert.deepEqual(api.state.posted.map((x) => [x.repo, x.number]), [['acme/site', 12]]);
  await assert.rejects(c.send('acme/site', 'Wrong server.', { threadId: '12' }), /not on the GitHub server this app watches/);
});

test('a GitHub Enterprise channel calls the server\'s /api/v3; one channel watches one server', async () => {
  const urls = [];
  const api = fakeGitHub();
  const fetchImpl = (url, init) => {
    urls.push(url);
    const u = new URL(url);
    return api.fetchImpl(`https://api.github.test/${u.pathname.replace(/^\/api\/v3\//, '').replace(/^\//, '')}${u.search}`, init);
  };
  const { c } = connector(api, { apiBase: undefined, fetchImpl, values: { repos: 'https://ghe.corp.example/acme/site' } });
  await c.start();
  assert.ok(urls.length > 0 && urls.every((u) => u.startsWith('https://ghe.corp.example/api/v3/')), urls.join(' '));
  const mixed = connector(api, { apiBase: undefined, fetchImpl, values: { repos: 'acme/site, https://ghe.corp.example/acme/site' } });
  await assert.rejects(mixed.c.start(), (e) => e.fatal === true && /one GitHub server.*github\.com and ghe\.corp\.example/.test(e.message));
});

test('start checks the token and every repository, and looks from now on', async () => {
  const api = fakeGitHub();
  const { c, seen } = connector(api);
  assert.deepEqual(await c.start(), { id: '9', username: 'acme-bots', name: 'Acme bots' });
  assert.deepEqual(seen.memo.repos['acme/site'], { since: iso(T0), comments: iso(T0), lastComment: 0, issues: [] });
  const bad = connector(fakeGitHub({ token: 'other' }));
  await assert.rejects(bad.c.start(), (e) => e.message === TOKEN_REJECTED && e.fatal === true);
  const hidden = connector(fakeGitHub({ repos: [] }));
  await assert.rejects(hidden.c.start(), /this token cannot see acme\/site/);
  const none = connector(api, { values: { repos: 'nope' } });
  await assert.rejects(none.c.start(), /name the repositories to watch/);
});

test('REST errors preserve server messages, HTTP fallbacks and rate-limit waits', async () => {
  for (const [status, body, headers, wait] of [
    [403, { message: 'secondary limit' }, { 'retry-after': '120' }, 120_000],
    [429, { message: 'primary limit' }, { 'x-ratelimit-reset': String(Math.ceil((T0 + 300_000) / 1000)) }, 300_000],
    [429, { message: 'too long' }, { 'retry-after': '3600' }, 900_000],
    [403, {}, {}, 60_000],
  ]) {
    const api = fakeGitHub();
    const normal = api.fetchImpl;
    const fetchImpl = async (url, init) => new URL(url).pathname.endsWith('/issues')
      ? res(status, body, headers)
      : normal(url, init);
    const { c } = connector(api, { fetchImpl });
    await c.start();
    await assert.rejects(c.pollNow(), (error) => error.status === status && error.wait === wait && error.message === `GitHub: ${body.message ?? `HTTP ${status}`}`);
  }

  const api = fakeGitHub();
  const normal = api.fetchImpl;
  const fetchImpl = async (url, init) => new URL(url).pathname.endsWith('/issues')
    ? { status: 500, headers: { get: () => null }, json: async () => { throw new Error('invalid JSON'); } }
    : normal(url, init);
  const { c } = connector(api, { fetchImpl });
  await c.start();
  await assert.rejects(c.pollNow(), /GitHub: HTTP 500/);
});

test('start and persistence validate missing values and preserve cursors on write failure', async () => {
  const logs = [];
  const api = fakeGitHub();
  const { c } = connector(api, {
    memo: { read: () => null, write: () => { throw 'disk full'; } },
    log: (line) => logs.push(line),
  });
  await c.start();
  assert.ok(logs.some((line) => /could not keep the cursors: disk full/.test(line)));
  await c.typing('acme/site');
  await c.stop();
  await assert.rejects(c.start(), /connector was stopped/);

  const noToken = createConnector({ values: { repos: 'acme/site' }, fetchImpl: api.fetchImpl, loop: false });
  await assert.rejects(noToken.start(), (error) => error.fatal === true && /no token/.test(error.message));

  const normal = api.fetchImpl;
  const fetchImpl = async (url, init) => new URL(url).pathname === '/user'
    ? res(200, null)
    : normal(url, init);
  const sparse = connector(api, { fetchImpl, values: { repos: 'acme/site' } });
  assert.deepEqual(await sparse.c.start(), { id: '', username: '', name: '' });
});

test('repository validation propagates non-not-found server errors', async () => {
  const api = fakeGitHub();
  const normal = api.fetchImpl;
  const fetchImpl = async (url, init) => new URL(url).pathname === '/repos/acme/site'
    ? res(500, { message: 'upstream unavailable' })
    : normal(url, init);
  const { c } = connector(api, { fetchImpl });
  await assert.rejects(c.start(), (error) => error.status === 500 && /upstream unavailable/.test(error.message));
});

test('send handles empty text and a successful response without a comment id', async () => {
  const api = fakeGitHub();
  const normal = api.fetchImpl;
  let postedBody;
  const fetchImpl = async (url, init) => {
    if (init.method === 'POST') {
      postedBody = JSON.parse(init.body);
      return res(201, {});
    }
    return normal(url, init);
  };
  const { c } = connector(api, { fetchImpl });
  await c.start();
  assert.deepEqual(await c.send('acme/site', null, { threadId: '12' }), { ids: [] });
  assert.equal(postedBody.body, `\n\n${MARKER}`);
  await assert.rejects(c.send('acme/site', 'x', { threadId: 0 }), /needs the repository and the issue number/);
});

test('the background loop polls successfully, waits through rate limits and stops on fatal errors', async () => {
  const api = fakeGitHub();
  const normal = api.fetchImpl;
  let rateLimited = false;
  const fetchImpl = async (url, init) => rateLimited && new URL(url).pathname.endsWith('/issues')
    ? res(403, { message: 'secondary limit' })
    : normal(url, init);
  const sleepers = [];
  let wakePoll;
  const sleep = (ms, signal) => {
    if (sleepers.length === 0) return new Promise((resolve) => { wakePoll = resolve; sleepers.push(ms); });
    if (sleepers.length === 1) { sleepers.push(ms); return Promise.resolve(); }
    sleepers.push(ms);
    return new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
  };
  const { c, seen } = connector(api, { fetchImpl, loop: true, sleep });
  await c.start();
  rateLimited = true;
  wakePoll();
  for (let i = 0; i < 20 && !seen.statuses.some((status) => status.detail?.includes('secondary limit')); i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sleepers, [60_000, 60_000, 60_000]);
  assert.ok(seen.statuses.some((status) => /secondary limit; trying again/.test(status.detail)));
  await c.stop();

  const fatalApi = fakeGitHub();
  const fatalNormal = fatalApi.fetchImpl;
  let failPoll = false;
  const fatalFetch = async (url, init) => failPoll && new URL(url).pathname.endsWith('/issues')
    ? res(401, { message: 'Bad credentials' })
    : fatalNormal(url, init);
  let wakeFatal;
  const fatalSleep = (ms, signal) => new Promise((resolve) => {
    if (!wakeFatal) wakeFatal = resolve;
    else signal.addEventListener('abort', resolve, { once: true });
  });
  const fatal = connector(fatalApi, { fetchImpl: fatalFetch, loop: true, sleep: fatalSleep });
  await fatal.c.start();
  failPoll = true;
  wakeFatal();
  for (let i = 0; i < 20 && !fatal.seen.statuses.some((status) => status.fatal); i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(fatal.seen.statuses.some((status) => status.fatal && /rejected the token/.test(status.detail)));
  await fatal.c.stop();
});

test('the background loop marks a successful poll connected', async () => {
  const api = fakeGitHub();
  let wakePoll;
  const sleep = (ms, signal) => new Promise((resolve) => {
    if (!wakePoll) wakePoll = resolve;
    else signal.addEventListener('abort', resolve, { once: true });
  });
  const { c, seen } = connector(api, { loop: true, sleep });
  await c.start();
  wakePoll();
  for (let i = 0; i < 20 && !seen.statuses.some((status) => status.state === 'connected'); i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(seen.statuses.some((status) => status.state === 'connected'));
  await c.stop();
});

test('the background loop reports thrown strings and stops when shutdown races a poll', async () => {
  const api = fakeGitHub();
  api.state.issues['acme/site'] = [issue(12)];
  let wakePoll;
  const sleep = (ms, signal) => new Promise((resolve) => {
    if (!wakePoll) wakePoll = resolve;
    else signal.addEventListener('abort', resolve, { once: true });
  });
  const { c, seen } = connector(api, { loop: true, sleep, onMessage: () => { throw 'listener offline'; } });
  await c.start();
  wakePoll();
  for (let i = 0; i < 20 && !seen.statuses.some((status) => status.state === 'error'); i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(seen.statuses.some((status) => status.detail === 'listener offline; trying again'));
  await c.stop();

  const delayedApi = fakeGitHub();
  let wakeDelayedPoll;
  let rejectIssue;
  const delayedSleep = (ms, signal) => new Promise((resolve) => {
    if (!wakeDelayedPoll) wakeDelayedPoll = resolve;
    else signal.addEventListener('abort', resolve, { once: true });
  });
  const normal = delayedApi.fetchImpl;
  const fetchImpl = async (url, init) => new URL(url).pathname.endsWith('/issues')
    ? new Promise((_, reject) => { rejectIssue = reject; })
    : normal(url, init);
  const delayed = connector(delayedApi, { fetchImpl, loop: true, sleep: delayedSleep });
  await delayed.c.start();
  wakeDelayedPoll();
  for (let i = 0; i < 20 && typeof rejectIssue !== 'function'; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof rejectIssue, 'function');
  const stopping = delayed.c.stop();
  rejectIssue(new Error('network ended during stop'));
  await stopping;
  const calls = delayedApi.calls.length;
  await delayed.c.pollNow();
  assert.equal(delayedApi.calls.length, calls);
});

test('default fetch, clock and abortable timer sleep work without injected adapters', async () => {
  const api = fakeGitHub();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = api.fetchImpl;
  try {
    const c = createConnector({ token: 'ghp_good', values: { repos: 'acme/site' }, apiBase: 'https://api.github.test/', loop: true, pollMs: 60_000 });
    await c.start();
    await c.stop();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a labelled issue arrives once, trusted by its author or by who labelled it; others arrive untrusted', async () => {
  const api = fakeGitHub();
  const { c, seen } = connector(api);
  await c.start();
  api.state.issues['acme/site'] = [
    issue(12),
    // A stranger's issue a collaborator labelled.
    issue(13, { user: { login: 'stranger' }, author_association: 'NONE' }),
    // A stranger's issue an issue form labelled.
    issue(14, { user: { login: 'drive-by' }, author_association: 'NONE' }),
    // Pull requests are left out.
    issue(15, { pull_request: {} }),
  ];
  api.state.events['acme/site#13'] = [{ event: 'labeled', label: { name: 'bots' }, actor: { login: 'kada' } }];
  api.state.events['acme/site#14'] = [{ event: 'labeled', label: { name: 'bots' }, actor: { login: 'drive-by' } }];
  await c.pollNow();
  assert.deepEqual(
    seen.messages.map((m) => [m.threadId, m.userId, m.trusted, m.messageId]),
    [
      ['12', 'kada', true, 'i1012'],
      ['13', 'kada', true, 'i1013'],
      ['14', 'drive-by', false, 'i1014'],
    ],
  );
  assert.deepEqual(seen.messages[0].issue, { repo: 'acme/site', number: 12, title: 'Issue 12', body: 'Body of 12', url: 'https://github.com/acme/site/issues/12', author: 'kada' });
  assert.equal(seen.messages[0].text, '#12 Issue 12\n\nBody of 12');
  assert.equal(seen.messages[1].issue.labeledBy, 'kada');
  // A long issue reaches the bot cut, with its address; the card keeps the whole body.
  api.state.issues['acme/site'].push(issue(16, { body: 'x'.repeat(9000), updated_at: iso(T0 + 90_000) }));
  await c.pollNow();
  const long = seen.messages.at(-1);
  assert.equal(long.issue.body.length, 9000);
  assert.match(long.text, /\n\n\[… cut here; the whole of it: https:\/\/github\.com\/acme\/site\/issues\/16\]$/);
  assert.ok(long.text.length < 8100);
  seen.messages.pop();
  // The next polls: nothing new (the same issues); once the cursor rests, an unchanged answer is a 304 on its ETag.
  await c.pollNow();
  await c.pollNow();
  assert.equal(seen.messages.length, 3);
  assert.ok(api.calls.some((x) => x.path === 'repos/acme/site/issues' && x.headers['if-none-match']));
  assert.deepEqual(seen.memo.repos['acme/site'].issues, [12, 13, 14, 16]);
  assert.equal(seen.memo.repos['acme/site'].since, iso(T0 + 90_000));
});

test('issue polling filters the bot, caps issue memory and handles incomplete labels and fields', async () => {
  const api = fakeGitHub();
  const oldIssues = Array.from({ length: 1000 }, (_, i) => i + 1);
  const normal = api.fetchImpl;
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/issues/1009/events')) return res(500, { message: 'events unavailable' });
    if (path.endsWith('/issues/1013/events')) return res(200, { unexpected: true });
    if (path.endsWith('/collaborators/error-collab')) return res(500, { message: 'collaborator lookup unavailable' });
    return normal(url, init);
  };
  const { c, seen } = connector(api, { fetchImpl, memoStart: { repos: { 'acme/site': { since: iso(T0), comments: iso(T0), lastComment: 0, issues: oldIssues } } } });
  await c.start();
  api.state.issues['acme/site'] = [
    issue(1001, { id: null, title: null, body: null, html_url: '', user: { login: 'stranger' }, author_association: 'NONE' }),
    issue(1002, { user: { login: 'stranger-two' }, author_association: 'NONE' }),
    issue(1003, { user: { login: 'drive-by' }, author_association: 'NONE' }),
    issue(1004, { user: { login: 'acme-bots' } }),
    issue(1005, { body: `A task\n${MARKER}`, user: { login: 'outsider' } }),
    issue(1006, { pull_request: {} }),
    issue(0),
    issue(1001, { title: 'duplicate issue in the same response' }),
    issue(1007, { user: { login: 'fallback' }, author_association: 'NONE' }),
    issue(1008, { body: 'x'.repeat(9000), html_url: '' }),
    issue(1009, { user: { login: 'event-failure' }, author_association: 'NONE' }),
    issue(1010, { user: { login: 'visitor-one' }, author_association: 'NONE' }),
    issue(1011, { user: { login: 'visitor-two' }, author_association: 'NONE' }),
    issue(1012, { user: { login: 'visitor-three' }, author_association: 'NONE' }),
    issue(1013, { user: { login: 'no-label-events' }, author_association: 'NONE' }),
    issue(1014, { id: null, title: null, body: null, html_url: undefined, user: null, author_association: null }),
    issue(1015, { user: { login: 'member-author' }, author_association: null }),
  ];
  api.state.events['acme/site#1001'] = [
    { event: 'unlabeled', label: { name: 'bots' }, actor: { login: 'nobody' } },
    { event: 'labeled', label: { name: 'another-label' }, actor: { login: 'nobody' } },
    { event: 'labeled', label: { name: 'BOTS' }, actor: { login: 'kada' } },
  ];
  api.state.events['acme/site#1002'] = [{ event: 'labeled', label: { name: 'bots' }, actor: { login: 'kada' } }];
  api.state.events['acme/site#1003'] = [{ event: 'labeled', label: { name: 'bots' }, actor: { login: 'drive-by' } }];
  api.state.events['acme/site#1007'] = [{ event: 'labeled' }, { event: 'labeled', label: { name: 'bots' } }];
  api.state.events['acme/site#1010'] = [{ event: 'labeled', label: { name: 'bots' }, actor: { login: 'guest-collab' } }];
  api.state.events['acme/site#1011'] = [{ event: 'labeled', label: { name: 'bots' }, actor: { login: 'guest-collab' } }];
  api.state.events['acme/site#1012'] = [{ event: 'labeled', label: { name: 'bots' }, actor: { login: 'error-collab' } }];
  api.state.events['acme/site#1015'] = [{ event: 'labeled', label: { name: 'bots' }, actor: { login: 'kada' } }];

  await c.pollNow();
  assert.deepEqual(seen.messages.map((message) => [message.threadId, message.userId, message.trusted]), [
    ['1001', 'kada', true],
    ['1002', 'kada', true],
    ['1003', 'drive-by', false],
    ['1007', 'fallback', false],
    ['1008', 'kada', true],
    ['1009', 'event-failure', false],
    ['1010', 'visitor-one', false],
    ['1011', 'visitor-two', false],
    ['1012', 'visitor-three', false],
    ['1013', 'no-label-events', false],
    ['1014', '', false],
    ['1015', 'kada', true],
  ]);
  assert.equal(seen.messages[0].messageId, 'i1001');
  assert.deepEqual(seen.messages[0].issue, { repo: 'acme/site', number: 1001, title: '', body: '', url: '', author: 'stranger', labeledBy: 'kada' });
  assert.match(seen.messages[4].text, /whole of it: on GitHub/);
  assert.equal(seen.memo.repos['acme/site'].issues.length, 1000);
  assert.equal(seen.memo.repos['acme/site'].issues[0], 13);
  assert.equal(api.calls.filter((call) => call.path.endsWith('/collaborators/kada')).length, 1, 'the collaborator result is reused');
  assert.equal(api.calls.filter((call) => call.path.endsWith('/collaborators/guest-collab')).length, 1, 'a negative collaborator result is cached too');
});

test('comments on issues that arrived come through, never the bot\'s own; edited old ones do not come again', async () => {
  const api = fakeGitHub();
  const { c, seen } = connector(api);
  await c.start();
  api.state.issues['acme/site'] = [issue(12)];
  api.state.comments['acme/site'] = [
    comment(201, 12),
    comment(202, 12, { user: { login: 'acme-bots' } }),
    comment(203, 12, { user: { login: 'someone' }, body: `Done.\n\n${MARKER}` }),
    comment(204, 99),
    comment(205, 12, { user: { login: 'passer' }, author_association: 'NONE' }),
  ];
  await c.pollNow();
  assert.deepEqual(
    seen.messages.slice(1).map((m) => [m.messageId, m.userId, m.trusted, m.threadId, m.text]),
    [
      ['c201', 'kada', true, '12', 'Comment 201'],
      ['c205', 'passer', false, '12', 'Comment 205'],
    ],
  );
  // Comment 201 edited later: same id, not a new message.
  api.state.comments['acme/site'] = [comment(201, 12, { updated_at: iso(T0 + 300_000), body: 'Edited' })];
  await c.pollNow();
  assert.equal(seen.messages.length, 3);
  assert.equal(seen.memo.repos['acme/site'].lastComment, 205);
});

test('comment polling handles missing ids, malformed issue links and empty authors', async () => {
  const api = fakeGitHub();
  const { c, seen } = connector(api, { memoStart: { repos: { 'acme/site': { since: iso(T0), comments: iso(T0), lastComment: null, issues: [] } } } });
  await c.start();
  api.state.issues['acme/site'] = [issue(12)];
  api.state.comments['acme/site'] = [
    { body: 'missing id', issue_url: 'https://api.github.com/repos/acme/site/issues/12', updated_at: iso(T0 + 120_000) },
    comment(0, 12),
    comment(301, 12, { issue_url: 'not-an-issue-url' }),
    comment(302, 12, { user: null, body: null, author_association: 'COLLABORATOR' }),
    comment(303, 12, { author_association: 'NONE' }),
    comment(304, 99),
    comment(305, 12, { body: MARKER, user: { login: 'outsider' } }),
    comment(306, 12, { user: { login: 'acme-bots' } }),
    comment(307, 12, { issue_url: undefined }),
    comment(308, 12, { author_association: null }),
  ];
  await c.pollNow();
  assert.deepEqual(seen.messages.slice(1).map((message) => [message.messageId, message.userId, message.trusted, message.text]), [
    ['c302', '', true, ''],
    ['c303', 'kada', false, 'Comment 303'],
    ['c308', 'kada', false, 'Comment 308'],
  ]);
  assert.equal(seen.memo.repos['acme/site'].lastComment, 308);
  await c.stop();
});

test('non-array issue and comment responses are treated as empty pages', async () => {
  const api = fakeGitHub();
  const normal = api.fetchImpl;
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/issues/comments')) return res(200, { unexpected: true });
    if (path.endsWith('/issues')) return res(200, { unexpected: true });
    return normal(url, init);
  };
  const { c, seen } = connector(api, { fetchImpl, memoStart: { repos: { 'acme/site': { since: iso(T0), comments: iso(T0), lastComment: 0, issues: [12] } } } });
  await c.start();
  await c.pollNow();
  assert.deepEqual(seen.messages, []);
  await c.stop();
});

test('empty and absent update cursors advance without losing the latest known timestamp', async () => {
  const api = fakeGitHub();
  const normal = api.fetchImpl;
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/issues/comments')) return res(200, []);
    if (path.endsWith('/issues')) return res(200, [
      issue(12, { updated_at: iso(T0 + 60_000) }),
      issue(13, { updated_at: null }),
    ]);
    return normal(url, init);
  };
  const { c, seen } = connector(api, {
    fetchImpl,
    memoStart: { repos: { 'acme/site': { since: '', comments: '', lastComment: null, issues: [] } } },
  });
  await c.start();
  await c.pollNow();
  assert.equal(seen.memo.repos['acme/site'].since, iso(T0 + 60_000));
  await c.stop();
});

test('the cursors survive a restart: what was seen is not passed on again', async () => {
  const api = fakeGitHub();
  const first = connector(api);
  await first.c.start();
  api.state.issues['acme/site'] = [issue(12)];
  await first.c.pollNow();
  await first.c.stop();
  const second = connector(api, { memoStart: first.seen.memo, now: T0 + 3_600_000 });
  await second.c.start();
  await second.c.pollNow();
  assert.equal(second.seen.messages.length, 0);
  // While it was off, a new labelled issue came: it is caught up.
  api.state.issues['acme/site'].push(issue(13, { updated_at: iso(T0 + 1_800_000) }));
  await second.c.pollNow();
  assert.deepEqual(second.seen.messages.map((m) => m.threadId), ['13']);
});

test('send posts a comment on the issue with the marker; without an issue it refuses', async () => {
  const api = fakeGitHub();
  const { c } = connector(api);
  await c.start();
  assert.deepEqual(await c.send('acme/site', 'Fixed in #14.', { threadId: '12' }), { ids: ['5001'] });
  assert.deepEqual(api.state.posted, [{ repo: 'acme/site', number: 12, body: `Fixed in #14.\n\n${MARKER}` }]);
  await assert.rejects(c.send('acme/site', 'hello'), /a GitHub reply goes to an issue/);
});
