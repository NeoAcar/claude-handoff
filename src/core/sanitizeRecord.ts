/**
 * Cross-machine-safe record sanitization.
 *
 * Specific, opt-in transforms applied to session records as they flow
 * through export/import. Kept separate from the path-rewriter + redactor
 * pipeline because these aren't secret removal — they're about keeping a
 * session *loadable* on a different machine.
 */

import type { SessionRecord } from './session.js';
import { literalPattern } from './redactor.js';
import type { RedactionPattern } from './redactor.js';

interface AssistantMessage {
  content?: unknown[];
  [key: string]: unknown;
}

/**
 * Drop any `thinking` content block that carries a non-empty signature.
 *
 * Rationale: the signature is produced by the Anthropic API and tied to
 * the originating API key + model. It isn't verified during Claude Code's
 * resume flow, so sessions *load* fine on a different machine. But the
 * first new API turn after resume includes those thinking blocks, and
 * the server rejects stale/mismatched signatures with a 400. The
 * reference Claude Code mitigation strips the whole signature-bearing
 * block rather than rewriting the signature — so do the same. The
 * assistant's user-facing text stays; only the signed thinking chunks
 * go away.
 *
 * Returns a shallow-copied record when anything changed, or the original
 * record reference otherwise so the hot path stays allocation-free.
 */
export function stripThinkingSignatures(record: SessionRecord): SessionRecord {
  if (record.type !== 'assistant') return record;
  const message = (record as { message?: AssistantMessage }).message;
  if (!message || !Array.isArray(message.content)) return record;

  let changed = false;
  const filtered = message.content.filter((item) => {
    if (!isSignedThinkingBlock(item)) return true;
    changed = true;
    return false;
  });

  if (!changed) return record;

  return {
    ...record,
    message: { ...message, content: filtered },
  } as SessionRecord;
}

function isSignedThinkingBlock(item: unknown): boolean {
  if (typeof item !== 'object' || item === null) return false;
  const obj = item as { type?: unknown; signature?: unknown };
  return obj.type === 'thinking' && typeof obj.signature === 'string' && obj.signature.length > 0;
}

// --- Account identity ---

/** Account identifiers Claude Code writes into a transcript. */
export interface AccountIdentity {
  emails: string[];
  orgUuids: string[];
  /** The signed-in account's own UUID (`session-owner` records, Claude Code 2.1.32x). */
  accountUuids: string[];
}

/** Stand-in for a scrubbed org or account UUID; keeps the field UUID-shaped. */
export const ORG_UUID_PLACEHOLDER = '00000000-0000-0000-0000-000000000000';

const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

/**
 * Pull account identifiers out of the records that carry them:
 *
 *   attachment.type === 'session_context' → attachment.context.userEmail
 *     (a sentence containing the signed-in account's email)
 *   attachment.type === 'credential_org'  → attachment.organizationUuid
 *   type === 'session-owner'              → accountUuid, organizationUuid
 *     (added in Claude Code 2.1.32x)
 *
 * None of these is a secret the pattern redactor would catch, but each
 * identifies the exporting account and would otherwise be committed with
 * the bundle. Returns empty lists for any other record.
 */
export function extractAccountIdentity(record: SessionRecord): AccountIdentity {
  const identity: AccountIdentity = { emails: [], orgUuids: [], accountUuids: [] };
  const isUuid = (v: unknown): v is string =>
    typeof v === 'string' && v.length > 0 && v !== ORG_UUID_PLACEHOLDER;

  if (record.type === 'session-owner') {
    const owner = record as { accountUuid?: unknown; organizationUuid?: unknown };
    if (isUuid(owner.accountUuid)) identity.accountUuids.push(owner.accountUuid);
    if (isUuid(owner.organizationUuid)) identity.orgUuids.push(owner.organizationUuid);
    return identity;
  }

  if (record.type !== 'attachment') return identity;
  const attachment = (record as { attachment?: unknown }).attachment;
  if (typeof attachment !== 'object' || attachment === null) return identity;
  const att = attachment as { type?: unknown; context?: unknown; organizationUuid?: unknown };

  if (att.type === 'session_context' && typeof att.context === 'object' && att.context !== null) {
    const userEmail = (att.context as { userEmail?: unknown }).userEmail;
    if (typeof userEmail === 'string') {
      identity.emails.push(...(userEmail.match(EMAIL_REGEX) ?? []));
    }
  }
  if (att.type === 'credential_org' && isUuid(att.organizationUuid)) {
    identity.orgUuids.push(att.organizationUuid);
  }
  return identity;
}

/**
 * Turn an identity into literal redaction patterns, so the values are
 * scrubbed wherever they appear in the bundle (the same email is also
 * baked into the record's `rendered` text) and show up in the
 * redaction log like any other hit.
 */
export function identityRedactionPatterns(identity: AccountIdentity): RedactionPattern[] {
  return [
    ...identity.emails.map((e) => literalPattern('account-email', e, '[REDACTED:account-email]')),
    ...identity.orgUuids.map((o) => literalPattern('account-org', o, ORG_UUID_PLACEHOLDER)),
    ...identity.accountUuids.map((a) => literalPattern('account-id', a, ORG_UUID_PLACEHOLDER)),
  ];
}
