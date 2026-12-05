import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Workbook } from "exceljs-community";
import {
  executeMappingSpec,
  formatZeroSetsError,
  MAX_MAPPING_SPEC_BYTES,
  parseFlexibleDate,
  renderSampleForAgent,
  validateMappingSpec,
  type HistoryMappingSpec,
} from "./mappingConverter";
import { validateNormalizedHistory } from "./schemas";

describe("validateMappingSpec", () => {
  it("accepts a valid tabular spec", () => {
    const spec = validateMappingSpec({
      kind: "tabular",
      columns: { exercise: "Exercise", date: "Date", weight: "Weight", reps: "Reps" },
    });
    assert.equal(spec.kind, "tabular");
  });

  it("rejects prototype-pollution path segments", () => {
    for (const bad of ["__proto__", "a.constructor.b", "prototype.x"]) {
      assert.throws(
        () =>
          validateMappingSpec({
            kind: "json",
            rowsPath: bad,
            setFields: { exercise: "ex", date: "dt", reps: "reps" },
          }),
        /forbidden segment/i,
      );
      assert.throws(
        () =>
          validateMappingSpec({
            kind: "tabular",
            columns: { exercise: bad, date: "Date", reps: "Reps" },
          }),
        /forbidden segment/i,
      );
    }
  });

  it("rejects invalid delimiter, skipRowRules match, and dateFormat enums", () => {
    assert.throws(
      () =>
        validateMappingSpec({
          kind: "tabular",
          delimiter: "^",
          columns: { exercise: "Exercise", date: "Date", reps: "Reps" },
        }),
      /delimiter/,
    );
    assert.throws(
      () =>
        validateMappingSpec({
          kind: "tabular",
          columns: { exercise: "Exercise", date: "Date", reps: "Reps" },
          skipRowRules: [{ column: "Type", match: "regex", values: [".*"] }],
        }),
      /match/,
    );
    assert.throws(
      () =>
        validateMappingSpec({
          kind: "tabular",
          dateFormat: "custom_eval",
          columns: { exercise: "Exercise", date: "Date", reps: "Reps" },
        }),
      /dateFormat/,
    );
  });

  it("rejects oversized specs and missing required fields", () => {
    assert.throws(
      () =>
        validateMappingSpec({
          kind: "tabular",
          columns: { exercise: "Exercise", date: "Date", reps: "Reps" },
          skipRowRules: [{ column: "Note", match: "equals", values: ["x".repeat(MAX_MAPPING_SPEC_BYTES)] }],
        }),
      /exceeds maximum size/,
    );
    assert.throws(() => validateMappingSpec({ kind: "json", setFields: { reps: "reps" } }), /sessionsPath or rowsPath/);
    assert.throws(() => validateMappingSpec({ kind: "python" }), /tabular.*json/);
  });
});

describe("parseFlexibleDate", () => {
  it("parses ISO, US/EU numeric, named months, Excel serials, and Unix epochs", () => {
    assert.equal(parseFlexibleDate("2025-12-28"), "2025-12-28T00:00:00Z");
    assert.equal(parseFlexibleDate("12/28/2025", "us_mdy", "2:30 PM"), "2025-12-28T14:30:00Z");
    assert.equal(parseFlexibleDate("28/12/2025", "eu_dmy"), "2025-12-28T00:00:00Z");
    assert.equal(parseFlexibleDate("17 Dec 2025, 12:37"), "2025-12-17T12:37:00Z");
    assert.equal(parseFlexibleDate("45658", "excel_serial"), "2025-01-01T00:00:00Z");
    assert.equal(parseFlexibleDate("1735689600", "epoch_seconds"), "2025-01-01T00:00:00Z");
    assert.equal(parseFlexibleDate("1735689600000", "epoch_millis"), "2025-01-01T00:00:00Z");
  });
});

describe("executeMappingSpec — tabular CSV", () => {
  it("handles semicolon delimiter, headerRowIndex, carryForwardColumns, skipRowRules, inline units, bodyweight, and RPE", async () => {
    const csv = [
      "My Export v1",
      "Generated 2025-01-01",
      "Date;Workout;Exercise;Weight;Reps;RPE;Set Type",
      "2025-02-01;Push;Bench Press;100 kg;8;8;Working",
      ";;Bench Press;100 kg;0;7;Warmup",
      ";;Pull-Up;BW;10;9;Working",
      ";;NOTE ROW;0;5;;Note",
      ";;SKIP ME;50;5;;Working",
      ";;REST ROW;50;5;;Rest-Pause",
      ";;;;5;;",
    ].join("\n");

    const spec: HistoryMappingSpec = {
      kind: "tabular",
      delimiter: ";",
      headerRowIndex: 2,
      carryForwardColumns: ["Date", "Workout"],
      columns: {
        exercise: "Exercise",
        date: "Date",
        sessionKey: ["Date", "Workout"],
        weight: "Weight",
        reps: "Reps",
        rpe: "RPE",
        setType: "Set Type",
      },
      skipRowRules: [
        { column: "Set Type", match: "equals", values: ["Note"] },
        { column: "Exercise", match: "contains", values: ["SKIP"] },
        { column: "Set Type", match: "starts_with", values: ["rest"] },
        { column: "Exercise", match: "empty" },
      ],
      sourceApp: "CustomApp",
    };

    const res = await executeMappingSpec(spec, Buffer.from(csv, "utf8"), "Lb");
    assert.equal(res.sessionCount, 1);
    assert.equal(res.rowCount, 2);
    const history = validateNormalizedHistory(JSON.parse(res.outputJson), "Lb");
    assert.equal(history.sessions[0]?.sourceApp, "CustomApp");
    assert.equal(history.sets[0]?.weightAmount, 100);
    assert.equal(history.sets[0]?.weightUnit, "Kg");
    assert.equal(history.sets[0]?.rir, 2);
    assert.equal(history.sets[1]?.exerciseNameRaw, "Pull-Up");
    assert.equal(history.sets[1]?.weightAmount, 0);
    assert.equal(history.sets[1]?.weightUnit, "Lb");
    assert.equal(history.sets[1]?.rir, 1);
  });

  it("handles tab-delimited CSV with weightMultiplier and fallback unit", async () => {
    const tsv = "Lift\tDay\tWt\tReps\nSquat\t2025-03-10\t50\t5\n";
    const spec: HistoryMappingSpec = {
      kind: "tabular",
      delimiter: "\t",
      columns: { exercise: "Lift", date: "Day", weight: "Wt", reps: "Reps" },
      weightMultiplier: 2,
    };
    const res = await executeMappingSpec(spec, Buffer.from(tsv, "utf8"), "Kg");
    const history = validateNormalizedHistory(JSON.parse(res.outputJson), "Kg");
    assert.equal(history.sets[0]?.weightAmount, 100);
    assert.equal(history.sets[0]?.weightUnit, "Kg");
  });
});

describe("executeMappingSpec — binary XLSX", () => {
  it("converts a real XLSX workbook and renders sample preview", async () => {
    const wb = new Workbook();
    const sheet = wb.addWorksheet("Logs");
    sheet.addRow(["Date", "Exercise", "Weight", "Reps"]);
    sheet.addRow([new Date("2025-04-01T09:00:00Z"), "Deadlift ∈ SS1", 315, 5]);
    sheet.addRow([new Date("2025-04-01T09:05:00Z"), "Deadlift", 315, 0]);
    const xlsxBytes = Buffer.from(await wb.xlsx.writeBuffer());

    const preview = await renderSampleForAgent(xlsxBytes);
    assert.match(preview, /=== Sheet: Logs ===/);
    assert.match(preview, /Deadlift/);

    const spec: HistoryMappingSpec = {
      kind: "tabular",
      sheetName: "Logs",
      columns: { exercise: "Exercise", date: "Date", weight: "Weight", reps: "Reps" },
      weightUnit: "Lb",
    };
    const res = await executeMappingSpec(spec, xlsxBytes, "Lb");
    assert.equal(res.rowCount, 1);
    const history = validateNormalizedHistory(JSON.parse(res.outputJson), "Lb");
    assert.equal(history.sets[0]?.exerciseNameRaw, "Deadlift");
    assert.equal(history.sets[0]?.weightAmount, 315);
  });
});

describe("executeMappingSpec — JSON", () => {
  it("converts nested sessions -> exercises -> sets JSON", async () => {
    const json = JSON.stringify({
      workouts: [
        {
          id: "w-1",
          started_at: "2025-05-01T10:00:00Z",
          ended_at: "2025-05-01T11:00:00Z",
          exercises: [
            {
              name: "Overhead Press",
              sets: [
                { id: "s-1", weight: 135, reps: 5, rir: 2 },
                { id: "s-2", weight: 95, reps: 0, type: "warmup" },
              ],
            },
          ],
        },
      ],
    });

    const spec: HistoryMappingSpec = {
      kind: "json",
      sessionsPath: "workouts",
      exercisesPath: "exercises",
      setsPath: "sets",
      sessionFields: { id: "id", startedAt: "started_at", endedAt: "ended_at" },
      exerciseFields: { name: "name" },
      setFields: { id: "id", weight: "weight", reps: "reps", rir: "rir", setType: "type" },
      weightUnit: "Lb",
    };

    const res = await executeMappingSpec(spec, Buffer.from(json, "utf8"), "Lb");
    assert.equal(res.sessionCount, 1);
    assert.equal(res.rowCount, 1);
    const history = validateNormalizedHistory(JSON.parse(res.outputJson), "Lb");
    assert.equal(history.sessions[0]?.id, "w-1");
    assert.equal(history.sets[0]?.exerciseNameRaw, "Overhead Press");
    assert.equal(history.sets[0]?.rir, 2);
  });

  it("converts flat rowsPath JSON", async () => {
    const json = JSON.stringify({
      rows: [
        { lift: "Barbell Row", dt: "2025-06-01", wt: "80 kg", reps: 8 },
      ],
    });
    const spec: HistoryMappingSpec = {
      kind: "json",
      rowsPath: "rows",
      setFields: { exercise: "lift", date: "dt", weight: "wt", reps: "reps" },
    };
    const res = await executeMappingSpec(spec, Buffer.from(json, "utf8"), "Lb");
    const history = validateNormalizedHistory(JSON.parse(res.outputJson), "Lb");
    assert.equal(history.sets[0]?.weightAmount, 80);
    assert.equal(history.sets[0]?.weightUnit, "Kg");
  });
});

describe("executeMappingSpec — diagnostics & actionable errors", () => {
  it("throws missing column error with headerRowIndex, delimiter, and available headers", async () => {
    const csv = "Date;Exercise Name;Weight;Reps\n2025-01-01;Squat;100;5\n";
    await assert.rejects(
      () =>
        executeMappingSpec(
          {
            kind: "tabular",
            columns: { exercise: "Movement", date: "Workout Date", reps: "Reps" },
          },
          Buffer.from(csv, "utf8"),
          "Lb",
        ),
      (err: Error) => {
        assert.match(err.message, /headerRowIndex 0/);
        assert.match(err.message, /delimiter=";"/);
        assert.match(err.message, /"Movement"/);
        assert.match(err.message, /"Workout Date"/);
        assert.match(err.message, /Available headers: \["Date", "Exercise Name", "Weight", "Reps"\]/);
        return true;
      },
    );
  });

  it("throws when headerRowIndex is out of range", async () => {
    const csv = "Date,Exercise,Reps\n2025-01-01,Squat,5\n";
    await assert.rejects(
      () =>
        executeMappingSpec(
          {
            kind: "tabular",
            headerRowIndex: 5,
            columns: { exercise: "Exercise", date: "Date", reps: "Reps" },
          },
          Buffer.from(csv, "utf8"),
          "Lb",
        ),
      /headerRowIndex 5 is out of range; file has 2 non-empty row\(s\)/,
    );
  });

  it("throws when XLSX sheetName does not exist and lists available worksheets", async () => {
    const wb = new Workbook();
    const sheet = wb.addWorksheet("Training Log");
    sheet.addRow(["Date", "Exercise", "Reps"]);
    sheet.addRow(["2025-01-01", "Squat", 5]);
    const xlsxBytes = Buffer.from(await wb.xlsx.writeBuffer());

    await assert.rejects(
      () =>
        executeMappingSpec(
          {
            kind: "tabular",
            sheetName: "WrongSheet",
            columns: { exercise: "Exercise", date: "Date", reps: "Reps" },
          },
          xlsxBytes,
          "Lb",
        ),
      /Worksheet "WrongSheet" not found\. Available worksheets: \["Training Log"\]/,
    );
  });

  it("records droppedCounts, sample failing values, and availableHeaders in tabular mode", async () => {
    const csv = [
      "Date,Exercise,Weight,Reps,Type",
      "2025-01-01,Squat,225,5,Working",
      "not-a-date,Squat,225,5,Working",
      "2025-01-01,Squat,225,0,Working",
      "2025-01-01,Squat,abc,5,Working",
      "2025-01-01,Squat,135,5,Warmup",
      "2025-01-01,NOTE,135,5,Note",
      "2025-01-01,,135,5,Working",
    ].join("\n");
    const res = await executeMappingSpec(
      {
        kind: "tabular",
        columns: { exercise: "Exercise", date: "Date", weight: "Weight", reps: "Reps", setType: "Type" },
        skipRowRules: [{ column: "Type", match: "equals", values: ["Note"] }],
      },
      Buffer.from(csv, "utf8"),
      "Lb",
    );
    assert.equal(res.rowCount, 1);
    assert.equal(res.diagnostics?.totalRowsScanned, 7);
    assert.deepEqual(res.diagnostics?.droppedCounts, {
      skippedByRule: 1,
      warmup: 1,
      missingExercise: 1,
      invalidReps: 1,
      invalidDate: 1,
      invalidWeight: 1,
      missingSessionDate: 0,
    });
    assert.deepEqual(res.diagnostics?.samples.invalidDate, ["not-a-date"]);
    assert.deepEqual(res.diagnostics?.samples.invalidReps, ["0"]);
    assert.deepEqual(res.diagnostics?.samples.invalidWeight, ["abc"]);
    assert.deepEqual(res.diagnostics?.availableHeaders, ["Date", "Exercise", "Weight", "Reps", "Type"]);
  });

  it("records diagnostics and top-level keys hint in JSON mode", async () => {
    const badRootJson = JSON.stringify({ workoutEntries: [{ lift: "Squat" }] });
    await assert.rejects(
      () =>
        executeMappingSpec(
          {
            kind: "json",
            rowsPath: "rows",
            setFields: { exercise: "lift", date: "dt", reps: "reps" },
          },
          Buffer.from(badRootJson, "utf8"),
          "Lb",
        ),
      /rowsPath "rows" did not resolve to an array\. Available top-level keys: \["workoutEntries"\]/,
    );

    const droppedJson = JSON.stringify({
      rows: [
        { lift: "Bench", dt: "bad-date", wt: "bad-wt", reps: 5 },
        { lift: "Bench", dt: "2025-01-01", wt: "135", reps: "oops" },
      ],
    });
    const res = await executeMappingSpec(
      {
        kind: "json",
        rowsPath: "rows",
        setFields: { exercise: "lift", date: "dt", weight: "wt", reps: "reps" },
      },
      Buffer.from(droppedJson, "utf8"),
      "Lb",
    );
    assert.equal(res.rowCount, 0);
    assert.equal(res.diagnostics?.droppedCounts.invalidDate, 1);
    assert.equal(res.diagnostics?.droppedCounts.invalidReps, 1);
    assert.deepEqual(res.diagnostics?.samples.invalidDate, ["bad-date"]);
    assert.deepEqual(res.diagnostics?.samples.invalidReps, ["oops"]);
    assert.deepEqual(res.diagnostics?.availableKeys, ["lift", "dt", "wt", "reps"]);

    const formatted = formatZeroSetsError(res.diagnostics);
    assert.match(formatted, /0 sets across 2 scanned row\(s\)/);
    assert.match(formatted, /invalidDate=1 \(e\.g\. "bad-date"\)/);
    assert.match(formatted, /Available keys: \["lift", "dt", "wt", "reps"\]/);
  });
});
