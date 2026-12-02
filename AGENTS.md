# Repository instructions

## Project scope and sources of truth

- DSH-QA Team is a fork of `dsh-bots`; keep its existing Bots chat, teams, Requests board and Ticket interactions as the product shell.
- Product behavior and MVP scope: [docs/product.md](docs/product.md). Keep [docs/product.en.md](docs/product.en.md) aligned.
- Architecture, data ownership and Host contracts: [docs/design.md](docs/design.md). Keep [docs/design.en.md](docs/design.en.md) aligned.
- Test scope, coverage thresholds and verified evidence: [docs/TEST_COVERAGE.md](docs/TEST_COVERAGE.md). Keep [docs/TEST_COVERAGE.en.md](docs/TEST_COVERAGE.en.md) aligned.
- Current process notes belong in `docs/process/` and are written in Chinese. Historical plans and specs belong under `docs/process/archive/`; their old statuses and counts are not current acceptance evidence.

## Git workflow

- `develop` is the only ongoing development branch. Make all implementation commits directly on `develop`; do not create temporary `codex/*` feature branches or feature worktrees.
- Preserve unrelated user changes. Do not reset, clean, or overwrite the worktree.

## Documentation language

- Process documents are written in Chinese.
- Project documentation includes both Chinese and English. Chinese is the default; English is available as an alternative language, and both versions should stay aligned.

## Implementation and verification

- Keep fresh installs empty; create or update QA role Bots only after the user explicitly hires a saved team.
- Route QA work through the existing Bot Ticket and conversation flow. Keep project readiness read-only and keep run snapshots and artifacts scoped to the selected project.
- Do not claim real Harness Desktop, live Skill sync, real Bot execution, or native XLSX validation unless that exact integration was run and verified. Mark unrun checks `NOT_RUN` in the coverage record.
- Run the checks relevant to a change. The repository-wide unit coverage gate is an aggregate 85% for statements, lines, branches and functions; E2E expectations are listed in `docs/TEST_COVERAGE.md`.
- For a major user-facing interaction redesign, follow the root AGENTS prototype and visual acceptance requirements before production changes.
