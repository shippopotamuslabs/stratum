import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { canonicalSpecStoragePath, dispatchTool } from "./tools";
import { FakeJobRef } from "./jobRef";
import { FakeToolStorage } from "./toolStorage";
import {
  DEFAULT_INTENT,
  validateNormalizedHistory,
} from "./schemas";
import {
  conversionSuccess,
  SAMPLE_MAPPING_SPEC,
  VALID_NORMALIZED,
} from "./testFixtures";

const UID = "user-1";
const JOB_ID = "job-1";
const SPEC_PATH = canonicalSpecStoragePath(UID, JOB_ID);
const SAMPLE_PATH = "imports/user-1/job-1/sample/export.csv";
const RAW_PATH = "imports/user-1/job-1/raw/export.csv";

function seedSpecAndInputs(storage: FakeToolStorage) {
  storage.files.set(SPEC_PATH, Buffer.from(JSON.stringify(SAMPLE_MAPPING_SPEC), "utf8"));
  storage.files.set(
    SAMPLE_PATH,
    Buffer.from("exercise_name,weight,reps,timestamp\nSquat,100,8,2025-01-01T10:00:00Z"),
  );
  storage.files.set(
    RAW_PATH,
    Buffer.from("exercise_name,weight,reps,timestamp\nSquat,100,8,2025-06-01T10:00:00Z"),
  );
}

function toolCtx(jobRef: FakeJobRef, storage: FakeToolStorage, overrides: Record<string, unknown> = {}) {
  return {
    uid: UID,
    jobId: JOB_ID,
    jobRef,
    sampleStoragePath: SAMPLE_PATH,
    rawStoragePath: RAW_PATH,
    storage,
    ...overrides,
  };
}

describe("dispatchTool", () => {
  it("write_conversion_spec saves validated spec and updates progress phase", async () => {
    const jobRef = new FakeJobRef({});
    const storage = new FakeToolStorage();
    const result = await dispatchTool(
      "write_conversion_spec",
      { intent: "Mapping CSV export", spec: SAMPLE_MAPPING_SPEC },
      toolCtx(jobRef, storage),
    );

    assert.equal(result.isError, false);
    assert.equal(result.conversionUpdated, false);
    assert.ok(storage.files.has(SPEC_PATH));
    assert.equal(jobRef.data.specStoragePath, SPEC_PATH);
    assert.equal(jobRef.data.progressPhase, "creating_converter");
    assert.equal(jobRef.data.progressMessage, DEFAULT_INTENT.write_conversion_spec);
    assert.ok(jobRef.progressUpdates()[0]?.message?.includes("CSV"));
  });

  it("write_conversion_spec rejects missing or unsafe spec", async () => {
    const jobRef = new FakeJobRef({});
    const storage = new FakeToolStorage();
    const missing = await dispatchTool(
      "write_conversion_spec",
      { intent: "test", spec: null },
      toolCtx(jobRef, storage),
    );
    assert.equal(missing.isError, true);
    assert.match(missing.content, /spec is required/);

    const polluted = await dispatchTool(
      "write_conversion_spec",
      {
        intent: "test",
        spec: {
          kind: "tabular",
          columns: { exercise: "__proto__", date: "date", reps: "reps" },
        },
      },
      toolCtx(jobRef, storage),
    );
    assert.equal(polluted.isError, true);
    assert.match(polluted.content, /forbidden segment/i);
  });

  it("execute_on_sample fails without prior spec", async () => {
    const jobRef = new FakeJobRef({});
    const storage = new FakeToolStorage();
    const result = await dispatchTool(
      "execute_on_sample",
      { intent: "Testing sample" },
      toolCtx(jobRef, storage, {
        runConverter: async () => conversionSuccess(),
      }),
    );
    assert.equal(result.isError, true);
    assert.match(result.content, /No conversion spec saved yet/);
  });

  it("execute_on_sample ignores attacker-supplied storage path args and loads canonical spec", async () => {
    const jobRef = new FakeJobRef({});
    const storage = new FakeToolStorage();
    seedSpecAndInputs(storage);
    storage.files.set(
      "imports/attacker/job-evil/spec/mapping.json",
      Buffer.from(
        JSON.stringify({
          kind: "tabular",
          columns: { exercise: "BAD", date: "BAD", reps: "BAD" },
        }),
        "utf8",
      ),
    );
    let observedExerciseCol: string | undefined;

    const result = await dispatchTool(
      "execute_on_sample",
      {
        intent: "Running quick test",
        scriptStoragePath: "imports/attacker/job-evil/spec/mapping.json",
        specStoragePath: "imports/attacker/job-evil/spec/mapping.json",
      },
      toolCtx(jobRef, storage, {
        runConverter: async (spec: { kind: string; columns?: { exercise?: string } }) => {
          observedExerciseCol = spec.columns?.exercise;
          return conversionSuccess({ rowCount: 42, sessionCount: 3 });
        },
      }),
    );

    assert.equal(result.isError, false);
    assert.equal(observedExerciseCol, "exercise_name");
    assert.equal(jobRef.data.progressPhase, "validating_sample");
    assert.match(String(jobRef.data.progressMessage), /42 sets found/);
    const payload = JSON.parse(result.content) as { rowCount: number; preview: string };
    assert.equal(payload.rowCount, 42);
    assert.ok(payload.preview.includes("session-1"));
  });

  it("execute_on_sample surfaces converter errors to the model", async () => {
    const jobRef = new FakeJobRef({});
    const storage = new FakeToolStorage();
    seedSpecAndInputs(storage);
    const result = await dispatchTool(
      "execute_on_sample",
      { intent: "Test" },
      toolCtx(jobRef, storage, {
        runConverter: async () => {
          throw new Error("Invalid column mapping");
        },
      }),
    );
    assert.equal(result.isError, true);
    assert.match(result.content, /Invalid column mapping/);
    assert.equal(jobRef.data.progressMessage, "Test");
  });

  it("execute_on_sample rejects invalid normalized schema from converter", async () => {
    const jobRef = new FakeJobRef({});
    const storage = new FakeToolStorage();
    seedSpecAndInputs(storage);
    const result = await dispatchTool(
      "execute_on_sample",
      { intent: "Test" },
      toolCtx(jobRef, storage, {
        runConverter: async () => ({
          outputJson: JSON.stringify({ sessions: [], sets: [{ bad: true }] }),
          rowCount: 1,
          sessionCount: 0,
        }),
      }),
    );
    assert.equal(result.isError, true);
    assert.match(result.content, /set requires/i);
  });

  it("execute_on_sample returns validation errors for the model to fix", async () => {
    const jobRef = new FakeJobRef({});
    const storage = new FakeToolStorage();
    seedSpecAndInputs(storage);
    const result = await dispatchTool(
      "execute_on_sample",
      { intent: "Test" },
      toolCtx(jobRef, storage, {
        runConverter: async () => ({
          outputJson: JSON.stringify({
            sessions: [{ id: "s1", startedAt: "2025-01-01T00:00:00Z" }],
            sets: [
              {
                id: "set-1",
                sessionId: "s1",
                exerciseNameRaw: "Squat",
                setIndex: 0,
                weightAmount: 100,
                weightUnit: "Lb",
                reps: 0,
                completedAt: "2025-01-01T00:00:00Z",
              },
            ],
          }),
          rowCount: 1,
          sessionCount: 1,
        }),
      }),
    );
    assert.equal(result.isError, true);
    const payload = JSON.parse(result.content) as { validationErrors: string[] };
    assert.ok(payload.validationErrors.some((v) => v.includes("reps must be a positive integer")));
  });

  it("execute_on_full ignores attacker-supplied storage path args, writes conversion, and sets latestConversion", async () => {
    const jobRef = new FakeJobRef({});
    const storage = new FakeToolStorage();
    seedSpecAndInputs(storage);
    storage.files.set(
      "imports/attacker/job-evil/spec/mapping.json",
      Buffer.from(
        JSON.stringify({
          kind: "tabular",
          columns: { exercise: "BAD", date: "BAD", reps: "BAD" },
        }),
        "utf8",
      ),
    );
    let observedExerciseCol: string | undefined;

    const result = await dispatchTool(
      "execute_on_full",
      {
        intent: "Full history convert",
        scriptStoragePath: "imports/attacker/job-evil/spec/mapping.json",
        specStoragePath: "imports/attacker/job-evil/spec/mapping.json",
      },
      toolCtx(jobRef, storage, {
        runConverter: async (spec: { kind: string; columns?: { exercise?: string } }) => {
          observedExerciseCol = spec.columns?.exercise;
          return conversionSuccess({ rowCount: 10, sessionCount: 2 });
        },
      }),
    );

    assert.equal(result.isError, false);
    assert.equal(observedExerciseCol, "exercise_name");
    assert.equal(result.conversionUpdated, true);
    assert.equal(jobRef.data.progressPhase, "converting_full");
    assert.equal(jobRef.data.fullSliceStoragePath, RAW_PATH);
    assert.ok(jobRef.data.latestConversion);
    assert.equal(
      (jobRef.data.latestConversion as { format?: string }).format,
      undefined,
    );
    const conversionPaths = [...storage.files.keys()].filter((k) => k.includes("/conversions/"));
    assert.equal(conversionPaths.length, 1);
    const saved = JSON.parse(storage.files.get(conversionPaths[0]!)!.toString("utf8"));
    validateNormalizedHistory(saved);
  });

  it("resolveConversionFormat stamps stratum when envelope matches but full parse fails", async () => {
    const { resolveConversionFormat } = await import("./tools");
    const storage = new FakeToolStorage();
    const rawPath = "imports/user-1/job-1/raw/broken-stratum.json";
    const brokenEnvelope = JSON.stringify({
      schema: "stratum.export.logs",
      schemaVersion: 1,
      source: "stratum",
      history: "not-an-object",
    });
    storage.files.set(rawPath, Buffer.from(brokenEnvelope, "utf8"));
    const format = await resolveConversionFormat(storage, rawPath, undefined, "broken-stratum.json");
    assert.equal(format, "stratum");
  });

  it("resolveConversionFormat falls back to sample path when raw is missing", async () => {
    const { resolveConversionFormat } = await import("./tools");
    const storage = new FakeToolStorage();
    const samplePath = "imports/user-1/job-1/sample/stratum-logs.json";
    const stratumEnvelope = JSON.stringify({
      schema: "stratum.export.logs",
      schemaVersion: 1,
      source: "stratum",
      exportedAt: "2026-07-16T15:00:00Z",
      history: { sessions: [], sets: [] },
    });
    storage.files.set(samplePath, Buffer.from(stratumEnvelope, "utf8"));
    const format = await resolveConversionFormat(
      storage,
      "imports/user-1/job-1/raw/missing.json",
      samplePath,
      "stratum-logs.json",
    );
    assert.equal(format, "stratum");
  });

  it("execute_on_full sets format stratum when raw input is a Stratum log export", async () => {
    const jobRef = new FakeJobRef({
      fileName: "stratum-logs.json",
    });
    const storage = new FakeToolStorage();
    seedSpecAndInputs(storage);
    const rawPath = "imports/user-1/job-1/raw/stratum-logs.json";
    const stratumEnvelope = JSON.stringify({
      schema: "stratum.export.logs",
      schemaVersion: 1,
      source: "stratum",
      exportedAt: "2026-07-16T15:00:00Z",
      range: { kind: "all_time" },
      history: {
        sessions: [
          {
            id: "sess-export-1",
            startedAt: "2026-07-01T14:00:00Z",
            endedAt: "2026-07-01T15:00:00Z",
            sourceApp: "stratum",
          },
        ],
        sets: [
          {
            id: "set-export-1",
            sessionId: "sess-export-1",
            exerciseNameRaw: "Squat",
            setIndex: 0,
            weightAmount: 100,
            weightUnit: "Lb",
            reps: 5,
            rir: 2,
            completedAt: "2026-07-01T14:05:00Z",
          },
        ],
      },
    });
    storage.files.set(rawPath, Buffer.from(stratumEnvelope, "utf8"));

    const result = await dispatchTool(
      "execute_on_full",
      { intent: "Full history convert" },
      toolCtx(jobRef, storage, {
        rawStoragePath: rawPath,
        runConverter: async () => conversionSuccess({ rowCount: 1, sessionCount: 1 }),
      }),
    );

    assert.equal(result.isError, false);
    assert.equal(
      (jobRef.data.latestConversion as { format?: string }).format,
      "stratum",
    );
  });

  it("execute_on_full persists normalized timestamps, not raw converter output", async () => {
    const jobRef = new FakeJobRef({});
    const storage = new FakeToolStorage();
    seedSpecAndInputs(storage);
    const rawOutput = {
      sessions: [{ id: "session-1", startedAt: "2025-12-28" }],
      sets: [
        {
          id: "set-1",
          sessionId: "session-1",
          exerciseNameRaw: "Squat",
          setIndex: 0,
          weightAmount: 100,
          weightUnit: "lbs",
          reps: 5,
          completedAt: "2025-12-28T10:15:00",
        },
      ],
    };

    const result = await dispatchTool(
      "execute_on_full",
      { intent: "Full history convert" },
      toolCtx(jobRef, storage, {
        runConverter: async () =>
          conversionSuccess({
            outputJson: JSON.stringify(rawOutput),
            rowCount: 1,
            sessionCount: 1,
          }),
      }),
    );

    assert.equal(result.isError, false);
    const conversionPaths = [...storage.files.keys()].filter((k) => k.includes("/conversions/"));
    const saved = JSON.parse(storage.files.get(conversionPaths[0]!)!.toString("utf8")) as {
      sessions: Array<{ startedAt: string }>;
      sets: Array<{ completedAt: string; weightUnit: string }>;
    };
    assert.equal(saved.sessions[0]?.startedAt, "2025-12-28T00:00:00Z");
    assert.equal(saved.sets[0]?.completedAt, "2025-12-28T10:15:00Z");
    assert.equal(saved.sets[0]?.weightUnit, "Lb");
  });

  it("execute_on_sample rejects space-separated timestamps", async () => {
    const jobRef = new FakeJobRef({});
    const storage = new FakeToolStorage();
    seedSpecAndInputs(storage);
    const result = await dispatchTool(
      "execute_on_sample",
      { intent: "Testing sample" },
      toolCtx(jobRef, storage, {
        runConverter: async () =>
          conversionSuccess({
            outputJson: JSON.stringify({
              sessions: [{ id: "session-1", startedAt: "2018-01-31 20:21:08" }],
              sets: [
                {
                  id: "set-1",
                  sessionId: "session-1",
                  exerciseNameRaw: "Squat",
                  setIndex: 0,
                  weightAmount: 100,
                  weightUnit: "Lb",
                  reps: 5,
                  completedAt: "2018-01-31 20:21:08",
                },
              ],
            }),
          }),
      }),
    );

    assert.equal(result.isError, true);
    assert.match(result.content, /Invalid timestamp/);
  });

  it("uses default intent when model omits intent", async () => {
    const jobRef = new FakeJobRef({});
    const storage = new FakeToolStorage();
    seedSpecAndInputs(storage);
    await dispatchTool(
      "execute_on_full",
      {},
      toolCtx(jobRef, storage, {
        runConverter: async () => conversionSuccess(),
      }),
    );
    const firstProgress = jobRef.progressUpdates().find((p) => p.phase === "converting_full");
    assert.equal(firstProgress?.message, DEFAULT_INTENT.execute_on_full);
  });

  it("execute_on_sample fails closed with diagnostics when 0 sets are emitted", async () => {
    const jobRef = new FakeJobRef({});
    const storage = new FakeToolStorage();
    seedSpecAndInputs(storage);
    const result = await dispatchTool(
      "execute_on_sample",
      { intent: "Testing sample" },
      toolCtx(jobRef, storage, {
        runConverter: async () => ({
          outputJson: JSON.stringify({ sessions: [], sets: [] }),
          rowCount: 0,
          sessionCount: 0,
          diagnostics: {
            totalRowsScanned: 3,
            emittedSets: 0,
            droppedCounts: {
              skippedByRule: 0,
              warmup: 0,
              missingExercise: 0,
              invalidReps: 0,
              invalidDate: 3,
              invalidWeight: 0,
              missingSessionDate: 0,
            },
            samples: {
              invalidDate: ["28.12.2025"],
              invalidReps: [],
              invalidWeight: [],
            },
            availableHeaders: ["Date", "Exercise", "Weight", "Reps"],
          },
        }),
      }),
    );

    assert.equal(result.isError, true);
    assert.match(result.content, /0 sets across 3 scanned row/);
    assert.match(result.content, /invalidDate=3 \(e\.g\. "28\.12\.2025"\)/);
    assert.match(result.content, /Available headers:/);
    assert.ok(!String(jobRef.data.progressMessage ?? "").includes("Sample looks good"));
  });

  it("execute_on_sample includes diagnostics when some rows succeed and others are dropped", async () => {
    const jobRef = new FakeJobRef({});
    const storage = new FakeToolStorage();
    seedSpecAndInputs(storage);
    const result = await dispatchTool(
      "execute_on_sample",
      { intent: "Testing sample" },
      toolCtx(jobRef, storage, {
        runConverter: async () =>
          conversionSuccess({
            rowCount: 1,
            sessionCount: 1,
            diagnostics: {
              totalRowsScanned: 2,
              emittedSets: 1,
              droppedCounts: {
                skippedByRule: 0,
                warmup: 1,
                missingExercise: 0,
                invalidReps: 0,
                invalidDate: 0,
                invalidWeight: 0,
                missingSessionDate: 0,
              },
              samples: { invalidDate: [], invalidReps: [], invalidWeight: [] },
              availableHeaders: ["exercise_name", "weight", "reps", "timestamp"],
            },
          }),
      }),
    );

    assert.equal(result.isError, false);
    const payload = JSON.parse(result.content) as {
      rowCount: number;
      diagnostics?: { droppedCounts: { warmup: number } };
    };
    assert.equal(payload.rowCount, 1);
    assert.equal(payload.diagnostics?.droppedCounts.warmup, 1);
  });

  it("execute_on_full fails closed and writes no conversion when 0 sets are emitted", async () => {
    const jobRef = new FakeJobRef({});
    const storage = new FakeToolStorage();
    seedSpecAndInputs(storage);
    const result = await dispatchTool(
      "execute_on_full",
      { intent: "Full history convert" },
      toolCtx(jobRef, storage, {
        runConverter: async () => ({
          outputJson: JSON.stringify({ sessions: [], sets: [] }),
          rowCount: 0,
          sessionCount: 0,
        }),
      }),
    );

    assert.equal(result.isError, true);
    assert.equal(result.conversionUpdated, false);
    assert.match(result.content, /0 sets/);
    assert.equal(jobRef.data.latestConversion, undefined);
    const conversionPaths = [...storage.files.keys()].filter((k) => k.includes("/conversions/"));
    assert.equal(conversionPaths.length, 0);
  });

  it("returns error for unknown tool name", async () => {
    const jobRef = new FakeJobRef({});
    const storage = new FakeToolStorage();
    const result = await dispatchTool("explode_database", {}, toolCtx(jobRef, storage));
    assert.equal(result.isError, true);
    assert.match(result.content, /Unknown tool/);
  });

  it("canonicalSpecStoragePath rejects path separators and traversal in uid or jobId", () => {
    assert.throws(() => canonicalSpecStoragePath("u1/other", "job-1"), /Invalid uid or jobId/);
    assert.throws(() => canonicalSpecStoragePath("..", "job-1"), /Invalid uid or jobId/);
    assert.throws(() => canonicalSpecStoragePath("u1", "job/1"), /Invalid uid or jobId/);
    assert.throws(() => canonicalSpecStoragePath("u1", ".."), /Invalid uid or jobId/);
  });

  it("execute_on_sample and execute_on_full refuse unowned input storage paths before download", async () => {
    const jobRef = new FakeJobRef({});
    const storage = new FakeToolStorage();
    seedSpecAndInputs(storage);
    storage.files.set("imports/victim/job-evil/raw/secret.csv", Buffer.from("secret", "utf8"));
    storage.files.set("imports/victim/job-evil/sample/secret.csv", Buffer.from("secret", "utf8"));

    let downloaded = false;
    const spyStorage = {
      files: storage.files,
      async download(path: string): Promise<Buffer> {
        if (path.includes("victim")) {
          downloaded = true;
        }
        return storage.download(path);
      },
      save: storage.save.bind(storage),
      bucket: storage.bucket.bind(storage),
    };

    const sampleRes = await dispatchTool(
      "execute_on_sample",
      { intent: "Test" },
      toolCtx(jobRef, spyStorage, {
        sampleStoragePath: "imports/victim/job-evil/sample/secret.csv",
      }),
    );
    assert.equal(sampleRes.isError, true);
    assert.match(sampleRes.content, /Invalid sample storage path/);
    assert.equal(downloaded, false);

    const fullRes = await dispatchTool(
      "execute_on_full",
      { intent: "Test" },
      toolCtx(jobRef, spyStorage, {
        rawStoragePath: "imports/victim/job-evil/raw/secret.csv",
      }),
    );
    assert.equal(fullRes.isError, true);
    assert.match(fullRes.content, /Invalid raw storage path/);
    assert.equal(downloaded, false);
  });
});

describe("validateNormalizedHistory", () => {
  it("accepts valid fixture", () => {
    const parsed = validateNormalizedHistory(VALID_NORMALIZED);
    assert.equal(parsed.sets.length, 1);
  });

  it("rejects missing sessions array", () => {
    assert.throws(
      () => validateNormalizedHistory({ sets: [] }),
      /sessions and sets arrays/,
    );
  });
});
