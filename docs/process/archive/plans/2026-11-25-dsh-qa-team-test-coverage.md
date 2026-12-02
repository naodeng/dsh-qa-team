# DSH-QA Team 全仓测试覆盖率整改实施计划

> **For agentic workers:** 使用 `superpowers:executing-plans` 按任务实施；本仓库规则要求直接在 `develop` 开发，不建临时分支或 worktree。每项任务单独核对覆盖率差异。

**Goal:** 整个 Fork 的生产代码达到单元测试语句、行、分支和函数各至少 85% 覆盖；所有核心产品流程都有 E2E 验收，非核心功能各至少有一个成功路径和一个反向用例。

**Architecture:** 先让覆盖率工具准确纳入 Node Host、全部 `lib/` 模块和客户端注入代码，再以现有 `node:test` 为基础补齐单元测试并设置硬门禁。E2E 使用真实可交互客户端和隔离的 Host 适配层验证完整用户旅程；Harness Desktop 的兼容性烟测作为独立证据，不用组件树测试冒充 E2E。

**Tech Stack:** Node.js ESM、`node:test`、C8/Istanbul 覆盖率、待兼容性 Spike 确认的浏览器 E2E 运行器。

**Spec:** `docs/process/archive/specs/2026-11-25-dsh-qa-team-product-design.md`

## Global Constraints

- 覆盖率范围为整个仓库的运行时代码，包括继承自 `dsh-bots` 的 `index.js`、`client.js` 和全部 `lib/**/*.mjs`；测试、文档、静态图片和构建产物不计入源码覆盖率。
- 语句、行、分支和函数覆盖率门槛均为 85%；不得通过忽略未覆盖文件、行或分支规避门禁。
- 核心 E2E 场景清单全部通过才算完整；非核心功能每项至少有一个成功路径和一个反向用例。
- 真实测试没有运行证据时，产品状态为 `NOT_RUN` / `UNKNOWN`，E2E 或 Desktop 检查标记 `NOT_RUN`，不得以 Node 单元测试代替。
- 文档重整是后续独立交付，范围包括 README、`AGENTS.md`、设计与产品文档、测试覆盖说明及过程计划；实施完成后再按最终代码统一整理，中文过程文档与中英文项目文档规则保持一致。
- 所有实现直接在 `develop`；保留已存在的改动，不执行 reset、clean 或覆盖式回滚。

## Review Focus

1. `client.js` 由 `new Function` 动态加载时，覆盖率归属到 `client.js` 而不是 eval/临时脚本；Task 1 增加客户端覆盖率归属断言。
2. 没有测试导入的运行时文件不能静默漏出统计；Task 1 使用全量源码 include 清单并断言每个生产文件进入覆盖报告。
3. 失败、取消、空值、重试和本地文件系统错误分支覆盖不足；按模块报告未覆盖分支并分别在 Task 2、3 补测。
4. 模拟 Harness 适配器只能验证产品 E2E 用户旅程，不能证明 Desktop 兼容性；Task 4 与 Task 5 分别记录证据。
5. “核心 100%”不能只按测试数量宣称；Task 4 用下面的固定场景矩阵追踪每条旅程的执行状态。

---

### Task 1: 准确纳入全量源码并建立可失败的覆盖门禁

**Files:**
- Modify: `package.json`
- Modify: `test/client.test.mjs`
- Create: `scripts/check-coverage-scope.mjs`
- Test: `test/coverage-config.test.mjs`

**Interfaces:**
- Produces: `npm test`、`npm run test:coverage`；覆盖运行时源码清单固定包含 `index.js`、`client.js`、`lib/**/*.mjs`。
- Coverage report exposes statement/line/branch/function percentages and fails if a runtime file is absent or any metric is below 85%.
- Client loader executes with a stable source filename so coverage maps to `client.js`.

- [x] **Step 1: 写覆盖范围测试**

验证配置列出全部运行时源码、排除测试/静态资源、`client.js` 使用仓库内真实路径，以及任何 production file 不在 report 时任务失败。

- [x] **Step 2: 运行配置测试确认失败**

运行：`node --test test/coverage-config.test.mjs`
预期：缺少覆盖范围检查器导致 FAIL。

- [x] **Step 3: 加入全量源码覆盖命令**

在 `package.json` 增加 `test` 和 `test:coverage`；使用 Node V8 coverage 加 Istanbul/C8 语句指标。客户端由具名 VM Script 执行，避免 `new Function` 报成 0% 的假缺口。门槛固定为四项各 85%。

- [x] **Step 4: 验证门禁发现现有缺口**

运行：`npm run test:coverage`
预期：测试通过但 coverage gate 因当前未覆盖代码 FAIL，并完整列出来源文件和行/分支。此阶段不宣称覆盖率达标。

### Task 2: 补齐 Host 与客户端单元覆盖

**Files:**
- Modify: `index.js`
- Modify: `client.js`
- Modify: `test/host.test.mjs`、`test/routing-host.test.mjs`、`test/client.test.mjs`

**Interfaces:**
- Consumes: Task 1 的 `test:coverage` 报告及源码映射。
- Produces: Host 路由、初始化/卸载、client panel、对话、错误和空状态的四项覆盖率均达到 85%。

- [ ] **Step 1: 按报告逐个补充失败分支用例**

优先覆盖 `index.js` 外部请求失败、Host 可选依赖缺失、路径错误、异常恢复与资源清理；客户端覆盖网络失败、空数据、错误响应、关闭/重开和切换状态。

- [ ] **Step 2: 运行对应单元测试确认新增用例失败或命中缺口**

运行：`node --test test/host.test.mjs test/routing-host.test.mjs test/client.test.mjs`。

- [ ] **Step 3: 只在真实行为缺陷时修复生产代码**

优先为现有行为补测试；只有测试揭示错误行为时才最小修改产品代码，不为覆盖率删除分支或改弱断言。

- [ ] **Step 4: 验证 Host/client 覆盖率**

运行：`npm run test:coverage`，确认 `index.js` 和 `client.js` 四项均达到 85%。

### Task 3: 补齐全部 `lib/` 模块单元覆盖

**Files:**
- Modify: `lib/**/*.mjs`
- Modify: 对应的 `test/*.test.mjs`

**Interfaces:**
- Consumes: Task 1 的完整模块报告。
- Produces: `lib/` 与 `lib/channels/` 每个模块四项覆盖率均达到 85%。

- [ ] **Step 1: 按模块文件逐组添加缺失行为测试**

每个遗漏分支都明确输入、触发条件和期望结果；异步、超时、磁盘损坏、远端错误和可选依赖使用可控 stub，不依赖真实服务。

- [ ] **Step 2: 运行拥有该模块的测试文件**

运行：对应 `node --test test/<module>.test.mjs`；先确认断言能区分成功和失败分支。

- [ ] **Step 3: 依据测试修复产品逻辑或保留原有正确行为**

不要添加只为增加覆盖数字的死代码或无意义分支。

- [ ] **Step 4: 验证所有生产模块四项覆盖率**

运行：`npm run test:coverage`；report 必须逐文件无缺失项。

### Task 4: 建立 E2E 环境并覆盖全部核心旅程

**Files:**
- Create: `e2e/` 测试夹具、配置和场景
- Create: 本地隔离 Host/Skills 适配器
- Modify: `package.json`
- Modify: `docs/process/archive/specs/2026-11-25-dsh-qa-team-product-design.md`

**Interfaces:**
- Produces: 可独立启动的 E2E runner、`npm run test:e2e` 和核心场景矩阵报告。
- Host 适配器只隔离 Harness 服务边界；E2E 必须真实驱动用户界面、调用 API、核对持久化数据和生成文件。

核心 E2E 场景：

| ID | 核心旅程 | 必须验证的边界 |
| --- | --- | --- |
| CORE-01 | 首次启用与团队库 | 初始零 Bot；浏览/保存草稿不雇佣；显式雇佣才创建角色 Bot |
| CORE-02 | 岗位与 Skill 绑定 | 双语角色；显式目录同步；无效/缺语言 Skill 可解释且不误导 |
| CORE-03 | 项目创建与上下文范围 | 默认或自选目录、语言、可选流程；显示文件清单；越界/隐藏/密钥/符号链接被排除 |
| CORE-04 | Readiness 与显式依赖补齐 | 缺 Bot/Skill/版本/格式能力时阻断；检查无雇佣副作用；用户选择后重试 |
| CORE-05 | 测试设计完整主流程 | 需求分析→策略/计划→测试用例→独立 AI 用例 Review→最终交付和追溯 |
| CORE-06 | Review、退回与返工 | 自动流转开关两态；逐步 Review；目标返工；二轮上限和旧尝试保留 |
| CORE-07 | 产物与格式 | 中文默认/英文只影响新产物；Markdown、CSV 与原生 XLSX；XLSX 缺能力时阻断 |
| CORE-08 | 恢复与质量状态 | 中断恢复不重复派发或覆盖；没有真实执行证据保持 `NOT_RUN` / `UNKNOWN` |

- [ ] **Step 1: 运行 E2E 环境 Spike**

验证 runner 能真实渲染 `client.js`、接收一个用户操作、访问隔离 Host 并检查持久化结果；实际 Desktop 再单独记录兼容性状态。

- [ ] **Step 2: 逐条实现 CORE-01 至 CORE-08**

每个场景有具名成功断言和与该流程有关的失败/阻断断言；CI 输出场景覆盖清单，缺少场景即 FAIL。

- [ ] **Step 3: 运行全部核心 E2E**

运行：`npm run test:e2e`
预期：8/8 核心旅程 PASS；任何 `NOT_RUN` 或被跳过的核心场景都不满足 100%。

### Task 5: 为每个非核心功能增加一成功与一反向用例

**Files:**
- Modify: `e2e/` 场景矩阵
- Create/Modify: 功能验收清单

**Interfaces:**
- Consumes: 经产品文档标注的 core/non-core 功能清单。
- Produces: 每个 non-core 功能映射一条 happy path 与一条 negative path；覆盖率表能发现未映射功能。

- [ ] **Step 1: 建立功能清单与场景 ID 映射**

按产品功能而非页面拆项；每个非核心功能登记一个正常操作和一个拒绝、失败或无效输入结果。

- [ ] **Step 2: 对每项非核心功能补两个场景**

验证数据保存/状态变化，以及对应反向路径的用户提示和无副作用。

- [ ] **Step 3: 验证清单覆盖**

运行：`npm run test:e2e`；未映射功能或缺少成功/反向场景时 FAIL。

### Task 6: 统一梳理项目文档和测试覆盖说明

**Files:**
- Review and reorganize: `README.md`、`README.zh-CN.md`、`AGENTS.md`
- Review and reorganize: 设计文档、产品文档、测试覆盖策略和全部过程计划

**Interfaces:**
- Produces: 单一权威产品需求/设计/测试策略入口；README 描述已实现能力；AGENTS 只包含稳定协作门禁；历史计划标注完成状态或归档。

- [ ] **Step 1: 清点文档并建立唯一事实来源映射**
- [ ] **Step 2: 合并重复设计、功能与测试覆盖门槛**
- [ ] **Step 3: 校对中英文项目文档一致性和中文过程文档**
- [ ] **Step 4: 运行文档链接、覆盖清单及格式检查**

---

## 当前基线与验收状态

- **PASS：** `npm test` 共 614 项通过。
- **FAIL：** C8 全量覆盖报告已配置 statements / lines / branches / functions 四项门禁；当前为 statements 93.60% / lines 93.60% / branches 78.81% / functions 85.94%，门禁按预期失败。
- **PASS：** 报告包含全部 40 个运行时源码文件；`client.js` 以具名 VM Script 执行并归属真实源码路径。
- **PASS：** C8 审计最初发现 4 项中危开发依赖漏洞；仅在 C8 的 `test-exclude` 子树固定使用官方修复版本后，`npm install` 报告 0 项漏洞。
- **NOT_RUN：** 仓库没有 E2E runner 或 `e2e/` 场景；没有达到任何核心旅程 E2E 覆盖标准。
- **NOT_RUN：** Desktop 真实安装/视觉验收受已结束的 Ego TaskSpace 限制，不能用新浏览器会话替代。

## 自审

- **要求覆盖：** 四项源码覆盖门槛、核心 E2E 全覆盖、每个非核心 happy/negative、coverage/E2E 缺失报告和后续文档重整均有独立任务。
- **E2E边界：** 组件树测试、Host 单元测试与真实浏览器 E2E 分开；Desktop 兼容性证据单独记录。
- **依赖顺序：** 覆盖率归属先正确，再补单元分支；产品运行时与项目功能完成后，才可完整执行核心 QA E2E；文档重整最后基于真实实现。
- **未决条件：** E2E runner 的 Desktop 集成能力必须由 Spike 验证；若环境无法启动 Harness UI，应明确标记 BLOCKED/NOT_RUN，不把模拟 Host 报作真实 Desktop 测试。
