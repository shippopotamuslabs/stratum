import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  parsePlayRtdnPayload,
  processPlayRtdnWithDeps,
} from "./handlePlayRtdn";
import {
  hashPurchaseToken,
  purchaseTokenBindingPath,
} from "./syncPlayEntitlement";
import { createInMemorySyncDb } from "./inMemorySyncDb";
import { entitlementDocPath } from "./assertEntitled";
import { PLAY_PACKAGE_NAME, PlayPublisherError } from "./playPublisher";

const NOW = Date.parse("2026-08-14T20:00:00.000Z");
const FUTURE = Date.parse("2026-12-01T00:00:00.000Z");
const PAST = Date.parse("2026-01-01T00:00:00.000Z");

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

  it("ignores a stale RTDN for a superseded token instead of clobbering the newer entitlement", async () => {
    const oldToken = "tok-old";
    const oldHash = hashPurchaseToken(oldToken);
    const { db, docs } = createInMemorySyncDb({
      [purchaseTokenBindingPath(oldHash)]: {
        uid: "uid-1",
        active: true,
        expiryTimeMillis: FUTURE,
      },
      [entitlementDocPath("uid-1", "play")]: {
        active: true,
        purchaseTokenHash: "hash-of-newer-token",
        expiryTimeMillis: FUTURE,
      },
    });

    const res = await processPlayRtdnWithDeps(
      { packageName: PLAY_PACKAGE_NAME, purchaseToken: oldToken, notificationType: 12 },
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

    assert.deepEqual(res, { handled: false, reason: "stale-token" });
    // Neither the entitlement nor the old token's binding doc was rewritten.
    assert.equal(docs.get(entitlementDocPath("uid-1", "play"))?.active, true);
    assert.equal(
      docs.get(entitlementDocPath("uid-1", "play"))?.purchaseTokenHash,
      "hash-of-newer-token",
    );
    assert.equal(docs.get(purchaseTokenBindingPath(oldHash))?.active, true);
  });
});
