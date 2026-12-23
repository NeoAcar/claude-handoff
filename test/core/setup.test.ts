import { afterEach, describe, expect, it } from 'vitest';
import os, { homedir, tmpdir } from 'node:os';
import { realpathSync } from 'node:fs';
import { getClaudeProjectsDir } from '../../src/core/store.js';

const start = process.env.HOME!;
afterEach(() => {
  process.env.HOME = start;
});

describe('test isolation', () => {
  it('starts in a scratch home, by HOME and by USERPROFILE', () => {
    expect(start.startsWith(realpathSync(tmpdir()))).toBe(true);
    expect(process.env.USERPROFILE).toBe(start);
    expect(getClaudeProjectsDir().startsWith(start)).toBe(true);
  });

  it('never falls back to the real home when a test unsets HOME', () => {
    delete process.env.HOME;
    expect(homedir()).toBe(start);
    expect(os.homedir()).toBe(start);
  });

  it('follows HOME on every platform', () => {
    process.env.HOME = '/somewhere/else';
    expect(homedir()).toBe('/somewhere/else');
    expect(os.homedir()).toBe('/somewhere/else');
  });
});
