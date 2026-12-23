/** Alice stops mid-edit; Neo gets the session and her uncommitted code, and decides to apply it. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, execSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { exportArchiveCommand, importArchiveCommand } from '../../src/commands/archive.js';
import { exportCommand } from '../../src/commands/export.js';
import { sanitizeProjectKey } from '../../src/core/store.js';

const SID = 'patch000-1111-2222-3333-444444444444';
const KEY = 'sk-ant-' + 'api03-Zx9Kq2Lm8Pw4';
let scratch: string;
let alice: string;
let neo: string;
let originalHome: string | undefined;
let output: string[];
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    encoding: 'utf-8',
  });
const opts = { dryRun: false, noRedact: false, iKnowWhatImDoing: false };

beforeEach(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), 'claude-handoff-code-')));
  originalHome = process.env.HOME;
  output = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => void output.push(a.join(' ')));
  alice = join(scratch, 'alice', 'app');
  neo = join(scratch, 'neo', 'work', 'app');
  await mkdir(alice, { recursive: true });
  await writeFile(join(alice, 'a.ts'), 'old\n');
  await writeFile(join(alice, 'secret.ts'), 'old\n');
  await writeFile(join(alice, '.gitignore'), '.claude-handoff/\n*.handoff\n');
  git(alice, 'init', '-q', '-b', 'main');
  git(alice, 'add', '.');
  git(alice, 'commit', '-qm', 'init');
  git(scratch, 'clone', '-q', alice, neo);
  await writeFile(join(alice, 'a.ts'), 'new\n');
  await writeFile(join(alice, 'secret.ts'), `k = '${KEY}'\n`);
  await writeFile(join(alice, 'mine.ts'), 'not touched by the session\n');

  const store = join(scratch, 'alice', '.claude', 'projects', sanitizeProjectKey(alice));
  await mkdir(store, { recursive: true });
  const record = {
    type: 'assistant',
    sessionId: SID,
    cwd: alice,
    message: {
      role: 'assistant',
      content: ['a.ts', 'secret.ts'].map((f, i) => ({
        type: 'tool_use',
        id: `t${i}`,
        name: 'Edit',
        input: { file_path: join(alice, f) },
      })),
    },
  };
  await writeFile(join(store, `${SID}.jsonl`), JSON.stringify(record) + '\n');
  process.env.HOME = join(scratch, 'alice');
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  await rm(scratch, { recursive: true, force: true });
});

describe('uncommitted code', () => {
  it('travels in the archive, leaves the checkout alone, and applies with the printed command', async () => {
    const file = join(scratch, 'x.handoff');
    await exportArchiveCommand(alice, file, opts);
    const sent = output.join('\n');
    expect(sent).toContain('Carries uncommitted changes to 1 file(s)');
    expect(sent).toContain('secret.ts (may hold a secret: anthropic-key)');
    expect(sent).not.toContain('mine.ts');

    process.env.HOME = join(scratch, 'neo');
    output = [];
    await importArchiveCommand(neo, file, { dryRun: false, all: true, overwrite: false });
    expect((await readFile(join(neo, 'a.ts'), 'utf-8')).trim()).toBe('old');
    expect(git(neo, 'status', '--porcelain')).toBe('');
    const got = output.join('\n');
    expect(got).toContain('were not committed (secret.ts)');
    const command = output.find((l) => l.trim().startsWith('git -C'))!;
    const patch = await readFile(command.trim().split(' ').pop()!, 'utf-8');
    expect(patch).not.toContain(KEY);
    execSync(command.trim());
    expect((await readFile(join(neo, 'a.ts'), 'utf-8')).trim()).toBe('new');
  });

  it('stays out with --no-code, and is explained in HANDOFF.md otherwise', async () => {
    const patch = join(alice, '.claude-shared', 'sessions', SID, 'uncommitted.patch');
    const there = () =>
      access(patch).then(
        () => true,
        () => false,
      );
    await exportCommand(alice, { ...opts, includeCode: false });
    expect(await there()).toBe(false);
    await rm(join(alice, '.claude-shared'), { recursive: true });
    await exportCommand(alice, opts);
    expect(await there()).toBe(true);
    // Git must not convert line endings in the bundle, or the patch stops applying.
    const attributes = join(alice, '.claude-shared', '.gitattributes');
    expect(await readFile(attributes, 'utf-8')).toBe('* -text\n');
    const handoff = await readFile(join(patch, '..', 'HANDOFF.md'), 'utf-8');
    expect(handoff).toContain('## Uncommitted changes in `uncommitted.patch`');
    expect(handoff).toContain('## Not in that commit');
  });

  it('a dry run lists the files', async () => {
    await exportCommand(alice, { ...opts, dryRun: true, all: true });
    expect(output.join('\n')).toMatch(/Uncommitted code that goes with them[\s\S]*a\.ts/);
  });
});
