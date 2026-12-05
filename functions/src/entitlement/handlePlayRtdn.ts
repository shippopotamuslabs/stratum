/**
 * Pub/Sub receiver for Google Play Real-time Developer Notifications (RTDN).
 *
 * Play publishes subscription lifecycle events (revocations, refunds, expirations, renewals,
 * holds, grace periods) to `play-billing-rtdn`. Because Stratum does not store raw purchase
 * tokens, RTDN is the primary server-side path that propagates revocations/voids immediately
 * without waiting for a client sync.
 */
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { onMessagePublished } from "firebase-functions/v2/pubsub";
import { PLAY_ENTITLEMENT_DOC_ID, entitlementDocPath } from "./assertEntitled";
import {
  PLAY_PACKAGE_NAME,
  type PlaySubscriptionSnapshot,
  verifyPlayPurchaseToken,
} from "./playPublisher";
import {
  type SyncPlayFirestore,
  expectedObfuscatedAccountId,
  hashPurchaseToken,
  playBindingWriteData,
  playEntitlementWriteData,
  purchaseTokenBindingPath,
} from "./syncPlayEntitlement";

export const PLAY_RTDN_TOPIC = "play-billing-rtdn";

/** A purchase token counts only when it is a non-empty string. */
function extractPurchaseToken(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

export type PlayRtdnNotification = {
  packageName: string;
  purchaseToken?: string;
  notificationType?: number;
  isVoided?: boolean;
  isTest?: boolean;
};

/**
 * Decode a Play RTDN message payload (either an already-parsed object or a base64 JSON string).
 * Returns null if malformed or for a different Android package.
 */
export function parsePlayRtdnPayload(raw: unknown): PlayRtdnNotification | null {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      return null;
    }
    try {
      const decoded = Buffer.from(trimmed, "base64").toString("utf8");
      obj = JSON.parse(decoded);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return null;
  }
  const rec = obj as Record<string, unknown>;
  if (rec.packageName !== PLAY_PACKAGE_NAME) {
    return null;
  }

  if (rec.testNotification && typeof rec.testNotification === "object") {
    return { packageName: PLAY_PACKAGE_NAME, isTest: true };
  }

  const sub = rec.subscriptionNotification;
  if (sub && typeof sub === "object") {
    const subRec = sub as Record<string, unknown>;
    const token = extractPurchaseToken(subRec.purchaseToken);
    const notificationType =
      typeof subRec.notificationType === "number" ? subRec.notificationType : undefined;
    if (token) {
      return { packageName: PLAY_PACKAGE_NAME, purchaseToken: token, notificationType };
    }
  }

  const voided = rec.voidedPurchaseNotification;
  if (voided && typeof voided === "object") {
    const voidedRec = voided as Record<string, unknown>;
    const token = extractPurchaseToken(voidedRec.purchaseToken);
    if (token) {
      return { packageName: PLAY_PACKAGE_NAME, purchaseToken: token, isVoided: true };
    }
  }

  return null;
}

export type ProcessPlayRtdnDeps = {
  db?: SyncPlayFirestore;
  verifyPurchaseToken?: (purchaseToken: string, nowMs: number) => Promise<PlaySubscriptionSnapshot>;
  nowMs?: () => number;
  serverTimestamp?: () => unknown;
};

export type ProcessPlayRtdnResult = {
  handled: boolean;
  reason: "ignored" | "unknown-token" | "owner-changed" | "stale-token" | "updated";
  active?: boolean;
};

/**
 * Re-verify the Play subscription named in an RTDN message and update the bound user's
 * entitlement + token binding docs inside a Firestore transaction.
 *
 * PlayPublisherError is allowed to throw so Pub/Sub retries transient Play API outages.
 */
export async function processPlayRtdnWithDeps(
  notification: PlayRtdnNotification,
  deps: ProcessPlayRtdnDeps = {},
): Promise<ProcessPlayRtdnResult> {
  if (notification.isTest || !notification.purchaseToken) {
    return { handled: false, reason: "ignored" };
  }

  const db = deps.db ?? (getFirestore() as unknown as SyncPlayFirestore);
  const nowMs = (deps.nowMs ?? Date.now)();
  const serverTimestamp = deps.serverTimestamp ?? (() => FieldValue.serverTimestamp());
  const verify = deps.verifyPurchaseToken ?? ((tok, now) => verifyPlayPurchaseToken(tok, now));

  const tokenHash = hashPurchaseToken(notification.purchaseToken);
  const tokenRef = db.doc(purchaseTokenBindingPath(tokenHash));

  // Look up the bound uid via transaction/read before hitting Play so unknown tokens ack cheaply.
  const initialUid = await db.runTransaction(async (tx) => {
    const snap = await tx.get(tokenRef);
    const uid = snap.exists ? snap.data()?.uid : undefined;
    return typeof uid === "string" && uid.length > 0 ? uid : null;
  });
  if (!initialUid) {
    return { handled: false, reason: "unknown-token" };
  }

  const snapshot = await verify(notification.purchaseToken, nowMs);
  // Voided notifications or external-account mismatches must never keep entitlement active.
  const effectiveSnapshot: PlaySubscriptionSnapshot =
    notification.isVoided ||
    (snapshot.obfuscatedExternalAccountId !== undefined &&
      snapshot.obfuscatedExternalAccountId !== expectedObfuscatedAccountId(initialUid))
      ? {
          active: false,
          productId: snapshot.productId,
          expiryTimeMillis: snapshot.expiryTimeMillis,
          obfuscatedExternalAccountId: snapshot.obfuscatedExternalAccountId,
        }
      : snapshot;

  const fields = playEntitlementWriteData(effectiveSnapshot, tokenHash, nowMs);

  return db.runTransaction(async (tx) => {
    const tokenSnap = await tx.get(tokenRef);
    const boundUid = tokenSnap.exists ? tokenSnap.data()?.uid : undefined;
    if (typeof boundUid !== "string" || boundUid !== initialUid) {
      return { handled: false, reason: "owner-changed" as const };
    }

    const entitlementRef = db.doc(entitlementDocPath(boundUid, PLAY_ENTITLEMENT_DOC_ID));
    const entitlementSnap = await tx.get(entitlementRef);
    // A stale RTDN for a superseded token must not clobber the entitlement a newer
    // token wrote. Only write when the stored hash is missing (legacy doc) or equal.
    const storedHash = entitlementSnap.exists
      ? entitlementSnap.data()?.purchaseTokenHash
      : undefined;
    if (typeof storedHash === "string" && storedHash !== tokenHash) {
      return { handled: false, reason: "stale-token" as const };
    }

    const updatedAt = serverTimestamp();
    tx.set(entitlementRef, {
      ...fields,
      updatedAt,
    });
    tx.set(tokenRef, playBindingWriteData(boundUid, fields, updatedAt));

    return { handled: true, reason: "updated" as const, active: fields.active };
  });
}

export const handlePlayRtdn = onMessagePublished({ topic: PLAY_RTDN_TOPIC }, async (event) => {
  const raw = event.data?.message?.data;
  const parsed =
    parsePlayRtdnPayload(raw) ?? parsePlayRtdnPayload(event.data?.message?.json);
  if (!parsed) {
    return;
  }
  await processPlayRtdnWithDeps(parsed);
});
