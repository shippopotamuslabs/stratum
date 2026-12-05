import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  parsePlayRtdnPayload,
  processPlayRtdnWithDeps,
} from "./handlePlayRtdn";
import { reconcileExpiredPlayEntitlementsWithDeps } from "./reconcileExpiredEntitlements";
import {
  hashPurchaseToken,
  purchaseTokenBindingPath,
  type SyncPlayDocRef,
  type SyncPlayFirestore,
  type SyncPlayTransaction,
} from "./syncPlayEntitlement";
import { entitlementDocPath } from "./assertEntitled";
import { PLAY_PACKAGE_NAME, PlayPublisherError } from "./playPublisher";

const NOW = Date.parse("2026-08-14T20:00:00.000Z");
const FUTURE = Date.parse("2026-12-01T00:00:00.000Z");
const PAST = Date.parse("2026-01-01T00:00:00.000Z");

function createInMemorySyncDb(
  initial: Record<string, Record<string, unknown>> = {},
): { db: SyncPlayFirestore; docs: Map<string, Record<string, unknown>> } {
  const docs = new Map<string, Record<string, unknown>>(
    Object.entries(initial).map(([k, v]) => [k, { ...v }]),
  );
  const db: SyncPlayFirestore = {
    doc(path: string): SyncPlayDocRef {
      return { path };
    },
    async runTransaction<T>(fn: (tx: SyncPlayTransaction) => Promise<T>): Promise<T> {
      const staged = new Map<string, Record<string, unknown>>();
      const tx: SyncPlayTransaction = {
        async get(ref: SyncPlayDocRef) {
          const data = staged.get(ref.path) ?? docs.get(ref.path);
          return {
            exists: data !== undefined,
            data: () => (data ? { ...data } : undefined),
          };
        },
        set(ref: SyncPlayDocRef, data: Record<string, unknown>) {
          staged.set(ref.path, { ...data });
        },
      };
      const result = await fn(tx);
      for (const [k, v] of staged.entries()) {
        docs.set(k, v);
      }
      return result;
    },
  };
  return { db, docs };
}

function b64Json(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
}

describe("parsePlayRtdnPayload", () => {
  it("decodes subscriptionNotification from base64 Pub/Sub data", () => {
    const parsed = parsePlayRtdnPayload(
      b64Json({
        packageName: PLAY_PACKAGE_NAME,
        subscriptionNotification: {
          notificationType: 12,
          purchaseToken: "tok-revoked",
        },
      }),
    );
    assert.deepEqual(parsed, {
      packageName: PLAY_PACKAGE_NAME,
      purchaseToken: "tok-revoked",
      notificationType: 12,
    });
  });

  it("decodes voidedPurchaseNotification", () => {
    const parsed = parsePlayRtdnPayload({
      packageName: PLAY_PACKAGE_NAME,
      voidedPurchaseNotification: { purchaseToken: "tok-void" },
    });
    assert.deepEqual(parsed, {
      packageName: PLAY_PACKAGE_NAME,
      purchaseToken: "tok-void",
      isVoided: true,
    });
  });

  it("identifies testNotification", () => {
    assert.deepEqual(
      parsePlayRtdnPayload({ packageName: PLAY_PACKAGE_NAME, testNotification: { version: "1.0" } }),
      { packageName: PLAY_PACKAGE_NAME, isTest: true },
    );
  });

  it("rejects wrong packageName or malformed payloads", () => {
    assert.equal(parsePlayRtdnPayload("not-valid-base64!!!"), null);
    assert.equal(
      parsePlayRtdnPayload({
        packageName: "com.other.app",
        subscriptionNotification: { notificationType: 2, purchaseToken: "tok" },
      }),
      null,
    );
  });
});

describe("processPlayRtdnWithDeps", () => {
  it("revokes entitlement immediately on RTDN revocation/expiration", async () => {
    const token = "tok-annual";
    const hash = hashPurchaseToken(token);
    const { db, docs } = createInMemorySyncDb({
      [purchaseTokenBindingPath(hash)]: {
        uid: "uid-1",
        active: true,
        expiryTimeMillis: FUTURE,
      },
      [entitlementDocPath("uid-1", "play")]: {
        active: true,
        purchaseTokenHash: hash,
        expiryTimeMillis: FUTURE,
      },
    });

    const res = await processPlayRtdnWithDeps(
      { packageName: PLAY_PACKAGE_NAME, purchaseToken: token, notificationType: 12 },
      {
        db,
        nowMs: () => NOW,
        serverTimestamp: () => "TS",
        verifyPurchaseToken: async () => ({
          active: false,
          productId: "stratum_membership",
          expiryTimeMillis: PAST,
          obfuscatedExternalAccountId: "uid-1",
        }),
      },
    );

    assert.deepEqual(res, { handled: true, reason: "updated", active: false });
    assert.equal(docs.get(entitlementDocPath("uid-1", "play"))?.active, false);
    assert.equal(docs.get(purchaseTokenBindingPath(hash))?.active, false);
  });

  it("forces active=false on voidedPurchaseNotification even if Play snapshot looks active", async () => {
    const token = "tok-voided";
    const hash = hashPurchaseToken(token);
    const { db, docs } = createInMemorySyncDb({
      [purchaseTokenBindingPath(hash)]: { uid: "uid-1", active: true, expiryTimeMillis: FUTURE },
    });

    const res = await processPlayRtdnWithDeps(
      { packageName: PLAY_PACKAGE_NAME, purchaseToken: token, isVoided: true },
      {
        db,
        nowMs: () => NOW,
        serverTimestamp: () => "TS",
        verifyPurchaseToken: async () => ({
          active: true,
          productId: "stratum_membership",
          expiryTimeMillis: FUTURE,
          obfuscatedExternalAccountId: "uid-1",
        }),
      },
    );

    assert.deepEqual(res, { handled: true, reason: "updated", active: false });
    assert.equal(docs.get(entitlementDocPath("uid-1", "play"))?.active, false);
    assert.equal(docs.get(purchaseTokenBindingPath(hash))?.active, false);
  });

  it("re-throws PlayPublisherError so Pub/Sub retries transient Play failures", async () => {
    const token = "tok-retry";
    const hash = hashPurchaseToken(token);
    const { db } = createInMemorySyncDb({
      [purchaseTokenBindingPath(hash)]: { uid: "uid-1", active: true },
    });

    await assert.rejects(
      () =>
        processPlayRtdnWithDeps(
          { packageName: PLAY_PACKAGE_NAME, purchaseToken: token, notificationType: 2 },
          {
            db,
            verifyPurchaseToken: async () => {
              throw new PlayPublisherError(503, "Play unavailable");
            },
          },
        ),
      (err) => err instanceof PlayPublisherError && err.status === 503,
    );
  });

  it("acks unknown token hashes cleanly without writing", async () => {
    const { db, docs } = createInMemorySyncDb();
    const res = await processPlayRtdnWithDeps(
      { packageName: PLAY_PACKAGE_NAME, purchaseToken: "never-synced", notificationType: 2 },
      { db },
    );
    assert.deepEqual(res, { handled: false, reason: "unknown-token" });
    assert.equal(docs.size, 0);
  });
});

describe("reconcileExpiredPlayEntitlementsWithDeps", () => {
  it("deactivates expired bindings and matching entitlement docs while skipping renewed ones", async () => {
    const { db, docs } = createInMemorySyncDb({
      [purchaseTokenBindingPath("hash-expired")]: {
        uid: "uid-1",
        active: true,
        expiryTimeMillis: PAST,
      },
      [entitlementDocPath("uid-1", "play")]: {
        active: true,
        purchaseTokenHash: "hash-expired",
        expiryTimeMillis: PAST,
      },
      [purchaseTokenBindingPath("hash-renewed-elsewhere")]: {
        uid: "uid-2",
        active: true,
        expiryTimeMillis: PAST,
      },
      [entitlementDocPath("uid-2", "play")]: {
        active: true,
        purchaseTokenHash: "hash-newer",
        expiryTimeMillis: FUTURE,
      },
    });

    const result = await reconcileExpiredPlayEntitlementsWithDeps({
      db,
      nowMs: () => NOW,
      serverTimestamp: () => "TS",
      findExpiredActiveBindings: async () => [
        { tokenHash: "hash-expired", uid: "uid-1", expiryTimeMillis: PAST },
        { tokenHash: "hash-renewed-elsewhere", uid: "uid-2", expiryTimeMillis: PAST },
      ],
    });

    assert.deepEqual(result, { checked: 2, deactivated: 2 });
    assert.equal(docs.get(purchaseTokenBindingPath("hash-expired"))?.active, false);
    assert.equal(docs.get(entitlementDocPath("uid-1", "play"))?.active, false);
    assert.equal(docs.get(purchaseTokenBindingPath("hash-renewed-elsewhere"))?.active, false);
    // uid-2 has a newer active purchaseTokenHash, so its entitlement remains active.
    assert.equal(docs.get(entitlementDocPath("uid-2", "play"))?.active, true);
  });
});
