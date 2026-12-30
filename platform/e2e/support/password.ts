import { type Page, type APIRequestContext, type Locator, expect } from '@playwright/test';
import { DOMAIN, CLIENT_ID, NAV_TIMEOUT, ROLES, apiToken, homeRegex } from './roles';

/**
 * Helpers for the forgot-password / change-password specs (docs/plans/FORGOT-PASSWORD-PLAN.md).
 *
 * Every user these specs create is a THROWAWAY login on the target tenant (`e2e-pw-…@<E2E_EMAIL_DOMAIN>`)
 * created through the admin API and soft-deactivated afterwards (DELETE /v1/users/:id — there is no
 * hard delete), same convention as the other specs' soft-deleted `E2E-…` rows. Passwords are generated
 * per run — test values only, never a real secret.
 *
 * All UI copy/selectors the specs depend on live HERE (one place to adjust if the FE wording moves).
 */

export const API_URL = process.env.E2E_API_URL || 'http://localhost:4000';
/** A vendor on the tenant for VENDOR_FIELD / VENDOR_HO logins (staging gate sets E2E_VENDOR_ID). */
export const VENDOR_ID = process.env.E2E_VENDOR_ID || 'cmtcrifhh0002fcih7btytu5d';

// ── Copy the FE / API contract promises ───────────────────────────────────────
export const COPY = {
  forgotLink: /forgot password\??/i,
  // The confirmation names the typed email: "If <email> is registered, we've sent a reset link."
  forgotGeneric: /if \S+ is registered, we['’]ve sent a reset link/i,
  forgotAskAdmin: /not received it\? ask your administrator/i,
  resetInvalid: 'This reset link is invalid or has expired. Request a new one.',
  resetDone: /password changed\. sign in with your new password/i,
  wrongCurrent: /current password is incorrect/i,
  loginInvalid: /invalid email or password/i,
  changePasswordItem: /change password/i,
  logout: /log ?out|sign out/i,
};

export const CHANGE_PW_URL = /\/auth\/change-password(\?|$)/;
export const FORCED_CHANGE_URL = /\/auth\/change-password\?(.*&)?required=1/;

/** Unique, per-run suffix (base36 time + random) for emails / passwords. */
export function uniq(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** A fresh test password (≥ 8 chars — MIN_PASSWORD_LENGTH). Generated, never a real secret. */
export function testPassword(tag: string): string {
  return `E2e-${tag}-${uniq()}`;
}

export type ManagedRole = 'CLIENT_ADMIN' | 'ASM' | 'AUDITOR' | 'AUDITOR_ADMIN' | 'VENDOR_HO' | 'VENDOR_FIELD';

export interface TestUser {
  id: string;
  email: string;
  role: ManagedRole;
  password: string;
}

/** Admin token (seeded CLIENT_ADMIN, cached per worker by apiToken). */
export function adminToken(api: APIRequestContext): Promise<string> {
  return apiToken(api, ROLES.admin);
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/**
 * Create a login through the admin API WITH a password — the admin-set path, so the API marks it
 * `mustChangePassword`. Vendor roles get E2E_VENDOR_ID.
 */
export async function createUser(api: APIRequestContext, role: ManagedRole, password: string): Promise<TestUser> {
  const tok = await adminToken(api);
  const email = `e2e-pw-${role.toLowerCase().replace(/_/g, '')}-${uniq()}@${DOMAIN}`;
  const vendor = role === 'VENDOR_FIELD' || role === 'VENDOR_HO' ? { vendorId: VENDOR_ID } : {};
  const res = await api.post('/v1/users', {
    headers: bearer(tok),
    data: { email, password, name: `E2E PW ${role}`, role, ...vendor },
  });
  expect(res.ok(), `create ${role} user: ${await res.text()}`).toBeTruthy();
  const id = (await res.json()).data.id as string;
  expect(id, 'created user id').toBeTruthy();
  return { id, email, role, password };
}

/** Soft-deactivate (cleanup). Never throws — cleanup must not mask the real failure. */
export async function deactivateUser(api: APIRequestContext, id: string): Promise<void> {
  try {
    const tok = await adminToken(api);
    await api.delete(`/v1/users/${id}`, { headers: bearer(tok) });
  } catch {
    /* best effort */
  }
}

/** Admin sets a new password on a user (PATCH /v1/users/:id { password }) — must re-arm the forced change. */
export async function adminSetPassword(api: APIRequestContext, id: string, password: string): Promise<void> {
  const tok = await adminToken(api);
  const res = await api.patch(`/v1/users/${id}`, { headers: bearer(tok), data: { password } });
  expect(res.ok(), `admin set password: ${await res.text()}`).toBeTruthy();
}

/** Raw API login (NOT cached) — returns the response so callers can assert 200 vs 401. */
export function apiLogin(api: APIRequestContext, email: string, password: string) {
  return api.post('/v1/auth/login', { data: { clientId: CLIENT_ID, email, password } });
}

/** API login that must succeed → { accessToken, mustChangePassword }. */
export async function apiLoginOk(api: APIRequestContext, email: string, password: string) {
  const res = await apiLogin(api, email, password);
  expect(res.ok(), `login ${email}: ${await res.text()}`).toBeTruthy();
  const data = (await res.json()).data;
  return { accessToken: data.accessToken as string, mustChangePassword: data.user?.mustChangePassword === true };
}

/** Self-service change over the API (used to put a fresh user into the "not forced" state). */
export async function apiChangePassword(api: APIRequestContext, user: TestUser, newPassword: string): Promise<void> {
  const { accessToken } = await apiLoginOk(api, user.email, user.password);
  const res = await api.post('/v1/auth/change-password', {
    headers: bearer(accessToken),
    data: { currentPassword: user.password, newPassword },
  });
  expect(res.ok(), `api change-password: ${await res.text()}`).toBeTruthy();
  user.password = newPassword;
}

/** A route EVERY role may call (GET /v1/posm-types) — 403 PASSWORD_CHANGE_REQUIRED while forced. */
export function probeRoute(api: APIRequestContext, token: string) {
  return api.get('/v1/posm-types', { headers: bearer(token) });
}

// ── Browser helpers ───────────────────────────────────────────────────────────

/** Submit the real login form WITHOUT asserting where it lands (roles.loginViaForm insists on home). */
export async function submitLogin(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/auth/login');
  await page.getByPlaceholder('you@company.com').fill(email);
  await page.getByPlaceholder('Your password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

/** Login that must land on `home` (not the forced page). */
export async function loginToHome(page: Page, email: string, password: string, home: string): Promise<void> {
  await submitLogin(page, email, password);
  await page.waitForURL(homeRegex(home), { timeout: NAV_TIMEOUT });
}

/** Login that must land on the FORCED change-password page. */
export async function loginToForcedChange(page: Page, email: string, password: string): Promise<void> {
  await submitLogin(page, email, password);
  await page.waitForURL(FORCED_CHANGE_URL, { timeout: NAV_TIMEOUT });
}

/** Drop this browser's session locally (cookies + the localStorage user) so a fresh login can run. */
export async function signOutLocally(page: Page): Promise<void> {
  await page.context().clearCookies();
  await page.goto('/auth/login');
  await page.evaluate(() => window.localStorage.clear());
}

/** The change-password form's controls (current + new + confirm + submit). */
export function changePasswordForm(page: Page): { current: Locator; next: Locator; confirm: Locator; submit: Locator } {
  const form = page.locator('form');
  // Exact label text: each field's show/hide toggle is named "Show <label>" (e.g. "Show current
  // password"), so a loose /current password/i would match the input AND its toggle.
  return {
    current: form.getByLabel('Current password', { exact: true }),
    next: form.getByLabel('New password', { exact: true }),
    confirm: form.getByLabel('Confirm new password', { exact: true }),
    submit: form.getByRole('button', { name: /(change|update|save|set) (my )?password/i }),
  };
}

export async function fillChangePassword(page: Page, current: string, next: string): Promise<void> {
  const f = changePasswordForm(page);
  await f.current.fill(current);
  await f.next.fill(next);
  await f.confirm.fill(next);
  await f.submit.click();
}

/** The reset-password form (new + confirm + submit). */
export function resetPasswordForm(page: Page): { next: Locator; confirm: Locator; submit: Locator } {
  const form = page.locator('form');
  return {
    next: form.getByLabel('New password', { exact: true }),
    confirm: form.getByLabel('Confirm new password', { exact: true }),
    submit: form.getByRole('button', { name: /(reset|change|update|save|set)( my| new)? password/i }),
  };
}

/** Any element that leads back to requesting a new reset link. */
export function requestNewLinkLink(page: Page): Locator {
  return page.locator('a[href*="/auth/forgot-password"]');
}

/**
 * Open "Change password" from the portal menu. The item may sit directly in the header/sidebar or
 * behind an account/menu button — handle both, then assert we're on the (voluntary) change page.
 */
export async function openChangePasswordFromMenu(page: Page): Promise<void> {
  const item = page
    .getByRole('link', { name: COPY.changePasswordItem })
    .or(page.getByRole('menuitem', { name: COPY.changePasswordItem }))
    .or(page.getByRole('button', { name: COPY.changePasswordItem }));
  const trigger = page.getByRole('button', { name: /account|profile|user menu|open menu|^menu$/i });
  await expect(item.or(trigger).first()).toBeVisible();
  if (!(await item.first().isVisible())) {
    await trigger.first().click();
  }
  await item.first().click();
  await expect(page).toHaveURL(CHANGE_PW_URL);
  await expect(page).not.toHaveURL(FORCED_CHANGE_URL);
}
