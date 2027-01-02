# Platform API native host

The Rust host for `deployables/platform-api`. It answers the bounded contexts it is told to and
relays every other request to the TypeScript API, unchanged apart from per-connection headers. The
platform image holds it as `/usr/local/bin/chase-sets-platform-api`. The
[chart](../../../infrastructure/helm/platform/README.md) runs it beside the TypeScript API in the same
pod. In staging it answers the contexts `nativeApiContexts` names in
`scripts/render-platform-helm-values.mjs`, without what `nativeApiStagingExcept` names. In previews it
answers those of `nativeApiPreviewContexts`, with every change they have natively. In production it answers the reads of
`nativeApiProductionContexts` and relays everything else, every write included.

## What a request passes

In the TypeScript API, in order (`src/app.ts`, `buildPlatformApiApp`):

1. The error handler around everything: a `*DomainError` is 400 `validation_failed`, unless it says that
   no branch handles a value. A concurrency conflict is 409 `conflict`, and anything else 500
   `internal_error`. The shape is `{"error":{"code","message"}}`.
2. Request logging, metrics and the trace context.
3. Routes with rules of their own: the receipt lookup actor on `/api/channels/staff/*`, the
   connector audit on `/api/channels/*`, health, `/internal/*`, the platform actor on projections,
   `/mcp` and `/ucp/*`, and `/api/realtime`, which resolves its own actor and leases a stream. Here that one
   is a context of the host itself, `realtime` ([below](#realtime)).
4. Two fixed answers: a landing deployment refuses `POST /api/auth/register`, and
   `/api/catalog/operator-session` is `no-store`.
5. The actor, on every mount that requires one. An agent's bearer token is tried first, otherwise the
   session cookie, then a bearer session token, then the guest checkout cookie. A connector's token
   names nobody. The session or grant is looked up by the token's hash, and then the user, account
   and membership. The permissions are those of the role, cut down to the scopes of a grant. Without
   an actor the request goes on, and the context's routes refuse it.
6. The closed checkout on `/api/marketplace`, and Catalog's permissions.
7. Write consistency, which sets the `Chase-Sets-Commit-*` headers, and read consistency, which
   makes a `GET` wait for the projections it names if the caller sent them back.
8. The context's own routes: permission, rate limits, body and schema, idempotency.

Here, for a route this host owns (`src/native.rs`):

1. The relay layer matches method and path, and for some routes a query value or whether a header is
   there. A path with a dot segment, an empty segment, a trailing slash or a backslash is never
   native. An escape is native in a parameter only, and only as `encodeURIComponent` writes it.
2. Logging, metrics and the trace context.
3. Corten: a host name that is not in `HOSTS`, `localhost` or an IP address is refused (421), so is
   a write from another site (403), and an answer takes at most 30 seconds, or 60 where its context says that it is
   slow (`Answers::is_slow`).
4. The caller (`chase-sets-auth-request-actor`), then the route's permission. Any failure to look
   the caller up is 500, never a caller without a session. A route open to everyone looks up nobody.
5. The wait for the projections a read names, for `HEAD` as for `GET`. It is counted under the names and labels of
   the TypeScript API (`src/freshness.rs`), because alerts are written for them. What differs: a context in a receipt
   that no projection here reads is `other`, and one a caller says it reads is known only if this host has it. A
   count in a label stops at 3. `HEAD` is labelled `GET`. A route that waits for all of its context counts that one
   alone. `last_error` is always `none`, because only the process that applies events knows of one. A read of streams,
   which waits for nothing, is not counted, and a request that is handed over after its wait is counted by both.
6. The handler: its own limits, then the body, up to 1 MiB (413 beyond that), then the command. Each
   context recognizes a repeated command itself. A write runs to its end when its caller leaves, and so does a
   `GET` whose context says that it stores something (`Answers::stores`).
   A handler may leave a `GET` to the TypeScript API after it has read the database
   (`Answer::relayed`). The request is then sent on as it came, and that API answers and counts it.
   A write may only if it has stored nothing and said that it changes only databases. Its body goes with it, whether
   the handler has read it or not.
   What it reads counts towards the memory all answers may hold at once (see below).
7. The commit headers of everything but a `GET`, on an error too if something was committed before
   it. A `GET` that tells what became of an earlier change names the commit of that itself. The wake relay has already been told of the commit, by the append itself.

## How much answers may hold

All answers share the container's memory with the relay, so what they hold is bounded
(`room.rs` of the [event store](../../../infrastructure/event-core-postgres/native-event-store/README.md)).
The rows of a request count as they arrive, by what is made of them, until the caller has taken the
last byte. Half of the container's 128 MiB is for that: 16 MiB for requests that hold up to 2 MiB each,
32 MiB for the others, and 16 MiB for what is made after an answer has begun to go out. Every request
begins in the first part, and what it takes at once beyond 256 KiB leaves 4 MiB of that part to others;
only a write that has to wait may take some of those. A small answer therefore does not wait for a large one.

1. A `GET` that needs more than it has gives up its rows, waits for as much as it turned out to need,
   and is run again from its beginning. So its handler may run more than once.
2. A `GET` whose rows count more than 24 MiB, or that found no room within
   `DATABASE_POOL_CONNECTION_TIMEOUT_MS`, is left to the TypeScript API, and
   `platform-api.native.no-room` is logged.
3. A write may hold up to 32 MiB. Up to 2 MiB are of the first part, and what it needs beyond is taken
   from the second as long as 24 MiB stay free there. If not, it waits while it keeps its connection: for
   the little it lacks as long as it holds no more than 2 MiB, or else until it has 24 MiB, and then for what it
   needs beyond those. Each of these waits has the whole time of point 2, and the write keeps its connection and its locks meanwhile. Who waits for the second part and has none of it, a read or a write, takes nothing before all it
   waits for is free. So the room a large request still needs is not held by others that wait and have none.
   A body that counts for more than 24 MiB can be kept out by writes that grow until its time ends, and so can those behind it. What an append
   itself is told is not counted, so nobody waits for room with the lock of the event store unless the
   handler reads more in the same transaction. Rows that are read once and dropped, such as the journal
   of a repricing policy, count only until then (`Session::query_into`): a write that waits with a lock
   makes everybody wait who needs it. Such writes can hold every connection of a pool while a read that has room waits for
   one; both waits end after `DATABASE_POOL_CONNECTION_TIMEOUT_MS`. Without room a write ends, and what it
   had not committed is rolled back. It is left to the TypeScript API, with its body (one its handler never read only up to 1 MiB), only if its handler says that it changes nothing but its databases
   (`room::changes_only_databases`) and it has sent nothing there that could be stored: no `COMMIT`, and
   outside a transaction nothing but `SELECT`, or `WITH` without a word that changes rows. Any other write
   fails with 500, and `platform-api.native.failed` is logged with the step `room`. Collections'
   `POST /api/collections/account/list-additions` says so, and so do Inventory's changes that go through a
   whole file: the three of `/import-batches` and the two of `/switching-tools`. Collections' claim of a guest's addition
   does not, because it stores a step before it reads the list, and neither do its recovery operations,
   which read the list while they hold a lock on their own row.
4. The TypeScript API holds such an answer whole, so this process leaves it 4 at a time. The next waits up
   to 5 seconds for its turn, and is then answered 503 `unavailable` with `Retry-After: 5`. A turn lasts
   until the caller has taken the answer, or until it is made if the caller has left: at most 60 seconds
   until the answer begins and 30 after that. A request that a handler leaves for another reason than its size (`Answer::relayed`) needs no
   turn.
5. The same 503 answers a request that found every connection of a pool in use and had none within
   `DATABASE_POOL_CONNECTION_TIMEOUT_MS`, if it was a read or a write as in 3 that had sent nothing. The
   TypeScript API answers 500 there. `platform-api.native.no-connection` is logged. Before a handler begins,
   while the host looks up who asks or waits for a projection, that goes for any request.
6. A body counts before it is read, by its `Content-Length`, and once more before it is parsed, by its
   objects, lists and members: a small one of JSON costs many times its text. Without room for it in time,
   the answer is 503 `unavailable` and it was not parsed. One of
   JSON that would need more than 32 MiB is left to the TypeScript API if the handler said as in 3 that it changes only its
   databases before it asked for the body. Otherwise it is 413 `payload_too_large`, where the TypeScript API would take it.
   A body of more than 10.6 MiB never has room. A route of the TypeScript API that takes larger ones leaves those to it
   before anything of the request is looked at (`Asked::Larger`): Inventory's `POST /api/inventory/import-batches`
   above 8 MiB, and Pricing's `POST /api/marketplace/account/bulk-reprice` above 10 MiB.
   Files a handler looks at where they are, such as photos, have 64 MiB of their own (`Body::read_files`). They come on
   top of the container's half, and so do the pictures made of them: the program that makes them took up to 387 MiB for
   one photo of 24 megapixels. So a host of 128 MiB must not be given the settings of listing photos. Without them it
   leaves those requests to the TypeScript API, unread.
7. A task that a handler starts by itself is not counted, and neither are the answers of `Session::batch`.
   A handler that makes much more of its rows than they are says so before (`room::makes`), as Channels'
   sale earnings do for the labels they ask for. A row counts once it is there, so a statement that makes
   one large row of many holds it for a moment without room. What a context keeps from one request to the next is
   not counted either: Discovery keeps up to 200 filter counts and what 1,000 searches mean.
   What a route asks of another one in this process counts while that one works, and then only for what it
   answered (`room::aside`). Checkout's `POST /account/checkout-sessions/{sessionId}/confirm` goes through a whole
   checkout in many steps. So it takes room for the checkout itself, several times over, before it stores anything, and
   each step counts only until it is done. A checkout there is no room for is left to the TypeScript API at that point,
   and not halfway.
8. What is made after the head was sent, such as the next chunk of a file, can neither be run again nor
   left to the TypeScript API. It takes room of a fixed size before it begins (`Room::part`), counts
   nothing, and keeps what its chunk needs. A chunk of a file takes 4 MiB while it is made, so up to four are made
   at once. If there is no room for it in `DATABASE_POOL_CONNECTION_TIMEOUT_MS`, the connection ends before the
   end of the file. Callers who stop reading keep the room of their unsent chunks until they are cut, so enough of
   them can cut the files of others. What a file holds between two chunks (`File::holding`) counts with its first
   one until the file ends.
9. What a caller has not taken yet is kept by the system and by the relay, and counts towards the container's
   memory but not here. The host bounds it for each connection (`KEPT` in `src/caller.rs`; `TO_READ`, `TO_SEND` and `AHEAD` in `src/relay.rs`),
   for relayed answers and its own. A caller who takes nothing for 60 seconds is cut, which is Corten's
   `send_timeout`; until then a native answer keeps its room. At most 128 relayed answers of more than 32 KB
   (`CARRIED`) are under way at once. A read that would be one more is 503 `unavailable` with `Retry-After: 5`, and
   `platform-api.native.relay-full` is logged. Streams of events don't count, and a write's answer always passes.
   An answer without a length counts whatever its size. A caller who takes a little within every 60 seconds
   keeps its place, because nothing limits the whole time of an answer.
10. The texts of streams have room of their own, 8 MiB (see [streams](#streams)).

The sizes are constants for the memory the chart gives the host. A host with more memory is told so with
`PLATFORM_API_NATIVE_ANSWERS_MIB`: how much answers may hold in all, in MiB. 64 is the default and the least. The three parts and
the most a read may hold grow with it in the proportions above (16, 32, 16 and 24 of 64); what a small request holds, what is left to
others, and the room of files and streams stay as they are. The container has to have at least as much again. So do
the limits of routes that leave what is larger to the TypeScript API (`room::Most`), up to what that API takes. With 256
this host takes the largest files of Inventory, of Catalog's sets and of Pricing's lists itself, and those of Channels' sync by hand
up to 32 MiB, the largest of them one at a time. Other sizes a route states stay as they are.

## How a route moves

The host stands in front of the TypeScript API and relays what it does not own.

The other candidate was to let the ingress send path prefixes to the native host. It cannot
divide this API. Of 991 routes, eight contexts share `/api/marketplace` (352 routes) and 36 routes
lie under another context's parameter prefix, so a prefix would move several contexts at once or
need a list of regular expressions beside the code. An ingress does not see the method either, so
a context could not move its reads before its writes. The Corten apps and the workers call the API
inside the cluster (`CHASE_SETS_INTERNAL_API_ORIGIN`) and never pass the ingress. The price of the
relay is one more process every request depends on, and one more hop. Relaying the other way, from
TypeScript to native, was not chosen: it adds the same hop and leaves the old host in front until
the end.

Per context:

1. Its crate exports a `Context` and is listed in `CONTEXTS` in `src/lib.rs`. Its parity spec has
   passed. A browser extension that calls the context needs its origin among the allowed ones.
   So does an app that passes its own browser's `Origin` and `Sec-Fetch-Site` on: the admin's
   Catalog operator session and Scope Sync Batches, and the marketplace's agent grants, do.
   None of them calls Collections. Nothing changes yet.
2. The host is deployed as a relay only: `nativeHost` in the chart's values gives it the port the
   callers already use. This happens once, and undoing it is `nativeHost.enabled: false`.
3. `PLATFORM_API_NATIVE_CONTEXTS` names the context, in previews and staging first: add it to
   `nativeApiContexts` with the contexts it reads, or to `nativeApiPreviewContexts` for previews alone,
   then render the values. A setting only this context
   needs also goes in `nativeApiContextSettings` there. What staging is to leave to
   the TypeScript API goes in `nativeApiStagingExcept`: `<context>:writes` for every write a context has
   or gains, or a single route. `tests/environments.rs` starts from the values as they are rendered and
   refuses a write that is neither left there nor among those it lists. Both servers read and append
   to the same tables under the same locks, so requests may be split between them during a rollout.
4. Production follows with `nativeApiProductionContexts`, reads first: `nativeApiProductionExcept` keeps
   the writes of each context with the TypeScript API. The release's smoke signs in and reads from every
   context named, and a release that fails it is rolled back.
5. When nothing has been handed back for long enough, the TypeScript routes are removed. Before that, whatever
   this host still leaves to them has to be served here: the entries of `Mount::relayed`, and every answer,
   write or body that needs more room than one request may have ("How much answers may hold", 2, 3 and 6).
   The README of each context names its own. For Inventory these are the largest files a seller can send or commit.

Handing back is configuration: take the context out of `PLATFORM_API_NATIVE_CONTEXTS`, or name
in `PLATFORM_API_NATIVE_EXCEPT` single routes (`POST /api/collections/account/list-additions`) or
all writes of a context (`collections:writes`, every route but its `GET`s). A `GET` that stores something is not
among those and is named by itself.
There is no data to convert. A name that is not known stops the process at its start, so a
misspelled hand-back cannot pass for one. An exception for a context that is not named does the same, so
a context taken out takes its exceptions with it.

### What is left to the TypeScript API

`chase_sets_api_relayed_requests_total` counts every request that goes on to the TypeScript API, with `method`, `route`
and `reason`. What this host answers itself is counted by `chase_sets_http_server_requests_total`, so the two together are
all requests but those for its own health. The list `api-relays` of the
[Prometheus Questions](../../../docs/runbooks/observability.md) workflow asks an environment for both. The log names a
route once for each method and reason (`platform-api.native.relayed`). Neither holds the path that was asked for.

| `reason`       | Why                                                                                      |
| -------------- | ---------------------------------------------------------------------------------------- |
| `no-rule`      | No context of this build has a rule for it                                               |
| `not-enabled`  | Its context is not in `PLATFORM_API_NATIVE_CONTEXTS`                                     |
| `excepted`     | `PLATFORM_API_NATIVE_EXCEPT` names the route, or all writes of its context               |
| `setting`      | Another setting, or the lack of one, leaves the route there                              |
| `asked`        | The context answers the route, but not what this request asks (`Mount::relayed`)         |
| `handler`      | The handler left it (`Answer::relayed`)                                                  |
| `no-room`      | It needs more memory than one request may have here                                      |
| `unclear-path` | Its path could be read in two ways                                                       |

`route` is the template this build lists, with `:id` for each parameter. The routes that only the TypeScript API
has are listed in `src/unported.rs`, to be named here. Any other request is for an address that nobody has. It is named by
how its path begins, `/api/identity/*` for example, if a listed route begins so, and by `none` if not.

The two counts differ from what callers saw in three ways:

1. A request too large to answer here that waits in vain for its turn to be relayed is answered 503, and counts as
   answered here. With `PLATFORM_API_RELAYS=refused` it waits for that turn too, so it may get 503 and not 501.
2. A relayed request counts when it begins, one answered here when it ends, so a caller who leaves early is counted only
   in the first case.
3. A build from before this count tells its answers and not what it relays. For an hour after the release that brings it,
   the share answered here reads too high.

With `PLATFORM_API_RELAYS=refused` the host asks the TypeScript API nothing. What it would relay is answered 501
`not_native`, with nothing done, and the log names each of them (`platform-api.native.relay-refused`). That is for a stack
that is to show what is still missing. No environment sets it.

An address that nobody has is answered 404 there, in the TypeScript API's words, and the log names the first of a kind
(`platform-api.native.unknown-address`). The count has it as `no-rule`. The TypeScript API asks somebody who is not signed
in to sign in first at such an address of some contexts, with 401. This host says 404 to everybody and doesn't look up who
asks. For other methods of `/api/public-presence/analytics/waitlist` the TypeScript API says 405, and below the addresses
of site feedback its 404 is JSON. This host says the same 404 there as anywhere. A path that could be read in two ways
stays a 501, since it may mean a route.

So that a route which is only missing here isn't taken for one of these, `src/typescript-routes.json` holds all routes of
the TypeScript API, and a test asks that each has a rule or stands in `src/unported.rs`. Whoever adds a route there renews
the list with `native-typescript-routes.test.ts` (`-u`), and then ports the route or adds it to `src/unported.rs`. The
list doesn't have the questions of browsers (`OPTIONS`) that the TypeScript API answers in front of its routes, those of
`/mcp` and `/ucp/mcp`; they have their rules here.

## Configuration

1. `PLATFORM_API_UPSTREAM`: the TypeScript API, `http://host:port`. Required.
2. `PLATFORM_API_NATIVE_CONTEXTS` and `PLATFORM_API_NATIVE_EXCEPT`: comma-separated. Empty by default.
3. `HOSTS`: every name the API is called by, the internal service name too. Required with a context.
4. `DATABASE_URL_<CONTEXT>`, or `DATABASE_URL`: for each enabled context, the contexts it reads,
   and always Auth, Identity and Platform Operations (sessions, permissions, rate limits). What only the changes
   of a context read (`READ_BY_CHANGES`) is needed once one of them is native, so not where
   `<context>:writes` leaves them all to the TypeScript API. The mounts
   `platform-control` and `platform-health`, which are no contexts, have `PLATFORM_CONTROL_DATABASE_URL`
   in its place, and so has a context that reads the platform's own database, `control`. The mounts
   `operator-session`, `catalog-promotions` and `catalog-providers`, which read the Catalog's,
   `policy-console`, which reads those of the eleven contexts with policies,
   `agent-authorizations`, which has the platform's besides those of Auth, Identity, Marketplace and
   Payments, and `channel-connector`, which has those of Channels, Auth and Inventory, are no contexts either, nor is
   [`seller-desk`](../../../bounded-contexts/marketplace/features/seller-desk/api/seller-desk-api/README.md), which
   reads those of eight contexts, nor `ebay-account-deletion`, which has that of Channels, and `ebay-sellers`, which has
   those of Channels, Inventory and Marketplace. `authenticity` needs none of its own: no role grants the permissions of its
   cases, so the host refuses whoever asks and reads nothing of Authenticity's (`src/authenticity_cases.rs`). It would leave
   a caller who had one to the TypeScript API. Every connection is verified. Where `DEPLOYMENT_ENVIRONMENT` is
   `preview`, an address the TypeScript API uses in plaintext is reached over TLS, with the authority the
   chart mounts for that release.
5. `DATABASE_POOL_*` and `READ_CONSISTENCY_*`: the TypeScript API's settings of the same names. A
   value that is not a positive number stops the start, or for
   `READ_CONSISTENCY_HANDLED_EVENTS_ENABLED` one that is not a boolean. Without
   `DATABASE_POOL_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS` the server ends a transaction that asks nothing
   for 15 seconds, as it does the TypeScript API's. A route with limits of its own keeps them whatever
   `READ_CONSISTENCY_TIMEOUT_MS` and `READ_CONSISTENCY_POLL_INTERVAL_MS` say, as there. Two settings are
   not read: `READ_CONSISTENCY_ROUTE_TUNING_JSON` and `READ_CONSISTENCY_EXACT_DEPENDENCY_MODE`. Before
   either is set, hand the routes it is for back to the TypeScript API.
6. `PLATFORM_EVENT_STORE_WAKE_NOTIFICATIONS_ENABLED` and `PLATFORM_PROJECTION_WAKE_SOURCE_CONTEXTS`:
   the TypeScript API's settings of the same names. They turn commit wakes off, or leave them on for
   the named contexts. A context has them if its entry in the wake registry says so
   (`infrastructure/platform-runtime/source-context-wake-registry/`).
7. `DISCOVERY_SUGGESTION_READER_ORIGIN`: the TypeScript API's setting of the same name. Where it is set,
   `GET /api/marketplace/items/suggest` stays with the TypeScript API, which asks that service.
   `NATIVE_SCRYDEX_CREDENTIALS`: whether the TypeScript API has a key for Scrydex. With `catalog-providers` it decides
   who tells how the connections to providers stand
   ([when this host does](../../../bounded-contexts/catalog/support/authoring-support/catalog-providers-api/README.md#the-connections-to-providers)).
8. `PLATFORM_CONTROL_DATABASE_URL`, `REALTIME_STREAM_LIMITER`, `REALTIME_MAX_ACTIVE_STREAMS`,
   `REALTIME_MAX_ACTIVE_STREAMS_PER_CONNECTION_KEY`, `REALTIME_STREAM_LEASE_TTL_MS` and
   `REALTIME_STREAM_LEASE_RENEW_INTERVAL_MS`: the TypeScript API's settings of the same names. Without the
   first, or where the second is anything but `postgres`, every route that answers with a stream stays with the
   TypeScript API. So an environment that sets the first for `platform-control` turns on the streams of its enabled
   contexts too, unless it sets the second to something else, for example `local`. Then no call of an agent's tool
   is answered here either. To answer those calls and no stream, leave the second as it is and name the streams in
   `PLATFORM_API_NATIVE_EXCEPT`. `nativeApiStreamRoutes` in `scripts/render-platform-helm-values.mjs` lists them.
9. `CHASE_SETS_TRUST_FORWARDED_HEADERS`: the TypeScript API's setting of the same name. `realtime` requires it, since
   the streams of callers who are not signed in are counted by their address. `agent-authorizations`,
   `agent-documents` and `operator-session` believe a proxy's headers only where it is `true`.
   `REALTIME_CURSOR_SIGNING_SECRET`: where it is set, `/api/realtime` stays with the TypeScript API, since this
   host reads no signed cursor.
10. `UCP_BUSINESS_SIGNING_PUBLIC_JWKS`: with the setting before it, for the mount `agent-documents`, which
   is no context and has no database. Its
   [README](../../../infrastructure/platform-runtime/native-agent-documents/README.md) says what they hold. The host
   does not start with a key that is not public. A release works the value out where it writes staging's Secret
   (`scripts/lib/ucp-public-signing-keys.mjs`), and a preview, which has no key, is told `[]`.
11. `agent-tools` in `PLATFORM_API_NATIVE_CONTEXTS`: a mount of this host itself, without a database of its own
   ("What agents find" below). `MCP_MAX_CONCURRENT_TOOL_CALLS`, `MCP_MAX_CONCURRENT_TOOL_CALLS_PER_PRINCIPAL`,
   `MCP_MAX_CONCURRENT_WRITE_TOOL_CALLS_PER_PRINCIPAL` and
   `MCP_MAX_CONCURRENT_EXTERNAL_PROVIDER_TOOL_CALLS_PER_PRINCIPAL` say how many calls run at once: 100, 8, 2 and 2
   unless they are set. They have to be what the TypeScript API is told, which counts in the same place. The built
   widgets are looked for in the `build` directory of `deployables/agent-apps`, from where the process is started, as
   the TypeScript API does. `AGENT_GRANT_WRITE_RATE_LIMIT_MAX` and `AGENT_GRANT_WRITE_RATE_LIMIT_WINDOW_MS` say how
   often an agent may use one tool that changes something under one grant, 60 times in 60,000 ms unless they are set,
   and `AGENT_GRANT_WRITE_RATE_LIMIT_DISABLED` whether that is not looked at. The host does not start with one that
   cannot be read.
12. `NATIVE_STRIPE_SECRET_KEY`: a secret key of the platform's account at Stripe. Without it every route that asks
   Stripe stays with the TypeScript API. As there, the host does not start with a text that is no such key, with one
   whose mode is not that of `STRIPE_PUBLISHABLE_KEY`, with a live key where `DEPLOYMENT_ENVIRONMENT` is not
   `production`, or with a test or a restricted key where it is. `NATIVE_STRIPE_API_BASE_URL`: another address than
   Stripe's own, over HTTPS or on this machine. `STRIPE_CONNECT_ACCOUNTS_API`: which of Stripe's interfaces payout
   accounts are kept with, `v1` or `v2`, and `v2` unless it is set. It has to be what the TypeScript API is told.
   `STRIPE_CONNECT_WEBHOOK_SECRET`: what Stripe signs its reports of payouts and payout accounts with. Without it
   they stay with the TypeScript API. `STRIPE_CONNECT_WEBHOOK_SECRET_PREVIOUS`: the secrets before it, with commas
   between them, for as long as Stripe still signs with one of them. `STRIPE_WEBHOOK_SECRET` and
   `STRIPE_WEBHOOK_SECRET_PREVIOUS`: the same of its reports of payments and saved methods. Only with the key and both
   secrets, and with a `DEPLOYMENT_ENVIRONMENT` the TypeScript API knows, does this host say how the platform is set up
   with Stripe (`GET /api/marketplace/payment-provider-mode`).
13. `VOYAGE_API_KEY`, a secret, with `VOYAGE_EMBEDDING_MODEL`, `DISCOVERY_SEARCH_EMBEDDINGS`,
    `DISCOVERY_SEARCH_RESCUE` and `DISCOVERY_QUERY_EMBEDDING_*`: the TypeScript API's settings of the same
    names. `GET /api/marketplace/items` stays with the TypeScript API while searches by meaning are not
    turned off and there is no key, or a number that cannot be read, and so do an agent's search and `/ucp/mcp`. The TypeScript API without a key only
    compares words.
14. `CHASE_SETS_MARKETPLACE_ORIGIN`, `UCP_OAUTH_*_TTL_MS` and `CHASE_SETS_RATE_LIMIT_AUTH_UCP_OAUTH_*`: the TypeScript API's
    settings of the same names, for `agent-authorizations`. An agent's read of a payment uses the first too. Its
    [README](../../../bounded-contexts/auth/support/ucp-support/agent-authorizations-api/README.md) lists them.
    `channel-connector`, which pairs a seller's extension, reads the three of `UCP_OAUTH_*_TTL_MS` too:
    [README](../../../bounded-contexts/channels/features/connections/api/channels-api/README.md#pairing-the-sellers-extension).
15. The settings of the mount `notification-webhooks`, one of them a secret:
   [README](../../../bounded-contexts/notifications/features/notification-center/api/notifications-api/README.md#webhooks).
   It uses the database of `notifications`. Its log and error texts hold only the names of settings.
16. `agent-commerce` in `PLATFORM_API_NATIVE_CONTEXTS`: a mount of this host itself ("What agents that shop read"
   below). It needs the databases of `discovery`, `ordering`, `checkout`, `commercial-terms`, `inventory`,
   `marketplace`, `pricing`, `fulfillment` and `settlement` and `PLATFORM_CONTROL_DATABASE_URL`, asks the last three
   contexts nothing so far, and reads the settings of points 9 and 10, those of Discovery's search,
   `CATALOG_ASSET_PUBLIC_BASE_URL`, `MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL`, `CHASE_SETS_CHECKOUT_CLOSED`, which is
   required, `DEPLOYMENT_ENVIRONMENT`, `TAX_PROVIDER_BACKED_QUOTES_REQUIRED`, `AGENT_GRANT_WRITE_RATE_LIMIT_*`,
   `MCP_MAX_CONCURRENT_*` and `UCP_SIGNATURE_CREATED_FRESHNESS_WINDOW_MS`. A window or a number of calls that is not positive stops the start. All are the TypeScript API's settings
   of the same names.
17. `local-files` in `PLATFORM_API_NATIVE_CONTEXTS`: a mount of this host itself for stacks on one machine, without a
   database of its own (`src/local_files.rs`). It answers `GET /catalog-assets/*` and
   `GET /marketplace-listing-photos/*` from the folders that `CATALOG_ASSET_LOCAL_ROOT` and
   `MARKETPLACE_LISTING_PHOTO_LOCAL_ROOT` name, where `CATALOG_ASSET_STORAGE_KIND` and
   `MARKETPLACE_LISTING_PHOTO_STORAGE_KIND` are `filesystem` or not set. All are the TypeScript API's settings of
   the same names, with its defaults. Where `DEPLOYMENT_ENVIRONMENT` is `production` it serves no folder. A path with an
   escape, or with a part that begins with a point, is left to the TypeScript API. Nothing here writes such files yet: the
   native routes that take pictures need a bucket.
18. `MARKETPLACE_LISTING_PHOTO_S3_*` with `MARKETPLACE_LISTING_PHOTO_STORAGE_KIND`, which are the TypeScript API's
   settings of the same names, and `NATIVE_LISTING_PICTURE_MAKER` with `NATIVE_LISTING_PICTURE_LIBRARY`. Without a
   bucket the host leaves the photos of support cases and the pictures a facility takes of a parcel to the TypeScript
   API, those it shows and those it takes. Without the program it leaves those it takes. Giving it the bucket turns on
   `GET /api/marketplace/support-requests/{id}/attachments/{attachmentId}` wherever `platform-operations` is answered,
   in production too, and `GET /api/marketplace/operations/return-intake/evidence/{attachmentId}` wherever
   `fulfillment` is, unless they are handed back. With the bucket and the program a new listing that comes with its
   photos is answered here wherever `marketplace`'s writes are, also where the photo routes are left to the TypeScript
   API by name. The bucket alone also turns on the three routes that correct a graded card,
   `/api/inventory/items/{id}/slab-correction`, wherever `inventory`'s changes are answered here.
19. The settings of the mounts `ebay-account-deletion`
   ([README](../../../bounded-contexts/channels/features/ebay-account-deletion/api/ebay-deletion-api/README.md#settings))
   and `ebay-sellers`
   ([README](../../../bounded-contexts/channels/features/ebay-connection/api/ebay-seller-api/README.md#settings)).
20. `CONNECTOR_STAGING_PERSONA_MAGIC_LINK_VERIFIER_SHA256`, a secret: with it the host does not start where
   `DEPLOYMENT_ENVIRONMENT` is not `staging`, whichever contexts it answers, nor in staging where it answers the sign-in
   of the connector's drill and the setting is no digest. Without it that sign-in stays with the TypeScript API
   ([README](../../../bounded-contexts/auth/support/runtime-support/auth-api/README.md#the-sign-in-of-the-connectors-drill)).
21. `PLATFORM_API_RELAYS`: `refused`, or not set ([above](#what-is-left-to-the-typescript-api)). `PLATFORM_API_UPSTREAM`
   is required with it too.
22. `EASYPOST_API_KEY`, a secret, `EASYPOST_MODE` (`test` by default) and `EASYPOST_API_BASE_URL`: the TypeScript API's
   settings of the same names, for the account that labels are bought and addresses checked with. Without the key the host
   leaves the routes that ask the carrier to the TypeScript API. `EASYPOST_WEBHOOK_SECRET`, a secret too, is what the
   carrier's reports are signed with, and without it they are left as well. Of the deployed environments only staging's
   host has the account, a test account, and none has the secret.
23. `PORT`: 6182 by default. `HOST`: the address to listen on, `0.0.0.0` in a pod. Without it the host
   listens on loopback only.

A route of an enabled context that point 7 or 13 leaves to the TypeScript API is named in a warning at the
start, `platform-api.native.handed-back`, with the reason. No log line holds the value of a setting.

Before it listens, each context it answers may store what has to be there first (`Answers::begin`). Today only
[Identity](../../../bounded-contexts/identity/features/accounts/api/identity-api/README.md#what-an-account-may-do-beyond-its-role)
does. The host does not start where that fails or takes more than 20 seconds. The log says why.

At its start the host raises its limit on open files to what the container allows, since each relayed
stream holds two. When told to stop it closes its port, and requests already accepted have 30 seconds.

`/native-host/live` and `/native-host/ready` are about this process only, and answer a caller that uses
the pod's address. `/health` and `/api/health` with all below them are the TypeScript API's and are
relayed, unless the mount `platform-health` is enabled. That is for a host without the TypeScript API behind it:
it then says itself how it is, and is ready only once its databases have answered
([How the API is](../../../bounded-contexts/platform-operations/features/projection-operations/api/platform-control-api/README.md#how-the-api-is)).

## What agents find

The mount `agent-tools` (`src/agent_tools.rs`) tells an agent which tools and resources there are for it, and
answers some of them. Staging and previews name it. In production the TypeScript API goes on answering all of `/mcp`.

| Request                                                                     | Answer                                           |
| --------------------------------------------------------------------------- | ------------------------------------------------ |
| `GET /mcp/services`, `GET /mcp/tools`, `GET /mcp/resources`                 | What the caller may use                          |
| `POST /mcp`: `tools/list`, `resources/list`                                 | The same, as JSON-RPC                            |
| `POST /mcp`: `server/discover`, `initialize`                                | The versions of the protocol, and what is spoken |
| `POST /mcp`: `tools/call` of `discovery.search-market`, `discovery.get-item-detail` and `discovery.get-chatgpt-product-feed` | What the shop's search and an item's page tell |
| `POST /mcp`: `tools/call` of `discovery.get-google-shopping-sync-job` and `discovery.list-google-shopping-feed-rows` | What the operators' routes for them tell |
| `POST /mcp`: `tools/call` of `discovery.enqueue-google-shopping-dry-run-full-sync`, `discovery.enqueue-google-shopping-dry-run-maintenance-sync` and `discovery.enqueue-google-shopping-diagnostics-refresh` | The job that was added |
| `POST /mcp`: `tools/call` of `checkout.get-cart`, `checkout.add-cart-line`, `checkout.update-cart-line` and `checkout.remove-cart-line` | The account's cart, or the line that was changed |
| `POST /mcp`: `tools/call` of `checkout.select-saved-address` and `checkout.cancel-session` | What came of the change of a checkout |
| `POST /mcp`: `tools/call` of `identity.get-account`, and for operators of the ten other tools of Identity that read | What Identity's routes for them tell |
| `POST /mcp`: `tools/call` of 21 tools of Identity that change something, for operators | What came of the change |
| `POST /mcp`: `tools/call` of the four tools of [Auth](../../../bounded-contexts/auth/support/runtime-support/auth-api/README.md#what-agents-read-and-change) on sign-ins, for operators | What the routes for them tell, or the sign-in as it is after the change |
| `POST /mcp`: `tools/call` of `identity.create-and-send-invitation` and `identity.resend-and-send-invitation`, for operators, where the routes of Auth and of Identity are both native | The invitation, once its link was sent |
| `POST /mcp`: `tools/call` of the 24 tools of the Catalog that need `catalog.view`, for operators | What the Catalog's routes for them tell |
| `POST /mcp`: `tools/call` of 35 tools of the Catalog that change one Category, Blueprint, Reference Record or item, for operators | The record as it is after the change |
| `POST /mcp`: `tools/call` of ten tools of the Catalog that preview or confirm a change of many Categories, Blueprints or items, for operators | What would come of it, or the job that was added |
| `POST /mcp`: `tools/call` of `catalog.detach-promotion-target-reference`, for operators, where `catalog-promotions` is named | [Which references an item no longer has](../../../bounded-contexts/catalog/support/authoring-support/catalog-promotions-api/README.md) |
| `POST /mcp`: `tools/call` of `catalog.create-scopes-from-proposals`, for operators, where `catalog-providers` is named | [Scope Records of proposed sets](../../../bounded-contexts/catalog/support/authoring-support/catalog-providers-api/README.md) |
| `POST /mcp`: `tools/call` of 13 tools of the Catalog on shipping measures, contents of products, refreshes, mappings of sets, and batches and jobs that are stopped or repeated, for operators | What the Catalog's routes for them tell |
| `POST /mcp`: `tools/call` of [three tools of the Catalog](../../../bounded-contexts/catalog/support/authoring-support/catalog-providers-api/README.md#what-agents-take-from-it) that preview or confirm a batch of syncs and refresh a provider, for operators | What the Catalog's routes for them tell |
| `POST /mcp`: `tools/call` of `settlement.get-wallet`, `settlement.list-ledger-entries`, `settlement.list-payouts` and `settlement.get-payout` | The account's wallet and payouts |
| `POST /mcp`: `tools/call` of `settlement.list-prepaid-attention` and `settlement.list-support-holds` | What the operators' routes for them tell |
| `POST /mcp`: `tools/call` of `settlement.set-aside-kept-funding-fact`, `settlement.return-kept-funding-facts` and `settlement.release-support-hold` | What became of it |
| `POST /mcp`: `tools/call` of `settlement.request-payout`, `settlement.refresh-readiness` and `settlement.create-payout-onboarding-link` | The payout, how the payout account is, or Stripe's page for it |
| `POST /mcp`: `tools/call` of `payments.get-payment` and `payments.get-refund-status` | A payment of the account, and what happened to it |
| `POST /mcp`: `tools/call` of `payments.start-payment-method-setup` and `payments.confirm-payment-method-setup` | Stripe's page for another way to pay, and what came of it |
| `POST /mcp`: `resources/read` of a wallet, a payout and a payment | The same of one of them |
| `POST /mcp`: `tools/call` of the tools that [Marketplace](../../../bounded-contexts/marketplace/features/listings/api/marketplace-api/README.md#what-agents-read) reads for, and of `pricing.recommend-price` | An account's listings, offers, reviews and unlisted stock, the evidence policy for operators, and what to ask for a card |
| `POST /mcp`: `tools/call` of 17 tools of [Marketplace](../../../bounded-contexts/marketplace/features/listings/api/marketplace-api/README.md#what-agents-change) that change something: listings, offers, unlisted stock, and for operators the evidence policy | What came of the change |
| `POST /mcp`: `tools/call` of the five tools of [Ordering](../../../bounded-contexts/ordering/features/orders/api/ordering-api/README.md#what-agents-change) that change a postage policy, for operators | What came of the change |
| `POST /mcp`: `tools/call` of 13 tools of [Inventory](../../../bounded-contexts/inventory/features/inventory-items/api/inventory-api/README.md#what-agents-change) that change something: what there is of an item, cards that are counted in, a file that is checked or put into stock, and for operators what came back | What came of the change |
| `POST /mcp`: `tools/call` of eleven tools of [Fulfillment](../../../bounded-contexts/fulfillment/features/shipments/api/fulfillment-api/README.md#what-agents-change) that change something: how an account ships, the steps of a shipment with its label, and for operators what arrives at a facility | What came of the change |
| `POST /mcp`: `resources/read` of a listing, an offer, a review, a reputation and the recommendations of a card | The same of one of them |
| `POST /mcp`: `tools/call` of the tools that [Ordering](../../../bounded-contexts/ordering/features/orders/api/ordering-api/README.md#what-agents-read) and [Inventory](../../../bounded-contexts/inventory/features/inventory-items/api/inventory-api/README.md#what-agents-read) read for | What an account bought and sold, its stock, its files and the result of a change, and for operators the postage policies and what came back |
| `POST /mcp`: `resources/read` of an order, an item in stock and a file | The same of one of them |
| `POST /mcp`: `tools/call` of the tools that [Fulfillment](../../../bounded-contexts/fulfillment/features/shipments/api/fulfillment-api/README.md#what-agents-read), [Channels](../../../bounded-contexts/channels/features/connections/api/channels-api/README.md#what-agents-read), [Platform Operations](../../../bounded-contexts/platform-operations/support/runtime-support/platform-operations-api/README.md#what-agents-read) and its [reads over all contexts](../../../bounded-contexts/platform-operations/features/projection-operations/api/platform-control-api/README.md#what-agents-read) read for | What an account is sent and sends, how it ships, what its sales earned and its support requests, and for operators what arrives at a facility and what offers bring |
| `POST /mcp`: `tools/call` of `marketplace.get-seller-attention-queue` | [What waits for a seller](../../../bounded-contexts/marketplace/features/seller-desk/api/seller-desk-api/README.md#what-agents-read), from every context |
| `POST /mcp`: `resources/read` of a shipment, a support request and what offers bring | The same of one of them |
| `POST /mcp`: `resources/read` of an item, of a cart, of an account and of the three widgets | The item, the cart, the account, or the page that shows an answer in a chat |

1. **The catalog** is `mcpServiceCatalog`, written to `src/agent_tools/services.json` by
   `deployables/platform-api/__tests__/native-agent-tools.test.ts`. Run that file with `--update=all` after a change of a tool,
   a resource or a service. In CI a difference fails.
2. **Who sees what.** Without a session: what is public and available. A person sees everything but the operators'
   tools, also what they may not use. An agent sees what its scopes and its member's permissions allow.
   Operators' tools are for an active platform admin, and an agent of one also needs `operations:write`, or
   `operations:read` for a read. Whether somebody is one is read from the events of their membership in Identity, not
   from the role of the session. If those cannot be read, they are not told of these tools.
3. **A widget** is listed when its file was built and is not empty. Where the directory of the widgets is missing,
   services and resources are left to the TypeScript API.
4. **A call** (`src/agent_tools/calls.rs`) goes the way of `callTool`: arguments are held to the tool's schema, a place
   is taken for it, and the context that offers the tool runs it. Contexts offer theirs as `Tools`, and `OFFERED`
   lists them. A tool is answered here only while each route that it tells of is,
   and each whose change it may make (`PLATFORM_API_NATIVE_CONTEXTS`, `PLATFORM_API_NATIVE_EXCEPT`), so `<context>:writes` leaves a context's changes to the
   TypeScript API here too. A context can also lack what a tool needs (`Runs::makes_too`). Every other tool is sent on
   before it is counted or kept.
5. **Who may call it** (`src/agent_tools/admission.rs`). What is not public needs a caller: without one the answer is
   401 with `WWW-Authenticate`, which names where to learn how to sign in. An agent whose scopes are too few, while the
   member it acts for may do it, gets 401 too, with the scopes to ask for. Anybody else who may not is told which
   permission is missing. An account that a call names has to be the caller's own. Somebody who asks for an operators'
   tool and is no operator is told only that it is not available to them, and the reason is kept. An operator acts
   with the platform admin's permissions, whatever the role of their session.
6. **A change** needs three more things, looked at in this order. It needs an `idempotencyKey`: a UUID of version 4 in
   small letters where the context keeps the keys, and otherwise up to 200 characters. Its caller has to be sure:
   `confirmed` and the tool's title with a full stop, beside the arguments as `confirmation` or among them, and the
   sentence always among them too. An agent may not have used the tool too often under its grant. That count is in
   this process and starts anew with it. A tool is answered by one server, so no other one counts it, but for a call
   that was sent on. It is made once under its key, on either server. The catalog says for each tool who sees to that:
   the context, which knows its own keys, or the platform.
7. **Keys the platform keeps** (`src/agent_tools/kept.rs`) are in `platform_ucp_idempotency_records`, under a hash of the
   tool, the account and the key, with a hash of the other arguments. A call reserves its key once its tool has not
   refused it beforehand (`Runs::admit`), and is not sent on after that. Whoever asks again with the same arguments is
   told the first answer for seven days, also when it was a refusal by the tool. So after a refusal that passes by
   itself, such as one because something else is still under way, a call needs a new key. After seven days, and where a
   call never came to an answer, they are told that and nothing is done again. For two minutes such a call counts as
   under way. The same key with other arguments is refused. A call that found no place gives its key back. A failure
   here may have come after the change, and a provider that gave no clear answer may have made it. So the caller is told
   that the outcome is unknown, and the key stays used. That a provider clearly refused is kept and told again like any
   other answer.
   An answer that is good only once, such as a link to a hosted page (`Tool::answers_once`), is not kept. A repetition
   runs the tool again, which makes the answer anew and changes nothing else.
8. **Places** are counted in the platform's own database, with those of the TypeScript API and under the same names: one
   for all calls and one for each caller. A place is given back before the caller is answered. Reading a resource
   takes none. Without that database, or with `REALTIME_STREAM_LIMITER=memory`, no call is answered here.
9. **What became of a call** is counted, logged and stored in `platform_mcp_audit_log` as there. The caller does not wait
   for that, and is not told when it fails. A call that found no room here is not kept but
   sent on, and one that found no connection is answered 503. A change is sent on only while nothing of it was sent
   to be stored. After that it is told and kept here that it failed, and asking again under its key tells what became
   of it. A host that is told to stop goes on counting and storing
   until its last request has ended. Of a provider that fails the caller is told only that it did
   (`Stopped::Provider`), and the log has none of the provider's own words. A tool that changes nothing may find that
   only the TypeScript API can answer (`Stopped::Relayed`): its place is given back, nothing is kept here, and the call
   is sent on with its body. After something was sent that may be stored, it has failed here instead. A change can find
   the same before its key is used (`Runs::admit`), and is sent on then too. It has then counted toward the changes that
   this host allows its grant, and the TypeScript API counts it toward its own.
10. **Pages of other sites** (`src/pages.rs`). A browser says with `Origin` which page asks. At `/mcp`, `/ucp/mcp` and
   what is below them, a page of the address that was asked may, one over HTTPS of `chasesets.com`, `chasesets.test` or
   a name below those, and on a developer's machine any page of that machine. Its browser is told so on every answer,
   and `OPTIONS`, which it asks first, is 204. Any other page is refused with 403 before anything is looked at. Who
   sends no `Origin` is answered as ever. `/ucp/v1` has no such rule: a page is answered there like anybody, and its
   browser is told nothing. Corten's own rule for pages holds for every other route, and `Sec-Fetch-Site` counts only
   there.
11. **What stays there.** The tools and resources that are not offered here, a text that JavaScript reads as JSON and this
   host does not (half of a surrogate pair, a number no double holds, more than 128 levels), and a path below `/mcp`
   that nobody knows, for a page too. A `POST /mcp` of more than 64 KiB, or that does not say how long it is, is sent
   on as it arrives. Any other is read before it is known what it asks, stores nothing here, and is sent on with its
   body, so its caller is looked up twice, once in each server.
12. **Time.** `POST /mcp` has 60 seconds instead of 30 where a tool is offered that waits for a provider
   (`Runs::is_slow`).

The other tools and resources have to be written before the TypeScript API can go.
`native-agent-tools-parity.test.ts`, `native-agent-calls-parity.test.ts`, `native-agent-carts-parity.test.ts`,
`native-agent-checkout-sessions-parity.test.ts`,
`native-agent-identity-parity.test.ts`, `native-agent-identity-changes-parity.test.ts`,
`native-agent-kept-keys-parity.test.ts`, `native-agent-catalog-parity.test.ts`,
`native-agent-catalog-changes-parity.test.ts`, `native-agent-catalog-bulk-parity.test.ts`,
`native-agent-catalog-upkeep-parity.test.ts`, `native-agent-catalog-references-parity.test.ts`,
`native-agent-catalog-providers-parity.test.ts`, `native-agent-marketplace-parity.test.ts`,
`native-agent-marketplace-changes-parity.test.ts`,
`native-agent-pricing-parity.test.ts`, `native-agent-ordering-parity.test.ts`,
`native-agent-ordering-changes-parity.test.ts`,
`native-agent-inventory-parity.test.ts`, `native-agent-inventory-changes-parity.test.ts`,
`native-agent-fulfillment-parity.test.ts`, `native-agent-fulfillment-changes-parity.test.ts`,
`native-agent-shipment-changes-parity.test.ts`,
`native-agent-channels-parity.test.ts`, `native-agent-support-parity.test.ts`,
`native-agent-economics-parity.test.ts`, `native-agent-seller-attention-parity.test.ts`,
`native-agent-wallets-parity.test.ts`, `native-agent-money-changes-parity.test.ts`,
`native-agent-money-at-stripe-parity.test.ts`, `native-agent-payments-parity.test.ts` and
`native-agent-payment-methods-parity.test.ts` compare both hosts.

## What agents that shop read

The mount `agent-commerce` (`src/agent_commerce.rs`) answers what an agent asks of the shop. What it changes is in the
next section, and `/ucp/mcp` in the one after it. No environment names it, so the TypeScript API goes on answering all of
`/ucp/v1` and `/ucp/mcp`.

| Request                         | Answer                                                         |
| ------------------------------- | -------------------------------------------------------------- |
| `GET /ucp/v1`                   | The business profile, as at `/.well-known/ucp`                 |
| `POST /ucp/v1/catalog/search`   | Items that a search finds, each with what it is sold for       |
| `POST /ucp/v1/catalog/lookup`   | Up to 20 items by id or name, each with its first listing      |
| `POST /ucp/v1/catalog/product`  | One item with all its listings in one currency                 |
| `GET /ucp/v1/checkout-sessions/{id}` | A checkout of the account the agent acts for, or of a guest |
| `GET /ucp/v1/orders/{id}`       | A purchase or a sale of the account the agent acts for         |

1. **What it tells** of the catalog is made by Discovery's
   [crate](../../../bounded-contexts/discovery/features/item-detail/api/discovery-api/README.md#what-agents-are-told).
   Nobody has to sign in for it, and no account's own data is among it. An order is told by Ordering's
   [crate](../../../bounded-contexts/ordering/features/orders/api/ordering-api/README.md#who-may-do-what), and a
   checkout by Checkout's
   [crate](../../../bounded-contexts/checkout/features/sessions/api/checkout-api/README.md#what-an-agent-is-told), each
   to who may read it. What a checkout would come to now is asked of Ordering's crate in the same process.
2. **Whose agent it is.** An agent names its platform's profile in `UCP-Agent: profile="https://..."`. It has to
   for a checkout or an order, and may for the catalog. Then that profile has to speak the version of the
   protocol that is spoken here and to offer the capability that is asked for. An agent with a grant has to name
   the profile it was granted under, letter for letter. Otherwise the answer is a refusal in the form of the
   protocol, `chase_sets_ucp_operations_total` counts it, and `ucp.negotiation.rejected` is logged with the host
   of the profile and never the rest of its address.
3. **A profile** is kept for five minutes in the platform's own database, for both servers. It is fetched
   over HTTPS from a public address only: the name is resolved first, every address it has must be public, and the
   request goes to one that was checked. No redirect is followed. It may take 5 seconds and have 128 KiB. One request at a
   time is made for the same profile, four at once for all, and 60 in a minute for each process. Past that, and
   whenever nothing comes, the agent is refused with 424. One client address can have ten asked for in a minute
   by each process, which `CHASE_SETS_RATE_LIMIT_UCP_PROFILE_FETCH_IP_*` change. A profile that is kept or on its way does not count.
   The next is 429 with `Retry-After`. An address that is not to be asked is 400, and what is no profile 422. None
   of that is kept. Up to 1,000 profiles are kept at once. One past that is used for its request only. Whenever one
   is kept, up to 100 that are past their time go.
4. **What stays there.** `GET /ucp/v1` without `UCP_BUSINESS_SIGNING_PUBLIC_JWKS`. `POST /ucp/v1/catalog/search` while `VOYAGE_API_KEY` is
   missing and searches by meaning are on. A body of more than 64 KiB, one that does not say how long it is, and one
   that only JavaScript reads as JSON. A caller at a host with characters that no name has.
5. **What differs.** A name with several addresses is asked at each in turn, where the TypeScript API asks the
   first only. A profile with half of a surrogate pair, with a number no double holds, or more than 128 levels
   deep is `profile_malformed`. An address with `/ucp/mcp` in its query is a request like any other.
   Of a limit for one address that is no whole number, the fraction does not count. While no
   connection to a database is free, a checkout is 503 with `Retry-After`, where the TypeScript API says that it
   is not valid.

Before an environment names it, this host needs `UCP_BUSINESS_SIGNING_PUBLIC_JWKS`, the two addresses of
pictures, `CHASE_SETS_CHECKOUT_CLOSED`, the databases of Discovery, Checkout, Ordering, Commercial Terms, Inventory, Marketplace,
Pricing, Fulfillment, Settlement, Channels and Identity, and the grants below. If `CHASE_SETS_RATE_LIMIT_UCP_PROFILE_FETCH_IP_*`,
`AGENT_GRANT_WRITE_RATE_LIMIT_*`, `MCP_MAX_CONCURRENT_*` or `UCP_SIGNATURE_CREATED_FRESHNESS_WINDOW_MS` are set, both hosts need the same. The
three `POST` routes of the catalog only read, but `agent-commerce:writes` leaves them to the TypeScript API, as it does every route that is no `GET`.

`native-agent-commerce-parity.test.ts`, `native-agent-checkouts-parity.test.ts` and
`native-agent-orders-parity.test.ts` compare both hosts. Nothing outside the machine is asked for a profile there: the
rules for fetching one are held by `src/agent_commerce/profiles/tests.rs`, with stand-ins on the machine.

## How agents that shop change a checkout

`src/agent_commerce/writes.rs`, after `invokeRestWrite` of `infrastructure/platform-runtime/ucp.ts`, under the same mount.

| Request | What it does |
| --- | --- |
| `POST /ucp/v1/checkout-sessions` | Begins a checkout with one Listing |
| `PUT /ucp/v1/checkout-sessions/{id}` | Says again what a checkout is of. Another card or quantity is refused |
| `POST /ucp/v1/checkout-sessions/{id}/complete` | Tells the page where its buyer pays. It takes no payment and changes nothing |
| `POST /ucp/v1/checkout-sessions/{id}/cancel` | Gives a checkout up and lets go of what sellers hold for it |

Checkout's [crate](../../../bounded-contexts/checkout/features/sessions/api/checkout-api/README.md#what-an-agent-is-told)
makes each of them. Before that, in this order, and with nothing of the request stored until point 5:

1. **Whose agent it is**, as for a read.
2. **The signature** (`src/agent_commerce/signed.rs`). `Signature-Input`, `Signature`, `Content-Digest` and `UCP-Agent` have
   to be there, and the digest has to be that of the body. The signature covers the method, the path, the digest and the
   key, was made at most `UCP_SIGNATURE_CREATED_FRESHNESS_WINDOW_MS` ago or ahead (five minutes unless it is set), and
   is right by the key of that name in the platform's profile. Otherwise the answer is 400 `signed_request_required`.
   An agent whose grant has `dev.ucp.shopping.checkout:manage` may complete and cancel without saying anything of a
   signature. It is then told how the checkout stands, and nothing changes. Anybody else who does is 403, or 401.
3. **A key**, in `Idempotency-Key`. Without one it is 400.
4. **How often** a grant may ask for each of the four in a minute, as for a tool: 429. Then whether the checkout is over,
   for the second and the third: 400.
5. **Once under a key.** It is taken in `platform_ucp_idempotency_records`, for an operation, an account and a platform
   together, by the rules of point 7 of [What agents find](#what-agents-find). The same body is told the same again, and
   another is 409. What was refused gives its key back. When nobody can say whether something was stored, the answer
   is 500 `idempotency_outcome_unknown` and the key stays taken. A checkout that was begun is found again under the
   same key for its buyer even after the platform has forgotten it.

It is counted and logged as the TypeScript API does it: `chase_sets_ucp_signed_write_rejected_total`,
`chase_sets_ucp_signature_verification_failed_total`, `chase_sets_ucp_idempotency_total` and
`chase_sets_ucp_operations_total`, and `ucp.signed_write.rejected`, `ucp.signature_verification.failed`,
`ucp.idempotency.replayed`, `ucp.idempotency.conflict`, `ucp.operation.completed` and `ucp.agent_guardrail.triggered`.

What differs: keys on P-256, P-384 and Ed25519 and usual RSA keys are read here. A request signed with any other key, and a
signature or a key in base64 that is not written as it should be, goes to the TypeScript API, and so does a body
that does not read as JSON here. All of that happens before anything is stored.

## What agents that shop use as tools

`src/agent_commerce/talk.rs` answers `POST /ucp/mcp`, after `createUcpMcpRoutes` of
`infrastructure/platform-runtime/ucp.ts`, under the same mount. The nine requests of the two sections above are tools
there, and three widgets show what they tell. `tools/list`, `resources/list`, `resources/read`, `tools/call`, `initialize`
and `server/discover` are answered.

1. **Which tools and widgets there are** is in `src/agent_commerce/tools.json`, made from the TypeScript:
   `pnpm exec vitest run __tests__/native-shop-tools.test.ts -u` in `deployables/platform-api` writes it. A widget that was
   not built is left out, and no tool names it. The versions of the protocol are in `src/agent_commerce/protocol.rs`.
2. **Whose agent it is.** Its platform is named in `UCP-Agent` or in `meta.ucp-agent.profile` of the arguments, and if in
   both, by the same address. An agent may use every tool without naming one. The key is in `Idempotency-Key` or in
   `meta.idempotency-key`, with the same rule.
3. **What is signed.** Only `complete_checkout` and `cancel_checkout` have to be. They pass points 2 to 5 of
   [How agents that shop change a checkout](#how-agents-that-shop-change-a-checkout), and what is compared under a key is
   the tool and its arguments. `create_checkout` and `update_checkout` are not signed, and their answers are not kept. The
   key names the attempt of a checkout that is begun, so the same key finds the same checkout. Both are counted among
   the changes of a grant, together with the same request under `/ucp/v1`.
4. **How many run at once.** A call takes a place among those of [point 11](#configuration), counted together with
   `/mcp` and with the TypeScript API. One that finds none is told `tool_call_limited`, and `ucp.mcp.tool_call.limited` is
   logged. The place is taken after the key and given back at the end.
5. **What is told.** A refusal by a tool is an answer with 200 in the form of the protocol. A request that is no call, a
   version nobody speaks and headers that say something else are errors of JSON-RPC with 400.
6. **What stays there.** The whole route while the searches of [point 13](#configuration) do, since one address answers
   them all. A page's request, as above. A body of more than 64 KiB, one that does not say how long it is, and one that does
   not read as JSON here. An `id` that is no text and no usual number, and a `method` that is no text. Everything while
   this host sees no `build` directory of `deployables/agent-apps`, or cannot count calls: without
   `PLATFORM_CONTROL_DATABASE_URL`, and with `REALTIME_STREAM_LIMITER=memory`. A signature by a key that is not read here.
7. **Handing it back.** A tool stays here when its request under `/ucp/v1` is handed back, unlike a tool of `/mcp`. Except
   `POST /ucp/mcp` by its own name too, or all of `agent-commerce:writes`.

`native-agent-shop-tools-parity.test.ts` and `native-agent-shop-checkouts-parity.test.ts` compare both hosts.

## Looking at the schema

`chase-sets-platform-api schema-look before|after <file>` is no host: it names the migrations that each database lacks,
changes nothing and ends, with 1 when there is a problem. The bootstrap Job runs it. See
[the native schema bootstrap](../../../infrastructure/bounded-context-runtime/native-schema-bootstrap/README.md#looking-only).

`chase-sets-platform-api schema-apply <file>` brings every database to that schema and ends, with 1 when one is not. The
TypeScript bootstrap runs it where a setting asks for it. See
[going first](../../../infrastructure/bounded-context-runtime/native-schema-bootstrap/README.md#going-first).

## What every bootstrap makes sure of

`chase-sets-platform-api seed` is no host either. It does these parts of the TypeScript bootstrap, in this order, and
ends, with 1 when a step fails.

Where `CHASE_SETS_NATIVE_SEED` is `true`, the TypeScript bootstrap runs it after its own seeds, under the same lock.
Then nothing should be missing, and its last line says so; anything else means that the two
disagree, and the deploy step warns. What every run stores again (the provider profile versions, the content types, the
inclusion policies and the password) does not count as missing. Whatever becomes of it, the bootstrap goes on.

1. It makes the policies that Commercial Terms (2), Settlement (3) and Public Presence (1) begin with, each where no
   event of that policy is stored. What its pages show does not count: they can be behind. One that was taken out of
   force, or was only drafted, stays out. It does not ask `PLATFORM_DATA_PROFILES`, by which the TypeScript bootstrap
   leaves the policies out of some environments.
2. It stores the Catalog's provider profile versions of this release over those that are there, as each release does.
   What an operator wrote stays as it is. Where an operator's version is active, the one of the release is stored as
   deprecated, and the run tells it with the line the
   [runbook](../../../docs/runbooks/catalog-provider-integration-profiles.md) names. Then it makes the records the
   Catalog begins with (its Dimensions, Fields, reference data, Components, Blueprints, Categories and display
   templates) where they are missing, ends what one that was cut off had begun, and adds what this release says more
   of one. What an operator wrote stays, but a display template becomes the release's again, and the items it is for, and
   was for before, are queued for their names to be put together anew: those of its Blueprint, or every item where it
   is for anything else. It writes this release's content types and inclusion policies over those that are there. It
   stops at a record that is out of use, that differs from what it begins with while it is a draft, or whose key
   another record has, and names it. It makes the profiles of product measures that were never made, and writes the
   row of each anew from its events. Each record is one append at the version that was read, where the TypeScript
   bootstrap makes one for each event. It leaves the read models to the worker: it neither runs the projections nor
   tries a blocked stream again, which the TypeScript bootstrap does for reference types.
3. It writes the two rows a worker has to find when it starts, where they are missing: who Marketplace is as a consumer of
   sessions and connections, and the moment label postage counts from. With `CHASE_SETS_RUNTIME_PROFILE` at `landing`, where
   no worker needs them, it writes neither.
4. It makes the account, the user and the membership that `PLATFORM_ADMIN_EMAIL`, `PLATFORM_ADMIN_DISPLAY_NAME` and
   `PLATFORM_ADMIN_ACCOUNT_NAME` describe, where they are missing. Without an address and a password there is nothing to
   make; one without the other is a problem.
5. It stores `PLATFORM_ADMIN_PASSWORD` for them, with each run.

It needs the `DATABASE_URL_` of Identity, Auth, Marketplace, Commercial Terms, Settlement, Public Presence and the Catalog, and
changes nothing when one is missing. A run that is cut off is finished by the next one. Its lines never tell what a setting says.
`native-seed-parity.test.ts` compares it with TypeScript, each going on with what the other made.

## Running a command while no worker does

`chase-sets-platform-api workers-stopped -- <command>` is no host. It does for the Job that prepares a
release what [`bootstrap-quiesce.mjs`](../../../infrastructure/helm/platform/scripts/bootstrap-quiesce.mjs) does in the mode
`helm-hook`, with the same settings. The chart runs it in previews, and the script elsewhere.

1. It notes how many replicas each deployment of `CHASE_SETS_QUIESCE_DEPLOYMENTS` runs. One that is not there has no worker,
   unless `CHASE_SETS_QUIESCE_IGNORE_MISSING_DEPLOYMENTS` is `false`.
2. It pauses KEDA for it, sets it to none and waits `CHASE_SETS_QUIESCE_TIMEOUT_SECONDS` until nothing runs.
3. It waits for the rest of that time until no pod is listed, and tells the command in `CHASE_SETS_QUIESCED_DEPLOYMENTS` which
   deployments have none. A pod that stays is left out there and stops nothing.
4. It runs the command for at most `CHASE_SETS_BOOTSTRAP_COMMAND_TIMEOUT_SECONDS`, then ends it with everything it started.
5. It ends with the command's exit code, 124 after too long a time and 143 after a stop. First KEDA goes on, after every
   one of these ends. A deployment that KEDA does not scale goes back to its count after a failure. After a success the
   rollout sets the count, or this does with `CHASE_SETS_QUIESCE_RESTORE_ON_SUCCESS`.

It differs from the script in these points:

1. SIGTERM and SIGINT end the command and let the worker come back. The process has to get the signal for that, so a shell
   in front of it has to `exec` it. A Job that is killed without one leaves the worker stopped until the next Job.
2. It takes back only what still carries its own `CHASE_SETS_QUIESCE_OWNER`, in one change that Kubernetes makes whole or not
   at all. Where a newer Job has taken over, or somebody has set another count, that stays.
3. The count a deployment ran stands in its annotation `chase-sets.com/replicas-before-quiesce` while it is stopped, so the
   Job after one that was killed gives that count back, and never a higher one. The deployment's generation stands with it:
   where anything of its spec was changed since, as by a count set to none by hand, the note says nothing.
4. A deployment goes back to its count also when this fails before the command has begun.
5. It tries three times to let the worker come back. When that fails after a command that worked, it ends with 1.
6. It starts the command itself and not through a shell, and waits 10 seconds at most for an answer of Kubernetes. Its lines
   hold no answer of it. A setting that is no whole number is refused.
7. A look at a deployment or its pods that gets no answer, a 429 or a 5xx is repeated, with the usual pause between the tries,
   for at most `CHASE_SETS_QUIESCE_TIMEOUT_SECONDS`: a node that has just begun may not reach Kubernetes at once. Any other
   refusal stands, and a change is not repeated, apart from those that let the worker come back (point 5). What the steps
   before the command take beyond that time is taken from the command's, so the Job still ends within its deadline.

It needs no more rights than the script: of KEDA's objects it may only change one, so it reads none.

The Job gives its pod more time to end than the usual 30 seconds: the tries to let the worker come back can take longer where
Kubernetes is slow to answer.

## What a release does first

`chase-sets-platform-api release-start` is no host. It works in the platform's own database, at
`PLATFORM_CONTROL_DATABASE_URL`, once the [schema](../../../infrastructure/bounded-context-runtime/native-schema-bootstrap/README.md)
is there, and ends, with 1 when a step fails. [`bootstrap`](#all-that-a-release-does-in-the-databases) does it too.

1. A projection operation that a worker had in hand waits again once that worker's claim has run out, and one that was to be
   cancelled is. One whose worker stopped a moment ago still has its claim and is left alone: the next worker takes it up. The
   TypeScript bootstrap, API and worker do this too when they start. Here the operation and the event that tells of it are
   stored together.
2. Where `CHASE_SETS_QUIESCED_DEPLOYMENTS` names the worker, it stores that none of an earlier release runs. The API asks for
   that before it writes an event that only a newer worker reads.

`native-release-start-parity.test.ts` compares it with TypeScript.

## The databases of a preview

`chase-sets-platform-api preview-databases` is no host. For each `DATABASE_URL_`, `PLATFORM_CONTROL_DATABASE_URL` and
`PLATFORM_WORK_SIGNAL_DATABASE_URL` it makes the login and the database named there, in the PostgreSQL at
`PLATFORM_PREVIEW_POSTGRES_ADMIN_URL`, and gives Discovery's the extensions that its login may not install. Where they are
there already, the login gets the password of the setting and its database. It waits two minutes for that PostgreSQL to
start. Without that address it does nothing. With it, it refuses every `DEPLOYMENT_ENVIRONMENT` but `preview`, and `test` for its
spec. Unlike the TypeScript it connects with a verified certificate alone, as everything here does. In a preview that is the
authority in `/var/run/secrets/chase-sets/preview-postgres`, which the chart gives the Job with its native command.

`native-preview-databases-parity.test.ts` compares it with TypeScript.

## All that a release does in the databases

`chase-sets-platform-api bootstrap <file>` is no host. It does these in one process, one after another, and ends, with 1 when
one is not done. What was done stays, and a further run does the rest. The file is the one `schema-apply` takes.

1. [The databases of a preview](#the-databases-of-a-preview), where the settings name its PostgreSQL.
2. Every database's [schema](../../../infrastructure/bounded-context-runtime/native-schema-bootstrap/README.md), with the time the
   TypeScript bootstrap gives it, and under the same lock. It keeps that lock until the end.
3. [What a release does first](#what-a-release-does-first).
4. [What every bootstrap makes sure of](#what-every-bootstrap-makes-sure-of).

From step 2 on it takes `BOOTSTRAP_<name of the setting>` before the setting itself, as the TypeScript does: the lock belongs to
a session, which a transaction pool does not keep. It refuses port 25061, and in staging and production every port but 25060.

It is not all that `bootstrap.ts` does:

1. It stops, before it changes a schema, where a database is not empty and lacks a migration that runs TypeScript. Such a release needs
   the TypeScript bootstrap.
2. It brings no projection forward. The worker does that as soon as it runs, so the first sign-in of a new environment can have
   to wait for it, and where registration is by invitation so can the first registration. A page of Auth or Identity
   that read its events again could keep people out for that time. Three of Settlement's pages (payouts, payout readiness
   and protection coverage) are emptied before they are read again. Without the payouts a request could be let through
   that a recent failure stops, without the readiness every request is refused, and without the coverage a refund can
   miss what was reserved for it. So `native-projection-groups.test.ts` refuses a raised revision of any of these and
   says what to do instead. Any other page whose revision a release raises is late until the worker has read its events
   again. That is so for most pages with the TypeScript bootstrap too. In production it brings forward those
   of Auth and Identity (where the administrator's settings are given), those that Settlement and Commercial Terms build
   from their own events, and those the Catalog's seed reads.
3. It knows no data profile. The data of `scenario-seed` and `representative-catalog` stays with the TypeScript.

The chart runs it where `job.nativeCommand` is set, behind
[`workers-stopped`](#running-a-command-while-no-worker-does). That is so in previews and staging. Without the value
the Job runs the TypeScript bootstrap again, and a release with a migration that runs TypeScript takes it out for that
time. `native-bootstrap-parity.test.ts` runs it on empty databases and looks for anything left to the TypeScript.

## What a release asks of agents' revocations

`chase-sets-platform-api activate-agent-grant-revocation` answers the two questions that
`scripts/agent-grant-revocation-release.mjs` asks the TypeScript command of the same name, in the same words. Nothing
runs it yet.

1. `--support` tells the version of revocations that this build knows, without a database.
2. `--status` tells whether revocations are turned on and with which proof, how many are not finished, and how long the
   oldest of them has waited. It changes nothing, and waits up to 10 seconds for a turning on that is under way. It needs
   `DATABASE_URL_IDENTITY`, and `SELECT` on `event_store_events`, `event_store_streams` and
   `identity_agent_grant_revocation_work`.
3. Without an argument the TypeScript command turns them on. This one refuses.

A failure ends with 1 and two lines on the error output: its code and a diagnostic, which name no address. One thing
differs: a connection that cannot be made or that ends is told as a refused login or a failed connection, without the class
of its SQLSTATE, also where the TypeScript command calls it a failed read.

`chase-sets-platform-api report-session-generation-capability <file>` tells what the script's receipt for sign-ins that end
together asks of every pod: the version this build keeps to, its commit and release, and Auth's migrations in their order.
The line is the TypeScript command's. It asks no database and takes the migrations from the schema file of the image
(`/usr/local/share/chase-sets/schema.json`), which the TypeScript command doesn't need to be told. Nothing runs it yet.
`native-grant-revocation-parity.test.ts` compares both commands with TypeScript's.

## Before the TypeScript API goes

Besides the routes that are left to it, this host needs first:

1. The rest of `/mcp`, as [above](#what-agents-find).
2. The turning on of agents' revocations, which a release does with the TypeScript command.

## In the development stack

`CHASE_SETS_DEV_NATIVE_API` puts this host in front of the TypeScript API of `pnpm run dev`, with the
contexts it names; `preview` stands for all that a preview's host answers, and `all` for all that this build
can. Unset, the stack has the TypeScript API alone. Build the host first with `cargo build` here, or name
another build with `PLATFORM_API_NATIVE_BINARY`. Streams of events are counted where the TypeScript API counts
them, so the host answers those of the contexts it has too.

`PLATFORM_API_RELAYS=refused` is passed on to it, and then it also answers `platform-health`: the browser tests
wait until the API says that it is ready. With `all` it asks stand-ins for Stripe, EasyPost, the Catalog's
providers and the social sign-ins (`scripts/dev-provider-stand-ins.mjs`), whatever keys are set. They refuse
everything and say in their log what they were asked. Voyage and eBay have none, and are asked with a developer's
own keys. With both, the TypeScript API is not started at all. Without keys for Voyage and Scrydex it is told
that there are none, and asks neither.

The required browser tests have the TypeScript API alone. The workflow "Native Browser" runs the same specs
through this host each day on main, and by hand
(`gh workflow run native-browser.yml --ref <branch> -f suite=admin -f contexts=all -f relays=refused`). Its
summary tells the share of requests this host answered itself, the routes it left to the TypeScript API or
refused, how long the suite took and the most memory the host had.

## Database access

What the host's login needs whichever context it answers. A context's own README adds to it.

1. In Auth, `SELECT` on `auth_identity_accounts`, `auth_identity_memberships`,
   `auth_identity_user_memberships`, `auth_identity_users`, `event_store_events`,
   `identity_guest_checkout_tokens` and `identity_session_tokens`.
2. In Identity, `SELECT` on `identity_linked_platform_authorizations`, and with `agent-authorizations`,
   `agent-tools` or `operator-session` on `event_store_events`.
3. In Platform Operations, `SELECT` on `platform_policy_documents`.
4. With `READ_CONSISTENCY_HANDLED_EVENTS_ENABLED`, in the database of each context it answers, `SELECT` on
   `event_projection_blocked_streams`, `event_projection_group_generations`,
   `event_projection_group_revisions`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`. There, in the contexts it
   also reads, and in Auth, Identity and Platform Operations where a projection reads their events,
   `SELECT` on `event_store_events` and `USAGE` on `event_store_events_global_position_seq`. Where one
   is missing, a read waits for the checkpoint as without the setting, and its log line says
   `handledEventWaits.queryFailed=true`. That holds for the
   sequence on PostgreSQL 16, which refuses to read it, and on 18, which answers null as for a store
   without events: the host asks for the right first, and without it leaves the append fence alone.
   For a source it has no address of, a read waits for the checkpoint too, and nothing failed.

5. With `PLATFORM_CONTROL_DATABASE_URL`, in that database `SELECT`, `INSERT`, `UPDATE` and `DELETE` on
   `platform_realtime_stream_leases` and `platform_realtime_stream_counters`, and with `agent-tools` `INSERT` on
   `platform_mcp_audit_log` and `SELECT`, `INSERT`, `UPDATE` and `DELETE` on `platform_ucp_idempotency_records`.
6. With `realtime`, in the databases of Catalog, Discovery, Marketplace, Platform Operations and Pricing, as far
   as the host has their addresses, `SELECT` on `realtime_projection_outbox`, `realtime_projection_outbox_retention`,
   `realtime_projection_outbox_topics` and `realtime_projection_topic_heads`.
7. With `agent-commerce`, in the platform's own database what point 5 says of streams, and `SELECT`, `INSERT`, `UPDATE` and `DELETE` on
   `platform_ucp_agent_profiles`, and in Discovery's what its README lists for reads and for a search. In Ordering's
   `SELECT` on `ordering_order_pages`, `ordering_order_line_pages`, `ordering_account_pages`,
   `ordering_payment_deadline_inputs`, `ordering_fulfillment_cancellation_inputs` and
   `ordering_order_payment_disputes`, and for what a checkout would come to on the tables
   that [its README](../../../bounded-contexts/ordering/features/orders/api/ordering-api/README.md#database-access)
   lists for the changes, from point 3 on. In
   Checkout's `SELECT` on `checkout_session_pages`, `checkout_payment_summary_pages` and `event_store_events`. In
   Commercial Terms' `SELECT` on `platform_policy_documents`. To change a checkout, also `SELECT`, `INSERT`,
   `UPDATE` and `DELETE` on `platform_ucp_idempotency_records`, in Discovery's `SELECT` on `discovery_market_listings` and
   `discovery_market_accounts`, and in Checkout's, Inventory's and Marketplace's what [Checkout's README](../../../bounded-contexts/checkout/features/sessions/api/checkout-api/README.md#database-access)
   lists for a checkout that begins and one that is cancelled.

One test needs a database and is ignored without being asked for:
`cargo test the_server_ends -- --ignored`. It wants `PLATFORM_API_TEST_DATABASE_URL` set as the
[mounts' README](../../../infrastructure/bounded-context-runtime/native-api-mounts/README.md) sets
`API_MOUNTS_TEST_DATABASE_URL`, and the two other variables named there. It changes nothing in the database.

## Streams

Server-sent events of the routes in `streams::ROUTES` (`src/streams.rs`). Previews answer all of them here. In staging
and in production they stay with the TypeScript API.

1. A stream takes a place in the platform's own database, where the TypeScript API counts its own
   ([leases](../../../infrastructure/platform-runtime/native-realtime-lease/README.md)). Both are held to the same
   two limits: of a key, and of everybody. Past one of them the answer is 429, and 503 when they cannot be
   counted. A place is renewed while the stream is open and given back when it ends. The places of a host that was
   killed end by themselves after `REALTIME_STREAM_LEASE_TTL_MS`. A stream whose place was lost ends.
2. A stream that waits holds no connection. In each context a third of the pool's connections, rounded down and
   at least one, read for all streams together, so a stream may be told late but the other requests keep the rest.
   Taking, renewing and giving back places has a pool of its own of that size.
3. A stream is read every 500 ms, and at once after it had something to tell. A caller who was told nothing for
   15 seconds gets a comment that says the stream is alive.
4. What was read and is not yet on its way to a caller is at most 8 MiB for all streams. Past it no stream
   reads until a caller takes theirs, and a caller who takes nothing for 60 seconds is cut off. A stream waits
   for its turn to read and for room there until its caller was told nothing for 15 seconds. Then they get the
   comment that the stream is alive, the check of point 5 is made if it is due, and the stream waits again,
   behind the others. A slow read or check can make the silence longer.
5. Whether the caller may still read is asked again every 60 seconds. The stream ends once their session is over
   or no longer allows it. When that cannot be found out the stream goes on, until it failed three times in a
   row. The TypeScript API asks only when a stream opens.
6. A host that is told to stop opens no more streams and ends the open ones at once, between two events. A
   browser connects again by itself, with the last event it had.

## Realtime

`/api/realtime/public/events` and `/api/realtime/account/events` tell a page that something it shows has changed
(`src/realtime/`). They are streams like those above, of a context of their own named `realtime`. It has no database:
it reads the patches that the projections of five contexts keep in theirs.

A request is answered here when the host has the database of every context its topics need, because another native
context uses it. Otherwise the whole request goes to the TypeScript API, before it takes a place. Topics, refusals,
events, their order and bytes, `Last-Event-ID` and `?cursor=` are the TypeScript API's, and a page may go from one host
to the other with the cursor it has. These differ:

1. Every half second one question per context tells which topics moved, for all streams together. Only a stream whose
   topic moved then reads. So a change of a topic everybody has, such as `public:market`, is one read per stream.
2. Nothing wakes a stream: a change is told up to a second after it was stored. The TypeScript API is woken by
   `NOTIFY` where it has a direct connection.
3. A stream of an account's or of staff topics ends when its caller loses the session or a permission, as said above.
   One of public topics goes on.
4. A batch ends at 100 patches or 384 KiB, whichever comes first, and the rest follows at once.
5. The first `heartbeat` names only the contexts of the stream's topics, also when the page's cursor named others.
6. These settings of the TypeScript API are not read, and its defaults hold: the batch size, the poll and heartbeat
   intervals, the number of full batches and of topics.
7. Its metrics are written, but for the three of its wakes and of the reads its streams share. Of its log lines,
   those of each batch and of topics that were put in order are not, and none names the caller's account.

`/internal/realtime/status` says how many such streams this process holds, and of each context that keeps patches its
topics and the number of its last patch, or null when that can't be read. It asks for no session, and the ingress lets
nobody through to it. The TypeScript API's settings, which its own answer lists too, are left out. Who holds the
streams tells of them: where one of them stays with the TypeScript API, so does this.

## What a caller sees

For the routes this host owns:

1. Answers carry `Cache-Control: private, no-cache`, unless the route says otherwise of its own, and Corten's
   security headers.
2. A request over 30 seconds, or 60 for a slow route, is ended with 408 or 503. A write that was already running goes on, so
   it may still take effect. A read ends there, as it does when its caller leaves, but a statement the
   database is working on keeps its connection until it is done. A host that is told to stop does not
   wait for it.
3. The keys of a JSON object may come in another order than from the TypeScript API.
4. A file is an answer like any other until its first bytes are sent. From then on it goes on for as long as
   its caller reads, whatever 2. says, and where a part of it cannot be made the connection ends before the
   end of the file, which no client takes for the whole. A host that is told to stop gives it what is left
   of its 30 seconds. The TypeScript API makes a whole file first and then sends it.
5. Events hold the ids of the request's trace only where `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
6. An agent is not told what is for its buyer's own browser only: a client secret of the payment provider, and where the
   provider goes on with a payment. `native.rs` has it taken out of every JSON answer to a caller with a grant, and of
   every one under `/mcp` and `/ucp`, whoever asks there. The fields stay, with `null`. The rules are in
   [`agent_answers.rs`](../../../infrastructure/bounded-context-runtime/native-api-mounts/src/agent_answers.rs).

For relayed requests: the status, headers and bytes are the TypeScript API's. If it does not
answer, the caller gets 502 `upstream_unavailable`, and a write that was already sent may have
taken effect.
