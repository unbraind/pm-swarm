import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import filesystem from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { getHistoryPath, getItemPath } from '@unbrained/pm-cli/sdk';
import { applyClose, CloseCompensation, prepareClose } from '../src/close-recovery.ts';
import { withSwarmLease } from '../src/lease.ts';
import { CLOSE_INTENT, captureCloseMember, inspectCloseMembers, parseCloseJournal, withCloseObserver } from '../src/close-journal.ts';
import { appendCopiedClosePhase, assertCompensated, closeBytes, closeProcess, recoveryFixture } from './close-recovery-helpers.ts';

/** Interleave an independent storage action with a selected native durability barrier. */
async function withFlushEffect(t: TestContext, path: string, effect: () => void | Promise<void>, action: () => Promise<void>): Promise<void> {
  const open = filesystem.open;
  const probe = t.mock.method(filesystem, 'open', new Proxy(open, { async apply(fn, receiver, args: Parameters<typeof open>) {
    const handle = await Reflect.apply(fn, receiver, args);
    if (args[0] === path) {
      const sync = handle.sync.bind(handle);
      t.mock.method(handle, 'sync', async () => {
        await effect();
        return sync();
      });
    }
    return handle;
  } }));
  syncBuiltinESMExports();
  try { await action(); }
  finally { probe.mock.restore(); syncBuiltinESMExports(); }
}

/** Inject EIO only into selected fsync calls on a real native file or directory. */
async function withFlushFailure(t: TestContext, path: string, shouldFail: (count: number) => boolean, action: () => Promise<void>): Promise<number> {
  let count = 0;
  await withFlushEffect(t, path, () => {
    if (!shouldFail(count)) return;
    count++;
    throw Object.assign(new Error('Transient native flush failure'), { code: 'EIO' });
  }, action);
  return count;
}

for (const artifact of ['item', 'history', ...(process.platform === 'win32' ? [] : ['directory'])]) test(`an ordinary ${artifact} flush failure after the native intent compensates before returning`, async t => {
  const { f, id, ids, token, before } = await recoveryFixture(t, 2);
  const itemPath = getItemPath(f.pmRoot, 'Task', id);
  const target = artifact === 'item' ? itemPath : artifact === 'history' ? getHistoryPath(f.pmRoot, id) : dirname(itemPath);
  let armed = false;
  const failures = await withFlushFailure(t, target, count => armed && count === 0, () =>
    assert.rejects(withCloseObserver(boundary => { if (boundary === 'intent_native') armed = true; },
      () => f.shared.close(id, 'Public native completion', token)), { code: 'swarm_close_compensated' }));
  assert.equal(failures, 1);
  assertCompensated(f, ids, before);
  const certified = closeBytes(f, ids);
  const replay = closeProcess(f, id, token).outcome;
  assert.equal(replay?.code, 'swarm_close_compensated');
  assert.deepEqual(replay.file_bytes, { [id]: 'exact' });
  assert.deepEqual(closeBytes(f, ids), certified);
});

for (const count of [1, 2, 3]) test(`lost progress after each restore reports exact member sets to SDK and CLI with ${count} dependents`, async t => {
  for (let completed = 0; completed <= count + 1; completed++) await t.test(`${completed} restored`, async child => {
    const { f, id, ids, token, before } = await recoveryFixture(child, count);
    const killed = closeProcess(f, id, token, { fail: 'before_commit', kill: completed === 0 ? { boundary: 'compensating' } : { boundary: 'restore_native', occurrence: completed } });
    assert.equal(killed.signal, 'SIGKILL', killed.stdout + killed.stderr);
    // Derive the expected set from the killed process, independent of the retry receipt.
    const order = killed.rows.filter(row => row.boundary === 'restore_native').map(row => row.id!);
    const restored = ids.filter(member => order.includes(member));
    const pending = ids.filter(member => !order.includes(member));
    if (pending.length > 0) {
      const peer = pending.at(-1)!;
      await f.client.update(peer, { force: true, description: 'Independent progress after interruption' });
    }
    const stable = closeBytes(f, ids);
    const retry = closeProcess(f, id, token);
    assert.equal(retry.outcome?.code, pending.length ? 'swarm_compensation_partial' : 'swarm_close_compensated');
    assert.ok(retry.outcome);
    const expectedBytes = Object.fromEntries(restored.map(member => [member, 'exact']));
    assert.deepEqual(retry.outcome.file_bytes, expectedBytes);
    assert.deepEqual(retry.outcome.restored?.slice().sort(), restored.slice().sort());
    assert.deepEqual(retry.outcome.pending?.slice().sort(), pending.slice().sort());
    for (const json of [true, false]) {
      const cli = f.cli('swarm', 'close', id, '--token', token, '--note', 'Public native completion', ...(json ? ['--json'] : []));
      assert.equal(cli.status, 2);
      const output = (cli.stdout + cli.stderr).trim();
      const details = json ? JSON.parse(output).details : JSON.parse(/^Details:\n(  \{[\s\S]*?\n  \})$/m.exec(output)?.[1] ?? 'null');
      assert.ok(details, output);
      assert.deepEqual(details.file_bytes, expectedBytes);
      assert.deepEqual(details.restored.slice().sort(), restored.slice().sort());
      assert.deepEqual(details.pending.slice().sort(), pending.slice().sort());
    }
    assert.deepEqual(closeBytes(f, ids), stable);
    if (!pending.length) assertCompensated(f, ids, before);
  });
});

test('an unreadable intent after a failed prepare flush reports all members pending', async t => {
  const { f, id, ids, token, before } = await recoveryFixture(t, 1);
  const path = getHistoryPath(f.pmRoot, id);
  const retained = path + '.retained';
  let moved = false;
  try {
    await assert.rejects(withCloseObserver(boundary => {
      if (boundary === 'intent_native') { renameSync(path, retained); moved = true; }
    }, () => f.shared.close(id, 'Public native completion', token)), (error: unknown) => {
      assert.ok(error instanceof CloseCompensation);
      assert.equal(error.code, 'swarm_compensation_partial');
      assert.deepEqual(error.restored, []); assert.deepEqual(error.pending.slice().sort(), ids.slice().sort());
      return true;
    });
  } finally { if (moved) renameSync(retained, path); }
  assert.equal(closeProcess(f, id, token).outcome?.code, 'swarm_close_compensated');
  assertCompensated(f, ids, before);
});

for (const target of ['primary', 'dependent']) test(`a byte-only edit to the ${target} after admission survives the first locked write`, async t => {
  const { f, id, ids, token } = await recoveryFixture(t, 1);
  const engine = f.shared.engine;
  const prepared = await prepareClose(engine, id, 'Public native completion', token, await captureCloseMember(engine, id));
  const member = target === 'primary' ? id : ids[1];
  const path = getItemPath(f.pmRoot, 'Task', member);
  const changed = readFileSync(path, 'utf8').replaceAll('\n', '\r\n');
  const stream = getHistoryPath(f.pmRoot, member);
  const history = readFileSync(stream, 'utf8');
  let edited = false;
  const change = () => { writeFileSync(path, changed); edited = true; };
  if (target === 'primary') change();
  await assert.rejects(withSwarmLease(f.pmRoot, engine.author, lease => withCloseObserver((boundary, current) => {
    if (boundary === 'before_proposal' && current === member) change();
  }, () => applyClose(engine, lease, prepared))), { code: target === 'primary' ? 'swarm_document_changed' : 'swarm_compensation_partial' });
  assert.equal(edited, true); assert.equal(readFileSync(path, 'utf8'), changed);
  assert.equal(readFileSync(stream, 'utf8'), history);
});


test('partial recovery credits a restored dependent only after its native history is flushed', async t => {
  const { f, id, ids, token } = await recoveryFixture(t, 1);
  const interrupted = closeProcess(f, id, token, { fail: 'before_commit', kill: { boundary: 'restore_native' } });
  assert.equal(interrupted.signal, 'SIGKILL');
  await f.client.update(id, { force: true, description: 'Independent primary progress' });
  const before = closeBytes(f, ids);
  const path = getHistoryPath(f.pmRoot, ids[1]);
  const failures = await withFlushFailure(t, path, () => true, () =>
    assert.rejects(f.shared.close(id, 'Public native completion', token), (error: unknown) => {
      assert.ok(error instanceof CloseCompensation);
      assert.deepEqual(error.restored, []); assert.deepEqual(new Set(error.pending), new Set(ids));
      return true;
    }));
  assert.ok(failures > 0);
  const confirmed = closeProcess(f, id, token).outcome;
  assert.deepEqual(confirmed?.restored, [ids[1]]); assert.deepEqual(confirmed?.pending, [id]);
  const journal = parseCloseJournal(f.shared.engine, (await f.client.get(id)).item[CLOSE_INTENT]);
  for (const post of [
    journal.post.filter(row => row.id !== id),
    journal.post.map(row => row.id === id ? { ...row, head: { ...row.head, hash: '0'.repeat(64) } } : row),
  ]) {
    const inspected = await inspectCloseMembers(f.shared.engine, { ...journal, post });
    assert.equal(inspected.states.has(ids[1]), false);
    assert.deepEqual(new Set(inspected.pending), new Set(ids));
  }
  assert.deepEqual(closeBytes(f, ids), before);
});


for (const initial of ['persisted', 'unreadable']) test(`reconcile an unacknowledged first write with ${initial} native history`, async t => {
  const { f, id, ids, token, before } = await recoveryFixture(t, 1);
  const engine = f.shared.engine;
  const original = await captureCloseMember(engine, id);
  const prepared = await prepareClose(engine, id, 'Public native completion', token, original);
  const run = () => withSwarmLease(f.pmRoot, engine.author, lease => applyClose(engine, lease, prepared));
  if (initial === 'persisted') {
    await appendCopiedClosePhase(f, prepared.journal);
    await assert.rejects(run(), { code: 'swarm_close_compensated' });
    assertCompensated(f, ids, before);
    assert.doesNotMatch(closeBytes(f, [id]).histories[0].slice(before.histories[0].length), /"op":"close"/);
    return;
  }
  const stream = getHistoryPath(f.pmRoot, id); const retained = stream + '.retained';
  renameSync(stream, retained);
  try {
    mkdirSync(stream);
    try {
      await assert.rejects(run(), (error: unknown) => {
        assert.ok(error instanceof CloseCompensation);
        assert.deepEqual(error.restored, []); assert.deepEqual(error.pending, ids);
        return true;
      });
    } finally { rmdirSync(stream); }
  } finally { renameSync(retained, stream); }
  assert.deepEqual(closeBytes(f, ids), before);
});


test('an SDK compensation receipt without physical observations labels restored file bytes unverified', () => {
  const receipt = new CloseCompensation(['restored-member'], ['pending-member']);
  assert.deepEqual(receipt.file_bytes, { 'restored-member': 'unverified' });
  assert.equal(receipt.code, 'swarm_compensation_partial');
});

test('an intact peer intent preserves the original pre-write refusal', async t => {
  const { f, id, token, ids } = await recoveryFixture(t, 1);
  const { engine } = f.shared;
  const snapshot = await captureCloseMember(engine, id);
  const prepared = await prepareClose(engine, id, 'Public native completion', token, snapshot);
  await appendCopiedClosePhase(f, { ...prepared.journal, note: 'Independent peer request' });
  const saved = closeBytes(f, ids);
  await assert.rejects(withSwarmLease(f.pmRoot, engine.author, lease => applyClose(engine, lease, prepared)), { code: 'swarm_superseded' });
  assert.deepEqual(closeBytes(f, ids), saved);
});

for (const route of ['complete replay', 'partial replay', 'fresh compensation', 'failed compensation'] as const) {
  test(`${route} reports bytes observed after the last restore barrier`, async t => {
    for (const change of ['item encoding', 'history flush encoding', 'document', 'native history'] as const) await t.test(change, async child => {
      const { f, id, ids, token, before } = await recoveryFixture(child, 1);
      const dependent = ids[1];
      const path = getItemPath(f.pmRoot, 'Task', dependent);
      const original = before.items[1];
      const bytes = change === 'document'
        ? original.replace('Shared work', 'Peer work')
        : original.replaceAll('\n', '\r\n');
      assert.notEqual(bytes, original);
      const replay = route.endsWith('replay');
      const complete = route === 'complete replay' || route === 'fresh compensation';
      if (replay) {
        const killed = closeProcess(f, id, token, { fail: 'before_commit', kill: { boundary: 'restore_native', occurrence: complete ? 2 : 1 } });
        assert.equal(killed.signal, 'SIGKILL');
        if (!complete) await f.client.update(id, { force: true, description: 'Independent primary progress' });
      }
      let armed = replay;
      let edited = false;
      const barrier = change === 'history flush encoding' ? getHistoryPath(f.pmRoot, dependent) : path;
      await withFlushEffect(child, barrier, async () => {
        if (!armed || edited) return;
        edited = true;
        assert.equal(readFileSync(path, 'utf8'), original);
        if (change === 'native history') await f.client.update(dependent, { force: true, title: 'Peer work' });
        else writeFileSync(path, bytes);
      }, () => assert.rejects(withCloseObserver((boundary, member) => {
        if (!replay && boundary === 'before_commit') throw new Error('Interrupt the forward close');
        if (route === 'fresh compensation' && boundary === 'compensated') armed = true;
        if (route === 'failed compensation' && boundary === 'before_restore' && member === id) {
          armed = true;
          throw new Error('Interrupt before the primary restore');
        }
      }, () => f.shared.close(id, 'Public native completion', token)), (error: unknown) => {
        assert.ok(error instanceof CloseCompensation);
        const peer = change === 'document' || change === 'native history';
        assert.deepEqual(new Set(error.pending), new Set([...(complete ? [] : [id]), ...(peer ? [dependent] : [])]));
        assert.deepEqual(error.file_bytes, {
          ...(complete ? { [id]: 'exact' } : {}),
          ...(peer ? {} : { [dependent]: 'different' }),
        });
        assert.deepEqual(new Set(error.restored), new Set(ids.filter(member => !error.pending.includes(member))));
        return true;
      }));
      assert.equal(edited, true);
      if (change === 'native history') assert.match(readFileSync(path, 'utf8'), /Peer work/);
      else assert.equal(readFileSync(path, 'utf8'), bytes);
    });
  });
}

test('CLI preserves every pending member when a persisted intent loses its acknowledgment and history', async t => {
  for (const state of ['missing', 'empty', 'directory', 'truncated', 'prewrite prefix']) await t.test(state, async child => {
    const { f, id, ids, token, before } = await recoveryFixture(child, 1);
    const stream = getHistoryPath(f.pmRoot, id);
    const retained = stream + '.retained';
    const entry = join(f.pmRoot, 'extensions/pm-swarm/entry.js');
    const normal = readFileSync(entry, 'utf8');
    const ext = new URL('../index.ts', import.meta.url).href;
    // The real native writer persists both artifacts. This fixture extension drops the first
    // acknowledgment only and hides or replaces its history before the caller receives it.
    writeFileSync(entry, `
      import base from ${JSON.stringify(ext)};
      import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
      export default { ...base, activate(api) {
        const onWrite = hook => api.hooks.onWrite(context => {
          const field = ${JSON.stringify(CLOSE_INTENT)};
          const stream = ${JSON.stringify(stream)};
          const retained = ${JSON.stringify(retained)};
          if (context.item_id !== ${JSON.stringify(id)} || !context.after?.metadata[field] || context.before?.metadata[field]) return hook(context);
          if (existsSync(retained)) return;
          renameSync(stream, retained);
          const replacement = ${JSON.stringify(state)};
          if (replacement === 'directory') mkdirSync(stream);
          if (replacement === 'empty') writeFileSync(stream, '');
          if (replacement === 'truncated') writeFileSync(stream, ${JSON.stringify(before.histories[0].split('\n')[0] + '\n')});
          if (replacement === 'prewrite prefix') writeFileSync(stream, ${JSON.stringify(before.histories[0])});
        });
        return base.activate({ ...api, hooks: { ...api.hooks, onWrite } });
      }};
    `);
    try {
      const result = f.cli('swarm', 'close', id, '--token', token, '--note', 'Public native completion', '--json');
      assert.equal(result.status, 2, result.stdout + result.stderr);
      assert.ok(existsSync(retained), result.stdout + result.stderr);
      const persisted = readFileSync(retained, 'utf8');
      assert.ok(persisted.startsWith(before.histories[0]));
      assert.match(persisted.slice(before.histories[0].length), /swarm_close_intent/);
      assert.doesNotMatch(persisted.slice(before.histories[0].length), /"op":"close"/);
      const output = JSON.parse((result.stdout + result.stderr).trim());
      assert.equal(output.code, 'swarm_compensation_partial');
      assert.deepEqual(output.details, { restored: [], pending: ids, file_bytes: {} });
    } finally {
      writeFileSync(entry, normal);
      if (existsSync(retained)) { rmSync(stream, { recursive: true, force: true }); renameSync(retained, stream); }
    }
    assert.equal(closeProcess(f, id, token).outcome?.code, 'swarm_close_compensated');
    assertCompensated(f, ids, before);
  });
});
