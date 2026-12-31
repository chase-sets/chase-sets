# Agent authorizations API

What a signed-in person sees and sets of the agents linked to their account, and what an agent platform is told of a
token, for the [native platform API](../../../../../deployables/platform-api/native/README.md). The TypeScript routes
stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `agent-authorizations`. No environment does. Both write the
same rows under the same locks, so requests may be split between them.

| Route below `/ucp/oauth` | Who | What |
| --- | --- | --- |
| `GET /authorizations`, `GET /authorizations/{id}` | the person's own session | the grants of the account, with what each may spend and what it spent |
| `GET /authorizations/{id}/activity` | the same | the calls made under the grant |
| `PUT /authorizations/{id}/mandate` | the same | what the agent may spend |
| `GET /authorizations/{id}/webhook` | the same | where the agent's platform is told of orders, and why the last delivery failed |
| `PUT /authorizations/{id}/webhook` | the same | another address with a new secret, or none |
| `GET /authorizations/{id}/webhook-deliveries` | the same | the newest deliveries |
| `GET /authorizations/{id}/revocation/{attemptId}` | the same | how far an attempt to end the grant has come |
| `POST /introspect` | whoever has the token | what the token is good for |

The host relays everything else below `/ucp`: registering a client, authorizing it, tokens, ending a grant, and all
of `/ucp/v1` and `/ucp/mcp`. None of the routes here asks another server for anything.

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

## Database access

The host reads `DATABASE_URL_AUTH`, `DATABASE_URL_IDENTITY` and `PLATFORM_CONTROL_DATABASE_URL`. Besides what every
context needs, its logins need:

1. In Auth, `SELECT` on `identity_agent_webhook_deliveries` and `identity_ucp_oauth_clients`, and `UPDATE` of
   `webhook_callback_url`, `webhook_signing_secret` and `webhook_signing_secret_created_at` on the second.
2. In Identity, `SELECT` on `event_store_events` and `event_store_streams`, and `UPDATE (updated_at)` on
   `identity_linked_platform_authorizations`. PostgreSQL asks for the last one to lock a row. No row of it is written.
3. In the control database, `SELECT` on `platform_agent_grant_spend_authorizations` and `platform_mcp_audit_log`, and
   `SELECT, INSERT, UPDATE` on `platform_agent_grant_spending_mandates`.

A change takes a connection of Identity first and then one of the other database. Where both are one database, one
connection does both.

## Proof

`deployables/platform-api/__tests__/native-agent-authorizations-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It compares the
status, headers and body of each answer, then every row. It is run like the one for
[Collections](../../../../collections/features/saved-lists/api/collections-api/README.md#proof).
