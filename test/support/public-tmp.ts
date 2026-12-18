import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { containsPrivatePath } from '../../src/privacy.ts';

/**
 * Temporary base for fixtures whose paths reach the privacy gate. Release gates may set TMPDIR
 * below the runner's home (pm-ops puts it under RUNNER_TEMP), where every fixture path would be
 * classified as a private user-home path.
 * @returns The first of the platform temporary directory, /tmp and /var/tmp that the privacy rule accepts.
 */
export function publicTmpdir(): string {
  for (const base of [tmpdir(), '/tmp', '/var/tmp']) {
    if (existsSync(base) && !containsPrivatePath(join(base, 'pm-swarm-fixture'))) return base;
  }
  throw new Error('No temporary directory outside user homes is available for privacy fixtures.');
}
