/**
 * Pure, read-only readiness checks for a selected QA workflow. This module reports dependencies;
 * it never hires bots, imports Skills or changes project/library configuration.
 *
 * @module dsh-qa-team/lib/qa-readiness
 */

import { QA_ROLE_PRESETS } from './qa-library.mjs';
import { QA_SKILLS_SOURCE } from './qa-catalog.mjs';

const localized = (value, lang) => value?.[lang] || value?.[lang === 'zh' ? 'en' : 'zh'] || '';
const originOf = (skill) => String(skill?.origin ?? skill?.source ?? '');

function rolesMap(value) {
  if (Array.isArray(value)) return new Map(value.filter((role) => role && typeof role.id === 'string').map((role) => [role.id, role]));
  if (value && typeof value === 'object') return new Map(Object.entries(value));
  return new Map();
}

function installedFrom(bot, entry) {
  return (bot?.skills ?? []).find((skill) => originOf(skill).includes(`/${entry.path}`));
}

/**
 * @param {{workflow: object, userRoles: object[]|object, projectRoleOverrides?: object,
 * bots?: object[], catalog?: object[], hostCapabilities?: object, lang?: 'zh'|'en', outputFormat?: string}} input
 */
export function checkWorkflowReadiness({
  workflow,
  userRoles = [],
  projectRoleOverrides = {},
  bots = [],
  catalog = [],
  hostCapabilities = {},
  lang = 'zh',
  outputFormat = '',
} = {}) {
  const missing = [];
  const warnings = [];
  if (!workflow || !Array.isArray(workflow.stages)) {
    return { ready: false, missing: [{ kind: 'workflow', reason: 'no workflow is selected' }], warnings, resolvedRoles: {} };
  }
  const language = lang === 'en' ? 'en' : 'zh';
  const userRoleMap = rolesMap(userRoles);
  const overrideMap = rolesMap(projectRoleOverrides);
  const presetMap = new Map(QA_ROLE_PRESETS.map((role) => [role.id, role]));
  const catalogEntries = Array.isArray(catalog) ? catalog : Array.isArray(catalog?.items) ? catalog.items : [];
  const botList = Array.isArray(bots) ? bots : [];
  const neededRoles = new Map();
  for (const stage of workflow.stages) {
    for (const roleId of Array.isArray(stage.roleIds) ? stage.roleIds : []) {
      neededRoles.set(roleId, (neededRoles.get(roleId) ?? false) || stage.required !== false);
    }
  }

  const resolvedRoles = {};
  for (const [roleId, required] of neededRoles) {
    const override = overrideMap.get(roleId);
    const role = override ? (override.role ?? override) : userRoleMap.get(roleId) ?? presetMap.get(roleId);
    if (!role) {
      const item = { kind: 'role', roleId, required, reason: 'the workflow role is not in the project override, user library or built-in role presets' };
      (required ? missing : warnings).push(item);
      continue;
    }
    if (typeof role.id === 'string' && role.id !== roleId) {
      const item = { kind: 'role', roleId, required, reason: `project override ID ${role.id} does not match ${roleId}` };
      (required ? missing : warnings).push(item);
      continue;
    }
    const skills = [];
    let bot = (role.botId ? botList.find((candidate) => candidate.id === role.botId) : null)
      ?? botList.find((candidate) => candidate.roleId === roleId || candidate.handle === roleId)
      ?? null;
    if (!bot) {
      const item = { kind: 'bot', roleId, required, reason: 'no hired bot is assigned to this role' };
      (required ? missing : warnings).push(item);
    }
    if (!Array.isArray(role.skillIds) || role.skillIds.length === 0) {
      const item = { kind: 'skill', roleId, required, reason: 'the role has no mapped Skills' };
      (required ? missing : warnings).push(item);
    }
    for (const skillId of Array.isArray(role.skillIds) ? role.skillIds : []) {
      const variants = catalogEntries.filter((entry) => entry.skillId === skillId);
      if (variants.length === 0) {
        const item = { kind: 'skill', roleId, skillId, required, reason: 'the Skill is not present in the synchronized catalog' };
        (required ? missing : warnings).push(item);
        skills.push({ skillId, available: false, reason: item.reason });
        continue;
      }
      let variant = variants.find((entry) => entry.language === language);
      if (!variant) {
        variant = variants[0];
        warnings.push({ kind: 'language', roleId, skillId, requested: language, available: variants.map((entry) => entry.language), reason: 'the requested language is missing; the available version is retained' });
      }
      const installed = installedFrom(bot, variant);
      if (!installed) {
        const item = { kind: 'skill', roleId, skillId, language: variant.language, required, reason: bot ? 'the assigned bot has not imported this source Skill' : 'the role Skill cannot be checked until a bot is hired' };
        (required ? missing : warnings).push(item);
        skills.push({ skillId, language: variant.language, version: variant.version, installed: false, contentSha256: variant.contentSha256 });
        continue;
      }
      const origin = originOf(installed);
      const currentRef = origin.includes(QA_SKILLS_SOURCE.ref);
      if (!currentRef) warnings.push({ kind: 'skill-version', roleId, skillId, language: variant.language, expectedRef: QA_SKILLS_SOURCE.ref, origin, reason: 'the imported Skill source commit differs from the pinned catalog' });
      skills.push({ skillId, language: variant.language, version: variant.version, installed: true, currentRef, contentSha256: variant.contentSha256 });
    }
    resolvedRoles[roleId] = {
      id: roleId,
      name: localized(role.name, language),
      source: override ? 'project' : userRoleMap.has(roleId) ? 'user' : 'preset',
      bot: bot ? { id: bot.id, handle: bot.handle, name: bot.name } : null,
      skills,
    };
  }

  if (workflow.maturity === 'UNASSESSED' || workflow.maturity === 'EXPERIMENTAL') {
    warnings.push({ kind: 'workflow-maturity', maturity: workflow.maturity, reason: 'this preview workflow has not been validated by a real QA run' });
  }
  const format = String(outputFormat || workflow.outputFormat || '').trim().toLowerCase().replace(/^\./, '');
  if (format === 'xlsx') {
    const xlsx = hostCapabilities.nativeXlsx ?? hostCapabilities.formats?.xlsx ?? {};
    const canCreate = xlsx.create === true || hostCapabilities.nativeXlsxCreate === true;
    const canValidate = xlsx.validate === true || hostCapabilities.nativeXlsxValidate === true;
    if (!canCreate || !canValidate) missing.push({ kind: 'format-capability', format: 'xlsx', required: true, create: canCreate, validate: canValidate, reason: 'native XLSX creation and workbook validation are both required' });
  }
  return { ready: missing.length === 0, missing, warnings, resolvedRoles };
}
