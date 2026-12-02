# Product

[简体中文](product.md) | English

**Status:** Preview. Product flows and an isolated Host E2E adapter are implemented; real Harness Desktop use, live Skill sync and real Bot execution remain unverified.

## Product goal

DSH-QA Team is a fork of dsh-bots. It keeps Bots chat, teams, the task board and Ticket interactions, and adds a QA role library, project context and reviewable workflows on top.

The first workflow covers requirements analysis, gap and completeness analysis, test strategy and plan, test cases, independent AI case review, and final test case delivery. Actual UI automation, API automation and exploratory testing are later work.

Users interact with the team through the Bots panel and its existing Requests board. QA workflows organize project work; each stage still runs through an existing Bot Ticket and conversation.

## Teams, roles and Skills

- A fresh installation starts with no Bots. Browsing, editing or saving a team draft does not hire members.
- Users select roles from the bilingual library, map Skills and assemble teams. Bots are created or updated only after an explicit hire.
- Role names, descriptions and UI follow the interface language. If a Skill is unavailable in the requested language, the UI warns the user and retains an available version.
- Preset teams are shortcuts. User roles and teams can be saved in the user library and reused across projects.
- Skill catalog sync is explicit. Its cache stores metadata, versions, languages and hashes; Skill bodies are not bundled with the plugin.

The Skill source is naodeng/awesome-qa-skills at pinned commit 8ba5194e1c9ea3449c067503aaf73871852a81ba. Plugin code is MIT; the Skill source declares PolyForm Noncommercial 1.0.0. Their licensing and distribution boundaries are handled separately.

## Workflows

Presets cover sprint, release and hotfix testing. Source maturity remains visible: Sprint and Release are UNASSESSED; Hotfix follows the Release path and is marked EXPERIMENTAL. All presets are available as Preview.

The first runnable stages are:

1. Requirements analysis
2. Test strategy and plan
3. Test cases
4. Independent AI case review
5. Final delivery

Custom workflows live in the user library and can change stage order, role assignments and per-stage review settings. Automatic flow is on by default; turning it off pauses after every stage for human review. Human approval does not replace the independent AI case review or Harness tool permission approval.

Readiness performs read-only checks for roles, Bots, Skill versions, language variants and output format capabilities. Missing items block a run with an explanation. Readiness does not hire Bots, import Skills or edit a project.

Review can approve a run or return work to selected roles. Up to two returns are allowed; earlier attempts and reports are retained. A third return marks the run BLOCKED.

## Projects and artifacts

When creating a project, users enter a name. The default folder is under Documents/DSH-QA-Team/project-key; users can edit the path before saving. Workflow selection is optional. Project language defaults to Chinese and output format defaults to Markdown; users can choose English, CSV or XLSX. Language changes affect future runs only.

Each run stores its own snapshot: workflow, roles, Skill versions, project language and format, input hashes, stage reports, review records and artifact index. Outputs are stored under .ai-qa/runs/run-id/ in the project folder and do not overwrite earlier runs.

Input scanning stays inside the project folder and shows readable files, Office files delegated to Skills and excluded paths. Hidden files, secrets, symlinks, dependency/cache folders and the generated .ai-qa folder are skipped. Office content is read by an authorized Skill or Harness capability; the plugin does not parse it.

The selected Skill or Harness file capability creates deliverables. The plugin records file paths, source hashes, Skill snapshots, quality status and format validation; it does not bundle ExcelJS, an XLSX writer or parser. XLSX requires both native workbook creation and validation capabilities. A run is blocked if either is missing.

## Quality status and current limits

The first release delivers test design; it does not execute real UI, API or exploratory tests. Without execution evidence, execution status remains UNKNOWN and execution evidence remains NOT_RUN. Completing test design or approving a review does not mean tests passed, the release is ready or a Go/No-Go decision was made.

Browser E2E uses an isolated Host adapter with simulated Bots and file capabilities. It checks client actions, state transitions, file lists and persistence contracts. It does not prove Harness Desktop compatibility, live GitHub catalog sync, real Bot/Skill execution or that a native XLSX workbook is valid. Those checks are currently NOT_RUN.

See the [architecture design](design.en.md) and [test coverage record](TEST_COVERAGE.md).
