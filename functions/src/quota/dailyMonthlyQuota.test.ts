import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CUSTOM_LIFT_INFERENCE_QUOTA,
  HISTORY_IMPORT_QUOTA,
  IMPORT_EQUIPMENT_INFERENCE_QUOTA,
  PROGRAM_IMPORT_QUOTA,
  admitDailyMonthlyQuota,
  assertDailyMonthlyQuotaAllowed,
  dailyMonthlyQuotaPath,
  nextDailyMonthlyQuota,
  utcDayKey,
  utcMonthKey,
  type QuotaFirestore,
} from "./dailyMonthlyQuota";
import {
  MAX_EXERCISE_NAME_LENGTH,
  normalizeInferenceExerciseInputs,
} from "../import/inferenceInput";

function createFakeQuotaDb(
  initial: Record<string, Record<string, unknown>> = {},
): { db: QuotaFirestore; docs: Map<string, Record<string, unknown>> } {
  const docs = new Map<string, Record<string, unknown>>(
    Object.entries(initial).map(([k, v]) => [k, { ...v }]),
  );
  const db = {
    doc(path: string) {
      return { path };
    },
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const staged = new Map<string, Record<string, unknown>>();
      const tx = {
        async get(ref: { path: string }) {
          const data = staged.get(ref.path) ?? docs.get(ref.path);
          return {
            exists: data !== undefined,
            data: () => (data ? { ...data } : undefined),
          };
        },
        set(ref: { path: string }, data: Record<string, unknown>) {
          staged.set(ref.path, { ...data });
        },
      };
      const res = await fn(tx);
      for (const [k, v] of staged.entries()) {
        docs.set(k, v);
      }
      return res;
    },
  } as unknown as QuotaFirestore;
  return { db, docs };
}

describe("dailyMonthlyQuota", () => {
  const now = new Date("2026-08-14T20:00:00.000Z");
  const monthKey = utcMonthKey(now);
  const dayKey = utcDayKey(now);

  it("exposes expected caps for imports and inference", () => {
    assert.deepEqual(HISTORY_IMPORT_QUOTA, {
      collection: "historyImportQuota",
      maxPerDay: 5,
      maxPerMonth: 15,
      label: "history import",
    });
    assert.equal(PROGRAM_IMPORT_QUOTA.maxPerDay, 10);
    assert.equal(PROGRAM_IMPORT_QUOTA.maxPerMonth, 30);
    assert.equal(CUSTOM_LIFT_INFERENCE_QUOTA.maxPerDay, 20);
    assert.equal(IMPORT_EQUIPMENT_INFERENCE_QUOTA.maxPerDay, 20);
  });

  it("rolls over day and month counters cleanly", () => {
    const prev = {
      monthKey: "2026-07",
      dayKey: "2026-07-31",
      monthCount: 15,
      dayCount: 5,
    };
    assert.doesNotThrow(() =>
      assertDailyMonthlyQuotaAllowed(prev, monthKey, dayKey, HISTORY_IMPORT_QUOTA),
    );
    assert.deepEqual(nextDailyMonthlyQuota(prev, monthKey, dayKey), {
      monthKey,
      dayKey,
      monthCount: 1,
      dayCount: 1,
    });
  });

  it("admits up to daily cap then throws resource-exhausted", async () => {
    const { db, docs } = createFakeQuotaDb();
    for (let i = 0; i < HISTORY_IMPORT_QUOTA.maxPerDay; i += 1) {
      await admitDailyMonthlyQuota("u1", HISTORY_IMPORT_QUOTA, { firestore: db, now });
    }
    const stored = docs.get(dailyMonthlyQuotaPath("u1", HISTORY_IMPORT_QUOTA.collection));
    assert.equal(stored?.dayCount, HISTORY_IMPORT_QUOTA.maxPerDay);
    assert.equal(stored?.monthCount, HISTORY_IMPORT_QUOTA.maxPerDay);

    await assert.rejects(
      () => admitDailyMonthlyQuota("u1", HISTORY_IMPORT_QUOTA, { firestore: db, now }),
      (err: { code?: string }) => {
        assert.equal(err.code, "resource-exhausted");
        return true;
      },
    );
  });

  it("enforces monthly cap even on a fresh UTC day", async () => {
    const { db } = createFakeQuotaDb({
      [dailyMonthlyQuotaPath("u1", HISTORY_IMPORT_QUOTA.collection)]: {
        monthKey,
        dayKey: "2026-08-13",
        monthCount: HISTORY_IMPORT_QUOTA.maxPerMonth,
        dayCount: 0,
      },
    });
    await assert.rejects(
      () => admitDailyMonthlyQuota("u1", HISTORY_IMPORT_QUOTA, { firestore: db, now }),
      (err: { code?: string }) => {
        assert.equal(err.code, "resource-exhausted");
        return true;
      },
    );
  });
});

describe("normalizeInferenceExerciseInputs", () => {
  it("deduplicates valid names and preserves positive integer set counts", () => {
    assert.deepEqual(
      normalizeInferenceExerciseInputs(
        [
          { name: " Bench Press ", loggedSetCount: 4.9 },
          { name: "Bench Press", loggedSetCount: 2 },
          { name: "Squat", loggedSetCount: 0 },
        ],
        75,
      ),
      [
        { name: "Bench Press", loggedSetCount: 4 },
        { name: "Squat", loggedSetCount: 1 },
      ],
    );
  });

  it("rejects names exceeding MAX_EXERCISE_NAME_LENGTH", () => {
    assert.throws(
      () =>
        normalizeInferenceExerciseInputs(
          [{ name: "x".repeat(MAX_EXERCISE_NAME_LENGTH + 1) }],
          75,
        ),
      (err: { code?: string }) => {
        assert.equal(err.code, "invalid-argument");
        return true;
      },
    );
  });

  it("rejects empty or oversized batches", () => {
    assert.throws(
      () => normalizeInferenceExerciseInputs([], 75),
      (err: { code?: string }) => {
        assert.equal(err.code, "invalid-argument");
        return true;
      },
    );
    assert.throws(
      () =>
        normalizeInferenceExerciseInputs(
          Array.from({ length: 76 }, (_, i) => ({ name: `Lift ${i}` })),
          75,
        ),
      (err: { code?: string }) => {
        assert.equal(err.code, "invalid-argument");
        return true;
      },
    );
  });
});
