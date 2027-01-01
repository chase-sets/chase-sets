//! How eBay signs a notice: the header that says with which key, and whether a text was signed with one
//! (`ebay-account-deletion/api/signature.ts`).

use crate::notice::{self, Text};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use p256::ecdsa::{Signature as Ecdsa, VerifyingKey, signature::hazmat::PrehashVerifier};
use ring::digest::{SHA1_FOR_LEGACY_USE_ONLY, SHA256, digest};
use serde_json::Value;
use std::fmt::Write as _;

/// The most bytes the header may have.
const LARGEST: usize = 8 * 1024;
const MEMBERS: [&str; 4] = ["alg", "digest", "kid", "signature"];

/// What eBay's signatures are over. The fetched key names it, so a header cannot choose it.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Digest {
    Sha1,
    Sha256,
}

impl Digest {
    /// `normalizeDigest`
    pub fn named(name: &Value) -> Option<Self> {
        match name.as_str()?.to_uppercase().as_str() {
            "SHA1" | "SHA-1" => Some(Self::Sha1),
            "SHA256" | "SHA-256" => Some(Self::Sha256),
            _ => None,
        }
    }

    fn of(self, text: &[u8]) -> ring::digest::Digest {
        match self {
            Self::Sha1 => digest(&SHA1_FOR_LEGACY_USE_ONLY, text),
            Self::Sha256 => digest(&SHA256, text),
        }
    }
}

/// `normalizeAlgorithm`
pub fn is_ecdsa(name: &Value) -> bool {
    let name = name.as_str().map(str::to_uppercase);
    matches!(name.as_deref(), Some("ECDSA" | "EC"))
}

#[derive(Debug, Eq, PartialEq)]
pub struct Signature {
    pub kid: String,
    pub digest: Digest,
    pub bytes: Vec<u8>,
}

/// `parseEbayDeletionSignature`, or why there is none.
pub fn read(header: Option<&str>) -> Result<Signature, &'static str> {
    let Some(header) = header.filter(|header| !header.is_empty()) else {
        return Err("header-missing");
    };
    const INVALID: &str = "header-invalid";
    if header.len() > LARGEST {
        return Err(INVALID);
    }
    let bytes = STANDARD.decode(header).map_err(|_| INVALID)?;
    let Text::Json(Value::Object(said)) = notice::parse(&bytes) else {
        return Err(INVALID);
    };
    let is_whole = said.len() == MEMBERS.len() && MEMBERS.iter().all(|it| said.contains_key(*it));
    if !is_whole || !is_ecdsa(&said["alg"]) {
        return Err(INVALID);
    }
    let kid = said["kid"].as_str().filter(|kid| is_key_id(kid));
    let kid = kid.ok_or(INVALID)?;
    let digest = Digest::named(&said["digest"]).ok_or("digest-unsupported")?;
    let bytes = said["signature"].as_str().and_then(unwrapped);
    Ok(Signature {
        kid: kid.to_owned(),
        digest,
        bytes: bytes.ok_or(INVALID)?,
    })
}

/// It becomes one part of an address.
fn is_key_id(kid: &str) -> bool {
    (1..=256).contains(&kid.len())
        && kid != "."
        && kid != ".."
        && kid.bytes().all(|it| it.is_ascii_graphic())
}

/// Base64 in its one spelling.
pub fn unwrapped(text: &str) -> Option<Vec<u8>> {
    STANDARD.decode(text).ok().filter(|bytes| !bytes.is_empty())
}

/// Whether the holder of a key signed this. A signature that cannot be read is nobody's.
pub fn is_by(key: &VerifyingKey, digest: Digest, text: &[u8], signature: &[u8]) -> bool {
    let digest = digest.of(text);
    Ecdsa::from_der(signature).is_ok_and(|it| key.verify_prehash(digest.as_ref(), &it).is_ok())
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().fold(String::new(), |mut text, byte| {
        let _ = write!(text, "{byte:02x}");
        text
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn header(of: &Value) -> String {
        STANDARD.encode(of.to_string())
    }

    #[test]
    fn a_header_says_which_key_signed() {
        let told = json!({ "alg": "ecdsa", "digest": "sha-1", "kid": "k", "signature": "AA==" });
        let read_as = |digest| Signature {
            kid: "k".into(),
            digest,
            bytes: vec![0],
        };
        assert_eq!(read(Some(&header(&told))), Ok(read_as(Digest::Sha1)));
        for (member, value, why) in [
            ("alg", json!("EC"), None),
            ("alg", json!("RSA"), Some("header-invalid")),
            ("alg", json!(1), Some("header-invalid")),
            ("digest", json!("SHA512"), Some("digest-unsupported")),
            ("digest", json!(null), Some("digest-unsupported")),
            ("kid", json!(".."), Some("header-invalid")),
            ("kid", json!("a b"), Some("header-invalid")),
            ("kid", json!("a/b"), None),
            ("kid", json!("a".repeat(257)), Some("header-invalid")),
            ("signature", json!("AB=="), Some("header-invalid")),
            ("signature", json!("AA"), Some("header-invalid")),
            ("signature", json!(""), Some("header-invalid")),
            ("more", json!(1), Some("header-invalid")),
        ] {
            let mut told = told.clone();
            told[member] = value.clone();
            assert_eq!(read(Some(&header(&told))).err(), why, "{member} {value}");
        }
        for (sent, why) in [
            (None, "header-missing"),
            (Some(String::new()), "header-missing"),
            (Some("{}".into()), "header-invalid"),
            (Some(STANDARD.encode("[1,2,3,4]")), "header-invalid"),
            (Some(STANDARD.encode(b"\xff")), "header-invalid"),
            (Some("A".repeat(LARGEST + 4)), "header-invalid"),
            (
                Some(format!("{}, {}", header(&told), header(&told))),
                "header-invalid",
            ),
        ] {
            assert_eq!(read(sent.as_deref()), Err(why), "{sent:?}");
        }
    }
}
