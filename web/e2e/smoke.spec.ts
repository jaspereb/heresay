// W0 smoke test: the demo loads under its CSP, shows the wordmark and the demo host's hello, and asks for nothing off-site.
import { expect, test } from '@playwright/test';

test('the demo shows the wordmark and the hello', async ({ page }) => {
  const offsite: string[] = [];
  page.on('request', r => { if (!r.url().startsWith('http://127.0.0.1')) offsite.push(r.url()); });
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

  await page.goto('/demo/');
  await expect(page.getByRole('heading', { name: 'Heresay' })).toBeVisible();
  await expect(page.getByRole('status')).toContainText('app.hello: Heresay');
  await expect(page.locator('html')).toHaveAttribute('data-state', 'ready');
  expect(offsite).toEqual([]);
  expect(errors).toEqual([]);
});
