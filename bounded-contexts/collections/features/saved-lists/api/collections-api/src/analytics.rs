//! What is counted of the lists: how they come to be, grow and are valued, never whose or which.
//! `analytics-telemetry.ts`.

use crate::{NAME, commands::Done, discovery::Surface, list::Added, valuation::Coverage};
use opentelemetry::{
    KeyValue, global,
    metrics::{Counter, Meter},
};

const NONE: &str = "none";

/// One event, with every label the counter has.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Signal {
    event: &'static str,
    surface: &'static str,
    outcome: &'static str,
    coverage_band: &'static str,
    estimate_state: &'static str,
}

impl Signal {
    const fn new(event: &'static str) -> Self {
        Self {
            event,
            surface: NONE,
            outcome: NONE,
            coverage_band: NONE,
            estimate_state: NONE,
        }
    }
}

/// `additionAnalytics`. An addition that was sent before is not counted again.
pub fn of_addition(added: &Done, created: Option<&Done>, surface: Surface) -> Vec<Signal> {
    if added.is_replay() {
        return Vec::new();
    }
    let about = |event| Signal {
        surface: surface.name(),
        ..Signal::new(event)
    };
    let mut signals = Vec::new();
    if created.is_some_and(|created| !created.is_replay()) {
        signals.push(about("list_created"));
    }
    signals.push(Signal {
        outcome: added.added.map_or(NONE, Added::status),
        ..about("product_added")
    });
    if added.added == Some(Added::Added) && added.list.line_count() == 5 {
        signals.push(about("first_five_lines"));
    }
    signals
}

/// `valuationAnalytics`
pub fn of_valuation(coverage: &Coverage) -> Signal {
    let (priced, total) = (coverage.priced.lines, coverage.total.lines);
    let coverage_band = match priced {
        _ if total == 0 => "empty",
        0 => "none",
        _ if priced * 2 < total => "low",
        _ if priced * 10 < total * 9 => "partial",
        _ if priced < total => "high",
        _ => "full",
    };
    let estimate_state = if total == 0 {
        "empty"
    } else if coverage.missing.lines > 0 {
        "incomplete"
    } else if coverage.stale.lines > 0 {
        "stale"
    } else if coverage.low_confidence.lines > 0 {
        "low_confidence"
    } else {
        "current"
    };
    Signal {
        coverage_band,
        estimate_state,
        ..Signal::new("valuation_coverage_band")
    }
}

pub struct Analytics(Counter<u64>);

impl Analytics {
    pub fn for_service() -> Self {
        Self::for_meter(&global::meter("@chase-sets/observability"))
    }

    fn for_meter(meter: &Meter) -> Self {
        Self(
            meter
                .u64_counter("chase_sets_collections_saved_list_events_total")
                .build(),
        )
    }

    pub fn record(&self, signal: Signal) {
        let Signal {
            event,
            surface,
            outcome,
            coverage_band,
            estimate_state,
        } = signal;
        self.0.add(
            1,
            &[
                KeyValue::new("context", NAME),
                KeyValue::new("event", event),
                KeyValue::new("surface", surface),
                KeyValue::new("outcome", outcome),
                KeyValue::new("coverage_band", coverage_band),
                KeyValue::new("estimate_state", estimate_state),
            ],
        );
        tracing::info!(
            r#type = "collections.saved_list.analytics_event",
            context = NAME,
            event,
            surface,
            outcome,
            coverage_band,
            estimate_state,
            "Collections Saved List analytics event captured."
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::valuation::Count;

    #[test]
    fn a_valuation_is_counted_by_how_much_of_the_list_it_covers() {
        let lines = |lines| Count { lines, units: 0 };
        let state = |priced, missing, stale, low| {
            let signal = of_valuation(&Coverage {
                priced: lines(priced),
                total: lines(priced + missing + stale),
                missing: lines(missing),
                stale: lines(stale),
                low_confidence: lines(low),
            });
            (signal.coverage_band, signal.estimate_state)
        };
        assert_eq!(state(0, 0, 0, 0), ("empty", "empty"));
        assert_eq!(state(0, 1, 1, 0), ("none", "incomplete"));
        assert_eq!(state(0, 0, 1, 0), ("none", "stale"));
        assert_eq!(state(4, 5, 0, 1), ("low", "incomplete"));
        assert_eq!(state(5, 5, 0, 0), ("partial", "incomplete"));
        assert_eq!(state(9, 0, 1, 0), ("high", "stale"));
        assert_eq!(state(10, 0, 0, 1), ("full", "low_confidence"));
        assert_eq!(state(10, 0, 0, 0), ("full", "current"));
    }
}
