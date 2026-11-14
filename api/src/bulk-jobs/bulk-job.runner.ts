import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { isUniqueViolation, OUTLET_CODE_TAKEN_MESSAGE } from '../common/outlet-code';
import { SiteBulkEngine, PreparedBulk } from './site-bulk.engine';
import { BulkInputError } from './xlsx-stream-reader';
import {
  BULK_FILE_MISSING_MESSAGE, BULK_MULTER_LIMIT_BYTES, BULK_SAVE_FAILED_MESSAGE, XLSX_MIME,
} from './bulk-jobs.constants';

/**
 * How a run ended:
 *  - `succeeded`    — saved + report written;
 *  - `input-error`  — the FILE was the problem (bad columns, > 25k rows, duplicate Outlet ID race…):
 *                     job FAILED with a user-facing message, nothing saved; the worker exits 0;
 *  - `infra-error`  — storage/DB failure: job FAILED, nothing saved; the worker exits non-zero;
 *  - `not-claimed`  — another runner already claimed it (or it is no longer QUEUED): no-op.
 */
export type BulkRunOutcome = 'succeeded' | 'input-error' | 'infra-error' | 'not-claimed';

/** The storage key of a job's report. */
export function bulkResultKey(clientId: string, jobId: string): string {
  return `bulk-jobs/${clientId}/${jobId}-result.xlsx`;
}

/**
 * Executes ONE bulk job — the single code path for BOTH the Cloud Run Job worker
 * (`dist/bulk-worker.js`) and the in-process dev fallback.
 *
 * claim (QUEUED → RUNNING, status-guarded: of two concurrent claims exactly one wins) → read the
 * stored file → parse + validate (progress every ~1,000 rows) → save in ONE transaction, uploading
 * the compressed report of the FINAL outcome inside it → SUCCEEDED + the real counts → delete the
 * input file. A SUCCEEDED job always has its report; if the commit fails after the upload, the orphan
 * report is harmless (the job is FAILED and hasResult is false) and expires with the bucket rule.
 */
@Injectable()
export class BulkJobRunner {
  private readonly logger = new Logger(BulkJobRunner.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly engine: SiteBulkEngine,
  ) {}

  /** QUEUED → RUNNING, atomically. True only for the ONE caller that flipped it. */
  async claim(id: string): Promise<boolean> {
    const res = await this.prisma.bulkJob.updateMany({
      where: { id, status: 'QUEUED' },
      data: { status: 'RUNNING', startedAt: new Date() },
    });
    return res.count === 1;
  }

  async run(id: string): Promise<BulkRunOutcome> {
    if (!(await this.claim(id))) {
      this.logger.warn(`bulk job ${id}: not claimed (missing or no longer QUEUED) — skipping`);
      return 'not-claimed';
    }
    const job = await this.prisma.bulkJob.findUnique({ where: { id } });
    if (!job) return 'not-claimed';

    // Progress writes are serialised and awaited before the final write, so a late progress update
    // can never land after (and overwrite) the terminal counts.
    let progressChain: Promise<unknown> = Promise.resolve();
    const onProgress = (rowsRead: number) => {
      progressChain = progressChain
        .then(() => this.prisma.bulkJob.update({ where: { id }, data: { processedRows: rowsRead } }))
        .catch(() => undefined);
    };

    // One log line per phase (the engine adds its own parse/resolve/commit lines) so a slow or hung
    // job is diagnosable from Cloud Logging alone.
    const log = (what: string) => this.logger.log(`bulk job ${id} [${job.kind}]: ${what}`);
    log(`claimed (tenant ${job.clientId}, file "${job.fileName}")`);
    try {
      const file = await this.storage.downloadBytes(job.fileKey, BULK_MULTER_LIMIT_BYTES);
      if (!file) {
        await this.fail(id, BULK_FILE_MISSING_MESSAGE);
        return 'infra-error';
      }
      log(`file downloaded (${file.bytes.length} bytes)`);
      const input = {
        jobId: id, clientId: job.clientId, actorId: job.createdById, fileName: job.fileName,
        buffer: file.bytes, onProgress,
      };
      const prepared: PreparedBulk = job.kind === 'SITE_UPLOAD'
        ? await this.engine.prepareUpload(input)
        : await this.engine.prepareDeactivate(input);
      log(`prepared ${prepared.totalRows} rows (planned: ${prepared.created} create, ${prepared.updated} update/deactivate, ${prepared.skipped} skip, ${prepared.errorCount} rejected) — committing`);

      const resultKey = bulkResultKey(job.clientId, id);
      // The report is uploaded INSIDE the save transaction from the FINAL outcome (what the database
      // actually did), so a committed save always has its report and a failed upload rolls it back.
      const outcome = await prepared.commit(async (final) => {
        await this.storage.uploadFile(final.report, resultKey, XLSX_MIME);
        log(`report saved (${final.report.length} bytes → ${resultKey})`);
      });
      log(`committed (${outcome.created} created, ${outcome.updated} updated/deactivated, ${outcome.skipped} skipped, ${outcome.errorCount} rejected)`);
      await progressChain;

      // NOT status-guarded: the data is committed, so this truth must win even if a reader marked
      // the job "timed out" in the meantime.
      await this.prisma.bulkJob.update({
        where: { id },
        data: {
          status: 'SUCCEEDED',
          totalRows: prepared.totalRows,
          processedRows: prepared.totalRows,
          created: outcome.created,
          updated: outcome.updated,
          skipped: outcome.skipped,
          errorCount: outcome.errorCount,
          resultKey,
          errorMessage: null,
          finishedAt: new Date(),
        },
      });
      log('SUCCEEDED');
      return 'succeeded';
    } catch (e) {
      await progressChain;
      if (e instanceof BulkInputError) {
        await this.fail(id, e.message);
        return 'input-error';
      }
      if (isUniqueViolation(e)) {
        // A concurrent create of a case-variant Outlet ID landed between validation and the save.
        await this.fail(id, `${OUTLET_CODE_TAKEN_MESSAGE} No changes were made — please upload the file again.`);
        return 'input-error';
      }
      this.logger.error(`bulk job ${id} failed: ${e instanceof Error ? e.stack : String(e)}`);
      await this.fail(id, BULK_SAVE_FAILED_MESSAGE);
      return 'infra-error';
    } finally {
      // The uploaded INPUT file is not needed once the job has finished (either way) — delete it
      // (best-effort; a bucket lifecycle rule removes anything under bulk-jobs/ after 30 days anyway).
      await this.storage.deleteFile(job.fileKey).catch((err) =>
        this.logger.warn(`bulk job ${id}: could not delete input ${job.fileKey}: ${(err as Error).message}`));
    }
  }

  private async fail(id: string, message: string): Promise<void> {
    try {
      await this.prisma.bulkJob.update({
        where: { id },
        data: { status: 'FAILED', errorMessage: message, finishedAt: new Date() },
      });
    } catch (e) {
      this.logger.error(`bulk job ${id}: could not record FAILED: ${(e as Error).message}`);
    }
  }
}
