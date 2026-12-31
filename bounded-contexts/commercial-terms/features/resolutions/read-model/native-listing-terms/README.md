# Listing terms in the native API

What a sale of some amount costs a seller, for the contexts of the
[native platform API](../../../../../../deployables/platform-api/native/README.md) that quote it. It answers as
`createCommercialTermsResolver` in `../resolve.ts` does.

1. `resolve` tells it for one account: what the published schedule and the account's own agreement say at a
   moment, and what that takes of an amount. An agreement comes before the schedule, one part at a time, and
   has no cap.
2. `standard` tells it for a seller without an agreement, by the published schedule alone.

An account whose row Commercial Terms does not have yet is looked for in the events Identity has of it, where the
context hands over Identity's database. Without that database such an account has no terms.

An amount its own fee would exceed is `Unquoted::Fee`. Anything else that keeps an amount from being quoted is a
`Stop::Refused` with the words of the TypeScript, which name the account. A context that tells callers less must not
pass them on.

The login for Commercial Terms needs `SELECT` on `commercial_terms_account_pages` and `platform_policy_documents`.
The one for Identity needs `SELECT` on `event_store_events`.

`src/incumbent_tests.rs` pins the TypeScript this follows. The parity specs of the contexts that use it compare the
answers of both runtimes.
