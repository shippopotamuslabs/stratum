import { getStorage } from "firebase-admin/storage";
import { HttpsError } from "firebase-functions/v2/https";

export const MAX_HISTORY_RAW_BYTES = 25 * 1024 * 1024;
export const MAX_HISTORY_SAMPLE_BYTES = 1 * 1024 * 1024;

export class StorageObjectTooLargeError extends Error {
  constructor(
    readonly path: string,
    readonly sizeBytes: number,
    readonly maxBytes: number,
  ) {
    super(
      `File is too large (${sizeBytes} bytes). Maximum allowed is ${maxBytes} bytes.`,
    );
    this.name = "StorageObjectTooLargeError";
  }
}

export function assertStorageBytesWithinLimit(
  path: string,
  sizeBytes: number,
  maxBytes: number,
): void {
  if (!Number.isFinite(sizeBytes) || sizeBytes > maxBytes) {
    throw new StorageObjectTooLargeError(path, sizeBytes, maxBytes);
  }
}

/**
 * Inspect object metadata in Cloud Storage before creating a job or downloading bytes.
 * Rejects missing/empty objects and objects exceeding [maxBytes].
 */
export async function assertStorageObjectWithinLimit(
  storagePath: string,
  maxBytes: number,
  deps: {
    getMetadata?: (path: string) => Promise<{ size?: string | number }>;
  } = {},
): Promise<number> {
  const fetchMeta =
    deps.getMetadata ??
    (async (path: string) => {
      const [meta] = await getStorage().bucket().file(path).getMetadata();
      return meta;
    });

  let meta: { size?: string | number };
  try {
    meta = await fetchMeta(storagePath);
  } catch (err) {
    if (err instanceof HttpsError) {
      throw err;
    }
    console.warn(`Could not read storage metadata for ${storagePath}: ${err}`);
    throw new HttpsError(
      "failed-precondition",
      "Upload the file before starting import.",
    );
  }

  const size = Number(meta.size ?? 0);
  if (!Number.isFinite(size) || size <= 0) {
    throw new HttpsError("invalid-argument", "Uploaded file is missing or empty.");
  }
  if (size > maxBytes) {
    throw new HttpsError(
      "invalid-argument",
      `Uploaded file is too large (${size} bytes). Maximum is ${maxBytes} bytes.`,
    );
  }
  return size;
}
