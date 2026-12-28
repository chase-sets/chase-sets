# Public Presence API

Seven reads: what visitors see of the waitlist and the promo bar, and what the staff who look after both
see. They are for the [native platform API](../../../../../deployables/platform-api/native/README.md). The
TypeScript routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `public-presence`. Both read
the same tables, so requests may be split between them. Nothing here writes.

| Route below `/api/public-presence` | Needs | Handler |
| --- | --- | --- |
| `GET /waitlist/count` | nothing | `waitlist.rs` |
| `GET /waitlist/{signupId}/referral-summary` | nothing | `standing.rs` |
| `GET /promo-bar-messages` | nothing | `promo.rs` |
| `GET /admin/waitlist` and `/admin/waitlist/metrics` | `public-presence.view` | `waitlist.rs` |
| `GET /admin/waitlist/campaign-analytics` | `public-presence.view` | `campaign.rs` |
| `GET /admin/promo-bar-messages` | `public-presence.view` | `promo.rs` |

`waves.rs` reads the policy of the waves for `/metrics`, and `addresses.rs` counts who asks for a
`/referral-summary`.

## What the host relays

1. `GET /policy-values`, which is put together from the policies of other contexts and names its own
   `Cache-Control`.
2. `GET /admin/waitlist/export`, which answers with a file.
3. Every `POST`, `PUT` and `DELETE`.

A test fails when the context has a `GET` that is neither served nor in this list.

## Database access

The host reads `DATABASE_URL_PUBLIC_PRESENCE`. Its login needs `SELECT` on:

1. `public_presence_waitlist_signups` and `public_presence_promo_bar_messages`.
2. `platform_policy_documents`.
3. `event_store_events`, for a signup that has no row yet.
4. `event_projection_blocked_streams`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.

With `READ_CONSISTENCY_HANDLED_EVENTS_ENABLED` it also needs what the host's README lists for that setting.
The projection behind the waitlist's mail reads Identity too, so a read after a write of Identity's then
looks into Identity's `event_store_events`.

## What it refuses and what it keeps

1. A page of signups has 1 to 500 rows, 100 unless asked. A limit out of range is held within it, and an
   offset below 0 is 0. What is then no whole number, or is 2^63 or more, is 400 `invalid_query`, where
   the TypeScript answers 500.
2. A `role` or an `interest` that is empty or `all` lets everything through, and one nobody has lets
   nothing through. `search` looks for a part of the address, in any case. `sort=referrals` begins with who
   brought most, and any other value is as if it were absent.
3. What a release check signs up with is in no list, count or line. A `search` for its whole address finds
   it, and nothing else.
4. The count is rounded down to 25, and is null below that. Each host keeps it for 60 seconds, so two
   hosts may tell two counts for that long.
5. Everyone stands in the order they signed up. Each of up to ten referrals is worth ten places of that
   order, and whoever comes level with an earlier signup stays behind it. A signup that is recorded and has
   no row yet is told without a place.
6. An address may ask for a `/referral-summary` 60 times in 10 minutes, and is then answered 429
   `rate_limited`. An id that cannot be one counts too. Each host counts for itself, and no policy changes
   the limit.
7. `/admin/waitlist` waits for `public-presence-waitlist-projection` where a read names the writes it must
   see, and all others for every projection of the context. The permission is checked first, where the
   TypeScript waits first.
8. The TypeScript host has a wait of its own for `/admin/waitlist`, of up to 900 ms with a look every 50.
   Here `READ_CONSISTENCY_TIMEOUT_MS` and `READ_CONSISTENCY_POLL_INTERVAL_MS` hold for every route.
9. The waves are those of the policy `public-presence.beta-waves`. Without a document in force they are
   as they were at launch. Of two in force the one that begins last holds, then the one revised last.
10. The policy is read again for every request. The TypeScript API keeps it for up to a second, and after a
    failed read tells the last one it kept, where this host answers 500.
11. A document in force that holds no such waves is 400 `validation_failed`, as in the TypeScript, and one
    with a value nobody can take for a number is 500. A day in a form that only JavaScript reads is taken
    for one, and is not compared with the others. The TypeScript stores none.
12. The numbers of the campaign come from one statement, and the channels from a second.
13. A message whose time is infinite is 500, as in the TypeScript. One after the year 9999 is 500 too, where
    the TypeScript tells it. Nothing writes either.
14. A signup at an infinite time makes every `/referral-summary` 500, where the TypeScript answers. Nothing
    writes one.

## Proof

`deployables/platform-api/__tests__/native-public-presence-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It compares
the status, headers and body of each answer. It is run like the one for
[Collections](../../../../collections/features/saved-lists/api/collections-api/README.md#proof), on a
cluster of its own.
