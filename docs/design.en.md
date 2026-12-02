# Architecture and Handoff Design

[简体中文](design.md) | English

**Status:** Preview. This document describes the implementation and data boundaries in this repository. Real Harness Desktop integration is `NOT_RUN`.

## Architecture boundary

DSH-QA Team is a fork of `dsh-bots`. It continues to use the Bots Host lifecycle, configuration storage, team and Bot management, Requests board, Tickets, conversations and Harness tool capabilities. QA modules live in the same plugin. There is no separate service, database or separately installed upstream `dsh-bots` dependency.

```mermaid
flowchart LR
  User[User] --> Client[Existing Bots client and Requests board]
  Client --> Routes[Host QA routes]
  Routes --> Library[User role and workflow library]
  Routes --> Catalog[Skill metadata catalog]
  Routes --> Readiness[Read-only readiness]
  Routes --> Files[Project file scan and read]
  Routes --> Runtime[Workflow runtime]
  Runtime --> Tickets[Existing Bot Tickets and conversations]
  Tickets --> Bots[Hired role Bots / Harness Skills]
  Runtime --> Runs[Project Run snapshots and artifact index]
  Bots --> Artifacts[Artifacts created through Harness file capabilities]
  Artifacts --> Runs
```

The QA panel appears in the existing Requests board and project workflow area. Each stage is dispatched as an ordinary Bot Ticket; Bot replies remain in existing conversations and Tickets. Team chat and direct role conversations keep the original Bots interaction.

## Modules and responsibilities

| Module | Responsibility and boundary |
| --- | --- |
| `index.js` Host | Registers routes such as `qa/catalog`, `qa/library`, `qa/teams/hire`, `qa/readiness`, `qa/runs`, `qa/project-files` and `projects/default-dir`; calls existing Bot, Ticket and Session capabilities. |
| `lib/qa-catalog.mjs` | Reads pinned Skill metadata only after explicit user sync; caches versions, languages, paths and hashes, not Skill bodies. |
| `lib/qa-library.mjs` | Stores user roles and custom workflows; validates bilingual fields, Skill references, role assignments, stage order and review settings. |
| `lib/qa-readiness.mjs` | Read-only checks for roles, Bots, Skill versions and languages, workflow maturity and output capabilities. It does not hire Bots, import Skills or edit projects. |
| `lib/qa-project-files.mjs` | Scans and reads allowed project inputs inside the project root, with path, type, count and size limits, and reports exclusions. |
| `lib/qa-run-state.mjs` | Manages immutable snapshots, state transitions, report contracts, review evidence hashes and at most two returns. |
| `lib/qa-workflow-runtime.mjs` | Turns workflow stages into existing Tickets, collects role reports, indexes artifacts and advances stages; it does not create or hire Bots. |
| `lib/qa-workflow-runs.mjs` and `lib/qa-artifacts.mjs` | Persist project run snapshots, input references, artifact index and review evidence; validate artifact paths and hashes. |

## Work handoff

```mermaid
sequenceDiagram
  actor U as User
  participant C as Bots client
  participant H as Host / Readiness
  participant R as QA runtime
  participant T as Existing Ticket and Bot
  participant M as Project Run manifest
  U->>C: Select project and workflow; refresh readiness
  C->>H: Read project, roles, Skills and Host capabilities
  H-->>C: Missing items, warnings and readiness (read-only)
  U->>C: Explicitly start a run
  C->>R: Create run snapshot and stage tasks
  R->>M: Save workflow, roles, Skills, language, format and input references
  R->>T: Dispatch current stage through an existing Ticket
  T-->>R: Return structured role report and artifact declarations
  R->>M: Validate report and files; write artifact index
  R-->>C: Wait for review or advance to next stage
  U->>C: Approve or return to selected roles
  C->>R: Submit review decision
  R->>M: Record report/artifact hashes and review
```

Before dispatch, a run fixes its workflow, roles, Skill versions, project language, output format, project input hashes and Host capability snapshot. Later project setting changes affect new runs only. A Ticket may report only for its assigned stage, role and attempt; an invalid report contract cannot advance the workflow.

Review is bound to report and artifact hash snapshots. Changed evidence requires a new review. A return can target selected roles; earlier attempts and reports remain. Two returns are allowed; a further return marks the run `BLOCKED`. Turning automatic flow off sends every completed stage to `WAITING_REVIEW`. Presets default to automatic flow, while their explicit stage review settings still apply.

## Data and file locations

| Data | Location / owner | Lifecycle |
| --- | --- | --- |
| Hired Bots, Tickets, Teams and project list | Current DeepSeek Harness user profile, managed by inherited Bots Host capabilities | Same as a normal Bots workspace; QA does not copy this primary data. |
| Skill catalog cache | `qa-skills-catalog.json` in the user cache directory | Updated after explicit user sync; metadata only. |
| User roles and custom workflows | `qa-library.json` in the user cache directory | Reused across projects; project overrides can make local adjustments. |
| Project workspace | Default `~/Documents/DSH-QA-Team/<PROJECT_KEY>`, editable at creation | Chosen by the user; project inputs and deliverables live here. |
| Run snapshot and artifact index | `<project>/.ai-qa/runs/<run-id>/manifest.json` | Separate per run; new runs do not overwrite completed runs or earlier attempts. |
| Deliverable files | Relative paths under `<project>/.ai-qa/runs/<run-id>/` | Created by the selected Skill or Harness file capability; the plugin indexes and validates them, but does not generate document or spreadsheet content. |

`manifest.json` holds both the run snapshot and artifact index. Run IDs are scoped to a project. Path handling rejects traversal, symlinks and non-regular files. On startup, an interrupted active stage becomes `BLOCKED`; Tickets are never replayed automatically.

## Project input and artifact safety

- File discovery stays inside the selected project root and skips hidden files, secret files, symlinks, `.git`, dependency/build/cache folders and generated `.ai-qa` data.
- Office files are listed as delegated inputs. An authorized Skill or Harness capability reads them; the plugin does not parse Office documents itself.
- Run inputs record relative paths and SHA-256 hashes. Source references in structured reports must match an input or indexed artifact in that run.
- Skills/Harness create Markdown, CSV and XLSX files. XLSX readiness requires both native workbook creation and validation; an artifact declaration must also include successful validation. The plugin does not add ExcelJS or a local XLSX reader/writer.
- Actual UI/API automation is outside the first delivery. Without real execution evidence, `executionStatus` remains `UNKNOWN`.

## Language, workflow and licensing boundaries

- The interface can switch between Chinese and English. New projects and runs default to Chinese. Language changes affect future runs only; existing snapshots stay unchanged.
- Role and workflow names and descriptions are bilingual. If a Skill variant is missing for the selected language, the available version is retained and a warning is shown; the system does not silently claim a sync.
- Custom roles and workflows live in the user library. Project overrides support project-specific copies without modifying that library.
- Plugin code uses the repository's MIT license; Skills from `awesome-qa-skills` have a separate declared license. Catalog sync, import behavior and redistribution do not change the Skills' source license.

## Verification boundary

Playwright E2E uses an isolated Host adapter with simulated Bot and file capabilities, while exercising the real client, runtime, project file and manifest logic. It does not verify real DeepSeek Harness Desktop, online GitHub Skill sync, production Bot/Skill conversations, real Office reads or native XLSX workbook validity. These remain `NOT_RUN`. See the [test coverage record](TEST_COVERAGE.en.md).
