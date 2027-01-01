//! Letting a wave in: the `admit` route of `api.ts`, `admitWave` of `waitlist/api/runtime.ts`,
//! `waitlist/read-model/wave-cohort-policy.ts` and `AdmitWaitlistSignup` of `waitlist/domain/domain.ts`.

use crate::{
    campaign::{self, GAMES, QUALIFIED_SELLERS_PER_GAME},
    cohort, emails,
    signup::{self, ADMITTED, Maker, Signup, Stop},
    standing::{self, NO_ID},
    waitlist::{REAL, is_release_check},
    waves::{self, Gates, Refusal},
};
use chase_sets_api_mounts::{Answer, Failed, coerce, rows};
use chase_sets_event_store::{NewEvent, Pool, Session, Type, column};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::StatusCode;
use serde_json::{Value, json};
use std::collections::HashSet;

pub const NO_WAVE: &str = "Wave number must be 1, 2, or 3.";
pub const TOO_FEW: &str = "Wave 1 admission bar has not passed.";
pub const NOT_READY: &str = "Between-wave operations gates have not passed.";
pub const NOBODY: &str = "Join the waitlist before beta admission.";
pub const CHECK: &str = "A release check's own signup cannot be admitted to a wave.";
pub const ELSEWHERE: &str = "Waitlist signup has already been admitted by another wave.";

fn blocked(message: &str) -> Answer {
    Answer::error(StatusCode::CONFLICT, "wave_admission_blocked", message)
}

/// What an operator says of the marketplace before a wave after the first is let in.
#[derive(Debug, PartialEq)]
struct Report {
    /// Not a number unless it is told.
    failures: f64,
    is_near_real_time: bool,
    is_supported: bool,
}

impl Report {
    /// None where the TypeScript fails: the share is a value that no number can be made of.
    fn of(body: &Value) -> Option<Self> {
        let failures = body.get("checkoutFailureRatePercent");
        Some(Self {
            failures: failures.map_or(Some(f64::NAN), coerce::number)?,
            is_near_real_time: body.get("projectionsNearRealTime") == Some(&Value::Bool(true)),
            is_supported: body.get("supportWithinSoloOperatorCapacity") == Some(&Value::Bool(true)),
        })
    }

    fn passes(&self, gates: Gates) -> bool {
        self.failures.is_finite()
            && self.failures < gates.failures
            && (self.is_near_real_time || !gates.needs_near_real_time)
            && (self.is_supported || !gates.needs_support)
    }
}

/// Someone a wave may let in, or let in already.
#[derive(Clone, Debug)]
struct Candidate {
    signup: standing::Signup,
    /// Sells something, and names a game and how much there is.
    is_seller: bool,
    is_both: bool,
    has_shop: bool,
    /// Which of [`GAMES`] they name.
    games: [bool; GAMES.len()],
}

/// `listWaveAdmissionCandidates`, in the order in which they stand.
async fn candidates(session: &mut Session, wave: i64) -> Result<Vec<Candidate>, Failed> {
    let sql = format!(
        "SELECT s.signup_id, floor(extract(epoch FROM s.submitted_at) * 1000)::int8, \
            coalesce(r.referrals, 0)::int8, s.role, s.games, s.inventory_size IS NOT NULL, \
            s.has_store_link \
        FROM {REAL} AS s \
        LEFT JOIN (SELECT referred_by_signup_id, count(*) AS referrals FROM {REAL} AS signups \
            WHERE referred_by_signup_id IS NOT NULL GROUP BY referred_by_signup_id) AS r \
            ON r.referred_by_signup_id = s.signup_id \
        WHERE s.admitted_wave IS NULL OR s.admitted_wave = $1"
    );
    let rows = session.query(&sql, &[(&wave, Type::INT8)]).await?;
    let line = rows.iter().map(|row| {
        let role: &str = column(row, 3)?;
        let games: Value = column(row, 4)?;
        let games = games.as_array().map_or(&[][..], Vec::as_slice);
        Ok::<_, Failed>(Candidate {
            signup: standing::Signup {
                id: column(row, 0)?,
                submitted: column(row, 1)?,
                referrals: column(row, 2)?,
            },
            is_seller: role != "buy" && !games.is_empty() && column(row, 5)?,
            is_both: role == "both",
            has_shop: column(row, 6)?,
            games: GAMES.map(|game| games.iter().any(|named| named == game)),
        })
    });
    let line: Vec<Candidate> = line.collect::<Result<_, _>>()?;
    Ok(standing::in_line(line, |one| &one.signup))
}

/// `balancedGameCoverage`: the first sellers of each game, until every game has enough.
fn covering(line: &[Candidate]) -> Vec<&Candidate> {
    let mut chosen: Vec<&Candidate> = Vec::new();
    let mut ids = HashSet::new();
    for game in 0..GAMES.len() {
        let mut covered = chosen.iter().filter(|one| one.games[game]).count() as i64;
        for one in line.iter().filter(|one| one.is_seller && one.games[game]) {
            if covered >= QUALIFIED_SELLERS_PER_GAME {
                break;
            }
            if ids.insert(&one.signup.id) {
                chosen.push(one);
                covered += 1;
            }
        }
    }
    chosen
}

/// `selectWaveCohort`: whom a wave lets in, first those it needs most and then whoever stands first.
fn chosen(line: &[Candidate], wave: i64, most: usize) -> Vec<&Candidate> {
    let sellers = || line.iter().filter(|one| one.is_seller);
    let first: Vec<&Candidate> = match wave {
        1 => {
            let both = line.iter().filter(|one| one.is_both);
            covering(line)
                .into_iter()
                .chain(sellers())
                .chain(both)
                .collect()
        }
        2 => sellers()
            .filter(|one| one.has_shop)
            .chain(sellers())
            .collect(),
        _ => Vec::new(),
    };
    let mut ids = HashSet::new();
    let every = first.into_iter().chain(line);
    every
        .filter(|one| ids.insert(&one.signup.id))
        .take(most)
        .collect()
}

/// None is somebody this wave let in already.
fn decide(
    signup: &Signup,
    wave: i64,
    invitation: &str,
    at: &str,
) -> Result<Option<NewEvent>, Stop> {
    let id = signup.id.as_ref().ok_or(Stop::Refused(NOBODY))?;
    if is_release_check(&js::trim(&signup.email).to_lowercase()) {
        return Err(Stop::Refused(CHECK));
    }
    match &signup.admission {
        Some((of, with)) if *of == wave && with == invitation => return Ok(None),
        Some(_) => return Err(Stop::Refused(ELSEWHERE)),
        None => {}
    }
    let admitted = json!({
        "signupId": id,
        "email": signup.email,
        "waveNumber": wave,
        "invitationId": invitation,
        "admittedAt": at,
    });
    Ok(Some(signup::event(ADMITTED, admitted)))
}

/// `Number(waveNumber)`, if there is such a wave.
pub fn wave(text: &str) -> Option<i64> {
    let number = coerce::number_of(text);
    (1..=3).find(|wave| *wave as f64 == number)
}

/// `POST /admin/waitlist/waves/{waveNumber}/admit`
///
/// Everyone is let in on their own, so what came before a failure stays, and whoever asks again goes on
/// from there.
pub async fn admit(db: &Pool, wave: &str, body: &Value, maker: &Maker) -> Result<Answer, Failed> {
    let Some(number) = self::wave(wave) else {
        return Ok(cohort::refused(NO_WAVE));
    };
    let Some(report) = Report::of(body) else {
        return Ok(cohort::refused(NO_ID));
    };
    let policy = match waves::in_force(db, &maker.at).await? {
        Ok(policy) => policy,
        Err(Refusal::Told(message)) => return Ok(blocked(&message)),
        Err(Refusal::Thrown) => return Err(rows::unread()),
    };
    let mut waves = policy.waves.iter();
    let wave = waves.find(|wave| wave.number == number);
    let wave = wave.ok_or_else(rows::unread)?;
    let opens = wave.opens.ok_or_else(rows::unread)?;
    if !matches!(time::parse(&maker.at), Parsed::Ms(now) if now >= opens) {
        let opens = time::iso(opens).ok_or_else(rows::unread)?;
        let message = format!("Wave {number} cannot open before {opens}.");
        return Ok(blocked(&message));
    }
    if number == 1 {
        if !campaign::is_enough(db).await? {
            return Ok(blocked(TOO_FEW));
        }
    } else if !report.passes(policy.gates) {
        return Ok(blocked(NOT_READY));
    }
    // An invitation is not sent without the address, and a signup is let in only once.
    if let Some(why) = emails::unsendable(db, &maker.at).await? {
        return Ok(blocked(&why));
    }
    let mut session = db.session().await?;
    let line = candidates(&mut session, number).await?;
    let most = usize::try_from(wave.invites).map_err(|_| rows::unread())?;
    let chosen = chosen(&line, number, most);
    for one in &chosen {
        let id = &one.signup.id;
        let invitation = format!(
            "wvi_{number}_{}",
            id.get("wls_".len()..).unwrap_or_default()
        );
        let known = signup::read(&mut session, id).await?;
        let stored = match decide(&known.signup, number, &invitation, &maker.at) {
            Ok(event) => known.store(&mut session, maker, event).await,
            Err(stop) => Err(stop),
        };
        if let Err(stop) = stored {
            return stop.told(blocked);
        }
    }
    Ok(Answer::new(
        StatusCode::CREATED,
        json!({
            "waveNumber": number,
            "configuredInviteCount": wave.invites,
            "admittedCount": chosen.len(),
            "rolloutExposurePercent": wave.exposure,
            "policyDocumentId": policy.document,
        }),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::signup::tests::recorded;

    const AT: &str = "2026-12-29T10:00:00.000Z";

    #[test]
    fn a_wave_is_a_number_as_in_javascript() {
        for (text, number) in [
            ("1", Some(1)),
            (" 2 ", Some(2)),
            ("3.0", Some(3)),
            ("0x3", Some(3)),
            ("4", None),
            ("0", None),
            ("", None),
            ("1.5", None),
            ("one", None),
        ] {
            assert_eq!(wave(text), number, "{text}");
        }
    }

    #[test]
    fn a_wave_waits_until_the_marketplace_is_ready() {
        let gates = Gates {
            failures: 2.0,
            needs_near_real_time: true,
            needs_support: true,
        };
        let good = || {
            json!({
                "checkoutFailureRatePercent": 1.9,
                "projectionsNearRealTime": true,
                "supportWithinSoloOperatorCapacity": true,
            })
        };
        let passes = |body: &Value, gates| Report::of(body).map(|report| report.passes(gates));
        assert_eq!(passes(&good(), gates), Some(true));
        for (name, value, is_ready) in [
            ("checkoutFailureRatePercent", json!(2), false),
            ("checkoutFailureRatePercent", json!("1.99"), true),
            ("checkoutFailureRatePercent", json!(null), true),
            ("checkoutFailureRatePercent", json!([]), true),
            ("checkoutFailureRatePercent", json!(true), true),
            ("checkoutFailureRatePercent", json!("few"), false),
            ("checkoutFailureRatePercent", json!("-Infinity"), false),
            ("projectionsNearRealTime", json!("true"), false),
            ("supportWithinSoloOperatorCapacity", json!(1), false),
        ] {
            let mut body = good();
            body[name] = value;
            assert_eq!(passes(&body, gates), Some(is_ready), "{body}");
        }
        assert_eq!(passes(&json!({}), gates), Some(false));
        let none = json!({ "checkoutFailureRatePercent": { "toString": 1 } });
        assert_eq!(passes(&none, gates), None);
        let open = Gates {
            needs_near_real_time: false,
            needs_support: false,
            ..gates
        };
        let body = json!({ "checkoutFailureRatePercent": 0 });
        assert_eq!(passes(&body, open), Some(true));
    }

    #[test]
    fn a_signup_is_let_in_once() {
        let signup =
            Signup::of([("public-presence.waitlist-signup.recorded", &recorded("buy"))]).unwrap();
        let event = decide(&signup, 1, "wvi_1_1", AT).unwrap().unwrap();
        assert_eq!(event.kind, ADMITTED);
        let wanted = json!({
            "signupId": "wls_1",
            "email": "one@example.test",
            "waveNumber": 1,
            "invitationId": "wvi_1_1",
            "admittedAt": AT,
        });
        assert_eq!(event.payload, wanted);
        let of = |admission: Option<(i64, &str)>| Signup {
            admission: admission.map(|(wave, with)| (wave, with.to_owned())),
            ..signup.clone()
        };
        assert_eq!(
            decide(&of(Some((1, "wvi_1_1"))), 1, "wvi_1_1", AT),
            Ok(None)
        );
        for other in [(2, "wvi_1_1"), (1, "wvi_1_2")] {
            let refused = decide(&of(Some(other)), 1, "wvi_1_1", AT);
            assert_eq!(refused, Err(Stop::Refused(ELSEWHERE)));
        }
        let nobody = decide(&Signup::default(), 1, "wvi_1_1", AT);
        assert_eq!(nobody, Err(Stop::Refused(NOBODY)));
        let check = Signup {
            email: " OPS+1@chasesets.com".into(),
            ..signup
        };
        let check = decide(&check, 1, "wvi_1_1", AT);
        assert_eq!(check, Err(Stop::Refused(CHECK)));
    }

    /// Someone at a place of the line, who sells these games if any.
    fn one(place: i64, games: &[usize], is_both: bool, has_shop: bool) -> Candidate {
        let mut named = [false; GAMES.len()];
        games.iter().for_each(|game| named[*game] = true);
        Candidate {
            signup: standing::Signup {
                id: format!("wls_{place}"),
                submitted: place,
                referrals: 0,
            },
            is_seller: !games.is_empty(),
            is_both,
            has_shop,
            games: named,
        }
    }

    fn places(line: &[Candidate], wave: i64, most: usize) -> Vec<i64> {
        let chosen = chosen(line, wave, most).into_iter();
        chosen.map(|one| one.signup.submitted).collect()
    }

    #[test]
    fn a_wave_takes_those_it_needs_first() {
        let mut line: Vec<Candidate> = (0..7).map(|place| one(place, &[0], false, false)).collect();
        line.extend([
            one(7, &[], true, false),
            one(8, &[], false, false),
            one(9, &[0, 1], true, true),
            one(10, &[4], false, false),
        ]);
        // Five of the first game, one more for the second, one for the last, and then every seller.
        assert_eq!(places(&line, 1, 100), [0, 1, 2, 3, 4, 9, 10, 5, 6, 7, 8]);
        assert_eq!(places(&line, 1, 6), [0, 1, 2, 3, 4, 9]);
        assert_eq!(places(&line, 2, 100), [9, 0, 1, 2, 3, 4, 5, 6, 10, 7, 8]);
        assert_eq!(places(&line, 3, 100), (0..11).collect::<Vec<_>>());
        assert_eq!(places(&line, 3, 0), [0; 0]);
        // One who sells two games counts for both.
        let both: Vec<Candidate> = (0..6)
            .map(|place| one(place, &[0, 1], false, false))
            .collect();
        let covering = covering(&both).into_iter();
        let covering: Vec<i64> = covering.map(|one| one.signup.submitted).collect();
        assert_eq!(covering, [0, 1, 2, 3, 4]);
    }
}
