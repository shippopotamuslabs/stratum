# Code Style Rules — Stratum

Binding conventions for Kotlin, Gradle, and cross-layer patterns. Read alongside
`ARCHITECTURE.md` and `UNIT_TESTING.md`.

Never modify this file without an explicit **"Contract Waiver"** from the user.

**Canon:** The shared Shippopotamus code style standards live in the gospels
submodule — Kotlin style in `contracts/gospel/kotlin.md`, failure handling in
`contracts/gospel/engineering/failures.md`, Compose mechanics in
`contracts/gospel/android/compose.md` (router: `contracts/gospel/AGENTS.md`).
This contract adopts them for shared standards; the Stratum text below governs
wherever it differs or adds Stratum specifics. General style is the gospel; this
file carries Stratum examples and enforcement only (local contracts supply the
Stratum specifics — see the router in `contracts/gospel/AGENTS.md`).

---

## 1. Error handling

Stratum uses **containment below, UI reaction above** — not try/catch/rethrow chains.

### Layer responsibilities

| Layer | Pattern | Logging |
|-------|---------|---------|
| **Infrastructure adapter** (Firebase, credentials, Room-backed auth) | Translate with cause, or recover fully; never log a failure you propagate | No logging on the propagate path; infrastructure may log its own completed work as operational telemetry |
| **Use case (orchestration)** | `runCatching` or propagate `Result`; return `Result<T>`, sealed types, or `Flow<Event>` | No logging capability: use cases (and domain) hold no logging port or logger and make no log calls; operational failures ride the outcome's diagnostics and are recorded once at the boundary |
| **Repository implementation** (infrastructure) | Plain `suspend` / `Flow`; let exceptions propagate to the caller's `runCatching` | No logging |
| **ViewModel** | Branch on `Result` / sealed type / Flow event → `UiState` | No logging; map to user-visible strings |

### Return types

- **Operational failures** (network, I/O, unexpected exceptions): `Result<T>` from ports and orchestrating use cases.
- **Expected business outcomes** (validation): sealed interfaces (e.g. `AdvanceOnboardingStepResult.ValidationFailed`).
- **Long-running multi-step work**: `Flow` of terminal events (e.g. `HistoricalImportEvent.Failed`).

ViewModels must **not** rely on try/catch for business failures. Use `result.onFailure { … }` or
`if (result.isFailure)`. Reserve try/catch for `CancellationException` and similar coroutine
machinery.

### User-visible messages

Map infrastructure errors to readable copy **at the adapter** (e.g. `ProgramGenerationErrorMapper`,
`toGoogleSignInMessage()` in `:core:ui`). ViewModels copy `exception.message` into presentation state when the
lower layer already attached a safe string; otherwise use a feature-level fallback constant aligned
with `strings.xml`.

### LoggingPort

- The logging/telemetry ports live in `:core:infrastructure`: `com.stratum.core.infrastructure.logging.LoggingPort`
  (with the telemetry ports in `com.stratum.core.infrastructure.telemetry`).
- Production adapters live in `:core:infrastructure`: `AndroidLoggingAdapter` — Logcat + Firebase Crashlytics
  non-fatals on `error(…, throwable)`, PII scrubbed via `TelemetryPiiScrubber` before breadcrumbs.
- Domain and application modules contain NO logging port, logger type, telemetry port, or log call —
  enforced by the module graph plus the `NoLoggingCapabilityInDomainApplication` detekt gate.
- Presentation boundary components record through their module's `DiagnosticDrain` facade:
  ViewModels inject the drain, never a port.
- Tests use `FakeLoggingPort` from `:core:testing`.
- Future OpenTelemetry export composes through the same port in infrastructure (composite adapter
  or extended `AndroidLoggingAdapter`), mirroring pocket-crew.

### Partial success: diagnostics as values

Canon: `contracts/gospel/engineering/failures.md` (partial success: diagnostics as values). In Stratum terms: a computation that degrades without failing returns typed diagnostics on its outcome inside the use case's `Result`; the boundary drains them through its `DiagnosticDrain` wiring, each exactly once; diagnostics never reach the UI. (Contract Waiver for this section and the anti-pattern below: granted by Sean, 2026-10-30, STR-251; canon ratified by his merge of gospels PR #9.)

**Reference implementation (STR-250).** `ProgressionDiagnostic` (`:core:domain`, `workout/progression/ProgressionDiagnostic.kt`): `BaselineSkipped` records the lift, the slot, the offending history input, and which load-math step lost its baseline. `GenerateProgressionSnapshotUseCase` (`:core:application`) collects diagnostics through the computation and returns them on `ProgressionSnapshotOutcome` inside its `Result`. `LiveWorkoutSessionRuntime.logProgressionDiagnostics` (`:feature:workout`) drains them through the session's `DiagnosticDrain` wiring. `ProgressionZeroLoadHistoryTest` asserts the diagnostics as values.

### Anti-patterns

- Logging the same failure at every layer.
- Rethrowing through repositories/use cases for the ViewModel to catch.
- Passing raw `Throwable` or domain exceptions to Composables.
- Swallowing failures without `Result`, event, or UI state.
- Degrading silently: skipping, dropping, or defaulting without a diagnostic, a `Result`, or modeled state.

---

## 2. Imports

Keep imports at the top of the file. No inline imports unless a documented circular-dependency
exception exists.

---

## 3. Related contracts

| Topic | Contract |
|-------|----------|
| Module graph, ViewModel deps | `ARCHITECTURE.md` |
| Tests, fakes, MockK boundaries | `UNIT_TESTING.md` |
| Compose UI | `UI_DESIGN.md` |
