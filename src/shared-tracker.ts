import { parseHandoffContext, readResumeDigest } from './handoff-context.ts';
import type { ResumeDigestResult } from './handoff-context.ts';
import { buildContinuation, replayContinuation, SYNC_HISTORY_MESSAGE } from './continuation.ts';
import { assertBriefBudget, assertBriefIdentitySafe } from './assignment-brief.ts';
import { advanceCapacity, laneCapacityState, interruptionRefusal } from './interruption.ts';
import type { CapacityStatus } from './capacity.ts';
import { assertNotCapacity, assertStartWorkItem, admitCapacity, admitNextCapacity, capacityFields, capacityOrder, capacityUnset, declaredLaneCapacity, CapacityRefusal, isControlRecord, LANE_CAPACITY_FIELD } from './capacity.ts';
import type { ItemHistoryHead } from './settings.ts';
import { scheduleNext } from './fair-scheduling.ts';
import type { FairPolicy, ScheduleOptions, ScheduleReceipt } from './fair-scheduling.ts';
import { hashDocument, readSettings, resolveRuntimeStatusRegistry, statusIsTerminal } from '@unbrained/pm-cli/sdk';
import { footprintPath, itemFootprint, partition } from './planner.ts';
import { footprintOverlaps, selectNext } from './selection.ts';
import { assertItemHistoryHead, assertMatchingHistoryHead, assertMutationReceipt, commitItemMutation, assertPrivatePathSafe, requireActiveExtensionRead, settings, SettingsRefusal } from './settings.ts';
import { Swarm } from './swarm.ts';
import { heartbeatPath, readRuntime, StaleFenceError, touchHeartbeat, withSwarmLease } from './lease.ts';
import type { Lease } from './lease.ts';
import type { SwarmSettings } from './types.ts';
import { RESOURCE_TAG } from './resources.ts';
import { recoveryItem } from './recovery.ts';
import { clientMutationSnapshot, inspectItem, inspectItems, mutationSnapshot, projectedMutationSnapshot, readItem } from './inspection.ts';
import { completeClaim, assertCloseIntentSettled, closeIntentSettled } from './close.ts';
import { readNativeHistory } from './native-history.ts';
import type { NativeHistory } from './native-history.ts';

/** Explain the Git requirement consistently in CLI and embedded shared mode. */
export const SHARED_LAND_REFUSAL = 'pm swarm land needs a git repository: landing merges git branches; in shared-tracker mode work is already on the shared tracker. Use next, sync --files, status and reap.';

/** Portable shared selection receipt, including optional claim or receiver context. */
export type SharedNextReceipt = Pick<ReturnType<typeof selectNext>, 'reason' | 'warnings' | 'skipped'> & Partial<Awaited<ReturnType<SharedTracker['start']>>> & { mode: string; selected: string | null; dry_run: boolean; context?: Record<string, unknown> };

/** Request a digest per committed recovery to an explicit destination. */
export interface ReclaimDigestOptions { resumeDigest: true; tokenBudget?: number }

/** Native reclaim reports successful transfers independently of refusals and digest reads. */
type ReclaimReceipt<Row> = { dry_run: boolean; recovered: Row[]; refused: { id: string; reason: string; code?: string }[] };
type HandoffReceipt = Awaited<ReturnType<SharedTracker['handoff']>>;
type DigestRecovery = { id: string; agent: string; token: string } & ResumeDigestResult;

/** Accept only a decimal fencing generation; a missing value is generation zero. */
function decimalFencingGeneration(value: unknown): string | undefined {
  const current = String(value ?? '0');
  return /^\d+$/.test(current) ? current : undefined;
}

/** Refuse returning a Git lane to the pool; explicit reassignment keeps its branch. */
function gitLanePoolRefusal(branch: unknown, to: string | undefined): string | undefined {
  if (to !== undefined || !branch) return undefined;
  return 'Git lane cannot return to the pool; use --to to assign its worktree branch';
}

/** Coordinate claims on the host-bound tracker without branches or worktrees. */
export class SharedTracker {
  /** Host-bound engine supplying certified reads and SDK operations. */
  readonly engine: Swarm;
  /** Reuse the host-bound SDK engine without invoking its Git operations. */
  constructor(engine: Swarm) { this.engine = engine; }
  /** Tokens issued to this embedded worker; CLI workers pass --token explicitly. */
  private readonly tokens = new Map<string, string>();
  /** Read assigned items from the certified corpus, retaining available claim provenance. */
  async sharedLanes(corpus?: Awaited<ReturnType<Swarm['corpus']>>, withClaims = true) {
    corpus ??= await this.engine.corpus();
    const statuses = resolveRuntimeStatusRegistry((await readSettings(this.engine.pmRoot)).schema);
    const lanes = [];
    for (const item of corpus.items) {
      if (isControlRecord(item) || !item.assignee?.trim()) continue;
      const terminal = statusIsTerminal(item.status, statuses);
      const stored = typeof item.swarm_claimed_at === 'string' ? item.swarm_claimed_at : undefined;
      // Only a lane that pm-swarm did not start needs a read of its own for the claim.
      const claim = stored === undefined && withClaims && !terminal ? (await readItem(this.engine.client, item.id, 'claim_state')).claim_state : undefined;
      lanes.push({ id: item.id, agent: item.assignee, files: itemFootprint(item), terminal, claimed_at: stored ?? claim?.last_claim?.ts ?? null });
    }
    return lanes.sort((left, right) => left.id.localeCompare(right.id));
  }

  /** Plan waves excluding ready work that overlaps a nonterminal assigned item. */
  async plan(parent?: string, limit?: number) {
    const config = await settings(this.engine.pmRoot, limit === undefined ? {} : { lane_limit: limit });
    const { candidates, corpus } = await this.engine.readyCandidates(parent, false);
    const active = (await this.sharedLanes(corpus, false)).filter(lane => !lane.terminal);
    const blocked = candidates.map(item => ({ id: item.id, unknown: item.files.length === 0, overlaps: footprintOverlaps(item.files, active) })).filter(row => row.overlaps.length > 0 || (active.length > 0 && row.unknown));
    return { mode: 'shared-tracker', ...partition(candidates.filter(item => !blocked.some(row => row.id === item.id)), config.lane_limit), blocked, complete_list: corpus.complete_list, read_output: corpus.read_output };
  }

  /** Claim a shared lane under the same lease as automatic selection. */
  async start(id: string, _overrides: Partial<SwarmSettings> = {}, strict = false, capacity?: string) {
    assertPrivatePathSafe({ id, overrides: _overrides, capacity, author: this.engine.author });
    const requested = capacityOrder(capacity);
    return withSwarmLease(this.engine.pmRoot, this.engine.author, async lease => {
      return this.claimLane(id, strict, lease, item =>
        admitCapacity(this.engine, requested, String(item.id), 'start', strict ? ['--strict'] : [], this.retainedCapacity(item)));
    });
  }

  /** Keep owned claims and retained Git branches on their stored provider unless explicitly rebound. */
  private retainedCapacity(item: Record<string, unknown>) {
    return item.assignee === this.engine.author || typeof item.swarm_branch === 'string' ? item[LANE_CAPACITY_FIELD] : undefined;
  }

  /** Validate terminal status, ownership and declared overlap before claiming. */
  private async claimLane(
    id: string, strict: boolean, lease: Lease, admit: (item: Record<string, unknown>) => Promise<CapacityStatus | undefined>,
    corpus?: Awaited<ReturnType<Swarm['corpus']>>,
  ) {
    const local = await inspectItem(this.engine.pmRoot, this.engine.repo, id);
    if (local !== null) assertPrivatePathSafe({ ...local.item, body: local.body }, 'document');
    const preliminary = local ?? await readItem(this.engine.client, id);
    const canonicalId = String(preliminary.item.id);
    await this.claimState(preliminary.item);
    corpus ??= await this.engine.corpus();
    const active = (await this.sharedLanes(corpus, false)).filter(lane => !lane.terminal && lane.id !== canonicalId);
    this.claimWarnings(itemFootprint(preliminary.item), active, strict);
    const initial = await clientMutationSnapshot(this.engine.pmRoot, this.engine.client, canonicalId); const item = initial.item;
    const token = await this.claimState(item); const heartbeat = new Date().toISOString();
    const overlap_warnings = this.claimWarnings(itemFootprint(item), active, strict);
    const binding = (await admit(item))?.capacity;
    const receipt = { mode: 'shared-tracker', id: canonicalId, agent: this.engine.author, token, files: itemFootprint(item), overlap_warnings,
      ...(typeof binding === 'string' ? { capacity: binding } : {}) };
    assertPrivatePathSafe(receipt);
    let publication: Record<string, unknown> | undefined;
    lease.onFailure(async () => {
      if (publication !== undefined && !item.assignee) {
        await this.engine.releaseAcquiredClaim(String(item.id), initial.version + 1, publication, lease);
        this.tokens.delete(String(item.id));
      }
    });
    const capacity = advanceCapacity(item, binding, ['swarm_handoff']);
    await lease.write(() => commitItemMutation({ id: canonicalId, options: { author: this.engine.author, assignee: this.engine.author, field: [`swarm_token=${token}`, `swarm_claimed_at=${heartbeat}`, ...capacity.field], unset: capacity.unset, comment: [`Swarm claim token ${token}`] }, item }, async admitted => {
      const result = await this.engine.client.update(admitted.id, admitted.options); publication = result.item; return result;
    }, { history: initial.historyHead, onCommitted: (_before, after) => { publication = after.metadata; } }));
    this.tokens.set(String(item.id), token);
    return receipt;
  }

  /** Validate a guard or authoritative client snapshot without recording a claim or read receipt. */
  private async claimState(item: Record<string, unknown>): Promise<string> {
    assertCloseIntentSettled(this.engine, item);
    assertStartWorkItem(item);
    const statuses = resolveRuntimeStatusRegistry((await readSettings(this.engine.pmRoot)).schema);
    if (statusIsTerminal(String(item.status), statuses)) throw new Error('Cannot start a terminal item');
    const stopped = interruptionRefusal(item); if (stopped !== undefined) throw stopped;
    const owner = String(item.assignee ?? '').trim();
    if (owner && owner !== this.engine.author) throw new Error(`Item claimed by ${owner}`);
    return this.nextToken(item);
  }

  /** Check prospective overlap output before the ownership write or effectful client read. */
  private claimWarnings(files: string[], active: { id: string; files: string[] }[], strict: boolean) {
    const warnings = footprintOverlaps(files, active);
    assertPrivatePathSafe(warnings);
    if (strict && warnings.length > 0) throw new Error(`Overlapping start refused: ${warnings.map(row => `lane ${row.lane_id} on path ${row.path} (${row.lane_path})`).join('; ')}`);
    return warnings;
  }

  /** Select by declared skills, bounded aging and handoff cost through the existing claim path. */
  async schedule(options: ScheduleOptions): Promise<ScheduleReceipt> {
    return scheduleNext(this.engine, options, this.next.bind(this, options.parent, options.dryRun === true));
  }

  /** Pick by shared readiness and rank while holding the tracker coordination lease. */
  async next(parent?: string, dryRun = false, policy?: FairPolicy, capacity?: string): Promise<SharedNextReceipt> {
    assertPrivatePathSafe({ parent, capacity, author: this.engine.author });
    const order = capacityOrder(capacity);
    /** Keep the read/claim decision inside a single bounded operation. */
    const choose = async (lease?: Lease) => {
      const { candidates, corpus } = await this.engine.readyCandidates(parent, false);
      const { incoming, stop } = await this.incomingHandoff(corpus.items, parent, dryRun, policy);
      if (incoming !== undefined) {
        const { receipt, binding } = incoming;
        /** Use the selected binding in preview and the checked native binding when resuming. */
        const admit = (stored: unknown) => admitNextCapacity(this.engine, order, receipt.id, parent, dryRun, policy, stored);
        const checked = lease === undefined
          ? { receipt, admission: await admit(binding) } : await this.resumeIncoming(receipt.id, receipt.token, lease, admit, policy);
        if (lease !== undefined) this.tokens.set(checked.receipt.id, checked.receipt.token);
        return { ...checked.receipt, ...(checked.admission === undefined ? {} : { capacity: checked.admission.capacity }) };
      }
      const active = (await this.sharedLanes(corpus, false)).filter(lane => !lane.terminal);
      const { chosen, unknown, warnings, skipped, reason } = policy === undefined ? selectNext(candidates, active) : policy.select(candidates, active, corpus.items);
      assertPrivatePathSafe({ warnings, skipped, reason });
      const selected = chosen?.item.id ?? null;
      if (selected === null && stop !== undefined) throw stop;
      /** Use the same provider decision for preview and the live item read under its claim lease. */
      const admit = (item: Record<string, unknown>) => admitNextCapacity(this.engine, order, String(item.id), parent, dryRun, policy, this.retainedCapacity(item));
      const preview = selected !== null && dryRun ? await admit(corpus.items.find(item => item.id === selected)!) : undefined;
      const lane = selected !== null && lease !== undefined ? await this.claimLane(selected, !unknown, lease, admit, corpus) : undefined;
      return { mode: 'shared-tracker', ...(preview === undefined ? {} : { capacity: preview.capacity }), ...lane, selected, dry_run: dryRun, reason, warnings, skipped };
    };
    if (dryRun) return choose();
    // Preflight cannot announce liveness, cache a token or acquire a writer lease.
    // Only preflight receiver content here. Selection still certifies one fresh
    // complete corpus inside the lease and performs no per-lane client reads.
    const local = await inspectItems(this.engine.pmRoot, this.engine.repo);
    await this.incomingHandoff(local ?? (await this.engine.corpus()).items, parent, dryRun, policy);
    return withSwarmLease(this.engine.pmRoot, this.engine.author, choose);
  }

  /** Recheck hard skills and the provider under the incoming fence before a possible rebind. */
  private async resumeIncoming(id: string, token: string, lease: Lease, admit: (stored: unknown) => Promise<CapacityStatus | undefined>, policy?: FairPolicy) {
    const { item, historyHead } = await this.fence(id, token, true);
    const statuses = resolveRuntimeStatusRegistry((await readSettings(this.engine.pmRoot)).schema);
    if (statusIsTerminal(String(item.status), statuses)) throw new SettingsRefusal('swarm_superseded', 'The handoff became terminal. Refresh ready work before resuming.');
    assertCloseIntentSettled(this.engine, item);
    const stopped = interruptionRefusal(item);
    if (stopped !== undefined) throw stopped;
    // The incoming fence has already inspected the full native tag list.
    policy?.handoff({ ...item, tags: item.tags! });
    const receipt = this.handoffReceipt(item, false);
    const admission = await admit(item[LANE_CAPACITY_FIELD]);
    await this.updateCapacity(item, historyHead, lease, admission?.capacity);
    return { receipt, admission };
  }

  /** Update only a changed binding under the original ownership and native revision. */
  private async updateCapacity(item: Record<string, unknown>, history: ItemHistoryHead, lease: Lease, binding: string | undefined) {
    const id = String(item.id);
    if (item[LANE_CAPACITY_FIELD] === binding) return assertItemHistoryHead(this.engine.pmRoot, id, history);
    const options = { author: this.engine.author, field: capacityFields(binding), unset: capacityUnset(item, binding) };
    await lease.write(() => commitItemMutation({ id, item, options },
      admitted => this.engine.client.update(admitted.id, admitted.options), { history, generation: { token: item.swarm_token } }));
  }

  /** Admit the complete prospective receiver receipt before caching a token or announcing liveness. */
  private async incomingHandoff(items: Awaited<ReturnType<Swarm['corpus']>>['items'], parent: string | undefined, dryRun: boolean, policy?: FairPolicy) {
    const statuses = resolveRuntimeStatusRegistry((await readSettings(this.engine.pmRoot)).schema);
    let stop: CapacityRefusal | undefined;
    const incoming = items.find(item => {
      if (item.assignee !== this.engine.author || isControlRecord(item) ||
          statusIsTerminal(item.status, statuses) || (parent !== undefined && item.parent !== parent) ||
          typeof item.swarm_handoff !== 'string' || !closeIntentSettled(this.engine, item)) return false;
      const stopped = interruptionRefusal(item);
      stop ??= stopped;
      return stopped === undefined;
    });
    if (incoming === undefined) return { stop };
    policy?.handoff(incoming);
    return { incoming: { receipt: this.handoffReceipt(incoming, dryRun), binding: incoming[LANE_CAPACITY_FIELD] }, stop };
  }

  /** Admit receiver context from one complete item before accepting its token. */
  private handoffReceipt(item: Record<string, unknown>, dryRun: boolean) {
    const id = String(item.id);
    const context = parseHandoffContext(id, String(item.swarm_handoff), item.swarm_token);
    const receipt = { mode: 'shared-tracker', selected: id, id, agent: this.engine.author, token: String(item.swarm_token), context, dry_run: dryRun, reason: 'Assigned handoff', warnings: [], skipped: [] };
    assertPrivatePathSafe(receipt);
    return receipt;
  }

  /** Report ownership, claim age and declared overlaps without inventing Git measurements. */
  async status(_full = false) {
    const active = (await this.sharedLanes()).filter(lane => !lane.terminal);
    const lanes = active.map(({ terminal: _terminal, ...lane }) => {
      const claimed = lane.claimed_at === null ? NaN : Date.parse(lane.claimed_at);
      return { ...lane, claim_age_seconds: Number.isFinite(claimed) ? Math.max(0, Math.floor((Date.now() - claimed) / 1000)) : null };
    });
    // A lane without linked files can overlap every other one. Naming it once keeps
    // the answer short; its pairs grow with the square of the lanes.
    const known = active.filter(lane => lane.files.length > 0);
    const overlaps = known.flatMap((left, index) => known.slice(index + 1).flatMap(right => {
      const paths = footprintOverlaps(left.files, [right]);
      return paths.length > 0 ? [{ left_id: left.id, right_id: right.id, paths }] : [];
    }));
    const unknown_footprints = active.filter(lane => lane.files.length === 0).map(lane => lane.id);
    return { mode: 'shared-tracker', lanes, overlaps, unknown_footprints, note: 'Git ahead/behind and merge predictions are unavailable in shared-tracker mode.' };
  }

  /** Link explicit paths from one fresh item read, under the fenced write pin. */
  async sync(id: string, apply = false, explicitFiles?: string[], token?: string): Promise<{ mode: string; id: string; dry_run: boolean; add: string[] }> {
    assertPrivatePathSafe({ id, explicitFiles, token, author: this.engine.author });
    if (explicitFiles === undefined || explicitFiles.length === 0 || explicitFiles.some(path => path.trim() === '')) throw new Error('Without git, sync requires --files a,b; add --apply to link them.');
    const files = [...new Set(explicitFiles.map(footprintPath))];
    /** Preserve preview and legacy no-op behavior while fencing every actual mutation. */
    const evaluate = async (lease?: Lease) => {
      const local = await inspectItem(this.engine.pmRoot, this.engine.repo, id);
      if (local !== null) await this.syncDecision(local.item, apply, files, token);
      const snapshot = apply ? await clientMutationSnapshot(this.engine.pmRoot, this.engine.client, id) : undefined;
      const item = snapshot?.item ?? (await readItem(this.engine.client, id)).item;
      const add = await this.syncDecision(item, apply, files, token);
      if (apply && add.length > 0) {
        await lease!.write(() => commitItemMutation({ id, options: { add, author: this.engine.author, message: SYNC_HISTORY_MESSAGE }, item }, admitted => this.engine.client.files(admitted.id, admitted.options), { history: snapshot!.historyHead }));
      }
      return { mode: 'shared-tracker', id, dry_run: !apply, add };
    };
    return apply ? withSwarmLease(this.engine.pmRoot, this.engine.author, evaluate) : evaluate();
  }

  /** Validate sync ownership and prospective links without materializing SDK read receipts. */
  private async syncDecision(item: Record<string, unknown>, apply: boolean, files: string[], token?: string): Promise<string[]> {
    assertNotCapacity(item);
    if ((item.tags as string[]).includes(RESOURCE_TAG)) throw new Error('Resource items require swarm resource; use an ordinary work item for sync.');
    if (apply && token !== undefined) this.assertFence(item, token);
    const statuses = resolveRuntimeStatusRegistry((await readSettings(this.engine.pmRoot)).schema);
    if (!String(item.assignee ?? '').trim() || statusIsTerminal(String(item.status), statuses)) throw new Error('No active lane for item');
    const linked = itemFootprint(item as { files?: { path: string }[] }); const add = files.filter(path => !linked.includes(path));
    if (apply && add.length > 0 && token === undefined) this.assertFence(item);
    return add;
  }

  /** Explain why branch landing is unnecessary for work already on the shared tracker. */
  async land(_execute = false): Promise<never> {
    throw new Error(SHARED_LAND_REFUSAL);
  }

  /** Release this principal's terminal claims; preserve active and foreign ownership. */
  async reap(dryRun = false) {
    assertPrivatePathSafe(this.engine.author);
    return withSwarmLease(this.engine.pmRoot, this.engine.author, async lease => {
      const released: string[] = []; const refused: { id: string; reason: string }[] = [];
      const corpus = await this.engine.corpus(); const snapshots = new Map(corpus.items.map(item => [item.id, item]));
      for (const lane of await this.sharedLanes(corpus, false)) {
        if (!lane.terminal) continue;
        if (lane.agent !== this.engine.author) { refused.push({ id: lane.id, reason: 'Terminal claim belongs to another agent; use reap --agent with its principal' }); continue; }
        const recovery = await recoveryItem(this.engine.client, snapshots.get(lane.id)!, refused, this.engine.pmRoot, this.engine.repo);
        if (recovery === undefined) continue;
        const { item: current, historyHead } = recovery;
        if (!dryRun) await lease.write(() => commitItemMutation({ id: lane.id, options: { author: this.engine.author }, item: current }, admitted => this.engine.client.release(admitted.id, admitted.options), { generation: { token: current.swarm_token }, history: historyHead }));
        released.push(lane.id);
      }
      return { mode: 'shared-tracker', dry_run: dryRun, released, removed: [], cleanup: [], refused };
    });
  }

  /** Increment the durable item generation without floating-point overflow. */
  private nextToken(item: Record<string, unknown>): string {
    const current = decimalFencingGeneration(item.swarm_token);
    if (current === undefined) throw new Error(`Item ${String(item.id)} has a malformed swarm_token; repair it before changing ownership`);
    return (BigInt(current) + 1n).toString();
  }

  /** Refuse stale principal or generation against an already-read item. */
  private assertFence(item: Record<string, unknown>, token?: string, incoming = false): void {
    if (incoming && isControlRecord(item)) throw new SettingsRefusal('swarm_superseded', 'The handoff became a control record. Refresh ready work before resuming.');
    assertNotCapacity(item);
    if ((item.tags as string[]).includes(RESOURCE_TAG)) throw new Error('Resource items require swarm resource; item handoff, heartbeat and close cannot change reservations.');
    const id = String(item.id);
    if (item.assignee !== this.engine.author) throw new StaleFenceError(`${id}: Item claimed by ${String(item.assignee)}`);
    if (item.swarm_token !== undefined && (token ?? this.tokens.get(id)) !== item.swarm_token) throw new StaleFenceError(id);
  }

  /** Read and check ownership under the operation pin before dispatching mutations. */
  private async fence(id: string, token?: string, incoming = false) {
    const local = await inspectItem(this.engine.pmRoot, this.engine.repo, id);
    if (local !== null) this.assertFence(local.item, token, incoming);
    const snapshot = await clientMutationSnapshot(this.engine.pmRoot, this.engine.client, id);
    this.assertFence(snapshot.item, token, incoming); return snapshot;
  }

  /** Renew the agent heartbeat, optionally verifying one held item generation. */
  async heartbeat(id?: string, token?: string) {
    assertPrivatePathSafe({ id, token, author: this.engine.author });
    if (id === undefined) return { agent: this.engine.author, heartbeat: touchHeartbeat(this.engine.pmRoot, this.engine.author) };
    return withSwarmLease(this.engine.pmRoot, this.engine.author, async lease => {
      const { item, historyHead } = await this.fence(id, token);
      const binding = await declaredLaneCapacity(this.engine, item[LANE_CAPACITY_FIELD]);
      await this.updateCapacity(item, historyHead, lease, binding);
      lease.assert();
      return { agent: this.engine.author, heartbeat: touchHeartbeat(this.engine.pmRoot, this.engine.author) };
    });
  }

  /** Bind an ownership-dependent mutation to one checked item generation. */
  private async owned<T>(id: string, token: string | undefined, operation: (item: Record<string, unknown>, lease: Lease, history: ItemHistoryHead) => Promise<T>, preview?: (item: Record<string, unknown>) => Promise<unknown>): Promise<T> {
    if (preview !== undefined) {
      const local = await inspectItem(this.engine.pmRoot, this.engine.repo, id);
      if (local !== null) { this.assertFence(local.item, token); assertPrivatePathSafe({ ...local.item, body: local.body }, 'document'); await preview(local.item); }
    }
    return withSwarmLease(this.engine.pmRoot, this.engine.author, async lease => {
      const snapshot = await this.fence(id, token); return operation(snapshot.item, lease, snapshot.historyHead);
    });
  }

  /** Atomically transfer owner, generation and bounded receiver context in one SDK update. */
  async handoff(id: string, to: string, note: string, token?: string) {
    assertPrivatePathSafe({ id, to, note, token, author: this.engine.author });
    to = to.trim();
    if (!to || to === this.engine.author || !note.trim() || note.length > 4096) throw new Error('handoff requires a different --to agent and a nonempty --note of at most 4096 characters');
    /** Reuse the exact transfer preparation for preflight and the fresh fenced commit. */
    const transfer = async (item: Record<string, unknown>, lease?: Lease, history?: ItemHistoryHead) => {
      const statuses = resolveRuntimeStatusRegistry((await readSettings(this.engine.pmRoot)).schema);
      if (statusIsTerminal(String(item.status), statuses)) throw new Error('Cannot hand off a terminal item');
      const stopped = interruptionRefusal(item); if (stopped !== undefined) throw stopped;
      return this.transfer(item, to, note, lease, history);
    };
    return this.owned(id, token, (item, lease, history) => transfer(item, lease, history), item => transfer(item));
  }

  /** Require an active assignment with settled close state before reading or transferring its packet. */
  private async assertContinuationActive(item: Record<string, unknown>) {
    assertCloseIntentSettled(this.engine, item);
    const statuses = resolveRuntimeStatusRegistry((await readSettings(this.engine.pmRoot)).schema);
    if (statusIsTerminal(String(item.status), statuses)) throw new SettingsRefusal('swarm_input_invalid', 'Use an active work item for continuation.');
  }

  /** Refuse a non-native live continuation read without routing around a bound service. */
  private async nativeContinuationItem(id: string) {
    const local = await inspectItem(this.engine.pmRoot, this.engine.repo, id);
    if (local === null) throw new SettingsRefusal('swarm_input_invalid', 'Use a local tracker with native history for continuation.');
    return local;
  }

  /** Reread the complete native document without asking get for derived claim history. */
  private nativeContinuationSnapshot(id: string, boundId?: string) {
    const { pmRoot, client } = this.engine;
    return projectedMutationSnapshot<Record<string, unknown>>(pmRoot, id, async () => {
      const local = await this.nativeContinuationItem(id);
      if (boundId !== undefined) {
        const bound = await requireActiveExtensionRead(() => client.readItemRevision(boundId));
        assertMutationReceipt(bound, { id, item_hash: hashDocument({ metadata: local.item, body: local.body }) },
          'The host item changed or differs from its native document. Refresh the lane before transferring it.');
      }
      return { ...local.item, body: local.body };
    });
  }

  /** Read the current holder's continuation without renewing liveness or writing native history. */
  async readContinuation(id: string, token: string | undefined, tokenBudget?: number) {
    assertBriefIdentitySafe({ id, token, author: this.engine.author });
    if (token === undefined || !/^\d+$/.test(token)) throw new SettingsRefusal('swarm_input_invalid', 'Supply the decimal --token returned by the current swarm claim.');
    const current = await this.nativeContinuationItem(id);
    const { item, history } = await this.nativeContinuationSnapshot(current.item.id);
    this.assertFence(item, token);
    if (item.swarm_token !== token) throw new StaleFenceError(String(item.id));
    await this.assertContinuationActive(item);
    if (typeof item.swarm_handoff === 'string') {
      const saved = parseHandoffContext(String(item.id), item.swarm_handoff, token);
      if (saved.acceptance_state === 'unverified' && saved.id === item.id && saved.to === item.assignee) {
        return replayContinuation(saved, tokenBudget);
      }
    }
    const budget = tokenBudget ?? 800;
    assertBriefBudget(budget);
    const capacity = await declaredLaneCapacity(this.engine, item[LANE_CAPACITY_FIELD]) ?? null;
    return buildContinuation(this.engine, item, this.engine.author, token, budget, capacity, history);
  }

  /** Transfer the current lane with a bounded continuation packet in the same fenced update. */
  async continuation(id: string, to: string, token?: string, tokenBudget = 800, capacity?: string) {
    to = to.trim();
    assertBriefIdentitySafe({ id, to, token, capacity, author: this.engine.author });
    assertBriefBudget(tokenBudget);
    if (!to || to === this.engine.author) throw new SettingsRefusal('swarm_input_invalid', 'Supply a different nonempty --to agent.');
    const order = capacityOrder(capacity);
    /** Prepare the exact packet in preflight and again from the live ownership revision. */
    const prepare = async (item: Record<string, unknown>, history: NativeHistory) => {
      await this.assertContinuationActive(item);
      const effectiveToken = token ?? (typeof item.swarm_token === 'string' ? item.swarm_token : undefined);
      const retry = ['--continuation', '--to', to, '--token-budget', String(tokenBudget), ...(effectiveToken === undefined ? [] : ['--token', effectiveToken])];
      const { capacity: existing } = laneCapacityState(item, Date.now());
      const admission = await admitCapacity(this.engine, order, String(item.id), 'brief', retry, existing);
      return buildContinuation(this.engine, item, to, this.nextToken(item), tokenBudget, admission?.capacity ?? null, history);
    };
    const { pmRoot, repo, author } = this.engine;
    const preview = await inspectItem(pmRoot, repo, id);
    if (preview !== null) {
      this.assertFence(preview.item, token);
      assertPrivatePathSafe({ ...preview.item, body: preview.body }, 'document');
      const { item, history } = await this.nativeContinuationSnapshot(preview.item.id);
      this.assertFence(item, token);
      assertPrivatePathSafe(item, 'document');
      await prepare(item, history);
    }
    // Packing complete Git evidence can starve the renewal timer. Retain the
    // live process pin while still checking both generations and the item CAS.
    return withSwarmLease(pmRoot, author, async lease => {
      const local = await inspectItem(pmRoot, repo, id);
      if (local !== null) this.assertFence(local.item, token);
      const hasBoundRevision = typeof this.engine.client.readItemRevision === 'function';
      const snapshot = local !== null && hasBoundRevision ? await this.nativeContinuationSnapshot(local.item.id, id) : await this.fence(id, token);
      this.assertFence(snapshot.item, token);
      const { item } = snapshot;
      const history = 'history' in snapshot ? snapshot.history : await readNativeHistory(pmRoot, String(item.id));
      const historyHead = history.head();
      if ('historyHead' in snapshot) assertMatchingHistoryHead(historyHead, snapshot.historyHead);
      const packet = await prepare(item, history);
      const capacity = advanceCapacity(item, packet.capacity);
      const fields = ['swarm_token=' + packet.token, 'swarm_claimed_at=' + new Date().toISOString(), 'swarm_handoff=' + JSON.stringify(packet), ...capacity.field];
      await lease.write(() => commitItemMutation({ id: packet.id, item, options: {
        author: this.engine.author, force: true, assignee: packet.to, field: fields, unset: capacity.unset,
        comment: ['Swarm continuation transferred to ' + packet.to],
      } }, admitted => this.engine.client.update(admitted.id, admitted.options), { history: historyHead, generation: { token: item.swarm_token } }));
      this.tokens.delete(packet.id);
      return packet;
    }, { allowBlocking: true });
  }

  /** Capture a compact snapshot and append its transfer evidence in the same transaction. */
  private async transfer(item: Record<string, unknown>, to: string | undefined, note: string, lease?: Lease, history?: ItemHistoryHead, command: 'handoff' | 'reclaim' = 'handoff', onCommitted?: (hash: string) => void) {
    assertCloseIntentSettled(this.engine, item);
    const id = String(item.id); const token = this.nextToken(item); const at = new Date().toISOString();
    const retained = to === undefined ? undefined : item[LANE_CAPACITY_FIELD];
    const binding = (await admitCapacity(this.engine, [], id, command, [], retained))?.capacity;
    let files: string[];
    try { files = itemFootprint(item); }
    catch { throw new SettingsRefusal('swarm_input_invalid', 'Repair foreign footprint declarations before transferring this item.'); }
    const comments = ((item.comments as { text: string; author: string; created_at: string }[] | undefined) ?? []).slice(-3).map(row => ({ ...row, text: row.text.slice(0, 1024) }));
    const context = { id, title: item.title, status: item.status, priority: item.priority, files: files.slice(0, 50), files_omitted: Math.max(0, files.length - 50), comments, from: item.assignee, to: to ?? null, token, note, at };
    const statuses = resolveRuntimeStatusRegistry((await readSettings(this.engine.pmRoot)).schema);
    assertPrivatePathSafe(context);
    const capacity = advanceCapacity(item, binding, to === undefined ? ['assignee', 'swarm_handoff'] : []);
    if (lease !== undefined) await lease.write(() => commitItemMutation({ id, options: {
      author: this.engine.author, force: true, ...(to === undefined ? { status: statuses.open_status } : { assignee: to }),
      unset: capacity.unset,
      field: [`swarm_token=${token}`, `swarm_claimed_at=${at}`, ...capacity.field, ...(to === undefined ? [] : [`swarm_handoff=${JSON.stringify(context)}`])],
      comment: [note],
    }, item }, admitted => this.engine.client.update(admitted.id, admitted.options), {
      history: history!, onCommitted: onCommitted === undefined ? undefined : (_before, after) => onCommitted(hashDocument(after)),
    }));
    if (lease !== undefined) this.tokens.delete(id);
    return { id, previous_owner: item.assignee, agent: to ?? null, token, context };
  }

  /** Preview or recover stale swarm work, preserving unrelated owners and workflow states. */
  async reclaim(staleAfter: number, to?: string, dryRun?: boolean, parent?: string): Promise<ReclaimReceipt<HandoffReceipt>>;
  /** Transfer stale work and read its committed generation within the caller's budget. */
  async reclaim(staleAfter: number, to: string, dryRun: false, parent: string | undefined, options: ReclaimDigestOptions): Promise<ReclaimReceipt<DigestRecovery>>;
  /** Share eligibility, admission and transfer between legacy reclaim and opt-in digest requests. */
  async reclaim(staleAfter: number, to?: string, dryRun = false, parent?: string, options?: ReclaimDigestOptions): Promise<ReclaimReceipt<HandoffReceipt | DigestRecovery>> {
    assertPrivatePathSafe({ to, parent, author: this.engine.author });
    to = to?.trim();
    if (!Number.isFinite(staleAfter) || staleAfter <= 0 || (to !== undefined && !to)) throw new Error('reclaim requires --stale-after as positive seconds and a nonempty optional --to');
    const tokenBudget = options?.tokenBudget ?? 1600;
    if (options !== undefined) {
      if (options.resumeDigest !== true || to === undefined || dryRun) throw new SettingsRefusal('swarm_input_invalid', 'Use --resume-digest with --to on an applied reclaim.');
      assertBriefBudget(tokenBudget);
      // An older host can transfer the claim but never certify its digest. Refuse before the claim moves.
      if (typeof this.engine.client.readItemRevision !== 'function') throw new SettingsRefusal('swarm_sdk_mismatch', 'Use PM CLI/SDK 2026.11.4 or newer for --resume-digest, or reclaim without it.');
    }
    /** Share eligibility and fresh-snapshot checks between preview and mutation. */
    const evaluate = async (lease?: Lease) => {
      const statuses = resolveRuntimeStatusRegistry((await readSettings(this.engine.pmRoot)).schema);
      const recovered: (HandoffReceipt | DigestRecovery)[] = []; const refused: ReclaimReceipt<never>['refused'] = [];
      for (const row of (await this.engine.corpus()).items) {
        if (isControlRecord(row) || !row.assignee?.trim() || statusIsTerminal(row.status, statuses) || (parent !== undefined && row.parent !== parent)) continue;
        if (row.assignee === this.engine.author) continue;
        if (row.swarm_token === undefined && row.swarm_claimed_at === undefined && row.swarm_branch === undefined) continue;
        if (row.status !== statuses.open_status && row.status !== statuses.in_progress_status) { refused.push({ id: row.id, reason: 'Workflow status is outside open or in-progress work; preserve it for explicit review' }); continue; }
        const recorded = typeof row.swarm_claimed_at === 'string' ? row.swarm_claimed_at : row.updated_at;
        const observed = readRuntime<{ heartbeat: string }>(heartbeatPath(this.engine.pmRoot, row.assignee))?.heartbeat;
        const times = [recorded, observed].map(value => value === undefined ? NaN : Date.parse(value)).filter(Number.isFinite);
        if (times.length === 0) { refused.push({ id: row.id, reason: 'No valid claim or heartbeat timestamp; repair liveness evidence before reclaiming' }); continue; }
        if (Date.now() - Math.max(...times) < staleAfter * 1000) continue;
        const recovery = await recoveryItem(this.engine.client, row, refused, this.engine.pmRoot, this.engine.repo);
        if (recovery === undefined) continue;
        const { item, historyHead, version } = recovery;
        if (decimalFencingGeneration(item.swarm_token) === undefined) { refused.push({ id: row.id, reason: 'Malformed swarm_token; repair the fencing generation before reclaiming' }); continue; }
        try {
          const stopped = interruptionRefusal(item);
          if (stopped !== undefined) throw stopped;
          const laneRefusal = gitLanePoolRefusal(item.swarm_branch, to);
          if (laneRefusal !== undefined) { refused.push({ id: row.id, reason: laneRefusal }); continue; }
          const renewed = readRuntime<{ heartbeat: string }>(heartbeatPath(this.engine.pmRoot, row.assignee))?.heartbeat;
          if (renewed !== undefined && Date.now() - Date.parse(renewed) < staleAfter * 1000) continue;
          const note = `Swarm reclaim: previous owner ${row.assignee}; last heartbeat ${renewed ?? observed ?? 'not recorded'}; previous token ${String(row.swarm_token ?? '0')}; destination ${to ?? 'pool'}; claim baseline ${recorded}`;
          let committedHash: string | undefined;
          const transfer = await this.transfer(item, to, note, lease, historyHead, 'reclaim', options === undefined ? undefined : hash => { committedHash = hash; });
          if (options === undefined) recovered.push(transfer);
          else {
            const { id, token } = transfer;
            const generation = { id, agent: to!, token, version: version + 1 };
            recovered.push({ id, agent: generation.agent, token, ...await readResumeDigest(this.engine, generation, committedHash, historyHead, tokenBudget) });
          }
        }
        catch (error) {
          if (error instanceof CapacityRefusal) {
            refused.push({ ...error.details, id: row.id, code: error.code, reason: error.remedy });
            continue;
          }
          if (!(error instanceof SettingsRefusal)) throw error;
          refused.push(error.code === 'swarm_superseded' ? { id: row.id, code: error.code, reason: 'superseded: Native history advanced; preserve the peer claim and refresh before recovery' } : error.code === 'swarm_close_transfer_refused' ? { id: row.id, code: error.code, reason: error.message } : { id: row.id, reason: 'Unsafe foreign context; replace private locations with project-relative references before recovery' });
        }
      }
      return { dry_run: dryRun, recovered, refused };
    };
    // Keep the live pin if synchronous projection and privacy checks delay a renewal.
    return dryRun ? evaluate() : withSwarmLease(this.engine.pmRoot, this.engine.author, evaluate, options === undefined ? undefined : { allowBlocking: true });
  }

  /** Close through native core once; interrupted or terminal work requires explicit inspection. */
  async close(id: string, note: string, token?: string) {
    return completeClaim(this.engine, id, note, token, this.tokens);
  }

}
