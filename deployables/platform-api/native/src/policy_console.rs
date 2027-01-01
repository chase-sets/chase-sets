//! The policy console with the policies of every context whose values can be judged here. It works on the databases of
//! ten contexts and by the rules of each, so no context can have it whole.

use chase_sets_api_mounts::Context;
use chase_sets_platform_operations_api::policy_console::{MOUNT, OWNERS, answers};
use chase_sets_policy_documents::governed::Governed;

const GOVERNED: [&[Governed]; 6] = [
    chase_sets_platform_operations_api::POLICIES,
    chase_sets_payments_api::POLICIES,
    chase_sets_settlement_api::POLICIES,
    chase_sets_commercial_terms_api::POLICIES,
    chase_sets_marketplace_api::POLICIES,
    chase_sets_discovery_api::POLICIES,
];

pub static CONTEXT: Context = Context {
    mount: &MOUNT,
    reads: OWNERS,
    settings: &[],
    answers: |hosted| answers(hosted, &GOVERNED),
};

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_platform_operations_api::policy_console::POLICIES;
    use chase_sets_projection_runner::js;
    use std::collections::HashSet;

    /// What a policy holds at launch is such a policy, and is written as it is read, so a key that stood beside the
    /// rules of another would be seen here.
    #[test]
    fn each_policy_is_judged_by_its_own_rules() {
        let mut keys = HashSet::new();
        for governed in GOVERNED.into_iter().flatten() {
            let mut policies = POLICIES.iter();
            let policy = policies.find(|policy| policy.key == governed.key);
            let policy = policy.unwrap_or_else(|| panic!("{} is not in the console", governed.key));
            let read = (governed.decode)(policy.launch).map(|value| js::stringify(&value));
            assert_eq!(read, Ok(js::stringify(policy.launch)), "{}", policy.key);
            assert!(keys.insert(policy.key), "{} is named twice", policy.key);
        }
        assert_eq!(keys.len(), 15);
    }
}
