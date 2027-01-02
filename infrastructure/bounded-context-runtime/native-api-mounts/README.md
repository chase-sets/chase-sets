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
4. `Asked::Multipart`: the content type says that the body is a form with files.
5. `Asked::Larger`: the body has more bytes than this, or does not say how many. It is for a file that this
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

`Body::read_files` is for a form with files. It has room of its own, 64 MiB for all requests together, and does not
wait for it: without it the body stays unread, and the handler, which has stored nothing yet, answers
`Answer::relayed()`. The TypeScript API then gets the body as it comes.

A handler answers an `Answer`, or `Failed` for what its caller should learn nothing about: the host
logs the text and answers 500. It records what it commits in `Call::commits`, after the commit, and
the host turns that into the `Chase-Sets-Commit-*` headers, except on the answer of a `GET`. A `GET` that tells what became
of an earlier request names what that stored with `Answer::telling`.

An answer is JSON, or a `File` that its caller saves under a name. `File::whole` is for one that is
small. `File::in_parts` is for one whose bytes are all there in several parts, so that nobody puts them together:
the host sends one after the other and keeps the room of all until the last. `File::in_chunks` is for one that grows with what an account has: it is given what the first
chunk begins from, and each chunk says what the next one begins from. The next is made once its reader
has taken the one before, and nothing else is held between the two, so a chunk must take its connection
and give it back. The first is made before the answer begins, and one that fails is a 500. A later one
that fails, or takes more than 30 seconds, ends the connection before the end of the file. `csv` writes
the lines of one as the TypeScript routes do.

An answer may also be a `Feed`: server-sent events that go on. It is read step by step, and each step says
whether the next one comes at once, comes after a wait, or not at all. Nothing is held between two steps but
what the next begins from, so a step must take its connection and give it back. The host counts the streams of
each key, waits, tells a quiet caller that the stream is alive, and ends it. A step that fails ends the stream,
and its caller connects again. A handler names the key, what to answer when there are too many, and, where the
handler refuses for itself, what its caller has to go on having (`Feed::while_may`).

`job_events` is the feed of a durable job. A context gives it a `Job`: what came after an event, and where the
job stands now. `job_events!` writes the statement for a job store's two tables. It goes on after the last event
its caller names, by `Last-Event-ID` or `cursor`, and ends with the event that ends the job. A caller who missed
more than 250 events or 256 KiB is told `sync.required` with where the job stands, and connects again. One
difference to the TypeScript: whether the job is over is read with its events, in one statement.

A handler that learns from the database that the TypeScript API has to answer returns
`Answer::relayed()`, and the host sends the request on as it came. This is for a read
that in some state of the data stores something, and for a write that cannot be done here. It holds only before
the handler has stored anything, and a write has to have said that it changes only databases
(`room::changes_only_databases`). Its body is sent on too, read or not. The host does the same by itself with a read that needs more memory
than one answer may have. What the request itself shows belongs in `Mount::relayed`.

The host may begin a `GET` twice, and stops it when its caller leaves. A `GET` that stores something, such as the
address another company sends a browser back to, says so in `Answers::stores`. The host then runs it once and to
its end, as it runs a write. An answer may take 30 seconds, and 60 under a rule for which `Answers::is_slow` says so. `Answer::text` without a text is an answer of headers alone, for a redirect.

A context whose routes tell callers apart by role implements `Answers::answer_acting`, which the host
calls with the caller's membership, role and own session, or the grant an agent acts under. For every
other context it is `answer`.
`Acting::is_platform_admin` says whether the caller is a platform administrator,
`Acting::signed_in_within` whether they signed in recently enough for a route that asks for that, and
`withheld` what the role grants once the caller's email is verified.

`launch` says whether buyers can check out yet. The TypeScript API asks that in front of every route that begins
or goes on with a purchase, whichever context it is of. Here each of those routes asks for itself, before it
reads the body, and its context needs `CHASE_SETS_CHECKOUT_CLOSED`. A test of the host reads the TypeScript's
list and fails for a context that has such a route without the setting.

A handler asks a route of another context through an `AskedRoute`, where the TypeScript calls it over HTTP. The
route runs in this process with its own refusal, wait and body, and `Told` has its status, its body and what it
committed. `Asker` is the caller the host has resolved, with the headers that `createForwardedAuthHeaders` sends
on; the key of an attempt is named anew for each question. The context that asks names the databases and settings
of the one it asks as its own, and the host makes the handlers of a context once, so its limits count both. The
route is a task of its own, because one thread's stack is not enough for the handlers of both in a debug build. It
ends with the request that asked. A route that fails, or that only the TypeScript API can answer, is
`Failed` for whoever asks. After a change it is then unknown whether anything was stored, and the one who asked has
to look it up under the key of the attempt.

Also here, because handlers of several contexts need them: `Query` reads a query string as Hono
does, and `Query::raw` is the text for a route that reads it otherwise; `coerce` holds JavaScript's
conversions, `money` counts in whole cents, `instant` tells a time that can be recorded, `origin` says at which
address the caller asked, and none where the host is no host's name, and `Limiter` is the
policy-backed rate limiter. Where the policy cannot be read again it goes on with the one it has, whose age the host
records as `chase_sets_platform_policy_stale_served_age_ms`. It keeps the SHA-256 of a key, so a key takes as much
room however long it is, and it holds 10,000 at the most. For a surface that no policy changes, `Limit::configured` reads its rule from the
context's settings and `Limiter::limited_as_made` counts under it. `Limiter::full_as_made` looks without counting,
for a surface that counts only what went wrong. `Hosted::shared` gives handlers of several contexts the one value of a
type that a host has, for what they have to count or keep together.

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
   A mount waits in its own context, and one that is no context waits in that of its projections.
   A projection of another context can stand among them too. Only a read whose `Waits::On` names it
   waits for it, in that context's database, which `Context::reads` must name.
5. A write too large to name its events waits until the readers reach the last event the context has.
   Both hosts read that without the append fence.
6. With `Patience::handled_events_only` a projection has to reach only the last event of the write
   that it handles. `handled-events.json` says what each subscription of the TypeScript API handles.
   A test there writes it and compares it:
   `pnpm exec vitest run __tests__/native-handled-events.test.ts -u` in `deployables/platform-api`.
   A context that is not in it waits for checkpoints as before, so a new one is right before it is
   added to that test's list. A reaction, `Waits::Through` and a source whose database the host
   does not have wait for checkpoints too. The host has those of Auth, Identity and Platform
   Operations and of every context it answers, whether or not the `Context` names them. A test of the
   rendered values holds each environment to the databases of every source its contexts wait for.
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
