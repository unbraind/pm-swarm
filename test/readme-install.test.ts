import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('README uses unpinned registry specs to install pm-swarm', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').replace(/\r\n/g, "\n");
  const shellBlocks = Array.from(readme.matchAll(/```sh\n([\s\S]+?)\n```/g), match => match[1]);
  const installs = shellBlocks.join('\n').split('\n').filter(line => /\bpm (?:package )?install /.test(line));
  assert.deepEqual(installs, [
    'pm package install npm:pm-swarm --project',
    'npx --no-install pm package install npm:pm-swarm --project',
    'bunx --bun --no-install pm package install npm:pm-swarm --project',
  ]);
});
