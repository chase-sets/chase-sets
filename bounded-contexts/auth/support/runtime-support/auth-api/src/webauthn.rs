//! Whether a passkey signed what it was asked to sign: `verifyAuthenticationResponse` of SimpleWebAuthn 13.3.2, as
//! `verifyPasskeyAuthentication` of `support/auth-support/webauthn.ts` calls it, check by check and in its order.
//!
//! This file alone decides it. The signature is checked by `ring`. Whatever is not written the one way WebAuthn
//! writes it is refused, where the TypeScript reads some of it all the same.

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use chase_sets_api_mounts::coerce;
use ciborium::Value as Cbor;
use ring::{
    agreement::{self, ECDH_P256, EphemeralPrivateKey},
    rand::SystemRandom,
    signature::{
        ECDSA_P256_SHA256_ASN1, RSA_PKCS1_2048_8192_SHA256, RsaPublicKeyComponents,
        UnparsedPublicKey,
    },
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

/// More than any authenticator says of itself.
pub(crate) const MOST_BYTES: usize = 1 << 16;

/// What a text may begin with to say how it is written. No JSON begins with it.
const MARK: &[u8] = "\u{feff}".as_bytes();

/// What was asked for, and of which site.
#[derive(Clone, Copy, Debug)]
pub struct Asked<'a> {
    pub challenge: &'a str,
    pub origin: &'a str,
    /// The site's host, which a passkey belongs to.
    pub host: &'a str,
}

/// The passkey as Auth has it.
#[derive(Clone, Copy, Debug)]
pub struct Known<'a> {
    pub id: &'a str,
    pub public_key: &'a str,
    pub sign_count: i64,
}

/// What the passkey says of itself, once it is known to be the one.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Used {
    pub sign_count: u32,
    pub device: &'static str,
    pub is_backed_up: bool,
}

/// The check that refused, for the log and the tests. Whoever signs in is told the same for each.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Unfit {
    Response,
    StoredKey,
    Id,
    RawId,
    Kind,
    ClientData,
    Ceremony,
    Challenge,
    Origin,
    Within,
    AuthenticatorData,
    Signature,
    UserHandle,
    TokenBinding,
    Host,
    UserPresence,
    UserVerification,
    Counter,
    Backup,
    Signed,
    /// Of a new one: that none was made, one of a kind that cannot be used, or what is said of who made it.
    Credential,
    PublicKey,
    Attestation,
    Label,
}

/// `parseWebAuthnResponse`: an object, or the JSON text of one.
pub fn response(sent: Option<&Value>) -> Option<Value> {
    let response = match sent? {
        Value::String(text) => serde_json::from_str(text).ok()?,
        response => response.clone(),
    };
    response.is_object().then_some(response)
}

pub fn verify(sent: Option<&Value>, asked: Asked<'_>, known: Known<'_>) -> Result<Used, Unfit> {
    let sent = response(sent).ok_or(Unfit::Response)?;
    let key = Key::stored(known.public_key).ok_or(Unfit::StoredKey)?;
    must(!known.id.is_empty() && sent["id"] == known.id, Unfit::Id)?;
    must(sent["rawId"] == known.id, Unfit::RawId)?;
    must(sent["type"] == "public-key", Unfit::Kind)?;

    let said = &sent["response"];
    let (client_bytes, client) = client(said, "webauthn.get", asked)?;

    let authenticator_bytes = bytes(&said["authenticatorData"]).ok_or(Unfit::AuthenticatorData)?;
    let signature = bytes(&said["signature"]).ok_or(Unfit::Signature)?;
    let handle = &said["userHandle"];
    must(handle.is_null() || handle.is_string(), Unfit::UserHandle)?;
    let binding = &client["tokenBinding"];
    let statuses = ["present", "supported", "notSupported"];
    let is_known = statuses.iter().any(|status| binding["status"] == *status);
    must(binding.is_null() || is_known, Unfit::TokenBinding)?;

    let authenticator = Authenticator::read(&authenticator_bytes);
    let authenticator = authenticator.ok_or(Unfit::AuthenticatorData)?;
    let host = Sha256::digest(asked.host);
    must(authenticator.host == host.as_slice(), Unfit::Host)?;
    must(authenticator.has(USER_PRESENT), Unfit::UserPresence)?;
    must(authenticator.has(USER_VERIFIED), Unfit::UserVerification)?;

    // Both stay at zero where the passkey does not count.
    let count = i64::from(authenticator.sign_count);
    let does_not_count = count == 0 && known.sign_count <= 0;
    must(does_not_count || count > known.sign_count, Unfit::Counter)?;
    let (is_synced, is_backed_up) = (authenticator.has(SYNCED), authenticator.has(BACKED_UP));
    must(is_synced || !is_backed_up, Unfit::Backup)?;

    let used = Used {
        sign_count: authenticator.sign_count,
        device: authenticator.device(),
        is_backed_up,
    };
    let signed = [&authenticator_bytes[..], &Sha256::digest(&client_bytes)].concat();
    must(key.signed(&signed, &signature), Unfit::Signed)?;
    Ok(used)
}

/// What a check found, if it refused nothing. Which one refused is logged, without anything that was sent.
pub(crate) fn passed<T>(ceremony: &'static str, checked: Result<T, Unfit>) -> Option<T> {
    let refused = |unfit: &Unfit| {
        tracing::info!(
            r#type = "auth.passkey.refused",
            ceremony,
            check = ?unfit,
            "Passkey refused."
        );
    };
    checked.inspect_err(refused).ok()
}

pub(crate) fn must(is_so: bool, unfit: Unfit) -> Result<(), Unfit> {
    if is_so { Ok(()) } else { Err(unfit) }
}

/// What the browser says it was asked, and by which site, as it sent it and as it reads.
pub(crate) fn client(
    said: &Value,
    ceremony: &str,
    asked: Asked<'_>,
) -> Result<(Vec<u8>, Value), Unfit> {
    let sent = bytes(&said["clientDataJSON"]).ok_or(Unfit::ClientData)?;
    must(!sent.starts_with(MARK), Unfit::ClientData)?;
    let client = coerce::parse(&sent).ok_or(Unfit::ClientData)?;
    must(client["type"] == ceremony, Unfit::Ceremony)?;
    must(client["challenge"] == asked.challenge, Unfit::Challenge)?;
    must(client["origin"] == asked.origin, Unfit::Origin)?;
    // `isFromAnotherSitesFrame`
    let within = client.get("crossOrigin").is_some_and(|it| *it != false);
    must(!within && client.get("topOrigin").is_none(), Unfit::Within)?;
    Ok((sent, client))
}

pub(crate) fn bytes(member: &Value) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(member.as_str()?).ok()
}

pub(crate) const USER_PRESENT: u8 = 1;
pub(crate) const USER_VERIFIED: u8 = 1 << 2;
pub(crate) const SYNCED: u8 = 1 << 3;
pub(crate) const BACKED_UP: u8 = 1 << 4;
pub(crate) const HAS_CREDENTIAL: u8 = 1 << 6;
const HAS_EXTENSIONS: u8 = 1 << 7;

/// `parseAuthenticatorData`
pub(crate) struct Authenticator<'a> {
    pub host: [u8; 32],
    flags: u8,
    pub sign_count: u32,
    /// Its id for the passkey and the public key, where it has just made one.
    pub credential: Option<(&'a [u8], &'a [u8])>,
}

impl<'a> Authenticator<'a> {
    pub fn read(bytes: &'a [u8]) -> Option<Self> {
        let bytes = (bytes.len() <= MOST_BYTES).then_some(bytes)?;
        let (host, rest) = bytes.split_first_chunk()?;
        let ([flags], rest) = rest.split_first_chunk()?;
        let (sign_count, mut rest) = rest.split_first_chunk()?;
        let mut read = Self {
            host: *host,
            flags: *flags,
            sign_count: u32::from_be_bytes(*sign_count),
            credential: None,
        };
        if read.has(HAS_CREDENTIAL) {
            let (_model, after) = rest.split_first_chunk::<16>()?;
            let (length, after) = after.split_first_chunk()?;
            let (id, after) = after.split_at_checked(u16::from_be_bytes(*length).into())?;
            rest = map(after)?.1;
            read.credential = Some((id, &after[..after.len() - rest.len()]));
        }
        if read.has(HAS_EXTENSIONS) {
            rest = map(rest)?.1;
        }
        rest.is_empty().then_some(read)
    }

    pub fn has(&self, flag: u8) -> bool {
        self.flags & flag != 0
    }

    /// `credentialDeviceType`
    pub fn device(&self) -> &'static str {
        match self.has(SYNCED) {
            true => "multiDevice",
            false => "singleDevice",
        }
    }
}

pub(crate) type Members = Vec<(Cbor, Cbor)>;

/// The map that `bytes` begin with, and what follows it. It has to be written the shortest way, which is the one
/// way every authenticator writes it, and may name nothing twice.
pub(crate) fn map(bytes: &[u8]) -> Option<(Members, &[u8])> {
    let mut rest = bytes;
    let read: Cbor = ciborium::from_reader(&mut rest).ok()?;
    let mut again = Vec::new();
    ciborium::into_writer(&read, &mut again).ok()?;
    let is_plain = names_once(&read) && bytes[..bytes.len() - rest.len()] == again;
    let members = read.into_map().ok().filter(|_| is_plain)?;
    Some((members, rest))
}

fn names_once(value: &Cbor) -> bool {
    match value {
        Cbor::Array(values) => values.iter().all(names_once),
        Cbor::Tag(_, value) => names_once(value),
        // What names something already is looked up, so that many names take no longer than they are long.
        Cbor::Map(members) => {
            let (mut numbers, mut texts) = (BTreeSet::new(), BTreeSet::new());
            members.iter().all(|(name, value)| {
                let is_new = match name {
                    Cbor::Integer(name) => numbers.insert(i128::from(*name)),
                    Cbor::Text(name) => texts.insert(name.as_str()),
                    _ => false,
                };
                is_new && names_once(value)
            })
        }
        _ => true,
    }
}

/// A public key as COSE writes it. The sign-up pages ask the browser for these two kinds and for no other.
#[derive(Debug)]
pub(crate) enum Key {
    /// ES256: ECDSA on P-256 with SHA-256. The point is written uncompressed.
    Es256([u8; 65]),
    /// RS256: RSASSA-PKCS1-v1_5 with SHA-256, of at least 2,048 bits.
    Rs256 { n: Vec<u8>, e: Vec<u8> },
}

impl Key {
    fn stored(stored: &str) -> Option<Self> {
        Self::read(&URL_SAFE_NO_PAD.decode(stored).ok()?)
    }

    pub fn read(bytes: &[u8]) -> Option<Self> {
        let (members, rest) = map(bytes)?;
        let member = |name: i64| {
            let mut members = members.iter();
            members
                .find(|(key, _)| *key == Cbor::from(name))
                .map(|(_, value)| value)
        };
        let number = |name| i64::try_from(member(name)?.as_integer()?).ok();
        let bytes = |name| member(name)?.as_bytes().cloned();
        let (kind, algorithm) = (number(1)?, number(3)?);
        if !rest.is_empty() {
            return None;
        }
        match (kind, algorithm) {
            (2, -7) if number(-1)? == 1 => {
                let point = [vec![4], bytes(-2)?, bytes(-3)?];
                let is_whole = point[1].len() == 32 && point[2].len() == 32;
                let point = point.concat().try_into().ok();
                point.filter(|_| is_whole).map(Self::Es256)
            }
            (3, -257) => Some(Self::Rs256 {
                n: bytes(-1)?,
                e: bytes(-2)?,
            }),
            _ => None,
        }
    }

    /// As COSE numbers it.
    pub fn algorithm(&self) -> i64 {
        match self {
            Self::Es256(_) => -7,
            Self::Rs256 { .. } => -257,
        }
    }

    /// Whether `ring` takes this key, so that what it signs can be checked. It says so of a point only where
    /// something is agreed on with it.
    pub fn is_usable(&self) -> bool {
        match self {
            Self::Es256(point) => {
                let random = SystemRandom::new();
                let point = agreement::UnparsedPublicKey::new(&ECDH_P256, point);
                let own = EphemeralPrivateKey::generate(&ECDH_P256, &random);
                own.is_ok_and(|own| agreement::agree_ephemeral(own, &point, |_| ()).is_ok())
            }
            Self::Rs256 { n, e } => {
                let is_long = match n.len() {
                    256 => n[0] >= 0x80,
                    length => (257..=1024).contains(&length) && n[0] != 0,
                };
                is_long && n.last().is_some_and(|last| last % 2 == 1) && is_exponent(e)
            }
        }
    }

    pub fn signed(&self, message: &[u8], signature: &[u8]) -> bool {
        let checked = match self {
            Self::Es256(point) => {
                let key = UnparsedPublicKey::new(&ECDSA_P256_SHA256_ASN1, point);
                key.verify(message, signature)
            }
            Self::Rs256 { n, e } => {
                let key = RsaPublicKeyComponents { n, e };
                key.verify(&RSA_PKCS1_2048_8192_SHA256, message, signature)
            }
        };
        checked.is_ok()
    }
}

/// Odd, from 3 to 33 bits long, and written without a zero before it.
fn is_exponent(e: &[u8]) -> bool {
    let is_plain = (1..=5).contains(&e.len()) && e[0] != 0;
    let value = e
        .iter()
        .take(5)
        .fold(0_u64, |value, byte| value << 8 | u64::from(*byte));
    is_plain && value % 2 == 1 && (3..1 << 33).contains(&value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::{
        rand::SystemRandom,
        signature::{ECDSA_P256_SHA256_ASN1_SIGNING, EcdsaKeyPair, KeyPair},
    };
    use serde_json::json;

    const ASKED: Asked<'static> = Asked {
        challenge: "asked",
        origin: "https://market.test",
        host: "market.test",
    };

    /// Made once with a key that nobody kept: verified, synced and backed up, and it counts nothing.
    const RSA_KEY: &str = "\
        pAEDAzkBACBZAQCnEA1JnQYIwGiwAA231vD1raQjByGVAJbOLQdVH4Ji4yOubIVcKall_qAjNLHIE3oBhCDEaLz6\
        AwjJMNfwRgLBuZ1DCkTJa-N3xPC7cri3pNmB_GmiM70ouraiYE3nZYdZuF7_2QgFHxcxCbVWuhcCavjXWU2UqT5a\
        O6ILqOJGPugg53TdX6LHn7IAZImpDgOd1RjoahR8eSDj5eM0bRoRvEVASA6DbIVJOEaWJwta31oeAR9n1XCGpLV1\
        JzU9U04HmbWoMXZSVghRuIjJAI8VTdmlEMqPaT6hBio7IJYEJ0rCgF1q3Z2kKY3IeL0MpBvmaMLKBtCoyd7XsT26\
        nrkzIUMBAAE";
    const RSA_SIGNATURE: &str = "\
        lkyM3j6mPzWNnpK0ukLL77YKBLNKkzGYZc7233jYmg12P2dxYrJ5dnthqj56nHEUKedY47h1nQ5IpkrBIRcXdgxm\
        Qu1qYU0TI9gedzz6di68q_GfEpT8PZdLXkWxzKkACz8cL5QASFYCjbvrDjD5KwsnG5b89oEr_Ul0qBcl4yi_4PlZ\
        nd_TEkKBEp0Lx3_qLVjQ1BXP7bwIM-lI0xHAaWmSWUgzikf_oud1MTuTEIUEOuGb_uyeuWL3G2BR_dHFm9VXjyEP\
        K2vGo9O2jt4WkIB-LUN0e-adz5IfqEucSxr8v_J5pQqipjNgmCke4_oLxcMKRhqqngs0ZtDMF5DIRw";

    /// A passkey that signs what the test makes of it.
    struct Passkey {
        pair: EcdsaKeyPair,
        client: Value,
        host: &'static str,
        flags: u8,
        count: u32,
        rest: Vec<u8>,
        stored: i64,
    }

    impl Passkey {
        fn new() -> Self {
            let (kind, random) = (&ECDSA_P256_SHA256_ASN1_SIGNING, SystemRandom::new());
            let key = EcdsaKeyPair::generate_pkcs8(kind, &random).unwrap();
            Self {
                pair: EcdsaKeyPair::from_pkcs8(kind, key.as_ref(), &random).unwrap(),
                client: json!({
                    "type": "webauthn.get",
                    "challenge": "asked",
                    "origin": "https://market.test",
                }),
                host: "market.test",
                flags: USER_PRESENT | USER_VERIFIED,
                count: 8,
                rest: vec![],
                stored: 7,
            }
        }

        fn key(&self) -> Vec<u8> {
            let (x, y) = self.pair.public_key().as_ref()[1..].split_at(32);
            let start = [0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 32];
            [&start, x, &[0x22, 0x58, 32], y].concat()
        }

        fn sent(&self) -> Value {
            let client = self.client.to_string();
            let mut signed = Sha256::digest(self.host).to_vec();
            signed.push(self.flags);
            signed.extend(self.count.to_be_bytes());
            signed.extend(&self.rest);
            let authenticator = URL_SAFE_NO_PAD.encode(&signed);
            signed.extend(Sha256::digest(&client));
            let signature = self.pair.sign(&SystemRandom::new(), &signed).unwrap();
            json!({
                "id": "one",
                "rawId": "one",
                "type": "public-key",
                "response": {
                    "clientDataJSON": URL_SAFE_NO_PAD.encode(client),
                    "authenticatorData": authenticator,
                    "signature": URL_SAFE_NO_PAD.encode(signature),
                    "userHandle": "someone",
                },
            })
        }

        fn told(&self, sent: &Value) -> Result<Used, Unfit> {
            let key = URL_SAFE_NO_PAD.encode(self.key());
            let known = Known {
                id: "one",
                public_key: &key,
                sign_count: self.stored,
            };
            verify(Some(sent), ASKED, known)
        }

        fn used(&self) -> Result<Used, Unfit> {
            self.told(&self.sent())
        }
    }

    #[test]
    fn a_passkey_signs_what_it_was_asked() {
        let passkey = Passkey::new();
        let used = Used {
            sign_count: 8,
            device: "singleDevice",
            is_backed_up: false,
        };
        assert_eq!(passkey.used(), Ok(used));
        // As a form sends it.
        let text = Value::String(passkey.sent().to_string());
        assert_eq!(passkey.told(&text), Ok(used));
        // The incumbent drops a byte order mark from what the browser said, and takes none before the whole.
        let marked = Value::String(format!("\u{feff}{}", passkey.sent()));
        assert_eq!(passkey.told(&marked), Err(Unfit::Response));
        let client = URL_SAFE_NO_PAD.encode(format!("\u{feff}{}", passkey.client));
        let mut marked = passkey.sent();
        marked["response"]["clientDataJSON"] = client.into();
        assert_eq!(passkey.told(&marked), Err(Unfit::ClientData));
        let mut plain = passkey.sent();
        plain["response"]["userHandle"] = Value::Null;
        assert_eq!(passkey.told(&plain), Ok(used));
    }

    #[test]
    fn a_key_is_usable_only_where_its_signature_can_be_checked() {
        assert!(Key::stored(RSA_KEY).unwrap().is_usable());
        let key = |n: &[u8], e: &[u8]| Key::Rs256 {
            n: n.to_vec(),
            e: e.to_vec(),
        };
        let long = [0xff; 256];
        for e in [&[3][..], &[1, 0, 1], &[1, 0xff, 0xff, 0xff, 0xff]] {
            assert!(key(&long, e).is_usable(), "{e:?}");
        }
        let refused = [
            &[][..],
            &[0],
            &[1],
            &[4],
            &[0, 3],
            &[2, 0, 0, 0, 1],
            &[1, 0, 0, 0, 0, 1],
        ];
        for e in refused {
            assert!(!key(&long, e).is_usable(), "{e:?}");
        }
        let mut even = long;
        even[255] = 0xfe;
        let mut short = long;
        short[0] = 0x7f;
        for n in [&even[..], &short, &long[1..], &[0xff; 1025]] {
            assert!(!key(n, &[1, 0, 1]).is_usable(), "{}", n.len());
        }
    }

    #[test]
    fn a_passkey_may_sign_with_rsa() {
        let client = r#"{"type":"webauthn.get","challenge":"asked","origin":"https://market.test","crossOrigin":false}"#;
        let mut authenticator = Sha256::digest("market.test").to_vec();
        authenticator.extend([0x1d, 0, 0, 0, 0]);
        let sent = |client: &str| {
            json!({
                "id": "one",
                "rawId": "one",
                "type": "public-key",
                "response": {
                    "clientDataJSON": URL_SAFE_NO_PAD.encode(client),
                    "authenticatorData": URL_SAFE_NO_PAD.encode(&authenticator),
                    "signature": RSA_SIGNATURE,
                },
            })
        };
        let known = Known {
            id: "one",
            public_key: RSA_KEY,
            sign_count: 0,
        };
        let used = Used {
            sign_count: 0,
            device: "multiDevice",
            is_backed_up: true,
        };
        assert_eq!(verify(Some(&sent(client)), ASKED, known), Ok(used));
        let other = client.replace(",\"crossOrigin\":false", "");
        assert_eq!(
            verify(Some(&sent(&other)), ASKED, known),
            Err(Unfit::Signed)
        );
    }

    #[test]
    fn each_check_refuses_what_is_wrong_with_one_member() {
        let passkey = Passkey::new();
        let text = |text: &str| Value::String(URL_SAFE_NO_PAD.encode(text));
        for (member, value, unfit) in [
            ("/id", json!("two"), Unfit::Id),
            ("/id", Value::Null, Unfit::Id),
            ("/rawId", json!("two"), Unfit::RawId),
            ("/type", json!("password"), Unfit::Kind),
            ("/response", Value::Null, Unfit::ClientData),
            ("/response/clientDataJSON", json!(1), Unfit::ClientData),
            ("/response/clientDataJSON", json!("e30="), Unfit::ClientData),
            ("/response/clientDataJSON", text("{"), Unfit::ClientData),
            ("/response/clientDataJSON", text("null"), Unfit::Ceremony),
            (
                "/response/authenticatorData",
                json!("*"),
                Unfit::AuthenticatorData,
            ),
            (
                "/response/authenticatorData",
                json!("AAAA"),
                Unfit::AuthenticatorData,
            ),
            ("/response/signature", Value::Null, Unfit::Signature),
            ("/response/signature", json!("AAAA"), Unfit::Signed),
            ("/response/userHandle", json!(1), Unfit::UserHandle),
        ] {
            let mut sent = passkey.sent();
            *sent.pointer_mut(member).unwrap() = value;
            assert_eq!(passkey.told(&sent), Err(unfit), "{member}");
        }
        for sent in [json!([]), json!("[]"), json!("{"), json!(1), Value::Null] {
            assert_eq!(passkey.told(&sent), Err(Unfit::Response));
        }
        let known = Known {
            id: "one",
            public_key: "",
            sign_count: 0,
        };
        let sent = passkey.sent();
        assert_eq!(verify(None, ASKED, known), Err(Unfit::Response));
        assert_eq!(verify(Some(&sent), ASKED, known), Err(Unfit::StoredKey));
    }

    #[test]
    fn each_check_refuses_what_a_passkey_signed_for_something_else() {
        for (member, value, unfit) in [
            ("type", json!("webauthn.create"), Unfit::Ceremony),
            ("challenge", json!("another"), Unfit::Challenge),
            (
                "origin",
                json!("https://market.test.example"),
                Unfit::Origin,
            ),
            ("origin", json!("https://market.test/"), Unfit::Origin),
            ("crossOrigin", json!(true), Unfit::Within),
            ("crossOrigin", json!("false"), Unfit::Within),
            ("crossOrigin", Value::Null, Unfit::Within),
            ("topOrigin", json!("https://market.test"), Unfit::Within),
            ("topOrigin", Value::Null, Unfit::Within),
            ("tokenBinding", json!("present"), Unfit::TokenBinding),
            (
                "tokenBinding",
                json!({ "status": "any" }),
                Unfit::TokenBinding,
            ),
        ] {
            let mut passkey = Passkey::new();
            passkey.client[member] = value;
            assert_eq!(passkey.used(), Err(unfit), "{member}");
        }
        for status in ["present", "supported", "notSupported"] {
            let mut passkey = Passkey::new();
            passkey.client["tokenBinding"] = json!({ "status": status });
            assert!(passkey.used().is_ok(), "{status}");
        }
        let elsewhere = Passkey {
            host: "test",
            ..Passkey::new()
        };
        assert_eq!(elsewhere.used(), Err(Unfit::Host));
        let of = |flags| Passkey {
            flags,
            ..Passkey::new()
        };
        for (flags, unfit) in [
            (0, Unfit::UserPresence),
            (USER_VERIFIED, Unfit::UserPresence),
            (USER_PRESENT, Unfit::UserVerification),
            (USER_PRESENT | USER_VERIFIED | BACKED_UP, Unfit::Backup),
        ] {
            assert_eq!(of(flags).used(), Err(unfit), "{flags}");
        }
        // Another key than the one Auth has.
        let (one, other) = (Passkey::new(), Passkey::new());
        assert_eq!(one.told(&other.sent()), Err(Unfit::Signed));
    }

    #[test]
    fn a_passkey_that_counts_counts_up() {
        let told = |stored, count| {
            let passkey = Passkey {
                stored,
                count,
                ..Passkey::new()
            };
            passkey.used().map(|used| used.sign_count)
        };
        for (stored, count) in [(0, 0), (0, 1), (7, 8), (2_147_483_647, u32::MAX)] {
            assert_eq!(told(stored, count), Ok(count));
        }
        for (stored, count) in [(1, 0), (7, 7), (7, 6)] {
            assert_eq!(told(stored, count), Err(Unfit::Counter));
        }
    }

    #[test]
    fn what_follows_the_count_is_read_to_its_end() {
        let told = |flags: u8, rest: &[u8]| {
            let passkey = Passkey {
                flags: USER_PRESENT | USER_VERIFIED | flags,
                rest: rest.to_vec(),
                ..Passkey::new()
            };
            passkey.used().map(|_| ())
        };
        // {"a": true}
        let extensions = [0xa1, 0x61, b'a', 0xf5];
        let key = Passkey::new().key();
        let credential = [&[0; 16][..], &[0, 3], b"one", &key].concat();
        let both = [&credential[..], &extensions].concat();
        for (flags, rest) in [
            (HAS_EXTENSIONS, &extensions[..]),
            (HAS_EXTENSIONS, &[0xa0]),
            (HAS_CREDENTIAL, &credential),
            (HAS_CREDENTIAL | HAS_EXTENSIONS, &both),
        ] {
            assert_eq!(told(flags, rest), Ok(()));
        }
        let twice = [0xa2, 0x61, b'a', 0xf5, 0x61, b'a', 0xf5];
        let twice_within = [&[0xa1, 0x61, b'b'][..], &twice].concat();
        let deep = [vec![0x81; 100_000], vec![0]].concat();
        for (flags, rest) in [
            (0, &extensions[..]),
            (HAS_EXTENSIONS, &[]),
            (HAS_EXTENSIONS, &[0xa1, 0x61, b'a']),
            (HAS_EXTENSIONS, &[0xa1, 0x61, b'a', 0xf5, 0]),
            (HAS_EXTENSIONS, &[0x81, 0xf5]),
            // The same map, not written the shortest way, and one without a length.
            (HAS_EXTENSIONS, &[0xb8, 1, 0x61, b'a', 0xf5]),
            (HAS_EXTENSIONS, &[0xbf, 0x61, b'a', 0xf5, 0xff]),
            (HAS_EXTENSIONS, &[0xa1, 0xf5, 0xf5]),
            (HAS_EXTENSIONS, &twice),
            (HAS_EXTENSIONS, &[0xa2, 1, 0, 1, 0]),
            (HAS_EXTENSIONS, &twice_within),
            (HAS_EXTENSIONS, &deep),
            (HAS_CREDENTIAL, &credential[..18]),
            (HAS_CREDENTIAL, &both),
            (HAS_CREDENTIAL | HAS_EXTENSIONS, &credential),
        ] {
            assert_eq!(
                told(flags, rest),
                Err(Unfit::AuthenticatorData),
                "{rest:02x?}"
            );
        }
    }

    #[test]
    fn a_stored_key_is_of_a_kind_that_is_asked_for() {
        let read = |bytes: &[u8]| Key::stored(&URL_SAFE_NO_PAD.encode(bytes)).is_some();
        let key = Passkey::new().key();
        assert!(read(&key) && Key::stored(RSA_KEY).is_some());
        assert!(!read(&[&key[..], &[0]].concat()));
        assert!(!read(&key[..key.len() - 1]));
        // Another kind, another algorithm, another curve, and a point that is too short.
        for (at, byte) in [(2, 1), (4, 0x27), (6, 2), (9, 31)] {
            let mut other = key.clone();
            other[at] = byte;
            assert!(!read(&other), "{at}");
        }
        assert!(Key::stored(&format!("{RSA_KEY}=")).is_none());
    }
}
