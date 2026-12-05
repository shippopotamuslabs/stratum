import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeInferenceExerciseInputs } from "./inferenceInput";

describe("normalizeInferenceExerciseInputs", () => {
  it("deduplicates valid names and preserves positive integer set counts", () => {
    assert.deepEqual(
      normalizeInferenceExerciseInputs(
        [
          { name: " Bench Press ", loggedSetCount: 4.9 },
          { name: "Bench Press", loggedSetCount: 2 },
          { name: "Squat", loggedSetCount: 0 },
        ],
        75,
      ),
      [
        { name: "Bench Press", loggedSetCount: 4 },
        { name: "Squat", loggedSetCount: 1 },
      ],
    );
  });

  it("accepts long names: v1 per-name validation stays permissive", () => {
    const longName = "x".repeat(500);
    assert.deepEqual(normalizeInferenceExerciseInputs([{ name: longName }], 75), [
      { name: longName, loggedSetCount: 1 },
    ]);
  });

  it("rejects empty or oversized batches", () => {
    assert.throws(
      () => normalizeInferenceExerciseInputs([], 75),
      (err: { code?: string }) => {
        assert.equal(err.code, "invalid-argument");
        return true;
      },
    );
    assert.throws(
      () =>
        normalizeInferenceExerciseInputs(
          Array.from({ length: 76 }, (_, i) => ({ name: `Lift ${i}` })),
          75,
        ),
      (err: { code?: string }) => {
        assert.equal(err.code, "invalid-argument");
        return true;
      },
    );
  });
});
