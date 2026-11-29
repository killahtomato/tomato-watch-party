import { test, expect } from '@playwright/test';
import { joinRoom } from './harness.mjs';

test('DJ library browses folders and their tracks', async ({ page }) => {
  await joinRoom(page, 'DjFolderUser');
  await page.locator('.room-switcher .room-btn').nth(1).click();
  await expect(page.locator('.dj-room')).toBeVisible();

  const folder = page.locator('.dj-folder').filter({ hasText: 'Album' });
  await expect(folder).toBeVisible();

  await folder.click();
  await expect(page.locator('.dj-breadcrumbs')).toBeVisible();
  await expect(page.locator('.dj-track').filter({ hasText: 'song' })).toBeVisible();
});
