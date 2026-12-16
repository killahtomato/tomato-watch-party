import { test, expect } from '@playwright/test';
import { joinRoom } from './harness.mjs';

test('emoji picker inserts emoji and emoji-only messages render larger', async ({ page }) => {
  await joinRoom(page, 'EmojiUser');

  await page.click('.chat-emoji-btn');
  await expect(page.locator('.chat-emoji-popover')).toBeVisible();

  const pickerButton = page.locator('.chat-emoji-popover button[aria-label="😀"]').first();
  await expect(pickerButton).toBeVisible();
  await pickerButton.click();

  await expect(page.locator('.chat-input input')).not.toHaveValue('');
  await page.click('.chat-input button');

  const emojiMessage = page.locator('.chat-msg.emoji-only').last();
  await expect(emojiMessage).toBeVisible();
});
