import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('README uses unpinned registry specs to install pm-swarm', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').replace(/\r\n/g, "\n");
  const shellBlocks = Array.from(readme.matchAll(/^```(?:bash|sh|shell)\n([\s\S]+?)\n```/gm), match => match[1]);
  const installs = shellBlocks.join('\n').split('\n').map(line => line.trim())
    .filter(line => /\bpm (?:package )?install /.test(line));
  assert.deepEqual(installs, ['pm package install npm:pm-swarm --project']);
});
