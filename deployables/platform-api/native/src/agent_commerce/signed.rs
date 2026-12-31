//! Whether a request was signed by the platform it names: `signedWriteFailure` and
//! `verifyHttpMessageSignature` of `ucp.ts`. Nothing is read or stored for it.

use base64::{
    Engine,
    alphabet::{STANDARD, URL_SAFE},
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig, general_purpose},
};
use chase_sets_projection_runner::js;
use ring::signature::{
    ECDSA_P256_SHA256_ASN1, ECDSA_P384_SHA256_ASN1, ED25519, EcdsaVerificationAlgorithm,
    RSA_PKCS1_2048_8192_SHA256, RsaPublicKeyComponents, UnparsedPublicKey,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use url::Url;

/// The headers of a signed request, in the order they are asked for.
const HEADERS: [&str; 4] = [
    "Signature-Input",
    "Signature",
    "Content-Digest",
    "UCP-Agent",
];
/// What has to be signed. A key has to be too, if there is one.
const COVERED: [&str; 3] = ["@method", "@path", "content-digest"];
const KEY: &str = "idempotency-key";

const OTHER_BODY: &str = "Content-Digest did not match the request body.";
const UNNAMED: &str = "Signature-Input must include keyid.";
const UNDATED: &str = "Signature-Input must include a valid created timestamp.";
const OLD: &str = "Signature-Input created timestamp is outside the allowed freshness window.";
const EARLY: &str = "Signature-Input created timestamp is too far in the future.";
const UNSIGNED: &str = "Signature header did not include the declared signature label.";
const UNKNOWN: &str = "No signing key matched the UCP-Agent profile and Signature-Input keyid.";
const FORGED: &str = "HTTP Message Signature verification failed.";

/// `Number.MAX_SAFE_INTEGER`
const MOST: f64 = 9_007_199_254_740_991.0;

/// Base64 as it should be written. Node reads more than that, so whatever is not is no failure here.
const fn reads(alphabet: &base64::alphabet::Alphabet) -> GeneralPurpose {
    let config = GeneralPurposeConfig::new()
        .with_decode_padding_mode(DecodePaddingMode::Indifferent)
        .with_decode_allow_trailing_bits(true);
    GeneralPurpose::new(alphabet, config)
}
const PLAIN: GeneralPurpose = reads(&STANDARD);
const IN_KEYS: GeneralPurpose = reads(&URL_SAFE);

/// A request as it was sent.
pub struct Sent<'a> {
    pub method: &'a str,
    pub path: &'a str,
    pub query: &'a str,
    pub header: &'a (dyn Fn(&str) -> Option<String> + Sync),
}

#[derive(Debug, Eq, PartialEq)]
pub enum Verdict {
    Right,
    Wrong(String),
    /// It uses a key or a form this host does not read. The TypeScript API may.
    Elsewhere,
}

fn wrong(words: &str) -> Verdict {
    Verdict::Wrong(words.to_owned())
}

/// `hasSignedWriteHeaders`: whether a request says anything of a signature.
pub fn is_tried(sent: &Sent<'_>) -> bool {
    HEADERS[..3]
        .iter()
        .any(|name| (sent.header)(name).is_some())
}

/// The headers a signed request lacks: `missingSignedWriteHeaders`.
pub fn lacks(sent: &Sent<'_>) -> Option<String> {
    let says = |name: &&str| (sent.header)(name).is_some_and(|told| !told.is_empty());
    let missing: Vec<_> = HEADERS.into_iter().filter(|name| !says(name)).collect();
    (!missing.is_empty()).then(|| {
        let missing = missing.join(", ");
        format!("Missing required UCP signed request header(s): {missing}.")
    })
}

/// `requestBodyHash`
pub fn hash(body: &[u8]) -> String {
    general_purpose::STANDARD.encode(Sha256::digest(body))
}

/// `verifyContentDigest`: `hash` is the body's own.
pub fn is_of(sent: &Sent<'_>, hash: &str) -> Result<(), &'static str> {
    let digest = (sent.header)("Content-Digest").unwrap_or_default();
    let digest = js::trim(&digest);
    let name = "sha-256=:";
    let told = digest.split_at_checked(name.len());
    let told = told.filter(|(begin, _)| begin.eq_ignore_ascii_case(name));
    let told = told.and_then(|(_, told)| told.strip_suffix(':'));
    if told == Some(hash) {
        Ok(())
    } else {
        Err(OTHER_BODY)
    }
}

/// What a `Signature-Input` says: `parseSignatureInput`.
struct Input<'a> {
    label: &'a str,
    components: Vec<String>,
    /// All of it but the label, as it is signed.
    params: &'a str,
    key: &'a str,
    created: Option<f64>,
}

impl<'a> Input<'a> {
    /// None too where it names no key.
    fn read(header: &'a str) -> Option<Self> {
        let header = js::trim(header);
        let (label, params) = header.split_once('=')?;
        let is_label = |c: char| c.is_ascii_alphanumeric() || "_.*-".contains(c);
        if label.is_empty() || !label.chars().all(is_label) {
            return None;
        }
        let (components, told) = params.strip_prefix('(')?.split_once(')')?;
        let created = after(told, "created=", |rest| {
            let length = rest.find(';').unwrap_or(rest.len());
            Some(&rest[..length])
        });
        let created = created.filter(|created| created.bytes().all(|byte| byte.is_ascii_digit()));
        let created = created.and_then(|created| created.parse().ok());
        let mut covered = Vec::new();
        let mut left = components;
        while let Some(at) = left.find('"') {
            left = &left[at + 1..];
            let Some(length) = left.find('"') else { break };
            // Two quotes with nothing between them name nothing, and the second may begin a name.
            if length > 0 {
                covered.push(left[..length].to_lowercase());
                left = &left[length + 1..];
            }
        }
        Some(Self {
            label,
            components: covered,
            params,
            key: after(told, "keyid=\"", |rest| {
                rest.split_once('"').map(|(key, _)| key)
            })?,
            created: created.filter(|created| *created <= MOST),
        })
    }

    /// `validateSignatureInputCoverage`
    fn refused(&self, has_key: bool, now_ms: i64, window_ms: f64) -> Option<String> {
        let wanted = COVERED.into_iter().chain(has_key.then_some(KEY));
        let missing = wanted.filter(|name| !self.components.iter().any(|known| known == name));
        let missing: Vec<_> = missing.collect();
        if !missing.is_empty() {
            let missing = missing.join(", ");
            return Some(format!(
                "Signature-Input must cover {missing} for signed UCP writes."
            ));
        }
        let Some(created) = self.created else {
            return Some(UNDATED.into());
        };
        let (created, now) = (created * 1_000.0, now_ms as f64);
        if created < now - window_ms {
            Some(OLD.into())
        } else {
            (created > now + window_ms).then(|| EARLY.into())
        }
    }
}

/// `/(?:^|;)name(value)/`: the first that has a value.
fn after<'a>(
    told: &'a str,
    name: &str,
    value: impl Fn(&'a str) -> Option<&'a str>,
) -> Option<&'a str> {
    let mut found = told.match_indices(name).filter(|(at, _)| {
        let before = told[..*at].chars().next_back();
        before.is_none_or(|before| before == ';')
    });
    found.find_map(|(at, name)| value(&told[at + name.len()..]).filter(|value| !value.is_empty()))
}

/// `parseSignature`: what stands under the label, as it is written.
fn labelled<'a>(header: &'a str, label: &str) -> Option<&'a str> {
    let name = format!("{label}=:");
    let mut found = header.match_indices(&name).map(|(at, _)| at + name.len());
    found.find_map(|from| {
        let (signature, _) = header[from..].split_once(':')?;
        (!signature.is_empty()).then_some(signature)
    })
}

/// `signatureBase`. None where something that is signed is not there.
fn base(sent: &Sent<'_>, input: &Input<'_>) -> Option<String> {
    let mut lines = String::new();
    // Only the path and the query are taken from it.
    let mut url = Url::parse("http://localhost/").expect("this is an address");
    if input
        .components
        .iter()
        .any(|name| name == "@path" || name == "@query")
    {
        let query = if sent.query.is_empty() { "" } else { "?" };
        url = Url::parse(&format!(
            "http://localhost{}{query}{}",
            sent.path, sent.query
        ))
        .ok()?;
    }
    for name in &input.components {
        let value = match name.as_str() {
            "@method" => sent.method.to_owned(),
            "@path" => url.path().to_owned(),
            "@query" => {
                let query = url.query().filter(|query| !query.is_empty());
                query.map(|query| format!("?{query}")).unwrap_or_default()
            }
            "@authority" => (sent.header)("host")?,
            // Whatever else begins like this is no header's name.
            name => (sent.header)(name)?,
        };
        lines.push_str(&format!("\"{name}\": {value}\n"));
    }
    Some(format!("{lines}\"@signature-params\": {}", input.params))
}

/// Whether a key of a platform's profile signed this. None for a key this host does not read.
fn is_signed(key: &Value, base: &[u8], signature: &[u8]) -> Option<bool> {
    let said = |name: &str| key.get(name).and_then(Value::as_str);
    let read = |name: &str| IN_KEYS.decode(said(name)?).ok();
    let (curve, algorithm) = (said("crv"), said("alg"));
    let elliptic = |size: usize, algorithm: &'static EcdsaVerificationAlgorithm| {
        let (x, y) = (read("x")?, read("y")?);
        if x.len() != size || y.len() != size {
            return None;
        }
        let point = [&[4][..], &x, &y].concat();
        Some(
            UnparsedPublicKey::new(algorithm, point)
                .verify(base, signature)
                .is_ok(),
        )
    };
    match (said("kty")?, curve, algorithm) {
        ("EC", Some("P-256"), None | Some("ES256")) => elliptic(32, &ECDSA_P256_SHA256_ASN1),
        ("EC", Some("P-384"), None | Some("ES384")) => elliptic(48, &ECDSA_P384_SHA256_ASN1),
        ("OKP", Some("Ed25519"), None | Some("EdDSA")) => {
            let point = read("x").filter(|x| x.len() == 32)?;
            Some(
                UnparsedPublicKey::new(&ED25519, point)
                    .verify(base, signature)
                    .is_ok(),
            )
        }
        ("RSA", None, None | Some("RS256")) => {
            let (n, e) = (read("n")?, read("e")?);
            // Shorter and longer ones OpenSSL may still take.
            let is_usual = (256..=1_024).contains(&n.len()) && n[0] >= 0x80 && e == [1, 0, 1];
            let key = RsaPublicKeyComponents { n, e };
            is_usual.then(|| {
                key.verify(&RSA_PKCS1_2048_8192_SHA256, base, signature)
                    .is_ok()
            })
        }
        _ => None,
    }
}

/// `verifyHttpMessageSignature`, with the profile the request was let in under. `window_ms` is how far its
/// time may be from now.
pub fn verify(sent: &Sent<'_>, profile: &Value, now_ms: i64, window_ms: f64) -> Verdict {
    let header = |name| (sent.header)(name).unwrap_or_default();
    let told = header("Signature-Input");
    let Some(input) = Input::read(&told) else {
        return wrong(UNNAMED);
    };
    let has_key = !js::trim(&header(KEY)).is_empty();
    if let Some(words) = input.refused(has_key, now_ms, window_ms) {
        return Verdict::Wrong(words);
    }
    let signature = header("Signature");
    let Some(signature) = labelled(&signature, input.label) else {
        return wrong(UNSIGNED);
    };
    let keys = profile["keys"].as_array().into_iter().flatten();
    let mut keys = keys.filter(|key| key["kid"] == input.key);
    let Some(key) = keys.next() else {
        return wrong(UNKNOWN);
    };
    if input.components.iter().any(|name| name == "@authority") && (sent.header)("host").is_none() {
        return Verdict::Elsewhere;
    }
    let Some(base) = base(sent, &input) else {
        return wrong(FORGED);
    };
    let signature = PLAIN.decode(signature).ok();
    match signature.and_then(|signature| is_signed(key, base.as_bytes(), &signature)) {
        Some(true) => Verdict::Right,
        Some(false) => wrong(FORGED),
        None => Verdict::Elsewhere,
    }
}

#[cfg(test)]
mod tests;
