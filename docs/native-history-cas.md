# Native history fencing

Every item mutation captures the native SDK history head before reading its
complete decision document. The guard compares that monotonic length and prefix
hash again inside the same native writer lock that performs the mutation.
Document equality or a `swarm_token` alone cannot detect release/claim/restore
ABA: a peer can recreate the same bytes and token while history still advances.
A changed head produces `swarm_superseded` and preserves the peer's claim.

Ordinary mutations resolve IDs through the exact host-bound native `get()` before
selecting a history stream, including short IDs and service-capable contexts.
Identity-only resolution uses the SDK mutation-free first-version identity
projection, separate from the authoritative decision read after the baseline.
No mutation refreshes its baseline after reading a decision document.

| Mutation | Guard |
| --- | --- |
| Shared and Git start, sync, handoff | Native canonical identity, head-before-document snapshot and locked full-document admission |
| Continuation transfer | One native history projection for preflight, a fresh one under the swarm lease, and the same locked native writer guard |
| Resource reserve, renew, publish, release | Same canonical snapshot and native writer guard |
| Plan witness | Bound native identity plus the same admission; revision conflicts re-evaluate from a fresh decision |
| Acquired-claim release | Exact native acquisition version, observed own successors and current history head |
| Git cleanup | The native item lock spans the head check and branch/worktree deletion |
| Fresh close | Durable native-field intent, primary and related-item admission, and history-certified compensation |

For continuation on a native tracker, each preparation reads the stream once.
It captures the file revision before reading the history and checks it after
reading the decision document. Inside the lease, the bound SDK confirms the
canonical ID and complete document hash without requesting derived claim state.
Claim and activity selectors use the same captured entries. The SDK verifies the
longest selected prefix before reconstructing the selected snapshots, with exact
point-in-time checks for bridged or unusual histories. The separate native writer
lock still compares the admitted stream length and hash against a fresh read.
Service-capable contexts and SDKs without a bound revision read retain the
existing bound snapshot path.

Cleanup may advance only through successors this invocation observed from native
commit hooks. Unobserved history, copied messages or restored preimages never
prove ownership. Every deletion or release checks the exact fencing generation and
its native history while retaining the lock until the operation finishes. Private
or unreadable foreign records remain preserved with a reason.

All native receipt comparisons use the SDK `stableValueEquals` admission helper;
complete document fingerprints normalize read projections on both sides. Private
content is validated on the complete resulting document and history payload before
writes and before shared rendering. Operator tracker coordinates remain inputs.

The source inventory in `test/privacy-sinks.test.ts` enumerates every SDK/backend
writer and checks shared admission and native history preconditions. New writers
must join that inventory. [Native close](native-close.md) explains the native-field
intent, certified compensation receipts and peer-preserving recovery state machine.

Tests use real native SDK operations in one non-Git tracker. They inject peer
release/claim/restore sequences at admission boundaries, preserve byte-identical
peer state, verify the SDK lock excludes independent cleanup writers, and cover
native close separately from the retired recovery prototype. Installed SDK-copy,
privacy refusal/allow and packed npm/Bun acceptance remain part of the release
gates. Exact current counts and behavioral revert proofs live in `pm-swarm-y972`.
