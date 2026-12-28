/** The help of a command says what each option means, and pm knows which ones it needs. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExtensionTestHarness } from '@unbrained/pm-cli/sdk/testing';
import extension from '../index.ts';

test('help explains every option and names the ones that a command needs', async t => {
  const ext = await createExtensionTestHarness(extension, { name: 'pm-swarm', capabilities: ['commands', 'schema', 'renderers', 'hooks'] }); t.after(() => ext.deactivate());
  const needed: Record<string, string[]> = {};
  for (const { command, arguments: args = [] } of ext.activation.registrations.commands) {
    const { flags } = ext.assertFlags({ targetCommand: command });
    needed[command.replace('swarm ', '')] = flags.filter(flag => flag.required).map(flag => flag.long!.slice(2));
    for (const { name, description = '' } of [...args, ...flags.map(flag => ({ name: flag.long!, description: flag.description }))]) {
      assert.match(description, /^\S+[ ,].{8,}/, `${command}: ${name} needs an explanation`);
      assert.doesNotMatch(description, /pm swarm .*--|undefined/, `${command}: an example does not explain ${name}`);
    }
  }
  assert.deepEqual(needed, {
    deadlocks: [], progress: [], interrupt: ['token', 'reason', 'capacity'], capacity: [], resource: [], plan: [], schedule: [], brief: [], next: [], start: [], status: [],
    sync: [], heartbeat: [], reclaim: ['stale-after'], handoff: ['to', 'note'], close: ['note'], land: [], reap: [], settings: [],
  });
});
