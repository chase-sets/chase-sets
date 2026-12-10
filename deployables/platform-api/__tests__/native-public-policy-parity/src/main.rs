//! Disposable in-process parity: the only substituted boundary is ordered owner SQL rows.

use chase_sets_commercial_terms_public_fee_windows as commercial;
use chase_sets_native_fresh_policy_window::{ActivePolicyRow, FreshWindow, WindowError};
use chase_sets_platform_public_rate_limit_window as rate;
use chase_sets_platform_support_deadline_window as support;
use chase_sets_public_policy_values::{
    CommercialTermsPolicy, FreshPolicyWindow, OwnedPolicyWindows, OwnerReadError,
    PlatformOperationsPolicy, SettlementPolicy, app,
};
use chase_sets_settlement_clearance_window as clearance;
use chase_sets_settlement_payout_policy_windows as payout;
use corten::http::{Body, Request, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{BufRead, Write};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tower::ServiceExt;

struct Rows {
    owner: &'static str,
    statement: Arc<str>,
    home: Arc<Value>,
    state: Mutex<(Value, BTreeMap<&'static str, usize>)>,
    pipe: bool,
}

impl Rows {
    fn new(owner: &'static str, statement: &Arc<str>, home: &Arc<Value>, pipe: bool) -> Self {
        Self {
            owner,
            statement: statement.clone(),
            home: home.clone(),
            state: Mutex::default(),
            pipe,
        }
    }

    fn reset(&self, rows: &Value) {
        *self.state.lock().unwrap() = (rows.clone(), BTreeMap::new());
    }

    fn reads(&self) -> BTreeMap<&'static str, usize> {
        self.state.lock().unwrap().1.clone()
    }

    fn select(&self, sql: &str, key: &'static str) -> Result<Vec<ActivePolicyRow<Value>>, ()> {
        assert_eq!(self.home[key], self.owner, "owner for {key}");
        if self.pipe {
            // The test parent independently binds owner, statement bytes and key.
            send(&json!({"kind":"query", "owner":self.owner, "sql":sql, "params":[key]}));
            return decode_rows(receive().get("rows").expect("missing pipe rows"));
        }
        assert!(
            sql.split_whitespace().eq(self.statement.split_whitespace()),
            "statement for {key}"
        );
        let mut state = self.state.lock().unwrap();
        let index = state.1.entry(key).or_default();
        let next = *index;
        *index += 1;
        let reply = state.0[key]
            .get(next)
            .unwrap_or_else(|| panic!("unexpected read {next} for {key}"));
        decode_rows(reply)
    }
}

fn decode_rows(reply: &Value) -> Result<Vec<ActivePolicyRow<Value>>, ()> {
    if reply.is_null() {
        return Err(());
    }
    Ok(reply
        .as_array()
        .unwrap()
        .iter()
        .map(|row| ActivePolicyRow {
            value: row.get("value").unwrap().clone(),
            effective_from: row["effective_from"].as_str().unwrap().into(),
            effective_until: row["effective_until"].as_str().map(str::to_owned),
        })
        .collect())
}

fn receive() -> Value {
    let mut line = String::new();
    assert_ne!(
        std::io::stdin().lock().read_line(&mut line).unwrap(),
        0,
        "pipe closed early"
    );
    serde_json::from_str(&line).expect("invalid pipe input")
}

fn send(message: &Value) {
    let mut stdout = std::io::stdout().lock();
    writeln!(stdout, "{message}").unwrap();
    stdout.flush().unwrap();
}

struct Commercial(Rows);
struct Settlement(Rows);
struct Operations(Rows);

impl commercial::CommercialTermsFeeDocuments for Commercial {
    type Error = ();
    async fn select(
        &self,
        read: commercial::FeePolicyRead,
    ) -> Result<Vec<ActivePolicyRow<Value>>, ()> {
        self.0.select(read.statement(), read.policy_key())
    }
}

impl clearance::SettlementClearanceDocuments for Settlement {
    type Error = ();
    async fn select(
        &self,
        read: clearance::ClearanceDocumentsRead,
    ) -> Result<Vec<ActivePolicyRow<Value>>, ()> {
        self.0.select(read.sql(), read.policy_key())
    }
}

impl payout::SettlementPayoutDocuments for Settlement {
    type Error = ();
    async fn select(
        &self,
        read: payout::PayoutPolicyRead,
    ) -> Result<Vec<ActivePolicyRow<Value>>, ()> {
        self.0.select(read.statement(), read.policy_key())
    }
}

impl rate::RateLimitPolicyDocuments for Operations {
    type Error = ();
    async fn select(
        &self,
        read: rate::RateLimitPolicyRead,
    ) -> Result<Vec<ActivePolicyRow<Value>>, ()> {
        self.0.select(read.statement(), read.policy_key())
    }
}

impl support::SupportDeadlineDocuments for Operations {
    type Error = ();
    async fn select(
        &self,
        read: support::SupportDeadlineRead,
    ) -> Result<Vec<ActivePolicyRow<Value>>, ()> {
        self.0.select(read.statement(), read.policy_key())
    }
}

fn snapshot<T, E: std::fmt::Display>(
    read: Result<FreshWindow<T>, WindowError<(), E>>,
    value: impl Fn(T) -> Value,
    internal: impl Fn(&E) -> bool,
) -> Result<FreshPolicyWindow, OwnerReadError> {
    let FreshWindow {
        resolved_at,
        current,
        upcoming,
    } = read.map_err(|error| match error {
        WindowError::CurrentDecode(error) | WindowError::UpcomingDecode(error)
            if !internal(&error) =>
        {
            OwnerReadError::ValidationFailed(error.to_string())
        }
        _ => OwnerReadError::Unavailable,
    })?;
    let upcoming: Vec<_> = upcoming
        .into_iter()
        .map(|entry| {
            json!({
                "value": value(entry.value), "effectiveFrom": entry.effective_from,
                "effectiveUntil": entry.effective_until,
            })
        })
        .collect();
    Ok(FreshPolicyWindow {
        resolved_at,
        snapshot: json!({
            "current": {"value": value(current.value), "effectiveFrom": current.effective_from},
            "upcoming": upcoming,
        }),
    })
}

impl OwnedPolicyWindows<CommercialTermsPolicy> for Commercial {
    async fn fresh_window(
        &self,
        policy: CommercialTermsPolicy,
        at: &str,
    ) -> Result<FreshPolicyWindow, OwnerReadError> {
        let policy = match policy {
            CommercialTermsPolicy::MarketplaceSalesFee => commercial::Policy::Marketplace,
            CommercialTermsPolicy::CheckoutProcessingFee => commercial::Policy::Checkout,
        };
        snapshot(
            commercial::read(self, policy, at).await,
            |value| value,
            |error| matches!(error, commercial::DecodeError::Coercion),
        )
    }
}

impl OwnedPolicyWindows<SettlementPolicy> for Settlement {
    async fn fresh_window(
        &self,
        policy: SettlementPolicy,
        at: &str,
    ) -> Result<FreshPolicyWindow, OwnerReadError> {
        let policy = match policy {
            SettlementPolicy::PayoutBounds => payout::Policy::Bounds,
            SettlementPolicy::PayoutFee => payout::Policy::Fee,
            SettlementPolicy::Clearance => {
                return snapshot(
                    clearance::read_public_clearance_window(self, at).await,
                    |value| {
                        json!({
                            "baseClearanceDays": value.base_clearance_days,
                            "extendedClearanceDays": value.extended_clearance_days,
                            "highValueThresholdAmount": value.high_value_threshold_amount,
                        })
                    },
                    |error| matches!(error, clearance::DecodeError::Coercion),
                );
            }
        };
        snapshot(
            payout::read(self, policy, at).await,
            |value| value,
            |error| matches!(error, payout::DecodeError::Coercion),
        )
    }
}

impl OwnedPolicyWindows<PlatformOperationsPolicy> for Operations {
    async fn fresh_window(
        &self,
        policy: PlatformOperationsPolicy,
        at: &str,
    ) -> Result<FreshPolicyWindow, OwnerReadError> {
        match policy {
            PlatformOperationsPolicy::RateLimits => snapshot(
                rate::read(self, at).await,
                |value| value,
                |error| matches!(error, rate::DecodeError::Coercion),
            ),
            PlatformOperationsPolicy::SupportDeadlines => {
                snapshot(support::read(self, at).await, Value::Object, |error| {
                    matches!(error, support::DecodeError::Coercion)
                })
            }
        }
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let pipe = args == ["--pipe"];
    assert!(pipe || args.is_empty(), "unexpected arguments");
    let fixture: Value = if pipe {
        receive()
    } else {
        serde_json::from_reader(std::io::stdin().lock()).expect("incumbent HTTP fixture")
    };
    let at = fixture["at"].as_str().unwrap().to_owned();
    let home = Arc::new(fixture["home"].clone());
    let statement: Arc<str> = if pipe {
        "".into()
    } else {
        fixture["statement"].as_str().unwrap().into()
    };
    let commercial = Arc::new(Commercial(Rows::new("commercial", &statement, &home, pipe)));
    let settlement = Arc::new(Settlement(Rows::new("settlement", &statement, &home, pipe)));
    let operations = Arc::new(Operations(Rows::new("operations", &statement, &home, pipe)));
    let owners = [&commercial.0, &settlement.0, &operations.0];
    let calls = Arc::new(AtomicUsize::new(0));
    let clock = {
        let calls = calls.clone();
        move || {
            calls.fetch_add(1, Ordering::Relaxed);
            at.clone()
        }
    };
    let router = app(
        commercial.clone(),
        settlement.clone(),
        operations.clone(),
        clock,
    )
    .router();

    if pipe {
        let method = fixture["method"].as_str().unwrap();
        assert!(matches!(method, "GET" | "HEAD"));
        let request = Request::builder()
            .method(method)
            .uri(fixture["path"].as_str().unwrap())
            .body(Body::empty())
            .unwrap();
        let response = router.oneshot(request).await.unwrap();
        let status = response.status().as_u16();
        let content_type = response
            .headers()
            .get(header::CONTENT_TYPE)
            .map(|v| v.to_str().unwrap().to_owned());
        let cache_control = response
            .headers()
            .get(header::CACHE_CONTROL)
            .map(|v| v.to_str().unwrap().to_owned());
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let body = if method == "HEAD" {
            assert!(body.is_empty());
            Value::Null
        } else {
            serde_json::from_slice(&body).unwrap()
        };
        assert_eq!(calls.load(Ordering::Relaxed), 1, "server clock");
        send(
            &json!({"kind":"result", "status":status, "contentType":content_type, "cacheControl":cache_control, "body":body}),
        );
        return;
    }

    let mut statuses = BTreeMap::new();
    for case in fixture["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let status = case["status"].as_u64().unwrap();
        for method in ["GET", "HEAD"] {
            for owner in owners {
                owner.reset(&case["rows"]);
            }
            let sampled = calls.load(Ordering::Relaxed);
            let request = Request::builder()
                .method(method)
                .uri(fixture["path"].as_str().unwrap())
                .body(Body::empty())
                .unwrap();
            let response = router.clone().oneshot(request).await.unwrap();
            assert_eq!(
                u64::from(response.status().as_u16()),
                status,
                "{method} {name}"
            );
            let cache = if status == 200 {
                case["cacheControl"].as_str()
            } else {
                // Corten adds a strict cache default where Hono omits the header.
                assert!(case["cacheControl"].is_null());
                Some("private, no-cache")
            };
            for (header, expected) in [
                (header::CONTENT_TYPE, case["contentType"].as_str()),
                (header::CACHE_CONTROL, cache),
            ] {
                assert_eq!(
                    response
                        .headers()
                        .get(&header)
                        .map(|value| value.to_str().unwrap()),
                    expected,
                    "{method} {name} {header}"
                );
            }
            let body = response.into_body().collect().await.unwrap().to_bytes();
            if method == "GET" {
                assert_eq!(
                    serde_json::from_slice::<Value>(&body).unwrap(),
                    case["body"],
                    "{name}"
                );
            } else {
                assert!(body.is_empty(), "{name}: HEAD emitted a body");
            }
            assert_eq!(
                calls.load(Ordering::Relaxed),
                sampled + 1,
                "{method} {name}: server clock"
            );
            let reads: BTreeMap<_, _> = owners.into_iter().flat_map(Rows::reads).collect();
            if status == 200 {
                assert_eq!(reads.len(), 7, "{method} {name}");
                assert!(
                    reads.values().all(|count| *count == 2),
                    "{method} {name}: {reads:?}"
                );
            } else if let Some(failure_key) = case["failureKey"].as_str() {
                assert_eq!(
                    reads.get(failure_key).copied(),
                    Some(case["failureReads"].as_u64().unwrap() as usize),
                    "{method} {name}"
                );
            }
            *statuses.entry(status).or_insert(0) += 1;
        }
    }
    assert_eq!(statuses, BTreeMap::from([(200, 4), (400, 10), (500, 10)]));
    println!(
        "Mounted Hono/Corten: 12 GET and 12 bodyless HEAD results matched across seven native owner readers."
    );
}
