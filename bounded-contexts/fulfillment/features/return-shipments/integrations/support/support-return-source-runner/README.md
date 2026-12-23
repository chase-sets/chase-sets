# Fulfillment support return source projection runner

The opt-in `native-postgres` feature runs one leased pass of
`fulfillment-support-return-source-projection` (source Platform Operations, target
Fulfillment, subscription `fulfillment.support-return-source-projection` version 2,
revision 1, checkpoint
`fulfillment-support-return-source-projection:platform-operations:v2`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Fulfillment's worker-graph contract and `context.json`, and its
rules against the incumbent's text. The worker's host serves it as the group
`support-return`, which no deployed environment lists. This crate has no grant,
readiness or session change.

The shared runner owns the sessions, lease, transaction, application ledger and
quarantine. Each fact does what the incumbent's
`buildFulfillmentSupportReturnSourceProjectionHandlers` does:

- `opened` and `affected-line-items-recorded` write the case's order and its lines
  to `fulfillment_support_return_sources`.
- `remedy-authorized.v1` writes the remedy's directive to
  `fulfillment_support_return_remedy_sources`.
- `resolved` with a `return-for-refund` writes the case's own remedy as a return to
  the seller, and queues an `issue` in `fulfillment_support_return_label_work`. Any
  other resolution does nothing.
- `cancelled` queues a `void`.

**This runner asks no carrier.** The worker's job `fulfillment.support-return-labels`
takes the queued work and runs the label workflow. That job stays on the TypeScript
worker when this group is handed over.

## Grants

- Platform Operations source: SELECT on the event store and its position sequence.
- Fulfillment target: SELECT, INSERT and UPDATE on
  `fulfillment_support_return_sources` and
  `fulfillment_support_return_remedy_sources`; SELECT and INSERT on
  `fulfillment_support_return_label_work`; and the group's lease, checkpoint,
  ledger, cascade progress, quarantine, generation, revision and marker tables.

## Differences from the incumbent

Each of these stalls the group at its fact, so it needs a handback to pass:

- a payload that is not an object, which the incumbent's page read refuses itself
- an array or object where the incumbent binds a scalar

Platform Operations writes neither. A quarantined stream records this runner's fixed
message instead of PostgreSQL's or the handler's.

## Replay

The group's reset is replay-only, as `context.json` declares. A replay writes the
return sources again over the kept rows. A case's lines that were stored before the
case was opened update nothing on the first pass, and a replay then finds the row.

**A replay queues label work for past cases.** Work already queued, whatever became
of it, stays as it is, because the queue is not one of the group's tables. A past
case that was never queued is queued now, and the label workflow then asks for a
label unless the case already has one or its purchase already failed. The incumbent
does the same. Confirm that the group's generation is `active` before cutover,
because a missing row starts a replay.

## Evidence and cutover

`support-return-native-runner-parity.db.test.ts` runs the example binary against the
incumbent on PostgreSQL 18 and 16, over verified TLS and three least-privilege roles.
It covers every fact type, the queued work with its stored context, a handback in
both directions, a replay over kept rows, an operator's rebuild, five streams that
quarantine on both sides, their retry, and a replay with blocked streams.

The group is `requiredDuringBootstrap`, so the deploy bootstrap's TypeScript drain
still writes it under the group lease.

Cutover still needs the runbook's readiness fingerprint and handback rehearsal, a
census of the stored support facts for the stalling shapes above, and a check that no
stream is blocked.
