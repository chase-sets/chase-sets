//! What a client that acts for an account is given, and how long it is good for. The APIs that give it share this.

use chase_sets_api_mounts::{Failed, coerce};
use chase_sets_projection_runner::js;

pub const ACCESS_LASTS: &str = "UCP_OAUTH_ACCESS_TOKEN_TTL_MS";
pub const REFRESH_LASTS: &str = "UCP_OAUTH_REFRESH_TOKEN_TTL_MS";
pub const CODE_LASTS: &str = "UCP_OAUTH_AUTHORIZATION_CODE_TTL_MS";

/// Whether an account's first proof of its address ended what was given for it earlier.
pub const ENDED: &str = "SELECT 1 FROM auth_first_contact_proofs
     WHERE user_id = $1 AND ended_earlier AND ($2::timestamptz IS NULL OR proven_at >= $2::timestamptz)";

/// How long what is given to a client is good for, in milliseconds.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Lifetimes {
    pub access_ms: i64,
    pub refresh_ms: i64,
    pub code_ms: i64,
}

impl Lifetimes {
    /// `getBoundedDurationEnv` of each. None where a setting is no number or out of bounds: the TypeScript
    /// API does not start then.
    pub fn of<'a>(setting: impl Fn(&str) -> Option<&'a str>) -> Option<Self> {
        const MINUTE_MS: i64 = 60 * 1000;
        const DAY_MS: i64 = 24 * 60 * MINUTE_MS;
        let read = |name: &str, usual: i64, least: i64, most: i64| {
            let given = setting(name)
                .map(js::trim)
                .filter(|given| !given.is_empty());
            let Some(given) = given else {
                return Some(usual);
            };
            let given = coerce::number_of(given);
            let is_within = (least as f64..=most as f64).contains(&given);
            is_within.then_some(given as i64)
        };
        Some(Self {
            access_ms: read(ACCESS_LASTS, 60 * MINUTE_MS, 5 * MINUTE_MS, DAY_MS)?,
            refresh_ms: read(REFRESH_LASTS, 30 * DAY_MS, DAY_MS, 90 * DAY_MS)?,
            code_ms: read(CODE_LASTS, 5 * MINUTE_MS, MINUTE_MS / 2, 15 * MINUTE_MS)?,
        })
    }
}

/// `issueOpaqueToken`
pub fn opaque(kind: &str) -> Result<String, Failed> {
    let mut bytes = [0; 18];
    getrandom::fill(&mut bytes).map_err(|_| Failed("no randomness".into()))?;
    let rest: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(format!("{kind}_{rest}"))
}
