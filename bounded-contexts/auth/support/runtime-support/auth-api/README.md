# Auth API

Where a person is signed in and with what: the list of sign-ins, one of them, the passkeys of whoever
asks, whether they have a password, and which companies' logins are taken. Who is signed in, which the
pages ask before they draw anything. And how a sign-in ends or goes
over to another account. The routes are for the
[native platform API](../../../../../deployables/platform-api/native/README.md). The TypeScript routes
stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `auth`. Both read and
write the same tables, so requests may be split between them.

| Route | Handler |
| --- | --- |
| `GET /api/auth/sessions` | `sessions.rs` |
| `GET /api/auth/sessions/{id}` | `sessions.rs` |
| `POST /api/auth/sessions/{id}/revoke` | `changes.rs` |
| `POST /api/auth/sessions/{id}/switch-account` | `changes.rs` |
| `POST /api/auth/sign-out` | `changes.rs` |
| `GET /api/auth/session` | `current.rs` |
| `GET /api/auth/admin/session` | `current.rs` |
| `GET /api/auth/passkeys` | `passkeys.rs` |
| `GET /api/auth/password` | `passwords.rs` |
| `GET /api/auth/social/providers` | `providers.rs` |

The host relays the rest:

1. Every other write: signing in, registering, one-time links and codes, passkeys, invitations, and
   choosing an account.
2. The `GET` steps of a social sign-in, which store or use up a one-time state.
3. `GET /api/auth/registration-consent`, which Identity signs, and
   `GET /api/auth/guest-checkout/contact`, which is between services.

A test reads the TypeScript routes and fails when one of them is neither here nor named as left.
Another fails when a sign-in gains a column, until somebody says whether it is told.

## Who may read what

1. The sign-ins are for callers with a session or a grant whose permissions include `security.manage`.
   The permission is looked at after the wait for a write. Its refusal is 403 with
   `{"error":"Forbidden."}`, without a code.
2. A platform administrator who signed in is told of everybody's sign-ins, and can search them. Anybody
   else is told of their own user's alone, under any account, and what they search for is not looked at.
   An agent is anybody else, whoever linked it.
3. A sign-in of somebody else is answered as one nobody has: 404 `not_found`.
4. Passkeys, and whether there is a password, are told to a person's own session, whatever its role, and
   only their own. A guest and an agent are answered 403 `session_required`. No cache keeps either answer.
5. Which companies' logins are taken is open to everybody.
6. Whoever may read a sign-in may end it and move it to another of its accounts. An agent may do that for the
   user it acts for. The sign-in has to be in the list already, and its row says whose it is. Whether it can be
   done is decided on its stream.
7. Whoever has a sign-in may sign out, without any permission. Somebody whom their sign-in lets in no more, since
   they left the account or a guest checkout took its place, may still end it: the one the request's own token
   names, while it lasts. An agent, a connector and whoever has none are 401.
8. Who is signed in is told to whoever asks, about themselves alone. The admin site's own route knows no
   guest and no agent, and of the sign-ins with a company's login only those by Google that were made for
   that site. No cache keeps its answer. Nobody is 401 with `{"error":"Authentication required."}`.

## Secrets and personal data

1. The crate reads seven tables of Auth and names each column. A test fails when its code names another
   one. Who is signed in is looked up by the
   [request actor](../../auth-support/request-actor/README.md), which reads its own and looks for a token by
   its hash.
2. No token, hash or key is read. Of a passkey the crate reads Auth's own id, its user and its two
   times, and of a password only whether the user has one and whether it was set aside. A test fails when the
   code names another column of the two tables, or when one of them gains a column. The ids let nobody in.
   Of the linked logins the crate reads the whole column, in which the company's own id for the person
   and an e-mail address can stand. It looks at the company's name and id and when the login was linked, and
   answers the name alone.
3. Names and e-mail addresses are in the answers and nowhere else. No failure holds a value, and the
   host logs the route of a request without its query, so not what staff searched for. The parity spec
   looks in the logs and in what the host exports for the tokens, names and addresses of its fixture, and
   for what it searched for by a name, an address or a way to sign in.

## Ending and moving a sign-in

1. Each change stores one event at the version it was decided on, and is answered with the id, the version and
   the status. Ending one that was ended stores nothing and is answered the same.
2. Moving one asks, in this order, whether the body is JSON, whether its person is a member of the account it
   names now, whether the sign-in still lasts, and whether the account is a text, one of its accounts, and another
   than the one it is in.
3. Who comes second is answered 409 `conflict`, and has to ask again.
4. Marketplace puts a listing on sale by a grant that rests on a sign-in. Before a sign-in moves its grants are
   closed: this store says that they are closing, Marketplace says that it takes none any more, and only then is
   the event stored, with all of it in the journals of both. A move that could not get that far is answered
   409, and the next try goes on from there.
5. An end waits for nobody. It is stored together with the word that the grants are closing, and Marketplace is
   asked right after it. The answer is the same whatever comes of that. What is left open the TypeScript worker's
   job `auth.session-closure-recovery` closes.
6. Every step until the change is stored has 5 seconds. One that takes longer is 409 as well, and nothing is stored. Only where the commit
   itself takes longer does nobody know. Asking again is safe either way. Where it was the events that could not
   be written in time, the words are those of item 3, and the TypeScript has others.
7. No limit counts these requests, on either host.

A sign-in is looked up for each request, so what one host ended lets nobody in at the other.

## Database access

The host reads `DATABASE_URL_AUTH`, which every context needs, and its login has `SELECT` on
`auth_identity_accounts`, `auth_identity_users` and `event_store_events` already. For these reads it
also needs `SELECT` on:

1. `identity_sessions` and `auth_identity_user_emails`.
2. `identity_passkey_credentials`, of which the columns `credential_id`, `user_id`, `created_at` and
   `updated_at` are enough, and `identity_password_credentials`, of which `user_id` and
   `set_aside_at` are. The parity spec runs with these columns alone.
3. `auth_first_contact_proofs`, of which `user_id`, `proven_at` and `ended_earlier` are enough.
4. `event_projection_blocked_streams`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.

To tell who is signed in it also needs `SELECT` on `auth_identity_account_capabilities`. What else that
takes, every context's requests need already.

For the changes it needs:

1. `INSERT` on `event_store_events`, `SELECT`, `INSERT` and `UPDATE` on `event_store_streams`, and `USAGE` on
   the sequence of the events' positions.
2. In Auth's database and in Marketplace's, `SELECT` and `INSERT` on `event_configuration_store_identity` and
   `event_configuration_guard_history`, and `SELECT`, `INSERT` and `UPDATE` on
   `event_configuration_journal_heads`. The host reads `DATABASE_URL_MARKETPLACE` for that.

In Identity's database it needs `SELECT` on `event_store_events`, to tell somebody with a passkey which other ways to sign in were
switched off.

A read may wait for what Auth does about events of Identity, Ordering, Fulfillment and Payments. For
that it needs nothing in their databases.

## Settings

`GOOGLE_SOCIAL_LOGIN_CLIENT_ID` and `FACEBOOK_SOCIAL_LOGIN_CLIENT_ID`, the TypeScript API's of the same
names. A company's logins are taken where its id is set. The ids are public. The secret beside each stays
with the TypeScript API, which needs both and does not start in production with one of them. Elsewhere
an id without its secret counts here and not there. Without its id here, a company is missing from the
answer and from `otherWays`, and a passkey may be called the only way in although a login of that company is linked. So before
the context is named, both go to `nativeApiContextSettings` in `scripts/render-platform-helm-values.mjs`.
Also see that the environment has both the id and the secret of a company, or neither.

## What it keeps

1. A sign-in that is `active` and past its end is told as `expired`, by the database's clock, whether or
   not Auth has recorded that it ended. The `status` filter and the total go by the same.
2. The newest change comes first. `limit` is held between 1 and 500 and is 50 when left out, and
   `offset` goes up to 10,000. What is no number, or 0, is as if it were left out.
3. `search` finds text in the ids of the sign-in, the user and the account, their names, the e-mail
   address and the way they signed in. `%` and `_` stand for themselves.
4. A user or an account that Auth has no row of is told by its id, and its names are null.
5. A read that names the writes it must see waits for them: one sign-in for the projection of sign-ins
   and the passkeys for the one of users, as `context.json` names them, who is signed in for those of sign-ins,
   users and memberships, and the other routes for every projection of the context.
6. A sign-in with an infinite time cannot be told, and the answer is 500. Nothing writes one.
7. Passkeys come newest first. `lastUsedAt` is null until a sign-in with the passkey, to the millisecond.
8. `otherWays` is how they can sign in without any one of the passkeys: `password` for one that is in use,
   `magic-link` for a confirmed address and `passkey` for another one, which all need an address, then each
   company whose logins are taken here and linked to them. It is empty for somebody without a passkey.
   A way that somebody switched off for them is left out, as Identity's own events say it at that moment.
   `canRemove` is false while it is empty.
9. Whoever proves an address or a number for the first time may end what was set up before it. A password
   that was set aside for that, and a login that was linked by then, are not among the ways. When a login
   was linked is read as a UTC time with milliseconds, as Identity writes it. The TypeScript takes a time
   in other forms too; here such a login counts as one from before.
10. A password is `active`, `needs-confirmation` once it was set aside, or `none`.
11. Who is signed in is looked up once, after the wait, and never told from before it. For an agent the
    TypeScript tells what it found before the wait. So an agent whose grant ended in between is 401 here and was
    still told there.
12. An actor is told what the role grants, less what is withheld until the primary email is verified, and those
    with the reason. What the account was granted beside its roles is told to a member with a verified email
    alone. An agent is told its grant's scopes, each that Auth knows once, and what the member may do.

## Proof

`deployables/platform-api/__tests__/native-auth-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer. It is run like the one for
[Collections](../../../../collections/features/saved-lists/api/collections-api/README.md#proof), on a
cluster of its own.
