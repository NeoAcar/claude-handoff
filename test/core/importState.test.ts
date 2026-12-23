import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  effectiveMtimeMs,
  importStateKey,
  importStatePath,
  readImportState,
  writeImportState,
} from '../../src/core/importState.js';
import type { ImportState } from '../../src/core/importState.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'claude-handoff-state-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('importStatePath', () => {
  it('lives inside ~/.claude', () => {
    expect(importStatePath('/home/neo')).toBe(
      join('/home/neo', '.claude', 'claude-handoff', 'import-state.json'),
    );
  });
});

describe('effectiveMtimeMs', () => {
  const file = '/home/neo/.claude/projects/-p/abc.jsonl';
  const state: ImportState = {
    [importStateKey(file)]: { localMtimeMs: 2000, sourceMtimeMs: 1000 },
  };

  it('returns the source mtime while the file is as import left it', () => {
    expect(effectiveMtimeMs(state, file, 2000)).toBe(1000);
  });

  it('returns the real mtime once the file changed', () => {
    expect(effectiveMtimeMs(state, file, 3000)).toBe(3000);
  });

  it('returns the real mtime for a file import never wrote', () => {
    expect(effectiveMtimeMs(state, '/elsewhere/x.jsonl', 2000)).toBe(2000);
  });

  it('matches the same file written with a different spelling of the path', () => {
    expect(effectiveMtimeMs(state, '/home/neo/.claude/projects/-p/../-p/abc.jsonl', 2000)).toBe(
      1000,
    );
  });
});

describe('readImportState / writeImportState', () => {
  it('round-trips', async () => {
    const file = join(dir, 'nested', 'import-state.json');
    const state: ImportState = { '/a.jsonl': { localMtimeMs: 2, sourceMtimeMs: 1 } };
    await writeImportState(state, file);
    expect(await readImportState(file)).toEqual(state);
  });

  it('treats a missing file as empty', async () => {
    expect(await readImportState(join(dir, 'none.json'))).toEqual({});
  });

  it('treats a corrupt file as empty', async () => {
    const file = join(dir, 'bad.json');
    await writeFile(file, '{not json', 'utf-8');
    expect(await readImportState(file)).toEqual({});
  });

  it('drops malformed entries and keeps good ones', async () => {
    const file = join(dir, 'mixed.json');
    await writeFile(
      file,
      JSON.stringify({
        '/good.jsonl': { localMtimeMs: 2, sourceMtimeMs: 1 },
        '/bad.jsonl': { localMtimeMs: 'x' },
        '/null.jsonl': null,
      }),
      'utf-8',
    );
    expect(await readImportState(file)).toEqual({
      '/good.jsonl': { localMtimeMs: 2, sourceMtimeMs: 1 },
    });
    expect(JSON.parse(await readFile(file, 'utf-8'))['/bad.jsonl']).toBeDefined();
  });
});
