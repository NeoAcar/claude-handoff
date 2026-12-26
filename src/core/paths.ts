/**
 * Placeholder path rewriting for exported/imported session records.
 *
 * This module's single job is translating absolute paths into portable
 * `{{PROJECT_ROOT}}` / `{{HOME}}` placeholders and back. It knows nothing
 * about where Claude Code stores session files on disk — that's
 * `src/core/store.ts`.
 */

export const PROJECT_ROOT_PLACEHOLDER = '{{PROJECT_ROOT}}';
export const HOME_PLACEHOLDER = '{{HOME}}';
/**
 * Absolute path of the project's Claude store directory
 * (`~/.claude/projects/<key>/`). Session JSONL records sometimes carry
 * absolute paths that point inside this directory — memory file edits,
 * `system.memory_saved` records, subagent meta sidecars referencing
 * `worktreePath`. The store key is derived from the machine's
 * canonicalized project root (or git root, for auto-memory), so it
 * differs between Alice and Neo. Without this placeholder, rewriting
 * just `{{HOME}}` would leave Alice's key baked in — references
 * would land on a non-existent path after import.
 */
export const CLAUDE_STORE_PLACEHOLDER = '{{CLAUDE_STORE}}';
/**
 * The store directory's name on its own (`-home-alice-app`). Claude Code
 * also uses it outside `~/.claude/projects/` — every session's scratchpad
 * and task directories live under `/tmp/claude-<uid>/<key>/<sessionId>/`
 * (2.1.32x), and those paths appear in the system prompt and in tool
 * calls. The key is the project's absolute path with dashes, so leaving it
 * would ship the sender's username and directory layout.
 */
export const CLAUDE_STORE_KEY_PLACEHOLDER = '{{CLAUDE_STORE_KEY}}';

/**
 * Codex's own directory (`~/.codex`, or wherever `CODEX_HOME` points).
 * Its rollouts name skills and plugins in there, and it need not be
 * inside HOME.
 */
export const CODEX_HOME_PLACEHOLDER = '{{CODEX_HOME}}';

// --- Path rewriting ---

/**
 * Replace local absolute paths with portable placeholders (export direction).
 *
 * Replacement order matters — longest / most specific first:
 *   1. The Claude store directory, if given. Typically a subpath of HOME,
 *      so it must run before the HOME pass.
 *   2. The store directory's name wherever else it appears as a path
 *      component (scratchpad and task directories under /tmp).
 *   3. The project root, which itself often sits inside HOME.
 *   4. Codex's home, if given: often inside HOME, and its worktrees can
 *      hold the project.
 *   5. HOME.
 *
 * Only replaces at path-component boundaries to avoid substring disasters
 * (e.g., a project named "auth" must not rewrite the word "auth" in code).
 */
export function localToPortable(
  text: string,
  localRoot: string,
  localHome: string,
  localStoreDir?: string,
  localCodexHome?: string,
): string {
  let result = text;
  if (localStoreDir) {
    result = replacePathPrefix(result, localStoreDir, CLAUDE_STORE_PLACEHOLDER);
    const key = storeKey(localStoreDir);
    if (isDistinctiveKey(key)) result = replaceToken(result, key, CLAUDE_STORE_KEY_PLACEHOLDER);
  }
  result = replacePathPrefix(result, localRoot, PROJECT_ROOT_PLACEHOLDER);
  if (localCodexHome) result = replacePathPrefix(result, localCodexHome, CODEX_HOME_PLACEHOLDER);
  result = replacePathPrefix(result, localHome, HOME_PLACEHOLDER);
  return result;
}

/**
 * Replace portable placeholders with local absolute paths (import direction).
 *
 * Placeholders don't overlap, so ordering is cosmetic here — we still do
 * `{{PROJECT_ROOT}}` → HOME → `{{CLAUDE_STORE}}` so the reverse reads
 * symmetrically with the export pass.
 */
export function portableToLocal(
  text: string,
  localRoot: string,
  localHome: string,
  localStoreDir?: string,
  localCodexHome?: string,
): string {
  let result = text;
  result = replacePlaceholder(result, PROJECT_ROOT_PLACEHOLDER, localRoot);
  if (localCodexHome) result = replacePlaceholder(result, CODEX_HOME_PLACEHOLDER, localCodexHome);
  result = replacePlaceholder(result, HOME_PLACEHOLDER, localHome);
  if (localStoreDir) {
    result = replacePlaceholder(result, CLAUDE_STORE_PLACEHOLDER, localStoreDir);
    const key = storeKey(localStoreDir);
    if (key) result = replacePathPrefix(result, CLAUDE_STORE_KEY_PLACEHOLDER, key);
  }
  return result;
}

/**
 * Ends in a letter that is not part of what follows: an escaped line break
 * or tab, as in command output quoted inside JSON (`Name\\r\\nC:\\Users\\a`),
 * or a terminal colour code (`ESC[2mC:\\Users\\a`).
 */
const AFTER_ESCAPE = '(?<=\\\\[nrt]|\\[[\\d;?]*[A-Za-z])';
const endsInEscape = /(?:\\[nrt]|\[[\d;?]*[A-Za-z])$/;

/**
 * Replace `token` wherever it is not glued to letters or digits on either
 * side. Used for the store key, which shows up as a path component, as a
 * bare JSON value, and as the start of related keys (worktrees append
 * `--claude-worktrees-…`); each of those carries the sender's path.
 */
function replaceToken(text: string, token: string, to: string): string {
  if (/^[A-Za-z]--/.test(token)) {
    // A Windows key: some clients write the drive letter in lower case.
    const regex = new RegExp(
      `(?:(?<![A-Za-z0-9])|${AFTER_ESCAPE})${escapeRegExp(token)}(?![A-Za-z0-9])`,
      'gi',
    );
    return text.replace(regex, () => to);
  }
  if (!text.includes(token)) return text;
  const isWordChar = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9]/.test(ch);
  const parts: string[] = [];
  let cursor = 0;
  for (let idx = text.indexOf(token); idx !== -1; idx = text.indexOf(token, idx + 1)) {
    if (idx < cursor) continue;
    const end = idx + token.length;
    const escaped = endsInEscape.test(text.slice(Math.max(0, idx - 16), idx));
    if ((isWordChar(text[idx - 1]) && !escaped) || isWordChar(text[end])) continue;
    parts.push(text.slice(cursor, idx), to);
    cursor = end;
  }
  if (cursor === 0) return text;
  parts.push(text.slice(cursor));
  return parts.join('');
}

/**
 * Is a store key specific enough to replace as a free-standing token?
 * A project at `/a` has the key `-a`, which would match command-line
 * flags; real keys have several dash-separated parts.
 */
function isDistinctiveKey(key: string): boolean {
  return key.length >= 8 && key.split('-').filter(Boolean).length >= 3;
}

/** Last component of a store directory path, i.e. its key. */
function storeKey(storeDir: string): string {
  const parts = storeDir.split(/[\\/]/).filter((p) => p.length > 0);
  return parts[parts.length - 1] ?? '';
}

/**
 * Replace all occurrences of `from` with `to`, but only when `from` appears
 * at a path-component boundary.
 *
 * A match is at a boundary unless what follows continues the name (see
 * `NAME_CONTINUES`). This prevents
 * "auth" in /home/user/auth-service from matching the substring "auth" in
 * "authentication" elsewhere in the text.
 */
function replacePathPrefix(text: string, from: string, to: string): string {
  if (!from || from.length === 0) return text;
  const replaced = isWindowsPath(from)
    ? replaceWindowsPath(text, from, to)
    : replaceWithBoundaryCheck(text, from, to);
  return replaceEncodedPath(replaced, from, to);
}

// --- URLs ---

const encodedMatchers = new Map<string, RegExp>();

/**
 * The directory as it appears in a URL: `file:///home/a/My%20App`, or
 * `file:///c%3A/Users/a`. Which characters get escaped differs between
 * programs, so each may be escaped or not.
 */
function replaceEncodedPath(text: string, dir: string, to: string): string {
  if (!text.includes('%') || dir.startsWith('\\\\')) return text;
  let regex = encodedMatchers.get(dir);
  if (regex === undefined) {
    const body = [...dir.replace(/\\/g, '/')]
      .map((ch) => {
        if (/[A-Za-z0-9/]/.test(ch)) return ch;
        const bytes = [...Buffer.from(ch, 'utf-8')].map((b) => {
          const hex = b.toString(16).padStart(2, '0');
          return `%(?:${hex}|${hex.toUpperCase()})`;
        });
        return `(?:${escapeRegExp(ch)}|${bytes.join('')})`;
      })
      .join('');
    const windows = isWindowsPath(dir);
    const start = windows ? `(?:(?<![A-Za-z0-9])|${AFTER_ESCAPE})` : '';
    regex = new RegExp(`${start}${body}(?!${NAME_CONTINUES})`, windows ? 'giu' : 'gu');
    encodedMatchers.set(dir, regex);
  }
  return text.replace(regex, () => to);
}

/** `file://` in front of a placeholder, with however many slashes the sender's system used. */
const FILE_URL = 'file:///?(?=\\{\\{)';

/** Put a directory into `file://` URLs, escaped, so they stay valid URLs. */
function replaceInFileUrls(text: string, placeholder: string, dir: string): string {
  if (!text.includes(`/${placeholder}`)) return text;
  const slashed = dir.replace(/\\/g, '/');
  const encoded = slashed
    .split('/')
    .map((part) => encodeURIComponent(part).replace(/^([A-Za-z])%3A$/, '$1:'))
    .join('/');
  const url = `file://${encoded.startsWith('/') ? '' : '/'}${encoded}`;
  return text.replace(new RegExp(FILE_URL + escapeRegExp(placeholder), 'g'), () => url);
}

// --- Windows ---
//
// Bundles always spell paths with `/`, whichever system wrote them.

/** `C:\\x`, `C:/x` or `\\\\server\\share`. Judged by shape, not by the running platform. */
export function isWindowsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** One path component inside running text: up to whitespace, a quote, a separator or a bracket. */
const TEXT_SEGMENT = '[^\\s"\'`\\\\/<>|:*?,;()\\[\\]{}]+';

/** A string that is nothing but a path, possibly with spaces — not a command line or prose. */
const PATH_REST = /^(?:[\\/](?!.*\s[-/])[^"'`<>|*?\r\n]*)?$/;

interface WindowsMatcher {
  /** Cheap test: the last component occurs at all. */
  hint: string;
  regex: RegExp;
}

const windowsMatchers = new Map<string, WindowsMatcher>();

/**
 * Matches a Windows directory in every spelling a transcript uses:
 * `C:\\Users\\alice`, the same with its backslashes escaped once or more
 * (JSON inside a string), `C:/Users/alice`, and `/c/Users/alice` from Git
 * Bash or `/mnt/c/…` from WSL. Letter case is ignored, as Windows does.
 *
 * The first separator is captured and the rest must repeat it, so in
 * escaped text the `\\n` after a path is not mistaken for a component.
 */
function windowsMatcher(dir: string): WindowsMatcher {
  let matcher = windowsMatchers.get(dir);
  if (matcher === undefined) {
    const unc = dir.startsWith('\\\\');
    const parts = dir.split(/[\\/]+/).filter((p) => p !== '');
    const [first, ...rest] = parts.map(escapeRegExp);
    const drive = unc ? '' : parts[0][0];
    const heads = unc
      ? `(?<![\\\\/])(?:\\\\{2,16}|//)${first}(?<sep>\\\\{1,8}|/)`
      : `(?:(?:(?<![A-Za-z0-9])|${AFTER_ESCAPE})${drive}:|(?:(?<![\\w.:/\\\\-])|${AFTER_ESCAPE}|(?<=file://))/(?:mnt/)?${drive}(?=/))(?<sep>\\\\{1,8}|/)`;
    const body = rest.join('\\k<sep>');
    const end = `(?!${NAME_CONTINUES})`;
    const tail = `(?<tail>(?:\\k<sep>${TEXT_SEGMENT})*(?:\\k<sep>)?)`;
    matcher = {
      hint: parts[parts.length - 1].toLowerCase(),
      regex: new RegExp(`${heads}${body}${end}${tail}`, 'giu'),
    };
    windowsMatchers.set(dir, matcher);
  }
  return matcher;
}

function replaceWindowsPath(text: string, dir: string, to: string): string {
  const { hint, regex } = windowsMatcher(dir);
  if (!text.toLowerCase().includes(hint)) return text;
  // The whole string is one path: every separator after it is one too.
  regex.lastIndex = 0;
  const first = regex.exec(text);
  if (first === null) return text;
  if (first.index === 0) {
    const rest = text.slice(first[0].length - first.groups!.tail.length);
    // Any backslash that isn't this path's separator is something else (`\\n`).
    const portable = rest.split(first.groups!.sep).join('/');
    if (PATH_REST.test(rest) && !portable.includes('\\')) return to + portable;
  }
  return text.replace(regex, (...args) => {
    const { tail } = args[args.length - 1] as { tail: string };
    return to + tail.replace(/\\+/g, '/');
  });
}

/**
 * Put a local directory in place of its placeholder. On Windows a string
 * that is only a path (`cwd`, `file_path`) gets native backslashes, so
 * Claude Code recognises it. Inside text and commands it gets forward
 * slashes, which Windows accepts, Git Bash needs, and embedded JSON can
 * hold without escaping.
 */
function replacePlaceholder(input: string, placeholder: string, dir: string): string {
  const text = replaceInFileUrls(input, placeholder, dir);
  if (!isWindowsPath(dir)) return replacePathPrefix(text, placeholder, dir);
  if (!text.includes(placeholder)) return text;
  if (text.startsWith(placeholder)) {
    const rest = text.slice(placeholder.length);
    if (PATH_REST.test(rest)) return dir.replace(/\//g, '\\') + rest.replace(/\//g, '\\');
  }
  return replacePathPrefix(text, placeholder, dir.replace(/\\/g, '/'));
}

/**
 * What continues a file name, so that the path before it is a different
 * one: `/home/alice/app-old`, `/home/alice/app.bak`. Everything else ends
 * the path — quotes, brackets, `</cwd>`, a full stop closing a sentence.
 * Listing what continues rather than what ends means a character nobody
 * thought of rewrites a path too many instead of leaking one.
 */
const NAME_CONTINUES = '[\\p{L}\\p{N}\\p{M}_\\-+@%~$]|\\.[\\p{L}\\p{N}_\\-]';
const nameContinuesAt = new RegExp(NAME_CONTINUES, 'uy');

function replaceWithBoundaryCheck(text: string, from: string, to: string): string {
  if (!text.includes(from)) return text;

  const parts: string[] = [];
  let searchStart = 0;

  while (searchStart < text.length) {
    const idx = text.indexOf(from, searchStart);
    if (idx === -1) {
      parts.push(text.slice(searchStart));
      break;
    }

    const afterIdx = idx + from.length;

    // After the path, we expect: end of string, path separator, quote,
    // whitespace, or other delimiter — NOT a continuation of a path component
    // that would make this a substring of a longer path.
    // e.g., /home/user should match in "/home/user/project" (followed by /)
    //       but /home/us should NOT match in "/home/user" (followed by 'e')
    nameContinuesAt.lastIndex = afterIdx;
    const isAfterBoundary = !nameContinuesAt.test(text);

    if (isAfterBoundary) {
      parts.push(text.slice(searchStart, idx));
      parts.push(to);
      searchStart = afterIdx;
    } else {
      parts.push(text.slice(searchStart, idx + 1));
      searchStart = idx + 1;
    }
  }

  return parts.join('');
}

// --- Deep rewriting for JSONL records ---

/**
 * Recursively rewrite all strings in a JSON-compatible structure, object
 * keys included: Codex lists changed files as `{"/path/to/file": …}`.
 * Returns a new object (does not mutate the input).
 */
export function deepRewrite(value: unknown, rewriter: (s: string) => string): unknown {
  if (typeof value === 'string') {
    return rewriter(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepRewrite(item, rewriter));
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      result[rewriter(k)] = deepRewrite(v, rewriter);
    }
    return result;
  }
  return value;
}
