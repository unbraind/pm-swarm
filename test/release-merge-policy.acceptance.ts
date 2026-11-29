/** Exercise the caller's actual workflow revision. Set PM_OPS_GIT to a local mirror for an offline run. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isScalar, parseDocument } from 'yaml';

interface Candidate { repository: string; workflow: string; headSha: string }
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

test('the referenced Daily Release handles protected PRs without holding the runner', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'swarm-release-policy-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));

  const caller = parseDocument(readFileSync('.github/workflows/release.yml', 'utf8'));
  const reference = caller.getIn(['jobs', 'release', 'uses'], true);
  assert.ok(isScalar(reference));
  const tag = reference.comment?.trim() ?? '';
  assert.match(tag, /^v\d{4}\.\d{2}\.\d{2}(?:-\d+)?$/u);
  const pin = /^unbraind\/pm-ops\/\.github\/workflows\/daily-release\.yml@([a-f0-9]{40})$/u
    .exec(String(reference.value))?.[1];
  assert.ok(pin, 'expected the canonical pinned Daily Release');
  const origin = process.env.PM_OPS_GIT || 'https://github.com/unbraind/pm-ops.git';
  const git = (args: string[]) => execFileSync('git', args, { cwd: folder, timeout: 45_000, encoding: 'utf8' });
  git(['init', '--quiet']);
  git(['fetch', '--quiet', '--depth=1', '--no-tags', '--', origin, `refs/tags/${tag}`]);
  assert.equal(git(['rev-parse', 'FETCH_HEAD^{commit}']).trim(), pin);
  git(['checkout', '--quiet', '--detach', pin]);

  await t.test('the shared request delegates once and the release verifies before npm publication', () => {
    const shared = parseDocument(readFileSync(join(folder, '.github/workflows/daily-release.yml'), 'utf8'));
    assert.deepEqual(shared.errors, []);
    const { jobs } = shared.toJS() as { jobs: Record<string, { steps: { run?: string }[] }> };
    const request = jobs.request.steps.map(step => step.run ?? '').join('\n');
    assert.equal(request.match(/node "\$CONTINUATION_SCRIPT" request\b/gu)?.length, 1);
    assert.doesNotMatch(request, /merge_method=|^\s*sleep\s+/mu);
    const scripts = jobs.release.steps.map(step => step.run ?? '');
    const verify = scripts.findIndex(script => script === 'node "$CONTINUATION_SCRIPT" verify');
    const publish = scripts.findIndex(script => /^\s*npm publish\s/mu.test(script));
    assert.ok(verify >= 0 && publish > verify);
    assert.match(scripts[publish], /^\s*npm publish [^\n]* --provenance\b/mu);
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
  writeFileSync(join(folder, 'gh'), [
    '#!/bin/sh', 'echo "$*" >> "$RUNNER_TEMP/calls"',
    'case " $* " in *" --rebase "*) echo "Rebase merges are not allowed (HTTP 405)" >&2; exit 1;; esac',
    'if [ "$SQUASH_DISABLED" = true ]; then echo "Squash merges are not allowed (HTTP 405)" >&2; exit 1; fi',
  ].join('\n'), { mode: 0o755 });

  for (const [name, disabled] of [
    ['CLEAN with rebase forbidden requests a permitted protected squash', false],
    ['a forbidden squash reports the policy error after one attempt', true],
  ] as const) {
    await t.test(name, () => {
      const calls = join(folder, 'calls');
      writeFileSync(calls, '');
      writeFileSync(join(folder, 'pr.json'), JSON.stringify(pr));
      const result = spawnSync(process.execPath, [
        '--import', new URL('./support/release-request-fetch.ts', import.meta.url).href,
        join(folder, 'scripts/release-continuation.ts'), 'request',
      ], { cwd: folder, timeout: 10_000, encoding: 'utf8', env: {
        PATH: folder, RUNNER_TEMP: folder, RELEASE_CONFIG: '{}', GH_TOKEN: 'fixture',
        GITHUB_REPOSITORY: candidate.repository, RELEASE_PR_NUMBER: String(pr.number), ARTIFACT_ID: '1',
        CALLER_WORKFLOW: `${candidate.repository}/${candidate.workflow}@refs/heads/main`, SQUASH_DISABLED: String(disabled),
      } });
      assert.ifError(result.error);
      assert.equal(result.status, disabled ? 1 : 0, result.stderr);
      if (disabled) assert.match(result.stderr, /Squash merges are not allowed \(HTTP 405\)/);
      assert.equal(readFileSync(calls, 'utf8'), args + '\n');
    });
  }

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
