//! The policies Commercial Terms begins with, which each bootstrap makes sure of:
//! `reconcileCriticalCommercialTermsPolicies` of `support/runtime-support/seed.ts`, without the three schedules of an
//! earlier release that it takes out of force. No route leads here.

use crate::{NAME, fee_changes::schema};
use chase_sets_api_mounts::Failed;
use chase_sets_commercial_terms_public_fee_windows::Policy;
use chase_sets_event_store::Pool;
use chase_sets_policy_documents::{
    Definition, SOURCE,
    first::{self, Author, First},
};

const AUTHOR: Author = Author {
    tenant: "tnt_identity",
    user: "usr_seed_support_user",
    account: "acc_seed_demo_account",
};

pub(crate) fn all() -> [First; 2] {
    [
        (Policy::Marketplace, "2026-07-03T00:00:00.000Z"),
        (Policy::Checkout, "2026-05-03T00:00:00.000Z"),
    ]
    .map(|(policy, from)| First {
        policy: Definition {
            context: NAME,
            key: policy.key(),
            schema: schema(policy),
            source: SOURCE,
        },
        value: policy.launch(),
        from,
    })
}

/// How many were missing, and are there now.
pub async fn make_sure(db: &Pool) -> Result<usize, Failed> {
    first::make_sure(db, &all(), AUTHOR).await
}
