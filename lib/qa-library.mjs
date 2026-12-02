/**
 * User-level QA roles and workflow definitions. Presets remain separate from editable copies.
 * Writes replace one private JSON file atomically so invalid edits cannot damage the last version.
 *
 * @module dsh-qa-team/lib/qa-library
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { TEAMS } from './teams.mjs';
import { getQAWorkflowPreset, QA_WORKFLOW_PRESETS } from './qa-workflow-presets.mjs';

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const LIBRARY_VERSION = 1;
const oneLine = (value, max) => [...String(value ?? '').replace(/\s+/g, ' ').trim()].slice(0, max).join('');
const clone = (value) => JSON.parse(JSON.stringify(value));

function localePair(value, label, { required = true, max = 120 } = {}) {
  const pair = value && typeof value === 'object' ? value : {};
  const result = { en: oneLine(pair.en, max), zh: oneLine(pair.zh, max) };
  if (required && (!result.en || !result.zh)) throw new Error(`${label} needs both English and Chinese text`);
  return result;
}

function stringList(value, label, { required = false, maxItems = 40, maxLength = 160 } = {}) {
  if (!Array.isArray(value)) {
    if (required) throw new Error(`${label} must be a list`);
    return [];
  }
  if (value.some((item) => typeof item !== 'string')) throw new Error(`${label} items must be text`);
  const result = value.map((item) => item.trim()).filter(Boolean);
  if (result.length > maxItems) throw new Error(`${label} may contain at most ${maxItems} items`);
  if (result.some((item) => item.length > maxLength)) throw new Error(`${label} items may not exceed ${maxLength} characters`);
  if (new Set(result).size !== result.length) throw new Error(`${label} contains duplicates`);
  if (required && result.length === 0) throw new Error(`${label} cannot be empty`);
  return result;
}

const qaTemplate = TEAMS.find((team) => team.id === 'qa-full');
export function qaRolePresetsFromTemplate(template) {
  return Object.freeze((template?.bots ?? []).map((bot) => ({
    id: bot.handle,
    name: clone(bot.name),
    description: clone(bot.bio),
    skillIds: (bot.importSkillsByLanguage?.zh ?? bot.importSkills ?? []).map((skill) => skill.path.split('/').slice(2).join('/')),
    version: '1.0.0',
    source: 'preset',
  })));
}
export const QA_ROLE_PRESETS = qaRolePresetsFromTemplate(qaTemplate);

const presetRoleById = new Map(QA_ROLE_PRESETS.map((role) => [role.id, role]));
const presetSkillIds = new Set(QA_ROLE_PRESETS.flatMap((role) => role.skillIds));
const presetWorkflowIds = new Set(QA_WORKFLOW_PRESETS.map((workflow) => workflow.id));

function validateRole(raw, { skillExists, checkSkills = true } = {}) {
  if (!raw || typeof raw !== 'object' || !ID_RE.test(String(raw.id ?? ''))) throw new Error('role needs a lowercase ID made of letters, numbers, dots, underscores or dashes');
  const role = {
    id: String(raw.id),
    name: localePair(raw.name, 'role name'),
    description: localePair(raw.description, 'role description', { required: false, max: 800 }),
    skillIds: stringList(raw.skillIds, 'role Skills', { required: true, maxItems: 100 }),
    version: String(raw.version ?? '1.0.0'),
    botId: typeof raw.botId === 'string' && raw.botId.trim() ? raw.botId.trim().slice(0, 100) : null,
    source: 'user',
  };
  if (!VERSION_RE.test(role.version)) throw new Error('role version must use semantic version format, such as 1.0.0');
  if (checkSkills && skillExists && role.skillIds.some((id) => !skillExists(id))) throw new Error('role contains a Skill that is not in the synchronized QA catalog');
  return role;
}

function validateWorkflow(raw, knownRoleIds) {
  if (!raw || typeof raw !== 'object' || !ID_RE.test(String(raw.id ?? ''))) throw new Error('workflow needs a lowercase ID made of letters, numbers, dots, underscores or dashes');
  const id = String(raw.id);
  if (presetWorkflowIds.has(id)) throw new Error(`workflow ID ${id} is reserved for a built-in preset`);
  const version = String(raw.version ?? '1.0.0');
  if (!VERSION_RE.test(version)) throw new Error('workflow version must use semantic version format, such as 1.0.0');
  if (!Array.isArray(raw.stages) || raw.stages.length === 0 || raw.stages.length > 40) throw new Error('workflow needs between 1 and 40 stages');
  const stages = raw.stages.map((stage) => {
    if (!stage || typeof stage !== 'object' || !ID_RE.test(String(stage.id ?? ''))) throw new Error('each workflow stage needs a lowercase ID');
    if (!Number.isInteger(stage.order) || stage.order < 1 || stage.order > 40) throw new Error(`stage ${stage.id} needs an order from 1 to 40`);
    if (typeof stage.manualReviewRequired !== 'boolean') throw new Error(`stage ${stage.id} must explicitly set manualReviewRequired`);
    const roleIds = stringList(stage.roleIds, `stage ${stage.id} roles`, { required: true, maxItems: 20, maxLength: 64 });
    for (const roleId of roleIds) if (!knownRoleIds.has(roleId)) throw new Error(`stage ${stage.id} refers to missing role ${roleId}`);
    return {
      id: String(stage.id),
      order: stage.order,
      dependsOn: stringList(stage.dependsOn, `stage ${stage.id} dependencies`, { maxItems: 40, maxLength: 64 }),
      roleIds,
      required: stage.required !== false,
      manualReviewRequired: stage.manualReviewRequired,
      inputs: stringList(stage.inputs, `stage ${stage.id} inputs`, { maxItems: 30 }),
      outputs: stringList(stage.outputs, `stage ${stage.id} outputs`, { maxItems: 30 }),
      evidenceKinds: stringList(stage.evidenceKinds, `stage ${stage.id} evidence`, { maxItems: 30 }),
      failurePolicy: String(stage.failurePolicy ?? 'block').slice(0, 80),
    };
  });
  if (new Set(stages.map((stage) => stage.id)).size !== stages.length) throw new Error('workflow contains duplicate stage IDs');
  if (new Set(stages.map((stage) => stage.order)).size !== stages.length) throw new Error('workflow contains duplicate stage order values');
  const byId = new Map(stages.map((stage) => [stage.id, stage]));
  for (const stage of stages) for (const dependency of stage.dependsOn) if (!byId.has(dependency)) throw new Error(`stage ${stage.id} depends on missing stage ${dependency}`);
  const visitState = new Map();
  const visit = (id) => {
    const state = visitState.get(id) ?? 0;
    if (state === 1) throw new Error(`workflow has a dependency cycle at stage ${id}`);
    if (state === 2) return;
    visitState.set(id, 1);
    for (const dependency of byId.get(id).dependsOn) visit(dependency);
    visitState.set(id, 2);
  };
  for (const stage of stages) visit(stage.id);
  for (const stage of stages) for (const dependency of stage.dependsOn) {
    if (byId.get(dependency).order >= stage.order) throw new Error(`stage ${dependency} must appear before ${stage.id}`);
  }
  const presetId = String(raw.source?.presetId ?? '');
  const preset = raw.source?.kind === 'preset-copy' && presetWorkflowIds.has(presetId) ? getQAWorkflowPreset(presetId) : null;
  const source = preset
    ? { kind: 'preset-copy', presetId, ...preset.source }
    : { kind: 'user' };
  return {
    id,
    version,
    name: localePair(raw.name, 'workflow name'),
    description: localePair(raw.description, 'workflow description', { required: false, max: 1200 }),
    source,
    maturity: source.kind === 'preset-copy' ? 'CUSTOM_FROM_PRESET' : 'CUSTOM',
    stages: stages.sort((a, b) => a.order - b.order),
  };
}

function validateTeam(raw, knownRoleIds, knownWorkflowIds) {
  if (!raw || typeof raw !== 'object' || !ID_RE.test(String(raw.id ?? ''))) throw new Error('team needs a lowercase ID made of letters, numbers, dots, underscores or dashes');
  const roleIds = stringList(raw.roleIds, 'team roles', { required: true, maxItems: 40, maxLength: 64 });
  for (const roleId of roleIds) if (!knownRoleIds.has(roleId)) throw new Error(`team refers to missing role ${roleId}`);
  const workflowId = String(raw.workflowId ?? '');
  if (!knownWorkflowIds.has(workflowId)) throw new Error(`workflow does not exist: ${workflowId}`);
  return {
    id: String(raw.id),
    name: localePair(raw.name, 'team name'),
    description: localePair(raw.description, 'team description', { required: false, max: 1200 }),
    roleIds,
    workflowId,
    hostTeamId: typeof raw.hostTeamId === 'string' && ID_RE.test(raw.hostTeamId) ? raw.hostTeamId : null,
    source: 'user',
  };
}

/** User-level role/workflow JSON store. `skillExists` checks the pinned catalog, never Skill bodies. */
export function createQALibrary(cacheDir, { now = Date.now, skillExists = () => true } = {}) {
  if (typeof cacheDir !== 'string' || !cacheDir) throw new Error('QA library needs a cache directory');
  const file = join(cacheDir, 'qa-library.json');
  let data = null;

  const empty = () => ({ version: LIBRARY_VERSION, roles: [], workflows: [], teams: [] });
  const setAside = () => {
    try {
      let target = `${file}.corrupt-${now()}`;
      for (let suffix = 1; existsSync(target); suffix += 1) target = `${file}.corrupt-${now()}-${suffix}`;
      renameSync(file, target);
    } catch {
      // The original file stays in place if it cannot be moved.
    }
  };
  const load = () => {
    if (data) return data;
    let parsed = null;
    if (existsSync(file)) {
      try {
        parsed = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        setAside();
      }
      if (!parsed || parsed.version !== LIBRARY_VERSION || !Array.isArray(parsed.roles) || !Array.isArray(parsed.workflows)) {
        if (existsSync(file)) setAside();
        parsed = null;
      }
    }
    const roles = [];
    const userRoleIds = new Set();
    try {
      for (const raw of parsed?.roles ?? []) {
        const role = validateRole(raw, { checkSkills: false });
        if (userRoleIds.has(role.id)) throw new Error(`duplicate role ID ${role.id}`);
        userRoleIds.add(role.id);
        roles.push({ ...role, createdAt: Number(raw.createdAt) || now(), updatedAt: Number(raw.updatedAt) || now() });
      }
      const workflows = [];
      const workflowIds = new Set();
      const knownRoles = new Set([...QA_ROLE_PRESETS.map((role) => role.id), ...userRoleIds]);
      for (const raw of parsed?.workflows ?? []) {
        const workflow = validateWorkflow(raw, knownRoles);
        if (workflowIds.has(workflow.id)) throw new Error(`duplicate workflow ID ${workflow.id}`);
        workflowIds.add(workflow.id);
        workflows.push({ ...workflow, createdAt: Number(raw.createdAt) || now(), updatedAt: Number(raw.updatedAt) || now() });
      }
      const teams = [];
      const teamIds = new Set();
      const knownWorkflows = new Set([...QA_WORKFLOW_PRESETS.map((workflow) => workflow.id), ...workflowIds]);
      for (const raw of parsed?.teams ?? []) {
        const team = validateTeam(raw, knownRoles, knownWorkflows);
        if (teamIds.has(team.id)) throw new Error(`duplicate team ID ${team.id}`);
        teamIds.add(team.id);
        teams.push({ ...team, createdAt: Number(raw.createdAt) || now(), updatedAt: Number(raw.updatedAt) || now() });
      }
      data = { version: LIBRARY_VERSION, roles, workflows, teams };
    } catch (error) {
      setAside();
      data = empty();
      throw new Error(`QA library was not loaded because its file is invalid; the original was retained: ${error.message}`, { cause: error });
    }
    return data;
  };
  const save = (next) => {
    mkdirSync(cacheDir, { recursive: true });
    const temporary = `${file}.tmp-${randomUUID()}`;
    try {
      writeFileSync(temporary, JSON.stringify(next), { encoding: 'utf8', mode: 0o600 });
      renameSync(temporary, file);
    } catch (error) {
      try { rmSync(temporary, { force: true }); } catch { /* Keep the original write error. */ }
      throw error;
    }
    data = next;
  };
  const knownRoleIds = () => new Set([...QA_ROLE_PRESETS.map((role) => role.id), ...load().roles.map((role) => role.id)]);
  const saveWorkflow = (raw) => {
    const current = load();
    const workflow = validateWorkflow(raw, knownRoleIds());
    const next = clone(current);
    const index = next.workflows.findIndex((item) => item.id === workflow.id);
    const previous = index >= 0 ? current.workflows[index] : null;
    const saved = { ...workflow, createdAt: previous?.createdAt ?? now(), updatedAt: now() };
    if (previous) next.workflows[index] = saved;
    else next.workflows.push(saved);
    save(next);
    return clone(saved);
  };
  const saveTeam = (raw) => {
    const current = load();
    const knownWorkflows = new Set([...QA_WORKFLOW_PRESETS.map((workflow) => workflow.id), ...current.workflows.map((workflow) => workflow.id)]);
    const team = validateTeam(raw, knownRoleIds(), knownWorkflows);
    const next = clone(current);
    const index = next.teams.findIndex((item) => item.id === team.id);
    const previous = index >= 0 ? current.teams[index] : null;
    const saved = { ...team, createdAt: previous?.createdAt ?? now(), updatedAt: now() };
    if (previous) next.teams[index] = saved;
    else next.teams.push(saved);
    save(next);
    return clone(saved);
  };

  return {
    listRoles: () => clone(load().roles),
    listRolePresets: () => clone(QA_ROLE_PRESETS),
    getRole(id) {
      const key = String(id ?? '');
      return clone(load().roles.find((role) => role.id === key) ?? presetRoleById.get(key) ?? null);
    },
    saveRole(raw) {
      const current = load();
      const role = validateRole(raw, { skillExists: (id) => presetSkillIds.has(id) || skillExists(id) });
      if (presetRoleById.has(role.id)) throw new Error(`role ID ${role.id} is reserved for a built-in preset`);
      const next = clone(current);
      const index = next.roles.findIndex((item) => item.id === role.id);
      const previous = index >= 0 ? current.roles[index] : null;
      const saved = { ...role, createdAt: previous?.createdAt ?? now(), updatedAt: now() };
      if (previous) next.roles[index] = saved;
      else next.roles.push(saved);
      save(next);
      return clone(saved);
    },
    listWorkflows: () => clone(load().workflows),
    getWorkflow(id) {
      return clone(load().workflows.find((workflow) => workflow.id === String(id ?? '')) ?? null);
    },
    saveWorkflow,
    clonePreset(presetId) {
      const preset = getQAWorkflowPreset(presetId);
      if (!preset) throw new Error(`no such QA workflow preset: ${presetId}`);
      const baseId = `${preset.id}-custom`;
      let id = baseId;
      for (let suffix = 2; load().workflows.some((workflow) => workflow.id === id); suffix += 1) id = `${baseId}-${suffix}`;
      return saveWorkflow({
        ...preset,
        id,
        name: { en: `${preset.name.en} (Custom)`, zh: `${preset.name.zh}（自制）` },
        source: { kind: 'preset-copy', presetId: preset.id },
      });
    },
    deleteWorkflow(id) {
      const current = load();
      if (current.teams.some((team) => team.workflowId === String(id ?? ''))) throw new Error('workflow is used by a saved team');
      const before = current.workflows.length;
      const next = clone(current);
      next.workflows = next.workflows.filter((workflow) => workflow.id !== String(id ?? ''));
      if (before !== next.workflows.length) save(next);
      return before !== next.workflows.length;
    },
    listTeams: () => clone(load().teams),
    getTeam(id) {
      return clone(load().teams.find((team) => team.id === String(id ?? '')) ?? null);
    },
    saveTeam,
  };
}
