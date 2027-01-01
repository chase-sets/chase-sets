# Limits of an account's added money

How much money a new account can add, how much any account can hold, and how long added money waits before a
purchase can take it: `account-limits.ts` beside this crate, with `account-limits-policy.ts` and `spend-wait.ts` in
`../../api`. Payments owns the rule. Settlement and Fulfillment ask it before they decide a spend.

1. `in_force` reads the policy `payments.wallet-funding-account-limits` as it holds now, each time it is asked.
   Without a document the defaults hold. A document that is no such policy is an error.
2. `created` reads when an account was created: when Identity recorded its first event.
3. `spendable_at` says when each funding can first be spent. A card and a bank account have waits of their own.
   When a payment was started, and how it pays, is read only when a funding could still wait, and the account's age
   only when a start is known, its method waits differently for a new account and its longer wait has not passed.
   A funding nobody knows the start of waits as long as the longer wait of a new account. Without an answer about
   the age, the fundings that need it are left out, and the answer says why.

The crate opens no connection. Whoever uses it implements `Reads`, which answers a statement with its rows as
text. Any other failed read is an error here, and the caller decides what holds then.

The login for Payments needs `SELECT` on `platform_policy_documents` and
`payments_wallet_funding_creation_reservations`. The one for Identity needs `SELECT` on `event_store_events`.

`src/tests.rs` pins the TypeScript this follows.
