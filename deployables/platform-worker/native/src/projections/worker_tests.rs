//! `worker_cases.json` holds what the TypeScript worker gives its host, or keeps from it, for each
//! environment. `scripts/native-worker-host.test.mjs` keeps it so.

use super::*;
use crate::tests::{SIGNING, keyring};
use serde_json::{Map, Value};
use std::collections::BTreeSet;

const SOCKETS: &str = "/run/worker";

type Texts = BTreeMap<String, String>;

pub(crate) fn file() -> Value {
    serde_json::from_str(include_str!("../../tests/worker_cases.json")).expect("the cases")
}

fn texts(value: &Value) -> Texts {
    let members = value.as_object().expect("an object").iter();
    members
        .map(|(name, value)| (name.clone(), value.as_str().expect("a text").to_owned()))
        .collect()
}

/// These with the changes a case makes to them; null takes one away.
pub(crate) fn changed(before: &Texts, changes: &Map<String, Value>) -> Texts {
    let mut after = before.clone();
    for (name, value) in changes {
        match value.as_str() {
            Some(value) => after.insert(name.clone(), value.to_owned()),
            None => after.remove(name),
        };
    }
    after
}

fn started(env: &Texts, has_files: bool) -> Result<Start, Vec<Refused>> {
    let get = |name: &str| env.get(name).cloned();
    let settings = Settings::read(&get).expect("settings the worker takes");
    let worker = Worker {
        settings: &settings,
        env: &get,
        owner: "worker-1",
        sockets: SOCKETS,
        has_file: &|_| has_files,
    };
    worker.start()
}

/// The variables of everything there is, with a key of this run.
pub(crate) fn everything() -> Texts {
    let mut env = texts(&file()["everything"]["env"]);
    let key = env.get_mut("CHANNELS_CREDENTIAL_KEYRING_JSON").unwrap();
    assert_eq!(key, "{keyring}");
    *key = keyring();
    env
}

pub(crate) fn with(edits: &[(&str, Option<&str>)]) -> Texts {
    let mut env = everything();
    for (name, value) in edits {
        match value {
            Some(value) => env.insert((*name).to_owned(), (*value).to_owned()),
            None => env.remove(*name),
        };
    }
    env
}

fn refusals(env: &Texts, has_files: bool) -> BTreeSet<(String, String)> {
    let refused = started(env, has_files).err().expect("a refusal");
    let pairs = refused.into_iter();
    pairs.map(|of| (of.part, of.reason.to_owned())).collect()
}

fn pairs(value: &Value) -> BTreeSet<(String, String)> {
    let text = |value: &Value| value.as_str().unwrap().to_owned();
    let pairs = value.as_array().unwrap().iter();
    pairs.map(|pair| (text(&pair[0]), text(&pair[1]))).collect()
}

/// The variables as the cases tell them: the word for a socket and for the key, and none that the host
/// has from the worker as they are.
fn told(given: Given, env: &Texts) -> Texts {
    let key = env.get("CHANNELS_CREDENTIAL_KEYRING_JSON");
    let given = given.into_iter();
    given
        .filter(|(name, value)| env.get(name) != Some(value))
        .map(|(name, value)| {
            let value = match value {
                value if value.starts_with(SOCKETS) => "socket".to_owned(),
                value if Some(&value) == key => "{keyring}".to_owned(),
                value => value,
            };
            (name, value)
        })
        .collect()
}

/// Which variables are not what the case says, with both values.
fn differences(given: &Texts, expected: &Texts) -> Vec<String> {
    let names: BTreeSet<_> = given.keys().chain(expected.keys()).collect();
    names
        .into_iter()
        .filter(|name| given.get(*name) != expected.get(*name))
        .map(|name| format!("{name}: {:?} for {:?}", given.get(name), expected.get(name)))
        .collect()
}

#[test]
fn a_host_is_given_what_the_typescript_worker_gives_it() {
    let file = file();
    let (all, base) = (everything(), texts(&file["everything"]["given"]));
    let start = started(&all, true).expect("everything runs");
    assert_eq!(start.left_out, Vec::<&str>::new());
    assert_eq!(differences(&told(start.given, &all), &base), [""; 0]);

    let mut wrong = Vec::new();
    for case in file["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let env = changed(&all, case["env"].as_object().unwrap());
        match (started(&env, true), case.get("refused")) {
            (Ok(start), None) => {
                let left_out: BTreeSet<_> = start.left_out.into_iter().collect();
                let expected = case["leftOut"].as_array().unwrap().iter();
                if left_out != expected.map(|name| name.as_str().unwrap()).collect() {
                    wrong.push(format!("{name}: leaves out {left_out:?}"));
                }
                let expected = changed(&base, case["given"].as_object().unwrap());
                let differences = differences(&told(start.given, &env), &expected);
                wrong.extend(differences.iter().map(|one| format!("{name}: {one}")));
            }
            (Err(refused), Some(expected)) => {
                let refused = refused.into_iter();
                let refused: BTreeSet<_> =
                    refused.map(|of| (of.part, of.reason.to_owned())).collect();
                let expected = pairs(expected);
                let differ: Vec<_> = refused.symmetric_difference(&expected).collect();
                if !differ.is_empty() {
                    wrong.push(format!("{name}: only one refuses {differ:?}"));
                }
            }
            (Ok(_), Some(expected)) => wrong.push(format!("{name}: starts, for {expected}")),
            (Err(refused), None) => wrong.push(format!("{name}: refuses {refused:?}")),
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// A part the cases leave out would run unread.
#[test]
fn the_cases_hold_every_group_and_job_there_is() {
    let env = everything();
    let listed = |name: &str| env[name].split(',').map(str::to_owned).collect();
    let groups: BTreeSet<String> = listed("WORKER_NATIVE_PROJECTION_GROUPS");
    let jobs: BTreeSet<String> = listed("WORKER_NATIVE_JOBS");
    let names = GROUPS.iter().map(|group| group.name);
    let names = names.chain(MULTI_GROUPS.iter().map(|group| group.name));
    assert_eq!(groups, names.map(str::to_owned).collect());
    assert_eq!(jobs, JOBS.iter().map(|job| job.name().to_owned()).collect());
}

/// The TypeScript worker leaves out a part it does not know. There is nobody to leave it to here, and
/// its name is not repeated: it may be a key that was put into the wrong variable.
#[test]
fn a_list_with_a_part_that_is_not_there_is_refused() {
    let env = with(&[
        ("WORKER_NATIVE_PROJECTION_GROUPS", Some("no-group")),
        ("WORKER_NATIVE_JOBS", Some("no.job")),
    ]);
    let unknown = |name: &str| (name.to_owned(), "unknown".to_owned());
    assert_eq!(
        refusals(&env, true),
        [
            unknown("WORKER_NATIVE_PROJECTION_GROUPS"),
            unknown("WORKER_NATIVE_JOBS")
        ]
        .into()
    );
}

#[test]
fn an_interval_the_host_cannot_hold_is_refused() {
    let name = "CHANNELS_CONNECTOR_LIVENESS_SWEEP_INTERVAL_MS";
    let sweep = "channels.connector-liveness-sweep";
    let longest = with(&[(name, Some("2147483647"))]);
    let given = started(&longest, true).unwrap().given;
    assert_eq!(given[&jobs::variable(sweep, "INTERVAL_MS")], "2147483647");
    assert_eq!(
        refusals(&with(&[(name, Some("2147483648"))]), true),
        [(sweep.to_owned(), "interval".to_owned())].into()
    );
}

#[test]
fn pictures_need_the_program_that_makes_them() {
    let expected = [
        (jobs::PROMOTING, "catalog-pictures"),
        (jobs::PROMOTING_TOO, "catalog-pictures"),
        (jobs::IMPORTING, "catalog-pictures"),
        (jobs::PHOTOGRAPHING, "listing-pictures"),
    ];
    let expected = expected.map(|(part, reason)| (part.to_owned(), reason.to_owned()));
    assert_eq!(refusals(&everything(), false), expected.into());
}

#[test]
fn a_keyring_nobody_can_read_is_refused_without_a_job_that_needs_it() {
    let key = "CHANNELS_CREDENTIAL_KEYRING_JSON";
    let jobs = ("WORKER_NATIVE_JOBS", Some("work-signals.cleanup"));
    assert!(started(&with(&[jobs]), true).is_ok());
    let refused = [("host".to_owned(), "keyring".to_owned())];
    let env = with(&[jobs, (key, Some("not a keyring"))]);
    assert_eq!(refusals(&env, true), BTreeSet::from(refused));
}

#[test]
fn only_a_development_stack_names_a_ca() {
    let refused = [("host".to_owned(), "development-ca".to_owned())];
    let env = with(&[("CHASE_SETS_DEV_POSTGRES_CA", Some("/home/dev/ca.crt"))]);
    assert_eq!(refusals(&env, true), refused.clone().into());
}

/// The TypeScript worker hands such a word on, and then its host does not start.
#[test]
fn a_stop_nobody_can_read_is_refused_for_each_job_that_heeds_it() {
    let env = with(&[("CATALOG_INTEGRATION_CONTROL_PLANE_MODE", Some("a"))]);
    let refused = [jobs::PROMOTING, jobs::PROMOTING_TOO, jobs::IMPORTING];
    let refused = refused.map(|name| (name.to_owned(), "catalog-promotions".to_owned()));
    assert_eq!(refusals(&env, true), refused.into());
    // The lane that imports has some of its own.
    let env = with(&[("CATALOG_INTEGRATION_WORKER_MODE", Some("a"))]);
    let refused = [(jobs::IMPORTING.to_owned(), "catalog-imports".to_owned())];
    assert_eq!(refusals(&env, true), refused.into());
}

#[test]
fn a_second_lane_that_promotes_runs_only_where_the_worker_has_two() {
    let socket = jobs::variable(jobs::PROMOTING_TOO, "SOCKET");
    let hosts_it = |count| {
        let env = with(&[("SOURCE_OBSERVATION_BULK_JOB_LANE_COUNT", count)]);
        started(&env, true).unwrap().given.contains_key(&socket)
    };
    assert!(hosts_it(Some("2")) && hosts_it(Some("3")));
    assert!(!hosts_it(Some("1")) && !hosts_it(Some("1.5")) && !hosts_it(None));
}

/// The lanes of the TypeScript worker count the same claims.
#[test]
fn the_lanes_that_promote_are_told_how_many_records_may_be_claimed() {
    let claims = |value| {
        let env = with(&PROMOTION_CLAIMS.map(|name| (name, value)));
        let given = started(&env, true).unwrap().given;
        jobs::CLAIMS.map(|name| given[name].clone())
    };
    for (value, told) in [
        (Some("2"), "2"),
        (Some("2.9"), "2"),
        (Some("0.5"), "1"),
        (None, "1"),
    ] {
        assert_eq!(claims(value), [told, told], "{value:?}");
    }
}

/// The rest of its settings has to be right for a landing worker to come so far.
#[test]
fn a_landing_worker_has_no_host() {
    let env = with(&[
        ("CHASE_SETS_RUNTIME_PROFILE", Some("landing")),
        ("WORKER_NATIVE_PROJECTION_GROUPS", None),
        ("WORKER_NATIVE_JOBS", None),
    ]);
    let refused = [("host".to_owned(), "profile".to_owned())];
    assert_eq!(refusals(&env, true), refused.into());
}

#[test]
fn a_live_shop_is_given_the_key_that_its_setting_names() {
    let key = format!(
        r#"{{"client_email":"sync@fixture.test","private_key":"-----BEGIN PRIVATE KEY-----\n{SIGNING}\n-----END PRIVATE KEY-----\n"}}"#
    );
    let approval = "GOOGLE_MERCHANT_PRODUCTION_SYNC_APPROVAL_REFERENCE";
    let mut live = vec![
        ("GOOGLE_MERCHANT_DRY_RUN", Some("false")),
        (approval, Some("record-17")),
        ("GOOGLE_KEY", Some(key.as_str())),
    ];
    let given = started(&with(&live), true).unwrap().given;
    assert_eq!(given[jobs::MERCHANT_CREDENTIAL], key);
    assert_eq!(given[jobs::MERCHANT_REACH], "live");
    // A dry run is not given it.
    live[0].1 = Some("true");
    let given = started(&with(&live), true).unwrap().given;
    assert!(!given.contains_key(jobs::MERCHANT_CREDENTIAL));
}
