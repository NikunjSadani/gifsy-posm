// Unit tests — PasswordService (forgot / reset / change password; docs/plans/FORGOT-PASSWORD-PLAN.md).
//
// Uses a small STATEFUL in-memory Prisma fake (users, reset tokens, sessions, audit rows) so the real
// AuthService kill-switch helpers + the guarded single-use claim are exercised for real. Transactions
// are serialised (like Postgres row locks — incl. the forgot-password `SELECT … FOR UPDATE`) and roll
// back on throw. Dates are always computed relative to now — never a hardcoded date.
//
// Run: npx jest src/auth/password.service.spec.ts

import { BadRequestException, ConflictException, UnauthorizedException } from '@nestjs/common';
import * as crypto from 'crypto';
import { AuthService } from './auth.service';
import {
  PasswordService, FORGOT_PASSWORD_RESPONSE, RESET_LINK_INVALID, RESET_LINK_INVALID_CODE, WRONG_CURRENT_PASSWORD,
  SAME_AS_CURRENT_PASSWORD, PASSWORD_CHANGED_ELSEWHERE, hashResetToken,
} from './password.service';
import { FORGOT_PASSWORD_MIN_RESPONSE_MS, RESET_LINK_REUSE_WINDOW_MS } from './auth.constants';
import { comparePassword, hashPassword, PASSWORD_MIN_MESSAGE } from '../common/password';

const sha256 = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

type U = Record<string, any>;
const t = (d: unknown) => (d instanceof Date ? d.getTime() : NaN);
function makeDb() {
  let state = {
    users: [] as U[], tokens: [] as U[], sessions: [] as U[], audits: [] as U[],
    vendors: [{ id: 'v1', isActive: true }] as U[],
  };
  let seq = 0;
  const id = (p: string) => `${p}_${++seq}`;
  const match = (row: U, where: U = {}): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'OR') return (v as U[]).some((w) => match(row, w));
      const cur = row[k] ?? null;
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        if ('not' in v) return cur !== v.not;
        if ('notIn' in v) return !(v.notIn as unknown[]).includes(cur);
        if ('in' in v) return (v.in as unknown[]).includes(cur);
        return Object.entries(v).every(([op, x]) => {
          if (op === 'gt') return t(cur) > t(x);
          if (op === 'lt') return t(cur) < t(x);
          if (op === 'lte') return t(cur) <= t(x);
          throw new Error(`fake: unsupported op ${op}`);
        });
      }
      return cur === v;
    });
  const apply = (row: U, data: U) => {
    for (const [k, v] of Object.entries(data)) {
      if (v && typeof v === 'object' && 'increment' in v) row[k] = (row[k] ?? 0) + v.increment;
      else row[k] = v;
    }
  };
  let lock: Promise<void> = Promise.resolve();
  const clone = () => JSON.parse(JSON.stringify(state), (_k, v) =>
    typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) ? new Date(v) : v);
  const updateMany = (rows: () => U[]) => jest.fn(async ({ where, data }: U) => {
    const hit = rows().filter((x) => match(x, where));
    hit.forEach((x) => apply(x, data));
    return { count: hit.length };
  });

  const db: any = {
    get state() { return state; },
    user: {
      findFirst: jest.fn(async ({ where }: U) => {
        const u = state.users.find((x) => match(x, where));
        return u ? { ...u, client: { name: 'Kwality' } } : null;
      }),
      findUnique: jest.fn(async ({ where }: U) => { const u = state.users.find((x) => x.id === where.id); return u ? { ...u } : null; }),
      update: jest.fn(async ({ where, data }: U) => {
        const u = state.users.find((x) => x.id === where.id);
        if (!u) throw new Error('not found');
        apply(u, data);
        return { ...u };
      }),
      updateMany: updateMany(() => state.users),
    },
    passwordResetToken: {
      findUnique: jest.fn(async ({ where }: U) => {
        const tk = state.tokens.find((x) => x.tokenHash === where.tokenHash);
        if (!tk) return null;
        return { ...tk, user: { ...state.users.find((u) => u.id === tk.userId) } };
      }),
      findFirst: jest.fn(async ({ where }: U) => state.tokens.find((x) => match(x, where)) ?? null),
      create: jest.fn(async ({ data }: U) => { const tk = { id: id('prt'), usedAt: null, createdAt: new Date(), ...data }; state.tokens.push(tk); return tk; }),
      updateMany: updateMany(() => state.tokens),
      deleteMany: jest.fn(async ({ where }: U) => {
        const before = state.tokens.length;
        state.tokens = state.tokens.filter((x) => !match(x, where));
        return { count: before - state.tokens.length };
      }),
    },
    userSession: {
      create: jest.fn(async ({ data }: U) => {
        const s = { revokedAt: null, rotatedFromId: null, createdAt: new Date(), ...data };
        state.sessions.push(s);
        return s;
      }),
      findMany: jest.fn(async ({ where }: U) => state.sessions.filter((x) => match(x, where)).map((s) => ({ id: s.id }))),
      updateMany: updateMany(() => state.sessions),
    },
    vendor: {
      findUnique: jest.fn(async ({ where }: U) => { const v = state.vendors.find((x) => x.id === where.id); return v ? { ...v } : null; }),
    },
    auditLog: { create: jest.fn(async ({ data }: U) => { state.audits.push(data); return data; }) },
    $queryRaw: jest.fn(async () => []),
    /** True while a transaction callback is running (proves a write happened INSIDE the tx). */
    inTx: false,
    $transaction: jest.fn(async (fn: (tx: any) => Promise<unknown>) => {
      const prev = lock;
      let release!: () => void;
      lock = new Promise<void>((r) => (release = r));
      await prev;
      const snapshot = clone();
      db.inTx = true;
      try {
        return await fn(db);
      } catch (e) {
        state = snapshot;
        throw e;
      } finally {
        db.inTx = false;
        release();
      }
    }),
  };
  return db;
}

const OLD_PW = 'old-password-1';
const NEW_PW = 'brand-new-password-2';

describe('PasswordService', () => {
  let db: ReturnType<typeof makeDb>;
  let svc: PasswordService;
  let auth: AuthService;
  let cfg: Record<string, string | undefined>;
  const msg91 = { sendEmail: jest.fn() };
  let oldHash: string;

  beforeAll(async () => { oldHash = await hashPassword(OLD_PW); });

  const addUser = (over: U = {}) => {
    const u = {
      id: `u${db.state.users.length + 1}`, clientId: 'c1', email: 'rep@kwality.in', name: 'Rep One', role: 'VENDOR_FIELD',
      passwordHash: oldHash, isActive: true, failedLoginAttempts: 0, lockedUntil: null, mustChangePassword: false,
      emailResetAllowed: true, sessionsInvalidBefore: null, vendorId: 'v1', phone: null, ...over,
    };
    db.state.users.push(u);
    return u;
  };
  const addSession = (userId: string, sid: string, over: U = {}) => {
    const s: U = {
      id: sid, userId, revokedAt: null, rotatedFromId: null,
      createdAt: new Date(Date.now() - HOUR), expiresAt: new Date(Date.now() + DAY), ...over,
    };
    db.state.sessions.push(s);
    return s;
  };
  /** Age every token row so the 5-minute "recent link" rule no longer applies. */
  const ageTokens = () => db.state.tokens.forEach((tk: U) => { tk.createdAt = new Date(Date.now() - RESET_LINK_REUSE_WINDOW_MS - 1_000); });
  /** Issue a link for `email` and return the raw token captured from the emailed link. */
  const issueLink = async (email = 'rep@kwality.in') => {
    ageTokens();
    msg91.sendEmail.mockClear();
    await svc.requestReset('c1', email);
    const html: string = msg91.sendEmail.mock.calls[0][0].html;
    const m = /reset-password#token=([A-Za-z0-9_-]+)/.exec(html);
    return decodeURIComponent(m![1]);
  };

  beforeEach(() => {
    db = makeDb();
    cfg = { APP_PUBLIC_URL: 'https://kwalityvisibility.gifsy.in', NODE_ENV: 'production', MSG91_SMTP_PASS: 'x', JWT_SECRET: 's' };
    const config = { get: (k: string) => cfg[k] } as any;
    auth = new AuthService(db, { sign: () => 'access.jwt' } as any, config);
    msg91.sendEmail.mockReset();
    msg91.sendEmail.mockResolvedValue(undefined);
    svc = new PasswordService(db, auth, msg91 as any, config);
    svc.minResponseMs = 0;
  });

  // ── forgot-password ──────────────────────────────────────────────────────────
  describe('requestReset (POST /auth/forgot-password)', () => {
    it('the production floor is 5 s', () => {
      expect(FORGOT_PASSWORD_MIN_RESPONSE_MS).toBe(5_000);
      expect(new PasswordService(db, auth, msg91 as any, {} as any).minResponseMs).toBe(5_000);
    });

    it('known active user → {ok:true}; ONE email; only the HASH + the sent-to email are stored; 24 h expiry', async () => {
      addUser();
      const before = Date.now();
      const res = await svc.requestReset('c1', '  REP@Kwality.in ');
      expect(res).toEqual({ ok: true });
      expect(msg91.sendEmail).toHaveBeenCalledTimes(1);
      const mail = msg91.sendEmail.mock.calls[0][0];
      expect(mail.to).toEqual(['rep@kwality.in']);
      const m = /https:\/\/kwalityvisibility\.gifsy\.in\/auth\/reset-password#token=([A-Za-z0-9_-]+)/.exec(mail.html);
      expect(m).not.toBeNull();
      const token = decodeURIComponent(m![1]);
      expect(Buffer.from(token, 'base64url').length).toBe(32);
      const [row] = db.state.tokens;
      expect(row.tokenHash).toBe(sha256(token));
      expect(row.sentToEmail).toBe('rep@kwality.in');
      expect(JSON.stringify(db.state)).not.toContain(token); // plaintext never stored
      const ttl = row.expiresAt.getTime() - before;
      expect(ttl).toBeGreaterThanOrEqual(24 * HOUR - 5_000);
      expect(ttl).toBeLessThanOrEqual(24 * HOUR + 5_000);
      expect(row.usedAt).toBeNull();
      expect(db.$queryRaw).toHaveBeenCalledTimes(1); // the user row was locked
    });

    it.each([
      ['unknown email', () => undefined, 'nobody@kwality.in'],
      ['inactive user', () => addUser({ isActive: false }), 'rep@kwality.in'],
      ['user with no password (login disabled by admin)', () => addUser({ passwordHash: null }), 'rep@kwality.in'],
      ['same email in ANOTHER tenant', () => addUser({ clientId: 'other' }), 'rep@kwality.in'],
    ])('%s → the IDENTICAL response, no email, no token', async (_l, seed, email) => {
      seed();
      const res = await svc.requestReset('c1', email);
      expect(res).toEqual(FORGOT_PASSWORD_RESPONSE);
      expect(msg91.sendEmail).not.toHaveBeenCalled();
      expect(db.state.tokens).toHaveLength(0);
    });

    it('CONSTANT timing: known, unknown, and a known user whose SMTP hangs all return at the floor', async () => {
      addUser();
      addUser({ id: 'slow', email: 'slow@kwality.in' });
      svc.minResponseMs = 150;
      jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
      let slowSend: Promise<void> | null = null;
      msg91.sendEmail.mockImplementation(({ to }: U) => {
        if (to[0] !== 'slow@kwality.in') return Promise.resolve();
        slowSend = new Promise<void>((r) => setTimeout(r, 600));
        return slowSend;
      });
      for (const email of ['rep@kwality.in', 'nobody@kwality.in', 'slow@kwality.in']) {
        const t0 = Date.now();
        await svc.requestReset('c1', email);
        const took = Date.now() - t0;
        expect(took).toBeGreaterThanOrEqual(140);
        expect(took).toBeLessThan(450); // the 600 ms send did NOT stretch the response
      }
      // Let the background send finish inside the test — a timer left running past the suite is what
      // made Jest warn that the worker did not exit.
      await slowSend;
    });

    it('a send that FAILS after the floor is logged at ERROR in the background (never unhandled)', async () => {
      addUser();
      svc.minResponseMs = 50;
      const unhandled = jest.fn();
      process.on('unhandledRejection', unhandled);
      const err = jest.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);
      jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
      msg91.sendEmail.mockImplementation(() => new Promise<void>((_r, rej) => setTimeout(() => rej(new Error('SMTP timeout')), 200)));
      await expect(svc.requestReset('c1', 'rep@kwality.in')).resolves.toEqual({ ok: true });
      expect(err).not.toHaveBeenCalled(); // returned before the send settled
      await new Promise((r) => setTimeout(r, 300));
      expect(err).toHaveBeenCalledWith(expect.stringContaining('could NOT be sent'));
      expect(err).toHaveBeenCalledWith(expect.stringContaining('SMTP timeout'));
      process.off('unhandledRejection', unhandled);
      expect(unhandled).not.toHaveBeenCalled();
    });

    it('a link issued < 5 min ago → NO new link, NO email, same generic response', async () => {
      addUser();
      await svc.requestReset('c1', 'rep@kwality.in');
      msg91.sendEmail.mockClear();
      await expect(svc.requestReset('c1', 'rep@kwality.in')).resolves.toEqual({ ok: true });
      expect(msg91.sendEmail).not.toHaveBeenCalled();
      expect(db.state.tokens).toHaveLength(1);
      expect(db.state.tokens[0].usedAt).toBeNull(); // the first link is NOT churned out from under the user
    });

    it('a REPEAT (flagged by the throttle layer) does no link work at all — known or unknown email, same answer', async () => {
      addUser();
      for (const email of ['rep@kwality.in', 'nobody@kwality.in']) {
        await expect(svc.requestReset('c1', email, { repeat: true })).resolves.toEqual(FORGOT_PASSWORD_RESPONSE);
      }
      expect(db.user.findFirst).not.toHaveBeenCalled();
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(msg91.sendEmail).not.toHaveBeenCalled();
      expect(db.state.tokens).toHaveLength(0);
    });

    it('a REPEAT still returns at the constant floor', async () => {
      svc.minResponseMs = 120;
      const t0 = Date.now();
      await svc.requestReset('c1', 'rep@kwality.in', { repeat: true });
      expect(Date.now() - t0).toBeGreaterThanOrEqual(110);
    });

    it.each([
      ['vendor deactivated', () => db.state.vendors.splice(0, 1, { id: 'v1', isActive: false }), {}],
      ['vendor row missing', () => db.state.vendors.splice(0, 1), {}],
      ['vendor login with no vendorId', () => undefined, { vendorId: null }],
      ['VENDOR_HO of a deactivated vendor', () => db.state.vendors.splice(0, 1, { id: 'v1', isActive: false }), { role: 'VENDOR_HO' }],
    ])('%s → NO link, NO email, the same generic response (login’s vendor rule)', async (_l, seed, over) => {
      seed();
      addUser(over);
      await expect(svc.requestReset('c1', 'rep@kwality.in')).resolves.toEqual(FORGOT_PASSWORD_RESPONSE);
      expect(msg91.sendEmail).not.toHaveBeenCalled();
      expect(db.state.tokens).toHaveLength(0);
    });

    it('emailResetAllowed=false (admin-issued login, owner decision 8) → NO link, NO email, the IDENTICAL response', async () => {
      addUser({ emailResetAllowed: false });
      await expect(svc.requestReset('c1', 'rep@kwality.in')).resolves.toEqual(FORGOT_PASSWORD_RESPONSE);
      expect(msg91.sendEmail).not.toHaveBeenCalled();
      expect(db.state.tokens).toHaveLength(0);
      expect(db.$transaction).not.toHaveBeenCalled(); // the same no-link branch as unknown / inactive
    });

    it('emailResetAllowed=false still answers at the constant floor', async () => {
      addUser({ emailResetAllowed: false });
      svc.minResponseMs = 120;
      const t0 = Date.now();
      await svc.requestReset('c1', 'rep@kwality.in');
      expect(Date.now() - t0).toBeGreaterThanOrEqual(110);
    });

    it('a NON-vendor role is never checked against a vendor (ASM gets a link)', async () => {
      db.state.vendors.length = 0;
      addUser({ role: 'ASM', vendorId: null });
      await svc.requestReset('c1', 'rep@kwality.in');
      expect(msg91.sendEmail).toHaveBeenCalledTimes(1);
    });

    it('a recent link that was already USED (or expired) does not block a new one', async () => {
      addUser();
      await svc.requestReset('c1', 'rep@kwality.in');
      db.state.tokens[0].usedAt = new Date();
      msg91.sendEmail.mockClear();
      await svc.requestReset('c1', 'rep@kwality.in');
      expect(msg91.sendEmail).toHaveBeenCalledTimes(1);
      expect(db.state.tokens).toHaveLength(2);
    });

    it('two CONCURRENT requests for one user → exactly ONE live link and ONE email (row lock + recent check)', async () => {
      addUser();
      await Promise.all([svc.requestReset('c1', 'rep@kwality.in'), svc.requestReset('c1', 'rep@kwality.in')]);
      expect(msg91.sendEmail).toHaveBeenCalledTimes(1);
      expect(db.state.tokens.filter((tk: U) => tk.usedAt === null)).toHaveLength(1);
      expect(db.$queryRaw).toHaveBeenCalledTimes(2);
    });

    it('a new request (after 5 min) invalidates every older unused link (the old one can no longer reset)', async () => {
      addUser();
      const first = await issueLink();
      const second = await issueLink();
      expect(db.state.tokens.find((tk: U) => tk.tokenHash === sha256(first)).usedAt).toBeInstanceOf(Date);
      await expect(svc.resetPassword(first, NEW_PW)).rejects.toThrow(RESET_LINK_INVALID);
      await expect(svc.resetPassword(second, NEW_PW)).resolves.toEqual({ ok: true });
    });

    it('purges token rows expired > 7 days ago on EVERY request (known or unknown email); keeps newer ones', async () => {
      const u = addUser();
      db.state.tokens.push(
        { id: 'old', userId: u.id, tokenHash: 'h-old', sentToEmail: u.email, usedAt: null, createdAt: new Date(Date.now() - 9 * DAY), expiresAt: new Date(Date.now() - 8 * DAY) },
        { id: 'mid', userId: u.id, tokenHash: 'h-mid', sentToEmail: u.email, usedAt: new Date(), createdAt: new Date(Date.now() - 7 * DAY), expiresAt: new Date(Date.now() - 6 * DAY) },
      );
      await svc.requestReset('c1', 'nobody@kwality.in');
      expect(db.state.tokens.map((tk: U) => tk.id)).toEqual(['mid']);
    });

    it('a purge failure is logged and never blocks the request', async () => {
      addUser();
      db.passwordResetToken.deleteMany.mockRejectedValueOnce(new Error('purge broke'));
      const err = jest.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);
      await svc.requestReset('c1', 'rep@kwality.in');
      expect(err).toHaveBeenCalledWith(expect.stringContaining('purge broke'));
      expect(msg91.sendEmail).toHaveBeenCalledTimes(1);
    });

    it('email send failure → still the generic {ok:true}, but logged at ERROR (observable)', async () => {
      addUser();
      msg91.sendEmail.mockRejectedValueOnce(new Error('SMTP down'));
      const err = jest.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);
      await expect(svc.requestReset('c1', 'rep@kwality.in')).resolves.toEqual({ ok: true });
      await new Promise((r) => setImmediate(r));
      expect(err).toHaveBeenCalledWith(expect.stringContaining('could NOT be sent'));
    });

    it('APP_PUBLIC_URL missing on production → no link sent, ERROR logged, same generic response', async () => {
      addUser();
      cfg.APP_PUBLIC_URL = undefined;
      const err = jest.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);
      await expect(svc.requestReset('c1', 'rep@kwality.in')).resolves.toEqual({ ok: true });
      expect(msg91.sendEmail).not.toHaveBeenCalled();
      expect(db.state.tokens).toHaveLength(0);
      expect(err).toHaveBeenCalledWith(expect.stringContaining('APP_PUBLIC_URL'));
    });

    it('SMTP secret missing on PRODUCTION → ERROR logged, no link issued / no send, same generic response', async () => {
      addUser();
      cfg.MSG91_SMTP_PASS = '  ';
      const err = jest.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);
      await expect(svc.requestReset('c1', 'rep@kwality.in')).resolves.toEqual({ ok: true });
      expect(err).toHaveBeenCalledWith(expect.stringContaining('MSG91_SMTP_PASS'));
      expect(msg91.sendEmail).not.toHaveBeenCalled();
      expect(db.state.tokens).toHaveLength(0);
    });

    it('SMTP missing OFF production → the dev link is printed (warn), no ERROR', async () => {
      addUser();
      cfg.MSG91_SMTP_PASS = undefined;
      cfg.NODE_ENV = 'development';
      const err = jest.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);
      const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
      await svc.requestReset('c1', 'rep@kwality.in');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('[DEV] password reset link'));
      expect(err).not.toHaveBeenCalled();
    });

    it('appOrigin: config only — https required on production, path stripped, garbage refused', () => {
      cfg.APP_PUBLIC_URL = 'https://kwalityvisibility.gifsy.in/some/path/';
      expect(svc.appOrigin()).toBe('https://kwalityvisibility.gifsy.in');
      cfg.APP_PUBLIC_URL = 'http://evil.example';
      expect(svc.appOrigin()).toBeNull();
      cfg.APP_PUBLIC_URL = 'javascript:alert(1)';
      expect(svc.appOrigin()).toBeNull();
      cfg.APP_PUBLIC_URL = undefined;
      cfg.NODE_ENV = 'development';
      expect(svc.appOrigin()).toBe('http://localhost:3000');
    });

    it('an internal error never escapes (no 500 / enumeration signal) — logged instead', async () => {
      db.user.findFirst.mockRejectedValueOnce(new Error('db down'));
      const err = jest.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);
      await expect(svc.requestReset('c1', 'rep@kwality.in')).resolves.toEqual({ ok: true });
      expect(err).toHaveBeenCalled();
    });
  });

  // ── reset-password ───────────────────────────────────────────────────────────
  describe('resetPassword (POST /auth/reset-password)', () => {
    it('valid link → {ok:true}; new hash, lockout + mustChangePassword cleared, ALL sessions revoked, link used, activity row', async () => {
      const u = addUser({ failedLoginAttempts: 3, lockedUntil: new Date(Date.now() + 10 * 60_000), mustChangePassword: true });
      addSession(u.id, 's1');
      addSession(u.id, 's2');
      const token = await issueLink();
      await expect(svc.resetPassword(token, NEW_PW)).resolves.toEqual({ ok: true });
      const after = db.state.users[0];
      expect(await comparePassword(NEW_PW, after.passwordHash)).toBe(true);
      expect(after).toMatchObject({ failedLoginAttempts: 0, lockedUntil: null, mustChangePassword: false });
      expect(after.sessionsInvalidBefore).toBeInstanceOf(Date);
      expect(db.state.sessions.every((s: U) => s.revokedAt instanceof Date)).toBe(true);
      expect(db.state.tokens[0].usedAt).toBeInstanceOf(Date);
      const audit = db.state.audits.find((a: U) => a.entityType === 'USER');
      expect(audit).toMatchObject({ action: 'UPDATE', entityId: u.id, actorId: u.id });
      expect(audit.metadata).toMatchObject({ event: 'password_reset_via_email', clientId: 'c1', sessionsRevoked: true, revoked: 2 });
      expect(JSON.stringify(audit)).not.toMatch(/\$2[aby]\$|brand-new-password/); // never a hash / value
    });

    it('the post-commit sweep spares a session from a FRESH login made after the reset committed', async () => {
      const u = addUser();
      const token = await issueLink();
      const realSweep = auth.sweepSessionsAfterCommit.bind(auth);
      jest.spyOn(auth, 'sweepSessionsAfterCommit').mockImplementation(async (userId, opts) => {
        // A fresh login lands between the commit and the sweep (DB createdAt after the commit instant).
        addSession(u.id, 's-fresh-login', { createdAt: new Date(opts.createdAtOrBefore.getTime() + 5) });
        // …and a session a concurrent refresh minted DURING the transaction (before the commit).
        addSession(u.id, 's-minted-during-tx', { createdAt: new Date(opts.createdAtOrBefore.getTime() - 5) });
        return realSweep(userId, opts);
      });
      await svc.resetPassword(token, NEW_PW);
      expect(db.state.sessions.find((s: U) => s.id === 's-fresh-login').revokedAt).toBeNull();
      expect(db.state.sessions.find((s: U) => s.id === 's-minted-during-tx').revokedAt).toBeInstanceOf(Date);
    });

    it('the same link twice → second is the generic 400 (single-use)', async () => {
      addUser();
      const token = await issueLink();
      await svc.resetPassword(token, NEW_PW);
      await expect(svc.resetPassword(token, 'another-password-3')).rejects.toThrow(RESET_LINK_INVALID);
    });

    it('expired link → the generic 400', async () => {
      addUser();
      const token = await issueLink();
      db.state.tokens[0].expiresAt = new Date(Date.now() - 60_000);
      await expect(svc.resetPassword(token, NEW_PW)).rejects.toThrow(new BadRequestException(RESET_LINK_INVALID));
    });

    it('unknown / garbage token → the SAME generic 400', async () => {
      await expect(svc.resetPassword('x'.repeat(43), NEW_PW)).rejects.toThrow(RESET_LINK_INVALID);
      await expect(svc.resetPassword('short', NEW_PW)).rejects.toThrow(RESET_LINK_INVALID);
    });

    it('the generic 400 carries code RESET_LINK_INVALID (the reset page keys on it, not the wording)', async () => {
      const err = await svc.resetPassword('x'.repeat(43), NEW_PW).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).getResponse()).toMatchObject({ code: RESET_LINK_INVALID_CODE, message: RESET_LINK_INVALID });
    });

    it('user deactivated after the link was sent → the generic 400, password unchanged', async () => {
      addUser();
      const token = await issueLink();
      db.state.users[0].isActive = false;
      await expect(svc.resetPassword(token, NEW_PW)).rejects.toThrow(RESET_LINK_INVALID);
      expect(await comparePassword(OLD_PW, db.state.users[0].passwordHash)).toBe(true);
    });

    it('admin changed the login EMAIL after the link was sent (link row left unused) → the generic 400, password unchanged', async () => {
      addUser();
      const token = await issueLink();
      db.state.users[0].email = 'new-owner@kwality.in'; // even if the link-kill were missed, sentToEmail ≠ email
      const err = await svc.resetPassword(token, NEW_PW).catch((e: unknown) => e);
      expect((err as BadRequestException).getResponse()).toMatchObject({ code: RESET_LINK_INVALID_CODE });
      expect(await comparePassword(OLD_PW, db.state.users[0].passwordHash)).toBe(true);
      expect(db.state.tokens[0].usedAt).toBeNull();
    });

    it('email changed BETWEEN the read and the transaction → the guarded write refuses it, everything rolled back', async () => {
      addUser();
      const token = await issueLink();
      const real = db.passwordResetToken.findUnique.getMockImplementation();
      db.passwordResetToken.findUnique.mockImplementationOnce(async (args: U) => {
        const row = await real(args);
        db.state.users[0].email = 'changed@kwality.in'; // admin edit lands right after our read
        return row;
      });
      await expect(svc.resetPassword(token, NEW_PW)).rejects.toThrow(RESET_LINK_INVALID);
      expect(await comparePassword(OLD_PW, db.state.users[0].passwordHash)).toBe(true);
      expect(db.state.tokens[0].usedAt).toBeNull(); // the claim was rolled back
    });

    it('reset emails switched OFF after the link was sent (emailResetAllowed=false) → the generic 400, password unchanged', async () => {
      addUser();
      const token = await issueLink();
      db.state.users[0].emailResetAllowed = false;
      const err = await svc.resetPassword(token, NEW_PW).catch((e: unknown) => e);
      expect((err as BadRequestException).getResponse()).toMatchObject({ code: RESET_LINK_INVALID_CODE, message: RESET_LINK_INVALID });
      expect(await comparePassword(OLD_PW, db.state.users[0].passwordHash)).toBe(true);
    });

    it('switched off BETWEEN the read and the transaction → the guarded write refuses it, everything rolled back', async () => {
      addUser();
      const token = await issueLink();
      const real = db.passwordResetToken.findUnique.getMockImplementation();
      db.passwordResetToken.findUnique.mockImplementationOnce(async (args: U) => {
        const row = await real(args);
        db.state.users[0].emailResetAllowed = false; // an admin reset with "no change required" lands now
        return row;
      });
      await expect(svc.resetPassword(token, NEW_PW)).rejects.toThrow(RESET_LINK_INVALID);
      expect(await comparePassword(OLD_PW, db.state.users[0].passwordHash)).toBe(true);
      expect(db.state.tokens[0].usedAt).toBeNull();
    });

    it('a successful reset never changes emailResetAllowed', async () => {
      addUser();
      const token = await issueLink();
      await svc.resetPassword(token, NEW_PW);
      expect(db.state.users[0].emailResetAllowed).toBe(true);
    });

    it('vendor deactivated after the link was sent → the generic 400, password unchanged, link not claimed', async () => {
      addUser();
      const token = await issueLink();
      db.state.vendors[0].isActive = false;
      const err = await svc.resetPassword(token, NEW_PW).catch((e: unknown) => e);
      expect((err as BadRequestException).getResponse()).toMatchObject({ code: RESET_LINK_INVALID_CODE, message: RESET_LINK_INVALID });
      expect(await comparePassword(OLD_PW, db.state.users[0].passwordHash)).toBe(true);
      expect(db.state.tokens[0].usedAt).toBeNull();
    });

    it('lock order: the USER row is locked (FOR UPDATE) BEFORE the token is claimed; the stamp is taken after the lock', async () => {
      const u = addUser();
      const token = await issueLink();
      db.$queryRaw.mockClear();
      db.passwordResetToken.updateMany.mockClear();
      let lockedAt = 0;
      db.$queryRaw.mockImplementationOnce(async () => {
        lockedAt = Date.now();
        await new Promise((r) => setTimeout(r, 15)); // another transaction holds the row for a moment
        return [];
      });
      await svc.resetPassword(token, NEW_PW);
      const sql = (db.$queryRaw.mock.calls[0] as unknown[])[0] as TemplateStringsArray;
      expect(sql.join('?')).toMatch(/FROM "users" WHERE "id" = \? FOR UPDATE/);
      expect((db.$queryRaw.mock.calls[0] as unknown[])[1]).toBe(u.id);
      expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(db.passwordResetToken.updateMany.mock.invocationCallOrder[0]);
      expect(db.state.users[0].sessionsInvalidBefore.getTime()).toBeGreaterThanOrEqual(lockedAt + 10);
    });

    it('weak password → 400 with the password-rule message (and the link stays usable)', async () => {
      addUser();
      const token = await issueLink();
      await expect(svc.resetPassword(token, 'short')).rejects.toThrow(PASSWORD_MIN_MESSAGE);
      expect(db.state.tokens[0].usedAt).toBeNull();
    });

    it('two CONCURRENT confirms of one link → exactly one wins; the loser gets the generic 400 and changes nothing', async () => {
      addUser();
      const token = await issueLink();
      const results = await Promise.allSettled([
        svc.resetPassword(token, 'winner-or-loser-A'),
        svc.resetPassword(token, 'winner-or-loser-B'),
      ]);
      const ok = results.filter((r) => r.status === 'fulfilled');
      const bad = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(ok).toHaveLength(1);
      expect(bad).toHaveLength(1);
      expect(bad[0].reason.message).toBe(RESET_LINK_INVALID);
      const winner = results[0].status === 'fulfilled' ? 'winner-or-loser-A' : 'winner-or-loser-B';
      expect(await comparePassword(winner, db.state.users[0].passwordHash)).toBe(true);
      expect(db.state.audits.filter((a: U) => a.metadata?.event === 'password_reset_via_email')).toHaveLength(1);
    });
  });

  // ── change-password ──────────────────────────────────────────────────────────
  describe('changePassword (POST /auth/change-password)', () => {
    const caller = (u: U, sid = 's-current', over: U = {}) =>
      ({ sub: u.id, role: u.role, clientId: u.clientId, name: u.name, sid, ...over }) as any;

    it('success → login-shaped tokens; mustChangePassword cleared; EVERY old session (incl. the caller’s) revoked; a FRESH session issued', async () => {
      const u = addUser({ mustChangePassword: true, failedLoginAttempts: 2 });
      addSession(u.id, 's-current');
      addSession(u.id, 's-phone');
      addSession(u.id, 's-laptop');
      const res = await svc.changePassword(caller(u), OLD_PW, NEW_PW);
      expect(res).toEqual({
        ok: true, accessToken: 'access.jwt', refreshToken: expect.any(String),
        user: { id: u.id, name: 'Rep One', role: 'VENDOR_FIELD', email: 'rep@kwality.in', mustChangePassword: false },
      });
      const after = db.state.users[0];
      expect(await comparePassword(NEW_PW, after.passwordHash)).toBe(true);
      expect(after).toMatchObject({ mustChangePassword: false, failedLoginAttempts: 0, lockedUntil: null });
      const stamp: Date = after.sessionsInvalidBefore;
      expect(stamp).toBeInstanceOf(Date);
      for (const sid of ['s-current', 's-phone', 's-laptop']) {
        expect(db.state.sessions.find((s: U) => s.id === sid).revokedAt).toBeInstanceOf(Date);
      }
      const live = db.state.sessions.filter((s: U) => s.revokedAt === null);
      expect(live).toHaveLength(1);
      // The new session's refresh token is the returned one, and it is past the kill-switch stamp.
      expect(live[0].refreshTokenHash).toBe(crypto.createHash('sha256').update(res.refreshToken).digest('hex'));
      expect(live[0].createdAt.getTime()).toBeGreaterThan(stamp.getTime());
      const audit = db.state.audits.find((a: U) => a.metadata?.event === 'password_changed_by_user');
      expect(audit).toMatchObject({ actorId: u.id, entityId: u.id, entityType: 'USER', action: 'UPDATE' });
      expect(audit.metadata).toMatchObject({ forced: true, revoked: 3, sessionReissued: true, clientId: 'c1' });
    });

    it('the caller’s old session row already rotated/revoked by a racing refresh → the change STILL succeeds (no 401)', async () => {
      const u = addUser({ mustChangePassword: true });
      addSession(u.id, 's-current', { revokedAt: new Date(Date.now() - 1_000) });
      addSession(u.id, 's-successor', { rotatedFromId: 's-current' });
      const res = await svc.changePassword(caller(u), OLD_PW, NEW_PW);
      expect(res.ok).toBe(true);
      expect(db.state.users[0].mustChangePassword).toBe(false);
      expect(db.state.sessions.find((s: U) => s.id === 's-successor').revokedAt).toBeInstanceOf(Date); // the copy dies too
      expect(db.state.sessions.filter((s: U) => s.revokedAt === null)).toHaveLength(1); // only the fresh one
    });

    it('a session a concurrent refresh minted DURING the transaction is swept; the re-issued session survives', async () => {
      const u = addUser();
      addSession(u.id, 's-current');
      const realSweep = auth.sweepSessionsAfterCommit.bind(auth);
      jest.spyOn(auth, 'sweepSessionsAfterCommit').mockImplementation(async (userId, opts) => {
        addSession(u.id, 's-raced', { createdAt: new Date(opts.createdAtOrBefore.getTime() - 2) });
        return realSweep(userId, opts);
      });
      await svc.changePassword(caller(u), OLD_PW, NEW_PW);
      expect(db.state.sessions.find((s: U) => s.id === 's-raced').revokedAt).toBeInstanceOf(Date);
      expect(db.state.sessions.filter((s: U) => s.revokedAt === null)).toHaveLength(1);
    });

    it('password replaced concurrently (admin reset between verify and write) → 409 "changed elsewhere", nothing changed', async () => {
      const u = addUser({ mustChangePassword: true });
      addSession(u.id, 's-current');
      const adminHash = await hashPassword('admin-set-password-9');
      db.user.findUnique.mockImplementationOnce(async ({ where }: U) => {
        const snap = { ...db.state.users.find((x: U) => x.id === where.id) };
        db.state.users[0].passwordHash = adminHash; // the admin reset commits right after our read
        return snap;
      });
      const err = await svc.changePassword(caller(u), OLD_PW, NEW_PW).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).message).toBe(PASSWORD_CHANGED_ELSEWHERE);
      expect(db.state.users[0].passwordHash).toBe(adminHash); // the admin's reset is NOT undone
      expect(db.state.users[0].mustChangePassword).toBe(true);
      expect(db.state.sessions.find((s: U) => s.id === 's-current').revokedAt).toBeNull(); // rolled back
      expect(db.state.sessions).toHaveLength(1); // no new session minted
    });

    it('two concurrent changes from the same account → one wins, the other is a 409', async () => {
      const u = addUser();
      addSession(u.id, 's-current');
      const results = await Promise.allSettled([
        svc.changePassword(caller(u), OLD_PW, 'concurrent-new-A1'),
        svc.changePassword(caller(u), OLD_PW, 'concurrent-new-B2'),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(lost.reason).toBeInstanceOf(ConflictException);
    });

    it('sessionsInvalidBefore never moves BACKWARDS (a later stamp already present is kept)', async () => {
      const later = new Date(Date.now() + 10 * 60_000);
      const u = addUser({ sessionsInvalidBefore: later });
      addSession(u.id, 's-current');
      await svc.changePassword(caller(u), OLD_PW, NEW_PW);
      expect(db.state.users[0].sessionsInvalidBefore.getTime()).toBe(later.getTime());
    });

    it('the re-issued session row is written INSIDE the change transaction (commits with it)', async () => {
      const u = addUser();
      addSession(u.id, 's-current');
      const insideAtCreate: boolean[] = [];
      const realCreate = db.userSession.create.getMockImplementation();
      db.userSession.create.mockImplementation(async (args: U) => { insideAtCreate.push(db.inTx); return realCreate(args); });
      await svc.changePassword(caller(u), OLD_PW, NEW_PW);
      expect(insideAtCreate).toEqual([true]);
    });

    it('an admin "evict everything" queued right behind the change revokes the RE-ISSUED session too', async () => {
      const u = addUser();
      addSession(u.id, 's-current');
      let admin: Promise<unknown> | null = null;
      const realAudit = db.auditLog.create.getMockImplementation();
      db.auditLog.create.mockImplementation(async (args: U) => {
        // While the change transaction is still open, an admin eviction (password reset / deactivate)
        // starts — it waits on the row lock (the fake serialises transactions) and runs after the commit.
        if (!admin && args.data?.metadata?.event === 'password_changed_by_user') {
          admin = db.$transaction((tx: any) => auth.invalidateAllSessions(u.id, tx, new Date()));
        }
        return realAudit(args);
      });
      const res = await svc.changePassword(caller(u), OLD_PW, NEW_PW);
      await admin;
      const reissued = db.state.sessions.find((s: U) => s.refreshTokenHash === sha256(res.refreshToken));
      expect(reissued).toBeDefined();
      expect(reissued.revokedAt).toBeInstanceOf(Date);
      expect(db.state.sessions.filter((s: U) => s.revokedAt === null)).toHaveLength(0);
    });

    it('the change stamp is taken after the guarded write (row lock), and the new session is past it', async () => {
      const u = addUser();
      addSession(u.id, 's-current');
      let lockedAt = 0;
      const realUpdateMany = db.user.updateMany.getMockImplementation();
      db.user.updateMany.mockImplementationOnce(async (args: U) => {
        lockedAt = Date.now();
        await new Promise((r) => setTimeout(r, 15));
        return realUpdateMany(args);
      });
      await svc.changePassword(caller(u), OLD_PW, NEW_PW);
      const stamp: Date = db.state.users[0].sessionsInvalidBefore;
      expect(stamp.getTime()).toBeGreaterThanOrEqual(lockedAt + 10);
      const live = db.state.sessions.filter((s: U) => s.revokedAt === null);
      expect(live[0].createdAt.getTime()).toBe(stamp.getTime() + 1);
    });

    it.each([true, false])('change-password never changes emailResetAllowed (was %s)', async (flag) => {
      const u = addUser({ emailResetAllowed: flag });
      addSession(u.id, 's-current');
      await svc.changePassword(caller(u), OLD_PW, NEW_PW);
      expect(db.state.users[0].emailResetAllowed).toBe(flag);
    });

    it('an assumed GIFSY session is re-issued in the same tenant context', async () => {
      const u = addUser({ role: 'GIFSY_ADMIN', clientId: 'gifsy' });
      addSession(u.id, 's-current');
      const sign = jest.fn(() => 'assumed.jwt');
      (auth as any).jwt = { sign };
      await svc.changePassword(caller(u, 's-current', { clientId: 'c1', assumed: true }), OLD_PW, NEW_PW);
      expect((sign.mock.calls[0] as unknown[])[0]).toMatchObject({ clientId: 'c1', assumed: true, sub: u.id });
    });

    it('wrong current password → 400 "Your current password is incorrect." (never 401) and counts toward the lockout', async () => {
      const u = addUser();
      addSession(u.id, 's-current');
      const p = svc.changePassword(caller(u), 'not-my-password', NEW_PW);
      await expect(p).rejects.toBeInstanceOf(BadRequestException);
      await expect(svc.changePassword(caller(u), 'not-my-password', NEW_PW)).rejects.toThrow(WRONG_CURRENT_PASSWORD);
      expect(db.state.users[0].failedLoginAttempts).toBe(2);
    });

    it('the 5th wrong current password locks the account; further tries say "locked" without checking', async () => {
      const u = addUser({ failedLoginAttempts: 4 });
      addSession(u.id, 's-current');
      await expect(svc.changePassword(caller(u), 'nope-nope', NEW_PW)).rejects.toThrow(/locked for 15 minutes/);
      expect(db.state.users[0].lockedUntil.getTime()).toBeGreaterThan(Date.now());
      await expect(svc.changePassword(caller(u), OLD_PW, NEW_PW)).rejects.toThrow(/locked — try again in/);
      expect(await comparePassword(OLD_PW, db.state.users[0].passwordHash)).toBe(true);
    });

    it('new == current → 400 "must be different"', async () => {
      const u = addUser();
      addSession(u.id, 's-current');
      await expect(svc.changePassword(caller(u), OLD_PW, OLD_PW)).rejects.toThrow(SAME_AS_CURRENT_PASSWORD);
    });

    it('weak new password → 400 with the password-rule message', async () => {
      const u = addUser();
      addSession(u.id, 's-current');
      await expect(svc.changePassword(caller(u), OLD_PW, 'short')).rejects.toThrow(PASSWORD_MIN_MESSAGE);
    });

    it('no session id on the token / inactive user → 401, nothing changes', async () => {
      const u = addUser({ mustChangePassword: true });
      await expect(svc.changePassword(caller(u, ''), OLD_PW, NEW_PW)).rejects.toBeInstanceOf(UnauthorizedException);
      db.state.users[0].isActive = false;
      await expect(svc.changePassword(caller(u), OLD_PW, NEW_PW)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(await comparePassword(OLD_PW, db.state.users[0].passwordHash)).toBe(true);
    });

    it('also kills any unused reset link', async () => {
      const u = addUser();
      addSession(u.id, 's-current');
      const token = await issueLink();
      await svc.changePassword(caller(u), OLD_PW, NEW_PW);
      await expect(svc.resetPassword(token, 'third-password-x')).rejects.toThrow(RESET_LINK_INVALID);
    });
  });

  // ── AuthService session helpers used above ──────────────────────────────────
  describe('AuthService session helpers', () => {
    it('invalidateAllSessions is MONOTONIC: an earlier stamp never moves a later one back — but every live session is still revoked', async () => {
      const later = new Date(Date.now() + 10 * 60_000); // e.g. written by an instance whose clock runs ahead
      const u = addUser({ sessionsInvalidBefore: later });
      addSession(u.id, 'a');
      addSession(u.id, 'b');
      const n = await db.$transaction((tx: any) => auth.invalidateAllSessions(u.id, tx, new Date()));
      expect(n).toBe(2);
      expect(db.state.users[0].sessionsInvalidBefore.getTime()).toBe(later.getTime());
      expect(db.state.sessions.every((s: U) => s.revokedAt instanceof Date)).toBe(true);
    });

    it('invalidateAllSessions moves an EARLIER (or null) stamp forward', async () => {
      const u = addUser({ sessionsInvalidBefore: new Date(Date.now() - DAY) });
      const now = new Date();
      await auth.invalidateAllSessions(u.id, undefined, now);
      expect(db.state.users[0].sessionsInvalidBefore.getTime()).toBe(now.getTime());
      const v = addUser({ id: 'fresh', email: 'fresh@kwality.in' });
      await auth.invalidateAllSessions(v.id, undefined, now);
      expect(db.state.users[1].sessionsInvalidBefore.getTime()).toBe(now.getTime());
    });

    it('sweepSessionsAfterCommit: bounded by createdAt, spares keepSids', async () => {
      const u = addUser();
      const bound = new Date();
      addSession(u.id, 'old', { createdAt: new Date(bound.getTime() - 10) });
      addSession(u.id, 'new-login', { createdAt: new Date(bound.getTime() + 10) });
      addSession(u.id, 'kept', { createdAt: new Date(bound.getTime() - 10) });
      const n = await auth.sweepSessionsAfterCommit(u.id, { createdAtOrBefore: bound, keepSids: ['kept'] });
      expect(n).toBe(1);
      const live = db.state.sessions.filter((s: U) => s.revokedAt === null).map((s: U) => s.id).sort();
      expect(live).toEqual(['kept', 'new-login']);
    });

    it('stampSessionsInvalidBefore is monotonic', async () => {
      const u = addUser();
      const a = new Date(Date.now() - 1_000);
      const b = new Date();
      await auth.stampSessionsInvalidBefore(u.id, b);
      await auth.stampSessionsInvalidBefore(u.id, a);
      expect(db.state.users[0].sessionsInvalidBefore.getTime()).toBe(b.getTime());
    });
  });

  it('hashResetToken is SHA-256 hex', () => {
    expect(hashResetToken('abc')).toBe(sha256('abc'));
  });
});
