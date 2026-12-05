import OpenAI from "openai";
import { HttpsError } from "firebase-functions/v2/https";
import { appCheckedOnCall } from "../appCheckedOnCall";
import {
  buildOpenRouterChatCompletionExtras,
  createOpenRouterClient,
  importEquipmentInferenceSessionId,
} from "../openrouterSession";
import {
  buildImportEquipmentUserPrompt,
  IMPORT_EQUIPMENT_INFERENCE_MAX_BATCH,
  IMPORT_EQUIPMENT_SYSTEM_PROMPT,
  importEquipmentJsonSchema,
  parseInferredEquipment,
  type InferImportEquipmentExerciseInput,
} from "./inferImportEquipmentSchema";
import { assertUserEntitled } from "../entitlement/assertEntitled";
import {
  IMPORT_EQUIPMENT_INFERENCE_QUOTA,
  admitDailyMonthlyQuota,
} from "../quota/dailyMonthlyQuota";
import { normalizeInferenceExerciseInputs } from "./inferenceInput";

/**
 * Transiently maps a user's distinct imported exercise names to `GymEquipment` enum values via
 * `OPENROUTER_MODEL_SMALL` (Flash). The returned name -> equipment map lives only for the
 * duration of `ResolveImportLiftsUseCase` (equipment closure + sparse-import fallback) and is
 * never persisted. Mirrors `inferCustomLifts` for auth/secrets/routing.
 */
export const inferImportEquipment = appCheckedOnCall(
  {
    secrets: ["OPENROUTER_API_KEY", "OPENROUTER_MODEL_SMALL"],
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign-in required.");
    }
    await assertUserEntitled(request.auth.uid);

    const data = request.data as { exercises?: InferImportEquipmentExerciseInput[] };
    const normalized = normalizeInferenceExerciseInputs(
      data.exercises,
      IMPORT_EQUIPMENT_INFERENCE_MAX_BATCH,
    );

    const apiKey = process.env.OPENROUTER_API_KEY;
    const model = process.env.OPENROUTER_MODEL_SMALL ?? "deepseek/deepseek-v4-flash";
    if (!apiKey) {
      throw new HttpsError("failed-precondition", "OPENROUTER_API_KEY missing.");
    }

    await admitDailyMonthlyQuota(request.auth.uid, IMPORT_EQUIPMENT_INFERENCE_QUOTA);

    const sessionId = importEquipmentInferenceSessionId(request.auth.uid);
    const client = createOpenRouterClient(apiKey, sessionId);
    const completion = await client.chat.completions.create({
      model,
      messages: [
        { role: "system", content: IMPORT_EQUIPMENT_SYSTEM_PROMPT },
        { role: "user", content: buildImportEquipmentUserPrompt(normalized) },
      ],
      response_format: {
        type: "json_schema",
        json_schema: importEquipmentJsonSchema(),
      },
      ...buildOpenRouterChatCompletionExtras(sessionId, { requireParameters: true }),
    } as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming);

    const content = completion.choices[0]?.message?.content;
    if (!content) {
      throw new HttpsError("internal", "Empty model response.");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new HttpsError("internal", "Model returned invalid JSON.");
    }

    const requestedNames = new Set(normalized.map((entry) => entry.name));
    const lifts = parseInferredEquipment(parsed, requestedNames);
    return { lifts };
  },
);
