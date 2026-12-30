//! How often somebody may try, by whom they say they are and by where they come from:
//! `createAuthRateLimitPair` of `features/sign-in/api/rate-limits.ts`.
//!
//! Only this file knows where tries are counted.

use chase_sets_api_mounts::{Answer, Hosted, Limit, Limiter};
use http::StatusCode;
use serde_json::json;

/// `rateLimitExceededJsonResponse`
pub const TOO_MANY: &str = "Too many requests. Please retry after the rate-limit window.";

/// What is counted: the name the TypeScript gives it, and that name as a setting has it.
pub struct Surface {
    pub name: &'static str,
    pub key: &'static str,
}

/// Tries that count twice.
pub struct Attempts {
    who: Counted,
    from: Counted,
}

/// What is counted by itself.
pub struct Counted {
    surface: &'static str,
    limiter: Limiter,
}

impl Counted {
    pub fn new(hosted: &Hosted, Surface { name, key }: Surface, limit: Limit) -> Self {
        let limit = limit.configured(key, |name| hosted.setting(name));
        Self {
            surface: name,
            limiter: Limiter::new(name, limit),
        }
    }
}

impl Attempts {
    pub fn new(hosted: &Hosted, [most, most_from]: [Limit; 2], [who, from]: [Surface; 2]) -> Self {
        Self {
            who: Counted::new(hosted, who, most),
            from: Counted::new(hosted, from, most_from),
        }
    }

    /// Counts one more, whatever comes of it, and is what somebody is answered who had none left of either.
    pub async fn one_more(&self, who: &str, from: &str) -> Option<Answer> {
        let each = [(&self.who, who), (&self.from, from)].map(|(counted, key)| {
            let seconds = counted.limiter.limited_as_made(key)?;
            Some(too_many(counted.surface, seconds))
        });
        each.into_iter().flatten().next()
    }

    /// What somebody is answered who has no try left. Looking counts nothing.
    pub async fn refused(&self, who: &str, from: &str) -> Option<Answer> {
        let mut each = [(&self.who, who), (&self.from, from)].into_iter();
        each.find_map(|(counted, key)| {
            let seconds = counted.limiter.full_as_made(key)?;
            Some(too_many(counted.surface, seconds))
        })
    }

    /// One more that went wrong.
    pub async fn count(&self, who: &str, from: &str) {
        for (counted, key) in [(&self.who, who), (&self.from, from)] {
            counted.limiter.limited_as_made(key);
        }
    }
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

    fn attempts() -> Attempts {
        let limit = Limit {
            max: 2,
            window_ms: 60_000,
            disabled: false,
        };
        let counted = |surface| Counted {
            surface,
            limiter: Limiter::new(surface, limit),
        };
        Attempts {
            who: counted("who"),
            from: counted("from"),
        }
    }

    #[tokio::test]
    async fn two_that_went_wrong_are_the_last_of_a_person_and_of_a_place() {
        let attempts = attempts();
        let surface = async |who: &str, from: &str| {
            let refused = attempts.refused(who, from).await?;
            assert_eq!(refused.status, StatusCode::TOO_MANY_REQUESTS);
            assert_eq!(refused.headers.len(), 1);
            Some(
                refused.body["error"]["surface"]
                    .as_str()
                    .unwrap()
                    .to_owned(),
            )
        };
        attempts.count("a", "x").await;
        for _ in 0..5 {
            assert_eq!(surface("a", "x").await, None);
        }
        attempts.count("a", "y").await;
        assert_eq!(surface("a", "z").await.as_deref(), Some("who"));
        assert_eq!(surface("b", "x").await, None);
        attempts.count("b", "x").await;
        assert_eq!(surface("c", "x").await.as_deref(), Some("from"));
        // Whoever has none left of either is told of the first.
        assert_eq!(surface("a", "x").await.as_deref(), Some("who"));
        assert_eq!(surface("c", "z").await, None);
    }

    #[tokio::test]
    async fn whoever_has_none_left_is_counted_all_the_same() {
        let attempts = attempts();
        let surface = async |who: &str, from: &str| {
            let refused = attempts.one_more(who, from).await?;
            Some(refused.body["error"]["surface"].to_string())
        };
        for place in ["w", "x"] {
            assert_eq!(surface("a", place).await, None);
        }
        for _ in 0..2 {
            assert_eq!(surface("a", "y").await.as_deref(), Some("\"who\""));
        }
        assert_eq!(surface("b", "y").await.as_deref(), Some("\"from\""));
        assert_eq!(surface("a", "y").await.as_deref(), Some("\"who\""));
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
