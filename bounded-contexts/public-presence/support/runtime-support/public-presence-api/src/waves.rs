//! The waves in which the waitlist is let in: `waitlist/domain/wave-policy.ts`, with the resolver and
//! the reads of `platform-policy`.

use chase_sets_api_mounts::{
    Answer, Failed, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_projection_runner::time::{self, Parsed};
use http::StatusCode;
use serde_json::Value;

const POLICY: &str = "public-presence.beta-waves";

const IN_FORCE: &str = "\
SELECT value FROM platform_policy_documents \
WHERE policy_key = $1 AND status = 'active' AND effective_from <= $2::timestamptz \
  AND (effective_until IS NULL OR $2::timestamptz < effective_until) \
ORDER BY effective_from DESC, updated_at DESC, document_id DESC LIMIT 1";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Wave {
    pub number: i64,
    pub invites: i64,
}

/// What holds while no document does.
pub const LAUNCH: [Wave; 3] = [
    Wave {
        number: 1,
        invites: 100,
    },
    Wave {
        number: 2,
        invites: 250,
    },
    Wave {
        number: 3,
        invites: 500,
    },
];

/// Why a value holds no such waves.
#[derive(Debug, PartialEq)]
enum Refusal {
    Told(String),
    /// JavaScript takes the value for no number and no text either.
    Thrown,
}

fn told(message: impl Into<String>) -> Refusal {
    Refusal::Told(message.into())
}

fn number(value: Option<&Value>) -> Result<f64, Refusal> {
    value.map_or(Ok(f64::NAN), |value| {
        coerce::number(value).ok_or(Refusal::Thrown)
    })
}

fn integer(value: Option<&Value>, name: &str, least: i64, most: i64) -> Result<i64, Refusal> {
    let read = number(value)?;
    if read.fract() == 0.0 && (least as f64..=most as f64).contains(&read) {
        return Ok(read as i64);
    }
    let refused = format!("{name} must be a whole number between {least} and {most}.");
    Err(told(refused))
}

/// When something happens, in milliseconds. None is a time that only V8 can read, which the
/// TypeScript stores nowhere: it writes every time of a wave as `toISOString` does.
fn at(value: Option<&Value>, name: &str) -> Result<Option<i64>, Refusal> {
    let text = value.and_then(Value::as_str).unwrap_or_default();
    match time::parse(text) {
        Parsed::Ms(ms) => Ok(Some(ms)),
        Parsed::Unknown if text.bytes().any(|byte| byte.is_ascii_digit()) => Ok(None),
        _ => Err(told(format!("{name} must be an ISO timestamp."))),
    }
}

fn is_after(later: Option<i64>, earlier: Option<i64>) -> bool {
    later
        .zip(earlier)
        .is_none_or(|(later, earlier)| later > earlier)
}

/// `decodeBetaWavePolicyValue`, in its order, because the first thing that is wrong is what is told.
fn decode(value: &Value) -> Result<Vec<Wave>, Refusal> {
    let value = value
        .as_object()
        .ok_or_else(|| told("Beta wave policy must be an object."))?;
    let stored = value.get("waves").and_then(Value::as_array);
    let stored = stored
        .filter(|waves| waves.len() == 3)
        .ok_or_else(|| told("Beta wave policy must define exactly waves 1, 2, and 3."))?;
    let (mut waves, mut opened) = (Vec::new(), Vec::new());
    for (place, wave) in (1..).zip(stored) {
        let wave = wave
            .as_object()
            .ok_or_else(|| told(format!("Wave {place} must be an object.")))?;
        let number = integer(wave.get("waveNumber"), "Wave number", 1, 3)?;
        if number != place {
            return Err(told("Beta waves must be ordered 1, 2, 3 without gaps."));
        }
        let exposure = wave.get("rolloutExposurePercent");
        if ![10, 25, 50].contains(&integer(exposure, "Rollout exposure percent", 1, 99)?) {
            return Err(told(
                "Wave rollout exposure must use an analyzed Argo weight (10, 25, or 50).",
            ));
        }
        opened.push(at(wave.get("opensAt"), &format!("Wave {number} opensAt"))?);
        let name = format!("Wave {number} inviteCount");
        let invites = integer(wave.get("inviteCount"), &name, 1, 100_000)?;
        waves.push(Wave { number, invites });
    }
    if !opened.windows(2).all(|two| is_after(two[1], two[0])) {
        return Err(told("Beta wave dates must increase."));
    }
    let gates = value.get("operationsGates").and_then(Value::as_object);
    let gates = gates.ok_or_else(|| told("Beta wave policy operationsGates must be an object."))?;
    if !is_after(at(value.get("publicLaunchAt"), "Public launch")?, opened[2]) {
        return Err(told("Public launch must be after wave 3."));
    }
    let failures = number(gates.get("maxCheckoutFailureRatePercent"))?;
    if !(failures > 0.0 && failures <= 100.0) {
        return Err(told(
            "Maximum checkout failure rate percent must be greater than 0 and at most 100.",
        ));
    }
    for (gate, name) in [
        (
            "requireNearRealTimeProjections",
            "Require near-real-time projections",
        ),
        (
            "requireSupportWithinSoloOperatorCapacity",
            "Require support within solo-operator capacity",
        ),
    ] {
        if !gates.get(gate).is_some_and(Value::is_boolean) {
            return Err(told(format!("{name} must be true or false.")));
        }
    }
    Ok(waves)
}

/// The waves that hold now, or what is answered when the document in force has none.
pub async fn in_force(db: &Pool) -> Result<Result<Vec<Wave>, Answer>, Failed> {
    let now = now();
    let binds = [Bind::Text(POLICY), Bind::Text(&now)];
    let documents = rows::all(db, IN_FORCE, &binds).await?;
    let Some(document) = documents.first() else {
        return Ok(Ok(LAUNCH.to_vec()));
    };
    match decode(document.get("value").ok_or_else(rows::unread)?) {
        Ok(waves) => Ok(Ok(waves)),
        Err(Refusal::Told(message)) => Ok(Err(Answer::error(
            StatusCode::BAD_REQUEST,
            "validation_failed",
            &message,
        ))),
        Err(Refusal::Thrown) => Err(rows::unread()),
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use serde_json::json;

    /// The value at launch, as the TypeScript has it.
    pub fn launch() -> Value {
        let wave = |number: i64, opens: &str, invites: i64, exposure: i64| {
            json!({
                "waveNumber": number,
                "opensAt": format!("{opens}T00:00:00.000Z"),
                "inviteCount": invites,
                "rolloutExposurePercent": exposure,
            })
        };
        json!({
            "waves": [
                wave(1, "2026-07-31", 100, 10),
                wave(2, "2026-08-07", 250, 25),
                wave(3, "2026-08-14", 500, 50),
            ],
            "publicLaunchAt": "2026-09-01T00:00:00.000Z",
            "operationsGates": {
                "maxCheckoutFailureRatePercent": 2,
                "requireNearRealTimeProjections": true,
                "requireSupportWithinSoloOperatorCapacity": true,
            },
        })
    }

    #[test]
    fn a_policy_is_read_as_its_waves() {
        assert_eq!(decode(&launch()), Ok(LAUNCH.to_vec()));
        let mut stored = launch();
        stored["waves"][0]["waveNumber"] = json!("1");
        stored["waves"][1]["inviteCount"] = json!("0x10");
        stored["waves"][2]["inviteCount"] = json!([7]);
        let invites = decode(&stored).unwrap();
        let invites: Vec<i64> = invites.iter().map(|wave| wave.invites).collect();
        assert_eq!(invites, [100, 16, 7]);
        // A time in a form of its own is taken for one, and compared with nothing.
        stored["waves"][1]["opensAt"] = json!("1 May 1999");
        assert!(decode(&stored).is_ok());
    }

    #[test]
    fn what_is_wrong_first_is_what_is_told() {
        let dates = "Beta wave dates must increase.";
        for (at, value, message) in [
            (
                "/waves",
                json!([]),
                "Beta wave policy must define exactly waves 1, 2, and 3.",
            ),
            ("/waves/1", json!([]), "Wave 2 must be an object."),
            (
                "/waves/0/waveNumber",
                json!(4),
                "Wave number must be a whole number between 1 and 3.",
            ),
            (
                "/waves/0/waveNumber",
                json!(2),
                "Beta waves must be ordered 1, 2, 3 without gaps.",
            ),
            (
                "/waves/0/rolloutExposurePercent",
                json!(10.5),
                "Rollout exposure percent must be a whole number between 1 and 99.",
            ),
            (
                "/waves/0/rolloutExposurePercent",
                json!(11),
                "Wave rollout exposure must use an analyzed Argo weight (10, 25, or 50).",
            ),
            (
                "/waves/0/opensAt",
                json!(1),
                "Wave 1 opensAt must be an ISO timestamp.",
            ),
            (
                "/waves/0/opensAt",
                json!("soon"),
                "Wave 1 opensAt must be an ISO timestamp.",
            ),
            (
                "/waves/2/inviteCount",
                json!(100_001),
                "Wave 3 inviteCount must be a whole number between 1 and 100000.",
            ),
            (
                "/waves/2/inviteCount",
                json!(null),
                "Wave 3 inviteCount must be a whole number between 1 and 100000.",
            ),
            ("/waves/1/opensAt", json!("2026-07-31T00:00:00.000Z"), dates),
            ("/waves/2/opensAt", json!("2026-08-01T00:00:00.000Z"), dates),
            (
                "/operationsGates",
                json!([]),
                "Beta wave policy operationsGates must be an object.",
            ),
            (
                "/publicLaunchAt",
                json!(""),
                "Public launch must be an ISO timestamp.",
            ),
            (
                "/publicLaunchAt",
                json!("2026-08-14T00:00:00.000Z"),
                "Public launch must be after wave 3.",
            ),
            (
                "/operationsGates/maxCheckoutFailureRatePercent",
                json!(0),
                "Maximum checkout failure rate percent must be greater than 0 and at most 100.",
            ),
            (
                "/operationsGates/requireNearRealTimeProjections",
                json!("true"),
                "Require near-real-time projections must be true or false.",
            ),
            (
                "/operationsGates/requireSupportWithinSoloOperatorCapacity",
                json!(1),
                "Require support within solo-operator capacity must be true or false.",
            ),
        ] {
            let mut stored = launch();
            *stored.pointer_mut(at).unwrap() = value;
            assert_eq!(decode(&stored), Err(told(message)), "{at}");
        }
        for value in [json!(null), json!([]), json!("waves")] {
            let refused = told("Beta wave policy must be an object.");
            assert_eq!(decode(&value), Err(refused));
        }
        let mut stored = launch();
        stored["waves"][0]["inviteCount"] = json!({ "toString": 1 });
        assert_eq!(decode(&stored), Err(Refusal::Thrown));
    }
}
