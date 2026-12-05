/**
 * Scheduled cleanup sweep for expired Play entitlement bindings.
 *
 * Raw purchase tokens are never persisted, so live refunds/revokes are handled via
 * `handlePlayRtdn`; this sweep flips expired `playPurchaseTokens` and matching
 * `users/{uid}/entitlement/play` documents to `active: false` so stale active flags
 * are reconciled promptly even if no client sync occurred after expiry.
 */
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { PLAY_ENTITLEMENT_DOC_ID, entitlementDocPath } from "./assertEntitled";
import {
  PLAY_PURCHASE_TOKENS_COLLECTION,
  type SyncPlayDocRef,
  type SyncPlayFirestore,
  purchaseTokenBindingPath,
} from "./syncPlayEntitlement";

export const EXPIRED_RECONCILE_BATCH_LIMIT = 200;

export type ExpiredBindingCandidate = {
  tokenHash: string;
  uid: string;
  expiryTimeMillis: number;
};

export type ReconcileExpiredDeps = {
  db?: SyncPlayFirestore;
  findExpiredActiveBindings?: (
    nowMs: number,
    limit: number,
  ) => Promise<ExpiredBindingCandidate[]>;
  nowMs?: () => number;
  serverTimestamp?: () => unknown;
  batchLimit?: number;
};

async function queryExpiredBindingsFromFirestore(
  nowMs: number,
  limit: number,
): Promise<ExpiredBindingCandidate[]> {
  const snap = await getFirestore()
    .collection(PLAY_PURCHASE_TOKENS_COLLECTION)
    .where("active", "==", true)
    .where("expiryTimeMillis", "<=", nowMs)
    .limit(limit)
    .get();

  const candidates: ExpiredBindingCandidate[] = [];
  for (const doc of snap.docs) {
    const data = doc.data();
    if (
      typeof data.uid === "string" &&
      data.uid.length > 0 &&
      typeof data.expiryTimeMillis === "number" &&
      Number.isFinite(data.expiryTimeMillis)
    ) {
      candidates.push({
        tokenHash: doc.id,
        uid: data.uid,
        expiryTimeMillis: data.expiryTimeMillis,
      });
    }
  }
  return candidates;
}

export async function reconcileExpiredPlayEntitlementsWithDeps(
  deps: ReconcileExpiredDeps = {},
): Promise<{ checked: number; deactivated: number }> {
  const nowMs = (deps.nowMs ?? Date.now)();
  const db = deps.db ?? (getFirestore() as unknown as SyncPlayFirestore);
  const serverTimestamp = deps.serverTimestamp ?? (() => FieldValue.serverTimestamp());
  const batchLimit = deps.batchLimit ?? EXPIRED_RECONCILE_BATCH_LIMIT;
  const findCandidates =
    deps.findExpiredActiveBindings ?? queryExpiredBindingsFromFirestore;

  const candidates = await findCandidates(nowMs, batchLimit);
  let deactivated = 0;

  for (const candidate of candidates) {
    const tokenRef: SyncPlayDocRef = db.doc(purchaseTokenBindingPath(candidate.tokenHash));
    const entitlementRef: SyncPlayDocRef = db.doc(
      entitlementDocPath(candidate.uid, PLAY_ENTITLEMENT_DOC_ID),
    );

    const updated = await db.runTransaction(async (tx) => {
      const tokenSnap = await tx.get(tokenRef);
      const entitlementSnap = await tx.get(entitlementRef);
      if (!tokenSnap.exists) {
        return false;
      }
      const tokenData = tokenSnap.data();
      const expiry = tokenData?.expiryTimeMillis;
      if (
        tokenData?.uid !== candidate.uid ||
        tokenData?.active !== true ||
        typeof expiry !== "number" ||
        !Number.isFinite(expiry) ||
        expiry > nowMs
      ) {
        return false;
      }

      const ts = serverTimestamp();
      tx.set(tokenRef, {
        ...tokenData,
        active: false,
        updatedAt: ts,
      });

      if (entitlementSnap.exists) {
        const entData = entitlementSnap.data();
        const entExpiry = entData?.expiryTimeMillis;
        if (
          entData?.purchaseTokenHash === candidate.tokenHash &&
          entData?.active === true &&
          (typeof entExpiry !== "number" || !Number.isFinite(entExpiry) || entExpiry <= nowMs)
        ) {
          tx.set(entitlementRef, {
            ...entData,
            active: false,
            updatedAt: ts,
          });
        }
      }
      return true;
    });

    if (updated) {
      deactivated += 1;
    }
  }

  return { checked: candidates.length, deactivated };
}

export const reconcileExpiredPlayEntitlements = onSchedule("every 6 hours", async () => {
  await reconcileExpiredPlayEntitlementsWithDeps();
});
