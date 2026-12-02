# DSH-QA Team 工作流运行引擎 Implementation Plan

> **For agentic workers:** 使用 superpowers:executing-plans 按任务实施；任务用复选框跟踪。实施前核对 develop 当前改动。

**Goal:** 在现有 Bots Ticket/Session 之上持久化 QA Workflow Run，实现并行岗位任务、报告综合、强制 AI 用例 Review、审批、返工及宿主重启恢复。

**Architecture:** 每个 Run 在 Project 的 .ai-qa/runs/<run-id>/manifest.json 独立保存；岗位工作沿用现有 Ticket 与 Bot Session。Host 层用现有 openTicket 派发，Ticket 保留执行历史，Run manifest 保留长期审计。Skill 内容和文件格式由所绑定 Skill 与 Harness 能力完成。

**Tech Stack:** Node.js ESM、现有 lib/tickets.mjs、node:fs 原子 JSON 写入、内置 node:test。

**Spec:** docs/process/archive/specs/2026-11-25-dsh-qa-team-product-design.md

## Global Constraints

- 启动前必须通过岗位、Skill 版本、语言版本、工作流和 Host 文件/Office 能力检查；缺项暂停，绝不自动雇佣 Bot。
- Ticket 是执行记录；Run manifest 和产物独立于 Ticket 清理生命周期。
- 必需岗位失败、报告无效或来源/阶段不匹配时进入 BLOCKED；可选岗位缺失可继续但必须记录缺口。
- 用例 AI Review 是独立必需阶段，不得由综合或人工审批替代。
- autoFlow 默认 true，只控制是否等待人工审批；false 时每阶段等待。它不跳过 AI Review、Harness 权限或 Skill 质量门。
- Review 返工默认最多两轮；旧尝试和旧产物保留。进程中断不自动重放副作用。
- 真实执行未运行时必须标 NOT_RUN / UNKNOWN；不得产出测试 PASS 或正式 Go/No-Go。
- 工作流来源 Skills 保持非商业许可；插件代码保持 MIT。

## Review Focus

1. 必需 Ticket 失败或超时：阶段 BLOCKED 并保留结果；Task 2 的 test_required_ticket_failure_blocks_stage。
2. Ticket 报告 JSON 无效、跨阶段或跨 Role：拒绝综合；Task 2 的 test_report_contract_rejects_wrong_stage_and_role。
3. 同一 Ticket 完成事件重复到达：不重复创建下游任务/产物；Task 2 的 test_duplicate_ticket_event_is_idempotent。
4. 宿主在 stage RUNNING 时重启：转为 BLOCKED 待核对，不重派 Ticket；Task 3 的 test_resume_blocks_interrupted_stage_without_replay。
5. Review 找不到返工责任人或连续返工超两轮：退回全阶段或 BLOCKED；Task 3 的 test_review_rework_is_bounded_and_preserves_attempts。

---

### Task 1: 定义不可变 Run 快照与状态迁移

**Files:**
- Create: lib/qa-run-state.mjs
- Test: test/qa-run-state.test.mjs

**Interfaces:**
- Produces: createRunSnapshot(input) -> WorkflowRun、transitionRun(run,event,context) -> WorkflowRun、validateRoleReport(report, expected) -> { valid, errors }。
- Run 状态：READY、RUNNING、WAITING_REVIEW、BLOCKED、FAILED、PAUSED、CANCELED、COMPLETED；Stage 状态区分排队、运行、综合、审批、返工、阻塞、失败、完成。
- Snapshot 固定 workflow/role/Skill/source commit/file hashes、语言、格式、模型服务商、approval mode 和 Harness capability 结果。

- [ ] **Step 1: 写状态迁移与报告契约测试**

覆盖合法/非法迁移、不可变 snapshot、报告来源 ID/阶段 ID/角色 ID/attempt 校验、执行状态默认 UNKNOWN。

- [ ] **Step 2: 运行定向测试确认失败**

运行：node --test test/qa-run-state.test.mjs
预期：模块缺失导致 FAIL。

- [ ] **Step 3: 实现纯状态机与报告校验器**

在 lib/qa-run-state.mjs 实现无 I/O 的确定性迁移；schema 校验集中在一个入口，不在 API 层重复同一组判断。

- [ ] **Step 4: 运行定向测试**

运行：node --test test/qa-run-state.test.mjs
预期：无效迁移及无效报告不改变旧 Run。

### Task 2: 持久化 Run 并沿用 Ticket 派发

**Files:**
- Create: lib/qa-workflow-runs.mjs
- Modify: index.js
- Test: test/qa-workflow-runs.test.mjs、test/host.test.mjs

**Interfaces:**
- Consumes: Task 1 状态机、岗位与工作流库的 readiness、项目成果归档的输入/产物接口。
- Produces: createWorkflowRuns(projectDir,{now}) 与 Host 协调器 createWorkflowRuntime({ runs, openTicket, tickets, artifacts, now })；方法 start(input)、onTicketChanged(ticket)、get(runId)、list()。
- 每个并行岗位派发一个带 runId/stageId/roleId/attempt/idempotencyKey 的 Ticket；必需岗位全部有效后再派综合 Ticket；用例阶段完成后再派独立 test-case-reviewer Ticket。

- [ ] **Step 1: 写持久化、Ticket 派发和报告事件测试**

测试 Run 在项目目录可重启读取；所有派发都引用既有 Bot；多角色同阶段并行；缺 Bot 不派任务；符合 Review Focus 前三项。

- [ ] **Step 2: 运行定向测试确认失败**

运行：node --test test/qa-workflow-runs.test.mjs test/host.test.mjs
预期：新增运行路由和 Ticket 关联断言失败。

- [ ] **Step 3: 实现 Run manifest 与协调器**

使用原子 JSON 写入；调用既有 openTicket，不复制 Ticket/Session Runtime。Ticket 更新时只处理与未结束 Run 关联的 Ticket，并按幂等键防止重入。

- [ ] **Step 4: 运行定向测试**

运行：node --test test/qa-workflow-runs.test.mjs test/host.test.mjs
预期：任务与报告关联稳定，Ticket 清理不影响 manifest。

### Task 3: 加入人工 Review、定向返工和恢复

**Files:**
- Modify: lib/qa-run-state.mjs、lib/qa-workflow-runs.mjs、index.js
- Modify: test/qa-run-state.test.mjs、test/qa-workflow-runs.test.mjs

**Interfaces:**
- Produces: decideReview({ runId, stageId, decision, actor, comment, reportHash, artifactHashes })；resumeRun(runId)；retryStage(runId,stageId,{targets})。
- 审批记录含操作者、时间、意见和审批时报告/产物哈希；不可复用在变更后的产物。

- [ ] **Step 1: 写审批、返工上限和恢复测试**

覆盖 autoFlow 两种行为、二轮自动返工后 BLOCKED、找不到来源时整阶段退回、RUNNING 重启后不自动重派、旧 attempt 保留。

- [ ] **Step 2: 运行定向测试确认失败**

运行：node --test test/qa-run-state.test.mjs test/qa-workflow-runs.test.mjs
预期：新的审批和恢复断言失败。

- [ ] **Step 3: 实现审批/返工/恢复**

把 AI Reviewer 阶段结果与人工审批分开保存；恢复只核对 Ticket 和产物，所有未确定执行结果转 BLOCKED，等待用户显式继续。

- [ ] **Step 4: 运行定向测试**

运行：node --test test/qa-run-state.test.mjs test/qa-workflow-runs.test.mjs
预期：不会重复副作用；审批和返工每次都产生新 attempt。

---

## 自审

- **覆盖：** 需求→策略计划→用例→独立 AI Review→交付、并行岗位、必要/可选任务、审批、返工、恢复、执行状态和 Ticket 历史清理均有任务。
- **接口：** Run State 是纯状态机；I/O 和 Host 派发只在协调器；Stage 报告用一个 schema 校验入口。
- **质量边界：** 完成设计、AI Review、人工审批、实际执行分别记录；本计划不自动执行 UI/API 测试。
- **依赖：** Task 2 前需完成岗位/流程库与项目产物接口。
