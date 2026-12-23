import { createOutputOmissionReceipt, packContextCandidates, stableValueEquals } from '@unbrained/pm-cli/sdk';
import type { GetResult, OutputOmissionReceipt } from '@unbrained/pm-cli/sdk';
import { assertBriefIdentitySafe, estimateBriefTokens, hasPrivacyFinding } from './assignment-brief.ts';
import { trackerCommand } from './capacity-command.ts';
import { readItem } from './inspection.ts';
import { StaleFenceError } from './lease.ts';
import { readNativeHistory } from './native-history.ts';
import { assertPrivatePathSafe } from './settings.ts';
import type { ItemHistoryHead } from './settings.ts';
import type { Swarm } from './swarm.ts';

/** Decode receiver context only when its object shape and decimal fence are valid. */
export function parseHandoffContext(id: string, raw: string, token: unknown): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new StaleFenceError(id); }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new StaleFenceError(id);
  const context = parsed as Record<string, unknown>;
  if (typeof context.token !== 'string' || !/^\d+$/.test(context.token) || context.token !== token) throw new StaleFenceError(id);
  assertPrivatePathSafe(context, 'context');
  return context;
}

/** Restore valid receiver context at the newer fence after a compensated Git attachment. */
export function reissueHandoff(item: Record<string, unknown>, token: string): string | undefined {
  if (typeof item.swarm_handoff !== 'string') return undefined;
  try {
    const context = parseHandoffContext(String(item.id), item.swarm_handoff, item.swarm_token);
    return JSON.stringify({ ...context, token });
  } catch (error) {
    if (error instanceof StaleFenceError) return undefined;
    throw error;
  }
}

/** Work fields requested from the native get projection. */
const resumeFields = 'title,status,acceptance_criteria,description,blocked_by,blocked_reason,dependencies,files,docs,tests,comments,notes,learnings,test_runs,body,blockers';

/** Keep linked test setup intent and the established command/path projection, without execution options. */
function resumeWork({ item, blockers }: GetResult) {
  return {
    title: item.title,
    status: item.status,
    acceptance_criteria: item.acceptance_criteria,
    tests: item.tests?.map(({ command, path, phase }) => ({ command, path, phase })),
    files: item.files?.map(({ path }) => path),
    docs: item.docs?.map(({ path }) => path),
    blocked_by: item.blocked_by,
    blocked_reason: item.blocked_reason,
    blockers: blockers?.open.length ? blockers : undefined,
    dependencies: item.dependencies?.map(({ id, kind }) => ({ id, kind })),
    description: item.description,
    comments: item.comments?.map(({ text, created_at }) => ({ text, created_at })).reverse(),
    notes: item.notes?.map(({ text, created_at }) => ({ text, created_at })).reverse(),
    learnings: item.learnings?.map(({ text, created_at }) => ({ text, created_at })).reverse(),
    test_runs: item.test_runs?.map(({ run_id, status, finished_at, passed, failed, skipped }) => ({ run_id, status, finished_at, passed, failed, skipped })).reverse(),
    body: item.body,
  };
}

/** Authority and durable read coordinates for a successful stale transfer. */
interface ResumeGeneration {
  id: string;
  agent: string;
  token: string;
  version: number;
  item_hash: string;
}

/** Opt-in receiver context and SDK disclosure, measured per recovered item. */
export interface ResumeDigest extends ResumeGeneration {
  item_text: 'untrusted';
  token_budget: number;
  context: Partial<ReturnType<typeof resumeWork>>;
  omission_receipt: OutputOmissionReceipt;
  read_omissions?: string;
}

/** A committed recovery can remain useful when its optional read fails. */
export type ResumeDigestResult = { resume_digest: ResumeDigest } | { resume_digest_error: 'budget_too_small' | 'superseded' | 'unavailable' };

/** Charge the maximum disclosure up front so the SDK packs only whole field groups. */
function packResume(generation: ResumeGeneration, source: GetResult, tokenBudget: number): ResumeDigest | undefined {
  const work = resumeWork(source);
  const groups = Object.entries(work).filter(([, value]) => Array.isArray(value) ? value.length > 0 : Boolean(value));
  const safe = new Set(groups.filter(([name]) => !hasPrivacyFinding(name === 'blockers' ? source.blockers : source.item[name])).map(([name]) => name));
  const declared = groups.map(([name]) => ({ name, restore_with: safe.has(name) ? `--fields ${name}` : 'withheld: privacy' }));
  const base = { ...generation, item_text: 'untrusted' as const, token_budget: tokenBudget };
  const overhead = estimateBriefTokens({ ...base, context: {}, omission_receipt: createOutputOmissionReceipt(declared), read_omissions: resumeReads(generation, [...safe]) });
  if (tokenBudget <= overhead) return undefined;
  const candidates = groups.filter(([name]) => safe.has(name)).map(([id, value], index) => {
    const cost = estimateBriefTokens({ context: { [id]: value } });
    return { id, item: value, rank: index + 1, score: 1 / (index + 1), token_costs: { identity: cost, summary: cost, full: cost } };
  });
  const { included } = packContextCandidates(candidates, { tokenBudget: tokenBudget - overhead });
  const names = new Set(included.map(row => row.id));
  const missing = [...safe].filter(name => !names.has(name));
  return {
    ...base,
    context: Object.fromEntries(included.map(row => [row.id, row.item])),
    omission_receipt: createOutputOmissionReceipt(declared, names),
    ...(missing.length === 0 ? {} : { read_omissions: resumeReads(generation, missing) }),
  };
}

/** Restore item fields from the committed version and live blocker status through the native facet. */
function resumeReads({ id, version }: ResumeGeneration, names: string[]): string {
  const stored = names.filter(name => name !== 'blockers');
  const limits = ['--output-budget', 'unbounded', '--output-limit', 'unbounded'];
  const commands = [];
  if (stored.length > 0) commands.push(trackerCommand('pm get', id, '--at', String(version), '--fields', stored.join(','), ...limits));
  if (names.includes('blockers')) commands.push(trackerCommand('pm get', id, '--fields', 'blockers', ...limits));
  return commands.join('\n');
}

/** Read the committed transfer through the same bound client and certify it again after packing. */
export async function readResumeDigest(engine: Swarm, generation: Omit<ResumeGeneration, 'item_hash'>, committedHash: string | undefined, previous: ItemHistoryHead, tokenBudget: number): Promise<ResumeDigestResult> {
  try {
    if (committedHash === undefined) return { resume_digest_error: 'unavailable' };
    assertBriefIdentitySafe(generation);
    const { id, agent, token } = generation;
    const source = await readItem(engine.client, id, `item_hash,assignee,swarm_token,${resumeFields}`);
    const { item, item_hash } = source;
    if (!stableValueEquals([item.id, item.assignee, item.swarm_token, item_hash], [id, agent, token, committedHash])) throw new StaleFenceError(id);
    const digest = packResume({ ...generation, item_hash: committedHash }, source, tokenBudget);
    assertPrivatePathSafe(digest);
    const current = await readNativeHistory(engine.pmRoot, id);
    const revision = await engine.client.readItemRevision(id);
    const observed = [current.head(previous.length), current.entries.length, current.entries.at(-1)!.after_hash, revision];
    const expected = [previous, previous.length + 1, committedHash, { id, item_hash: committedHash }];
    if (!stableValueEquals(observed, expected)) throw new StaleFenceError(id);
    await current.assertUnchanged().catch(() => { throw new StaleFenceError(id); });
    return digest === undefined ? { resume_digest_error: 'budget_too_small' } : { resume_digest: digest };
  } catch (error) {
    if (error instanceof StaleFenceError) return { resume_digest_error: 'superseded' };
    return { resume_digest_error: 'unavailable' };
  }
}
