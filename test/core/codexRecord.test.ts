import { describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CodexSanitizer,
  codexUserText,
  extractCodexMeta,
  isAccountBound,
  RECAP_MAX_CHARS,
} from '../../src/core/codexRecord.js';
import type { SessionRecord } from '../../src/core/session.js';

const rec = (type: string, payload: unknown, ordinal?: number): SessionRecord =>
  ({
    timestamp: '2026-12-26T10:00:00Z',
    type,
    payload,
    ...(ordinal === undefined ? {} : { ordinal }),
  }) as SessionRecord;
const said = (text: string) =>
  rec('response_item', {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text }],
  });
const item = (value: unknown) => rec('event_msg', { type: 'item_completed', item: value });
const compacted = () =>
  rec('compacted', {
    message: '',
    replacement_history: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix it' }] },
      { type: 'compaction', id: 'cmp_1', encrypted_content: 'gAAA' },
    ],
    replacement_history_metadata: [{ history_sequence: 1 }, { history_sequence: 2 }],
  });
const history = (r: SessionRecord | null) =>
  (r!.payload as { replacement_history: Array<Record<string, any>> }).replacement_history;

describe('CodexSanitizer', () => {
  it('removes account IDs from session_meta and keeps the rest', () => {
    const out = new CodexSanitizer().next(
      rec('session_meta', {
        id: 's',
        cwd: '/p',
        creator_user_id: 'u',
        creator_account_id: 'a',
        account_scoped: true,
      }),
    );
    expect(out!.payload).toEqual({ id: 's', cwd: '/p' });
  });

  it('drops encrypted reasoning and closes the gap in the ordinals', () => {
    const s = new CodexSanitizer();
    const out = [
      rec('session_meta', { id: 's' }, 0),
      rec('response_item', { type: 'reasoning', summary: [], encrypted_content: 'gAAA' }, 1),
      rec('event_msg', { type: 'task_complete' }, 2),
    ].map((r) => s.next(r));
    expect(out[1]).toBeNull();
    expect(out[2]!.ordinal).toBe(1);
  });

  it('keeps an item that has more than its encrypted content', () => {
    const out = new CodexSanitizer().next(
      rec('response_item', {
        type: 'function_call',
        name: 'f',
        arguments: '{}',
        encrypted_content: 'gAAA',
      }),
    );
    expect(out!.payload).toEqual({ type: 'function_call', name: 'f', arguments: '{}' });
  });

  it('puts what the assistant said in place of an encrypted compaction summary', () => {
    const s = new CodexSanitizer();
    s.next(said('first answer'));
    s.next(said('second answer'));
    const out = history(s.next(compacted()));
    expect(out).toHaveLength(2); // stays aligned with replacement_history_metadata
    expect(out[0].role).toBe('user');
    expect(out[1]).toMatchObject({ type: 'message', role: 'assistant' });
    expect(out[1].content[0].text).toMatch(
      /encrypted for the account[\s\S]*first answer\n\nsecond answer$/,
    );
    expect(JSON.stringify(out)).not.toContain('gAAA');
  });

  it('limits that text by dropping whole messages, oldest first', () => {
    const s = new CodexSanitizer();
    s.next(said('OLD' + 'x'.repeat(RECAP_MAX_CHARS)));
    s.next(said('NEW'));
    const { text } = history(s.next(compacted()))[1].content[0];
    expect(text).not.toContain('OLD');
    expect(text).toMatch(/NEW$/);
  });

  it('keeps encrypted parts when asked, but never the account IDs', () => {
    const s = new CodexSanitizer(true);
    expect(s.next(rec('session_meta', { id: 's', creator_account_id: 'a' }))!.payload).toEqual({
      id: 's',
    });
    expect(
      s.next(rec('response_item', { type: 'reasoning', encrypted_content: 'gAAA' })),
    ).not.toBeNull();
    expect(history(s.next(compacted()))[1].encrypted_content).toBe('gAAA');
  });
});

describe('isAccountBound', () => {
  it('covers agent messages that are only ciphertext', () => {
    const agent = (content: unknown[]) => rec('response_item', { type: 'agent_message', content });
    const secret = { type: 'encrypted_content', encrypted_content: 'gAAA' };
    expect(isAccountBound(agent([secret]))).toBe(true);
    expect(isAccountBound(agent([secret, { type: 'input_text', text: 'hi' }]))).toBe(false);
  });
});

describe('codexUserText', () => {
  it('reads both the current and the older record, not injected context', () => {
    expect(
      codexUserText(item({ type: 'UserMessage', content: [{ type: 'text', text: 'hi' }] })),
    ).toBe('hi');
    expect(codexUserText(rec('event_msg', { type: 'user_message', message: 'old' }))).toBe('old');
    expect(
      codexUserText(
        rec('response_item', {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '<environment_context>' }],
        }),
      ),
    ).toBeUndefined();
  });
});

describe('extractCodexMeta', () => {
  it('reads title, activity and the number of records export will write', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-meta-'));
    try {
      const file = join(dir, 'r.jsonl');
      const records = [
        rec('session_meta', {
          id: 'sid',
          cwd: '/p',
          cli_version: '0.180.0',
          creator_account_id: 'acc-12345678',
        }),
        item({ type: 'UserMessage', content: [{ type: 'text', text: 'Fix the login\nplease' }] }),
        rec('response_item', { type: 'reasoning', encrypted_content: 'gAAA' }),
        item({
          type: 'FileChange',
          status: 'completed',
          changes: { '/p/a.ts': { type: 'update', unified_diff: '', move_path: '/p/b.ts' } },
        }),
        item({
          type: 'FileChange',
          status: 'failed',
          changes: { '/p/no.ts': { type: 'add', content: '' } },
        }),
        item({
          type: 'CommandExecution',
          status: 'failed',
          command: ['/bin/bash', '-lc', 'npm test'],
        }),
        item({ type: 'UserMessage', content: [{ type: 'text', text: 'and now?' }] }),
      ];
      await writeFile(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
      const meta = await extractCodexMeta(file);
      expect(meta).toMatchObject({
        sessionId: 'sid',
        toolVersion: '0.180.0',
        firstPrompt: 'Fix the login',
        recordCount: 6,
        identity: { accountUuids: ['acc-12345678'] },
        activity: {
          editedFiles: ['/p/a.ts', '/p/b.ts'],
          commands: 1,
          failedCommands: 1,
          lastCommands: ['npm test'],
          userTurns: 2,
          lastAsk: 'and now?',
        },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
