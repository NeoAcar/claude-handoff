/**
 * A secret named once with its label and later used bare — even in a
 * different session — must not survive export.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { exportCommand } from '../../src/commands/export.js';
import { sanitizeProjectKey } from '../../src/core/store.js';

const TOKEN = 'z8Kq2Lm9Pw4Rt6Yv1Bn';
let scratch: string;
let originalHome: string | undefined;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'claude-handoff-learned-'));
  originalHome = process.env.HOME;
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  vi.restoreAllMocks();
  await rm(scratch, { recursive: true, force: true });
});

async function seed(): Promise<{ project: string }> {
  const home = join(scratch, 'home');
  const project = join(home, 'app');
  const store = join(home, '.claude', 'projects', sanitizeProjectKey(project));
  await mkdir(store, { recursive: true });
  await mkdir(project, { recursive: true });
  const session = (id: string, text: string, ts: string) =>
    JSON.stringify({
      type: 'user',
      sessionId: id,
      cwd: project,
      uuid: `${id}-u`,
      parentUuid: null,
      timestamp: ts,
      message: { role: 'user', content: text },
    }) + '\n';
  // The label appears only in an older session that is not being exported.
  await writeFile(
    join(store, 'older-0000.jsonl'),
    session('older-0000', `my config has API_KEY=${TOKEN} in it`, '2026-11-01T00:00:00Z'),
  );
  await writeFile(
    join(store, 'newer-1111.jsonl'),
    session(
      'newer-1111',
      `now run: echo ${TOKEN} | gh auth login --with-token`,
      '2026-11-02T00:00:00Z',
    ),
  );
  process.env.HOME = home;
  return { project };
}

describe('learned secrets', () => {
  it('scrubs a value learned from any local session where it appears without its label', async () => {
    const { project } = await seed();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await exportCommand(project, {
      dryRun: false,
      noRedact: false,
      iKnowWhatImDoing: false,
      session: 'newer',
    });
    const main = await readFile(
      join(project, '.claude-shared', 'sessions', 'newer-1111', 'main.jsonl'),
      'utf-8',
    );
    expect(main).not.toContain(TOKEN);
    expect(main).toContain('echo [REDACTED:secret-assignment] | gh auth login');
  });

  it('learns nothing when redaction is off', async () => {
    const { project } = await seed();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await exportCommand(project, {
      dryRun: false,
      noRedact: true,
      iKnowWhatImDoing: true,
      session: 'newer',
    });
    const main = await readFile(
      join(project, '.claude-shared', 'sessions', 'newer-1111', 'main.jsonl'),
      'utf-8',
    );
    expect(main).toContain(TOKEN);
  });

  it('learns from subagent transcripts as well', async () => {
    const { project } = await seed();
    const home = process.env.HOME!;
    const store = join(home, '.claude', 'projects', sanitizeProjectKey(project));
    const sub = join(store, 'newer-1111', 'subagents');
    await mkdir(sub, { recursive: true });
    const pw = 'Qx7-orchid-41-Lamp';
    await writeFile(
      join(sub, 'agent-a.jsonl'),
      JSON.stringify({
        type: 'user',
        sessionId: 'newer-1111',
        message: { content: `PASSWORD=${pw}` },
      }) + '\n',
    );
    await writeFile(
      join(store, 'newer-1111.jsonl'),
      JSON.stringify({
        type: 'user',
        sessionId: 'newer-1111',
        cwd: project,
        uuid: 'n',
        parentUuid: null,
        timestamp: '2026-11-03T00:00:00Z',
        message: { role: 'user', content: `psql with ${pw} worked` },
      }) + '\n',
    );
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await exportCommand(project, {
      dryRun: false,
      noRedact: false,
      iKnowWhatImDoing: false,
      session: 'newer',
    });
    const main = await readFile(
      join(project, '.claude-shared', 'sessions', 'newer-1111', 'main.jsonl'),
      'utf-8',
    );
    expect(main).not.toContain(pw);
    expect(main).toContain('psql with [REDACTED:password] worked');
  });
});
