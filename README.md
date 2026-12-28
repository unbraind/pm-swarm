# pm-swarm

Coordinate dozens of agents on one pm tracker, with renewed heartbeats, fenced ownership, dead-agent recovery and context handoff. pm-swarm uses SDK readiness, dependencies and declared file footprints to choose parallel work and show overlaps. Agents can share a plain directory and the same tracker. Git worktree lanes add optional branch isolation and merge prediction when the workspace is a Git worktree. It never pushes.

Install with PM CLI/SDK 2026.10.23 or later (Node 22.18 or later). Git lanes additionally require Git with `merge-tree --write-tree`. Automated GitHub releases require the repository variable `PM_RELEASE_APPROVED=true`. Install the published package:

```sh
pm install pm-swarm --project
npm install pm-swarm @unbrained/pm-cli
bun add pm-swarm @unbrained/pm-cli
npx pm install pm-swarm --project
bunx --bun pm install pm-swarm --project
```

For local review, build and pack this checkout, then `pm install ./pm-swarm-2026.10.15.tgz --project` in a scratch pm project, with or without Git. npm and Bun dependencies alone do not activate project extensions; use `pm install` to register it.

| Command | Example | Behavior |
| --- | --- | --- |
| plan | `pm swarm plan --parent project-id --limit 3` | Certified full corpus, SDK readiness and claim view, safe parallel waves |
| next | `pm swarm next --agent worker --parent project-id` | Pick the best safe ready item and claim its lane; `--dry-run` previews the choice and makes no changes |
| start | `pm swarm start task-id --agent worker --base main --root ../lanes` | Claim a shared lane; in Git, also create a worktree and branch; warn on overlaps, or refuse with `--strict` |
| status | `pm swarm status` | Assigned lanes, declared overlaps and lanes without linked files, without Git; in Git, conflicting pairs and clean pair count; `--full` includes every SHA/tree; active branches, ahead/behind current target, changed files, drift, pair and base-tip predictions |
| status --watch | `pm swarm status --watch --interval 2 --json` | Stream lane and conflict changes as JSON lines (TOON blocks by default); stop with Ctrl-C |
| sync | `pm swarm sync task-id --files src/a.ts,src/b.ts --dry-run` | Preview explicit changed-file links, or derive them from Git; `--apply` writes through the SDK |
| heartbeat | `pm swarm heartbeat --agent worker` | Renew agent liveness; optional item ID plus `--token` verifies a held generation |
| reclaim | `pm swarm reclaim --stale-after 120 --to recovery-worker` | Atomically return stale claims to the open pool (omit `--to`) or transfer them with recovery evidence |
| brief | `pm swarm brief task-id --agent worker --token 1 --token-budget 512` | Read one fenced assignment with budget and privacy omissions |
| handoff | `pm swarm handoff task-id --agent worker --token 1 --to reviewer --note "Tests linked; review parser"` | Atomically transfer ownership and compact context; shared-tracker receiver obtains it from `next` |
| close | `pm swarm close task-id --agent worker --token 1 --note "Tests pass"` | Fenced native close with durable crash compensation |
| progress | `pm swarm progress PLAN_ID --orchestrator coordinator` | Read revision-bound claimed, produced, reviewed and accepted Plan evidence; explicit witness writes use `--apply` |
| resource | `pm swarm resource resource-id --action reserve --ttl 300 --agent worker` | Exclusive non-file resource lease; status, renew, publish and release share the same tracker fence |
| land | `pm swarm land` | Search real sequential merges; `--execute` runs linked tests and merges locally |
| reap | `pm swarm reap --dry-run` | Preview terminal claim release; in Git, also remove merged terminal lanes |
| settings | `pm swarm settings --base main --root ../lanes --branch-prefix swarm/ --limit 4 --apply` | Preview or apply the `swarm` settings section through the SDK |

## Settings and compact output

The `swarm` section in the SDK-owned settings document has these defaults:

| Setting | CLI flag | Default |
| --- | --- | --- |
| `base` | `--base` | `main` |
| `root` | `--root` | `../.pm-swarm` |
| `branch_prefix` | `--branch-prefix` | `swarm/` |
| `lane_limit` | `--limit` | `4` (integer 1–8) |
| `progress_orchestrator` | `--progress-orchestrator` | unset |

Flags override individual configured values. Preview is the default; `--apply`
writes through the host's audited settings transaction. The freshly locked
section is patched so competing updates and foreign settings survive. Stored
roots must be relative. Invalid values return `swarm_settings_invalid` with a
remedy and exit 2. Example:

```sh
pm swarm settings --root ../lanes --branch-prefix work/ --limit 2
pm swarm settings --root ../lanes --branch-prefix work/ --limit 2 --apply --operation-id configure-lanes-v1
pm swarm settings --json
pm swarm plan --limit 1
```

For embedded hosts, `settings`, `resolveSwarmSettings`, `swarmSettingsSection`,
`updateSettings` and `SettingsRefusal` expose the same typed surface. Pass the
injected host SDK into `updateSettings`; reuse `operationId` only to retry the
same intent. `start --base/--root/--branch-prefix` override Git lane settings
for that invocation. `plan --limit` overrides planning capacity.

The pinned SDK has no extension settings-section registration API and its
normalized reader omits extension-owned sections. The package therefore uses
public SDK file APIs under the audited mutation lock. Native host registration
is tracked separately in [pm-swarm-native-settings](.agents/pm/issues/pm-swarm-native-settings.toon), blocked on pm-cli#1580; see [verification](docs/settings-and-quality-gates.md).

All swarm commands register scoped TOON/JSON host rendering. JSON is compact;
TOON planning omits full read receipts unless `--full` is supplied. Private user-home
paths in nested result values, keys, watch events or errors trigger a typed
`swarm_private_path` refusal. Replace them with project-relative paths. CLI Git
worktree locations are relative to the project root.

All commands use the same receipt projection, including live `schedule`. A
relative top-level `worktree` is an operator filesystem reference; its folder
names are retained even when they resemble home-root text. Notes, nested
context and persisted content keep their privacy checks. The scheduler validates
its complete decision receipt before acquiring a claim or creating a worktree.
Embedded SDK lane methods retain their local filesystem coordinates; call
`admitReceipt(result, workspace)` before sharing them. `projectReceipt` and
`assertReceiptSafe` expose the same separate projection and admission steps.

Failed acquisition cleanup compares the exact `swarm_token` generation at every
native write. `swarm_superseded` means a peer owns a newer or otherwise different
generation: preserve its claim and Git resources, refresh its receipt and retry.
Terminal Git reaping holds the same native item lock and compares its fencing generation before local cleanup.
Git cleanup runs inside the SDK item writer lock without adding an item/history
mutation, and configuration removal compares the exact value atomically.
Cleanup also compares the captured native history length and SDK stream hash
inside that same lock. Release/claim/restore cycles cannot regain an older
acquisition by recreating identical item content or tokens. See
[native-history compare-and-set](docs/native-history-cas.md) and [native close contract](docs/native-close.md) for the recovery
paths, SDK contract and adversarial matrix.

Tracker locations are invocation inputs: absolute and relative `--path`, `PM_PATH`
and cwd discovery work inside home directories and with spaces or Unicode.
These locations stay local; private paths in stored notes, settings or shared
results remain refused. Incoming handoff context is checked before `next` or
`schedule` acquires a lease, caches a token or renews the agent heartbeat, then
checked again against the decision made inside the lease.

Private input is checked before any swarm dispatch or writer lease, including
notes, flags, settings and SDK mutation arguments. The pinned SDK privacy scanner
runs first; whole-text canonicalization also detects embedded and encoded private home paths.
Ordinary prose, remote URLs and non-home absolute paths remain allowed.
Relative paths, framework route folders and HTTP(S) URLs remain supported.
The guard searches substrings without whitespace tokenization or URL exemptions.
Relative framework routes keep their original punctuation.
Path runs retain punctuation until POSIX and Windows normalization resolves dot
segments. The full literal run ends only at whitespace or NUL; additional
presentation-aware views never discard that run.
Every item writer admits its complete resulting document under the native SDK
lock and compares the current document with its checked snapshot. Refresh and
retry `swarm_document_changed`. Host commands reuse their injected client, and
package copies share request scope. A second SDK module identity produces
`swarm_sdk_mismatch`: share the host SDK installation and restart after removing
the nested dependency. Full internal reads retain large bodies and annotations.
Close resolves IDs through native `get()` before history selection and delegates
one fenced native close with full-document and native-history admission. Before
calling core, it persists a `swarm_close_intent` field containing a unique recovery
identity and immutable member restore targets. Core still owns dependent
unblocking, Plan policy, blocker-field removal and warning tokens.

Retry a valid pending intent with its original author, note and token.
A malformed intent requires explicit inspection of native history and the
registered field; retrying the original request cannot reconcile it. A saved
`committed` receipt replays without another item write. An interrupted forward call
compensates its certified native mutations: dependents first, blocker last.
`swarm_close_compensated` means the SDK-normalized pre-close document, including
its timestamps, was restored while all audit history remains. Storage-only CRLF,
BOM and whitespace differences may normalize during native restore. New close
intents record each member’s SHA-256 file digest. The SDK compensation error
and CLI refusal details include `restored`, `pending` and `file_bytes`.
Each restored ID maps to `exact`, `different` or `unverified` (older intent)
based on storage checked after the final flush.
Repeated recovery adds no duplicate restores. A new
claim generation can then begin another completion attempt. Replay requires the
matching native primary close entry as well as signed receipts; a peer-created
key and journal alone cannot certify completion or dependent compensation.
Legacy null-token completion preserves its token. Compensation cleanup attempts
every held native lease even if an earlier release fails.

`swarm_compensation_partial` lists restored and pending members when a peer or
storage failure prevents safe recovery. Preserve the peer's bytes and audit
entries; inspect native history before reconciling. Unowned native closes and
legacy transaction markers still return `swarm_close_recovery_unsupported`.
The intent, progress and native receipts live entirely in registered SDK fields
and append-only native history. See [ARCHITECTURE](ARCHITECTURE.md) and the
[native close protocol](docs/native-close.md) for the state machine and limits.

Coordination leases keep renewing during validation, while persistent principal
liveness is announced after a successful write or completion. Use
`pm swarm heartbeat` separately when a long queue needs background liveness.
Failed Git or shared starts release only their newly acquired claims; Git cleanup
checks the owned branch, worktree and configuration, preserving peer changes.
Cleanup remains active through final receipt admission and heartbeat publication,
and nested locks release before the tracker pin. Refusal tests cover every registered mutator. Cold SDK reads can still create
derived caches; see the documented SDK read-effect limit and the
[per-encoding oracle results and byte-invariance proof](docs/privacy-admission.md).

Mutation payloads pass admission at each SDK write sink,
including derived Git links, freshly locked settings, peer context and linked
evidence. Percent decoding preserves valid Unicode sequences beside malformed
bytes. Configured and resolved HOME/USERPROFILE spellings use the same
canonicalization as candidate text. POSIX and Windows normalization resolve dot
and dot-dot segments with directory-boundary matching. A native SDK transactional
hook validates each complete proposed item document under its writer lock,
including preserved fields, links, comments and body. Typed refusals name the
field to repair. See [privacy admission](docs/privacy-admission.md).

## Install and release approval

For automated releases, the maintainer configures npm trusted publishing for
`release.yml` and sets the repository variable `PM_RELEASE_APPROVED` to `true`.
The daily workflow and manual dispatch both require this variable and `main`.
Publishing uses OIDC with provenance; no stored npm token is needed.

Once published, install the package and compatible pm host, then activate the
extension in an initialized pm project:

```sh
npm install pm-swarm @unbrained/pm-cli
npx --no-install pm package install ./node_modules/pm-swarm

bun add pm-swarm @unbrained/pm-cli
bunx --bun --no-install pm package install ./node_modules/pm-swarm

pm package install npm:pm-swarm
pm swarm --help
```

The package exports its SDK through `main` and `types` and registers commands
with pm. It has no standalone `bin`: use `npx pm` or `bunx --bun pm` through
the installed host. npm/Bun dependency installation alone does not activate it.

## Without git

Resource deadlock detection and request declarations, Plan progress reads and witness declarations, plus resource status, reservation, renewal, publication and release work in plain trackers and never invoke Git, including when Git is absent from PATH. Git worktree planning and branch landing require Git. See the resource example below for an independent resource loop alongside item claims.

The primary agent loop is `next` → heartbeat while working → `sync --files --token` → `close --token`. Run `pm init` in a plain directory and install the extension there. Mode is detected once per invocation; non-Git workspaces return `mode: shared-tracker`. `settings` works without repository detection. The tracker commands do not start Git in this mode, including when Git is absent from PATH.

```sh
pm swarm plan
pm swarm next --agent worker --dry-run
pm swarm next --agent worker --json
# Retain selected and token from this response. The token below is illustrative.
pm swarm heartbeat task-id --agent worker --token 1
# Edit and test in the shared workspace.
pm swarm sync task-id --agent worker --token 1 --files src/a.ts,test/a.test.ts --apply
pm swarm status --watch --interval 2
pm swarm close task-id --agent worker --token 1 --note "Tests pass"
pm swarm reap --agent worker --dry-run
pm swarm reap --agent worker
```

Shared lanes are all items with a nonblank assignee, including items with SDK claims made inside or outside swarm, except items tagged `swarm-resource` or `swarm-capacity`. Assigned-only items also block overlapping selection. `start` records fenced ownership and the linked footprint through the SDK, without branch or base fields. Selection and shared writes enter an ordered request queue and hold a tracker-local operation pin, with a 30-second lease renewed every five seconds during long mutations. Expiry refuses a resumed writer before its next SDK mutation. The pin is never stolen from a live process during an awaited SDK write; a killed process releases it through the next caller's recovery check. Contention retries use jittered backoff, bounded at five minutes, and exhausted contention fails explicitly. A hung but live process blocks other mutations until it finishes or is terminated.

Each shared claim persists a monotonically increasing decimal `swarm_token` and claim timestamp atomically with its assignee. `next` and `start` return `token`; keep that exact string and pass `--token` to shared `sync --apply`, `handoff` and `close`. A stale or missing token is refused with typed `StaleFenceError` / CLI code `swarm_stale_fence` before changing item data. Reusing an author ID after a takeover does not make its old token valid. Embedded `SharedTracker` instances remember the tokens they issue; separate CLI invocations require the explicit token. Legacy claims without a swarm token retain ordinary SDK ownership checks. Plan excludes candidates overlapping active assigned items and places unknown footprints in solitary waves; unknown work is deferred when active lanes prevent a safe planning recommendation. `next` retains its explicit unknown-footprint fallback. Claims made by tools outside swarm do not participate in its multi-item footprint lease; recheck status before editing.

`status` lists nonterminal assigned items with their agent, linked files, claim timestamp and age in seconds. Assignments without valid claim provenance have null age. `overlaps` holds the pairs whose linked files overlap. `unknown_footprints` names each lane without linked files once, because such a lane can overlap every other one; link its files to include it in the comparison. A one-line note explains that Git ahead/behind and merge predictions are unavailable. Watch adds `overlap_detected`, `overlap_changed` and `overlap_resolved` events. Age advancing alone emits no change.

`sync` requires `--files a,b` without Git. Paths must be relative to the project; `--apply` links them through the SDK and `--dry-run` always previews. `reap` releases terminal claims belonging to the invoking principal; it reports foreign terminal claims with guidance to use their `--agent` principal. Active claims are preserved. `land` exits 2 and explains that it merges Git branches; shared-tracker work already lives on the shared tracker. The dedicated `npm run test:scale` proof installs the built package into one non-Git tracker and runs 50 real process agents through next/heartbeat/sync/close loops, kills 13 of 50 mid-run, reclaims their items and checks every write plus full strict health. Git is absent from PATH. See [fenced lease verification](docs/fenced-leases-verification.md) for measured timings. Hosted Postgres/MCP coordination is not certified by that local-process test.

## Exclusive resources

Use one canonical tracker item per physical resource: a test database, port,
dataset, test environment or deployment slot. Provision it once with the
`swarm-resource` tag and distribute its ID to every worker. Different IDs are
different resources even if their titles match. Resource items are excluded from
work selection, item start/sync/close/handoff and stale-agent reclaim. Ordinary
work claims and resource reservations remain independent; acquire the resource
before using it and release it in cleanup. Acquisition is exclusive even for the
same principal; use renew to extend a reservation you already hold.

```sh
pm create --type Task --id test-db --title "Integration test database" --tags swarm-resource
# Use the actual resource ID returned by create, including its project prefix.
pm swarm resource project-test-db --action reserve --agent worker --ttl 300 --json
# Retain the returned token string; this example assumes generation 1.
pm swarm resource project-test-db --action renew --agent worker --token 1 --ttl 600
pm swarm resource project-test-db --action publish --agent worker --token 1 --note "Integration checks passed"
pm swarm resource project-test-db --action release --agent worker --token 1
pm swarm resource project-test-db
```

TTL defaults to 300 seconds and accepts integers from 1 through 86400. Renew
before expiry; an agent heartbeat does not extend a resource reservation. Expired
owners cannot renew, release or publish. A successor reserve increments the
durable decimal `swarm_token`; release also increments it, preventing same-author
ABA. No background reaper is required. Retain resource items and their append-only
histories rather than deleting/recreating them, which would reset their identity.

Every command returns only `id`, `resource`, `token`, `owner`, `expires_at` and
`held`, in native TOON or JSON. Status preserves the recorded expired owner while
reporting `held: false`. Publication appends a note of at most 4096 characters in
one atomic tracker update; it retains the reservation until release or expiry.
`ResourceRefusal` exposes `code` and `remedy`; CLI exit 2 preserves the code and
includes the remedy in its diagnostic. `resource_busy` means wait or ask the owner
to release; `resource_stale_fence` means discard the token/result, reserve and
recompute; `resource_invalid` means inspect the tagged item or fix input;
`resource_backend_refused` means configure a backend with shared fencing.

The built-in `trackerResourceBackend(engine)` reuses #12's local tracker operation
lease, holding its live writer pin through SDK commit and writing assignee,
generation, expiry and publication evidence together. It conservatively refuses
extensions declaring services (or missing/empty capability declarations), since their
storage ownership cannot be established by this adapter. It never switches to
local coordination after a provider refusal. The generic `ResourceBackend`
contract lets a hosted provider supply tracker-wide serialization and atomic
writes without changing the resource model; a provider must implement its lease
and commit guarantees explicitly. Hosted Postgres/MCP providers are not certified
by the filesystem adapter's tests. Direct core writes bypass the swarm protocol;
all cooperating agents must use this resource API. Tokens guard publication to
the tracker, not arbitrary external database/deployment writes: those sinks must
also validate fencing if they allow delayed writes after resource expiry.

For the typed SDK example, see [resource reservations](docs/resource-reservations.md).

## Windowed capacity

Use a named capacity for a provider quota, rate-limit window or shared pool of
runners. A capacity is a native tracker item. Operators supply measurements
with a public source label. Each accepted observation adds a native history
revision. These commands work in Git worktrees and plain trackers.

### Worked example

Replay the Codex readings of 44%, 49%, 55% and 58% at 10:15 and 18:54 UTC
on November 24, 2026, and at 00:25 and 10:24 UTC on November 25. The
seven-day window resets on November 27 at 22:20 UTC. The commands shift those
timestamps together so the replay can run in a scratch tracker. For live
observations, supply ISO timestamps with `Z` or an explicit UTC offset.
Calendar fields must describe a real local date and time. Omit `--at` to record
the current time.

```sh
example_time=$(node -p 'Date.now()')
stamp() {
  node -p 'new Date(Number(process.argv[1]) + Number(process.argv[2]) * 60000).toISOString()' -- "$example_time" "$1"
}
pm swarm capacity codex --action declare --limit 100 --unit percent \
  --window 7d --resets-at "$(stamp 3596)"
pm swarm capacity codex --action policy \
  --band 'forecast<88=3' --band 'forecast<95=2' --band 'forecast<98=1' --else 0 --forecast max
pm swarm capacity codex --action observe --used 44 --source codexbar --at "$(stamp -1449)"
pm swarm capacity codex --action observe --used 49 --source codexbar --at "$(stamp -930)"
pm swarm capacity codex --action observe --used 55 --source codexbar --at "$(stamp -599)"
pm swarm capacity codex --action observe --used 58 --source codexbar --at "$(stamp 0)"
pm swarm capacity codex --json
```

At 10:24 UTC, 64.33% of the weekly window has elapsed. The last two readings
rose by three percentage points in 9h 59m. Extending that rate to reset gives
`forecast_recent` of **76.01%**. Dividing 58% used by the elapsed share at
the latest observation gives `forecast_window` of **90.17%**. The default
`--forecast max` selects 90.17% and admits **two simultaneous lanes** in the
`forecast<95=2` band. Use
`--forecast recent` or `--forecast window` on the policy to select one
projection explicitly. Both projections hold their values between fresh
observations. Status shows both projections, the selected `forecast`, and
the current `elapsed_share`.

Both projections are unknown if either of the two latest observations is
missing or older than 24 hours. A decrease between observations yields a zero
recent burn rate. Band thresholds are exclusive and strictly increasing, in
the declared unit. The first match wins. `--else` applies with no match or an
unknown forecast and defaults to zero. A fresh measurement or selected
forecast at or above the limit blocks admission. After the reset, declare the
next window with its new reset time. If a native edit made the capacity
record terminal, status reports it as undeclared. Run the same
`capacity --action declare` command with a new window to reopen the
record and preserve its native history. Reopening starts with no
observations and a policy that admits zero lanes. Set the policy again
before admitting work. Removing the native capacity tag releases the name.
A later declaration creates its own record and leaves the untagged item alone.

```sh
pm swarm capacity ollama --action declare --limit 100 --unit percent \
  --window 7d --resets-at "$(stamp 3596)"
pm swarm capacity ollama --action policy --else 1
pm swarm next --agent worker --capacity codex,ollama --json
pm swarm start task-id --agent worker --capacity codex --strict --json
```

Admission evaluates the first capacity under the same tracker lease that
grants the claim. Once both Codex lanes are active, another worker using
`--capacity codex,ollama` gets `capacity_lanes_occupied` with
“2 of 2 admitted lanes active,” the reset time and a retry such as
`pm swarm next --agent worker --capacity ollama`. Provider exhaustion returns
`capacity_exhausted`, a selected forecast at or above the limit returns
`capacity_forecast_exceeded`, and a policy admitting zero lanes returns
`capacity_policy_denied`. They also provide a runnable retry for the next
capacity in the list. Retries carry a tracker selector supplied through
`--path` or `PM_PATH` as a path relative to the original working directory.
Run the retry from that directory. Use `next --dry-run` to check admission
without taking a slot. `schedule --capacity` applies the same check with its
skill and priority rules.

When a provider stops a worker, keep the item's claim and mark that window
exhausted. Other workers can reclaim stale claims normally. This lane stays
assigned until the reset or a fenced continuation transfer. A lane whose
holder and token survive the reset counts toward capacity in the new window.
Attaching or resuming a Git lane rechecks its existing capacity when the lane
keeps that binding. Pass the item ID and token from the claim response.
Use a single bound capacity name with `interrupt --capacity`. Next, start,
schedule, and continuation transfers accept retry lists.

```sh
pm swarm interrupt task-id --agent worker --token 1 \
  --reason capacity_exhausted --capacity codex
pm swarm brief task-id --agent worker --token 1 --continuation \
  --to worker-2 --capacity ollama --token-budget 800 --json
pm swarm brief task-id --agent worker-2 --token 2 --continuation --json
```

The continuation records the interruption, acceptance criteria with an
unverified status, linked files, and changes to files, synced paths, comments
and tests in native revision order after the claim. A Git lane also includes
commit IDs and uncommitted paths from its worktree. Git status and live
continuation packets mark a missing, unreadable, or mismatched checkout
unavailable and include `git_worktree_unavailable_reason`. The packet
still includes the branch commits. Large Git evidence is read
as complete records, with the packet budget reporting omitted paths or
commits. The recipient gets a new token. The previous window stays exhausted
until its reset. A continuation from an interrupted lane drops the old capacity
binding when no replacement capacity is supplied. A capacity record retired by
a native edit no longer provides a live binding. A subsequent fenced heartbeat
or admission clears the old binding. An explicit request still requires a
declared capacity. With no `--to`, the current token holder can read the saved
transfer packet again without appending history or renewing liveness.
Before any transfer, this form reads the current claim's continuation. The
packet budget covers both JSON and TOON, with the same privacy checks and
omission receipts as assignment briefs. A saved packet keeps its original
budget by default.

## Budgeted assignment briefs

Use `brief` after a shared-tracker `next`, `schedule`, or `start`. Pass the assigned
item ID and the exact decimal token from the claim receipt. A dispatcher can
retain the selection diagnostics and send the worker just the brief.

```sh
pm swarm next --agent parser-worker --json
# Use the selected item ID and token from the previous response.
pm swarm brief parser-task --agent parser-worker --token 1 --token-budget 512 --json
```

The brief reads the current SDK item and requires its current owner and token.
A brief reflects one observed snapshot and does not renew liveness. Keep using
the regular heartbeat and fenced write commands. An explicit handoff or reclaim
to an agent also issues a token that works with `brief`, including for Git lanes.
A capacity-bound or opt-in fenced Git lane returns a token at acquisition. A Git
lane with only a legacy core claim can obtain a token through a transfer.

The response includes the item ID, owner, token and status. Its work context
prioritizes the title, acceptance criteria, description, declared blocker and
dependencies, file paths, documentation paths, linked test commands or paths,
body and newest comments. Dependency rows carry their ID and kind. The default
budget is 512 estimated tokens and accepts integers from 1 through 8192. One
projection fits both JSON and TOON under the SDK UTF-8 token estimator.

The brief applies the swarm private-path scanner and the SDK secret scanner to
its output fields before packing. A privacy finding in the item ID, claim token
or agent identity refuses the brief. A finding in any other field withholds the
whole field, including all rows if it is a collection. The `omission_receipt`
records that field as `"withheld: privacy"`. The brief ignores tracker fields
outside its projection, such as notes.

For safe fields omitted for budget, the receipt gives the number of omitted
entries, with one entry for an omitted scalar field. An empty map means all
populated work fields fit and passed the privacy scan. Increase the budget to
recover budget omissions, or use `pm get <id> --depth full` to read the
underlying item.

### Measured example

A synthetic shared tracker held 25 tasks. The selected parser task had one
linked file, a description, acceptance criteria and 18 progress comments. The
other tasks included eight overlapping footprints and 16 independent ones. The
table measures emitted bytes with the pm SDK estimator, which rounds UTF-8
byte length divided by four up to the next integer. The commands read the same
assigned item before any handoff. The packed extension and core commands ran
on pm 2026.11.18. The pinned host SDK reproduced the JSON counts.

| Worker context after selection | Estimated JSON tokens | Estimated TOON tokens |
| --- | ---: | ---: |
| `pm context --for orient --token-budget 2000 --no-extension-health` plus `pm get <id> --depth full` | 2,691 | 1,796 |
| The same commands with orient scoped using `--parent <id>` | 2,645 | 1,757 |
| `pm get <id> --depth full` | 1,830 | 1,302 |
| `pm get <id> --fields title,status,description,acceptance_criteria,body,linked,dependencies,comments --output-budget 1024` | 1,004 | 1,016 |
| `pm swarm brief <id> --agent parser-worker --token 1 --token-budget 512` | 479 | 474 |

Against tracker orientation plus the full item, the brief saved 2,212 estimated
JSON tokens (82.2%) or 1,322 TOON tokens (73.6%). Against the field-selected core
read, it saved 525 JSON tokens (52.3%) or 542 TOON tokens (53.3%). It retained the
acceptance criteria, file path and eight recent progress comments. Its omission
receipt reported 11 older comment rows, including the original swarm claim entry.
The field-selected core JSON read refused at a 512-token budget in this fixture.
The common selection step took 772 estimated JSON tokens.

## Heartbeats, takeover and handoff

While editing or running tools outside swarm, run `pm swarm heartbeat --agent worker` regularly. Awaited swarm mutations renew the operation lease and the invoking principal's heartbeat automatically. Synchronous Git subprocesses block those timers; Git mode retains its live process pin across such calls and checks both pin and operation generations before each write, without treating heartbeat age alone as lost ownership. Shared-tracker mode also enforces the heartbeat expiry check. Runtime liveness records stay in the tracker's ignored runtime directory; deleting those records discards recent liveness evidence, so preserve them while agents are active. A new claim or transfer grants a fresh heartbeat interval even if the receiver last ran long ago.

Operation owners and queued requests include a hashed host boot and PID namespace identity. Automatic dead-process recovery uses PID probes only when that locality matches. A missing, different or unverifiable locality is preserved as potentially live, including legacy records, another container's PID namespace and unavailable locality probes. Unverifiable ownership can therefore return `swarm_busy` until its owner finishes or an operator inspects abandoned records. Clear only confirmed abandoned pin/request records in the ignored `runtime/swarm` directory after all writers sharing the tracker are stopped. Automatic recovery is certified for the same Linux host boot and PID namespace; this does not certify cross-host coordination.

`pm swarm reclaim --stale-after 120 --parent project-id --dry-run` previews stale swarm assignments among direct children without writing item history, ownership or heartbeat records. Remove `--dry-run` to apply; omit `--parent` to scan the tracker. The invoking principal's own assignments are preserved in both preview and apply. Only assignments marked by `swarm_token`, `swarm_claimed_at` or `swarm_branch` are eligible, so ordinary human and SDK assignments are preserved. Only the configured open and in-progress statuses can return to the configured open status; blocked, review, draft and other workflow states are preserved and reported in `refused`. Add `--to recovery-worker` to assign them directly. Each item transition bumps the token and appends a comment with the previous owner, last heartbeat, previous token and destination in the same SDK update. Reclaim uses the newest valid claim or heartbeat timestamp. Before transfer it checks a fresh item against the corpus snapshot and re-reads the owner's heartbeat; observed item changes or fresh heartbeats preserve the item. Core SDK writes and agent-wide heartbeats after that final check can still race with recovery; they do not participate in the swarm pin. Terminal reap also revalidates its item snapshot before release or Git cleanup. Items with neither valid timestamp are preserved and reported in `refused` with guidance to repair their liveness evidence. A `swarm_token` that is not a decimal generation is also preserved and reported in `refused`, and reclaim continues with the other items; `start`, `next`, `handoff` and `close` name that item and refuse before writing. Reclaim does not return a Git lane (`swarm_branch` set) to the pool, because Git `next` skips it and Git `start` reports that the lane already exists. Pass `--to` to keep that lane assigned; explicit reassignment preserves `swarm_branch`. Terminal work is left alone. Choose a threshold longer than your external heartbeat interval.

For an applied reclaim with `--to`, add `--resume-digest` to receive the new
token, committed item revision, acceptance criteria, linked artifacts, recent
comments, notes, learnings, test-run summaries and declared blockers. The SDK
form is `shared.reclaim(120, 'receiver', false, undefined, { resumeDigest: true, tokenBudget: 1600 })`.
The digest uses the host's item revision API, available since PM CLI/SDK 2026.11.4.
An older host refuses with `swarm_sdk_mismatch` before any claim moves.
It treats item text and linked commands as untrusted data and measures each
digest against `--token-budget` (1 through 8192, default 1600) in JSON and TOON.

```sh
pm swarm reclaim --stale-after 120 --to receiver --resume-digest --token-budget 1600 --json |
  jq '.recovered[0].resume_digest | {id, agent, token, acceptance_criteria: .context.acceptance_criteria, tests: .context.tests, omitted: .omission_receipt.omitted_field_groups}'
```

```json
{
  "id": "shared-test-parser-1",
  "agent": "receiver",
  "token": "2",
  "acceptance_criteria": "Preserve quoted fields.",
  "tests": [
    { "command": "node --test parser.test.js" }
  ],
  "omitted": [
    { "name": "body", "restore_with": "--fields body" }
  ]
}
```

The receipt names whole withheld fields. `read_omissions` gives the native
`pm get` command for budget omissions at that version. A withheld `blockers`
facet has a live follow-up read because related item statuses can advance.
Privacy omissions have no follow-up command. `resume_digest_error` reports
`budget_too_small`, `superseded` or `unavailable` on the successful recovery row.

`pm swarm handoff task-id --agent worker --token 1 --to reviewer --note "Tests linked; inspect edge cases"` transfers owner, token, note and receiver packet in one item transaction. `pm swarm next --agent reviewer` returns that assigned item before selecting new work, with its new token and `context`: item state, up to 50 linked files, the last three comments (up to 1024 characters each), sender and note. `files_omitted` reports any file truncation. The full item remains available through `pm show`. A returned handoff remains available until finished or handed on. Malformed handoff JSON, null/primitive/array contexts, and missing, non-decimal or mismatched context tokens are refused as `swarm_stale_fence` in both preview and claim modes, without changing item history.

Shared `sync --apply`, `handoff` and `close` consume fencing tokens. Git `sync --apply` checks current ownership under the tracker lease and requires the current `--token` when the item carries one, including when there are no new paths. Core pm commands and external SDK clients do not supply swarm tokens and can bypass this protocol. Agent principals are caller-selected identities.

## Optional Git worktree lanes

Inside a Git worktree, existing lane behavior is retained. Use `next` → work and commit in the printed worktree → `sync --apply` → `status` → `land`. Git-specific settings and flags control this optional isolation layer.

```sh
pm swarm next --agent worker --parent project-id
pm swarm sync task-id --agent worker --apply
pm swarm status --watch --interval 2
pm swarm land --json
pm swarm land --execute
```

Pass `--git-fence` to `next` or `start` to publish a decimal token with the Git lane fields. Fresh Git lanes default to unfenced. Set `swarm.git_fence` with `pm swarm settings --git-fence --apply` to opt in for the workspace. An explicit `--git-fence` or `--no-git-fence` overrides that setting. Capacity-bound lanes still receive tokens. An item that already carries a generation advances it when another agent takes it; without the option, its current holder keeps the token and handoff context it received. The SDK uses `git_fence` in the `Swarm.start` overrides and the fifth `Swarm.next` argument.

```sh
pm swarm start swarm-test-parser-task --agent worker --git-fence --json | jq -c '{id,branch,token}'
```

```json
{"id":"swarm-test-parser-task","branch":"swarm/swarm-test-parser-task","token":"1"}
```

Pass the returned token to `sync --apply`, `handoff`, `close`, item-scoped `heartbeat` and capacity `interrupt`. A failed attachment leaves any unpublished generation available for retry. If publication committed before compensation, compensation retires that generation. Agent-only `heartbeat`, Git `land` and terminal `reap`, and administrative `reclaim` keep their existing contracts without a caller token.

`next` uses the same certified corpus and SDK dependency readiness as `plan`, excluding existing lanes and both own and foreign claims. It selects known footprints that do not intersect any nonterminal lane's declared footprint or actual changed paths, measured with Git from the current target's merge base. Priority sorts ascending (0 first), then creation time ascending (oldest first), then item ID. A lower priority safe item beats a higher priority overlapping item. Output includes the selection reason and skipped candidates with overlapping lane IDs and paths. `--parent` selects direct children. Both modes serialize through the tracker process pin; Git operations acquire the repository lease inside it. Git retains that pin across synchronous subprocesses that can outlast the heartbeat interval; ownership generations remain checked before writes. Git selection also checks assigned items without a local branch, including assigned-only items; the SDK claim is the final ownership check.

Unknown candidate footprints are deferred until no known safe item exists, then started with an explicit warning. An active lane with neither linked nor changed paths cannot establish safety and blocks known candidates conservatively. When no eligible item remains, `selected` is null and no lane is created. `--dry-run` makes no claim, item/history edit, branch, worktree, or local Git configuration change. Normal host SDK read caches may still be refreshed. `next` uses the configured base, root and branch prefix, just as `start` does.

`start` includes `overlap_warnings`, naming each active lane and the candidate and lane paths. The default still starts successfully; `pm swarm start task-id --strict` refuses overlaps before claiming or creating a worktree. These checks prevent obvious overlapping edits; real merge predictions remain available through `status` and `land`.

`status --watch` emits initial lanes/conflicts as additions, then only changes: `lane_added`, `lane_changed`, `lane_removed`, `conflict_predicted`, `conflict_changed`, and `conflict_resolved`. Ahead/behind counts, changed files and footprint drift participate in lane comparisons. Repeated identical polls emit nothing. The default interval is two seconds; smaller positive requests are clamped to two seconds, and values above 86400 seconds or nonfinite/nonpositive values are rejected. `--interval` requires `--watch`. Ctrl-C exits successfully and clears the pending timer. Watch reads local refs without fetching; fetch remote work explicitly when needed. TOON blocks are separated by blank lines; `--json` emits one event per line. Watch uses the host-pinned SDK codec, keeping the package free of runtime dependencies.

Each planning wave contains mutually compatible items. The first wave is the suggested start set. Every incompatible pair carries its separation reasons: equal or containing paths, dependencies, or an unknown footprint. Missing file links always mean `footprint: unknown`, with a solitary wave. Capacity is enforced independently by `--limit`. The SDK excludes blocked work and unfinished containers; only open and unclaimed items start in a plan. `--parent` selects direct children. Readiness is advisory: the SDK claim is the atomic ownership check when starting.

`start` registers `swarm_branch`, `swarm_base` (the original commit SHA), and `swarm_base_ref` (the moving target ref). Defaults are base `main`, worktree root `../.pm-swarm`, branch prefix `swarm/`, lane limit 4. Flags override settings. Planning supports limits 1–8; landing searches up to eight active lanes exhaustively and refuses larger batches explicitly.

Absolute worktree paths live only in repository-local Git config (`swarm.lane.<id>`). Keep private user-home locations out of tracker content. A persisted root setting must be relative; a non-home absolute `start --root` override remains local. CLI worktree locations are project-relative. If the lane root is inside the repository, ignore that directory before landing so the base worktree stays clean. Existing absolute linked paths are rejected so sync cannot persist them. Keep `.agents/pm/extensions/` ignored: the host package installer records local tarball provenance there.

All package Git operations strip inherited Git location variables (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_COMMON_DIR`, `GIT_NAMESPACE`, and `GIT_PREFIX`). The explicit repository directory determines the target, including linked worktrees; hook environment variables cannot redirect operations to a parent or unrelated repository. Other Git configuration and identity variables remain available.

Git simulations use configured repository merge drivers; `missing_merge_drivers` reports missing pm configuration, and unresolved tracker paths remain visible in `tracker_conflicts`. Run predictions only in repositories you trust.

Status compares each lane with its current target tip and each other lane. Each prediction includes `left_id`, `left_branch`, `right_id`, `right_branch`, conflicting files, an explicit `clean` result from Git's exit status, and informational `messages`; the current target is identified as `base`. Conflicts with no individual paths remain visible with their messages. Default output shows conflicting pairs plus `clean_pairs`; `pm swarm status --full` includes all pairs, commit SHAs, and merge trees. Changed files are measured from the merge base of the current target tip and lane tip, so inherited base updates do not become agent footprints. The recorded starting SHA preserves lane provenance. Drift means a changed path has no linked equal or containing footprint. Git simulations write unreferenced objects, without changing branches, index, or worktree files.

Landing backtracks through simulated merge commits, preserving ancestry at each step. If no complete order succeeds, `order` is the largest clean landable subset, with sorted item IDs breaking ties deterministically. `conflicting_set` remains a minimum-cardinality unlandable subset against the base. `blocked` names each remaining lane, conflicting files, Git messages, peers, and a suggested next step such as `rebase swarm/task-b after swarm/task-a lands`. `pm swarm land --execute` merges only the clean order and leaves blocked branches and worktrees untouched; partial results still exit 1. Execution requires the configured base checked out and clean, all lane targets equal to that base, unchanged refs, nonempty linked tests, and every SDK linked-test result passing. Tests run on each simulated merged tree in a temporary worktree through the host's normal trust and sandbox policy. The pinned host uses `GITHUB_HEAD_REF`, then `GITHUB_REF_NAME`, before the local Git branch when deciding source-ref trust; CI flags alone do not grant trust. Foreign-ref commands require explicit clone-local acknowledgement. Tests explicitly exercise refused, acknowledged, and matching hosted-ref states. Refused, skipped, or empty tests block landing. No automatic dependency installation occurs in verification worktrees. All tests are preflighted before the first local merge; unexpected Git failures can still leave earlier merges committed. Inspect and resume explicitly. There is no push. Under `bunx --bun`, Bun supplies the `node` shim; author Bun suites as `bun test`, or provide the intended Node executable in the linked command.

Reaping requires the item to have a closed or canceled status, or an SDK terminal status. Branch ancestry must also prove it is merged into its target. Dirty worktrees, mismatched worktree registrations, active items, and unmerged branches are preserved. `start`, `sync`, and `reap` accept `--agent` to select the invoking principal. Only the invoking principal's stale claim is released; foreign claims remain intact. Reaping detects missing lane directories and removes only their stale registrations, preserving unrelated worktree records. A leftover directory is removed only at its expected location inside the configured swarm root, with a worktree marker pointing to a missing registration in this repository. Arbitrary directories, symlink redirections, locked worktrees, and paths outside that root are refused and preserved. The result reports `cleanup` actions and `refused` reasons; dry runs preview these actions. A local `start --root` override must match the configured root before reaping. Reaping does not delete tracker items.

Successful commands exit 0. An unlandable set exits 1. Invalid input, ownership refusal, failed Git operations, or failed linked tests use the host's expected-error exit (normally 2). Host rendering supports TOON by default and `--json`. Plans always certify complete SDK reads and fail closed. Default output omits `complete_list` and `read_output`; use `pm swarm plan --full` or `pm swarm plan --json` to retain those receipts and their token estimate. Status and land also accept `--full` for detailed output.

For CI, install dependencies and register the extension, then inspect predictions without executing merges:

```sh
pm swarm plan
pm swarm plan --full
pm swarm status
pm swarm status --full
pm swarm land --json
```

`status` reports conflicts without failing the process; `land` supplies the conflict exit gate. For package development, run `npm run release:check` and `bun run release:check` with isolated HOME and Git configuration. CI verifies tracker health, commit identity, TypeScript, lint, duplication, docstrings, four 100% coverage dimensions, production audit, package allowlist, generated changelog, release attestation and packed npm/native Bun consumers. Packed acceptance also installs the tarball into a non-Git tracker and runs the shared loop. Git acceptance extracts `npm pack`, installs the directory with `pm install <dir> --project` into fresh Git repositories and trackers, and checks real host commands through Node, npx, Bun and bunx, including TOON/JSON watch shutdown. A built artifact import check rejects dependencies outside Node built-ins and the pm SDK. Release has only a manual trigger plus an approval variable; scheduled publication stays disabled.

## Shared plan progress witnesses

`pm swarm progress PLAN_ID` aggregates each core Plan step's owner and declared
production evidence into one content revision. It works on one shared tracker,
including a plain directory with no Git executable. It does not land branches,
execute linked evidence, or create another task tracker. Requires PM CLI/SDK
2026.10.23 or newer for concurrent mutation lease fencing and writer deadlines.

Configure the accepting principal once through the tracker's audited settings
operation. Acceptance commands cannot appoint their own orchestrator:

```sh
pm swarm settings --progress-orchestrator coordinator --apply
pm swarm progress delivery-plan --json
pm swarm progress delivery-plan --offset 20 --limit 20 --revision REVISION
```

`swarm.progress_orchestrator` is the authority for both reads and writes. Without
it, accepted counts remain zero and acceptance is refused. `--orchestrator` is
an optional assertion that must match this setting; it never selects authority.
`--agent` must match the SDK-recorded mutation author from `PM_AUTHOR`, the global
SDK author option, or the configured SDK default. A disagreement produces a
`progress_role` refusal with a remedy before any witness is written.

The default TOON and JSON projections include exact counts, up to 20 compact
step rows, `omitted` and `next_offset`; the maximum page size is 100. Continue with
`--revision` to refuse changed Plan inputs or approval authority. Evidence bodies
and raw comments stay in `pm show PLAN_ID --full`. The view distinguishes:

| Level | Required evidence |
| --- | --- |
| claimed | A core Plan step has an owner. |
| produced | That owned step is completed with nonempty core `stepEvidence`. |
| reviewed | A reviewer whose SDK-recorded author differs from the worker explicitly witnesses the revision. |
| accepted | The configured orchestrator's SDK-recorded author differs from both worker and reviewers and accepts the reviewed revision. |

Core `pm plan approve`, a completed status, ordinary comments and worker
self-reports do not establish orchestrator acceptance. Witness actors are the
SDK mutation authors also written to item history. Flags cannot override that
attribution. The receipt includes the resolved `actor`; regression tests verify
it against both comment authors and the corresponding history entry authors.

Identities in pm are asserted. This prevents accidental or casual self-approval
by one agent changing progress flags. Changing `PM_AUTHOR`, an SDK author option,
or tracker settings remains an asserted identity/configuration change, not proof
of a distinct person or process. Adversarial settings need **signed provenance**
and stronger authorization. These witnesses are not signed and do not provide
that boundary; protect tracker configuration and write access accordingly.

A SHA-256 content revision covers the Plan title, description, body, acceptance
criteria, readiness definition, all `plan_*` metadata (including step bodies,
owners, evidence, links and validation), item artifact/dependency links, and the
configured orchestrator. Any such change invalidates existing review and
acceptance. Unchanged comments do not invalidate witnesses. This is a content
revision, not a Git commit or wall-clock version: restoring identical inputs
restores the same revision. Witnesses refer to declared evidence, not
independently verified artifact bytes.

Reads and declarations are read-only by default. Only `--apply` appends an
attributed, idempotent `swarm-progress/v2` SDK comment. Previous v1 comments are
excluded because their actors could have been selected by progress flags;
re-evaluate and submit new review/acceptance witnesses. Existing core Plan
commands remain the source of steps, owners and production evidence. SDK atomic
comments preserve concurrent writers on the same tracker. A criterion or
configured-authority edit racing a witness append leaves an old-revision
witness that the new view excludes. Provider failures propagate without a
filesystem fallback.

```sh
pm plan create --title 'Parallel delivery' --step 'Implement parser' --step 'Document API'
pm plan update-step PLAN_ID STEP_ID --step-owner worker
pm plan complete-step PLAN_ID STEP_ID --step-evidence 'Parser regression passed'
pm swarm progress PLAN_ID --json
# Copy the returned revision; the first declaration below is only a preview.
PM_AUTHOR=reviewer pm swarm progress PLAN_ID --agent reviewer --stage reviewed \
  --step STEP_ID --revision REVISION --evidence 'Inspected parser and regression'
PM_AUTHOR=reviewer pm swarm progress PLAN_ID --agent reviewer --stage reviewed \
  --step STEP_ID --revision REVISION --evidence 'Inspected parser and regression' --apply
PM_AUTHOR=coordinator pm swarm progress PLAN_ID --agent coordinator \
  --stage accepted --step STEP_ID --revision REVISION \
  --evidence 'Review and criterion verified' --apply
pm swarm progress PLAN_ID --json
```

The typed SDK binds the same options used by its owned pm client. The actor is
never a separate positional identity that can disagree with that client:

```ts
import { PlanProgress } from 'pm-swarm';

const progress = new PlanProgress({ cwd: '.', pmRoot: '.agents/pm', author: 'coordinator' });
const view = await progress.view('delivery-plan', { limit: 20 });
// Preview by default; supply apply: true after evaluating this exact revision.
await progress.witness(view.id, {
  step: view.steps[0].id, revision: view.revision, stage: 'accepted',
  evidence: 'Independent review verified',
});
```

`ProgressRefusal` provides `code` and `remedy`. CLI expected errors retain both
as structured context. `progress_stale` requires a fresh read and re-evaluation;
`progress_role` requires matching SDK attribution, independent principals and
tracker-configured authority; `progress_prerequisite` requires production and
then review; `progress_invalid` identifies invalid settings, a Plan, step, page
or witness. Malformed current-version comments fail closed; ordinary comments
remain ordinary discussion.

## Fair assignment by skills, age and handoff cost

`pm swarm schedule` is an opt-in policy over the same certified SDK readiness,
dependencies, ownership and footprint checks as `next`. It assigns work and never
launches an agent. It works without Git, including with no Git executable on PATH;
inside Git it retains measured changed-path checks and optional worktree lanes.

Declare hard item requirements with `skill:<name>` tags. Names are case sensitive,
1–64 letters, digits, underscores, dots or dashes; an agent may declare up to 64.
Every required skill must match. Untagged work requires no skills. Optionally set
`swarm_preferred_agent` and `swarm_handoff_cost` through the extension's registered
fields. Cost is a nonnegative integer up to 1000000, default 1; it is zero when
there is no preferred agent or the caller matches that agent. It is a ranking
unit, not a measured duration or a model's inferred ability.

```sh
pm create --type Task --title 'Extend parser' --tags skill:typescript \
  --file path=src/parser.ts --field swarm_preferred_agent=parser-worker \
  --field swarm_handoff_cost=5
pm swarm schedule --agent parser-worker --skills typescript,testing --dry-run
pm swarm schedule --agent parser-worker --skills typescript,testing --json
# Retain selected and token, then use the existing heartbeat/sync/close loop.
```

Below `--max-wait` (default 86400 seconds, range 1–31536000), selection orders by
priority, lower handoff cost, oldest creation timestamp, then ID. At the threshold,
qualified work moves ahead of fresh work regardless of priority or transfer cost;
aged work orders by oldest creation timestamp then ID. With equal input and clock,
selection is deterministic, including when corpus enumeration changes. Creation
age is the starvation baseline, not time since becoming ready. Future timestamps
have age zero. Hard skills, dependency readiness and active conflicts are never
waived: aging cannot make unsafe or unqualified work runnable. Once those
constraints clear, an aged item precedes newer arrivals. Unknown footprints may
start only with no active lanes; in that case aging and the same rank apply to
them too. This is stricter than `next`'s unknown fallback.

Assigned shared-tracker handoffs still take precedence and return the existing
bounded receiver context and fencing token. Their required skills are checked;
an unqualified receiver gets `schedule_skills` and must use a qualified receiver.
An explicit handoff is already assigned, so it adds no ready-candidate rows.
The scheduler does not reassign someone else's work to reduce a cost.

Both TOON and JSON return `selected`, `agent`, `token` when claimed, `reason`, a
frozen `now`, exact `counts`, and at most 20 compact `decisions` (set `--limit`
1–100). The selected row comes first, followed by IDs. `omitted` counts hidden
rows; decisions distinguish skills, conflicts, lower rank and unknown footprints.
No corpus, full item bodies or histories are included. `--parent` scopes direct
children. `--dry-run` writes no claim or history and cannot reserve a later result.
Real selections hold the existing swarm tracker operation lease across reading,
ranking and the SDK claim mutation, serializing `schedule`, `next` and `start`
on the same tracker. External core writers can bypass swarm's footprint protocol;
all cooperating selectors must use swarm. Local coordination conservatively
refuses storage-service extensions; hosted Postgres/MCP scheduling is not certified.

```ts
import { SharedTracker, Swarm, SchedulingRefusal } from 'pm-swarm';
import { PmClient } from '@unbrained/pm-cli/sdk';

const client = new PmClient({ cwd: '.', pmRoot: '.agents/pm', author: 'parser-worker' });
const tracker = new SharedTracker(new Swarm('.', '.agents/pm', client, 'parser-worker'));
try {
  const choice = await tracker.schedule({
    skills: ['typescript', 'testing'], maxWaitSeconds: 3600, dryRun: true,
    // Optional SDK clock for repeatable policy evaluation:
    now: '2026-10-23T12:00:00.000Z',
  });
  console.log(choice.selected, choice.reason, choice.counts);
} catch (error) {
  if (error instanceof SchedulingRefusal) console.error(error.code, error.remedy);
  else throw error;
}
```

`Swarm.schedule` exposes the same typed options and receipt for optional Git lanes.
`SchedulingRefusal` codes are `schedule_invalid` (fix options, skill tags or item
metadata), `schedule_skills` (declare the required skills or hand off to a qualified
receiver), and `schedule_backend_refused` (use supported tracker-wide coordination).
The CLI exits 2 with the code and remedy. An empty eligible set is a successful
receipt with `selected: null`, not an ownership transfer.

Every workflow job granted write permissions, including CodeQL, Dependabot and
reusable workflow calls, requires the exact repository `unbraind/pm-swarm`.
The approval variable controls GitHub releases; it does not impose a local npm
publishing hold. Maintainers run the prepublish checks and authenticate with npm
for local publication. The first local publish uses `--provenance=false`; daily
GitHub OIDC releases keep provenance enabled.

See [portable receipts and generation-owned recovery](docs/receipt-and-generation-verification.md)
for compatibility fixtures, interleaving matrices and native lock evidence.

## Resource deadlock witnesses

`pm swarm deadlocks` explains explicit multi-resource waiting with bounded SDK
cycle components, fenced wait edges and reviewable manual release alternatives.
Detection is read-only. Inspect an anchor with `pm swarm deadlocks <resource>`,
then preview `--action request --token <token> --resources <ids> --revision <revision>`;
add `--apply` to record intent. `--clear` withdraws intent without releasing the
reservation. Expired or superseded generations never participate. See the
[complete example and concurrency contract](docs/resource-deadlocks.md).
