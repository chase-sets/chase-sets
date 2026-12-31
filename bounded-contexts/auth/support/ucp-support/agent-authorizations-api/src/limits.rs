//! How often one may ask, counted in Auth's database for every process together:
//! `sign-in/api/rate-limits.ts` and `sign-in/read-model/attempt-counts.ts`.

use crate::{hashed, refused};
use chase_sets_api_mounts::{
    Answer, Failed, Hosted,
    limits::Limit,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use http::{HeaderValue, StatusCode, header};

/// One statement, so that requests of the same moment are each counted.
pub const COUNT: &str = "INSERT INTO auth_attempt_counts AS stored (limit_key, attempts, resets_at)
SELECT attempt.limit_key, 1, now() + attempt.window_ms * interval '1 millisecond'
FROM (SELECT $1::text AS limit_key, $2::float8 AS window_ms) AS attempt
ON CONFLICT (limit_key) DO UPDATE SET
  attempts = CASE WHEN stored.resets_at <= now() THEN 1 ELSE stored.attempts + 1 END,
  resets_at = CASE WHEN stored.resets_at <= now() THEN excluded.resets_at ELSE stored.resets_at END
RETURNING limit_key, attempts, greatest(ceil(extract(epoch FROM resets_at - now())), 1)::integer AS retry_after_seconds";
/// A window that begins clears a few that ended, so that nobody else has to.
pub const DELETE_ENDED: &str = "
DELETE FROM auth_attempt_counts
WHERE limit_key IN (
  SELECT limit_key FROM auth_attempt_counts
  WHERE resets_at <= now()
  ORDER BY resets_at
  LIMIT 20
  FOR UPDATE SKIP LOCKED
)";
const TOO_MANY: &str = "Too many OAuth requests. Please retry after the rate-limit window.";

/// What is counted together, and how `rateLimitEnvKey` writes its name in the settings.
#[derive(Clone, Copy, Debug)]
pub struct Surface {
    pub name: &'static str,
    pub key: &'static str,
    pub limit: Limit,
}

const fn surface(name: &'static str, key: &'static str, max: u32, window_ms: i64) -> Surface {
    let limit = Limit {
        max,
        window_ms,
        disabled: false,
    };
    Surface { name, key, limit }
}

const MINUTE_MS: i64 = 60 * 1000;
pub const REGISTER: Surface = surface(
    "auth.ucp-oauth.register.ip",
    "AUTH_UCP_OAUTH_REGISTER_IP",
    120,
    60 * MINUTE_MS,
);
pub const AUTHORIZE: Surface = surface(
    "auth.ucp-oauth.authorize.ip",
    "AUTH_UCP_OAUTH_AUTHORIZE_IP",
    60,
    MINUTE_MS,
);
pub const CONSENT: Surface = surface(
    "auth.ucp-oauth.consent.user",
    "AUTH_UCP_OAUTH_CONSENT_USER",
    30,
    MINUTE_MS,
);

/// Hosted agents renew many people's tokens from a few addresses.
pub const TOKEN: Surface = surface(
    "auth.ucp-oauth.token.ip",
    "AUTH_UCP_OAUTH_TOKEN_IP",
    300,
    MINUTE_MS,
);

/// The surfaces under the rules this host's settings give them.
#[derive(Clone, Copy)]
pub struct Limits {
    pub register: Surface,
    pub authorize: Surface,
    pub consent: Surface,
    pub token: Surface,
}

impl Limits {
    pub fn of(hosted: &Hosted) -> Self {
        let configured = |it: Surface| Surface {
            limit: it.limit.configured(it.key, |name| hosted.setting(name)),
            ..it
        };
        Self {
            register: configured(REGISTER),
            authorize: configured(AUTHORIZE),
            consent: configured(CONSENT),
            token: configured(TOKEN),
        }
    }
}

impl Surface {
    /// Counts one request of `whom`, and has the answer where that is one too many.
    pub async fn refuses(&self, auth: &Pool, whom: &str) -> Result<Option<Answer>, Failed> {
        if self.limit.disabled {
            return Ok(None);
        }
        let whom = Some(js::trim(whom)).filter(|whom| !whom.is_empty());
        let key = format!("{}:{}", self.name, hashed(whom.unwrap_or("local")));
        let window = self.limit.window_ms as f64;
        let counted = rows::all(auth, COUNT, &[Bind::Text(&key), Bind::Real(window)]).await?;
        let of = |column: &str| counted.first().and_then(|row| row[column].as_i64());
        let (attempts, seconds) = of("attempts")
            .zip(of("retry_after_seconds"))
            .ok_or_else(rows::unread)?;
        if attempts == 1 {
            // It is counted by now. The next window clears what this one could not.
            let _ = rows::all(auth, DELETE_ENDED, &[]).await;
        }
        Ok((attempts > i64::from(self.limit.max)).then(|| {
            let status = StatusCode::TOO_MANY_REQUESTS;
            let mut answer = refused(status, "temporarily_unavailable", TOO_MANY);
            let wait = (header::RETRY_AFTER, HeaderValue::from(seconds));
            answer.headers.push(wait);
            answer
        }))
    }
}
