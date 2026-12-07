import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';
import filesystem from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { getHistoryPath, getItemAt, getItemPath, readSettings, serializeItemDocument } from '@unbrained/pm-cli/sdk';
import { CLOSE_INTENT, captureCloseMember, discoverCloseJournal, inspectCloseMember, withCloseObserver } from '../src/close-journal.ts';
import type { CloseJournal } from '../src/close-journal.ts';
import { recoveryItem } from '../src/recovery.ts';
import { readNativeHistory } from '../src/native-history.ts';
import { declareService } from './privacy-mutations.ts';
import { closeBytes, pendingClose, recoveryFixture } from './close-recovery-helpers.ts';

const NOTE = 'Public native completion';

/** Count actual SDK file reads, excluding setup and every later writer-lock phase. */
async function countStreamReads<T>(t: TestContext, paths: string[], operation: () => Promise<T>) {
  const counts = paths.map(() => 0);
  const probe = t.mock.method(filesystem, 'readFile', new Proxy(filesystem.readFile, { apply(target, receiver, args: unknown[]) {
    const index = paths.indexOf(String(args[0]));
    if (index >= 0) counts[index]++;
    return Reflect.apply(target, receiver, args);
  } }));
  syncBuiltinESMExports();
  try { return { result: await operation(), counts }; }
  finally { probe.mock.restore(); syncBuiltinESMExports(); }
}

for (const outcome of ['commit', 'compensation'] as const) test(`native ${outcome} revisions equal SDK point-in-time reads byte for byte`, async t => {
  const { f, id, token, ids } = await recoveryFixture(t, 2);
  for (const [member, memberId] of ids.entries()) {
    await f.client.update(memberId, { body: `Body ${member}\n\nUnicode: café 編`, tags: 'first,second' });
    await f.client.comments(memberId, { add: `Public pre-close history ${member}` });
  }
  const original = closeBytes(f, ids);
  if (outcome === 'commit') await f.shared.close(id, NOTE, token);
  else {
    await assert.rejects(withCloseObserver(boundary => {
      if (boundary === 'before_commit') throw new Error('Interrupt a real native close');
    }, () => f.shared.close(id, NOTE, token)), { code: 'swarm_close_compensated' });
    assert.deepEqual(closeBytes(f, ids).items, original.items);
  }
  const { item_format: format, schema } = await readSettings(f.pmRoot);
  const stable = closeBytes(f, ids);
  for (const memberId of ids) {
    const stream = await readNativeHistory(f.pmRoot, memberId);
    for (const [index, entry] of stream.entries.entries()) {
      const address = String(index + 1);
      const native = await getItemAt(memberId, address, { pmRoot: f.pmRoot });
      const replay = await stream.at(address);
      assert.deepEqual(replay, native);
      assert.equal(replay.as_of_timestamp, entry.ts);
      assert.equal(serializeItemDocument(replay.document, { format, schema }), serializeItemDocument(native.document, { format, schema }));
    }
  }
  if (outcome === 'commit') assert.equal((await f.shared.close(id, NOTE, token)).closed, true);
  else await assert.rejects(f.shared.close(id, NOTE, token), { code: 'swarm_close_compensated' });
  assert.deepEqual(closeBytes(f, ids), stable, 'recovery replay never changes the native receipts');
});

test('close recovery reads the native stream once across many journal candidates', async t => {
  const { f, id, journal } = await pendingClose(t, 0);
  const path = getHistoryPath(f.pmRoot, id);
  const native = await readNativeHistory(f.pmRoot, id);
  const applying = native.entries.findIndex(entry => entry.op === 'update' && entry.patch.some(patch => patch.path === `/metadata/${CLOSE_INTENT}`));
  assert.ok(applying >= 0);
  // Restore writes the old intent without becoming a discovery candidate. Each subsequent
  // removal is eligible but resolves to no intent, forcing discovery to walk past it.
  for (let index = 0; index < 8; index++) {
    await f.client.update(id, { force: true, unset: [CLOSE_INTENT] });
    if (index < 7) await f.client.restore(id, String(applying + 1), { force: true });
  }
  const { result, counts } = await countStreamReads(t, [path], () => discoverCloseJournal(f.shared.engine, id, undefined));
  assert.deepEqual(result, journal);
  assert.deepEqual(counts, [1]);
});

test('close recovery confirms a committed member prefix with one native stream read', async t => {
  const { f, id, ids, token } = await recoveryFixture(t, 1);
  await f.shared.close(id, NOTE, token);
  const journal = JSON.parse(String((await f.client.get(id)).item[CLOSE_INTENT])) as CloseJournal;
  const dependent = journal.members[1];
  await f.client.update(ids[1], { title: 'Independent later progress' });
  const stable = closeBytes(f, ids);
  const { result, counts } = await countStreamReads(t, [getHistoryPath(f.pmRoot, ids[1])], () => inspectCloseMember(f.shared.engine, journal, dependent));
  assert.equal(result.forwarded, true);
  assert.deepEqual(counts, [1]);
  assert.deepEqual(closeBytes(f, ids), stable);
});

test('committed close replay makes one native stream read per member', async t => {
  const { f, id, ids, token } = await recoveryFixture(t, 2);
  await f.shared.close(id, NOTE, token);
  const stable = closeBytes(f, ids);
  const paths = ids.map(member => getHistoryPath(f.pmRoot, member));
  const replay = await countStreamReads(t, paths, () => f.shared.close(id, NOTE, token));
  assert.equal(replay.result.closed, true);
  assert.deepEqual(replay.counts, [1, 1, 1]);
  assert.deepEqual(closeBytes(f, ids), stable);
});

test('member capture resolves the native alias with one native stream read', async t => {
  const { f, id } = await recoveryFixture(t, 0);
  const path = getHistoryPath(f.pmRoot, id);
  const alias = id.split('-').at(-1)!;
  const capture = await countStreamReads(t, [path], () => captureCloseMember(f.shared.engine, alias));
  assert.equal(capture.result.member.id, id);
  assert.deepEqual(capture.counts, [1]);
});

test('stale recovery admits its current claim with one native stream read', async t => {
  const { f, id } = await recoveryFixture(t, 0);
  const { item, historyHead } = await captureCloseMember(f.shared.engine, id);
  const refused: { id: string; reason: string }[] = [];
  const recovery = await countStreamReads(t, [getHistoryPath(f.pmRoot, id)], () => recoveryItem(f.client, item, refused, f.pmRoot, f.repo));
  assert.deepEqual(recovery.result?.historyHead, historyHead);
  assert.deepEqual(refused, []);
  assert.deepEqual(recovery.counts, [1]);
});

test('Git compensation checks acquisition and later successors with one native stream read', async t => {
  const { f, id } = await recoveryFixture(t, 0);
  const { member } = await captureCloseMember(f.shared.engine, id);
  const successors = new Map<number, Record<string, unknown>>();
  for (let index = 1; index <= 3; index++) {
    await f.client.update(id, { title: `Public native successor ${index}` });
    const revision = await getItemAt(id, String(member.version + index), { pmRoot: f.pmRoot });
    successors.set(member.version + index, { ...revision.document.metadata, body: revision.document.body });
  }
  const acquired = await getItemAt(id, String(member.version), { pmRoot: f.pmRoot });
  const compensation = await countStreamReads(t, [getHistoryPath(f.pmRoot, id)], () => f.shared.engine.acquisitionSnapshot(id, member.version, acquired.document.metadata, successors));
  assert.equal(compensation.result.version, member.version + 3);
  assert.deepEqual(compensation.counts, [1]);
});

test('a service-capable host still uses its bound reads to recover the canonical member', async t => {
  const { f, id } = await recoveryFixture(t, 0);
  declareService(f);
  const { item, member, historyHead } = await captureCloseMember(f.shared.engine, id);
  assert.equal(member.id, id);
  const refused: { id: string; reason: string }[] = [];
  const recovered = await recoveryItem(f.client, item, refused, f.pmRoot, f.repo);
  assert.deepEqual(recovered?.historyHead, historyHead);
  assert.deepEqual(refused, []);
});

test('member capture refuses a missing native stream before admitting a restore target', async t => {
  const { f, id } = await recoveryFixture(t, 0);
  unlinkSync(getHistoryPath(f.pmRoot, id));
  await assert.rejects(captureCloseMember(f.shared.engine, id), { code: 'swarm_close_recovery_unsupported' });
  assert.equal((await f.client.get(id)).item[CLOSE_INTENT], undefined);
});

test('member capture does not accept a peer advance after the decision document read', async t => {
  const { f, id } = await recoveryFixture(t, 0);
  const itemPath = getItemPath(f.pmRoot, 'Task', id);
  const historyPath = getHistoryPath(f.pmRoot, id);
  const title = 'Public peer edit during member admission';
  let captured = false; let injected = false;
  const probe = t.mock.method(filesystem, 'readFile', new Proxy(filesystem.readFile, { async apply(target, receiver, args: unknown[]) {
    const bytes: unknown = await Reflect.apply(target, receiver, args);
    if (args[0] === historyPath) captured = true;
    if (captured && !injected && args[0] === itemPath) {
      injected = true;
      f.run('update', id, '--title', title);
    }
    return bytes;
  } })); syncBuiltinESMExports();
  try { await assert.rejects(captureCloseMember(f.shared.engine, id), { code: 'swarm_superseded' }); }
  finally { probe.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(injected, true);
  const { item } = await f.client.get(id);
  assert.equal(item.title, title);
  assert.equal(item[CLOSE_INTENT], undefined);
});

test('member capture refuses a changed identity from a bound current read', async t => {
  const { f, id } = await recoveryFixture(t, 0);
  const other = await f.item(); const stable = closeBytes(f, [id, other]);
  declareService(f);
  const get = f.client.get.bind(f.client);
  t.mock.method(f.client, 'get', async (...args: Parameters<typeof get>) => {
    const view = await get(...args);
    return args[1]?.at === undefined && 'item' in view ? { ...view, item: { ...view.item, id: other } } : view;
  });
  await assert.rejects(captureCloseMember(f.shared.engine, id), { code: 'swarm_superseded' });
  assert.deepEqual(closeBytes(f, [id, other]), stable);
});
