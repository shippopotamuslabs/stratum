/**
 * Reusable transactional daily + monthly fair-use quota under `users/{uid}/{collection}/current`.
 *
 * Lives under `users/{uid}` so `deleteAccount` cascade-deletes it cleanly.
 * The machinery (UTC keys, counter sanitizing, cap assertion, admission
 * transaction) is shared with scanQuota via `./quotaCore`; this module only
 * declares the per-callable configs and doc paths.
 */
import {
  type DailyMonthlyQuotaDoc,
  type QuotaFirestore,
  admitDailyMonthlyQuotaCore,
  assertDailyMonthlyQuotaAllowed as assertQuotaAllowedCore,
} from "./quotaCore";

export const QUOTA_DOC_ID = "current";

export type { DailyMonthlyQuotaDoc, QuotaFirestore };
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
  deps: { firestore?: QuotaFirestore; now?: Date } = {},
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
