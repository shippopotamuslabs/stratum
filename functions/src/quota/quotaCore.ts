/**
 * Shared daily + monthly fair-use quota machinery.
 *
 * One implementation of the UTC day/month keys, counter sanitizing, effective-count
 * reads, cap assertion, and the read-check-increment admission transaction. Callers
 * (dailyMonthlyQuota, scanQuota, synthesisQuota) supply their own doc path, caps,
 * and messages; the stored doc shape is identical everywhere:
 * `{ monthKey: "YYYY-MM", dayKey: "YYYY-MM-DD", monthCount, dayCount, updatedAt }`.
 */
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import type { DocumentReference, Query, Transaction } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";

export type DailyMonthlyQuotaDoc = {
  monthKey: string;
  dayKey: string;
  monthCount: number;
  dayCount: number;
};

/** Minimal Firestore surface used for quota admission (fakes stay small). */
export type QuotaFirestore = {
  doc(path: string): DocumentReference;
  collection(path: string): Query;
  runTransaction<T>(updateFunction: (tx: Transaction) => Promise<T>): Promise<T>;
};

/** The doc + transaction surface job-admission callers depend on. */
export type QuotaDocFirestore = Pick<QuotaFirestore, "doc" | "runTransaction">;

export type DailyMonthlyQuotaCaps = {
  maxPerDay: number;
  maxPerMonth: number;
  /** Noun used in cap messages, e.g. "scan" → "Monthly scan limit reached". */
  label: string;
};

/** UTC calendar month key, e.g. `"2026-07"`. */
export function utcMonthKey(date: Date = new Date()): string {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + 1;
  return `${y.toString().padStart(4, "0")}-${m.toString().padStart(2, "0")}`;
}

/** UTC calendar day key, e.g. `"2026-07-14"`. */
export function utcDayKey(date: Date = new Date()): string {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + 1;
  const d = date.getUTCDate();
  return (
    `${y.toString().padStart(4, "0")}-${m.toString().padStart(2, "0")}-` +
    `${d.toString().padStart(2, "0")}`
  );
}

/** Stored counters are trusted only as finite non-negative integers. */
export function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.floor(value);
}

/** Effective count for [monthKey]. Missing/rolled month → 0. */
export function effectiveMonthCount(
  doc: Partial<DailyMonthlyQuotaDoc> | undefined | null,
  monthKey: string,
): number {
  if (!doc || doc.monthKey !== monthKey) {
    return 0;
  }
  return nonNegInt(doc.monthCount);
}

/** Effective count for [dayKey]. Missing/rolled day → 0. */
export function effectiveDayCount(
  doc: Partial<DailyMonthlyQuotaDoc> | undefined | null,
  dayKey: string,
): number {
  if (!doc || doc.dayKey !== dayKey) {
    return 0;
  }
  return nonNegInt(doc.dayCount);
}

/**
 * Throws `resource-exhausted` when the caller is at either cap. Pure (no
 * Firestore) so cap enforcement is unit-testable.
 */
export function assertDailyMonthlyQuotaAllowed(
  doc: Partial<DailyMonthlyQuotaDoc> | undefined | null,
  monthKey: string,
  dayKey: string,
  caps: DailyMonthlyQuotaCaps,
): void {
  if (effectiveMonthCount(doc, monthKey) >= caps.maxPerMonth) {
    throw new HttpsError(
      "resource-exhausted",
      `Monthly ${caps.label} limit reached (${caps.maxPerMonth} per month). Try again next month.`,
    );
  }
  if (effectiveDayCount(doc, dayKey) >= caps.maxPerDay) {
    throw new HttpsError(
      "resource-exhausted",
      `Daily ${caps.label} limit reached (${caps.maxPerDay} per day). Try again tomorrow.`,
    );
  }
}

/** Next stored shape after one admission in [monthKey]/[dayKey]. */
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

/**
 * Admits one call against the quota doc at [path]: read + cap check + counter
 * increment in a single Firestore transaction. Cap errors pass through as
 * `resource-exhausted`; anything else is logged via [logFailure] and surfaces
 * as `internal` with [internalMessage].
 */
export async function admitDailyMonthlyQuotaCore(args: {
  path: string;
  caps: DailyMonthlyQuotaCaps;
  firestore?: QuotaDocFirestore;
  now?: Date;
  internalMessage: string;
  logFailure: (err: unknown) => void;
}): Promise<void> {
  const db = args.firestore ?? getFirestore();
  const now = args.now ?? new Date();
  const monthKey = utcMonthKey(now);
  const dayKey = utcDayKey(now);
  const quotaRef = db.doc(args.path);

  try {
    await db.runTransaction(async (tx) => {
      const quotaSnap = await tx.get(quotaRef);
      const quotaData = quotaSnap.exists
        ? (quotaSnap.data() as Partial<DailyMonthlyQuotaDoc>)
        : undefined;
      assertDailyMonthlyQuotaAllowed(quotaData, monthKey, dayKey, args.caps);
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
    args.logFailure(err);
    throw new HttpsError("internal", args.internalMessage);
  }
}
