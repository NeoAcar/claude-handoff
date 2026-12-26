# Phase 0 Discovery — Empirical Findings

**Date:** 2026-04-20
**Machine:** Linux
**Claude Code version:** 2.1.81+ (as seen in session files)

---

## 4.1 Directory Structure

### `~/.claude/` top-level

```
.credentials.json    — auth credentials (sensitive, never touch)
backups/
cache/
debug/
downloads/
file-history/        — per-session file backups
history.jsonl        — CLI command history
ide/
paste-cache/
plans/
plugins/
projects/            — ★ session storage, keyed by project slug
session-env/         — per-session env directories (mostly empty)
sessions/            — ephemeral PID→sessionId mapping for running sessions
settings.json
shell-snapshots/
statsig/
tasks/
telemetry/
todos/
```

### `~/.claude/projects/` — project slugs

Each directory under `~/.claude/projects/` corresponds to one project the user has worked on. The directory name is the project's absolute path with each character that is not alphanumeric or dash replaced by a dash.

Examples (generic):

```
-home-alice-projects-myapp
-home-alice-projects-data-pipeline
-home-alice-projects-claude-handoff
```

### Slug format (Linux)

**Rule:** Every character that is not ASCII alphanumeric and not a dash is replaced with a dash.

- `/home/alice/projects/myapp` → `-home-alice-projects-myapp`
- `/home/alice/projects/my_data_pipeline` → `-home-alice-projects-my-data-pipeline` (underscore → dash)
- `/home/alice/projects/Homework 3` → `-home-alice-projects-Homework-3` (space → dash)
- Leading slash becomes a leading dash.
- No trailing dash.

### Contents of a project slug directory

```
~/.claude/projects/-home-alice-projects-myapp/
├── <session-uuid>.jsonl                (session transcript)
├── <session-uuid>/                     (subagents dir, optional)
│   └── subagents/
│       ├── agent-*.jsonl
│       └── agent-*.meta.json
└── memory/
    ├── MEMORY.md
    └── *.md                            (individual memory files)
```

**Key observations:**

- Session files are `<uuid>.jsonl` — the UUID is the session ID
- Each session may have a companion directory `<uuid>/subagents/` for sub-agent transcripts
- `memory/` directory contains project-level auto-memory (MEMORY.md + individual memory files)

---

## 4.2 JSONL Session File Schema

Inspected two real session files on disk (one short, one large).

### Message types observed

| Type                    | Purpose                                     |
| ----------------------- | ------------------------------------------- |
| `progress`              | Streaming progress updates (tool execution) |
| `assistant`             | Claude's responses                          |
| `user`                  | User messages                               |
| `file-history-snapshot` | File state tracking for undo                |
| `custom-title`          | Session title (for /resume picker)          |
| `agent-name`            | Sub-agent naming                            |
| `system`                | System messages                             |
| `last-prompt`           | Last user prompt (for /resume display)      |

### Record schemas (by type)

#### `user` message

```json
{
  "parentUuid": null,
  "isSidechain": false,
  "promptId": "4c97ea58-...",
  "type": "user",
  "message": {
    "role": "user",
    "content": [{ "type": "text", "text": "..." }]
  },
  "uuid": "0d38e833-...",
  "timestamp": "2026-03-24T15:30:54.196Z",
  "permissionMode": "default",
  "userType": "external",
  "entrypoint": "claude-vscode",
  "cwd": "/home/alice/projects/myapp",      ← ABSOLUTE PATH
  "sessionId": "7d697ce2-...",
  "version": "2.1.81",
  "gitBranch": "main"
}
```

#### `assistant` message

```json
{
  "parentUuid": "0d38e833-...",
  "isSidechain": false,
  "message": {
    "role": "assistant",
    "content": [
      { "type": "thinking", "thinking": "..." },
      { "type": "tool_use", "id": "toolu_...", "name": "Read", "input": { "file_path": "/home/alice/..." } }
    ]
  },
  "requestId": "req_...",
  "type": "assistant",
  "uuid": "63d01f07-...",
  "timestamp": "2026-03-24T15:30:56.288Z",
  "userType": "external",
  "entrypoint": "claude-vscode",
  "cwd": "/home/alice/projects/myapp",      ← ABSOLUTE PATH
  "sessionId": "7d697ce2-...",
  "version": "2.1.81",
  "gitBranch": "main"
}
```

#### `custom-title`

```json
{
  "type": "custom-title",
  "customTitle": "example-session-title",
  "sessionId": "aaaaaaaa-..."
}
```

#### `last-prompt`

```json
{
  "type": "last-prompt",
  "lastPrompt": "how do i restart",
  "sessionId": "aaaaaaaa-..."
}
```

#### `file-history-snapshot`

```json
{
  "type": "file-history-snapshot",
  "messageId": "0d38e833-...",
  "snapshot": {
    "messageId": "...",
    "trackedFileBackups": {},
    "timestamp": "2026-03-24T15:30:54.197Z"
  },
  "isSnapshotUpdate": false
}
```

#### `queue-operation` (only seen in short sessions)

```json
{
  "type": "queue-operation",
  "operation": "enqueue",
  "timestamp": "2026-03-24T15:30:54.172Z",
  "sessionId": "aaaaaaaa-..."
}
```

### Where absolute paths appear

1. **Top-level `cwd` field** — on every `user` and `assistant` record
2. **`tool_use` inputs** — `file_path` in Read/Edit/Write, `command` in Bash
3. **`tool_result` outputs** — file contents, command outputs may contain paths
4. **`message.content[].text`** — user/assistant text may reference paths
5. **`thinking` blocks** — Claude's reasoning may reference paths

### Fields that do NOT contain paths

- `uuid`, `parentUuid`, `promptId`, `requestId` — pure IDs
- `timestamp` — ISO dates
- `type`, `userType`, `entrypoint`, `permissionMode` — enums
- `sessionId` — UUID
- `gitBranch` — branch name only

---

## 4.3 sessions-index.json

**FINDING: `sessions-index.json` DOES NOT EXIST.**

Searched the entire `~/.claude/` tree — no file by this name anywhere. The SPEC's assumption (Section 5.1, 5.2, 8) that `sessions-index.json` exists and powers `/resume` is **incorrect** for this version of Claude Code.

### How `/resume` actually works (inferred)

1. Claude Code computes the slug for the current CWD
2. It scans `~/.claude/projects/<slug>/*.jsonl` for session files
3. It reads `custom-title` and `last-prompt` records from within each JSONL file to populate the picker
4. Timestamps come from the JSONL records themselves

**Implication for the tool:** We do NOT need to generate or merge a `sessions-index.json`. We just need to place `.jsonl` files in the correct slug directory. The HANDOFF.md generator will need to parse session metadata from within the JSONL files instead.

### `~/.claude/sessions/` (ephemeral process registry)

Contains per-PID JSON files for currently running sessions:

```json
{
  "pid": 5020,
  "sessionId": "b396030e-...",
  "cwd": "/home/alice/projects/myapp",
  "startedAt": 1776696935461,
  "kind": "interactive",
  "entrypoint": "cli"
}
```

These are cleaned up when sessions end. Not relevant for export/import.

---

## 4.4 Auto-Memory Location

**Found at:** `~/.claude/projects/<slug>/memory/`

Structure:

```
memory/
├── MEMORY.md              (index file with links to individual memories)
├── feedback_*.md          (user feedback memories)
├── project_*.md           (project context memories)
└── ...
```

Memory files use YAML frontmatter:

```markdown
---
name: ...
description: ...
type: user|feedback|project|reference
---

Content here
```

**Decision:** Auto-memory is in-scope for the MVP since it lives right next to the session files and follows a simple, portable format. No absolute paths observed in memory files (they contain conceptual knowledge, not file references).

---

## 4.5 Hypothesis Test — Manual Round-Trip

### Test performed (clean setup)

1. Created `/tmp/handoff-test-project/` with `git init` and a `README.md`
2. Created `~/.claude/projects/-tmp-handoff-test-project/`
3. Copied a real session file to the destination as a fresh UUID
4. Rewrote all fields containing the original path to `/tmp/handoff-test-project`:
   - `cwd` (top-level) on every record
   - `sessionId` (remapped to the new UUID)
   - `tool_use` inputs (`file_path`, etc.)
   - `toolUseResult` (`stdout`, `notebook_path`, etc.)
5. Verified: zero occurrences of the old path or old session ID remaining

### Result

**PASSED.** The user opened a separate terminal, ran `claude --resume` from `/tmp/handoff-test-project/`, and confirmed:

1. The session appeared in the `/resume` picker
2. Selecting it loaded the **full chat history** from the original session
3. Context was fully restored — the session was usable

### Confirmed facts

- **Session discovery is filesystem-based.** `/resume` scans `~/.claude/projects/<slug>/*.jsonl`. No index file needed.
- **Fresh UUID filenames work.** The filename doesn't need to match the original session ID.
- **`cwd` rewrite is sufficient.** No other machine-identity field (user ID, machine ID, etc.) blocks session loading.
- **Cross-project transfer works.** A session from project A can be loaded in project B if the slug directory and `cwd` are set correctly.

### What this means for the tool

The core import mechanism is simple:

1. Compute target slug from CWD
2. Place rewritten `.jsonl` files in `~/.claude/projects/<slug>/`
3. Rewrite `cwd`, `sessionId`, and all path-bearing fields
4. Done — `/resume` picks them up automatically

---

## Additional Findings

### Subagent transcripts

Sessions that used the Agent tool have a companion directory:

```
<session-uuid>/subagents/agent-<hash>.jsonl
```

These are separate JSONL files for sub-agent conversations. They likely contain the same absolute paths. **For MVP:** include subagent files in export. They're part of the context.

### File sizes

- Small session: ~12 KB
- Medium session (with subagents): ~1–2 MB

For a typical project with 5-10 sessions, expect 5-20 MB in `.claude-shared/`. Worth noting in README; git-lfs may be recommended for large projects.

### `progress` records

These are streaming progress updates (tool execution output). They're roughly half of records by count. They may be safely excluded from export to reduce file size, as they're not needed for context resumption. **Test this assumption in Phase 1.**

---

### Forked sessions (checked on Claude Code 2.1.289, October 2026)

`claude --resume <id> --fork-session` writes a new transcript under a new
session ID that **copies** the parent's records (same `uuid`s, `sessionId`
rewritten to the fork's). No `parentUuid` in the fork points outside its
own file, so a forked session exports and resumes on its own; the parent
does not need to travel with it.

### Tool calls the handoff summary relies on (2.1.289)

`assistant` records carry `tool_use` blocks: `Edit` / `Write` /
`MultiEdit` with an absolute `input.file_path`, `NotebookEdit` with
`input.notebook_path`, `Bash` with `input.command`. Results come back in
`user` records as `tool_result` blocks keyed by `tool_use_id`, with
`is_error: true` on failure.

### New record types (checked on Claude Code 2.1.329, November 2026)

- `session-owner`: `accountUuid`, `organizationUuid`, `sessionId`. Present
  in every session; the account UUID is scrubbed on export.
- `api-request`, `api-request-shape`, `api-request-blob`: request
  parameters, the shape of the system prompt and tools, and copies of
  request messages, keyed by hashes. `api-request-shape` carries the
  system prompt text, including absolute paths.
- `tools-used`: the list of tool names used.
- Every session's scratchpad and task directories live under
  `/tmp/claude-<uid>/<store key>/<sessionId>/`, and those paths appear in
  the system prompt and tool calls — the store key (the project path with
  dashes) is rewritten on export.

None of these is needed to resume: export → import → `claude --resume`
works with them carried as they are (after path rewriting and redaction).

### Checked again on Claude Code 2.1.331 (November 2026)

- New record types: `derived-from` (the session that spawned this one,
  e.g. `{"type":"claude_code_session","id":...,"via":"subprocess"}`) and
  `data-flow-records` (API response ids). Neither holds paths or secrets.
- `relocated` (`relocatedCwd`) is appended when a session's working
  directory moves; it is a path field and is rewritten like `cwd`.
- `/resume` hides a session whose recorded cwd (the last `relocatedCwd`,
  else the first record's `cwd`) differs from the current folder
  ("filtered from /resume: recorded cwd is a different directory with the
  same project slug"). Import rewrites `cwd`, so imported sessions pass.
- Retention: at startup (at most once a day, marker `~/.claude/.last-cleanup`)
  Claude Code unlinks transcripts whose mtime is older than
  `cleanupPeriodDays` (default 30). Anything that writes transcripts with
  an old mtime — a restored backup, or import pinning the sender's mtime
  before 0.3.4 — loses them on the next sweep.
- By 2.1.347, `claude --resume` compares the `session-owner` account with
  the signed-in one and refuses a mismatch ("This session was started
  with another account") unless `--allow-account-switch` is passed; the
  interactive picker offers a copy with a new ID instead. Export writes
  the nil UUID there, so every imported session needs the flag. Resuming
  with the flag does not rewrite `session-owner`, so every later resume
  needs it too. Verified 2026-12-15: with the flag the imported session
  resumes under its own ID with its context.
- Round-trip (repo route and `-o` file, imported at a different path)
  passed: the resumed session recalled earlier context and used the new
  project path.

### Checked again on Claude Code 2.1.358 (December 2026)

- Full round trip passed: the resumed session recalled a codeword and an
  edit, named the new path, and the uncommitted patch applied. Without
  `--allow-account-switch`, resuming is refused as before.
- Record types not listed above: `api-request-route` (provider and kind of
  credential), `atis-latch`, `cost-state` (token and cost totals),
  `call-started` (a tool call's full input, repeated), and the attachments
  `remote_session_change` (commit and PR attribution text, session URL),
  `deferred_tools_record` and `prompt_snapshot` (the system prompt). They
  pass through path rewriting and redaction like every other record; the
  test bundle held no local path, email or account ID.

### Windows (checked December 2026, Claude Code 2.1.91 on Windows 11)

- Store key: same rule as elsewhere, so `C:\Users\a\My Work\app` is
  `C--Users-a-My-Work-app`. `claude --resume <id>` found a session
  imported from Linux under that key.
- Continuing it works: signed in, the resumed session recalled a codeword
  and a file's content from the Linux side and named the Windows folder.
  The same held for a second handoff to another Windows folder.
- `os.homedir()` reads `USERPROFILE` and ignores `HOME`.
- Git for Windows checks text out with CRLF by default; `git apply` still
  applies an LF patch to it.

### Codex CLI (checked December 2026, codex-cli 0.180.0)

From 42 rollouts on Linux and 108 on Windows, written by 0.118–0.180.

- `~/.codex/sessions/YYYY/MM/DD/rollout-<local time>-<thread id>.jsonl`,
  `CODEX_HOME` moves it. Idle ones get compressed to `.jsonl.zst` (98 of
  the 108). `session_index.jsonl` holds thread names. The sqlite files
  are built from the rollouts: a home with only rollouts lists and
  resumes them.
- Lines are `{timestamp, ordinal, type, payload}`. All of them had
  `history_mode: "paginated"`: user turns are `event_msg` /
  `item_completed` with a `UserMessage` item. The older `user_message`
  event works too. With neither, `codex resume` doesn't list the session.
- `FileChange` items key their changes by absolute path.
- `response_item` / `reasoning` carries `encrypted_content`. After a
  compaction, `compacted.replacement_history` holds the user's messages
  in the clear and one `compaction` item that is only ciphertext.
- `session_meta.creator_user_id` / `creator_account_id` name the account.
  Without them, listing and resuming still work.
- Resuming sends the full history to the model from the rollout, also
  after the file was replaced by a longer one.
- Checked offline against a stand-in for the Responses API, and live on
  Windows between two ChatGPT accounts: the receiver recalled facts from
  before the handoff and from before a compaction, and sent it back.
  Whether OpenAI accepts another account's ciphertext was not tried.

## Flags / Deviations from SPEC

1. **`sessions-index.json` does not exist.** SPEC Sections 5.1, 5.2, and 8 reference it. The HANDOFF.md generator must parse metadata from JSONL files directly instead.

2. **Memory files are plain markdown with frontmatter.** They don't contain absolute paths and are highly portable as-is. They could be included in handoff with minimal transformation.

3. **The `thinking` field in assistant messages may contain sensitive reasoning.** Consider whether to include or strip thinking blocks on export (they may reference secrets or internal decision-making the user prefers not to share).

---

## Go / No-Go Decision

**GO.** The core mechanism is sound:

- Sessions live in a predictable filesystem location
- They're self-contained JSONL files
- Discovery is by filesystem scan, not by an opaque index
- Path rewriting targets are clearly identifiable (top-level `cwd`, tool inputs, message text)
- No `sessions-index.json` simplifies the design (one less file to manage)

Proceed to Phase 1 implementation.
