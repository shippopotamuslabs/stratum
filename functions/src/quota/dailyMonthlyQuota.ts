/**
 * Reusable transactional daily + monthly fair-use quota under `users/{uid}/{collection}/current`.
 *
 * Lives under `users/{uid}` so `deleteAccount` cascade-deletes it cleanly.
 * The machinery (UTC keys, counter sanitizing, cap assertion, admission
 * transaction) is shared with scanQuota via `./quotaCore`; this module only
 * declares the per-callable configs and doc paths.
 */
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import {
  type DailyMonthlyQuotaDoc,
  type QuotaDocFirestore,
  type QuotaFirestore,
  admitDailyMonthlyQuotaCore,
  assertDailyMonthlyQuotaAllowed as assertQuotaAllowedCore,
  nextDailyMonthlyQuota,
  utcDayKey,
  utcMonthKey,
} from "./quotaCore";

export const QUOTA_DOC_ID = "current";

export type { DailyMonthlyQuotaDoc, QuotaDocFirestore, QuotaFirestore };
export {
  effectiveDayCount,
  effectiveMonthCount,
  nextDailyMonthlyQuota,
  utcDayKey,
  utcMonthKey,
} from "./quotaCore";

export type DailyMonthlyQuotaConfig = {
  collection: string;
  maxPerDay: number;
  maxPerMonth: number;
  label: string;
};

export const HISTORY_IMPORT_QUOTA: DailyMonthlyQuotaConfig = {
  collection: "historyImportQuota",
  maxPerDay: 5,
  maxPerMonth: 15,
  label: "history import",
};

export const PROGRAM_IMPORT_QUOTA: DailyMonthlyQuotaConfig = {
  collection: "programImportQuota",
  maxPerDay: 10,
  maxPerMonth: 30,
  label: "program import",
};

export const CUSTOM_LIFT_INFERENCE_QUOTA: DailyMonthlyQuotaConfig = {
  collection: "customLiftInferenceQuota",
  maxPerDay: 20,
  maxPerMonth: 60,
  label: "custom lift inference",
};

export const IMPORT_EQUIPMENT_INFERENCE_QUOTA: DailyMonthlyQuotaConfig = {
  collection: "importEquipmentInferenceQuota",
  maxPerDay: 20,
  maxPerMonth: 60,
  label: "equipment inference",
};

export function dailyMonthlyQuotaPath(uid: string, collection: string): string {
  return `users/${uid}/${collection}/${QUOTA_DOC_ID}`;
}

export function assertDailyMonthlyQuotaAllowed(
  doc: Partial<DailyMonthlyQuotaDoc> | undefined | null,
  monthKey: string,
  dayKey: string,
  config: DailyMonthlyQuotaConfig,
): void {
  assertQuotaAllowedCore(doc, monthKey, dayKey, config);
}

export async function admitDailyMonthlyQuota(
  uid: string,
  config: DailyMonthlyQuotaConfig,
  deps: { firestore?: QuotaDocFirestore; now?: Date } = {},
): Promise<void> {
  await admitDailyMonthlyQuotaCore({
    path: dailyMonthlyQuotaPath(uid, config.collection),
    caps: config,
    firestore: deps.firestore,
    now: deps.now,
    internalMessage: "Could not check quota. Please try again.",
    logFailure: (err) =>
      console.error(`admitDailyMonthlyQuota (${config.collection}) failed for ${uid}:`, err),
  });
}

export type SupersedingQuotaJobParams = {
  uid: string;
  jobId: string;
  jobsCollectionPath: string;
  activeStatuses: string[];
  runningStatus: string;
  alreadyRunningMessage: string;
  quotaConfig: DailyMonthlyQuotaConfig;
  isStale: (jobData: Record<string, unknown>) => boolean;
  supersededPatch: (stale: boolean) => Record<string, unknown>;
  buildJobData: (existingData: Record<string, unknown> | undefined) => Record<string, unknown>;
};

/**
 * Atomically admits a superseding job inside a single Firestore transaction:
 * reads the quota counter, all active jobs (unbounded — no `.limit()` cap),
 * and the target job doc before performing quota checks, superseding other active
 * jobs, incrementing the quota counter, and writing the admitted job doc.
 */
export async function admitSupersedingQuotaJob(
  params: SupersedingQuotaJobParams,
  deps: { firestore?: QuotaFirestore; now?: Date } = {},
): Promise<void> {
  const db = deps.firestore ?? getFirestore();
  const now = deps.now ?? new Date();
  const monthKey = utcMonthKey(now);
  const dayKey = utcDayKey(now);
  const quotaRef = db.doc(dailyMonthlyQuotaPath(params.uid, params.quotaConfig.collection));
  const jobRef = db.doc(`${params.jobsCollectionPath}/${params.jobId}`);
  const activeQuery = db
    .collection(params.jobsCollectionPath)
    .where("status", "in", params.activeStatuses);

  try {
    await db.runTransaction(async (tx) => {
      // Firestore requires all reads before any write in the transaction.
      const quotaSnap = await tx.get(quotaRef);
      const activeSnap = await tx.get(activeQuery);
      const existing = await tx.get(jobRef);

      const quotaData = quotaSnap.exists
        ? (quotaSnap.data() as Partial<DailyMonthlyQuotaDoc>)
        : undefined;
      assertDailyMonthlyQuotaAllowed(quotaData, monthKey, dayKey, params.quotaConfig);

      const existingData = existing.exists
        ? (existing.data() as Record<string, unknown>)
        : undefined;
      if (
        existingData?.status === params.runningStatus &&
        !params.isStale(existingData)
      ) {
        throw new HttpsError("failed-precondition", params.alreadyRunningMessage);
      }

      for (const doc of activeSnap.docs) {
        if (doc.id === params.jobId) {
          continue;
        }
        const stale = params.isStale(doc.data() as Record<string, unknown>);
        tx.update(doc.ref, params.supersededPatch(stale));
      }

      const next = nextDailyMonthlyQuota(quotaData, monthKey, dayKey);
      tx.set(
        quotaRef,
        {
          monthKey: next.monthKey,
          dayKey: next.dayKey,
          monthCount: next.monthCount,
          dayCount: next.dayCount,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );

      tx.set(jobRef, params.buildJobData(existingData), { merge: true });
    });
  } catch (err) {
    if (err instanceof HttpsError) {
      throw err;
    }
    console.error(
      `admitSupersedingQuotaJob (${params.jobsCollectionPath}) failed for ${params.uid}:`,
      err,
    );
    throw new HttpsError("internal", "Could not start job. Please try again.");
  }
}
