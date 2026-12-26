import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import {
  findCodexRollout,
  getCodexHome,
  getCodexSessionsDir,
  listCodexProjectSessions,
  readThreadNames,
  rolloutDestination,
} from '../../src/core/codexStore.js';
import { readAllRecords } from '../../src/core/session.js';

const id = (n: number) => `019c1111-1111-7111-8111-11111111111${n}`;
const compress = (zlib as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync;

let scratch: string;
let previous: string | undefined;
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'codex-store-'));
  previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = join(scratch, 'codex');
});
afterEach(async () => {
  if (previous === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previous;
  await rm(scratch, { recursive: true, force: true });
});

async function rollout(n: number, meta: object, zst = false): Promise<string> {
  const dir = join(getCodexSessionsDir(), '2026', '12', '26');
  await mkdir(dir, { recursive: true });
  const file = join(dir, `rollout-2026-12-26T10-00-0${n}-${id(n)}.jsonl${zst ? '.zst' : ''}`);
  const text =
    JSON.stringify({ type: 'session_meta', payload: { id: id(n), source: 'cli', ...meta } }) + '\n';
  await writeFile(file, zst ? compress!(Buffer.from(text)) : text);
  return file;
}

describe('Codex store', () => {
  it('uses ~/.codex unless CODEX_HOME says otherwise', () => {
    expect(getCodexHome()).toBe(join(scratch, 'codex'));
    delete process.env.CODEX_HOME;
    expect(getCodexHome('/home/a')).toBe(join('/home/a', '.codex'));
  });

  it('lists only this project, without subagents, and reports forks apart', async () => {
    const project = join(scratch, 'app');
    await mkdir(project);
    const mine = await rollout(1, { cwd: project });
    await rollout(2, { cwd: join(scratch, 'app-old') });
    await rollout(3, { cwd: project, source: { subagent: { thread_spawn: {} } } });
    await rollout(4, { cwd: project, history_base: { thread_id: id(1) } });
    expect(await listCodexProjectSessions(project)).toEqual({ files: [mine], forks: [id(4)] });
  });

  it('finds nothing without a store', async () => {
    expect(await listCodexProjectSessions(scratch)).toEqual({ files: [], forks: [] });
    expect(await findCodexRollout(id(1))).toBeNull();
    expect((await readThreadNames()).size).toBe(0);
  });

  it.skipIf(!compress)('reads compressed rollouts', async () => {
    const file = await rollout(5, { cwd: scratch }, true);
    expect((await listCodexProjectSessions(scratch)).files).toEqual([file]);
    expect(await findCodexRollout(id(5))).toBe(file);
    expect(await readAllRecords(file)).toHaveLength(1);
  });

  it('takes the last name given to a thread', async () => {
    await mkdir(getCodexHome(), { recursive: true });
    await writeFile(
      join(getCodexHome(), 'session_index.jsonl'),
      ['one', 'two'].map((t) => JSON.stringify({ id: id(1), thread_name: t }) + '\n').join(''),
    );
    expect((await readThreadNames()).get(id(1))).toBe('two');
  });

  it('accepts only the file name Codex would use for the thread', () => {
    const name = `rollout-2026-12-26T10-00-01-${id(1)}.jsonl`;
    expect(rolloutDestination(name, id(1))).toBe(
      join(getCodexSessionsDir(), '2026', '12', '26', name),
    );
    for (const bad of [`../${name}`, name + '.zst', 'x.jsonl', '']) {
      expect(() => rolloutDestination(bad, id(1))).toThrow(/Refusing/);
    }
    expect(() => rolloutDestination(name, id(2))).toThrow(/Refusing/);
  });
});
