//! What says that a promotion is still what its preview showed: `promotion-preview-token.ts`.

use crate::preview::{Asked, Preview};
use chase_sets_catalog_api::requests::{Stop, scope};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

/// `parsePromotionConfirmation`: the page somebody looked at the preview on.
pub struct Page {
    names: [Option<String>; 3],
    scope: Value,
}

impl Page {
    pub fn read(sent: &Value) -> Result<Self, Stop> {
        let sent = &sent["confirmation"];
        let text = |name: &str| {
            let text = js::trim(sent[name].as_str().unwrap_or_default());
            Some(text.to_owned()).filter(|text| !text.is_empty())
        };
        Ok(Self {
            names: ["unitKey", "importScope", "profileVersion"].map(text),
            scope: sorted(scope(&sent["scope"])?),
        })
    }
}

/// `sortedRecord`. The names begin with a small letter and none is the beginning of another, so
/// their order is the same without regard to capitals.
fn sorted(record: Map<String, Value>) -> Value {
    let mut members: Vec<_> = record.into_iter().collect();
    members.sort_by_key(|(name, _)| name.to_lowercase());
    Value::Object(members.into_iter().collect())
}

/// Each once, in the order of their UTF-16 units.
fn unique(ids: &[String]) -> Vec<&String> {
    let mut ids: Vec<&String> = ids.iter().collect();
    ids.sort_by(|one, other| one.encode_utf16().cmp(other.encode_utf16()));
    ids.dedup();
    ids
}

/// `sourceObservationPromotionPreviewToken`
pub fn confirms(asked: &Asked, preview: &Preview, page: &Page) -> String {
    let selection = if asked.ids.is_empty() {
        let scope = preview.told["scope"].as_object().cloned();
        json!({ "scope": sorted(scope.unwrap_or_default()) })
    } else {
        json!({ "observationIds": unique(&asked.ids) })
    };
    let told = &preview.told;
    let fingerprint = Some(&told["fingerprint"]).filter(|told| *told != "");
    let [unit, import, version] = &page.names;
    let canonical = js::stringify(&json!([
        selection,
        told["matched"],
        told["eligible"],
        fingerprint,
        asked.as_draft,
        told["validation"]["coverage"],
        unique(&preview.blocked),
        [unit, import, version, page.scope],
    ]));
    format!("spp1.{}", base64url(&Sha256::digest(canonical)))
}

fn base64url(bytes: &[u8]) -> String {
    const LETTERS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut told = String::new();
    for three in bytes.chunks(3) {
        let bits = (0..3).fold(0, |bits, at| {
            bits << 8 | usize::from(three.get(at).copied().unwrap_or_default())
        });
        for at in 0..=three.len() {
            told.push(char::from(LETTERS[bits >> (18 - 6 * at) & 63]));
        }
    }
    told
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_catalog_api::requests::Scope;

    fn token(sent: &Value, told: Value, blocked: &[&str]) -> String {
        let asked = Asked::read(sent).unwrap();
        let blocked = blocked.iter().map(|id| (*id).to_owned()).collect();
        confirms(
            &asked,
            &Preview { told, blocked },
            &Page::read(sent).unwrap(),
        )
    }

    #[test]
    fn base64_for_addresses_has_no_padding() {
        for (bytes, told) in [
            (&b""[..], ""),
            (b"f", "Zg"),
            (b"fo", "Zm8"),
            (b"foo", "Zm9v"),
            (&[251, 255, 254], "-__-"),
        ] {
            assert_eq!(base64url(bytes), told);
        }
    }

    /// What the TypeScript makes of these: a run of `sourceObservationPromotionPreviewToken`.
    #[test]
    fn a_preview_is_confirmed_by_what_it_showed_and_where() {
        let scope = Scope::read(Some(&json!({ "provider": "tcgdex", "setId": "base1" })));
        let told = |matched, eligible, fingerprint, coverage| {
            json!({
                "matched": matched,
                "eligible": eligible,
                "scope": scope.told(),
                "fingerprint": fingerprint,
                "validation": { "coverage": coverage },
            })
        };
        let named = json!({
            "observationIds": ["obs_b", "obs_a", "obs_B", "obs_a"],
            "promoteAsDraft": true,
            "confirmation": {
                "unitKey": " u ",
                "profileVersion": "v1",
                "scope": {
                    "source": "tcgdex", "setId": "base1", "expansionId": "", "language": " en ",
                },
            },
        });
        let blocked = ["obs_b", "obs_a", "obs_b"];
        assert_eq!(
            token(&named, told(3, 2, "abc", "partial"), &blocked),
            "spp1.YSS5CYEEfUO9To0ag5tfMYpSGNwrm9A6UYtBcHbL6lE"
        );
        assert_eq!(
            token(&json!({}), told(0, 0, "", "complete"), &[]),
            "spp1.O63ljfnTdkufr3rQzOxqQWdf64Tq42EZpFjsOXhxnLI"
        );
    }
}
