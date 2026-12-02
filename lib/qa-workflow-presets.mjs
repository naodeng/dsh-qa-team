/**
 * Workflow presets reference upstream Skills and expose only the stages supported in the first
 * product slice. They are preview mappings, not verified automation pipelines.
 *
 * @module dsh-qa-team/lib/qa-workflow-presets
 */

import { QA_SKILLS_SOURCE } from './qa-catalog.mjs';

const L = (en, zh) => ({ en, zh });
const stage = (id, order, roleId, inputs, outputs, evidenceKinds, dependsOn = []) => ({
  id,
  order,
  dependsOn,
  roleIds: [roleId],
  required: true,
  manualReviewRequired: false,
  inputs,
  outputs,
  evidenceKinds,
  failurePolicy: 'block',
});

const supportedStages = () => {
  const stages = [
  stage('requirement-analysis', 1, 'qa-requirement', ['requirements', 'project-context'], ['requirement-analysis', 'gaps', 'test-obligations'], ['source-reference', 'finding']),
  stage('test-strategy', 2, 'qa-lead', ['requirement-analysis', 'test-environment'], ['test-strategy', 'test-plan'], ['risk', 'coverage']),
  stage('test-cases', 3, 'qa-designer', ['test-obligations', 'test-strategy'], ['candidate-test-cases'], ['case-id', 'traceability']),
  stage('ai-case-review', 4, 'qa-reviewer', ['candidate-test-cases', 'test-obligations'], ['case-review', 'revision-list'], ['review-finding', 'case-id']),
  stage('final-delivery', 5, 'qa-lead', ['test-strategy', 'candidate-test-cases', 'case-review'], ['final-test-cases', 'delivery-summary'], ['artifact-reference', 'review-status']),
  ];
  for (let index = 1; index < stages.length; index += 1) stages[index].dependsOn = [stages[index - 1].id];
  return stages;
};

const source = (...skillPaths) => ({
  repo: `${QA_SKILLS_SOURCE.owner}/${QA_SKILLS_SOURCE.repo}`,
  ref: QA_SKILLS_SOURCE.ref,
  license: QA_SKILLS_SOURCE.license,
  skillPaths,
});

export const QA_WORKFLOW_PRESETS = Object.freeze([
  {
    id: 'sprint',
    version: '1.0.0',
    name: L('Sprint Testing', '迭代测试'),
    description: L('Requirements analysis through reviewed test case delivery for an iteration.', '覆盖迭代需求分析、测试设计、用例评审和最终交付。'),
    source: source('skills/zh/testing-workflows/sprint-testing-workflow', 'skills/en/testing-workflows/sprint-testing-workflow'),
    maturity: 'UNASSESSED',
    preview: true,
    autoFlowDefault: true,
    stages: supportedStages(),
  },
  {
    id: 'release',
    version: '1.0.0',
    name: L('Release Testing', 'Release 测试'),
    description: L('Requirements analysis through reviewed test case delivery for a release.', '覆盖 Release 需求分析、测试设计、用例评审和最终交付。'),
    source: source('skills/zh/testing-workflows/release-testing-workflow', 'skills/en/testing-workflows/release-testing-workflow'),
    maturity: 'UNASSESSED',
    preview: true,
    autoFlowDefault: true,
    stages: supportedStages(),
  },
  {
    id: 'hotfix',
    version: '1.0.0',
    name: L('Hotfix Testing', 'Hotfix 测试'),
    description: L('A release hotfix path augmented with experimental change-to-regression analysis.', '基于 Release 热修路径，并组合实验性的变更影响与回归分析。'),
    source: source(
      'skills/zh/testing-workflows/release-testing-workflow',
      'skills/en/testing-workflows/release-testing-workflow',
      'skills/zh/testing-workflows/change-to-regression',
      'skills/en/testing-workflows/change-to-regression',
    ),
    maturity: 'EXPERIMENTAL',
    preview: true,
    autoFlowDefault: true,
    stages: supportedStages(),
  },
]);

export function getQAWorkflowPreset(id) {
  const preset = QA_WORKFLOW_PRESETS.find((item) => item.id === String(id ?? ''));
  return preset ? JSON.parse(JSON.stringify(preset)) : null;
}
