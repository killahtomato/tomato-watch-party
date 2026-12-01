import { test, expect } from '@playwright/test';
import { joinRoom, seedHostTokens } from './harness.mjs';

test('movie library browses folders and their contents', async ({ page }) => {
  const root = await page.request.get('/api/movies/browse');
  expect(root.ok()).toBeTruthy();
  const rootData = await root.json();
  expect(rootData.folders.map((folder) => folder.name)).toContain('Series');

  const shows = await page.request.get('/api/movies/browse?dir=Series');
  expect(shows.ok()).toBeTruthy();
  const showsData = await shows.json();
  expect(showsData.movies.map((movie) => movie.name)).toContain('Series/episode.mp4');

  await seedHostTokens(page);
  await joinRoom(page, 'FolderHost');
  await page.click('.movie-panel-tab');
  await expect(page.locator('.movie-folder').filter({ hasText: 'Series' })).toBeVisible();

  await page.locator('.movie-folder').filter({ hasText: 'Series' }).click();
  await expect(page.locator('.movie-breadcrumbs')).toBeVisible();
  await expect(page.locator('.movie-item').filter({ hasText: 'episode' })).toBeVisible();

  await page.locator('.movie-item').filter({ hasText: 'episode' }).click();
  await expect(page.locator('.video-player video')).toBeVisible();
  await expect(page.locator('.host-controls .seek-bar')).toBeVisible();
});
