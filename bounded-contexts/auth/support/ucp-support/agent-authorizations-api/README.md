# Agent authorizations API

How an agent's platform registers, how a person links one of its agents to their account, what they see and set of it
afterwards, and what a platform is told of a token, for the [native platform API](../../../../../deployables/platform-api/native/README.md). The TypeScript routes
stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `agent-authorizations`. No environment does. Both write the
same rows under the same locks, so requests may be split between them.

| Route below `/ucp/oauth` | Who | What |
| --- | --- | --- |
| `POST /register` | any platform | registers a client |
| `GET /authorize` | whom a platform sends | keeps what it asks for and goes on to the page that shows it, or to sign-in |
| `GET /consent` | the session that was asked | what that page shows |
| `POST /authorize` | the same | yes or no, and back to the platform with a code or an error |
| `POST /token` with `refresh_token` | whoever has the token | new tokens for the old |
| `POST /token` with `authorization_code` | whoever has the code and its verifier | the first tokens, once ends are recorded |
| `POST /revoke` | whoever has a token | ends its grant, once ends are recorded |
| `POST /authorizations/{id}/revoke` | the person's own session | ends a grant of the account, once ends are recorded |
| `GET /authorizations`, `GET /authorizations/{id}` | the person's own session | the grants of the account, with what each may spend and what it spent |
| `GET /authorizations/{id}/activity` | the same | the calls made under the grant |
| `PUT /authorizations/{id}/mandate` | the same | what the agent may spend |
| `GET /authorizations/{id}/webhook` | the same | where the agent's platform is told of orders, and why the last delivery failed |
| `PUT /authorizations/{id}/webhook` | the same | another address with a new secret, or none |
| `GET /authorizations/{id}/webhook-deliveries` | the same | the newest deliveries |
| `GET /authorizations/{id}/revocation/{attemptId}` | the same | how far an attempt to end the grant has come |
| `POST /introspect` | whoever has the token | what the token is good for |

Ends are recorded once an operator has turned that on, which adds one event to Identity and is never undone. Until then
the host reads such a request and relays it with nothing stored, because the TypeScript API then ends a grant in its
earlier way. So it does with a code, whose new grant may have to end again at once.

The host relays everything else below `/ucp`: all of `/ucp/v1` and `/ucp/mcp`. A code made by either host is good at
the other.

One thing is asked of another server. A client may be known by an `https` address instead of registering, and then what
is there is read, for `/authorize` and `/consent`. The rule of where that may go is the one for webhooks, no redirect is
followed, and it takes five seconds and 32,768 bytes at the most. A host reads 16 at a time. The next waits for a place,
and where none comes free in five seconds the answer is 503 with `Retry-After`. No consent is used up by that. No
database connection is held meanwhile. Such an address with a user name, a password or a fragment is no client's here,
though the TypeScript API takes one. Of several addresses a name stands for each is tried, not only the first.

## What it refuses and what it keeps

1. Only a session of a person sees a grant. A guest and an agent get the same 401 as nobody. A grant of another
   account is 404, as one that does not exist.
2. A mandate or an address is stored only while the grant is active. The grant's row is locked until it is stored, so
   that a grant is not ended in between. Where it has ended, the answer is 409 `grant_revoked` and nothing is stored.
   The same change sent again stores the same mandate again, and for an address a new secret.
3. An address must be public HTTPS, without credentials or a fragment, and at most 2,048 characters long. The rule
   is that of the [sender of the webhooks](../agent-webhooks/dispatch-runner/src/destination.rs), which also looks at
   what the host's name stands for. An address on this machine is refused in every environment. The TypeScript API
   takes one in development and in tests.
4. The secret of an address is told once, when the address is set. After that only its last four letters are.
5. What failed calls said is not told. Of a refused one a page gets one of a few fixed words.
6. A token is looked up by its SHA-256. One that ends while its mandate is read is told as not active.
7. Reading how far an attempt has come ends nothing. Where the history of the attempt cannot be read, the answer is
   503 `ambiguous`.
8. A body of more than 1 MiB is 413, and a change from another site's page 403, as for every route of the host.
9. A consent is the session's it was asked in, for ten minutes, and is decided once. Of two answers at once one counts.
   The client is looked at again before it is shown and before it is decided, and has to be as it was asked for.
10. A code of somebody who first proved who they are since they signed in is not told, and they have to sign in again.
11. An agent may operate the platform only for an operator who signed in within the last ten minutes. Their membership
    is read from its history each time.
12. New tokens end the old ones in one statement, so of several requests with one token one gets new ones. Marketplace is
    asked first to stop what rests on the grant. While it does not answer, that is 409 and the old token stays good. A
    platform that did not get its answer has to be linked anew, as with the TypeScript API.
13. Tokens, codes and the consent's own token are stored as their SHA-256 only.
14. No answer to `POST /token` may be kept: each has `Cache-Control: no-store` and `Pragma: no-cache`, a failure too.
15. A code is good once, for the client and the address it was asked for with, and only with its verifier. It is used
    up before the grant is made, so where a host dies in between, the platform has to be linked anew. Where the person
    first proved who they are after the code was made, the new grant ends again and the platform gets no tokens.
16. An end is put on record first, then done in steps: the grant, the payment methods saved under it, the order updates
    that wait for it alone, and the record that all is done. Marketplace is asked first to stop what rests on the grant.
    Where a step fails or 20 seconds have passed, the answer is 503 (`temporarily_unavailable` to a token,
    `failed-safe` to a person). Asking again goes on from there, and so does the
    [recovery job](../../../features/agent-grants/api/revocation-recovery-runner/README.md). No payment provider is asked.
17. An end can name an attempt, a UUID in `Idempotency-Key` or `attempt_id`. The same attempt is told the same again. An
    attempt that is none, or that another grant, person or session made, is 409 to a person and 503 to a token. A
    request that names none is always the same attempt.
18. Whoever sends a token nobody has gets the same 200 as for one that ends a grant.
19. Text with half of a surrogate pair, or a number no double holds, makes a body one that is no JSON.

## Limits

Registering is counted by address, 120 an hour. `GET` and `POST /authorize` are counted together by address, 60 a minute,
and `GET /consent` by person, 30 a minute. `POST /token` is counted by address, 300 a minute. The count is a row of
`auth_attempt_counts`, so every process of both hosts counts together. It comes before anything of the
request is parsed, a client is looked up or a document is fetched. Only of a request for tokens the body is read
first, and with a code also whether ends are recorded yet, because the TypeScript API counts those it is left itself. One whose body cannot be read is not counted. One
too many is 429 with `Retry-After`. Ending a grant is not counted, as with the TypeScript API.

## Settings

All are the TypeScript API's, of the same names:

1. `CHASE_SETS_RATE_LIMITS_DISABLED`, and `_MAX`, `_WINDOW_MS` and `_DISABLED` after
   `CHASE_SETS_RATE_LIMIT_AUTH_UCP_OAUTH_REGISTER_IP`, `..._AUTHORIZE_IP`, `..._CONSENT_USER` and `..._TOKEN_IP`.
2. `CHASE_SETS_MARKETPLACE_ORIGIN`: where people sign in. Without it that is a path.
3. `UCP_OAUTH_ACCESS_TOKEN_TTL_MS`, `UCP_OAUTH_REFRESH_TOKEN_TTL_MS` and `UCP_OAUTH_AUTHORIZATION_CODE_TTL_MS`. With one
   that is no number or out of bounds the TypeScript API does not start. Here a decision and new tokens are 500 then.
4. `CHASE_SETS_TRUST_FORWARDED_HEADERS`: whether a proxy says by which address the host was called.

## Database access

The host reads `DATABASE_URL_AUTH`, `DATABASE_URL_IDENTITY`, `DATABASE_URL_MARKETPLACE`, `DATABASE_URL_PAYMENTS` and
`PLATFORM_CONTROL_DATABASE_URL`. Besides what every context needs, its logins need:

1. In Auth, `SELECT` on `auth_first_contact_proofs` and `identity_agent_webhook_deliveries`, `SELECT` and `INSERT` on
   `identity_ucp_oauth_authorization_codes`, `identity_ucp_oauth_clients` and
   `identity_ucp_oauth_consent_requests`, and `SELECT`, `INSERT`, `UPDATE` and `DELETE` on `auth_attempt_counts`. Of the
   clients `UPDATE` of `webhook_callback_url`, `webhook_signing_secret` and `webhook_signing_secret_created_at`, of the
   codes and the consents of `consumed_at`, and of the deliveries of `status`, `last_error` and `updated_at`.
2. In Identity, `SELECT` and `INSERT` on `event_store_events` with `USAGE` of its sequence, `SELECT`, `INSERT` and
   `UPDATE` on `event_store_streams`, `SELECT`, `INSERT` and `UPDATE` of `completed` on
   `identity_agent_grant_revocation_work` with `USAGE` of its sequence, and on
   `identity_linked_platform_authorizations` `INSERT` and `UPDATE` of `updated_at`, `last_refreshed_at`,
   `refresh_token_rotated_at`, `access_token_hash`, `access_token_expires_at`, `refresh_token_hash`,
   `refresh_token_expires_at`, `status`, `revoked_at` and `revocation_reason`.
3. In Identity and Marketplace, `SELECT` and `INSERT` on `event_configuration_store_identity` and
   `event_configuration_guard_history`, and `SELECT`, `INSERT` and `UPDATE` on `event_configuration_journal_heads`.
4. In Payments, `SELECT` and `INSERT` on `event_store_events` with `USAGE` of its sequence and on
   `payments_saved_checkout_instrument_audit`, `SELECT`, `INSERT` and `UPDATE` on `event_store_streams` and
   `payments_revoked_agent_grants`, `SELECT` and `UPDATE` on `payments_saved_checkout_instruments`, and `SELECT` on
   `payments_saved_checkout_setup_sessions`.
5. In the control database, `SELECT` on `platform_agent_grant_spend_authorizations` and `platform_mcp_audit_log`, and
   `SELECT, INSERT, UPDATE` on `platform_agent_grant_spending_mandates`.

An end takes one connection at a time. Any other change takes a connection of Identity first and then one of the other
database. Where both are one database, one connection does both.

## Proof

`deployables/platform-api/__tests__/native-agent-authorizations-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It compares the
status, headers and body of each answer, then every row. It is run like the one for
[Collections](../../../../collections/features/saved-lists/api/collections-api/README.md#proof).
