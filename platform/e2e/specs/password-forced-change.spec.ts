import { test, expect, request as pwRequest, type APIRequestContext } from '@playwright/test';
import { homeRegex } from '../support/roles';
import {
  API_URL, COPY, CHANGE_PW_URL, FORCED_CHANGE_URL, type ManagedRole, type TestUser,
  createUser, deactivateUser, adminSetPassword, apiLogin, apiLoginOk, apiChangePassword, probeRoute,
  submitLogin, loginToHome, loginToForcedChange, signOutLocally, fillChangePassword, changePasswordForm,
  testPassword,
} from '../support/password';

/**
 * Forced change-password (FORGOT-PASSWORD-PLAN.md decision 4): any password an ADMIN sets marks the
 * user `mustChangePassword`; until they change it, every API route but auth/me|change-password|logout|
 * logout-all|refresh answers 403 PASSWORD_CHANGE_REQUIRED and the app routes them to
 * /auth/change-password?required=1.
 *
 * Each test creates its own throwaway login via the admin API and soft-deactivates it afterwards.
 */

let api: APIRequestContext;
const created: TestUser[] = [];

test.beforeAll(async () => {
  api = await pwRequest.newContext({ baseURL: API_URL });
});

test.afterAll(async () => {
  for (const u of created) await deactivateUser(api, u.id);
  await api.dispose();
});

async function newUser(role: ManagedRole): Promise<TestUser> {
  const u = await createUser(api, role, testPassword('init'));
  created.push(u);
  return u;
}

const FORCED_ROLES: { role: ManagedRole; home: string }[] = [
  { role: 'ASM', home: '/review' },
  { role: 'VENDOR_FIELD', home: '/field' },
  { role: 'AUDITOR', home: '/audit' },
];

test.describe('forced change on first login (admin-set password)', () => {
  for (const { role, home } of FORCED_ROLES) {
    test(`${role}: forced page → other pages blocked → change → ${home}; old password dead`, async ({ page }) => {
      const user = await newUser(role);
      const initial = user.password;
      const next = testPassword('new');

      // API: the login says "must change", /auth/me is allowed, everything else is gated.
      const { accessToken, mustChangePassword } = await apiLoginOk(api, user.email, initial);
      expect(mustChangePassword, 'login.user.mustChangePassword').toBe(true);
      const me = await api.get('/v1/auth/me', { headers: { Authorization: `Bearer ${accessToken}` } });
      expect(me.ok(), `auth/me while forced: ${await me.text()}`).toBeTruthy();
      expect((await me.json()).data.mustChangePassword).toBe(true);
      const gated = await probeRoute(api, accessToken);
      expect(gated.status()).toBe(403);
      expect((await gated.json()).code).toBe('PASSWORD_CHANGE_REQUIRED');

      // Browser: login lands on the forced page (navigation hidden, log out still offered).
      await loginToForcedChange(page, user.email, initial);
      await expect(changePasswordForm(page).current).toBeVisible();
      await expect(page.getByRole('button', { name: COPY.logout }).or(page.getByRole('link', { name: COPY.logout })).first()).toBeVisible();

      // Any other page bounces back to the change page.
      await page.goto(home);
      await expect(page).toHaveURL(CHANGE_PW_URL);

      // Change it → the role's home.
      await fillChangePassword(page, initial, next);
      await expect(page).toHaveURL(homeRegex(home));

      // Other sessions (the API token above) were revoked; the gate is lifted for a fresh session.
      expect((await probeRoute(api, accessToken)).status()).toBe(401);
      const fresh = await apiLoginOk(api, user.email, next);
      expect(fresh.mustChangePassword).toBe(false);
      expect((await probeRoute(api, fresh.accessToken)).ok()).toBeTruthy();
      user.password = next;

      // Re-login: the old password fails, the new one goes straight home (no forced page).
      await signOutLocally(page);
      await submitLogin(page, user.email, initial);
      await expect(page.getByText(COPY.loginInvalid)).toBeVisible();
      await expect(page).toHaveURL(/\/auth\/login/);
      await loginToHome(page, user.email, next, home);
      await expect(page).not.toHaveURL(CHANGE_PW_URL);
    });
  }
});

test.describe('admin password reset re-arms the forced change', () => {
  test('ASM who already chose their own password is forced again after an admin reset', async ({ page }) => {
    const user = await newUser('ASM');
    // Put the user in the normal state: they chose their own password (flag cleared).
    await apiChangePassword(api, user, testPassword('self'));
    await loginToHome(page, user.email, user.password, '/review');
    await signOutLocally(page);

    // Admin sets a new password.
    const selfChosen = user.password;
    const adminSet = testPassword('admin');
    await adminSetPassword(api, user.id, adminSet);
    user.password = adminSet;

    // The user's own password is gone; the admin one works but is flagged.
    expect((await apiLogin(api, user.email, selfChosen)).status()).toBe(401);
    expect((await apiLoginOk(api, user.email, adminSet)).mustChangePassword).toBe(true);

    // Next browser login is forced to change.
    await loginToForcedChange(page, user.email, adminSet);
    await expect(page).toHaveURL(FORCED_CHANGE_URL);
    const final = testPassword('final');
    await fillChangePassword(page, adminSet, final);
    await expect(page).toHaveURL(homeRegex('/review'));
    user.password = final;
    expect((await apiLoginOk(api, user.email, final)).mustChangePassword).toBe(false);
  });
});
