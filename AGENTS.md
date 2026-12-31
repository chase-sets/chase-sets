## Direct delivery

Own the requested outcome from the first change through verification. Check
current behavior, existing work and real dependencies before editing. Use a
separate branch and worktree per change, with one writer. Split work only
when it makes implementation, review or rollout safer.

Use issues for scope, blockers and decisions, not as a dispatch protocol.
The old planning and delivery controller is retired; its skills and checkers
are in Git history. No lease, dispatch brief, readiness receipt, quality
packet, capacity target or board update is needed. Keep PRs short: what
changed, how it was checked, and any remaining risks or rollout steps.

Get independent review of the current change, resolve blockers, require
green checks on the actual head and land through the merge queue. If a merge
group fails, read the failing job before queueing again. Requeue an unchanged
commit only when the cause was outside the PR; otherwise update it from `main`,
fix it and push first. Never count a skipped check as a pass. Verify the
deployed behavior when relevant.
Check deploy health promptly after money movement, schema or deploy tooling changes.
Respect publication permissions, production and payment approvals, provider
restrictions, operator-only steps, and paid or one-shot limits. Chase Sets
never contacts TCGplayer servers or stores or uses TCGplayer credentials.
For external provider contract changes, identify the provider's test-mode
surface and verify against it when available and authorized. Mocks alone
do not prove compatibility. Report missing authorization or evidence as a
blocker, not permission to use a live service.
For operational work, the [operator boundary](docs/runbooks/operator-boundary.md#operator-boundary)
and [target reachability checks](docs/runbooks/operator-boundary.md#operator-package-target-reachability)
still apply.

## Engineering

Use the [product brief](docs/PRODUCT.md) to evaluate changes. Support merchandise at every price point without assuming every product is a card. Keep ordinary category and variant definitions in data and business rules in typed code. Make administrative capabilities available to authorized agents and human interfaces through the same commands and queries. Preserve human-only actions and approval boundaries.

Keep the system horizontally scalable, event-sourced and event-driven. Build vertical slices in bounded contexts using the language of the business. Events are authoritative; keep read models purpose-built and rebuildable. Share concurrency, checkpointing and recovery mechanisms rather than inventing a protocol per feature. Test business outcomes, including replay and safe retries, rather than incidental file layout.

Rust and Corten are the target for the entire platform. Port behavior in usable increments, verify recovery and cutover, then retire the superseded paths. Bounded contexts own behavior, projections, UI and tests. Keep deployables thin and shared code minimal: slice-local code stays local, cross-context contracts and runtime mechanisms belong in contracts and infrastructure. Use the design system for UI components and patterns without custom overrides. Follow the nested Corten instructions for screen implementation.

After merging `main` into a branch with native crates, run `node ./scripts/native-pins.mjs`. It lists the pinned TypeScript passages that changed. Carry each change into the Rust, or see that it needs none, and only then take the new hash with `--accept <file>:<hash>`. For a conflicting `Cargo.lock` of a host, take main's file (`git checkout origin/main -- <host>/Cargo.lock`) and let Cargo add what the branch needs with `cargo metadata --format-version 1 --manifest-path <host>/Cargo.toml`, whose output you can discard. That keeps every other locked version; `cargo update` does not.

Prefer breaking changes that simplify the model when safe. Check alternatives, edge cases and existing data before retiring a path.

The ordinary lane pre-push set is changed-file Prettier, `pnpm run format:check -- --changed`, `pnpm run typecheck:changed`, named non-DB focused tests, and `scripts/check-structure/issue-reference-comments.test.mjs` when non-test source changed. The scoped `typecheck:changed` runs without heavy admission; hosted exact-head `Typecheck` remains authoritative. Exit 3 from `typecheck:changed` means full Typecheck is required and no local compiler ran; disclose it as not executed, not a pass. Prettier is `--write` on committed changed files. On concurrent-lane hosts, set `CHASE_SETS_LANE_MODE=1` for local Vitest commands so the shared config uses lane-safe timeouts and capped workers; leave it unset for the strict default and hosted CI profile. Lanes run no `verify:*` gate (including `verify:static:scoped`), local DB test, workspace-wide or full battery, or other unadmitted heavy command; hosted CI owns full Static, Typecheck, Unit and DB Profile proof.

Workspace metadata is generated from the Git index, so stage source TypeScript additions and deletions (both sides of a move) first. Workspace export changes need `pnpm run sync:workspace-metadata`; then stage any TypeScript files it added or deleted (such as a generated localization catalog). Unrelated changes do not need it, and hosted checks still verify the generated files.

## Corten pilot

`deployables/corten-pilot/` is Todd's; the Corten port task owns its shared and deploy pieces, and product lanes may change its screens (such as the marketplace seller routes) in their own PRs with the port task as reviewer (see `deployables/corten-pilot/AGENTS.md` for what stays with the port task). Platform PR's Corten Pilot Check is required when selected; `corten-pilot.yml` is advisory. If a change elsewhere fails either, say so on the PR and coordinate the fix with the port task.

## Secrets for agents

Agents get dev/test secrets only through `scripts/agent-secrets/with-secrets.ps1`, which injects one Bitwarden Secrets Manager project as environment variables into a single command: `pwsh -NoProfile -File scripts/agent-secrets/with-secrets.ps1 -Command '<cmd>'` (from a seat older than this helper, `../main/scripts/agent-secrets/with-secrets.ps1`). `-ListKeys` lists key names; `-Check` confirms the token can read the project. The helper redacts values only in its own stdout and stderr and cannot see files, sockets, or transformed values, so never write injected values to a file, and never print, log, or echo them. Never call `bws secret get`, the `bw` CLI or Todd's personal vault. The project holds only the [agent tier](docs/runbooks/credential-rotation.md#agent-tier); production and live-money credentials stay in CI/deploy workflows. When a safety check fails the helper names the reason and runs nothing. `denied` means the lane runs with `CHASE_SETS_AGENT_SECRETS=deny` and may not use secrets. For a missing or expired token, hand Todd `scripts/agent-secrets/set-bitwarden-agent-token.ps1` rather than asking for the token value.

## Bounded tool output

- Never dump the full environment (`env`, `Get-ChildItem Env:`) or a whole directory tree; list a specific path or a filtered glob.
- Read files above about 200 lines in ranges (a read offset and limit, `sed -n`, or `Get-Content -TotalCount`/`-Skip`), never whole.
- Find files with `rg -l`, then search only those or a narrow subtree. Cap line width too (`rg --max-columns`, or narrow `jq` fields).
- Trim long output with `Select-Object -First`/`tail`; redirect output longer than a screen to the worktree's ignored scratch path and read the relevant slice. Run `git diff --stat` before a full `git diff`.
