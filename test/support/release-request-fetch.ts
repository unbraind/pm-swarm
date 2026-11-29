/** Synthetic GitHub transport for the isolated Daily Release request process. */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const record = join(process.env.RUNNER_TEMP!, 'pr.json');
const endpoint = `https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/pulls/${process.env.RELEASE_PR_NUMBER}`;

globalThis.fetch = async (url, options) => {
  assert.equal(url, endpoint);
  const pr = JSON.parse(readFileSync(record, 'utf8')) as { body: string };
  if (options?.method === 'PATCH') {
    pr.body = (JSON.parse(String(options.body)) as { body: string }).body;
    writeFileSync(record, JSON.stringify(pr));
  } else assert.equal(options?.method, 'GET');
  return Response.json(pr);
};
