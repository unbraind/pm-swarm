import { stat } from 'node:fs/promises';
import { applyHistoryPatch, ensureMaterializedHistoryTarget, getHistoryPath, getItemAt, hashHistoryStream, readHistoryEntries, readSettings, replayHistoryToTarget, replayToCanonicalItemDocument, resolveHistoryTarget, verifyHistoryEntries } from '@unbrained/pm-cli/sdk';
import type { GetItemAtResult, HistoryEntry, ReplayDocument } from '@unbrained/pm-cli/sdk';
import { retainFailureCause } from './failure-cause.ts';
import type { ItemHistoryHead } from './settings.ts';

/** Why an in-memory projection had to defer to the SDK's point-in-time read. */
export type HistoryFallback = 'replay_unavailable' | 'projection_unavailable';
/** A native projection, with a receipt when the original SDK path was needed. */
export type HistoryRevision = GetItemAtResult & { fallback?: HistoryFallback };

/** Keep one native read, but detect appends or replacement while assembling a live decision. */
async function fileRevision(path: string) {
  const value = await stat(path, { bigint: true }).catch(error => {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  });
  return value === undefined ? undefined : [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(':');
}

/** Keep the same durable version addressing as SDK reads, including compacted streams. */
function versionOffset(entries: readonly HistoryEntry[]): number | null {
  if (entries[0]?.op !== 'history_compact_baseline') return 0;
  const compaction = entries[0].context?.history_compaction;
  const offset = typeof compaction === 'object' && compaction !== null && 'version_offset' in compaction ? compaction.version_offset : undefined;
  return typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(offset + entries.length) ? offset : null;
}

/** One preparation's history. Never reuse it across a write or use it as a locked-CAS substitute. */
export async function readNativeHistory(pmRoot: string, id: string) {
  const path = getHistoryPath(pmRoot, id);
  const file = await fileRevision(path);
  const entries = await readHistoryEntries(path, id);
  const offset = versionOffset(entries);
  let settings: ReturnType<typeof readSettings> | undefined;

  /** A failed settings read is not cached for the next projection. */
  function replaySettings() {
    return settings ??= readSettings(pmRoot).catch(error => {
      settings = undefined;
      throw error;
    });
  }

  /** A live decision must not accidentally pair an old history with a newer document. */
  async function assertUnchanged(): Promise<void> {
    if (await fileRevision(path) !== file) throw new Error('Native history changed during preparation');
  }
  /** Use the SDK's materialization, schema and identity checks for every selected revision. */
  async function materialize(replay: ReplayDocument, target: GetItemAtResult['target']) {
    const { schema } = await replaySettings();
    const document = replayToCanonicalItemDocument(ensureMaterializedHistoryTarget(replay, target), { schema });
    if (document.metadata.id !== id) throw new Error('Native history identity does not match');
    return document;
  }
  /** Keep replay, hash verification, and materialization identical to the native SDK path. */
  async function at(raw: string): Promise<HistoryRevision> {
    const target = resolveHistoryTarget(raw, entries);
    let fallback: HistoryFallback = 'replay_unavailable';
    try {
      // SDK replay verifies the selected prefix, including the target entry's after_hash,
      // before materializing it. Canonicalization is deliberately after that verification.
      const replay = replayHistoryToTarget(entries, target.historyIndex);
      fallback = 'projection_unavailable';
      const document = await materialize(replay, target);
      return { document, reconstructed: true, as_of_version: offset === null ? null : offset + target.historyIndex + 1, as_of_timestamp: entries[target.historyIndex].ts, target, history_length: entries.length };
    } catch (cause) {
      try {
        const view = await getItemAt(id, raw, { pmRoot });
        await assertUnchanged();
        const prefix = entries.slice(0, target.historyIndex + 1);
        if (view.history_length !== entries.length || view.document.metadata.id !== id || view.target.historyIndex !== target.historyIndex || !verifyHistoryEntries(prefix, view.document).ok) throw new Error('Native fallback did not match the captured history');
        return { ...view, fallback };
      } catch (error) {
        throw retainFailureCause(error, { fallback, replay: cause });
      }
    }
  }
  /** Verify ordinary prefixes once and stream ascending SDK version snapshots without rereading. */
  async function* documentsAt(versions: readonly [number, ...number[]]) {
    const targets = versions.map(version => resolveHistoryTarget(String(version), entries));
    const last = targets.at(-1)!;
    const prefix = last.historyIndex === entries.length - 1 ? entries : entries.slice(0, last.historyIndex + 1);
    // A valid bridge can still make an earlier target unrestorable. Retain the
    // SDK's exact per-target checks and diagnostics for those and legacy baselines.
    if ((prefix[0].op !== 'create' && prefix[0].op !== 'history_compact_baseline')
      || prefix.some(entry => Object.hasOwn(entry, 'bridge'))
      || targets.some(target => entries[target.historyIndex].replay_inexact === true)
      || !verifyHistoryEntries(prefix).ok) {
      for (const target of targets) yield await materialize(replayHistoryToTarget(entries, target.historyIndex), target);
      return;
    }
    let replay: ReplayDocument = { metadata: {}, body: '' };
    let index = 0;
    for (const target of targets) {
      while (index <= target.historyIndex) {
        const entry = entries[index++];
        replay = applyHistoryPatch(replay, entry.patch, index, entry.op);
      }
      yield await materialize(replay, target);
    }
  }
  /** Preserve exact prefix identity, not just the reconstructed document hash. */
  function head(length = entries.length): ItemHistoryHead {
    return { length, hash: hashHistoryStream(length === entries.length ? entries : entries.slice(0, length)) };
  }
  return { entries, at, documentsAt, head, assertUnchanged };
}

/** Preparation-local history projection and exact prefix receipts for one native item. */
export type NativeHistory = Awaited<ReturnType<typeof readNativeHistory>>;
