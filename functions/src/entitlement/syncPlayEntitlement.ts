/**
 * Callable: verify a Play purchase token and Admin-write `users/{uid}/entitlement/play`.
 *
 * Does not store the raw purchase token — only a SHA-256 fingerprint.
 * RTDN is wired via `handlePlayRtdn`; this callable is the restore / post-purchase sync path.
 */
import { createHash } from "node:crypto";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { appCheckedOnCall } from "../appCheckedOnCall";
import {
  OVERRIDE_ENTITLEMENT_DOC_ID,
  PLAY_ENTITLEMENT_DOC_ID,
  entitlementDocPath,
  isEntitledFromDocs,
} from "./assertEntitled";
import {
  PlayPublisherError,
  type PlaySubscriptionSnapshot,
  verifyPlayPurchaseToken,
} from "./playPublisher";

export const MAX_PURCHASE_TOKEN_LENGTH = 4096;
/** Must match `PlayBillingDataSource.OBFUSCATED_ACCOUNT_ID_MAX_LENGTH`. */
export const OBFUSCATED_ACCOUNT_ID_MAX_LENGTH = 64;
export const PLAY_PURCHASE_TOKENS_COLLECTION = "playPurchaseTokens";

export function expectedObfuscatedAccountId(uid: string): string {
  return uid.slice(0, OBFUSCATED_ACCOUNT_ID_MAX_LENGTH);
}

export function purchaseTokenBindingPath(purchaseTokenHash: string): string {
  return `${PLAY_PURCHASE_TOKENS_COLLECTION}/${purchaseTokenHash}`;
}

export function assertPlaySnapshotMatchesCaller(
  uid: string,
  snapshot: PlaySubscriptionSnapshot,
): void {
  const expected = expectedObfuscatedAccountId(uid);
  if (snapshot.obfuscatedExternalAccountId !== undefined) {
    if (snapshot.obfuscatedExternalAccountId !== expected) {
      throw new HttpsError("permission-denied", "Purchase token belongs to another account.");
    }
    return;
  }
  if (snapshot.active) {
    throw new HttpsError("permission-denied", "Purchase token is not bound to this account.");
  }
}

export function hashPurchaseToken(purchaseToken: string): string {
  return createHash("sha256").update(purchaseToken, "utf8").digest("hex");
}

export function parsePurchaseToken(data: unknown): string {
  if (!data || typeof data !== "object") {
    throw new HttpsError("invalid-argument", "purchaseToken is required.");
  }
  const token = (data as { purchaseToken?: unknown }).purchaseToken;
  if (typeof token !== "string" || token.trim().length === 0) {
    throw new HttpsError("invalid-argument", "purchaseToken is required.");
  }
  if (token.length > MAX_PURCHASE_TOKEN_LENGTH) {
    throw new HttpsError("invalid-argument", "purchaseToken is too long.");
  }
  return token;
}

/**
 * Fields written to the Play entitlement doc (plus `updatedAt` at write time).
 * Never omits `expiryTimeMillis` when present on the snapshot, and never writes
 * `active: true` without a finite future `expiryTimeMillis`.
 */
export function playEntitlementWriteData(
  snapshot: PlaySubscriptionSnapshot,
  purchaseTokenHash: string,
  nowMs: number,
): {
  active: boolean;
  purchaseTokenHash: string;
  productId?: string;
  expiryTimeMillis?: number;
} {
  const hasFiniteExpiry =
    typeof snapshot.expiryTimeMillis === "number" && Number.isFinite(snapshot.expiryTimeMillis);
  const hasFutureExpiry = hasFiniteExpiry && snapshot.expiryTimeMillis! > nowMs;
  const data: {
    active: boolean;
    purchaseTokenHash: string;
    productId?: string;
    expiryTimeMillis?: number;
  } = {
    active: snapshot.active && hasFutureExpiry,
    purchaseTokenHash,
  };
  if (snapshot.productId) {
    data.productId = snapshot.productId;
  }
  if (hasFiniteExpiry) {
    data.expiryTimeMillis = snapshot.expiryTimeMillis;
  }
  return data;
}

/**
 * Fields written to the `playPurchaseTokens/{tokenHash}` binding doc. Shared by the
 * client sync path and the RTDN path so both writers produce the same doc shape.
 */
export function playBindingWriteData(
  uid: string,
  fields: { active: boolean; productId?: string; expiryTimeMillis?: number },
  updatedAt: unknown,
): Record<string, unknown> {
  const bindingDoc: Record<string, unknown> = {
    uid,
    active: fields.active,
    updatedAt,
  };
  if (fields.productId) {
    bindingDoc.productId = fields.productId;
  }
  if (fields.expiryTimeMillis != null) {
    bindingDoc.expiryTimeMillis = fields.expiryTimeMillis;
  }
  return bindingDoc;
}

export type SyncPlayDocRef = {
  readonly path: string;
};

export type SyncPlayDocSnapshot = {
  exists: boolean;
  data(): Record<string, unknown> | undefined;
};

export type SyncPlayTransaction = {
  get(ref: SyncPlayDocRef): Promise<SyncPlayDocSnapshot>;
  set(ref: SyncPlayDocRef, data: Record<string, unknown>): unknown;
};

export type SyncPlayFirestore = {
  doc(path: string): SyncPlayDocRef;
  runTransaction<T>(fn: (tx: SyncPlayTransaction) => Promise<T>): Promise<T>;
};

export type SyncPlayEntitlementDeps = {
  verifyPurchaseToken?: (purchaseToken: string, nowMs: number) => Promise<PlaySubscriptionSnapshot>;
  db?: SyncPlayFirestore;
  nowMs?: () => number;
  serverTimestamp?: () => unknown;
};

export async function syncPlayEntitlementWithDeps(
  uid: string,
  purchaseToken: string,
  deps: SyncPlayEntitlementDeps = {},
): Promise<{ entitled: boolean }> {
  const nowMs = (deps.nowMs ?? Date.now)();
  const verify = deps.verifyPurchaseToken ?? ((tok, now) => verifyPlayPurchaseToken(tok, now));

  let snapshot: PlaySubscriptionSnapshot;
  try {
    snapshot = await verify(purchaseToken, nowMs);
  } catch (err) {
    if (err instanceof PlayPublisherError) {
      throw new HttpsError("failed-precondition", "Could not verify Play subscription.");
    }
    throw err;
  }

  assertPlaySnapshotMatchesCaller(uid, snapshot);

  const tokenHash = hashPurchaseToken(purchaseToken);
  const fields = playEntitlementWriteData(snapshot, tokenHash, nowMs);
  const db = deps.db ?? (getFirestore() as unknown as SyncPlayFirestore);
  const serverTimestamp = deps.serverTimestamp ?? (() => FieldValue.serverTimestamp());

  const tokenRef = db.doc(purchaseTokenBindingPath(tokenHash));
  const entitlementRef = db.doc(entitlementDocPath(uid, PLAY_ENTITLEMENT_DOC_ID));
  const overrideRef = db.doc(entitlementDocPath(uid, OVERRIDE_ENTITLEMENT_DOC_ID));

  return db.runTransaction(async (tx) => {
    const tokenSnap = await tx.get(tokenRef);
    const overrideSnap = await tx.get(overrideRef);

    if (tokenSnap.exists) {
      const boundUid = tokenSnap.data()?.uid;
      if (typeof boundUid !== "string" || boundUid !== uid) {
        throw new HttpsError(
          "permission-denied",
          "Purchase token is already bound to another account.",
        );
      }
    }

    const updatedAt = serverTimestamp();
    tx.set(entitlementRef, {
      ...fields,
      updatedAt,
    });

    // Only claim or update token bindings for verified active tokens or an existing binding
    // owned by this user; do not let unknown/404 tokens squat in playPurchaseTokens.
    if (fields.active || tokenSnap.exists) {
      tx.set(tokenRef, playBindingWriteData(uid, fields, updatedAt));
    }

    return {
      entitled: isEntitledFromDocs(
        {
          override: overrideSnap.exists ? overrideSnap.data() : undefined,
          play: fields,
        },
        nowMs,
      ),
    };
  });
}

export const syncPlayEntitlement = appCheckedOnCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign-in required.");
  }
  const uid = request.auth.uid;
  const purchaseToken = parsePurchaseToken(request.data);
  return syncPlayEntitlementWithDeps(uid, purchaseToken);
});
