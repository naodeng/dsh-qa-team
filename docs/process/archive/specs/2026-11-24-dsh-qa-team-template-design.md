# DSH-QA Team 模板接入设计

**状态：** 两轮自审通过；按用户指示进入实施。
**日期：** 2026-11-24
**目标仓库：** `naodeng/dsh-qa-team`，当前基线 `dsh-bots` 0.17.4。

## 意图

把 QA Team 角色与岗位 Skills 接入用户的 Fork，让 DeepSeek Harness 用户安装插件后能在团队模板中找到并雇用 QA 团队。Bots 的会话、任务、权限和界面继续由 Fork 现有实现提供。

## 用户确认的产品行为

- **新安装和插件启用时没有任何 bot。** 不自动创建 QA 成员，也不自动创建 Atlas 调度员。
- QA Team 模板显示在团队模板列表中；只有用户明确点击“雇佣”后，才创建团队成员并导入岗位 Skills。
- 各岗位 bot 配置自己的 Skills；雇佣时根据当前界面语言选用中文或英文版本。
- QA 模板包含六个岗位。若用户雇佣时仍没有调度员，上游雇佣流程会随这次明确操作创建通用 Atlas；Atlas 不属于六个 QA 专家，也不绑定 QA 岗位 Skills。
- 首轮只新增 QA 模板，暂时保留 Fork 中原有的通用团队模板。
- 升级已有 profile 时保留现存 bots 和数据；本次不自动删除已存在的 Atlas。

## 目标与非目标

**目标**

- 将包身份改为 `dsh-qa-team`，界面品牌为 `DSH-QA Team`，repository/homepage/bugs 指向 `naodeng/dsh-qa-team`。版本暂留 0.17.4 作为当前上游基线；正式发布前再确定版本序列和注册表包名可用性。
- 移除首次启动自动播种 Atlas 的行为；`apply()` 在空 profile 上不创建 bot 或写入 seed marker。保留雇佣团队时“无调度员则创建 Atlas”的已有逻辑。
- 在 `lib/teams.mjs` 增加双语 `qa-full` 团队模板，稳定 handles 为 `qa-lead`、`qa-requirement`、`qa-designer`、`qa-automation`、`qa-reviewer`、`qa-release`。
- 每个岗位配置三个已有 QA Skill；从 `awesome-qa-skills` 固定提交 `8ba5194e1c9ea3449c067503aaf73871852a81ba` 按语言导入。保留来源路径、哈希清单和来源许可证信息；用户已授权本项目使用其 Skills。
- 更新中英文 README 和变更记录，说明安装、手动雇佣、联网导入、角色职责、原版 Bots 与 Fork 的互斥关系，以及 GitHub 安装的更新方式。
- 以 0.17.4 为基础做局部移植，不覆盖 `index.js` 等文件中的上游新增行为。

**非目标**

- 插件启用时自动雇佣或预建 bot。
- 删除升级用户已经拥有的 bots、Atlas 或其个人数据。
- 本阶段新增 QA 证据存储、质量审批 UI、执行报告 UI 或新的任务运行时。
- 将 `awesome-qa-skills` 内容整库 vendoring 进发布包，或修改该来源仓库。
- 改动上游通用权限、任务恢复、会话、看板语义；本阶段不发布 npm 包、不推送远端。
- 修改上游共享更新提示器。当前提示器只查询 `@kadaliao/dsh-*` 注册表包；Git/GitHub 安装不由它检查。注册表发布及自动更新适配留到后续发行设计。

## 实现方式与取舍

1. **A — 将经 Spike 验证的 QA 模板接入 Fork（用户选择）。** 在 0.17.4 上迁移团队定义与按语言导入逻辑；复用当前 Bots 的雇佣入口，并把默认 Atlas 创建延迟到显式雇佣。改动范围可控，同时满足零 bot 默认行为。
2. **B — 插件启用时自动创建 QA bots。** 无需用户点击雇佣，但会在插件生命周期中写入持久 bot/Skill 数据，需额外处理重复启用、已有团队、卸载和恢复；与用户确认的行为不符。

选择 A 的原因：安装后无任何 bot；用户明确雇佣后才创建六个 QA 角色，并按需创建调度员及导入 Skills。

## 约束与重要适配

- 实际 Fork 为 0.17.4；临时 Spike 基于 0.17.3。只提取 QA 相关变更；保留 0.17.4 对消息图片、Thread 路由等上游行为。
- 移除 `apply()` 的首次运行 dispatcher seed；保持 `hireTeam()` 中无 dispatcher 时创建 Atlas 的行为。已有 profile 的 bot 数据不变。
- 原 Cordis 插件 id `bots` 和 `/__dsh_bots` 路由作为 Fork 替代版保留，同一个 profile 不应同时启用原版 `@kadaliao/dsh-bots`。
- Skills 在雇佣时导入到 Bots 的本地缓存，需要访问固定 GitHub commit；离线与导入失败时沿用现有 skip 报告机制，不将未导入 Skills 声称为已安装。
- `client.js`、bundle patch 和 `package.json` 的插件身份必须一致；GitHub 安装的 Fork 不承诺上游 `@kadaliao/dsh-*` 注册表更新卡片会自动识别。
- 零 bot 时复用客户端现有团队空状态/模板引导；不新增 QA 专用 UI。

## 验收标准

- 新 profile 安装并启用 `dsh-qa-team` 后 `store.list()` 为空，且没有创建默认 Atlas 或 seed marker；团队列表能看到双语 `qa-full` 模板。
- 用户明确雇佣后，生成六个稳定 QA handles；若之前没有 dispatcher，才在该次操作中创建 Atlas；已有 dispatcher 时复用它。
- 每个 QA bot 仅绑定其岗位 Skills，语言版本与界面一致；重复雇佣不复制成员，导入失败出现在 `skipped`。
- Skills 来源固定到指定提交，清单含中英文路径及内容哈希；真实导入结果可追溯。
- 升级已有 profile 不删除既存 bots 和用户数据；原有任务、路由、恢复、图片消息等 0.17.4 行为未被覆盖或回退。
- `package.json`、Cordis bundle patch 与 client 插件 ID 一致；中英文 README、包名和仓库链接一致；`LICENSE` 仍保留上游 MIT，Skill 来源许可证不被重写。
- 现有 Node 测试、打包清单检查和隔离 CLI Host 最小检查通过；真实 Desktop GUI 与完整 E2E 单独记录，不混作本地检查结果。

## 两轮自审记录

1. **产品意图与范围：PASS。** 按用户最新说明明确新安装零 bot、显式雇佣后按岗位/语言创建 Skills；保留升级数据，并仅在雇佣时按需创建 Atlas。
2. **当前 Fork 兼容与发行边界：PASS。** 基线为 0.17.4；首次播种逻辑需要删除，雇佣时创建 dispatcher 的逻辑可复用。客户端已有零 bot 团队引导页。更新提示器不处理 Git/GitHub 安装，此限制已写入范围和文档验收。
