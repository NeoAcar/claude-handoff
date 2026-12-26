/**
 * Alice → Neo → Alice with a Codex session, each with their own home,
 * project path and account.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportCommand } from '../../src/commands/export.js';
import { importCommand } from '../../src/commands/import.js';
import { statusCommand } from '../../src/commands/status.js';
import { findCodexRollout } from '../../src/core/codexStore.js';
import { readManifest } from '../../src/core/manifest.js';
import { readAllRecords } from '../../src/core/session.js';

const SID = '019c1111-1111-7111-8111-111111111111';
const NAME = `rollout-2026-12-26T10-00-00-${SID}.jsonl`;
const saved = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME };
let scratch: string;
let log: string[];

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'codex-rt-'));
  delete process.env.CODEX_HOME;
  log = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => void log.push(a.join(' ')));
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(scratch, { recursive: true, force: true });
});

async function person(name: string) {
  const home = join(scratch, `${name}-home`);
  const project = join(home, name === 'alice' ? 'code' : 'work', 'app');
  await mkdir(project, { recursive: true });
  return { home, project, be: () => void (process.env.HOME = home) };
}

const line = (type: string, payload: unknown, ordinal: number) =>
  JSON.stringify({ timestamp: `2026-12-26T10:00:0${ordinal}Z`, ordinal, type, payload }) + '\n';

async function seed(alice: { home: string; project: string }) {
  const dir = join(alice.home, '.codex', 'sessions', '2026', '12', '26');
  await mkdir(dir, { recursive: true });
  const p = alice.project;
  await writeFile(
    join(dir, NAME),
    [
      ['session_meta', { id: SID, cwd: p, source: 'cli', creator_account_id: 'acct-alice-0001' }],
      [
        'event_msg',
        {
          type: 'item_completed',
          item: { type: 'UserMessage', content: [{ type: 'text', text: 'Fix login' }] },
        },
      ],
      [
        'response_item',
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: `<cwd>${p}</cwd> key AKIAIOSFODNN7EXAMPLE` }],
        },
      ],
      ['response_item', { type: 'reasoning', summary: [], encrypted_content: 'gAAAciphertext' }],
      [
        'event_msg',
        {
          type: 'item_completed',
          item: {
            type: 'FileChange',
            status: 'completed',
            changes: { [join(p, 'a.ts')]: { type: 'add', content: 'x' } },
          },
        },
      ],
    ]
      .map(([type, payload], i) => line(type as string, payload, i))
      .join(''),
  );
}

const exportOptions = {
  tool: 'codex' as const,
  dryRun: false,
  noRedact: false,
  iKnowWhatImDoing: false,
  envScan: false,
};
const importOptions = { dryRun: false, all: true, overwrite: false };
const share = (from: string, to: string) =>
  cp(join(from, '.claude-shared'), join(to, '.claude-shared'), { recursive: true, force: true });

describe('Codex round-trip', () => {
  it('lands in the receiver’s Codex store with their paths and nothing of the account', async () => {
    const [alice, neo] = [await person('alice'), await person('neo')];
    await seed(alice);
    alice.be();
    await exportCommand(alice.project, exportOptions);
    const bundle = await readFile(
      join(alice.project, '.claude-shared', 'sessions', SID, 'main.jsonl'),
      'utf-8',
    );
    expect(bundle).not.toMatch(/alice|gAAA|AKIAIOSFODNN7EXAMPLE/);
    const manifest = await readManifest(join(alice.project, '.claude-shared'));
    expect(manifest).toMatchObject({
      schemaVersion: 3,
      sessions: [{ tool: 'codex', rolloutName: NAME }],
    });

    await share(alice.project, neo.project);
    neo.be();
    await importCommand(neo.project, importOptions);
    const file = await findCodexRollout(SID);
    expect(file).toBe(join(neo.home, '.codex', 'sessions', '2026', '12', '26', NAME));
    const records = await readAllRecords(file!);
    expect(records.map((r) => r.ordinal)).toEqual([0, 1, 2, 3]);
    expect(records[0].payload).toEqual({ id: SID, cwd: neo.project, source: 'cli' });
    // Inside text, paths on Windows get forward slashes.
    expect(JSON.stringify(records[2])).toContain(`<cwd>${neo.project.replace(/\\/g, '/')}</cwd>`);
    const change = records[3].payload as { item: { changes: object } };
    expect(Object.keys(change.item.changes)).toEqual([join(neo.project, 'a.ts')]);
    expect(log.join('\n')).toContain(`codex resume ${SID}`);
    expect(log.join('\n')).not.toContain('claude --resume');
  });

  it('goes back and forth on the same session', async () => {
    const [alice, neo] = [await person('alice'), await person('neo')];
    await seed(alice);
    alice.be();
    await exportCommand(alice.project, exportOptions);
    await share(alice.project, neo.project);

    neo.be();
    await importCommand(neo.project, importOptions);
    await exportCommand(neo.project, exportOptions);
    expect(log.join('\n')).toContain('no changes since last export');
    await appendFile(
      (await findCodexRollout(SID))!,
      line(
        'event_msg',
        {
          type: 'item_completed',
          item: { type: 'UserMessage', content: [{ type: 'text', text: 'from Neo' }] },
        },
        4,
      ),
    );
    // One new record against one dropped on the way: must not look like a fork.
    await exportCommand(neo.project, exportOptions);
    await share(neo.project, alice.project);

    alice.be();
    await importCommand(alice.project, importOptions);
    expect(await readFile((await findCodexRollout(SID))!, 'utf-8')).toContain('from Neo');
    log.length = 0;
    await statusCommand(alice.project);
    expect(log.join('\n')).toMatch(
      /Local Codex sessions[\s\S]*Fix login[\s\S]*\[Codex\] Fix login/,
    );
  });

  it('points at Codex sessions when there are no Claude Code ones', async () => {
    const alice = await person('alice');
    await seed(alice);
    alice.be();
    expect(await exportCommand(alice.project, { ...exportOptions, tool: 'claude' })).toBe(0);
    expect(log.join('\n')).toContain('export --codex');
  });

  it('refuses a rollout name that isn’t one', async () => {
    const [alice, neo] = [await person('alice'), await person('neo')];
    await seed(alice);
    alice.be();
    await exportCommand(alice.project, exportOptions);
    await share(alice.project, neo.project);
    const file = join(neo.project, '.claude-shared', '.manifest.json');
    await writeFile(file, (await readFile(file, 'utf-8')).replace(NAME, '../../../evil.jsonl'));
    neo.be();
    await expect(importCommand(neo.project, importOptions)).rejects.toThrow(/Refusing to import/);
  });

  it('says why a forked session can’t be exported', async () => {
    const alice = await person('alice');
    await seed(alice);
    alice.be();
    const fork = SID.replace(/1$/, '2');
    await writeFile(
      join(alice.home, '.codex', 'sessions', '2026', '12', '26', NAME.replace(SID, fork)),
      line('session_meta', { id: fork, cwd: alice.project, source: 'cli', history_base: {} }, 0),
    );
    await expect(exportCommand(alice.project, { ...exportOptions, session: fork })).rejects.toThrow(
      /forked/,
    );
    expect(await exportCommand(alice.project, exportOptions)).toBe(1);
    expect(log.join('\n')).toContain(`Left out: ${fork}`);
  });
});
