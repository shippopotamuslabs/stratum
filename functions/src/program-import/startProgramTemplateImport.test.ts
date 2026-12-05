import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { admitProgramTemplateImportJob } from "./startProgramTemplateImport";
import {
  PROGRAM_IMPORT_QUOTA,
  dailyMonthlyQuotaPath,
  utcDayKey,
  utcMonthKey,
} from "../quota/dailyMonthlyQuota";
import { createInMemoryQuotaFirestore } from "../quota/inMemoryQuotaFirestore";

describe("admitProgramTemplateImportJob", () => {
  const uid = "user-xyz";
  const now = new Date("2026-08-14T20:00:00.000Z");

  it("supersedes >5 active jobs and increments quota in a single transaction", async () => {
    const freshUpdatedAt = { toMillis: () => Date.now() };
    const initial: Record<string, Record<string, unknown>> = {};
    for (let i = 1; i <= 7; i += 1) {
      initial[`users/${uid}/programImportJobs/old-${i}`] = {
        status: i % 2 === 0 ? "running" : "pending",
        updatedAt: freshUpdatedAt,
      };
    }
    const fake = createInMemoryQuotaFirestore(initial);

    await admitProgramTemplateImportJob(
      {
        uid,
        jobId: "new-prog",
        rawStoragePath: `programImports/${uid}/new-prog/raw/plan.pdf`,
        fileName: "plan.pdf",
      },
      { firestore: fake.db, now },
    );

    assert.equal(fake.getTransactionCount(), 1);
    assert.deepEqual(fake.getLimitUsedOnQueries(), [undefined]);
    for (let i = 1; i <= 7; i += 1) {
      assert.equal(fake.docs.get(`users/${uid}/programImportJobs/old-${i}`)?.status, "failed");
    }
    assert.equal(fake.docs.get(`users/${uid}/programImportJobs/new-prog`)?.status, "pending");
    assert.equal(
      fake.docs.get(dailyMonthlyQuotaPath(uid, PROGRAM_IMPORT_QUOTA.collection))?.dayCount,
      1,
    );
  });

  it("rejects quota exhaustion before superseding existing active jobs", async () => {
    const freshUpdatedAt = { toMillis: () => Date.now() };
    const fake = createInMemoryQuotaFirestore({
      [`users/${uid}/programImportJobs/old-1`]: { status: "pending", updatedAt: freshUpdatedAt },
      [dailyMonthlyQuotaPath(uid, PROGRAM_IMPORT_QUOTA.collection)]: {
        monthKey: utcMonthKey(now),
        dayKey: utcDayKey(now),
        monthCount: PROGRAM_IMPORT_QUOTA.maxPerDay,
        dayCount: PROGRAM_IMPORT_QUOTA.maxPerDay,
      },
    });

    await assert.rejects(
      () =>
        admitProgramTemplateImportJob(
          {
            uid,
            jobId: "new-prog",
            rawStoragePath: `programImports/${uid}/new-prog/raw/plan.pdf`,
          },
          { firestore: fake.db, now },
        ),
      (err: { code?: string }) => err.code === "resource-exhausted",
    );

    assert.equal(fake.docs.get(`users/${uid}/programImportJobs/old-1`)?.status, "pending");
    assert.equal(fake.docs.get(`users/${uid}/programImportJobs/new-prog`), undefined);
  });

  it("rejects retrying a non-stale running job without consuming quota", async () => {
    const freshUpdatedAt = { toMillis: () => Date.now() };
    const fake = createInMemoryQuotaFirestore({
      [`users/${uid}/programImportJobs/prog-1`]: { status: "running", updatedAt: freshUpdatedAt },
      [`users/${uid}/programImportJobs/old-2`]: { status: "pending", updatedAt: freshUpdatedAt },
    });

    await assert.rejects(
      () =>
        admitProgramTemplateImportJob(
          {
            uid,
            jobId: "prog-1",
            rawStoragePath: `programImports/${uid}/prog-1/raw/plan.pdf`,
          },
          { firestore: fake.db, now },
        ),
      (err: { code?: string }) => err.code === "failed-precondition",
    );

    assert.equal(fake.docs.get(`users/${uid}/programImportJobs/old-2`)?.status, "pending");
    assert.equal(
      fake.docs.get(dailyMonthlyQuotaPath(uid, PROGRAM_IMPORT_QUOTA.collection)),
      undefined,
    );
  });
});
