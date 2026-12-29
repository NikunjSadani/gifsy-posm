import * as XLSX from 'xlsx';
import { UsersService } from './users.service';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import type { PrismaService } from '../prisma/prisma.service';
import type { AuthService } from '../auth/auth.service';

/**
 * User bulk-upload proof (email + password login). Bad rows are rejected with a correct,
 * CSV-injection-safe error file (which NEVER echoes a password); good rows are upserted inside a
 * transaction with an ingestion audit entry; and the auth-safety rule holds — an EXISTING email
 * updates only name / phone / promoter / password (never role / vendor).
 */

const HEADERS = ['email', 'name', 'role', 'phone', 'vendor_code', 'promoter_code', 'password'];

function buildXlsxBuffer(dataRows: unknown[][]): Buffer {
  const ws = XLSX.utils.aoa_to_sheet([HEADERS, ...dataRows]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Users');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

function readErrorFile(base64: string): string[][] {
  const buf = Buffer.from(base64, 'base64');
  const wb = XLSX.read(buf, { type: 'buffer' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json<string[]>(ws, { header: 1, defval: '', raw: false }) as string[][];
}

const admin: JwtPayload = {
  sub: 'admin1', role: 'CLIENT_ADMIN', clientId: 'c1', name: 'Admin',
};

/** Multi-auditor split engine mock — the bulk hook must call rebalance ONCE per batch. */
const assignment = { rebalance: jest.fn(), auditorLeft: jest.fn() };
beforeEach(() => {
  assignment.rebalance.mockReset();
  assignment.auditorLeft.mockReset();
});

function makePrisma(opts: {
  vendors?: { id: string; code: string; isActive: boolean }[];
  existing?: { email: string | null; phone: string | null; promoterCode: string | null }[];
  gifsyAdmins?: { email: string }[];
} = {}) {
  const upsert = jest.fn().mockImplementation((args) => ({ __upsert: args }));
  const auditCreate = jest.fn().mockResolvedValue({});
  // Array form (the upsert batch) → []; interactive form (the post-batch rebalance) → run the callback.
  const $transaction = jest.fn((arg: unknown) =>
    typeof arg === 'function' ? (arg as (tx: unknown) => unknown)('TX') : Promise.resolve([]));
  const vendorFindMany = jest.fn().mockResolvedValue(
    opts.vendors ?? [{ id: 'v1', code: 'VC1', isActive: true }],
  );
  const userFindMany = jest.fn().mockImplementation(({ where }: any) => {
    if (where?.role === 'GIFSY_ADMIN') return Promise.resolve(opts.gifsyAdmins ?? []); // operator accounts in-tenant
    if (where?.email?.in) return Promise.resolve((where.email.in as string[]).map((e, i) => ({ id: `u${i}` }))); // post-reset eviction lookup
    return Promise.resolve(opts.existing ?? []); // the existing-logins preload
  });
  const prisma = {
    user: { upsert, findMany: userFindMany },
    vendor: { findMany: vendorFindMany },
    auditLog: { create: auditCreate, createMany: jest.fn().mockImplementation((args) => ({ __createMany: args })) },
    $transaction,
  } as unknown as PrismaService;
  const auth = { invalidateAllSessions: jest.fn() } as unknown as AuthService;
  return { prisma, auth, upsert, auditCreate, $transaction };
}

describe('UsersService.bulkUpload (email + password)', () => {
  it('creates a new vendor-field login, rejects bad rows, returns a sanitised error file', async () => {
    const { prisma, auth, upsert, $transaction } = makePrisma();
    const svc = new UsersService(prisma, auth, assignment as never);

    const buffer = buildXlsxBuffer([
      ['field1@kw.in', 'Field One', 'VENDOR_FIELD', '9811111111', 'VC1', 'P100', 'secretpass'], // good
      ['', 'No Email', 'ASM', '', '', '', ''],                           // bad: missing email
      ['not-an-email', 'Bad Email', 'ASM', '', '', '', ''],              // bad: invalid email
      ['role@kw.in', 'Bad Role', 'WIZARD', '', '', '', ''],              // bad: unknown role
      ['nov@kw.in', 'No Vendor', 'VENDOR_FIELD', '', '', '', ''],        // bad: vendor role w/o vendor_code
      ['ven@kw.in', "=cmd|'/c calc'!A1", 'ASM', '', 'VC1', '', ''],      // bad: ASM must not have vendor_code + malicious name
      ['short@kw.in', 'Short Pw', 'ASM', '', '', '', 'abc'],             // bad: password too short
    ]);

    const res = await svc.bulkUpload(admin, { originalname: 'users.xlsx', buffer } as Express.Multer.File);

    expect(res.rowCount).toBe(7);
    expect(res.successCount).toBe(1);
    expect(res.errorCount).toBe(6);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect($transaction).toHaveBeenCalledTimes(1);
    // 1 upsert + the per-user activity rows (createMany, same transaction) + the batch IMPORT audit row.
    expect($transaction.mock.calls[0][0]).toHaveLength(3);

    // Good row → create keyed on (clientId, email), full payload incl a bcrypt hash.
    const c = upsert.mock.calls[0][0];
    expect(c.where).toEqual({ clientId_email: { clientId: 'c1', email: 'field1@kw.in' } });
    expect(c.create).toMatchObject({ clientId: 'c1', email: 'field1@kw.in', role: 'VENDOR_FIELD', vendorId: 'v1', promoterCode: 'P100' });
    expect(typeof c.create.passwordHash).toBe('string');
    expect(c.create.passwordHash).not.toContain('secretpass'); // hashed, not plaintext
    expect(c.create.mustChangePassword).toBe(true); // admin-set (uploaded) password → forced change

    const rows = readErrorFile(res.errorFileBase64 as string);
    expect(rows[0]).toEqual([
      'row_number', 'email', 'name', 'role', 'phone', 'vendor_code', 'promoter_code', 'asm_id',
      'require_password_change', 'error_remarks',
    ]);
    // The error report has NO password column (a plaintext password is never echoed back).
    expect(rows[0]).not.toContain('password');
    const remarks = rows.slice(1).map((r) => r[r.length - 1]);
    expect(remarks[0]).toMatch(/email is required/i);
    expect(remarks[1]).toMatch(/Invalid email/i);
    expect(remarks[2]).toMatch(/Invalid role/i);
    expect(remarks[3]).toMatch(/requires vendor_code/i);
    expect(remarks[4]).toMatch(/must not have a vendor_code/i);
    expect(remarks[5]).toMatch(/at least/i); // password too short
    // CSV-injection neutralisation on the echoed malicious name.
    const badNameRow = rows.find((r) => r[3] === 'ASM' && r[5] === 'VC1');
    expect(badNameRow?.[2]).toBe("'=cmd|'/c calc'!A1");
  });

  it('AUTH-SAFETY: an existing email updates name/phone/promoter ONLY — never role/vendor, and its PASSWORD cell is ignored', async () => {
    const { prisma, auth, upsert } = makePrisma({
      existing: [{ email: 'field1@kw.in', phone: null, promoterCode: null }],
    });
    const svc = new UsersService(prisma, auth, assignment as never);
    // The row says VENDOR_FIELD + VC1 + a password, but the existing user's role/vendor/password must NOT change.
    const buffer = buildXlsxBuffer([['field1@kw.in', 'Renamed', 'VENDOR_FIELD', '', 'VC1', 'P999', 'newsecret1']]);
    const res = await svc.bulkUpload(admin, { originalname: 'x.xlsx', buffer } as Express.Multer.File);
    const update = upsert.mock.calls[0][0].update;
    expect(update.name).toBe('Renamed');
    expect(update.promoterCode).toBe('P999');
    // Owner decision 2026-12-29: upload passwords apply to NEW users only.
    for (const k of ['passwordHash', 'mustChangePassword', 'failedLoginAttempts', 'lockedUntil', 'role', 'vendorId', 'isActive']) {
      expect(update).not.toHaveProperty(k);
    }
    expect(res.passwordsIgnoredForExisting).toBe(1);
    expect(auth.invalidateAllSessions as unknown as jest.Mock).not.toHaveBeenCalled();
  });

  it('a NEW row with a password → hashed + mustChangePassword; counted as NOT ignored', async () => {
    const { prisma, auth, upsert } = makePrisma();
    const svc = new UsersService(prisma, auth, assignment as never);
    const buffer = buildXlsxBuffer([['fresh@kw.in', 'Fresh', 'ASM', '', '', '', 'firstpass1']]);
    const res = await svc.bulkUpload(admin, { originalname: 'x.xlsx', buffer } as Express.Multer.File);
    const create = upsert.mock.calls[0][0].create;
    expect(typeof create.passwordHash).toBe('string');
    expect(create.mustChangePassword).toBe(true);
    expect(res.passwordsIgnoredForExisting).toBe(0);
  });

  it('a NEW row WITHOUT a password value → no hash, no mustChangePassword', async () => {
    const { prisma, auth, upsert } = makePrisma();
    const svc = new UsersService(prisma, auth, assignment as never);
    const buffer = buildXlsxBuffer([['nopw@kw.in', 'No Pw', 'ASM', '', '', '', '']]);
    await svc.bulkUpload(admin, { originalname: 'x.xlsx', buffer } as Express.Multer.File);
    const create = upsert.mock.calls[0][0].create;
    expect(create).not.toHaveProperty('passwordHash');
    expect(create).not.toHaveProperty('mustChangePassword');
  });

  it('a sheet with NO password column at all → neither a new nor an existing row gets a hash / mustChangePassword', async () => {
    const { prisma, auth, upsert } = makePrisma({ existing: [{ email: 'old@kw.in', phone: null, promoterCode: null }] });
    const svc = new UsersService(prisma, auth, assignment as never);
    const ws = XLSX.utils.aoa_to_sheet([['email', 'name', 'role'], ['new2@kw.in', 'New', 'ASM'], ['old@kw.in', 'Old', 'ASM']]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Users');
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const res = await svc.bulkUpload(admin, { originalname: 'x.xlsx', buffer } as Express.Multer.File);
    expect(res.successCount).toBe(2);
    for (const call of upsert.mock.calls) {
      for (const branch of [call[0].create, call[0].update]) {
        expect(branch).not.toHaveProperty('passwordHash');
        expect(branch).not.toHaveProperty('mustChangePassword');
      }
    }
    expect(res.passwordsIgnoredForExisting).toBe(0);
  });

  it('a blank password/promoter on an existing user PRESERVES current values (not written)', async () => {
    const { prisma, auth, upsert } = makePrisma({
      existing: [{ email: 'a@kw.in', phone: null, promoterCode: 'KEEP' }],
    });
    const svc = new UsersService(prisma, auth, assignment as never);
    const buffer = buildXlsxBuffer([['a@kw.in', 'Renamed', 'ASM', '', '', '', '']]);
    await svc.bulkUpload(admin, { originalname: 'x.xlsx', buffer } as Express.Multer.File);
    expect(upsert.mock.calls[0][0].update).toEqual({ name: 'Renamed' }); // no password/promoter/phone keys
  });

  it('rejects a within-file duplicate email', async () => {
    const { prisma, auth } = makePrisma();
    const svc = new UsersService(prisma, auth, assignment as never);
    const buffer = buildXlsxBuffer([
      ['dup@kw.in', 'A', 'ASM', '', '', '', ''],
      ['DUP@kw.in', 'B', 'ASM', '', '', '', ''], // same email, different case
    ]);
    const res = await svc.bulkUpload(admin, { originalname: 'x.xlsx', buffer } as Express.Multer.File);
    expect(res.successCount).toBe(1);
    const remarks = readErrorFile(res.errorFileBase64 as string).slice(1).map((r) => r[r.length - 1]);
    expect(remarks[0]).toMatch(/Duplicate email/i);
  });

  it('rejects a promoter code held by a DIFFERENT existing user', async () => {
    const { prisma, auth } = makePrisma({
      existing: [{ email: 'other@kw.in', phone: null, promoterCode: 'P100' }],
    });
    const svc = new UsersService(prisma, auth, assignment as never);
    const buffer = buildXlsxBuffer([['new@kw.in', 'New', 'ASM', '', '', 'P100', '']]);
    const res = await svc.bulkUpload(admin, { originalname: 'x.xlsx', buffer } as Express.Multer.File);
    expect(res.successCount).toBe(0);
    const remarks = readErrorFile(res.errorFileBase64 as string).slice(1).map((r) => r[r.length - 1]);
    expect(remarks[0]).toMatch(/already assigned to another user/i);
  });

  it('rejects an unknown / inactive vendor code', async () => {
    const { prisma, auth } = makePrisma({ vendors: [{ id: 'v1', code: 'VC1', isActive: false }] });
    const svc = new UsersService(prisma, auth, assignment as never);
    const buffer = buildXlsxBuffer([
      ['a@kw.in', 'A', 'VENDOR_FIELD', '', 'NOPE', '', ''], // unknown
      ['b@kw.in', 'B', 'VENDOR_FIELD', '', 'VC1', '', ''],  // inactive
    ]);
    const res = await svc.bulkUpload(admin, { originalname: 'x.xlsx', buffer } as Express.Multer.File);
    expect(res.successCount).toBe(0);
    const remarks = readErrorFile(res.errorFileBase64 as string).slice(1).map((r) => r[r.length - 1]);
    expect(remarks[0]).toMatch(/not found/i);
    expect(remarks[1]).toMatch(/inactive/i);
  });

  it('rejects a row whose email is a platform-operator (GIFSY_ADMIN) account — no overwrite', async () => {
    const { prisma, auth, upsert } = makePrisma({ gifsyAdmins: [{ email: 'op@kw.in' }] });
    const svc = new UsersService(prisma, auth, assignment as never);
    const buffer = buildXlsxBuffer([['op@kw.in', 'Takeover', 'CLIENT_ADMIN', '', '', '', 'hacked12345']]);
    const res = await svc.bulkUpload(admin, { originalname: 'x.xlsx', buffer } as Express.Multer.File);
    expect(res.successCount).toBe(0);
    expect(upsert).not.toHaveBeenCalled();
    const remarks = readErrorFile(res.errorFileBase64 as string).slice(1).map((r) => r[r.length - 1]);
    expect(remarks[0]).toMatch(/platform operator/i);
  });

  it('a password on an EXISTING email is ignored: no eviction, no extra ops in the batch, counted', async () => {
    const { prisma, auth, $transaction } = makePrisma({ existing: [{ email: 'field1@kw.in', phone: null, promoterCode: null }] });
    const svc = new UsersService(prisma, auth, assignment as never);
    const buffer = buildXlsxBuffer([['field1@kw.in', 'Field One', 'ASM', '', '', '', 'resetpass123']]);
    const res = await svc.bulkUpload(admin, { originalname: 'x.xlsx', buffer } as Express.Multer.File);
    expect(auth.invalidateAllSessions as unknown as jest.Mock).not.toHaveBeenCalled();
    // upsert + batch IMPORT audit — nothing else (no session / reset-link writes; the id-less fixture
    // writes no per-user activity row).
    expect($transaction.mock.calls[0][0]).toHaveLength(2);
    expect(res.passwordsIgnoredForExisting).toBe(1);
  });

  it('throws when a required column (email) is missing', async () => {
    const { prisma, auth } = makePrisma();
    const svc = new UsersService(prisma, auth, assignment as never);
    const ws = XLSX.utils.aoa_to_sheet([['name', 'role'], ['A', 'ASM']]); // no email
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Users');
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    await expect(
      svc.bulkUpload(admin, { originalname: 'x.xlsx', buffer } as Express.Multer.File),
    ).rejects.toThrow(/Missing required columns/i);
  });

  it('buildUploadTemplate returns a valid .xlsx whose only row is the header contract', () => {
    const { prisma, auth } = makePrisma();
    const svc = new UsersService(prisma, auth, assignment as never);
    const buf = svc.buildUploadTemplate();
    expect(buf[0]).toBe(0x50);
    expect(buf[1]).toBe(0x4b);
    const wb = XLSX.read(buf, { type: 'buffer' });
    const rows = XLSX.utils.sheet_to_json<string[]>(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '', raw: false }) as string[][];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual([
      'email', 'name', 'role', 'phone', 'vendor_code', 'promoter_code', 'asm_id', 'password', 'require_password_change',
    ]);
  });

  it('F8: an un-assumed GIFSY_ADMIN is refused (400), no parsing/DB work', async () => {
    const { prisma, auth, upsert } = makePrisma();
    const svc = new UsersService(prisma, auth, assignment as never);
    const gifsy = { sub: 'op1', role: 'GIFSY_ADMIN', clientId: 'gifsy', name: 'Op' } as unknown as JwtPayload;
    const buffer = buildXlsxBuffer([['a@kw.in', 'A', 'ASM', '', '', '', '']]);
    await expect(
      svc.bulkUpload(gifsy, { originalname: 'x.xlsx', buffer } as Express.Multer.File),
    ).rejects.toThrow(/Assume a tenant/i);
    expect(upsert).not.toHaveBeenCalled();
  });

  // ── asm_id — optional, informational, non-auth-sensitive label (WS-B) ─────────────
  // Build a sheet that carries an asm_id column (the shared HEADERS above omits it).
  const ASM_HEADERS = ['email', 'name', 'role', 'phone', 'vendor_code', 'promoter_code', 'asm_id', 'password'];
  function buildAsmSheet(dataRows: unknown[][]): Buffer {
    const ws = XLSX.utils.aoa_to_sheet([ASM_HEADERS, ...dataRows]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Users');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }

  it('parses asm_id and writes it on CREATE (new email)', async () => {
    const { prisma, auth, upsert } = makePrisma();
    const svc = new UsersService(prisma, auth, assignment as never);
    const buffer = buildAsmSheet([['new@kw.in', 'New', 'ASM', '', '', '', 'ASM-42', '']]);
    const res = await svc.bulkUpload(admin, { originalname: 'x.xlsx', buffer } as Express.Multer.File);
    expect(res.successCount).toBe(1);
    expect(upsert.mock.calls[0][0].create).toMatchObject({ asmIdCode: 'ASM-42' });
  });

  it('asm_id IS written on the existing-user UPDATE branch (informational, decided policy)', async () => {
    const { prisma, auth, upsert } = makePrisma({
      existing: [{ email: 'a@kw.in', phone: null, promoterCode: null }],
    });
    const svc = new UsersService(prisma, auth, assignment as never);
    const buffer = buildAsmSheet([['a@kw.in', 'Renamed', 'ASM', '', '', '', 'ASM-9', '']]);
    await svc.bulkUpload(admin, { originalname: 'x.xlsx', buffer } as Express.Multer.File);
    const update = upsert.mock.calls[0][0].update;
    expect(update).toMatchObject({ name: 'Renamed', asmIdCode: 'ASM-9' });
    // Auth-sensitive fields still never change on update.
    expect(update).not.toHaveProperty('role');
    expect(update).not.toHaveProperty('vendorId');
  });

  it('a blank asm_id on an existing user PRESERVES the current value (not written)', async () => {
    const { prisma, auth, upsert } = makePrisma({
      existing: [{ email: 'a@kw.in', phone: null, promoterCode: null }],
    });
    const svc = new UsersService(prisma, auth, assignment as never);
    const buffer = buildAsmSheet([['a@kw.in', 'Renamed', 'ASM', '', '', '', '', '']]);
    await svc.bulkUpload(admin, { originalname: 'x.xlsx', buffer } as Express.Multer.File);
    expect(upsert.mock.calls[0][0].update).toEqual({ name: 'Renamed' }); // no asmIdCode key
  });

  it('the error file echoes asm_id for a rejected row', async () => {
    const { prisma, auth } = makePrisma();
    const svc = new UsersService(prisma, auth, assignment as never);
    const buffer = buildAsmSheet([['', 'No Email', 'ASM', '', '', '', 'ASM-7', '']]); // missing email → rejected
    const res = await svc.bulkUpload(admin, { originalname: 'x.xlsx', buffer } as Express.Multer.File);
    const rows = readErrorFile(res.errorFileBase64 as string);
    const asmIdx = rows[0].indexOf('asm_id');
    expect(asmIdx).toBeGreaterThan(-1);
    expect(rows[1][asmIdx]).toBe('ASM-7');
  });
});

describe('UsersService.bulkUpload — multi-auditor rebalance (MULTI-AUDITOR-PLAN §4.2)', () => {
  it('several NEW auditors in one file → ONE rebalance after the batch (not per row)', async () => {
    const { prisma, auth, $transaction } = makePrisma();
    const svc = new UsersService(prisma, auth, assignment as never);
    const buffer = buildXlsxBuffer([
      ['aud1@kw.in', 'Aud One', 'AUDITOR', '', '', '', ''],
      ['aud2@kw.in', 'Aud Two', 'AUDITOR', '', '', '', ''],
      ['aud3@kw.in', 'Aud Three', 'auditor', '', '', '', ''],
      ['asm@kw.in', 'Asm', 'ASM', '', '', '', ''],
    ]);
    await svc.bulkUpload(admin, { originalname: 'u.xlsx', buffer } as Express.Multer.File);
    expect(assignment.rebalance).toHaveBeenCalledTimes(1);
    expect(assignment.rebalance).toHaveBeenCalledWith('TX', 'c1', 'admin1');
    // The batch first (array), then the rebalance in its own interactive transaction.
    expect(Array.isArray($transaction.mock.calls[0][0])).toBe(true);
    expect(typeof $transaction.mock.calls[1][0]).toBe('function');
  });

  it('an EXISTING auditor email in the file (update branch) → no rebalance (role/active never change)', async () => {
    const { prisma, auth } = makePrisma({ existing: [{ email: 'aud1@kw.in', phone: null, promoterCode: null, role: 'AUDITOR' } as never] });
    const svc = new UsersService(prisma, auth, assignment as never);
    const buffer = buildXlsxBuffer([['aud1@kw.in', 'Renamed', 'AUDITOR', '', '', '', '']]);
    await svc.bulkUpload(admin, { originalname: 'u.xlsx', buffer } as Express.Multer.File);
    expect(assignment.rebalance).not.toHaveBeenCalled();
  });

  it('no auditor rows → no rebalance', async () => {
    const { prisma, auth } = makePrisma();
    const svc = new UsersService(prisma, auth, assignment as never);
    const buffer = buildXlsxBuffer([['asm@kw.in', 'Asm', 'ASM', '', '', '', '']]);
    await svc.bulkUpload(admin, { originalname: 'u.xlsx', buffer } as Express.Multer.File);
    expect(assignment.rebalance).not.toHaveBeenCalled();
  });

  it('a rebalance failure after the batch committed is LOUD but keeps the normal result (counts + error file)', async () => {
    const { prisma, auth } = makePrisma();
    assignment.rebalance.mockRejectedValueOnce(new Error('lock timeout'));
    const svc = new UsersService(prisma, auth, assignment as never);
    const errSpy = jest.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);
    const buffer = buildXlsxBuffer([
      ['aud1@kw.in', 'Aud One', 'AUDITOR', '', '', '', ''],
      ['', 'No Email', 'ASM', '', '', '', ''], // bad row → the error file must survive the rebalance failure
    ]);
    const res = await svc.bulkUpload(admin, { originalname: 'u.xlsx', buffer } as Express.Multer.File);
    expect(res).toMatchObject({ rowCount: 2, successCount: 1, errorCount: 1, rebalanceFailed: true });
    expect(res.errorFileBase64).toEqual(expect.any(String));
    expect(res.rebalanceMessage).toMatch(/users were saved, but pending installations could not be shared out/i);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('lock timeout'));
  });

  it('a successful rebalance reports rebalanceFailed: false and no message', async () => {
    const { prisma, auth } = makePrisma();
    assignment.rebalance.mockResolvedValueOnce({ moved: 0, unassigned: 0 });
    const svc = new UsersService(prisma, auth, assignment as never);
    const buffer = buildXlsxBuffer([['aud1@kw.in', 'Aud One', 'AUDITOR', '', '', '', '']]);
    const res = await svc.bulkUpload(admin, { originalname: 'u.xlsx', buffer } as Express.Multer.File);
    expect(res).toMatchObject({ rebalanceFailed: false, rebalanceMessage: null });
  });
});

describe('UsersService.bulkUpload — require_password_change column (owner decision 7)', () => {
  const RPC_HEADERS = ['email', 'name', 'role', 'password', 'Require_Password_Change']; // header case-insensitive
  function buildRpcSheet(dataRows: unknown[][], headers: string[] = RPC_HEADERS): Buffer {
    const ws = XLSX.utils.aoa_to_sheet([headers, ...dataRows]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Users');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }
  const upload = (svc: UsersService, buffer: Buffer) =>
    svc.bulkUpload(admin, { originalname: 'x.xlsx', buffer } as Express.Multer.File);

  it.each([
    ['no', false], ['NO', false], ['  n ', false], ['false', false], ['FALSE', false], ['0', false],
    ['yes', true], ['Y', true], ['true', true], ['1', true], ['', true], ['   ', true],
  ])('a NEW row with a password and require_password_change "%s" → mustChangePassword %s', async (cell, expected) => {
    const { prisma, auth, upsert } = makePrisma();
    const svc = new UsersService(prisma, auth, assignment as never);
    const res = await upload(svc, buildRpcSheet([['fe1@kw.in', 'FE One', 'ASM', 'easypass1', cell]]));
    expect(res.successCount).toBe(1);
    expect(res.errorCount).toBe(0);
    const create = upsert.mock.calls[0][0].create;
    expect(typeof create.passwordHash).toBe('string');
    expect(create.mustChangePassword).toBe(expected);
    // Owner decision 8: "no" also means no forgot-password email for this login.
    expect(create.emailResetAllowed).toBe(expected);
  });

  it('real Excel boolean / number cells (FALSE / 0, TRUE / 1) are read like the text values', async () => {
    const { prisma, auth, upsert } = makePrisma();
    const svc = new UsersService(prisma, auth, assignment as never);
    const res = await upload(svc, buildRpcSheet([
      ['b1@kw.in', 'B1', 'ASM', 'easypass1', false],
      ['b2@kw.in', 'B2', 'ASM', 'easypass1', 0],
      ['b3@kw.in', 'B3', 'ASM', 'easypass1', true],
      ['b4@kw.in', 'B4', 'ASM', 'easypass1', 1],
    ]));
    expect(res.successCount).toBe(4);
    expect(upsert.mock.calls.map((c) => c[0].create.mustChangePassword)).toEqual([false, false, true, true]);
  });

  it('an unrecognised value rejects THAT row with a clear error (echoed in the report); good rows still saved', async () => {
    const { prisma, auth, upsert } = makePrisma();
    const svc = new UsersService(prisma, auth, assignment as never);
    const res = await upload(svc, buildRpcSheet([
      ['bad@kw.in', 'Bad', 'ASM', 'easypass1', 'maybe'],
      ['ok@kw.in', 'Ok', 'ASM', 'easypass1', 'no'],
    ]));
    expect(res.successCount).toBe(1);
    expect(res.errorCount).toBe(1);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert.mock.calls[0][0].create).toMatchObject({ email: 'ok@kw.in', mustChangePassword: false });
    const rows = readErrorFile(res.errorFileBase64 as string);
    const idx = rows[0].indexOf('require_password_change');
    expect(idx).toBeGreaterThan(-1);
    expect(rows[1][idx]).toBe('maybe');
    expect(rows[1][rows[1].length - 1]).toBe('require_password_change must be yes or no');
    expect(rows[0]).not.toContain('password'); // still never echoes the password
  });

  it('an invalid value is rejected even on a row with no password / an existing email (never silently read as yes)', async () => {
    const { prisma, auth, upsert } = makePrisma({ existing: [{ email: 'old@kw.in', phone: null, promoterCode: null }] });
    const svc = new UsersService(prisma, auth, assignment as never);
    const res = await upload(svc, buildRpcSheet([
      ['nopw@kw.in', 'No Pw', 'ASM', '', 'nah'],
      ['old@kw.in', 'Old', 'ASM', '', 'x'],
    ]));
    expect(res.successCount).toBe(0);
    expect(res.errorCount).toBe(2);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('column ABSENT → default yes: a new login with a password is forced to change', async () => {
    const { prisma, auth, upsert } = makePrisma();
    const svc = new UsersService(prisma, auth, assignment as never);
    await upload(svc, buildRpcSheet([['fe2@kw.in', 'FE Two', 'ASM', 'easypass1']], ['email', 'name', 'role', 'password']));
    expect(upsert.mock.calls[0][0].create.mustChangePassword).toBe(true);
  });

  it('"no" on a NEW row WITHOUT a password → no hash and no mustChangePassword key (nothing to change)', async () => {
    const { prisma, auth, upsert } = makePrisma();
    const svc = new UsersService(prisma, auth, assignment as never);
    await upload(svc, buildRpcSheet([['nopw@kw.in', 'No Pw', 'ASM', '', 'no']]));
    const create = upsert.mock.calls[0][0].create;
    expect(create).not.toHaveProperty('passwordHash');
    expect(create).not.toHaveProperty('mustChangePassword');
    expect(create).not.toHaveProperty('emailResetAllowed');
  });

  it('"no" on an EXISTING email → the update branch never touches password / mustChangePassword / emailResetAllowed', async () => {
    const { prisma, auth, upsert } = makePrisma({ existing: [{ email: 'old@kw.in', phone: null, promoterCode: null }] });
    const svc = new UsersService(prisma, auth, assignment as never);
    const res = await upload(svc, buildRpcSheet([['old@kw.in', 'Old', 'ASM', 'easypass1', 'no']]));
    const update = upsert.mock.calls[0][0].update;
    expect(update).not.toHaveProperty('passwordHash');
    expect(update).not.toHaveProperty('mustChangePassword');
    expect(update).not.toHaveProperty('emailResetAllowed');
    expect(res.passwordsIgnoredForExisting).toBe(1);
  });

  it('the per-user CREATE activity row records passwordChangeRequired (only when a password was set)', async () => {
    const { prisma, auth, $transaction } = makePrisma();
    const svc = new UsersService(prisma, auth, assignment as never);
    await upload(svc, buildRpcSheet([
      ['a1@kw.in', 'A1', 'ASM', 'easypass1', 'no'],
      ['a2@kw.in', 'A2', 'ASM', 'easypass1', ''],
      ['a3@kw.in', 'A3', 'ASM', '', 'no'],
    ]));
    const ops = $transaction.mock.calls[0][0] as { __createMany?: { data: { metadata: Record<string, unknown> }[] } }[];
    const metas = ops.find((o) => o.__createMany)!.__createMany!.data.map((d) => d.metadata);
    expect(metas[0]).toMatchObject({ passwordSet: true, passwordChangeRequired: false });
    expect(metas[1]).toMatchObject({ passwordSet: true, passwordChangeRequired: true });
    expect(metas[2]).toMatchObject({ passwordSet: false });
    expect(metas[2]).not.toHaveProperty('passwordChangeRequired');
  });
});

describe('UsersService.bulkUpload — a role change on an EXISTING login is never silent', () => {
  it('existing ASM uploaded as AUDITOR → other fields still saved, role untouched, error row "Role not changed by upload — use Edit user"', async () => {
    const { prisma, auth, upsert } = makePrisma({
      existing: [{ id: 'u9', email: 'asm@kw.in', name: 'Old', phone: null, promoterCode: null, role: 'ASM' } as never],
    });
    const svc = new UsersService(prisma, auth, assignment as never);
    const buffer = buildXlsxBuffer([['asm@kw.in', 'New Name', 'AUDITOR', '', '', '', '']]);
    const res = await svc.bulkUpload(admin, { originalname: 'u.xlsx', buffer } as Express.Multer.File);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert.mock.calls[0][0].update).toMatchObject({ name: 'New Name' });
    expect(upsert.mock.calls[0][0].update).not.toHaveProperty('role');
    expect(res.errorCount).toBe(1);
    const rows = readErrorFile(res.errorFileBase64 as string);
    expect(rows[1][rows[1].length - 1]).toBe('Role not changed by upload — use Edit user');
    expect(assignment.rebalance).not.toHaveBeenCalled();
  });

  it('existing login uploaded with the SAME role (any case) → no error row', async () => {
    const { prisma, auth } = makePrisma({
      existing: [{ id: 'u9', email: 'asm@kw.in', name: 'Old', phone: null, promoterCode: null, role: 'ASM' } as never],
    });
    const svc = new UsersService(prisma, auth, assignment as never);
    const buffer = buildXlsxBuffer([['asm@kw.in', 'New Name', 'asm', '', '', '', '']]);
    const res = await svc.bulkUpload(admin, { originalname: 'u.xlsx', buffer } as Express.Multer.File);
    expect(res.errorCount).toBe(0);
    expect(res.errorFileBase64).toBeNull();
  });
});
