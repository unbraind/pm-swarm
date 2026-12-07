import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { LANE_CAPACITY_FIELD } from './capacity.ts';
import { advanceCapacity, INTERRUPTION_FIELD } from './interruption.ts';
import { deriveMutationTransactionId, getHistoryPath, hashDocument, hashHistoryStream, locateItem, readLocatedItem, readSettings, replayHistoryToTarget, replayToCanonicalItemDocument, validateWorkspaceTransactionIdentity, verifyHistoryEntries } from '@unbrained/pm-cli/sdk';
import type { GetResult } from '@unbrained/pm-cli/sdk';
import type { Swarm } from './swarm.ts';
import type { ItemHistoryHead } from './settings.ts';
import { assertItemHistoryHead, assertPrivatePathSafe, assertSdkInstance, documentFingerprint, SettingsRefusal, syncNativeArtifacts } from './settings.ts';
import { liveItemTypes, nativeHistoryIdentity, readRecoveryDocument } from './inspection.ts';
import { readNativeHistory } from './native-history.ts';
import type { NativeHistory } from './native-history.ts';
import { loadCloseProposals, validCloseResult } from './close-proofs.ts';
import type { SignedCloseProposal } from './close-proofs.ts';

/** Registered native field; every revision is retained by the SDK's item history. */
export const CLOSE_INTENT = 'swarm_close_intent';
/** Immutable native restore target captured before any close-related write. */
export interface CloseMember { id: string; version: number; head: ItemHistoryHead; digest: string; document_hash: string; byte_digest?: string }
/** Per-member post-close receipt, frozen before the first compensation. */
export interface ClosePost { id: string; head: ItemHistoryHead }
/** One native-field coordinator, with no package-owned journal files. */
export interface CloseJournal {
  protocol: 'swarm-close/v3'; compensation_id: string; id: string; author: string; token: string | null; note: string;
  members: CloseMember[]; phase: 'applying' | 'compensating' | 'committed'; post: ClosePost[]; restored: string[]; warnings?: string[];
  public_key: string; proofs: SignedCloseProposal[]; result_signature?: string;
}
/** Synchronous diagnostics may kill a worker at a real durable boundary, without replacing an SDK method. */
type CloseObserver = (boundary: string, id: string) => void;
const OBSERVERS_KEY = Symbol.for('pm-swarm.close-observers/v3');
const OBSERVERS = (Reflect.get(globalThis, OBSERVERS_KEY) as AsyncLocalStorage<CloseObserver> | undefined) ?? new AsyncLocalStorage<CloseObserver>();
Object.defineProperty(globalThis, OBSERVERS_KEY, { value: OBSERVERS });
/** Scope diagnostic observations to one close, across source and installed module copies. */
export function withCloseObserver<Result>(observer: CloseObserver, operation: () => Result): Result { return OBSERVERS.run(observer, operation); }
/** Emit a boundary only after the corresponding native call or durable sync. */
export function closeBoundary(boundary: string, id: string): void { OBSERVERS.getStore()?.(boundary, id); }
/** Bind a native episode to the validated compensation identity and exact operation payload. */
export function closeEpisode(journal: CloseJournal, phase: string, payload: unknown): string {
  return deriveMutationTransactionId(JSON.stringify({ compensation_id: journal.compensation_id, phase, payload }));
}
/** Compare immutable plans independently of changing progress and final warning receipts. */
export function closePlanIdentity(journal: CloseJournal): string {
  return JSON.stringify([journal.protocol, journal.compensation_id, journal.id, journal.author, journal.token, journal.note, journal.members, journal.public_key]);
}
/** Reject malformed or foreign field content before it can authorize restoration. */
export function parseCloseJournal(engine: Swarm, value: unknown): CloseJournal {
  try {
    if (typeof value !== 'string') throw new Error('Missing intent');
    const journal = JSON.parse(value) as CloseJournal;
    assertPrivatePathSafe(journal, 'close_intent');
    validateWorkspaceTransactionIdentity({ pmRoot: engine.pmRoot, author: journal.author, transactionId: journal.compensation_id });
    if (journal.protocol !== 'swarm-close/v3' || typeof journal.id !== 'string' || typeof journal.note !== 'string' || !(journal.token === null || typeof journal.token === 'string' && /^\d+$/.test(journal.token))
      || !['applying', 'compensating', 'committed'].includes(journal.phase) || !Array.isArray(journal.members) || journal.members.length === 0 || !Array.isArray(journal.post) || !Array.isArray(journal.restored) || !/^[a-f0-9]{88}$/.test(journal.public_key) || !Array.isArray(journal.proofs)
      || new Set(journal.members.map(member => member.id)).size !== journal.members.length || journal.members[0].id !== journal.id
      || journal.members.some(member => typeof member.id !== 'string' || !Number.isSafeInteger(member.version) || member.version < 1 || !Number.isSafeInteger(member.head.length) || member.head.length < 1 || !/^[a-f0-9]{64}$/.test(member.head.hash) || !/^[a-f0-9]{64}$/.test(member.digest) || member.byte_digest !== undefined && (typeof member.byte_digest !== 'string' || !/^[a-f0-9]{64}$/.test(member.byte_digest)) || !/^[a-f0-9]{64}$/.test(member.document_hash))) throw new Error('Invalid intent');
    const ids = new Set(journal.members.map(member => member.id));
    if (new Set(journal.post.map(member => member.id)).size !== journal.post.length || journal.post.some(member => !ids.has(member.id) || !Number.isSafeInteger(member.head.length) || member.head.length < 1 || !/^[a-f0-9]{64}$/.test(member.head.hash))
      || journal.result_signature !== undefined && (typeof journal.result_signature !== 'string' || !/^[a-f0-9]{128}$/.test(journal.result_signature))
      || new Set(journal.restored).size !== journal.restored.length || journal.restored.some(id => !ids.has(id) || id === journal.id)
      || journal.phase === 'committed' && (!Array.isArray(journal.warnings) || journal.warnings.some(value => typeof value !== 'string'))) throw new Error('Invalid progress');
    return journal;
  } catch { throw new SettingsRefusal('swarm_close_recovery_unsupported', 'The close intent is malformed or unsupported. Preserve native history and inspect the registered close field before retrying.', 'close'); }
}
/** Resolve registered native storage and optionally check its admitted bytes under the caller's writer lock. */
export async function locateCloseMember(engine: Swarm, id: string, admittedBytes?: string) {
  const settings = await readSettings(engine.pmRoot);
  const located = await locateItem(engine.pmRoot, id, settings.id_prefix, settings.item_format, (await liveItemTypes(engine.pmRoot, engine.repo, settings)).type_to_folder);
  if (located === null) throw new SettingsRefusal('swarm_compensation_partial', 'A lifecycle member is unavailable. Preserve all remaining members and inspect native history.', 'close');
  if (admittedBytes !== undefined && createHash('sha256').update(await readFile(located.itemPath)).digest('hex') !== admittedBytes) throw new SettingsRefusal('swarm_document_changed', 'The stored lifecycle member changed after admission. Refresh the native document before retrying.', 'document');
  return { located, settings };
}
/** Read both identities from the same UTF-8 snapshot in the native located format. */
async function memberDigests(engine: Swarm, id: string) {
  const { located, settings } = await locateCloseMember(engine, id);
  const { raw, document } = await readLocatedItem(located, { schema: settings.schema });
  return { document: hashDocument(document), bytes: createHash('sha256').update(raw).digest('hex') };
}
/** Return the normalized SDK identity used by legacy recovery plans. */
export async function memberDigest(engine: Swarm, id: string): Promise<string> {
  return (await memberDigests(engine, id)).document;
}
/** Fence an optional admitted byte digest and flush that same located native file and its history. */
export async function syncCloseMember(engine: Swarm, id: string, admittedBytes?: string): Promise<void> {
  const { located } = await locateCloseMember(engine, id, admittedBytes);
  await syncNativeArtifacts([located.itemPath, getHistoryPath(engine.pmRoot, id)]);
}
/** Pair a bound live read with the one stream captured before it. */
async function readCloseSnapshot(engine: Swarm, id: string, history: NativeHistory, nativeIdentity: boolean) {
  const item = await readRecoveryDocument(engine.pmRoot, engine.repo, engine.client, id, nativeIdentity);
  if (item.id !== id) throw new SettingsRefusal('swarm_superseded', 'Native item identity changed after the checked snapshot. Refresh the canonical document before retrying.', 'history');
  assertSdkInstance();
  await assertCloseHistoryUnchanged(history);
  return { item, historyHead: history.head() };
}
/** Retain the independent live snapshot fence without reopening a captured stream. */
export async function assertCloseHistoryUnchanged(history: NativeHistory): Promise<void> {
  try { await history.assertUnchanged(); }
  catch { throw new SettingsRefusal('swarm_superseded', 'Native item history advanced or changed after the checked snapshot. Preserve the peer claim and Git resources; refresh its history before retrying.', 'history'); }
}
/** Capture canonical identity, history-before-document admission and the native normalized restore target. */
export async function captureCloseMember(engine: Swarm, id: string, admit = true): Promise<{ item: GetResult['item']; historyHead: ItemHistoryHead; version: number; member: CloseMember; history: NativeHistory }> {
  assertSdkInstance();
  const { canonicalId: canonical, needsInitialVersion } = await nativeHistoryIdentity(engine.pmRoot, engine.repo, engine.client, id);
  const history = await readNativeHistory(engine.pmRoot, canonical);
  const latest = history.entries.at(-1);
  if (latest === undefined) throw unavailableCloseHistory();
  const view = await history.at(latest.ts);
  if (view.as_of_version === null) throw unavailableCloseVersion();
  if (needsInitialVersion) await history.at('1');
  const snapshot = await readCloseSnapshot(engine, canonical, history, needsInitialVersion);
  const physical = await memberDigests(engine, canonical);
  const member: CloseMember = { id: canonical, version: view.as_of_version, head: snapshot.historyHead, digest: hashDocument(view.document), byte_digest: physical.bytes, document_hash: latest.after_hash };
  await assertCloseHistoryUnchanged(history);
  if (physical.document !== member.digest || documentFingerprint(snapshot.item) !== documentFingerprint({ ...view.document.metadata, body: view.document.body })) throw new SettingsRefusal('swarm_document_changed', 'Refresh the complete native lifecycle snapshot before closing.', 'document');
  if (admit) assertPrivatePathSafe(snapshot.item, 'document');
  return { ...snapshot, version: history.entries.length, member, history };
}
/** Refuse histories whose native durable version mapping is unavailable. */
function unavailableCloseVersion(): SettingsRefusal {
  return new SettingsRefusal('swarm_close_recovery_unsupported', 'The native close history has no stable version mapping. Preserve it for explicit inspection.', 'close');
}
/** Find the latest intent even when the final primary restore has removed its field. */
export async function discoverCloseJournal(engine: Swarm, id: string, current: unknown, admitted?: ItemHistoryHead, captured?: NativeHistory): Promise<CloseJournal | undefined> {
  const present = current === undefined ? undefined : parseCloseJournal(engine, current);
  const history = captured ?? await readNativeHistory(engine.pmRoot, id);
  const { entries } = history;
  if (entries.length === 0 || admitted !== undefined && history.head(admitted.length).hash !== admitted.hash) throw unavailableCloseHistory();
  let latestVersion: number | undefined;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.op === 'restore' || !entry.patch.some(patch => patch.path.endsWith(`/${CLOSE_INTENT}`))) continue;
    latestVersion ??= (await history.at(entries.at(-1)!.ts)).as_of_version ?? undefined;
    if (latestVersion === undefined) throw unavailableCloseVersion();
    const view = await history.at(String(latestVersion - entries.length + index + 1));
    const value = view.document.metadata[CLOSE_INTENT];
    if (value !== undefined) {
      await assertCloseHistoryUnchanged(history);
      return parseCloseJournal(engine, value);
    }
  }
  await assertCloseHistoryUnchanged(history);
  return present;
}
/** Refuse to infer anything about an intent from an unavailable native audit stream. */
function unavailableCloseHistory(): SettingsRefusal {
  return new SettingsRefusal('swarm_close_recovery_unsupported', 'Native close history is incomplete. Preserve the current item and recover its history before retrying.', 'close');
}
/** Confirm publication from history, treating an item-only intent as unresolved evidence. */
export async function hasPublishedCloseIntent(engine: Swarm, journal: CloseJournal): Promise<boolean> {
  const saved = await discoverCloseJournal(engine, journal.id, undefined, journal.members[0].head);
  const identity = closePlanIdentity(journal);
  if (saved !== undefined && closePlanIdentity(saved) === identity) return true;
  const { located, settings } = await locateCloseMember(engine, journal.id);
  const { document } = await readLocatedItem(located, { schema: settings.schema });
  const live = document.metadata[CLOSE_INTENT];
  if (live !== undefined && closePlanIdentity(parseCloseJournal(engine, live)) === identity) throw unavailableCloseHistory();
  return false;
}
/** Physical file identity observed after confirming a native restoration. */
export type CloseFileBytes = 'exact' | 'different' | 'unverified';
/** Checked current member, including independently certified completed restoration. */
export interface CloseInspection { item: Record<string, unknown>; history: ItemHistoryHead; document_digest: string; changed: boolean; restored: boolean; forwarded: boolean }
/** Flush the restoration, then check that its native head and normalized document still match. */
export async function confirmCloseRestore(engine: Swarm, member: CloseMember, state: CloseInspection): Promise<CloseFileBytes> {
  await syncCloseMember(engine, member.id);
  const live = await memberDigests(engine, member.id);
  await assertItemHistoryHead(engine.pmRoot, member.id, state.history);
  if (live.document !== state.document_digest) throw new SettingsRefusal('swarm_document_changed', 'The restored lifecycle member changed during durability confirmation. Preserve the peer document for inspection.', 'document');
  return member.byte_digest === undefined ? 'unverified' : live.bytes === member.byte_digest ? 'exact' : 'different';
}
/** Verify an uninterrupted native receipt chain; copied prose, author equality and ABA never suffice. */
async function inspectMember(engine: Swarm, journal: CloseJournal, member: CloseMember, proofs: readonly SignedCloseProposal[], through?: number, load = () => readNativeHistory(engine.pmRoot, member.id)): Promise<CloseInspection> {
  // A committed dependent is certified at its saved post-head, or its pre-head if untouched.
  // Later work belongs to that dependent's owner; only the primary must still match live state.
  through ??= journal.phase === 'committed' && member.id !== journal.id ? journal.post.find(post => post.id === member.id)?.head.length ?? member.head.length : undefined;
  assertSdkInstance();
  const identity = through === undefined ? await nativeHistoryIdentity(engine.pmRoot, engine.repo, engine.client, member.id) : undefined;
  if (identity !== undefined && identity.canonicalId !== member.id) throw new SettingsRefusal('swarm_compensation_partial', 'The recovery member identity is not canonical. Preserve its native history and inspect the close intent.', 'close');
  const history = await load();
  if (identity?.needsInitialVersion) await history.at('1');
  const entries = through === undefined ? history.entries : history.entries.slice(0, through);
  const historical = through === undefined ? undefined : await history.at(String(member.version + entries.length - member.head.length));
  const snapshot = historical === undefined ? await readCloseSnapshot(engine, member.id, history, identity?.needsInitialVersion === true) : { item: { ...historical.document.metadata, body: historical.document.body }, historyHead: history.head(entries.length) };
  const foreign = () => new SettingsRefusal('swarm_compensation_partial', `Native history for lifecycle member ${member.id} was superseded. Preserve peer edits; inspect restored and pending members before retrying.`, 'close');
  if (snapshot.item.id !== member.id || through !== undefined && (entries.length !== through || historical?.target.historyIndex !== through - 1) || !verifyHistoryEntries(entries).ok || hashHistoryStream(entries.slice(0, member.head.length)) !== member.head.hash || entries.length !== snapshot.historyHead.length || entries[member.head.length - 1]?.after_hash !== member.document_hash) throw foreign();
  const { schema } = await readSettings(engine.pmRoot);
  let changed = false; let restored = false; let forwarded = false; let previous: CloseJournal | undefined; let forwardEnd = member.head.length;
  for (const [offset, entry] of entries.slice(member.head.length).entries()) {
    // Use core's verified replay and canonicalizer on this exact captured stream, without reopening history.
    const view = { document: replayToCanonicalItemDocument(replayHistoryToTarget(entries, member.head.length + offset), { schema }) };
    if (restored) throw foreign();
    if (member.id === journal.id && entry.op === 'update' && typeof view.document.metadata[CLOSE_INTENT] === 'string') {
      const recorded = parseCloseJournal(engine, view.document.metadata[CLOSE_INTENT]);
      const allowedFields = new Set([`/metadata/${CLOSE_INTENT}`, '/metadata/updated_at']);
      /** Replay only when verifying a legacy null removal or a retired stop. */
      const predecessor = () => replayToCanonicalItemDocument(replayHistoryToTarget(entries, member.head.length + offset - 1), { schema });
      const capacityPath = `/metadata/${LANE_CAPACITY_FIELD}`;
      if (entry.patch.some(patch => patch.path === capacityPath && patch.op === 'remove')) {
        if (recorded.phase === 'committed' || offset === 0 && predecessor().metadata[LANE_CAPACITY_FIELD] === null) allowedFields.add(capacityPath);
      }
      if (recorded.phase === 'committed') {
        if (!forwarded || !validCloseResult(recorded)) throw foreign();
        if (recorded.token !== null) allowedFields.add('/metadata/swarm_token');
        for (const field of ['swarm_handoff', 'swarm_claimed_at']) allowedFields.add(`/metadata/${field}`);
        const stopPath = `/metadata/${INTERRUPTION_FIELD}`;
        if (entry.patch.some(patch => patch.path === stopPath)) {
          const retired = advanceCapacity(predecessor().metadata, undefined).field;
          if (retired.includes(INTERRUPTION_FIELD + '=' + view.document.metadata[INTERRUPTION_FIELD])) allowedFields.add(stopPath);
        }
        if (view.document.metadata.swarm_handoff !== undefined || view.document.metadata.swarm_claimed_at !== undefined || recorded.token !== null && view.document.metadata.swarm_token !== String(BigInt(recorded.token) + 1n)) throw foreign();
      }
      if (closePlanIdentity(recorded) !== closePlanIdentity(journal) || entry.agent_episode?.id !== closeEpisode(recorded, 'journal', recorded) || entry.patch.some(patch => !allowedFields.has(patch.path))) throw foreign();
      if (previous === undefined ? offset !== 0 || recorded.phase !== 'applying' || recorded.post.length !== 0 || recorded.restored.length !== 0 || recorded.proofs.length !== 0
        : previous.phase !== 'applying' && (recorded.phase !== 'compensating' || previous.phase !== 'compensating' || JSON.stringify(recorded.post) !== JSON.stringify(previous.post) || recorded.restored.length !== previous.restored.length + 1 || previous.restored.some((id, index) => recorded.restored[index] !== id))
          || previous.phase === 'applying' && (recorded.phase === 'applying' || recorded.restored.length !== 0)) throw foreign();
      previous = recorded;
      if (recorded.phase === 'applying') forwardEnd = member.head.length + offset + 1;
    } else if (entry.op === (member.id === journal.id ? 'close' : 'update') && !forwarded && entry.agent_episode?.id === closeEpisode(journal, 'close', journal.id)) {
      const exact = proofs.some(({ proposal }) => proposal.id === member.id && proposal.operation === entry.op && proposal.before.length === member.head.length + offset && proposal.before.hash === hashHistoryStream(entries.slice(0, member.head.length + offset)) && proposal.before_hash === entry.before_hash && proposal.after_hash === entry.after_hash);
      if (!exact) throw foreign();
      forwarded = true; forwardEnd = member.head.length + offset + 1;
    } else if (entry.op === 'restore' && entry.agent_episode?.id === closeEpisode(journal, 'restore', member) && entry.after_hash === member.document_hash) {
      if (journal.phase !== 'compensating') throw foreign();
      const post = journal.post.find(row => row.id === member.id);
      if (post === undefined || hashHistoryStream(entries.slice(0, post.head.length)) !== post.head.hash || member.id !== journal.id && member.head.length + offset !== post.head.length) throw foreign();
      restored = true;
    } else {
      throw foreign();
    }
    changed = true;
  }
  if (journal.phase !== 'applying') {
    const post = journal.post.find(row => row.id === member.id);
    if (changed ? post === undefined || post.head.length !== forwardEnd || post.head.hash !== hashHistoryStream(entries.slice(0, forwardEnd)) : post !== undefined) throw foreign();
  }
  const view = historical ?? { document: replayToCanonicalItemDocument(replayHistoryToTarget(entries, entries.length - 1), { schema }) };
  // Older v3 plans retain an opaque raw digest in their signed identity. Reconstruct the authoritative
  // admitted document from certified history instead; native restore cannot reproduce its original bytes.
  const admitted = replayToCanonicalItemDocument(replayHistoryToTarget(entries, member.head.length - 1), { schema });
  const live = through === undefined && (restored || !changed) ? await memberDigests(engine, member.id) : undefined;
  if (documentFingerprint(snapshot.item) !== documentFingerprint({ ...view.document.metadata, body: view.document.body }) || live !== undefined && live.document !== hashDocument(admitted)) throw foreign();
  if (!changed && live !== undefined && member.byte_digest !== undefined && live.bytes !== member.byte_digest) throw foreign();
  if (through === undefined) await assertCloseHistoryUnchanged(history);
  return { item: snapshot.item, history: snapshot.historyHead, document_digest: hashDocument(view.document), changed, restored, forwarded };
}
/** Verify one member with a freshly authenticated native proposal snapshot. */
export async function inspectCloseMember(engine: Swarm, journal: CloseJournal, member: CloseMember, through?: number): Promise<CloseInspection> {
  return inspectMember(engine, journal, member, await loadCloseProposals(engine, journal), through);
}
/** Authenticate proposals once per complete domain read, retaining every member-level refusal. */
export async function inspectCloseMembers(engine: Swarm, journal: CloseJournal, captured?: NativeHistory): Promise<{ states: Map<string, CloseInspection>; pending: string[]; failures: unknown[] }> {
  const proofs = await loadCloseProposals(engine, journal); let primary = captured === undefined ? undefined : Promise.resolve(captured);
  const loadPrimary = () => primary ??= readNativeHistory(engine.pmRoot, journal.id);
  const states = new Map<string, CloseInspection>(); const pending: string[] = []; const failures: unknown[] = [];
  for (const member of journal.members) {
    try { states.set(member.id, await inspectMember(engine, journal, member, proofs, undefined, member.id === journal.id ? loadPrimary : undefined)); }
    catch (failure) { pending.push(member.id); failures.push(failure); }
  }
  let origin = states.get(journal.id);
  if (origin === undefined && journal.phase === 'compensating') {
    // A later primary edit stops all writes. Its immutable pre-restore prefix can
    // still authenticate dependents whose own native restore already finished.
    const post = journal.post.find(row => row.id === journal.id);
    if (post !== undefined) {
      try { origin = await inspectMember(engine, journal, journal.members[0], proofs, post.head.length, loadPrimary); }
      catch (failure) { failures.push(failure); }
    }
  }
  if (!origin?.forwarded) {
    for (const [id, state] of states) if (id !== journal.id && state.forwarded) {
      states.delete(id);
      pending.push(id);
    }
  }
  return { states, pending, failures };
}
/** A newer claim retires only a historically certified committed close or final primary restore. */

export async function retiredCloseGeneration(engine: Swarm, journal: CloseJournal, item: Record<string, unknown>, captured?: NativeHistory): Promise<boolean> {
  const previous = journal.token ?? '0';
  if (!/^\d+$/.test(String(item.swarm_token)) || !/^\d+$/.test(previous) || BigInt(String(item.swarm_token)) <= BigInt(previous)) return false;
  const member = journal.members[0];
  const history = captured ?? await readNativeHistory(engine.pmRoot, member.id);
  const { entries } = history;
  const inspectThrough = async (through: number) => inspectMember(engine, journal, member, await loadCloseProposals(engine, journal), through, async () => history);
  if (journal.phase === 'committed' && typeof item.assignee === 'string') {
    if (!validCloseResult(journal)) return false;
    const committed = entries.findIndex(entry => entry.op === 'update' && entry.agent_episode?.id === closeEpisode(journal, 'journal', journal));
    return committed >= 0 && (await inspectThrough(committed + 1)).changed;
  }
  const index = entries.findIndex((entry, index) => index >= member.head.length && entry.op === 'restore' && entry.agent_episode?.id === closeEpisode(journal, 'restore', member));
  return index >= 0 && (await inspectThrough(index + 1)).restored;
}
