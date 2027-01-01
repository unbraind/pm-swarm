import { relative } from 'node:path';
import { withCapacityTracker } from './capacity-command.ts';
import { INTERRUPTION_FIELD, interruptLane } from './interruption.ts';
import { CAPACITY_FIELD, LANE_CAPACITY_FIELD, Capacities, CapacityRefusal } from './capacity.ts';
import { validateCommandInputs } from './admission.ts';
import { readAssignmentBrief } from './assignment-brief.ts';
import { ResourceDeadlocks, DeadlockRefusal, RESOURCE_REQUEST_FIELD } from './deadlocks.ts';
import { SchedulingRefusal } from './fair-scheduling.ts';
import { admitReceipt, assertReceiptSafe } from './receipts.ts';
import { encodeToon } from '@unbrained/pm-cli/sdk/testing';
import { createPmCliExpectedError, isPmCliExpectedError, readSettings, resolveAuthor } from '@unbrained/pm-cli/sdk';
import { defineCommand } from '@unbrained/pm-cli/sdk/authoring';
import type { CommandHandlerContext, ExtensionApi, FlagDefinition } from '@unbrained/pm-cli/sdk/authoring';
import { repositoryRoot } from './workspace.ts';
import { SharedTracker, SHARED_LAND_REFUSAL } from './shared-tracker.ts';
import { guardItemDocument, recordItemCommit, recordActiveExtensionRead, assertPrivatePathSafe, assertSdkInstance, SettingsRefusal, updateSettings } from './settings.ts';
import { CloseCompensation } from './close-recovery.ts';
import { StaleFenceError } from './lease.ts';
import { Swarm } from './swarm.ts';
import { runWatch, watchInterval } from './watch.ts';
import type { SwarmSettings } from './types.ts';
import { ResourceReservations, ResourceRefusal } from './resources.ts';
import { trackerResourceBackend } from './resource-tracker.ts';
import { PlanProgress, ProgressRefusal } from './progress.ts';
import type { ProgressStage } from './progress.ts';

/** Retain the exit status of asynchronous Git lane failures while sanitizing host errors. */
class GitCommandFailure extends Error {
  /** Existing host exit status for the failed Git operation. */
  readonly exitCode: number;
  /** Keep native expected statuses and the generic Git failure status. */
  constructor(error: unknown) { super(String(error)); this.exitCode = isPmCliExpectedError(error) ? error.exitCode : 1; }
}
/** Await a lane result without changing the established Git error transport. */
async function laneOperation(operation: Promise<Record<string, unknown>>, repo: string | undefined): Promise<Record<string, unknown>> {
  try {
    return await operation;
  }
  catch (error) { if (repo === undefined || error instanceof SettingsRefusal || error instanceof CapacityRefusal) throw error; throw new GitCommandFailure(error); }
}
/** Read a scalar from the immutable input frame already checked by admission. */
function textOption(value: unknown): string | undefined { return value as string | undefined; }
/** Preserve flag precedence without injecting undefined over configured defaults. */
function overrides(options: Record<string, unknown>): Partial<SwarmSettings> {
  const result: Partial<SwarmSettings> = {};
  for (const key of ['base', 'root'] as const) { const value = textOption(options[key]); if (value !== undefined) result[key] = value; }
  const orchestrator = textOption(options.progressOrchestrator); if (orchestrator !== undefined) result.progress_orchestrator = orchestrator;
  const prefix = textOption(options.branchPrefix); if (prefix !== undefined) result.branch_prefix = prefix;
  const limit = textOption(options.limit); if (limit !== undefined) result.lane_limit = Number(limit);
  if (typeof options.gitFence === 'boolean') result.git_fence = options.gitFence;
  return result;
}
/** Resource actions admitted before backend construction or dispatch. */
type ResourceAction = 'status' | 'reserve' | 'renew' | 'release' | 'publish';
/** Dispatch one admitted resource action through the existing reservation SDK. */
async function dispatchResource(resources: ResourceReservations, action: ResourceAction, id: string, options: Record<string, unknown>): Promise<Record<string, unknown>> {
  const token = textOption(options.token) ?? '';
  switch (action) {
    case 'status': return { ...await resources.status(id) };
    case 'reserve': return { ...await resources.reserve(id, options.ttl === undefined ? undefined : Number(textOption(options.ttl))) };
    case 'renew': return { ...await resources.renew(id, token, options.ttl === undefined ? undefined : Number(textOption(options.ttl))) };
    case 'release': return { ...await resources.release(id, token) };
    case 'publish': return { ...await resources.publish(id, token, textOption(options.note)!) };
  }
}
/** Dispatch native host context to the shared SDK engine; leave rendering to pm. */
async function dispatch(command: string, ctx: CommandHandlerContext): Promise<Record<string, unknown>> {
  if (ctx.sdk === undefined) throw new Error('pm-swarm requires the host SDK command context');
  const sdk = ctx.sdk; assertSdkInstance(sdk.client);
  const workspace = ctx.source_workspace_root ?? ctx.repo_root ?? ctx.pm_root;
  const repo = ['settings', 'heartbeat', 'reclaim', 'handoff', 'close', 'resource', 'progress', 'deadlocks', 'brief', 'capacity', 'interrupt'].includes(command) ? undefined : repositoryRoot(workspace);
  const client = sdk.client;
  const opts = command === 'capacity' ? {} : overrides(ctx.options);
  const author = resolveAuthor(textOption(ctx.options.agent) ?? ctx.global.author, (await readSettings(ctx.pm_root)).author_default);
  const swarm = repo === undefined ? new SharedTracker(new Swarm(workspace, ctx.pm_root, client, author)) : new Swarm(repo, ctx.pm_root, client, author);
  const id = ctx.args[0];
  // Every command shares one projection; adding another lane producer cannot bypass it.
  return admitReceipt(await (async (): Promise<Record<string, unknown>> => {
  switch (command) {
    case 'deadlocks': {
      const deadlocks = new ResourceDeadlocks((swarm as SharedTracker).engine);
      const action = textOption(ctx.options.action) ?? (id === undefined ? 'detect' : 'inspect');
      if (action === 'detect') return { ...await deadlocks.detect(ctx.options.limit === undefined ? undefined : Number(textOption(ctx.options.limit))) };
      if (id === undefined) throw new DeadlockRefusal('deadlock_invalid', 'Supply a reserved anchor resource id.');
      if (action === 'inspect') return { ...await deadlocks.inspect(id) };
      return { ...await deadlocks.request(id, { version: 1, token: textOption(ctx.options.token) ?? '', resources: ctx.options.clear === true ? [] : (textOption(ctx.options.resources) ?? '').split(',') }, textOption(ctx.options.revision) ?? '', ctx.options.apply === true) };
    }
    case 'progress': {
      const progress = new PlanProgress({ cwd: workspace, pmRoot: ctx.pm_root, author: ctx.global.author }, sdk.client);
      const options = { agent: textOption(ctx.options.agent), orchestrator: textOption(ctx.options.orchestrator), revision: textOption(ctx.options.revision), offset: ctx.options.offset === undefined ? undefined : Number(textOption(ctx.options.offset)), limit: ctx.options.limit === undefined ? undefined : Number(textOption(ctx.options.limit)) };
      const stage = textOption(ctx.options.stage);
      if (stage === undefined) {
        return { ...await progress.view(id, options) };
      }
      return { ...await progress.witness(id, { ...options, stage: stage as ProgressStage, step: textOption(ctx.options.step)!, revision: options.revision!, evidence: textOption(ctx.options.evidence)!, apply: ctx.options.apply === true }) };
    }
    case 'interrupt': return interruptLane((swarm as SharedTracker).engine, id, textOption(ctx.options.token), textOption(ctx.options.capacity)!, textOption(ctx.options.reason)!);
    case 'capacity': return { ...await new Capacities((swarm as SharedTracker).engine).run(id, ctx.options) };
    case 'resource': {
      const resources = new ResourceReservations(trackerResourceBackend((swarm as SharedTracker).engine), author);
      const action = (textOption(ctx.options.action) ?? 'status') as ResourceAction;
      return dispatchResource(resources, action, id, ctx.options);
    }
    case 'plan': {
      const result = await swarm.plan(textOption(ctx.options.parent), opts.lane_limit);
      if (ctx.options.full === true || ctx.global.json === true) return result;
      const { complete_list: _complete, read_output: _read, ...compact } = result;
      return compact;
    }
    case 'schedule': return { ...await swarm.schedule({ skills: textOption(ctx.options.skills)?.split(',').map(skill => skill.trim()) ?? [], maxWaitSeconds: ctx.options.maxWait === undefined ? undefined : Number(textOption(ctx.options.maxWait)), limit: ctx.options.limit === undefined ? undefined : Number(textOption(ctx.options.limit)), parent: textOption(ctx.options.parent), dryRun: ctx.options.dryRun === true, capacity: textOption(ctx.options.capacity) }) };
    case 'brief': {
      const shared = swarm as SharedTracker;
      const token = textOption(ctx.options.token);
      const budget = ctx.options.tokenBudget === undefined ? undefined : Number(textOption(ctx.options.tokenBudget));
      if (ctx.options.continuation === true) {
        const to = textOption(ctx.options.to);
        return { ...await (to === undefined
          ? shared.readContinuation(id, token, budget)
          : shared.continuation(id, to, token, budget, textOption(ctx.options.capacity))) };
      }
      return { ...await readAssignmentBrief(shared.engine, id, token, budget) };
    }
    case 'next': {
      const args = [textOption(ctx.options.parent), ctx.options.dryRun === true, undefined, textOption(ctx.options.capacity)] as const;
      const operation = swarm instanceof Swarm ? swarm.next(...args, opts) : swarm.next(...args);
      return laneOperation(operation, repo);
    }
    case 'start': {
      const operation = swarm.start(id, opts, ctx.options.strict === true, textOption(ctx.options.capacity));
      return laneOperation(operation, repo);
    }
    case 'status': {
      if (ctx.options.watch === true) {
        await runWatch(swarm, watchInterval(textOption(ctx.options.interval)), ctx.global.json === true || ctx.global.outputFormat === 'json');
        return { swarm_watch_complete: true };
      }
      if (ctx.options.interval !== undefined) throw new Error('--interval requires --watch');
      const operation = swarm.status(ctx.options.full === true);
      return laneOperation(operation, repo);
    }
    case 'sync': {
      const operation = swarm.sync(id, ctx.options.apply === true && ctx.options.dryRun !== true, textOption(ctx.options.files)?.split(',').map(path => path.trim()), textOption(ctx.options.token));
      return await operation;
    }
    case 'heartbeat': return await (swarm as SharedTracker).heartbeat(id, textOption(ctx.options.token));
    case 'handoff': return await (swarm as SharedTracker).handoff(id, textOption(ctx.options.to)!, textOption(ctx.options.note)!, textOption(ctx.options.token));
    case 'reclaim': {
      const shared = swarm as SharedTracker;
      const staleAfter = Number(textOption(ctx.options.staleAfter));
      const to = textOption(ctx.options.to);
      const parent = textOption(ctx.options.parent);
      if (ctx.options.resumeDigest === true) {
        const tokenBudget = ctx.options.tokenBudget === undefined ? undefined : Number(textOption(ctx.options.tokenBudget));
        return await shared.reclaim(staleAfter, to!, false, parent, { resumeDigest: true, tokenBudget });
      }
      return await shared.reclaim(staleAfter, to, ctx.options.dryRun === true, parent);
    }
    case 'close': return await (swarm as SharedTracker).close(id, textOption(ctx.options.note)!, textOption(ctx.options.token));
    case 'land': {
      if (repo === undefined) throw new Error(SHARED_LAND_REFUSAL);
      return laneOperation(swarm.land(ctx.options.execute === true), repo);
    }
    case 'reap': {
      const operation = swarm.reap(ctx.options.dryRun === true);
      return laneOperation(operation, repo);
    }
    case 'settings': return { ...await updateSettings(sdk, ctx.pm_root, opts, { apply: ctx.options.apply === true, operationId: textOption(ctx.options.operationId) }) };
    default: throw new Error('Unknown swarm command');
  }
  })(), repo);
}
/** Dispatch and validate the complete host result before any renderer can emit it. */
export async function runCommand(command: string, ctx: CommandHandlerContext): Promise<Record<string, unknown>> {
  try {
    // Accepted leaves are immutable scalars; snapshot caller-owned containers before any await.
    ctx = { ...ctx, args: [...ctx.args], options: { ...ctx.options, ...(Array.isArray(ctx.options.band) ? { band: [...ctx.options.band] } : {}) }, global: { ...ctx.global } };
    validateCommandInputs(command, ctx);
    const selector = ctx.global.path === undefined && process.env.PM_PATH === undefined ? undefined : relative(process.cwd(), ctx.pm_root) || '.';
    return await withCapacityTracker(selector, () => dispatch(command, ctx));
  } catch (error) {
    try {
      assertPrivatePathSafe(String(error));
      if (error instanceof CapacityRefusal) assertReceiptSafe(error.details);
    } catch (refusal) { error = refusal; }
    throw createPmCliExpectedError(String(error), { exitCode: error instanceof GitCommandFailure ? error.exitCode : 2, context: {
      ...(error instanceof SettingsRefusal || error instanceof CapacityRefusal || error instanceof DeadlockRefusal || error instanceof SchedulingRefusal || error instanceof ResourceRefusal || error instanceof ProgressRefusal ? { code: error.code, required: error.remedy } : error instanceof StaleFenceError ? { code: error.code } : {}),
      ...(error instanceof CapacityRefusal && error.details !== undefined ? { details: error.details } : {}),
      ...(error instanceof CloseCompensation ? { details: { restored: error.restored, pending: error.pending, file_bytes: error.file_bytes } } : {}),
      ...(error instanceof SettingsRefusal && error.field !== undefined ? { field: error.field } : {}),
      recovery: { recovery_mode: 'compact', attempted_command: 'pm swarm [values withheld]', normalized_args: ['swarm', '[values withheld]'], parsed_positionals: [{ role: 'arguments', value: '[values withheld]' }], provided_fields: ['[values withheld]'] },
    } });
  }
}
/** Registration metadata is also the single source of truth for mutation variants and refusal coverage. */
export const swarmCommandDefinitions = {
  deadlocks: { mutations: [{ action: 'request', apply: true }], description: 'Declare fenced resource waits or observe bounded deadlock witnesses', flags: ['agent', 'action', 'token', 'resources', 'revision', 'clear', 'apply', 'limit'], id: false },
  progress: { mutations: ['claimed', 'produced', 'reviewed', 'accepted'].map(stage => ({ stage, apply: true })), description: 'Read revision-bound Plan progress or explicitly append a witness', flags: ['agent', 'orchestrator', 'revision', 'offset', 'limit', 'stage', 'step', 'evidence', 'apply'], id: true },
  interrupt: { mutations: [{}], description: 'Record capacity exhaustion and retain the lane fence until reset or continuation', flags: ['agent', 'token', 'reason', 'capacity'], id: true },
  capacity: { mutations: ['declare', 'observe', 'policy'].map(action => ({ action })), description: 'Declare, observe or inspect a windowed capacity', flags: ['agent', 'action', 'limit', 'unit', 'window', 'resets-at', 'used', 'source', 'at', 'band', 'else', 'forecast'], id: true },
  resource: { mutations: ['reserve', 'renew', 'release', 'publish'].map(action => ({ action })), description: 'Reserve, renew, release or publish with an exclusive resource fence', flags: ['agent', 'action', 'ttl', 'token', 'note'], id: true },
  plan: { mutations: [], description: 'Partition ready unclaimed work into safe parallel waves', flags: ['parent', 'limit', 'full'], id: false },
  schedule: { mutations: [{}], description: 'Select qualified ready work with starvation promotion and handoff costs', flags: ['agent', 'skills', 'max-wait', 'parent', 'limit', 'dry-run', 'capacity'], id: false },
  brief: { mutations: [{ continuation: true, to: 'receiver' }], description: 'Read a fenced assignment or continuation, or transfer it with --to', flags: ['agent', 'token', 'token-budget', 'continuation', 'to', 'capacity'], id: true },
  next: { mutations: [{}], description: 'Start ready work. A full capacity pool returns capacity_lanes_occupied.', flags: ['agent', 'parent', 'dry-run', 'capacity', 'git-fence'], id: false },
  start: { mutations: [{}], description: 'Claim an item; create a worktree lane when inside Git', flags: ['agent', 'base', 'root', 'branch-prefix', 'strict', 'capacity', 'git-fence'], id: true },
  status: { mutations: [], description: 'Report active lanes and overlaps; predict conflicts in Git', flags: ['full', 'watch', 'interval'], id: false },
  sync: { mutations: [{ apply: true }], description: 'Preview changed-file links; --apply records them', flags: ['agent', 'dry-run', 'apply', 'files', 'token'], id: true },
  heartbeat: { mutations: [{}], description: 'Renew agent liveness, optionally fencing an item', flags: ['agent', 'token'], id: false },
  reclaim: { mutations: [{}], description: 'Recover claims from agents that stopped heartbeating', flags: ['agent', 'stale-after', 'to', 'parent', 'dry-run', 'resume-digest', 'token-budget'], id: false },
  handoff: { mutations: [{}], description: 'Transfer fenced ownership with receiver context atomically', flags: ['agent', 'to', 'note', 'token'], id: true },
  close: { mutations: [{}], description: 'Finish and release a fenced claim atomically', flags: ['agent', 'note', 'token'], id: true },
  land: { mutations: [{ execute: true }], description: 'Find a clean landing order; --execute tests and merges locally', flags: ['execute', 'full'], id: false },
  reap: { mutations: [{}], description: 'Remove only merged terminal lanes and release own stale claims', flags: ['agent', 'dry-run'], id: false },
  settings: { mutations: [{ apply: true }], description: 'Preview or --apply SDK swarm settings', flags: ['base', 'root', 'branch-prefix', 'limit', 'git-fence', 'progress-orchestrator', 'operation-id', 'apply'], id: false },
} satisfies Record<string, { description: string; flags: string[]; id: boolean; mutations: Record<string, string | boolean>[] }>;
/** Every command path owned by the package renderer. */
export const swarmCommandNames = Object.keys(swarmCommandDefinitions);
/** Return a typed refusal instead of throwing into the host's native-renderer fallback. */
function safeRendererResult(result: unknown): unknown {
  try { assertReceiptSafe(result); return result; }
  catch { return { code: 'swarm_private_path', required: 'Replace private user-home paths with project-relative references.' }; }
}
/** Runnable feature examples for host help. */
const capacityExamples: Readonly<Record<string, string[]>> = {
  capacity: [
    'pm swarm capacity codex --action declare --limit 100 --unit percent --window 7d --resets-at <ISO>',
    'pm swarm capacity codex --action observe --used 44 --source codexbar',
    "pm swarm capacity codex --action policy --band 'forecast<88=3' --else 0 --forecast max",
  ],
  schedule: ['pm swarm schedule --agent worker --skills typescript --capacity codex,ollama --dry-run'],
  next: ['pm swarm next --agent worker --capacity codex,ollama --json'],
  start: ['pm swarm start task-id --agent worker --capacity codex --strict --json'],
  interrupt: ['pm swarm interrupt task-id --agent worker --token 1 --reason capacity_exhausted --capacity codex'],
  brief: ['pm swarm brief task-id --agent worker --token 1 --continuation --to worker-2 --token-budget 800', 'pm swarm brief task-id --agent worker-2 --token 2 --continuation'],
  reclaim: ['pm swarm reclaim --stale-after 120 --to worker --resume-digest --token-budget 1600'],
};

/** What each option means where one text fits every command that has it. */
const OPTIONS = {
  agent: 'Identity recorded as the acting agent; default the global --author or the author default of the tracker',
  token: 'Decimal token from your last successful claim of the item; it proves that the fence is yours',
  'clear': 'Remove the declared waits of the anchor resource instead of adding the ones in --resources',
  limit: 'Most entries to report',
  orchestrator: 'Assertion that must equal the progress orchestrator named in the settings; it never selects authority',
  offset: 'First step row of the page, 0 or more, default 0',
  stage: 'Witness stage: claimed, produced, reviewed or accepted; needs --step, --revision and --evidence',
  step: 'Id of the plan step that the witness is about; needed with --stage',
  evidence: 'Public evidence text for the witness, 1 to 4096 characters; needed with --stage',
  unit: 'Public unit label used by observations and bands, 1 to 80 characters; needed with --action declare',
  window: 'Window duration with s, m, h, d or w suffix, at most 366 days; needed with --action declare',
  'resets-at': 'ISO reset timestamp with time zone; needed with --action declare',
  used: 'Caller-measured cumulative usage in the declared unit; needed with --action observe',
  source: 'Public source label for the observation, 1 to 80 characters; needed with --action observe',
  at: 'ISO observation time, defaults to now',
  band: 'Repeatable strict threshold, such as forecast<88=3; at most 32 of them; needed with --action policy',
  else: 'Allowed lanes when no band matches or forecast is unknown, a nonnegative integer, default 0',
  forecast: 'Projection for admission: recent, window or max (default max)',
  ttl: 'Seconds to hold the reservation, 1 to 86400, default 300; needed with --action reserve or renew',
  skills: 'Comma-separated skill names, at most 64, that an assignee must have; default work without skills',
  'max-wait': 'Seconds an item may wait before it is promoted, 1 to 31536000, default 86400',
  'token-budget': 'Maximum estimated tokens in JSON and TOON, 1 to 8192, default 1600',
  continuation: 'Read the current fenced continuation packet. Add --to to transfer it.',
  base: 'Branch that lanes start from and land into, default main',
  root: 'Folder for Git worktree lanes relative to the project, default ../.pm-swarm',
  'branch-prefix': 'Prefix of lane branch names, default swarm/',
  strict: 'Refuse to start when the lane overlaps an active lane or its base moved',
  'git-fence': 'Fence fresh Git lanes. Use --no-git-fence to disable this preference. Shared and capacity-bound lanes and items that already carry a fence stay fenced.',
  watch: 'Refresh the status until you interrupt it; needed with --interval',
  interval: 'Seconds between refreshes, 2 to 86400, default 2; needed with --watch',
  files: 'Comma-separated project-relative paths to link; needed without Git',
  'stale-after': 'Seconds since the last heartbeat after which a claim counts as stale',
  'resume-digest': 'Return budgeted resume context for each committed transfer to --to; needed with --to on an applied reclaim',
  execute: 'Test and merge the lanes locally instead of simulating the landing order',
  'progress-orchestrator': 'Agent that may accept plan steps; without it acceptance is refused',
  'operation-id': 'Your name for this settings change; the same name with the same input is applied once',
} as const;
/** What an option means in the commands where it differs from the common text. */
const BY_COMMAND: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  deadlocks: {
    action: 'detect, inspect or request; default inspect with an id, otherwise detect',
    resources: 'Comma-separated ids of the resources that the anchor waits for; needed with --action request',
    revision: 'Complete revision of the anchor resource from your last inspection; needed with --action request',
    limit: 'Most cycles to report, 1 to 50',
    apply: 'Record the wait declaration at --revision instead of previewing it; needed with --action request',
  },
  progress: {
    revision: 'Revision from your last read of the plan; a newer one refuses the witness or the page',
    limit: 'Most step rows of a page, 1 to 100, default 20',
    apply: 'Append the witness to the plan instead of previewing it; needed with --stage',
  },
  interrupt: { reason: 'Stop reason: capacity_exhausted', capacity: 'Single capacity name bound to the lane' },
  capacity: {
    action: 'Capacity action: declare, observe, policy or status',
    limit: 'Positive capacity limit in the declared unit; needed with --action declare',
  },
  resource: {
    action: 'status, reserve, renew, release or publish; default status',
    token: 'Decimal token from the reservation; needed with --action renew, release or publish',
    note: 'Public note of at most 4096 characters; needed with --action publish',
  },
  plan: {
    parent: 'Id of the item whose direct children are partitioned',
    limit: 'Most lanes in one wave, 1 to 8, default the saved swarm lane_limit',
    full: 'Include the complete item list and read receipts instead of the compact view',
  },
  schedule: {
    parent: 'Id of the item whose direct children are scheduled',
    limit: 'Most items to select, 1 to 100, default 20',
    'dry-run': 'Preview the selection and claim nothing',
    capacity: 'Primary capacity and optional comma-separated retry order',
  },
  brief: {
    capacity: 'Primary capacity and optional comma-separated retry order with --continuation --to',
    to: 'Receiver of the continuation fence; needed with --continuation',
  },
  next: { parent: 'Id of the item whose children are searched for ready work', 'dry-run': 'Preview the selected item and claim nothing', capacity: 'Primary capacity and optional comma-separated retry order' },
  start: { capacity: 'Primary capacity and optional comma-separated retry order' },
  status: { full: 'Include every SHA, tree and changed path of each lane' },
  sync: {
    'dry-run': 'Always preview the file links, even with --apply',
    apply: 'Record the file links instead of previewing them',
    token: 'Decimal token from your last successful claim; needed with --apply for a fenced item',
  },
  reclaim: {
    parent: 'Id of the item whose direct children are scanned for stale claims',
    to: 'Destination for recovered claims; without it they return to the open pool',
    'dry-run': 'Preview the stale claims and change nothing',
  },
  handoff: {
    to: 'Agent who receives the claim; must differ from --agent',
    note: 'Context for the receiver, 1 to 4096 characters',
    token: 'Decimal token from your last successful claim; without it only your own unfenced claim moves',
  },
  close: {
    note: 'Why the item is finished, 1 to 4096 characters',
    token: 'Decimal token from your last successful claim; without it only your own unfenced claim closes',
  },
  land: { full: 'Kept for older callers; pm swarm land ignores it' },
  reap: { 'dry-run': 'List the lanes to remove and remove nothing' },
  settings: { limit: 'Most lanes that may run in parallel, 1 to 8, default 4', apply: 'Store the settings instead of previewing them' },
  heartbeat: { token: 'Decimal token from your last successful claim; verifies that the claim is still yours' },
};
/** What each argument means, by command. */
const ARGUMENTS: Readonly<Record<string, string>> = {
  deadlocks: 'Id of a reserved resource to inspect; without it, deadlocks are detected',
  progress: 'Id of the plan',
  interrupt: 'Id of the item whose lane is interrupted',
  capacity: 'Name of the capacity, up to 40 letters, digits and hyphens, starting with a letter',
  resource: 'Id of the resource item',
  brief: 'Id of the item whose assignment or continuation is read',
  sync: 'Id of the item whose changed files are linked',
  handoff: 'Id of the item to hand off',
  close: 'Id of the item to close',
  start: 'Id of the item to claim',
  heartbeat: 'Id of an item whose held claim is verified; without it only the liveness of the agent is renewed',
};
/** The options without which a command always refuses; pm then refuses a call that lacks them. */
const NEEDED: Readonly<Record<string, readonly string[]>> = {
  interrupt: ['reason', 'capacity', 'token'], handoff: ['to', 'note'], close: ['note'], reclaim: ['stale-after'],
};
/** Explain one option of one command once. */
function flagDescription(command: string, flag: string): string { return BY_COMMAND[command]?.[flag] ?? OPTIONS[flag as keyof typeof OPTIONS]; }
const SWITCHES = ['dry-run', 'apply', 'execute', 'full', 'strict', 'watch', 'clear', 'continuation', 'resume-digest', 'git-fence'] as const;

/** Register portable fields and command metadata for host TOON/JSON rendering. */
export function register(api: ExtensionApi): void {
  api.hooks.beforeMutation(guardItemDocument);
  api.hooks.onWrite(recordItemCommit);
  api.hooks.onRead(recordActiveExtensionRead);
  for (const format of ['toon', 'json'] as const) api.registerRenderer(format, context => {
    const result = safeRendererResult(context.result);
    if ('swarm_watch_complete' in (result as object) && (result as { swarm_watch_complete?: boolean }).swarm_watch_complete === true) return '';
    return format === 'json' ? JSON.stringify(result) : encodeToon(result);
  }, {
    commands: swarmCommandNames.map(name => `swarm ${name}`),
    resultDiscriminator: result => {
      try {
        // The selected renderer checks the exact result before encoding it.
        if (typeof result === 'object' && result !== null && !Array.isArray(result) && Object.keys(result).some(key => ['id', 'swarm', 'mode', 'suggested_start_set', 'lanes', 'selected', 'order', 'removed', 'dry_run', 'resource', 'capacity', 'cycles', 'revision', 'branch', 'heartbeat', 'swarm_watch_complete'].includes(key)) && (!('swarm_watch_complete' in result) || result.swarm_watch_complete === true)) return true;
        // Catch private fields even in an unrecognized result before native fallback.
        assertReceiptSafe(result);
        return false;
      } catch { return true; }
    },
  });
  api.registerItemFields([CAPACITY_FIELD, LANE_CAPACITY_FIELD, INTERRUPTION_FIELD, RESOURCE_REQUEST_FIELD, 'swarm_branch', 'swarm_base', 'swarm_base_ref', 'swarm_token', 'swarm_claimed_at', 'swarm_handoff', 'swarm_close_transaction', 'swarm_close_intent', 'swarm_resource_expires_at', 'swarm_preferred_agent', 'swarm_handoff_cost'].map(name => ({ name, type: 'string', optional: true })));

  for (const [name, definition] of Object.entries(swarmCommandDefinitions)) {
    const needed = NEEDED[name] ?? [];
    const flags: FlagDefinition[] = definition.flags.map(flag => ({ long: `--${flag}`, description: flagDescription(name, flag), ...(flag === 'band' ? { repeatable: true } : {}), ...(SWITCHES.includes(flag as typeof SWITCHES[number]) ? { value_type: 'boolean' as const } : { value_name: 'value', value_type: 'string' as const }), ...(needed.includes(flag) ? { required: true } : {}) }));
    const argument = definition.id || name === 'heartbeat' || name === 'deadlocks' ? [{ name: name === 'capacity' ? 'name' : 'id', required: definition.id, description: ARGUMENTS[name]! }] : [];
    api.registerCommand(defineCommand({ name: `swarm ${name}`, description: definition.description, intent: 'Project management = context management: coordinate parallel agents on a shared tracker, with optional Git lanes', arguments: argument, flags, examples: capacityExamples[name] ?? [`pm swarm ${name}${definition.id ? ' task-id' : ''} --json`], run: ctx => runCommand(name, ctx) }));
  }
}
