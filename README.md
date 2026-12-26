# claude-handoff

[![npm version](https://img.shields.io/npm/v/@neoacar/claude-handoff.svg)](https://www.npmjs.com/package/@neoacar/claude-handoff)
[![license](https://img.shields.io/npm/l/@neoacar/claude-handoff.svg)](./LICENSE)
[![node](https://img.shields.io/node/v/@neoacar/claude-handoff.svg)](https://nodejs.org/)

Move or share Claude Code sessions with another machine or a teammate,
through git or a single file. Local paths are rewritten, secrets are
redacted, and `claude --resume` picks the session up on the other side.
[Codex sessions](#codex) work too.

Claude Code keeps every conversation in `~/.claude/projects/` on your
local machine — full transcripts, decisions, tool calls, accumulated
memory. Nothing syncs to the repo. Nothing travels with `git push`.
When a teammate picks up the branch, they get the code but none of
the reasoning.

**claude-handoff** packages that context into `./.claude-shared/` on
export, scrubs local absolute paths and secrets, and reconstructs it
into the teammate's `~/.claude/projects/` on import. `claude --resume`
then shows the shared session with its original title and full
history intact.

<p align="center">
  <img src="docs/demo.svg" alt="Alice picks a Claude Code session to export and pushes it; Neo pulls, imports and resumes it" width="900">
</p>

## Install

```bash
npm install -g @neoacar/claude-handoff
```

Then run `claude-handoff` from any project directory.

## The flow

```bash
# Alice's machine, in the project
claude-handoff export                 # pick a session from the list
git add .claude-shared/ && git commit -m "handoff" && git push

# Neo's machine
git pull
claude-handoff import                 # reconstruct sessions under ~/.claude/projects/
claude --resume <id> --allow-account-switch   # the line import printed; keep going
```

There is no setup step. `export` shows your sessions by title, the way
`claude --resume` does; arrow keys and Enter choose one. Alice's session
then shows up in Neo's `/resume` picker with its original title and
100% of the conversation history, tool calls, and subagent transcripts.

**No shared repo?** Send one file instead:

```bash
# sender
claude-handoff export -o              # pick a session; writes <its-title>.handoff
# ...send the file any way you like...

# receiver, in their checkout of the project
claude-handoff import fix-login-bug.handoff
```

The file holds the same redacted bundle and is checksummed, so a
damaged or half-downloaded file is refused instead of half-imported.

<p align="center">
  <img src="docs/demo-archive.svg" alt="Exporting a session to one file and importing it elsewhere, with no shared repository" width="900">
</p>

**Iteration.** The same session can ping-pong through the repo
multiple times. After Neo resumes and keeps working, Neo runs
`export` again and Alice imports the follow-up. Each round's
author and timestamp is preserved in the manifest, so you can see
who added what. Concurrent editing (both sides resuming at once
and both appending) is **not** yet supported — use the tool for
sequential handoff.

**What the receiver is told.** A shared session only makes sense next
to the code it talks about. Export records the commit it was made from
and which files the session edited. On import, Neo is warned when his
checkout lacks that commit. Each bundle also carries
a `HANDOFF.md` — edited files, commands run, the last request — written
by the tool from the transcript, not by the model.

**Uncommitted code comes along.** If files the session edited were not
committed yet, export carries those changes as a git patch and names
each file; `--no-code` leaves them out. Import does not touch Neo's
files. It saves the patch under `~/.claude/claude-handoff/patches/`,
checks whether it fits his checkout, and prints the `git apply` command
for him to run. A patch has to match the code exactly, so it is not
redacted: a file whose changes look like they hold a secret, a `.env`
or key file, a binary, or a diff over 1 MB stays behind, and export
says which and why. Emails, IP addresses and local paths written in the
code travel as they are. Only files edited with Claude's editing tools
count; changes made by a shell command do not.

## What ships across machines

Every session is exported as a bundle directory:

```
.claude-shared/sessions/<sessionId>/
  main.jsonl              # the transcript (streamed, path-rewritten, redacted)
  metadata.json           # author, timestamps, title
  HANDOFF.md              # what the session did, and what may be uncommitted
  uncommitted.patch       # uncommitted changes to files the session edited, if any
  subagents/*.jsonl       # Explore / Plan / general-purpose agent transcripts
  subagents/*.meta.json   # subagent metadata (agent type, description)
  session-memory/*.md     # session-scoped memory, when present
  tool-results/*          # large tool outputs the transcript points at by path
```

Plus the project's auto-memory files under `.claude-shared/memory/`
(`--no-memory` leaves them out). And a `.manifest.json` tying it all together.

On import, the layout is reconstructed exactly as Claude Code expects
it, with every absolute path rewritten from the sender's filesystem
to the receiver's.

## Commands

| Command                           | What it does                                                          |
| --------------------------------- | --------------------------------------------------------------------- |
| `claude-handoff export [session]` | Export sessions; with nothing chosen, pick from a list                |
| `claude-handoff import [file]`    | Import from `.claude-shared/`, or from a `.handoff` file              |
| `claude-handoff status`           | Local vs shared sessions and what is not exported yet (`-v` for more) |
| `claude-handoff doctor`           | Check the setup: sessions, Claude Code version, bundles, redaction    |
| `claude-handoff skill install`    | Let Claude Code run handoffs when you ask it to                       |

Running `claude-handoff` alone shows `status`.

### Choosing what to export

```
claude-handoff export                      pick from a list (arrow keys, Enter)
claude-handoff export "<title words>"      sessions whose title contains these words
claude-handoff export -n 1                 the most recent session (-n 3 for three)
claude-handoff export --all                every session of this project
```

A session's title is the one `claude --resume` shows: the name you gave
it, else the one Claude Code generated, else the first thing you asked.
An ID prefix works in place of title words. When the output isn't a
terminal (a script, or Claude Code running the command), a bare
`export` prints the list and writes nothing.

Add `-o` to write one `.handoff` file instead of `.claude-shared/` — it
is named after the session, or `-o <name>` names it yourself.
`--dry-run` previews.

The project's auto-memory files go along by default (`MEMORY.md`
excluded; Claude Code regenerates it). Memory can hold personal notes,
so export names every memory file it sends; `--no-memory` leaves them
out.

The list shows each session's ID, size and when it was last used. A
long conversation that ran out of context continues in a new session
with the same title; those are marked "continues an earlier session".
The newest one is enough to pick up where it ended.

### Codex

```
claude-handoff export --codex              pick from this project's Codex sessions
claude-handoff export --codex "<words>" -o as one file; -n, --all and the rest work too
claude-handoff import                      the same command; it knows which tool each is for
codex resume <id>                          the line import prints
```

A Codex session is resumed in Codex, a Claude Code session in Claude
Code; there is no conversion between the two. Messages, tool calls and
their output, and uncommitted changes come along, with paths rewritten
and secrets redacted as usual.

Codex encrypts two things for the account that made them, so they
can't be read under another one:

- **Reasoning** is left out.
- **Compaction summaries.** After a long conversation is compacted, Codex
  keeps your messages readable and folds everything it did itself into an
  encrypted summary. Export puts Codex's own earlier messages from the
  transcript (the last 40,000 characters or so) in its place.

If the receiver uses the **same** account, `--keep-signatures` keeps
both as they are.

Not carried: subagent threads (what they reported back is in the main
session), attached image files, and Codex's memories. Sessions forked
from another one can't be exported yet. Codex compresses idle sessions
to `.jsonl.zst`; reading those needs Node 22.15 or newer.

### Import

`claude-handoff import` reads `.claude-shared/`; `claude-handoff import
<file>` reads a `.handoff` file (the extension may be left off).
`--dry-run` previews.

When the shared bundle is **ahead** of your local copy (teammate
shared newer work), `import` catches you up on its own. When your
local copy has **unshared** work (you resumed after the last import),
`import` skips it and says so; `--overwrite` discards the local
changes and takes the bundle. Pass it only when you mean to.

### Less common export options

```
--since <date>       only sessions started on or after an ISO date
--author <name>      name recorded in the bundle (default: git user.name)
--keep-signatures    keep signed thinking blocks (default: strip them, to
                     avoid API 400s after resuming under another API key);
                     with --codex, keep what is encrypted for your account
--force              export even if the shared bundle looks newer than
                     your local copy
--no-env-scan        do not scrub values found in .env files and
                     secret-named environment variables
--no-redact          turn redaction off; needs --i-know-what-im-doing too
```

### Custom redaction patterns

Create `.claude-handoff-ignore` at the project root with one regex
per line (`#` for comments). Each pattern is applied on top of the
built-in ones, with matches replaced by `[REDACTED:custom-N]`. Check
it in so the whole team shares the same scrub rules.

### Letting Claude Code do it

`claude-handoff skill install` writes a skill to
`~/.claude/skills/claude-handoff/`. After that you can say "hand this
session off to a teammate" in Claude Code and the agent previews,
exports and reports the redactions. It never commits, pushes, or turns
redaction off; those stay with you. `claude-handoff skill print` shows
the file without installing it.

## How it handles the tricky parts

- **Path rewriting.** Absolute paths like `/home/alice/myapp/file.ts`
  become portable placeholders (`{{PROJECT_ROOT}}/file.ts`) on export,
  translate back to the receiver's paths on import. Path-component
  boundary-aware: a project named `auth` never accidentally rewrites
  the word `auth` inside source code.
- **Claude store keys.** Memory files and in-transcript references to
  `~/.claude/projects/<key>/...` go through a `{{CLAUDE_STORE}}`
  placeholder so they land at the receiver's key, not the sender's.
- **Secret redaction.** 17 built-in patterns (AWS, GitHub classic and
  fine-grained, Anthropic, OpenAI including `sk-proj-`, Google, Slack
  tokens and webhooks, bearer tokens, password and `api_key` /
  `secret` / `token` assignments, passwords in `https://` and
  `postgres://`-style URLs, PEM blocks, email addresses, public IPv4
  addresses) replace matches with `[REDACTED:type]`. Code that only
  names a password (`password: str`, `os.environ.get("PASSWORD")`) is
  left alone. Git remotes (`git@github.com:`), no-reply senders and
  example domains are not treated as emails; private, loopback and
  documentation IP ranges and well-known resolvers (`1.1.1.1`,
  `8.8.8.8`) stay. Overlapping matches are merged into one
  redaction, so a key is never left half-removed. Export reports both
  the count of unique secrets found and the total markers written; a
  redaction log lives at `.claude-handoff/redaction-log.json`
  (gitignored) for review.
- **Your project's own secrets.** Patterns only know shapes; a
  database password has none. Export reads the project's `.env` files
  (not `.env.example` and friends) and secret-named environment
  variables, and removes those exact values wherever they appear,
  marked `[REDACTED:env:DB_PASSWORD]`. It knows the value as written,
  JSON-escaped and URL-encoded; other encodings (base64, for one) are
  not recognised. Values that are short, numeric,
  or look like ordinary settings (`development`, a port, a path) are
  left alone. `--no-env-scan` turns this off.
- **A secret named once is scrubbed everywhere.** A value found next to
  a label (`password=`, `API_KEY=`, `Bearer `) is also removed where it
  later appears on its own, such as in a `curl` header.
- **Account identity scrubbing.** Recent Claude Code versions record
  the signed-in account's email, account UUID and organization UUID
  inside the transcript. Export learns both from the session and scrubs them
  everywhere in the bundle (`[REDACTED:account-email]`, a nil UUID),
  reported as `account-email` / `account-org` in the redaction log.
  Bundles written by 0.2.0 or earlier still contain them; running
  `export` with a current version rewrites those bundles automatically. Anything
  already committed stays in git history.
- **Project store resolution.** Not a naive slug match — canonicalizes
  the project root (`realpath` + Unicode NFC) and, if the computed key
  misses, falls back to reading `cwd` fields from candidate session
  files until it finds the right one. Survives symlinks, macOS vs
  Linux Unicode differences, and Claude Code slug-rule changes.
- **Malformed JSONL recovery.** Real sessions occasionally contain
  concatenated records or truncated lines. The parser tries `}{`
  split recovery, warns on failure, and keeps going instead of
  crashing.
- **`thinking.signature` stripping.** Thinking-block signatures are
  API-key + model bound. Resume doesn't validate them but the next
  API turn can 400 on mismatch. Export strips them by default; pass
  `--keep-signatures` when you know the receiver shares your key/model.

## Safety

- **Redact by default.** `--no-redact` requires a second
  `--i-know-what-im-doing` flag. No way to turn off redaction by
  accident.
- **No auto-commit.** The tool writes files; you run `git add` and
  `git commit` yourself. Always review `git diff .claude-shared/`
  before pushing.
- **Never changes your source.** It reads `~/.claude/` and, for
  redaction, the project's `.env` files; `.env` values are used in
  memory only and are never written anywhere. It writes to
  `.claude-shared/`, `.claude-handoff/` (local log), the receiver's
  `~/.claude/` (or `~/.codex/sessions/`), and an archive file only where you name one.
- **It cleans what you share, not what the model saw.** Redaction runs
  when a session is exported. It does not stop a secret from reaching
  Claude during the session — a `cat .env` or a stray `env` in a shell
  command puts the value in front of the model and into the local
  transcript, and anything exposed that way may still need rotating.
  Masking tool output before the model sees it is a separate job, for
  Claude Code itself (see
  [anthropics/claude-code#80153](https://github.com/anthropics/claude-code/issues/80153))
  or a hook-based tool.
- **Redaction is a safety rail, not a guarantee.** Patterns can't catch
  every secret shape, and the `.env` scan only knows the values on the
  exporting machine. Personal data beyond emails and IP addresses —
  names, phone models, what your users wrote, a public tunnel URL —
  is not recognised at all, and neither are emails written unusually
  (URL-encoded, non-ASCII, split by invisible characters) or IPv6
  addresses. Use `.claude-handoff-ignore` for project-specific
  patterns. Always diff before committing, and send an archive only to
  people you would show the conversation to.

## Known limitations

- **`MEMORY.md` is not bundled.** Claude Code regenerates it from the
  sibling memory files via `/dream` consolidation; shipping a stale
  one would stamp over the receiver's. The individual memory files are
  bundled.
- **Not in the Claude desktop app's list.** The desktop app keeps its
  own record of each session it shows, outside `~/.claude/`. An
  imported session has none, so it appears in the terminal's
  `claude --resume` and `/resume`, not in the app's sidebar.
- **Platforms.** Tested on Linux and native Windows, including handoffs
  between the two. macOS uses the same paths as Linux and should work,
  but nobody has reported a run. On Windows, continuing a session was
  checked with Claude Code 2.1.91 and Codex 0.180.0.
- **Text about another system stays as written.** Paths are translated
  between Windows and Linux; commands are not. A session full of
  PowerShell still talks PowerShell on Linux. Paths into WSL written
  from Windows (`\\wsl$\Ubuntu\home\…`) are not translated.
- **Large sessions.** Long sessions reach tens of MB, and GitHub
  refuses files over 100 MB. Send those with `-o` instead of
  committing them, or use git-lfs. Import warns when resuming will
  load a lot; for a compacted session that is only the part since the
  last compaction.
- **Session forking.** If Alice exports, Neo imports, Neo continues,
  Neo exports — the merge story is "skip or overwrite" right now.
  Proper fork/merge is future work.

## FAQ

### Why does `claude --resume` say the session was started with another account?

Recent Claude Code versions record the signed-in account in every
session and refuse to resume one under a different account unless you
pass `--allow-account-switch`; without it they offer to continue in a
copy with a new ID. A bundle carries no account ID (export scrubs it),
so every imported session counts as another account's, even your own
from another machine. That is why `import` prints
`claude --resume <id> --allow-account-switch`. Claude Code asks so
that one account's history isn't sent under another by accident: pass
the flag when you mean to continue the handed-over session on your
own sign-in. Versions too old to know the flag resume without it.

### How do I move my Claude Code sessions to a new computer?

If the project sits at exactly the same absolute path on the new
machine, copying `~/.claude/projects/<key>/` across is enough. If the
path differs (another user name, another folder, Windows to Linux), run
`claude-handoff export` on the old machine and `claude-handoff import`
on the new one. The sessions are stored under a key made from the
project path, and every path inside the transcripts points to the old
location; the import rewrites both.

Copy early, and copy files with fresh dates. Claude Code deletes
transcripts whose modification time is older than `cleanupPeriodDays`
(30 days by default) when it starts, so an old machine left running can
delete what you meant to move, and files restored from a backup with
their original dates can be deleted on the new machine's first launch.
`claude-handoff import` writes files with the current time.

### Why is `/resume` empty after I copied `~/.claude` to another machine?

Each project's sessions live in `~/.claude/projects/<key>/`, where
`<key>` is the project's absolute path with every character other than
letters, digits and `-` replaced by `-`. `/resume` reads only the folder
for the directory you start Claude Code in, and it also hides sessions
whose recorded working directory is somewhere else. Copied to a
different path, the sessions sit under a key nothing reads.
`claude-handoff import` files them under the new key and rewrites the
recorded paths, so they show up.

### How do I share a Claude Code conversation with a teammate?

`claude-handoff export` and pick the session, then commit
`.claude-shared/` and push. Your teammate pulls and runs
`claude-handoff import`, then `claude --resume`. To keep it out of git
history, use `claude-handoff export -o` and send the `.handoff` file
directly; they run `claude-handoff import <file>`.

### Is it safe to commit a Claude Code session?

Safer than copying the raw files, but not guaranteed safe. The export
redacts common token formats, values from your `.env` files and
environment, your account email and IDs, and local paths, and writes a
local log of every redaction for you to review. A transcript can still
hold secrets in shapes no pattern recognises, and everything you
discussed with Claude travels with it. Read `git diff .claude-shared/`
before committing, and share only with people you would show the
conversation to.

### Does the receiver get the code changes too?

Committed code travels through git as usual, and the import warns when
the session's commit is missing. Uncommitted changes to files the
session edited come along as a patch, which the receiver applies with
the `git apply` command that import prints.

### Does it work with Codex or other agents?

Codex, yes: add `--codex` when exporting ([details](#codex)). Other
agents, no. A session stays with its tool; it isn't converted.

## Development

```bash
git clone https://github.com/NeoAcar/claude-handoff
cd claude-handoff
npm install
npm run build
npm test               # vitest, ~430 tests
npm run lint           # prettier --check + tsc --noEmit
npm link               # optional: make `claude-handoff` available globally
```

## How this relates to Remote Control

Claude Code now ships [Remote Control](https://code.claude.com/docs/en/remote-control)
(`/remote-control`), which the maintainers point to in the cross-device
threads below. It lets you watch and steer a session that is still
running in a terminal from the browser or phone. The session keeps
living on the original machine.

claude-handoff covers the other case: the transcript itself moves, so
a teammate (or you, on another machine) can `/resume` it there with the
original machine switched off. Last verified end-to-end (export →
import → `claude --resume`) against Claude Code 2.1.357.
`claude-handoff doctor` tells you if your Claude Code is newer than that.
For Codex, 0.180.0 was checked on Windows between two different accounts,
there and back, including a compacted session.

## Related discussions

- [anthropics/claude-code#11455](https://github.com/anthropics/claude-code/issues/11455) — Session Handoff / Continuity Support (open, most active)
- [anthropics/claude-code#44063](https://github.com/anthropics/claude-code/issues/44063) — Resume Any Claude Session in the CLI (closed by its author)
- [anthropics/claude-code#31992](https://github.com/anthropics/claude-code/issues/31992) — Cross-machine session resume for CLI-to-CLI handoff (open)
- [anthropics/claude-code#47926](https://github.com/anthropics/claude-code/issues/47926) — Allow resuming Claude Code sessions across devices (closed, answered with Remote Control)
- [anthropics/claude-code#10368](https://github.com/anthropics/claude-code/issues/10368) — Chat Package Export/Import: Git-compatible format for team collaboration (the original request, closed/locked)

## License

MIT — see [LICENSE](./LICENSE).
