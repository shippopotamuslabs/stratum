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
} from "./dailyMonthlyQuota";
import { createInMemoryQuotaFirestore } from "./inMemoryQuotaFirestore";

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
    const { db, docs } = createInMemoryQuotaFirestore();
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
    const { db } = createInMemoryQuotaFirestore({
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

