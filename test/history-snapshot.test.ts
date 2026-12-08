import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { createHistoryEntry, emptyImportedDocument, getHistoryPath, getItemAt, getSettingsPath, readHistoryEntries, runWithConfigurationOnlySettings, sealHistoryRecord } from '@unbrained/pm-cli/sdk';
import { historySnapshot, projectedMutationSnapshot } from '../src/inspection.ts';
import { readNativeHistory } from '../src/native-history.ts';
import { SettingsRefusal } from '../src/settings.ts';
import { sharedFixture } from './shared-helpers.ts';

/** Native history access remains useful for fenced cleanup independently of close recovery. */
test('historical snapshots retain exact native prefixes and refuse unavailable versions', async t => {
  const f = await sharedFixture(t); const id = await f.item(); const first = await historySnapshot(f.pmRoot, id);
  await f.client.update(id, { title: 'Public next native version' });
  const old = await historySnapshot(f.pmRoot, id, first.version); assert.deepEqual(old.historyHead, first.historyHead);
  await assert.rejects(historySnapshot(f.pmRoot, id, 99999), SettingsRefusal);
  const path = getHistoryPath(f.pmRoot, id); const saved = readFileSync(path, 'utf8');
  writeFileSync(path, ''); try { await assert.rejects(historySnapshot(f.pmRoot, id), SettingsRefusal); } finally { writeFileSync(path, saved); }
});

test('native history snapshot refuses an independent append between its certified reads', async t => {
  const f = await sharedFixture(t); const id = await f.item(); const path = getHistoryPath(f.pmRoot, id); let injected = false; const original = fs.readFile;
  const hook = t.mock.method(fs, 'readFile', new Proxy(original, { async apply(target, receiver, args: unknown[]) {
    const result: unknown = await Reflect.apply(target, receiver, args);
    if (!injected && String(args[0]) === path) { injected = true; f.run('update', id, '--title', 'Public peer history append'); }
    return result;
  } })); syncBuiltinESMExports();
  try { await assert.rejects(historySnapshot(f.pmRoot, id), error => error instanceof SettingsRefusal && error.code === 'swarm_document_changed'); }
  finally { hook.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(injected, true); assert.equal((await f.client.get(id)).item.title, 'Public peer history append');
});

test('compacted snapshots keep their durable version addresses', async t => {
  const f = await sharedFixture(t); const id = await f.item();
  for (let index = 1; index <= 4; index++) await f.client.update(id, { title: `Public native revision ${index}` });
  assert.equal((await f.client.historyCompact(id, { before: '4', force: true })).changed, true);
  const stream = await readNativeHistory(f.pmRoot, id);
  assert.equal(stream.entries[0].op, 'history_compact_baseline');
  const latest = stream.entries.at(-1)!;
  const native = await getItemAt(id, latest.ts, { pmRoot: f.pmRoot });
  assert.notEqual(native.as_of_version, null);
  assert.notEqual(native.as_of_version, stream.entries.length);
  assert.deepEqual(await stream.at(latest.ts), native);
  assert.deepEqual(await stream.at(String(native.as_of_version)), await getItemAt(id, String(native.as_of_version), { pmRoot: f.pmRoot }));
  for await (const document of stream.documentsAt([native.as_of_version!])) assert.deepEqual(document, native.document);
  await assert.rejects(historySnapshot(f.pmRoot, id, 1), SettingsRefusal);
});

test('batch replay retains SDK replies for legacy baselines, inexact snapshots and invalid bridges', async t => {
  const f = await sharedFixture(t);
  const id = await f.item();
  await f.client.update(id, { title: 'Later public revision' });
  const path = getHistoryPath(f.pmRoot, id);
  const [first, second] = await readHistoryEntries(path, id);
  const baseline = (await getItemAt(id, '1', { pmRoot: f.pmRoot })).document;
  const later = (await getItemAt(id, '2', { pmRoot: f.pmRoot })).document;
  const legacy = createHistoryEntry({ nowIso: first.ts, author: 'legacy-test', op: 'update', before: emptyImportedDocument(), after: baseline });
  writeFileSync(path, `${JSON.stringify(legacy)}\n${JSON.stringify(second)}\n`);
  const recovered = [];
  for await (const document of (await readNativeHistory(f.pmRoot, id)).documentsAt([1, 2])) recovered.push(document);
  assert.deepEqual(recovered, [baseline, later]);

  for (const [entries, diagnostic] of [
    [[sealHistoryRecord({ ...first, replay_inexact: true }), second], /historical state cannot be reconstructed/],
    [[first, sealHistoryRecord({ ...second, bridge: { version: 1, breaks: [], segment_digest: second.after_hash } })], /History cannot be replayed/],
  ] as const) {
    writeFileSync(path, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
    await assert.rejects(getItemAt(id, entries[0].replay_inexact ? '1' : '2', { pmRoot: f.pmRoot }), diagnostic);
    const projections = (await readNativeHistory(f.pmRoot, id)).documentsAt([1, 2]);
    if (entries[0].replay_inexact !== true) assert.deepEqual((await projections.next()).value, baseline);
    await assert.rejects(projections.next(), diagnostic);
  }
});

test('a projected decision refuses a different document identity and an unreadable history stream', async t => {
  const f = await sharedFixture(t);
  const id = await f.item();
  await assert.rejects(projectedMutationSnapshot(f.pmRoot, id, async () => ({ id: 'public-other-item' })), { code: 'swarm_superseded' });
  writeFileSync(getHistoryPath(f.pmRoot, id), 'history is not JSON\n');
  await assert.rejects(projectedMutationSnapshot(f.pmRoot, id, async () => ({ id })), { code: 'swarm_superseded' });
});

test('a retained legacy checkpoint cannot supply a stable ordinal', async t => {
  const f = await sharedFixture(t); const id = await f.item(); const path = getHistoryPath(f.pmRoot, id);
  const native = await getItemAt(id, '1', { pmRoot: f.pmRoot });
  const ts = native.as_of_timestamp;
  const checkpoint = createHistoryEntry({ nowIso: ts, author: 'legacy-test', op: 'history_compact_baseline', before: emptyImportedDocument(), after: native.document });
  writeFileSync(path, `${JSON.stringify(checkpoint)}\n`);
  const stream = await readNativeHistory(f.pmRoot, id);
  const byTime = await stream.at(ts);
  assert.equal(byTime.as_of_version, null);
  assert.deepEqual(byTime, await getItemAt(id, ts, { pmRoot: f.pmRoot }));
  await assert.rejects(historySnapshot(f.pmRoot, id), SettingsRefusal);
});

for (const persisted of [false, true]) test(`an incorrect ${persisted ? 'stored' : 'captured'} after_hash cannot yield a revision through fallback`, async t => {
  const f = await sharedFixture(t); const id = await f.item();
  await f.client.update(id, { title: 'Public native revision' });
  const path = getHistoryPath(f.pmRoot, id); const saved = readFileSync(path, 'utf8');
  const lines = saved.trimEnd().split('\n');
  const final = JSON.parse(lines.at(-1)!) as { after_hash: string };
  lines[lines.length - 1] = JSON.stringify({ ...final, after_hash: '0'.repeat(64) });
  const damaged = `${lines.join('\n')}\n`;
  if (persisted) writeFileSync(path, damaged);
  let reads = 0;
  const hook = t.mock.method(fs, 'readFile', new Proxy(fs.readFile, { apply(target, receiver, args: unknown[]) {
    if (args[0] === path && ++reads === 1 && !persisted) return Promise.resolve(Buffer.from(damaged));
    return Reflect.apply(target, receiver, args);
  } })); syncBuiltinESMExports();
  try {
    const stream = await readNativeHistory(f.pmRoot, id);
    await assert.rejects(stream.at(String(stream.entries.length)), (error: unknown) => error instanceof Error && Reflect.get(Object(error.cause), 'fallback') === 'replay_unavailable');
    assert.equal(reads, 2, 'one capture plus one fallback after hash verification failed');
  } finally { hook.mock.restore(); syncBuiltinESMExports(); if (persisted) writeFileSync(path, saved); }
});

test('valid history of another native identity cannot supply a revision', async t => {
  const f = await sharedFixture(t); const id = await f.item(); const other = await f.item();
  const path = getHistoryPath(f.pmRoot, id);
  writeFileSync(path, readFileSync(getHistoryPath(f.pmRoot, other)));
  const stream = await readNativeHistory(f.pmRoot, id);
  await assert.rejects(stream.at('1'), /expected/);
});

for (const changed of [false, true]) test(`a temporary projection failure ${changed ? 'refuses a changed stream' : 'falls back to the same captured revision'}`, async t => {
  const f = await sharedFixture(t); const id = await f.item(); const history = await readNativeHistory(f.pmRoot, id);
  const path = getSettingsPath(f.pmRoot); const historyPath = getHistoryPath(f.pmRoot, id);
  const saved = readFileSync(historyPath, 'utf8');
  let injected = false;
  const hook = t.mock.method(fs, 'lstat', new Proxy(fs.lstat, { apply(target, receiver, args: unknown[]) {
    if (!injected && String(args[0]) === path) {
      injected = true;
      if (changed) writeFileSync(historyPath, `${saved}\n`);
      throw Object.assign(new Error('Temporary settings stat failure'), { code: 'EIO' });
    }
    return Reflect.apply(target, receiver, args);
  } })); syncBuiltinESMExports();
  try {
    const project = () => runWithConfigurationOnlySettings(f.pmRoot, () => history.at('1'));
    if (changed) await assert.rejects(project(), /Native history changed during preparation/);
    else assert.deepEqual(await project(), { ...await getItemAt(id, '1', { pmRoot: f.pmRoot }), fallback: 'projection_unavailable' });
    assert.equal(injected, true);
  } finally { hook.mock.restore(); syncBuiltinESMExports(); if (changed) writeFileSync(historyPath, saved); }
});

test('an absent or unreadable history file never supplies a live revision', async t => {
  const f = await sharedFixture(t); const id = await f.item(); const path = getHistoryPath(f.pmRoot, id);
  const saved = readFileSync(path, 'utf8');
  unlinkSync(path);
  try { await assert.rejects(historySnapshot(f.pmRoot, id), SettingsRefusal); }
  finally { writeFileSync(path, saved); }
  const hook = t.mock.method(fs, 'stat', new Proxy(fs.stat, { apply(target, receiver, args: unknown[]) {
    if (args[0] === path) return Promise.reject(Object.assign(new Error('History stat failure'), { code: 'EIO' }));
    return Reflect.apply(target, receiver, args);
  } })); syncBuiltinESMExports();
  try { await assert.rejects(historySnapshot(f.pmRoot, id), SettingsRefusal); }
  finally { hook.mock.restore(); syncBuiltinESMExports(); }
});
