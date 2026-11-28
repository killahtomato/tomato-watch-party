import { rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const workspace = process.env.TWP_E2E_WORKSPACE || join(tmpdir(), 'twp-e2e-workspace');

export default async function globalTeardown() {
  try {
    rmSync(workspace, { recursive: true, force: true });
  } catch {}
}
