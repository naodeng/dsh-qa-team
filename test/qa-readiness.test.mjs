import assert from 'node:assert/strict';
import test from 'node:test';

import { QA_SKILLS_SOURCE } from '../lib/qa-catalog.mjs';
import { checkWorkflowReadiness } from '../lib/qa-readiness.mjs';

const readySkill = {
  skillId: 'testing-types/ready-skill', language: 'zh', path: 'skills/zh/testing-types/ready-skill',
  version: '1.0.0', contentSha256: 'a'.repeat(64),
};
const role = (id, extra = {}) => ({ id, name: { en: `Role ${id}`, zh: `角色 ${id}` }, skillIds: [], ...extra });

test('readiness distinguishes required and optional gaps, locale fallback, and installed Skill sources', () => {
  const currentOrigin = `https://github.com/naodeng/awesome-qa-skills/tree/${QA_SKILLS_SOURCE.ref}/${readySkill.path}`;
  const oldOrigin = `https://github.com/naodeng/awesome-qa-skills/tree/old/${readySkill.path}`;
  const result = checkWorkflowReadiness({
    workflow: { stages: [
      { roleIds: 'ignored because it is not a list' },
      { roleIds: ['missing-required', 'mismatch-required', 'no-skills', 'source-role', 'missing-skill', 'current-role'] },
      { required: false, roleIds: ['missing-optional', 'mismatch-optional', 'optional-no-bot', 'optional-no-skills', 'optional-unknown-skill'] },
    ] },
    userRoles: [
      role('no-skills', { name: { en: '', zh: '仅中文名称' }, skillIds: null }),
      role('source-role', { name: { en: '', zh: '源角色' }, skillIds: [readySkill.skillId], botId: 'missing-bot' }),
      role('missing-skill', { skillIds: ['testing-types/not-synced'] }),
      role('current-role', { name: {}, skillIds: [readySkill.skillId], botId: 'current-bot' }),
      role('optional-no-bot', { name: { en: '', zh: '' }, skillIds: [readySkill.skillId] }),
      role('optional-no-skills', { skillIds: [] }),
      role('optional-unknown-skill', { skillIds: ['testing-types/no-optional-catalog-entry'] }),
    ],
    projectRoleOverrides: {
      'mismatch-required': { role: role('wrong-id') },
      'mismatch-optional': role('also-wrong'),
    },
    bots: [
      { id: 'source-fallback', roleId: 'source-role', skills: [null, {}, { source: oldOrigin }] },
      { id: 'missing-skill-bot', handle: 'missing-skill', skills: [] },
      { id: 'current-bot', handle: 'current-role', skills: [{ origin: currentOrigin }] },
    ],
    catalog: { items: [readySkill] },
    lang: 'en',
    outputFormat: 'csv',
  });

  assert.equal(result.ready, false);
  assert.ok(result.missing.some((item) => item.kind === 'role' && item.roleId === 'missing-required' && item.required));
  assert.ok(result.warnings.some((item) => item.kind === 'role' && item.roleId === 'missing-optional' && !item.required));
  assert.ok(result.missing.some((item) => item.kind === 'role' && item.roleId === 'mismatch-required'));
  assert.ok(result.warnings.some((item) => item.kind === 'role' && item.roleId === 'mismatch-optional'));
  assert.ok(result.missing.some((item) => item.kind === 'bot' && item.roleId === 'no-skills'));
  assert.ok(result.missing.some((item) => item.kind === 'skill' && item.roleId === 'no-skills'));
  assert.ok(result.missing.some((item) => item.kind === 'skill' && item.roleId === 'missing-skill' && item.reason.includes('not present')));
  assert.ok(result.warnings.some((item) => item.kind === 'bot' && item.roleId === 'optional-no-bot'));
  assert.ok(result.warnings.some((item) => item.kind === 'skill' && item.roleId === 'optional-no-bot' && item.reason.includes('cannot be checked until a bot is hired')));
  assert.ok(result.warnings.some((item) => item.kind === 'skill' && item.roleId === 'optional-no-skills'));
  assert.ok(result.warnings.some((item) => item.kind === 'skill' && item.roleId === 'optional-unknown-skill' && !item.required));
  assert.ok(result.warnings.some((item) => item.kind === 'language' && item.roleId === 'source-role' && item.requested === 'en'));
  assert.ok(result.warnings.some((item) => item.kind === 'skill-version' && item.roleId === 'source-role' && item.origin === oldOrigin));
  assert.equal(result.resolvedRoles['source-role'].name, '源角色');
  assert.equal(result.resolvedRoles['optional-no-bot'].name, '');
  assert.equal(result.resolvedRoles['current-role'].skills[0].currentRef, true);

  assert.equal(checkWorkflowReadiness({ workflow: { stages: [] }, catalog: { items: null } }).ready, true);
});
