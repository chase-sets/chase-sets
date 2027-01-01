//! A stored credential: what its row says of it, and the tokens sealed in it
//! (`credentials/domain/codecs.ts`).
use chase_sets_projection_runner::time::{self, Parsed};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::json;
use zeroize::Zeroizing;

pub(crate) const FORMAT: &str = "ChannelOAuthTokenSet/v1";
pub(crate) const VERSION: &str = "ChannelCredentialEnvelope/v1";
pub(crate) const KIND: &str = "oauth-token-set";
/// The most bytes a token set may take.
pub(crate) const LARGEST: usize = 32768;
/// The most bytes one token may take.
const TOKEN: usize = 16384;

/// What a stored credential says of itself (`ChannelCredentialEnvelope`). Its
/// version, kind and format have one value each, which the table holds them to.
#[derive(Clone, PartialEq, Eq)]
pub struct Envelope {
    pub row_id: String,
    pub provider: String,
    pub environment: String,
    pub account: String,
    pub connection: String,
    /// Raised when a token changes, so it names the grant a caller read.
    pub generation: i64,
    /// Raised by every rewrite.
    pub revision: i64,
    pub key_id: String,
    pub created_at: String,
    pub updated_at: String,
}

impl Envelope {
    /// `encodeEnvelopeAad`: what the ciphertext is bound to, so it opens for no
    /// other row, account, Connection or generation.
    pub(crate) fn aad(&self) -> String {
        json!([
            VERSION,
            self.row_id,
            KIND,
            self.provider,
            self.environment,
            self.account,
            self.connection,
            FORMAT,
            self.generation,
            self.revision,
            self.key_id,
            self.created_at,
            self.updated_at,
        ])
        .to_string()
    }
}

pub struct Sealed {
    pub iv: Vec<u8>,
    pub ciphertext: Vec<u8>,
    pub tag: Vec<u8>,
}

/// `ChannelOAuthTokenSet`, whose fields are in the order it is stored in.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TokenSet {
    format: String,
    pub access_token: Zeroizing<String>,
    pub refresh: Refresh,
    pub access_expires_at: Option<String>,
    pub issued_at: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Refresh {
    Absent,
    #[serde(rename_all = "camelCase")]
    Present {
        token: Zeroizing<String>,
        expires_at: Option<String>,
    },
}

/// eBay's answer to a refresh or to a seller who signed in. The last two fields come
/// together, when it gives a refresh token to use from then on, or not at all.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Answer {
    access_token: Zeroizing<String>,
    expires_in: f64,
    token_type: String,
    #[serde(default, deserialize_with = "given")]
    refresh_token: Option<Zeroizing<String>>,
    #[serde(default, deserialize_with = "given")]
    refresh_token_expires_in: Option<f64>,
}

/// A field that is there, which null does not stand in for.
fn given<'de, D: Deserializer<'de>, T: Deserialize<'de>>(field: D) -> Result<Option<T>, D::Error> {
    T::deserialize(field).map(Some)
}

impl TokenSet {
    /// What these tokens become with eBay's `answer` to their refresh, which was read
    /// at `now`, in milliseconds (`parseRefreshResponse`). None for one that is refused
    /// or could not be stored.
    pub(crate) fn renewed(&self, answer: &[u8], now: i64) -> Option<Self> {
        Self::given(answer, now, Some(&self.refresh))
    }

    /// What eBay gives a seller who signed in (`parseTokenResponse`), which has a refresh
    /// token of its own.
    pub(crate) fn first(answer: &[u8], now: i64) -> Option<Self> {
        Self::given(answer, now, None)
    }

    fn given(answer: &[u8], now: i64, kept: Option<&Refresh>) -> Option<Self> {
        // serde would take a list of the values as well.
        if answer.trim_ascii_start().first() != Some(&b'{') {
            return None;
        }
        let answer: Answer = serde_json::from_slice(answer).ok()?;
        let until = |seconds: f64| {
            let whole = seconds.fract() == 0.0 && (1.0..=315_360_000.0).contains(&seconds);
            whole.then(|| time::iso(now + seconds as i64 * 1000))?
        };
        let sent = |token: &str| usable(token) && !token.contains(|c| c < ' ');
        let refresh = match (answer.refresh_token, answer.refresh_token_expires_in) {
            (None, None) => kept?.clone(),
            (Some(token), Some(lasts)) if sent(&token) => Refresh::Present {
                token,
                expires_at: Some(until(lasts)?),
            },
            _ => return None,
        };
        if answer.token_type != "User Access Token" || !sent(&answer.access_token) {
            return None;
        }
        let renewed = Self {
            format: FORMAT.into(),
            access_token: answer.access_token,
            refresh,
            access_expires_at: Some(until(answer.expires_in)?),
            issued_at: time::iso(now)?,
        };
        renewed.encode().is_some().then_some(renewed)
    }

    /// When these were issued and when the access token ends, in milliseconds.
    pub fn access(&self) -> Option<(i64, i64)> {
        let ends = instant(self.access_expires_at.as_deref()?)?;
        Some((instant(&self.issued_at)?, ends))
    }

    /// Whether either token differs, and not only its times.
    pub fn differs(&self, from: &Self) -> bool {
        let refresh = |tokens: &Self| match &tokens.refresh {
            Refresh::Absent => None,
            Refresh::Present { token, .. } => Some(token.clone()),
        };
        self.access_token != from.access_token || refresh(self) != refresh(from)
    }

    /// `decodeTokenSet`. None for anything but the exact bytes `encode` writes. A stored
    /// credential that this refuses is damaged, and its seller is asked to renew access.
    pub fn decode(bytes: &[u8]) -> Option<Self> {
        let tokens: Self = serde_json::from_slice(bytes).ok()?;
        (tokens.encode()?.as_slice() == bytes).then_some(tokens)
    }

    /// `encodeTokenSet`. None for a set it refuses.
    pub fn encode(&self) -> Option<Zeroizing<Vec<u8>>> {
        let expiry = |at: &Option<String>| at.as_deref().is_none_or(|at| instant(at).is_some());
        let refresh = match &self.refresh {
            Refresh::Absent => true,
            Refresh::Present { token, expires_at } => usable(token) && expiry(expires_at),
        };
        let valid = self.format == FORMAT
            && usable(&self.access_token)
            && refresh
            && expiry(&self.access_expires_at)
            && instant(&self.issued_at).is_some();
        let bytes = Zeroizing::new(serde_json::to_vec(self).ok()?);
        (valid && bytes.len() <= LARGEST).then_some(bytes)
    }

    /// The refresh token, unless it is past its time at `now`, in milliseconds.
    pub fn refresh_token(&self, now: i64) -> Option<&str> {
        let Refresh::Present { token, expires_at } = &self.refresh else {
            return None;
        };
        let ends = expires_at.as_deref().map(instant);
        ends.is_none_or(|ends| ends.is_some_and(|ends| ends > now))
            .then_some(token)
    }
}

fn usable(token: &str) -> bool {
    (1..=TOKEN).contains(&token.len()) && !token.contains('\0')
}

/// `assertCredentialInstant`, in milliseconds. It also takes a year before 1000
/// and a fraction of more than nine digits. Nothing writes either, and here they
/// are refused.
pub(crate) fn instant(text: &str) -> Option<i64> {
    match time::parse(text) {
        Parsed::Ms(ms) if matches!(text.as_bytes().get(10), Some(b'T' | b't')) => Some(ms),
        _ => None,
    }
}
