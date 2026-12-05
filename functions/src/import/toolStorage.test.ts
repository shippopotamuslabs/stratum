import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FakeToolStorage } from "./toolStorage";
import {
  MAX_HISTORY_RAW_BYTES,
  MAX_HISTORY_SAMPLE_BYTES,
  StorageObjectTooLargeError,
} from "./importLimits";

describe("FakeToolStorage size caps", () => {
  it("download throws StorageObjectTooLargeError when maxBytes is exceeded", async () => {
    const storage = new FakeToolStorage();
    const path = "imports/u1/j1/sample/big.csv";
    storage.files.set(path, Buffer.alloc(MAX_HISTORY_SAMPLE_BYTES + 1, 65));
    await assert.rejects(
      () => storage.download(path, MAX_HISTORY_SAMPLE_BYTES),
      (err) => err instanceof StorageObjectTooLargeError && err.maxBytes === MAX_HISTORY_SAMPLE_BYTES,
    );
    assert.ok(MAX_HISTORY_RAW_BYTES > MAX_HISTORY_SAMPLE_BYTES);
  });
});
