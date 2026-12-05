import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const read = (name) => readFileSync(join(DIR, name), "utf8");

describe("Cloud Run solver service specs", () => {
  for (const file of ["stratum-solver.service.yaml", "stratum-solver-py.service.yaml"]) {
    it(`${file} enforces OIDC env vars, IAM auth, ingress, and maxScale`, () => {
      const yaml = read(file);
      assert.match(yaml, /run\.googleapis\.com\/ingress:\s*(all|internal)/);
      assert.match(yaml, /run\.googleapis\.com\/invoker-iam-disabled:\s*"false"/);
      assert.match(yaml, /autoscaling\.knative\.dev\/maxScale:\s*"20"/);
      assert.match(yaml, /name:\s*SOLVER_AUTH_AUDIENCE/);
      assert.match(yaml, /name:\s*SOLVER_ALLOWED_CALLER_EMAILS/);
      assert.doesNotMatch(yaml, /ALLOW_UNAUTH_SOLVER_DISPATCH/);
    });
  }
});

describe("Cloud Run solver IAM policies", () => {
  for (const file of ["stratum-solver.iam.yaml", "stratum-solver-py.iam.yaml"]) {
    it(`${file} grants roles/run.invoker only to service accounts (never public)`, () => {
      const yaml = read(file);
      assert.match(yaml, /role:\s*roles\/run\.invoker/);
      assert.match(yaml, /serviceAccount:/);
      assert.doesNotMatch(yaml, /\ballUsers\b/);
      assert.doesNotMatch(yaml, /\ballAuthenticatedUsers\b/);
    });
  }
});
