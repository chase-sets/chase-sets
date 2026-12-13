use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RunnerDeclaration<'a> {
    pub name: &'a str,
    pub reserved_capacity: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RunnerSlot {
    Reserved,
    Shared,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RunnerOutcome {
    Completed,
    LeaseMiss,
    Failed,
}

/// One admitted start. The host returns this ticket to the same group on
/// completion; creating a ticket does not acquire a lease or run any work.
#[derive(Debug)]
pub struct ScheduledRunner {
    group: Arc<()>,
    index: usize,
    slot: RunnerSlot,
}

impl ScheduledRunner {
    pub fn index(&self) -> usize {
        self.index
    }

    pub fn slot(&self) -> RunnerSlot {
        self.slot
    }
}

pub trait WorkerScheduleHost {
    /// Evaluate the live wake park and existing lease for this declaration.
    fn blocks_new_acquisition(&mut self, runner_index: usize, now_ms: u64) -> bool;

    /// Only the sign matters. Missing, failed or non-positive priorities are
    /// fallback candidates; call sites need not narrow PostgreSQL positions.
    fn has_positive_priority(&mut self, runner_index: usize) -> bool;

    /// Start the selected runner and retain its ticket until completion.
    /// Effects synchronous with one start can inform the next selection.
    fn start(&mut self, runner: ScheduledRunner);
}

struct FailureBackoff {
    attempt: u32,
    eligible_at_ms: u64,
}

/// Scheduling policy for one runner loop, with the declaration order kept
/// intact. The host still owns leases, execution, monotonic timers, wake
/// parking, and refreshing idle priorities.
pub struct WorkerSchedule<'a> {
    group: Arc<()>,
    runners: &'a [RunnerDeclaration<'a>],
    reserved_indexes: Vec<usize>,
    reserved_slots: usize,
    shared_slots: usize,
    next_reserved: usize,
    next_shared: usize,
    active: HashSet<&'a str>,
    active_reserved: usize,
    active_shared: usize,
    failed: HashMap<&'a str, FailureBackoff>,
    failure_base_ms: u64,
    failure_max_ms: u64,
}

impl<'a> WorkerSchedule<'a> {
    pub fn new(
        runners: &'a [RunnerDeclaration<'a>],
        max_concurrent: usize,
        requested_reserved: usize,
        poll_interval_ms: u64,
        failure_base_ms: Option<u64>,
        failure_max_ms: Option<u64>,
    ) -> Self {
        let reserved_indexes = runners
            .iter()
            .enumerate()
            .filter_map(|(index, runner)| runner.reserved_capacity.then_some(index))
            .collect::<Vec<_>>();
        let has_shared_runners = runners.len() > reserved_indexes.len();
        let reserved_slots = requested_reserved
            .min(reserved_indexes.len())
            .min(max_concurrent.saturating_sub(usize::from(has_shared_runners)));
        let failure_base_ms = failure_base_ms.unwrap_or_else(|| poll_interval_ms.saturating_mul(5));
        Self {
            group: Arc::new(()),
            runners,
            reserved_indexes,
            reserved_slots,
            shared_slots: max_concurrent - reserved_slots,
            next_reserved: 0,
            next_shared: 0,
            active: HashSet::new(),
            active_reserved: 0,
            active_shared: 0,
            failed: HashMap::new(),
            failure_base_ms,
            failure_max_ms: failure_max_ms.unwrap_or(30_000).max(failure_base_ms),
        }
    }

    pub fn schedule(&mut self, now_ms: u64, host: &mut impl WorkerScheduleHost) {
        // Fill reserved capacity first; extra reserved runners still compete
        // in declaration order for shared capacity on their own rotation.
        self.fill(RunnerSlot::Reserved, now_ms, host);
        self.fill(RunnerSlot::Shared, now_ms, host);
    }

    fn fill(&mut self, slot: RunnerSlot, now_ms: u64, host: &mut impl WorkerScheduleHost) {
        let length = match slot {
            RunnerSlot::Reserved => self.reserved_indexes.len(),
            RunnerSlot::Shared => self.runners.len(),
        };
        for _ in 0..length {
            let (cursor, has_capacity) = match slot {
                RunnerSlot::Reserved => (
                    self.next_reserved,
                    self.active_reserved < self.reserved_slots,
                ),
                RunnerSlot::Shared => (self.next_shared, self.active_shared < self.shared_slots),
            };
            if !has_capacity {
                break;
            }
            let mut selected = None;
            for position in (cursor..length).chain(0..cursor) {
                let index = match slot {
                    RunnerSlot::Reserved => self.reserved_indexes[position],
                    RunnerSlot::Shared => position,
                };
                let name = self.runners[index].name;
                if self.active.contains(name)
                    || host.blocks_new_acquisition(index, now_ms)
                    || self
                        .failed
                        .get(name)
                        .is_some_and(|failure| failure.eligible_at_ms > now_ms)
                {
                    continue;
                }
                if host.has_positive_priority(index) {
                    selected = Some((index, position));
                    break;
                }
                if selected.is_none() {
                    selected = Some((index, position));
                }
            }
            let Some((index, position)) = selected else {
                break;
            };
            let next = (position + 1) % length;
            match slot {
                RunnerSlot::Reserved => {
                    self.next_reserved = next;
                    self.active_reserved += 1;
                }
                RunnerSlot::Shared => {
                    self.next_shared = next;
                    self.active_shared += 1;
                }
            }
            self.active.insert(self.runners[index].name);
            host.start(ScheduledRunner {
                group: Arc::clone(&self.group),
                index,
                slot,
            });
        }
    }

    /// Lease misses free capacity without charging or clearing failure
    /// backoff. A successful leased pass clears the old failure count.
    pub fn complete(
        &mut self,
        ticket: ScheduledRunner,
        outcome: RunnerOutcome,
        now_ms: u64,
    ) -> Result<(), ScheduledRunner> {
        if !Arc::ptr_eq(&self.group, &ticket.group) {
            return Err(ticket);
        }
        let declaration = &self.runners[ticket.index];
        let name = declaration.name;
        self.active.remove(name);
        match ticket.slot {
            RunnerSlot::Reserved => self.active_reserved -= 1,
            RunnerSlot::Shared => self.active_shared -= 1,
        }
        match outcome {
            RunnerOutcome::Completed => {
                self.failed.remove(name);
            }
            RunnerOutcome::LeaseMiss => {}
            RunnerOutcome::Failed => {
                let attempt = self
                    .failed
                    .get(name)
                    .map_or(1, |failure| failure.attempt.saturating_add(1));
                let multiplier = 1u64 << (attempt - 1).min(10);
                let delay = self
                    .failure_base_ms
                    .saturating_mul(multiplier)
                    .min(self.failure_max_ms);
                self.failed.insert(
                    name,
                    FailureBackoff {
                        attempt,
                        eligible_at_ms: now_ms.saturating_add(delay),
                    },
                );
            }
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "worker_schedule_tests.rs"]
mod tests;
