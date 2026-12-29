# Sign-in link email projection runner

A native Rust port of Auth's sign-in email projection
(`auth.auth-session-transactional-email-projection`). Each stored
`auth.magic-link.requested` fact whose link still has a token waiting becomes the
one email delivery that `buildAuthSessionTransactionalEmailProjectionHandlers`
enqueues in Auth's Postgres notification outbox, and the token is then cleared
from the link's row in the same transaction. The worker's native host runs it as
group `magic-link-email` when `WORKER_NATIVE_PROJECTION_GROUPS` lists it; nothing
does by default, so the TypeScript incumbent keeps running.

The pass, its recovery and the operator's blocked-stream retry go through the
shared projection runner with the incumbent's subscription, checkpoint key,
lease, batch size and timeouts. The tests pin the projector, the intent, the path
rule, the token read and clear, `createTransactionalEmailNotificationMessage`,
`defineTransactionalEmail`, the outbox's `enqueueNotification`,
`createNotificationDeliveryId`, the runtime registration, the shared database
handle, the worker graph and `context.json`, so a TypeScript change fails here
until it is mirrored.

## What it writes

The token is read from `identity_magic_link_tokens` for a link that is unused and
has not expired. A request whose link has no such token, or an empty one, writes
nothing; nor does one whose link id is absent or null. A number or boolean id
finds the link whose id is its text, as node-postgres sends it.

The link starts at the stored origin, or `https://chasesets.com` when there is
none or it is not an `http` or `https` address. An `http` origin becomes `https`
unless its host is `localhost` or `127.0.0.1`. The landing path and the return
path must each be a path of this site: a single leading slash, no backslash and no
control character. Otherwise the page is `/sign-in/magic` and the return path is
left out. The `url` crate parses the address and writes the query, which sets
`token` and `returnTo` as `URLSearchParams.set` does. The landing path's `.` and
`..` segments are resolved first, because that crate treats a segment such as `c:`
as a Windows drive under every scheme.

The recipient is the stored email as it is, and is omitted when absent. The
correlation id is the trace id when one is stored, else the event id. All fifteen
binds are sent as text, as node-postgres sends them, and each statement is refused
unless PostgreSQL infers the incumbent's parameter types. The new delivery's next
attempt, creation and update times are the worker's clock in `toISOString` form,
as the outbox's `now()` stamps them.

The message holds a link that signs in. The runner never logs or formats it: the
planned statement has a debug form only in this crate's tests, whose tokens, like
the parity test's, are made up.

Auth's `context.json` declares no group for this projection, so the worker runs it
as a local group at revision 1 with no reset and no owned tables: recovery replays
and truncates nothing. A replay finds the tokens it already sent cleared and the
older ones expired, so it writes nothing for them again.

## Differences from the incumbent

Each of these stalls the group without writing, so it needs a handback to pass;
the incumbent applies the fact. All but the first two matter only while the link
still has its token.

- A payload that is not an object (the incumbent's page read refuses it itself).
- A link id that is an object or array.
- An email that is an object, or an array holding one, whose members JavaScript
  writes in insertion order.
- An origin with a character outside ASCII, a `%` or `xn--`: Rust and Node can
  carry different IDNA tables.

- A number beyond the double range (`1e400`) in a payload, which does not parse.

The sign-in route is open to anyone, so nothing a caller may put in a request may
stall the group. The route records a new link id, the email as text, the paths as
text and the origin the request came in on, which the ingress limits to the site's
own hosts. The census before wiring should still look for each of these. A native replay or
rebuild over history that holds a stalled fact stops at it again and needs the
same handback.

## Evidence and cutover

`magic-link-email-native-runner-parity.db.test.ts` runs the example binary against
the incumbent on separate schemas of one disposable database over the same stored
facts. It compares every outbox column except the generated id (the three clock
times are checked for agreement), each link's token, the ledger and quarantine
through the origins, landing paths and return paths, links that send nothing, odd
ids and recipients, escaping, a repeated request, filtered facts, handback in both
directions, recovery over a sent email and another writer's row, an operator
rebuild, a refused email and a refused clear with their retries, and three of the
stalls with their handback. The cutover needs the runbook's readiness fingerprint
and handback rehearsal like any other group. A stalled group holds every later
sign-in email, and a link expires in minutes, so a handback there is urgent.

Enabling the group needs the native target role to hold SELECT and UPDATE on
`identity_magic_link_tokens`, SELECT, INSERT and UPDATE on `notification_outbox`
and USAGE on its id sequence, as the parity test grants.
