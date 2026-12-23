/**
 * Read-only git queries, for telling the receiver whether their checkout
 * has the code a session talks about. Nothing here changes a repository:
 * the tool never stages, commits or pushes.
 */

import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface GitState {
  /** Absolute path of the repository root. */
  root: string;
  /** Full hash of HEAD. */
  commit: string;
  /** Current branch, absent when HEAD is detached. */
  branch?: string;
  /** Paths with uncommitted changes (staged, unstaged or untracked), relative to `root`. */
  dirty: string[];
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

/** HEAD, branch and dirty paths for the repository containing `dir`; undefined outside one. */
export async function readGitState(dir: string): Promise<GitState | undefined> {
  try {
    const root = (await git(dir, ['rev-parse', '--show-toplevel'])).trim();
    const commit = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    const branch = (await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    const status = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    return {
      root,
      commit,
      branch: branch === 'HEAD' ? undefined : branch,
      dirty: parsePorcelainZ(status),
    };
  } catch {
    return undefined; // not a repository, no commits yet, or git missing
  }
}

/**
 * Paths from `git status --porcelain=v1 -z`. Each entry is `XY path`;
 * renames and copies are followed by an extra NUL-terminated original
 * path, which is skipped.
 */
export function parsePorcelainZ(output: string): string[] {
  const parts = output.split('\0');
  const paths: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    if (entry[0] === 'R' || entry[0] === 'C') i++;
  }
  return paths;
}

/**
 * Does the repository at `dir` contain `commit` in HEAD's history?
 * `false` also covers a commit that isn't in the repository at all.
 * Undefined when it can't be determined (not a repository, git missing).
 */
export async function hasCommit(dir: string, commit: string): Promise<boolean | undefined> {
  if (!/^[0-9a-f]{7,64}$/i.test(commit)) return false;
  try {
    await git(dir, ['rev-parse', '--show-toplevel']);
  } catch {
    return undefined;
  }
  try {
    await git(dir, ['merge-base', '--is-ancestor', commit, 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

export type FileDiff =
  | { kind: 'text'; patch: string }
  | { kind: 'none' | 'binary' | 'too-large' | 'not UTF-8 text' };

/** Options that keep a patch the same whatever the user's git config says. */
const PLAIN_DIFF = [
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--no-renames',
  '--src-prefix=a/',
  '--dst-prefix=b/',
];

/** One file's uncommitted changes (staged, unstaged or untracked) against HEAD. */
export async function diffFile(root: string, file: string, maxBytes: number): Promise<FileDiff> {
  const run = async (args: string[]): Promise<Buffer | undefined> => {
    try {
      const { stdout } = await execFileAsync('git', ['--no-optional-locks', ...args], {
        cwd: root,
        timeout: 15_000,
        maxBuffer: maxBytes,
        encoding: 'buffer',
      });
      return stdout;
    } catch (err) {
      const e = err as { code?: unknown; stdout?: Buffer };
      if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return undefined;
      // `diff --no-index` exits 1 when the files differ, which is the point.
      if (e.code === 1 && args.includes('--no-index') && e.stdout) return e.stdout;
      throw err;
    }
  };

  let out = await run(['--literal-pathspecs', 'diff', ...PLAIN_DIFF, 'HEAD', '--', file]);
  if (out !== undefined && out.length === 0) {
    const tracked = await run(['--literal-pathspecs', 'ls-files', '--', file]);
    if (tracked === undefined || tracked.length > 0) return { kind: 'none' };
    out = await run(['diff', ...PLAIN_DIFF, '--no-index', '--', '/dev/null', file]);
  }
  if (out === undefined) return { kind: 'too-large' };
  if (out.length === 0) return { kind: 'none' };
  const patch = out.toString('utf-8');
  // Decoding must be lossless, or the patch wouldn't match the file.
  if (!Buffer.from(patch, 'utf-8').equals(out)) return { kind: 'not UTF-8 text' };
  if (/^Binary files .* differ$/m.test(patch) && !/^@@ /m.test(patch)) return { kind: 'binary' };
  return { kind: 'text', patch };
}

/** How a patch relates to a checkout. */
export type PatchFit = 'clean' | 'applied' | 'conflict' | 'unknown';

/** Test a patch against the repository at `dir` with `git apply --check`, which changes nothing. */
export async function checkPatch(
  dir: string,
  patchPath: string,
): Promise<{ root: string | undefined; fit: PatchFit }> {
  let root: string;
  try {
    root = (await git(dir, ['rev-parse', '--show-toplevel'])).trim();
  } catch {
    return { root: undefined, fit: 'unknown' };
  }
  const applies = async (...flags: string[]): Promise<boolean> => {
    try {
      await git(root, ['apply', '--check', ...flags, patchPath]);
      return true;
    } catch {
      return false;
    }
  };
  if (await applies()) return { root, fit: 'clean' };
  if (await applies('--reverse')) return { root, fit: 'applied' };
  return { root, fit: 'conflict' };
}

/** Paths a patch really changes, read from the patch by git. Undefined if git can't parse it. */
export async function patchedFiles(dir: string, patchPath: string): Promise<string[] | undefined> {
  try {
    const out = await git(dir, ['apply', '--numstat', '-z', patchPath]);
    return out
      .split('\0')
      .filter((entry) => entry !== '')
      .map((entry) => entry.split('\t').slice(2).join('\t'));
  } catch {
    return undefined;
  }
}

/** `filePath` relative to `root` with forward slashes, or undefined when it lies outside. */
export function relativeInside(root: string, filePath: string): string | undefined {
  const rel = path.relative(root, filePath);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  return rel.split(path.sep).join('/');
}
