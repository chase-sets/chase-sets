# Reported content queue projection runner

The opt-in `native-postgres` feature runs one leased pass of
`reported-content-queue-projection` (target Platform Operations, subscription
`platform-operations.reported-content-queue-projection`, revision 1) over its
three members under the group lease
`projection-group:platform-operations.reported-content-queue-projection`:

1. Identity (checkpoint `reported-content-queue-projection:identity:v1`):
   `identity.account-profile.report-submitted`.
2. Marketplace (checkpoint
   `reported-content-queue-projection:marketplace:v1`):
   `marketplace.report.submitted`, `marketplace.listing.auto-unlisted` and
   `marketplace.listing.operator-unlisted`.
3. Platform Operations (checkpoint
   `reported-content-queue-projection:platform-operations:v1`):
   `platform-operations.reported-content.action-recorded` and
   `platform-operations.reported-content.acknowledged`.

All three have order 59. A blocked stream stops only the members of a later
order, so a report that cannot be read holds back its own stream and not the
operators' decisions on other targets. No member needs another's facts first:
an action or an acknowledgement keeps a page without a report until the report
comes. An unlisting of a listing that has no page changes nothing, so one that
arrives while the listing's report is blocked is not on the page after a retry,
as before the members shared an order.

It also runs the group's replay-only reset-and-replay recovery over the three
subscriptions and the operator's blocked-stream retry on any member. Its tests
pin its settings to Platform Operations' worker-graph contract and
`context.json`, its statements to the incumbent's text, and the incumbent
sources it ports by fingerprint. The host serves it as the `reported-content`
group, off unless the worker lists it.

The shared runner owns the sessions, lease, transaction, application ledger,
quarantine and realtime outbox. Each fact becomes the steps the incumbent
handler awaits, in its order and in the pass's transaction:

- A report upserts its target's page, unless the page already holds that
  report, and refreshes the target.
- An automatic or operator's unlisting updates the listing's page if there is
  one. The listing is the stream's id without its prefix.
- An operator's action sets the status its target and action map to, appends
  to the page's action history and refreshes the target. An acknowledgement
  appends to the page's acknowledgements and refreshes it.
- Every fact then records the attention queue's invalidation under its
  member's name, whether or not a statement matched a row.

A refresh is `refreshReportedContentResponses`: it reads the target and the
same owner's other targets, derives each response state and writes it with a
compare-and-swap on `response_version`, reading again after a lost one and
giving up after eight. The state (`src/response.rs`) is the severity, the
start, the first acknowledgement of that start, whether the response is open,
and its deadlines. The policy (`src/policy.rs`) holds the severity of each
reason, the priority of an owner with two earlier dispositions in 180 days,
and the deadlines: staffed hours, 09:00 to 17:00 America/Chicago on federal
business days, except a high severity's disposition, which is due at the same
local time the next day. A reason the policy does not name, a start before 1970
and a deadline that falls in the hour daylight saving skips leave the policy
incomplete, as they do in the incumbent.

The closed payload readers the incumbent calls (`src/facts.rs`) refuse a
record on both sides, which quarantines its stream. So does a value PostgreSQL
rejects, such as a historical threshold that is not an integer. Values are
bound as node-postgres sends them. The `jsonb` binds differ only in member
order, which `jsonb` does not keep.

## Differences from the incumbent

The incumbent's worker runs the members of one order at the same time, each in
its own transaction, so its handlers take one advisory lock for the queue
before they touch a page. This runner takes its members one after another under
the group lease and does not take that lock. How often a page changed
(`response_version`) and which fact is the realtime topic's newest depend on the
order the facts were applied in, so those two can differ.

Each of these stalls the member without writing, so it needs a handback to
pass; the incumbent applies the fact or quarantines it:

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- an array or object where a historical automatic unlisting (one without an
  enforcement) binds its time, report or threshold;
- an acknowledgement time in a form the shared runner's `time` module does not
  evaluate: it reads a date and time with seconds and a zone, where `Date.parse` reads more;
- a time in a year before 1000;
- a response that starts from 1970 through 2006 or from 9999 on. The incumbent
  reads Chicago's older daylight-saving rules from the runtime's zone data,
  and this port carries the rule in force since 2007;
- a stored page whose reports or acknowledgements hold a time or shape this
  port does not read. A refresh reads every target of the owner, so one such
  page stalls the facts about that owner's other targets too.

The commands behind these facts write none of them. The census before wiring
should look for them, in the stored events and in the stored pages.

## Evidence and cutover

`reported-content-native-runner-parity.db.test.ts` runs the example binary
against the incumbent's group runner on separate schemas of one disposable
database, with each source's facts in its own schema and role at positions
that do not overlap. It compares every column of the pages, the realtime
outbox and its topic heads (except the two differences above), the three
checkpoints, the ledger and quarantine through:

- every reason a profile report may state, listing reasons the policy names
  and does not, merged and redelivered reports, and unlistings
- starts on a holiday, a weekend, both daylight-saving changes, the year's end
  and before 1970
- every action of every target, facts that arrive before their report,
  acknowledgements, and reports that reopen a target or leave it closed
- an owner's earlier dispositions, whichever fact comes last
- handback in both directions, and three of the stalls above with theirs
- the readers' and PostgreSQL's rejections and blocked streams of each member
- decisions on other targets while a report of Marketplace, then also one of
  Identity, is blocked
- recovery: a lost marker, an operator rebuild, member retries and a reset
  with blocked streams

A replay runs over the pages it keeps, on both sides: the reports are already
there, so it raises `response_version` and applies each unlisting and action
again in order.

The group is required during bootstrap, and Marketplace is an optional source
mounted only when present. The native host can serve the group only where all
three are mounted. Its cutover needs the runbook's readiness fingerprint,
bootstrap ordering and handback rehearsal like any other group.

Commands read these pages: `acknowledge` and `recordModerationAction` in
`../../api/runtime.ts` refuse a target the queue does not hold, and an
acknowledgement takes its start from the page. A stall delays those decisions
as well as the operator queue.
