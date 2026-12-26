/** Exercise the pinned workflow. PM_OPS_GIT accepts an absolute mirror path or one relative to the caller. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { attestationEnabled, publishInvocationsIn } from 'pm-ops/attestation';
import { isScalar, parseDocument } from 'yaml';
import { gitEnvironment } from '../src/git-environment.ts';

interface Candidate {
  repository: string; workflow: string; headSha: string; baseSha: string; tag: string; version: string;
  notesSha256: string; packageSha256: string; packageIntegrity: string;
}
interface Evidence {
  pr: { branch: string; head: string };
  requiredChecks: string[];
  mergedTree: string;
  registry: string;
}

interface ShellStep {
  id?: string;
  if?: string | boolean;
  run?: string;
  shell?: string;
  env?: Record<string, string>;
  'continue-on-error'?: unknown;
  'working-directory'?: string;
}

/** A job either runs steps of its own or calls another workflow. */
type ReleaseJobs = Record<string, { uses?: string; steps?: ShellStep[] }>;

const canonicalOrigin = 'https://github.com/unbraind/pm-ops.git';
const readyToRequest = "needs.prepare.outputs.should_release == 'true'";
const npmPublication = "(steps.continue.outputs.action == 'publish' || steps.continue.outputs.action == 'recover') && inputs.npm-publish";
/** The command the pinned request step hands to the trusted continuation. */
const requestCommand = 'node "$CONTINUATION_SCRIPT" "$RELEASE_TRANSITION"';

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

/** Bind execution to the enabled Bash steps that record the release PR and own the protected merge request. */
function requestScript(steps: ShellStep[]): string {
  const metadata = steps.find(step => step.id === 'release_pr');
  const request = steps.find(step => step.id === 'squash');
  assert.ok(metadata?.run && request?.run);
  for (const [step, label] of [[metadata, 'release metadata'], [request, 'protected request']] as const) {
    requiresSuccess(step, label, readyToRequest);
    assert.equal(step.shell, 'bash');
    assert.equal(step['working-directory'], undefined);
  }
  assert.equal(request.env?.RELEASE_PR_NUMBER, '${{ steps.release_pr.outputs.pr_number }}', 'the protected request must act on the recorded release PR');
  assert.equal(request.env?.RELEASE_TRANSITION, '${{ steps.release_pr.outputs.transition }}');
  const handoffs = /node "\$CONTINUATION_SCRIPT" (?:"\$RELEASE_TRANSITION"|(?:request|finish-refresh)(?=\s|$))/gu;
  assert.equal(steps.map(step => step.run?.match(handoffs)?.length ?? 0).reduce((total, count) => total + count, 0), 1,
    'exactly one step may hand the protected merge to the continuation');
  // Neighbouring steps may back off between bounded API reads; the merge request itself never waits or retries.
  assert.doesNotMatch([metadata.run, request.run].join('\n'), /merge_method=|^\s*sleep\s+/mu);
  return request.run;
}

/** Require the pinned workflow's candidate and tree gates before every recognized package publication. */
function verifyPublication(jobs: ReleaseJobs): void {
  const steps = jobs.release?.steps;
  assert.ok(steps, 'the release job must own the publication steps');
  const verify = steps.findIndex(step => step.id === 'continue' && step.run === 'node "$CONTINUATION_SCRIPT" verify');
  const tree = steps.findIndex(step => step.run?.includes('[[ "$(git rev-parse \'HEAD^{tree}\')" == "$VERIFIED_TREE" ]]'));
  assert.ok(verify >= 0 && tree > verify, 'candidate revalidation must precede tree verification');
  requiresSuccess(steps[verify], 'candidate revalidation');
  requiresSuccess(steps[tree], 'tree verification');

  let publishers = 0;
  for (const [job, definition] of Object.entries(jobs)) {
    // A job that calls another workflow runs no script that could publish.
    assert.ok(definition.steps || definition.uses, `${job} must run steps or call a reusable workflow`);
    for (const [index, step] of (definition.steps ?? []).entries()) {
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

/** The journal comment the workflow leaves on a release PR before it pushes the refreshed head. */
function stagedRefresh(candidate: Candidate, number: number, branch: string): string {
  // No earlier receipt existed, so the digest is the one of JSON null.
  const intent = { number, branch, oldHead: '0'.repeat(40), previousDigest: createHash('sha256').update('null').digest('hex'),
    previous: null, next: { candidate, artifactId: 1 } };
  return `<!-- pm-ops-refresh-v1\n${JSON.stringify(intent)}\n-->`;
}

/** Run the workflow's Bash step with local doubles for GitHub effects. */
function checkRequest(script: string, folder: string, candidate: Candidate, branch: string, pr: { number: number },
  expected: string, denied: boolean, refresh = false): void {
  const calls = join(folder, 'calls');
  const output = join(folder, 'output');
  writeFileSync(calls, '');
  writeFileSync(output, '');
  rmSync(join(folder, 'armed'), { force: true });
  writeFileSync(join(folder, 'pr.json'), JSON.stringify(pr));
  writeFileSync(join(folder, 'comments.json'), JSON.stringify(refresh ? [stagedRefresh(candidate, pr.number, branch)] : []));
  const result = spawnSync('/bin/bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', script], {
    cwd: folder, timeout: 30_000, encoding: 'utf8', env: {
      PATH: join(folder, 'bin'), RUNNER_TEMP: folder, GITHUB_OUTPUT: output, RELEASE_CONFIG: '{}', GH_TOKEN: 'fixture',
      NODE_OPTIONS: '--import ' + new URL('./support/release-request-fetch.ts', import.meta.url).href,
      CONTINUATION_SCRIPT: join(folder, 'scripts/release-continuation.ts'),
      GITHUB_REPOSITORY: candidate.repository, RELEASE_PR_NUMBER: String(pr.number), ARTIFACT_ID: '1',
      CALLER_WORKFLOW: candidate.repository + '/' + candidate.workflow + '@refs/heads/main',
      RELEASE_BRANCH: branch, RELEASE_TRANSITION: refresh ? 'finish-refresh' : 'request', SQUASH_DISABLED: String(denied),
    },
  });
  assert.ifError(result.error);
  assert.equal(readFileSync(calls, 'utf8'), expected + '\n', 'the request must attempt exactly one protected merge');
  assert.equal(result.status, denied ? 1 : 0, denied ? 'policy refusal must fail the workflow step' : result.stderr);
  if (denied) assert.match(result.stderr, /Squash merges are not allowed \(HTTP 405\)/u);
  assert.equal(readFileSync(output, 'utf8'), '', 'only the metadata step may record the release PR');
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
  // The jobs this contract binds must run steps of their own.
  const requestSteps = jobs.request.steps, releaseSteps = jobs.release.steps;
  assert.ok(requestSteps && releaseSteps);

  await t.test('the shared request delegates once and the release verifies before npm publication', () => {
    requestScript(requestSteps);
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
        const steps = releaseSteps.map(step => {
          const selected = id === 'continue' ? step.id === id : step.run?.includes('HEAD^{tree}');
          return selected ? { ...step, ...bad } : step;
        });
        assert.throws(() => verifyPublication({ ...jobs, release: { steps } }), /must run|must fail/u);
      }
    }
    for (const bypass of ['always()', '!cancelled()', '${{ failure() || inputs.npm-publish }}']) {
      const steps = releaseSteps.map(step => step.id === 'publish' ? { ...step, if: bypass } : step);
      assert.throws(() => verifyPublication({ ...jobs, release: { steps } }), /must run/u);
    }
    const earlyPublication = { run: 'true && command npm publish artifact.tgz --provenance' };
    assert.throws(() => verifyPublication({ ...jobs, request: { steps: [earlyPublication] } }), /must follow/u);
    const weakenedPublication = releaseSteps.map(step => step.id === 'publish'
      ? { ...step, run: (step.run ?? '') + '\ntrue && command npm publish artifact.tgz --provenance --no-provenance' }
      : step);
    assert.throws(() => verifyPublication({ ...jobs, release: { steps: weakenedPublication } }), /enable provenance/u);
  });

  const load = createRequire(join(folder, 'package.json'));
  const { candidateFixture, evidenceFixture } = load('./test/release-continuation-fixture.ts') as {
    candidateFixture(): Candidate; evidenceFixture(): Evidence;
  };
  const { decideReleaseContinuation } = load('./release-continuation.ts') as {
    decideReleaseContinuation(candidate: Candidate, evidence: Evidence): string;
  };
  const candidate = candidateFixture();
  const pr = { number: 51, state: 'open', merged: false, merge_commit_sha: null, mergeable_state: 'clean', body: '',
    user: { login: 'github-actions[bot]' }, base: { ref: 'main', repo: { full_name: candidate.repository } },
    head: { ref: evidenceFixture().pr.branch, sha: candidate.headSha, repo: { full_name: candidate.repository } } };

  // Give the candidate the digests of the handoff files this fixture writes, as the trusted preparation did.
  const notes = Buffer.from('Fixture release notes\n'), bytes = Buffer.from('Fixture package bytes\n');
  const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  Object.assign(candidate, { notesSha256: sha256(notes), packageSha256: sha256(bytes),
    packageIntegrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` });
  mkdirSync(join(folder, 'release-artifact'));
  writeFileSync(join(folder, 'release-artifact/candidate.json'), JSON.stringify(candidate));
  writeFileSync(join(folder, 'release-artifact/RELEASE_NOTES.md'), notes);
  writeFileSync(join(folder, 'release-artifact/package.tgz'), bytes);
  const args = `pr merge ${pr.number} --repo ${candidate.repository} --auto --squash --match-head-commit ${candidate.headSha}`;
  const bin = join(folder, 'bin');
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, 'node'));
  writeFileSync(join(bin, 'gh'), [
    '#!/bin/sh', 'case "$1 $2" in',
    '  "pr merge")',
    '    case " $* " in *" --disable-auto "*) exit 0 ;; esac',
    '    printf "%s\\n" "$*" >> "$RUNNER_TEMP/calls"',
    '    case " $* " in *" --rebase "*) echo "Rebase merges are not allowed (HTTP 405)" >&2; exit 1;; esac',
    '    if [ "$SQUASH_DISABLED" = true ]; then echo "Squash merges are not allowed (HTTP 405)" >&2; exit 1; fi',
    '    : > "$RUNNER_TEMP/armed" ;;',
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
      checkRequest(requestScript(requestSteps), folder, candidate, pr.head.ref, pr, args, denied, refresh);
    });
  }

  await t.test('the Bash step rejects retries and swallowed merge refusals', () => {
    const original = requestScript(requestSteps);
    for (const [wrapper, error] of [
      ['for attempt in 1 2 3; do COMMAND && break; done', /exactly one protected merge/u],
      ['attempt=1; until COMMAND; do (( ++attempt <= 3 )) || break; done', /exactly one protected merge/u],
      ['request() { COMMAND; }; request || request', /exactly one protected merge/u],
      ['COMMAND || true', /policy refusal must fail the workflow step/u],
    ] as const) {
      const mutant = original.replace(requestCommand, wrapper.replace('COMMAND', requestCommand));
      assert.notEqual(mutant, original, 'fault injection must wrap the real request');
      assert.throws(() => checkRequest(mutant, folder, candidate, pr.head.ref, pr, args, true), error);
    }
  });

  // The adapter's module graph awaits at top level, which require() refuses; a child imports it statically.
  const adapter = pathToFileURL(join(folder, 'scripts/release-continuation.ts')).href;
  for (const [name, failures, expected] of [
    ['pending check', [], /still settling/i],
    ['rejected check', ['required CI'], /failing: required CI/i],
  ] as const) {
    await t.test(name, () => {
      const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
import {readFileSync} from 'node:fs';
import {releaseWaitReason} from ${JSON.stringify(adapter)};
const input=JSON.parse(readFileSync(0,'utf8'));
const api=async path=>{
  if(path===input.pullPath) return {...input.pr,mergeable_state:input.state};
  if(path===input.runsPath) return {workflow_runs:input.runs};
  throw new Error('Unexpected synthetic read: '+path);
};
process.stdout.write(await releaseWaitReason(input.number,input.head,input.repository,api,()=>({failures:input.failures,runs:input.runIds})));
`], { encoding: 'utf8', timeout: 30_000, input: JSON.stringify({
        pullPath: `repos/${candidate.repository}/pulls/${pr.number}`, pr, state: 'blocked',
        runsPath: `repos/${candidate.repository}/actions/runs?head_sha=${candidate.headSha}&per_page=100&page=1`,
        runs: [{ id: 1, head_sha: candidate.headSha, event: 'pull_request', status: 'in_progress' }],
        failures: [...failures], runIds: ['1'], number: pr.number, head: candidate.headSha, repository: candidate.repository,
      }) });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, expected);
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
