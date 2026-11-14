/**
 * Bulk-job WORKER entrypoint → `dist/bulk-worker.js` (emitted by `nest build`: tsc compiles every
 * file under src/, and the Dockerfile copies the whole dist/).
 *
 * Runs as the Cloud Run Job `posm-bulk-worker-<env>` (same image as the API; command
 * `node dist/bulk-worker.js`). The API starts one execution per job with the override env
 * `BULK_JOB_ID=<id>`. Boots a minimal Nest application context (no HTTP), claims the job
 * (QUEUED → RUNNING, status-guarded), runs it, records counts/report/status and exits:
 *   0 — succeeded, the FILE was rejected (job FAILED with a user message), or not claimed;
 *   1 — an infrastructure failure (job marked FAILED) or a crash (job marked FAILED best-effort).
 */
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { BulkWorkerModule } from './bulk-jobs/bulk-worker.module';
import { BulkJobRunner } from './bulk-jobs/bulk-job.runner';
import { BULK_SAVE_FAILED_MESSAGE } from './bulk-jobs/bulk-jobs.constants';
import { PrismaService } from './prisma/prisma.service';

/** Minimal DB surface the crash handler needs (injectable for tests). */
export interface CrashDb {
  bulkJob: { updateMany(args: unknown): Promise<unknown> };
  $disconnect?(): Promise<void>;
}

/**
 * The worker crashed before the runner could record an outcome (boot failure, DB connect failure, an
 * exception during claim…). Best-effort, STATUS-GUARDED: only a job still QUEUED or RUNNING becomes
 * FAILED, so a job that already reached SUCCEEDED/FAILED is never overwritten. Never throws.
 */
export async function markCrashed(db: CrashDb, jobId: string): Promise<void> {
  try {
    await db.bulkJob.updateMany({
      where: { id: jobId, status: { in: ['QUEUED', 'RUNNING'] } },
      data: { status: 'FAILED', errorMessage: BULK_SAVE_FAILED_MESSAGE, finishedAt: new Date() },
    });
  } catch {
    /* the DB itself may be what failed — the 3-min / 15-min expiry on read is the backstop */
  }
}

export async function main(): Promise<number> {
  const logger = new Logger('BulkWorker');
  const jobId = process.env.BULK_JOB_ID?.trim();
  if (!jobId) {
    logger.error('BULK_JOB_ID is not set — nothing to do');
    return 1;
  }
  try {
    const app = await NestFactory.createApplicationContext(BulkWorkerModule, {
      logger: ['log', 'warn', 'error'],
    });
    try {
      const outcome = await app.get(BulkJobRunner).run(jobId);
      logger.log(`bulk job ${jobId}: ${outcome}`);
      return outcome === 'infra-error' ? 1 : 0;
    } finally {
      await app.close();
    }
  } catch (e) {
    logger.error(`bulk worker crashed on job ${jobId}: ${e instanceof Error ? e.stack : String(e)}`);
    const db = new PrismaService();
    await markCrashed(db as unknown as CrashDb, jobId);
    await db.$disconnect().catch(() => undefined);
    return 1;
  }
}

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch(() => process.exit(1));
}
