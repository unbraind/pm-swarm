# Changelog

## 2027.1.2 - 2027-01-02

### Fixed

- Require pm 2026.11.23, because with older versions a command started through the SDK can wait forever ([pm-swarm-minimum-pm](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-minimum-pm.toon))
- Avoid repeated privacy scans of swarm plan receipts ([pm-swarm-yj17](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-yj17.toon))

### Security

- Use a patched glob in the coverage tool ([pm-swarm-glob-15](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/chores/pm-swarm-glob-15.toon))

## 2027.1.1 - 2027-01-01

### Fixed

- The daily issue sync fails with the pinned pm-github ([pm-swarm-sync-pin-2026-12-31](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-sync-pin-2026-12-31.toon))

### Other

- Make the pm-swarm README work from top to bottom ([pm-swarm-readme-walk](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/tasks/pm-swarm-readme-walk.toon))

### Dependencies

- Bump unbraind/pm-ops/.github/workflows/daily-release.yml ([#195](https://github.com/unbraind/pm-swarm/pull/195))
- Bump jscpd ([#196](https://github.com/unbraind/pm-swarm/pull/196))
- Bump minimatch from 11.0.12 to 11.0.31 ([#193](https://github.com/unbraind/pm-swarm/pull/193))

## 2026.12.31 - 2026-12-31

### Other

- Keep README install commands working ([pm-swarm-rgf9](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/tasks/pm-swarm-rgf9.toon))

### Dependencies

- Bump the pm-toolchain group with 3 updates ([#191](https://github.com/unbraind/pm-swarm/pull/191))

## 2026.12.30 - 2026-12-30

### Dependencies

- Bump the pm-toolchain group with 3 updates ([#188](https://github.com/unbraind/pm-swarm/pull/188))

## 2026.12.29 - 2026-12-29

### Fixed

- pm swarm status lists every pair of tasks without linked files ([pm-swarm-status-scale](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-status-scale.toon))

### Other

- Explain every option in the help ([pm-swarm-option-help](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/tasks/pm-swarm-option-help.toon))

### Dependencies

- Bump the pm-toolchain group with 3 updates ([#185](https://github.com/unbraind/pm-swarm/pull/185))

## 2026.12.28 - 2026-12-28

### Other

- Describe the declarations that the docstring check did not see ([pm-swarm-docstrings-after-interfaces](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/chores/pm-swarm-docstrings-after-interfaces.toon))

## 2026.12.27 - 2026-12-27

### Fixed

- Repair Deep runner capacity and oversized continuation fencing ([pm-swarm-deep-1206](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-deep-1206.toon)) (recorded late, declared release v2026.12.07)
- Resolve the real Git binary in slow-checkout fixtures ([pm-swarm-guarded-git-fixtures](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-guarded-git-fixtures.toon))
- Update release merge-policy acceptance for the pinned workflow ([pm-swarm-release-merge-policy-fixture](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-release-merge-policy-fixture.toon))

### Other

- Adopt the released reusable Daily Release caller ([pm-swarm-release-caller-rollout](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/tasks/pm-swarm-release-caller-rollout.toon)) (recorded late, declared release v2026.11.16)
- Certify the minimum PM SDK for resume digests ([pm-swarm-reclaim-digest-sdk-floor](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/tasks/pm-swarm-reclaim-digest-sdk-floor.toon))

## 2026.12.26 - 2026-12-26

No changes.

## 2026.12.25 - 2026-12-25

### Added

- Give each swarm worker a budgeted assignment brief ([pm-swarm-assignment-brief](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/features/pm-swarm-assignment-brief.toon)) (recorded late, declared release v2026.11.22)

### Fixed

- Capacity-aware lane admission and continuation packets ([pm-swarm-capacity-aware-lane-admission](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-capacity-aware-lane-admission.toon)) (recorded late, declared release v2026.12.03)

### Other

- Give the Node 22 test job enough time to finish ([pm-swarm-ci-node22-cores](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/chores/pm-swarm-ci-node22-cores.toon))
- Harden packed non-Git fixture cleanup against Bun cache races ([pm-swarm-packed-cleanup](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/chores/pm-swarm-packed-cleanup.toon)) (recorded late, declared release v2026.10.29)
- Use the unbrained commit identity ([pm-swarm-identity-unbrained](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/chores/pm-swarm-identity-unbrained.toon)) (recorded late, declared release v2026.11.22)

### Dependencies

- Bump the pm-github-workflows group with 2 updates ([#174](https://github.com/unbraind/pm-swarm/pull/174))

## 2026.12.24 - 2026-12-24

### Added

- Issue a swarm fence on fresh Git lane acquisition ([pm-swarm-git-fenced-acquisition](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/features/pm-swarm-git-fenced-acquisition.toon))
- Return a resume digest with stale swarm recovery ([pm-swarm-reclaim-digest](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/features/pm-swarm-reclaim-digest.toon))

### Fixed

- Authenticate CI release lookups and continue merged releases from their tag ([pm-swarm-ci-token-continuation](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-ci-token-continuation.toon))

### Dependencies

- Bump the pm-toolchain group with 2 updates ([#169](https://github.com/unbraind/pm-swarm/pull/169))

## 2026.12.23 - 2026-12-23

### Closed

- Closed: Resume native close compensation after a process crash ([pm-swarm-github-44bd244dd53c-32](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-github-44bd244dd53c-32.toon))

### Dependencies

- Bump the dependencies group across 1 directory with 2 updates ([#162](https://github.com/unbraind/pm-swarm/pull/162))

## 2026.12.22 - 2026-12-22

### Fixed

- Harden capacity observations and fenced handoff admission ([pm-swarm-github-44bd244dd53c-120](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-github-44bd244dd53c-120.toon))
- Reuse verified history when reconstructing close and recovery revisions ([pm-swarm-history-reuse-115](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-history-reuse-115.toon))
- Reuse verified history during continuation preparation ([pm-swarm-github-44bd244dd53c-103](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-github-44bd244dd53c-103.toon))

### Closed

- Closed: Release checks fail when the release gate puts TMPDIR under the runner's home ([pm-swarm-github-44bd244dd53c-156](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-github-44bd244dd53c-156.toon))
- Closed: Daily gated issue sync is failing ([pm-swarm-github-44bd244dd53c-127](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-github-44bd244dd53c-127.toon))
- Closed: Gated issue sync \#81 rewrites the published 2026.11.25 changelog section ([pm-swarm-github-44bd244dd53c-118](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-github-44bd244dd53c-118.toon))
- Closed: Capacity admission follow-ups: runnable remedy, pre-window interruption stamps, capacity records in handoff previews, worktree identity, fresh-claim test ([pm-swarm-github-44bd244dd53c-104](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-github-44bd244dd53c-104.toon))
- Closed: Capacity-aware lane admission and continuation packets: pm swarm capacity, interrupt and brief --continuation ([pm-swarm-github-44bd244dd53c-99](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-github-44bd244dd53c-99.toon))
- Closed: Deep coverage gate exhausts its 60-minute budget on eligible local runners ([pm-swarm-github-44bd244dd53c-97](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-github-44bd244dd53c-97.toon))
- Closed: Durable multi-item close recovery ([pm-swarm-github-44bd244dd53c-34](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-github-44bd244dd53c-34.toon))
- Closed: Identity gate rejects harmless imported “mismatch/root cause” prose as an absolute home path ([pm-swarm-github-44bd244dd53c-30](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-github-44bd244dd53c-30.toon))
- Closed: Failed start with noExtensions leaves its newly acquired claim held (Node 22/26) ([pm-swarm-github-44bd244dd53c-28](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-github-44bd244dd53c-28.toon))

### Dependencies

- Bump the pm-toolchain group with 2 updates ([#164](https://github.com/unbraind/pm-swarm/pull/164))

## 2026.12.21 - 2026-12-21

### Dependencies

- Bump the pm-toolchain group with 3 updates ([#161](https://github.com/unbraind/pm-swarm/pull/161))

## 2026.12.19 - 2026-12-19

### Dependencies

- Bump @babel/eslint-parser ([#159](https://github.com/unbraind/pm-swarm/pull/159))

## 2026.12.18 - 2026-12-18

### Fixed

- Guard the release caller against forbidden merge retries ([pm-swarm-92lr](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-92lr.toon))

### Dependencies

- Bump unbraind/pm-ops/.github/workflows/daily-release.yml ([#154](https://github.com/unbraind/pm-swarm/pull/154))
- Bump the pm-github-workflows group with 2 updates ([#153](https://github.com/unbraind/pm-swarm/pull/153))
- Bump the codeql-action group with 2 updates ([#152](https://github.com/unbraind/pm-swarm/pull/152))

## 2026.12.16 - 2026-12-16

### Dependencies

- Bump the pm-toolchain group across 1 directory with 3 updates ([#149](https://github.com/unbraind/pm-swarm/pull/149))
- Bump eslint ([#150](https://github.com/unbraind/pm-swarm/pull/150))

## 2026.12.14 - 2026-12-14

### Dependencies

- Bump the dependencies group with 2 updates ([#147](https://github.com/unbraind/pm-swarm/pull/147))

## 2026.12.12 - 2026-12-12

### Security

- Clear the moderate glob advisories in the development dependency graph ([pm-swarm-28xq](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/tasks/pm-swarm-28xq.toon))

## 2026.12.11 - 2026-12-11

### Dependencies

- Bump the pm-toolchain group across 1 directory with 3 updates ([#135](https://github.com/unbraind/pm-swarm/pull/135))

## 2026.12.10 - 2026-12-10

### Dependencies

- Bump unbraind/pm-ops/.github/workflows/daily-release.yml ([#140](https://github.com/unbraind/pm-swarm/pull/140))
- Bump actions/setup-node from 7.1.0 to 7.2.0 ([#141](https://github.com/unbraind/pm-swarm/pull/141))
- Bump the pm-github-workflows group with 2 updates ([#139](https://github.com/unbraind/pm-swarm/pull/139))

## 2026.12.8 - 2026-12-08

### Dependencies

- Bump the dependencies group with 2 updates ([#136](https://github.com/unbraind/pm-swarm/pull/136))
- Bump the codeql-action group across 1 directory with 2 updates ([#106](https://github.com/unbraind/pm-swarm/pull/106))

## 2026.12.7 - 2026-12-07

No changes.

## 2026.12.5 - 2026-12-05

### Dependencies

- Bump the pm-toolchain group with 2 updates ([#129](https://github.com/unbraind/pm-swarm/pull/129))

## 2026.12.4 - 2026-12-04

### Dependencies

- Bump unbraind/pm-ops/.github/workflows/daily-release.yml ([#125](https://github.com/unbraind/pm-swarm/pull/125))
- Bump the pm-github-workflows group with 2 updates ([#124](https://github.com/unbraind/pm-swarm/pull/124))
- Bump @unbrained/pm-cli ([#126](https://github.com/unbraind/pm-swarm/pull/126))

## 2026.12.3 - 2026-12-03

### Fixed

- Capacity admission follow-ups from review six ([pm-swarm-capacity-followups-104](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-capacity-followups-104.toon))

### Dependencies

- Bump cross-spawn from 7.0.6 to 7.1.2 ([#122](https://github.com/unbraind/pm-swarm/pull/122))
- Bump the pm-toolchain group with 3 updates ([#121](https://github.com/unbraind/pm-swarm/pull/121))

## 2026.11.30 - 2026-12-01

### Dependencies

- Bump the dependencies group with 2 updates ([#117](https://github.com/unbraind/pm-swarm/pull/117))

## 2026.11.26 - 2026-11-26

### Dependencies

- Bump unbraind/pm-ops/.github/workflows/daily-release.yml from 2026.11.15 to 2026.11.22 ([#107](https://github.com/unbraind/pm-swarm/pull/107))

## 2026.11.25 - 2026-11-25

### Fixed

- Deep coverage gate exhausts its 60-minute budget on eligible local runners ([pm-swarm-n901](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-n901.toon))
- Bound coverage reporter memory on Node 26 after a passing source suite ([pm-swarm-9bks](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-9bks.toon))

### Other

- Adopt pm-cli 2026.11.24 host-aligned SDK behaviour ([pm-swarm-sdk-host-alignment](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/chores/pm-swarm-sdk-host-alignment.toon))

## 2026.11.22 - 2026-11-22

### Dependencies

- Bump unbraind/pm-github/.github/workflows/pm-github-closeout.yml ([#91](https://github.com/unbraind/pm-swarm/pull/91))
- Bump unbraind/pm-ops/.github/workflows/daily-release.yml ([#92](https://github.com/unbraind/pm-swarm/pull/92))
- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml ([#93](https://github.com/unbraind/pm-swarm/pull/93))

## 2026.11.16 - 2026-11-18

### Other

- Align pinned CLI and managed extension host health versions ([pm-swarm-ci-extension-host-skew](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/tasks/pm-swarm-ci-extension-host-skew.toon))

### Dependencies

- Bump eslint ([#87](https://github.com/unbraind/pm-swarm/pull/87))
- Bump @unbrained/pm-cli ([#86](https://github.com/unbraind/pm-swarm/pull/86))
- Bump the pm-toolchain group across 1 directory with 2 updates ([#83](https://github.com/unbraind/pm-swarm/pull/83))
- Bump @babel/eslint-parser ([#84](https://github.com/unbraind/pm-swarm/pull/84))
- Bump the pm-toolchain group across 1 directory with 2 updates ([#75](https://github.com/unbraind/pm-swarm/pull/75))
- Bump unbraind/pm-github/.github/workflows/pm-github-closeout.yml ([#73](https://github.com/unbraind/pm-swarm/pull/73))
- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml ([#72](https://github.com/unbraind/pm-swarm/pull/72))
- Bump the codeql-action group with 2 updates ([#71](https://github.com/unbraind/pm-swarm/pull/71))
- Bump @unbrained/pm-cli ([#69](https://github.com/unbraind/pm-swarm/pull/69))
- Bump jscpd ([#70](https://github.com/unbraind/pm-swarm/pull/70))

## 2026.11.11 - 2026-11-11

### Fixed

- PR \#24: valid close after handoff/reclaim fails with swarm_document_changed ([pm-swarm-github-44bd244dd53c-27](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-github-44bd244dd53c-27.toon))
- Daily release never publishes: npm reads release-artifact/package.tgz as a GitHub repository ([pm-swarm-aa9h](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-aa9h.toon))

### Other

- Durable multi-item close recovery: slice shipped in \#65 ([pm-swarm-ip1q](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/tasks/pm-swarm-ip1q.toon))
- Durable native close compensation across dependents: slice shipped in \#65 ([pm-swarm-57p6](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/tasks/pm-swarm-57p6.toon))

### Dependencies

- Bump the pm-toolchain group with 3 updates ([#67](https://github.com/unbraind/pm-swarm/pull/67))
- Bump the pm-toolchain group with 2 updates ([#66](https://github.com/unbraind/pm-swarm/pull/66))
- Bump @unbrained/pm-cli ([#64](https://github.com/unbraind/pm-swarm/pull/64))
- Bump unbraind/pm-github/.github/workflows/pm-github-closeout.yml ([#63](https://github.com/unbraind/pm-swarm/pull/63))
- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml ([#62](https://github.com/unbraind/pm-swarm/pull/62))
- Bump the pm-toolchain group with 3 updates ([#61](https://github.com/unbraind/pm-swarm/pull/61))

## 2026.11.4 - 2026-11-04

### Fixed

- Privacy oracle expectation is stale for pm-cli 2026.10.30 scanMutationSecrets ([pm-swarm-4msd](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-4msd.toon))

### Other

- Migrate off parent:none SDK sentinel for pm-toolchain 2026.10.30 bump ([pm-swarm-1ii8](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/chores/pm-swarm-1ii8.toon))

### Dependencies

- Bump the pm-toolchain group across 1 directory with 3 updates ([#43](https://github.com/unbraind/pm-swarm/pull/43))

## 2026.11.3 - 2026-11-03

### Dependencies

- Bump the dependencies group with 2 updates ([#54](https://github.com/unbraind/pm-swarm/pull/54))

## 2026.11.2 - 2026-11-02

### Fixed

- The identity gate now recognizes absolute home paths only at path boundaries, so prose and relative paths no longer block the GitHub issue sync ([pm-swarm-4q55](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-4q55.toon))

## 2026.10.31 - 2026-10-31

### Dependencies

- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml ([#41](https://github.com/unbraind/pm-swarm/pull/41))
- Bump the codeql-action group across 1 directory with 2 updates ([#40](https://github.com/unbraind/pm-swarm/pull/40))
- Bump unbraind/pm-github/.github/workflows/pm-github-closeout.yml ([#42](https://github.com/unbraind/pm-swarm/pull/42))

## 2026.10.29 - 2026-10-29

### Added

- Explain resource deadlocks with fenced request witnesses ([pm-swarm-resource-deadlock-witnesses](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/features/pm-swarm-resource-deadlock-witnesses.toon))
- Integrate settings and package quality gates ([pm-swarm-y972](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/features/pm-swarm-y972.toon))

### Fixed

- Resume fenced close with an SDK workspace transaction ([pm-swarm-atomic-close](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/issues/pm-swarm-atomic-close.toon))

### Dependencies

- Bump the pm-toolchain group with 3 updates ([#37](https://github.com/unbraind/pm-swarm/pull/37))

## 2026.10.28 - 2026-10-28

### Added

- Select ready work fairly using skills, age and handoff costs ([pm-swarm-fair-scheduling](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/features/pm-swarm-fair-scheduling.toon))
- Aggregate revision-bound shared plan progress witnesses ([pm-swarm-plan-progress](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/features/pm-swarm-plan-progress.toon))
- Coordinate parallel agents on a shared tracker without git ([pm-swarm-shared-tracker](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/features/pm-swarm-shared-tracker.toon))
- Reserve explicit shared resources with fenced tracker leases ([pm-swarm-resource-reservations](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/features/pm-swarm-resource-reservations.toon))
- Partition ready work by footprints and dependencies ([pm-swarm-9kio](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/features/pm-swarm-9kio.toon))
- Synchronize linked file footprints ([pm-swarm-cm86](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/features/pm-swarm-cm86.toon))
- Pick and start safe ready work automatically ([pm-swarm-next](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/features/pm-swarm-next.toon))
- Warn or refuse overlapping lane starts ([pm-swarm-overlap](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/features/pm-swarm-overlap.toon))
- Watch live lane status changes ([pm-swarm-watch](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/features/pm-swarm-watch.toon))
- Predict conflicts from real git merges ([pm-swarm-4343](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/features/pm-swarm-4343.toon))
- Retire only merged terminal lanes ([pm-swarm-dbn3](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/features/pm-swarm-dbn3.toon))

### Changed

- Adopt pm-github 2026.10.16: default-branch-safe gated sync and daily gated closeout PRs ([pm-swarm-lux2](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/chores/pm-swarm-lux2.toon))

### Other

- Release readiness behind PM_RELEASE_APPROVED ([pm-swarm-release-gate](https://github.com/unbraind/pm-swarm/blob/main/.agents/pm/chores/pm-swarm-release-gate.toon))

### Dependencies

- Bump the pm-toolchain group with 3 updates ([#33](https://github.com/unbraind/pm-swarm/pull/33))
- Bump the pm-toolchain group with 2 updates ([#26](https://github.com/unbraind/pm-swarm/pull/26))
- Bump jscpd ([#22](https://github.com/unbraind/pm-swarm/pull/22))
- Bump the pm-toolchain group across 1 directory with 2 updates ([#20](https://github.com/unbraind/pm-swarm/pull/20))
