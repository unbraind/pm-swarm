import { testTime } from './support/time.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, existsSync, readdirSync, symlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { isBuiltin } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { decodeToon } from '@unbrained/pm-cli/sdk/testing';
import { gitEnvironment } from '../src/git-environment.ts';
import { assertFixtureRepo, fixtureGit, fixtureSnapshot } from './git-helpers.ts';
import { requireBun, packedNonGitConsumer, supportedHostSpec } from './install-helpers.ts';
import { assertPackedCrashRecovery } from './packed-close-recovery.ts';
import { processExit } from './process-helpers.ts';
import { assertPackedCloseOwnership } from './packed-ownership-helpers.ts';
import { assertTrackerInvocations, assertIncomingHandoffRefusals } from './invocation-helpers.ts';

/** Install and invoke the packed artifact in independent real npm and Bun consumers. */
test('packed npm/npx and native Bun/bunx run all swarm commands and retain path privacy', { timeout: testTime(600000) }, async t => {
  requireBun();
  const root = process.cwd(); const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'swarm-install-')));
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const decoy = join(scratch, 'decoy'); mkdirSync(decoy); fixtureGit(decoy, ['init', '-b', 'main']);
  writeFileSync(join(decoy, 'sentinel'), 'preserve decoy contents\n'); fixtureGit(decoy, ['add', 'sentinel']);
  const before = fixtureSnapshot(decoy);
  const inherited = { ...process.env, GIT_DIR: join(decoy, '.git'), PM_SOURCE_WORKSPACE_ROOT: decoy, PM_SOURCE_PM_PATH: join(decoy, '.agents/pm') };
  /** Isolate the real host from user configuration and inherited Git and pm targets. */
  const environment = (cwd: string) => {
    const env = gitEnvironment({ ...inherited, HOME: scratch, PM_PATH: join(cwd, '.agents/pm'), PM_SOURCE_WORKSPACE_ROOT: cwd, PM_SOURCE_PM_PATH: join(cwd, '.agents/pm'), PM_GLOBAL_PATH: join(scratch, '.pm-cli'), PM_AUTHOR: 'install-test', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', NPM_CONFIG_USERCONFIG: '/dev/null', npm_config_userconfig: '/dev/null' });
    for (const key of Object.keys(env)) if (key.toLowerCase() === 'npm_config_allow_scripts') delete (env as NodeJS.ProcessEnv)[key];
    delete env.PM_BUILD_CONSUMER_LEASE; delete env.PM_BUILD_CONSUMER_LEASE_ROOT;
    return env;
  };
  /** Run an isolated consumer command, refusing activation warnings even on success. */
  const run = (cwd: string, bin: string, args: string[]) => {
    if (bin === 'git' && args[0] !== 'init') assertFixtureRepo(cwd);
    const result = spawnSync(bin, args, { timeout: testTime(300000), cwd, env: environment(cwd), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    assert.doesNotMatch(result.stdout + result.stderr, /Extension activation failures/);
    assert.equal(result.status, 0, `${bin} ${args.join(' ')}\n${result.stdout}\n${result.stderr}`); return result.stdout;
  };
  const packed = JSON.parse(run(root, 'npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', scratch])) as { filename: string; files: { path: string }[] }[];
  for (const { path } of packed[0].files) assert.ok(path.startsWith('dist/') || ['package.json', 'manifest.json', 'LICENSE', 'README.md', 'ARCHITECTURE.md', 'CHANGELOG.md'].includes(path), path);
  const tarball = join(scratch, packed[0].filename);
  const extracted = join(scratch, 'extracted'); mkdirSync(extracted);
  run(scratch, 'tar', ['-xzf', tarball, '-C', extracted]);
  const packageDir = join(extracted, 'package');
  for (const runtime of ['npm', 'bun']) {
    const cwd = join(scratch, runtime); mkdirSync(cwd); writeFileSync(join(cwd, 'package.json'), '{"name":"swarm-consumer","private":true,"type":"module"}\n');
    run(cwd, runtime, [runtime === 'npm' ? 'install' : 'add', '--ignore-scripts', supportedHostSpec()]);
    run(cwd, 'git', ['init', '-b', 'main', cwd]);
    assertFixtureRepo(cwd);
    const runner = runtime === 'npm' ? 'npx' : 'bunx'; const prefix = runtime === 'npm' ? ['--no-install', 'pm'] : ['--bun', '--no-install', 'pm'];
    /** Invoke the installed host with the packed project extension enabled. */
    const pm = (...args: string[]) => run(cwd, runner, [...prefix, ...args]);
    pm('init', 'consumer', '--defaults', '--agent-guidance', 'skip');
    appendFileSync(join(cwd, '.gitignore'), '\n.agents/pm/extensions/\nnode_modules/\nlanes/\n');
    assert.equal(existsSync(join(cwd, 'node_modules/pm-swarm')), false);
    pm('install', packageDir, '--project');
    assert.ok(existsSync(join(cwd, '.agents/pm/extensions/pm-swarm/dist/src/watch.js')));
    if (runtime === 'npm') assert.equal(existsSync(join(cwd, 'node_modules/@toon-format/toon')), false);
    pm('swarm', 'settings', '--root', 'lanes', '--limit', '2', '--apply', '--json');
    const raw = JSON.parse(readFileSync(join(cwd, '.agents/pm/settings.json'), 'utf8')) as { swarm: { lane_limit: number } }; assert.equal(raw.swarm.lane_limit, 2);
    const id = (JSON.parse(pm('create', 'Task', 'Consumer lane', '--json')) as { id: string }).id;
    pm('files', id, '--add', 'code.txt'); writeFileSync(join(cwd, 'code.txt'), 'base\n');
    writeFileSync(join(cwd, 'verify.test.js'), "import {test} from 'node:test';import assert from 'node:assert/strict';test('packed lane',()=>assert.equal(2+2,4));\n");
    pm('test', id, '--add', `command=${runtime === 'npm' ? 'node --test' : 'bun test'} verify.test.js`);
    run(cwd, 'git', ['add', '.agents/pm', '.gitignore', '.gitattributes', 'code.txt', 'package.json', 'verify.test.js', ...(existsSync(join(cwd, 'package-lock.json')) ? ['package-lock.json'] : []), ...(existsSync(join(cwd, 'bun.lock')) ? ['bun.lock'] : [])]);
    run(cwd, 'git', ['-c', 'user.name=unbrained', '-c', 'user.email=1153461+unbraind@users.noreply.github.com', 'commit', '-m', 'Record consumer']);
    const plan = JSON.parse(pm('swarm', 'plan', '--json')) as { suggested_start_set: string[] }; assert.deepEqual(plan.suggested_start_set, [id]); assert.match(pm('swarm', 'plan'), /suggested_start_set/);
    assert.doesNotMatch(pm('swarm', 'plan'), /complete_list|read_output|estimated_tokens/);
    assert.match(pm('swarm', 'plan', '--full'), /complete_list/);
    pm('update', id, '--add-tags', 'skill:typescript', '--field', 'swarm_preferred_agent=install-test', '--field', 'swarm_handoff_cost=5');
    const scheduled = JSON.parse(pm('swarm', 'schedule', '--skills', 'typescript', '--dry-run', '--json')) as { selected: string; decisions: { handoff_cost: number }[] };
    assert.equal(scheduled.selected, id); assert.equal(scheduled.decisions[0].handoff_cost, 0);
    assert.match(pm('swarm', 'schedule', '--skills', 'typescript', '--dry-run'), /selected:/);
    const next = JSON.parse(pm('swarm', 'next', '--dry-run', '--agent', 'install-test', '--json')) as { selected: string; dry_run: boolean };
    assert.equal(next.selected, id); assert.equal(next.dry_run, true);
    const start = JSON.parse(pm('swarm', 'start', id, '--agent', 'install-test', '--json')) as { branch: string; worktree: string };
    assert.equal(start.branch, `swarm/${id}`);
    assert.equal(start.worktree, join('lanes', `${runtime}-${id}`));
    const host = join(cwd, 'node_modules/.bin/pm');
    const directPlan = JSON.parse(run(cwd, runtime === 'npm' ? process.execPath : 'bun', [host, 'swarm', 'plan', '--json'])) as { suggested_start_set: string[] };
    assert.deepEqual(directPlan.suggested_start_set, []);
    for (const json of [false, true]) {
      const watchArgs = [host, 'swarm', 'status', '--watch', '--interval', '0.1'];
      if (json) watchArgs.push('--json');
      const child = spawn(runtime === 'npm' ? process.execPath : 'bun', watchArgs, { env: { ...environment(cwd), PM_SWARM_TEST_POLL_HEARTBEAT: '1' }, cwd, timeout: testTime(120000), stdio: ['ignore', 'pipe', 'pipe'] });
      const exit = processExit(child, 'exit');
      const stream = { output: '', error: '' };
      child.stdout.on('data', chunk => { stream.output += chunk.toString(); });
      child.stderr.on('data', chunk => { stream.error += chunk.toString(); });
      try {
        const deadline = Date.now() + testTime(15000);
        while ((!stream.output.includes(json ? '\n' : '\n\n') || !stream.error.includes('pm-swarm:test:poll-complete\n')) && child.exitCode === null && Date.now() < deadline) await delay(30);
        assert.doesNotMatch(stream.output + stream.error, /Extension activation failures|Unknown command/);
        assert.ok(stream.error.includes('pm-swarm:test:poll-complete\n'), stream.output + stream.error);
        const frame = stream.output.split(json ? '\n' : '\n\n')[0];
        const event = (json ? JSON.parse(frame) : decodeToon(frame)) as { event: string; data: { id: string } };
        assert.equal(event.event, 'lane_added'); assert.equal(event.data.id, id);
        const initial = stream.output;
        const polls = stream.error.split('pm-swarm:test:poll-complete\n').length - 1;
        const pollDeadline = Date.now() + testTime(15000);
        while (stream.error.split('pm-swarm:test:poll-complete\n').length - 1 < polls + 2 && child.exitCode === null && Date.now() < pollDeadline) await delay(30);
        assert.ok(stream.error.split('pm-swarm:test:poll-complete\n').length - 1 >= polls + 2, stream.output + stream.error);
        assert.equal(stream.output, initial, 'unchanged packed watch polls are silent');
        child.kill('SIGINT');
        const [code, signal] = await exit;
        assert.equal(code, 0, stream.error); assert.equal(signal, null);
        assert.equal(stream.output.trimEnd(), initial.trimEnd(), 'watch shutdown emits no extra frames');
        assert.doesNotMatch(stream.error, /Extension activation failures/);
      } finally { child.kill('SIGKILL'); await exit; }
    }
    const status = JSON.parse(pm('swarm', 'status', '--json')) as { lanes: unknown[] }; assert.equal(status.lanes.length, 1);
    const detailed = JSON.parse(pm('swarm', 'status', '--full', '--json')) as { predictions: { left_id: string; right_id: string; tree: string }[] };
    assert.equal(detailed.predictions.length, 1); assert.equal(detailed.predictions[0].left_id, id); assert.equal(detailed.predictions[0].right_id, 'base'); assert.match(detailed.predictions[0].tree, /^[a-f0-9]{40,64}$/);
    assert.equal((JSON.parse(pm('swarm', 'sync', id, '--json')) as { dry_run: boolean }).dry_run, true);
    assert.deepEqual((JSON.parse(pm('swarm', 'land', '--json')) as { order: string[] }).order, [id]);
    run(cwd, 'git', ['add', '.agents/pm']);
    run(cwd, 'git', ['-c', 'user.name=unbrained', '-c', 'user.email=1153461+unbraind@users.noreply.github.com', 'commit', '-m', 'Record lane']);
    assert.equal((JSON.parse(pm('swarm', 'land', '--execute', '--json')) as { executed: boolean }).executed, true);
    assert.equal((JSON.parse(pm('swarm', 'reap', '--dry-run', '--json')) as { removed: string[] }).removed.length, 0);
    for (const command of ['schedule', 'next']) for (const format of ['json', 'toon']) {
      const candidate = JSON.parse(pm('create', 'Task', `Packed live ${command} ${format}`, '--json')).id as string;
      pm('files', candidate, '--add', `src/${command}-${format}.ts`);
      const output = pm('swarm', command, ...(format === 'json' ? ['--json'] : []));
      const receipt = (format === 'json' ? JSON.parse(output) : decodeToon(output)) as { selected: string; worktree: string };
      assert.equal(receipt.selected, candidate); assert.equal(receipt.worktree, join('lanes', `${runtime}-${candidate}`));
      assert.equal(output.includes(scratch), false);
    }
    for (const file of run(cwd, 'git', ['ls-files', '-z', '.agents/pm']).split('\0').filter(Boolean)) assert.equal(readFileSync(join(cwd, file), 'utf8').includes(scratch), false, file);
  }
  assert.deepEqual(fixtureSnapshot(decoy), before, 'Decoy repository changed');
});

/** Reject undeclared runtime imports across every compiled JavaScript module. */
test('built artifact has zero runtime dependencies beyond Node and the pm SDK', () => {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as { dependencies?: object; optionalDependencies?: object };
  assert.deepEqual(Object.keys(manifest.dependencies ?? {}), []);
  assert.deepEqual(Object.keys(manifest.optionalDependencies ?? {}), []);
  const files = readdirSync('dist', { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.js'));
  assert.ok(files.length > 0, 'build must produce JavaScript');
  for (const file of files) {
    const source = readFileSync(join('dist', file), 'utf8');
    for (const match of source.matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)['"]([^'"]+)['"]/g)) {
      const specifier = match[1];
      assert.ok(specifier.startsWith('./') || specifier.startsWith('../') || (specifier.startsWith('node:') && isBuiltin(specifier)) || /^@unbrained\/pm-cli\/sdk(?:\/|$)/.test(specifier), `${file}: forbidden runtime import ${specifier}`);
    }
  }
});


/** Exercise the actual tarball on a plain tracker through Node and native Bun. */
for (const manager of ['npm', 'bun'] as const) test(`packed ${manager} tarball runs every command on a fresh non-git tracker`, { timeout: testTime(600000) }, async t => {
  const { bun, repo, pmRoot, host, env, invoke } = await packedNonGitConsumer(t, manager);
  invoke(process.execPath, ['swarm', 'settings', '--progress-orchestrator', 'coordinator', '--apply']);
  for (const runtime of [manager === 'npm' ? process.execPath : bun]) {
    assert.equal(assertTrackerInvocations({ runtime, host, project: repo, pmRoot, environment: env }), 12);
    const id = invoke(runtime, ['create', 'Task', 'Packed shared lane']).id as string;
    invoke(runtime, ['files', id, '--add', 'src/work.ts']);
    invoke(runtime, ['update', id, '--add-tags', 'skill:typescript']);
    const preview = invoke(runtime, ['swarm', 'schedule', '--skills', 'typescript', '--dry-run']);
    assert.equal(preview.selected, id); assert.equal(preview.mode, 'shared-tracker');
    invoke(runtime, ['swarm', 'plan']);
    const selected = invoke(runtime, ['swarm', 'next', '--agent', 'packed-worker']);
    assert.equal(selected.selected, id); assert.equal(selected.mode, 'shared-tracker'); assert.equal('branch' in selected, false);
    assert.equal(assertIncomingHandoffRefusals({ runtime, host, project: repo, pmRoot, environment: env }, id, String(selected.token), ['typescript']), 16);
    invoke(runtime, ['swarm', 'heartbeat', id, '--token', String(selected.token)]);
    const synced = invoke(runtime, ['swarm', 'sync', id, '--files', 'src/work.ts,test/work.test.ts', '--apply', '--token', String(selected.token)]);
    assert.deepEqual(synced.add, ['test/work.test.ts']);
    const status = invoke(runtime, ['swarm', 'status']); assert.equal((status.lanes as unknown[]).length, 1);
    const transferred = invoke(runtime, ['swarm', 'handoff', id, '--token', String(selected.token), '--to', 'receiver', '--note', 'Packed context']);
    invoke(runtime, ['swarm', 'close', id, '--agent', 'receiver', '--token', String(transferred.token), '--note', 'Packed work verified']);
    const another = invoke(runtime, ['create', 'Task', 'Packed explicit start']).id as string;
    const started = invoke(runtime, ['swarm', 'start', another]);
    invoke(runtime, ['swarm', 'close', another, '--token', String(started.token), '--note', 'Packed start verified']);
    assertPackedCloseOwnership(runtime, repo, pmRoot, host, env);
    invoke(runtime, ['swarm', 'reclaim', '--stale-after', '120', '--dry-run']);
    const resource = invoke(runtime, ['create', 'Task', 'Packed resource', '--tags', 'swarm-resource']).id as string;
    invoke(runtime, ['swarm', 'resource', resource]);
    const reserved = invoke(runtime, ['swarm', 'resource', resource, '--action', 'reserve']);
    invoke(runtime, ['swarm', 'resource', resource, '--action', 'renew', '--token', String(reserved.token)]);
    invoke(runtime, ['swarm', 'resource', resource, '--action', 'publish', '--token', String(reserved.token), '--note', 'Packed publication']);
    const wanted = invoke(runtime, ['create', 'Task', 'Packed wanted slot', '--tags', 'swarm-resource']).id as string;
    const observed = invoke(runtime, ['swarm', 'deadlocks', resource]);
    invoke(runtime, ['swarm', 'deadlocks', resource, '--action', 'request', '--token', String(reserved.token), '--resources', wanted, '--revision', String(observed.revision), '--apply']);
    assert.deepEqual(invoke(runtime, ['swarm', 'deadlocks']).cycles, []);
    invoke(runtime, ['swarm', 'resource', resource, '--action', 'release', '--token', String(reserved.token)]);
    const land = spawnSync(runtime, [host, 'swarm', 'land', '--json'], { timeout: testTime(300000), cwd: repo, env, encoding: 'utf8' });
    assert.equal(land.status, 2); assert.match(land.stdout + land.stderr, /needs a git repository/);

    // A terminal item can retain a stale claim after import or explicit override.
    invoke(runtime, ['claim', id, '--force']);
    assert.deepEqual(invoke(runtime, ['swarm', 'reap', '--dry-run']).released, [id]);
    assert.deepEqual(invoke(runtime, ['swarm', 'reap']).released, [id]);
    const plan = invoke(runtime, ['plan', 'create', '--title', 'Packed progress', '--step', 'Produce artifact']);
    const planId = plan.id as string;
    assert.equal(typeof planId, 'string');
    let progress = invoke(runtime, ['swarm', 'progress', planId, '--orchestrator', 'coordinator']);
    const step = (progress.steps as { id: string }[])[0].id;
    invoke(runtime, ['plan', 'update-step', planId, step, '--step-owner', 'packed-worker']);
    invoke(runtime, ['plan', 'complete-step', planId, step, '--step-evidence', 'Packed production verified']);
    progress = invoke(runtime, ['swarm', 'progress', planId, '--orchestrator', 'coordinator']);
    const witness = ['--step', step, '--revision', String(progress.revision), '--evidence', 'Packed evidence verified', '--apply'];
    env.PM_AUTHOR = 'reviewer';
    invoke(runtime, ['swarm', 'progress', planId, '--agent', 'reviewer', '--stage', 'reviewed', ...witness]);
    env.PM_AUTHOR = 'coordinator';
    invoke(runtime, ['swarm', 'progress', planId, '--agent', 'coordinator', '--orchestrator', 'coordinator', '--stage', 'accepted', ...witness]);
    assert.equal((invoke(runtime, ['swarm', 'progress', planId, '--orchestrator', 'coordinator']).counts as { accepted: number }).accepted, 1);
    env.PM_AUTHOR = 'packed-worker';
    invoke(runtime, ['plan', 'update-step', planId, step, '--step-body', 'Changed packed criterion']);
    assert.equal((invoke(runtime, ['swarm', 'progress', planId, '--orchestrator', 'coordinator']).counts as { accepted: number }).accepted, 0);
    invoke(runtime, ['update', planId, '--status', 'closed', '--message', 'Packed Plan progress verified']);
    assert.equal(invoke(runtime, ['health', '--strict-exit']).ok, true);
  }
  assert.equal(existsSync(join(repo, '.git')), false);
});

/** Verify one immutable pack through actual npm-global and Bun-global host symlinks. */
test('packed deadlock commands use the SDK supplied by global npm and Bun hosts', { timeout: testTime(600000) }, async t => {
  requireBun();
  const root = process.cwd(); const scratch = mkdtempSync(join(tmpdir(), 'swarm-global-witness-'));
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const version = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { devDependencies: Record<string, string> }).devDependencies['@unbrained/pm-cli'];
  const environment = gitEnvironment({ ...process.env, HOME: scratch, NPM_CONFIG_USERCONFIG: '/dev/null', npm_config_userconfig: '/dev/null', GIT_CEILING_DIRECTORIES: scratch });
  for (const key of Object.keys(environment)) if (/token|secret|password|credential|api_key|npm_media_server/i.test(key)) delete environment[key];
  /** Run each public package manager or host without inherited credentials or user configuration. */
  const invoke = (cwd: string, bin: string, args: string[], extra: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync(bin, args, { cwd, env: { ...environment, ...extra }, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: testTime(300000) });
    assert.equal(result.status, 0, result.stdout + result.stderr); return result.stdout;
  };
  const packed = JSON.parse(invoke(root, 'npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', scratch])) as { filename: string; shasum: string }[];
  const tarball = join(scratch, packed[0].filename); const bytes = readFileSync(tarball);
  const extracted = join(scratch, 'artifact'); mkdirSync(extracted);
  invoke(root, 'tar', ['-xzf', tarball, '-C', extracted]);
  for (const manager of ['npm', 'bun']) {
    const prefix = join(scratch, `${manager}-prefix`); const project = join(scratch, `${manager}-project`); mkdirSync(project);
    const globalEnv = { BUN_INSTALL: prefix, BUN_INSTALL_GLOBAL_DIR: join(prefix, 'install/global'), BUN_INSTALL_BIN: join(prefix, 'bin') };
    if (manager === 'npm') invoke(project, 'npm', ['install', '--global', '--prefix', prefix, '--ignore-scripts', `@unbrained/pm-cli@${version}`]);
    else invoke(project, 'bun', ['add', '--global', '--ignore-scripts', `@unbrained/pm-cli@${version}`], globalEnv);
    const host = join(prefix, 'bin/pm'); assert.ok(existsSync(host));
    const pmEnv = { ...globalEnv, PM_PATH: join(project, '.agents/pm'), PM_SOURCE_PM_PATH: join(project, '.agents/pm'), PM_SOURCE_WORKSPACE_ROOT: project, PM_GLOBAL_PATH: join(project, 'global-context'), PM_AUTHOR: 'global-worker' };
    /** Exercise the global pm executable rather than resolving its target ourselves. */
    const pm = (...args: string[]) => JSON.parse(invoke(project, host, [...args, '--json'], pmEnv)) as Record<string, unknown>;
    pm('init', 'global-witness', '--defaults', '--agent-guidance', 'skip');
    pm('install', join(extracted, 'package'), '--project');
    const anchor = String(pm('create', 'Task', 'Global anchor', '--tags', 'swarm-resource', '--unset', 'parent').id);
    const target = String(pm('create', 'Task', 'Global target', '--tags', 'swarm-resource', '--unset', 'parent').id);
    const held = pm('swarm', 'resource', anchor, '--action', 'reserve');
    const current = pm('swarm', 'deadlocks', anchor);
    const declaration = ['swarm', 'deadlocks', anchor, '--action', 'request', '--resources', target, '--token', String(held.token), '--revision', String(current.revision)];
    assert.equal(pm(...declaration).applied, false);
    assert.equal(pm(...declaration, '--apply').applied, true);
    const observed = pm('swarm', 'deadlocks'); assert.equal(observed.resources, 2); assert.deepEqual(observed.cycles, []);
    assert.deepEqual(readFileSync(tarball), bytes, 'The accepted artifact changed between consumers');
  }
  console.log(JSON.stringify({ global_hosts: 2, artifact_shasum: packed[0].shasum, same_artifact: true }));
});

/** Crash recovery has its own consumer so its matrix does not extend the command-smoke deadline. */
for (const manager of ['npm', 'bun'] as const) test(`packed ${manager} recovers every native compensation member boundary`, { timeout: testTime(1800000) }, async t => {
  const { bun, repo, env } = await packedNonGitConsumer(t, manager);
  assertPackedCrashRecovery(manager === 'npm' ? process.execPath : bun, repo, env);
});

/** Reclaim works from the peer floor on. The resume digest needs the first host with item revisions, which the README names. */
for (const [version, digest] of [['floor', false], ['2026.11.4', true]] as const) test(`packed reclaim on the ${version} host ${digest ? 'returns' : 'refuses'} a resume digest`, { timeout: testTime(600000) }, async t => {
  const { repo, pmRoot, host, env, invoke } = await packedNonGitConsumer(t, 'npm', digest ? `@unbrained/pm-cli@${version}` : supportedHostSpec());
  const id = invoke(process.execPath, ['create', 'Task', 'Packed stale lane', '--acceptance-criteria', 'Preserve quoted fields.']).id as string;
  invoke(process.execPath, ['swarm', 'start', id, '--agent', 'lost-worker']);
  const reclaim = ['swarm', 'reclaim', '--stale-after', '0.000001', '--to', 'receiver'];
  const result = spawnSync(process.execPath, [host, '--path', pmRoot, ...reclaim, '--resume-digest', '--json'], { cwd: repo, env, encoding: 'utf8', timeout: testTime(300000) });
  if (digest) {
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const [row] = (JSON.parse(result.stdout) as { recovered: { id: string; resume_digest: { agent: string; token: string; context: Record<string, unknown> } }[] }).recovered;
    assert.deepEqual([row.id, row.resume_digest.agent, row.resume_digest.token, row.resume_digest.context.acceptance_criteria], [id, 'receiver', '2', 'Preserve quoted fields.']);
    return;
  }
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /Use PM CLI\/SDK 2026\.11\.4 or newer for --resume-digest/);
  // The refusal left the claim alone, so the plain reclaim still finds and transfers it.
  const [row] = invoke(process.execPath, reclaim).recovered as { id: string; agent: string; previous_agent?: string; token: string }[];
  assert.deepEqual([row.id, row.agent, row.token], [id, 'receiver', '2']);
});

/** Exercise the complete capacity lifecycle through the shipped npm/Bun extension. */
for (const manager of ['npm', 'bun'] as const) test(`packed ${manager} admits and transfers windowed capacity lanes without Git`, { timeout: testTime(600000) }, async t => {
  const { bun, repo, pmRoot, host, env, invoke } = await packedNonGitConsumer(t, manager);
  const runtime = manager === 'npm' ? process.execPath : bun;
  const minute = 60_000;
  const latestAt = Date.now() - 85 * minute;
  const reset = new Date(latestAt + 3596 * minute).toISOString();
  invoke(runtime, ['swarm', 'capacity', 'codex', '--action', 'declare', '--window', '7d', '--resets-at', reset, '--unit', 'percent', '--limit', '100']);
  invoke(runtime, ['swarm', 'capacity', 'codex', '--action', 'policy', '--band', 'forecast<88=3', '--band', 'forecast<95=2', '--band', 'forecast<98=1', '--else', '0', '--forecast', 'max']);
  for (const [minutesAgo, used] of [[1449, 44], [930, 49], [599, 55], [0, 58]]) {
    invoke(runtime, ['swarm', 'capacity', 'codex', '--action', 'observe', '--used', String(used), '--at', new Date(latestAt - minutesAgo * minute).toISOString(), '--source', 'codexbar']);
  }
  const status = invoke(runtime, ['swarm', 'capacity', 'codex']);
  assert.equal(status.admitted_lane_count, 2);
  assert.equal(Number(status.forecast_recent).toFixed(2), '76.01');
  assert.equal(Number(status.forecast_window).toFixed(2), '90.17');
  assert.equal(status.forecast, status.forecast_window);
  const toon = spawnSync(runtime, [host, '--path', pmRoot, 'swarm', 'capacity', 'codex', '--output-format', 'toon'], { cwd: repo, env, encoding: 'utf8', timeout: testTime(300000) });
  assert.equal(toon.status, 0, toon.stderr);
  const portable = decodeToon(toon.stdout) as Record<string, unknown>;
  assert.equal(portable.admitted_lane_count, 2);
  assert.equal(portable.forecast_recent, status.forecast_recent);
  assert.equal(portable.forecast_window, status.forecast_window);
  assert.equal(portable.forecast, portable.forecast_window);

  const id = String(invoke(runtime, ['create', 'Task', 'Packed capacity lane', '--ac', 'Check packet']).id);
  invoke(runtime, ['files', id, '--add', 'src/capacity.ts']);
  const claim = invoke(runtime, ['swarm', 'next', '--capacity', 'codex']);
  assert.equal(claim.selected, id);
  assert.equal(claim.capacity, 'codex');
  invoke(runtime, ['swarm', 'interrupt', id, '--token', String(claim.token), '--capacity', 'codex', '--reason', 'capacity_exhausted']);
  const packet = invoke(runtime, ['swarm', 'brief', id, '--continuation', '--to', 'receiver', '--token', String(claim.token), '--token-budget', '800']);
  assert.equal(packet.to, 'receiver');
  assert.equal(packet.token, '2');
  assert.equal((packet.context as Record<string, unknown>).acceptance_criteria, 'Check packet');
  assert.deepEqual((packet.context as Record<string, unknown>).files, ['src/capacity.ts']);
  assert.deepEqual(invoke(runtime, ['swarm', 'brief', id, '--continuation', '--agent', 'receiver', '--token', '2']), packet);
  assert.equal(invoke(runtime, ['swarm', 'capacity', 'codex']).reported_exhausted, true);
  assert.equal(existsSync(join(repo, '.git')), false);
});
