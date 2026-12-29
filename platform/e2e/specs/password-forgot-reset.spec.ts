import { test, expect, request as pwRequest, type APIRequestContext } from '@playwright/test';
import { CLIENT_ID, DOMAIN } from '../support/roles';
import {
  API_URL, COPY, type TestUser,
  createUser, deactivateUser, apiLogin, requestNewLinkLink, resetPasswordForm, testPassword, uniq,
} from '../support/password';

/**
 * Forgot password (email reset link) — FORGOT-PASSWORD-PLAN.md decisions 1–3.
 *
 * Reset tokens are stored only as a SHA-256 hash and the link is only emailed (or, locally with no
 * SMTP, printed to the API's stdout), so these specs cover: the request page + the generic,
 * enumeration-proof message, and the invalid-link state. The full happy path is `test.skip` until the
 * API offers a test-only way to read the link (see the TODO below).
 */

let api: APIRequestContext;
let known: TestUser | undefined;

test.beforeAll(async () => {
  api = await pwRequest.newContext({ baseURL: API_URL });
});

test.afterAll(async () => {
  await api.dispose();
});

/**
 * The "known email" side of the enumeration check: a REAL account that is DEACTIVATED before any
 * request, so the API sends nothing (inactive users get no email) — we never mail an @e2e.in address
 * we don't control. A fresh one per run (forgot-password is rate limited per email: 5 / 15 min).
 */
async function knownInactiveUser(): Promise<TestUser> {
  if (known) return known;
  const u = await createUser(api, 'ASM', testPassword('init'));
  await deactivateUser(api, u.id);
  // deactivateUser is best-effort (cleanup) — here it is load-bearing, so prove it took before any
  // forgot-password request is made: an inactive login is refused.
  expect((await apiLogin(api, u.email, u.password)).ok(), 'known user must be inactive (no email)').toBe(false);
  known = u;
  return u;
}

async function requestResetInBrowser(page: import('@playwright/test').Page, email: string): Promise<string> {
  await page.context().clearCookies();
  await page.goto('/auth/login');
  await page.getByRole('link', { name: COPY.forgotLink }).click();
  await expect(page).toHaveURL(/\/auth\/forgot-password/);
  const form = page.locator('form');
  await form.getByLabel(/email/i).fill(email);
  await form.getByRole('button', { name: /send|reset/i }).click();
  const msg = page.getByText(COPY.forgotGeneric);
  await expect(msg).toBeVisible();
  await expect(page.getByText(COPY.forgotAskAdmin)).toBeVisible();
  // The message echoes the typed email; mask it so known vs unknown compare on everything else.
  return (await msg.innerText()).trim().split(email).join('<email>');
}

test.describe('forgot password', () => {
  test('known and unknown emails get the identical generic message (browser)', async ({ page }) => {
    const someone = await knownInactiveUser();
    const knownText = await requestResetInBrowser(page, someone.email);
    const unknownText = await requestResetInBrowser(page, `e2e-pw-nobody-${uniq()}@${DOMAIN}`);
    expect(unknownText).toBe(knownText);
  });

  test('the API answers known and unknown emails identically (200, same body)', async () => {
    const someone = await knownInactiveUser();
    const a = await api.post('/v1/auth/forgot-password', { data: { clientId: CLIENT_ID, email: someone.email } });
    const b = await api.post('/v1/auth/forgot-password', { data: { clientId: CLIENT_ID, email: `e2e-pw-nobody-${uniq()}@${DOMAIN}` } });
    expect(a.status()).toBe(200);
    expect(b.status()).toBe(200);
    expect(await b.json()).toEqual(await a.json());
  });
});

test.describe('reset link', () => {
  const bogus = () => `e2e${uniq()}${uniq()}${uniq()}`; // ≥ 16 chars, never a real token

  test('an invalid token shows the error and a way to request a new link', async ({ page }) => {
    await page.goto(`/auth/reset-password#token=${bogus()}`);
    const f = resetPasswordForm(page);
    const pw = testPassword('reset');
    await f.next.fill(pw);
    await f.confirm.fill(pw);
    await f.submit.click();
    await expect(page.getByText(COPY.resetInvalid)).toBeVisible();
    await expect(requestNewLinkLink(page).first()).toBeVisible();
    await requestNewLinkLink(page).first().click();
    await expect(page).toHaveURL(/\/auth\/forgot-password/);
  });

  test('a reset page opened with no token offers a way to request a new link', async ({ page }) => {
    await page.goto('/auth/reset-password');
    await expect(requestNewLinkLink(page).first()).toBeVisible();
  });

  test('the API rejects an invalid token with the one generic message (400)', async () => {
    const res = await api.post('/v1/auth/reset-password', { data: { token: bogus(), password: testPassword('reset') } });
    expect(res.status()).toBe(400);
    expect((await res.json()).error).toBe(COPY.resetInvalid);
  });

  // TODO(reset happy path): intentionally skipped. A usable reset link is unreachable from Playwright
  // (the API stores only SHA-256(token) and the link is only emailed / printed to the API's stdout
  // locally), and the orchestrator decided (2026-12-29) NOT to add a test-only API hook — extra attack
  // surface. The happy path is covered by the API jest specs + a manual local and staging run.
  // If a safe link source ever exists, un-skip and: request → read link → open it → set password →
  // expect /auth/login?reset=1 + COPY.resetDone → old password 401 / new works / mustChangePassword
  // false → reopening the same link shows COPY.resetInvalid (single-use) → a newer request kills it.
  test.skip('happy path: emailed link → new password → /auth/login?reset=1 → sign in (needs a test hook)', async () => {});
});
