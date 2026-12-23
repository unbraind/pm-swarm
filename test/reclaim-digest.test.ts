import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { estimatePmOutputTokens } from '@unbrained/pm-cli/sdk';
import { encodeToon } from '@unbrained/pm-cli/sdk/testing';
import type { ResumeDigest, ResumeDigestResult } from '../index.ts';
import { processExit, runProcess } from './process-helpers.ts';
import { sharedFixture } from './shared-helpers.ts';
import { testTime } from './support/time.ts';

type Fixture = Awaited<ReturnType<typeof sharedFixture>>;
type DigestRow = { id: string; agent: string; token: string } & ResumeDigestResult;

/** Hold the clock constant only in selected fixture processes. */
function fixtureClock(f: Fixture, now: number, holdProcess = false): string {
  const preload = join(f.repo, 'clock.mjs');
  writeFileSync(preload, `
    const now = ${now};
    globalThis.Date = new Proxy(Date, {
      construct(Date, args) { return new Date(...(args.length === 0 ? [now] : args)); },
      apply(Date) { return new Date(now).toString(); },
      get(Date, key) { return key === 'now' ? () => now : Reflect.get(Date, key); },
    });
    ${holdProcess ? 'setInterval(() => {}, 1000);' : ''}
  `);
  return `--import=${pathToFileURL(preload).href}`;
}

/** Prepare old claim evidence in a disposable tracker without waiting for its heartbeat window. */
async function ageClaim(f: Fixture, id: string, claimedAt = '2020-01-01T00:00:00.000Z') {
  await f.client.claim(id, { author: 'lost-worker' });
  await f.client.update(id, { field: ['swarm_token=1', `swarm_claimed_at=${claimedAt}`] });
}

/** Recover from an explicit destination through native CLI parsing and rendering. */
function recover(f: Fixture, ...args: string[]) {
  const result = f.run('swarm', 'reclaim', '--stale-after', '60', '--to', 'receiver', '--resume-digest', ...args);
  return result.recovered as DigestRow[];
}

/** Fail with the actual public row if a digest was unavailable. */
function digestOf(row: DigestRow): ResumeDigest {
  assert.ok('resume_digest' in row, JSON.stringify(row));
  return row.resume_digest;
}

test('a process claims and dies, two real recoveries race, and the winner continues using the digest', { timeout: testTime(120000) }, async t => {
  const f = await sharedFixture(t);
  const id = await f.item(['src/parser.ts'], 2, 'parser');
  const dependency = await f.item([], 2, 'grammar');
  await f.client.update(id, { title: 'Resume parser', description: 'Carry parser state forward.', acceptanceCriteria: 'Preserve "quoted" fields.\nVerify naïve input.' });
  await f.client.docs(id, { add: ['docs/parser.md'] });
  await f.client.run('test', { id, options: { add: ['command=node --version'] } });
  f.run('config', 'project', 'set', 'test-result-tracking', '--policy', 'enabled');
  const evidence = f.run('test', id, '--run').evidence_recording;
  assert.equal((evidence as { recorded: boolean }).recorded, true, JSON.stringify(evidence));

  const workerEnv = { ...f.env, NODE_OPTIONS: fixtureClock(f, Date.now() - 120000, true) };
  const worker = spawn(process.execPath, [f.host, 'swarm', 'start', id, '--agent', 'lost-worker', '--json'], {
    cwd: f.repo, env: workerEnv, stdio: ['ignore', 'pipe', 'inherit'], timeout: testTime(120000),
  });
  const exited = processExit(worker, 'close');
  t.after(() => { if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL'); });
  const output = createInterface({ input: worker.stdout });
  const [reply] = await Promise.race([once(output, 'line'), exited.then(() => assert.fail('worker exited before claiming'))]);
  const claim = JSON.parse(reply);
  assert.equal(claim.token, '1');
  await f.client.update(id, { author: 'lost-worker', blockedBy: dependency, blockedReason: 'Grammar review remains open.', dep: [`id=${dependency},kind=related`], comment: ['Completed parsing.'] });
  await f.client.notes(id, { add: 'Validated the token stream.', author: 'lost-worker' });
  await f.client.learnings(id, { add: 'An escaped separator is literal.', author: 'lost-worker' });
  worker.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  const attempts = await Promise.all(['receiver', 'competitor'].map(agent => runProcess(process.execPath, [f.host, 'swarm', 'reclaim', '--agent', agent, '--to', agent, '--stale-after', '60', '--resume-digest', '--json'], f.repo, f.env)));
  const rows = attempts.flatMap(result => {
    assert.equal(result.code, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout).recovered as DigestRow[];
  });
  assert.equal(rows.length, 1);
  const digest = digestOf(rows[0]);
  assert.deepEqual({ id: digest.id, token: digest.token, agent: digest.agent }, { id, token: '2', agent: rows[0].agent });
  assert.equal(digest.token_budget, 1600);
  assert.equal(digest.item_text, 'untrusted');
  assert.equal(digest.context.acceptance_criteria, 'Preserve "quoted" fields.\nVerify naïve input.');
  assert.deepEqual(digest.context.tests, [{ command: 'node --version' }]);
  assert.deepEqual(digest.context.files, ['src/parser.ts']);
  assert.deepEqual(digest.context.docs, ['docs/parser.md']);
  assert.equal(digest.context.comments?.[1].text, 'Completed parsing.');
  assert.equal(digest.context.notes?.[0].text, 'Validated the token stream.');
  assert.equal(digest.context.learnings?.[0].text, 'An escaped separator is literal.');
  assert.equal(digest.context.test_runs?.[0].status, 'passed');
  assert.equal(digest.context.blocked_by, dependency);
  assert.equal(digest.context.blocked_reason, 'Grammar review remains open.');
  assert.deepEqual(digest.context.dependencies, [{ id: dependency, kind: 'blocked_by' }, { id: dependency, kind: 'related' }]);
  assert.equal(digest.context.blockers?.open[0].id, dependency);
  assert.equal(digest.omission_receipt.has_omissions, false);

  // The replacement needs only the new fence and the evidence in the digest.
  const resumed = f.run('swarm', 'sync', digest.id, '--agent', digest.agent, '--token', digest.token, '--files', digest.context.files![0] + ',src/resumed.ts', '--apply');
  assert.equal(resumed.id, id);
  const stale = f.cli('swarm', 'sync', digest.id, '--agent', 'lost-worker', '--token', claim.token, '--files', 'src/stale.ts', '--apply', '--json');
  assert.equal(stale.status, 2);
  assert.match(stale.stderr + stale.stdout, /swarm_stale_fence/);
  const snapshot = f.run('get', digest.id, '--at', String(digest.version), '--fields', 'assignee,swarm_token');
  assert.deepEqual(snapshot.item, { id, assignee: digest.agent, swarm_token: digest.token });
});

test('budget omissions identify whole fields and the SDK follow-up reads the committed revision', async t => {
  const f = await sharedFixture(t);
  const id = await f.item([], 2, 'large');
  const credential = ['ghp_', 'x'.repeat(36)].join('');
  await f.client.update(id, { acceptanceCriteria: 'Keep newline boundaries.', body: 'Oversized context. '.repeat(500), comment: [`Hidden example ${credential}`] });
  await ageClaim(f, id);
  const [row] = recover(f, '--token-budget', '500');
  assert.equal(row.id, id);
  const digest = digestOf(row);
  assert.equal(digest.context.acceptance_criteria, 'Keep newline boundaries.');
  assert.deepEqual(digest.omission_receipt.omitted_field_groups, [
    { name: 'comments', restore_with: 'withheld: privacy' }, { name: 'body', restore_with: '--fields body' },
  ]);
  assert.equal(digest.omission_receipt.omitted_field_group_count, 2);
  assert.doesNotMatch(JSON.stringify(row), new RegExp(credential));
  assert.match(digest.read_omissions!, /--fields body --output-budget unbounded --output-limit unbounded/);
  for (const rendered of [JSON.stringify(digest), encodeToon(digest)]) {
    assert.ok(estimatePmOutputTokens(Buffer.byteLength(rendered + '\n')) <= 500);
  }
  await f.client.update(id, { force: true, body: 'Edited after recovery.' });
  const followup = spawnSync('/bin/sh', ['-c', `pm() { node "$DIGEST_TEST_PM" "$@"; }; ${digest.read_omissions!} --json`], {
    cwd: f.repo, env: { ...f.env, DIGEST_TEST_PM: f.host }, encoding: 'utf8', timeout: testTime(300000),
  });
  assert.equal(followup.status, 0, followup.stderr + followup.stdout);
  const restored = JSON.parse(followup.stdout);
  assert.equal(restored.as_of_version, digest.version);
  assert.match(restored.item.body, /^Oversized context\./);
  assert.doesNotMatch(followup.stdout, /Hidden example|Edited after recovery/);
});

test('digest admission is opt-in and an infeasible budget leaves the committed takeover visible', async t => {
  const f = await sharedFixture(t);
  const id = await f.item();
  await ageClaim(f, id);
  const preview = f.run('swarm', 'reclaim', '--stale-after', '60', '--to', 'receiver', '--dry-run');
  assert.equal(preview.dry_run, true);
  assert.deepEqual((preview.recovered as { id: string }[]).map(row => row.id), [id]);
  for (const args of [
    ['--stale-after', '0'],
    ['--resume-digest'], ['--resume-digest', '--to', 'receiver', '--dry-run'],
    ['--token-budget', '512'], ['--resume-digest', '--to', 'receiver', '--token-budget', '0'],
  ]) {
    const refused = f.cli('swarm', 'reclaim', '--stale-after', '60', ...args, '--json');
    assert.equal(refused.status, 2, refused.stdout + refused.stderr);
    assert.match(refused.stdout + refused.stderr, /swarm_input_invalid/);
  }
  assert.equal((await f.client.get(id)).item.assignee, 'lost-worker');
  const [row] = recover(f, '--token-budget', '1');
  assert.deepEqual(row, { id, token: '2', agent: 'receiver', resume_digest_error: 'budget_too_small' });
  assert.equal((await f.client.get(id)).item.assignee, 'receiver');
  assert.deepEqual(recover(f), []);
});

test('embedded SDK callers use the same digest option and recover from a tracker without a CLI selector', async t => {
  const f = await sharedFixture(t);
  const id = await f.item();
  await f.client.update(id, { body: 'Large original item body. '.repeat(400) });
  await ageClaim(f, id);
  for (const args of [
    [60, undefined, false, undefined, { resumeDigest: true }],
    [60, 'receiver', true, undefined, { resumeDigest: true }],
    [60, 'receiver', false, undefined, { resumeDigest: false }],
  ]) await assert.rejects(Reflect.apply(f.shared.reclaim, f.shared, args), { code: 'swarm_input_invalid' });
  const result = await f.shared.reclaim(60, 'receiver', false, undefined, { resumeDigest: true, tokenBudget: 500 });
  const digest = digestOf(result.recovered[0]);
  assert.equal(digest.id, id);
  assert.equal(digest.token, '2');
  assert.doesNotMatch(digest.read_omissions!, /--path/);
});

test('a host without the item revision API refuses the digest before any claim moves', async t => {
  const f = await sharedFixture(t);
  const id = await f.item();
  await ageClaim(f, id);
  Object.defineProperty(f.client, 'readItemRevision', { value: undefined, configurable: true });
  await assert.rejects(f.shared.reclaim(60, 'receiver', false, undefined, { resumeDigest: true }), { code: 'swarm_sdk_mismatch' });
  const { item } = await f.client.get(id);
  assert.deepEqual([item.assignee, item.swarm_token], ['lost-worker', '1']);
  const { recovered } = await f.shared.reclaim(60, 'receiver');
  assert.deepEqual(recovered.map(row => [row.id, row.agent, row.token]), [[id, 'receiver', '2']]);
});

test('peer generations racing SDK reads and a failed SDK read preserve successful recoveries', async t => {
  const f = await sharedFixture(t);
  const preload = join(f.repo, 'digest-read.mjs');
  writeFileSync(preload, `
    import { spawnSync } from 'node:child_process';
    import { PmClient } from ${JSON.stringify(import.meta.resolve('@unbrained/pm-cli/sdk'))};
    const get = PmClient.prototype.get;
    const revision = PmClient.prototype.readItemRevision;
    let late;
    function advance(id) {
      const peer = spawnSync(process.execPath, [process.env.DIGEST_TEST_PM, 'update', id, '--author', 'peer', '--force', '--assignee', 'peer', '--field', 'swarm_token=3'], { encoding: 'utf8', timeout: 120000 });
      if (peer.status !== 0) throw new Error(peer.stderr + peer.stdout);
    }
    PmClient.prototype.get = async function (id, options) {
      if (!options?.fields?.includes('acceptance_criteria') || !options?.fields?.includes('swarm_token')) return get.call(this, id, options);
      if (id.endsWith('-before-read')) advance(id);
      const result = await get.call(this, id, options);
      if (id.endsWith('-failed-read')) throw new Error('Synthetic digest read failure');
      if (id.endsWith('-peer-read')) advance(id);
      if (id.endsWith('-late-read')) late = id;
      return result;
    };
    PmClient.prototype.readItemRevision = async function (id) {
      const result = await revision.call(this, id);
      if (late === id) { late = undefined; advance(id); }
      return result;
    };
  `);
  Object.assign(f.env, { DIGEST_TEST_PM: f.host, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` });
  const unavailable = await f.item([], 2, 'failed-read');
  const peers = [];
  for (const suffix of ['before-read', 'peer-read', 'late-read']) {
    const peer = await f.item([], 2, suffix);
    await f.client.update(peer, { acceptanceCriteria: 'Evidence for the original destination only.' });
    await ageClaim(f, peer);
    peers.push(peer);
  }
  await ageClaim(f, unavailable);
  const recovered = recover(f);
  assert.deepEqual(recovered.find(row => row.id === unavailable), { id: unavailable, token: '2', agent: 'receiver', resume_digest_error: 'unavailable' });
  for (const peer of peers) {
    assert.deepEqual(recovered.find(row => row.id === peer), { id: peer, token: '2', agent: 'receiver', resume_digest_error: 'superseded' });
    const item = (await f.client.get(peer)).item;
    assert.deepEqual([item.assignee, item.swarm_token], ['peer', '3']);
  }
  const currentReceiver = (await f.client.get(unavailable)).item;
  assert.deepEqual([currentReceiver.assignee, currentReceiver.swarm_token], ['receiver', '2']);
});

test('a committed transfer without a native write observation cannot publish a digest', async t => {
  const f = await sharedFixture(t);
  const id = await f.item();
  await ageClaim(f, id);
  writeFileSync(join(f.pmRoot, 'extensions/pm-swarm/entry.js'), `
    import swarm from ${JSON.stringify(new URL('../index.ts', import.meta.url).href)};
    export default { ...swarm, activate(api) { return swarm.activate({ ...api, hooks: { ...api.hooks, onWrite() {} } }); } };
  `);
  assert.deepEqual(recover(f), [{ id, token: '2', agent: 'receiver', resume_digest_error: 'unavailable' }]);
  const item = (await f.client.get(id)).item;
  assert.deepEqual([item.assignee, item.swarm_token], ['receiver', '2']);
});

test('legacy reclaim stdout and exit status match the main branch receipt in JSON and TOON', async t => {
  for (const json of [true, false]) await t.test(json ? 'JSON' : 'TOON', async cell => {
    const f = await sharedFixture(cell);
    const id = await f.item(['src/parser.ts'], 2, 'legacy');
    const claimedAt = '2020-01-01T00:00:00.000Z';
    const at = '2030-01-02T03:04:05.000Z';
    await ageClaim(f, id, claimedAt);
    f.env.NODE_OPTIONS = fixtureClock(f, Date.parse(at));
    const result = f.cli('swarm', 'reclaim', '--stale-after', '60', '--to', 'receiver', ...(json ? ['--json'] : []));
    const expected = { dry_run: false, recovered: [{
      id, previous_owner: 'lost-worker', agent: 'receiver', token: '2', context: {
        id, title: 'Shared work', status: 'open', priority: 2, files: ['src/parser.ts'], files_omitted: 0, comments: [],
        from: 'lost-worker', to: 'receiver', token: '2', note: `Swarm reclaim: previous owner lost-worker; last heartbeat not recorded; previous token 1; destination receiver; claim baseline ${claimedAt}`, at,
      },
    }], refused: [] };
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(result.stdout, (json ? JSON.stringify(expected) : encodeToon(expected)) + '\n');
  });
});
