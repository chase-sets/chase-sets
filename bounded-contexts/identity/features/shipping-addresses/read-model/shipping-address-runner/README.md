# Identity shipping address projection runner

The opt-in `native-postgres` feature runs one leased pass of
`identity-shipping-address-projection` (source and target Identity,
subscription `identity.identity-shipping-address-projection` version 1,
revision 1, checkpoint `identity-shipping-address-projection:identity:v1`,
streams under `identity.`), its leased truncating reset-and-replay recovery and
the operator's blocked-stream retry. Its settings are checked against
Identity's worker-graph contract, `context.json` and the API's handler set,
and its statements against the incumbent's text. This crate has no worker
selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the statements of the incumbent
`buildShippingAddressProjectionHandlers`, in its order, with the values
node-postgres would bind, sent as text: a string as itself, a number or
boolean through `String`, undefined and null as NULL. PostgreSQL parses each
for its placeholder's type, so a default bound as `1` or `"yes"` is true and
`"maybe"` is rejected, as for the incumbent.

- `identity.shipping-address.added` upserts the address, unarchived, after
  clearing the account's other defaults when `isDefault` is truthy.
- `identity.shipping-address.updated` does the same clearing, then updates the
  address where both its id and account match.
- `identity.shipping-address.default-set` clears the account's other defaults
  and makes the unarchived address the default.
- `identity.shipping-address.archived` archives the address and drops its
  default; when `promotedDefaultShippingAddressId` is truthy it clears the
  account's other defaults and promotes that unarchived address.

The address verification is bound as `JSON.stringify(verification ?? null)`
cast to jsonb, so a missing one stores JSON null and member order or number
spelling does not reach the row. Reading the fields of a missing or null
`address` throws in the incumbent, after any default was cleared; that
quarantines the stream on both sides, as do PostgreSQL's rejections (a NOT
NULL, boolean or timestamp failure). The plan is `plan` in `src/lib.rs`; the
writes run in `src/postgres.rs`.

The reset is the group's `truncate-owned-tables` over
`identity_shipping_addresses`, through the shared runner's
`truncate_owned_tables`; a foreign key into it from outside the group refuses
it.

## Differences from the incumbent

- A payload that is not an object, or an array or object member bound
  directly as text, stalls the group without writing rather than being
  applied. The incumbent's page read refuses the first itself. It applies the
  others, an object as `JSON.stringify` in its jsonb key order, which this
  port does not reproduce, so the group needs a handback to pass them.

## Evidence and cutover

`shipping-address-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares the table, the checkpoint, the ledger and
quarantine through added and updated defaults, a default set, archives with
and without a promotion, a verification object, scalars bound as text, updates
of an unknown address and of another account's, handback in both directions,
truncate and replay, operator rebuild, the null-address throw, PostgreSQL
rejections and retries, and the stalls. Before wiring, census the stored
shipping address facts for the stalling shapes above: one such fact stalls the
group until a handback. Context bootstrap requires this group and Identity's
address book reads serve from it, so the cutover needs the runbook's
readiness fingerprint and handback rehearsal like any other group.
