import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getHistoryPath, getItemPath, runWithAgentSessionContext } from '@unbrained/pm-cli/sdk';
import { sharedFixture } from './shared-helpers.ts';
import { blockedDependent } from './close-native-helpers.ts';
import { CLOSE_INTENT, captureCloseMember, closeEpisode, withCloseObserver } from '../src/close-journal.ts';
import { applyClose, prepareClose } from '../src/close-recovery.ts';
import { loadCloseProposals, signCloseResult, validCloseResult } from '../src/close-proofs.ts';
import { withSwarmLease } from '../src/lease.ts';
import { readItemHistoryHead } from '../src/settings.ts';
import type { CloseCompensation } from '../src/close-recovery.ts';
import type { CloseJournal } from '../src/close-journal.ts';

/** Capture actual bytes and immutable audit prefixes for all native close members. */
export function closeBytes(f: Awaited<ReturnType<typeof sharedFixture>>, ids: string[]) {
  return { items: ids.map(id => readFileSync(getItemPath(f.pmRoot, 'Task', id), 'utf8')), histories: ids.map(id => readFileSync(getHistoryPath(f.pmRoot, id), 'utf8')) };
}
/** Rows emitted by the real recovery worker at durable boundaries and at its terminal result. */
type CloseRow = { boundary?: string; id?: string; code?: string; result?: unknown } & Partial<Pick<CloseCompensation, 'restored' | 'pending' | 'file_bytes'>>;
/** Locate the typed outcome row by its code or result field, never by output order. */
export function closeOutcomeRow(rows: CloseRow[]): CloseRow | undefined {
  return rows.filter(row => row.code !== undefined || row.result !== undefined).at(-1) ?? rows.at(-1);
}
/** Run an actual OS process with an optional SIGKILL or ordinary failure at a diagnostic boundary. */
export function closeProcess(f: Awaited<ReturnType<typeof sharedFixture>>, id: string, token: string, options: { kill?: number | { boundary: string; occurrence?: number }; fail?: string; author?: string; note?: string } = {}) {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./close-recovery-worker.ts', import.meta.url)), JSON.stringify({ repo: f.repo, pmRoot: f.pmRoot, id, token, ...options })], { cwd: f.repo, env: f.env, encoding: 'utf8', timeout: 300000 });
  assert.equal(result.error, undefined);
  const rows = result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as CloseRow);
  return { ...result, rows, boundaries: rows.filter(row => row.boundary !== undefined).map(row => row.boundary!), outcome: closeOutcomeRow(rows) };
}
/** Prepare one non-Git tracker through the same real SDK path used by the supported workflow. */
export async function recoveryFixture(t: Parameters<typeof sharedFixture>[0], count: number) {
  const f = await sharedFixture(t); const id = await f.item(); const claim = await f.shared.start(id);
  const ids = [id]; for (let index = 0; index < count; index++) ids.push(await blockedDependent(f, id));
  return { f, id, token: claim.token, ids, before: closeBytes(f, ids) };
}
/** Assert exact native rollback and strictly append-only histories, including repeated recovery. */
export function assertCompensated(f: Awaited<ReturnType<typeof sharedFixture>>, ids: string[], before: ReturnType<typeof closeBytes>) {
  const after = closeBytes(f, ids); assert.deepEqual(after.items, before.items);
  for (const [index, history] of after.histories.entries()) assert.ok(history.startsWith(before.histories[index]));
}
/** Return a real interrupted native close and its durable public intent for ownership controls. */
export async function pendingClose(t: Parameters<typeof sharedFixture>[0], count = 1, boundary = 'before_commit') {
  const fixture = await recoveryFixture(t, count);
  const killed = closeProcess(fixture.f, fixture.id, fixture.token, { kill: { boundary } });
  assert.equal(killed.signal, 'SIGKILL', killed.stdout + killed.stderr);
  const native = await fixture.f.client.get(fixture.id, { depth: 'full' });
  const journal = JSON.parse(String(native.item[CLOSE_INTENT])) as CloseJournal;
  return { ...fixture, journal };
}
/** A refused recovery must preserve every native item byte and every audit-stream byte. */
export function assertRefusedClosePreserves(f: Awaited<ReturnType<typeof sharedFixture>>, id: string, token: string, ids: string[]): void {
  const original = closeBytes(f, ids); const attempt = closeProcess(f, id, token);
  assert.equal(attempt.outcome?.code, 'swarm_compensation_partial', attempt.stdout + attempt.stderr);
  assert.deepEqual(closeBytes(f, ids), original);
}

/** Append an adversarial copied phase through the real SDK, without replacing a native mutation. */
export async function appendCopiedClosePhase(f: Awaited<ReturnType<typeof sharedFixture>>, journal: CloseJournal, options: { field?: string[]; unset?: string[] } = {}): Promise<void> {
  await runWithAgentSessionContext({ episode: { id: closeEpisode(journal, 'journal', journal) } }, () => f.client.update(journal.id, { force: true, field: [`${CLOSE_INTENT}=${JSON.stringify(journal)}`, ...(options.field ?? [])], unset: options.unset }));
}

/** Sign a real native close template after retaining its history through an interrupted final header. */
export async function signedNativeCompletion(f: Awaited<ReturnType<typeof sharedFixture>>, id: string, token: string | undefined, ids: string[]): Promise<CloseJournal> {
  const engine = f.shared.engine;
  const prepared = await prepareClose(engine, id, 'Public native completion', token, await captureCloseMember(engine, id));
  const history = getHistoryPath(f.pmRoot, id); const retained = `${history}.retained`; let moved = false;
  try {
    await assert.rejects(withSwarmLease(f.pmRoot, engine.author, lease => withCloseObserver(boundary => {
      if (boundary !== 'before_commit') return; renameSync(history, retained); moved = true; throw new Error('Storage outage before completion');
    }, () => applyClose(engine, lease, prepared))), { code: 'swarm_compensation_partial' });
  } finally { if (moved) renameSync(retained, history); }
  assert.equal(moved, true);
  const post = await Promise.all(ids.map(async member => ({ id: member, head: await readItemHistoryHead(f.pmRoot, member) })));
  let completed: CloseJournal = { ...prepared.journal, phase: 'committed', warnings: [], post, proofs: await loadCloseProposals(engine, prepared.journal) };
  completed = { ...completed, result_signature: signCloseResult(completed, prepared.signer) }; assert.equal(validCloseResult(completed), true);
  return completed;
}
