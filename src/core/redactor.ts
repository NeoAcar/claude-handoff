/**
 * Secret detection and redaction.
 *
 * Scans text for known secret patterns and replaces them with
 * [REDACTED:type] placeholders. This is a safety rail, not a guarantee.
 */

// --- Pattern definitions ---

export interface RedactionPattern {
  name: string;
  regex: RegExp;
  replacement: string;
  /**
   * For a pattern that matches one exact string: that string. A text that
   * doesn't contain it is skipped without running the regex — exports
   * carry hundreds of these, and most strings contain none of them.
   */
  literal?: string;
  /** With `literal`: compare case-insensitively (the text is lowercased once). */
  literalIgnoreCase?: boolean;
  /**
   * A cheap test every match must pass somewhere in the text (`@` for an
   * email). Most strings fail it, and the full pattern — whose leading
   * lookbehinds are tried at every position — never runs on them.
   */
  prefilter?: RegExp;
}

/**
 * `password` / `passwd` / `pwd`, optionally quoted as a JSON or YAML key,
 * then `=` or `:`. The value sits on the label's line — an empty
 * `DB_PASSWORD=` must not take the next line with it. The one exception
 * is a YAML key alone at the start of a line (`password:` followed by an
 * indented value); `if password:` in Python is not one.
 */
const PASSWORD_LABEL =
  '(?:(?<=(?:password|passwd|pwd)["\']?[ \\t]{0,10}[=:][ \\t]{0,10})' +
  '|(?<=(?:^|\\n)[ \\t]{0,20}["\']?[\\w-]{0,40}(?:password|passwd|pwd)["\']?[ \\t]{0,10}:[ \\t]{0,10}\\r?\\n[ \\t]{1,20}))';

/**
 * Right-hand sides that are code naming a password, not a password: a
 * type annotation, a call that reads one, a reference through a
 * config-like object, a comparison, an empty string. Each must be the
 * whole token, so `password=str,Xy12` or `password=""hunter2` are still
 * redacted.
 */
const PASSWORD_CODE = [
  '=',
  '(?:str|string|String|bytes|int|bool|boolean|None|null|undefined|Any|any|SecretStr|number|object)' +
    '(?=(?:,|\\]+|\\)+:?)?(?:\\s|$|["\']))',
  'Optional\\[[\\w\\[\\], .|]*\\](?=(?:,|\\]+|\\)+:?)?(?:\\s|$))',
  '(?:os\\.environ\\.get|os\\.getenv|getenv|os\\.environ|environ\\.get|getpass(?:\\.getpass)?|input|env|config|secrets\\.get|settings\\.get|getattr)[(\\[]',
  '(?:self|this|cls|os|env|config|settings|args|kwargs|opts|options|request|req|process|ctx|params|form|data|cfg|conf|secrets|creds|credentials)' +
    '\\.[A-Za-z_][\\w.]*(?=[\\s,;)\\]]|$)',
  '(?:""|\'\')(?=[\\s,;)\\]}]|$)',
].join('|');

const PASSWORD_REGEX = new RegExp(`${PASSWORD_LABEL}(?!${PASSWORD_CODE})\\S+`, 'gi');

/**
 * Top-level domains an email address may end in: every two-letter country
 * code except those that double as file extensions or code (`.py`, `.sh`,
 * `.md`, `.rs`, …), plus the common generic ones.
 */
const EMAIL_TLDS =
  '(?!(?:py|sh|md|rs|so|ts|js|cs|cc|go|rb|hs|ml|pm|db|gz|bz|xz|mk)(?![A-Za-z0-9-]))[a-z]{2}' +
  '|com|net|org|edu|gov|mil|int|info|biz|name|pro|mobi|app|dev|tech|cloud|online|site|xyz|email|mail|live|life|world|today|space|store|shop|blog|news|media|digital|agency|studio|design|systems|solutions|services|software|network|group|company|global|team|work|club|art|page|one|fun|host|run|codes|tools|ltd|inc|llc|consulting|finance|capital|fund|bank|money|law|legal|health|care|school|academy|university|education|science|engineering|institute|museum|aero|coop|jobs|travel|tel|asia|cat|post|gmbh|ngo';

const DEFAULT_PATTERNS: RedactionPattern[] = [
  {
    name: 'aws-key',
    prefilter: /AKIA/,
    regex: /AKIA[0-9A-Z]{16}/g,
    replacement: '[REDACTED:aws-key]',
  },
  {
    name: 'aws-secret',
    prefilter: /(?:aws_secret|secret_key)\w*\s{0,10}[:=]/i,
    regex:
      /(?<=(?:aws_secret_access_key|aws_secret|secret_key)\s{0,10}[:=]\s{0,10})[A-Za-z0-9/+=]{40}/gi,
    replacement: '[REDACTED:aws-secret]',
  },
  {
    name: 'github-token',
    prefilter: /gh[pousr]_/,
    regex: /gh[pousr]_[A-Za-z0-9]{36,}/g,
    replacement: '[REDACTED:github-token]',
  },
  {
    name: 'github-pat',
    prefilter: /github_pat_/,
    // Fine-grained personal access tokens.
    regex: /github_pat_[A-Za-z0-9_]{30,}/g,
    replacement: '[REDACTED:github-pat]',
  },
  {
    name: 'anthropic-key',
    prefilter: /sk-ant-/,
    regex: /sk-ant-[A-Za-z0-9_-]+/g,
    replacement: '[REDACTED:anthropic-key]',
  },
  {
    name: 'openai-key',
    prefilter: /sk-/,
    // Legacy keys are `sk-` + 32+ alphanumerics. Project / service-account /
    // admin keys carry a prefix and use `-` and `_` in the body.
    regex: /sk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{32,})/g,
    replacement: '[REDACTED:openai-key]',
  },
  {
    name: 'google-api-key',
    prefilter: /AIza/,
    regex: /AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g,
    replacement: '[REDACTED:google-api-key]',
  },
  {
    name: 'slack-token',
    prefilter: /xox[a-z]-/,
    regex: /xox[a-z]-[A-Za-z0-9-]{10,}/g,
    replacement: '[REDACTED:slack-token]',
  },
  {
    name: 'slack-webhook',
    prefilter: /hooks\.slack\.com/,
    regex: /hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{20,}/g,
    replacement: 'hooks.slack.com/services/[REDACTED:slack-webhook]',
  },
  {
    name: 'bearer',
    prefilter: /[Bb]earer /,
    regex: /[Bb]earer [A-Za-z0-9._-]{20,}/g,
    replacement: 'Bearer [REDACTED:bearer]',
  },
  {
    name: 'password',
    prefilter: /(?:password|passwd|pwd)["']?[ \t]{0,10}[=:]/i,
    regex: PASSWORD_REGEX,
    replacement: '[REDACTED:password]',
  },
  {
    name: 'secret-assignment',
    prefilter: /(?:key|secret|token)(?:[_-]?(?:key|id|value))?['"]?\s{0,10}[:=]/i,
    // `api_key = "…"`, `"client_secret": "…"`, `SECRET_KEY=…`, `TOKEN=…`.
    // The value must be 16+ characters and contain a digit, so
    // `token = parseAuthorizationHeader` and other plain identifiers on
    // the right-hand side are left alone. Whitespace runs are bounded:
    // an open-ended \s* inside a lookbehind goes quadratic on long blanks.
    regex:
      /(?<=(?:api[_-]?key|secret|token|access[_-]?key)(?:[_-]?(?:key|id|value))?['"]?\s{0,10}[:=]\s{0,10}['"]?)(?=[A-Za-z0-9._/+-]*\d)[A-Za-z0-9._/+-]{16,}/gi,
    replacement: '[REDACTED:secret]',
  },
  {
    name: 'url-with-creds',
    prefilter: /:\/\//,
    // Match only true user:pass@host forms. The previous pattern
    // [^:]+:[^@]+@ was too greedy — in a line containing any URL and a later
    // `@` (e.g., email addresses, npm changelog notices), it matched across
    // the whole span and redacted innocuous URLs. Restrict both sides of the
    // colon to non-separator characters so we only catch embedded credentials.
    regex: /https?:\/\/[^:/?#@\s]+:[^@/?#\s]+@/g,
    replacement: 'https://[REDACTED:credentials]@',
  },
  {
    name: 'url-password',
    prefilter: /:\/\//,
    // Any scheme (postgres://, redis://, amqp://, …): replace only the
    // password, so the reader still sees which service and user it was.
    regex: /(?<=\b[a-z][a-z0-9+.-]{1,20}:\/\/[^:/?#@\s]{1,100}:)[^@/?#\s]+(?=@)/gi,
    replacement: '[REDACTED:credentials]',
  },
  {
    name: 'email',
    prefilter: /@/,
    // Any email address. Left alone: the user part of a URL
    // (`postgres://admin:pw@db` — url-password handles that), git remotes
    // (`git@github.com:…`), no-reply senders and reserved example domains.
    // The address must start with a letter or digit and end in a real
    // top-level domain — a country code or a common generic one — so
    // decorators in a diff (`+@pytest.fixture`), `x@self.weight` and
    // `logo@2x.png` are not addresses.
    regex: new RegExp(
      '(?<![A-Za-z0-9._%+-])(?<!:\\/\\/[^\\s/@?#=&]{0,100})' +
        '(?!git@|no-?reply@|[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\\.)*' +
        '(?:example\\.(?:com|org|net)|users\\.noreply\\.github\\.com)(?![A-Za-z0-9.-]))' +
        '[A-Za-z0-9][A-Za-z0-9._%+-]*@(?:[A-Za-z0-9-]+\\.)+' +
        `(?:${EMAIL_TLDS}|xn--[a-z0-9-]+)(?![A-Za-z0-9-])`,
      'gi',
    ),
    replacement: '[REDACTED:email]',
  },
  {
    name: 'ip',
    prefilter: /\d\.\d+\.\d+\.\d/,
    // Public IPv4 addresses (visitor and server addresses). Private,
    // loopback, link-local, carrier-NAT, documentation and multicast
    // ranges stay, as do well-known public resolvers, and dotted
    // numbers that are versions: glued to a suffix (`6.6.87.2-microsoft`)
    // or after a browser product token (`Chrome/120.0.0.0`). A sentence
    // period after an address is fine.
    regex:
      /(?<![\w.])(?<!(?:Chrome|Chromium|CriOS|Safari|Firefox|FxiOS|Edg|Edge|EdgA|OPR|Version|AppleWebKit|Gecko|Mobile|SamsungBrowser|YaBrowser)\/)(?!(?:0|10|127)\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.|(?:22[4-9]|2[3-5]\d)\.|(?:1\.1\.1\.1|1\.0\.0\.1|8\.8\.8\.8|8\.8\.4\.4|9\.9\.9\.9)(?![\w.]))(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?!\.?[\w-])/g,
    replacement: '[REDACTED:ip]',
  },
  {
    name: 'private-key',
    prefilter: /PRIVATE KEY/,
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED:private-key]',
  },
];

// --- Redaction results ---

export interface RedactionHit {
  pattern: string;
  context: string; // ~20 chars before and after, with match masked
}

export interface RedactionResult {
  text: string;
  hits: RedactionHit[];
}

// --- Core redaction ---

/** A match that is nothing but a marker from an earlier export. */
const EXISTING_MARKER = /^\[REDACTED:[^\]\s]*\]$/;

/**
 * Scan text for secrets and return redacted text plus a list of hits.
 */
export function redactText(text: string, customPatterns: RedactionPattern[] = []): RedactionResult {
  // Caller-supplied patterns first: they are the specific ones (a project's
  // own regexes, literal values learned from the session or the machine),
  // so they win the label when two matches are equally long.
  const allPatterns = [...customPatterns, ...DEFAULT_PATTERNS];

  // Every pattern is matched against the ORIGINAL text. Applying them one
  // after another lets an earlier replacement cut a later pattern's match
  // short — `sk-ant-…<env value>…tail` would lose only its head and middle,
  // and the tail would ship.
  const spans = findSpans(text, allPatterns);
  if (spans.length === 0) return { text, hits: [] };

  // Overlapping matches become one redaction covering their union, labelled
  // by the longest match (earliest pattern on a tie).
  spans.sort((a, b) => a.start - b.start || b.end - a.end || a.order - b.order);
  const merged: Span[] = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span.start < last.end) {
      const lastLength = last.labelEnd! - last.labelStart!;
      const spanLength = span.end - span.start;
      if (spanLength > lastLength || (spanLength === lastLength && span.order < last.order)) {
        last.pattern = span.pattern;
        last.order = span.order;
        last.labelStart = span.start;
        last.labelEnd = span.end;
      }
      last.end = Math.max(last.end, span.end);
    } else {
      merged.push({ ...span, labelStart: span.start, labelEnd: span.end });
    }
  }

  const parts: string[] = [];
  const placed: Array<{ pattern: string; start: number; end: number }> = [];
  let cursor = 0;
  let outLength = 0;
  for (const span of merged) {
    const before = text.slice(cursor, span.start);
    parts.push(before, span.pattern.replacement);
    outLength += before.length;
    placed.push({
      pattern: span.pattern.name,
      start: outLength,
      end: outLength + span.pattern.replacement.length,
    });
    outLength += span.pattern.replacement.length;
    cursor = span.end;
  }
  parts.push(text.slice(cursor));
  const result = parts.join('');

  // Context comes from the finished text, so a neighbouring secret shows
  // up in the log as its marker, not in the clear.
  const hits = placed.map(({ pattern, start, end }) => ({
    pattern,
    context:
      result.slice(Math.max(0, start - 20), start) +
      '[***]' +
      result.slice(end, Math.min(result.length, end + 20)),
  }));

  return { text: result, hits };
}

/**
 * One global regex per pattern, compiled once and reused: redactText runs
 * on every string of a transcript, and building a RegExp per call per
 * pattern was most of an export's time. Callers reset `lastIndex`.
 */
const scanners = new WeakMap<RedactionPattern, RegExp>();

function scanner(pattern: RedactionPattern): RegExp {
  let regex = scanners.get(pattern);
  if (regex === undefined) {
    const flags = pattern.regex.flags.includes('g')
      ? pattern.regex.flags
      : pattern.regex.flags + 'g';
    regex = new RegExp(pattern.regex.source, flags);
    scanners.set(pattern, regex);
  }
  return regex;
}

/** Every match of every pattern in `text`, unmerged. */
function findSpans(text: string, patterns: RedactionPattern[]): Span[] {
  const spans: Span[] = [];
  let lowered: string | undefined;
  patterns.forEach((pattern, order) => {
    if (pattern.literal !== undefined) {
      if (text.length < pattern.literal.length) return;
      if (pattern.literalIgnoreCase) {
        lowered ??= text.toLowerCase();
        if (!lowered.includes(pattern.literal.toLowerCase())) return;
      } else if (!text.includes(pattern.literal)) {
        return;
      }
    }
    if (pattern.prefilter !== undefined && !pattern.prefilter.test(text)) return;
    const regex = scanner(pattern);
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      if (match[0].length === 0) {
        regex.lastIndex++;
        continue;
      }
      // Text that is already a marker (a re-exported session) stays as is.
      if (EXISTING_MARKER.test(match[0])) continue;
      spans.push({ start: match.index, end: match.index + match[0].length, pattern, order });
    }
  });
  return spans;
}

/**
 * Names of the patterns that match somewhere in `text`, except those in
 * `ignore`. For content that can't be redacted in place, such as a patch:
 * the caller leaves it out instead. Each pattern is asked separately, so
 * an ignored match (an email) can't hide a secret inside it.
 */
export function findSecretKinds(
  text: string,
  customPatterns: RedactionPattern[],
  ignore: ReadonlySet<string>,
): string[] {
  const kinds = new Set<string>();
  for (const pattern of [...customPatterns, ...DEFAULT_PATTERNS]) {
    if (ignore.has(pattern.name) || kinds.has(pattern.name)) continue;
    if (findSpans(text, [pattern]).length > 0) kinds.add(pattern.name);
  }
  return [...kinds];
}

interface Span {
  start: number;
  end: number;
  pattern: RedactionPattern;
  order: number;
  /** Extent of the match that currently supplies the label. */
  labelStart?: number;
  labelEnd?: number;
}

const MAX_CLEAN_KEYS = 10_000;
const cleanKeysByPatterns = new WeakMap<RedactionPattern[], Set<string>>();

/**
 * Recursively redact all strings in a JSON-compatible structure, object
 * keys included.
 * Returns the redacted structure and aggregated hits.
 */
export function deepRedact(
  value: unknown,
  customPatterns: RedactionPattern[] = [],
): { value: unknown; hits: RedactionHit[] } {
  const allHits: RedactionHit[] = [];

  // The same few field names repeat on every record of a session: scan
  // each once per set of patterns.
  let cleanKeys = cleanKeysByPatterns.get(customPatterns);
  if (cleanKeys === undefined) {
    cleanKeys = new Set();
    cleanKeysByPatterns.set(customPatterns, cleanKeys);
  }
  const redactKey = (key: string, taken: Record<string, unknown>): string => {
    if (cleanKeys.has(key)) return key;
    const { text, hits } = redactText(key, customPatterns);
    if (hits.length === 0) {
      if (cleanKeys.size < MAX_CLEAN_KEYS) cleanKeys.add(key);
      return key;
    }
    allHits.push(...hits);
    // Two secrets can leave the same marker; keep both entries.
    let unique = text;
    for (let n = 2; unique in taken; n++) unique = `${text} (${n})`;
    return unique;
  };

  function walk(v: unknown): unknown {
    if (typeof v === 'string') {
      const { text, hits } = redactText(v, customPatterns);
      allHits.push(...hits);
      return text;
    }
    if (Array.isArray(v)) {
      return v.map(walk);
    }
    if (v !== null && typeof v === 'object') {
      const result: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        result[redactKey(k, result)] = walk(val);
      }
      return result;
    }
    return v;
  }

  const redacted = walk(value);
  return { value: redacted, hits: allHits };
}

/**
 * Build a pattern that matches one exact string (no regex semantics).
 * Case-insensitive unless asked otherwise — right for an email address,
 * wrong for a password. Used for values learned from the session or the
 * exporting machine rather than recognised by shape.
 */
export function literalPattern(
  name: string,
  literal: string,
  replacement: string,
  caseSensitive = false,
): RedactionPattern {
  return {
    name,
    regex: new RegExp(literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'g' : 'gi'),
    replacement,
    literal,
    literalIgnoreCase: !caseSensitive,
  };
}

/**
 * Literal patterns for one known value in every spelling it tends to take
 * in a transcript: as written, JSON-escaped (transcripts embed serialized
 * JSON inside strings) and URL-encoded (connection strings, query
 * strings). Matching is case-sensitive.
 */
export function knownValuePatterns(
  name: string,
  value: string,
  replacement: string,
): RedactionPattern[] {
  const spellings = new Set([value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)]);
  return [...spellings].map((spelling) => literalPattern(name, spelling, replacement, true));
}

// --- Learning values from labelled secrets ---

/**
 * Default patterns that recognise a secret by the label in front of it
 * (`password=`, `api_key:`, `Bearer `, `postgres://user:…@`) rather than
 * by its shape. They only fire next to the label, so the same value
 * printed elsewhere on its own (`curl -H "x-key: <value>"`) would slip
 * through. Export therefore learns these values first and scrubs them
 * everywhere as literals. Each entry extracts the bare value from a match.
 */
const LEARNABLE: Record<string, (match: string) => string> = {
  'aws-secret': (m) => m,
  password: (m) => m,
  'secret-assignment': (m) => m,
  'url-password': (m) => m,
  bearer: (m) => m.replace(/^[Bb]earer /, ''),
};

const MIN_LEARNED_LENGTH = 8;

/**
 * Would scrubbing this value everywhere be safe? It has to be long enough,
 * not a variable reference or placeholder, and not a plain word — a
 * `password: required` in a schema must not turn every "required" in the
 * transcript into a marker. A value made only of letters is therefore
 * left to the labelled pattern alone.
 */
function isLearnable(value: string): boolean {
  if (value.length < MIN_LEARNED_LENGTH) return false;
  if (EXISTING_MARKER.test(value) || value.includes('{{')) return false;
  if (/^[A-Za-z]+$/.test(value)) return false;
  if (new Set(value).size < 4) return false; // xxxxxxxx, ********, 11111111
  if (/^\$|\$\{|%[A-Z_]+%|process\.env|os\.environ|getenv/.test(value)) return false;
  // Things that sit after a label without being secrets: numbers, URLs,
  // type expressions (`string|null`) and paths (`/usr/local/bin/node`,
  // `node_modules/.bin`, `localhost:5432/db`). Base64 key material can
  // contain `/` too, but it mixes cases and has no path-like segments.
  if (/^\d+$/.test(value) && value.length < 12) return false;
  if (value.includes('://') || value.includes('|')) return false;
  if (/^(?:[A-Za-z]:)?[\\/~.]/.test(value) || value.includes('/.')) return false;
  if (/^[a-z0-9_.:-]+\/[a-z0-9_./:-]*$/.test(value)) return false;
  return true;
}

/**
 * Is the whole value already recognised by a shape-based default pattern
 * (an `sk-ant-…` key, a `ghp_…` token)? Those are caught wherever they
 * appear, so learning them adds nothing and would only relabel the hit.
 */
function matchedByShape(value: string): boolean {
  return DEFAULT_PATTERNS.some((pattern) => {
    if (LEARNABLE[pattern.name]) return false;
    const match = new RegExp(pattern.regex.source, pattern.regex.flags.replace('g', '')).exec(
      value,
    );
    return match !== null && match[0] === value;
  });
}

export interface LearnedSecret {
  /** Name of the default pattern that found it. */
  pattern: string;
  value: string;
}

/** Values the labelled default patterns find in `text`, cleaned and filtered. */
export function learnSecretValues(text: string): LearnedSecret[] {
  const found: LearnedSecret[] = [];
  for (const pattern of DEFAULT_PATTERNS) {
    const extract = LEARNABLE[pattern.name];
    if (!extract) continue;
    if (pattern.prefilter !== undefined && !pattern.prefilter.test(text)) continue;
    const regex = new RegExp(pattern.regex.source, pattern.regex.flags);
    for (const match of text.matchAll(regex)) {
      const raw = extract(match[0]);
      // Placeholders and markers from an earlier export are not values.
      if (/^<[^>]*>[,;.]*$/.test(raw) || raw.includes('[REDACTED:')) continue;
      // Trim quoting and trailing punctuation the label patterns can take in.
      const value = raw.replace(/^["'`(\[{<]+/, '').replace(/["'`)\]}>,;.]+$/, '');
      if (isLearnable(value) && !matchedByShape(value))
        found.push({ pattern: pattern.name, value });
    }
  }
  return found;
}

/**
 * Patterns that scrub learned values everywhere, longest first so a value
 * containing another is replaced whole. The marker names the pattern
 * that found the value, as at the labelled site.
 */
export function learnedRedactionPatterns(learned: LearnedSecret[]): RedactionPattern[] {
  const byValue = new Map<string, LearnedSecret>();
  for (const entry of learned) if (!byValue.has(entry.value)) byValue.set(entry.value, entry);
  return [...byValue.values()]
    .sort((a, b) => b.value.length - a.value.length)
    .flatMap((e) =>
      knownValuePatterns(e.pattern, e.value, `[REDACTED:${e.pattern}]`).map((p) => ({
        ...p,
        // Whole tokens only: a learned value must not bite into a longer word.
        regex: new RegExp(`(?<![A-Za-z0-9_])(?:${p.regex.source})(?![A-Za-z0-9_])`, p.regex.flags),
      })),
    );
}

/**
 * Parse custom patterns from an ignore-patterns file.
 * Each non-empty, non-comment line is a regex pattern.
 */
export function parseCustomPatterns(content: string): RedactionPattern[] {
  return content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
    .map((line, i) => ({
      name: `custom-${i + 1}`,
      regex: new RegExp(line, 'g'),
      replacement: `[REDACTED:custom-${i + 1}]`,
    }));
}
