# API mounts

What a bounded context gives the native platform API: a `Mount` with its rules and projections, and
`Answers` with the handlers. The host in `deployables/platform-api/native` does the rest. A
context's crate depends on this one and on no web framework, and the host depends on the context.

A rule with a parameter also matches the fixed paths beside it: `/payouts/{id}` takes
`/payouts/forecast`. `Mount::relayed` names the ones the context does not answer. The host looks
there before all rules, so an entry wins over the most specific of them. It does not count while
another context with a rule for exactly that path is enabled, so a context may relay a route of
another by name until that one answers it. An entry may have parameters, and one for `GET` counts for
`HEAD` too. A request that no rule matches is relayed without an entry.

An entry with `asked` counts only for some requests, so a rule can answer the rest of the same path:

1. `Asked::Query`: the query gives a name a value.
2. `Asked::Header`: a header is there.
3. `Asked::NoHeader`: a header is not there, such as the `Idempotency-Key` a write is only served with.
4. `Asked::Larger`: the body has more bytes than this, or does not say how many. It is for a file that this
   host has no room for, and the TypeScript API then gets it as it comes, without a turn or a copy.

A header that is there and empty is there, as it is to Hono. The choice is made before the caller is
known and before the body is read.

When a handler runs, the host has already:

1. Matched the request to one `Rule`.
2. Resolved the caller and refused one who may not, unless the rule is `Access::Open`. Under
   `Access::Optional` it only resolves the caller, and the handler refuses for itself.
3. Waited for the projections the rule names, if the request says which write it reads after.

The body has not been read. `Body::read` applies the host's limit, so an open route can count a
caller against its own limit first. A write runs to its end even when its caller has gone.

A handler answers an `Answer`, or `Failed` for what its caller should learn nothing about: the host
logs the text and answers 500. It records what it commits in `Call::commits`, after the commit, and
the host turns that into the `Chase-Sets-Commit-*` headers.

A handler that learns from the database that the TypeScript API has to answer returns
`Answer::relayed()`, and the host sends the request on as it came, without a body. This is for a read
that in some state of the data stores something. It holds for `GET` and `HEAD` only, and only before
the handler has stored anything. The host does the same by itself with a read that needs more memory
than one answer may have. What the request itself shows belongs in `Mount::relayed`.

A context whose routes tell callers apart by role implements `Answers::answer_acting`, which the host
calls with the caller's membership, role and own session. For every other context it is `answer`.
`Acting::is_platform_admin` says whether the caller is a platform administrator.

Also here, because handlers of several contexts need them: `Query` reads a query string as Hono
does, and `Query::raw` is the text for a route that reads it otherwise; `coerce` holds JavaScript's
conversions, `money` counts in whole cents, `instant` tells
a time that can be recorded, and `Limiter` is the policy-backed rate limiter.

About the wait:

1. A projection that a read still waits for is reported as `behind` or `degraded`. It is
   `caught-up` when it is past the write and only its record of the write is missing. Both hosts
   compare with the write.
2. A wait does not ask the workers to hurry (`platform_projection_wake_intents`). They poll every
   second, so a wait can last that long.
3. A reaction can be waited for by its own checkpoint, as `Waits::All` does. A read that names one
   uses `Waits::Through`, which also waits until the projections in `Reaction::readers` have applied
   the events the reaction appended. `Waits::On` must not name a reaction.
4. `Waits::Through` reads the events of the write from the context that wrote them, so
   `Context::reads` must name it.
5. A write too large to name its events waits until the readers reach the last event the context has.
   Both hosts read that without the append fence.
6. With `Patience::handled_events_only` a projection has to reach only the last event of the write
   that it handles. `handled-events.json` says what each subscription of the TypeScript API handles.
   A test there writes it and compares it:
   `pnpm exec vitest run __tests__/native-handled-events.test.ts -u` in `deployables/platform-api`.
   A context that is not in it waits for checkpoints as before, so a new one is right before it is
   added to that test's list. A reaction, `Waits::Through` and a source whose database the host
   does not have wait for checkpoints too. The host has those of Auth, Identity and Platform
   Operations and of every context it answers, whether or not the `Context` names them.
7. Some routes give up at a time of their own instead of the host's. `route-waits.json` lists them with
   their limits. A context's rules do not repeat them, so a route has them from its first day. The list
   is the TypeScript API's `CRITICAL_READ_CONSISTENCY_ROUTE_TUNING`, and a test there writes and
   compares it: `pnpm exec vitest run __tests__/native-route-waits.test.ts -u` in
   `deployables/platform-api`.
8. A projection that TypeScript may apply inside the request that writes (`inlineApply`, today only
   Checkout's cart) counts as fresh once every event of the write that it handles is recorded as
   applied, even while its checkpoint is behind. `handled-events.json` says which ones those are. A
   write too large to name its events, a blocked or poisoned one and a failed query keep to the
   checkpoint. The login needs `SELECT` on `event_subscription_applications` for it.

One test of these statements needs a database and is ignored without being asked for:
`cargo test locked_checkpoints -- --ignored`. It wants a new, disposable PostgreSQL 16 or 18 that
speaks TLS as `localhost`, and three variables:

1. `API_MOUNTS_TEST_DATABASE_URL`:
   `postgresql://<user>:<password>@localhost:<port>/<database>?sslmode=verify-full&sslrootcert=<ca file>&uselibpqcompat=true`
2. `CHASE_SETS_DEV_POSTGRES_CA`: the same `<ca file>`, as an absolute path.
3. `DEPLOYMENT_ENVIRONMENT=test`, without which that file is not trusted.
