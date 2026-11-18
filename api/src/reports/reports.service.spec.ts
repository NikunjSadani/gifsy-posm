import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { Prisma } from '@prisma/client';
import * as XLSX from 'xlsx';
import type { Readable } from 'node:stream';
import { Jimp } from 'jimp';
import { ReportsService, PPTX_JPEG_QUALITY, PPTX_MAX_OUTLETS, outletReportOrderBy } from './reports.service';
import { CURATED_COLUMNS, REPORT_SORT_KEYS, columnsForMode, type RepSite, type RepRecce } from './outlet-execution.helper';
import { UpdateEmailReportsConfigDto } from './dto/update-email-reports-config.dto';
import { ListOutletReportDto } from './dto/list-outlet-report.dto';
import {
  DEFAULT_EMAIL_REPORTS_CONFIG,
  mergeEmailReportsConfig,
  readEmailReportsConfig,
} from './reports.config';
import { istDateOnlyUtc, istHour } from './reports.time';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import type { PrismaService } from '../prisma/prisma.service';
import type { Msg91Service } from '../notifications/msg91.service';
import type { PosmMediaService } from '../capture/posm-media.service';

/** A Prisma unique-constraint error — what the ledger create hits on a same-day double-fire. */
const uniqueError = () =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed.', {
    code: 'P2002',
    clientVersion: 'x',
  } as never);

function makePrisma() {
  const fns: Record<string, any> = {
    client: {
      findUnique: jest.fn().mockResolvedValue({ settings: {}, name: 'Acme' }),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
    },
    recce: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    site: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
    installation: { count: jest.fn().mockResolvedValue(0) },
    manualTask: { count: jest.fn().mockResolvedValue(0) },
    manualTaskSubmission: { count: jest.fn().mockResolvedValue(0) },
    emailDigestLog: {
      create: jest.fn().mockResolvedValue({}),
      delete: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    asmReminderLog: {
      create: jest.fn().mockResolvedValue({}),
      delete: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  };
  // Interactive-transaction shim: run the callback with the same mock as the tx client.
  // The exact lower("code") Outlet-ID resolution (common/outlet-code) used by the PPT deck.
  fns.$queryRaw = jest.fn().mockResolvedValue([]);
  fns.$transaction = jest.fn((arg: unknown) =>
    typeof arg === 'function'
      ? (arg as (tx: unknown) => unknown)(fns)
      : Promise.all(arg as Promise<unknown>[]),
  );
  return { prisma: fns as unknown as PrismaService, fns };
}

function makeMsg91() {
  const sendEmail = jest.fn().mockResolvedValue(undefined);
  return { msg91: { sendEmail } as unknown as Msg91Service, sendEmail };
}

/** A valid 8×4 PNG (jimp-generated) — genuinely decodable, so the slide's image-embed BUILD path runs. */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAECAYAAACzzX7wAAAAG0lEQVR4AWP8z8DwnwEPYGIgAJgYCAAmBgIAAASgAgY+zGOXAAAAAElFTkSuQmCC',
  'base64',
);

function makePosmMedia() {
  // viewMedia returns raw bytes + content-type (tenant enforcement lives inside it in prod).
  const viewMedia = jest
    .fn()
    .mockResolvedValue({ bytes: TINY_PNG, contentType: 'image/png', inline: true });
  return { posmMedia: { viewMedia } as unknown as PosmMediaService, viewMedia };
}

function makeService() {
  const { prisma, fns } = makePrisma();
  const { msg91, sendEmail } = makeMsg91();
  const { posmMedia, viewMedia } = makePosmMedia();
  const service = new ReportsService(prisma, msg91, posmMedia);
  return { service, fns, sendEmail, viewMedia };
}

const admin = (over: Partial<JwtPayload> = {}): JwtPayload => ({
  sub: 'u1', role: 'CLIENT_ADMIN', clientId: 'c1', phone: '9800000000', name: 'T', ...over,
});

/** A VENDOR_HO caller — tenant c1, pinned to fleet `vend1` by default. */
const vendor = (over: Partial<JwtPayload> = {}): JwtPayload => ({
  sub: 'vu1', role: 'VENDOR_HO', clientId: 'c1', vendorId: 'vend1', phone: '9800000000', name: 'V', ...over,
});

const fullConfig = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  recipients: ['a@x.com'],
  sendHourLocal: 8,
  staleRecceHours: 24,
  staleInstallHours: 48,
  ...over,
});

// ─────────────────────────────────────────────────────────────────────────────
// DTO validation
// ─────────────────────────────────────────────────────────────────────────────
describe('UpdateEmailReportsConfigDto validation', () => {
  const validate1 = async (obj: Record<string, unknown>) =>
    validate(plainToInstance(UpdateEmailReportsConfigDto, obj));

  it('accepts a valid config', async () => {
    expect(await validate1(fullConfig())).toHaveLength(0);
  });

  it('rejects an invalid recipient email', async () => {
    const errs = await validate1(fullConfig({ recipients: ['a@x.com', 'not-an-email'] }));
    expect(errs.some((e) => e.property === 'recipients')).toBe(true);
  });

  it('rejects sendHourLocal out of 0–23', async () => {
    expect((await validate1(fullConfig({ sendHourLocal: 24 }))).length).toBeGreaterThan(0);
    expect((await validate1(fullConfig({ sendHourLocal: -1 }))).length).toBeGreaterThan(0);
  });

  it('rejects stale thresholds < 1', async () => {
    expect((await validate1(fullConfig({ staleRecceHours: 0 }))).length).toBeGreaterThan(0);
    expect((await validate1(fullConfig({ staleInstallHours: 0 }))).length).toBeGreaterThan(0);
  });

  it('rejects a non-boolean enabled', async () => {
    const errs = await validate1({ ...fullConfig(), enabled: 'yes' });
    expect(errs.some((e) => e.property === 'enabled')).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Config reader / merger (settings-backed, no clobber)
// ─────────────────────────────────────────────────────────────────────────────
describe('readEmailReportsConfig', () => {
  it('returns defaults when emailReports is absent', () => {
    expect(readEmailReportsConfig({})).toEqual(DEFAULT_EMAIL_REPORTS_CONFIG);
    expect(readEmailReportsConfig(null)).toEqual(DEFAULT_EMAIL_REPORTS_CONFIG);
    expect(readEmailReportsConfig(undefined)).toEqual(DEFAULT_EMAIL_REPORTS_CONFIG);
  });

  it('independently defaults each missing field', () => {
    const cfg = readEmailReportsConfig({ emailReports: { enabled: true } });
    expect(cfg.enabled).toBe(true);
    expect(cfg.recipients).toEqual([]);
    expect(cfg.sendHourLocal).toBe(8);
    expect(cfg.staleRecceHours).toBe(24);
    expect(cfg.staleInstallHours).toBe(48);
  });

  it('de-dups recipients case-insensitively and clamps bad numbers', () => {
    const cfg = readEmailReportsConfig({
      emailReports: {
        recipients: ['A@x.com', 'a@X.com', ' b@x.com '],
        sendHourLocal: 99,
        staleRecceHours: 0,
      },
    });
    expect(cfg.recipients).toEqual(['A@x.com', 'b@x.com']);
    expect(cfg.sendHourLocal).toBe(8); // 99 out of range → default
    expect(cfg.staleRecceHours).toBe(24); // 0 < 1 → default
  });
});

describe('mergeEmailReportsConfig (no clobber)', () => {
  it('merges emailReports WITHOUT touching sibling settings keys', () => {
    const settings = {
      posmCapture: { geoFence: { enabled: true, radiusMeters: 100 } },
      somethingElse: 42,
    };
    const merged = mergeEmailReportsConfig(settings, fullConfig() as never);
    expect(merged.posmCapture).toEqual({ geoFence: { enabled: true, radiusMeters: 100 } });
    expect(merged.somethingElse).toBe(42);
    expect(merged.emailReports).toEqual(fullConfig());
  });

  it('produces a fresh object (does not mutate the original settings)', () => {
    const settings: Record<string, unknown> = { posmCapture: { x: 1 } };
    const merged = mergeEmailReportsConfig(settings, fullConfig() as never);
    expect(merged).not.toBe(settings);
    expect(settings.emailReports).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// putConfig — merge + dedup persisted
// ─────────────────────────────────────────────────────────────────────────────
describe('ReportsService.putConfig', () => {
  it('de-dups recipients and merges into settings without clobbering', async () => {
    const { service, fns } = makeService();
    fns.client.findUnique.mockResolvedValue({ settings: { posmCapture: { x: 1 } } });
    const dto = plainToInstance(UpdateEmailReportsConfigDto, fullConfig({
      recipients: ['A@x.com', 'a@x.com', 'b@x.com'],
    }));

    const saved = await service.putConfig(admin(), dto);

    expect(saved.recipients).toEqual(['A@x.com', 'b@x.com']);
    const updateArg = fns.client.update.mock.calls[0][0];
    expect(updateArg.where).toEqual({ id: 'c1' });
    expect(updateArg.data.settings.posmCapture).toEqual({ x: 1 });
    expect(updateArg.data.settings.emailReports.recipients).toEqual(['A@x.com', 'b@x.com']);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// computeCounts — tenant-scoped (isolation)
// ─────────────────────────────────────────────────────────────────────────────
describe('ReportsService.computeCounts', () => {
  it('pins clientId on EVERY count query (no cross-tenant leak)', async () => {
    const { service, fns } = makeService();
    const now = new Date('2026-08-28T02:30:00Z');
    await service.computeCounts('c1', fullConfig() as never, now);

    for (const model of [fns.recce, fns.installation, fns.manualTask, fns.manualTaskSubmission]) {
      for (const call of model.count.mock.calls) {
        expect(call[0].where.clientId).toBe('c1');
      }
    }
  });

  it('computes stale windows from the configured thresholds relative to now', async () => {
    const { service, fns } = makeService();
    const now = new Date('2026-08-28T10:00:00Z');
    await service.computeCounts('c1', fullConfig({ staleRecceHours: 24, staleInstallHours: 48 }) as never, now);

    const staleRecceCall = fns.recce.count.mock.calls.find(
      (c: any[]) => c[0].where.status === 'SUBMITTED' && c[0].where.receivedAt,
    );
    const staleInstallCall = fns.installation.count.mock.calls.find(
      (c: any[]) => c[0].where.status === 'SUBMITTED' && c[0].where.receivedAt,
    );
    expect(staleRecceCall[0].where.receivedAt.lt).toEqual(new Date('2026-08-27T10:00:00Z'));
    expect(staleInstallCall[0].where.receivedAt.lt).toEqual(new Date('2026-08-26T10:00:00Z'));
  });

  it('maps counts by domain (returns the right shape)', async () => {
    const { service, fns } = makeService();
    fns.recce.count
      .mockResolvedValueOnce(3) // pendingRecceReview
      .mockResolvedValueOnce(9) // pendingHoReview (ASM-approved, awaiting HO)
      .mockResolvedValueOnce(1) // staleRecces
      .mockResolvedValueOnce(5) // approvedRecceLast24h (ASM-approved in 24h)
      .mockResolvedValueOnce(4) // hoApprovedRecceLast24h (HO-approved / installable in 24h)
      .mockResolvedValueOnce(2); // rejectedRecceLast24h
    fns.installation.count
      .mockResolvedValueOnce(4) // pendingInstallAudit
      .mockResolvedValueOnce(1); // staleInstalls
    fns.manualTask.count.mockResolvedValueOnce(6);
    fns.manualTaskSubmission.count.mockResolvedValueOnce(7);

    const counts = await service.computeCounts('c1', fullConfig() as never, new Date());
    expect(counts).toEqual({
      pendingRecceReview: 3,
      pendingHoReview: 9,
      pendingInstallAudit: 4,
      openManualTasks: 6,
      manualPendingReview: 7,
      staleRecces: 1,
      staleInstalls: 1,
      approvedRecceLast24h: 5,
      hoApprovedRecceLast24h: 4,
      rejectedRecceLast24h: 2,
    });
  });

  it('rejectedRecceLast24h: ASM rejections by the ASM time (reviewedAt) PLUS HO rejections by the HO time (hoReviewedAt) — an HO rejection is never counted via the ASM date', async () => {
    const { service, fns } = makeService();
    const now = new Date('2026-08-28T10:00:00Z');
    const since = new Date('2026-08-27T10:00:00Z');
    await service.computeCounts('c1', fullConfig() as never, now);
    const rejectedCall = fns.recce.count.mock.calls.find((c: any[]) => Array.isArray(c[0].where.OR));
    expect(rejectedCall).toBeDefined();
    expect(rejectedCall[0].where).toEqual({
      clientId: 'c1',
      OR: [
        // ASM rejection (the only REJECTED + hoReviewStatus NONE recce), by the ASM decision time.
        { recceMode: 'APP', status: 'REJECTED', hoReviewStatus: 'NONE', reviewedAt: { gte: since } },
        // HO rejection, by the HO decision time — never via the (older) ASM reviewedAt.
        { status: 'REJECTED', hoReviewStatus: 'REJECTED', hoReviewedAt: { gte: since } },
      ],
    });
    // No count keys "REJECTED" on reviewedAt alone any more (the old HO-via-ASM-date leak).
    const leaky = fns.recce.count.mock.calls.find(
      (c: any[]) => c[0].where.status === 'REJECTED' && c[0].where.reviewedAt && !c[0].where.hoReviewStatus,
    );
    expect(leaky).toBeUndefined();
  });

  it('counts pendingHoReview as ANY recce at hoReviewStatus PENDING (app/manual/resubmit), and renders the digest line', async () => {
    const { service, fns } = makeService();
    await service.computeCounts('c1', fullConfig() as never, new Date());
    // The HO-queue count is now simply tenant + hoReviewStatus PENDING (status-agnostic): it covers
    // APP ASM-approved (status APPROVED), MANUAL (status SUBMITTED), AND resubmitted-APP (status
    // SUBMITTED) — the last of which the old app/manual OR would have silently dropped.
    const hoCall = fns.recce.count.mock.calls.find(
      (c: any[]) =>
        c[0].where.hoReviewStatus === 'PENDING' &&
        c[0].where.status === undefined &&
        c[0].where.OR === undefined &&
        c[0].where.reviewedAt === undefined &&
        c[0].where.hoReviewedAt === undefined,
    );
    expect(hoCall).toBeDefined();
    expect(hoCall[0].where).toEqual({ clientId: 'c1', hoReviewStatus: 'PENDING' });

    // And it surfaces as a dedicated line in the rendered digest (mirrors the pending-recce line).
    const html = service.buildDigestHtml('Acme', {
      pendingRecceReview: 0, pendingHoReview: 4, pendingInstallAudit: 0, openManualTasks: 0,
      manualPendingReview: 0, staleRecces: 0, staleInstalls: 0, approvedRecceLast24h: 0,
      hoApprovedRecceLast24h: 0, rejectedRecceLast24h: 0,
    }, new Date());
    expect(html).toContain('Recces awaiting HO approval');
    expect(html).toContain('>4<');
  });

  it('hoApprovedRecceLast24h counts ONLY status APPROVED && hoReviewStatus APPROVED (by hoReviewedAt), and the digest distinguishes ASM vs HO approved', async () => {
    const { service, fns } = makeService();
    const now = new Date('2026-08-28T10:00:00Z');
    await service.computeCounts('c1', fullConfig() as never, now);

    // The HO-approved-last-24h count pins status APPROVED + hoReviewStatus APPROVED and windows on
    // hoReviewedAt (the HO decision time), NOT reviewedAt (the ASM time).
    const hoApprovedCall = fns.recce.count.mock.calls.find(
      (c: any[]) =>
        c[0].where.status === 'APPROVED' &&
        c[0].where.hoReviewStatus === 'APPROVED' &&
        c[0].where.hoReviewedAt,
    );
    expect(hoApprovedCall).toBeDefined();
    expect(hoApprovedCall[0].where.clientId).toBe('c1');
    expect(hoApprovedCall[0].where.hoReviewedAt.gte).toEqual(new Date('2026-08-27T10:00:00Z'));

    // The ASM-approved-last-24h count does NOT pin hoReviewStatus (ASM stage, regardless of HO).
    const asmApprovedCall = fns.recce.count.mock.calls.find(
      (c: any[]) =>
        c[0].where.status === 'APPROVED' && c[0].where.reviewedAt && !c[0].where.hoReviewStatus,
    );
    expect(asmApprovedCall).toBeDefined();

    // The rendered digest labels the two distinctly — never a bare "Recces approved".
    const html = service.buildDigestHtml('Acme', {
      pendingRecceReview: 0, pendingHoReview: 0, pendingInstallAudit: 0, openManualTasks: 0,
      manualPendingReview: 0, staleRecces: 0, staleInstalls: 0, approvedRecceLast24h: 7,
      hoApprovedRecceLast24h: 3, rejectedRecceLast24h: 1,
    }, now);
    expect(html).toContain('Recces ASM-approved');
    expect(html).toContain('Recces HO-approved (installable)');
    expect(html).not.toContain('>Recces approved<');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// sendNow — manual test send (no ledger)
// ─────────────────────────────────────────────────────────────────────────────
describe('ReportsService.sendNow', () => {
  it('400s when no recipients configured, and never emails or touches the ledger', async () => {
    const { service, fns, sendEmail } = makeService();
    fns.client.findUnique.mockResolvedValue({ settings: { emailReports: fullConfig({ recipients: [] }) } });
    await expect(service.sendNow(admin())).rejects.toBeInstanceOf(BadRequestException);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(fns.emailDigestLog.create).not.toHaveBeenCalled();
  });

  it('sends to configured recipients WITHOUT consulting the idempotency ledger', async () => {
    const { service, fns, sendEmail } = makeService();
    fns.client.findUnique.mockResolvedValue({
      settings: { emailReports: fullConfig({ recipients: ['a@x.com', 'b@x.com'] }) },
      name: 'Acme',
    });
    const res = await service.sendNow(admin());
    expect(res.sent).toBe(true);
    expect(res.recipients).toEqual(['a@x.com', 'b@x.com']);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][0].to).toEqual(['a@x.com', 'b@x.com']);
    expect(sendEmail.mock.calls[0][0].subject).toContain('Acme');
    expect(fns.emailDigestLog.create).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// runDailyDigestCron — hour gate + recipients gate + idempotency
// ─────────────────────────────────────────────────────────────────────────────
describe('ReportsService.runDailyDigestCron', () => {
  // 2026-08-28T02:30:00Z == 08:00 IST → matches sendHourLocal 8.
  const at8IST = new Date('2026-08-28T02:30:00Z');

  it('sends for an enabled tenant at its send hour, claiming the ledger first', async () => {
    const { service, fns, sendEmail } = makeService();
    fns.client.findMany.mockResolvedValue([
      { id: 'c1', name: 'Acme', settings: { emailReports: fullConfig({ sendHourLocal: 8 }) } },
    ]);
    await service.runDailyDigestCron(at8IST);

    expect(fns.emailDigestLog.create).toHaveBeenCalledTimes(1);
    const created = fns.emailDigestLog.create.mock.calls[0][0].data;
    expect(created.clientId).toBe('c1');
    expect(created.digestType).toBe('DAILY_DIGEST');
    expect(created.forDate).toEqual(istDateOnlyUtc(at8IST));
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('SKIPS a tenant already logged today (P2002) — no email', async () => {
    const { service, fns, sendEmail } = makeService();
    fns.client.findMany.mockResolvedValue([
      { id: 'c1', name: 'Acme', settings: { emailReports: fullConfig({ sendHourLocal: 8 }) } },
    ]);
    fns.emailDigestLog.create.mockRejectedValue(uniqueError());

    await service.runDailyDigestCron(at8IST);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('SKIPS a disabled tenant', async () => {
    const { service, fns, sendEmail } = makeService();
    fns.client.findMany.mockResolvedValue([
      { id: 'c1', name: 'Acme', settings: { emailReports: fullConfig({ enabled: false, sendHourLocal: 8 }) } },
    ]);
    await service.runDailyDigestCron(at8IST);
    expect(fns.emailDigestLog.create).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('ROLLS BACK the ledger claim when the send throws (so a later hour retries that day)', async () => {
    const { service, fns, sendEmail } = makeService();
    fns.client.findMany.mockResolvedValue([
      { id: 'c1', name: 'Acme', settings: { emailReports: fullConfig({ sendHourLocal: 8 }) } },
    ]);
    sendEmail.mockRejectedValueOnce(new Error('smtp timeout'));
    await service.runDailyDigestCron(at8IST);
    // The claim was created, then deleted because the send failed — no permanent lost digest.
    expect(fns.emailDigestLog.create).toHaveBeenCalledTimes(1);
    expect(fns.emailDigestLog.delete).toHaveBeenCalledTimes(1);
    expect(fns.emailDigestLog.delete.mock.calls[0][0].where.clientId_digestType_forDate).toMatchObject({
      clientId: 'c1',
      digestType: 'DAILY_DIGEST',
    });
  });

  it('FIRES when the current hour is AFTER sendHourLocal (retry window, not only exactly at it)', async () => {
    const { service, fns, sendEmail } = makeService();
    fns.client.findMany.mockResolvedValue([
      { id: 'c1', name: 'Acme', settings: { emailReports: fullConfig({ sendHourLocal: 8 }) } },
    ]);
    const at12IST = new Date('2026-08-28T06:30:00Z'); // 12:00 IST, past sendHour 8
    await service.runDailyDigestCron(at12IST);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('SKIPS when the current hour is BEFORE sendHourLocal', async () => {
    const { service, fns, sendEmail } = makeService();
    fns.client.findMany.mockResolvedValue([
      { id: 'c1', name: 'Acme', settings: { emailReports: fullConfig({ sendHourLocal: 8 }) } },
    ]);
    const at6IST = new Date('2026-08-28T00:30:00Z'); // 06:00 IST, before sendHour 8
    await service.runDailyDigestCron(at6IST);
    expect(fns.emailDigestLog.create).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('SKIPS a tenant whose sendHourLocal != current IST hour', async () => {
    const { service, fns, sendEmail } = makeService();
    fns.client.findMany.mockResolvedValue([
      { id: 'c1', name: 'Acme', settings: { emailReports: fullConfig({ sendHourLocal: 9 }) } },
    ]);
    await service.runDailyDigestCron(at8IST); // hour is 8, tenant wants 9
    expect(fns.emailDigestLog.create).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('SKIPS an enabled/right-hour tenant with 0 recipients (no ledger row, no email)', async () => {
    const { service, fns, sendEmail } = makeService();
    fns.client.findMany.mockResolvedValue([
      { id: 'c1', name: 'Acme', settings: { emailReports: fullConfig({ sendHourLocal: 8, recipients: [] }) } },
    ]);
    await service.runDailyDigestCron(at8IST);
    expect(fns.emailDigestLog.create).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('one tenant failing does NOT abort the sweep for the others', async () => {
    const { service, fns, sendEmail } = makeService();
    fns.client.findMany.mockResolvedValue([
      { id: 'c1', name: 'Bad', settings: { emailReports: fullConfig({ sendHourLocal: 8 }) } },
      { id: 'c2', name: 'Good', settings: { emailReports: fullConfig({ sendHourLocal: 8 }) } },
    ]);
    // First tenant's ledger create throws a NON-unique error → caught, loop continues.
    fns.emailDigestLog.create
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce({});

    await service.runDailyDigestCron(at8IST);
    expect(fns.emailDigestLog.create).toHaveBeenCalledTimes(2);
    expect(sendEmail).toHaveBeenCalledTimes(1); // only the good tenant emailed
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// IST time helpers
// ─────────────────────────────────────────────────────────────────────────────
describe('reports.time (IST helpers)', () => {
  it('istHour reflects the +5:30 offset', () => {
    expect(istHour(new Date('2026-08-28T02:30:00Z'))).toBe(8); // 08:00 IST
    expect(istHour(new Date('2026-08-27T18:31:00Z'))).toBe(0); // 00:01 IST next day
  });

  it('istDateOnlyUtc maps two same-IST-day instants to the SAME forDate', () => {
    const a = istDateOnlyUtc(new Date('2026-08-28T02:30:00Z')); // 08:00 IST 28th
    const b = istDateOnlyUtc(new Date('2026-08-28T17:00:00Z')); // 22:30 IST 28th
    expect(a).toEqual(b);
    expect(a).toEqual(new Date(Date.UTC(2026, 7, 28)));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Per-ASM pending-recce reminders (threshold-triggered)
// ─────────────────────────────────────────────────────────────────────────────
describe('ReportsService.runAsmRecceReminders', () => {
  const reminderSettings = (over = {}) => ({
    settings: { emailReports: { asmRecceReminders: { enabled: true, thresholdHours: 24, reminderIntervalHours: 24, ...over } } },
  });
  const recceRow = (over: any = {}) => ({
    id: over.id ?? 'r1',
    receivedAt: over.receivedAt ?? new Date(Date.now() - 3 * 24 * 3600_000), // 3 days ago
    site: { code: 'A1', name: 'Alpha', town: 'Pune', asmUserId: 'asm1',
      asm: { email: 'asm1@kw.in', name: 'ASM One', isActive: true }, ...over.site },
  });

  it('does nothing when the feature is disabled', async () => {
    const { service, fns, sendEmail } = makeService();
    fns.client.findMany.mockResolvedValue([{ id: 'c1', name: 'Acme', settings: { emailReports: { asmRecceReminders: { enabled: false } } } }]);
    await service.runAsmRecceReminders(new Date());
    expect(fns.recce.findMany).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('emails each ASM only THEIR pending outlets and stamps lastRemindedAt on those recces', async () => {
    const { service, fns, sendEmail } = makeService();
    fns.client.findMany.mockResolvedValue([{ id: 'c1', name: 'Acme', ...reminderSettings() }]);
    fns.recce.findMany.mockResolvedValue([
      recceRow({ id: 'r1' }),
      recceRow({ id: 'r2', site: { code: 'A2', name: 'Beta', town: null, asmUserId: 'asm1', asm: { email: 'asm1@kw.in', name: 'ASM One', isActive: true } } }),
      recceRow({ id: 'r3', site: { code: 'B1', name: 'Gamma', town: 'Delhi', asmUserId: 'asm2', asm: { email: 'asm2@kw.in', name: 'ASM Two', isActive: true } } }),
    ]);
    const now = new Date();
    await service.runAsmRecceReminders(now);

    // Query is tenant + SUBMITTED + APP + HO-NONE + threshold + has-asm + not-recently-reminded.
    // recceMode APP + hoReviewStatus NONE together exclude manual recces AND resubmitted APP recces
    // (SUBMITTED + APP but HO-bound) — neither is pending an ASM, so neither may be reminded.
    const where = fns.recce.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ clientId: 'c1', status: 'SUBMITTED', recceMode: 'APP', hoReviewStatus: 'NONE' });
    expect(where.site).toMatchObject({ asmUserId: { not: null } });

    // Two ASMs → two emails, each to the right address.
    expect(sendEmail).toHaveBeenCalledTimes(2);
    const tos = sendEmail.mock.calls.map((c: any[]) => c[0].to[0]).sort();
    expect(tos).toEqual(['asm1@kw.in', 'asm2@kw.in']);
    // ASM One's email lists 2 outlets; the HTML names them.
    const asm1Call = sendEmail.mock.calls.find((c: any[]) => c[0].to[0] === 'asm1@kw.in')[0];
    expect(asm1Call.subject).toMatch(/2 recces pending your approval/);
    expect(asm1Call.html).toContain('Alpha');
    expect(asm1Call.html).toContain('Beta');
    // Stamped exactly the recces that were sent (r1,r2 for asm1 and r3 for asm2).
    const stamped = fns.recce.updateMany.mock.calls.flatMap((c: any[]) => c[0].where.id.in).sort();
    expect(stamped).toEqual(['r1', 'r2', 'r3']);
    for (const c of fns.recce.updateMany.mock.calls) expect(c[0].data).toEqual({ lastRemindedAt: now });
    // Idempotency claim — one ledger row per ASM for this tick, keyed by (clientId, asmUserId, periodKey).
    expect(fns.asmReminderLog.create).toHaveBeenCalledTimes(2);
    const claimedAsms = fns.asmReminderLog.create.mock.calls.map((c: any[]) => c[0].data.asmUserId).sort();
    expect(claimedAsms).toEqual(['asm1', 'asm2']);
    const claim = fns.asmReminderLog.create.mock.calls[0][0].data;
    expect(claim).toMatchObject({ clientId: 'c1' });
    expect(typeof claim.periodKey).toBe('string'); // IST hour bucket
  });

  it('SKIPS an ASM already claimed this tick (P2002) — no email, not stamped', async () => {
    const { service, fns, sendEmail } = makeService();
    fns.client.findMany.mockResolvedValue([{ id: 'c1', name: 'Acme', ...reminderSettings() }]);
    fns.recce.findMany.mockResolvedValue([recceRow({ id: 'r1' })]);
    fns.asmReminderLog.create.mockRejectedValueOnce(uniqueError()); // another instance won the race
    await service.runAsmRecceReminders(new Date());
    expect(sendEmail).not.toHaveBeenCalled();
    expect(fns.recce.updateMany).not.toHaveBeenCalled();
    expect(fns.asmReminderLog.delete).not.toHaveBeenCalled(); // never sent → nothing to roll back
  });

  it('skips an ASM with no email / inactive account (not emailed, not stamped → stays eligible)', async () => {
    const { service, fns, sendEmail } = makeService();
    fns.client.findMany.mockResolvedValue([{ id: 'c1', name: 'Acme', ...reminderSettings() }]);
    fns.recce.findMany.mockResolvedValue([
      recceRow({ id: 'r1', site: { code: 'A1', name: 'Alpha', town: null, asmUserId: 'asm1', asm: { email: null, name: 'No Email', isActive: true } } }),
      recceRow({ id: 'r2', site: { code: 'B1', name: 'Gamma', town: null, asmUserId: 'asm2', asm: { email: 'asm2@kw.in', name: 'ASM Two', isActive: false } } }),
    ]);
    await service.runAsmRecceReminders(new Date());
    expect(sendEmail).not.toHaveBeenCalled();
    expect(fns.recce.updateMany).not.toHaveBeenCalled();
  });

  it('a send failure does NOT stamp AND rolls back the claim (so it retries next tick)', async () => {
    const { service, fns, sendEmail } = makeService();
    fns.client.findMany.mockResolvedValue([{ id: 'c1', name: 'Acme', ...reminderSettings() }]);
    fns.recce.findMany.mockResolvedValue([recceRow({ id: 'r1' })]);
    sendEmail.mockRejectedValueOnce(new Error('smtp down'));
    await service.runAsmRecceReminders(new Date()); // must not throw
    expect(fns.recce.updateMany).not.toHaveBeenCalled();
    // The claim was committed before the send, so it must be rolled back to allow a later retry.
    expect(fns.asmReminderLog.delete).toHaveBeenCalledTimes(1);
    expect(fns.asmReminderLog.delete.mock.calls[0][0].where.clientId_asmUserId_periodKey).toMatchObject({
      clientId: 'c1', asmUserId: 'asm1',
    });
  });

  it('pruneStaleLedgers deletes BOTH ledgers older than the retention cutoff', async () => {
    const { service, fns } = makeService();
    const now = new Date('2026-10-02T00:00:00Z');
    await service.pruneStaleLedgers(now, 30);
    const cutoff = new Date(now.getTime() - 30 * 24 * 3600_000);
    expect(fns.asmReminderLog.deleteMany).toHaveBeenCalledWith({ where: { sentAt: { lt: cutoff } } });
    expect(fns.emailDigestLog.deleteMany).toHaveBeenCalledWith({ where: { sentAt: { lt: cutoff } } });
  });

  it('a POST-send stamp failure does NOT roll back the claim (ledger guards the window; no repeating dup)', async () => {
    const { service, fns, sendEmail } = makeService();
    fns.client.findMany.mockResolvedValue([{ id: 'c1', name: 'Acme', ...reminderSettings() }]);
    fns.recce.findMany.mockResolvedValue([recceRow({ id: 'r1' })]);
    // Email SENDS fine, but stamping lastRemindedAt afterwards fails (DB blip).
    fns.recce.updateMany.mockRejectedValueOnce(new Error('db blip'));
    await service.runAsmRecceReminders(new Date()); // must not throw
    expect(sendEmail).toHaveBeenCalledTimes(1); // the email went out
    // Claim must STAY (the interval-bucket ledger row now guards against a re-send this window) —
    // rolling it back here is exactly what caused the repeating-duplicate bug the audit found.
    expect(fns.asmReminderLog.delete).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Outlet-execution "Recce Report" — curated columns/rows contract + .xlsx stream
// ─────────────────────────────────────────────────────────────────────────────
const sampleRecce = (): RepRecce => ({
  id: 'recA', recceMode: 'APP', status: 'APPROVED', hoReviewStatus: 'APPROVED',
  observedOutletName: 'Kalyan MM (as seen)',
  capturedAt: new Date('2026-08-28T02:30:00Z'), receivedAt: new Date('2026-08-28T02:30:00Z'),
  reviewedAt: new Date('2026-08-28T03:30:00Z'), hoReviewedAt: new Date('2026-08-28T04:30:00Z'),
  submittedBy: { promoterCode: 'P100' }, approvedBy: { name: 'Asha ASM' }, hoReviewedBy: { name: 'Hari HO' },
  posms: [
    { id: 'rp1', slotNo: 1, posmType: { name: 'Standard Board', measurement: 'DIMENSION' }, dimensions: { width: 24, height: 12, unit: 'in' }, photo: { key: 'r1', geo: { lat: 19.2401, lng: 73.1301 } } },
  ],
});
const sampleSite = (): RepSite => ({
  id: 'siteA', code: 'A8', name: 'Kalyan Mega Mart',
  region: 'West', state: 'MH', cluster: 'Thane', town: 'Kalyan',
  rsCode: 'WB2.09', rsName: 'Das', asmIdCode: 'ASM-77', channel: 'GT',
  beatName: 'Kalyan West Beat', address: '12 Station Rd, Kalyan', pincode: '421301',
  lat: 19.24, lng: 73.13, createdAt: new Date('2026-08-01T00:00:00Z'),
  status: 'ACTIVE',
  vendor: { name: 'Prime Fleet' },
  recces: [sampleRecce()],
});

const streamToBuffer = (s: Readable): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    s.on('data', (c) => chunks.push(c as Buffer));
    s.on('end', () => resolve(Buffer.concat(chunks)));
    s.on('error', reject);
  });

describe('ReportsService.outletExecution (full-layout contract)', () => {
  it('returns the full 59-column contract and one row per recce with cells', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValue([sampleSite()]);
    fns.site.count.mockResolvedValue(1);

    const res = await service.outletExecution(admin(), {});
    // The column contract is exactly CURATED_COLUMNS (same reference the FE builds to).
    expect(res.columns).toBe(CURATED_COLUMNS);
    expect(res.total).toBe(1);
    expect(res.page).toBe(1);
    // New outlet-master + per-element + install + remark columns are all present.
    const keys = res.columns.map((c) => c.key);
    for (const k of ['region', 'asmId', 'nameToPrint', 'el1RecceId', 'el1RecceImage', 'installStatus', 'directInstall', 'remarks']) {
      expect(keys).toContain(k);
    }

    // One recce → one row; the recce photo cell carries key + viewPath + geotag.
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0].id).toBe('recA');
    expect(res.rows[0].cells.el1RecceImage).toEqual({ t: 'photo', key: 'r1', viewPath: '/v1/media/view?key=r1', lat: 19.2401, lng: 73.1301 });
    expect(res.rows[0].cells.recceStatus).toEqual({ t: 'status', v: 'Approved', tone: 'approved' });
    expect(res.rows[0].cells.outletStatus).toEqual({ t: 'status', v: 'Active', tone: 'approved' });
    // Outlet-master passthrough columns.
    expect(res.rows[0].cells.region).toEqual({ t: 'text', v: 'West' });
    expect(res.rows[0].cells.asmId).toEqual({ t: 'text', v: 'ASM-77' });
    expect(res.rows[0].cells.nameToPrint).toEqual({ t: 'text', v: 'Kalyan MM (as seen)' });
    // Beat Name / Address / Pincode: Site scalars that the report's `include` returns (no select).
    expect(res.rows[0].cells.beatName).toEqual({ t: 'text', v: 'Kalyan West Beat' });
    expect(res.rows[0].cells.address).toEqual({ t: 'text', v: '12 Station Rd, Kalyan' });
    expect(res.rows[0].cells.pincode).toEqual({ t: 'text', v: '421301' });
    const call = fns.site.findMany.mock.calls[0][0];
    expect(call.include).toBeDefined();
    expect(call.select).toBeUndefined(); // include ⇒ ALL Site scalars (beatName/address/pincode) load
  });

  it('keeps tenant scope + text filters on the Site query (unchanged)', async () => {
    const { service, fns } = makeService();
    await service.outletExecution(admin(), { siteCode: 'A8', town: 'Kalyan', region: 'West', state: 'MH', vendorId: 'v9' });
    const where = fns.site.findMany.mock.calls[0][0].where;
    expect(where.clientId).toBe('c1'); // tenant-scoped to the caller
    expect(where.code).toEqual({ contains: 'A8', mode: 'insensitive' });
    expect(where.town).toEqual({ contains: 'Kalyan', mode: 'insensitive' });
    expect(where.region).toEqual({ contains: 'West', mode: 'insensitive' });
    expect(where.state).toEqual({ contains: 'MH', mode: 'insensitive' });
    expect(where.vendorId).toBe('v9');
  });

  it('an Outlet code search for "provisional" (what the report SHOWS) finds the MAN- walk-in placeholders', async () => {
    const { service, fns } = makeService();
    await service.outletExecution(admin(), { siteCode: 'Provisional' });
    expect(fns.site.findMany.mock.calls[0][0].where.code).toEqual({ startsWith: 'MAN-' });
  });
});

describe('ReportsService.outletExecutionXlsxStream', () => {
  it('Beat Name / Address / Pincode reach the xlsx; a formula-leading address/beat/pincode is neutralised', async () => {
    const { service, fns } = makeService();
    const evil = { ...sampleSite(), beatName: '@SUM(A1)', address: '=HYPERLINK("http://x","y")', pincode: '+421301' };
    const plain = { ...sampleSite(), id: 'siteB', code: 'B1', address: '-12 Lane', pincode: null };
    fns.site.findMany.mockResolvedValueOnce([evil, plain]).mockResolvedValue([]);
    const buf = await streamToBuffer(service.outletExecutionXlsxStream(admin(), {}));
    const ws = XLSX.read(buf, { type: 'buffer' }).Sheets['Recce Report'];
    const aoa = XLSX.utils.sheet_to_json<string[]>(ws, { header: 1, defval: '' });
    const [h, r1, r2] = aoa;
    expect(h.slice(h.indexOf('Name to be Printed'), h.indexOf('Name to be Printed') + 5)).toEqual([
      'Name to be Printed', 'Beat Name', 'Outlet Status', 'Address', 'Pincode',
    ]);
    expect(r1[h.indexOf('Beat Name')]).toBe("'@SUM(A1)");
    expect(r1[h.indexOf('Address')]).toBe(`'=HYPERLINK("http://x","y")`);
    expect(r1[h.indexOf('Pincode')]).toBe("'+421301");
    expect(r2[h.indexOf('Address')]).toBe("'-12 Lane");
    expect(r2[h.indexOf('Pincode')]).toBe(''); // null → blank cell
    // No cell anywhere was written as a live formula.
    expect(Object.values(ws).some((c) => c && typeof c === 'object' && 'f' in (c as object))).toBe(false);
  });

  it('writes the full 59-column headers IN ORDER and renders the recce photo cell as a hyperlink', async () => {
    const { service, fns } = makeService();
    // One batch then exhausted (1 site < the 1000-batch size ends the stream).
    fns.site.findMany.mockResolvedValueOnce([sampleSite()]).mockResolvedValue([]);

    const buf = await streamToBuffer(service.outletExecutionXlsxStream(admin(), {}));
    const wb = XLSX.read(buf, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const aoa = XLSX.utils.sheet_to_json<string[]>(ws, { header: 1 });

    const header = aoa[0];
    // The header is EXACTLY the contract labels, in contract order.
    expect(header).toEqual(CURATED_COLUMNS.map((c) => c.label));
    expect(header).toContain('ASM Approved By');
    expect(header).toContain('Element 1 Recce Image');

    const dataRow = aoa[1];
    // The photo cell rendered as hyperlink TEXT (never "[object Object]"), with the geotag inline.
    const imageCol = header.indexOf('Element 1 Recce Image');
    expect(dataRow[imageCol]).toBe('Photo (19.24010, 73.13010)');
    expect(aoa.flat().some((v) => String(v).includes('[object Object]'))).toBe(false);
    // The Vendor column carries the servicing fleet.
    expect(header).toContain('Vendor');
    expect(dataRow[header.indexOf('Vendor')]).toBe('Prime Fleet');
    // Approval-trail values are present in the Excel row.
    expect(dataRow[header.indexOf('ASM Approved By')]).toBe('Asha ASM');
    expect(dataRow[header.indexOf('HO Approval By')]).toBe('Hari HO');
  });

  it('with no origin, the photo hyperlink target DEGRADES to the relative backend view-path', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValueOnce([sampleSite()]).mockResolvedValue([]);

    const buf = await streamToBuffer(service.outletExecutionXlsxStream(admin(), {}));
    const wb = XLSX.read(buf, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const aoa = XLSX.utils.sheet_to_json<string[]>(ws, { header: 1 });
    const imageCol = aoa[0].indexOf('Element 1 Recce Image');
    const addr = XLSX.utils.encode_cell({ r: 1, c: imageCol });
    expect((ws[addr] as XLSX.CellObject).l?.Target).toBe('/v1/media/view?key=r1');
  });

  it('with a valid origin, the photo hyperlink target is ABSOLUTE on the app origin + /api surface', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValueOnce([sampleSite()]).mockResolvedValue([]);

    const buf = await streamToBuffer(
      service.outletExecutionXlsxStream(admin(), { origin: 'https://app.kwality.in' }),
    );
    const wb = XLSX.read(buf, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const aoa = XLSX.utils.sheet_to_json<string[]>(ws, { header: 1 });
    const imageCol = aoa[0].indexOf('Element 1 Recce Image');
    const addr = XLSX.utils.encode_cell({ r: 1, c: imageCol });
    expect((ws[addr] as XLSX.CellObject).l?.Target).toBe('https://app.kwality.in/api/media/view?key=r1');
  });

  it('an INVALID origin (e.g. carrying a path) falls back to the relative view-path (never a bad absolute URL)', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValueOnce([sampleSite()]).mockResolvedValue([]);

    const buf = await streamToBuffer(
      service.outletExecutionXlsxStream(admin(), { origin: 'https://evil.test/phish' }),
    );
    const wb = XLSX.read(buf, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const aoa = XLSX.utils.sheet_to_json<string[]>(ws, { header: 1 });
    const imageCol = aoa[0].indexOf('Element 1 Recce Image');
    const addr = XLSX.utils.encode_cell({ r: 1, c: imageCol });
    expect((ws[addr] as XLSX.CellObject).l?.Target).toBe('/v1/media/view?key=r1');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// VENDOR_HO fleet isolation — the SECURITY-CRITICAL scope: a vendor sees ONLY their own
// fleet across the report JSON, the .xlsx stream AND the .pptx deck; an injected foreign
// `?vendorId` is ignored; a vendor with no vendorId is fail-closed on all three; an admin
// stays tenant-wide. Modeled on analytics.resolveScope's confinement.
// ─────────────────────────────────────────────────────────────────────────────
describe('ReportsService — VENDOR_HO fleet confinement (isolation)', () => {
  // ── JSON (outletExecution) ──────────────────────────────────────────────────
  it('JSON: a VENDOR_HO is pinned to their OWN vendorId (+ tenant), never a sibling fleet', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValue([sampleSite()]);
    fns.site.count.mockResolvedValue(1);

    await service.outletExecution(vendor(), {});
    const where = fns.site.findMany.mock.calls[0][0].where;
    expect(where.clientId).toBe('c1'); // still tenant-scoped
    expect(where.vendorId).toBe('vend1'); // AND fleet-confined
  });

  it('JSON: an injected foreign `?vendorId` from a VENDOR_HO is IGNORED (pinned to their own)', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValue([]);
    fns.site.count.mockResolvedValue(0);

    await service.outletExecution(vendor(), { vendorId: 'ATTACKER_FLEET' });
    const where = fns.site.findMany.mock.calls[0][0].where;
    expect(where.vendorId).toBe('vend1'); // their own, NOT the injected one
  });

  it('JSON: a VENDOR_HO with NO vendorId is FAIL-CLOSED (403, no query)', async () => {
    const { service, fns } = makeService();
    await expect(service.outletExecution(vendor({ vendorId: undefined }), {})).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(fns.site.findMany).not.toHaveBeenCalled();
  });

  // ── .xlsx stream (outletExecutionXlsxStream) ────────────────────────────────
  it('xlsx: EVERY streamed batch query carries the vendor fleet pin', async () => {
    const { service, fns } = makeService();
    // Two batches worth of calls then exhausted — assert the pin on each cursor batch.
    fns.site.findMany.mockResolvedValueOnce([sampleSite()]).mockResolvedValue([]);

    await streamToBuffer(service.outletExecutionXlsxStream(vendor(), {}));
    expect(fns.site.findMany.mock.calls.length).toBeGreaterThan(0);
    for (const call of fns.site.findMany.mock.calls) {
      expect(call[0].where.vendorId).toBe('vend1');
      expect(call[0].where.clientId).toBe('c1');
    }
  });

  it('xlsx: an injected foreign `?vendorId` is IGNORED for a VENDOR_HO', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValueOnce([sampleSite()]).mockResolvedValue([]);
    await streamToBuffer(service.outletExecutionXlsxStream(vendor(), { vendorId: 'ATTACKER_FLEET' }));
    for (const call of fns.site.findMany.mock.calls) {
      expect(call[0].where.vendorId).toBe('vend1');
    }
  });

  it('xlsx: opts.siteIds NARROWS the query to those exact site ids (`id in`), ANDed with the scope', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValueOnce([sampleSite()]).mockResolvedValue([]);
    // Used by the analytics drill-down export to confine the full report to the drilled outlets by id.
    await streamToBuffer(service.outletExecutionXlsxStream(admin(), {}, { siteIds: new Set(['s1', 's2']) }));
    const where = fns.site.findMany.mock.calls[0][0].where;
    expect(where.id).toEqual({ in: ['s1', 's2'] });
    expect(where.clientId).toBe('c1'); // still tenant-scoped
  });

  it('xlsx: an EMPTY opts.siteIds yields `id in []` → zero rows (never "export everything")', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValue([]);
    await streamToBuffer(service.outletExecutionXlsxStream(admin(), {}, { siteIds: new Set() }));
    expect(fns.site.findMany.mock.calls[0][0].where.id).toEqual({ in: [] });
  });

  it('xlsx: a VENDOR_HO with NO vendorId is FAIL-CLOSED (the stream builder throws 403 before any row)', () => {
    const { service, fns } = makeService();
    // The `where` is built synchronously when the stream is constructed, so the 403 fires here.
    expect(() => service.outletExecutionXlsxStream(vendor({ vendorId: undefined }), {})).toThrow(
      ForbiddenException,
    );
    expect(fns.site.findMany).not.toHaveBeenCalled();
  });

  // ── .pptx deck (buildRecceDeck) ─────────────────────────────────────────────
  it('pptx: the deck Site query carries the vendor fleet pin (can’t export a sibling fleet by code)', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValue([pptxSite()]);
    await service.buildRecceDeck(vendor(), 'A8');
    const where = fns.site.findMany.mock.calls[0][0].where;
    expect(where.clientId).toBe('c1');
    expect(where.vendorId).toBe('vend1');
    // Codes resolve via the exact tenant-pinned lower() match; the fleet pin is AND-ed on by id.
    expect(fns.$queryRaw.mock.calls[0][0].values).toEqual(['c1', 'A8']);
    expect(where.id).toEqual({ in: [] });
  });

  it('pptx: a VENDOR_HO with NO vendorId is FAIL-CLOSED (403, no query)', async () => {
    const { service, fns } = makeService();
    await expect(service.buildRecceDeck(vendor({ vendorId: undefined }), 'A8')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(fns.site.findMany).not.toHaveBeenCalled();
    expect(fns.$queryRaw).not.toHaveBeenCalled(); // fail-closed BEFORE any Outlet-ID lookup
  });

  // ── Admin unchanged ─────────────────────────────────────────────────────────
  it('CLIENT_ADMIN is NOT fleet-pinned — stays tenant-wide, and its `?vendorId` narrows as before', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValue([sampleSite()]);
    fns.site.count.mockResolvedValue(1);

    // No vendorId → tenant-wide, no vendor pin at all.
    await service.outletExecution(admin(), {});
    expect(fns.site.findMany.mock.calls[0][0].where.vendorId).toBeUndefined();

    // With ?vendorId → admin narrowing (honored, unlike a vendor's ignored filter).
    await service.outletExecution(admin(), { vendorId: 'v9' });
    expect(fns.site.findMany.mock.calls[1][0].where.vendorId).toBe('v9');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Recce Report PowerPoint export — validation + per-outlet slide generation
//
// JEST NOTE: pptxgenjs's `write()` media encoder does `await import('node:fs')` per embedded image,
// which throws under the CommonJS Jest VM (the ESM-under-Jest hazard `media/watermark.util` documents).
// So the structural assertions below inspect the BUILT deck object (`buildRecceDeck`, import-safe),
// and the `write()`→Buffer path is only exercised for an IMAGE-FREE deck (where the encoder's
// fire-and-forget import never awaits). A full write WITH embedded images is covered by the standalone
// node smoke (`scripts/pptx-boot-smoke.mjs`), which runs under real Node.
// ─────────────────────────────────────────────────────────────────────────────

/** The in-memory objects pptxgenjs stored on a slide (images are `_type:'image'`; a rect box is a
 *  shape: `_type:'text'` with a `shape` name and `text:null`; header/caption are text objects). */
const slideObjects = (slide: unknown): any[] => (slide as any)._slideObjects ?? [];
const hasImage = (slide: unknown): boolean => slideObjects(slide).some((o) => o._type === 'image');
// A stroked BOX is a shape (`shape:'rect'`, `text:null`); text boxes ALSO default to `shape:'rect'`
// but carry a `text` array, so the `text == null` check isolates the real element-placement box.
const hasRectBox = (slide: unknown): boolean =>
  slideObjects(slide).some((o) => o.shape === 'rect' && o.text == null);
// A freehand path renders as a custom-geometry polyline (`shape:'custGeom'` with a `points` array).
const rectBoxCount = (slide: unknown): number =>
  slideObjects(slide).filter((o) => o.shape === 'rect' && o.text == null).length;
const polylineShapes = (slide: unknown): any[] =>
  slideObjects(slide).filter((o) => o.shape === 'custGeom' && Array.isArray(o.options?.points));
const slideText = (slide: unknown): string =>
  slideObjects(slide)
    .filter((o) => o._type === 'text' && o.text)
    .map((o) => (Array.isArray(o.text) ? o.text.map((t: any) => t.text).join('') : String(o.text)))
    .join(' | ');

const pptxSite = (over: Partial<RepSite> = {}): RepSite => ({
  id: 'siteA', code: 'A8', name: 'Kalyan Mega Mart',
  town: 'Kalyan', state: 'MH', rsCode: 'WB2.09', rsName: 'Das', channel: 'GT',
  vendor: { name: 'Prime Fleet' },
  recces: [
    {
      id: 'recA', recceMode: 'APP', status: 'APPROVED', hoReviewStatus: 'APPROVED',
      capturedAt: new Date('2026-08-28T02:30:00Z'), receivedAt: new Date('2026-08-28T02:30:00Z'),
      captureLat: 19.24, captureLng: 73.13,
      reviewedAt: null, hoReviewedAt: null,
      submittedBy: { promoterCode: 'P100' }, approvedBy: null, hoReviewedBy: null,
      posms: [
        {
          id: 'rp1', slotNo: 1, posmType: { name: 'Standard Board' },
          dimensions: { width: 24, height: 12, unit: 'in' },
          photo: { key: 'r1', geo: { lat: 19.2401, lng: 73.1301 } },
          markup: { version: 1, shapes: [{ type: 'rect', x: 0.1, y: 0.2, w: 0.3, h: 0.25 }] },
        },
      ],
    } as RepRecce,
  ],
  ...over,
});

/** `n` distinct outlet codes A1..An, comma-joined (the `outletCodes` query shape). */
const codesCsv = (n: number): string => Array.from({ length: n }, (_, i) => `A${i + 1}`).join(',');

describe('ReportsService.outletExecutionPptx (validation)', () => {
  it('caps a PPT export at 20 outlets (owner decision 2026-11-07)', () => {
    expect(PPTX_MAX_OUTLETS).toBe(20);
  });

  it('400s with the owner message when 0 outlet codes are given', async () => {
    const { service } = makeService();
    await expect(service.outletExecutionPptx(admin(), '')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.outletExecutionPptx(admin(), undefined)).rejects.toThrow('Select 1–20 outlets for a PPT export.');
  });

  it('400s when 21 distinct outlet codes are given', async () => {
    const { service } = makeService();
    const p = service.outletExecutionPptx(admin(), codesCsv(21));
    await expect(p).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.outletExecutionPptx(admin(), codesCsv(21))).rejects.toThrow(
      'Select 1–20 outlets for a PPT export.',
    );
  });

  it('accepts 1–20 codes (de-duped) and does not 400', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValue([]);
    // Duplicate collapses to one distinct code → still valid; the Site query is keyed by the de-duped set.
    await expect(service.buildRecceDeck(admin(), 'A8, A8')).resolves.toBeDefined();
    expect(fns.$queryRaw.mock.calls[0][0].values).toEqual(['c1', 'A8']);
    await expect(service.buildRecceDeck(admin(), 'A1,A2,A3')).resolves.toBeDefined();
    // Exactly 20 distinct codes is the inclusive upper bound.
    await expect(service.buildRecceDeck(admin(), codesCsv(20))).resolves.toBeDefined();
    expect(fns.$queryRaw.mock.calls[2][0].values).toHaveLength(21); // clientId + 20 codes
    // 21 codes that de-dupe down to 20 distinct are still accepted.
    await expect(service.buildRecceDeck(admin(), `${codesCsv(20)},A1`)).resolves.toBeDefined();
  });

  it('Outlet IDs are case-insensitive: "a8" / " A8 " resolve the stored "A8" → ONE slide (case-variants de-dupe)', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValue([pptxSite()]);
    const deck: any = await service.buildRecceDeck(admin(), 'a8, A8 ');
    expect(fns.$queryRaw.mock.calls[0][0].values).toEqual(['c1', 'a8']);
    expect(deck.slides).toHaveLength(1);
  });
});

describe('ReportsService.buildRecceDeck (20-outlet cap + JPEG quality)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('builds one slide per outlet for a full 20-outlet selection', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValue(
      Array.from({ length: 20 }, (_, i) => pptxSite({ id: `s${i + 1}`, code: `A${i + 1}`, name: `Outlet ${i + 1}` })),
    );
    const deck: any = await service.buildRecceDeck(admin(), codesCsv(20));
    expect(deck.slides).toHaveLength(20);
    // Slides follow the caller's requested code order.
    expect(slideText(deck.slides[0])).toContain('Outlet 1');
    expect(slideText(deck.slides[19])).toContain('Outlet 20');
  });

  it('platform-wide GIFSY read: 20 codes each matching 2 tenants still yields at most 20 slides', async () => {
    const { service, fns } = makeService();
    // Site.code is unique only per tenant, so an un-assumed GIFSY read can match each code twice.
    const sites: RepSite[] = [];
    for (let i = 1; i <= 20; i++) {
      sites.push(pptxSite({ id: `t1-s${i}`, code: `A${i}`, name: `T1 Outlet ${i}` }));
      sites.push(pptxSite({ id: `t2-s${i}`, code: `A${i}`, name: `T2 Outlet ${i}` }));
    }
    fns.site.findMany.mockResolvedValue(sites);
    const deck: any = await service.buildRecceDeck(
      admin({ role: 'GIFSY_ADMIN', clientId: undefined as never }),
      codesCsv(20),
    );
    expect(fns.site.findMany.mock.calls[0][0].where.clientId).toBeUndefined();
    expect(deck.slides).toHaveLength(20);
    // Deterministic order: requested code first, both tenants' A1 before A2, … → cut at slide 20 (A10).
    expect(slideText(deck.slides[0])).toContain('T1 Outlet 1');
    expect(slideText(deck.slides[1])).toContain('T2 Outlet 1');
    expect(slideText(deck.slides[19])).toContain('T2 Outlet 10');
  });

  it('re-encodes each embedded photo as JPEG at quality 75 (not jimp’s default 100)', async () => {
    const getBuffer = jest.spyOn(Jimp.prototype as any, 'getBuffer');
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValue([pptxSite()]);
    const deck: any = await service.buildRecceDeck(admin(), 'A8');
    expect(hasImage(deck.slides[0])).toBe(true);
    expect(PPTX_JPEG_QUALITY).toBe(75);
    expect(getBuffer).toHaveBeenCalledWith('image/jpeg', { quality: 75 });
    expect(getBuffer.mock.calls.every((c) => (c[1] as any)?.quality === 75)).toBe(true);
  });
});

describe('ReportsService.buildRecceDeck (slides)', () => {
  it('produces one slide per requested outlet, embeds each recce photo + draws the markup box, tenant-scoped', async () => {
    const { service, fns, viewMedia } = makeService();
    fns.site.findMany.mockResolvedValue([
      pptxSite({ id: 's1', code: 'A1', name: 'Alpha' }),
      pptxSite({ id: 's2', code: 'A2', name: 'Beta' }),
    ]);

    const deck: any = await service.buildRecceDeck(admin(), 'A1,A2');
    expect(deck.slides).toHaveLength(2);
    // Each slide embeds the decoded photo AND strokes the element-placement box from the markup rect.
    expect(hasImage(deck.slides[0])).toBe(true);
    expect(hasRectBox(deck.slides[0])).toBe(true);
    expect(slideText(deck.slides[0])).toContain('Alpha'); // header identity line

    // Tenant-scoped Site query by the requested codes.
    const where = fns.site.findMany.mock.calls[0][0].where;
    expect(where.clientId).toBe('c1');
    expect(fns.$queryRaw.mock.calls[0][0].values).toEqual(['c1', 'A1', 'A2']);
    expect(where.id).toEqual({ in: [] });

    // Photo bytes were read through the media service (NOT an HTTP call), keyed by the posm photo key.
    expect(viewMedia).toHaveBeenCalled();
    expect(viewMedia.mock.calls.every((c: any[]) => c[1] === 'r1')).toBe(true);
  });

  it('renders a "No recce captured" slide (no image) for an outlet with no recce', async () => {
    const { service, fns, viewMedia } = makeService();
    fns.site.findMany.mockResolvedValue([pptxSite({ recces: [] })]);
    const deck: any = await service.buildRecceDeck(admin(), 'A8');
    expect(deck.slides).toHaveLength(1);
    expect(hasImage(deck.slides[0])).toBe(false);
    expect(slideText(deck.slides[0])).toContain('No recce captured');
    expect(viewMedia).not.toHaveBeenCalled(); // no photo to embed
  });

  it('degrades a slide to a caption (no image, no box) when the photo cannot be decoded', async () => {
    const { service, fns, viewMedia } = makeService();
    viewMedia.mockResolvedValue({ bytes: Buffer.from('not-an-image'), contentType: 'image/png', inline: true });
    fns.site.findMany.mockResolvedValue([pptxSite()]);
    const deck: any = await service.buildRecceDeck(admin(), 'A8');
    expect(deck.slides).toHaveLength(1);
    expect(hasImage(deck.slides[0])).toBe(false);
    expect(hasRectBox(deck.slides[0])).toBe(false); // box rides on the image; no image → no box
    expect(slideText(deck.slides[0])).toContain('image unavailable');
  });

  it('DECODE-BOMB guard: a photo whose header claims > 40 MP is never decoded → caption-only slide', async () => {
    const { service, fns, viewMedia } = makeService();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const bomb: Buffer = await (new Jimp({ width: 8, height: 8, color: 0x112233ff }) as any).getBuffer('image/png');
    bomb.writeUInt32BE(20000, 16); // IHDR width
    bomb.writeUInt32BE(20000, 20); // IHDR height
    viewMedia.mockResolvedValue({ bytes: bomb, contentType: 'image/png', inline: true });
    fns.site.findMany.mockResolvedValue([pptxSite()]);
    const deck: any = await service.buildRecceDeck(admin(), 'A8');
    expect(hasImage(deck.slides[0])).toBe(false);
    expect(slideText(deck.slides[0])).toContain('image unavailable');
  });

  it('un-assumed GIFSY_ADMIN is platform-wide (no clientId pin on the Site query)', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValue([pptxSite()]);
    await service.buildRecceDeck(admin({ role: 'GIFSY_ADMIN', clientId: undefined as never }), 'A8');
    const where = fns.site.findMany.mock.calls[0][0].where;
    expect(where.clientId).toBeUndefined();
  });
});

// NOTE: the actual `write()` → .pptx-zip path (incl. embedded-image media encoding) is NOT asserted
// here — pptxgenjs's media encoder `import()`s node built-ins, which the CommonJS Jest VM cannot run.
// It is covered end-to-end by the standalone node smoke (`scripts/pptx-boot-smoke.mjs`) under real Node.

// ─────────────────────────────────────────────────────────────────────────────
// INSTALLED VARIANT (Phase C) — mode param on JSON / .xlsx / .pptx
// ─────────────────────────────────────────────────────────────────────────────

/** A site whose app recce has an installation + a slot-1 install photo (slot-2 element not installed). */
const installedSampleSite = (): RepSite => ({
  ...sampleSite(),
  recces: [
    {
      ...sampleRecce(),
      installation: {
        status: 'AUDIT_APPROVED',
        capturedAt: new Date('2026-09-02T04:00:00Z'), receivedAt: new Date('2026-09-02T04:00:00Z'),
        submittedBy: { promoterCode: 'INST9' }, auditedBy: { name: 'Auditor A' }, auditedAt: new Date('2026-09-03T04:00:00Z'),
        isDirect: false,
      },
      posms: [
        {
          id: 'rp1', slotNo: 1, posmType: { name: 'Standard Board', measurement: 'DIMENSION' }, dimensions: { width: 24, height: 12, unit: 'in' },
          photo: { key: 'r1', geo: { lat: 19.2401, lng: 73.1301 } },
          markup: { version: 1, shapes: [{ type: 'rect', x: 0.1, y: 0.2, w: 0.3, h: 0.25 }] },
          installPosm: { id: 'ip1', photo: { key: 'i1', geo: { lat: 19.2402, lng: 73.1302 } }, geoFenceOk: true, distanceFromRecce: 3.2 },
        },
      ],
    } as RepRecce,
  ],
});

describe('ReportsService.outletExecution (installation columns in the full layout)', () => {
  it('populates the installation + audit cells from the recce installation, filtering to installed recces in installed mode', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValue([installedSampleSite()]);
    fns.site.count.mockResolvedValue(1);

    const res = await service.outletExecution(admin(), { mode: 'installed' });
    // Same 59-column contract regardless of mode.
    expect(res.columns).toBe(CURATED_COLUMNS);

    // Installed mode restricts to outlets with an installed recce; the single full include loads the
    // installation (with HO reviewer) + the per-element install posms.
    const call = fns.site.findMany.mock.calls[0][0];
    expect(call.where.recces).toEqual({ some: { installation: { isNot: null } } });
    expect(call.include.recces.include.installation).toBeDefined();
    expect(call.include.recces.include.installation.include.hoReviewedBy).toBeDefined();
    expect(call.include.recces.include.posms.include.installPosm).toBe(true);

    const { cells } = res.rows[0];
    expect(cells.installStatus).toEqual({ t: 'status', v: 'Installed', tone: 'approved' });
    expect(cells.el1InstallImage).toEqual({ t: 'photo', key: 'i1', viewPath: '/v1/media/view?key=i1', lat: 19.2402, lng: 73.1302 });
    expect(cells.el1InstallId).toEqual({ t: 'text', v: 'ip1' });
    expect(cells.el1InstallVar).toEqual({ t: 'text', v: '3.2 m' });
    expect(cells.auditStatus).toEqual({ t: 'status', v: 'Audit Completed', tone: 'approved' });
    expect(cells.auditApprovalBy).toEqual({ t: 'text', v: 'Auditor A' });
    expect(cells.directInstall).toEqual({ t: 'text', v: 'No' });
  });

  it('an auditor-rejected-then-HO-approved install fills the Install HO columns and the Remarks reason', async () => {
    const { service, fns } = makeService();
    const site = installedSampleSite();
    site.recces[0].installation = {
      status: 'AUDIT_REJECTED',
      capturedAt: new Date('2026-09-02T04:00:00Z'), receivedAt: new Date('2026-09-02T04:00:00Z'),
      submittedBy: { promoterCode: 'INST9' }, auditedBy: { name: 'Auditor A' }, auditedAt: new Date('2026-09-03T04:00:00Z'),
      rejectionReasonCode: 'WRONG_POSM',
      hoReviewStatus: 'APPROVED', hoReviewedBy: { name: 'Hari HO' }, hoReviewedAt: new Date('2026-09-04T04:00:00Z'),
    };
    fns.site.findMany.mockResolvedValue([site]);
    fns.site.count.mockResolvedValue(1);

    const res = await service.outletExecution(admin(), { mode: 'installed' });
    const { cells } = res.rows[0];
    // The raw audit outcome is kept (separate audit + HO columns) but marked overruled, never a red chip
    // on a row the Audited tile counts (owner rule 2026-11-15).
    expect(cells.auditStatus).toEqual({ t: 'status', v: 'Rejected (overruled by HO)', tone: 'neutral' });
    expect(cells.installHoApprovalBy).toEqual({ t: 'text', v: 'Hari HO' });
    expect(cells.remarks).toEqual({ t: 'text', v: 'Audit (overruled by HO): Wrong POSM' });
  });

  it('recce mode: no install filter on the where, but the single full include still loads the install relations', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValue([sampleSite()]);
    await service.outletExecution(admin(), {});
    const call = fns.site.findMany.mock.calls[0][0];
    expect(call.where.recces).toBeUndefined();
    // The report is always the full layout now → one include loads the installation + install posms
    // in BOTH modes (install columns are blank when the recce has no installation).
    expect(call.include.recces.include.installation.include).toBeDefined();
    expect(call.include.recces.include.posms.include.installPosm).toBe(true);
  });
});

describe('ListOutletReportDto.mode validation', () => {
  const errs = (mode: unknown) => validate(plainToInstance(ListOutletReportDto, { mode }));
  it.each(['all', 'recce', 'installed'])('accepts %s', async (m) => {
    expect(await errs(m)).toHaveLength(0);
  });
  it('accepts an omitted mode (→ all in the service)', async () => {
    expect(await validate(plainToInstance(ListOutletReportDto, {}))).toHaveLength(0);
  });
  it('rejects an unknown mode (400, never silently widened)', async () => {
    const e = await errs('everything');
    expect(e).toHaveLength(1);
    expect(e[0].property).toBe('mode');
  });
});

describe('ReportsService.outletExecution — All | Recce | Installed toggle (Site where + total)', () => {
  const noRecceSite = (): RepSite => ({ ...sampleSite(), id: 'siteN', code: 'N1', recces: [] });
  const scoped = { siteCode: 'A8', town: 'Kalyan', region: 'West', state: 'MH', vendorId: 'v9' };

  it.each([
    ['omitted (→ all)', undefined, undefined],
    ['all', 'all', undefined],
    ['recce', 'recce', { some: {} }],
    ['installed', 'installed', { some: { installation: { isNot: null } } }],
  ] as const)('mode %s: the SAME narrowing on findMany + count, every scope filter kept', async (_l, mode, recces) => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValue([]);
    fns.site.count.mockResolvedValue(0);
    await service.outletExecution(admin(), { ...scoped, ...(mode ? { mode } : {}) });
    const where = fns.site.findMany.mock.calls[0][0].where;
    expect(where.recces).toEqual(recces);
    // The paging COUNT uses the identical where → `total` / "N outlets" / page count match the mode.
    expect(fns.site.count.mock.calls[0][0].where).toEqual(where);
    expect(where.clientId).toBe('c1');
    expect(where.code).toEqual({ contains: 'A8', mode: 'insensitive' });
    expect(where.town).toEqual({ contains: 'Kalyan', mode: 'insensitive' });
    expect(where.region).toEqual({ contains: 'West', mode: 'insensitive' });
    expect(where.state).toEqual({ contains: 'MH', mode: 'insensitive' });
    expect(where.vendorId).toBe('v9');
  });

  it('a VENDOR_HO stays fleet-pinned in every mode (an injected vendorId is ignored)', async () => {
    for (const mode of ['all', 'recce', 'installed'] as const) {
      const { service, fns } = makeService();
      fns.site.findMany.mockResolvedValue([]);
      fns.site.count.mockResolvedValue(0);
      await service.outletExecution(vendor(), { mode, vendorId: 'ATTACKER_FLEET', siteCode: 'Provisional' });
      const where = fns.site.findMany.mock.calls[0][0].where;
      expect(where.vendorId).toBe('vend1');
      expect(where.clientId).toBe('c1');
      expect(where.code).toEqual({ startsWith: 'MAN-' });
    }
  });

  it('total is the narrowed outlet count; all → "Not started" row kept, recce → no "Not started" row', async () => {
    const all = makeService();
    all.fns.site.findMany.mockResolvedValue([sampleSite(), noRecceSite()]);
    all.fns.site.count.mockResolvedValue(2);
    const resAll = await all.service.outletExecution(admin(), { mode: 'all' });
    expect(resAll.total).toBe(2);
    expect(resAll.rows.map((r) => r.id)).toEqual(['recA', 'site-siteN']);

    // Defence in depth: even if a no-recce site slipped through, `recce` mode emits no row for it.
    const rec = makeService();
    rec.fns.site.findMany.mockResolvedValue([sampleSite(), noRecceSite()]);
    rec.fns.site.count.mockResolvedValue(1);
    const resRecce = await rec.service.outletExecution(admin(), { mode: 'recce' });
    expect(resRecce.total).toBe(1);
    expect(resRecce.rows.map((r) => r.id)).toEqual(['recA']);
  });

  it('xlsx: the mode narrowing + siteIds/onlyRecceIds record-strict opts all AND together', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValueOnce([sampleSite(), noRecceSite()]).mockResolvedValue([]);
    const buf = await streamToBuffer(
      service.outletExecutionXlsxStream(admin(), { mode: 'all' }, { siteIds: new Set(['siteA', 'siteN']) }),
    );
    const where = fns.site.findMany.mock.calls[0][0].where;
    expect(where.id).toEqual({ in: ['siteA', 'siteN'] });
    expect(where.recces).toBeUndefined();
    const wb = XLSX.read(buf, { type: 'buffer' });
    expect(wb.SheetNames[0]).toBe('Recce Report');
    // all + no record filter → the recce row AND the no-recce outlet's "Not started" row.
    expect(XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1 })).toHaveLength(3);
  });

  it('xlsx sheet name per mode: all/recce → "Recce Report", installed → "Installation Report"', async () => {
    for (const [mode, sheet] of [['all', 'Recce Report'], ['recce', 'Recce Report'], ['installed', 'Installation Report']] as const) {
      const { service, fns } = makeService();
      fns.site.findMany.mockResolvedValue([]);
      const wb = XLSX.read(await streamToBuffer(service.outletExecutionXlsxStream(admin(), { mode })), { type: 'buffer' });
      expect(wb.SheetNames[0]).toBe(sheet);
      if (mode === 'recce') expect(fns.site.findMany.mock.calls[0][0].where.recces).toEqual({ some: {} });
    }
  });
});

describe('Recce Report click-to-sort (outlet-level columns, server-side)', () => {
  const expected: Record<string, (d: 'asc' | 'desc') => unknown> = {
    region: (sort) => ({ region: { sort, nulls: 'last' } }),
    state: (sort) => ({ state: { sort, nulls: 'last' } }),
    cluster: (sort) => ({ cluster: { sort, nulls: 'last' } }),
    asmId: (sort) => ({ asmIdCode: { sort, nulls: 'last' } }),
    rsCode: (sort) => ({ rsCode: { sort, nulls: 'last' } }),
    rsName: (sort) => ({ rsName: { sort, nulls: 'last' } }),
    outletCode: (sort) => ({ code: sort }),
    outletName: (sort) => ({ name: sort }),
    beatName: (sort) => ({ beatName: { sort, nulls: 'last' } }),
    outletStatus: (sort) => ({ status: sort }),
    address: (sort) => ({ address: { sort, nulls: 'last' } }),
    pincode: (sort) => ({ pincode: { sort, nulls: 'last' } }),
    outletUploadDate: (sort) => ({ createdAt: sort }),
    vendor: (sort) => ({ vendor: { name: sort } }),
  };

  it('the whitelist covers exactly the sortable keys, each a real report column', () => {
    expect([...REPORT_SORT_KEYS].sort()).toEqual(Object.keys(expected).sort());
    const colKeys = CURATED_COLUMNS.map((c) => c.key);
    for (const k of REPORT_SORT_KEYS) expect(colKeys).toContain(k);
  });

  it.each(Object.keys(expected).flatMap((k) => [[k, 'asc'], [k, 'desc']] as const))(
    'sortBy=%s %s → mapped Site orderBy + id tiebreaker on the list query',
    async (key, dir) => {
      const { service, fns } = makeService();
      await service.outletExecution(admin(), { sortBy: key as never, sortDir: dir });
      expect(fns.site.findMany.mock.calls[0][0].orderBy).toEqual([expected[key](dir), { id: 'asc' }]);
    },
  );

  it('no sortBy → the default order EXACTLY (code asc, id asc); sortDir alone is ignored', async () => {
    const { service, fns } = makeService();
    await service.outletExecution(admin(), {});
    await service.outletExecution(admin(), { sortDir: 'desc' });
    expect(fns.site.findMany.mock.calls[0][0].orderBy).toEqual([{ code: 'asc' }, { id: 'asc' }]);
    expect(fns.site.findMany.mock.calls[1][0].orderBy).toEqual([{ code: 'asc' }, { id: 'asc' }]);
  });

  it('sortBy without sortDir defaults to asc; the id tiebreaker is ALWAYS last', () => {
    expect(outletReportOrderBy('region', undefined)).toEqual([{ region: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }]);
    for (const k of REPORT_SORT_KEYS) {
      const ob = outletReportOrderBy(k, 'desc');
      expect(ob[ob.length - 1]).toEqual({ id: 'asc' });
    }
    // Defence in depth: an unmapped key (should never pass the DTO) falls back to the default.
    expect(outletReportOrderBy('constructor', 'desc')).toEqual([{ code: 'asc' }, { id: 'asc' }]);
    expect(outletReportOrderBy('recceStatus', 'asc')).toEqual([{ code: 'asc' }, { id: 'asc' }]);
  });

  it('DTO: accepts every sortable key + asc/desc; rejects a non-outlet column, raw field and bad dir', async () => {
    const errs = (o: object) => validate(plainToInstance(ListOutletReportDto, o));
    for (const k of REPORT_SORT_KEYS) expect(await errs({ sortBy: k, sortDir: 'desc' })).toHaveLength(0);
    for (const bad of ['recceStatus', 'code', 'createdAt', 'id', 'vendor.name', '__proto__']) {
      const e = await errs({ sortBy: bad });
      expect(e).toHaveLength(1);
      expect(e[0].property).toBe('sortBy');
    }
    const d = await errs({ sortBy: 'region', sortDir: 'up' });
    expect(d).toHaveLength(1);
    expect(d[0].property).toBe('sortDir');
  });

  it('xlsx DEFAULT order is unchanged: id cursor over code asc, id asc', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValueOnce([sampleSite()]).mockResolvedValue([]);
    await streamToBuffer(service.outletExecutionXlsxStream(admin(), {}));
    const call = fns.site.findMany.mock.calls[0][0];
    expect(call.orderBy).toEqual([{ code: 'asc' }, { id: 'asc' }]);
    expect(call.take).toBe(1000);
  });

  it('xlsx with a sort: ordered id snapshot (same where + orderBy) then batches re-ordered to the snapshot', async () => {
    const { service, fns } = makeService();
    const s = (id: string, code: string): RepSite => ({ ...sampleSite(), id, code, recces: [] });
    // 1) the id snapshot in sort order (region desc ⇒ s3, s1, s2), 2) the batch load in DB order.
    fns.site.findMany
      .mockResolvedValueOnce([{ id: 's3' }, { id: 's1' }, { id: 's2' }])
      .mockResolvedValueOnce([s('s1', 'C1'), s('s2', 'C2'), s('s3', 'C3')])
      .mockResolvedValue([]);
    const buf = await streamToBuffer(
      service.outletExecutionXlsxStream(admin(), { sortBy: 'region', sortDir: 'desc', region: 'We' }),
    );
    const [snap, batch] = fns.site.findMany.mock.calls.map((c: any[]) => c[0]);
    expect(snap.orderBy).toEqual([{ region: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }]);
    expect(snap.select).toEqual({ id: true });
    expect(snap.where.region).toEqual({ contains: 'We', mode: 'insensitive' });
    expect(snap.where.clientId).toBe('c1');
    // The batch keeps the full scope AND narrows to the slice.
    expect(batch.where.AND[0]).toBe(snap.where);
    expect(batch.where.AND[1]).toEqual({ id: { in: ['s3', 's1', 's2'] } });
    expect(fns.site.findMany).toHaveBeenCalledTimes(2); // 3 ids < one batch → no extra round-trip
    const aoa = XLSX.utils.sheet_to_json<string[]>(XLSX.read(buf, { type: 'buffer' }).Sheets['Recce Report'], { header: 1 });
    const codeCol = aoa[0].indexOf('Outlet Code');
    expect(aoa.slice(1).map((r) => r[codeCol])).toEqual(['C3', 'C1', 'C2']);
  });

  it('xlsx sorted by pincode (snapshot path): nulls-last orderBy and the Beat/Address/Pincode cells are filled', async () => {
    const { service, fns } = makeService();
    const s = (id: string, pincode: string | null): RepSite => ({ ...sampleSite(), id, code: id, pincode, recces: [] });
    fns.site.findMany
      .mockResolvedValueOnce([{ id: 'p2' }, { id: 'p1' }, { id: 'pn' }])
      .mockResolvedValueOnce([s('p1', '400001'), s('pn', null), s('p2', '560001')])
      .mockResolvedValue([]);
    const buf = await streamToBuffer(service.outletExecutionXlsxStream(admin(), { sortBy: 'pincode', sortDir: 'desc' }));
    expect(fns.site.findMany.mock.calls[0][0].orderBy).toEqual([{ pincode: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }]);
    const aoa = XLSX.utils.sheet_to_json<string[]>(
      XLSX.read(buf, { type: 'buffer' }).Sheets['Recce Report'], { header: 1, defval: '' },
    );
    const h = aoa[0];
    expect(aoa.slice(1).map((r) => r[h.indexOf('Pincode')])).toEqual(['560001', '400001', '']);
    expect(aoa.slice(1).every((r) => r[h.indexOf('Beat Name')] === 'Kalyan West Beat')).toBe(true);
    expect(aoa.slice(1).every((r) => r[h.indexOf('Address')] === '12 Station Rd, Kalyan')).toBe(true);
  });

  it('xlsx with a sort pages >1 batch without skipping or duplicating, and skips a vanished slice', async () => {
    const { service, fns } = makeService();
    const ids = Array.from({ length: 2500 }, (_, i) => `id${String(i).padStart(4, '0')}`);
    fns.site.findMany.mockImplementation(async (args: any) => {
      if (args.select) return ids.map((id) => ({ id }));
      const slice: string[] = args.where.AND[1].id.in;
      // The 2nd slice's outlets were all deleted mid-export → empty; must NOT end the stream.
      if (slice[0] === 'id1000') return [];
      return slice.map((id) => ({ ...sampleSite(), id, code: id, recces: [] }));
    });
    const buf = await streamToBuffer(service.outletExecutionXlsxStream(admin(), { sortBy: 'outletName' }));
    const aoa = XLSX.utils.sheet_to_json<string[]>(XLSX.read(buf, { type: 'buffer' }).Sheets['Recce Report'], { header: 1 });
    const codeCol = aoa[0].indexOf('Outlet Code');
    const codes = aoa.slice(1).map((r) => r[codeCol]);
    expect(codes).toEqual([...ids.slice(0, 1000), ...ids.slice(2000)]);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('xlsx DEFAULT order: a full 1,000-outlet batch with ZERO rows (onlyRecceIds) does not end the file early', async () => {
    const { service, fns } = makeService();
    const mk = (i: number): RepSite => ({
      ...sampleSite(),
      id: `s${String(i).padStart(4, '0')}`,
      code: `C${String(i).padStart(4, '0')}`,
      recces: [{ ...sampleRecce(), id: `rec${i}` }],
    });
    // Batch 1: 1,000 outlets none of whose recces are in onlyRecceIds → 0 rows; batch 2: 3 outlets, 2 match.
    const batch1 = Array.from({ length: 1000 }, (_, i) => mk(i));
    const batch2 = [mk(1000), mk(1001), mk(1002)];
    fns.site.findMany.mockResolvedValueOnce(batch1).mockResolvedValueOnce(batch2).mockResolvedValue([]);
    const buf = await streamToBuffer(
      service.outletExecutionXlsxStream(admin(), {}, { onlyRecceIds: new Set(['rec1000', 'rec1002']) }),
    );
    expect(fns.site.findMany).toHaveBeenCalledTimes(2);
    // The 2nd query continues the id cursor from the last outlet of batch 1.
    expect(fns.site.findMany.mock.calls[1][0].cursor).toEqual({ id: 's0999' });
    expect(fns.site.findMany.mock.calls[1][0].skip).toBe(1);
    const aoa = XLSX.utils.sheet_to_json<string[]>(XLSX.read(buf, { type: 'buffer' }).Sheets['Recce Report'], { header: 1 });
    const codeCol = aoa[0].indexOf('Outlet Code');
    expect(aoa.slice(1).map((r) => r[codeCol])).toEqual(['C1000', 'C1002']);
  });

  it('the drill-down siteIds narrowing still applies under a sort', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValue([]);
    await streamToBuffer(service.outletExecutionXlsxStream(admin(), { sortBy: 'vendor' }, { siteIds: new Set(['a']) }));
    expect(fns.site.findMany.mock.calls[0][0].where.id).toEqual({ in: ['a'] });
    expect(fns.site.findMany.mock.calls[0][0].orderBy).toEqual([{ vendor: { name: 'asc' } }, { id: 'asc' }]);
  });
});

describe('ReportsService.outletExecutionXlsxStream (installation columns)', () => {
  it('writes the installation columns and renders the install photo as a hyperlink', async () => {
    const { service, fns } = makeService();
    fns.site.findMany.mockResolvedValueOnce([installedSampleSite()]).mockResolvedValue([]);

    const buf = await streamToBuffer(service.outletExecutionXlsxStream(admin(), { mode: 'installed', origin: 'https://app.kwality.in' }));
    const wb = XLSX.read(buf, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const aoa = XLSX.utils.sheet_to_json<string[]>(ws, { header: 1 });
    const header = aoa[0];

    for (const label of ['Installation Status', 'Element 1 Installation ID', 'Element 1 Install Image', 'Audit Status', 'Audit Approval By', 'Install HO Approval By', 'Direct Installation']) {
      expect(header).toContain(label);
    }
    const instImgCol = header.indexOf('Element 1 Install Image');
    const addr = XLSX.utils.encode_cell({ r: 1, c: instImgCol });
    expect((ws[addr] as XLSX.CellObject).l?.Target).toBe('https://app.kwality.in/api/media/view?key=i1');
    expect(aoa[1][header.indexOf('Audit Approval By')]).toBe('Auditor A');
  });
});

describe('ReportsService.buildRecceDeck (installed before/after slides)', () => {
  it('embeds BOTH the recce (left) and install (right) photos and draws the markup box only on the recce side', async () => {
    const { service, fns, viewMedia } = makeService();
    fns.site.findMany.mockResolvedValue([installedSampleSite()]);

    const deck: any = await service.buildRecceDeck(admin(), 'A8', 'installed');
    expect(deck.slides).toHaveLength(1);
    const slide = deck.slides[0];
    // Two embedded images (before + after) and exactly one markup box (recce side only).
    const images = slideObjects(slide).filter((o) => o._type === 'image');
    expect(images.length).toBe(2);
    expect(rectBoxCount(slide)).toBe(1);
    // Before/After captions present.
    expect(slideText(slide)).toContain('Before · Recce');
    expect(slideText(slide)).toContain('After · Installed');
    // Both the recce photo (r1) and install photo (i1) were read through the media service.
    const keys = viewMedia.mock.calls.map((c: any[]) => c[1]);
    expect(keys).toContain('r1');
    expect(keys).toContain('i1');

    // Installed include applied to the deck query too.
    expect(fns.site.findMany.mock.calls[0][0].include.recces.include.installation).toBeDefined();
  });

  it('shows an "Awaiting installation" placeholder (no 2nd image) when the element has no install photo', async () => {
    const { service, fns } = makeService();
    const site = installedSampleSite();
    (site.recces[0].posms[0] as any).installPosm = null; // recce present, not installed
    fns.site.findMany.mockResolvedValue([site]);

    const deck: any = await service.buildRecceDeck(admin(), 'A8', 'installed');
    const slide = deck.slides[0];
    const images = slideObjects(slide).filter((o) => o._type === 'image');
    expect(images.length).toBe(1); // only the recce photo
    expect(slideText(slide)).toContain('Awaiting installation');
  });
});
