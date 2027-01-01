//! An eBay user as Channels keeps one (`createEbaySubjectCipher`): a fingerprint to find them by, and their id sealed.
use crate::Keyring;
use ring::hmac;
use serde_json::json;
use zeroize::Zeroizing;

/// The key that only fingerprints are made with, so they stay the same when the others change.
pub(crate) const ROOT: &str = "ebay-subject-root-v1";

/// An eBay user's id as it is stored.
pub struct SealedSubject {
    pub key_id: String,
    pub fingerprint: String,
    pub iv: Vec<u8>,
    pub ciphertext: Vec<u8>,
    pub tag: Vec<u8>,
}

/// `assertEbaySubject`
pub fn is_subject(text: &str) -> bool {
    (1..=1024).contains(&text.len()) && !text.contains('\0')
}

/// What makes the fingerprints of one root key.
pub(crate) fn fingerprints(root: &[u8]) -> Option<hmac::Key> {
    let salt = ring::hkdf::Salt::new(ring::hkdf::HKDF_SHA256, b"channels.ebay-subject/v1");
    let derived = salt.extract(root);
    let derived = derived.expand(&[b"fingerprint"], hmac::HMAC_SHA256);
    derived.ok().map(hmac::Key::from)
}

/// What a sealed id is bound to, so it opens for no other notice or key.
fn aad(binding: &str, key_id: &str) -> String {
    json!(["EbaySubjectEnvelope/v1", binding, key_id]).to_string()
}

impl Keyring {
    /// None for what is no id, and where the root key is not here.
    pub fn fingerprint(&self, user: &str) -> Option<String> {
        let key = self.fingerprints.as_ref().filter(|_| is_subject(user))?;
        let digest = hmac::sign(key, user.as_bytes());
        let digest = digest.as_ref().iter().map(|byte| format!("{byte:02x}"));
        Some(format!("v1:{ROOT}:{}", digest.collect::<String>()))
    }

    /// An id, sealed for what `binding` names. The root key seals nothing.
    pub fn seal_subject(&self, binding: &str, user: &str) -> Option<SealedSubject> {
        let fingerprint = self.fingerprint(user)?;
        if self.active == ROOT {
            return None;
        }
        let bytes = Zeroizing::new(user.as_bytes().to_vec());
        let sealed = self.seal(&self.active, aad(binding, &self.active), bytes)?;
        Some(SealedSubject {
            key_id: self.active.clone(),
            fingerprint,
            iv: sealed.iv,
            ciphertext: sealed.ciphertext,
            tag: sealed.tag,
        })
    }

    /// The id a stored row holds. None where a key is missing here, and for a row that is not what it says.
    pub fn open_subject(&self, binding: &str, sealed: &SealedSubject) -> Option<Zeroizing<String>> {
        let mut bytes = Zeroizing::new([&sealed.ciphertext[..], &sealed.tag].concat());
        let aad = aad(binding, &sealed.key_id);
        let plain = self.unsealed(&sealed.key_id, aad, &sealed.iv, &sealed.tag, &mut bytes)?;
        let user = std::str::from_utf8(plain).ok()?;
        // As `TextDecoder` reads it.
        let user = Zeroizing::new(user.strip_prefix('\u{feff}').unwrap_or(user).to_owned());
        (self.fingerprint(&user)? == sealed.fingerprint).then_some(user)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine, engine::general_purpose::STANDARD};

    fn keyring(active: &str, names: &[&str]) -> Keyring {
        let keys = names.iter().enumerate().map(|(at, name)| {
            let key = STANDARD.encode([at as u8 + 1; 32]);
            json!({ "keyId": name, "keyBase64": key })
        });
        let keys: Vec<_> = keys.collect();
        let json = json!({ "activeKeyId": active, "keys": keys }).to_string();
        Keyring::read(Some(&json)).ok().flatten().unwrap()
    }

    /// The expected one is Node 24's, of the root key of 32 bytes that are 1.
    #[test]
    fn a_fingerprint_is_the_one_the_typescript_makes() {
        let keys = keyring("old", &[ROOT, "old"]);
        assert_eq!(
            keys.fingerprint("synthetic-secret-subject-marker")
                .as_deref(),
            Some(
                "v1:ebay-subject-root-v1:9e6bee9097e5e2a039c0ae4024e05e2dd16407a059c681878fbd414ab184b3c9"
            )
        );
        assert_eq!(keys.fingerprint(""), None);
        assert_eq!(keys.fingerprint("a\0"), None);
        assert_eq!(keys.fingerprint(&"a".repeat(1025)), None);
        assert_eq!(keyring("old", &["old"]).fingerprint("a"), None);
    }

    #[test]
    fn an_id_opens_only_for_what_it_was_sealed_for() {
        let keys = keyring("old", &[ROOT, "old", "new"]);
        let sealed = keys.seal_subject("n", "\u{e9} user").unwrap();
        assert_eq!(sealed.key_id, "old");
        let opened = |keys: &Keyring, binding: &str, sealed: &SealedSubject| {
            keys.open_subject(binding, sealed).map(|it| it.to_string())
        };
        assert_eq!(opened(&keys, "n", &sealed).as_deref(), Some("\u{e9} user"));
        assert_eq!(opened(&keys, "m", &sealed), None);
        assert_eq!(
            opened(&keyring("new", &[ROOT, "other", "new"]), "n", &sealed),
            None
        );
        let changed = |change: fn(&mut SealedSubject)| {
            let mut sealed = keys.seal_subject("n", "a").unwrap();
            change(&mut sealed);
            opened(&keys, "n", &sealed)
        };
        assert_eq!(changed(|_| {}).as_deref(), Some("a"));
        assert_eq!(changed(|it| it.tag[0] ^= 1), None);
        assert_eq!(changed(|it| it.fingerprint.push('0')), None);
        assert_eq!(changed(|it| it.key_id = "new".into()), None);
        assert!(
            keyring(ROOT, &[ROOT, "old"])
                .seal_subject("n", "a")
                .is_none()
        );
    }
}
