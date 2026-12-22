# Agent Routing Contract — Stratum

Root source of truth for agent-facing repo instructions. Canon lives in the
pinned gospels submodule: read `contracts/gospel/AGENTS.md` at the pin — its task
router selects the shared standards that apply. Combine applicable routes with
Stratum's local contracts in contracts/ for product requirements, exceptions and
verification commands. Do not embed shared text. Agent-specific files such as
CLAUDE.md and GEMINI.md only point here to avoid drift.

---

## 1. Contract Routing (Read Before Writing Any Code)

Every task maps to binding contracts in `/contracts/`. Read the relevant contract(s) first.

| Task type | Read first |
|-----------|------------|
| Any user-facing copy | contracts/gospel/design/voice.md |
| Clean Architecture, layers, ports (canon) | contracts/gospel/engineering/principles.md + contracts/gospel/android/architecture.md |
| Presentation contract — UI state, events, navigation (canon) | contracts/gospel/android/presentation.md |
| Module map, exact dependency graph, package layout, Gradle (Stratum) | contracts/ARCHITECTURE.md |
| Kotlin style, naming, formatting, coroutines (canon) | contracts/gospel/kotlin.md |
| Error handling, LoggingPort, imports (Stratum examples/enforcement) | contracts/CODE_STYLE_RULES.md |
| Testing evidence, doubles (canon) | contracts/gospel/engineering/testing.md + contracts/gospel/android/testing.md |
| Stratum test stack, worked examples, fakes, golden references | contracts/UNIT_TESTING.md |
| Colours (canon) | contracts/gospel/design/colors.md |
| Compose system, spacing/type/components (canon) | contracts/gospel/android/compose.md + contracts/gospel/design/identity.md |
| Button shape (canon) | contracts/gospel/android/compose.md + contracts/gospel/design/identity.md |
| Glass bars/Haze (canon) | contracts/gospel/android/glass.md |
| Theme families, Stratum* components, Detekt UI rules, adoption/carve-outs (Stratum) | contracts/UI_DESIGN.md |
| Room, persistence, schema (Stratum; legacy filename) | contracts/DATA_LAYER_RULES.md |
| Versioning, release prep, Play release notes, Play internal-track upload, the deploy job, release tags | contracts/RELEASE.md — read it *before* any release work; the derived `versionCode` rules and the release-prep PR gate in there bind every release |
| Cloud Functions/callables | docs/callable-function-versioning.md |

### Local exceptions to canon

| Rule (canon) | Scope | Reason | Owner |
|---|---|---|---|
| Gospel shape/color canon governs every theme family | Neo Brutalist family only | Sanctioned, permanent family identity: flat 4dp corners, hard offset shadows, 2dp borders, iron/rust accent. Ratified by Sean, 2026-10-19 (UI_DESIGN.md §11.3 ruling 1) | Sean |
| Canon color role names (e.g. border-default) | Stratum theme token names | Stratum's `borderSubtle` token carries the canon border-default value (#2A2E39 dark): the name is Stratum's, the role and value are canon's (UI_DESIGN.md §11.4, §12.8) | Stratum theme (`:core:ui`) |

Never modify files in `/contracts/` without an explicit **"Contract Waiver"** from the user.

---

## 2. Project Overview

**Stratum** is an Android lifting companion: a quietly intelligent training partner that
handles progression, volume accounting, and long-horizon pattern recognition so lifters
can focus on training.

- **Display name:** Stratum (long form: Stratum Workout Log)
- **Application ID (Play / install id):** `com.aether.stratum` — set in `app/build.gradle.kts` `defaultConfig.applicationId`. Must match Firebase Android app + `google-services.json` package name.
- **Kotlin / Gradle namespace:** keep `com.stratum` / `com.stratum.*` source packages and module `namespace` values (e.g. app `namespace = "com.stratum"`). Do **not** rename source trees to match the applicationId.
- **Platform:** Android (Kotlin, Jetpack Compose)
- **Hosting:** gitlawb (pseudonymous DID identity — do not add personal or Brown Town identifiers)

Before broad edits, map the relevant subsystem, identify affected layers and call paths,
then write a brief implementation plan. For large investigations, use subagents if the
harness supports them so exploration does not flood the main context.

---

## 3. Repository Map

Stratum is a modular Android app. Module layout is defined in `contracts/ARCHITECTURE.md`.

- `app/`: application shell, DI wiring, navigation entrypoints, app resources, signing
- `core/domain/`: domain models, ports, use cases (JVM module)
- `core/data/`: Room, repositories, entity/domain mapping, schemas, background work
- `core/ui/`: shared Compose UI components and themes
- `core/testing/`: shared fakes, `MainDispatcherRule`, test fixtures (JVM module)
- `core/inference/` (or `feature/inference/`): Firebase Callable Function client — **no Compose**
- `feature/*/`: feature modules (add per journey — see ARCHITECTURE.md §1.2)
- `config/detekt/`: Detekt config + custom `stratum` rule set wiring
- `detekt-rules/`: Custom Detekt rules enforcing `UI_DESIGN.md`

Main toolchain: Gradle Kotlin DSL, Kotlin, Jetpack Compose, Room, coroutines/Flow.

---

## 4. Hard Rules (Non-Negotiable)

### 4.1 Clean Architecture — Zero Tolerance

Clean Architecture is canon in contracts/gospel/engineering/principles.md,
contracts/gospel/android/architecture.md, and
contracts/gospel/android/presentation.md; Stratum's exact graph is
contracts/ARCHITECTURE.md §§1-2. Do not restate the canon here.

### 4.2 Android Code — AndroJack Level 3 Protocol

For every Kotlin, XML, or Gradle code block generated:

1. **Pre-generation:** Call the appropriate `androjack` tool to ground the solution before writing code:
   - Compose UI tasks → `mcp_androjack_material3_expressive`
   - Dependency changes → `mcp_androjack_gradle_dependency_checker`
   - API-level questions → `mcp_androjack_android_api_level_check`
   - New components/APIs → `mcp_androjack_android_component_status`
   - Architecture questions → `mcp_androjack_architecture_reference`

2. **Post-generation:** Pass every generated code block through `mcp_androjack_android_code_validator` (match project `minSdk` / `targetSdk` once defined).

3. **FAIL verdict:** Fix internally and re-run validator. Never output code that fails validation.

### 4.3 UI Design — Stratum Theme Contract

Read contracts/UI_DESIGN.md (Stratum theme/components/Detekt, §§1-10) and its
gospel pointers at §§11-12 (contracts/gospel/design/colors.md,
contracts/gospel/android/compose.md, contracts/gospel/design/identity.md,
contracts/gospel/android/glass.md) before any Compose UI work.
./gradlew detekt must pass with maxIssues: 0.

### 4.4 Test Coverage — Mandatory

Testing canon: contracts/gospel/android/testing.md and
contracts/gospel/engineering/testing.md. Stratum stack, examples, fakes and
golden sync: contracts/UNIT_TESTING.md. Tests must pass before declaring work complete;
trivial styling/preview-only changes are exempt.

### 4.5 Schema Lock

**Never** invent new database tables or columns for transient UI state (e.g., `is_loading`,
`is_editing`). Database schema changes require explicit developer authorization.
Schema changes are versioned: bump `StratumDatabase`, check in the exported JSON under
`core/data/schemas/`, prefer `AutoMigration` for additive changes, and add a manual
migration plus a migration test when backfill or reshaping is needed. Schema version
policy: contracts/DATA_LAYER_RULES.md §7.

### 4.6 Intelligence — Deterministic Core, Cloud Execution, Cloud LLM

**No on-device LLM weights.** Stratum does not bundle models or run inference on device
(no LiteRT, no local GGUF, etc.). **No on-device OR-Tools / CP-SAT natives** either —
program synthesis is deterministic domain logic, but the solver **runs server-side**
(Firebase / Cloud Run) so results stay consistent across devices.

| Concern | Layer | Notes |
|---------|--------|-------|
| Progression math, volume accounting, session construction, set logging | Deterministic (`:core:domain`) | Runs offline on device; no network |
| Program synthesis (CP-SAT / structured program build) | Deterministic domain logic; **executed in cloud** (Firebase / Cloud Run) | Client calls via `:core:inference`; not on-device OR-Tools |
| Bounded LLM tasks (lift swap, import assist) | **OpenRouter** via Firebase Callable Function | Secrets `OPENROUTER_API_KEY` + `OPENROUTER_MODEL` in Secret Manager (**provisioned**) |

**Cloud execution and fair use:**

- Synthesis and LLM jobs require **Firebase Auth** + **App Check**. **Google Sign-In**
  (not anonymous). Enforce **per-user rate limits** and a **monthly program-generation
  cap** (fair use — see Terms §7). Queue, refuse, or suspend abuse.
- Firebase **console provisioning is complete** (SHA fingerprints, Google provider,
  App Check, secrets) — do not ask maintainer; wire SDK in OS-6.

**Cloud LLM rules:**

- **Never ship provider API keys in the APK** or in client-readable storage (Firestore,
  Remote Config, etc.). Proxy all provider calls through **Firebase Callable Functions**.
- **OpenRouter** is the v1 inference provider. **`OPENROUTER_API_KEY`** and **`OPENROUTER_MODEL`**
  are already in **Firebase Secret Manager** (maintainer-provisioned — do not ask to create).
  Model value: `deepseek/deepseek-v4-pro`.
- Firebase Android config: **`app/google-services.json`** — committed to the repo; not a secret. The Android API key is an identifier restricted in Google Cloud Console (Android app restriction to `com.aether.stratum` + SHA-1s, API restrictions); real protection is server-side (Firestore rules/App Check).
- Android `:core:inference` is a **Firebase Functions / cloud-job client** — not a direct
  OpenRouter caller and not a solver host. See pocket-crew `OpenRouterInferenceServiceImpl`
  for server-side LLM patterns.
- Prefer **bounded, single-purpose calls** with structured output over conversational sessions.
- Domain owns **models and ports** (`LiftSwapPort`, synthesis/import ports, etc.);
  `:core:inference` implements network boundaries only. The CP-SAT solver runs **server-side**.
  Unit tests use fakes and recorded fixtures — **no live API in CI**.
- Keep deterministic and LLM responsibilities clearly separated: program synthesis is
  deterministic (domain rules + server solver); the cloud LLM is limited to bounded assist
  (e.g. `swapProgramLifts`, import assist) — not free-form program generation.
  Program/workout titles are deterministic domain heuristics (`applyHeuristicProgramNames`), not LLM.

**Reference:** `~/Code/pocket-crew` (`OpenRouterInferenceServiceImpl`); `docs/onboarding-vertical-slices.md` §2.3 (progression), §2.7 (credentials).

### 4.7 Privacy And Identity

- Do not commit real names, personal emails, or Brown Town / LiftLab identifiers.
- Use `com.stratum` **source** package namespace consistently (not the Play applicationId).
- Play / Firebase Android package is **`com.aether.stratum`** — keep `applicationId` and Console configs in sync when either changes.
- Prefer local-first storage; cloud sync only when explicitly designed and requested.

### 4.8 Plane Issue Tracking — Chunk-Based Trunk Workflow

Single source of truth for work items is the Plane **Stratum** project (key `STR`), not GitHub issues.

- **Chunk-based development:** one parent issue per feature; each chunk of work is a **sub-issue**; **one PR per sub-issue** — never batch multiple chunks into one PR.
- **Ticket first:** ensure you have a Plane ticket to work from (Plane MCP server or the Plane API). If you do not know the name of the ticket, ask the user for one. If told it doesn't exist, create one (with a `type::` label). Once you have the ticket, put it **In Progress** (set its state to `In Progress` in Plane), then start working.
- **Branch naming:** copy the git branch name from the Plane sub-issue (it contains the issue ID, e.g. `str-12-short-slug`) — this auto-links the branch.
- **Every PR description MUST contain a closing magic word + the bracketed sub-issue ID**, e.g. `Fixes [STR-12]`. Plane's GitHub state automation acts on the bracketed reference: it moves the issue to **In Review** when the PR opens (review = the user plus the AI reviewer job) and to **Merged** when the PR merges. A merge is NOT a deploy — deploy status is tracked separately (see below). `In Progress` is manual: the agent sets it when work starts (step 3 above).
- To link a PR without triggering the automatic status moves, use a plain unbracketed mention, e.g. `Refs STR-12` or `Contributes to STR-12`, instead of the bracketed closing form.
- Commit messages and PR comments do **not** link issues — only branch name, PR title, and PR description.
- **Merge vs deploy vs release:** `Merged` = merged to main (trunk). `Deployed` = shipped through the deploy pipeline. `Partially Deployed` = feature flag partially rolled out. `Released` = flag at 100% / flag removed / code wired up. Sub-issues stop at `Merged`; deploy and release states live on the **parent issue only**, and all of those moves are manual (developer deploys / flips the flag, then updates Plane or asks the agent to) — the deploy pipeline and Firebase Remote Config have no webhooks into Plane, and Plane cannot tell a partial rollout from the final chunk.
- Never close the parent manually while sub-issues are open.

---

## 5. Scoped Commands

Prefer the narrowest command that covers the changed area (adjust module names once the
Gradle project exists):

- App compile: `./gradlew :app:assembleDebug`
- Single module compile: `./gradlew :core:data:assembleDebug`
- Single module tests (domain): `./gradlew :core:domain:test`
- Single module tests (Android libs): `./gradlew :core:data:testDebugUnitTest`
- Full unit tests: `./gradlew testDebugUnitTest` and `./gradlew :core:domain:test`
- Golden examples sync: `./scripts/golden-test-examples-download.sh`
- Static analysis: `./gradlew detekt` (required — `maxIssues: 0`; includes `stratum` UI import rules)
- Room/KSP smoke: `./gradlew :app:kspDebugKotlin`

Before merge or a large cross-module change, run the CI-aligned checks for touched areas:
`./gradlew detekt`, `./gradlew assembleDebug`, and
`./gradlew testDebugUnitTest`.

---

## 6. Context Noise And Generated Code

Do not inspect or edit these during normal tasks unless the task explicitly targets them:

- Gradle/build outputs: `build/`, `**/build/`, `.gradle/`, `.kotlin/`, `.cxx/`
- Binary/assets noise: `*.so`, APK/AAB outputs, keystores
- IDE metadata unless configuring the project: `.idea/caches/`, `*.iml` churn from Studio

---

## 7. Code Intelligence Setup

- Android/Kotlin: import the root Gradle project in **Android Studio**. Keep Studio open
  during agent sessions so `android studio` bridge commands work when available.
- **Android CLI:** `android` on PATH (`android info`). Run `android init` once per machine;
  project skills may live under `.agents/skills/` when added.
- Use JDK version required by the Gradle project once Android Studio creates it.

---

## 8. Tool Priority (MCP and Android CLI)

Before any Android/Kotlin task, check MCP tools **and** whether Android Studio bridge
commands are available.

### MCP servers

| MCP Server | When to use |
|------------|-------------|
| `androjack` | All Android/Kotlin validation, API research, dependency checks — **mandatory for all code generation** |
| `mobile-mcp` | Install APKs, interact with a running emulator/device, take screenshots |
| `google-developer-knowledge` | Official Android/Firebase/Google API documentation lookup |

### Android CLI and Studio bridge (shell)

| Capability | Command family | When to use |
|------------|----------------|-------------|
| Studio connected | `android studio check` | Start of Compose UI, refactor, or navigation tasks |
| Symbol navigation | `android studio find-declaration`, `find-usages` | Cross-module Kotlin references (prefer over blind grep) |
| IDE inspections | `android studio analyze-file` | Before/after editing a Kotlin/Compose file |
| Resolved versions | `android studio version-lookup` | Dependency bumps, version skew debugging |
| Compose previews | `android studio render-compose-preview` | Visual check of `@Preview` composables — **requires debug build** |
| APK / deploy | `android describe`, `android run` | After `./gradlew :app:assembleDebug` |
| Device UI tree | `android layout` | Layout/debug on connected device or emulator |
| Android docs | `android docs search`, `android docs fetch` | Authoritative KB lookups |

**Project identifier:** `--project="Stratum"` when multiple projects could be open.

**AndroJack vs Android CLI:** AndroJack validates **generated** code (§4.2). Android CLI
queries the **running IDE** and devices. Use both; neither replaces the other.

If `android studio check` reports no running Studio, continue with Gradle/tests and note
that bridge commands were skipped.

---

## 9. Executable Validation Before Completion

Before declaring work complete, run the narrowest relevant validations:

- **Architecture / Domain:** `./gradlew :core:domain:test`
- **App compilation:** `./gradlew :app:assembleDebug`
- **Data layer:** `./gradlew :core:data:assembleDebug` + `./gradlew :app:kspDebugKotlin`
- **Tests:** `./gradlew testDebugUnitTest`
- **Static analysis:** `./gradlew detekt` (required — `maxIssues: 0`; must pass before completion)

Only run checks relevant to what changed during iteration, but run the full affected unit
test set for logic changes.

---

## 10. Maintenance

Repo maintainers own this file. Review every 3–6 months:

- Accuracy of module paths and Gradle commands as the project grows
- Skills or workflow docs under `.agents/`
- Ignore rules in `.gitignore`, IDE settings, and any tracked `.cursorignore`
- MCP/plugin notes and stale tool-specific workarounds

## PR titles and commit messages

PR titles follow Conventional Commits, because squash merging makes the
PR title the commit subject on main - and Forge's ticket cascade reads
titles when linking a PR to its ticket.

Format:

    type(scope): imperative subject (KEY-123)

- type - feat, fix, polish, chore, docs, refactor, test, ci, build,
  perf, style. Types mirror the Plane type labels (feature -> feat,
  bug -> fix).
- scope - the area the change touches, lowercase: a module, layer, or
  surface.
- subject - imperative mood, lowercase, no trailing period:
  "add linear progression", not "adds" or "added".
- (KEY-123) - the Plane ticket key in parentheses at the end, when
  the work has a ticket. Branch names stay the primary ticket link
  (name the branch after the key); the title key is the backup the
  cascade reads second.

Examples:

    feat(progression): add linear progression (STR-201)
    chore(application): move domain code into application layer (STR-172)

A CI check (pr-title) enforces the shape on every PR. Individual
commit messages on a branch are NOT linted - write them for the
humans and agents reading the branch, and let the PR title carry
the standard.
