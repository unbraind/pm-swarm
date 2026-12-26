/** Synthetic GitHub transport for the isolated Daily Release request process. */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

interface Pull { body: string; head: { ref: string; sha: string } }

const folder = process.env.RUNNER_TEMP!;
const repository = process.env.GITHUB_REPOSITORY!;
const number = process.env.RELEASE_PR_NUMBER!;
const api = 'https://api.github.com';
const root = `repos/${repository}`;
const pullPath = `${root}/pulls/${number}`;
const commentsPath = `${root}/issues/${number}/comments`;
const mainRefPath = `${root}/git/ref/heads/main`;

const pull = JSON.parse(readFileSync(join(folder, 'pr.json'), 'utf8')) as Pull;
const candidate = JSON.parse(readFileSync(join(folder, 'release-artifact/candidate.json'), 'utf8')) as { baseSha: string };
// Bodies of the comments the workflow authored on the release PR.
const comments: string[] = JSON.parse(readFileSync(join(folder, 'comments.json'), 'utf8'));
// The same workflow actor as the REST and the GraphQL API spell it.
const restActor = { login: 'github-actions[bot]' }, graphQlActor = { login: 'github-actions', __typename: 'Bot' };

/** Squash auto-merge is armed once the fixture CLI accepted a protected request; a refused one arms nothing. */
const armed = () => existsSync(join(folder, 'armed'));

globalThis.fetch = async (url, options) => {
  const method = options?.method ?? 'GET';
  if (url === `${api}/${pullPath}` && method === 'GET') {
    return Response.json({ ...pull, auto_merge: armed() ? { merge_method: 'squash' } : null });
  }
  if (url === `${api}/${commentsPath}?per_page=100&page=1` && method === 'GET') {
    return Response.json(comments.map(body => ({ user: restActor, body })));
  }
  if (url === `${api}/${commentsPath}` && method === 'POST') {
    comments.push((JSON.parse(String(options?.body)) as { body: string }).body);
    return Response.json({});
  }
  if (url === `${api}/${mainRefPath}` && method === 'GET') return Response.json({ object: { sha: candidate.baseSha } });
  if (url === 'https://api.github.com/graphql' && method === 'POST') {
    const { variables } = JSON.parse(String(options?.body)) as { variables: Record<string, string | number | null> };
    assert.equal(variables.number0, Number(number));
    assert.equal(variables.baseRef, 'refs/heads/main');
    return Response.json({ data: { repository: { liveBase: { target: { oid: candidate.baseSha } }, pr0: {
      number: Number(number), body: pull.body, state: 'OPEN', merged: false, author: graphQlActor, mergeCommit: null,
      headRefName: pull.head.ref, headRefOid: pull.head.sha, headRepository: { nameWithOwner: repository },
      baseRefName: 'main', baseRepository: { nameWithOwner: repository },
      autoMergeRequest: armed() ? { mergeMethod: 'SQUASH' } : null,
      headRef: { target: { __typename: 'Commit', oid: pull.head.sha } },
      comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: comments.map(body => ({ author: graphQlActor, body })) },
    } } } });
  }
  return assert.fail(`Unexpected synthetic GitHub request: ${method} ${url}`);
};
