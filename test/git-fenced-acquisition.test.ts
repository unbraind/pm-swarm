import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { getHistoryPath, readHistoryEntries } from '@unbrained/pm-cli/sdk';
import { gitEnvironment } from '../src/git-environment.ts';
import { historySnapshot } from '../src/inspection.ts';
import { snapshotGitResources } from './git-helpers.ts';
import { peerBytes } from './history-aba-helpers.ts';
import { fixture } from './helpers.ts';
import { monitorLeaseHolder, runProcess } from './process-helpers.ts';
import { SharedTracker } from '../src/shared-tracker.ts';
import { publicTmpdir } from './support/public-tmp.ts';
import { testTime } from './support/time.ts';

const host = join(import.meta.dirname, '../node_modules/.bin/pm');
type GitFixture = Awaited<ReturnType<typeof fixture>>;

/** Run the public CLI and decode the unmodified host receipt. */
function run(f: GitFixture, ...args: string[]) {
  const result = swarmCli(f, args);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

/** Compare the whole native document, history and local Git registrations on a refused write. */
function refusesFence(f: GitFixture, id: string, args: string[], refusal = /swarm_stale_fence/) {
  const before = peerBytes(f.pmRoot, id);
  const resources = snapshotGitResources(f.repo);
  const result = swarmCli(f, args);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, refusal);
  assert.deepEqual(peerBytes(f.pmRoot, id), before);
  assert.deepEqual(snapshotGitResources(f.repo), resources);
}

/** Give child processes the same isolated tracker as the SDK fixture. */
function laneEnvironment(f: GitFixture) {
  return gitEnvironment({ PATH: process.env.PATH, HOME: f.root, PM_SOURCE_WORKSPACE_ROOT: f.repo, PM_PATH: f.pmRoot, PM_AUTHOR: 'swarm-test', PM_GLOBAL_PATH: join(f.root, 'global-pm'), PM_TELEMETRY_DISABLED: '1', PM_SENTRY_DISABLED: '1' });
}

/** Call a public swarm command without inheriting host tracker or Git configuration. */
function swarmCli(f: GitFixture, args: string[]) {
  return spawnSync(process.execPath, [host, 'swarm', ...args, '--json'],
    { cwd: f.repo, env: laneEnvironment(f), encoding: 'utf8', timeout: testTime(300000) });
}

test('Git next races in real processes and publishes exactly one complete fence', async t => {
  const f = await fixture(t, publicTmpdir());
  const id = await f.item(['src/race.ts']);
  f.save();
  const baseline = (await historySnapshot(f.pmRoot, id)).version;
  const results = await Promise.all(['first', 'second'].map(agent => runProcess(process.execPath,
    [host, 'swarm', 'next', '--git-fence', '--agent', agent, '--json'], f.repo, laneEnvironment(f))));
  const receipts = results.map(result => {
    assert.equal(result.code, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  });
  const winner = receipts.find(receipt => receipt.selected === id);
  const loser = receipts.find(receipt => receipt.selected === null);
  assert.equal(winner?.token, '1');
  assert.equal(loser?.token, undefined);
  assert.equal(loser?.reason, 'No ready unclaimed candidate can start safely');
  const history = await readHistoryEntries(getHistoryPath(f.pmRoot, id), id);
  assert.deepEqual(history.slice(baseline).map(entry => entry.op), ['claim', 'update']);
  const claim = (await historySnapshot(f.pmRoot, id, baseline + 1)).document.metadata;
  const lane = (await historySnapshot(f.pmRoot, id, baseline + 2)).document.metadata;
  assert.equal(claim.swarm_token, undefined);
  assert.equal(claim.swarm_branch, undefined);
  assert.equal(lane.swarm_token, winner.token);
  assert.equal(lane.swarm_branch, winner.branch);
  assert.equal(lane.assignee, receipts[0] === winner ? 'first' : 'second');
});

test('Git acquisition preference follows flags, settings and the public boolean contract', async t => {
  const f = await fixture(t, publicTmpdir());
  const id = (await f.client.create({ id: 'parser-task', type: 'Task', title: 'Update the parser', file: ['path=src/parser.ts'] })).item.id;
  f.save();
  assert.equal(run(f, 'settings').swarm.git_fence, undefined);
  assert.equal(run(f, 'next', '--git-fence', '--dry-run').token, undefined);
  for (const command of ['next', 'start', 'settings']) {
    const help = spawnSync(process.execPath, [host, 'swarm', command, '--help'], { cwd: f.repo, env: laneEnvironment(f), encoding: 'utf8', timeout: testTime(300000) });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--git-fence.*Fence fresh Git lanes/);
    const contract = spawnSync(process.execPath, [host, 'contracts', '--command', 'swarm ' + command, '--flags-only', '--json'], { cwd: f.repo, env: laneEnvironment(f), encoding: 'utf8', timeout: testTime(300000) });
    assert.equal(contract.status, 0, contract.stderr);
    const schema = JSON.parse(contract.stdout);
    const row = schema.command_flags.find((surface: { command: string }) => surface.command === 'swarm ' + command);
    const flag = row?.flags.find((entry: { flag: string }) => entry.flag === '--git-fence');
    assert.equal(flag?.value_type, 'boolean');
    assert.equal(flag?.sdk_option, 'gitFence');
  }
  assert.throws(() => run(f, 'next', '--git-fence=invalid'), /boolean switches/);
  assert.equal(run(f, 'settings', '--no-git-fence', '--apply').swarm.git_fence, false);
  const example = run(f, 'start', id, '--git-fence', '--agent', 'worker');
  assert.deepEqual({ id: example.id, branch: example.branch, token: example.token },
    { id: 'swarm-test-parser-task', branch: 'swarm/swarm-test-parser-task', token: '1' });
  assert.equal(run(f, 'settings', '--git-fence', '--apply').swarm.git_fence, true);
  const legacy = await f.item(['src/legacy.ts']);
  assert.equal(run(f, 'next', '--no-git-fence').selected, legacy);
  assert.equal((await f.client.get(legacy)).item.swarm_token, undefined);
  const miss = swarmCli(f, ['interrupt', legacy, '--reason', 'capacity_exhausted', '--capacity', 'runner']);
  assert.equal(miss.status, 2);
  // pm refuses the call before the package runs, because the command declares --token as needed.
  assert.match(miss.stdout + miss.stderr, /missing_required_option/);
  const empty = swarmCli(f, ['interrupt', legacy, '--reason', 'capacity_exhausted', '--capacity', 'runner', '--token', '']);
  assert.equal(empty.status, 2);
  assert.match(empty.stdout + empty.stderr, /swarm_input_invalid/);
  const configured = await f.item(['src/configured.ts']);
  const acquired = run(f, 'next');
  assert.equal(acquired.selected, configured);
  assert.equal(acquired.token, '1');
  assert.equal((await f.client.get(configured)).item.swarm_token, '1');
  const sdkItem = await f.item(['src/sdk.ts']);
  const sdk = await f.swarm.next(undefined, false, undefined, undefined, { git_fence: undefined });
  assert.equal(sdk.selected, sdkItem);
  assert.equal(sdk.token, '1');

  const invalid = await f.item(['src/invalid.ts']);
  await assert.rejects(f.swarm.start(invalid, { git_fence: 'true' as unknown as boolean }), { code: 'swarm_settings_invalid' });
  assert.equal((await f.client.get(invalid)).item.assignee, undefined);
  const retryFlags = [['start', invalid, '--git-fence'], ['next', '--dry-run', '--no-git-fence'], ['next', '--git-fence']];
  for (const args of retryFlags) {
    const result = swarmCli(f, [...args, '--capacity', 'missing,fallback']);
    assert.equal(result.status, 2);
    const refusal = JSON.parse(result.stderr || result.stdout);
    assert.equal(refusal.code, 'capacity_undeclared');
    assert.ok(refusal.details.next_command.startsWith(`pm swarm ${args.join(' ')} --agent swarm-test --capacity fallback`));
  }
});

test('a killed Git worker is reclaimed and cannot sync with its former fence', async t => {
  const f = await fixture(t, publicTmpdir());
  const id = await f.item(['src/killed.ts']);
  f.save();
  const worker = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { execFileSync } from 'node:child_process';
    process.stdout.write(execFileSync(process.execPath, process.argv.slice(1), { timeout: 300000 }));
    setInterval(() => {}, 1000);
  `, host, 'swarm', 'next', '--git-fence', '--agent', 'crashed', '--json'], {
    cwd: f.repo, env: laneEnvironment(f), stdio: ['pipe', 'pipe', 'pipe'], timeout: testTime(310000),
  });
  const { ready, exit } = monitorLeaseHolder(worker);
  t.after(() => { worker.kill('SIGKILL'); });
  const receipt = JSON.parse(String((await ready)[0]));
  assert.equal(receipt.selected, id);
  assert.equal(receipt.token, '1');
  assert.equal(worker.kill('SIGKILL'), true);
  assert.deepEqual(await exit, [null, 'SIGKILL']);
  await delay(1100);
  const recovery = run(f, 'reclaim', '--to', 'replacement', '--stale-after', '1');
  assert.equal(recovery.recovered.length, 1);
  assert.equal(recovery.recovered[0].id, id);
  const token = recovery.recovered[0].token;
  assert.equal(token, '2');
  const sync = ['sync', id, '--apply', '--files', 'src/late.ts'];
  refusesFence(f, id, [...sync, '--agent', 'crashed', '--token', receipt.token]);
  refusesFence(f, id, [...sync, '--agent', 'crashed', '--token', token]);
  assert.deepEqual(run(f, ...sync, '--agent', 'replacement', '--token', token).add, ['src/late.ts']);
});

test('a Git handoff round trip refuses old or missing fences on owner write commands', async t => {
  const f = await fixture(t, publicTmpdir());
  const id = await f.item(['src/roundtrip.ts']);
  f.save();
  const start = run(f, 'start', id, '--git-fence');
  const handoff = ['handoff', id, '--note', 'Ready for review', '--to'];
  const outbound = run(f, ...handoff, 'reviewer', '--token', start.token);
  const inbound = run(f, ...handoff, 'swarm-test', '--agent', 'reviewer', '--token', outbound.token);
  assert.deepEqual([start.token, outbound.token, inbound.token], ['1', '2', '3']);
  for (const args of [
    ['sync', id, '--apply', '--files', 'src/roundtrip.ts'],
    ['sync', id, '--apply', '--files', 'src/new.ts'],
    [...handoff, 'reviewer'],
    ['heartbeat', id],
    ['interrupt', id, '--reason', 'capacity_exhausted', '--capacity', 'runner'],
    ['close', id, '--note', 'Finished'],
  ]) {
    // pm refuses an interrupt without its needed --token before the package runs; every other owner write refuses in the package.
    refusesFence(f, id, args, args[0] === 'interrupt' ? /missing_required_option/ : /swarm_stale_fence/);
    refusesFence(f, id, [...args, '--token', start.token]);
  }
  assert.deepEqual(run(f, 'sync', id, '--apply', '--files', 'src/new.ts', '--token', inbound.token).add, ['src/new.ts']);
  assert.ok(run(f, 'heartbeat', id, '--token', inbound.token).heartbeat);
  const worktree = resolve(f.repo, start.worktree);
  f.write('src/roundtrip.ts', 'export const ready = true;\n', worktree);
  f.save(['src/roundtrip.ts'], worktree);
  await f.client.run('test', { id, options: { add: ['command=node --version'] } });
  f.save();
  assert.deepEqual(run(f, 'land', '--execute').order, [id]);
  assert.equal(readFileSync(join(f.repo, 'src/roundtrip.ts'), 'utf8'), 'export const ready = true;\n');
  const close = ['close', id, '--note', 'Finished'];
  assert.equal(run(f, ...close, '--token', inbound.token).closed, true);
  refusesFence(f, id, close);
  refusesFence(f, id, [...close, '--token', start.token]);
  assert.equal(run(f, ...close, '--token', inbound.token).closed, true);
  assert.deepEqual(run(f, 'reap').removed, [id]);
});

test('Git acquisition compensation removes only attached resources and retires a visible fence', async t => {
  const f = await fixture(t, publicTmpdir());
  const entry = join(f.pmRoot, 'extensions/pm-swarm/entry.js');
  const source = readFileSync(entry, 'utf8');
  for (const phase of ['worktree', 'publication', 'receipt'] as const) {
    const id = await f.item([`src/${phase}.ts`]);
    // A prior same-author claim must survive, without keeping the failed receipt valid.
    const priorClaim = phase === 'receipt';
    if (priorClaim) await f.client.claim(id);
    f.save();
    const baseline = (await historySnapshot(f.pmRoot, id)).version;
    const resources = snapshotGitResources(f.repo);
    const blockedPath = join(f.root, '.pm-swarm', `repo-${id}`);
    if (phase === 'worktree') {
      mkdirSync(blockedPath, { recursive: true });
      writeFileSync(join(blockedPath, 'keep'), 'occupied');
    } else {
      const entryPoint = new URL('../index.ts', import.meta.url).href;
      writeFileSync(entry, `
        import extension, { withStartTransitionObserver } from ${JSON.stringify(entryPoint)};
        export default {
          ...extension,
          activate(api) {
            extension.activate({
              ...api,
              registerCommand(definition) {
                if (definition.name !== 'swarm start') return api.registerCommand(definition);
                api.registerCommand({ ...definition, run: ctx => withStartTransitionObserver(step => {
                  if (step === 'published' && ${phase === 'receipt'})
                    throw new Error('Injected acquisition failure');
                }, () => definition.run(ctx)) });
              }
            });
            if (${phase === 'publication'}) api.hooks.beforeMutation(context =>
              context.after?.metadata.swarm_branch && !context.before?.metadata.swarm_branch
                ? { allow: false, code: 'fixture_publication_refused', message: 'Injected acquisition failure', remediation: 'Retry publication.' }
                : { allow: true });
          }
        };
      `);
    }
    const result = swarmCli(f, ['start', id, '--git-fence']);
    assert.equal(result.status, phase === 'publication' ? 4 : 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, phase === 'worktree' ? /git worktree failed/ : /Injected acquisition failure/);
    const after = await historySnapshot(f.pmRoot, id);
    assert.deepEqual(snapshotGitResources(f.repo), resources);
    assert.equal(after.document.metadata.assignee, priorClaim ? 'swarm-test' : undefined);
    for (const key of ['swarm_branch', 'swarm_base', 'swarm_base_ref', 'swarm_claimed_at']) assert.equal(after.document.metadata[key], undefined);
    assert.equal(after.document.metadata.swarm_token, phase === 'receipt' ? '2' : undefined);
    if (phase === 'receipt') {
      const visible = (await historySnapshot(f.pmRoot, id, baseline + 1)).document.metadata;
      assert.equal(visible.swarm_token, '1');
      assert.equal(visible.swarm_branch, `swarm/${id}`);
      refusesFence(f, id, ['heartbeat', id, '--token', '1']);
    } else {
      const history = await readHistoryEntries(getHistoryPath(f.pmRoot, id), id);
      assert.deepEqual(history.slice(baseline).map(row => row.op), ['claim', 'release']);
    }
    if (phase === 'worktree') {
      assert.equal(readFileSync(join(blockedPath, 'keep'), 'utf8'), 'occupied');
      rmSync(blockedPath, { recursive: true });
    } else assert.equal(existsSync(blockedPath), false);
    writeFileSync(entry, source);
    const retry = run(f, 'start', id, '--git-fence');
    assert.equal(retry.token, priorClaim ? '3' : '1');
  }
});

test('a previously fenced item advances only when another agent takes it', async t => {
  const f = await fixture(t, publicTmpdir());
  const pooled = await f.item(['src/pooled.ts']);
  const received = await f.item(['src/received.ts']);
  const shared = new SharedTracker(f.swarm);
  assert.equal((await shared.start(pooled)).token, '1');
  await f.client.release(pooled);
  const first = await shared.start(received);
  const sent = await shared.handoff(received, 'receiver', 'Continue with the parser', first.token);
  f.save();
  assert.equal(run(f, 'start', pooled, '--agent', 'successor').token, '2');
  assert.equal((await f.client.get(pooled)).item.swarm_token, '2');
  assert.equal(run(f, 'start', received, '--agent', 'receiver').token, undefined);
  const held = (await f.client.get(received, { depth: 'full' })).item;
  assert.equal(held.swarm_token, sent.token);
  assert.equal(JSON.parse(String(held.swarm_handoff)).note, 'Continue with the parser');
  assert.deepEqual(run(f, 'sync', received, '--apply', '--files', 'src/next.ts', '--agent', 'receiver', '--token', sent.token).add, ['src/next.ts']);
});
