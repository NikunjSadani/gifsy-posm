import {
  BadRequestException, ConflictException, Injectable, NotFoundException,
} from '@nestjs/common';
import { BulkJob, BulkJobKind, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { platformWide, tenantScope } from '../common/tenant-scope';
import { cuid } from '../common/cuid';
import { isUniqueViolation } from '../common/outlet-code';
import {
  SITE_DEACTIVATE_REQUIRED_HEADERS, SITE_UPLOAD_REQUIRED_HEADERS,
} from '../sites/sites.constants';
import { BulkInputError, readFirstSheet } from './xlsx-stream-reader';
import { BulkJobTrigger } from './bulk-job.trigger';
import {
  bulkAlreadyRunningMessage, BULK_MAX_FILE_BYTES, BULK_MAX_ROWS, BULK_NOT_STARTED_MESSAGE,
  BULK_QUEUED_STALE_MS, BULK_REPORT_MAX_BYTES, BULK_STALE_MS, BULK_TIMED_OUT_MESSAGE, XLSX_MIME,
} from './bulk-jobs.constants';

/** The job payload the frontend codes against (GET /bulk-jobs/:id and each list item). */
export interface BulkJobView {
  id: string;
  kind: BulkJobKind;
  status: BulkJob['status'];
  fileName: string;
  totalRows: number;
  processedRows: number;
  created: number;
  updated: number;
  skipped: number;
  errorCount: number;
  hasResult: boolean;
  errorMessage: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdByName: string | null;
}

export const XLS_NOT_SUPPORTED_MESSAGE =
  'Old Excel (.xls) files are not supported. Please save the file as .xlsx (File → Save As → Excel Workbook) and upload it again.';
/** An .xlsx NAME but OLE2 (compound-file) bytes = an Excel workbook saved with a password (encrypted). */
export const ENCRYPTED_WORKBOOK_MESSAGE =
  'Password-protected or encrypted workbooks are not supported. Remove the password and upload again.';
export const INVALID_TYPE_MESSAGE =
  'Invalid file type. Please upload an .xlsx file using the downloaded template.';
export const TOO_LARGE_MESSAGE =
  'That file is larger than 8 MB. Split it into smaller files (up to 25,000 rows each) and upload them one at a time.';

const KINDS: BulkJobKind[] = ['SITE_UPLOAD', 'SITE_DEACTIVATE'];

/** First bytes of a zip (.xlsx) and of an OLE2 compound file (legacy .xls). */
const isZip = (b: Buffer) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
const isOle2 = (b: Buffer) =>
  b.length >= 4 && b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0;

/**
 * Background bulk jobs (outlet bulk upload / bulk deactivate) — the API side.
 *
 * start: validate (tenant context, .xlsx only, ≤ 8 MB, required columns, ≤ 25,000 rows — a streamed
 * COUNT-only pass so the user gets a 400 straight away), refuse a 2nd active outlet job for the tenant
 * of EITHER kind (409 carrying the running job's id + kind), store the file under
 * `bulk-jobs/<clientId>/<jobId>.xlsx`, create the QUEUED row, trigger the worker, return `{ jobId }`.
 * Reads are tenant-scoped (a cross-tenant id is a 404). A job QUEUED > 3 min or RUNNING > 15 min is
 * persisted as FAILED whenever it is read.
 */
@Injectable()
export class BulkJobsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly trigger: BulkJobTrigger,
  ) {}

  async start(
    user: JwtPayload,
    kind: BulkJobKind,
    file: Express.Multer.File | undefined,
  ): Promise<{ jobId: string }> {
    // F8: an un-assumed GIFSY_ADMIN has no tenant context — refuse tenant-data writes.
    if (platformWide(user)) {
      throw new BadRequestException(
        kind === 'SITE_UPLOAD'
          ? 'Assume a tenant before creating tenant data.'
          : 'Assume a tenant before deactivating tenant data.',
      );
    }
    if (!file || !file.buffer) {
      throw new BadRequestException('No file provided. Attach an .xlsx file with the field name "file".');
    }
    const extension = (file.originalname.split('.').pop() ?? '').toLowerCase();
    if (extension === 'xls') throw new BadRequestException(XLS_NOT_SUPPORTED_MESSAGE);
    if (extension !== 'xlsx') throw new BadRequestException(INVALID_TYPE_MESSAGE);
    if (isOle2(file.buffer)) throw new BadRequestException(ENCRYPTED_WORKBOOK_MESSAGE);
    if (file.buffer.length > BULK_MAX_FILE_BYTES) throw new BadRequestException(TOO_LARGE_MESSAGE);
    if (!isZip(file.buffer)) {
      throw new BadRequestException('Could not parse the Excel file. Please use the template.');
    }

    // Streamed COUNT-only pre-check: header + row cap (stops at row 25,001), nothing kept in memory.
    let totalRows: number;
    try {
      const sheet = await readFirstSheet(file.buffer, {
        requiredHeaders: kind === 'SITE_UPLOAD' ? SITE_UPLOAD_REQUIRED_HEADERS : SITE_DEACTIVATE_REQUIRED_HEADERS,
        columns: [],
        maxRows: BULK_MAX_ROWS,
        countOnly: true,
      });
      totalRows = sheet.dataRowCount;
    } catch (e) {
      if (e instanceof BulkInputError) throw new BadRequestException(e.message);
      throw e;
    }

    const clientId = user.clientId;
    await this.expireStale({ clientId });
    await this.assertNoActiveJob(clientId);

    const id = cuid();
    const fileKey = `bulk-jobs/${clientId}/${id}.xlsx`;
    await this.storage.uploadFile(file.buffer, fileKey, XLSX_MIME);
    try {
      await this.prisma.bulkJob.create({
        data: {
          id, clientId, kind, status: 'QUEUED', fileKey,
          fileName: file.originalname.slice(0, 255),
          totalRows, createdById: user.sub,
        },
      });
    } catch (e) {
      await this.storage.deleteFile(fileKey).catch(() => undefined);
      // Lost the race on the partial unique index (one active job per tenant) → 409.
      if (isUniqueViolation(e)) await this.assertNoActiveJob(clientId, kind);
      throw e;
    }
    await this.trigger.trigger(id);
    return { jobId: id };
  }

  /**
   * 409 (with the running job's id + which kind it is) when the tenant already has a QUEUED/RUNNING
   * outlet job of EITHER kind — an upload and a deactivation must never interleave. `racedKind` is set
   * when the DB index refused the insert but the winner is no longer visible (it finished meanwhile).
   */
  private async assertNoActiveJob(clientId: string, racedKind?: BulkJobKind): Promise<void> {
    const active = await this.prisma.bulkJob.findFirst({
      where: { clientId, status: { in: ['QUEUED', 'RUNNING'] } },
      select: { id: true, kind: true },
      orderBy: { createdAt: 'desc' },
    });
    if (active || racedKind) {
      throw new ConflictException({
        message: bulkAlreadyRunningMessage(active?.kind ?? racedKind!),
        ...(active ? { data: { jobId: active.id, kind: active.kind } } : {}),
      });
    }
  }

  /**
   * Persist the timeouts (status-guarded, so a job that finished meanwhile is never touched; the
   * worker's final write is unguarded, so a job that really committed late still ends SUCCEEDED):
   *  - QUEUED for > 3 min  → never picked up (execution failed to start / worker died before claim):
   *    FAILED "could not be started — please retry";
   *  - RUNNING for > 15 min (the worker's task timeout) → FAILED "timed out — please retry".
   */
  private async expireStale(where: Prisma.BulkJobWhereInput): Promise<void> {
    const now = Date.now();
    await this.prisma.bulkJob.updateMany({
      where: { ...where, status: 'QUEUED', createdAt: { lt: new Date(now - BULK_QUEUED_STALE_MS) } },
      data: { status: 'FAILED', errorMessage: BULK_NOT_STARTED_MESSAGE, finishedAt: new Date(now) },
    });
    await this.prisma.bulkJob.updateMany({
      where: { ...where, status: 'RUNNING', startedAt: { lt: new Date(now - BULK_STALE_MS) } },
      data: { status: 'FAILED', errorMessage: BULK_TIMED_OUT_MESSAGE, finishedAt: new Date(now) },
    });
  }

  /** The caller's tenant filter (undefined only for an un-assumed GIFSY_ADMIN — platform-wide read). */
  private scope(user: JwtPayload): Prisma.BulkJobWhereInput {
    const s = tenantScope(user);
    return s !== undefined ? { clientId: s } : {};
  }

  private async loadScoped(user: JwtPayload, id: string): Promise<BulkJob> {
    const where = { ...this.scope(user), id };
    await this.expireStale(where);
    const job = await this.prisma.bulkJob.findFirst({ where });
    if (!job) throw new NotFoundException('Upload not found');
    return job;
  }

  async get(user: JwtPayload, id: string): Promise<BulkJobView> {
    const job = await this.loadScoped(user, id);
    const [view] = await this.toViews([job]);
    return view;
  }

  async list(user: JwtPayload, kindRaw?: string, limitRaw?: string | number): Promise<{ jobs: BulkJobView[] }> {
    let kind: BulkJobKind | undefined;
    if (kindRaw !== undefined && kindRaw !== '') {
      if (!KINDS.includes(kindRaw as BulkJobKind)) {
        throw new BadRequestException(`kind must be one of ${KINDS.join(', ')}`);
      }
      kind = kindRaw as BulkJobKind;
    }
    const n = Number(limitRaw ?? 10);
    const limit = Number.isFinite(n) ? Math.min(50, Math.max(1, Math.trunc(n))) : 10;
    const where: Prisma.BulkJobWhereInput = { ...this.scope(user), ...(kind ? { kind } : {}) };
    await this.expireStale(where);
    const jobs = await this.prisma.bulkJob.findMany({ where, orderBy: { createdAt: 'desc' }, take: limit });
    return { jobs: await this.toViews(jobs) };
  }

  /** The report bytes + a download file name (404 when the job has none). */
  async result(user: JwtPayload, id: string): Promise<{ bytes: Buffer; fileName: string }> {
    const job = await this.loadScoped(user, id);
    if (!job.resultKey) throw new NotFoundException('No report is available for this upload.');
    const got = await this.storage.downloadBytes(job.resultKey, BULK_REPORT_MAX_BYTES);
    if (!got) throw new NotFoundException('No report is available for this upload.');
    const prefix = job.kind === 'SITE_UPLOAD' ? 'outlet-upload-report' : 'outlet-deactivate-report';
    return { bytes: got.bytes, fileName: `${prefix}-${job.createdAt.toISOString().slice(0, 10)}-${job.id}.xlsx` };
  }

  private async toViews(jobs: BulkJob[]): Promise<BulkJobView[]> {
    const ids = [...new Set(jobs.map((j) => j.createdById))];
    const users = ids.length
      ? await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })
      : [];
    const nameById = new Map(users.map((u) => [u.id, u.name]));
    return jobs.map((j) => ({
      id: j.id,
      kind: j.kind,
      status: j.status,
      fileName: j.fileName,
      totalRows: j.totalRows,
      processedRows: j.processedRows,
      created: j.created,
      updated: j.updated,
      skipped: j.skipped,
      errorCount: j.errorCount,
      hasResult: j.status === 'SUCCEEDED' && !!j.resultKey,
      errorMessage: j.errorMessage,
      createdAt: j.createdAt,
      startedAt: j.startedAt,
      finishedAt: j.finishedAt,
      createdByName: nameById.get(j.createdById) ?? null,
    }));
  }
}
