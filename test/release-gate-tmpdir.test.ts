import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { containsPrivatePath } from '../src/privacy.ts';
import { publicTmpdir } from './support/public-tmp.ts';
import { testTime } from './support/time.ts';

// The pm-ops release gate runs release:check with TMPDIR under RUNNER_TEMP, which is below the
// runner's home. Fixtures that reach the privacy gate must still be built outside user homes.
test('privacy fixtures pass when the release gate puts TMPDIR below a user home', t => {
  const root = mkdtempSync(join(publicTmpdir(), 'swarm-release-tmp-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const homeShaped = join(root, 'home', 'release-runner', 'work', '_temp');
  mkdirSync(homeShaped, { recursive: true });
  assert.equal(containsPrivatePath(join(homeShaped, 'fixture')), true);

  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: homeShaped, TMP: homeShaped, TEMP: homeShaped };
  delete env.NODE_TEST_CONTEXT;
  const files = ['privacy-normalization.test.ts', 'privacy-sinks.test.ts']
    .map(file => fileURLToPath(new URL(`./${file}`, import.meta.url)));
  const result = spawnSync(process.execPath, [
    '--test', '--test-reporter=tap',
    '--test-name-pattern=configured roots with dot and trailing separators|Git-derived sync links are refused by the sink',
    ...files,
  ], { encoding: 'utf8', env, timeout: testTime(300000) });
  assert.equal(result.status, 0, `${result.stdout.slice(-3000)}\n${result.stderr.slice(-2000)}`);
  assert.match(result.stdout, /^# pass 2$/m);
  assert.match(result.stdout, /^# fail 0$/m);
});
