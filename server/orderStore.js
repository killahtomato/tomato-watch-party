import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'fs';
import { join } from 'path';
import { getDataDir, isSafeName } from './streamManager.js';
import { logger } from './logger.js';

const ORDER_FILE = join(getDataDir(), 'order.json');
const MAX_ITEMS = 1000;

function readStore() {
  try {
    const data = JSON.parse(readFileSync(ORDER_FILE, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

export function getOrder(room) {
  if (room !== 'dj' && room !== 'movie') return [];
  const order = readStore()[room];
  if (!Array.isArray(order)) return [];
  return order.filter(name => typeof name === 'string' && isSafeName(name)).slice(0, MAX_ITEMS);
}

export function setOrder(room, names) {
  if (room !== 'dj' && room !== 'movie') throw new Error('Invalid room');
  if (!Array.isArray(names)) throw new Error('Invalid order');

  const clean = names
    .filter(name => typeof name === 'string' && isSafeName(name))
    .slice(0, MAX_ITEMS);

  const store = readStore();
  store[room] = clean;

  try {
    mkdirSync(getDataDir(), { recursive: true });
    const tmpPath = `${ORDER_FILE}.tmp-${process.pid}`;
    writeFileSync(tmpPath, JSON.stringify(store, null, 2));
    renameSync(tmpPath, ORDER_FILE);
  } catch (err) {
    logger.error(`Failed to save playback order: ${err.message}`);
    throw err;
  }

  return clean;
}
