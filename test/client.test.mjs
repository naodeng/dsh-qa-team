import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Script } from 'node:vm';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const source = readFileSync(join(root, 'client.js'), 'utf8');
const allHooks = [];
afterEach(() => {
  for (const hooks of allHooks.splice(0)) hooks.runCleanups();
  delete globalThis.fetch;
});

/** A hook-capable stand-in for React that renders plain element trees. */
function fakeReact() {
  let slots = [];
  let cursor = 0;
  const hooks = {
    beforeStateUpdate: null,
    reset() {
      slots = [];
      cursor = 0;
    },
    rewind() {
      cursor = 0;
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      const set = (value) => {
        hooks.beforeStateUpdate?.();
        slots[index] = typeof value === 'function' ? value(slots[index]) : value;
      };
      return [slots[index], set];
    },
    setStateForTest(predicate, update) {
      const index = slots.findIndex((value) => predicate(value));
      if (index < 0) throw new Error('No matching test state');
      slots[index] = update(slots[index]);
    },
    cleanups: [],
    useEffect(effect, deps) {
      const index = cursor++;
      const last = slots[index];
      if (last !== undefined && deps !== undefined && deps.length === last.length && deps.every((d, i) => Object.is(d, last[i]))) return;
      slots[index] = deps ?? [];
      const cleanup = effect();
      if (typeof cleanup === 'function') hooks.cleanups.push(cleanup);
    },
    runCleanups() {
      for (const cleanup of hooks.cleanups.splice(0)) cleanup();
    },
  };
  const createElement = (type, props, ...children) => {
    const kids = children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false);
    if (typeof type === 'function') {
      // A different component (or key) at this position is a remount: drop the stale hook slots after it.
      const index = cursor++;
      const mark = { type, key: props?.key };
      const last = slots[index];
      if (last && (last.type !== type || last.key !== mark.key)) slots.length = index;
      slots[index] = mark;
      return type({ ...(props ?? {}), ...(kids.length ? { children: kids.length === 1 ? kids[0] : kids } : {}) });
    }
    return { type, props: props ?? {}, children: kids };
  };
  allHooks.push(hooks);
  return { React: { createElement, useState: hooks.useState, useRef: hooks.useRef, useEffect: hooks.useEffect }, hooks };
}

async function loadClient({ primitives, reactDOM } = {}) {
  const { React, hooks } = fakeReact();
  let factory;
  globalThis.window = {
    __ModuleLoader__: {
      load({ id, factory: make }) {
        assert.equal(id, 'dsh-qa-team');
        factory = make;
      },
    },
  };
  new Script(source, { filename: join(root, 'client.js') }).runInThisContext();
  const exports = factory((name) => {
    if (name === 'react') return React;
    if (name === 'react-dom' && reactDOM) return reactDOM;
    if (name === '@deepseek-ai/dsh-client-ui-primitives' && primitives) return primitives;
    throw new Error(`unexpected require ${name}`);
  });
  return { exports, hooks };
}

function fakeContext({ services = {}, locale = {} } = {}) {
  const seen = { slots: [], locale: null, decorations: [], selected: [], opened: [], injectCleanups: [] };
  const all = {
    layout: { selectPanel: (id) => seen.selected.push(id) },
    uiWorkspace: { openSession: (id) => seen.opened.push(id) },
    ...services,
  };
  const ctx = {
    get: (name) => all[name],
    inject(names, callback) {
      seen.injected = [...(seen.injected ?? []), ...names];
      const cleanup = callback({
        ...all,
        slots: ctx.slots,
        effect: (fn) => fn(),
        commandUi: {
          decorate(decoration) {
            seen.decorations.push(decoration);
            return () => {};
          },
        },
      });
      if (typeof cleanup === 'function') seen.injectCleanups.push(cleanup);
      return cleanup;
    },
    effect: (fn) => fn(),
    locale: {
      register(ns, dict) {
        seen.locale = { ns, dict };
        return () => {};
      },
      ...locale,
    },
    slots: {
      inject: (_key, callback) => callback(),
      register(options, component) {
        seen.slots.push({ options, component });
        return () => {};
      },
    },
  };
  return { ctx, seen };
}

function collect(node, out = []) {
  if (node === null || node === undefined) return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) collect(child, out);
    return out;
  }
  for (const child of node.children ?? []) collect(child, out);
  return out;
}
function findAll(node, pred, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, pred, out);
    return out;
  }
  if (pred(node)) out.push(node);
  for (const child of node.children ?? []) findAll(child, pred, out);
  return out;
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const BOTS = [
  { id: 'bot-a', name: 'Ada', handle: 'ada', role: 'primary', avatar: { kind: 'initials', color: '#7c5cff' }, bio: 'Dispatches work', persona: 'You are Ada.', skills: [{ id: 's1', name: 'weekly', description: 'Weekly report', content: '# Do it', enabled: true }], apps: [], tools: { deny: ['bash'] }, model: null, sessionId: 'sess-a', status: 'running' },
  { id: 'bot-b', name: 'Bob', handle: 'bob', role: 'bot', avatar: { kind: 'image', url: '/__dsh_bots/avatar/bot-b?v=1', color: '#3b82f6' }, bio: 'Codes', persona: '', skills: [], apps: [
    { id: 'app1', template: 'mcp-stdio', name: 'Files', serverName: 'files', enabled: true, values: {}, config: { command: 'npx', args: ['-y', 'x'], env: {} } },
    { id: 'app2', template: 'tavily', name: 'Tavily Search', serverName: 'tavily', enabled: true, values: {}, config: {} },
  ], appIssues: { app2: 'Tavily Search needs: API key' }, tools: { deny: [] }, model: { provider: 'p', model: 'm' }, sessionId: 'sess-b', status: 'idle' },
  { id: 'bot-c', name: '研究员', handle: 'yj', role: 'bot', avatar: { kind: 'initials', color: '#10b981' }, bio: '', persona: '', skills: [], apps: [], appIssues: {}, tools: { deny: [] }, model: null, sessionId: null, status: 'offline' },
];
const STATE = { bots: BOTS, primaryId: 'bot-a', sessionMap: { 'sess-a': 'bot-a', 'sess-b': 'bot-b' }, messageCount: 2, version: 1 };
const QA_ROLE_PRESETS = [
  { id: 'qa-lead', name: { en: 'QA Lead', zh: '测试负责人' }, description: { en: 'Owns the QA plan.', zh: '负责测试策略。' }, skillIds: ['testing-types/test-strategy'] },
  { id: 'qa-requirement', name: { en: 'Requirement Analyst', zh: '需求分析师' }, description: { en: 'Finds requirement gaps.', zh: '分析需求缺口。' }, skillIds: ['testing-types/requirements-analysis'] },
  { id: 'qa-designer', name: { en: 'Test Designer', zh: '测试设计师' }, description: { en: 'Writes test cases.', zh: '编写测试用例。' }, skillIds: ['testing-types/test-case-writing'] },
  { id: 'qa-reviewer', name: { en: 'QA Reviewer', zh: '测试评审员' }, description: { en: 'Reviews test cases.', zh: '评审测试用例。' }, skillIds: ['testing-types/test-case-reviewer'] },
];
const qaStage = (id, order, roleId) => ({ id, order, dependsOn: order > 1 ? ['requirement-analysis'] : [], roleIds: [roleId], required: true, manualReviewRequired: false, inputs: [], outputs: [], evidenceKinds: [], failurePolicy: 'block' });
const QA_WORKFLOW_PRESETS = ['sprint', 'release', 'hotfix'].map((id) => ({
  id,
  name: { en: id === 'sprint' ? 'Sprint Testing' : id === 'release' ? 'Release Testing' : 'Hotfix Testing', zh: id === 'sprint' ? '迭代测试' : id === 'release' ? 'Release 测试' : 'Hotfix 测试' },
  description: { en: 'QA design and delivery workflow.', zh: '测试设计与交付流程。' },
  source: { repo: 'naodeng/awesome-qa-skills', ref: '8ba5194e1c9ea3449c067503aaf73871852a81ba' },
  maturity: 'UNASSESSED', preview: true, autoFlowDefault: true,
  stages: [qaStage('requirement-analysis', 1, 'qa-requirement'), qaStage('test-strategy', 2, 'qa-lead'), qaStage('test-cases', 3, 'qa-designer'), qaStage('ai-case-review', 4, 'qa-reviewer'), qaStage('final-delivery', 5, 'qa-lead')],
}));
const QA_LIBRARY = { roles: [], rolePresets: QA_ROLE_PRESETS, workflows: [], teams: [], workflowPresets: QA_WORKFLOW_PRESETS };
const QA_CATALOG = { items: [], total: 0, status: 'not-synced', nextCursor: null };
const CATALOG = {
  templates: [
    { id: 'open-computer-use', name: { en: 'Open Computer Use', zh: 'Open Computer Use 电脑操控' }, description: { en: 'Control your Mac.', zh: '操作 Mac。' }, category: 'computer', icon: 'OC', color: '#111827', transport: 'stdio', serverName: 'ocu', command: '/x/ocu', args: ['mcp'], runtime: 'binary', homepage: 'https://github.com/kadaliao/open-computer-use', featured: true, fields: [{ key: 'OCU_API_KEY', kind: 'secret', label: { en: 'Planner API key (optional)', zh: '规划模型 API Key（可选）' } }] },
    { id: 'fetch', name: { en: 'Fetch', zh: '网页抓取' }, description: { en: 'Fetch any URL.', zh: '抓取任意网址。' }, category: 'search', icon: 'FE', color: '#0ea5e9', transport: 'stdio', serverName: 'fetch', command: 'uvx', args: ['mcp-server-fetch'], runtime: 'uv', homepage: 'https://example.com/fetch', featured: true },
    { id: 'tavily', name: { en: 'Tavily Search', zh: 'Tavily 搜索' }, description: { en: 'Search for agents.', zh: '为 Agent 设计的搜索。' }, category: 'search', icon: 'TV', color: '#7c3aed', transport: 'stdio', serverName: 'tavily', command: 'npx', runtime: 'node', homepage: 'https://example.com/tavily', keyUrl: 'https://app.tavily.com', fields: [{ key: 'TAVILY_API_KEY', kind: 'secret', required: true, label: { en: 'API key', zh: 'API Key' } }] },
    { id: 'filesystem', name: { en: 'Filesystem', zh: '文件系统' }, description: { en: 'Files in folders you allow.', zh: '在允许的文件夹里读写文件。' }, category: 'data', icon: 'FS', color: '#0f766e', transport: 'stdio', serverName: 'files', command: 'npx', runtime: 'node', homepage: 'https://example.com/fs', fields: [{ key: 'dirs', kind: 'path', arg: true, multi: true, required: true, label: { en: 'Allowed folders (one per line)', zh: '允许访问的文件夹（每行一个）' }, default: '/Users/x/Documents', help: { en: 'Absolute paths.', zh: '绝对路径。' } }] },
    { id: 'amap', name: { en: 'Amap', zh: '高德地图' }, description: { en: 'Maps in China.', zh: '高德地图。' }, category: 'life', icon: '高', color: '#2f6bff', transport: 'stdio', serverName: 'amap', command: 'npx', runtime: 'node', region: 'cn', homepage: 'https://lbs.amap.com', keyUrl: 'https://console.amap.com', fields: [{ key: 'AMAP_MAPS_API_KEY', kind: 'secret', required: true, label: { en: 'Web service key', zh: 'Web 服务 Key' } }] },
    { id: 'mcp-stdio', name: { en: 'Custom local server', zh: '自定义本地服务' }, description: { en: 'Any local server.', zh: '任意本地服务。' }, category: 'custom', icon: '{ }', color: '#475569', transport: 'stdio', serverName: 'tools', command: 'npx', args: ['-y', 'your-mcp-server'], homepage: 'https://modelcontextprotocol.io', custom: true },
  ],
  categories: [
    { id: 'computer', en: 'Computer & browser', zh: '电脑与浏览器' },
    { id: 'search', en: 'Search & web', zh: '搜索与网页' },
    { id: 'data', en: 'Files & data', zh: '文件与数据' },
    { id: 'life', en: 'Maps & everyday', zh: '地图与生活' },
    { id: 'custom', en: 'Custom', zh: '自定义' },
  ],
  imageGen: true,

  tools: [
    { name: 'bash', description: 'Run a command.' },
    { name: 'read', description: 'Read a file.' },
  ],
  models: [{ provider: 'p', model: 'm', label: 'P · M' }],
  skills: [{ name: 'pdf', description: 'PDF things' }],
  ocu: { installed: false, path: '/Users/x/.local/share/ocu/ocu' },
  mcp: true,
  zone: 'Asia/Singapore',
  abilities: [
    { id: 'web', name: { en: 'Web search & reading', zh: '联网搜索与阅读' }, description: { en: 'Search the web.', zh: '搜索网络。' }, tools: ['web_search', 'web_fetch'], available: ['web_search', 'web_fetch'] },
    { id: 'code', name: { en: 'Run commands & code', zh: '运行命令与代码' }, description: { en: 'Run shell commands.', zh: '执行命令。' }, tools: ['bash', 'job_list'], available: ['bash'] },
    { id: 'images', name: { en: 'Image generation', zh: 'AI 作图' }, description: { en: 'Draw.', zh: '画图。' }, tools: ['generate_image'], available: [] },
    { id: 'plugins', name: { en: 'Manage Harness plugins', zh: '管理 Harness 插件' }, description: { en: 'Plugins.', zh: '插件。' }, tools: ['plugin_manager'], available: ['plugin_manager'], risky: true },
  ],
  skillSources: [{ id: 'anthropics', repo: 'anthropics/skills', path: 'skills', name: { en: 'Anthropic skills', zh: 'Anthropic 官方技能' }, description: { en: 'Docs and design.', zh: '文档与设计。' } }],
};
const TEAMS = [
  {
    id: 'opc', name: { en: 'One-person company', zh: '一人公司' }, tagline: { en: 'Four people.', zh: '四个角色。' }, description: { en: 'For founders.', zh: '给创始人。' }, color: '#7c5cff', kickoff: { en: 'Hi, introduce the team.', zh: '你好，介绍一下团队。' },
    desk: [{ when: 'weekly 1,2,3,4,5 09:00', title: { en: 'Morning brief', zh: '早间简报' } }, { when: 'weekly 5 17:30', title: { en: 'Weekly review', zh: '周复盘' } }],
    bots: [
      { key: 'growth', handle: 'echo', name: { en: 'Echo', zh: 'Echo 增长' }, color: '#db2777', bio: { en: 'Growth & content: posts.', zh: '增长与内容：发帖。' }, skills: [{ name: 'deep-research', source: 'dsh', available: true }, { name: 'morning', source: 'dsh', available: false }], apps: [], tasks: [] },
      { key: 'builder', handle: 'forge', name: { en: 'Forge', zh: 'Forge 工程师' }, color: '#0f766e', bio: { en: 'Product engineer: builds.', zh: '产品工程师：开发。' }, skills: [{ name: 'webapp-testing', source: 'import', repo: 'anthropics/skills', available: true }], apps: [{ id: 'tavily', available: true }], tasks: [] },
    ],
  },
  { id: 'dev', name: { en: 'Software squad', zh: '研发小队' }, tagline: { en: 'Plan, build.', zh: '规划、开发。' }, description: { en: 'Ship.', zh: '交付。' }, color: '#0f766e', kickoff: { en: 'Lead: ask me.', zh: '负责人：问我。' }, bots: [] },
];
const LIBRARY = { skills: [{ name: 'deep-research', description: 'Research a topic.', source: 'user' }, { name: 'xlsx', description: 'Spreadsheets.', source: 'bundled' }, { name: 'weekly', description: 'Already there', source: 'user' }], sources: [] };
const GITHUB = { ok: true, owner: 'anthropics', repo: 'skills', ref: 'main', skills: [{ name: 'mcp-builder', description: 'Build MCP servers.', path: 'skills/mcp-builder', files: 9 }, { name: 'pdf', description: 'PDFs.', path: 'skills/pdf', files: 12 }] };
const LOCAL = { ok: true, root: '/home/me/skills', truncated: false, skills: [
  { name: 'fresh', description: 'A new one.', path: '/home/me/skills/fresh', files: 3 },
  { name: 'notes', description: 'Imported before.', path: '/home/me/skills/notes', files: 2 },
  { name: 'report', description: 'Clashes with a hand-written one.', path: '/home/me/skills/report', files: 1 },
] };
const EXTERNAL = { items: [
  { from: 'Codex', name: 'mcp-logseq', serverName: 'mcp-logseq', template: 'mcp-stdio', config: { command: 'uvx', args: ['mcp-logseq'], env: { LOGSEQ_API_TOKEN: 'lsq…' } } },
  { from: 'Codex', name: 'files', serverName: 'files', template: 'mcp-stdio', config: { command: 'npx', args: ['x'], env: {} } },
  { from: 'Claude Code', name: 'gh', serverName: 'gh', template: 'mcp-http', config: { url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: 'Bea…' } } },
] };
const MESSAGES = [
  { id: 'm1', from: 'user', to: 'bot-a', text: 'Plan the launch', at: Date.now() - 60_000, kind: 'user' },
  { id: 'm2', from: 'bot-a', to: 'bot-b', text: 'Please write the code', at: Date.now() - 30_000, kind: 'dm' },
  { id: 'm3', from: 'bot-a', to: 'user', text: 'Bob is on it', at: Date.now() - 10_000, kind: 'reply' },
];
const TASKS = [
  { id: 't1', botId: 'bot-a', title: 'Morning brief', prompt: 'Brief me', kind: 'schedule', scheduledAt: new Date(Date.now() + 3_600_000).toISOString(), status: 'active', timing: { kind: 'daily', daily: { time: '09:00:00', time_zone: 'Asia/Singapore' } }, describe: 'daily 09:00', lastDelivery: { deliveredAt: new Date(Date.now() - 86_400_000).toISOString() } },
  { id: 't2', botId: 'bot-a', title: 'Weekly', prompt: 'Report', scheduledAt: null, status: 'paused', timing: { kind: 'weekly', weekly: { time: '10:30:00', time_zone: 'UTC', weekdays: [1, 2, 3, 4, 5] } } },
];

const DAY = 86_400_000;
const USAGE = {
  range: { name: '7d', from: Date.now() - 6 * DAY, to: Date.now() + DAY, bucket: DAY },
  totals: { tokens: 1_250_000, input: 50_000, output: 20_000, cacheRead: 1_180_000, cacheWrite: 0, calls: 42, cost: { USD: 1.234 }, unpriced: 3000, tasks: 7, cacheRate: 0.95 },
  prev: { tokens: 1_000_000, calls: 30, cost: {}, unpriced: 0, tasks: 5 },
  series: Array.from({ length: 7 }, (_, i) => ({ t: Date.now() - (6 - i) * DAY, tokens: i * 100_000, byBot: { 'bot-a': i * 60_000, 'bot-b': i * 40_000 }, cost: { USD: i * 0.1 } })),
  bots: [{ bot: 'bot-a', tokens: 800_000, calls: 30, tasks: 5, cost: { USD: 1 } }, { bot: 'bot-b', tokens: 450_000, calls: 12, tasks: 2, cost: { USD: 0.234 } }],
  models: [{ provider: 'p', model: 'm', tokens: 1_247_000, calls: 40, cost: { USD: 1.234 }, priced: true }, { provider: 'q', model: 'mystery-1', tokens: 3000, calls: 2, cost: {}, priced: false }],
  kinds: [{ kind: 'chat', tokens: 1_200_000, calls: 38, cost: { USD: 1.2 } }, { kind: 'memory', tokens: 50_000, calls: 4, cost: { USD: 0.034 } }],
  schedules: [{ id: 'sch-1', title: 'Morning brief', bot: 'bot-a', runs: 3, tokens: 300_000, cost: { USD: 0.3 } }],
  tasks: [{ id: 'task-1', bot: 'bot-a', trigger: 'schedule', sched: 'sch-1', title: 'Morning brief', start: Date.now() - 3_600_000, end: Date.now() - 3_500_000, status: 'done', tokens: 100_000, calls: 5, cost: { USD: 0.1 } }, { id: 'task-2', bot: 'bot-b', trigger: 'chat', via: 'telegram', title: 'Fix the login bug', start: Date.now() - 60_000, end: null, status: 'running', tokens: 5000, calls: 1, cost: {} }],
  topTasks: [],
};
const BOT_MEMORY = {
  scope: 'bot-a',
  notes: [{ id: 'n-1', text: 'Kada prefers short answers.', kind: 'preference', source: 'auto', at: Date.now() - DAY, updated: Date.now() - DAY }, { id: 'n-2', text: 'Never email on weekends.', kind: 'lesson', source: 'user', pinned: true, at: Date.now(), updated: Date.now() }],
  journal: [{ id: 'j-1', at: Date.now() - 3_600_000, bot: 'bot-a', title: 'Morning brief', summary: 'Sent the morning brief with three items.' }],
  topic: { sessionId: 'sess-a', startedAt: Date.now() - 7_200_000, tasks: 3, lastPrompt: 45_000 },
  topics: [{ sessionId: 'sess-old', startedAt: Date.now() - 3 * DAY, endedAt: Date.now() - 2 * DAY, tasks: 9, reason: 'idle', titles: ['Plan the launch', 'Weekly review'] }],
  model: null,
  settings: { auto: true, model: null, dream: true, dreamTime: '03:00' },
};
const PROJECT_MEMORY = { scope: 'pjopc00001', project: { id: 'pjopc00001', key: 'OPC', name: 'One-person company' }, notes: [{ id: 'p-1', text: 'Pricing is in USD only.', kind: 'fact', source: 'auto', at: 1, updated: 1 }], today: '2026-11-19' };
const TEAM_MEMORY = { scope: 'team', today: '2026-11-19', projects: [{ id: 'pjopc00001', key: 'OPC', name: 'One-person company', count: 1 }, { id: 'pjweb00001', key: 'WEB', name: 'Website', count: 0 }], notes: [{ id: 't-1', text: 'The company is called Acme.', kind: 'fact', source: 'dream', at: 1, updated: 1 }, { id: 't-2', text: 'Family day on 1/1.', kind: 'fact', source: 'auto', until: '2999-01-01', at: 1, updated: 1 }, { id: 't-3', text: 'An old offer.', kind: 'fact', source: 'auto', until: '2001-01-01', at: 1, updated: 1 }], digests: [{ date: '2026-11-15', text: '## Done\nAda sent the brief.', at: 1 }], journal: BOT_MEMORY.journal, dream: { lastDate: '2026-11-16', lastAt: Date.now() - 5 * 3_600_000 }, settings: { auto: true, model: null, dream: true, dreamTime: '03:00' } };
const SOURCES = {
  writable: true,
  apis: ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'],
  custom: [{ route: 'bots-local', name: 'Local', api: 'openai-completions', baseURL: 'http://127.0.0.1:1234/v1', models: [{ id: 'qwen' }], keyConfigured: true }],
  logins: [
    { id: 'codex', name: 'Codex CLI', product: 'ChatGPT', found: true, account: 'k@example.com', plan: 'pro', supported: true, route: 'openai-codex', connected: false, sync: false },
    { id: 'claude-code', name: 'Claude Code', product: 'Claude', found: true, supported: false, reason: 'terms' },
  ],
};
const SETTINGS = { topics: { idleHours: 6, maxContextK: 128 }, memory: { auto: true, model: null, dream: true, dreamTime: '03:00' }, prices: {}, codex: { sync: false } };
const PRICES = { overrides: {}, list: { name: 'LiteLLM', count: 1800, fetchedAt: Date.now() }, models: [{ model: 'm', provider: 'p', price: { input: 1, output: 2, currency: 'USD', source: 'catalog' } }, { model: 'mystery-1', provider: 'q', price: null }] };

// Tasks (tickets in the Host), in the shapes of PLAN-0.8 §6.3.
const MIN = 60_000;
const ticketRow = (id, botId, stage, title, extra = {}) => ({ id, title, botId, stage, requester: { kind: 'bot', botId: 'bot-a' }, createdAt: Date.now() - 90 * MIN, updatedAt: Date.now() - 10 * MIN, ...extra });
const TICKETS = [
  ticketRow('tfailed01', 'bot-b', 'failed', 'Deploy the site', { updatedAt: Date.now() - 20 * MIN, lastReport: { status: 'blocked', preview: 'No access to the server' } }),
  ticketRow('tquestion', 'bot-b', 'question', 'Which logo do you prefer?', { via: 'telegram', updatedAt: Date.now() - 2 * MIN, lastReport: { status: 'question', preview: 'Blue or green?' } }),
  ticketRow('tstalled1', 'bot-c', 'stalled', 'Write the launch post', { requester: { kind: 'user' }, via: 'panel', updatedAt: Date.now() - 40 * MIN }),
  ticketRow('tworking1', 'bot-b', 'working', 'Fix the login bug', { via: 'slack', updatedAt: Date.now() - 5 * MIN, lastReport: { status: 'progress', preview: 'Found the cause' } }),
  ticketRow('tqueued01', 'bot-c', 'queued', 'Translate the docs', { updatedAt: Date.now() - 1 * MIN }),
  ticketRow('tdone0001', 'bot-b', 'done', 'Weekly numbers', { updatedAt: Date.now() - 60 * MIN, lastReport: { status: 'done', preview: 'Revenue up 12%' } }),
  ticketRow('tstopped1', 'bot-c', 'stopped', 'Old idea', { updatedAt: Date.now() - 300 * MIN }),
];
const TICKET_DETAIL = {
  tquestion: {
    text: 'Draw two logo options and ask Kada which one he prefers.',
    sessionId: 'ticket-tquestion',
    origin: { threadKey: 'telegram:tg:42', via: 'telegram', who: 'Kada', label: 'Telegram · Kada' },
    threads: [{ key: 'telegram:tg:42', kind: 'telegram', label: 'Telegram · Kada' }],
    parentId: 'tworking1',
    children: ['tqueued01'],
    reports: [
      { at: Date.now() - 2 * MIN, status: 'question', text: '**Blue** or green?' },
      { at: Date.now() - 30 * MIN, status: 'progress', text: 'Drafted two options.' },
    ],
    runs: [{ id: 'r1', tokens: 12_000, cost: { USD: 0.02 } }, { id: 'r2', tokens: 3_000, cost: { USD: 0.005 } }],
    // The Host's totals include the task's memory summary, outside any run.
    usage: { tokens: 16_000, calls: 4, cost: { USD: 0.03 } },
  },
  tfailed01: {
    text: 'Deploy it.',
    sessionId: 'ticket-tfailed01',
    error: 'Connection refused (3 tries).',
    origin: { threadKey: 'panel:sess-a', who: 'the user' },
    threads: [{ key: 'panel:sess-a', kind: 'panel', label: 'Panel' }],
    reports: [],
    runs: [],
    ended: { at: Date.now() - 20 * MIN, by: 'system', outcome: 'failed' },
  },
};
const ticketView = (id) => {
  const row = TICKETS.find((r) => r.id === id);
  return row ? { ...row, reports: [], threads: [], runs: [], sessionId: `ticket-${id}`, ...(TICKET_DETAIL[id] ?? {}) } : null;
};
const TICKET_AFTER = { stop: 'stopped', retry: 'working', close: 'done' };
// The person's requests (Bots 0.11), as GET /needs lists them.
const NEEDS = [
  { id: 'nwaiting1', title: 'A logo for the launch', status: 'waiting', done: 0, total: 1, waiting: ['tquestion'], bots: ['bot-b'], via: 'telegram', who: 'Kada', asked: 'Make us a logo', latest: { status: 'question', at: Date.now() - 2 * MIN, botId: 'bot-b', ticket: 'tquestion', preview: 'Blue or green?' }, createdAt: Date.now() - 50 * MIN, updatedAt: Date.now() - 2 * MIN },
  { id: 'nworking1', title: 'Q3 competitor pricing table', ref: 'OPC-1', projectId: 'pjopc00001', number: 1, status: 'working', done: 1, total: 3, failed: 1, bots: ['bot-b', 'bot-c'], via: 'panel', asked: 'Compare Q3 pricing', latest: { status: 'progress', at: Date.now() - 5 * MIN, botId: 'bot-c', ticket: 'tworking1', preview: 'Europe half done' }, createdAt: Date.now() - 90 * MIN, updatedAt: Date.now() - 5 * MIN },
  { id: 'ndone0001', title: 'Weekly numbers', status: 'done', done: 1, total: 1, bots: ['bot-b'], via: 'panel', createdAt: Date.now() - 200 * MIN, updatedAt: Date.now() - 60 * MIN, endedAt: Date.now() - 60 * MIN, latest: { status: 'done', at: Date.now() - 60 * MIN, botId: 'bot-b', ticket: 'tdone0001', preview: 'Revenue up 12%' } },
  { id: 'nstopped1', title: 'Old idea', status: 'stopped', done: 0, total: 1, bots: ['bot-c'], createdAt: Date.now() - 400 * MIN, updatedAt: Date.now() - 300 * MIN, closed: { at: Date.now() - 300 * MIN, by: 'user' } },
  // A card filed on the board for later (Bots 0.12), older than a week.
  { id: 'ntodo0001', title: 'Pricing page', ref: 'OPC-2', projectId: 'pjopc00001', number: 2, status: 'todo', after: [{ id: 'nworking1', ref: 'OPC-1', title: 'Q3 competitor pricing table', status: 'working' }], done: 0, total: 0, bots: [], via: 'board', asked: 'Pricing page', createdAt: Date.now() - 9 * 24 * 60 * MIN, updatedAt: Date.now() - 9 * 24 * 60 * MIN },
];
// The projects cards are filed under (Bots 0.12), as GET /projects lists them.
const PROJECTS = [{ id: 'pjopc00001', key: 'OPC', name: 'One-person company', brief: 'Ship weekly.', dir: '/Users/me/opc', next: 3, counts: { todo: 1, working: 1, waiting: 0, done: 0, stopped: 0 } }];
const NEED_DETAIL = {
  nwaiting1: {
    auto: true,
    asks: [{ id: 'm1', at: Date.now() - 50 * MIN, text: 'Make us a logo' }, { id: 'm2', at: Date.now() - 40 * MIN, text: 'Something calm, please' }],
    results: [],
    tickets: [TICKETS[1]],
  },
  ndone0001: { asks: [{ at: Date.now() - 200 * MIN, text: 'How did we do this week?' }], results: [{ at: Date.now() - 60 * MIN, botId: 'bot-b', ticket: 'tdone0001', text: 'Revenue up **12%**.' }], tickets: [TICKETS[5]] },
  ntodo0001: { description: 'Three tiers, yearly toggle.', asks: [{ at: Date.now() - 9 * 24 * 60 * MIN, text: 'Pricing page\n\nThree tiers, yearly toggle.', via: 'board' }], results: [], tickets: [] },
};
const needView = (id) => {
  const row = NEEDS.find((r) => r.id === id);
  return row ? { asks: [], results: [], tickets: [], ...row, ...(NEED_DETAIL[id] ?? {}) } : null;
};

function mockFetch(posts = []) {
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (init?.method === 'POST') {
      const body = JSON.parse(init.body);
      posts.push({ path, body });
      if (path.endsWith('/open')) return { ok: true, json: async () => ({ ok: true, sessionId: 'sess-a' }) };
      if (path.endsWith('/teams/create') || path.endsWith('/teams/update')) return { ok: true, json: async () => ({ ok: true, team: { id: body.id ?? 'supply-chain', name: { en: body.name, zh: body.name }, tagline: { en: body.tagline, zh: body.tagline }, color: body.color, custom: true, members: body.members ?? [], lead: body.lead ?? null } }) };
      if (path.endsWith('/teams/hire')) return { ok: true, json: async () => ({ ok: true, team: body.id, bots: [BOTS[1]], dispatcherId: 'bot-a', kickoff: 'Hi, introduce the team.', skipped: [{ bot: 'echo', kind: 'skill', name: 'morning' }] }) };
      if (path.endsWith('/qa/library')) {
        if (body.action === 'save-team') return { ok: true, json: async () => ({ ok: true, team: body.team }) };
        if (body.action === 'save-workflow') return { ok: true, json: async () => ({ ok: true, workflow: body.workflow }) };
        if (body.action === 'save-role') {
          QA_LIBRARY.roles = [...QA_LIBRARY.roles.filter((role) => role.id !== body.role.id), body.role];
          return { ok: true, json: async () => ({ ok: true, role: body.role }) };
        }
        return { ok: true, json: async () => ({ ok: true }) };
      }
      if (path.endsWith('/qa/catalog')) {
        QA_CATALOG.status = 'synced';
        return { ok: true, json: async () => ({ status: 'synced', count: QA_CATALOG.items.length }) };
      }
      if (path.endsWith('/qa/teams/hire')) return { ok: true, json: async () => ({ ok: true, team: 'sprint-squad', dispatcherId: 'bot-a', roleAssignments: [{ roleId: 'qa-lead', botId: 'bot-b' }] }) };
      if (path.endsWith('/skills/github')) return { ok: true, json: async () => GITHUB };
      if (path.endsWith('/skills/local')) return { ok: true, json: async () => LOCAL };
      if (path.endsWith('/skills/import')) return { ok: true, json: async () => ({ ok: true, bot: BOTS[1], added: body.items.map((i) => (i.path ?? i.local).split('/').pop()), updated: [], skipped: [], failed: [] }) };
      if (path.endsWith('/skills/write')) return { ok: true, json: async () => ({ ok: true, sessionId: 'sess-b' }) };
      if (path.endsWith('/apps/import')) return { ok: true, json: async () => ({ ok: true, bot: BOTS[1], added: body.names }) };
      if (path.endsWith('/projects/save')) return { ok: true, json: async () => ({ ok: true, project: { ...PROJECTS[0], ...body.project, id: body.project.id ?? 'pjnew00001' } }) };
      if (path.endsWith('/projects/default-dir')) return { ok: true, json: async () => ({ ok: true, key: body.key || 'WEB', dir: '/Users/me/Documents/DSH-QA-Team/WEB' }) };
      if (path === '/__dsh_bots/save') return { ok: true, json: async () => ({ ok: true, bot: { ...BOTS[0], ...body.bot, id: body.bot.id ?? 'bot-new' } }) };
      if (path.endsWith('/needs/create')) return { ok: true, json: async () => ({ ok: true, ...needView('ntodo0001'), id: 'nnew00001', title: body.title, status: body.start ? 'working' : 'todo' }) };
      if (path.endsWith('/projects/delete')) return { ok: true, json: async () => ({ ok: true, cards: 2 }) };
      const needAct = /^\/__dsh_bots\/needs\/([^/]+)\/(rename|drop|start|done|save)$/.exec(path);
      if (needAct) {
        const view = needView(decodeURIComponent(needAct[1]));
        const after = { drop: { status: 'stopped' }, rename: { title: body.title }, start: { status: 'working' }, done: { status: 'done' }, save: body };
        return { ok: true, json: async () => ({ ok: true, ...view, ...after[needAct[2]] }) };
      }
      const act = /^\/__dsh_bots\/tickets\/([^/]+)\/(stop|retry|close|message)$/.exec(path);
      if (act) {
        const view = ticketView(decodeURIComponent(act[1]));
        if (!view) return { ok: false, status: 404, json: async () => null };
        return { ok: true, json: async () => (act[2] === 'message' ? { ok: true } : { ...view, stage: TICKET_AFTER[act[2]] }) };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    }
    if (path.startsWith('/__dsh_bots/needs/')) {
      const view = needView(decodeURIComponent(path.slice('/__dsh_bots/needs/'.length).split('?')[0]));
      return view ? { ok: true, json: async () => view } : { ok: false, status: 404, json: async () => null };
    }
    if (path.startsWith('/__dsh_bots/needs')) return { ok: true, json: async () => ({ items: NEEDS, next_offset: null }) };
    if (path.startsWith('/__dsh_bots/projects')) return { ok: true, json: async () => ({ items: PROJECTS }) };
    if (path.startsWith('/__dsh_bots/tickets/')) {
      const view = ticketView(decodeURIComponent(path.slice('/__dsh_bots/tickets/'.length).split('?')[0]));
      return view ? { ok: true, json: async () => view } : { ok: false, status: 404, json: async () => null };
    }
    if (path.startsWith('/__dsh_bots/tickets')) {
      const q = new URL(path, 'http://x').searchParams;
      const items = TICKETS.filter((r) => !q.get('bot') || r.botId === q.get('bot'));
      return { ok: true, json: async () => ({ items, next_offset: null }) };
    }
    if (path.startsWith('/__dsh_bots/state')) return { ok: true, json: async () => STATE };
    if (path.startsWith('/__dsh_bots/catalog')) return { ok: true, json: async () => CATALOG };
    if (path.startsWith('/__dsh_bots/qa/library')) return { ok: true, json: async () => JSON.parse(JSON.stringify(QA_LIBRARY)) };
    if (path.startsWith('/__dsh_bots/qa/catalog')) return { ok: true, json: async () => QA_CATALOG };
    if (path.startsWith('/__dsh_bots/messages')) return { ok: true, json: async () => ({ items: MESSAGES }) };
    if (path.startsWith('/__dsh_bots/schedules')) return { ok: true, json: async () => ({ items: TASKS }) };
    if (path.startsWith('/__dsh_bots/teams')) return { ok: true, json: async () => TEAMS };
    if (path.startsWith('/__dsh_bots/skills/local')) return { ok: true, json: async () => ({ places: [{ path: '/home/me/.claude/skills', label: '~/.claude/skills' }] }) };
    if (path.startsWith('/__dsh_bots/skills/magpie')) return { ok: true, json: async () => MAGPIE };
    if (path.startsWith('/__dsh_bots/skills/library')) return { ok: true, json: async () => LIBRARY };
    if (path.startsWith('/__dsh_bots/apps/external')) return { ok: true, json: async () => EXTERNAL };
    if (path.startsWith('/__dsh_bots/usage')) return { ok: true, json: async () => USAGE };
    if (path.startsWith('/__dsh_bots/memory')) return { ok: true, json: async () => (path.includes('bot=team') ? TEAM_MEMORY : path.includes('bot=pj') ? PROJECT_MEMORY : BOT_MEMORY) };
    if (path.startsWith('/__dsh_bots/models/sources')) return { ok: true, json: async () => SOURCES };
    if (path.startsWith('/__dsh_bots/settings')) return { ok: true, json: async () => ({ settings: SETTINGS }) };
    if (path.startsWith('/__dsh_bots/prices')) return { ok: true, json: async () => PRICES };
    return { ok: false, status: 404, json: async () => null };
  };
  return posts;
}

/** Render the panel until its fetches settle. */
async function renderSettled(component, props, hooks) {
  hooks.reset();
  component(props);
  for (let i = 0; i < 4; i += 1) {
    await flush();
    hooks.rewind();
    component(props);
  }
  await flush();
  hooks.rewind();
  return component(props);
}

test('the client registers its tool views, the panel, the badges and /bots', async () => {
  const { exports } = await loadClient();
  assert.deepEqual(exports.inject, ['slots', 'locale']);
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const names = seen.slots.map((s) => [s.options.name, s.options.key ?? s.options.id]);
  assert.deepEqual(names, [
    ['tool.call.toolview', 'bot_send_message'],
    ['tool.call.toolview', 'bot_create'],
    ['tool.call.toolview', 'bot_update'],
    ['tool.call.toolview', 'bot_delete'],
    ['tool.call.toolview', 'bot_list'],
    ['tool.call.toolview', 'bot_schedule'],
    ['sidebar.panellist', 'bots'],
    ['main', 'bots'],
    ['conversation.session.header.utilities', 'bots'],
    ['sidebar.session.row.leading', 'bots'],
  ]);
  const icon = seen.slots.find((s) => s.options.name === 'sidebar.panellist');
  assert.equal(icon.options.label(), 'DSH-QA Team');
  assert.equal(icon.options.order, 31);
  assert.equal(icon.component({ size: 20, active: true }).props.width, 20);
  assert.equal(seen.locale.ns, 'bots');
  assert.deepEqual(Object.keys(seen.locale.dict.zh).sort(), Object.keys(seen.locale.dict.en).sort());
  assert.deepEqual(seen.injected, ['remote', 'remote.pluginManager', 'remoteAccess', 'slots', 'layout', 'commandUi']);
  const [decoration] = seen.decorations;
  assert.equal(decoration.name, 'bots');
  assert.equal(decoration.available(), true);
  decoration.ui.run({});
  assert.deepEqual(seen.selected, ['bots']);
});

test('the schedule builder validates each timing mode and saves a valid cron schedule', async () => {
  const v = await openTab('schedules', 'bot-a');
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-schedule'])[0].props.onClick();
  await v.rerender(1);
  const change = async (node, value) => {
    node.props.onChange({ target: { value } });
    await v.rerender(1);
  };
  await change(findAll(v.tree, (n) => n.type === 'input' && n.props.placeholder === 'Morning brief')[0], 'Nightly QA');
  await change(findAll(v.tree, (n) => n.type === 'textarea')[0], 'Review new requirement changes');
  const save = () => findAll(v.tree, (n) => n.props['data-dsh-bots-save-schedule'])[0];
  const mode = async (name) => {
    findAll(v.tree, (n) => n.props['data-dsh-bots-mode'] === name)[0].props.onClick();
    await v.rerender(1);
  };

  await mode('at');
  await change(findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'datetime-local')[0], 'not-a-date');
  assert.equal(save().props.disabled, true, 'an invalid one-time date is blocked');
  await change(findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'datetime-local')[0], '2030-01-02T09:30');
  assert.equal(save().props.disabled, false);

  await mode('every');
  await change(findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'number')[0], '0');
  assert.equal(save().props.disabled, true, 'a non-positive interval is blocked');
  await change(findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'number')[0], '2');
  await change(findAll(v.tree, (n) => n.type === 'select')[0], 'minutes');
  assert.equal(save().props.disabled, false);

  await mode('daily');
  await change(findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'time')[0], 'bad');
  assert.equal(save().props.disabled, true, 'an invalid daily time is blocked');
  await change(findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'time')[0], '08:30');

  await mode('weekly');
  for (let day = 0; day < 5; day += 1) {
    findAll(v.tree, (n) => n.type === 'button' && n.props.className === 'dshb-chip' && n.props['data-dsh-bots-mode'] === undefined && n.props['data-active'] === true)[0].props.onClick();
    await v.rerender(1);
  }
  assert.equal(save().props.disabled, true, 'a weekly schedule needs at least one weekday');
  findAll(v.tree, (n) => n.type === 'button' && n.props.className === 'dshb-chip' && n.props['data-dsh-bots-mode'] === undefined && n.props['data-active'] !== true).at(-1).props.onClick();
  await v.rerender(1);
  assert.equal(save().props.disabled, false);

  await mode('cron');
  await change(findAll(v.tree, (n) => n.type === 'input' && n.props.list === 'dshb-zones')[0], 'Asia/Shanghai');
  const cron = () => findAll(v.tree, (n) => n.type === 'input' && n.props.className?.includes('dshb-mono'))[0];
  await change(cron(), '0 9 * *');
  assert.equal(save().props.disabled, true, 'a cron expression must have five fields');
  await change(cron(), '0 9 * * 1-5');
  assert.equal(save().props.disabled, false);
  save().props.onClick();
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/schedules/save')).body, {
    botId: 'bot-a', title: 'Nightly QA', prompt: 'Review new requirement changes',
    timing: { kind: 'cron', cron: { expression: '0 9 * * 1-5', time_zone: 'Asia/Shanghai' } },
  });
  v.hooks.runCleanups();
});

test('a schedule with an unsupported timing mode is blocked with a clear validation error', async () => {
  const v = await openTab('schedules', 'bot-a');
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-schedule'])[0].props.onClick();
  await v.rerender(1);
  v.hooks.setStateForTest((value) => value?.form?.mode === 'daily', (value) => ({ ...value, form: { ...value.form, mode: 'unsupported' } }));
  await v.rerender(1);
  const save = findAll(v.tree, (n) => n.props['data-dsh-bots-save-schedule'])[0];
  assert.equal(save.props.disabled, true);
  assert.ok(collect(v.tree).includes('Pick a time.'));
  assert.equal(v.posts.some((post) => post.path.endsWith('/schedules/save')), false);
  v.hooks.runCleanups();
});

test('the schedules panel explains failed and malformed list responses', async () => {
  const failed = await openTab('schedules', 'bot-a', {}, async (url) => {
    if (url.includes('/schedules?bot=bot-a')) return { ok: false, status: 503, json: async () => null };
    return undefined;
  });
  try {
    assert.ok(collect(failed.tree).join(' ').includes('Bots are not reachable.'));
  } finally {
    failed.hooks.runCleanups();
  }

  const malformed = await openTab('schedules', 'bot-a', {}, async (url) => {
    if (url.includes('/schedules?bot=bot-a')) return { ok: true, json: async () => ({ items: 'not-a-list' }) };
    return undefined;
  });
  try {
    assert.ok(collect(malformed.tree).join(' ').includes('Bots are not reachable.'));
  } finally {
    malformed.hooks.runCleanups();
  }
});

test('the schedule editor requires a title and instruction before posting', async () => {
  const v = await openTab('schedules', 'bot-a');
  try {
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-schedule'])[0].props.onClick();
    await v.rerender(1);
    const save = () => findAll(v.tree, (n) => n.props['data-dsh-bots-save-schedule'])[0];
    save().props.onClick();
    await v.rerender(1);
    assert.ok(collect(v.tree).join(' ').includes('Give it a title and an instruction.'));
    assert.equal(v.posts.some((post) => post.path.endsWith('/schedules/save')), false);

    const title = findAll(v.tree, (n) => n.type === 'input' && n.props.placeholder === 'Morning brief')[0];
    title.props.onChange({ target: { value: 'Release review' } });
    await v.rerender(1);
    save().props.onClick();
    await v.rerender(1);
    assert.ok(collect(v.tree).join(' ').includes('Give it a title and an instruction.'));
    assert.equal(v.posts.some((post) => post.path.endsWith('/schedules/save')), false, 'a missing instruction also prevents the request');
  } finally {
    v.hooks.runCleanups();
  }
});

test('a rejected schedule save without a reason uses the default error message', async () => {
  const v = await openTab('schedules', 'bot-a', {}, async (url) => {
    if (url.endsWith('/schedules/save')) return { ok: true, json: async () => ({ ok: false, reason: '' }) };
    return undefined;
  });
  try {
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-schedule'])[0].props.onClick();
    await v.rerender(1);
    findAll(v.tree, (n) => n.type === 'input' && n.props.placeholder === 'Morning brief')[0].props.onChange({ target: { value: 'Release review' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.type === 'textarea')[0].props.onChange({ target: { value: 'Check release criteria.' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-save-schedule'])[0].props.onClick();
    await v.rerender(2);
    assert.ok(collect(v.tree).join(' ').includes('Could not save.'));
  } finally {
    v.hooks.runCleanups();
  }
});

test('existing schedules reopen in the matching editor mode with their saved timing values', async () => {
  const saved = TASKS.slice();
  TASKS.push(
    { id: 't-every', botId: 'bot-a', title: 'Every two minutes', status: 'active', timing: { kind: 'every', every_seconds: 120 } },
    { id: 't-cron', botId: 'bot-a', title: 'Weekday cron', status: 'active', timing: { kind: 'cron', cron: { expression: '15 8 * * 1-5', time_zone: 'UTC' } } },
    { id: 't-at', botId: 'bot-a', title: 'One time', status: 'active', timing: { kind: 'at', at: '2030-01-02T09:30:00' } },
    { id: 't-rrule', botId: 'bot-a', title: 'Legacy timing', status: 'paused', timing: { kind: 'rrule', rrule: 'DTSTART:20300102T090000\nRRULE:FREQ=DAILY' } },
  );
  try {
    const v = await openTab('schedules', 'bot-a');
    for (const [id, mode] of [['t1', 'daily'], ['t2', 'weekly'], ['t-every', 'every'], ['t-cron', 'cron'], ['t-at', 'at'], ['t-rrule', 'daily']]) {
      const card = findAll(v.tree, (n) => n.props['data-dsh-bots-task'] === id)[0];
      findAll(card, (n) => n.props.title === 'Edit')[0].props.onClick();
      await v.rerender(1);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-mode'] === mode)[0].props['data-active'], true, id);
      if (id === 't1') assert.equal(findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'time')[0].props.value, '09:00');
      if (id === 't2') assert.equal(findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'time')[0].props.value, '10:30');
      if (id === 't-every') {
        assert.equal(findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'number')[0].props.value, 2);
        assert.equal(findAll(v.tree, (n) => n.type === 'select')[0].props.value, 'minutes');
      }
      if (id === 't-cron') assert.equal(findAll(v.tree, (n) => n.type === 'input' && n.props.className?.includes('dshb-mono'))[0].props.value, '15 8 * * 1-5');
      if (id === 't-at') assert.equal(findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'datetime-local')[0].props.value, '2030-01-02T09:30');
      findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
      await v.rerender(1);
    }
    const timingLabels = findAll(v.tree, (n) => n.props['data-dsh-bots-timing']).map((n) => collect(n).join(' '));
    assert.ok(timingLabels.some((label) => /Every 2 min/.test(label)));
    assert.ok(timingLabels.some((label) => /15 8 \* \* 1-5/.test(label)));
    assert.ok(timingLabels.some((label) => /Every day/.test(label)));
  } finally {
    TASKS.splice(0, TASKS.length, ...saved);
  }
});

test('schedules: partial, legacy and unusual timing payloads keep readable labels and editable defaults', async () => {
  const saved = TASKS.slice();
  const savedZone = CATALOG.zone;
  const extras = [
    { id: 't-every-days', botId: 'bot-a', title: 'Every two days', status: 'active', timing: { kind: 'every', every_seconds: 172_800 } },
    { id: 't-every-hours', botId: 'bot-a', title: 'Every two hours', status: 'active', timing: { kind: 'every', every_seconds: 7200 } },
    { id: 't-every-zero', botId: 'bot-a', title: 'Missing interval', status: 'active', timing: { kind: 'every', every_seconds: 0 } },
    { id: 't-daily-empty', botId: 'bot-a', title: 'Daily fallback', status: 'active', timing: { kind: 'daily', daily: { time: '', time_zone: null } } },
    { id: 't-weekly-empty', botId: 'bot-a', title: 'Weekly fallback', status: 'active', timing: { kind: 'weekly', weekly: { time: '', time_zone: null, weekdays: null } } },
    { id: 't-weekly-all', botId: 'bot-a', title: 'Every weekday and weekend', status: 'active', timing: { kind: 'weekly', weekly: { time: '09:00', time_zone: 'UTC', weekdays: [1, 2, 3, 4, 5, 6, 7] } } },
    { id: 't-cron-empty', botId: 'bot-a', title: 'Cron fallback', status: 'active', timing: { kind: 'cron', cron: { expression: null, time_zone: null } } },
    { id: 't-at-invalid', botId: 'bot-a', title: 'Invalid one-time value', status: 'active', timing: { kind: 'at', at: 'not-a-date' } },
    { id: 't-rrule-edit', botId: 'bot-a', title: 'Legacy rule', status: 'active', timing: { kind: 'rrule', rrule: 'DTSTART:20300102T090000\nRRULE:FREQ=DAILY' } },
    { id: 't-unknown-edit', botId: 'bot-a', title: 'Unknown rule', status: 'active', timing: { kind: 'future-format' } },
    { id: 't-host-label', botId: 'bot-a', title: 'Host timing label', status: 'active', describe: 'Host supplied timing', timing: { kind: 'daily', get daily() { throw new Error('unreadable timing') } } },
  ];
  TASKS.push(...extras);
  CATALOG.zone = '';
  try {
    const v = await openTab('schedules', 'bot-a');
    const labels = findAll(v.tree, (n) => n.props['data-dsh-bots-timing']).map((n) => collect(n).join(' '));
    assert.ok(labels.includes('Every 2 d'));
    assert.ok(labels.includes('Every 2 h'));
    assert.ok(labels.includes('Host supplied timing'));
    assert.ok(labels.includes('Custom timing'));
    assert.ok(labels.some((label) => /Every day/.test(label)));

    const edit = async (id, expectedMode) => {
      const row = findAll(v.tree, (n) => n.props['data-dsh-bots-task'] === id)[0];
      findAll(row, (n) => n.props.title === 'Edit')[0].props.onClick();
      await v.rerender(1);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-mode'] === expectedMode)[0].props['data-active'], true, id);
      return () => findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
    };
    let cancel = await edit('t-every-hours', 'every');
    assert.equal(findAll(v.tree, (n) => n.type === 'select')[0].props.value, 'hours');
    cancel();
    await v.rerender(1);
    cancel = await edit('t-every-zero', 'every');
    assert.equal(findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'number')[0].props.value, 1);
    cancel();
    await v.rerender(1);
    cancel = await edit('t-daily-empty', 'daily');
    assert.equal(findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'time')[0].props.value, '09:00');
    cancel();
    await v.rerender(1);
    cancel = await edit('t-weekly-empty', 'weekly');
    assert.equal(findAll(v.tree, (n) => n.type === 'button' && n.props.className === 'dshb-chip' && n.props['data-dsh-bots-mode'] === undefined).filter((n) => n.props['data-active']).length, 5);
    cancel();
    await v.rerender(1);
    cancel = await edit('t-cron-empty', 'cron');
    assert.equal(findAll(v.tree, (n) => n.type === 'input' && n.props.className?.includes('dshb-mono'))[0].props.value, '0 9 * * 1-5');
    cancel();
    await v.rerender(1);
    cancel = await edit('t-at-invalid', 'at');
    assert.match(findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'datetime-local')[0].props.value, /^\d{4}-\d\d-\d\dT\d\d:\d\d$/);
    cancel();
    await v.rerender(1);
    cancel = await edit('t-rrule-edit', 'daily');
    assert.equal(findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'time')[0].props.value, '09:00');
    cancel();
    await v.rerender(1);
    cancel = await edit('t-unknown-edit', 'daily');
    assert.equal(findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'time')[0].props.value, '09:00');
    cancel();
    v.hooks.runCleanups();
  } finally {
    TASKS.splice(0, TASKS.length, ...saved);
    CATALOG.zone = savedZone;
  }
});

test('schedules toggle and run tasks, then require confirmation for deletion', async () => {
  const v = await openTab('schedules', 'bot-a');
  const baseFetch = globalThis.fetch;
  let deleteResult = { ok: false, reason: 'schedule is locked' };
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (path.endsWith('/schedules/delete')) {
      const response = await baseFetch(url, init);
      return { ok: response.ok, status: response.status, json: async () => deleteResult };
    }
    return baseFetch(url, init);
  };
  try {
    const card = (id) => findAll(v.tree, (n) => n.props['data-dsh-bots-task'] === id)[0];
    findAll(card('t1'), (n) => n.props.role === 'switch')[0].props.onClick();
    await v.rerender(2);
    findAll(card('t1'), (n) => n.type === 'button' && n.props.title === 'Run now')[0].props.onClick();
    await v.rerender(2);
    assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/schedules/toggle') || p.path.endsWith('/schedules/run')).map((p) => p.body), [
      { id: 't1', active: false }, { id: 't1' },
    ]);

    const openDelete = async () => {
      findAll(card('t2'), (n) => n.type === 'button' && n.props.title === 'Delete')[0].props.onClick();
      await v.rerender(1);
    };
    await openDelete();
    let [dialog] = findAll(v.tree, (n) => n.props.role === 'dialog');
    findAll(dialog, (n) => n.type === 'button')[0].props.onClick();
    await v.rerender(1);
    assert.equal(v.posts.filter((p) => p.path.endsWith('/schedules/delete')).length, 0);

    await openDelete();
    [dialog] = findAll(v.tree, (n) => n.props.role === 'dialog');
    findAll(dialog, (n) => n.type === 'button').at(-1).props.onClick();
    await v.rerender(2);
    let [toast] = findAll(v.tree, (n) => n.props['data-dsh-bots-toast']);
    assert.equal(toast.props['data-dsh-bots-toast'], 'error');
    assert.match(collect(toast).join(' '), /schedule is locked/);

    deleteResult = { ok: true };
    await openDelete();
    [dialog] = findAll(v.tree, (n) => n.props.role === 'dialog');
    findAll(dialog, (n) => n.type === 'button').at(-1).props.onClick();
    await v.rerender(2);
    assert.equal(v.posts.filter((p) => p.path.endsWith('/schedules/delete')).length, 2);
  } finally {
    v.hooks.runCleanups();
    globalThis.fetch = baseFetch;
  }
});

test('the installed update reminder checks registry versions, renders in Chinese, and completes an update', async () => {
  const oldNow = Date.now;
  const oldSetTimeout = globalThis.setTimeout;
  const oldClearTimeout = globalThis.clearTimeout;
  const start = oldNow();
  const timers = new Map();
  let timerId = 0;
  let now = start;
  let hooks;
  let seen;
  let resolveFirstUpdate;
  const names = ['@kadaliao/dsh-qa-team', '@kadaliao/dsh-helper', '@kadaliao/dsh-report', '@kadaliao/dsh-future', '@kadaliao/dsh-registry-offline'];
  const calls = [];
  let failHelperVersionLookup = false;
  const listeners = new Map();
  const navigation = { opened: [], openBundle(bundleName) { this.opened.push(bundleName); } };
  const remote = {
    pluginManager: {
      async listBundles() {
        calls.push(['listBundles']);
        return { ok: true, value: [
          ...names.map((bundleName, index) => ({
            name: bundleName,
            version: `${index + 1}.0.0`,
            enabled: true,
            update: 'registry',
            meta: index === 0 ? { title: { en: bundleName, zh: 'DSH QA 团队' }, icon: 'https://example.invalid/icon.png' } : index === 1 ? { title: null } : index === 2 ? {} : { title: bundleName, icon: 12 },
          })),
          { name: '@kadaliao/dsh-disabled', version: '1.0.0', enabled: false, update: 'registry' },
          { name: '@kadaliao/dsh-manual', version: '1.0.0', enabled: true, update: 'manual' },
          { name: '@kadaliao/dsh-unversioned', enabled: true, update: 'registry' },
          { name: '@someone/other-plugin', version: '1.0.0', enabled: true, update: 'registry' },
        ] };
      },
      async listVersions(bundleName) {
        calls.push(['listVersions', bundleName]);
        const index = names.indexOf(bundleName);
        if (failHelperVersionLookup && bundleName === names[1]) return { ok: false, error: new Error('registry unavailable') };
        if (bundleName === names[3]) return { ok: true, value: { status: 'listed', versions: [{ version: '4.0.1', publishedAt: new Date(start + 60 * 60 * 1000).toISOString(), bundle: true }] } };
        if (bundleName === names[4]) return { ok: true, value: { status: 'unavailable', versions: [] } };
        return {
          ok: true,
          value: {
            status: 'listed',
            ...(index === 2 ? {} : { installed: `${index + 1}.0.0` }),
            ...(index === 2 ? {} : { registry: 'npm' }),
            versions: [null, {}, { version: '0.0.1', bundle: false }, { version: '0.0.2', bundle: true, incompatible: true }, { version: '0.0.3', bundle: true, deprecated: true }, { version: '0.0.4', bundle: true, prerelease: true },
              ...(index === 2 ? [{ version: '3.0.2', publishedAt: new Date(start + 10 * 60 * 1000).toISOString(), bundle: true }] : []),
              { version: `${index + 1}.0.1`, ...(index === 2 ? {} : { publishedAt: new Date(start - 60 * 60 * 1000).toISOString() }), bundle: true }],
          },
        };
      },
      async updateBundle(bundleName, version, options) {
        calls.push(['updateBundle', bundleName, version, options]);
        if (bundleName === names[0]) return new Promise((resolve) => { resolveFirstUpdate = resolve; });
        const attempts = calls.filter((call) => call[0] === 'updateBundle' && call[1] === bundleName).length;
        if (bundleName === names[1] && attempts === 1) throw new Error('connection reset');
        if (bundleName === names[1] && attempts === 2) return { ok: true, value: { result: { application: 'failed', error: { diagnostic: `ERR_PNPM_FETCH_404 ${'x'.repeat(200)}` } }, restore: { application: 'applied' } } };
        return { ok: true, value: { result: { application: 'applied' } } };
      },
    },
    $on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event).delete(fn);
    },
    fire(event, payload) { for (const fn of listeners.get(event) ?? []) fn(payload); },
  };
  try {
    Date.now = () => now;
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (ms >= 1000) {
        const id = ++timerId;
        timers.set(id, { fn: () => fn(...args), ms });
        return id;
      }
      return oldSetTimeout(fn, ms, ...args);
    };
    globalThis.clearTimeout = (id) => {
      if (!timers.delete(id)) oldClearTimeout(id);
    };

    const { exports, hooks: clientHooks } = await loadClient();
    hooks = clientHooks;
    const stored = new Map();
    globalThis.window.localStorage = {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => stored.set(key, String(value)),
      removeItem: (key) => stored.delete(key),
    };
    const context = fakeContext({ services: { remote, pluginNavigation: navigation } });
    seen = context.seen;
    context.ctx.locale.resolveText = (value) => (typeof value === 'object' ? value.zh : 'zh');
    exports.apply(context.ctx);
    await flush();
    await flush();

    const checkTimer = [...timers.entries()].find(([, timer]) => timer.ms === 20_000);
    assert.ok(checkTimer, 'the leader schedules the first registry check');
    now += 20_000;
    checkTimer[1].fn();
    await flush();
    await flush();
    await flush();
    assert.deepEqual(calls.filter((call) => call[0] === 'listVersions').map((call) => call[1]), names);
    failHelperVersionLookup = true;
    const secondCheck = [...timers.values()].find((timer) => timer.ms > 60_000 && timer.ms < 6 * 60 * 60 * 1000);
    assert.ok(secondCheck, 'the next registry check is scheduled');
    now += secondCheck.ms;
    secondCheck.fn();
    for (let i = 0; i < 8; i += 1) await flush();
    failHelperVersionLookup = false;
    const retained = JSON.parse(stored.get('kadaliao-dsh-updates')).offers.map((offer) => offer.name);
    assert.deepEqual(retained, names.slice(0, 3), 'a failed per-plugin lookup retains its previous offer and ignores unsupported versions');

    const slot = seen.slots.find((item) => item.options.name === 'shell.overlay');
    assert.ok(slot, 'the update reminder registers its overlay');
    hooks.reset();
    let tree = slot.component({});
    assert.match(collect(tree).join(' '), /DSH QA 团队/);
    const title = findAll(tree, (node) => node.type === 'button' && collect(node).join(' ') === 'DSH QA 团队')[0];
    title.props.onClick();
    assert.deepEqual(navigation.opened, [names[0]]);
    const get = context.ctx.get;
    context.ctx.get = (name) => {
      if (name === 'pluginNavigation') throw new Error('plugin navigation is unavailable');
      return get(name);
    };
    hooks.rewind();
    tree = slot.component({});
    assert.ok(findAll(tree, (node) => node.props['data-kadaliao-updates-row'] === names[0]).length, 'an unavailable optional navigation service does not hide update offers');
    context.ctx.get = get;
    const firstRow = findAll(tree, (node) => node.props['data-kadaliao-updates-row'] === names[0])[0];
    const update = findAll(firstRow, (node) => node.props['data-kadaliao-updates-action'] === 'primary')[0];
    assert.ok(update);
    update.props.onClick();
    await flush();
    const firstRequest = calls.find((call) => call[0] === 'updateBundle' && call[1] === names[0])[3].requestId;
    remote.fire('plugin-manager/update-state', null);
    remote.fire('plugin-manager/update-state', { requestId: 'different-request', step: 'installing' });
    remote.fire('plugin-manager/update-state', { requestId: firstRequest, step: 'installing' });
    hooks.rewind();
    tree = slot.component({});
    assert.match(collect(tree).join(' '), /正在安装 1\.0\.1/);
    resolveFirstUpdate({ ok: true, value: { result: { application: 'restart-required' } } });
    await flush();
    await flush();
    hooks.rewind();
    tree = slot.component({});
    assert.match(collect(tree).join(' '), /重启 DeepSeek Harness 后生效/);
    assert.ok(calls.some((call) => call[0] === 'updateBundle' && call[1] === names[0] && call[2] === '1.0.1' && call[3].requestId));

    const updateAll = findAll(tree, (node) => node.props['data-kadaliao-updates-action'] === 'primary' && collect(node).join(' ') === '全部更新')[0];
    assert.ok(updateAll, 'remaining offers can be updated together');
    updateAll.props.onClick();
    for (let i = 0; i < 8; i += 1) await flush();
    hooks.rewind();
    tree = slot.component({});
    const unavailable = findAll(tree, (node) => node.props['data-kadaliao-updates-status'] === 'unknown')[0];
    assert.equal(unavailable.props.title, 'connection reset');
    assert.ok(calls.some((call) => call[0] === 'updateBundle' && call[1] === names[2]), 'Update all continues after one update loses its answer');

    const secondRow = findAll(tree, (node) => node.props['data-kadaliao-updates-row'] === names[1])[0];
    const retry = findAll(secondRow, (node) => node.props['data-kadaliao-updates-action'] === 'primary')[0];
    retry.props.onClick();
    for (let i = 0; i < 6; i += 1) await flush();
    hooks.rewind();
    tree = slot.component({});
    const failed = findAll(tree, (node) => node.props['data-kadaliao-updates-status'] === 'failed')[0];
    assert.ok(failed.props.title.length > 160, 'the complete error stays available as a tooltip');
    assert.ok(collect(failed).join('').length < failed.props.title.length, 'the visible error headline is shortened');

    findAll(tree, (node) => node.props['data-kadaliao-updates-action'] === 'close')[0].props.onClick();
    hooks.rewind();
    tree = slot.component({});
    assert.equal(tree, null, 'closing an unfinished reminder defers it');
    now += 24 * 60 * 60 * 1000;
    remote.fire('plugin-manager/changed', { reason: 'recheck' });
    await flush();
    hooks.rewind();
    tree = slot.component({});
    assert.ok(tree, 'the offer appears again after Later expires');
    findAll(tree, (node) => node.props['data-kadaliao-updates-action'] === 'later')[0].props.onClick();
    hooks.rewind();
    tree = slot.component({});
    assert.equal(tree, null, 'Later hides the remaining failed offer');
    now += 24 * 60 * 60 * 1000;
    remote.fire('plugin-manager/changed', { reason: 'recheck' });
    await flush();
    hooks.rewind();
    tree = slot.component({});
    assert.ok(tree, 'the offer returns after the second snooze expires');
    findAll(tree, (node) => node.props['data-kadaliao-updates-action'] === 'skip')[0].props.onClick();
    hooks.rewind();
    tree = slot.component({});
    assert.equal(tree, null, 'Skip hides that version');
    stored.clear();
    remote.fire('plugin-manager/changed', { reason: 'newly offered version' });
    await flush();
    hooks.rewind();
    tree = slot.component({});
    const remainingRow = findAll(tree, (node) => node.props['data-kadaliao-updates-row'] === names[1])[0];
    findAll(remainingRow, (node) => node.props['data-kadaliao-updates-action'] === 'primary')[0].props.onClick();
    for (let i = 0; i < 6; i += 1) await flush();
    hooks.rewind();
    tree = slot.component({});
    assert.match(collect(tree).join(' '), /已更新到 2\.0\.1/);
    findAll(tree, (node) => node.props['data-kadaliao-updates-action'] === 'close')[0].props.onClick();
    hooks.rewind();
    tree = slot.component({});
    assert.equal(tree, null, 'closing a completed update removes the reminder');

    remote.pluginManager.listBundles = async () => { throw new Error('registry unavailable'); };
    const periodicCheck = [...timers.values()].find((timer) => timer.ms >= 30 * 60 * 1000);
    assert.ok(periodicCheck, 'the leader keeps a periodic registry check scheduled');
    now += periodicCheck.ms;
    periodicCheck.fn();
    for (let i = 0; i < 6; i += 1) await flush();
    assert.equal(JSON.parse(stored.get('kadaliao-dsh-updates')).failedAt, now, 'a failed registry listing records its retry time');
  } finally {
    for (const cleanup of seen?.injectCleanups ?? []) cleanup();
    hooks?.runCleanups();
    Date.now = oldNow;
    globalThis.setTimeout = oldSetTimeout;
    globalThis.clearTimeout = oldClearTimeout;
    timers.clear();
  }
});

test('update reminders still check installed bundles when browser storage is blocked', async () => {
  const oldNow = Date.now;
  const oldSetTimeout = globalThis.setTimeout;
  const oldClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const start = oldNow();
  let now = start;
  let listCalls = 0;
  let hooks;
  let seen;
  try {
    Date.now = () => now;
    globalThis.setTimeout = (fn, ms) => {
      if (ms < 1000) return oldSetTimeout(fn, ms);
      const timer = { fn, ms };
      timers.push(timer);
      return timer;
    };
    globalThis.clearTimeout = (timer) => {
      if (typeof timer === 'number') return oldClearTimeout(timer);
      const index = timers.indexOf(timer);
      if (index >= 0) timers.splice(index, 1);
    };
    const loaded = await loadClient();
    hooks = loaded.hooks;
    const beforeStorage = Object.getOwnPropertyDescriptor(globalThis.window, 'localStorage');
    Object.defineProperty(globalThis.window, 'localStorage', {
      configurable: true,
      get() { throw new Error('storage is blocked'); },
    });
    const remote = { pluginManager: { async listBundles() { listCalls += 1; return { ok: true, value: [] }; } } };
    const context = fakeContext({ services: { remote } });
    seen = context.seen;
    assert.doesNotThrow(() => loaded.exports.apply(context.ctx));
    await flush();
    assert.ok(seen.slots.some((item) => item.options.name === 'shell.overlay'));
    assert.equal(listCalls, 1, 'the initial installed-bundle check runs without persisted state');

    const firstCheck = timers.find((timer) => timer.ms === 20_000);
    assert.ok(firstCheck, 'a storage read failure does not prevent scheduling the next check');
    now += firstCheck.ms;
    firstCheck.fn();
    for (let i = 0; i < 4; i += 1) await flush();
    assert.equal(listCalls, 2, 'the scheduled check runs even when neither storage read nor write succeeds');
  } finally {
    for (const cleanup of seen?.injectCleanups ?? []) cleanup();
    hooks?.runCleanups();
    Date.now = oldNow;
    globalThis.setTimeout = oldSetTimeout;
    globalThis.clearTimeout = oldClearTimeout;
    if (globalThis.window) delete globalThis.window.localStorage;
    timers.length = 0;
  }
});

test('update reminders survive a stale peer, unavailable locale, and an update that could not be restored', async () => {
  const oldWindow = globalThis.window;
  const oldNow = Date.now;
  const oldSetTimeout = globalThis.setTimeout;
  const oldClearTimeout = globalThis.clearTimeout;
  const start = oldNow();
  let now = start;
  const timers = new Map();
  let timerId = 0;
  let hooks;
  let seen;
  const stored = new Map();
  const remote = {
    pluginManager: {
      async listBundles() {
        return { ok: true, value: [
          { name: '@kadaliao/dsh-qa-team', version: '1.0.0', enabled: true, update: 'registry', meta: { title: { en: 'DSH QA Team', zh: 'DSH QA 团队' } } },
          { name: '@kadaliao/dsh-helper', version: '2.0.0', enabled: true, update: 'registry' },
        ] };
      },
      async listVersions(name) {
        const installed = name.endsWith('helper') ? '2.0.0' : '1.0.0';
        const version = name.endsWith('helper') ? '2.0.1' : '1.0.1';
        return { ok: true, value: { status: 'listed', installed, registry: 'npm', versions: [{ version, bundle: true }] } };
      },
      async updateBundle(name) {
        if (name.endsWith('helper')) return { result: { application: 'failed', error: { code: 'E_KEEP' } } };
        return { ok: true, value: { result: { application: 'failed', error: { code: 'E_RESTORE' } }, restore: { application: 'failed' } } };
      },
    },
  };
  try {
    Date.now = () => now;
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (ms >= 1000) {
        const id = ++timerId;
        timers.set(id, { fn: () => fn(...args), ms });
        return id;
      }
      return oldSetTimeout(fn, ms, ...args);
    };
    globalThis.clearTimeout = (id) => {
      if (!timers.delete(id)) oldClearTimeout(id);
    };
    const loaded = await loadClient();
    hooks = loaded.hooks;
    globalThis.window.localStorage = {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => stored.set(key, String(value)),
    };
    globalThis.window.document = { documentElement: { lang: 'zh-CN' }, hidden: false };
    Object.defineProperty(globalThis.window, 'crypto', {
      configurable: true,
      get() {
        return {
          get randomUUID() { throw new Error('secure UUID API unavailable'); },
          getRandomValues() { throw new Error('secure random API unavailable'); },
        };
      },
    });
    globalThis.window.__kadaliaoDshUpdates = {
      members: [{ impl: 0, notify() { throw new Error('old reminder copy is stale'); } }],
      state: { impl: 0, phases: 'invalid legacy phases', offers: 'invalid legacy offers' },
    };
    const context = fakeContext({ services: { remote } });
    seen = context.seen;
    context.ctx.locale.resolveText = () => { throw new Error('Harness locale is unavailable'); };
    loaded.exports.apply(context.ctx);
    await flush();

    const firstCheck = [...timers.values()].find((timer) => timer.ms === 20_000);
    assert.ok(firstCheck, 'the initial registry check is scheduled');
    now += firstCheck.ms;
    firstCheck.fn();
    for (let i = 0; i < 6; i += 1) await flush();

    const slot = seen.slots.find((item) => item.options.name === 'shell.overlay');
    assert.ok(slot);
    hooks.reset();
    let tree = slot.component({});
    assert.ok(collect(tree).join(' ').includes('DSH QA 团队'), 'the card uses the document language when Harness locale resolution throws');
    const update = findAll(tree, (node) => node.props['data-kadaliao-updates-action'] === 'primary')[0];
    update.props.onClick();
    for (let i = 0; i < 5; i += 1) await flush();
    hooks.rewind();
    tree = slot.component({});
    assert.ok(collect(tree).join(' ').includes('也没能装回'), 'a failed restore is clearly reported');
    const keptRow = findAll(tree, (node) => node.props['data-kadaliao-updates-row'] === '@kadaliao/dsh-helper')[0];
    findAll(keptRow, (node) => node.props['data-kadaliao-updates-action'] === 'primary')[0].props.onClick();
    for (let i = 0; i < 5; i += 1) await flush();
    hooks.rewind();
    tree = slot.component({});
    assert.ok(collect(tree).join(' ').includes('没有更新：E_KEEP'), 'a failed update that kept the installed version has its own retryable status');
  } finally {
    for (const cleanup of seen?.injectCleanups ?? []) cleanup();
    hooks?.runCleanups();
    Date.now = oldNow;
    globalThis.setTimeout = oldSetTimeout;
    globalThis.clearTimeout = oldClearTimeout;
    timers.clear();
    if (oldWindow === undefined) delete globalThis.window;
    else globalThis.window = oldWindow;
  }
});

test('update reminders survive missing and broken Remote event subscriptions', async () => {
  const oldWindow = globalThis.window;
  let hooks;
  let seen;
  const remote = {
    pluginManager: { async listBundles() { return { ok: true, value: [] }; } },
    $on(event) {
      if (event === 'plugin-manager/changed') throw new Error('event bus unavailable');
      return () => { throw new Error('event listener already removed'); };
    },
  };
  try {
    const loaded = await loadClient();
    hooks = loaded.hooks;
    const context = fakeContext({ services: { remote } });
    seen = context.seen;
    assert.doesNotThrow(() => loaded.exports.apply(context.ctx));
    assert.ok(seen.slots.some((item) => item.options.name === 'shell.overlay'));
    for (const cleanup of seen.injectCleanups) assert.doesNotThrow(cleanup, 'failed event unsubscription cannot prevent cleanup');
  } finally {
    for (const cleanup of seen?.injectCleanups ?? []) {
      try { cleanup(); } catch { /* already cleaned */ }
    }
    hooks?.runCleanups();
    if (oldWindow === undefined) delete globalThis.window;
    else globalThis.window = oldWindow;
  }
});

test('the update reminder stays local when another plugin froze the shared hub key', async () => {
  const oldWindow = globalThis.window;
  let hooks;
  let seen;
  try {
    const loaded = await loadClient();
    hooks = loaded.hooks;
    const hostWindow = globalThis.window;
    globalThis.window = new Proxy(hostWindow, {
      set(target, key, value) {
        if (key === '__kadaliaoDshUpdates') throw new Error('shared update registry is locked');
        return Reflect.set(target, key, value);
      },
    });
    const remote = { pluginManager: { async listBundles() { return { ok: true, value: [] }; } } };
    const context = fakeContext({ services: { remote } });
    seen = context.seen;
    assert.doesNotThrow(() => loaded.exports.apply(context.ctx));
    await flush();
    assert.ok(seen.slots.some((item) => item.options.name === 'shell.overlay'), 'the local reminder still registers');
  } finally {
    for (const cleanup of seen?.injectCleanups ?? []) cleanup();
    hooks?.runCleanups();
    if (oldWindow === undefined) delete globalThis.window;
    else globalThis.window = oldWindow;
  }
});

test('client text uses Harness translations and falls back when binding returns empty text or throws', async () => {
  let namespace;
  const translated = await openTab('chat', 'bot-b', {}, undefined, {
    bind(value) {
      namespace = value;
      return () => 'Harness translated label';
    },
  });
  assert.equal(namespace, 'bots');
  assert.ok(collect(translated.tree).join(' ').includes('Harness translated label'));
  translated.hooks.runCleanups();

  const empty = await openTab('chat', 'bot-b', {}, undefined, { bind: () => () => '' });
  assert.ok(collect(empty.tree).join(' ').trim().length > 0, 'empty translated text falls back to the plugin dictionary');
  empty.hooks.runCleanups();

  const unavailable = await openTab('chat', 'bot-b', {}, undefined, { bind() { throw new Error('locale bundle unavailable'); } });
  assert.ok(collect(unavailable.tree).join(' ').trim().length > 0, 'a failed locale bind leaves the panel usable');
  unavailable.hooks.runCleanups();
});

test('a peer without plugin update permission does not receive the update reminder', async () => {
  const permissions = [];
  const remote = { pluginManager: { async listBundles() { return { ok: true, value: [] }; } } };
  const remoteAccess = {
    whenAccess(capability, allowed) {
      permissions.push(capability);
      return undefined;
    },
  };
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext({ services: { remote, remoteAccess } });
  exports.apply(ctx);
  assert.deepEqual(permissions, ['pluginManager/updateBundle']);
  assert.ok(seen.slots.some((item) => item.options.name === 'main'), 'the QA Bots panel remains installed');
  assert.ok(!seen.slots.some((item) => item.options.name === 'shell.overlay'), 'the update reminder is not joined without permission');
});

test('menus close on outside clicks and Escape, and the new-bot dialog closes on Escape or an outside click', async () => {
  const oldDocument = globalThis.document;
  const listeners = new Map();
  globalThis.document = {
    visibilityState: 'visible',
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
    },
    removeEventListener(name, fn) {
      listeners.get(name)?.delete(fn);
    },
  };
  async function openNewBotDialog() {
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    mockFetch();
    const panel = seen.slots.find((slot) => slot.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    findAll(tree, (node) => node.props['data-dsh-bots-new'])[0].props.onClick();
    hooks.rewind();
    tree = panel({});
    findAll(tree, (node) => node.props.role === 'menuitem' && collect(node).join(' ') === 'Blank bot')[0].props.onClick();
    hooks.rewind();
    tree = panel({});
    return { hooks, panel, tree };
  }
  try {
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    mockFetch();
    const panel = seen.slots.find((slot) => slot.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    findAll(tree, (node) => node.props['data-dsh-bots-new'])[0].props.onClick();
    hooks.rewind();
    tree = panel({});
    let menu = findAll(tree, (node) => node.props.role === 'menu')[0];
    menu.props.ref.current = { contains: (target) => target === 'inside' };
    for (const fn of listeners.get('mousedown') ?? []) fn({ target: 'inside' });
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (node) => node.props.role === 'menu').length, 1);
    for (const fn of listeners.get('mousedown') ?? []) fn({ target: 'outside' });
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (node) => node.props.role === 'menu').length, 0);

    findAll(tree, (node) => node.props['data-dsh-bots-new'])[0].props.onClick();
    hooks.rewind();
    tree = panel({});
    for (const fn of listeners.get('keydown') ?? []) fn({ key: 'Escape' });
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (node) => node.props.role === 'menu').length, 0);
    hooks.runCleanups();

    let modal = await openNewBotDialog();
    let dialog = findAll(modal.tree, (node) => node.props.role === 'dialog')[0];
    assert.ok(dialog);
    dialog.props.onMouseDown({ target: 'child', currentTarget: 'overlay' });
    modal.hooks.rewind();
    modal.tree = modal.panel({});
    assert.equal(findAll(modal.tree, (node) => node.props.role === 'dialog').length, 1, 'clicks inside the dialog do not close it');
    for (const fn of listeners.get('keydown') ?? []) fn({ key: 'Escape' });
    modal.hooks.rewind();
    modal.tree = modal.panel({});
    assert.equal(findAll(modal.tree, (node) => node.props.role === 'dialog').length, 0);
    modal.hooks.runCleanups();

    modal = await openNewBotDialog();
    dialog = findAll(modal.tree, (node) => node.props.role === 'dialog')[0];
    const outside = {};
    dialog.props.onMouseDown({ target: outside, currentTarget: outside });
    modal.hooks.rewind();
    modal.tree = modal.panel({});
    assert.equal(findAll(modal.tree, (node) => node.props.role === 'dialog').length, 0, 'clicking the overlay closes the dialog');
    modal.hooks.runCleanups();
  } finally {
    if (oldDocument === undefined) delete globalThis.document;
    else globalThis.document = oldDocument;
  }
});

test('new bot handles derive from names, reject duplicates, and fall back when pinyin is unavailable', async () => {
  const v = await openTab('chat', 'bot-b');
  findAll(v.tree, (n) => n.props['data-dsh-bots-new'])[0].props.onClick();
  await v.rerender(1);
  findAll(v.tree, (n) => n.props.role === 'menuitem' && collect(n).join(' ') === 'Blank bot')[0].props.onClick();
  await v.rerender(1);
  const dialog = () => findAll(v.tree, (n) => n.props.role === 'dialog')[0];
  click(dialog(), 'data-dsh-bots-persona', 'custom');
  await v.rerender(1);
  const avatar = () => findAll(dialog(), (n) => n.props['data-dsh-bots-avatar-editor'])[0];
  findAll(avatar(), (n) => n.type === 'button' && n.props.title === '#ef4444')[0].props.onClick();
  await v.rerender(1);
  findAll(dialog(), (n) => n.props['data-dsh-bots-field'] === 'new-name')[0].props.onChange({ target: { value: 'Ada' } });
  await v.rerender(1);
  let handle = findAll(dialog(), (n) => n.type === 'input' && n.props['data-invalid'] !== undefined)[0];
  assert.equal(handle.props.value, 'ada-2', 'a duplicate generated handle gets a suffix');
  handle.props.onChange({ target: { value: 'bob' } });
  await v.rerender(1);
  handle = findAll(dialog(), (n) => n.type === 'input' && n.props['data-invalid'] !== undefined)[0];
  assert.equal(handle.props['data-invalid'], true);
  assert.equal(findAll(dialog(), (n) => n.props['data-dsh-bots-create'])[0].props.disabled, true);
  handle.props.onChange({ target: { value: 'ada-new' } });
  await v.rerender(1);
  findAll(dialog(), (n) => n.type === 'input' && n.props.placeholder === 'What this bot is good at')[0].props.onChange({ target: { value: 'QA lead' } });
  await v.rerender(1);
  findAll(dialog(), (n) => n.type === 'textarea')[0].props.onChange({ target: { value: 'Review requirements and test cases.' } });
  await v.rerender(1);
  findAll(dialog(), (n) => n.props['data-dsh-bots-create'])[0].props.onClick();
  await flush();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/save')).body.bot, {
    name: 'Ada', handle: 'ada-new', bio: 'QA lead', persona: 'Review requirements and test cases.', avatar: { kind: 'initials', color: '#ef4444' },
  });
  v.hooks.runCleanups();

  const originalCollator = Intl.Collator;
  try {
    Intl.Collator = class { constructor() { throw new Error('pinyin unavailable'); } };
    const fallback = await openTab('chat', 'bot-b');
    findAll(fallback.tree, (n) => n.props['data-dsh-bots-new'])[0].props.onClick();
    await fallback.rerender(1);
    findAll(fallback.tree, (n) => n.props.role === 'menuitem' && collect(n).join(' ') === 'Blank bot')[0].props.onClick();
    await fallback.rerender(1);
    const fallbackDialog = findAll(fallback.tree, (n) => n.props.role === 'dialog')[0];
    findAll(fallbackDialog, (n) => n.props['data-dsh-bots-field'] === 'new-name')[0].props.onChange({ target: { value: '研究员' } });
    await fallback.rerender(1);
    const fallbackHandle = findAll(fallback.tree, (n) => n.type === 'input' && n.props['data-invalid'] !== undefined)[0];
    assert.equal(fallbackHandle.props.value, 'bot');
    fallback.hooks.runCleanups();
  } finally {
    Intl.Collator = originalCollator;
  }
});

test('copying a bot handle uses the clipboard when available', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let copied;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: async (value) => { copied = value; } } },
  });
  try {
    const v = await openTab('chat', 'bot-b');
    findAll(v.tree, (n) => n.type === 'button' && n.props.title === 'More')[0].props.onClick();
    await v.rerender(1);
    findAll(v.tree, (n) => n.props.role === 'menuitem' && collect(n).join('') === 'Copy @handle')[0].props.onClick();
    await flush();
    assert.equal(copied, '@bob');
    findAll(v.tree, (n) => n.type === 'button' && n.props.title === 'More')[0].props.onClick();
    await v.rerender(1);
    findAll(v.tree, (n) => n.props.role === 'menuitem' && collect(n).join('') === 'Refresh')[0].props.onClick();
    await v.rerender(1);
    v.hooks.runCleanups();
  } finally {
    if (previous) Object.defineProperty(globalThis, 'navigator', previous);
    else delete globalThis.navigator;
  }
});

test('copying a bot handle tolerates a denied or unavailable clipboard', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const openCopyMenu = async () => {
    const v = await openTab('chat', 'bot-b');
    findAll(v.tree, (n) => n.type === 'button' && n.props.title === 'More')[0].props.onClick();
    await v.rerender(1);
    findAll(v.tree, (n) => n.props.role === 'menuitem' && collect(n).join('') === 'Copy @handle')[0].props.onClick();
    return v;
  };
  try {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async () => { throw new Error('permission denied'); } } } });
    const denied = await openCopyMenu();
    await flush();
    denied.hooks.runCleanups();

    Object.defineProperty(globalThis, 'navigator', { configurable: true, get() { throw new Error('clipboard API unavailable'); } });
    const unavailable = await openCopyMenu();
    assert.doesNotThrow(() => findAll(unavailable.tree, (n) => n.props.role === 'menuitem' && collect(n).join('') === 'Copy @handle')[0].props.onClick());
    unavailable.hooks.runCleanups();
  } finally {
    if (previous) Object.defineProperty(globalThis, 'navigator', previous);
    else delete globalThis.navigator;
  }
});

test('schedule form falls back to UTC when the runtime cannot resolve its local time zone', async () => {
  const originalZone = CATALOG.zone;
  const originalFormatter = Intl.DateTimeFormat;
  try {
    CATALOG.zone = '';
    Intl.DateTimeFormat = class { constructor() { throw new Error('timezone database unavailable'); } };
    const v = await openTab('schedules', 'bot-a');
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-schedule'])[0].props.onClick();
    await v.rerender(1);
    assert.ok(findAll(v.tree, (n) => n.type === 'input' && n.props.value === 'UTC').length > 0);
    v.hooks.runCleanups();
  } finally {
    CATALOG.zone = originalZone;
    Intl.DateTimeFormat = originalFormatter;
  }
});

test('the full transcript action opens the bot conversation through the host workspace', async () => {
  const v = await openTab('chat', 'bot-b');
  const link = findAll(v.tree, (node) => node.type === 'button' && collect(node).join('') === 'Full transcript in its conversation')[0];
  assert.ok(link);
  link.props.onClick();
  await flush();
  assert.deepEqual(v.posts.find((post) => post.path.endsWith('/open')).body, { id: 'bot-b' });
  assert.deepEqual(v.seen.opened, ['sess-a']);
  v.hooks.runCleanups();
});

test('the bot rail filters by the search field and derives initials from a multiword name', async () => {
  const saved = BOTS.slice(1).map((bot) => ({ name: bot.name, avatar: bot.avatar }));
  BOTS[1].name = 'QA Lead';
  BOTS[1].avatar = { kind: 'initials', color: '#3b82f6' };
  BOTS[2].name = 'かな';
  BOTS[2].avatar = { kind: 'initials', color: '#10b981' };
  try {
    const v = await openTab('chat', 'bot-b');
    const row = findAll(v.tree, (n) => n.props['data-dsh-bots-row'] === 'bot-b')[0];
    assert.ok(findAll(row, (n) => n.props['data-dsh-bots-initials'] === 'QL').length > 0);
    const nonLatinRow = findAll(v.tree, (n) => n.props['data-dsh-bots-row'] === 'bot-c')[0];
    assert.ok(findAll(nonLatinRow, (n) => n.props['data-dsh-bots-initials'] === 'か').length > 0);
    const [search] = findAll(v.tree, (n) => n.type === 'input' && typeof n.props.onChange === 'function');
    assert.ok(search, 'the rail search input is available');
    search.props.onChange({ target: { value: 'no-such-bot' } });
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-row']).length, 0);
    assert.match(collect(v.tree).join(' '), /No bot matches/);
    v.hooks.runCleanups();
  } finally {
    BOTS.slice(1).forEach((bot, i) => {
      bot.name = saved[i].name;
      bot.avatar = saved[i].avatar;
    });
  }
});

test('chat scrolling lets readers pause bottom-following and sending returns to the latest message', async () => {
  const previous = globalThis.ResizeObserver;
  const observers = [];
  globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe(target) { this.target = target; }
    disconnect() { this.disconnected = true; }
  };
  try {
    const { tree: initialTree, panel, hooks } = await chatWith('Existing message');
    const scrollNode = (tree) => findAll(tree, (n) => n.props['data-dsh-bots-thread'] === 'bot-a')[0];
    const firstScroll = scrollNode(initialTree);
    const box = { scrollTop: 400, scrollHeight: 1000, clientHeight: 400 };
    firstScroll.props.ref.current = box;
    const content = findAll(initialTree, (n) => n.props.ref && n.props.ref !== firstScroll.props.ref)[0];
    assert.ok(content?.props.ref, 'the chat content exposes the resize observer target');
    content.props.ref.current = {};
    hooks.rewind();
    let tree = panel({});
    assert.equal(observers.length, 1);
    assert.equal(observers[0].target, content.props.ref.current);
    observers[0].callback();
    assert.equal(box.scrollTop, 1000, 'new content keeps the reader at the bottom initially');

    const scroll = scrollNode(tree);
    box.scrollTop = 400;
    scroll.props.onScroll({ currentTarget: box });
    box.scrollTop = 300;
    scroll.props.onScroll({ currentTarget: box });
    observers[0].callback();
    assert.equal(box.scrollTop, 300, 'content growth does not pull a reader back down');

    const composer = findAll(tree, (n) => n.props['data-dsh-bots-composer'])[0];
    composer.props.onChange({ target: { value: 'Please continue' } });
    hooks.rewind();
    tree = panel({});
    findAll(tree, (n) => n.props['data-dsh-bots-send'])[0].props.onClick();
    assert.equal(box.scrollTop, 1000, 'sending explicitly sticks the chat to the latest message');
  } finally {
    if (previous === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = previous;
  }
});

test('every literal t() key exists in both dictionaries', async () => {
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const en = seen.locale.dict.en;
  const used = new Set([...source.matchAll(/\bt\('([A-Za-z_0-9]+)'/g)].map((m) => m[1]));
  for (const key of used) assert.ok(key in en, `missing ${key}`);
  for (const prefix of ['status_running', 'status_idle', 'status_offline', 'tab_chat', 'tab_apps', 'wd1', 'wd7', 'mode_cron', 'kind_reply', 'taskStatus_ended', 'personaText_coder']) assert.ok(prefix in en, prefix);
});

test('the panel lists bots, shows the dispatcher and the chat thread, and sends a message', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const posts = mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const tree = await renderSettled(panel, {}, hooks);
  const text = collect(tree).join(' ');
  assert.match(text, /Ada/);
  assert.match(text, /@bob/);
  assert.match(text, /Dispatcher/);
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-row']).length, 3);
  // The rail's head clears the window chrome Harness puts over the top-left corner when its sidebar is collapsed (#4).
  const [railHead] = findAll(tree, (n) => n.props['data-dsh-bots-rail-head']);
  assert.match(railHead.props.style.paddingTop, /var\(--dsh-frame-leading-clearance, 0px\)/);
  // Initials avatars: derived from the name, pinyin for a Chinese name; no emoji anywhere.
  const letters = findAll(tree, (n) => n.props['data-dsh-bots-initials']).map((n) => n.props['data-dsh-bots-initials']);
  assert.ok(letters.includes('AD'));
  assert.ok(letters.includes('YJ'));
  assert.doesNotMatch(collect(tree).join(' '), /\p{Extended_Pictographic}/u);
  // The primary bot is selected by default, on the Chat tab.
  assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-detail'] === 'bot-a').length === 1);
  assert.match(text, /Plan the launch/);
  assert.match(text, /Please write the code/);
  assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-msg'] === 'dm').length >= 1);
  // Running status dot.
  assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-status'] === 'running').length >= 1);
  // Uploaded image avatar.
  assert.ok(findAll(tree, (n) => n.type === 'img' && n.props.src === '/__dsh_bots/avatar/bot-b?v=1').length >= 1);

  // Type and press Enter.
  const [composer] = findAll(tree, (n) => n.props['data-dsh-bots-composer']);
  composer.props.onChange({ target: { value: 'hello ada' } });
  hooks.rewind();
  const typed = panel({});
  const [box] = findAll(typed, (n) => n.props['data-dsh-bots-composer']);
  let prevented = false;
  box.props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault: () => (prevented = true) });
  assert.equal(prevented, true);
  await flush();
  assert.deepEqual(posts.find((p) => p.path.endsWith('/send'))?.body, { to: 'bot-a', text: 'hello ada' });

  // Open conversation → POST open → uiWorkspace.openSession.
  hooks.rewind();
  const again = panel({});
  const [openBtn] = findAll(again, (n) => n.props['data-dsh-bots-open'] === 'bot-a');
  openBtn.props.onClick();
  await flush();
  await flush();
  assert.ok(posts.some((p) => p.path.endsWith('/open') && p.body.id === 'bot-a'));
  assert.deepEqual(seen.opened, ['sess-a']);
  hooks.runCleanups();
});

test('chat distinguishes message delivery, task, thread, image and routing states', async () => {
  const original = MESSAGES.splice(0, MESSAGES.length);
  MESSAGES.push(
    { id: 'topic-no-date', from: 'system', to: 'user', text: 'manual', at: 'invalid', kind: 'topic' },
    { id: 'image-pending', from: 'user', to: 'bot-a', text: '', at: Date.now() - 1000, kind: 'user', pending: true, local: true, via: 'telegram', images: [{ url: '/__dsh_bots/image/image-pending/0', width: 16, height: 16 }] },
    { id: 'message-failed', from: 'user', to: 'bot-a', text: 'Try again later', at: Date.now(), kind: 'user', failed: true, local: true, card: { id: 'tworking1', title: 'Fix the login bug', ref: 'OPC-3' } },
    { id: 'worker-error', from: 'bot-b', to: 'user', text: 'The worker stopped.', at: Date.now(), kind: 'reply', ticket: 'tfailed01', via: 'telegram', error: true },
    { id: 'routed-reply', from: 'bot-a', to: 'bot-b', text: 'Handing off the task.', at: Date.now(), kind: 'reply', ticket: 'tworking1', via: 'slack', report: 'progress' },
    { id: 'stalled-notice', from: 'bot-a', to: 'user', text: 'Needs a decision.', at: Date.now(), kind: 'dm', ticket: 'tfailed01', status: 'stalled' },
    { id: 'unsent-choices', from: 'bot-a', to: 'user', text: 'Could not send to both chats.', at: Date.now(), kind: 'reply', notSent: true, choices: ['telegram:bot:chat-1', 'slack:bot:chat-2'] },
    { id: 'thread-root', from: 'bot-a', to: 'user', text: 'Open a thread here.', at: Date.now(), kind: 'reply' },
    { id: 'thread-intervening', from: 'bot-a', to: 'user', text: 'A later chat message.', at: 'invalid', kind: 'reply' },
    { id: 'moved-reply', from: 'bot-b', to: 'user', text: 'Moved into the thread.', at: Date.now(), kind: 'reply', movedTo: 'thread-root' },
    { id: 'system-message', from: 'system', to: 'user', text: 'System event', at: Date.now(), kind: 'system' },
  );
  try {
    const v = await openTab('chat', 'bot-a');
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-msg'] === 'topic').length, 1);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-pending'] === 'image-pending').length, 1);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-resend'] === 'message-failed').length, 1);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-msg-card'] === 'tworking1').length, 1);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-turn-failed'] === 'worker-error').length, 1);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-worker-task'] === 'tfailed01').length, 1);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-report'] === 'progress').length, 1);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-stage'] === 'stalled').length, 1);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-not-sent'] === 2).length, 1);
    assert.ok(collect(v.tree).join(' ').includes('Telegram'));
    assert.ok(collect(v.tree).join(' ').includes('System event'));
    click(v.tree, 'data-dsh-bots-thread-bar', 'thread-root');
    await v.rerender(4);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-moved-in'] === 'moved-reply').length, 1);
    v.hooks.runCleanups();
  } finally {
    MESSAGES.splice(0, MESSAGES.length, ...original);
  }
});

test('images (0.17): one attached is stored at once and the message names it; a message shows its images, which open large', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const posts = mockFetch();
  const base = globalThis.fetch;
  // The Host stores the image and answers with its id; the page reads the file and previews it.
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/images') && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      posts.push({ path: String(url), body });
      return { ok: true, json: async () => ({ ok: true, image: { id: 'att000000001', url: '/__dsh_bots/image/att000000001', width: 800, height: 600, name: body.name } }) };
    }
    return base(url, init);
  };
  const saved = { FileReader: globalThis.FileReader, createObjectURL: URL.createObjectURL };
  globalThis.FileReader = class {
    readAsDataURL(file) {
      if (file.name === 'broken.png') {
        this.error = new Error('read failed');
        setTimeout(() => this.onerror?.(), 0);
        return;
      }
      this.result = `data:${file.type};base64,iVBORw0KGgo=`;
      setTimeout(() => this.onload?.(), 0);
    }
  };
  URL.createObjectURL = (file) => {
    if (file.name === 'broken.png') throw new Error('preview unavailable');
    return 'blob:preview';
  };
  const win = globalThis.window;
  const savedWindow = { addEventListener: win.addEventListener, removeEventListener: win.removeEventListener };
  const keyListeners = [];
  const removedKeyListeners = [];
  win.addEventListener = (name, listener) => { if (name === 'keydown') keyListeners.push(listener); };
  win.removeEventListener = (name, listener) => { if (name === 'keydown') removedKeyListeners.push(listener); };
  try {
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);

    // Attach one: it is stored at once; the send button takes it without words.
    const file = { name: 'shot.png', type: 'image/png' };
    const [input] = findAll(tree, (n) => n.props['data-dsh-bots-attach-input'] === 'chat');
    let pickerOpens = 0;
    input.props.ref.current = { click: () => { pickerOpens += 1; } };
    findAll(tree, (n) => n.props['data-dsh-bots-attach'] === 'chat')[0].props.onClick();
    assert.equal(pickerOpens, 1, 'the attachment button opens its hidden file input');
    const selection = { files: [file, { name: 'notes.txt', type: 'text/plain' }] };
    Object.defineProperty(selection, 'value', { set() { throw new Error('file picker value is read-only'); } });
    input.props.onChange({ target: selection });
    for (let i = 0; i < 3; i += 1) await flush();
    await new Promise((r) => setTimeout(r, 5));
    await flush();
    hooks.rewind();
    tree = panel({});
    const upload = posts.find((p) => p.path.endsWith('/images'));
    assert.deepEqual(upload.body, { mediaType: 'image/png', data: 'data:image/png;base64,iVBORw0KGgo=', name: 'shot.png' });
    assert.equal(posts.filter((p) => p.path.endsWith('/images')).length, 1, 'only the image');
    assert.deepEqual(findAll(tree, (n) => n.props['data-dsh-bots-attached-item']).map((n) => n.props['data-dsh-bots-attached-item']), ['ready']);
    const [sendBtn] = findAll(tree, (n) => n.props['data-dsh-bots-send']);
    assert.equal(sendBtn.props.disabled, false);
    sendBtn.props.onClick();
    await flush();
    assert.deepEqual(posts.find((p) => p.path.endsWith('/send'))?.body, { to: 'bot-a', text: '', images: ['att000000001'] });
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-attached']).length, 0, 'the composer is clear again');

    // A pasted screenshot is attached too.
    const [box] = findAll(tree, (n) => n.props['data-dsh-bots-composer']);
    let prevented = false;
    box.props.onPaste({ clipboardData: { files: [] }, preventDefault: () => (prevented = true) });
    assert.equal(prevented, false, 'plain clipboard contents remain available to the browser');
    const [composer] = findAll(tree, (n) => n.props['data-dsh-bots-composer-box']);
    composer.props.onDragOver({ dataTransfer: { types: ['text/plain'] }, preventDefault: () => (prevented = true) });
    assert.equal(prevented, false, 'non-file drags are ignored');
    composer.props.onDragOver({ dataTransfer: { types: ['Files'] }, preventDefault: () => (prevented = true) });
    assert.equal(prevented, true);
    hooks.rewind();
    tree = panel({});
    let [dragBox] = findAll(tree, (n) => n.props['data-dsh-bots-composer-box']);
    assert.equal(dragBox.props['data-drop'], true);
    dragBox.props.onDragLeave({ currentTarget: { contains: () => true }, relatedTarget: {} });
    hooks.rewind();
    tree = panel({});
    [dragBox] = findAll(tree, (n) => n.props['data-dsh-bots-composer-box']);
    assert.equal(dragBox.props['data-drop'], true, 'moving within the composer keeps the drop target active');
    dragBox.props.onDragLeave({ currentTarget: { contains: () => false }, relatedTarget: null });
    prevented = false;
    dragBox.props.onDrop({ dataTransfer: { types: ['text/plain'], files: [] }, preventDefault: () => (prevented = true) });
    assert.equal(prevented, false, 'a text-only drop does not cancel browser behavior');
    hooks.rewind();
    tree = panel({});
    [dragBox] = findAll(tree, (n) => n.props['data-dsh-bots-composer-box']);
    dragBox.props.onDrop({ dataTransfer: { types: ['Files'], files: [{ name: 'drop.png', type: 'image/png' }, { name: 'note.txt', type: 'text/plain' }] }, preventDefault: () => (prevented = true) });
    assert.equal(prevented, true);
    await new Promise((r) => setTimeout(r, 5));
    hooks.rewind();
    tree = panel({});
    assert.deepEqual(findAll(tree, (n) => n.props['data-dsh-bots-attached-item']).map((n) => n.props['data-dsh-bots-attached-item']), ['ready'], 'a dropped image is attached while other files are ignored');
    findAll(tree, (n) => n.props['data-dsh-bots-attached-remove'])[0].props.onClick();
    hooks.rewind();
    tree = panel({});
    box.props.onPaste({ clipboardData: { files: [{ name: 'image.png', type: 'image/png' }] }, preventDefault: () => (prevented = true) });
    assert.equal(prevented, true);
    await new Promise((r) => setTimeout(r, 5));
    await flush();
    hooks.rewind();
    tree = panel({});
    assert.deepEqual(findAll(tree, (n) => n.props['data-dsh-bots-attached-item']).map((n) => n.props['data-dsh-bots-attached-item']), ['ready']);
    assert.equal(posts.filter((p) => p.path.endsWith('/images')).at(-1).body.name, 'image.png');

    const [failedInput] = findAll(tree, (n) => n.props['data-dsh-bots-attach-input'] === 'chat');
    failedInput.props.onChange({ target: { files: [{ name: 'broken.png', type: 'image/png' }], value: 'selected' } });
    for (let i = 0; i < 3; i += 1) await flush();
    hooks.rewind();
    tree = panel({});
    const [failed] = findAll(tree, (n) => n.props['data-dsh-bots-attached-item'] === 'error');
    assert.equal(failed.props.title, 'read failed');

    // A message of images alone shows them, without an empty bubble.
    MESSAGES.push({ id: 'm9', from: 'user', to: 'bot-a', text: '', at: Date.now() - 5_000, kind: 'user', images: [
      { id: 'att000000009', url: '/__dsh_bots/image/att000000009', width: 1200, height: 900, name: 'error.png' },
      { id: 'att000000010', url: '/__dsh_bots/image/att000000010', width: 800, height: 600, name: 'second.png' },
      { id: 'remote', url: 'https://example.invalid/remote.png', name: 'remote.png' },
    ] });
    hooks.rewind();
    tree = panel({});
    const [thumb] = findAll(tree, (n) => n.props['data-dsh-bots-msg-image'] === 'att000000009');
    assert.ok(thumb, 'the image of the message');
    assert.equal(findAll(thumb, (n) => n.type === 'img')[0].props.src, '/__dsh_bots/image/att000000009');
    thumb.props.onClick({ stopPropagation() {} });
    hooks.rewind();
    tree = panel({});
    const [lightbox] = findAll(tree, (n) => n.props['data-dsh-bots-lightbox'] === 'att000000009');
    assert.ok(lightbox, 'opened large');
    const nav = findAll(lightbox, (n) => n.type === 'button' && n.props.className === 'dshb-lightbox-btn');
    assert.equal(nav.length, 3, 'previous, next and close controls are shown for several images');
    let stopped = 0;
    findAll(lightbox, (n) => n.type === 'img')[0].props.onClick({ stopPropagation: () => (stopped += 1) });
    findAll(lightbox, (n) => n.props.className === 'dshb-lightbox-bar')[0].props.onClick({ stopPropagation: () => (stopped += 1) });
    assert.equal(stopped, 2, 'clicks inside the image and control bar do not close the overlay');
    nav[0].props.onClick();
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-lightbox'] === 'att000000010').length, 1, 'previous wraps from the first image to the last');
    const currentLightbox = findAll(tree, (n) => n.props['data-dsh-bots-lightbox'] === 'att000000010')[0];
    findAll(currentLightbox, (n) => n.type === 'button' && n.props.title === 'Next image')[0].props.onClick();
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-lightbox'] === 'att000000009').length, 1, 'next wraps back to the first image');
    nav[1].props.onClick();
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-lightbox'] === 'att000000010').length, 1, 'next opens the second image');
    keyListeners.at(-1)({ key: 'ArrowLeft' });
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-lightbox'] === 'att000000009').length, 1, 'left arrow returns to the first image');
    keyListeners.at(-1)({ key: 'ArrowRight' });
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-lightbox'] === 'att000000010').length, 1, 'right arrow advances');
    const open = findAll(tree, (n) => n.props['data-dsh-bots-lightbox'] === 'att000000010')[0];
    findAll(open, (n) => n.type === 'button' && n.props.title === 'Close')[0].props.onClick();
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-lightbox']).length, 0, 'the close button closes the lightbox');
    findAll(tree, (n) => n.props['data-dsh-bots-msg-image'] === 'att000000009')[0].props.onClick({ stopPropagation() {} });
    hooks.rewind();
    tree = panel({});
    keyListeners.at(-1)({ key: 'Escape', stopPropagation() {} });
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-lightbox']).length, 0, 'Escape also closes the image overlay');
    win.addEventListener = (name, listener, ...args) => {
      if (name === 'keydown') throw new Error('keyboard events are unavailable');
      return savedWindow.addEventListener(name, listener, ...args);
    };
    findAll(tree, (n) => n.props['data-dsh-bots-msg-image'] === 'att000000009')[0].props.onClick({ stopPropagation() {} });
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-lightbox'] === 'att000000009').length, 1, 'the image remains usable when keyboard events cannot be registered');
    win.addEventListener = savedWindow.addEventListener;
    hooks.runCleanups();
    assert.ok(removedKeyListeners.length > 0, 'the window keyboard handlers are removed on cleanup');
  } finally {
    hooks.runCleanups();
    MESSAGES.pop();
    globalThis.FileReader = saved.FileReader;
    URL.createObjectURL = saved.createObjectURL;
    globalThis.fetch = base;
    win.addEventListener = savedWindow.addEventListener;
    win.removeEventListener = savedWindow.removeEventListener;
  }
});

test('a chat image attachment can be removed before sending', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const posts = mockFetch();
  const base = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/images') && init?.method === 'POST') {
      posts.push({ path: String(url), body: JSON.parse(init.body) });
      return { ok: true, json: async () => ({ ok: true, image: { id: 'att000000002', url: '/__dsh_bots/image/att000000002', width: 800, height: 600 } }) };
    }
    return base(url, init);
  };
  const saved = { FileReader: globalThis.FileReader, createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };
  globalThis.FileReader = class {
    readAsDataURL(file) {
      this.result = `data:${file.type};base64,iVBORw0KGgo=`;
      setTimeout(() => this.onload?.(), 0);
    }
  };
  URL.createObjectURL = () => 'blob:preview';
  URL.revokeObjectURL = () => { throw new Error('preview already revoked'); };
  try {
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const [input] = findAll(tree, (n) => n.props['data-dsh-bots-attach-input'] === 'chat');
    input.props.onChange({ target: { files: [{ name: 'remove-me.png', type: 'image/png' }], value: 'selected' } });
    await new Promise((r) => setTimeout(r, 5));
    hooks.rewind();
    tree = panel({});
    const [item] = findAll(tree, (n) => n.props['data-dsh-bots-attached-item'] === 'ready');
    assert.ok(item);
    const [remove] = findAll(tree, (n) => n.props['data-dsh-bots-attached-remove']);
    assert.doesNotThrow(() => remove.props.onClick());
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-attached-item']).length, 0);
  } finally {
    hooks.runCleanups();
    globalThis.FileReader = saved.FileReader;
    URL.createObjectURL = saved.createObjectURL;
    URL.revokeObjectURL = saved.revokeObjectURL;
    globalThis.fetch = base;
  }
});

test('each tab renders: profile, skills, schedules, apps, and the activity view', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const posts = mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const tabTo = async (id) => {
    const [tab] = findAll(tree, (n) => n.props['data-dsh-bots-tab'] === id);
    tab.props.onClick();
    for (let i = 0; i < 3; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    return collect(tree).join(' ');
  };

  let text = await tabTo('profile');
  assert.match(text, /Persona/);
  assert.match(text, /Abilities/);
  assert.match(text, /Advanced: per tool \(1 of 2 allowed\)/);
  assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-avatar-editor']).length === 1);
  const boxes = findAll(tree, (n) => n.type === 'input' && n.props.type === 'checkbox');
  assert.equal(boxes.length, 2);
  assert.equal(boxes[0].props.checked, false); // bash denied

  text = await tabTo('skills');
  assert.match(text, /weekly/);
  assert.match(text, /Add from Harness/);
  assert.match(text, /Import from GitHub/);
  assert.match(text, /Let the bot write it/);
  assert.match(text, /Write by hand/);

  text = await tabTo('schedules');
  assert.match(text, /Morning brief/);
  assert.match(text, /Every day 09:00 \(Asia\/Singapore\)/);
  assert.match(text, /Weekdays 10:30 \(UTC\)/);
  assert.match(text, /Next in 1 h/);
  // Create a new schedule: weekly.
  const [add] = findAll(tree, (n) => n.props['data-dsh-bots-add-schedule']);
  add.props.onClick();
  hooks.rewind();
  tree = panel({});
  assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-schedule-editor']).length === 1);

  text = await tabTo('apps');
  assert.match(text, /Open Computer Use/);
  assert.match(text, /Not installed/);
  assert.match(text, /Install now/);
  assert.match(text, /next time the bot’s conversation starts/);
  assert.match(text, /App gallery/);
  assert.match(text, /Featured/);
  assert.match(text, /Tavily Search/);
  assert.match(text, /China/); // the region badge on Amap
  assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-cat'] === 'search').length === 1);

  // Activity.
  const priorTicket = MESSAGES[2].ticket;
  try {
    MESSAGES[2].ticket = 'tworking1';
    const [act] = findAll(tree, (n) => n.props['data-dsh-bots-activity']);
    act.props.onClick();
    for (let i = 0; i < 3; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-timeline']).length === 1);
    assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-event']).length === 3);
    const filter = findAll(tree, (n) => n.props['aria-label'] === 'Filter by bot')[0];
    filter.props.onChange({ target: { value: 'bot-b' } });
    hooks.rewind();
    tree = panel({});
    await flush();
    hooks.rewind();
    tree = panel({});
    assert.deepEqual(findAll(tree, (n) => n.props['data-dsh-bots-event']).map((n) => n.props['data-dsh-bots-event']), ['dm'], 'filtering by a bot keeps messages addressed to it');
    findAll(tree, (n) => n.props['aria-label'] === 'Filter by bot')[0].props.onChange({ target: { value: '' } });
    hooks.rewind();
    tree = panel({});
    await flush();
    hooks.rewind();
    tree = panel({});
    findAll(tree, (n) => n.props['data-dsh-bots-event-task'] === 'tworking1')[0].props.onClick();
    for (let i = 0; i < 3; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket'] === 'tworking1').length, 1, 'a task link opens the task detail');
    assert.equal(posts.length, 0);
  } finally {
    hooks.runCleanups();
    MESSAGES[2].ticket = priorTicket;
  }
});

test('bot traffic expands an ordinary update and opens a linked task', async () => {
  await withTaskState({ state: { display: { botMessages: 'line' } } }, () =>
    withFixtures(() => {
      MESSAGES.push(
        { id: 'traffic-note', from: 'bot-b', to: 'bot-a', chat: 'bot-a', text: 'The API review needs another pass.', at: Date.now(), kind: 'dm' },
        { id: 'traffic-task', from: 'bot-b', to: 'bot-a', chat: 'bot-a', text: 'The API review task is underway.', at: Date.now() + 1000, kind: 'dm', ticket: 'tworking1' },
      );
    }, async () => {
      const v = await openTab('chat', 'bot-a');
      const [ordinary] = findAll(v.tree, (n) => n.props['data-dsh-bots-expand'] === 'traffic-note');
      assert.ok(ordinary, 'a one-line update can be expanded');
      ordinary.props.onClick({ stopPropagation() {} });
      await v.rerender(1);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-msg'] === 'dm' && n.props['data-level'] === 'full').length, 1);
      findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Show less')[0].props.onClick();
      await v.rerender(1);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-msg'] === 'dm' && n.props['data-level'] === 'full').length, 0, 'Show less restores the compact traffic row');
      const [task] = findAll(v.tree, (n) => n.props['data-dsh-bots-task-card'] === 'tworking1');
      assert.ok(task, 'a task-linked traffic row has a task action');
      task.props.onClick();
      await v.rerender(4);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tworking1').length, 1);
      v.hooks.runCleanups();
    }),
  );
});

test('a delegation whose task disappeared keeps its traffic readable', async () => {
  const message = { id: 'm-missing-task', from: 'bot-a', to: 'bot-b', text: 'Please check the old deployment.', at: Date.now(), kind: 'dm', ticket: 'tmissing01' };
  MESSAGES.push(message);
  try {
    const v = await openTab('chat', 'bot-a');
    await v.rerender(5);
    const taskCard = findAll(v.tree, (n) => n.props['data-dsh-bots-task-card'] === 'tmissing01');
    assert.equal(taskCard.length, 1);
    assert.match(collect(taskCard[0]).join(' '), /Please check the old deployment/);
    v.hooks.runCleanups();
  } finally {
    MESSAGES.splice(MESSAGES.indexOf(message), 1);
  }
});

test('a full bot traffic update links directly to its task', async () => {
  await withTaskState({ state: { display: { botMessages: 'full' } } }, () =>
    withFixtures(() => {
      MESSAGES.push({ id: 'full-traffic-task', from: 'bot-b', to: 'bot-a', chat: 'bot-a', text: 'Review the API test plan.', at: Date.now(), kind: 'report', status: 'done', ticket: 'tworking1' });
    }, async () => {
      const v = await openTab('chat', 'bot-a');
      const [link] = findAll(v.tree, (n) => n.props['data-dsh-bots-report-task'] === 'tworking1');
      assert.ok(link);
      link.props.onClick();
      await v.rerender(4);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tworking1').length, 1);
      v.hooks.runCleanups();
    }),
  );
});

test('tool views render with partial args, then with the result meta', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const view = (key) => seen.slots.find((s) => s.options.name === 'tool.call.toolview' && s.options.key === key).component;

  hooks.reset();
  let tree = view('bot_send_message')({ phase: 'preparing', block: { callId: 'c1', argsRaw: '{"to":"@bob","text":"Write the co' } });
  let text = collect(tree).join(' ');
  assert.match(text, /preparing/);
  assert.match(text, /Write the co/);

  hooks.reset();
  tree = view('bot_send_message')({ phase: 'running', block: { callId: 'c2', argsRaw: '{"to":"@bob","text":"literal\\q"}' } });
  assert.match(collect(tree).join(' '), /literal\\q/, 'an invalid JSON escape in streamed arguments remains readable');

  hooks.reset();
  tree = view('bot_send_message')({ phase: 'running', block: { callId: 'c3', args: { to: '@bob', text: 'object arguments' } } });
  assert.match(collect(tree).join(' '), /object arguments/, 'object arguments render without serialization');
  hooks.reset();
  tree = view('bot_send_message')({ phase: 'running', block: { callId: 'c4', args: { toJSON: () => ({ to: '@bob', text: 'serialized arguments' }) } } });
  assert.match(collect(tree).join(' '), /serialized arguments/, 'Harness arguments may supply their own JSON representation');
  hooks.reset();
  tree = view('bot_send_message')({ phase: 'running', block: { callId: 'c5', args: { toJSON: () => { throw new Error('partial arguments'); } } } });
  assert.doesNotThrow(() => collect(tree), 'a failed argument serializer leaves an empty preview');

  hooks.reset();
  tree = view('bot_send_message')({
    phase: 'result',
    block: { callId: 'c1', call: { argsRaw: '{"to":"@bob","text":"Write the code"}' }, content: [{ type: 'text', text: 'Delivered' }], isError: false, meta: { to: { id: 'bot-b', name: 'Bob', handle: 'bob', avatar: BOTS[1].avatar }, from: { id: 'bot-a', name: 'Ada', handle: 'ada', avatar: BOTS[0].avatar } } },
  });
  text = collect(tree).join(' ');
  assert.match(text, /Bob/);
  assert.match(text, /Ada/);
  assert.match(text, /Delivered/);

  for (const key of ['bot_create', 'bot_update', 'bot_delete']) {
    hooks.reset();
    tree = view(key)({ phase: 'running', block: { callId: 'x', argsRaw: '{"name":"Cleo","initials":"CL","bot":"@ada","bio":"x"' } });
    assert.ok(collect(tree).join(' ').length > 0);
    hooks.reset();
    tree = view(key)({ phase: 'result', block: { callId: 'x', argsRaw: '{}', isError: false, content: [], meta: { bot: { id: 'bot-z', name: 'Cleo', handle: 'cleo', avatar: { kind: 'initials', color: '#f00' }, role: 'bot' } } } });
    assert.match(collect(tree).join(' '), /Cleo/);
  }
  hooks.reset();
  tree = view('bot_list')({ phase: 'result', block: { callId: 'l', content: [], meta: { bots: [{ id: 'q', name: 'Quinn', handle: 'quinn', avatar: null, role: 'primary' }] } } });
  assert.match(collect(tree).join(' '), /Quinn/);

  hooks.reset();
  tree = view('bot_schedule')({ phase: 'running', block: { callId: 's', argsRaw: '{"action":"create","title":"Brief","kind":"weekly","time":"08:15","weekdays":[6,7],"time_zone":"UTC"}' } });
  text = collect(tree).join(' ');
  assert.match(text, /Brief/);
  assert.match(text, /Sat, Sun 08:15 \(UTC\)/);
  for (const [kind, args, label] of [
    ['every', '"every_minutes":30', /Every 30 min/],
    ['cron', '"cron":"0 9 * * 1-5"', /0 9 \* \* 1-5/],
    ['at', '"at":"2030-01-02T09:30:00Z"', /Once at/],
  ]) {
    hooks.reset();
    tree = view('bot_schedule')({ phase: 'running', block: { callId: 's', argsRaw: `{"action":"create","title":"Brief","kind":"${kind}",${args},"time_zone":"UTC"}` } });
    assert.match(collect(tree).join(' '), label);
  }
  hooks.reset();
  tree = view('bot_schedule')({ phase: 'running', t: (key) => key, block: { callId: 'daily', args: { action: 'create', kind: 'daily', time: '09:00', time_zone: 'UTC' } } });
  assert.match(collect(tree).join(' '), /timingDaily/);
  hooks.reset();
  tree = view('bot_schedule')({
    phase: 'result',
    t: (key) => key,
    block: { callId: 'listed', args: { action: 'list' }, content: [{ type: 'text', text: 'Schedules loaded' }], isError: false, meta: { task: { title: 'Daily task', timing: { kind: 'daily', daily: { time: '09:00:00', time_zone: 'UTC' } }, scheduledAt: new Date(Date.now() + 60_000).toISOString(), status: 'active' } } },
  });
  text = collect(tree).join(' ');
  assert.match(text, /Daily task/);
  assert.match(text, /Schedules loaded/);
  assert.match(text, /nextRun/);
  hooks.reset();
  tree = view('bot_schedule')({ phase: 'running', t: () => '', block: { callId: 'fallback', args: { action: 'custom', id: 'schedule-17' } } });
  assert.match(collect(tree).join(' '), /schedule-17/);
  hooks.reset();
  tree = view('bot_schedule')({ phase: 'result', block: { callId: 's', isError: true, content: [{ type: 'text', text: 'no such task' }] } });
  assert.match(collect(tree).join(' '), /no such task/);

  hooks.reset();
  tree = view('bot_create')({ phase: 'running', t: (key) => key, block: { args: { name: 'New QA bot', initials: 'NQ', handle: 'new-qa-bot', bio: 'Reviews release risks.' } } });
  assert.match(collect(tree).join(' '), /New QA bot/);
  assert.match(collect(tree).join(' '), /Reviews release risks/);

  hooks.reset();
  tree = view('bot_update')({
    phase: 'result',
    block: {
      args: { bot: '@ada', name: 'Ada QA', bio: 'QA dispatcher', persona: 'Review requirements.', initials: 'AQ', color: '#123456', add_skills: [{ name: 'gap-analysis' }], remove_skills: ['old-check'], make_dispatcher: true },
      meta: { bot: { id: 'bot-a', name: 'Ada QA', handle: 'ada', role: 'primary', avatar: BOTS[0].avatar } },
    },
  });
  text = collect(findAll(tree, (node) => node.props['data-dsh-bots-change'] === 'bot_update')[0]).join(' ');
  for (const change of ['name', 'bio', 'persona', 'avatar letters', 'colour', 'gap-analysis', 'old-check', 'now the dispatcher']) assert.match(text, new RegExp(change));
  assert.equal(findAll(tree, (node) => node.props.style?.textDecoration === 'line-through').length, 0);

  hooks.reset();
  tree = view('bot_update')({
    phase: 'running',
    block: { args: { bot: '@unknown' }, meta: { bot: { id: 'bot-profile', name: 'Profile', handle: 'profile', bio: 'A short profile fallback.', avatar: { kind: 'initials', color: '#123' } } } },
  });
  text = collect(findAll(tree, (node) => node.props['data-dsh-bots-change'] === 'bot_update')[0]).join(' ');
  assert.match(text, /A short profile fallback/);

  hooks.reset();
  tree = view('bot_delete')({ phase: 'result', block: { isError: false, meta: { bot: { id: 'bot-old', name: 'Former bot', handle: 'former', avatar: { kind: 'initials', color: '#123' }, role: 'bot' } } } });
  assert.equal(findAll(tree, (node) => node.props.style?.textDecoration === 'line-through').length, 1);
  hooks.reset();
  tree = view('bot_delete')({ phase: 'result', block: { isError: true, meta: { bot: { id: 'bot-keep', name: 'Still here', handle: 'still-here', avatar: { kind: 'initials', color: '#123' }, role: 'primary' } } } });
  assert.equal(findAll(tree, (node) => node.props.style?.textDecoration === 'line-through').length, 0);
  assert.match(collect(tree).join(' '), /Still here/);
  hooks.runCleanups();
});

test('tool result links open the matching bot or task in the host panel', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const view = (key) => seen.slots.find((slot) => slot.options.name === 'tool.call.toolview' && slot.options.key === key).component;

  hooks.reset();
  let tree = view('bot_send_message')({
    phase: 'result',
    block: { callId: 'report-1', argsRaw: '{"status":"blocked","text":"Waiting for a decision"}', isError: false, meta: { to: { id: 'bot-b', name: 'Bob', handle: 'bob' }, ticket: 'tworking1' } },
  });
  findAll(tree, (node) => node.type === 'button' && collect(node).join(' ') === 'View in Bots')[0].props.onClick();
  assert.deepEqual(seen.selected, ['bots']);
  findAll(tree, (node) => node.props['data-dsh-bots-report-task'] === 'tworking1')[0].props.onClick();
  assert.deepEqual(seen.selected, ['bots', 'bots']);

  hooks.reset();
  tree = view('bot_list')({ phase: 'result', block: { callId: 'list-1', meta: { bots: [{ id: 'bot-a', name: 'Ada', handle: 'ada', role: 'primary' }] } } });
  findAll(tree, (node) => node.type === 'button' && collect(node).join(' ').includes('Ada'))[0].props.onClick();
  assert.deepEqual(seen.selected, ['bots', 'bots', 'bots']);
  hooks.runCleanups();
});

test('bot details handle failed promotion and confirmed deletion', async () => {
  const v = await openTab('chat', 'bot-b');
  const baseFetch = globalThis.fetch;
  let promotion = { ok: false, reason: 'promotion denied' };
  let deletion = { ok: false, reason: 'deletion denied' };
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (path.endsWith('/primary')) {
      v.posts.push({ path, body: JSON.parse(init.body) });
      return { ok: true, json: async () => promotion };
    }
    if (path.endsWith('/delete')) {
      v.posts.push({ path, body: JSON.parse(init.body) });
      return { ok: true, json: async () => deletion };
    }
    return baseFetch(url, init);
  };
  try {
    findAll(v.tree, (n) => n.props['data-dsh-bots-primary'] === 'bot-b')[0].props.onClick();
    await v.rerender(2);
    let [toast] = findAll(v.tree, (n) => n.props['data-dsh-bots-toast']);
    assert.equal(toast.props['data-dsh-bots-toast'], 'error');
    assert.match(collect(toast).join(' '), /promotion denied/);

    promotion = { ok: true };
    findAll(v.tree, (n) => n.props['data-dsh-bots-primary'] === 'bot-b')[0].props.onClick();
    await v.rerender(2);
    assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/primary')).map((p) => p.body), [{ id: 'bot-b' }, { id: 'bot-b' }]);

    const openDeleteMenu = async () => {
      findAll(v.tree, (n) => n.type === 'button' && n.props.title === 'More')[0].props.onClick();
      await v.rerender(1);
      findAll(v.tree, (n) => n.props.role === 'menuitem' && collect(n).join(' ') === 'Delete bot')[0].props.onClick();
      await v.rerender(1);
    };
    await openDeleteMenu();
    let [dialog] = findAll(v.tree, (n) => n.props.role === 'dialog');
    findAll(dialog, (n) => n.type === 'button')[0].props.onClick();
    await v.rerender(1);
    assert.equal(v.posts.filter((p) => p.path.endsWith('/delete')).length, 0, 'cancel does not delete the bot');

    await openDeleteMenu();
    [dialog] = findAll(v.tree, (n) => n.props.role === 'dialog');
    findAll(dialog, (n) => n.type === 'button').at(-1).props.onClick();
    await v.rerender(2);
    [toast] = findAll(v.tree, (n) => n.props['data-dsh-bots-toast']);
    assert.match(collect(toast).join(' '), /deletion denied/);

    deletion = { ok: true };
    await openDeleteMenu();
    [dialog] = findAll(v.tree, (n) => n.props.role === 'dialog');
    findAll(dialog, (n) => n.type === 'button').at(-1).props.onClick();
    await v.rerender(2);
    assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/delete')).map((p) => p.body), [{ id: 'bot-b' }, { id: 'bot-b' }]);
  } finally {
    v.hooks.runCleanups();
    globalThis.fetch = baseFetch;
  }
});

test('the header badge and the session row show the bot of a bot conversation', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const badge = seen.slots.find((s) => s.options.name === 'conversation.session.header.utilities').component;
  const row = seen.slots.find((s) => s.options.name === 'sidebar.session.row.leading').component;
  hooks.reset();
  badge({ sessionId: 'sess-b' });
  await flush();
  await flush();
  hooks.rewind();
  const tree = badge({ sessionId: 'sess-b' });
  assert.ok(tree, 'a badge for a bot session');
  assert.equal(tree.props['data-dsh-bots-badge'], 'bot-b');
  assert.match(collect(tree).join(' '), /Bob/);
  tree.props.onClick();
  assert.deepEqual(seen.selected, ['bots']);
  hooks.reset();
  assert.equal(badge({ sessionId: 'other' }), null);
  hooks.reset();
  assert.equal(row({ sessionId: 'sess-a' }).props['data-dsh-bots-row-avatar'], 'bot-a');
  hooks.runCleanups();
});

test('the panel says so when the Host is unreachable', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => null });
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const tree = await renderSettled(panel, {}, hooks);
  assert.match(collect(tree).join(' '), /not reachable/);
  hooks.runCleanups();
});

test('the panel stays usable when the Host fetch throws before returning a promise', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  globalThis.fetch = () => { throw new Error('fetch unavailable'); };
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const tree = await renderSettled(panel, {}, hooks);
  assert.match(collect(tree).join(' '), /not reachable/);
  hooks.runCleanups();
});

test('the panel marks an asynchronously rejected first state request as unreachable', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  globalThis.fetch = () => Promise.reject(new Error('network disconnected'));
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const tree = await renderSettled(panel, {}, hooks);
  assert.match(collect(tree).join(' '), /not reachable/);
  hooks.runCleanups();
});

test('shared polling pauses while hidden, refreshes on focus, and polls live activity only while busy', async () => {
  const oldSetInterval = globalThis.setInterval;
  const oldClearInterval = globalThis.clearInterval;
  const oldDocument = globalThis.document;
  const intervals = new Map();
  const focus = new Map();
  const removed = [];
  let nextInterval = 0;
  let stateReads = 0;
  let activityReads = 0;
  let finishActivity;
  try {
    globalThis.setInterval = (fn, ms) => {
      const id = ++nextInterval;
      intervals.set(id, { fn, ms });
      return id;
    };
    globalThis.clearInterval = (id) => intervals.delete(id);
    globalThis.document = { visibilityState: 'visible' };
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    mockFetch();
    const base = globalThis.fetch;
    let activityMode = 'pending';
    globalThis.fetch = (url, init) => {
      const path = String(url);
      if (path.endsWith('/state')) stateReads += 1;
      if (path.endsWith('/activity')) {
        activityReads += 1;
        if (activityMode === 'sync-error') throw new Error('activity fetch unavailable');
        if (activityMode === 'async-error') return Promise.reject(new Error('activity request rejected'));
        return new Promise((resolve) => {
          finishActivity = () => resolve({ ok: true, json: async () => ({ bots: { 'bot-a': { status: 'idle' } }, taskActivity: {} }) });
        });
      }
      return base(url, init);
    };
    window.addEventListener = (name, fn) => focus.set(name, fn);
    window.removeEventListener = (name) => removed.push(name);
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    await renderSettled(panel, {}, hooks);
    assert.equal(stateReads, 1);

    const statePoll = [...intervals.values()].find((entry) => entry.ms === 5000);
    const livePoll = [...intervals.values()].find((entry) => entry.ms === 1500);
    assert.ok(statePoll);
    assert.ok(livePoll);
    globalThis.document.visibilityState = 'hidden';
    statePoll.fn();
    await flush();
    assert.equal(stateReads, 1, 'the state timer skips a hidden document');

    globalThis.document.visibilityState = 'visible';
    focus.get('focus')();
    await flush();
    assert.equal(stateReads, 2, 'focus refreshes the shared state');
    statePoll.fn();
    await flush();
    assert.equal(stateReads, 3, 'the shared state timer refreshes while the document is visible');

    await new Promise((resolve) => setTimeout(resolve, 5));
    livePoll.fn();
    livePoll.fn();
    await flush();
    assert.equal(activityReads, 1, 'concurrent live polls share the in-flight request');
    finishActivity();
    await flush();
    await flush();
    assert.equal(stateReads, 4, 'a running bot that stops in live activity triggers a full state refresh');

    activityMode = 'sync-error';
    livePoll.fn();
    await flush();
    assert.equal(activityReads, 2, 'a synchronous activity fetch error clears the in-flight poll');
    activityMode = 'async-error';
    livePoll.fn();
    await flush();
    assert.equal(activityReads, 3, 'a rejected activity request is swallowed and can be retried');

    Object.defineProperty(globalThis.document, 'visibilityState', { configurable: true, get() { throw new Error('visibility unavailable'); } });
    statePoll.fn();
    await flush();
    assert.equal(stateReads, 5, 'a visibility read error falls back to refreshing the state');

    hooks.runCleanups();
    assert.ok(removed.includes('focus'), 'the focus listener is removed when the last subscriber leaves');
  } finally {
    globalThis.setInterval = oldSetInterval;
    globalThis.clearInterval = oldClearInterval;
    if (oldDocument === undefined) delete globalThis.document;
    else globalThis.document = oldDocument;
  }
});

test('a state refresh survives a subscriber update failure', async () => {
  const focus = new Map();
  let stateReads = 0;
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const fetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    if (String(url).endsWith('/state')) stateReads += 1;
    return fetch(url, init);
  };
  window.addEventListener = (name, fn) => focus.set(name, fn);
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  await renderSettled(panel, {}, hooks);
  assert.equal(stateReads, 1);

  hooks.beforeStateUpdate = () => { throw new Error('subscriber update failed'); };
  assert.doesNotThrow(() => focus.get('focus')());
  await flush();
  await flush();
  assert.equal(stateReads, 2, 'the refresh completes even when a subscriber throws');
  hooks.beforeStateUpdate = null;
  hooks.runCleanups();
});

test('panel subscriptions survive unavailable timers and focus listeners', async () => {
  const oldSetInterval = globalThis.setInterval;
  const oldClearInterval = globalThis.clearInterval;
  try {
    globalThis.setInterval = () => { throw new Error('timers unavailable'); };
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    mockFetch();
    window.addEventListener = () => { throw new Error('focus listener unavailable'); };
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    const tree = await renderSettled(panel, {}, hooks);
    assert.match(collect(tree).join(' '), /Ada/);
    hooks.runCleanups();
  } finally {
    globalThis.setInterval = oldSetInterval;
    globalThis.clearInterval = oldClearInterval;
  }
});

test('panel subscription cleanup tolerates timers and focus listeners that are already gone', async () => {
  const oldSetInterval = globalThis.setInterval;
  const oldClearInterval = globalThis.clearInterval;
  let intervalId = 0;
  try {
    globalThis.setInterval = () => ++intervalId;
    globalThis.clearInterval = (id) => { if (id <= 2) throw new Error('shared timer already removed'); };
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    mockFetch();
    window.addEventListener = () => {};
    window.removeEventListener = () => { throw new Error('focus listener already removed'); };
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    await renderSettled(panel, {}, hooks);
    assert.doesNotThrow(() => hooks.runCleanups());
  } finally {
    globalThis.setInterval = oldSetInterval;
    globalThis.clearInterval = oldClearInterval;
  }
});

test('panel visibility subscriptions handle getter, subscribe and cleanup failures', async () => {
  const oldSetTimeout = globalThis.setTimeout;
  const oldClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const cleared = [];
  let activePanelId = 'bots';
  let onChange;
  let unsubscribed = 0;
  try {
    globalThis.setTimeout = (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; };
    globalThis.clearTimeout = (timer) => cleared.push(timer);
    const layout = {
      panelInfo: {
        getSnapshot: () => ({ activePanelId }),
        subscribe(fn) { onChange = fn; return () => { unsubscribed += 1; throw new Error('layout already closed'); }; },
      },
    };
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext({ services: { layout } });
    exports.apply(ctx);
    mockFetch();
    activePanelId = null;
    onChange({ activePanelId: null });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(timers.some((timer) => timer.ms === 1200), 'a stale rotation schedules one follow-up check');
    const watchCleanup = seen.injectCleanups[0];
    assert.doesNotThrow(() => watchCleanup());
    assert.deepEqual(cleared, timers);
    assert.equal(unsubscribed, 1);
    hooks.runCleanups();

    const badGetter = { get panelInfo() { throw new Error('layout not ready'); } };
    const second = await loadClient();
    const other = fakeContext({ services: { layout: badGetter } });
    second.exports.apply(other.ctx);
    assert.doesNotThrow(() => other.seen.injectCleanups[0]?.());
    second.hooks.runCleanups();

    const badSnapshot = { panelInfo: { getSnapshot() { throw new Error('snapshot unavailable'); }, subscribe() { return () => {}; } } };
    const snapshotClient = await loadClient();
    const snapshotContext = fakeContext({ services: { layout: badSnapshot } });
    snapshotClient.exports.apply(snapshotContext.ctx);
    assert.doesNotThrow(() => snapshotContext.seen.injectCleanups[0]?.());
    snapshotClient.hooks.runCleanups();

    const badSubscribe = { panelInfo: { getSnapshot: () => ({ activePanelId: 'dsh-qa-team' }), subscribe() { throw new Error('observer unavailable'); } } };
    const third = await loadClient();
    const thirdContext = fakeContext({ services: { layout: badSubscribe } });
    third.exports.apply(thirdContext.ctx);
    assert.doesNotThrow(() => thirdContext.seen.injectCleanups[0]?.());
    third.hooks.runCleanups();

    let objectUnsubscribed = 0;
    const objectSubscription = {
      panelInfo: {
        getSnapshot: () => ({ activePanelId: 'dsh-qa-team' }),
        subscribe: () => ({ unsubscribe() { objectUnsubscribed += 1; } }),
      },
    };
    const fourth = await loadClient();
    const fourthContext = fakeContext({ services: { layout: objectSubscription } });
    fourth.exports.apply(fourthContext.ctx);
    fourthContext.seen.injectCleanups[0]();
    assert.equal(objectUnsubscribed, 1, 'observable subscriptions may return an unsubscribe object');
    fourth.hooks.runCleanups();
  } finally {
    globalThis.setTimeout = oldSetTimeout;
    globalThis.clearTimeout = oldClearTimeout;
  }
});

test('panel layout monitoring falls back to ctx.effect when deferred injection is unavailable', async () => {
  let subscribed = 0;
  let unsubscribed = 0;
  const layout = {
    panelInfo: {
      getSnapshot: () => ({ activePanelId: 'dsh-qa-team' }),
      subscribe: () => {
        subscribed += 1;
        return { unsubscribe() { unsubscribed += 1; } };
      },
    },
  };
  const loaded = await loadClient();
  const { ctx } = fakeContext({ services: { layout } });
  const cleanups = [];
  ctx.inject = undefined;
  ctx.effect = (effect) => {
    const cleanup = effect();
    if (typeof cleanup === 'function') cleanups.push(cleanup);
    return cleanup;
  };

  loaded.exports.apply(ctx);
  assert.equal(subscribed, 1);
  for (const cleanup of cleanups) cleanup();
  assert.equal(unsubscribed, 1);
  loaded.hooks.runCleanups();
});

test('panel commands handle unavailable service lookup and a throwing layout action', async () => {
  const loaded = await loadClient();
  const { ctx, seen } = fakeContext({ services: { layout: { selectPanel() { throw new Error('layout is closing'); } } } });
  const get = ctx.get;
  ctx.get = (name) => {
    if (name === 'layout') throw new Error('layout service is not ready');
    return get(name);
  };
  loaded.exports.apply(ctx);
  const command = seen.decorations.find((item) => item.name === 'bots');
  assert.equal(command.available(), false, 'a failed service lookup disables the command affordance');
  ctx.get = get;
  assert.doesNotThrow(() => command.ui.run(), 'a layout failure cannot escape the command action');
  loaded.hooks.runCleanups();
});

test('update reminders tolerate failure to inject the optional shell overlay slot', async () => {
  const loaded = await loadClient();
  const remote = { pluginManager: { async listBundles() { return { ok: true, value: [] }; } } };
  const { ctx, seen } = fakeContext({ services: { remote } });
  const inject = ctx.slots.inject;
  ctx.slots.inject = (key, register) => {
    if (key === 'shell.overlay') throw new Error('overlay slot unavailable');
    return inject(key, register);
  };

  assert.doesNotThrow(() => loaded.exports.apply(ctx));
  assert.ok(!seen.slots.some((item) => item.options.name === 'shell.overlay'));
  assert.ok(seen.slots.some((item) => item.options.name === 'main'), 'the main Bots panel still registers');
  for (const cleanup of seen.injectCleanups) cleanup();
  loaded.hooks.runCleanups();
});

test('avatars fall back to Han characters when the pinyin collator is unavailable', async () => {
  const original = Intl.Collator;
  try {
    Intl.Collator = class {
      constructor() {
        throw new Error('pinyin collation unavailable');
      }
    };
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    mockFetch();
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    const tree = await renderSettled(panel, {}, hooks);
    const initials = findAll(tree, (n) => n.props['data-dsh-bots-initials']).map((n) => n.props['data-dsh-bots-initials']);
    assert.ok(initials.includes('研究'));
    hooks.runCleanups();
  } finally {
    Intl.Collator = original;
  }
});

test('the client derives initials exactly like the Host, including pinyin', async () => {
  const { initialsOf } = await import('../lib/store.mjs');
  const start = source.indexOf('const PINYIN_BOUNDS');
  const end = source.indexOf('/** The letters an avatar shows');
  const clientInitials = new Function(`${source.slice(start, end)}; return initialsOf;`)();
  for (const name of ['研究员', '数据侠', '文书', '小研', 'Atlas 调度员', 'Data Scout', 'Atlas', 'DataBot', 'ada lovelace', 'x', '', 'Ölaf', '7up']) {
    assert.equal(clientInitials(name), initialsOf(name), name);
  }
  assert.equal(clientInitials('研究员'), 'YJ');
  assert.equal(clientInitials('Atlas 调度员'), 'AD');
});

test('no emoji in the client source', () => {
  const hits = [...source.matchAll(/\p{Extended_Pictographic}/gu)].map((m) => m[0]).filter((c) => c !== '↗'); // the text arrow on external links
  assert.deepEqual(hits, []);
  assert.doesNotMatch(source, /EMOJIS|TEMPLATE_ICONS|kind: 'emoji'/);
});

/** Render the panel, pick a bot and open a tab. */
async function openTab(id, botId = 'bot-b', services = {}, requestHook, locale = {}) {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext({ services, locale });
  exports.apply(ctx);
  const posts = mockFetch();
  if (requestHook) {
    const fetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const result = await requestHook(String(url), init, posts);
      return result === undefined ? fetch(url, init) : result;
    };
  }
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    return tree;
  };
  findAll(tree, (n) => n.props['data-dsh-bots-row'] === botId)[0].props.onClick();
  await rerender();
  findAll(tree, (n) => n.props['data-dsh-bots-tab'] === id)[0].props.onClick();
  await rerender();
  return { hooks, posts, panel, seen, get tree() { return tree; }, rerender };
}

test('apps: installed rows show the setup issue; Configure opens a form built from fields', async () => {
  const v = await openTab('apps');
  let text = collect(v.tree).join(' ');
  assert.match(text, /Tavily Search/);
  assert.match(text, /mcp__tavily__\*/);
  assert.match(text, /Needs setup/);
  assert.match(text, /Tavily Search needs: API key/);
  assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-app-issue'] === 'app2').length === 1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-configure'] === 'app2')[0].props.onClick();
  await v.rerender();
  assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-app-form'] === 'tavily').length === 1);
  findAll(findAll(v.tree, (n) => n.props.role === 'dialog')[0], (n) => n.type === 'button' && n.props.title === 'Close')[0].props.onClick();
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-app-form']).length, 0, 'the config modal can be dismissed without saving');
  findAll(v.tree, (n) => n.props['data-dsh-bots-configure'] === 'app2')[0].props.onClick();
  await v.rerender(1);
  const advanced = findAll(v.tree, (n) => n.type === 'details')[0];
  const serverName = findAll(advanced, (n) => n.type === 'input')[0];
  serverName.props.onChange({ target: { value: 'tavily-custom' } });
  await v.rerender(1);
  assert.equal(findAll(findAll(v.tree, (n) => n.type === 'details')[0], (n) => n.type === 'input')[0].props.value, 'tavily-custom');
  let [key] = findAll(v.tree, (n) => n.props['data-dsh-bots-app-field'] === 'TAVILY_API_KEY');
  assert.equal(key.type, 'input');
  assert.equal(key.props.type, 'password');
  text = collect(v.tree).join(' ');
  assert.match(text, /API key/);
  assert.ok(findAll(v.tree, (n) => n.type === 'a' && n.props.href === 'https://app.tavily.com').length >= 1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-app-save'])[0].props.disabled, true);
  findAll(v.tree, (n) => n.props['data-dsh-bots-eye'] === 'TAVILY_API_KEY')[0].props.onClick();
  await v.rerender(1);
  [key] = findAll(v.tree, (n) => n.props['data-dsh-bots-app-field'] === 'TAVILY_API_KEY');
  assert.equal(key.props.type, 'text');
  key.props.onChange({ target: { value: ' tvly-123 ' } });
  await v.rerender(1);
  const save = findAll(v.tree, (n) => n.props['data-dsh-bots-app-save'])[0];
  assert.equal(save.props.disabled, false);
  save.props.onClick();
  await flush();
  const post = v.posts.find((p) => p.path.endsWith('/save'));
  assert.ok(post, 'saved');
  assert.equal(post.body.bot.id, 'bot-b');
  assert.equal(post.body.bot.apps.length, 2);
  assert.deepEqual(post.body.bot.apps.find((a) => a.id === 'app2').values, { TAVILY_API_KEY: 'tvly-123' });
  v.hooks.runCleanups();
});

test('apps: adding saves at once without required fields, else opens the form with defaults', async () => {
  const v = await openTab('apps');
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-app'] === 'fetch')[0].props.onClick();
  await flush();
  const post = v.posts.find((p) => p.path.endsWith('/save'));
  assert.deepEqual(post.body.bot.apps.map((a) => a.template), ['mcp-stdio', 'tavily', 'fetch']);
  assert.equal(post.body.bot.apps[2].serverName, 'fetch');
  assert.deepEqual(post.body.bot.apps[2].values, {});
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-app'] === 'filesystem')[0].props.onClick();
  await v.rerender(1);
  const [dirs] = findAll(v.tree, (n) => n.props['data-dsh-bots-app-field'] === 'dirs');
  assert.equal(dirs.type, 'textarea');
  assert.equal(dirs.props.value, '/Users/x/Documents');
  assert.match(collect(v.tree).join(' '), /Absolute paths\./);
  dirs.props.onChange({ target: { value: '/a\n\n /b ' } });
  await v.rerender(1);
  v.posts.length = 0;
  findAll(v.tree, (n) => n.props['data-dsh-bots-app-save'])[0].props.onClick();
  await flush();
  const added = v.posts.find((p) => p.path.endsWith('/save')).body.bot.apps.at(-1);
  assert.equal(added.template, 'filesystem');
  assert.equal(added.serverName, 'files2'); // "files" is taken by the custom app
  assert.deepEqual(added.values, { dirs: '/a\n/b' });
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-app-search'])[0].props.onChange({ target: { value: 'amap' } });
  await v.rerender(1);
  const cards = findAll(v.tree, (n) => n.props['data-dsh-bots-template']).map((n) => n.props['data-dsh-bots-template']);
  assert.deepEqual(cards, ['amap']);
  v.hooks.runCleanups();
});

test('apps: a single path field uses the monospace text input', async () => {
  const entry = CATALOG.templates.find((item) => item.id === 'filesystem');
  const savedFields = entry.fields;
  entry.fields = savedFields.map((field) => ({ ...field, multi: false }));
  let v;
  try {
    v = await openTab('apps');
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-app'] === 'filesystem')[0].props.onClick();
    await v.rerender(1);
    const path = findAll(v.tree, (n) => n.props['data-dsh-bots-app-field'] === 'dirs')[0];
    assert.equal(path.type, 'input');
    assert.match(path.props.className, /dshb-mono/);
  } finally {
    v?.hooks.runCleanups();
    entry.fields = savedFields;
  }
});

test('apps: a custom server keeps the raw editor', async () => {
  const v = await openTab('apps');
  findAll(v.tree, (n) => n.props['data-dsh-bots-configure'] === 'app1')[0].props.onClick();
  await v.rerender(1);
  let initialEditor = findAll(v.tree, (n) => n.props['data-dsh-bots-app-editor'])[0];
  findAll(initialEditor, (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-app-editor']).length, 0, 'Cancel closes the raw editor');
  findAll(v.tree, (n) => n.props['data-dsh-bots-configure'] === 'app1')[0].props.onClick();
  await v.rerender(1);
  findAll(findAll(v.tree, (n) => n.props.role === 'dialog')[0], (n) => n.type === 'button' && n.props.title === 'Close')[0].props.onClick();
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-app-editor']).length, 0, 'the raw editor modal can be dismissed');
  findAll(v.tree, (n) => n.props['data-dsh-bots-configure'] === 'app1')[0].props.onClick();
  await v.rerender(1);
  let [editor] = findAll(v.tree, (n) => n.props['data-dsh-bots-app-editor']);
  assert.ok(editor);
  assert.match(collect(v.tree).join(' '), /Command/);
  const saveEdit = () => findAll(editor, (n) => n.type === 'button').at(-1).props.onClick();
  let [serverName] = findAll(editor, (n) => n.type === 'input').slice(1, 2);
  serverName.props.onChange({ target: { value: 'bad name' } });
  await v.rerender(1);
  editor = findAll(v.tree, (n) => n.props['data-dsh-bots-app-editor'])[0];
  saveEdit();
  assert.equal(v.posts.filter((p) => p.path.endsWith('/save')).length, 0, 'invalid server names are rejected');

  let [, duplicate] = findAll(editor, (n) => n.type === 'input');
  duplicate.props.onChange({ target: { value: 'tavily' } });
  await v.rerender(1);
  editor = findAll(v.tree, (n) => n.props['data-dsh-bots-app-editor'])[0];
  saveEdit();
  assert.equal(v.posts.filter((p) => p.path.endsWith('/save')).length, 0, 'a server name already used by another app is rejected');

  [, duplicate] = findAll(editor, (n) => n.type === 'input');
  duplicate.props.onChange({ target: { value: 'files2' } });
  await v.rerender(1);
  editor = findAll(v.tree, (n) => n.props['data-dsh-bots-app-editor'])[0];
  const [, , command] = findAll(editor, (n) => n.type === 'input');
  command.props.onChange({ target: { value: '' } });
  await v.rerender(1);
  editor = findAll(v.tree, (n) => n.props['data-dsh-bots-app-editor'])[0];
  saveEdit();
  assert.equal(v.posts.filter((p) => p.path.endsWith('/save')).length, 0, 'a local app requires a command');

  const [, , nextCommand] = findAll(editor, (n) => n.type === 'input');
  nextCommand.props.onChange({ target: { value: 'node' } });
  await v.rerender(1);
  editor = findAll(v.tree, (n) => n.props['data-dsh-bots-app-editor'])[0];
  const fields = findAll(editor, (n) => n.type === 'input');
  fields[0].props.onChange({ target: { value: 'Local Files' } });
  await v.rerender(1);
  editor = findAll(v.tree, (n) => n.props['data-dsh-bots-app-editor'])[0];
  const textareas = findAll(editor, (n) => n.type === 'textarea');
  textareas[0].props.onChange({ target: { value: '--mode\nquick' } });
  await v.rerender(1);
  editor = findAll(v.tree, (n) => n.props['data-dsh-bots-app-editor'])[0];
  findAll(editor, (n) => n.type === 'textarea')[1].props.onChange({ target: { value: 'API_KEY=abc\nbadline\nMODE=fast' } });
  await v.rerender(1);
  editor = findAll(v.tree, (n) => n.props['data-dsh-bots-app-editor'])[0];
  findAll(editor, (n) => n.type === 'button').at(-1).props.onClick();
  await flush();
  const saved = v.posts.filter((p) => p.path.endsWith('/save')).at(-1).body.bot.apps.find((a) => a.id === 'app1');
  assert.equal(saved.name, 'Local Files');
  assert.equal(saved.serverName, 'files2');
  assert.deepEqual(saved.config, { command: 'node', args: ['--mode', 'quick'], env: { API_KEY: 'abc', MODE: 'fast' } });
  v.hooks.runCleanups();
});

test('apps: custom remote servers require a URL and save their headers', async () => {
  const entry = { id: 'mcp-http', name: { en: 'Custom remote server', zh: '自定义远程服务' }, description: { en: 'Any remote server.', zh: '任意远程服务。' }, category: 'custom', icon: 'HT', color: '#475569', transport: 'streamable-http', serverName: 'remote', custom: true };
  CATALOG.templates.push(entry);
  try {
    const v = await openTab('apps');
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-app'] === 'mcp-http')[0].props.onClick();
    await v.rerender(1);
    let [editor] = findAll(v.tree, (n) => n.props['data-dsh-bots-app-editor']);
    assert.ok(editor);
    let fields = findAll(editor, (n) => n.type === 'input');
    fields[2].props.onChange({ target: { value: 'not-a-url' } });
    await v.rerender(1);
    editor = findAll(v.tree, (n) => n.props['data-dsh-bots-app-editor'])[0];
    findAll(editor, (n) => n.type === 'button').at(-1).props.onClick();
    assert.equal(v.posts.filter((p) => p.path.endsWith('/save')).length, 0, 'a remote app requires an HTTP URL');

    editor = findAll(v.tree, (n) => n.props['data-dsh-bots-app-editor'])[0];
    fields = findAll(editor, (n) => n.type === 'input');
    fields[1].props.onChange({ target: { value: 'remote2' } });
    await v.rerender(1);
    editor = findAll(v.tree, (n) => n.props['data-dsh-bots-app-editor'])[0];
    findAll(editor, (n) => n.type === 'input')[2].props.onChange({ target: { value: 'https://mcp.example/api' } });
    await v.rerender(1);
    editor = findAll(v.tree, (n) => n.props['data-dsh-bots-app-editor'])[0];
    findAll(editor, (n) => n.type === 'textarea')[0].props.onChange({ target: { value: 'Authorization: Bearer token\nX-Mode: test\nbadline' } });
    await v.rerender(1);
    editor = findAll(v.tree, (n) => n.props['data-dsh-bots-app-editor'])[0];
    findAll(editor, (n) => n.type === 'button').at(-1).props.onClick();
    await flush();
    const saved = v.posts.filter((p) => p.path.endsWith('/save')).at(-1).body.bot.apps.at(-1);
    assert.equal(saved.template, 'mcp-http');
    assert.equal(saved.serverName, 'remote2');
    assert.deepEqual(saved.config, { url: 'https://mcp.example/api', headers: { Authorization: 'Bearer token', 'X-Mode': 'test' } });
    v.hooks.runCleanups();
  } finally {
    CATALOG.templates = CATALOG.templates.filter((item) => item.id !== entry.id);
  }
});

test('apps: enable switches persist and removal requires confirmation', async () => {
  const v = await openTab('apps');
  const row = (id) => findAll(v.tree, (n) => n.props['data-dsh-bots-app'] === id)[0];
  findAll(row('app1'), (n) => n.props.role === 'switch')[0].props.onClick({ stopPropagation() {} });
  await flush();
  assert.equal(v.posts.find((p) => p.path.endsWith('/save')).body.bot.apps.find((a) => a.id === 'app1').enabled, false);
  await v.rerender(1);

  findAll(row('app2'), (n) => n.type === 'button' && n.props.title === 'Remove')[0].props.onClick();
  await v.rerender(1);
  let [dialog] = findAll(v.tree, (n) => n.props.role === 'dialog');
  assert.ok(dialog);
  findAll(dialog, (n) => n.type === 'button')[0].props.onClick();
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props.role === 'dialog').length, 0, 'cancel leaves the app installed');
  assert.equal(v.posts.filter((p) => p.path.endsWith('/save')).length, 1, 'cancel has no write side effect');

  findAll(row('app2'), (n) => n.type === 'button' && n.props.title === 'Remove')[0].props.onClick();
  await v.rerender(1);
  [dialog] = findAll(v.tree, (n) => n.props.role === 'dialog');
  findAll(dialog, (n) => n.type === 'button').at(-1).props.onClick();
  await flush();
  await v.rerender(2);
  const removal = v.posts.filter((p) => p.path.endsWith('/save')).at(-1);
  assert.equal(removal.body.bot.apps.some((a) => a.id === 'app2'), false);
  assert.match(collect(v.tree).join(' '), /App removed\./);
  v.hooks.runCleanups();
});

test('apps gallery filters by bilingual search and categories', async () => {
  const v = await openTab('apps');
  const search = () => findAll(v.tree, (n) => n.props['data-dsh-bots-app-search'])[0];
  search().props.onChange({ target: { value: 'not a real app' } });
  await v.rerender(1);
  assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-template']).map((n) => n.props['data-dsh-bots-template']), []);

  search().props.onChange({ target: { value: '地图' } });
  await v.rerender(1);
  assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-template']).map((n) => n.props['data-dsh-bots-template']), ['amap']);

  findAll(v.tree, (n) => n.props['data-dsh-bots-cat'] === 'search')[0].props.onClick();
  await v.rerender(1);
  let templates = findAll(v.tree, (n) => n.props['data-dsh-bots-template']).map((n) => n.props['data-dsh-bots-template']);
  assert.ok(templates.includes('fetch'));
  assert.ok(templates.includes('tavily'));
  assert.ok(!templates.includes('amap'));

  findAll(v.tree, (n) => n.props['data-dsh-bots-cat'] === 'featured')[0].props.onClick();
  await v.rerender(1);
  templates = findAll(v.tree, (n) => n.props['data-dsh-bots-template']).map((n) => n.props['data-dsh-bots-template']);
  assert.ok(templates.includes('open-computer-use'));
  assert.ok(templates.includes('fetch'));
  assert.ok(!templates.includes('tavily'));

  findAll(v.tree, (n) => n.props['data-dsh-bots-cat'] === 'computer')[0].props.onClick();
  await v.rerender(1);
  assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-template']).map((n) => n.props['data-dsh-bots-template']), ['open-computer-use']);
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-app'] === 'open-computer-use')[0].props.onClick();
  await v.rerender(2);
  assert.equal(v.posts.filter((p) => p.path.endsWith('/save')).at(-1).body.bot.apps.at(-1).template, 'open-computer-use');
  v.hooks.runCleanups();
});

test('a broken app logo falls back to its colored icon', async () => {
  const entry = CATALOG.templates.find((item) => item.id === 'fetch');
  const original = entry.logo;
  entry.logo = 'broken-fetch';
  try {
    const v = await openTab('apps');
    const logos = () => findAll(v.tree, (n) => n.type === 'img' && n.props.src.includes('/logo/broken-fetch.png'));
    assert.ok(logos().length);
    logos().forEach((logo) => logo.props.onError());
    v.hooks.rewind();
    const failed = v.panel({});
    assert.equal(findAll(failed, (n) => n.type === 'img' && n.props.src.includes('/logo/broken-fetch.png')).length, 0, 'failed logos are removed');
    assert.ok(findAll(failed, (n) => n.props['data-dsh-bots-app-icon'] === 'fetch').length > 0, 'the icon keeps its app identity after the image fails');
    v.hooks.runCleanups();
  } finally {
    if (original === undefined) delete entry.logo;
    else entry.logo = original;
  }
});

test('apps: Open Computer Use can recheck and reports install results', async () => {
  const v = await openTab('apps');
  const baseFetch = globalThis.fetch;
  const catalog = { ...CATALOG, ocu: { installed: false, path: '/x/ocu' } };
  let installResult = { ok: false, reason: 'installer unavailable' };
  let catalogReads = 0;
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (path.endsWith('/ocu/install')) return { ok: true, json: async () => installResult };
    if (!init?.method && path.includes('/catalog')) {
      catalogReads += 1;
      return { ok: true, json: async () => catalog };
    }
    return baseFetch(url, init);
  };
  findAll(v.tree, (n) => n.props['data-dsh-bots-ocu-recheck'])[0].props.onClick();
  await v.rerender(2);
  assert.equal(catalogReads, 1);

  findAll(v.tree, (n) => n.props['data-dsh-bots-ocu-install'])[0].props.onClick();
  await v.rerender(3);
  let [toast] = findAll(v.tree, (n) => n.props['data-dsh-bots-toast']);
  assert.equal(toast.props['data-dsh-bots-toast'], 'error');
  assert.match(collect(toast).join(' '), /installer unavailable/);

  installResult = { ok: true, version: '2.1.0' };
  findAll(v.tree, (n) => n.props['data-dsh-bots-ocu-install'])[0].props.onClick();
  await v.rerender(3);
  [toast] = findAll(v.tree, (n) => n.props['data-dsh-bots-toast']);
  assert.equal(toast.props['data-dsh-bots-toast'], 'ok');
  assert.match(collect(toast).join(' '), /2\.1\.0/);
  v.hooks.runCleanups();
});

test('apps: an installed Open Computer Use server that is added to the bot shows its ready state', async () => {
  const saved = { ocu: CATALOG.ocu, apps: BOTS[1].apps };
  CATALOG.ocu = { installed: true, path: '/x/ocu' };
  BOTS[1].apps = [...saved.apps, { id: 'ocu-app', template: 'open-computer-use', name: 'Open Computer Use', serverName: 'ocu', enabled: true, values: {} }];
  let v;
  try {
    v = await openTab('apps');
    assert.match(collect(v.tree).join(' '), /Installed at \/x\/ocu/);
  } finally {
    v?.hooks.runCleanups();
    CATALOG.ocu = saved.ocu;
    BOTS[1].apps = saved.apps;
  }
});

test('profile avatar: AI generation when imageGen, clearing an image, letters, and the hint without imageGen', async () => {
  let v = await openTab('profile');
  let text = collect(v.tree).join(' ');
  assert.match(text, /Upload image/);
  assert.match(text, /Generate with AI/);
  assert.match(text, /Use letters instead/);
  assert.doesNotMatch(text, /Install the Images plugin/);
  const uploadInput = findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'file')[0];
  let uploadClicks = 0;
  uploadInput.props.ref.current = { click: () => { uploadClicks += 1; } };
  findAll(v.tree, (n) => n.props['data-dsh-bots-avatar-upload'])[0].props.onClick();
  assert.equal(uploadClicks, 1, 'the avatar upload button opens its hidden file input');
  findAll(v.tree, (n) => n.props['data-dsh-bots-avatar-clear'])[0].props.onClick();
  await flush();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/avatar/clear')).body, { id: 'bot-b' });
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-avatar-generate'])[0].props.onClick();
  await v.rerender(1);
  let [form] = findAll(v.tree, (n) => n.props['data-dsh-bots-generate-form']);
  findAll(form, (n) => n.type === 'button')[0].props.onClick();
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-generate-form']).length, 0, 'Cancel closes the style prompt');
  findAll(v.tree, (n) => n.props['data-dsh-bots-avatar-generate'])[0].props.onClick();
  await v.rerender(1);
  [form] = findAll(v.tree, (n) => n.props['data-dsh-bots-generate-form']);
  let [styleInput] = findAll(form, (n) => n.type === 'input');
  styleInput.props.onChange({ target: { value: 'pixel art' } });
  await v.rerender(1);
  [styleInput] = findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-generate-form'])[0], (n) => n.type === 'input');
  let release;
  const gate = new Promise((r) => (release = r));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/avatar/generate')) {
      v.posts.push({ path: String(url), body: JSON.parse(init.body) });
      await gate;
      return { ok: true, json: async () => ({ ok: true, bot: { ...BOTS[1], avatar: { kind: 'image', url: '/__dsh_bots/avatar/bot-b?v=2', color: '#3b82f6', source: 'ai' } } }) };
    }
    return realFetch(url, init);
  };
  let prevented = false;
  styleInput.props.onKeyDown({ key: 'Enter', isComposing: true, preventDefault: () => (prevented = true) });
  assert.equal(prevented, false, 'composing text does not trigger image generation');
  styleInput.props.onKeyDown({ key: 'Enter', preventDefault: () => (prevented = true) });
  assert.equal(prevented, true, 'Enter submits the style prompt');
  await flush();
  v.hooks.rewind();
  const busy = v.panel({});
  assert.match(collect(busy).join(' '), /Generating… \(up to a minute\)/);
  assert.equal(findAll(busy, (n) => n.props['data-dsh-bots-avatar-upload'])[0].props.disabled, true);
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/avatar/generate')).body, { id: 'bot-b', style: 'pixel art' });
  release();
  await v.rerender(2);
  assert.doesNotMatch(collect(v.tree).join(' '), /Generating…/);
  v.hooks.runCleanups();

  CATALOG.imageGen = false;
  try {
    v = await openTab('profile', 'bot-a');
    text = collect(v.tree).join(' ');
    assert.match(text, /Install the Images plugin to generate avatars with AI/);
    assert.doesNotMatch(text, /Generate with AI/);
    const [letters] = findAll(v.tree, (n) => n.props['data-dsh-bots-letters']);
    assert.equal(letters.props.placeholder, 'AD');
    letters.props.onChange({ target: { value: 'xq9' } });
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-letters'])[0].props.value, 'XQ');
    findAll(v.tree, (n) => n.props['data-dsh-bots-save'])[0].props.onClick();
    await flush();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/save')).body.bot.avatar, { kind: 'initials', text: 'XQ', color: '#7c5cff' });
    await v.rerender(1);
    findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'color')[0].props.onChange({ target: { value: '#345678' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-letters'])[0].props.onChange({ target: { value: '' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-save'])[0].props.onClick();
    await flush();
    assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/save')).at(-1).body.bot.avatar, { kind: 'initials', color: '#345678' });
    v.hooks.runCleanups();
  } finally {
    CATALOG.imageGen = true;
  }
});

test('profile avatar uploads reject unsupported files and save readable images', async () => {
  const v = await openTab('profile');
  const savedReader = globalThis.FileReader;
  const base = globalThis.fetch;
  globalThis.FileReader = class {
    readAsDataURL(file) {
      if (file.name === 'unreadable.png') {
        this.error = new Error('disk read failed');
        setTimeout(() => this.onerror?.(), 0);
        return;
      }
      this.result = `data:${file.type};base64,avatar-data`;
      setTimeout(() => this.onload?.(), 0);
    }
  };
  globalThis.fetch = async (url, init) => {
    const response = await base(url, init);
    if (String(url).endsWith('/avatar') && init?.method === 'POST') {
      return { ok: true, json: async () => ({ ok: true, bot: { ...BOTS[1], avatar: { kind: 'image', url: '/__dsh_bots/avatar/bot-b?v=8', color: '#3b82f6' } } }) };
    }
    return response;
  };
  try {
    const inputOf = () => findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'file' && String(n.props.accept).includes('image/png'))[0];
    inputOf().props.onChange({ target: { files: [{ name: 'notes.txt', type: 'text/plain' }] } });
    inputOf().props.onChange({ target: { files: [{ name: 'large.png', type: 'image/png', size: 2 * 1024 * 1024 + 1 }] } });
    inputOf().props.onChange({ target: { files: [{ name: 'unreadable.png', type: 'image/png', size: 12 }] } });
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(v.posts.filter((p) => p.path.endsWith('/avatar')).length, 0, 'invalid or unreadable files never upload');

    inputOf().props.onChange({ target: { files: [{ name: 'portrait.png', type: 'image/png', size: 128 }] } });
    await new Promise((r) => setTimeout(r, 5));
    await v.rerender(2);
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/avatar')).body, { id: 'bot-b', dataUrl: 'data:image/png;base64,avatar-data' });
    assert.ok(findAll(v.tree, (n) => n.type === 'img' && n.props.src === '/__dsh_bots/avatar/bot-b?v=8').length > 0);

    globalThis.FileReader = class { constructor() { throw new Error('reader unavailable'); } };
    inputOf().props.onChange({ target: { files: [{ name: 'reader-unavailable.png', type: 'image/png', size: 128 }] } });
    await new Promise((r) => setTimeout(r, 5));
    await v.rerender(1);
    assert.equal(v.posts.filter((p) => p.path.endsWith('/avatar')).length, 1, 'a file reader construction failure never uploads');
    assert.match(collect(v.tree).join(' '), /Could not read that file/, 'a file reader construction failure reports the upload error');
  } finally {
    v.hooks.runCleanups();
    globalThis.FileReader = savedReader;
    globalThis.fetch = base;
  }
});

test('the zh dictionary has the Chinese persona templates and the imageGen hint', async () => {
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const { zh } = seen.locale.dict;
  assert.equal(zh.lang, 'zh');
  assert.equal(zh.imageGenMissing, '安装「图片」插件后可用 AI 生成头像');
  for (const id of ['researcher', 'coder', 'writer', 'analyst', 'ops']) assert.match(zh[`personaText_${id}`], /^你是/);
  assert.equal(zh.regionCn, '中国');
});

/** Render the panel with a different roster (restored afterwards). */
async function withRoster(bots, fn) {
  const saved = STATE.bots;
  const savedPrimary = STATE.primaryId;
  STATE.bots = bots;
  STATE.primaryId = bots.find((b) => b.role === 'primary')?.id ?? null;
  try {
    return await fn();
  } finally {
    STATE.bots = saved;
    STATE.primaryId = savedPrimary;
  }
}
async function mountPanel() {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const posts = mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    return tree;
  };
  return { hooks, posts, panel, get tree() { return tree; }, rerender };
}

test('teams: an empty roster shows templates and can hire without an existing dispatcher', async () => {
  await withRoster([], async () => {
    const v = await mountPanel();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-teams'] === 'hero').length, 1);
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-team'] === 'opc').length === 1);
    click(v.tree, 'data-dsh-bots-blank');
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props.role === 'dialog').length, 1, 'the blank-bot action opens the creation form');
    findAll(findAll(v.tree, (n) => n.props.role === 'dialog')[0], (n) => n.type === 'button' && n.props.title === 'Close')[0].props.onClick();
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-hire'] === 'opc')[0].props.onClick();
    await v.rerender(4);
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/teams/hire')).body, { id: 'opc', lang: 'en' });
    v.hooks.runCleanups();
  });
});

test('QA team builder saves selected roles and review order without hiring bots', async () => {
  await withRoster([], async () => {
    const v = await mountPanel();
    click(v.tree, 'data-dsh-bots-qa-build');
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-builder']).length, 1);
    const field = (name) => findAll(v.tree, (n) => n.props['data-dsh-bots-qa-field'] === name)[0];
    field('name-zh').props.onChange({ target: { value: '迭代质量小队' } });
    field('name-en').props.onChange({ target: { value: 'Sprint Quality Squad' } });
    field('description-zh').props.onChange({ target: { value: '用于迭代需求分析和测试设计。' } });
    field('description-en').props.onChange({ target: { value: 'For sprint requirements and test design.' } });
    findAll(v.tree, (n) => n.props['data-dsh-bots-qa-workflow'])[0].props.onChange({ target: { value: 'unknown-flow' } });
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-workflow'])[0].props.value, 'sprint', 'an unknown workflow choice leaves the current selection intact');
    findAll(v.tree, (n) => n.props['data-dsh-bots-qa-workflow'])[0].props.onChange({ target: { value: 'release' } });
    await v.rerender();
    click(v.tree, 'data-dsh-bots-qa-stage-move', 'up:requirement-analysis');
    click(v.tree, 'data-dsh-bots-qa-stage-move', 'down:final-delivery');
    click(v.tree, 'data-dsh-bots-qa-stage-move', 'up:test-strategy');
    findAll(v.tree, (n) => n.props['data-dsh-bots-qa-auto-flow'])[0].props.onClick();
    await v.rerender();
    click(v.tree, 'data-dsh-bots-qa-save');
    await v.rerender(5);
    const workflowSave = v.posts.find((post) => post.path.endsWith('/qa/library') && post.body.action === 'save-workflow');
    const teamSave = v.posts.find((post) => post.path.endsWith('/qa/library') && post.body.action === 'save-team');
    assert.ok(workflowSave);
    assert.ok(teamSave);
    assert.deepEqual(teamSave.body.team.roleIds, ['qa-lead', 'qa-requirement', 'qa-designer', 'qa-reviewer']);
    assert.deepEqual(teamSave.body.team.description, { zh: '用于迭代需求分析和测试设计。', en: 'For sprint requirements and test design.' });
    assert.equal(workflowSave.body.workflow.stages[0].id, 'test-strategy');
    assert.equal(workflowSave.body.workflow.source.presetId, 'release');
    assert.ok(workflowSave.body.workflow.stages.every((stage) => stage.manualReviewRequired), 'turning off preset auto flow requires review at every stage');
    assert.equal(v.posts.some((post) => post.path.endsWith('/qa/teams/hire')), false, 'saving a draft never hires its roles');
    v.hooks.runCleanups();
  });
});

test('QA team builder can display a workflow stage that cannot be JSON-cloned', async () => {
  await withRoster([], async () => {
    const badStage = { ...QA_WORKFLOW_PRESETS[0].stages[0] };
    badStage.self = badStage;
    const library = { ...QA_LIBRARY, workflowPresets: [{ ...QA_WORKFLOW_PRESETS[0], stages: [badStage, ...QA_WORKFLOW_PRESETS[0].stages.slice(1)] }] };
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    mockFetch();
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) =>
      String(url).startsWith('/__dsh_bots/qa/library') && init?.method !== 'POST'
        ? { ok: true, json: async () => library }
        : baseFetch(url, init);
    const panel = seen.slots.find((slot) => slot.options.name === 'main').component;

    try {
      let tree = await renderSettled(panel, {}, hooks);
      click(tree, 'data-dsh-bots-qa-build');
      hooks.rewind();
      tree = panel({});
      await flush();
      hooks.rewind();
      tree = panel({});
      assert.equal(findAll(tree, (node) => node.props['data-dsh-bots-qa-builder']).length, 1);
      assert.ok(findAll(tree, (node) => node.props['data-dsh-bots-qa-stage'] === 'requirement-analysis').length);
    } finally {
      hooks.runCleanups();
      globalThis.fetch = baseFetch;
    }
  });
});

test('editing a user workflow preserves its identity and preset-copy source', async () => {
  const previous = { teams: QA_LIBRARY.teams, workflows: QA_LIBRARY.workflows };
  QA_LIBRARY.teams = [{
    id: 'requirements-squad',
    name: { zh: '需求小队', en: 'Requirements Squad' },
    description: { zh: '现有团队', en: 'Existing team' },
    roleIds: ['qa-requirement'],
    workflowId: 'requirements-flow',
  }];
  QA_LIBRARY.workflows = [{
    id: 'requirements-flow',
    version: '2.3.0',
    name: { zh: '需求流程', en: 'Requirements workflow' },
    description: { zh: '源自预置流程', en: 'Copied from a preset' },
    source: { kind: 'preset-copy', presetId: 'release' },
    stages: [qaStage('requirement-analysis', 1, 'qa-requirement')],
  }];
  try {
    await withRoster([], async () => {
      const v = await mountPanel();
      click(v.tree, 'data-dsh-bots-qa-team-edit', 'requirements-squad');
      await v.rerender();
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-field'] === 'name-en')[0].props.value, 'Requirements Squad');
      const review = findAll(v.tree, (n) => n.props['data-dsh-bots-qa-review-toggle'] === 'requirement-analysis')[0];
      assert.ok(review, 'custom workflows expose per-stage review controls');
      review.props.onClick();
      await v.rerender();
      click(v.tree, 'data-dsh-bots-qa-save');
      await v.rerender(5);

      const workflow = v.posts.find((post) => post.body.action === 'save-workflow').body.workflow;
      const team = v.posts.find((post) => post.body.action === 'save-team').body.team;
      assert.equal(workflow.id, 'requirements-flow');
      assert.equal(workflow.version, '2.3.0');
      assert.deepEqual(workflow.source, { kind: 'preset-copy', presetId: 'release' });
      assert.equal(workflow.stages[0].manualReviewRequired, true);
      assert.equal(team.id, 'requirements-squad');
      assert.equal(team.workflowId, 'requirements-flow');
      assert.equal(v.posts.some((post) => post.path.endsWith('/qa/teams/hire')), false);
      v.hooks.runCleanups();
    });
  } finally {
    QA_LIBRARY.teams = previous.teams;
    QA_LIBRARY.workflows = previous.workflows;
  }
});

test('QA team builder remains in loading state until the library is available', async () => {
  await withRoster([], async () => {
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    const posts = mockFetch();
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith('/__dsh_bots/qa/library') && init?.method !== 'POST') {
        return { ok: true, json: async () => null };
      }
      return baseFetch(url, init);
    };
    try {
      const panel = seen.slots.find((slot) => slot.options.name === 'main').component;
      let tree = await renderSettled(panel, {}, hooks);
      click(tree, 'data-dsh-bots-qa-build');
      hooks.rewind();
      tree = panel({});
      await flush();
      hooks.rewind();
      tree = panel({});
      const save = findAll(tree, (node) => node.props['data-dsh-bots-qa-save'])[0];
      assert.ok(findAll(tree, (node) => node.props.role === 'dialog').length === 1);
      assert.equal(save.props.disabled, true);
      assert.match(collect(tree).join(' '), /Loading/);
      save.props.onClick();
      await flush();
      assert.equal(posts.filter((post) => post.path.endsWith('/qa/library')).length, 0, 'the save handler ignores an unavailable library');
      hooks.runCleanups();
    } finally {
      hooks.runCleanups();
      globalThis.fetch = baseFetch;
    }
  });
});

test('new QA teams can use a user workflow and keep a role after removing its stage assignment', async () => {
  const previous = { roles: QA_LIBRARY.roles, workflows: QA_LIBRARY.workflows, teams: QA_LIBRARY.teams };
  QA_LIBRARY.roles = [{
    id: 'sample-analyst',
    name: { zh: '样例分析师', en: 'Sample Analyst' },
    description: { zh: '分析需求。', en: 'Analyzes requirements.' },
    skillIds: ['testing-types/sample-analysis'],
    version: '1.0.0',
    source: 'user',
  }];
  QA_LIBRARY.workflows = [{
    id: 'custom-analysis',
    version: '1.7.0',
    name: { zh: '自定义分析', en: 'Custom analysis' },
    description: { zh: '自定义用户流程。', en: 'A user workflow.' },
    source: { kind: 'user' },
    stages: [qaStage('custom-analysis', 1, 'qa-requirement')],
  }, {
    id: 'team-custom-squad-flow',
    version: '1.0.0',
    name: { zh: '旧流程', en: 'Previous workflow' },
    description: { zh: '', en: '' },
    source: { kind: 'user' },
    stages: [qaStage('old-stage', 1, 'qa-lead')],
  }];
  QA_LIBRARY.teams = [];
  try {
    await withRoster([], async () => {
      const v = await mountPanel();
      click(v.tree, 'data-dsh-bots-qa-build');
      await v.rerender();
      for (const [name, value] of [['name-zh', '自定义小队'], ['name-en', 'Custom Squad']]) {
        findAll(v.tree, (node) => node.props['data-dsh-bots-qa-field'] === name)[0].props.onChange({ target: { value } });
      }
      findAll(v.tree, (node) => node.props['data-dsh-bots-qa-workflow'])[0].props.onChange({ target: { value: 'custom-analysis' } });
      await v.rerender();
      const assignment = () => findAll(v.tree, (node) => node.props['data-dsh-bots-qa-stage-role'] === 'custom-analysis:sample-analyst')[0];
      assert.ok(assignment());
      assignment().props.onChange();
      await v.rerender();
      assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-qa-role'] === 'sample-analyst')[0].props.checked, true);
      assignment().props.onChange();
      await v.rerender();
      assert.equal(assignment().props.checked, false, 'removing a stage assignment leaves the selected team role available');

      click(v.tree, 'data-dsh-bots-qa-save');
      await v.rerender(5);
      const workflow = v.posts.find((post) => post.body.action === 'save-workflow').body.workflow;
      const team = v.posts.find((post) => post.body.action === 'save-team').body.team;
      assert.equal(workflow.id, 'team-custom-squad-flow-2', 'a saved workflow ID collision receives a suffix');
      assert.equal(workflow.version, '1.0.0');
      assert.equal('source' in workflow, false, 'a user workflow is not labeled as a copied preset');
      assert.ok(team.roleIds.includes('sample-analyst'));
      assert.equal(v.posts.some((post) => post.path.endsWith('/qa/teams/hire')), false);
      v.hooks.runCleanups();
    });
  } finally {
    QA_LIBRARY.roles = previous.roles;
    QA_LIBRARY.workflows = previous.workflows;
    QA_LIBRARY.teams = previous.teams;
  }
});

test('QA team workflow stages can assign a user role to the team and its mapped step', async () => {
  const previousRoles = QA_LIBRARY.roles;
  QA_LIBRARY.roles = [{
    id: 'sample-analyst',
    name: { en: 'Sample Analyst', zh: '样例分析师' },
    description: { en: 'Analyzes requirements.', zh: '分析需求。' },
    skillIds: ['testing-types/sample-analysis'],
    version: '1.0.0',
    source: 'user',
  }];
  try {
    await withRoster([], async () => {
      const v = await mountPanel();
      click(v.tree, 'data-dsh-bots-qa-build');
      await v.rerender();
      const requiredRole = findAll(v.tree, (n) => n.props['data-dsh-bots-qa-stage-role'] === 'requirement-analysis:qa-requirement')[0];
      requiredRole.props.onChange();
      await v.rerender();
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-stage-role'] === 'requirement-analysis:qa-requirement')[0].props.checked, true, 'a workflow step keeps at least one assigned role');
      const assignment = findAll(v.tree, (n) => n.props['data-dsh-bots-qa-stage-role'] === 'requirement-analysis:sample-analyst')[0];
      assert.ok(assignment, 'the stage exposes user-library roles as assignment options');
      assignment.props.onChange();
      await v.rerender();
      findAll(v.tree, (n) => n.props['data-dsh-bots-qa-stage-role'] === 'requirement-analysis:sample-analyst')[0].props.onChange();
      await v.rerender();
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-stage-role'] === 'requirement-analysis:sample-analyst')[0].props.checked, false, 'an optional stage assignment can be removed');
      findAll(v.tree, (n) => n.props['data-dsh-bots-qa-stage-role'] === 'requirement-analysis:sample-analyst')[0].props.onChange();
      await v.rerender();
      const optionalRole = () => findAll(v.tree, (n) => n.props['data-dsh-bots-qa-role'] === 'sample-analyst')[0];
      assert.equal(optionalRole().props.checked, true);
      optionalRole().props.onChange();
      await v.rerender();
      assert.equal(optionalRole().props.checked, false);
      optionalRole().props.onChange();
      await v.rerender();
      assert.equal(optionalRole().props.checked, true);
      const field = (name) => findAll(v.tree, (n) => n.props['data-dsh-bots-qa-field'] === name)[0];
      field('name-zh').props.onChange({ target: { value: '需求分析团队' } });
      field('name-en').props.onChange({ target: { value: 'Requirements Analysis Team' } });
      await v.rerender();
      click(v.tree, 'data-dsh-bots-qa-save');
      await v.rerender(5);
      const workflow = v.posts.find((post) => post.body.action === 'save-workflow').body.workflow;
      const team = v.posts.find((post) => post.body.action === 'save-team').body.team;
      assert.ok(workflow.stages.find((stage) => stage.id === 'requirement-analysis').roleIds.includes('sample-analyst'));
      assert.ok(team.roleIds.includes('sample-analyst'));
      v.hooks.runCleanups();
    });
  } finally {
    QA_LIBRARY.roles = previousRoles;
  }
});

test('QA team builder can repair a workflow stage with no role mapping', async () => {
  const previous = { roles: QA_LIBRARY.roles, workflows: QA_LIBRARY.workflows, teams: QA_LIBRARY.teams };
  QA_LIBRARY.roles = [];
  QA_LIBRARY.workflows = [{
    id: 'legacy-no-role-flow',
    version: '1.0.0',
    name: { en: 'Legacy flow', zh: '旧流程' },
    description: { en: '', zh: '' },
    source: { kind: 'user' },
    stages: [{ id: 'legacy-analysis', order: 1, dependsOn: [], manualReviewRequired: false }],
  }];
  QA_LIBRARY.teams = [];
  try {
    await withRoster([], async () => {
      const v = await mountPanel();
      click(v.tree, 'data-dsh-bots-qa-build');
      await v.rerender();
      for (const [name, value] of [['name-zh', '修复流程小队'], ['name-en', 'Workflow Repair Team']]) {
        findAll(v.tree, (node) => node.props['data-dsh-bots-qa-field'] === name)[0].props.onChange({ target: { value } });
      }
      findAll(v.tree, (node) => node.props['data-dsh-bots-qa-workflow'])[0].props.onChange({ target: { value: 'legacy-no-role-flow' } });
      await v.rerender();
      assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-qa-save'])[0].props.disabled, true, 'a workflow with an unstaffed stage cannot be saved');

      const assignment = () => findAll(v.tree, (node) => node.props['data-dsh-bots-qa-stage-role'] === 'legacy-analysis:qa-reviewer')[0];
      assert.ok(assignment());
      assignment().props.onChange();
      await v.rerender();
      assert.equal(assignment().props.checked, true);
      assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-qa-save'])[0].props.disabled, false);

      click(v.tree, 'data-dsh-bots-qa-save');
      await v.rerender(5);
      const saved = v.posts.find((post) => post.path.endsWith('/qa/library') && post.body.action === 'save-workflow').body.workflow;
      assert.deepEqual(saved.stages[0].roleIds, ['qa-reviewer']);
      v.hooks.runCleanups();
    });
  } finally {
    QA_LIBRARY.roles = previous.roles;
    QA_LIBRARY.workflows = previous.workflows;
    QA_LIBRARY.teams = previous.teams;
  }
});

test('QA team builder stays disabled and its role editor handles a library with missing collections', async () => {
  const previous = { ...QA_LIBRARY };
  QA_LIBRARY.rolePresets = undefined;
  QA_LIBRARY.roles = undefined;
  QA_LIBRARY.workflowPresets = undefined;
  QA_LIBRARY.workflows = undefined;
  QA_LIBRARY.teams = undefined;
  try {
    await withRoster([], async () => {
      const v = await mountPanel();
      click(v.tree, 'data-dsh-bots-qa-build');
      await v.rerender();
      assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-qa-builder']).length, 1);
      assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-qa-save'])[0].props.disabled, true, 'the incomplete library has no roles or workflow to save');

      click(v.tree, 'data-dsh-bots-qa-new-role');
      await v.rerender();
      assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-qa-role-save']).length, 1, 'opening the role editor tolerates the missing roles array');
      assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-qa-role-save'])[0].props.disabled, true);
      findAll(v.tree, (node) => node.type === 'button' && collect(node).join('') === 'Cancel')[0].props.onClick();
      await v.rerender();
      assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-qa-builder']).length, 1);
      v.hooks.runCleanups();
    });
  } finally {
    Object.assign(QA_LIBRARY, previous);
  }
});

test('QA team builder blocks and repairs a workflow mapped to a role that is no longer in the library', async () => {
  const previous = { roles: QA_LIBRARY.roles, workflows: QA_LIBRARY.workflows, teams: QA_LIBRARY.teams };
  QA_LIBRARY.roles = [];
  QA_LIBRARY.workflows = [{
    id: 'removed-role-flow',
    version: '1.0.0',
    name: { en: 'Removed role flow', zh: '岗位已移除流程' },
    description: { en: '', zh: '' },
    source: { kind: 'user' },
    stages: [{ id: 'removed-role-step', order: 1, dependsOn: [], roleIds: ['removed-role'], manualReviewRequired: false }],
  }];
  QA_LIBRARY.teams = [];
  try {
    await withRoster([], async () => {
      const v = await mountPanel();
      click(v.tree, 'data-dsh-bots-qa-build');
      await v.rerender();
      for (const [name, value] of [['name-zh', '岗位修复团队'], ['name-en', 'Role Repair Team']]) {
        findAll(v.tree, (node) => node.props['data-dsh-bots-qa-field'] === name)[0].props.onChange({ target: { value } });
      }
      findAll(v.tree, (node) => node.props['data-dsh-bots-qa-workflow'])[0].props.onChange({ target: { value: 'removed-role-flow' } });
      await v.rerender();
      const save = () => findAll(v.tree, (node) => node.props['data-dsh-bots-qa-save'])[0];
      assert.equal(save().props.disabled, true, 'a stage cannot be saved with only a role id missing from the library');

      const reviewer = () => findAll(v.tree, (node) => node.props['data-dsh-bots-qa-stage-role'] === 'removed-role-step:qa-reviewer')[0];
      reviewer().props.onChange();
      await v.rerender();
      assert.equal(save().props.disabled, false);
      click(v.tree, 'data-dsh-bots-qa-save');
      await v.rerender(5);
      const workflow = v.posts.find((post) => post.body.action === 'save-workflow').body.workflow;
      assert.deepEqual(workflow.stages[0].roleIds, ['qa-reviewer'], 'repairing a stage drops the removed role id');
      v.hooks.runCleanups();
    });
  } finally {
    QA_LIBRARY.roles = previous.roles;
    QA_LIBRARY.workflows = previous.workflows;
    QA_LIBRARY.teams = previous.teams;
  }
});

test('QA team builder gives new teams and workflows unique IDs when names repeat', async () => {
  const previousTeams = QA_LIBRARY.teams;
  const previousWorkflows = QA_LIBRARY.workflows;
  QA_LIBRARY.teams = [{
    id: 'team-quality-squad',
    name: { en: 'Quality Squad', zh: '质量小队' },
    description: { en: '', zh: '' },
    roleIds: ['qa-lead', 'qa-requirement', 'qa-designer', 'qa-reviewer'],
    workflowId: 'sprint-flow',
  }];
  QA_LIBRARY.workflows = [{
    id: 'team-quality-squad-flow',
    name: { en: 'Existing workflow', zh: '已有流程' },
    description: { en: '', zh: '' },
    stages: [],
  }];
  try {
    await withRoster([], async () => {
      const v = await mountPanel();
      click(v.tree, 'data-dsh-bots-qa-build');
      await v.rerender();
      const field = (name) => findAll(v.tree, (n) => n.props['data-dsh-bots-qa-field'] === name)[0];
      field('name-zh').props.onChange({ target: { value: '质量小队' } });
      field('name-en').props.onChange({ target: { value: 'Quality Squad' } });
      await v.rerender();
      click(v.tree, 'data-dsh-bots-qa-save');
      await v.rerender(5);
      const team = v.posts.find((post) => post.body.action === 'save-team').body.team;
      const workflow = v.posts.find((post) => post.body.action === 'save-workflow').body.workflow;
      assert.equal(team.id, 'team-quality-squad-2');
      assert.equal(workflow.id, 'team-quality-squad-2-flow');
      v.hooks.runCleanups();
    });
  } finally {
    QA_LIBRARY.teams = previousTeams;
    QA_LIBRARY.workflows = previousWorkflows;
  }
});

test('QA team builder creates a fallback ID when the English name has no URL-safe characters', async () => {
  await withRoster([], async () => {
    const v = await mountPanel();
    click(v.tree, 'data-dsh-bots-qa-build');
    await v.rerender();
    findAll(v.tree, (node) => node.props['data-dsh-bots-qa-field'] === 'name-zh')[0].props.onChange({ target: { value: '符号名称团队' } });
    findAll(v.tree, (node) => node.props['data-dsh-bots-qa-field'] === 'name-en')[0].props.onChange({ target: { value: '!!!' } });
    await v.rerender();
    click(v.tree, 'data-dsh-bots-qa-save');
    await v.rerender(5);
    const team = v.posts.find((post) => post.body.action === 'save-team').body.team;
    const workflow = v.posts.find((post) => post.body.action === 'save-workflow').body.workflow;
    assert.match(team.id, /^team-qa-[a-z0-9]+$/);
    assert.equal(workflow.id, `${team.id}-flow`);
    v.hooks.runCleanups();
  });
});

test('saved QA team cards hire only after the explicit hire action', async () => {
  const previous = QA_LIBRARY.teams;
  const blueprint = { id: 'sprint-squad', name: { en: 'Sprint QA Squad', zh: '迭代测试小队' }, description: { en: 'Built for sprint reviews.', zh: '用于迭代评审。' }, roleIds: ['qa-lead', 'qa-requirement'], workflowId: 'sprint', hostTeamId: 'qa-full' };
  QA_LIBRARY.teams = [blueprint];
  try {
    await withRoster([], async () => {
      const v = await mountPanel();
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-team'] === 'sprint-squad').length, 1);
      assert.equal(v.posts.some((post) => post.path.endsWith('/qa/teams/hire')), false, 'loading the library does not hire a saved team');
      click(v.tree, 'data-dsh-bots-qa-team-edit', 'sprint-squad');
      await v.rerender();
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-builder']).length, 1);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-field'] === 'name-en')[0].props.value, 'Sprint QA Squad');
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-field'] === 'description-en')[0].props.value, 'Built for sprint reviews.');
      findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
      await v.rerender();
      click(v.tree, 'data-dsh-bots-qa-team-hire', 'sprint-squad');
      await v.rerender(4);
      assert.deepEqual(v.posts.find((post) => post.path.endsWith('/qa/teams/hire')).body, { id: 'sprint-squad', lang: 'en' });
      v.hooks.runCleanups();
    });
  } finally {
    QA_LIBRARY.teams = previous;
  }
});

test('a failed saved QA team hire keeps the blueprint available and reports the failure', async () => {
  const previous = QA_LIBRARY.teams;
  QA_LIBRARY.teams = [{ id: 'blocked-squad', name: { en: 'Blocked Squad', zh: '受阻小队' }, description: { en: '', zh: '' }, roleIds: ['qa-lead'], workflowId: 'sprint' }];
  try {
    await withRoster([], async () => {
      const v = await mountPanel();
      const baseFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        if (String(url).endsWith('/qa/teams/hire') && init?.method === 'POST') return { ok: true, json: async () => ({ ok: false }) };
        return baseFetch(url, init);
      };
      try {
        click(v.tree, 'data-dsh-bots-qa-team-hire', 'blocked-squad');
        await v.rerender(5);
        assert.match(collect(v.tree).join(' '), /Could not hire the team\./);
        assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-qa-team'] === 'blocked-squad').length, 1);
        assert.equal(v.posts.some((post) => post.path.endsWith('/qa/teams/hire')), false, 'a rejected response is not recorded as a completed hire');
      } finally {
        globalThis.fetch = baseFetch;
        v.hooks.runCleanups();
      }
    });
  } finally {
    QA_LIBRARY.teams = previous;
  }
});

test('a failed QA team hire reports network errors from the Host request', async () => {
  const previous = QA_LIBRARY.teams;
  QA_LIBRARY.teams = [{ id: 'network-squad', name: { en: 'Network Squad', zh: '网络小队' }, description: { en: '', zh: '' }, roleIds: ['qa-lead'], workflowId: 'sprint' }];
  try {
    await withRoster([], async () => {
      const v = await mountPanel();
      const baseFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        if (String(url).endsWith('/qa/teams/hire') && init?.method === 'POST') throw new Error('connection lost');
        return baseFetch(url, init);
      };
      try {
        click(v.tree, 'data-dsh-bots-qa-team-hire', 'network-squad');
        await v.rerender(5);
        assert.match(collect(v.tree).join(' '), /connection lost/);
        assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-qa-team'] === 'network-squad').length, 1);
      } finally {
        globalThis.fetch = baseFetch;
        v.hooks.runCleanups();
      }
    });
  } finally {
    QA_LIBRARY.teams = previous;
  }
});

test('QA team drafts can convert a preset into a custom flow with per-stage review', async () => {
  await withRoster([], async () => {
    const v = await mountPanel();
    click(v.tree, 'data-dsh-bots-qa-build');
    await v.rerender();
    findAll(v.tree, (n) => n.props['data-dsh-bots-qa-custom-reviews'])[0].props.onClick();
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-review-toggle'] === 'test-strategy').length, 1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-qa-review-toggle'] === 'test-strategy')[0].props.onClick();
    await v.rerender();
    const field = (name) => findAll(v.tree, (n) => n.props['data-dsh-bots-qa-field'] === name)[0];
    field('name-zh').props.onChange({ target: { value: '质量团队' } });
    field('name-en').props.onChange({ target: { value: 'Quality Squad' } });
    await v.rerender();
    click(v.tree, 'data-dsh-bots-qa-save');
    await v.rerender(5);
    const workflow = v.posts.find((post) => post.path.endsWith('/qa/library') && post.body.action === 'save-workflow')?.body.workflow;
    assert.equal(workflow.stages.find((stage) => stage.id === 'test-strategy').manualReviewRequired, true);
    assert.equal(workflow.stages.find((stage) => stage.id === 'test-cases').manualReviewRequired, false);
    v.hooks.runCleanups();
  });
});

test('QA team builder can return a custom preset review flow to preset defaults', async () => {
  await withRoster([], async () => {
    const v = await mountPanel();
    click(v.tree, 'data-dsh-bots-qa-build');
    await v.rerender();
    const customReviews = () => findAll(v.tree, (n) => n.props['data-dsh-bots-qa-custom-reviews'])[0];
    customReviews().props.onClick();
    await v.rerender();
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-review-toggle']).length > 0);
    customReviews().props.onClick();
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-review-toggle']).length, 0);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-auto-flow'])[0].props['data-on'], true);

    const field = (name) => findAll(v.tree, (n) => n.props['data-dsh-bots-qa-field'] === name)[0];
    field('name-zh').props.onChange({ target: { value: '预置评审小队' } });
    field('name-en').props.onChange({ target: { value: 'Preset Review Squad' } });
    await v.rerender();
    click(v.tree, 'data-dsh-bots-qa-save');
    await v.rerender(5);
    const workflow = v.posts.find((post) => post.body.action === 'save-workflow').body.workflow;
    assert.ok(workflow.stages.every((stage) => stage.manualReviewRequired === false));
    v.hooks.runCleanups();
  });
});

test('new user roles remain available to the next team draft after closing the current builder', async () => {
  const previousRoles = QA_LIBRARY.roles;
  const previousCatalog = { ...QA_CATALOG };
  QA_LIBRARY.roles = [];
  QA_CATALOG.status = 'not-synced';
  QA_CATALOG.items = [
    { skillId: 'testing-types/sample-role', language: 'zh', name: '样例 Skill', description: '中文说明', path: 'skills/zh/testing-types/sample-role', version: '1.0.0', contentSha256: 'a'.repeat(64), availableLanguages: ['zh', 'en'], missingLanguages: [] },
    { skillId: 'testing-types/sample-role', language: 'en', name: 'Sample Skill', description: 'English description', path: 'skills/en/testing-types/sample-role', version: '1.0.0', contentSha256: 'b'.repeat(64), availableLanguages: ['zh', 'en'], missingLanguages: [] },
  ];
  try {
    await withRoster([], async () => {
      const v = await mountPanel();
      click(v.tree, 'data-dsh-bots-qa-build');
      await v.rerender();
      click(v.tree, 'data-dsh-bots-qa-new-role');
      await v.rerender(4);
      assert.equal(v.posts.some((post) => post.path.endsWith('/qa/catalog') && post.body), false, 'opening the role editor does not sync the catalog');
      click(v.tree, 'data-dsh-bots-qa-sync');
      await v.rerender(5);
      const row = findAll(v.tree, (n) => n.props['data-dsh-bots-qa-skill'] === 'testing-types/sample-role')[0];
      const skillToggle = findAll(row, (n) => n.type === 'input')[0];
      skillToggle.props.onChange();
      await v.rerender();
      assert.equal(findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-skill'] === 'testing-types/sample-role')[0], (n) => n.type === 'input')[0].props.checked, true);
      findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-skill'] === 'testing-types/sample-role')[0], (n) => n.type === 'input')[0].props.onChange();
      await v.rerender();
      assert.equal(findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-skill'] === 'testing-types/sample-role')[0], (n) => n.type === 'input')[0].props.checked, false);
      findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-skill'] === 'testing-types/sample-role')[0], (n) => n.type === 'input')[0].props.onChange();
      for (const [name, value] of [['name-zh', '样例分析师'], ['name-en', 'Sample Analyst']]) {
        findAll(v.tree, (n) => n.props['data-dsh-bots-qa-role-field'] === name)[0].props.onChange({ target: { value } });
      }
      for (const [name, value] of [['description-zh', '分析业务规则。'], ['description-en', 'Analyzes business rules.']]) {
        findAll(v.tree, (n) => n.props['data-dsh-bots-qa-role-field'] === name)[0].props.onChange({ target: { value } });
      }
      await v.rerender();
      click(v.tree, 'data-dsh-bots-qa-role-save');
      await v.rerender(5);
      assert.equal(QA_LIBRARY.roles[0].id, 'sample-analyst');
      const cancel = findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0];
      cancel.props.onClick();
      await v.rerender();
      click(v.tree, 'data-dsh-bots-qa-build');
      await v.rerender();
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-role-card'] === 'sample-analyst').length, 1);
      assert.equal(v.posts.some((post) => post.path.endsWith('/qa/teams/hire')), false);
      v.hooks.runCleanups();
    });
  } finally {
    QA_LIBRARY.roles = previousRoles;
    QA_CATALOG.status = previousCatalog.status;
    QA_CATALOG.items = previousCatalog.items;
  }
});

test('QA role editor reports a catalog sync failure and lets the user retry', async () => {
  const previousCatalog = { ...QA_CATALOG };
  QA_CATALOG.status = 'not-synced';
  QA_CATALOG.items = [];
  try {
    await withRoster([], async () => {
      const v = await mountPanel();
      click(v.tree, 'data-dsh-bots-qa-build');
      await v.rerender();
      click(v.tree, 'data-dsh-bots-qa-new-role');
      await v.rerender(4);
      const baseFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        if (String(url).endsWith('/qa/catalog') && init?.method === 'POST') {
          v.posts.push({ path: String(url), body: JSON.parse(init.body) });
          return { ok: false, status: 503, json: async () => ({}) };
        }
        return baseFetch(url, init);
      };
      try {
        click(v.tree, 'data-dsh-bots-qa-sync');
        await v.rerender(5);
        assert.match(collect(v.tree).join(' '), /HTTP 503/);
        assert.equal(QA_CATALOG.status, 'not-synced');
        assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-sync'])[0].props.disabled, false);
        assert.equal(v.posts.filter((post) => post.path.endsWith('/qa/catalog')).length, 1);
      } finally {
        globalThis.fetch = baseFetch;
        v.hooks.runCleanups();
      }
    });
  } finally {
    QA_CATALOG.status = previousCatalog.status;
    QA_CATALOG.items = previousCatalog.items;
  }
});

test('QA role editor follows catalog pages and falls back to a translated Skill entry', async () => {
  const previousCatalog = { ...QA_CATALOG };
  QA_CATALOG.status = 'not-synced';
  QA_CATALOG.items = [];
  const entry = (skillId, language, name, description) => ({
    skillId, language, name, description, path: `skills/${language}/${skillId}`, version: '1.0.0',
    contentSha256: 'a'.repeat(64), availableLanguages: [language], missingLanguages: [],
  });
  const pages = [
    { status: 'synced', items: [entry('testing-types/zh-only', 'zh', '中文专用岗位', '')], nextCursor: 'page 2' },
    { status: 'synced', items: [entry('testing-types/english-role', 'en', 'English role', 'An English role.')], nextCursor: null },
  ];
  try {
    await withRoster([], async () => {
      const v = await mountPanel();
      const baseFetch = globalThis.fetch;
      const catalogRequests = [];
      globalThis.fetch = async (url, init) => {
        const path = String(url);
        if (init?.method !== 'POST' && path.includes('/qa/catalog?limit=200')) {
          catalogRequests.push(path);
          return { ok: true, json: async () => pages[path.includes('cursor=') ? 1 : 0] };
        }
        return baseFetch(url, init);
      };
      try {
        click(v.tree, 'data-dsh-bots-qa-build');
        await v.rerender();
        click(v.tree, 'data-dsh-bots-qa-new-role');
        await v.rerender(5);
        assert.equal(catalogRequests.length, 2);
        assert.match(catalogRequests[1], /cursor=page%202/);
        assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-skill']).length, 2);
        assert.match(collect(v.tree).join(' '), /中文专用岗位/);

        const search = () => findAll(v.tree, (n) => n.props['data-dsh-bots-qa-skill-search'])[0];
        search().props.onChange({ target: { value: 'English role' } });
        await v.rerender();
        assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-skill']).map((n) => n.props['data-dsh-bots-qa-skill']), ['testing-types/english-role']);
      } finally {
        globalThis.fetch = baseFetch;
        v.hooks.runCleanups();
      }
    });
  } finally {
    QA_CATALOG.status = previousCatalog.status;
    QA_CATALOG.items = previousCatalog.items;
  }
});

test('QA team draft save failures keep the draft open and retryable', async () => {
  await withRoster([], async () => {
    const v = await mountPanel();
    click(v.tree, 'data-dsh-bots-qa-build');
    await v.rerender();
    const field = (name) => findAll(v.tree, (n) => n.props['data-dsh-bots-qa-field'] === name)[0];
    field('name-zh').props.onChange({ target: { value: '重试小队' } });
    field('name-en').props.onChange({ target: { value: 'Retry Squad' } });
    await v.rerender();

    const baseFetch = globalThis.fetch;
    const failures = ['save-workflow', 'save-team'];
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/qa/library') && init?.method === 'POST') {
        const body = JSON.parse(init.body);
        if (body.action === failures[0]) {
          failures.shift();
          v.posts.push({ path: String(url), body });
          return { ok: false, status: 503, json: async () => ({}) };
        }
      }
      return baseFetch(url, init);
    };
    try {
      click(v.tree, 'data-dsh-bots-qa-save');
      await v.rerender(5);
      assert.match(collect(v.tree).join(' '), /HTTP 503/);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-builder']).length, 1);

      click(v.tree, 'data-dsh-bots-qa-save');
      await v.rerender(5);
      assert.match(collect(v.tree).join(' '), /HTTP 503/);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-builder']).length, 1);

      click(v.tree, 'data-dsh-bots-qa-save');
      await v.rerender(5);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-builder']).length, 0);
      assert.equal(v.posts.some((post) => post.path.endsWith('/qa/teams/hire')), false);
    } finally {
      globalThis.fetch = baseFetch;
      v.hooks.runCleanups();
    }
  });
});

test('QA team draft rejects unsuccessful save payloads before closing the builder', async () => {
  await withRoster([], async () => {
    const v = await mountPanel();
    click(v.tree, 'data-dsh-bots-qa-build');
    await v.rerender();
    for (const [name, value] of [['name-zh', '回退小队'], ['name-en', 'Fallback Squad']]) {
      findAll(v.tree, (n) => n.props['data-dsh-bots-qa-field'] === name)[0].props.onChange({ target: { value } });
    }
    await v.rerender();

    const baseFetch = globalThis.fetch;
    const failures = [
      { action: 'save-workflow', response: { ok: false } },
      { action: 'save-team', response: { ok: false } },
      { action: 'save-team', response: { ok: true, team: null } },
    ];
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/qa/library') && init?.method === 'POST') {
        const body = JSON.parse(init.body);
        if (failures[0]?.action === body.action) {
          const [{ response }] = failures.splice(0, 1);
          v.posts.push({ path: String(url), body });
          return { ok: true, json: async () => response };
        }
      }
      return baseFetch(url, init);
    };
    try {
      for (let i = 0; i < 3; i += 1) {
        click(v.tree, 'data-dsh-bots-qa-save');
        await v.rerender(5);
        assert.match(collect(v.tree).join(' '), /Could not save\./);
        assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-builder']).length, 1);
      }
      click(v.tree, 'data-dsh-bots-qa-save');
      await v.rerender(5);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-qa-builder']).length, 0);
      assert.equal(failures.length, 0);
      v.hooks.runCleanups();
    } finally {
      globalThis.fetch = baseFetch;
      v.hooks.runCleanups();
    }
  });
});

test('teams: an (almost) empty roster shows the hero with team cards; details show skill chips and timing', async () => {
  await withRoster([BOTS[0]], async () => {
    const v = await mountPanel();
    let text = collect(v.tree).join(' ');
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-teams'] === 'hero').length === 1);
    assert.match(text, /Build your bot team/);
    assert.match(text, /One-person company/);
    assert.match(text, /2 bots · 3 skills · 2 scheduled tasks/);
    assert.match(text, /Growth & content/);
    // A team has no lead: no member wears the crown.
    assert.equal(findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-team'] === 'opc')[0], (n) => n.props.title === 'Dispatcher').length, 0);
    findAll(v.tree, (n) => n.props['data-dsh-bots-team-detail'] === 'opc')[0].props.onClick();
    await v.rerender(1);
    text = collect(v.tree).join(' ');
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-team-modal'] === 'opc').length === 1);
    // The dispatcher you have hands out the work and takes the routine.
    const desk = findAll(v.tree, (n) => n.props['data-dsh-bots-team-desk'] === 'bot-a')[0];
    assert.match(collect(desk).join(' '), /Ada .*Your dispatcher hands out this team's work.*Morning brief/);
    assert.match(text, /Weekdays 09:00/);
    assert.match(text, /Every Fri 17:30/);
    const morning = findAll(v.tree, (n) => n.props['data-dsh-bots-team-skill'] === 'morning')[0];
    assert.equal(morning.props['data-available'], false);
    assert.match(morning.props.title, /will be skipped/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-team-skill'] === 'webapp-testing')[0].props['data-source'], 'import');
    assert.match(text, /keys are filled in later/);
    findAll(findAll(v.tree, (n) => n.props.role === 'dialog')[0], (n) => n.type === 'button' && n.props.title === 'Close')[0].props.onClick();
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-team-modal'] === 'opc').length, 0, 'the team details modal can be closed');
    findAll(v.tree, (n) => n.props['data-dsh-bots-team-detail'] === 'opc')[0].props.onClick();
    await v.rerender(1);
    click(v.tree, 'data-dsh-bots-hire-modal', 'opc');
    await v.rerender(5);
    assert.ok(v.posts.some((post) => post.path.endsWith('/teams/hire')));
    click(v.tree, 'data-dsh-bots-later');
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-team-modal'] === 'opc').length, 0);
    v.hooks.runCleanups();
  });
});

test('teams: hiring posts {id, lang}, shows the result, and the kickoff goes to the dispatcher', async () => {
  await withRoster([{ ...BOTS[0], skills: [] }], async () => {
    const v = await mountPanel();
    findAll(v.tree, (n) => n.props['data-dsh-bots-hire'] === 'opc')[0].props.onClick();
    await v.rerender(3);
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/teams/hire')).body, { id: 'opc', lang: 'en' });
    const text = collect(v.tree).join(' ');
    assert.match(text, /One-person company is ready/);
    assert.match(text, /Hi, introduce the team\./);
    assert.match(text, /Tavily Search/); // Bob's app needs a key
    assert.match(text, /Skipped 1 items/);
    const kick = findAll(v.tree, (n) => n.props['data-dsh-bots-kickoff'] === 'bot-a')[0];
    assert.match(collect(kick).join(' '), /Send the kickoff to Ada/);
    kick.props.onClick();
    await v.rerender(2);
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/send')).body, { to: 'bot-a', text: 'Hi, introduce the team.' });
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-detail'] === 'bot-a').length === 1);
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-tab'] === 'chat' && n.props['data-active'] === true).length === 1);
    v.hooks.runCleanups();
  });
});

test('a failed team hire shows the Harness error and can be retried', async () => {
  const v = await mountPanel();
  const baseFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/teams/hire')) {
      v.posts.push({ path: String(url), body: JSON.parse(init.body) });
      attempts += 1;
      return { ok: true, json: async () => attempts === 1 ? { ok: false, reason: 'Harness could not create this team' } : { ok: true, team: 'opc', dispatcherId: 'bot-a', bots: [BOTS[1]] } };
    }
    return baseFetch(url, init);
  };
  try {
    click(v.tree, 'data-dsh-bots-teams-entry');
    await v.rerender(1);
    click(v.tree, 'data-dsh-bots-hire', 'opc');
    await v.rerender(1);
    click(v.tree, 'data-dsh-bots-hire-go');
    await v.rerender(3);
    assert.match(collect(v.tree).join(' '), /Harness could not create this team/);
    findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Try again')[0].props.onClick();
    await v.rerender(3);
    assert.equal(attempts, 2);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-hired']).length, 1);
  } finally {
    v.hooks.runCleanups();
    globalThis.fetch = baseFetch;
  }
});

test('teams: with a roster, the template list asks nothing about the dispatcher: the team joins the one you have', async () => {
  const v = await mountPanel();
  findAll(v.tree, (n) => n.props['data-dsh-bots-teams-entry'])[0].props.onClick();
  await v.rerender(1);
  assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-teams'] === 'list').length === 1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-hire'] === 'opc')[0].props.onClick();
  await v.rerender(1);
  assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-hire-go']).length === 1, 'a roster confirms first');
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-hire-primary']).length, 0);
  findAll(v.tree, (n) => n.props['data-dsh-bots-hire-go'])[0].props.onClick();
  await v.rerender(3);
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/teams/hire')).body, { id: 'opc', lang: 'en' });
  findAll(findAll(v.tree, (n) => n.props.role === 'dialog')[0], (n) => n.type === 'button' && n.props.title === 'Close')[0].props.onClick();
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-detail'] === 'bot-a').length, 1, 'closing the hiring result opens the dispatcher');
  // Rail groups by team once a bot has one.
  v.hooks.runCleanups();
  await withRoster([{ ...BOTS[0], team: 'opc' }, { ...BOTS[1], team: 'opc' }, BOTS[2]], async () => {
    const w = await mountPanel();
    const groups = findAll(w.tree, (n) => n.props['data-dsh-bots-group']).map((n) => n.props['data-dsh-bots-group']);
    // The dispatcher sits on its own on top, even when it was hired with a team.
    assert.deepEqual(groups, ['desk', 'opc', 'other']);
    assert.match(collect(w.tree).join(' '), /One-person company/);
    w.hooks.runCleanups();
  });
});

test('a busy team hire ignores modal close until creation settles', async () => {
  const v = await mountPanel();
  const baseFetch = globalThis.fetch;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/teams/hire')) {
      v.posts.push({ path: String(url), body: JSON.parse(init.body) });
      await pending;
      return { ok: true, json: async () => ({ ok: true, team: 'opc', dispatcherId: 'bot-a', bots: [BOTS[1]] }) };
    }
    return baseFetch(url, init);
  };
  try {
    click(v.tree, 'data-dsh-bots-teams-entry');
    await v.rerender(1);
    click(v.tree, 'data-dsh-bots-hire', 'opc');
    await v.rerender(1);
    click(v.tree, 'data-dsh-bots-hire-go');
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-hiring']).length, 1);
    findAll(findAll(v.tree, (n) => n.props.role === 'dialog')[0], (n) => n.type === 'button' && n.props.title === 'Close')[0].props.onClick();
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-hiring']).length, 1, 'the busy dialog stays open while the hire request is pending');
    release();
    await v.rerender(3);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-hired']).length, 1);
  } finally {
    v.hooks.runCleanups();
    globalThis.fetch = baseFetch;
  }
});

test('a hired team can open a member app to fill a missing key', async () => {
  await withRoster([BOTS[0], BOTS[1]], async () => {
    const v = await mountPanel();
    click(v.tree, 'data-dsh-bots-teams-entry');
    await v.rerender(1);
    click(v.tree, 'data-dsh-bots-hire', 'opc');
    await v.rerender(1);
    click(v.tree, 'data-dsh-bots-hire-go');
    await v.rerender(3);
    click(v.tree, 'data-dsh-bots-fill-key', 'bot-b');
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-detail'] === 'bot-b').length, 1);
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-tab'] === 'apps' && n.props['data-active']).length > 0);
    v.hooks.runCleanups();
  });
});

test('0.16.1: a team folds to one line in the rail (its faces, who is at work, its questions); the bot you have open stays; this browser remembers', async () => {
  const kept = new Map();
  const shim = { getItem: (k) => (kept.has(k) ? kept.get(k) : null), setItem: (k, v) => kept.set(k, String(v)) };
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: shim, configurable: true, writable: true });
  const dee = { ...BOTS[2], id: 'bot-d', name: 'Dee', handle: 'dee', team: 'squad', asking: 2 };
  try {
    await withRoster([BOTS[0], { ...BOTS[1], team: 'opc' }, { ...BOTS[2], team: 'opc' }, dee], async () => {
      const v = await mountPanel();
      const rowIds = () => findAll(v.tree, (n) => n.props['data-dsh-bots-row']).map((n) => n.props['data-dsh-bots-row']);
      assert.deepEqual(rowIds(), ['bot-a', 'bot-b', 'bot-c', 'bot-d']);
      // The dispatcher's group has no fold.
      assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-group-toggle']).map((n) => n.props['data-dsh-bots-group-toggle']), ['opc', 'squad']);
      // Open Bob, then fold his team: he stays in sight, the rest of it folds into faces.
      click(v.tree, 'data-dsh-bots-row', 'bot-b');
      await v.rerender();
      click(v.tree, 'data-dsh-bots-group-toggle', 'opc');
      await v.rerender();
      assert.deepEqual(rowIds(), ['bot-a', 'bot-b', 'bot-d']);
      const opc = findAll(v.tree, (n) => n.props['data-dsh-bots-group'] === 'opc')[0];
      assert.equal(opc.props['data-folded'], true);
      assert.equal(findAll(opc, (n) => n.props['data-dsh-bots-group-faces'])[0].props['data-dsh-bots-group-faces'], 2);
      assert.equal(findAll(opc, (n) => n.props['aria-expanded'] === false).length, 1);
      // A folded team's questions show on its header.
      click(v.tree, 'data-dsh-bots-group-toggle', 'squad');
      await v.rerender();
      assert.deepEqual(rowIds(), ['bot-a', 'bot-b']);
      const [badge] = findAll(v.tree, (n) => n.props['data-dsh-bots-group-asking'] !== undefined);
      assert.equal(badge.props['data-dsh-bots-group-asking'], 2);
      assert.deepEqual(JSON.parse(kept.get('dsh-bots:rail-folded')), ['opc', 'squad']);
      v.hooks.runCleanups();
      // Opened again, the panel keeps both folded; unfolding one brings its rows back.
      const w = await mountPanel();
      assert.deepEqual(findAll(w.tree, (n) => n.props['data-folded']).map((n) => n.props['data-dsh-bots-group']), ['opc', 'squad']);
      click(w.tree, 'data-dsh-bots-group-toggle', 'squad');
      await w.rerender();
      assert.ok(findAll(w.tree, (n) => n.props['data-dsh-bots-row'] === 'bot-d').length === 1);
      assert.deepEqual(JSON.parse(kept.get('dsh-bots:rail-folded')), ['opc']);
      w.hooks.runCleanups();
    });
  } finally {
    if (before) Object.defineProperty(globalThis, 'localStorage', before);
    else delete globalThis.localStorage;
  }
});

test('the rail summarizes folded teams larger than five members', async () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const savedTaskActivity = STATE.taskActivity;
  const saved = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (key) => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, String(value)) },
  });
  const teammates = [
    { ...BOTS[1], name: '', team: 'opc', status: 'running', asking: 1 },
    ...Array.from({ length: 6 }, (_, index) => ({
      ...BOTS[2],
      id: `folded-${index}`,
      name: `QA ${index}`,
      handle: `qa-${index}`,
      team: 'opc',
      status: index < 2 ? 'idle' : 'running',
      asking: 1,
    })),
  ];
  STATE.taskActivity = {
    'folded-task': { botId: 'folded-0', title: 'Verify the folded team', kind: 'tool', tool: 'bash', detail: 'Running tests', stepAt: Date.now() },
  };
  try {
    await withRoster([...teammates, BOTS[0]], async () => {
      const v = await mountPanel();
      try {
        click(v.tree, 'data-dsh-bots-row', 'bot-b');
        await v.rerender(1);
        const working = findAll(v.tree, (node) => node.props['data-dsh-bots-row'] === 'folded-0')[0];
        assert.equal(findAll(working, (node) => node.props['data-dsh-bots-row-live'] === 'task').length, 1, 'a task keeps an idle Bot visible as working');
        const idle = findAll(v.tree, (node) => node.props['data-dsh-bots-row'] === 'folded-1')[0];
        assert.equal(findAll(idle, (node) => node.props['data-dsh-bots-row-live']).length, 0, 'an idle Bot without a task shows its ordinary profile line');
        click(v.tree, 'data-dsh-bots-group-toggle', 'opc');
        await v.rerender(1);
        const team = findAll(v.tree, (node) => node.props['data-dsh-bots-group'] === 'opc')[0];
        assert.ok(team);
        assert.equal(findAll(team, (node) => node.props['data-dsh-bots-group-faces'] === 7).length, 1);
        assert.ok(collect(team).join(' ').includes('+2'), 'the folded header summarizes faces beyond the first five');
        assert.equal(findAll(team, (node) => node.props['data-dsh-bots-group-busy'])[0].props['data-dsh-bots-group-busy'], 6);
        assert.equal(findAll(team, (node) => node.props['data-dsh-bots-group-asking'])[0].props['data-dsh-bots-group-asking'], 6);
        assert.equal(findAll(team, (node) => node.props.title === '@bob').length, 1, 'a member with no name uses its handle for the folded face');
        assert.equal(findAll(team, (node) => node.props['data-dsh-bots-row'] === 'bot-b').length, 1, 'the selected bot remains visible when its team is folded');
      } finally {
        v.hooks.runCleanups();
      }
    });
  } finally {
    if (savedTaskActivity === undefined) delete STATE.taskActivity;
    else STATE.taskActivity = savedTaskActivity;
    if (before) Object.defineProperty(globalThis, 'localStorage', before);
    else delete globalThis.localStorage;
  }
});

test('rail team folding stays usable when browser storage is blocked', async () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() { throw new Error('storage is blocked'); },
  });
  try {
    await withRoster([BOTS[0], { ...BOTS[1], team: 'opc' }, { ...BOTS[2], team: 'opc' }], async () => {
      const v = await mountPanel();
      click(v.tree, 'data-dsh-bots-group-toggle', 'opc');
      await v.rerender();
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-group'] === 'opc')[0].props['data-folded'], true);
      v.hooks.runCleanups();
    });
  } finally {
    if (before) Object.defineProperty(globalThis, 'localStorage', before);
    else delete globalThis.localStorage;
  }
});

test('0.17: teams of your own — the rail shows them in their colour with an edit button, the New menu makes one, the gallery lists them, one of yours is deleted', async () => {
  const savedTeams = STATE.teams;
  STATE.teams = [
    { id: 'opc', name: { en: 'Amazon US', zh: 'Amazon US' }, tagline: { en: 'Runs the store', zh: 'Runs the store' }, color: '#10b981', template: 'opc', renamed: true, members: ['bot-b'], lead: null },
    { id: 'supply', name: { en: 'Supply', zh: 'Supply' }, tagline: { en: '', zh: '' }, color: '#64748b', custom: true, members: [], lead: null },
    { id: 'legacy', name: { en: '', zh: '' }, tagline: { en: '', zh: '' }, color: '', custom: true, members: ['deleted-bot'], lead: null },
  ];
  try {
    await withRoster([BOTS[0], { ...BOTS[1], team: 'opc' }, BOTS[2]], async () => {
      const v = await mountPanel();
      // The rail: your name over the template's, its colour, and a team of yours with no bots yet.
      assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-group']).map((n) => n.props['data-dsh-bots-group']), ['desk', 'opc', 'supply', 'legacy', 'other']);
      const text = collect(v.tree).join(' ');
      assert.match(text, /Amazon US/);
      assert.doesNotMatch(text, /One-person company/);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-group-color'] === '#10b981').length, 1);
      // Renamed from the rail; a hired team has no Delete.
      click(v.tree, 'data-dsh-bots-team-edit', 'opc');
      await v.rerender();
      const nameField = () => findAll(v.tree, (n) => n.props['data-dsh-bots-field'] === 'team-name')[0];
      assert.equal(nameField().props.value, 'Amazon US');
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-team-delete']).length, 0);
      nameField().props.onChange({ target: { value: 'Amazon US store' } });
      await v.rerender();
      click(v.tree, 'data-dsh-bots-team-save', 'opc');
      await v.rerender();
      assert.deepEqual(v.posts.find((p) => p.path.endsWith('/teams/update')).body, { id: 'opc', name: 'Amazon US store', tagline: 'Runs the store', color: '#10b981' });
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-team-save']).length, 0, 'closed once saved');
      // A new team from the New menu: its name, a bot in it, and that bot as its lead.
      click(v.tree, 'data-dsh-bots-new');
      await v.rerender();
      findAll(v.tree, (n) => n.props.role === 'menuitem' && collect(n).join(' ').includes('New team'))[0].props.onClick();
      await v.rerender();
      nameField().props.onChange({ target: { value: 'Supply chain' } });
      await v.rerender();
      findAll(v.tree, (n) => n.props['data-dsh-bots-field'] === 'team-tagline')[0].props.onChange({ target: { value: 'A focused release QA team' } });
      await v.rerender();
      assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-team-member']).map((n) => n.props['data-dsh-bots-team-member']), ['bot-b', 'bot-c'], 'never the dispatcher');
      findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-team-member'] === 'bot-c')[0], (n) => n.props.type === 'checkbox')[0].props.onChange();
      await v.rerender();
      findAll(v.tree, (n) => n.props['data-dsh-bots-team-lead'])[0].props.onChange({ target: { value: 'bot-c' } });
      click(v.tree, 'data-dsh-bots-team-color', '#ef4444');
      await v.rerender();
      click(v.tree, 'data-dsh-bots-team-save', 'new');
      await v.rerender();
      assert.deepEqual(v.posts.find((p) => p.path.endsWith('/teams/create')).body, { name: 'Supply chain', tagline: 'A focused release QA team', color: '#ef4444', members: ['bot-c'], lead: 'bot-c' });
      // The gallery lists your teams above the templates; one of yours is deleted after a confirmation.
      click(v.tree, 'data-dsh-bots-teams-entry');
      await v.rerender();
      assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-your-team']).map((n) => n.props['data-dsh-bots-your-team']), ['opc', 'supply', 'legacy']);
      const legacy = findAll(v.tree, (n) => n.props['data-dsh-bots-your-team'] === 'legacy')[0];
      assert.match(collect(legacy).join(' '), /legacy.*0 bots/);
      click(v.tree, 'data-dsh-bots-team-new');
      await v.rerender(1);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-team-save'] === 'new').length, 1, 'the team gallery can open the team editor');
      findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
      await v.rerender(1);
      click(v.tree, 'data-dsh-bots-your-team-edit', 'supply');
      await v.rerender();
      click(v.tree, 'data-dsh-bots-team-delete', 'supply');
      await v.rerender();
      confirmButton(v.tree).props.onClick();
      await v.rerender();
      assert.deepEqual(v.posts.find((p) => p.path.endsWith('/teams/delete')).body, { id: 'supply' });
      v.hooks.runCleanups();
    });
  } finally {
    STATE.teams = savedTeams;
  }
});

test('a custom team editor labels a roster member by handle when its display name is empty', async () => {
  const nameless = { id: 'bot-nameless', name: '', handle: 'qa-worker', role: 'bot', avatar: { kind: 'initials', color: '#10b981' }, skills: [], apps: [], tools: { deny: [] }, model: null, sessionId: null, status: 'offline' };
  await withRoster([BOTS[0], nameless], async () => {
    const v = await mountPanel();
    click(v.tree, 'data-dsh-bots-teams-entry');
    await v.rerender(1);
    click(v.tree, 'data-dsh-bots-team-new');
    await v.rerender(1);
    const member = findAll(v.tree, (node) => node.props['data-dsh-bots-team-member'] === nameless.id)[0];
    assert.match(collect(member).join(' '), /@qa-worker/);
    findAll(member, (node) => node.props.type === 'checkbox')[0].props.onChange();
    await v.rerender(1);
    const lead = findAll(v.tree, (node) => node.props['data-dsh-bots-team-lead'])[0];
    assert.ok(lead);
    assert.match(collect(lead).join(' '), /@qa-worker/);
    v.hooks.runCleanups();
  });
});

test('0.16.1: the rail\'s views are one-line tiles, two to a line, with their words as tooltips', async () => {
  await withTaskState({ state: { attention: ATTENTION, needs: { waiting: 0, working: 2 } }, ...TASK_COUNTS }, async () => {
    const v = await mountPanel();
    const nav = findAll(v.tree, (n) => n.props['data-dsh-bots-nav'])[0];
    assert.equal(nav.props.style.gridTemplateColumns, 'repeat(2, minmax(0, 1fr))');
    const tiles = findAll(nav, (n) => n.type === 'button');
    assert.deepEqual(tiles.map((n) => collect(n).join(' ').split(' ')[0]), ['Requests', 'Tasks', 'Activity', 'Usage', 'Memory', 'Hire']);
    // Under way, not waiting for you: a plain count, no red badge.
    const requests = tiles[0];
    assert.equal(findAll(requests, (n) => n.props['data-dsh-bots-needs-badge'] !== undefined).length, 0);
    assert.equal(findAll(requests, (n) => n.props['data-dsh-bots-nav-count'])[0].props['data-dsh-bots-nav-count'], 2);
    assert.equal(requests.props.title, 'Requests · 2 in progress');
    v.hooks.runCleanups();
  });
});

test('0.16: a new bot joins a hired team; on its Profile it moves, and the lead switch follows the team chosen', async () => {
  await withRoster([BOTS[0], { ...BOTS[1], team: 'opc', lead: true }, BOTS[2]], async () => {
    const w = await mountPanel();
    findAll(w.tree, (n) => n.props['data-dsh-bots-new'])[0].props.onClick();
    await w.rerender(1);
    findAll(w.tree, (n) => n.props.role === 'menuitem')[0].props.onClick();
    await w.rerender(2);
    const pick = findAll(w.tree, (n) => n.props['data-dsh-bots-new-team'])[0];
    assert.deepEqual(findAll(pick, (n) => n.type === 'option').map((o) => [o.props.value, collect(o).join('')]), [['', 'No team'], ['opc', 'One-person company']]);
    findAll(w.tree, (n) => n.props['data-dsh-bots-field'] === 'new-name')[0].props.onChange({ target: { value: 'Pulse' } });
    await w.rerender(1);
    findAll(w.tree, (n) => n.props['data-dsh-bots-new-team'])[0].props.onChange({ target: { value: 'opc' } });
    await w.rerender(1);
    findAll(w.tree, (n) => n.props['data-dsh-bots-create'])[0].props.onClick();
    await flush();
    assert.equal(w.posts.find((p) => p.path.endsWith('/save')).body.bot.team, 'opc');
    w.hooks.runCleanups();

    // A bot of no team joins one on its Profile; Bob, its lead, moves out and no longer leads.
    let v = await openTab('profile', 'bot-c');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-lead']).length, 0);
    findAll(v.tree, (n) => n.props['data-dsh-bots-team-select'])[0].props.onChange({ target: { value: 'opc' } });
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-lead'] === 'opc').length, 1);
    assert.match(collect(v.tree).join(' '), /Bob leads One-person company now/);
    findAll(v.tree, (n) => n.props['data-dsh-bots-lead-switch'])[0].props.onClick({ stopPropagation() {} });
    await v.rerender(1);
    assert.match(collect(v.tree).join(' '), /dispatcher hands One-person company/);
    findAll(v.tree, (n) => n.props['data-dsh-bots-lead-switch'])[0].props.onClick({ stopPropagation() {} });
    await v.rerender(1);
    assert.match(collect(v.tree).join(' '), /Bob leads One-person company now/);
    findAll(v.tree, (n) => n.props['data-dsh-bots-save'])[0].props.onClick();
    await flush();
    assert.deepEqual([v.posts.find((p) => p.path.endsWith('/save')).body.bot.team, v.posts.find((p) => p.path.endsWith('/save')).body.bot.lead], ['opc', false]);
    v.hooks.runCleanups();
    v = await openTab('profile', 'bot-b');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-team-select'])[0].props.value, 'opc');
    findAll(v.tree, (n) => n.props['data-dsh-bots-team-select'])[0].props.onChange({ target: { value: '' } });
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-lead']).length, 0);
    findAll(v.tree, (n) => n.props['data-dsh-bots-save'])[0].props.onClick();
    await flush();
    const body = v.posts.find((p) => p.path.endsWith('/save')).body.bot;
    assert.deepEqual([body.team, 'lead' in body], ['', false]);
    v.hooks.runCleanups();
    // The dispatcher has no team to pick.
    v = await openTab('profile', 'bot-a');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-team-select']).length, 0);
    v.hooks.runCleanups();
  });
});

test('skills: the Harness picker adds dsh skills by name; the GitHub picker imports items', async () => {
  let v = await openTab('skills', 'bot-a');
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-harness'])[0].props.onClick();
  await v.rerender(1);
  findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-harness-skill']).length, 0, 'cancel closes the Harness picker without adding a skill');
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-harness'])[0].props.onClick();
  await v.rerender(3);
  const weekly = findAll(v.tree, (n) => n.props['data-dsh-bots-harness-skill'] === 'weekly')[0];
  assert.equal(findAll(weekly, (n) => n.type === 'input')[0].props.disabled, true); // already added
  findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-harness-skill'] === 'deep-research')[0], (n) => n.type === 'input')[0].props.onChange();
  await v.rerender(1);
  findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-harness-skill'] === 'xlsx')[0], (n) => n.type === 'input')[0].props.onChange();
  await v.rerender(1);
  const add = findAll(v.tree, (n) => n.props['data-dsh-bots-harness-add'])[0];
  assert.match(collect(add).join(' '), /Add 2/);
  add.props.onClick();
  await flush();
  const saved = v.posts.find((p) => p.path.endsWith('/save')).body.bot;
  assert.equal(saved.id, 'bot-a');
  assert.deepEqual(saved.skills.slice(1), [
    { name: 'deep-research', source: 'dsh', enabled: true, description: 'Research a topic.' },
    { name: 'xlsx', source: 'dsh', enabled: true, description: 'Spreadsheets.' },
  ]);
  assert.equal(saved.skills[0].name, 'weekly');
  v.hooks.runCleanups();

  v = await openTab('skills', 'bot-b');
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-github'])[0].props.onClick();
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-skill-source-card'] === 'anthropics')[0].props.onClick();
  await v.rerender(3);
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/skills/github')).body, { repo: 'anthropics/skills/skills' });
  assert.match(collect(v.tree).join(' '), /mcp-builder/);
  findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-github-skill'] === 'skills/mcp-builder')[0], (n) => n.type === 'input')[0].props.onChange();
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-github-import'])[0].props.onClick();
  await flush();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/skills/import')).body, { botId: 'bot-b', items: [{ repo: 'anthropics/skills', ref: 'main', path: 'skills/mcp-builder' }] });
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-github'])[0].props.onClick();
  await v.rerender(1);
  findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-github-list']).length, 0, 'cancel closes the GitHub picker');
  v.hooks.runCleanups();
});

test('GitHub skill picker supports typed repository search, select all, and failed imports', async () => {
  const v = await openTab('skills', 'bot-b');
  const baseFetch = globalThis.fetch;
  let browseResult = { ok: false, reason: 'repository not found' };
  const importResult = { ok: true, added: [], updated: [], skipped: [], failed: [{ spec: { path: 'skills/mcp-builder' }, reason: 'access denied' }] };
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    const response = await baseFetch(url, init);
    if (path.endsWith('/skills/github')) return { ok: true, json: async () => browseResult };
    if (path.endsWith('/skills/import')) return { ok: true, json: async () => importResult };
    return response;
  };
  try {
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-github'])[0].props.onClick();
    await v.rerender(1);
    const repo = () => findAll(v.tree, (n) => n.props['data-dsh-bots-github-repo'])[0];
    repo().props.onChange({ target: { value: 'acme/qa-skills' } });
    await v.rerender(1);
    let prevented = false;
    repo().props.onKeyDown({ key: 'Enter', preventDefault: () => { prevented = true; } });
    await v.rerender(2);
    assert.equal(prevented, true);
    assert.match(collect(v.tree).join(' '), /repository not found/);

    browseResult = GITHUB;
    findAll(v.tree, (n) => n.props['data-dsh-bots-github-browse'])[0].props.onClick();
    await v.rerender(2);
    const list = () => findAll(v.tree, (n) => n.props['data-dsh-bots-github-list'])[0];
    const selectAll = () => findAll(v.tree, (n) => n.type === 'button' && ['Select all', 'Select none'].includes(collect(n).join('')))[0];
    assert.equal(collect(selectAll()).join(''), 'Select all');
    selectAll().props.onClick();
    await v.rerender(1);
    assert.deepEqual(findAll(list(), (n) => n.type === 'input').map((n) => n.props.checked), [true, true]);
    assert.equal(collect(selectAll()).join(''), 'Select none');
    selectAll().props.onClick();
    await v.rerender(1);
    assert.deepEqual(findAll(list(), (n) => n.type === 'input').map((n) => n.props.checked), [false, false]);
    selectAll().props.onClick();
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-github-import'])[0].props.onClick();
    await v.rerender(2);
    assert.match(collect(v.tree).join(' '), /access denied/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-github-list']).length, 1, 'a partial import failure keeps the picker open with row-level feedback');
    assert.deepEqual(v.posts.find((post) => post.path.endsWith('/skills/import')).body, {
      botId: 'bot-b', items: [
        { repo: 'anthropics/skills', ref: 'main', path: 'skills/mcp-builder' },
        { repo: 'anthropics/skills', ref: 'main', path: 'skills/pdf' },
      ],
    });
  } finally {
    v.hooks.runCleanups();
    globalThis.fetch = baseFetch;
  }
});

test('skills: past the limit on, the switch refuses and new ones come in off; past the limit kept, adding is refused', async () => {
  const keep = { limits: STATE.limits, skills: BOTS[0].skills };
  STATE.limits = { skills: 3, skillsOn: 1 };
  BOTS[0].skills = [...keep.skills, { id: 's2', name: 'idle', description: 'Off for now', content: '# x', enabled: false }];
  try {
    const v = await openTab('skills', 'bot-a');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-skills-on'] === 1).length, 1);
    assert.match(collect(v.tree).join(' '), /1\/1 on/);
    // One is on already: switching the other on is refused, nothing is saved.
    findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-skill'] === 's2')[0], (n) => n.props.role === 'switch')[0].props.onClick();
    await v.rerender(1);
    assert.equal(v.posts.filter((p) => p.path.endsWith('/save')).length, 0);
    assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-toast'] === 'error')[0]).join(' '), /At most 1 skills can be on/);

    // Two from Harness would make four, past three kept: refused.
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-harness'])[0].props.onClick();
    await v.rerender(3);
    const tick = (name) => findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-harness-skill'] === name)[0], (n) => n.type === 'input')[0].props.onChange();
    tick('deep-research');
    await v.rerender(1);
    tick('xlsx');
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-harness-add'])[0].props.onClick();
    await flush();
    assert.equal(v.posts.filter((p) => p.path.endsWith('/save')).length, 0);
    // One fits, and comes in off.
    tick('xlsx');
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-harness-add'])[0].props.onClick();
    await flush();
    const saved = v.posts.find((p) => p.path.endsWith('/save')).body.bot;
    assert.deepEqual(saved.skills.at(-1), { name: 'deep-research', source: 'dsh', enabled: false, description: 'Research a topic.' });
    v.hooks.runCleanups();
  } finally {
    STATE.limits = keep.limits;
    BOTS[0].skills = keep.skills;
  }
});

test('skills: the Harness list scrolls by itself and its rows never shrink', async () => {
  const v = await openTab('skills', 'bot-a');
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-harness'])[0].props.onClick();
  await v.rerender(3);
  const list = findAll(v.tree, (n) => n.props['data-dsh-bots-harness-list'])[0];
  assert.match(list.props.className, /dshb-scroll/);
  assert.notEqual(list.props.style.overflow, 'hidden');
  assert.match(source, /function PickRow[\s\S]{0,400}flex: 'none'/);
  v.hooks.runCleanups();
});

test('skills: the local picker scans a folder, marks conflicts and links by path', async () => {
  const saved = STATE.bots;
  STATE.bots = BOTS.map((b) => (b.id === 'bot-b' ? { ...b, skills: [
    { id: 'k1', name: 'notes', source: 'import', description: '', content: '', enabled: true, origin: '/home/me/skills/notes' },
    { id: 'k2', name: 'Report', source: 'own', description: '', content: '# r', enabled: true },
  ] } : b));
  try {
    const v = await openTab('skills', 'bot-b');
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-local'])[0].props.onClick();
    await v.rerender(3);
    // A known place scans in one click.
    findAll(v.tree, (n) => n.props['data-dsh-bots-local-place'] === '/home/me/.claude/skills')[0].props.onClick();
    await v.rerender(3);
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/skills/local')).body, { path: '/home/me/.claude/skills' });
    const row = (path) => findAll(v.tree, (n) => n.props['data-dsh-bots-local-skill'] === path)[0];
    const box = (path) => findAll(row(path), (n) => n.type === 'input')[0];
    assert.equal(row('/home/me/skills/fresh').props['data-state'], 'new');
    assert.equal(row('/home/me/skills/notes').props['data-state'], 'linked'); // already linked: read live, nothing to add again
    assert.equal(row('/home/me/skills/report').props['data-state'], 'taken'); // same name (any case), another source
    assert.equal(box('/home/me/skills/report').props.disabled, true);
    assert.equal(box('/home/me/skills/notes').props.disabled, true);
    // A linked skill shows its folder and has no editor: it is edited where it lives.
    const card = findAll(v.tree, (n) => n.props['data-dsh-bots-skill'] === 'k1')[0];
    assert.equal(findAll(card, (n) => n.props['data-dsh-bots-skill-origin'] === '/home/me/skills/notes').length, 1);
    assert.equal(findAll(card, (n) => n.props.title === 'Edit').length, 0);
    box('/home/me/skills/fresh').props.onChange();
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-local-import'])[0].props.onClick();
    await flush();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/skills/import')).body, { botId: 'bot-b', items: [{ local: '/home/me/skills/fresh' }] });
    v.hooks.runCleanups();
  } finally {
    STATE.bots = saved;
  }
});

test('local skill picker handles a rejected folder chooser, empty path, scan errors, and retryable imports', async () => {
  let picked = 'reject';
  const services = {
    uiWorkspace: {
      openSession: () => {},
      pickDirectory: async () => {
        if (picked === 'reject') throw new Error('picker closed');
        return picked;
      },
    },
  };
  const v = await openTab('skills', 'bot-b', services);
  const baseFetch = globalThis.fetch;
  let scanResult = { ok: false, reason: 'folder cannot be read' };
  let importResult = { ok: true, added: [], updated: [], skipped: [], failed: [{ spec: { local: '/tmp/qa/new-skill' }, reason: 'destination is read-only' }] };
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    const response = await baseFetch(url, init);
    if (path.endsWith('/skills/local') && init?.method === 'POST') return { ok: true, json: async () => scanResult };
    if (path.endsWith('/skills/import')) return { ok: true, json: async () => importResult };
    return response;
  };
  try {
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-local'])[0].props.onClick();
    await v.rerender(2);
    const chooser = () => findAll(v.tree, (n) => n.props['data-dsh-bots-local-pick'])[0];
    const imports = () => findAll(v.tree, (n) => n.props['data-dsh-bots-local-import'])[0];
    imports().props.onClick();
    await v.rerender(1);
    assert.equal(v.posts.filter((post) => post.path.endsWith('/skills/import')).length, 0, 'nothing imports before a directory is scanned');
    chooser().props.onClick();
    await v.rerender(2);
    assert.match(collect(v.tree).join(' '), /folder dialog is unavailable/);

    picked = '';
    const scansBeforeEmpty = v.posts.filter((post) => post.path.endsWith('/skills/local')).length;
    chooser().props.onClick();
    await v.rerender(2);
    assert.equal(v.posts.filter((post) => post.path.endsWith('/skills/local')).length, scansBeforeEmpty, 'an empty chooser result does not scan');

    picked = '/tmp/qa';
    chooser().props.onClick();
    await v.rerender(2);
    assert.match(collect(v.tree).join(' '), /folder cannot be read/);
    assert.deepEqual(v.posts.filter((post) => post.path.endsWith('/skills/local')).at(-1).body, { path: '/tmp/qa' });

    scanResult = { ok: true, root: '/tmp/qa', skills: [
      { name: 'new-skill', description: 'A fresh skill.', path: '/tmp/qa/new-skill', files: 2 },
      { name: 'other-skill', description: 'Another fresh skill.', path: '/tmp/qa/other-skill', files: 1 },
    ] };
    const pathInput = () => findAll(v.tree, (n) => n.props['data-dsh-bots-local-path'])[0];
    pathInput().props.onChange({ target: { value: '/tmp/qa' } });
    await v.rerender(1);
    let prevented = false;
    const scansBeforeEnter = v.posts.filter((post) => post.path.endsWith('/skills/local')).length;
    pathInput().props.onKeyDown({ key: 'Enter', isComposing: true, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, false, 'IME composition does not scan an unfinished path');
    assert.equal(v.posts.filter((post) => post.path.endsWith('/skills/local')).length, scansBeforeEnter);
    pathInput().props.onKeyDown({ key: 'Enter', isComposing: false, preventDefault: () => { prevented = true; } });
    await v.rerender(2);
    assert.equal(prevented, true, 'Enter scans the path');
    const beforeScanButton = v.posts.filter((post) => post.path.endsWith('/skills/local')).length;
    click(v.tree, 'data-dsh-bots-local-scan');
    await v.rerender(2);
    assert.equal(v.posts.filter((post) => post.path.endsWith('/skills/local')).length, beforeScanButton + 1, 'the Scan button scans the entered folder');
    const selection = () => findAll(v.tree, (n) => n.type === 'button' && ['Select all', 'Select none'].includes(collect(n).join('')))[0];
    assert.equal(imports().props.disabled, true, 'several skills need an explicit selection');
    selection().props.onClick();
    await v.rerender(1);
    assert.equal(collect(selection()).join(''), 'Select none', 'Select all marks available skills');
    selection().props.onClick();
    await v.rerender(1);
    assert.equal(collect(selection()).join(''), 'Select all', 'Select none clears the selection');
    selection().props.onClick();
    await v.rerender(1);
    assert.equal(imports().props.disabled, false);
    imports().props.onClick();
    await v.rerender(2);
    assert.match(collect(v.tree).join(' '), /destination is read-only/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-local-list']).length, 1, 'a failed import keeps the selection and its row feedback');

    importResult = { ok: true, added: ['new-skill'], updated: [], skipped: [], failed: [] };
    imports().props.onClick();
    await v.rerender(3);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-local-list']).length, 0, 'a complete retry closes the picker');
    assert.equal(v.posts.filter((post) => post.path.endsWith('/skills/import')).length, 2);
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-local'])[0].props.onClick();
    await v.rerender(1);
    findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-local-path']).length, 0, 'cancel closes the local picker');
  } finally {
    v.hooks.runCleanups();
    globalThis.fetch = baseFetch;
  }
});

test('local skill picker explains empty and truncated scans with a partial catalog', async () => {
  const savedSkills = CATALOG.skills;
  delete CATALOG.skills;
  const v = await openTab('skills', 'bot-b');
  const baseFetch = globalThis.fetch;
  let scanResult = {
    ok: true,
    root: '/tmp/qa-skills',
    truncated: true,
    skills: [
      { name: 'Root Skill', description: 'The chosen folder is a skill.', path: '/tmp/qa-skills', files: 1 },
      { name: 'QA Helper', description: 'A nested skill.', path: '/tmp/qa-skills/helper-folder', files: 3 },
    ],
  };
  globalThis.fetch = async (url, init) => {
    const response = await baseFetch(url, init);
    if (String(url).endsWith('/skills/local') && init?.method === 'POST') return { ok: true, json: async () => scanResult };
    return response;
  };
  try {
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-local'])[0].props.onClick();
    await v.rerender(2);
    const path = () => findAll(v.tree, (n) => n.props['data-dsh-bots-local-path'])[0];
    path().props.onChange({ target: { value: '/tmp/qa-skills' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-local-scan'])[0].props.onClick();
    await v.rerender(3);
    assert.match(collect(v.tree).join(' '), /only part of it was searched/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-local-skill'] === '/tmp/qa-skills').length, 1, 'a folder can itself be a skill');
    const nested = findAll(v.tree, (n) => n.props['data-dsh-bots-local-skill'] === '/tmp/qa-skills/helper-folder')[0];
    assert.ok(nested);
    assert.match(collect(nested).join(' '), /helper-folder/, 'a directory name that differs from the Skill name remains visible');
    assert.equal(findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Select all').length, 1);

    scanResult = { ok: true, root: '/tmp/empty-skills', truncated: false, skills: [] };
    path().props.onChange({ target: { value: '/tmp/empty-skills' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-local-scan'])[0].props.onClick();
    await v.rerender(3);
    assert.match(collect(v.tree).join(' '), /No SKILL\.md in this folder/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-local-list']).length, 0);
  } finally {
    v.hooks.runCleanups();
    globalThis.fetch = baseFetch;
    CATALOG.skills = savedSkills;
  }
});

const MAGPIE_LIB = '/home/me/.config/magpie/library/skills';
const MAGPIE = {
  ok: true,
  root: MAGPIE_LIB,
  truncated: false,
  skills: [
    { name: 'review', description: 'Review a diff.', path: `${MAGPIE_LIB}/review`, files: 1, agents: ['claude', 'codex'] },
    { name: 'tts', description: 'Text to speech.', path: `${MAGPIE_LIB}/tts`, files: 2, agents: [] },
  ],
};

test('skills: Magpie\'s library is offered when there is one, lists who Magpie gives each skill to, and links by path', async () => {
  const saved = STATE.bots;
  STATE.bots = BOTS.map((b) => (b.id === 'bot-b' ? { ...b, skills: [{ id: 'k9', name: 'review', source: 'import', from: 'magpie', description: 'Review a diff.', content: '', enabled: true, origin: `${MAGPIE_LIB}/review` }] } : b));
  try {
    // No library on this machine: no button.
    let v = await openTab('skills', 'bot-b');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-add-magpie']).length, 0);
    v.hooks.runCleanups();
    CATALOG.magpie = { root: MAGPIE_LIB };
    v = await openTab('skills', 'bot-b');
    // A skill linked from Magpie says so, and is managed there.
    const card = findAll(v.tree, (n) => n.props['data-dsh-bots-skill'] === 'k9')[0];
    assert.match(collect(findAll(card, (n) => n.props['data-dsh-bots-skill-source'] === 'magpie')[0]).join(''), /Magpie/);
    assert.match(collect(findAll(card, (n) => n.props['data-dsh-bots-skill-origin'])[0]).join(''), /^Managed in Magpie$/);
    assert.equal(findAll(card, (n) => n.props.title === 'Edit').length, 0);
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-magpie'])[0].props.onClick();
    await v.rerender(3);
    // Listed at once, no folder to type; what Magpie gives each to; the one the bot has is linked already.
    assert.match(collect(v.tree).join(' '), /Add skills from Magpie/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-local-path']).length, 0);
    const row = (path) => findAll(v.tree, (n) => n.props['data-dsh-bots-local-skill'] === path)[0];
    assert.equal(row(`${MAGPIE_LIB}/review`).props['data-state'], 'linked');
    assert.match(collect(row(`${MAGPIE_LIB}/review`)).join(' '), /Magpie gives it to: claude, codex/);
    assert.match(collect(row(`${MAGPIE_LIB}/tts`)).join(' '), /Magpie gives it to no agent yet/);
    findAll(row(`${MAGPIE_LIB}/tts`), (n) => n.type === 'input')[0].props.onChange();
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-local-import'])[0].props.onClick();
    await flush();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/skills/import')).body, { botId: 'bot-b', items: [{ local: `${MAGPIE_LIB}/tts` }] });
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-magpie'])[0].props.onClick();
    await v.rerender(1);
    findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-local-list']).length, 0, 'cancel closes the Magpie picker');
    v.hooks.runCleanups();
  } finally {
    STATE.bots = saved;
    delete CATALOG.magpie;
  }
});

test('the Magpie picker explains an unsuccessful empty library response', async () => {
  const prior = CATALOG.magpie;
  CATALOG.magpie = { root: MAGPIE_LIB };
  try {
    const v = await openTab('skills', 'bot-b', {}, async (url) => {
      if (url.endsWith('/skills/magpie')) return { ok: true, json: async () => ({ ok: false, reason: '' }) };
    });
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-magpie'])[0].props.onClick();
    await v.rerender(3);
    assert.match(collect(v.tree).join(' '), /Could not read Magpie's skill library/);
    v.hooks.runCleanups();
  } finally {
    if (prior === undefined) delete CATALOG.magpie;
    else CATALOG.magpie = prior;
  }
});

test('skills: a hand-written skill cannot take a name the bot already has', async () => {
  const v = await openTab('skills', 'bot-a');
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-skill'])[0].props.onClick();
  await v.rerender(1);
  const editor = () => findAll(v.tree, (n) => n.props['data-dsh-bots-skill-editor'])[0];
  findAll(editor(), (n) => n.type === 'input')[0].props.onChange({ target: { value: 'Weekly' } });
  await v.rerender(1);
  const before = v.posts.length;
  findAll(editor(), (n) => typeof n.props.onClick === 'function' && collect(n).join(' ').includes('Save'))[0].props.onClick();
  await flush();
  assert.equal(v.posts.filter((p) => p.path.endsWith('/save')).length, 0);
  assert.equal(v.posts.length, before);
  v.hooks.runCleanups();
});

test('hand-written skills can edit, enable, create, delete, cancel, and recover past the enabled limit', async () => {
  const saved = { skills: BOTS[1].skills, limits: STATE.limits };
  BOTS[1].skills = [{ id: 'own-1', name: 'qa-notes', source: 'own', description: 'Original notes.', content: '# Original', enabled: true }];
  STATE.limits = { skills: 5, skillsOn: 2 };
  const v = await openTab('skills', 'bot-b');
  const baseFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const response = await baseFetch(url, init);
    if (String(url).endsWith('/save') && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      if (body.bot?.id === 'bot-b' && Array.isArray(body.bot.skills)) BOTS[1].skills = body.bot.skills;
      return { ok: true, json: async () => ({ ok: true, bot: { ...BOTS[1], ...body.bot } }) };
    }
    return response;
  };
  try {
    const editor = () => findAll(v.tree, (n) => n.props['data-dsh-bots-skill-editor'])[0];
    const skillCard = (id) => findAll(v.tree, (n) => n.props['data-dsh-bots-skill'] === id)[0];
    findAll(skillCard('own-1'), (n) => n.type === 'button' && n.props.title === 'Edit')[0].props.onClick();
    await v.rerender(1);
    let inputs = findAll(editor(), (n) => n.type === 'input');
    inputs[1].props.onChange({ target: { value: 'Reviewed notes.' } });
    await v.rerender(1);
    findAll(editor(), (n) => n.type === 'textarea')[0].props.onChange({ target: { value: '# Reviewed' } });
    await v.rerender(1);
    findAll(editor(), (n) => n.type === 'button' && collect(n).join('') === 'Save skill')[0].props.onClick();
    await v.rerender(2);
    assert.deepEqual(BOTS[1].skills[0], { id: 'own-1', name: 'qa-notes', source: 'own', description: 'Reviewed notes.', content: '# Reviewed', enabled: true });

    findAll(skillCard('own-1'), (n) => n.props.role === 'switch')[0].props.onClick();
    await v.rerender(2);
    assert.equal(BOTS[1].skills[0].enabled, false);
    findAll(skillCard('own-1'), (n) => n.props.role === 'switch')[0].props.onClick();
    await v.rerender(2);
    assert.equal(BOTS[1].skills[0].enabled, true);

    const fillNew = async (name) => {
      findAll(v.tree, (n) => n.props['data-dsh-bots-add-skill'])[0].props.onClick();
      await v.rerender(1);
      findAll(editor(), (n) => n.type === 'input')[0].props.onChange({ target: { value: name } });
      await v.rerender(1);
      findAll(editor(), (n) => n.type === 'input')[1].props.onChange({ target: { value: `${name} description` } });
      await v.rerender(1);
      findAll(editor(), (n) => n.type === 'textarea')[0].props.onChange({ target: { value: `# ${name}` } });
      await v.rerender(1);
      findAll(editor(), (n) => n.type === 'button' && collect(n).join('') === 'Save skill')[0].props.onClick();
      await v.rerender(2);
    };
    await fillNew('case-review');
    assert.equal(BOTS[1].skills.at(-1).enabled, true);
    await fillNew('release-check');
    assert.equal(BOTS[1].skills.at(-1).enabled, false, 'a new skill beyond the active limit is saved switched off');

    findAll(skillCard('own-1'), (n) => n.type === 'button' && n.props.title === 'Remove')[0].props.onClick();
    await v.rerender(1);
    let [dialog] = findAll(v.tree, (n) => n.props.role === 'dialog');
    findAll(dialog, (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
    await v.rerender(1);
    assert.equal(BOTS[1].skills.some((skill) => skill.id === 'own-1'), true, 'cancel leaves the skill intact');
    findAll(skillCard('own-1'), (n) => n.type === 'button' && n.props.title === 'Remove')[0].props.onClick();
    await v.rerender(1);
    dialog = findAll(v.tree, (n) => n.props.role === 'dialog')[0];
    confirmButton(dialog).props.onClick();
    await v.rerender(3);
    assert.equal(BOTS[1].skills.some((skill) => skill.id === 'own-1'), false);

    findAll(v.tree, (n) => n.props['data-dsh-bots-add-skill'])[0].props.onClick();
    await v.rerender(1);
    findAll(editor(), (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-skill-editor']).length, 0, 'cancel closes a new skill editor');
  } finally {
    v.hooks.runCleanups();
    globalThis.fetch = baseFetch;
    BOTS[1].skills = saved.skills;
    if (saved.limits === undefined) delete STATE.limits;
    else STATE.limits = saved.limits;
  }
});

test('a hand-written skill past the kept-skill limit is rejected without saving', async () => {
  const saved = { skills: BOTS[1].skills, limits: STATE.limits };
  BOTS[1].skills = [{ id: 'kept-1', name: 'existing', source: 'own', description: '', content: '', enabled: true }];
  STATE.limits = { skills: 1, skillsOn: 1 };
  try {
    const v = await openTab('skills', 'bot-b');
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-skill'])[0].props.onClick();
    await v.rerender(1);
    const editor = findAll(v.tree, (n) => n.props['data-dsh-bots-skill-editor'])[0];
    const inputs = findAll(editor, (n) => n.type === 'input');
    inputs[0].props.onChange({ target: { value: 'extra' } });
    await v.rerender(1);
    findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-skill-editor'])[0], (n) => n.type === 'button' && collect(n).join('') === 'Save skill')[0].props.onClick();
    await v.rerender(1);
    assert.equal(v.posts.filter((post) => post.path.endsWith('/save')).length, 0);
    assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-toast'] === 'error')[0]).join(' '), /keeps at most 1 skills/);
    v.hooks.runCleanups();
  } finally {
    BOTS[1].skills = saved.skills;
    if (saved.limits === undefined) delete STATE.limits;
    else STATE.limits = saved.limits;
  }
});

test('skills: sources are badged, Harness skills are not editable, and "let the bot write it" switches to chat', async () => {
  const saved = BOTS[1].skills;
  BOTS[1].skills = [
    { id: 'k1', name: 'deep-research', source: 'dsh', description: 'Research', content: '', enabled: true },
    { id: 'k2', name: 'pdf', source: 'import', description: 'PDFs', content: '# pdf', enabled: true, origin: 'https://github.com/anthropics/skills/tree/main/skills/pdf' },
    { id: 'k3', name: 'mine', source: 'own', description: 'Mine', content: '# mine', enabled: true },
  ];
  try {
    const v = await openTab('skills', 'bot-b');
    const text = collect(v.tree).join(' ');
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-skill-source']).map((n) => n.props['data-dsh-bots-skill-source']), ['dsh', 'import', 'own']);
    assert.match(text, /Provided by the Harness, kept up to date/);
    assert.ok(findAll(v.tree, (n) => n.type === 'a' && n.props.href === 'https://github.com/anthropics/skills/tree/main/skills/pdf').length === 1);
    const dshCard = findAll(v.tree, (n) => n.props['data-dsh-bots-skill'] === 'k1')[0];
    assert.equal(findAll(dshCard, (n) => n.props.title === 'Edit').length, 0);
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-write'])[0].props.onClick();
    await v.rerender(1);
    findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-write-text']).length, 0, 'cancel closes the write request');
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-write'])[0].props.onClick();
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-write-text'])[0].props.onChange({ target: { value: 'Weekly Stripe revenue table' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-write-send'])[0].props.onClick();
    await v.rerender(2);
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/skills/write')).body, { botId: 'bot-b', text: 'Weekly Stripe revenue table' });
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-tab'] === 'chat' && n.props['data-active'] === true).length === 1);
    v.hooks.runCleanups();
  } finally {
    BOTS[1].skills = saved;
  }
});

test('profile abilities: only available ones show, and toggling rewrites the deny list', async () => {
  const v = await openTab('profile', 'bot-a'); // Ada denies bash
  const rows = findAll(v.tree, (n) => n.props['data-dsh-bots-ability']).map((n) => [n.props['data-dsh-bots-ability'], n.props['data-on']]);
  assert.deepEqual(rows, [['web', true], ['code', false], ['plugins', true]]); // images has no tools here
  assert.match(collect(v.tree).join(' '), /Use with care/);
  findAll(v.tree, (n) => n.props['data-dsh-bots-ability-switch'] === 'web')[0].props.onClick({});
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-ability-switch'] === 'code')[0].props.onClick({});
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-save'])[0].props.onClick();
  await flush();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/save')).body.bot.tools.deny, ['web_fetch', 'web_search']);
  v.hooks.runCleanups();
});

test('profile keeps a removed model readable when the catalog has no models or tools', async () => {
  const saved = { models: CATALOG.models, abilities: CATALOG.abilities, tools: CATALOG.tools, model: BOTS[1].model };
  CATALOG.models = [];
  CATALOG.abilities = [];
  CATALOG.tools = [];
  BOTS[1].model = { provider: 'retired-provider', model: 'legacy-qa-model', reasoningEffort: 'high' };
  try {
    const v = await openTab('profile', 'bot-b');
    const model = findAll(v.tree, (n) => n.props['data-dsh-bots-model'])[0];
    assert.equal(model.props.value, 'retired-provider::legacy-qa-model');
    assert.equal(findAll(model, (n) => n.type === 'option' && n.props.value === 'retired-provider::legacy-qa-model').length, 1, 'the selected model remains visible even after it leaves the catalog');
    assert.match(collect(v.tree).join(' '), /No tools listed/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-abilities']).length, 0);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-model-info']).length, 0);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-effort']).length, 0);
    v.hooks.runCleanups();
  } finally {
    CATALOG.models = saved.models;
    CATALOG.abilities = saved.abilities;
    CATALOG.tools = saved.tools;
    BOTS[1].model = saved.model;
  }
});

test('profile editor validates identity, resets drafts, configures abilities and tools, and retries a failed save', async () => {
  const saved = { abilities: CATALOG.abilities, tools: CATALOG.tools, models: CATALOG.models, defaultModel: CATALOG.defaultModel };
  CATALOG.abilities = [
    ...saved.abilities.map((ability) => ability.id === 'images' ? { ...ability, available: ['generate_image'] } : ability),
    ...['office', 'schedule', 'ask', 'deliver'].map((id) => ({ id, name: { en: id, zh: id }, description: { en: `${id} tools.`, zh: `${id} 工具。` }, tools: [`${id}_tool`], available: [`${id}_tool`], ...(id === 'office' ? { risky: true } : {}) })),
  ];
  CATALOG.tools = Array.from({ length: 10 }, (_, i) => ({ name: `tool-${i + 1}`, description: `Description ${i + 1}` }));
  CATALOG.models = [{ provider: 'p', model: 'm', label: 'P · M', efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' }];
  CATALOG.defaultModel = { provider: 'p', model: 'm' };
  const v = await openTab('profile', 'bot-b');
  const baseFetch = globalThis.fetch;
  let rejectSave = true;
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    const response = await baseFetch(url, init);
    if (path.endsWith('/save') && init?.method === 'POST' && rejectSave) return { ok: true, json: async () => ({ ok: false, reason: 'profile is locked' }) };
    return response;
  };
  try {
    const field = (key) => findAll(v.tree, (n) => n.props['data-dsh-bots-field'] === key)[0];
    const handle = () => findAll(v.tree, (n) => n.type === 'input' && n.props.maxLength === 32)[0];
    const bio = () => findAll(v.tree, (n) => n.type === 'input' && n.props.maxLength === 160)[0];
    const switchOf = (id) => findAll(v.tree, (n) => n.props['data-dsh-bots-ability-switch'] === id)[0];

    field('name').props.onChange({ target: { value: 'Discarded edit' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Discard')[0].props.onClick();
    await v.rerender(1);
    assert.equal(field('name').props.value, 'Bob', 'discard restores the saved profile');

    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-ability']).map((n) => n.props['data-dsh-bots-ability']), ['web', 'code', 'images', 'plugins', 'office', 'schedule', 'ask', 'deliver']);
    field('name').props.onChange({ target: { value: 'Robert QA' } });
    handle().props.onChange({ target: { value: 'ADA' } });
    await v.rerender(1);
    assert.equal(handle().props['data-invalid'], true, 'an existing handle is rejected');
    handle().props.onChange({ target: { value: 'QA-Bob!' } });
    bio().props.onChange({ target: { value: 'Checks QA plans.' } });
    await v.rerender(1);
    assert.equal(handle().props.value, 'qa-bob');

    findAll(v.tree, (n) => n.props['data-dsh-bots-persona'] === 'analyst')[0].props.onClick();
    await v.rerender(1);
    field('persona').props.onChange({ target: { value: 'Review requirements, risks, and evidence.' } });
    await v.rerender(1);
    const model = findAll(v.tree, (n) => n.props['data-dsh-bots-model'])[0];
    model.props.onChange({ target: { value: '' } });
    await v.rerender(1);
    model.props.onChange({ target: { value: 'p::m' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-effort'])[0].props.onChange({ target: { value: 'low' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-effort'])[0].props.onChange({ target: { value: '' } });
    await v.rerender(1);

    switchOf('office').props.onClick({});
    await v.rerender(1);
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-ability'] === 'office').length === 1);
    const toolFilter = findAll(v.tree, (n) => n.type === 'input' && n.props.placeholder === 'Filter tools')[0];
    toolFilter.props.onChange({ target: { value: 'tool-1' } });
    await v.rerender(1);
    assert.equal(findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-tools'])[0], (n) => n.type === 'input').length, 2, 'matching tool names and descriptions stay visible');
    findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Allow all')[0].props.onClick();
    await v.rerender(1);
    findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Deny all')[0].props.onClick();
    await v.rerender(1);
    findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-tools'])[0], (n) => n.type === 'input')[0].props.onChange({ target: { checked: true } });
    await v.rerender(1);

    findAll(v.tree, (n) => n.props['data-dsh-bots-save'])[0].props.onClick();
    await v.rerender(2);
    assert.match(collect(v.tree).join(' '), /profile is locked/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-savebar'])[0].props['data-dsh-bots-savebar'], true, 'failed saves leave the draft available');
    rejectSave = false;
    findAll(v.tree, (n) => n.props['data-dsh-bots-save'])[0].props.onClick();
    await v.rerender(2);
    const savedPost = v.posts.filter((post) => post.path.endsWith('/save')).at(-1).body.bot;
    assert.deepEqual([savedPost.name, savedPost.handle, savedPost.bio, savedPost.persona, savedPost.model], [
      'Robert QA', 'qa-bob', 'Checks QA plans.', 'Review requirements, risks, and evidence.', { provider: 'p', model: 'm' },
    ]);
    assert.ok(savedPost.tools.deny.includes('office_tool'));
    assert.ok(!savedPost.tools.deny.includes('tool-1'));
    findAll(v.tree, (n) => n.props['data-dsh-bots-model-sources'])[0].props.onClick();
    await v.rerender(1);
    findAll(v.tree, (n) => n.type === 'button' && n.props.title === 'Close')[0].props.onClick();
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props.role === 'dialog').length, 0, 'closing model sources returns to the profile');
  } finally {
    v.hooks.runCleanups();
    globalThis.fetch = baseFetch;
    CATALOG.abilities = saved.abilities;
    CATALOG.tools = saved.tools;
    CATALOG.models = saved.models;
    if (saved.defaultModel === undefined) delete CATALOG.defaultModel;
    else CATALOG.defaultModel = saved.defaultModel;
  }
});

test('apps: MCP servers from other agents import by from/name; taken ones are disabled', async () => {
  const v = await openTab('apps', 'bot-b');
  assert.match(collect(v.tree).join(' '), /Found 3 MCP servers \(Codex, Claude Code\)/);
  findAll(v.tree, (n) => n.props['data-dsh-bots-external-open'])[0].props.onClick();
  await v.rerender(1);
  assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-external-group']).map((n) => n.props['data-dsh-bots-external-group']), ['Codex', 'Claude Code']);
  const taken = findAll(v.tree, (n) => n.props['data-dsh-bots-external-item'] === 'Codex/files')[0];
  assert.equal(findAll(taken, (n) => n.type === 'input')[0].props.disabled, true);
  assert.match(collect(v.tree).join(' '), /LOGSEQ_API_TOKEN=lsq…/);
  for (const key of ['Codex/mcp-logseq', 'Claude Code/gh']) {
    findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-external-item'] === key)[0], (n) => n.type === 'input')[0].props.onChange();
    await v.rerender(1);
  }
  findAll(v.tree, (n) => n.props['data-dsh-bots-external-import'])[0].props.onClick();
  await flush();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/apps/import')).body, { botId: 'bot-b', names: ['Codex/mcp-logseq', 'Claude Code/gh'] });
  v.hooks.runCleanups();
});

test('chat: an empty thread shows the bio and suggestions that fill the composer', async () => {
  const saved = MESSAGES.splice(0);
  try {
    const v = await openTab('chat', 'bot-b');
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-chat-empty']).length === 1);
    assert.match(collect(v.tree).join(' '), /Codes/);
    findAll(v.tree, (n) => n.props['data-dsh-bots-suggestion'] === 'b1')[0].props.onClick();
    await v.rerender(1);
    assert.match(findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0].props.value, /^Introduce yourself/);
    v.hooks.runCleanups();
  } finally {
    MESSAGES.push(...saved);
  }
});

const TABLE_REPLY = [
  '现在一共 **2** 个 bot：',
  '',
  '| Bot | 角色 |',
  '|---|---|',
  '| **@atlas** Atlas | 拆周计划 |',
  '| `@forge` Forge | [GitHub](https://github.com) |',
  '',
  '- one',
  '- two',
  '',
  'Watch https://youtu.be/dQw4w9WgXcQ and https://x.com/jack/status/20.',
].join('\n');

async function chatWith(text, opts = {}) {
  const { exports, hooks } = await loadClient(opts);
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const posts = mockFetch();
  const base = globalThis.fetch;
  const unfurled = [];
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (path.startsWith('/__dsh_bots/messages')) return { ok: true, json: async () => ({ items: [{ id: 'r1', from: 'bot-a', to: 'user', text, at: opts.at ?? Date.now(), kind: 'reply' }] }) };
    if (path.startsWith('/__dsh_bots/unfurl')) {
      const u = new URL(path, 'http://x').searchParams.get('url');
      unfurled.push(u);
      if (u.includes('image.example')) return { ok: true, json: async () => ({ ok: true, kind: 'image', url: u, image: u, title: 'Screenshot' }) };
      if (u.includes('youtu')) return { ok: true, json: async () => ({ ok: true, kind: 'youtube', url: u, videoId: 'dQw4w9WgXcQ', title: 'Never Gonna', author: 'Rick', image: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' }) };
      if (u.includes('x.com') && !u.includes('/status/')) return { ok: true, json: async () => ({ ok: true, kind: 'x-profile', url: u, text: 'Building the future of social.', author: { name: 'jack', handle: 'jack', avatar: 'https://cdn.example/jack.png', verified: true }, banner: 'https://cdn.example/banner.png', following: 1000, followers: 1250000 }) };
      if (u.includes('x.com')) return { ok: true, json: async () => ({ ok: true, kind: 'x', url: u, text: 'just setting up my twttr', author: { name: 'jack', handle: 'jack', avatar: '' }, media: opts.xMedia ?? [{ type: 'photo', url: 'https://cdn.example/post.jpg' }, { type: 'video', url: 'https://cdn.example/clip.mp4', thumb: 'https://cdn.example/clip.jpg' }], quote: { url: 'https://x.com/quoted/status/10', author: { name: 'quoted', handle: 'quoted', avatar: '' }, text: 'A quoted post.', media: [{ type: 'video', url: 'https://cdn.example/quoted.mp4', thumb: 'https://cdn.example/quoted.jpg' }] }, likes: 3, createdAt: Date.UTC(2020, 0, 2) }) };
      return { ok: true, json: async () => ({ ok: true, kind: 'page', url: u, title: 'GitHub', description: 'Code', site: 'GitHub', image: '' }) };
    }
    return base(url, init);
  };
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  for (let i = 0; i < 3; i += 1) {
    await flush();
    hooks.rewind();
    tree = panel({});
  }
  return { tree, unfurled, posts, hooks, panel };
}

test('bot replies render Markdown: tables, bold, code, lists and links (built-in renderer)', async () => {
  const { tree } = await chatWith(TABLE_REPLY);
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-md'] === 'builtin').length, 1);
  const [table] = findAll(tree, (n) => n.type === 'table');
  assert.ok(table, 'a table');
  assert.deepEqual(findAll(table, (n) => n.type === 'th').map((n) => collect(n).join('')), ['Bot', '角色']);
  assert.equal(findAll(table, (n) => n.type === 'tr').length, 3);
  assert.ok(findAll(table, (n) => n.type === 'strong' && collect(n).join('') === '@atlas').length === 1);
  assert.ok(findAll(table, (n) => n.type === 'code' && collect(n).join('') === '@forge').length === 1);
  assert.ok(findAll(table, (n) => n.type === 'a' && n.props.href === 'https://github.com').length === 1);
  assert.equal(findAll(tree, (n) => n.type === 'ul')[0]?.children.length, 2);
  const text = collect(tree).join('');
  assert.doesNotMatch(text, /\|---|\*\*@atlas\*\*/);
});

test('the built-in Markdown renderer handles fenced code, quotes, rules, task lists, and unsafe links', async () => {
  const body = [
    '# Review notes',
    '',
    'Use **bold**, __strong__, ~~removed~~, *italic*, _emphasis_, `inline`, and ![diagram](https://assets.example.test/diagram.png).',
    '',
    '[safe link](https://example.test/docs), [unsafe link](javascript:alert(1)), and [malformed link](http://[) plus https://example.test/path and http://[.',
    '',
    '---',
    '',
    '> First quoted line',
    '> Second quoted line',
    '',
    '~~~ts',
    'const ready = true;',
    '~~~',
    '',
    '2. ordered item',
    '3. continued item',
    '  nested **detail**',
    '',
    '- [x] reviewed',
    '- [ ] follow up',
  ].join('\n');
  const { tree } = await chatWith(body);
  assert.equal(findAll(tree, (node) => node.type === 'h3' && collect(node).join('') === 'Review notes').length, 1);
  assert.equal(findAll(tree, (node) => node.type === 'pre' && collect(node).join('') === 'const ready = true;').length, 1);
  assert.equal(findAll(tree, (node) => node.type === 'code' && node.props.className === 'language-ts').length, 1);
  assert.equal(findAll(tree, (node) => node.type === 'hr').length, 1);
  assert.equal(findAll(tree, (node) => node.type === 'blockquote').length, 1);
  assert.equal(findAll(tree, (node) => node.type === 'ol' && node.props.start === 2).length, 1);
  assert.deepEqual(findAll(tree, (node) => node.type === 'input' && node.props.type === 'checkbox').map((node) => node.props.checked), [true, false]);
  assert.equal(findAll(tree, (node) => node.type === 'img' && node.props.src === 'https://assets.example.test/diagram.png').length, 1);
  assert.equal(findAll(tree, (node) => node.type === 'a' && node.props.href === 'https://example.test/docs').length, 1);
  assert.equal(findAll(tree, (node) => node.type === 'a' && node.props.href === 'javascript:alert(1)').length, 0);
  assert.equal(findAll(tree, (node) => node.type === 'a' && node.props.href === 'http://[').length, 1, 'the malformed Markdown target is not added as a second link');
  assert.ok(findAll(tree, (node) => node.type === 'strong').length >= 2);
  assert.equal(findAll(tree, (node) => node.type === 'del').length, 1);
  assert.ok(findAll(tree, (node) => node.type === 'em').length >= 2);
});

test('with the shell renderer available, bot replies use its MarkdownText', async () => {
  const seenProps = [];
  const MarkdownText = (props) => (seenProps.push(props), { type: 'md', props, children: [props.text] });
  const { tree } = await chatWith(TABLE_REPLY, { primitives: { MarkdownText } });
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-md'] === 'harness').length, 1);
  assert.equal(seenProps.at(-1).text, TABLE_REPLY);
  assert.equal(seenProps.at(-1).labels.code.copyLabel, 'Copy');
  // A reply to you reads as the main conversation does (its body text, not the muted compact one).
  assert.equal(seenProps.at(-1).variant, 'body');
  // One labels object across renders, so the renderer keeps its parse.
  assert.equal(new Set(seenProps.map((p) => p.labels)).size, 1);
});

test('amounts in a reply are not read as math by the shell renderer', async () => {
  const seenProps = [];
  const MarkdownText = (props) => (seenProps.push(props), { type: 'md', props, children: [props.text] });
  await chatWith('Ledger created the $9 monthly / $90 annual prices. Code stays: `$9`, and so does $x^2$.', { primitives: { MarkdownText } });
  assert.equal(seenProps.at(-1).text, 'Ledger created the \\$9 monthly / \\$90 annual prices. Code stays: `$9`, and so does $x^2$.');
});

test('long replies can be expanded and folded again', async () => {
  const { tree, panel, hooks } = await chatWith('A long answer. '.repeat(200));
  const folded = () => findAll(treeNow, (n) => n.props['data-dsh-bots-folded'] === 'true');
  let treeNow = tree;
  assert.equal(folded().length, 1);
  const more = () => findAll(treeNow, (n) => n.type === 'button' && collect(n).join('') === 'Show more')[0];
  more().props.onClick();
  hooks.rewind();
  treeNow = panel({});
  assert.equal(folded().length, 0, 'expanded text no longer has the folded mask');
  findAll(treeNow, (n) => n.type === 'button' && collect(n).join('') === 'Show less')[0].props.onClick();
  hooks.rewind();
  treeNow = panel({});
  assert.equal(folded().length, 1, 'Show less restores the folded mask');
  hooks.runCleanups();
});

test('links in a message get rich cards: a playable YouTube video and an X post', async () => {
  const { tree: initialTree, unfurled, panel, hooks } = await chatWith(TABLE_REPLY);
  assert.deepEqual(unfurled.sort(), ['https://github.com/', 'https://x.com/jack/status/20', 'https://youtu.be/dQw4w9WgXcQ'].sort());
  let tree = initialTree;
  const [yt] = findAll(tree, (n) => n.props['data-dsh-bots-card'] === 'youtube');
  assert.ok(yt);
  assert.match(collect(yt).join(' '), /Never Gonna/);
  assert.ok(findAll(yt, (n) => n.type === 'img' && /hqdefault/.test(n.props.src)).length === 1);
  assert.equal(findAll(yt, (n) => n.type === 'iframe').length, 0);
  const [x] = findAll(tree, (n) => n.props['data-dsh-bots-card'] === 'x');
  assert.match(collect(x).join(' '), /just setting up my twttr/);
  assert.match(collect(x).join(' '), /@jack/);
  assert.match(collect(x).join(' '), /A quoted post\./);
  assert.equal(findAll(x, (n) => n.type === 'img' && n.props.src === 'https://cdn.example/post.jpg').length, 1);
  assert.equal(findAll(x, (n) => n.type === 'video' && n.props.src === 'https://cdn.example/clip.mp4').length, 1);
  assert.equal(findAll(x, (n) => n.type === 'video' && n.props.src === 'https://cdn.example/quoted.mp4').length, 1);
  assert.match(collect(x).join(' '), /Jan 2, 2020/);
  assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-card'] === 'page').length === 1);
  findAll(yt, (n) => n.props['data-dsh-bots-play'])[0].props.onClick();
  hooks.rewind();
  tree = panel({});
  assert.equal(findAll(tree, (n) => n.type === 'iframe').length, 1);
});

test('image links render an image preview card', async () => {
  const { tree } = await chatWith('See https://image.example/screenshot.png');
  const [card] = findAll(tree, (node) => node.props['data-dsh-bots-card'] === 'image');
  assert.ok(card);
  assert.equal(card.props.href, 'https://image.example/screenshot.png');
  assert.equal(findAll(card, (node) => node.type === 'img' && node.props.alt === 'Screenshot').length, 1);
});

test('X post cards give the first of three photos the wide tile', async () => {
  const media = [
    { type: 'photo', url: 'https://cdn.example/first.jpg' },
    { type: 'photo', url: 'https://cdn.example/second.jpg' },
    { type: 'photo', url: 'https://cdn.example/third.jpg' },
  ];
  const { tree } = await chatWith('Post: https://x.com/jack/status/three-photo', { xMedia: media });
  const [grid] = findAll(tree, (node) => node.props['data-count'] === 3 && node.props.className === 'dshb-xmedia');
  assert.ok(grid);
  const photos = findAll(grid, (node) => node.type === 'a');
  assert.equal(photos.length, 3);
  assert.equal(photos[0].props.style.gridRow, 'span 2');
  assert.equal(photos[1].props.style.gridRow, undefined);
  assert.equal(photos[2].props.style.gridRow, undefined);
});

test('X profile cards format profile counts and remove images that fail to load', async () => {
  const { tree: initialTree, panel, hooks } = await chatWith('Profile: https://x.com/jack');
  let tree = initialTree;
  const [profile] = findAll(tree, (n) => n.props['data-dsh-bots-card'] === 'x-profile');
  assert.ok(profile);
  assert.match(collect(profile).join(' '), /Building the future of social/);
  assert.match(collect(profile).join(' '), /1\.3M/);
  assert.match(collect(profile).join(' '), /1K/);
  const failedImage = findAll(profile, (n) => n.type === 'img' && n.props.src.includes('banner'))[0];
  assert.ok(failedImage);
  failedImage.props.onError();
  hooks.rewind();
  tree = panel({});
  const [afterBannerError] = findAll(tree, (n) => n.props['data-dsh-bots-card'] === 'x-profile');
  assert.equal(findAll(afterBannerError, (n) => n.type === 'img' && n.props.src.includes('banner')).length, 0);
  const failedAvatar = findAll(afterBannerError, (n) => n.type === 'img' && n.props.src.includes('jack.png'))[0];
  failedAvatar.props.onError();
  hooks.rewind();
  tree = panel({});
  const [afterAvatarError] = findAll(tree, (n) => n.props['data-dsh-bots-card'] === 'x-profile');
  assert.equal(findAll(afterAvatarError, (n) => n.type === 'img' && n.props.src.includes('jack.png')).length, 0);
});

test('rich-card formatters fall back to plain values when Intl formatters fail', async () => {
  const { panel, hooks } = await chatWith('Profile: https://x.com/jack and https://x.com/jack/status/20');
  const oldNumberFormat = Intl.NumberFormat;
  const oldDateFormat = Date.prototype.toLocaleDateString;
  try {
    Intl.NumberFormat = function unavailable() { throw new Error('formatter unavailable'); };
    Date.prototype.toLocaleDateString = function unavailable() { throw new Error('formatter unavailable'); };
    hooks.rewind();
    const tree = panel({});
    assert.match(collect(tree).join(' '), /1250000/);
    assert.match(collect(tree).join(' '), /1000/);
    assert.doesNotMatch(collect(tree).join(' '), /Jan 2, 2020/);
  } finally {
    Intl.NumberFormat = oldNumberFormat;
    Date.prototype.toLocaleDateString = oldDateFormat;
  }
});

test('message timestamps remain optional when browser date formatters fail', async () => {
  const oldString = Date.prototype.toLocaleString;
  const oldTime = Date.prototype.toLocaleTimeString;
  const oldDay = Date.prototype.toDateString;
  try {
    Date.prototype.toLocaleString = function unavailable() { throw new Error('date formatting unavailable'); };
    Date.prototype.toLocaleTimeString = function unavailable() { throw new Error('time formatting unavailable'); };
    Date.prototype.toDateString = function unavailable() { throw new Error('day formatting unavailable'); };
    const current = await chatWith('A current reply.', { at: Date.now() });
    assert.match(collect(current.tree).join(' '), /A current reply/);
    Date.prototype.toDateString = function currentDayUnavailable() {
      if (this.getTime() > Date.now() - DAY) throw new Error('today formatting unavailable');
      return oldDay.call(this);
    };
    const older = await chatWith('An older reply.', { at: Date.now() - 90 * DAY });
    assert.match(collect(older.tree).join(' '), /An older reply/);
    Date.prototype.toDateString = oldDay;
    const oldDateFormatter = await chatWith('An older reply with a date formatter failure.', { at: Date.now() - 90 * DAY });
    assert.match(collect(oldDateFormatter.tree).join(' '), /An older reply with a date formatter failure/);
  } finally {
    Date.prototype.toLocaleString = oldString;
    Date.prototype.toLocaleTimeString = oldTime;
    Date.prototype.toDateString = oldDay;
  }
});

test('the user bubble links its URLs and a pasted link previews above the composer', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const [composer] = findAll(tree, (n) => n.props['data-dsh-bots-composer']);
  composer.props.onChange({ target: { value: 'look https://www.youtube.com/watch?v=dQw4w9WgXcQ' } });
  hooks.rewind();
  panel({});
  await new Promise((r) => setTimeout(r, 450));
  hooks.rewind();
  tree = panel({});
  await flush();
  hooks.rewind();
  tree = panel({});
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-composer-preview']).length, 1);
});

// --- chat channels ---------------------------------------------------------------------------

const TG_ENTRY = {
  id: 'telegram', kind: 'channel', channel: 'telegram', name: { en: 'Telegram', zh: 'Telegram' }, description: { en: 'Message your bot team from Telegram.', zh: '在 Telegram 里给 Bot 团队发消息。' },
  category: 'computer', icon: 'TG', color: '#229ED9', serverName: 'telegram', homepage: 'https://core.telegram.org/bots', keyUrl: 'https://t.me/BotFather', featured: true,
  fields: [{ key: 'token', kind: 'secret', required: true, label: { en: 'Bot token', zh: 'Bot Token' }, help: { en: 'Message @BotFather, send /newbot.', zh: '找 @BotFather，发送 /newbot。' } }],
};
const DC_ENTRY = { ...TG_ENTRY, id: 'discord', channel: 'discord', name: { en: 'Discord', zh: 'Discord' }, icon: 'DC', color: '#5865F2', serverName: 'discord', keyUrl: 'https://discord.com/developers/applications', featured: false };

/** Run `fn` with the shared fixtures changed, then put them back. */
async function withFixtures(change, fn) {
  const saved = { templates: CATALOG.templates.slice(), apps: BOTS.map((b) => b.apps), channels: BOTS.map((b) => b.channels), messages: MESSAGES.slice() };
  change();
  try {
    await fn();
  } finally {
    CATALOG.templates.splice(0, CATALOG.templates.length, ...saved.templates);
    BOTS.forEach((b, i) => {
      b.apps = saved.apps[i];
      if (saved.channels[i] === undefined) delete b.channels;
      else b.channels = saved.channels[i];
    });
    MESSAGES.splice(0, MESSAGES.length, ...saved.messages);
  }
}

test('channels: the gallery offers Telegram as a chat app; its form has the token and no server name', async () => {
  await withFixtures(() => CATALOG.templates.push(TG_ENTRY), async () => {
    const v = await openTab('apps', 'bot-b');
    const [card] = findAll(v.tree, (n) => n.props['data-dsh-bots-template'] === 'telegram');
    assert.ok(card, 'a Telegram card');
    const cardText = collect(card).join(' ');
    assert.match(cardText, /chat app/);
    assert.match(cardText, /Create a bot/);
    assert.ok(findAll(card, (n) => n.type === 'a' && n.props.href === 'https://t.me/BotFather').length === 1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-app'] === 'telegram')[0].props.onClick();
    await v.rerender(1);
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-app-form'] === 'telegram').length === 1);
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-channel-how'] === 'telegram').length === 1);
    const text = collect(v.tree).join(' ');
    assert.doesNotMatch(text, /Server name/);
    assert.match(text, /It connects as soon as you save/);
    assert.match(text, /BotFather, send \/newbot/);
    const [token] = findAll(v.tree, (n) => n.props['data-dsh-bots-app-field'] === 'token');
    assert.equal(token.props.type, 'password');
    token.props.onChange({ target: { value: ' 123456:AAtoken ' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-app-save'])[0].props.onClick();
    await flush();
    const added = v.posts.find((p) => p.path.endsWith('/save')).body.bot.apps.at(-1);
    assert.equal(added.template, 'telegram');
    assert.equal(added.serverName, 'telegram');
    assert.deepEqual(added.values, { token: '123456:AAtoken' });
    v.hooks.runCleanups();
  });
});

test('channels: an installed chat app shows its connection, the pairing code and paired people', async () => {
  const view = {
    kind: 'telegram', state: 'connected', account: { username: 'acme_team_bot', name: 'Acme' },
    paired: [{ id: '42', name: 'Kada', at: Date.now() - 86_400_000, direct: true }],
    code: { code: 'ABC234', expiresAt: Date.now() + 9 * 60_000 }, link: 'https://t.me/acme_team_bot?start=ABC234',
    scheduleReplies: true, ignored: { count: 2, lastName: 'Mallory' },
  };
  await withFixtures(() => {
    CATALOG.templates.push(TG_ENTRY, DC_ENTRY);
    BOTS[0].apps = [{ id: 'tg1', template: 'telegram', name: 'Telegram', serverName: 'telegram', enabled: true, values: { token: '••••••••' }, config: {} }];
    BOTS[0].channels = { tg1: view };
  }, async () => {
    const v = await openTab('apps', 'bot-a');
    const [panel] = findAll(v.tree, (n) => n.props['data-dsh-bots-channel'] === 'tg1');
    assert.ok(panel, 'the channel panel');
    const text = collect(panel).join(' ');
    assert.match(text, /Connected as @acme_team_bot/);
    assert.match(text, /Paired people \(1\)/);
    assert.match(text, /Kada/);
    assert.match(text, /gets scheduled reports/);
    assert.match(text, /expires in 9 min/);
    assert.match(text, /Ignored 2 messages from people who are not paired \(last: Mallory\)/);
    assert.match(text, /Only paired people reach the team/);
    assert.equal(findAll(panel, (n) => n.props['data-dsh-bots-pair-code'])[0].props['data-dsh-bots-pair-code'], 'ABC234');
    assert.equal(findAll(panel, (n) => n.props['data-dsh-bots-pair-link'])[0].props.href, 'https://t.me/acme_team_bot?start=ABC234');
    findAll(panel, (n) => n.type === 'button' && collect(n).join('') === 'Copy')[0].props.onClick();
    await flush();
    const row = findAll(v.tree, (n) => n.props['data-dsh-bots-app'] === 'tg1')[0];
    assert.match(collect(row).join(' '), /chat app/);
    assert.doesNotMatch(collect(row).join(' '), /mcp__telegram__/);

    findAll(panel, (n) => n.props['data-dsh-bots-new-code'] === 'tg1')[0].props.onClick();
    await flush();
    findAll(panel, (n) => n.props['data-dsh-bots-unpair'] === '42')[0].props.onClick();
    await flush();
    findAll(panel, (n) => n.props['data-dsh-bots-channel-schedules'] === 'tg1')[0].props.onClick({});
    await flush();
    const bodies = Object.fromEntries(v.posts.filter((p) => p.path.includes('/channels/')).map((p) => [p.path.split('/__dsh_bots/')[1], p.body]));
    assert.deepEqual(bodies['channels/code'], { botId: 'bot-a', appId: 'tg1' });
    assert.deepEqual(bodies['channels/unpair'], { botId: 'bot-a', appId: 'tg1', userId: '42' });
    assert.deepEqual(bodies['channels/options'], { botId: 'bot-a', appId: 'tg1', scheduleReplies: false });
    v.hooks.runCleanups();
  });
});

test('channels: a Discord error reads as what to do; nobody paired offers to pair once connected', async () => {
  await withFixtures(() => {
    CATALOG.templates.push(TG_ENTRY, DC_ENTRY);
    BOTS[0].apps = [
      { id: 'dc1', template: 'discord', name: 'Discord', serverName: 'discord', enabled: true, values: { token: '••••••••' }, config: {} },
      { id: 'tg1', template: 'telegram', name: 'Telegram', serverName: 'telegram', enabled: true, values: { token: '••••••••' }, config: {} },
    ];
    BOTS[0].channels = {
      dc1: { kind: 'discord', state: 'error', hint: 'intent', detail: 'Discord refused the Message Content intent (close 4014).', fatal: true, account: null, paired: [], code: null, link: null, invite: null, scheduleReplies: true, ignored: { count: 0 } },
      tg1: { kind: 'telegram', state: 'connected', account: { username: 'acme_team_bot' }, paired: [], code: null, link: null, scheduleReplies: true, ignored: { count: 0 } },
    };
  }, async () => {
    const v = await openTab('apps', 'bot-a');
    const [dc] = findAll(v.tree, (n) => n.props['data-dsh-bots-channel'] === 'dc1');
    const dcText = collect(dc).join(' ');
    assert.match(dcText, /Turn on Message Content Intent/);
    assert.match(dcText, /close 4014/);
    findAll(dc, (n) => n.props['data-dsh-bots-channel-reconnect'] === 'dc1')[0].props.onClick();
    await flush();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/channels/reconnect')).body, { botId: 'bot-a', appId: 'dc1' });
    const [tg] = findAll(v.tree, (n) => n.props['data-dsh-bots-channel'] === 'tg1');
    assert.match(collect(tg).join(' '), /Nobody yet/);
    const [pair] = findAll(tg, (n) => n.props['data-dsh-bots-new-code'] === 'tg1');
    assert.match(collect(pair).join(' '), /Pair yourself/);
    assert.equal(pair.props.disabled, false);
    pair.props.onClick();
    await flush();
    assert.deepEqual(v.posts.find((post) => post.path.endsWith('/channels/code')).body, { botId: 'bot-a', appId: 'tg1' });
    v.hooks.runCleanups();
  });
});

test('channels: incomplete channel metadata renders safe status and pairing fallbacks', async () => {
  const SL_ENTRY = { ...TG_ENTRY, id: 'slack', channel: 'slack', name: { en: 'Slack', zh: 'Slack' } };
  const FL_ENTRY = { ...TG_ENTRY, id: 'feishu', channel: 'feishu', name: { en: 'Feishu', zh: '飞书' } };
  const GH_ENTRY = { ...TG_ENTRY, id: 'github-issues', channel: 'github', name: { en: 'GitHub Issues', zh: 'GitHub Issues' }, fields: [] };
  const apps = [
    { id: 'tg-missing', template: 'telegram', name: 'Telegram', serverName: 'telegram', enabled: true, values: {}, config: {} },
    { id: 'dc-off', template: 'discord', name: 'Discord', serverName: 'discord', enabled: true, values: {}, config: {} },
    { id: 'state-empty', template: 'telegram', name: 'Telegram', serverName: 'telegram-empty', enabled: true, values: {}, config: {} },
    { id: 'unknown', template: 'slack', name: 'Other channel', serverName: 'other', enabled: true, values: {}, config: {} },
    { id: 'sl-empty-error', template: 'slack', name: 'Slack', serverName: 'slack', enabled: true, values: {}, config: {} },
    { id: 'sl-scopes', template: 'slack', name: 'Slack', serverName: 'slack-scopes', enabled: true, values: {}, config: {} },
    { id: 'fl-paired', template: 'feishu', name: 'Feishu', serverName: 'feishu', enabled: true, values: {}, config: {} },
    { id: 'sl-code', template: 'slack', name: 'Slack', serverName: 'slack-code', enabled: true, values: {}, config: {} },
    { id: 'gh-no-repos', template: 'github-issues', name: 'GitHub Issues', serverName: 'github-issues', enabled: true, values: {}, config: {} },
  ];
  await withFixtures(() => {
    CATALOG.templates.push(TG_ENTRY, DC_ENTRY, SL_ENTRY, FL_ENTRY, GH_ENTRY);
    BOTS[0].apps = apps;
    BOTS[0].channels = {
      'dc-off': { kind: 'discord', state: 'off', paired: null },
      'state-empty': { kind: 'telegram', state: '', paired: [] },
      unknown: { kind: 'unlisted-channel', state: 'paused', vouched: true, watching: { repos: null, label: '' }, code: { code: 'MYSTERY', expiresAt: Date.now() + 60_000 }, ignored: { count: 0 } },
      'sl-empty-error': { kind: 'slack', state: 'error', detail: '', hint: '', paired: [] },
      'sl-scopes': { kind: 'slack', state: 'error', detail: 'Missing required permissions.', hint: 'scopes', paired: [] },
      'fl-paired': {
        kind: 'feishu', state: 'connected', paired: [{ id: 'u1', at: Date.now() }, { id: 'u2', name: 'Lin', at: Date.now() }],
        code: null, invite: 'https://example.invalid/invite', scheduleReplies: false, ignored: { count: 4, lastName: '' },
      },
      'sl-code': { kind: 'slack', state: 'connected', paired: [], code: { code: 'SLACK7', expiresAt: Date.now() + 60_000 }, link: null },
      'gh-no-repos': { kind: 'github', state: 'connected', vouched: true, watching: { repos: ['acme/site'], label: '' } },
    };
  }, async () => {
    const v = await openTab('apps', 'bot-a');
    const panel = (id) => findAll(v.tree, (n) => n.props['data-dsh-bots-channel'] === id)[0];
    assert.match(collect(panel('tg-missing')).join(' '), /Connecting to Telegram/);
    assert.equal(panel('tg-missing').props['data-state'], 'connecting');
    assert.match(collect(panel('dc-off')).join(' '), /Off\. Turn it on to connect/);
    assert.equal(panel('state-empty').props['data-state'], 'connecting');
    assert.equal(findAll(panel('unknown'), (n) => n.props['data-dsh-bots-channel-watching'] === 'unknown').length, 1);
    assert.match(collect(panel('unknown')).join(' '), /label bots/);
    assert.match(collect(panel('unknown')).join(' '), /MYSTERY/);
    assert.match(collect(panel('sl-empty-error')).join(' '), /Not connected/);
    assert.match(collect(panel('sl-scopes')).join(' '), /Slack app is missing permissions/i);
    assert.match(collect(panel('fl-paired')).join(' '), /Pair another/);
    assert.match(collect(panel('fl-paired')).join(' '), /Only paired people reach the team/);
    assert.equal(findAll(panel('fl-paired'), (n) => n.props['data-dsh-bots-paired'] === 'u2').length, 1);
    assert.equal(findAll(panel('fl-paired'), (n) => n.props['data-dsh-bots-channel-schedules'] === 'fl-paired')[0].props['data-on'], false);
    assert.equal(findAll(panel('fl-paired'), (n) => n.props['data-dsh-bots-invite'])[0].props.href, 'https://example.invalid/invite');
    assert.match(collect(panel('sl-code')).join(' '), /SLACK7/);
    assert.equal(findAll(panel('sl-code'), (n) => n.props['data-dsh-bots-pair-link']).length, 0);
    assert.match(collect(panel('gh-no-repos')).join(' '), /label bots/);
    assert.match(findAll(panel('gh-no-repos'), (n) => n.props['data-dsh-bots-github-repo'])[0].props.href, /label%3Abots$/);

    const nativeFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (!String(url).endsWith('/channels/reconnect')) return nativeFetch(url, init);
      await nativeFetch(url, init);
      return { ok: true, json: async () => ({ ok: false, reason: '' }) };
    };
    findAll(panel('sl-empty-error'), (n) => n.props['data-dsh-bots-channel-reconnect'] === 'sl-empty-error')[0].props.onClick();
    await flush();
    assert.ok(v.posts.some((post) => post.path.endsWith('/channels/reconnect')));
    findAll(panel('sl-code'), (n) => n.type === 'button' && collect(n).join('') === 'Copy')[0].props.onClick();
    v.hooks.runCleanups();
  });
});

test('channels: messages from and to a chat app are marked in the thread and the activity view', async () => {
  await withFixtures(() => {
    MESSAGES.push(
      { id: 'm4', from: 'user', to: 'bot-a', text: 'From my phone', at: Date.now() - 5_000, kind: 'user', via: 'telegram', who: 'Kada' },
      { id: 'm5', from: 'bot-a', to: 'user', text: 'On it.', at: Date.now() - 1_000, kind: 'reply', via: 'telegram' },
    );
  }, async () => {
    const v = await openTab('chat', 'bot-a', {}, async (url) => {
      if (url.endsWith('/tickets/tmissing01')) throw new Error('ticket service unavailable');
    });
    const marks = findAll(v.tree, (n) => n.props['data-dsh-bots-via'] === 'telegram').map((n) => collect(n).join(''));
    assert.deepEqual(marks, ['Telegram · Kada', '→ Telegram']);
    v.hooks.runCleanups();
  });
  const { exports, seen } = await (async () => {
    const loaded = await loadClient();
    const c = fakeContext();
    loaded.exports.apply(c.ctx);
    return { ...loaded, seen: c.seen };
  })();
  void exports;
  const en = seen.locale.dict.en;
  const zh = seen.locale.dict.zh;
  for (const hint of ['token', 'intent', 'conflict', 'duplicate']) assert.ok(en[`channelHint_${hint}`] && zh[`channelHint_${hint}`], hint);
});

test('user message URLs render as safe links in the conversation', async () => {
  await withFixtures(() => MESSAGES.push({ id: 'url-message', from: 'user', to: 'bot-a', text: 'Read https://example.com/spec for context.', at: Date.now(), kind: 'user' }), async () => {
    const v = await openTab('chat', 'bot-a');
    try {
      const link = findAll(v.tree, (node) => node.type === 'a' && node.props.href === 'https://example.com/spec')[0];
      assert.ok(link, 'a bare URL in the user bubble becomes a link');
      assert.equal(link.props.target, '_blank');
      assert.equal(link.props.rel, 'noreferrer noopener');
    } finally {
      v.hooks.runCleanups();
    }
  });
});


// --- usage, memory, topics, settings, model sources ------------------------------------------

async function openView(attr, requestHook, { reactDOM } = {}) {
  const { exports, hooks } = await loadClient({ reactDOM });
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const posts = mockFetch();
  if (requestHook) {
    const fetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const result = await requestHook(String(url), init, posts);
      return result === undefined ? fetch(url, init) : result;
    };
  }
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    return tree;
  };
  findAll(tree, (n) => n.props[attr])[0].props.onClick();
  await rerender();
  return { hooks, posts, panel, get tree() { return tree; }, rerender };
}

test('modal falls back without DOM support and portals into document.body when available', async () => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const cases = [
    { reactDOM: {}, document: { body: {} }, portals: 0 },
    { reactDOM: { createPortal: (node) => node }, document: undefined, portals: 0 },
    { reactDOM: { createPortal: (node) => node }, document: {}, portals: 0 },
    { reactDOM: { createPortal: (node, target) => (targets.push(target), node) }, document: { body: {} }, portals: 1 },
  ];
  const targets = [];
  const views = [];
  try {
    for (const scenario of cases) {
      if (scenario.document === undefined) delete globalThis.document;
      else globalThis.document = scenario.document;
      const view = await openView('data-dsh-bots-usage-entry', undefined, { reactDOM: scenario.reactDOM });
      views.push(view);
      click(view.tree, 'data-dsh-bots-prices');
      await view.rerender(1);
      assert.ok(findAll(view.tree, (node) => node.props.role === 'dialog').length > 0);
      if (scenario.portals) {
        assert.ok(targets.length > 0);
        assert.ok(targets.every((target) => target === scenario.document.body));
      } else assert.equal(targets.length, 0);
    }
  } finally {
    for (const view of views) view.hooks.runCleanups();
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else delete globalThis.document;
  }
});

test('usage: tiles, a stacked chart with legend and hover, tables by bot, model, kind, schedule and recent tasks', async () => {
  const v = await openView('data-dsh-bots-usage-entry');
  const text = collect(v.tree).join(' ');
  assert.match(text, /1\.3M/);
  assert.match(text, /95% of input from cache/);
  assert.match(text, /\$1\.23/);
  assert.match(text, /3\.0K tokens have no price/);
  assert.match(text, /\+25% vs the period before/);
  assert.match(text, /Tokens by bot/);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-usage-col'] !== undefined).length, 7);
  assert.match(text, /Conversations/);
  assert.match(text, /Memory summaries/);
  assert.match(text, /Morning brief/);
  assert.match(text, /From Telegram/);
  assert.match(text, /Running/);
  assert.match(text, /Set price/, 'an unpriced model offers to set a price');
  // Hovering a column shows its breakdown.
  findAll(v.tree, (n) => n.props['data-dsh-bots-usage-col'] === 6)[0].props.onMouseEnter();
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-usage-tip']).length, 1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-usage-chart'])[0].children.find((n) => n.type === 'svg').props.onMouseLeave();
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-usage-tip']).length, 0, 'leaving the chart hides its tooltip');
  const botFilter = () => findAll(v.tree, (n) => n.props['data-dsh-bots-usage-bot'])[0];
  botFilter().props.onChange({ target: { value: 'bot-b' } });
  await v.rerender();
  assert.equal(botFilter().props.value, 'bot-b');
  const botRows = () => findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-usage-bots'])[0], (n) => n.type === 'tr' && typeof n.props.onClick === 'function');
  botRows()[0].props.onClick();
  await v.rerender();
  assert.equal(botFilter().props.value, 'bot-a', 'selecting a bot in the table updates the filter');
  botRows()[0].props.onClick();
  await v.rerender();
  assert.equal(botFilter().props.value, '', 'selecting that bot again clears the filter');
  // The range switch asks the Host again.
  findAll(v.tree, (n) => n.props['data-dsh-bots-range'] === '30d')[0].props.onClick();
  await v.rerender();
  assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-range'] === '30d')[0].props['aria-selected']);
  // Prices.
  findAll(v.tree, (n) => n.props['data-dsh-bots-prices'])[0].props.onClick();
  await v.rerender();
  const prices = collect(v.tree).join(' ');
  assert.match(prices, /Model prices/);
  assert.match(prices, /LiteLLM’s public price list \(1800 models/);
  assert.match(prices, /No price/);
  findAll(findAll(v.tree, (n) => n.props.role === 'dialog')[0], (n) => n.type === 'button' && n.props.title === 'Close')[0].props.onClick();
  await v.rerender();
  const unpriced = findAll(v.tree, (n) => n.type === 'tr' && collect(n).join(' ').includes('mystery-1'))[0];
  findAll(unpriced, (n) => n.type === 'button' && collect(n).join('') === 'Set price')[0].props.onClick();
  await v.rerender();
  const priceForm = () => findAll(v.tree, (n) => n.props['data-dsh-bots-price-form'] === 'mystery-1')[0];
  assert.ok(priceForm(), 'setting a price from the usage table opens that model');
  findAll(priceForm(), (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
  await v.rerender(1);
  assert.equal(priceForm(), undefined, 'Cancel closes the draft price form');
  findAll(findAll(v.tree, (n) => n.props.role === 'dialog')[0], (n) => n.type === 'button' && n.props.title === 'Close')[0].props.onClick();
  v.hooks.runCleanups();
});

test('usage reports distinguish user and bot direct-message triggers and keep platform date failures optional', async () => {
  const savedTasks = USAGE.tasks;
  const oldOffset = Date.prototype.getTimezoneOffset;
  const oldMonth = Date.prototype.getMonth;
  USAGE.tasks = [
    ...savedTasks,
    { id: 'panel-trigger', bot: 'bot-a', title: 'Panel task', trigger: 'panel', start: Date.now(), status: 'done', tokens: 1, cost: {} },
    ...[
      ['dm-user', 'user'],
      ['dm-bot', 'bot-b'],
      ['dm-unknown', 'missing-bot'],
    ].map(([id, from]) => ({ id, bot: 'bot-a', title: id, trigger: 'dm', from, start: Date.now(), status: 'done', tokens: 1, cost: {} })),
  ];
  let v;
  try {
    Date.prototype.getTimezoneOffset = function unavailable() { throw new Error('time zone unavailable'); };
    Date.prototype.getMonth = function unavailable() { throw new Error('date unavailable'); };
    v = await openView('data-dsh-bots-usage-entry');
    const rows = Object.fromEntries(findAll(v.tree, (node) => node.props['data-dsh-bots-usage-task']).map((node) => [node.props['data-dsh-bots-usage-task'], collect(node).join(' ')]));
    assert.match(rows['dm-user'], /From you/);
    assert.match(rows['dm-bot'], /From @bob/);
    assert.match(rows['dm-unknown'], /From @\?/);
    assert.match(rows['panel-trigger'], /From you/);
    assert.match(collect(v.tree).join(' '), /Tokens by bot/);
  } finally {
    v?.hooks.runCleanups();
    USAGE.tasks = savedTasks;
    Date.prototype.getTimezoneOffset = oldOffset;
    Date.prototype.getMonth = oldMonth;
  }
});

test('usage reveals older tasks and opens both task rows and their latest runs', async () => {
  const savedTickets = USAGE.tickets;
  const savedTasks = USAGE.tasks;
  USAGE.tickets = Array.from({ length: 9 }, (_, i) => ({ id: i === 0 ? 'tworking1' : `usage-${i}`, title: `Usage task ${i}`, bot: 'bot-a', stage: 'done', runs: 1, tokens: 20, cost: {} }));
  USAGE.tasks = USAGE.tasks.map((task, i) => i === 0 ? { ...task, ticket: 'tworking1' } : task);
  const views = [];
  try {
    const list = await openView('data-dsh-bots-usage-entry');
    views.push(list);
    const rows = () => findAll(list.tree, (n) => n.props['data-dsh-bots-usage-ticket']);
    assert.equal(rows().length, 8);
    findAll(list.tree, (n) => n.props['data-dsh-bots-usage-more-tasks'])[0].props.onClick();
    await list.rerender(1);
    assert.equal(rows().length, 9, 'the usage page expands beyond the first eight tasks');
    findAll(list.tree, (n) => n.props['data-dsh-bots-usage-more-tasks'])[0].props.onClick();
    await list.rerender(1);
    assert.equal(rows().length, 8, 'the task table can be collapsed again');
    list.hooks.runCleanups();

    const taskRow = await openView('data-dsh-bots-usage-entry');
    views.push(taskRow);
    findAll(taskRow.tree, (n) => n.props['data-dsh-bots-usage-ticket'] === 'tworking1')[0].props.onClick();
    await taskRow.rerender(4);
    assert.equal(findAll(taskRow.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tworking1').length, 1);
    taskRow.hooks.runCleanups();

    const runRow = await openView('data-dsh-bots-usage-entry');
    views.push(runRow);
    findAll(runRow.tree, (n) => n.props['data-dsh-bots-usage-run-task'] === 'tworking1')[0].props.onClick();
    await runRow.rerender(4);
    assert.equal(findAll(runRow.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tworking1').length, 1);
  } finally {
    for (const view of views) view.hooks.runCleanups();
    if (savedTickets === undefined) delete USAGE.tickets;
    else USAGE.tickets = savedTickets;
    USAGE.tasks = savedTasks;
  }
});

test('usage handles an unavailable service, zero activity, and sparse rows', async () => {
  const unavailable = await openView('data-dsh-bots-usage-entry', async (url) => {
    if (url.includes('/usage?')) return { ok: false, status: 503, json: async () => null };
    return undefined;
  });
  try {
    assert.ok(collect(unavailable.tree).join(' ').includes('Bots are not reachable.'));
  } finally {
    unavailable.hooks.runCleanups();
  }

  const saved = {
    totals: USAGE.totals,
    prev: USAGE.prev,
    bots: USAGE.bots,
    models: USAGE.models,
    kinds: USAGE.kinds,
    schedules: USAGE.schedules,
    tasks: USAGE.tasks,
    tickets: USAGE.tickets,
    bobName: BOTS[1].name,
  };
  try {
    const totals = { tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0, cost: {}, unpriced: 0, tasks: 0 };
    USAGE.totals = totals;
    USAGE.prev = { tokens: 0, tasks: 0 };
    USAGE.bots = [];
    USAGE.models = [];
    USAGE.kinds = [];
    USAGE.schedules = [];
    USAGE.tasks = [];
    USAGE.tickets = [];
    BOTS[1].name = '';

    const idle = await openView('data-dsh-bots-usage-entry');
    assert.ok(collect(idle.tree).join(' ').includes('No model calls in this period yet.'));
    assert.equal(findAll(idle.tree, (node) => node.props['data-dsh-bots-usage-chart']).length, 0);
    assert.ok(collect(findAll(idle.tree, (node) => node.props['data-dsh-bots-usage-bot'])[0]).join(' ').includes('@bob'));
    idle.hooks.runCleanups();

    USAGE.totals = { ...totals, calls: 1 };
    USAGE.tickets = [{ id: 'usage-no-run-count', title: 'A legacy ticket', bot: 'bot-b', stage: 'done', tokens: 0, cost: {} }];
    const sparse = await openView('data-dsh-bots-usage-entry');
    const ticketRow = findAll(sparse.tree, (node) => node.props['data-dsh-bots-usage-ticket'] === 'usage-no-run-count')[0];
    assert.equal(collect(findAll(ticketRow, (node) => node.type === 'td')[1]).join(''), '0');
    assert.equal(findAll(sparse.tree, (node) => node.props['data-dsh-bots-usage-schedules']).length, 0);
    assert.equal(findAll(sparse.tree, (node) => node.props['data-dsh-bots-usage-tasks']).length, 0, 'no recent-run table is rendered when there are no runs');

    USAGE.tasks = [{ id: 'usage-error-run', bot: 'bot-a', trigger: 'chat', title: 'An error run', start: Date.now(), end: Date.now(), status: 'error', tokens: 0, calls: 0, cost: {} }];
    await sparse.rerender(1);
    const failedRun = findAll(sparse.tree, (node) => node.props['data-dsh-bots-usage-task'] === 'usage-error-run')[0];
    assert.ok(collect(failedRun).join(' ').includes('Failed'));
    sparse.hooks.runCleanups();
  } finally {
    USAGE.totals = saved.totals;
    USAGE.prev = saved.prev;
    USAGE.bots = saved.bots;
    USAGE.models = saved.models;
    USAGE.kinds = saved.kinds;
    USAGE.schedules = saved.schedules;
    USAGE.tasks = saved.tasks;
    if (saved.tickets === undefined) delete USAGE.tickets;
    else USAGE.tickets = saved.tickets;
    BOTS[1].name = saved.bobName;
  }
});

test('restoring the catalog price submits the selected model name', async () => {
  const saved = PRICES.models;
  PRICES.models = [{ model: 'custom-model', provider: 'local', price: { input: 1, cacheRead: 0.25, output: 2, currency: 'CNY', source: 'user' } }];
  let hooks;
  try {
    const v = await openView('data-dsh-bots-usage-entry');
    hooks = v.hooks;
    click(v.tree, 'data-dsh-bots-prices');
    await v.rerender();
    const modal = () => findAll(v.tree, (n) => n.props.role === 'dialog')[0];
    findAll(modal(), (n) => n.type === 'button' && collect(n).join('') === 'Set price')[0].props.onClick();
    await v.rerender();
    const form = () => findAll(v.tree, (n) => n.props['data-dsh-bots-price-form'] === 'custom-model')[0];
    assert.deepEqual(findAll(form(), (n) => n.type === 'input').map((n) => n.props.value), ['1', '0.25', '2']);
    assert.equal(findAll(form(), (n) => n.type === 'select')[0].props.value, 'CNY');
    findAll(form(), (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
    await v.rerender();
    findAll(modal(), (n) => n.type === 'button' && collect(n).join('') === 'Use the price list')[0].props.onClick();
    await v.rerender();
    assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/prices')).at(-1).body, { model: 'custom-model', price: null });
  } finally {
    if (hooks) hooks.runCleanups();
    PRICES.models = saved;
  }
});

test('model price overrides retain edits when saving fails and can be retried', async () => {
  const saved = PRICES.models;
  PRICES.models = [{ model: 'custom-model', provider: 'local', price: null }];
  let hooks;
  try {
    const v = await openView('data-dsh-bots-usage-entry');
    hooks = v.hooks;
    click(v.tree, 'data-dsh-bots-prices');
    await v.rerender();
    const modal = () => findAll(v.tree, (n) => n.props.role === 'dialog')[0];
    findAll(modal(), (n) => n.type === 'button' && collect(n).join('') === 'Set price')[0].props.onClick();
    await v.rerender(1);
    const form = () => findAll(v.tree, (n) => n.props['data-dsh-bots-price-form'] === 'custom-model')[0];
    const edit = async (node, value) => {
      node.props.onChange({ target: { value } });
      await v.rerender(1);
    };
    await edit(findAll(form(), (n) => n.type === 'input')[0], '1.5');
    await edit(findAll(form(), (n) => n.type === 'input')[1], '0.1');
    await edit(findAll(form(), (n) => n.type === 'input')[2], '6');
    findAll(form(), (n) => n.type === 'select')[0].props.onChange({ target: { value: 'CNY' } });
    await v.rerender(1);

    const baseFetch = globalThis.fetch;
    let fail = true;
    globalThis.fetch = async (url, init) => {
      const response = await baseFetch(url, init);
      if (fail && init?.method === 'POST' && String(url).endsWith('/prices')) return { ...response, json: async () => ({ ok: false, reason: 'read-only' }) };
      return response;
    };
    try {
      findAll(form(), (n) => n.type === 'button' && collect(n).join('') === 'Save')[0].props.onClick();
      await v.rerender(2);
      assert.match(collect(v.tree).join(' '), /read-only/);
      assert.equal(form() !== undefined, true, 'the form remains available after a rejected save');
      fail = false;
      findAll(form(), (n) => n.type === 'button' && collect(n).join('') === 'Save')[0].props.onClick();
      await v.rerender(2);
      assert.equal(form(), undefined, 'a successful retry closes the editor');
      assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/prices')).at(-1).body, { model: 'custom-model', price: { input: 1.5, output: 6, cacheRead: 0.1, currency: 'CNY' } });
    } finally {
      globalThis.fetch = baseFetch;
    }

    const refresh = findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Refresh the price list')[0];
    refresh.props.onClick();
    await v.rerender();
    assert.ok(v.posts.some((p) => p.path.endsWith('/prices/refresh')));
    findAll(v.tree, (n) => n.type === 'button' && n.props.title === 'Close')[0].props.onClick();
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-price-table']).length, 0, 'closing the dialog returns to usage');
  } finally {
    if (hooks) hooks.runCleanups();
    PRICES.models = saved;
  }
});

test('memory tab: notes with pin and delete, recent work, topics and a new-topic button', async () => {
  const v = await openTab('memory', 'bot-a');
  const text = collect(v.tree).join(' ');
  assert.match(text, /What Ada remembers/);
  assert.match(text, /Kada prefers short answers/);
  assert.match(text, /after a task/);
  assert.match(text, /Sent the morning brief with three items/);
  assert.match(text, /runs: 3/);
  assert.match(text, /after a quiet spell/);
  assert.match(text, /Plan the launch · Weekly review/);
  assert.match(text, /Memory work runs on each bot’s own model/);
  // Pinned notes sort first.
  const notes = findAll(v.tree, (n) => n.props['data-dsh-bots-note']).map((n) => n.props['data-dsh-bots-note']);
  assert.deepEqual(notes, ['n-2', 'n-1']);
  findAll(v.tree, (n) => n.props['data-dsh-bots-note-pin'] === 'n-1')[0].props.onClick();
  findAll(v.tree, (n) => n.props['data-dsh-bots-note-delete'] === 'n-2')[0].props.onClick();
  findAll(v.tree, (n) => n.props['data-dsh-bots-new-topic'] === 'memory')[0].props.onClick();
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/memory/put')).body, { scope: 'bot-a', note: { id: 'n-1', pinned: true } });
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/memory/delete')).body, { scope: 'bot-a', id: 'n-2' });
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/topic/new')).body, { id: 'bot-a' });
  findAll(v.tree, (n) => n.type === 'button' && collect(n).join(' ').includes('Memory work runs on each bot’s own model'))[0].props.onClick();
  await v.rerender(1);
  assert.ok(findAll(v.tree, (n) => n.props.role === 'dialog').length > 0, 'the memory model link opens settings');
  v.hooks.runCleanups();
});

test('memory notes can be edited, cancelled, and saved with a new expiry date', async () => {
  const v = await openTab('memory', 'bot-a');
  const row = (id = 'n-1') => findAll(v.tree, (n) => n.props['data-dsh-bots-note'] === id)[0];
  findAll(row(), (n) => n.type === 'span' && collect(n).join('') === 'Kada prefers short answers.')[0].props.onClick();
  await v.rerender(1);
  const cancel = findAll(row(), (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0];
  cancel.props.onClick();
  await v.rerender(1);
  assert.equal(findAll(row(), (n) => n.props['data-dsh-bots-note-save']).length, 0, 'Cancel leaves the note unchanged');

  findAll(row(), (n) => n.type === 'span' && collect(n).join('') === 'Kada prefers short answers.')[0].props.onClick();
  await v.rerender(1);
  const text = () => findAll(row(), (n) => n.type === 'input' && n.props.type !== 'date')[0];
  text().props.onChange({ target: { value: 'Kada prefers concise answers.' } });
  await v.rerender(1);
  findAll(row(), (n) => n.props['data-dsh-bots-note-edit-until'] === 'n-1')[0].props.onChange({ target: { value: '2027-01-31' } });
  await v.rerender(1);
  text().props.onKeyDown({ key: 'Enter', isComposing: true });
  assert.equal(v.posts.filter((p) => p.path.endsWith('/memory/put')).length, 0, 'IME composition does not save early');
  text().props.onKeyDown({ key: 'Enter', isComposing: false });
  await v.rerender(2);
  assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/memory/put')).at(-1).body, {
    scope: 'bot-a', note: { id: 'n-1', text: 'Kada prefers concise answers.', until: '2027-01-31' },
  });
  findAll(row(), (n) => n.type === 'span' && collect(n).join('') === 'Kada prefers short answers.')[0].props.onClick();
  await v.rerender(1);
  text().props.onChange({ target: { value: 'Kada prefers short and clear answers.' } });
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-note-save', 'n-1');
  await v.rerender(2);
  assert.equal(v.posts.filter((p) => p.path.endsWith('/memory/put')).at(-1).body.note.text, 'Kada prefers short and clear answers.');
  v.hooks.runCleanups();
});

test('memory notes can be added by Enter, typed, and filtered when the list is long', async () => {
  const saved = BOT_MEMORY.notes;
  BOT_MEMORY.notes = Array.from({ length: 9 }, (_, i) => ({ id: `long-${i}`, text: `Reference note ${i}`, kind: 'fact', source: 'user', at: i, updated: i }));
  let hooks;
  try {
    const v = await openTab('memory', 'bot-a');
    hooks = v.hooks;
    const notes = () => findAll(v.tree, (n) => n.props['data-dsh-bots-notes'] === 'bot-a')[0];
    const box = () => findAll(notes(), (n) => n.props['data-dsh-bots-note-input'])[0];
    box().props.onChange({ target: { value: 'A useful release lesson' } });
    await v.rerender(1);
    findAll(notes(), (n) => n.type === 'select')[0].props.onChange({ target: { value: 'lesson' } });
    await v.rerender(1);
    box().props.onKeyDown({ key: 'Enter', isComposing: true });
    assert.equal(v.posts.filter((p) => p.path.endsWith('/memory/put')).length, 0, 'IME composition does not add a note');
    box().props.onKeyDown({ key: 'Enter', isComposing: false });
    await v.rerender(2);
    assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/memory/put')).at(-1).body, {
      scope: 'bot-a', note: { text: 'A useful release lesson', kind: 'lesson' },
    });
    const filter = findAll(notes(), (n) => n.type === 'input' && n.props.placeholder === 'Filter notes')[0];
    assert.ok(filter, 'long lists expose a filter');
    filter.props.onChange({ target: { value: 'Reference note 6' } });
    await v.rerender(1);
    assert.deepEqual(findAll(notes(), (n) => n.props['data-dsh-bots-note']).map((n) => n.props['data-dsh-bots-note']), ['long-6']);
  } finally {
    if (hooks) hooks.runCleanups();
    BOT_MEMORY.notes = saved;
  }
});

test('team memory: shared notes, digests, journal, and consolidating now', async () => {
  const v = await openView('data-dsh-bots-memory-entry');
  const text = collect(v.tree).join(' ');
  assert.match(text, /Team memory/);
  // 0.16: a note's last day, and the projects' memory with their own notes.
  assert.match(text, /until 2999-01-01/);
  assert.match(text, /past its day \(2001-01-01\)/);
  assert.match(text, /Project memory/);
  const pick = findAll(v.tree, (n) => n.props['data-dsh-bots-project-memory-pick'])[0];
  assert.deepEqual(findAll(pick, (n) => n.type === 'option').map((o) => collect(o).join('')), ['OPC · One-person company (1)', 'WEB · Website']);
  pick.props.onChange({ target: { value: 'pjweb00001' } });
  await v.rerender(2);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-project-memory-pick'])[0].props.value, 'pjweb00001', 'the project picker switches the notes panel');
  findAll(v.tree, (n) => n.props['data-dsh-bots-project-memory-pick'])[0].props.onChange({ target: { value: 'pjopc00001' } });
  await v.rerender(2);
  assert.match(text, /Pricing is in USD only/);
  findAll(v.tree, (n) => n.props['data-dsh-bots-note-input'] && findAll(v.tree, (m) => m.props['data-dsh-bots-notes'] === 'pjopc00001').length)[0];
  const notes = findAll(v.tree, (n) => n.props['data-dsh-bots-notes'] === 'pjopc00001')[0];
  findAll(notes, (n) => n.props['data-dsh-bots-note-input'])[0].props.onChange({ target: { value: 'Launch is on 12/1.' } });
  await v.rerender(1);
  const notes2 = findAll(v.tree, (n) => n.props['data-dsh-bots-notes'] === 'pjopc00001')[0];
  findAll(notes2, (n) => n.props['data-dsh-bots-note-until'])[0].props.onChange({ target: { value: '2026-12-01' } });
  await v.rerender(1);
  findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-notes'] === 'pjopc00001')[0], (n) => n.props['data-dsh-bots-note-add'])[0].props.onClick();
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/memory/put')).body, { scope: 'pjopc00001', note: { text: 'Launch is on 12/1.', kind: 'fact', until: '2026-12-01' } });
  assert.match(text, /The company is called Acme/);
  assert.match(text, /2026-11-15/);
  assert.match(text, /Last consolidated/);
  assert.match(text, /every day at 03:00/);
  findAll(v.tree, (n) => n.props['data-dsh-bots-dream'])[0].props.onClick();
  await v.rerender();
  assert.ok(v.posts.some((p) => p.path.endsWith('/memory/dream')));
  assert.match(collect(v.tree).join(' '), /Consolidated 0 bots/, 'a successful consolidation reports the empty result');
  findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Settings')[0].props.onClick();
  await v.rerender(1);
  assert.ok(findAll(v.tree, (n) => n.props.role === 'dialog').length > 0, 'team memory can open settings');
  v.hooks.runCleanups();
});

test('team memory reports a partial consolidation failure from the Host result', async () => {
  const v = await openView('data-dsh-bots-memory-entry', async (url, init) => {
    if (url.endsWith('/memory/dream') && init?.method === 'POST') {
      return { ok: true, json: async () => ({ ok: true, result: { errors: [{ reason: 'bot offline' }] } }) };
    }
    return undefined;
  });
  try {
    findAll(v.tree, (node) => node.props['data-dsh-bots-dream'])[0].props.onClick();
    await v.rerender(3);
    const toast = findAll(v.tree, (node) => node.props['data-dsh-bots-toast'])[0];
    assert.equal(toast.props['data-dsh-bots-toast'], 'error');
    assert.match(collect(toast).join(' '), /Consolidation finished with a problem: bot offline/);
  } finally {
    v.hooks.runCleanups();
  }
});

test('team memory reports bot and digest counts from a complete consolidation result', async () => {
  const v = await openView('data-dsh-bots-memory-entry', async (url, init) => {
    if (url.endsWith('/memory/dream') && init?.method === 'POST') {
      return { ok: true, json: async () => ({ ok: true, result: { errors: [], bots: [{ id: 'bot-a' }, { id: 'bot-b' }], digest: { date: '2026-12-01' } } }) };
    }
    return undefined;
  });
  try {
    findAll(v.tree, (node) => node.props['data-dsh-bots-dream'])[0].props.onClick();
    await v.rerender(3);
    const toast = findAll(v.tree, (node) => node.props['data-dsh-bots-toast'])[0];
    assert.equal(toast.props['data-dsh-bots-toast'], 'ok');
    assert.match(collect(toast).join(' '), /Consolidated 2 bots and wrote the digest/);
  } finally {
    v.hooks.runCleanups();
  }
});

test('settings: topics and memory controls save as one patch', async () => {
  const v = await openView('data-dsh-bots-settings');
  const text = collect(v.tree).join(' ');
  assert.match(text, /Bots settings/);
  assert.match(text, /New topic after this many quiet hours/);
  assert.match(text, /Model for memory work/);
  findAll(v.tree, (n) => n.props['data-dsh-bots-setting'] === 'idleHours')[0].props.onChange({ target: { value: '3' } });
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-setting'] === 'maxContextK')[0].props.onChange({ target: { value: '512' } });
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-setting'] === 'auto')[0].props.onClick();
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-setting'] === 'memoryModel')[0].props.onChange({ target: { value: 'p::m' } });
  await v.rerender(1);
  const dream = () => findAll(v.tree, (n) => n.props['data-dsh-bots-setting'] === 'dream')[0];
  dream().props.onClick();
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props.type === 'time' && n.props.disabled).length, 1, 'turning off dream work disables its time');
  dream().props.onClick();
  await v.rerender(1);
  findAll(v.tree, (n) => n.props.type === 'time')[0].props.onChange({ target: { value: '04:30' } });
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-settings-save'])[0].props.onClick();
  await v.rerender();
  const post = v.posts.find((p) => p.path.endsWith('/settings'));
  assert.deepEqual(post.body.patch.topics, { idleHours: 3, maxContextK: 512 });
  assert.deepEqual(post.body.patch.memory, { auto: false, model: { provider: 'p', model: 'm' }, dream: true, dreamTime: '04:30' });
  v.hooks.runCleanups();
});

test('saving settings applies the returned bot-message level to the cached chat state', async () => {
  const v = await openView('data-dsh-bots-settings');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/settings') && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      v.posts.push({ path: String(url), body });
      return { ok: true, json: async () => ({ ok: true, settings: { display: { botMessages: 'full' } } }) };
    }
    return originalFetch(url, init);
  };
  try {
    findAll(v.tree, (n) => n.props['data-dsh-bots-settings-save'])[0].props.onClick();
    await v.rerender();
    assert.ok(v.posts.some((post) => post.path.endsWith('/settings')));
    findAll(v.tree, (n) => n.props['data-dsh-bots-tab'] === 'chat')[0].props.onClick();
    await v.rerender();
    const groups = findAll(v.tree, (n) => n.props['data-dsh-bots-traffic']);
    assert.ok(groups.length > 0);
    assert.ok(groups.every((group) => group.props['data-level'] === 'full'));
  } finally {
    globalThis.fetch = originalFetch;
    v.hooks.runCleanups();
  }
});

test('chat: a topic divider and a new-topic button; the profile groups models and offers model sources', async () => {
  MESSAGES.push({ id: 'm4', from: 'system', to: 'bot-a', text: 'context', at: Date.now(), kind: 'topic' });
  BOTS[0].topic = { startedAt: Date.now() - 60_000, tasks: 2, context: 12_000 };
  try {
    const v = await openTab('chat', 'bot-a');
    let text = collect(v.tree).join(' ');
    assert.match(text, /New topic · the conversation grew large/);
    // The thread keeps itself at the bottom: it follows its own scrolling and holds what it observes.
    const [box] = findAll(v.tree, (n) => n.props['data-dsh-bots-thread'] === 'bot-a');
    assert.equal(typeof box.props.onScroll, 'function');
    assert.ok(box.props.ref && box.children[0].props.ref, 'the box and its content are both referenced');
    assert.match(text, /This topic: 12K context · runs: 2/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-new-topic'] === 'chat')[0].props.disabled, true, 'not while the bot is running');
    const p = await openTab('profile', 'bot-b');
    text = collect(p.tree).join(' ');
    assert.match(text, /Model sources/);
    findAll(p.tree, (n) => n.props['data-dsh-bots-model-sources'])[0].props.onClick();
    await p.rerender();
    text = collect(p.tree).join(' ');
    assert.match(text, /Your endpoints/);
    assert.match(text, /Local/);
    assert.match(text, /Codex CLI · ChatGPT/);
    assert.match(text, /k@example\.com · pro/);
    assert.match(text, /Anthropic allows a Claude subscription only in Claude Code/);
    findAll(p.tree, (n) => n.props['data-dsh-bots-login-connect'] === 'codex')[0].props.onClick();
    findAll(p.tree, (n) => n.props['data-dsh-bots-add-endpoint'])[0].props.onClick();
    await p.rerender();
    assert.equal(findAll(p.tree, (n) => n.props['data-dsh-bots-endpoint-form'] === 'new').length, 1);
    assert.deepEqual(p.posts.find((x) => x.path.endsWith('/models/login/connect')).body, { id: 'codex' });
    p.hooks.runCleanups();
    v.hooks.runCleanups();
  } finally {
    MESSAGES.pop();
    delete BOTS[0].topic;
  }
});

test('custom model endpoints can discover models and save a validated selection', async () => {
  const v = await openTab('profile', 'bot-b');
  findAll(v.tree, (n) => n.props['data-dsh-bots-model-sources'])[0].props.onClick();
  await v.rerender();
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-endpoint'])[0].props.onClick();
  await v.rerender();
  let initialForm = findAll(v.tree, (n) => n.props['data-dsh-bots-endpoint-form'] === 'new')[0];
  const apiPicker = findAll(initialForm, (n) => n.props['data-dsh-bots-ep'] === 'api')[0];
  apiPicker.props.onChange({ target: { value: 'anthropic-messages' } });
  await v.rerender(1);
  assert.equal(findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-endpoint-form'] === 'new')[0], (n) => n.props['data-dsh-bots-ep'] === 'api')[0].props.value, 'anthropic-messages');
  findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-endpoint-form'] === 'new')[0], (n) => n.props['data-dsh-bots-ep'] === 'api')[0].props.onChange({ target: { value: 'openai-completions' } });
  await v.rerender(1);
  initialForm = findAll(v.tree, (n) => n.props['data-dsh-bots-endpoint-form'] === 'new')[0];
  findAll(initialForm, (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-endpoint-form'] === 'new').length, 0, 'Cancel closes a new endpoint draft');
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-endpoint'])[0].props.onClick();
  await v.rerender(1);

  const baseFetch = globalThis.fetch;
  let fetchResult = { ok: false, reason: 'provider unavailable' };
  let saveResult = { ok: false, reason: 'invalid credentials' };
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    const response = await baseFetch(url, init);
    if (path.endsWith('/models/custom/test')) return { ok: true, json: async () => fetchResult };
    if (path.endsWith('/models/custom/save')) return { ok: true, json: async () => saveResult };
    return response;
  };

  try {
    const field = (name) => findAll(v.tree, (n) => n.props['data-dsh-bots-ep'] === name)[0];
    const change = async (name, value) => {
      field(name).props.onChange({ target: { value } });
      await v.rerender(1);
    };
    await change('name', 'QA Gateway');
    await change('baseURL', 'https://gateway.example/v1');
    await change('key', 'secret-token');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ep-save'])[0].props.disabled, true, 'models are required before saving');

    findAll(v.tree, (n) => n.props['data-dsh-bots-ep-fetch'])[0].props.onClick();
    await v.rerender(2);
    assert.match(collect(v.tree).join(' '), /provider unavailable/);

    fetchResult = { ok: true, models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }, { id: 'qwen', name: 'Qwen' }] };
    findAll(v.tree, (n) => n.props['data-dsh-bots-ep-fetch'])[0].props.onClick();
    await v.rerender(2);
    const [form] = findAll(v.tree, (n) => n.props['data-dsh-bots-endpoint-form'] === 'new');
    const choices = findAll(form, (n) => n.type === 'input' && n.props.type === 'checkbox');
    assert.equal(choices.length, 2);
    choices[0].props.onChange({ target: { checked: true } });
    await v.rerender(1);
    await change('models', 'deepseek-chat, manual-model, manual-model');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ep-save'])[0].props.disabled, false);

    findAll(v.tree, (n) => n.props['data-dsh-bots-ep-save'])[0].props.onClick();
    await v.rerender(2);
    assert.match(collect(v.tree).join(' '), /invalid credentials/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-endpoint-form'] === 'new').length, 1, 'a failed save keeps the form open');

    saveResult = { ok: true };
    findAll(v.tree, (n) => n.props['data-dsh-bots-ep-save'])[0].props.onClick();
    await v.rerender(3);
    const save = v.posts.find((post) => post.path.endsWith('/models/custom/save'));
    assert.deepEqual(save.body, {
      name: 'QA Gateway', api: 'openai-completions', baseURL: 'https://gateway.example/v1', key: 'secret-token',
      models: ['deepseek-chat', 'manual-model'],
    });
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-endpoint-form'] === 'new').length, 0);
  } finally {
    v.hooks.runCleanups();
    globalThis.fetch = baseFetch;
  }
});

test('custom model endpoints support editing and confirmed deletion', async () => {
  const v = await openTab('profile', 'bot-b');
  findAll(v.tree, (n) => n.props['data-dsh-bots-model-sources'])[0].props.onClick();
  await v.rerender();
  const endpoint = () => findAll(v.tree, (n) => n.props['data-dsh-bots-endpoint'] === 'bots-local')[0];
  findAll(endpoint(), (n) => n.type === 'button' && collect(n).join('') === 'Edit')[0].props.onClick();
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ep'] === 'name')[0].props.disabled, true, 'an endpoint route keeps its name stable while editing');
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ep'] === 'key')[0].props.value, '', 'the stored key is never shown in the form');
  findAll(v.tree, (n) => n.props['data-dsh-bots-ep-save'])[0].props.onClick();
  await v.rerender(3);
  const edit = v.posts.find((post) => post.path.endsWith('/models/custom/save'));
  assert.equal(edit.body.route, 'bots-local');
  assert.equal(edit.body.key, '');

  const baseFetch = globalThis.fetch;
  let deleteResult = { ok: false, reason: 'endpoint is still in use' };
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    const response = await baseFetch(url, init);
    if (path.endsWith('/models/custom/delete')) return { ok: true, json: async () => deleteResult };
    return response;
  };
  try {
    findAll(endpoint(), (n) => n.props['data-dsh-bots-endpoint-remove'] === 'bots-local')[0].props.onClick();
    await v.rerender(1);
    assert.match(collect(endpoint()).join(' '), /Remove it\?/);
    let remove = findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Remove')[0];
    remove.props.onClick();
    await v.rerender(2);
    assert.match(collect(v.tree).join(' '), /endpoint is still in use/);
    assert.match(collect(endpoint()).join(' '), /Remove it\?/, 'a failed delete keeps its confirmation open so it can be retried');
    deleteResult = { ok: true };
    remove = findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Remove')[0];
    remove.props.onClick();
    await v.rerender(3);
    assert.equal(v.posts.filter((post) => post.path.endsWith('/models/custom/delete')).length, 2);
    assert.doesNotMatch(collect(endpoint()).join(' '), /Remove it\?/, 'a successful delete clears the confirmation');

    findAll(endpoint(), (n) => n.props['data-dsh-bots-endpoint-remove'] === 'bots-local')[0].props.onClick();
    await v.rerender(1);
    findAll(endpoint(), (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
    await v.rerender(1);
    assert.doesNotMatch(collect(endpoint()).join(' '), /Remove it\?/, 'Cancel closes the delete confirmation');
  } finally {
    v.hooks.runCleanups();
    globalThis.fetch = baseFetch;
  }
});

test('model sources can disconnect a linked login', async () => {
  const saved = SOURCES.logins;
  SOURCES.logins = saved.map((login) => login.id === 'codex' ? { ...login, connected: true } : login);
  let v;
  try {
    v = await openTab('profile', 'bot-b');
    findAll(v.tree, (n) => n.props['data-dsh-bots-model-sources'])[0].props.onClick();
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-login-disconnect'] === 'codex')[0].props.onClick();
    await v.rerender(2);
    assert.deepEqual(v.posts.find((post) => post.path.endsWith('/models/login/disconnect')).body, { id: 'codex' });
  } finally {
    if (v) v.hooks.runCleanups();
    SOURCES.logins = saved;
  }
});

test('the model picker groups by provider and shows the thinking levels of the chosen model', async () => {
  const saved = CATALOG.models;
  CATALOG.models = [
    { provider: 'p', model: 'm', label: 'P · M', group: 'P', name: 'M', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high', context: 1_000_000 },
    { provider: 'bots-local', model: 'qwen', label: 'Local · qwen', group: 'Local', name: 'qwen', source: 'custom' },
  ];
  CATALOG.defaultModel = { provider: 'p', model: 'm' };
  try {
    const v = await openTab('profile', 'bot-b');
    const groups = findAll(v.tree, (n) => n.type === 'optgroup').map((n) => n.props.label);
    assert.deepEqual(groups, ['P', 'Local · your endpoint']);
    const text = collect(v.tree).join(' ');
    assert.match(text, /Harness default \(m\)/);
    assert.match(text, /P · context window 1\.0M tokens/);
    const effort = findAll(v.tree, (n) => n.props['data-dsh-bots-effort'])[0];
    assert.ok(effort);
    effort.props.onChange({ target: { value: 'low' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-save'])[0].props.onClick();
    await v.rerender();
    assert.deepEqual(v.posts.find((x) => x.path.endsWith('/save')).body.bot.model, { provider: 'p', model: 'm', reasoningEffort: 'low' });
    v.hooks.runCleanups();
  } finally {
    CATALOG.models = saved;
    delete CATALOG.defaultModel;
  }
});

// --- tasks, the dispatcher's mode, the router notice ------------------------------------------

/** Run `fn` with extra fields on the shared fixtures, put back afterwards. */
async function withTaskState(patch, fn) {
  const saved = { state: { ...STATE }, bots: BOTS.map((b) => ({ tickets: b.tickets, tools: b.tools })) };
  Object.assign(STATE, patch.state ?? {});
  (patch.bots ?? []).forEach((p, i) => p && Object.assign(BOTS[i], p));
  try {
    await fn();
  } finally {
    for (const k of Object.keys(STATE)) if (!(k in saved.state)) delete STATE[k];
    Object.assign(STATE, saved.state);
    BOTS.forEach((b, i) => {
      if (saved.bots[i].tickets === undefined) delete b.tickets;
      else b.tickets = saved.bots[i].tickets;
      b.tools = saved.bots[i].tools;
    });
  }
}
const ATTENTION = TICKETS.filter((r) => ['question', 'failed', 'stalled'].includes(r.stage));
const TASK_COUNTS = { bots: [null, { tickets: { working: 1, question: 1, stalled: 0, queued: 0 } }, { tickets: { working: 0, question: 0, stalled: 1, queued: 1 } }] };
const click = (tree, attr, value = true) => {
  const [node] = findAll(tree, (n) => (value === true ? Boolean(n.props[attr]) : n.props[attr] === value));
  assert.ok(node, `${attr}=${value}`);
  node.props.onClick?.({ stopPropagation() {} });
};
const confirmButton = (tree) => findAll(tree, (n) => n.type === 'button' && n.props.className === 'dshb-btn dshb-btn-primary dshb-btn-danger')[0];

test('tasks: the rail badge counts what needs you; the view groups needs you, in progress and recently done', async () => {
  await withTaskState({ state: { attention: ATTENTION }, ...TASK_COUNTS }, async () => {
    const v = await openView('data-dsh-bots-tasks-entry');
    const [badge] = findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-badge'] !== undefined);
    assert.equal(badge.props['data-dsh-bots-tasks-badge'], 3);
    assert.equal(collect(badge).join(''), '3');
    assert.equal(badge.props['aria-label'], '3 need you');
    const groups = findAll(v.tree, (n) => n.props['data-dsh-bots-task-group']).map((n) => [n.props['data-dsh-bots-task-group'], findAll(n, (x) => x.props['data-dsh-bots-task']).map((x) => x.props['data-dsh-bots-task'])]);
    assert.deepEqual(groups, [
      ['needs', ['tquestion', 'tfailed01', 'tstalled1']],
      ['progress', ['tqueued01', 'tworking1']],
      ['done', ['tdone0001', 'tstopped1']],
    ]);
    const row = findAll(v.tree, (n) => n.props['data-dsh-bots-task'] === 'tquestion')[0];
    const text = collect(row).join(' ');
    assert.match(text, /Which logo do you prefer\?/);
    assert.match(text, /Needs your answer/);
    assert.match(text, /Bob/);
    assert.match(text, /asked by Ada/);
    assert.match(text, /Telegram/);
    assert.match(text, /2 min ago/);
    assert.match(text, /Blue or green\?/);
    assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-task'] === 'tstalled1')[0]).join(' '), /asked by you .*Panel/);
    // Filtering by bot asks the Host for that bot's tasks.
    const fetched = [];
    const inner = globalThis.fetch;
    globalThis.fetch = (url, init) => (fetched.push(String(url)), inner(url, init));
    findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-bot'])[0].props.onChange({ target: { value: 'bot-c' } });
    await v.rerender();
    assert.ok(fetched.includes('/__dsh_bots/tickets?limit=200&bot=bot-c'), fetched.join(', '));
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-task']).map((n) => n.props['data-dsh-bots-task']), ['tstalled1', 'tqueued01', 'tstopped1']);
    v.hooks.runCleanups();
  });
  // No tasks at all: one empty state; per-section words when only some are empty.
  const saved = TICKETS.splice(0);
  try {
    const v = await openView('data-dsh-bots-tasks-entry');
    const text = collect(v.tree).join(' ');
    assert.match(text, /No tasks yet/);
    assert.match(text, /hands work to a teammate/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-badge'] !== undefined).length, 0);
    // The rail's tile says it in its tooltip (0.16.1).
    assert.match(findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-entry'])[0].props.title, /Work handed to your bots/);
    v.hooks.runCleanups();
    TICKETS.push(saved.find((r) => r.id === 'tdone0001'));
    const w = await openView('data-dsh-bots-tasks-entry');
    const words = collect(w.tree).join(' ');
    assert.match(words, /Nothing needs you right now\./);
    assert.match(words, /Nothing is in progress\./);
    assert.match(words, /Weekly numbers/);
    w.hooks.runCleanups();
  } finally {
    TICKETS.splice(0, TICKETS.length, ...saved);
  }
});

test('tasks sort legacy rows by createdAt and place rows without timestamps last', async () => {
  const savedLength = TICKETS.length;
  const legacy = [
    ticketRow('legacy-new', 'bot-b', 'working', 'New legacy task', { createdAt: 2_000 }),
    ticketRow('legacy-old', 'bot-b', 'working', 'Old legacy task', { createdAt: 1_000 }),
    ticketRow('legacy-no-time', 'bot-b', 'working', 'Task with no timestamp', { createdAt: undefined }),
  ];
  for (const row of legacy) delete row.updatedAt;
  TICKETS.push(...legacy);
  let hooks;
  try {
    const v = await openView('data-dsh-bots-tasks-entry');
    hooks = v.hooks;
    const progress = findAll(v.tree, (node) => node.props['data-dsh-bots-task-group'] === 'progress')[0];
    const ids = findAll(progress, (node) => node.props['data-dsh-bots-task']).map((node) => node.props['data-dsh-bots-task']).filter((id) => id.startsWith('legacy-'));
    assert.deepEqual(ids, ['legacy-new', 'legacy-old', 'legacy-no-time']);
  } finally {
    if (hooks) hooks.runCleanups();
    TICKETS.length = savedLength;
  }
});

test('tasks: the detail shows who, where from, the reports and usage; each action posts to its route', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const posts = mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    return tree;
  };
  click(tree, 'data-dsh-bots-tasks-entry');
  await rerender();
  click(tree, 'data-dsh-bots-task', 'tquestion');
  await rerender();
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket'] === 'tquestion').length, 1);
  let text = collect(tree).join(' ');
  assert.match(text, /Which logo do you prefer\?/);
  assert.match(text, /Needs your answer/);
  const fact = (name) => collect(findAll(tree, (n) => n.props['data-dsh-bots-ticket-fact'] === name)[0]).join(' ');
  assert.match(fact('bot'), /Bob/);
  assert.match(fact('requester'), /Ada/);
  assert.match(fact('from'), /Telegram · Kada/);
  assert.doesNotMatch(fact('from'), /Kada .*Kada/, 'who is not repeated when the label has it');
  assert.match(text, /Draw two logo options/);
  // Reports in time order, rendered like bot replies (Markdown).
  assert.deepEqual(findAll(tree, (n) => n.props['data-dsh-bots-report-item']).map((n) => n.props['data-dsh-bots-report-item']), ['progress', 'question']);
  assert.ok(findAll(tree, (n) => n.type === 'strong' && collect(n).join('') === 'Blue').length === 1);
  // Usage: the Host's totals, and the number of runs.
  const tile = (attr) => collect(findAll(tree, (n) => n.props['data-dsh-bots-tile'] === attr)[0]).join(' ');
  assert.match(tile('ticket-tokens'), /Tokens 16K/);
  assert.match(tile('ticket-cost'), /\$0\.030/);
  assert.match(tile('ticket-runs'), /Runs 2/);
  // The parent and the sub-task show as cards with their own titles.
  assert.match(collect(findAll(tree, (n) => n.props['data-dsh-bots-ticket-parent'] === 'tworking1')[0]).join(' '), /Fix the login bug/);
  assert.match(collect(findAll(tree, (n) => n.props['data-dsh-bots-ticket-children'] === 1)[0]).join(' '), /Translate the docs .*Queued/);
  // A question asks for an answer; no Retry for an open question.
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-composer'])[0].props.placeholder, 'Answer Bob…');
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-retry']).length, 0);

  // Open conversation: the task's own Harness session.
  click(tree, 'data-dsh-bots-ticket-open', 'tquestion');
  assert.deepEqual(seen.opened, ['ticket-tquestion']);

  // Stop and Close ask first, then post.
  click(tree, 'data-dsh-bots-ticket-stop', 'tquestion');
  await rerender(1);
  assert.match(collect(tree).join(' '), /Stop “Which logo do you prefer\?”\?/);
  assert.equal(posts.length, 0, 'nothing posted before confirming');
  confirmButton(tree).props.onClick();
  await rerender();
  assert.ok(posts.some((p) => p.path === '/__dsh_bots/tickets/tquestion/stop'));
  assert.match(collect(tree).join(' '), /Task stopped\./);
  click(tree, 'data-dsh-bots-ticket-close', 'tquestion');
  await rerender(1);
  assert.match(collect(tree).join(' '), /Mark “Which logo do you prefer\?” done\?/);
  confirmButton(tree).props.onClick();
  await rerender();
  assert.ok(posts.some((p) => p.path === '/__dsh_bots/tickets/tquestion/close'));

  // A message to the task: Enter sends it.
  const [box] = findAll(tree, (n) => n.props['data-dsh-bots-ticket-composer'] === 'tquestion');
  box.props.onChange({ target: { value: 'Blue, please' } });
  await rerender(1);
  let prevented = false;
  findAll(tree, (n) => n.props['data-dsh-bots-ticket-composer'] === 'tquestion')[0].props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault: () => (prevented = true) });
  await rerender();
  assert.equal(prevented, true);
  assert.deepEqual(posts.find((p) => p.path === '/__dsh_bots/tickets/tquestion/message').body, { text: 'Blue, please' });

  // Back to the list, then a failed task: its error, and Retry without asking.
  click(tree, 'data-dsh-bots-tasks-back');
  await rerender();
  assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-tasks']).length === 1);
  click(tree, 'data-dsh-bots-task', 'tfailed01');
  await rerender();
  text = collect(tree).join(' ');
  assert.match(text, /Connection refused \(3 tries\)\./);
  assert.equal(fact('from'), 'From The Bots panel', 'the panel in words of the page, not the Host');
  assert.doesNotMatch(text, /the user/);
  assert.match(text, /No model calls yet\./);
  assert.match(text, /No report yet\. Bob reports when it is done, stuck, or has a question\./);
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-stop']).length, 0, 'a failed task that ended cannot be stopped');
  click(tree, 'data-dsh-bots-ticket-retry', 'tfailed01');
  await rerender();
  assert.ok(posts.some((p) => p.path === '/__dsh_bots/tickets/tfailed01/retry'));
  hooks.runCleanups();
});

test('tasks: archived and active details cover fallbacks and rejected actions', async () => {
  const archived = ticketRow('tarchived01', 'bot-c', 'done', 'Archived QA task', {
    requester: { kind: 'user' },
    via: 'panel',
    board: { id: 'board-1' },
  });
  const active = ticketRow('tactive01', 'bot-b', 'working', 'Live QA task', {
    requester: { kind: 'user' },
  });
  TICKETS.push(archived, active);
  Object.assign(TICKET_DETAIL, {
    tarchived01: {
      archivedAt: Date.now(),
      sessionId: null,
      text: '   ',
      origin: { threadKey: 'panel:no-session', who: 'Kada' },
      threads: [{ key: 'panel:no-session', kind: 'panel' }],
      parent: { id: 'tquestion' },
      children: [null, {}, 4, { id: 'tfailed01' }, 'tquestion'],
      reports: [null, {}, { at: 'invalid-date', status: 'custom', text: 'A report from a future status.' }, { at: 0, status: 'done', text: 'A completed report.' }],
      runs: [null, { tokens: 0, cost: null }, { tokens: 2, cost: { USD: '0.4', EUR: 'not-a-number' } }],
      need: { id: 'nwaiting1', title: 'Logo request' },
    },
    tactive01: {
      activity: { kind: 'tool', tool: 'bash', detail: 'Running the acceptance suite' },
      sessionId: 'unavailable-session',
      origin: { who: 'Kada' },
      threads: [{ kind: 'schedule' }],
      reports: [],
      runs: [],
      usage: { tokens: 0, cost: null },
    },
  });

  const v = await openView('data-dsh-bots-tasks-entry');
  try {
    click(v.tree, 'data-dsh-bots-task', 'tarchived01');
    await v.rerender();
    assert.match(collect(v.tree).join(' '), /This task is archived/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-composer']).length, 0);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-parent'] === 'tquestion').length, 1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-children'] === 2).length, 1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-report-item'] === 'custom').length, 1);
    assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-usage'])[0]).join(' '), /Tokens 2/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-task-via'] === 'board').length, 1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-card'] === 'nwaiting1').length, 1);
    const open = findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-open'])[0];
    assert.equal(open.props.disabled, true);
    open.props.onClick();
    await v.rerender(1);
    assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-toast'] === 'error')[0]).join(' '), /Could not open the conversation/);

    click(v.tree, 'data-dsh-bots-tasks-back');
    await v.rerender();
    click(v.tree, 'data-dsh-bots-task', 'tactive01');
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-live'] === 'tactive01').length, 1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-task-via'] === 'schedule').length, 1);
    const composer = findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-composer'] === 'tactive01')[0];
    const send = findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-send'] === 'tactive01')[0];
    assert.equal(send.props.disabled, true);
    send.props.onClick(); // Empty messages are ignored even if a disabled button is invoked directly.
    for (const event of [
      { key: 'Enter', shiftKey: true },
      { key: 'Enter', shiftKey: false, isComposing: true },
      { key: 'Enter', shiftKey: false, nativeEvent: { isComposing: true } },
      { key: 'x', shiftKey: false },
    ]) {
      let prevented = false;
      composer.props.onKeyDown({ ...event, preventDefault: () => (prevented = true) });
      assert.equal(prevented, false);
    }

    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (init?.method === 'POST' && String(url).endsWith('/tickets/tactive01/stop')) {
        return { ok: true, json: async () => ({ ok: false, reason: 'Stop was rejected by the host.' }) };
      }
      return baseFetch(url, init);
    };
    click(v.tree, 'data-dsh-bots-ticket-stop', 'tactive01');
    await v.rerender(1);
    confirmButton(v.tree).props.onClick();
    await v.rerender();
    assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-toast'] === 'error')[0]).join(' '), /Stop was rejected by the host/);
  } finally {
    v.hooks.runCleanups();
    TICKETS.splice(TICKETS.indexOf(archived), 2);
    delete TICKET_DETAIL.tarchived01;
    delete TICKET_DETAIL.tactive01;
  }
});

test('tasks: thread labels show the actor only when the label omits them', async () => {
  const separate = ticketRow('tlabel0001', 'bot-b', 'working', 'GitHub issue task', { requester: { kind: 'user' } });
  const included = ticketRow('tlabel0002', 'bot-b', 'working', 'GitHub follow-up task', { requester: { kind: 'user' } });
  TICKETS.push(separate, included);
  const thread = 'github:atlas:repo:issue-17';
  Object.assign(TICKET_DETAIL, {
    tlabel0001: {
      origin: { threadKey: thread, label: 'Issue #17', who: 'Kada' },
      threads: null,
      parent: 'tquestion',
      children: ['tfailed01'],
      reports: null,
      runs: null,
    },
    tlabel0002: { origin: { threadKey: thread, label: 'Kada · Issue #18', who: 'Kada' }, threads: [{ key: thread, kind: 'github', label: 'Repository issue' }] },
  });

  const v = await openView('data-dsh-bots-tasks-entry');
  try {
    click(v.tree, 'data-dsh-bots-task', 'tlabel0001');
    await v.rerender();
    let text = collect(v.tree).join(' ');
    assert.match(text, /Issue #17/);
    assert.match(text, /Kada/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-parent'] === 'tquestion').length, 1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-children'] === 1).length, 1);
    assert.match(text, /No report yet/);
    assert.match(text, /No model calls yet/);

    click(v.tree, 'data-dsh-bots-tasks-back');
    await v.rerender();
    click(v.tree, 'data-dsh-bots-task', 'tlabel0002');
    await v.rerender();
    text = collect(v.tree).join(' ');
    assert.match(text, /Kada · Issue #18/);
    assert.equal((text.match(/Kada/g) ?? []).length, 1, 'the actor is not repeated when it is already in the source label');
  } finally {
    v.hooks.runCleanups();
    TICKETS.splice(TICKETS.indexOf(separate), 2);
    delete TICKET_DETAIL.tlabel0001;
    delete TICKET_DETAIL.tlabel0002;
  }
});

test('tasks: a missing task detail explains loading and an archived response', async () => {
  const vanished = ticketRow('tvanished1', 'bot-c', 'done', 'Archived task');
  TICKETS.push(vanished);
  const v = await openView('data-dsh-bots-tasks-entry');
  const baseFetch = globalThis.fetch;
  let finishRequest;
  globalThis.fetch = async (url, init) => {
    if (!init?.method && String(url).endsWith('/tickets/tvanished1')) {
      return new Promise((resolve) => { finishRequest = resolve; });
    }
    return baseFetch(url, init);
  };
  try {
    click(v.tree, 'data-dsh-bots-task', 'tvanished1');
    await v.rerender(1);
    assert.match(collect(v.tree).join(' '), /Loading…/);

    finishRequest({ ok: false, status: 404, json: async () => null });
    await v.rerender(2);
    assert.match(collect(v.tree).join(' '), /This task is not available\. It may have been archived\./);
  } finally {
    v.hooks.runCleanups();
    globalThis.fetch = baseFetch;
    TICKETS.splice(TICKETS.indexOf(vanished), 1);
  }
});

test('tasks: a failed task detail request shows the unavailable state', async () => {
  const failed = ticketRow('tnetwork01', 'bot-c', 'done', 'Network unavailable');
  TICKETS.push(failed);
  const v = await openView('data-dsh-bots-tasks-entry');
  const baseFetch = globalThis.fetch;
  let ticketReads = 0;
  globalThis.fetch = async (url, init) => {
    if (!init?.method && String(url).endsWith('/tickets/tnetwork01')) {
      ticketReads += 1;
      throw new Error('ticket service unavailable');
    }
    return baseFetch(url, init);
  };
  try {
    click(v.tree, 'data-dsh-bots-task', 'tnetwork01');
    await v.rerender(3);
    assert.equal(ticketReads, 1, 'the task detail request fails once');
    assert.match(collect(v.tree).join(' '), /This task is not available\. It may have been archived\./);
  } finally {
    v.hooks.runCleanups();
    globalThis.fetch = baseFetch;
    TICKETS.splice(TICKETS.indexOf(failed), 1);
  }
});

test('tasks: an image-only follow-up sends the stored attachment id', async () => {
  const task = ticketRow('timage0001', 'bot-b', 'working', 'Check the screenshot', { requester: { kind: 'user' } });
  TICKETS.push(task);
  TICKET_DETAIL.timage0001 = { sessionId: 'ticket-timage0001', reports: [], threads: [], runs: [] };
  const v = await openView('data-dsh-bots-tasks-entry');
  const baseFetch = globalThis.fetch;
  const savedReader = globalThis.FileReader;
  const savedCreateObjectURL = URL.createObjectURL;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/images') && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      v.posts.push({ path: String(url), body });
      return { ok: true, json: async () => ({ ok: true, image: { id: 'att-task-1', url: '/__dsh_bots/image/att-task-1', width: 640, height: 480, name: body.name } }) };
    }
    return baseFetch(url, init);
  };
  globalThis.FileReader = class {
    readAsDataURL(file) {
      this.result = `data:${file.type};base64,iVBORw0KGgo=`;
      setTimeout(() => this.onload?.(), 0);
    }
  };
  URL.createObjectURL = () => 'blob:task-image';
  try {
    click(v.tree, 'data-dsh-bots-task', 'timage0001');
    await v.rerender();
    const input = findAll(v.tree, (node) => node.props['data-dsh-bots-attach-input'] === 'ticket')[0];
    input.props.ref.current = { click() {} };
    findAll(v.tree, (node) => node.props['data-dsh-bots-attach'] === 'ticket')[0].props.onClick();
    input.props.onChange({ target: { files: [{ name: 'screen.png', type: 'image/png' }] } });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await v.rerender(1);

    const send = findAll(v.tree, (node) => node.props['data-dsh-bots-ticket-send'] === 'timage0001')[0];
    assert.equal(send.props.disabled, false);
    send.props.onClick();
    await flush();
    assert.deepEqual(v.posts.find((post) => post.path.endsWith('/tickets/timage0001/message')).body, { text: '', images: ['att-task-1'] });
  } finally {
    v.hooks.runCleanups();
    globalThis.fetch = baseFetch;
    globalThis.FileReader = savedReader;
    URL.createObjectURL = savedCreateObjectURL;
    TICKETS.splice(TICKETS.indexOf(task), 1);
    delete TICKET_DETAIL.timage0001;
  }
});

test('tasks: a bot page lists its open tasks and links to all of them', async () => {
  await withTaskState(TASK_COUNTS, async () => {
    const v = await openTab('tasks', 'bot-b');
    const tab = findAll(v.tree, (n) => n.props['data-dsh-bots-tab'] === 'tasks')[0];
    assert.match(collect(tab).join(' '), /Tasks 2/);
    const [list] = findAll(v.tree, (n) => n.props['data-dsh-bots-bot-tasks'] === 'bot-b');
    const ids = findAll(list, (n) => n.props['data-dsh-bots-task']).map((n) => n.props['data-dsh-bots-task']);
    assert.deepEqual(ids, ['tquestion', 'tworking1', 'tfailed01', 'tdone0001']);
    assert.match(collect(list).join(' '), /What Bob is working on/);
    findAll(v.tree, (n) => n.props['data-dsh-bots-bot-tasks-all'] === 'bot-b')[0].props.onClick();
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-bot'])[0].props.value, 'bot-b');
    // A row opens its task.
    click(v.tree, 'data-dsh-bots-task', 'tworking1');
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tworking1').length, 1);
    v.hooks.runCleanups();
  });
});

test('tasks: show more reveals the next page of completed tasks', async () => {
  const savedLength = TICKETS.length;
  for (let i = 0; i < 22; i += 1) TICKETS.push(ticketRow(`tdone-extra-${i}`, 'bot-b', 'done', `Completed task ${i}`, { updatedAt: Date.now() - i * MIN }));
  let hooks;
  try {
    const v = await openView('data-dsh-bots-tasks-entry');
    hooks = v.hooks;
    const done = () => findAll(v.tree, (n) => n.props['data-dsh-bots-task-group'] === 'done')[0];
    assert.equal(findAll(done(), (n) => n.props['data-dsh-bots-task']).length, 20);
    click(v.tree, 'data-dsh-bots-tasks-more');
    await v.rerender(1);
    assert.equal(findAll(done(), (n) => n.props['data-dsh-bots-task']).length, 24);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-more']).length, 0);
  } finally {
    if (hooks) hooks.runCleanups();
    TICKETS.length = savedLength;
  }
});

test('tasks: a task links back to its request and to its assigned bot', async () => {
  const oldNeed = TICKET_DETAIL.tquestion.need;
  TICKET_DETAIL.tquestion.need = { id: 'nwaiting1', title: 'A logo for the launch', ref: 'OPC-1' };
  let first;
  let second;
  try {
    first = await openView('data-dsh-bots-tasks-entry');
    click(first.tree, 'data-dsh-bots-task', 'tquestion');
    await first.rerender();
    click(first.tree, 'data-dsh-bots-ticket-card', 'nwaiting1');
    await first.rerender();
    assert.equal(findAll(first.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'nwaiting1').length, 1);
    first.hooks.runCleanups();

    second = await openView('data-dsh-bots-tasks-entry');
    click(second.tree, 'data-dsh-bots-task', 'tquestion');
    await second.rerender();
    const botFact = findAll(second.tree, (n) => n.props['data-dsh-bots-ticket-fact'] === 'bot')[0];
    findAll(botFact, (n) => n.type === 'button')[0].props.onClick();
    await second.rerender();
    assert.equal(findAll(second.tree, (n) => n.props['data-dsh-bots-detail'] === 'bot-b').length, 1);
  } finally {
    if (first) first.hooks.runCleanups();
    if (second) second.hooks.runCleanups();
    if (oldNeed === undefined) delete TICKET_DETAIL.tquestion.need;
    else TICKET_DETAIL.tquestion.need = oldNeed;
  }
});

test('requests: the rail counts what waits for you; the board groups the person\'s requests and keeps dropped ones folded', async () => {
  await withTaskState({ state: { needs: { waiting: 1, working: 1 } } }, async () => {
    const v = await openView('data-dsh-bots-needs-entry');
    const entry = findAll(v.tree, (n) => n.props['data-dsh-bots-needs-entry'])[0];
    // A one-line tile: its name and the red count; the words are its tooltip (0.16.1).
    assert.equal(entry.props.title, 'Requests · 1 waiting for you');
    assert.match(collect(entry).join(' '), /Requests .*1/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-needs-badge'] !== undefined)[0].props['data-dsh-bots-needs-badge'], 1);
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-needs']).length === 1, 'the board is shown');
    const groups = findAll(v.tree, (n) => n.props['data-dsh-bots-need-group']).map((n) => [n.props['data-dsh-bots-need-group'], findAll(n, (x) => x.props['data-dsh-bots-need']).map((x) => x.props['data-dsh-bots-need'])]);
    assert.deepEqual(groups, [
      ['todo', ['ntodo0001']],
      ['working', ['nworking1']],
      ['needs', ['nwaiting1']],
      ['done', ['ndone0001']],
      ['stopped', []],
    ]);
    const text = collect(v.tree).join(' ');
    assert.equal(collect(findAll(v.tree, (n) => n.props["data-dsh-bots-needs-week"])[0]).join(""), "This week: 4 requests · 1 done · 1 in progress · 1 waiting for you");
    const waiting = collect(findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === 'nwaiting1')[0]).join(' ');
    assert.match(waiting, /A logo for the launch/);
    assert.match(waiting, /Waiting for you/);
    assert.match(waiting, /Telegram · Kada/);
    assert.match(waiting, /Blue or green\?/);
    const working = collect(findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === 'nworking1')[0]).join(' ');
    assert.match(working, /1\/3 done/);
    assert.match(working, /^OPC-1 1\/3 done Q3 competitor pricing table/, 'a card leads with its reference');
    assert.match(findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === 'nworking1')[0], (n) => n.props['data-dsh-bots-need-bots'] === 2)[0].props.title, /^Bob、/);
    assert.match(working, /1 of its tasks did not get done/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-stalled'] !== undefined).length, 0, 'nothing stuck here');
    assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === 'ndone0001')[0]).join(' '), /delivered 1 h ago/);
    // Dropped ones fold away until asked for.
    click(v.tree, 'data-dsh-bots-needs-stopped');
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === 'nstopped1').length, 1);
    // The tasks stay one click away.
    click(v.tree, 'data-dsh-bots-needs-tasks');
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-tasks']).length, 1);
    v.hooks.runCleanups();
  });
});

test('requests: show more reveals the next page of completed board cards', async () => {
  const saved = NEEDS.splice(0);
  for (let i = 0; i < 22; i += 1) NEEDS.push({ id: `ndone-extra-${i}`, title: `Completed request ${i}`, status: 'done', done: 1, total: 1, bots: [], createdAt: Date.now() - i * MIN, updatedAt: Date.now() - i * MIN });
  let hooks;
  try {
    const v = await openView('data-dsh-bots-needs-entry');
    hooks = v.hooks;
    const done = () => findAll(v.tree, (n) => n.props['data-dsh-bots-need-group'] === 'done')[0];
    assert.equal(findAll(done(), (n) => n.props['data-dsh-bots-need']).length, 20);
    click(v.tree, 'data-dsh-bots-needs-more');
    await v.rerender(1);
    assert.equal(findAll(done(), (n) => n.props['data-dsh-bots-need']).length, 22);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-needs-more']).length, 0);
  } finally {
    if (hooks) hooks.runCleanups();
    NEEDS.splice(0, NEEDS.length, ...saved);
  }
});

test('requests: the empty board opens and closes its new-card form', async () => {
  const savedNeeds = NEEDS.splice(0);
  const savedProjects = PROJECTS.splice(0);
  let hooks;
  try {
    const v = await openView('data-dsh-bots-needs-entry');
    hooks = v.hooks;
    assert.match(collect(v.tree).join(' '), /No requests yet/);
    click(v.tree, 'data-dsh-bots-board-new-empty');
    await v.rerender(1);
    const modal = () => findAll(v.tree, (n) => n.props.role === 'dialog')[0];
    assert.ok(modal());
    findAll(modal(), (n) => n.type === 'button' && n.props.title === 'Close')[0].props.onClick();
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props.role === 'dialog').length, 0);
  } finally {
    if (hooks) hooks.runCleanups();
    NEEDS.splice(0, NEEDS.length, ...savedNeeds);
    PROJECTS.splice(0, PROJECTS.length, ...savedProjects);
  }
});

test('requests: one request shows your words, the question waiting for you, what was delivered and its tasks; rename and drop post to their routes', async () => {
  const v = await openView('data-dsh-bots-needs-entry');
  click(v.tree, 'data-dsh-bots-need', 'nwaiting1');
  await v.rerender();
  const detail = () => findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'nwaiting1')[0];
  assert.ok(detail());
  const text = collect(detail()).join(' ');
  assert.match(text, /A logo for the launch/);
  assert.match(text, /Titled with your own words/);
  assert.match(text, /What you said .*Make us a logo .*Something calm, please/);
  assert.match(text, /Bob asks:/);
  assert.match(text, /Nothing delivered yet\./);
  assert.match(text, /The tasks behind it \(1\)/);
  assert.equal(findAll(detail(), (n) => n.props['data-dsh-bots-task'] === 'tquestion').length, 1);
  click(v.tree, 'data-dsh-bots-need-rename', 'nwaiting1');
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-need-title-input'])[0].props.onChange({ target: { value: 'Uncommitted title' } });
  await v.rerender(1);
  findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-title-input']).length, 0, 'Cancel discards the title draft');
  // Rename: an input, then the route.
  click(v.tree, 'data-dsh-bots-need-rename', 'nwaiting1');
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-need-title-input'])[0].props.onChange({ target: { value: 'Launch logo, calm colours' } });
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-need-title-save');
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/needs/nwaiting1/rename')).body, { title: 'Launch logo, calm colours' });
  // Drop: confirmed first.
  click(v.tree, 'data-dsh-bots-need-drop', 'nwaiting1');
  await v.rerender(1);
  assert.match(collect(v.tree).join(' '), /Drop “A logo for the launch”\?/);
  confirmButton(v.tree).props.onClick();
  await v.rerender();
  assert.ok(v.posts.some((p) => p.path.endsWith('/needs/nwaiting1/drop')));
  // Answer: to the task that asks, in the Tasks view.
  click(v.tree, 'data-dsh-bots-need-answer', 'tquestion');
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tquestion').length, 1);
  v.hooks.runCleanups();
  // A delivered one shows the result.
  const w = await openView('data-dsh-bots-needs-entry');
  click(w.tree, 'data-dsh-bots-need', 'ndone0001');
  await w.rerender();
  assert.match(collect(w.tree).join(' '), /What was delivered .*Bob/);
  assert.equal(findAll(w.tree, (n) => n.props['data-dsh-bots-need-results'] === 1).length, 1);
  assert.equal(findAll(w.tree, (n) => n.props['data-dsh-bots-need-drop'] !== undefined).length, 0, 'nothing to drop once delivered');
  w.hooks.runCleanups();
});

test('request details cancel edits, keep failed saves retryable, and confirm working-card completion', async () => {
  const savedDetail = NEED_DETAIL.nworking1;
  NEED_DETAIL.nworking1 = { description: 'Compare competitors by quarter.', asks: [], results: [], tickets: [TICKETS[2]] };
  const v = await openView('data-dsh-bots-needs-entry');
  const baseFetch = globalThis.fetch;
  let failRename = true;
  let failDescription = true;
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    const response = await baseFetch(url, init);
    if (path.endsWith('/needs/nworking1/rename') && failRename) return { ok: true, json: async () => ({ ok: false, reason: 'title conflict' }) };
    if (path.endsWith('/needs/nworking1/save') && failDescription) return { ok: true, json: async () => ({ ok: false, reason: 'description rejected' }) };
    return response;
  };

  try {
    click(v.tree, 'data-dsh-bots-need', 'nworking1');
    await v.rerender();
    const detail = () => findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'nworking1')[0];

    click(v.tree, 'data-dsh-bots-need-rename', 'nworking1');
    await v.rerender(1);
    let title = findAll(v.tree, (n) => n.props['data-dsh-bots-need-title-input'])[0];
    title.props.onKeyDown({ key: 'Escape' });
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-title-input']).length, 0, 'Escape cancels an unsaved title edit');

    click(v.tree, 'data-dsh-bots-need-rename', 'nworking1');
    await v.rerender(1);
    title = findAll(v.tree, (n) => n.props['data-dsh-bots-need-title-input'])[0];
    title.props.onChange({ target: { value: 'Competitor review' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-need-title-input'])[0].props.onKeyDown({ key: 'Enter', isComposing: false });
    await v.rerender(2);
    assert.match(collect(v.tree).join(' '), /title conflict/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-title-input'])[0].props.value, 'Competitor review');
    failRename = false;
    click(v.tree, 'data-dsh-bots-need-title-save');
    await v.rerender(2);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-title-input']).length, 0, 'a successful retry closes the title editor');

    click(v.tree, 'data-dsh-bots-need-describe', 'nworking1');
    await v.rerender(1);
    let description = findAll(v.tree, (n) => n.props['data-dsh-bots-need-description-input'])[0];
    description.props.onChange({ target: { value: 'Cancel this draft.' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-description-input']).length, 0, 'cancel discards an unsaved description');

    click(v.tree, 'data-dsh-bots-need-describe', 'nworking1');
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-need-description-input'])[0].props.onChange({ target: { value: 'Revised comparison.' } });
    await v.rerender(1);
    click(v.tree, 'data-dsh-bots-need-description-save');
    await v.rerender(2);
    assert.match(collect(v.tree).join(' '), /description rejected/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-description-input'])[0].props.value, 'Revised comparison.');
    failDescription = false;
    click(v.tree, 'data-dsh-bots-need-description-save');
    await v.rerender(2);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-description-input']).length, 0);

    click(v.tree, 'data-dsh-bots-need-done', 'nworking1');
    await v.rerender(1);
    let [dialog] = findAll(v.tree, (n) => n.props.role === 'dialog');
    assert.ok(dialog, 'a working card asks for confirmation before being marked done');
    findAll(dialog, (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props.role === 'dialog').length, 0, 'the completion prompt can be cancelled');

    click(v.tree, 'data-dsh-bots-need-done', 'nworking1');
    await v.rerender(1);
    [dialog] = findAll(v.tree, (n) => n.props.role === 'dialog');
    confirmButton(dialog).props.onClick();
    await v.rerender(3);
    assert.ok(v.posts.some((post) => post.path.endsWith('/needs/nworking1/done')));
    assert.equal(findAll(v.tree, (n) => n.props.role === 'dialog').length, 0);
    assert.equal(collect(detail()).join(' ').includes('Mark “Competitor review” done?'), false);
    click(v.tree, 'data-dsh-bots-needs-back');
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-needs']).length, 1, 'Back returns to the board');
  } finally {
    v.hooks.runCleanups();
    globalThis.fetch = baseFetch;
    if (savedDetail === undefined) delete NEED_DETAIL.nworking1;
    else NEED_DETAIL.nworking1 = savedDetail;
  }
});

test('to-do request details show dependency and description controls and block start without a dispatcher', async () => {
  const savedNeeds = NEEDS.slice();
  const savedPrimaryId = STATE.primaryId;
  NEEDS.push({ id: 'nnext0001', title: 'Check payment retries', status: 'todo', done: 0, total: 0, bots: [], via: 'board', createdAt: Date.now(), updatedAt: Date.now() });
  STATE.primaryId = 'missing-dispatcher';
  let hooks;
  try {
    const v = await openView('data-dsh-bots-needs-entry');
    hooks = v.hooks;
    click(v.tree, 'data-dsh-bots-need', 'ntodo0001');
    await v.rerender();
    const detail = () => findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'ntodo0001')[0];
    assert.ok(detail());
    assert.equal(findAll(detail(), (n) => n.props['data-dsh-bots-need-asking']).length, 0);
    assert.equal(findAll(detail(), (n) => n.props['data-dsh-bots-need-asks']).length, 0, 'the original board text is not repeated as a later message');
    assert.equal(findAll(detail(), (n) => n.props['data-dsh-bots-need-results']).length, 0);
    assert.equal(findAll(detail(), (n) => n.props['data-dsh-bots-task']).length, 0);
    assert.match(collect(detail()).join(' '), /Dispatcher \(the dispatcher\)/);
    assert.equal(findAll(detail(), (n) => n.props['data-dsh-bots-need-start'])[0].props.disabled, true, 'a card cannot start while the dispatcher is unavailable');
    assert.equal(findAll(detail(), (n) => n.props['data-dsh-bots-need-after-item'] === 'nworking1').length, 1);
    assert.equal(findAll(detail(), (n) => n.props['data-dsh-bots-need-after-add']).length, 1, 'another to-do card can be added as a dependency');
    assert.equal(findAll(detail(), (n) => n.props['data-dsh-bots-need-after-who']).length, 1, 'the follow-up can be assigned to a teammate');

    findAll(detail(), (n) => n.props['data-dsh-bots-need-describe'])[0].props.onClick();
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-need-description-input'])[0].props.onChange({ target: { value: 'Include annual and monthly billing.' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-need-description-save'])[0].props.onClick();
    await v.rerender();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/needs/ntodo0001/save')).body, { description: 'Include annual and monthly billing.' });

    const afterAdd = findAll(detail(), (n) => n.props['data-dsh-bots-need-after-add'])[0];
    afterAdd.props.onChange({ target: { value: 'nnext0001' } });
    await v.rerender();
    assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/needs/ntodo0001/save')).at(-1).body, { after: ['nworking1', 'nnext0001'] });
  } finally {
    if (hooks) hooks.runCleanups();
    NEEDS.splice(0, NEEDS.length, ...savedNeeds);
    STATE.primaryId = savedPrimaryId;
  }
});

test('to-do request details handle sparse dependencies and unavailable catalogs', async () => {
  const detailData = {
    id: 'ntodo0001',
    title: 'A board request without optional data',
    status: 'todo',
    via: 'board',
    asks: null,
    results: null,
    tickets: null,
    waiting: null,
    latest: null,
    after: [
      { id: 'dep-working', title: 'A working dependency', status: 'working' },
      { id: 'dep-stopped', title: 'A stopped dependency', status: 'stopped' },
      { id: 'dep-failed', title: 'A failed dependency', status: 'failed' },
      { id: 'dep-unknown', title: 'A dependency with an unknown state', status: 'paused-custom' },
    ],
    afterStuck: true,
    description: '',
    createdAt: Date.now(),
  };
  await withRoster([BOTS[0]], async () => {
    const v = await openView('data-dsh-bots-needs-entry');
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path.endsWith('/needs/ntodo0001')) return { ok: true, json: async () => detailData };
      if (path.endsWith('/needs/ntodo0001/rename')) return { ok: true, json: async () => ({ ok: false }) };
      if (path.endsWith('/projects') || path.includes('/needs?limit=300')) return { ok: true, json: async () => ({ items: [] }) };
      return baseFetch(url, init);
    };
    try {
      click(v.tree, 'data-dsh-bots-need', 'ntodo0001');
      await v.rerender(2);
      const detail = () => findAll(v.tree, (node) => node.props['data-dsh-bots-need-detail'] === 'ntodo0001')[0];
      assert.ok(detail());
      assert.equal(findAll(detail(), (node) => node.props['data-dsh-bots-need-project']).length, 0);
      assert.equal(findAll(detail(), (node) => node.props['data-dsh-bots-need-asks']).length, 0);
      assert.equal(findAll(detail(), (node) => node.props['data-dsh-bots-need-results']).length, 0);
      assert.equal(findAll(detail(), (node) => node.props['data-dsh-bots-task']).length, 0);
      assert.equal(findAll(detail(), (node) => node.props['data-dsh-bots-need-after-item']).length, 4);
      assert.equal(findAll(detail(), (node) => node.props['data-dsh-bots-need-after-add']).length, 0);
      assert.equal(findAll(detail(), (node) => node.props['data-dsh-bots-need-after-who']).length, 0, 'a single-person roster has no teammate assignment control');
      assert.match(collect(detail()).join(' '), /will not start by itself/);
      assert.match(collect(detail()).join(' '), /No description\./);
      assert.ok(findAll(detail(), (node) => node.props['data-dsh-bots-need-after-item'] === 'dep-stopped')[0].props.style.borderColor);
      assert.equal(findAll(detail(), (node) => node.props['data-dsh-bots-need-after-item'] === 'dep-unknown')[0].props['data-status'], 'paused-custom');

      click(v.tree, 'data-dsh-bots-need-rename', 'ntodo0001');
      await v.rerender(1);
      let titleInput = findAll(v.tree, (node) => node.props['data-dsh-bots-need-title-input'])[0];
      titleInput.props.onChange({ target: { value: 'A composed title' } });
      await v.rerender(1);
      titleInput = findAll(v.tree, (node) => node.props['data-dsh-bots-need-title-input'])[0];
      titleInput.props.onKeyDown({ key: 'Enter', isComposing: false, nativeEvent: { isComposing: true } });
      await v.rerender(1);
      assert.equal(v.posts.some((post) => post.path.endsWith('/needs/ntodo0001/rename')), false, 'Enter during IME composition does not submit the title');
      titleInput.props.onKeyDown({ key: 'Escape' });
      await v.rerender(1);
      assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-need-title-input']).length, 0);

      click(v.tree, 'data-dsh-bots-need-rename', 'ntodo0001');
      await v.rerender(1);
      findAll(v.tree, (node) => node.props['data-dsh-bots-need-title-input'])[0].props.onChange({ target: { value: 'Retry this title' } });
      await v.rerender(1);
      click(v.tree, 'data-dsh-bots-need-title-save');
      await v.rerender(2);
      assert.match(collect(v.tree).join(' '), /That did not work\./);

      detailData.after = [];
      await v.rerender(1);
      assert.equal(findAll(detail(), (node) => node.props['data-dsh-bots-need-after-item']).length, 0);
      assert.match(collect(detail()).join(' '), /Make it start by itself once other cards are done\./);
    } finally {
      v.hooks.runCleanups();
      globalThis.fetch = baseFetch;
    }
  });
});

test('request detail distinguishes a missing response from its initial loading state', async () => {
  const v = await openView('data-dsh-bots-needs-entry');
  const baseFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/needs/nwaiting1?') || String(url).endsWith('/needs/nwaiting1')) return { ok: false, status: 404, json: async () => null };
    return baseFetch(url, init);
  };
  try {
    click(v.tree, 'data-dsh-bots-need', 'nwaiting1');
    await v.rerender(0);
    assert.match(collect(v.tree).join(' '), /Loading/);
    await v.rerender(3);
    assert.match(collect(v.tree).join(' '), /This request is not available/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'nwaiting1').length, 1);
  } finally {
    v.hooks.runCleanups();
    globalThis.fetch = baseFetch;
  }
});

test('the dispatcher has no mode to pick (0.11): its profile shows the light-model hint, and nothing to switch', async () => {
  const v = await openTab('profile', 'bot-a');
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-dispatcher-modes'] !== undefined || n.props['data-dsh-bots-dispatcher-mode'] !== undefined).length, 0);
  assert.doesNotMatch(collect(v.tree).join(' '), /How it works|Hands-on|Router mode/);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-router-model-hint']).length, 1);
  assert.match(collect(v.tree).join(' '), /It only understands, hands out and reports, so a light, fast model is enough/);
  v.hooks.runCleanups();
  // Only the dispatcher has the hint.
  const b = await openTab('profile', 'bot-b');
  assert.equal(findAll(b.tree, (n) => n.props['data-dsh-bots-router-model-hint']).length, 0);
  b.hooks.runCleanups();
});

test('a team: sub-agents are off for the dispatcher, shown as such and not switchable; the other bots keep the switch', async () => {
  const saved = { abilities: CATALOG.abilities, teamDeny: CATALOG.teamDeny };
  CATALOG.abilities = [
    ...saved.abilities,
    { id: 'delegate', name: { en: 'Sub-agents & workflows', zh: '子代理与工作流' }, description: { en: 'Split big jobs.', zh: '拆给子代理。' }, tools: ['subagent', 'wait_agent'], available: ['subagent', 'wait_agent'] },
  ];
  CATALOG.teamDeny = ['subagent', 'wait_agent'];
  try {
    const v = await openTab('profile', 'bot-a');
    const [row] = findAll(v.tree, (n) => n.props['data-dsh-bots-ability'] === 'delegate');
    assert.equal(row.props['data-on'], false);
    assert.equal(collect(findAll(row, (n) => n.props['data-dsh-bots-team-off'] === 'delegate')[0]).join(''), 'Off for the dispatcher');
    assert.equal(findAll(row, (n) => n.props['data-dsh-bots-router-off'] !== undefined).length, 0, 'one reason is enough');
    const [sw] = findAll(row, (n) => n.props['data-dsh-bots-ability-switch'] === 'delegate');
    assert.equal(sw.props.disabled, true);
    v.hooks.runCleanups();
    const b = await openTab('profile', 'bot-b');
    const [own] = findAll(b.tree, (n) => n.props['data-dsh-bots-ability'] === 'delegate');
    assert.equal(own.props['data-on'], true);
    assert.equal(findAll(own, (n) => n.props['data-dsh-bots-team-off'] !== undefined).length, 0);
    assert.notEqual(findAll(own, (n) => n.props['data-dsh-bots-ability-switch'] === 'delegate')[0].props.disabled, true);
    b.hooks.runCleanups();
  } finally {
    CATALOG.abilities = saved.abilities;
    if (saved.teamDeny === undefined) delete CATALOG.teamDeny;
    else CATALOG.teamDeny = saved.teamDeny;
  }
});

test('router mode: abilities a router goes without are marked, and each comes back through routerAllow', async () => {
  const saved = CATALOG.abilities;
  CATALOG.abilities = [
    ...saved,
    { id: 'files', name: { en: 'Files', zh: '读写文件' }, description: { en: 'Read and write files.', zh: '读写文件。' }, tools: ['read', 'write', 'edit'], available: ['read', 'write', 'edit'] },
  ];
  try {
    await withTaskState({ bots: [{ tools: { deny: [] } }] }, async () => {
      const v = await openTab('profile', 'bot-a');
      const rows = () => findAll(v.tree, (n) => n.props['data-dsh-bots-ability']).map((n) => [n.props['data-dsh-bots-ability'], n.props['data-on']]);
      assert.deepEqual(rows(), [['web', true], ['code', false], ['plugins', true], ['files', true]]);
      assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-router-off']).map((n) => [n.props['data-dsh-bots-router-off'], collect(n).join('')]), [['code', 'Off for dispatching'], ['files', 'Partly off for dispatching']]);
      assert.match(collect(v.tree).join(' '), /As the dispatcher it does not search the web, run commands/);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-router-tool'] === 'bash').length, 1, 'the per-tool list marks it too');
      // Commands back on: through routerAllow; writing files back on: its own link.
      click(v.tree, 'data-dsh-bots-ability-switch', 'code');
      await v.rerender(1);
      click(v.tree, 'data-dsh-bots-router-allow', 'files');
      await v.rerender(1);
      assert.deepEqual(rows(), [['web', true], ['code', true], ['plugins', true], ['files', true]]);
      assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-router-allowed']).map((n) => n.props['data-dsh-bots-router-allowed']), ['code', 'files']);
      click(v.tree, 'data-dsh-bots-save');
      await v.rerender();
      assert.deepEqual(v.posts.find((p) => p.path.endsWith('/save')).body.bot.tools, { deny: [], routerAllow: ['bash', 'edit', 'write'] });
      v.hooks.runCleanups();
    });
    // Allowed back already: switching it off again only drops it from routerAllow (working alone keeps it).
    await withTaskState({ bots: [{ tools: { deny: [], routerAllow: ['bash'] } }] }, async () => {
      const v = await openTab('profile', 'bot-a');
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ability'] === 'code')[0].props['data-on'], true);
      click(v.tree, 'data-dsh-bots-ability-switch', 'code');
      await v.rerender(1);
      click(v.tree, 'data-dsh-bots-save');
      await v.rerender();
      assert.deepEqual(v.posts.find((p) => p.path.endsWith('/save')).body.bot.tools, { deny: [], routerAllow: [] });
      v.hooks.runCleanups();
    });
    // Every other bot sees the abilities as before.
    const b = await openTab('profile', 'bot-b');
    assert.equal(findAll(b.tree, (n) => n.props['data-dsh-bots-router-off'] || n.props['data-dsh-bots-router-allowed']).length, 0);
    assert.deepEqual(findAll(b.tree, (n) => n.props['data-dsh-bots-ability']).map((n) => n.props['data-on']), [true, true, true, true]);
    b.hooks.runCleanups();
    // The Host's own list wins when the catalog has one.
    CATALOG.routerDeny = ['bash'];
    try {
      await withTaskState({ bots: [{ tools: { deny: [] } }] }, async () => {
        const v = await openTab('profile', 'bot-a');
        assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-router-off']).map((n) => n.props['data-dsh-bots-router-off']), ['code']);
        v.hooks.runCleanups();
      });
    } finally {
      delete CATALOG.routerDeny;
    }
  } finally {
    CATALOG.abilities = saved;
  }
});

test('settings: concurrent tasks, minutes before stuck and hours before archiving save with the rest', async () => {
  const v = await openView('data-dsh-bots-settings');
  const text = collect(v.tree).join(' ');
  assert.match(text, /Tasks worked on at once/);
  assert.match(text, /Minutes before a quiet task counts as stuck/);
  assert.match(text, /Hours before a finished task’s conversation is archived/);
  const field = (name) => findAll(v.tree, (n) => n.props['data-dsh-bots-setting'] === name)[0];
  assert.deepEqual(['maxWorking', 'stallMinutes', 'archiveHours'].map((k) => field(k).props.value), [4, 20, 24], 'the Host defaults when settings have none');
  field('maxWorking').props.onChange({ target: { value: '6' } });
  field('stallMinutes').props.onChange({ target: { value: '' } });
  field('archiveHours').props.onChange({ target: { value: '0' } });
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-settings-save');
  await v.rerender();
  const post = v.posts.find((p) => p.path.endsWith('/settings'));
  assert.deepEqual(post.body.patch.tickets, { maxWorking: 6, stallMinutes: 20, archiveHours: 0 });
  assert.deepEqual(post.body.patch.topics, { idleHours: 6, maxContextK: 128 });
  assert.equal('dispatcher' in post.body.patch, false, 'there is no dispatcher mode to save');
  v.hooks.runCleanups();
});

test('the router notice shows once, opens the dispatcher, and is dismissed through its route', async () => {
  await withTaskState({ state: { routerNoticePending: true } }, async () => {
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    const posts = mockFetch();
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const [notice] = findAll(tree, (n) => n.props['data-dsh-bots-router-notice']);
    assert.ok(notice);
    const words = collect(notice).join(' ');
    assert.match(words, /Your dispatcher now hands out the work/);
    assert.match(words, /turn that ability on under Abilities on its profile/);
    // Two sentences: what changed, and where to switch back.
    for (const lang of ['en', 'zh']) assert.equal(seen.locale.dict[lang].routerNoticeBody.split(/(?<=[.。])\s*/).filter(Boolean).length, 2, lang);
    click(tree, 'data-dsh-bots-router-notice-open');
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-tab'] === 'profile')[0].props['data-active'], true);
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-detail'] === 'bot-a').length, 1);
    click(tree, 'data-dsh-bots-router-notice-dismiss');
    await flush();
    hooks.rewind();
    tree = panel({});
    assert.ok(posts.some((p) => p.path === '/__dsh_bots/router-notice/dismiss'));
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-router-notice']).length, 0);
    hooks.runCleanups();
  });
  // Without the flag: no notice.
  const v = await openView('data-dsh-bots-usage-entry');
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-router-notice']).length, 0);
  v.hooks.runCleanups();
});

test('a team hired before its lead existed is offered it once: Add hires it, No thanks dismisses it', async () => {
  const offer = { team: 'opc', name: { en: 'One-person company', zh: '一人公司' }, lead: { key: 'ops', handle: 'compass', name: { en: 'Compass', zh: 'Compass 运营' }, bio: { en: 'Operations lead: keeps the plan.', zh: '运营负责人：定计划。' }, color: '#7c5cff', tasks: [{ en: 'Inbox sweep', zh: '收件箱巡检' }, { en: 'Weekly numbers', zh: '每周数据' }] } };
  for (const [button, path, body] of [
    ['data-dsh-bots-lead-offer-add', '/__dsh_bots/teams/add-lead', { team: 'opc', lang: 'en' }],
    ['data-dsh-bots-lead-offer-dismiss', '/__dsh_bots/teams/add-lead/dismiss', { team: 'opc' }],
  ]) {
    await withTaskState({ state: { leadOffers: [offer] } }, async () => {
      const { exports, hooks } = await loadClient();
      const { ctx, seen } = fakeContext();
      exports.apply(ctx);
      const posts = mockFetch();
      const panel = seen.slots.find((s) => s.options.name === 'main').component;
      let tree = await renderSettled(panel, {}, hooks);
      const [notice] = findAll(tree, (n) => n.props['data-dsh-bots-lead-offer'] === 'opc');
      assert.match(collect(notice).join(' '), /One-person company now has a lead/);
      assert.match(collect(notice).join(' '), /Compass: Operations lead: keeps the plan\. It runs the team's routines \(Inbox sweep, Weekly numbers\) in place of the dispatcher/);
      click(tree, button, 'opc');
      await flush();
      await flush();
      hooks.rewind();
      tree = panel({});
      assert.deepEqual(posts.find((p) => p.path === path)?.body, body);
      assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-lead-offer']).length, 0, 'gone at once');
      hooks.runCleanups();
    });
  }
});

test('the old-leads notice names the leads, and Remove deletes them before it is dismissed', async () => {
  await withTaskState({ state: { oldLeads: [{ id: 'bot-b', name: 'Bob', handle: 'bob', team: 'opc' }] } }, async () => {
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    const posts = mockFetch();
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const [notice] = findAll(tree, (n) => n.props['data-dsh-bots-old-leads']);
    assert.match(collect(notice).join(' '), /Ada hands out the work of every team, so Bob \(@bob\), hired as a team lead/);
    click(tree, 'data-dsh-bots-old-leads-remove');
    await flush();
    await flush();
    hooks.rewind();
    tree = panel({});
    const sent = posts.map((p) => p.path);
    assert.ok(sent.indexOf('/__dsh_bots/delete') >= 0 && sent.indexOf('/__dsh_bots/delete') < sent.indexOf('/__dsh_bots/lead-notice/dismiss'));
    assert.deepEqual(posts.find((p) => p.path === '/__dsh_bots/delete').body, { id: 'bot-b' });
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-old-leads']).length, 0);
    hooks.runCleanups();
  });
});

test('the old-leads notice can keep the existing leads without deleting them', async () => {
  await withTaskState({ state: { oldLeads: [{ id: 'bot-b', name: 'Bob', handle: 'bob', team: 'opc' }] } }, async () => {
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    const posts = mockFetch();
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    const tree = await renderSettled(panel, {}, hooks);
    click(tree, 'data-dsh-bots-old-leads-keep');
    await flush();
    assert.equal(posts.some((p) => p.path === '/__dsh_bots/delete'), false, 'keeping leads never deletes their records');
    assert.ok(posts.some((p) => p.path === '/__dsh_bots/lead-notice/dismiss'));
    hooks.runCleanups();
  });
});

test('the old-leads notice reports a failed removal instead of dismissing it as successful', async () => {
  await withTaskState({ state: { oldLeads: [{ id: 'bot-b', name: 'Bob', handle: 'bob', team: 'opc' }] } }, async () => {
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    mockFetch();
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/delete')) return { ok: true, json: async () => ({ ok: false, reason: 'Bob is still assigned to work' }) };
      return baseFetch(url, init);
    };
    try {
      const panel = seen.slots.find((s) => s.options.name === 'main').component;
      let tree = await renderSettled(panel, {}, hooks);
      click(tree, 'data-dsh-bots-old-leads-remove');
      await flush();
      await flush();
      hooks.rewind();
      tree = panel({});
      const [toast] = findAll(tree, (n) => n.props['data-dsh-bots-toast'] === 'error');
      assert.match(collect(toast).join(' '), /Could not remove Bob\./);
      assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-old-leads']).length, 0, 'the failed notice remains dismissed after explaining the failure');
    } finally {
      hooks.runCleanups();
      globalThis.fetch = baseFetch;
    }
  });
});

test('usage: a by-task table, and the old task counts read as runs', async () => {
  USAGE.tickets = [{ id: 'tquestion', title: 'Which logo do you prefer?', bot: 'bot-b', stage: 'question', runs: 2, tokens: 15_000, cost: { USD: 0.025 } }];
  USAGE.tasks[1].ticket = 'tworking1';
  try {
    const v = await openView('data-dsh-bots-usage-entry');
    const text = collect(v.tree).join(' ');
    assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-tile'] === 'runs')[0]).join(' '), /Runs 7/);
    assert.match(text, /Recent runs/);
    assert.match(text, /By task/);
    assert.doesNotMatch(text, /Recent tasks/);
    const bots = findAll(v.tree, (n) => n.props['data-dsh-bots-usage-bots'])[0];
    assert.match(collect(bots.children.find((c) => c.type === 'thead')).join(' '), /Bot Runs Tokens Cost/);
    const [row] = findAll(v.tree, (n) => n.props['data-dsh-bots-usage-ticket'] === 'tquestion');
    assert.match(collect(row).join(' '), /Which logo do you prefer\? Needs your answer Bob 2 15K \$0\.025/);
    // A run that belongs to a task links to it; a task row opens it.
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-usage-run-task'] === 'tworking1').length, 1);
    row.props.onClick();
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tquestion').length, 1);
    v.hooks.runCleanups();
  } finally {
    delete USAGE.tickets;
    delete USAGE.tasks[1].ticket;
  }
  // zh: runs are 回合, by task is 按任务.
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const zh = seen.locale.dict.zh;
  assert.equal(zh.tileRuns, '回合');
  assert.equal(zh.recentRuns, '最近的回合');
  assert.equal(zh.byTask, '按任务');
  assert.equal(zh.tasks, '任务');
});

test('chat: a delegation is one line that opens its task; a report shows its status', async () => {
  await withFixtures(() => {
    MESSAGES.push(
      { id: 'm6', from: 'bot-a', to: 'bot-b', text: 'Draw two logos and ask Kada', at: Date.now() - 4_000, kind: 'dm', ticket: 'tquestion' },
      { id: 'm7', from: 'bot-b', to: 'bot-a', text: 'Blue or green?', at: Date.now() - 2_000, kind: 'dm', ticket: 'tquestion', status: 'question' },
    );
  }, async () => {
    const v = await openTab('chat', 'bot-a');
    await v.rerender();
    const [card] = findAll(v.tree, (n) => n.props['data-dsh-bots-task-card'] === 'tquestion');
    assert.ok(card, 'the delegation is a row that links to its task');
    const words = collect(card).join(' ');
    assert.match(words, /^AD Ada .*Bob Which logo do you prefer\? Needs your answer \d/, 'who to whom, the title from the Host, its stage, the time');
    assert.equal(card.type, 'button');
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-report']).map((n) => n.props['data-dsh-bots-report']), ['question']);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-task-card']).length, 1, 'a report is not a second card');
    card.props.onClick({ stopPropagation() {} });
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tquestion').length, 1);
    // The activity view marks the same two messages.
    click(v.tree, 'data-dsh-bots-activity');
    await v.rerender();
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-event-task']).map((n) => n.props['data-dsh-bots-event-task']), ['tquestion', 'tquestion']);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-report'] === 'question').length, 1);
    v.hooks.runCleanups();
  });
});

test('a teammate reply opens its linked task from the conversation', async () => {
  await withFixtures(() => {
    MESSAGES.push({ id: 'worker-reply', from: 'bot-b', to: 'user', text: 'I compared both logos.', at: Date.now(), kind: 'reply', ticket: 'tquestion', status: 'done' });
  }, async () => {
    const v = await openTab('chat', 'bot-a');
    const [link] = findAll(v.tree, (n) => n.props['data-dsh-bots-report-task'] === 'tquestion');
    assert.ok(link, 'the teammate reply links to the task it reports on');
    link.props.onClick();
    await v.rerender(4);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tquestion').length, 1);
    v.hooks.runCleanups();
  });
});

test('the conversation: bot_send_message shows the task it opened, a report its status; a task conversation’s badge opens the task', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const view = seen.slots.find((s) => s.options.name === 'tool.call.toolview' && s.options.key === 'bot_send_message').component;
  const meta = { to: { id: 'bot-b', name: 'Bob', handle: 'bob', avatar: BOTS[1].avatar }, from: { id: 'bot-a', name: 'Ada', handle: 'ada', avatar: BOTS[0].avatar }, ticket: { id: 'tqueued01', title: 'Translate the docs' }, stage: 'queued' };
  hooks.reset();
  let tree = view({ phase: 'result', block: { callId: 'c2', call: { argsRaw: '{"to":"@bob","text":"Translate the docs into German"}' }, content: [{ type: 'text', text: 'Task tqueued01 opened' }], isError: false, meta } });
  const [card] = findAll(tree, (n) => n.props['data-dsh-bots-task-card'] === 'tqueued01');
  assert.match(collect(card).join(' '), /Translate the docs .*Task · Bob .*Queued/);
  card.props.onClick({ stopPropagation() {} });
  assert.deepEqual(seen.selected, ['bots'], 'it opens the panel on the task');
  hooks.reset();
  tree = view({ phase: 'result', block: { callId: 'c3', call: { argsRaw: '{"status":"done","text":"All translated."}' }, content: [], isError: false, meta: { from: meta.to, ticket: 'tqueued01' } } });
  assert.match(collect(tree).join(' '), /Report/);
  assert.deepEqual(findAll(tree, (n) => n.props['data-dsh-bots-report']).map((n) => n.props['data-dsh-bots-report']), ['done']);
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-task-card']).length, 0);
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-report-task'] === 'tqueued01').length, 1);

  const badge = seen.slots.find((s) => s.options.name === 'conversation.session.header.utilities').component;
  hooks.reset();
  badge({ sessionId: 'ticket-tquestion' });
  await flush();
  await flush();
  hooks.rewind();
  const b = badge({ sessionId: 'ticket-tquestion' });
  assert.equal(b.props['data-dsh-bots-badge'], 'bot-b', 'the bot from the task when the session map lacks it');
  assert.equal(b.props['data-dsh-bots-badge-task'], 'tquestion');
  assert.match(b.props.title, /A task of Bob: Which logo do you prefer\?/);
  b.props.onClick();
  assert.deepEqual(seen.selected, ['bots', 'bots']);
  hooks.runCleanups();
});

// --- what the Host emits since the Thread routing (PLAN-0.8 §13) -------------------------------

test('a dispatcher alone works by itself: no router-only tools or notice until the team has a teammate', async () => {
  await withTaskState({ state: { routerActive: false, routerNoticePending: true }, bots: [{ tools: { deny: [] } }] }, async () => {
    const v = await openTab('profile', 'bot-a');
    // Alone, it keeps every tool: nothing is marked off for a router, and no light-model hint.
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-router-off'] || n.props['data-dsh-bots-router-allowed'] || n.props['data-dsh-bots-router-tool']).length, 0);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ability'] === 'code')[0].props['data-on'], true);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-router-model-hint']).length, 0);
    assert.doesNotMatch(collect(v.tree).join(' '), /As the dispatcher it does not search the web, run commands/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-router-notice']).length, 0, 'the notice waits until it applies');
    v.hooks.runCleanups();
  });
  // With a teammate it routes: the router's view of its tools, and the notice.
  await withTaskState({ state: { routerActive: true, routerNoticePending: true }, bots: [{ tools: { deny: [] } }] }, async () => {
    const v = await openTab('profile', 'bot-a');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-router-model-hint']).length, 1);
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-router-off']).map((n) => n.props['data-dsh-bots-router-off']), ['code']);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-router-notice']).length, 1);
    v.hooks.runCleanups();
  });
});

const TG1 = 'telegram:bot-a/tg1:42';
const TG2 = 'telegram:bot-a/tg1:77';
const SL = 'slack:bot-a/sl1:C042:1700000000.0001';
const DC = 'discord:bot-a/dc1:998877';

test('chat: with several chats in a turn, the plain reply says it reached none of them and each bot_reply names its chat', async () => {
  const now = Date.now();
  await withFixtures(() => {
    MESSAGES.push(
      { id: 'm10', from: 'user', to: 'bot-a', text: 'Book the flights', at: now - 9_000, kind: 'user', via: 'telegram', who: 'Kada', thread: TG1 },
      { id: 'm11', from: 'user', to: 'bot-a', text: 'Book the hotel', at: now - 8_500, kind: 'user', via: 'telegram', who: 'Lin', thread: TG2 },
      { id: 'm12', from: 'user', to: 'bot-a', text: 'And the car', at: now - 8_000, kind: 'user', via: 'slack', who: 'Bob', thread: SL },
      { id: 'm13', from: 'bot-a', to: 'user', text: 'All three are on their way.', at: now - 7_000, kind: 'reply', thread: 'panel:sess-a', notSent: true, choices: [TG1, TG2, SL, DC] },
      { id: 'm14', from: 'bot-a', to: 'user', text: 'Flights booked.', at: now - 6_000, kind: 'reply', via: 'telegram', thread: TG1 },
      { id: 'm15', from: 'bot-a', to: 'user', text: 'Hotel booked.', at: now - 5_500, kind: 'reply', via: 'telegram', thread: TG2 },
      { id: 'm16', from: 'bot-a', to: 'user', text: 'Car booked.', at: now - 5_000, kind: 'reply', via: 'slack', thread: SL },
    );
  }, async () => {
    const v = await openTab('chat', 'bot-a');
    // Two chats of the same app keep their own headers, so every answer shows where it went.
    const marks = findAll(v.tree, (n) => n.props['data-dsh-bots-via']).map((n) => collect(n).join(''));
    assert.deepEqual(marks, ['Telegram · Kada', 'Telegram · Lin', 'Slack · Bob', '→ Telegram · Kada', '→ Telegram · Lin', '→ Slack · Bob · thread']);
    const notSent = findAll(v.tree, (n) => n.props['data-dsh-bots-not-sent']);
    assert.equal(notSent.length, 1);
    // A chat nobody in the timeline wrote from reads by its id.
    assert.equal(collect(notSent[0]).join(''), 'Not sent to any chat: this turn involved several (Telegram · Kada, Telegram · Lin, Slack · Bob · thread, Discord · 998877).');
    // The activity view marks the same.
    click(v.tree, 'data-dsh-bots-activity');
    await v.rerender();
    const [badge] = findAll(v.tree, (n) => n.props['data-dsh-bots-not-sent']);
    assert.equal(collect(badge).join(''), 'Not sent');
    assert.equal(badge.props.title, 'Telegram · Kada, Telegram · Lin, Slack · Bob · thread, Discord · 998877');
    const sent = findAll(v.tree, (n) => n.props['data-dsh-bots-event'] === 'reply' && findAll(n, (x) => x.props['data-dsh-bots-via']).length).map((n) => collect(findAll(n, (x) => x.props['data-dsh-bots-via'])[0]).join(''));
    assert.deepEqual(sent, ['Slack · Bob · thread', 'Telegram · Lin', 'Telegram · Kada']);
    v.hooks.runCleanups();
  });
});

test('chat: a turn the model could not finish shows the Host’s notice in the error colour, and the activity view marks it failed (0.16.1)', async () => {
  const now = Date.now();
  await withFixtures(() => {
    MESSAGES.push(
      { id: 'm17', from: 'user', to: 'bot-a', text: 'Plan the release', at: now - 9_000, kind: 'user', thread: 'panel:sess-a' },
      { id: 'm18', from: 'bot-a', to: 'user', chat: 'bot-a', text: "Couldn't reply: the model call failed (Connection error.). Send it again in a moment.", at: now - 8_000, kind: 'reply', error: 'Connection error.', thread: 'panel:sess-a' },
      { id: 'm19', from: 'bot-a', to: 'user', chat: 'bot-a', text: 'Here is the plan.', at: now - 7_000, kind: 'reply', thread: 'panel:sess-a' },
    );
  }, async () => {
    const v = await openTab('chat', 'bot-a');
    const failed = findAll(v.tree, (n) => n.props['data-dsh-bots-turn-failed']);
    assert.equal(failed.length, 1);
    assert.equal(failed[0].props['data-dsh-bots-turn-failed'], 'm18');
    assert.match(collect(failed[0]).join(''), /Connection error\./);
    // The notice is no Markdown answer; an ordinary answer keeps its body.
    const row = (id) => findAll(v.tree, (n) => n.props['data-dsh-bots-msg-id'] === id)[0];
    assert.equal(findAll(row('m18'), (n) => n.props['data-dsh-bots-reply-text']).length, 0);
    assert.equal(findAll(row('m19'), (n) => n.props['data-dsh-bots-reply-text']).length, 1);
    click(v.tree, 'data-dsh-bots-activity');
    await v.rerender();
    const [badge] = findAll(v.tree, (n) => n.props['data-dsh-bots-turn-failed']);
    assert.equal(collect(badge).join(''), 'Failed');
    assert.equal(badge.props.title, 'Connection error.');
    v.hooks.runCleanups();
  });
});

test('chat: a follow-up that went straight to a task links to it; a stuck or failed notice shows the task’s stage', async () => {
  const now = Date.now();
  await withFixtures(() => {
    MESSAGES.push(
      { id: 'm20', from: 'user', to: 'bot-b', text: 'Green, please', at: now - 6_000, kind: 'user', via: 'telegram', who: 'Kada', thread: TG1, ticket: 'tquestion' },
      { id: 'm21', from: 'bot-b', to: 'bot-a', text: 'Task tworking1 stalled: no report after a status check.', at: now - 4_000, kind: 'dm', ticket: 'tworking1', status: 'stalled' },
      { id: 'm22', from: 'bot-b', to: 'bot-a', text: 'Task tfailed01 failed: Connection refused (3 tries).', at: now - 3_000, kind: 'dm', ticket: 'tfailed01', status: 'failed' },
      // A task you asked for yourself: the notice is to you.
      { id: 'm23', from: 'bot-c', to: 'user', text: 'Task tstalled1 stalled: no report after a status check.', at: now - 2_000, kind: 'dm', ticket: 'tstalled1', status: 'stalled' },
    );
  }, async () => {
    const v = await openTab('chat', 'bot-b');
    await v.rerender();
    const [link] = findAll(v.tree, (n) => n.props['data-dsh-bots-report-task'] === 'tquestion');
    assert.equal(collect(link).join(''), 'Went to its task');
    assert.match(link.props.title, /goes straight to that task/);
    // Notices: the stage of a task and a link to it, not a delegation card or a report.
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-stage']).map((n) => [n.props['data-dsh-bots-stage'], collect(n).join('')]), [['stalled', 'Stuck'], ['failed', 'Failed'], ['stalled', 'Stuck']]);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-task-card']).length, 0);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-report']).length, 0);
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-report-task']).map((n) => n.props['data-dsh-bots-report-task']), ['tquestion', 'tworking1', 'tfailed01', 'tstalled1']);
    link.props.onClick();
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tquestion').length, 1);
    // The activity view shows the stages too.
    click(v.tree, 'data-dsh-bots-activity');
    await v.rerender();
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-stage']).map((n) => n.props['data-dsh-bots-stage']), ['stalled', 'failed', 'stalled']);
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-event-task']).map((n) => n.props['data-dsh-bots-event-task']), ['tstalled1', 'tfailed01', 'tworking1', 'tquestion']);
    v.hooks.runCleanups();
  });
});

// --- bot-to-bot detail, replies, live status -----------------------------------------------------

/** Patch the fixtures' state and bots for one test, then put them back. */
async function withLive(patch, fn) {
  const saved = { state: { ...STATE }, bots: BOTS.map((b) => ({ ...b })) };
  Object.assign(STATE, patch.state ?? {});
  (patch.bots ?? []).forEach((p, i) => p && Object.assign(BOTS[i], p));
  try {
    await fn();
  } finally {
    for (const k of Object.keys(STATE)) if (!(k in saved.state)) delete STATE[k];
    Object.assign(STATE, saved.state);
    BOTS.forEach((b, i) => {
      for (const k of Object.keys(b)) if (!(k in saved.bots[i])) delete b[k];
      Object.assign(b, saved.bots[i]);
    });
  }
}
const DELEGATIONS = () => {
  const now = Date.now();
  MESSAGES.push(
    { id: 'm30', from: 'bot-a', to: 'bot-b', text: 'Fix the login bug\nIt fails on Safari only; the cookie may lack SameSite.\nDeploy when green.', at: now - 5_000, kind: 'dm', ticket: 'tworking1' },
    { id: 'm31', from: 'bot-a', to: 'bot-c', text: 'Translate the docs into German.', at: now - 4_000, kind: 'dm', ticket: 'tqueued01' },
    { id: 'm32', from: 'bot-b', to: 'bot-a', text: 'Found the cause. The cookie had no SameSite flag.', at: now - 3_000, kind: 'dm', ticket: 'tworking1', status: 'progress' },
    { id: 'm33', from: 'bot-a', to: 'user', text: 'Two tasks are out: **Bob** fixes the login bug, 研究员 translates the docs.', at: now - 2_000, kind: 'reply' },
  );
};

test('a failed delegation detail request leaves the chat summary available', async () => {
  await withFixtures(DELEGATIONS, async () => {
    let failedReads = 0;
    const v = await openTab('chat', 'bot-a', {}, async (url) => {
      if (url.endsWith('/tickets/tworking1')) {
        failedReads += 1;
        throw new Error('ticket service unavailable');
      }
    });
    try {
      await v.rerender(2);
      assert.ok(failedReads > 0, 'the linked task detail request failed');
      assert.match(collect(v.tree).join(' '), /Fix the login bug/);
    } finally {
      v.hooks.runCleanups();
    }
  });
});

test('chat: what bots say to each other runs as one compact group; Short adds two lines, Full the whole message and its task card', async () => {
  await withFixtures(DELEGATIONS, async () => {
    const v = await openTab('chat', 'bot-a');
    await v.rerender();
    // One line (the default): consecutive messages between bots are one group of rows, no nested task cards.
    let groups = findAll(v.tree, (n) => n.props['data-dsh-bots-traffic']);
    assert.deepEqual(groups.map((g) => [g.props['data-dsh-bots-traffic'], g.props['data-level']]), [[1, 'line'], [3, 'line']]);
    const rows = findAll(groups[1], (n) => n.props.className === 'dshb-tline');
    assert.deepEqual(rows.map((r) => collect(findAll(r, (n) => n.props['data-dsh-bots-subject'])[0]).join('')), ['Fix the login bug', 'Translate the docs', 'Found the cause.']);
    assert.equal(findAll(groups[1], (n) => n.props['data-dsh-bots-short']).length, 0);
    assert.equal(findAll(groups[1], (n) => n.props['data-dsh-bots-task-card']).length, 2, 'the rows themselves link to the tasks');
    assert.equal(findAll(groups[1], (n) => n.props['data-dsh-bots-task-card'] && n.type !== 'button').length, 0);
    assert.deepEqual(findAll(groups[1], (n) => n.props['data-dsh-bots-report']).map((n) => n.props['data-dsh-bots-report']), ['progress']);
    // The time shows once for a run in the same minute.
    assert.ok(findAll(groups[1], (n) => n.props.className === 'dshb-ttime').filter((n) => collect(n).join('') !== '').length <= 2);
    // A DM without a task unfolds where it is.
    const dm = findAll(groups[0], (n) => n.props['data-dsh-bots-expand'])[0];
    dm.props.onClick({ stopPropagation() {} });
    await v.rerender();
    assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-traffic'])[0]).join(' '), /Please write the code/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-traffic'])[0].children[0].props['data-level'], 'full');
    // The reply to you is no box: full-strength text, as in the main conversation.
    const [reply] = findAll(v.tree, (n) => n.props['data-dsh-bots-reply-text']);
    assert.equal(reply.props.className, 'dshb-reply');
    assert.equal(reply.props.style, undefined);
    assert.match(source, /\.dshb-reply\{font-size:\$\{FONT\};line-height:1\.65;color:\$\{C\.primary\}/);
    v.hooks.runCleanups();
  });
  await withLive({ state: { display: { botMessages: 'short' } } }, () =>
    withFixtures(DELEGATIONS, async () => {
      const v = await openTab('chat', 'bot-a');
      await v.rerender();
      const group = findAll(v.tree, (n) => n.props['data-dsh-bots-traffic'])[1];
      assert.equal(group.props['data-level'], 'short');
      // The text's first lines under each row; the row names a title only when the text does not start with it.
      assert.deepEqual(findAll(group, (n) => n.props['data-dsh-bots-short']).map((n) => collect(n).join('').slice(0, 30)), ['Fix the login bug\nIt fails on ', 'Translate the docs into German', 'Found the cause. The cookie ha']);
      assert.deepEqual(findAll(group, (n) => n.props['data-dsh-bots-subject']).map((n) => collect(n).join('')), ['', '', '']);
      v.hooks.runCleanups();
    }),
  );
  await withLive({ state: { display: { botMessages: 'full' } } }, () =>
    withFixtures(DELEGATIONS, async () => {
      const v = await openTab('chat', 'bot-a');
      await v.rerender();
      const group = findAll(v.tree, (n) => n.props['data-dsh-bots-traffic'])[1];
      assert.equal(group.props['data-level'], 'full');
      // The task card is back for a delegation, and the whole text; a report links to its task.
      assert.deepEqual(findAll(group, (n) => n.props['data-dsh-bots-task-card']).map((n) => n.props['data-dsh-bots-task-card']), ['tworking1', 'tqueued01']);
      assert.match(collect(group).join(' '), /Deploy when green/);
      assert.deepEqual(findAll(group, (n) => n.props['data-dsh-bots-report-task']).map((n) => n.props['data-dsh-bots-report-task']), ['tworking1']);
      v.hooks.runCleanups();
    }),
  );
});

test('chat: a message added to a task opened earlier shows its own words, marked Added, not the task a second time', async () => {
  const ADDITIONS = () => {
    const now = Date.now();
    MESSAGES.push(
      { id: 'm40', from: 'bot-a', to: 'bot-b', text: 'Fix the login bug\nIt fails on Safari only.', at: now - 5_000, kind: 'dm', ticket: 'tworking1' },
      // Logged before the Host marked additions: told apart by coming after the task's opening.
      { id: 'm41', from: 'bot-a', to: 'bot-b', text: 'Check Firefox too. It may be the same cookie.', at: now - 4_000, kind: 'dm', ticket: 'tworking1' },
      { id: 'm42', from: 'bot-a', to: 'bot-b', text: 'The person says it is urgent.', at: now - 3_000, kind: 'dm', ticket: 'tworking1', added: true },
      { id: 'm43', from: 'bot-b', to: 'bot-a', text: 'Found the cause.', at: now - 2_000, kind: 'dm', ticket: 'tworking1', status: 'progress' },
    );
  };
  await withFixtures(ADDITIONS, async () => {
    const v = await openTab('chat', 'bot-a');
    await v.rerender();
    // One row is the task; the two additions name what was added, and the report stays a report.
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-task-card'] === 'tworking1').length, 1);
    const adds = findAll(v.tree, (n) => n.props['data-dsh-bots-added-task'] === 'tworking1');
    assert.deepEqual(adds.map((r) => collect(findAll(r, (n) => n.props['data-dsh-bots-subject'])[0]).join('')), ['Check Firefox too.', 'The person says it is urgent.']);
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-added'] === 'tworking1').map((n) => collect(n).join('')), ['Added', 'Added']);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-added-task'] && findAll(n, (c) => c.props['data-dsh-bots-live'] || c.props['data-dsh-bots-stage']).length > 0).length, 0, 'an addition carries no stage of its own');
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-report']).map((n) => n.props['data-dsh-bots-report']), ['progress']);
    // It opens its task.
    adds[0].props.onClick({ stopPropagation() {} });
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tworking1').length, 1);
    v.hooks.runCleanups();
  });
  await withLive({ state: { display: { botMessages: 'full' } } }, () =>
    withFixtures(ADDITIONS, async () => {
      const v = await openTab('chat', 'bot-a');
      await v.rerender();
      // In full: the task card once, the added words in whole, and a link to the task.
      assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-task-card']).map((n) => n.props['data-dsh-bots-task-card']), ['tworking1']);
      assert.match(collect(v.tree).join(' '), /It may be the same cookie\./);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-added-task'] === 'tworking1' && n.type === 'button').length, 2);
      v.hooks.runCleanups();
    }),
  );
});

test('chat: a task waiting for the person says it asks them, before what it last ran', async () => {
  const now = Date.now();
  const task = { kind: 'tool', tool: 'write', detail: 'SKILL.md', startedAt: now - 60_000, stepAt: now - 55_000, steps: 4, botId: 'bot-b', title: 'Fix the login bug' };
  const row = TICKETS.find((r) => r.id === 'tworking1');
  row.asking = true;
  try {
    for (const level of ['line', 'full']) {
      await withLive({ state: { at: now, taskActivity: { tworking1: task }, display: { botMessages: level } } }, () =>
        withFixtures(DELEGATIONS, async () => {
          const v = await openTab('chat', 'bot-a');
          await v.rerender();
          const [line] = findAll(v.tree, (n) => n.props.className === 'dshb-tline' && findAll(n, (c) => c.props['data-dsh-bots-task-asking'] === 'tworking1').length > 0);
          assert.ok(line, `${level}: the row says the task asks you`);
          assert.equal(findAll(line, (n) => n.props['data-dsh-bots-live'] === 'chip').length, 0, `${level}: not that it is still writing`);
          v.hooks.runCleanups();
        }),
      );
    }
  } finally {
    delete row.asking;
  }
});

test('settings: messages between bots take one of three levels and save with the rest', async () => {
  const v = await openView('data-dsh-bots-settings');
  assert.match(collect(v.tree).join(' '), /Messages between bots/);
  const choice = () => findAll(v.tree, (n) => n.props['data-dsh-bots-bot-messages']).map((n) => [n.props['data-dsh-bots-bot-messages'], n.props['data-active'], collect(n).join('')]);
  assert.deepEqual(choice(), [['line', true, 'One line'], ['short', false, 'Short'], ['full', false, 'Full']], 'one line when the Host has none');
  click(v.tree, 'data-dsh-bots-bot-messages', 'short');
  await v.rerender(1);
  assert.deepEqual(choice().map((c) => c[1]), [false, true, false]);
  assert.match(collect(v.tree).join(' '), /first two lines/);
  click(v.tree, 'data-dsh-bots-settings-save');
  await v.rerender();
  const post = v.posts.find((p) => p.path.endsWith('/settings'));
  assert.deepEqual(post.body.patch.display, { botMessages: 'short' });
  v.hooks.runCleanups();
});

test('live status: the working row, the list, the tasks and a delegation say what runs now, and its time ticks', async () => {
  const now = Date.now();
  const home = { kind: 'tool', tool: 'bash', detail: 'npm test', startedAt: now - 65_000, stepAt: now - 42_000, steps: 3 };
  const task = { kind: 'thinking', startedAt: now - 20_000, stepAt: now - 5_000, steps: 2, botId: 'bot-b', title: 'Fix the login bug' };
  await withLive({ state: { at: now, taskActivity: { tworking1: task } }, bots: [{ status: 'running', activity: home }, { status: 'idle', avatarPending: true }] }, () =>
    withFixtures(DELEGATIONS, async () => {
      const v = await openTab('chat', 'bot-a');
      await v.rerender();
      // The chat's working row: who, what it runs (the command set off as code), for how long, then the step and the turn's time.
      const [row] = findAll(v.tree, (n) => n.props['data-dsh-bots-working'] === 'bot-a');
      assert.ok(row);
      const words = collect(row).join('');
      assert.match(words, /^ADAdaRunning npm test · 4[23]s/);
      assert.match(words, /step 3 · 1m 0[56]s so far$/);
      assert.equal(collect(findAll(row, (n) => n.props.className === 'dshb-act-code')[0]).join(''), 'npm test');
      // The list: a bot at work says what it does; one working on a task says what the task does; a picture being drawn turns on its avatar.
      const rail = (id) => findAll(v.tree, (n) => n.props['data-dsh-bots-row'] === id)[0];
      assert.match(collect(findAll(rail('bot-a'), (n) => n.props['data-dsh-bots-row-live'] === 'home')[0]).join(''), /^Running npm test· 4[23]s$/);
      assert.match(collect(findAll(rail('bot-b'), (n) => n.props['data-dsh-bots-row-live'] === 'task')[0]).join(''), /^Thinking· [56]s$/);
      assert.equal(findAll(rail('bot-b'), (n) => n.props['data-dsh-bots-avatar-pending']).length, 1);
      assert.equal(findAll(rail('bot-b'), (n) => n.props['data-dsh-bots-status'] === 'running').length, 1, 'working on a task is working');
      // The delegation's stage is alive while its task runs.
      const [chip] = findAll(v.tree, (n) => n.props['data-dsh-bots-live'] === 'chip');
      assert.match(collect(chip).join(''), /^Thinking[56]s$/);
      // The Tasks view: the working task's last line.
      click(v.tree, 'data-dsh-bots-tasks-entry');
      await v.rerender();
      assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-task-live'] === 'tworking1')[0]).join(''), /^Thinking· [56]s$/);
      v.hooks.runCleanups();
    }),
  );
});

test('live status formats hour-long activity and unknown action categories', async () => {
  const now = Date.now();
  const home = { kind: 'tool', tool: 'bot_create', detail: 'Create QA role', startedAt: now - 2 * 60 * 60_000, stepAt: now - 61 * 60_000, steps: 2 };
  await withLive({ state: { at: now }, bots: [{ status: 'running', activity: home }] }, async () => {
    const v = await openTab('chat', 'bot-a');
    try {
      const [row] = findAll(v.tree, (node) => node.props['data-dsh-bots-working'] === 'bot-a');
      assert.ok(row);
      assert.equal(findAll(row, (node) => node.props['data-dsh-bots-act'] === 'act_team').length, 1);
      assert.match(collect(row).join(''), /Updating the team · 1h 01m/);
      assert.match(collect(row).join(''), /step 2 · 2h 00m so far/);
    } finally {
      v.hooks.runCleanups();
    }
  });
});

test('live words: each kind of tool reads as what it does, in English and Chinese', async () => {
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const { en, zh } = seen.locale.dict;
  const acts = Object.keys(en).filter((k) => k.startsWith('act_'));
  assert.ok(acts.length >= 30);
  for (const k of [...acts, 'workingPlain', 'liveTotal', 'elapsedS', 'elapsedM', 'elapsedH', 'avatarDrawing', 'setChat', 'setBotMessages', 'botMessages_line', 'botMessages_short', 'botMessages_full', 'setBotMessagesHint_line', 'setBotMessagesHint_short', 'setBotMessagesHint_full']) {
    assert.ok(zh[k] && zh[k] !== en[k], `zh ${k}`);
    if (/\{detail\}/.test(en[k])) assert.match(zh[k], /\{detail\}/, `zh ${k} keeps the detail`);
  }
  // Every kind of tool the client names has its words.
  for (const id of ['run', 'read', 'edit', 'write', 'find', 'search', 'fetch', 'helper', 'skill', 'memory', 'recall']) assert.ok(en[`act_${id}`] && en[`act_${id}_bare`], id);
  for (const id of ['delegate', 'followup', 'report', 'ask', 'draw', 'remember', 'reply', 'team', 'schedule', 'plan', 'job', 'office', 'tool', 'thinking', 'writing']) assert.ok(en[`act_${id}`], id);
});

test('task words: every stage, report status and action has English and Chinese', async () => {
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const { en, zh } = seen.locale.dict;
  const keys = [
    ...['question', 'failed', 'stalled', 'queued', 'working', 'done', 'stopped'].map((s) => `stage_${s}`),
    ...['progress', 'done', 'blocked', 'question'].map((s) => `report_${s}`),
    ...['stop', 'retry', 'close'].map((a) => `taskDid_${a}`),
    'kind_report',
    ...['notSent', 'notSentChats', 'threadPart', 'threadTopic', 'followUpTask', 'followUpHint'],
  ];
  for (const k of keys) {
    assert.ok(en[k], `en ${k}`);
    assert.ok(zh[k] && zh[k] !== en[k], `zh ${k}`);
  }
  // The screen says task, never ticket.
  for (const [k, v] of Object.entries(en)) assert.doesNotMatch(String(v), /ticket/i, k);
  for (const [k, v] of Object.entries(zh)) assert.doesNotMatch(String(v), /ticket|工单/i, k);
});

// --- questions a bot asks (ask_user_question) -------------------------------------------------------

const DB_ASK = { id: 'ask-1', botId: 'bot-a', sessionId: 'sess-a', at: Date.now(), questions: [{ id: 'db', question: 'Which database?', header: 'Storage', detail: 'For the launch site.', options: [{ label: 'Postgres', description: 'A server.' }, { label: 'SQLite' }] }] };
/** The panel with some questions waiting (state `asks`), and what it posted; `answer` replies to the answer route. */
async function withAsks({ asks, rows = {}, answer = () => ({ ok: true }), services = {} }, fn) {
  const saved = { asks: STATE.asks, asking: BOTS.map((b) => b.asking), rows: TICKETS.map((r) => r.asking) };
  STATE.asks = asks;
  BOTS.forEach((b) => (b.asking = asks.filter((a) => a.botId === b.id && !a.ticketId).length));
  TICKETS.forEach((r) => (r.asking = rows[r.id]));
  try {
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext({ services });
    exports.apply(ctx);
    const posts = mockFetch();
    const inner = globalThis.fetch;
    globalThis.fetch = async (url, init) => (/\/asks\/[^/]+\/answer$/.test(String(url)) ? (posts.push({ path: String(url), body: JSON.parse(init.body) }), { ok: true, json: async () => answer() }) : inner(url, init));
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    const v = { hooks, posts, seen, tree: await renderSettled(panel, {}, hooks) };
    v.rerender = async (n = 3) => {
      for (let i = 0; i < n; i += 1) {
        hooks.rewind();
        v.tree = panel({});
        await flush();
      }
      hooks.rewind();
      v.tree = panel({});
      return v.tree;
    };
    await fn(v);
    hooks.runCleanups();
  } finally {
    STATE.asks = saved.asks;
    if (saved.asks === undefined) delete STATE.asks;
    BOTS.forEach((b, i) => (saved.asking[i] === undefined ? delete b.asking : (b.asking = saved.asking[i])));
    TICKETS.forEach((r, i) => (saved.rows[i] === undefined ? delete r.asking : (r.asking = saved.rows[i])));
  }
}
const askCard = (tree, id) => findAll(tree, (n) => n.props['data-dsh-bots-ask'] === id)[0];
const askOption = (tree, label) => findAll(tree, (n) => n.props['data-dsh-bots-ask-option'] === label)[0];

test('questions: the bot\'s chat shows its question, one click answers it, and it leaves with the next state', async () => {
  await withAsks({ asks: [DB_ASK] }, async (v) => {
    const [badge] = findAll(v.tree, (n) => n.props['data-dsh-bots-row-asking'] !== undefined);
    assert.equal(badge.props['data-dsh-bots-row-asking'], 1);
    assert.equal(badge.props['aria-label'], '1 waiting for your answer');
    const card = askCard(v.tree, 'ask-1');
    const text = collect(card).join(' ');
    for (const s of ['Ada is asking you', 'Storage', 'Which database?', 'For the launch site.', 'Postgres', 'A server.', 'SQLite']) assert.ok(text.includes(s), s);
    assert.equal(findAll(card, (n) => n.props['data-dsh-bots-ask-submit']).length, 0, 'one single choice needs no Submit');
    assert.equal(askOption(card, 'SQLite').props.role, undefined);
    askOption(v.tree, 'Postgres').props.onClick();
    await v.rerender(0);
    assert.equal(askOption(v.tree, 'Postgres').props.disabled, true, 'disabled while posting');
    delete STATE.asks;
    await v.rerender();
    assert.deepEqual(v.posts.filter((p) => p.path.includes('/asks/')), [{ path: '/__dsh_bots/asks/ask-1/answer', body: { answers: [{ id: 'db', selected: ['Postgres'] }] } }]);
    assert.equal(askCard(v.tree, 'ask-1'), undefined, 'answered: gone');
  });
  // Your own words go as `custom`; a refusal shows its reason and the card stays.
  await withAsks({ asks: [DB_ASK], answer: () => ({ ok: false, reason: 'the question is no longer waiting for an answer' }) }, async (v) => {
    const [other] = findAll(v.tree, (n) => n.props['data-dsh-bots-ask-other'] === 'db');
    assert.equal(other.props.placeholder, 'Or type your own answer');
    other.props.onChange({ target: { value: ' DuckDB ' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-ask-send'] === 'db')[0].props.onClick();
    await v.rerender();
    assert.deepEqual(v.posts.at(-1).body, { answers: [{ id: 'db', selected: [], custom: 'DuckDB' }] });
    assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-ask-error'])[0]).join(''), /no longer waiting/);
    assert.ok(askCard(v.tree, 'ask-1'));
  });
});

test('questions: Enter submits a free-text answer unless the user is composing text', async () => {
  await withAsks({ asks: [DB_ASK] }, async (v) => {
    let input = findAll(v.tree, (n) => n.props['data-dsh-bots-ask-other'] === 'db')[0];
    input.props.onChange({ target: { value: 'DuckDB' } });
    await v.rerender(1);
    input = findAll(v.tree, (n) => n.props['data-dsh-bots-ask-other'] === 'db')[0];
    let prevented = false;
    input.props.onKeyDown({ key: 'Enter', isComposing: true, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, false);
    assert.equal(v.posts.some((p) => p.path.includes('/asks/')), false);
    input.props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: true }, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, false);
    input.props.onKeyDown({ key: 'Enter', preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    await v.rerender();
    assert.deepEqual(v.posts.find((p) => p.path.includes('/asks/')).body, { answers: [{ id: 'db', selected: [], custom: 'DuckDB' }] });
  });
});

test('questions: Enter submits multiple answered questions from the free-text field', async () => {
  const ask = { ...DB_ASK, questions: [...DB_ASK.questions, { id: 'release', question: 'Which release?' }] };
  await withAsks({ asks: [ask] }, async (v) => {
    for (const [id, value] of [['db', 'Postgres'], ['release', '2.4']]) {
      const input = findAll(v.tree, (node) => node.props['data-dsh-bots-ask-other'] === id)[0];
      input.props.onChange({ target: { value } });
      await v.rerender(1);
    }
    const input = findAll(v.tree, (node) => node.props['data-dsh-bots-ask-other'] === 'release')[0];
    input.props.onKeyDown({ key: 'Enter', preventDefault() {} });
    await v.rerender();
    assert.deepEqual(v.posts.find((post) => post.path.includes('/asks/')).body, {
      answers: [
        { id: 'db', selected: [], custom: 'Postgres' },
        { id: 'release', selected: [], custom: '2.4' },
      ],
    });
  });
});

test('approvals: a tool waiting for approval says so on its task, and is allowed once or rejected from the panel', async () => {
  const approval = { id: 'ask-9', botId: 'bot-b', sessionId: 'ticket-tworking1', ticketId: 'tworking1', at: Date.now(), native: true, approval: { tool: 'write', callId: 'c1', display: { en: 'Write SKILL.md outside the workspace', zh: '在工作区外写入 SKILL.md' } }, questions: [{ id: 'c1', question: 'Write SKILL.md outside the workspace' }] };
  const row = TICKETS.find((r) => r.id === 'tworking1');
  row.askingApproval = true;
  try {
    await withAsks({ asks: [approval], rows: { tworking1: true } }, async (v) => {
      click(v.tree, 'data-dsh-bots-tasks-entry');
      await v.rerender();
      assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-task-asking'] === 'tworking1')[0]).join(''), /Needs your approval/);
      click(v.tree, 'data-dsh-bots-task', 'tworking1');
      await v.rerender();
      const card = askCard(v.tree, 'ask-9');
      assert.match(collect(card).join(' '), /Bob is waiting for your approval .*Write SKILL\.md outside the workspace .*Tool: write .*Allowing it lets this one call go ahead/);
      assert.equal(findAll(card, (n) => n.props['data-dsh-bots-ask-option'] !== undefined || n.props['data-dsh-bots-ask-other'] !== undefined).length, 0, 'no options or free text');
      click(v.tree, 'data-dsh-bots-approval-allow', 'ask-9');
      await v.rerender(1);
      assert.match(v.posts.at(-1).path, /\/asks\/ask-9\/answer$/);
      assert.deepEqual(v.posts.at(-1).body, { outcome: 'allowed-once' });
      click(v.tree, 'data-dsh-bots-approval-reject', 'ask-9');
      await v.rerender(1);
      assert.deepEqual(v.posts.at(-1).body, { outcome: 'rejected' });
    });
  } finally {
    delete row.askingApproval;
  }
});

test('questions: a task\'s question puts it under Needs you; several questions are ticked and submitted; an approval opens the conversation', async () => {
  const taskAsk = { id: 'ask-2', botId: 'bot-b', sessionId: 'ticket-tworking1', ticketId: 'tworking1', at: Date.now(), continued: true, questions: [{ id: 'tools', question: 'Which checks?', multiSelect: true, options: [{ label: 'Lint' }, { label: 'Test' }] }, { id: 'name', question: 'Name the release?' }] };
  const approval = { id: 'ask-3', botId: 'bot-a', sessionId: 'sess-a', at: Date.now(), native: true, questions: [{ id: 'perm', question: 'Allow rm -rf build?' }] };
  await withAsks({ asks: [taskAsk, approval], rows: { tworking1: true } }, async (v) => {
    // The home's approval: answered in the conversation.
    const native = askCard(v.tree, 'ask-3');
    assert.match(collect(native).join(' '), /Ada is waiting for you in the conversation .*Allow rm -rf build\? .*Answer this one in the conversation\./);
    assert.equal(findAll(native, (n) => n.props['data-dsh-bots-ask-option'] !== undefined || n.props['data-dsh-bots-ask-other'] !== undefined).length, 0);
    click(v.tree, 'data-dsh-bots-ask-open', 'sess-a');
    assert.deepEqual(v.seen.opened, ['sess-a']);
    assert.equal(askCard(v.tree, 'ask-2'), undefined, 'a task\'s question is not in the home chat');
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-row-asking'] !== undefined).map((n) => n.props['data-dsh-bots-row-asking']), [1], 'only Ada\'s row: Bob\'s question is a task\'s');
    // The task needs you, and says why.
    click(v.tree, 'data-dsh-bots-tasks-entry');
    await v.rerender();
    const needs = findAll(v.tree, (n) => n.props['data-dsh-bots-task-group'] === 'needs')[0];
    assert.ok(findAll(needs, (n) => n.props['data-dsh-bots-task'] === 'tworking1').length === 1);
    assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-task-asking'] === 'tworking1')[0]).join(''), /Asks you/);
    click(v.tree, 'data-dsh-bots-task', 'tworking1');
    await v.rerender();
    const card = askCard(v.tree, 'ask-2');
    assert.match(collect(card).join(' '), /Bob is asking you .*Choose all that apply/);
    assert.match(collect(card).join(' '), /Bob went on with other work; your answer still reaches it\./);
    const submit = () => findAll(v.tree, (n) => n.props['data-dsh-bots-ask-submit'] === 'ask-2')[0];
    assert.equal(submit().props.disabled, true, 'every question needs an answer');
    assert.equal(askOption(v.tree, 'Lint').props.role, 'checkbox');
    askOption(v.tree, 'Lint').props.onClick();
    await v.rerender(1);
    askOption(v.tree, 'Test').props.onClick();
    await v.rerender(1);
    assert.equal(askOption(v.tree, 'Test').props['aria-checked'], true);
    const [free] = findAll(v.tree, (n) => n.props['data-dsh-bots-ask-other'] === 'name');
    assert.equal(free.props.placeholder, 'Type your answer');
    free.props.onChange({ target: { value: 'Apollo' } });
    await v.rerender(1);
    assert.equal(submit().props.disabled, false);
    submit().props.onClick();
    await v.rerender();
    assert.deepEqual(v.posts.filter((p) => p.path.includes('/asks/')), [{ path: '/__dsh_bots/asks/ask-2/answer', body: { answers: [{ id: 'tools', selected: ['Lint', 'Test'] }, { id: 'name', selected: [], custom: 'Apollo' }] } }]);
  });
});

test('questions: a Harness failure to open the waiting conversation is reported in the card', async () => {
  const approval = { id: 'ask-open-fail', botId: 'bot-a', sessionId: 'sess-a', at: Date.now(), native: true, questions: [{ id: 'permission', question: 'Approve the operation?' }] };
  await withAsks({ asks: [approval], services: { uiWorkspace: { openSession() { throw new Error('session view unavailable'); } } } }, async (v) => {
    click(v.tree, 'data-dsh-bots-ask-open', 'sess-a');
    await v.rerender(1);
    const error = findAll(v.tree, (node) => node.props['data-dsh-bots-ask-error'])[0];
    assert.match(collect(error).join(' '), /Could not open the conversation/);
  });
});

test('background polling skips refreshes while the document is hidden', async () => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const oldSetInterval = globalThis.setInterval;
  const oldClearInterval = globalThis.clearInterval;
  const intervals = [];
  let view;
  try {
    Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: { visibilityState: 'hidden' } });
    globalThis.setInterval = (fn, ms) => {
      const timer = { fn, ms };
      intervals.push(timer);
      return timer;
    };
    globalThis.clearInterval = () => {};
    view = await openTab('schedules');
    const before = view.posts.length;
    assert.ok(intervals.length > 0, 'the schedule view starts its normal poll timer');
    for (const timer of intervals) timer.fn();
    await flush();
    assert.equal(view.posts.length, before, 'hidden tabs do not issue background polling requests');
  } finally {
    view?.hooks.runCleanups();
    globalThis.setInterval = oldSetInterval;
    globalThis.clearInterval = oldClearInterval;
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else delete globalThis.document;
  }
});

// --- threads (PLAN-0.10 §2.2, §7) --------------------------------------------------------------

const T0 = Date.now() - 20 * MIN;
const SEARCHING = { kind: 'tool', tool: 'web_search', detail: 'Shanghai hukou 2026', startedAt: Date.now() - 30_000, stepAt: Date.now() - 8_000, steps: 2 };
const BOB_ANSWER = 'Beijing permit: three conditions.\nA degree and a contract.\nSocial insurance in Beijing.';
/** The replies in the thread under the Beijing message: yours, then Bob's answer from his task, each with the message it quotes. */
const beijingReplies = () => [
  { id: 'pq1haidia', from: 'user', to: 'bot-a', chat: 'bot-a', text: 'Does Haidian differ?', at: T0 + 2 * MIN, kind: 'user', topic: 'pbeijing1', thread: 'panel:sess-a:pbeijing1', quote: { id: 'pbeijing1', from: 'user', text: 'Look up the Beijing work residence permit' } },
  { id: 'r2', from: 'bot-b', to: 'user', chat: 'bot-a', text: BOB_ANSWER, at: T0 + 5 * MIN, kind: 'reply', topic: 'pbeijing1', thread: 'panel:sess-a:pbeijing1', ticket: 'tdone0001', status: 'done', quote: { id: 'pq1haidia', from: 'user', text: 'Does Haidian differ?' } },
];
/** Ada's chat as the Host lists it: as it was said, the bots' answers and the thread's replies among the rest. */
const mainItems = () => [
  { id: 'm-old', from: 'user', to: 'bot-a', text: 'Plan the launch', at: T0 - 5 * MIN, kind: 'user' },
  { id: 'pbeijing1', from: 'user', to: 'bot-a', chat: 'bot-a', text: 'Look up the Beijing work residence permit', at: T0, kind: 'user', thread: 'panel:sess-a' },
  { id: 'r1', from: 'bot-a', to: 'user', chat: 'bot-a', text: 'On it: I opened a task for Bob.', at: T0 + 20_000, kind: 'reply', thread: 'panel:sess-a' },
  ...beijingReplies(),
  { id: 'general', from: 'bot-a', to: 'user', chat: 'bot-a', text: 'Morning, all quiet otherwise.', at: T0 + 7 * MIN, kind: 'reply', thread: 'panel:sess-a' },
];
const CHAT_IDS = ['m-old', 'pbeijing1', 'r1', 'pq1haidia', 'r2', 'general'];
const threadSummaries = () => ({
  pbeijing1: { key: 'panel:sess-a:pbeijing1', count: 2, lastAt: T0 + 5 * MIN, last: { from: 'bot-b', text: BOB_ANSWER }, unread: 1, running: false, tickets: [ticketRow('tdone0001', 'bot-b', 'done', 'Beijing work residence permit')] },
  r1: { key: 'panel:sess-a:r1', count: 0, lastAt: 0, last: null, unread: 0, running: true, tickets: [ticketRow('tworking1', 'bot-b', 'working', 'Shanghai hukou rules', { activity: SEARCHING })] },
});
/**
 * Ada's chat served as the Host of PLAN-0.10 does: `?bot=` the chat as said and the thread summaries,
 * `&topic=` a thread (its root and replies); POST /send answers with the Host's copy (queued), and
 * POST /threads/seen marks the thread read. `send` overrides the answer to /send.
 */
async function threadsChat({ items = mainItems(), replies = { pbeijing1: beijingReplies() }, threads = threadSummaries(), send, services, state } = {}) {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext({ services });
  exports.apply(ctx);
  const posts = mockFetch();
  const base = globalThis.fetch;
  const gets = [];
  const host = { items, replies, threads, state };
  let n = 0;
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (init?.method === 'POST' && path.endsWith('/send')) {
      const body = JSON.parse(init.body);
      posts.push({ path, body });
      n += 1;
      const inThreadOf = (id) => Object.entries(host.replies).find(([, list]) => list.some((m) => m.id === id))?.[0];
      const topic = body.replyTo ? inThreadOf(body.replyTo) || body.replyTo : '';
      const message = { id: `psent000${n}`, from: 'user', to: 'bot-a', chat: 'bot-a', kind: 'user', text: body.text, at: Date.now(), ...(topic ? { topic } : {}), ...(body.replyTo && body.replyTo !== topic ? { replyTo: body.replyTo } : {}), pending: true };
      const r = send ? send(body) : { ok: true, sessionId: 'sess-a', message };
      return { ok: true, json: async () => r };
    }
    if (init?.method === 'POST' && path.endsWith('/threads/seen')) {
      const body = JSON.parse(init.body);
      posts.push({ path, body });
      if (host.threads[body.root]) host.threads = { ...host.threads, [body.root]: { ...host.threads[body.root], unread: 0 } };
      return { ok: true, json: async () => ({ ok: true, unread: 0 }) };
    }
    if (path.startsWith('/__dsh_bots/state') && host.state) return { ok: true, json: async () => ({ ...STATE, ...host.state }) };
    if (path.startsWith('/__dsh_bots/messages')) {
      gets.push(path);
      const topic = new URL(path, 'http://x').searchParams.get('topic');
      const list = topic ? [...host.items.filter((m) => m.id === topic), ...(host.replies[topic] ?? []).map(({ quote, ...m }) => m)] : host.items;
      const threads = topic ? (host.threads[topic] ? { [topic]: host.threads[topic] } : {}) : host.threads;
      return { ok: true, json: async () => ({ items: list, threads }) };
    }
    return base(url, init);
  };
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const rerender = async (k = 3) => {
    for (let i = 0; i < k; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    return tree;
  };
  await rerender();
  return { hooks, posts, gets, host, seen, get tree() { return tree; }, rerender };
}
const attrs = (tree, attr) => findAll(tree, (n) => n.props[attr] !== undefined).map((n) => n.props[attr]);
const pane = (tree) => findAll(tree, (n) => n.props['data-dsh-bots-thread-pane'] !== undefined)[0];
const mainOf = (tree) => findAll(tree, (n) => n.props['data-dsh-bots-thread'] === 'bot-a')[0];

test('threads: the chat lists a reply where it was said, quoting what it answers unless that is just above; a message with a thread gets a link', async () => {
  // Bob's answer later in the thread, after the chat moved on: it quotes again.
  const late = { id: 'r3', from: 'bot-b', to: 'user', chat: 'bot-a', text: 'Chaoyang is the same.', at: T0 + 9 * MIN, kind: 'reply', topic: 'pbeijing1', thread: 'panel:sess-a:pbeijing1', quote: { id: 'pq1haidia', from: 'user', text: 'Does Haidian differ?' } };
  const v = await threadsChat({ items: [...mainItems(), late] });
  const main = mainOf(v.tree);
  assert.deepEqual(attrs(main, 'data-dsh-bots-msg-id'), [...CHAT_IDS, 'r3']);
  // Your reply quotes the Beijing message; Bob's answer right under it goes without; his later one quotes you.
  assert.deepEqual(attrs(main, 'data-dsh-bots-quoted'), ['pbeijing1', 'pq1haidia']);
  const quoted = (id) => collect(findAll(main, (n) => n.props['data-dsh-bots-quoted'] === id)[0]).join('');
  assert.equal(quoted('pbeijing1'), 'You: Look up the Beijing work residence permit');
  assert.equal(quoted('pq1haidia'), 'You: Does Haidian differ?');
  const [mine] = findAll(main, (n) => n.props['data-dsh-bots-msg-id'] === 'pq1haidia');
  assert.match(collect(mine).join(' '), /Look up the Beijing work residence permit .*Does Haidian differ\?/);
  const [bob] = findAll(main, (n) => n.props['data-dsh-bots-msg-id'] === 'r3');
  assert.match(collect(bob).join(' '), /Bob .*Does Haidian differ\? .*Chaoyang is the same\./);
  // A link under a message with a thread: how many replies; one with no reply yet whose task works says it is replying.
  assert.deepEqual(attrs(main, 'data-dsh-bots-thread-bar'), ['pbeijing1', 'r1']);
  const bar = (id) => collect(findAll(main, (n) => n.props['data-dsh-bots-thread-bar'] === id)[0]).join(' ');
  assert.equal(bar('pbeijing1'), '3 replies');
  assert.equal(bar('r1'), 'Thread Replying…');
  assert.deepEqual(attrs(main, 'data-dsh-bots-thread-running'), ['r1']);
  // The sender's quoted message opens its thread too.
  click(v.tree, 'data-dsh-bots-quoted', 'pbeijing1');
  await v.rerender();
  assert.equal(pane(v.tree)?.props['data-dsh-bots-thread-pane'], 'pbeijing1');
  click(v.tree, 'data-dsh-bots-thread-close', 'pbeijing1');
  await v.rerender();
  // A bot's quoted message opens its thread.
  click(v.tree, 'data-dsh-bots-quoted', 'pq1haidia');
  await v.rerender();
  assert.equal(pane(v.tree)?.props['data-dsh-bots-thread-pane'], 'pbeijing1');
  v.hooks.runCleanups();
});

test('threads: Reply quotes the message above the composer; what is sent shows at the end of the chat quoting it, and the next message goes to the chat', async () => {
  const v = await threadsChat();
  // Every message offers Reply (yours, the bots', a thread's).
  assert.deepEqual(attrs(mainOf(v.tree), 'data-dsh-bots-reply-to'), CHAT_IDS);
  const composerBeforeReply = findAll(v.tree, (node) => node.props['data-dsh-bots-composer'])[0];
  composerBeforeReply.props.ref.current = { focus() { throw new Error('composer is not focusable'); } };
  assert.doesNotThrow(() => click(v.tree, 'data-dsh-bots-reply-to', 'general'));
  await v.rerender(1);
  assert.equal(pane(v.tree), undefined);
  const quoteBar = () => findAll(v.tree, (n) => n.props['data-dsh-bots-quote'] !== undefined);
  assert.match(collect(quoteBar()[0]).join(' '), /Replying to Ada .*Morning, all quiet otherwise\./);
  const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0];
  assert.equal(box().props.placeholder, 'Message @ada');
  box().props.onChange({ target: { value: 'Tell me tomorrow too' } });
  await v.rerender(1);
  box().props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
  await v.rerender();
  assert.deepEqual(v.posts.filter((x) => x.path.endsWith('/send')).at(-1).body, { to: 'bot-a', text: 'Tell me tomorrow too', replyTo: 'general' });
  assert.equal(quoteBar().length, 0);
  // At the end of the chat, queued, quoting Ada's message.
  assert.deepEqual(attrs(mainOf(v.tree), 'data-dsh-bots-msg-id'), [...CHAT_IDS, 'psent0001']);
  const [sent] = findAll(mainOf(v.tree), (n) => n.props['data-dsh-bots-msg-id'] === 'psent0001');
  assert.match(collect(sent).join(' '), /Ada: .*Morning, all quiet otherwise\. .*Tell me tomorrow too .*Queued/);
  // The next message goes to the chat itself.
  box().props.onChange({ target: { value: 'Something else' } });
  await v.rerender(1);
  box().props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
  await v.rerender();
  assert.deepEqual(v.posts.filter((x) => x.path.endsWith('/send')).at(-1).body, { to: 'bot-a', text: 'Something else' });
  assert.equal(findAll(findAll(mainOf(v.tree), (n) => n.props['data-dsh-bots-msg-id'] === 'psent0002')[0], (n) => n.props['data-dsh-bots-quoted'] !== undefined).length, 0);
  // Escape drops a quote.
  click(v.tree, 'data-dsh-bots-reply-to', 'r1');
  await v.rerender(1);
  assert.equal(quoteBar().length, 1);
  box().props.onKeyDown({ key: 'Escape', stopPropagation() {} });
  await v.rerender(1);
  assert.equal(quoteBar().length, 0);
  click(v.tree, 'data-dsh-bots-reply-to', 'r1');
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-quote-cancel', 'r1');
  await v.rerender(1);
  assert.equal(quoteBar().length, 0, 'the quote bar cancel action clears the reply target');
  v.hooks.runCleanups();
});

test('threads: a link opens the thread on its own; its composer answers the root or a message picked inside, and both show in the chat too', async () => {
  const v = await threadsChat();
  click(v.tree, 'data-dsh-bots-thread-bar', 'pbeijing1');
  await v.rerender();
  const p = pane(v.tree);
  assert.ok(p, 'the thread pane');
  assert.ok(v.gets.some((g) => /messages\?limit=500&bot=bot-a&topic=pbeijing1$/.test(g)), 'it polls its thread');
  // Root, a divider with the count, the replies in order; Bob's answer in full; the thread's task; no quote of the root.
  assert.deepEqual(attrs(p, 'data-dsh-bots-msg-id'), ['pbeijing1', 'pq1haidia', 'r2']);
  assert.deepEqual(attrs(p, 'data-dsh-bots-thread-count'), [2]);
  assert.match(collect(p).join(' '), /Thread .*Look up the Beijing work residence permit .*2 replies .*Does Haidian differ\? .*three conditions/);
  assert.deepEqual(attrs(p, 'data-dsh-bots-thread-tasks'), [1]);
  assert.deepEqual(attrs(p, 'data-dsh-bots-quoted'), []);
  const composer = () => findAll(v.tree, (n) => n.props['data-dsh-bots-thread-composer'] === 'pbeijing1')[0];
  assert.equal(composer().props.placeholder, 'Reply in this thread');
  composer().props.onChange({ target: { value: 'Thanks, and Chaoyang?' } });
  await v.rerender(1);
  composer().props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
  await v.rerender();
  assert.deepEqual(v.posts.filter((x) => x.path.endsWith('/send')).at(-1).body, { to: 'bot-a', text: 'Thanks, and Chaoyang?', replyTo: 'pbeijing1' });
  // Reply on Bob's answer quotes it; the message stays in this thread and answers it.
  click(pane(v.tree), 'data-dsh-bots-reply-to', 'r2');
  await v.rerender(1);
  assert.equal(pane(v.tree).props['data-dsh-bots-thread-pane'], 'pbeijing1');
  assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-thread-quote'] === 'r2')[0]).join(' '), /Replying to Bob .*Beijing permit: three conditions\./);
  click(v.tree, 'data-dsh-bots-thread-quote-cancel', 'r2');
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-thread-quote'] !== undefined).length, 0, 'the thread quote cancel action clears its target');
  click(pane(v.tree), 'data-dsh-bots-reply-to', 'r2');
  await v.rerender(1);
  composer().props.onChange({ target: { value: 'Which social insurance?' } });
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-thread-send', 'pbeijing1');
  await v.rerender();
  assert.deepEqual(v.posts.filter((x) => x.path.endsWith('/send')).at(-1).body, { to: 'bot-a', text: 'Which social insurance?', replyTo: 'r2' });
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-thread-quote'] !== undefined).length, 0);
  // In the thread, the one that answers Bob quotes him; in the chat, both quote what they answer.
  assert.deepEqual(attrs(pane(v.tree), 'data-dsh-bots-quoted'), ['r2']);
  assert.deepEqual(attrs(mainOf(v.tree), 'data-dsh-bots-msg-id'), [...CHAT_IDS, 'psent0001', 'psent0002']);
  assert.deepEqual(attrs(mainOf(v.tree), 'data-dsh-bots-quoted'), ['pbeijing1', 'pbeijing1', 'r2']);
  click(v.tree, 'data-dsh-bots-thread-close', 'pbeijing1');
  await v.rerender();
  assert.equal(pane(v.tree), undefined);
  click(v.tree, 'data-dsh-bots-thread-bar', 'pbeijing1');
  await v.rerender();
  click(pane(v.tree), 'data-dsh-bots-reply-to', 'r2');
  await v.rerender(1);
  pane(v.tree).props.onKeyDown({ key: 'Escape' });
  await v.rerender(1);
  assert.ok(pane(v.tree), 'Escape stays in the thread while a reply quote is being edited');
  composer().props.onKeyDown({ key: 'Escape', stopPropagation() {} });
  await v.rerender(1);
  pane(v.tree).props.onKeyDown({ key: 'Escape' });
  await v.rerender(1);
  assert.equal(pane(v.tree), undefined, 'Escape closes the thread once its quote is cleared');
  v.hooks.runCleanups();
});

test('threads: a message shows at once as queued, the Host copy replaces it; a failed one turns red and sends again', async () => {
  let fail = true;
  let release;
  const gate = new Promise((r) => (release = r));
  const v = await threadsChat({
    send: (body) => (fail ? { ok: false, reason: 'HTTP 500' } : { ok: true, sessionId: 'sess-a', message: { id: 'psent0009', from: 'user', to: 'bot-a', chat: 'bot-a', kind: 'user', text: body.text, at: Date.now(), pending: true } }),
  });
  // A Host copy of an earlier message that is still waiting for the bot reads as queued.
  v.host.items = [...mainItems(), { id: 'pqueued01', from: 'user', to: 'bot-a', chat: 'bot-a', kind: 'user', text: 'Still waiting', at: Date.now(), pending: true }];
  const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0];
  // The send is slow: the bubble is there before the Host answers.
  const slow = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'POST' && String(url).endsWith('/send')) await gate;
    return slow(url, init);
  };
  box().props.onChange({ target: { value: 'Shenzhen too' } });
  await v.rerender(1);
  box().props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
  let tree = await v.rerender(1);
  const local = findAll(tree, (n) => n.props['data-dsh-bots-msg'] === 'user' && n.props['data-local'] === 'true');
  assert.equal(local.length, 1, 'shown before the Host answers');
  assert.match(collect(local[0]).join(' '), /Shenzhen too .*Queued/);
  assert.equal(box().props.value, '', 'the composer is free for the next message');
  release();
  tree = await v.rerender();
  // It failed: red, with Send again.
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-send-failed'] !== undefined).length, 1);
  assert.match(collect(findAll(tree, (n) => n.props['data-dsh-bots-send-failed'] !== undefined)[0]).join(' '), /Not sent/);
  fail = false;
  click(tree, 'data-dsh-bots-resend');
  tree = await v.rerender();
  const sends = v.posts.filter((x) => x.path.endsWith('/send'));
  assert.deepEqual(sends.map((x) => x.body), [{ to: 'bot-a', text: 'Shenzhen too' }, { to: 'bot-a', text: 'Shenzhen too' }]);
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-send-failed'] !== undefined).length, 0);
  // The Host's copy took its place in the main chat: its id, still queued.
  assert.equal(findAll(mainOf(tree), (n) => n.props['data-dsh-bots-msg-id'] === 'psent0009').length, 1);
  assert.equal(findAll(tree, (n) => n.props['data-local'] === 'true' && n.props['data-dsh-bots-msg-id'] !== 'psent0009').length, 0);
  assert.deepEqual(attrs(tree, 'data-dsh-bots-pending').sort(), ['pqueued01', 'psent0009']);
  v.hooks.runCleanups();
});

test('threads: rows of 0.9 read as the chat they were, with no quotes and no link: the replies are right under their root', async () => {
  const items = [
    { id: 'pold00001', from: 'user', to: 'bot-a', chat: 'bot-a', text: 'Old topic root', at: T0, kind: 'user', topic: 'pold00001', thread: 'panel:sess-a:pold00001' },
    { id: 'rold1', from: 'bot-a', to: 'user', chat: 'bot-a', text: 'Old answer inside', at: T0 + 1000, kind: 'reply', topic: 'pold00001', thread: 'panel:sess-a:pold00001' },
    { id: 'pmoved001', from: 'user', to: 'bot-a', chat: 'bot-a', text: 'Moved in', at: T0 + 2000, kind: 'user', topic: 'pmoved001', movedTo: 'pold00001' },
    { id: 'after', from: 'bot-a', to: 'user', chat: 'bot-a', text: 'Later in the chat', at: T0 + 3000, kind: 'reply' },
  ];
  const v = await threadsChat({ items, replies: {}, threads: {} });
  assert.deepEqual(attrs(mainOf(v.tree), 'data-dsh-bots-msg-id'), ['pold00001', 'rold1', 'pmoved001', 'after']);
  assert.deepEqual(attrs(mainOf(v.tree), 'data-dsh-bots-quoted'), []);
  assert.deepEqual(attrs(mainOf(v.tree), 'data-dsh-bots-thread-bar'), []);
  v.hooks.runCleanups();
  // A later reply away from its root brings the link back, and the thread holds them all.
  const late = { id: 'plate0001', from: 'user', to: 'bot-a', chat: 'bot-a', text: 'One more thing', at: T0 + 4000, kind: 'user', topic: 'pold00001', thread: 'panel:sess-a:pold00001' };
  const w = await threadsChat({ items: [...items, late], replies: {}, threads: {} });
  assert.deepEqual(attrs(mainOf(w.tree), 'data-dsh-bots-thread-bar'), ['pold00001']);
  assert.equal(collect(findAll(w.tree, (n) => n.props['data-dsh-bots-thread-bar'] === 'pold00001')[0]).join(' '), '3 replies');
  click(w.tree, 'data-dsh-bots-thread-bar', 'pold00001');
  await w.rerender();
  assert.deepEqual(attrs(pane(w.tree), 'data-dsh-bots-msg-id'), ['pold00001', 'rold1', 'pmoved001', 'plate0001']);
  assert.deepEqual(attrs(pane(w.tree), 'data-dsh-bots-moved-in'), ['pmoved001']);
  w.hooks.runCleanups();
});

test('threads: a teammate answering in a thread shows its own face and its task; a finished answer is just the answer, no status', async () => {
  const v = await threadsChat();
  click(v.tree, 'data-dsh-bots-thread-bar', 'pbeijing1');
  await v.rerender();
  const p = pane(v.tree);
  const [answer] = findAll(p, (n) => n.props['data-dsh-bots-msg-id'] === 'r2');
  assert.equal(answer.props['data-dsh-bots-worker'], 'bot-b');
  assert.match(collect(answer).join(' '), /Bob .*@bob /);
  assert.equal(findAll(answer, (n) => n.props['data-dsh-bots-report'] === 'done').length, 0);
  assert.equal(findAll(answer, (n) => n.props['data-dsh-bots-worker-task'] === 'tdone0001').length, 1);
  assert.equal(findAll(answer, (n) => n.props['data-dsh-bots-task-card'] === 'tdone0001').length, 1);
  // Your own reply in the thread is no worker's.
  assert.equal(findAll(p, (n) => n.props['data-dsh-bots-msg-id'] === 'pq1haidia')[0].props['data-dsh-bots-worker'], undefined);
  v.hooks.runCleanups();
});

test('chat: work a bot hands itself is not shown as a message to itself; while it works the chat shows the bot at work, what it does now', async () => {
  const state = { bots: BOTS.map((b) => (b.id === 'bot-a' ? { ...b, status: 'idle' } : b)), taskActivity: { tself0001: { ...SEARCHING, botId: 'bot-a', title: 'Beijing weather' } } };
  const items = [
    { id: 'pweather1', from: 'user', to: 'bot-a', chat: 'bot-a', text: 'Study the Beijing weather', at: T0, kind: 'user', thread: 'panel:sess-a' },
    { id: 'dself1', from: 'bot-a', to: 'bot-a', text: 'Task: look up the weather in Beijing for the coming weeks…', at: T0 + 5000, kind: 'dm', ticket: 'tself0001' },
    { id: 'ack1', from: 'bot-a', to: 'user', chat: 'bot-a', text: 'Let me look into it, back in a few minutes.', at: T0 + 6000, kind: 'reply', thread: 'panel:sess-a' },
    { id: 'dbob1', from: 'bot-a', to: 'bot-b', text: 'Check the air quality too', at: T0 + 7000, kind: 'dm', ticket: 'tbob0001' },
  ];
  const v = await threadsChat({ items, replies: {}, threads: {}, state });
  const main = mainOf(v.tree);
  assert.deepEqual(attrs(main, 'data-dsh-bots-msg-id'), ['pweather1', 'ack1']);
  // Handing work to a teammate still shows, as a line between bots.
  assert.match(collect(main).join(' '), /Ada .*Bob/);
  assert.doesNotMatch(collect(main).join(' '), /look up the weather in Beijing/);
  const [working] = findAll(main, (n) => n.props['data-dsh-bots-working'] === 'bot-a');
  assert.ok(working, 'Ada at work');
  assert.match(collect(working).join(' '), /Shanghai hukou 2026/);
  v.hooks.runCleanups();
});

test('threads: a thread answering shows the bot at work at the end of the chat; opening one with new replies tells the Host they were read, once', async () => {
  // Ada herself is idle.
  const state = { bots: BOTS.map((b) => (b.id === 'bot-a' ? { ...b, status: 'idle' } : b)) };
  const threads = threadSummaries();
  threads.pbeijing1 = { ...threads.pbeijing1, answering: true };
  const busy = await threadsChat({ threads, state });
  assert.deepEqual(attrs(mainOf(busy.tree), 'data-dsh-bots-working'), ['bot-a']);
  busy.hooks.runCleanups();
  // A task working in a thread is no answer coming in the chat.
  const v = await threadsChat({ state });
  assert.deepEqual(attrs(mainOf(v.tree), 'data-dsh-bots-working'), []);
  click(v.tree, 'data-dsh-bots-thread-bar', 'pbeijing1');
  await v.rerender();
  await v.rerender();
  assert.deepEqual(v.posts.filter((x) => x.path.endsWith('/threads/seen')).map((x) => x.body), [{ bot: 'bot-a', root: 'pbeijing1' }]);
  click(v.tree, 'data-dsh-bots-thread-close', 'pbeijing1');
  await v.rerender();
  // A thread with nothing unread is not marked again.
  click(v.tree, 'data-dsh-bots-thread-bar', 'pbeijing1');
  await v.rerender();
  assert.equal(v.posts.filter((x) => x.path.endsWith('/threads/seen')).length, 1);
  v.hooks.runCleanups();
});

test('threads: an empty working thread stays readable and Enter does not send during IME composition', async () => {
  const v = await threadsChat();
  click(v.tree, 'data-dsh-bots-thread-bar', 'r1');
  await v.rerender();
  const thread = pane(v.tree);
  assert.ok(thread, 'the running thread opens from its chat link');
  assert.deepEqual(attrs(thread, 'data-dsh-bots-thread-count'), [0]);
  assert.deepEqual(attrs(thread, 'data-dsh-bots-thread-tasks'), [1]);
  assert.deepEqual(attrs(thread, 'data-dsh-bots-thread-working'), ['r1']);
  assert.match(collect(thread).join(' '), /No replies yet/);

  const composer = findAll(thread, (n) => n.props['data-dsh-bots-thread-composer'] === 'r1')[0];
  let prevented = false;
  composer.props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() { prevented = true; } });
  await v.rerender(1);
  assert.equal(prevented, true, 'plain Enter is handled even while the empty draft remains unsendable');
  assert.equal(v.posts.filter((p) => p.path.endsWith('/send')).length, 0);

  const nextComposer = findAll(pane(v.tree), (n) => n.props['data-dsh-bots-thread-composer'] === 'r1')[0];
  nextComposer.props.onChange({ target: { value: '正在输入' } });
  await v.rerender(1);
  findAll(pane(v.tree), (n) => n.props['data-dsh-bots-thread-composer'] === 'r1')[0].props.onKeyDown({
    key: 'Enter',
    shiftKey: false,
    nativeEvent: { isComposing: true },
    preventDefault() { throw new Error('IME Enter must not submit'); },
  });
  await v.rerender(1);
  assert.equal(findAll(pane(v.tree), (n) => n.props['data-dsh-bots-thread-composer'] === 'r1')[0].props.value, '正在输入');
  assert.equal(v.posts.filter((p) => p.path.endsWith('/send')).length, 0);
  v.hooks.runCleanups();
});

test('threads: a single reply gets the singular count label when the Host lists it separately', async () => {
  const root = mainItems().find((m) => m.id === 'pbeijing1');
  const reply = { id: 'psingle001', from: 'user', to: 'bot-a', chat: 'bot-a', text: 'One focused follow-up', at: T0 + MIN, kind: 'user', topic: root.id, thread: 'panel:sess-a:pbeijing1' };
  const threads = { pbeijing1: { count: 1, lastAt: reply.at, last: { from: 'user', text: reply.text }, unread: 0, running: false, tickets: [] } };
  const intervening = { id: 'chat-between', from: 'bot-a', to: 'user', chat: 'bot-a', text: 'A separate chat message', at: T0 + MIN / 2, kind: 'reply' };
  const v = await threadsChat({ items: [root, intervening, reply], replies: { pbeijing1: [reply] }, threads });
  click(v.tree, 'data-dsh-bots-thread-bar', root.id);
  await v.rerender();
  const thread = pane(v.tree);
  assert.deepEqual(attrs(thread, 'data-dsh-bots-thread-count'), [1]);
  assert.match(collect(thread).join(' '), /1 reply/);
  assert.deepEqual(attrs(thread, 'data-dsh-bots-msg-id'), [root.id, reply.id]);
  v.hooks.runCleanups();
});

test('threads: a Host that runs another Bots than this page says to restart Harness', async () => {
  const stale = await threadsChat({ state: { botsVersion: '0.9.0' } });
  const [banner] = findAll(stale.tree, (n) => n.props['data-dsh-bots-version-stale'] !== undefined);
  assert.equal(banner?.props['data-dsh-bots-version-stale'], '0.9.0');
  assert.match(collect(banner).join(' '), /Harness still runs Bots 0\.9\.0; this page is 0\.17\.4\. Quit and reopen Harness/);
  stale.hooks.runCleanups();
  for (const state of [{ botsVersion: '0.17.4' }, { version: 7 }, {}]) {
    const v = await threadsChat({ state });
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-version-stale'] !== undefined).length, 0, JSON.stringify(state));
    v.hooks.runCleanups();
  }
});

test('threads: Harness closing the panel over a new topic opens it again; closing it otherwise is left alone', async () => {
  /** A layout whose panelInfo is observable, like Harness's. */
  const layout = () => {
    const subs = new Set();
    const l = {
      info: { activePanelId: 'bots' },
      selected: [],
      selectPanel(id) {
        l.selected.push(id);
        l.info = { activePanelId: id };
      },
      panelInfo: {
        getSnapshot: () => l.info,
        subscribe(fn) {
          subs.add(fn);
          return () => subs.delete(fn);
        },
      },
      close() {
        l.info = { activePanelId: null };
        for (const fn of [...subs]) fn();
      },
    };
    return l;
  };
  // A new topic from here: Harness closes the panel; it comes back, on that bot's chat.
  const a = layout();
  const v = await threadsChat({ services: { layout: a } });
  click(v.tree, 'data-dsh-bots-new-topic', 'chat');
  a.close();
  await flush();
  assert.deepEqual(a.selected, ['bots']);
  v.hooks.runCleanups();
  // Closed by the person, with no topic starting: it stays closed.
  const b = layout();
  const w = await threadsChat({ services: { layout: b }, state: { rotatedAt: 0 } });
  b.close();
  for (let i = 0; i < 4; i += 1) await flush();
  assert.deepEqual(b.selected, []);
  w.hooks.runCleanups();
  // A topic the Host started (the state says when): the panel comes back too.
  const c = layout();
  const x = await threadsChat({ services: { layout: c }, state: { rotatedAt: Date.now() } });
  c.close();
  for (let i = 0; i < 4; i += 1) await flush();
  assert.deepEqual(c.selected, ['bots']);
  x.hooks.runCleanups();
});

test('threads: every new word has English and Chinese', async () => {
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const { en, zh } = seen.locale.dict;
  const keys = ['replyAction', 'replyingTo', 'cancelReply', 'quoteWho', 'threadWord', 'threadPaneTitle', 'threadReplyOne', 'threadReplies', 'threadEmpty', 'threadComposer', 'threadRunning', 'openThread', 'closeThread', 'movedIn', 'versionStale', 'msgPending', 'msgPendingHint', 'msgFailed', 'resend'];
  for (const k of keys) {
    assert.ok(en[k] && zh[k], k);
    assert.notEqual(en[k], zh[k], k);
  }
  assert.equal(zh.threadPaneTitle, '讨论串');
  assert.equal(zh.quoteWho, '{name}：');
  assert.equal(zh.threadEmpty, '还没有回复。在这里回复会引用这条消息');
  assert.equal(zh.msgPending, '排队中');
  // "New topic" keeps meaning a fresh conversation; nothing about threads says 话题 any more.
  assert.equal(zh.newTopic, '新话题');
  for (const k of keys) assert.doesNotMatch(zh[k], /话题/, k);
});

test('board: cards filter by project; a new card posts what the person filled in, now or for later; dragging starts one or marks it done', async () => {
  const v = await openView('data-dsh-bots-needs-entry');
  // Filters: every card, a project's, those under none.
  const filters = findAll(v.tree, (n) => n.props['data-dsh-bots-board-filter']).map((n) => [n.props['data-dsh-bots-board-filter'], collect(n).join(' ')]);
  assert.deepEqual(filters, [['all', 'All 5'], ['pjopc00001', 'OPC One-person company 2'], ['none', 'No project 3']]);
  click(v.tree, 'data-dsh-bots-board-filter', 'pjopc00001');
  await v.rerender(1);
  const shown = () => findAll(v.tree, (n) => n.props['data-dsh-bots-need']).map((n) => n.props['data-dsh-bots-need']);
  assert.deepEqual(shown(), ['ntodo0001', 'nworking1']);
  // A new card, filed under the project in view, to Bob directly.
  click(v.tree, 'data-dsh-bots-board-new');
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-card-title'])[0].props.onChange({ target: { value: 'Hero image for 2.4' } });
  findAll(v.tree, (n) => n.props['data-dsh-bots-card-description'])[0].props.onChange({ target: { value: 'Calm, blue.' } });
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-card-project'])[0].props.onChange({ target: { value: 'pjweb00001' } });
  await v.rerender(1);
  const assignee = findAll(v.tree, (n) => n.props['data-dsh-bots-card-assignee'])[0];
  assert.deepEqual(findAll(assignee, (n) => n.type === 'option').map((o) => collect(o).join('')), ['Ada (the dispatcher decides)', 'Bob (@bob)', '研究员 (@yj)']);
  assignee.props.onChange({ target: { value: 'bot-b' } });
  await v.rerender(1);
  assert.match(collect(v.tree).join(' '), /It goes straight to that bot as a task/);
  click(v.tree, 'data-dsh-bots-card-start');
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/needs/create')).body, { title: 'Hero image for 2.4', description: 'Calm, blue.', projectId: 'pjweb00001', assignee: 'bot-b', start: true });
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-card-title']).length, 0, 'the form closed');
  // For later: no one takes it yet.
  click(v.tree, 'data-dsh-bots-board-new');
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-card-title'])[0].props.onChange({ target: { value: 'FAQ page' } });
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-card-later');
  await v.rerender();
  assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/needs/create')).at(-1).body, { title: 'FAQ page', description: '', projectId: 'pjopc00001', assignee: '', start: false });
  click(v.tree, 'data-dsh-bots-board-new');
  await v.rerender(1);
  const title = findAll(v.tree, (n) => n.props['data-dsh-bots-card-title'])[0];
  title.props.onChange({ target: { value: 'Accessibility review' } });
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-card-title'])[0].props.onKeyDown({ key: 'Enter', isComposing: true });
  await v.rerender(1);
  assert.equal(v.posts.filter((p) => p.path.endsWith('/needs/create')).length, 2, 'Enter during IME composition does not submit');
  findAll(v.tree, (n) => n.props['data-dsh-bots-card-title'])[0].props.onKeyDown({ key: 'Enter', isComposing: false, preventDefault() {} });
  await v.rerender();
  assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/needs/create')).at(-1).body, { title: 'Accessibility review', description: '', projectId: 'pjopc00001', assignee: '', start: true });
  // Dragging a card in To do lights In progress (start) and Done, not Waiting for you.
  const card = findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === 'ntodo0001')[0];
  assert.doesNotThrow(() => card.props.onDragStart({ dataTransfer: { setData() { throw new Error('drag data unavailable'); } } }));
  card.props.onDragStart({ dataTransfer: { setData() {} } });
  await v.rerender(1);
  const drops = Object.fromEntries(findAll(v.tree, (n) => n.props['data-dsh-bots-need-group'] && n.props['data-dsh-bots-need-group'] !== 'stopped').map((n) => [n.props['data-dsh-bots-need-group'], n.props['data-drop'] ?? '']));
  assert.deepEqual(drops, { todo: '', working: 'start', needs: '', done: 'done' });
  findAll(v.tree, (n) => n.props['data-dsh-bots-need-group'] === 'working')[0].props.onDrop({ preventDefault() {} });
  await v.rerender();
  assert.ok(v.posts.some((p) => p.path.endsWith('/needs/ntodo0001/start')));
  // A card under way dropped on Done: asked first, since its tasks stop.
  findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === 'nworking1')[0].props.onDragStart({});
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-need-group'] === 'done')[0].props.onDrop({ preventDefault() {} });
  await v.rerender(1);
  assert.match(collect(v.tree).join(' '), /Mark “Q3 competitor pricing table” done\?/);
  confirmButton(v.tree).props.onClick();
  await v.rerender();
  assert.ok(v.posts.some((p) => p.path.endsWith('/needs/nworking1/done')));
  v.hooks.runCleanups();
});

test('the board sorts requests in the same column by most recently updated', async () => {
  const saved = NEEDS.slice();
  NEEDS.push({ id: 'ntodo-newer', title: 'Accessibility review', status: 'todo', createdAt: Date.now(), updatedAt: Date.now(), bots: [] });
  let hooks;
  try {
    const v = await openView('data-dsh-bots-needs-entry');
    hooks = v.hooks;
    const todo = findAll(v.tree, (n) => n.props['data-dsh-bots-need-group'] === 'todo')[0];
    assert.deepEqual(findAll(todo, (n) => n.props['data-dsh-bots-need']).map((n) => n.props['data-dsh-bots-need']), ['ntodo-newer', 'ntodo0001']);
  } finally {
    if (hooks) hooks.runCleanups();
    NEEDS.splice(0, NEEDS.length, ...saved);
  }
});

test('board cards open by keyboard, keep GitHub issue links separate, and clear drag targets when the pointer leaves', async () => {
  const row = NEEDS.find((item) => item.id === 'ntodo0001');
  const oldLinks = row.links;
  row.links = [
    { kind: 'github', ref: 'acme/site#12', url: 'https://github.com/acme/site/issues/12' },
    { kind: 'github', ref: 'corp/mono#4' },
  ];
  let hooks;
  try {
    const v = await openView('data-dsh-bots-needs-entry');
    hooks = v.hooks;
    const card = () => findAll(v.tree, (node) => node.props['data-dsh-bots-need'] === 'ntodo0001')[0];
    let todo = card();
    const links = findAll(todo, (node) => node.props['data-dsh-bots-need-issue']);
    assert.deepEqual(links.map((node) => [node.type, node.props.href, node.props['data-dsh-bots-need-issue']]), [
      ['a', 'https://github.com/acme/site/issues/12', 'acme/site#12'],
      ['span', undefined, 'corp/mono#4'],
    ]);
    let stopped = false;
    findAll(todo, (node) => node.props.style?.marginLeft === 'auto')[0].props.onClick({ stopPropagation: () => (stopped = true) });
    assert.equal(stopped, true, 'clicking an issue link does not open the card');

    todo.props.onDragStart({ dataTransfer: { setData() {}, effectAllowed: '' } });
    await v.rerender(1);
    const working = findAll(v.tree, (node) => node.props['data-dsh-bots-need-group'] === 'working')[0];
    let prevented = 0;
    working.props.onDragOver({ preventDefault: () => (prevented += 1) });
    await v.rerender(1);
    const litWorking = findAll(v.tree, (node) => node.props['data-dsh-bots-need-group'] === 'working')[0];
    litWorking.props.onDragOver({ preventDefault: () => (prevented += 1) });
    assert.equal(prevented, 2);
    litWorking.props.onDragLeave({ currentTarget: { contains: () => true }, relatedTarget: {} });
    litWorking.props.onDragLeave({ currentTarget: { contains: () => false }, relatedTarget: {} });
    await v.rerender(1);
    card().props.onDragEnd();

    let preventedKeys = 0;
    card().props.onKeyDown({ key: 'Tab' });
    card().props.onKeyDown({ key: 'Enter', preventDefault: () => (preventedKeys += 1) });
    card().props.onKeyDown({ key: ' ', preventDefault: () => (preventedKeys += 1) });
    assert.equal(preventedKeys, 2);
    await v.rerender(1);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-need-detail'] === 'ntodo0001').length, 1);
    hooks.runCleanups();
  } finally {
    if (hooks) hooks.runCleanups();
    if (oldLinks === undefined) delete row.links;
    else row.links = oldLinks;
  }
});

test('board: projects are added, changed and removed from the board', async () => {
  const v = await openView('data-dsh-bots-needs-entry');
  click(v.tree, 'data-dsh-bots-board-projects');
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-project'] === 'pjopc00001').length, 1);
  assert.match(collect(v.tree).join(' '), /One-person company \/Users\/me\/opc/);
  findAll(findAll(v.tree, (n) => n.props.role === 'dialog')[0], (n) => n.type === 'button' && n.props.title === 'Close')[0].props.onClick();
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props.role === 'dialog').length, 0);
  click(v.tree, 'data-dsh-bots-board-projects');
  await v.rerender(1);
  const field = (attr) => findAll(v.tree, (n) => n.props[attr])[0];
  click(v.tree, 'data-dsh-bots-project-new');
  await v.rerender(1);
  field('data-dsh-bots-project-name').props.onChange({ target: { value: 'Discarded project' } });
  await v.rerender(1);
  findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
  await v.rerender(1);
  assert.equal(field('data-dsh-bots-project-form'), undefined, 'cancel discards a new project draft');
  click(v.tree, 'data-dsh-bots-project-new');
  await v.rerender(1);
  // No folder dialog in this Host: the folder is typed.
  assert.equal(field('data-dsh-bots-project-pick'), undefined);
  field('data-dsh-bots-project-name').props.onChange({ target: { value: 'Website' } });
  await v.rerender(1);
  // With the desktop's folder dialog, the folder is picked; typing still works after.
  globalThis.__DSH_DIRECTORY_PICKER__ = { pick: async () => '/Users/me/code/site' };
  try {
    await v.rerender(1);
    field('data-dsh-bots-project-pick').props.onClick();
    await v.rerender(1);
    assert.equal(field('data-dsh-bots-project-dir').props.value, '/Users/me/code/site');
    assert.equal(field('data-dsh-bots-project-name').props.value, 'Website');
  } finally {
    delete globalThis.__DSH_DIRECTORY_PICKER__;
  }
  field('data-dsh-bots-project-dir').props.onChange({ target: { value: '~/code/site' } });
  await v.rerender(1);
  field('data-dsh-bots-project-brief').props.onChange({ target: { value: 'Astro, deployed on push.' } });
  await v.rerender(1);
  field('data-dsh-bots-project-repo').props.onChange({ target: { value: 'acme/site' } });
  await v.rerender(1);
  field('data-dsh-bots-project-language').props.onChange({ target: { value: 'en' } });
  await v.rerender(1);
  field('data-dsh-bots-project-output-format').props.onChange({ target: { value: 'csv' } });
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-project-save');
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/projects/save')).body, { project: { name: 'Website', key: '', dir: '~/code/site', repo: 'acme/site', brief: 'Astro, deployed on push.', language: 'en', defaultOutputFormat: 'csv' } });
  // Changed: the id goes along.
  click(v.tree, 'data-dsh-bots-project-edit', 'pjopc00001');
  await v.rerender(1);
  assert.equal(field('data-dsh-bots-project-key').props.value, 'OPC');
  click(v.tree, 'data-dsh-bots-project-save');
  await v.rerender();
  assert.equal(v.posts.filter((p) => p.path.endsWith('/projects/save')).at(-1).body.project.id, 'pjopc00001');
  // Removed, after asking.
  click(v.tree, 'data-dsh-bots-project-remove', 'pjopc00001');
  await v.rerender(1);
  assert.match(collect(v.tree).join(' '), /Remove “One-person company”\?/);
  confirmButton(v.tree).props.onClick();
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/projects/delete')).body, { id: 'pjopc00001' });
  v.hooks.runCleanups();
});

test('board: a card in To do shows its reference and description, starts with whoever is chosen, moves between projects and is marked done', async () => {
  const v = await openView('data-dsh-bots-needs-entry');
  click(v.tree, 'data-dsh-bots-need', 'ntodo0001');
  await v.rerender();
  const detail = () => findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'ntodo0001')[0];
  const text = collect(detail()).join(' ');
  assert.match(text, /OPC-2 Pricing page To do/);
  assert.match(text, /Description .*Three tiers, yearly toggle\./);
  assert.doesNotMatch(text, /What you said/, 'the card itself is not repeated as the person\'s words');
  assert.match(text, /Board/);
  findAll(v.tree, (n) => n.props['data-dsh-bots-need-assignee'] === 'ntodo0001')[0].props.onChange({ target: { value: 'bot-c' } });
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-need-start', 'ntodo0001');
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/needs/ntodo0001/start')).body, { assignee: 'bot-c' });
  findAll(v.tree, (n) => n.props['data-dsh-bots-need-project'] === 'ntodo0001')[0].props.onChange({ target: { value: '' } });
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/needs/ntodo0001/save')).body, { projectId: '' });
  click(v.tree, 'data-dsh-bots-need-describe', 'ntodo0001');
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-need-description-input'])[0].props.onChange({ target: { value: 'Two tiers.' } });
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-need-description-save');
  await v.rerender();
  assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/needs/ntodo0001/save')).at(-1).body, { description: 'Two tiers.' });
  // Nothing under way: marked done at once.
  click(v.tree, 'data-dsh-bots-need-done', 'ntodo0001');
  await v.rerender();
  assert.ok(v.posts.some((p) => p.path.endsWith('/needs/ntodo0001/done')));
  v.hooks.runCleanups();
});

test('board: a card started from the board shows in the chat with its reference, which opens the card', async () => {
  const card = { id: 'pcard0001', from: 'user', to: 'bot-b', chat: 'bot-a', kind: 'user', text: 'Pricing page\n\nThree tiers.', at: T0 + 10 * MIN, thread: 'panel:sess-a', ticket: 'tworking1', need: 'ntodo0001', card: { id: 'ntodo0001', title: 'Pricing page', ref: 'OPC-2' } };
  const v = await threadsChat({ items: [...mainItems(), card] });
  const [msg] = findAll(mainOf(v.tree), (n) => n.props['data-dsh-bots-msg-id'] === 'pcard0001');
  assert.match(collect(msg).join(' '), /^Card OPC-2 to Bob · .* Open task /);
  click(msg, 'data-dsh-bots-msg-card', 'ntodo0001');
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'ntodo0001').length, 1);
  v.hooks.runCleanups();
});

test('waiting cards: a card in To do says what it waits for; its page adds and removes cards and names who takes it; a new card can start after one', async () => {
  const v = await openView('data-dsh-bots-needs-entry');
  const todo = findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === 'ntodo0001')[0];
  assert.equal(findAll(todo, (n) => n.props['data-dsh-bots-need-after'] === 'OPC-1').length, 1);
  assert.match(collect(todo).join(' '), /After OPC-1/);
  // A new card that starts after another: one button, saying when.
  click(v.tree, 'data-dsh-bots-board-new');
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-card-title'])[0].props.onChange({ target: { value: 'Launch post' } });
  await v.rerender(1);
  const select = findAll(v.tree, (n) => n.props['data-dsh-bots-card-after'])[0];
  assert.deepEqual(findAll(select, (n) => n.type === 'option').map((o) => o.props.value), ['', 'nwaiting1', 'nworking1', 'ntodo0001'], 'done and dropped cards are not waited for');
  select.props.onChange({ target: { value: 'nworking1' } });
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-card-later']).length, 0);
  assert.equal(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-card-start'])[0]).join(''), 'Start after OPC-1');
  click(v.tree, 'data-dsh-bots-card-start');
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/needs/create')).body, { title: 'Launch post', description: '', projectId: '', assignee: '', start: true, after: ['nworking1'] });
  // Its page: remove what it waits for, add another, and say who takes it then.
  click(v.tree, 'data-dsh-bots-need', 'ntodo0001');
  await v.rerender();
  assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-need-after-edit'] === 'ntodo0001')[0]).join(' '), /OPC-1 Q3 competitor pricing table In progress/);
  click(v.tree, 'data-dsh-bots-need-after-remove', 'nworking1');
  await v.rerender();
  assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/needs/ntodo0001/save')).at(-1).body, { after: [] });
  findAll(v.tree, (n) => n.props['data-dsh-bots-need-after-add'] === 'ntodo0001')[0].props.onChange({ target: { value: 'nwaiting1' } });
  await v.rerender();
  assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/needs/ntodo0001/save')).at(-1).body, { after: ['nworking1', 'nwaiting1'] });
  findAll(v.tree, (n) => n.props['data-dsh-bots-need-after-who'] === 'ntodo0001')[0].props.onChange({ target: { value: 'bot-b' } });
  await v.rerender();
  assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/needs/ntodo0001/save')).at(-1).body, { after: ['nworking1'], startWith: 'bot-b' });
  v.hooks.runCleanups();
});

test('channels: GitHub Issues pairs nobody: it shows the repositories it watches, the label, and who may start work', async () => {
  const GH_ENTRY = { ...TG_ENTRY, id: 'github-issues', channel: 'github', name: { en: 'GitHub Issues', zh: 'GitHub Issues' }, fields: [] };
  await withFixtures(() => {
    CATALOG.templates.push(GH_ENTRY);
    BOTS[0].apps = [{ id: 'gh1', template: 'github-issues', name: 'GitHub Issues', serverName: 'github-issues', enabled: true, values: { token: '••••••••', repos: 'acme/site' }, config: {} }];
    BOTS[0].channels = { gh1: { kind: 'github', state: 'connected', account: { username: 'acme-bots', name: '' }, paired: [], code: null, link: null, invite: null, scheduleReplies: true, ignored: { count: 3, lastName: 'drive-by' }, vouched: true, watching: { repos: ['acme/site'], label: 'bots' } } };
  }, async () => {
    const v = await openTab('apps', 'bot-a');
    const [panel] = findAll(v.tree, (n) => n.props['data-dsh-bots-channel'] === 'gh1');
    const text = collect(panel).join(' ');
    assert.match(text, /Connected as @acme-bots/);
    assert.match(text, /Watching .*acme\/site/);
    assert.match(text, /gets the label bots becomes a card on the board/);
    assert.match(text, /Ignored 3 issues or comments from people who are not the repository's owner, members or collaborators \(last: drive-by\)/);
    assert.match(text, /Only the repository's owner, members and collaborators start work/);
    assert.doesNotMatch(text, /Paired people|Pair yourself|Nobody yet/);
    assert.equal(findAll(panel, (n) => n.props['data-dsh-bots-github-repo'] === 'acme/site')[0].props.href, 'https://github.com/acme/site/issues?q=is%3Aissue+is%3Aopen+label%3Abots');
    v.hooks.runCleanups();
  });
});

test('usage chart groups long bot lists and tolerates empty or sparse series', async () => {
  const saved = { totals: USAGE.totals, prev: USAGE.prev, range: USAGE.range, bots: USAGE.bots, series: USAGE.series };
  let view;
  try {
    const ids = Array.from({ length: 8 }, (_, index) => `chart-bot-${index}`);
    USAGE.totals = { ...USAGE.totals, calls: 1 };
    USAGE.bots = ids.map((bot, index) => ({ bot, tokens: 90 - index, calls: 1, tasks: 1, cost: {} }));
    delete USAGE.range;
    USAGE.series = Array.from({ length: 10 }, (_, index) => ({
      t: Date.now() - (8 - index) * DAY,
      tokens: index * 10,
      ...(index === 0 ? {} : { byBot: { [ids[0]]: index * 6, [ids[7]]: index * 4 } }),
      cost: index === 9 ? {} : { USD: 0.1 },
    }));

    view = await openView('data-dsh-bots-usage-entry');
    const chart = () => findAll(view.tree, (node) => node.props['data-dsh-bots-usage-chart'])[0];
    assert.equal(findAll(chart(), (node) => node.props['data-dsh-bots-usage-col'] !== undefined).length, 10);
    assert.ok(collect(chart()).join(' ').includes('Other'), 'the eighth bot is grouped into the legend’s Other series');
    findAll(chart(), (node) => node.props['data-dsh-bots-usage-col'] === 9)[0].props.onMouseEnter();
    await view.rerender(1);
    const tooltip = findAll(chart(), (node) => node.props['data-dsh-bots-usage-tip'])[0];
    assert.ok(tooltip);
    assert.ok(collect(tooltip).join(' ').includes('36'), 'the grouped series includes the eighth bot’s token total');

    USAGE.totals = { tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: {}, unpriced: 0 };
    USAGE.prev = undefined;
    USAGE.series = { malformed: true };
    USAGE.bots = [];
    await view.rerender(1);
    assert.ok(chart());
    assert.equal(findAll(chart(), (node) => node.props['data-dsh-bots-usage-col'] !== undefined).length, 0);
  } finally {
    view?.hooks.runCleanups();
    USAGE.totals = saved.totals;
    USAGE.prev = saved.prev;
    if (saved.range === undefined) delete USAGE.range;
    else USAGE.range = saved.range;
    USAGE.bots = saved.bots;
    USAGE.series = saved.series;
  }
});

test('team hire supports a template with no member roster', async () => {
  const savedBots = TEAMS[1].bots;
  TEAMS[1].bots = undefined;
  const v = await mountPanel();
  const baseFetch = globalThis.fetch;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/teams/hire')) {
      v.posts.push({ path: String(url), body: JSON.parse(init.body) });
      await pending;
      return { ok: true, json: async () => ({ ok: true, bots: null, dispatcherId: 'missing-dispatcher', kickoff: '', skipped: null }) };
    }
    return baseFetch(url, init);
  };
  try {
    click(v.tree, 'data-dsh-bots-teams-entry');
    await v.rerender(1);
    click(v.tree, 'data-dsh-bots-hire', 'dev');
    await v.rerender(1);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-hire-go']).length, 1);
    click(v.tree, 'data-dsh-bots-hire-go');
    await v.rerender(1);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-hiring']).length, 1);
    release();
    await v.rerender(3);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-hired'] === true).length, 1);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-kickoff']).length, 0);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-need-keys']).length, 0);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-skipped']).length, 0);
  } finally {
    v.hooks.runCleanups();
    globalThis.fetch = baseFetch;
    TEAMS[1].bots = savedBots;
  }
});

test('team hire keeps a returned lead and skip reason when the app catalog is empty', async () => {
  const savedTemplates = CATALOG.templates;
  CATALOG.templates = null;
  const v = await mountPanel();
  const baseFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/teams/hire')) {
      v.posts.push({ path: String(url), body: JSON.parse(init.body) });
      return {
        ok: true,
        json: async () => ({
          ok: true,
          bots: [{ id: 'hire-created', name: 'New lead', handle: 'new-lead', apps: null }],
          dispatcherId: 'hire-created',
          kickoff: '',
          skipped: [{ kind: 'app', bot: 'legacy', name: 'Old app', reason: 'App is no longer in the catalog' }, { kind: 'app', bot: 'legacy', name: 'Unknown app', reason: '' }],
        }),
      };
    }
    return baseFetch(url, init);
  };
  try {
    click(v.tree, 'data-dsh-bots-teams-entry');
    await v.rerender(1);
    click(v.tree, 'data-dsh-bots-hire', 'opc');
    await v.rerender(1);
    click(v.tree, 'data-dsh-bots-hire-go');
    await v.rerender(3);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-kickoff'] === 'hire-created').length, 1);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-need-keys']).length, 0);
    const skipped = collect(findAll(v.tree, (node) => node.props['data-dsh-bots-skipped'])[0]).join(' ');
    assert.match(skipped, /App is no longer in the catalog/);
    assert.match(skipped, /not in the app catalog/);
  } finally {
    v.hooks.runCleanups();
    globalThis.fetch = baseFetch;
    CATALOG.templates = savedTemplates;
  }
});

test('team hire keeps the result when sending its kickoff fails', async () => {
  const v = await mountPanel();
  const baseFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (path.endsWith('/teams/hire')) {
      v.posts.push({ path, body: JSON.parse(init.body) });
      return {
        ok: true,
        json: async () => ({
          ok: true,
          bots: [{
            id: 'hire-created',
            name: 'New lead',
            handle: 'new-lead',
            appIssues: {},
            apps: [
              { template: 'mcp-stdio', name: 'Local files', config: { command: 'npx', args: [], env: {} }, values: {} },
              { template: 'tavily', name: 'Tavily Search', serverName: 'tavily', config: {}, values: {} },
            ],
          }],
          dispatcherId: 'hire-created',
          kickoff: 'Welcome the new team.',
          skipped: [],
        }),
      };
    }
    if (path.endsWith('/send')) {
      v.posts.push({ path, body: JSON.parse(init.body) });
      return { ok: true, json: async () => ({ ok: false }) };
    }
    return baseFetch(url, init);
  };
  try {
    click(v.tree, 'data-dsh-bots-teams-entry');
    await v.rerender(1);
    click(v.tree, 'data-dsh-bots-hire', 'opc');
    await v.rerender(1);
    click(v.tree, 'data-dsh-bots-hire-go');
    await v.rerender(3);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-kickoff'] === 'hire-created').length, 1);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-need-keys']).length, 1);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-fill-key'] === 'hire-created').length, 1);
    click(v.tree, 'data-dsh-bots-kickoff', 'hire-created');
    await v.rerender(2);
    assert.match(collect(v.tree).join(' '), /Could not send the message\./);
    assert.equal(findAll(v.tree, (node) => node.props['data-dsh-bots-hired']).length, 1, 'the result stays open so the user can retry or continue later');
    assert.deepEqual(v.posts.find((post) => post.path.endsWith('/send')).body, { to: 'hire-created', text: 'Welcome the new team.' });
  } finally {
    v.hooks.runCleanups();
    globalThis.fetch = baseFetch;
  }
});
