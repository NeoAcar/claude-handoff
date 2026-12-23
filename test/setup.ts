/**
 * No test may see the real home directory.
 *
 * Tests point HOME at a scratch directory, but `os.homedir()` ignores HOME
 * on Windows and returns the user's real profile. A cleanup that removed
 * `getClaudeProjectsDir()` therefore deleted the developer's own Claude
 * Code sessions there. Two layers keep that from happening again:
 *
 * 1. HOME and USERPROFILE start out as an empty scratch directory, so the
 *    real one is out of reach even where the mock below doesn't apply.
 * 2. `os.homedir()` follows `process.env.HOME` on every platform, so tests
 *    that switch homes work on Windows too.
 */

import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, vi } from 'vitest';

const scratchHome = mkdtempSync(join(realpathSync(tmpdir()), 'claude-handoff-home-'));
process.env.HOME = scratchHome;
process.env.USERPROFILE = scratchHome;

vi.mock('node:os', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:os')>();
  // USERPROFILE is the scratch home set above; no test changes it.
  const homedir = () => process.env.HOME ?? process.env.USERPROFILE!;
  return { ...real, homedir, default: { ...real, homedir } };
});

const { homedir: realHomedir } = await vi.importActual<typeof import('node:os')>('node:os');
if (realHomedir() !== scratchHome) {
  throw new Error(`Refusing to run tests: they could reach the real home, ${realHomedir()}.`);
}

afterAll(() => rmSync(scratchHome, { recursive: true, force: true }));
