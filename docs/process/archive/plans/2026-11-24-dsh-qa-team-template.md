# DSH-QA Team Template Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn `naodeng/dsh-qa-team` into a DSH-QA Team Fork that starts with zero bots and exposes a bilingual six-role team whose bots and role Skills are created only after the user explicitly hires it.

**Architecture:** Remove the first-run Atlas seed from `apply()` but preserve the existing deferred dispatcher creation in `hireTeam()`. Add `qa-full` to the existing static `TEAMS` registry and extend its per-role imported Skill declaration to select the matching language at `teams/hire`. Reuse existing Bots hire, storage and Skill-import behavior; update package and client identity consistently while preserving the 0.17.4 code path and UI.

**Tech Stack:** Node.js ES modules, built-in `node:test`, DeepSeek Harness bundle metadata, Markdown.

**Spec:** `docs/process/archive/specs/2026-11-24-dsh-qa-team-template-design.md`

## Global Constraints

- Base the implementation on `dsh-bots` 0.17.4; preserve its message image and Thread-routing changes.
- A fresh profile stays empty on plugin startup; only the user's explicit Hire action creates QA members.
- If Hire finds no dispatcher, create Atlas as part of that explicit operation; preserve all bots and personal data in existing profiles.
- Keep existing generic team templates and the six QA handles/three Skills per role recorded in the spec.
- Import Skills from `naodeng/awesome-qa-skills` commit `8ba5194e1c9ea3449c067503aaf73871852a81ba`; keep only provenance/hash metadata in the package, not Skill payloads.
- Keep the internal Cordis id `bots` and route prefix `/__dsh_bots`; never install upstream and Fork bundles together in one profile.
- Do not publish, push, or alter the shared update notifier in this implementation.

## Review Focus

1. **Fresh profile:** `apply()` must leave an empty store and must not write the first-run `seeded` marker; explicit team Hire creates the dispatcher only when needed. Test in `test/host.test.mjs`.
2. **Empty UI:** a zero-bot roster must render the existing team-template hero and permit Hire. Test in `test/client.test.mjs`.
3. **Language selection and rehire:** hiring in Chinese or English must use that language's exact Skill paths and rehire must replace the same canonical Skill without duplicating bots. Test in `test/host.test.mjs`.
4. **Duplicate and failed imports:** `test-case-reviewer` imports once per hire but is assigned to both roles; a failed Skill appears in `skipped`, not as installed. Test in `test/host.test.mjs`.
5. **Fork identity drift:** package name, bundle patch name, client id and README install target must all identify this Fork; validate with focused assertions, `git diff --check` and `npm pack --dry-run`.

---

### Task 1: Pin zero-bot startup and QA hire behavior with host tests

**Files:**
- Modify: `test/host.test.mjs`
- Modify: `test/client.test.mjs`

**Interfaces:**
- Consumes: existing `api.store`, `api.routes.teams.get`, `api.routes['teams/hire'].post`, `TEAMS`, `fakeHarness()`, and `withRoster()` test helpers.
- Produces: regression cases for empty startup, visible template, explicit dispatcher creation, role mapping and language-specific imports used by Task 2.

- [x] **Step 1: Replace the first-run seed expectation**

Change the current first-run test to assert a new `apply()` has no bots and no seed marker. Add an isolated fresh Harness instance test: before Hire its store is empty; explicitly hiring `qa-full` creates the six QA members and one Atlas dispatcher. Keep the shared host test fixture isolated by explicitly seeding its Atlas after the zero-bot assertion.

- [x] **Step 2: Add failing QA template/import assertions**

Assert `api.routes.teams.get()` includes bilingual `qa-full` while the fresh roster has no QA members. Stub GitHub tree and raw file requests using the existing host test pattern. Hire with `lang: 'zh'`; assert six QA members, correct `skills/zh/...` origins, 18 role bindings from 17 unique source paths, and no duplicate members after a second hire. Rehire with `lang: 'en'`; assert the same six member IDs now have `skills/en/...` origins. Make one Skill import fail and assert it appears in the route's `skipped` list.

- [x] **Step 3: Add the zero-roster client assertion**

Exercise the existing team hero with `withRoster([])`; assert the template gallery opens and can submit the Hire action without an Atlas already present.

- [x] **Step 4: Run the targeted suites to confirm new assertions fail**

Run: `node --test test/host.test.mjs test/client.test.mjs`
Expected: existing unrelated tests pass; new zero-bot and QA assertions fail before implementation.

### Task 2: Implement zero-bot startup and language-specific QA team hire

**Files:**
- Modify: `index.js`
- Modify: `lib/teams.mjs`
- Create: `SKILLS_SOURCES.json`
- Test: `test/host.test.mjs`

**Interfaces:**
- Consumes: Task 1 regression tests.
- Produces: no first-run Atlas seed; `qa-full` template; optional `TeamBot.importSkillsByLanguage: { zh, en }`; `hireTeam(teamId, lang)` imports `b.importSkillsByLanguage?.[zh ? 'zh' : 'en'] ?? b.importSkills ?? []`.

- [x] **Step 1: Remove startup bot creation, preserve hire-time dispatcher creation**

Delete only the first-run `store.save(deskBot(...))` and `seeded` marker write in `apply()`. Keep `deskBot()` and the `hireTeam()` fallback that creates Atlas when `store.primary()` is empty. Do not delete or rewrite any existing bot data.

- [x] **Step 2: Add the QA template**

Port the six bilingual role declarations from the Spike to `TEAMS` using the fixed SHA from the spec. Keep existing templates, role permissions, and the shared import map. Add the `importSkillsByLanguage` typedef; make `teamsView` expose canonical Skill names.

- [x] **Step 3: Select the current UI language in `hireTeam`**

Use the language-specific declaration when present and preserve `importSkills` as the fallback for all existing upstream teams. Do not modify unrelated 0.17.4 host code.

- [x] **Step 4: Add the Skill source lock**

Copy the 34-entry source/hash manifest from the Spike to the package root. Keep source license metadata and do not copy Skill files into this repository.

- [x] **Step 5: Run targeted host and client suites**

Run: `node --test test/host.test.mjs test/client.test.mjs`
Expected: fresh startup remains empty; the client hero works without an Atlas; explicit QA hire creates/reuses the expected roles and imports; existing template and client tests pass.

### Task 3: Align Fork identity and bilingual documentation

**Files:**
- Modify: `package.json`
- Modify: `cordis.patch.yml`
- Modify: `client.js`
- Modify: `index.js` (module identity comment only outside the zero-bot change)
- Modify: `README.md`
- Modify: `README.zh-CN.md`
- Modify: `CHANGELOG.md`
- Modify: `CHANGELOG.zh-CN.md`

**Interfaces:**
- Consumes: zero-bot behavior, `qa-full`, and `SKILLS_SOURCES.json` from Task 2.
- Produces: consistent local Fork package identity `dsh-qa-team`; bundle patch still replaces internal Cordis id `bots`.

- [x] **Step 1: Align package and plugin identities**

Set `package.json.name` to `dsh-qa-team`, update repository/homepage/bugs to `https://github.com/naodeng/dsh-qa-team`, keep version `0.17.4` as the current upstream base, and include `SKILLS_SOURCES.json` in the package files list. Update `cordis.patch.yml`'s bundle name, `client.js`'s plugin id, and the name passed to `kadaliaoUpdates()` to `dsh-qa-team`; leave the internal id `bots` and shared update-check implementation unchanged.

- [x] **Step 2: Update both README installation and team sections**

Update the product title and installation target to `naodeng/dsh-qa-team`. Document that install exposes the QA template but creates no bot; user Hire creates the six roles and imports their Skills. Add the role/Skill mapping, pinned source, internet requirement at Hire, upstream bundle mutual exclusion, and that Git/GitHub installs do not receive the existing `@kadaliao/dsh-*` registry update card.

- [x] **Step 3: Add bilingual Unreleased changelog entries**

Add a short entry describing zero-bot startup, the DSH-QA Team template, explicit Hire behavior, role-specific Skills and the pinned source. Keep version numbering unchanged until a release decision.

- [x] **Step 4: Check package and documentation metadata**

Run: `git diff --check && npm pack --dry-run`
Expected: no whitespace errors; package dry run includes `SKILLS_SOURCES.json`, both READMEs/changelogs and no vendored Skill directories; metadata consistently points to the Fork.

### Task 4: Run regression and isolated CLI smoke checks

**Files:**
- Review: all files changed by Tasks 1–3

**Interfaces:**
- Consumes: package identity and zero-bot QA template from prior tasks.
- Produces: verified local implementation and concise status for Desktop follow-up.

- [x] **Step 1: Run the full Node regression suite**

Run: `node --test test/*.test.mjs`
Expected: PASS across host, client, ticket, routing and channel tests after the startup change.

- [x] **Step 2: Check source syntax and package identity**

Run: `node --check index.js && node --check client.js && git diff --check && npm pack --dry-run`
Expected: PASS; `package.json`, `cordis.patch.yml`, and client plugin id name the Fork consistently.

- [ ] **Step 3: Run the isolated bundled-CLI smoke flow**

**CLI smoke: NOT_RUN.** No standalone DSH/Harness CLI is exposed in PATH or bundled as a separate executable. As an alternate host check, the local folder was installed and enabled in the active Harness profile with user approval; the DSH-QA panel showed “还没有 Bot” and the QA template with six roles and 18 role-Skill bindings. Actual Hire/Skill download, Desktop restart, and full E2E remain `NOT_RUN`.

Use the bundled DSH CLI and a fresh profile under `/private/tmp`. Add only the local Fork bundle; confirm it is the sole third-party bundle, the host starts with no bot instances, `qa-full` is visible before Hire, and explicit Chinese/English Hire creates/reuses the six roles with expected Skill origins. Stop the host and keep all smoke data under `/private/tmp`.

Expected: CLI smoke is preferred. If unavailable, verify local folder install and the pre-Hire empty state in Desktop UI, then record Hire/import/restart as not run unless separately authorized. Registry publication remains `NOT_RUN` and is not claimed by this plan.

---

## Plan self-review

- **Spec coverage:** zero-bot startup, explicit hire, Atlas on hire, QA roles, Skills language/source, no upgrade data deletion, bundle/package identity, bilingual docs and update-check limitation each map to a task.
- **Step scan:** each step has one checkable deliverable and expected evidence; file paths and route names match the inspected 0.17.4 source.
- **Type consistency:** `importSkillsByLanguage` is optional and falls back to existing `importSkills`, so existing templates retain their current import behavior.
- **Review Focus coverage:** all five failure classes map to host/client tests or package/CLI checks named above.
- **Proportion:** startup default, role data/import, package identity/docs and verification; QA evidence workflows and UI redesign remain out of scope.
