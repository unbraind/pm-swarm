import { createMutationGuardSdk, discoverExtensions, getActiveExtensionRegistrations, isReadOutputBudgetExceeded, readSettings, resolveItemTypeRegistry, runWithActiveExtensions } from '@unbrained/pm-cli/sdk';
import type { GetResult, PmClient, PmReadOutputBudgetExceeded } from '@unbrained/pm-cli/sdk';
import { retainFailureCause } from './failure-cause.ts';
import { readNativeHistory } from './native-history.ts';
import type { NativeHistory } from './native-history.ts';
import type { ItemHistoryHead } from './settings.ts';
import { SettingsRefusal, assertItemHistoryHead, assertSdkInstance, readItemHistoryHead, requireActiveExtensionRead } from './settings.ts';

/** Internal decisions must compare complete values rather than agent-facing budget projections. */
const COMPLETE_READ_OUTPUT = { outputBudget: 'unbounded', outputLimit: 'unbounded' } as const;
/** Every mutation snapshot includes the entire SDK document and body. */
const FULL_ITEM_READ = { depth: 'full', ...COMPLETE_READ_OUTPUT } as const;
/** Reject the SDK's budget-refusal envelope instead of treating it as a partial item snapshot. */
export function requireItemRead(value: GetResult | PmReadOutputBudgetExceeded): GetResult {
  if (isReadOutputBudgetExceeded(value)) throw new SettingsRefusal('swarm_input_invalid', 'The host refused the complete item read; remove read limits or adjust its read policy before retrying this mutation.');
  return value;
}
/** Read complete internal values through the caller's exact host client; only explicit ownership queries project fields. */
export async function readItem(client: Pick<PmClient, 'get'>, id: string, fields?: string): Promise<GetResult> {
  return requireItemRead(await client.get(id, fields === undefined ? FULL_ITEM_READ : { fields, ...COMPLETE_READ_OUTPUT }));
}

/** Resolve the native type registry inside the requested workspace's live extension scope. */
export async function liveItemTypes(pmRoot: string, cwd: string, settings: Awaited<ReturnType<typeof readSettings>>) {
  const active = getActiveExtensionRegistrations();
  // Native writer hooks already hold the host scope; reactivation would nest another SDK invocation.
  if (active !== null) return resolveItemTypeRegistry(settings, active);
  return runWithActiveExtensions({ cwd, path: pmRoot }, async () => resolveItemTypeRegistry(settings, getActiveExtensionRegistrations()));
}

/** An undeclared or service-capable extension keeps reads under the bound host. */
async function hasReadServices(pmRoot: string, cwd: string, settings: Awaited<ReturnType<typeof readSettings>>): Promise<boolean> {
  const discovered = await discoverExtensions({ pmRoot, cwd, settings });
  return discovered.effective.some(extension => extension.capabilities === undefined || extension.capabilities.length === 0 || extension.capabilities.includes('services'));
}
/** Build a write-free guard only when current reads still belong to the native tracker. */
async function localGuard(pmRoot: string, cwd: string) {
  const settings = await readSettings(pmRoot);
  if (await hasReadServices(pmRoot, cwd, settings)) return null;
  return createMutationGuardSdk({ pmRoot, settings, typeToFolder: (await liveItemTypes(pmRoot, cwd, settings)).type_to_folder });
}
/** Inspect local metadata without client usage receipts; providers always retain their bound client. */
export async function inspectItem(pmRoot: string, cwd: string, id: string) { return (await localGuard(pmRoot, cwd))?.get(id) ?? null; }
/** Preflight receiver metadata through the SDK guard; this is never a selection or provider fallback. */
export async function inspectItems(pmRoot: string, cwd: string) { return runWithActiveExtensions({ cwd, path: pmRoot }, async () => (await localGuard(pmRoot, cwd))?.list() ?? null); }

/** Reconstruct an exact SDK history version, including a stable latest head without timestamp guessing. */
export async function historySnapshot(pmRoot: string, id: string, version?: number, captured?: NativeHistory) {
  try {
    const history = captured ?? await readNativeHistory(pmRoot, id);
    const target = version === undefined ? history.entries.at(-1)?.ts : String(version);
    if (target === undefined) throw new Error('Empty history');
    const view = await history.at(target);
    if (view.as_of_version === null || version === undefined && view.target.historyIndex !== history.entries.length - 1) throw new Error('Unstable history version');
    if (captured === undefined) await history.assertUnchanged();
    return { ...view, version: view.as_of_version, historyHead: history.head(view.target.historyIndex + 1) };
  } catch (failure) { throw retainFailureCause(new SettingsRefusal('swarm_document_changed', 'The item history could not be verified; preserve its document and inspect its native history before retrying.', 'document'), failure); }
}

/** Pair the decision document with a native head captured before its read; never refresh a stale baseline. */
export async function mutationSnapshot<Item extends Record<string, unknown>>(pmRoot: string, id: string, read: () => Promise<Item>) {
  assertSdkInstance();
  const historyHead = await readItemHistoryHead(pmRoot, id);
  const item = await read();
  assertSdkInstance();
  await assertItemHistoryHead(pmRoot, String(item.id), historyHead);
  // Public SDK history versions are one-based stream positions; no reconstruction is required for forward admission.
  return { item, historyHead, version: historyHead.length };
}

/** Pair a native decision with captured history without a second stream read before the writer CAS. */
export async function projectedMutationSnapshot<Item extends Record<string, unknown>>(pmRoot: string, id: string, read: () => Promise<Item>) {
  assertSdkInstance();
  /** Preserve the continuation refusal without disclosing any local storage coordinates. */
  const refusal = () => new SettingsRefusal('swarm_superseded', 'Native history advanced or could not be verified while preparing the continuation. Refresh its history and retry.', 'history');
  const history = await readNativeHistory(pmRoot, id).catch(failure => { throw retainFailureCause(refusal(), failure); });
  const item = await read();
  assertSdkInstance();
  if (item.id !== id) throw refusal();
  await history.assertUnchanged().catch(failure => { throw retainFailureCause(refusal(), failure); });
  return { item, history };
}

/** Resolve immutable native identity from the first version without current-read usage bookkeeping. */
export async function readItemIdentity(client: Pick<PmClient, 'get'>, id: string): Promise<GetResult> {
  return requireActiveExtensionRead(async () => requireItemRead(await client.get(id, { fields: 'id', at: '1', ...COMPLETE_READ_OUTPUT })));
}

/** Resolve an alias through the bound host without reading history merely to obtain the id. */
export async function nativeHistoryIdentity(pmRoot: string, cwd: string, client: Pick<PmClient, 'get' | 'readItemRevision'>, id: string) {
  if (typeof client.readItemRevision === 'function' && !await hasReadServices(pmRoot, cwd, await readSettings(pmRoot))) {
    try {
      const { id: canonicalId } = await requireActiveExtensionRead(() => client.readItemRevision(id));
      return { canonicalId, needsInitialVersion: true };
    } catch { /* Keep the established bound historical path for unavailable native identity reads. */ }
  }
  return { canonicalId: String((await readItemIdentity(client, id)).item.id), needsInitialVersion: false };
}

/** Retain the bound identity read's original first-version proof using the captured bytes. */
export async function nativeHistoryForClient(pmRoot: string, cwd: string, client: Pick<PmClient, 'get' | 'readItemRevision'>, id: string) {
  const { canonicalId, needsInitialVersion } = await nativeHistoryIdentity(pmRoot, cwd, client, id);
  const history = await readNativeHistory(pmRoot, canonicalId);
  if (needsInitialVersion) await history.at('1');
  return { canonicalId, history, nativeIdentity: needsInitialVersion };
}

/** Avoid the bound get's derived claim-state history read when the bound identity proved native storage. */
export async function readRecoveryDocument(pmRoot: string, cwd: string, client: Pick<PmClient, 'get'>, id: string, nativeIdentity: boolean): Promise<GetResult['item']> {
  const local = nativeIdentity ? await inspectItem(pmRoot, cwd, id) : null;
  return local === null ? (await readItem(client, id)).item : { ...local.item, body: local.body };
}

/** Resolve aliases through the bound native client before choosing any history stream. */
export async function clientMutationSnapshot(pmRoot: string, client: Pick<PmClient, 'get'>, id: string, read?: (canonicalId: string) => Promise<GetResult['item']>): Promise<{ item: GetResult['item']; historyHead: ItemHistoryHead; version: number }> {
  assertSdkInstance();
  const identity = (await readItemIdentity(client, id)).item;
  const canonicalId = String(identity.id);
  return mutationSnapshot(pmRoot, canonicalId, () => read === undefined ? readItem(client, canonicalId).then(view => view.item) : read(canonicalId));
}
