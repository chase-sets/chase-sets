# Agent order-update webhook dispatch

The opt-in `native-postgres` feature runs one leased pass of
`auth.agent-webhook-dispatcher`, the worker job that sends the order updates waiting in
`identity_agent_webhook_deliveries` to the agent platforms that asked for them. What
queues them is not part of it. What a platform can rely on is in
[Agent order-update webhooks](../../../../docs/agent-webhooks.md).

This crate selects nothing. A worker hands a job to its native host when
`WORKER_NATIVE_JOBS` lists it, which is empty by default.

One attempt at a delivery goes like this:

1. It is claimed for 60 seconds, which counts the attempt.
2. The grants it was queued for are read in Identity and held, so that nobody can revoke
   them until the send has begun. One that is active and may read orders is enough.
   Without one the delivery ends as `agent_grant_revoked`.
3. The body is posted as it is stored, signed as of that moment with the secret the
   platform has now. The answer is waited for after the grants are let go, for 10 seconds
   at the most.
4. Any 2xx delivers it. After anything else it is due again in 30 seconds, twice as long
   each time and six hours at the most, until its attempts are used up.

## A webhook can arrive twice

When no answer came, or the worker died before it could store one, the platform may have
the webhook already. It is sent again with the same `agent-webhook-id`, by which a
platform knows it. That is only done while one of its grants is still active. When there is
no attempt left, or no such grant, the delivery ends as `delivery_outcome_unknown` and is
never recorded as delivered.

## Where a webhook may go

The rule is `outbound-destination.ts` in `@chase-sets/platform-runtime`, which
`destination.rs` mirrors and the crate's tests read:

- The address is `https`, on any port, with no credentials and no fragment. It does not
  name `localhost` or a name under it. The host's certificate must be valid for its name.
- An address in it, and every address its name stands for, is public. An IPv4 address
  written as IPv6 is not.
- The name is looked up once. Its addresses are tried in the order of the answer, until
  one takes the connection. One that never answers may use half of the time that is left.
- After that no other address is tried. One attempt posts at most once.
- No redirect is followed and no proxy is used. A redirect is an answer like any other
  that is not 2xx.

`Sender::read` reads what a platform tells of itself at an address, by the same rule and
once. A caller says how long it may take and how many bytes there may be. The
[agent authorizations API](../../agent-authorizations-api/README.md) uses it. `Sender::find` and
`Reached::read` are its two halves, for the platform API's host, which says why a profile was not
read and counts how many it asks for.

A delivery that is not sent because of where it was to go is stored as
`callback_destination_refused`. It ends at once when its address can never be accepted. When
its host has no address, or one that is not public, it is due again like any other. What is
stored does not tell those two apart; the job's result does.

The feature `loopback-receiver` adds a sender for tests, which reaches this machine and
nothing else. A release build with it does not compile, and there is no setting for it.

## A pass

- It takes the lease `job:auth.agent-webhook-dispatcher` and claims the job's row in
  `platform_scheduled_runners`. It first ends up to 25 deliveries whose last attempt was
  cut short, then takes up to 25 that are due, one at a time and none later than 15
  seconds into the pass.
- A platform that did not answer or could not be reached gets nothing more in the same pass,
  so that it holds up the others only once. The same goes for one whose delivery was
  `not-sendable`.
- What came of an attempt is stored even when the lease is lost meanwhile, and only for
  the attempt that was claimed.
- `due` counts the deliveries it took up, `ran` those that were delivered or ended with
  their grants, and `acted` those delivered. Every other one is listed by its number in the
  outbox, with one of these codes:
  - `callback-responded-<status>` or `no-reply`: what the receiver made of it.
  - `destination-refused`, `no-usable-address` or `receiver-unreachable`: nothing was sent,
    because of its address, what its host stands for, or the connection.
  - `not-sendable`: nothing was sent, because no header can carry its id or event type.
  - `no-secret`: the platform has no signing secret. The delivery has ended.
  - `grants-unchecked`: Identity could not be reached, or a grant was locked for longer
    than two seconds. Nothing was sent, and the pass ends.
  - `outcome-unknown`: its last attempt was cut short. The delivery has ended.
  - `claim-lost`: another worker took it up meanwhile, and what that one stores counts.
  - `not-recorded`: its outcome could not be stored. It is taken up again once its claim
    runs out, and the pass ends.

## Differences from the incumbent

- A pass takes up one delivery at a time, when it is about to send it.
- When Identity is out of reach, or an outcome cannot be stored, the pass ends and names the
  delivery it was at.
- When Identity goes out of reach only after an attempt that got no answer, the delivery is
  due again, and its grants are read before the next attempt. The incumbent leaves it claimed
  until the claim runs out.
- The incumbent also delivers to receivers on its own machine in dev, local and test. This
  job does not.
- An event type that is not plain ASCII is refused.

## Evidence and cutover

`webhook-dispatch-native-runner-parity.db.test.ts` runs the example binary against the
incumbent's own job, each with its own databases and receiver on this machine. It compares
every row and everything the receivers got, and checks both signatures with
`verifyAgentWebhookSignature`. It covers every kind of answer, silent and unreachable
receivers, refused destinations, certificates, batches, retries, used up attempts, grants
that are revoked before, during and after a send, Identity out of reach, both runtimes side
by side, a killed pass, a stolen lease, a lost claim, an outcome that cannot be stored, and
handover in both directions. Which hosts are public, and name lookups that change, are
covered by the crate's own tests.

The job binds Auth as its own context, then Identity and the control plane. Their roles
need:

- Auth: SELECT and UPDATE on `identity_agent_webhook_deliveries`, and SELECT on
  `identity_ucp_oauth_clients`;
- Identity: SELECT and UPDATE on `identity_linked_platform_authorizations`. UPDATE is what
  holding a grant takes; nothing there is changed;
- the control plane: SELECT, INSERT and UPDATE on `platform_scheduled_runners` beside the
  lease grants every group needs.

The worker must be allowed to look up the names of public hosts and to connect to them, on
port 443 or any other port a platform names.
