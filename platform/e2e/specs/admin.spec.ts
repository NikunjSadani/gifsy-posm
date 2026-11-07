import { test, expect } from '@playwright/test';
import { ROLES, login } from '../support/roles';

test.describe('admin portal', () => {
  test('admin lands on the Analytics dashboard', async ({ page }) => {
    // The Masters-overview landing was removed (dashboard consolidation); /admin now redirects to
    // /admin/analytics. This verifies the admin's real landing page.
    await login(page, ROLES.admin);
    await expect(page).toHaveURL(/\/admin\/analytics/);
    await expect(page.getByRole('heading', { name: 'Analytics' })).toBeVisible();
  });

  test('Element Types list renders the seeded type', async ({ page }) => {
    await login(page, ROLES.admin);
    await page.goto('/admin/posm-types');
    await expect(page.getByRole('heading', { name: 'Element Types' })).toBeVisible();
    await expect(page.getByText('STD', { exact: true }).first()).toBeVisible();
  });

  test('can create and then deactivate an Element type', async ({ page }) => {
    await login(page, ROLES.admin);
    await page.goto('/admin/posm-types');

    const code = `E2E-${Date.now().toString().slice(-6)}`;
    await page.getByRole('button', { name: /new element type/i }).click();
    await page.getByLabel('Code').fill(code);
    await page.getByLabel('Name').fill('E2E Temp Type');
    await page.getByRole('button', { name: /create element type/i }).click();

    // It appears in the list…
    await expect(page.getByText(code, { exact: true })).toBeVisible();

    // …then deactivate it (row action → confirm), so the suite leaves only an inactive temp row.
    const row = page.getByRole('row', { name: new RegExp(code) });
    await row.getByRole('button', { name: /deactivate/i }).click();
    await page.getByRole('button', { name: 'Deactivate' }).click();
    await expect(page.getByText('Element type deactivated')).toBeVisible();
  });
});
