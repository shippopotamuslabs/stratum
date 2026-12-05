import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FakeJobRef } from "./jobRef";
import { FakeToolStorage } from "./toolStorage";
import {
  MAX_HISTORY_RAW_BYTES,
  MAX_HISTORY_SAMPLE_BYTES,
  StorageObjectTooLargeError,
  assertStorageObjectWithinLimit,
} from "./importLimits";
import {
  MAX_PROGRAM_TEMPLATE_FILE_BYTES,
  ProgramTemplateTooLargeError,
} from "../program-import/programTemplateLimits";
import { deterministicProgramConvert } from "../program-import/deterministic/deterministicProgramConvert";
import { customLlmProgramConvert } from "../program-import/customLlmProgramConvert";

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

describe("pre-download size caps on storage helpers and program-import processors", () => {
  it("FakeToolStorage.download throws StorageObjectTooLargeError when maxBytes is exceeded", async () => {
    const storage = new FakeToolStorage();
    const path = "imports/u1/j1/sample/big.csv";
    storage.files.set(path, Buffer.alloc(MAX_HISTORY_SAMPLE_BYTES + 1, 65));
    await assert.rejects(
      () => storage.download(path, MAX_HISTORY_SAMPLE_BYTES),
      (err) => err instanceof StorageObjectTooLargeError && err.maxBytes === MAX_HISTORY_SAMPLE_BYTES,
    );
    assert.ok(MAX_HISTORY_RAW_BYTES > MAX_HISTORY_SAMPLE_BYTES);
  });

  it("program-import converters translate StorageObjectTooLargeError into ProgramTemplateTooLargeError", async () => {
    const rawPath = "programImports/u1/j1/raw/huge.xlsx";
    const oversizedStorage = {
      async download(_path: string, maxBytes?: number): Promise<Buffer> {
        throw new StorageObjectTooLargeError(
          rawPath,
          (maxBytes ?? MAX_PROGRAM_TEMPLATE_FILE_BYTES) + 100,
          maxBytes ?? MAX_PROGRAM_TEMPLATE_FILE_BYTES,
        );
      },
      async save(): Promise<void> {},
    };
    const jobRef = new FakeJobRef({ rawStoragePath: rawPath });

    await assert.rejects(
      () =>
        deterministicProgramConvert({
          uid: "u1",
          jobId: "j1",
          jobRef,
          storage: oversizedStorage,
        }),
      (err) => err instanceof ProgramTemplateTooLargeError,
    );

    await assert.rejects(
      () =>
        customLlmProgramConvert({
          uid: "u1",
          jobId: "j1",
          jobRef,
          storage: oversizedStorage,
        }),
      (err) => err instanceof ProgramTemplateTooLargeError,
    );
  });
});
