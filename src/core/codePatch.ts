/**
 * Uncommitted code, carried as a git patch.
 *
 * A session often stops before its edits are committed, and the
 * conversation then talks about code the receiver doesn't have. Export
 * writes those edits as `uncommitted.patch` in the bundle. Import stores
 * the patch under `~/.claude/` and prints the `git apply` command: the
 * tool itself never changes a working tree, on either side.
 *
 * A patch can't be redacted — a marker in the middle of a file would be
 * applied as code — so a file whose diff looks like it holds a secret is
 * left out whole, and named.
 */

import { lstat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isEnvFileName } from './envSecrets.js';
import { checkPatch, diffFile, patchedFiles } from './git.js';
import type { PatchFit } from './git.js';
import { isWindowsPath } from './paths.js';
import { findSecretKinds } from './redactor.js';
import type { RedactionPattern } from './redactor.js';

export const PATCH_FILE = 'uncommitted.patch';

/** Larger diffs are generated files or data, not edits worth handing over. */
export const MAX_FILE_PATCH_BYTES = 1024 * 1024;

export interface CodePatchSummary {
  /** Files the patch changes, relative to the repository root. */
  files: string[];
  /** Uncommitted files left out, and why. */
  omitted: Array<{ file: string; reason: string }>;
}

/**
 * Kinds of match that are ordinary in source code and don't make a file
 * a secret: contact addresses, server IPs, the author's own identity.
 */
const NOT_SECRET = new Set(['email', 'ip', 'account-email', 'account-org', 'account-id']);

const KEY_FILE =
  /(?:^|\/)(?:id_(?:rsa|dsa|ecdsa|ed25519)|[^/]+\.(?:pem|key|p12|pfx|keystore|jks))$/i;

/** Does the name alone say this file holds credentials? */
export function isCredentialFile(file: string): boolean {
  return isEnvFileName(path.posix.basename(file)) || KEY_FILE.test(file);
}

/** The content of a diff without its one-character line prefixes. */
export function patchContent(diff: string): string {
  return diff
    .split('\n')
    .map((line) => line.slice(1))
    .join('\n');
}

/**
 * Diff `files` (relative to `root`) against HEAD. `patterns` are the
 * exporter's own redaction patterns; undefined skips the secret check
 * (`--no-redact`).
 */
export async function buildCodePatch(
  root: string,
  files: string[],
  patterns: RedactionPattern[] | undefined,
): Promise<{ patch: string; summary: CodePatchSummary }> {
  const parts: string[] = [];
  const summary: CodePatchSummary = { files: [], omitted: [] };
  const omit = (file: string, reason: string) => summary.omitted.push({ file, reason });

  for (const file of files) {
    if (patterns !== undefined && isCredentialFile(file)) {
      omit(file, 'credential file');
      continue;
    }
    if (!(await isRegularOrGone(path.join(root, file)))) {
      omit(file, 'not a regular file');
      continue;
    }
    const diff = await diffFile(root, file, MAX_FILE_PATCH_BYTES);
    if (diff.kind === 'none') continue;
    if (diff.kind !== 'text') {
      omit(file, diff.kind === 'too-large' ? 'diff over 1 MB' : diff.kind);
      continue;
    }
    if (patterns !== undefined) {
      const content = patchContent(diff.patch);
      const kinds = findSecretKinds(content, patterns, NOT_SECRET);
      // A hunk can show a key's first line without its last.
      if (kinds.length === 0 && /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(content)) {
        kinds.push('private-key');
      }
      if (kinds.length > 0) {
        omit(file, `may hold a secret: ${kinds.join(', ')}`);
        continue;
      }
    }
    parts.push(diff.patch.endsWith('\n') ? diff.patch : diff.patch + '\n');
    summary.files.push(file);
  }
  return { patch: parts.join(''), summary };
}

async function isRegularOrGone(file: string): Promise<boolean> {
  try {
    return (await lstat(file)).isFile();
  } catch {
    return true; // deleted: the diff is a removal
  }
}

/** Where import keeps the patch that came with a session. */
export function importedPatchPath(sessionId: string, home: string = os.homedir()): string {
  return path.join(home, '.claude', 'claude-handoff', 'patches', `${sessionId}.patch`);
}

/**
 * What to tell the receiver about a stored patch. The files named are the
 * ones in the patch itself, not the manifest's list: a bundle can come
 * from anyone, and the two might disagree.
 */
export async function describeImportedPatch(
  projectRoot: string,
  patchPath: string,
): Promise<string[]> {
  const files = await patchedFiles(projectRoot, patchPath);
  if (files === undefined || files.length === 0) {
    return ["The bundle's uncommitted.patch is not a patch git can read; ignore it."];
  }
  const { root, fit } = await checkPatch(projectRoot, patchPath);
  const shown =
    files.slice(0, 5).join(', ') + (files.length > 5 ? `, +${files.length - 5} more` : '');
  return patchMessage({ root, fit, patchPath, count: files.length, shown });
}

export function patchMessage(args: {
  root: string | undefined;
  fit: PatchFit;
  patchPath: string;
  count: number;
  shown: string;
}): string[] {
  const { root, fit, patchPath, count, shown } = args;
  const what = `The sender's uncommitted changes to ${count} file(s) came along (${shown})`;
  if (fit === 'applied') return [`${what}, and your checkout already has them.`];
  const apply = `git -C ${shellQuote(root ?? '<your checkout>')} apply ${shellQuote(patchPath)}`;
  if (fit === 'clean') return [`${what}. Your files were not touched. To add them:`, `  ${apply}`];
  const why =
    fit === 'conflict'
      ? "They don't apply cleanly to your checkout: get on the sender's commit first, or add --3way to merge"
      : "Couldn't check them against your checkout";
  return [`${what}. ${why}:`, `  ${apply}`];
}

/**
 * Quote an argument for a command the user will paste. A Windows path is
 * written with `/` and, if needed, double quotes: the one spelling that
 * PowerShell, cmd and Git Bash all accept.
 */
export function shellQuote(text: string): string {
  if (isWindowsPath(text)) {
    const forward = text.replace(/\\/g, '/');
    return /^[A-Za-z0-9_@%+=:,./~-]+$/.test(forward) ? forward : `"${forward}"`;
  }
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}
