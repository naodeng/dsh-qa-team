# 测试覆盖与验证记录

简体中文 | [English](TEST_COVERAGE.en.md)

**状态：** 当前实现的测试策略和证据清单。执行结果以最近一次实际运行记录为准；历史计划中的数字不是当前结果。

## 门禁和范围

- `npm run test:coverage` 覆盖整个运行时代码库：`index.js`、`client.js` 和 `lib/**/*.mjs`。
- 语句、行、分支、函数覆盖率门槛均为**全仓库聚合 85%**。该门槛不是每个文件各自 85%。
- `scripts/check-coverage-scope.mjs` 会核实报告包含所有运行时代码文件；当前清单共 45 个文件。
- Playwright 测试通过 `npm run test:e2e` 运行。`e2e/coverage-matrix.json` 和检查脚本要求 8 个核心旅程及 5 个非核心功能的成功/反向路径都映射到 E2E 标题。
- E2E 的功能实现覆盖不等于真实 Desktop、在线服务或模型/Skill 执行集成验证。

## 核心 E2E 旅程

| ID | 验收旅程 | E2E 对照 |
| --- | --- | --- |
| CORE-01 | 保存团队草稿不雇佣；明确雇佣后创建岗位 Bot；失败时不留下半成品 | `CORE-01 draft is persisted without hiring; explicit hire creates the selected bots`；`CORE-01 failed hiring leaves the roster empty and reports the Host error` |
| CORE-02 | 双语岗位绑定已同步 Skill；缺少英文变体时展示提示并保留可用版本 | `CORE-02 custom bilingual role requires explicit catalog sync and binds a Skill`；`CORE-02 a missing English Skill is disclosed and the available version stays pinned` |
| CORE-03 | 在看板创建项目不会隐式雇佣；无效项目目录会提示且不保存 | `CORE-03 project can be created from the board without implicitly hiring a team`；`CORE-03 an invalid project folder shows the Host validation and saves nothing` |
| CORE-04 | 角色 Bot 或 Skill 未准备好时阻断运行，不自动补建 Bot | `CORE-04 project readiness blocks a run until the selected role Bot and Skill are available` |
| CORE-05 | 读取项目内资料、经由现有 Ticket 执行阶段、等待 Review 并持久化审批；端到端完成五阶段并产出指定格式 | `CORE-05/06 project run reads scoped files, uses Bot Tickets, pauses for Review and persists the approval`；`CORE-05/07 full five-stage flow preserves language and formats on new artifacts` |
| CORE-06 | 阶段顺序和 Review 选项持久化；关闭自动流转后逐阶段审批；指定返工并限制退回次数 | `CORE-06 reordered workflow stages and manual review choices persist with the team draft`；`CORE-06 disabled auto flow requires review, targets rework and blocks after two returns`；`CORE-06 manual mode waits for review after every supported workflow stage` |
| CORE-07 | 项目语言与 Markdown/CSV/XLSX 格式固化到新运行；无原生 XLSX 创建/验证能力时 Readiness 阻断 | `CORE-05/07 full five-stage flow preserves language and formats on new artifacts`；`CORE-07 XLSX readiness blocks a run until native creation and validation are available` |
| CORE-08 | Host 重启恢复时阻断活动运行，不重放 Ticket，并保留已经完成的阶段报告 | `CORE-08 restarting an active run blocks it without replaying tickets or changing execution status` |

另有 `LOCALE-01 team builder labels and saved team names follow the English locale` 验证客户端切换英文时岗位构建器标签和团队名称。

## 非核心功能的成功与反向路径

| 功能 | 成功路径 | 反向路径 |
| --- | --- | --- |
| 团队草稿与明确雇佣 | `CORE-01 draft is persisted without hiring; explicit hire creates the selected bots` | `CORE-01 failed hiring leaves the roster empty and reports the Host error` |
| 双语岗位与 Skill 绑定 | `CORE-02 custom bilingual role requires explicit catalog sync and binds a Skill` | `CORE-02 a missing English Skill is disclosed and the available version stays pinned` |
| 项目目录与上下文边界 | `CORE-03 project can be created from the board without implicitly hiring a team` | `CORE-03 an invalid project folder shows the Host validation and saves nothing` |
| Review 与返工边界 | `CORE-05/06 project run reads scoped files, uses Bot Tickets, pauses for Review and persists the approval` | `CORE-06 disabled auto flow requires review, targets rework and blocks after two returns` |
| 输出格式能力 | `CORE-05/07 full five-stage flow preserves language and formats on new artifacts` | `CORE-07 XLSX readiness blocks a run until native creation and validation are available` |

## 执行结果记录

最近一次本地运行结果：

| 检查 | 结果 | 范围 / 说明 |
| --- | --- | --- |
| `npm run test:coverage` | `PASS` · 1,152/1,152 单元测试 · 语句 99.49%、行 99.49%、分支 91.31%、函数 99.39% | 全仓库聚合；85% 门槛通过，覆盖报告包含全部 45 个运行时代码文件。单文件可以低于 85%。 |
| `npm run test:e2e` | `PASS` · 15/15 | Playwright 浏览器套件；运行前检查确认 8/8 核心旅程和 5/5 非核心成功/反向路径均已映射。 |
| `git diff --check` | `PASS` | 未发现空白错误。 |
| `node --check` | `PASS` | 分别检查 `index.js`、`client.js` 和 `e2e/qa-team.spec.mjs`。 |
| DeepSeek Harness Desktop 安装/使用 | `NOT_RUN` | 尚无真实 Desktop 视觉与交互验收。 |
| GitHub 在线 Skill 目录同步 | `NOT_RUN` | E2E 使用隔离适配器，不请求真实仓库。 |
| 真实 Bot / Skill 运行 | `NOT_RUN` | E2E 使用模拟 worker。 |
| 原生 XLSX 创建与工作簿有效性 | `NOT_RUN` | E2E 的 XLSX 文件和能力声明为模拟数据，不构成真实工作簿有效性证据。 |

## 如何复核

```sh
npm run test:coverage
npm run test:e2e
git diff --check
```

覆盖报告在 `coverage/` 生成；`coverage/` 是运行产物，不是人工编辑的门禁清单。产品与架构边界见[产品说明](product.md)和[设计文档](design.md)。
