/**
 * claude-handoff skill — install a Claude Code skill that teaches the
 * agent the handoff workflow, so "hand this session off" in a
 * conversation runs the right commands.
 *
 * The skill only ever runs export / import. Committing and pushing stay
 * with the human, same as when the CLI is used by hand.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const SKILL_NAME = 'claude-handoff';

export const SKILL_CONTENT = `---
name: ${SKILL_NAME}
description: Hand a Claude Code session to a teammate or another machine with the claude-handoff CLI, or pick up one that was handed over. Use when the user asks to hand off, share, export, send or transfer this session or conversation, or to import or resume a session someone shared.
---

# Handing off a Claude Code session

\`claude-handoff\` packages a session so it can be resumed elsewhere with \`claude --resume\`. It rewrites absolute paths and redacts secrets on the way out. Run it from the project root.

If the command is missing, tell the user to install it with \`npm install -g @neoacar/claude-handoff\` and stop.

## Sending

1. Ask which route the user wants if they haven't said:
   - **Through the repo** (teammates who share it): writes \`.claude-shared/\`, which the user commits.
   - **As one file** (no shared repo): writes an archive the user sends however they like.
2. See what there is: \`claude-handoff export\` with nothing else lists the project's sessions and writes nothing (you are not on an interactive terminal, so no picker appears). Show the user the list and agree on which one.
3. Export it, naming the session by a few words of its title (or \`-n 1\` for the most recent):
   - repo: \`claude-handoff export "<title words>"\`
   - file: \`claude-handoff export "<title words>" -o\` — writes \`<session-title>.handoff\` in the project directory and prints its path
4. Report what the command printed: which sessions, how many redactions and of which kinds. Name the files whose uncommitted changes the bundle carries (\`--no-code\` leaves them out). If it notes files that are neither committed nor carried, tell the user before they share: the receiver won't have those changes unless they are committed and pushed.
5. For the repo route, tell the user to review \`git diff .claude-shared/\` and commit it themselves.

For a Codex session of this project, add \`--codex\` to the export commands. It can only be resumed in Codex, not in Claude Code.

## Receiving

- From the repo, after \`git pull\`: \`claude-handoff import\`
- From a file: \`claude-handoff import <file>\`

Then give the user the \`claude --resume <id> --allow-account-switch\` line the command printed, and pass on any warnings it printed (a missing commit, edits the sender never committed). If it printed a \`git apply\` command for the sender's uncommitted changes, show it with the file names and let the user decide; run it only if they say so. The flag is needed because the bundle carries no account ID, so Claude Code treats the session as started under another account; tell the user that, and that Claude Code versions too old to know the flag resume it without one.

A Codex session prints a \`codex resume <id>\` line instead; give the user that one.

## Rules

- Never run \`git add\`, \`git commit\` or \`git push\` for the handoff. The user reviews and commits.
- Never pass \`--no-redact\`, \`--no-env-scan\` or \`--i-know-what-im-doing\`. If the user wants redaction off, they run that themselves.
- Redaction lowers the risk of leaking secrets; it does not guarantee it. Say so when you report the result, and do not describe the export as safe to publish.
- If something looks wrong (no sessions found, resume fails), run \`claude-handoff doctor\` and show its output.
`;

export function getSkillPath(home: string = os.homedir()): string {
  return path.join(home, '.claude', 'skills', SKILL_NAME, 'SKILL.md');
}

export async function skillInstallCommand(options: { force: boolean }): Promise<void> {
  const target = getSkillPath();

  let existing: string | undefined;
  try {
    existing = await readFile(target, 'utf-8');
  } catch {
    // not installed yet
  }

  if (existing === SKILL_CONTENT) {
    console.log(`Already up to date: ${target}`);
    return;
  }
  if (existing !== undefined && !options.force) {
    throw new Error(
      `${target} exists and differs from the bundled skill. ` +
        'Rerun with --force to replace it (your edits will be lost).',
    );
  }

  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, SKILL_CONTENT, 'utf-8');
  console.log(`${existing === undefined ? 'Installed' : 'Replaced'}: ${target}`);
  console.log(
    'New Claude Code sessions will pick it up. Try: "hand this session off to a teammate".',
  );
}

export function skillPrintCommand(): void {
  process.stdout.write(SKILL_CONTENT);
}
