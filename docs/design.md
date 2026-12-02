# 架构与交接设计

简体中文 | [English](design.en.md)

**状态：** Preview。本文描述当前仓库实现和数据交接边界；真实 Harness Desktop 集成仍为 `NOT_RUN`。

## 架构边界

DSH-QA Team 是 `dsh-bots` 的 Fork。它继续使用 Bots 的 Host 生命周期、配置存储、团队与 Bot 管理、Requests 看板、Ticket、会话和 Harness 工具能力。QA 功能作为同一插件内的模块加入；当前没有独立服务、数据库或单独安装的上游 `dsh-bots` 依赖。

```mermaid
flowchart LR
  User[用户] --> Client[现有 Bots 客户端与 Requests 看板]
  Client --> Routes[Host QA 路由]
  Routes --> Library[用户岗位与 Workflow 库]
  Routes --> Catalog[Skills 元数据目录]
  Routes --> Readiness[只读 Readiness]
  Routes --> Files[项目资料扫描与读取]
  Routes --> Runtime[Workflow Runtime]
  Runtime --> Tickets[现有 Bot Tickets 与会话]
  Tickets --> Bots[已雇佣的岗位 Bots / Harness Skills]
  Runtime --> Runs[项目内 Run 快照与产物索引]
  Bots --> Artifacts[Harness 文件能力生成的产物]
  Artifacts --> Runs
```

QA 面板出现在既有 Requests 看板和项目工作流区域。每个阶段分派给普通 Bot Ticket，Bot 回复仍在现有会话和 Ticket 里；团队聊天与岗位直接对话继续使用 Bots 原有交互。

## 模块与职责

| 模块 | 职责与边界 |
| --- | --- |
| `index.js` Host | 注册 `qa/catalog`、`qa/library`、`qa/teams/hire`、`qa/readiness`、`qa/runs`、`qa/project-files` 和 `projects/default-dir` 等路由；调用既有 Bot/Ticket/Session 能力。 |
| `lib/qa-catalog.mjs` | 仅在用户显式同步时读取固定来源的 Skill 元数据；缓存版本、语言、路径和哈希，不将 Skill 正文打包进插件。 |
| `lib/qa-library.mjs` | 保存用户级岗位与自制工作流；校验双语字段、Skill 引用、岗位分配、阶段顺序和逐步 Review 设置。 |
| `lib/qa-readiness.mjs` | 只读核对岗位、Bot、Skill 版本与语言、工作流成熟度和输出格式能力；不雇佣 Bot、不导入 Skill、不改项目。 |
| `lib/qa-project-files.mjs` | 在项目根目录内扫描和读取允许的资料；限制路径、文件类型、数量和体积，列出排除项。 |
| `lib/qa-run-state.mjs` | 以不可变快照管理状态迁移、报告契约、Review 证据哈希和最多两轮返工。 |
| `lib/qa-workflow-runtime.mjs` | 将工作流阶段转换为已有 Ticket；收集角色报告、索引产物并推进阶段，不创建或雇佣 Bot。 |
| `lib/qa-workflow-runs.mjs` 与 `lib/qa-artifacts.mjs` | 持久化项目内运行快照、输入来源摘要、产物索引和 Review 证据；校验产物路径及哈希。 |

## 任务交接

```mermaid
sequenceDiagram
  actor U as 用户
  participant C as Bots 客户端
  participant H as Host / Readiness
  participant R as QA Runtime
  participant T as 现有 Ticket 与 Bot
  participant M as 项目 Run Manifest
  U->>C: 选择项目与 Workflow，刷新 Readiness
  C->>H: 读取项目、岗位、Skills 与 Host 能力
  H-->>C: 缺项、警告与可运行状态（只读）
  U->>C: 显式启动运行
  C->>R: 创建运行快照与阶段任务
  R->>M: 保存 Workflow、角色、Skill、语言、格式和输入摘要
  R->>T: 通过既有 Ticket 分派当前阶段
  T-->>R: 返回结构化角色报告和产物声明
  R->>M: 校验报告与文件、写入产物索引
  R-->>C: 等待 Review 或推进下一阶段
  U->>C: 通过或指定返工岗位退回
  C->>R: 提交 Review 决策
  R->>M: 固化报告/产物哈希和审批记录
```

一次运行在分派前固定工作流、岗位、Skill 版本、项目语言、输出格式、项目资料哈希和 Host 能力快照。后续更改项目设置只影响新运行。Ticket 只能报告其当前阶段、岗位和尝试编号下的结果；报告契约验证失败时不会推进阶段。

Review 针对报告哈希和产物哈希快照。若证据发生变化，必须重新审查。Review 退回可指定返工岗位，原尝试与报告保留；允许两轮退回，超过限制后运行进入 `BLOCKED`。关闭自动流转时，每阶段完成都进入 `WAITING_REVIEW`；预置流程默认开启自动流转，但其阶段 Review 配置仍生效。

## 数据与文件位置

| 数据 | 位置 / 所有者 | 生命周期 |
| --- | --- | --- |
| 已雇佣 Bots、Tickets、Teams 和项目列表 | DeepSeek Harness 当前用户配置，由继承的 Bots Host 能力管理 | 与普通 Bots 工作区一致；QA 不复制这套主数据。 |
| Skill 目录缓存 | 用户缓存目录中的 `qa-skills-catalog.json` | 用户显式同步后更新；包含元数据，不包含 Skill 正文。 |
| 用户岗位与自制 Workflow | 用户缓存目录中的 `qa-library.json` | 多项目复用；项目可通过独立覆盖配置调整。 |
| 项目工作目录 | 默认 `~/Documents/DSH-QA-Team/<PROJECT_KEY>`，新建时可修改 | 由用户选定；项目资料与交付文件保存在该目录。 |
| 运行快照与产物索引 | `<project>/.ai-qa/runs/<run-id>/manifest.json` | 每次运行独立；已完成与旧尝试不会被新运行覆盖。 |
| 实际交付文件 | `<project>/.ai-qa/runs/<run-id>/` 内的相对路径 | 由选定 Skill 或 Harness 文件能力创建；插件登记和校验，不实现文档/表格内容生成。 |

`manifest.json` 同时持有运行快照和产物索引。Run ID 与项目目录绑定，路径解析会拒绝越界路径、符号链接及非普通文件。启动时将中断中的活动阶段标记为 `BLOCKED`，不会自动重放 Ticket。

## 项目资料与产物安全

- 文件发现限定在用户选定项目根目录内；跳过隐藏文件、密钥文件、符号链接、`.git`、依赖/构建/缓存目录和 `.ai-qa` 生成目录。
- Office 文件只被列为可委派输入；由有授权的 Skill 或 Harness 能力读取，插件不自行解析 Office 内容。
- 运行输入记录相对路径和 SHA-256。结构化报告中的来源引用必须匹配该运行中的输入或已登记产物哈希。
- Markdown、CSV 与 XLSX 文件由 Skill/Harness 创建。XLSX Readiness 同时要求原生工作簿创建和验证能力，产物声明还需提供成功验证结果；插件不引入 ExcelJS 或本地 XLSX 读写器。
- UI 自动化/API 自动化等实际测试执行尚不在首版交付范围；缺少真实执行证据时运行的 `executionStatus` 保持 `UNKNOWN`。

## 语言、流程与许可边界

- 界面语言可切换中英文；新项目及新运行默认中文。语言只影响之后新启动的运行，已有运行快照不变。
- 岗位和 Workflow 的名称、描述为双语字段。某语言 Skill 缺失时保留可用版本并展示警告，不静默切换或伪造同步。
- 自制岗位和流程保存在用户级库中；项目级覆盖用于对单个项目复制和调整，不反向修改用户库。
- 插件代码采用仓库 MIT 许可；Skill 上游 `awesome-qa-skills` 的许可独立声明。同步目录、导入行为和对外分发不能改变 Skill 原始许可边界。

## 当前验证边界

Playwright E2E 使用隔离 Host 适配器和模拟 Bot/文件能力，但执行真实客户端、运行时、项目文件与 Manifest 逻辑。它不验证真实 DeepSeek Harness Desktop、在线 GitHub Skill 同步、生产 Bot/Skill 对话、真实 Office 文件读取或原生 XLSX 工作簿有效性；这些项目均为 `NOT_RUN`。详见[测试覆盖说明](TEST_COVERAGE.md)。
