import { existsSync, renameSync, copyFileSync, unlinkSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { STREAM_DIR, getDataDir } from './streamManager.js';
import { logger } from './logger.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LEGACY_FILES = ['order.json', 'skip_profiles.json', 'resume_policy.json', 'state.json'];
const LEGACY_DIRS = [STREAM_DIR, join(__dirname, 'data')];

function moveFile(from, to) {
  try {
    renameSync(from, to);
  } catch (err) {
    if (err.code === 'EXDEV') {
      copyFileSync(from, to);
      unlinkSync(from);
    } else {
      throw err;
    }
  }
}

export function migrateLegacyStateFiles() {
  const target = getDataDir();
  if (LEGACY_DIRS.includes(target)) return;

  for (const dir of LEGACY_DIRS) {
    for (const file of LEGACY_FILES) {
      const from = join(dir, file);
      const to = join(target, file);
      try {
        if (!existsSync(from) || existsSync(to)) continue;
        mkdirSync(target, { recursive: true });
        moveFile(from, to);
        logger.info(`Migrated ${file} to ${target}`);
      } catch (err) {
        logger.warn(`Could not migrate ${file}: ${err.message}`);
      }
    }
  }
}
