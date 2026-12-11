#[derive(Debug, Eq, PartialEq)]
pub enum ReplayDecision {
    Skip,
    Emit,
    TrySnapshot { resume_after: u64 },
}

/// State for one SSE connection; keep it across catch-up pages.
pub struct Replay {
    after_sequence: u64,
    written_events: usize,
    estimated_size: usize,
    max_events: usize,
    max_estimated_size: usize,
}

impl Replay {
    pub fn new(after_sequence: u64, max_events: Option<usize>, max_size: Option<usize>) -> Self {
        Self {
            after_sequence,
            written_events: 0,
            estimated_size: 0,
            max_events: max_events.unwrap_or(250).max(1),
            max_estimated_size: max_size.unwrap_or(256 * 1024).max(1024),
        }
    }

    pub fn after_sequence(&self) -> u64 {
        self.after_sequence
    }

    /// Pass the already encoded JSON from the event that would go on the wire.
    /// When a snapshot can be fetched, use the last sequence in the source page,
    /// not the first overflowing event, as the sync-required resume cursor.
    pub fn decide(
        &self,
        sequence: u64,
        event_name: &str,
        json: &str,
        page_last_sequence: Option<u64>,
        can_load_snapshot: bool,
    ) -> ReplayDecision {
        if sequence <= self.after_sequence {
            return ReplayDecision::Skip;
        }
        if can_load_snapshot
            && (self.written_events.saturating_add(1) > self.max_events
                || self
                    .estimated_size
                    .saturating_add(estimate(event_name, json))
                    > self.max_estimated_size)
        {
            return ReplayDecision::TrySnapshot {
                resume_after: page_last_sequence.unwrap_or(sequence),
            };
        }
        ReplayDecision::Emit
    }

    /// Record an emitted event, including a fallback when the snapshot is absent.
    pub fn record_emitted(&mut self, sequence: u64, event_name: &str, json: &str) {
        self.after_sequence = sequence;
        self.written_events = self.written_events.saturating_add(1);
        self.estimated_size = self
            .estimated_size
            .saturating_add(estimate(event_name, json));
    }

    /// Reset the catch-up allowance after the wait, without replaying delivered events.
    pub fn waited_for_events(&mut self) {
        self.written_events = 0;
        self.estimated_size = 0;
    }
}

fn estimate(event_name: &str, json: &str) -> usize {
    // Compatibility: the incumbent uses String.length, not the UTF-8 frame size.
    event_name
        .encode_utf16()
        .count()
        .saturating_add(json.encode_utf16().count())
        .saturating_add(32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn budgets_using_utf16_across_pages_and_resets_only_after_waiting() {
        let mut replay = Replay::new(1, None, Some(1024));
        let boundary = format!("\"{}\"", "\u{1f600}".repeat(492));
        assert_eq!(estimate("status", &boundary), 1024);
        assert_eq!(
            replay.decide(2, "status", &boundary, Some(2), true),
            ReplayDecision::Emit
        );
        replay.record_emitted(2, "status", &boundary);
        assert_eq!(
            replay.decide(2, "status", "null", Some(4), true),
            ReplayDecision::Skip
        );
        assert_eq!(
            replay.decide(3, "status", "null", Some(4), true),
            ReplayDecision::TrySnapshot { resume_after: 4 }
        );
        replay.waited_for_events();
        assert_eq!(replay.after_sequence(), 2);
        assert_eq!(
            replay.decide(3, "status", &boundary, Some(3), true),
            ReplayDecision::Emit
        );
    }

    #[test]
    fn replay_count_limits_include_fallback_emits_but_not_skipped_events() {
        let mut replay = Replay::new(8, Some(0), Some(0));
        assert_eq!(
            replay.decide(7, "status", "null", None, true),
            ReplayDecision::Skip
        );
        assert_eq!(
            replay.decide(9, "status", "null", None, true),
            ReplayDecision::Emit
        );
        replay.record_emitted(9, "status", "null");
        assert_eq!(
            replay.decide(10, "status", "null", None, false),
            ReplayDecision::Emit
        );
        replay.record_emitted(10, "status", "null");
        assert_eq!(
            replay.decide(11, "status", "null", None, true),
            ReplayDecision::TrySnapshot { resume_after: 11 }
        );
    }
}
