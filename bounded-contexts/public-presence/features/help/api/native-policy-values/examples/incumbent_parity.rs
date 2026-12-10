use chase_sets_public_policy_values::{CACHE_CONTROL, project};
use serde_json::Value;
use std::io::stdin;

fn main() {
    let fixture: Value =
        serde_json::from_reader(stdin().lock()).expect("mounted incumbent fixture");
    let at = fixture["at"].as_str().expect("fixed server time");
    let cases = fixture["cases"].as_array().expect("incumbent cases");
    let mut green = 0;
    let mut refused = 0;
    for case in cases {
        let name = case["name"].as_str().expect("case name");
        let snapshots = case["snapshots"].as_object().expect("owner snapshots");
        match case["status"].as_u64().expect("incumbent status") {
            200 => {
                let response =
                    project(snapshots, at).unwrap_or_else(|error| panic!("{name}: {error:?}"));
                assert_eq!(response, case["body"], "{name}");
                assert_eq!(case["cacheControl"], CACHE_CONTROL, "{name}");
                green += 1;
            }
            500 => {
                assert!(project(snapshots, at).is_err(), "{name}");
                refused += 1;
            }
            _ => panic!("unexpected incumbent status: {name}"),
        }
    }
    assert_eq!((green, refused), (2, 3), "incomplete mounted fixture");
    println!("{green} full mounted response pairs; {refused} whole-response refusals match.");
}
