use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ProjectionWakeDemand<'a> {
    pub intent_id: &'a str,
    pub required_position: i64,
}

/// Whether the matching poll runner is already selected or holds an idle,
/// live lease that its last successful pass left behind. Active includes an
/// in-flight acquisition, before that acquisition has returned its lease.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProjectionPollPresence {
    Active,
    IdleSuccessfulHolder,
    NoReleasableHolder,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WakeHandoffRequest {
    Ignored,
    Parked,
    ReleaseIdleHolder,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WakeAcquireAction {
    RunPass,
    ReleaseFreshLease,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WakePassDisposition {
    pub release_lease: bool,
    pub nudge_scheduler: bool,
}

struct Wake {
    required_position: i64,
    blocked_until_ms: u64,
}

struct Park {
    until_ms: u64,
    yield_requested: bool,
    wakes: HashMap<String, Wake>,
}

/// In-memory handoff for one poll loop. The host supplies the same clock and
/// lease TTL as the scheduler, stops dispatch on shutdown, and applies the
/// returned actions via the existing fenced lease store. This does not
/// confirm a wake, transfer a lease, or create another processing authority.
pub struct ProjectionWakeHandoffs<'a> {
    projection_runners: HashSet<&'a str>,
    parks: HashMap<&'a str, Park>,
    lease_ttl_ms: u64,
}

impl<'a> ProjectionWakeHandoffs<'a> {
    pub fn new(projection_runners: impl IntoIterator<Item = &'a str>, lease_ttl_ms: u64) -> Self {
        Self {
            projection_runners: projection_runners.into_iter().collect(),
            parks: HashMap::new(),
            lease_ttl_ms,
        }
    }

    pub fn request(
        &mut self,
        runner: &str,
        demand: ProjectionWakeDemand<'_>,
        expires_at_ms: u64,
        now_ms: u64,
        presence: ProjectionPollPresence,
    ) -> WakeHandoffRequest {
        let Some(&runner) = self.projection_runners.get(runner) else {
            return WakeHandoffRequest::Ignored;
        };
        if expires_at_ms <= now_ms {
            return WakeHandoffRequest::Ignored;
        }
        let blocked_until_ms = now_ms.saturating_add(self.lease_ttl_ms);
        self.park_for(runner, now_ms);
        let park = self.parks.entry(runner).or_insert_with(|| Park {
            until_ms: blocked_until_ms,
            yield_requested: false,
            wakes: HashMap::new(),
        });
        if park
            .wakes
            .get(demand.intent_id)
            .is_some_and(|wake| wake.required_position >= demand.required_position)
        {
            return WakeHandoffRequest::Ignored;
        }
        park.wakes.insert(
            demand.intent_id.to_owned(),
            Wake {
                required_position: demand.required_position,
                blocked_until_ms: expires_at_ms.min(blocked_until_ms),
            },
        );
        match presence {
            ProjectionPollPresence::Active => {
                park.yield_requested = true;
                WakeHandoffRequest::Parked
            }
            ProjectionPollPresence::IdleSuccessfulHolder => WakeHandoffRequest::ReleaseIdleHolder,
            ProjectionPollPresence::NoReleasableHolder => WakeHandoffRequest::Parked,
        }
    }

    /// Only the last, exact-generation terminal receipt nudges the poll loop.
    pub fn complete(
        &mut self,
        runner: &str,
        demand: ProjectionWakeDemand<'_>,
        now_ms: u64,
    ) -> bool {
        let Some(park) = self.park_for(runner, now_ms) else {
            return false;
        };
        if !park
            .wakes
            .get(demand.intent_id)
            .is_some_and(|wake| wake.required_position == demand.required_position)
        {
            return false;
        }
        park.wakes.remove(demand.intent_id);
        if !park.wakes.is_empty() {
            return false;
        }
        self.parks.remove(runner);
        true
    }

    pub fn blocks_new_acquisition(
        &mut self,
        runner: &str,
        now_ms: u64,
        lease_active: bool,
    ) -> bool {
        self.park_for(runner, now_ms)
            .is_some_and(|park| now_ms < park.until_ms && !lease_active)
    }

    pub fn after_acquire(
        &mut self,
        runner: &str,
        now_ms: u64,
        fresh_lease: bool,
    ) -> WakeAcquireAction {
        if let Some(park) = self.park_for(runner, now_ms) {
            if now_ms >= park.until_ms {
                park.yield_requested = true;
            } else if fresh_lease {
                // The wake arrived after acquisition was submitted. Hand a
                // fresh, unused lease back without running a projection pass.
                return WakeAcquireAction::ReleaseFreshLease;
            }
        }
        WakeAcquireAction::RunPass
    }

    pub fn should_yield(&mut self, runner: &str, now_ms: u64) -> bool {
        self.requested_park_for(runner, now_ms).is_some()
    }

    /// Called at the boundary of a successful, fully drained projection pass.
    pub fn finish_pass(
        &mut self,
        runner: &str,
        now_ms: u64,
        processed: u64,
        reschedule_when_idle: impl FnOnce() -> bool,
    ) -> WakePassDisposition {
        let renewed_park_until = now_ms.saturating_add(self.lease_ttl_ms);
        let mut yield_requested = false;
        if let Some(park) = self.requested_park_for(runner, now_ms) {
            yield_requested = true;
            park.yield_requested = false;
            if now_ms >= park.until_ms {
                park.until_ms = renewed_park_until;
            }
        }
        WakePassDisposition {
            release_lease: processed == 0 || yield_requested,
            nudge_scheduler: !yield_requested && (processed > 0 || reschedule_when_idle()),
        }
    }

    /// A miss, failed pass, or unused lease release clears its yield request,
    /// not the wake park.
    /// The caller's existing failure/backoff policy still owns the lease.
    pub fn finish_without_success(&mut self, runner: &str) {
        if let Some(park) = self.parks.get_mut(runner) {
            park.yield_requested = false;
        }
    }

    fn requested_park_for(&mut self, runner: &str, now_ms: u64) -> Option<&mut Park> {
        self.parks.get(runner).filter(|park| park.yield_requested)?;
        self.park_for(runner, now_ms)
    }

    fn park_for(&mut self, runner: &str, now_ms: u64) -> Option<&mut Park> {
        let park = self.parks.get_mut(runner)?;
        park.wakes.retain(|_, wake| wake.blocked_until_ms > now_ms);
        if park.wakes.is_empty() {
            self.parks.remove(runner);
            return None;
        }
        self.parks.get_mut(runner)
    }
}

#[cfg(test)]
#[path = "projection_wake_handoff_tests.rs"]
mod tests;
