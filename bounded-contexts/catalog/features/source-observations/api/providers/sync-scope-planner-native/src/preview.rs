//! What an import of one set would ask its provider for, told before it is started: `planImport` of each
//! adapter as `integrationImportPreviewTargetFromPlan` tells it. Nothing is asked here.
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

use crate::{
    gates::Usage,
    import::{Asked, Import, Planned, normal, plan},
    profile::Profile,
    scrydex::{self, Counts},
};

/// The one provider whose lists are of expansions. Every other has sets.
const OF_EXPANSIONS: &str = "tcgdex";
const EXPANSION: &str = "expansion";
const CARDS: &str = "id,name,number,printed_number,rarity,rarity_code,type,images,language,language_code,expansion,printings,variants";
const LORCANA_CARDS: &str = "id,name,number,printed_number,rarity,rarity_code,supertype,ink_types,ink_type,images,language,language_code,expansion,printings,variants,tcgplayer_id";
const SEALED: &str = "id,name,type,images,language,language_code,expansion";

/// The set that is imported: its id or, where a scope has none, its name.
pub struct Target<'a> {
    pub set: &'a str,
    pub name: Option<&'a str>,
    pub language: &'a str,
}

impl Target<'_> {
    /// As the sync of a scope says it. The two providers that go by a name get what stands for one here.
    fn asked(&self, provider: &str) -> Asked<'_> {
        Asked {
            set_id: Some(self.set),
            set_name: match provider {
                "mtgjson" => Some(self.set),
                "ygoprodeck" => self.name.or(Some(self.set)),
                _ => self.name,
            },
        }
    }

    fn told(&self, keys: [String; 2], facts: (Value, Value, Value)) -> Value {
        let [scope, plan] = keys;
        let (payloads, steps, usage) = facts;
        let is_expansion = scope == EXPANSION;
        let id = if is_expansion {
            self.set.to_owned()
        } else {
            format!("set:{}", self.set)
        };
        json!({
            "targetId": id,
            "name": self.name.unwrap_or(self.set),
            "languageCode": self.language,
            "scopeKey": scope,
            "planKey": plan,
            "estimatedPayloads": payloads,
            "transportSteps": steps,
            "usageEstimate": usage,
        })
    }
}

/// `normalizePlanSegment`
fn segment(text: &str) -> String {
    let text = js::trim(text).to_lowercase();
    let words = text.split(|letter: char| !letter.is_ascii_lowercase() && !letter.is_ascii_digit());
    let words: Vec<&str> = words.filter(|word| !word.is_empty()).collect();
    words.join("-")
}

impl Import {
    /// `ProviderUsageEstimate`, for a provider that says what an import of its takes.
    fn preview(&self) -> Value {
        let Some(usage) = &self.usage else {
            return Value::Null;
        };
        json!({
            "requestStrategy": "bulk-first",
            "estimateState": "estimated",
            "estimatedRequestCount": 1,
            "estimateReason": usage.reason,
            "pageSize": null,
            "selectedFields": [],
            "perRecordFallbackReason": null,
            "usageCheckState": "not-supported",
            "creditDiagnostic": usage.credit,
            "degradedDiagnostic": usage.degraded,
        })
    }
}

/// The import of a set at a provider that costs nothing. An error is why it cannot be planned.
pub fn free(provider: &str, unit: &str, target: &Target<'_>) -> Result<Value, String> {
    let provider = normal(provider);
    let import = match plan(&provider, unit, target.asked(&provider)) {
        Planned::Import(import) => import,
        Planned::Refused(words) => return Err(words),
        Planned::Unknown => return Err(format!("No adapter is registered for '{provider}'.")),
    };
    let set = target.set;
    let is_of_set = unit.ends_with(":set:reference-data");
    let of = if is_of_set { "set" } else { "cards:set" };
    let scope = "set".to_owned();
    let keys = match provider.as_str() {
        OF_EXPANSIONS => [
            EXPANSION.to_owned(),
            format!("tcgdex:{}:{set}", target.language),
        ],
        "mtgjson" | "lorcanajson" | "lorcast" => {
            [scope, format!("{provider}:{of}:{}", set.to_uppercase())]
        }
        "scryfall" => {
            let of = if unit.ends_with(":image-evidence") {
                "image"
            } else {
                "card"
            };
            [scope, format!("scryfall:{of}:set:{}", set.to_lowercase())]
        }
        "ygoprodeck" => {
            let set = segment(target.name.unwrap_or(set));
            [scope, format!("ygoprodeck:{of}:{set}")]
        }
        "ygojson" => [scope, format!("ygojson:set:{set}")],
        _ => [scope, "reference-cards-fixture-proof".to_owned()],
    };
    let facts = (
        json!(import.payloads),
        json!(import.steps),
        import.preview(),
    );
    Ok(target.told(keys, facts))
}

/// The unit of a plan that `scrydex::counts` looks for.
pub fn counted_by(unit: &str, target: &Target<'_>) -> Value {
    let scope = json!({ "setId": target.set, "language": target.language });
    json!({ "units": [{ "unitKey": unit, "childExecutionScope": scope }] })
}

/// The import of a set at Scrydex, with what Catalog counted of it and what the account was just seen as.
pub fn paid(
    unit: &str,
    target: &Target<'_>,
    profiles: &[Profile],
    counts: &Counts,
    account: &Usage<'_>,
) -> Result<Value, String> {
    let language = Some(target.language);
    let estimate = scrydex::plan(
        unit,
        target.asked(scrydex::PROVIDER),
        language,
        profiles,
        counts,
    )?;
    let is_lorcana = unit.contains(":lorcana:");
    let game = if is_lorcana { "lorcana" } else { "one-piece" };
    let set = segment(target.set);
    let of_one = estimate["requestStrategy"] == "single-record";
    let (scope, fields, size) = match (of_one, unit.contains(":sealed-product:")) {
        (true, _) => ("set-reference", "", None),
        (_, true) => ("expansion-sealed-products", SEALED, Some(100)),
        _ if is_lorcana => ("expansion-cards", LORCANA_CARDS, Some(250)),
        _ => ("expansion-cards", CARDS, Some(250)),
    };
    let plan = match scope {
        "set-reference" => format!("scrydex:{game}:set:{set}"),
        "expansion-cards" => format!("scrydex:{game}:expansion:{set}:cards"),
        _ => format!("scrydex:{game}:expansion:{set}:sealed"),
    };
    let source = &estimate["countSource"];
    let mut usage = Map::new();
    if !source.is_null() {
        usage.insert("countSource".into(), source.clone());
    }
    for member in [
        "requestStrategy",
        "estimateState",
        "estimatedRequestCount",
        "estimateReason",
    ] {
        usage.insert(member.into(), estimate[member].clone());
    }
    let counted = source.get("pageSize").cloned();
    usage.insert("pageSize".into(), counted.unwrap_or_else(|| json!(size)));
    let fields: Vec<&str> = fields
        .split(',')
        .filter(|field| !field.is_empty())
        .collect();
    usage.insert("selectedFields".into(), json!(fields));
    let alone = of_one
        .then_some("Selected set-reference import uses the Scrydex expansion detail endpoint.");
    usage.insert("perRecordFallbackReason".into(), json!(alone));
    let mut usage = Value::Object(usage);
    account.tell(&mut usage);
    let facts = (
        json!(of_one.then_some(1)),
        estimate["transportSteps"].clone(),
        usage,
    );
    Ok(target.told([scope.to_owned(), plan], facts))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target<'a>(set: &'a str, name: Option<&'a str>) -> Target<'a> {
        Target {
            set,
            name,
            language: "en",
        }
    }

    fn key(provider: &str, unit: &str, set: &str, name: Option<&str>) -> Value {
        let told = free(provider, unit, &target(set, name)).expect("a plan");
        json!([
            told["targetId"],
            told["name"],
            told["scopeKey"],
            told["planKey"],
            told["estimatedPayloads"]
        ])
    }

    #[test]
    fn each_provider_writes_a_set_its_own_way() {
        let cards = "tcgdex:pokemon:single-card:source-observation-import";
        let told = key("TCGdex ", cards, "sv01", Some("Scarlet"));
        assert_eq!(
            told,
            json!(["sv01", "Scarlet", "expansion", "tcgdex:en:sv01", null])
        );
        let told = key(
            "mtgjson",
            "mtgjson:mtg:set:reference-data",
            "blb",
            Some("Bloomburrow"),
        );
        assert_eq!(
            told,
            json!(["set:blb", "Bloomburrow", "set", "mtgjson:set:BLB", 1])
        );
        let told = key(
            "scryfall",
            "scryfall:mtg:single-card:image-evidence",
            "BLB",
            None,
        );
        assert_eq!(told[3], "scryfall:image:set:blb");
        let told = key(
            "ygoprodeck",
            "ygoprodeck:yugioh:single-card:reference-data",
            "LOB",
            Some(" Legend of Blue-Eyes: 25th! "),
        );
        assert_eq!(told[3], "ygoprodeck:cards:set:legend-of-blue-eyes-25th");
        let sealed = "ygojson:yugioh:sealed-product:reference-data";
        assert!(free("ygojson", sealed, &target("a", None)).is_err());
        assert!(free("nobody", "nobody:x", &target("a", None)).is_err());
    }

    #[test]
    fn an_import_at_scrydex_says_what_the_account_was_seen_as() {
        let account = Usage {
            check: "checked",
            credits: Some("credits"),
            degraded: None,
        };
        let told = |unit: &str| {
            paid(unit, &target("OP-01", None), &[], &Counts::new(), &account).expect("a plan")
        };
        let set = told("scrydex:one-piece:set:reference-data");
        assert_eq!(set["planKey"], "scrydex:one-piece:set:op-01");
        assert_eq!(set["estimatedPayloads"], 1);
        assert_eq!(set["usageEstimate"]["pageSize"], Value::Null);
        assert_eq!(set["usageEstimate"]["creditDiagnostic"], "credits");
        let cards = told("scrydex:lorcana:single-card:source-observation-import");
        assert_eq!(cards["scopeKey"], "expansion-cards");
        assert_eq!(cards["planKey"], "scrydex:lorcana:expansion:op-01:cards");
        let usage = &cards["usageEstimate"];
        assert_eq!(usage["pageSize"], 250);
        assert_eq!(usage["estimateState"], "estimate-unavailable");
        assert_eq!(usage["selectedFields"].as_array().map(Vec::len), Some(16));
        assert!(usage.get("countSource").is_none());
    }
}
