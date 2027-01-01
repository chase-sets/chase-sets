//! The waves in which the waitlist is let in: `waitlist/domain/wave-policy.ts`, with the resolver and
//! the reads of `platform-policy`.

use chase_sets_api_mounts::{
    Failed, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_policy_documents::{
    SOURCE, Stop, body::NO_TEXT, governed::Governed, instant::instant,
};
use chase_sets_projection_runner::time::{self, Parsed};
use serde_json::{Map, Value, json};

pub const POLICY: &str = "public-presence.beta-waves";

/// The waves as an operator sets them at the policy console.
pub const GOVERNED: Governed = Governed {
    key: POLICY,
    source: SOURCE,
    decode: |value| {
        written(value).map_err(|refusal| match refusal {
            Refusal::Told(words) => Stop::Refused(words),
            Refusal::Thrown => Stop::refused(NO_TEXT),
        })
    },
};

const IN_FORCE: &str = "\
SELECT document_id, value FROM platform_policy_documents \
WHERE policy_key = $1 AND status = 'active' AND effective_from <= $2::timestamptz \
  AND (effective_until IS NULL OR $2::timestamptz < effective_until) \
ORDER BY effective_from DESC, updated_at DESC, document_id DESC LIMIT 1";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Wave {
    pub number: i64,
    pub invites: i64,
    /// When it begins, in milliseconds. None is a time that only V8 can read.
    pub opens: Option<i64>,
    /// `rolloutExposurePercent`
    pub exposure: i64,
}

/// What must hold before a wave after the first is let in.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Gates {
    /// The share of checkouts that failed must be below it.
    pub failures: f64,
    pub needs_near_real_time: bool,
    pub needs_support: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Policy {
    /// The document that says so, if one is in force.
    pub document: Option<String>,
    pub waves: Vec<Wave>,
    /// `publicLaunchAt`, as `opens` of a wave.
    launch: Option<i64>,
    pub gates: Gates,
}

/// What holds while no document does.
fn at_launch() -> Policy {
    let wave = |number, opens, invites, exposure| Wave {
        number,
        invites,
        opens: Some(opens),
        exposure,
    };
    Policy {
        document: None,
        waves: vec![
            wave(1, 1_785_456_000_000, 100, 10),
            wave(2, 1_786_060_800_000, 250, 25),
            wave(3, 1_786_665_600_000, 500, 50),
        ],
        launch: Some(1_788_220_800_000),
        gates: Gates {
            failures: 2.0,
            needs_near_real_time: true,
            needs_support: true,
        },
    }
}

/// Why a value holds no such waves.
#[derive(Debug, PartialEq)]
pub enum Refusal {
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

/// When something happens, in milliseconds. None is a time that only V8 can read, which may be stored and is not
/// set here.
fn at(value: Option<&Value>, name: &str, is_set: bool) -> Result<Option<i64>, Refusal> {
    let text = value.and_then(Value::as_str).unwrap_or_default();
    match time::parse(text) {
        Parsed::Ms(ms) => return Ok(Some(ms)),
        Parsed::Unknown => (),
        Parsed::NaN => return Err(no_time(name)),
    }
    match instant(text) {
        None if is_set || !text.bytes().any(|byte| byte.is_ascii_digit()) => Err(no_time(name)),
        known => Ok(known),
    }
}

fn no_time(name: &str) -> Refusal {
    told(format!("{name} must be an ISO timestamp."))
}

fn is_after(later: Option<i64>, earlier: Option<i64>) -> bool {
    later
        .zip(earlier)
        .is_none_or(|(later, earlier)| later > earlier)
}

/// A value as the TypeScript decodes it. Its times have to be ones this host can read.
fn written(value: &Value) -> Result<Value, Refusal> {
    let policy = read(value, true)?;
    let time = |at: Option<i64>, name: &str| at.and_then(time::iso).ok_or_else(|| no_time(name));
    let mut waves = Vec::new();
    for wave in &policy.waves {
        waves.push(json!({
            "waveNumber": wave.number,
            "opensAt": time(wave.opens, &format!("Wave {} opensAt", wave.number))?,
            "inviteCount": wave.invites,
            "rolloutExposurePercent": wave.exposure,
        }));
    }
    Ok(json!({
        "waves": waves,
        "publicLaunchAt": time(policy.launch, "Public launch")?,
        "operationsGates": {
            "maxCheckoutFailureRatePercent": policy.gates.failures,
            "requireNearRealTimeProjections": policy.gates.needs_near_real_time,
            "requireSupportWithinSoloOperatorCapacity": policy.gates.needs_support,
        },
    }))
}

fn decode(value: &Value) -> Result<Policy, Refusal> {
    read(value, false)
}

/// `decodeBetaWavePolicyValue`, in its order, because the first thing that is wrong is what is told.
fn read(value: &Value, is_set: bool) -> Result<Policy, Refusal> {
    let value = value
        .as_object()
        .ok_or_else(|| told("Beta wave policy must be an object."))?;
    let stored = value.get("waves").and_then(Value::as_array);
    let stored = stored
        .filter(|waves| waves.len() == 3)
        .ok_or_else(|| told("Beta wave policy must define exactly waves 1, 2, and 3."))?;
    let mut waves: Vec<Wave> = Vec::new();
    for (place, wave) in (1..).zip(stored) {
        let wave = wave
            .as_object()
            .ok_or_else(|| told(format!("Wave {place} must be an object.")))?;
        let number = integer(wave.get("waveNumber"), "Wave number", 1, 3)?;
        if number != place {
            return Err(told("Beta waves must be ordered 1, 2, 3 without gaps."));
        }
        let exposure = wave.get("rolloutExposurePercent");
        let exposure = integer(exposure, "Rollout exposure percent", 1, 99)?;
        if ![10, 25, 50].contains(&exposure) {
            return Err(told(
                "Wave rollout exposure must use an analyzed Argo weight (10, 25, or 50).",
            ));
        }
        let name = format!("Wave {number} opensAt");
        let opens = at(wave.get("opensAt"), &name, is_set)?;
        let name = format!("Wave {number} inviteCount");
        let invites = integer(wave.get("inviteCount"), &name, 1, 100_000)?;
        waves.push(Wave {
            number,
            invites,
            opens,
            exposure,
        });
    }
    let mut pairs = waves.windows(2);
    if !pairs.all(|two| is_after(two[1].opens, two[0].opens)) {
        return Err(told("Beta wave dates must increase."));
    }
    let gates = value.get("operationsGates").and_then(Value::as_object);
    let gates = gates.ok_or_else(|| told("Beta wave policy operationsGates must be an object."))?;
    let launch = at(value.get("publicLaunchAt"), "Public launch", is_set)?;
    if !is_after(launch, waves[2].opens) {
        return Err(told("Public launch must be after wave 3."));
    }
    let failures = number(gates.get("maxCheckoutFailureRatePercent"))?;
    if !(failures > 0.0 && failures <= 100.0) {
        return Err(told(
            "Maximum checkout failure rate percent must be greater than 0 and at most 100.",
        ));
    }
    let is_needed = |gate: &str, name: &str| {
        let is_needed = gates.get(gate).and_then(Value::as_bool);
        is_needed.ok_or_else(|| told(format!("{name} must be true or false.")))
    };
    let gates = Gates {
        failures,
        needs_near_real_time: is_needed(
            "requireNearRealTimeProjections",
            "Require near-real-time projections",
        )?,
        needs_support: is_needed(
            "requireSupportWithinSoloOperatorCapacity",
            "Require support within solo-operator capacity",
        )?,
    };
    Ok(Policy {
        document: None,
        waves,
        launch,
        gates,
    })
}

/// The document of a policy that is in force at a moment: its `document_id` and `value`.
pub async fn document(
    db: &Pool,
    policy: &str,
    now: &str,
) -> Result<Option<Map<String, Value>>, Failed> {
    let binds = [Bind::Text(policy), Bind::Text(now)];
    Ok(rows::all(db, IN_FORCE, &binds).await?.into_iter().next())
}

/// The policy that holds at a moment, or why the document in force is none.
pub async fn in_force(db: &Pool, now: &str) -> Result<Result<Policy, Refusal>, Failed> {
    let Some(document) = document(db, POLICY, now).await? else {
        return Ok(Ok(at_launch()));
    };
    let policy = decode(document.get("value").ok_or_else(rows::unread)?);
    let id = document.get("document_id").and_then(Value::as_str);
    Ok(policy.map(|policy| Policy {
        document: id.map(str::to_owned),
        ..policy
    }))
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::first_policies::launch;
    use chase_sets_projection_runner::js;
    use serde_json::json;

    #[test]
    fn a_policy_is_read_as_its_waves() {
        assert_eq!(decode(&launch()), Ok(at_launch()));
        let mut stored = launch();
        stored["waves"][0]["waveNumber"] = json!("1");
        stored["waves"][1]["inviteCount"] = json!("0x10");
        stored["waves"][2]["inviteCount"] = json!([7]);
        stored["operationsGates"]["maxCheckoutFailureRatePercent"] = json!("0.5");
        stored["operationsGates"]["requireNearRealTimeProjections"] = json!(false);
        let policy = decode(&stored).unwrap();
        let gates = Gates {
            failures: 0.5,
            needs_near_real_time: false,
            needs_support: true,
        };
        assert_eq!(policy.gates, gates);
        let invites: Vec<i64> = policy.waves.iter().map(|wave| wave.invites).collect();
        assert_eq!(invites, [100, 16, 7]);
        // A time in a form of its own is taken for one, and compared with nothing.
        stored["waves"][1]["opensAt"] = json!("1 May 1999");
        assert_eq!(decode(&stored).unwrap().waves[1].opens, None);
    }

    #[test]
    fn a_policy_is_set_as_the_typescript_writes_it() {
        assert_eq!(
            js::stringify(&written(&launch()).unwrap()),
            js::stringify(&launch())
        );
        let mut given = launch();
        given["more"] = json!(1);
        given["waves"][0]["waveNumber"] = json!(" 1 ");
        given["waves"][0]["more"] = json!(1);
        given["waves"][1]["opensAt"] = json!("2026-08-07");
        given["waves"][2]["opensAt"] = json!("2026-08-14 02:00+02:00");
        given["operationsGates"]["maxCheckoutFailureRatePercent"] = json!([2]);
        assert_eq!(
            js::stringify(&written(&given).unwrap()),
            js::stringify(&launch())
        );
        // JavaScript takes this for a time. It is written as none here, and read where it is stored.
        for (at, name) in [
            ("/waves/2/opensAt", "Wave 3 opensAt"),
            ("/publicLaunchAt", "Public launch"),
        ] {
            let mut given = launch();
            *given.pointer_mut(at).unwrap() = json!("1 May 2027");
            assert!(decode(&given).is_ok());
            assert_eq!(written(&given), Err(no_time(name)));
        }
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
