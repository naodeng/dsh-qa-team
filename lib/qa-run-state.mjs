/** Pure, immutable QA workflow run snapshots, transitions and role-report contract checks. */

const RUN_STATUSES = new Set(['READY', 'RUNNING', 'WAITING_REVIEW', 'BLOCKED', 'FAILED', 'PAUSED', 'CANCELED', 'COMPLETED']);
const TERMINAL = new Set(['FAILED', 'CANCELED', 'COMPLETED']);
const OUTPUT_FORMATS = new Set(['markdown', 'csv', 'xlsx']);
const jsonCopy = (value) => JSON.parse(JSON.stringify(value));
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

function eventTime(context = {}) {
  const value = typeof context.now === 'function' ? context.now() : context.now ?? Date.now();
  if (!Number.isFinite(Number(value))) throw new Error('event time must be a finite number');
  return Number(value);
}

function stageById(run, id) {
  const stage = run.stageRuns.find((item) => item.id === String(id ?? ''));
  if (!stage) throw new Error(`unknown stage "${String(id ?? '')}"`);
  return stage;
}

function activeStage(run) {
  return run.stageRuns.find((stage) => ['RUNNING', 'WAITING_REVIEW', 'REWORK'].includes(stage.status));
}

function setReviewSnapshot(stage, context) {
  const reportHash = String(context.reportHash ?? '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(reportHash) || !Array.isArray(context.artifactHashes)) throw new Error('review requires report and artifact hashes');
  const artifactHashes = context.artifactHashes.map((value) => String(value).toLowerCase());
  if (artifactHashes.some((value) => !/^[a-f0-9]{64}$/.test(value))) throw new Error('review artifact hashes are invalid');
  stage.reportHash = reportHash;
  stage.reviewArtifactHashes = [...artifactHashes].sort();
}

function assertReviewSnapshot(stage, context) {
  const reportHash = String(context.reportHash ?? '').toLowerCase();
  const artifactHashes = Array.isArray(context.artifactHashes) ? context.artifactHashes.map((value) => String(value).toLowerCase()).sort() : null;
  if (reportHash !== stage.reportHash || !artifactHashes || JSON.stringify(artifactHashes) !== JSON.stringify(stage.reviewArtifactHashes)) {
    throw new Error('review snapshot changed; request a new review');
  }
}

function finishAttempt(stage, status, at) {
  const attempt = stage.attempts.at(-1);
  if (attempt) {
    attempt.status = status;
    attempt.finishedAt = at;
  }
}

function advance(run, completed, at) {
  const next = run.stageRuns.find((stage) => stage.status === 'QUEUED');
  if (!next) {
    run.status = 'COMPLETED';
    run.completedAt = at;
    return;
  }
  next.status = 'RUNNING';
  next.attempt = 1;
  next.startedAt = at;
  next.attempts.push({ number: 1, status: 'RUNNING', startedAt: at, roleIds: [...next.roleIds], tickets: [], reports: [] });
  run.status = 'RUNNING';
}

function completeStage(run, stage, context, decision = 'COMPLETED') {
  const at = eventTime(context);
  finishAttempt(stage, decision, at);
  stage.status = 'COMPLETED';
  stage.completedAt = at;
  advance(run, stage, at);
}

/** Build a detached, deeply frozen point-in-time snapshot before any work is dispatched. */
export function createRunSnapshot(input = {}) {
  const runId = String(input.runId ?? '').trim();
  if (!runId) throw new Error('run id is required');
  if (!object(input.project)) throw new Error('project snapshot is required');
  if (!object(input.workflow) || !Array.isArray(input.workflow.stages) || input.workflow.stages.length === 0) {
    throw new Error('workflow must have at least one stage');
  }
  const stages = jsonCopy(input.workflow.stages).sort((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0));
  const ids = stages.map((stage) => String(stage?.id ?? '').trim());
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length) throw new Error('stage ids must be unique');
  for (const stage of stages) {
    if (!Array.isArray(stage.roleIds) || stage.roleIds.some((id) => typeof id !== 'string' || !id.trim()) || new Set(stage.roleIds).size !== stage.roleIds.length) {
      throw new Error(`stage ${stage.id} needs unique role IDs`);
    }
  }
  const outputFormat = String(input.outputFormat ?? 'markdown').toLowerCase();
  if (!OUTPUT_FORMATS.has(outputFormat)) throw new Error('unsupported output format');
  const language = input.language === 'en' ? 'en' : input.language === 'zh' || input.language === undefined ? 'zh' : '';
  if (!language) throw new Error('project language must be zh or en');
  const autoFlow = input.autoFlow !== false;
  const now = Number(input.createdAt ?? Date.now());
  if (!Number.isFinite(now)) throw new Error('createdAt must be a finite number');
  const snapshot = {
    id: runId,
    runId,
    project: jsonCopy(input.project),
    workflow: jsonCopy(input.workflow),
    roles: jsonCopy(Array.isArray(input.roles) ? input.roles : []),
    skills: jsonCopy(Array.isArray(input.skills) ? input.skills : []),
    inputFiles: jsonCopy(Array.isArray(input.inputFiles) ? input.inputFiles : []),
    inputScan: jsonCopy(object(input.inputScan) ? input.inputScan : { skipped: [] }),
    language,
    outputFormat,
    modelProvider: String(input.modelProvider ?? ''),
    hostCapabilities: jsonCopy(object(input.hostCapabilities) ? input.hostCapabilities : {}),
    autoFlow,
    approvalMode: autoFlow ? 'automatic-unless-required' : 'review-each-stage',
    status: 'READY',
    executionStatus: 'UNKNOWN',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    stageRuns: stages.map((stage, index) => ({
      id: String(stage.id),
      name: jsonCopy(stage.name ?? { zh: stage.id, en: stage.id }),
      order: Number(stage.order ?? index + 1),
      roleIds: jsonCopy(Array.isArray(stage.roleIds) ? stage.roleIds : []),
      required: stage.required !== false,
      manualReviewRequired: stage.manualReviewRequired === true,
      status: 'QUEUED',
      attempt: 0,
      attempts: [],
      reviews: [],
      reviewArtifactHashes: [],
      reviewReturns: 0,
      reworkTargets: [],
      reportHash: '',
      error: '',
    })),
  };
  return deepFreeze(snapshot);
}

/** Apply one legal event and return a new frozen run; the input snapshot is never changed. */
export function transitionRun(source, event, context = {}) {
  if (!object(source) || !RUN_STATUSES.has(source.status)) throw new Error('invalid run snapshot');
  if (TERMINAL.has(source.status)) throw new Error(`cannot transition terminal run ${source.status}`);
  const run = jsonCopy(source);
  const at = eventTime(context);
  const type = String(event ?? '');
  const stageId = context.stageId;
  const stage = stageId === undefined ? activeStage(run) : stageById(run, stageId);

  switch (type) {
    case 'start': {
      if (run.status !== 'READY') throw new Error('only a ready run can start');
      const first = run.stageRuns.find((item) => item.status === 'QUEUED');
      if (!first) throw new Error('run has no queued stage');
      first.status = 'RUNNING';
      first.attempt = 1;
      first.startedAt = at;
      first.attempts.push({ number: 1, status: 'RUNNING', startedAt: at, roleIds: [...first.roleIds], tickets: [], reports: [] });
      run.status = 'RUNNING';
      break;
    }
    case 'ticket-attached': {
      if (!stage || !['RUNNING', 'REWORK'].includes(stage.status) || run.status !== 'RUNNING') throw new Error('stage is not accepting tickets');
      const attempt = stage.attempts.at(-1);
      const ticketId = String(context.ticketId ?? '').trim();
      const roleId = String(context.roleId ?? '').trim();
      const idempotencyKey = String(context.idempotencyKey ?? '').trim();
      if (!attempt || !ticketId || !roleId || !idempotencyKey) throw new Error('ticket identity, role and idempotency key are required');
      if (!attempt.roleIds.includes(roleId)) throw new Error(`role ${roleId} is not assigned to the current attempt`);
      if (attempt.tickets.some((item) => item.idempotencyKey === idempotencyKey)) break;
      if (attempt.tickets.some((item) => item.ticketId === ticketId || item.roleId === roleId)) throw new Error('a ticket is already attached for this role and attempt');
      attempt.tickets.push({ ticketId, roleId, idempotencyKey });
      break;
    }
    case 'role-report': {
      if (!stage || stage.status !== 'RUNNING' || run.status !== 'RUNNING') throw new Error('stage is not accepting role reports');
      const attempt = stage.attempts.at(-1);
      const ticketId = String(context.ticketId ?? '').trim();
      const roleId = String(context.roleId ?? '').trim();
      const reportHash = String(context.reportHash ?? '').toLowerCase();
      const report = context.report;
      if (!attempt || !ticketId || !/^[a-f0-9]{64}$/.test(reportHash)) throw new Error('ticket identity and report hash are required');
      const valid = validateRoleReport(report, { runId: run.runId, sourceId: run.project.id, stageId: stage.id, roleId, attempt: stage.attempt, skillIds: context.skillIds, skills: run.skills });
      if (!valid.valid) throw new Error(`role report contract is invalid: ${valid.errors.join('; ')}`);
      if (!attempt.roleIds.includes(roleId) || !attempt.tickets.some((item) => item.ticketId === ticketId && item.roleId === roleId)) {
        throw new Error('role report does not match a ticket assigned to this attempt');
      }
      const existing = attempt.reports.find((item) => item.ticketId === ticketId || item.roleId === roleId);
      if (existing) {
        if (existing.ticketId === ticketId && existing.reportHash === reportHash) break;
        throw new Error('a different report is already recorded for this role and attempt');
      }
      if (attempt.reports.some((item) => item.report.id === report.id) || run.stageRuns.some((item) => item.attempts.some((prior) => prior.reports.some((saved) => saved.report.id === report.id)))) {
        throw new Error('report ID is already used in this run');
      }
      attempt.reports.push({ ticketId, roleId, reportHash, report: jsonCopy(report), at });
      break;
    }
    case 'stage-complete': {
      if (!stage || stage.status !== 'RUNNING' || run.status !== 'RUNNING') throw new Error('cannot complete a stage that is not running');
      if (stage.manualReviewRequired || !run.autoFlow) {
        setReviewSnapshot(stage, context);
        stage.status = 'WAITING_REVIEW';
        stage.reviewRequestedAt = at;
        run.status = 'WAITING_REVIEW';
        break;
      }
      completeStage(run, stage, { ...context, now: at });
      break;
    }
    case 'wait-review': {
      if (!stage || stage.status !== 'RUNNING' || run.status !== 'RUNNING') throw new Error('stage is not running');
      setReviewSnapshot(stage, context);
      stage.status = 'WAITING_REVIEW';
      stage.reviewRequestedAt = at;
      run.status = 'WAITING_REVIEW';
      break;
    }
    case 'review-pass': {
      if (!stage || stage.status !== 'WAITING_REVIEW' || run.status !== 'WAITING_REVIEW') throw new Error('stage is not waiting for review');
      assertReviewSnapshot(stage, context);
      stage.reviews.push({ decision: 'PASS', actor: String(context.actor ?? 'user'), comment: String(context.comment ?? ''), reportHash: stage.reportHash, artifactHashes: [...stage.reviewArtifactHashes], at });
      completeStage(run, stage, { ...context, now: at }, 'APPROVED');
      break;
    }
    case 'review-return': {
      if (!stage || stage.status !== 'WAITING_REVIEW' || run.status !== 'WAITING_REVIEW') throw new Error('stage is not waiting for review');
      assertReviewSnapshot(stage, context);
      stage.reviews.push({ decision: 'RETURN', actor: String(context.actor ?? 'user'), comment: String(context.comment ?? ''), reportHash: stage.reportHash, artifactHashes: [...stage.reviewArtifactHashes], at });
      stage.reviewReturns += 1;
      if (stage.reviewReturns > 2) {
        finishAttempt(stage, 'BLOCKED', at);
        stage.status = 'BLOCKED';
        stage.error = 'review return limit exceeded';
        run.status = 'BLOCKED';
        run.blockedAt = at;
      } else {
        finishAttempt(stage, 'RETURNED', at);
        stage.status = 'REWORK';
        stage.reworkTargets = Array.isArray(context.targets) ? jsonCopy(context.targets) : [];
        stage.reworkComment = String(context.comment ?? '');
        run.status = 'RUNNING';
      }
      break;
    }
    case 'retry-stage': {
      if (!stage || stage.status !== 'REWORK' || run.status !== 'RUNNING') throw new Error('stage is not ready for rework');
      stage.attempt += 1;
      stage.status = 'RUNNING';
      stage.startedAt = at;
      const roleIds = Array.isArray(context.roleIds) ? [...new Set(context.roleIds.map(String))] : [...stage.roleIds];
      if (roleIds.length === 0 || roleIds.some((id) => !stage.roleIds.includes(id))) throw new Error('retry roles must be assigned to the stage');
      stage.attempts.push({ number: stage.attempt, status: 'RUNNING', startedAt: at, roleIds, tickets: [], reports: [] });
      break;
    }
    case 'pause': {
      if (run.status !== 'RUNNING') throw new Error('only a running run can pause');
      run.status = 'PAUSED';
      run.pausedAt = at;
      break;
    }
    case 'resume': {
      if (run.status !== 'PAUSED') throw new Error('only a paused run can resume');
      run.status = 'RUNNING';
      run.resumedAt = at;
      break;
    }
    case 'block': {
      if (!['RUNNING', 'WAITING_REVIEW', 'PAUSED'].includes(run.status)) throw new Error('run cannot be blocked from its current status');
      if (stage) {
        finishAttempt(stage, 'BLOCKED', at);
        stage.status = 'BLOCKED';
        stage.error = String(context.reason ?? 'blocked');
      }
      run.status = 'BLOCKED';
      run.blockedAt = at;
      run.blockReason = String(context.reason ?? 'blocked');
      break;
    }
    case 'fail': {
      if (!['RUNNING', 'WAITING_REVIEW', 'PAUSED'].includes(run.status)) throw new Error('run cannot fail from its current status');
      if (stage) {
        finishAttempt(stage, 'FAILED', at);
        stage.status = 'FAILED';
        stage.error = String(context.reason ?? 'failed');
      }
      run.status = 'FAILED';
      run.failedAt = at;
      run.failure = String(context.reason ?? 'failed');
      break;
    }
    case 'cancel': {
      if (stage && ['RUNNING', 'WAITING_REVIEW', 'REWORK'].includes(stage.status)) {
        finishAttempt(stage, 'CANCELED', at);
        stage.status = 'CANCELED';
      }
      run.status = 'CANCELED';
      run.canceledAt = at;
      break;
    }
    default:
      throw new Error(`unknown run event "${type}"`);
  }
  run.updatedAt = at;
  return deepFreeze(run);
}

/** Check a single parsed role report against the Ticket's immutable identity and JSON contract. */
export function validateRoleReport(report, expected = {}) {
  const errors = [];
  if (!object(report)) return { valid: false, errors: ['report must be an object'] };
  for (const key of ['id', 'runId', 'sourceId', 'stageId', 'roleId']) {
    if (typeof report[key] !== 'string' || !report[key].trim()) errors.push(`${key} is required`);
  }
  for (const key of ['runId', 'sourceId', 'stageId', 'roleId']) {
    if (expected[key] !== undefined && report[key] !== expected[key]) errors.push(`${key} does not match expected ${key}`);
  }
  if (!Number.isInteger(report.attempt) || report.attempt < 1) errors.push('attempt must be a positive integer');
  if (expected.attempt !== undefined && report.attempt !== expected.attempt) errors.push('attempt does not match expected attempt');
  for (const key of ['facts', 'evidence', 'findings', 'risks', 'gaps', 'questions', 'actions']) {
    if (!Array.isArray(report[key])) errors.push(`${key} must be a list`);
  }
  if (!Number.isFinite(report.confidence) || report.confidence < 0 || report.confidence > 1) errors.push('confidence must be from 0 to 1');
  if (!object(report.skillSnapshot) || typeof report.skillSnapshot.skillId !== 'string' || !report.skillSnapshot.skillId.trim() || typeof report.skillSnapshot.version !== 'string' || !report.skillSnapshot.version.trim()) {
    errors.push('skillSnapshot must include skillId and version');
  }
  if (Array.isArray(expected.skillIds) && !expected.skillIds.includes(report.skillSnapshot?.skillId)) errors.push('skillSnapshot does not match the assigned role');
  if (Array.isArray(expected.skills)) {
    const skill = expected.skills.find((item) => item.skillId === report.skillSnapshot?.skillId);
    if (!skill || skill.version !== report.skillSnapshot?.version) errors.push('skillSnapshot does not match the pinned run version');
  }
  if (report.artifacts !== undefined && (!Array.isArray(report.artifacts) || report.artifacts.some((artifact) => !object(artifact)))) errors.push('artifacts must be a list of artifact descriptors');
  if (expected.reportId !== undefined && report.id !== expected.reportId) errors.push('id does not match expected reportId');
  return { valid: errors.length === 0, errors };
}
