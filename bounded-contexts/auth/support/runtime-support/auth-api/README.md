# Auth API

Where a person is signed in and with what: the list of sign-ins, one of them, the passkeys of whoever
asks, whether they have a password, and which companies' logins are taken. Who is signed in, which the
pages ask before they draw anything. How somebody signs in with a password or a passkey, asks for a link or a
code to sign in with, uses either and registers with it, chooses the account, sets or changes their password, and adds,
registers with or removes a passkey. How somebody signs in with the login of another company. How somebody checks out as a guest and makes that account theirs. What an
invitation to an account is told as before it is accepted, how its link is sent, and how it is accepted. And how a sign-in ends or
goes over to another account. The routes are for the
[native platform API](../../../../../deployables/platform-api/native/README.md). The TypeScript routes
stay, and answer wherever `PLATFORM_API_NATIVE_CONTEXTS` does not name `auth`. Previews name it, and staging
names it for its reads. Both read and write the same tables, so requests may be split between them.

| Route | Handler |
| --- | --- |
| `GET /api/auth/sessions` | `sessions.rs` |
| `GET /api/auth/sessions/{id}` | `sessions.rs` |
| `POST /api/auth/sessions/{id}/revoke` | `changes.rs` |
| `POST /api/auth/sessions/{id}/switch-account` | `changes.rs` |
| `POST /api/auth/sign-out` | `changes.rs` |
| `POST /api/auth/password-sign-in` | `passwords.rs` |
| `POST /api/auth/passkeys/challenge` | `passkey_sign_in.rs` |
| `POST /api/auth/passkeys/sign-in` | `passkey_sign_in.rs`, `webauthn.rs` |
| `POST /api/auth/passkeys/register` | `passkey_making.rs`, `webauthn_new.rs`, `admission.rs` |
| `GET /api/auth/registration-consent` | `registering.rs` |
| `POST /api/auth/register` | `registering.rs`, `admission.rs` |
| `POST /api/auth/magic-link/request` | `requests.rs`, `admission.rs` |
| `POST /api/auth/phone-code/request` | `requests.rs`, `admission.rs` |
| `POST /api/auth/magic-link/consume` | `links.rs`, `reached.rs`, `first_proof.rs`, `agent_grants.rs` |
| `POST /api/auth/phone-code/consume` | `phone_codes.rs`, `reached.rs`, `first_proof.rs`, `agent_grants.rs` |
| `POST /api/auth/invitations/inspect` | `invitations.rs` |
| `POST /api/auth/invitations/acceptance-link/request` | `invitations.rs`, `admission.rs` |
| `POST /api/auth/invitations/accept` | `accepting.rs`, `acceptance.rs`, `first_proof.rs`, `webauthn_new.rs` |
| `POST /api/auth/invitations/acceptance-status` | `accepting.rs`, `acceptance.rs` |
| `POST /api/auth/account-selection/resolve` | `choosing.rs` |
| `POST /api/auth/account-selection/complete` | `choosing.rs` |
| `POST /api/auth/guest-checkout/start` | `guests.rs` |
| `GET /api/auth/guest-checkout/contact` | `guests.rs` |
| `POST /api/auth/guest-checkout/contact` | `guests.rs` |
| `POST /api/auth/guest-checkout/claim-context` | `guests.rs` |
| `POST /api/auth/guest-checkout/claim-link/request` | `claiming.rs` |
| `POST /api/auth/guest-checkout/claim-with-magic-link` | `claiming.rs` |
| `POST /api/auth/guest-checkout/claim-with-passkey` | `claiming.rs`, `passkey_making.rs` |
| `POST /api/auth/guest-checkout/claim-with-continuation` | `claiming.rs`, `reached.rs`, `first_proof.rs` |
| `POST /api/auth/guest-checkout/exit` | `guests.rs` |
| `GET /api/auth/social/{provider}/start` | `social.rs`, `companies.rs` |
| `GET /api/auth/admin/social/google/start` | `social.rs`, `companies.rs`, `destinations.rs` |
| `GET /api/auth/admin/pilot/social/google/start` | `social.rs`, `companies.rs`, `destinations.rs` |
| `GET /api/auth/social/{provider}/callback` | `social.rs`, `companies.rs`, `reached.rs`, `first_proof.rs` |
| `GET /api/auth/session` | `current.rs` |
| `GET /api/auth/admin/session` | `current.rs` |
| `GET /api/auth/passkeys` | `passkeys.rs` |
| `GET /api/auth/password` | `passwords.rs` |
| `POST /api/auth/password` | `password_change.rs`, `others.rs` |
| `POST /api/auth/password/confirm` | `password_change.rs` |
| `POST /api/auth/passkeys/{id}/remove` | `passkey_removal.rs`, `others.rs` |
| `GET /api/auth/social/providers` | `providers.rs` |
| `POST /api/auth/staging-persona-sign-in` | `persona.rs`, in staging alone |

The host relays the rest:

1. The steps of a sign-in with a company whose id this host has and whose secret it does not. See "Settings".
2. `POST /api/auth/staging-persona-sign-in` where the host is not told of the drill's secret.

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
9. Leaving ends the checkout whose cookie comes along, for anybody who is known, and does not say whether there
   was one.
10. Anybody may sign in, register, ask for a link or a code, go to another company to sign in there, and choose an
    account. Whoever is signed in already is the
    one the events name.
11. Whoever is signed in with a session of their own may set, change and confirm their own password and add and remove
    their own passkeys, whatever their role. A guest and an agent are 403 `session_required`.
12. An invitation is told to whoever sends what its link holds, and to nobody else more than what became of it.
    Its link can be asked for by anybody who names it, and goes to the address that was invited alone. Whoever sends
    what the link holds may accept it, and is told what became of that.
13. Anybody may begin to check out as a guest. What a guest does after that is asked for by our own servers, which
    send `x-chase-sets-internal-auth`. Without it the answer is 401 `authentication_required`, before anything is
    counted or looked for. The guest's own token has to come along too, except where they follow the link that was
    sent to them.

## Secrets and personal data

1. The crate names twenty-three tables of Auth and two of Identity, and names each column. A test fails when its code
   names another one. Who is signed in is looked up by the
   [request actor](../../auth-support/request-actor/README.md), which reads its own and looks for a token by
   its hash.
2. Of a passkey the crate tells Auth's own id and its two times. Its public key, its count and the id that the
   browser knows it by are stored in `passkey_making.rs` alone, and read in `passkey_sign_in.rs` alone, to check a
   signature, and the hash of a password
   in `passwords.rs` and `password_change.rs` alone, to compare it. No answer, failure or log holds any of them. A test fails when
   another file names one of these columns, or when one of the two tables gains a column.
   What lets somebody in, or lets them choose an account, is made of 18 random bytes, told once, and kept as
   its SHA-256 alone.
   Of the linked logins the crate reads the whole column, in which the company's own id for the person
   and an e-mail address can stand. It looks at the company's name and id and when the login was linked, and
   answers the name alone. Before a passkey is removed the company's id for the person goes to Identity's code, which
   keeps its hash.
   Whoever signs in with a company's login is told of to Identity by the company's id and the address it gave, which
   Identity stores. What the browser brings back, what the company gives for it and our secret there are in no answer,
   failure or log. A company that fails is told of by its status alone.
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

## What agents read and change

At `/mcp`, `agents.rs` answers these tools with what the routes do. The
[host](../../../../../deployables/platform-api/native/README.md#what-agents-find) lets in operators of the platform and
nobody else, answers a tool only while its route is native, and keeps the keys of the two changes.

| Tool                          | Route under `/api/auth`              |
| ----------------------------- | ------------------------------------ |
| `auth.list-sessions`          | `/sessions`                          |
| `auth.get-session`            | `/sessions/{id}`                     |
| `auth.revoke-session`         | `POST /sessions/{id}/revoke`         |
| `auth.switch-session-account` | `POST /sessions/{id}/switch-account` |

1. Everybody's sign-ins are told and changed, also by an agent of an operator. At the routes an agent has only those
   of the user it acts for.
2. The account of a move is looked at before the sign-in is, and has to begin with `acc_`.
3. What cannot be done is refused in words of the tools' own. A change that came second is refused too. The
   refusal is the answer to its key, so asking again takes a new one.
4. Ending a sign-in waits for nobody, as at its route. Ending one that was ended is answered the same.

`agents/inviting.rs` answers two more, where the routes of Identity are native too: `identity.create-and-send-invitation`
and `identity.resend-and-send-invitation`. Identity stores the invitation, and then the link is sent as
`POST /invitations/acceptance-link/request` sends it, to the page of the invitation at the site the agent asked.

1. The limits of that route count here as well, for the invitation and for the address the agent asks from.
2. Where the link is not sent, for whatever reason, the invitation stays and the caller is told "The invitation was
   saved, but its acceptance email could not be sent." That is the answer to its key. To have the link sent,
   somebody finds the invitation and sends it again under another key.
3. Auth waits up to two and a half seconds until it has read of the invitation. One it has not read of by then is
   stored, and its link is not sent.
4. A host that ends between the two leaves an invitation without a link. What came of its key is unknown, and the key
   invites nobody a second time.
5. The log says that a link was not sent, and not to whom.

## Signing in

1. An address nobody has, somebody without a password and a wrong password get the same answer, 401, and a
   password is compared for each of them, so that it takes as long.
2. Only after the right password is somebody told that they cannot sign in now (403 `user_unavailable`), or that
   the password was set aside (403 `password_needs_confirmation`).
3. Five wrong passwords in five minutes are the last for an address, and for the place they come from. After
   that the answer is 429 `rate_limited` with `Retry-After`. A try is counted before the password is looked at and
   taken back unless it was wrong, so while five are looked at a sixth is refused, whatever its password. Both
   runtimes count in `auth_attempt_counts`, so a limit is one for all their processes. A write runs to its
   end when its caller leaves, so such a try is judged as any other. Only where the host itself ends does one stay
   counted that was not wrong.
4. One password is compared at a time, because each takes 32 MiB. The next waits up to 5 seconds for its turn,
   and is 503 `unavailable` after that. So where many sign in at once, somebody with the right password may be told
   to try again.
5. A password that was hashed in an older way is hashed anew once it was right, unless it was changed
   meanwhile. Each runtime reads what the other one made. One that would take more than 32 MiB to compare is a
   failure (500). Nothing writes one. After a wrong one that takes less to compare, either runtime works on until
   it has taken as long as any other.
6. Somebody with one account is signed in for it, and somebody with several for the one the request names.
   Without a name they get a token to choose with, which lasts ten minutes. It is used up in the transaction that
   keeps what they are given for it, so of several at once the first alone is signed in, and one that ended
   meanwhile is 401 `sign_in_ended`. To look at the choices uses nothing up, and neither does a refused choice.
7. A sign-in begins in the generation of the user's sign-ins that is the current one when it is stored. Where
   that changes meanwhile it is tried again, three times in all, and then it is 409.
8. The first proof of an address or a number ends what was begun before it: the answer is 401 `sign_in_ended`.
   Where the password was changed while the sign-in began, it is 401 as a wrong one is. Either way what was
   given is taken back first.
9. Where the sign-in was for a page of the admin site, only somebody whose role may see the page is let in, and
   only from Google. Everybody else is 403 without a reason. `destinations.rs` holds the pages as the TypeScript
   has them, and a test compares the two.
10. What is sent to sign in with a password, a passkey, a link or a code, to ask for something to sign, to make a
    passkey, to accept an invitation or to choose an account may be 64 KiB, and is 413 `payload_too_large` above that. The TypeScript takes more, which no page sends.
11. The answers of an event and of a token are two transactions. A host that ends between them leaves a sign-in
    that lets nobody in.

## Signing in with a passkey

1. The page asks for something to sign, says whose address was typed, and is told 24 random bytes. Whether anybody
   has the address is not told. They last ten minutes. It says what they are for, which is to sign in or to make a
   passkey, and an address of 320 characters at most. Anything else is 400 `validation_failed` and keeps nothing.
   From one place that is 30 times in five minutes, counted before the request is read, and 429 after that.
2. What was asked for is used up first, by a statement of its own. Whatever comes of the request, it is never
   signed for twice, and of several requests with one signature the first alone goes on.
3. The answers are 401 `passkey_challenge_expired` where it is used up, over or none, 401 `passkey_unknown` where
   Auth does not have the passkey, and 401 `passkey_refused` for everything else that is wrong with it. Which check
   refused is in no answer and in no log.
4. `webauthn.rs` alone decides whether it is the passkey. It has the checks of SimpleWebAuthn 13.3.2, with which the
   TypeScript does it, in the same order, and a test fails when Auth asks for another version. In turn it looks at the id
   and the kind of the answer, what the browser says it was asked by which site, whether the page was within one of
   another site, the site the passkey belongs to, whether the person was there and was verified, the count, whether it
   may be backed up, and the signature.
5. The count has to be higher than the last one, unless the passkey has never counted. It is stored before the
   sign-in begins, and never lowers what another sign-in stored meanwhile. One over 2,147,483,647 does not fit its
   column and is 500, as in the TypeScript.
6. The site is the one the request was sent to, or the page's own where the browser names it and it is the same one.
   Behind a proxy it is the one the proxy names, if `CHASE_SETS_TRUST_FORWARDED_HEADERS` says that it can be trusted.
   A page whose `Origin` is another than the request's `Host` doesn't get this far: the native host answers it 403
   and uses nothing up, whatever the proxy names.
7. Items 2, 6, 7 and 8 of the last section hold here too, and a passkey that is gone once the sign-in has begun
   ends it: 401 `passkey_unknown`.

The TypeScript lets in what is written in more ways than one. Here each of these is `passkey_refused`, and no browser
sends them:

1. Base64url with padding or with characters it does not have.
2. CBOR that is not the shortest, has no length, names a member twice, or is no map where one belongs. More than 64 KiB
   from the authenticator.
3. A signature by ECDSA that is not in DER.
4. A `userHandle` or a `tokenBinding` that is there and is neither null nor of its type.
5. A key of another kind than ES256 on P-256, or RS256 of 2,048 to 8,192 bits. The pages that make a passkey ask the
   browser for these two and for no others.
6. Text of the browser that JavaScript reads as JSON and this host does not: half of a surrogate pair, a number no
   double holds, or more than 128 levels.

## Making a passkey

1. The page asks for something to sign as in item 1 of the last section, for making one, and what comes of it is used up
   first and once, as in item 2. An answer that does not fit is 401 `passkey_challenge_expired`, whatever is wrong with it.
2. `webauthn_new.rs` alone decides whether a browser made the passkey for what it was asked. It has the checks of
   SimpleWebAuthn 13.3.2 in the same order, and shares with `webauthn.rs` how it reads what the browser and the
   passkey say.
3. With `addToSignedInUser` it is another way in for whoever is signed in. Only a session of their own of the last ten
   minutes can add one: 409 for nobody, 403 `session_required` for a guest and an agent, and 403
   `recent_sign_in_required` after that time, or where they have proved an address or a number for the first time since. A
   request that names no page is taken, and one that another site sent is 403 `cross_site_request`.
4. Identity is told first, by `for_auth.rs`, and then the passkey is stored in one transaction with an email to each of the
   person's confirmed addresses. That transaction asks first whether the sign-in they add it with lasts still, as item 5
   of the next section says: where it does not, the answer is 401 `authentication_required`. Then, or where a host ends
   in between, Identity knows of a passkey that lets nobody in. Their other sign-ins stay.
5. Without `addToSignedInUser` it registers somebody new for the address that was typed, whoever is signed in. Item 3 of
   "Asking for a link or a code" says who may, and item 4 of "Using a code" how. They are signed in with it at once, for
   their own account, and nobody has shown that the address is theirs. An address that somebody has is 409: a passkey
   proves nothing about them. Without an address it is 400. What they agreed to is read as in item 10 of "Using a code",
   but what was signed is used up already, so whoever is refused for it makes a passkey again.
6. A passkey has one owner. One that is stored already is 500, as in the TypeScript, and somebody new stays registered
   without a way to sign in.
7. Which check refused is logged as `auth.passkey.refused`, for making one and for signing in, by its name alone.

The TypeScript takes more than this, which no page of ours asks for and no browser sends without that. Here each of these
is `passkey_challenge_expired`:

1. What items 1, 2 and 6 of the list above say, of a new passkey, and a `tokenBinding` that is neither null nor an object.
2. A key of another kind than those that item 5 of that list names.
3. An answer that says who made the passkey: any format but `none` and `packed`, or `packed` with a certificate. One
   that the passkey itself signed is taken, if it names the kind of its own key.
4. An answer whose `id` is not the one that the passkey was made with.
5. What could not be kept or used later: a point that is not on the curve, an RSA key that `ring` does not take, an
   `id` of over 1,023 bytes, a count of over 2,147,483,647, and a `label` that holds a zero character or that JavaScript
   makes no text of.

## Setting and changing a password

1. Only a page of ours may ask: `Origin` has to be there and to be the site the request was for, and
   `Sec-Fetch-Site` must not be `cross-site`. Whoever is signed in is 403 `cross_site_request` from anywhere else, or
   403 `forbidden` where the host refused the request before. Whoever is not is 401 wherever they ask from.
2. Somebody who signed in within the last ten minutes need not know the current password. Whoever sends one has to
   send the right one all the same. Somebody without a password can set the first one only that soon after signing in.
3. A new password has at least twelve characters and is neither a common word, a repeated piece nor a run along the
   keyboard. `strength.rs` has the TypeScript's lists, and a test compares them. One that is stored already is never
   judged.
4. The new password is stored only where the one that was compared is still there, in one transaction with an email to
   each of the person's confirmed addresses. Whoever comes second is 409 `password_change_conflict`. So is somebody
   who proved an address or a number for the first time after this sign-in began.
5. The same transaction first asks whether the sign-in of whoever asks lasts still, and nobody ends it meanwhile.
   Where it does not, nothing is stored and the answer is 401 `authentication_required`. And it uses up the choices of
   an account that are still open and what lets every other sign-in of theirs in.
6. Then those other sign-ins end, and Identity's record says that they sign in with a password. These are transactions
   of their own, in this order. Each can be done again, so where one of them fails the same request finishes the rest:
   for ten minutes the new password counts as the current one of a request that names it as the new one too.
7. A password that a first proof set aside is confirmed by whoever still knows it, while their sign-in lasts as in
   item 5. Nothing else changes then.
8. Five wrong passwords in five minutes are the last for a person, and for the place they come from. Both routes count
   together, as item 3 of "Signing in" says. Removing a passkey counts nothing.
9. A password takes its turn as in item 4 of "Signing in", and the answer is 503 `unavailable` where the turn does
   not come within 5 seconds. A body over 64 KiB is 413 `payload_too_large`.
10. Identity's record is changed by [its own code](../../../../identity/features/accounts/api/identity-api/README.md),
   `for_auth.rs`, on Identity's database, with the events the TypeScript stores by its internal route. No transaction
   of Auth is open meanwhile, so a change holds one connection at a time.

### The platform's own administrator

`platform_admin::set_password` stores the password that the settings have for them, whatever it was. No route leads there;
the host's command `seed` does. A weak one is refused unless it is the one they have. It needs `INSERT` and
`UPDATE (user_id, secret_hash, updated_at)` on `identity_password_credentials`, and the `SELECT` that signing in needs.

## Removing a passkey

1. Items 1, 5 and 10 of the last section hold here too. Whoever signed in more than ten minutes ago is 403
   `recent_sign_in_required`.
2. The passkey that is their only way in stays: 409 `last_sign_in_method`. The other ways are those of `otherWays`
   below, but that a company's login only counts where Identity says that it is theirs. Auth's copy may be behind.
3. It is removed in one transaction with an email to each of the person's confirmed addresses. Removals by one person
   take turns, so that of two at once the second no longer counts the first one's passkey. One that waits over 5
   seconds is 409 `conflict` and removes nothing.
4. Then every other sign-in of theirs ends. Once no passkey is
   left, Identity's record says that they sign in with none, and where one was added meanwhile, that they do. Each step
   can be done again, so where one of them fails the same request finishes the rest.
5. One that is not theirs, or is gone, is answered as one that was removed. Nobody is told by email, and all else is
   done all the same.

## Asking for a link or a code

1. A link is kept for its address and told by one event, and the worker sends it. A code is kept for its number and
   put in the outbox with its text message. The answer names what was asked for and when it ends, and holds neither
   the link nor the code. A host that ends in between leaves one that nobody is sent.
2. Whether they may sign in is looked at when they use it. Only whether Auth knows the address or the number is
   looked at here, because nobody else gets one unless they may register.
3. Who may register is said by `REGISTRATION_ADMISSION_MODE`: `open` for anybody, or `invitation` for an address
   that the waitlist admitted, or that has an invitation that still lasts. A number has neither. Everybody else is
   403 `registration_admission_required`.
4. An address at a domain that gives them away for a while is 403 `disposable_email_domain` where
   `REGISTRATION_DISPOSABLE_EMAIL_MODE` is `enforce`. `log-only` lets it by, and nothing is logged.
5. Three in an hour are the last for an address or a number, and ten for the place they are asked from. Those that
   are refused count too, unless there was no number at all. The answer after that is 429 `rate_limited`.
6. The link leads to the site the request was for, as in item 6 of "Signing in with a passkey", and to a page of that site or
   to the usual one.
7. A number is kept with its country, which is the United States for ten digits.
8. Unlike a sign-in, a link names no commit in its answer, as in the TypeScript: nothing that is read shows it.

## Registering by a page

1. The page asks what has to be agreed to, and gets a list that Identity signed, with the time. It sends that back with
   whether it was agreed to. The list has the terms of service and the privacy policy, each once it is in force, and is
   empty before. One that Identity did not sign is 400 `registration_consent_not_server_minted`, one that is over a day
   old or more than 5 minutes ahead `registration_consent_expired`, and one that nobody agreed to
   `registration_consent_affirmation_required`, with the `reason`. One that is no longer what is asked for is 400
   `registration_consent_expired` too, with the `reason` `superseded`. Either host takes what the other one signed.
2. A password may be left out. One that is too weak is 400 as at a change, before anything is counted. After that three
   in an hour are the last for the place they come from, whatever comes of them. The answer then is 429 `rate_limited`.
3. Items 3 and 4 of the last section say who may, and item 4 of "Using a code" which names are refused and that nobody is
   registered twice. An address that Auth knows is 409 `email_already_taken`.
4. Whoever registered a moment ago is not known to Auth yet. The password they chose shows that they are the same person,
   and lets them go on where a host died. With another one, with none, or with one that was set aside since, they are 409
   as well.
5. Identity stores the person first, by `for_auth.rs`, then that they have a password, and Auth the password after
   that. A host that ends in between leaves somebody without a password, who gets in by a link. They are signed in at
   once, for their own account, and nobody has shown that the address is theirs.
6. What Auth knows of the person, the address, the account and the membership is stored right away, as its projections
   would, because the pages that follow read it.
7. Where `CHASE_SETS_RUNTIME_PROFILE` is `landing`, everybody is 403 `registration_disabled` unless
   `ADMIN_REGISTRATION_ENABLED` is `1`, `true`, `yes` or `on`.

Two things differ from the TypeScript:

1. A body over 64 KiB is 413.
2. The password is hashed before anybody is registered. While others are compared for over 5 seconds the answer is 503,
   and nobody is left without the password they chose. The TypeScript hashes it after that.

## Using a code

1. A code is right for the request it was sent for and for its number, until it is over or used. Spaces and dashes in
   it do not count. The right one is used up at once, whatever comes of the rest. The fifth wrong one is the last, and
   then the code is worth nothing. The answer is 401 for all of that, in the same words.
2. Five tries in ten minutes are the last for a number, and ten for the place they come from, right or wrong. The answer
   after that is 429 `rate_limited`. Without a number or a code it is 400, and nothing is counted.
3. Somebody Auth knows by the number, or whom the code was sent for, is signed in as in items 2, 6, 7 and 8 of "Signing
   in". Before that Identity is told that the number is theirs and that they sign in with codes, where it does not know.
4. Anybody else is registered where item 3 of the last section lets them in: a person, a personal account and their
   membership as its owner, by Identity's own code, `for_auth.rs`. The name they are called by is the one the request
   holds, or the number. One that Identity does not take is 400 with its code, and one that somebody has is 409. The
   same number registers one person however often it is sent a code, so the next code goes on where a host died.
5. Until somebody has proved an address or a number, nobody knows who set them up. One that an operator confirmed for
   them is verified, but is no proof of theirs. So the first proof ends what was there before it: sign-ins, choices of
   an account, passkeys, logins of companies, extensions, and what agents may do in any account. A password waits until
   they confirm or replace it. The answer then holds `firstProof`. Made from a sign-in of their own, the proof ends
   nothing.
6. Unless the first proof was made from a sign-in of their own, any other address or number that was there at it lets
   nobody in until it is confirmed after it, by whomever: 403 `user_unavailable`.
7. `auth_first_contact_proofs` says which proof was the first. It is written before anything ends, together with the end
   of what Auth itself keeps, and settled by the sign-in that follows. Each step can be done again, so where one fails,
   or the host ends, the next code finishes the rest.
8. The grant of an agent ends in Identity's database, in `agent_grants.rs`, by the rules of the job that finishes
   revocations, `auth.agent-grant-revocation-recovery`. Where Marketplace relies on it, it is asked first, as before a
   sign-in moves. Until revocations are recorded by themselves the grant just ends, as in the TypeScript. That host notes
   such a request in `identity_agent_grant_dormant_requests` while it is under way. This one needs no note: the
   transaction that ends the grant holds the lock against turning recovery on, and looks whether it is on.
9. Identity's events name the request's own trace. As in the TypeScript, the answer names none of them.
10. Whoever is new may bring `registrationConsent`, what the page showed them with their answer, and it is held to item 1
    of "Registering by a page". Without it, or with null, they agreed to nothing, which is enough while nothing is in
    force. Where it is refused, nobody was registered and the same code can be used again until it is over. How often it
    was tried wrong still counts. Whoever is there already is not asked. With a link, an answer that the browser kept
    comes with the link it was given for, as `registrationConsentTokenId`. With another one it counts as none.

## Using a link

1. A link is right until it is over or used, and is used up at once, whatever comes of the rest. After that it is 401, and
   so is one that nobody was sent.
2. Five tries in ten minutes are the last for one link, and ten for the place they come from, right or wrong. The answer
   after that is 429 `rate_limited`. Only the hash of what is sent is looked for, and what is counted is the hash of that.
3. What comes after it is as in items 3 to 10 of the last section, for an address instead of a number, by the same code,
   `reached.rs`. Four things differ:
   1. Identity is told that the address is theirs whatever Auth knows of it, and nothing about codes.
   2. Whoever is new is called by what stands before the `@`.
   3. Whoever is new and was let in by a wave of the waitlist is a founder for 60 days from then on. Identity stores that
      together with their account, or later where the account is there without it.
   4. The answer names the commit that says the address is theirs.
4. A link can hold the details of a registration that is finished when it is used. Nothing makes one, and a test looks at
   that. The TypeScript could finish it. Here the answer is 503, and the link can still be used there.

## Signing in with another company

1. The first step keeps the hash of a new state, with what somebody came for and where they go after it, and sends the
   browser to Google or Facebook. The second uses the state up, whatever comes of it, and asks the company who it was:
   one request for a token and one for the profile. Neither is sent again or anywhere else than to the company's own
   address, and each may take 10 seconds. The TypeScript waits longer and follows where it is sent on to.
2. Both steps are a `GET` that stores something, so the host runs each once and to its end. They are not among the writes
   that `auth:writes` leaves to the TypeScript API.
3. Every answer to a browser is 302. Whoever is not signed in goes back to the page they came from, with the reason in
   `socialLoginError`. Only a company we do not know or have not set up, and an admin site without a workspace, are 404 at
   the first step.
4. Identity alone says whose a login is. One that two people linked lets in nobody: `provider_link_repair_required`.
5. An address counts as proved where the company says so, which Facebook never does. Then the same follows as from a link:
   items 5 to 7 of "Using a code". A login nobody has is linked to whoever has that address, or registers somebody new
   where "Asking for a link or a code" lets them in. With an address that is not proved somebody signs in some other way
   first and links the login then.
6. Whoever is signed in links a login to themselves, whatever its address, and to nobody else. That rests on their
   sign-in: where a first proof has ended what was there before it, they are told to sign in again. So is somebody whose
   login was linked before that proof.
7. For the admin site the workspace has to be one of ours, the address has to be proved and to belong to somebody there,
   and they need a role that opens the page they came for. Nobody is registered. An answer for the new admin pages says so
   in `x-auth-admin-pilot-workspace`, which permits nothing, and no cache keeps it.
8. After a change in Identity the answer waits up to 2.5 seconds until Auth has read of it, and is the same where it takes
   longer.
9. The cookies are `Secure` where the site is reached by HTTPS, as the browser knows it. The TypeScript goes by the address
   its own process was asked at.
10. Letters beyond ASCII in the address of a page are escaped. The TypeScript sends some of them as they are and fails
   for the others.
11. What somebody new agreed to comes in the cookie `chase_sets_registration_consent`, which the page sets with the company
   it is for and the `state` they were sent there with. It is read only of somebody who came to register. One for another
   company or another `state`, or one that nobody can read, counts as none. Where it is refused they go to the registration
   page, wherever they came from, with `registration_consent_unavailable` and the page they wanted. The cookie is cleared
   then, by every sign-in, and when a browser is sent to a company.
12. Where the address changed while the login was linked, the answer is `provider_failed`. The TypeScript says that the
   login belongs to somebody else.

## Invitations

1. An invitation is `accepted`, `revoked`, `expired`, `pending` or `unavailable`. The first three are told by what
   Auth knows. Whoever was invited, by whom, to which account and as what is told of a `pending` one alone, once
   Identity says that the token is the one of its last link and that it still lasts. Whatever keeps Identity from
   saying so, the answer is `unavailable`. `registers` says whether Auth knows nobody with that address, so that the page
   can show first what somebody new agrees to.
2. A new link takes the place of the last one. It ends as a link to sign in does, or with the invitation where that
   is sooner. Its token is told by the email alone: Identity keeps the hash, and no answer and no log holds it.
3. One that is not pending any more, for Auth or for Identity, is 404. One that ends sooner for Identity than for Auth
   is 403, and nothing is stored.
4. Identity asks for the link right after it stored the invitation, and says so with `chase-sets-read-after-write`.
   Then the host waits up to 2.5 seconds until Auth knows of it. One that is not there after that is 503
   `projection_freshness_timeout`, and can be asked for again.
5. Three links in an hour are the last for an invitation, and ten for the place they are asked from, which is counted
   first. Those that are refused count too. The answer after that is 429 `rate_limited`.
6. Item 4 of the last section holds for the address that was invited, and item 6 for the page the link leads to.
7. Identity's event is stored first, by `for_auth.rs` as with a password, and the email after it. A host that ends
   in between leaves a link that nobody is sent, and the one before it is worth nothing either. Asking again helps.
   As in the TypeScript, the answer names no commit.

## Accepting an invitation

1. The page makes up a random id for the attempt, and sends it in the body and as `Idempotency-Key`. It sends the same
   request again until it is told what came of it. A request that names no attempt, or one that is not as the TypeScript
   has it, is 400 `invitation_attempt_invalid`.
2. An attempt is a stream of its own, `auth.invitation-acceptance-<id>`. Its first event says whom it lets in, to which
   account and as what, and which ids their membership, their passkey or password and their sign-in will have. Each step is stored after it
   is done, so whoever goes on with it, on this host or the other, goes on where it stopped. A step that was done and
   not stored is found to be done.
3. The steps are, in this order: whoever is new is registered, what they sign in with is kept, Identity accepts the
   invitation and makes the membership, their address counts as theirs, Identity knows what they sign in with, and they are signed in.
   Before each step that Identity is part of, it says whether the link still lets them do it.
4. Whoever is there already accepts with the password they have, or adds a passkey. Another password is 400, and the
   attempt can go on with the right one. The link is a proof of their address, so items 5 to 7 of "Using a code" hold,
   and a password that was set aside is answered for as when it is confirmed or replaced. They are told of a new way to
   sign in by email.
5. Whoever is new is registered as in items 4 and 5 of "Using a code" and item 3 of "Using a link", with the id that the
   attempt gave them. Who may register is not asked, because somebody invited them. A password that is too weak is 400,
   and that try does not count. What they agreed to comes with the attempt as `registrationConsent`. Without it, or where
   they did not agree, it is 400 `registration_consent_affirmation_required` if something is asked for now. One that shows
   other texts than are asked for now, or that is more than a day old or more than 5 minutes ahead, is 400
   `registration_consent_expired`. So is one whose `resolvedAt` is not written in a form that this host reads. Nothing is
   stored in any of these cases. Everything else about it is for Identity to say once the attempt has begun, and the same attempt goes
   on with one that counts.
6. A passkey is made as in "Making a passkey", for the address that was invited. What it was to sign is used up in the
   transaction that keeps the passkey, so an attempt that stopped before that goes on with the same one. One that is
   refused is 400 `invitation_attempt_invalid` here.
7. What lets them in is told once. Whoever asks again after that is told `accepted-reauth-required`, and signs in.
8. The answers are 409 `invitation_attempt_conflict` where the request says something else than the attempt it names,
   and 503 `invitation_attempt_ambiguous` where nobody can say now what came of it. That is also the answer where the link lets
   nobody accept anything, whatever the reason.
9. What became of an attempt is told to whoever has its link and its id: `confirming`, `accepted-reauth-required`, or
   `ambiguous` where there is none.
10. Five requests in an hour are the last for an invitation, and ten for the place they come from, which is counted first.
    Asking what became of one counts too. The answer after that is 429 `rate_limited`.
11. One request at a time goes on with an invitation, on both hosts together. They take the same advisory lock. This host
    holds it in a transaction that does nothing else, because a pooler may give the next statement outside of one to
    another connection. Whoever comes meanwhile is 503. All native hosts together work on one acceptance at a time,
    by a second lock, because each holds a connection while it needs another. The next waits up to 5 seconds for its
    turn, and is 503 after that. A pooler needs two connections for Auth at least.
12. `auth_invitation_acceptance_attempts` is for retention alone. Nothing here reads what it says.

Unlike in the TypeScript the password is hashed or compared in its turn, as in item 4 of "Signing in". Where the turn does
not come within 5 seconds the answer is 503, and the attempt goes on when it is sent again. A `label` with a zero
character is 400 before anything is stored, because an attempt with one could never end.

## Checking out as a guest

1. Whoever begins gets an account of nobody, called `Guest`, and a token of it for a day. The token is made and kept as
   item 2 of "Secrets and personal data" says. Thirty in five minutes are the last for the place they come from.
2. A guest says once who they are, with an address and a name. The same again is the same answer, and anything else is
   409 `guest_contact_locked`. Where Auth knows the address the answer is 409 `account_sign_in_required`.
3. To make the account theirs, a guest asks for a link for one payment. That makes two tokens, for as long as a link
   lasts: one for the page they are on, and one in the link that goes to their address by the outbox. They are of one
   row, so using either is the end of both.
4. With the token of the page, or with a new passkey, they are somebody new, and only while nobody has the address. It
   does not count as shown to be theirs. The token of the page is used up before that is looked at a second time.
5. The link shows that the address is theirs, so it also does for somebody who is there already. Items 5 to 7 of "Using a
   code" then hold. Their browser does not have to know the guest.
6. Identity stores whoever is new, then that the account is theirs, and Auth signs them in for that account after that.
   The guest's token ends then, and after a link every token of the account.
7. Twenty steps in an hour are the last for the place they come from, and five of each kind for one guest or one link.
   Reading what the guest said has counts of its own, sixty in an hour for a guest and 300 for the place. The answer
   after that is 429 `rate_limited`.
8. Beginning names no commit in its answer. The three ways to become somebody name those of Identity first.

The host differs from the TypeScript in three things:

1. A body over 64 KiB is 413.
2. A body that is `null` is 500 at each step before the guest is looked for. The TypeScript looks for the guest first,
   so whoever is none is 401 there.
3. Reading what a guest said waits, for a request that names the writes it must see, before the header of our own servers
   is looked at. Whoever sends none may be told 503 where the wait takes too long.

## Ways that are switched off

1. A way to sign in that somebody switched off for a person lets them in no more. Every sign-in asks Identity's own
   events for it, because Auth's copy may be behind, and before anything of the person's changes. Where Identity
   cannot be asked nobody is signed in: the answer is 500, and `provider_failed` on the way back from another company.
   `switched_off.rs` asks.
2. The answer is the one for a proof that is no good, so it does not tell that the way is off:

   | Way | Answer |
   | --- | --- |
   | Password | 401 as a wrong one, and it stays counted |
   | Passkey | 401 `passkey_refused` |
   | Link or code | as for one that is used up |
   | Another company | `user_unavailable` |
   | A choice among accounts, when it is made | 401 `sign_in_ended` |
   | A guest's link, for somebody who is there already | 401 as for a link there is none of |
   | An invitation, for somebody who is there already | as for one that cannot sign in now |
   | Registering again with the password that is theirs already | 409 as for an address that is taken |

3. Somebody signed in who adds such a way turns it on by that, unless their own sign-in began with it. Then a password
   and a passkey are 403 `recent_sign_in_required`, as where the sign-in is too long ago, and another company is
   `authentication_required`. To Identity all other companies are one way.
4. One that is off does not count as another way to sign in where a passkey is removed. Identity records the end of the
   way "passkey" itself where the last one is removed, which switches nothing off: a new passkey turns it on again.

## The sign-in of the connector's drill

`POST /api/auth/staging-persona-sign-in` gives the drill of the seller's extension a link for one of two people that
staging's seed makes. There is no such route in any other environment.

1. The setting `CONNECTOR_STAGING_PERSONA_MAGIC_LINK_VERIFIER_SHA256` turns it on. A host that has it does not start
   where `DEPLOYMENT_ENVIRONMENT` is anything but `staging`, whichever contexts it answers. In staging a host that
   answers the route does not start with a text that is no SHA-256 digest in lower case. Without the setting the host
   starts, and leaves the route to the TypeScript API.
2. `persona.rs` looks at both again, and is 404 where one of them is not as it has to be.
3. What is asked comes in this order. Nothing is read or counted before the last two:

   | Asked | Otherwise |
   | --- | --- |
   | `Origin` and `Host` are the marketplace's in staging. What a proxy says of them is not believed | 403 `origin-refused` |
   | The bearer is the drill's secret. Its digest is compared in the same time whatever is sent | 401 `secret-refused` |
   | `alias` is `card-vault` or `sealed-stockroom` | 403 `alias-refused` |
   | `destination` is `marketplace`, `admin` or left out | 403 `destination-refused` |
   | They are active, may sign in with a link and act for their account | 409 `not-ready` |
   | 3 links for each of them and 10 for a place in ten minutes | 429 `rate_limited` |

   A page of another site is refused by the host itself, 403 `forbidden`.
4. The link lasts ten minutes, or as long as other links where that is less, and lets in once. Only its hash is kept,
   and nobody is sent it. No answer may be kept, and neither the secret, its digest nor the link is in a failure or a log.
5. A body over 64 KiB is 413 here.

## Database access

The host reads `DATABASE_URL_AUTH`, which every context needs, and its login has `SELECT` on
`auth_identity_accounts`, `auth_identity_users` and `event_store_events` already. For these reads it
also needs `SELECT` on:

1. `identity_sessions` and `auth_identity_user_emails`.
2. `identity_passkey_credentials`, of which the columns `credential_id`, `user_id`, `created_at`, `updated_at`,
   `external_credential_id`, `public_key` and `sign_count` are enough, and `identity_password_credentials`, of which `credential_id`, `user_id`,
   `secret_hash`, `set_aside_at` and `updated_at` are. The parity spec runs with these columns alone.
3. `auth_first_contact_proofs`, and `identity_phone_code_tokens`, of which every column but `created_at` is read or
   compared. `identity_magic_link_tokens`, of which `token_id`, `user_id`, `email`, `token_hash`, `expires_at`,
   `consumed_at` and `pending_registration` are enough.
4. `auth_identity_user_phones`, of which `phone` and `user_id` are enough, and `auth_identity_invitations`, of
   which `invitation_id`, `account_id`, `email`, `role_key`, `status`, `expires_at` and `invited_by_user_id` are.
5. `event_projection_blocked_streams`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.
6. In Public Presence's database, `public_presence_waitlist_signups`, of which `email`, `admitted_wave` and
   `beta_invitation_id` are enough. The host reads `DATABASE_URL_PUBLIC_PRESENCE` for that.

To tell who is signed in it also needs `SELECT` on `auth_identity_account_capabilities`. What else that
takes, every context's requests need already.

For the changes it needs:

1. `INSERT` on `event_store_events`, `SELECT`, `INSERT` and `UPDATE` on `event_store_streams`, and `USAGE` on
   the sequence of the events' positions.
2. In Auth's database and in Marketplace's, `SELECT` and `INSERT` on `event_configuration_store_identity` and
   `event_configuration_guard_history`, and `SELECT`, `INSERT` and `UPDATE` on
   `event_configuration_journal_heads`. The host reads `DATABASE_URL_MARKETPLACE` for that.
3. To sign somebody in, `INSERT` and `UPDATE` on `identity_session_tokens`, `SELECT`, `INSERT` and `UPDATE` on
   `identity_account_selection_tokens`, and `UPDATE` on `identity_password_credentials`, of which `secret_hash`
   and `updated_at` are enough.
4. To sign somebody in with a passkey, `SELECT`, `INSERT` and `UPDATE` on `identity_auth_challenges`, of which
   `consumed_at` alone is updated, and `UPDATE` on `identity_passkey_credentials`, of which `sign_count`,
   `credential_device_type`, `credential_backed_up` and `updated_at` are enough.
5. To keep a link or a code, `INSERT` on `identity_magic_link_tokens`, `identity_phone_code_tokens` and
   `notification_outbox`, and `USAGE` on the sequence of the last one.
6. To change a password, `INSERT` on `identity_password_credentials` and `UPDATE` of its `set_aside_at` too, and
   `SELECT` on `identity_session_tokens` for the other sign-ins.
7. To use a link, `UPDATE` on the `consumed_at` of `identity_magic_link_tokens`. To use a code, `UPDATE` on `identity_phone_code_tokens`, of which `consumed_at`, `invalidated_at`,
   `failed_attempt_count` and `delivery_code` are enough. For either, `INSERT` on `auth_identity_accounts`, and `INSERT` and `UPDATE`
   on `auth_first_contact_proofs`, of which `settled_at` alone is updated. For what a first proof ends, `DELETE` on
   `identity_ucp_oauth_authorization_codes` and `SELECT` on its `user_id`, and on `auth_connector_grants` `SELECT` on
   `user_id`, `revoked_at` and `revision` and `UPDATE` on `revoked_at`, `revision`, `code_hash`, `access_hash` and
   `refresh_hash`.
8. To accept an invitation, `INSERT` on `auth_invitation_acceptance_attempts`, `SELECT` on its `attempt_id` and `terminal_at`,
   and `UPDATE` on the latter. To register somebody by a page, `INSERT` on `auth_identity_users`, `auth_identity_user_emails` and
   `auth_identity_user_memberships` too, and `UPDATE` of what can change of them: on the first every column but
   `user_id`, `passkey_credential_ids` and `social_login_links`, on the second `contact_method_id`, `is_verified`
   and `updated_at`, and on the third every column but `membership_id`.
9. In Identity's database, what a change of a user or an invitation takes: `SELECT` and `INSERT` on `event_store_events`, `SELECT`,
   `INSERT` and `UPDATE` on `event_store_streams`, and `USAGE` on the sequence of the events' positions. The host
   reads `DATABASE_URL_IDENTITY`, which every context needs. To register somebody, `SELECT` on the `account_id` and
   `display_name` of `identity_accounts` too, and `SELECT`, `INSERT`, `UPDATE` and `DELETE` on
   `identity_account_display_name_reservations`. To find who has an address that was invited, `SELECT` on the `email` and
   `user_id` of `identity_user_emails` and the `user_id` of `identity_users`. To end the grants of agents, the tables of item 2 there too,
   `UPDATE` on `identity_linked_platform_authorizations`, of which `status`, `revoked_at`, `revocation_reason` and
   `updated_at` are enough, `INSERT` on `identity_agent_grant_revocation_work` with `SELECT` on its `account_id` and
   `grant_id`, and `USAGE` on the sequence of its positions.
10. To make a passkey, `INSERT` on `identity_passkey_credentials` and `identity_passkey_lookup`, `UPDATE` on the latter, of
   which every column but `external_credential_id` is enough, and `SELECT` on its `external_credential_id`. To remove one, `DELETE` on `identity_passkey_credentials` and `identity_passkey_lookup`, and `SELECT` on
   the `credential_id` and `user_id` of the latter.
11. To count tries, `SELECT`, `INSERT`, `UPDATE` and `DELETE` on `auth_attempt_counts`.
12. To check out as a guest, `SELECT` and `INSERT` on `identity_guest_checkout_tokens`, and `UPDATE` of its `contact_email`,
   `contact_name`, `revoked_at` and `updated_at`. To make the account theirs, `SELECT` and `INSERT` on
   `identity_guest_checkout_claim_tokens`, and `UPDATE` of its `consumed_at`.

13. To sign in with another company, `INSERT` on `identity_social_login_states`, `UPDATE` of its `consumed_at`, and
   `SELECT` on `state_hash`, `provider_name`, `journey`, `return_to`, `admin_destination`, `expires_at`, `consumed_at`
   and `created_at`.

A read may wait for what Auth does about events of Identity, Ordering, Fulfillment and Payments. For
that it needs nothing in their databases.

## Settings

`GOOGLE_SOCIAL_LOGIN_CLIENT_ID` and `FACEBOOK_SOCIAL_LOGIN_CLIENT_ID`, the TypeScript API's of the same
names. A company's logins are taken where its id is set. The ids are public. `GOOGLE_SOCIAL_LOGIN_CLIENT_SECRET` and
`FACEBOOK_SOCIAL_LOGIN_CLIENT_SECRET` are the secrets beside them, which the TypeScript API needs too: it does not start
in production with one of the two. Elsewhere an id without its secret counts here and not there.
While this host has an id alone, it leaves the steps of that company's sign-in to that API. Without its id here, a company is missing from the
answer and from `otherWays`, and a passkey is called the only way in, and stays, although a login of that company is linked. So
`nativeApiContextSettings` in `scripts/render-platform-helm-values.mjs` gives it both ids and both secrets.
Also see that the environment has both the id and the secret of a company, or neither.

`ADMIN_GOOGLE_WORKSPACE_HOSTED_DOMAINS` names the workspaces at Google whose people the admin site is for, with a comma
between each, as there. Without it nobody signs in for that site with Google.

`NATIVE_SOCIAL_LOGIN_BASE_URL` is for tests alone: where a stand-in for the companies answers. It may only be on the same
machine. With another address no company is asked at all.

`AUTH_SOCIAL_LOGIN_STATE_TTL_MS` says how long somebody may be away at a company: 10 minutes where it is not set.
`AUTH_SESSION_TTL_MS`, `AUTH_ACCOUNT_SELECTION_TTL_MS`, `AUTH_CHALLENGE_TTL_MS`, `AUTH_MAGIC_LINK_TTL_MS` and
`AUTH_GUEST_CHECKOUT_TTL_MS` say how long a sign-in, a choice, a code or what a passkey is to sign, a link, and the token
of a guest last: 14 days, 10 minutes, 10 minutes, 15 minutes and a day where they are not set. The TypeScript API does not start with a time below or above what it allows.
Here such a time counts as none.

`CHASE_SETS_TRUST_FORWARDED_HEADERS` is the TypeScript API's too. Where the two differ, a passkey that signs somebody in
at one of them is refused by the other, a link leads elsewhere, and a password cannot be changed at the one that takes
our pages for others.

`CHASE_SETS_MARKETPLACE_ORIGIN` is where the email about a changed password or a removed passkey leads, as there. Without it, it leads to the
site the request was for.

`REGISTRATION_ADMISSION_MODE`, `REGISTRATION_DISPOSABLE_EMAIL_MODE`, `REGISTRATION_DISPOSABLE_EMAIL_DOMAINS` and
`DEPLOYMENT_ENVIRONMENT` are the TypeScript API's too, and mean the same. With a mode nobody knows that API does not
start. This one then admits fewer. Without a mode it is `open` in an environment that is known to be short-lived, and
`invitation` in every other.

`REGISTRATION_CONSENT_SIGNING_SECRET` signs what somebody agrees to who registers, and what was signed with one of
`REGISTRATION_CONSENT_PREVIOUS_SIGNING_SECRETS` still counts, with a comma between each. Neither is in a failure or a log. Where the
first is not set, the key is made of `PLATFORM_INTERNAL_AUTH_SECRET`, as there, so what one host signs counts at the
other. The secret in `.env.example` makes one only where `DEPLOYMENT_ENVIRONMENT` is `test`, `dev`, `local` or
`remote-dev`. With it elsewhere, and without a key that is set, `GET /api/auth/registration-consent` and
`POST /api/auth/register` are 500, before anything is counted or stored. So is any other way to register that brings an
answer, once the code, the link or the login is used up, and an invitation is 503. The TypeScript API signs with it.

`PLATFORM_INTERNAL_AUTH_SECRET` is what our own servers send for a guest, the TypeScript API's too. The host does not
start with the context and without it. It is compared in the same time whatever is sent, and is in no failure and no log.
`nativeApiContextSettings` gives both hosts the same one.

`CHASE_SETS_RUNTIME_PROFILE` and `ADMIN_REGISTRATION_ENABLED` say whether a site before the launch registers anybody,
as there.

`CHASE_SETS_RATE_LIMITS_DISABLED` and `CHASE_SETS_RATE_LIMIT_<surface>_MAX`, `_WINDOW_MS` and `_DISABLED` change the
limits as they do there. The surfaces are `AUTH_SIGN_IN_IDENTIFIER_FAILURES` and `AUTH_SIGN_IN_IP_FAILURES` for wrong
passwords at signing in, `AUTH_PASSWORD_CHANGE_USER_FAILURES` and `AUTH_PASSWORD_CHANGE_IP_FAILURES` for wrong ones at a
change, `AUTH_MAGIC_LINK_REQUEST_IDENTIFIER`, `AUTH_MAGIC_LINK_REQUEST_IP`,
`AUTH_PHONE_CODE_REQUEST_IDENTIFIER` and `AUTH_PHONE_CODE_REQUEST_IP` for asking,
`AUTH_PASSKEY_CHALLENGE_IP` for something to sign with a passkey,
`AUTH_PHONE_CODE_CONSUME_IDENTIFIER` and `AUTH_PHONE_CODE_CONSUME_IP` for using a code,
`AUTH_MAGIC_LINK_CONSUME_TOKEN` and `AUTH_MAGIC_LINK_CONSUME_IP` for using a link, `AUTH_REGISTER_IP` for registering
by a page, and
`AUTH_INVITATION_ACCEPTANCE_LINK_IDENTIFIER` and `AUTH_INVITATION_ACCEPTANCE_LINK_IP` for links to an invitation, and
`AUTH_INVITATION_ACCEPT_IDENTIFIER` and `AUTH_INVITATION_ACCEPT_IP` for accepting one, and
`AUTH_GUEST_CHECKOUT_START_IP`, `AUTH_GUEST_CHECKOUT_CLAIM_IP`, `AUTH_GUEST_CHECKOUT_CLAIM_ACCOUNT`,
`AUTH_GUEST_CHECKOUT_CONTACT_READ_SESSION` and `AUTH_GUEST_CHECKOUT_CONTACT_READ_IP` for a guest, and
`AUTH_STAGING_PERSONA_SIGN_IN_ALIAS` and `AUTH_STAGING_PERSONA_SIGN_IN_IP` for the drill.

The process needs 32 MiB more memory than without these routes, for the password it compares. So
`scripts/render-platform-helm-values.mjs` raises the host's limit from 128 to 160 MiB where the context is named. A test of the rendered values asks for that.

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
