import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHistoryEntry, estimatePmOutputTokens, getHistoryPath, getItemAt, readHistoryEntries } from '@unbrained/pm-cli/sdk';
import { decodeToon, encodeToon } from '@unbrained/pm-cli/sdk/testing';
import { Capacities, SharedTracker, Swarm } from '../index.ts';
import type { ContinuationPacket } from '../index.ts';
import { sharedFixture } from './shared-helpers.ts';
import { fixture } from './helpers.ts';
import { join } from 'node:path';
import syncFilesystem, { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import filesystem from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { fixtureGit as git } from './git-helpers.ts';
import { declareService } from './privacy-mutations.ts';
import { withItemMutationObserver } from '../src/settings.ts';
import { packBrief } from '../src/assignment-brief.ts';

/** Declare and admit a capacity through the native SDK for fixture use. */
async function enableCapacity(capacity: Capacities, name: string) {
  await capacity.run(name, { action: 'declare', limit: 100, unit: 'percent', window: '7d', resetsAt: new Date(Date.now() + 3_600_000).toISOString() });
  await capacity.run(name, { action: 'policy', else: 1 });
}

/** Freeze the legacy envelope and render order around independently specified evidence. */
function assertPacketBytes(actual: ContinuationPacket, identity: Omit<ContinuationPacket, 'acceptance_state' | 'context' | 'omission_receipt'>, work: ContinuationPacket['context']) {
  const { id, from, to, token, token_budget, claim_started_at, interruption, capacity, ...gitEvidence } = identity;
  const envelope: ContinuationPacket = { id, from, to, token, token_budget, claim_started_at, interruption, capacity,
    acceptance_state: 'unverified', ...gitEvidence, context: {}, omission_receipt: {} };
  const expected = packBrief(envelope, work);
  assert.equal(JSON.stringify(actual), JSON.stringify(expected));
  assert.equal(encodeToon(actual), encodeToon(expected));
}

test('1,000-revision continuation preparation opens or reads native history at most twice', async t => {
  const f = await sharedFixture(t);
  const id = await f.item(['src/initial.ts']);
  const { token } = await f.shared.start(id);
  const path = getHistoryPath(f.pmRoot, id);
  const starting = (await readHistoryEntries(path, id)).length;
  const { document } = await getItemAt(id, String(starting), { pmRoot: f.pmRoot });
  // SDK-sealed neutral records keep setup cheap while leaving nine real evidence edits to replay.
  const neutral = createHistoryEntry({ nowIso: new Date().toISOString(), author: 'shared-test', op: 'update', before: document, after: document });
  appendFileSync(path, `${JSON.stringify(neutral)}\n`.repeat(1_000 - starting - 9));
  for (let edit = 1; edit <= 9; edit++) await f.client.comments(id, { add: `Public progress ${edit}` });
  const entries = await readHistoryEntries(path, id);
  assert.equal(entries.length, 1_000);

  let preparing = true;
  const readsByPhase = { preview: 0, leased: 0 };
  const pin = join(f.pmRoot, 'runtime/swarm/operation-pin.json');
  let writerReads = 0;
  const probes = (['open', 'readFile'] as const).map(method => t.mock.method(filesystem, method, new Proxy(filesystem[method], {
    apply(target, receiver, args: unknown[]) {
      if (args[0] === path && (method === 'readFile' || args[1] === 'r')) {
        if (preparing) readsByPhase[existsSync(pin) ? 'leased' : 'preview']++;
        else writerReads++;
      }
      return Reflect.apply(target, receiver, args);
    },
  })));
  syncBuiltinESMExports();
  const started = performance.now();
  let prepared = 0;
  let packet: ContinuationPacket;
  try {
    packet = await withItemMutationObserver(boundary => {
      if (boundary === 'admitted') { preparing = false; prepared = performance.now(); }
    }, () => f.shared.continuation(id, 'receiver', token, 1_000));
  } finally {
    for (const probe of probes) probe.mock.restore();
    syncBuiltinESMExports();
  }
  const reads = readsByPhase.preview + readsByPhase.leased;
  t.diagnostic(`${reads} preparation reads in ${Math.round(prepared - started)} ms, ${reads + writerReads} total reads in ${Math.round(performance.now() - started)} ms`);
  assertPacketBytes(packet, { id, from: 'shared-test', to: 'receiver', token: '2', token_budget: 1_000,
    claim_started_at: entries[starting - 1].ts, interruption: null, capacity: null }, {
    title: 'Shared work', activity: entries.slice(-9).map(({ ts: at }, index) => ({ text: `Public progress ${index + 1}`, at, kind: 'comment', action: 'added' })),
    files: ['src/initial.ts'],
  });
  assert.ok(reads > 0 && reads <= 2, `expected at most two preparation reads, got ${reads}`);
  assert.deepEqual(readsByPhase, { preview: 1, leased: 1 });
  assert.ok(writerReads >= 1, 'the native writer must still check its CAS');
  assert.equal(packet.context.activity?.length, 9);
});

test('continuation projects peer evidence added after preflight and before taking the lease', async t => {
  const f = await sharedFixture(t);
  const id = await f.item();
  const { token } = await f.shared.start(id);
  const pin = join(f.pmRoot, 'runtime/swarm/operation-pin.json');
  let inserted = false;
  const probe = t.mock.method(syncFilesystem, 'linkSync', new Proxy(syncFilesystem.linkSync, {
    apply(target, receiver, args: unknown[]) {
      if (!inserted && args[1] === pin) {
        inserted = true;
        f.run('comments', id, '--add', 'Peer work after preview');
      }
      return Reflect.apply(target, receiver, args);
    },
  }));
  syncBuiltinESMExports();
  try {
    const packet = await f.shared.continuation(id, 'receiver', token);
    assert.equal(inserted, true);
    assert.deepEqual(packet.context.activity?.map(row => row.text), ['Peer work after preview']);
  } finally { probe.mock.restore(); syncBuiltinESMExports(); }
});

test('continuation native writer refuses same-document progress after preparation', async t => {
  const f = await sharedFixture(t);
  const id = await f.item();
  const { token } = await f.shared.start(id);
  const path = getHistoryPath(f.pmRoot, id);
  const entries = await readHistoryEntries(path, id);
  const { document } = await getItemAt(id, String(entries.length), { pmRoot: f.pmRoot });
  const peer = createHistoryEntry({ nowIso: new Date().toISOString(), author: 'peer', op: 'update', before: document, after: document, message: 'Peer history progress' });
  let injected = false;
  await assert.rejects(withItemMutationObserver(boundary => {
    if (boundary === 'admitted' && !injected) { injected = true; appendFileSync(path, `${JSON.stringify(peer)}\n`); }
  }, () => f.shared.continuation(id, 'receiver', token)), { code: 'swarm_superseded' });
  assert.equal(injected, true);
  assert.deepEqual(await readHistoryEntries(path, id), [...entries, peer]);
  const { item } = await f.client.get(id);
  assert.equal(item.assignee, 'shared-test');
  assert.equal(item.swarm_token, token);
});

test('a later selected revision cannot hide an invalid earlier continuation replay', async t => {
  const f = await sharedFixture(t);
  const id = await f.item();
  const { token } = await f.shared.start(id);
  await f.client.comments(id, { add: 'First selected revision' });
  await f.client.comments(id, { add: 'Later selected revision' });
  const path = getHistoryPath(f.pmRoot, id);
  const entries = await readHistoryEntries(path, id);
  entries[entries.length - 2].after_hash = '0'.repeat(64);
  writeFileSync(path, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  const original = readFileSync(path);
  await assert.rejects(getItemAt(id, String(entries.length - 1), { pmRoot: f.pmRoot }), /History cannot be replayed/);
  await assert.rejects(f.shared.continuation(id, 'receiver', token), /History cannot be replayed/);
  assert.deepEqual(readFileSync(path), original);
  assert.equal((await f.client.get(id, { fields: 'assignee' })).item.assignee, 'shared-test');
});

test('non-Git continuation transfers the fence and ordered post-claim work within both formats', async t => {
  const f = await sharedFixture(t);
  const capacity = new Capacities(f.shared.engine);
  await enableCapacity(capacity, 'first');
  await enableCapacity(capacity, 'second');
  const id = await f.item(['src/initial.ts']);
  await f.client.update(id, { acceptanceCriteria: 'Parser handles empty inputs' });
  await f.client.update(id, { comment: ['Existing context before claim'] });
  const { token } = await f.shared.start(id, {}, true, 'first');
  await f.client.files(id, { add: ['src/linked.ts'] });
  await f.client.update(id, { comment: ['Implemented parser path'] });
  await f.shared.sync(id, true, ['src/synced.ts'], token);
  await f.client.run('test', { id, options: { add: ['command=node --test test/parser.test.ts'] } });
  const stop = f.run('swarm', 'interrupt', id, '--token', token, '--capacity', 'first', '--reason', 'capacity_exhausted');
  const getHistory = () => readHistoryEntries(getHistoryPath(f.pmRoot, id), id);
  const before = await getHistory();
  const count = before.length;
  const options = ['swarm', 'brief', id, '--continuation', '--to', 'receiver', '--token', token, '--capacity', 'second'];
  const tooSmall = f.cli(...options, '--token-budget', '1', '--json');
  assert.equal(tooSmall.status, 2);
  assert.match(tooSmall.stdout + tooSmall.stderr, /Increase --token-budget/);
  assert.equal((await getHistory()).length, count);
  const packet = f.run(...options, '--token-budget', '1000') as unknown as ContinuationPacket;
  assert.equal(packet.token, '2');
  assert.equal(packet.capacity, 'second');
  assert.equal(packet.interruption?.capacity, 'first');
  assert.equal(packet.context.acceptance_criteria, 'Parser handles empty inputs');
  assert.equal(packet.acceptance_state, 'unverified');
  assert.deepEqual(packet.context.activity?.map(row => row.kind), ['linked_file', 'comment', 'synced_path', 'test']);
  assert.deepEqual(packet.context.files, ['src/initial.ts', 'src/linked.ts', 'src/synced.ts']);
  const [linked, comment, sync, linkedTest] = before.slice(-5);
  const claim = before.find(entry => entry.patch.some(change => change.path === '/metadata/swarm_token' && change.value === token))!;
  assertPacketBytes(packet, { id, from: 'shared-test', to: 'receiver', token: '2', token_budget: 1_000,
    claim_started_at: claim.ts, interruption: stop.interruption as ContinuationPacket['interruption'], capacity: 'second' }, {
    acceptance_criteria: 'Parser handles empty inputs', title: 'Shared work', activity: [
      { path: 'src/linked.ts', at: linked.ts, kind: 'linked_file', action: 'added' },
      { text: 'Implemented parser path', at: comment.ts, kind: 'comment', action: 'added' },
      { path: 'src/synced.ts', at: sync.ts, kind: 'synced_path', action: 'added' },
      { command: 'node --test test/parser.test.ts', at: linkedTest.ts, kind: 'test', action: 'added' },
    ], files: ['src/initial.ts', 'src/linked.ts', 'src/synced.ts'],
  });
  assert.doesNotMatch(JSON.stringify(packet.context.activity), /initial.ts|Existing context/);
  const bytes = Math.max(Buffer.byteLength(JSON.stringify(packet)), Buffer.byteLength(encodeToon(packet)));
  assert.ok(estimatePmOutputTokens(bytes + 1) <= 1000);
  assert.equal((await getHistory()).length, count + 1);
  assert.equal((await f.client.get(id)).item.assignee, 'receiver');
  assert.equal((await capacity.run('first')).reported_exhausted, true);
  assert.equal((await capacity.run('second')).active_lanes, 1);
  await assert.rejects(f.shared.heartbeat(id, token), /swarm_stale_fence/);
  const incoming = f.run('swarm', 'next', '--agent', 'receiver');
  assert.deepEqual(incoming.context, packet);

  const read = ['swarm', 'brief', id, '--continuation'];
  const committedHistory = await getHistory();
  assert.deepEqual(f.run(...read, '--agent', 'receiver', '--token', packet.token), packet);
  const toon = f.cli(...read, '--agent', 'receiver', '--token', packet.token, '--output-format', 'toon');
  assert.equal(toon.status, 0, toon.stderr);
  assert.deepEqual(decodeToon(toon.stdout), packet);
  for (const [agent, fence] of [['shared-test', packet.token], ['receiver', token]]) {
    const refused = f.cli(...read, '--agent', agent, '--token', fence, '--json');
    assert.equal(refused.status, 2);
    assert.match(refused.stdout + refused.stderr, /swarm_stale_fence/);
  }
  const smallReplay = f.cli(...read, '--agent', 'receiver', '--token', packet.token, '--token-budget', '1', '--json');
  assert.equal(smallReplay.status, 2);
  assert.match(smallReplay.stdout + smallReplay.stderr, /Increase --token-budget/);
  assert.deepEqual(await getHistory(), committedHistory);
});

test('the stopped owner can read the live continuation without transferring the claim', async t => {
  const f = await sharedFixture(t);
  await enableCapacity(new Capacities(f.shared.engine), 'first');
  const id = await f.item(['src/initial.ts']);
  const { token } = await f.shared.start(id, {}, true, 'first');
  f.run('swarm', 'interrupt', id, '--token', token, '--capacity', 'first', '--reason', 'capacity_exhausted');
  const getHistory = () => readHistoryEntries(getHistoryPath(f.pmRoot, id), id);
  const history = await getHistory();
  const packet = f.run('swarm', 'brief', id, '--agent', 'shared-test', '--token', token, '--continuation') as unknown as ContinuationPacket;
  assert.equal(packet.from, 'shared-test');
  assert.equal(packet.to, 'shared-test');
  assert.equal(packet.token, token);
  assert.equal(packet.interruption?.reason, 'capacity_exhausted');
  assert.deepEqual(await getHistory(), history);
});

test('Git continuation includes the lane commits and both tracked and untracked edits', async t => {
  const f = await fixture(t);
  const id = await f.item(['tracked.ts']);
  f.write('tracked.ts', 'base\n');
  f.save(['tracked.ts', '.agents/pm']);
  const lane = await f.swarm.start(id);
  const history = await readHistoryEntries(getHistoryPath(f.pmRoot, id), id);
  const claim = history.find(entry => entry.op === 'claim')!;
  f.write('tracked.ts', 'committed\n', lane.worktree);
  const revision = f.save(['tracked.ts'], lane.worktree);
  f.write('tracked.ts', 'uncommitted\n', lane.worktree);
  f.write('new dir/untracked.ts', 'untracked\n', lane.worktree);
  const shared = new SharedTracker(f.swarm);
  const packet = await shared.continuation(id, 'receiver', undefined, 800);
  assertPacketBytes(packet, { id, from: 'swarm-test', to: 'receiver', token: '1', token_budget: 800,
    claim_started_at: claim.ts, interruption: null, capacity: null, git_worktree_available: true }, {
    title: 'Fixture work', files: ['tracked.ts'], commits: [revision], uncommitted_paths: ['tracked.ts', join('new dir', 'untracked.ts')],
  });
  assert.equal(packet.git_worktree_available, true);
  assert.deepEqual(packet.context.commits, [revision]);
  assert.deepEqual(packet.context.uncommitted_paths, ['tracked.ts', join('new dir', 'untracked.ts')]);
  assert.equal((await f.client.get(id)).item.swarm_branch, lane.branch);
  assert.equal((await f.client.get(id)).item.assignee, 'receiver');
  const receiver = new SharedTracker(new Swarm(f.repo, f.pmRoot, f.client, 'receiver'));
  assert.deepEqual(await receiver.readContinuation(id, packet.token), packet);
});

test('continuation read uses current evidence after an ordinary handoff and requires a native fence', async t => {
  const f = await sharedFixture(t);
  const id = await f.item(['src/initial.ts']);
  const receiver = new SharedTracker(new Swarm(f.repo, f.pmRoot, f.client, 'receiver'));
  await assert.rejects(receiver.readContinuation(id, 'invalid'), /Supply the decimal --token/);
  await f.client.claim(id, { author: 'receiver' });
  await assert.rejects(receiver.readContinuation(id, '1'), /swarm_stale_fence/);
  await f.client.release(id, { author: 'receiver' });
  const claim = await f.shared.start(id);
  const handoff = await f.shared.handoff(id, 'receiver', 'Ordinary handoff', claim.token);
  const packet = await receiver.readContinuation(id, handoff.token, 600);
  assert.equal(packet.from, 'receiver');
  assert.equal(packet.token_budget, 600);
  assert.deepEqual(packet.context.files, ['src/initial.ts']);
  declareService(f);
  await assert.rejects(receiver.readContinuation(id, handoff.token), /local tracker with native history/);
  // Service-capable discovery must keep the bound client's authoritative read path.
  assert.equal((await receiver.continuation(id, 'third', handoff.token)).to, 'third');
});


test('review missing registered Git checkout leaves continuation and status readable', async t => {
  const f = await fixture(t);
  await enableCapacity(new Capacities(f.swarm), 'runner');
  const id = await f.item(['tracked.ts']);
  const lane = await f.swarm.start(id, {}, true, 'runner');
  f.write('tracked.ts', 'committed work\n', lane.worktree);
  const revision = f.save(['tracked.ts'], lane.worktree);
  const shared = new SharedTracker(f.swarm);
  const healthy = await f.item(['healthy.ts']);
  await f.swarm.start(healthy);
  const statusRow = async () => {
    const { lanes } = await f.swarm.status();
    assert.equal(lanes.find(row => row.id === healthy)?.git_worktree_available, true);
    return lanes.find(row => row.id === id)!;
  };
  assert.equal((await statusRow()).git_worktree_available, true);
  const gitFile = join(lane.worktree!, '.git');
  const link = readFileSync(gitFile);
  for (const corrupt of [true, false]) {
    try {
      if (corrupt) writeFileSync(gitFile, 'invalid Git registration\n');
      else {
        unlinkSync(gitFile);
        symlinkSync('.git', gitFile);
      }
      assert.equal((await statusRow()).git_worktree_unavailable_reason, 'checkout_unreadable');
      const packet = await shared.readContinuation(id, lane.token);
      assert.equal(packet.git_worktree_available, false);
      assert.equal(packet.git_worktree_unavailable_reason, 'checkout_unreadable');
      assert.deepEqual(packet.context.commits, [revision]);
      assert.equal(packet.context.uncommitted_paths, undefined);
    } finally {
      if (!corrupt) unlinkSync(gitFile);
      writeFileSync(gitFile, link);
    }
  }
  const index = git(lane.worktree!, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  const savedIndex = readFileSync(index);
  try {
    writeFileSync(index, 'invalid index\n');
    const packet = await shared.readContinuation(id, lane.token);
    assert.equal(packet.git_worktree_unavailable_reason, 'checkout_unreadable');
    assert.deepEqual(packet.context.commits, [revision]);
  } finally { writeFileSync(index, savedIndex); }
  renameSync(lane.worktree!, join(f.root, 'offline-checkout'));
  assert.match(git(f.repo, ['worktree', 'list', '--porcelain']), new RegExp('branch refs/heads/' + lane.branch));
  const read = await shared.readContinuation(id, lane.token);
  assert.equal(read.git_worktree_available, false);
  assert.deepEqual(read.context.commits, [revision]);
  assert.equal(read.context.uncommitted_paths, undefined);
  const missing = await statusRow();
  assert.equal(missing.git_worktree_available, false);
  assert.equal(missing.git_worktree_unavailable_reason, 'checkout_missing');
  assert.deepEqual(missing.changed_files, ['tracked.ts']);
  mkdirSync(lane.worktree!);
  writeFileSync(join(lane.worktree!, 'ordinary.txt'), 'Replacement directory\n');
  assert.equal((await statusRow()).git_worktree_available, false);
  const replacement = await shared.readContinuation(id, lane.token);
  assert.equal(replacement.git_worktree_available, false);
  assert.deepEqual(replacement.context.commits, [revision]);
  assert.equal(replacement.context.uncommitted_paths, undefined);
  git(lane.worktree!, ['init', '-b', lane.branch]);
  assert.equal((await statusRow()).git_worktree_unavailable_reason, 'checkout_mismatch');
  rmSync(join(lane.worktree!, '.git'), { recursive: true });
  const transferred = await shared.continuation(id, 'receiver', lane.token);
  assert.equal(transferred.git_worktree_available, false);
  assert.deepEqual(transferred.context.commits, [revision]);
});
