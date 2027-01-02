//! The keys sellers' credentials are sealed with (`parseSecretEnvelopeKeyring`,
//! `openSecretEnvelope`, `sealSecretEnvelope`).
use crate::{Envelope, Invalid, Sealed, TokenSet, credential::LARGEST, subject};
use base64::{Engine, engine::general_purpose::STANDARD};
use ring::{
    aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey},
    hmac,
    rand::{SystemRandom, generate},
};
use serde::Deserialize;
use serde_json::Value;
use zeroize::Zeroizing;

const TAG: usize = 16;

pub struct Keyring {
    pub(crate) active: String,
    keys: Vec<(String, LessSafeKey)>,
    /// None where the key that eBay users are found by is not among them.
    pub(crate) fingerprints: Option<hmac::Key>,
}

/// Why a stored credential gives no tokens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Closed {
    /// No key cures it: the seller has to give access again.
    Damaged,
    /// A key that is missing or wrong here could explain it.
    Unavailable,
}

/// Every field is asked for and no other is taken, and serde refuses a name that
/// is given twice, as the incumbent does.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Named {
    active_key_id: String,
    keys: Vec<NamedKey>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NamedKey {
    key_id: String,
    key_base64: Zeroizing<String>,
}

impl Keyring {
    /// None where the deployment has no keyring.
    pub fn read(json: Option<&str>) -> Result<Option<Self>, Invalid> {
        let Some(json) = json.filter(|json| !json.is_empty()) else {
            return Ok(None);
        };
        Self::parse(json).map(Some).ok_or(Invalid)
    }

    fn parse(json: &str) -> Option<Self> {
        if json.len() > 16384 || !objects(json) {
            return None;
        }
        let named: Named = serde_json::from_str(json).ok()?;
        if !(1..=32).contains(&named.keys.len()) {
            return None;
        }
        let mut keys: Vec<(String, LessSafeKey)> = Vec::with_capacity(named.keys.len());
        let mut fingerprints = None;
        for NamedKey { key_id, key_base64 } in named.keys {
            // Strict, so one key has one spelling.
            let bytes = Zeroizing::new(STANDARD.decode(key_base64.as_bytes()).ok()?);
            if !key_name(&key_id) || keys.iter().any(|(id, _)| *id == key_id) {
                return None;
            }
            // Refuses any length but 32.
            let key = UnboundKey::new(&AES_256_GCM, &bytes).ok()?;
            if key_id == subject::ROOT {
                fingerprints = Some(subject::fingerprints(&bytes)?);
            }
            keys.push((key_id, LessSafeKey::new(key)));
        }
        let ring = Self {
            active: named.active_key_id,
            keys,
            fingerprints,
        };
        ring.key(&ring.active)?;
        Some(ring)
    }

    /// Whether what a key of this name sealed can be opened here.
    pub fn has(&self, id: &str) -> bool {
        self.key(id).is_some()
    }

    fn key(&self, id: &str) -> Option<&LessSafeKey> {
        self.keys
            .iter()
            .find(|(name, _)| name == id)
            .map(|(_, key)| key)
    }

    /// Seals `tokens` for the row that held `before`, with the key that everything is
    /// sealed with now, and says what its row then says of it. A token that changed
    /// begins the next generation.
    pub fn reseal(
        &self,
        envelope: &Envelope,
        before: &TokenSet,
        tokens: &TokenSet,
        at: &str,
    ) -> Option<(Envelope, Sealed)> {
        self.supersede(envelope, tokens, at, tokens.differs(before))
    }

    /// Seals `tokens` for a row whatever it held, which begins the next generation if `is_new`.
    pub(crate) fn supersede(
        &self,
        envelope: &Envelope,
        tokens: &TokenSet,
        at: &str,
        is_new: bool,
    ) -> Option<(Envelope, Sealed)> {
        let after = Envelope {
            generation: envelope.generation + i64::from(is_new),
            revision: envelope.revision + 1,
            key_id: self.active.clone(),
            updated_at: at.to_owned(),
            ..envelope.clone()
        };
        let sealed = self.seal_tokens(&after, tokens)?;
        Some((after, sealed))
    }

    /// Seals `tokens` for the row that `envelope` names.
    pub(crate) fn seal_tokens(&self, envelope: &Envelope, tokens: &TokenSet) -> Option<Sealed> {
        self.seal(&envelope.key_id, envelope.aad(), tokens.encode()?)
    }

    /// Seals with a key of this name (`sealSecretEnvelope`).
    pub(crate) fn seal(
        &self,
        key_id: &str,
        aad: String,
        mut bytes: Zeroizing<Vec<u8>>,
    ) -> Option<Sealed> {
        let iv: [u8; NONCE_LEN] = generate(&SystemRandom::new()).ok()?.expose();
        let nonce = Nonce::assume_unique_for_key(iv);
        let key = self.key(key_id)?;
        let tag = key.seal_in_place_separate_tag(nonce, Aad::from(aad), &mut bytes);
        Some(Sealed {
            iv: iv.to_vec(),
            tag: tag.ok()?.as_ref().to_vec(),
            ciphertext: bytes.to_vec(),
        })
    }

    /// The tokens a stored credential holds (`decrypt`), or why it gives none. It is
    /// damaged where its length is impossible, or where it opens and holds no tokens.
    pub fn open(&self, envelope: &Envelope, sealed: &Sealed) -> Result<TokenSet, Closed> {
        if !(1..=LARGEST).contains(&sealed.ciphertext.len()) {
            return Err(Closed::Damaged);
        }
        let mut bytes = Zeroizing::new([sealed.ciphertext.as_slice(), &sealed.tag].concat());
        let (key_id, aad) = (&envelope.key_id, envelope.aad());
        let plain = self.unsealed(key_id, aad, &sealed.iv, &sealed.tag, &mut bytes);
        TokenSet::decode(plain.ok_or(Closed::Unavailable)?).ok_or(Closed::Damaged)
    }

    /// Opens what `bytes` holds, its tag at the end (`openSecretEnvelope`).
    pub(crate) fn unsealed<'a>(
        &self,
        key_id: &str,
        aad: String,
        iv: &[u8],
        tag: &[u8],
        bytes: &'a mut [u8],
    ) -> Option<&'a [u8]> {
        let key = self.key(key_id)?;
        let nonce = Nonce::try_assume_unique_for_key(iv).ok()?;
        if tag.len() != TAG {
            return None;
        }
        let plain = key.open_in_place(nonce, Aad::from(aad), bytes);
        plain.ok().map(|plain| &*plain)
    }
}

/// Whether the keyring and each of its keys are objects. serde would take a list
/// of the values as well.
fn objects(json: &str) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(json) else {
        return false;
    };
    value.is_object()
        && value["keys"]
            .as_array()
            .is_some_and(|keys| keys.iter().all(Value::is_object))
}

fn key_name(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}
