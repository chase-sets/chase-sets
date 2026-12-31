//! Whether a browser made a passkey for what it was asked: `verifyRegistrationResponse` of SimpleWebAuthn 13.3.2, as
//! `verifyPasskeyRegistration` of `support/auth-support/webauthn.ts` calls it, check by check and in its order.
//!
//! Our pages ask the browser not to say what made the passkey. It then says nothing, or that the passkey itself signed
//! for it. Whoever says more is refused, where the TypeScript follows certificates.

use crate::webauthn::{
    self, Asked, Authenticator, BACKED_UP, Key, MOST_BYTES, SYNCED, USER_PRESENT, USER_VERIFIED,
    Unfit, bytes, client, must,
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use ciborium::Value as Cbor;
use serde_json::Value;
use sha2::{Digest, Sha256};

/// What WebAuthn lets an id have at most.
const LONGEST_ID: usize = 1023;

/// A passkey as Auth keeps it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct New {
    pub id: String,
    pub public_key: String,
    pub sign_count: u32,
    pub device: &'static str,
    pub is_backed_up: bool,
}

/// `named` is the id the page says it has, if it says one.
pub fn verify(sent: Option<&Value>, asked: Asked<'_>, named: Option<&str>) -> Result<New, Unfit> {
    let sent = webauthn::response(sent).ok_or(Unfit::Response)?;
    let id = sent["id"].as_str().filter(|id| !id.is_empty());
    let id = id.ok_or(Unfit::Id)?;
    must(named.is_none_or(|named| named == id), Unfit::Id)?;
    must(sent["rawId"] == id, Unfit::RawId)?;
    must(sent["type"] == "public-key", Unfit::Kind)?;

    let said = &sent["response"];
    let (client_bytes, client) = client(said, "webauthn.create", asked)?;
    let binding = &client["tokenBinding"];
    // The library spells the last one otherwise where somebody signs in.
    let statuses = ["present", "supported", "not-supported"];
    let is_known = statuses.iter().any(|status| binding["status"] == *status);
    must(binding.is_null() || is_known, Unfit::TokenBinding)?;

    let made = bytes(&said["attestationObject"]).filter(|made| made.len() <= MOST_BYTES);
    let made = made.ok_or(Unfit::Attestation)?;
    let made = webauthn::map(&made).filter(|(_, rest)| rest.is_empty());
    let made = made.ok_or(Unfit::Attestation)?.0;
    let authenticator_bytes = member(&made, "authData").and_then(Cbor::as_bytes);
    let authenticator_bytes = authenticator_bytes.ok_or(Unfit::AuthenticatorData)?;
    let authenticator = Authenticator::read(authenticator_bytes);
    let authenticator = authenticator.ok_or(Unfit::AuthenticatorData)?;
    let host = Sha256::digest(asked.host);
    must(authenticator.host == host.as_slice(), Unfit::Host)?;
    must(authenticator.has(USER_PRESENT), Unfit::UserPresence)?;
    must(authenticator.has(USER_VERIFIED), Unfit::UserVerification)?;
    let (own_id, key_bytes) = authenticator.credential.ok_or(Unfit::Credential)?;
    must(own_id.len() <= LONGEST_ID, Unfit::Credential)?;
    must(URL_SAFE_NO_PAD.encode(own_id) == id, Unfit::Credential)?;
    // The column keeps no more.
    let is_kept = i32::try_from(authenticator.sign_count).is_ok();
    must(is_kept, Unfit::Counter)?;
    let key = Key::read(key_bytes).filter(Key::is_usable);
    let key = key.ok_or(Unfit::PublicKey)?;

    let statement = member(&made, "attStmt").and_then(Cbor::as_map);
    let statement = statement.ok_or(Unfit::Attestation)?;
    let is_said = match member(&made, "fmt").and_then(Cbor::as_text) {
        Some("none") => statement.is_empty(),
        Some("packed") => {
            let mut signed = authenticator_bytes.clone();
            signed.extend_from_slice(&Sha256::digest(&client_bytes));
            signed_itself(statement, &key, &signed)
        }
        _ => false,
    };
    must(is_said, Unfit::Attestation)?;
    let is_backed_up = authenticator.has(BACKED_UP);
    must(authenticator.has(SYNCED) || !is_backed_up, Unfit::Backup)?;
    Ok(New {
        id: id.to_owned(),
        public_key: URL_SAFE_NO_PAD.encode(key_bytes),
        sign_count: authenticator.sign_count,
        device: authenticator.device(),
        is_backed_up,
    })
}

fn member<'a>(members: &'a [(Cbor, Cbor)], name: &str) -> Option<&'a Cbor> {
    let mut members = members.iter();
    let found = members.find(|(key, _)| key.as_text() == Some(name));
    found.map(|(_, value)| value)
}

/// `verifyAttestationPacked` without a certificate: the passkey's own key signed what was made.
fn signed_itself(statement: &[(Cbor, Cbor)], key: &Key, signed: &[u8]) -> bool {
    let algorithm = member(statement, "alg").and_then(Cbor::as_integer);
    let signature = member(statement, "sig").and_then(Cbor::as_bytes);
    member(statement, "x5c").is_none()
        && algorithm.map(i128::from) == Some(i128::from(key.algorithm()))
        && signature.is_some_and(|signature| key.signed(signed, signature))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::webauthn::HAS_CREDENTIAL;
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
    const ID: &[u8] = b"a new one";

    /// A passkey that is made as the test says.
    struct Making {
        pair: EcdsaKeyPair,
        client: Value,
        host: &'static str,
        flags: u8,
        count: u32,
        id: Vec<u8>,
        key: Option<Vec<u8>>,
        rest: Vec<u8>,
        format: &'static str,
        statement: Vec<(Cbor, Cbor)>,
        after: Vec<u8>,
    }

    impl Making {
        fn new() -> Self {
            let (kind, random) = (&ECDSA_P256_SHA256_ASN1_SIGNING, SystemRandom::new());
            let key = EcdsaKeyPair::generate_pkcs8(kind, &random).unwrap();
            Self {
                pair: EcdsaKeyPair::from_pkcs8(kind, key.as_ref(), &random).unwrap(),
                client: json!({
                    "type": "webauthn.create",
                    "challenge": "asked",
                    "origin": "https://market.test",
                    "crossOrigin": false,
                }),
                host: "market.test",
                flags: USER_PRESENT | USER_VERIFIED | HAS_CREDENTIAL,
                count: 3,
                id: ID.to_vec(),
                key: None,
                rest: vec![],
                format: "none",
                statement: vec![],
                after: vec![],
            }
        }

        fn key(&self) -> Vec<u8> {
            let (x, y) = self.pair.public_key().as_ref()[1..].split_at(32);
            let start = [0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 32];
            let own = || [&start, x, &[0x22, 0x58, 32], y].concat();
            self.key.clone().unwrap_or_else(own)
        }

        fn authenticator(&self) -> Vec<u8> {
            let mut said = Sha256::digest(self.host).to_vec();
            said.push(self.flags);
            said.extend(self.count.to_be_bytes());
            if self.flags & HAS_CREDENTIAL != 0 {
                said.extend([0; 16]);
                said.extend(u16::try_from(self.id.len()).unwrap().to_be_bytes());
                said.extend(&self.id);
                said.extend(self.key());
            }
            said.extend(&self.rest);
            said
        }

        /// Lets the passkey itself sign for what was made.
        fn sign(&mut self) {
            let mut signed = self.authenticator();
            signed.extend_from_slice(&Sha256::digest(self.client.to_string()));
            let signature = self.pair.sign(&SystemRandom::new(), &signed).unwrap();
            self.format = "packed";
            self.statement = vec![
                (Cbor::from("alg"), Cbor::from(-7)),
                (Cbor::from("sig"), Cbor::from(signature.as_ref().to_vec())),
            ];
        }

        fn sent(&self) -> Value {
            let object = Cbor::Map(vec![
                (Cbor::from("fmt"), Cbor::from(self.format)),
                (Cbor::from("attStmt"), Cbor::Map(self.statement.clone())),
                (Cbor::from("authData"), Cbor::from(self.authenticator())),
            ]);
            let mut made = Vec::new();
            ciborium::into_writer(&object, &mut made).unwrap();
            made.extend(&self.after);
            let id = URL_SAFE_NO_PAD.encode(ID);
            json!({
                "id": id,
                "rawId": id,
                "type": "public-key",
                "response": {
                    "clientDataJSON": URL_SAFE_NO_PAD.encode(self.client.to_string()),
                    "attestationObject": URL_SAFE_NO_PAD.encode(made),
                    "transports": ["internal"],
                },
            })
        }

        fn made(&self) -> Result<New, Unfit> {
            verify(Some(&self.sent()), ASKED, None)
        }
    }

    #[test]
    fn a_passkey_is_made_for_what_was_asked() {
        let mut making = Making::new();
        let new = New {
            id: URL_SAFE_NO_PAD.encode(ID),
            public_key: URL_SAFE_NO_PAD.encode(making.key()),
            sign_count: 3,
            device: "singleDevice",
            is_backed_up: false,
        };
        assert_eq!(making.made(), Ok(new.clone()));
        // As a form sends it, and with the id the page read from it.
        let sent = making.sent();
        let text = Value::String(sent.to_string());
        assert_eq!(verify(Some(&text), ASKED, None), Ok(new.clone()));
        assert_eq!(verify(Some(&sent), ASKED, Some(&new.id)), Ok(new.clone()));
        assert_eq!(verify(Some(&sent), ASKED, Some("other")), Err(Unfit::Id));
        assert_eq!(verify(None, ASKED, None), Err(Unfit::Response));

        making.sign();
        assert_eq!(making.made(), Ok(new.clone()));
        making.flags |= SYNCED | BACKED_UP;
        making.sign();
        let synced = New {
            device: "multiDevice",
            is_backed_up: true,
            ..new
        };
        assert_eq!(making.made(), Ok(synced));
    }

    #[test]
    fn whatever_is_sent_with_it_has_to_fit() {
        type Change = fn(&mut Value);
        let making = Making::new();
        let changes: [(Change, Unfit); 9] = [
            (|sent| sent["id"] = "".into(), Unfit::Id),
            (|sent| sent["id"] = Value::Null, Unfit::Id),
            (|sent| sent["rawId"] = "other".into(), Unfit::RawId),
            (|sent| sent["type"] = "password".into(), Unfit::Kind),
            (
                |sent| sent["response"]["clientDataJSON"] = "%".into(),
                Unfit::ClientData,
            ),
            (
                |sent| sent["response"]["attestationObject"] = "%".into(),
                Unfit::Attestation,
            ),
            // A map that says nothing.
            (
                |sent| sent["response"]["attestationObject"] = "oA".into(),
                Unfit::AuthenticatorData,
            ),
            (
                |sent| {
                    sent["id"] = "b3RoZXI".into();
                    sent["rawId"] = "b3RoZXI".into();
                },
                Unfit::Credential,
            ),
            (|sent| *sent = json!([]), Unfit::Response),
        ];
        for (n, (change, unfit)) in changes.into_iter().enumerate() {
            let mut sent = making.sent();
            change(&mut sent);
            assert_eq!(verify(Some(&sent), ASKED, None), Err(unfit), "{n}");
        }
    }

    #[test]
    fn an_id_is_no_longer_than_can_be_kept() {
        for (length, is_kept) in [(LONGEST_ID, true), (LONGEST_ID + 1, false)] {
            let making = Making {
                id: vec![7; length],
                ..Making::new()
            };
            let mut sent = making.sent();
            let id = URL_SAFE_NO_PAD.encode(&making.id);
            sent["id"] = id.clone().into();
            sent["rawId"] = id.into();
            let made = verify(Some(&sent), ASKED, None);
            assert_eq!(made.err(), (!is_kept).then_some(Unfit::Credential));
        }
    }

    #[test]
    fn whatever_was_made_has_to_fit() {
        type Change = fn(&mut Making);
        let changes: [(Change, Unfit); 26] = [
            (
                |it| it.client["type"] = "webauthn.get".into(),
                Unfit::Ceremony,
            ),
            (
                |it| it.client["challenge"] = "other".into(),
                Unfit::Challenge,
            ),
            (
                |it| it.client["origin"] = "https://other.test".into(),
                Unfit::Origin,
            ),
            (|it| it.client["crossOrigin"] = true.into(), Unfit::Within),
            (
                |it| it.client["topOrigin"] = "https://other.test".into(),
                Unfit::Within,
            ),
            (
                |it| it.client["tokenBinding"] = json!({ "status": "notSupported" }),
                Unfit::TokenBinding,
            ),
            (|it| it.host = "other.test", Unfit::Host),
            (|it| it.flags &= !USER_PRESENT, Unfit::UserPresence),
            (|it| it.flags &= !USER_VERIFIED, Unfit::UserVerification),
            (|it| it.flags &= !HAS_CREDENTIAL, Unfit::Credential),
            (|it| it.flags |= BACKED_UP, Unfit::Backup),
            (|it| it.id = b"another".to_vec(), Unfit::Credential),
            (|it| it.rest = vec![0], Unfit::AuthenticatorData),
            (|it| it.after = vec![0], Unfit::Attestation),
            (|it| it.count = 1 << 31, Unfit::Counter),
            (|it| it.key = Some(vec![0xa0]), Unfit::PublicKey),
            // A point that is not on the curve.
            (
                |it| {
                    let mut key = it.key();
                    *key.last_mut().unwrap() ^= 1;
                    it.key = Some(key);
                },
                Unfit::PublicKey,
            ),
            // Ed25519, and an RSA key that is too short.
            (
                |it| {
                    let start = [0xa4, 1, 1, 3, 0x27, 0x20, 6, 0x21, 0x58, 32];
                    it.key = Some([&start[..], &[7; 32]].concat());
                },
                Unfit::PublicKey,
            ),
            (
                |it| {
                    let start = [0xa4, 1, 3, 3, 0x39, 1, 0, 0x20, 0x58, 128];
                    let end = [0x21, 0x43, 1, 0, 1];
                    it.key = Some([&start[..], &[0xff; 128], &end[..]].concat());
                },
                Unfit::PublicKey,
            ),
            (|it| it.format = "tpm", Unfit::Attestation),
            (|it| it.format = "fido-u2f", Unfit::Attestation),
            (|it| it.format = "packed", Unfit::Attestation),
            (
                |it| {
                    it.sign();
                    it.format = "none";
                },
                Unfit::Attestation,
            ),
            (
                |it| {
                    it.sign();
                    it.client["more"] = 1.into();
                },
                Unfit::Attestation,
            ),
            (
                |it| {
                    it.sign();
                    it.statement[0].1 = Cbor::from(-257);
                },
                Unfit::Attestation,
            ),
            (
                |it| {
                    it.sign();
                    let certificates = Cbor::Array(vec![Cbor::from(vec![1_u8])]);
                    it.statement.push((Cbor::from("x5c"), certificates));
                },
                Unfit::Attestation,
            ),
        ];
        for (n, (change, unfit)) in changes.into_iter().enumerate() {
            let mut making = Making::new();
            change(&mut making);
            assert_eq!(making.made(), Err(unfit), "{n}");
        }
    }
}
