import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { detectAndParse } from "./deterministic/formatDetector";
import { matchesStratumLogExport } from "./deterministic/stratumLogParser";
import { limitSamplePreview } from "./sliceExport";
import {
  executeMappingSpec,
  formatZeroSetsError,
  validateMappingSpec,
  type ConversionDiagnostics,
  type ConversionResult,
  type HistoryMappingSpec,
} from "./mappingConverter";
import type { JobRef } from "./jobRef";
import { createAdminToolStorage, type ToolStorage } from "./toolStorage";
import {
  DEFAULT_INTENT,
  PHASE_BY_TOOL,
  sanitizeIntent,
  validateNormalizedHistory,
} from "./schemas";
import { ImportValidationError, validationErrorToolPayload } from "./importValidation";
import { MAX_HISTORY_RAW_BYTES, MAX_HISTORY_SAMPLE_BYTES } from "./importLimits";
import {
  isOwnedImportStoragePath,
  isValidImportJobId,
  isValidPathSegment,
} from "./importPaths";
import { parseFallbackWeightUnit } from "./weightUnit";

export interface ToolContext {
  uid: string;
  jobId: string;
  jobRef: JobRef;
  sampleStoragePath: string;
  rawStoragePath: string;
  fullSliceStoragePath?: string;
  storage?: ToolStorage;
  runConverter?: (
    spec: HistoryMappingSpec,
    inputBytes: Buffer,
    fallbackWeightUnit: "Lb" | "Kg",
  ) => Promise<ConversionResult>;
}

const IGNORED_PATH_ARG_KEYS = [
  "scriptStoragePath",
  "specStoragePath",
  "rawStoragePath",
  "sampleStoragePath",
  "inputStoragePath",
] as const;

/**
 * Canonical server-only Storage path for an import job's declarative mapping spec.
 * Clients have no read or write access to `/imports/{uid}/{jobId}/spec/`.
 */
export function canonicalSpecStoragePath(uid: string, jobId: string): string {
  if (!isValidPathSegment(uid) || !isValidImportJobId(jobId)) {
    throw new Error("Invalid uid or jobId for spec storage path.");
  }
  return `imports/${uid}/${jobId}/spec/mapping.json`;
}

function resolveStorage(ctx: ToolContext): ToolStorage {
  return ctx.storage ?? createAdminToolStorage();
}

/**
 * Best-effort format label for agent conversions. Exported for unit tests.
 *
 * Order: full detector on primary path → Stratum envelope markers on primary →
 * same on fallback path (sample). Returns undefined when nothing is recognized.
 */
export async function resolveConversionFormat(
  storage: ToolStorage,
  primaryPath: string,
  fallbackPath: string | undefined,
  fileName: string,
): Promise<string | undefined> {
  const fromPrimary = await detectFormatFromPath(
    storage,
    primaryPath,
    fileName,
    MAX_HISTORY_RAW_BYTES,
  );
  if (fromPrimary) return fromPrimary;
  if (fallbackPath && fallbackPath !== primaryPath) {
    return detectFormatFromPath(storage, fallbackPath, fileName, MAX_HISTORY_SAMPLE_BYTES);
  }
  return undefined;
}

async function detectFormatFromPath(
  storage: ToolStorage,
  path: string,
  fileName: string,
  maxBytes: number,
): Promise<string | undefined> {
  try {
    const bytes = await storage.download(path, maxBytes);
    const detected = await detectAndParse(bytes, fileName);
    if (detected) return detected.format;
    // detectAndParse swallows Stratum parse errors after match — still stamp stratum.
    const text = bytes.toString("utf8");
    if (matchesStratumLogExport(text)) return "stratum";
  } catch {
    // Missing/unreadable object — try next path.
  }
  return undefined;
}

async function loadValidatedSpec(ctx: ToolContext): Promise<HistoryMappingSpec | null> {
  const storage = resolveStorage(ctx);
  const specPath = canonicalSpecStoragePath(ctx.uid, ctx.jobId);
  let specBytes: Buffer;
  try {
    specBytes = await storage.download(specPath);
  } catch {
    return null;
  }
  const parsed: unknown = JSON.parse(specBytes.toString("utf8"));
  return validateMappingSpec(parsed);
}

async function invokeConverter(
  ctx: ToolContext,
  spec: HistoryMappingSpec,
  inputPath: string,
  expectedKind: "raw" | "sample",
  fallbackWeightUnit: "Lb" | "Kg",
): Promise<ConversionResult> {
  if (!isOwnedImportStoragePath(ctx.uid, ctx.jobId, inputPath, expectedKind)) {
    throw new Error(`Invalid ${expectedKind} storage path.`);
  }
  const maxBytes =
    expectedKind === "sample" ? MAX_HISTORY_SAMPLE_BYTES : MAX_HISTORY_RAW_BYTES;
  const storage = resolveStorage(ctx);
  const inputBytes = await storage.download(inputPath, maxBytes);
  if (ctx.runConverter) {
    return ctx.runConverter(spec, inputBytes, fallbackWeightUnit);
  }
  return executeMappingSpec(spec, inputBytes, fallbackWeightUnit);
}

export async function dispatchTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<{ content: string; isError: boolean; conversionUpdated: boolean }> {
  const phase = PHASE_BY_TOOL[toolName];
  const intent = sanitizeIntent(args.intent, toolName);
  if (phase) {
    await ctx.jobRef.update({
      progressPhase: phase,
      progressMessage: intent,
      progressUpdatedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  }

  for (const key of IGNORED_PATH_ARG_KEYS) {
    if (args[key] !== undefined) {
      console.warn(
        `Ignored LLM-supplied ${key} argument on ${toolName} for ${ctx.uid}/${ctx.jobId}`,
      );
    }
  }

  try {
    switch (toolName) {
      case "write_conversion_spec":
        return await writeConversionSpec(args, ctx);
      case "execute_on_sample":
        return await executeOnSample(ctx);
      case "execute_on_full":
        return await executeOnFull(ctx);
      default:
        return { content: `Unknown tool: ${toolName}`, isError: true, conversionUpdated: false };
    }
  } catch (err) {
    if (err instanceof ImportValidationError) {
      return {
        content: validationErrorToolPayload(err.violations),
        isError: true,
        conversionUpdated: false,
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { content: message, isError: true, conversionUpdated: false };
  }
}

async function writeConversionSpec(
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<{ content: string; isError: boolean; conversionUpdated: boolean }> {
  let rawSpec: unknown = args.spec;
  if (typeof rawSpec === "string") {
    try {
      rawSpec = JSON.parse(rawSpec);
    } catch {
      return { content: "spec must be a valid JSON object", isError: true, conversionUpdated: false };
    }
  }
  if (!rawSpec || typeof rawSpec !== "object" || Array.isArray(rawSpec)) {
    return { content: "spec is required", isError: true, conversionUpdated: false };
  }

  const validated = validateMappingSpec(rawSpec);
  const specPath = canonicalSpecStoragePath(ctx.uid, ctx.jobId);
  const storage = resolveStorage(ctx);
  await storage.save(specPath, JSON.stringify(validated), "application/json");
  await ctx.jobRef.update({
    specStoragePath: specPath,
    progressMessage: DEFAULT_INTENT.write_conversion_spec,
    updatedAt: FieldValue.serverTimestamp(),
  });
  return {
    content: JSON.stringify({ saved: true }),
    isError: false,
    conversionUpdated: false,
  };
}

function hasDroppedRows(diagnostics: ConversionDiagnostics | undefined): boolean {
  if (!diagnostics) return false;
  const dc = diagnostics.droppedCounts;
  return (
    dc.skippedByRule > 0 ||
    dc.warmup > 0 ||
    dc.missingExercise > 0 ||
    dc.invalidReps > 0 ||
    dc.invalidDate > 0 ||
    dc.invalidWeight > 0 ||
    dc.missingSessionDate > 0
  );
}

async function executeOnSample(
  ctx: ToolContext,
): Promise<{ content: string; isError: boolean; conversionUpdated: boolean }> {
  const spec = await loadValidatedSpec(ctx);
  if (!spec) {
    return {
      content: "No conversion spec saved yet. Call write_conversion_spec first.",
      isError: true,
      conversionUpdated: false,
    };
  }
  const sampleJob = (await ctx.jobRef.get()).data() ?? {};
  const sampleFallback = parseFallbackWeightUnit(sampleJob.fallbackWeightUnit);
  const result = await invokeConverter(ctx, spec, ctx.sampleStoragePath, "sample", sampleFallback);
  if (result.rowCount === 0) {
    return {
      content: formatZeroSetsError(result.diagnostics),
      isError: true,
      conversionUpdated: false,
    };
  }
  const preview = limitSamplePreview(result.outputJson);
  validateNormalizedHistory(JSON.parse(result.outputJson), sampleFallback);
  await ctx.jobRef.update({
    progressMessage: `Sample looks good — ${result.rowCount} sets found`,
    updatedAt: FieldValue.serverTimestamp(),
  });
  return {
    content: JSON.stringify({
      preview,
      rowCount: result.rowCount,
      sessionCount: result.sessionCount,
      ...(hasDroppedRows(result.diagnostics) ? { diagnostics: result.diagnostics } : {}),
    }),
    isError: false,
    conversionUpdated: false,
  };
}

async function executeOnFull(
  ctx: ToolContext,
): Promise<{ content: string; isError: boolean; conversionUpdated: boolean }> {
  const spec = await loadValidatedSpec(ctx);
  if (!spec) {
    return {
      content: "No conversion spec saved yet. Call write_conversion_spec first.",
      isError: true,
      conversionUpdated: false,
    };
  }

  const jobSnap = await ctx.jobRef.get();
  const jobData = jobSnap.data() ?? {};
  const storage = resolveStorage(ctx);
  const inputPath = ctx.rawStoragePath;
  await ctx.jobRef.update({
    fullSliceStoragePath: inputPath,
    updatedAt: FieldValue.serverTimestamp(),
  });

  const fullFallback = parseFallbackWeightUnit(jobData.fallbackWeightUnit);
  const result = await invokeConverter(ctx, spec, inputPath, "raw", fullFallback);
  if (result.rowCount === 0) {
    return {
      content: formatZeroSetsError(result.diagnostics),
      isError: true,
      conversionUpdated: false,
    };
  }
  const normalized = validateNormalizedHistory(JSON.parse(result.outputJson), fullFallback);

  // Stamp format on latestConversion so the client can enable preserveStableIds
  // when the agent path was used for a first-class Stratum (or other known) file.
  // Prefer full detectAndParse; fall back to Stratum envelope markers when parse
  // of history fails after match; finally try the sample path if raw is unreadable.
  const fileName = (jobData.fileName as string | undefined) ?? "";
  const candidateSamplePath =
    typeof jobData.sampleStoragePath === "string"
      ? jobData.sampleStoragePath
      : ctx.sampleStoragePath;
  const samplePath = isOwnedImportStoragePath(ctx.uid, ctx.jobId, candidateSamplePath, "sample")
    ? candidateSamplePath
    : undefined;
  const detectedFormat = await resolveConversionFormat(storage, inputPath, samplePath, fileName);

  const ts = Date.now();
  const conversionPath = `imports/${ctx.uid}/${ctx.jobId}/conversions/${ts}/normalized.json`;
  const outputBytes = Buffer.from(JSON.stringify(normalized), "utf8");
  await storage.save(conversionPath, outputBytes, "application/json");

  const latestConversion = {
    storagePath: conversionPath,
    rowCount: result.rowCount,
    sessionCount: result.sessionCount,
    sizeBytes: outputBytes.length,
    createdAt: Timestamp.now(),
    ...(detectedFormat ? { format: detectedFormat } : {}),
  };
  await ctx.jobRef.update({
    latestConversion,
    progressMessage: `Converted ${result.rowCount} sets across ${result.sessionCount} sessions`,
    updatedAt: FieldValue.serverTimestamp(),
  });

  return {
    content: JSON.stringify({
      storagePath: conversionPath,
      rowCount: result.rowCount,
      sessionCount: result.sessionCount,
    }),
    isError: false,
    conversionUpdated: true,
  };
}
