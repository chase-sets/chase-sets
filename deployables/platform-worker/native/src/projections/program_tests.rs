use super::*;
use crate::worker::tests::{everything, with};
use chase_sets_worker_front::Worker as _;
use std::os::unix::fs::PermissionsExt;

type Texts = BTreeMap<String, String>;

fn read(env: &Texts) -> Result<Program, Vec<String>> {
    Program::read(&|name| env.get(name).cloned(), "/run/worker", &|_| true)
}

/// A program with every setting there is, also while a part of it has no native runner.
fn program() -> Program {
    let env = everything();
    let get = |name: &str| env.get(name).cloned();
    let settings = Settings::read(&get).expect("settings the worker takes");
    let owner = "worker-1".to_owned();
    let worker = Worker {
        settings: &settings,
        env: &get,
        owner: &owner,
        sockets: "/run/worker",
        has_file: &|_| true,
    };
    let start = worker.start().map_err(check::lines).expect("a start");
    Program::new(settings, owner, start)
}

fn objects(lines: &str) -> Vec<Value> {
    let lines = lines.lines().map(serde_json::from_str);
    lines.map(|line| line.expect("JSON")).collect()
}

#[test]
fn a_part_without_a_native_runner_keeps_it_from_starting() {
    let refused = read(&everything()).err().expect("a refusal");
    let import = "job:catalog.source-observation-integration-jobs.lane-1: typescript-only";
    assert_eq!(refused, [import]);

    let groups = everything()["WORKER_NATIVE_PROJECTION_GROUPS"].replace("policy-pricing", "");
    let env = with(&[
        ("WORKER_NATIVE_PROJECTION_GROUPS", Some(&groups)),
        ("CHANNELS_CREDENTIAL_KEYRING_JSON", Some("a-secret")),
    ]);
    let refused = read(&env).err().expect("a refusal");
    for line in [import, "policy-pricing: not-listed", "host: keyring"] {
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
