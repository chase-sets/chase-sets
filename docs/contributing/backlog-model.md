# Backlog Model

What milestones, epics, issue types and labels mean in this repository. To
ship a change, follow [Direct delivery](../../AGENTS.md#direct-delivery): start
with the outcome, check existing issues and PRs, and record only what another
person needs to understand the change or unblock it. Preserve accepted scope,
dependencies, operator approvals and existing holds. An issue lives in the
repository its change merges into. The board is a snapshot, not a live queue;
consult current issues, PRs and checks instead.

## Issue types

| Level | Lives in | Answers |
|---|---|---|
| **Outcome** | GitHub **milestone** | what outcome is usable next and which exit gates close it |
| **Epic** | GitHub issue, type **Epic** | what capability this completes |
| **Slice** | GitHub issue, type **Slice**, normally a sub-issue of its epic | what one change delivers |
| **Bug** | GitHub issue, type **Bug** | what is broken now |
| **Decision** | GitHub issue, type **Decision** | what must be decided before work can start |
| **Probe** | GitHub issue, type **Probe** | time-boxed evidence gathering, before a change or after it has landed |

The **native GitHub issue type is the form of the work and is authoritative.**
The native Epic issue type is the only Epic signal. `kind:*` is the *nature* of
the work: a Slice can be tech-debt; an Epic cannot be a Bug.

A Probe can close without a pull request once its own acceptance criteria are
met and an independent reviewer accepts the evidence. Its type does not
authorize an implementation result, staging/deploy verification, a provider or
operator claim, or an ongoing-monitoring result. Each Probe criterion names its
exact authority, captured artifact, lifecycle moment, and bounded
unknown/failure behavior; post-landing evidence is not collected before the
state it observes exists. Agents own preparation, execution, monitoring,
evidence, cleanup, and reporting under the
[operator boundary](../runbooks/operator-boundary.md#operator-boundary).

Headless registration uses `gh api --method POST repos/chase-sets/chase-sets/issues -f type=<Slice|Bug|Decision|Probe> ... --jq .type.name`.
Replace the type placeholder with the accepted work form and `...` with the
title, body, labels and milestone fields. `gh issue create` cannot set type.
Capture the create response and fail registration unless its native type
matches the requested name and `is_enabled` is true; never repair by PATCH.
Machine alerts use native `Bug`, including incidents in Operations.
Guard: `scripts/check-structure/issue-creation-type-contract.test.mjs`.

## Milestones

A milestone states one independently usable user- or operator-visible outcome.
Its description names the acceptance boundary and, in an `Exit gates:` clause
ending at `Canonical sequencing:`, the evidence issues that close it.

- A slice belongs to at most one milestone. Epics are **unmilestoned**; their
  children can contribute to different outcomes.
- Candidate milestones hold triaged future capabilities. Candidate does not
  mean canceled.
- `Deferred / Incubation` means deliberately parked, only on Todd's explicit
  deferral, with an activation trigger.
- `Operations` holds machine-generated incidents and delivery-health signals;
  these close when the condition clears.

Open milestones have `due_on: null`. A genuine external commitment belongs on
its owning gate issue.

A milestone description can carry one machine-readable comment, which the board
sync reads:

```html
<!-- outcome: {"version":1,"track":"commerce","order":100,"status":"committed"} -->
```

The four keys are exactly `version`, `track`, `order`, and `status`. Version is
`1`; track is a lowercase slug; order is a non-negative safe integer; status is
`committed` or `candidate`. The parser and comparator in
`scripts/milestone-policy.mjs` own this contract. Malformed or duplicate metadata
is an error, never a fallback to the title. A milestone without this metadata is
not an outcome, regardless of its title. Older descriptions can also carry a
`steering` comment; nothing reads it.

## Epics and dependencies

An epic is a capability and the parent of its slices. Its children are **native
GitHub sub-issues**; where a list in the body disagrees, the sub-issue links are
authoritative. One parent per slice: the epic that owns its *acceptance*. An
epic closes when its required children are closed and its closure condition is
met.

A blocker is a **native GitHub issue dependency**, never a scheduling opinion.
`Blocked by #N` in a body is documentation; the relationship wins.

Older epics name the strategy pillar they serve (`Serves: <pillar>`):

- **Marketplace liquidity** — buyers find it, sellers list it, it sells.
- **Seller margin & efficiency** — sellers keep more and work less per item.
- **Catalog truth** — the catalog says what is actually true about a card.
- **Trust & safety** — money, identity, and reputation are safe to rely on.
- **Delivery velocity** — the platform can be changed quickly and safely.

## Priority

Todd owns product prioritization
([#4388 ruling](https://github.com/chase-sets/chase-sets/issues/4388#issuecomment-5838628573)).
Todd decides which product outcome or pilot is the current priority, and whether
accepted product scope is added or dropped. Agents propose such a change as one
short question and keep delivering on the current priority meanwhile. Every other
planning and delivery decision stays with agents.

Do not interrupt running work to start another task. Nothing preempts a live
heavy-slot owner.

`priority:*` labels express operational urgency: p0 is an evidenced emergency;
p1 wins an otherwise equal choice; p2 is ordinary work; p3 is opportunistic. A
future acceptance requirement is not p0 merely because the future outcome needs
it.

## Label charter

`scripts/label-registry.mjs` is the machine-readable source of truth for this
charter. The table deliberately spells out every canonical member so the script
battery can fail when the documentation, issue forms, or labeler drift.

| Family | Purpose | Rule |
|---|---|---|
| **Control** | drives workflow or issue routing | `decision`, `dispatch:flush-window`, `dispatch:platform`, `dispatch:platform-return`, `full-ci`, `preview`. Load-bearing; never prune without changing the consumer. |
| `area:*` | owning bounded context | `area:auth`, `area:catalog`, `area:checkout`, `area:channels`, `area:collections`, `area:commercial-terms`, `area:design-system`, `area:discovery`, `area:fulfillment`, `area:identity`, `area:infrastructure`, `area:inventory`, `area:marketplace`, `area:marketplace-web`, `area:notifications`, `area:ops`, `area:ordering`, `area:payments`, `area:platform-runtime`, `area:pricing`, `area:public-presence`, `area:settlement`, `area:support`, `area:tax`. Operational ownership is advisory coverage, not a 1:1 context-directory map. |
| `kind:*` | nature of the work | `kind:ops`, `kind:product`, `kind:security`, `kind:tech-debt`, `kind:test`. Epics use the native **Epic** type. |
| `priority:*` | operational urgency | `priority:p0`, `priority:p1`, `priority:p2`, `priority:p3`. On slices only. |
| `risk:*` | a named risk to call out | `risk:data-quality`, `risk:policy`, `risk:provider`, `risk:semantic-authority`. |
| `status:*` | lifecycle exceptions | `status:follow-up-after-first-slice`, `status:needs-operator`, `status:needs-replan`, `status:tracking-only`. |
| `program:*` | work of one named program | `program:corten-migration`. |
| `audit:*` | issues changed by one dated roadmap review | `audit:2026-12`. |

**Banned:** per-workstream `phase:*`, `stage:*`, `series:*`, `tier:*` families.
Every one of these was created for a single workstream and outlived it — 55 of
them accumulated across finished June milestones and had to be swept. Sequence
work inside a workstream with native issue dependencies.

`full-pr-battery` is not a live or registered label. Its existing
`platform-pr.yml` condition is therefore inactive rather than an alternate
charter member.

Before creating a label, ask: will this still mean something after the work that
prompted it ships? If no, it belongs in the epic body.

## Refined vs. backlog

**Refined ≡ classified.** The manual board sync uses `classified` in
`scripts/backlog-classify.mjs`. It is a board label, not a condition for starting
work. An issue is classified only when all of these hold:

- state is open;
- native issue type is not `Epic`;
- it does not carry `status:tracking-only`;
- it has a committed outcome milestone (not a candidate,
  `Deferred / Incubation`, or `Operations`); and
- it has at least one label from each of `priority:*`, `area:*`, and `kind:*`.

Unknown or malformed inputs fail closed. `status:tracking-only` issues are
continuity records, not backlog. A missing parent does not change
classification.

## Delivery-board Status is derived, never hand-written

The board's **Status** field is a projection of facts that already live on the
issue. An operator with authorized project access can run
`scripts/project-status-sync.mjs` locally; there is no Actions workflow. It is
not required to start or finish work. It overwrites a hand-set Status. In
particular, a native **Epic** projects to `Epic` and a non-Epic carrying
`status:tracking-only` projects to `Tracking`.

Every issue on the board resolves to exactly one status. First match wins:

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
4: the *form* of the work is authoritative. Labels never make an issue an Epic.

The sync preserves `In lane`, `In review`, and `Landed` on an open issue that is
neither an Epic nor tracking-only, unless the issue was explicitly reopened from
a closed status. `In lane` and `In review` are leftovers of a retired process,
not a claim that someone is working on the issue.

The board's option IDs live in the `DELIVERY_STATUS_OPTION_IDS` repository
variable, never in code. The sync requires a non-empty option ID for every
derived and terminal status and fails before it reads or writes anything when
one is missing.

The board's `Outcome order` Number field (`DELIVERY_OUTCOME_ORDER_FIELD_ID`) is
also written by the sync. It ranks committed outcomes in `chase-sets/chase-sets`
by `order` alone, across tracks, then by milestone number
(`compareOutcomeOrder`). Edit the milestone description, never this field.

## Closing a replaced issue

When other issues replace an issue completely, close it as `duplicate` if the
scope is identical or `not planned` otherwise, with one comment naming the
replacements. When they replace only part of it, remove the dropped criteria and
name the replacements in a comment. If either would drop accepted product scope,
leave the issue unchanged and ask Todd one product question.
