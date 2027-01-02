use super::*;

const READERS: [(&str, &str); 3] = [
    ("catalog", "admin-items"),
    ("discovery", "search"),
    ("discovery", "item-pages"),
];
const INCUMBENT: &str = include_str!("../../promotion/promotion-reader-wait.ts");

/// How far behind a reader is that moves between any two reads.
#[derive(Clone, Copy)]
enum At {
    Moves(i64),
    Stuck(i64),
    Rebuilt(i64),
    Unmounted,
}
use At::{Moves, Rebuilt, Stuck, Unmounted};

struct Case {
    wait: Wait,
    at: Duration,
    reads: i64,
    is_left: Option<bool>,
    told: Vec<Line>,
}

impl Case {
    /// A card was just claimed.
    fn new() -> Self {
        let mut case = Self {
            wait: Wait::default(),
            at: Duration::ZERO,
            reads: 0,
            is_left: Some(true),
            told: Vec::new(),
        };
        case.claimed();
        case
    }

    fn claimed(&mut self) {
        self.wait.claimed(self.at);
    }

    /// As a caller asks: whether promotions wait, `CHECK` later.
    fn next(&mut self, read: Result<[At; 3], &str>) -> bool {
        self.at += CHECK;
        self.holds(read)
    }

    fn holds(&mut self, read: Result<[At; 3], &str>) -> bool {
        if self.wait.is_due(self.at) {
            self.reads += 1;
            let lags = read.map(|all| self.lags(all));
            let asks = self.wait.read(self.at, lags.as_deref().map_err(|why| *why));
            if asks {
                self.wait.left(self.at, self.is_left, &lags.unwrap());
            }
            self.told.extend(self.wait.lines());
        }
        self.wait.is_waiting()
    }

    fn worst(&mut self, behind: i64) -> bool {
        self.next(Ok([Moves(0), Moves(behind), Moves(0)]))
    }

    fn lags(&self, all: [At; 3]) -> Vec<Lag> {
        let of = |((context, projection), at): ((&'static str, &'static str), At)| {
            let stored = |behind, checkpoint, is_rebuilt| {
                Some(Stored {
                    behind,
                    checkpoint,
                    is_rebuilt,
                })
            };
            Lag {
                context,
                projection,
                stored: match at {
                    Moves(behind) => stored(behind, 100 + self.reads, false),
                    Stuck(behind) => stored(behind, 7, false),
                    Rebuilt(behind) => stored(behind, 100 + self.reads, true),
                    Unmounted => None,
                },
            }
        };
        READERS.into_iter().zip(all).map(of).collect()
    }

    fn of(&self, is_warning: bool) -> Vec<&str> {
        let told = self
            .told
            .iter()
            .filter(|line| line.is_warning == is_warning);
        told.map(|line| {
            let operation = line.told["operation"].as_str().unwrap();
            operation.strip_prefix("catalog.promotion.reader_").unwrap()
        })
        .collect()
    }

    fn said(&self) -> Vec<&str> {
        self.of(false)
    }

    fn warned(&self) -> Vec<&str> {
        self.of(true)
    }
}

/// The limits are written down twice, so the incumbent's own text is read for them.
#[test]
fn the_limits_are_the_incumbent_s() {
    for line in [
        format!("PROMOTION_WAIT_ABOVE_EVENTS = {}n;", grouped(WAIT_ABOVE)),
        format!("PROMOTION_RESUME_AT_EVENTS = {}n;", grouped(RESUME_AT)),
        format!("PROMOTION_READER_CHECK_MS = {};", grouped(ms(CHECK))),
        format!(
            "PROMOTION_READER_STALLED_MS = {} * 60_000;",
            ms(STALLED) / 60_000
        ),
        format!("PROMOTION_ACTIVE_MS = {};", grouped(ms(ACTIVE))),
        format!("READ_LIMIT_MS = {};", grouped(ms(READ_LIMIT))),
        format!("UNREAD_LOG_INTERVAL_MS = {};", grouped(ms(UNREAD_TOLD))),
        format!(
            "STILL_WAITING_LOG_INTERVAL_MS = {} * 60_000;",
            ms(WAITING_TOLD) / 60_000
        ),
    ] {
        assert!(INCUMBENT.contains(&format!("const {line}\n")), "{line}");
    }
}

fn ms(time: Duration) -> i64 {
    i64::try_from(time.as_millis()).unwrap()
}

fn grouped(number: i64) -> String {
    match number {
        1_000.. => format!("{}_{:03}", number / 1_000, number % 1_000),
        _ => number.to_string(),
    }
}

#[test]
fn nothing_is_read_while_no_set_is_promoted() {
    let mut case = Case::new();
    case.wait = Wait::default();
    assert!(!case.worst(50_000));
    assert_eq!(case.reads, 0);
}

#[test]
fn it_waits_above_the_upper_limit_and_goes_on_at_the_lower() {
    let mut case = Case::new();
    assert!(!case.worst(WAIT_ABOVE));
    assert!(case.worst(WAIT_ABOVE + 1));
    assert!(case.worst(999));
    assert!(case.worst(RESUME_AT + 1));
    assert!(!case.worst(RESUME_AT));
    case.claimed();
    assert!(!case.worst(999));
    assert!(case.worst(1_001));
    assert_eq!(case.said(), ["wait_started", "wait_ended", "wait_started"]);
    assert_eq!(
        case.told[0].told,
        json!({
            "operation": "catalog.promotion.reader_wait_started",
            "readers": [
                {"reader": "catalog.admin-items", "eventsBehind": 0},
                {"reader": "discovery.search", "eventsBehind": 1001},
                {"reader": "discovery.item-pages", "eventsBehind": 0},
            ],
            "waitAboveEvents": 1000,
            "resumeAtEvents": 500,
        })
    );
    assert_eq!(case.told[1].told["waitedMs"], 3 * ms(CHECK));
}

#[test]
fn the_reader_that_is_furthest_behind_counts() {
    let mut case = Case::new();
    assert!(case.next(Ok([Moves(1_001), Moves(0), Moves(0)])));
    assert!(case.next(Ok([Moves(0), Moves(0), Moves(501)])));
    assert!(!case.next(Ok([Moves(500); 3])));
}

#[test]
fn the_lanes_of_a_process_share_a_read() {
    let mut case = Case::new();
    for _ in 0..3 {
        assert!(!case.holds(Ok([Moves(0); 3])));
    }
    case.at += CHECK - Duration::from_millis(1);
    case.holds(Ok([Moves(0); 3]));
    assert_eq!(case.reads, 1);
    case.at += Duration::from_millis(1);
    case.holds(Ok([Moves(0); 3]));
    assert_eq!(case.reads, 2);
}

#[test]
fn it_waits_as_long_as_the_reader_moves_and_stops_reading_a_minute_after_the_last_card() {
    let mut case = Case::new();
    assert!(case.worst(2_000));
    case.at += Duration::from_secs(30 * 60);
    assert!(case.worst(2_000));
    assert_eq!(case.said(), ["wait_started", "wait_continues"]);
    assert!(!case.worst(100));
    let reads = case.reads;
    assert!(!case.worst(2_000));
    assert_eq!(case.reads, reads);
    // The first card after a quiet time is claimed unchecked. The next one is not.
    case.claimed();
    assert!(case.worst(2_000));
}

#[test]
fn it_goes_on_when_nothing_can_be_read_and_says_so_once_a_minute() {
    let mut case = Case::new();
    assert!(case.worst(2_000));
    for _ in 0..12 {
        case.claimed();
        assert!(!case.next(Err("timeout")));
    }
    assert_eq!(case.warned(), ["lag_unread"]);
    assert!(!case.next(Err("timeout")));
    assert_eq!(case.warned().len(), 2);
    assert_eq!(case.told.last().unwrap().told["cause"], "timeout");
    case.claimed();
    assert!(case.worst(2_000));
}

#[test]
fn it_goes_on_without_a_reader_that_stands_still_until_that_is_near_again() {
    let mut case = Case::new();
    let stopped = Ok([Moves(0), Stuck(9_000), Moves(0)]);
    assert!(case.next(stopped));
    case.at += STALLED - CHECK * 2;
    assert!(case.next(stopped));
    assert!(!case.next(stopped));
    assert_eq!(case.warned(), ["stalled"]);
    let told = case.told.iter().find(|line| line.is_warning).unwrap();
    assert_eq!(told.told["unmovedMs"], ms(STALLED));
    assert_eq!(told.told["checkpoint"], 7);
    assert_eq!(case.said(), ["wait_started", "wait_ended"]);
    // Nor when it moves while it is still far behind.
    for check in 0..200 {
        case.claimed();
        let is_held = match check % 2 {
            0 => case.next(stopped),
            _ => case.worst(8_000),
        };
        assert!(!is_held);
    }
    assert_eq!(case.warned().len(), 1);
    case.claimed();
    assert!(!case.worst(1_000));
    assert_eq!(case.said().last(), Some(&"wait_rearmed"));
    assert!(case.worst(1_001));
}

#[test]
fn another_reader_is_still_waited_for() {
    let mut case = Case::new();
    assert!(case.next(Ok([Moves(2_000), Stuck(9_000), Moves(0)])));
    case.at += STALLED;
    assert!(case.next(Ok([Moves(2_000), Stuck(9_000), Moves(0)])));
    assert_eq!(case.warned(), ["stalled"]);
    assert!(!case.next(Ok([Moves(RESUME_AT), Stuck(9_000), Moves(0)])));
}

#[test]
fn a_reader_that_stopped_between_the_limits_is_passed_over_too() {
    let mut case = Case::new();
    assert!(case.worst(1_200));
    assert!(case.next(Ok([Moves(0), Stuck(700), Moves(0)])));
    case.at += STALLED - CHECK;
    assert!(!case.next(Ok([Moves(0), Stuck(700), Moves(0)])));
    assert_eq!(case.warned(), ["stalled"]);
}

#[test]
fn standing_still_counts_from_when_a_reader_is_seen_over_the_limit() {
    let over = Ok([Moves(0), Stuck(1_001), Moves(0)]);
    let counts_anew = |case: &mut Case| {
        case.claimed();
        assert!(case.next(over));
        case.at += STALLED - CHECK * 2;
        assert!(case.next(over));
        assert!(!case.warned().contains(&"stalled"));
        assert!(!case.next(over));
        assert!(case.warned().contains(&"stalled"));
    };
    // Level before.
    let mut case = Case::new();
    let level = Ok([Moves(0), Stuck(900), Moves(0)]);
    assert!(!case.next(level));
    case.at += STALLED * 2;
    case.claimed();
    assert!(!case.next(level));
    counts_anew(&mut case);
    // Unread before.
    let mut case = Case::new();
    assert!(case.next(over));
    case.at += STALLED - CHECK * 2;
    assert!(!case.next(Err("connect")));
    counts_anew(&mut case);
    // Not watched before.
    let mut case = Case::new();
    assert!(case.worst(9_000));
    case.at += STALLED;
    case.is_left = Some(false);
    assert!(!case.next(over));
    case.at += STALLED * 2;
    assert!(!case.next(over));
    case.is_left = Some(true);
    counts_anew(&mut case);
}

#[test]
fn a_wait_ends_once_no_promotion_is_left() {
    let mut case = Case::new();
    assert!(case.worst(2_000));
    case.is_left = Some(false);
    case.at += WAITING_TOLD;
    assert!(!case.worst(2_000));
    assert_eq!(case.said(), ["wait_started", "wait_ended"]);
    let reads = case.reads;
    case.at += ACTIVE;
    assert!(!case.worst(2_000));
    assert_eq!(case.reads, reads);
}

#[test]
fn a_promotion_counts_as_left_where_that_cannot_be_read() {
    let mut case = Case::new();
    case.is_left = None;
    assert!(case.worst(5_000));
    case.at += WAITING_TOLD;
    assert!(case.worst(5_000));
    assert_eq!(case.said(), ["wait_started", "wait_continues"]);
}

#[test]
fn a_reader_that_is_rebuilt_or_not_run_here_is_not_waited_for() {
    let mut case = Case::new();
    let rebuilt = Rebuilt(250_000);
    assert!(!case.next(Ok([Moves(0), rebuilt, Moves(0)])));
    assert!(!case.next(Ok([Moves(0), rebuilt, Moves(0)])));
    assert_eq!(case.said(), ["rebuilding"]);
    assert!(case.next(Ok([Moves(1_001), rebuilt, Moves(0)])));
    assert!(!case.next(Ok([Moves(0), rebuilt, Moves(0)])));
    case.claimed();
    assert!(case.worst(1_001));
    assert!(case.said().contains(&"wait_rearmed"));

    let mut case = Case::new();
    assert!(!case.next(Ok([Moves(0), Unmounted, Moves(0)])));
    assert!(case.next(Ok([Moves(0), Unmounted, Moves(1_001)])));
    assert!(!case.next(Ok([Moves(0), Unmounted, Moves(0)])));
    let told = case.said();
    assert_eq!(
        told.iter().filter(|told| **told == "not_mounted").count(),
        1
    );
    case.claimed();
    assert!(!case.next(Ok([Unmounted; 3])));
}
