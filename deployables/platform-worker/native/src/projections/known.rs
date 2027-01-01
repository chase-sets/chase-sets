//! What the host does not know of its groups and jobs by itself and the TypeScript worker tells it or logs
//! with: `groups.json`, which `scripts/native-worker-groups.mjs` writes.
use serde_json::{Value, json};
use std::sync::LazyLock;

static FILE: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("groups.json")).expect("the groups"));

/// The types of event that a worker with every group can read, for its heartbeat.
pub fn consumed() -> &'static Value {
    &FILE["consumedEventTypes"]
}

/// The contexts for which the TypeScript worker's wake relay keeps a cursor.
pub fn relayed() -> impl Iterator<Item = &'static str> {
    let names = FILE["relayedSources"].as_array();
    names.into_iter().flatten().filter_map(Value::as_str)
}

/// What the schedule is told of each group.
pub fn groups() -> impl Iterator<Item = &'static Value> {
    FILE["groups"].as_array().into_iter().flatten()
}

/// Whether the sources of a group do not wait for one another.
pub fn is_independent(group: &str) -> bool {
    let independent = FILE["independentSources"].as_array();
    independent.is_some_and(|groups| groups.iter().any(|name| name == group))
}

/// The lines that name these groups to the schedule, in the order of their first turns, and the one
/// that starts it. Else the first group that is not among the known ones.
pub fn schedule<'n>(names: &[&'n str], poll_ms: u64, turns: &str) -> Result<Vec<String>, &'n str> {
    let is = |line: &Value, name: &str| line["group"] == name;
    let mut unknown = names.iter();
    if let Some(unknown) = unknown.find(|name| !groups().any(|line| is(line, name))) {
        return Err(unknown);
    }
    let named = groups().filter(|line| names.iter().any(|name| is(line, name)));
    let start = json!({ "start": { "pollMs": poll_ms, "turns": turns } });
    Ok(named
        .map(Value::to_string)
        .chain([start.to_string()])
        .collect())
}

/// Whether a job acts only when it finds something wrong.
pub fn alarms(job: &str) -> bool {
    let alarms = FILE["jobs"]["alarms"].as_array();
    alarms.is_some_and(|alarms| alarms.iter().any(|name| name == job))
}

/// The type and the words under which a job warns of what waits for a person.
pub fn warning(job: &str) -> Option<(&'static str, &'static str)> {
    let warning = FILE["jobs"]["warnings"].get(job)?;
    Some((warning["type"].as_str()?, warning["message"].as_str()?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shared::{GROUPS, MULTI_GROUPS};
    use chase_sets_projection_schedule::{
        schedule::Beside,
        wire::{Asked, asked},
    };

    #[test]
    fn groups_are_named_in_the_order_of_their_first_turns() {
        let lines = schedule(&["search", "category"], 1_000, "small").expect("known groups");
        let names: Vec<_> = lines.iter().map(|line| asked(line)).collect();
        let is = |at: usize, of: &str| matches!(&names[at], Some(Asked::Group { name, .. }) if name == of);
        assert_eq!(lines.len(), 3);
        assert!(is(0, "category") && is(1, "search"), "{names:?}");
        let beside = Beside::Small;
        assert!(matches!(names[2], Some(Asked::Start { beside: of, .. }) if of == beside));
        assert_eq!(schedule(&["category", "nobody"], 1, "one"), Err("nobody"));
    }

    #[test]
    fn every_group_of_the_host_is_known() {
        let shared = GROUPS.iter().map(|group| group.name);
        let several = MULTI_GROUPS.iter().map(|group| group.name);
        let own = ["category", "search", "picker"].into_iter();
        let all: Vec<&str> = own.chain(shared).chain(several).collect();
        let lines = schedule(&all, 1_000, "one").expect("known groups");
        assert!(lines.iter().all(|line| asked(line).is_some()));
        assert_eq!(
            lines.len(),
            FILE["groups"].as_array().map_or(0, Vec::len) + 1
        );
    }

    #[test]
    fn what_a_job_says_of_trouble_is_known() {
        assert!(alarms("settlement.liability-reconciliation"));
        assert!(!alarms("settlement.payout-reconciliation"));
        let (kind, _) = warning("settlement.payout-reconciliation").expect("a warning");
        assert_eq!(kind, "settlement.payout-review-attention");
    }

    #[test]
    fn the_relay_reads_contexts_that_groups_read() {
        let names: Vec<_> = relayed().collect();
        assert!(
            names.contains(&"catalog") && !names.contains(&"control"),
            "{names:?}"
        );
    }

    #[test]
    fn a_worker_reads_events() {
        let consumed = consumed().as_array().expect("a list");
        assert!(
            consumed
                .iter()
                .any(|name| name == "catalog.category.created")
        );
    }
}
