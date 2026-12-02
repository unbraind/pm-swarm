# Durable native close

`swarm close` resolves short and full IDs through the bound native `get()` before
selecting history, including service-capable layouts. It captures history before
reading the complete decision document and checks that same head under the
native item writer lock. Legitimate handoff/reclaim receipts select the current
owner and generation; stale tokens, bodies and peer ABA histories still refuse.
Lifecycle storage uses the SDK live type registry, including types and folders
registered by active extensions. Unregistered storage folders are never guessed.
A pending or malformed close intent refuses handoff, reclaim and new claims with
`swarm_close_transfer_refused`. Retry the exact original request to reconcile a
valid pending intent. A malformed intent requires explicit inspection of native
history and the registered field before transfer; retrying the original request
cannot reconcile it. A committed receipt stays transferable because a newer
fencing generation retires it at fresh admission.

The close protocol and transition table are specified in
[ARCHITECTURE](../ARCHITECTURE.md). The primary item's registered
`swarm_close_intent` holds the immutable plan, unique compensation identity and
monotonic progress. All persistence uses the bound SDK; native files and parent
directories are synced before the next recovery step on POSIX; Windows file-flush
and power-loss limits are documented in ARCHITECTURE. No package side journal
or independently edited SDK transaction journal exists.

Fresh close delegates lifecycle policy to native core. It preserves Plan policy,
blocker-field removal, dependent unblocking and native warnings. Actual native
read-back defines successors; swarm does not predict native documents. Both the
full current document and proposed complete document pass privacy admission.

After waiting for the operation lease, close captures a new native snapshot and
repeats the same request admission and receipt checks. A peer completion replays
its committed result; completed compensation replays its restore receipt. Changed
request identity or fencing generations refuse before any new close or restore.

Retry with the original author, token and note. Pending recovery is selected
before terminal status and current ownership checks because native close may
already have removed the assignee. A committed result replays its saved warning
receipt without waiting for an operation pin. Dependent histories are checked only
through the signed completion heads (or admitted pre-heads for unchanged members);
later claims, progress and completion by their owners preserve that receipt. The
primary still has to match its live native history and the result signature must
verify. Replay completes any lost native proof-cache
retirement first. The fresh invocation's final guarded native update
clears handoff/claim metadata and advances a fenced generation once; legacy
null-token completion preserves the prior token. The intent retains
the original request token for replay. An interrupted forward call compensates dependents before the primary,
then returns `swarm_close_compensated`. The SDK-normalized pre-close document,
including native timestamps, is restored with append-only compensation history.
The coordinator records a separate SHA-256 digest of each admitted file and
rechecks it under the first native writer lock. Restore still uses the host's
historical document serializer. CRLF, a UTF-8 BOM, alternate file formats and
trailing whitespace may therefore change on restore. For each restored ID,
`file_bytes` compares the read taken after the final storage barriers with the
admitted digest. Recovery rechecks the normalized document and native history
head before crediting that member. Values are `exact`, `different` or
`unverified` when the plan lacks a byte digest.
Recovering the original spelling requires a copy of the original representation.
Host support is tracked in [pm-cli#1800](https://github.com/unbraind/pm-cli/issues/1800).
Genuine content changes still refuse. Existing v3 raw-digest plans remain readable;
their authoritative normalized identity comes from certified admission history.

Compensation first rediscovers the native intent and checks the primary's exact
history head before writing. Rediscovery must match every immutable plan field,
using the same identity check as native history inspection. A committed receipt returns `swarm_partial_commit`
when its response or durability confirmation is lost; retry the original request
to replay it. An unavailable inspection never authorizes rollback or replacement
of a committed receipt. When native intent cannot be read, recovery preserves all
members and reports pending inspection through `swarm_compensation_partial`.

If publishing or flushing the initial intent loses its acknowledgment, close
reconciles that intent under its current operation lease. Close checks the
admitted history prefix and current item before returning the original failure.
Missing or truncated history and an intent visible only on the item leave the
planned members pending until their native history is available.

On retry, a visible compensation checkpoint can still be awaiting its durability
barrier. Recovery flushes the primary item, its history and their supported parent
directories before retiring proofs or advancing to another member. If a flush
fails, the original request can be retried without losing the checkpoint.

A restored member's exact native operation receipt survives SIGKILL before the
next progress write. Recovery skips that certified restore, records its missing
progress and continues. The primary restores last; its native history retains
the plan even after restoring away the intent field. Retrying completed
compensation produces no duplicate history. A newer claim generation can start
a fresh close after the prior primary restore is verified.

`swarm_compensation_partial` includes restored and pending IDs and the byte
comparison for each restored member. Recovery confirms storage barriers before
crediting a restore. A later primary edit can leave that primary pending while
its frozen history still identifies dependents already restored by this close.
The CLI passes these fields to the host's structured error renderer. For a large
domain that exceeds the host's diagnostic budget, use the SDK receipt for the
complete member lists. A peer edit or ABA stops recovery before overwriting the peer. Storage failures retain pending
intent for another retry. The final blocker restore holds native locks on already
restored dependents while validating the domain. Legacy markers, unowned native
closes, malformed intents and mismatched recovery requests still require explicit
inspection with `swarm_close_recovery_unsupported`.

Native episodes are attribution, not ownership proof. The admission hook signs
each exact SDK proposal under its native writer lock and persists the signed
receipt through audited `swarm.close_proofs` workspace settings before the item
commit. Only the public key is retained in the intent; the private key exists
only during fresh forward execution. Before compensation, all signed receipts
are frozen into native item history and their workspace cache is retired. Recovery verifies native stream prefixes,
operation kind, immutable record hashes, exact restore target and progress order.
The original fresh invocation separately signs the complete final result and its
warnings; copying a `committed` phase cannot certify a partial native prefix.
A peer-supplied public key proves consistency only: committed replay requires
a matching native primary close entry after the intent. Related forward updates
cannot authorize compensation without that independent native origin.
Cleanup attempts every held native lease even when another release rejects.
An unrelated same-author close and later writes copying messages or identities
cannot be adopted. A lost warning/result receipt is never manufactured.

Tests cover every diagnostic forward/reverse boundary with one to three native
dependents, ordinary failures, real-process SIGKILL, lost progress writes, peer
writes after decision reads, copied identities, current transfer workflows,
non-Git trackers, canonical short IDs and packed npm/Bun consumers. Revert proofs
and exact gate results are recorded in the linked pm items and PR.
