import { Prisma } from '@prisma/client';
import { BulkJobRunner, bulkResultKey } from './bulk-job.runner';
import { BulkInputError } from './xlsx-stream-reader';
import { BULK_FILE_MISSING_MESSAGE, BULK_SAVE_FAILED_MESSAGE } from './bulk-jobs.constants';
import type { PrismaService } from '../prisma/prisma.service';
import type { StorageService } from '../storage/storage.service';
import type { SiteBulkEngine, PreparedBulk } from './site-bulk.engine';

/** An in-memory bulk_jobs table whose updateMany honours the status guard (like Postgres would). */
function setup(initialStatus = 'QUEUED') {
  const row: Record<string, unknown> = {
    id: 'j1', clientId: 'c1', kind: 'SITE_UPLOAD', status: initialStatus, fileKey: 'bulk-jobs/c1/j1.xlsx',
    fileName: 'f.xlsx', createdById: 'admin1',
  };
  const order: string[] = [];
  const prisma = {
    bulkJob: {
      updateMany: jest.fn().mockImplementation(async ({ where, data }) => {
        await new Promise((r) => setImmediate(r)); // let concurrent callers interleave
        if (where.id !== row.id || where.status !== row.status) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
      findUnique: jest.fn().mockImplementation(async () => ({ ...row })),
      update: jest.fn().mockImplementation(async ({ data }) => {
        if (data.status) order.push(`status:${data.status}`);
        Object.assign(row, data);
        return row;
      }),
    },
  };
  const storage = {
    downloadBytes: jest.fn().mockResolvedValue({ bytes: Buffer.from('xlsx'), contentType: 'x' }),
    uploadFile: jest.fn().mockImplementation(async () => { order.push('upload-report'); return 'url'; }),
    deleteFile: jest.fn().mockImplementation(async () => { order.push('delete-input'); }),
  };
  // PLAN: 1 created + 1 updated; the FINAL outcome (what the DB did) differs → the runner must write it.
  const final = {
    created: 1, updated: 0, skipped: 1, errorCount: 1, report: Buffer.from('final-report'),
  };
  const prepared: PreparedBulk = {
    totalRows: 3, created: 1, updated: 1, skipped: 0, errorCount: 1, report: Buffer.from('plan-report'),
    commit: jest.fn().mockImplementation(async (persist?: (o: typeof final) => Promise<void>) => {
      order.push('tx-begin');
      if (persist) await persist(final);
      order.push('tx-commit');
      return final;
    }),
  };
  const engine = {
    prepareUpload: jest.fn().mockResolvedValue(prepared),
    prepareDeactivate: jest.fn().mockResolvedValue(prepared),
  };
  const runner = new BulkJobRunner(
    prisma as unknown as PrismaService, storage as unknown as StorageService, engine as unknown as SiteBulkEngine,
  );
  return { runner, row, prisma, storage, engine, prepared, order };
}

describe('BulkJobRunner', () => {
  it('claim race: two concurrent claims of the same QUEUED job → exactly ONE wins', async () => {
    const { runner, row } = setup();
    const [a, b] = await Promise.all([runner.claim('j1'), runner.claim('j1')]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(row.status).toBe('RUNNING');
    expect(row.startedAt).toBeInstanceOf(Date);
  });

  it('a job that is not QUEUED is not claimed and never runs', async () => {
    const { runner, engine } = setup('RUNNING');
    await expect(runner.run('j1')).resolves.toBe('not-claimed');
    expect(engine.prepareUpload).not.toHaveBeenCalled();
  });

  it('success: the FINAL report is uploaded inside the tx, SUCCEEDED carries the REAL counts, input deleted', async () => {
    const { runner, row, storage, order, engine } = setup();
    await expect(runner.run('j1')).resolves.toBe('succeeded');
    expect(engine.prepareUpload.mock.calls[0][0]).toMatchObject({
      jobId: 'j1', clientId: 'c1', actorId: 'admin1', fileName: 'f.xlsx',
    });
    expect(storage.uploadFile).toHaveBeenCalledWith(Buffer.from('final-report'), bulkResultKey('c1', 'j1'), expect.any(String));
    expect(order).toEqual(['tx-begin', 'upload-report', 'tx-commit', 'status:SUCCEEDED', 'delete-input']);
    expect(row).toMatchObject({
      status: 'SUCCEEDED', totalRows: 3, processedRows: 3, created: 1, updated: 0, skipped: 1,
      errorCount: 1, resultKey: 'bulk-jobs/c1/j1-result.xlsx', errorMessage: null,
    });
    expect(storage.deleteFile).toHaveBeenCalledWith('bulk-jobs/c1/j1.xlsx');
  });

  it('the input file is deleted after a FAILED run too (and a delete error never fails the job)', async () => {
    const { runner, row, engine, storage } = setup();
    engine.prepareUpload.mockRejectedValueOnce(new BulkInputError('bad'));
    storage.deleteFile.mockRejectedValueOnce(new Error('gcs 503'));
    await expect(runner.run('j1')).resolves.toBe('input-error');
    expect(storage.deleteFile).toHaveBeenCalledWith('bulk-jobs/c1/j1.xlsx');
    expect(row.status).toBe('FAILED');
  });

  it('a job that was not claimed keeps its file (another runner owns it)', async () => {
    const { runner, storage } = setup('RUNNING');
    await runner.run('j1');
    expect(storage.deleteFile).not.toHaveBeenCalled();
  });

  it('a deactivate job runs the deactivate engine', async () => {
    const { runner, row, engine } = setup();
    row.kind = 'SITE_DEACTIVATE';
    await runner.run('j1');
    expect(engine.prepareDeactivate).toHaveBeenCalled();
    expect(engine.prepareUpload).not.toHaveBeenCalled();
  });

  it('a file problem (BulkInputError) → FAILED with that message; outcome input-error (worker exit 0)', async () => {
    const { runner, row, engine } = setup();
    engine.prepareUpload.mockRejectedValueOnce(new BulkInputError('Too many rows (more than 25,000).'));
    await expect(runner.run('j1')).resolves.toBe('input-error');
    expect(row).toMatchObject({ status: 'FAILED', errorMessage: 'Too many rows (more than 25,000).' });
  });

  it('a DB failure in the commit → FAILED "no changes were made"; outcome infra-error (worker exit 1)', async () => {
    const { runner, row, prepared } = setup();
    (prepared.commit as jest.Mock).mockRejectedValueOnce(new Error('deadlock'));
    await expect(runner.run('j1')).resolves.toBe('infra-error');
    expect(row).toMatchObject({ status: 'FAILED', errorMessage: BULK_SAVE_FAILED_MESSAGE });
    expect(row.resultKey).toBeUndefined(); // no report is stored for an infra failure
  });

  it('a unique violation (concurrent create of the same Outlet ID) → FAILED with the Outlet-ID message', async () => {
    const { runner, row, prepared } = setup();
    (prepared.commit as jest.Mock).mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Raw query failed. Code: `23505`. Message: duplicate key', { code: 'P2010', clientVersion: 'x' }));
    await expect(runner.run('j1')).resolves.toBe('input-error');
    expect(row.errorMessage).toMatch(/An outlet with this Outlet ID already exists/);
  });

  it('the stored file is gone → FAILED with a clear message', async () => {
    const { runner, row, storage } = setup();
    storage.downloadBytes.mockResolvedValueOnce(null);
    await expect(runner.run('j1')).resolves.toBe('infra-error');
    expect(row).toMatchObject({ status: 'FAILED', errorMessage: BULK_FILE_MISSING_MESSAGE });
  });

  it('progress updates are written (processedRows) and settle before the terminal write', async () => {
    const { runner, prisma, engine, prepared } = setup();
    engine.prepareUpload.mockImplementationOnce(async (input) => {
      input.onProgress(1000);
      input.onProgress(2000);
      return prepared;
    });
    await runner.run('j1');
    const writes = prisma.bulkJob.update.mock.calls.map((c) => c[0].data);
    expect(writes.slice(0, 2)).toEqual([{ processedRows: 1000 }, { processedRows: 2000 }]);
    expect(writes.at(-1).status).toBe('SUCCEEDED');
  });
});
