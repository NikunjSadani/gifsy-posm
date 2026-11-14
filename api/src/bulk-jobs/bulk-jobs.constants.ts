/** Owner-approved limits (docs/plans/OUTLET-UPLOAD-BACKGROUND-JOB-PLAN.md). */
export const BULK_MAX_ROWS = 25_000;
export const BULK_MAX_FILE_BYTES = 8 * 1024 * 1024;
/**
 * Multer's hard ceiling. Set ABOVE the 8 MB product limit so an 8–10 MB file reaches the service and
 * gets the clear 400 (Multer itself would answer 413); the Next proxy caps bodies at 10 MB anyway.
 */
export const BULK_MULTER_LIMIT_BYTES = 10 * 1024 * 1024;

/** A RUNNING job started longer ago than this is reported (and persisted) as FAILED "timed out". */
export const BULK_STALE_MS = 15 * 60 * 1000;
export const BULK_TIMED_OUT_MESSAGE = 'The upload timed out — please retry.';
/**
 * A job still QUEUED after this was never picked up (the worker execution failed to start or died
 * before claiming) — reported (and persisted) FAILED. A healthy Cloud Run Job claims within seconds.
 */
export const BULK_QUEUED_STALE_MS = 3 * 60 * 1000;
export const BULK_NOT_STARTED_MESSAGE = 'The upload could not be started — please retry.';

/** Rows per set-based SQL statement, and the progress-update cadence. */
export const BULK_CHUNK_ROWS = 1000;
/** Interactive-transaction timeout for the one all-or-nothing save (Prisma's default is 5 s). */
export const BULK_TX_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * 409 when the tenant already has an active outlet job (ONE at a time per tenant, across BOTH kinds —
 * an upload and a deactivation must never interleave). The message names what is running.
 */
export function bulkAlreadyRunningMessage(runningKind: 'SITE_UPLOAD' | 'SITE_DEACTIVATE'): string {
  const what = runningKind === 'SITE_UPLOAD' ? 'An outlet upload' : 'An outlet bulk deactivation';
  return `${what} is already in progress. Please wait for it to finish, then try again.`;
}
export const BULK_TRIGGER_FAILED_MESSAGE =
  'Could not start the background upload. No changes were made — please retry.';
export const BULK_SAVE_FAILED_MESSAGE =
  'Something went wrong while saving. No changes were made — please retry.';
export const BULK_FILE_MISSING_MESSAGE =
  'The uploaded file could not be read. No changes were made — please upload it again.';

/** Storage retention: the bucket lifecycle rule deletes objects under bulk-jobs/ after this many days. */
export const BULK_STORAGE_RETENTION_DAYS = 30;

/** The cap on a report download (compressed 25k-row report is a few MB). */
export const BULK_REPORT_MAX_BYTES = 30 * 1024 * 1024;

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
