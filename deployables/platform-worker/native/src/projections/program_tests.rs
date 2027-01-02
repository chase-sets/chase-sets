use super::*;
use crate::worker::tests::{everything, with};
use chase_sets_worker_front::Worker as _;
use std::os::unix::fs::PermissionsExt;

type Texts = BTreeMap<String, String>;

fn read(env: &Texts) -> Result<Program, Vec<String>> {
    Program::read(&|name| env.get(name).cloned(), "/run/worker", &|_| true)
}

/// Every setting there is but the eBay application, with which a job runs that has no native runner.
fn startable(edits: &[(&str, Option<&str>)]) -> Texts {
    let mut env = with(edits);
    env.retain(|name, _| {
        !name.starts_with("EBAY_APPLICATION_CLIENT_") && name != "EBAY_OAUTH_RUNAME"
    });
    env
}

fn program() -> Program {
    read(&startable(&[])).expect("a program")
}

fn objects(lines: &str) -> Vec<Value> {
    let lines = lines.lines().map(serde_json::from_str);
    lines.map(|line| line.expect("JSON")).collect()
}

#[test]
fn a_part_without_a_native_runner_keeps_it_from_starting() {
    let origins = "channels.ebay-card-origins: typescript-only";
    assert_eq!(read(&everything()).err().expect("a refusal"), [origins]);

    let recheck = "channels.listing-recheck: typescript-only";
    let env = startable(&[("CHANNEL_LISTING_RECHECK_ENABLED", Some("true"))]);
    assert_eq!(read(&env).err().expect("a refusal"), [recheck]);

    let groups = everything()["WORKER_NATIVE_PROJECTION_GROUPS"].replace("policy-pricing", "");
    let env = with(&[
        ("WORKER_NATIVE_PROJECTION_GROUPS", Some(&groups)),
        ("CHANNEL_LISTING_RECHECK_ENABLED", Some("true")),
        ("CHANNELS_CREDENTIAL_KEYRING_JSON", Some("a-secret")),
    ]);
    let refused = read(&env).err().expect("a refusal");
    for line in [recheck, "policy-pricing: not-listed", "host: keyring"] {
        assert!(refused.iter().any(|told| told == line), "{refused:?}");
    }
    assert!(!refused.iter().any(|line| line.contains("a-secret")));

    let env = with(&[("EBAY_LISTING_COMPARISON_ENABLED", Some("a-secret"))]);
    let refused = read(&env).err().expect("a refusal");
    assert!(
        matches!(&refused[..], [line] if line.starts_with("settings: EBAY_LISTING_COMPARISON_ENABLED "))
    );
}

#[test]
fn its_host_gets_settings_it_can_read_and_both_schedules() {
    let program = program();
    let config = program.config().expect("the host's settings");
    assert!(config.schedule_control().is_some());
    assert!(config.schedule_contexts().is_some());
    assert!(
        config
            .jobs
            .iter()
            .any(|job| job.job.name() == "retention-sweeps")
    );
}

#[test]
fn its_jobs_are_named_before_the_line_that_starts_them() {
    let program = program();
    let lines = objects(&program.jobs(["first", "second"].into_iter()));
    let start = json!({ "start": { "pollMs": 1000, "leaseTtlMs": 30000, "leaseRenewMs": 10000 } });
    let jobs = [json!({ "job": "first" }), json!({ "job": "second" })];
    assert_eq!(lines, [&jobs[..], &[start]].concat());
}

#[test]
fn it_begins_anew_later_each_time_that_it_did_not_last() {
    let after = |restarts: &str, seconds| {
        let program = read(&startable(&[(RESTARTS, Some(restarts))])).expect("a program");
        let (restarts, pause) = program.pause(Duration::from_secs(seconds));
        (restarts, pause.as_secs())
    };
    let first = program().pause(Duration::ZERO);
    assert_eq!(first, (1, Duration::from_secs(1)));
    for (restarts, then) in [
        ("1", (2, 2)),
        ("5", (6, 32)),
        ("6", (7, 60)),
        ("70", (71, 60)),
    ] {
        assert_eq!(after(restarts, 299), then);
        assert_eq!(after(restarts, 300), (1, 1));
    }
}

#[tokio::test]
async fn it_begins_anew_only_when_that_is_due_and_with_its_own_name() {
    let (program, asks) = (program(), watch::Sender::new(false));
    let asked = asks.subscribe();
    assert!(program.again(&asked, async || {}).await.is_none());
    assert!(!program.is_due());
    program.again.set(Some(3));
    let again = program.again(&asked, async || {}).await.expect("it is due");
    assert_eq!((again.owner, again.restarts), (program.owner.clone(), 3));
}

/// The pause is over then, but a request may still have been open, or the last lines under way.
#[tokio::test]
async fn it_does_not_begin_anew_when_it_is_asked_to_end_before() {
    let program = program();
    program.again.set(Some(1));
    let asks = watch::Sender::new(false);
    let last = async || {
        asks.send_replace(true);
    };
    let asked = asks.subscribe();
    assert!(program.again(&asked, last).await.is_none());
    let never = async || panic!("there is nothing left to wait for");
    assert!(program.again(&asked, never).await.is_none());
    assert!(program.is_due());
}

#[tokio::test]
async fn work_that_ends_in_any_way_ends_the_rest() {
    for done in [Ok(()), Err(())] {
        let stop = watch::Sender::new(false);
        assert_eq!(until_over(&stop, async { done }).await, done);
        assert!(*stop.borrow());
    }
}

#[tokio::test(start_paused = true)]
async fn a_schedule_that_says_nothing_ends_it() {
    let began = Instant::now();
    let spoke = [(); 2].map(|()| Cell::new(Some(began)));
    let speaks = async {
        for _ in 0..10 {
            sleep(Duration::from_secs(30)).await;
            spoke[0].set(Some(Instant::now()));
            // The other one goes silent after a while.
            if began.elapsed() <= Duration::from_secs(90) {
                spoke[1].set(Some(Instant::now()));
            }
        }
    };
    tokio::join!(speaks, async {
        silence(&spoke).await;
        assert_eq!(began.elapsed().as_secs(), 90 + 120);
    });
    // Nor does one that has ended keep it from going on.
    spoke.iter().for_each(|spoke| spoke.set(None));
    let hour = Duration::from_secs(3_600);
    assert!(tokio::time::timeout(hour, silence(&spoke)).await.is_err());
}

#[test]
fn an_operation_is_claimed_for_four_leases() {
    let limits = program().limits();
    assert_eq!(limits.claim, Duration::from_secs(120));
    assert_eq!(limits.renew, Duration::from_secs(10));
    assert!(limits.attempts >= 1 && limits.first_wait <= limits.longest_wait);
}

/// Nothing is known of its databases until the schedule has looked at each.
#[test]
fn it_is_ready_by_what_its_schedule_says() {
    let program = program();
    assert!(program.unverified().is_none());
    let refused = r#"{"event":"refused","contexts":["catalog"],"misconfigured":["catalog"]}"#;
    for line in ["started", refused, r#"{"event":"looked"}"#] {
        program.hear_group(line);
    }
    let unverified = program.unverified().expect("it has looked");
    assert_eq!(unverified.contexts, ["catalog"]);
    assert_eq!(unverified.misconfigured, ["catalog"]);
    program.hear_group(r#"{"event":"refused","contexts":[],"misconfigured":[]}"#);
    assert!(program.unverified().expect("the same").contexts.is_empty());
    // A line that it does not know changes nothing.
    program.hear_group("busy");
    assert!(program.unverified().is_some());
}

#[test]
fn it_shows_itself_as_the_typescript_worker_does() {
    let program = program();
    let status = program.status();
    assert_eq!(status["workerKind"], KIND);
    assert_eq!(status["runtime"], "native");
    assert_eq!(status["nativeProjectionGroups"]["hold"]["mode"], "native");
    assert_eq!(status["nativeJobs"]["retention-sweeps"]["mode"], "native");
    assert_eq!(status["nativeScheduler"]["turning"], json!([]));
    assert_eq!(status["nativeProjectionRecovery"]["status"], "healthy");
    let beat = program.heartbeat();
    assert_eq!(beat["runtimeProfile"], status["runtimeProfile"]);
    let consumed = beat["consumedEventTypes"].as_array().expect("a list");
    assert!(!consumed.is_empty());
}

/// A release waits for these (scripts/native-only-groups-check.mjs).
#[test]
fn its_status_confirms_each_group_that_its_host_has_served() {
    let program = program();
    let confirmed = || {
        let status = program.status();
        let of = |group: &Value| group["confirmed"].as_bool().expect("whether it is");
        [
            of(&status["discoveryCategoryHost"]),
            of(&status["discoverySearchHost"]),
            of(&status["nativeProjectionGroups"]["hold"]),
        ]
    };
    assert_eq!(confirmed(), [false; 3]);
    let serves = |group: &str| {
        let ran = json!({ "event": "ran", "group": group, "outcome": "applied", "runMs": 1, "processed": 0 });
        program.hear_group(&ran.to_string());
    };
    serves("category");
    assert_eq!(confirmed(), [true, false, false]);
    serves("search");
    serves("hold");
    assert_eq!(confirmed(), [true; 3]);
    // By what the host calls them.
    let all = known::groups().filter_map(|line| line["group"].as_str());
    let all: std::collections::BTreeSet<&str> = all.collect();
    for name in ["category", "search", "hold"] {
        assert!(all.contains(name), "{name}");
    }
}

#[test]
fn it_names_itself_as_the_typescript_worker_does() {
    for (number, text) in [
        (0, "0"),
        (35, "z"),
        (36, "10"),
        (1_767_225_600_000, "mjuohs00"),
    ] {
        assert_eq!(base36(number), text);
    }
    let name = named();
    let start = format!("{KIND}-{}-", std::process::id());
    assert!(
        name.strip_prefix(&start)
            .is_some_and(|time| time.len() == 8),
        "{name}"
    );
}

#[test]
fn only_its_own_user_can_open_its_sockets() {
    let sockets = Sockets::new().expect("a directory");
    let path = sockets.path().to_owned();
    let mode = fs::metadata(&path).expect("its mode").permissions().mode();
    assert_eq!(mode & 0o777, 0o700);
    drop(sockets);
    assert!(!path.exists());
}
