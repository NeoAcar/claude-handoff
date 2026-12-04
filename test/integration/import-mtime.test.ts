/**
 * Claude Code deletes transcripts whose mtime is older than
 * `cleanupPeriodDays` (30 by default) when it starts. Import used to
 * set an imported transcript's mtime back to the sender's last edit,
 * so a session last touched more than a month ago was deleted on the
 * receiver's next launch. These tests pin the fix: the imported file
 * keeps the time it was written, and the iteration checks still treat
 * it as in sync with the bundle.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { appendFile, cp, mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { exportCommand } from '../../src/commands/export.js';
import { importCommand } from '../../src/commands/import.js';
import { readManifest } from '../../src/core/manifest.js';
import { sanitizeProjectKey } from '../../src/core/store.js';

const SESSION_ID = 'old0aaaa-bbbb-cccc-dddd-eeeeffff0000';
const DAY = 24 * 60 * 60 * 1000;

let scratch: string;
let originalHome: string | undefined;
let logs: string[];
let originalLog: typeof console.log;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'claude-handoff-mtime-'));
  originalHome = process.env.HOME;
  logs = [];
  originalLog = console.log;
  console.log = (...a: unknown[]) => {
    logs.push(a.join(' '));
  };
});

afterEach(async () => {
  console.log = originalLog;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  await rm(scratch, { recursive: true, force: true });
});

async function makeProject(label: string) {
  const home = join(scratch, `${label}-home`);
  const project = join(home, 'proj');
  await mkdir(project, { recursive: true });
  const storeDir = join(home, '.claude', 'projects', sanitizeProjectKey(project));
  await mkdir(storeDir, { recursive: true });
  return { home, project, storeDir };
}

const opts = { dryRun: false, noRedact: true, iKnowWhatImDoing: true };

/** Alice exports a session she last touched 60 days ago; Neo imports it. */
async function oldSessionHandedToNeo() {
  const alice = await makeProject('alice');
  const lines = [0, 1, 2].map((i) =>
    JSON.stringify({
      type: 'user',
      sessionId: SESSION_ID,
      cwd: alice.project,
      message: { role: 'user', content: `turn ${i}` },
    }),
  );
  const alicePath = join(alice.storeDir, `${SESSION_ID}.jsonl`);
  await writeFile(alicePath, lines.join('\n') + '\n', 'utf-8');
  const sixtyDaysAgo = new Date(Date.now() - 60 * DAY);
  await utimes(alicePath, sixtyDaysAgo, sixtyDaysAgo);
  process.env.HOME = alice.home;
  await exportCommand(alice.project, opts);

  const neo = await makeProject('neo');
  await cp(join(alice.project, '.claude-shared'), join(neo.project, '.claude-shared'), {
    recursive: true,
  });
  process.env.HOME = neo.home;
  await importCommand(neo.project, { dryRun: false, all: true, overwrite: false });
  return { alice, neo, neoPath: join(neo.storeDir, `${SESSION_ID}.jsonl`) };
}

describe('imported transcript mtime', () => {
  it('is not set back to the sender’s old mtime', async () => {
    const { neoPath } = await oldSessionHandedToNeo();
    const mtime = (await stat(neoPath)).mtimeMs;
    expect(Date.now() - mtime).toBeLessThan(DAY);
  });

  it('still counts as in sync on a second import', async () => {
    const { neo } = await oldSessionHandedToNeo();
    logs = [];
    await importCommand(neo.project, { dryRun: false, all: true, overwrite: false });
    expect(logs.some((l) => l.includes('in sync with bundle'))).toBe(true);
  });

  it('is not re-exported when nothing changed after import', async () => {
    const { neo } = await oldSessionHandedToNeo();
    const before = (await readManifest(join(neo.project, '.claude-shared')))!.sessions[0];
    logs = [];
    await exportCommand(neo.project, opts);
    const after = (await readManifest(join(neo.project, '.claude-shared')))!.sessions[0];
    expect(logs.some((l) => l.includes('no changes since last export'))).toBe(true);
    expect(after.exportedAt).toBe(before.exportedAt);
    expect(after.previousExports ?? []).toHaveLength(0);
  });

  it('counts as local work once Claude Code appends to it', async () => {
    const { neo, neoPath } = await oldSessionHandedToNeo();
    await appendFile(
      neoPath,
      JSON.stringify({ type: 'user', sessionId: SESSION_ID, cwd: neo.project }) + '\n',
      'utf-8',
    );
    await utimes(neoPath, new Date(), new Date(Date.now() + 5));
    logs = [];
    await importCommand(neo.project, { dryRun: false, all: true, overwrite: false });
    expect(logs.some((l) => l.includes('local copy has unshared work'))).toBe(true);

    await exportCommand(neo.project, opts);
    const entry = (await readManifest(join(neo.project, '.claude-shared')))!.sessions[0];
    expect(entry.sourceRecordCount).toBe(4);
    expect(entry.previousExports).toHaveLength(1);
  });

  it('keeps import state out of the project', async () => {
    const { neo } = await oldSessionHandedToNeo();
    const state = join(neo.home, '.claude', 'claude-handoff', 'import-state.json');
    expect((await stat(state)).isFile()).toBe(true);
  });
});
