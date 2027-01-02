//! The policy console with the policies of every context whose values can be judged here. It works on the databases of
//! eleven contexts and by the rules of each, so no context can have it whole.

use chase_sets_api_mounts::Context;
use chase_sets_platform_operations_api::policy_console::{MOUNT, OWNERS, answers};
use chase_sets_policy_documents::governed::Governed;

const GOVERNED: [&[Governed]; 11] = [
    chase_sets_platform_operations_api::POLICIES,
    chase_sets_payments_api::POLICIES,
    chase_sets_identity_api::POLICIES,
    chase_sets_settlement_api::POLICIES,
    chase_sets_commercial_terms_api::POLICIES,
    chase_sets_marketplace_api::POLICIES,
    chase_sets_public_presence_api::POLICIES,
    chase_sets_discovery_api::POLICIES,
    chase_sets_pricing_api::POLICIES,
    chase_sets_ordering_api::POLICIES,
    chase_sets_channels_api::POLICIES,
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
    use std::{collections::HashSet, fs, path::Path};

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
        assert_eq!(keys.len(), 46);
    }

    /// A read after a change waits for what the receipt names, which is what the context's own runtime names.
    #[test]
    fn a_change_is_told_to_be_of_the_source_that_the_typescript_names() {
        let contexts = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../bounded-contexts");
        for governed in GOVERNED.into_iter().flatten() {
            let mut policies = POLICIES.iter();
            let policy = policies.find(|policy| policy.key == governed.key).unwrap();
            let support = contexts
                .join(policy.context)
                .join("support/runtime-support");
            // Channels makes its services in the last one.
            let files = ["services.ts", "policy-runtime.ts", "../../index.ts"];
            let source: String = files
                .iter()
                .filter_map(|file| fs::read_to_string(support.join(file)).ok())
                .collect();
            assert!(source.contains("PolicyRuntime("), "{}", policy.context);
            let named = source.split("commitSourceContextName: \"").nth(1);
            let named = named.and_then(|named| named.split('"').next());
            let named = named.unwrap_or(chase_sets_policy_documents::SOURCE);
            assert_eq!(governed.source, named, "{}", policy.key);
        }
    }
}
