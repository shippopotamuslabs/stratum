import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assertStorageObjectWithinLimit } from "./importLimits";

describe("assertStorageObjectWithinLimit", () => {
  it("accepts non-empty objects within maxBytes", async () => {
    const size = await assertStorageObjectWithinLimit("imports/u1/j1/raw/a.csv", 1024, {
      getMetadata: async () => ({ size: "512" }),
    });
    assert.equal(size, 512);
  });

  it("rejects empty, oversized, or missing objects before download", async () => {
    await assert.rejects(
      () =>
        assertStorageObjectWithinLimit("imports/u1/j1/raw/a.csv", 1024, {
          getMetadata: async () => ({ size: 0 }),
        }),
      (err: { code?: string }) => err.code === "invalid-argument",
    );
    await assert.rejects(
      () =>
        assertStorageObjectWithinLimit("imports/u1/j1/raw/a.csv", 1024, {
          getMetadata: async () => ({ size: 1025 }),
        }),
      (err: { code?: string }) => err.code === "invalid-argument",
    );
    await assert.rejects(
      () =>
        assertStorageObjectWithinLimit("imports/u1/j1/raw/a.csv", 1024, {
          getMetadata: async () => {
            throw new Error("404 not found");
          },
        }),
      (err: { code?: string }) => err.code === "failed-precondition",
    );
  });
});
