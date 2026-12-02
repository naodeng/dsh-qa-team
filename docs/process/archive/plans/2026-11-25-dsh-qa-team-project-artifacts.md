# DSH-QA Team 项目资料与成果归档 Implementation Plan

> **For agentic workers:** 使用 superpowers:executing-plans 按任务实施；任务用复选框跟踪。实施前核对当前 develop 工作区差异。

**Goal:** 每个 QA 项目有安全可控的输入资料范围和独立产物目录，报告可追溯到来源文件、Skill 版本与格式。

**Architecture:** 复用现有 Project 与 Harness workspace。插件只扫描/读取有界文本资料、传递表格文件引用并登记产物；实际 Office 文件解析与 Markdown/CSV/XLSX 内容生成交给选定 QA Skill 和 Harness 已授权能力。

**Tech Stack:** Node.js ESM、node:fs、node:crypto、内置 node:test；不添加 ExcelJS 或其他格式化库。

**Spec:** docs/process/archive/specs/2026-11-25-dsh-qa-team-product-design.md

## Global Constraints

- 新项目默认目录为 ~/Documents/DSH-QA-Team/<project-key>；用户可在创建时选择其他路径。
- 项目目录已有内容一律保留；移除项目记录不删除项目文件。
- 扫描不跟随符号链接、不越过项目根目录；排除隐藏目录、.git、凭据、缓存、依赖目录和 .ai-qa。
- 首版文本格式为 Markdown、TXT、CSV、JSON、YAML；DOCX、PDF、XLSX 交给已雇佣岗位 Skill 或 Harness Office Skill/工具读取。其他格式清楚列为未读取。
- 最多扫描 200 个文件；文本资料最多 256 KiB/文件、5 MiB 合计；交给 Office Skill 的文件最多 10 MiB/文件、20 MiB 合计。超限列出原因，不截断后冒充完整读取。
- 用户选择 Markdown、CSV 或原生 .xlsx；岗位 Skill 或 Harness Office 能力生成文件并返回格式验证结果，插件校验能力结果、位置/存在性并登记哈希、格式和来源。
- 输出统一放在 .ai-qa/runs/<run-id>/，不覆盖旧 Run。
- Harness 不提供请求格式所需的工具/Skill 时阻断，不自动降级到其他格式。

## Review Focus

1. ../、绝对路径或编码路径越界：拒绝读取/写入；Task 1 的 test_project_paths_cannot_escape_root。
2. 符号链接指向根外文件：不跟随并报告原因；Task 1 的 test_scan_skips_symlinks。
3. 隐藏目录、.git、密钥文件：不进入输入清单；Task 1 的 test_scan_excludes_hidden_git_and_secrets。
4. 单文件/总量/文件数超限：不静默截断；Task 1 的 test_scan_reports_limits_without_partial_claim。
5. 文件或格式能力缺失、验证失败、重复产物路径：阻断或保留旧文件，不静默覆盖；Task 3 的 test_artifact_requires_format_validation_and_never_overwrites。

---

### Task 1: 实现项目输入扫描与文本资料读取

**Files:**
- Create: lib/qa-project-files.mjs
- Test: test/qa-project-files.test.mjs

**Interfaces:**
- Produces: scanProjectFiles(projectDir, { maxFiles:200, maxTextFileBytes:262144, maxTextTotalBytes:5242880, maxOfficeFileBytes:10485760, maxOfficeTotalBytes:20971520 }) -> { readable, delegated, skipped }；readProjectText(projectDir, relativePaths) -> { files:[{path,sha256,bytes,text}], skipped }。
- delegated 中列出 DOCX/PDF/XLSX 文件路径、大小和哈希，交给岗位 Skill 或 Harness Office 能力读取；插件不解码。

- [ ] **Step 1: 写边界与限额测试**

在 test/qa-project-files.test.mjs 覆盖 Review Focus 前四项，并验证 Markdown、CSV、JSON、YAML 文本内容及 DOCX/PDF/XLSX 委托项被正确分类、限额生效。

- [ ] **Step 2: 运行定向测试确认失败**

运行：node --test test/qa-project-files.test.mjs
预期：模块缺失导致 FAIL。

- [ ] **Step 3: 实现扫描与一次性边界校验**

用 lstat 排除符号链接；校验归一化相对路径及读取后的真实路径留在项目根目录；按固定排除目录和上限返回完整的跳过原因。

- [ ] **Step 4: 运行定向测试**

运行：node --test test/qa-project-files.test.mjs
预期：越界文件不读取，超限文件不计入已读取清单。

### Task 2: 扩展 Project 元数据和新建目录行为

**Files:**
- Modify: lib/projects.mjs、index.js
- Modify: test/projects.test.mjs、test/host.test.mjs

**Interfaces:**
- Project 新字段：language:'zh'|'en'、defaultOutputFormat:'markdown'|'csv'|'xlsx'、workflowIds:string[]、roleOverrides:Record<roleId,RoleSnapshot>。roleOverrides 保存仅对本项目生效的岗位副本。
- projectDefaultDir(home, key) -> absolutePath；projects.create({ name, dir, language, defaultOutputFormat, workflowIds, roleOverrides }) 保留旧数据默认值。

- [ ] **Step 1: 写项目兼容与目录测试**

测试旧 projects.json 读取默认中文；新建项目使用可改默认路径；已有目录文件保持原哈希；项目岗位覆盖只改本项目；项目删除记录时不得删除目录。

- [ ] **Step 2: 运行项目与 Host 定向测试确认失败**

运行：node --test test/projects.test.mjs test/host.test.mjs
预期：旧结构测试保持通过，新字段/默认目录断言失败。

- [ ] **Step 3: 扩展规范化和保存路由**

在 lib/projects.mjs 校验字段枚举；目录不存在时只创建项目路径，不清理/覆盖已有内容；保留现有项目删除不删文件行为。

- [ ] **Step 4: 运行项目与 Host 定向测试**

运行：node --test test/projects.test.mjs test/host.test.mjs
预期：历史项目可读取，新字段可持久化，目录内容不变。

### Task 3: 实现 Run 产物索引和格式能力门禁

**Files:**
- Create: lib/qa-artifacts.mjs
- Test: test/qa-artifacts.test.mjs

**Interfaces:**
- Produces: createArtifactIndex(projectDir, { hostCapabilities })、recordArtifact({ runId, stageId, roleId, path, requestedFormat, skillSnapshot, sourcePaths, qualityStatus, formatValidation })；formatValidation 至少含 status、validator 和 checkedAt。
- 输出格式来自该岗位 Skill 的提示要求；Bot 在 Harness workspace 中由选定 Skill 及其授权工具生成 Markdown/CSV/XLSX。请求 .xlsx 时，写入能力或 Harness Office 能力须返回真实工作簿的格式验证结果；插件检查验证状态、扩展名、文件路径、非空状态和哈希，再写入该 Run 的 manifest，不自行解析工作簿。

- [ ] **Step 1: 写格式能力、越界和覆盖测试**

覆盖请求 .xlsx 但 Host/Skill 缺少创建或验证能力时拒绝、验证器报告伪装为 .xlsx 的 TSV 时拒绝、验证状态缺失/失败时拒绝、错误扩展名拒绝、Run 路径外文件拒绝、重复目标文件不覆盖、格式与验证元数据进入 manifest。

- [ ] **Step 2: 运行定向测试确认失败**

运行：node --test test/qa-artifacts.test.mjs
预期：模块缺失导致 FAIL。

- [ ] **Step 3: 实现只登记、不生成文件的归档层**

派发前创建当前项目 .ai-qa/runs/<run-id>/ 并要求岗位 Skill 将产物写入该目录；记录 requestedFormat、来源哈希、Skill/commit、角色/阶段、产物 SHA-256、质量状态和 formatValidation。原生 XLSX 由具备创建与验证能力的 Harness Office 工具或所选 QA Skill 随附工具负责；插件不自带格式引擎或解析器，只接受其验证结果，验证失败或缺失时不交付。

- [ ] **Step 4: 运行定向测试**

运行：node --test test/qa-artifacts.test.mjs
预期：无依赖生成器；产物缺失、格式不匹配或 Host 能力缺失时保持 BLOCKED。

---

## 自审

- **覆盖：** 项目语言/格式、默认目录、边界扫描、Excel 委托读取、Run 产物路径、来源哈希和不覆盖旧成果均有任务。
- **安全：** 文件数据是不可信输入；生成目录永不作为后续输入；拒绝越界路径及 symlink。
- **格式实现：** 本计划明确不写 XLSX/CSV 序列化器或解析器；Harness/Skill 文件能力负责内容生成与格式验证，插件仅记录结果。
- **依赖：** 运行时 API 由下一个计划读取这里定义的扫描和归档接口。
