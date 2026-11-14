import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { BulkJobRunner } from './bulk-job.runner';
import { BULK_TRIGGER_FAILED_MESSAGE } from './bulk-jobs.constants';

const METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const RUN_API = 'https://run.googleapis.com/v2';

/**
 * Starts the worker for a QUEUED job.
 *
 *  - `BULK_WORKER_JOB` set (staging/prod) → one Cloud Run Job execution via the Cloud Run Admin API v2
 *    `jobs.run` with a container env override `BULK_JOB_ID=<id>`, authenticated with the API service
 *    account's metadata-server access token. Global `fetch` only — NO new npm dependency. The value is
 *    either the full resource name `projects/<p>/locations/<r>/jobs/<name>` or a bare job name
 *    (then GCP_PROJECT_ID + BULK_WORKER_REGION [default asia-south1] complete it). The API SA needs
 *    `roles/run.jobsExecutorWithOverrides` on that job (docs/plans/ENVIRONMENTS.md).
 *    If the call fails, the job is marked FAILED with a clear message (it never runs).
 *  - unset (local/dev/test) → run IN-PROCESS on the next tick (setImmediate), so dev needs no Cloud.
 */
@Injectable()
export class BulkJobTrigger {
  private readonly logger = new Logger(BulkJobTrigger.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly runner: BulkJobRunner,
  ) {}

  async trigger(jobId: string): Promise<void> {
    const job = process.env.BULK_WORKER_JOB?.trim();
    if (!job) {
      setImmediate(() => {
        this.runner.run(jobId).catch((e) =>
          this.logger.error(`in-process bulk job ${jobId} crashed: ${(e as Error).message}`));
      });
      return;
    }
    try {
      await this.startExecution(this.resourceName(job), jobId);
    } catch (e) {
      this.logger.error(`bulk job ${jobId}: could not start worker execution: ${(e as Error).message}`);
      await this.prisma.bulkJob.updateMany({
        where: { id: jobId, status: 'QUEUED' },
        data: { status: 'FAILED', errorMessage: BULK_TRIGGER_FAILED_MESSAGE, finishedAt: new Date() },
      });
    }
  }

  /** `projects/<p>/locations/<r>/jobs/<name>` from the env value. */
  resourceName(job: string): string {
    if (job.startsWith('projects/')) return job;
    const project = process.env.GCP_PROJECT_ID?.trim();
    const region = process.env.BULK_WORKER_REGION?.trim() || 'asia-south1';
    if (!project) throw new Error('BULK_WORKER_JOB is a bare name but GCP_PROJECT_ID is not set');
    return `projects/${project}/locations/${region}/jobs/${job}`;
  }

  private async startExecution(name: string, jobId: string): Promise<void> {
    const tokenRes = await fetch(METADATA_TOKEN_URL, {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(5_000),
    });
    if (!tokenRes.ok) throw new Error(`metadata token HTTP ${tokenRes.status}`);
    const { access_token: token } = (await tokenRes.json()) as { access_token?: string };
    if (!token) throw new Error('metadata token response had no access_token');

    const res = await fetch(`${RUN_API}/${name}:run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        overrides: { containerOverrides: [{ env: [{ name: 'BULK_JOB_ID', value: jobId }] }] },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`jobs.run HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
  }
}
