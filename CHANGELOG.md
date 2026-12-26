# Changelog

All notable changes to `@neoacar/claude-handoff`. The format follows
[Keep a Changelog](https://keepachangelog.com/); the project uses
[Semantic Versioning](https://semver.org/).

## [0.5.0]

### Added

- **Codex sessions.** `export --codex` hands a Codex CLI session to
  another machine or person, `import` recognises it, and `codex resume`
  continues it with messages and tool calls intact. Reasoning and
  compaction summaries are encrypted for the sender's account: reasoning
  is left out, and a summary is replaced by the assistant's own earlier
  messages. `--keep-signatures` keeps both for the same account. Bundles
  with a Codex session use manifest schema 3, so older versions stop
  with an error instead of putting it in Claude Code's store.
- **Windows support.** Export and import work on native Windows, and
  sessions move between Windows and Linux in both directions. Paths are
  recognised in every spelling a transcript uses (`C:\Users\…`, the same
  escaped inside JSON, `C:/Users/…`, Git Bash's `/c/Users/…`, any letter
  case) and written the way the receiving system needs. Before this, a
  Windows export kept most of them as they were, user name included.
  Bundles from older versions are rewritten on the next export.
- `.claude-shared/.gitattributes` keeps git from converting line endings
  in bundles, which would break `uncommitted.patch` on Windows.

### Fixed

- Paths are rewritten before any character that can't continue a file
  name. `<cwd>/home/you/app</cwd>`, `/home/you/app[0]` and a path ending
  a sentence used to keep the sender's path.
- Paths are also rewritten in URLs (`file:///home/you/My%20App`), right
  after an escaped line break or a terminal colour code on Windows, and,
  for Codex, under a `CODEX_HOME` outside the home directory.
- A record holding U+2028 or U+2029 was split in two and dropped with a
  "malformed line" warning, on export and import.
- Paths and secrets in JSON object keys are rewritten and redacted, not
  only those in values.
- Import shows a session's title with the local path instead of
  `{{PROJECT_ROOT}}`.

## [0.4.2]

Verified end-to-end against Claude Code 2.1.357.

### Added

- **Uncommitted code comes along.** Export carries the uncommitted
  changes to files the session edited as `uncommitted.patch` and names
  each one; `--no-code` leaves them out. Import never changes the
  receiver's files: it saves the patch under `~/.claude/`, checks it
  against the checkout, and prints the `git apply` command. A patch
  can't be redacted without breaking it, so files that look like they
  hold a secret are left out whole, with the reason. **Behaviour
  change:** a plain `export` now carries code it only warned about.

### Changed

- **Export is about twice as fast on large sessions.** Each redaction
  pattern now has a cheap pre-check (an `@` for emails, a `password=`
  label for passwords), and values learned from the session are looked
  up with a plain substring search before their pattern runs. A
  40,000-record session went from about 2 minutes to under 1, with the
  same redactions.

### Security

- **Running this repository's test suite on Windows deleted the
  developer's Claude Code sessions.** Tests redirect `HOME`, which
  `os.homedir()` ignores on Windows, so a cleanup step removed the real
  `~/.claude/projects`. Tests now run in a scratch home on every
  platform and refuse to start otherwise. The published package was
  never affected: it contains no tests, and no command deletes sessions.

## [0.4.1]

Verified end-to-end against Claude Code 2.1.347.

### Fixed

- **Resuming an imported session failed on Claude Code 2.1.347.** Recent
  versions refuse to resume a session started under another account,
  and a bundle carries no account ID, so `claude --resume <id>` stopped
  with "This session was started with another account". `import` now
  prints `claude --resume <id> --allow-account-switch` and says why;
  the README and the skill explain it. The tool does not write the
  receiver's account into the transcript to get past the check —
  continuing under another account is a decision Claude Code leaves to
  the user.

## [0.4.0]

Shaped by a real handoff of a 40,000-record Claude desktop session to a
teammate.

### Changed

- **Project memory is exported by default.** `--memory` is gone;
  `--no-memory` leaves the memory files out. Export names every memory
  file it sends, and `--dry-run` lists them, since memory can hold
  personal notes. **Behaviour change:** a plain `export` now carries
  memory files it left out before.
- **Session list.** The list and the picker show each session's ID and
  when it was last used, and mark sessions that continue an earlier one
  after it ran out of context (they share its title).
- **Large-transcript warning.** It measures what `claude --resume` loads
  — the part after the last compaction — rather than the whole file, so
  a 115 MB session compacted a dozen times no longer warns as if
  resuming would read all of it.

### Fixed

- **The `password` pattern redacted code.** `password: str`,
  `password = os.environ.get(...)` and `password == other` lost their
  right-hand side, and an empty `DB_PASSWORD=` took the next line with
  it. The value must now sit on the label's line (or, for a YAML key,
  the indented line below), and types, calls that read a password,
  references through config-like objects, comparisons and empty
  strings are left alone. Quoted keys (`"password": "…"`) are now
  caught too.

### Added

- **Email addresses** are redacted (`[REDACTED:email]`), not only the
  Claude account's. Git remotes, no-reply senders, example domains and
  names like `logo@2x.png` are left alone.
- **Public IPv4 addresses** are redacted (`[REDACTED:ip]`). Private,
  loopback, link-local, carrier-NAT, documentation and multicast
  ranges, well-known resolvers and version numbers stay.
- README: imported sessions don't appear in the Claude desktop app's
  sidebar (the app keeps its own records); use `claude --resume`.

## [0.3.4]

### Fixed

- **Imported sessions could be deleted by Claude Code.** Import set an
  imported transcript's modification time back to the sender's last
  edit, to tell later imports and exports that nothing had changed.
  Claude Code deletes transcripts older than `cleanupPeriodDays`
  (30 days by default) when it starts, so a session last touched more
  than a month ago disappeared on the receiver's next launch. Imported
  files now keep the time they were written; which sender mtime each
  one stands for is recorded in `~/.claude/claude-handoff/import-state.json`,
  so re-import and re-export still see an untouched import as in sync.
  If a session you imported with an earlier version is gone, import it
  again from the bundle or file.

## [0.3.3]

Verified end-to-end against Claude Code 2.1.331.

### Changed

- README: a new opening line and an FAQ (moving sessions to a new
  computer, why `/resume` is empty after copying `~/.claude`, sharing
  with a teammate, whether committing a session is safe).
- npm description and keywords now say what the tool does.

## [0.3.2]

Verified end-to-end against Claude Code 2.1.329.

### Fixed

- **Account UUID.** Claude Code 2.1.32x writes a `session-owner` record
  with the signed-in account's UUID in every session; it was exported
  as is. It is now scrubbed like the email and organization ID.
- **The project path in dashed form.** Scratchpad and task directories
  sit under `/tmp/claude-<uid>/-home-alice-app/…`, a form path rewriting
  didn't recognise, so the username and project path shipped. The key is
  now rewritten wherever it stands alone (path component, bare value,
  start of a worktree key) and mapped to the receiver's equivalent.
- **Paths in backticks.** A path the model wrapped in markdown
  (`` `/home/alice/app` ``) or followed by `=`, `?`, `!`, `#` or `*` was
  left unrewritten.

### Added

- **Labelled secrets are scrubbed everywhere.** A value found next to a
  label — `password=…`, `API_KEY=…`, `Bearer …`, `postgres://user:…@` —
  is now also removed where it appears without the label, in any
  exported file, even when the label was in another session or in a
  subagent transcript. Learned values match only as whole tokens; plain
  words, paths, URLs, type expressions, short numbers, placeholders and
  variable references are not learned.

### Changed

- Bundles written before 0.3.2 are rewritten on the next export.

## [0.3.1]

### Added

- **What the receiver may be missing.** Each exported session records
  the commit and branch it was exported from and which files it edited,
  and flags the edits that were still uncommitted. `export` points
  those out ("commit and push them too"); `import` warns when the
  receiver's checkout lacks the commit, or when the session edited
  files the sender never committed. Read-only git queries only.
- **`HANDOFF.md` in every bundle.** A short, readable account of the
  session — edited files, shell commands (and how many failed), the
  last request — taken from the transcript itself rather than from
  anything the model wrote. Useful to the receiver and to anyone
  reviewing `.claude-shared/` in a pull request. Redacted like the
  rest of the bundle.
- `import` notes when a transcript is large (over 1.5 MB), since
  resuming it re-reads the whole conversation.

### Removed

- `--strip-progress`. It dropped `progress` records, which current
  Claude Code no longer writes, so it had nothing left to do.

### Docs

- The README says plainly that redaction cleans what is shared, and
  does not stop a secret from reaching the model during a session.

### Checked

- Forked sessions (`--fork-session`) copy their parent's records into
  their own file, so they export and resume without the parent.

## [0.3.0]

Verified end-to-end against Claude Code 2.1.289.

### Added

- **Scrubbing of the project's own secrets.** Export reads the
  project's `.env` files (templates such as `.env.example` excluded)
  and secret-named environment variables, and removes those exact
  values from everything it writes, marked `[REDACTED:env:KEY]`. This
  catches secrets with no recognisable shape, which patterns cannot.
  JSON-escaped and URL-encoded spellings are matched too. Short,
  numeric and ordinary-looking values are left alone. Opt out with
  `--no-env-scan`.
- **More key formats.** OpenAI project / service-account / admin keys
  (`sk-proj-…` was previously missed), GitHub fine-grained tokens,
  Google API keys, Slack tokens and webhook URLs, generic `api_key` /
  `secret` / `token` assignments, and passwords in non-HTTP connection
  strings (`postgres://`, `redis://`, …).
- **Single-file archives.** `export -o` writes the bundle as one
  `.handoff` file (a gzip tar) instead of `.claude-shared/`; `import
<file>` reads it. An index of SHA-256 checksums is verified before anything is
  imported. For handoffs without a shared repo.
- **`doctor`.** Read-only check: where the sessions are, whether your
  Claude Code is newer than the last verified version, bundles written
  by older versions, `.gitignore`, and what redaction has to work with.
- **`skill install` / `skill print`.** A Claude Code skill so the agent
  can run a handoff when asked. It never commits, pushes, or disables
  redaction.

### Changed

- **Simpler commands.** `export [session]` and `import [file]` take
  what used to be `--session` and `--archive` as plain arguments
  (`export "login bug"`, `import fix-login-bug.handoff`). `-n` is short
  for `--last`, `-o` for `--archive`.
- **A bare `export` no longer writes every session.** On a terminal it
  shows the sessions by title to pick from, like `claude --resume`;
  elsewhere it lists them and stops. A title, `-n`, or `--all` skips
  the picker. **Breaking** for scripts that relied on the old
  behaviour: use `export --all`.
- **Archives name themselves.** `export -o` with no file name writes
  `<session-title>.handoff`; `import` accepts the name with or without
  the extension. `*.handoff` is git-ignored along with
  `.claude-handoff/`.
- **No setup step.** The first export adds `.claude-handoff/` to
  `.gitignore` itself (in a git repository). `init` still works but is
  no longer needed.
- `list` is folded into `status -v`. `import --all` is gone; it was
  already the default.
- Rarely used export flags moved out of the main `--help` into a
  "less common options" block.
- Sessions with no title record are labelled by the first thing the
  user asked, with Claude Code's control blocks stripped, rather than
  by the last prompt.
- Custom patterns from `.claude-handoff-ignore` now run before the
  built-in ones, so they label the match.
- Bundles no longer record the sender's absolute project path
  (`sourceProjectRoot`, `sourceGitRoot`).
- Bundles written before 0.3.0 are rewritten on the next export.

- All patterns are matched against the original text and overlapping
  matches are merged. Applying them one after another could let one
  pattern's marker cut another's match short and leave the tail of a
  key in place.
- `import` validates session IDs and paths from the manifest before
  writing anything.

### Fixed

- Anthropic keys containing `_` were only partly redacted.
- Redaction-log contexts could show a neighbouring secret that a later
  pattern went on to redact; contexts now come from the finished text.
- Lookbehind patterns went quadratic on very long runs of whitespace.

## [0.2.2]

### Added

- **Old bundles refresh themselves.** Each manifest entry now records
  the claude-handoff version that wrote it (`exportedWith`). `export`
  rewrites an unchanged session when its bundle is unstamped or older
  than the last change to what export removes, so bundles from 0.2.0
  lose the account email / org UUID on the next export. Earlier
  commits in git history are not affected.

## [0.2.1]

Compatibility pass against Claude Code 2.1.288.

### Added

- **Account identity scrubbing.** Newer Claude Code versions write the
  account email (`session_context` attachment, plus its `rendered`
  copy) and organization UUID (`credential_org` attachment) into the
  transcript. Export now scrubs both across the whole bundle; hits are
  logged as `account-email` / `account-org`. Skipped with `--no-redact`.
  The identity is gathered from every local session of the project, so
  sessions and memory files that don't carry the record are covered too.
- **`tool-results/` sidecars.** Large tool outputs that Claude Code
  persists under `<sessionId>/tool-results/` are bundled (path-rewritten
  and redacted) so the transcript's `{{CLAUDE_STORE}}` references
  resolve on the receiver. Binary files are skipped with a warning.
- New manifest artifact kind `tool-result`.
- **`--session` accepts title text.** `export --session "fix upload"`
  matches a case-insensitive substring of the session title, as well
  as the ID prefix it always took. Same on `import`.
- `import` prints a ready-to-paste `claude --resume <id>` line when
  it imported three sessions or fewer.

### Fixed

- Session titles written to `metadata.json` and `.manifest.json` now go
  through path rewriting and redaction like the transcript.
- Symlinks inside a session's sidecar directory are no longer followed.
- `--version` and the manifest's `toolVersion` reported `0.1.0`
  regardless of the installed version; both now come from `package.json`.

### Changed

- Session titles prefer the user's custom title, then the
  auto-generated `ai-title` record, then the last prompt.

## [0.2.0]

### Added

- **Iterative handoff on one session ID.** The same session can now
  ping-pong through the repo multiple times (Alice ↔ Neo ↔ Alice…).
  Each round's author and timestamp is archived into a new
  `previousExports` field on the manifest entry so the history is
  visible in `status` / `list` and in `.manifest.json`.
- **`--force`** on `export`. Escape hatch for the fork-detection
  refusal — needed when you intentionally want to overwrite a
  bundle that was ahead of your local.
- **Fork detection.** If the local session has fewer records than
  the shared bundle's recorded source (i.e. you pulled teammate
  work without importing), `export` now refuses by default with an
  explicit message. Prevents silently clobbering teammates' work.
- **Auto-catch-up on `import`.** When the shared bundle is ahead of
  your local copy, `import` now brings it up to date without
  requiring `--overwrite`. `--overwrite` is still needed (and still
  warns) if your local has unshared work that would be discarded.
- Manifest fields on each entry: `sourceMtimeMs`, `sourceRecordCount`,
  `previousExports`.

### Changed

- `export` no longer blindly skips a session ID on every run; it now
  uses `sourceMtimeMs` + `sourceRecordCount` to distinguish
  "unchanged" from "has new turns" from "fork suspected."
- `import` `utimes()`-pins the local transcript's mtime to the
  manifest's `sourceMtimeMs` after writing. This is the signal that
  makes the in-sync vs behind vs ahead check stable across
  handoffs. Side effect: imported files show the sender's source
  mtime rather than the import wallclock — functionally correct,
  cosmetically unusual.

### Backward compat

- v0.1.0 manifest entries (missing `sourceMtimeMs`) fall back to the
  old "skip unless --overwrite" rule on import and to "treat as
  legacy, refresh" on export so they self-upgrade on next round.
  No manual migration needed.

## [0.1.0]

Initial public release.

- `init` / `export` / `import` / `status` / `list` / no-arg default
  to `status`.
- Bundle layout under `.claude-shared/sessions/<sessionId>/` with
  `main.jsonl`, `metadata.json`, `subagents/`, `remote-agents/`,
  `session-memory/`.
- Portable path placeholders: `{{PROJECT_ROOT}}`, `{{HOME}}`,
  `{{CLAUDE_STORE}}`.
- Secret redaction with 9 built-in patterns and
  `.claude-handoff-ignore` for custom ones.
- Canonical-git-root-based memory export (`--memory`), excluding
  `MEMORY.md`.
- `--since`, `--last`, `--strip-progress`, `--keep-signatures`,
  `--no-redact`, `--i-know-what-im-doing`.
- `thinking.signature` stripped by default on export to avoid
  post-resume API 400s; `--keep-signatures` opts out.
- Store discovery via `realpath()` + Unicode NFC canonicalization
  with `cwd`-peek fallback for robustness against slug-rule drift.
- Malformed-JSONL recovery (`}{` split, warn-and-continue).

[0.2.0]: https://github.com/NeoAcar/claude-handoff/releases/tag/v0.2.0
[0.1.0]: https://github.com/NeoAcar/claude-handoff/releases/tag/v0.1.0
