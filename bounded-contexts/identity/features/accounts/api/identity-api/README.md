# Identity API

Eighteen reads: what a caller is shown as, how they want pages shown, what they agreed to, their account,
its shipping addresses, the people themselves, who belongs to an account and who is asked to join it, the
keys programs sign in with, who has access to what, and how many founder numbers are taken. They are for the
[native platform API](../../../../../../deployables/platform-api/native/README.md). The TypeScript
routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `identity`. Both read the same
tables, so requests may be split between them. Nothing here writes.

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

The host relays the rest:

1. Every write, so also making a key, making it anew and revoking it.
2. Everything under `/api/identity/internal`, which is between services: registration, sign-in methods
   and invitation tokens.
3. `GET /api/identity/account-management/attempts` and `GET /api/identity/consents/terms-of-service`.

A test reads the TypeScript routes and fails when one of their reads is neither here nor named as left.
Another fails when a table gains a column, until somebody says whether it is told.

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

What proves a key is never read. It is in `identity_api_key_secrets`, on which the host's login needs nothing,
and in the key's stream, of which only the kind, the time and the author of its events are read. A key is
known by its first twelve characters. A test holds the columns that are read, and that no statement for keys or
the hub names that table or what an event says.

Who is a platform administrator is decided in one place, `Acting::is_platform_admin` of `native-api-mounts`,
from what the host resolved for the request: a member with that role who signed in. An agent acts for the
member and the account that linked it. The host gives that only to a context that asks for it.

## Personal data

Names, e-mail addresses and postal addresses are in the answers and nowhere else. A stream that cannot
be read is not named in the failure, because its name holds an id of a person or an account. The parity
spec looks for every name and address of its fixture in the logs and in what the host exports.

## Database access

The host reads `DATABASE_URL_IDENTITY`, which every context needs. For these reads its login also needs
`SELECT` on:

1. `identity_accounts`, `identity_users`, `identity_memberships`, `identity_invitations`, `identity_api_keys`
   and `event_store_events`.
2. `identity_consents` and `identity_consent_current_states`.
3. `identity_shipping_addresses`, `identity_user_preferences` and `identity_founder_claims`.
4. `event_projection_blocked_streams`, `event_projection_poison_events`,
   `event_projection_recovery_markers` and `event_subscription_checkpoints`.

A read may wait for what Identity does about events of Marketplace and Platform Operations. For that it
needs nothing in their databases.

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
   rules refuse, such as a suspension of an account that already was. The answer says nothing of the
   stream. For the second the TypeScript answers 400 `validation_failed`.
6. An account's id has to begin with `acc_`, a user's with `usr_` and an invitation's with `ivt_`. Anything
   else is 400 `validation_failed`, before it is looked at who asks. A membership may be asked for by any
   text.
7. A membership, an invitation or a key nobody has is 404 for every caller, and another's is 403. For an account,
   its addresses, its page in the hub and a user, another's is 403 whether or not it exists.
8. A list takes `limit`, held between 1 and 500 and 50 when left out, and `offset`, up to 10,000. What is
   no number is as if it were left out. `search` finds text, in which `%` and `_` stand for themselves.
9. Addresses that are archived are told only for `includeArchived=true`.
10. A caller who never said how they want pages is told the defaults.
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
compares the status, headers and body of each answer. It is run like the one for
[Collections](../../../../../collections/features/saved-lists/api/collections-api/README.md#proof),
on a cluster of its own.
