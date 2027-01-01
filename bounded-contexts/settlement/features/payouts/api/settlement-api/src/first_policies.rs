//! The policies Settlement begins with, which each bootstrap makes sure of: `reconcileCriticalSettlementPolicies` of
//! `support/runtime-support/seed.ts`. No route leads here.

use crate::{NAME, policies::Policy};
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::Pool;
use chase_sets_policy_documents::{
    Definition,
    first::{self, Author, First},
    reads::Policy as _,
};
use chase_sets_settlement_payout_policy_windows::Policy as Payouts;

const FROM: &str = "2026-01-01T00:00:00.000Z";
const AUTHOR: Author = Author {
    tenant: "tnt_seed_development",
    user: "usr_seed_demo_user",
    account: "acc_seed_demo_account",
};

pub(crate) fn all() -> [First; 3] {
    let fee = Definition {
        context: NAME,
        key: Payouts::Fee.key(),
        schema: "{ label: non-empty string, percentageBps: integer 0-1000, fixedAmount: USD 0.00-5.00, firstPayoutOfMonthFixedAmount: USD 0.00-5.00 }",
        source: NAME,
    };
    let [clearance, bounds] = [Policy::Clearance, Policy::Bounds].map(|policy| First {
        policy: policy.definition(),
        value: policy.launch(),
        from: FROM,
    });
    let fee = First {
        policy: fee,
        value: Payouts::Fee.launch(),
        from: FROM,
    };
    [clearance, bounds, fee]
}

/// How many were missing, and are there now.
pub async fn make_sure(db: &Pool) -> Result<usize, Failed> {
    first::make_sure(db, &all(), AUTHOR).await
}
