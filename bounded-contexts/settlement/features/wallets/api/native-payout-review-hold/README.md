# Who may hold an account's payouts for review, and how

An operator holds an account's payouts, or releases them, on the page of its hold in Settlement or by an action on a
risk alert in Platform Operations. Both ask `decide`, so that both follow the same rules.

1. Nobody decides about an account they belong to, whichever account they are signed in to. `memberships` asks Identity
   which accounts those are, and says none while one of them could be missing. Then nothing is stored.
2. The hold's own events decide, not a page. Holding an account that is held, or releasing one that is released,
   stores nothing. The first release of an account nobody has decided about is stored.
3. The event keeps why, in 1 to 500 characters, whether an operator or a risk alert asked for it, and what it refers to.
4. When somebody else decided first it is decided anew on what they left, up to four times.

Whoever calls `decide` has seen that the operator has `payout-review-holds.manage`.

It needs a connection to Settlement's database with `SELECT`, `INSERT` and `UPDATE` on `event_store_streams`, `SELECT`
and `INSERT` on `event_store_events` and `USAGE` on the sequence `event_store_events_global_position_seq`. In
Identity's database it needs `SELECT` on `identity_user_memberships`, `event_store_events`,
`event_projection_group_generations`, `event_projection_blocked_streams`, `event_projection_recovery_markers`,
`event_subscription_checkpoints` and `event_subscription_applications`.