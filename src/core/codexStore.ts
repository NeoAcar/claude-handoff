/**
 * Where Codex CLI keeps its sessions.
 *
 *   $CODEX_HOME (default ~/.codex)
 *     sessions/YYYY/MM/DD/rollout-<local time>-<thread id>.jsonl
 *     session_index.jsonl    — thread names, one line per change
 *
 * Codex compresses rollouts it hasn't used for a while to `.jsonl.zst`.
 * Its sqlite files are an index it builds from the rollouts on its own;
 * this tool neither reads nor writes them.
 */

import { readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { codexPayload } from './codexRecord.js';
import { readFirstRecord, streamRecords } from './session.js';
import { canonicalizeProjectRoot, sameOnThisSystem } from './store.js';

const ROLLOUT_NAME = /^rollout-(\d{4})-(\d{2})-(\d{2})T[\d-]+-([0-9a-f-]{36})\.jsonl(\.zst)?$/;

export function getCodexHome(home: string = os.homedir()): string {
  return process.env.CODEX_HOME || path.join(home, '.codex');
}

export function getCodexSessionsDir(): string {
  return path.join(getCodexHome(), 'sessions');
}

/** Every rollout under a directory, whatever project it belongs to. */
async function listRollouts(dir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir, { recursive: true });
  } catch {
    return [];
  }
  return names.filter((n) => ROLLOUT_NAME.test(path.basename(n))).map((n) => path.join(dir, n));
}

export interface CodexProjectSessions {
  /** Rollouts of this project, newest first. */
  files: string[];
  /** Threads forked from another one: their file only holds what came after the fork. */
  forks: string[];
}

/**
 * The project's Codex sessions, by the directory each was started in.
 * Subagent threads are left out: they are work a session delegated, and
 * its own rollout already holds what they reported back.
 */
export async function listCodexProjectSessions(projectRoot: string): Promise<CodexProjectSessions> {
  const canonical = await canonicalizeProjectRoot(projectRoot);
  const found: Array<{ file: string; mtime: number }> = [];
  const forks: string[] = [];
  for (const file of await listRollouts(getCodexSessionsDir())) {
    const first = await readFirstRecord(file);
    if (first?.type !== 'session_meta') continue;
    const meta = codexPayload(first);
    if (typeof meta.cwd !== 'string' || typeof meta.id !== 'string') continue;
    if (typeof meta.source === 'object' && meta.source !== null) continue;
    if (!sameOnThisSystem(await canonicalizeProjectRoot(meta.cwd), canonical, canonical)) continue;
    if (meta.history_base) {
      forks.push(meta.id);
      continue;
    }
    found.push({ file, mtime: (await stat(file)).mtimeMs });
  }
  found.sort((a, b) => b.mtime - a.mtime);
  return { files: found.map((f) => f.file), forks };
}

/** The rollout of one thread, archived ones included, or null. */
export async function findCodexRollout(sessionId: string): Promise<string | null> {
  for (const dir of [getCodexSessionsDir(), path.join(getCodexHome(), 'archived_sessions')]) {
    const match = (await listRollouts(dir)).find(
      (f) => ROLLOUT_NAME.exec(path.basename(f))?.[4] === sessionId,
    );
    if (match) return match;
  }
  return null;
}

/** Name of a rollout inside a bundle's manifest entry, so the receiver can use the same one. */
export function rolloutBaseName(file: string): string {
  return path.basename(file).replace(/\.zst$/, '');
}

/**
 * Where a rollout with this name belongs. The name comes from a bundle,
 * so it must be exactly what Codex would have written for this thread.
 */
export function rolloutDestination(name: string, sessionId: string): string {
  const match = ROLLOUT_NAME.exec(name);
  if (!match || match[4] !== sessionId || match[5]) {
    throw new Error(
      `Refusing to import ${sessionId}: ${JSON.stringify(name)} is not a Codex session file name.`,
    );
  }
  return path.join(getCodexSessionsDir(), match[1], match[2], match[3], name);
}

/** Names Codex has given (or the user has set for) threads, by thread ID. */
export async function readThreadNames(): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  try {
    await streamRecords(path.join(getCodexHome(), 'session_index.jsonl'), (record) => {
      const { id, thread_name: name } = record;
      if (typeof id === 'string' && typeof name === 'string' && name !== '') names.set(id, name);
    });
  } catch {
    // no index: titles fall back to the first request
  }
  return names;
}
