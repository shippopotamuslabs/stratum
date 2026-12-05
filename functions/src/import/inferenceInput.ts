import { HttpsError } from "firebase-functions/v2/https";

export const MAX_EXERCISE_NAME_LENGTH = 200;

export interface InferenceExerciseInput {
  name: string;
  loggedSetCount: number;
}

/**
 * Validate and normalize an exercise batch for LLM inference callables.
 * Enforces array presence, batch limit, and per-name length cap before quota/LLM calls.
 */
export function normalizeInferenceExerciseInputs(
  exercises: unknown,
  maxBatch: number,
  maxNameLength: number = MAX_EXERCISE_NAME_LENGTH,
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
    if (name.length > maxNameLength) {
      throw new HttpsError(
        "invalid-argument",
        `Exercise name exceeds maximum length of ${maxNameLength} characters.`,
      );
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
