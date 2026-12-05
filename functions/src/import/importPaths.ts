import { HttpsError } from "firebase-functions/v2/https";

const VALID_JOB_ID_REGEX = /^[A-Za-z0-9_-]+$/;

/**
 * Validate a single Firestore/Storage path segment (no slashes, traversal, or NUL).
 */
export function isValidPathSegment(segment: unknown): segment is string {
  return (
    typeof segment === "string" &&
    segment.length > 0 &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !segment.includes("..") &&
    !segment.includes("\0")
  );
}

/**
 * Validate a client-supplied import jobId (alphanumeric, hyphen, underscore).
 */
export function isValidImportJobId(jobId: unknown): jobId is string {
  return typeof jobId === "string" && VALID_JOB_ID_REGEX.test(jobId);
}

/**
 * Canonical client layout for historical import objects:
 *   imports/{uid}/{jobId}/raw/{fileName}
 *   imports/{uid}/{jobId}/sample/{fileName}
 *
 * Rejects path traversal, wrong kind folders, mismatched job ids, and any path that
 * is not under the authenticated caller's prefix. This is stronger than a bare prefix
 * check: the Admin SDK can read any bucket object, so the path shape is the ACL.
 */
export function assertOwnedImportStoragePaths(
  uid: string,
  rawStoragePath: string,
  sampleStoragePath: string,
): void {
  const rawJobId = parseOwnedImportPath(uid, rawStoragePath, "raw");
  const sampleJobId = parseOwnedImportPath(uid, sampleStoragePath, "sample");
  if (rawJobId !== sampleJobId) {
    throw new HttpsError(
      "invalid-argument",
      "rawStoragePath and sampleStoragePath must share the same jobId segment.",
    );
  }
}

/**
 * @returns jobId segment under imports/{uid}/
 */
export function parseOwnedImportPath(
  uid: string,
  storagePath: string,
  expectedKind: "raw" | "sample",
): string {
  if (!isValidPathSegment(uid)) {
    throw new HttpsError("invalid-argument", "Invalid user id for storage path.");
  }
  if (typeof storagePath !== "string" || storagePath.length === 0) {
    throw new HttpsError("invalid-argument", "Storage path is required.");
  }
  // Reject traversal and non-posix separators before any split.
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

  const prefix = `imports/${uid}/`;
  if (!storagePath.startsWith(prefix)) {
    throw new HttpsError(
      "invalid-argument",
      `Storage path must start with ${prefix}`,
    );
  }

  const rest = storagePath.slice(prefix.length);
  const parts = rest.split("/");
  // jobId / kind / fileName[+optional nested name segments]
  if (parts.length < 3) {
    throw new HttpsError(
      "invalid-argument",
      `Storage path must look like imports/{uid}/{jobId}/${expectedKind}/{fileName}`,
    );
  }

  const [jobId, kind, ...fileParts] = parts;
  if (!isValidImportJobId(jobId)) {
    throw new HttpsError("invalid-argument", "Storage path jobId segment is invalid.");
  }
  if (kind !== expectedKind) {
    throw new HttpsError(
      "invalid-argument",
      `Storage path must use the /${expectedKind}/ folder (found /${kind}/).`,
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

/**
 * Boolean wrapper around [parseOwnedImportPath] for processor and tool defense-in-depth checks
 * before any Admin SDK Storage read.
 */
export function isOwnedImportStoragePath(
  uid: string,
  jobId: string,
  storagePath: unknown,
  expectedKind: "raw" | "sample",
): storagePath is string {
  if (typeof storagePath !== "string" || !isValidImportJobId(jobId)) {
    return false;
  }
  try {
    return parseOwnedImportPath(uid, storagePath, expectedKind) === jobId;
  } catch {
    return false;
  }
}
