/**
 * Codex CLI rollout records: what a session file says, and what has to
 * change before it can be used under another account.
 *
 * Field names as observed in rollouts of codex-cli 0.136–0.180 (see
 * DISCOVERY.md). Each line is `{timestamp, ordinal, type, payload}`:
 *
 *   session_meta    id, cwd, history_mode, source, creator_* account IDs
 *   response_item   what is sent to the model (messages, tool calls, reasoning)
 *   event_msg       what the UI shows; `item_completed` carries typed items
 *   compacted       `replacement_history`: the model context after a compaction
 *
 * Reasoning and compaction summaries are stored encrypted
 * (`encrypted_content`) for the account that made them.
 */

import { learnSecretValues } from './redactor.js';
import type { LearnedSecret } from './redactor.js';
import { forEachString, streamRecords } from './session.js';
import type { ExtractMetaOptions, SessionMeta, SessionRecord } from './session.js';
import { titleFromUserText } from './title.js';

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The record's payload, or an empty object when it has none. */
export function codexPayload(record: SessionRecord): Json {
  return isObject(record.payload) ? record.payload : {};
}

/** The typed item of an `event_msg` / `item_completed` record. */
function completedItem(record: SessionRecord): Json | undefined {
  const payload = codexPayload(record);
  return record.type === 'event_msg' && payload.type === 'item_completed' && isObject(payload.item)
    ? payload.item
    : undefined;
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter(isObject)
    .map((c) => (typeof c.text === 'string' ? c.text : ''))
    .filter((t) => t.length > 0)
    .join('\n');
}

/**
 * What the user typed, if this record is a user turn. Newer rollouts have
 * `UserMessage` items, older ones `user_message` events; the `user`
 * messages among the response items also hold injected context.
 */
export function codexUserText(record: SessionRecord): string | undefined {
  const item = completedItem(record);
  if (item?.type === 'UserMessage') return textOf(item.content);
  const payload = codexPayload(record);
  if (record.type === 'event_msg' && payload.type === 'user_message') {
    return typeof payload.message === 'string' ? payload.message : undefined;
  }
  return undefined;
}

// --- Encrypted content and account identity ---

/** Most text the stand-in for an encrypted compaction summary may hold. */
export const RECAP_MAX_CHARS = 40_000;

const ACCOUNT_FIELDS = ['creator_user_id', 'creator_account_id', 'account_scoped'];

const hasEncrypted = (v: unknown): boolean =>
  isObject(v) && typeof v.encrypted_content === 'string' && v.encrypted_content.length > 0;

/**
 * Remove every `encrypted_content` below `value`. Items that are nothing
 * without it (reasoning, encrypted content parts) go with it; the rest
 * keep their other fields. Returns the same reference when nothing changed.
 */
function dropEncrypted(value: unknown): unknown {
  if (Array.isArray(value)) {
    let changed = false;
    const out: unknown[] = [];
    for (const item of value) {
      if (
        isObject(item) &&
        (item.type === 'reasoning' || item.type === 'encrypted_content') &&
        hasEncrypted(item)
      ) {
        changed = true;
        continue;
      }
      const next = dropEncrypted(item);
      if (next !== item) changed = true;
      out.push(next);
    }
    return changed ? out : value;
  }
  if (!isObject(value)) return value;
  let changed = false;
  const out: Json = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'encrypted_content') {
      changed = true;
      continue;
    }
    const next = dropEncrypted(item);
    if (next !== item) changed = true;
    out[key] = next;
  }
  return changed ? out : value;
}

/**
 * Does this record stay behind on export? True for response items that
 * hold nothing but encrypted content: the API rejects reasoning it can't
 * decrypt, and refuses it without the ciphertext too.
 */
export function isAccountBound(record: SessionRecord): boolean {
  if (record.type !== 'response_item') return false;
  const payload = codexPayload(record);
  if (payload.type === 'reasoning') return true;
  if (payload.type !== 'agent_message' || !Array.isArray(payload.content)) return false;
  return (dropEncrypted(payload.content) as unknown[]).length === 0;
}

/**
 * Makes a rollout usable under another account, one record at a time:
 *
 *   - account IDs leave `session_meta`
 *   - encrypted reasoning is dropped
 *   - an encrypted compaction summary becomes a plain message quoting what
 *     the assistant said before it, taken from the rollout itself.
 *     Compaction keeps the user's messages readable but moves everything
 *     the assistant did into that summary; without a stand-in the receiver
 *     would resume with questions and no answers.
 *   - `ordinal` is renumbered, since records went missing
 *
 * With `keepSignatures` the encrypted parts stay, for a receiver using
 * the same account.
 */
export class CodexSanitizer {
  private ordinal = 0;
  private said: string[] = [];
  private saidChars = 0;

  constructor(private readonly keepSignatures = false) {}

  next(record: SessionRecord): SessionRecord | null {
    this.remember(record);
    let out = record;
    if (record.type === 'session_meta') {
      const payload = { ...codexPayload(record) };
      for (const field of ACCOUNT_FIELDS) delete payload[field];
      out = { ...record, payload };
    }
    if (!this.keepSignatures) {
      if (isAccountBound(record)) return null;
      if (record.type === 'compacted') out = this.openCompaction(out);
      out = dropEncrypted(out) as SessionRecord;
    }
    if (typeof record.ordinal === 'number') out = { ...out, ordinal: this.ordinal++ };
    return out;
  }

  private remember(record: SessionRecord): void {
    const payload = codexPayload(record);
    if (record.type !== 'response_item' || payload.type !== 'message') return;
    if (payload.role !== 'assistant') return;
    const text = textOf(payload.content);
    if (text === '') return;
    this.said.push(text);
    this.saidChars += text.length;
    // Whole messages only: a message cut in half can hide a secret's
    // label or its end from redaction, which runs after this.
    while (this.saidChars > RECAP_MAX_CHARS && this.said.length > 1) {
      this.saidChars -= this.said.shift()!.length;
    }
  }

  private openCompaction(record: SessionRecord): SessionRecord {
    const payload = codexPayload(record);
    if (!Array.isArray(payload.replacement_history)) return record;
    const replacement_history = payload.replacement_history.map((item: unknown) =>
      isObject(item) && item.type === 'compaction' && hasEncrypted(item)
        ? {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: this.recap() }],
          }
        : item,
    );
    return { ...record, payload: { ...payload, replacement_history } };
  }

  private recap(): string {
    const opening =
      '[claude-handoff: this conversation was compacted here. The summary Codex made is ' +
      'encrypted for the account that created it, so it could not come along. ';
    if (this.said.length === 0)
      return `${opening}Nothing the assistant said before it is on record.]`;
    return `${opening}These are the assistant's own messages from before it, oldest first; tool calls are not included.]\n\n${this.said.join('\n\n')}`;
  }
}

// --- Metadata ---

const LAST_COMMANDS = 5;

/**
 * Metadata of a rollout, in the shape the rest of the tool uses for
 * Claude Code sessions. `threadName` is the name Codex keeps outside the
 * rollout, in `session_index.jsonl`.
 *
 * `recordCount` counts the records that survive export. The receiver's
 * copy starts from those, so the count of a session that went back and
 * forth stays comparable.
 */
export async function extractCodexMeta(
  filePath: string,
  options: ExtractMetaOptions & { threadName?: string } = {},
): Promise<SessionMeta> {
  let sessionId: string | undefined;
  let toolVersion: string | undefined;
  let firstPrompt: string | undefined;
  let firstTimestamp: string | undefined;
  let lastTimestamp: string | undefined;
  let lastAsk: string | undefined;
  let recordCount = 0;
  let userTurns = 0;
  let commands = 0;
  let failedCommands = 0;
  const lastCommands: string[] = [];
  const editedFiles = new Set<string>();
  const accountIds = new Set<string>();
  const learnedSecrets: LearnedSecret[] = [];

  const stats = await streamRecords(filePath, (record) => {
    if (!isAccountBound(record)) recordCount++;
    if (options.learnSecrets) {
      forEachString(dropEncrypted(record), (text) =>
        learnedSecrets.push(...learnSecretValues(text)),
      );
    }
    if (record.timestamp) {
      firstTimestamp ??= record.timestamp;
      lastTimestamp = record.timestamp;
    }

    const payload = codexPayload(record);
    if (record.type === 'session_meta') {
      if (typeof payload.id === 'string') sessionId ??= payload.id;
      if (typeof payload.cli_version === 'string') toolVersion ??= payload.cli_version;
      for (const field of ['creator_user_id', 'creator_account_id']) {
        const id = payload[field];
        if (typeof id === 'string' && id.length > 0) accountIds.add(id);
      }
      return;
    }

    const ask = codexUserText(record);
    if (ask !== undefined) {
      const title = titleFromUserText(ask);
      if (title !== undefined) {
        firstPrompt ??= title;
        lastAsk = title;
        userTurns++;
      }
      return;
    }

    const item = completedItem(record);
    if (item?.type === 'FileChange' && item.status === 'completed' && isObject(item.changes)) {
      for (const [file, change] of Object.entries(item.changes)) {
        editedFiles.add(file);
        if (isObject(change) && typeof change.move_path === 'string') {
          editedFiles.add(change.move_path);
        }
      }
    }
    if (item?.type === 'CommandExecution') {
      commands++;
      if (item.status === 'failed') failedCommands++;
      const command = Array.isArray(item.command) ? item.command.at(-1) : undefined;
      if (typeof command === 'string') {
        lastCommands.push(command.trim());
        if (lastCommands.length > LAST_COMMANDS) lastCommands.shift();
      }
    }
  });

  if (!sessionId) throw new Error(`No session_meta record found in ${filePath}`);

  return {
    sessionId,
    filePath,
    customTitle: options.threadName,
    firstPrompt,
    firstTimestamp,
    lastTimestamp,
    recordCount,
    stats,
    toolVersion,
    identity: { emails: [], orgUuids: [], accountUuids: [...accountIds] },
    activity: {
      editedFiles: [...editedFiles],
      commands,
      failedCommands,
      lastCommands,
      userTurns,
      lastAsk,
    },
    continuesEarlier: false,
    ...(options.learnSecrets ? { learnedSecrets } : {}),
  };
}
