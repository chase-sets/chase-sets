# Public Presence waitlist email projection runner

A native Rust port of Public Presence's waitlist email projection
(`public-presence-waitlist-transactional-email-projection`). Its two
subscriptions, both named `public-presence.waitlist-transactional-email`, run
under the group lease
`projection-group:public-presence.public-presence-waitlist-transactional-email-projection`,
in the manifest's order:

1. Public Presence's `public-presence.waitlist-signup-` streams (order 20)
2. Identity's `identity.account-` streams (order 21)

The worker's native host runs it as group `waitlist-email` when
`WORKER_NATIVE_PROJECTION_GROUPS` lists it; staging and production do, so the
TypeScript incumbent keeps running elsewhere. The pass, its recovery and the operator's
blocked-stream retry go through the shared projection runner. The tests pin the
projector, the intents, the signup id, the shared email definition, the outbox
enqueue, the worker graph and `context.json`, so a TypeScript change fails here
until it is mirrored.

## What it writes

Each fact becomes upserts into Public Presence's `notification_outbox`, whose
delivery id is the message's idempotency key:

- `public-presence.waitlist-signup.recorded`: four nurture emails, scheduled 0,
  3, 7 and 14 days after `recordedAt`, or after the fact's own time when none is
  stored.
- `public-presence.waitlist-signup.admitted`: one beta invitation naming the
  wave, available when the fact occurred.
- `identity.account.founders-window-opened`: one admission email, available from
  `betaAccessStartedAt`. The runner derives the signup id from
  `recipientEmail`, reads that signup's role, games, store link and inventory
  size, and asks for what a selling signup has not told yet. An account without a
  stored signup gets no email, nor in a replay that finds one.

A falsy email writes nothing. The signup emails' recipient is otherwise the
stored value as it is.

Each of these emails is news or an invitation, so it carries a link that stops
them and our postal address. The runner reads the address from the policy
`public-presence.waitlist-emails`, and logs a warning and writes nothing while
none is set. It then reads the recipient's row in
`public_presence_waitlist_email_choices`, or adds it with a new link key, and
writes nothing for an address that stopped these emails. Either way, and for an
account without a signup, it records the fact in
`public_presence_waitlist_email_withheld`. It reads that table before it queues
one, so no later replay sends what was withheld.

The links lead to the public site that `CHASE_SETS_PUBLIC_ORIGIN` names, or to
`https://chasesets.com` where it is unset, as on that site. A value that is not
an origin stalls the group. The worker passes its own value on.

A replayed or repeated fact upserts the same rows: a sent email keeps its
message, channel payload and schedule; others take the replayed message, the
earlier schedule and the larger attempt limit. `context.json` declares the group
`append-only-no-reset` at revision 1, so recovery replays both subscriptions
over the outbox and truncates nothing.

A replay only finds a sent email's row while the row exists. The outbox
retention sweep deletes `sent` and `failed` rows 30 days after their last
update, so a recovery or rebuild that reaches an older fact inserts a new pending
row, as the incumbent does. The dispatcher does not send it: a delivery created
30 days or more after its `source_occurred_at` is marked `failed` when it is
claimed. This runner writes both columns, so the rule covers its rows. A blocked
stream must be retried, or a stalled group handed back, within those 30 days if
its emails should still go out; see
`docs/architecture/postgres-retention-sweeps.md`.

The founders email depends on the signup row at the time the fact is applied. A
rebuild rewrites a pending email from the row as it is then, and writes none
where the signup is gone, as the incumbent does.

## Differences from the incumbent

A handler that throws quarantines the stream on both sides: a recorded signup
date that is empty or not a date, a window date that is absent, empty or not a
date, and an `email` or `recipientEmail` that is not a string or not an email
address.

Each of these stalls the group without writing an email, so it needs a handback
to pass; the incumbent applies the fact. A stall leaves one `transient` ledger
row for it:

- A payload that is not an object. The incumbent's page read refuses it too.
- A signup id that is an object or array.
- A date in a form the port does not evaluate, such as `1 Dec 2026` or a date
  without a time, or a
  `recordedAt` or window date that is a number, boolean, object or array. A null
  window date also stalls.
- A wave stored as a string that is not a plain decimal integer, such as `0x10`,
  or as an object or array.
- An `email` or `recipientEmail` with a non-ASCII letter that lowercases to
  another, such as `É`. Rust and Node can carry different Unicode case tables,
  and the signup id and the unsubscribe link go by the lowercase address.

Public Presence's and Identity's commands record none of these; Identity stores
the address already in lowercase. The census before wiring should look for them.
A native replay or rebuild over history that holds a stalled fact stops at it
again and needs the same handback.

## Evidence and cutover

`waitlist-email-native-runner-parity.db.test.ts` runs the example binary against
the incumbent's group runner on separate schemas of one disposable database. It
compares every outbox column except the generated id (the two clock times are
checked for agreement, and a link key for the address it belongs to), both checkpoints, the ledger and quarantine through:

- schedules from stored, absent and offset times, escaping, a padded address, one
  that stopped these emails, each wave form, a repeated signup and filtered facts
- each founders profile, a padded address and an account without a signup
- handback in both directions
- a lost marker and an operator rebuild over a sent email, altered emails and
  another writer's row
- throws in both subscriptions, deferred facts and the operator's retries
- six of the stalls above, each with its handback
- a recovery that blocked streams keep from finishing

The cutover needs the census above, and the runbook's readiness fingerprint and
handback rehearsal like any other group. The native target role needs SELECT,
INSERT and UPDATE on `notification_outbox` and
`public_presence_waitlist_email_choices`, USAGE on the outbox's id sequence,
SELECT and INSERT on `public_presence_waitlist_email_withheld`, and SELECT on
`public_presence_waitlist_signups` and `platform_policy_documents`, as the parity
test grants.
