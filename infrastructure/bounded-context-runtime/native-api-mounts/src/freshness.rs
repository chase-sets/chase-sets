//! The wait a read makes for the write its caller has just made: `attachReadConsistencyMiddleware`
//! over plain projections, whose checkpoints are the whole answer.
//!
//! A receipt is only a hint about timing. It names positions, never data, and one that is malformed,
//! too old or from the future is no receipt, so the read answers with what is there.

use crate::{Answer, Failed, Mount, Rule, coerce};
use chase_sets_event_store::{Pool, Type};
use http::{HeaderMap, Method, StatusCode};
use serde_json::{Value, json};
use std::{
    cmp::Ordering,
    collections::HashMap,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub const READ_AFTER_WRITE: &str = "chase-sets-read-after-write";

/// `DEFAULT_FRESH_WRITE_MAX_AGE_MS` and its companion for a clock that runs ahead.
const OLDEST_MS: f64 = 30_000.0;
const AHEAD_MS: f64 = 5_000.0;

/// Where each checkpoint is. One with no recovery marker, or a lower one, was lost with the
/// unlogged table it describes, so it counts as nothing applied.
const STATUS: &str = "SELECT wanted.key, \
    CASE WHEN checkpoint.last_global_position = 0 OR recovery.last_global_position >= checkpoint.last_global_position \
        THEN checkpoint.last_global_position ELSE 0 END, \
    EXISTS (SELECT 1 FROM event_projection_blocked_streams WHERE projection_key = wanted.key AND state IN ('blocked', 'retrying')) \
        OR EXISTS (SELECT 1 FROM event_projection_poison_events WHERE projection_key = wanted.key AND state IN ('blocked', 'retrying')) \
    FROM unnest($1::text[]) AS wanted (key) \
    LEFT JOIN event_subscription_checkpoints AS checkpoint ON checkpoint.checkpoint_key = wanted.key \
    LEFT JOIN event_projection_recovery_markers AS recovery ON recovery.projection_kind = 'subscription' AND recovery.projection_key = wanted.key";

/// One source a projection reads, and the key of its checkpoint.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Subscription {
    pub source: &'static str,
    pub checkpoint: &'static str,
}

/// A projection, or a reaction as far as its own checkpoint. Waits::On must not name a reaction:
/// TypeScript then also waits for what other projections make of the events it appended.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Projection {
    /// `targetContextName`
    pub context: &'static str,
    pub name: &'static str,
    pub subscriptions: &'static [Subscription],
}

/// What a read waits for when its caller names a write to read after.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Waits {
    /// Nothing: a write, or a read of streams rather than projections.
    None,
    /// `exact-dependency`: these projections of the mount.
    On(&'static [&'static str]),
    /// `target-context`: every projection of the mount.
    All,
}

/// `READ_CONSISTENCY_TIMEOUT_MS` and `READ_CONSISTENCY_POLL_INTERVAL_MS`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Patience {
    pub timeout: Duration,
    pub poll: Duration,
}

/// Why a read did not go on.
#[derive(Clone, Debug, PartialEq)]
pub enum Unfresh {
    /// Not in time. The caller is told what is behind and may ask again.
    Behind(Answer),
    Failed(Failed),
}

#[derive(Debug, Eq, PartialEq)]
struct Source {
    context: String,
    /// Decimal text without a leading zero.
    position: String,
}

#[derive(Debug)]
struct Status {
    position: String,
    degraded: bool,
}

/// Returns once every projection the rule names has applied what the request's receipt names.
pub async fn wait(
    mount: &Mount,
    rule: &Rule,
    headers: &HeaderMap,
    db: &Pool,
    patience: Patience,
) -> Result<(), Unfresh> {
    if rule.method != Method::GET || rule.waits == Waits::None {
        return Ok(());
    }
    let receipt = crate::text_of(headers, READ_AFTER_WRITE);
    let sources = receipt
        .and_then(|text| sources(&text, now_ms()))
        .unwrap_or_default();
    let wanted = wanted(mount, rule.waits, &sources);
    if wanted.is_empty() {
        return Ok(());
    }
    let mut keys: Vec<&str> = wanted.iter().map(|one| one.checkpoint).collect();
    keys.sort_unstable();
    keys.dedup();
    let started = Instant::now();
    loop {
        let statuses = read(db, &keys).await.map_err(Unfresh::Failed)?;
        let pending = pending(&wanted, &statuses);
        if pending.is_empty() {
            return Ok(());
        }
        let left = patience.timeout.saturating_sub(started.elapsed());
        if left.is_zero() {
            return Err(Unfresh::Behind(behind(mount, rule.waits, pending)));
        }
        tokio::time::sleep(patience.poll.min(left)).await;
    }
}

struct Wanted<'a> {
    projection: &'static Projection,
    checkpoint: &'static str,
    source: &'a Source,
}

/// In the order the TypeScript API reports them: by projection, then as the receipt lists them.
fn wanted<'a>(mount: &Mount, waits: Waits, sources: &'a [Source]) -> Vec<Wanted<'a>> {
    let counts = |projection: &Projection| match waits {
        Waits::None => false,
        Waits::On(names) => names.contains(&projection.name),
        Waits::All => true,
    };
    let mut wanted = Vec::new();
    for projection in mount.projections.iter().filter(|one| counts(one)) {
        for source in sources {
            for subscription in projection.subscriptions {
                if subscription.source == source.context {
                    wanted.push(Wanted {
                        projection,
                        checkpoint: subscription.checkpoint,
                        source,
                    });
                }
            }
        }
    }
    wanted
}

async fn read(db: &Pool, keys: &[&str]) -> Result<HashMap<String, Status>, Failed> {
    let mut db = db.session().await?;
    let rows = db.query(STATUS, &[(&keys, Type::TEXT_ARRAY)]).await?;
    rows.iter()
        .map(|row| {
            let position: i64 = row.try_get(1).ok()?;
            let status = Status {
                position: position.to_string(),
                degraded: row.try_get(2).ok()?,
            };
            Some((row.try_get(0).ok()?, status))
        })
        .collect::<Option<_>>()
        .ok_or_else(|| Failed("a projection checkpoint is unreadable".into()))
}

fn pending(wanted: &[Wanted<'_>], statuses: &HashMap<String, Status>) -> Vec<Value> {
    let behind = wanted.iter().filter_map(|one| {
        let status = statuses.get(one.checkpoint);
        let applied = status.map_or("0", |status| &status.position);
        if compare(applied, &one.source.position) != Ordering::Less {
            return None;
        }
        let degraded = status.is_some_and(|status| status.degraded);
        Some(json!({
            "targetContextName": one.projection.context,
            "projectionName": one.projection.name,
            "sourceContextName": one.source.context,
            "requiredGlobalPosition": one.source.position,
            "lastGlobalPosition": applied,
            "state": if degraded { "degraded" } else { "behind" },
            "lastError": null,
        }))
    });
    behind.collect()
}

fn behind(mount: &Mount, waits: Waits, pending: Vec<Value>) -> Answer {
    let (mode, dependencies) = match waits {
        Waits::On(names) => {
            let named = |name: &&str| {
                let of = mount.projections.iter().find(|one| one.name == *name)?;
                Some(json!({ "targetContextName": of.context, "projectionName": name }))
            };
            ("exact-dependency", names.iter().filter_map(named).collect())
        }
        Waits::None | Waits::All => ("target-context", Vec::new()),
    };
    let body = json!({ "error": {
        "code": "projection_freshness_timeout",
        "message": "Projection read model did not catch up to the requested write receipt before the freshness timeout.",
        "pending": pending,
        "waitMode": mode,
        "dependencies": dependencies,
    }});
    Answer::new(StatusCode::SERVICE_UNAVAILABLE, body)
}

/// `decodeFreshWriteReceipt`, and of the receipt only what a wait needs.
fn sources(text: &str, now: f64) -> Option<Vec<Source>> {
    let receipt = coerce::parse(coerce::decode_uri_component(text)?.as_bytes())?;
    let receipt = receipt.as_object()?;
    let observed = coerce::number(receipt.get("observedAtMs")?)?;
    let age = now - observed;
    if !observed.is_finite() || !(-AHEAD_MS..=OLDEST_MS).contains(&age) {
        return None;
    }
    if let Some(position) = receipt.get("commitPosition") {
        decimal(position)?;
    }
    receipt
        .get("sources")?
        .as_array()?
        .iter()
        .map(source)
        .collect()
}

fn source(value: &Value) -> Option<Source> {
    let context = value.get("sourceContextName")?.as_str()?;
    let events = value.get("eventIds")?.as_array()?;
    let named = |event: &Value| event.as_str().is_some_and(|id| !id.is_empty());
    (!context.is_empty() && events.iter().all(named)).then_some(Source {
        context: context.to_owned(),
        position: decimal(value.get("maxGlobalPosition")?)?.to_owned(),
    })
}

/// `/^(0|[1-9]\d*)$/`
fn decimal(value: &Value) -> Option<&str> {
    let text = value.as_str()?;
    let digits = !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    (digits && (text == "0" || !text.starts_with('0'))).then_some(text)
}

/// Two decimal texts of any length, as `BigInt` compares them.
fn compare(left: &str, right: &str) -> Ordering {
    left.len().cmp(&right.len()).then_with(|| left.cmp(right))
}

fn now_ms() -> f64 {
    let since = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    since.as_millis() as f64
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Access, Refusals};

    const MOUNT: Mount = Mount {
        name: "lists",
        rules: &[],
        relayed: &[],
        projections: &[
            Projection {
                context: "lists",
                name: "lists-page",
                subscriptions: &[
                    Subscription {
                        source: "lists",
                        checkpoint: "lists-page:lists:v1",
                    },
                    Subscription {
                        source: "pricing",
                        checkpoint: "lists-page:pricing:v1",
                    },
                ],
            },
            Projection {
                context: "lists",
                name: "lists-names",
                subscriptions: &[Subscription {
                    source: "lists",
                    checkpoint: "lists-names:lists:v1",
                }],
            },
        ],
    };

    fn receipt(observed: &str, rest: &str) -> String {
        format!(r#"{{"observedAtMs":{observed}{rest}}}"#).replace('"', "%22")
    }

    const ONE: &str = r#","sources":[{"sourceContextName":"lists","maxGlobalPosition":"12","eventIds":["evt_1"]}]"#;

    #[test]
    fn a_receipt_counts_while_it_is_recent_and_whole() {
        let one = || {
            Some(vec![Source {
                context: "lists".into(),
                position: "12".into(),
            }])
        };
        for (observed, given) in [
            ("100000", one()),
            ("70000", one()),
            ("69999", None),
            ("105000", one()),
            ("105001", None),
            (r#""100000""#, one()),
            ("null", None),
            ("{}", None),
        ] {
            assert_eq!(
                sources(&receipt(observed, ONE), 100_000.0),
                given,
                "{observed}"
            );
        }
        for rest in [
            "",
            r#","sources":null"#,
            r#","sources":[{"sourceContextName":"","maxGlobalPosition":"12","eventIds":[]}]"#,
            r#","sources":[{"sourceContextName":"lists","maxGlobalPosition":"012","eventIds":[]}]"#,
            r#","sources":[{"sourceContextName":"lists","maxGlobalPosition":12,"eventIds":[]}]"#,
            r#","sources":[{"sourceContextName":"lists","maxGlobalPosition":"12","eventIds":[""]}]"#,
            r#","sources":[{"sourceContextName":"lists","maxGlobalPosition":"12"}]"#,
            r#","commitPosition":7,"sources":[]"#,
        ] {
            assert_eq!(sources(&receipt("100000", rest), 100_000.0), None, "{rest}");
        }
        for text in ["", "%", "%ff", "not json", "[]", "null", "7"] {
            assert_eq!(sources(text, 100_000.0), None, "{text}");
        }
    }

    #[test]
    fn positions_are_compared_as_numbers_of_any_length() {
        for (left, right, order) in [
            ("9", "10", Ordering::Less),
            ("10", "9", Ordering::Greater),
            ("12", "12", Ordering::Equal),
            (
                "99999999999999999999",
                "100000000000000000000",
                Ordering::Less,
            ),
        ] {
            assert_eq!(compare(left, right), order, "{left} {right}");
        }
    }

    fn names(waits: Waits, sources: &[Source]) -> Vec<&'static str> {
        wanted(&MOUNT, waits, sources)
            .iter()
            .map(|one| one.checkpoint)
            .collect()
    }

    #[test]
    fn a_read_waits_for_its_own_projections_and_the_sources_named() {
        let of = |context: &str| Source {
            context: context.into(),
            position: "5".into(),
        };
        let both = [of("pricing"), of("lists")];
        assert_eq!(
            names(Waits::All, &both),
            [
                "lists-page:pricing:v1",
                "lists-page:lists:v1",
                "lists-names:lists:v1"
            ]
        );
        assert_eq!(
            names(Waits::On(&["lists-names"]), &both),
            ["lists-names:lists:v1"]
        );
        assert_eq!(names(Waits::All, &[of("ordering")]), [""; 0]);
        assert_eq!(names(Waits::None, &both), [""; 0]);
    }

    #[test]
    fn a_read_that_gives_up_says_what_is_behind() {
        let sources = [Source {
            context: "lists".into(),
            position: "12".into(),
        }];
        let waits = Waits::On(&["lists-page", "lists-names"]);
        let wanted = wanted(&MOUNT, waits, &sources);
        let at = |position: &str, degraded| Status {
            position: position.into(),
            degraded,
        };
        let mut statuses = HashMap::from([
            ("lists-page:lists:v1".to_owned(), at("11", true)),
            ("lists-names:lists:v1".to_owned(), at("12", false)),
        ]);
        let answer = behind(&MOUNT, waits, pending(&wanted, &statuses));
        assert_eq!(answer.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            answer.body["error"]["pending"],
            json!([{
                "targetContextName": "lists",
                "projectionName": "lists-page",
                "sourceContextName": "lists",
                "requiredGlobalPosition": "12",
                "lastGlobalPosition": "11",
                "state": "degraded",
                "lastError": null,
            }])
        );
        assert_eq!(
            answer.body["error"]["dependencies"],
            json!([
                { "targetContextName": "lists", "projectionName": "lists-page" },
                { "targetContextName": "lists", "projectionName": "lists-names" },
            ])
        );
        statuses.insert("lists-page:lists:v1".into(), at("12", true));
        assert!(pending(&wanted, &statuses).is_empty());
        // A checkpoint that was never written has applied nothing.
        assert_eq!(pending(&wanted, &HashMap::new()).len(), 2);
    }

    /// The pool has no database behind it, so any wait would fail.
    #[tokio::test]
    async fn a_write_or_a_read_without_a_receipt_asks_the_database_nothing() {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::from_secs(1),
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let db = Pool::new("postgresql://nobody@localhost:1/none", limits);
        let patience = Patience {
            timeout: Duration::ZERO,
            poll: Duration::ZERO,
        };
        let rule = |method, waits| Rule {
            method,
            path: "/api/lists",
            access: Access::Open,
            refusals: Refusals::default(),
            waits,
        };
        let now = now_ms().to_string();
        let mut headers = HeaderMap::new();
        let read = rule(Method::GET, Waits::All);
        assert_eq!(wait(&MOUNT, &read, &headers, &db, patience).await, Ok(()));
        headers.insert(READ_AFTER_WRITE, receipt(&now, ONE).parse().unwrap());
        for passes in [
            rule(Method::POST, Waits::All),
            rule(Method::GET, Waits::None),
        ] {
            assert_eq!(wait(&MOUNT, &passes, &headers, &db, patience).await, Ok(()));
        }
        assert!(matches!(
            wait(&MOUNT, &read, &headers, &db, patience).await,
            Err(Unfresh::Failed(_))
        ));
        // A second receipt makes neither one the caller's.
        headers.append(READ_AFTER_WRITE, receipt(&now, ONE).parse().unwrap());
        assert_eq!(wait(&MOUNT, &read, &headers, &db, patience).await, Ok(()));
    }
}
