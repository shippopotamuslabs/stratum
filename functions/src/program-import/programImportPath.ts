import { HttpsError } from "firebase-functions/v2/https";

const VALID_JOB_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Canonical client layout for program-template import uploads:
 *   programImports/{uid}/{jobId}/raw/{fileName}
 *
 * Mirrors `parseOwnedImportPath` in `import/startImport.ts`: rejects traversal,
 * wrong kind folders, mismatched job ids, and any path outside the caller's prefix.
 * Because the processor downloads via Admin SDK (bypassing Storage rules), the path
 * shape is the access boundary.
 */
export function parseOwnedProgramImportPath(uid: string, storagePath: string): string {
  if (
    typeof uid !== "string" ||
    uid.length === 0 ||
    uid.includes("/") ||
    uid.includes("\\") ||
    uid.includes("..")
  ) {
    throw new HttpsError("invalid-argument", "Invalid user id for storage path.");
  }
  if (typeof storagePath !== "string" || storagePath.length === 0) {
    throw new HttpsError("invalid-argument", "Storage path is required.");
  }
  if (
    storagePath.includes("..") ||
    storagePath.includes("\\") ||
    storagePath.includes("\0") ||
    storagePath.startsWith("/") ||
    storagePath.includes("//")
  ) {
    throw new HttpsError(
      "invalid-argument",
      "Storage path must be a relative posix path without traversal.",
    );
  }

  const prefix = `programImports/${uid}/`;
  if (!storagePath.startsWith(prefix)) {
    throw new HttpsError("invalid-argument", `Storage path must start with ${prefix}`);
  }

  const rest = storagePath.slice(prefix.length);
  const parts = rest.split("/");
  if (parts.length < 3) {
    throw new HttpsError(
      "invalid-argument",
      "Storage path must look like programImports/{uid}/{jobId}/raw/{fileName}",
    );
  }

  const [jobId, kind, ...fileParts] = parts;
  if (!jobId || !VALID_JOB_ID_REGEX.test(jobId)) {
    throw new HttpsError("invalid-argument", "Storage path jobId segment is invalid.");
  }
  if (kind !== "raw") {
    throw new HttpsError(
      "invalid-argument",
      `Storage path must use the /raw/ folder (found /${kind}/).`,
    );
  }
  if (
    fileParts.length === 0 ||
    fileParts.some((p) => !p || p === "." || p === ".." || p.includes("\\"))
  ) {
    throw new HttpsError(
      "invalid-argument",
      "Storage path file name segment is missing or invalid.",
    );
  }

  return jobId;
}

export function assertOwnedProgramImportStoragePath(
  uid: string,
  jobId: string,
  rawStoragePath: string,
): void {
  if (typeof jobId !== "string" || !VALID_JOB_ID_REGEX.test(jobId)) {
    throw new HttpsError("invalid-argument", "jobId is invalid.");
  }
  const pathJobId = parseOwnedProgramImportPath(uid, rawStoragePath);
  if (pathJobId !== jobId) {
    throw new HttpsError(
      "invalid-argument",
      "jobId must match the jobId segment in rawStoragePath.",
    );
  }
}

export function isOwnedProgramImportStoragePath(
  uid: string,
  jobId: string,
  rawStoragePath: unknown,
): rawStoragePath is string {
  if (typeof rawStoragePath !== "string") {
    return false;
  }
  try {
    assertOwnedProgramImportStoragePath(uid, jobId, rawStoragePath);
    return true;
  } catch {
    return false;
  }
}
