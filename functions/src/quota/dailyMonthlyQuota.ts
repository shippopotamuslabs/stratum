/**
 * Reusable transactional daily + monthly fair-use quota under `users/{uid}/{collection}/current`.
 *
 * Lives under `users/{uid}` so `deleteAccount` cascade-deletes it cleanly.
 */
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import type { DocumentReference, Query, Transaction } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";

export const QUOTA_DOC_ID = "current";

export type DailyMonthlyQuotaDoc = {
  monthKey: string;
  dayKey: string;
  monthCount: number;
  dayCount: number;
};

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

export type QuotaFirestore = {
  doc(path: string): DocumentReference;
  collection(path: string): Query;
  runTransaction<T>(updateFunction: (tx: Transaction) => Promise<T>): Promise<T>;
};

export type QuotaDocFirestore = Pick<QuotaFirestore, "doc" | "runTransaction">;

export function utcMonthKey(date: Date = new Date()): string {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + 1;
  return `${y.toString().padStart(4, "0")}-${m.toString().padStart(2, "0")}`;
}

export function utcDayKey(date: Date = new Date()): string {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + 1;
  const d = date.getUTCDate();
  return (
    `${y.toString().padStart(4, "0")}-${m.toString().padStart(2, "0")}-` +
    `${d.toString().padStart(2, "0")}`
  );
}

export function dailyMonthlyQuotaPath(uid: string, collection: string): string {
  return `users/${uid}/${collection}/${QUOTA_DOC_ID}`;
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.floor(value);
}

export function effectiveMonthCount(
  doc: Partial<DailyMonthlyQuotaDoc> | undefined | null,
  monthKey: string,
): number {
  if (!doc || doc.monthKey !== monthKey) {
    return 0;
  }
  return nonNegInt(doc.monthCount);
}

export function effectiveDayCount(
  doc: Partial<DailyMonthlyQuotaDoc> | undefined | null,
  dayKey: string,
): number {
  if (!doc || doc.dayKey !== dayKey) {
    return 0;
  }
  return nonNegInt(doc.dayCount);
}

export function assertDailyMonthlyQuotaAllowed(
  doc: Partial<DailyMonthlyQuotaDoc> | undefined | null,
  monthKey: string,
  dayKey: string,
  config: DailyMonthlyQuotaConfig,
): void {
  if (effectiveMonthCount(doc, monthKey) >= config.maxPerMonth) {
    throw new HttpsError(
      "resource-exhausted",
      `Monthly ${config.label} limit reached (${config.maxPerMonth} per month). Try again next month.`,
    );
  }
  if (effectiveDayCount(doc, dayKey) >= config.maxPerDay) {
    throw new HttpsError(
      "resource-exhausted",
      `Daily ${config.label} limit reached (${config.maxPerDay} per day). Try again tomorrow.`,
    );
  }
}

export function nextDailyMonthlyQuota(
  doc: Partial<DailyMonthlyQuotaDoc> | undefined | null,
  monthKey: string,
  dayKey: string,
): DailyMonthlyQuotaDoc {
  return {
    monthKey,
    dayKey,
    monthCount: effectiveMonthCount(doc, monthKey) + 1,
    dayCount: effectiveDayCount(doc, dayKey) + 1,
  };
}

export async function admitDailyMonthlyQuota(
  uid: string,
  config: DailyMonthlyQuotaConfig,
  deps: { firestore?: QuotaDocFirestore; now?: Date } = {},
): Promise<void> {
  const db = deps.firestore ?? getFirestore();
  const now = deps.now ?? new Date();
  const monthKey = utcMonthKey(now);
  const dayKey = utcDayKey(now);
  const quotaRef = db.doc(dailyMonthlyQuotaPath(uid, config.collection));

  try {
    await db.runTransaction(async (tx) => {
      const quotaSnap = await tx.get(quotaRef);
      const quotaData = quotaSnap.exists
        ? (quotaSnap.data() as Partial<DailyMonthlyQuotaDoc>)
        : undefined;
      assertDailyMonthlyQuotaAllowed(quotaData, monthKey, dayKey, config);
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
    });
  } catch (err) {
    if (err instanceof HttpsError) {
      throw err;
    }
    console.error(`admitDailyMonthlyQuota (${config.collection}) failed for ${uid}:`, err);
    throw new HttpsError("internal", "Could not check quota. Please try again.");
  }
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
