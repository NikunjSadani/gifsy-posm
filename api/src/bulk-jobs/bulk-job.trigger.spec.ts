import { BulkJobTrigger } from './bulk-job.trigger';
import { BULK_TRIGGER_FAILED_MESSAGE } from './bulk-jobs.constants';
import type { PrismaService } from '../prisma/prisma.service';
import type { BulkJobRunner } from './bulk-job.runner';

describe('BulkJobTrigger', () => {
  const realFetch = global.fetch;
  const envBefore = { ...process.env };
  let fetchMock: jest.Mock;

  function setup() {
    const prisma = { bulkJob: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) } };
    const runner = { run: jest.fn().mockResolvedValue('succeeded') };
    const t = new BulkJobTrigger(prisma as unknown as PrismaService, runner as unknown as BulkJobRunner);
    return { t, prisma, runner };
  }
  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => '' });

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = realFetch;
    process.env = { ...envBefore };
  });

  it('BULK_WORKER_JOB unset (local/dev) → runs the job IN-PROCESS on the next tick, no Cloud call', async () => {
    delete process.env.BULK_WORKER_JOB;
    const { t, runner } = setup();
    await t.trigger('j1');
    expect(runner.run).not.toHaveBeenCalled(); // deferred — the POST answers first
    await new Promise((r) => setImmediate(r));
    expect(runner.run).toHaveBeenCalledWith('j1');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('BULK_WORKER_JOB set → metadata token, then Cloud Run v2 jobs.run with the BULK_JOB_ID override', async () => {
    process.env.BULK_WORKER_JOB = 'projects/gifsy-posm/locations/asia-south1/jobs/posm-bulk-worker-staging';
    fetchMock
      .mockResolvedValueOnce(ok({ access_token: 'tok123' }))
      .mockResolvedValueOnce(ok({ name: 'operations/x' }));
    const { t, prisma, runner } = setup();
    await t.trigger('j1');

    const [tokUrl, tokInit] = fetchMock.mock.calls[0];
    expect(tokUrl).toBe('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token');
    expect(tokInit.headers).toEqual({ 'Metadata-Flavor': 'Google' });

    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://run.googleapis.com/v2/projects/gifsy-posm/locations/asia-south1/jobs/posm-bulk-worker-staging:run');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer tok123');
    expect(JSON.parse(init.body)).toEqual({
      overrides: { containerOverrides: [{ env: [{ name: 'BULK_JOB_ID', value: 'j1' }] }] },
    });
    expect(prisma.bulkJob.updateMany).not.toHaveBeenCalled();
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('a bare job name is completed from GCP_PROJECT_ID + BULK_WORKER_REGION (default asia-south1)', () => {
    process.env.GCP_PROJECT_ID = 'p1';
    delete process.env.BULK_WORKER_REGION;
    expect(setup().t.resourceName('posm-bulk-worker-prod'))
      .toBe('projects/p1/locations/asia-south1/jobs/posm-bulk-worker-prod');
  });

  it('jobs.run refused (e.g. 403 missing IAM) → the job is marked FAILED with a clear message', async () => {
    process.env.BULK_WORKER_JOB = 'projects/p/locations/r/jobs/j';
    fetchMock
      .mockResolvedValueOnce(ok({ access_token: 't' }))
      .mockResolvedValueOnce({ ok: false, status: 403, text: async () => 'PERMISSION_DENIED' });
    const { t, prisma } = setup();
    await t.trigger('j1');
    expect(prisma.bulkJob.updateMany).toHaveBeenCalledWith({
      where: { id: 'j1', status: 'QUEUED' },
      data: { status: 'FAILED', errorMessage: BULK_TRIGGER_FAILED_MESSAGE, finishedAt: expect.any(Date) },
    });
  });

  it('metadata server unreachable → FAILED too (never throws to the caller)', async () => {
    process.env.BULK_WORKER_JOB = 'projects/p/locations/r/jobs/j';
    fetchMock.mockRejectedValueOnce(new Error('ENOTFOUND metadata.google.internal'));
    const { t, prisma } = setup();
    await expect(t.trigger('j1')).resolves.toBeUndefined();
    expect(prisma.bulkJob.updateMany.mock.calls[0][0].data.status).toBe('FAILED');
  });
});
