import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { appCheckedOnCall } from "../appCheckedOnCall";
import { assertUserEntitled } from "../entitlement/assertEntitled";
import {
  PROGRAM_IMPORT_QUOTA,
  admitSupersedingQuotaJob,
  type QuotaFirestore,
} from "../quota/dailyMonthlyQuota";
import { assertStorageObjectWithinLimit } from "../import/importLimits";
import { MAX_PROGRAM_TEMPLATE_FILE_BYTES } from "./programTemplateLimits";
import { assertOwnedProgramImportStoragePath } from "./programImportPath";
import { isProgramTemplateJobStale } from "./programTemplateJobGuards";

/**
 * Enqueue a program-template import job. The client uploads the raw file to Storage first (via the
 * inference adapter), then calls this with the Storage path; this writes the job doc that the
 * `processProgramTemplateJob` trigger picks up.
 *
 * Mirrors `startImport.ts`. Other pending/running jobs for this user are always superseded (failed)
 * so a cancelled, timed-out, or abandoned attempt cannot block retries with "already in progress"
 * for up to the stale-job window.
 */
export const startProgramTemplateImport = appCheckedOnCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign-in required.");
  }
  const uid = request.auth.uid;
  await assertUserEntitled(uid);
  const data = request.data as {
    jobId?: string;
    rawStoragePath?: string;
    fileName?: string;
  };
  if (!data.jobId || !data.rawStoragePath) {
    throw new HttpsError(
      "invalid-argument",
      "jobId and rawStoragePath are required.",
    );
  }
  assertOwnedProgramImportStoragePath(uid, data.jobId, data.rawStoragePath);

  await assertStorageObjectWithinLimit(
    data.rawStoragePath,
    MAX_PROGRAM_TEMPLATE_FILE_BYTES,
  );

  await admitProgramTemplateImportJob({
    uid,
    jobId: data.jobId,
    rawStoragePath: data.rawStoragePath,
    fileName: data.fileName,
  });

  return { jobId: data.jobId, status: "pending" };
});

export async function admitProgramTemplateImportJob(
  input: {
    uid: string;
    jobId: string;
    rawStoragePath: string;
    fileName?: string;
  },
  deps: { firestore?: QuotaFirestore; now?: Date } = {},
): Promise<void> {
  await admitSupersedingQuotaJob(
    {
      uid: input.uid,
      jobId: input.jobId,
      jobsCollectionPath: `users/${input.uid}/programImportJobs`,
      activeStatuses: ["pending", "running"],
      runningStatus: "running",
      alreadyRunningMessage: "Program import job is already running.",
      quotaConfig: PROGRAM_IMPORT_QUOTA,
      isStale: isProgramTemplateJobStale,
      supersededPatch: (stale) => ({
        status: "failed",
        progressPhase: "failed",
        progressMessage: stale ? "Import timed out" : "Import replaced",
        errorMessage: stale
          ? "Previous program import timed out. Please try again."
          : "Previous program import was replaced by a new import.",
        updatedAt: FieldValue.serverTimestamp(),
      }),
      buildJobData: (existingData) => ({
        status: "pending",
        rawStoragePath: input.rawStoragePath,
        fileName: input.fileName ?? null,
        agentTurnCount: 0,
        progressPhase: "sniffing",
        progressMessage: "Preparing import…",
        progressUpdatedAt: FieldValue.serverTimestamp(),
        createdAt: existingData?.createdAt ?? FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        errorMessage: FieldValue.delete(),
      }),
    },
    deps,
  );
}
