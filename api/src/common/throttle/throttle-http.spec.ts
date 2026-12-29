import { Controller, Get, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule, ThrottlerStorage } from '@nestjs/throttler';
import { BoundedThrottlerStorage } from './bounded-throttler-storage';
import { AuthController } from '../../auth/auth.controller';
import { AuthService } from '../../auth/auth.service';
import { PasswordService } from '../../auth/password.service';
import { Public } from '../decorators/roles.decorator';
import { CLIENT_IP_HEADER, PROXY_SECRET_HEADER } from './client-ip';
import {
  buildThrottlerOptions, LOGIN_THROTTLE_LIMIT, REFRESH_THROTTLE_LIMIT, THROTTLE_LIMITS,
  FORGOT_PASSWORD_EMAIL_LIMIT, RESET_PASSWORD_TOKEN_LIMIT, FORGOT_PASSWORD_EMAIL_DAY_LIMIT, DEFAULT_FORGOT_IP_LIMIT,
  THROTTLE_MESSAGE, FORGOT_REPEAT_WINDOW_MS, forgotRepeatMarker,
  type ThrottleBackstops,
} from './throttle-identity';

/**
 * End-to-end over real HTTP: a Nest app with the REAL ThrottlerModule options + ThrottlerGuard and
 * the REAL AuthController (AuthService stubbed — only the throttle is under test). Every request
 * comes from the same socket (127.0.0.1), exactly like the API sees the Next frontend in cloud; the
 * only thing that may separate client IPs is the secret-authenticated forwarded client-IP header.
 *
 * POLICY under test (owner "A now", 2026-11-15): limits are PER PERSON (login per email, refresh per
 * token); per-IP limits are only a high flood backstop — on prod every rep arrives on a handful of
 * Cloudflare egress IPs, so many genuine reps share one address.
 *
 * The per-person suites run with the PRODUCTION DEFAULT backstops; the backstop suites build the
 * options with SMALL backstops so they can prove the ceiling trips without thousands of requests (the
 * defaults themselves are pinned in throttle-identity.spec.ts).
 */

@Controller('ping')
class PingController {
  @Public()
  @Get()
  ping() {
    return { ok: true };
  }
}

// Some tests fire 100+ sequential real HTTP requests; the 5 s default times out when the full suite
// runs in parallel on a loaded machine (seen 2026-11-15). Not a correctness bound.
jest.setTimeout(30_000);

const SECRET = 'proxy-secret-for-http-throttle-test';
const prev = { NODE_ENV: process.env.NODE_ENV, PROXY_SHARED_SECRET: process.env.PROXY_SHARED_SECRET };

let app: INestApplication | null = null;
let base: string;

async function start(backstops: ThrottleBackstops = THROTTLE_LIMITS) {
  process.env.NODE_ENV = 'production'; // the dev/test skip would otherwise disable throttling
  process.env.PROXY_SHARED_SECRET = SECRET;
  const mod = await Test.createTestingModule({
    // a fresh storage per app (the production default is one shared instance)
    imports: [ThrottlerModule.forRoot(buildThrottlerOptions(backstops, new BoundedThrottlerStorage()))],
    controllers: [PingController, AuthController],
    providers: [
      { provide: APP_GUARD, useClass: ThrottlerGuard },
      {
        provide: AuthService,
        useValue: {
          login: async () => ({ ok: true }),
          refreshToken: async () => ({ accessToken: 'a', refreshToken: 'r' }),
          logoutSession: async () => undefined,
        },
      },
      {
        provide: PasswordService,
        useValue: {
          requestReset: async (clientId: string, email: string, opts: unknown) => {
            forgotCalls.push({ clientId, email, opts });
            return { ok: true };
          },
          resetPassword: async () => ({ ok: true }),
          changePassword: async () => ({ ok: true }),
        },
      },
    ],
  }).compile();
  app = mod.createNestApplication();
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
}

afterEach(async () => {
  if (app) await app.close();
  app = null;
  process.env.NODE_ENV = prev.NODE_ENV;
  if (prev.PROXY_SHARED_SECRET === undefined) delete process.env.PROXY_SHARED_SECRET;
  else process.env.PROXY_SHARED_SECRET = prev.PROXY_SHARED_SECRET;
});

const viaFrontend = (clientIp: string, secret = SECRET): Record<string, string> => ({
  [PROXY_SECRET_HEADER]: secret,
  [CLIENT_IP_HEADER]: clientIp,
});

async function status(method: 'GET' | 'POST', path: string, headers: Record<string, string> = {}, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  await res.arrayBuffer();
  return res.status;
}

/** Fire `n` requests; how many succeeded before the first 429 (and whether a 429 was seen). */
async function fire(n: number, mk: (i: number) => Promise<number>): Promise<{ ok: number; limited: boolean }> {
  let ok = 0;
  for (let i = 0; i < n; i += 1) {
    const s = await mk(i);
    if (s === 429) return { ok, limited: true };
    if (s >= 200 && s < 300) ok += 1;
    else throw new Error(`unexpected status ${s}`);
  }
  return { ok, limited: false };
}

const login = (ip: string, email: string) =>
  status('POST', '/auth/login', viaFrontend(ip), { email, password: 'x', clientId: 'c' });
const refresh = (ip: string, body: unknown) => status('POST', '/auth/refresh', viaFrontend(ip), body);
const logout = (ip: string, body: unknown) => status('POST', '/auth/logout', viaFrontend(ip), body);
const SMALL_BASE: ThrottleBackstops = { anonIp: 20, loginIp: 40, refreshIp: 60 };

describe('storage wiring', () => {
  beforeEach(() => start());

  it('the module uses the BOUNDED storage (not the stock never-deleting one) and it records real requests', async () => {
    const storage = app!.get<BoundedThrottlerStorage>(ThrottlerStorage);
    expect(storage).toBeInstanceOf(BoundedThrottlerStorage);
    expect(await login('203.0.113.200', 'wiring@k.in')).toBe(200);
    expect(storage.size).toBeGreaterThan(0);
  });
});

// ── Per-person limits, with the production default backstops ──────────────────────────────────────
describe('login is limited PER EMAIL (default backstops)', () => {
  beforeEach(() => start());

  it('50 different reps logging in from ONE IP (e.g. a Cloudflare egress address) within a minute → none throttled', async () => {
    const r = await fire(50, (i) => login('172.68.1.1', `rep${i}@k.in`));
    expect(r).toEqual({ ok: 50, limited: false });
  });

  it(`${LOGIN_THROTTLE_LIMIT + 1} attempts on ONE email from ${LOGIN_THROTTLE_LIMIT + 1} different IPs → the last is throttled`, async () => {
    const r = await fire(LOGIN_THROTTLE_LIMIT + 1, (i) => login(`203.0.113.${i + 1}`, 'victim@k.in'));
    expect(r).toEqual({ ok: LOGIN_THROTTLE_LIMIT, limited: true });
    // case/space variants of the same email hit the SAME bucket, from yet another IP
    expect(await login('198.51.100.7', '  VICTIM@K.in ')).toBe(429);
    // another rep on the victim's IP is unaffected
    expect(await login('203.0.113.1', 'other@k.in')).toBe(200);
  });
});

describe('refresh is limited PER TOKEN (default backstops)', () => {
  beforeEach(() => start());

  it('100 different sessions refreshing from ONE IP → none throttled', async () => {
    const r = await fire(100, (i) => refresh('172.69.2.2', { refreshToken: `session-${i}` }));
    expect(r).toEqual({ ok: 100, limited: false });
  });

  it('one token is bounded at the per-token limit from ANY IP; other sessions on the same IP are unaffected', async () => {
    const a = await fire(REFRESH_THROTTLE_LIMIT + 1, (i) => refresh(`203.0.113.${i + 1}`, { refreshToken: 'token-A' }));
    expect(a).toEqual({ ok: REFRESH_THROTTLE_LIMIT, limited: true });
    expect(await refresh('203.0.113.1', { refreshToken: 'token-B' })).toBe(200);
  });

  it('a missing refresh token lands in a bounded per-IP bucket (not one global bucket)', async () => {
    const r = await fire(REFRESH_THROTTLE_LIMIT + 1, () => refresh('203.0.113.32', {}));
    expect(r).toEqual({ ok: REFRESH_THROTTLE_LIMIT, limited: true });
    expect(await refresh('203.0.113.33', {})).toBe(200);
  });

  it('direct-to-API refresh (no secret) is still throttled per token', async () => {
    const r = await fire(REFRESH_THROTTLE_LIMIT + 1, () => status('POST', '/auth/refresh', {}, { refreshToken: 't' }));
    expect(r).toEqual({ ok: REFRESH_THROTTLE_LIMIT, limited: true });
  });
});

describe('logout (POST /auth/logout) — anonymous, 204, limited PER TOKEN like refresh', () => {
  beforeEach(() => start());

  it('needs no Bearer (works with an expired access token) and answers 204', async () => {
    expect(await logout('203.0.113.40', { refreshToken: 'any-token' })).toBe(204);
  });

  it('one token is bounded at the per-token limit from ANY IP; other tokens are unaffected', async () => {
    const a = await fire(REFRESH_THROTTLE_LIMIT + 1, (i) => logout(`203.0.113.${i + 1}`, { refreshToken: 'lo-A' }));
    expect(a).toEqual({ ok: REFRESH_THROTTLE_LIMIT, limited: true });
    expect(await logout('203.0.113.1', { refreshToken: 'lo-B' })).toBe(204);
  });

  it('its per-token bucket is separate from refresh (logging out never eats the refresh budget)', async () => {
    await fire(REFRESH_THROTTLE_LIMIT, () => logout('203.0.113.50', { refreshToken: 'shared' }));
    expect(await refresh('203.0.113.50', { refreshToken: 'shared' })).toBe(200);
  });
});

// ── Forgot / reset password (docs/plans/FORGOT-PASSWORD-PLAN.md) ──────────────────────────────────
// The repeat marker (a request < 5 min after a COUNTED one for the same tenant + email is not counted)
// runs on its own clock; tests drive it so "5 minutes later" needs no real waiting.
let markerNow = 0;
const realMarkerNow = forgotRepeatMarker.now;
beforeEach(() => {
  markerNow = 1_000_000;
  forgotRepeatMarker.now = () => markerNow;
  forgotRepeatMarker.clear();
});
afterAll(() => {
  forgotRepeatMarker.now = realMarkerNow;
  forgotRepeatMarker.clear();
});
/** Move the repeat-marker clock past the 5-minute window (the next request is counted again). */
const pastRepeatWindow = () => { markerNow += FORGOT_REPEAT_WINDOW_MS + 1; };

const forgotCalls: { clientId: string; email: string; opts: unknown }[] = [];
const forgot = (ip: string, email: unknown, clientId: unknown = 'c') =>
  status('POST', '/auth/forgot-password', viaFrontend(ip), { email, clientId });
/** A forgot request that is NOT a repeat (the marker clock is moved past the window first). */
const forgotCounted = (ip: string, email: unknown, clientId: unknown = 'c') => {
  pastRepeatWindow();
  return forgot(ip, email, clientId);
};
const reset = (ip: string, token: unknown) =>
  status('POST', '/auth/reset-password', viaFrontend(ip), { token, password: 'longenough1' });

describe('forgot-password is limited PER TENANT + EMAIL (default backstops)', () => {
  beforeEach(() => start());

  it(`${FORGOT_PASSWORD_EMAIL_LIMIT + 1} counted requests for ONE email from different IPs → the last is throttled (429)`, async () => {
    const r = await fire(FORGOT_PASSWORD_EMAIL_LIMIT + 1, (i) => forgotCounted(`203.0.113.${i + 1}`, 'mailbox@k.in'));
    expect(r).toEqual({ ok: FORGOT_PASSWORD_EMAIL_LIMIT, limited: true });
    // case/space variants share the bucket; another person on the same IP is unaffected
    expect(await forgotCounted('198.51.100.9', ' MAILBOX@k.IN ')).toBe(429);
    expect(await forgotCounted('203.0.113.1', 'someone-else@k.in')).toBe(200);
  });

  it('the SAME email in ANOTHER tenant is another person — its own bucket', async () => {
    await fire(FORGOT_PASSWORD_EMAIL_LIMIT, (i) => forgotCounted(`203.0.113.${i + 1}`, 'shared@k.in', 'tenant-a'));
    expect(await forgotCounted('203.0.113.30', 'shared@k.in', 'tenant-a')).toBe(429);
    expect(await forgotCounted('203.0.113.31', 'shared@k.in', 'tenant-b')).toBe(200);
  });

  it('REPEATS within 5 min of a counted request are NOT counted: 1 counted + 30 repeats, then 4 more counted all pass; the next counted one is 429', async () => {
    expect(await forgotCounted('203.0.113.40', 'victim@k.in')).toBe(200);
    const repeats = await fire(30, (i) => forgot(`198.51.100.${i + 1}`, 'victim@k.in'));
    expect(repeats).toEqual({ ok: 30, limited: false }); // an attacker spamming can't burn the bucket
    const more = await fire(FORGOT_PASSWORD_EMAIL_LIMIT - 1, (i) => forgotCounted(`203.0.113.${50 + i}`, 'victim@k.in'));
    expect(more).toEqual({ ok: FORGOT_PASSWORD_EMAIL_LIMIT - 1, limited: false });
    expect(await forgotCounted('203.0.113.60', 'victim@k.in')).toBe(429);
  });

  it('the handler is told which requests are repeats (known and unknown emails alike — no enumeration)', async () => {
    forgotCalls.length = 0;
    await forgotCounted('203.0.113.70', 'known@k.in');
    await forgot('203.0.113.71', 'known@k.in');
    await forgotCounted('203.0.113.72', 'nobody@k.in');
    await forgot('203.0.113.73', 'nobody@k.in');
    expect(forgotCalls.map((c) => [c.email, c.opts])).toEqual([
      ['known@k.in', { repeat: false }],
      ['known@k.in', { repeat: true }],
      ['nobody@k.in', { repeat: false }],
      ['nobody@k.in', { repeat: true }],
    ]);
  });

  it('a 429 is NOT recorded as a counted request — the next one (even < 5 min later) is still counted and 429 (no bypass)', async () => {
    await fire(FORGOT_PASSWORD_EMAIL_LIMIT, (i) => forgotCounted(`203.0.113.${80 + i}`, 'capped@k.in'));
    expect(await forgotCounted('203.0.113.90', 'capped@k.in')).toBe(429);
    forgotCalls.length = 0;
    expect(await forgot('203.0.113.91', 'capped@k.in')).toBe(429); // NOT skipped as a "repeat" of the 429
    expect(forgotCalls).toHaveLength(0);
  });

  it('a malformed email never counts as a repeat (per-IP bucket)', async () => {
    forgotCalls.length = 0;
    await forgot('203.0.113.95', 'not-an-email');
    await forgot('203.0.113.95', 'not-an-email');
    expect(forgotCalls.map((c) => c.opts)).toEqual([{ repeat: false }, { repeat: false }]);
  });

  it(`different people asking from ONE IP: ${DEFAULT_FORGOT_IP_LIMIT}/min pass, the next is throttled by the forgot-only per-IP limit; another IP is unaffected`, async () => {
    expect(DEFAULT_FORGOT_IP_LIMIT).toBe(20);
    const r = await fire(DEFAULT_FORGOT_IP_LIMIT + 1, (i) => forgot('172.68.1.1', `rep${i}@k.in`));
    expect(r).toEqual({ ok: DEFAULT_FORGOT_IP_LIMIT, limited: true });
    expect(await forgot('172.68.1.2', 'rep-elsewhere@k.in')).toBe(200);
  });

  it('the forgot-only per-IP limit does NOT apply to reset-password (same IP, many tokens)', async () => {
    await fire(DEFAULT_FORGOT_IP_LIMIT, (i) => forgot('172.68.3.3', `x${i}@k.in`));
    const r = await fire(DEFAULT_FORGOT_IP_LIMIT + 5, (i) => reset('172.68.3.3', `tok-${i}-AAAAAAAAAAAAAAAA`));
    expect(r).toEqual({ ok: DEFAULT_FORGOT_IP_LIMIT + 5, limited: false });
  });

  it('the 429 body is the usual friendly throttle message', async () => {
    await fire(FORGOT_PASSWORD_EMAIL_LIMIT, (i) => forgotCounted(`203.0.113.${100 + i}`, 'body@k.in'));
    pastRepeatWindow();
    const res = await fetch(`${base}/auth/forgot-password`, {
      method: 'POST',
      headers: { ...viaFrontend('203.0.113.120'), 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'body@k.in', clientId: 'c' }),
    });
    expect(res.status).toBe(429);
    expect(JSON.stringify(await res.json())).toContain(THROTTLE_MESSAGE);
  });

  it('the per-email bucket is separate from login (asking for a link never eats the login budget)', async () => {
    await fire(FORGOT_PASSWORD_EMAIL_LIMIT, () => forgotCounted('203.0.113.60', 'both@k.in'));
    expect(await login('203.0.113.60', 'both@k.in')).toBe(200);
  });
});

describe('reset-password is limited PER TOKEN (default backstops)', () => {
  beforeEach(() => start());

  it(`one token is bounded at ${RESET_PASSWORD_TOKEN_LIMIT}/min from any IP; other tokens unaffected`, async () => {
    const r = await fire(RESET_PASSWORD_TOKEN_LIMIT + 1, (i) => reset(`203.0.113.${i + 1}`, 'token-AAAAAAAAAAAAAAAA'));
    expect(r).toEqual({ ok: RESET_PASSWORD_TOKEN_LIMIT, limited: true });
    expect(await reset('203.0.113.1', 'token-BBBBBBBBBBBBBBBB')).toBe(200);
  });
});

describe('forgot / reset per-IP flood backstop (small configured value)', () => {
  // forgotIp raised so the SHARED forgot/reset backstop is what trips here.
  beforeEach(() => start({ ...SMALL_BASE, passwordResetIp: 25, forgotIp: 1_000 }));

  it('many emails from one IP stop at the backstop; another IP is unaffected', async () => {
    const r = await fire(26, (i) => forgot('203.0.113.70', `u${i}@k.in`));
    expect(r).toEqual({ ok: 25, limited: true });
    expect(await forgot('203.0.113.71', 'fresh@k.in')).toBe(200);
  });
});

describe('forgot-password DAILY per-email cap (small configured value)', () => {
  beforeEach(() => start({ ...SMALL_BASE, forgotEmailDay: 3 }));

  it('the production default is 10 per 24 h', () => {
    expect(FORGOT_PASSWORD_EMAIL_DAY_LIMIT).toBe(10);
  });

  it('one email stops at the daily cap from ANY IP (case/space variants share it); other emails unaffected', async () => {
    const r = await fire(4, (i) => forgotCounted(`198.51.100.${i + 1}`, 'daily@k.in'));
    expect(r).toEqual({ ok: 3, limited: true });
    expect(await forgotCounted('198.51.100.50', ' DAILY@k.in ')).toBe(429);
    expect(await forgotCounted('198.51.100.1', 'other-daily@k.in')).toBe(200);
  });

  it('repeats do not count toward the daily cap either', async () => {
    expect(await forgotCounted('198.51.100.70', 'daily-repeat@k.in')).toBe(200);
    expect(await fire(10, (i) => forgot(`198.51.100.${71 + i}`, 'daily-repeat@k.in'))).toEqual({ ok: 10, limited: false });
    expect(await forgotCounted('198.51.100.90', 'daily-repeat@k.in')).toBe(200);
    expect(await forgotCounted('198.51.100.91', 'daily-repeat@k.in')).toBe(200);
    expect(await forgotCounted('198.51.100.92', 'daily-repeat@k.in')).toBe(429); // the 4th COUNTED one
  });

  it('the daily cap applies only to forgot-password (login for that email still works)', async () => {
    await fire(3, () => forgotCounted('198.51.100.60', 'both-daily@k.in'));
    expect(await login('198.51.100.60', 'both-daily@k.in')).toBe(200);
  });
});

// ── Per-IP flood backstops (small configured values) ──────────────────────────────────────────────
const SMALL: ThrottleBackstops = SMALL_BASE;

describe('per-IP flood backstops trip past the configured ceiling', () => {
  beforeEach(() => start(SMALL));

  it('login: many emails from one IP stop at the login backstop; another IP is unaffected', async () => {
    const r = await fire(SMALL.loginIp + 1, (i) => login('203.0.113.20', `u${i}@k.in`));
    expect(r).toEqual({ ok: SMALL.loginIp, limited: true });
    expect(await login('203.0.113.21', 'fresh@k.in')).toBe(200);
  });

  it('refresh: random tokens from one IP stop at the refresh backstop; another IP is unaffected', async () => {
    const r = await fire(SMALL.refreshIp + 1, (i) => refresh('203.0.113.33', { refreshToken: `rnd-${i}` }));
    expect(r).toEqual({ ok: SMALL.refreshIp, limited: true });
    expect(await refresh('203.0.113.34', { refreshToken: 'rnd-0' })).toBe(200);
  });

  it('logout: random tokens from one IP stop at the per-IP backstop; another IP is unaffected', async () => {
    const r = await fire(SMALL.refreshIp + 1, (i) => logout('203.0.113.35', { refreshToken: `rnd-${i}` }));
    expect(r).toEqual({ ok: SMALL.refreshIp, limited: true });
    expect(await logout('203.0.113.36', { refreshToken: 'rnd-0' })).toBe(204);
  });

  it('anonymous: one IP stops at the anonymous backstop; another real client IP is unaffected', async () => {
    const a = await fire(SMALL.anonIp + 1, () => status('GET', '/ping', viaFrontend('203.0.113.1')));
    expect(a).toEqual({ ok: SMALL.anonIp, limited: true });
    expect(await status('GET', '/ping', viaFrontend('203.0.113.2'))).toBe(200);
  });
});

describe('forwarded client-IP trust (unchanged mechanism; small anonymous backstop)', () => {
  beforeEach(() => start(SMALL));

  it('a forged client-ip header with the WRONG secret is ignored → all share the socket bucket', async () => {
    const r = await fire(SMALL.anonIp + 5, (i) => status('GET', '/ping', viaFrontend(`198.51.100.${i}`, 'guess')));
    expect(r).toEqual({ ok: SMALL.anonIp, limited: true });
  });

  it('a forged client-ip header with NO secret is ignored', async () => {
    const r = await fire(SMALL.anonIp + 5, (i) => status('GET', '/ping', { [CLIENT_IP_HEADER]: `198.51.100.${i}` }));
    expect(r).toEqual({ ok: SMALL.anonIp, limited: true });
  });

  it('correct secret but an invalid IP value → falls back to the socket bucket', async () => {
    const r = await fire(SMALL.anonIp + 5, (i) => status('GET', '/ping', viaFrontend(`junk-${i}`)));
    expect(r).toEqual({ ok: SMALL.anonIp, limited: true });
  });

  it('PROXY_SHARED_SECRET unset on the API → header never trusted', async () => {
    delete process.env.PROXY_SHARED_SECRET;
    const r = await fire(SMALL.anonIp + 5, (i) => status('GET', '/ping', viaFrontend(`198.51.100.${i}`)));
    expect(r).toEqual({ ok: SMALL.anonIp, limited: true });
  });

  it('direct-to-API requests (no headers at all) are still throttled per IP', async () => {
    const r = await fire(SMALL.anonIp + 1, () => status('GET', '/ping'));
    expect(r).toEqual({ ok: SMALL.anonIp, limited: true });
  });
});
