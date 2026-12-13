use std::{borrow::Cow, num::NonZeroUsize};

/// Job lane numbers in the shared worker lease domain start at one.
pub fn durable_job_lane_name(workflow_name: &str, lane: NonZeroUsize) -> String {
    format!("job:{workflow_name}.lane-{lane}")
}

/// Preserve the incumbent's persisted key during a mixed-runtime rollout.
/// The runner name may already start with the kind; do not strip that prefix.
pub fn worker_runner_lease_name<'a>(
    kind: &str,
    name: &str,
    explicit_lease: Option<&'a str>,
) -> Cow<'a, str> {
    match explicit_lease {
        Some(key) => Cow::Borrowed(key),
        None => Cow::Owned(format!("{kind}:{name}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn matches_the_incumbent_worker_lease_fixture() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../worker-lease-identity.fixture.json")).unwrap();
        for row in fixture["lanes"].as_array().unwrap() {
            let workflow = row["workflow"].as_str().unwrap();
            let lane =
                NonZeroUsize::new(row["lane"].as_u64().unwrap().try_into().unwrap()).unwrap();
            let name = durable_job_lane_name(workflow, lane);
            assert_eq!(name, row["name"].as_str().unwrap());
            assert_eq!(
                worker_runner_lease_name("job", &name, None),
                row["lease"].as_str().unwrap()
            );
        }
        for row in fixture["leases"].as_array().unwrap() {
            assert_eq!(
                worker_runner_lease_name(
                    row["kind"].as_str().unwrap(),
                    row["name"].as_str().unwrap(),
                    row["override"].as_str(),
                ),
                row["lease"].as_str().unwrap()
            );
        }
    }
}
