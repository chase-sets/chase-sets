# Public Presence API

Nine reads and seven changes: what visitors see of the waitlist, the promo bar and the policies the help
pages cite, what the staff who look after the first two see, the messages they put up, what a seller on the
waitlist says they have, and the waves that are let in. They are for the
[native platform API](../../../../../deployables/platform-api/native/README.md). The TypeScript routes stay,
and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `public-presence`. Both read and write the same tables, so
requests may be split between them. `PLATFORM_API_NATIVE_EXCEPT` hands single routes back, such as
`PUT /api/public-presence/admin/promo-bar-messages/{messageId}`.

| Route below `/api/public-presence` | Needs | Handler |
| --- | --- | --- |
| `GET /waitlist/count` | nothing | `waitlist.rs` |
| `GET /waitlist/{signupId}/referral-summary` | nothing | `standing.rs` |
| `GET /promo-bar-messages` | nothing | `promo.rs` |
| `GET /policy-values` | nothing | `policy_values.rs`, with [`native-policy-values`](../../../features/help/api/native-policy-values) |
| `GET /admin/waitlist` and `/admin/waitlist/metrics` | `public-presence.view` | `waitlist.rs` |
| `GET /admin/waitlist/export` | `public-presence.view` | `waitlist.rs` |
| `GET /admin/waitlist/campaign-analytics` | `public-presence.view` | `campaign.rs` |
| `GET /admin/promo-bar-messages` | `public-presence.view` | `promo.rs` |
| `POST /admin/promo-bar-messages` | `public-presence.view` | `promo.rs`, with `message.rs` |
| `PUT` and `DELETE /admin/promo-bar-messages/{messageId}` | `public-presence.view` | `promo.rs`, with `message.rs` |
| `POST /admin/promo-bar-messages/{messageId}/activate` and `/deactivate` | `public-presence.view` | `promo.rs` |
| `POST /waitlist/{signupId}/cohort-quality` | nothing | `cohort.rs`, with `signup.rs` |
| `POST /admin/waitlist/waves/{waveNumber}/admit` | `public-presence.manage` | `admission.rs`, with `signup.rs` |

`waves.rs` reads the policy of the waves, and `addresses.rs` counts who asks for a `/referral-summary` and who
tells a `/cohort-quality`.

## What the host relays

A signup, a referral link and what a visitor did on the page.

A test fails when the context has a route that is neither served nor in this list.

## Database access

The host reads `DATABASE_URL_PUBLIC_PRESENCE`. Its login needs `SELECT` on:

1. `public_presence_waitlist_signups` and `public_presence_promo_bar_messages`.
2. `platform_policy_documents`.
3. `event_store_events`, for a signup that has no row yet.
4. `event_projection_blocked_streams`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.

It also reads `platform_policy_documents` at `DATABASE_URL_COMMERCIAL_TERMS`, `DATABASE_URL_SETTLEMENT` and
`DATABASE_URL_PLATFORM_OPERATIONS`, whose policies the help pages tell, and does not start without these.

For the changes of messages it needs `INSERT`, `UPDATE` and `DELETE` on `public_presence_promo_bar_messages`
besides, and for the other two:

1. `INSERT` on `event_store_events`, and `USAGE` on `event_store_events_global_position_seq`.
2. `SELECT`, `INSERT` and `UPDATE` on `event_store_streams`.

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
8. The wait of `/admin/waitlist` is up to 900 ms with a look every 50, as in the TypeScript host. The
   shared mounts hold that in `route-waits.json`. The other routes wait as long as the host is set to.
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
15. `/admin/waitlist/export` is a file of the first 500 signups that `/admin/waitlist` would list. It takes the
    same `role`, `interest`, `search` and `sort`, and passes over a page.

Of `/policy-values`:

1. What may be told is listed in `public-policy-value-whitelist.mjs`. After a change of it
   `node generate-permissions.mjs` in `native-policy-values` writes the list this host reads. A test fails until both
   are done.
2. Every policy is read as of one moment, twice for each request: for what holds, and for what comes next. Nothing is
   kept, and no part of a request chooses a policy or a time.
3. A document that is no such policy is 400 `validation_failed` in its owner's words, as in the TypeScript. One with
   a value no number can be made of, one without a value the pages tell, and a database that cannot be read are 500.
   Of several at once, either may be told.

Of a change of a message:

1. Each is one statement on one row, and no event. It waits for nothing, and of two at once the later one
   holds. A `PUT` replaces the whole message, but for its id and when it was made.
2. Whoever lost the answer may ask for a `PUT`, `/activate` or `/deactivate` again. A message made again is
   one more message, and one taken away again is 404.
3. A title is a text of 1 to 140 characters, or what JavaScript makes a text of. A description has up to 260, a
   link 240 and its label 80, and what is longer is cut. What is no text there counts as absent. A link
   begins with `/` or `https://`. Any other is 400 `validation_failed`, like everything refused below.
4. A `tone` that is not `info`, `success` or `warning` is `info`, an `isActive` that is no truth value is true,
   and a `displayOrder` that is no number is 100. A number loses its fraction, and one that does not fit in 32
   bits is refused.
5. A start or an end is a date of the calendar with a time and a zone less than a day away. It names a year from
   1000 to 9999, and is not after 9999 in UTC. The TypeScript takes the years before 1000 too, and counts 30
   February as 2 March.
6. A body that is no JSON or is `null` is refused for want of a title. The TypeScript takes half of a surrogate
   pair and a number no double holds.
7. A null character is refused before the database sees it, and so are a number that does not fit and a `title`
   or `displayOrder` with a `toString` of its own, in the words of the TypeScript.
8. What the database fails at is 500, in the general words of the host.

Of `/cohort-quality` and `/admit`:

1. Both read the signup's events, decide, and store at most one event more. They wait for nothing. When
   somebody else changed the signup meanwhile, nothing is stored and the caller is told so with 409 `conflict`.
   Whoever lost an answer may ask again, and nothing is stored twice.
2. What a signup sells is changed by whoever shows the `answersKey` it was answered with. The first event of the
   stream that the digest of the signup's address names holds a digest of the key. A signup nobody made, one from
   before these streams and a wrong key are refused in the same words, 400 `validation_failed`. No log has the key.
3. A visitor tells what they sell under the context's own ids, as in the TypeScript, and a wave is let in under
   the caller's. The events do not name the trace of the request, as there.
4. A part that is not told keeps what it was, and games and sizes nobody can have are dropped. Without a shop
   there is no address of one. Whoever only buys is answered `saved`, and nothing is stored.
5. An address may tell something 60 times in 10 minutes, counted apart from what it asks, and each host counts
   for itself.
6. A body that is no JSON object is 400 `validation_failed`. Only `/admit` takes an empty one, which says nothing.
   What the TypeScript fails at with 500 is 400 `validation_failed` too: a number no double holds, half of a
   surrogate pair, a game without a text, a share that no number can be made of, and a shop's address with a null
   character, which is refused in words of this host's own.
7. A wave is let in from its day on. The first needs a campaign that brought enough, and the others the report
   the policy asks for. The numbers of the campaign are read for the first wave alone.
8. Everyone is let in on their own, so what came before a failure stays, and whoever asks again goes on from
   there. A wave whose rows are not there yet can name somebody of the wave before, and is 409 then.
9. The policy is read again for every request. A document that holds no such waves is 409
   `wave_admission_blocked`, and one with a day that only JavaScript reads is 500, where the TypeScript compares it.
10. A history of more than 100,000 events is 500.

## Proof

`deployables/platform-api/__tests__/native-public-presence-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It compares
the status, headers and body of each answer, and what is stored. It is run like the one for
[Collections](../../../../collections/features/saved-lists/api/collections-api/README.md#proof), on a
cluster of its own.
