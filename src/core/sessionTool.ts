/**
 * The coding tools whose sessions can be handed off. Export and import
 * are the same for all of them — redaction, path rewriting, conflict
 * rules, uncommitted code — except for what is listed here: where the
 * sessions are, how to read one, and what must not leave the account.
 */

import path from 'node:path';
import { CodexSanitizer, extractCodexMeta } from './codexRecord.js';
import { getCodexSessionsDir, listCodexProjectSessions, readThreadNames } from './codexStore.js';
import { stripThinkingSignatures } from './sanitizeRecord.js';
import { extractSessionMeta } from './session.js';
import type { ExtractMetaOptions, SessionMeta, SessionRecord } from './session.js';
import {
  collectSessionArtifacts,
  findProjectStoreDir,
  getClaudeProjectsDir,
  listProjectSessionFiles,
} from './store.js';
import type { SourceArtifact } from './store.js';

export type ToolId = 'claude' | 'codex';

export interface SessionTool {
  id: ToolId;
  name: string;
  /** The project's main session files, newest first. */
  listSessions(projectRoot: string): Promise<string[]>;
  /** Where `listSessions` looked, for messages. */
  describeStore(projectRoot: string): Promise<string>;
  /** Sessions `listSessions` left out that the user may be looking for. */
  leftOut(projectRoot: string): Promise<Array<{ id: string; note: string }>>;
  extractMeta(file: string, options?: ExtractMetaOptions): Promise<SessionMeta>;
  /** Files that belong to a session besides its transcript. */
  sidecars(file: string): Promise<SourceArtifact[]>;
  /** A function that readies one session's records for another account; null drops the record. */
  sanitizer(keepSignatures: boolean): (record: SessionRecord) => SessionRecord | null;
}

export const claudeTool: SessionTool = {
  id: 'claude',
  name: 'Claude Code',
  listSessions: listProjectSessionFiles,
  describeStore: async (projectRoot) =>
    (await findProjectStoreDir(projectRoot)) ??
    path.join(getClaudeProjectsDir(), '<no matching project store>'),
  leftOut: async () => [],
  extractMeta: extractSessionMeta,
  sidecars: (file) => collectSessionArtifacts(file),
  sanitizer: (keepSignatures) => (keepSignatures ? (r) => r : stripThinkingSignatures),
};

export const codexTool: SessionTool = {
  id: 'codex',
  name: 'Codex',
  listSessions: async (projectRoot) => (await listCodexProjectSessions(projectRoot)).files,
  describeStore: async () => getCodexSessionsDir(),
  leftOut: async (projectRoot) =>
    (await listCodexProjectSessions(projectRoot)).forks.map((id) => ({
      id,
      note:
        `${id} was forked from another Codex session. Its file holds only what came after ` +
        "the fork, so it can't be exported on its own yet.",
    })),
  extractMeta: async (file, options) => {
    const meta = await extractCodexMeta(file, options);
    const threadName = (await readThreadNames()).get(meta.sessionId);
    return threadName === undefined ? meta : { ...meta, customTitle: threadName };
  },
  sidecars: async () => [],
  sanitizer: (keepSignatures) => {
    const sanitizer = new CodexSanitizer(keepSignatures);
    return (record) => sanitizer.next(record);
  },
};
