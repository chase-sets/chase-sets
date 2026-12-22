# Postgres Retention Sweeps

Retention is context-owned policy executed by shared platform machinery. A bounded-context module declares each sweep with a stable name, table, trusted predicate, ordering, interval, and batch limit. `platform-runtime` composes those declarations with shared event-store and notification-outbox policies and runs one maintenance runner through `platform_scheduled_runners`; no separate cron topology is required.

Every delete selects a bounded candidate batch with `FOR UPDATE SKIP LOCKED`, deletes only those rows, and commits before the next batch. One pass drains at most ten batches. A table failure is observed and isolated, `last_completed_at` remains unchanged, and that sweep retries on its next interval without terminating the worker. Failure diagnostics carry only the context, sweep and table names plus a bounded error class and SQLSTATE/errno code; raw error messages, stacks, causes and thrown values never reach the observer or logs.

## Windows

| Class | Window | Tables |
| --- | ---: | --- |
| Expired Auth secrets/session ephemera | 7 days after expiry | Auth sessions/lookups, magic links, phone codes, challenges, session/account-selection/guest tokens, social-login state, OAuth authorization codes |
| Shared terminal notification outbox | 30 days | `notification_outbox` rows in `sent`/`failed` |
| Provider webhook inbox/payload events | 90 days | Payments, Settlement, Notifications email/mobile, Fulfillment postage provider events |
| Provider/idempotency safety records | 90 days | Payments and Settlement provider keys, terminal payment-creation reservations, completed inventory adjustment keys |
| Terminal anonymous intents and claims | 30 days | Marketplace listing drafts, Discovery product-alert intents, released Ordering purchase-limit claims |
| Checkout JSONB session snapshots | 30 days after terminal update | Cancelled sessions or sessions with committed order IDs |
| Cache | At `stale_until` | Catalog provider option-query cache |
| Terminal background work | 30 days | Catalog alias recompute work, resolved/ignored projection poison rows, resolved blocked streams |
| Connector inbound payloads | Elapsed seconds after server admission, deleted strictly after the deadline: inventory snapshot 604800 s (7 days), order observation 7776000 s (90 days) | Channels `channel_connector_inbound_payloads` by Connector Inbound Retention Class; batches of floor(256 MiB / largest admissible payload) |
| Seller market evidence (#12496) | Requests 604800 s (7 days) after `expires_at`; captures with their sales and asks 15552000 s (180 days) after `captured_at`; subject withdrawals 15638400 s (181 days) after `withdrawn_through`. All are deleted at once on disconnect and account closure | Channels `channel_seller_market_evidence_requests`; Pricing `pricing_seller_market_captures` (`pricing_seller_market_sales` and `pricing_seller_market_asks` cascade) and `pricing_seller_market_subject_withdrawals` |
| Platform control history | Worker heartbeats and stale status snapshots 7 days; events 30 days; terminal operations 90 days | Worker heartbeat diagnostics, projection operation events/operations, and runner status snapshots |

A terminal outbox row is deleted 30 days after its last update, so a projection replay that reaches its fact afterwards no longer finds the sent row and enqueues the delivery again as pending. The claim never sends such a row: a pending delivery created 30 days or more after its `source_occurred_at` is marked `failed` with `last_error` "not sent: created after the outbox retention horizon" and `attempt_count` 0 (`NOTIFICATION_OUTBOX_TERMINAL_RETENTION` in `infrastructure/notification-outbox`, pinned to this sweep's window by its tests). The rule applies to every message type and criticality, so it also drops a first apply that happens that late: a stream retried more than 30 days after it was quarantined, a projection group stalled past the horizon and then handed back, or a producer that passes a business time older than 30 days as the source time (the Marketplace review-opportunity email uses the eligibility time, so a delivery recorded 30 days after `deliveredAt` sends no invitation). Count them with `SELECT count(*) FROM notification_outbox WHERE status = 'failed' AND last_error = 'not sent: created after the outbox retention horizon'`; they age out with the other terminal rows.

Auth row deletion is the retention action required by the PII policy: expired magic-link and phone-code rows are removed, so a separate pass to null `delivery_token` or `delivery_code` is intentionally not added.

## Explicit exemptions

- `payments_saved_checkout_instrument_audit`: consent/security audit history requires an archive policy.
- `payments_reconciliation_runs`, `payments_provider_operations`, `payments_payment_pages`: money-relevant evidence is not deleted without an accounting archive decision.
- `settlement_reconciliation_runs`, `settlement_provider_operations`: payout/accounting evidence requires an archive policy.
- `fulfillment_postage_label_operations`: purchase/void reconciliation evidence requires an archive policy.
- `identity_invitations`: durable Identity history, not ephemeral Auth token data.
- `auth_identity_invitations`, `inventory_holds`, `marketplace_supply_holds`: mutable event projections that must remain present for later lifecycle events.
- `event_store_events`: the canonical event ledger remains permanent under its separate partitioning/retention decision.
- `channel_connector_inbound_events`: non-PII connector admission identity keeps an expired re-post inert and preserves the order, cursor and horizon #7795 consumes; its payload table is swept and never exempt.
- Seller market evidence erasure state: `channel_seller_market_evidence_subjects` and `channel_tcgplayer_seller_bindings` live until disconnect or account closure deletes them; `channel_tcgplayer_seller_binding_accounts` (the per-account lock row, holding only an account ID and, once closed, the closure time) and `pricing_seller_market_account_erasures` are erasure records kept so a closed account is never issued, admitted, bound, imported or projected evidence again. `channel_seller_market_evidence_pending_withdrawals` holds only a subject and the reason, from the disconnect until the next Channels worker pass appends its withdrawn event and deletes it in one transaction. The data classes are declared in `sellerMarketEvidenceDataClasses` (Channels `connector-feed/domain/retention.ts`).
- Seller market evidence events (`channels.seller-market-evidence.admitted` and `.withdrawn`) stay in the permanent ledger, so they carry no account, connection, user or TCGplayer seller identifier. They are recorded by the Channels worker identity and name only a random `subject` pseudonym. Channels deletes the pseudonym's link to the seller on disconnect and account closure, after which a replay projects nothing. The fields allowed to persist are `requestId`, `subject`, `providerKey`, `currencyCode`, `issuedAt`, `capturedAt` and the reduced `products` (catalog item, TCGplayer product, condition, printing, language, prices, sale times and anonymous per-capture ask ordinals) for admissions, and `subject`, `reason` and `withdrawnAt` for withdrawals. A withdrawal is appended by a later worker pass, batched with other connections' withdrawals, never by the disconnect transaction that names the connection, and `withdrawnAt` is the pass time. Correlating a withdrawal with its disconnect by commit timing or transaction metadata is therefore limited to operators with direct database access, and only until the pending row and the disconnect's row versions are gone.
- `pricing_market_trades` (the Trades Tape, #4303): permanent product/market data, not ephemeral request history -- explicitly out of scope for m84 #3625 sweeps.
- Platform lease, work-signal, post-write-token, realtime-lease, and UCP idempotency tables retain their purpose-built cleanup paths. Fencing tokens and UCP agent profiles are durable authorization/control state.

The structure gate scans new `expires_at`, terminal-state, and insert-only timestamped table shapes. A new candidate must appear in a context retention policy or receive a justified exemption; silent unbounded growth fails `check:structure`.
