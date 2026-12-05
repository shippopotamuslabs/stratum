import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  admitHistoryImportJob,
  assertOwnedImportStoragePaths,
  parseOwnedImportPath,
} from "./startImport";
import {
  HISTORY_IMPORT_QUOTA,
  dailyMonthlyQuotaPath,
  utcDayKey,
  utcMonthKey,
} from "../quota/dailyMonthlyQuota";
import { createInMemoryQuotaFirestore } from "../quota/inMemoryQuotaFirestore";

describe("assertOwnedImportStoragePaths", () => {
  const uid = "user-abc";
  const jobId = "job-1";

  it("accepts canonical raw + sample paths under imports/{uid}/{jobId}/", () => {
    assert.doesNotThrow(() =>
      assertOwnedImportStoragePaths(
        uid,
        `imports/${uid}/${jobId}/raw/export.csv`,
        `imports/${uid}/${jobId}/sample/export.csv`,
      ),
    );
  });

  it("rejects rawStoragePath outside the caller's prefix", () => {
    assert.throws(
      () =>
        assertOwnedImportStoragePaths(
          uid,
          "imports/other-user/job-1/raw/export.csv",
          `imports/${uid}/job-1/sample/export.csv`,
        ),
      (err: { code?: string; message?: string }) => {
        assert.equal(err.code, "invalid-argument");
        assert.match(String(err.message), /must start with imports\/user-abc\//);
        return true;
      },
    );
  });

  it("rejects sampleStoragePath outside the caller's prefix", () => {
    assert.throws(
      () =>
        assertOwnedImportStoragePaths(
          uid,
          `imports/${uid}/job-1/raw/export.csv`,
          "imports/evil/job-1/sample/export.csv",
        ),
      (err: { code?: string }) => {
        assert.equal(err.code, "invalid-argument");
        return true;
      },
    );
  });

  it("rejects paths that only partially match the prefix", () => {
    assert.throws(
      () =>
        assertOwnedImportStoragePaths(
          uid,
          `imports/${uid}X/job-1/raw.csv`,
          `imports/${uid}/job-1/sample.csv`,
        ),
      (err: { code?: string }) => {
        assert.equal(err.code, "invalid-argument");
        return true;
      },
    );
  });

  it("rejects path traversal", () => {
    assert.throws(
      () =>
        assertOwnedImportStoragePaths(
          uid,
          `imports/${uid}/job-1/raw/../../other/secret.csv`,
          `imports/${uid}/job-1/sample/export.csv`,
        ),
      (err: { code?: string; message?: string }) => {
        assert.equal(err.code, "invalid-argument");
        assert.match(String(err.message), /traversal/i);
        return true;
      },
    );
  });

  it("rejects wrong kind folder (raw path under sample/)", () => {
    assert.throws(
      () =>
        assertOwnedImportStoragePaths(
          uid,
          `imports/${uid}/job-1/sample/export.csv`,
          `imports/${uid}/job-1/sample/export.csv`,
        ),
      (err: { code?: string; message?: string }) => {
        assert.equal(err.code, "invalid-argument");
        assert.match(String(err.message), /\/raw\//);
        return true;
      },
    );
  });

  it("rejects mismatched jobId between raw and sample", () => {
    assert.throws(
      () =>
        assertOwnedImportStoragePaths(
          uid,
          `imports/${uid}/job-1/raw/export.csv`,
          `imports/${uid}/job-2/sample/export.csv`,
        ),
      (err: { code?: string; message?: string }) => {
        assert.equal(err.code, "invalid-argument");
        assert.match(String(err.message), /same jobId/);
        return true;
      },
    );
  });

  it("rejects absolute paths", () => {
    assert.throws(
      () =>
        parseOwnedImportPath(
          uid,
          `/imports/${uid}/job-1/raw/export.csv`,
          "raw",
        ),
      (err: { code?: string }) => {
        assert.equal(err.code, "invalid-argument");
        return true;
      },
    );
  });

  it("rejects invalid jobId characters", () => {
    assert.throws(
      () =>
        parseOwnedImportPath(
          uid,
          `imports/${uid}/job id/raw/export.csv`,
          "raw",
        ),
      (err: { code?: string }) => {
        assert.equal(err.code, "invalid-argument");
        return true;
      },
    );
  });
});

describe("admitHistoryImportJob", () => {
  const uid = "user-abc";
  const now = new Date("2026-08-14T20:00:00.000Z");

  it("supersedes >5 active jobs and increments quota in a single transaction", async () => {
    const freshUpdatedAt = { toMillis: () => Date.now() };
    const initial: Record<string, Record<string, unknown>> = {};
    for (let i = 1; i <= 7; i += 1) {
      initial[`users/${uid}/importJobs/old-${i}`] = {
        status: i % 2 === 0 ? "agent_running" : "pending_agent",
        updatedAt: freshUpdatedAt,
      };
    }
    const fake = createInMemoryQuotaFirestore(initial);

    await admitHistoryImportJob(
      {
        uid,
        jobId: "new-job",
        rawStoragePath: `imports/${uid}/new-job/raw/export.csv`,
        sampleStoragePath: `imports/${uid}/new-job/sample/export.csv`,
        fallbackWeightUnit: "Lb",
      },
      { firestore: fake.db, now },
    );

    assert.equal(fake.getTransactionCount(), 1);
    assert.deepEqual(fake.getLimitUsedOnQueries(), [undefined]);
    for (let i = 1; i <= 7; i += 1) {
      assert.equal(fake.docs.get(`users/${uid}/importJobs/old-${i}`)?.status, "failed");
    }
    assert.equal(fake.docs.get(`users/${uid}/importJobs/new-job`)?.status, "pending_agent");
    assert.equal(
      fake.docs.get(dailyMonthlyQuotaPath(uid, HISTORY_IMPORT_QUOTA.collection))?.dayCount,
      1,
    );
  });

  it("rejects quota exhaustion before superseding existing active jobs", async () => {
    const freshUpdatedAt = { toMillis: () => Date.now() };
    const fake = createInMemoryQuotaFirestore({
      [`users/${uid}/importJobs/old-1`]: { status: "pending_agent", updatedAt: freshUpdatedAt },
      [dailyMonthlyQuotaPath(uid, HISTORY_IMPORT_QUOTA.collection)]: {
        monthKey: utcMonthKey(now),
        dayKey: utcDayKey(now),
        monthCount: HISTORY_IMPORT_QUOTA.maxPerDay,
        dayCount: HISTORY_IMPORT_QUOTA.maxPerDay,
      },
    });

    await assert.rejects(
      () =>
        admitHistoryImportJob(
          {
            uid,
            jobId: "new-job",
            rawStoragePath: `imports/${uid}/new-job/raw/export.csv`,
            sampleStoragePath: `imports/${uid}/new-job/sample/export.csv`,
            fallbackWeightUnit: "Lb",
          },
          { firestore: fake.db, now },
        ),
      (err: { code?: string }) => err.code === "resource-exhausted",
    );

    assert.equal(fake.docs.get(`users/${uid}/importJobs/old-1`)?.status, "pending_agent");
    assert.equal(fake.docs.get(`users/${uid}/importJobs/new-job`), undefined);
  });

  it("rejects retrying a non-stale running job without consuming quota", async () => {
    const freshUpdatedAt = { toMillis: () => Date.now() };
    const fake = createInMemoryQuotaFirestore({
      [`users/${uid}/importJobs/job-1`]: { status: "agent_running", updatedAt: freshUpdatedAt },
      [`users/${uid}/importJobs/old-2`]: { status: "pending_agent", updatedAt: freshUpdatedAt },
    });

    await assert.rejects(
      () =>
        admitHistoryImportJob(
          {
            uid,
            jobId: "job-1",
            rawStoragePath: `imports/${uid}/job-1/raw/export.csv`,
            sampleStoragePath: `imports/${uid}/job-1/sample/export.csv`,
            fallbackWeightUnit: "Lb",
          },
          { firestore: fake.db, now },
        ),
      (err: { code?: string }) => err.code === "failed-precondition",
    );

    assert.equal(fake.docs.get(`users/${uid}/importJobs/old-2`)?.status, "pending_agent");
    assert.equal(
      fake.docs.get(dailyMonthlyQuotaPath(uid, HISTORY_IMPORT_QUOTA.collection)),
      undefined,
    );
  });
});
