import { Injectable, Logger } from '@nestjs/common';
import { Prisma, Site, SiteStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { normalizeEmail } from '../common/password';
import { cuid } from '../common/cuid';
import { findSitesByOutletCodesBulk, outletCodeKey } from '../common/outlet-code';
import { isReservedOutletCode, RESERVED_PREFIX_MESSAGE } from '../common/provisional-code';
import {
  SITE_UPLOAD_HEADERS,
  SITE_UPLOAD_REQUIRED_HEADERS,
  SITE_ERROR_HEADERS,
  SITE_SUCCESS_HEADERS,
  SITE_DEACTIVATE_REQUIRED_HEADERS,
  SITE_DEACTIVATE_ERROR_HEADERS,
  SITE_DEACTIVATE_SUCCESS_HEADERS,
} from '../sites/sites.constants';
import { siteAuditSnapshot } from '../sites/site-snapshot';
import { readFirstSheet } from './xlsx-stream-reader';
import { buildReportXlsx } from './bulk-report';
import { BULK_CHUNK_ROWS, BULK_MAX_ROWS, BULK_TX_TIMEOUT_MS } from './bulk-jobs.constants';

/** What the job runner hands the engine. */
export interface BulkEngineInput {
  jobId: string;
  clientId: string;
  /** The uploading admin (JWT sub) — the audit actor. */
  actorId: string;
  fileName: string;
  buffer: Buffer;
  /** Rows read so far (called every ~1,000 rows; never awaited). */
  onProgress?: (rowsRead: number) => void;
}

/** What a save actually did — counts + the report describing it. */
export interface BulkOutcome {
  created: number;
  updated: number;
  skipped: number;
  errorCount: number;
  report: Buffer;
}

/**
 * The result of parse + validate. The top-level counts/report are the PLAN (what the file asks for;
 * the upload's plan `report` is built lazily, on first read — production only reads the final one).
 * `commit(persistReport)` performs the whole save in ONE all-or-nothing transaction, derives the FINAL
 * outcome from what the database actually did (e.g. an outlet deactivated by someone else between parse
 * and commit is reported "Already inactive", not "Deactivated"), calls `persistReport(outcome)` INSIDE
 * the transaction — so a committed save always has its report, and a failed report upload rolls the
 * save back — and returns it. A failure rolls back every row.
 */
export interface PreparedBulk extends BulkOutcome {
  totalRows: number;
  commit(persistReport?: (outcome: BulkOutcome) => Promise<void>): Promise<BulkOutcome>;
}

/** A validated upload row. Text fields are null when the source cell was blank. */
interface UploadRow {
  code: string;
  name: string;
  /** Existing outlet id (case-insensitive Outlet-ID match) → UPDATE; null → CREATE. */
  existingId: string | null;
  lat: string | null;
  lng: string | null;
  region: string | null;
  state: string | null;
  cluster: string | null;
  town: string | null;
  rsCode: string | null;
  rsName: string | null;
  asmIdCode: string | null;
  beatName: string | null;
  channel: string | null;
  address: string | null;
  pincode: string | null;
  vendorId: string | null;
  asmUserId: string | null;
  /** 'true'/'false' when the cell was filled; null when blank (CREATE → false, UPDATE → unchanged). */
  gsbAllowed: string | null;
  /** 'ACTIVE'/'INACTIVE' when filled; null when blank (CREATE → ACTIVE, UPDATE → unchanged). */
  status: string | null;
}

/** The outlet fields echoed on the success sheets, as saved. */
interface SavedOutletFields {
  beatName: string | null;
  address: string | null;
  pincode: string | null;
}

const ts = Prisma.sql`(now() AT TIME ZONE 'UTC')`; // TIMESTAMP(3) columns hold UTC wall time (as Prisma writes)

function chunks<T>(arr: T[], size = BULK_CHUNK_ROWS): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/**
 * Outlet bulk upload / bulk deactivate — the background-job engine (replaces the synchronous
 * SitesService.bulkUpload / bulkDeactivate; same validation, messages and report columns).
 *
 * PARSE: streamed (ExcelJS WorkbookReader), first sheet, blank rows skipped, stops at row 25,001.
 * RESOLVE: existing Outlet IDs / vendors / ASMs by ONE batched query each (no per-row lookups).
 * SAVE (commit): ONE interactive transaction with a raised timeout — new rows by a parameterised
 *   `INSERT … SELECT FROM unnest($arrays)` with app-generated cuids, existing rows by a set-based
 *   `UPDATE … FROM unnest($arrays)` where a NULL (= blank cell) keeps the stored value (COALESCE),
 *   plus the batch IMPORT audit — all-or-nothing.
 */
@Injectable()
export class SiteBulkEngine {
  private readonly logger = new Logger(SiteBulkEngine.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Phase logger — one line per phase with the step and cumulative time, so a slow/hung job is
   * diagnosable from Cloud Logging (the worker's stdout) without a debugger.
   */
  private phases(jobId: string, kind: 'upload' | 'deactivate') {
    const start = Date.now();
    let last = start;
    return (what: string) => {
      const now = Date.now();
      this.logger.log(`bulk job ${jobId} [${kind}] ${what} (+${now - last} ms, ${now - start} ms total)`);
      last = now;
    };
  }

  // ── Bulk upload ────────────────────────────────────────────────────────────────
  async prepareUpload(input: BulkEngineInput): Promise<PreparedBulk> {
    const { clientId } = input;
    const phase = this.phases(input.jobId, 'upload');
    const sheet = await readFirstSheet(input.buffer, {
      requiredHeaders: SITE_UPLOAD_REQUIRED_HEADERS,
      columns: SITE_UPLOAD_HEADERS,
      maxRows: BULK_MAX_ROWS,
      onProgress: input.onProgress,
      progressEvery: BULK_CHUNK_ROWS,
    });
    phase(`parsed ${sheet.dataRowCount} rows`);
    const get = (cells: Record<string, string>, key: string) => (cells[key] ?? '').trim();

    // Which codes already exist in the tenant (case-insensitive, trimmed)? A new outlet MUST carry
    // RS code + Beat; an existing code is an UPDATE (blank-preserve) keyed on the stored row's id, so
    // `k1` updates the stored `K1` and the stored code is never rewritten.
    const existing = await findSitesByOutletCodesBulk(
      this.prisma, sheet.rows.map((r) => get(r.cells, 'code')), clientId,
    );
    const existingByKey = new Map(existing.map((s) => [outletCodeKey(s.code), s.id]));

    // vendor_code → vendorId (exact code within the tenant), ONE query.
    const vendorCodes = [...new Set(sheet.rows.map((r) => get(r.cells, 'vendor_code')).filter(Boolean))];
    const vendors = vendorCodes.length
      ? await this.prisma.vendor.findMany({
        where: { clientId, code: { in: vendorCodes } }, select: { id: true, code: true },
      })
      : [];
    const vendorByCode = new Map(vendors.map((v) => [v.code, v.id]));

    // asm_email → user (normalized email, as stored), ONE query.
    const emails = [...new Set(
      sheet.rows.map((r) => get(r.cells, 'asm_email')).filter(Boolean).map(normalizeEmail),
    )];
    const users = emails.length
      ? await this.prisma.user.findMany({
        where: { clientId, email: { in: emails } }, select: { id: true, email: true, role: true },
      })
      : [];
    const userByEmail = new Map(users.map((u) => [u.email as string, u]));
    phase(`resolved ${existing.length} existing outlets, ${vendors.length} vendors, ${users.length} users`);

    const ok: UploadRow[] = [];
    const errorRows: unknown[][] = [];
    const seenCodes = new Set<string>(); // within-file de-dup (folded code)

    for (const { rowNumber, cells } of sheet.rows) {
      const code = get(cells, 'code');
      const name = get(cells, 'name');
      const latRaw = get(cells, 'lat');
      const lngRaw = get(cells, 'lng');
      const region = get(cells, 'region');
      const state = get(cells, 'state');
      const cluster = get(cells, 'cluster');
      const town = get(cells, 'town');
      const rsCode = get(cells, 'rs_code');
      const rsName = get(cells, 'rs_name');
      const asmIdCode = get(cells, 'asm_id');
      const beatName = get(cells, 'beat_name');
      const channel = get(cells, 'channel');
      const address = get(cells, 'address');
      const pincode = get(cells, 'pincode');
      const vendorCode = get(cells, 'vendor_code');
      const asmEmail = get(cells, 'asm_email');
      const gsbRaw = get(cells, 'gsb_allowed');
      const statusRaw = get(cells, 'status');

      // Echo the source cells (SITE_ERROR_HEADERS order) + the reason, so a user can fix in place.
      const addError = (reason: string) => errorRows.push([
        rowNumber, code, name, latRaw, lngRaw,
        region, state, cluster, town, rsCode, rsName,
        asmIdCode,
        beatName, channel, address, pincode,
        vendorCode, asmEmail, gsbRaw, statusRaw, reason,
      ]);

      if (!code) { addError('code is required'); continue; }
      const codeKey = outletCodeKey(code);
      if (seenCodes.has(codeKey)) {
        addError(`Duplicate code "${code}" appears more than once in this file`);
        continue;
      }
      if (!name) { addError('name is required'); continue; }
      const existingId = existingByKey.get(codeKey);

      if (existingId === undefined) {
        // A NEW outlet may not take the reserved provisional prefix (any case / padding); a row
        // resolving to an EXISTING provisional outlet is an update and assigns nothing new.
        if (isReservedOutletCode(code)) { addError(RESERVED_PREFIX_MESSAGE); continue; }
        if (!rsCode) { addError('RS code is required for a new outlet'); continue; }
        if (!beatName) { addError('Beat name is required for a new outlet'); continue; }
      }

      // lat/lng: both-or-neither, each in valid Earth range.
      let lat: number | null = null;
      let lng: number | null = null;
      if (latRaw !== '' || lngRaw !== '') {
        if (latRaw === '' || lngRaw === '') {
          addError('lat and lng must both be provided together'); continue;
        }
        lat = Number(latRaw);
        lng = Number(lngRaw);
        if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
          addError(`Invalid lat "${latRaw}" (must be between -90 and 90)`); continue;
        }
        if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
          addError(`Invalid lng "${lngRaw}" (must be between -180 and 180)`); continue;
        }
      }

      let status: string | null = null;
      if (statusRaw !== '') {
        const up = statusRaw.toUpperCase();
        if (up !== 'ACTIVE' && up !== 'INACTIVE') {
          addError(`Invalid status "${statusRaw}" (allowed: ACTIVE, INACTIVE)`); continue;
        }
        status = up;
      }

      // gsb_allowed: yes/true/1 → true, no/false/0 → false, blank → (CREATE false / UPDATE keep).
      let gsbAllowed: string | null = null;
      if (gsbRaw !== '') {
        const g = gsbRaw.toLowerCase();
        if (g === 'yes' || g === 'true' || g === '1') gsbAllowed = 'true';
        else if (g === 'no' || g === 'false' || g === '0') gsbAllowed = 'false';
        else { addError('Invalid GSB Allowed value (use Yes or No)'); continue; }
      }

      let vendorId: string | null = null;
      if (vendorCode !== '') {
        const v = vendorByCode.get(vendorCode);
        if (!v) { addError(`Vendor code "${vendorCode}" not found in this tenant`); continue; }
        vendorId = v;
      }

      let asmUserId: string | null = null;
      if (asmEmail !== '') {
        const asm = userByEmail.get(normalizeEmail(asmEmail));
        if (!asm) { addError(`ASM email "${asmEmail}" not found in this tenant`); continue; }
        if (asm.role !== 'ASM') { addError(`Email "${asmEmail}" belongs to a non-ASM user`); continue; }
        asmUserId = asm.id;
      }

      seenCodes.add(codeKey);
      ok.push({
        code, name,
        existingId: existingId ?? null,
        lat: lat !== null ? String(lat) : null,
        lng: lng !== null ? String(lng) : null,
        region: region || null,
        state: state || null,
        cluster: cluster || null,
        town: town || null,
        rsCode: rsCode || null,
        rsName: rsName || null,
        asmIdCode: asmIdCode || null,
        beatName: beatName || null,
        channel: channel || null,
        address: address || null,
        pincode: pincode || null,
        vendorId, asmUserId, gsbAllowed, status,
      });
    }

    const creates = ok.filter((r) => r.existingId === null);
    const updates = ok.filter((r) => r.existingId !== null);
    phase(`validated: ${creates.length} to create, ${updates.length} to update, ${errorRows.length} rejected`);
    /**
     * The report for a given set of SAVED beat/address/pincode values (keyed by outlet id, read back
     * from the UPDATE … RETURNING). A created row is inserted exactly as given; an updated row's blank
     * cell kept the stored value (COALESCE), so without a read-back value it shows the cell as given.
     */
    const reportFor = (saved: Map<string, SavedOutletFields>) => buildReportXlsx([
      { name: 'Errors', headers: SITE_ERROR_HEADERS, rows: errorRows },
      {
        name: 'Imported',
        headers: SITE_SUCCESS_HEADERS,
        rows: ok.map((r) => {
          const s = r.existingId !== null ? saved.get(r.existingId) : undefined;
          const f: SavedOutletFields = s ?? { beatName: r.beatName, address: r.address, pincode: r.pincode };
          return [r.code, r.name, f.beatName ?? '', f.address ?? '', f.pincode ?? '',
            r.existingId !== null ? 'Updated' : 'Created'];
        }),
      },
    ]);
    const counts = {
      created: creates.length,
      updated: updates.length,
      skipped: 0,
      errorCount: errorRows.length,
    };
    // The PLAN report is LAZY: the job runner only ever persists the FINAL (committed) report, so the
    // up-to-25k-row workbook is built ONCE per job — inside commit, from the saved values — never twice.
    let planReport: Buffer | undefined;
    const planReportOnce = () => (planReport ??= reportFor(new Map()));
    return {
      totalRows: sheet.dataRowCount,
      ...counts,
      get report() { return planReportOnce(); },
      // Upload: every INSERT either lands or the transaction fails (unique index), and every UPDATE
      // targets an outlet resolved in this tenant (outlets are never hard-deleted), so the COUNTS are
      // plan = outcome. The report is built ONCE, after the writes, from the UPDATE … RETURNING values
      // (only id/beat/address/pincode), so an Imported row shows what was actually saved (blank cell →
      // stored value). It is built inside the transaction because persistReport must run there (a
      // committed save always has its report; a failed upload rolls the save back).
      commit: (persistReport) => this.prisma.$transaction(async (tx) => {
        phase('committing (transaction open)');
        let n = 0;
        for (const c of chunks(creates)) {
          await this.insertSites(tx, clientId, c);
          phase(`inserted ${(n += c.length)}/${creates.length}`);
        }
        n = 0;
        const saved = new Map<string, SavedOutletFields>();
        for (const c of chunks(updates)) {
          for (const s of await this.updateSites(tx, clientId, c)) {
            saved.set(s.id, { beatName: s.beatName, address: s.address, pincode: s.pincode });
          }
          phase(`updated ${(n += c.length)}/${updates.length}`);
        }
        // No updates → nothing was read back, so the final report IS the plan report (reused if built).
        const final: BulkOutcome = {
          ...counts,
          report: updates.length > 0 ? reportFor(saved) : planReportOnce(),
        };
        phase(`report built (${final.report.length} bytes)`);
        await tx.auditLog.create({
          data: {
            action: 'IMPORT',
            entityType: 'SITE',
            entityId: input.jobId,
            actorId: input.actorId,
            metadata: {
              event: 'SITE_BULK_UPLOAD',
              clientId,
              fileName: input.fileName,
              rowCount: sheet.dataRowCount,
              successCount: ok.length,
              errorCount: errorRows.length,
              bulkJobId: input.jobId,
            },
          },
        });
        if (persistReport) {
          await persistReport(final);
          phase('report saved');
        }
        phase('committing…');
        return final;
      }, { timeout: BULK_TX_TIMEOUT_MS, maxWait: 30_000 }),
    };
  }

  /** New outlets: ONE parameterised INSERT … SELECT FROM unnest per chunk (every value bound). */
  private async insertSites(tx: Prisma.TransactionClient, clientId: string, rows: UploadRow[]) {
    const col = <K extends keyof UploadRow>(k: K) => rows.map((r) => r[k] as string | null);
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO "sites" ("id","clientId","code","name","lat","lng","region","state","cluster","town",
        "rsCode","rsName","asmIdCode","beatName","channel","address","pincode","vendorId","asmUserId",
        "gsbAllowed","status","createdAt","updatedAt")
      SELECT v."id", ${clientId}, v."code", v."name", v."lat"::numeric, v."lng"::numeric, v."region",
        v."state", v."cluster", v."town", v."rsCode", v."rsName", v."asmIdCode", v."beatName",
        v."channel", v."address", v."pincode", v."vendorId", v."asmUserId",
        COALESCE(v."gsbAllowed"::boolean, false), COALESCE(v."status", 'ACTIVE')::"SiteStatus", ${ts}, ${ts}
      FROM unnest(
        ${rows.map(() => cuid())}::text[], ${col('code')}::text[], ${col('name')}::text[],
        ${col('lat')}::text[], ${col('lng')}::text[], ${col('region')}::text[], ${col('state')}::text[],
        ${col('cluster')}::text[], ${col('town')}::text[], ${col('rsCode')}::text[],
        ${col('rsName')}::text[], ${col('asmIdCode')}::text[], ${col('beatName')}::text[],
        ${col('channel')}::text[], ${col('address')}::text[], ${col('pincode')}::text[],
        ${col('vendorId')}::text[], ${col('asmUserId')}::text[], ${col('gsbAllowed')}::text[],
        ${col('status')}::text[]
      ) AS v("id","code","name","lat","lng","region","state","cluster","town","rsCode","rsName",
        "asmIdCode","beatName","channel","address","pincode","vendorId","asmUserId","gsbAllowed","status")
    `);
  }

  /**
   * Existing outlets: ONE set-based UPDATE per chunk. `name` is always written (required); every other
   * column is COALESCE(new, stored) — a blank source cell travels as NULL and so LEAVES THE STORED
   * VALUE UNCHANGED (never nulls out vendor/ASM/lat/lng/…; gsbAllowed/status only when filled).
   * Tenant-pinned on clientId as well as id. RETURNS the saved beat/address/pincode per outlet (the
   * values after COALESCE) for the Imported report.
   */
  private async updateSites(
    tx: Prisma.TransactionClient, clientId: string, rows: UploadRow[],
  ): Promise<Array<{ id: string } & SavedOutletFields>> {
    const col = <K extends keyof UploadRow>(k: K) => rows.map((r) => r[k] as string | null);
    return tx.$queryRaw<Array<{ id: string } & SavedOutletFields>>(Prisma.sql`
      UPDATE "sites" AS s SET
        "name" = v."name",
        "lat" = COALESCE(v."lat"::numeric, s."lat"),
        "lng" = COALESCE(v."lng"::numeric, s."lng"),
        "region" = COALESCE(v."region", s."region"),
        "state" = COALESCE(v."state", s."state"),
        "cluster" = COALESCE(v."cluster", s."cluster"),
        "town" = COALESCE(v."town", s."town"),
        "rsCode" = COALESCE(v."rsCode", s."rsCode"),
        "rsName" = COALESCE(v."rsName", s."rsName"),
        "asmIdCode" = COALESCE(v."asmIdCode", s."asmIdCode"),
        "beatName" = COALESCE(v."beatName", s."beatName"),
        "channel" = COALESCE(v."channel", s."channel"),
        "address" = COALESCE(v."address", s."address"),
        "pincode" = COALESCE(v."pincode", s."pincode"),
        "vendorId" = COALESCE(v."vendorId", s."vendorId"),
        "asmUserId" = COALESCE(v."asmUserId", s."asmUserId"),
        "gsbAllowed" = COALESCE(v."gsbAllowed"::boolean, s."gsbAllowed"),
        "status" = COALESCE(v."status"::"SiteStatus", s."status"),
        "updatedAt" = ${ts}
      FROM unnest(
        ${col('existingId')}::text[], ${col('name')}::text[], ${col('lat')}::text[], ${col('lng')}::text[],
        ${col('region')}::text[], ${col('state')}::text[], ${col('cluster')}::text[], ${col('town')}::text[],
        ${col('rsCode')}::text[], ${col('rsName')}::text[], ${col('asmIdCode')}::text[],
        ${col('beatName')}::text[], ${col('channel')}::text[], ${col('address')}::text[],
        ${col('pincode')}::text[], ${col('vendorId')}::text[], ${col('asmUserId')}::text[],
        ${col('gsbAllowed')}::text[], ${col('status')}::text[]
      ) AS v("id","name","lat","lng","region","state","cluster","town","rsCode","rsName","asmIdCode",
        "beatName","channel","address","pincode","vendorId","asmUserId","gsbAllowed","status")
      WHERE s."id" = v."id" AND s."clientId" = ${clientId}
      RETURNING s."id", s."beatName", s."address", s."pincode"
    `);
  }

  // ── Bulk deactivate ──────────────────────────────────────────────────────────
  /**
   * Same semantics as the single soft-delete, set-based: each ACTIVE outlet → INACTIVE + a per-site
   * DEACTIVATE audit entry (action UPDATE, old/new snapshot, metadata { clientId, event }) exactly like
   * SitesService.performDeactivate; an already-INACTIVE code is a no-op success; an unknown/blank/
   * duplicate code is an error row; plus the batch IMPORT audit. All in one transaction.
   */
  async prepareDeactivate(input: BulkEngineInput): Promise<PreparedBulk> {
    const { clientId } = input;
    const phase = this.phases(input.jobId, 'deactivate');
    const sheet = await readFirstSheet(input.buffer, {
      requiredHeaders: SITE_DEACTIVATE_REQUIRED_HEADERS,
      columns: SITE_DEACTIVATE_REQUIRED_HEADERS,
      maxRows: BULK_MAX_ROWS,
      onProgress: input.onProgress,
      progressEvery: BULK_CHUNK_ROWS,
    });
    phase(`parsed ${sheet.dataRowCount} rows`);
    const codeOf = (cells: Record<string, string>) => (cells.code ?? '').trim();

    const ids = (await findSitesByOutletCodesBulk(this.prisma, sheet.rows.map((r) => codeOf(r.cells)), clientId))
      .map((r) => r.id);
    phase(`matched ${ids.length} outlet codes`);
    const sites: Site[] = [];
    for (const c of chunks(ids, 5000)) {
      sites.push(...await this.prisma.site.findMany({ where: { clientId, id: { in: c } } }));
      phase(`loaded ${sites.length}/${ids.length} outlets`);
    }
    const siteByCode = new Map(sites.map((s) => [outletCodeKey(s.code), s]));

    const toDeactivate: Site[] = [];
    // The resolved outlets in file order — their FINAL label is decided by what the UPDATE returns.
    const resolved: Site[] = [];
    const errorRows: unknown[][] = [];
    const seenCodes = new Set<string>();

    for (const { rowNumber, cells } of sheet.rows) {
      const code = codeOf(cells);
      const addError = (reason: string) => errorRows.push([rowNumber, code, reason]);
      if (!code) { addError('code is required'); continue; }
      const codeKey = outletCodeKey(code);
      if (seenCodes.has(codeKey)) {
        addError(`Duplicate code "${code}" appears more than once in this file`);
        continue;
      }
      seenCodes.add(codeKey);
      const site = siteByCode.get(codeKey);
      if (!site) { addError('outlet code not found'); continue; }
      resolved.push(site);
      if (site.status !== SiteStatus.INACTIVE) toDeactivate.push(site);
    }

    const meta = JSON.stringify({ clientId, event: 'DEACTIVATE', bulkJobId: input.jobId });
    /** Counts + report for a given set of outlets this job ACTUALLY flipped to INACTIVE. */
    const outcomeFor = (flipped: Set<string>): BulkOutcome => {
      const successRows = resolved.map((s) => [
        s.code, s.name, s.beatName ?? '', s.address ?? '', s.pincode ?? '',
        flipped.has(s.id) ? 'Deactivated' : 'Already inactive',
      ]);
      return {
        created: 0,
        updated: flipped.size,
        skipped: resolved.length - flipped.size,
        errorCount: errorRows.length,
        report: buildReportXlsx([
          { name: 'Errors', headers: SITE_DEACTIVATE_ERROR_HEADERS, rows: errorRows },
          { name: 'Deactivated', headers: SITE_DEACTIVATE_SUCCESS_HEADERS, rows: successRows },
        ]),
      };
    };

    phase(`validated: ${resolved.length} resolved (${toDeactivate.length} active), ${errorRows.length} rejected`);
    const plan = outcomeFor(new Set(toDeactivate.map((s) => s.id)));
    phase(`report built (${plan.report.length} bytes)`);

    return {
      totalRows: sheet.dataRowCount,
      ...plan,
      commit: (persistReport) => this.prisma.$transaction(async (tx) => {
        phase('committing (transaction open)');
        const flipped = new Set<string>();
        let n = 0;
        for (const c of chunks(toDeactivate)) {
          n += c.length;
          const done = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            UPDATE "sites" SET "status" = 'INACTIVE'::"SiteStatus", "updatedAt" = ${ts}
            WHERE "clientId" = ${clientId} AND "status" = 'ACTIVE'::"SiteStatus"
              AND "id" = ANY(${c.map((s) => s.id)}::text[])
            RETURNING "id"`);
          const doneIds = new Set(done.map((r) => r.id));
          for (const id of doneIds) flipped.add(id);
          const audited = c.filter((s) => doneIds.has(s.id));
          phase(`deactivated chunk ${n}/${toDeactivate.length} (${doneIds.size} flipped)`);
          if (audited.length === 0) continue;
          await tx.$executeRaw(Prisma.sql`
            INSERT INTO "audit_logs" ("id","actorId","action","entityType","entityId","oldValues",
              "newValues","metadata","createdAt")
            SELECT v."id", ${input.actorId}, 'UPDATE'::"AuditAction", 'SITE', v."entityId",
              v."old"::jsonb, v."new"::jsonb, ${meta}::jsonb, ${ts}
            FROM unnest(
              ${audited.map(() => cuid())}::text[], ${audited.map((s) => s.id)}::text[],
              ${audited.map((s) => JSON.stringify(siteAuditSnapshot(s)))}::text[],
              ${audited.map((s) => JSON.stringify(siteAuditSnapshot({ ...s, status: SiteStatus.INACTIVE })))}::text[]
            ) AS v("id","entityId","old","new")`);
        }
        await tx.auditLog.create({
          data: {
            action: 'IMPORT',
            entityType: 'SITE',
            entityId: input.jobId,
            actorId: input.actorId,
            metadata: {
              event: 'SITE_BULK_DEACTIVATE',
              clientId,
              fileName: input.fileName,
              rowCount: sheet.dataRowCount,
              successCount: resolved.length,
              deactivatedCount: flipped.size,
              errorCount: errorRows.length,
              bulkJobId: input.jobId,
            },
          },
        });
        const outcome = outcomeFor(flipped);
        phase(`final report built (${outcome.updated} deactivated, ${outcome.skipped} already inactive)`);
        if (persistReport) {
          await persistReport(outcome);
          phase('report saved');
        }
        phase('committing…');
        return outcome;
      }, { timeout: BULK_TX_TIMEOUT_MS, maxWait: 30_000 }),
    };
  }
}
