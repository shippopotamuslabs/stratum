import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FakeJobRef } from "../import/jobRef";
import type { DeterministicStorage } from "../import/deterministic/deterministicConvert";
import {
  assertOwnedProgramImportStoragePath,
  isOwnedProgramImportStoragePath,
  parseOwnedProgramImportPath,
} from "./programImportPath";
import { deterministicProgramConvert } from "./deterministic/deterministicProgramConvert";
import { customLlmProgramConvert } from "./customLlmProgramConvert";

describe("parseOwnedProgramImportPath / assertOwnedProgramImportStoragePath", () => {
  it("accepts canonical programImports/{uid}/{jobId}/raw/{fileName} paths", () => {
    assert.equal(
      parseOwnedProgramImportPath("u1", "programImports/u1/job-1_a/raw/program.xlsx"),
      "job-1_a",
    );
    assertOwnedProgramImportStoragePath(
      "u1",
      "job-1_a",
      "programImports/u1/job-1_a/raw/nested/program.csv",
    );
    assert.equal(
      isOwnedProgramImportStoragePath("u1", "job-1_a", "programImports/u1/job-1_a/raw/a.csv"),
      true,
    );
  });

  it("rejects cross-user paths, wrong roots, wrong kinds, mismatched jobIds, and traversal", () => {
    const expectInvalid = (fn: () => unknown) => {
      assert.throws(fn, (err: { code?: string }) => {
        assert.equal(err.code, "invalid-argument");
        return true;
      });
    };

    expectInvalid(() =>
      assertOwnedProgramImportStoragePath("attacker", "x", "programImports/victim/x/raw/p.xlsx"),
    );
    expectInvalid(() =>
      assertOwnedProgramImportStoragePath("u1", "j1", "imports/u1/j1/raw/p.xlsx"),
    );
    expectInvalid(() =>
      assertOwnedProgramImportStoragePath("u1", "j1", "programImports/u1/j1/conversions/t.json"),
    );
    expectInvalid(() =>
      assertOwnedProgramImportStoragePath("u1", "j1", "programImports/u1/other/raw/p.xlsx"),
    );
    expectInvalid(() =>
      assertOwnedProgramImportStoragePath(
        "u1",
        "j1",
        "programImports/u1/j1/raw/../../victim/j2/raw/p.xlsx",
      ),
    );
    expectInvalid(() =>
      assertOwnedProgramImportStoragePath("u1", "j1", "/programImports/u1/j1/raw/p.xlsx"),
    );
    expectInvalid(() =>
      assertOwnedProgramImportStoragePath("u1", "j1", "programImports/u1/j1/raw//p.xlsx"),
    );
    expectInvalid(() =>
      assertOwnedProgramImportStoragePath("u1", "j1", "programImports/u1/j1/raw/"),
    );
    expectInvalid(() =>
      assertOwnedProgramImportStoragePath("u1", "j1/nested", "programImports/u1/j1/nested/raw/p.xlsx"),
    );
    assert.equal(
      isOwnedProgramImportStoragePath("attacker", "j1", "programImports/victim/j1/raw/p.xlsx"),
      false,
    );
  });
});

describe("program-import processors fail closed before Storage download on unowned paths", () => {
  function spyStorage(onDownload: (path: string) => void): DeterministicStorage {
    return {
      async download(path: string): Promise<Buffer> {
        onDownload(path);
        return Buffer.from("");
      },
      async save(): Promise<void> {},
    };
  }

  it("deterministicProgramConvert does not download cross-user paths", async () => {
    let downloaded = false;
    const result = await deterministicProgramConvert({
      uid: "attacker",
      jobId: "job-1",
      jobRef: new FakeJobRef({
        rawStoragePath: "programImports/victim/job-9/raw/secret.xlsx",
      }),
      storage: spyStorage(() => {
        downloaded = true;
      }),
    });
    assert.equal(result, null);
    assert.equal(downloaded, false);
  });

  it("customLlmProgramConvert rejects cross-user paths without downloading", async () => {
    let downloaded = false;
    const outcome = await customLlmProgramConvert({
      uid: "attacker",
      jobId: "job-1",
      jobRef: new FakeJobRef({
        rawStoragePath: "programImports/victim/job-9/raw/secret.xlsx",
      }),
      storage: spyStorage(() => {
        downloaded = true;
      }),
    });
    assert.equal(outcome.status, "rejected");
    assert.equal(downloaded, false);
  });
});
