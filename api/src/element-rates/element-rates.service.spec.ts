// ElementRatesService — state machine + events, strict role split (incl. GIFSY_ADMIN can't enter),
// tenant isolation, state normalisation, amount validation, Excel upload (locked rows, bad rows,
// duplicates, formula injection in the reports, all-or-nothing save), and controller @Roles (403s).
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import * as XLSX from 'xlsx';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { ElementRatesService } from './element-rates.service';
import { ElementRatesController } from './element-rates.controller';
import { UpsertElementRateDto } from './dto/element-rate.dto';
import { RolesGuard } from '../common/guards/roles.guard';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import type { PrismaService } from '../prisma/prisma.service';

type Row = Record<string, any>;

/** A tiny in-memory Prisma for the tables this service touches (with transaction rollback). */
function makeDb() {
  const db = {
    vendors: [
      { id: 'v1', clientId: 'c1', code: 'VEN1', name: 'Vendor One' },
      { id: 'v2', clientId: 'c1', code: 'VEN2', name: 'Vendor Two' },
      { id: 'vx', clientId: 'c2', code: 'VENX', name: 'Other tenant' },
    ] as Row[],
    posmTypes: [
      { id: 'pt1', clientId: 'c1', code: 'GSB', name: 'Glow Sign Board', measurement: 'DIMENSION' },
      { id: 'pt2', clientId: 'c1', code: 'DNG', name: 'Dangler', measurement: 'UNIT' },
      { id: 'ptx', clientId: 'c2', code: 'GSB', name: 'Other', measurement: 'DIMENSION' },
    ] as Row[],
    sites: [{ clientId: 'c1', vendorId: 'v1', state: 'Maharashtra' }] as Row[],
    installs: [] as Row[],
    users: { a1: { name: 'Audi', role: 'AUDITOR' }, aa1: { name: 'Lead', role: 'AUDITOR_ADMIN' }, h1: { name: 'Hoa', role: 'CLIENT_ADMIN' }, g1: { name: 'Op', role: 'GIFSY_ADMIN' } } as Record<string, Row>,
    rates: [] as Row[],
    events: [] as Row[],
    audit: [] as Row[],
  };
  let n = 0;
  const match = (r: Row, where: Row = {}) =>
    Object.entries(where).every(([k, v]) => {
      if (v === undefined) return true;
      if (v && typeof v === 'object' && 'in' in v) return (v.in as unknown[]).includes(r[k]);
      if (v && typeof v === 'object' && 'not' in v) return r[k] !== v.not;
      return r[k] === v;
    });
  const withRel = (r: Row) => ({
    ...r,
    vendor: db.vendors.find((v) => v.id === r.vendorId),
    posmType: db.posmTypes.find((t) => t.id === r.posmTypeId),
    submittedBy: r.submittedById ? db.users[r.submittedById] : null,
    approvedBy: r.approvedById ? db.users[r.approvedById] : null,
    updatedBy: r.updatedById ? db.users[r.updatedById] : null,
  });
  const newRate = (d: Row) => ({
    id: d.id ?? `rate${++n}`, approvedPaise: null, approvedVersion: 0, status: 'DRAFT', submittedById: null, submittedAt: null,
    approvedById: null, approvedAt: null, createdAt: new Date(), updatedAt: new Date(), ...d,
  });
  const prisma: Row = {
    vendor: {
      findFirst: jest.fn(async ({ where }) => db.vendors.find((v) => match(v, where)) ?? null),
      findMany: jest.fn(async ({ where }) => {
        if (where.OR) {
          // vendors(): ACTIVE, or has a rate.
          return db.vendors
            .filter((v) => v.clientId === where.clientId && (v.isActive !== false || db.rates.some((r) => r.vendorId === v.id)))
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(({ id, code, name, isActive }) => ({ id, code, name, isActive: isActive !== false }));
        }
        return db.vendors.filter((v) => match(v, where));
      }),
    },
    posmType: {
      findFirst: jest.fn(async ({ where }) => db.posmTypes.find((t) => match(t, where)) ?? null),
      findMany: jest.fn(async ({ where }) => db.posmTypes.filter((t) => match(t, where))),
    },
    site: {
      findMany: jest.fn(async ({ where }) =>
        db.sites.filter((s) => s.clientId === where.clientId && where.vendorId.in.includes(s.vendorId) && s.state != null)),
    },
    installation: {
      // The state-typo warning reads installations ATTRIBUTED to the vendors (frozen → submitter → outlet).
      findMany: jest.fn(async ({ where }) => {
        const ids: string[] = where.OR[0].vendorId.in;
        return db.installs
          .filter((i) => i.clientId === where.clientId && ids.includes(i.vendorId ?? i.submitterVendorId ?? i.siteVendorId))
          .map((i) => ({ vendorId: i.vendorId, submittedBy: { vendorId: i.submitterVendorId }, site: { vendorId: i.siteVendorId, state: i.state } }));
      }),
    },
    elementRate: {
      findFirst: jest.fn(async ({ where }) => {
        const r = db.rates.find((x) => match(x, where));
        return r ? withRel(r) : null;
      }),
      findUnique: jest.fn(async ({ where }) => {
        const k = where.clientId_vendorId_stateKey_posmTypeId;
        const hit = db.rates.find((r) => r.clientId === k.clientId && r.vendorId === k.vendorId && r.stateKey === k.stateKey && r.posmTypeId === k.posmTypeId);
        return hit ? { ...hit } : null; // a copy, like real Prisma
      }),
      findMany: jest.fn(async ({ where }) => db.rates.filter((r) => match(r, where)).map(withRel)),
      create: jest.fn(async ({ data }) => {
        if (db.rates.some((r) => r.clientId === data.clientId && r.vendorId === data.vendorId && r.stateKey === data.stateKey && r.posmTypeId === data.posmTypeId)) {
          throw Object.assign(new Error('unique'), { code: '23505' });
        }
        const r = newRate(data);
        db.rates.push(r);
        return r;
      }),
      createMany: jest.fn(async ({ data }) => {
        for (const d of data) db.rates.push(newRate(d));
        return { count: data.length };
      }),
      updateMany: jest.fn(async ({ where, data }) => {
        const rows = db.rates.filter((r) => match(r, where));
        for (const r of rows) {
          for (const [k, v] of Object.entries(data)) {
            r[k] = v && typeof v === 'object' && 'increment' in (v as Row) ? r[k] + (v as Row).increment : v;
          }
        }
        return { count: rows.length };
      }),
    },
    elementRateEvent: {
      create: jest.fn(async ({ data }) => {
        db.events.push({ id: `e${++n}`, createdAt: new Date(), ...data });
        return {};
      }),
      createMany: jest.fn(async ({ data }) => {
        for (const d of data) db.events.push({ id: `e${++n}`, createdAt: new Date(), ...d });
        return { count: data.length };
      }),
      findMany: jest.fn(async ({ where }) =>
        db.events.filter((e) => match(e, where)).map((e) => ({ ...e, actor: db.users[e.actorId] ?? { name: '?', role: '?' } }))),
    },
    auditLog: { create: jest.fn(async ({ data }) => db.audit.push(data)) },
  };
  prisma.$transaction = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
    const snap = structuredClone({ rates: db.rates, events: db.events, audit: db.audit });
    try {
      return await fn(prisma);
    } catch (e) {
      db.rates = snap.rates;
      db.events = snap.events;
      db.audit = snap.audit;
      throw e;
    }
  });
  return { db, svc: new ElementRatesService(prisma as unknown as PrismaService) };
}

const auditor: JwtPayload = { sub: 'a1', role: 'AUDITOR', clientId: 'c1', name: 'Audi' };
const ho: JwtPayload = { sub: 'h1', role: 'CLIENT_ADMIN', clientId: 'c1', name: 'Hoa' };
/** Auditing-agency lead (multi-auditor plan, owner rule 10): enters rates like an AUDITOR; never approves. */
const lead: JwtPayload = { sub: 'aa1', role: 'AUDITOR_ADMIN', clientId: 'c1', name: 'Lead' };
const gifsy: JwtPayload = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: 'c1', name: 'Op', assumed: true };
const gifsyUnassumed: JwtPayload = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: 'gifsy', name: 'Op' };
const otherTenantHo: JwtPayload = { sub: 'h2', role: 'CLIENT_ADMIN', clientId: 'c2', name: 'X' };
const put = (over: Partial<UpsertElementRateDto> = {}) => ({ vendorId: 'v1', state: 'Maharashtra', posmTypeId: 'pt1', amount: 12.5, ...over });

describe('ElementRatesService — state machine', () => {
  it('DRAFT → SUBMITTED → APPROVED → unlock → edit → re-approve; approved amount stays in force on unlock', async () => {
    const { svc, db } = makeDb();
    const { rate, warning } = await svc.upsertDraft(auditor, put());
    expect(warning).toBeNull();
    expect(rate).toMatchObject({ status: 'DRAFT', draftPaise: 1250, approvedPaise: null, approvedVersion: 0, unit: 'SQFT', stateKey: 'maharashtra', state: 'Maharashtra' });

    // Same key with different casing/spacing → edits the SAME rate.
    const edited = await svc.upsertDraft(auditor, put({ state: '  MAHARASHTRA ', amount: 13 }));
    expect(edited.rate.id).toBe(rate.id);
    expect(edited.rate.draftPaise).toBe(1300);
    expect(edited.rate.state).toBe('Maharashtra'); // label as FIRST entered
    expect(db.rates).toHaveLength(1);

    await svc.submit(auditor, rate.id);
    await expect(svc.upsertDraft(auditor, put({ amount: 14 }))).rejects.toThrow(/waiting for HO approval/);

    const approved = (await svc.approve(ho, rate.id, 1300)).rate;
    expect(approved).toMatchObject({ status: 'APPROVED', approvedPaise: 1300, approvedVersion: 1, approvedByName: 'Hoa', hasPendingChange: false });
    await expect(svc.upsertDraft(auditor, put({ amount: 14 }))).rejects.toThrow(/approved and locked/);

    await expect(svc.unlock(ho, rate.id, '   ')).rejects.toBeInstanceOf(BadRequestException);
    const unlocked = (await svc.unlock(ho, rate.id, 'Vendor renegotiated')).rate;
    expect(unlocked).toMatchObject({ status: 'DRAFT', approvedPaise: 1300, approvedVersion: 1 });

    const reEdit = (await svc.upsertDraft(auditor, put({ amount: 15 }))).rate;
    expect(reEdit).toMatchObject({ draftPaise: 1500, approvedPaise: 1300, hasPendingChange: true });
    await svc.submit(auditor, rate.id);
    expect((await svc.approve(ho, rate.id, 1500)).rate).toMatchObject({ approvedPaise: 1500, approvedVersion: 2, approvedUnit: 'SQFT' });

    const { events } = await svc.history(ho, rate.id);
    expect(events.map((e) => e.action)).toEqual(['CREATED', 'EDITED', 'SUBMITTED', 'APPROVED', 'UNLOCKED', 'EDITED', 'SUBMITTED', 'APPROVED']);
    expect(events[4]).toMatchObject({ reason: 'Vendor renegotiated', fromPaise: 1300, actorName: 'Hoa', actorRole: 'CLIENT_ADMIN' });
    expect(events[1]).toMatchObject({ fromPaise: 1250, toPaise: 1300, actorRole: 'AUDITOR' });
  });

  it('send-back: SUBMITTED → DRAFT with a required reason; wrong-state transitions 409', async () => {
    const { svc } = makeDb();
    const { rate } = await svc.upsertDraft(auditor, put());
    await expect(svc.approve(ho, rate.id, 1250)).rejects.toBeInstanceOf(ConflictException); // still DRAFT
    await expect(svc.sendBack(ho, rate.id, 'x')).rejects.toBeInstanceOf(ConflictException);
    await expect(svc.unlock(ho, rate.id, 'x')).rejects.toBeInstanceOf(ConflictException);
    await svc.submit(auditor, rate.id);
    await expect(svc.submit(auditor, rate.id)).rejects.toThrow(/already waiting/);
    await expect(svc.sendBack(ho, rate.id, '')).rejects.toBeInstanceOf(BadRequestException);
    const back = (await svc.sendBack(ho, rate.id, 'Too high')).rate;
    expect(back.status).toBe('DRAFT');
    const { events } = await svc.history(auditor, rate.id);
    expect(events.at(-1)).toMatchObject({ action: 'SENT_BACK', reason: 'Too high' });
  });

  it('re-sending the same amount is a no-op (no EDITED event)', async () => {
    const { svc, db } = makeDb();
    await svc.upsertDraft(auditor, put());
    await svc.upsertDraft(auditor, put({ amount: '12.50' as never }));
    expect(db.events.map((e) => e.action)).toEqual(['CREATED']);
  });

  it('a lost race (status changed between read and write) is a 409, nothing half-written', async () => {
    const { svc, db } = makeDb();
    const { rate } = await svc.upsertDraft(auditor, put());
    await svc.submit(auditor, rate.id);
    // Simulate a concurrent send-back + re-submit between approve's read and write: draft changes.
    const orig = db.rates[0];
    const realFind = (svc as any).prisma.elementRate.findFirst;
    (svc as any).prisma.elementRate.findFirst = jest.fn(async (args: any) => {
      const r = await realFind(args);
      orig.draftPaise = 9999n; // changed after the read
      return r;
    });
    await expect(svc.approve(ho, rate.id, 1250)).rejects.toThrow(/changed meanwhile/);
    expect(db.rates[0].status).toBe('SUBMITTED');
    expect(db.events.filter((e) => e.action === 'APPROVED')).toHaveLength(0);
  });

  it('bulk approve reports each failure instead of skipping silently', async () => {
    const { svc } = makeDb();
    const a = (await svc.upsertDraft(auditor, put())).rate;
    const b = (await svc.upsertDraft(auditor, put({ posmTypeId: 'pt2', amount: 50 }))).rate;
    await svc.bulkSubmit(auditor, [a.id]);
    const res = await svc.bulkApprove(ho, [{ id: a.id, expectedDraftPaise: 1250 }, { id: b.id, expectedDraftPaise: 5000 }, { id: 'nope', expectedDraftPaise: 1 }]);
    expect(res.succeeded.map((r) => r.id)).toEqual([a.id]);
    expect(res.failed).toEqual([
      { id: b.id, error: 'Only a rate waiting for HO approval can be approved.' },
      { id: 'nope', error: 'Rate not found' },
    ]);
    expect(b.unit).toBe('PIECE');
  });

  it('refuses submit/approve when the element type measurement changed since entry', async () => {
    const { svc, db } = makeDb();
    const { rate } = await svc.upsertDraft(auditor, put());
    db.posmTypes[0].measurement = 'UNIT';
    await expect(svc.submit(auditor, rate.id)).rejects.toThrow(/re-enter/);
    db.posmTypes[0].measurement = 'DIMENSION';
    await svc.submit(auditor, rate.id);
    db.posmTypes[0].measurement = 'UNIT';
    await expect(svc.approve(ho, rate.id, 1250)).rejects.toThrow(/send it back/);
  });
});

describe('ElementRatesService — validation + normalisation', () => {
  it('rejects bad amounts / blank state / unknown or cross-tenant vendor + element', async () => {
    const { svc } = makeDb();
    await expect(svc.upsertDraft(auditor, put({ amount: 12.345 }))).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.upsertDraft(auditor, put({ amount: 0 }))).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.upsertDraft(auditor, put({ amount: 2_000_000 }))).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.upsertDraft(auditor, put({ state: '   ' }))).rejects.toThrow(/State is required/);
    await expect(svc.upsertDraft(auditor, put({ vendorId: 'vx' }))).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.upsertDraft(auditor, put({ posmTypeId: 'ptx' }))).rejects.toBeInstanceOf(NotFoundException);
  });

  it('warns (does not block) when no outlet of the vendor has that state', async () => {
    const { svc } = makeDb();
    const res = await svc.upsertDraft(auditor, put({ state: 'Maharastra' }));
    expect(res.rate.status).toBe('DRAFT');
    expect(res.warning).toMatch(/No outlet of vendor VEN1 has the state "Maharastra"/);
  });

  it('DTO: amount > 0, ≤ 2 dp, ≤ 10 lakh', async () => {
    const errs = async (amount: unknown) => (await validate(plainToInstance(UpsertElementRateDto, put({ amount: amount as number })))).length;
    expect(await errs(12.5)).toBe(0);
    expect(await errs(12.555)).toBeGreaterThan(0);
    expect(await errs(-1)).toBeGreaterThan(0);
    expect(await errs(1_000_001)).toBeGreaterThan(0);
  });
});

describe('ElementRatesService — roles + tenancy', () => {
  it('AUDITOR_ADMIN enters / edits / submits like an auditor (owner rule 10), but can never approve / send back / unlock', async () => {
    const { svc } = makeDb();
    const { rate } = await svc.upsertDraft(lead, put());
    expect(rate.status).toBe('DRAFT');
    const edited = await svc.upsertDraft(lead, put({ amount: 13 }));
    expect(edited.rate.draftPaise).toBe(1300);
    const sub = await svc.submit(lead, rate.id);
    expect(sub.rate.status).toBe('SUBMITTED');
    await expect(svc.approve(lead, rate.id, 1300)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.bulkApprove(lead, [{ id: rate.id, expectedDraftPaise: 1300 }])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.sendBack(lead, rate.id, 'x')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.unlock(lead, rate.id, 'x')).rejects.toBeInstanceOf(ForbiddenException);
    // HO then approves the Auditor Admin's rate as usual; bulk submit is open to the lead too.
    expect((await svc.approve(ho, rate.id, 1300)).rate.status).toBe('APPROVED');
    expect((await svc.list(lead, {})).rates).toHaveLength(1);
    const r = await svc.bulkSubmit(lead, ['missing']);
    expect(r.failed).toHaveLength(1); // passes the role check; the unknown id is reported, not skipped
    // Upload passes the role check too (a missing file is a 400, not a 403).
    await expect(svc.upload(lead, undefined)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('only an AUDITOR / AUDITOR_ADMIN enters/submits/uploads (CLIENT_ADMIN and even GIFSY_ADMIN → 403)', async () => {
    const { svc } = makeDb();
    for (const u of [ho, gifsy]) {
      await expect(svc.upsertDraft(u, put())).rejects.toBeInstanceOf(ForbiddenException);
      await expect(svc.submit(u, 'x')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(svc.bulkSubmit(u, ['x'])).rejects.toBeInstanceOf(ForbiddenException);
      await expect(svc.upload(u, undefined)).rejects.toBeInstanceOf(ForbiddenException);
    }
  });

  it('only HO approves / sends back / unlocks (AUDITOR → 403); assumed GIFSY_ADMIN may approve', async () => {
    const { svc } = makeDb();
    const { rate } = await svc.upsertDraft(auditor, put());
    await svc.submit(auditor, rate.id);
    await expect(svc.approve(auditor, rate.id, 1250)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.bulkApprove(auditor, [{ id: rate.id, expectedDraftPaise: 1250 }])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.sendBack(auditor, rate.id, 'x')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.unlock(auditor, rate.id, 'x')).rejects.toBeInstanceOf(ForbiddenException);
    expect((await svc.approve(gifsy, rate.id, 1250)).rate.status).toBe('APPROVED');
  });

  it('cross-tenant ids 404; reads are tenant-pinned; un-assumed GIFSY → 400', async () => {
    const { svc } = makeDb();
    const { rate } = await svc.upsertDraft(auditor, put());
    await expect(svc.history(otherTenantHo, rate.id)).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.approve(otherTenantHo, rate.id, 1250)).rejects.toBeInstanceOf(NotFoundException);
    expect((await svc.list(otherTenantHo, {})).rates).toEqual([]);
    expect((await svc.list(ho, { state: ' maharashtra' })).rates).toHaveLength(1);
    await expect(svc.list(gifsyUnassumed, {})).rejects.toBeInstanceOf(BadRequestException);
  });

  it('controller @Roles: VENDOR_HO / VENDOR_FIELD / ASM are 403 on every route; AUDITOR_ADMIN = auditor routes + reads, never HO routes', () => {
    const reflector = new Reflector();
    const guard = new RolesGuard(reflector);
    const proto = ElementRatesController.prototype as unknown as Record<string, unknown>;
    const handlers = ['list', 'vendors', 'template', 'upsert', 'upload', 'bulkSubmit', 'bulkApprove', 'history', 'submit', 'approve', 'sendBack', 'unlock'];
    const ctx = (role: string, h: string) =>
      ({
        getHandler: () => proto[h],
        getClass: () => ElementRatesController,
        switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
      }) as never;
    for (const h of handlers) {
      expect(reflector.get(ROLES_KEY, proto[h] as never)).toBeDefined();
      for (const role of ['VENDOR_HO', 'VENDOR_FIELD', 'ASM']) expect(() => guard.canActivate(ctx(role, h))).toThrow(ForbiddenException);
    }
    const auditorOnly = ['template', 'upsert', 'upload', 'bulkSubmit', 'submit'];
    const hoOnly = ['bulkApprove', 'approve', 'sendBack', 'unlock'];
    for (const h of auditorOnly) {
      expect(() => guard.canActivate(ctx('CLIENT_ADMIN', h))).toThrow(ForbiddenException);
      expect(guard.canActivate(ctx('AUDITOR', h))).toBe(true);
      expect(guard.canActivate(ctx('AUDITOR_ADMIN', h))).toBe(true);
    }
    for (const h of hoOnly) {
      expect(() => guard.canActivate(ctx('AUDITOR', h))).toThrow(ForbiddenException);
      expect(() => guard.canActivate(ctx('AUDITOR_ADMIN', h))).toThrow(ForbiddenException);
      expect(guard.canActivate(ctx('CLIENT_ADMIN', h))).toBe(true);
    }
    for (const h of ['list', 'history', 'vendors']) {
      expect(guard.canActivate(ctx('AUDITOR', h))).toBe(true);
      expect(guard.canActivate(ctx('AUDITOR_ADMIN', h))).toBe(true);
      expect(guard.canActivate(ctx('CLIENT_ADMIN', h))).toBe(true);
    }
  });
});

describe('ElementRatesService — vendor picker', () => {
  it('active vendors + inactive-with-a-rate (flagged), by name, tenant-pinned; un-assumed GIFSY → 400', async () => {
    const { svc, db } = makeDb();
    db.vendors.push({ id: 'v3', clientId: 'c1', code: 'VEN3', name: 'Alpha (gone)', isActive: false });
    db.vendors.push({ id: 'v4', clientId: 'c1', code: 'VEN4', name: 'Beta (gone, rated)', isActive: true });
    await svc.upsertDraft(auditor, put({ vendorId: 'v4' })); // rated while active …
    db.vendors.at(-1)!.isActive = false; // … then deactivated
    const { vendors } = await svc.vendors(auditor);
    expect(vendors).toEqual([
      { id: 'v4', code: 'VEN4', name: 'Beta (gone, rated)', isActive: false },
      { id: 'v1', code: 'VEN1', name: 'Vendor One', isActive: true },
      { id: 'v2', code: 'VEN2', name: 'Vendor Two', isActive: true },
    ]);
    expect((await svc.vendors(otherTenantHo)).vendors.map((v) => v.id)).toEqual(['vx']);
    await expect(svc.vendors(gifsyUnassumed)).rejects.toBeInstanceOf(BadRequestException);
    expect((svc as any).prisma.vendor.findMany.mock.calls.at(-1)[0].where  /* the refused GIFSY call never queried */).toEqual({
      clientId: 'c2', OR: [{ isActive: true }, { elementRates: { some: {} } }],
    });
  });
});

describe('ElementRatesService — Excel upload', () => {
  const file = (rows: unknown[][], name = 'rates.xlsx') => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Rates');
    return { originalname: name, buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) } as Express.Multer.File;
  };
  const sheet = (b64: string) =>
    XLSX.utils.sheet_to_json<unknown[]>(XLSX.read(Buffer.from(b64, 'base64'), { type: 'buffer' }).Sheets[
      XLSX.read(Buffer.from(b64, 'base64'), { type: 'buffer' }).SheetNames[0]
    ], { header: 1, defval: '' });
  const H = ['vendor_code', 'state', 'element_code', 'unit', 'rate'];

  it('creates / updates DRAFTs, rejects locked + bad rows with a reason, neutralises formula cells', async () => {
    const { svc, db } = makeDb();
    // An existing APPROVED (locked) rate for VEN1 × Maharashtra × GSB, and a DRAFT for DNG.
    const locked = (await svc.upsertDraft(auditor, put())).rate;
    await svc.submit(auditor, locked.id);
    await svc.approve(ho, locked.id, 1250);
    const draft = (await svc.upsertDraft(auditor, put({ posmTypeId: 'pt2', amount: 40 }))).rate;
    db.events.length = 0;

    const res = await svc.upload(auditor, file([
      H,
      ['ven1', ' MAHARASHTRA ', 'gsb', 'sqft', 20], // locked → error
      ['VEN1', 'Maharashtra', 'DNG', 'piece', '₹45.50'], // update draft
      ['VEN2', 'Goa', 'GSB', '', 18.25], // create (+ warning: no VEN2 outlet in Goa)
      ['VEN2', 'goa', 'gsb', 'sqft', 19], // duplicate of row 4
      ['NOPE', 'Goa', 'GSB', '', 10], // unknown vendor
      ['VEN1', '', 'GSB', '', 10], // blank state
      ['VEN1', 'Goa', 'ZZZ', '', 10], // unknown element
      ['VEN1', 'Goa', 'GSB', 'piece', 10], // unit mismatch
      ['VEN1', 'Goa', 'GSB', '', '=1+2'], // bad rate (formula text)
      ['=HYPERLINK("http://x")', 'Goa', 'GSB', '', 5], // formula vendor code → unknown + escaped in report
      ['VEN1', 'Kerala', 'DNG', 'pcs', 1.005], // 3 dp → error
      ['', '', '', '', ''], // blank row ignored
    ]));
    // rowCount = DATA rows (the fully blank row isn't one).
    expect(res).toMatchObject({ rowCount: 11, successCount: 2, errorCount: 9, created: 1, updated: 1, unchanged: 0, warningCount: 1 });
    expect(db.rates.find((r) => r.id === draft.id)).toMatchObject({ draftPaise: 4550n, status: 'DRAFT' });
    expect(db.rates.find((r) => r.id === locked.id)).toMatchObject({ approvedPaise: 1250n, draftPaise: 1250n, status: 'APPROVED' });
    expect(db.rates.find((r) => r.vendorId === 'v2')).toMatchObject({ stateKey: 'goa', stateLabel: 'Goa', draftPaise: 1825n, status: 'DRAFT', unit: 'SQFT' });
    expect(db.events.map((e) => e.action)).toEqual(['UPLOADED', 'UPLOADED']);
    expect(db.audit.at(-1)).toMatchObject({ action: 'IMPORT', entityType: 'ELEMENT_RATE' });

    const errs = sheet(res.errorFileBase64!);
    expect(errs[0]).toEqual(['row_number', 'vendor_code', 'state', 'element_code', 'unit', 'rate', 'error_remarks']);
    const reason = (row: number) => errs.find((r) => r[0] === row)?.[6];
    expect(reason(2)).toMatch(/^Locked — this rate is approved/);
    expect(reason(5)).toMatch(/Duplicate.*row 4/);
    expect(reason(6)).toBe('Unknown vendor code "NOPE"');
    expect(reason(7)).toBe('state is required');
    expect(reason(8)).toBe('Unknown element code "ZZZ"');
    expect(reason(9)).toMatch(/unit must be "sqft" for element GSB/);
    expect(reason(10)).toMatch(/rate must be a number/);
    expect(reason(12)).toMatch(/rate must be a number/);
    // Formula-injection guard: the echoed user cells are text, never live formulas.
    const evil = errs.find((r) => r[0] === 11)!;
    expect(evil[1]).toBe(`'=HYPERLINK("http://x")`);
    expect(errs.find((r) => r[0] === 10)![5]).toBe("'=1+2");
    const ok = sheet(res.successFileBase64!);
    expect(ok.find((r) => r[0] === 4)?.[7]).toMatch(/No outlet of vendor VEN2/);
    expect(ok.find((r) => r[0] === 3)?.[6]).toBe('Updated');
  });

  it('a SUBMITTED rate is locked too; file-level problems are 400s', async () => {
    const { svc } = makeDb();
    const r = (await svc.upsertDraft(auditor, put())).rate;
    await svc.submit(auditor, r.id);
    const res = await svc.upload(auditor, file([H, ['VEN1', 'Maharashtra', 'GSB', '', 30]]));
    expect(res.successCount).toBe(0);
    expect(sheet(res.errorFileBase64!)[1][6]).toMatch(/waiting for HO approval/);
    await expect(svc.upload(auditor, undefined)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.upload(auditor, file([H], 'rates.csv'))).rejects.toThrow(/xlsx/);
    await expect(svc.upload(auditor, file([['vendor_code', 'state']]))).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.upload(auditor, file([['vendor_code', 'state'], ['a', 'b']]))).rejects.toThrow(/Missing required columns: element_code, rate/);
  });

  it('all-or-nothing: a rate locked mid-upload rolls back every row', async () => {
    const { svc, db } = makeDb();
    const r = (await svc.upsertDraft(auditor, put())).rate;
    const before = db.rates.length;
    const realUpdate = (svc as any).prisma.elementRate.updateMany;
    (svc as any).prisma.elementRate.updateMany = jest.fn(async () => ({ count: 0 })); // someone submitted it meanwhile
    await expect(
      svc.upload(auditor, file([H, ['VEN2', 'Goa', 'GSB', '', 5], ['VEN1', 'Maharashtra', 'GSB', '', 30]])),
    ).rejects.toBeInstanceOf(ConflictException);
    (svc as any).prisma.elementRate.updateMany = realUpdate;
    expect(db.rates).toHaveLength(before); // the VEN2 create was rolled back too
    expect(db.rates.find((x) => x.id === r.id)!.draftPaise).toBe(1250n);
  });

  it('template has the contract headers', () => {
    const { svc } = makeDb();
    const wb = XLSX.read(svc.buildTemplate(), { type: 'buffer' });
    expect(XLSX.utils.sheet_to_json(wb.Sheets.Rates, { header: 1 })[0]).toEqual(H);
  });
});

describe('ElementRatesService — audit fixes', () => {
  const xfile = (rows: unknown[][]) => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Rates');
    return { originalname: 'r.xlsx', buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) } as Express.Multer.File;
  };
  const errRows = (b64: string) => {
    const wb = XLSX.read(Buffer.from(b64, 'base64'), { type: 'buffer' });
    return XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });
  };
  const H = ['vendor_code', 'state', 'element_code', 'unit', 'rate'];

  it('approve stamps approvedUnit; unlock + unit change keeps approvedUnit until re-approved', async () => {
    const { svc, db } = makeDb();
    const { rate } = await svc.upsertDraft(auditor, put());
    await svc.submit(auditor, rate.id);
    expect((await svc.approve(ho, rate.id, 1250)).rate).toMatchObject({ approvedUnit: 'SQFT', hasPendingChange: false });
    await svc.unlock(ho, rate.id, 'remeasure');
    db.posmTypes[0].measurement = 'UNIT';
    const edited = (await svc.upsertDraft(auditor, put({ amount: 40 }))).rate;
    expect(edited).toMatchObject({ unit: 'PIECE', approvedUnit: 'SQFT', approvedPaise: 1250, hasPendingChange: true });
    expect(db.rates[0].approvedUnit).toBe('SQFT'); // the draft unit never leaks into the approved pair
  });

  it('approve-what-you-saw: a different expectedDraftPaise is a 409 (single) / failed item (bulk)', async () => {
    const { svc, db } = makeDb();
    const { rate } = await svc.upsertDraft(auditor, put());
    await svc.submit(auditor, rate.id);
    await expect(svc.approve(ho, rate.id, 1300)).rejects.toThrow(/changed since you viewed it \(it is now ₹12\.50\)/);
    expect(db.rates[0].status).toBe('SUBMITTED');
    const res = await svc.bulkApprove(ho, [{ id: rate.id, expectedDraftPaise: 999 }]);
    expect(res.succeeded).toEqual([]);
    expect(res.failed[0]).toMatchObject({ id: rate.id, error: expect.stringMatching(/changed since you viewed it/) });
    const dup = await svc.bulkApprove(ho, [{ id: rate.id, expectedDraftPaise: 1250 }, { id: rate.id, expectedDraftPaise: 1 }]);
    expect(dup.failed[0].error).toMatch(/Listed twice/);
    expect(db.rates[0].status).toBe('SUBMITTED');
  });

  it('every transition writes a central AuditLog row', async () => {
    const { svc, db } = makeDb();
    const { rate } = await svc.upsertDraft(auditor, put());
    await svc.submit(auditor, rate.id);
    await svc.sendBack(ho, rate.id, 'no');
    await svc.submit(auditor, rate.id);
    await svc.approve(ho, rate.id, 1250);
    await svc.unlock(ho, rate.id, 'redo');
    expect(db.audit.map((a) => [a.action, a.metadata.event, a.actorId, a.entityId])).toEqual([
      ['CREATE', 'ELEMENT_RATE_DRAFT_CREATED', 'a1', rate.id], // the draft itself (same transaction)
      ['UPDATE', 'ELEMENT_RATE_SUBMITTED', 'a1', rate.id],
      ['REJECT', 'ELEMENT_RATE_SENT_BACK', 'h1', rate.id],
      ['UPDATE', 'ELEMENT_RATE_SUBMITTED', 'a1', rate.id],
      ['APPROVE', 'ELEMENT_RATE_APPROVED', 'h1', rate.id],
      ['UPDATE', 'ELEMENT_RATE_UNLOCKED', 'h1', rate.id],
    ]);
    expect(db.audit[4].newValues).toMatchObject({ approvedPaise: '1250', approvedUnit: 'SQFT', approvedVersion: 1 });
    // A draft edit is audited too.
    await svc.upsertDraft(auditor, put({ amount: 99 }));
    expect(db.audit.at(-1)).toMatchObject({ action: 'UPDATE', metadata: { event: 'ELEMENT_RATE_DRAFT_EDITED' }, newValues: { fromPaise: '1250', draftPaise: '9900' } });
  });

  it('state key strips zero-width characters', async () => {
    const { svc } = makeDb();
    const a = (await svc.upsertDraft(auditor, put({ state: 'Maha​rashtra﻿' }))).rate;
    expect(a).toMatchObject({ stateKey: 'maharashtra', state: 'Maharashtra' });
    expect((await svc.upsertDraft(auditor, put({ state: '⁠MAHARASHTRA', amount: 20 }))).rate.id).toBe(a.id);
  });

  it('state-typo warning knows the states of outlets INSTALLED by the vendor (frozen vendor attribution)', async () => {
    const { svc, db } = makeDb();
    // v2 services no outlet, but its rep installed one in Goa (frozen vendor v2) → no warning for Goa.
    db.installs.push({ clientId: 'c1', vendorId: 'v2', submitterVendorId: 'v1', siteVendorId: 'v1', state: 'Goa' });
    expect((await svc.upsertDraft(auditor, put({ vendorId: 'v2', state: 'goa' }))).warning).toBeNull();
    expect((await svc.upsertDraft(auditor, put({ vendorId: 'v2', state: 'Kerala' }))).warning).toMatch(/VEN2 has the state "Kerala"/);
  });

  it('inactive vendors / elements are refused (screen + upload); state ≤ 100 chars', async () => {
    const { svc, db } = makeDb();
    db.vendors[1].isActive = false;
    db.posmTypes[1].isActive = false;
    await expect(svc.upsertDraft(auditor, put({ vendorId: 'v2' }))).rejects.toThrow(/Vendor VEN2 is inactive/);
    await expect(svc.upsertDraft(auditor, put({ posmTypeId: 'pt2' }))).rejects.toThrow(/Element DNG is inactive/);
    await expect(svc.upsertDraft(auditor, put({ state: 'x'.repeat(101) }))).rejects.toThrow(/at most 100/);
    const res = await svc.upload(auditor, xfile([H, ['VEN2', 'Goa', 'GSB', '', 5], ['VEN1', 'Goa', 'DNG', '', 5], ['VEN1', 'y'.repeat(101), 'GSB', '', 5]]));
    expect(res.successCount).toBe(0);
    expect(errRows(res.errorFileBase64!).slice(1).map((r) => r[6])).toEqual([
      'Vendor VEN2 is inactive', 'Element DNG is inactive', 'state must be at most 100 characters',
    ]);
  });

  it('vendor / element codes that collide ignoring case are "ambiguous" row errors', async () => {
    const { svc, db } = makeDb();
    db.vendors.push({ id: 'v5', clientId: 'c1', code: 'ven1', name: 'Clash' });
    db.posmTypes.push({ id: 'pt5', clientId: 'c1', code: 'dng', name: 'Clash', measurement: 'UNIT' });
    const res = await svc.upload(auditor, xfile([H, ['VEN1', 'Goa', 'GSB', '', 5], ['VEN2', 'Goa', 'DNG', '', 5]]));
    expect(errRows(res.errorFileBase64!).slice(1).map((r) => r[6])).toEqual([
      'Ambiguous code: more than one vendor has the code "VEN1" (ignoring case)',
      'Ambiguous code: more than one element has the code "DNG" (ignoring case)',
    ]);
  });

  it('row cap fails fast on the sheet dimension (5,001 data rows → 400, nothing saved)', async () => {
    const { svc, db } = makeDb();
    const rows: unknown[][] = [H];
    for (let i = 0; i < 5001; i++) rows.push(['VEN1', `S${i}`, 'GSB', '', 5]);
    await expect(svc.upload(auditor, xfile(rows))).rejects.toThrow(/Too many rows \(5001\)/);
    expect(db.rates).toHaveLength(0);
  });
});

describe('ElementRatesService — re-audit fixes', () => {
  const H = ['vendor_code', 'state', 'element_code', 'unit', 'rate'];
  it('formatted-but-empty rows never count toward the 5,000-row cap; real sheet row numbers are kept', async () => {
    const { svc } = makeDb();
    const ws = XLSX.utils.aoa_to_sheet([H, ['VEN1', 'Goa', 'GSB', '', 5], [], ['NOPE', 'Goa', 'GSB', '', 5]]);
    ws['!ref'] = 'A1:E9000'; // the sheet "extends" to row 9,000 (formatting) — only 2 data rows
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Rates');
    const res = await svc.upload(auditor, { originalname: 'r.xlsx', buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) } as Express.Multer.File);
    expect(res).toMatchObject({ rowCount: 2, successCount: 1, errorCount: 1 });
    const errs = XLSX.utils.sheet_to_json<unknown[]>(XLSX.read(Buffer.from(res.errorFileBase64!, 'base64'), { type: 'buffer' }).Sheets.Errors, { header: 1 });
    expect(errs[1][0]).toBe(4); // the real sheet row (row 3 was blank)
  });

  it('hard safety cap on an absurd sheet extent', async () => {
    const { svc } = makeDb();
    const ws = XLSX.utils.aoa_to_sheet([H, ['VEN1', 'Goa', 'GSB', '', 5]]);
    ws['!ref'] = 'A1:E300000';
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Rates');
    await expect(
      svc.upload(auditor, { originalname: 'r.xlsx', buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) } as Express.Multer.File),
    ).rejects.toThrow(/spans more than 2,00,000 rows/);
  });

  it('approve reports the real reason first (already approved beats a stale amount)', async () => {
    const { svc } = makeDb();
    const { rate } = await svc.upsertDraft(auditor, put());
    await svc.submit(auditor, rate.id);
    await svc.approve(ho, rate.id, 1250);
    await expect(svc.approve(ho, rate.id, 1)).rejects.toThrow('This rate is already approved.');
  });

  it('state key strips LRM / RLM / soft hyphen too', async () => {
    const { svc } = makeDb();
    const r = (await svc.upsertDraft(auditor, put({ state: '‎Maha­rashtra‏' }))).rate;
    expect(r).toMatchObject({ stateKey: 'maharashtra', state: 'Maharashtra' });
  });
});
