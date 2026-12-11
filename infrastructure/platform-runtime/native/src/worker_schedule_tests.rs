use super::*;

#[derive(Default)]
struct Host {
    started: Vec<ScheduledRunner>,
    parked: Vec<usize>,
    positive: Vec<usize>,
    priority_reads: Vec<usize>,
    park_on_start: Option<(usize, usize)>,
}

impl Host {
    fn admissions(&self) -> Vec<(usize, RunnerSlot)> {
        self.started
            .iter()
            .map(|ticket| (ticket.index(), ticket.slot()))
            .collect()
    }

    fn only(&mut self) -> ScheduledRunner {
        assert_eq!(self.started.len(), 1);
        self.started.pop().unwrap()
    }
}

impl WorkerScheduleHost for Host {
    fn blocks_new_acquisition(&mut self, index: usize, _: u64) -> bool {
        self.parked.contains(&index)
    }

    fn has_positive_priority(&mut self, index: usize) -> bool {
        self.priority_reads.push(index);
        self.positive.contains(&index)
    }

    fn start(&mut self, ticket: ScheduledRunner) {
        if let Some((starts, parks)) = self.park_on_start
            && starts == ticket.index()
        {
            self.parked.push(parks);
        }
        self.started.push(ticket);
    }
}

const fn runner(name: &str, reserved_capacity: bool) -> RunnerDeclaration<'_> {
    RunnerDeclaration {
        name,
        reserved_capacity,
    }
}

#[test]
fn reserved_fills_before_shared_and_a_synchronous_wake_park_can_change_the_next_choice() {
    use RunnerSlot::{Reserved, Shared};
    let declarations = [
        runner("bulk", false),
        runner("hot", true),
        runner("standard", false),
        runner("overflow", true),
    ];
    let mut host = Host {
        positive: vec![0, 1, 3],
        park_on_start: Some((1, 0)),
        ..Default::default()
    };
    let mut schedule = WorkerSchedule::new(&declarations, 3, 1, 100, None, None);
    schedule.schedule(0, &mut host);
    assert_eq!(host.admissions(), [(1, Reserved), (3, Shared), (2, Shared)]);
    assert!(!host.priority_reads.contains(&0));
    let examined = host.priority_reads.len();
    schedule.schedule(0, &mut host);
    assert_eq!(host.priority_reads.len(), examined);
}

#[test]
fn reservation_is_clamped_to_keep_one_shared_slot_and_can_fill_an_all_reserved_group() {
    use RunnerSlot::{Reserved, Shared};
    let mixed = [runner("hot", true), runner("bulk", false)];
    let mut schedule = WorkerSchedule::new(&mixed, 1, 99, 100, None, None);
    let mut host = Host::default();
    schedule.schedule(0, &mut host);
    assert_eq!(host.admissions(), [(0, Shared)]);
    schedule
        .complete(host.only(), RunnerOutcome::Completed, 0)
        .unwrap();
    schedule.schedule(1, &mut host);
    assert_eq!(host.admissions(), [(1, Shared)]);

    let mut only_reserved = WorkerSchedule::new(&mixed[..1], 1, 99, 100, None, None);
    let mut reserved_host = Host::default();
    only_reserved.schedule(0, &mut reserved_host);
    assert_eq!(reserved_host.admissions(), [(0, Reserved)]);
}

#[test]
fn picks_first_positive_in_rotation_and_falls_back_without_sorting_the_declarations() {
    let declarations = [
        runner("zero", false),
        runner("first", false),
        runner("second", false),
    ];
    let mut schedule = WorkerSchedule::new(&declarations, 1, 0, 100, None, None);
    let mut host = Host {
        positive: vec![1, 2],
        ..Default::default()
    };
    for (now, expected) in [(0, 1), (1, 2), (2, 1)] {
        schedule.schedule(now, &mut host);
        let ticket = host.only();
        assert_eq!(ticket.index(), expected);
        schedule
            .complete(ticket, RunnerOutcome::Completed, now)
            .unwrap();
    }
    host.positive.clear();
    for (now, expected) in [(3, 2), (4, 0), (5, 1)] {
        schedule.schedule(now, &mut host);
        let ticket = host.only();
        assert_eq!(ticket.index(), expected);
        schedule
            .complete(ticket, RunnerOutcome::Completed, now)
            .unwrap();
    }
}

#[test]
fn one_active_name_cannot_double_start_even_if_present_in_both_slot_pools() {
    let declarations = [
        runner("same", false),
        runner("same", true),
        runner("other", false),
    ];
    let mut schedule = WorkerSchedule::new(&declarations, 3, 1, 100, None, None);
    let mut host = Host::default();
    schedule.schedule(0, &mut host);
    assert_eq!(
        host.admissions(),
        [(1, RunnerSlot::Reserved), (2, RunnerSlot::Shared)]
    );
    assert_eq!(host.priority_reads, [1, 2]);
}

#[test]
fn failed_work_backs_off_through_lease_misses_and_success_resets_it() {
    use RunnerOutcome::{Completed, Failed, LeaseMiss};
    let declarations = [runner("group", false)];
    let mut schedule = WorkerSchedule::new(&declarations, 1, 0, 4, None, Some(55));
    let mut host = Host::default();
    for (now, outcome) in [
        (0, Failed),
        (20, LeaseMiss),
        (21, Failed),
        (61, Failed),
        (116, Completed),
        (117, Failed),
    ] {
        schedule.schedule(now, &mut host);
        schedule.complete(host.only(), outcome, now).unwrap();
        if outcome == Failed {
            let before_next = match now {
                0 => 19,
                21 => 60,
                61 => 115,
                117 => 136,
                _ => unreachable!(),
            };
            let reads = host.priority_reads.len();
            schedule.schedule(before_next, &mut host);
            assert!(host.started.is_empty());
            assert_eq!(host.priority_reads.len(), reads);
        }
    }
    schedule.schedule(137, &mut host);
    assert_eq!(host.only().index(), 0);
}

#[test]
fn backoff_saturates_its_exponent_even_if_the_configured_ceiling_is_higher() {
    let declarations = [runner("group", false)];
    let mut schedule = WorkerSchedule::new(&declarations, 1, 0, 100, Some(3), Some(u64::MAX));
    let mut host = Host::default();
    let mut now = 0;
    for attempt in 1u32..=13 {
        schedule.schedule(now, &mut host);
        schedule
            .complete(host.only(), RunnerOutcome::Failed, now)
            .unwrap();
        now += 3 * (1 << (attempt - 1).min(10));
        schedule.schedule(now - 1, &mut host);
        assert!(host.started.is_empty());
    }
}

#[test]
fn a_ticket_cannot_free_or_back_off_a_different_group() {
    let declarations = [runner("same-name", false)];
    let mut one = WorkerSchedule::new(&declarations, 1, 0, 1, None, None);
    let mut two = WorkerSchedule::new(&declarations, 1, 0, 1, None, None);
    let mut host = Host::default();
    one.schedule(0, &mut host);
    let from_one = host.only();
    two.schedule(0, &mut host);
    let from_two = host.only();
    let returned = two
        .complete(from_one, RunnerOutcome::Failed, 0)
        .unwrap_err();
    two.schedule(1, &mut host);
    assert!(host.started.is_empty());
    two.complete(from_two, RunnerOutcome::Completed, 1).unwrap();
    two.schedule(1, &mut host);
    assert_eq!(host.only().index(), 0);
    one.complete(returned, RunnerOutcome::Completed, 1).unwrap();
}
