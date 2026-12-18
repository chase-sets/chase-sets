# Checkout inventory supply projection runner

The opt-in `native-postgres` feature runs one leased pass of
`checkout-inventory-supply-projection` (source Inventory, target Checkout,
subscription `checkout.inventory-supply-projection` version 1, revision 1,
checkpoint `checkout-inventory-supply-projection:inventory:v1`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Checkout's worker-graph contract and the group in
`context.json`, and its statements against the incumbent's text. This crate
has no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each of the ten subscribed Inventory facts, on any stream,
becomes the statements of the incumbent
`buildCheckoutInventorySupplyProjectionHandlers`, with the values
node-postgres would bind, sent as text: a string as itself, a number or
boolean through `String`, undefined and null as NULL, and the fact's recorded time and stream version. The handler's
own conversions are kept: the ship-from address through
`JSON.stringify(address ?? {})`, selected options as their JSON when a list
and `[]` otherwise, and a graded card as its JSON when it is an object or
array and NULL otherwise. The pure plan is `statement` in `src/lib.rs`.

An item creation, adjustment or hold placement then recomputes
`supply_total_quantity` and `active_held_quantity` on every
`checkout_marketplace_seller_options` row naming the item, binding the
payload's item id. A release or expiry recomputes the item its version-guarded
update returned, and nothing when no row or an empty id comes back, as the
incumbent's `if (itemId)` does. The seller options table belongs to the
marketplace listing options group; this group writes only those two counters,
as the incumbent does.

The reset is the group's `replay-only`: recovery clears no table and replays
over the kept rows. Every write is guarded by `last_stream_version` or is a
recompute from the auxiliary tables, so a replay converges to the same rows.

## Differences from the incumbent

- A payload that is not an object, an array member bound directly (which
  node-postgres sends as a PostgreSQL array literal) or an object member bound
  directly into a text column stalls the group without writing rather than
  quarantining its stream. The incumbent's page read refuses the first itself.
  It applies the others, the object as `JSON.stringify` in its jsonb key order,
  which this port does not reproduce, so the group needs a handback to pass
  them.
