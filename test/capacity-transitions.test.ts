import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mutateItem, readSettings } from '@unbrained/pm-cli/sdk';
import { Capacities, CapacityRefusal, interruptLane, SharedTracker, Swarm, withItemMutationObserver } from '../index.ts';
import { CAPACITY_TAG, LANE_CAPACITY_FIELD } from '../src/capacity.ts';
import { interruptions } from '../src/interruption.ts';
import { RESOURCE_TAG } from '../src/resources.ts';
import { readItemHistoryHead } from '../src/settings.ts';
import { runProcess } from './process-helpers.ts';
import { fixture } from './helpers.ts';
import { sharedFixture } from './shared-helpers.ts';

const bindings = ['live', 'exhausted', 'orphaned', 'unbound', 'null'] as const;
type Binding = typeof bindings[number];
const transitions = ['shared start', 'Git start', 'next', 'heartbeat', 'handoff', 'continuation with capacity',
  'continuation without capacity', 'interrupt', 'reclaim to pool', 'reclaim to agent', 'close', 'window reset',
  're-declare', 'policy change', 'native terminal edit'] as const;
type Transition = typeof transitions[number];

/** Execute the actual tracker operation with the fixture's current claimant. */
async function transitionLane(action: Transition, context: {
  owner: SharedTracker;
  receiver: SharedTracker;
  capacity: Capacities;
  id: string;
  token: string;
  capacityId: string;
  finishWindow: () => void;
  declareWindow: () => Promise<unknown>;
}) {
  const { owner, receiver, capacity, id, token, capacityId, finishWindow, declareWindow } = context;
  switch (action) {
    case 'shared start': return owner.start(id);
    case 'Git start': return owner.engine.start(id);
    case 'next': return owner.next();
    case 'heartbeat': return owner.heartbeat(id, token);
    case 'handoff': return owner.handoff(id, receiver.engine.author, 'Public checkpoint', token);
    case 'continuation with capacity': return owner.continuation(id, receiver.engine.author, token, 800, 'spare');
    case 'continuation without capacity': return owner.continuation(id, receiver.engine.author, token);
    case 'interrupt': return interruptLane(owner.engine, id, token, 'runner', 'capacity_exhausted');
    case 'reclaim to pool': return receiver.reclaim(0.001);
    case 'reclaim to agent': return receiver.reclaim(0.001, receiver.engine.author);
    case 'close': return owner.close(id, 'Fixture complete', token);
    case 'window reset': finishWindow(); return capacity.run('runner');
    case 're-declare': finishWindow(); return declareWindow();
    case 'policy change': return capacity.run('runner', { action: 'policy', else: 0 });
    case 'native terminal edit': return owner.engine.client.update(capacityId, { status: 'canceled' });
  }
}

/** Define the expected refusal without consulting the operation or its capacity read model. */
function expectedRefusal(action: Transition, binding: Binding) {
  if (action === 'interrupt' && binding !== 'live' && binding !== 'exhausted') return 'capacity_invalid';
  if (binding === 'exhausted' && ['shared start', 'Git start', 'next', 'handoff', 'reclaim to pool', 'reclaim to agent'].includes(action)) return 'capacity_exhausted';
  return undefined;
}

/** Declare an independent capacity for a targeted transition row. */
async function declareCapacity(capacity: Capacities, name: string, resetsAt: string, lanes = 1, window = '7d') {
  await capacity.run(name, { action: 'declare', limit: 100, unit: 'percent', window, resetsAt });
  await capacity.run(name, { action: 'policy', else: lanes });
}

/** Transfer an explicitly bound runner lane to the fixture's receiver. */
async function handoffRunnerLane(f: Awaited<ReturnType<typeof sharedFixture>>, id: string) {
  const { token } = await f.shared.start(id, {}, true, 'runner');
  return f.shared.handoff(id, 'receiver', 'Public checkpoint', token);
}

/** Set the capacity decision clock for one isolated matrix row. */
function mockCapacityClock(cell: TestContext, now: () => number) {
  const clock = cell.mock.method(Date, 'now', now);
  cell.after(() => clock.mock.restore());
}

for (const addSkill of [false, true]) {
  const scenario = addSkill ? 'refuses a skill added before the fence' : 'resumes a qualified handoff without a native write';
  test('scheduled handoff ' + scenario, async t => {
    const f = await sharedFixture(t);
    const receiver = new SharedTracker(new Swarm(f.repo, f.pmRoot, f.client, 'receiver'));
    await declareCapacity(new Capacities(f.shared.engine), 'runner', new Date(Date.now() + 3_600_000).toISOString());
    const id = await f.item(['src/fenced-skills.ts']);
    await f.client.update(id, { addTags: ['skill:ts'] });
    const handoff = await handoffRunnerLane(f, id);
    const before = await readItemHistoryHead(f.pmRoot, id);
    let expected = before;
    if (addSkill) {
      const ready = receiver.engine.readyCandidates.bind(receiver.engine);
      t.mock.method(receiver.engine, 'readyCandidates', async (...args: Parameters<typeof ready>) => {
        const discovery = await ready(...args);
        await f.client.update(id, { author: 'receiver', addTags: ['skill:rust'] });
        expected = await readItemHistoryHead(f.pmRoot, id);
        return discovery;
      }, { times: 1 });
    }
    const resume = () => receiver.schedule({ skills: ['ts'] });
    if (addSkill) await assert.rejects(resume, { code: 'schedule_skills' });
    else {
      const resumed = await resume();
      assert.equal(resumed.selected, id);
      assert.equal(resumed.token, handoff.token);
      assert.equal(resumed.capacity, 'runner');
    }
    assert.equal(expected.length, before.length + Number(addSkill));
    assert.deepEqual(await readItemHistoryHead(f.pmRoot, id), expected);
  });
}

test('capacity transitions keep every field coherent', async t => {
  for (const action of transitions) for (const binding of bindings) {
    await t.test(action + ' / ' + binding, async cell => {
      const f = action === 'Git start' ? await fixture(cell) : await sharedFixture(cell);
      const engine = 'swarm' in f ? f.swarm : f.shared.engine;
      const initialOwner = new SharedTracker(engine);
      const receiver = new SharedTracker(new Swarm(f.repo, f.pmRoot, f.client, 'receiver'));
      const fresh = new SharedTracker(new Swarm(f.repo, f.pmRoot, f.client, 'fresh-worker'));
      let now = Date.now();
      const reset = now + 3_600_000;
      const redeclaredReset = reset + 3_600_000;
      mockCapacityClock(cell, () => now);
      const capacity = new Capacities(engine);
      /** Keep a full one-lane pool meaningful for the fresh-worker check below. */
      const declare = (name: string, at: number) => capacity.run(name, {
        action: 'declare', limit: 100, unit: 'percent', window: '7d', resetsAt: new Date(at).toISOString(),
      });
      for (const name of ['runner', 'spare']) {
        await declare(name, reset);
        await capacity.run(name, { action: 'policy', else: 1 });
      }
      const corpus = await engine.corpus();
      const capacityId = corpus.items.find(item => item.tags.includes(CAPACITY_TAG) && item.id.endsWith('-runner'))!.id;
      const id = await f.item(['src/target.ts']);
      const claim = await initialOwner.start(id);
      const claimToken = action === 'next'
        ? (await initialOwner.handoff(id, 'receiver', 'Public checkpoint', claim.token)).token : claim.token;
      const owner = action === 'next' ? receiver : initialOwner;
      const orphan = action === 'shared start' ? 'retired-provider' : 'missing-provider';
      if (binding === 'orphaned' && orphan === 'retired-provider') {
        await declare(orphan, reset);
        const retired = (await engine.corpus()).items.find(item => item.id.endsWith('-' + orphan))!;
        await f.client.update(retired.id, { status: 'canceled' });
      }
      const initial = ({ live: 'runner', exhausted: 'runner', orphaned: orphan, unbound: undefined, null: null })[binding];
      if (initial !== undefined) {
        await mutateItem({
          pmRoot: f.pmRoot, settings: await readSettings(f.pmRoot), id, op: 'update', author: owner.engine.author,
          extensionFieldNames: [LANE_CAPACITY_FIELD],
          mutate(document) {
            const metadata: Record<string, unknown> = document.metadata;
            metadata[LANE_CAPACITY_FIELD] = initial;
            return { changedFields: [LANE_CAPACITY_FIELD] };
          },
        });
        assert.equal((await f.client.get(id, { depth: 'full' })).item[LANE_CAPACITY_FIELD], initial);
      }
      if (binding === 'exhausted') await interruptLane(owner.engine, id, claimToken, 'runner', 'capacity_exhausted');
      now += 60_000;
      const refusal = expectedRefusal(action, binding);
      const before = await readItemHistoryHead(f.pmRoot, id);
      const perform = () => transitionLane(action, {
        owner, receiver, capacity, id, token: claimToken, capacityId,
        finishWindow: () => { now = reset; },
        declareWindow: () => declare('runner', redeclaredReset),
      });
      let receipt: Awaited<ReturnType<typeof perform>> | undefined;
      if (action.startsWith('reclaim')) {
        const result = await perform() as Awaited<ReturnType<SharedTracker['reclaim']>>;
        if (refusal === undefined) assert.ok(result.recovered.some(row => row.id === id));
        else assert.equal(result.refused.find(row => row.id === id)?.code, refusal);
      } else if (refusal === undefined) receipt = await perform();
      else await assert.rejects(perform, { code: refusal });

      const { item } = await f.client.get(id, { depth: 'full' });
      assert.match(String(item.swarm_token), /^\d+$/);
      if (action === 'handoff' && refusal === undefined) {
        assert.ok(typeof receipt === 'object' && receipt !== null && 'token' in receipt);
        assert.equal(item.assignee, receiver.engine.author);
        assert.equal(item.swarm_token, (BigInt(claimToken) + 1n).toString());
        assert.equal(item.swarm_token, receipt.token);
      }
      if (item.swarm_handoff !== undefined) assert.equal(JSON.parse(String(item.swarm_handoff)).token, item.swarm_token);
      const stops = interruptions(item);
      if (action === 'interrupt' && binding === 'live') {
        assert.deepEqual(stops.map(stop => [stop.agent, stop.token, stop.capacity]),
          [[owner.engine.author, claimToken, 'runner']], 'The current lane must have a stored stop');
        assert.equal((await capacity.run('runner')).reported_exhausted, true);
      }
      for (const stop of stops) {
        if (stop.token === null) continue;
        assert.equal(stop.token, item.swarm_token);
        assert.equal(stop.agent, item.assignee);
      }
      const dropped = action === 'close' || (refusal === undefined && action === 'reclaim to pool') ||
        (action === 'continuation without capacity' && binding === 'exhausted');
      const expected = action === 'continuation with capacity' ? 'spare' :
        !dropped && (binding === 'live' || binding === 'exhausted') && action !== 'native terminal edit' ? 'runner' : undefined;
      // Native edits and observational transitions cannot rewrite unrelated item histories.
      const rewritesLane = refusal === undefined && !['interrupt', 'window reset', 're-declare', 'policy change', 'native terminal edit'].includes(action);
      if (rewritesLane) assert.equal(item[LANE_CAPACITY_FIELD], expected);
      else if (action !== 'interrupt' || refusal !== undefined) assert.deepEqual(await readItemHistoryHead(f.pmRoot, id), before);
      if (action === 'close') assert.deepEqual(await owner.close(id, 'Fixture complete', claimToken), { id, closed: true });
      if (typeof item.assignee === 'string' && item.status !== 'closed') {
        const holder = new SharedTracker(new Swarm(f.repo, f.pmRoot, f.client, item.assignee));
        const continuation = await holder.readContinuation(id, String(item.swarm_token));
        assert.equal(continuation.capacity, expected ?? null);
      }

      for (const name of ['runner', 'spare']) {
        const freshId = await f.item([`src/fresh-${name}.ts`]);
        const unassigned = (await f.client.get(freshId)).item;
        assert.equal(unassigned.assignee, undefined);
        if (name === 'runner' && action === 'native terminal edit') {
          await assert.rejects(capacity.run(name), { code: 'capacity_undeclared' });
          await assert.rejects(fresh.start(freshId, {}, true, name), { code: 'capacity_undeclared' });
          continue;
        }
        const view = await capacity.run(name);
        if (name === 'runner' && action === 're-declare') {
          assert.equal(view.resets_at, new Date(redeclaredReset).toISOString(), 'Re-declaration must persist the new reset');
        }
        const stopped = stops.some(stop => stop.token === item.swarm_token && Date.parse(stop.resets_at) > now);
        assert.equal(view.active_lanes, Number(expected === name && !stopped));
        if (name === 'runner' && action === 'policy change' && binding === 'unbound') {
          assert.deepEqual([view.admitted_lane_count, view.available_lanes], [0, 0]);
          await assert.rejects(fresh.start(freshId, {}, true, name), { code: 'capacity_policy_denied' });
        } else if (name === 'runner' && action === 're-declare' && binding === 'unbound') {
          assert.equal((await fresh.start(freshId, {}, true, name)).capacity, 'runner');
        } else if (view.available_lanes > 0) {
          const claim = await fresh.start(freshId, {}, true, name);
          assert.equal(claim.capacity, name);
        } else {
          const code = view.exhausted ? 'capacity_exhausted' : view.admitted_lane_count === 0 ? 'capacity_policy_denied' : 'capacity_lanes_occupied';
          await assert.rejects(fresh.start(freshId, {}, true, name), { code });
        }
      }
    });
  }

  for (const command of ['next', 'schedule'] as const) {
    await t.test(command + ' / interrupted handoff with other ready work', async cell => {
      const f = await sharedFixture(cell);
      const capacity = new Capacities(f.shared.engine);
      const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
      await declareCapacity(capacity, 'runner', resetsAt);
      await declareCapacity(capacity, 'spare', resetsAt);
      const receiver = new SharedTracker(new Swarm(f.repo, f.pmRoot, f.client, 'receiver'));
      const id = await f.item(['src/stopped.ts'], 1);
      const claim = await f.shared.start(id, {}, true, 'runner');
      const handoff = await f.shared.handoff(id, 'receiver', 'Public checkpoint', claim.token);
      await interruptLane(receiver.engine, id, handoff.token, 'runner', 'capacity_exhausted');
      const head = await readItemHistoryHead(f.pmRoot, id);
      const choose = (dryRun: boolean) => command === 'next'
        ? receiver.next(undefined, dryRun, undefined, 'spare')
        : receiver.schedule({ skills: [], capacity: 'spare', dryRun });
      await f.item(['src/stopped.ts']);
      for (const dryRun of [true, false]) await assert.rejects(choose(dryRun), { code: 'capacity_exhausted' });
      const ready = await f.item(['src/ready.ts']);
      const available = await readItemHistoryHead(f.pmRoot, ready);
      assert.equal((await choose(true)).selected, ready);
      assert.deepEqual(await readItemHistoryHead(f.pmRoot, ready), available);
      const assigned = await choose(false);
      assert.equal(assigned.selected, ready);
      assert.equal(assigned.capacity, 'spare');
      const stopped = (await f.client.get(id, { depth: 'full' })).item;
      assert.deepEqual([stopped.assignee, stopped.swarm_token, stopped.swarm_capacity], ['receiver', handoff.token, 'runner']);
      assert.deepEqual(await readItemHistoryHead(f.pmRoot, id), head);
      assert.equal((await capacity.run('runner')).active_lanes, 0);
      assert.equal((await capacity.run('spare')).active_lanes, 1);
    });
  }

  await t.test('capacity / decision clock before the window starts', async cell => {
    const f = await sharedFixture(cell);
    const start = Date.parse('2026-11-25T11:30:00Z');
    const reset = start + 3_600_000;
    let now = start + 1_800_000;
    mockCapacityClock(cell, () => now);
    const capacity = new Capacities(f.shared.engine);
    await capacity.run('runner', { action: 'declare', limit: 100, unit: 'percent', window: '1h', resetsAt: new Date(reset).toISOString() });
    await capacity.run('runner', { action: 'policy', else: 1 });
    const id = await f.item(['src/window.ts']);
    const head = await readItemHistoryHead(f.pmRoot, id);
    now = start - 1;
    await assert.rejects(f.shared.start(id, {}, true, 'runner'), { code: 'capacity_exhausted' });
    assert.equal((await capacity.run('runner')).admitted_lane_count, 0);
    assert.deepEqual(await readItemHistoryHead(f.pmRoot, id), head);
    now = start;
    assert.equal((await capacity.run('runner')).admitted_lane_count, 1);
    assert.equal((await f.shared.start(id, {}, true, 'runner')).capacity, 'runner');
    now = reset;
    assert.equal((await capacity.run('runner')).admitted_lane_count, 0);
    await assert.rejects(f.shared.start(await f.item(), {}, true, 'runner'), { code: 'capacity_exhausted' });
  });

  for (const legacy of [false, true]) {
    const row = legacy ? 'capacity / pre-window legacy stop preserves the fence without exhausting the window'
      : 'interrupt / clock before window start';
    await t.test(row, async cell => {
      const f = await sharedFixture(cell);
      const sampled = Date.now();
      const start = sampled + (legacy ? -1_800_000 : 1_800_000);
      const resetsAt = new Date(start + 3_600_000).toISOString();
      cell.mock.timers.enable({ apis: ['Date'], now: start + 1 });
      const capacity = new Capacities(f.shared.engine);
      await declareCapacity(capacity, 'runner', resetsAt, 1, '1h');
      const id = await f.item(['src/window-stop.ts']);
      const { token } = await f.shared.start(id, {}, true, 'runner');
      const interrupt = () => interruptLane(f.shared.engine, id, token, 'runner', 'capacity_exhausted');
      if (legacy) {
        cell.mock.timers.setTime(sampled);
        const stop = { capacity: 'runner', agent: f.shared.engine.author, token, reason: 'capacity_exhausted',
          at: new Date(start - 1).toISOString(), resets_at: resetsAt, used: null, forecast: null };
        await f.client.update(id, { field: ['swarm_interruptions=' + JSON.stringify([stop])] });
        const head = await readItemHistoryHead(f.pmRoot, id);
        const view = await capacity.run('runner');
        assert.equal(view.reported_exhausted, false);
        assert.equal(view.available_lanes, 1);
        await assert.rejects(f.shared.start(id), { code: 'capacity_exhausted' });
        assert.deepEqual(await readItemHistoryHead(f.pmRoot, id), head);
        assert.ok((await interrupt()).interruption.at >= view.starts_at);
        assert.equal((await capacity.run('runner')).reported_exhausted, true);
        assert.equal((await readItemHistoryHead(f.pmRoot, id)).length, head.length + 1);
      } else {
        const head = await readItemHistoryHead(f.pmRoot, id);
        cell.mock.timers.setTime(start - 1);
        await assert.rejects(interrupt, { code: 'capacity_invalid' });
        assert.deepEqual(await readItemHistoryHead(f.pmRoot, id), head);
        cell.mock.timers.setTime(start);
        assert.equal((await capacity.run('runner')).reported_exhausted, false);
        const { interruption } = await interrupt();
        assert.equal(interruption.at, new Date(start).toISOString());
        assert.deepEqual(interruptions((await f.client.get(id)).item), [interruption]);
        assert.equal((await readItemHistoryHead(f.pmRoot, id)).length, head.length + 1);
        assert.equal((await capacity.run('runner')).reported_exhausted, true);
      }
    });
  }

  for (const tag of [CAPACITY_TAG, 'swarm-resource']) {
    await t.test('next / filters incoming ' + tag + ' records in both modes', async cell => {
      const f = await sharedFixture(cell);
      const receiver = new SharedTracker(new Swarm(f.repo, f.pmRoot, f.client, 'receiver'));
      const record = await f.item([], 1);
      await f.client.update(record, { assignee: 'receiver', addTags: [tag],
        field: ['swarm_token=1', 'swarm_handoff=' + JSON.stringify({ token: '1', note: 'Control record' })] });
      const ready = await f.item(['src/ready.ts']);
      assert.equal((await receiver.next(undefined, true)).selected, ready);
      await f.client.update(record, { author: 'receiver', field: ['swarm_handoff={'] });
      const head = await readItemHistoryHead(f.pmRoot, record);
      assert.equal((await receiver.next(undefined, true)).selected, ready);
      assert.equal((await receiver.next()).selected, ready);
      assert.deepEqual(await readItemHistoryHead(f.pmRoot, record), head);
    });
  }

  for (const change of ['context', 'terminal status'] as const) {
    await t.test('next / native ' + change + ' change before the handoff fence', async cell => {
      const f = await sharedFixture(cell);
      const receiver = new SharedTracker(new Swarm(f.repo, f.pmRoot, f.client, 'receiver'));
      await declareCapacity(new Capacities(f.shared.engine), 'spare', new Date(Date.now() + 3_600_000).toISOString());
      const id = await f.item(['src/fenced.ts']);
      const claim = await f.shared.start(id);
      const handoff = await f.shared.handoff(id, receiver.engine.author, 'Old checkpoint', claim.token);
      const before = await readItemHistoryHead(f.pmRoot, id);
      const ready = receiver.engine.readyCandidates.bind(receiver.engine);
      const edit = cell.mock.method(receiver.engine, 'readyCandidates', async (...args: Parameters<typeof ready>) => {
        const result = await ready(...args);
        if (change === 'context') {
          await f.client.update(id, { author: 'receiver', field: ['swarm_handoff=' + JSON.stringify({ ...handoff.context, note: 'New checkpoint' })] });
        } else {
          // Simulate a native writer that changes status while retaining the ownership fence.
          await mutateItem({
            pmRoot: f.pmRoot, settings: await readSettings(f.pmRoot), id, op: 'update', author: 'receiver',
            mutate(document) {
              document.metadata.status = 'canceled';
              return { changedFields: ['status'] };
            },
          });
        }
        return result;
      });
      try {
        if (change === 'context') assert.equal((await receiver.next()).context?.note, 'New checkpoint');
        else await assert.rejects(receiver.next(undefined, false, undefined, 'spare'), { code: 'swarm_superseded' });
      } finally { edit.mock.restore(); }
      const item = (await f.client.get(id, { depth: 'full' })).item;
      assert.equal(item.assignee, 'receiver');
      assert.equal(item.swarm_token, handoff.token);
      assert.equal(item.swarm_capacity, undefined);
      assert.equal((await readItemHistoryHead(f.pmRoot, id)).length, before.length + 1);
    });
  }

  for (const tag of [CAPACITY_TAG, RESOURCE_TAG]) {
    for (const timing of ['before discovery', 'before fence', 'before write'] as const) {
      for (const gain of [false, true]) {
        await t.test('control lane / ' + tag + ' / ' + (gain ? 'gain' : 'remove') + ' / ' + timing, async cell => {
          const f = await sharedFixture(cell);
          const engine = new Swarm(f.repo, f.pmRoot, f.client, 'receiver');
          const receiver = new SharedTracker(engine);
          const capacity = new Capacities(engine);
          const reset = new Date(Date.now() + 3_600_000).toISOString();
          for (const name of ['runner', 'spare']) await declareCapacity(capacity, name, reset);
          const id = await f.item(['src/control-lane.ts']);
          const claim = await f.shared.start(id, {}, true, 'runner');
          const handoff = await f.shared.handoff(id, 'receiver', 'Public checkpoint', claim.token);
          const fresh = await f.item(['src/disjoint.ts']);
          const setTag = (tagged: boolean) => f.client.update(id, { author: 'receiver', ...(tagged ? { addTags: [tag] } : { removeTags: [tag] }) });
          if (!gain && timing !== 'before write') await setTag(true);
          const before = await readItemHistoryHead(f.pmRoot, id);
          let edited = false;
          const edit = async () => {
            edited = true;
            // At publication an ordinary lane has already passed the fence. Test removal as an ABA.
            if (!gain && timing === 'before write') await setTag(true);
            await setTag(gain);
          };
          if (timing === 'before discovery') {
            await edit();
            const view = await capacity.run('runner');
            assert.deepEqual([view.active_lanes, view.available_lanes], gain ? [0, 1] : [1, 0]);
            if (gain) await assert.rejects(interruptLane(engine, id, handoff.token, 'runner', 'capacity_exhausted'), { code: 'capacity_invalid' });
            assert.equal((await receiver.next(undefined, true, undefined, 'runner')).selected, gain ? fresh : id);
            const receipt = await receiver.next(undefined, false, undefined, 'runner');
            assert.equal(receipt.selected, gain ? fresh : id);
            assert.equal(receipt.capacity, 'runner');
          } else if (timing === 'before fence') {
            const ready = engine.readyCandidates.bind(engine);
            cell.mock.method(engine, 'readyCandidates', async (...args: Parameters<typeof ready>) => {
              const result = await ready(...args);
              await edit();
              return result;
            }, { times: 1 });
            // A newly ordinary lane is counted in admission even if discovery already skipped it.
            await assert.rejects(receiver.next(undefined, false, undefined, 'runner'), { code: gain ? 'swarm_superseded' : 'capacity_lanes_occupied' });
          } else {
            const nativeEdit = () => {
              edited = true;
              if (!gain) f.run('update', id, '--author', 'receiver', '--add-tags', tag);
              f.run('update', id, '--author', 'receiver', gain ? '--add-tags' : '--remove-tags', tag);
            };
            await assert.rejects(withItemMutationObserver(boundary => {
              if (boundary === 'before_commit') nativeEdit();
            }, () => receiver.next(undefined, false, undefined, 'spare')), { code: 'swarm_superseded' });
          }
          assert.equal(edited, true);
          const current = (await f.client.get(id)).item;
          assert.deepEqual([current.tags?.includes(tag) ?? false, current.swarm_token, current.swarm_capacity], [gain, handoff.token, 'runner']);
          const nativeWrites = !gain && timing === 'before write' ? 2 : 1;
          assert.equal((await readItemHistoryHead(f.pmRoot, id)).length, before.length + nativeWrites);
          if (timing !== 'before discovery') {
            assert.equal((await capacity.run('runner')).active_lanes, Number(!gain));
            assert.equal((await receiver.next(undefined, true, undefined, 'runner')).selected, gain ? fresh : id);
            assert.equal((await receiver.next(undefined, false, undefined, 'runner')).selected, gain ? fresh : id);
          }
        });
      }
    }

    await t.test('control lane / ' + tag + ' / Git selection and occupancy', async cell => {
      const f = await fixture(cell);
      const capacity = new Capacities(f.swarm);
      await declareCapacity(capacity, 'runner', new Date(Date.now() + 3_600_000).toISOString());
      const id = await f.item(['src/overlap.ts']);
      await f.swarm.start(id, {}, true, 'runner');
      await f.client.update(id, { addTags: [tag] });
      assert.equal((await capacity.run('runner')).active_lanes, 0);
      assert.equal((await f.swarm.status()).lanes.some(row => row.id === id), false);
      // A control checkout and its declared footprint cannot block ordinary work.
      const fresh = await f.item(['src/overlap.ts']);
      for (const dryRun of [true, false]) {
        assert.equal((await f.swarm.next(undefined, dryRun, undefined, 'runner')).selected, fresh);
      }
    });
  }

  for (const state of ['terminal', 'untagged'] as const) {
    for (const timing of ['before discovery', 'before fence', 'before write'] as const) {
      await t.test('capacity record / ' + state + ' / ' + timing, async cell => {
        const f = await sharedFixture(cell);
        const capacity = new Capacities(f.shared.engine);
        const reset = Date.now() + 3_600_000;
        await declareCapacity(capacity, 'runner', new Date(reset).toISOString());
        const record = (await f.shared.engine.corpus()).items.find(item => item.tags.includes(CAPACITY_TAG))!;
        const before = await readItemHistoryHead(f.pmRoot, record.id);
        let edits = 0;
        const edit = () => {
          edits++;
          const flags = state === 'terminal' ? ['--status', 'canceled'] : ['--remove-tags', CAPACITY_TAG];
          f.run('update', record.id, ...flags);
        };
        const observe = () => capacity.run('runner', { action: 'observe', used: 20, source: 'manual' });
        if (timing === 'before discovery') {
          edit();
        } else if (timing === 'before fence') {
          const read = f.client.get.bind(f.client);
          const mock = cell.mock.method(f.client, 'get', async (...args: Parameters<typeof read>) => {
            if (args[0] === record.id && args[1]?.at === '1') edit();
            return read(...args);
          });
          try { await assert.rejects(observe, { code: 'capacity_undeclared' }); }
          finally { mock.mock.restore(); }
        } else {
          await assert.rejects(withItemMutationObserver(boundary => {
            if (boundary === 'before_commit') edit();
          }, observe), { code: 'swarm_superseded' });
        }
        assert.equal(edits, 1);
        const edited = await readItemHistoryHead(f.pmRoot, record.id);
        assert.equal(edited.length, before.length + 1);
        await assert.rejects(capacity.run('runner'), { code: 'capacity_undeclared' });
        const id = await f.item(['src/new-capacity.ts'], 1);
        for (const dryRun of [true, false]) {
          await assert.rejects(f.shared.next(undefined, dryRun, undefined, 'runner'), { code: 'capacity_undeclared' });
        }
        const occupied = state === 'untagged' && timing === 'before discovery';
        if (occupied) await f.item([], 2, 'swarm-redeclared-capacity-runner-1');
        await declareCapacity(capacity, 'runner', new Date(reset + 3_600_000).toISOString());
        assert.equal((await f.shared.start(id, {}, true, 'runner')).capacity, 'runner');
        if (state === 'untagged') {
          assert.deepEqual(await readItemHistoryHead(f.pmRoot, record.id), edited);
          const replacement = (await f.shared.engine.corpus()).items.find(item => item.tags.includes(CAPACITY_TAG))!;
          assert.ok(replacement.id.endsWith('swarm-redeclared-capacity-runner-' + (occupied ? '2' : '1')));
        } else assert.equal((await readItemHistoryHead(f.pmRoot, record.id)).length, edited.length + 2);
      });
    }
  }

  await t.test('reclaim / malformed interruption beside healthy lanes', async cell => {
    const f = await sharedFixture(cell);
    const rescuer = new SharedTracker(new Swarm(f.repo, f.pmRoot, f.client, 'rescuer'));
    const first = await f.item(['src/first.ts'], 2, 'aaa');
    const broken = await f.item(['src/broken.ts'], 2, 'bbb');
    const last = await f.item(['src/last.ts'], 2, 'ccc');
    for (const id of [first, broken, last]) await f.shared.start(id);
    await f.client.update(broken, { field: ['swarm_interruptions={'] });
    const corrupt = await readItemHistoryHead(f.pmRoot, broken);
    const healthy = await readItemHistoryHead(f.pmRoot, first);
    const later = Date.now() + 60_000;
    mockCapacityClock(cell, () => later);
    for (const dryRun of [true, false]) {
      const result = await rescuer.reclaim(0.001, undefined, dryRun);
      assert.deepEqual(result.recovered.map(row => row.id).sort(), [first, last].sort());
      assert.equal(result.refused.find(row => row.id === broken)?.code, 'capacity_invalid');
      assert.deepEqual(await readItemHistoryHead(f.pmRoot, broken), corrupt);
      if (dryRun) assert.deepEqual(await readItemHistoryHead(f.pmRoot, first), healthy);
    }
    for (const id of [first, last]) {
      const item = (await f.client.get(id, { depth: 'full' })).item;
      assert.deepEqual([item.assignee, item.swarm_token], [undefined, '2']);
    }
  });

  for (const mode of ['shared', 'Git'] as const) {
    await t.test('schedule / ' + mode + ' capacity captured before discovery', async cell => {
      const f = mode === 'Git' ? await fixture(cell) : await sharedFixture(cell);
      const scheduler = 'swarm' in f ? f.swarm : f.shared;
      const capacity = new Capacities('swarm' in f ? f.swarm : f.shared.engine);
      const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
      await declareCapacity(capacity, 'runner', resetsAt);
      await declareCapacity(capacity, 'spare', resetsAt, 0);
      const id = await f.item(['src/scheduled.ts']);
      const head = await readItemHistoryHead(f.pmRoot, id);
      for (const requested of ['runner', undefined]) {
        const options = { skills: [], capacity: requested, dryRun: true };
        const pending = scheduler.schedule(options);
        options.capacity = 'spare';
        const preview = await pending;
        assert.equal(preview.selected, id);
        assert.equal(preview.capacity, requested);
        assert.deepEqual(await readItemHistoryHead(f.pmRoot, id), head);
      }
    });
  }

  await t.test('next / native edit during unchanged-binding admission', async cell => {
    const f = await sharedFixture(cell);
    const receiver = new SharedTracker(new Swarm(f.repo, f.pmRoot, f.client, 'receiver'));
    const capacity = new Capacities(f.shared.engine);
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    for (const name of ['runner', 'spare']) {
      await capacity.run(name, { action: 'declare', limit: 100, unit: 'percent', window: '7d', resetsAt });
      await capacity.run(name, { action: 'policy', else: 1 });
    }
    const id = await f.item(['src/race.ts']);
    const handoff = await handoffRunnerLane(f, id);
    const before = await readItemHistoryHead(f.pmRoot, id);
    const engine = receiver.engine;
    const read = engine.inspectCapacityItems.bind(engine);
    let intervened = false;
    const edit = cell.mock.method(engine, 'inspectCapacityItems', async () => {
      intervened = true;
      await f.client.update(id, { author: 'receiver', field: ['swarm_capacity=spare'] });
      return read();
    }, { times: 1 });
    try {
      await assert.rejects(receiver.next(undefined, false, undefined, 'runner,spare'), { code: 'swarm_superseded' });
    } finally {
      edit.mock.restore();
      assert.equal(intervened, true);
    }
    const edited = await readItemHistoryHead(f.pmRoot, id);
    assert.equal(edited.length, before.length + 1);
    const resumed = await receiver.next();
    assert.equal(resumed.capacity, 'spare');
    assert.equal(resumed.token, handoff.token);
    assert.deepEqual(await readItemHistoryHead(f.pmRoot, id), edited);
  });

  await t.test('continuation / retry without a caller-supplied token', async cell => {
    const f = await sharedFixture(cell);
    const capacity = new Capacities(f.shared.engine);
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    for (const name of ['denied', 'spare']) {
      await capacity.run(name, { action: 'declare', limit: 100, unit: 'percent', window: '7d', resetsAt });
    }
    await capacity.run('spare', { action: 'policy', else: 2 });
    for (const legacy of [false, true]) {
      const id = await f.item();
      const claim = legacy ? await f.client.claim(id) : await f.shared.start(id);
      const token = 'token' in claim ? claim.token : undefined;
      const before = await readItemHistoryHead(f.pmRoot, id);
      let retry = '';
      await assert.rejects(f.shared.continuation(id, 'receiver', undefined, 800, 'denied,spare'), (error: CapacityRefusal) => {
        assert.equal(error.code, 'capacity_policy_denied');
        retry = String(error.details?.next_command);
        return true;
      });
      assert.deepEqual(await readItemHistoryHead(f.pmRoot, id), before);
      const launcher = 'pm() { "$SWARM_TEST_NODE" "$SWARM_TEST_HOST" "$@"; }\n';
      const replay = await runProcess('/bin/sh', ['-ec', launcher + retry + ' --json'], f.repo,
        { ...f.env, SWARM_TEST_NODE: process.execPath, SWARM_TEST_HOST: f.host });
      assert.equal(replay.code, 0, replay.stderr || replay.stdout);
      const packet = JSON.parse(replay.stdout);
      const { item } = await f.client.get(id, { depth: 'full' });
      assert.equal(packet.capacity, 'spare');
      assert.equal(item.assignee, 'receiver');
      assert.equal(item.swarm_token, (BigInt(token ?? '0') + 1n).toString());
      assert.equal(JSON.parse(String(item.swarm_handoff)).token, packet.token);
      assert.equal(retry.includes('--token '), !legacy);
    }
  });
});
