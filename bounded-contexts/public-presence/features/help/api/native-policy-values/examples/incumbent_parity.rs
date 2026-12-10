use chase_sets_public_policy_values::{
    CACHE_CONTROL, CommercialTermsPolicy, FreshPolicyWindow, OwnedPolicyWindows,
    PlatformOperationsPolicy, SettlementPolicy, WindowUnavailable, read,
};
use serde_json::Value;
use std::{
    future::Future,
    io::stdin,
    pin::pin,
    sync::Mutex,
    task::{Context, Poll, Waker},
};

struct Fixture<'a> {
    snapshots: &'a Value,
    calls: Mutex<Vec<&'static str>>,
    at: &'a str,
}

impl Fixture<'_> {
    fn load(&self, key: &'static str, at: &str) -> Result<FreshPolicyWindow, WindowUnavailable> {
        assert_eq!(self.at, at, "{key}");
        self.calls.lock().unwrap().push(key);
        Ok(FreshPolicyWindow {
            resolved_at: at.into(),
            snapshot: self.snapshots.get(key).ok_or(WindowUnavailable)?.clone(),
        })
    }
}

impl OwnedPolicyWindows<CommercialTermsPolicy> for Fixture<'_> {
    async fn fresh_window(
        &self,
        key: CommercialTermsPolicy,
        at: &str,
    ) -> Result<FreshPolicyWindow, WindowUnavailable> {
        self.load(key.key(), at)
    }
}

impl OwnedPolicyWindows<SettlementPolicy> for Fixture<'_> {
    async fn fresh_window(
        &self,
        key: SettlementPolicy,
        at: &str,
    ) -> Result<FreshPolicyWindow, WindowUnavailable> {
        self.load(key.key(), at)
    }
}

impl OwnedPolicyWindows<PlatformOperationsPolicy> for Fixture<'_> {
    async fn fresh_window(
        &self,
        key: PlatformOperationsPolicy,
        at: &str,
    ) -> Result<FreshPolicyWindow, WindowUnavailable> {
        self.load(key.key(), at)
    }
}

fn main() {
    let fixture: Value =
        serde_json::from_reader(stdin().lock()).expect("mounted incumbent fixture");
    let at = fixture["at"].as_str().expect("fixed server time");
    let cases = fixture["cases"].as_array().expect("incumbent cases");
    let mut green = 0;
    let mut refused = 0;
    for case in cases {
        let name = case["name"].as_str().expect("case name");
        let owners = Fixture {
            snapshots: &case["snapshots"],
            calls: Mutex::default(),
            at,
        };
        let result = match pin!(read(&owners, &owners, &owners, || at.into()))
            .poll(&mut Context::from_waker(Waker::noop()))
        {
            Poll::Ready(result) => result,
            Poll::Pending => panic!("{name}: synthetic owner deferred progress"),
        };
        match case["status"].as_u64().expect("incumbent status") {
            200 => {
                let response = result.unwrap_or_else(|error| panic!("{name}: {error:?}"));
                let mut calls = owners.calls.into_inner().unwrap();
                calls.sort_unstable();
                let snapshots = case["snapshots"].as_object().expect("owner snapshots");
                let mut expected = snapshots.keys().map(String::as_str).collect::<Vec<_>>();
                expected.sort_unstable();
                assert_eq!(calls, expected, "{name}: owner reads");
                assert_eq!(response, case["body"], "{name}");
                assert_eq!(case["cacheControl"], CACHE_CONTROL, "{name}");
                green += 1;
            }
            500 => {
                assert!(result.is_err(), "{name}");
                refused += 1;
            }
            _ => panic!("unexpected incumbent status: {name}"),
        }
    }
    assert_eq!((green, refused), (2, 3), "incomplete mounted fixture");
    println!("{green} full mounted response pairs; {refused} whole-response refusals match.");
}
