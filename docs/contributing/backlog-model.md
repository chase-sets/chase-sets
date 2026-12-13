# Backlog Model — how work is structured, prioritized, and rolled up

For current work follow [Direct delivery](../../AGENTS.md#direct-delivery).
Start with the outcome, check existing issues and PRs, and record only what
another person needs to understand the change or unblock it. Preserve accepted
scope, dependencies, operator approvals and existing holds.

The model below explains existing GitHub records and the retired controller's
data formats. Ranking, readiness, dispatch and reporting rules are historical,
not prerequisites for delivery. The board and roadmap are snapshots, not
live queues. Consult current issues, PRs and checks instead.

## The ladder

Five levels. Only three are GitHub objects.

| Level | Lives in | Answers | Changes |
|---|---|---|---|
| **Strategy pillar** | this file (below) | why we build anything | ~yearly |
| **Outcome wave** | GitHub **milestone** | what outcome set is usable next and which exit gates close it | when gate evidence changes |
| **Epic** | GitHub issue, type **Epic** | what capability this completes | per capability |
| **Slice** | GitHub issue, type **Slice**, normally a sub-issue of its epic | what one lane delivers | daily |
| **Bug** | GitHub issue, type **Bug** | what is broken now | as found |
| **Decision** | GitHub issue, type **Decision** | what blocks a slice from starting | as surfaced |
| **Probe** | GitHub issue, type **Probe** | time-boxed evidence gathering: either what a slice needs before dispatch, or evidence available only after its prerequisite has landed, at the exact lifecycle boundary where the observed state exists | as surfaced |

The **native GitHub issue type is the form of the work and is authoritative.** A
Probe's type and no-pull-request closure pattern do not authorize an
implementation result, staging/deploy verification, a provider or operator
claim, or an ongoing-monitoring result. Each Probe acceptance criterion names
its exact authority, captured artifact, lifecycle moment, and bounded
unknown/failure behavior; post-landing evidence is not collected before the
landed/deployed state it observes exists. A marked evidence comment plus
independent acceptance by the authorized host/reviewer may close a Probe without
a pull request only after that Probe's own acceptance criteria are met;
acceptance is a closure control, not evidence authority. It does not require
Todd to perform or accept an agent-owned Probe. Agents own preparation,
execution, monitoring, evidence, cleanup, and reporting under the
[delivery operator boundary](../../.agents/skills/delivery/SKILL.md#operator-boundary).
Preserve external approvals at their ruled lifecycle and unrelated reserved
authority. Explicit performer-specific acceptance needs prospective repair and
independent validation before agent execution; never relabel agent evidence as
human evidence. This grants no provider or production authorization.
`kind:*` remains the *nature* of the work (`product`, `tech-debt`, `security`,
`test`, `ops`) — a Slice can be tech-debt; an Epic cannot be a Bug. The native
Epic issue type is the only Epic signal.

Headless registration uses `gh api --method POST repos/chase-sets/chase-sets/issues -f type=<Slice|Bug|Decision|Probe> ... --jq .type.name`.
Replace the type placeholder with the accepted work form and `...` with the
title, body, labels and milestone fields. `gh issue create` cannot set type.
Capture the create response and fail registration unless its native type
matches the requested name and `is_enabled` is true; never repair by PATCH.
Machine alerts use native `Bug`, including incidents in Operations.
Guard: `scripts/check-structure/issue-creation-type-contract.test.mjs`.

Deliberately **not** adopted: *story*, *story points*, *velocity*, *sprints*.
A slice already carries scope fence, acceptance criteria with evidence methods,
a verification plan, and a predicted file footprint — strictly more information
than a user story. Lane cost is measured in dollars and wall-clock by the
orchestrator's cost ledger, which is a real unit; story points would be a fake
one layered on top.

### Strategy pillars

Every epic names the pillar it serves in its Outcome section
(`Serves: <pillar> — <wave>`). Pillars exist so capability spend can be
attributed; they are not a work container and never appear as labels.

- **Marketplace liquidity** — buyers find it, sellers list it, it sells.
- **Seller margin & efficiency** — sellers keep more and work less per item.
- **Catalog truth** — the catalog says what is actually true about a card.
- **Trust & safety** — money, identity, and reputation are safe to rely on.
- **Delivery velocity** — the platform can be changed quickly and safely.

## What each GitHub primitive means

### Milestone = finite outcome membership and exit-gate closure

A committed milestone states one independently usable user- or operator-visible
outcome. Its description names the acceptance boundary and terminal evidence
issues that authorize closure. An improvement theme or an indefinitely growing
pool is candidate work, not a completion commitment.

- Every executable slice belongs to exactly one committed outcome milestone.
- Epics are **unmilestoned**; their children can contribute to different outcomes.
- Candidate milestones hold triaged future capabilities. They remain visible,
  but are not refined, dispatched, forecast as committed delivery, or included
  in the controller's completion condition. Candidate does not mean canceled.
- `Deferred / Incubation` means deliberately parked with an activation trigger.
- `Operations` holds machine-generated incidents and delivery-health signals;
  these close when the condition clears, outside the product queue.
- An unmilestoned non-Epic needs triage. An agent must place it; Todd is not the
  default triage owner.

Open milestones have `due_on: null`. A genuine external commitment belongs on
its owning gate issue. Forecasts are derived evidence, never ordering keys.

A milestone description carries one machine-readable ordering comment:

```html
<!-- outcome: {"version":1,"track":"commerce","order":100,"status":"committed"} -->
```

The four keys are exactly `version`, `track`, `order`, and `status`. Version is
`1`; track is a lowercase slug; order is a non-negative safe integer; status is
`committed` or `candidate`. Agents own these values. Sparse orders allow
insertion without renaming outcomes. The stable GitHub milestone identity owns
membership; titles, due dates and creation numbers do not determine priority.
The shared parser and comparator in `scripts/milestone-policy.mjs` own this
contract. Malformed or duplicate metadata is an explicit error, never a
fallback to title interpretation. A milestone without outcome metadata is not
an outcome, regardless of its title.

Todd's active priority override is recorded separately beside the outcome
marker:

```html
<!-- steering: {"version":1,"source":"https://github.com/chase-sets/chase-sets/issues/9943#issuecomment-123","until":"until the priority question is answered"} -->
```

The steering marker has exactly `version`, `source` and `until` keys. Version is
`1`; `source` is the GitHub issue-comment URL holding Todd's ruling; and `until`
is non-empty prose of at most 500 characters. A marked open committed outcome
is ranked ahead of every unmarked outcome in its lane class. The `steering`
section of `next-work/v1` lists those marked executable outcomes; a marker on a
candidate, unmarked or otherwise non-executable open milestone is the
`STEERING_ON_NON_EXECUTABLE` defect. Malformed metadata fails closed.

Terminal gate references remain in the description's `Exit gates:` clause,
ending at `Canonical sequencing:`. List current terminal evidence issues there;
put history, predecessor links, and decision references outside that clause.
Native dependencies carry each gate's prerequisites and native sub-issues carry
capability structure. Neither milestone order nor a prose chain is a correctness
edge.

### Repository routing

An issue lives in the repository its change merges into.

- `chase-sets/chase-sets` holds every change to tracked Chase Sets files:
  product code, `scripts/`, `docs/`, `.github/`, the repository's own
  `AGENTS.md`, and the delivery and planning skills. This holds even when the
  reason for the change is orchestration.
- `chase-sets/chase-sets-controller` holds every change to tracked controller
  files: the `.orchestrator/` runtime, contracts, fixtures and released
  controller skills, the container scripts and instructions, and the
  controller-orchestrator skill.
- Route by the tracked files an issue changes. Callers, evidence and logs in the
  other repository never move an issue.
- An issue that changes no tracked file lives with the loop whose work it
  serves. Machine-local output, such as `.orchestrator/logs/`, belongs to
  neither tree.
- A change that needs both repositories is one issue per repository. Link them
  with a native dependency in landing order. An edit the brief marks as
  conditional stays a note in the primary issue's scope fence, not its
  footprint, until it is needed.
- An outcome whose acceptance needs both repositories gets a milestone in each
  repository, with the same title. Each milestone holds only its own
  repository's issues.
- An unplanned candidate that spans both repositories stays where most of its
  change lands, and is split when it is promoted.
- An issue filed in the wrong repository is moved, not copied. Use a transfer,
  or reopen the original and close the copy, so exactly one open issue remains,
  and keep its dependency and parent links.

### Agents own placement and priority

Todd's steering is an override, not a required approval queue. Planning and the
controller select outcomes, assign issues, split independently usable outcomes,
re-sequence work, and promote or defer ordinary candidate work themselves.
Record a compact reason for a material change on the program roadmap, naming
the affected outcome and issues. Never ask Todd which milestone a routine
issue belongs in or require him to maintain ranks.

Apply this placement test at intake:

1. Identify the repository the change merges into (Repository routing). File
   the issue there.
2. Identify the issue's observable acceptance and the capability that owns it.
3. If a committed outcome requires that acceptance, place the issue there and
   wire its genuine gate/prerequisite relationship.
4. If it independently delivers another approved outcome, create or select a
   bounded outcome with its own acceptance, gate, and agent-chosen order.
5. Otherwise keep the triaged capability in a candidate milestone. Promote only
   a bounded, usable subset when the delivery frontier can consume it.

Choose routine outcome order from existing steering, correctness and external
obligations, gate-unblocking value, complete-outcome benefit relative to evidenced
remaining effort, readiness, and aging. Count a benefit once and compare effort
for the same complete outcome. Missing effort/adoption evidence is uncertainty,
not an invented score. The experimental impact rubric is not dispatch authority.
Favor finishing the current usable outcome over starting adjacent improvements.
Do not starve product work with general delivery-tooling improvements.

Record explicit Todd steering in the roadmap with its scope and stated end
condition, and put the ruling's comment URL in the outcome's steering marker.
If no end condition is stated, preserve it until the requested outcome is
achieved or Todd supersedes it. A clause that puts an outcome first, or requires
it immediately after or ahead of a marked outcome, or says to prioritize it, is
dispositioned `mark`;
one that only orders unmarked outcomes is `order` and uses a unique outcome
`order` without a marker. Never mark an `order` clause: a marker lifts the
outcome above every unmarked outcome. Every marker's `source` is the comment
holding Todd's ruling; a clause recorded only in a milestone description cites
the #4129 placement comment that records it. Once its condition is met, it is
`ended` only after the host files the priority question as a comment on
#4388 under the milestone-orchestrator section 11 rule and Todd answers it.
Remove the marker only after that answer and record the removal on #4129. Agents
translate active steering into outcome order and issue Dispatch rank; they do
not ask Todd to edit either.
The milestone description must be a string; other shapes fail closed with
`STEERING_DESCRIPTION_INVALID`, and an `until` value must not contain the HTML comment closing delimiter.
A later calculated score or routine review cannot silently reverse steering.
Only genuinely new product, legal, provider-authority, or similarly consequential
choices outside accepted scope use the existing decision route.

Todd owns product prioritization
([#4388 ruling](https://github.com/chase-sets/chase-sets/issues/4388#issuecomment-5838628573)).
Todd decides which product outcome or pilot is the current priority, and whether
accepted product scope is added or dropped. Agents propose such a change as one
short question and keep delivering on the current priority meanwhile. Every other
planning and delivery decision stays with agents. That includes ordering inside
the priority, and ops, tooling and test-infrastructure placement. Whenever ready,
runnable `kind:product` work exists, at least two delivery lanes run on it. If
fewer than two product issues are ready, planning lanes that make product issues
ready take precedence over new infrastructure probes ([product capacity floor](https://github.com/chase-sets/chase-sets/issues/4388#issuecomment-5838576100)).
Controller, platform and test-infrastructure work use the remaining capacity.
Heavy-slot admission order is unchanged; nothing preempts a live heavy owner.
When the current priority outcome has fewer ready product issues than the
floor (for example because it is a serial chain), the remaining product lanes take ready
`kind:product` issues from the next committed outcomes in marker order
([#4388 ruling](https://github.com/chase-sets/chase-sets/issues/4388#issuecomment-5845981597)). That backfill is not a priority change and needs no
question. The current priority keeps first claim on each lane that frees, and
backfill never preempts a running lane.

A new issue changes an active commitment only when it is required for its
acceptance or directly covered by steering. Record the gate it serves and the
scope/sequence tradeoff. Useful unrelated work competes for the next outcome.
Never use candidate placement to hide failed implementation, unresolved recovery,
or an active lane; preserve its existing acceptance and recovery disposition.
Candidate controls implementation selection only: query `status:needs-replan`
across every milestone for planning recovery. A candidate recovery record stays
in that planning queue until repaired or explicitly dispositioned; promotion of
its implementation still requires a selected finite outcome.

### Epic = a capability, and the parent of its slices

An epic's children are **native GitHub sub-issues**. That is the hierarchy —
not a markdown list.

The prose "Child index" section is now a human-readable convenience that
mirrors the sub-issue links; where the two disagree, **the sub-issue links are
authoritative**. This matters because GitHub computes epic progress, roll-up,
and completion from the links and cannot see the prose.

- One parent per slice (GitHub allows exactly one). A slice serving two epics
  belongs to the one that owns its *acceptance*; the other references it.
- Priorities belong to slices, not epics.
- An epic closes when its required children are closed and its closure
  condition is met — not when the list looks done.

### Slice = a lane-ready unit

Authored with the `slice` issue form, meeting the definition of ready in
`.claude/skills/planning/references/issue-standard.md`.

### Dependencies are native, not prose

`Blocked by #N` in a body is documentation. The **GitHub issue-dependency
relationship** is the machine-readable fact, and it is what makes a slice
runnable or not. Both may exist; the relationship wins.

## Label charter

`scripts/label-registry.mjs` is the machine-readable source of truth for this
charter. The table deliberately spells out every canonical member so the script
battery can fail when the documentation, issue forms, or labeler drift.

| Family | Purpose | Rule |
|---|---|---|
| **Control** | drives workflow, issue routing, or orchestrator behavior | `ci-circuit-repair`, `decision`, `dispatch:flush-window`, `dispatch:platform`, `dispatch:platform-return`, `full-ci`, `preview`. Load-bearing; never prune without changing the consumer. |
| `area:*` | owning bounded context | `area:auth`, `area:catalog`, `area:checkout`, `area:channels`, `area:collections`, `area:commercial-terms`, `area:design-system`, `area:discovery`, `area:fulfillment`, `area:identity`, `area:infrastructure`, `area:inventory`, `area:marketplace`, `area:marketplace-web`, `area:notifications`, `area:ops`, `area:ordering`, `area:payments`, `area:platform-runtime`, `area:pricing`, `area:public-presence`, `area:settlement`, `area:support`, `area:tax`. Operational ownership is advisory coverage, not a 1:1 context-directory map. |
| `kind:*` | nature of the work | `kind:ops`, `kind:product`, `kind:security`, `kind:tech-debt`, `kind:test`. Epics use the native **Epic** type. |
| `priority:*` | dispatch rank | `priority:p0`, `priority:p1`, `priority:p2`, `priority:p3`. On slices only. |
| `risk:*` | a named risk to call out | `risk:data-quality`, `risk:policy`, `risk:provider`, `risk:semantic-authority`. |
| `status:*` | lifecycle exceptions | `status:follow-up-after-first-slice`, `status:needs-operator`, `status:needs-replan`, `status:tracking-only`. |

**Banned:** per-workstream `phase:*`, `stage:*`, `series:*`, `tier:*` families.
Every one of these was created for a single workstream and outlived it — 55 of
them accumulated across finished June milestones and had to be swept. Sequencing
inside a workstream is what an epic's chain DAG is for.

`full-pr-battery` is not a live or registered label. Its existing
`platform-pr.yml` condition is therefore inactive rather than an alternate
charter member.

Before creating a label, ask: will this still mean something after the work that
prompted it ships? If no, it belongs in the epic body.

## Refined vs. backlog

**Refined ≡ classified.** `scripts/backlog-classify.mjs` is the executable
definition used by the roadmap and delivery-board status jobs. An issue is
classified only when all of these hold:

- state is open;
- native issue type is not `Epic`;
- it has none of `status:tracking-only`;
- it has an executable committed outcome milestone (not a candidate,
  `Deferred / Incubation`, or `Operations`); and
- it has at least one label from each of `priority:*`, `area:*`, and `kind:*`.

Unknown or malformed inputs fail closed. `status:tracking-only` issues are
continuity records, not backlog; generated status reports them separately and
the board sync projects them to the non-executable `Tracking` status.

- **Refined / classified** — passes the current classification gate.
- **Backlog** — captured but not classified. Normal for far-horizon work.

## Delivery-board Status is derived, never hand-written

The board's **Status** field is a projection of facts that already live on the
issue. `scripts/project-status-sync.mjs` recomputes it; agents and operators
create the *inputs* (native issue type, `status:tracking-only`, milestone,
labels, dependencies, closure reason) and never hand-write a derived Status.
Hand-setting one is not durable: the next sync overwrites it. In particular, a
native **Epic** projects to `Epic` and a non-Epic carrying `status:tracking-only`
projects to `Tracking`.

The derivation is total — every issue on the board resolves to exactly one
status. Project Status Sync is manual only. A refresh recomputes the board
from current GitHub data; it is not required to start or finish work.
Precedence, first match wins:

| # | Fact | Status |
|---|---|---|
| 1 | closed as completed | `Landed` |
| 2 | closed as not planned or duplicate | `Canceled` |
| 3 | native type **Epic** | `Epic` |
| 4 | non-Epic carrying `status:tracking-only` | `Tracking` |
| 5 | open native blocking dependency | `Blocked` |
| 6 | classified (`refined ≡ classified`) | `Refined` |
| 7 | otherwise | `Backlog` |

Any other closure reason fails closed rather than guessing. Row 3 outranks row
4: the *form* of the work is authoritative. Labels never make an issue an
Epic, so a native **Slice** takes rows 4–7 like any other non-Epic.

`Epic` and `Tracking` are **non-executable** statuses. They are never dispatch
candidates, and a normal slice wrongly placed in either is corrected back to
`Backlog`, `Refined`, or `Blocked`.

`In lane`, `In review`, and `Landed` are **controller-owned** while present on
an open executable issue: the sync preserves them rather than seizing an active
lane. Open Epics and tracking-only records always return to `Epic` and `Tracking`
until closed. An explicitly reopened terminal item also returns to derived
ownership. Preservation is not a claim that the lane state is still live —
[#6560](https://github.com/chase-sets/chase-sets/issues/6560) owns proving and
clearing stale lane ownership.

The board's option IDs live in the `DELIVERY_STATUS_OPTION_IDS` repository
variable, never in code or in a skill. The sync requires a non-empty option ID
for every derived and terminal status and fails before it reads or writes
anything when one is missing.

Parent attachment is **reported, not gating**: the roadmap shows classified
issues with no native parent per wave and in total, but `hasParent` does not
change classification. Attach a slice to its capability epic whenever one owns
its acceptance. A future parent-or-standalone gate, including any possible
`status:standalone` vocabulary, would require a new fixed-scope decision and
implementation; [#6174](https://github.com/chase-sets/chase-sets/issues/6174)
explicitly records that this flip is not current behavior or part of its
controller-alignment work.

Refinement is pulled forward wave by wave, not applied to the whole corpus
(anti-ratchet). Do not mass-refine; refine the next wave's worth.

### Closure and supersession

Judge a replacement over the whole successor set. When it is `full`, the
planner closes the predecessor in the same registration pass as `duplicate`
when scope is identical or `not planned` otherwise, with one comment naming the
successor set; each successor names the predecessor in its `### Supersedes`
section, and the planner never waits for a successor to land. When it is
`partial`, the planner removes only the dropped criteria in place and records
the successor set; partial supersession never adds `status:needs-replan`. A
closed `not planned` or `duplicate` predecessor is orphaned when at least one
issue names it `full` and every such issue is itself closed `not planned`; the
planner who closes the last such successor reopens the predecessor or files a
new issue naming it `full`.

Every new non-Epic, including host and review follow-ups, gets a home after a
duplicate search: a committed milestone, Candidate capabilities, or Operations
for machine-generated incidents. `Deferred / Incubation` is used only on
Todd's explicit deferral; Epics stay unmilestoned and write-once, and
superseding an Epic takes a superseding comment, plus closure when it is
`full`.

### Controller consumer

The reviewed installed milestone-orchestrator is an out-of-band consumer of the
same shared outcome policy. Ship its contract update with a consumer-compatible
repository release; activate candidate/reordered metadata only after those
consumers are available. Record the exact release and live migration on the
program roadmap. Existing active lane ownership survives a portfolio update.

Readiness receipts bind the milestone's node identity, number, title, description,
and state as well as the issue revision. A receipt consumer supplies those live
milestone values in `currentRevision.milestone`; a metadata-only change makes the
receipt stale. Regenerate older receipts that lack the milestone authority fields
before dispatch. Editing a milestone does not reliably change an issue revision.

## Rollup and progress

Two numbers per wave, both generated:

1. **Epic contribution completion** — share of the outcome's contributing
   epics whose children in that outcome are closed. Full capability completion
   remains on the Epic; later-outcome children do not hold this contribution open.
2. **Slice burn-up** — closed vs. total *including newly added*. This makes
   scope growth visible; a raw "issues remaining" count hides it, which is how
   one wave grew 29% unnoticed.

Issue counts alone are not progress: slices vary by an order of magnitude in
size.

### Derived completion forecast

Completion forecasting is owned by #7465.

## Scheduling mechanisms

- **Milestone** owns finite acceptance, membership, terminal evidence and scope.
- **Outcome order** is agent-owned order across all committed outcomes, with
  Todd steering taking precedence. Committed outcomes compare by their outcome
  `order` alone, across tracks, then by milestone number; track names never
  decide rank. Track remains a label for the per-track pull window. Two ranked
  committed outcomes with the same `order` are an `OUTCOME_ORDER_TIE` defect: the
  tie is broken by milestone number and never fails the ranking. Outcome order
  is independent of title, creation order and dates. The board's `Outcome order`
  Number field is a sync-owned display projection of the same comparison
  (`compareOutcomeOrder`); configure its field ID in
  `DELIVERY_OUTCOME_ORDER_FIELD_ID`. The projection ranks committed outcomes in
  `chase-sets/chase-sets` only and clears Outcome order on other-repository rows.
  Agents edit the milestone authority, never this projection. Sort the execution
  view by Outcome order, then Dispatch rank.
- **Blocker** is a native correctness edge, never a scheduling opinion.
- **Dispatch rank** is agent-maintained issue order inside the selected outcome.
  Agents refresh it when steering, blockers, or gate progress materially changes.
  Closed and tracking-only records are not ranking candidates. The proposed
  derived scorer remains owned by #7450; it must preserve current steering
  before becoming the writer of this field.
- **Priority** expresses operational urgency: p0 interrupts an active lane only
  for an evidenced emergency; p1 wins an otherwise equal next-lane choice; p2
  is ordinary work; p3 is opportunistic. A future acceptance requirement is not
  p0 merely because the future outcome needs it.

`dispatch:flush-window` requires a drained merge queue with no sibling pull
request against the file being split.

## Selection (the orchestrator contract)

`scripts/next-work.mjs` is the computed Selection. It reads live GitHub facts
in one paced, read-only pass and reports the ranked runnable frontier as
`next-work/v1` (text, or JSON with `--json <path>`). Every open issue is either ranked once or counted
once under its first exclusion reason (`EPIC`, `TRACKING_ONLY`, `PLATFORM_HELD`, `NO_MILESTONE`,
`NOT_COMMITTED_OUTCOME`, `EXCLUDED_MILESTONE`, `BLOCKED`). Each ranked issue
carries one action (`operator-wait`, `replan`, `planning-repair`, `decide`,
`pr-open` or `implement`) and belongs to one **lane class**: `product` is
`kind:product`; `ops` is `kind:ops` or a title starting `[controller]`; `other`
is everything else. `--exclude-milestone` takes the platform-owned milestones.
`--check` exits 1 when the report has defects, such as an `OUTCOME_ORDER_TIE`;
incomplete facts exit 2 and write no file.

1. Exclude Epics, tracking-only records, platform-held or platform-return issues
   (`PLATFORM_HELD`), candidates, Deferred / Incubation and
   Operations. Preserve existing ownership for active lanes.
2. Apply current Todd steering from each milestone's steering marker, then take
   the computed Selection: each lane class is ranked by marked outcomes first,
   then outcome order and milestone number, Dispatch rank
   (missing last), priority p0 to p3 (missing last), dependency unlock count
   (descending) and issue number. An evidenced p0 emergency may run ahead of
   its rank only with a recorded `p0-emergency` reason (#9946). The per-track
   committed pull window from `scripts/dispatch-window.mjs` uses the same
   milestone policy; never derive title order again.
3. Within an outcome, Dispatch rank, then priority and native dependency
   topology order the work. Agents update ranks; Todd never has to supply them.
4. Open native blockers make a slice unrunnable. Entry and terminal evidence
   gates cannot run before the state they observe exists. External operator
   windows are queued outside implementation lanes.
5. Be work-conserving across safe committed outcomes and eligible tracks. A
   necessary enabling slice can run ahead with its blocker relationship named.
   Candidate scope becomes eligible only after the agent explicitly promotes a
   finite outcome with its gate and placement recorded.
6. Spread concurrent lanes across disjoint footprints. Serialize conflicting
   page, schema, contract, event, localization and deployment changes. Use the
   shared deploy lane without idling independent implementation.
7. Finish and close a committed outcome when all admitted required work and
   terminal evidence are accepted. Reconcile tracking predecessors and give
   optional remainder an explicit destination; never silently drop acceptance
   or close a milestone merely because its forecast or percentage looks done.

## Replanning

Agents handle intake and genuine new blockers immediately. Re-rank the whole
portfolio at most weekly, and make each review finish, promote, defer or
re-sequence something concrete. No new ceremony is required for ordinary
placement. Record material scope changes, preserve native links and steering,
and refine only the near-term work the delivery frontier can consume.
