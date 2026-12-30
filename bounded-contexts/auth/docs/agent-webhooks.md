# Agent order-update webhooks

Auth stores an agent platform's callback URL and signing secret on its OAuth client registration. The initial dynamic client registration response returns the secret once. Reads return only a non-reversible preview.

## Account API

The connected-agents API addresses webhook configuration through an owned authorization (grant):

- `GET /ucp/oauth/authorizations/:id/webhook` returns `callback_url`, a secret preview, and its creation time. `callback_url_accepted` is `false` when the stored callback is one deliveries are not sent to (see [Callback destinations](#callback-destinations)). `delivery_problem` says why the last delivery to it failed (see [Last delivery problem](#last-delivery-problem)).
- `PUT /ucp/oauth/authorizations/:id/webhook` accepts `{ "callback_url": "https://agent.example/hooks" }` to replace the endpoint and rotate the secret, or `{ "callback_url": null }` to disable it. A replacement response returns the new secret exactly once.
- `GET /ucp/oauth/authorizations/:id/webhook-deliveries` returns account-owned delivery summaries. Add `status=dead-letter` to limit the result to terminal failures.

Every management request requires an interactive session actor, then verifies that the grant belongs to the signed-in account. Agent bearer tokens and guest-checkout actors are refused with 401 `login_required` before any management read or write. A client registration is shared by its grants, so replacing a callback changes delivery for every active grant using that OAuth client.

## Callback destinations

A callback is a public HTTPS endpoint. Client registration and the webhook `PUT` accept a callback URL only when it:

- uses `https:`, on any port;
- carries no user name, password or fragment;
- does not name `localhost`, a name under `.localhost`, or an address literal outside the public internet. Loopback, private, link-local, carrier-grade NAT, multicast, reserved and documentation ranges are refused, in IPv4 and IPv6, including IPv4-mapped and translated IPv6 forms.

A refused URL answers 400 (`invalid_client_metadata` at registration, `invalid_request` on `PUT`) with a description saying the callback must be a public HTTPS address, and nothing is stored or changed.

The sender applies the same rule again to the stored URL before every attempt. It then resolves the host once, requires every address in the answer to be public, and connects only to addresses it checked; TLS still verifies the certificate against the host name. When a host has several addresses and one does not accept a connection, the next is tried in the order of the answer. That stops as soon as a connection is made: a failure after it, including a TLS failure, ends the attempt. An attempt sends at most one POST. A redirect is not followed: a 3xx answer is a failed attempt like any other non-2xx status. DNS, every connection and the request share one ten-second timeout.

When a delivery is not sent for this reason its `lastError` is `callback_destination_refused`:

- If the stored URL itself is refused, the delivery fails at once with no retry.
- If the URL is acceptable but its host has no address the platform sends to, the delivery keeps the normal capped retry schedule and is refused again each time until that changes or attempts run out. A host that does not resolve, a lookup that fails or times out, and a host that resolves to a refused address are all recorded this way, with the same error and the same schedule.

The platform does not rewrite a stored callback. One that the rule refuses stays visible on the webhook read with `callback_url_accepted: false`; order updates for it are still enqueued, are never sent, and appear in `webhook-deliveries` (and under `status=dead-letter`) with `callback_destination_refused`. The owner restores delivery by saving an accepted callback with `PUT`, which also rotates the secret. Deliveries that already failed are not sent again.

### Last delivery problem

`delivery_problem` on the webhook read is derived from the results `webhook-deliveries` returns; nothing else is stored for it. It is `null` or `{ reason, response_status, at }`, taken from the newest result among the account's 50 newest deliveries for the client:

- `redirected`: the callback answered with a redirect. Save the address it leads to.
- `destination-refused`: nothing was sent, because the host does not resolve or does not lead to a public address. The stored result does not say which.
- `no-answer`: no HTTP answer came back, for example because the connection failed, the certificate was not valid or the time ran out.
- `error-status`: the callback answered with another status outside 2xx, given in `response_status`.

It is `null` once a delivery arrives and after the callback is saved again, because results for another address or from before the last save are not used. Failures that are not the callback's, such as `agent_grant_revoked`, are skipped. The connected-agents page shows the same reason in words.

Loopback callbacks (`http://` or `https://` to `localhost`, `*.localhost`, `127.0.0.0/8` or `[::1]`) are accepted only when `DEPLOYMENT_ENVIRONMENT` is `dev`, `local` or `test`, so a development stack can deliver to a receiver on the same machine. Staging, preview and production refuse them at registration and at send time. Private addresses are refused in every environment.

The address rule lives in `@chase-sets/platform-runtime/outbound-destination` and is the one the UCP platform profile resolver uses.

## Attempts and repeated deliveries

Delivery is at least once. A receiver can get the same order update more than once, so it should de-duplicate on `Agent-Webhook-Id`.

- `Agent-Webhook-Id` is the delivery's id. It is set when the update is enqueued, from the client, the source event and the order, and it is the same on every attempt and every repeat of that delivery. The signature and its timestamp are new on each attempt.
- A repeat happens when the receiver answered 2xx but the answer could not be stored, or when a worker stopped after sending and before storing. The delivery stays claimed, another worker takes it when the claim lapses, and it is sent again with the same id.
- A worker claims a batch and sends it in order. An attempt is counted when its send starts, not when the delivery is claimed, so a delivery whose claim lapses before its turn uses none of its attempts (8 by default).
- A result is stored only for the worker that holds the claim. A worker whose claim was taken over stores nothing, and the worker that took it over decides the outcome.
- A delivery whose last allowed attempt started and never stored a result ends as `failed` with `delivery_outcome_unknown`.

## Revocation Support

The support release preserves dormant token and Account revocation, including the existing Account cleanup and detach behavior. Activation is an explicit deployment-pipeline action, not application startup. Its privileged Identity command requires fresh complete API/worker evidence and a membership admission fence through the atomic activation append. Existing dormant requests must settle; an unresolved request on a serving instance refuses activation. Revoked Grants are adopted for local recovery with their recorded time and reason, not assumed complete.

After activation, token and interactive Account requests share the Identity-owned [Agent Grant Revocation Operation](../../identity/GLOSSARY.md#agent-grant-revocation-operation). Auth resumes only missing effects. Payments removes agent-usable instruments and defaults locally and atomically publishes its affordance and completion marker. This owner path makes no provider call or deferred-detach promise; provider attachments can remain. Explicit Account removal and late-setup detach retain their separate behavior.

Enqueued webhooks retain their Account and causal Grant IDs. Each send checks those exact Grants under Identity's exported fence. Legacy rows without causal membership fail closed. A claimed send already started may settle once after revocation; it is not resent for a revoked Grant. Pre-POST failures and active-Grant transport failures retain capped retries, without abandoning other claimed deliveries. Recovery claims advance durably across poisoned operations and worker restarts.

The post-activation admission floor also applies to new pods and automatic rollback. The later same-issue removal release retires dormant routing, not the durable floor. Actor and spend-policy checks deny requests observed after terminal authority; they do not cancel an already-admitted downstream charge or make a cross-context transaction.

## Signature verification

The sender posts the exact JSON body with these headers:

```text
Agent-Webhook-Signature: t=<unix-seconds>,v1=<lowercase-hex-hmac-sha256>
Agent-Webhook-Id: <delivery-id>
Agent-Webhook-Event-Type: <source-event-type>
```

Compute HMAC-SHA256 over `${timestampSeconds}.${rawBody}` with the registered secret. Reject timestamps outside a five-minute window, parse the raw request body without re-serialization, and compare the digest in constant time. `verifyAgentWebhookSignature` in [webhook-signing.ts](../support/ucp-support/agent-webhooks/webhook-signing.ts) is the reference implementation.

## Operator staging proof

The local in-process lifecycle test covers projection, signing, callback verification, and the full five-state lifecycle; the adjacent dispatcher fixtures cover retry and dead-letter transitions. The literal staging proof requires operator-owned staging credentials and an approved receiver:

1. Register an OAuth client with `dev.ucp.shopping.order:read` and a public HTTPS callback, then link it to a staging account.
2. Drive one order through created, shipped, delivered, cancelled, and refunded paths using the representative-commerce workflow.
3. Capture each request body and signature, verify each raw body with `verifyAgentWebhookSignature`, and record the delivery IDs.
4. Return HTTP 500 from the receiver and confirm exponential `next_attempt_at` values, then confirm a terminal `failed` row after `max_attempts`.

Do not use an unapproved public request-bin or commit staging credentials/evidence to the repository.

## Secret at rest & residual risks

- **Signing secret at rest (tracked follow-up).** `webhook_signing_secret` on `identity_ucp_oauth_clients` is
  stored as plaintext because the dispatcher needs the raw secret to compute an HMAC on every send. The read
  surface is already narrowed to a single resolver (`resolveAgentWebhookSigningSecret`) and the secret is never
  echoed to reads or logs. Column-level encryption / KMS envelope wrapping is a deliberate hardening follow-up
  rather than in-scope here: it needs a new at-rest crypto primitive (none exists in the repo today), a key
  source, and a backfill migration over a shared table. Because the access surface is a single resolver, that
  upgrade stays local when it lands.
- **Whose order it is.** A cancellation and a refund name only the order, and historical thin
  `fulfillment.shipment.dispatched` events only the shipment. The worker reads the buyer from the first event of the
  order's own stream, and the order from the first event of the shipment's own stream. Both are stored before the
  update can happen, so neither waits for a page that is behind or being rebuilt. An unknown order, one without a
  buyer, or a buyer without an agent is skipped at once. If Ordering or Fulfillment can't be read, the pass fails and
  `auth-agent-order-webhook-projection` keeps its place and asks again; operators see the failed pass and a growing
  lag, and no stream is blocked. Updates skipped by an earlier release are not sent later.
