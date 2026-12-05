import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { reconcileExpiredPlayEntitlementsWithDeps } from "./reconcileExpiredEntitlements";
import { purchaseTokenBindingPath } from "./syncPlayEntitlement";
import { createInMemorySyncDb } from "./inMemorySyncDb";
import { entitlementDocPath } from "./assertEntitled";

const NOW = Date.parse("2026-08-14T20:00:00.000Z");
const FUTURE = Date.parse("2026-12-01T00:00:00.000Z");
const PAST = Date.parse("2026-01-01T00:00:00.000Z");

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
