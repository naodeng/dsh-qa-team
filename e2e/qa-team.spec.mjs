import { test as base, expect } from '@playwright/test';
import { installQAHostAdapter } from './host-adapter.mjs';

const test = base.extend({
  qaHost: async ({ page }, use) => {
    const host = await installQAHostAdapter(page);
    await use(host);
    await host.dispose();
  },
});

async function open(page, lang = 'zh') {
  await page.goto(`/?lang=${lang}`);
  await expect(page.locator('[data-dsh-bots-panel]')).toBeVisible();
}

async function fillTeamNames(page, zh, en) {
  await page.locator('[data-dsh-bots-qa-field="name-zh"]').fill(zh);
  await page.locator('[data-dsh-bots-qa-field="name-en"]').fill(en);
}

async function createBoardProject(page, qaHost, { name, language = 'zh', format = 'markdown' }) {
  await page.locator('[data-dsh-bots-needs-entry]').click();
  await page.locator('[data-dsh-bots-board-projects]').click();
  await page.locator('[data-dsh-bots-project-new]').click();
  await page.locator('[data-dsh-bots-project-name]').fill(name);
  await page.locator('[data-dsh-bots-project-dir]').fill(qaHost.projectDir);
  await page.locator('[data-dsh-bots-project-language]').selectOption(language);
  await page.locator('[data-dsh-bots-project-output-format]').selectOption(format);
  await page.locator('[data-dsh-bots-project-save]').click();
  await expect.poll(() => qaHost.snapshot().persistedProjectCount).toBeGreaterThan(0);
  const project = (await qaHost.snapshot()).projects.find((item) => item.name === name);
  await page.locator('[role="dialog"]').getByRole('button', { name: '关闭' }).last().click();
  await page.locator('[data-dsh-bots-board-filter="' + project.id + '"]').click();
  return project;
}

async function editProjectSettings(page, qaHost, project, { language, format }) {
  await page.locator('[data-dsh-bots-board-projects]').click();
  await page.locator('[data-dsh-bots-project-edit="' + project.id + '"]').click();
  await page.locator('[data-dsh-bots-project-language]').selectOption(language);
  await page.locator('[data-dsh-bots-project-output-format]').selectOption(format);
  await page.locator('[data-dsh-bots-project-save]').click();
  await expect.poll(() => {
    const saved = qaHost.snapshot().projects.find((item) => item.id === project.id);
    return [saved?.language, saved?.defaultOutputFormat];
  }).toEqual([language, format]);
  await page.locator('[role="dialog"]').getByRole('button', { name: '关闭' }).last().click();
}

async function startWorkflow(page, qaHost, project, workflowId, expectedRunCount, beforeStart) {
  const workflow = page.locator('[data-dsh-bots-qa-project-workflow="' + project.id + '"]');
  await workflow.locator('[data-dsh-bots-qa-project-workflow-select]').selectOption(workflowId);
  await expect(workflow.locator('[data-dsh-bots-qa-run-start]')).toBeEnabled();
  if (beforeStart) await beforeStart(workflow);
  await workflow.locator('[data-dsh-bots-qa-run-start]').click();
  await expect.poll(() => qaHost.snapshot().persistedRunCount).toBe(expectedRunCount);
  const snapshot = await qaHost.snapshot();
  return { workflow, run: snapshot.qaRuns.at(-1) };
}

async function completeStages(qaHost, project, runId, count) {
  let run = null;
  for (let index = 0; index < count; index += 1) run = await qaHost.completeRunTickets(project.id, runId);
  return run;
}

test('CORE-01 draft is persisted without hiring; explicit hire creates the selected bots', async ({ page, qaHost }) => {
  await open(page);
  await expect(page.locator('[data-dsh-bots-qa-build]')).toBeVisible();
  await expect.poll(() => qaHost.snapshot().persistedTeamCount).toBe(0);
  await page.locator('[data-dsh-bots-qa-build]').click();
  await fillTeamNames(page, '迭代 QA 小队', 'Sprint QA Squad');
  await page.locator('[data-dsh-bots-qa-save]').click();
  const teamCard = page.locator('[data-dsh-bots-qa-team="team-sprint-qa-squad"]');
  await expect(teamCard).toBeVisible();
  await expect.poll(() => qaHost.snapshot().persistedTeamCount).toBe(1);
  await expect.poll(() => qaHost.snapshot().persistedRoleCount).toBe(0);
  await expect.poll(() => qaHost.snapshot().roles.length).toBe(0);
  await expect(teamCard.locator('[data-dsh-bots-qa-team-hire]')).toBeEnabled();
  await expect.poll(() => qaHost.snapshot().persistedTeamCount).toBe(1);
  expect((await qaHost.snapshot()).teams[0].hostTeamId).toBeNull();
  await teamCard.locator('[data-dsh-bots-qa-team-hire]').click();
  await expect.poll(() => qaHost.snapshot().teams[0]?.hostTeamId).toBe('e2e-qa-team');
  await expect.poll(() => page.evaluate(() => window.__dshQAHarness?.lang)).toBe('zh');
  await expect.poll(() => qaHost.snapshot().botCount).toBeGreaterThan(0);
});

test('CORE-02 custom bilingual role requires explicit catalog sync and binds a Skill', async ({ page, qaHost }) => {
  await open(page);
  await page.locator('[data-dsh-bots-qa-build]').click();
  await page.locator('[data-dsh-bots-qa-new-role]').click();
  await page.locator('[data-dsh-bots-qa-role-field="name-zh"]').fill('接口测试工程师');
  await page.locator('[data-dsh-bots-qa-role-field="name-en"]').fill('API Test Engineer');
  await expect(page.locator('[data-dsh-bots-qa-sync]')).toBeVisible();
  await page.locator('[data-dsh-bots-qa-sync]').click();
  const skill = page.locator('[data-dsh-bots-qa-skill="testing-types/test-case-writing"] input');
  await expect(skill).toBeVisible();
  await skill.check();
  await page.locator('[data-dsh-bots-qa-role-save]').click();
  await expect.poll(() => qaHost.snapshot().persistedRoleCount).toBe(1);
  const role = (await qaHost.snapshot()).roles[0];
  expect(role.name).toEqual({ zh: '接口测试工程师', en: 'API Test Engineer' });
  expect(role.skillIds).toEqual(['testing-types/test-case-writing']);
});

test('CORE-02 a missing English Skill is disclosed and the available version stays pinned', async ({ page, qaHost }) => {
  await qaHost.prepareRunReady();
  qaHost.removeEnglishSkillVariant();
  await open(page);
  const project = await createBoardProject(page, qaHost, { name: 'Missing English Skill QA', language: 'en' });
  const workflow = page.locator('[data-dsh-bots-qa-project-workflow="' + project.id + '"]');
  await workflow.locator('[data-dsh-bots-qa-project-workflow-select]').selectOption('e2e-review-flow');
  await expect(workflow.locator('[data-dsh-bots-qa-readiness-warnings]')).toContainText('缺少英文版 Skill');
  await expect(workflow.locator('[data-dsh-bots-qa-readiness-warnings]')).toContainText('继续使用可用版本：中文');
  await expect(workflow.locator('[data-dsh-bots-qa-run-start]')).toBeEnabled();
  const started = await startWorkflow(page, qaHost, project, 'e2e-review-flow', 1);
  expect(started.run.language).toBe('en');
  expect(started.run.skills[0].language).toBe('zh');
  expect(qaHost.snapshot().botCount).toBe(1);
});

test('CORE-06 reordered workflow stages and manual review choices persist with the team draft', async ({ page, qaHost }) => {
  await open(page);
  await page.locator('[data-dsh-bots-qa-build]').click();
  await fillTeamNames(page, '可审查流程 QA', 'Reviewable Workflow QA');
  await page.locator('[data-dsh-bots-qa-custom-reviews]').click();
  const stage = page.locator('[data-dsh-bots-qa-stage="test-cases"]');
  const review = stage.locator('[data-dsh-bots-qa-review-toggle]');
  await review.click();
  await page.locator('[data-dsh-bots-qa-stage-move="down:requirement-analysis"]').click();
  await page.locator('[data-dsh-bots-qa-save]').click();
  await expect.poll(() => qaHost.snapshot().persistedTeamCount).toBe(1);
  const snapshot = await qaHost.snapshot();
  const savedTeam = snapshot.teams.find((item) => item.id === 'team-reviewable-workflow-qa');
  expect(savedTeam).toBeTruthy();
  const workflow = snapshot.workflows.find((item) => item.id === savedTeam.workflowId);
  expect(workflow.stages.map((item) => item.id)[0]).toBe('test-strategy');
  expect(workflow.stages.find((item) => item.id === 'test-cases').manualReviewRequired).toBe(true);
});

test('CORE-01 failed hiring leaves the roster empty and reports the Host error', async ({ page, qaHost }) => {
  await open(page);
  await page.locator('[data-dsh-bots-qa-build]').click();
  await fillTeamNames(page, '失败路径 QA', 'Hire Failure QA');
  await page.locator('[data-dsh-bots-qa-save]').click();
  const card = page.locator('[data-dsh-bots-qa-team="team-hire-failure-qa"]');
  await expect(card).toBeVisible();
  qaHost.failNextHire();
  await card.locator('[data-dsh-bots-qa-team-hire]').click();
  await expect(page.getByText('Fixture hire failure')).toBeVisible();
  expect((await qaHost.snapshot()).teams[0].hostTeamId).toBeNull();
});

test('LOCALE-01 team builder labels and saved team names follow the English locale', async ({ page, qaHost }) => {
  await open(page, 'en');
  await expect(page.locator('[data-dsh-bots-qa-build]')).toHaveText('Build a QA team');
  await page.locator('[data-dsh-bots-qa-build]').click();
  await expect(page.getByText('Workflow and review')).toBeVisible();
  await fillTeamNames(page, '英文模式团队', 'English Mode Team');
  await page.locator('[data-dsh-bots-qa-save]').click();
  await expect.poll(() => qaHost.snapshot().persistedTeamCount).toBe(1);
  const team = (await qaHost.snapshot()).teams.find((item) => item.id === 'team-english-mode-team');
  expect(team?.name).toEqual({ zh: '英文模式团队', en: 'English Mode Team' });
  await expect(page.locator('[data-dsh-bots-qa-team="team-english-mode-team"]')).toContainText('English Mode Team');
});


test('CORE-03 project can be created from the board without implicitly hiring a team', async ({ page, qaHost }) => {
  await open(page);
  await page.locator('[data-dsh-bots-needs-entry]').click();
  await expect(page.locator('[data-dsh-bots-needs]')).toBeVisible();
  await page.locator('[data-dsh-bots-board-projects]').click();
  await page.locator('[data-dsh-bots-project-new]').click();
  await page.locator('[data-dsh-bots-project-name]').fill('迭代质量改进');
  await expect(page.locator('[data-dsh-bots-project-dir]')).toHaveValue(/Documents\/DSH-QA-Team\/DDZLG$/);
  await page.locator('[data-dsh-bots-project-language]').selectOption('en');
  await page.locator('[data-dsh-bots-project-output-format]').selectOption('csv');
  await page.locator('[data-dsh-bots-project-dir]').fill('/tmp');
  await page.locator('[data-dsh-bots-project-save]').click();
  await expect(page.locator('[data-dsh-bots-project^="pj"]').first()).toBeVisible();
  await expect.poll(() => qaHost.snapshot().persistedProjectCount).toBe(1);
  const project = (await qaHost.snapshot()).projects[0];
  expect(project.name).toBe('迭代质量改进');
  expect(project.key).toBe('DDZLG');
  expect(project.dir).toBe('/tmp');
  expect(project.language).toBe('en');
  expect(project.defaultOutputFormat).toBe('csv');
  expect((await qaHost.snapshot()).botCount).toBe(0);
});

test('CORE-03 an invalid project folder shows the Host validation and saves nothing', async ({ page, qaHost }) => {
  await open(page);
  await page.locator('[data-dsh-bots-needs-entry]').click();
  await page.locator('[data-dsh-bots-board-projects]').click();
  await page.locator('[data-dsh-bots-project-new]').click();
  await page.locator('[data-dsh-bots-project-name]').fill('目录校验项目');
  await page.locator('[data-dsh-bots-project-dir]').fill(`${qaHost.projectDir}/requirements.md`);
  await page.locator('[data-dsh-bots-project-save]').click();
  await expect(page.locator('[data-dsh-bots-project-error]')).toContainText('is a file, not a folder');
  expect((await qaHost.snapshot()).persistedProjectCount).toBe(0);
  expect((await qaHost.snapshot()).botCount).toBe(0);
});

test('CORE-04 project readiness blocks a run until the selected role Bot and Skill are available', async ({ page, qaHost }) => {
  await open(page);
  await page.locator('[data-dsh-bots-needs-entry]').click();
  await page.locator('[data-dsh-bots-board-projects]').click();
  await page.locator('[data-dsh-bots-project-new]').click();
  await page.locator('[data-dsh-bots-project-name]').fill('Readiness QA');
  await page.locator('[data-dsh-bots-project-dir]').fill(qaHost.projectDir);
  await page.locator('[data-dsh-bots-project-save]').click();
  await expect.poll(() => qaHost.snapshot().persistedProjectCount).toBe(1);
  await page.locator('[role="dialog"]').getByRole('button', { name: '关闭' }).last().click();
  const project = (await qaHost.snapshot()).projects[0];
  await page.locator(`[data-dsh-bots-board-filter="${project.id}"]`).click();
  const workflow = page.locator(`[data-dsh-bots-qa-project-workflow="${project.id}"]`);
  await expect(workflow).toBeVisible();
  await expect(workflow.locator('[data-dsh-bots-qa-readiness="blocked"]')).toContainText('雇佣并为此岗位指定 Bot');
  await expect(workflow.locator('[data-dsh-bots-qa-run-start]')).toBeDisabled();
  await workflow.locator('[data-dsh-bots-qa-project-files] summary').click();
  await expect(workflow.locator('[data-dsh-bots-qa-project-files]')).toContainText('requirements.md');
  expect((await qaHost.snapshot()).botCount).toBe(0);
  expect((await qaHost.snapshot()).persistedRunCount).toBe(0);
});

test('CORE-05/06 project run reads scoped files, uses Bot Tickets, pauses for Review and persists the approval', async ({ page, qaHost }) => {
  await qaHost.prepareRunReady();
  await open(page);
  await page.locator('[data-dsh-bots-needs-entry]').click();
  await page.locator('[data-dsh-bots-board-projects]').click();
  await page.locator('[data-dsh-bots-project-new]').click();
  await page.locator('[data-dsh-bots-project-name]').fill('Search Requirements QA');
  await page.locator('[data-dsh-bots-project-dir]').fill(qaHost.projectDir);
  await page.locator('[data-dsh-bots-project-save]').click();
  await expect.poll(() => qaHost.snapshot().persistedProjectCount).toBe(1);
  await page.locator('[role="dialog"]').getByRole('button', { name: '关闭' }).last().click();
  const project = (await qaHost.snapshot()).projects[0];
  await page.locator(`[data-dsh-bots-board-filter="${project.id}"]`).click();
  const workflow = page.locator(`[data-dsh-bots-qa-project-workflow="${project.id}"]`);
  await expect(workflow).toBeVisible();
  await workflow.locator('[data-dsh-bots-qa-project-workflow-select]').selectOption('e2e-review-flow');
  await expect(workflow.locator('[data-dsh-bots-qa-run-start]')).toBeEnabled();
  await workflow.locator('[data-dsh-bots-qa-project-files] summary').click();
  await expect(workflow.locator('[data-dsh-bots-qa-project-files]')).toContainText('requirements.md');
  await expect(workflow.locator('[data-dsh-bots-qa-project-files]')).toContainText('.env');
  await workflow.locator('[data-dsh-bots-qa-run-start]').click();
  await expect.poll(() => qaHost.snapshot().persistedRunCount).toBe(1);
  let run = (await qaHost.snapshot()).qaRuns[0];
  expect(run.status).toBe('RUNNING');
  expect(run.executionStatus).toBe('UNKNOWN');
  expect(run.inputFiles.map((file) => file.path)).toContain('requirements.md');
  expect(run.inputScan.skipped.map((file) => file.path)).toContain('.env');
  expect(run.inputScan.skipped.map((file) => file.path)).toContain('.private.md');
  expect(run.inputScan.skipped.map((file) => file.path)).toContain('linked-requirements.md');
  expect((await qaHost.snapshot()).botCount).toBe(1);
  run = await qaHost.completeRunTickets(project.id, run.runId);
  expect(run.status).toBe('WAITING_REVIEW');
  await workflow.locator('[data-dsh-bots-qa-run-refresh]').click();
  await expect(workflow.locator('[data-dsh-bots-qa-review-pass]')).toBeVisible();
  await workflow.locator('[data-dsh-bots-qa-review-comment]').fill('确认需求来源和边界');
  await workflow.locator('[data-dsh-bots-qa-review-pass]').click();
  await expect.poll(() => qaHost.snapshot().qaRuns[0]?.status).toBe('COMPLETED');
  const completed = (await qaHost.snapshot()).qaRuns[0];
  expect(completed.stageRuns[0].reviews[0].comment).toBe('确认需求来源和边界');
  expect(completed.executionStatus).toBe('UNKNOWN');
  expect((await qaHost.snapshot()).botCount).toBe(1);
});

test('CORE-07 XLSX readiness blocks a run until native creation and validation are available', async ({ page, qaHost }) => {
  await qaHost.prepareFullRunReady();
  await open(page);
  const project = await createBoardProject(page, qaHost, { name: 'XLSX Capability QA' });
  const flow = page.locator('[data-dsh-bots-qa-project-workflow="' + project.id + '"]');

  await editProjectSettings(page, qaHost, project, { language: 'en', format: 'xlsx' });
  await expect(flow.locator('[data-dsh-bots-qa-readiness="blocked"]')).toContainText('Host 不支持创建并校验所选格式');
  await expect(flow.locator('[data-dsh-bots-qa-run-start]')).toBeDisabled();
  expect(qaHost.snapshot().persistedRunCount).toBe(0);
});

test('CORE-05/07 full five-stage flow preserves language and formats on new artifacts', async ({ page, qaHost }) => {
  await qaHost.prepareFullRunReady();
  await open(page);
  const project = await createBoardProject(page, qaHost, { name: 'Full Test Design QA' });
  const flow = page.locator('[data-dsh-bots-qa-project-workflow="' + project.id + '"]');

  let started = await startWorkflow(page, qaHost, project, 'e2e-full-flow', 1);
  const zhRunId = started.run.runId;
  expect(started.run.language).toBe('zh');
  expect(started.run.outputFormat).toBe('markdown');
  let completed = await completeStages(qaHost, project, zhRunId, 5);
  expect(completed.status).toBe('COMPLETED');
  expect(completed.stageRuns.map((stage) => stage.id)).toEqual([
    'requirement-analysis', 'test-strategy', 'test-cases', 'ai-case-review', 'final-delivery',
  ]);
  expect(completed.stageRuns.every((stage) => stage.attempts[0].reports.length === 1)).toBe(true);
  expect(completed.stageRuns[3].attempts[0].reports[0].report.roleId).toBe('e2e-independent-reviewer');
  let snapshot = qaHost.snapshot();
  const zhRun = snapshot.qaRuns.find((run) => run.runId === zhRunId);
  expect(zhRun.executionStatus).toBe('UNKNOWN');
  expect(zhRun.artifacts[0].requestedFormat).toBe('markdown');
  expect(zhRun.artifacts[0].path.endsWith('.md')).toBe(true);
  await flow.locator('[data-dsh-bots-qa-run-refresh]').click();
  await expect(flow.locator('[data-dsh-bots-qa-artifacts]')).toContainText('MARKDOWN');

  await editProjectSettings(page, qaHost, project, { language: 'en', format: 'csv' });
  started = await startWorkflow(page, qaHost, project, 'e2e-full-flow', 2);
  const enRunId = started.run.runId;
  expect(started.run.language).toBe('en');
  expect(started.run.outputFormat).toBe('csv');
  completed = await completeStages(qaHost, project, enRunId, 5);
  expect(completed.status).toBe('COMPLETED');
  snapshot = qaHost.snapshot();
  const savedZhRun = snapshot.qaRuns.find((run) => run.runId === zhRunId);
  const csvRun = snapshot.qaRuns.find((run) => run.runId === enRunId);
  expect(savedZhRun.language).toBe('zh');
  expect(savedZhRun.outputFormat).toBe('markdown');
  expect(csvRun.language).toBe('en');
  expect(csvRun.artifacts[0].requestedFormat).toBe('csv');
  expect(csvRun.artifacts[0].path.endsWith('.csv')).toBe(true);

  await editProjectSettings(page, qaHost, project, { language: 'en', format: 'xlsx' });
  await expect(flow.locator('[data-dsh-bots-qa-readiness="blocked"]')).toContainText('Host 不支持创建并校验所选格式');
  await expect(flow.locator('[data-dsh-bots-qa-run-start]')).toBeDisabled();
  expect(qaHost.snapshot().persistedRunCount).toBe(2);
  qaHost.enableXlsxCapabilities();
  await flow.locator('[data-dsh-bots-qa-readiness-refresh]').click();
  await expect(flow.locator('[data-dsh-bots-qa-run-start]')).toBeEnabled();
  started = await startWorkflow(page, qaHost, project, 'e2e-full-flow', 3);
  const xlsxRunId = started.run.runId;
  completed = await completeStages(qaHost, project, xlsxRunId, 5);
  expect(completed.status).toBe('COMPLETED');
  snapshot = qaHost.snapshot();
  const xlsxRun = snapshot.qaRuns.find((run) => run.runId === xlsxRunId);
  expect(xlsxRun.language).toBe('en');
  expect(xlsxRun.outputFormat).toBe('xlsx');
  expect(xlsxRun.artifacts[0].path.endsWith('.xlsx')).toBe(true);
  expect(xlsxRun.artifacts[0].formatValidation.nativeWorkbook).toBe(true);
  expect(xlsxRun.artifacts[0].qualityStatus).toBe('UNKNOWN');
  expect(snapshot.qaRuns.find((run) => run.runId === zhRunId).language).toBe('zh');
  expect(snapshot.qaRuns.find((run) => run.runId === enRunId).outputFormat).toBe('csv');
});

test('CORE-06 disabled auto flow requires review, targets rework and blocks after two returns', async ({ page, qaHost }) => {
  await qaHost.prepareReviewTargetRunReady();
  await open(page);
  const project = await createBoardProject(page, qaHost, { name: 'Targeted Rework QA' });
  const { workflow, run } = await startWorkflow(page, qaHost, project, 'e2e-rework-flow', 1, async (card) => {
    await card.locator('[data-dsh-bots-qa-auto-flow]').uncheck();
  });
  const runId = run.runId;
  expect(run.stageRuns[0].attempts[0].tickets).toHaveLength(2);

  let current = await qaHost.completeRunTickets(project.id, runId);
  expect(current.status).toBe('WAITING_REVIEW');
  await workflow.locator('[data-dsh-bots-qa-run-refresh]').click();
  await workflow.locator('[data-dsh-bots-qa-review-target="e2e-qa-role"]').uncheck();
  await workflow.locator('[data-dsh-bots-qa-review-comment]').fill('只返工策略岗位');
  await workflow.locator('[data-dsh-bots-qa-review-return]').click();
  await expect.poll(() => qaHost.snapshot().qaRuns[0].stageRuns[0].attempts.length).toBe(2);
  current = qaHost.snapshot().qaRuns[0];
  expect(current.stageRuns[0].attempts[0].reports).toHaveLength(2);
  expect(current.stageRuns[0].attempts[1].roleIds).toEqual(['e2e-qa-role-2']);

  current = await qaHost.completeRunTickets(project.id, runId);
  expect(current.status).toBe('WAITING_REVIEW');
  await workflow.locator('[data-dsh-bots-qa-run-refresh]').click();
  await workflow.locator('[data-dsh-bots-qa-review-return]').click();
  await expect.poll(() => qaHost.snapshot().qaRuns[0].stageRuns[0].attempts.length).toBe(3);
  current = qaHost.snapshot().qaRuns[0];
  expect(current.stageRuns[0].attempts[2].roleIds).toEqual(['e2e-qa-role', 'e2e-qa-role-2']);
  expect(current.stageRuns[0].attempts[0].reports).toHaveLength(2);

  current = await qaHost.completeRunTickets(project.id, runId);
  expect(current.status).toBe('WAITING_REVIEW');
  await workflow.locator('[data-dsh-bots-qa-run-refresh]').click();
  await workflow.locator('[data-dsh-bots-qa-review-return]').click();
  await expect.poll(() => qaHost.snapshot().qaRuns[0]?.status).toBe('BLOCKED');
  const blocked = qaHost.snapshot().qaRuns[0];
  expect(blocked.stageRuns[0].attempts.map((attempt) => attempt.number)).toEqual([1, 2, 3]);
  expect(blocked.stageRuns[0].attempts.every((attempt) => attempt.reports.length > 0)).toBe(true);
  expect(blocked.executionStatus).toBe('UNKNOWN');
});

test('CORE-06 manual mode waits for review after every supported workflow stage', async ({ page, qaHost }) => {
  await qaHost.prepareFullRunReady();
  await open(page);
  const project = await createBoardProject(page, qaHost, { name: 'Manual Review Each Stage QA' });
  const { workflow, run } = await startWorkflow(page, qaHost, project, 'e2e-full-flow', 1, async (card) => {
    await card.locator('[data-dsh-bots-qa-auto-flow]').uncheck();
  });
  const runId = run.runId;
  expect(run.autoFlow).toBe(false);
  expect(run.approvalMode).toBe('review-each-stage');
  let current = await qaHost.completeRunTickets(project.id, runId);
  expect(current.status).toBe('WAITING_REVIEW');
  for (let index = 0; index < 5; index += 1) {
    await workflow.locator('[data-dsh-bots-qa-run-refresh]').click();
    await expect(workflow.locator('[data-dsh-bots-qa-review-pass]')).toBeVisible();
    await workflow.locator('[data-dsh-bots-qa-review-pass]').click();
    if (index < 4) {
      await expect.poll(() => qaHost.snapshot().qaRuns[0].stageRuns[index + 1].status).toBe('RUNNING');
      current = await qaHost.completeRunTickets(project.id, runId);
      expect(current.status).toBe('WAITING_REVIEW');
    }
  }
  await expect.poll(() => qaHost.snapshot().qaRuns[0]?.status).toBe('COMPLETED');
  const completed = qaHost.snapshot().qaRuns[0];
  expect(completed.stageRuns.map((stage) => stage.reviews[0]?.decision)).toEqual(['PASS', 'PASS', 'PASS', 'PASS', 'PASS']);
  expect(completed.executionStatus).toBe('UNKNOWN');
});

test('CORE-08 restarting an active run blocks it without replaying tickets or changing execution status', async ({ page, qaHost }) => {
  await qaHost.prepareFullRunReady();
  await open(page);
  const project = await createBoardProject(page, qaHost, { name: 'Recover Interrupted QA' });
  const { workflow, run } = await startWorkflow(page, qaHost, project, 'e2e-full-flow', 1);
  const runId = run.runId;
  const afterFirstStage = await qaHost.completeRunTickets(project.id, runId);
  expect(afterFirstStage.stageRuns[0].status).toBe('COMPLETED');
  expect(afterFirstStage.stageRuns[1].status).toBe('RUNNING');
  const before = qaHost.snapshot();
  const beforeRun = before.qaRuns.find((item) => item.runId === runId);
  const beforeTicketIds = beforeRun.stageRuns[1].attempts[0].tickets.map((ticket) => ticket.ticketId);
  const firstStageReportId = beforeRun.stageRuns[0].attempts[0].reports[0].report.id;
  const ticketCount = before.ticketCount;
  expect(beforeRun.status).toBe('RUNNING');
  expect(beforeRun.executionStatus).toBe('UNKNOWN');

  const restarted = qaHost.restartWorkflowRuntime(project.id);
  expect(restarted.recovered.find((item) => item.runId === runId).status).toBe('BLOCKED');
  const after = qaHost.snapshot();
  const afterRun = after.qaRuns.find((item) => item.runId === runId);
  expect(after.ticketCount).toBe(ticketCount);
  expect(afterRun.stageRuns[1].attempts[0].tickets.map((ticket) => ticket.ticketId)).toEqual(beforeTicketIds);
  expect(afterRun.stageRuns[0].attempts[0].reports[0].report.id).toBe(firstStageReportId);
  expect(afterRun.stageRuns[1].attempts[0].reports).toHaveLength(0);
  expect(afterRun.executionStatus).toBe('UNKNOWN');
  await workflow.locator('[data-dsh-bots-qa-run-refresh]').click();
  await expect(workflow.locator('[data-dsh-bots-qa-run-status]')).toHaveAttribute('data-dsh-bots-qa-run-status', 'BLOCKED');
});
