# Test Coverage and Verification Record

[简体中文](TEST_COVERAGE.md) | English

**Status:** Strategy and evidence checklist for the current implementation. Results must reflect the latest actual run; numbers in historical plans are not current results.

## Gates and scope

- `npm run test:coverage` covers the complete runtime codebase: `index.js`, `client.js` and `lib/**/*.mjs`.
- Statement, line, branch and function thresholds are **85% aggregated across the repository**. The threshold is not 85% for every individual file.
- `scripts/check-coverage-scope.mjs` verifies that the report contains all runtime source files; the current inventory has 45 files.
- Playwright runs with `npm run test:e2e`. `e2e/coverage-matrix.json` and its checker require E2E title mappings for all 8 core journeys and both success and negative paths for 5 non-core features.
- E2E feature coverage does not prove real Desktop, online service, model or Skill execution integration.

## Core E2E journeys

| ID | Acceptance journey | E2E mapping |
| --- | --- | --- |
| CORE-01 | Save a team draft without hiring; create role Bots only on explicit hire; leave no partial team after failure | `CORE-01 draft is persisted without hiring; explicit hire creates the selected bots`; `CORE-01 failed hiring leaves the roster empty and reports the Host error` |
| CORE-02 | Bind a bilingual role to a synced Skill; disclose a missing English variant and retain an available version | `CORE-02 custom bilingual role requires explicit catalog sync and binds a Skill`; `CORE-02 a missing English Skill is disclosed and the available version stays pinned` |
| CORE-03 | Create a project from the board without implicitly hiring; reject an invalid folder without saving | `CORE-03 project can be created from the board without implicitly hiring a team`; `CORE-03 an invalid project folder shows the Host validation and saves nothing` |
| CORE-04 | Block a run when a role Bot or Skill is not ready, without creating a replacement Bot | `CORE-04 project readiness blocks a run until the selected role Bot and Skill are available` |
| CORE-05 | Read project-scoped files, run stages through existing Tickets, wait for and persist Review; complete all five stages and create requested formats | `CORE-05/06 project run reads scoped files, uses Bot Tickets, pauses for Review and persists the approval`; `CORE-05/07 full five-stage flow preserves language and formats on new artifacts` |
| CORE-06 | Persist stage order and review choices; require review after each stage when auto-flow is off; route rework and limit returns | `CORE-06 reordered workflow stages and manual review choices persist with the team draft`; `CORE-06 disabled auto flow requires review, targets rework and blocks after two returns`; `CORE-06 manual mode waits for review after every supported workflow stage` |
| CORE-07 | Snapshot project language and Markdown/CSV/XLSX in new runs; block readiness without native XLSX create and validation capabilities | `CORE-05/07 full five-stage flow preserves language and formats on new artifacts`; `CORE-07 XLSX readiness blocks a run until native creation and validation are available` |
| CORE-08 | On Host restart, block active work without replaying Tickets and retain completed stage reports | `CORE-08 restarting an active run blocks it without replaying tickets or changing execution status` |

`LOCALE-01 team builder labels and saved team names follow the English locale` also checks that the role builder labels and team names follow the English UI.

## Non-core success and negative paths

| Feature | Success path | Negative path |
| --- | --- | --- |
| Team draft and explicit hiring | `CORE-01 draft is persisted without hiring; explicit hire creates the selected bots` | `CORE-01 failed hiring leaves the roster empty and reports the Host error` |
| Bilingual role and Skill binding | `CORE-02 custom bilingual role requires explicit catalog sync and binds a Skill` | `CORE-02 a missing English Skill is disclosed and the available version stays pinned` |
| Project folder and context boundary | `CORE-03 project can be created from the board without implicitly hiring a team` | `CORE-03 an invalid project folder shows the Host validation and saves nothing` |
| Review and rework boundary | `CORE-05/06 project run reads scoped files, uses Bot Tickets, pauses for Review and persists the approval` | `CORE-06 disabled auto flow requires review, targets rework and blocks after two returns` |
| Output format capability | `CORE-05/07 full five-stage flow preserves language and formats on new artifacts` | `CORE-07 XLSX readiness blocks a run until native creation and validation are available` |

## Execution record

Latest local run:

| Check | Result | Scope / notes |
| --- | --- | --- |
| `npm run test:coverage` | `PASS` · 1,152/1,152 unit tests · 99.49% statements, 99.49% lines, 91.31% branches, 99.39% functions | Whole-repository aggregate; the 85% gates passed and all 45 runtime source files are present. Individual files may be below 85%. |
| `npm run test:e2e` | `PASS` · 15/15 | Playwright browser suite; the pre-run checker confirmed mappings for 8/8 core journeys and all 5 non-core success/negative pairs. |
| `git diff --check` | `PASS` | No whitespace errors. |
| `node --check` | `PASS` | Run separately for `index.js`, `client.js` and `e2e/qa-team.spec.mjs`. |
| DeepSeek Harness Desktop install/use | `NOT_RUN` | No real Desktop visual or interaction acceptance has been performed. |
| Live GitHub Skill catalog sync | `NOT_RUN` | E2E uses an isolated adapter and does not request the live repository. |
| Real Bot / Skill run | `NOT_RUN` | E2E uses simulated workers. |
| Native XLSX creation and workbook validity | `NOT_RUN` | E2E XLSX files and capability declarations are fixtures, not proof of a valid real workbook. |

## Reproduction

```sh
npm run test:coverage
npm run test:e2e
git diff --check
```

Coverage reports are generated under `coverage/`; `coverage/` is a run artifact, not an editable gate definition. See the [product brief](product.en.md) and [architecture design](design.en.md) for behavior and boundaries.
