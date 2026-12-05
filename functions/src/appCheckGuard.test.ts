import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

function collectTsFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      files.push(full);
    }
  }
  return files;
}

function lineNumberAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (source.charCodeAt(i) === 10) {
      line += 1;
    }
  }
  return line;
}

function extractLeadingOptionsObject(source: string, openParenIdx: number): string | null {
  let i = openParenIdx + 1;
  while (i < source.length && /\s/.test(source[i])) {
    i += 1;
  }
  if (source[i] !== "{") {
    return null;
  }
  let depth = 0;
  for (let j = i; j < source.length; j += 1) {
    const ch = source[j];
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(i, j + 1);
      }
    }
  }
  return null;
}

export function findOnCallCallsWithoutAppCheck(source: string): number[] {
  const badLines: number[] = [];
  const pattern = /\bonCall\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const openParenIdx = match.index + match[0].length - 1;
    const options = extractLeadingOptionsObject(source, openParenIdx);
    if (options === null || !/\benforceAppCheck\s*:\s*true\b/.test(options)) {
      badLines.push(lineNumberAt(source, match.index));
    }
  }
  return badLines;
}

describe("App Check enforcement guard", () => {
  it("detects unprotected onCall invocations", () => {
    assert.deepEqual(findOnCallCallsWithoutAppCheck("onCall(async () => {})"), [1]);
    assert.deepEqual(findOnCallCallsWithoutAppCheck("onCall({ enforceAppCheck: false }, () => {})"), [1]);
    assert.deepEqual(findOnCallCallsWithoutAppCheck("onCall({ enforceAppCheck: true }, () => {})"), []);
  });

  it("enforces App Check on every Node v2 onCall export in functions/src", () => {
    const srcRoot = path.resolve(__dirname, "..", "src");
    const tsFiles = collectTsFiles(srcRoot);
    assert.ok(tsFiles.length > 0, "expected functions/src TypeScript files");

    let totalCalls = 0;
    const violations: string[] = [];
    for (const filePath of tsFiles) {
      const source = fs.readFileSync(filePath, "utf8");
      totalCalls += [...source.matchAll(/\bonCall\s*\(/g)].length;
      for (const line of findOnCallCallsWithoutAppCheck(source)) {
        violations.push(`${path.relative(srcRoot, filePath)}:${line}`);
      }
    }
    assert.ok(totalCalls >= 12, `expected at least 12 onCall callables, found ${totalCalls}`);
    assert.deepEqual(
      violations,
      [],
      `onCall exports missing { enforceAppCheck: true }: ${violations.join(", ")}`,
    );
  });

  it("enforces App Check on every Python on_call decorator in functions-python/main.py", () => {
    const pyMainPath = path.resolve(__dirname, "..", "..", "functions-python", "main.py");
    const source = fs.readFileSync(pyMainPath, "utf8");
    const decorators = [...source.matchAll(/@[a-zA-Z0-9_.]*on_call\(([^)]*)\)/g)];
    assert.ok(decorators.length > 0, "expected at least one Python on_call callable");
    for (const match of decorators) {
      assert.match(
        match[1],
        /\benforce_app_check\s*=\s*True\b/,
        `Python on_call decorator missing enforce_app_check=True: ${match[0]}`,
      );
    }
  });
});
