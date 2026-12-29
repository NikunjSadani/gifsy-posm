import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { ThrottlerException, ThrottlerGuard } from '@nestjs/throttler';
import type { ExecutionContext } from '@nestjs/common';
import { BoundedThrottlerStorage } from './bounded-throttler-storage';
import {
  buildThrottlerOptions, resolveThrottleIdentity, loginTracker, refreshTracker, ipKey,
  THROTTLE_USER_LIMIT, THROTTLE_IP_LIMIT, LOGIN_THROTTLE_LIMIT, LOGIN_IP_CEILING_LIMIT, THROTTLE_MESSAGE,
  MEDIA_VIEW_USER_LIMIT, REFRESH_THROTTLE_LIMIT, REFRESH_IP_CEILING_LIMIT, THROTTLE_LIMITS,
  readThrottleBackstops, envLimit, readLoginThrottleLimit, plausibleLoginEmail, sharedThrottlerStorage,
  forgotPasswordTracker, plausibleClientId, isRepeatForgotRequest, markForgotRequestCounted, forgotRepeatMarker,
  FORGOT_REPEAT_WINDOW_MS, FORGOT_REPEAT_MAX_KEYS, FORGOT_EMAIL_KEY, FORGOT_PASSWORD_EMAIL_LIMIT, FORGOT_PASSWORD_EMAIL_TTL_MS,
} from './throttle-identity';
import { AuthController } from '../../auth/auth.controller';
import { MediaController } from '../../media/media.controller';

/**
 * Throttle keying: per USER for a verified token, per IP otherwise (anonymous flood backstop); login
 * per EMAIL and refresh per TOKEN, each with a high per-IP flood backstop. Exercised through the REAL
 * ThrottlerGuard + in-memory storage (NODE_ENV forced to production so the dev/test skip doesn't
 * short-circuit it).
 */

const SECRET = 'test-secret-for-throttle';
const jwt = new JwtService();
const sign = (sub: string, opts: { secret?: string; expiresIn?: number } = {}) =>
  jwt.sign({ sub, role: 'VENDOR_FIELD', clientId: 'c1' }, {
    secret: opts.secret ?? SECRET, algorithm: 'HS256', expiresIn: opts.expiresIn ?? 3600,
  });

class SitesCtrl { list() { return null; } }

function ctx(req: Record<string, unknown>, handler: Function = SitesCtrl.prototype.list, cls: Function = SitesCtrl): ExecutionContext {
  const res = { header: jest.fn() };
  return {
    getHandler: () => handler,
    getClass: () => cls,
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  } as unknown as ExecutionContext;
}

const prevEnv = { NODE_ENV: process.env.NODE_ENV, JWT_SECRET: process.env.JWT_SECRET };
let guard: ThrottlerGuard;
let storage: BoundedThrottlerStorage;

beforeEach(async () => {
  process.env.NODE_ENV = 'production';
  process.env.JWT_SECRET = SECRET;
  // a fresh storage per test (the app default is ONE shared instance — see the singleton test)
  const options = buildThrottlerOptions(THROTTLE_LIMITS, new BoundedThrottlerStorage());
  storage = options.storage;
  guard = new ThrottlerGuard(options, storage, new Reflector());
  await guard.onModuleInit();
});
afterEach(() => {
  storage.onApplicationShutdown();
  process.env.NODE_ENV = prevEnv.NODE_ENV;
  process.env.JWT_SECRET = prevEnv.JWT_SECRET;
});

/** Fire `n` requests built by `mk(i)`; returns how many passed before the first 429. */
async function fire(n: number, mk: (i: number) => ExecutionContext): Promise<{ ok: number; error?: unknown }> {
  let ok = 0;
  for (let i = 0; i < n; i += 1) {
    try {
      await guard.canActivate(mk(i));
      ok += 1;
    } catch (e) {
      return { ok, error: e };
    }
  }
  return { ok };
}

describe('throttle storage instance', () => {
  it('buildThrottlerOptions() uses ONE shared storage (not a new one — and a new sweep interval — per call)', () => {
    const a = buildThrottlerOptions().storage;
    const b = buildThrottlerOptions().storage;
    expect(a).toBeInstanceOf(BoundedThrottlerStorage);
    expect(b).toBe(a);
    expect(sharedThrottlerStorage()).toBe(a);
  });

  it('a shut-down shared storage is replaced on the next call; an injected storage is used as-is', () => {
    const a = sharedThrottlerStorage();
    a.onApplicationShutdown();
    const b = sharedThrottlerStorage();
    expect(b).not.toBe(a);
    const mine = new BoundedThrottlerStorage();
    expect(buildThrottlerOptions(THROTTLE_LIMITS, mine).storage).toBe(mine);
    mine.onApplicationShutdown();
    b.onApplicationShutdown();
  });
});

describe('resolveThrottleIdentity', () => {
  it('verified token → per-user key', () => {
    const id = resolveThrottleIdentity({ headers: { authorization: `Bearer ${sign('user-1')}` }, ip: '1.2.3.4' }, SECRET);
    expect(id).toEqual({ kind: 'user', key: 'u:user-1' });
  });

  it('no token → IP key', () => {
    expect(resolveThrottleIdentity({ headers: {}, ip: '1.2.3.4' }, SECRET)).toEqual({ kind: 'ip', key: 'ip:1.2.3.4' });
  });

  it('forged (wrong secret), malformed, expired, alg:none tokens → IP key', () => {
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from('{"sub":"x"}').toString('base64url')}.`;
    for (const token of [sign('x', { secret: 'attacker' }), 'not.a.jwt', sign('x', { expiresIn: -10 }), none]) {
      expect(resolveThrottleIdentity({ headers: { authorization: `Bearer ${token}` }, ip: '9.9.9.9' }, SECRET))
        .toEqual({ kind: 'ip', key: 'ip:9.9.9.9' });
    }
  });

  it('no JWT_SECRET configured → nothing verifies → IP key (fail-closed)', () => {
    expect(resolveThrottleIdentity({ headers: { authorization: `Bearer ${sign('u')}` }, ip: '1.1.1.1' }, ''))
      .toEqual({ kind: 'ip', key: 'ip:1.1.1.1' });
  });

  it('loginTracker keys on the normalised email ONLY (no IP); a missing email falls back per IP', () => {
    expect(loginTracker({ ip: '1.2.3.4', body: { email: '  Rep@Kwality.IN ' } })).toBe('login:rep@kwality.in');
    expect(loginTracker({ ip: '9.9.9.9', body: { email: 'rep@kwality.in' } })).toBe('login:rep@kwality.in');
    expect(loginTracker({ ip: '1.2.3.4', body: {} })).toBe('ip:1.2.3.4|login:');
    expect(loginTracker({ ip: '1.2.3.4', body: { email: '   ' } })).toBe('ip:1.2.3.4|login:');
  });

  it('loginTracker keys per email ONLY for a plausible email; junk / overlong / non-string → per-IP bucket', () => {
    const ipb = 'ip:1.2.3.4|login:';
    for (const email of [
      'no-at-sign', 'two@@k.in', 'a@b@c.in', '@k.in', 'rep@', 'has space@k.in', `${'a'.repeat(250)}@k.in`,
      'x'.repeat(5000), 42, null, { $ne: '' }, ['rep@k.in'],
    ]) {
      expect(loginTracker({ ip: '1.2.3.4', body: { email } })).toBe(ipb);
    }
    expect(plausibleLoginEmail(`${'a'.repeat(249)}@k.in`)).toBe(`${'a'.repeat(249)}@k.in`); // exactly 254
    expect(plausibleLoginEmail(' A@B ')).toBe('a@b');
  });

  it('IPv6 clients are keyed on their /64 in every per-IP key (anonymous, malformed login/refresh)', () => {
    const v6a = { headers: {}, ip: '2001:db8:aa:bb:1:2:3:4' };
    const v6b = { headers: {}, ip: '2001:db8:aa:bb:ffff::9' };
    expect(ipKey(v6a)).toBe('ip:2001:db8:aa:bb::/64');
    expect(ipKey(v6b)).toBe(ipKey(v6a));
    expect(resolveThrottleIdentity({ ...v6a }, SECRET)).toEqual({ kind: 'ip', key: 'ip:2001:db8:aa:bb::/64' });
    expect(loginTracker({ ...v6b, body: {} })).toBe('ip:2001:db8:aa:bb::/64|login:');
    expect(refreshTracker({ ...v6b, body: {} })).toBe('ip:2001:db8:aa:bb::/64|rt:none');
    // IPv4-mapped (how Node reports an IPv4 peer on a dual-stack socket) → the plain IPv4 key
    expect(ipKey({ headers: {}, ip: '::ffff:10.1.2.3' })).toBe('ip:10.1.2.3');
  });

  it('refreshTracker keys on a SHA-256 of the token ONLY (no IP) — never the raw token', () => {
    const k = refreshTracker({ ip: '1.2.3.4', body: { refreshToken: 'super-secret-refresh' } });
    expect(k).toMatch(/^rt:[0-9a-f]{32}$/);
    expect(k).not.toContain('super-secret-refresh');
    expect(refreshTracker({ ip: '5.6.7.8', body: { refreshToken: 'super-secret-refresh' } })).toBe(k);
    expect(refreshTracker({ ip: '1.2.3.4', body: { refreshToken: 'other' } })).not.toBe(k);
    expect(refreshTracker({ ip: '1.2.3.4', body: {} })).toBe('ip:1.2.3.4|rt:none');
    expect(refreshTracker({ ip: '1.2.3.4', body: { refreshToken: 42 } })).toBe('ip:1.2.3.4|rt:none');
  });
});

describe('per-IP flood backstops are env-configurable', () => {
  it('defaults: anonymous 600, login 1,000, refresh 3,000 per IP per minute; per-person limits unchanged', () => {
    expect(readThrottleBackstops({}, 10)).toEqual({ anonIp: 600, loginIp: 1000, refreshIp: 3000 });
    // this test process has none of the env vars set
    expect(THROTTLE_LIMITS).toEqual({ anonIp: 600, loginIp: 1000, refreshIp: 3000 });
    expect(THROTTLE_IP_LIMIT).toBe(600);
    expect(LOGIN_IP_CEILING_LIMIT).toBe(1000);
    expect(REFRESH_IP_CEILING_LIMIT).toBe(3000);
    expect(LOGIN_THROTTLE_LIMIT).toBe(10);
    expect(REFRESH_THROTTLE_LIMIT).toBe(30);
    expect(THROTTLE_USER_LIMIT).toBe(300);
  });

  it('THROTTLE_ANON_IP_LIMIT / AUTH_LOGIN_IP_LIMIT / AUTH_REFRESH_IP_LIMIT override the defaults', () => {
    expect(readThrottleBackstops(
      { THROTTLE_ANON_IP_LIMIT: '900', AUTH_LOGIN_IP_LIMIT: ' 2000 ', AUTH_REFRESH_IP_LIMIT: '5000' }, 10,
    )).toEqual({ anonIp: 900, loginIp: 2000, refreshIp: 5000 });
  });

  it('garbage / zero / negative / blank values fall back to the default', () => {
    for (const v of ['', '  ', 'abc', '0', '-5', 'NaN']) {
      expect(envLimit('X', 77, { X: v })).toBe(77);
    }
    expect(envLimit('X', 77, {})).toBe(77);
    expect(envLimit('X', 77, { X: '12.9' })).toBe(12);
  });

  it('AUTH_LOGIN_THROTTLE_LIMIT parses like every limit: floored, and 0.5 / 0 / -1 / NaN / Infinity / junk → 10', () => {
    for (const v of ['0.5', '0', '-1', 'NaN', 'Infinity', '-Infinity', 'abc', '', ' ']) {
      expect(readLoginThrottleLimit({ AUTH_LOGIN_THROTTLE_LIMIT: v })).toBe(10);
    }
    expect(readLoginThrottleLimit({})).toBe(10);
    expect(readLoginThrottleLimit({ AUTH_LOGIN_THROTTLE_LIMIT: '1.9' })).toBe(1);
    expect(readLoginThrottleLimit({ AUTH_LOGIN_THROTTLE_LIMIT: ' 1000 ' })).toBe(1000);
  });

  it('the login backstop never drops below 10× the per-email limit (staging E2E AUTH_LOGIN_THROTTLE_LIMIT=1000 → 10,000)', () => {
    expect(readThrottleBackstops({}, 1000).loginIp).toBe(10_000);
    expect(readThrottleBackstops({ AUTH_LOGIN_IP_LIMIT: '50' }, 10).loginIp).toBe(100);
  });
});

describe('ThrottlerGuard with the app options', () => {
  it(`two reps behind ONE carrier IP get separate ${THROTTLE_USER_LIMIT}/min buckets`, async () => {
    const a = sign('rep-a');
    const b = sign('rep-b');
    const reqA = () => ctx({ headers: { authorization: `Bearer ${a}` }, ip: '100.64.0.1' });
    const reqB = () => ctx({ headers: { authorization: `Bearer ${b}` }, ip: '100.64.0.1' });
    const ra = await fire(THROTTLE_USER_LIMIT + 1, reqA);
    expect(ra.ok).toBe(THROTTLE_USER_LIMIT);
    expect(ra.error).toBeInstanceOf(ThrottlerException);
    expect((ra.error as Error).message).toBe(THROTTLE_MESSAGE);
    // rep B is unaffected by rep A exhausting theirs
    expect((await fire(10, reqB)).ok).toBe(10);
  });

  it(`anonymous traffic is capped at the ${THROTTLE_IP_LIMIT}/min per-IP backstop`, async () => {
    const r = await fire(THROTTLE_IP_LIMIT + 1, () => ctx({ headers: {}, ip: '5.5.5.5' }));
    expect(r.ok).toBe(THROTTLE_IP_LIMIT);
    expect(r.error).toBeInstanceOf(ThrottlerException);
  });

  it('forged tokens with a fresh random sub per request CANNOT mint new buckets — all share the IP bucket', async () => {
    const r = await fire(THROTTLE_IP_LIMIT + 5, (i) =>
      ctx({ headers: { authorization: `Bearer ${sign(`random-${i}`, { secret: 'attacker' })}` }, ip: '6.6.6.6' }));
    expect(r.ok).toBe(THROTTLE_IP_LIMIT);
    expect(r.error).toBeInstanceOf(ThrottlerException);
  });

  it('login is keyed by email: one account is bounded ACROSS IPs, other reps on the same IP still log in', async () => {
    const login = (email: string, ip = '100.64.0.9') =>
      ctx({ headers: {}, ip, body: { email, password: 'x' } }, AuthController.prototype.login, AuthController);
    const victim = await fire(LOGIN_THROTTLE_LIMIT + 1, (i) => login('victim@k.in', `100.64.0.${i + 10}`));
    expect(victim.ok).toBe(LOGIN_THROTTLE_LIMIT);
    expect(victim.error).toBeInstanceOf(ThrottlerException);
    // case/space variants of the same email hit the SAME bucket
    await expect(guard.canActivate(login(' VICTIM@k.in '))).rejects.toBeInstanceOf(ThrottlerException);
    // another rep behind the same IP is not locked out
    await expect(guard.canActivate(login('other@k.in'))).resolves.toBe(true);
  });

  it('refresh: hundreds of sessions behind ONE IP are never throttled below the backstop', async () => {
    const r = await fire(500, (i) =>
      ctx({ headers: {}, ip: '172.68.0.1', body: { refreshToken: `s-${i}` } }, AuthController.prototype.refresh, AuthController));
    expect(r.ok).toBe(500);
  });

  it(`refresh random tokens from one IP hit the per-IP backstop (${REFRESH_IP_CEILING_LIMIT}/min)`, async () => {
    const r = await fire(REFRESH_IP_CEILING_LIMIT + 1, (i) =>
      ctx({ headers: {}, ip: '7.7.7.8', body: { refreshToken: `r${i}` } }, AuthController.prototype.refresh, AuthController));
    expect(r.ok).toBe(REFRESH_IP_CEILING_LIMIT);
    expect(r.error).toBeInstanceOf(ThrottlerException);
  });

  it(`login spraying many emails from one IP hits the per-IP backstop (${LOGIN_IP_CEILING_LIMIT}/min)`, async () => {
    const r = await fire(LOGIN_IP_CEILING_LIMIT + 1, (i) =>
      ctx({ headers: {}, ip: '7.7.7.7', body: { email: `u${i}@k.in` } }, AuthController.prototype.login, AuthController));
    expect(r.ok).toBe(LOGIN_IP_CEILING_LIMIT);
    expect(r.error).toBeInstanceOf(ThrottlerException);
    // a different IP is unaffected
    await expect(guard.canActivate(
      ctx({ headers: {}, ip: '8.8.8.8', body: { email: 'a@k.in' } }, AuthController.prototype.login, AuthController),
    )).resolves.toBe(true);
  });

  it('an IPv6 client rotating addresses inside its /64 cannot escape the anonymous per-IP bucket', async () => {
    const r = await fire(THROTTLE_IP_LIMIT + 5, (i) => ctx({ headers: {}, ip: `2001:db8:5:5::${(i + 1).toString(16)}` }));
    expect(r.ok).toBe(THROTTLE_IP_LIMIT);
    expect(r.error).toBeInstanceOf(ThrottlerException);
    // a different /64 is unaffected
    await expect(guard.canActivate(ctx({ headers: {}, ip: '2001:db8:5:6::1' }))).resolves.toBe(true);
  });

  it(`GET /media/view: a user gets ${MEDIA_VIEW_USER_LIMIT}/min (photo grids), anonymous stays ${THROTTLE_IP_LIMIT}/min`, async () => {
    const view = MediaController.prototype.view;
    const tok = sign('ho-user');
    const r = await fire(MEDIA_VIEW_USER_LIMIT + 1, () =>
      ctx({ headers: { authorization: `Bearer ${tok}` }, ip: '100.64.1.1' }, view, MediaController));
    expect(r.ok).toBe(MEDIA_VIEW_USER_LIMIT);
    expect(r.error).toBeInstanceOf(ThrottlerException);
    const anon = await fire(THROTTLE_IP_LIMIT + 1, () => ctx({ headers: {}, ip: '100.64.1.2' }, view, MediaController));
    expect(anon.ok).toBe(THROTTLE_IP_LIMIT);
  });

  it('the login ceiling never applies to ordinary routes', async () => {
    // 120 anonymous non-login requests from distinct IPs: neither throttler trips
    const r = await fire(120, (i) => ctx({ headers: {}, ip: `10.0.0.${i}` }));
    expect(r.ok).toBe(120);
  });

  it('dev/test NODE_ENV skips throttling entirely (unchanged behaviour)', async () => {
    process.env.NODE_ENV = 'test';
    const r = await fire(THROTTLE_IP_LIMIT + 10, () => ctx({ headers: {}, ip: '4.4.4.4' }));
    expect(r.ok).toBe(THROTTLE_IP_LIMIT + 10);
  });
});

// ── Forgot-password keying + the repeat marker (final audit 2026-12-29) ──────────────────────────
describe('forgot-password tracker + repeat marker', () => {
  const realNow = forgotRepeatMarker.now;
  let now = 0;
  beforeEach(() => {
    now = 5_000_000;
    forgotRepeatMarker.now = () => now;
    forgotRepeatMarker.clear();
  });
  afterAll(() => {
    forgotRepeatMarker.now = realNow;
    forgotRepeatMarker.clear();
  });
  const req = (body: unknown) => ({ headers: {}, ip: '9.9.9.9', body });

  it('keys on tenant + normalised email; malformed email or tenant → the per-IP bucket', () => {
    expect(forgotPasswordTracker(req({ clientId: 'kwality', email: ' Rep@K.in ' }))).toBe('forgot:kwality|rep@k.in');
    expect(forgotPasswordTracker(req({ clientId: 'other', email: 'rep@k.in' }))).toBe('forgot:other|rep@k.in');
    for (const body of [{ email: 'rep@k.in' }, { clientId: '', email: 'rep@k.in' }, { clientId: 'a b', email: 'rep@k.in' },
      { clientId: 'x'.repeat(129), email: 'rep@k.in' }, { clientId: 'kwality', email: 'junk' }, undefined]) {
      expect(forgotPasswordTracker(req(body))).toBe('ip:9.9.9.9|forgot:');
    }
    expect(plausibleClientId('kwality')).toBe('kwality');
    expect(plausibleClientId(42)).toBeNull();
  });

  it('a request is a repeat only within 5 min of a COUNTED one for the same key; the answer is cached per request', () => {
    const body = { clientId: 'kwality', email: 'rep@k.in' };
    const first = req(body);
    expect(isRepeatForgotRequest(first)).toBe(false);
    markForgotRequestCounted(first);
    now += FORGOT_REPEAT_WINDOW_MS - 1;
    const second = req(body);
    expect(isRepeatForgotRequest(second)).toBe(true);
    expect(isRepeatForgotRequest(first)).toBe(false); // cached — the same request never flips
    expect(isRepeatForgotRequest(req({ ...body, clientId: 'other' }))).toBe(false);
    now += 2;
    expect(isRepeatForgotRequest(req(body))).toBe(false);
  });

  it('malformed keys are never marked or repeats', () => {
    const bad = req({ email: 'junk', clientId: 'kwality' });
    markForgotRequestCounted(bad);
    expect(forgotRepeatMarker.seen.size).toBe(0);
    expect(isRepeatForgotRequest(req({ email: 'junk', clientId: 'kwality' }))).toBe(false);
  });

  it('memory is bounded: past the cap the least-recently-counted keys are dropped', () => {
    for (let i = 0; i < FORGOT_REPEAT_MAX_KEYS + 5; i += 1) {
      markForgotRequestCounted(req({ clientId: 'c', email: `u${i}@k.in` }));
    }
    expect(forgotRepeatMarker.seen.size).toBe(FORGOT_REPEAT_MAX_KEYS);
    expect(forgotRepeatMarker.seen.has('forgot:c|u0@k.in')).toBe(false);
    expect(forgotRepeatMarker.seen.has(`forgot:c|u${FORGOT_REPEAT_MAX_KEYS + 4}@k.in`)).toBe(true);
  });

  it('the forgot route skips the `default` throttler and is limited by the named forgotEmail throttler (5 / 15 min)', () => {
    const opts = buildThrottlerOptions(THROTTLE_LIMITS, new BoundedThrottlerStorage());
    const list = (opts as unknown as { throttlers: { name?: string; limit: unknown; ttl: unknown }[] }).throttlers;
    const t = list.find((x) => x.name === FORGOT_EMAIL_KEY)!;
    expect(t).toMatchObject({ limit: FORGOT_PASSWORD_EMAIL_LIMIT, ttl: FORGOT_PASSWORD_EMAIL_TTL_MS });
    expect(Reflect.getMetadata('THROTTLER:SKIPdefault', AuthController.prototype.forgotPassword)).toBe(true);
  });
});
