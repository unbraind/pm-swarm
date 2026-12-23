import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gitEnvironment } from '../src/git-environment.ts';
import { snapshotGitResources } from './git-helpers.ts';
import { peerBytes } from './history-aba-helpers.ts';
import { fixture } from './helpers.ts';
import { publicTmpdir } from './support/public-tmp.ts';
import { testTime } from './support/time.ts';

test('published pm-swarm 2026.12.23 and the new Git fence interoperate', { timeout: testTime(600000) }, async t => {
  const f = await fixture(t, publicTmpdir());
  const host = join(import.meta.dirname, '../node_modules/.bin/pm');
  const env = gitEnvironment({
    PATH: process.env.PATH, HOME: f.root, PM_PATH: f.pmRoot, PM_AUTHOR: 'swarm-test',
    PM_GLOBAL_PATH: join(f.root, 'global-pm'), PM_SOURCE_WORKSPACE_ROOT: f.repo,
    PM_TELEMETRY_DISABLED: '1', PM_SENTRY_DISABLED: '1',
    npm_config_userconfig: '/dev/null', npm_config_globalconfig: join(f.root, 'npm-global-config'), npm_config_cache: join(f.root, 'npm-cache'),
  });
  const pack = spawnSync('npm', ['pack', 'pm-swarm@2026.12.23', '--registry', 'https://registry.npmjs.org', '--ignore-scripts', '--json'],
    { cwd: f.root, env, encoding: 'utf8', timeout: testTime(300000) });
  assert.equal(pack.status, 0, pack.stdout + pack.stderr);
  const [artifact] = JSON.parse(pack.stdout);
  assert.equal(artifact.id, 'pm-swarm@2026.12.23');

  const extensionDir = join(f.pmRoot, 'extensions/pm-swarm');
  const sourceManifest = readFileSync(join(extensionDir, 'manifest.json'));
  const sourceEntry = readFileSync(join(extensionDir, 'entry.js'));
  const cli = (...args: string[]) => spawnSync(process.execPath, [host, ...args, '--json'],
    { cwd: f.repo, env, encoding: 'utf8', timeout: testTime(300000) });
  const run = (...args: string[]) => {
    const result = cli(...args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  const legacy = await f.item(['src/legacy.ts']);
  const fenced = await f.item(['src/fenced.ts']);
  f.save();
  rmSync(extensionDir, { recursive: true });
  run('install', join('..', artifact.filename), '--project');
  const releasedManifest = readFileSync(join(extensionDir, 'manifest.json'));
  assert.equal(JSON.parse(String(releasedManifest)).version, '2026.12.23');

  // Keep the Git base, starting item bytes, tracker name and write timestamps identical.
  const twin = join(f.root, 'comparison', 'repo');
  mkdirSync(join(f.root, 'comparison'));
  cpSync(f.repo, twin, { recursive: true });
  const twinRoot = join(twin, '.agents/pm');
  const twinExtension = join(twinRoot, 'extensions/pm-swarm');
  writeFileSync(join(twinExtension, 'manifest.json'), sourceManifest);
  writeFileSync(join(twinExtension, 'entry.js'), sourceEntry);
  const clock = join(f.root, 'clock.mjs');
  writeFileSync(clock, `
    const now = ${Date.now()};
    globalThis.Date = new Proxy(Date, {
      construct(target, args) { return Reflect.construct(target, args.length ? args : [now]); },
      get(target, key) { return key === 'now' ? () => now : Reflect.get(target, key); }
    });
  `);
  const acquire = (repo: string, pmRoot: string) => {
    const result = spawnSync(process.execPath, ['--import', clock, host, 'swarm', 'start', legacy, '--json'], {
      cwd: repo, env: { ...env, PM_PATH: pmRoot, PM_SOURCE_WORKSPACE_ROOT: repo }, encoding: 'utf8', timeout: testTime(300000),
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  const oldOutput = acquire(f.repo, f.pmRoot);
  assert.equal(acquire(twin, twinRoot), oldOutput);
  assert.deepEqual(peerBytes(twinRoot, legacy), peerBytes(f.pmRoot, legacy));
  const old = JSON.parse(oldOutput);
  assert.equal(old.id, legacy);
  assert.equal(old.token, undefined);
  assert.equal((await f.client.get(legacy)).item.swarm_token, undefined);

  writeFileSync(join(extensionDir, 'manifest.json'), sourceManifest);
  writeFileSync(join(extensionDir, 'entry.js'), sourceEntry);
  const oldPaths = ['swarm', 'sync', legacy, '--apply', '--files', 'src/legacy-new.ts'];
  assert.deepEqual(run(...oldPaths).add, ['src/legacy-new.ts']);
  const current = run('swarm', 'start', fenced, '--git-fence');
  assert.equal(current.token, '1');

  writeFileSync(join(extensionDir, 'manifest.json'), releasedManifest);
  const before = peerBytes(f.pmRoot, fenced);
  const resources = snapshotGitResources(f.repo);
  const paths = ['swarm', 'sync', fenced, '--apply', '--files', 'src/fenced-new.ts'];
  const stale = cli(...paths);
  assert.equal(stale.status, 2, stale.stdout + stale.stderr);
  assert.match(stale.stdout + stale.stderr, /swarm_stale_fence/);
  assert.deepEqual(peerBytes(f.pmRoot, fenced), before);
  assert.deepEqual(snapshotGitResources(f.repo), resources);
  assert.deepEqual(run(...paths, '--token', current.token).add, ['src/fenced-new.ts']);
});
