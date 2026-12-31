//! How often somebody may try, by whom they say they are and by where they come from:
//! `createAuthRateLimitPair` and `createAuthRateLimit` of `features/sign-in/api/rate-limits.ts` and `features/sign-in/read-model/attempt-counts.ts`.
//!
//! Every process of either host counts in the same table, so a limit is one limit however many there are.

use crate::secrets;
use chase_sets_api_mounts::{Answer, Failed, Hosted, Limit};
use chase_sets_event_store::{Param, Pool, Type, column};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::json;

/// `rateLimitExceededJsonResponse`
pub const TOO_MANY: &str = "Too many requests. Please retry after the rate-limit window.";

/// `COUNT_ATTEMPTS_SQL`. Two that share both keys take them in one order.
pub const COUNT: &str = "
INSERT INTO auth_attempt_counts AS stored (limit_key, attempts, resets_at)
SELECT attempt.limit_key, 1, now() + attempt.window_ms * interval '1 millisecond'
FROM unnest($1::text[], $2::double precision[]) AS attempt (limit_key, window_ms)
ORDER BY attempt.limit_key
ON CONFLICT (limit_key) DO UPDATE SET
  attempts = CASE WHEN stored.resets_at <= now() THEN 1 ELSE stored.attempts + 1 END,
  resets_at = CASE WHEN stored.resets_at <= now() THEN excluded.resets_at ELSE stored.resets_at END
RETURNING limit_key, attempts, greatest(ceil(extract(epoch FROM resets_at - now())), 1)::integer AS retry_after_seconds";
/// `DELETE_ENDED_SQL`. Each new window clears a few that ended.
pub const CLEAR: &str = "
DELETE FROM auth_attempt_counts
WHERE limit_key IN (
  SELECT limit_key FROM auth_attempt_counts
  WHERE resets_at <= now()
  ORDER BY resets_at
  LIMIT 20
  FOR UPDATE SKIP LOCKED
)";
/// `uncountAttempts`
pub const TAKE_BACK: &str = "
UPDATE auth_attempt_counts AS stored
SET attempts = greatest(least(stored.attempts, attempt.max) - 1, 0)::integer
FROM (
  SELECT held.limit_key, taken.max
  FROM auth_attempt_counts AS held
  JOIN unnest($1::text[], $2::double precision[]) AS taken (limit_key, max) ON taken.limit_key = held.limit_key
  ORDER BY held.limit_key
  FOR UPDATE OF held
) AS attempt
WHERE stored.limit_key = attempt.limit_key";

/// What is counted: the name the TypeScript gives it, and that name as a setting has it.
pub struct Surface {
    pub name: &'static str,
    pub key: &'static str,
}

/// What is counted by itself.
#[derive(Clone, Copy)]
struct Counted {
    surface: &'static str,
    limit: Limit,
}

impl Counted {
    fn of(hosted: &Hosted, Surface { name, key }: Surface, limit: Limit) -> Self {
        Self {
            surface: name,
            limit: limit.configured(key, |name| hosted.setting(name)),
        }
    }
}

/// Tries that count for the place they come from and, where they say who tries, for that one too.
pub struct Attempts {
    who: Option<Counted>,
    from: Counted,
}

/// One try, by whom and from where.
#[derive(Clone, Copy)]
pub struct Try<'a> {
    pub who: &'a str,
    pub from: &'a str,
}

impl Attempts {
    pub fn new(hosted: &Hosted, [most, most_from]: [Limit; 2], [who, from]: [Surface; 2]) -> Self {
        Self {
            who: Some(Counted::of(hosted, who, most)),
            from: Counted::of(hosted, from, most_from),
        }
    }

    /// `createAuthRateLimit`, by where they come from alone.
    pub fn by_place(hosted: &Hosted, most: Limit, from: Surface) -> Self {
        Self {
            who: None,
            from: Counted::of(hosted, from, most),
        }
    }

    /// What of a try is counted, and under which keys.
    fn counted(&self, one: Try<'_>) -> Vec<(Counted, String)> {
        let who = self.who.map(|who| (who, one.who));
        let each = who.into_iter().chain([(self.from, one.from)]);
        let each = each.filter(|(counted, _)| !counted.limit.disabled);
        each.map(|(counted, key)| (counted, stored_as(counted.surface, key)))
            .collect()
    }

    /// Counts one more, whatever comes of it, and is what somebody is answered who had none left of either.
    pub async fn one_more(&self, db: &Pool, one: Try<'_>) -> Result<Option<Answer>, Failed> {
        count(db, self.counted(one)).await
    }

    /// The same where the place counts first, and who tries does not count once that has none left.
    pub async fn one_of_place(&self, db: &Pool, one: Try<'_>) -> Result<Option<Answer>, Failed> {
        let mut counted = self.counted(one);
        counted.reverse();
        for one in counted {
            if let Some(refused) = count(db, vec![one]).await? {
                return Ok(Some(refused));
            }
        }
        Ok(None)
    }

    /// Does what a try that [`Self::one_more`] let through was for. It stays counted only if that shows
    /// that it was wrong. A failure shows nothing.
    pub async fn judge<T, E>(
        &self,
        db: &Pool,
        one: Try<'_>,
        work: impl Future<Output = Result<T, E>>,
        is_wrong: impl FnOnce(&T) -> bool,
    ) -> Result<T, E> {
        let outcome = work.await;
        if !outcome.as_ref().is_ok_and(is_wrong) {
            // Whoever is answered by now is answered so all the same.
            let _ = self.take_back(db, one).await;
        }
        outcome
    }

    /// Counts one less, of a try that turned out to be none.
    pub async fn take_back(&self, db: &Pool, one: Try<'_>) -> Result<(), Failed> {
        let counted = self.counted(one);
        if counted.is_empty() {
            return Ok(());
        }
        let (keys, most) = columns(&counted, |limit| limit.max.into());
        let (keys, most) = (keys.as_slice(), most.as_slice());
        let binds: [Param<'_>; 2] = [(&keys, Type::TEXT_ARRAY), (&most, Type::FLOAT8_ARRAY)];
        db.session().await?.execute(TAKE_BACK, &binds).await?;
        Ok(())
    }
}

/// `attemptCountKey`: no address and no number is in the table.
fn stored_as(surface: &str, key: &str) -> String {
    let key = match js::trim(key) {
        "" => "local",
        key => key,
    };
    format!("{surface}:{}", secrets::hashed(key))
}

async fn count(db: &Pool, counted: Vec<(Counted, String)>) -> Result<Option<Answer>, Failed> {
    if counted.is_empty() {
        return Ok(None);
    }
    let windows = |limit: Limit| limit.window_ms as f64;
    let rows = ask(db, COUNT, &counted, windows).await?;
    if rows.iter().any(|(_, attempts, _)| *attempts == 1) {
        // This one is counted by now. The next new window clears what is left here.
        let _ = clear(db).await;
    }
    for (Counted { surface, limit }, key) in counted {
        let row = rows.iter().find(|(stored, ..)| *stored == key);
        let (_, attempts, seconds) = row.ok_or_else(|| Failed("a try was not counted".into()))?;
        if i64::from(*attempts) > i64::from(limit.max) {
            return Ok(Some(too_many(surface, (*seconds).into())));
        }
    }
    Ok(None)
}

type Columns<'a> = (Vec<&'a str>, Vec<f64>);

fn columns(counted: &[(Counted, String)], number: impl Fn(Limit) -> f64) -> Columns<'_> {
    counted
        .iter()
        .map(|(counted, key)| (key.as_str(), number(counted.limit)))
        .unzip()
}

/// The key, the tries in its window and the seconds until that ends, for each.
async fn ask(
    db: &Pool,
    sql: &str,
    counted: &[(Counted, String)],
    number: impl Fn(Limit) -> f64,
) -> Result<Vec<(String, i32, i32)>, Failed> {
    let (keys, numbers) = columns(counted, number);
    let (keys, numbers) = (keys.as_slice(), numbers.as_slice());
    let binds: [Param<'_>; 2] = [(&keys, Type::TEXT_ARRAY), (&numbers, Type::FLOAT8_ARRAY)];
    let rows = db.session().await?.query(sql, &binds).await?;
    rows.iter()
        .map(|row| Ok((column(row, 0)?, column(row, 1)?, column(row, 2)?)))
        .collect()
}

async fn clear(db: &Pool) -> Result<(), Failed> {
    db.session().await?.execute(CLEAR, &[]).await?;
    Ok(())
}

fn too_many(surface: &str, seconds: i64) -> Answer {
    let error = json!({
        "code": "rate_limited",
        "message": TOO_MANY,
        "surface": surface,
        "retryAfterSeconds": seconds,
    });
    Answer::new(StatusCode::TOO_MANY_REQUESTS, json!({ "error": error })).retry_after(seconds)
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMIT: Limit = Limit {
        max: 2,
        window_ms: 60_000,
        disabled: false,
    };

    fn attempts(who: Limit, from: Limit) -> Attempts {
        let counted = |surface, limit| Counted { surface, limit };
        Attempts {
            who: Some(counted("who", who)),
            from: counted("from", from),
        }
    }

    #[test]
    fn a_try_is_kept_under_a_digest_of_whose_it_is() {
        // printf a@example.test | sha256sum
        let key = "auth.sign-in:16cf3de9fd08355b5c5d128e2ab1051836fe3c6ce88c76de8d2ad17649c3e3a7";
        let stored = stored_as("auth.sign-in", " a@example.test\u{3000}");
        assert_eq!(stored, key);
        assert_ne!(stored, stored_as("auth.sign-in", "b@example.test"));
        assert_eq!(stored_as("x", " "), stored_as("x", "local"));
    }

    #[test]
    fn what_has_no_limit_is_not_counted() {
        let one = Try {
            who: "a",
            from: "b",
        };
        let off = Limit {
            disabled: true,
            ..LIMIT
        };
        let surfaces = |who, from| {
            let counted = attempts(who, from).counted(one);
            let counted = counted.iter().map(|(counted, _)| counted.surface);
            counted.collect::<Vec<_>>().join(" ")
        };
        assert_eq!(surfaces(LIMIT, LIMIT), "who from");
        assert_eq!(surfaces(off, LIMIT), "from");
        assert_eq!(surfaces(LIMIT, off), "who");
        assert_eq!(surfaces(off, off), "");
        let by_place = Attempts {
            who: None,
            ..attempts(LIMIT, LIMIT)
        };
        let counted = by_place.counted(one);
        assert_eq!(counted.len(), 1);
        assert_eq!(counted[0].1, stored_as("from", "b"));
    }

    #[test]
    fn who_has_none_left_is_told_when_to_come_back() {
        let told = too_many("auth.sign-in.ip-failures", 7);
        assert_eq!(
            told.body.to_string(),
            r#"{"error":{"code":"rate_limited","message":"Too many requests. Please retry after the rate-limit window.","surface":"auth.sign-in.ip-failures","retryAfterSeconds":7}}"#
        );
        assert_eq!(told.headers[0].1, "7");
    }
}
