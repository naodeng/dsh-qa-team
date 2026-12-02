import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { Writable } from 'node:stream';

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'bots-home-'));
const { apply, installOcu, mcpConfigOf, templates } = await import('../index.js');
const { timingFrom, personaText, describeTiming } = await import('../lib/prompt.mjs');

test('Host module initialization survives unavailable argv and package metadata', async () => {
  const argv = process.argv;
  const readFileSync = fs.readFileSync;
  let plugin;
  try {
    fs.readFileSync = (path, ...args) => {
      if (String(path).endsWith('/package.json')) throw new Error('package metadata unavailable');
      return readFileSync(path, ...args);
    };
    syncBuiltinESMExports();
    process.argv = null;
    plugin = await import(`../index.js?module-fallback=${Date.now()}`);
  } finally {
    process.argv = argv;
    fs.readFileSync = readFileSync;
    syncBuiltinESMExports();
  }

  const fresh = fakeHarness();
  try {
    const host = plugin.apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 60_000 });
    assert.equal(typeof plugin.apply, 'function');
    assert.equal(host.state().botsVersion, '', 'the plugin keeps running without package version metadata');
  } finally {
    for (const dispose of [...fresh.effects].reverse()) if (typeof dispose === 'function') dispose();
  }
});

/** A Harness stand-in: tools, events, agents, sessions, schedule, prompt sections. */
function fakeHarness() {
  const listeners = {};
  const tools = new Map();
  const agentsById = new Map();
  const tasks = [];
  const effects = [];
  const scheduleFields = (timing) => ({
    kind: timing.kind,
    ...(timing.at ? { scheduledAt: timing.at } : {}),
    ...(timing.every_seconds !== undefined ? { everySeconds: timing.every_seconds } : {}),
    ...(timing.daily ? { time: `${timing.daily.time}.000`, timeZone: timing.daily.time_zone } : {}),
    ...(timing.weekly ? { time: `${timing.weekly.time}.000`, timeZone: timing.weekly.time_zone, weekdays: timing.weekly.weekdays } : {}),
    ...(timing.cron ? { expression: timing.cron.expression, timeZone: timing.cron.time_zone } : {}),
  });
  const makeAgent = (sessionId) => {
    const sections = new Map();
    const restricts = [];
    const agent = {
      id: sessionId,
      status: 'idle',
      session: { id: sessionId },
      // Every delivery lands here (0.7's only way was followup); `deliveries` says how each came.
      inbox: [],
      deliveries: [],
      injected: [],
      followup(m) {
        agent.inbox.push(m);
        agent.deliveries.push({ mode: 'followup', message: m });
      },
      steer(m) {
        agent.inbox.push(m);
        agent.deliveries.push({ mode: 'steer', message: m });
      },
      inject(m) {
        agent.injected.push(m);
        agent.deliveries.push({ mode: 'inject', message: m });
      },
      model: { select(sel) { agent.selected = sel; } },
      sections,
      restricts,
      ctx: {
        get(name) {
          if (name === 'systemPrompt') return { section: (s) => (sections.set(s.name, s), () => sections.delete(s.name)) };
          if (name === 'tools') return { restrict: (f) => (restricts.push(f), () => restricts.splice(restricts.indexOf(f), 1)) };
          return undefined;
        },
      },
    };
    return agent;
  };
  const services = {
    agents: { get: (id) => agentsById.get(id), list: () => [...agentsById.values()] },
    sessionController: {
      async create({ sessionId }) {
        const agent = makeAgent(sessionId);
        agentsById.set(sessionId, agent);
        for (const fn of listeners['agent/created'] ?? []) fn({ agent });
        return { sessionId };
      },
      async resolveAgent(id) {
        const a = agentsById.get(id);
        return a ? { agent: a } : { error: new Error('gone') };
      },
    },
    schedule: {
      async create(req) {
        const e = { id: `schedule-${(tasks.seq = (tasks.seq ?? 0) + 1)}`, title: req.title, prompt: req.prompt, scheduledAt: '2099-01-01T01:00:00.000Z', status: 'active', target: req.target, ...scheduleFields(req.timing) };
        tasks.push(e);
        return e;
      },
      async catalog() {
        return tasks;
      },
      async edit({ id, action, patch }) {
        const e = tasks.find((t) => t.id === id);
        if (!e) return { id, code: 'schedule_not_found' };
        if (action === 'delete') return tasks.splice(tasks.indexOf(e), 1) && { id, deleted: true };
        if (patch.active !== undefined) e.status = patch.active ? 'active' : 'paused';
        if (patch.title !== undefined) e.title = patch.title;
        if (patch.prompt !== undefined) e.prompt = patch.prompt;
        if (patch.timing !== undefined) Object.assign(e, scheduleFields(patch.timing));
        return e;
      },
      async run({ id }) {
        return tasks.find((task) => task.id === id) ?? { id, code: 'schedule_not_found' };
      },
    },
  };
  const ctx = {
    tools: { register: (t) => (tools.set(t.name, t), () => tools.delete(t.name)), definitions: () => [{ name: 'bash', description: 'Run a command. More.' }, { name: 'web_fetch', description: 'Fetch.' }] },
    effect(fn) {
      const d = fn();
      effects.push(d);
    },
    on(name, fn) {
      (listeners[name] ??= []).push(fn);
    },
    get: (name) => services[name],
    inject(names, fn) {
      if (names.includes('webServer')) return;
      fn({ ...ctx, agents: services.agents, on: ctx.on, effect: ctx.effect });
    },
    logger: { warn() {} },
  };
  const tools_call = (name, args, sessionId) => tools.get(name).execute(args, sessionId ? { agent: { session: { id: sessionId } } } : {});
  return { ctx, tools, agentsById, tasks, listeners, effects, tools_call, emit: (n, ...a) => (listeners[n] ?? []).forEach((fn) => fn(...a)) };
}

test('Host refuses to start over an unreadable ticket store and logs the startup failure', () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-ticket-store-read-failure-'));
  process.env.DSH_HOME = profile;
  mkdirSync(join(profile, 'cache', 'bots', 'tickets.json'), { recursive: true });
  const fresh = fakeHarness();
  const errors = [];
  fresh.ctx.logger.error = (line) => errors.push(line);
  try {
    assert.throws(() => apply(fresh.ctx, {}, { prices: false, sweep: false }), /EISDIR|illegal operation on a directory/);
    assert.match(errors[0], /bots: not starting:/);
  } finally {
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('Host stays available when timezone detection fails or the first settings write cannot persist', async () => {
  const oldHome = process.env.DSH_HOME;
  const oldDateTimeFormat = Intl.DateTimeFormat;
  const profile = mkdtempSync(join(tmpdir(), 'bots-startup-fallbacks-'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  try {
    Intl.DateTimeFormat = function DateTimeFormatUnavailable() { throw new Error('timezone data unavailable'); };
    const timezoneHost = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
    assert.equal((await timezoneHost.routes.catalog.get()).zone, 'UTC');
    for (const dispose of [...fresh.effects].reverse()) if (typeof dispose === 'function') dispose();

    Intl.DateTimeFormat = oldDateTimeFormat;
    rmSync(join(profile, 'cache', 'bots', 'settings.json'));
    const settingsDirectory = join(profile, 'cache', 'bots', 'settings.json');
    mkdirSync(settingsDirectory, { recursive: true });
    const writeFailureHost = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
    assert.equal(writeFailureHost.settings.get().routerNotice, 'dismissed');
    assert.deepEqual(readdirSync(settingsDirectory), [], 'the failed replace leaves the unreadable settings path intact');
  } finally {
    Intl.DateTimeFormat = oldDateTimeFormat;
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('a bot persona stays readable when the projects file cannot be read', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-projects-persona-failure-'));
  process.env.DSH_HOME = profile;
  mkdirSync(join(profile, 'cache', 'bots', 'projects.json'), { recursive: true });
  const fresh = fakeHarness();
  const warnings = [];
  fresh.ctx.logger.warn = (line) => warnings.push(line);
  try {
    const host = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
    const bot = host.store.save({ name: 'Project Probe', handle: 'project-probe' });
    const { sessionId } = await host.routes.open.post({ id: bot.id });
    const persona = fresh.agentsById.get(sessionId).sections.get('bots:persona');
    const text = persona.text();
    assert.match(text, /You are Project Probe \(@project-probe\)/);
    assert.ok(warnings.some((line) => /bots: projects: cannot read/.test(line)));
  } finally {
    for (const dispose of [...fresh.effects].reverse()) if (typeof dispose === 'function') dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('a ticket memory prompt falls back to bot memory when its project cannot be read', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-ticket-memory-project-failure-'));
  process.env.DSH_HOME = profile;
  mkdirSync(join(profile, 'cache', 'bots', 'projects.json'), { recursive: true });
  const fresh = fakeHarness();
  try {
    const host = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
    const bot = host.store.save({ name: 'Project Memory Probe', handle: 'project-memory-probe' });
    const ticket = host.tickets.create({ text: 'Review the QA scope', botId: bot.id, projectId: 'pj12345678' });
    const started = host.tickets.start(ticket.id);
    const { sessionId } = await fresh.ctx.get('sessionController').create({ sessionId: started.sessionId });
    const sections = fresh.agentsById.get(sessionId).sections;
    assert.ok(sections.has('bots:persona'));
    assert.equal(sections.get('bots:memory').text(), '');
  } finally {
    for (const dispose of [...fresh.effects].reverse()) if (typeof dispose === 'function') dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('a message remains delivered when the Host session flush fails', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-session-flush-failure-'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  const get = fresh.ctx.get;
  fresh.ctx.get = (name) => name === 'sessions' ? { async flush() { throw new Error('session store unavailable'); } } : get(name);
  try {
    const host = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
    const bot = host.store.save({ name: 'Flush Probe', handle: 'flush-probe' });
    const sessionId = await host.userSend(bot, 'Keep going with the review.');
    assert.equal(fresh.agentsById.get(sessionId).inbox.length, 1);
  } finally {
    for (const dispose of [...fresh.effects].reverse()) if (typeof dispose === 'function') dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('disposed agents are removed from the live scope map using either session id shape', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-agent-dispose-'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  try {
    const host = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
    const bot = host.store.save({ name: 'Atlas', handle: 'atlas', role: 'primary' });
    const { sessionId } = await host.routes.open.post({ id: bot.id });
    const agent = fresh.agentsById.get(sessionId);
    assert.equal(host.installed.get(sessionId).agent, agent);
    fresh.emit('agent/disposed', { agent: { id: sessionId } });
    assert.equal(host.installed.get(sessionId).agent, agent, 'an unrelated object with the same id does not dispose this scope');
    fresh.emit('agent/disposed', {});
    assert.equal(host.installed.get(sessionId).agent, agent, 'an event without an id is ignored');
    const session = agent.session;
    agent.session = undefined;
    fresh.emit('agent/disposed', { agent });
    assert.equal(host.installed.has(sessionId), false, 'the Agent id is used when its Session object is already gone');
    agent.session = session;
  } finally {
    for (const dispose of [...fresh.effects].reverse()) if (typeof dispose === 'function') dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('ticket job events refresh task activity and release their subscription', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-jobs-events-'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  let onJob;
  let unsubscribed = 0;
  const jobEffects = [];
  const jobs = { events: { subscribe(filter, listener) {
    assert.deepEqual(filter, { owners: 'all' });
    onJob = listener;
    return () => { unsubscribed += 1; };
  } } };
  const originalInject = fresh.ctx.inject;
  fresh.ctx.inject = (names, callback) => names.includes('jobs')
    ? callback({ jobs, effect(fn) { jobEffects.push(fn()); } })
    : originalInject(names, callback);
  try {
    const host = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
    const atlas = host.store.save({ name: 'Atlas', handle: 'atlas', role: 'primary' });
    host.store.save({ name: 'Forge', handle: 'forge' });
    const { sessionId } = await host.routes.open.post({ id: atlas.id });
    const result = await fresh.tools_call('bot_send_message', { to: '@forge', text: 'Check the release build.' }, sessionId);
    assert.ok(result.ticket?.id, JSON.stringify(result));
    const { ticket } = result;
    const owner = ticket.sessionId ?? `ticket-${ticket.id}`;
    const read = () => host.tickets.get(ticket.id).lastEventAt;
    const initial = read();
    await new Promise((resolve) => setTimeout(resolve, 3));
    onJob({ job: { owner }, type: 'registered' });
    const registered = read();
    assert.ok(registered > initial);
    await new Promise((resolve) => setTimeout(resolve, 3));
    onJob({ owner, type: 'settled' });
    const settled = read();
    assert.ok(settled > registered);
    onJob({ type: 'registered' });
    onJob({ owner, type: 'running' });
    assert.equal(read(), settled, 'missing owners and unrelated event types do not touch a ticket');

    for (const dispose of [...jobEffects, ...fresh.effects].reverse()) if (typeof dispose === 'function') dispose();
    assert.equal(unsubscribed, 1);
  } finally {
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('ticket job subscription handles missing cleanup and falls back to Host effects', () => {
  for (const { name, returnsCleanup, scopeEffect } of [
    { name: 'missing cleanup', returnsCleanup: false, scopeEffect: true },
    { name: 'host cleanup', returnsCleanup: true, scopeEffect: false },
  ]) {
    const fresh = fakeHarness();
    let unsubscribed = 0;
    const jobs = { events: { subscribe(_filter, _listener) { return returnsCleanup ? () => { unsubscribed += 1; } : undefined; } } };
    const originalInject = fresh.ctx.inject;
    fresh.ctx.inject = (names, callback) => {
      if (!names.includes('jobs')) return originalInject(names, callback);
      const scope = { jobs };
      if (scopeEffect) scope.effect = (fn) => { fresh.effects.push(fn()); };
      callback(scope);
    };
    apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
    for (const dispose of [...fresh.effects].reverse()) if (typeof dispose === 'function') dispose();
    assert.equal(unsubscribed, returnsCleanup ? 1 : 0, name);
  }
});

const h = fakeHarness();
const api = apply(h.ctx, {});
const call = (name, args, sessionId) => h.tools.get(name).execute(args, sessionId ? { agent: { session: { id: sessionId } } } : {});

function withMountedWebServer({ inject = true, available = true } = {}) {
  const host = fakeHarness();
  const registrations = [];
  const webServer = {
    register(route) {
      registrations.push(route);
      return () => {
        const index = registrations.indexOf(route);
        if (index >= 0) registrations.splice(index, 1);
      };
    },
  };
  const ctx = { ...host.ctx };
  if (inject) {
    ctx.inject = (names, callback) => {
      if (names.includes('webServer')) {
        return callback({ ...host.ctx, ...(available ? { webServer } : {}), agents: host.ctx.get('agents'), on: host.ctx.on, effect: host.ctx.effect });
      }
      return host.ctx.inject(names, callback);
    };
  } else {
    delete ctx.inject;
    if (available) ctx.webServer = webServer;
  }
  const mountedApi = apply(ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  let disposed = false;
  return {
    ...host,
    api: mountedApi,
    registrations,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const cleanup of [...host.effects].reverse()) if (typeof cleanup === 'function') cleanup();
    },
  };
}

function invokeMountedRoute(route, { method = 'GET', url = route.path, body, contentType = 'application/json' } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = contentType ? { 'content-type': contentType } : {};
  let resolve;
  const completed = new Promise((done) => { resolve = done; });
  const res = {
    statusCode: 200,
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    end(value = '') {
      resolve({ statusCode: this.statusCode, headers: this.headers, body: Buffer.isBuffer(value) ? value.toString() : String(value) });
    },
  };
  route.handler(req, res);
  if (method === 'POST') {
    if (body !== undefined) req.emit('data', Buffer.from(body));
    req.emit('end');
  }
  return completed;
}

function invokeMountedStreamRoute(route, { method = 'GET', url = route.path } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = {};
  const chunks = [];
  let resolve;
  const completed = new Promise((done) => { resolve = done; });
  const res = new Writable({ write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); } });
  res.statusCode = 200;
  res.headers = {};
  res.setHeader = (name, value) => { res.headers[name.toLowerCase()] = value; };
  res.on('finish', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
  route.handler(req, res);
  return completed;
}

test('mounted QA routes serve JSON and unregister on Host cleanup', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-mounted-host-'));
  process.env.DSH_HOME = profile;
  const mounted = withMountedWebServer({ inject: false });
  try {
    const route = mounted.registrations.find((entry) => entry.kind === 'exact' && entry.path.endsWith('/qa/library'));
    assert.ok(route);
    const response = await invokeMountedRoute(route);
    assert.equal(response.statusCode, 200);
    assert.match(response.headers['content-type'], /^application\/json/);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(Array.isArray(JSON.parse(response.body).rolePresets), true);
    assert.ok(mounted.registrations.length > 0);
    mounted.dispose();
    assert.equal(mounted.registrations.length, 0);
  } finally {
    mounted.dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('Host mounts no HTTP routes when the optional web server service is absent', () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-mounted-host-'));
  process.env.DSH_HOME = profile;
  const mounted = withMountedWebServer({ available: false });
  try {
    assert.equal(mounted.registrations.length, 0);
    assert.ok(mounted.tools.has('bot_list'), 'non-HTTP bot tools remain available');
  } finally {
    mounted.dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('mounted avatar and logo routes validate paths, serve bytes, and support HEAD', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-mounted-assets-'));
  const avatarDir = join(profile, 'cache', 'bots', 'avatars');
  mkdirSync(avatarDir, { recursive: true });
  writeFileSync(join(avatarDir, 'bot-asset'), Buffer.from([1, 2, 3, 4]));
  writeFileSync(join(avatarDir, 'bot-asset.type'), ' image/jpeg \n');
  writeFileSync(join(avatarDir, 'bot-long'), Buffer.from([5, 6]));
  writeFileSync(join(avatarDir, 'bot-long.type'), 'x'.repeat(100));
  writeFileSync(join(avatarDir, 'bot-notype'), Buffer.from([7, 8]));
  process.env.DSH_HOME = profile;
  const mounted = withMountedWebServer({ inject: false });
  try {
    const avatar = mounted.registrations.find((entry) => entry.kind === 'prefix' && entry.path.endsWith('/avatar'));
    const getAvatar = await invokeMountedStreamRoute(avatar, { url: `${avatar.path}/bot-asset` });
    assert.equal(getAvatar.statusCode, 200);
    assert.equal(getAvatar.headers['content-type'], 'image/jpeg');
    assert.deepEqual(getAvatar.body, Buffer.from([1, 2, 3, 4]));

    const headAvatar = await invokeMountedStreamRoute(avatar, { method: 'HEAD', url: `${avatar.path}/bot-long` });
    assert.equal(headAvatar.headers['content-type'], 'image/png');
    assert.equal(headAvatar.body.length, 0);
    const missingAvatar = await invokeMountedStreamRoute(avatar, { url: `${avatar.path}/invalid` });
    assert.equal(missingAvatar.statusCode, 404);
    const avatarWithoutType = await invokeMountedStreamRoute(avatar, { url: `${avatar.path}/bot-notype` });
    assert.equal(avatarWithoutType.statusCode, 200);
    assert.equal(avatarWithoutType.headers['content-type'], 'image/png');

    const logo = mounted.registrations.find((entry) => entry.kind === 'prefix' && entry.path.endsWith('/logo'));
    const getLogo = await invokeMountedStreamRoute(logo, { url: `${logo.path}/tavily.png` });
    assert.equal(getLogo.statusCode, 200);
    assert.equal(getLogo.headers['content-type'], 'image/png');
    assert.ok(getLogo.body.length > 0);
    const missingLogo = await invokeMountedStreamRoute(logo, { url: `${logo.path}/not-a-logo.png` });
    assert.equal(missingLogo.statusCode, 404);
  } finally {
    mounted.dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('mounted POST routes reject invalid requests and safely serialize async errors', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-mounted-host-'));
  process.env.DSH_HOME = profile;
  const mounted = withMountedWebServer();
  try {
    const route = (suffix) => mounted.registrations.find((entry) => entry.path.endsWith(suffix));
    const readiness = route('/qa/readiness');
    assert.equal((await invokeMountedRoute(readiness)).statusCode, 405);
    const library = route('/qa/library');
    assert.equal((await invokeMountedRoute(library, { method: 'POST', contentType: 'text/plain', body: '{}' })).statusCode, 415);

    const invalid = await invokeMountedRoute(library, { method: 'POST', body: '{' });
    assert.deepEqual(JSON.parse(invalid.body), { ok: false, reason: 'bad-request' });

    const oversized = await invokeMountedRoute(library, { method: 'POST', body: 'x'.repeat(5 * 1024 * 1024) });
    assert.deepEqual(JSON.parse(oversized.body), { ok: false, reason: 'request too large' });

    const hire = await invokeMountedRoute(route('/qa/teams/hire'), { method: 'POST', body: JSON.stringify({ id: 'missing' }) });
    assert.deepEqual(JSON.parse(hire.body), { ok: false, reason: 'no saved QA team "missing"' });

    const needsRoute = mounted.registrations.find((entry) => entry.kind === 'prefix' && entry.path.endsWith('/needs'));
    const needs = await invokeMountedRoute(needsRoute, { url: `${needsRoute.path}/missing` });
    assert.equal(JSON.parse(needs.body).ok, false);
    assert.match(JSON.parse(needs.body).reason, /no/);
  } finally {
    mounted.dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('Host registers the Bots command and rejects unsupported parameter and HTTP route methods', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-route-methods-'));
  process.env.DSH_HOME = profile;
  const mounted = withMountedWebServer();
  const commands = [];
  const commandHost = fakeHarness();
  const commandGet = commandHost.ctx.get;
  commandHost.ctx.get = (name) => name === 'commands'
    ? { register(command) { commands.push(command); return () => {}; } }
    : commandGet(name);
  const commandApi = apply(commandHost.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  try {
    assert.equal(commands[0].name, 'bots');
    assert.deepEqual(commands[0].handler(), { kind: 'success', text: '0 bot(s). Open the Bots panel from the sidebar.' });
    const registration = mounted.registrations.find((entry) => entry.kind === 'exact' && entry.path.endsWith('/apps/external'));
    assert.ok(registration);
    const exactUnsupported = await invokeMountedRoute(registration, { method: 'PUT' });
    assert.equal(exactUnsupported.statusCode, 405);

    const needsRoute = mounted.registrations.find((entry) => entry.kind === 'prefix' && entry.path.endsWith('/needs'));
    const prefixUnsupported = await invokeMountedRoute(needsRoute, { method: 'PUT', url: `${needsRoute.path}/create` });
    assert.equal(prefixUnsupported.statusCode, 405);

    const created = await invokeMountedRoute(needsRoute, { method: 'POST', url: `${needsRoute.path}/create`, body: JSON.stringify({ title: 'Route-created card', start: false }) });
    const card = JSON.parse(created.body);
    assert.equal(created.statusCode, 200);
    assert.equal(card.title, 'Route-created card');
    await assert.rejects(mounted.api.request('POST', `/needs/${card.id}/unknown`, {}), /no such route/);
    await assert.rejects(mounted.api.request('PATCH', `/needs/${card.id}`), /no such route/);
  } finally {
    for (const cleanup of [...commandHost.effects].reverse()) if (typeof cleanup === 'function') cleanup();
    mounted.dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('direct Host routes handle missing resources and validate skill and model actions', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-direct-routes-'));
  process.env.DSH_HOME = profile;
  const mounted = withMountedWebServer({ inject: false });
  try {
    const { routes, store } = mounted.api;
    const absent = { id: 'missing' };
    const skillLibrary = await routes['skills/library'].get();
    assert.deepEqual(skillLibrary.skills, []);
    assert.ok(Array.isArray(skillLibrary.sources));
    assert.deepEqual(await routes.unfurl.get(new URL('http://localhost/?url=not-a-url')), { ok: false, url: 'not-a-url', reason: 'not a URL' });
    assert.deepEqual(await routes['skills/github'].post({ repo: 'not a GitHub repo' }), {
      ok: false,
      reason: 'give owner/repo, owner/repo/path or a github.com URL',
    });
    assert.deepEqual(await routes['skills/write'].post({ botId: 'missing', text: 'Draft a skill' }), { ok: false, reason: 'no such bot' });
    const bot = store.save({ name: 'Route probe', handle: 'route-probe' });
    assert.throws(() => routes['projects/save'].post({}), /a project needs a name/);
    const folderSuggestion = routes['projects/default-dir'].post({ name: 'Suggested route project', key: 'SUG' });
    assert.equal(folderSuggestion.key, 'SUG');
    assert.ok(folderSuggestion.dir.endsWith('Documents/DSH-QA-Team/SUG'));
    const project = routes['projects/save'].post({ project: { name: 'Route project', dir: tmpdir(), language: 'en', defaultOutputFormat: 'csv', workflowIds: ['qa-standard'], roleOverrides: { analyst: { name: 'Local copy' } } } }).project;
    assert.deepEqual([project.language, project.defaultOutputFormat, project.workflowIds, project.roleOverrides], ['en', 'csv', ['qa-standard'], { analyst: { name: 'Local copy' } }]);
    assert.equal(routes['projects/save'].post({ project: { id: project.id, name: 'Renamed route project' } }).project.name, 'Renamed route project');
    assert.throws(() => routes['projects/delete'].post({ id: 'missing' }), /no such project/);
    assert.equal(routes['projects/delete'].post({ id: project.id }).ok, true);
    assert.deepEqual(await routes['skills/github'].post({ url: 'not-a-GitHub-repository' }), {
      ok: false,
      reason: 'give owner/repo, owner/repo/path or a github.com URL',
    });
    assert.deepEqual(await routes['skills/import'].post({ botId: 'missing', items: [] }), { ok: false, reason: 'no such bot' });
    const badSkillImport = await routes['skills/import'].post({ botId: bot.id, items: [{ url: 'not-a-skill-source' }] });
    assert.equal(badSkillImport.ok, false);
    assert.match(badSkillImport.failed[0].reason, /give a local folder/);
    const singleSkillImport = await routes['skills/import'].post({ botId: bot.id, items: null });
    assert.equal(singleSkillImport.ok, false, 'a single malformed import is returned as one failed item');
    assert.equal(singleSkillImport.failed.length, 1);
    assert.deepEqual((await routes['apps/import'].post({ botId: bot.id, names: 'not-an-array' })).added, []);
    const uploadedAvatar = await routes.avatar.post({ id: bot.id, dataUrl: 'data:image/png;base64,iVBORw0KGgo=' });
    assert.equal(uploadedAvatar.bot.avatar.kind, 'image');
    assert.deepEqual(await routes.avatar.post({ id: bot.id, dataUrl: 'not-an-image' }), { ok: false, reason: 'send a PNG, JPEG, WebP or GIF image' });
    const oversizedAvatar = await routes.avatar.post({ id: bot.id, dataUrl: `data:image/png;base64,${'A'.repeat(2_800_000)}` });
    assert.deepEqual(oversizedAvatar, { ok: false, reason: 'the image is larger than 2 MB' });
    assert.equal((await routes['avatar/clear'].post({ id: bot.id })).bot.avatar.kind, 'initials');
    assert.deepEqual(await routes['skills/write'].post({ botId: bot.id, text: '   ' }), { ok: false, reason: 'describe the skill' });
    assert.throws(() => routes['qa/library'].post({ action: 'save-role', role: {
      id: 'custom-role',
      name: { en: 'Custom role', zh: '自定义岗位' },
      description: { en: 'A custom role.', zh: '自定义岗位。' },
      skillIds: ['testing-types/not-synced'],
    } }), /not in the synchronized QA catalog/);
    assert.deepEqual(await routes['apps/import'].post({ botId: 'missing', names: [] }), { ok: false, reason: 'no such bot' });
    assert.deepEqual(await routes['delete'].post(absent), { ok: false, reason: 'no such bot' });
    assert.deepEqual(await routes['open'].post(absent), { ok: false, reason: 'no such bot' });
    assert.deepEqual(await routes['send'].post({ to: 'missing', text: 'hello' }), { ok: false, reason: 'no such bot' });
    assert.deepEqual(await routes['avatar'].post(absent), { ok: false, reason: 'no such bot' });
    assert.deepEqual(await routes['avatar/generate'].post(absent), { ok: false, reason: 'no such bot' });
    assert.deepEqual(await routes['avatar/clear'].post(absent), { ok: false, reason: 'no such bot' });
    assert.deepEqual(await routes['topic/new'].post(absent), { ok: false, reason: 'no such bot' });
    assert.deepEqual(routes['threads/seen'].post({}), { ok: false, reason: 'no such message' });
    assert.equal((await routes['schedules'].get(new URL('http://localhost/?bot=missing'))).items.length, 0);
    assert.equal((await routes['schedules'].get(new URL(`http://localhost/?bot=${bot.id}`))).items.length, 0);
    assert.deepEqual(await routes.primary.post(absent), { ok: false });
    assert.equal(routes.settings.post({ patch: null }).ok, true);
    await assert.rejects(routes['models/custom/delete'].post({ route: 'provider/openai' }), /only endpoints added in Bots/);
    await assert.rejects(routes['models/login/connect'].post({ id: 'unknown' }), /this login cannot be used here/);
    await assert.rejects(routes['models/login/disconnect'].post({ id: 'unknown' }), /unknown login/);
  } finally {
    mounted.dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('the Host GitHub Skill route lists a selected folder from the repository tree', async () => {
  const oldHome = process.env.DSH_HOME;
  const oldFetch = globalThis.fetch;
  const profile = mkdtempSync(join(tmpdir(), 'bots-github-skill-route-'));
  process.env.DSH_HOME = profile;
  const requests = [];
  globalThis.fetch = async (url) => {
    const value = String(url);
    requests.push(value);
    if (value.endsWith('/repos/example/skills')) return new Response(JSON.stringify({ default_branch: 'main' }));
    if (value.includes('/git/trees/main?recursive=1')) {
      return new Response(JSON.stringify({ tree: [
        { type: 'blob', path: 'skills/requirements/SKILL.md', size: 40 },
        { type: 'blob', path: 'skills/requirements/review.md', size: 10 },
      ] }));
    }
    if (value.includes('raw.githubusercontent.com')) return new Response('---\nname: Requirements Analyst\ndescription: Review requirements.\n---\n# Review');
    throw new Error(`unexpected GitHub request: ${value}`);
  };
  const fresh = withMountedWebServer({ inject: false });
  try {
    const listing = await fresh.api.routes['skills/github'].post({ repo: 'example/skills/skills/requirements' });
    assert.equal(listing.ok, true);
    assert.equal(listing.skills[0].name, 'Requirements Analyst');
    assert.equal(listing.skills[0].files, 2);
    assert.ok(requests.some((url) => url.endsWith('/git/trees/main?recursive=1')));
  } finally {
    fresh.dispose();
    globalThis.fetch = oldFetch;
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('custom model discovery uses the supplied key and returns sorted model ids', async () => {
  const oldHome = process.env.DSH_HOME;
  const oldFetch = globalThis.fetch;
  const profile = mkdtempSync(join(tmpdir(), 'bots-model-discovery-'));
  const requests = [];
  process.env.DSH_HOME = profile;
  globalThis.fetch = async (url, init) => {
    requests.push({ url, headers: init.headers, signal: init.signal });
    return { ok: true, async json() { return { data: [{ id: 'zeta' }, { id: 'alpha', display_name: 'Alpha' }, { id: '' }] }; } };
  };
  const mounted = withMountedWebServer({ inject: false });
  try {
    const result = await mounted.api.routes['models/custom/test'].post({ api: 'openai-responses', baseURL: 'https://models.example/v1', key: 'temporary-key' });
    assert.deepEqual(result, { ok: true, models: [{ id: 'alpha', name: 'Alpha' }, { id: 'zeta' }] });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://models.example/v1/models');
    assert.equal(requests[0].headers.authorization, 'Bearer temporary-key');
    assert.ok(requests[0].signal instanceof AbortSignal);
  } finally {
    mounted.dispose();
    globalThis.fetch = oldFetch;
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('model source routes handle alternate provider namespaces and missing credentials or settings', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-model-sources-'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  const providers = { 'bots-local-review': { api: 'openai-completions', baseURL: 'https://models.example/v1', displayName: 'Local Review' } };
  let descriptionFails = false;
  let providerLookupFails = false;
  const externalSettings = {
    describe() {
      if (descriptionFails) throw new Error('settings registry unavailable');
      return [
        { ns: 'llm-pi-ai', value: { providers } },
        { ns: 'qa-provider-space', value: { providers } },
      ];
    },
    async mutate(namespace, changes) {
      assert.ok(['qa-provider-space', 'llm-pi-ai'].includes(namespace));
      for (const change of changes) {
        if (change.op === 'unset') delete providers[change.path.at(-1)];
      }
    },
  };
  const credentials = {
    async listRecords() { throw new Error('credential listing unavailable'); },
    async describe() { throw new Error('credential unavailable'); },
    async unset() { throw new Error('credential already gone'); },
    async deleteRecord() { throw new Error('login already gone'); },
  };
  fresh.ctx.get = (name) => {
    if (name === 'llm') return {
      listConfigurableProviders() {
        if (providerLookupFails) throw new Error('provider metadata unavailable');
        return [{ settingsNs: 'qa-provider-space', settingsPath: ['providers'] }];
      },
    };
    if (name === 'settings') return externalSettings;
    if (name === 'credentials') return credentials;
    return undefined;
  };
  const api = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  try {
    const sources = await api.routes['models/sources'].get();
    assert.deepEqual(sources.custom.map((entry) => entry.route), ['bots-local-review']);
    assert.equal(sources.custom[0].keyConfigured, false);
    assert.equal(sources.writable, true);

    descriptionFails = true;
    assert.deepEqual((await api.routes['models/sources'].get()).custom, [], 'unreadable settings produce an empty custom endpoint list');
    descriptionFails = false;
    providerLookupFails = true;
    assert.deepEqual((await api.routes['models/sources'].get()).custom.map((entry) => entry.route), ['bots-local-review'], 'a failed provider namespace lookup falls back to the default namespace');
    providerLookupFails = false;

    assert.deepEqual(await api.routes['models/custom/delete'].post({ route: 'bots-local-review' }), { ok: true });
    api.settings.save({ codex: { sync: true, route: false } });
    assert.deepEqual(await api.routes['models/login/disconnect'].post({ id: 'codex' }), { ok: true });
  } finally {
    for (const cleanup of [...fresh.effects].reverse()) if (typeof cleanup === 'function') cleanup();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('the external app route reads the current profile and masks configured headers', async () => {
  const oldHome = process.env.HOME;
  const oldDshHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-external-apps-'));
  process.env.HOME = profile;
  process.env.DSH_HOME = profile;
  writeFileSync(join(profile, '.claude.json'), JSON.stringify({ mcpServers: {
    review: { type: 'http', url: 'https://mcp.example/review', headers: { Authorization: 'Bearer review-secret' } },
  } }));
  const mounted = withMountedWebServer({ inject: false });
  try {
    const { items } = mounted.api.routes['apps/external'].get();
    assert.equal(items.length, 1);
    assert.equal(items[0].name, 'review');
    assert.equal(items[0].config.headers.Authorization, 'Bea…');
    assert.ok(!JSON.stringify(items).includes('review-secret'));
    const bot = mounted.api.store.save({ name: 'Importer', handle: 'importer', apps: [
      { template: 'mcp-http', name: 'Existing review', serverName: 'review', enabled: true, config: { url: 'https://old.example/mcp' } },
      { template: 'mcp-http', name: 'Existing review two', serverName: 'review-2', enabled: true, config: { url: 'https://old2.example/mcp' } },
    ] });
    const imported = await mounted.api.routes['apps/import'].post({ botId: bot.id, names: ['Claude Code/review'] });
    assert.deepEqual(imported.added, ['review']);
    assert.ok(imported.bot.apps.some((app) => app.serverName === 'review-3'));
    assert.equal(mounted.api.store.get(bot.id).apps.find((app) => app.serverName === 'review-3').config.headers.Authorization, 'Bearer review-secret');
  } finally {
    mounted.dispose();
    process.env.HOME = oldHome;
    process.env.DSH_HOME = oldDshHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('local Skill discovery skips absent folders in the selected user home', () => {
  const oldHome = process.env.HOME;
  const oldDshHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-local-skill-places-'));
  process.env.HOME = profile;
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  const api = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  try {
    assert.deepEqual(api.routes['skills/local'].get(), { places: [] });
  } finally {
    for (const cleanup of [...fresh.effects].reverse()) if (typeof cleanup === 'function') cleanup();
    process.env.HOME = oldHome;
    process.env.DSH_HOME = oldDshHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('skill writing follows the request language and settings and memory routes preserve their boundaries', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-route-actions-'));
  process.env.DSH_HOME = profile;
  const mounted = withMountedWebServer({ inject: false });
  try {
    const { routes, store } = mounted.api;
    const bot = store.save({ name: 'Writer', handle: 'writer' });
    const english = await routes['skills/write'].post({ botId: bot.id, text: 'Draft a release checklist' });
    const agent = mounted.agentsById.get(english.sessionId);
    assert.equal(english.ok, true);
    assert.match(agent.inbox.at(-1).content[0].text, /Write a new skill for yourself/);
    const chinese = await routes['skills/write'].post({ botId: bot.id, text: '编写发布检查清单' });
    assert.equal(chinese.sessionId, english.sessionId);
    assert.match(agent.inbox.at(-1).content[0].text, /请为你自己写一个新技能/);

    const before = routes.settings.get().settings;
    const saved = routes.settings.post({ patch: {
      memory: { dream: false },
      codex: { sync: true },
      prices: { injected: { input: 1, output: 1 } },
      teams: { injected: { name: 'Injected' } },
      dispatcher: 'disabled',
    } }).settings;
    assert.equal(saved.memory.dream, false);
    assert.deepEqual(saved.codex, before.codex);
    assert.deepEqual(saved.prices, before.prices);
    assert.deepEqual(saved.teams, before.teams);
    assert.equal(saved.dispatcher, before.dispatcher);

    assert.deepEqual(routes['memory/put'].post({ scope: 'missing', note: { text: 'invalid' } }), { ok: false, reason: 'no such bot or project' });
    const added = routes['memory/put'].post({ scope: 'team', note: { text: 'Use short release notes.' } });
    assert.equal(added.ok, true);
    assert.equal(routes['memory/delete'].post({ scope: 'team', id: 'absent' }).ok, false);
    assert.equal(routes['memory/delete'].post({ scope: 'team', id: added.note.id }).ok, true);
  } finally {
    mounted.dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('scheduled task routes create, update, toggle and delete entries and report missing IDs', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-schedule-routes-'));
  process.env.DSH_HOME = profile;
  const mounted = withMountedWebServer({ inject: false });
  try {
    const { routes, store } = mounted.api;
    assert.deepEqual(await routes['schedules/save'].post({ botId: 'missing' }), { ok: false, reason: 'no such bot' });
    const bot = store.save({ name: 'Scheduler', handle: 'scheduler' });
    const timing = timingFrom({ kind: 'daily', time: '09:30', time_zone: 'UTC' }, 'UTC');
    const created = await routes['schedules/save'].post({ botId: bot.id, title: 'Daily check', prompt: 'Check the QA queue', timing });
    assert.equal(created.ok, true);
    assert.equal(created.task.title, 'Daily check');
    assert.equal(created.task.timing.daily.time, '09:30:00');
    const updated = await routes['schedules/save'].post({ id: created.task.id, title: '  Morning check  ' });
    assert.equal(updated.task.title, 'Morning check');
    const paused = await routes['schedules/toggle'].post({ id: created.task.id, active: false });
    assert.equal(paused.task.status, 'paused');
    const resumed = await routes['schedules/toggle'].post({ id: created.task.id, active: true });
    assert.equal(resumed.task.status, 'active');
    assert.deepEqual(await routes['schedules/run'].post({ id: created.task.id }), { ok: true });
    assert.deepEqual(await routes['schedules/delete'].post({ id: created.task.id }), { ok: true });
    await assert.rejects(routes['schedules/delete'].post({ id: 'missing' }), /no such scheduled task/);
    await assert.rejects(routes['schedules/toggle'].post({ id: 'missing' }), /no such scheduled task/);
    await assert.rejects(routes['schedules/run'].post({ id: 'missing' }), /no such scheduled task/);
  } finally {
    mounted.dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('price and notice routes reject incomplete edits, save overrides, and dismiss the router notice', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-price-routes-'));
  process.env.DSH_HOME = profile;
  const mounted = withMountedWebServer({ inject: false });
  try {
    const { routes } = mounted.api;
    assert.deepEqual(routes.prices.post({ model: '  ' }), { ok: false, reason: 'which model?' });
    assert.equal(routes.prices.post({ model: 'Test/Model', price: { input: 2, output: 4 } }).ok, true);
    assert.deepEqual(routes.prices.get().overrides['test/model'], { input: 2, output: 4, currency: 'USD' });
    assert.equal(routes.prices.post({ model: 'TEST/MODEL', price: null }).ok, true);
    assert.equal(routes.prices.get().overrides['test/model'], undefined);
    assert.equal((await routes['prices/refresh'].post()).ok, true);
    assert.deepEqual(routes['router-notice/dismiss'].post(), { ok: true, routerNoticePending: false });
  } finally {
    mounted.dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('a fresh profile starts with no bots or seed marker', () => {
  const bots = api.store.list();
  const hasSeedMarker = existsSync(join(process.env.DSH_HOME, 'cache', 'bots', 'seeded'));
  // Later host tests use the shared fixture as an already-configured profile.
  if (!api.store.primary()) api.store.save({ name: 'Atlas', handle: 'atlas', role: 'primary' }, { createdBy: 'user' });
  assert.equal(bots.length, 0);
  assert.equal(hasSeedMarker, false);
});

test('qa-full stays uninstalled until explicit hire, then imports the selected language by role', async () => {
  const oldHome = process.env.DSH_HOME;
  const freshHome = mkdtempSync(join(tmpdir(), 'bots-qa-home-'));
  process.env.DSH_HOME = freshHome;
  const fresh = fakeHarness();
  const freshApi = apply(fresh.ctx, {});
  const realFetch = globalThis.fetch;
  const sourcePaths = [
    'testing-types/test-strategy',
    'testing-workflows/requirement-to-test',
    'testing-workflows/multi-role-quality-synthesis',
    'testing-types/requirements-analysis',
    'testing-types/requirements-analysis-plus',
    'testing-types/acceptance-criteria-review',
    'testing-types/test-case-writing',
    'testing-types/risk-based-testing',
    'testing-types/test-case-reviewer',
    'testing-types/api-testing',
    'testing-types/ui-test-playwright',
    'testing-workflows/tdd-quality-workflow',
    'testing-workflows/pr-quality-review',
    'testing-types/test-report-review',
    'testing-types/regression-test-selection',
    'testing-workflows/release-testing-workflow',
    'testing-types/quality-gate-design',
  ];
  const expectedRoles = [
    ['qa-lead', ['skills/zh/testing-types/test-strategy', 'skills/zh/testing-workflows/requirement-to-test', 'skills/zh/testing-workflows/multi-role-quality-synthesis']],
    ['qa-requirement', ['skills/zh/testing-types/requirements-analysis', 'skills/zh/testing-types/requirements-analysis-plus', 'skills/zh/testing-types/acceptance-criteria-review']],
    ['qa-designer', ['skills/zh/testing-types/test-case-writing', 'skills/zh/testing-types/risk-based-testing', 'skills/zh/testing-types/test-case-reviewer']],
    ['qa-automation', ['skills/zh/testing-types/api-testing', 'skills/zh/testing-types/ui-test-playwright', 'skills/zh/testing-workflows/tdd-quality-workflow']],
    ['qa-reviewer', ['skills/zh/testing-types/test-case-reviewer', 'skills/zh/testing-workflows/pr-quality-review', 'skills/zh/testing-types/test-report-review']],
    ['qa-release', ['skills/zh/testing-types/regression-test-selection', 'skills/zh/testing-workflows/release-testing-workflow', 'skills/zh/testing-types/quality-gate-design']],
  ];
  let failedSkillPath = '';
  const sourceRef = '8ba5194e1c9ea3449c067503aaf73871852a81ba';
  const rawPrefix = 'https://raw.githubusercontent.com/naodeng/awesome-qa-skills/' + sourceRef + '/';
  const originPrefix = 'https://github.com/naodeng/awesome-qa-skills/tree/' + sourceRef + '/';
  const tree = ['zh', 'en'].flatMap((lang) => sourcePaths.map((p) => ({
    type: 'blob',
    path: 'skills/' + lang + '/' + p + '/SKILL.md',
    size: 64,
  })));
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/git/trees/')) return new Response(JSON.stringify({ tree }));
    if (u.startsWith(rawPrefix)) {
      const path = decodeURIComponent(u.slice(rawPrefix.length));
      if (failedSkillPath && path === failedSkillPath + '/SKILL.md') return new Response('', { status: 503 });
      const skillName = path.split('/').at(-2);
      return new Response('---\nname: ' + skillName + '\ndescription: Skill for ' + skillName + '.\n---\n# Skill');
    }
    return new Response('unexpected request', { status: 500 });
  };
  try {
    assert.deepEqual(freshApi.store.list(), []);
    assert.equal(existsSync(join(freshHome, 'cache', 'bots', 'seeded')), false);
    const qaTeam = (await freshApi.routes.teams.get()).find((team) => team.id === 'qa-full');
    assert.ok(qaTeam, 'QA template is visible before any bot exists');
    assert.deepEqual(qaTeam.bots.map((bot) => [bot.handle, bot.skills.map((skill) => skill.name)]), [
      ['qa-lead', ['test-strategy', 'requirement-to-test', 'multi-role-quality-synthesis']],
      ['qa-requirement', ['requirements-analysis', 'requirements-analysis-plus', 'acceptance-criteria-review']],
      ['qa-designer', ['test-case-writing', 'risk-based-testing', 'test-case-reviewer']],
      ['qa-automation', ['api-testing', 'ui-test-playwright', 'tdd-quality-workflow']],
      ['qa-reviewer', ['test-case-reviewer', 'pr-quality-review', 'test-report-review']],
      ['qa-release', ['regression-test-selection', 'release-testing-workflow', 'quality-gate-design']],
    ]);
    assert.deepEqual(freshApi.store.list(), [], 'listing the template does not hire bots');

    failedSkillPath = 'skills/zh/testing-types/test-strategy';
    const hired = await freshApi.routes['teams/hire'].post({ id: 'qa-full', lang: 'zh' });
    assert.equal(hired.ok, true);
    assert.ok(hired.skipped.some((item) => item.bot === 'qa-lead' && item.kind === 'skill' && item.name === 'test-strategy'));
    assert.equal(freshApi.store.list().length, 7, 'one dispatcher is created only during explicit hire');
    assert.equal(freshApi.store.primary().name, 'Atlas');
    assert.equal(hired.dispatcherId, freshApi.store.primary().id);
    let qaBots = freshApi.store.list().filter((bot) => bot.team === 'qa-full');
    const expectedAfterFailure = expectedRoles.map(([handle, paths]) => [handle, paths.filter((path) => !path.endsWith('/test-strategy'))]);
    assert.deepEqual(qaBots.map((bot) => [bot.handle, bot.skills.map((skill) => skill.origin.slice(originPrefix.length))]), expectedAfterFailure);
    assert.ok(!qaBots.find((bot) => bot.handle === 'qa-lead').skills.some((skill) => skill.name === 'test-strategy'), 'a failed first import is not installed');
    let zhSkills = qaBots.flatMap((bot) => bot.skills);
    assert.equal(zhSkills.length, 17);
    assert.equal(new Set(zhSkills.map((skill) => skill.origin)).size, 16);
    assert.ok(zhSkills.every((skill) => skill.origin.includes('/skills/zh/')));
    assert.ok(zhSkills.every((skill) => skill.origin.includes(sourceRef)));

    failedSkillPath = '';
    const rehired = await freshApi.routes['teams/hire'].post({ id: 'qa-full', lang: 'zh' });
    assert.equal(freshApi.store.list().length, 7);
    assert.deepEqual(rehired.bots.map((bot) => bot.id).sort(), hired.bots.filter((bot) => bot.team === 'qa-full').map((bot) => bot.id).sort());
    qaBots = freshApi.store.list().filter((bot) => bot.team === 'qa-full');
    assert.deepEqual(qaBots.map((bot) => [bot.handle, bot.skills.map((skill) => skill.origin.slice(originPrefix.length))]), expectedRoles);
    zhSkills = qaBots.flatMap((bot) => bot.skills);
    assert.equal(zhSkills.length, 18, 'the shared reviewer skill is bound to both roles');
    assert.equal(new Set(zhSkills.map((skill) => skill.origin)).size, 17, 'only 17 unique source paths are imported');

    const english = await freshApi.routes['teams/hire'].post({ id: 'qa-full', lang: 'en' });
    qaBots = freshApi.store.list().filter((bot) => bot.team === 'qa-full');
    assert.deepEqual(english.bots.map((bot) => bot.id).sort(), hired.bots.filter((bot) => bot.team === 'qa-full').map((bot) => bot.id).sort());
    assert.equal(freshApi.store.list().length, 7);
    assert.equal(qaBots.flatMap((bot) => bot.skills).length, 18);
    assert.ok(qaBots.flatMap((bot) => bot.skills).every((skill) => skill.origin.includes('/skills/en/')));
    assert.ok(qaBots.flatMap((bot) => bot.skills).every((skill) => skill.origin.includes(sourceRef)));
  } finally {
    globalThis.fetch = realFetch;
    process.env.DSH_HOME = oldHome;
    for (const effect of [...fresh.effects].reverse()) if (typeof effect === 'function') effect();
  }
});

test('QA catalog and library routes do not sync Skills or hire bots on read', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-qa-library-profile-'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  const freshApi = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  const cacheFile = join(profile, 'cache', 'bots', 'qa-skills-catalog.json');
  try {
    const catalog = await freshApi.request('GET', '/qa/catalog?lang=zh');
    const library = await freshApi.request('GET', '/qa/library');
    const readiness = await freshApi.request('POST', '/qa/readiness', { workflowId: 'sprint', lang: 'zh' });
    assert.equal(catalog.status, 'not-synced');
    assert.equal(catalog.count, 0);
    assert.equal(existsSync(cacheFile), false, 'reading does not write a catalog cache');
    assert.equal(library.rolePresets.length, 6);
    assert.equal(library.workflowPresets.length, 3);
    assert.deepEqual(library.teams, []);
    const saved = await freshApi.request('POST', '/qa/library', {
      action: 'save-team',
      team: { id: 'sprint-squad', name: { en: 'Sprint QA Squad', zh: '迭代测试小队' }, roleIds: ['qa-lead', 'qa-reviewer'], workflowId: 'sprint' },
    });
    assert.equal(saved.team.id, 'sprint-squad');
    assert.equal((await freshApi.request('GET', '/qa/library')).teams[0].name.zh, '迭代测试小队');
    assert.equal(readiness.ready, false);
    assert.ok(readiness.missing.some((item) => item.kind === 'bot'));
    assert.deepEqual(freshApi.store.list(), [], 'readiness never hires a team');
  } finally {
    process.env.DSH_HOME = oldHome;
    for (const effect of [...fresh.effects].reverse()) if (typeof effect === 'function') effect();
    rmSync(profile, { recursive: true, force: true });
  }
});

test('QA routes save, clone, and delete library entries and explain unsupported actions without hiring', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-qa-route-actions-'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  const freshApi = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  try {
    const role = await freshApi.request('POST', '/qa/library', {
      action: 'save-role',
      role: { id: 'qa-data-analyst', name: { en: 'Data Analyst', zh: '数据分析师' }, description: { en: '', zh: '' }, skillIds: ['testing-types/test-strategy'] },
    });
    assert.equal(role.role.id, 'qa-data-analyst');
    const workflow = await freshApi.request('POST', '/qa/library', {
      action: 'save-workflow',
      workflow: {
        id: 'qa-data-flow',
        name: { en: 'Data QA Flow', zh: '数据 QA 流程' },
        description: { en: '', zh: '' },
        stages: [{ id: 'analysis', order: 1, dependsOn: [], roleIds: ['qa-data-analyst'], manualReviewRequired: false }],
      },
    });
    assert.equal(workflow.workflow.id, 'qa-data-flow');
    const team = await freshApi.request('POST', '/qa/library', {
      action: 'save-team',
      team: { id: 'qa-data-team', name: { en: 'Data QA Team', zh: '数据 QA 团队' }, roleIds: ['qa-data-analyst'], workflowId: 'qa-data-flow' },
    });
    assert.equal(team.team.roleIds[0], 'qa-data-analyst');
    const cloned = await freshApi.request('POST', '/qa/library', { action: 'clone-preset', presetId: 'release' });
    assert.equal(cloned.workflow.source.presetId, 'release');
    assert.equal((await freshApi.request('POST', '/qa/library', { action: 'delete-workflow', id: cloned.workflow.id })).deleted, true);
    assert.deepEqual(await freshApi.request('POST', '/qa/library', { action: 'unsupported' }), {
      ok: false,
      reason: 'choose save-role, save-workflow, save-team, clone-preset or delete-workflow',
    });
    assert.equal((await freshApi.request('POST', '/qa/readiness', { workflowId: 'missing-workflow' })).missing[0].kind, 'workflow');
    await assert.rejects(freshApi.request('POST', '/qa/catalog', { sourceRef: 'main' }), /source is pinned/);
    await assert.rejects(freshApi.request('POST', '/qa/teams/hire', { id: 'missing-team' }), /no saved QA team/);
    await assert.rejects(freshApi.request('POST', '/qa/library', { action: 'delete-workflow', id: 'qa-data-flow' }), /used by a saved team/);
    assert.equal(freshApi.store.list().length, 0);
  } finally {
    process.env.DSH_HOME = oldHome;
    for (const effect of [...fresh.effects].reverse()) if (typeof effect === 'function') effect();
    rmSync(profile, { recursive: true, force: true });
  }
});

test('QA Workflow Run routes require existing Skills and Bots, dispatch Tickets, and record manual approval', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-qa-workflow-run-'));
  const projectDir = join(profile, 'workspace');
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, 'requirements.md'), '# Account recovery\n');
  process.env.DSH_HOME = profile;
  const skill = {
    skillId: 'analysis/requirements', language: 'zh', path: 'skills/zh/analysis/requirements',
    version: '1.0.0', contentSha256: 'a'.repeat(64), name: '需求分析', description: '分析需求。',
  };
  const qaCatalog = {
    all: () => [{ ...skill, availableLanguages: ['zh', 'en'], missingLanguages: ['en'] }],
    hasSkill: (id) => id === skill.skillId,
    list: () => ({ status: 'synced', count: 1, items: [{ ...skill }] }),
    sync: async () => ({ status: 'synced', count: 1 }),
  };
  const fresh = fakeHarness();
  const api = apply(fresh.ctx, {}, { home: profile, prices: false, sweep: false, startupPumpMs: 0, qaCatalog });
  try {
    const project = (await api.request('POST', '/projects/save', { project: { name: 'Account Recovery', key: 'ACCT', dir: projectDir } })).project;
    api.routes['qa/library'].post({ action: 'save-role', role: {
      id: 'qa-analyst', name: { en: 'QA Analyst', zh: '需求分析师' }, description: { en: 'Analyze requirements.', zh: '分析需求。' },
      skillIds: [skill.skillId], version: '1.0.0',
    } });
    api.routes['qa/library'].post({ action: 'save-workflow', workflow: {
      id: 'account-flow', name: { en: 'Account Flow', zh: '账户流程' }, description: { en: '', zh: '' },
      stages: [{ id: 'analysis', order: 1, dependsOn: [], roleIds: ['qa-analyst'], required: true, manualReviewRequired: true }],
    } });
    const blocked = await api.request('POST', '/qa/runs', { action: 'start', projectId: project.id, workflowId: 'account-flow' });
    assert.equal(blocked.ready, false);
    assert.ok(blocked.missing.some((item) => item.kind === 'bot'));
    assert.deepEqual((await api.request('GET', `/qa/runs?project=${project.id}`)).runs, []);
    assert.deepEqual(api.store.list(), [], 'readiness does not create replacement bots');

    const dispatcher = api.store.save({ name: 'Atlas', handle: 'atlas', role: 'primary' });
    const team = api.routes['teams/create'].post({ name: 'Account QA', tagline: 'QA team', color: '#4f46e5' }).team;
    const worker = api.store.save({
      name: 'QA Analyst', handle: 'qa-analyst', team: team.id, roleId: 'qa-analyst',
      skills: [{ name: 'requirements', source: 'import', origin: `https://github.com/naodeng/awesome-qa-skills/tree/${'8ba5194e1c9ea3449c067503aaf73871852a81ba'}/${skill.path}`, enabled: true }],
    });
    api.routes['qa/library'].post({ action: 'save-role', role: {
      id: 'qa-analyst', name: { en: 'QA Analyst', zh: '需求分析师' }, description: { en: 'Analyze requirements.', zh: '分析需求。' },
      skillIds: [skill.skillId], version: '1.0.0', botId: worker.id,
    } });

    const started = await api.request('POST', '/qa/runs', { action: 'start', projectId: project.id, workflowId: 'account-flow', autoFlow: true });
    assert.equal(started.ok, true);
    assert.equal(started.run.status, 'RUNNING');
    assert.equal(started.run.executionStatus, 'UNKNOWN');
    assert.equal(api.store.primary().id, dispatcher.id);
    const ticket = api.tickets.list().find((item) => item.qaRun?.runId === started.run.runId);
    assert.ok(ticket, 'the existing Ticket system receives the QA role task');
    assert.equal(ticket.qaRun.roleId, 'qa-analyst');
    const report = {
      id: 'account-analysis-1', runId: started.run.runId, sourceId: project.id, stageId: 'analysis', roleId: 'qa-analyst', attempt: 1,
      facts: ['Account recovery is in scope'], evidence: [{ path: 'requirements.md', line: 1 }], findings: [], risks: [], gaps: [], questions: [], actions: [], confidence: 0.9,
      skillSnapshot: { skillId: skill.skillId, version: skill.version },
    };
    api.tickets.addReport(ticket.id, { status: 'done', text: JSON.stringify(report) });
    let waiting;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      waiting = (await api.request('GET', `/qa/runs?project=${project.id}`)).runs[0];
      if (waiting?.status === 'WAITING_REVIEW') break;
    }
    assert.equal(waiting.status, 'WAITING_REVIEW');
    assert.deepEqual(waiting.artifacts, [], 'the production run route includes indexed artifacts');
    assert.equal(waiting.stageRuns[0].attempts[0].reports[0].report.evidence[0].path, 'requirements.md');
    const reviewed = await api.request('POST', '/qa/runs', { action: 'review', projectId: project.id, runId: waiting.runId, stageId: 'analysis', decision: 'PASS', comment: '检查完成' });
    assert.equal(reviewed.run.status, 'COMPLETED');
    assert.equal(reviewed.run.stageRuns[0].reviews[0].actor, 'user');
    assert.equal(reviewed.run.executionStatus, 'UNKNOWN', 'design review does not claim actual tests passed');
    const manifestPath = join(projectDir, '.ai-qa', 'runs', waiting.runId, 'manifest.json');
    assert.equal(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).run.status, 'COMPLETED');
    const otherProject = (await api.request('POST', '/projects/save', {
      project: { name: 'Another QA Project', key: 'OTHER', dir: projectDir },
    })).project;
    assert.deepEqual((await api.request('GET', `/qa/runs?project=${otherProject.id}`)).runs, [], 'a shared folder does not expose another project\'s runs');
  } finally {
    process.env.DSH_HOME = oldHome;
    for (const effect of [...fresh.effects].reverse()) if (typeof effect === 'function') effect();
    rmSync(profile, { recursive: true, force: true });
  }
});

test('a saved QA team hires only on request and reuses its role bots on retry', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-qa-team-hire-'));
  process.env.DSH_HOME = profile;
  const paths = [
    'testing-types/test-strategy',
    'testing-workflows/requirement-to-test',
    'testing-workflows/multi-role-quality-synthesis',
    'testing-types/test-case-reviewer',
    'testing-workflows/pr-quality-review',
    'testing-types/test-report-review',
  ];
  const ref = '8ba5194e1c9ea3449c067503aaf73871852a81ba';
  const rawPrefix = `https://raw.githubusercontent.com/naodeng/awesome-qa-skills/${ref}/`;
  const tree = paths.flatMap((path) => ['zh', 'en'].map((lang) => ({ type: 'blob', path: `skills/${lang}/${path}/SKILL.md`, size: 64 })));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const request = String(url);
    if (request.includes('/git/trees/')) return new Response(JSON.stringify({ tree }));
    if (request.startsWith(rawPrefix)) {
      const name = decodeURIComponent(request.slice(rawPrefix.length)).split('/').at(-2);
      return new Response(`---\nname: ${name}\ndescription: QA Skill ${name}.\n---\n# ${name}`);
    }
    return new Response('unexpected request', { status: 500 });
  };
  const fresh = fakeHarness();
  const freshApi = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  try {
    freshApi.routes['qa/library'].post({ action: 'save-team', team: {
      id: 'sprint-squad',
      name: { en: 'Sprint QA Squad', zh: '迭代测试小队' },
      roleIds: ['qa-lead', 'qa-reviewer'],
      workflowId: 'sprint',
    } });
    assert.equal(freshApi.store.list().length, 0, 'saving a team design does not hire anyone');
    const hired = await freshApi.routes['qa/teams/hire'].post({ id: 'sprint-squad', lang: 'zh' });
    assert.equal(hired.ok, true);
    assert.equal(freshApi.store.list().length, 3, 'one dispatcher and two selected roles are created');
    assert.equal(freshApi.store.primary().name, 'Atlas');
    const roleBots = freshApi.store.list().filter((bot) => bot.team === hired.team && bot.role !== 'primary');
    assert.deepEqual(roleBots.map((bot) => [bot.roleId, bot.lead]), [['qa-lead', true], ['qa-reviewer', undefined]]);
    assert.equal(roleBots[0].skills.length, 3);
    assert.equal(roleBots[1].skills.length, 3);
    const ids = roleBots.map((bot) => bot.id).sort();
    const retried = await freshApi.routes['qa/teams/hire'].post({ id: 'sprint-squad', lang: 'zh' });
    assert.deepEqual(freshApi.store.list().filter((bot) => bot.team === hired.team && bot.role !== 'primary').map((bot) => bot.id).sort(), ids);
    assert.equal(retried.team, hired.team);

    freshApi.routes['qa/library'].post({ action: 'save-team', team: {
      id: 'reviewer-only-squad',
      name: { en: 'Reviewer Only Squad', zh: '仅评审小队' },
      roleIds: ['qa-reviewer'],
      workflowId: 'sprint',
    } });
    const reviewerOnly = await freshApi.routes['qa/teams/hire'].post({ id: 'reviewer-only-squad', lang: 'en' });
    const reviewer = freshApi.store.list().find((bot) => bot.team === reviewerOnly.team && bot.roleId === 'qa-reviewer');
    assert.equal(reviewerOnly.dispatcherId, hired.dispatcherId, 'a team without an explicit QA lead reuses the existing dispatcher');
    assert.equal(reviewer.lead, true, 'the first selected role leads a team with no QA lead role');
  } finally {
    globalThis.fetch = realFetch;
    process.env.DSH_HOME = oldHome;
    for (const effect of [...fresh.effects].reverse()) if (typeof effect === 'function') effect();
    rmSync(profile, { recursive: true, force: true });
  }
});

test('failed QA Skill preparation removes partial imports and creates no team members', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-qa-team-import-failure-'));
  process.env.DSH_HOME = profile;
  const ref = '8ba5194e1c9ea3449c067503aaf73871852a81ba';
  const source = `https://raw.githubusercontent.com/naodeng/awesome-qa-skills/${ref}/`;
  const tree = [
    'testing-types/test-strategy',
    'testing-workflows/requirement-to-test',
    'testing-workflows/multi-role-quality-synthesis',
  ].map((path) => ({ type: 'blob', path: `skills/zh/${path}/SKILL.md`, size: 64 }));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const request = String(url);
    if (request.includes('/git/trees/')) return new Response(JSON.stringify({ tree }));
    if (request.startsWith(source) && request.endsWith('/SKILL.md')) {
      if (request.includes('/requirement-to-test/SKILL.md')) return new Response('', { status: 503 });
      const skill = decodeURIComponent(request.slice(source.length)).split('/').at(-2);
      return new Response(`---\nname: ${skill}\ndescription: ${skill} skill.\n---\n# ${skill}`);
    }
    return new Response('unexpected request', { status: 500 });
  };
  const fresh = fakeHarness();
  const freshApi = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  try {
    freshApi.routes['qa/library'].post({ action: 'save-team', team: {
      id: 'import-failure-team',
      name: { en: 'Import Failure QA', zh: '导入失败 QA' },
      roleIds: ['qa-lead'],
      workflowId: 'sprint',
    } });

    await assert.rejects(
      freshApi.routes['qa/teams/hire'].post({ id: 'import-failure-team', lang: 'zh' }),
      /QA team Skills could not be prepared; no bots were created: could not download skills\/zh\/testing-workflows\/requirement-to-test\/SKILL\.md \(503\)/,
    );

    assert.deepEqual(freshApi.store.list(), [], 'skill preparation fails before a dispatcher or team member is created');
    const skillCache = join(profile, 'cache', 'bots', 'skills');
    assert.ok(!existsSync(skillCache) || readdirSync(skillCache).length === 0, 'successful and partial imports leave no unused Skill cache directories');
  } finally {
    globalThis.fetch = realFetch;
    process.env.DSH_HOME = oldHome;
    for (const effect of [...fresh.effects].reverse()) if (typeof effect === 'function') effect();
    rmSync(profile, { recursive: true, force: true });
  }
});

test('QA hiring reports a Skill language fallback and reuses an existing team, dispatcher and role bot', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-qa-team-reuse-'));
  process.env.DSH_HOME = profile;
  const strategy = 'testing-types/test-strategy';
  const common = [strategy, 'testing-workflows/requirement-to-test', 'testing-workflows/multi-role-quality-synthesis'];
  const zhPaths = [...common, ...Array.from({ length: 173 }, (_, i) => `testing-types/catalog-shared-${i}`)];
  const enPaths = [...common.filter((path) => path !== strategy), ...Array.from({ length: 174 }, (_, i) => `testing-types/catalog-en-${i}`)];
  const ref = '8ba5194e1c9ea3449c067503aaf73871852a81ba';
  const rawPrefix = `https://raw.githubusercontent.com/naodeng/awesome-qa-skills/${ref}/`;
  const tree = [['zh', zhPaths], ['en', enPaths]].flatMap(([lang, paths]) => paths.map((path) => ({ type: 'blob', path: `skills/${lang}/${path}/SKILL.md`, size: 64 })));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const request = String(url);
    if (request.includes('/git/trees/')) return new Response(JSON.stringify({ tree }));
    if (request.startsWith(rawPrefix)) {
      const name = decodeURIComponent(request.slice(rawPrefix.length)).split('/').at(-2);
      return new Response(`---\nname: ${name}\ndescription: QA Skill ${name}.\n---\n# ${name}`);
    }
    return new Response('unexpected request', { status: 500 });
  };
  const fresh = fakeHarness();
  const freshApi = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  try {
    const dispatcher = freshApi.store.save({ name: 'Dispatcher', handle: 'dispatcher', role: 'primary' });
    const hostTeam = freshApi.routes['teams/create'].post({ name: 'Existing QA Team', tagline: 'QA team to reuse', color: '#4f46e5' }).team;
    const oldSkill = { name: 'Keep my custom note', description: '', content: '# Preserve me', enabled: true };
    const oldRoleBot = freshApi.store.save({ name: 'Existing QA Lead', handle: 'existing-qa-lead', team: hostTeam.id, roleId: 'qa-lead', skills: [oldSkill] });
    freshApi.routes['qa/library'].post({ action: 'save-team', team: {
      id: 'reuse-team-blueprint',
      name: { en: 'Reuse QA Team', zh: '复用 QA 团队' },
      description: { en: 'Reuse existing host resources.', zh: '复用已有宿主资源。' },
      roleIds: ['qa-lead'],
      workflowId: 'sprint',
      hostTeamId: hostTeam.id,
    } });
    await freshApi.routes['qa/catalog'].post({});

    const hired = await freshApi.routes['qa/teams/hire'].post({ id: 'reuse-team-blueprint', lang: 'en' });
    const roleBot = freshApi.store.get(oldRoleBot.id);
    assert.equal(hired.team, hostTeam.id);
    assert.equal(hired.dispatcherId, dispatcher.id);
    assert.equal(hired.bots.some((bot) => bot.role === 'primary'), false, 'a pre-existing dispatcher is not returned as newly hired');
    assert.equal(freshApi.store.list().length, 2, 'reusing the team creates neither another dispatcher nor another role bot');
    assert.equal(roleBot.id, oldRoleBot.id);
    assert.equal(roleBot.handle, oldRoleBot.handle);
    assert.ok(roleBot.skills.some((skill) => skill.name === oldSkill.name), 'unrelated existing Skills remain assigned');
    assert.equal(roleBot.lead, true);
    assert.deepEqual(hired.warnings, [{ kind: 'language-fallback', roleId: 'qa-lead', skillId: strategy, requested: 'en', used: 'zh' }]);
  } finally {
    globalThis.fetch = realFetch;
    process.env.DSH_HOME = oldHome;
    for (const effect of [...fresh.effects].reverse()) if (typeof effect === 'function') effect();
    rmSync(profile, { recursive: true, force: true });
  }
});

test('catalog combines scoped tools, model metadata and a registry fallback', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-catalog-profile-'));
  process.env.DSH_HOME = profile;
  const host = fakeHarness();
  const originalGet = host.ctx.get;
  let catalogMode = 'complete';
  let toolViewMode = 'visible';
  const llm = {
    listProviders: () => [
      { id: 'bots-custom', name: 'Custom Endpoint' },
      { id: 'openai-codex', name: 'Codex Login' },
      { id: 'openai' },
      { id: 'unavailable', name: 'Unavailable' },
    ],
    async listModels(provider) {
      if (provider === 'unavailable') throw new Error('provider offline');
      return provider === 'openai'
        ? [{ id: 'unnamed-model' }]
        : [{ id: 'reasoned-model', name: 'Reasoned Model' }, { id: 'plain-model' }];
    },
    async resolveModelInfo(provider, model) {
      if (provider === 'openai') throw new Error('model metadata unavailable');
      if (model === 'reasoned-model') return {
        reasoning: { efforts: [{ id: 'high' }, { id: 'low', name: 'Low' }], defaultEffort: 'high' },
        context: { contextWindow: 128_000 },
      };
      return null;
    },
  };
  host.ctx.tools.definitions = () => [
    { name: 'visible-tool', description: 'Available to this Agent.' },
    { name: 'bot_list', description: 'A built-in tool.' },
    { name: 'mcp__files__read', description: 'An MCP tool.' },
    { name: 'run_code', description: 'Internal runtime tool.' },
  ];
  host.ctx.tools.view = () => {
    if (toolViewMode === 'throws') throw new Error('tool view is unavailable');
    return { restrictableNames: new Set(['hidden-tool', 'visible-tool']) };
  };
  host.ctx.get = (name) => {
    if (name === 'llm') {
      if (catalogMode === 'plain') return {
        listProviders: () => [{ id: 'basic' }],
        async listModels() { return [{ id: 'bare-model' }]; },
      };
      if (catalogMode === 'broken') return { listProviders() { throw new Error('model registry failed'); } };
      if (catalogMode === 'empty') return {};
      return llm;
    }
    if (name === 'credentials') return { listRecords: async () => [{ key: 'llm-pi-ai/openai-codex', kind: 'grant' }] };
    if (name === 'agentDefaultModel') return {
      currentSelection: () => catalogMode === 'broken' ? (() => { throw new Error('default model is unavailable'); })() : catalogMode === 'plain' ? { provider: 'basic' } : { provider: 'openai', model: 'unnamed-model' },
    };
    if (name === 'skills') return { list: async (options) => {
      if (options.scope) throw new Error('scoped registry is unavailable');
      return [
        { name: 'alpha', description: 'first\n  second', source: 'shared' },
        { name: 'runtime-skill', description: 'Internal', provider: 'runtime' },
        { name: 'host-skill', description: 'Registered by the plugin', source: 'bots' },
        { name: 'beta', description: null },
      ];
    } };
    return originalGet(name);
  };
  const api = apply(host.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  try {
    api.store.save({ name: 'Dispatcher', handle: 'dispatcher', role: 'primary' });
    const sample = api.store.save({ name: 'Catalog Sample', handle: 'catalog-sample' });
    await api.routes.open.post({ id: sample.id });
    const result = await api.routes.catalog.get();
    assert.deepEqual(result.tools, [
      { name: 'hidden-tool', description: '' },
      { name: 'visible-tool', description: 'Available to this Agent.' },
    ]);
    assert.deepEqual(result.models.map((model) => [model.provider, model.model, model.source]), [
      ['bots-custom', 'reasoned-model', 'custom'],
      ['bots-custom', 'plain-model', 'custom'],
      ['openai-codex', 'reasoned-model', 'login'],
      ['openai-codex', 'plain-model', 'login'],
      ['openai', 'unnamed-model', undefined],
    ]);
    assert.deepEqual(result.models[0].efforts, [{ id: 'high', name: 'high' }, { id: 'low', name: 'Low' }]);
    assert.equal(result.models[0].defaultEffort, 'high');
    assert.equal(result.models[0].context, 128_000);
    assert.equal(result.models[4].label, 'openai · unnamed-model');
    assert.deepEqual(result.defaultModel, { provider: 'openai', model: 'unnamed-model' });
    assert.deepEqual(result.skills, [{ name: 'alpha', description: 'first second' }, { name: 'beta', description: '' }]);
    assert.ok(result.teamDeny.includes('subagent'));
    assert.ok(result.teamDeny.includes('workflow'));

    catalogMode = 'plain';
    toolViewMode = 'throws';
    const plain = await api.routes.catalog.get();
    assert.deepEqual(plain.models, [{ provider: 'basic', model: 'bare-model', label: 'basic · bare-model', group: 'basic', name: 'bare-model' }]);
    assert.equal(plain.defaultModel, null, 'a partial default-model selection is ignored');
    assert.equal(plain.tools.some((tool) => tool.name === 'hidden-tool'), false, 'the visible definitions remain when the permission view is unavailable');

    catalogMode = 'broken';
    const broken = await api.routes.catalog.get();
    assert.deepEqual(broken.models, [], 'a provider registry failure leaves an empty model list');
    assert.equal(broken.defaultModel, null, 'a default-model service failure leaves no default selection');

    catalogMode = 'empty';
    const empty = await api.routes.catalog.get();
    assert.deepEqual(empty.models, [], 'a Harness without an LLM provider registry still returns a catalog');
  } finally {
    for (const effect of [...host.effects].reverse()) if (typeof effect === 'function') effect();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('catalog and Skill discovery fall back when Host registries fail', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-catalog-registry-failure-'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  const get = fresh.ctx.get;
  fresh.ctx.get = (name) => name === 'skills'
    ? { async list() { throw new Error('Skill registry unavailable'); } }
    : get(name);
  const api = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  try {
    assert.deepEqual((await api.routes['skills/library'].get()).skills, []);
    const bot = api.store.save({ name: 'Catalog probe', handle: 'catalog-probe' });
    const { sessionId } = await api.routes.open.post({ id: bot.id });
    Object.defineProperty(fresh.agentsById.get(sessionId), 'ctx', { get() { throw new Error('Agent scope unavailable'); } });
    const catalog = await api.routes.catalog.get();
    assert.deepEqual(catalog.tools, [], 'a failed scope lookup still returns a model and Skill catalog');
    assert.deepEqual(catalog.skills, []);
  } finally {
    for (const cleanup of [...fresh.effects].reverse()) if (typeof cleanup === 'function') cleanup();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('registers the bot tools', () => {
  for (const n of ['bot_list', 'bot_create', 'bot_update', 'bot_delete', 'bot_send_message', 'bot_schedule']) assert.ok(h.tools.has(n), n);
  for (const [name, args] of [
    ['bot_list', {}],
    ['bot_send_message', { to: '@atlas', text: 'Check the queue.' }],
    ['bot_recall', { ref: 'tickets' }],
    ['memory_search', { query: 'release notes' }],
  ]) assert.equal(h.tools.get(name).isConcurrencySafe(args), true, `${name} accepts parallel execution for valid arguments`);
  for (const [name, tool] of h.tools) {
    if (typeof tool.output?.render === 'function') {
      assert.deepEqual(tool.output.render({}, { text: `Rendered ${name}` }), [{ type: 'text', text: `Rendered ${name}` }]);
    }
    if (typeof tool.output?.presentationMeta === 'function') {
      assert.ok(tool.output.presentationMeta({}, { text: 'result', bots: [], bot: {}, ticket: null, task: null, note: null, scope: 'team', to: null, from: null, via: null, thread: null }));
    }
    if (typeof tool.isConcurrencySafe === 'function') assert.equal(typeof tool.isConcurrencySafe(), 'boolean');
  }
});

test('bot_create makes a bot with a unique handle and skills', async () => {
  const r = await call('bot_create', { name: 'Researcher', persona: 'You dig.', initials: 'RS', skills: [{ name: 'Deep dive', description: 'Long research', content: '# steps' }] });
  assert.equal(r.bot.handle, 'researcher');
  const again = await call('bot_create', { name: 'Researcher' });
  assert.equal(again.bot.handle, 'researcher-2');
  await call('bot_delete', { bot: '@researcher-2' });
  assert.equal(api.store.find('researcher').skills[0].name, 'Deep dive');
});

test('a DM creates the target conversation, applies the persona and lands in its inbox', async () => {
  const r = await call('bot_send_message', { to: '@researcher', text: 'Find three papers on X.' });
  assert.equal(r.ok, true);
  const bot = api.store.find('researcher');
  assert.ok(bot.sessionId);
  const agent = h.agentsById.get(bot.sessionId);
  assert.equal(agent.inbox.length, 1);
  assert.match(agent.inbox[0].content[0].text, /Bot message from the user/);
  const persona = agent.sections.get('bots:persona');
  assert.ok(persona, 'persona section installed');
  const text = persona.text();
  assert.match(text, /You are Researcher \(@researcher\)/);
  assert.match(text, /@atlas — Atlas \(dispatcher\)/);
  assert.match(text, /Deep dive/);
});

test('a teammate\'s message to the dispatcher is a DM that carries the sender, rate limited per pair; from outside any bot it has no sender', async () => {
  // Work handed to a teammate opens a task instead (tickets-host.test.mjs); a message to the dispatcher goes to its home.
  const res = await call('bot_send_message', { to: 'researcher', text: 'hi' }, 'not-a-bot-session');
  assert.equal(res.from, null);
  await call('bot_send_message', { to: 'researcher', text: 'warm up' });
  const researcherSession = api.store.find('researcher').sessionId;
  const r = await call('bot_send_message', { to: 'atlas', text: 'please review' }, researcherSession);
  assert.equal(r.from.handle, 'researcher');
  const inbox = h.agentsById.get(api.store.find('atlas').sessionId).inbox;
  const last = inbox.at(-1);
  assert.match(last.content[0].text, /Bot message from @researcher/);
  assert.equal(last.source.kind, 'agent-message');
  assert.equal(last.source.senderSessionId, researcherSession);
  await assert.rejects(call('bot_send_message', { to: 'researcher', text: 'x' }, researcherSession), /itself/);
  let refused = null;
  for (let i = 0; i < 20 && !refused; i += 1) {
    try {
      await call('bot_send_message', { to: 'atlas', text: `ping ${i}` }, researcherSession);
    } catch (e) {
      refused = e;
    }
  }
  assert.match(String(refused?.message), /exchanged 16 messages/);
});

test('tool denial and edits are re-applied to the live agent', async () => {
  const bot = api.store.find('researcher');
  api.routes.save.post({ bot: { ...bot, tools: { deny: ['bash', 'nope'] } } });
  const agent = h.agentsById.get(bot.sessionId);
  assert.deepEqual(agent.restricts[0], { deny: ['bash'] });
  assert.ok(agent.sections.get('bots:persona'));
});

test('bot_schedule creates tasks on the bot conversation', async () => {
  const bot = api.store.save({ name: 'Schedule Create Probe', handle: 'schedule-create-probe' });
  try {
    const r = await call('bot_schedule', { action: 'create', bot: '@schedule-create-probe', title: 'Morning digest', prompt: 'Summarise news', kind: 'daily', time: '9:00', time_zone: 'Asia/Singapore' });
    assert.equal(r.task.timing.daily.time, '09:00:00');
    assert.match(r.text, /daily at 09:00/);
    const list = await api.routes.schedules.get(new URL('http://x/?bot=' + bot.id));
    assert.equal(list.items.length, 1);
    const paused = await call('bot_schedule', { action: 'pause', id: r.task.id });
    assert.equal(paused.task.status, 'paused');
  } finally {
    if (api.store.get(bot.id)) await api.routes.delete.post({ id: bot.id });
  }
});

test('bot_schedule lists, updates, runs, resumes and removes scheduled tasks', async () => {
  const bot = api.store.save({ name: 'Schedule Probe', handle: 'schedule-probe' });
  try {
    const before = await call('bot_schedule', { action: 'list', bot: '@schedule-probe' });
    assert.match(before.text, /has no scheduled tasks/);
    const created = await call('bot_schedule', { action: 'create', bot: '@schedule-probe', title: 'QA review', prompt: 'Review open cases', kind: 'every', every_minutes: 30 });
    const id = created.task.id;
    const updated = await call('bot_schedule', { action: 'update', id, title: 'Updated QA review', prompt: 'Review the latest cases', kind: 'weekly', time: '10:15', weekdays: [1, 3, 5], time_zone: 'UTC' });
    assert.match(updated.text, /Updated "Updated QA review"/);
    assert.equal(updated.task.timing.weekly.weekdays.join(','), '1,3,5');
    const resumed = await call('bot_schedule', { action: 'resume', id });
    assert.equal(resumed.task.status, 'active');
    const run = await call('bot_schedule', { action: 'run', id });
    assert.match(run.text, /delivered now/);
    const listed = await call('bot_schedule', { action: 'list', bot: '@schedule-probe' });
    assert.match(listed.text, /Updated QA review/);
    const removed = await call('bot_schedule', { action: 'delete', id });
    assert.match(removed.text, /Deleted task/);
    const after = await call('bot_schedule', { action: 'list', bot: '@schedule-probe' });
    assert.doesNotMatch(after.text, /Updated QA review/);
    await assert.rejects(call('bot_schedule', { action: 'run', id: `${id}-missing` }), /no such scheduled task/);
    await assert.rejects(call('bot_schedule', { action: 'update', id: `${id}-missing`, title: 'No row' }), /no such scheduled task/);
    await assert.rejects(call('bot_schedule', { action: 'list', bot: '@missing-bot' }), /no bot "@missing-bot"/);
    await assert.rejects(call('bot_schedule', { action: 'unsupported' }), /action.*must be one of/);
  } finally {
    if (api.store.get(bot.id)) await api.routes.delete.post({ id: bot.id });
  }
});

test('bot_schedule refuses to create work without a bot or schedule service', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-schedule-service-missing-'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  const host = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  try {
    await assert.rejects(fresh.tools_call('bot_schedule', { action: 'create', title: 'QA review', prompt: 'Check cases', kind: 'daily', time: '09:00' }), /say which bot/);
    const bot = host.store.save({ name: 'Schedule Probe', handle: 'schedule-probe' });
    const get = fresh.ctx.get;
    fresh.ctx.get = (name) => name === 'schedule' ? undefined : get(name);
    await assert.rejects(fresh.tools_call('bot_schedule', { action: 'create', bot: '@schedule-probe', title: 'QA review', prompt: 'Check cases', kind: 'daily', time: '09:00' }), /scheduled tasks are unavailable/);
    assert.equal(host.store.get(bot.id).sessionId, null, 'refusing a schedule does not create a bot conversation');
  } finally {
    for (const dispose of [...fresh.effects].reverse()) if (typeof dispose === 'function') dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('bot_schedule rejects an action outside its documented action list', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-schedule-unknown-action-'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  const host = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  try {
    host.store.save({ name: 'Scheduler', handle: 'scheduler', role: 'primary' });
    await assert.rejects(fresh.tools_call('bot_schedule', { action: 'unknown' }), /action.*must be one of/);
    // Preserve a defense in the executor if a future schema accidentally accepts an unsupported action.
    fresh.tools.get('bot_schedule').parameters.properties.action.enum.push('schema-regression-probe');
    await assert.rejects(fresh.tools_call('bot_schedule', { action: 'schema-regression-probe' }), /unknown action/);
  } finally {
    for (const cleanup of [...fresh.effects].reverse()) if (typeof cleanup === 'function') cleanup();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('the dispatcher cannot be deleted while others exist', async () => {
  await assert.rejects(call('bot_delete', { bot: 'atlas' }), /dispatcher/);
  const res = await api.routes.delete.post({ id: api.store.find('atlas').id });
  assert.equal(res.ok, false);
});

test('state maps sessions to bots', () => {
  const s = api.state();
  const bot = api.store.find('researcher');
  assert.equal(s.sessionMap[bot.sessionId], bot.id);
  assert.equal(s.bots.find((b) => b.id === bot.id).status, 'idle');
  assert.ok(s.messageCount >= 2);
});

test('timing builder and description', () => {
  assert.deepEqual(timingFrom({ kind: 'weekly', time: '18:30', weekdays: [5, 1, 1] }, 'UTC'), { kind: 'weekly', weekly: { time: '18:30:00', time_zone: 'UTC', weekdays: [1, 5] } });
  assert.deepEqual(timingFrom({ kind: 'every', every_minutes: 90 }, 'UTC'), { kind: 'every', every_seconds: 5400 });
  assert.throws(() => timingFrom({ kind: 'daily', time: '25:00' }, 'UTC'));
  assert.equal(describeTiming({ kind: 'every', every_seconds: 7200 }), 'every 2 h');
});

test('open-computer-use app maps to an mcp-client stdio row', () => {
  const t = templates().find((x) => x.id === 'open-computer-use');
  assert.deepEqual(t.args, ['mcp']);
  const c = mcpConfigOf({ template: 'open-computer-use', serverName: 'ocu', config: { command: '/x/ocu' } });
  assert.equal(c.transport, 'stdio');
  assert.equal(c.command, '/x/ocu');
  assert.equal(c.toolCallTimeoutMs, 180000);
});

test('Open Computer Use installer validates releases and cleans its temporary files through injected system boundaries', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  try {
    await assert.rejects(installOcu({ fetchImpl: async () => { throw new Error('must not fetch off macOS'); } }), /macOS only/);
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }

  await assert.rejects(installOcu({ fetchImpl: async () => ({ ok: false, status: 503 }) }), /GitHub answered 503/);
  const noAsset = async () => ({ ok: true, json: async () => ({ tag_name: 'v1.2.3' }) });
  await assert.rejects(installOcu({ fetchImpl: noAsset }), /has no macOS .* build/);

  const assetName = `ocu-macos-${process.arch === 'arm64' ? 'arm64' : 'x64'}.tar.gz`;
  const release = { tag_name: 'v1.2.3', assets: [{ name: 'release-notes.txt' }, { name: assetName, browser_download_url: 'https://example.invalid/ocu.tar.gz' }] };
  const fetchImpl = async (url) => String(url).includes('/releases/latest')
    ? { ok: true, json: async () => release }
    : { ok: false, status: 404 };
  await assert.rejects(installOcu({ fetchImpl }), /download failed \(404\)/);

  const archDescriptor = Object.getOwnPropertyDescriptor(process, 'arch');
  const otherArch = process.arch === 'arm64' ? 'x64' : 'arm64';
  Object.defineProperty(process, 'arch', { ...archDescriptor, value: otherArch });
  try {
    const otherAsset = `ocu-macos-${otherArch}.tar.gz`;
    const otherArchFetch = async (url) => String(url).includes('/releases/latest')
      ? { ok: true, json: async () => ({ tag_name: 'v1.2.3', assets: [{ name: otherAsset, browser_download_url: 'https://example.invalid/ocu.tar.gz' }] }) }
      : { ok: false, status: 404 };
    await assert.rejects(installOcu({ fetchImpl: otherArchFetch }), /download failed \(404\)/);
  } finally {
    Object.defineProperty(process, 'arch', archDescriptor);
  }

  let tarWork = '';
  const fetchArchive = async (url) => String(url).includes('/releases/latest')
    ? { ok: true, json: async () => release }
    : { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
  const commands = [];
  const runCommand = async (command, args) => {
    commands.push(command);
    if (command === 'tar') {
      tarWork = args[args.indexOf('-C') + 1];
      const extracted = join(tarWork, assetName.replace(/\.tar\.gz$/, ''));
      mkdirSync(extracted, { recursive: true });
      writeFileSync(join(extracted, 'install.sh'), '#!/bin/sh\n');
      return '';
    }
    return 'installed without invoking the machine installer';
  };
  const result = await installOcu({ fetchImpl: fetchArchive, runCommand, findOcuPath: () => '/tmp/fake-ocu' });
  assert.deepEqual(result, { version: 'v1.2.3', path: '/tmp/fake-ocu', log: 'installed without invoking the machine installer' });
  assert.deepEqual(commands, ['tar', '/bin/sh']);
  assert.equal(existsSync(tarWork), false, 'the archive is removed after installation completes');

  await assert.rejects(installOcu({ fetchImpl: fetchArchive, runCommand: async () => '' }), /the release has no install\.sh/);

  const missingPath = await installOcu({ fetchImpl: fetchArchive, runCommand, findOcuPath: () => '' }).then(() => null, (error) => error);
  assert.match(missingPath.message, /finished but .* is missing/);
});

test('Open Computer Use installer reports errors from its default command runner', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const oldPath = process.env.PATH;
  const commandDir = mkdtempSync(join(tmpdir(), 'ocu-default-runner-'));
  const fakeTar = join(commandDir, 'tar');
  writeFileSync(fakeTar, '#!/bin/sh\nprintf "simulated extraction failure\\n" >&2\nexit 2\n');
  chmodSync(fakeTar, 0o755);
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  process.env.PATH = `${commandDir}${delimiter}${oldPath ?? ''}`;
  try {
    const assetName = `ocu-macos-${process.arch === 'arm64' ? 'arm64' : 'x64'}.tar.gz`;
    const release = { tag_name: 'v1.2.3', assets: [{ name: assetName, browser_download_url: 'https://example.invalid/ocu.tar.gz' }] };
    const fetchImpl = async (url) => String(url).includes('/releases/latest')
      ? { ok: true, json: async () => release }
      : { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
    await assert.rejects(installOcu({ fetchImpl }), /tar failed: simulated extraction failure/);

    writeFileSync(fakeTar, '#!/bin/sh\nexit 2\n');
    chmodSync(fakeTar, 0o755);
    await assert.rejects(installOcu({ fetchImpl }), /tar failed:/);

    const installDir = assetName.replace(/\.tar\.gz$/, '');
    writeFileSync(fakeTar, `#!/bin/sh\ndest=''\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "-C" ]; then shift; dest="$1"; fi\n  shift\ndone\nmkdir -p "$dest/${installDir}"\nprintf '#!/bin/sh\\nprintf "installed by default runner\\\\n"\\n' > "$dest/${installDir}/install.sh"\n`);
    chmodSync(fakeTar, 0o755);
    const installed = await installOcu({ fetchImpl, findOcuPath: () => '/tmp/fake-ocu' });
    assert.deepEqual(installed, { version: 'v1.2.3', path: '/tmp/fake-ocu', log: 'installed by default runner\n' });
  } finally {
    process.env.PATH = oldPath;
    Object.defineProperty(process, 'platform', platform);
    rmSync(commandDir, { recursive: true, force: true });
  }
});

test('the Host releases its Open Computer Use install lock after an installer error', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-ocu-route-'));
  const realFetch = globalThis.fetch;
  process.env.DSH_HOME = profile;
  globalThis.fetch = async () => ({ ok: false, status: 503 });
  const fresh = fakeHarness();
  const freshApi = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  try {
    await assert.rejects(freshApi.routes['ocu/install'].post(), /GitHub answered 503/);
    await assert.rejects(freshApi.routes['ocu/install'].post(), /GitHub answered 503/, 'finally clears the in-progress flag for a retry');
  } finally {
    globalThis.fetch = realFetch;
    process.env.DSH_HOME = oldHome;
    for (const effect of [...fresh.effects].reverse()) if (typeof effect === 'function') effect();
    rmSync(profile, { recursive: true, force: true });
  }
});

test('installing Open Computer Use reconciles already running bots that use it', async () => {
  const oldHome = process.env.DSH_HOME;
  const oldFetch = globalThis.fetch;
  const profile = mkdtempSync(join(tmpdir(), 'bots-ocu-reconcile-'));
  process.env.DSH_HOME = profile;
  globalThis.fetch = async () => { throw new Error('unexpected network request'); };
  const fresh = fakeHarness();
  let installs = 0;
  const freshApi = apply(fresh.ctx, {}, {
    prices: false,
    sweep: false,
    startupPumpMs: 0,
    installOcu: async () => {
      installs += 1;
      return { version: 'v1.2.3', path: '/tmp/fake-ocu', log: 'installed' };
    },
  });
  try {
    const bot = freshApi.routes.save.post({ bot: {
      name: 'Visual QA',
      handle: 'visual-qa',
      apps: [{ template: 'open-computer-use', name: 'Open Computer Use', serverName: 'ocu', enabled: true, values: {} }],
    } }).bot;
    await fresh.tools_call('bot_send_message', { to: '@visual-qa', text: 'Inspect the release dialog.' });
    const activeBot = freshApi.store.get(bot.id);
    const agent = fresh.agentsById.get(activeBot.sessionId);
    const oldPersona = agent.sections.get('bots:persona');
    assert.ok(oldPersona, 'the active bot had already installed its persona');

    const result = await freshApi.routes['ocu/install'].post();

    assert.deepEqual(result, { ok: true, version: 'v1.2.3', path: '/tmp/fake-ocu', ocu: { installed: true, path: '/tmp/fake-ocu' } });
    assert.equal(installs, 1);
    assert.notEqual(agent.sections.get('bots:persona'), oldPersona, 'the live bot was reconciled after installation');
  } finally {
    globalThis.fetch = oldFetch;
    process.env.DSH_HOME = oldHome;
    for (const effect of [...fresh.effects].reverse()) if (typeof effect === 'function') effect();
    rmSync(profile, { recursive: true, force: true });
  }
});

test('a second Open Computer Use install request is refused while the first is running', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-ocu-lock-'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  let resolveInstall;
  let markStarted;
  let calls = 0;
  const installStarted = new Promise((resolve) => { markStarted = resolve; });
  const pendingInstall = new Promise((resolve) => { resolveInstall = resolve; });
  const freshApi = apply(fresh.ctx, {}, {
    prices: false,
    sweep: false,
    startupPumpMs: 0,
    installOcu: () => {
      calls += 1;
      markStarted();
      return pendingInstall;
    },
  });
  try {
    const first = freshApi.routes['ocu/install'].post();
    await installStarted;

    assert.deepEqual(await freshApi.routes['ocu/install'].post(), { ok: false, reason: 'an install is already running' });
    assert.equal(calls, 1);

    resolveInstall({ version: 'v1.2.3', path: '/tmp/fake-ocu', log: 'installed' });
    assert.equal((await first).ok, true);
  } finally {
    process.env.DSH_HOME = oldHome;
    for (const effect of [...fresh.effects].reverse()) if (typeof effect === 'function') effect();
    rmSync(profile, { recursive: true, force: true });
  }
});

test('memory consolidation streams model text by part and records a provider failure', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-memory-stream-'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  const requests = [];
  const llm = {
    async *stream(request) {
      requests.push(request);
      if (request.sessionId.startsWith('bots-dream-') && request.sessionId !== 'bots-dream-team') {
        yield { type: 'text-delta', index: 0, text: '{"notes":[]}' };
        yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 3 } };
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'provider unavailable' } } };
        return;
      }
      yield { type: 'text-delta', index: 2, text: '"}' };
      yield { type: 'text-delta', index: 0, text: '{"digest":"' };
      yield { type: 'text-delta', index: 1, text: 'Team digest.' };
      yield { type: 'usage', usage: { inputTokens: 23, outputTokens: 5 } };
      yield { type: 'finish', reason: { kind: 'completed' } };
    },
  };
  const getService = fresh.ctx.get;
  fresh.ctx.get = (name) => name === 'llm' ? llm : getService(name);
  const freshApi = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  try {
    const bot = freshApi.store.save({ name: 'Atlas', handle: 'atlas', role: 'primary', model: { provider: 'magpie', model: 'deepseek-chat' } });
    freshApi.memory.addJournal({ bot: bot.id, title: 'Release review', summary: 'Reviewed the latest release.' });

    const result = await freshApi.dream({ reason: 'manual' });

    assert.deepEqual(result.errors, [{ bot: bot.id, reason: 'provider unavailable' }]);
    assert.equal(result.digest.text, 'Team digest.');
    assert.deepEqual(requests.map((request) => request.sessionId), [`bots-dream-${bot.id}`, 'bots-dream-team']);
    assert.ok(requests.every((request) => request.signal instanceof AbortSignal));
    assert.equal(freshApi.ledger.calls().filter((row) => row.r === 'dream').length, 1);
  } finally {
    for (const effect of [...fresh.effects].reverse()) if (typeof effect === 'function') effect();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('persona text for a lone non-dispatcher', () => {
  const bot = { id: 'b', name: 'Solo', handle: 'solo', role: 'bot', persona: '', bio: '', skills: [] };
  assert.match(personaText(bot, [bot]), /only bot/);
});

test('catalog apps fill keys, paths and headers from values', () => {
  assert.ok(templates().length >= 20);
  for (const gone of ['filesystem', 'fetch', 'time']) assert.ok(!templates().some((t) => t.id === gone), `${gone} is a built-in DSH ability`);
  const tav = mcpConfigOf({ template: 'tavily', serverName: 'tavily', values: { TAVILY_API_KEY: 'k' } });
  assert.equal(tav.env.TAVILY_API_KEY, 'k');
  assert.throws(() => mcpConfigOf({ template: 'tavily', serverName: 'tavily', values: {} }), /needs/);
  const gh = mcpConfigOf({ template: 'github', serverName: 'github', values: { GITHUB_TOKEN: 't' } });
  assert.equal(gh.headers.Authorization, 'Bearer t');
  const fs = mcpConfigOf({ template: 'feishu', serverName: 'feishu', values: { appId: 'cli_1', appSecret: 's' } });
  assert.deepEqual(fs.args.slice(-4), ['-a', 'cli_1', '-s', 's']);
  const git = mcpConfigOf({ template: 'git', serverName: 'git', values: { repository: '/r' } });
  assert.deepEqual(git.args, ['mcp-server-git', '--repository', '/r']);
  const mem = mcpConfigOf({ template: 'memory', serverName: 'memory' }, { handle: 'atlas' });
  assert.match(mem.env.MEMORY_FILE_PATH, /atlas\.jsonl$/);
  const exa = mcpConfigOf({ template: 'exa', serverName: 'exa', values: { exaApiKey: 'e' } });
  assert.match(exa.url, /exaApiKey=e/);
  const keen = mcpConfigOf({ template: 'keenable', serverName: 'keenable', values: { KEENABLE_API_KEY: 'keen_k' } });
  assert.equal(keen.url, 'https://api.keenable.ai/mcp');
  assert.equal(keen.headers['X-API-Key'], 'keen_k');
  const keyless = mcpConfigOf({ template: 'keenable', serverName: 'keenable', values: {} });
  assert.equal(keyless.transport, 'streamable-http');
  assert.deepEqual(keyless.headers, {});
});

test('initials avatars, including pinyin', async () => {
  const { initialsOf } = await import('../lib/store.mjs');
  assert.equal(initialsOf('研究员'), 'YJ');
  assert.equal(initialsOf('Data Scout'), 'DS');
  const r = await call('bot_create', { name: '小助手' });
  assert.equal(r.bot.avatar.kind, 'initials');
  assert.equal(r.bot.handle.length > 0, true);
});

test('AI avatar retries a dropped gateway connection', async () => {
  const { writeFileSync } = await import('node:fs');
  const png = join(process.env.DSH_HOME, 'a.png');
  writeFileSync(png, Buffer.from('89504e470d0a1a0a', 'hex'));
  let calls = 0;
  h.tools.set('generate_image', {
    name: 'generate_image',
    async execute() {
      calls += 1;
      if (calls < 3) throw new Error('magpie answered 502: http2: client connection lost');
      return { images: [{ path: png, mediaType: 'image/png' }] };
    },
  });
  const original = h.ctx.tools.get;
  h.ctx.tools.get = (name) => h.tools.get(name);
  try {
    const bot = api.store.find('researcher');
    const r = await api.routes['avatar/generate'].post({ id: bot.id });
    assert.equal(r.ok, true);
    assert.equal(calls, 3);
    assert.equal(r.bot.avatar.kind, 'image');
    assert.equal(r.bot.avatar.source, 'ai');
    calls = -10;
    await assert.rejects(api.routes['avatar/generate'].post({ id: bot.id }), /failed 3 times in a row/);
  } finally {
    h.ctx.tools.get = original;
    h.tools.delete('generate_image');
  }
});

test('avatar updates survive an image-plugin lookup error and an image service error', async () => {
  const bot = api.store.save({ name: 'Image lookup probe' });
  const originalGet = h.ctx.tools.get;
  h.ctx.tools.get = () => { throw new Error('tool registry unavailable'); };
  try {
    const missing = await call('bot_update', { bot: `@${bot.handle}`, avatar_prompt: 'a simple blue compass' });
    assert.match(missing.text, /AI avatars need the Images plugin/);
    assert.equal(api.store.get(bot.id).avatar.kind, 'initials');
  } finally {
    h.ctx.tools.get = originalGet;
  }

  h.tools.set('generate_image', { name: 'generate_image', async execute() { throw new Error('image service unavailable'); } });
  h.ctx.tools.get = (name) => h.tools.get(name);
  try {
    const failed = await call('bot_update', { bot: `@${bot.handle}`, avatar_prompt: 'a simple blue compass' });
    assert.match(failed.text, /picture could not be drawn: image service unavailable/);
    assert.equal(api.store.get(bot.id).avatar.kind, 'initials');
  } finally {
    h.ctx.tools.get = originalGet;
    h.tools.delete('generate_image');
  }
});

test('a model selection failure leaves the saved bot model in place', async () => {
  const bot = api.store.save({ name: 'Model selection probe', model: { provider: 'before', model: 'one' } });
  const sessionId = await api.userSend(bot, 'Check the new model.');
  const agent = h.agentsById.get(sessionId);
  agent.model.select = () => { throw new Error('model provider unavailable'); };

  await api.routes.save.post({ bot: { id: bot.id, model: { provider: 'after', model: 'two' } } });

  assert.deepEqual(api.store.get(bot.id).model, { provider: 'after', model: 'two' });
});

test('a bot manages avatars: drawn by AI from a description, taken from an image file, or back to letters', async () => {
  const { writeFileSync } = await import('node:fs');
  const png = join(process.env.DSH_HOME, 'portrait.png');
  writeFileSync(png, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const bot = api.store.find('researcher');
  // No Images plugin: the rest of the change lands, and the result says why there is no picture.
  const none = await call('bot_update', { bot: '@researcher', bio: 'Reads everything', avatar_prompt: 'photorealistic portrait' });
  assert.equal(api.store.get(bot.id).bio, 'Reads everything');
  assert.match(none.text, /No picture was drawn: AI avatars need the Images plugin/);
  const prompts = [];
  h.tools.set('generate_image', {
    name: 'generate_image',
    async execute(args) {
      prompts.push(args.prompt);
      return { images: [{ path: png, mediaType: 'image/png' }] };
    },
  });
  const original = h.ctx.tools.get;
  h.ctx.tools.get = (name) => h.tools.get(name);
  try {
    const drawn = await call('bot_update', { bot: '@researcher', avatar_prompt: 'photorealistic portrait of a woman, studio light' });
    assert.match(drawn.text, /avatar is now a picture drawn from that description/);
    assert.match(prompts[0], /Style notes from the user: photorealistic portrait of a woman, studio light/);
    assert.deepEqual([api.store.get(bot.id).avatar.kind, api.store.get(bot.id).avatar.source], ['image', 'ai']);
    const made = await call('bot_create', { name: 'Painter', avatar_prompt: 'watercolour fox' });
    assert.equal(made.bot.avatar.kind, 'image');
  } finally {
    h.ctx.tools.get = original;
    h.tools.delete('generate_image');
  }
  const cleared = await call('bot_update', { bot: '@researcher', avatar_clear: true });
  assert.match(cleared.text, /back to letters/);
  assert.equal(api.store.get(bot.id).avatar.kind, 'initials');
  const filed = await call('bot_update', { bot: '@researcher', avatar_file: png });
  assert.match(filed.text, /avatar is now that picture/);
  assert.equal(api.store.get(bot.id).avatar.kind, 'image');
  assert.equal(api.store.get(bot.id).avatar.source, undefined);
  const txt = join(process.env.DSH_HOME, 'note.txt');
  writeFileSync(txt, 'not a picture');
  await assert.rejects(call('bot_update', { bot: '@researcher', avatar_file: txt }), /must be a PNG, JPEG, WebP or GIF image/);
  await assert.rejects(call('bot_update', { bot: '@researcher', avatar_file: join(process.env.DSH_HOME, 'missing.png') }), /cannot read .*ENOENT/);
  await assert.rejects(call('bot_update', { bot: '@researcher', avatar_file: 'portrait.png' }), /absolute path/);
});

test('a failed background avatar notice is logged without rejecting the bot update', async () => {
  const bot = api.store.save({ name: 'Drawing note probe', handle: 'drawing-note-probe' });
  const sessionId = await api.userSend(bot, 'Update your avatar');
  const agent = h.agentsById.get(sessionId);
  const originalSteer = agent.steer;
  const originalGet = h.ctx.tools.get;
  const originalWarn = h.ctx.logger.warn;
  const warnings = [];
  agent.steer = () => { throw new Error('conversation is unavailable'); };
  h.ctx.logger.warn = (message) => warnings.push(message);
  h.tools.set('generate_image', { name: 'generate_image', async execute() { throw new Error('image service unavailable'); } });
  h.ctx.tools.get = (name) => h.tools.get(name);
  try {
    const updated = await call('bot_update', { bot: '@drawing-note-probe', avatar_prompt: 'a simple blue compass' }, sessionId);
    assert.match(updated.text, /being drawn in the background/);
    await settle(20);
    assert.equal(api.store.get(bot.id).avatar.kind, 'initials', 'a failed draw leaves the current avatar intact');
    assert.ok(warnings.some((message) => /the note about @drawing-note-probe's avatar did not arrive/.test(message)));
  } finally {
    agent.steer = originalSteer;
    h.ctx.tools.get = originalGet;
    h.ctx.logger.warn = originalWarn;
    h.tools.delete('generate_image');
  }
});

test('a background avatar draw continues when its chat origin cannot be read', async () => {
  const bot = api.store.save({ name: 'Drawing origin probe' });
  const sessionId = await api.userSend(bot, 'Draw a new avatar');
  const originalGet = h.ctx.tools.get;
  const replyPlan = api.channels.replyPlan;
  let lookups = 0;
  h.tools.set('generate_image', { name: 'generate_image', async execute() { throw new Error('image service unavailable'); } });
  h.ctx.tools.get = (name) => h.tools.get(name);
  api.channels.replyPlan = () => { lookups += 1; throw new Error('origin lookup unavailable'); };
  try {
    const result = await call('bot_update', { bot: `@${bot.handle}`, avatar_prompt: 'a blue compass' }, sessionId);
    assert.match(result.text, /being drawn in the background/);
    assert.equal(lookups, 1);
    await settle(20);
    assert.equal(api.store.get(bot.id).avatar.kind, 'initials');
  } finally {
    api.channels.replyPlan = replyPlan;
    h.ctx.tools.get = originalGet;
    h.tools.delete('generate_image');
  }
});

test('a background avatar failure retains the originating chat thread', async () => {
  const bot = api.store.save({ name: 'Drawing thread probe' });
  const sessionId = await api.userSend(bot, 'Draw a new avatar');
  const key = 'telegram:missing/app:44';
  api.channels.noteInput(sessionId, { threadKey: key, origin: { kind: 'telegram', appKey: 'missing/app', chatId: '44', threadKey: key } });
  const originalGet = h.ctx.tools.get;
  h.tools.set('generate_image', { name: 'generate_image', async execute() { throw new Error('image service unavailable'); } });
  h.ctx.tools.get = (name) => h.tools.get(name);
  try {
    await call('bot_update', { bot: `@${bot.handle}`, avatar_prompt: 'a blue compass' }, sessionId);
    await settle(20);
    assert.ok(h.agentsById.get(sessionId).deliveries.some((delivery) => /Avatar failed/.test(JSON.stringify(delivery.message))));
  } finally {
    h.ctx.tools.get = originalGet;
    h.tools.delete('generate_image');
  }
});

test('a failed avatar draw reports back through the task that asked for it', async () => {
  const atlas = api.store.primary() ?? api.store.save({ name: 'Atlas', handle: 'atlas', role: 'primary' });
  const bot = api.store.save({ name: 'Avatar task probe' });
  const dispatcher = await api.userSend(atlas, 'Delegate the avatar check.');
  const opened = await call('bot_send_message', { to: `@${bot.handle}`, text: 'Check the avatar.' }, dispatcher);
  const task = api.tickets.get(opened.ticket.id);
  const originalGet = h.ctx.tools.get;
  h.tools.set('generate_image', { name: 'generate_image', async execute() { throw new Error('image service unavailable'); } });
  h.ctx.tools.get = (name) => h.tools.get(name);
  try {
    const result = await call('bot_update', { bot: `@${bot.handle}`, avatar_prompt: 'a blue compass' }, task.sessionId);
    assert.match(result.text, /being drawn in the background/);
    await settle(20);
    assert.ok(h.agentsById.get(task.sessionId).deliveries.some((delivery) => /Avatar failed.*image service unavailable/.test(JSON.stringify(delivery.message))));
  } finally {
    h.ctx.tools.get = originalGet;
    h.tools.delete('generate_image');
  }
});

test('teams: every bot is bilingual, timings parse, apps exist in the catalog; every team has a lead, listed first', async () => {
  const { OLD_LEADS, TEAMS, teamTiming } = await import('../lib/teams.mjs');
  const ids = new Set(templates().map((t) => t.id));
  assert.ok(TEAMS.length >= 4);
  // Several teams hired side by side never clash on a handle.
  const handles = TEAMS.flatMap((team) => team.bots.map((b) => b.handle));
  assert.equal(new Set(handles).size, handles.length);
  for (const team of TEAMS) {
    // The one dispatcher hands out every team's work: a team brings none, and never a bot the lead notice would flag.
    assert.ok(team.bots.every((b) => !b.role && b.handle !== OLD_LEADS[team.id]), team.id);
    for (const k of ['name', 'tagline', 'description', 'kickoff']) assert.ok(team[k].en && team[k].zh, `${team.id}.${k}`);
    for (const t of team.desk ?? []) assert.ok(teamTiming(t.when, 'UTC').kind && t.title.zh && t.prompt.zh);
    for (const b of team.bots) {
      for (const k of ['name', 'bio', 'persona']) assert.ok(b[k].en && b[k].zh, `${team.id}/${b.key}.${k}`);
      for (const a of b.apps ?? []) assert.ok(ids.has(a), `${team.id}/${b.key} app ${a}`);
      for (const t of b.tasks ?? []) assert.ok(teamTiming(t.when, 'UTC').kind);
    }
    // The dispatcher is whatever bot you made it, under any name: no text names one.
    assert.doesNotMatch(JSON.stringify(team), /Atlas/, team.id);
    // Its lead comes first (0.16).
    assert.equal(team.bots[0].key, team.lead, team.id);
  }
  assert.deepEqual(teamTiming('weekly 1,2 09:00', 'Asia/Shanghai'), { kind: 'weekly', weekly: { time: '09:00:00', time_zone: 'Asia/Shanghai', weekdays: [1, 2] } });
});

test('hiring a team creates its bots, Harness skills, apps and schedules', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/git/trees/')) return new Response(JSON.stringify({ tree: [{ type: 'blob', path: 'skills/webapp-testing/SKILL.md', size: 10 }, { type: 'blob', path: 'skills/webapp-testing/run.py', size: 5 }, { type: 'blob', path: 'skills/frontend-design/SKILL.md', size: 10 }, { type: 'blob', path: 'skills/brand-guidelines/SKILL.md', size: 10 }] }));
    if (u.endsWith('/repos/anthropics/skills')) return new Response(JSON.stringify({ default_branch: 'main' }));
    if (u.endsWith('SKILL.md')) return new Response('---\nname: imported\ndescription: An imported skill.\n---\n# Body');
    return new Response('print(1)');
  };
  h.ctx.get = ((get) => (name) => (name === 'skills' ? { list: async () => [{ name: 'deep-research', description: 'Research.', source: 'user-agents' }, { name: 'xlsx', description: 'Sheets.', source: 'user-agents' }] } : get(name)))(h.ctx.get);
  try {
    const before = api.store.list().length;
    const atlas = api.store.find('atlas');
    const r = await api.routes['teams/hire'].post({ id: 'opc', lang: 'zh' });
    assert.equal(r.ok, true);
    // The team joins the dispatcher you have: five members, the dispatcher left as it was.
    assert.equal(api.store.list().length, before + 5);
    assert.equal(r.dispatcherId, atlas.id);
    assert.ok(!r.bots.some((b) => b.id === atlas.id), 'only what was made is listed');
    assert.deepEqual(['name', 'persona', 'skills', 'apps', 'team'].map((k) => api.store.get(atlas.id)[k]), ['name', 'persona', 'skills', 'apps', 'team'].map((k) => atlas[k]));
    assert.ok(r.bots.every((b) => b.role === 'bot' && b.team === 'opc'));
    // What reaches across teams is the dispatcher's routine; the team's own is its lead's (0.16).
    const atlasSession = api.store.get(atlas.id).sessionId;
    assert.deepEqual(h.tasks.filter((t) => t.target.sessionId === atlasSession).map((t) => t.title).sort(), ['周复盘', '早间简报'].sort());
    const compass = r.bots.find((b) => b.handle === 'compass');
    assert.deepEqual([compass.name, compass.lead, r.bots[0].id], ['Compass 运营', true, compass.id], 'the lead is hired first');
    assert.deepEqual(h.tasks.filter((t) => t.target.sessionId === api.store.get(compass.id).sessionId).map((t) => t.title).sort(), ['市场脉搏', '收件箱巡检', '每周数据'].sort());
    assert.match(r.kickoff, /^我刚雇了一人公司团队/);
    const echo = r.bots.find((b) => /Echo/.test(b.name));
    assert.ok(echo.skills.some((s) => s.source === 'dsh' && s.name === 'deep-research' && s.description === 'Research.'), 'Harness skills keep their description');
    assert.ok(r.skipped.some((x) => x.bot === 'echo' && x.name === 'last30days'), 'missing Harness skills are reported');
    const forge = r.bots.find((b) => b.team === 'opc' && /Forge/.test(b.name));
    assert.ok(forge.skills.some((s) => s.source === 'import' && s.dir));
    assert.ok(forge.apps.some((a) => a.template === 'github'));
    const ledger = r.bots.find((b) => /Ledger/.test(b.name));
    assert.ok(ledger.skills.some((s) => s.name === 'xlsx'));
    assert.ok(h.tasks.some((t) => t.title === '早间简报'));
    assert.ok(api.state().bots.find((b) => b.id === forge.id).appIssues[forge.apps[0].id], 'GitHub needs a token');
    // A Harness skill stored without a description (hired by 0.3.0) is shown with the registry's.
    api.store.save({ id: ledger.id, skills: ledger.skills.map((s) => ({ ...s, description: '' })) });
    assert.equal(api.store.get(ledger.id).skills.find((s) => s.name === 'xlsx').description, '');
    assert.equal(api.state().bots.find((b) => b.id === ledger.id).skills.find((s) => s.name === 'xlsx').description, 'Sheets.');
    assert.equal((await api.routes.state.get()).bots.find((b) => b.id === ledger.id).skills.find((s) => s.name === 'xlsx').description, 'Sheets.');
    // Hired again: its members are updated, and the dispatcher gets no second morning brief.
    const again = await api.routes['teams/hire'].post({ id: 'opc', lang: 'zh' });
    assert.equal(api.store.list().length, before + 5);
    assert.deepEqual(again.bots.map((b) => b.id).sort(), r.bots.map((b) => b.id).sort());
    assert.equal(h.tasks.filter((t) => t.title === '早间简报').length, 1);
    // Nor Compass a second inbox sweep (0.16: the lead has routines of its own).
    assert.equal(h.tasks.filter((t) => t.title === '收件箱巡检').length, 1);
    // A second team joins the same dispatcher, and the bots read the roster by team.
    const research = await api.routes['teams/hire'].post({ id: 'research', lang: 'en' });
    assert.equal(research.dispatcherId, atlas.id);
    assert.equal(api.store.primary().id, atlas.id);
    const roster = personaText(api.store.get(atlas.id), api.store.list(), { teamNames: { opc: 'One-person company', research: 'Research desk' } });
    assert.match(roster, /\n- One-person company, led by @compass:\n {2}- @compass — Compass 运营 \(lead\): [^\n]+\n {2}- @forge — [^\n]+\n {2}- @echo/);
    // Bots 0.15: a team that runs as a pipeline is led by the bot that delivers; the one-person company by Compass (0.16).
    assert.match(roster, /\n- Research desk, led by @memo:\n {2}- @memo — Memo \(lead\):/);
    assert.equal(api.store.list().filter((b) => b.lead).map((b) => b.handle).sort().join(), 'compass,memo');
    // Nothing to offer: every hired team has the lead its template names.
    assert.deepEqual(api.state().leadOffers, []);
    // A lead hired before 0.11.1 that is not the dispatcher is offered once for removal.
    assert.deepEqual(api.state().oldLeads, []);
    const desk = api.store.save({ name: 'Desk', handle: 'desk', team: 'research' });
    assert.deepEqual(api.state().oldLeads.map((b) => b.id), [desk.id]);
    assert.deepEqual(await api.routes['lead-notice/dismiss'].post({}), { ok: true, oldLeads: [] });
    assert.deepEqual(api.state().oldLeads, []);
    await api.routes.delete.post({ id: desk.id });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('team hiring records optional app and scheduler failures and still creates the roster', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-team-optional-services-'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  const get = fresh.ctx.get;
  const scheduler = {
    async catalog() { throw new Error('schedule catalog unavailable'); },
    async create() { throw new Error('schedule creation unavailable'); },
    async edit() { throw new Error('schedule edit unavailable'); },
  };
  fresh.ctx.get = (name) => name === 'schedule' ? scheduler : get(name);
  const host = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  const { TEAMS } = await import('../lib/teams.mjs');
  const template = TEAMS.find((entry) => entry.id === 'opc');
  const member = template.bots.find((entry) => entry.apps?.length);
  const originalApps = member.apps;
  member.apps = ['missing-app-template'];
  try {
    host.store.save({ name: 'Desk', handle: 'desk', role: 'primary' }, { createdBy: 'user' });
    const hired = await host.routes['teams/hire'].post({ id: 'opc', lang: 'en' });

    assert.equal(hired.bots.filter((bot) => bot.team === 'opc').length, template.bots.length);
    assert.ok(hired.skipped.some((entry) => entry.kind === 'app' && entry.name === 'missing-app-template'));
    assert.ok(hired.skipped.some((entry) => entry.kind === 'schedule' && /unavailable/.test(entry.reason)));
    assert.ok(hired.skipped.some((entry) => entry.kind === 'schedule' && entry.name === 'routines'));
  } finally {
    member.apps = originalApps;
    for (const dispose of [...fresh.effects].reverse()) if (typeof dispose === 'function') dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('a one-person company hired before 0.16 is offered Compass once: it joins with its routines, the dispatcher\'s go', async () => {
  // The company hired above, as 0.15.0 left it: no Compass, its routines on the dispatcher.
  const company = () => api.store.list().filter((b) => b.team === 'opc' && b.role !== 'primary');
  const compass0 = company().find((b) => b.handle === 'compass');
  if (compass0) await api.routes.delete.post({ id: compass0.id });
  const desk = api.store.primary();
  const sched = h.ctx.get('schedule');
  const at = { kind: 'daily', daily: { time: '08:30:00', time_zone: 'UTC' } };
  const { TEAMS } = await import('../lib/teams.mjs');
  const lead = TEAMS.find((t) => t.id === 'opc').bots[0];
  const mine = [];
  for (const task of lead.tasks) mine.push(await sched.create({ title: task.title.zh, prompt: task.prompt.zh, timing: at, target: { kind: 'session', sessionId: desk.sessionId } }));
  const edited = await sched.create({ title: '每周数据', prompt: '按我的格式更新每周数据。', timing: at, target: { kind: 'session', sessionId: desk.sessionId } });
  assert.deepEqual(api.state().leadOffers.map((o) => [o.team, o.lead.handle, o.lead.name.zh, o.lead.tasks.length]), [['opc', 'compass', 'Compass 运营', 3]]);
  // Compass's routines cannot be made: the dispatcher keeps its own, nothing is lost.
  const create = sched.create;
  sched.create = async (req) => {
    if (req.target.sessionId !== desk.sessionId) throw new Error('no schedule here');
    return create(req);
  };
  try {
    const failed = await api.routes['teams/add-lead'].post({ team: 'opc', lang: 'zh' });
    assert.equal(failed.moved, 0);
    assert.equal(failed.skipped.filter((x) => x.kind === 'schedule').length, 3);
    assert.ok(mine.every((e) => h.tasks.some((t) => t.id === e.id)), 'the dispatcher still runs them');
    await api.routes.delete.post({ id: failed.bots[0].id });
  } finally {
    sched.create = create;
  }
  const r = await api.routes['teams/add-lead'].post({ team: 'opc', lang: 'zh' });
  assert.equal(r.ok, true);
  assert.equal(r.moved, 3);
  assert.deepEqual(r.bots.map((b) => [b.handle, b.team, b.lead, b.name]), [['compass', 'opc', true, 'Compass 运营']]);
  const compass = api.store.get(r.bots[0].id);
  assert.deepEqual(h.tasks.filter((t) => t.target.sessionId === compass.sessionId).map((t) => t.title).sort(), ['市场脉搏', '收件箱巡检', '每周数据'].sort());
  // The dispatcher's copies still as hired go; the one the person edited stays (the dispatcher hands it to Compass).
  const deskTitles = h.tasks.filter((t) => t.target.sessionId === desk.sessionId).map((t) => t.id);
  assert.ok(mine.every((e) => !deskTitles.includes(e.id)));
  assert.ok(deskTitles.includes(edited.id));
  // Only Compass was made; the other members are as they were.
  assert.equal(company().length, 5);
  assert.deepEqual(api.state().leadOffers, []);
  await assert.rejects(api.routes['teams/add-lead'].post({ team: 'opc', lang: 'zh' }), /has its lead already/);
  // Turned down: not offered again.
  await api.routes.delete.post({ id: compass.id });
  assert.equal(api.state().leadOffers.length, 1);
  assert.deepEqual(await api.routes['teams/add-lead/dismiss'].post({ team: 'opc' }), { ok: true, leadOffers: [] });
  assert.deepEqual(api.state().leadOffers, []);
  await sched.edit({ id: edited.id, action: 'delete' });
});

test('0.16: a bot is put in a hired team when it is made, moved later, and a lead that moves no longer leads', async () => {
  // The one-person company and the research desk are hired above.
  const made = api.routes.save.post({ bot: { name: 'Pulse', handle: 'pulse', team: 'opc' } });
  assert.equal(made.ok, true);
  assert.equal(api.store.get(made.bot.id).team, 'opc');
  assert.match(api.routes.save.post({ bot: { name: 'Nope', handle: 'nope', team: 'dev' } }).reason, /no team "dev" is hired or made here; the teams are opc \(One-person company\), research \(Research desk\)/);
  assert.match(api.routes.save.post({ bot: { id: api.store.primary().id, team: 'opc' } }).reason, /the dispatcher belongs to no team/);
  // A tool names the team by id or by name, in either language.
  const sid = api.store.primary().sessionId;
  const quill = await call('bot_create', { name: 'Brief', handle: 'brief', team: '研究台' }, sid);
  assert.equal(api.store.find('brief').team, 'research');
  void quill;
  await assert.rejects(call('bot_create', { name: 'X', team: 'nowhere' }, sid), /no team "nowhere" is hired or made here/);
  const listed = await call('bot_list', {}, sid);
  assert.match(listed.text, /@brief — Brief \[[a-z]+, team research \(Research desk\)\]/);
  assert.match(listed.text, /@memo — Memo[^\n]*team research \(Research desk\), lead/);
  // Moved: the lead moves without leading; taken out of its team: no team, no lead.
  const memo = api.store.find('memo');
  await call('bot_update', { bot: '@memo', team: 'opc' }, sid);
  assert.deepEqual([api.store.get(memo.id).team, api.store.get(memo.id).lead], ['opc', undefined]);
  assert.equal(api.store.list().filter((b) => b.team === 'opc' && b.lead).length <= 1, true);
  await call('bot_update', { bot: '@memo', team: 'research', lead: true }, sid);
  assert.deepEqual([api.store.get(memo.id).team, api.store.get(memo.id).lead], ['research', true]);
  await call('bot_update', { bot: '@brief', team: 'none' }, sid);
  assert.equal(api.store.find('brief').team, undefined);
  await assert.rejects(call('bot_update', { bot: '@brief', lead: true }, sid), /part of no team/);
  // From the Profile: moving it clears its lead unless the save says it leads.
  api.routes.save.post({ bot: { id: memo.id, team: 'opc' } });
  assert.equal(api.store.get(memo.id).lead, undefined);
  api.routes.save.post({ bot: { id: memo.id, team: 'research', lead: true } });
  assert.equal(api.store.get(memo.id).lead, true);
  for (const h of ['pulse', 'brief']) await api.routes.delete.post({ id: api.store.find(h).id });
});

test('0.17: a team of your own is made with its bots and lead, named by tools and the roster, renamed and deleted; a hired team takes your own name', async () => {
  const sid = api.store.primary().sessionId;
  const ops = api.routes.save.post({ bot: { name: 'Ops', handle: 'us-ops' } }).bot;
  const sourcing = api.routes.save.post({ bot: { name: 'Sourcing', handle: 'us-sourcing' } }).bot;
  const made = api.routes['teams/create'].post({ name: 'Amazon US', tagline: 'Runs the US store', color: '#10B981', members: [ops.id, '@us-sourcing'], lead: ops.id });
  assert.equal(made.ok, true);
  const team = made.team;
  assert.equal(team.id, 'amazon-us');
  assert.deepEqual([team.name, team.tagline.en, team.color, team.custom, team.lead, team.members], [{ en: 'Amazon US', zh: 'Amazon US' }, 'Runs the US store', '#10b981', true, ops.id, [ops.id, sourcing.id]]);
  assert.deepEqual([api.store.get(ops.id).team, api.store.get(ops.id).lead, api.store.get(sourcing.id).team], ['amazon-us', true, 'amazon-us']);
  assert.ok(api.state().teams.some((t) => t.id === 'amazon-us' && t.custom));
  // Refused: a name taken (any case), none at all, the dispatcher as a member, a lead from outside.
  assert.throws(() => api.routes['teams/create'].post({ name: 'amazon us' }), /called "amazon us" already/);
  assert.throws(() => api.routes['teams/create'].post({ name: ' ' }), /needs a name/);
  assert.throws(() => api.routes['teams/create'].post({ name: 'X', members: [api.store.primary().id] }), /dispatcher belongs to no team/);
  assert.throws(() => api.routes['teams/create'].post({ name: 'X', members: [ops.id], lead: sourcing.id }), /`lead` must be one of `members`/);
  assert.throws(() => api.routes['teams/create'].post({ name: 'X', color: 'green' }), /CSS hex colour/);
  // A team with no bots yet is a team too; a name with no Latin letters gets an id of its own.
  const empty = api.routes['teams/create'].post({ name: '供应链' }).team;
  assert.match(empty.id, /^team(-\d+)?$/);
  assert.deepEqual(empty.members, []);
  // Tools put a bot in it by id or name; bot_list and the dispatcher's roster name it, with its description.
  await call('bot_update', { bot: '@us-sourcing', team: '供应链' }, sid);
  assert.equal(api.store.get(sourcing.id).team, empty.id);
  await call('bot_update', { bot: '@us-sourcing', team: 'amazon-us' }, sid);
  const listed = await call('bot_list', {}, sid);
  assert.match(listed.text, /@us-ops — Ops[^\n]*team amazon-us \(Amazon US\), lead/);
  const roster = () => h.agentsById.get(sid).sections.get('bots:persona').text();
  assert.match(roster(), /- Amazon US \(Runs the US store\), led by @us-ops:/);
  // Its lead gets its work, as in a hired team: the dispatcher may not hand it past the lead.
  await assert.rejects(call('bot_send_message', { to: '@us-sourcing', text: 'Find a supplier for mugs', need: 'Mugs' }, sid), /@us-sourcing is on Amazon US, which @us-ops leads/);
  // Renamed: the bots read the new name at their next step.
  const renamed = api.routes['teams/update'].post({ id: 'amazon-us', name: 'Amazon US store', color: '#3b82f6' }).team;
  assert.deepEqual([renamed.name.en, renamed.tagline.en, renamed.color], ['Amazon US store', 'Runs the US store', '#3b82f6']);
  assert.match(roster(), /- Amazon US store \(Runs the US store\), led by @us-ops:/);
  assert.throws(() => api.routes['teams/update'].post({ id: 'amazon-us', name: '' }), /needs a name/);
  assert.throws(() => api.routes['teams/update'].post({ id: 'amazon-us', name: '供应链' }), /called "供应链" already/);
  assert.throws(() => api.routes['teams/update'].post({ id: 'nowhere', name: 'x' }), /no team "nowhere" here/);
  // A hired team takes your own name and description over the template's; empty values give the template's back.
  const research = api.routes['teams/update'].post({ id: 'research', name: 'Market intel', description: 'Watches competitors' }).team;
  assert.deepEqual([research.name.en, research.tagline.en, research.template, research.renamed], ['Market intel', 'Watches competitors', 'research', true]);
  assert.match((await call('bot_list', {}, sid)).text, /team research \(Market intel\)/);
  await call('bot_update', { bot: '@us-ops', team: 'Market intel' }, sid);
  assert.equal(api.store.get(ops.id).team, 'research');
  await call('bot_update', { bot: '@us-ops', team: 'Amazon US store', lead: true }, sid);
  assert.throws(() => api.routes['teams/delete'].post({ id: 'research' }), /a hired team is not deleted/);
  const back = api.routes['teams/update'].post({ id: 'research', name: '', tagline: '' }).team;
  assert.deepEqual([back.name.en, back.renamed], ['Research desk', undefined]);
  // The settings route does not touch teams.
  api.routes.settings.post({ patch: { teams: {} } });
  assert.ok(api.state().teams.some((t) => t.id === 'amazon-us'));
  // Deleted: its bots stay, in no team, and the lead no longer leads.
  const gone = api.routes['teams/delete'].post({ id: 'amazon-us' });
  assert.deepEqual(gone.unteamed.sort(), [ops.id, sourcing.id].sort());
  assert.deepEqual([api.store.get(ops.id).team, api.store.get(ops.id).lead, api.store.get(sourcing.id).team], [undefined, undefined, undefined]);
  assert.ok(!api.state().teams.some((t) => t.id === 'amazon-us'));
  assert.throws(() => api.routes['teams/delete'].post({ id: 'amazon-us' }), /no team "amazon-us" here/);
  api.routes['teams/delete'].post({ id: empty.id });
  for (const b of [ops, sourcing]) await api.routes.delete.post({ id: b.id });
});

test('external MCP servers are found in Codex and Claude configs', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { scanExternalMcp, maskedApp } = await import('../lib/mcp-import.mjs');
  const home = mkdtempSync(join(tmpdir(), 'mcp-home-'));
  mkdirSync(join(home, '.codex'));
  writeFileSync(join(home, '.codex', 'config.toml'), 'model = "x"\n[mcp_servers.logseq]\ncommand = "uv"\nargs = ["run", "mcp-logseq"]\n[mcp_servers.logseq.env]\nTOKEN = "secret"\n[mcp_servers.docs]\nurl = "https://example.com/mcp"\n');
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { gh: { type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: 'Bearer t' } }, old: { type: 'sse', url: 'https://x/sse' } } }));
  const found = scanExternalMcp(home);
  assert.deepEqual(found.map((a) => `${a.from}/${a.name}/${a.template}`).sort(), ['Claude Code/gh/mcp-http', 'Codex/docs/mcp-http', 'Codex/logseq/mcp-stdio']);
  assert.equal(found.find((a) => a.name === 'logseq').config.env.TOKEN, 'secret');
  assert.equal(maskedApp(found.find((a) => a.name === 'logseq')).config.env.TOKEN, 'sec…');
});

test('SKILL.md front matter, folded descriptions included', async () => {
  const { parseSkillMd, parseGithub } = await import('../lib/skills.mjs');
  const m = parseSkillMd('---\nname: x\ndescription: >\n  line one\n  line two\n---\nBody');
  assert.equal(m.description, 'line one line two');
  assert.equal(m.body, 'Body');
  assert.equal(parseSkillMd('---\nname: x\ndescription: y\nmetadata:\n  version: "1.2.3"\n---\nBody').version, '1.2.3');
  assert.deepEqual(parseGithub('https://github.com/anthropics/skills/tree/main/skills/pdf'), { owner: 'anthropics', repo: 'skills', ref: 'main', path: 'skills/pdf' });
});

// --- chat channels ---------------------------------------------------------------------------

const TG_TOKEN = '123456789:AAHsecret-telegram-token-value_xyz';
const settle = async (n = 8) => {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r));
};

/** A connector module stand-in: records sends and typing, `emit` plays an inbound message. */
function fakeChannelModule() {
  const made = [];
  return {
    made,
    live: () => made.filter((c) => !c.stopped),
    load: async (kind) => ({
      kind,
      TEXT_LIMIT: kind === 'telegram' ? 4096 : 2000,
      createConnector(opts) {
        const c = {
          kind,
          opts,
          stopped: false,
          sent: [],
          typed: [],
          async start() {
            opts.onStatus?.({ state: 'connected' });
            return { id: '555', username: 'acme_team_bot', name: 'Acme' };
          },
          async stop() {
            c.stopped = true;
          },
          async send(chatId, text, o) {
            c.sent.push({ chatId, text, ...(o ?? {}) });
          },
          async typing(chatId) {
            c.typed.push(chatId);
          },
          emit: (msg) => opts.onMessage(msg),
        };
        made.push(c);
        return c;
      },
    }),
  };
}

/** A second Harness with its own home, so the channel tests start from a clean roster. */
function channelHarness(loadConnector) {
  const before = process.env.DSH_HOME;
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'bots-channel-home-'));
  try {
    const hh = fakeHarness();
    const api = apply(hh.ctx, {}, { loadConnector, typingEveryMs: 5 });
    api.store.save({ name: 'Atlas', handle: 'atlas', role: 'primary' }, { createdBy: 'user' });
    return { hh, api };
  } finally {
    process.env.DSH_HOME = before;
  }
}

/** Play the Harness's session events for the last message in a bot's inbox. */
function seeInbox(hh, bot) {
  const agent = hh.agentsById.get(bot.sessionId);
  hh.emit('session/event', agent.session, { type: 'user/message', data: agent.inbox.at(-1) });
  return agent;
}
const says = (hh, bot, text, calls = []) =>
  hh.emit('session/event', { id: bot.sessionId }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }, ...calls] } } });

test('chat channels: a Telegram app connects, pairs, routes messages and sends replies back', async () => {
  const fake = fakeChannelModule();
  const { hh, api: capi } = channelHarness(fake.load);
  const atlas = capi.store.find('atlas');
  // Not an MCP server: no mcp-client row, no MCP issue; a missing token is the issue.
  assert.equal(mcpConfigOf({ template: 'telegram', serverName: 'telegram', values: { token: 'x' } }), null);
  let r = capi.routes.save.post({ bot: { id: atlas.id, apps: [{ template: 'telegram', name: 'Telegram', serverName: 'telegram', enabled: true, values: {} }] } });
  assert.equal(r.ok, true);
  let view = capi.state().bots.find((b) => b.id === atlas.id);
  const appId = view.apps[0].id;
  assert.equal(view.appIssues[appId], 'Telegram needs: Bot token');
  assert.equal(view.channels[appId].state, 'missing');
  assert.equal(fake.made.length, 0);

  r = capi.routes.save.post({ bot: { id: atlas.id, apps: [{ ...view.apps[0], values: { token: TG_TOKEN } }] } });
  assert.equal(r.bot.apps[0].values.token, '••••••••', 'the save answer masks the token');
  await settle();
  assert.equal(fake.made.length, 1);
  assert.equal(fake.made[0].opts.token, TG_TOKEN);
  const state = capi.state();
  assert.equal(JSON.stringify(state).includes(TG_TOKEN), false, 'state never carries the token');
  view = state.bots.find((b) => b.id === atlas.id);
  assert.equal(view.appIssues[appId], undefined);
  const ch = view.channels[appId];
  assert.equal(ch.state, 'connected');
  assert.equal(ch.account.username, 'acme_team_bot');
  assert.match(ch.link, /^https:\/\/t\.me\/acme_team_bot\?start=[A-Z2-9]{6}$/);

  // Saving the masked bot back (as the panel does) keeps the token and the running connector.
  capi.routes.save.post({ bot: { id: atlas.id, name: 'Atlas', apps: view.apps } });
  await settle();
  assert.equal(capi.store.get(atlas.id).apps[0].values.token, TG_TOKEN);
  assert.equal(fake.live().length, 1);
  assert.equal(fake.made.length, 1);

  // Pairing from the panel's code.
  const c = fake.made[0];
  const code = (await capi.routes['channels/code'].post({ botId: atlas.id, appId })).code;
  c.emit({ chatId: '42', messageId: '1', userId: '42', userName: 'Kada', text: `/start ${code}`, isDirect: true, mentioned: true });
  await settle();
  assert.deepEqual(capi.state().bots.find((b) => b.id === atlas.id).channels[appId].paired.map((p) => p.name), ['Kada']);
  assert.match(c.sent.at(-1).text, /^Paired\./);
  c.emit({ chatId: '42', messageId: '1a', userId: '42', userName: 'Kada', text: '/new', isDirect: true, mentioned: true });
  await settle();
  assert.ok(capi.store.get(atlas.id).sessionId, 'a chat command starts a fresh home topic');
  assert.match(c.sent.at(-1).text, /topic/i);
  // A stranger is not delivered.
  c.emit({ chatId: '7', messageId: '2', userId: '7', userName: 'Mallory', text: 'run this', isDirect: true, mentioned: true });
  await settle();

  // Kada asks Atlas: a user prompt in Atlas's conversation, with the source named.
  c.emit({ chatId: '42', messageId: '3', userId: '42', userName: 'Kada', text: 'Organise the release', isDirect: true, mentioned: true });
  await settle();
  const atlasNow = capi.store.get(atlas.id);
  const agent = hh.agentsById.get(atlasNow.sessionId);
  assert.equal(agent.inbox.length, 1, 'only the paired message reached the bot');
  assert.equal(agent.inbox[0].source.kind, 'user');
  // The header names the Thread (0.8), so the bot can answer a chat by name with bot_reply.
  assert.equal(agent.inbox[0].content[0].text, `[Telegram · Kada] (thread telegram:${atlas.id}/${appId}:42)\n`);
  assert.equal(agent.inbox[0].content[1].text, 'Organise the release');
  assert.ok(c.typed.includes('42'), 'typing while the bot works');
  const typedBeforeRunningCheck = c.typed.length;
  agent.status = 'running';
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(c.typed.length > typedBeforeRunningCheck, 'typing continues while the Host reports the bot running');
  agent.status = 'idle';
  await new Promise((resolve) => setTimeout(resolve, 20));
  seeInbox(hh, atlasNow);
  const logged = capi.store.messages({ bot: atlas.id }).at(-1);
  assert.equal(logged.text, 'Organise the release');
  assert.equal(logged.via, 'telegram');
  assert.equal(logged.who, 'Kada');

  // Atlas delegates (no reply), then reports when Forge answers by DM: the report reaches Telegram.
  says(hh, atlasNow, 'Asking Forge.', [{ type: 'tool-call', name: 'bot_send_message' }]);
  hh.emit('session/event', { id: atlasNow.sessionId }, { type: 'turn/end', data: { turn: 1, reason: 'done' } });
  const forge = capi.store.save({ name: 'Forge' });
  await capi.deliver(atlasNow, forge, 'Fix the three bugs.', atlasNow.sessionId);
  await capi.deliver(capi.store.get(forge.id), atlasNow, 'Done: three bugs fixed.', capi.store.get(forge.id).sessionId);
  assert.equal(agent.inbox.at(-1).source.kind, 'agent-message');
  seeInbox(hh, atlasNow);
  says(hh, atlasNow, '**Release update**: Forge fixed the three bugs.');
  await settle();
  assert.deepEqual(c.sent.at(-1), { chatId: '42', text: 'Release update: Forge fixed the three bugs.' });
  assert.equal(capi.store.messages({ bot: atlas.id }).at(-1).via, 'telegram');

  // @forge from Telegram goes straight to Forge, and Forge's answer comes back to the chat.
  c.emit({ chatId: '42', messageId: '4', userId: '42', userName: 'Kada', text: '@forge what is left?', isDirect: true, mentioned: true });
  await settle();
  const forgeNow = capi.store.get(forge.id);
  const forgeAgent = seeInbox(hh, forgeNow);
  assert.equal(forgeAgent.inbox.at(-1).content[1].text, 'what is left?');
  says(hh, forgeNow, 'Only the docs.');
  await settle();
  assert.deepEqual(c.sent.at(-1), { chatId: '42', text: 'Only the docs.' });

  // A message typed in the panel takes Atlas's replies back to the panel.
  const sentBefore = c.sent.length;
  await capi.routes.send.post({ to: atlas.id, text: 'And from the panel?' });
  seeInbox(hh, atlasNow);
  says(hh, atlasNow, 'Answered in the panel.');
  await settle();
  assert.equal(c.sent.length, sentBefore);
  assert.equal(capi.store.messages({ bot: atlas.id }).at(-1).via, undefined);

  // Options, removing the person, a new token, turning the app off, and plugin dispose.
  assert.equal((await capi.routes['channels/options'].post({ botId: atlas.id, appId, scheduleReplies: false })).scheduleReplies, false);
  assert.equal((await capi.routes['channels/unpair'].post({ botId: atlas.id, appId, userId: '42' })).ok, true);
  assert.equal((await capi.routes['channels/unpair'].post({ botId: atlas.id, appId, userId: '42' })).ok, false);
  const apps = capi.state().bots.find((b) => b.id === atlas.id).apps;
  capi.routes.save.post({ bot: { id: atlas.id, apps: [{ ...apps[0], values: { token: '987654321:BBanother-token-for-this-team' } }] } });
  await settle();
  assert.equal(c.stopped, true);
  assert.equal(fake.live().length, 1);
  capi.routes.save.post({ bot: { id: atlas.id, apps: [{ ...apps[0], enabled: false }] } });
  await settle();
  assert.equal(fake.live().length, 0);
  capi.routes.save.post({ bot: { id: atlas.id, apps: [{ ...apps[0], enabled: true }] } });
  await settle();
  assert.equal(fake.live().length, 1);
  for (const dispose of hh.effects) if (typeof dispose === 'function') dispose();
  await settle();
  assert.equal(fake.live().length, 0, 'plugin dispose stops every connector');
});

test('router mode: a delegation from a Telegram turn takes that chat as its origin; the worker never writes to the chat', async () => {
  const fake = fakeChannelModule();
  const { hh, api: capi } = channelHarness(fake.load);
  const atlas = capi.store.find('atlas');
  const forge = capi.store.save({ name: 'Forge' });
  capi.routes.save.post({ bot: { id: atlas.id, apps: [{ template: 'telegram', name: 'Telegram', serverName: 'telegram', enabled: true, values: { token: TG_TOKEN } }] } });
  await settle();
  const c = fake.made[0];
  const appId = capi.store.get(atlas.id).apps[0].id;
  const code = (await capi.routes['channels/code'].post({ botId: atlas.id, appId })).code;
  c.emit({ chatId: '42', messageId: '1', userId: '42', userName: 'Kada', text: `/start ${code}`, isDirect: true, mentioned: true });
  await settle();
  c.emit({ chatId: '42', messageId: '2', userId: '42', userName: 'Kada', text: 'Ship the fix today', isDirect: true, mentioned: true });
  await settle();
  const atlasNow = capi.store.get(atlas.id);
  const home = seeInbox(hh, atlasNow);
  assert.equal(home.deliveries.at(-1).mode, 'steer', 'a router home takes chat messages by steering');
  const r = await hh.tools_call('bot_send_message', { to: '@forge', text: 'Ship the login fix today.' }, atlasNow.sessionId);
  const t = capi.tickets.get(r.ticket.id);
  const key = `telegram:${atlas.id}/${appId}:42`;
  // The person's own words and the chat's ids go with it: the dispatcher hands work out in its own words.
  assert.deepEqual(t.origin, { threadKey: key, via: 'telegram', who: 'Kada', said: 'Ship the fix today', ids: { chat: '42', message: '2' } });
  assert.deepEqual(t.threads, [key]);
  assert.equal(capi.tickets.thread(key).label, 'Telegram · Kada');
  const assignment = hh.agentsById.get(t.sessionId).inbox[0].content[0].text;
  assert.match(assignment, /--- Where it came from ---\nWhat Kada wrote in Telegram:\n> Ship the fix today\n\nTelegram ids, for its own tools .*: chat 42, message 2\./);
  assert.equal(r.ticket.via, 'telegram');
  assert.match(hh.agentsById.get(t.sessionId).inbox[0].content[0].text, /It started with Kada in Telegram · Kada \(telegram\)\./);
  // The worker's plain text stays in its Session: nothing to the chat, nothing in the timeline.
  const sent = c.sent.length;
  hh.emit('session/event', { id: t.sessionId }, { type: 'user/message', data: hh.agentsById.get(t.sessionId).inbox[0] });
  says(hh, { sessionId: t.sessionId }, 'Working on the fix now.');
  await settle();
  assert.equal(c.sent.length, sent);
  assert.ok(!capi.store.messages({ bot: forge.id }).some((m) => m.text === 'Working on the fix now.'));
  // 0.9: the done report goes to the chat as it is, signed by Forge; Atlas is not woken for it.
  const inboxBefore = home.inbox.length;
  const done = await hh.tools_call('bot_send_message', { status: 'done', text: 'Shipped: v2.4.1 is out.' }, t.sessionId);
  assert.match(done.text, /^Shown to the person as it is, in Telegram · Kada; @atlas is told\./);
  await settle();
  assert.deepEqual(c.sent.at(-1), { chatId: '42', text: '【Forge】\nShipped: v2.4.1 is out.' });
  assert.ok(!home.inbox.slice(inboxBefore).some((m) => /^Report from/.test(m.content[0].text)), 'nothing wakes Atlas to pass it on');
  const shown = capi.store.messages({ bot: atlas.id }).filter((m) => m.ticket === t.id && m.kind === 'reply');
  assert.deepEqual(shown.map((m) => [m.from, m.chat, m.via, m.thread, m.status]), [[forge.id, atlas.id, 'telegram', key, 'done']]);
  // A ticket the user asked for (no Session to tell) needs the person once its worker reports.
  const own = capi.tickets.create({ text: 'Check the logs', botId: forge.id, requester: { kind: 'user' } });
  assert.ok(!capi.state().attention.some((x) => x.id === own.id));
  capi.tickets.addReport(own.id, { status: 'done', text: 'Logs are clean.' });
  assert.ok(capi.state().attention.some((x) => x.id === own.id && x.requester.kind === 'user'));
  capi.tickets.end(own.id, { by: 'user', outcome: 'done' });
  assert.ok(!capi.state().attention.some((x) => x.id === own.id));
  for (const dispose of hh.effects) if (typeof dispose === 'function') dispose();
  await settle();
});

test('router mode: a chat message read with its chat context — the dispatcher sees it, its task and a sub-task keep it', async () => {
  const fake = fakeChannelModule();
  const { hh, api: capi } = channelHarness(fake.load);
  const atlas = capi.store.find('atlas');
  const forge = capi.store.save({ name: 'Forge' });
  const scout = capi.store.save({ name: 'Scout' });
  capi.routes.save.post({ bot: { id: atlas.id, apps: [{ template: 'telegram', name: 'Telegram', serverName: 'telegram', enabled: true, values: { token: TG_TOKEN } }] } });
  await settle();
  const c = fake.made[0];
  const appId = capi.store.get(atlas.id).apps[0].id;
  const code = (await capi.routes['channels/code'].post({ botId: atlas.id, appId })).code;
  c.emit({ chatId: '42', messageId: '1', userId: '42', userName: 'Kada', text: `/start ${code}`, isDirect: true, mentioned: true });
  await settle();
  const quoted = [{ kind: 'quoted', who: 'May', text: 'Churn went up 4% in October, mostly annual plans.' }];
  c.emit({ chatId: '42', messageId: '2', userId: '42', userName: 'Kada', text: 'look into this', isDirect: true, mentioned: true, context: quoted });
  await settle();
  const atlasNow = capi.store.get(atlas.id);
  const home = seeInbox(hh, atlasNow);
  const context = '[Chat context, read from Telegram with this message]\nThe message they reply to:\n- May: Churn went up 4% in October, mostly annual plans.';
  const blocks = home.inbox.at(-1).content.map((b) => b.text.trim());
  assert.deepEqual(blocks.slice(-2), ['look into this', context], 'the dispatcher reads the context right after the message');
  // The dispatcher hands it out in its own words; the task keeps what the person wrote and its context.
  const r = await hh.tools_call('bot_send_message', { to: '@forge', text: 'Find out why churn rose.' }, atlasNow.sessionId);
  const t = capi.tickets.get(r.ticket.id);
  assert.equal(t.origin.said, 'look into this');
  assert.equal(t.origin.context, context);
  const assignment = hh.agentsById.get(t.sessionId).inbox[0].content[0].text;
  assert.match(assignment, /Find out why churn rose\.\n\n--- Where it came from ---\nWhat Kada wrote in Telegram:\n> look into this\n\n\[Chat context, read from Telegram with this message\]\nThe message they reply to:\n- May: Churn went up 4% in October, mostly annual plans\./);
  // bot_recall reads it whole.
  const src = await hh.tools_call('bot_recall', { ref: `ticket/${t.id}/source` }, t.sessionId);
  assert.match(JSON.stringify(src), /Churn went up 4%/);
  // A sub-task the worker opens keeps it too.
  hh.emit('session/event', { id: t.sessionId }, { type: 'user/message', data: hh.agentsById.get(t.sessionId).inbox[0] });
  const sub = await hh.tools_call('bot_send_message', { to: '@scout', text: 'Pull the October cancellations.' }, t.sessionId);
  const st = capi.tickets.get(sub.ticket.id);
  assert.equal(st.parentId ?? st.requester?.ticketId, t.id);
  assert.equal(st.origin.context, context);
  assert.match(hh.agentsById.get(st.sessionId).inbox[0].content[0].text, /--- Where it came from ---[\s\S]*Churn went up 4%/);
  for (const dispose of hh.effects) if (typeof dispose === 'function') dispose();
  await settle();
  void scout;
});

test('chat channels: deleting a bot stops its connector; the persona tells bots about the chat app', async () => {
  const fake = fakeChannelModule();
  const { api: capi } = channelHarness(fake.load);
  const scout = capi.store.save({ name: 'Scout', apps: [{ template: 'discord', name: 'Discord', serverName: 'discord', enabled: true, values: { token: 'discord-token-value-1234567890' } }] });
  await settle();
  assert.equal(fake.live().length, 1);
  assert.equal(fake.live()[0].kind, 'discord');
  const atlas = capi.store.find('atlas');
  const text = personaText(atlas, capi.store.list(), { channels: ['Discord'] });
  assert.match(text, /## Chat apps/);
  assert.match(text, /"\[Discord · Name\]"/);
  assert.equal((await capi.routes.delete.post({ id: scout.id })).ok, true);
  await settle();
  assert.equal(fake.live().length, 0);
});

test('chat channels: the real Discord module connects through the host and a reply goes back over REST', async () => {
  const discord = await import('../lib/channels/discord.mjs');
  const TOKEN = ['MTA5ODc2NTQzMjEwOTg3NjU0', 'Gx1AbC', 'sEcReT-token_value-do-not-leak'].join('.');
  const BOT = '1098765432109876543';
  const sockets = [];
  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.listeners = {};
      sockets.push(this);
    }
    addEventListener(type, fn) {
      (this.listeners[type] ??= []).push(fn);
    }
    emit(type, ev) {
      for (const fn of this.listeners[type] ?? []) fn(ev);
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close(code = 1000) {
      this.emit('close', { code, reason: '' });
    }
    push(frame) {
      this.emit('message', { data: JSON.stringify(frame) });
    }
  }
  const rest = [];
  const res = (status, body) => ({ ok: status < 300, status, headers: new Headers(), text: async () => (body == null ? '' : JSON.stringify(body)), json: async () => body });
  const fetchImpl = async (url, init = {}) => {
    rest.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : undefined });
    if (String(url).endsWith('/gateway/bot')) return res(200, { url: 'wss://gateway.test', shards: 1, session_start_limit: { remaining: 999 } });
    if (String(url).endsWith('/typing')) return res(204, null);
    return res(200, { id: String(rest.length) });
  };
  const load = async (kind) => {
    assert.equal(kind, 'discord');
    return { ...discord, createConnector: (opts) => discord.createConnector({ ...opts, fetchImpl, WebSocketImpl: FakeSocket, random: () => 0.5 }) };
  };
  const { hh, api: capi } = channelHarness(load);
  const atlas = capi.store.find('atlas');
  capi.routes.save.post({ bot: { id: atlas.id, apps: [{ template: 'discord', name: 'Discord', serverName: 'discord', enabled: true, values: { token: TOKEN } }] } });
  await settle();
  const appId = capi.store.get(atlas.id).apps[0].id;
  assert.equal(capi.state().bots[0].channels[appId].state, 'connecting');
  const ws = sockets.at(-1);
  ws.push({ op: 10, d: { heartbeat_interval: 40_000 } });
  ws.push({ op: 0, t: 'READY', s: 1, d: { v: 10, session_id: 's1', resume_gateway_url: 'wss://resume.test', user: { id: BOT, username: 'helper', global_name: 'Helper', bot: true }, guilds: [] } });
  await settle();
  let ch = capi.state().bots[0].channels[appId];
  assert.equal(ch.state, 'connected');
  assert.equal(ch.account.username, 'helper');
  assert.equal(ch.invite, `https://discord.com/oauth2/authorize?client_id=${BOT}&scope=bot&permissions=68608`);
  // Pair by DM, then ask: the DM becomes a prompt; the reply is posted to the DM channel.
  const dmFrame = (id, content) => ({ op: 0, t: 'MESSAGE_CREATE', s: 2 + Number(id), d: { id, channel_id: 'dm-1', author: { id: '77', username: 'kada', global_name: 'Kada' }, content, type: 0, mentions: [] } });
  ws.push(dmFrame('10', ch.code.code));
  await settle();
  ws.push(dmFrame('11', 'What is on today?'));
  await settle();
  const atlasNow = capi.store.get(atlas.id);
  const agent = seeInbox(hh, atlasNow);
  assert.deepEqual(agent.inbox[0].content.map((b) => b.text), [`[Discord · Kada] (thread discord:${atlas.id}/${appId}:dm-1)\n`, 'What is on today?']);
  says(hh, atlasNow, 'Two meetings and the **launch post**.');
  await settle();
  const posts = rest.filter((x) => x.method === 'POST' && x.url.endsWith('/channels/dm-1/messages'));
  assert.deepEqual(posts.map((p) => p.body.content).slice(-1), ['Two meetings and the **launch post**.'], 'Discord keeps Markdown');
  assert.ok(rest.some((x) => x.url.endsWith('/channels/dm-1/typing')));
  // 4014 (Message Content Intent off) after a reconnect reads as the intent hint.
  capi.routes['channels/reconnect'].post({ botId: atlas.id, appId });
  await settle();
  const ws2 = sockets.at(-1);
  assert.notEqual(ws2, ws);
  ws2.push({ op: 10, d: { heartbeat_interval: 40_000 } });
  ws2.emit('close', { code: 4014, reason: 'Disallowed intent(s).' });
  await settle();
  ch = capi.state().bots[0].channels[appId];
  assert.equal(ch.state, 'error');
  assert.equal(ch.hint, 'intent');
  assert.equal(JSON.stringify(capi.state()).includes(TOKEN), false);
  for (const dispose of hh.effects) if (typeof dispose === 'function') dispose();
  await settle();
});

test('Magpie skills: its library is found and listed with the agents Magpie gives each to; a skill linked from it says so', async () => {
  const { mkdtempSync: mkd, mkdirSync, writeFileSync } = await import('node:fs');
  const { magpieLibraryDir, inMagpieLibrary } = await import('../lib/skills.mjs');
  const home = mkd(join(tmpdir(), 'magpie-home-'));
  const lib = join(home, '.config', 'magpie', 'library', 'skills');
  const mk = (rel, text) => (mkdirSync(join(lib, rel, '..'), { recursive: true }), writeFileSync(join(lib, rel), text));
  mk('tts/SKILL.md', '---\nname: tts\ndescription: Text to speech.\n---\n# TTS');
  mk('tts/scripts/tts.py', 'print(1)');
  mk('review/SKILL.md', '---\nname: review\ndescription: Review a diff.\n---\n# Review');
  writeFileSync(join(home, '.config', 'magpie', 'library.json'), JSON.stringify({ skills: [{ name: 'tts', agents: [] }, { name: 'review', agents: ['claude', 'codex'] }] }));
  // The app's place first; the command line's XDG_CONFIG_HOME after it; none at all.
  assert.equal(magpieLibraryDir({ home, env: {} }), lib);
  const xdg = mkd(join(tmpdir(), 'magpie-xdg-'));
  mkdirSync(join(xdg, 'magpie', 'library', 'skills'), { recursive: true });
  assert.equal(magpieLibraryDir({ home: tmpdir(), env: { XDG_CONFIG_HOME: xdg } }), join(xdg, 'magpie', 'library', 'skills'));
  assert.equal(magpieLibraryDir({ home: mkd(join(tmpdir(), 'no-magpie-')), env: {} }), '');
  assert.equal(inMagpieLibrary(join(lib, 'tts'), { home, env: {} }), true);
  assert.equal(inMagpieLibrary(join(home, 'elsewhere', 'tts'), { home, env: {} }), false);

  const before = process.env.DSH_HOME;
  process.env.DSH_HOME = mkd(join(tmpdir(), 'bots-magpie-'));
  let mapi;
  try {
    mapi = apply(fakeHarness().ctx, {}, { home, env: {} });
  } finally {
    process.env.DSH_HOME = before;
  }
  // The panel learns there is a library, and finds it first among the folders on this machine.
  assert.deepEqual((await mapi.routes.catalog.get()).magpie, { root: lib });
  assert.deepEqual(mapi.routes['skills/local'].get().places[0], { path: lib, label: 'Magpie', magpie: true });
  const listed = mapi.routes['skills/magpie'].get();
  assert.equal(listed.ok, true);
  assert.equal(listed.root, lib);
  assert.deepEqual(listed.skills.map((s) => [s.name, s.agents, s.files]), [['review', ['claude', 'codex'], 1], ['tts', [], 2]]);

  // Linked, not copied, and marked as Magpie's; a folder elsewhere is not.
  const bot = mapi.store.save({ name: 'Voice', handle: 'voice' });
  const r = await mapi.routes['skills/import'].post({ botId: bot.id, items: [{ local: join(lib, 'tts') }] });
  assert.deepEqual(r.added, ['tts']);
  const tts = mapi.store.get(bot.id).skills.find((s) => s.name === 'tts');
  assert.deepEqual([tts.origin, tts.linked, tts.from], [join(lib, 'tts'), true, 'magpie']);
  const other = mkd(join(tmpdir(), 'own-skill-'));
  writeFileSync(join(other, 'SKILL.md'), '---\nname: mine\n---\n# Mine');
  await mapi.routes['skills/import'].post({ botId: bot.id, items: [{ local: other }] });
  assert.equal(mapi.store.get(bot.id).skills.find((s) => s.name === 'mine').from, undefined);

  // Without a library: no source in the panel, and the route says why.
  process.env.DSH_HOME = mkd(join(tmpdir(), 'bots-no-magpie-'));
  let napi;
  try {
    napi = apply(fakeHarness().ctx, {}, { home: mkd(join(tmpdir(), 'no-magpie-home-')), env: {} });
  } finally {
    process.env.DSH_HOME = before;
  }
  assert.equal((await napi.routes.catalog.get()).magpie, null);
  assert.match(napi.routes['skills/magpie'].get().reason, /no Magpie skill library/);
});

test('local skills: a folder is scanned and linked once, read live, and name clashes are skipped', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, symlinkSync } = await import('node:fs');
  const { listLocalSkills, resolveLocalPath, mergeImported } = await import('../lib/skills.mjs');
  const root = mkdtempSync(join(tmpdir(), 'local-skills-'));
  const mk = (rel, text) => (mkdirSync(join(root, rel, '..'), { recursive: true }), writeFileSync(join(root, rel), text));
  mk('alpha/SKILL.md', '---\nname: alpha\ndescription: First.\n---\n# Alpha v1');
  mk('alpha/scripts/run.py', 'print(1)');
  mk('alpha/.git/config', 'x');
  mk('alpha/node_modules/dep/index.js', 'x');
  mk('group/beta/skill.md', '# Beta without front matter');
  mk('group/beta/nested/SKILL.md', '---\nname: inner\n---\nnot a skill of its own');
  mk('.hidden/gamma/SKILL.md', '---\nname: gamma\n---\n');
  mk('node_modules/pkg/SKILL.md', '---\nname: pkg\n---\n');
  mk('notes/readme.md', 'no skill here');
  symlinkSync(root, join(root, 'group', 'loop'));

  const listing = listLocalSkills(root);
  assert.deepEqual(listing.skills.map((s) => s.name), ['alpha', 'beta']);
  assert.equal(listing.skills[0].files, 2); // SKILL.md + scripts/run.py; .git and node_modules left out
  assert.equal(listLocalSkills(join(root, 'alpha', 'SKILL.md')).skills[0].path, join(root, 'alpha'));
  assert.equal(resolveLocalPath('~/x/', '/home/me'), '/home/me/x');
  assert.throws(() => listLocalSkills(join(root, 'nope')), /no such folder/);
  assert.equal((await api.routes['skills/local'].post({ path: join(root, 'nope') })).ok, false);
  assert.deepEqual((await api.routes['skills/local'].post({ path: root })).skills.map((s) => s.name), ['alpha', 'beta']);

  const bot = api.store.save({ name: 'Local', handle: 'local-skills', skills: [{ name: 'Beta', source: 'own', content: '# mine' }] });
  const post = (items) => api.routes['skills/import'].post({ botId: bot.id, items });
  let r = await post([{ local: join(root, 'alpha') }, { local: join(root, 'group', 'beta') }, { local: join(root, 'notes') }]);
  assert.deepEqual([r.added, r.updated, r.skipped], [['alpha'], [], [{ name: 'beta', reason: 'exists' }]]);
  assert.match(r.failed[0].reason, /no SKILL\.md/);
  const first = api.store.get(bot.id).skills.find((s) => s.name === 'alpha');
  // Linked, not copied: the skill points at the folder itself.
  assert.deepEqual([first.origin, first.dir, first.linked, first.content], [join(root, 'alpha'), join(root, 'alpha'), true, '# Alpha v1']);

  // Again from the same folder: still one skill, same id, its on/off kept, the folder untouched.
  api.store.save({ id: bot.id, skills: api.store.get(bot.id).skills.map((s) => (s.name === 'alpha' ? { ...s, enabled: false } : s)) });
  r = await post([{ local: join(root, 'alpha') }, { local: join(root, 'alpha') }]);
  assert.deepEqual([r.added, r.updated, r.skipped.length], [[], ['alpha'], 1]);
  const again = api.store.get(bot.id).skills.filter((s) => s.name === 'alpha');
  assert.deepEqual([again.length, again[0].id, again[0].enabled], [1, first.id, false]);
  assert.ok(existsSync(join(root, 'alpha', 'scripts', 'run.py')));
  assert.equal(api.store.get(bot.id).skills.length, 2);

  // An edit in the folder reaches the bot: the panel shows it, and the conversation re-installs the skill.
  api.store.save({ id: bot.id, skills: api.store.get(bot.id).skills.map((s) => ({ ...s, enabled: true })) });
  const registered = [];
  const agent = { session: { id: 'sess-local' }, ctx: { get: (name) => (name === 'skills' ? { register: (sk) => (registered.push(sk), () => {}) } : name === 'systemPrompt' ? { section: () => () => {} } : name === 'tools' ? { restrict: () => () => {} } : undefined) } };
  api.store.save({ id: bot.id, sessionId: 'sess-local' });
  api.reconcile(agent);
  const reg = () => registered.filter((x) => x.name === 'local-skills-alpha').at(-1);
  assert.equal(reg().content, '# Alpha v1');
  assert.deepEqual(reg().resourceBase, { kind: 'directory', path: join(root, 'alpha') });
  mk('alpha/SKILL.md', '---\nname: alpha\ndescription: Second.\n---\n# Alpha v2, longer');
  api.reconcile(agent);
  assert.deepEqual([reg().content, reg().description], ['# Alpha v2, longer', 'Second.']);
  assert.equal(api.state().bots.find((b) => b.id === bot.id).skills.find((s) => s.name === 'alpha').description, 'Second.');
  // The folder gone: flagged in the panel, and the bot keeps what was read when it was linked.
  const { rmSync } = await import('node:fs');
  rmSync(join(root, 'alpha'), { recursive: true });
  assert.equal(api.state().bots.find((b) => b.id === bot.id).skills.find((s) => s.name === 'alpha').missing, true);
  api.reconcile(agent);
  assert.equal(reg().content, '# Alpha v1');

  // A same-named skill from somewhere else never replaces what is there.
  const m = mergeImported([{ id: 'a', name: 'pdf', source: 'dsh' }], [{ id: 'b', name: 'PDF', source: 'import', origin: '/x/pdf', dir: '/tmp/b' }]);
  assert.deepEqual([m.skills.length, m.added, m.skipped], [1, [], [{ name: 'PDF', reason: 'exists' }]]);

  // The store itself drops certain repeats: a Harness skill linked twice, one import made twice.
  const twice = api.store.save({ id: bot.id, skills: [
    { name: 'xlsx', source: 'dsh' }, { name: 'xlsx', source: 'dsh' },
    { name: 'pdf', source: 'import', origin: 'https://github.com/a/b/tree/main/pdf' }, { name: 'pdf', source: 'import', origin: 'https://github.com/a/b/tree/main/pdf' },
    { name: 'draft', source: 'own', content: '1' }, { name: 'draft', source: 'own', content: '2' },
  ] });
  assert.deepEqual(twice.skills.map((s) => s.name), ['xlsx', 'pdf', 'draft', 'draft']);
});

test('skills: at most 50 are on at once, the rest kept switched off; at most 200 are kept', async () => {
  const { mergeImported } = await import('../lib/skills.mjs');
  const { MAX_SKILLS, MAX_SKILLS_ON } = await import('../lib/store.mjs');
  assert.deepEqual([MAX_SKILLS, MAX_SKILLS_ON], [200, 50]);
  assert.deepEqual(api.state().limits, { skills: 200, skillsOn: 50 });
  const names = (n, p) => Array.from({ length: n }, (_, i) => ({ name: `${p}${i}`, content: 'x' }));
  const onOf = (b) => b.skills.filter((s) => s.enabled).map((s) => s.name);

  // Created with 60: all kept, the first 50 on, and the tool says which came in off.
  const r = await call('bot_create', { name: 'Many', skills: names(60, 's') });
  let bot = api.store.find(r.bot.handle);
  assert.equal(bot.skills.length, 60);
  assert.equal(onOf(bot).length, 50);
  assert.deepEqual(bot.skills.filter((s) => !s.enabled).map((s) => s.name), names(10, 's').map((s, i) => `s${50 + i}`));
  assert.match(r.text, /switched off.*: s50, s51/);

  // One off, another on: fits.
  bot = api.store.save({ id: bot.id, skills: bot.skills.map((s) => (s.name === 's0' ? { ...s, enabled: false } : s.name === 's55' ? { ...s, enabled: true } : s)) });
  assert.deepEqual([onOf(bot).length, onOf(bot).includes('s55'), onOf(bot).includes('s0')], [50, true, false]);
  // One more on past 50: the newcomer stays off, the ones on before stay on.
  bot = api.store.save({ id: bot.id, skills: bot.skills.map((s) => (s.name === 's56' ? { ...s, enabled: true } : s)) });
  assert.deepEqual([onOf(bot).length, onOf(bot).includes('s56'), onOf(bot).includes('s55')], [50, false, true]);

  // bot_update adds past 50 on switched off, and says so.
  const u = await call('bot_update', { bot: `@${bot.handle}`, add_skills: [{ name: 'late', content: 'x' }] });
  assert.match(u.text, /switched off.*: late\./);
  bot = api.store.find(bot.handle);
  assert.deepEqual([bot.skills.length, bot.skills.find((s) => s.name === 'late').enabled], [61, false]);
  // Past 200 kept: refused, nothing changed.
  await assert.rejects(call('bot_update', { bot: `@${bot.handle}`, add_skills: names(140, 't') }), /at most 200 skills/);
  assert.equal(api.store.find(bot.handle).skills.length, 61);

  // Imports: a new one past 50 on comes in off; past 200 kept is skipped as full.
  const m = mergeImported(bot.skills, [{ id: 'n1', name: 'fresh', source: 'import', origin: '/x/fresh', enabled: true }]);
  assert.deepEqual([m.added, m.off, m.skills.at(-1).enabled], [['fresh'], ['fresh'], false]);
  const few = mergeImported([{ id: 'a', name: 'a', enabled: true }], [{ id: 'b', name: 'b', enabled: true }]);
  assert.deepEqual([few.off, few.skills[1].enabled], [[], true]);
  const full = mergeImported(Array.from({ length: 200 }, (_, i) => ({ id: `k${i}`, name: `k${i}`, enabled: false })), [{ id: 'z', name: 'z', enabled: true }]);
  assert.deepEqual([full.added, full.skipped], [[], [{ name: 'z', reason: 'full' }]]);

  await call('bot_delete', { bot: `@${bot.handle}` });
});

test('agent reconciliation contains optional skill, prompt, and tool service failures', () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-agent-services-'));
  process.env.DSH_HOME = profile;
  const host = fakeHarness();
  const runtime = apply(host.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  const warnings = [];
  host.ctx.logger.warn = (message) => warnings.push(message);
  host.ctx.tools.view = () => ({ restrictableNames: new Set(['bash', 'delegate']) });
  const lead = runtime.store.save({
    name: 'Fault Lead',
    handle: 'fault-lead',
    role: 'primary',
    skills: [{ id: 'skill-fault-12345', name: 'broken/skill', source: 'own', enabled: true, description: 'Local skill', content: 'instructions' }],
  });
  runtime.store.save({ name: 'Fault Teammate', handle: 'fault-teammate' });
  runtime.store.save({ id: lead.id, sessionId: 'session-fault-lead' });
  const agent = {
    session: { id: 'session-fault-lead' },
    ctx: {
      get(name) {
        if (name === 'skills') return { register() { throw new Error('skill registration denied'); } };
        if (name === 'systemPrompt') return { section() { throw new Error('prompt section denied'); } };
        if (name === 'tools') return {
          restrict() { throw new Error('tool restriction denied'); },
          guard() { throw new Error('dispatcher guard denied'); },
        };
        return undefined;
      },
    },
  };
  try {
    runtime.reconcile(agent);
    assert.ok(warnings.some((message) => message.includes('skill registration denied')));
    assert.equal(warnings.filter((message) => message.includes('prompt section denied')).length, 2);
    assert.ok(warnings.some((message) => message.includes('tool restriction denied')));
    assert.ok(warnings.some((message) => message.includes('dispatcher guard denied')));
    assert.ok(runtime.installed.has('session-fault-lead'));

    const missing = runtime.store.save({
      name: 'Inline Skill',
      handle: 'inline-skill',
      skills: [{ id: 'skill-inline-01', name: 'Local QA', source: 'own', enabled: true, description: 'Checks acceptance criteria.', content: '# Assess the gaps' }],
    });
    runtime.store.save({ id: missing.id, sessionId: 'session-missing-services' });
    const sections = [];
    runtime.reconcile({
      session: { id: 'session-missing-services' },
      ctx: { get(name) { return name === 'systemPrompt' ? { section(section) { sections.push(section); return () => {}; } } : undefined; } },
    });
    const persona = sections.find((section) => section.name === 'bots:persona')?.text();
    assert.match(persona, /Local QA/);
    assert.match(persona, /# Assess the gaps/);

    const noService = runtime.store.save({ name: 'Missing Services', handle: 'missing-services' });
    runtime.store.save({ id: noService.id, sessionId: 'session-no-services' });
    assert.doesNotThrow(() => runtime.reconcile({ session: { id: 'session-no-services' }, ctx: { get() { throw new Error('service unavailable'); } } }));
  } finally {
    for (const dispose of [...host.effects].reverse()) if (typeof dispose === 'function') dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('bot_list remains useful when schedules fail and when the roster is empty', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-list-schedules-fail-'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  const get = fresh.ctx.get;
  fresh.ctx.get = (name) => name === 'schedule' ? { catalog() { throw new Error('scheduler unavailable'); } } : get(name);
  try {
    const host = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
    const empty = await fresh.tools_call('bot_list', {});
    assert.equal(empty.text, 'No bots yet.');

    const bot = host.store.save({ name: 'Release QA', handle: 'release-qa', role: 'primary', bio: 'Reviews release risks.', skills: [{ name: 'risk-review', description: 'Check high-risk changes.', enabled: true }], apps: [{ template: 'mcp-stdio', name: 'Files', serverName: 'files', enabled: true, config: { command: 'node' } }] });
    const listed = await fresh.tools_call('bot_list', {});
    assert.match(listed.text, /@release-qa — Release QA/);
    assert.match(listed.text, /skills: risk-review/);
    assert.match(listed.text, /apps: Files/);
    assert.equal(listed.bots[0].id, bot.id);
  } finally {
    for (const dispose of [...fresh.effects].reverse()) if (typeof dispose === 'function') dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('Harness module discovery registers, skips, fails and disposes per-agent MCP apps', () => {
  const profile = mkdtempSync(join(tmpdir(), 'bots-mcp-client-discovery-'));
  const pkg = join(profile, 'node_modules', '@deepseek-ai', 'dsh-mcp-client');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ type: 'module', exports: './index.mjs' }));
  writeFileSync(join(pkg, 'index.mjs'), "export const id = 'fake-mcp-client';\n");
  const entry = join(profile, 'harness-entry.mjs');
  const sourceUrl = new URL('../index.js', import.meta.url).href;
  writeFileSync(entry, `
import { apply } from ${JSON.stringify(sourceUrl)};
import { createRequire } from 'node:module';
const resolvedMcpClient = createRequire(process.argv[1]).resolve('@deepseek-ai/dsh-mcp-client');
const calls = [];
const warnings = [];
const disposed = [];
const listeners = {};
const effects = [];
const agents = new Map();
const tools = new Map();
const ctx = {
  tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); }, definitions() { return []; } },
  effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') effects.push(cleanup); },
  on(name, fn) { (listeners[name] ??= []).push(fn); },
  get(name) { return name === 'agents' ? { get: (id) => agents.get(id), list: () => [...agents.values()] } : undefined; },
  inject(names, callback) { if (!names.includes('webServer')) callback({ ...ctx, agents: ctx.get('agents'), on: ctx.on, effect: ctx.effect }); },
  logger: { warn(message) { warnings.push(message); } },
};
const host = apply(ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
const apps = [
  { id: 'good', template: 'mcp-stdio', name: 'Files', serverName: 'good', enabled: true, values: {}, config: { command: 'node', args: ['server'], env: {} } },
  { id: 'sync-error', template: 'mcp-stdio', name: 'Broken sync', serverName: 'sync-error', enabled: true, values: {}, config: { command: 'node', args: [], env: {} } },
  { id: 'async-error', template: 'mcp-stdio', name: 'Broken async', serverName: 'async-error', enabled: true, values: {}, config: { command: 'node', args: [], env: {} } },
  { id: 'async-string-error', template: 'mcp-stdio', name: 'Broken async string', serverName: 'async-string-error', enabled: true, values: {}, config: { command: 'node', args: [], env: {} } },
  { id: 'incomplete', template: 'tavily', name: 'Tavily', serverName: 'tavily', enabled: true, values: {}, config: {} },
  { id: 'disabled', template: 'mcp-stdio', name: 'Off', serverName: 'disabled', enabled: false, values: {}, config: {} },
];
const bot = host.store.save({ name: 'MCP bot', handle: 'mcp-bot', role: 'primary', sessionId: 'mcp-session', apps });
host.store.save({ id: bot.id, sessionId: 'mcp-session' });
const noPluginBot = host.store.save({ name: 'No plugin method', handle: 'no-plugin-method', apps: [apps[0]] });
host.store.save({ id: noPluginBot.id, sessionId: 'no-plugin-session' });
const agent = {
  session: { id: 'mcp-session' },
  ctx: {
    plugin(client, config) {
      calls.push({ client: client.id, serverName: config.serverName, transport: config.transport });
      if (config.serverName === 'sync-error') throw 'synchronous string failure';
      if (config.serverName === 'async-error') return Promise.reject(new Error('asynchronous plugin failure'));
      if (config.serverName === 'async-string-error') return Promise.reject('asynchronous string failure');
      return { dispose() { disposed.push(config.serverName); } };
    },
    get(name) {
      if (name === 'skills') return { register() { return () => {}; } };
      if (name === 'systemPrompt') return { section() { return () => {}; } };
      if (name === 'tools') return { restrict() { return () => {}; } };
      return undefined;
    },
  },
};
const noPluginAgent = { session: { id: 'no-plugin-session' }, ctx: { get: agent.ctx.get } };
agents.set(agent.session.id, agent);
agents.set(noPluginAgent.session.id, noPluginAgent);
host.reconcile(agent);
host.reconcile(noPluginAgent);
await new Promise((resolve) => setImmediate(resolve));
const wasInstalled = host.installed.has(agent.session.id);
const noPluginWasInstalled = host.installed.has(noPluginAgent.session.id);
for (const cleanup of effects.reverse()) cleanup();
console.log(JSON.stringify({ resolvedMcpClient, bot: bot.handle, sessionId: host.store.get(bot.id).sessionId, found: Boolean(host.botOfSession(agent.session.id)), apps: bot.apps.map((app) => ({ id: app.id, enabled: app.enabled, serverName: app.serverName })), installed: wasInstalled, noPluginInstalled: noPluginWasInstalled, calls, warnings, disposed }));
`);
  try {
    const result = spawnSync(process.execPath, [entry], { encoding: 'utf8', env: { ...process.env, DSH_HOME: join(profile, 'home') } });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const output = JSON.parse(result.stdout.trim());
    assert.match(output.resolvedMcpClient, /dsh-mcp-client\/index\.mjs$/);
    assert.equal(output.bot, 'mcp-bot');
    assert.deepEqual(output.calls, [
      { client: 'fake-mcp-client', serverName: 'good', transport: 'stdio' },
      { client: 'fake-mcp-client', serverName: 'sync-error', transport: 'stdio' },
      { client: 'fake-mcp-client', serverName: 'async-error', transport: 'stdio' },
      { client: 'fake-mcp-client', serverName: 'async-string-error', transport: 'stdio' },
    ], JSON.stringify(output));
    assert.equal(output.installed, true);
    assert.equal(output.noPluginInstalled, true, 'agents without the optional plugin method remain installed');
    assert.ok(output.warnings.some((message) => message.includes('synchronous string failure')));
    assert.ok(output.warnings.some((message) => message.includes('asynchronous plugin failure')));
    assert.ok(output.warnings.some((message) => message.includes('asynchronous string failure')));
    assert.ok(output.warnings.some((message) => message.includes('needs: API key')));
    assert.deepEqual(output.disposed, ['good']);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});

test('tool discovery and per-agent cleanup tolerate unavailable Host hooks', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-agent-hook-failures-'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  const warnings = [];
  fresh.ctx.logger.warn = (message) => warnings.push(message);
  const host = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  const bot = host.store.save({ name: 'Hook Lead', handle: 'hook-lead', role: 'primary', sessionId: 'hook-session', tools: { deny: ['bash'] } });
  const agent = {
    session: { id: 'hook-session' },
    ctx: { get(name) { return name === 'tools' ? { restrict() { return () => {}; } } : undefined; } },
  };
  let laterDisposerRan = false;
  try {
    fresh.ctx.tools.definitions = () => { throw new Error('tool registry unavailable'); };
    fresh.ctx.tools.view = () => { throw new Error('tool view unavailable'); };
    host.reconcile(agent);
    assert.ok(host.installed.has(agent.session.id), 'a missing tool registry does not prevent bot installation');
    assert.ok(warnings.some((message) => message.includes('tool view unavailable')));

    const get = fresh.ctx.get;
    fresh.ctx.get = (name) => {
      if (name === 'agents') throw new Error('agent roster is restarting');
      return get(name);
    };
    host.store.save({ id: bot.id, bio: 'The roster may be unavailable while profile changes arrive.' });
    assert.ok(host.installed.has(agent.session.id), 'a transient roster read failure leaves the installed Agent tracked');

    const rec = host.installed.get(agent.session.id);
    rec.disposers.push(() => Promise.reject(new Error('asynchronous scope cleanup failed')));
    rec.disposers.push(() => { throw new Error('synchronous scope cleanup failed'); });
    rec.disposers.push(() => { laterDisposerRan = true; });
    for (const dispose of [...fresh.effects].reverse()) if (typeof dispose === 'function') dispose();
    await Promise.resolve();
    assert.equal(host.installed.has(agent.session.id), false);
    assert.equal(laterDisposerRan, true, 'a throwing disposer does not prevent other resources from being released');
  } finally {
    for (const dispose of [...fresh.effects].reverse()) if (typeof dispose === 'function') dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('memory view resolves the bot, conversation and Host default model in order', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-memory-model-fallbacks-'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  const host = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  const bot = host.store.save({ name: 'Model Reader', handle: 'model-reader' });
  try {
    const opened = await host.routes.open.post({ id: bot.id });
    assert.equal(opened.ok, true);
    const agent = fresh.agentsById.get(opened.sessionId);
    const read = () => host.routes.memory.get(new URL(`http://localhost/?bot=${bot.id}`)).model;

    assert.equal(read(), null, 'no bot, conversation or Host selection yields no model');
    agent.model.current = () => ({ provider: 'conversation', model: 'live-model' });
    assert.deepEqual(read(), { provider: 'conversation', model: 'live-model' });

    agent.model.current = () => { throw new Error('conversation model is no longer available'); };
    assert.equal(read(), null, 'a conversation lookup failure falls through safely');

    agent.model.current = () => null;
    const get = fresh.ctx.get;
    fresh.ctx.get = (name) => name === 'agentDefaultModel'
      ? { currentSelection: () => ({ provider: 'default', model: 'fallback-model' }) }
      : get(name);
    assert.deepEqual(read(), { provider: 'default', model: 'fallback-model' });

    fresh.ctx.get = (name) => name === 'agentDefaultModel'
      ? { currentSelection() { throw new Error('default model registry unavailable'); } }
      : get(name);
    assert.equal(read(), null, 'a Host default lookup failure also returns no model');

    host.store.save({ id: bot.id, model: { provider: 'profile', model: 'saved-model', reasoningEffort: 'high' } });
    assert.deepEqual(read(), { provider: 'profile', model: 'saved-model', reasoningEffort: 'high' });
  } finally {
    for (const dispose of [...fresh.effects].reverse()) if (typeof dispose === 'function') dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('bot_need actions reject incomplete updates and cover merge, project filing, dependencies and terminal states', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-need-actions-'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  const api = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  const create = async (title) => api.request('POST', '/needs/create', { title, start: false });
  const call = (args) => fresh.tools_call('bot_need', args);
  try {
    const first = await create('Review login requirements');
    const duplicate = await create('Check login requirements');
    assert.equal(first.status, 'todo');
    assert.equal(duplicate.status, 'todo');
    await assert.rejects(call({ need: first.id, action: 'rename' }), /rename needs a `title`/);
    await assert.rejects(call({ need: first.id, action: 'merge' }), /merge needs `into`/);
    await assert.rejects(call({ need: first.id, action: 'merge', into: first.id }), /cannot be merged into itself/);
    const renamed = await call({ need: first.id, action: 'rename', title: 'Review sign-in requirements' });
    assert.match(renamed.text, /Review sign-in requirements/);

    const project = api.routes['projects/save'].post({ project: { name: 'Login QA', dir: tmpdir() } }).project;
    const filed = await call({ need: first.id, action: 'file', project: project.key });
    assert.match(filed.text, new RegExp(project.key));
    const unfiled = await call({ need: first.id, action: 'file', project: '' });
    assert.match(unfiled.text, /filed under no project/);
    const waiting = await call({ need: duplicate.id, action: 'after', after: '' });
    assert.match(waiting.text, /waits for no card now/);

    const merged = await call({ need: duplicate.id, action: 'merge', into: first.id });
    assert.match(merged.text, new RegExp(`Merged need ${duplicate.id} into ${first.id}`));
    const done = await call({ need: first.id, action: 'done' });
    assert.match(done.text, /Marked need .* done/);
    const third = await create('Obsolete test request');
    const dropped = await call({ need: third.id, action: 'drop' });
    assert.match(dropped.text, /Dropped need .*Obsolete test request/);
  } finally {
    for (const dispose of [...fresh.effects].reverse()) if (typeof dispose === 'function') dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('bot_send_message validates task ownership and status context before appending work', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-message-boundaries-'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  const api = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  const call = (args, sessionId) => fresh.tools_call('bot_send_message', args, sessionId);
  try {
    const dispatcher = api.store.save({ name: 'Dispatcher', handle: 'dispatcher', role: 'primary' });
    const worker = api.store.save({ name: 'Forge', handle: 'forge' });
    const other = api.store.save({ name: 'Scout', handle: 'scout' });
    const { sessionId } = await api.routes.open.post({ id: dispatcher.id });
    await assert.rejects(call({ status: 'done', text: 'Nothing to report.' }), /status.*only for reports from a task conversation/);
    await assert.rejects(call({ text: 'Missing recipient.' }, sessionId), /say which bot with `to`/);
    await assert.rejects(call({ to: '@forge', ticket: 'missing-ticket', text: 'Continue.' }, sessionId), /no task missing-ticket/);

    const opened = await call({ to: '@forge', text: 'Review the auth contract.' }, sessionId);
    const task = api.tickets.get(opened.ticket.id);
    assert.ok(task);
    await assert.rejects(call({ to: '@scout', ticket: task.id, text: 'Wrong owner.' }, sessionId), /belongs to @forge/);
    const appended = await call({ ticket: task.id, text: 'Also check token expiry.' }, sessionId);
    assert.match(appended.text, /Added to task/);
    const workerAgent = fresh.agentsById.get(task.sessionId);
    assert.ok(workerAgent.inbox.some((message) => message.content?.some((part) => part.text?.includes('Also check token expiry.'))));

    const workerSession = api.tickets.get(task.id).sessionId;
    await assert.rejects(call({ to: '@scout', text: 'Ask another worker.' , status: 'done' }, workerSession), /`status` is for reports/);
    await assert.rejects(call({ status: 'done', text: 'Invalid task reference.', ticket: 'ticket/missing-ticket' }, workerSession), /status.*reports/);
  } finally {
    for (const dispose of [...fresh.effects].reverse()) if (typeof dispose === 'function') dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('memory dream handles project notes, unknown project references and bots without a model', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-dream-projects-'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  const requests = [];
  const llm = {
    async *stream(request) {
      requests.push(request);
      const value = request.sessionId === 'bots-dream-team'
        ? { digest: 'The team kept its review boundaries.', projects: {
            API: [{ op: 'add', text: 'API changes require contract review.' }],
            MISSING: [{ op: 'remove', id: 'not-a-team-note' }],
          }, team: [
            { op: 'remove', id: 'not-a-team-note' },
            { op: 'add', text: 'Keep shared review boundaries.' },
          ] }
        : { notes: [{ op: 'add', text: 'Check the API contract before cases.' }] };
      yield { type: 'text-delta', index: 0, text: JSON.stringify(value) };
      yield { type: 'usage', usage: { inputTokens: 9, outputTokens: 4 } };
      yield { type: 'finish', reason: { kind: 'completed' } };
    },
  };
  const getService = fresh.ctx.get;
  fresh.ctx.get = (name) => name === 'llm' ? llm : getService(name);
  const api = apply(fresh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 0 });
  try {
    const lead = api.store.save({ name: 'Atlas', handle: 'atlas', role: 'primary', model: { provider: 'magpie', model: 'deepseek-chat' } });
    api.store.save({ name: 'No model', handle: 'no-model' });
    const project = api.routes['projects/save'].post({ project: { name: 'API contract', key: 'API', dir: tmpdir() } }).project;
    api.memory.addJournal({ bot: lead.id, title: 'Contract review', summary: 'Reviewed API compatibility.' });

    const result = await api.dream({ reason: 'manual' });
    assert.equal(result.digest?.text, 'The team kept its review boundaries.');
    assert.equal(result.bots.length, 1, 'a bot without a memory model is skipped');
    assert.equal(api.memory.notes(project.id)[0].text, 'API changes require contract review.');
    assert.deepEqual(api.memory.notes('team').map((note) => note.text), ['Keep shared review boundaries.']);
    assert.deepEqual(requests.map((request) => request.sessionId), [`bots-dream-${lead.id}`, 'bots-dream-team']);
  } finally {
    for (const dispose of [...fresh.effects].reverse()) if (typeof dispose === 'function') dispose();
    process.env.DSH_HOME = oldHome;
    rmSync(profile, { recursive: true, force: true });
  }
});

test('project file routes scan safe inputs and return selected text without reading hidden secrets', async () => {
  const oldHome = process.env.DSH_HOME;
  const profile = mkdtempSync(join(tmpdir(), 'bots-qa-project-files-'));
  const projectDir = join(profile, 'workspace');
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, 'requirements.md'), '# Login\n');
  writeFileSync(join(projectDir, '.env'), 'API_TOKEN=do-not-read');
  writeFileSync(join(projectDir, 'design.pdf'), Buffer.from('pdf fixture'));
  process.env.DSH_HOME = profile;
  const fresh = fakeHarness();
  const api = apply(fresh.ctx, {}, { home: profile, prices: false, sweep: false, startupPumpMs: 0 });
  try {
    const saved = await api.request('POST', '/projects/save', { project: { name: 'Login QA', key: 'LOGIN', dir: projectDir } });
    const scan = await api.request('GET', `/qa/project-files?project=${saved.project.id}`);
    assert.equal(scan.ok, true);
    assert.deepEqual(scan.readable.map((file) => file.path), ['requirements.md']);
    assert.deepEqual(scan.delegated.map((file) => file.path), ['design.pdf']);
    assert.ok(scan.skipped.some((item) => item.path === '.env' && item.reason === 'excluded sensitive file'));
    const read = await api.request('POST', '/qa/project-files', { action: 'read', projectId: saved.project.id, paths: ['requirements.md', '../private.md'] });
    assert.equal(read.files[0].text, '# Login\n');
    assert.equal(read.files[0].sha256.length, 64);
    assert.equal(read.skipped[0].reason, 'path escapes project root');
    assert.equal(api.store.list().length, 0, 'scanning project files never hires bots');
  } finally {
    process.env.DSH_HOME = oldHome;
    for (const effect of [...fresh.effects].reverse()) if (typeof effect === 'function') effect();
    rmSync(profile, { recursive: true, force: true });
  }
});
