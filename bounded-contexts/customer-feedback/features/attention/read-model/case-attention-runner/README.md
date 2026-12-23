# Customer Feedback case attention projection runner

The opt-in `native-postgres` feature runs one leased pass of
`customer-feedback-case-attention-projection` (source and target Customer
Feedback, subscription
`customer-feedback.customer-feedback-case-attention-projection` version 1,
revision 1, checkpoint
`customer-feedback-case-attention-projection:customer-feedback:v1`), its
leased truncating reset and replay and the operator's blocked-stream retry.
Its tests pin its settings to Customer Feedback's worker-graph contract and
`context.json`, its handler set to the case runtime's registration, its
statements to the incumbent's text and its triage times to
`feedbackAttentionRule`, with a fingerprint of the whole incumbent handler
file. This crate has no worker selection, grant, readiness, wake, session or
serving change.

It also runs `customer-feedback.attention-digest`, the leased job described
under [The attention digest](#the-attention-digest).

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. The group reads the nineteen `customer-feedback.case.*` facts
and the two `customer-feedback.attention.*` digest facts. Each becomes the
incumbent `buildFeedbackAttentionProjectionHandlers`' statement, if it has
one, in the pass's transaction:

1. `attention-requested` inserts the attention row, or reactivates it under
   the `last_stream_version` guard, with its triage due time.
2. `assigned`, `unassigned`, `priority-set`, `due-date-set`, `triaged`,
   `closed` and `reopened` are the incumbent `update` over
   `customer_feedback_case_attention` by case, guarded by
   `last_stream_version`.
3. `attention-delivery-outcome-recorded` records the delivery by attention
   id, stamped with the fact's `actedAt`.
4. `digest-requested` inserts the digest run, kept on conflict, and
   `digest-delivery-outcome-recorded` records its delivery, unguarded, as the
   incumbent does.
5. `opened` and the other case facts write nothing; they are still applied
   and recorded in the ledger.

The binds are node-postgres's over the passthrough payload: strings as
themselves, numbers and booleans through `String`, `undefined` and `null` as
SQL NULL. The incumbent's own expressions are reproduced as JavaScript
evaluates them:

- `ownerId ? "pending" : "no-recipient"` and the same over
  `recipientUserId` use JavaScript truthiness;
- `triageDueAt(actedAt, priority)` adds the rule's minutes for the priority
  (60, 240, 1,440 or 2,880) to `Date.parse(actedAt)` and renders
  `toISOString`, reading the time forms the shared runner's `time` module
  evaluates;
- `items.length` is an array's length, a string's UTF-16 length, an object's
  own `length` member, or `undefined` on a number or boolean;
- `updated_at` on the case updates is the fact's `event.timing.recordedAt`
  text; the stream version is the fact's.

A priority that names no rule entry (including an inherited member such as
`constructor`), an `actedAt` V8 reads as NaN, and a missing or `null`
`items` throw in the incumbent and quarantine the stream on both sides. The
throw comes before any bind is sent, so it wins over a bind this port would
stall on. A permanent PostgreSQL rejection (a check constraint, a NOT NULL
column, an unparsable time or number) quarantines too, and a transient
SQLSTATE retries, as the incumbent's does. The plan is `plan` in
`src/lib.rs`; the statements run in `src/postgres.rs`, each checked for its
placeholder count and for types sent as text.

The reset is the group's `truncate-owned-tables` over its two tables, through
the shared runner's `truncate_owned_tables`; a foreign key into either from
outside the group refuses it.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to
pass; the incumbent applies the fact, or quarantines it when PostgreSQL
refuses its statement:

- a payload that is not an object (the incumbent's page read refuses it
  itself);
- a bind that is an array or object (node-postgres sends a PostgreSQL array
  literal or `JSON.stringify` text in JavaScript's member order), and a
  priority that is an array, whose string could name a rule entry;
- an `actedAt` on `attention-requested` outside the evaluated time forms
  (V8's legacy parser), or a triage due time past year 9999, which
  `toISOString` renders with an expanded year;
- a number beyond the double range (`1e400`) in a fact payload, which does
  not parse.

The case and attention deciders write none of these. The census before
wiring should look for them.

## Evidence and cutover

`case-attention-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares every column of both tables (times as stored
text), the ledger and quarantine through every fact type, the triage times
and truthiness renderings, replays and stale versions, handback in both
directions, truncate and replay, operator rebuild, a foreign-key dependent,
the handler's throws and PostgreSQL rejections with their retries, and the
stalls. The native checkpoint is pinned through the receipts; the two sides'
checkpoints are not compared.

The cutover needs the runbook's readiness fingerprint and handback rehearsal
like any other group. The attention queue, the staff digest and the
attention route's delivery metrics (`attention/read-model/queries.ts`) read
these tables, so a native stall or handback lag delays them. While a reset
truncates and replays, the tables are partial, so the queue and digest health
show only the attention rows replayed so far; the incumbent's reset has the
same window.

## The attention digest

`postgres::digest::run_digest` is one leased pass of
`customer-feedback.attention-digest`, claimed at the interval the worker
configures. It reads the attention queue as it stood at the end of the last
whole window (the interval in minutes, at least one, aligned to the epoch): at
most five hundred cases, those with active attention of their own and those
past a deadline. It then appends one `digest-requested` fact for each owner's
cases, and one for each member of the team for the cases without an owner. The
`case-attention` group projects those facts, and Notifications delivers them.

A digest lists at most 25 cases, by priority, due date and case id. Its stream
is named by a hash of its window, group and recipient, so a digest that was
requested already is left alone, whichever runtime requested it.

The host is told the team's user ids with the job's other settings
(`address_team`), once and before its first pass. A pass without them fails
instead of recording a digest for nobody.

It differs from the incumbent in three ways:

- When another run requests a digest between this one's read and its append,
  the pass fails there. The incumbent counts the digest as requested and goes
  on. The job's lease keeps two runs apart, so this takes a run that outlived
  its lease.
- A pass starts no further digest once half of its 60 seconds have gone. The
  incumbent has no such limit.
- A due date in the year 9999 or later sorts before a case without one, and
  ids sort by code point instead of UTF-16 code unit. Neither changes who is
  told, only the order and so which 25 cases a longer digest lists.

The digests a pass leaves out in the first two are not requested for that
window. The next window's digests list every case that still needs attention.

`attention-digest-native-runner-parity.db.test.ts` compares the appended
events, stream heads, row counts and schedules with the worker's own runner
over the same rows.

The target role needs SELECT on `customer_feedback_feedback_cases` and
`customer_feedback_case_attention`, SELECT and INSERT on
`event_store_events`, SELECT, INSERT and UPDATE on `event_store_streams` and
the events sequence. The control role needs the lease tables and
`platform_scheduled_runners`.

Before a cutover, time the queue against the job's 15 second statement limit.
