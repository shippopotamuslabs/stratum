import { parseCsv } from "./deterministic/csvReader";
import { isMergedFollower, loadWorkbook, rawCellValue, usedRangeBounds } from "./deterministic/excelCells";
import { isXlsxBytes } from "./deterministic/macroFactorParser";
import { rpeToRir, stripSupersetSuffix } from "./deterministic/values";
import {
  normalizeImportTimestamp,
  normalizeWeightUnit,
  type NormalizedHistory,
  type NormalizedSession,
  type NormalizedSet,
} from "./schemas";

export const MAX_MAPPING_SPEC_BYTES = 32_768;
export const MAX_OUTPUT_SETS = 250_000;
export const MAX_SKIP_RULES = 32;

const MAX_HEADER_ROW_INDEX = 50;
const MAX_SAMPLE_PREVIEW_SHEETS = 5;
const MAX_SAMPLE_PREVIEW_ROWS_PER_SHEET = 35;

const UNSAFE_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const VALID_DELIMITERS = new Set([",", ";", "\t", "|"]);
const VALID_SKIP_MATCHES = new Set(["equals", "contains", "starts_with", "empty"]);
const VALID_DATE_MODES = new Set([
  "auto",
  "iso",
  "us_mdy",
  "eu_dmy",
  "excel_serial",
  "epoch_seconds",
  "epoch_millis",
]);
const VALID_WEIGHT_UNITS = new Set(["Lb", "Kg"]);

export interface ConversionDropCounts {
  skippedByRule: number;
  warmup: number;
  missingExercise: number;
  invalidReps: number;
  invalidDate: number;
  invalidWeight: number;
  missingSessionDate: number;
}

export interface ConversionDiagnosticSamples {
  invalidDate: string[];
  invalidReps: string[];
  invalidWeight: string[];
}

export interface ConversionDiagnostics {
  totalRowsScanned: number;
  emittedSets: number;
  droppedCounts: ConversionDropCounts;
  samples: ConversionDiagnosticSamples;
  availableHeaders?: string[];
  availableKeys?: string[];
}

export interface ConversionResult {
  outputJson: string;
  rowCount: number;
  sessionCount: number;
  diagnostics?: ConversionDiagnostics;
}

export interface SkipRowRule {
  column: string;
  match: "equals" | "contains" | "starts_with" | "empty";
  values?: string[];
}

export type DateFormatMode =
  | "auto"
  | "iso"
  | "us_mdy"
  | "eu_dmy"
  | "excel_serial"
  | "epoch_seconds"
  | "epoch_millis";

export interface TabularMappingSpec {
  kind: "tabular";
  delimiter?: "," | ";" | "\t" | "|";
  sheetName?: string;
  headerRowIndex?: number;
  columns: {
    exercise: string;
    date: string;
    time?: string;
    endedAt?: string;
    sessionKey?: string[];
    weight?: string;
    weightUnit?: string;
    reps: string;
    rir?: string;
    rpe?: string;
    setType?: string;
  };
  weightUnit?: "Lb" | "Kg";
  weightMultiplier?: number;
  skipRowRules?: SkipRowRule[];
  carryForwardColumns?: string[];
  dateFormat?: DateFormatMode;
  sourceApp?: string;
}

export interface JsonMappingSpec {
  kind: "json";
  sessionsPath?: string;
  exercisesPath?: string;
  setsPath?: string;
  rowsPath?: string;
  sessionFields?: {
    id?: string;
    startedAt?: string;
    endedAt?: string;
    title?: string;
  };
  exerciseFields?: {
    name: string;
  };
  setFields: {
    id?: string;
    exercise?: string;
    date?: string;
    time?: string;
    sessionKey?: string[];
    weight?: string;
    weightUnit?: string;
    reps: string;
    rir?: string;
    rpe?: string;
    setType?: string;
  };
  weightUnit?: "Lb" | "Kg";
  weightMultiplier?: number;
  skipRowRules?: SkipRowRule[];
  dateFormat?: DateFormatMode;
  sourceApp?: string;
}

export type HistoryMappingSpec = TabularMappingSpec | JsonMappingSpec;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertSafeIdentifier(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${fieldName} must be a non-empty string.`);
  }
  const segments = trimmed.split(".");
  for (const seg of segments) {
    if (seg.length === 0 || UNSAFE_PATH_SEGMENTS.has(seg)) {
      throw new Error(`${fieldName} contains forbidden segment: ${seg || "(empty)"}`);
    }
  }
  return trimmed;
}

function assertSafeColumnOrPath(value: unknown, fieldName: string): string {
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a string.`);
  }
  return assertSafeIdentifier(value, fieldName);
}

function optionalSafeColumnOrPath(value: unknown, fieldName: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  return assertSafeColumnOrPath(value, fieldName);
}

function optionalSafeStringArray(value: unknown, fieldName: string): string[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error(`${fieldName} must be an array of strings.`);
  }
  return value.map((item, idx) => assertSafeColumnOrPath(item, `${fieldName}[${idx}]`));
}

function optionalPlainString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a string.`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function validateCommonOptions(
  obj: Record<string, unknown>,
): {
  weightUnit?: "Lb" | "Kg";
  weightMultiplier?: number;
  skipRowRules?: SkipRowRule[];
  dateFormat?: DateFormatMode;
  sourceApp?: string;
} {
  let weightUnit: "Lb" | "Kg" | undefined;
  if (obj.weightUnit !== undefined && obj.weightUnit !== null) {
    if (typeof obj.weightUnit !== "string" || !VALID_WEIGHT_UNITS.has(obj.weightUnit)) {
      throw new Error('weightUnit must be "Lb" or "Kg".');
    }
    weightUnit = obj.weightUnit as "Lb" | "Kg";
  }

  let weightMultiplier: number | undefined;
  if (obj.weightMultiplier !== undefined && obj.weightMultiplier !== null) {
    if (
      typeof obj.weightMultiplier !== "number" ||
      !Number.isFinite(obj.weightMultiplier) ||
      obj.weightMultiplier <= 0
    ) {
      throw new Error("weightMultiplier must be a positive finite number.");
    }
    weightMultiplier = obj.weightMultiplier;
  }

  let skipRowRules: SkipRowRule[] | undefined;
  if (obj.skipRowRules !== undefined && obj.skipRowRules !== null) {
    if (!Array.isArray(obj.skipRowRules)) {
      throw new Error("skipRowRules must be an array.");
    }
    if (obj.skipRowRules.length > MAX_SKIP_RULES) {
      throw new Error(`skipRowRules must contain at most ${MAX_SKIP_RULES} rules.`);
    }
    skipRowRules = obj.skipRowRules.map((rule, idx) => {
      if (!isPlainRecord(rule)) {
        throw new Error(`skipRowRules[${idx}] must be an object.`);
      }
      const column = assertSafeColumnOrPath(rule.column, `skipRowRules[${idx}].column`);
      if (typeof rule.match !== "string" || !VALID_SKIP_MATCHES.has(rule.match)) {
        throw new Error(
          `skipRowRules[${idx}].match must be one of equals, contains, starts_with, empty.`,
        );
      }
      const match = rule.match as SkipRowRule["match"];
      let values: string[] | undefined;
      if (rule.values !== undefined && rule.values !== null) {
        if (!Array.isArray(rule.values) || !rule.values.every((v) => typeof v === "string")) {
          throw new Error(`skipRowRules[${idx}].values must be an array of strings.`);
        }
        values = rule.values;
      }
      if (match !== "empty" && (!values || values.length === 0)) {
        throw new Error(`skipRowRules[${idx}].values is required for match="${match}".`);
      }
      return {
        column,
        match,
        ...(values ? { values } : {}),
      };
    });
  }

  let dateFormat: DateFormatMode | undefined;
  if (obj.dateFormat !== undefined && obj.dateFormat !== null) {
    if (typeof obj.dateFormat !== "string" || !VALID_DATE_MODES.has(obj.dateFormat)) {
      throw new Error("dateFormat is invalid.");
    }
    dateFormat = obj.dateFormat as DateFormatMode;
  }

  const sourceApp = optionalPlainString(obj.sourceApp, "sourceApp");

  return {
    ...(weightUnit !== undefined ? { weightUnit } : {}),
    ...(weightMultiplier !== undefined ? { weightMultiplier } : {}),
    ...(skipRowRules !== undefined ? { skipRowRules } : {}),
    ...(dateFormat !== undefined ? { dateFormat } : {}),
    ...(sourceApp !== undefined ? { sourceApp } : {}),
  };
}

export function validateMappingSpec(raw: unknown): HistoryMappingSpec {
  if (!isPlainRecord(raw)) {
    throw new Error("Mapping spec must be a JSON object.");
  }
  const serializedBytes = Buffer.byteLength(JSON.stringify(raw), "utf8");
  if (serializedBytes > MAX_MAPPING_SPEC_BYTES) {
    throw new Error(`Mapping spec exceeds maximum size of ${MAX_MAPPING_SPEC_BYTES} bytes.`);
  }

  const common = validateCommonOptions(raw);

  if (raw.kind === "tabular") {
    let delimiter: TabularMappingSpec["delimiter"];
    if (raw.delimiter !== undefined && raw.delimiter !== null) {
      if (typeof raw.delimiter !== "string" || !VALID_DELIMITERS.has(raw.delimiter)) {
        throw new Error('delimiter must be one of ",", ";", "\\t", or "|".');
      }
      delimiter = raw.delimiter as TabularMappingSpec["delimiter"];
    }

    const sheetName = optionalPlainString(raw.sheetName, "sheetName");

    let headerRowIndex: number | undefined;
    if (raw.headerRowIndex !== undefined && raw.headerRowIndex !== null) {
      if (
        typeof raw.headerRowIndex !== "number" ||
        !Number.isInteger(raw.headerRowIndex) ||
        raw.headerRowIndex < 0 ||
        raw.headerRowIndex > MAX_HEADER_ROW_INDEX
      ) {
        throw new Error(`headerRowIndex must be an integer between 0 and ${MAX_HEADER_ROW_INDEX}.`);
      }
      headerRowIndex = raw.headerRowIndex;
    }

    if (!isPlainRecord(raw.columns)) {
      throw new Error("columns must be an object.");
    }
    const cols = raw.columns;
    const columns: TabularMappingSpec["columns"] = {
      exercise: assertSafeColumnOrPath(cols.exercise, "columns.exercise"),
      date: assertSafeColumnOrPath(cols.date, "columns.date"),
      reps: assertSafeColumnOrPath(cols.reps, "columns.reps"),
      ...(optionalSafeColumnOrPath(cols.time, "columns.time") !== undefined
        ? { time: optionalSafeColumnOrPath(cols.time, "columns.time") }
        : {}),
      ...(optionalSafeColumnOrPath(cols.endedAt, "columns.endedAt") !== undefined
        ? { endedAt: optionalSafeColumnOrPath(cols.endedAt, "columns.endedAt") }
        : {}),
      ...(optionalSafeStringArray(cols.sessionKey, "columns.sessionKey") !== undefined
        ? { sessionKey: optionalSafeStringArray(cols.sessionKey, "columns.sessionKey") }
        : {}),
      ...(optionalSafeColumnOrPath(cols.weight, "columns.weight") !== undefined
        ? { weight: optionalSafeColumnOrPath(cols.weight, "columns.weight") }
        : {}),
      ...(optionalSafeColumnOrPath(cols.weightUnit, "columns.weightUnit") !== undefined
        ? { weightUnit: optionalSafeColumnOrPath(cols.weightUnit, "columns.weightUnit") }
        : {}),
      ...(optionalSafeColumnOrPath(cols.rir, "columns.rir") !== undefined
        ? { rir: optionalSafeColumnOrPath(cols.rir, "columns.rir") }
        : {}),
      ...(optionalSafeColumnOrPath(cols.rpe, "columns.rpe") !== undefined
        ? { rpe: optionalSafeColumnOrPath(cols.rpe, "columns.rpe") }
        : {}),
      ...(optionalSafeColumnOrPath(cols.setType, "columns.setType") !== undefined
        ? { setType: optionalSafeColumnOrPath(cols.setType, "columns.setType") }
        : {}),
    };

    const carryForwardColumns = optionalSafeStringArray(
      raw.carryForwardColumns,
      "carryForwardColumns",
    );

    return {
      kind: "tabular",
      ...(delimiter !== undefined ? { delimiter } : {}),
      ...(sheetName !== undefined ? { sheetName } : {}),
      ...(headerRowIndex !== undefined ? { headerRowIndex } : {}),
      columns,
      ...(carryForwardColumns !== undefined ? { carryForwardColumns } : {}),
      ...common,
    };
  }

  if (raw.kind === "json") {
    const sessionsPath = optionalDotPathAllowEmpty(raw.sessionsPath, "sessionsPath");
    const exercisesPath = optionalSafeColumnOrPath(raw.exercisesPath, "exercisesPath");
    const setsPath = optionalSafeColumnOrPath(raw.setsPath, "setsPath");
    const rowsPath = optionalDotPathAllowEmpty(raw.rowsPath, "rowsPath");

    if (sessionsPath === undefined && rowsPath === undefined) {
      throw new Error("JSON mapping spec must specify either sessionsPath or rowsPath.");
    }

    let sessionFields: JsonMappingSpec["sessionFields"];
    if (raw.sessionFields !== undefined && raw.sessionFields !== null) {
      if (!isPlainRecord(raw.sessionFields)) {
        throw new Error("sessionFields must be an object.");
      }
      sessionFields = {
        ...(optionalSafeColumnOrPath(raw.sessionFields.id, "sessionFields.id") !== undefined
          ? { id: optionalSafeColumnOrPath(raw.sessionFields.id, "sessionFields.id") }
          : {}),
        ...(optionalSafeColumnOrPath(raw.sessionFields.startedAt, "sessionFields.startedAt") !==
        undefined
          ? {
              startedAt: optionalSafeColumnOrPath(
                raw.sessionFields.startedAt,
                "sessionFields.startedAt",
              ),
            }
          : {}),
        ...(optionalSafeColumnOrPath(raw.sessionFields.endedAt, "sessionFields.endedAt") !==
        undefined
          ? { endedAt: optionalSafeColumnOrPath(raw.sessionFields.endedAt, "sessionFields.endedAt") }
          : {}),
        ...(optionalSafeColumnOrPath(raw.sessionFields.title, "sessionFields.title") !== undefined
          ? { title: optionalSafeColumnOrPath(raw.sessionFields.title, "sessionFields.title") }
          : {}),
      };
    }

    let exerciseFields: JsonMappingSpec["exerciseFields"];
    if (raw.exerciseFields !== undefined && raw.exerciseFields !== null) {
      if (!isPlainRecord(raw.exerciseFields)) {
        throw new Error("exerciseFields must be an object.");
      }
      exerciseFields = {
        name: assertSafeColumnOrPath(raw.exerciseFields.name, "exerciseFields.name"),
      };
    }

    if (!isPlainRecord(raw.setFields)) {
      throw new Error("setFields must be an object.");
    }
    const sf = raw.setFields;
    const setFields: JsonMappingSpec["setFields"] = {
      reps: assertSafeColumnOrPath(sf.reps, "setFields.reps"),
      ...(optionalSafeColumnOrPath(sf.id, "setFields.id") !== undefined
        ? { id: optionalSafeColumnOrPath(sf.id, "setFields.id") }
        : {}),
      ...(optionalSafeColumnOrPath(sf.exercise, "setFields.exercise") !== undefined
        ? { exercise: optionalSafeColumnOrPath(sf.exercise, "setFields.exercise") }
        : {}),
      ...(optionalSafeColumnOrPath(sf.date, "setFields.date") !== undefined
        ? { date: optionalSafeColumnOrPath(sf.date, "setFields.date") }
        : {}),
      ...(optionalSafeColumnOrPath(sf.time, "setFields.time") !== undefined
        ? { time: optionalSafeColumnOrPath(sf.time, "setFields.time") }
        : {}),
      ...(optionalSafeStringArray(sf.sessionKey, "setFields.sessionKey") !== undefined
        ? { sessionKey: optionalSafeStringArray(sf.sessionKey, "setFields.sessionKey") }
        : {}),
      ...(optionalSafeColumnOrPath(sf.weight, "setFields.weight") !== undefined
        ? { weight: optionalSafeColumnOrPath(sf.weight, "setFields.weight") }
        : {}),
      ...(optionalSafeColumnOrPath(sf.weightUnit, "setFields.weightUnit") !== undefined
        ? { weightUnit: optionalSafeColumnOrPath(sf.weightUnit, "setFields.weightUnit") }
        : {}),
      ...(optionalSafeColumnOrPath(sf.rir, "setFields.rir") !== undefined
        ? { rir: optionalSafeColumnOrPath(sf.rir, "setFields.rir") }
        : {}),
      ...(optionalSafeColumnOrPath(sf.rpe, "setFields.rpe") !== undefined
        ? { rpe: optionalSafeColumnOrPath(sf.rpe, "setFields.rpe") }
        : {}),
      ...(optionalSafeColumnOrPath(sf.setType, "setFields.setType") !== undefined
        ? { setType: optionalSafeColumnOrPath(sf.setType, "setFields.setType") }
        : {}),
    };

    return {
      kind: "json",
      ...(sessionsPath !== undefined ? { sessionsPath } : {}),
      ...(exercisesPath !== undefined ? { exercisesPath } : {}),
      ...(setsPath !== undefined ? { setsPath } : {}),
      ...(rowsPath !== undefined ? { rowsPath } : {}),
      ...(sessionFields !== undefined ? { sessionFields } : {}),
      ...(exerciseFields !== undefined ? { exerciseFields } : {}),
      setFields,
      ...common,
    };
  }

  throw new Error('Mapping spec kind must be "tabular" or "json".');
}

function optionalDotPathAllowEmpty(value: unknown, fieldName: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "$") {
    return trimmed;
  }
  return assertSafeIdentifier(trimmed, fieldName);
}

function getOwnDotPath(root: unknown, dotPath: string | undefined): unknown {
  if (dotPath === undefined) {
    return undefined;
  }
  if (dotPath === "" || dotPath === "$") {
    return root;
  }
  const segments = dotPath.split(".");
  let current: unknown = root;
  for (const seg of segments) {
    if (UNSAFE_PATH_SEGMENTS.has(seg)) {
      return undefined;
    }
    if (Array.isArray(current)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) {
        return undefined;
      }
      current = current[idx];
      continue;
    }
    if (!isPlainRecord(current) || !Object.prototype.hasOwnProperty.call(current, seg)) {
      return undefined;
    }
    current = current[seg];
  }
  return current;
}

function stringifyScalar(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    return value.trim();
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return "";
}

function detectDelimiter(text: string): "," | ";" | "\t" | "|" {
  const firstLines = text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .slice(0, 5);
  const sample = firstLines.join("\n");
  const candidates: Array<"," | ";" | "\t" | "|"> = [",", ";", "\t", "|"];
  let best: "," | ";" | "\t" | "|" = ",";
  let bestCount = -1;
  for (const delim of candidates) {
    let count = 0;
    let inQuotes = false;
    for (let i = 0; i < sample.length; i += 1) {
      const ch = sample[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (!inQuotes && ch === delim) {
        count += 1;
      }
    }
    if (count > bestCount) {
      bestCount = count;
      best = delim;
    }
  }
  return best;
}

function stripUtf8Bom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

async function readTabularMatrix(
  rawBytes: Buffer,
  spec: TabularMappingSpec,
): Promise<{ matrix: string[][]; delimiter?: string }> {
  if (isXlsxBytes(rawBytes)) {
    const workbook = await loadWorkbook(rawBytes);
    let sheet = workbook.worksheets[0];
    if (spec.sheetName) {
      const target = spec.sheetName.trim().toLowerCase();
      const matched =
        workbook.getWorksheet(spec.sheetName) ??
        workbook.worksheets.find((w) => w.name.trim().toLowerCase() === target);
      if (!matched) {
        const available = workbook.worksheets.map((w) => JSON.stringify(w.name)).join(", ");
        throw new Error(
          `Worksheet "${spec.sheetName}" not found. Available worksheets: [${available}].`,
        );
      }
      sheet = matched;
    }
    if (!sheet) {
      return { matrix: [] };
    }
    const bounds = usedRangeBounds(sheet);
    if (!bounds) {
      return { matrix: [] };
    }
    const matrix: string[][] = [];
    for (let r = bounds.top; r <= bounds.bottom; r += 1) {
      const row = sheet.getRow(r);
      const cells: string[] = [];
      let hasContent = false;
      for (let c = bounds.left; c <= bounds.right; c += 1) {
        const cell = row.getCell(c);
        if (isMergedFollower(cell)) {
          cells.push("");
          continue;
        }
        const val = rawCellValue(cell);
        if (val === null || val === undefined || val === "") {
          cells.push("");
          continue;
        }
        if (val instanceof Date) {
          cells.push(val.toISOString());
          hasContent = true;
          continue;
        }
        const s = String(val).trim();
        cells.push(s);
        if (s.length > 0) {
          hasContent = true;
        }
      }
      if (hasContent) {
        matrix.push(cells);
      }
    }
    return { matrix };
  }

  const text = stripUtf8Bom(rawBytes.toString("utf8"));
  const delimiter = spec.delimiter ?? detectDelimiter(text);
  return { matrix: parseCsv(text, delimiter), delimiter };
}

interface ColumnLookup {
  exact: Map<string, number>;
  lower: Map<string, number>;
}

function buildColumnLookup(headerRow: string[]): ColumnLookup {
  const exact = new Map<string, number>();
  const lower = new Map<string, number>();
  headerRow.forEach((cell, idx) => {
    const trimmed = cell.trim();
    if (!exact.has(trimmed)) {
      exact.set(trimmed, idx);
    }
    const lc = trimmed.toLowerCase();
    if (!lower.has(lc)) {
      lower.set(lc, idx);
    }
  });
  return { exact, lower };
}

function resolveColumnIndex(lookup: ColumnLookup, columnRef: string): number | undefined {
  const trimmed = columnRef.trim();
  const byExact = lookup.exact.get(trimmed);
  if (byExact !== undefined) {
    return byExact;
  }
  const byLower = lookup.lower.get(trimmed.toLowerCase());
  if (byLower !== undefined) {
    return byLower;
  }
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  return undefined;
}

function readRowCell(row: string[], lookup: ColumnLookup, columnRef: string | undefined): string {
  if (!columnRef) {
    return "";
  }
  const idx = resolveColumnIndex(lookup, columnRef);
  if (idx === undefined || idx < 0 || idx >= row.length) {
    return "";
  }
  return (row[idx] ?? "").trim();
}

function matchesSkipRules(
  rules: SkipRowRule[] | undefined,
  readValue: (column: string) => string,
): boolean {
  if (!rules || rules.length === 0) {
    return false;
  }
  for (const rule of rules) {
    const rawVal = readValue(rule.column).trim();
    const lcVal = rawVal.toLowerCase();
    if (rule.match === "empty") {
      if (lcVal.length === 0) {
        return true;
      }
      continue;
    }
    const candidates = rule.values ?? [];
    for (const target of candidates) {
      const lcTarget = target.trim().toLowerCase();
      if (rule.match === "equals" && lcVal === lcTarget) {
        return true;
      }
      if (rule.match === "contains" && lcTarget.length > 0 && lcVal.includes(lcTarget)) {
        return true;
      }
      if (rule.match === "starts_with" && lcTarget.length > 0 && lcVal.startsWith(lcTarget)) {
        return true;
      }
    }
  }
  return false;
}

const MONTHS_BY_ABBR: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

function formatUtcIso(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): string | null {
  if (
    year < 1970 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  const dt = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return dt.toISOString().replace(".000Z", "Z");
}

function parseTimePart(rawTime: string): { hour: number; minute: number; second: number } | null {
  const m = rawTime
    .trim()
    .match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?$/i);
  if (!m) {
    return null;
  }
  let hour = Number(m[1]);
  const minute = Number(m[2]);
  const second = m[3] ? Number(m[3]) : 0;
  const ampm = m[4]?.toUpperCase();
  if (ampm === "AM") {
    if (hour === 12) hour = 0;
  } else if (ampm === "PM") {
    if (hour < 12) hour += 12;
  }
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return null;
  }
  return { hour, minute, second };
}

function combineDateAndTime(dateIso: string, timeRaw: string | undefined): string {
  if (!timeRaw || !timeRaw.trim()) {
    return dateIso;
  }
  const parsedTime = parseTimePart(timeRaw);
  if (!parsedTime) {
    return dateIso;
  }
  const datePart = dateIso.slice(0, 10);
  const hh = String(parsedTime.hour).padStart(2, "0");
  const mm = String(parsedTime.minute).padStart(2, "0");
  const ss = String(parsedTime.second).padStart(2, "0");
  return `${datePart}T${hh}:${mm}:${ss}Z`;
}

export function parseFlexibleDate(
  rawDate: string,
  mode: DateFormatMode = "auto",
  rawTime?: string,
): string | null {
  const trimmed = rawDate.trim();
  if (!trimmed) {
    return null;
  }

  if (mode === "excel_serial" || (mode === "auto" && /^\d{4,6}(\.\d+)?$/.test(trimmed))) {
    const num = Number(trimmed);
    if (Number.isFinite(num) && num >= 20000 && num <= 80000) {
      const ms = Math.round((num - 25569) * 86400 * 1000);
      const iso = new Date(ms).toISOString().replace(".000Z", "Z");
      return combineDateAndTime(iso, rawTime);
    }
    if (mode === "excel_serial") {
      return null;
    }
  }

  if (mode === "epoch_seconds" || (mode === "auto" && /^\d{9,10}(\.\d+)?$/.test(trimmed))) {
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 100_000_000 && num < 10_000_000_000) {
      return new Date(num * 1000).toISOString().replace(".000Z", "Z");
    }
    if (mode === "epoch_seconds") {
      return null;
    }
  }

  if (mode === "epoch_millis" || (mode === "auto" && /^\d{12,13}$/.test(trimmed))) {
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 100_000_000_000) {
      return new Date(num).toISOString().replace(".000Z", "Z");
    }
    if (mode === "epoch_millis") {
      return null;
    }
  }

  // Standard ISO-8601 (YYYY-MM-DD, YYYY-MM-DDTHH:MM:SS[Z|±HH:MM])
  if (mode === "auto" || mode === "iso") {
    try {
      const iso = normalizeImportTimestamp(trimmed);
      return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? combineDateAndTime(iso, rawTime) : iso;
    } catch {
      // Try additional ISO-like variants below.
    }
    // Space-separated ISO: YYYY-MM-DD HH:MM[:SS] or YYYY/MM/DD[ HH:MM[:SS]]
    const ymdMatch = trimmed.match(
      /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM))?))?$/i,
    );
    if (ymdMatch) {
      const year = Number(ymdMatch[1]);
      const month = Number(ymdMatch[2]);
      const day = Number(ymdMatch[3]);
      if (ymdMatch[4]) {
        const t = parseTimePart(ymdMatch[4]);
        if (!t) return null;
        return formatUtcIso(year, month, day, t.hour, t.minute, t.second);
      }
      const base = formatUtcIso(year, month, day);
      return base ? combineDateAndTime(base, rawTime) : null;
    }
  }

  // Named month formats: "17 Dec 2025, 12:37" or "17 Dec 2025"
  if (mode === "auto") {
    const dmyMonthName = trimmed.match(
      /^(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})(?:,?\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM))?))?$/i,
    );
    if (dmyMonthName) {
      const day = Number(dmyMonthName[1]);
      const month = MONTHS_BY_ABBR[dmyMonthName[2].toLowerCase()];
      const year = Number(dmyMonthName[3]);
      if (month) {
        if (dmyMonthName[4]) {
          const t = parseTimePart(dmyMonthName[4]);
          if (!t) return null;
          return formatUtcIso(year, month, day, t.hour, t.minute, t.second);
        }
        const base = formatUtcIso(year, month, day);
        return base ? combineDateAndTime(base, rawTime) : null;
      }
    }

    // "Dec 17, 2025" or "December 17, 2025 14:30"
    const mdyMonthName = trimmed.match(
      /^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})(?:\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM))?))?$/i,
    );
    if (mdyMonthName) {
      const month = MONTHS_BY_ABBR[mdyMonthName[1].toLowerCase()];
      const day = Number(mdyMonthName[2]);
      const year = Number(mdyMonthName[3]);
      if (month) {
        if (mdyMonthName[4]) {
          const t = parseTimePart(mdyMonthName[4]);
          if (!t) return null;
          return formatUtcIso(year, month, day, t.hour, t.minute, t.second);
        }
        const base = formatUtcIso(year, month, day);
        return base ? combineDateAndTime(base, rawTime) : null;
      }
    }
  }

  // Numeric slash/dash dates: MM/DD/YYYY vs DD/MM/YYYY
  const slashMatch = trimmed.match(
    /^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})(?:[ T,]+\s*(\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM))?))?$/i,
  );
  if (slashMatch) {
    const first = Number(slashMatch[1]);
    const second = Number(slashMatch[2]);
    let year = Number(slashMatch[3]);
    if (year < 100) {
      year += year >= 70 ? 1900 : 2000;
    }
    let month: number;
    let day: number;
    if (mode === "eu_dmy") {
      day = first;
      month = second;
    } else if (mode === "us_mdy") {
      month = first;
      day = second;
    } else if (first > 12) {
      day = first;
      month = second;
    } else {
      month = first;
      day = second;
    }
    if (slashMatch[4]) {
      const t = parseTimePart(slashMatch[4]);
      if (!t) return null;
      return formatUtcIso(year, month, day, t.hour, t.minute, t.second);
    }
    const base = formatUtcIso(year, month, day);
    return base ? combineDateAndTime(base, rawTime) : null;
  }

  return null;
}

function parsePositiveReps(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const match = trimmed.match(/^(\d+(?:\.\d+)?)(?:\s*reps?)?$/i);
  if (!match) {
    return null;
  }
  const val = Number(match[1]);
  if (!Number.isFinite(val) || !Number.isInteger(val) || val <= 0) {
    return null;
  }
  return val;
}

function parseWeightAndUnit(
  rawWeight: string,
  rawUnitColumn: string,
  specUnit: "Lb" | "Kg" | undefined,
  fallbackUnit: "Lb" | "Kg",
  multiplier: number,
): { weightAmount: number; weightUnit: "Lb" | "Kg" } | null {
  const trimmed = rawWeight.trim();
  let weightAmount = 0;
  let inlineUnit: "Lb" | "Kg" | undefined;

  if (trimmed === "" || /^(bw|bodyweight|body\s*weight|-|n\/a)$/i.test(trimmed)) {
    weightAmount = 0;
  } else {
    const m = trimmed.match(/^(-?\d+(?:[.,]\d+)?)\s*([a-zA-Z.]*)$/);
    if (!m) {
      return null;
    }
    const normalizedNum = Number(m[1].replace(",", "."));
    if (!Number.isFinite(normalizedNum) || normalizedNum < 0) {
      return null;
    }
    weightAmount = normalizedNum * multiplier;
    if (m[2].trim()) {
      try {
        inlineUnit = normalizeWeightUnit(m[2].trim());
      } catch {
        return null;
      }
    }
  }

  let weightUnit: "Lb" | "Kg" | undefined = inlineUnit;
  if (!weightUnit && rawUnitColumn.trim()) {
    try {
      weightUnit = normalizeWeightUnit(rawUnitColumn.trim());
    } catch {
      weightUnit = undefined;
    }
  }
  weightUnit = weightUnit ?? specUnit ?? fallbackUnit;
  return { weightAmount, weightUnit };
}

function parseNonNegativeInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
    return null;
  }
  return n;
}

function resolveRir(rawRir: string, rawRpe: string): number | undefined {
  const rir = parseNonNegativeInt(rawRir);
  if (rir !== null) {
    return rir;
  }
  if (rawRpe.trim()) {
    const fromRpe = rpeToRir(rawRpe);
    if (fromRpe !== null && fromRpe >= 0) {
      return fromRpe;
    }
  }
  return undefined;
}

function isWarmupOrSkippedSetType(rawSetType: string): boolean {
  const lc = rawSetType.trim().toLowerCase();
  return lc === "warmup" || lc === "warm-up" || lc === "warm up" || lc === "w";
}

const MAX_DIAGNOSTIC_SAMPLES = 5;
const MAX_DIAGNOSTIC_SAMPLE_CHARS = 80;

function createDiagnostics(extra?: {
  availableHeaders?: string[];
  availableKeys?: string[];
}): ConversionDiagnostics {
  return {
    totalRowsScanned: 0,
    emittedSets: 0,
    droppedCounts: {
      skippedByRule: 0,
      warmup: 0,
      missingExercise: 0,
      invalidReps: 0,
      invalidDate: 0,
      invalidWeight: 0,
      missingSessionDate: 0,
    },
    samples: {
      invalidDate: [],
      invalidReps: [],
      invalidWeight: [],
    },
    ...(extra?.availableHeaders !== undefined ? { availableHeaders: extra.availableHeaders } : {}),
    ...(extra?.availableKeys !== undefined ? { availableKeys: extra.availableKeys } : {}),
  };
}

function addSample(list: string[], raw: string): void {
  if (list.length >= MAX_DIAGNOSTIC_SAMPLES) {
    return;
  }
  const trimmed = raw.trim().slice(0, MAX_DIAGNOSTIC_SAMPLE_CHARS);
  if (trimmed.length === 0 || list.includes(trimmed)) {
    return;
  }
  list.push(trimmed);
}

export function formatZeroSetsError(diagnostics?: ConversionDiagnostics): string {
  if (!diagnostics) {
    return (
      "Conversion produced 0 sets. Check your mapping spec (columns/setFields, dateFormat, " +
      "headerRowIndex, delimiter, or skipRowRules) and run execute_on_sample again."
    );
  }
  const dc = diagnostics.droppedCounts;
  const parts: string[] = [];
  const pushCount = (label: string, count: number, samples?: string[]) => {
    if (count <= 0) return;
    if (samples && samples.length > 0) {
      parts.push(`${label}=${count} (e.g. ${samples.map((s) => JSON.stringify(s)).join(", ")})`);
    } else {
      parts.push(`${label}=${count}`);
    }
  };
  pushCount("skippedByRule", dc.skippedByRule);
  pushCount("warmup", dc.warmup);
  pushCount("missingExercise", dc.missingExercise);
  pushCount("invalidReps", dc.invalidReps, diagnostics.samples.invalidReps);
  pushCount("invalidDate", dc.invalidDate, diagnostics.samples.invalidDate);
  pushCount("invalidWeight", dc.invalidWeight, diagnostics.samples.invalidWeight);
  pushCount("missingSessionDate", dc.missingSessionDate);

  const summary =
    parts.length > 0
      ? `Dropped rows: ${parts.join("; ")}.`
      : "No matching workout set rows were found.";
  const contextParts: string[] = [];
  if (diagnostics.availableHeaders && diagnostics.availableHeaders.length > 0) {
    contextParts.push(
      `Available headers: [${diagnostics.availableHeaders.map((h) => JSON.stringify(h)).join(", ")}]`,
    );
  }
  if (diagnostics.availableKeys && diagnostics.availableKeys.length > 0) {
    contextParts.push(
      `Available keys: [${diagnostics.availableKeys.map((k) => JSON.stringify(k)).join(", ")}]`,
    );
  }
  const context = contextParts.length > 0 ? ` ${contextParts.join(". ")}.` : "";
  return (
    `Conversion produced 0 sets across ${diagnostics.totalRowsScanned} scanned row(s). ` +
    `${summary}${context} Update the mapping spec (columns/setFields, dateFormat, headerRowIndex, ` +
    "delimiter, or skipRowRules) and run execute_on_sample again."
  );
}

function buildResult(
  sessions: NormalizedSession[],
  sets: NormalizedSet[],
  diagnostics?: ConversionDiagnostics,
): ConversionResult {
  const history: NormalizedHistory = { sessions, sets };
  if (diagnostics) {
    diagnostics.emittedSets = sets.length;
  }
  return {
    outputJson: JSON.stringify(history),
    rowCount: sets.length,
    sessionCount: sessions.length,
    ...(diagnostics ? { diagnostics } : {}),
  };
}

function collectReferencedTabularColumns(spec: TabularMappingSpec): string[] {
  const refs: string[] = [
    spec.columns.exercise,
    spec.columns.date,
    spec.columns.reps,
  ];
  const optionalCols = [
    spec.columns.time,
    spec.columns.endedAt,
    spec.columns.weight,
    spec.columns.weightUnit,
    spec.columns.rir,
    spec.columns.rpe,
    spec.columns.setType,
    ...(spec.columns.sessionKey ?? []),
    ...(spec.carryForwardColumns ?? []),
    ...(spec.skipRowRules?.map((r) => r.column) ?? []),
  ];
  for (const col of optionalCols) {
    if (col !== undefined) {
      refs.push(col);
    }
  }
  return [...new Set(refs.map((c) => c.trim()))];
}

async function convertTabular(
  spec: TabularMappingSpec,
  rawBytes: Buffer,
  fallbackUnit: "Lb" | "Kg",
): Promise<ConversionResult> {
  const { matrix, delimiter } = await readTabularMatrix(rawBytes, spec);
  if (matrix.length === 0) {
    throw new Error("File contains no non-empty rows.");
  }
  const headerIdx = spec.headerRowIndex ?? 0;
  if (matrix.length <= headerIdx) {
    throw new Error(
      `headerRowIndex ${headerIdx} is out of range; file has ${matrix.length} non-empty row(s).`,
    );
  }
  const headerRow = matrix[headerIdx];
  const lookup = buildColumnLookup(headerRow);
  const missingColumns = collectReferencedTabularColumns(spec).filter((colRef) => {
    const idx = resolveColumnIndex(lookup, colRef);
    return idx === undefined || idx < 0 || idx >= headerRow.length;
  });
  if (missingColumns.length > 0) {
    const delimInfo = delimiter !== undefined ? ` delimiter=${JSON.stringify(delimiter)}` : "";
    const headersText = headerRow.map((h) => JSON.stringify(h)).join(", ");
    throw new Error(
      `Column(s) not found at headerRowIndex ${headerIdx}${delimInfo}: ` +
        `[${missingColumns.map((c) => JSON.stringify(c)).join(", ")}]. ` +
        `Available headers: [${headersText}].`,
    );
  }

  const diagnostics = createDiagnostics({ availableHeaders: headerRow });
  if (matrix.length <= headerIdx + 1) {
    return buildResult([], [], diagnostics);
  }

  const carryCache = new Map<string, string>();
  const carrySet = new Set((spec.carryForwardColumns ?? []).map((c) => c.trim()));
  const multiplier = spec.weightMultiplier ?? 1;
  const dateMode = spec.dateFormat ?? "auto";

  const sessions: NormalizedSession[] = [];
  const sessionIndexByKey = new Map<string, number>();
  const sets: NormalizedSet[] = [];
  const perExerciseIndex = new Map<string, number>();

  for (let r = headerIdx + 1; r < matrix.length; r += 1) {
    const row = matrix[r];
    if (row.every((cell) => cell.trim() === "")) {
      continue;
    }
    diagnostics.totalRowsScanned += 1;

    const readCol = (colRef: string): string => {
      const raw = readRowCell(row, lookup, colRef);
      const trimmedRef = colRef.trim();
      if (carrySet.has(trimmedRef)) {
        if (raw.length > 0) {
          carryCache.set(trimmedRef, raw);
          return raw;
        }
        return carryCache.get(trimmedRef) ?? "";
      }
      return raw;
    };

    if (matchesSkipRules(spec.skipRowRules, readCol)) {
      diagnostics.droppedCounts.skippedByRule += 1;
      continue;
    }

    if (spec.columns.setType && isWarmupOrSkippedSetType(readCol(spec.columns.setType))) {
      diagnostics.droppedCounts.warmup += 1;
      continue;
    }

    const exerciseRaw = stripSupersetSuffix(readCol(spec.columns.exercise));
    if (!exerciseRaw) {
      diagnostics.droppedCounts.missingExercise += 1;
      continue;
    }

    const repsRaw = readCol(spec.columns.reps);
    const reps = parsePositiveReps(repsRaw);
    if (reps === null) {
      diagnostics.droppedCounts.invalidReps += 1;
      addSample(diagnostics.samples.invalidReps, repsRaw);
      continue;
    }

    const dateRaw = readCol(spec.columns.date);
    const timeRaw = spec.columns.time ? readCol(spec.columns.time) : undefined;
    const completedAt = parseFlexibleDate(dateRaw, dateMode, timeRaw);
    if (!completedAt) {
      diagnostics.droppedCounts.invalidDate += 1;
      addSample(diagnostics.samples.invalidDate, dateRaw);
      continue;
    }

    const weightRaw = spec.columns.weight ? readCol(spec.columns.weight) : "";
    const weightParsed = parseWeightAndUnit(
      weightRaw,
      spec.columns.weightUnit ? readCol(spec.columns.weightUnit) : "",
      spec.weightUnit,
      fallbackUnit,
      multiplier,
    );
    if (!weightParsed) {
      diagnostics.droppedCounts.invalidWeight += 1;
      addSample(diagnostics.samples.invalidWeight, weightRaw);
      continue;
    }

    if (sets.length >= MAX_OUTPUT_SETS) {
      throw new Error(`Import exceeds maximum limit of ${MAX_OUTPUT_SETS} sets.`);
    }

    const sessionKeyParts =
      spec.columns.sessionKey && spec.columns.sessionKey.length > 0
        ? spec.columns.sessionKey.map((col) => readCol(col))
        : [completedAt.slice(0, 10)];
    const sessionKey = sessionKeyParts.join("|");

    let sIdx = sessionIndexByKey.get(sessionKey);
    if (sIdx === undefined) {
      sIdx = sessions.length;
      sessionIndexByKey.set(sessionKey, sIdx);
      const endedAtRaw = spec.columns.endedAt ? readCol(spec.columns.endedAt) : "";
      const endedAt = endedAtRaw ? parseFlexibleDate(endedAtRaw, dateMode) ?? undefined : undefined;
      sessions.push({
        id: `import-session-${sIdx + 1}`,
        startedAt: completedAt,
        ...(endedAt ? { endedAt } : {}),
        ...(spec.sourceApp ? { sourceApp: spec.sourceApp } : {}),
      });
    }

    const sessionId = sessions[sIdx].id;
    const exKey = `${sessionId}|${exerciseRaw}`;
    const setIndex = perExerciseIndex.get(exKey) ?? 0;
    perExerciseIndex.set(exKey, setIndex + 1);

    const rir = resolveRir(
      spec.columns.rir ? readCol(spec.columns.rir) : "",
      spec.columns.rpe ? readCol(spec.columns.rpe) : "",
    );

    sets.push({
      id: `import-set-${sets.length + 1}`,
      sessionId,
      exerciseNameRaw: exerciseRaw,
      setIndex,
      weightAmount: weightParsed.weightAmount,
      weightUnit: weightParsed.weightUnit,
      reps,
      ...(rir !== undefined ? { rir } : {}),
      completedAt,
    });
  }

  return buildResult(sessions, sets, diagnostics);
}

function topLevelKeysHint(root: unknown): string {
  if (isPlainRecord(root)) {
    const keys = Object.keys(root).slice(0, 25);
    return ` Available top-level keys: [${keys.map((k) => JSON.stringify(k)).join(", ")}].`;
  }
  return "";
}

function convertJson(
  spec: JsonMappingSpec,
  rawBytes: Buffer,
  fallbackUnit: "Lb" | "Kg",
): ConversionResult {
  const text = stripUtf8Bom(rawBytes.toString("utf8"));
  const root: unknown = JSON.parse(text);
  const multiplier = spec.weightMultiplier ?? 1;
  const dateMode = spec.dateFormat ?? "auto";
  const diagnostics = createDiagnostics();
  let capturedSetKeys: string[] | undefined;
  let capturedSessionKeys: string[] | undefined;

  const sessions: NormalizedSession[] = [];
  const sets: NormalizedSet[] = [];
  const perExerciseIndex = new Map<string, number>();
  const usedSessionIds = new Set<string>();
  const usedSetIds = new Set<string>();

  const makeUniqueSetId = (candidate: string | undefined): string => {
    if (candidate && !usedSetIds.has(candidate)) {
      usedSetIds.add(candidate);
      return candidate;
    }
    const generated = `import-set-${sets.length + 1}`;
    usedSetIds.add(generated);
    return generated;
  };

  if (spec.sessionsPath !== undefined) {
    const rawSessions = getOwnDotPath(root, spec.sessionsPath);
    if (!Array.isArray(rawSessions)) {
      throw new Error(
        `sessionsPath "${spec.sessionsPath}" did not resolve to an array.${topLevelKeysHint(root)}`,
      );
    }

    rawSessions.forEach((rawSession, sIdx) => {
      if (!isPlainRecord(rawSession)) {
        return;
      }
      if (!capturedSessionKeys) {
        capturedSessionKeys = Object.keys(rawSession).slice(0, 25);
      }
      const startedRaw = stringifyScalar(
        getOwnDotPath(rawSession, spec.sessionFields?.startedAt ?? "startedAt"),
      );
      const startedAt = parseFlexibleDate(startedRaw, dateMode);
      const endedRaw = spec.sessionFields?.endedAt
        ? stringifyScalar(getOwnDotPath(rawSession, spec.sessionFields.endedAt))
        : "";
      const endedAt = endedRaw ? parseFlexibleDate(endedRaw, dateMode) ?? undefined : undefined;
      const rawSessionId = spec.sessionFields?.id
        ? stringifyScalar(getOwnDotPath(rawSession, spec.sessionFields.id))
        : "";
      const sessionId =
        rawSessionId && !usedSessionIds.has(rawSessionId)
          ? rawSessionId
          : `import-session-${sessions.length + 1}`;

      const appendSetRecord = (
        rawSet: unknown,
        inheritedExerciseName: string | undefined,
        sessionStartedAt: string | null,
      ): string | null => {
        if (!isPlainRecord(rawSet)) {
          return sessionStartedAt;
        }
        diagnostics.totalRowsScanned += 1;
        if (!capturedSetKeys) {
          capturedSetKeys = Object.keys(rawSet).slice(0, 25);
        }
        const readSetField = (path: string | undefined): string =>
          path ? stringifyScalar(getOwnDotPath(rawSet, path)) : "";

        if (matchesSkipRules(spec.skipRowRules, readSetField)) {
          diagnostics.droppedCounts.skippedByRule += 1;
          return sessionStartedAt;
        }
        if (spec.setFields.setType && isWarmupOrSkippedSetType(readSetField(spec.setFields.setType))) {
          diagnostics.droppedCounts.warmup += 1;
          return sessionStartedAt;
        }
        const exerciseNameRaw = stripSupersetSuffix(
          (spec.setFields.exercise ? readSetField(spec.setFields.exercise) : "") ||
            inheritedExerciseName ||
            "",
        );
        if (!exerciseNameRaw) {
          diagnostics.droppedCounts.missingExercise += 1;
          return sessionStartedAt;
        }
        const repsRaw = readSetField(spec.setFields.reps);
        const reps = parsePositiveReps(repsRaw);
        if (reps === null) {
          diagnostics.droppedCounts.invalidReps += 1;
          addSample(diagnostics.samples.invalidReps, repsRaw);
          return sessionStartedAt;
        }
        const setDateRaw = spec.setFields.date ? readSetField(spec.setFields.date) : "";
        const setTimeRaw = spec.setFields.time ? readSetField(spec.setFields.time) : undefined;
        const completedAt =
          (setDateRaw ? parseFlexibleDate(setDateRaw, dateMode, setTimeRaw) : null) ??
          sessionStartedAt;
        if (!completedAt) {
          diagnostics.droppedCounts.invalidDate += 1;
          addSample(diagnostics.samples.invalidDate, setDateRaw || startedRaw);
          return sessionStartedAt;
        }
        const resolvedSessionStart = sessionStartedAt ?? completedAt;
        const weightRaw = spec.setFields.weight ? readSetField(spec.setFields.weight) : "";
        const weightParsed = parseWeightAndUnit(
          weightRaw,
          spec.setFields.weightUnit ? readSetField(spec.setFields.weightUnit) : "",
          spec.weightUnit,
          fallbackUnit,
          multiplier,
        );
        if (!weightParsed) {
          diagnostics.droppedCounts.invalidWeight += 1;
          addSample(diagnostics.samples.invalidWeight, weightRaw);
          return resolvedSessionStart;
        }
        if (sets.length >= MAX_OUTPUT_SETS) {
          throw new Error(`Import exceeds maximum limit of ${MAX_OUTPUT_SETS} sets.`);
        }
        const exKey = `${sessionId}|${exerciseNameRaw}`;
        const setIndex = perExerciseIndex.get(exKey) ?? 0;
        perExerciseIndex.set(exKey, setIndex + 1);
        const rir = resolveRir(
          spec.setFields.rir ? readSetField(spec.setFields.rir) : "",
          spec.setFields.rpe ? readSetField(spec.setFields.rpe) : "",
        );
        const rawSetId = spec.setFields.id ? readSetField(spec.setFields.id) : undefined;
        sets.push({
          id: makeUniqueSetId(rawSetId),
          sessionId,
          exerciseNameRaw,
          setIndex,
          weightAmount: weightParsed.weightAmount,
          weightUnit: weightParsed.weightUnit,
          reps,
          ...(rir !== undefined ? { rir } : {}),
          completedAt,
        });
        return resolvedSessionStart;
      };

      const startCount = sets.length;
      let resolvedStart = startedAt;
      if (spec.exercisesPath) {
        const rawExercises = getOwnDotPath(rawSession, spec.exercisesPath);
        if (Array.isArray(rawExercises)) {
          for (const rawEx of rawExercises) {
            if (!isPlainRecord(rawEx)) continue;
            const exName = spec.exerciseFields?.name
              ? stringifyScalar(getOwnDotPath(rawEx, spec.exerciseFields.name))
              : undefined;
            const nestedSets = getOwnDotPath(rawEx, spec.setsPath ?? "sets");
            if (Array.isArray(nestedSets)) {
              for (const rawSet of nestedSets) {
                resolvedStart = appendSetRecord(rawSet, exName, resolvedStart);
              }
            }
          }
        }
      } else if (spec.setsPath) {
        const rawSets = getOwnDotPath(rawSession, spec.setsPath);
        if (Array.isArray(rawSets)) {
          for (const rawSet of rawSets) {
            resolvedStart = appendSetRecord(rawSet, undefined, resolvedStart);
          }
        }
      }

      if (sets.length > startCount && resolvedStart) {
        usedSessionIds.add(sessionId);
        sessions.push({
          id: sessionId,
          startedAt: resolvedStart,
          ...(endedAt ? { endedAt } : {}),
          ...(spec.sourceApp ? { sourceApp: spec.sourceApp } : {}),
        });
      } else if (sets.length > startCount && !resolvedStart) {
        diagnostics.droppedCounts.missingSessionDate += sets.length - startCount;
        sets.length = startCount;
      }
      void sIdx;
    });

    const availableKeys = capturedSetKeys ?? capturedSessionKeys;
    if (availableKeys) {
      diagnostics.availableKeys = availableKeys;
    }
    return buildResult(sessions, sets, diagnostics);
  }

  // Flat rowsPath mode
  const rawRows = getOwnDotPath(root, spec.rowsPath);
  if (!Array.isArray(rawRows)) {
    throw new Error(
      `rowsPath "${spec.rowsPath}" did not resolve to an array.${topLevelKeysHint(root)}`,
    );
  }
  const sessionIndexByKey = new Map<string, number>();
  for (const rawRow of rawRows) {
    if (!isPlainRecord(rawRow)) {
      continue;
    }
    diagnostics.totalRowsScanned += 1;
    if (!capturedSetKeys) {
      capturedSetKeys = Object.keys(rawRow).slice(0, 25);
    }
    const readRow = (path: string | undefined): string =>
      path ? stringifyScalar(getOwnDotPath(rawRow, path)) : "";

    if (matchesSkipRules(spec.skipRowRules, readRow)) {
      diagnostics.droppedCounts.skippedByRule += 1;
      continue;
    }
    if (spec.setFields.setType && isWarmupOrSkippedSetType(readRow(spec.setFields.setType))) {
      diagnostics.droppedCounts.warmup += 1;
      continue;
    }
    const exerciseNameRaw = stripSupersetSuffix(
      spec.setFields.exercise ? readRow(spec.setFields.exercise) : "",
    );
    if (!exerciseNameRaw) {
      diagnostics.droppedCounts.missingExercise += 1;
      continue;
    }
    const repsRaw = readRow(spec.setFields.reps);
    const reps = parsePositiveReps(repsRaw);
    if (reps === null) {
      diagnostics.droppedCounts.invalidReps += 1;
      addSample(diagnostics.samples.invalidReps, repsRaw);
      continue;
    }
    const dateRaw = spec.setFields.date ? readRow(spec.setFields.date) : "";
    const timeRaw = spec.setFields.time ? readRow(spec.setFields.time) : undefined;
    const completedAt = parseFlexibleDate(dateRaw, dateMode, timeRaw);
    if (!completedAt) {
      diagnostics.droppedCounts.invalidDate += 1;
      addSample(diagnostics.samples.invalidDate, dateRaw);
      continue;
    }
    const weightRaw = spec.setFields.weight ? readRow(spec.setFields.weight) : "";
    const weightParsed = parseWeightAndUnit(
      weightRaw,
      spec.setFields.weightUnit ? readRow(spec.setFields.weightUnit) : "",
      spec.weightUnit,
      fallbackUnit,
      multiplier,
    );
    if (!weightParsed) {
      diagnostics.droppedCounts.invalidWeight += 1;
      addSample(diagnostics.samples.invalidWeight, weightRaw);
      continue;
    }
    if (sets.length >= MAX_OUTPUT_SETS) {
      throw new Error(`Import exceeds maximum limit of ${MAX_OUTPUT_SETS} sets.`);
    }
    const sessionKeyParts =
      spec.setFields.sessionKey && spec.setFields.sessionKey.length > 0
        ? spec.setFields.sessionKey.map((path) => readRow(path))
        : [completedAt.slice(0, 10)];
    const sessionKey = sessionKeyParts.join("|");
    let sIdx = sessionIndexByKey.get(sessionKey);
    if (sIdx === undefined) {
      sIdx = sessions.length;
      sessionIndexByKey.set(sessionKey, sIdx);
      sessions.push({
        id: `import-session-${sIdx + 1}`,
        startedAt: completedAt,
        ...(spec.sourceApp ? { sourceApp: spec.sourceApp } : {}),
      });
    }
    const sessionId = sessions[sIdx].id;
    const exKey = `${sessionId}|${exerciseNameRaw}`;
    const setIndex = perExerciseIndex.get(exKey) ?? 0;
    perExerciseIndex.set(exKey, setIndex + 1);
    const rir = resolveRir(
      spec.setFields.rir ? readRow(spec.setFields.rir) : "",
      spec.setFields.rpe ? readRow(spec.setFields.rpe) : "",
    );
    const rawSetId = spec.setFields.id ? readRow(spec.setFields.id) : undefined;
    sets.push({
      id: makeUniqueSetId(rawSetId),
      sessionId,
      exerciseNameRaw,
      setIndex,
      weightAmount: weightParsed.weightAmount,
      weightUnit: weightParsed.weightUnit,
      reps,
      ...(rir !== undefined ? { rir } : {}),
      completedAt,
    });
  }

  if (capturedSetKeys) {
    diagnostics.availableKeys = capturedSetKeys;
  }
  return buildResult(sessions, sets, diagnostics);
}

export async function executeMappingSpec(
  spec: HistoryMappingSpec,
  rawBytes: Buffer,
  fallbackWeightUnit: "Lb" | "Kg" = "Lb",
): Promise<ConversionResult> {
  const validated = validateMappingSpec(spec);
  if (validated.kind === "tabular") {
    return convertTabular(validated, rawBytes, fallbackWeightUnit);
  }
  return convertJson(validated, rawBytes, fallbackWeightUnit);
}

export async function renderSampleForAgent(
  sampleBytes: Buffer,
  maxChars = 50_000,
): Promise<string> {
  if (isXlsxBytes(sampleBytes)) {
    const workbook = await loadWorkbook(sampleBytes);
    const parts: string[] = [];
    for (const sheet of workbook.worksheets.slice(0, MAX_SAMPLE_PREVIEW_SHEETS)) {
      const bounds = usedRangeBounds(sheet);
      if (!bounds) {
        continue;
      }
      parts.push(`=== Sheet: ${sheet.name} ===`);
      const maxRow = Math.min(bounds.bottom, bounds.top + MAX_SAMPLE_PREVIEW_ROWS_PER_SHEET - 1);
      for (let r = bounds.top; r <= maxRow; r += 1) {
        const row = sheet.getRow(r);
        const cells: string[] = [];
        for (let c = bounds.left; c <= bounds.right; c += 1) {
          const cell = row.getCell(c);
          if (isMergedFollower(cell)) {
            cells.push("");
            continue;
          }
          const val = rawCellValue(cell);
          if (val === null || val === undefined) {
            cells.push("");
          } else if (val instanceof Date) {
            cells.push(val.toISOString());
          } else {
            cells.push(String(val).replace(/[\t\r\n]+/g, " ").trim());
          }
        }
        parts.push(cells.join("\t"));
      }
    }
    return parts.join("\n").slice(0, maxChars);
  }
  return sampleBytes.toString("utf8").slice(0, maxChars);
}
