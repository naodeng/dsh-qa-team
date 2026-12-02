# DSH-QA Team 岗位与工作流库 Implementation Plan

> **For agentic workers:** 使用 superpowers:executing-plans 按任务实施；任务用复选框跟踪。实施前先核对当前 develop 工作区差异。

**Goal:** 用户能浏览上游全部 QA Skills，定义可复用岗位和工作流，并在启动前获知岗位与 Harness 能力是否就绪。

**Architecture:** 复用现有 GitHub Skill 发现/导入能力；从固定来源提交读取目录元数据并缓存到用户配置，不把 Skill 正文打入插件包。用户级 Role/Workflow Definition 用独立 JSON 持久化，预置流程只保留来源、成熟度与首版可运行阶段映射。

**Tech Stack:** Node.js ESM、内置 node:test、现有 lib/skills.mjs GitHub 访问与 Skill 导入模式。

**Spec:** docs/process/archive/specs/2026-11-25-dsh-qa-team-product-design.md

## 执行状态（2026-11-25）

- **PASS：** 已实现固定来源 Skills 元数据目录、用户级岗位/流程存储、迭代/Release/Hotfix 预置和只读 readiness Host API。
- **PASS：** 新增 QA 团队草稿持久化与显式雇佣接口；雇佣会按岗位创建/复用 Bot，并保留 roleId。
- **PASS：** Bots 面板已接入双语 QA 岗位与团队组装、每阶段岗位分配、Skill 元数据显式同步、预置流程自动流转开关、自制流程阶段排序与逐步 Review。
- **PASS：** 定向 Client/Host/目录/库测试共 144 项通过；仓库完整 Node 测试共 590 项通过；Node 语法检查和 `git diff --check` 通过。目录测试使用模拟 GitHub 响应。
- **NOT_RUN：** 尚未对真实 GitHub 执行目录同步，也未在 Desktop 中做团队组建 UI 视觉验收或端到端雇佣。
- **范围说明：** 流程执行、项目资料读取、Readiness 页面和产物生成仍未实现。

## Global Constraints

- Skills 来源固定为 naodeng/awesome-qa-skills，初始 commit 为 8ba5194e1c9ea3449c067503aaf73871852a81ba。
- 当前来源树有 176 个中文和 176 个英文 SKILL.md；同步时以来源 commit 和内容哈希作版本依据。
- 插件不打包 Skill 正文；用户显式雇佣/同步后复用现有导入机制导入到 Bot。
- Skills 保持 PolyForm Noncommercial；插件代码保持 MIT，界面清楚显示来源和许可。
- 插件启用时不创建或雇佣 Bot；readiness 只能报告缺项，不能修改 Bot/Skill 配置；请求 .xlsx 时检查所选 Skill 或 Harness 是否具备创建并验证原生工作簿的能力。
- 预置工作流状态保留来源生命周期：Sprint/Release 为 UNASSESSED，Hotfix 使用 Release 热修路径并组合 change-to-regression 的 EXPERIMENTAL 能力。
- 只在 develop 开发，不建临时分支或 worktree；保留进入任务前的改动。

## Review Focus

1. GitHub 返回无效、截断或重复路径：目录同步失败且保留最后一个有效缓存；Task 1 的 test_catalog_rejects_invalid_tree_without_replacing_cache 覆盖。
2. 中文/英文缺少配对版本：保留可发现条目并标记缺失语言，不伪造翻译；Task 1 的 test_catalog_marks_missing_locale 覆盖。
3. 用户定义重复 Role ID 或 Workflow ID：拒绝保存且旧定义不变；Task 2 的 test_library_rejects_duplicate_ids_atomically 覆盖。
4. 用户自制流程引用未映射 Role 或形成环依赖：拒绝保存；Task 2 的 test_workflow_validation_rejects_missing_role_and_cycle 覆盖。
5. 启动时缺 Bot、Skill 版本或原生 .xlsx 创建/验证能力：readiness 说明具体依赖且不雇佣；Task 3 的 test_readiness_is_read_only_and_lists_missing_dependencies 覆盖。

---

### Task 1: 从固定来源发现和同步 Skills 元数据

**Files:**
- Create: lib/qa-catalog.mjs
- Test: test/qa-catalog.test.mjs
- Modify: lib/skills.mjs（扩展 GitHub 列表限制与并发）
- Modify: index.js（提供 catalog 路由）

**Interfaces:**
- Consumes: listGithubSkills(location, { fetchImpl, signal, limit=60, concurrency=8 })、现有来源锁 SKILLS_SOURCES.json。保留既有默认 60 项；QA catalog 调用 limit=500 读取全部 352 项。
- Produces: createQACatalog({ cacheFile, fetchImpl, sourceRef })，暴露 list({ query, lang, cursor })、sync({ sourceRef })、version()；条目包含稳定 skillId、路径、语言、名称、描述、语义版本、内容哈希和许可。

- [x] **Step 1: 先写 catalog 行为测试**

在 test/qa-catalog.test.mjs 验证：常规 GitHub Skills 目录默认仍最多 60 项；QA catalog 使用提高后的限制返回固定 commit 全部 352 项（zh/en 各 176）；路径后缀映射成稳定 ID；双语配对；缺失语言标记；目录失败保留缓存；元数据请求并发不超过 8。

- [ ] **Step 2: 运行定向测试确认失败（SKIPPED）**

运行：node --test test/qa-catalog.test.mjs
预期：因模块不存在而失败。

- [x] **Step 3: 实现目录缓存**

在 lib/skills.mjs 扩展 listGithubSkills 的可选 limit 与并发上限，默认 60 保持旧界面行为；lib/qa-catalog.mjs 使用 limit=500、concurrency=8 读取固定 commit 的全部 Skill 元数据，只存元数据和来源哈希，不存完整 SKILL.md 正文；用临时文件加 rename 原子替换缓存。

- [x] **Step 4: 运行定向测试**

运行：node --test test/qa-catalog.test.mjs
预期：全部 PASS；离线时返回 last-synced 状态和缓存目录。

### Task 2: 实现用户级岗位与工作流定义

**Files:**
- Create: lib/qa-library.mjs
- Test: test/qa-library.test.mjs

**Interfaces:**
- Consumes: Task 1 的 Skill ID/语言/版本。
- Produces: createQALibrary(cacheDir, { now })，含 listRoles()、saveRole(role)、listWorkflows()、saveWorkflow(workflow)、clonePreset(presetId)、deleteWorkflow(id)。
- Role: { id, name:{zh,en}, description:{zh,en}, skillIds:[], version, source }。
- Workflow: { id, version, source, maturity, stages:[{id,order,dependsOn,roleIds,required,manualReviewRequired,inputs,outputs,evidenceKinds,failurePolicy}] }。

- [x] **Step 1: 写 Role/Workflow 验证与持久化测试**

覆盖唯一 ID、缺 Skill、依赖环、重排步骤、单步人工 Review 配置、JSON 重启恢复和坏文件保留。Readiness 测试验证项目 Role 覆盖优先级及不修改用户级 Role。

- [ ] **Step 2: 运行定向测试确认失败（SKIPPED）**

运行：node --test test/qa-library.test.mjs
预期：新模块缺失导致 FAIL。

- [x] **Step 3: 实现用户级原子存储**

参照 lib/projects.mjs 的 JSON 原子写入和 onChange 模式；用户流程定义与预置模板分开，修改用户定义只影响新 Run。

- [x] **Step 4: 运行定向测试**

运行：node --test test/qa-library.test.mjs
预期：全部 PASS；无效变更不覆盖最后一个有效文件。

### Task 3: 加入三个预置流程和只读 Readiness API

**Files:**
- Create: lib/qa-workflow-presets.mjs
- Create: lib/qa-readiness.mjs
- Modify: index.js、test/host.test.mjs

**Interfaces:**
- Consumes: Task 1 catalog 与 Task 2 library。
- Produces: 预置 ID sprint、release、hotfix；仅包含来源引用、状态和可运行阶段适配，不复制 Skills/Workflow 正文。Host API：qa/catalog、qa/library、qa/readiness。
- Readiness: checkWorkflowReadiness({ workflow, userRoles, projectRoleOverrides, bots, catalog, hostCapabilities, lang }) -> { ready, missing, warnings, resolvedRoles }；每个 projectRoleOverrides[roleId] 优先于 userRoles[roleId]。

- [x] **Step 1: 写预置和只读前置检查的 Host 测试**

断言三种流程来源/成熟度准确；只显示需求分析、测试策略计划、测试用例、AI 用例评审、最终交付；缺依赖时 ready:false，Bot 数量和 Skills 不变。

- [ ] **Step 2: 运行定向 Host 测试确认失败（SKIPPED）**

运行：node --test test/host.test.mjs
预期：新增路由和预置断言失败。

- [x] **Step 3: 实现预置映射、保存与只读路由**

在 lib/qa-workflow-presets.mjs 保留来源路径、commit、生命周期和支持阶段。Readiness 检查所选 Skill 声明/随附的格式工具和 Harness 文件能力；选择 .xlsx 而缺少创建或验证原生工作簿能力时列出阻断原因。

- [x] **Step 4: 运行定向 Host 测试**

运行：node --test test/host.test.mjs
预期：readiness 可解释缺失项且没有雇佣副作用。

---

## 自审

- **覆盖：** Skills 目录、用户级岗位/流程、预置来源与状态、流程排序/Review 设置、显式雇佣前置检查和语言缺失提示均有任务。
- **接口：** Task 2 依赖 Task 1 的稳定 Skill ID；Task 3 只消费已定义的 Role/Workflow 数据。
- **许可：** 目录缓存只保存元数据；不会把 NC Skill 正文纳入 MIT 插件包。
- **范围：** 该计划不实现 Run 执行、项目资料读取或客户端页面；分别由后续计划负责。
