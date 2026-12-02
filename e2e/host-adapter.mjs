import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createArtifactIndex } from '../lib/qa-artifacts.mjs';
import { cleanKey, createProjects, projectDefaultDir, suggestKey } from '../lib/projects.mjs';
import { createQALibrary, QA_ROLE_PRESETS } from '../lib/qa-library.mjs';
import { checkWorkflowReadiness } from '../lib/qa-readiness.mjs';
import { readProjectText, scanProjectFiles } from '../lib/qa-project-files.mjs';
import { QA_WORKFLOW_PRESETS } from '../lib/qa-workflow-presets.mjs';
import { createWorkflowRuntime } from '../lib/qa-workflow-runtime.mjs';
import { createWorkflowRuns } from '../lib/qa-workflow-runs.mjs';
import { QA_SKILLS_SOURCE } from '../lib/qa-catalog.mjs';

const clone = (value) => JSON.parse(JSON.stringify(value));

/** Replace only the Harness HTTP boundary; library writes still use the production file store. */
export async function installQAHostAdapter(page) {
  const cacheDir = await mkdtemp(join(tmpdir(), 'dsh-qa-e2e-'));
  const projectDir = join(cacheDir, 'fixture-project');
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(projectDir, 'requirements.md'), '# Search\nUsers can search by project name.\n', 'utf8');
  await writeFile(join(projectDir, '.env'), 'SECRET=e2e-fixture-only\n', 'utf8');
  await writeFile(join(projectDir, '.private.md'), 'Hidden fixture data.\n', 'utf8');
  await writeFile(join(cacheDir, 'outside.md'), 'Outside the project boundary.\n', 'utf8');
  await symlink(join(cacheDir, 'outside.md'), join(projectDir, 'linked-requirements.md'));
  let synced = false;
  let bots = [];
  let hostCapabilities = {};
  let failNextHire = false;
  let ticketSequence = 0;
  const tickets = new Map();
  const runtimes = new Map();
  const skills = [
    { skillId: 'testing-types/test-case-writing', language: 'zh', name: '测试用例编写', description: '根据需求编写测试用例。', path: 'skills/zh/testing-types/test-case-writing', availableLanguages: ['zh', 'en'], missingLanguages: [], version: '1.0.0' },
    { skillId: 'testing-types/test-case-writing', language: 'en', name: 'Test Case Writing', description: 'Write test cases from requirements.', path: 'skills/en/testing-types/test-case-writing', availableLanguages: ['zh', 'en'], missingLanguages: [], version: '1.0.0' },
  ];
  const library = createQALibrary(cacheDir, { skillExists: (id) => skills.some((skill) => skill.skillId === id) });
  const projects = createProjects(cacheDir, { home: cacheDir });
  const projectView = (project) => ({ id: project.id, key: project.key, name: project.name, brief: project.brief, dir: project.dir, language: project.language ?? 'zh', defaultOutputFormat: project.defaultOutputFormat ?? 'markdown', ...(project.repo ? { repo: project.repo } : {}), next: project.last + 1 });
  const catalog = () => ({
    items: synced ? clone(skills) : [],
    total: synced ? skills.length : 0,
    nextCursor: null,
    source: { owner: 'naodeng', repo: 'awesome-qa-skills', ref: 'fixture', license: 'PolyForm Noncommercial 1.0.0' },
    status: synced ? 'synced' : 'not-synced',
    lastSyncedAt: synced ? '2026-12-01T00:00:00.000Z' : null,
  });
  const libraryView = () => ({
    roles: library.listRoles(),
    rolePresets: QA_ROLE_PRESETS,
    workflows: library.listWorkflows(),
    teams: library.listTeams(),
    workflowPresets: clone(QA_WORKFLOW_PRESETS),
  });
  const savedView = () => {
    const reloaded = createQALibrary(cacheDir, { skillExists: (id) => skills.some((skill) => skill.skillId === id) });
    const reloadedProjects = createProjects(cacheDir, { home: cacheDir });
    const savedProjects = reloadedProjects.list();
    const qaRuns = savedProjects.flatMap((project) => project.dir ? createWorkflowRuns(project.dir).list().map((run) => ({
      ...run,
      artifacts: createArtifactIndex(project.dir, { hostCapabilities }).list(run.runId),
    })) : []);
    return { ...libraryView(), persistedTeamCount: reloaded.listTeams().length, persistedRoleCount: reloaded.listRoles().length, botCount: bots.length, ticketCount: tickets.size, projects: savedProjects, persistedProjectCount: savedProjects.length, qaRuns, persistedRunCount: qaRuns.length };
  };
  const workflowFor = (id) => library.getWorkflow(id) ?? QA_WORKFLOW_PRESETS.find((workflow) => workflow.id === id) ?? null;
  const readinessFor = (workflow, project, lang = 'zh', outputFormat = 'markdown') => checkWorkflowReadiness({
    workflow,
    userRoles: library.listRoles(),
    projectRoleOverrides: project?.roleOverrides ?? {},
    bots,
    catalog: catalog().items,
    hostCapabilities,
    lang,
    outputFormat,
  });
  const runtimeFor = (project) => {
    if (runtimes.has(project.id)) return runtimes.get(project.id);
    const runtime = createWorkflowRuntime({
      runs: createWorkflowRuns(project.dir),
      tickets: {
        get: (id) => tickets.get(id),
        patch: (id, patch) => {
          const ticket = tickets.get(id);
          if (ticket) tickets.set(id, { ...ticket, ...patch });
          return tickets.get(id);
        },
      },
      openTicket: async (task) => {
        const ticket = { id: `e2e-ticket-${++ticketSequence}`, stage: 'todo', reports: [], ...task };
        tickets.set(ticket.id, ticket);
        return ticket;
      },
      ticketStatus: (ticket) => ticket?.stage ?? '',
      artifactsFor: (dir) => createArtifactIndex(dir, { hostCapabilities }),
    });
    runtimes.set(project.id, runtime);
    return runtime;
  };
  async function prepareRunReady() {
    synced = true;
    const role = library.saveRole({
      id: 'e2e-qa-role',
      name: { zh: '需求分析师', en: 'Requirements Analyst' },
      description: { zh: '分析测试需求', en: 'Analyze test requirements' },
      skillIds: ['testing-types/test-case-writing'],
      version: '1.0.0',
    });
    const workflow = library.saveWorkflow({
      id: 'e2e-review-flow',
      name: { zh: 'E2E Review 流程', en: 'E2E Review Workflow' },
      description: { zh: '单阶段 Review 测试流程', en: 'Single stage review workflow' },
      stages: [{ id: 'analysis', order: 1, dependsOn: [], roleIds: [role.id], required: true, manualReviewRequired: true, inputs: ['requirements'], outputs: ['analysis'], evidenceKinds: ['finding'], failurePolicy: 'block' }],
    });
    library.saveTeam({ id: 'e2e-qa-team', name: { zh: 'E2E QA 团队', en: 'E2E QA Team' }, description: { zh: '用于浏览器验收', en: 'For browser acceptance' }, roleIds: [role.id], workflowId: workflow.id, hostTeamId: 'e2e-host-team' });
    bots = [{ id: 'e2e-ready-bot', handle: role.id, name: role.name.zh, role: 'worker', roleId: role.id, team: 'e2e-host-team', skills: [{ origin: `file:/e2e/${skills[0].path}` }] }];
    return { workflowId: workflow.id, projectDir };
  }

  async function prepareFullRunReady() {
    synced = true;
    const roleSpecs = [
      ['e2e-requirement', '需求分析师', 'Requirements Analyst'],
      ['e2e-strategy', '测试策略师', 'Test Strategist'],
      ['e2e-case-writer', '测试用例设计师', 'Test Case Designer'],
      ['e2e-independent-reviewer', '独立评审员', 'Independent Reviewer'],
      ['e2e-deliverer', '交付负责人', 'Delivery Lead'],
    ];
    const roles = roleSpecs.map(([id, zh, en]) => library.saveRole({
      id,
      name: { zh, en },
      description: { zh: '负责测试设计流程中的独立岗位', en: 'Owns an independent QA workflow stage' },
      skillIds: ['testing-types/test-case-writing'],
      version: '1.0.0',
    }));
    const ids = roles.map((role) => role.id);
    const names = ['requirement-analysis', 'test-strategy', 'test-cases', 'ai-case-review', 'final-delivery'];
    const workflow = library.saveWorkflow({
      id: 'e2e-full-flow',
      name: { zh: '完整测试设计流程', en: 'Full Test Design Workflow' },
      description: { zh: '需求分析到最终测试用例交付', en: 'Requirements analysis through final test case delivery' },
      stages: names.map((id, index) => ({
        id,
        order: index + 1,
        dependsOn: index ? [names[index - 1]] : [],
        roleIds: [ids[index]],
        required: true,
        manualReviewRequired: false,
        inputs: index ? [names[index - 1]] : ['requirements'],
        outputs: [id],
        evidenceKinds: ['finding', 'traceability'],
        failurePolicy: 'block',
        name: { zh: id, en: id },
      })),
    });
    library.saveTeam({ id: 'e2e-qa-team', name: { zh: 'E2E QA 团队', en: 'E2E QA Team' }, description: { zh: '用于浏览器验收', en: 'For browser acceptance' }, roleIds: ids, workflowId: workflow.id, hostTeamId: 'e2e-host-team' });
    bots = roles.map((role, index) => ({
      id: 'e2e-ready-bot-' + index,
      handle: role.id,
      name: role.name.zh,
      role: 'worker',
      roleId: role.id,
      team: 'e2e-host-team',
      skills: skills.map((skill) => ({ origin: 'file:/e2e/' + skill.path })),
    }));
    return { workflowId: workflow.id, projectDir };
  }

  async function prepareReviewTargetRunReady() {
    await prepareRunReady();
    const role = library.saveRole({
      id: 'e2e-qa-role-2',
      name: { zh: '测试策略师', en: 'Test Strategist' },
      description: { zh: '补充分析测试策略', en: 'Review and refine the test strategy' },
      skillIds: ['testing-types/test-case-writing'],
      version: '1.0.0',
    });
    const workflow = library.saveWorkflow({
      id: 'e2e-rework-flow',
      name: { zh: '可返工流程', en: 'Rework Workflow' },
      description: { zh: '支持按岗位选择返工', en: 'Supports role-targeted rework' },
      stages: [{ id: 'analysis', order: 1, dependsOn: [], roleIds: ['e2e-qa-role', role.id], required: true, manualReviewRequired: false, inputs: ['requirements'], outputs: ['analysis'], evidenceKinds: ['finding'], failurePolicy: 'block', name: { zh: '需求分析', en: 'Requirements analysis' } }],
    });
    const team = library.getTeam('e2e-qa-team');
    library.saveTeam({ ...team, roleIds: ['e2e-qa-role', role.id], workflowId: workflow.id });
    bots.push({ id: 'e2e-ready-bot-2', handle: role.id, name: role.name.zh, role: 'worker', roleId: role.id, team: 'e2e-host-team', skills: skills.map((skill) => ({ origin: 'file:/e2e/' + skill.path })) });
    return { workflowId: workflow.id, projectDir };
  }

  function enableXlsxCapabilities() {
    hostCapabilities = { nativeXlsx: { create: true, validate: true } };
  }
  function removeEnglishSkillVariant() {
    const index = skills.findIndex((skill) => skill.language === 'en');
    if (index >= 0) skills.splice(index, 1);
    bots = bots.map((bot) => ({ ...bot, skills: (bot.skills ?? []).filter((skill) => !String(skill.origin ?? '').includes('/skills/en/')) }));
  }
  async function completeRunTickets(projectId, runId) {
    const project = projects.get(projectId);
    if (!project) throw new Error('no such fixture project');
    const runtime = runtimeFor(project);
    let run = runtime.get(runId);
    const active = run?.stageRuns.find((stage) => stage.status === 'RUNNING');
    const attempt = active?.attempts.at(-1);
    if (!attempt) throw new Error('run has no active Ticket attempt');
    for (const attached of attempt.tickets) {
      const ticket = tickets.get(attached.ticketId);
      const role = run.roles.find((item) => item.id === attached.roleId);
      const skill = run.skills.find((item) => item.skillId === role?.skillIds?.[0]);
      const report = {
        id: `${runId}-${active.id}-${attached.roleId}-${active.attempt}`,
        runId,
        sourceId: projectId,
        stageId: active.id,
        roleId: attached.roleId,
        attempt: active.attempt,
        facts: ['The fixture requirement file was read.'],
        evidence: [{ path: 'requirements.md', sha256: run.inputFiles.find((file) => file.path === 'requirements.md')?.sha256 }],
        findings: [], risks: [], gaps: [], questions: [], actions: ['Review search requirements.'], confidence: 0.9,
        skillSnapshot: { skillId: skill.skillId, version: skill.version },
        artifacts: [],
      };
      if (active.id === 'final-delivery') {
        const requestedFormat = run.outputFormat ?? 'markdown';
        const extension = requestedFormat === 'markdown' ? 'md' : requestedFormat;
        const fileName = 'final-test-cases.' + extension;
        const runFolder = join(project.dir, '.ai-qa', 'runs', runId);
        const sourceHash = run.inputFiles.find((file) => file.path === 'requirements.md')?.sha256;
        const content = requestedFormat === 'xlsx'
          ? Buffer.from('PK E2E native workbook fixture')
          : Buffer.from(requestedFormat === 'csv' ? 'case_id,title\nTC-001,Search returns matching project\n' : '# Final test cases\n\n- TC-001: Search returns matching project\n', 'utf8');
        await mkdir(runFolder, { recursive: true });
        await writeFile(join(runFolder, fileName), content);
        report.artifacts = [{
          path: fileName,
          requestedFormat,
          sourcePaths: [{ path: 'requirements.md', sha256: sourceHash }],
          qualityStatus: 'UNKNOWN',
          formatValidation: {
            status: 'PASS',
            validator: 'e2e-simulated-worker-format-check',
            checkedAt: new Date().toISOString(),
            ...(requestedFormat === 'xlsx' ? { nativeWorkbook: true } : {}),
          },
          skillSnapshot: report.skillSnapshot,
        }];
      }
      const completed = { ...ticket, stage: 'done', reports: [{ status: 'done', text: JSON.stringify(report) }] };
      tickets.set(ticket.id, completed);
      await runtime.onTicketChanged(completed);
      run = runtime.get(runId);
    }
    return run;
  }
  await page.route('**/__dsh_bots/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/__dsh_bots\//, '');
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (request.method() === 'GET') {
      if (path === 'state') return json({ bots: clone(bots), primaryId: bots.find((bot) => bot.role === 'primary')?.id ?? null, at: Date.now() });
      if (path === 'teams') return json([]);
      if (path === 'needs') return json({ items: [] });
      if (path === 'catalog') return json({ templates: [], abilities: [], tools: [], models: [], teamDeny: [], routerDeny: [] });
      if (path === 'qa/library') return json(libraryView());
      if (path === 'projects') return json({ items: projects.list().map(projectView) });
      if (path === 'qa/catalog') return json(catalog());
      if (path === 'qa/runs') {
        const project = projects.get(url.searchParams.get('project') ?? '');
        return project ? json({
          ok: true,
          project: { id: project.id, key: project.key },
          runs: runtimeFor(project).list().map((run) => ({ ...run, artifacts: createArtifactIndex(project.dir, { hostCapabilities }).list(run.runId) })),
        }) : json({ ok: false, reason: 'choose a project' });
      }
      if (path === 'qa/project-files') {
        const project = projects.get(url.searchParams.get('project') ?? '');
        if (!project) return json({ ok: false, reason: 'no such project' });
        return project.dir ? json({ ok: true, project: { id: project.id, key: project.key }, ...(await scanProjectFiles(project.dir)) }) : json({ ok: false, reason: 'project has no folder' });
      }
      return json({ ok: false, reason: `Unsupported E2E GET: ${path}` }, 404);
    }
    if (request.method() !== 'POST') return json({ ok: false, reason: 'Unsupported method' }, 405);
    let body;
    try { body = request.postDataJSON() ?? {}; } catch { return json({ ok: false, reason: 'Invalid JSON' }, 400); }
    try {
      if (path === 'projects/save') {
        const input = body.project && typeof body.project === 'object' ? body.project : {};
        const fields = Object.fromEntries(['name', 'key', 'brief', 'dir', 'repo', 'language', 'defaultOutputFormat'].filter((key) => input[key] !== undefined).map((key) => [key, input[key]]));
        const project = input.id ? projects.update(input.id, fields) : projects.create(fields);
        return json({ ok: true, project: projectView(project) });
      }
      if (path === 'projects/default-dir') {
        const name = String(body.name ?? '').trim();
        if (!name) return json({ ok: true, key: '', dir: '' });
        const key = cleanKey(body.key) || suggestKey(name, projects.list().map((project) => project.key));
        return json({ ok: true, key, dir: projectDefaultDir(cacheDir, key) });
      }
      if (path === 'qa/readiness') {
        const workflow = workflowFor(String(body.workflowId ?? ''));
        return json(readinessFor(workflow, null, body.lang === 'en' ? 'en' : 'zh', body.outputFormat ?? 'markdown'));
      }
      if (path === 'qa/runs') {
        if (body.action === 'start') {
          const project = projects.get(String(body.projectId ?? ''));
          if (!project) return json({ ok: false, reason: 'no such project' });
          if (!project.dir) return json({ ok: false, ready: false, missing: [{ kind: 'project-folder' }], warnings: [] });
          const workflow = workflowFor(String(body.workflowId ?? ''));
          const format = project.defaultOutputFormat ?? 'markdown';
          const readiness = readinessFor(workflow, project, project.language ?? 'zh', format);
          if (!readiness.ready) return json({ ok: false, ...readiness });
          const scan = await scanProjectFiles(project.dir);
          const read = await readProjectText(project.dir, scan.readable.map((file) => file.path));
          const inputFiles = [
            ...read.files.map(({ text: _text, ...file }) => ({ ...file, readable: true })),
            ...scan.delegated.map((file) => ({ ...file, readable: false })),
          ];
          const roleIds = [...new Set(workflow.stages.flatMap((stage) => stage.roleIds ?? []))];
          const roles = roleIds.map((roleId) => {
            const role = library.getRole(roleId) ?? QA_ROLE_PRESETS.find((item) => item.id === roleId);
            return { ...role, botId: readiness.resolvedRoles[roleId]?.bot?.id ?? null };
          });
          const skillsToPin = [...new Map(roles.flatMap((role) => (readiness.resolvedRoles[role.id]?.skills ?? [])
            .filter((skill) => skill.installed)
            .map((skill) => [skill.skillId, { ...skill, repo: `${QA_SKILLS_SOURCE.owner}/${QA_SKILLS_SOURCE.repo}`, sourceRef: QA_SKILLS_SOURCE.ref }]))).values()];
          const run = await runtimeFor(project).start({
            runId: `e2e-run-${Date.now()}-${++ticketSequence}`,
            project: { id: project.id, key: project.key, name: project.name, brief: project.brief, dir: project.dir },
            workflow,
            roles,
            skills: skillsToPin,
            inputFiles,
            inputScan: { skipped: [...scan.skipped, ...read.skipped], fileCount: inputFiles.length },
            language: project.language ?? 'zh',
            outputFormat: format,
            autoFlow: body.autoFlow !== false,
            hostCapabilities,
          });
          return json({ ok: true, ready: true, warnings: readiness.warnings, run });
        }
        if (body.action === 'review') {
          const project = projects.get(String(body.projectId ?? ''));
          if (!project) return json({ ok: false, reason: 'no such project' });
          const run = await runtimeFor(project).decideReview({ runId: body.runId, stageId: body.stageId, decision: body.decision, actor: 'user', comment: body.comment ?? '', targets: body.targets });
          return json({ ok: true, run });
        }
        return json({ ok: false, reason: 'choose start or review' });
      }
      if (path === 'qa/catalog') {
        synced = true;
        return json({ status: 'synced', count: skills.length, source: catalog().source });
      }
      if (path === 'qa/library') {
        if (body.action === 'save-role') return json({ ok: true, role: library.saveRole(body.role ?? {}) });
        if (body.action === 'save-workflow') return json({ ok: true, workflow: library.saveWorkflow(body.workflow ?? {}) });
        if (body.action === 'save-team') return json({ ok: true, team: library.saveTeam(body.team ?? {}) });
        return json({ ok: false, reason: 'Unsupported QA library action' });
      }
      if (path === 'qa/teams/hire') {
        if (failNextHire) {
          failNextHire = false;
          return json({ ok: false, reason: 'Fixture hire failure' });
        }
        const team = library.getTeam(String(body.id ?? ''));
        if (!team) return json({ ok: false, reason: 'no saved QA team' });
        const hostTeamId = 'e2e-qa-team';
        library.saveTeam({ ...team, hostTeamId });
        bots = team.roleIds.map((roleId, index) => {
          const role = library.getRole(roleId);
          const name = body.lang === 'zh' ? role.name.zh : role.name.en;
          return { id: `e2e-bot-${index + 1}`, handle: roleId, name, role: roleId === 'qa-lead' ? 'lead' : 'worker', roleId, team: hostTeamId, skills: [] };
        });
        return json({ ok: true, team: hostTeamId, bots: clone(bots) });
      }
      return json({ ok: false, reason: `Unsupported E2E POST: ${path}` }, 404);
    } catch (error) {
      return json({ ok: false, reason: error?.message ?? String(error) });
    }
  });
  return {
    snapshot: savedView,
    projectDir,
    prepareRunReady,
    prepareFullRunReady,
    prepareReviewTargetRunReady,
    completeRunTickets,
    enableXlsxCapabilities,
    removeEnglishSkillVariant,
    restartWorkflowRuntime(projectId) {
      const project = projects.get(projectId);
      if (!project) throw new Error('no such fixture project');
      runtimes.delete(projectId);
      const runs = createWorkflowRuns(project.dir);
      const recovered = runs.recover();
      runtimes.set(projectId, createWorkflowRuntime({
        runs,
        tickets: { get: (id) => tickets.get(id), patch: (id, patch) => {
          const ticket = tickets.get(id);
          if (ticket) tickets.set(id, { ...ticket, ...patch });
          return tickets.get(id);
        } },
        openTicket: async (task) => {
          const ticket = { id: 'e2e-ticket-' + (++ticketSequence), stage: 'todo', reports: [], ...task };
          tickets.set(ticket.id, ticket);
          return ticket;
        },
        ticketStatus: (ticket) => ticket?.stage ?? '',
        artifactsFor: (dir) => createArtifactIndex(dir, { hostCapabilities }),
      }));
      return { recovered, ticketCount: tickets.size };
    },
    failNextHire() { failNextHire = true; },
    async dispose() { await rm(cacheDir, { recursive: true, force: true }); },
  };
}
