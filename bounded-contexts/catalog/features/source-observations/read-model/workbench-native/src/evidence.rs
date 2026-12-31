//! A reference to the evidence of one thing, as an address carries it
//! (`primary-workbench-evidence-reference.ts`).

use chase_sets_projection_runner::js;

const KINDS: [&str; 9] = [
    "provider",
    "scope",
    "candidate",
    "alias",
    "provider-profile",
    "import-job",
    "source-observation",
    "catalog-item",
    "control-plane",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Reference {
    pub kind: String,
    pub id: String,
    pub provider_key: Option<String>,
}

impl Reference {
    /// `parseCatalogEvidenceReference`
    pub fn parse(text: &str) -> Option<Self> {
        if text.is_empty() || js::length(text) > 1200 {
            return None;
        }
        let parts = text.split('/').map(decoded).collect::<Option<Vec<_>>>()?;
        let mut parts = parts.into_iter();
        let (kind, id, provider_key) = (parts.next()?, parts.next()?, parts.next());
        let is_told = |part: &String| {
            !js::trim(part).is_empty()
                && js::length(part) <= 300
                && !part.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
        };
        let is_whole = parts.next().is_none()
            && KINDS.contains(&kind.as_str())
            && is_told(&id)
            && provider_key.as_ref().is_none_or(is_told)
            && (kind == "provider-profile") == provider_key.is_some();
        is_whole.then_some(Self {
            kind,
            id,
            provider_key,
        })
    }

    /// `serializeCatalogEvidenceReference`
    pub fn told(&self) -> String {
        let mut text = encoded(&self.kind) + "/" + &encoded(&self.id);
        if let Some(key) = crate::truthy(&self.provider_key) {
            text.push('/');
            text.push_str(&encoded(key));
        }
        text
    }
}

/// `decodeURIComponent`: None where it throws.
pub fn decoded(text: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(text.len());
    let mut rest = text.as_bytes();
    while let [first, after @ ..] = rest {
        if *first == b'%' {
            let [high, low, after @ ..] = after else {
                return None;
            };
            let digit = |byte: &u8| char::from(*byte).to_digit(16);
            bytes.push(u8::try_from(digit(high)? * 16 + digit(low)?).ok()?);
            rest = after;
        } else {
            bytes.push(*first);
            rest = after;
        }
    }
    String::from_utf8(bytes).ok()
}

/// `encodeURIComponent`
pub fn encoded(text: &str) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}
