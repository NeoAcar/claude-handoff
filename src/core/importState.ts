/**
 * Local record of what `import` wrote, kept in
 * `~/.claude/claude-handoff/import-state.json`.
 *
 * Export and import decide whether a session changed by comparing the
 * transcript's mtime with the `sourceMtimeMs` in the manifest. Import
 * used to set the imported file's mtime back to that source value so
 * the two matched. That made the file look as old as the sender's last
 * edit, and Claude Code deletes transcripts whose mtime is older than
 * `cleanupPeriodDays` (30 by default) when it starts — so a session
 * last touched more than a month ago was deleted on the receiver's
 * next launch.
 *
 * Imported files now keep the time they were written. This file maps
 * each one to the mtime it had right after import and the source
 * mtime it stands for. While the transcript still has that mtime,
 * nothing has touched it since the import, and it counts as the
 * source mtime; once Claude Code appends to it, its real mtime is used.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface ImportStateEntry {
  /** The transcript's mtime right after import wrote it. */
  localMtimeMs: number;
  /** The sender's mtime recorded in the manifest (`sourceMtimeMs`). */
  sourceMtimeMs: number;
}

/** Keyed by the absolute path of the local transcript. */
export type ImportState = Record<string, ImportStateEntry>;

export function importStatePath(home: string = os.homedir()): string {
  return path.join(home, '.claude', 'claude-handoff', 'import-state.json');
}

export function importStateKey(transcriptPath: string): string {
  // Codex compresses idle sessions in place; it is still the same transcript.
  return path.resolve(transcriptPath).replace(/\.zst$/, '');
}

/** Missing or unreadable state is an empty state: every file then counts by its real mtime. */
export async function readImportState(file: string = importStatePath()): Promise<ImportState> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf-8');
  } catch {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const state: ImportState = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const v = value as Partial<ImportStateEntry> | null;
      if (
        v !== null &&
        typeof v === 'object' &&
        typeof v.localMtimeMs === 'number' &&
        typeof v.sourceMtimeMs === 'number'
      ) {
        state[key] = { localMtimeMs: v.localMtimeMs, sourceMtimeMs: v.sourceMtimeMs };
      }
    }
    return state;
  } catch {
    return {};
  }
}

export async function writeImportState(
  state: ImportState,
  file: string = importStatePath(),
): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2) + '\n', 'utf-8');
  await rename(tmp, file);
}

/**
 * The mtime to compare against the manifest: the recorded source mtime
 * while the transcript is exactly as import left it, its real mtime
 * otherwise.
 */
export function effectiveMtimeMs(
  state: ImportState,
  transcriptPath: string,
  actualMtimeMs: number,
): number {
  const entry = state[importStateKey(transcriptPath)];
  if (entry !== undefined && entry.localMtimeMs === actualMtimeMs) return entry.sourceMtimeMs;
  return actualMtimeMs;
}
