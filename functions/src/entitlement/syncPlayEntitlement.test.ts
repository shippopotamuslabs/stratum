import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  MAX_PURCHASE_TOKEN_LENGTH,
  OBFUSCATED_ACCOUNT_ID_MAX_LENGTH,
  assertPlaySnapshotMatchesCaller,
  expectedObfuscatedAccountId,
  hashPurchaseToken,
  parsePurchaseToken,
  playEntitlementWriteData,
  purchaseTokenBindingPath,
  syncPlayEntitlementWithDeps,
  type SyncPlayDocRef,
  type SyncPlayFirestore,
  type SyncPlayTransaction,
} from "./syncPlayEntitlement";
import { entitlementDocPath, isEntitledFromDocs } from "./assertEntitled";
import { PlayPublisherError } from "./playPublisher";

const NOW = Date.parse("2026-08-14T20:00:00.000Z");
const FUTURE = Date.parse("2026-12-01T00:00:00.000Z");
const PAST = Date.parse("2026-01-01T00:00:00.000Z");

describe("parsePurchaseToken", () => {
  it("accepts a non-empty token", () => {
    assert.equal(parsePurchaseToken({ purchaseToken: "play-token-1" }), "play-token-1");
  });

  it("rejects missing, empty, or non-string tokens", () => {
    const expectInvalid = (data: unknown) => {
      assert.throws(
        () => parsePurchaseToken(data),
        (err: { code?: string }) => {
          assert.equal(err.code, "invalid-argument");
          return true;
        },
      );
    };
    expectInvalid(undefined);
    expectInvalid({});
    expectInvalid({ purchaseToken: "" });
    expectInvalid({ purchaseToken: "   " });
    expectInvalid({ purchaseToken: 12 });
  });

  it("rejects oversized tokens", () => {
    assert.throws(
      () => parsePurchaseToken({ purchaseToken: "x".repeat(MAX_PURCHASE_TOKEN_LENGTH + 1) }),
      (err: { code?: string; message?: string }) => {
        assert.equal(err.code, "invalid-argument");
        assert.match(String(err.message), /too long/);
        return true;
      },
    );
  });
});

describe("hashPurchaseToken", () => {
  it("stores a sha256 hex fingerprint, not the raw token", () => {
    const token = "raw-purchase-token";
    const hash = hashPurchaseToken(token);
    assert.equal(hash.includes(token), false);
    assert.equal(hash, createHash("sha256").update(token, "utf8").digest("hex"));
    assert.equal(hash.length, 64);
  });
});

describe("playEntitlementWriteData", () => {
  it("preserves past expiry and writes inactive when snapshot expiry is in the past", () => {
    const doc = playEntitlementWriteData(
      { active: true, productId: "stratum_membership", expiryTimeMillis: PAST },
      "abc",
      NOW,
    );
    assert.deepEqual(doc, {
      active: false,
      purchaseTokenHash: "abc",
      productId: "stratum_membership",
      expiryTimeMillis: PAST,
    });
    assert.equal(isEntitledFromDocs({ play: doc }, NOW), false);
  });

  it("writes inactive when snapshot omits expiry (never writes perpetual play doc)", () => {
    const doc = playEntitlementWriteData(
      { active: true, productId: "stratum_membership" },
      "abc",
      NOW,
    );
    assert.deepEqual(doc, {
      active: false,
      purchaseTokenHash: "abc",
      productId: "stratum_membership",
    });
    assert.equal(isEntitledFromDocs({ play: doc }, NOW), false);
  });

  it("keeps future expiry on an active sub and expires at the boundary", () => {
    const doc = playEntitlementWriteData(
      { active: true, productId: "stratum_membership", expiryTimeMillis: FUTURE },
      "abc",
      NOW,
    );
    assert.deepEqual(doc, {
      active: true,
      purchaseTokenHash: "abc",
      productId: "stratum_membership",
      expiryTimeMillis: FUTURE,
    });
    assert.equal(isEntitledFromDocs({ play: doc }, NOW), true);
    assert.equal(isEntitledFromDocs({ play: doc }, FUTURE), false);
  });

  it("writes inactive play docs (restore with no subscription)", () => {
    assert.deepEqual(
      playEntitlementWriteData({ active: false, expiryTimeMillis: PAST }, "abc", NOW),
      { active: false, purchaseTokenHash: "abc", expiryTimeMillis: PAST },
    );
  });
});

function createFakeSyncFirestore(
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

describe("assertPlaySnapshotMatchesCaller", () => {
  it("accepts exact uid and 64-char truncated uid matches", () => {
    assertPlaySnapshotMatchesCaller("uid-1", {
      active: true,
      expiryTimeMillis: FUTURE,
      obfuscatedExternalAccountId: "uid-1",
    });
    const longUid = "a".repeat(OBFUSCATED_ACCOUNT_ID_MAX_LENGTH + 16);
    assertPlaySnapshotMatchesCaller(longUid, {
      active: true,
      expiryTimeMillis: FUTURE,
      obfuscatedExternalAccountId: expectedObfuscatedAccountId(longUid),
    });
  });

  it("rejects mismatched obfuscatedExternalAccountId on active or inactive snapshots", () => {
    for (const active of [true, false]) {
      assert.throws(
        () =>
          assertPlaySnapshotMatchesCaller("attacker", {
            active,
            expiryTimeMillis: active ? FUTURE : PAST,
            obfuscatedExternalAccountId: "victim",
          }),
        (err: { code?: string }) => {
          assert.equal(err.code, "permission-denied");
          return true;
        },
      );
    }
  });

  it("rejects active snapshot with missing obfuscatedExternalAccountId", () => {
    assert.throws(
      () =>
        assertPlaySnapshotMatchesCaller("uid-1", {
          active: true,
          expiryTimeMillis: FUTURE,
        }),
      (err: { code?: string }) => {
        assert.equal(err.code, "permission-denied");
        return true;
      },
    );
  });

  it("allows inactive snapshot with missing obfuscatedExternalAccountId (e.g. 404)", () => {
    assertPlaySnapshotMatchesCaller("uid-1", { active: false });
  });
});

describe("syncPlayEntitlementWithDeps", () => {
  it("binds purchaseTokenHash to caller uid and writes entitlement", async () => {
    const { db, docs } = createFakeSyncFirestore();
    const token = "tok-owned";
    const res = await syncPlayEntitlementWithDeps("uid-1", token, {
      db,
      nowMs: () => NOW,
      serverTimestamp: () => "TS",
      verifyPurchaseToken: async () => ({
        active: true,
        productId: "stratum_membership",
        expiryTimeMillis: FUTURE,
        obfuscatedExternalAccountId: "uid-1",
      }),
    });

    assert.deepEqual(res, { entitled: true });
    const hash = hashPurchaseToken(token);
    assert.deepEqual(docs.get(entitlementDocPath("uid-1", "play")), {
      active: true,
      purchaseTokenHash: hash,
      productId: "stratum_membership",
      expiryTimeMillis: FUTURE,
      updatedAt: "TS",
    });
    assert.deepEqual(docs.get(purchaseTokenBindingPath(hash)), {
      uid: "uid-1",
      active: true,
      productId: "stratum_membership",
      expiryTimeMillis: FUTURE,
      updatedAt: "TS",
    });
  });

  it("rejects replay onto another uid even if obfuscatedExternalAccountId check were not triggered", async () => {
    const token = "tok-shared";
    const hash = hashPurchaseToken(token);
    const { db, docs } = createFakeSyncFirestore({
      [purchaseTokenBindingPath(hash)]: { uid: "uid-1", active: true },
    });

    await assert.rejects(
      () =>
        syncPlayEntitlementWithDeps("uid-2", token, {
          db,
          nowMs: () => NOW,
          serverTimestamp: () => "TS",
          verifyPurchaseToken: async () => ({
            active: true,
            productId: "stratum_membership",
            expiryTimeMillis: FUTURE,
            obfuscatedExternalAccountId: "uid-2",
          }),
        }),
      (err: { code?: string }) => {
        assert.equal(err.code, "permission-denied");
        return true;
      },
    );

    assert.equal(docs.get(entitlementDocPath("uid-2", "play")), undefined);
    assert.equal(docs.get(purchaseTokenBindingPath(hash))?.uid, "uid-1");
  });

  it("blocks replay onto a new uid after the original user deletes their users/{uid} subtree", async () => {
    const { db, docs } = createFakeSyncFirestore();
    const token = "tok-reused-after-delete";
    const hash = hashPurchaseToken(token);

    await syncPlayEntitlementWithDeps("uid-old", token, {
      db,
      nowMs: () => NOW,
      serverTimestamp: () => "TS",
      verifyPurchaseToken: async () => ({
        active: true,
        productId: "stratum_membership",
        expiryTimeMillis: FUTURE,
        obfuscatedExternalAccountId: "uid-old",
      }),
    });

    // Simulate deleteAccount removing users/uid-old/* while playPurchaseTokens/{hash} persists.
    docs.delete(entitlementDocPath("uid-old", "play"));

    await assert.rejects(
      () =>
        syncPlayEntitlementWithDeps("uid-new", token, {
          db,
          nowMs: () => NOW,
          serverTimestamp: () => "TS",
          verifyPurchaseToken: async () => ({
            active: true,
            productId: "stratum_membership",
            expiryTimeMillis: FUTURE,
            obfuscatedExternalAccountId: "uid-old",
          }),
        }),
      (err: { code?: string }) => {
        assert.equal(err.code, "permission-denied");
        return true;
      },
    );
    assert.equal(docs.get(entitlementDocPath("uid-new", "play")), undefined);
    assert.equal(docs.get(purchaseTokenBindingPath(hash))?.uid, "uid-old");
  });

  it("allows same uid to re-sync and update binding from active to expired", async () => {
    const token = "tok-renew";
    const hash = hashPurchaseToken(token);
    const { db, docs } = createFakeSyncFirestore({
      [purchaseTokenBindingPath(hash)]: { uid: "uid-1", active: true },
    });

    const res = await syncPlayEntitlementWithDeps("uid-1", token, {
      db,
      nowMs: () => NOW,
      serverTimestamp: () => "TS",
      verifyPurchaseToken: async () => ({
        active: false,
        productId: "stratum_membership",
        expiryTimeMillis: PAST,
        obfuscatedExternalAccountId: "uid-1",
      }),
    });
    assert.deepEqual(res, { entitled: false });
    assert.equal(docs.get(purchaseTokenBindingPath(hash))?.active, false);
    assert.equal(docs.get(entitlementDocPath("uid-1", "play"))?.active, false);
  });

  it("does not squat playPurchaseTokens for unknown/404 inactive tokens", async () => {
    const token = "tok-404";
    const hash = hashPurchaseToken(token);
    const { db, docs } = createFakeSyncFirestore();

    const res = await syncPlayEntitlementWithDeps("uid-1", token, {
      db,
      nowMs: () => NOW,
      serverTimestamp: () => "TS",
      verifyPurchaseToken: async () => ({ active: false }),
    });
    assert.deepEqual(res, { entitled: false });
    assert.equal(docs.get(purchaseTokenBindingPath(hash)), undefined);
    assert.equal(docs.get(entitlementDocPath("uid-1", "play"))?.active, false);
  });

  it("rejects 404/inactive sync when token hash is already bound to another uid", async () => {
    const token = "tok-bound-to-victim";
    const hash = hashPurchaseToken(token);
    const { db, docs } = createFakeSyncFirestore({
      [purchaseTokenBindingPath(hash)]: { uid: "victim", active: true },
    });

    await assert.rejects(
      () =>
        syncPlayEntitlementWithDeps("attacker", token, {
          db,
          nowMs: () => NOW,
          serverTimestamp: () => "TS",
          verifyPurchaseToken: async () => ({ active: false }),
        }),
      (err: { code?: string }) => {
        assert.equal(err.code, "permission-denied");
        return true;
      },
    );
    assert.equal(docs.get(purchaseTokenBindingPath(hash))?.uid, "victim");
  });

  it("maps PlayPublisherError to failed-precondition", async () => {
    const { db } = createFakeSyncFirestore();
    await assert.rejects(
      () =>
        syncPlayEntitlementWithDeps("uid-1", "tok", {
          db,
          verifyPurchaseToken: async () => {
            throw new PlayPublisherError(503, "unavailable");
          },
        }),
      (err: { code?: string }) => {
        assert.equal(err.code, "failed-precondition");
        return true;
      },
    );
  });
});
