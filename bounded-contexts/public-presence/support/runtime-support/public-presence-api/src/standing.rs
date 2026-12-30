//! Where a signup stands in the line for an invitation: `getWaitlistReferralSummary` with
//! `waitlist/read-model/referral-queue-policy.ts`.

use crate::waitlist::REAL;
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_event_store::{Pool, Type, column};
use http::StatusCode;
use serde_json::json;
use std::{cmp::Ordering, collections::HashMap};

pub const NOT_FOUND: &str = "Waitlist signup was not found.";
pub const NO_ID: &str = "Public presence request failed.";

/// `WAITLIST_REFERRAL_GOAL`
pub const GOAL: i64 = 3;
/// `positionsPerReferral` and `maxCountedReferrals`
const PLACES: i64 = 10;
const COUNTED: i64 = 10;

#[derive(Clone, Debug)]
pub struct Signup {
    pub id: String,
    /// Milliseconds since 1970, which is as fine as the TypeScript compares them.
    pub submitted: i64,
    pub referrals: i64,
}

#[derive(Debug, Eq, PartialEq)]
struct Standing {
    /// From 1.
    position: i64,
    /// How many places its own referrals moved it.
    advanced: i64,
}

fn by_time(one: &Signup, other: &Signup) -> Ordering {
    let by_time = one.submitted.cmp(&other.submitted);
    by_time.then_with(|| one.id.cmp(&other.id))
}

fn score(place: usize, referrals: i64) -> i64 {
    place as i64 - referrals.clamp(0, COUNTED) * PLACES
}

/// `computeWaitlistQueuePlacements`: everyone in the order in which they stand. Each has a place of
/// their own, so nothing else decides it.
pub fn in_line<T>(mut line: Vec<T>, of: impl Fn(&T) -> &Signup) -> Vec<T> {
    line.sort_by(|one, other| by_time(of(one), of(other)));
    let places = line.into_iter().enumerate();
    let mut scored: Vec<(i64, T)> = places
        .map(|(place, one)| (score(place, of(&one).referrals), one))
        .collect();
    // Those that come level stay in the order they signed up.
    scored.sort_by_key(|(score, _)| *score);
    scored.into_iter().map(|(_, one)| one).collect()
}

/// Everyone begins in the order they signed up. A referral is worth some places of that order, up to
/// a number of referrals. Whoever comes level with an earlier signup stays behind it.
fn standing(mut line: Vec<Signup>, id: &str) -> Option<Standing> {
    line.sort_by(by_time);
    let own = line.iter().position(|signup| signup.id == id)?;
    let position = |referrals: i64| {
        let reached = (score(own, referrals), own);
        let others = line.iter().enumerate().filter(|(place, _)| *place != own);
        let ahead =
            others.filter(|(place, signup)| (score(*place, signup.referrals), *place) < reached);
        1 + ahead.count() as i64
    };
    let position_now = position(line[own].referrals);
    Some(Standing {
        position: position_now,
        advanced: position(0) - position_now,
    })
}

/// `/^wls_[0-9a-z]+$/`
pub fn is_id(text: &str) -> bool {
    text.strip_prefix("wls_").is_some_and(|rest| {
        !rest.is_empty()
            && rest
                .bytes()
                .all(|byte| byte.is_ascii_digit() || byte.is_ascii_lowercase())
    })
}

/// `GET /waitlist/{signupId}/referral-summary`
pub async fn read(db: &Pool, id: &str) -> Result<Answer, Failed> {
    if !is_id(id) {
        return Ok(Answer::error(
            StatusCode::BAD_REQUEST,
            "validation_failed",
            NO_ID,
        ));
    }
    let sql = format!(
        "SELECT signup_id, floor(extract(epoch FROM submitted_at) * 1000)::int8, \
            referred_by_signup_id \
        FROM {REAL} AS signups"
    );
    let rows = db.session().await?.query(&sql, &[]).await?;
    let mut referrals = HashMap::<&str, i64>::new();
    for row in &rows {
        if let Some(by) = column::<Option<&str>>(row, 2)? {
            *referrals.entry(by).or_default() += 1;
        }
    }
    let of = |id: &str| referrals.get(id).copied().unwrap_or_default();
    let line = rows.iter().map(|row| {
        let id: String = column(row, 0)?;
        Ok::<_, Failed>(Signup {
            referrals: of(&id),
            submitted: column(row, 1)?,
            id,
        })
    });
    let own = of(id);
    let standing = standing(line.collect::<Result<_, _>>()?, id);
    // What was signed up a moment ago may have no place yet, so its own events say whether it is one.
    if standing.is_none() && !is_recorded(db, id).await? {
        return Ok(Answer::error(StatusCode::NOT_FOUND, "not_found", NOT_FOUND));
    }
    Ok(Answer::ok(json!({
        "referralCount": own,
        "referralGoal": GOAL,
        "queuePosition": standing.as_ref().map(|it| it.position),
        "totalSignups": rows.len(),
        "positionsAdvanced": standing.map_or(0, |it| it.advanced),
    })))
}

async fn is_recorded(db: &Pool, id: &str) -> Result<bool, Failed> {
    let stream = format!("public-presence.waitlist-signup-{id}");
    let sql = "SELECT 1 FROM event_store_events \
        WHERE stream_id = $1 AND event_type = 'public-presence.waitlist-signup.recorded' LIMIT 1";
    let mut session = db.session().await?;
    let rows = session.query(sql, &[(&stream, Type::TEXT)]).await?;
    Ok(!rows.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// This many signups, one a minute in the order of their ids, with these referrals.
    fn line(count: i64, referrals: &[(i64, i64)]) -> Vec<Signup> {
        let signup = |place| Signup {
            id: format!("wls_{place:04}"),
            submitted: place * 60_000,
            referrals: referrals
                .iter()
                .find(|(of, _)| *of == place)
                .map_or(0, |(_, referrals)| *referrals),
        };
        (1..=count).map(signup).collect()
    }

    fn told(line: Vec<Signup>, place: i64) -> (i64, i64) {
        let standing = standing(line, &format!("wls_{place:04}")).unwrap();
        (standing.position, standing.advanced)
    }

    /// The cases of `referral-queue-policy.test.ts`.
    #[test]
    fn a_signup_stands_where_the_typescript_puts_it() {
        for (count, referrals, place, wanted) in [
            (5, &[][..], 1, (1, 0)),
            (5, &[], 5, (5, 0)),
            (200, &[(100, 1)], 100, (91, 9)),
            (200, &[(100, 2)], 100, (81, 19)),
            (200, &[(100, 3)], 100, (71, 29)),
            (4900, &[(4900, 100_000)], 4900, (4801, 99)),
            (4900, &[(4900, 100_000)], 1, (1, 0)),
            (11, &[(11, 1)], 1, (1, 0)),
            (11, &[(11, 1)], 11, (2, 9)),
            (20, &[(10, -5)], 10, (10, 0)),
            (100, &[(90, 5)], 50, (51, 0)),
        ] {
            assert_eq!(
                told(line(count, referrals), place),
                wanted,
                "{place} of {count}"
            );
        }
    }

    #[test]
    fn everyone_has_a_place_of_their_own_whatever_order_they_are_read_in() {
        let signups = line(50, &[(30, 3), (35, 10), (36, 10), (45, 7), (10, 1)]);
        let places = |signups: &Vec<Signup>| -> Vec<i64> {
            (1..=50).map(|one| told(signups.clone(), one).0).collect()
        };
        let read = places(&signups);
        let mut backwards = signups.clone();
        backwards.reverse();
        assert_eq!(places(&backwards), read);
        let mut sorted = read;
        sorted.sort_unstable();
        assert_eq!(sorted, (1..=50).collect::<Vec<_>>());
        for (place, one) in (1..).zip(in_line(backwards, |signup| signup)) {
            assert_eq!(standing(signups.clone(), &one.id).unwrap().position, place);
        }
    }

    #[test]
    fn signups_of_one_moment_stand_by_their_ids() {
        let signup = |id: &str| Signup {
            id: id.into(),
            submitted: 0,
            referrals: 0,
        };
        let line = ["wls_b", "wls_9", "wls_a", "wls_a1"].map(signup).to_vec();
        for (id, position) in [("wls_9", 1), ("wls_a", 2), ("wls_a1", 3), ("wls_b", 4)] {
            let told = standing(line.clone(), id).unwrap();
            assert_eq!(told.position, position, "{id}");
        }
        assert_eq!(standing(line, "wls_absent"), None);
    }
}
