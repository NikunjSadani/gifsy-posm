import { test, expect, request as pwRequest, type APIRequestContext } from '@playwright/test';
import { ROLES, login, homeRegex } from '../support/roles';
import {
  API_URL, COPY, CHANGE_PW_URL, type TestUser,
  createUser, deactivateUser, apiLogin, apiLoginOk, apiChangePassword,
  loginToHome, openChangePasswordFromMenu, fillChangePassword, changePasswordForm, testPassword,
} from '../support/password';

/**
 * Voluntary change-password from the portal menu (FORGOT-PASSWORD-PLAN.md §UI: "Change password" in
 * every portal menu — admin, review/ASM, audit, auditor-admin, vendor, field).
 */

test.describe('"Change password" is in every portal menu', () => {
  // Read-only for the seeded logins: open the page, never submit.
  for (const role of Object.values(ROLES)) {
    test(`${role.key} (${role.label}) reaches the change page from the ${role.home} menu`, async ({ page }) => {
      await login(page, role);
      await openChangePasswordFromMenu(page);
      await expect(changePasswordForm(page).current).toBeVisible();
    });
  }
});

test.describe('voluntary change from the menu', () => {
  let api: APIRequestContext;
  let user: TestUser | undefined;

  test.beforeAll(async () => {
    api = await pwRequest.newContext({ baseURL: API_URL });
  });

  test.afterAll(async () => {
    if (user) await deactivateUser(api, user.id);
    await api.dispose();
  });

  test('wrong current password shows the error and keeps the user signed in; right one changes it', async ({ page }) => {
    user = await createUser(api, 'ASM', testPassword('init'));
    // An existing, settled user: they already chose their own password (no forced change).
    await apiChangePassword(api, user, testPassword('self'));
    const current = user.password;
    await loginToHome(page, user.email, current, '/review');

    await openChangePasswordFromMenu(page);

    // Wrong current password → the error, still on the page, still signed in.
    await fillChangePassword(page, 'not-my-current-password', testPassword('nope'));
    await expect(page.getByText(COPY.wrongCurrent)).toBeVisible();
    await expect(page).toHaveURL(CHANGE_PW_URL);
    await page.goto('/review');
    await expect(page).toHaveURL(homeRegex('/review'));
    // …and the password did NOT change.
    expect((await apiLogin(api, user.email, current)).ok()).toBeTruthy();

    // Right current password → changed; this browser stays signed in.
    await openChangePasswordFromMenu(page);
    const next = testPassword('new');
    await fillChangePassword(page, current, next);
    // The FE may stay on the page with a success note or go back to the portal — either is fine,
    // but the error must not appear and the session must survive.
    await expect.poll(async () =>
      !CHANGE_PW_URL.test(page.url()) || (await page.getByText(/password (changed|updated)/i).first().isVisible()),
    ).toBe(true);
    await expect(page.getByText(COPY.wrongCurrent)).toHaveCount(0);
    user.password = next;

    await page.goto('/review');
    await expect(page).toHaveURL(homeRegex('/review'));
    expect((await apiLogin(api, user.email, current)).status()).toBe(401);
    expect((await apiLoginOk(api, user.email, next)).mustChangePassword).toBe(false);
  });
});
