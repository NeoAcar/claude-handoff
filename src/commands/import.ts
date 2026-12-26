/**
 * claude-handoff import — Neo's command.
 *
 * Reads session bundles from .claude-shared/sessions/<sessionId>/ and
 * reconstructs them under ~/.claude/projects/<local-store>/, translating
 * portable placeholders back into Neo's real paths.
 *
 * Bundle layout (written by v0.2.0+ export):
 *   .claude-shared/sessions/<sid>/
 *     main.jsonl            → <localStore>/<sid>.jsonl
 *     metadata.json         → (not copied — consumed by this command)
 *     subagents/<x>.jsonl   → <localStore>/<sid>/subagents/<x>.jsonl
 *     subagents/<x>.meta.json → same
 *     remote-agents/<x>.jsonl → same
 *     session-memory/<x>.md → same
 *     tool-results/<x>      → same
 *
 * Legacy v0.1.0 flat layout is auto-migrated on manifest read; main
 * transcripts that sit flat under .claude-shared/sessions/ are still
 * reconstructed correctly.
 */

import { access, copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { portableToLocal, deepRewrite } from '../core/paths.js';
import { getMemoryDir, getOrComputeStoreDir } from '../core/store.js';
import { isSafeRelativePath } from '../core/archive.js';
import { hasCommit } from '../core/git.js';
import { describeImportedPatch, importedPatchPath, PATCH_FILE } from '../core/codePatch.js';
import { receiverWarnings } from '../core/handoffContext.js';
import {
  listSessionFiles,
  extractSessionMeta,
  matchesSessionSelector,
  sessionTitle,
  transformSession,
} from '../core/session.js';
import type { SessionRecord } from '../core/session.js';
import { readManifest } from '../core/manifest.js';
import {
  effectiveMtimeMs,
  importStateKey,
  readImportState,
  writeImportState,
} from '../core/importState.js';
import {
  findCodexRollout,
  getCodexHome,
  getCodexSessionsDir,
  rolloutDestination,
} from '../core/codexStore.js';
import type { BundleArtifact, ManifestEntry } from '../core/manifest.js';

export interface ImportOptions {
  dryRun: boolean;
  session?: string;
  all: boolean;
  overwrite: boolean;
  /** Read bundles from here instead of `<project>/.claude-shared`. Used by archive import. */
  sharedDir?: string;
}

/** Session IDs are UUIDs in practice; allow any single safe path component. */
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export async function importCommand(projectRoot: string, options: ImportOptions): Promise<void> {
  const localHome = os.homedir();
  // Find the existing store dir; if nothing matches, compute a target from
  // the canonicalized project root. This covers Neo's first import on this
  // machine when the slug dir doesn't exist yet.
  const slugDir = await getOrComputeStoreDir(projectRoot);
  const sharedDir = options.sharedDir ?? path.join(projectRoot, '.claude-shared');
  const sessionsDir = path.join(sharedDir, 'sessions');

  // Read the manifest; readManifest auto-migrates v0.1.0 → v0.2.0 so we
  // can treat every entry as if it has a bundle + artifacts list.
  const manifest = await readManifest(sharedDir);

  // Build the list of sessions to import.
  let entries: ManifestEntry[];
  if (manifest && manifest.sessions.length > 0) {
    entries = manifest.sessions;
  } else {
    // Fallback: no manifest (or empty). Treat every top-level .jsonl under
    // .claude-shared/sessions/ as a flat legacy import.
    entries = await synthesizeEntriesFromDir(sessionsDir);
  }

  if (entries.length === 0) {
    if (options.sharedDir !== undefined) {
      console.log('The archive contains no sessions.');
    } else {
      console.log('No shared sessions found in .claude-shared/sessions/');
      console.log('Has someone run `claude-handoff export` and committed the result?');
    }
    return;
  }

  // Apply --session filter (sessionId prefix or title substring).
  if (options.session) {
    entries = entries.filter((e) => matchesSessionSelector(options.session!, e.sessionId, e.title));
    if (entries.length === 0) {
      throw new Error(`No session matching "${options.session}" found.`);
    }
  }

  // The manifest was written on another machine and may arrive in a file
  // from anyone. Its session IDs and paths become filesystem paths under
  // ~/.claude, so nothing proceeds unless every one of them stays put.
  const codexPaths = new Map<string, string>();
  for (const entry of entries) {
    if (entry.tool === 'codex') {
      codexPaths.set(
        entry.sessionId,
        (await findCodexRollout(entry.sessionId)) ??
          rolloutDestination(entry.rolloutName ?? '', entry.sessionId),
      );
    }
    if (!SAFE_SESSION_ID.test(entry.sessionId)) {
      throw new Error(
        `Refusing to import: ${JSON.stringify(entry.sessionId)} is not a valid session ID.`,
      );
    }
    for (const artifact of entry.artifacts) {
      if (!isSafeRelativePath(artifact.bundlePath)) {
        throw new Error(
          `Refusing to import ${entry.sessionId}: unsafe path ${JSON.stringify(artifact.bundlePath)} in the manifest.`,
        );
      }
    }
  }
  for (const file of manifest?.memory?.files ?? []) {
    if (!isSafeRelativePath(file.bundlePath)) {
      throw new Error(
        `Refusing to import memory: unsafe path ${JSON.stringify(file.bundlePath)} in the manifest.`,
      );
    }
  }

  // Dry-run mode
  if (options.dryRun) {
    const targets = [
      ...(entries.some((e) => e.tool === undefined) ? [slugDir] : []),
      ...(codexPaths.size > 0 ? [getCodexSessionsDir()] : []),
    ];
    console.log(`Would import ${entries.length} session(s) into:\n  ${targets.join('\n  ')}\n`);
    for (const e of entries) {
      const sidecars = e.artifacts.filter((a) => a.kind !== 'transcript').length;
      const title = e.title ?? '(untitled)';
      const sidecarNote = sidecars > 0 ? ` + ${sidecars} sidecar(s)` : '';
      console.log(`  ${e.sessionId} — ${title}${sidecarNote}`);
    }
    console.log('\nRun without --dry-run to import.');
    return;
  }

  if (codexPaths.size < entries.length) await mkdir(slugDir, { recursive: true });
  const importState = await readImportState();
  let importStateChanged = false;

  // Conflict policy: skip a session if its main transcript already exists
  // locally, unless --overwrite is set. `--force`-style merge is future work.
  let importedCount = 0;
  const importedIds: string[] = [];
  const importedCodexIds: string[] = [];
  let skippedCount = 0;
  let overwrittenCount = 0;

  // Pass the destination store dir into the rewriter so any
  // {{CLAUDE_STORE}} placeholders in the exported JSONL land on Neo's
  // local Claude store path rather than Alice's.
  const rewriteForClaude = (s: string) => portableToLocal(s, projectRoot, localHome, slugDir);
  const rewriteForCodex = (s: string) =>
    portableToLocal(s, projectRoot, localHome, undefined, getCodexHome());

  for (const entry of entries) {
    const sessionId = entry.sessionId;
    const isCodex = entry.tool === 'codex';
    const rewriteString = isCodex ? rewriteForCodex : rewriteForClaude;
    // What is there now; a Codex session may have been compressed since.
    const existingPath = codexPaths.get(sessionId) ?? path.join(slugDir, `${sessionId}.jsonl`);
    const localMainPath = existingPath.replace(/\.zst$/, '');

    // Iteration-aware conflict handling. When both sides know the
    // session's source mtime (via entry.sourceMtimeMs, introduced in
    // 0.2.0), we can distinguish in-sync from catch-up from
    // local-ahead without making the user reason about it:
    //
    //   local missing           → import (fresh case, same as before)
    //   local.mtime == bundle   → in sync, skip (nothing to catch up)
    //   local.mtime  < bundle   → bundle is ahead, auto-catch-up
    //   local.mtime  > bundle   → local is ahead (user worked after
    //                              previous import), skip unless
    //                              --overwrite, warn that local
    //                              changes would be lost
    //
    // Legacy entries (no sourceMtimeMs) fall back to the previous
    // "skip unless --overwrite" rule so older bundles still import.
    const mainExists = await pathExists(existingPath);
    let overwritingThisEntry = false;
    if (mainExists) {
      if (entry.sourceMtimeMs === undefined) {
        // Legacy entry — can't compare mtimes. Old rule.
        if (!options.overwrite) {
          console.log(
            `  Skipping ${sessionId} (legacy entry, already exists locally — rerun with --overwrite to replace)`,
          );
          skippedCount++;
          continue;
        }
        overwritingThisEntry = true;
      } else {
        const localStat = await stat(existingPath);
        // A transcript this tool imported and nothing has touched since
        // counts as the source mtime it was imported from.
        const localMs = effectiveMtimeMs(importState, localMainPath, localStat.mtimeMs);
        const bundleMs = entry.sourceMtimeMs;
        if (localMs === bundleMs) {
          console.log(`  Skipping ${sessionId} (in sync with bundle)`);
          skippedCount++;
          continue;
        }
        if (localMs > bundleMs && !options.overwrite) {
          console.log(
            `  Skipping ${sessionId} (local copy has unshared work — rerun with --overwrite to discard it and take the bundle)`,
          );
          skippedCount++;
          continue;
        }
        if (localMs > bundleMs && options.overwrite) {
          overwritingThisEntry = true;
        }
        // localMs < bundleMs: catch-up, proceed without --overwrite
      }
    }
    if (overwritingThisEntry) {
      overwrittenCount++;
    }

    // Resolve the per-artifact source base on the shared side. v1-migrated
    // entries have `legacyExportedFilename` set and sit flat under
    // sessionsDir; v2 bundles live under sessionsDir/<sessionId>/.
    const isLegacy = Boolean(entry.legacyExportedFilename);
    const sourceBase = isLegacy ? sessionsDir : path.join(sessionsDir, sessionId);

    let importedArtifacts = 0;
    let sidecarCount = 0;
    for (const artifact of entry.artifacts) {
      if (isCodex && artifact.kind !== 'transcript') continue;
      const src = path.join(sourceBase, artifact.bundlePath);
      if (!(await pathExists(src))) {
        console.warn(
          `  Warning: skipping missing artifact ${artifact.bundlePath} for ${sessionId}`,
        );
        continue;
      }

      const dst = isCodex ? localMainPath : importDestination(slugDir, sessionId, artifact);
      await mkdir(path.dirname(dst), { recursive: true });

      // Tool results are opaque text whatever their extension — never
      // parse or reformat them.
      const isOpaqueText = artifact.kind === 'tool-result';
      if (!isOpaqueText && src.endsWith('.jsonl')) {
        await transformSession(src, dst, (record) => {
          return deepRewrite(record, rewriteString) as SessionRecord;
        });
      } else if (!isOpaqueText && src.endsWith('.json')) {
        const raw = await readFile(src, 'utf-8');
        const parsed = JSON.parse(raw) as unknown;
        const rewritten = deepRewrite(parsed, rewriteString);
        await writeFile(dst, JSON.stringify(rewritten, null, 2) + '\n', 'utf-8');
      } else {
        const content = await readFile(src, 'utf-8');
        await writeFile(dst, rewriteString(content), 'utf-8');
      }

      // The compressed copy is the version this one replaces.
      if (isCodex && existingPath !== localMainPath) await rm(existingPath, { force: true });

      importedArtifacts++;
      if (artifact.kind !== 'transcript') sidecarCount++;
    }

    // Remember which source mtime this file stands for, so the next
    // export or import sees it as in sync rather than as local work.
    // The file itself keeps the time it was written: setting it back to
    // the sender's mtime made Claude Code's cleanupPeriodDays sweep
    // delete sessions last touched more than a month ago.
    if (entry.sourceMtimeMs !== undefined && (await pathExists(localMainPath))) {
      importState[importStateKey(localMainPath)] = {
        localMtimeMs: (await stat(localMainPath)).mtimeMs,
        sourceMtimeMs: entry.sourceMtimeMs,
      };
      importStateChanged = true;
    }

    const title = rewriteString(entry.title ?? '(untitled)');
    const sidecarNote = sidecarCount > 0 ? ` + ${sidecarCount} sidecar(s)` : '';
    console.log(
      `  Imported: ${isCodex ? 'Codex session ' : ''}${sessionId}${isCodex ? '' : '.jsonl'} — ${title} (${importedArtifacts} artifact(s)${sidecarNote})`,
    );
    const transcript = entry.artifacts.find((a) => a.kind === 'transcript');
    // Keep the sender's uncommitted code outside the checkout and say how
    // to apply it. Changing the receiver's files is theirs to do.
    const patchSource = path.join(sourceBase, PATCH_FILE);
    const hasPatch = entry.code !== undefined && (await pathExists(patchSource));
    const warnings = receiverWarnings({
      context: entry.context,
      code: hasPatch ? entry.code : undefined,
      receiverHasCommit: entry.context?.commit
        ? await hasCommit(projectRoot, entry.context.commit)
        : undefined,
      // Most of a Codex rollout is UI events, so its size says nothing about the cost of resuming.
      transcriptBytes: isCodex ? undefined : transcript?.bytes,
      resumeBytes: transcript?.resumeBytes,
    });
    for (const warning of warnings) console.log(`    ! ${warning}`);
    const patchPath = importedPatchPath(sessionId);
    if (hasPatch) {
      await mkdir(path.dirname(patchPath), { recursive: true, mode: 0o700 });
      await copyFile(patchSource, patchPath);
      const lines = await describeImportedPatch(projectRoot, patchPath);
      for (const line of lines) console.log(`    ${line}`);
    } else {
      await rm(patchPath, { force: true }); // from an earlier round
    }
    importedCount++;
    (isCodex ? importedCodexIds : importedIds).push(sessionId);
  }

  if (importStateChanged) await writeImportState(importState);

  console.log(`\nImported ${importedCount} session(s)`);
  if (overwrittenCount > 0) {
    console.log(`  ${overwrittenCount} local session(s) replaced via --overwrite`);
  }
  if (skippedCount > 0) {
    console.log(
      `Skipped ${skippedCount} (already existed locally — rerun with --overwrite to replace)`,
    );
  }

  // --- Memory import ---
  if (manifest?.memory && manifest.memory.files.length > 0) {
    const memDest = await getMemoryDir(projectRoot);
    await mkdir(memDest, { recursive: true });
    let memImported = 0;
    let memSkipped = 0;
    for (const artifact of manifest.memory.files) {
      const src = path.join(sharedDir, 'memory', artifact.bundlePath);
      if (!(await pathExists(src))) continue;
      const dst = path.join(memDest, artifact.bundlePath);
      const exists = await pathExists(dst);
      if (exists && !options.overwrite) {
        memSkipped++;
        continue;
      }
      await mkdir(path.dirname(dst), { recursive: true });
      const content = await readFile(src, 'utf-8');
      await writeFile(dst, rewriteForClaude(content), 'utf-8');
      memImported++;
    }
    console.log(`Imported ${memImported} memory file(s) into ${memDest}`);
    if (memSkipped > 0) {
      console.log(
        `  ${memSkipped} memory file(s) skipped (existed locally — use --overwrite to replace)`,
      );
    }
    console.log(
      '  (MEMORY.md is LLM-regenerated; it was not bundled. Claude Code will rebuild it on next use.)',
    );
  }

  if (importedIds.length > 0) {
    console.log('Resume one with:');
    for (const id of importedIds.slice(0, 3)) {
      console.log(`  claude --resume ${id} --allow-account-switch`);
    }
    if (importedIds.length > 3) console.log('  (or pick from /resume in Claude Code)');
    // The bundle carries no account ID, so Claude Code treats every
    // imported session as started under another account.
    console.log(
      'Recent Claude Code versions resume a session started under another account only with ' +
        '--allow-account-switch; without it they offer a copy with a new ID. ' +
        "Older versions don't know the flag: leave it off there.",
    );
  }
  if (importedCodexIds.length > 0) {
    console.log('Resume in Codex with:');
    for (const id of importedCodexIds.slice(0, 3)) console.log(`  codex resume ${id}`);
    if (importedCodexIds.length > 3) console.log('  (or pick from `codex resume`)');
  }
}

/**
 * Map a bundle artifact to its absolute destination under the local
 * Claude store. The main transcript lives at <store>/<sid>.jsonl; every
 * sidecar preserves its original relative path under <store>/<sid>/.
 */
function importDestination(slugDir: string, sessionId: string, artifact: BundleArtifact): string {
  if (artifact.kind === 'transcript') {
    return path.join(slugDir, `${sessionId}.jsonl`);
  }
  // bundlePath for v2 sidecars == originalRelativePath (e.g. "subagents/foo.jsonl").
  // For v1-migrated transcripts we'd never reach this branch.
  return path.join(slugDir, sessionId, artifact.bundlePath);
}

/**
 * No manifest was found — synthesize minimal entries from whatever
 * top-level `.jsonl` files sit under .claude-shared/sessions/. Treats
 * each as a legacy flat transcript with no sidecars.
 */
async function synthesizeEntriesFromDir(sessionsDir: string): Promise<ManifestEntry[]> {
  const files = await listSessionFiles(sessionsDir);
  const entries: ManifestEntry[] = [];
  for (const file of files) {
    let sessionId: string;
    let title: string | undefined;
    try {
      const meta = await extractSessionMeta(file);
      sessionId = meta.sessionId;
      title = sessionTitle(meta);
    } catch {
      // File without a sessionId — skip it rather than corrupt the store.
      continue;
    }
    entries.push({
      sessionId,
      author: 'unknown',
      exportedAt: 'unknown',
      title,
      totalRedactionHits: 0,
      totalMalformed: 0,
      totalRecovered: 0,
      totalSkipped: 0,
      legacyExportedFilename: path.basename(file),
      artifacts: [
        {
          kind: 'transcript',
          bundlePath: path.basename(file),
          originalRelativePath: '',
        },
      ],
    });
  }
  return entries;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}
