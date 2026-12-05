/**
 * Daily + monthly fair-use quota for increment-scan (photo-to-tiers) calls.
 *
 * Caps are 30 scans per uid per UTC calendar month and 10 scans per uid per
 * UTC calendar day. Every admitted callable invocation consumes budget, even
 * when the model later returns an empty scan (compute abuse).
 *
 * Doc path: `users/{uid}/incrementsScanQuota/current`
 * Fields: `{ monthKey: "YYYY-MM", dayKey: "YYYY-MM-DD", monthCount, dayCount, updatedAt }`
 *
 * Admission (read + cap check + increment) is a single Firestore transaction
 * owned by `admitIncrementScan`, called from `inferEquipmentIncrements`
 * after payload validation and the fail-closed secret check, so retries and
 * misconfigured calls never double-spend or spend budget.
 *
 * The quota machinery itself lives in `../quota/quotaCore`, shared with the
 * import/inference quotas; this module only binds the scan caps, path, and
 * messages.
 */
import {
  type DailyMonthlyQuotaDoc,
  type QuotaDocFirestore,
  admitDailyMonthlyQuotaCore,
  assertDailyMonthlyQuotaAllowed,
} from "../quota/quotaCore";

/** Increment scans allowed per uid per UTC calendar month. */
export const MAX_SCANS_PER_MONTH = 30;

/** Increment scans allowed per uid per UTC calendar day. */
export const MAX_SCANS_PER_DAY = 10;

export const SCAN_QUOTA_DOC_ID = "current";

export type ScanQuotaDoc = DailyMonthlyQuotaDoc;

/** Minimal Firestore surface used for quota admission (fakes stay small). */
export type ScanQuotaFirestore = QuotaDocFirestore;

export { utcDayKey, utcMonthKey } from "../quota/quotaCore";

export function scanQuotaPath(uid: string): string {
  return `users/${uid}/incrementsScanQuota/${SCAN_QUOTA_DOC_ID}`;
}

const SCAN_CAPS = {
  maxPerMonth: MAX_SCANS_PER_MONTH,
  maxPerDay: MAX_SCANS_PER_DAY,
  label: "scan",
};

/**
 * Throws `resource-exhausted` when the caller is at either the monthly or the
 * daily scan cap. Pure (no Firestore) so cap enforcement is unit-testable.
 */
export function assertScanQuotaAllowed(
  doc: Partial<ScanQuotaDoc> | undefined | null,
  monthKey: string,
  dayKey: string,
): void {
  assertDailyMonthlyQuotaAllowed(doc, monthKey, dayKey, SCAN_CAPS);
}

/**
 * Admits one increment scan for [uid]: runs the read + cap check + counter
 * increment in a single Firestore transaction. Throws `resource-exhausted`
 * at either cap; anything else surfaces as `internal`.
 */
export async function admitIncrementScan(
  uid: string,
  deps: { firestore?: ScanQuotaFirestore; now?: Date } = {},
): Promise<void> {
  await admitDailyMonthlyQuotaCore({
    path: scanQuotaPath(uid),
    caps: SCAN_CAPS,
    firestore: deps.firestore,
    now: deps.now,
    internalMessage: "Could not check scan quota. Please try again.",
    logFailure: (err) =>
      console.error(`admitIncrementScan transaction failed for ${uid}:`, err),
  });
}
