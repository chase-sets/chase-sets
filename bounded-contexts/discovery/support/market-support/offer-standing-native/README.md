# Discovery offer standing

This crate projects the two Marketplace availability facts subscribed to by
`discovery.offer-standing-projection:marketplace:v1`. Its transaction port
preserves the versioned standing update and the incumbent outbox identity
(`discovery-market-projection`, `offer-away:<offer id>`). Unchanged or stale
standing does not scan offers or emit patches.

The local comparison calls the real incumbent handler and the Rust example
with the same synthetic storage replies. It compares the update, pagination
and lookup SQL and binds, and the patch payload and routing identity recorded
by the incumbent outbox. Enable it with an absolute
`DISCOVERY_OFFER_STANDING_PARITY_BINARY` for the compiled example.

The native host still needs an admitted Discovery transaction and the same
validated durable realtime outbox write, propagation and checkpoint semantics.
This crate opens no database, emits no notifications and is not registered.
