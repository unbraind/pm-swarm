/** Exercise the pinned workflow. PM_OPS_GIT accepts an absolute mirror path or one relative to the caller. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { attestationEnabled, publishInvocationsIn } from 'pm-ops/attestation';
import { isScalar, parseDocument } from 'yaml';
import { gitEnvironment } from '../src/git-environment.ts';

interface Candidate { repository: string; workflow: string; headSha: string; baseSha: string; tag: string; version: string }
interface Evidence {
  pr: { branch: string; head: string };
  requiredChecks: string[];
  mergedTree: string;
  registry: string;
}
interface Adapter {
  releaseWaitReason(number: number, head: string, repo: string, api: (path: string) => Promise<unknown>,
    proof: () => { failures: string[]; runs: string[] }): Promise<string>;
}

interface ShellStep {
  id?: string;
  if?: string | boolean;
  run?: string;
  shell?: string;
  'continue-on-error'?: unknown;
  'working-directory'?: string;
}

type ReleaseJobs = Record<string, { steps: ShellStep[] }>;

const canonicalOrigin = 'https://github.com/unbraind/pm-ops.git';
const readyToRequest = "needs.prepare.outputs.should_release == 'true'";
const npmPublication = "steps.continue.outputs.action != 'complete' && inputs.npm-publish";

/** Run Git with repository-location variables removed and its destination selected explicitly. */
function checkoutRelease(folder: string, callerRoot: string, tag: string, pin: string, env = process.env): void {
  const origin = env.PM_OPS_GIT ? resolve(callerRoot, env.PM_OPS_GIT) : canonicalOrigin;
  const git = (args: string[]) => execFileSync('git', args, {
    cwd: folder, env: gitEnvironment(env), timeout: 45_000, encoding: 'utf8',
  }).trim();
  git(['init', '--quiet', folder]);
  assert.equal(realpathSync(git(['rev-parse', '--show-toplevel'])), realpathSync(folder), 'Git checkout escaped the fixture');
  git(['fetch', '--quiet', '--depth=1', '--no-tags', '--', origin, `refs/tags/${tag}:refs/tags/${tag}`]);
  assert.equal(git(['rev-parse', 'FETCH_HEAD^{commit}']), pin);
  git(['checkout', '--quiet', '--detach', pin]);
}

/** Read a condition without changing string literals inside it. */
function condition(step: ShellStep): string {
  return String(step.if === undefined ? '' : step.if).trim().replace(/^\$\{\{([\s\S]*)\}\}$/u, '$1').trim();
}

/** Require successful preceding steps and allow only the explicitly supported extra predicate. */
function requiresSuccess(step: ShellStep, label: string, predicate?: string): void {
  const permitted = ['', 'true', 'success()'];
  if (predicate) permitted.push(predicate, `success() && (${predicate})`);
  assert.ok(permitted.includes(condition(step)), `${label} must run when its prerequisites succeed`);
  assert.ok(step['continue-on-error'] === undefined || step['continue-on-error'] === false, `${label} must fail the job on error`);
}

/** Bind execution to the enabled Bash step that owns the protected merge request. */
function requestScript(steps: ShellStep[]): string {
  const request = steps.find(step => step.id === 'release_pr');
  assert.ok(request?.run);
  requiresSuccess(request, 'protected request', readyToRequest);
  assert.equal(request.shell, 'bash');
  assert.equal(request['working-directory'], undefined);
  const scripts = steps.map(step => step.run ?? '').join('\n');
  assert.equal(scripts.match(/node "\$CONTINUATION_SCRIPT" request\b/gu)?.length, 1);
  assert.doesNotMatch(scripts, /merge_method=|^\s*sleep\s+/mu);
  return request.run;
}

/** Require the pinned workflow's candidate and tree gates before every recognized package publication. */
function verifyPublication(jobs: ReleaseJobs): void {
  const steps = jobs.release.steps;
  const verify = steps.findIndex(step => step.id === 'continue' && step.run === 'node "$CONTINUATION_SCRIPT" verify');
  const tree = steps.findIndex(step => step.run?.includes('[[ "$(git rev-parse \'HEAD^{tree}\')" == "$VERIFIED_TREE" ]]'));
  assert.ok(verify >= 0 && tree > verify, 'candidate revalidation must precede tree verification');
  requiresSuccess(steps[verify], 'candidate revalidation');
  requiresSuccess(steps[tree], 'tree verification');

  let publishers = 0;
  for (const [job, { steps }] of Object.entries(jobs)) {
    for (const [index, step] of steps.entries()) {
      const invocations = publishInvocationsIn({ file: 'workflow-step.sh', text: step.run ?? '' });
      if (!invocations.length) continue;
      assert.ok(job === 'release' && index > tree, 'publication must follow both verification steps in the release job');
      requiresSuccess(step, 'npm publication', npmPublication);
      assert.ok(invocations.every(invocation => invocation.program === 'npm' && !invocation.unresolved
        && !invocation.wrapper && attestationEnabled(invocation.command)), 'every npm publication must enable provenance');
      publishers += invocations.length;
    }
  }
  assert.ok(publishers > 0, 'npm publication step must exist');
}

/** Run the workflow's Bash step with local doubles for Git and GitHub effects. */
function checkRequest(script: string, folder: string, candidate: Candidate, branch: string, pr: { number: number },
  expected: string, denied: boolean, refresh = false): void {
  const calls = join(folder, 'calls');
  const output = join(folder, 'output');
  writeFileSync(calls, '');
  writeFileSync(output, '');
  writeFileSync(join(folder, 'pr.json'), JSON.stringify(pr));
  const result = spawnSync('/bin/bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', script], {
    cwd: folder, timeout: 30_000, encoding: 'utf8', env: {
      PATH: join(folder, 'bin'), RUNNER_TEMP: folder, GITHUB_OUTPUT: output, RELEASE_CONFIG: '{}', GH_TOKEN: 'fixture',
      NODE_OPTIONS: '--import ' + new URL('./support/release-request-fetch.ts', import.meta.url).href,
      CONTINUATION_SCRIPT: join(folder, 'scripts/release-continuation.ts'),
      GITHUB_REPOSITORY: candidate.repository, RELEASE_PR_NUMBER: refresh ? String(pr.number) : '', ARTIFACT_ID: '1',
      CALLER_WORKFLOW: candidate.repository + '/' + candidate.workflow + '@refs/heads/main',
      RELEASE_BASE_SHA: candidate.baseSha, RELEASE_HEAD_SHA: candidate.headSha, NPM_VERSION: candidate.version,
      RELEASE_TAG: candidate.tag, RELEASE_BRANCH: branch, REPO_NAME: candidate.repository.split('/')[1],
      SQUASH_DISABLED: String(denied), FIXTURE_PR: String(pr.number),
    },
  });
  assert.ifError(result.error);
  assert.equal(readFileSync(calls, 'utf8'), expected + '\n', 'the request must attempt exactly one protected merge');
  assert.equal(result.status, denied ? 1 : 0, denied ? 'policy refusal must fail the workflow step' : result.stderr);
  if (denied) assert.match(result.stderr, /Squash merges are not allowed \(HTTP 405\)/u);
  assert.equal(readFileSync(output, 'utf8'), denied ? '' : 'pr_number=' + pr.number + '\n');
}

test('the referenced Daily Release handles protected PRs without holding the runner', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'swarm-release-policy-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));

  const callerRoot = process.cwd();
  const caller = parseDocument(readFileSync(join(callerRoot, '.github/workflows/release.yml'), 'utf8'));
  const reference = caller.getIn(['jobs', 'release', 'uses'], true);
  assert.ok(isScalar(reference));
  const tag = reference.comment?.trim() ?? '';
  assert.match(tag, /^v\d{4}\.\d{2}\.\d{2}(?:-\d+)?$/u);
  const pin = /^unbraind\/pm-ops\/\.github\/workflows\/daily-release\.yml@([a-f0-9]{40})$/u
    .exec(String(reference.value))?.[1];
  assert.ok(pin, 'expected the canonical pinned Daily Release');
  checkoutRelease(folder, callerRoot, tag, pin);

  const shared = parseDocument(readFileSync(join(folder, '.github/workflows/daily-release.yml'), 'utf8'));
  assert.deepEqual(shared.errors, []);
  const { jobs } = shared.toJS() as { jobs: ReleaseJobs };

  await t.test('the shared request delegates once and the release verifies before npm publication', () => {
    requestScript(jobs.request.steps);
    verifyPublication(jobs);
  });

  await t.test('relative mirrors resolve from the caller and Git stays inside the scratch clone', () => {
    const fixtureRoot = join(folder, 'fixture');
    const source = join(fixtureRoot, 'caller');
    const isolated = join(fixtureRoot, 'nested', 'checkout');
    mkdirSync(source, { recursive: true });
    mkdirSync(isolated, { recursive: true });
    const foreignGit = join(source, '.git');
    execFileSync('git', ['init', '--quiet', source], { env: gitEnvironment(), timeout: 30_000 });
    const readForeignHead = () => readFileSync(join(foreignGit, 'HEAD'), 'utf8');
    const original = readForeignHead();
    checkoutRelease(isolated, source, tag, pin, {
      ...process.env, PM_OPS_GIT: '../..', GIT_DIR: foreignGit, GIT_WORK_TREE: source, GIT_INDEX_FILE: join(source, 'foreign-index'),
    });
    assert.equal(readForeignHead(), original);
    assert.equal(readFileSync(join(isolated, '.git', 'HEAD'), 'utf8').trim(), pin);
  });

  await t.test('skipped and tolerated verification cannot authorize npm publication', () => {
    for (const id of ['continue', 'tree']) {
      for (const bad of [
        { if: false }, { if: '${{ false }}' }, { if: 'inputs.discard-verification' }, { 'continue-on-error': true },
      ]) {
        const steps = jobs.release.steps.map(step => {
          const selected = id === 'continue' ? step.id === id : step.run?.includes('HEAD^{tree}');
          return selected ? { ...step, ...bad } : step;
        });
        assert.throws(() => verifyPublication({ ...jobs, release: { steps } }), /must run|must fail/u);
      }
    }
    for (const bypass of ['always()', '!cancelled()', '${{ failure() || inputs.npm-publish }}']) {
      const steps = jobs.release.steps.map(step => step.id === 'publish' ? { ...step, if: bypass } : step);
      assert.throws(() => verifyPublication({ ...jobs, release: { steps } }), /must run/u);
    }
    const earlyPublication = { run: 'true && command npm publish artifact.tgz --provenance' };
    assert.throws(() => verifyPublication({ ...jobs, request: { steps: [earlyPublication] } }), /must follow/u);
    const weakenedPublication = jobs.release.steps.map(step => step.id === 'publish'
      ? { ...step, run: (step.run ?? '') + '\ntrue && command npm publish artifact.tgz --provenance --no-provenance' }
      : step);
    assert.throws(() => verifyPublication({ ...jobs, release: { steps: weakenedPublication } }), /enable provenance/u);
  });

  const load = createRequire(join(folder, 'package.json'));
  const { candidateFixture, evidenceFixture } = load('./test/release-continuation-fixture.ts') as {
    candidateFixture(): Candidate; evidenceFixture(): Evidence;
  };
  const adapter = load('./scripts/release-continuation.ts') as Adapter;
  const { decideReleaseContinuation } = load('./release-continuation.ts') as {
    decideReleaseContinuation(candidate: Candidate, evidence: Evidence): string;
  };
  const candidate = candidateFixture();
  const pr = { number: 51, state: 'open', merged: false, mergeable_state: 'clean', body: '',
    user: { login: 'github-actions[bot]' }, base: { ref: 'main', repo: { full_name: candidate.repository } },
    head: { ref: evidenceFixture().pr.branch, sha: candidate.headSha, repo: { full_name: candidate.repository } } };

  mkdirSync(join(folder, 'release-artifact'));
  writeFileSync(join(folder, 'release-artifact/candidate.json'), JSON.stringify(candidate));
  const args = `pr merge ${pr.number} --repo ${candidate.repository} --auto --squash --match-head-commit ${candidate.headSha}`;
  const bin = join(folder, 'bin');
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync('/usr/bin/cut', join(bin, 'cut'));
  writeFileSync(join(bin, 'git'), [
    '#!/bin/sh', 'case "$*" in',
    '  "fetch origin main --force") ;;',
    '  "ls-remote --heads origin refs/heads/$RELEASE_BRANCH")',
    '    if [ -n "$RELEASE_PR_NUMBER" ]; then printf "%s\\trefs/heads/%s\\n" "$RELEASE_HEAD_SHA" "$RELEASE_BRANCH"; fi ;;',
    '  "rev-parse origin/main") printf "%s\\n" "$RELEASE_BASE_SHA" ;;',
    '  "rev-parse HEAD") printf "%s\\n" "$RELEASE_HEAD_SHA" ;;',
    '  "push --force-with-lease=refs/heads/$RELEASE_BRANCH:"*" origin HEAD:refs/heads/$RELEASE_BRANCH") ;;',
    '  *) printf "Unexpected fixture Git invocation\\n" >&2; exit 2 ;;',
    'esac',
  ].join('\n'), { mode: 0o755 });
  writeFileSync(join(bin, 'gh'), [
    '#!/bin/sh', 'case "$1 $2" in',
    '  "pr create") printf "https://github.com/%s/pull/%s\\n" "$GITHUB_REPOSITORY" "$FIXTURE_PR" ;;',
    '  "api graphql"|"pr edit") ;;',
    '  "pr merge")',
    '    case " $* " in *" --disable-auto "*) exit 0 ;; esac',
    '    printf "%s\\n" "$*" >> "$RUNNER_TEMP/calls"',
    '    case " $* " in *" --rebase "*) echo "Rebase merges are not allowed (HTTP 405)" >&2; exit 1;; esac',
    '    if [ "$SQUASH_DISABLED" = true ]; then echo "Squash merges are not allowed (HTTP 405)" >&2; exit 1; fi ;;',
    '  *) printf "Unexpected fixture GitHub invocation\\n" >&2; exit 2 ;;',
    'esac',
  ].join('\n'), { mode: 0o755 });

  for (const [name, denied, refresh] of [
    ['CLEAN with rebase forbidden requests a permitted protected squash', false],
    ['a forbidden squash reports the policy error after one attempt', true],
    ['refreshing an existing PR requests a permitted protected squash', false, true],
    ['refreshing an existing PR stops after one forbidden squash', true, true],
  ] as const) {
    await t.test(name, () => {
      checkRequest(requestScript(jobs.request.steps), folder, candidate, pr.head.ref, pr, args, denied, refresh);
    });
  }

  await t.test('the Bash step rejects retries and swallowed merge refusals', () => {
    const original = requestScript(jobs.request.steps);
    const command = 'RELEASE_PR_NUMBER="$pr_number" node "$CONTINUATION_SCRIPT" request';
    for (const [wrapper, error] of [
      ['for attempt in 1 2 3; do COMMAND && break; done', /exactly one protected merge/u],
      ['attempt=1; until COMMAND; do (( ++attempt <= 3 )) || break; done', /exactly one protected merge/u],
      ['request() { COMMAND; }; request || request', /exactly one protected merge/u],
      ['COMMAND || true', /policy refusal must fail the workflow step/u],
    ] as const) {
      const mutant = original.replace(command, wrapper.replace('COMMAND', command));
      assert.notEqual(mutant, original, 'fault injection must wrap the real request');
      assert.throws(() => checkRequest(mutant, folder, candidate, pr.head.ref, pr, args, true), error);
    }
  });

  for (const [name, failures, expected] of [
    ['pending check', [], /still settling/i],
    ['rejected check', ['required CI'], /failing: required CI/i],
  ] as const) {
    await t.test(name, async () => {
      const api = async (path: string) => {
        if (path === `repos/${candidate.repository}/pulls/${pr.number}`) return { ...pr, mergeable_state: 'blocked' };
        assert.ok(path.startsWith(`repos/${candidate.repository}/actions/runs?head_sha=${candidate.headSha}&`));
        return { workflow_runs: [{ id: 1, head_sha: candidate.headSha, event: 'pull_request', status: 'in_progress' }] };
      };
      assert.match(await adapter.releaseWaitReason(pr.number, candidate.headSha, candidate.repository,
        api, () => ({ failures: [...failures], runs: ['1'] })), expected);
    });
  }

  await t.test('publication requires green checks, the prepared head and tree, and verified registry provenance', () => {
    const decide = (e: Evidence) => decideReleaseContinuation(candidate, e);
    assert.equal(decide(evidenceFixture()), 'publish');
    for (const state of ['PENDING', 'FAILURE']) {
      const e = evidenceFixture(); e.requiredChecks = [state];
      assert.throws(() => decide(e), /protection proof/);
    }
    const head = evidenceFixture(); head.pr.head = '0'.repeat(40);
    assert.throws(() => decide(head), /identity changed/);
    const tree = evidenceFixture(); tree.mergedTree = '0'.repeat(40);
    assert.equal(decide(tree), 'stranded');
    const registry = evidenceFixture(); registry.registry = 'unverified';
    assert.throws(() => decide(registry), /publication identity/);
  });
});
