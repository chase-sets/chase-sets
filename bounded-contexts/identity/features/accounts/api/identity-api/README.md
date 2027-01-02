# Identity API

Twenty-one reads: what a caller is shown as, how they want pages shown, what they agreed to, their account, its
shipping addresses, the people themselves, who belongs to an account and who is asked to join it, the keys
programs sign in with, who has access to what, how many founder numbers are taken, whether a caller agreed to
the terms of service, which texts they have to agree to now, and whether an account may do something beyond its role. Beside them sixteen changes, and
what came of each: a person's own name, the names of an account, an address it adds or changes, the one it
usually has things sent to, one it gives up, an invitation that is made, sent again or cancelled, a member's
role, a membership that is revoked or reinstated, a consent that is taken back, and a key a program signs in with
that is made, made anew or revoked. Also what somebody reports about the profile of an account, and commands,
which take no key: the same sixteen changes, and an account that is made, suspended, given back or closed, a
badge it is given or loses, a person who is made, suspended or given back, where they are reached, that this is
proved, how they may sign in, a membership that is made, and an invitation that is declined. And how somebody
wants pages shown from now on, which text of a consent is in force, and what an account may do beyond its role.
They are for the [native platform API](../../../../../../deployables/platform-api/native/README.md). The
TypeScript routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `identity`. Both read the same
tables and write the same events and receipts, so requests may be split between them.

| Route | Handler |
| --- | --- |
| `GET /api/identity/current-actor-display` | `display.rs` |
| `GET /api/identity/preferences` | `preferences.rs` |
| `GET /api/identity/consents` | `consents.rs` |
| `GET /api/identity/accounts` | `accounts.rs` |
| `GET /api/identity/accounts/{id}` | `accounts.rs` |
| `GET /api/identity/accounts/{accountId}/shipping-addresses` | `addresses.rs` |
| `GET /api/identity/users` | `users.rs` |
| `GET /api/identity/users/{id}` | `users.rs` |
| `GET /api/identity/memberships` | `memberships.rs` |
| `GET /api/identity/memberships/{id}` | `memberships.rs` |
| `GET /api/identity/invitations` | `invitations.rs` |
| `GET /api/identity/invitations/{id}` | `invitations.rs` |
| `GET /api/identity/api-keys` | `api_keys.rs` |
| `GET /api/identity/api-keys/{id}` | `api_keys.rs` |
| `GET /api/identity/access-hub` | `hub.rs` |
| `GET /api/identity/access-hub/accounts/{accountId}` | `hub.rs` |
| `GET /api/identity/access-hub/users/{userId}/account` | `hub.rs` |
| `GET /api/public/identity/founders-cohort` | `cohort.rs` |
| `GET /api/identity/consents/terms-of-service` | `activation.rs` |
| `GET /api/identity/consents/agreements` | `agreements.rs` |
| `GET /api/identity/account-capabilities/{accountId}/{capabilityKey}` | `capabilities.rs` |
| `PUT /api/identity/users/{id}` | `changes.rs`, and without `Idempotency-Key` `user_commands.rs` |
| `PUT /api/identity/accounts/{id}` | `changes.rs`, and without one `account_commands.rs` |
| `POST /api/identity/accounts/{accountId}/shipping-addresses` | `changes.rs`, and without one `addresses.rs`, both after `address_checks.rs` |
| `PUT /api/identity/accounts/{accountId}/shipping-addresses/{shippingAddressId}` | the same |
| `POST /api/identity/accounts/{accountId}/shipping-addresses/{shippingAddressId}/default` | `changes.rs`, and without one `addresses.rs` |
| `POST /api/identity/accounts/{accountId}/shipping-addresses/{shippingAddressId}/archive` | `changes.rs`, and without one `addresses.rs` |
| `POST /api/identity/invitations` | `changes.rs`, and without one `invitations.rs` |
| `POST /api/identity/invitations/{id}/resend` | `changes.rs`, and without one `invitations.rs` |
| `POST /api/identity/invitations/{id}/cancel` | `changes.rs`, and without one `invitations.rs` |
| `PUT /api/identity/memberships/{id}/role` | `changes.rs`, and without one `memberships.rs` |
| `POST /api/identity/memberships/{id}/revoke` | `changes.rs`, and without one `memberships.rs` |
| `POST /api/identity/memberships/{id}/reinstate` | `changes.rs`, and without one `memberships.rs` |
| `POST /api/identity/consents/{id}/withdraw` | `changes.rs`, and without one `consents.rs` |
| `POST /api/identity/api-keys` | `changes.rs`, and without one `api_key_changes.rs` |
| `POST /api/identity/api-keys/{id}/rotate` | `changes.rs`, and without one `api_key_changes.rs` |
| `POST /api/identity/api-keys/{id}/revoke` | `changes.rs`, and without one `api_key_changes.rs` |
| `GET /api/identity/account-management/attempts` | `changes.rs` |
| `POST /api/identity/accounts/{accountId}/profile-reports` | `reports.rs` |
| `POST /api/identity/accounts` | `account_commands.rs` |
| `POST /api/identity/accounts/{id}/suspend` | `account_commands.rs` |
| `POST /api/identity/accounts/{id}/reactivate` | `account_commands.rs` |
| `POST /api/identity/accounts/{id}/close` | `account_commands.rs`, after `wallet.rs` |
| `POST /api/identity/accounts/{id}/badges` | `account_commands.rs` |
| `DELETE /api/identity/accounts/{id}/badges/{badgeKey}` | `account_commands.rs` |
| `POST /api/identity/users` | `user_commands.rs` |
| `POST /api/identity/users/{id}/contact-methods` | `user_commands.rs` |
| `POST /api/identity/users/{id}/contact-methods/{contactMethodId}/verify` | `user_commands.rs` |
| `POST /api/identity/users/{id}/auth-methods` | `user_commands.rs` |
| `DELETE /api/identity/users/{id}/auth-methods/{authMethod}` | `user_commands.rs` |
| `POST /api/identity/users/{id}/suspend` | `user_commands.rs` |
| `POST /api/identity/users/{id}/reactivate` | `user_commands.rs` |
| `POST /api/identity/memberships` | `memberships.rs` |
| `POST /api/identity/invitations/{id}/decline` | `invitations.rs` |
| `PUT /api/identity/preferences` | `preference_changes.rs` |
| `POST /api/identity/consents/terms-of-service/accept` | `activation.rs` |
| `POST /api/identity/consents/agreements/accept` | `agreements.rs` |
| `POST /api/identity/admin/consents/{policyKey}/activate` | `activation.rs` |
| `POST /api/identity/admin/consents/{policyKey}/deactivate` | `activation.rs` |
| `POST /api/identity/account-capabilities/grant` | `capabilities.rs` |
| `POST /api/identity/account-capabilities/revoke` | `capabilities.rs` |

The host relays the rest:

1. Everything under `/api/identity/internal`, which is between services: registration, sign-in methods
   and invitation tokens.
2. An address that is added or changed, where the host has no `EASYPOST_API_KEY`. What came of it is answered here.
3. `PUT /api/identity/preferences` with a language whose form is not known here (see below), whole and before
   anything is stored.

A test reads the TypeScript routes and fails when one of them is neither here nor named as left.
Another fails when a table gains a column, until somebody says whether it is told. A third holds that a change
and the question after it are answered by the same host.

## Who may read what

1. What a caller is shown as, their preferences and their consents are told to every caller with a
   session or a grant, and are always their own.
2. Consents are those the caller's user gave for themselves, under any account, and those they gave for
   the account they act for.
3. An account and its addresses need `accounts.view`. Only a caller whose role is `platform-admin` gets
   to an account other than their own; for anybody else that is 403, whether or not it exists.
4. The list of accounts is a list for that role alone. Anybody else is told of their own account,
   whatever they ask for.
5. A user needs `security.manage`, and is told to themselves and to `platform-admin`. The list of users is
   that role's; anybody else is told of themselves.
6. Memberships need `memberships.view` and invitations `memberships.manage`. Both are told for the
   caller's own account. `platform-admin` is told every account's, or that of the `accountId` they name,
   and is the only one whose `search` counts. What a reader may not see of memberships is left out, and
   named in `withheld`:
   - Without `memberships.manage`, the e-mail address of everybody but the reader is `null`
     (`member_contacts`). A membership that was revoked is in no list and no number, and 403 when it is asked
     for by its id, also if it is the reader's own.
   - For everybody but `platform-admin`, the e-mail address in a revoked membership is `null`
     (`former_members`; one membership says `member_contacts` for either).
7. A key needs `security.manage`, and is told to the user whose it is and to `platform-admin`. The list is
   the caller's own keys; `platform-admin` is told all of them, or those of the members of the `accountId`
   they name, and is the only one whose `search` counts.
8. The access hub needs `accounts.view`. Its home and an account's page are of the caller's own account,
   and for `platform-admin` of every account. Its home leaves out invitations without
   `memberships.manage`, members without `memberships.view`, and keys without `security.manage`. Where
   those members are reached follows rule 6. A user's account is told to themselves and to `platform-admin`.
   An account's page holds what its reader may see, and names the rest in `withheld`:
   - `member_contacts` and `invitations`, without `memberships.manage`: the e-mail address and contact
     methods of everybody but the reader are empty, and invitations are not read.
   - `api_keys`, without `security.manage`: keys are not read.
   - `former_members`, for everybody but `platform-admin`: those whose membership was revoked are not among
     the users, and neither are their keys. Their membership is told by rule 6, so that it can be reinstated.
9. What was done to an account to enforce a policy is not told here, and neither is what proves an
   invitation. A user's ways to sign in are told by their ids, which open nothing.
10. The founders' count holds no account. It is told to every caller with a session or a grant, and to
    nobody without: `anonymousRoutes` in `context.json` does not name it.

None of these reads what proves a key. That is in `identity_api_key_secrets`, and in the key's stream, of which
only the kind, the time and the author of its events are read here. A key is known by its first twelve characters.
A test holds the columns that are read, and that no statement for reading keys or the hub names that table or what
an event says.

Who is a platform administrator is decided in one place, `Acting::is_platform_admin` of `native-api-mounts`,
from what the host resolved for the request: a member with that role who signed in. An agent acts for the
member and the account that linked it. The host gives that only to a context that asks for it.

Agents read some of it at `/mcp` too. `agents.rs` offers eleven tools and the address of an account, after the `mcp.ts`
of each feature, and runs the handler of the route that tells the same. `identity.get-account` tells a caller their own
account. The ten others are for who operates the platform, which the host asks of Identity before each call, and tell
what the route tells `platform-admin`. There an agent of an administrator is let in as well, with the scopes for it
([What agents find](../../../../../../deployables/platform-api/native/README.md#what-agents-find)).

They change some of it there as well (`agents/changes.rs`), again only for who operates the platform. Twenty-one tools
each end in the command of a route without a key: an account that is named, suspended, given back or closed, or has a
badge given or taken away; a person who is named, reached, suspended or given back, and their ways to sign in; an
invitation that is made, sent again, cancelled or declined; a member's role, end and return; and a key that ends. What a
tool refuses before its command, it refuses in the order and the words of its `mcp.ts`. The host keeps the key an agent
sends, so none of the receipts below is written.

1. The two tools that also send an invitation to whoever is asked are offered by
   [Auth](../../../../../auth/support/runtime-support/auth-api/README.md#what-agents-read-and-change), which sends it.
   What they store is made here.
2. A text with the character NUL is refused. In the TypeScript it fails when it is stored, and its caller is told that the
   outcome is unknown.
3. When an invitation ends has to be a time with a zone, as for [the route](#a-command).
4. While the rows of an account's members are not up to date, no owner of it is ended or given another role. The answer
   is `INDETERMINATE`, as in the TypeScript, and nothing was changed. The same change under another key goes through
   once they are. Where a stream cannot be read, the TypeScript says that word too. Here such a call fails, and its
   outcome is unknown.

## A change with a key

A change is made with a key its caller makes, a random UUID in `Idempotency-Key`. Whoever lost the answer sends
the same request again, or asks `attempts` what came of it.

1. A name needs `security.manage`, and nobody changes but their own, whatever their role. The names and
   addresses of an account need `accounts.manage`, and an invitation and a membership need `memberships.manage`.
   All of them are those of the account the caller acts for, whatever their role. A consent is for who gave it, in
   the account they gave it in.
   One they gave for an account needs `accounts.manage` or `security.manage` there as well, or `platform-admin`.
   A key a program signs in with needs `security.manage`, and is made, made anew and revoked by whose it is.
2. The key counts for the caller's user, account and tenant. Its receipt has a stream of its own, whose name
   is a digest of those four, so the key itself is stored nowhere.
3. The change and its receipt are stored in one transaction, so there is never one without the other. The
   receipt says what was asked for as a digest, and names each event with a digest of what it says.
4. Before a stored receipt is answered from, it is proved: the history it is about has to hold those very
   events in that place, and to say what the receipt says came of them. A history or receipt that is not whole
   and valid proves nothing. Of the event that holds what proves an invitation, only the form is looked at.
5. Texts lose the spaces around them, and an e-mail address its capitals. Names there are
   already, the usual address chosen again, the role a member has already, and what was given up, cancelled,
   revoked or reinstated already store a receipt and no event.

An account and its addresses have rules of their own:

1. An account has a legal `name` and a `displayName`, under which others see it. Without the second it is shown
   under the first. A new one may hold no control characters, no characters that turn the direction of the text,
   no link but one that begins with `https://`, and no such link twice. The one it has may stay, whatever it is.
2. The names of an account change while its lock is held, like whatever depends on it. Its addresses have a
   stream of their own and need no lock.
3. An address that was given up is not used again. When it was the usual one, the one that was added or changed
   last takes its place.
4. The path says all there is to say of an address that is chosen or given up. The body is not looked at.
5. Before an address is added or changed, EasyPost is asked whether mail can be delivered there. That creates an
   address at EasyPost and costs nothing. An earlier answer with the key, who asks and the version of the addresses
   are looked at first, and the transaction begins after EasyPost has answered.
6. When EasyPost writes the address another way, nothing is stored until the body says which one is meant, in
   `addressVerificationDecision`. What EasyPost says is kept with the address.
7. An address nobody could ask about, or of which EasyPost can't say, is kept as `unverified`.
8. The first address is the usual one. An address that is changed to what it is already stores a receipt and no event,
   whenever it was checked.
9. No address is in a log or a failure.

An invitation has rules of its own:

1. Its id is made of the attempt, so the same request makes the same one. The `invitationId` in the body has to be
   there and to be one, and is not used. When it ends, `expiresAt`, is a time with a zone, less than 16 hours
   from UTC. Neither is part of what a key stands for: the same request with another end is the same request.
2. `accountId` may be left out. The role is one that can be given, and is not above that of who asks.
3. It is made only while the account has a history that can be read, and that does not change meanwhile. For
   that the transaction holds the account's lock, which everybody holds who changes who belongs to it.
4. It is sent again or cancelled while it waits and has not ended. Sending it again says when it ends from then
   on. Neither makes what proves an invitation, or sends anything.
5. The body of a cancellation is not looked at.

A membership has rules of its own:

1. Nobody changes a member whose role is above their own, or gives a role above it. A role is one that can be
   given, and only somebody who is there gets another.
2. The last active owner of an account keeps that role and stays, unless the account is closed. The projection
   `identity-membership-projection` says how many there are. It is believed as the one for consents is, so right
   after an owner went the end of another is 503 until the first is applied.
3. Only somebody who was revoked is reinstated, with the role they had.
4. It is changed while the account's lock is held and the account's history does not change. Without a history of
   the account nobody can say.
5. Marketplace puts a listing on sale by a grant that rests on a membership. Before a membership changes, what
   was given for it is closed: Identity stores in its journal that it is closing, asks Marketplace to store in its
   own that it takes none any more, and then closes it in the transaction of the change. While Marketplace has
   not said so, the change is 409 and not stored, and the same request goes on where it was.
6. The body of an end or a return is not looked at.

A consent has rules of its own:

1. Only the one that counts is taken back: the last one a person gave in this account for the same policy, or the last one
   for the account. `identity-consent-projection` says which that is for a person, and
   `identity-consent-current-state-projection` for an account. It is believed only when it has applied every
   event of its own that is stored by then, has refused none and is not being made anew, and it stays that way
   until the change is stored. Otherwise nobody can say, so a second change right after a first is 503 until the
   first is applied.
2. It is taken back from the account it was given in. One without an account is taken back from none.
3. Nobody takes back what a guest or the system agreed to.
4. The transaction holds the lock of the subject and policy, which everybody holds who gives or takes back such a
   consent.
5. The body is not looked at.

A key a program signs in with has rules of its own:

1. The host makes the secret of 18 random bytes and tells it once, to the request that makes the key or makes it
   anew. The same request again, and `attempts`, say `committed-secret-unrecoverable` instead: whoever lost that
   answer makes the key anew with another `Idempotency-Key`.
2. Only the SHA-256 digest of the secret is stored, in the key's stream and in `identity_api_key_secrets`, together
   with its first twelve characters. The row there, the events and the receipt are stored in one transaction.
3. The secret and its digest are in no log and no failure.
4. The id of a new key is made of the attempt. `userId` may be left out, and so may the name.
5. What was made anew or revoked opens nothing from then on. A revoked key is not made anew, and revoking it once
   more stores a receipt and no event.
6. No page is named that waits for a new key or one made anew.

| What came of it | Status of a change | Answer |
| --- | --- | --- |
| It is stored, now (`newlyCommitted`) or by an earlier request with the key | 200 | `committed`, with the receipt, the version now, and a page that waits for it |
| The key was used for another request of the same kind | 409 | `conflict`, `attempt-hash-conflict` |
| Another change was first, or held on to the history for over 2 seconds, or Marketplace has not said that it takes no more grants for a membership | 409 | `conflict`, `owner-version-conflict` |
| The person was never made; the account was never made or is closed; the address is not one of the account's, or was given up and is to be used; the invitation was never made or came to another end; the role is above the caller's, or for a member who was revoked; the key to be revoked was never made | 409 | `conflict`, `owner-state-conflict` |
| The invitation is over, or no longer waits and is sent again; the account it is for has no history; a member is to be reinstated who was never revoked; a key is to be made anew that was never made or was revoked | 409 | `conflict`, `conflict` |
| The account would have no owner | 409 | `conflict`, `last-active-owner` |
| Another consent counts for the same subject and policy | 409 | `conflict`, `current-consent` |
| The body is not such a request | 400 | `not-recorded`, `validation-failed` |
| A name, or a part of an address that has to be there, is missing | 400 | `validation_failed`, with the field |
| Mail can't be delivered to the address | 400 | `not-recorded`, `shipping-address-undeliverable` |
| EasyPost writes the address another way, and the body does not say which one is meant | 400 | `not-recorded`, `address-standardization-suggested`, with that way |
| The account may not be shown under that name | 400 | `text_control_character`, `text_direction_override`, `text_unsafe_link` or `text_duplicate_link` |
| The key is no random UUID | 400 | `not-recorded`, `interruption-safe-client-required` |
| It is somebody else, another account's or a member's above the caller; the key was used for something else; no role is asked for | 403 | `not-recorded`, `authorization_forbidden` |
| Nobody can say, or the account's lock is held for over 2 seconds | 503 | `indeterminate`; ask again with the same key |

`attempts` answers 200 whatever came of it: `committed`, `indeterminate`, or `not-recorded` when there is no such
receipt, the question is not whole, or it is not the caller's to ask. Only `action` and `target`, once each, make
a whole question, and for `create-invitation` and `create-api-key` there is no `target`.

A transaction waits up to 2 seconds for a lock, and a statement in it runs up to 5. A caller who leaves does not
end a change that was begun. Where this differs from the TypeScript:

1. A connection is waited for as long as for any other request. The TypeScript gives up after 2 seconds.
2. A body with half of a surrogate pair is 500, as one that is no JSON. The TypeScript answers 503 once
   PostgreSQL refuses it. Neither stores anything.
3. A history another writer adds to while it is read is read once more. The TypeScript answers 503 or
   `indeterminate`.
4. EasyPost is asked before the transaction that stores an address. The TypeScript asks inside it. Either way another
   change meanwhile makes this one 409, `owner-version-conflict`.
   Two requests with one key at the same moment may both ask EasyPost. One is stored, and a second address at EasyPost
   stays unused.
5. EasyPost has 15 seconds to answer. An address is kept as `unverified` after that.

## A report

Every caller with a session or a grant may report the profile of an account. The body says `attemptId`, a random
UUID, `reason`, one of seven, and `details`, up to 1,000 UTF-16 units or `null`. It says nothing else.

| What came of it | Status | Answer |
| --- | --- | --- |
| It was received, now or by an earlier request with the `attemptId` | 202 | `received` |
| It is not such a request | 400 | `invalid_profile_report` |
| The `attemptId` was used for another report | 409 | `attempt_conflict` |
| It could not be stored, or somebody holds the account's lock for over 2 seconds | 503 | `profile_report_unavailable` |

1. It is told as received whatever is known of the account. An event is stored only for the first report from the
   caller's account about another account that is there, and is neither suspended nor closed.
2. An attempt is stored in `identity_account_profile_report_attempts` as two digests, also when no event is. The
   same attempt later stores none either.
3. The answer names no write to wait for.

## A command

A command takes no key, so it is carried out once for each request that finds it can be. It reads the history of
what it is about, decides, and stores one event at the version it decided on, in one transaction with nothing else.
Of a key that is made or made anew there are two events, and what is kept of its secret is stored with them. Who
loses the answer reads what is there now, and makes a key anew whose secret was in it.

| Who may | What |
| --- | --- |
| `platform-admin` with `accounts.manage` | Makes an account, gives it a badge and takes one away |
| `platform-admin`, and whoever has `accounts.manage` in the account | Suspends an account, gives it back and closes it |
| Whoever has `security.platform.manage` | Makes a person |
| `platform-admin` with `security.manage` | Says where a person is reached and that it is proved, suspends them and gives them back |
| `platform-admin`, and the person with `security.manage` | Says how that person may sign in |
| `platform-admin`, and whoever has `memberships.manage` in the account | Makes a membership, in a role that is not above their own, and declines an invitation |

The sixteen changes that take a key are commands without `Idempotency-Key`. A header that is there and is no key is
refused, as above.

| Who may | What |
| --- | --- |
| `platform-admin`, and the person with `security.manage` | Changes that person's name |
| `platform-admin`, and whoever has `accounts.manage` in the account | Changes the names of an account, adds and changes an address, chooses the usual one and gives one up |
| `platform-admin`, and whoever has `memberships.manage` in the account | Makes, sends again and cancels an invitation, and changes, ends and gives back a membership. No role above their own, before or after |
| Who gave it, in the account they gave it in, and for the account only while they still manage it | Takes back a consent |
| `platform-admin`, and the person with `security.manage` | Makes a key for that person, makes it anew and revokes it |

| What came of it | Status | Answer |
| --- | --- | --- |
| It is done, or was so already for a badge and a way to sign in | 200, or 201 for what is made | `id`, `version` and `status`, and an account's `badges` where one was asked for |
| It cannot be done to what is there, or the request does not say what it has to | 400 | `validation_failed` with why, `validation_error` for a way to sign in nobody knows, or the code of a name that may not be shown |
| Mail can't be delivered to the address | 400 | `shipping_address_undeliverable` |
| EasyPost writes the address another way, and the body does not say which one is meant | 409 | `address_standardization_suggested`, with that way and what EasyPost says |
| Another change was first, or held on to the history for over 2 seconds | 409 | `conflict` |
| Marketplace has not said that it takes no more grants for what ends | 409 | `conflict`; the same request goes on where it was |
| The account would have no owner | 409 | `conflict` |
| The wallet of an account that is to be closed holds or owes money, or something about it is not finished | 409 | `account_close_wallet_not_empty`, and one sentence for each |
| That wallet cannot be read | 503 | `account_close_wallet_unavailable` |
| Another consent counts for the same subject and policy | 409 | `consent_superseded`, or `conflict` where another was first |
| Another person has the e-mail address or phone | 409 | `contact_method_in_use` |
| It would leave the person no way to sign in | 409 | `last_sign_in_method` |
| The invitation, the membership, the consent, the key or the account or person it is for is nobody's | 404 | `not_found` |

1. An account's id is `acc_` and up to 128 letters, digits, `_` and `-`. One without a `displayName` is shown under
   its `name`.
2. An account is suspended, given back and closed for a reason that is one of a list, and may name a support
   request. Without a body it is `operator-other`. The answer does not tell the reason.
3. A founder's badge is given by a claim alone and stays. A hold on payouts is not a badge any more.
4. Whether somebody else is reached at an address is asked of `identity_user_emails` and `identity_user_phones`.
   The e-mail address a person was made with has the id `<userId>-primary-email`, and every other contact has one that
   starts with `ctm_`. `platform-admin` confirms either, each time anew, and the event names who did. That ends no
   sign-in and is no proof by the person: the first one they give ends what was there before it, as `auth-api` says.
5. Before an account is closed, and before an account or a person is suspended or given back, what Marketplace was given for them is closed, as for a
   membership that changes with a key. A command for an account or a membership holds the account's lock.
6. Names there are already are stored once more. The usual address chosen again, one given up already and a consent
   taken back already are 200 and store nothing. Any other change that is so already is 400.
7. Whose a membership, an invitation, a consent or a key is, is looked up in its row first. The projection for memberships
   and those for consents are believed when an event is stored as they are for a change with a key.
8. Nobody can sign in to a closed account, so one is closed only once its wallet is empty. What is in it is asked of
   Settlement first, from the wallet's own events, so money of a moment ago counts. An active hold, a refund to a card
   that has money set aside, a lost dispute, a report that is still to be recorded and a failed payout whose
   money is not back yet are not finished. A payout that took money out of the wallet is on its way until its row in
   `settlement_payout_pages` says that it arrived or failed, and also while it has no row. Settlement is
   not held up meanwhile: money that arrives after the look stays in the wallet, where Money Health shows it.
   `platform-admin` closes an account whatever its wallet holds for `policy-violation`, `fulfillment-failure`,
   `payment-risk` and `identity-verification`, and then the wallet is not asked for.
9. An invitation has the id the body gives it. One nobody answered can be sent again and cancelled also after
   its time has passed.
10. A way to sign in that somebody else switched off is turned on again by `platform-admin` alone, and is 403 for the
    person. What they switched off themselves they turn on again. One that was never turned on can be switched off
    too: both are recorded then, because a history has no end without a beginning.
11. Nobody switches off the last way that lets them in, and nobody at all that of somebody who is `platform-admin` in
    any account. A password counts while it is on and set, a passkey while it is on and one is left, a code while it is on
    and a phone is proved, a link by e-mail while an address is proved, and a login while one is linked, unless
    somebody switched it off. When somebody else changes the person at the same time it is decided again, up to five
    times.

Where this differs from the TypeScript:

1. A field that has to be text and is something else is 400, and so are a `null` for a body, a text over the length
   an event may hold and one with the character NUL. The TypeScript answers 500 for most of them.
2. `accountType`, `contactMethodType` and `authMethod` have to be ones there are, or it is 400.
3. The body of a suspension that is no JSON is refused in words of its own.
4. A history that is not valid is 500, also where the TypeScript answers 400.
5. When an invitation ends has to be a time with a zone, as with a key. The TypeScript also takes a day alone and a
   time without a zone.
6. Whoever waited over 2 seconds for a history is told as anybody who was second. The TypeScript says that a retry may
   help.
7. A wallet in another currency than US dollars is one that cannot be read, and so is one with an entry that does not
   say whether it is of a payout. There is none.

## How somebody wants pages shown

`PUT /preferences` names one or more of `colorMode`, `density`, `locale`, `reducedMotion` and `timeZone`, and
nothing else. It takes an `Idempotency-Key` of 1 to 128 visible ASCII characters, which is stored as a digest.

1. What somebody said and the receipt of the request are stored in one transaction. What is so already stores a
   receipt and no other event.
2. The same request again is told what came of it, once the history proves the receipt, and what the preferences
   are by then.
3. `locale` and `timeZone` are stored in the one form there is of each, as the Node of the TypeScript API
   writes it (`preference_forms.rs`). `native-forms.test.ts` holds both files of forms to that Node and has to
   be run again when a newer Node knows others. Until then a time zone only that Node knows is refused here. A
   request goes to the TypeScript API where the two may differ: a language with an extension or private part
   (`en-u-nu-latn`, `en-x-mine`), with `posix` or `lojban`, of five to eight letters, or one of seven old or
   seldom used codes.
4. The answer sets the cookie `chase_sets_color_mode` for 400 days. It is `Secure` for every site but a local one
   that is asked without TLS. Which site that is, the proxy says where `CHASE_SETS_TRUST_FORWARDED_HEADERS` is `true`.

| What came of it | Status | Answer |
| --- | --- | --- |
| It is stored, now or by an earlier request with the key (`replayed`) | 200 | `updated` or `unchanged`, with the receipt and the preferences now |
| The key was used for another request, or others were first twice | 409 | `preference_write_conflict`, with the preferences now |
| There is no such key, or it is not such a request | 400 | `validation_failed` |
| The history or the receipt cannot be read or proves nothing | 500 | The TypeScript answers 400 |

## Which text is in force

A consent text is put in force by whoever has `platform-policy.manage` and signed in no more than 15 minutes ago.
The four texts are the terms of service, the privacy policy, the seller agreement and the payments terms.

1. What is published of each text is in `agreements.rs` of the policy documents: its version, its fingerprint, whether
   somebody can agree to it, and from when on. `activate` is 409 `publication_not_activatable` where nobody can, then
   `publication_not_yet_effective` before that time, and then `publication_version_mismatch` or
   `publication_fingerprint_mismatch` for a request that names another one. Nothing else here asks for that time.
   What is put in force is the version of the policy document that the request names. The same version again stores
   nothing and is told the same.
2. `deactivate` takes a text out of force with an event at the version it decided on, and tells the whole of its
   authority. The body is `{}`. A text that is not in force is 409 `invalid_transition`, and one that somebody else
   changed meanwhile `activation_concurrency_conflict`.
3. Neither a guest nor the system agrees to anything. That is 403 `consent_shared_principal_forbidden` for the terms of
   service, and at `/consents/agreements/accept` 403 `agreement_guest` for a guest and `agreement_forbidden` for the system.
4. A history of a text that cannot be read is 503 `activation_unavailable`, and one that is too long is 409
   `history_too_long`. Nothing is stored then.
5. At the policy console an operator sets `identity.terms-of-service-active-version`, which names a version and puts
   no text in force. `POLICIES` has the rule for it.

## Agreeing to a text

Somebody has to agree to a text once its published version is in force, and not before. Until then
`GET /consents/agreements` leaves it out and `GET /consents/terms-of-service` names no version.

1. A person agrees to the terms of service and the privacy policy for themselves. Whoever has `accounts.manage` agrees to
   the seller agreement and the payments terms for their account, and anybody else gets 403 `agreement_forbidden`. An agent
   gets 403 `agreement_agent` and a guest 403 `agreement_guest`, before the body is read.
2. `POST /consents/agreements/accept` names the text, the version, the fingerprint and the `revision` that were shown, and
   says `accepted`: `true`. Without the text or that word it is 400 `agreement_required`. Where one of the others is not
   what is in force now it is 409 `agreement_changed`. `revision` is the id the consent gets. It is made of whom it is for,
   the text and what they agreed to last, so a page that is sent twice is stored once.
3. It is 201 when it is stored and 200 when it was before. The consent is stored only while the text is still in force in
   that version, in one transaction. That is tried twice. It says it was given now, or a millisecond after what was said of
   the text last if that is later.
4. What a person agreed to counts only for them and only in the account they did it in, and what they agree to in another
   one later changes nothing about it. `otherAccount` says that they agreed to this version in another account last, and
   never to any version in this one. It is a hint and proves nothing.
5. Where a version is in force that is not the published one, or the history of a text cannot be read, nobody can say
   what is asked for: 503 `agreements_unavailable`, for all of them.
6. `POST /consents/terms-of-service/accept` is for that one text. It is 409 `terms_of_service_not_active` where none is in
   force, and 409 `agreement_changed` unless the version and the fingerprint are those that were shown. It answers as the
   read does.

## What an account may do beyond its role

There is one such thing, `support.evidence.any-case`, which Platform Operations declares. Those who may give it are named
in `SUPPORT_EVIDENCE_CAPABILITY_ADMIN_AUTHORITY_JSON`, for one environment and one deployment. Without the setting,
or with one that is not whole and meant for this deployment, nobody may.

1. A request names `accountId`, `capabilityKey` and `expectedVersion`, the version whoever asks last saw. It needs a
   person who is named, who signed in no more than 15 minutes ago, and an account of the caller's tenant.
2. Every request of somebody who is signed in, and whose body could be read, leaves an event of its attempt, with what
   came of it. Where it cannot be stored, nothing is given. The event of a change is stored with the change. So where
   nobody can say whether that was stored, the answer is 503 `assignment_unavailable`, and no event says that it was
   refused.
3. Who may is recorded whenever it changes, with a higher revision. A host that was told less than what is recorded gives
   nothing: 403 `authority_receipt_stale`. A change and the event of its attempt are stored in one transaction,
   which holds only while the record is the same. Both hosts record who may when they start, before they answer
   anybody. A host that was told others of the revision that is recorded, or that finds a record it cannot read, does
   not start. One that was told an earlier revision does, and gives nothing.
4. The same request again is 200 with `appended` false.
5. Only `platform-admin` in a session reads whether an account has it. That answer is kept in no cache.

| What came of it | Status | Code |
| --- | --- | --- |
| It is not such a request | 400 | `invalid_assignment_input` |
| An agent, a guest or a key asks | 403 | `human_session_required` |
| The setting does not name them | 403 | `administration_authority_required` |
| They signed in longer ago | 403 | `recent_authentication_required` |
| It is another thing | 403 | `invalid_capability_key` |
| The account is not there or another tenant's | 403, and 404 for the read | `target_account_outside_tenant`, `account_not_found` |
| Another change was first, or the connection to the database ended before the commit was sent | 409 | `assignment_concurrency_conflict` |
| What is recorded of who may cannot be read, or says something else at the same revision | 503 | `authority_unavailable` |
| `expectedVersion` is not the version now, or nobody can say | 503 | `assignment_unavailable` |

## Settings

None is needed for the host to start.

| Setting | What it is for |
| --- | --- |
| `SUPPORT_EVIDENCE_CAPABILITY_ADMIN_AUTHORITY_JSON` | Who may say what an account may do beyond its role |
| `CHASE_SETS_DEPLOYMENT_INSTANCE`, `CHASE_SETS_IMPLEMENTATION_SHA`, `DEPLOYMENT_ENVIRONMENT` or `NODE_ENV` | Whether that is meant for this deployment, and which release says so |
| `CHASE_SETS_TRUST_FORWARDED_HEADERS` | Whether the proxy says which site was asked |

## The platform's own administrator

`platform_admin::ensure` makes the account, the user and the membership of whoever runs the platform, under ids that
never change, where one of them is missing. No route leads there: the
[host's command](../../../../../../deployables/platform-api/native/README.md#what-every-bootstrap-makes-sure-of) does.

1. The address counts as proven, because it comes from the settings. What is there already stays as it is, also when the
   settings name another address or another name.
2. A membership with another role is given back the role of an administrator. One that was revoked with another role is
   refused; one that was revoked as an administrator's stays revoked.
3. The user is made in one append, where the TypeScript bootstrap needs three, so no run of it leaves somebody who cannot
   sign in. The events are the same. One whom a run of the TypeScript bootstrap left without that way to sign in is not
   repaired, by either.

## What Auth records here

`for_auth.rs` is for the routes of
[Auth's API](../../../../../auth/support/runtime-support/auth-api/README.md) alone, which run in the same host. They
call it where Auth's TypeScript asks `/api/identity/internal/auth` with a secret between services. No route leads to
it, and it does not ask who somebody is: whoever calls it has shown that the person may do this, and has stored what
Auth keeps of it.

1. The events, their order and their context are those of the internal route: they are the system's, not the
   person's.
2. The first password of a person is two events, each in a transaction of its own: that they may sign in with one, and
   Auth's id of it. So is the first passkey, and any other one is its id alone. What is so already is not stored
   again, so the same call finishes one that stopped in between.
3. A change of a person that cannot be made is a failure (500), as Auth's TypeScript has no answer of its own for one
   either.
4. Whom a login with another company lets in is told by a stream for each login, `logins.rs`: one person, nobody
   yet, or nobody any more, because two were linked to it. Before that is read, the streams are brought up to date with
   the links stored since the last time, in one transaction. Whoever does the same waits up to 2 seconds. To know
   which links there are it waits for those who are storing events, and lets everybody go on before it stores
   anything. These events are in no answer of Auth, as in the TypeScript.
   Whoever links a login to themselves has that, the claim of the login and that such logins let them in stored in one
   transaction. What is so already is not stored again. Where the login is somebody else's, or in dispute, nothing is
   stored and Auth is told which.
5. A login is named by a hash in all of it, but for the one event that says what a person linked. What the company calls it is in no failure and in no other event.
6. The hash of a link to an invitation is one event. It is stored while the invitation is pending and lasts, and only
   where the link ends no later than the invitation. Whether what somebody was sent is that of the last link is read
   from the invitation's own stream, and nothing is stored for it.
7. Whoever proves an address or a number that nobody has is registered by `registering.rs`: an account, a person and
   their membership as its owner, in one transaction with the claim of their ids. The claim's stream is named by the
   hash of what was proved, so the same proof registers the same person however often it is sent, and makes up for what
   is missing of them. That they are registered is one more event, after that transaction. The account of somebody whom
   Auth says a wave of the waitlist let in is that of a founder for 60 days from then on, once.
8. A way to sign in that somebody switched off stays off, whatever Auth records of it, and nothing is said of that. Only
   somebody signed in by another way who adds it anew turns it on.
9. The name of their account is held before that, in a transaction of its own, so that no two accounts have names that
   look alike. One that is not taken after all is let go. One the host left behind when it died stays with the proof it
   was held for, which takes it again. The row holds what was proved. No event, failure or log does.
10. Whoever registers agrees to the terms of service and the privacy policy, each once it is in force. The consents are
   stored with the person, in the same transaction, and only while the same versions are in force as when they were
   asked for. A claim keeps what was agreed to, so that what is missing can be made up for. Where something has to be
   agreed to and was not, it is `registration_consent_affirmation_required`. Another list than the one that is asked for
   now is `registration_consent_expired`, with the `reason` `superseded`. Whoever registers by a page sends the list back that
   `registration_consent.rs` signed for it, an empty one too: with HMAC-SHA256, by the key of the
   setting `REGISTRATION_CONSENT_SIGNING_SECRET`, or one made of `PLATFORM_INTERNAL_AUTH_SECRET` as the TypeScript
   API makes it. Auth's routes hand both over. It is compared with every key we have,
   in the same time.
11. A name that is refused is 400 and one that is taken 409, both with the code Auth tells whoever asked. A claim that
   does not fit what is there is 409 as well.
12. What somebody is reached by, whether it was confirmed and when, and whether they proved any of it themselves, is
   read from their own stream. Auth records a proof as the system, so a confirmation that names anybody else was made by
   an operator and is no proof. That a number is theirs, that they sign in with codes, and that they sign in with no
   passkey any more are one event each, stored where it is not so yet. The last of these is the system's and switches
   nothing off for the person.
13. What a link lets somebody accept is read by `accepting.rs` from the streams of the invitation, the account, the person,
   the membership and the attempt, all as they were at one moment. It is nothing where one of them does not agree with
   the others, whatever the reason. Without an attempt the person is whoever registered with the address, or has it in
   `identity_user_emails`.
14. An invitation is accepted in one transaction: that it was, the membership, and what the attempt was, in a stream of its
   own, `identity.invitation-acceptance-<id>`. Nothing is stored where the person or the account changed since they were
   read. That is tried once more. The same attempt again stores nothing and is told the same. That somebody has
   joined is one more event, after that transaction, and is not made up for where it is lost.
15. The host reads the streams of an attempt as they are. The TypeScript also refuses one of another tenant, or one that is
   longer than any attempt can be. Nothing writes such a one.
16. A guest at checkout has an account before they are anybody. `guests.rs` stores the account, the person and the membership as
   its owner, each in a transaction of its own and under a new id every time it is asked. So what was stored before a
   step that fails stays, and lets nobody in. That a guest has become somebody is one more event, once for the account and
   the person, and is not made up for where it is lost. Whether somebody else has the address is Auth's to ask.

## Personal data

Names, e-mail addresses and postal addresses are in the answers and in the events a change stores, and nowhere
else. A receipt holds none. What a report says is in its event alone. A stream that cannot
be read is not named in the failure, because its name holds an id of a person or an account. The parity
spec looks for every name and address of its fixture, and for what a report says, in the logs and in what the
host exports.

## Database access

The host reads `DATABASE_URL_IDENTITY`, which every context needs. For these routes its login also needs
`SELECT` on:

1. `identity_accounts`, `identity_users`, `identity_memberships`, `identity_invitations`, `identity_api_keys`
   and `event_store_events`.
2. `identity_consents` and `identity_consent_current_states`.
3. `identity_shipping_addresses`, `identity_user_preferences` and `identity_founder_claims`.
4. `event_projection_blocked_streams`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.

A read may wait for what Identity does about events of Marketplace and Platform Operations. For that it
needs nothing in their databases.

To change anything it needs:

1. `INSERT` on `event_store_events`, `SELECT`, `INSERT` and `UPDATE` on `event_store_streams`, and `USAGE` on the
   sequence `event_store_events_global_position_seq`. A host that is told who may give a capability needs these when it
   starts, also where every change is left to the TypeScript API.
2. For a consent, `SELECT` on `event_subscription_applications`, and `SELECT` and `UPDATE` on
   `event_projection_group_generations` and `event_projection_group_revisions`. It changes neither: it locks their
   rows, which PostgreSQL allows only to a login that may update them.
3. For a report, `SELECT` and `INSERT` on `identity_account_profile_report_attempts`.
4. For a membership, what a consent needs, and `SELECT` and `INSERT` on `event_configuration_store_identity` and
   `event_configuration_guard_history` and `SELECT`, `INSERT` and `UPDATE` on `event_configuration_journal_heads`.
   The login for `DATABASE_URL_MARKETPLACE` needs those three as well. To suspend an account or a person, to give
   one back or to close an account it needs the same three in both.
5. To make a person and to say where one is reached, `SELECT` on `identity_user_emails` and `identity_user_phones`.
6. To make a key, make it anew and revoke it, `SELECT`, `INSERT`, `UPDATE` and `DELETE` on
   `identity_api_key_secrets`.
7. To close an account, in the login for `DATABASE_URL_SETTLEMENT`, `SELECT` on `event_store_events`,
   `settlement_wallet_funding_kept_facts` and `settlement_payout_pages`.

## What it refuses and what it keeps

1. An account is told by its row. While it has none it is told by its stream, so a new one is found at
   once; `updated_at` is then empty. One without either is 404.
2. A user is shown as their stream says. Their row fills in a name that is empty there and an e-mail
   address that is missing. A membership is shown by its newest active row, else by its stream while it
   is active and the caller's, else as the session has it.
3. An invitation is told as its stream says, with the names and the time of change from its row. One whose
   stream does not say all of it is told by its row. A user and a membership are told by their rows alone.
4. Of an account's badges only those the TypeScript knows are told from a row.
5. A stream with an event nobody knows is 500, as in the TypeScript, and so is one that the account's own
   rules refuse, such as a suspension of an account that already was, and one of preferences that holds anything
   else. The answer says nothing of the stream. For the last two the TypeScript answers 400 `validation_failed`.
6. An account's id has to begin with `acc_`, a user's with `usr_` and an invitation's with `ivt_`. Anything
   else is 400 `validation_failed`, before it is looked at who asks. A membership may be asked for by any
   text.
7. A membership, an invitation or a key nobody has is 404 for every caller, and another's is 403. For an account,
   its addresses, its page in the hub and a user, another's is 403 whether or not it exists.
8. A list takes `limit`, held between 1 and 500 and 50 when left out, and `offset`, up to 10,000. What is
   no number is as if it were left out. `search` finds text, in which `%` and `_` stand for themselves.
9. Addresses that are archived are told only for `includeArchived=true`.
10. How a caller wants pages is told as their stream says it last, so a change is seen at once. Without a stream
    it is told by their row, and without either they are told the defaults. A language and a time zone are told
    as they were stored. The TypeScript writes them once more in the form its Node knows, and answers 400 for one
    it does not know.
11. The hub's home shows up to 25 of each thing: accounts, invitations that wait, members who wait for a
    review, suspended accounts, and active keys made or made anew 76 days ago or more, which is two weeks
    before they are due.
12. An account's page in the hub shows up to 50 of its members, users, invitations and keys with how many
    there are, and the last 100 events of what it shows. Those named by `userId`, `membershipId`,
    `invitationId` and `apiKeyId`, and the caller, come first when they belong to the account and are beyond
    that page. What the reader may not see is left out of the rows, the events and the numbers alike, also when
    it is named, and a list that is not read has `null` for its numbers. Only an account with a row has a page.
13. A read that names the writes it must see waits for the projections in `routes.rs`: those of the tables
    `context.json` names for its path, and all of the context's where it names none.

## Proof

`deployables/platform-api/__tests__/native-identity-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It
compares the status, headers and body of each answer, and then everything stored. What one host stored is asked
of the other, a receipt and its history are damaged, the host is killed before and while a change is committed,
and many requests with one key are sent to both hosts at once. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
