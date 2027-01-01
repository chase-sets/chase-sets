//! Which providers the platform is connected to, and how each connection stands: `features/provider-connections`. The
//! Catalog says of its own how they are, and the sellers' channels are read here.

use chase_sets_api_mounts::{
    Acting, Answer, Caller, Failed, Hosted, PLATFORM_ADMIN,
    rows::{self, Bind, unread},
};
use chase_sets_catalog_providers_api::connections::Providers;
use chase_sets_event_store::{Pool, now};
use chase_sets_projection_runner::time::{self, Parsed};
use http::StatusCode;
use serde_json::{Map, Value, json};

const MAY_VIEW: &str = "provider-connections.view";
pub(crate) const SIGNED_OUT: &str = "Sign in to view provider connections.";
pub(crate) const FORBIDDEN: &str =
    "Provider connections are available to authorized platform administrators only.";

/// How many connections of sellers are told.
const MOST: usize = 1_000;
/// `createChannelConnectionsOperatorReadSourceFromReadModel` with `readOperatorHealthSummaries`, all of it at once. The
/// last row says whether there are more.
const CHANNELS: &str = "SELECT connection.connection_id, connection.account_id, connection.provider_key, \
      connection.status, COALESCE(health.state, 'unknown') AS health, health.observed_at \
    FROM channel_connections AS connection \
    LEFT JOIN channel_connection_health AS health ON health.connection_id = connection.connection_id \
    ORDER BY connection.connection_id LIMIT $1";

pub struct Connections {
    catalog: Providers,
    channels: Pool,
}

impl Connections {
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            catalog: Providers::of(hosted),
            channels: hosted.database("channels"),
        }
    }

    /// `GET /provider-connections`
    pub async fn told(
        &self,
        caller: Option<&Caller>,
        acting: Option<&Acting>,
    ) -> Result<Answer, Failed> {
        if let Some(refused) = refusal(caller, acting) {
            return Ok(refused);
        }
        let (catalog, channels) = tokio::join!(self.catalog.rows(), self.channels());
        let Some(catalog) = catalog else {
            return Ok(Answer::relayed());
        };
        let evaluated = now();
        let catalog = section("catalog", catalog.map(|rows| (rows, true)), &evaluated);
        let channels = section("channels", channels, &evaluated);
        Ok(Answer::ok(json!({
            "evaluatedAt": evaluated,
            "catalog": catalog,
            "channels": channels,
        })))
    }

    async fn channels(&self) -> Result<(Vec<Value>, bool), Failed> {
        let most = Bind::Whole(MOST as i64 + 1);
        let mut rows = rows::all(&self.channels, CHANNELS, &[most]).await?;
        let is_complete = rows.len() <= MOST;
        rows.truncate(MOST);
        let rows = rows.iter().map(of_a_seller).collect::<Result<_, _>>()?;
        Ok((rows, is_complete))
    }
}

/// `requireProviderConnectionsActor`
fn refusal(caller: Option<&Caller>, acting: Option<&Acting>) -> Option<Answer> {
    let (Some(caller), Some(acting)) = (caller, acting) else {
        return Some(Answer::text(StatusCode::UNAUTHORIZED, SIGNED_OUT));
    };
    let may = acting.role_key == PLATFORM_ADMIN && caller.may(MAY_VIEW);
    (!may).then(|| Answer::text(StatusCode::FORBIDDEN, FORBIDDEN))
}

fn of_a_seller(row: &Map<String, Value>) -> Result<Value, Failed> {
    let text = |name: &str| row.get(name).filter(|is| is.is_string()).ok_or_else(unread);
    Ok(json!({
        "id": text("connection_id")?,
        "provider": text("provider_key")?,
        "capability": "channel-connection",
        "owner": "channels",
        "accountId": text("account_id")?,
        "status": text("status")?,
        // Nobody looks at a seller's credentials for this.
        "credentialReadiness": "unknown",
        "health": text("health")?,
        "observedAt": row.get("observed_at"),
        "freshness": null,
        "destination": null,
    }))
}

/// `readSection`, with how old each row is. One that cannot be read does not keep the other from being told.
fn section(
    source: &'static str,
    read: Result<(Vec<Value>, bool), Failed>,
    evaluated: &str,
) -> Value {
    let (state, mut rows) = match read {
        Ok((rows, true)) => ("available", rows),
        Ok((rows, false)) => ("partial", rows),
        Err(why) => {
            tracing::warn!(
                r#type = "provider_connections.source_unavailable",
                source,
                error = %why,
                "A source of the provider connections could not be read."
            );
            ("unavailable", Vec::new())
        }
    };
    for row in &mut rows {
        let (state, seconds) = freshness(row, evaluated);
        row["freshnessState"] = state.into();
        row["ageSeconds"] = seconds.map_or(Value::Null, written);
    }
    json!({ "state": state, "rows": rows })
}

/// `providerConnectionFreshness`
fn freshness(row: &Value, evaluated: &str) -> (&'static str, Option<f64>) {
    let seen = row["observedAt"].as_str().and_then(millis);
    let age = millis(evaluated)
        .zip(seen)
        .map(|(now, seen)| (now - seen) as f64 / 1_000.0);
    let Some(age) = age.filter(|age| *age >= 0.0) else {
        return ("unknown", None);
    };
    let Value::Object(limits) = &row["freshness"] else {
        return ("ageOnly", Some(age));
    };
    let is_past = |name: &str| {
        let limit = limits.get(name).and_then(Value::as_f64);
        limit.is_some_and(|limit| age > limit)
    };
    let state = if is_past("unavailableAfterSeconds") {
        "unavailable"
    } else if is_past("staleAfterSeconds") {
        "stale"
    } else if is_past("freshWithinSeconds") {
        "aging"
    } else {
        "fresh"
    };
    (state, Some(age))
}

/// `timestampMillis`: a date, a `T`, a time with its seconds, and `Z` or an offset with a colon.
fn millis(text: &str) -> Option<i64> {
    let is_written_so = text.as_bytes().get(10) == Some(&b'T') && !text.ends_with('z');
    match time::parse(text) {
        Parsed::Ms(at) if is_written_so => Some(at),
        _ => None,
    }
}

/// Node writes a whole number without a point.
fn written(seconds: f64) -> Value {
    rows::whole(seconds).map_or_else(|| seconds.into(), Into::into)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = "2027-01-05T10:00:00.000Z";

    fn aged(observed: &str, limits: Value) -> (&'static str, Option<f64>) {
        freshness(&json!({ "observedAt": observed, "freshness": limits }), NOW)
    }

    #[test]
    fn a_row_is_as_fresh_as_its_limits_say() {
        let limits = json!({
            "freshWithinSeconds": 15,
            "staleAfterSeconds": 60,
            "unavailableAfterSeconds": 300,
        });
        for (observed, state, age) in [
            ("2027-01-05T10:00:00.000Z", "fresh", 0.0),
            ("2027-01-05T09:59:45Z", "fresh", 15.0),
            ("2027-01-05T09:59:44.999Z", "aging", 15.001),
            ("2027-01-05T09:59:00.000Z", "aging", 60.0),
            ("2027-01-05T09:58:59.9999Z", "stale", 60.001),
            ("2027-01-05T11:55:00+02:00", "stale", 300.0),
            ("2027-01-05T09:54:59.999Z", "unavailable", 300.001),
        ] {
            assert_eq!(
                aged(observed, limits.clone()),
                (state, Some(age)),
                "{observed}"
            );
            assert_eq!(
                aged(observed, Value::Null),
                ("ageOnly", Some(age)),
                "{observed}"
            );
        }
    }

    #[test]
    fn a_time_that_is_none_or_still_to_come_has_no_age() {
        for observed in [
            "",
            "2027-01-05T10:00:00.001Z",
            "2027-02-30T10:00:00Z",
            "2026-13-01T10:00:00Z",
            "2026-01-01",
            "2026-01-01 10:00:00Z",
            "2026-01-01T10:00Z",
            "2026-01-01t10:00:00Z",
            "2026-01-01T10:00:00z",
            "2026-01-01T10:00:00",
            "2026-01-01T10:00:00+0200",
            "yesterday",
        ] {
            assert_eq!(aged(observed, Value::Null), ("unknown", None), "{observed}");
        }
        assert_eq!(
            freshness(&json!({ "observedAt": null }), NOW),
            ("unknown", None)
        );
    }

    #[test]
    fn a_source_that_cannot_be_read_has_no_rows() {
        let told = section("channels", Err(Failed("gone".into())), NOW);
        assert_eq!(told, json!({ "state": "unavailable", "rows": [] }));
        let row = json!({ "observedAt": "2027-01-05T09:59:58.000Z", "freshness": null });
        let told = section("channels", Ok((vec![row], false)), NOW);
        let row = r#"{"observedAt":"2027-01-05T09:59:58.000Z","freshness":null,"freshnessState":"ageOnly","ageSeconds":2}"#;
        assert_eq!(
            told.to_string(),
            format!(r#"{{"state":"partial","rows":[{row}]}}"#)
        );
    }

    #[test]
    fn only_a_platform_administrator_who_may_see_them_is_told() {
        let caller = |permissions: &[&'static str]| Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: permissions.to_vec(),
        };
        let role = |role: &str| Acting {
            membership_id: "mem_1".into(),
            role_key: role.into(),
            session_id: None,
            withheld: Vec::new(),
            grant_id: None,
            signed_in_at: None,
            scopes: None,
        };
        let refused = |caller: Option<Caller>, acting: Option<Acting>| {
            refusal(caller.as_ref(), acting.as_ref()).map(|answer| answer.status.as_u16())
        };
        assert_eq!(refused(None, None), Some(401));
        let may = || Some(caller(&[MAY_VIEW]));
        assert_eq!(refused(may(), Some(role("owner"))), Some(403));
        let other = Some(caller(&["catalog.view"]));
        assert_eq!(refused(other, Some(role(PLATFORM_ADMIN))), Some(403));
        assert_eq!(refused(may(), Some(role(PLATFORM_ADMIN))), None);
    }
}
