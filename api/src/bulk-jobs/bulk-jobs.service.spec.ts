import * as XLSX from 'xlsx';
import { BadRequestException, ConflictException, NotFoundException, HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { BulkJobsService, ENCRYPTED_WORKBOOK_MESSAGE, XLS_NOT_SUPPORTED_MESSAGE } from './bulk-jobs.service';
import {
  bulkAlreadyRunningMessage, BULK_NOT_STARTED_MESSAGE, BULK_TIMED_OUT_MESSAGE,
} from './bulk-jobs.constants';
import { SitesController } from '../sites/sites.controller';
import { isCuid } from '../common/cuid';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import type { PrismaService } from '../prisma/prisma.service';
import type { StorageService } from '../storage/storage.service';
import type { BulkJobTrigger } from './bulk-job.trigger';

const admin: JwtPayload = { sub: 'admin1', role: 'CLIENT_ADMIN', clientId: 'c1', name: 'Admin' };

function xlsx(rows: unknown[][]): Buffer {
  const ws = XLSX.utils.aoa_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'S');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}
const file = (buffer: Buffer, originalname = 'outlets.xlsx') => ({ originalname, buffer } as Express.Multer.File);
const goodUpload = () => file(xlsx([['code', 'name'], ['A1', 'Alpha'], ['A2', 'Beta']]));

const job = (over: Record<string, unknown> = {}) => ({
  id: 'j1', clientId: 'c1', kind: 'SITE_UPLOAD', status: 'SUCCEEDED', fileKey: 'bulk-jobs/c1/j1.xlsx',
  fileName: 'outlets.xlsx', totalRows: 10, processedRows: 10, created: 4, updated: 5, skipped: 0,
  errorCount: 1, resultKey: 'bulk-jobs/c1/j1-result.xlsx', errorMessage: null, createdById: 'admin1',
  createdAt: new Date('2026-11-14T10:00:00Z'), startedAt: new Date('2026-11-14T10:00:01Z'),
  finishedAt: new Date('2026-11-14T10:00:09Z'), ...over,
});

function setup() {
  const prisma = {
    bulkJob: {
      create: jest.fn().mockResolvedValue({}),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    user: { findMany: jest.fn().mockResolvedValue([{ id: 'admin1', name: 'Asha Admin' }]) },
  };
  const storage = {
    uploadFile: jest.fn().mockResolvedValue('url'),
    deleteFile: jest.fn().mockResolvedValue(undefined),
    downloadBytes: jest.fn().mockResolvedValue({ bytes: Buffer.from('PKreport'), contentType: 'x' }),
  };
  const trigger = { trigger: jest.fn().mockResolvedValue(undefined) };
  const svc = new BulkJobsService(
    prisma as unknown as PrismaService, storage as unknown as StorageService, trigger as unknown as BulkJobTrigger,
  );
  return { svc, prisma, storage, trigger };
}

describe('BulkJobsService.start (POST /sites/bulk-upload | bulk-deactivate)', () => {
  it('stores the file under bulk-jobs/<clientId>/<jobId>.xlsx, creates a QUEUED job, triggers it, returns { jobId }', async () => {
    const { svc, prisma, storage, trigger } = setup();
    const res = await svc.start(admin, 'SITE_UPLOAD', goodUpload());
    expect(isCuid(res.jobId)).toBe(true);
    expect(storage.uploadFile).toHaveBeenCalledWith(expect.any(Buffer), `bulk-jobs/c1/${res.jobId}.xlsx`,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(prisma.bulkJob.create.mock.calls[0][0].data).toMatchObject({
      id: res.jobId, clientId: 'c1', kind: 'SITE_UPLOAD', status: 'QUEUED', fileName: 'outlets.xlsx',
      totalRows: 2, createdById: 'admin1', fileKey: `bulk-jobs/c1/${res.jobId}.xlsx`,
    });
    expect(trigger.trigger).toHaveBeenCalledWith(res.jobId);
  });

  it('the POSTs answer 202 Accepted', () => {
    const code = (fn: unknown) => Reflect.getMetadata('__httpCode__', fn as object);
    expect(code(SitesController.prototype.bulkUpload)).toBe(HttpStatus.ACCEPTED);
    expect(code(SitesController.prototype.bulkDeactivate)).toBe(HttpStatus.ACCEPTED);
  });

  it('.xls → a clear 400 "save as .xlsx", never a parser crash', async () => {
    const { svc, storage } = setup();
    await expect(svc.start(admin, 'SITE_UPLOAD', file(Buffer.from('anything'), 'old.xls')))
      .rejects.toThrow(new BadRequestException(XLS_NOT_SUPPORTED_MESSAGE));
    expect(storage.uploadFile).not.toHaveBeenCalled();
  });

  it('an .xlsx NAME with OLE2 bytes (password-protected / encrypted workbook) → 400 "remove the password"', async () => {
    const { svc, storage } = setup();
    const ole2 = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);
    await expect(svc.start(admin, 'SITE_DEACTIVATE', file(ole2, 'locked.xlsx')))
      .rejects.toThrow(new BadRequestException(ENCRYPTED_WORKBOOK_MESSAGE));
    expect(storage.uploadFile).not.toHaveBeenCalled();
  });

  it('other types / non-zip bytes / > 8 MB / no file → 400', async () => {
    const { svc } = setup();
    await expect(svc.start(admin, 'SITE_UPLOAD', file(Buffer.from('a,b'), 'x.csv'))).rejects.toThrow(/Invalid file type/);
    await expect(svc.start(admin, 'SITE_UPLOAD', file(Buffer.from('not a zip'), 'x.xlsx'))).rejects.toThrow(/Could not parse/);
    const big = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(8 * 1024 * 1024)]);
    await expect(svc.start(admin, 'SITE_UPLOAD', file(big))).rejects.toThrow(/larger than 8 MB/);
    await expect(svc.start(admin, 'SITE_UPLOAD', undefined)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('missing required column / 25,001 rows → 400 straight away (streamed pre-check), nothing stored', async () => {
    const { svc, storage, prisma } = setup();
    await expect(svc.start(admin, 'SITE_UPLOAD', file(xlsx([['code'], ['A1']]))))
      .rejects.toThrow(new BadRequestException('Missing required columns: name. Please use the downloaded template.'));
    const many = [['code'], ...Array.from({ length: 25_001 }, (_, i) => [`C${i}`])];
    await expect(svc.start(admin, 'SITE_DEACTIVATE', file(xlsx(many)))).rejects.toThrow(/Too many rows/);
    expect(storage.uploadFile).not.toHaveBeenCalled();
    expect(prisma.bulkJob.create).not.toHaveBeenCalled();
  }, 60_000);

  it('an un-assumed GIFSY_ADMIN is refused (no tenant context)', async () => {
    const { svc } = setup();
    const gifsy = { sub: 'op', role: 'GIFSY_ADMIN', clientId: 'gifsy', name: 'Op' } as JwtPayload;
    await expect(svc.start(gifsy, 'SITE_UPLOAD', goodUpload())).rejects.toThrow(/Assume a tenant/);
  });

  it('409 while the tenant has ANY active outlet job (either kind) — names the running kind + carries its id', async () => {
    const { svc, prisma, storage } = setup();
    // A deactivation is running → a new UPLOAD is refused too (they must never interleave).
    prisma.bulkJob.findFirst.mockResolvedValueOnce({ id: 'running1', kind: 'SITE_DEACTIVATE' });
    const err = await svc.start(admin, 'SITE_UPLOAD', goodUpload()).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toEqual({
      message: bulkAlreadyRunningMessage('SITE_DEACTIVATE'),
      data: { jobId: 'running1', kind: 'SITE_DEACTIVATE' },
    });
    expect(err.getResponse().message).toMatch(/outlet bulk deactivation is already in progress/);
    expect(prisma.bulkJob.findFirst.mock.calls[0][0].where).toEqual({
      clientId: 'c1', status: { in: ['QUEUED', 'RUNNING'] },
    });
    expect(storage.uploadFile).not.toHaveBeenCalled();

    prisma.bulkJob.findFirst.mockResolvedValueOnce({ id: 'running2', kind: 'SITE_UPLOAD' });
    const err2 = await svc.start(admin, 'SITE_DEACTIVATE', goodUpload()).catch((e) => e);
    expect(err2.getResponse().message).toMatch(/An outlet upload is already in progress/);
  });

  it('409 when a concurrent upload wins the per-tenant partial-unique race (P2002) — the stored file is removed', async () => {
    const { svc, prisma, storage, trigger } = setup();
    prisma.bulkJob.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'x' }));
    prisma.bulkJob.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'winner', kind: 'SITE_UPLOAD' });
    const err = await svc.start(admin, 'SITE_UPLOAD', goodUpload()).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse().data).toEqual({ jobId: 'winner', kind: 'SITE_UPLOAD' });
    expect(storage.deleteFile).toHaveBeenCalled();
    expect(trigger.trigger).not.toHaveBeenCalled();
  });

  it('expires stale jobs for the tenant first (QUEUED > 3 min "could not be started", RUNNING > 15 min "timed out")', async () => {
    const { svc, prisma } = setup();
    await svc.start(admin, 'SITE_UPLOAD', goodUpload());
    const [queued, running] = prisma.bulkJob.updateMany.mock.calls.map((c) => c[0]);
    expect(queued.where).toEqual({ clientId: 'c1', status: 'QUEUED', createdAt: { lt: expect.any(Date) } });
    expect(Date.now() - queued.where.createdAt.lt.getTime()).toBeGreaterThanOrEqual(3 * 60 * 1000 - 1000);
    expect(Date.now() - queued.where.createdAt.lt.getTime()).toBeLessThan(4 * 60 * 1000);
    expect(queued.data).toMatchObject({ status: 'FAILED', errorMessage: BULK_NOT_STARTED_MESSAGE });
    expect(running.where).toEqual({ clientId: 'c1', status: 'RUNNING', startedAt: { lt: expect.any(Date) } });
    expect(Date.now() - running.where.startedAt.lt.getTime()).toBeGreaterThanOrEqual(15 * 60 * 1000 - 1000);
    expect(running.data).toMatchObject({ status: 'FAILED', errorMessage: BULK_TIMED_OUT_MESSAGE });
    // Both run BEFORE the active-job check, so a stale job never blocks the tenant.
    expect(prisma.bulkJob.updateMany.mock.invocationCallOrder[1])
      .toBeLessThan(prisma.bulkJob.findFirst.mock.invocationCallOrder[0]);
  });
});

describe('BulkJobsService reads (GET /bulk-jobs…)', () => {
  it('GET :id → the contract payload incl. createdByName + hasResult', async () => {
    const { svc, prisma } = setup();
    prisma.bulkJob.findFirst.mockResolvedValueOnce(job());
    const v = await svc.get(admin, 'j1');
    expect(v).toEqual({
      id: 'j1', kind: 'SITE_UPLOAD', status: 'SUCCEEDED', fileName: 'outlets.xlsx', totalRows: 10,
      processedRows: 10, created: 4, updated: 5, skipped: 0, errorCount: 1, hasResult: true,
      errorMessage: null, createdAt: job().createdAt, startedAt: job().startedAt,
      finishedAt: job().finishedAt, createdByName: 'Asha Admin',
    });
    expect(prisma.bulkJob.findFirst.mock.calls[0][0].where).toEqual({ clientId: 'c1', id: 'j1' });
  });

  it('a job of ANOTHER tenant is a 404 (lookup is pinned to the caller\'s clientId)', async () => {
    const { svc, prisma } = setup();
    prisma.bulkJob.findFirst.mockResolvedValueOnce(null);
    await expect(svc.get({ ...admin, clientId: 'c2' }, 'j1')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.bulkJob.findFirst.mock.calls[0][0].where).toEqual({ clientId: 'c2', id: 'j1' });
  });

  it('a stale RUNNING job is persisted as FAILED "timed out" on read and returned FAILED', async () => {
    const { svc, prisma } = setup();
    prisma.bulkJob.findFirst.mockResolvedValueOnce(job({ status: 'FAILED', errorMessage: BULK_TIMED_OUT_MESSAGE, resultKey: null }));
    const v = await svc.get(admin, 'j1');
    expect(prisma.bulkJob.updateMany.mock.calls[0][0].where).toMatchObject({ clientId: 'c1', id: 'j1' });
    expect(prisma.bulkJob.updateMany.mock.invocationCallOrder[0])
      .toBeLessThan(prisma.bulkJob.findFirst.mock.invocationCallOrder[0]);
    expect(v).toMatchObject({ status: 'FAILED', errorMessage: BULK_TIMED_OUT_MESSAGE, hasResult: false });
  });

  it('list: kind filter, newest first, limit clamped to 1..50, bad kind → 400', async () => {
    const { svc, prisma } = setup();
    prisma.bulkJob.findMany.mockResolvedValueOnce([job(), job({ id: 'j0' })]);
    const res = await svc.list(admin, 'SITE_DEACTIVATE', '500');
    expect(res.jobs.map((j) => j.id)).toEqual(['j1', 'j0']);
    expect(prisma.bulkJob.findMany.mock.calls[0][0]).toEqual({
      where: { clientId: 'c1', kind: 'SITE_DEACTIVATE' }, orderBy: { createdAt: 'desc' }, take: 50,
    });
    await expect(svc.list(admin, 'USERS')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('result: returns the report bytes + an .xlsx file name; no report → 404', async () => {
    const { svc, prisma, storage } = setup();
    prisma.bulkJob.findFirst.mockResolvedValueOnce(job());
    const r = await svc.result(admin, 'j1');
    expect(storage.downloadBytes).toHaveBeenCalledWith('bulk-jobs/c1/j1-result.xlsx', expect.any(Number));
    expect(r.bytes.toString()).toBe('PKreport');
    expect(r.fileName).toBe('outlet-upload-report-2026-11-14-j1.xlsx');
    prisma.bulkJob.findFirst.mockResolvedValueOnce(job({ resultKey: null, status: 'FAILED' }));
    await expect(svc.result(admin, 'j1')).rejects.toBeInstanceOf(NotFoundException);
  });
});
