import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  buildCodePatch,
  describeImportedPatch,
  importedPatchPath,
  isCredentialFile,
  MAX_FILE_PATCH_BYTES,
  patchContent,
  patchMessage,
  shellQuote,
} from '../../src/core/codePatch.js';
import { checkPatch, patchedFiles } from '../../src/core/git.js';
import { findSecretKinds, literalPattern } from '../../src/core/redactor.js';

let scratch: string;
let repo: string;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

beforeEach(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), 'claude-handoff-patch-')));
  repo = join(scratch, 'repo');
  await mkdir(join(repo, 'src'), { recursive: true });
  await writeFile(join(repo, 'src/a.ts'), 'one\ntwo\nthree\n');
  await writeFile(join(repo, 'gone.ts'), 'bye\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
});
afterEach(() => rm(scratch, { recursive: true, force: true }));

describe('buildCodePatch', () => {
  it('carries edits, new files, staged files and deletions, and they apply to a fresh clone', async () => {
    const clone = join(scratch, 'clone');
    git(scratch, 'clone', '-q', repo, clone);
    await writeFile(join(repo, 'src/a.ts'), 'one\nTWO\nthree'); // also drops the final newline
    await writeFile(join(repo, 'src/new file ş.ts'), 'fresh\n');
    await writeFile(join(repo, 'staged.ts'), 'staged\n');
    git(repo, 'add', 'staged.ts');
    await rm(join(repo, 'gone.ts'));
    const before = git(repo, 'status', '--porcelain');

    const files = ['src/a.ts', 'src/new file ş.ts', 'staged.ts', 'gone.ts'];
    const { patch, summary } = await buildCodePatch(repo, files, []);
    expect(summary).toEqual({ files, omitted: [] });
    expect(git(repo, 'status', '--porcelain')).toBe(before);

    const patchPath = join(scratch, 'x.patch');
    await writeFile(patchPath, patch);
    expect((await patchedFiles(clone, patchPath))!.sort()).toEqual([...files].sort());
    expect((await checkPatch(join(clone, 'src'), patchPath)).fit).toBe('clean');
    git(clone, 'apply', patchPath);
    // Git for Windows checks text out with CRLF by default.
    const read = async (f: string) => (await readFile(join(clone, f), 'utf-8')).replace(/\r/g, '');
    expect(await read('src/a.ts')).toBe('one\nTWO\nthree');
    expect(await read('src/new file ş.ts')).toBe('fresh\n');
    expect((await checkPatch(clone, patchPath)).fit).toBe('applied');
    await writeFile(join(clone, 'src/a.ts'), 'something else\n');
    expect((await checkPatch(clone, patchPath)).fit).toBe('conflict');
    expect((await checkPatch(scratch, patchPath)).fit).toBe('unknown');
  });

  it('ignores git config that would change the patch format', async () => {
    git(repo, 'config', 'diff.noprefix', 'true');
    git(repo, 'config', 'color.diff', 'always');
    git(repo, 'config', 'diff.external', 'false');
    await writeFile(join(repo, 'src/a.ts'), 'changed\n');
    const { patch } = await buildCodePatch(repo, ['src/a.ts'], []);
    expect(patch).toContain('--- a/src/a.ts\n+++ b/src/a.ts\n');
  });

  it('leaves out whole files that may hold a secret, and says why', async () => {
    const key = 'sk-ant-' + 'api03-Zx9Kq2Lm8Pw4';
    await writeFile(join(repo, 'src/a.ts'), `const k = '${key}';\n`);
    await writeFile(join(repo, 'env.ts'), `use('maple-Orchid-63')\n`);
    await writeFile(join(repo, 'ok.ts'), `mail('dev@company.io', '52.1.2.3')\n`);
    await writeFile(join(repo, '.env'), 'PORT=1\n');
    const env = literalPattern('env-value', 'maple-Orchid-63', '[REDACTED:env:X]', true);
    const files = ['src/a.ts', 'env.ts', 'ok.ts', '.env'];
    const { patch, summary } = await buildCodePatch(repo, files, [env]);
    expect(summary.files).toEqual(['ok.ts']);
    expect(summary.omitted).toEqual([
      { file: 'src/a.ts', reason: 'may hold a secret: anthropic-key' },
      { file: 'env.ts', reason: 'may hold a secret: env-value' },
      { file: '.env', reason: 'credential file' },
    ]);
    expect(patch).not.toContain(key);
    expect(patch).toContain('dev@company.io'); // code must stay exact

    // The start of a private key is enough.
    await writeFile(join(repo, 'k.ts'), '-----BEGIN RSA ' + 'PRIVATE KEY-----\nMIIE\n');
    expect((await buildCodePatch(repo, ['k.ts'], [])).summary.files).toEqual([]);

    // Removing a hardcoded key puts it in the diff too.
    git(repo, 'add', 'src/a.ts');
    git(repo, 'commit', '-qm', 'oops');
    await writeFile(join(repo, 'src/a.ts'), 'clean\n');
    expect((await buildCodePatch(repo, ['src/a.ts'], [])).summary.files).toEqual([]);
    // Without redaction the check is off.
    expect((await buildCodePatch(repo, ['src/a.ts'], undefined)).summary.files).toHaveLength(1);
  });

  it('leaves out binary, oversized, non-UTF-8 and linked files; skips unchanged ones', async () => {
    await writeFile(join(repo, 'b.bin'), Buffer.from([0, 1, 2, 0, 255]));
    await writeFile(join(repo, 'big.txt'), 'x\n'.repeat(MAX_FILE_PATCH_BYTES));
    await writeFile(join(repo, 'latin.txt'), Buffer.from([0x63, 0xe9, 0x0a]));
    await symlink('/etc/hostname', join(repo, 'link'));
    const files = ['b.bin', 'big.txt', 'latin.txt', 'link', 'src/a.ts'];
    const { patch, summary } = await buildCodePatch(repo, files, []);
    expect(patch).toBe('');
    expect(summary.files).toEqual([]);
    expect(summary.omitted).toEqual([
      { file: 'b.bin', reason: 'binary' },
      { file: 'big.txt', reason: 'diff over 1 MB' },
      { file: 'latin.txt', reason: 'not UTF-8 text' },
      { file: 'link', reason: 'not a regular file' },
    ]);
  });
});

describe('describeImportedPatch', () => {
  it('names the files in the patch and gives the command', async () => {
    await writeFile(join(repo, 'src/a.ts'), 'changed\n');
    const { patch } = await buildCodePatch(repo, ['src/a.ts'], []);
    const patchPath = join(scratch, 'x.patch');
    await writeFile(patchPath, patch);
    git(repo, 'checkout', '-q', '.');
    const lines = await describeImportedPatch(repo, patchPath);
    expect(lines[0]).toContain('1 file(s) came along (src/a.ts)');
    expect(lines[1].trim()).toBe(`git -C ${repo} apply ${patchPath}`.replace(/\\/g, '/'));
  });

  it('says so when the patch is unreadable', async () => {
    const patchPath = join(scratch, 'bad.patch');
    await writeFile(patchPath, 'not a patch\n');
    expect((await describeImportedPatch(repo, patchPath))[0]).toContain('not a patch');
  });
});

describe('helpers', () => {
  it('patchMessage covers each outcome', () => {
    const base = { root: '/r', patchPath: '/p', count: 1, shown: 'a' };
    expect(patchMessage({ ...base, fit: 'applied' })).toHaveLength(1);
    expect(patchMessage({ ...base, fit: 'clean' })[0]).toContain('not touched');
    expect(patchMessage({ ...base, fit: 'conflict' })[0]).toContain('--3way');
    expect(patchMessage({ ...base, root: undefined, fit: 'unknown' })[1]).toContain(
      '<your checkout>',
    );
  });

  it('isCredentialFile knows env and key files, not templates', () => {
    for (const f of ['.env', 'app/.env.local', 'certs/site.pem', 'id_rsa']) {
      expect(isCredentialFile(f), f).toBe(true);
    }
    for (const f of ['.env.example', 'src/key.ts', 'keyboard.tsx']) {
      expect(isCredentialFile(f), f).toBe(false);
    }
  });

  it('patchContent drops the line prefixes', () => {
    expect(patchContent('+a\n-b\n c')).toBe('a\nb\nc');
  });

  it('shellQuote quotes only when needed', () => {
    expect(shellQuote('/a/b-c.patch')).toBe('/a/b-c.patch');
    expect(shellQuote("/it's here")).toBe(`'/it'\\''s here'`);
  });

  it('importedPatchPath stays inside ~/.claude', () => {
    expect(importedPatchPath('abc', '/home/neo')).toBe(
      join('/home/neo', '.claude', 'claude-handoff', 'patches', 'abc.patch'),
    );
  });

  it('findSecretKinds ignores the named kinds but not a secret inside one', () => {
    const inner = literalPattern('env-value', 'hunter22xyz', 'x', true);
    const text = 'hunter22xyz@mail.com';
    expect(findSecretKinds(text, [], new Set(['email']))).toEqual([]);
    expect(findSecretKinds(text, [inner], new Set(['email']))).toEqual(['env-value']);
  });
});
