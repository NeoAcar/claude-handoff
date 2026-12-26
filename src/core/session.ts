/**
 * JSONL session file read/write with streaming.
 *
 * Never reads entire files into memory — processes line by line.
 */

import { createReadStream, createWriteStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import * as zlib from 'node:zlib';
import { extractAccountIdentity } from './sanitizeRecord.js';
import type { AccountIdentity } from './sanitizeRecord.js';
import { titleFromRecord, truncateTitle } from './title.js';
import { ActivityCollector } from './activity.js';
import type { SessionActivity } from './activity.js';
import { learnSecretValues } from './redactor.js';
import type { LearnedSecret } from './redactor.js';

// --- Types ---

/** A single record from a session JSONL file. */
export interface SessionRecord {
  type: string;
  sessionId?: string;
  cwd?: string;
  timestamp?: string;
  [key: string]: unknown;
}

/** Metadata extracted from a session file by scanning its records. */
export interface SessionMeta {
  sessionId: string;
  filePath: string;
  customTitle?: string;
  /** Auto-generated title (`ai-title` record), written by newer Claude Code versions. */
  aiTitle?: string;
  /** First line of the first thing the user actually typed (see `title.ts`). */
  firstPrompt?: string;
  lastPrompt?: string;
  firstTimestamp?: string;
  lastTimestamp?: string;
  recordCount: number;
  stats: StreamStats;
  /** Claude Code version that wrote the most recent record carrying one. */
  claudeCodeVersion?: string;
  /** The same, for sessions of another tool (Codex). */
  toolVersion?: string;
  /** Account identifiers Claude Code recorded in this transcript. */
  identity: AccountIdentity;
  /**
   * Values found next to a secret label (`password=`, `Bearer `, …), only
   * when asked for — export scrubs them everywhere else they appear.
   */
  learnedSecrets?: LearnedSecret[];
  /** What the session did, from its tool calls (see `activity.ts`). */
  activity: SessionActivity;
  /**
   * The session opens with Claude Code's summary of an earlier one: it
   * picked up after that conversation ran out of context.
   */
  continuesEarlier: boolean;
}

const CONTINUATION_OPENING = 'This session is being continued from a previous conversation';

/** Does this user record open with the summary Claude Code writes when a session continues another? */
export function isContinuationOpening(record: SessionRecord): boolean {
  if (record.type !== 'user') return false;
  const content = (record as { message?: { content?: unknown } }).message?.content;
  if (typeof content === 'string') return content.startsWith(CONTINUATION_OPENING);
  if (!Array.isArray(content)) return false;
  const first = content.find(
    (b): b is { type: 'text'; text: string } =>
      typeof b === 'object' && b !== null && b.type === 'text' && typeof b.text === 'string',
  );
  return first !== undefined && first.text.startsWith(CONTINUATION_OPENING);
}

type TitleFields = Pick<SessionMeta, 'customTitle' | 'aiTitle' | 'firstPrompt' | 'lastPrompt'>;

/**
 * A session's title, unshortened: the user's own title wins, then the
 * auto-generated one, then the first thing they asked, then the last
 * prompt. This is raw transcript text — redact it before it leaves the
 * machine, and only then shorten it.
 */
export function fullSessionTitle(meta: TitleFields): string | undefined {
  return meta.customTitle ?? meta.aiTitle ?? meta.firstPrompt ?? meta.lastPrompt;
}

/** A session's title shortened for display on this machine. */
export function sessionTitle(meta: TitleFields): string | undefined {
  const title = fullSessionTitle(meta);
  return title === undefined ? undefined : truncateTitle(title);
}

/**
 * Parse-recovery statistics returned from a streaming read.
 * malformedLines = recoveredLines + skippedLines.
 */
export interface StreamStats {
  malformedLines: number;
  recoveredLines: number;
  skippedLines: number;
}

function emptyStats(): StreamStats {
  return { malformedLines: 0, recoveredLines: 0, skippedLines: 0 };
}

/**
 * Attempt to recover a malformed line by splitting on `}{` boundaries.
 * Returns the recovered records or null if recovery fails.
 *
 * Real-world case: Claude Code sometimes emits two JSON records
 * concatenated without a newline.
 */
function trySplitConcatenated(line: string): SessionRecord[] | null {
  if (!line.includes('}{')) return null;

  const parts = line.split('}{');
  const rebuilt = parts.map((p, i) => {
    if (parts.length === 1) return p;
    if (i === 0) return p + '}';
    if (i === parts.length - 1) return '{' + p;
    return '{' + p + '}';
  });

  const records: SessionRecord[] = [];
  for (const chunk of rebuilt) {
    try {
      records.push(JSON.parse(chunk) as SessionRecord);
    } catch {
      return null;
    }
  }
  return records;
}

/**
 * Does a `--session` selector pick this session? Matches a session ID
 * prefix, or a case-insensitive substring of the title.
 */
export function matchesSessionSelector(
  selector: string,
  sessionId: string,
  title: string | undefined,
): boolean {
  if (sessionId.startsWith(selector)) return true;
  return title !== undefined && title.toLowerCase().includes(selector.toLowerCase());
}

// --- Streaming read ---

/** Open a session file as text, decompressing `.zst` (Codex compresses idle sessions). */
function openSessionFile(filePath: string): Readable {
  const file = createReadStream(filePath);
  if (!filePath.endsWith('.zst')) return file;
  // Added in Node 22.15 / 23.8; the package supports Node 20.
  const createDecompress = (zlib as { createZstdDecompress?: () => NodeJS.ReadWriteStream })
    .createZstdDecompress;
  if (!createDecompress) {
    file.destroy();
    throw new Error(
      `${filePath} is compressed, and Node ${process.versions.node} can't read it. ` +
        'Use Node 22.15 or newer.',
    );
  }
  const decompress = createDecompress() as unknown as Readable & NodeJS.WritableStream;
  file.on('error', (err) => decompress.destroy(err));
  decompress.on('close', () => file.destroy());
  file.pipe(decompress);
  return decompress;
}

/**
 * The file's lines, one at a time. Only `\n` ends a line: `readline` also
 * splits at U+2028 and U+2029, which JSON strings may contain as they are,
 * and a record cut in two there was dropped as malformed.
 */
export async function* readLines(filePath: string): AsyncGenerator<string> {
  const input = openSessionFile(filePath);
  const decoder = new StringDecoder('utf-8');
  let pending: string[] = []; // pieces of a line longer than one chunk
  try {
    for await (const chunk of input) {
      const lines = decoder.write(chunk as Buffer).split('\n');
      for (let i = 0; i < lines.length - 1; i++) {
        pending.push(lines[i]);
        yield pending.join('');
        pending = [];
      }
      pending.push(lines[lines.length - 1]);
    }
    pending.push(decoder.end());
    const last = pending.join('');
    if (last !== '') yield last;
  } finally {
    input.destroy();
  }
}

/** The first record of a file, without reading further; undefined if it can't be read. */
export async function readFirstRecord(filePath: string): Promise<SessionRecord | undefined> {
  try {
    for await (const line of readLines(filePath)) {
      if (line.trim() !== '') return JSON.parse(line) as SessionRecord;
    }
  } catch {
    // unreadable or not JSON
  }
  return undefined;
}

/**
 * Stream records from a JSONL file, calling `onRecord` for each line.
 *
 * Malformed lines are handled gracefully:
 *   1. Try recovery by splitting on `}{` (two records concatenated).
 *   2. If that fails, warn and skip the line, continuing with the rest.
 *
 * Returns parse-recovery statistics so callers can surface corruption
 * counts to the user.
 */
export async function streamRecords(
  filePath: string,
  onRecord: (record: SessionRecord, lineNumber: number) => void,
): Promise<StreamStats> {
  const stats = emptyStats();
  let lineNumber = 0;
  for await (const line of readLines(filePath)) {
    lineNumber++;
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;

    try {
      const record = JSON.parse(trimmed) as SessionRecord;
      onRecord(record, lineNumber);
      continue;
    } catch {
      // fall through to recovery
    }

    stats.malformedLines++;
    const recovered = trySplitConcatenated(trimmed);
    if (recovered) {
      console.warn(
        `Warning: recovered ${recovered.length} concatenated records at ${filePath}:${lineNumber}`,
      );
      stats.recoveredLines++;
      for (const r of recovered) {
        onRecord(r, lineNumber);
      }
    } else {
      console.warn(`Warning: skipping malformed line at ${filePath}:${lineNumber}`);
      stats.skippedLines++;
    }
  }

  return stats;
}

/**
 * Read all records from a JSONL file into an array.
 * Use only for small files or test fixtures — prefer streamRecords for production.
 */
export async function readAllRecords(filePath: string): Promise<SessionRecord[]> {
  const records: SessionRecord[] = [];
  await streamRecords(filePath, (record) => records.push(record));
  return records;
}

/**
 * Extract metadata from a session file by scanning key record types.
 * Does not load the entire file — streams and picks out metadata records.
 */
export interface ExtractMetaOptions {
  /** Also collect values found by the label-based secret patterns. Costs a regex pass over every string. */
  learnSecrets?: boolean;
}

/** Call `fn` on every string inside a JSON-compatible value. */
export function forEachString(value: unknown, fn: (s: string) => void): void {
  if (typeof value === 'string') fn(value);
  else if (Array.isArray(value)) for (const item of value) forEachString(item, fn);
  else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) forEachString(item, fn);
  }
}

export async function extractSessionMeta(
  filePath: string,
  options: ExtractMetaOptions = {},
): Promise<SessionMeta> {
  let sessionId: string | undefined;
  let customTitle: string | undefined;
  let aiTitle: string | undefined;
  let firstPrompt: string | undefined;
  let lastPrompt: string | undefined;
  let claudeCodeVersion: string | undefined;
  const activity = new ActivityCollector();
  const learnedSecrets: LearnedSecret[] = [];
  const emails = new Set<string>();
  const orgUuids = new Set<string>();
  const accountUuids = new Set<string>();
  let firstTimestamp: string | undefined;
  let lastTimestamp: string | undefined;
  let recordCount = 0;
  let firstUserSeen = false;
  let continuesEarlier = false;

  const stats = await streamRecords(filePath, (record) => {
    recordCount++;
    activity.add(record);
    if (options.learnSecrets) {
      forEachString(record, (text) => learnedSecrets.push(...learnSecretValues(text)));
    }

    if (record.sessionId && !sessionId) {
      sessionId = record.sessionId;
    }

    if (record.timestamp) {
      if (!firstTimestamp) firstTimestamp = record.timestamp;
      lastTimestamp = record.timestamp;
    }

    if (typeof record.version === 'string') {
      claudeCodeVersion = record.version;
    }

    if (record.type === 'custom-title') {
      customTitle = (record as Record<string, unknown>).customTitle as string | undefined;
    }

    if (record.type === 'ai-title') {
      aiTitle = (record as Record<string, unknown>).aiTitle as string | undefined;
    }

    if (!firstUserSeen && record.type === 'user' && record.isSidechain !== true) {
      firstUserSeen = true;
      continuesEarlier = isContinuationOpening(record);
    }

    if (!firstPrompt && record.type === 'user') {
      firstPrompt = titleFromRecord(record);
    }

    if (record.type === 'last-prompt') {
      lastPrompt = (record as Record<string, unknown>).lastPrompt as string | undefined;
    }

    if (record.type === 'attachment' || record.type === 'session-owner') {
      const found = extractAccountIdentity(record);
      for (const e of found.emails) emails.add(e);
      for (const o of found.orgUuids) orgUuids.add(o);
      for (const a of found.accountUuids) accountUuids.add(a);
    }
  });

  if (!sessionId) {
    throw new Error(`No sessionId found in ${filePath}`);
  }

  return {
    sessionId,
    filePath,
    customTitle,
    aiTitle,
    firstPrompt,
    lastPrompt,
    firstTimestamp,
    lastTimestamp,
    recordCount,
    stats,
    claudeCodeVersion,
    identity: { emails: [...emails], orgUuids: [...orgUuids], accountUuids: [...accountUuids] },
    activity: activity.result(),
    continuesEarlier,
    ...(options.learnSecrets ? { learnedSecrets } : {}),
  };
}

/**
 * Labelled secret values in a session's sidecar file (subagent transcript,
 * subagent metadata, persisted tool output). JSONL is streamed; other
 * files are small enough to read whole. Binary files yield nothing.
 */
export async function learnSecretsFromFile(filePath: string): Promise<LearnedSecret[]> {
  const learned: LearnedSecret[] = [];
  const collect = (text: string) => learned.push(...learnSecretValues(text));
  if (filePath.endsWith('.jsonl')) {
    await streamRecords(filePath, (record) => forEachString(record, collect));
    return learned;
  }
  const content = await readFile(filePath, 'utf-8');
  if (content.includes('\u0000')) return learned;
  if (filePath.endsWith('.json')) {
    try {
      forEachString(JSON.parse(content), collect);
      return learned;
    } catch {
      // not valid JSON: fall back to the raw text
    }
  }
  collect(content);
  return learned;
}

// --- Streaming write ---

/**
 * Write records to a JSONL file, one JSON object per line.
 * Overwrites if file exists.
 */
export async function writeRecords(
  filePath: string,
  records: AsyncIterable<SessionRecord> | Iterable<SessionRecord>,
): Promise<number> {
  return (await writeRecordsMeasured(filePath, records)).count;
}

/** Claude Code's marker at the start of what a compaction kept. */
export function isCompactBoundary(record: SessionRecord): boolean {
  return record.type === 'system' && record.subtype === 'compact_boundary';
}

/**
 * Write records and measure them: `bytes` is the file size, `resumeBytes`
 * the bytes from the last compact boundary to the end — the part
 * `claude --resume` loads (all of it when the session was never compacted).
 */
async function writeRecordsMeasured(
  filePath: string,
  records: AsyncIterable<SessionRecord> | Iterable<SessionRecord>,
): Promise<{ count: number; bytes: number; resumeBytes: number }> {
  const ws = createWriteStream(filePath, { encoding: 'utf-8' });
  let count = 0;
  let bytes = 0;
  let boundaryAt = 0;

  try {
    for await (const record of records) {
      const line = JSON.stringify(record) + '\n';
      if (isCompactBoundary(record)) boundaryAt = bytes;
      bytes += Buffer.byteLength(line);
      const canContinue = ws.write(line);
      if (!canContinue) {
        await new Promise<void>((resolve) => ws.once('drain', resolve));
      }
      count++;
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      ws.end((err: Error | null | undefined) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  return { count, bytes, resumeBytes: bytes - boundaryAt };
}

/**
 * Transform a session file: read each record, apply a transform, write to output.
 * This is the core pipeline for export and import.
 */
export async function transformSession(
  inputPath: string,
  outputPath: string,
  transform: (record: SessionRecord) => SessionRecord | null | undefined,
): Promise<{ count: number; stats: StreamStats; bytes: number; resumeBytes: number }> {
  const stats = emptyStats();

  async function* generateTransformed(): AsyncGenerator<SessionRecord> {
    let lineNumber = 0;
    for await (const line of readLines(inputPath)) {
      lineNumber++;
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;

      try {
        const record = JSON.parse(trimmed) as SessionRecord;
        const out = transform(record);
        if (out) yield out;
        continue;
      } catch {
        // fall through to recovery
      }

      stats.malformedLines++;
      const recovered = trySplitConcatenated(trimmed);
      if (recovered) {
        console.warn(
          `Warning: recovered ${recovered.length} concatenated records at ${inputPath}:${lineNumber}`,
        );
        stats.recoveredLines++;
        for (const r of recovered) {
          const out = transform(r);
          if (out) yield out;
        }
      } else {
        console.warn(`Warning: skipping malformed line at ${inputPath}:${lineNumber}`);
        stats.skippedLines++;
      }
    }
  }

  const { count, bytes, resumeBytes } = await writeRecordsMeasured(
    outputPath,
    generateTransformed(),
  );
  return { count, stats, bytes, resumeBytes };
}

// --- Session discovery ---

/**
 * List all session JSONL files in a slug directory.
 * Returns file paths sorted by modification time (newest first).
 */
export async function listSessionFiles(slugDir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(slugDir);
  } catch {
    return [];
  }

  const jsonlFiles = entries.filter((e) => e.endsWith('.jsonl'));
  const withStats = await Promise.all(
    jsonlFiles.map(async (name) => {
      const fullPath = path.join(slugDir, name);
      const s = await stat(fullPath);
      return { path: fullPath, mtime: s.mtimeMs };
    }),
  );

  withStats.sort((a, b) => b.mtime - a.mtime);
  return withStats.map((f) => f.path);
}
