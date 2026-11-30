import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import filesystem from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { getHistoryPath, getItemPath, getSettingsPath } from '@unbrained/pm-cli/sdk';
import { assertCompensated, closeBytes, closeProcess, recoveryFixture } from './close-recovery-helpers.ts';

/** Fail the checkpoint flush, leaving native item, history and lock operations intact. */
async function withFailedSync(t: TestContext, target: string, operation: () => Promise<unknown>): Promise<void> {
  let failed = false;
  const original = filesystem.open;
  const interceptor = t.mock.method(filesystem, 'open', async (...args: Parameters<typeof original>) => {
    const handle = await original(...args);
    if (args[0] === target && !failed) t.mock.method(handle, 'sync', async () => {
      failed = true; throw Object.assign(new Error('Checkpoint flush unavailable'), { code: 'EIO' });
    });
    return handle;
  });
  syncBuiltinESMExports();
  try { await assert.rejects(operation, { code: 'swarm_compensation_partial' }); }
  finally { interceptor.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(failed, true, 'the retry must reach the requested durability barrier');
}

for (const count of [1, 2, 3]) test(`interrupted compensation checkpoints (dependents=${count})`, async t => {
  for (let restored = 0; restored <= count; restored++) await t.test(`after ${restored} dependent restores`, async child => {
    const { f, id, ids, token, before } = await recoveryFixture(child, count);
    const kill = restored === 0 ? { boundary: 'compensation_native' } : { boundary: 'progress_native', occurrence: restored };
    const crash = closeProcess(f, id, token, { fail: 'before_commit', kill });
    assert.equal(crash.signal, 'SIGKILL', crash.stdout + crash.stderr);
    assert.equal(crash.boundaries.filter(boundary => boundary === 'restored').length, restored);
    const proofCache = () => [getSettingsPath(f.pmRoot), getHistoryPath(f.pmRoot, '_workspace')].map(path => readFileSync(path));
    const saved = closeBytes(f, ids); const savedCache = proofCache();
    const item = getItemPath(f.pmRoot, 'Task', id);
    const history = getHistoryPath(f.pmRoot, id);
    // Exercise both files and supported directories once, then check the history barrier at every checkpoint.
    const paths = count === 1 && restored === 0
      ? [item, history, ...(process.platform === 'win32' ? [] : [dirname(item), dirname(history)])]
      : [history];
    for (const target of paths) {
      await withFailedSync(child, target, () => f.shared.close(id, 'Public native completion', token));
      assert.deepEqual(closeBytes(f, ids), saved, 'a failed checkpoint barrier must preserve every item and audit byte');
      assert.deepEqual(proofCache(), savedCache, 'proofs remain available until the recovery checkpoint is durable');
    }
    const resumed = closeProcess(f, id, token);
    assert.equal(resumed.outcome?.code, 'swarm_close_compensated', resumed.stdout + resumed.stderr);
    assertCompensated(f, ids, before);
    const settled = closeBytes(f, ids);
    for (const stream of settled.histories) assert.equal(stream.trim().split('\n').filter(line => JSON.parse(line).op === 'restore').length, 1);
    assert.equal(closeProcess(f, id, token).outcome?.code, 'swarm_close_compensated');
    assert.deepEqual(closeBytes(f, ids), settled);
  });
});
