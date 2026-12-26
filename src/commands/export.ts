/**
 * claude-handoff export — Alice's command.
 *
 * Packages each local session as a bundle directory under
 * .claude-shared/sessions/<sessionId>/, containing:
 *   main.jsonl            — streamed + transformed main transcript
 *   metadata.json         — author, exportedAt, title, timestamps
 *   subagents/*.jsonl     — per-subagent transcripts (if any)
 *   subagents/*.meta.json — per-subagent metadata sidecars (if any)
 *   remote-agents/*.jsonl — per-remote-agent transcripts (if any)
 *   session-memory/*      — session-memory markdown (if any)
 *   tool-results/*        — persisted large tool outputs (if any)
 *
 * Every artifact runs through the same path-rewrite + redaction
 * pipeline as the main transcript, adapted to the artifact type
 * (streaming for JSONL, buffered for JSON/markdown).
 */

import { mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { localToPortable, deepRewrite } from '../core/paths.js';
import { findExistingMemoryDir, findProjectStoreDir, listMemoryFiles } from '../core/store.js';
import { getCodexHome, rolloutBaseName } from '../core/codexStore.js';
import { claudeTool, codexTool } from '../core/sessionTool.js';
import type { ToolId } from '../core/sessionTool.js';
import {
  learnSecretsFromFile,
  fullSessionTitle,
  sessionTitle,
  matchesSessionSelector,
  transformSession,
} from '../core/session.js';
import { truncateTitle } from '../core/title.js';
import type { SessionMeta, SessionRecord } from '../core/session.js';
import { identityRedactionPatterns } from '../core/sanitizeRecord.js';
import {
  deepRedact,
  learnedRedactionPatterns,
  parseCustomPatterns,
  redactText,
} from '../core/redactor.js';
import { collectEnvSecrets, envRedactionPatterns } from '../core/envSecrets.js';
import { readGitState } from '../core/git.js';
import { buildCodePatch, PATCH_FILE } from '../core/codePatch.js';
import type { CodePatchSummary } from '../core/codePatch.js';
import { buildHandoffContext, notCarried, renderHandoffMarkdown } from '../core/handoffContext.js';
import { ensureLocalDirIgnored, ensureSharedReadme } from './init.js';
import { humanAge } from './status.js';
import type { RedactionHit, RedactionPattern } from '../core/redactor.js';
import { readManifest, writeManifest, createEmptyManifest } from '../core/manifest.js';
import { effectiveMtimeMs, readImportState } from '../core/importState.js';
import type { BundleArtifact, ManifestEntry, MemoryArtifact } from '../core/manifest.js';
import { isOlderVersion, REFRESH_BUNDLES_BEFORE, TOOL_VERSION } from '../core/version.js';

export interface ExportOptions {
  /** Whose sessions to export. Default: Claude Code. */
  tool?: ToolId;
  dryRun: boolean;
  noRedact: boolean;
  iKnowWhatImDoing: boolean;
  author?: string;
  session?: string;
  last?: number;
  since?: string;
  /**
   * Strip `thinking` content blocks that carry a `signature` field.
   * Default true — an unstripped signature is tied to the origin API
   * key + model and causes a 400 on the next API turn after resume.
   * Turn off when the recipient shares your API key/model and wants
   * full thinking context preserved.
   */
  keepSignatures?: boolean;
  /**
   * Export the project's auto-memory (`~/.claude/projects/<key>/memory/`)
   * alongside sessions. On by default since 0.4.0: what Claude learned
   * about the project is part of the context a handoff should carry.
   * Memory files can hold personal notes, so export lists every file it
   * sends, and `--no-memory` leaves them out.
   */
  includeMemory?: boolean;
  /**
   * Carry the uncommitted changes to files the session edited, as a git
   * patch. On by default; `--no-code` leaves them out.
   */
  includeCode?: boolean;
  /**
   * Override the fork-detection refusal: export even when the local
   * session has fewer records than the shared bundle (which normally
   * means a teammate shared newer work we haven't imported).
   * Rarely needed — primarily an escape hatch for truly broken states.
   */
  force?: boolean;
  /**
   * Scrub the values found in the project's `.env` files and in
   * secret-named environment variables. On by default; has no effect
   * with `noRedact`.
   */
  envScan?: boolean;
  /**
   * Write the bundle tree here instead of `<project>/.claude-shared`.
   * Used by archive export, which stages the tree and packs it.
   */
  sharedDir?: string;
  /** Export every session of the project. Only meaningful with `requireSelection`. */
  all?: boolean;
  /**
   * CLI behaviour: with nothing chosen (`session`, `last`, `since`,
   * `all`), list the sessions and stop instead of exporting them all.
   * Off for programmatic callers, where no filter means everything.
   */
  requireSelection?: boolean;
  /**
   * Ask the user which sessions to export when nothing was chosen.
   * Receives one label per session (newest first) and resolves to the
   * chosen indexes, or null to cancel. Without it, a bare export just
   * lists the sessions.
   */
  pick?: (labels: string[]) => Promise<number[] | null>;
}

interface ExportResult {
  exported: ManifestEntry[];
  totalRedactionHits: number;
  allHits: RedactionHit[];
  totalMalformed: number;
  totalRecovered: number;
  totalSkipped: number;
}

/** Runs the export and resolves to the number of sessions written. */
export async function exportCommand(projectRoot: string, options: ExportOptions): Promise<number> {
  // Safety check for --no-redact
  if (options.noRedact && !options.iKnowWhatImDoing) {
    throw new Error(
      '--no-redact requires --i-know-what-im-doing flag. ' +
        'Exporting without redaction may expose secrets.',
    );
  }

  const localHome = os.homedir();
  const tool = options.tool === 'codex' ? codexTool : claudeTool;
  const storeDir = tool.id === 'claude' ? await findProjectStoreDir(projectRoot) : null;
  const sharedDir = options.sharedDir ?? path.join(projectRoot, '.claude-shared');
  const staged = options.sharedDir !== undefined;
  const sessionsDir = path.join(sharedDir, 'sessions');
  const localDir = path.join(projectRoot, '.claude-handoff');
  const includeMemory = tool.id === 'claude' && (options.includeMemory ?? true);
  const includeCode = options.includeCode ?? true;

  // Find session files
  let sessionFiles = await tool.listSessions(projectRoot);
  if (sessionFiles.length === 0) {
    console.log(`No ${tool.name} sessions found for this project.`);
    console.log(`Looked in: ${await tool.describeStore(projectRoot)}`);
    for (const { note } of await tool.leftOut(projectRoot)) console.log(`  ${note}`);
    if (tool.id === 'claude') await hintCodexSessions(projectRoot);
    return 0;
  }

  // One metadata pass over every local session, before filtering.
  // Besides titles and counts it yields the account identity (email,
  // org UUID) recorded in any of them, which is scrubbed from every
  // exported file — including sessions and memory files that don't
  // carry the identity record themselves.
  const metaByFile = new Map<string, SessionMeta>();
  const identityPatterns: RedactionPattern[] = [];
  for (const f of sessionFiles) {
    const meta = await tool.extractMeta(f, { learnSecrets: !options.noRedact });
    metaByFile.set(f, meta);
    for (const pattern of identityRedactionPatterns(meta.identity)) {
      if (!identityPatterns.some((p) => p.regex.source === pattern.regex.source)) {
        identityPatterns.push(pattern);
      }
    }
  }

  // Secrets recognised by their label in one place (`API_KEY=…`) are
  // scrubbed everywhere else too, where the label is missing.
  // Sidecars (subagent transcripts, tool output) are learned from too: a
  // value labelled only there may be repeated bare anywhere.
  const learned = [...metaByFile.values()].flatMap((m) => m.learnedSecrets ?? []);
  if (!options.noRedact) {
    for (const f of metaByFile.keys()) {
      for (const sidecar of await tool.sidecars(f)) {
        learned.push(...(await learnSecretsFromFile(sidecar.sourcePath)));
      }
    }
  }
  const learnedPatterns = learnedRedactionPatterns(learned);

  // Apply filters
  if (options.session) {
    sessionFiles = sessionFiles.filter((f) =>
      matchesSessionSelector(
        options.session!,
        tool.id === 'claude' ? path.basename(f, '.jsonl') : metaByFile.get(f)!.sessionId,
        sessionTitle(metaByFile.get(f)!),
      ),
    );
    if (sessionFiles.length === 0) {
      const leftOut = (await tool.leftOut(projectRoot)).find((l) =>
        l.id.startsWith(options.session!),
      );
      throw new Error(leftOut?.note ?? `No session matching "${options.session}" found.`);
    }
  }

  if (options.since) {
    const sinceMs = Date.parse(options.since);
    if (Number.isNaN(sinceMs)) {
      throw new Error(
        `Invalid --since value: "${options.since}". Use ISO date (e.g., 2026-04-01 or 2026-04-01T12:00:00Z).`,
      );
    }
    const filtered: string[] = [];
    for (const f of sessionFiles) {
      const meta = metaByFile.get(f)!;
      const firstMs = meta.firstTimestamp ? Date.parse(meta.firstTimestamp) : NaN;
      if (!Number.isNaN(firstMs) && firstMs >= sinceMs) {
        filtered.push(f);
      }
    }
    sessionFiles = filtered;
    if (sessionFiles.length === 0) {
      console.log(`No sessions modified since ${options.since}.`);
      return 0;
    }
  }

  if (options.last) {
    sessionFiles = sessionFiles.slice(0, options.last);
  }

  // Everything was asked for, or is about to be listed: say what can't come.
  if (!options.session && !options.last && !options.since) {
    for (const { note } of await tool.leftOut(projectRoot)) console.log(`Left out: ${note}`);
  }

  // Get author name
  const author = options.author ?? (await getGitUserName()) ?? os.userInfo().username;

  // Pass the resolved store dir into the rewriter so session JSONL
  // references that point into ~/.claude/projects/<key>/... (memory
  // files, subagent sidecars, `writtenPaths` entries) survive the
  // Alice→Neo key change by round-tripping through {{CLAUDE_STORE}}.
  const codexHome = tool.id === 'codex' ? getCodexHome() : undefined;
  const rewriteString = (s: string) =>
    localToPortable(s, projectRoot, localHome, storeDir ?? undefined, codexHome);

  // Secret values this machine already knows: the project's .env files
  // and secret-named environment variables. Matched literally, so they
  // are caught whatever they look like.
  let envPatterns: RedactionPattern[] = [];
  let envNote = '';
  if (!options.noRedact && options.envScan !== false) {
    const collected = await collectEnvSecrets(projectRoot);
    envPatterns = envRedactionPatterns(collected.secrets);
    if (collected.secrets.length > 0) {
      const keys = [...new Set(collected.secrets.map((s) => s.key))];
      const shown =
        keys.slice(0, 8).join(', ') + (keys.length > 8 ? `, +${keys.length - 8} more` : '');
      const sources = [...collected.files, 'the environment'].join(', ');
      envNote = `Known secret values to scrub: ${collected.secrets.length} (${shown}) from ${sources}`;
    }
  }

  // Nothing chosen on the command line: show what there is and stop. A
  // bare `export` used to write every session of the project.
  const nothingChosen =
    options.requireSelection === true &&
    !options.all &&
    options.session === undefined &&
    options.last === undefined &&
    options.since === undefined;

  // One display row per session: the title as the receiver will see it
  // (rewritten and redacted, minus the .claude-handoff-ignore patterns,
  // which load later), then size hints.
  const describe = async (f: string): Promise<{ title: string; detail: string }> => {
    const meta = metaByFile.get(f)!;
    let title = rewriteString(fullSessionTitle(meta) ?? '(untitled)');
    if (!options.noRedact) {
      title = redactText(title, [...envPatterns, ...learnedPatterns, ...identityPatterns]).text;
    }
    const sidecars = await tool.sidecars(f);
    const sidecarNote = sidecars.length > 0 ? ` + ${sidecars.length} sidecar(s)` : '';
    // Sessions that continue one another after a compaction share a title;
    // the age, the ID and this note tell them apart.
    const continued = meta.continuesEarlier ? ', continues an earlier session' : '';
    const age = humanAge((await stat(f)).mtimeMs);
    return {
      title: truncateTitle(title),
      detail: `${meta.recordCount} records${sidecarNote}, ${age}${continued}`,
    };
  };

  const meta8 = (f: string): string => metaByFile.get(f)!.sessionId.slice(0, 8);

  // Nothing chosen, on a terminal: let the user pick, like `claude --resume`.
  if (nothingChosen && !options.dryRun && options.pick) {
    const labels: string[] = [];
    for (const f of sessionFiles) {
      const { title, detail } = await describe(f);
      labels.push(`${title}  (${meta8(f)}, ${detail})`);
    }
    const chosen = await options.pick(labels);
    if (chosen === null || chosen.length === 0) {
      console.log('Nothing exported.');
      return 0;
    }
    sessionFiles = chosen.map((i) => sessionFiles[i]);
  } else if (options.dryRun || nothingChosen) {
    // Preview mode
    console.log(
      nothingChosen
        ? `${sessionFiles.length} session(s) in this project, newest first:\n`
        : `Would export ${sessionFiles.length} session(s) as "${author}":\n`,
    );
    for (const f of sessionFiles) {
      const { title, detail } = await describe(f);
      console.log(
        `  ${tool.id === 'claude' ? path.basename(f) : metaByFile.get(f)!.sessionId} — ${title} (${detail})`,
      );
    }
    if (!nothingChosen && includeMemory) {
      const memoryFiles = await listMemoryFiles(projectRoot);
      if (memoryFiles.length > 0) {
        console.log(
          `\nMemory files that go with them (--no-memory to leave them out):\n` +
            memoryFiles.map((m) => `  ${m.relativePath}`).join('\n'),
        );
      }
    }
    if (!nothingChosen && includeCode) {
      const git = await readGitState(projectRoot);
      const files = new Set(
        sessionFiles.flatMap(
          (f) => buildHandoffContext(metaByFile.get(f)!.activity, git, (t) => t).uncommittedEdits,
        ),
      );
      if (files.size > 0) {
        console.log(
          `\nUncommitted code that goes with them (--no-code to leave it out; files that ` +
            `look like they hold a secret stay behind):\n` +
            [...files].map((file) => `  ${file}`).join('\n'),
        );
      }
    }
    if (envNote) console.log(`\n${envNote}`);
    if (nothingChosen) {
      console.log('\nNothing written. Choose what to export:');
      console.log('  claude-handoff export "<words from the title>"');
      console.log('  claude-handoff export -n 1      # the most recent session');
      console.log('  claude-handoff export --all');
      if (tool.id === 'codex') console.log('  (with --codex, like this one)');
      else await hintCodexSessions(projectRoot);
    } else {
      console.log('\nRun without --dry-run to export.');
    }
    return 0;
  }

  // Ensure output directories exist
  await mkdir(sessionsDir, { recursive: true });
  // First-run setup, so there is no separate init step: keep the local
  // redaction log out of git, and explain the shared folder to whoever
  // finds it in the repo.
  for (const change of await ensureLocalDirIgnored(projectRoot)) console.log(change);
  if (!staged) await ensureSharedReadme(sharedDir);

  // Load user-supplied redaction patterns from .claude-handoff-ignore, if any.
  // The file lives in the project root (not in .claude-handoff/) so a team can
  // optionally commit it; format is one regex per line, # for comments.
  const customPatterns = await loadCustomPatterns(projectRoot);
  if (customPatterns.length > 0) {
    console.log(
      `Loaded ${customPatterns.length} custom redaction pattern(s) from .claude-handoff-ignore`,
    );
  }

  if (envNote) console.log(envNote);

  // The sender's repository state, read once: what the receiver will
  // need to have for the conversation to match their code.
  const gitState = await readGitState(projectRoot);

  // Read or create manifest. readManifest auto-migrates v1 → v2 on load
  // so older .claude-shared/ folders keep working.
  let manifest = await readManifest(sharedDir);
  if (!manifest) {
    manifest = createEmptyManifest(TOOL_VERSION);
  }

  const result: ExportResult = {
    exported: [],
    totalRedactionHits: 0,
    allHits: [],
    totalMalformed: 0,
    totalRecovered: 0,
    totalSkipped: 0,
  };

  const importState = await readImportState();

  for (const sessionFile of sessionFiles) {
    const meta = metaByFile.get(sessionFile)!;
    const sessionId = meta.sessionId;
    const sourceStat = await stat(sessionFile);
    // An imported transcript nothing has touched since counts as the
    // sender's mtime, so re-exporting it is a no-op.
    const sourceMtimeMs = effectiveMtimeMs(importState, sessionFile, sourceStat.mtimeMs);
    const sourceRecordCount = meta.recordCount;

    // Iteration-aware conflict handling. If we've already exported
    // this session ID, decide based on whether the local source has
    // changed since the bundle was captured:
    //
    //   no existing entry             → normal new export
    //   entry without sourceMtimeMs   → legacy (pre-0.2.0) entry,
    //                                    treat as "needs refresh" so
    //                                    the format auto-upgrades
    //   entry, mtime + count match    → truly unchanged, skip — unless
    //                                    the bundle predates
    //                                    REFRESH_BUNDLES_BEFORE, then
    //                                    rewrite it with current rules
    //   entry, local count < bundle   → fork suspicion, refuse unless
    //                                    --force (teammate's work
    //                                    would be overwritten)
    //   otherwise                     → local has new turns, re-export
    //                                    and archive the old round
    //                                    into previousExports
    let previousExportsForEntry: Array<{ author: string; exportedAt: string }> | undefined;
    const existingIndex = manifest.sessions.findIndex((s) => s.sessionId === sessionId);
    if (existingIndex >= 0) {
      const existing = manifest.sessions[existingIndex];
      const knownMtime = existing.sourceMtimeMs;
      const knownCount = existing.sourceRecordCount;
      if (knownMtime !== undefined && knownCount !== undefined) {
        if (knownMtime === sourceMtimeMs && knownCount === sourceRecordCount) {
          if (!isOlderVersion(existing.exportedWith, REFRESH_BUNDLES_BEFORE)) {
            console.log(`  Skipping ${sessionId} (no changes since last export)`);
            continue;
          }
          console.log(`  Refreshing ${sessionId} (bundle written by an older claude-handoff)`);
        }
        if (sourceRecordCount < knownCount && !options.force) {
          console.warn(
            `  Refusing to export ${sessionId}: local has ${sourceRecordCount} records, ` +
              `bundle was made from ${knownCount}. ` +
              `This usually means a teammate already shared newer work. ` +
              `Run \`claude-handoff import\` first, or pass --force to overwrite.`,
          );
          continue;
        }
      }
      // Re-export path: archive the current round and drop the stale entry.
      previousExportsForEntry = [
        ...(existing.previousExports ?? []),
        { author: existing.author, exportedAt: existing.exportedAt },
      ];
      manifest.sessions.splice(existingIndex, 1);
    }

    const bundleDir = path.join(sessionsDir, sessionId);
    // Wipe any stale bundle contents so sidecars the user removed
    // locally don't linger, and so v1-migrated flat files next to the
    // bundle don't confuse import.
    await rm(bundleDir, { recursive: true, force: true });
    await mkdir(bundleDir, { recursive: true });

    const sessionHits: RedactionHit[] = [];
    const artifacts: BundleArtifact[] = [];

    // Known env values, user patterns from .claude-handoff-ignore, and
    // the account identity learned from the local sessions.
    const sessionPatterns = [
      ...envPatterns,
      ...customPatterns,
      ...learnedPatterns,
      ...identityPatterns,
    ];

    // --- Main transcript ---
    const mainBundlePath = 'main.jsonl';
    const mainDest = path.join(bundleDir, mainBundlePath);
    const sanitizeMain = tool.sanitizer(options.keepSignatures === true);
    const mainTransform = await transformSession(sessionFile, mainDest, (record) => {
      const sanitized = sanitizeMain(record);
      if (sanitized === null) return null;
      let rewritten = deepRewrite(sanitized, rewriteString) as SessionRecord;
      if (!options.noRedact) {
        const { value, hits } = deepRedact(rewritten, sessionPatterns);
        rewritten = value as SessionRecord;
        sessionHits.push(...hits);
      }
      return rewritten;
    });

    const mainSize = await fileSize(mainDest);
    const mainRedactionHitsBefore = 0; // tracked via sessionHits above
    artifacts.push({
      kind: 'transcript',
      bundlePath: mainBundlePath,
      originalRelativePath: '',
      recordCount: mainTransform.count,
      redactionHits: sessionHits.length - mainRedactionHitsBefore,
      bytes: mainSize,
      ...(tool.id === 'claude' ? { resumeBytes: mainTransform.resumeBytes } : {}),
    });
    result.totalMalformed += mainTransform.stats.malformedLines;
    result.totalRecovered += mainTransform.stats.recoveredLines;
    result.totalSkipped += mainTransform.stats.skippedLines;

    // --- Sidecars (subagents, remote-agents, session-memory, tool-results) ---
    const sidecarSources = await tool.sidecars(sessionFile);
    for (const src of sidecarSources) {
      const bundlePath = src.relativePath;
      const dest = path.join(bundleDir, bundlePath);
      await mkdir(path.dirname(dest), { recursive: true });

      if (src.kind === 'tool-result') {
        // Opaque text the transcript points at by path. Binary output
        // can't be scanned for secrets, so it stays behind.
        if (!(await isTextFile(src.sourcePath))) {
          console.warn(`  Skipping non-text tool result ${bundlePath} for ${sessionId}`);
          continue;
        }
        const hitsBefore = sessionHits.length;
        await transformTextFile(src.sourcePath, dest, {
          rewriteString,
          redact: !options.noRedact,
          customPatterns: sessionPatterns,
          onHits: (hits) => sessionHits.push(...hits),
        });
        artifacts.push({
          kind: 'tool-result',
          bundlePath,
          originalRelativePath: src.relativePath,
          redactionHits: sessionHits.length - hitsBefore,
          bytes: await fileSize(dest),
        });
      } else if (bundlePath.endsWith('.jsonl')) {
        const hitsBefore = sessionHits.length;
        const sanitizeSide = tool.sanitizer(options.keepSignatures === true);
        const sideTransform = await transformSession(src.sourcePath, dest, (record) => {
          const sanitized = sanitizeSide(record);
          if (sanitized === null) return null;
          let rewritten = deepRewrite(sanitized, rewriteString) as SessionRecord;
          if (!options.noRedact) {
            const { value, hits } = deepRedact(rewritten, sessionPatterns);
            rewritten = value as SessionRecord;
            sessionHits.push(...hits);
          }
          return rewritten;
        });
        artifacts.push({
          kind: src.kind === 'subagent' ? 'subagent' : 'remote-agent',
          bundlePath,
          originalRelativePath: src.relativePath,
          recordCount: sideTransform.count,
          redactionHits: sessionHits.length - hitsBefore,
          bytes: await fileSize(dest),
        });
        result.totalMalformed += sideTransform.stats.malformedLines;
        result.totalRecovered += sideTransform.stats.recoveredLines;
        result.totalSkipped += sideTransform.stats.skippedLines;
      } else if (bundlePath.endsWith('.json')) {
        const hitsBefore = sessionHits.length;
        await transformJsonFile(src.sourcePath, dest, {
          rewriteString,
          redact: !options.noRedact,
          customPatterns: sessionPatterns,
          onHits: (hits) => sessionHits.push(...hits),
        });
        artifacts.push({
          kind: 'subagent-meta',
          bundlePath,
          originalRelativePath: src.relativePath,
          redactionHits: sessionHits.length - hitsBefore,
          bytes: await fileSize(dest),
        });
      } else {
        // markdown or any other text file
        const hitsBefore = sessionHits.length;
        await transformTextFile(src.sourcePath, dest, {
          rewriteString,
          redact: !options.noRedact,
          customPatterns: sessionPatterns,
          onHits: (hits) => sessionHits.push(...hits),
        });
        artifacts.push({
          kind: 'session-memory',
          bundlePath,
          originalRelativePath: src.relativePath,
          redactionHits: sessionHits.length - hitsBefore,
          bytes: await fileSize(dest),
        });
      }
    }

    // --- Per-bundle metadata sidecar ---
    // The title is copied into metadata.json and the manifest, so it
    // gets the same rewrite + redaction as the transcript it came from.
    // Redact the whole title first and shorten it afterwards; the other
    // order can cut a token so that no pattern recognises what is left.
    let title = rewriteString(fullSessionTitle(meta) ?? '(untitled)');
    if (!options.noRedact) {
      const redactedTitle = redactText(title, sessionPatterns);
      title = redactedTitle.text;
      sessionHits.push(...redactedTitle.hits);
    }
    title = truncateTitle(title);
    const metadataPayload = {
      sessionId,
      author,
      exportedAt: new Date().toISOString(),
      title,
      firstTimestamp: meta.firstTimestamp,
      lastTimestamp: meta.lastTimestamp,
    };
    const metadataPath = path.join(bundleDir, 'metadata.json');
    await writeFile(metadataPath, JSON.stringify(metadataPayload, null, 2) + '\n', 'utf-8');

    // --- What the session did, and what the receiver may be missing ---
    const clean = (text: string) => {
      const rewritten = rewriteString(text);
      if (options.noRedact) return rewritten;
      const { text: redacted, hits } = redactText(rewritten, sessionPatterns);
      sessionHits.push(...hits);
      return redacted;
    };
    const context = buildHandoffContext(meta.activity, gitState, clean);
    let code: CodePatchSummary | undefined;
    if (includeCode && gitState && context.uncommittedEdits.length > 0) {
      const built = await buildCodePatch(
        gitState.root,
        context.uncommittedEdits,
        options.noRedact ? undefined : sessionPatterns,
      );
      code = built.summary;
      if (built.patch !== '') {
        await writeFile(path.join(bundleDir, PATCH_FILE), built.patch, 'utf-8');
      }
    }
    await writeFile(
      path.join(bundleDir, 'HANDOFF.md'),
      renderHandoffMarkdown({
        title,
        author,
        exportedAt: metadataPayload.exportedAt,
        context,
        code,
      }),
      'utf-8',
    );

    // --- Manifest entry ---
    const entry: ManifestEntry = {
      sessionId,
      ...(tool.id === 'codex'
        ? { tool: 'codex' as const, rolloutName: rolloutBaseName(sessionFile) }
        : {}),
      author,
      exportedAt: metadataPayload.exportedAt,
      title,
      firstTimestamp: meta.firstTimestamp,
      lastTimestamp: meta.lastTimestamp,
      totalRedactionHits: sessionHits.length,
      totalMalformed: mainTransform.stats.malformedLines,
      totalRecovered: mainTransform.stats.recoveredLines,
      totalSkipped: mainTransform.stats.skippedLines,
      sourceMtimeMs,
      sourceRecordCount,
      artifacts,
      exportedWith: TOOL_VERSION,
      context,
      ...(code ? { code } : {}),
      ...(previousExportsForEntry ? { previousExports: previousExportsForEntry } : {}),
    };

    manifest.sessions.push(entry);
    result.exported.push(entry);
    result.totalRedactionHits += sessionHits.length;
    result.allHits.push(...sessionHits);

    // --- Console line ---
    const sidecarCount = artifacts.length - 1;
    let suffix = '';
    if (mainTransform.stats.recoveredLines > 0 || mainTransform.stats.skippedLines > 0) {
      suffix = ` [recovered ${mainTransform.stats.recoveredLines}, skipped ${mainTransform.stats.skippedLines}]`;
    }
    const sidecarNote = sidecarCount > 0 ? ` + ${sidecarCount} sidecar(s)` : '';
    console.log(
      `  Exported: ${sessionId}/ — ${title} (${mainTransform.count} records${sidecarNote})${suffix}`,
    );
    // Code leaves with the bundle: name every file, like memory.
    if (code && code.files.length > 0) {
      console.log(
        `    Carries uncommitted changes to ${code.files.length} file(s), leave them out with --no-code:`,
      );
      for (const file of code.files) console.log(`      ${file}`);
    }
    const reasons = new Map(code?.omitted.map((o) => [o.file, o.reason]));
    const missing = notCarried(context, code);
    if (missing.length > 0) {
      console.log(
        `    Note: ${missing.length} file(s) this session edited are neither committed nor carried. ` +
          'Commit and push them, or the receiver resumes without those changes:',
      );
      for (const file of missing) {
        const reason = reasons.get(file);
        console.log(`      ${file}${reason ? ` (${reason})` : ''}`);
      }
    }
  }

  // --- Project memory (on unless --no-memory) ---
  if (includeMemory) {
    const memoryBundle = await exportMemory({
      projectRoot,
      sharedDir,
      rewriteString,
      redact: !options.noRedact,
      customPatterns: [...envPatterns, ...customPatterns, ...learnedPatterns, ...identityPatterns],
      onHits: (hits) => result.allHits.push(...hits),
    });
    if (memoryBundle) {
      manifest.memory = memoryBundle;
      result.totalRedactionHits = result.allHits.length;
      const redactedCount = memoryBundle.files.reduce((n, f) => n + (f.redactionHits ?? 0), 0);
      // Memory can hold personal notes: name every file that leaves.
      console.log(
        `  Exported ${memoryBundle.files.length} memory file(s) (${redactedCount} redaction marker(s)), ` +
          'leave them out with --no-memory:',
      );
      for (const file of memoryBundle.files) console.log(`    ${file.bundlePath}`);
    }
  }

  // Write manifest
  manifest.lastExportAt = new Date().toISOString();
  await writeManifest(sharedDir, manifest);

  // Write redaction log (local only), grouped by pattern for easier review.
  if (result.allHits.length > 0) {
    const logPath = path.join(localDir, 'redaction-log.json');
    const byPattern = groupHits(result.allHits);
    await writeFile(
      logPath,
      JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          uniqueSecrets: countUniqueHits(result.allHits),
          totalMarkers: result.allHits.length,
          byPattern,
        },
        null,
        2,
      ) + '\n',
      'utf-8',
    );
  }

  // Summary
  console.log(
    `\nExported ${result.exported.length} session(s)` + (staged ? '' : ' to .claude-shared/'),
  );
  if (result.totalRedactionHits > 0) {
    const uniqueCount = countUniqueHits(result.allHits);
    const byPattern = groupByPattern(result.allHits);
    console.log(
      `Redacted: ${uniqueCount} unique secret(s), ${result.totalRedactionHits} marker(s) written across fields`,
    );
    const breakdown = Object.entries(byPattern)
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => `${name}=${count}`)
      .join(', ');
    console.log(`  by pattern: ${breakdown}`);
    console.log(`Review: .claude-handoff/redaction-log.json`);
  }
  if (result.totalMalformed > 0) {
    console.log(
      `Malformed lines: ${result.totalMalformed} ` +
        `(recovered ${result.totalRecovered}, skipped ${result.totalSkipped})`,
    );
  }
  if (!staged) console.log('Before committing, run: git diff .claude-shared/');
  return result.exported.length;
}

/** A project may only have Codex sessions, or both; say how to get at them. */
async function hintCodexSessions(projectRoot: string): Promise<void> {
  const count = (await codexTool.listSessions(projectRoot)).length;
  if (count > 0) {
    console.log(`\nThis project also has ${count} Codex session(s): claude-handoff export --codex`);
  }
}

// --- Artifact transform helpers (buffered — for small text files) ---

interface TransformCtx {
  rewriteString: (s: string) => string;
  redact: boolean;
  customPatterns: RedactionPattern[];
  onHits: (hits: RedactionHit[]) => void;
}

/**
 * Read a JSON file, walk every string value through path rewriting +
 * redaction, write the result back out. Used for `<sid>/subagents/*.meta.json`.
 */
async function transformJsonFile(src: string, dst: string, ctx: TransformCtx): Promise<void> {
  const raw = await readFile(src, 'utf-8');
  const parsed = JSON.parse(raw) as unknown;
  let rewritten = deepRewrite(parsed, ctx.rewriteString);
  if (ctx.redact) {
    const { value, hits } = deepRedact(rewritten, ctx.customPatterns);
    rewritten = value;
    ctx.onHits(hits);
  }
  await writeFile(dst, JSON.stringify(rewritten, null, 2) + '\n', 'utf-8');
}

/**
 * Read a text file (markdown, plain text), rewrite paths + redact, write.
 * Used for session-memory/*.md and tool-results/*.
 */
async function transformTextFile(src: string, dst: string, ctx: TransformCtx): Promise<void> {
  let content = await readFile(src, 'utf-8');
  content = ctx.rewriteString(content);
  if (ctx.redact) {
    const { text, hits } = redactText(content, ctx.customPatterns);
    content = text;
    ctx.onHits(hits);
  }
  await writeFile(dst, content, 'utf-8');
}

/**
 * Export the project's memory/ tree into `.claude-shared/memory/`,
 * excluding `MEMORY.md` (which is LLM-regenerated). Returns a
 * MemoryBundle manifest section or null when there's nothing to export.
 */
async function exportMemory(args: {
  projectRoot: string;
  sharedDir: string;
  rewriteString: (s: string) => string;
  redact: boolean;
  customPatterns: RedactionPattern[];
  onHits: (hits: RedactionHit[]) => void;
}): Promise<{ exportedAt: string; files: MemoryArtifact[] } | null> {
  const memSource = await findExistingMemoryDir(args.projectRoot);
  if (!memSource) return null;

  const entries = await listMemoryFiles(args.projectRoot);
  if (entries.length === 0) return null;

  const memOut = path.join(args.sharedDir, 'memory');
  await mkdir(memOut, { recursive: true });

  const files: MemoryArtifact[] = [];
  for (const entry of entries) {
    const dest = path.join(memOut, entry.relativePath);
    await mkdir(path.dirname(dest), { recursive: true });
    const hitsBefore = 0;
    const sink: RedactionHit[] = [];
    await transformTextFile(entry.absolutePath, dest, {
      rewriteString: args.rewriteString,
      redact: args.redact,
      customPatterns: args.customPatterns,
      onHits: (hits) => sink.push(...hits),
    });
    args.onHits(sink);
    files.push({
      bundlePath: entry.relativePath,
      bytes: await fileSize(dest),
      redactionHits: sink.length - hitsBefore,
    });
  }

  return {
    exportedAt: new Date().toISOString(),
    files,
  };
}

/**
 * True when the file decodes as text. A NUL byte in the first 8 KB is
 * the usual binary tell.
 */
async function isTextFile(p: string): Promise<boolean> {
  const handle = await open(p, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(8192), 0, 8192, 0);
    return !buffer.subarray(0, bytesRead).includes(0);
  } finally {
    await handle.close();
  }
}

async function fileSize(p: string): Promise<number> {
  try {
    const s = await stat(p);
    return s.size;
  } catch {
    return 0;
  }
}

/**
 * Count distinct (pattern, context) pairs. The same secret serialized in
 * multiple JSONL fields produces one marker per field but counts as one
 * unique secret — this number is what a human reviewer actually cares about.
 */
function countUniqueHits(hits: RedactionHit[]): number {
  const seen = new Set<string>();
  for (const h of hits) {
    seen.add(`${h.pattern}\0${h.context}`);
  }
  return seen.size;
}

function groupByPattern(hits: RedactionHit[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const h of hits) {
    counts[h.pattern] = (counts[h.pattern] ?? 0) + 1;
  }
  return counts;
}

/**
 * Group hits by pattern and deduplicate contexts within each group, so the
 * log reads as: pattern → list of distinct matches → occurrence count.
 */
function groupHits(
  hits: RedactionHit[],
): Record<string, { unique: number; markers: number; contexts: string[] }> {
  const groups: Record<string, { contexts: Map<string, number> }> = {};
  for (const h of hits) {
    const g = (groups[h.pattern] ??= { contexts: new Map() });
    g.contexts.set(h.context, (g.contexts.get(h.context) ?? 0) + 1);
  }
  const out: Record<string, { unique: number; markers: number; contexts: string[] }> = {};
  for (const [pattern, g] of Object.entries(groups)) {
    let markers = 0;
    for (const n of g.contexts.values()) markers += n;
    out[pattern] = {
      unique: g.contexts.size,
      markers,
      contexts: Array.from(g.contexts.keys()),
    };
  }
  return out;
}

async function loadCustomPatterns(projectRoot: string): Promise<RedactionPattern[]> {
  const ignorePath = path.join(projectRoot, '.claude-handoff-ignore');
  try {
    const content = await readFile(ignorePath, 'utf-8');
    return parseCustomPatterns(content);
  } catch {
    return [];
  }
}

async function getGitUserName(): Promise<string | undefined> {
  try {
    const { execSync } = await import('node:child_process');
    return execSync('git config user.name', { encoding: 'utf-8' }).trim() || undefined;
  } catch {
    return undefined;
  }
}
