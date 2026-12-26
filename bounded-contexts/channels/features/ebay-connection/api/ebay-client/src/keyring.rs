//! The keys sellers' credentials are sealed with (`parseSecretEnvelopeKeyring`,
//! `openSecretEnvelope`, `sealSecretEnvelope`).
use crate::{Envelope, Invalid, Sealed, TokenSet, credential::LARGEST};
use base64::{Engine, engine::general_purpose::STANDARD};
use ring::{
    aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey},
    rand::{SystemRandom, generate},
};
use serde::Deserialize;
use serde_json::Value;
use zeroize::Zeroizing;

const TAG: usize = 16;

pub struct Keyring {
    active: String,
    keys: Vec<(String, LessSafeKey)>,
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
        for NamedKey { key_id, key_base64 } in named.keys {
            // Strict, so one key has one spelling.
            let bytes = Zeroizing::new(STANDARD.decode(key_base64.as_bytes()).ok()?);
            if !key_name(&key_id) || keys.iter().any(|(id, _)| *id == key_id) {
                return None;
            }
            // Refuses any length but 32.
            let key = UnboundKey::new(&AES_256_GCM, &bytes).ok()?;
            keys.push((key_id, LessSafeKey::new(key)));
        }
        let ring = Self {
            active: named.active_key_id,
            keys,
        };
        ring.key(&ring.active)?;
        Some(ring)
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
        let after = Envelope {
            generation: envelope.generation + i64::from(tokens.differs(before)),
            revision: envelope.revision + 1,
            key_id: self.active.clone(),
            updated_at: at.to_owned(),
            ..envelope.clone()
        };
        let iv: [u8; NONCE_LEN] = generate(&SystemRandom::new()).ok()?.expose();
        let mut bytes = tokens.encode()?;
        let tag = self.key(&after.key_id)?.seal_in_place_separate_tag(
            Nonce::assume_unique_for_key(iv),
            Aad::from(after.aad()),
            &mut bytes,
        );
        let sealed = Sealed {
            iv: iv.to_vec(),
            tag: tag.ok()?.as_ref().to_vec(),
            ciphertext: bytes.to_vec(),
        };
        Some((after, sealed))
    }

    /// The tokens a stored credential holds (`decrypt`), or why it gives none. It is
    /// damaged where its length is impossible, or where it opens and holds no tokens.
    pub fn open(&self, envelope: &Envelope, sealed: &Sealed) -> Result<TokenSet, Closed> {
        if !(1..=LARGEST).contains(&sealed.ciphertext.len()) {
            return Err(Closed::Damaged);
        }
        let mut bytes = Zeroizing::new([sealed.ciphertext.as_slice(), &sealed.tag].concat());
        let plain = self.unseal(envelope, sealed, &mut bytes);
        TokenSet::decode(plain.ok_or(Closed::Unavailable)?).ok_or(Closed::Damaged)
    }

    fn unseal<'a>(
        &self,
        envelope: &Envelope,
        sealed: &Sealed,
        bytes: &'a mut [u8],
    ) -> Option<&'a [u8]> {
        let key = self.key(&envelope.key_id)?;
        let nonce = Nonce::try_assume_unique_for_key(&sealed.iv).ok()?;
        if sealed.tag.len() != TAG {
            return None;
        }
        let plain = key.open_in_place(nonce, Aad::from(envelope.aad()), bytes);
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
