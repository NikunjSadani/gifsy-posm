/**
 * A USER-FACING problem with the uploaded file (bad columns, too many rows, unreadable workbook).
 * The POST maps it to a 400; the worker records it as the job's FAILED message (exit 0 — nothing is
 * wrong with the infrastructure). Anything that is NOT a BulkInputError is an infrastructure error.
 */
export class BulkInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BulkInputError';
  }
}
