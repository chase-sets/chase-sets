//! What is counted and timed of searches, and what is logged of one that failed: never what was
//! searched for, nor by whom. `recordDiscoverySearchQuerySignal` and what stands beside it.

use crate::meaning::Outcome;
use chase_sets_api_mounts::Failed;
use chase_sets_discovery_search_paging::{CursorState, lexical::retrieve::RetrievalMode};
use chase_sets_discovery_search_request::SearchObservation;
use opentelemetry::{
    KeyValue, global,
    metrics::{Counter, Histogram, Meter},
};
use std::time::Duration;

const UNKNOWN: &str = "unknown";

/// How long the parts of one search took.
pub struct Took {
    pub normalization: Duration,
    pub retrieval: Duration,
    pub total: Duration,
}

#[derive(Clone)]
pub struct Signals {
    searches: Counter<u64>,
    took: Histogram<f64>,
    waited: Histogram<f64>,
    asked: Histogram<f64>,
}

fn ms(took: Duration) -> f64 {
    took.as_secs_f64() * 1_000.0
}

fn truth(told: Option<bool>) -> &'static str {
    match told {
        None => UNKNOWN,
        Some(true) => "true",
        Some(false) => "false",
    }
}

fn labels(search: &SearchObservation, meaning: Outcome) -> [KeyValue; 9] {
    let cursor = match search.cursor_state {
        CursorState::Fresh => "fresh",
        CursorState::Cursor => "cursor",
        CursorState::Restarted => "restarted",
    };
    let mode = search.retrieval_mode.map_or(UNKNOWN, |mode| match mode {
        RetrievalMode::Lexical => "lexical",
        RetrievalMode::Structured => "structured",
        RetrievalMode::Corrected => "corrected",
        RetrievalMode::Rescue => "rescue",
    });
    [
        KeyValue::new("filter_state", search.filter_state.clone()),
        KeyValue::new("sort_order", search.sort_order),
        KeyValue::new("cursor_state", cursor),
        KeyValue::new("zero_results", truth(search.zero_results)),
        KeyValue::new("lexical_zero", truth(search.lexical_zero)),
        KeyValue::new("interpretation", search.interpretation),
        KeyValue::new("retrieval_mode", mode),
        KeyValue::new("outcome", search.outcome),
        KeyValue::new("query_embedding_outcome", meaning.name()),
    ]
}

impl Signals {
    pub fn for_service() -> Self {
        Self::for_meter(&global::meter("@chase-sets/observability"))
    }

    fn for_meter(meter: &Meter) -> Self {
        let timed = |name| meter.f64_histogram(name).with_unit("ms").build();
        Self {
            searches: meter
                .u64_counter("chase_sets_discovery_search_queries_total")
                .build(),
            took: timed("chase_sets_discovery_search_query_duration_ms"),
            waited: timed("chase_sets_discovery_query_embedding_waiter_duration_ms"),
            asked: timed("chase_sets_discovery_query_embedding_load_duration_ms"),
        }
    }

    pub fn searched(
        &self,
        search: &SearchObservation,
        took: &Took,
        (meaning, waited): (Outcome, Duration),
    ) {
        let labels = labels(search, meaning);
        self.searches.add(1, &labels);
        for (phase, took) in [
            ("normalization", took.normalization),
            ("retrieval", took.retrieval),
            ("total", took.total),
        ] {
            let labels = [&labels[..], &[KeyValue::new("phase", phase)]].concat();
            self.took.record(ms(took), &labels);
        }
        if ![Outcome::NotAttempted, Outcome::Refused].contains(&meaning) {
            let outcome = [KeyValue::new("outcome", meaning.name())];
            self.waited.record(ms(waited), &outcome);
        }
    }

    /// How Voyage did, whoever waited for it.
    pub fn asked(&self, outcome: Outcome, took: Duration) {
        let outcome = [KeyValue::new("outcome", outcome.name())];
        self.asked.record(ms(took), &outcome);
    }
}

/// The class of a refusal by the database. A failure says its SQLSTATE and no value.
fn class(failed: &Failed) -> Option<&str> {
    let (_, code) = failed.0.split_once("refused by the database (")?;
    code.get(..2)
}

const RETRIEVAL: &str = "discovery.search.retrieval";

pub fn failed(trace: Option<&str>, failed: &Failed) {
    let class = class(failed);
    tracing::error!(
        r#type = RETRIEVAL,
        operation = RETRIEVAL,
        resource = RETRIEVAL,
        correlationId = trace.unwrap_or(UNKNOWN),
        errorClass = class.map_or(UNKNOWN, |_| "DatabaseError"),
        sqlstateCategory = class.unwrap_or(UNKNOWN),
        "Discovery search retrieval failed."
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_discovery_search_request::ItemSearch;
    use chase_sets_event_store::DbError;

    #[test]
    fn a_search_that_read_nothing_is_told_by_what_is_known_of_it() {
        let search = ItemSearch::from_query("search=mew&inStock=true&sort=newest&cursor=x");
        let told = labels(&search.unread().unwrap(), Outcome::NotAttempted);
        let told: Vec<_> = told
            .iter()
            .map(|label| (label.key.as_str(), label.value.as_str().into_owned()))
            .collect();
        let told: Vec<_> = told
            .iter()
            .map(|(key, value)| (*key, value.as_str()))
            .collect();
        assert_eq!(
            told,
            [
                ("filter_state", "status,in-stock"),
                ("sort_order", "newest"),
                ("cursor_state", "restarted"),
                ("zero_results", "unknown"),
                ("lexical_zero", "unknown"),
                ("interpretation", "unknown"),
                ("retrieval_mode", "unknown"),
                ("outcome", "failure"),
                ("query_embedding_outcome", "not-attempted"),
            ]
        );
    }

    #[test]
    fn a_failure_is_told_by_the_class_of_its_sqlstate() {
        let refused = Failed::from(DbError::Refused("42P01".into()));
        assert_eq!(class(&refused), Some("42"));
        assert_eq!(class(&Failed::from(DbError::Lost)), None);
        assert_eq!(class(&Failed("a row could not be read".into())), None);
    }
}
