# DSH-QA Team 客户端工作流体验 Implementation Plan

> **For agentic workers:** 使用 superpowers:executing-plans 按任务实施；任务用复选框跟踪。实施前核对 develop 当前改动。

**Goal:** 在现有 Bots 客户端中增加双语 QA 岗位/流程选择、项目上下文检查和运行结果界面，只呈现首版可运行阶段。

**Architecture:** 沿用 Bots 导航、样式和既有项目/Ticket 视图；只加工作流所需的增量界面。所有产品数据经前序计划的 Host API 获取，界面不直接读写 Skill/项目文件。

**Tech Stack:** 当前 client.js React-like UI runtime、内置 node:test Host/Client fixture、Harness Desktop 视觉验收。

**Spec:** docs/process/archive/specs/2026-11-25-dsh-qa-team-product-design.md

## Global Constraints

- 首步必须有原型和同状态/视口视觉验收基线；用户确认原型后才开始生产 UI。
- 中文默认；支持英文界面，角色/Skill 名称优先读取对应语种，缺少时保留来源可用版本。
- 只显示需求分析、测试策略计划、测试用例、AI 用例 Review、最终交付；暂不显示测试执行阶段。
- 安装后零 Bot；必须通过 readiness 并由用户显式雇佣。
- 默认工作流为 Preview；不得暗示完成设计等于真实执行通过。
- Excel 选择为原生 .xlsx，由岗位 Skill 指定并调用可用的 Harness Office/文件能力或 Skill 随附工具生成；UI/插件不自带格式引擎。
- 一切产物显示来源、格式、哈希、Review 和执行状态；缺少文件能力或产物时明确阻断。
- 只在 develop 改动，不建临时分支或 worktree。

## Review Focus

1. 新 profile 零 Bot：展示可选岗位/预置流程而不触发 Hire；Task 2 的 test_empty_profile_does_not_hire。
2. 缺岗位/Skill/Host 能力：运行按钮 disabled 并列明原因；Task 2 的 test_readiness_block_shows_missing_dependencies。
3. 英文目录缺少翻译：显示来源可用名且不生成伪译文；Task 2 的 test_language_fallback_preserves_source_name。
4. Preview 流程含未支持阶段：未运行阶段不出现在流程轨道；Task 3 的 test_only_runnable_stages_render。
5. 等待人工 Review、AI Review 失败、执行未运行：三者状态不同且无 PASS 误报；Task 3 的 test_review_and_execution_states_are_distinct。

---

### Task 1: 设计原型并确认视觉基线

**Files:**
- Create: docs/prototypes/qa-workflow-preview.html
- Create: docs/prototypes/qa-workflow-preview-notes.md

**Interfaces:**
- Consumes: 最新产品设计，以及 client.js 中现有 TeamsGallery、ProjectsModal、NeedsView 和 TicketDetail；沿用现有 Bots 导航和交互密度。
- Produces: 可查看的原型，覆盖项目新建、岗位/工作流选择、readiness 缺项、流程运行/等待 Review、最终交付五种状态。

- [ ] **Step 1: 先制作本地原型，不改 client.js**

原型复用现有 Harness 信息密度与设计 Token，清楚标识 Preview、可运行阶段、格式选择、读取文件清单和阻断原因。

- [ ] **Step 2: 使用项目指定浏览器流程完成视觉核对**

在相同视口核对默认中文、英文、窄窗口、缺 Skill、等待 Review 和最终成果状态；保存截图/验收记录。

- [ ] **Step 3: 等待用户确认原型**

用户确认前不进入 Task 2、Task 3 的生产 UI 实现。

### Task 2: 接入岗位/流程库与项目设置界面

**Files:**
- Modify: client.js、test/client.test.mjs
- Modify: locale/en.json、locale/zh.json（仅当现有客户端字典需扩展）

**Interfaces:**
- Consumes: 前序 Host routes qa/catalog、qa/library、qa/readiness、projects。
- Produces: QALibraryView、QAWorkflowEditor、QAProjectSettings；岗位可从用户库复制到项目并独立调整。稳定选择器 data-dsh-bots-qa-role、data-dsh-bots-qa-workflow、data-dsh-bots-qa-readiness。

- [ ] **Step 1: 写空态、语言回退和缺项测试**

在 test/client.test.mjs 加 Review Focus 前三项；还要验证岗位复制后只覆盖当前项目、工作流创建/复制、步骤排序、每步 Review 开关和目录文件清单。

- [ ] **Step 2: 运行客户端测试确认失败**

运行：node --test test/client.test.mjs
预期：新增 QA 页面选择器和动作断言失败。

- [ ] **Step 3: 实现岗位库、工作流编辑和项目设置 UI**

沿用现有 Modal、Field、Btn、i18n 字典和导航；不自动 Hire；Project 语言只影响新生成内容，流程语言随 UI 当前语言。

- [ ] **Step 4: 运行客户端测试**

运行：node --test test/client.test.mjs
预期：两种语言下岗位和流程行为一致；readiness 不通过时不能启动。

### Task 3: 实现 Run 进度、审批和成果视图

**Files:**
- Modify: client.js、test/client.test.mjs、test/host.test.mjs

**Interfaces:**
- Consumes: 前序 qa/runs、qa/runs/start、qa/runs/decision 和 Ticket detail 数据。
- Produces: WorkflowRunView、StageReviewPanel、DeliverablePanel；稳定选择器 data-dsh-bots-qa-stage、data-dsh-bots-qa-review、data-dsh-bots-qa-artifact。

- [ ] **Step 1: 写阶段、Review 与成果状态测试**

断言仅呈现首版可运行阶段；AI Review 和人工 Review 分开显示；交付格式为 Markdown/CSV/.xlsx；没有执行证据时显示 NOT_RUN / UNKNOWN。

- [ ] **Step 2: 运行客户端/Host 定向测试确认失败**

运行：node --test test/client.test.mjs test/host.test.mjs
预期：新 Run 流程断言失败，既有页面测试通过。

- [ ] **Step 3: 实现运行视图和明确状态文案**

显示当前阶段、Ticket 链接、阻塞、风险、文件清单、来源/哈希、Skill 版本、模型服务商；等待用户输入的审批按钮只写入审计决定，不冒充 Harness 工具权限批准。

- [ ] **Step 4: 运行客户端/Host 定向测试**

运行：node --test test/client.test.mjs test/host.test.mjs
预期：Preview 阶段、审批分层和执行 UNKNOWN 状态都可观察。

### Task 4: 完成 Desktop 视觉验收与双语复核

**Files:**
- Modify: docs/prototypes/qa-workflow-preview-notes.md
- Modify: README.md、README.zh-CN.md（功能文档仅在实现稳定后更新）

**Interfaces:**
- Consumes: Tasks 1–3 的原型与生产 UI。
- Produces: 同页面、状态、数据、缩放和视口下的对照记录，以及中英文一致性记录。

- [ ] **Step 1: 在目标 Harness Desktop 核验原型映射状态**

核对默认中文/英文、readiness、等待 Review、Review 失败、断网、恢复、最终文件链接和窄窗口布局。

- [ ] **Step 2: 修复可见差异并复核**

完成布局、尺寸、间距、排版、颜色、键盘焦点、错误态与溢出核对；逐项记录 PASS/FAIL/NOT_RUN。

- [ ] **Step 3: 同步双语用户文档**

中英文功能、来源许可、Preview 状态、Host 能力缺失行为和阶段范围一致。

---

## 自审

- **覆盖：** 项目与岗位选择、自制流程排序/审批开关、零 Bot、readiness、Preview 运行进度、AI/人工 Review、产物和执行状态均在任务内。
- **视觉：** 原型必须先于生产 UI，且进入实现前需要用户确认。
- **限制：** 本计划不将未支持的测试执行阶段展示成可点击，也不捆绑 Office 或 Skill 正文。
- **依赖：** Task 2/3 等待前三个计划 API 稳定。
