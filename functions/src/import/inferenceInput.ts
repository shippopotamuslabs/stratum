import { HttpsError } from "firebase-functions/v2/https";

/**
 * Canonical exercise input for LLM inference callables, after normalization.
 * The per-callable schema modules alias their input types to this one.
 */
export interface InferenceExerciseInput {
  name: string;
  loggedSetCount: number;
}

/**
 * Validate and normalize an exercise batch for LLM inference callables.
 * Enforces array presence and the batch limit before quota/LLM calls.
 *
 * Per-name validation stays exactly as permissive as the v1 callables have
 * always been (any non-empty trimmed name): tightening it would be a breaking
 * change under docs/callable-function-versioning.md and needs a `_v2` callable.
 */
export function normalizeInferenceExerciseInputs(
  exercises: unknown,
  maxBatch: number,
): InferenceExerciseInput[] {
  if (!Array.isArray(exercises) || exercises.length === 0) {
    throw new HttpsError("invalid-argument", "exercises must be a non-empty array.");
  }
  if (exercises.length > maxBatch) {
    throw new HttpsError(
      "invalid-argument",
      `At most ${maxBatch} exercises per request.`,
    );
  }

  const normalized: InferenceExerciseInput[] = [];
  const seen = new Set<string>();
  for (const entry of exercises) {
    const rawName = (entry as { name?: unknown } | null | undefined)?.name;
    if (typeof rawName !== "string") {
      continue;
    }
    const name = rawName.trim();
    if (!name) {
      continue;
    }
    const rawCount = (entry as { loggedSetCount?: unknown } | null | undefined)?.loggedSetCount;
    const loggedSetCount =
      typeof rawCount === "number" && Number.isFinite(rawCount) && rawCount > 0
        ? Math.floor(rawCount)
        : 1;
    if (seen.has(name)) {
      continue;
    }
    seen.add(name);
    normalized.push({ name, loggedSetCount });
  }
  if (normalized.length === 0) {
    throw new HttpsError("invalid-argument", "No valid exercise names provided.");
  }
  return normalized;
}
