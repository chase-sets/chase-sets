//! What an import of a set at a provider would ask for. Nothing is asked here.
use crate::championship;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

/// Where an import looks: the set by its id and by its name, both without blanks around them.
#[derive(Clone, Copy, Debug, Default)]
pub struct Asked<'a> {
    pub set_id: Option<&'a str>,
    pub set_name: Option<&'a str>,
}

/// The number of answers and requests an import takes, and its steps.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Import {
    pub payloads: Option<u32>,
    pub steps: Vec<&'static str>,
    /// Why one request is enough, for a provider that says so, and what else it says of its use.
    pub usage: Option<Usage>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Usage {
    pub reason: &'static str,
    pub credit: Option<&'static str>,
    pub degraded: Option<&'static str>,
}

/// What a provider answers to being asked for a plan.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Planned {
    Import(Import),
    Refused(String),
    /// No adapter is registered for the provider.
    Unknown,
}

const LORCAST: (&str, &str) = (
    "Lorcast is a public API with no credentialed usage or credit endpoint.",
    "Respect Lorcast rate guidance: cache API data for at least 24 hours and pace requests.",
);
const PROMO: &str =
    "allCards.json is the only LorcanaJSON file that publishes a promo grouping's cards.";

/// The provider's key as adapters are looked up.
pub(crate) fn normal(provider: &str) -> String {
    js::trim(provider).to_lowercase()
}

pub fn is_known(provider: &str) -> bool {
    const KNOWN: [&str; 10] = [
        "reference-cards",
        "tcgdex",
        "tcgplayer",
        "mtgjson",
        "lorcanajson",
        "lorcast",
        "scryfall",
        "ygoprodeck",
        "ygojson",
        "scrydex",
    ];
    KNOWN.contains(&normal(provider).as_str())
}

/// Whether the provider says that it has no imports to plan.
pub fn plans_none(provider: &str) -> bool {
    normal(provider) == "tcgplayer"
}

pub fn plan(provider: &str, unit: &str, asked: Asked<'_>) -> Planned {
    let provider = normal(provider);
    let by_id = asked.set_id.or(asked.set_name);
    let planned = match provider.as_str() {
        "reference-cards" => Ok(import(
            Some(1),
            vec!["Load fixture payload", "Attach fixture provenance"],
        )),
        "tcgdex" => tcgdex(unit, asked.set_id),
        "mtgjson" => mtgjson(unit, asked.set_name),
        "lorcanajson" => lorcanajson(unit, by_id),
        "lorcast" => lorcast(unit, by_id, asked.set_name),
        "scryfall" => scryfall(unit, by_id),
        "ygoprodeck" => ygoprodeck(unit, asked.set_name),
        "ygojson" => ygojson(unit, by_id, asked.set_name),
        _ => return Planned::Unknown,
    };
    match planned {
        Ok(import) => Planned::Import(import),
        Err(words) => Planned::Refused(words),
    }
}

fn import(payloads: Option<u32>, steps: Vec<&'static str>) -> Import {
    Import {
        payloads,
        steps,
        usage: None,
    }
}

/// The unit has to be one of a provider's own.
fn known(name: &str, units: &[&str], unit: &str) -> Result<(), String> {
    if units.contains(&unit) {
        return Ok(());
    }
    Err(format!(
        "{name} adapter does not support Catalog integration unit '{unit}'."
    ))
}

fn tcgdex(unit: &str, set: Option<&str>) -> Result<Import, String> {
    known(
        "TCGdex",
        &["tcgdex:pokemon:single-card:source-observation-import"],
        unit,
    )?;
    set.ok_or("TCGdex expansion import planning requires a setId or expansionId scope value.")?;
    Ok(import(
        None,
        vec![
            "Fetch TCGdex expansion metadata",
            "Fetch TCGdex card payloads",
            "Attach payload provenance",
        ],
    ))
}

fn mtgjson(unit: &str, set: Option<&str>) -> Result<Import, String> {
    const SET: &str = "mtgjson:mtg:set:reference-data";
    known(
        "MTGJSON",
        &["mtgjson:mtg:single-card:reference-data", SET],
        unit,
    )?;
    let set = set.ok_or("MTGJSON import planning requires setCode.")?;
    if unit != SET
        && let Some(words) = championship::mtgjson_cards_refused(set)
    {
        return Err(words);
    }
    Ok(if unit == SET {
        import(
            Some(1),
            vec!["Fetch MTGJSON set file", "Attach set reference provenance"],
        )
    } else {
        import(
            None,
            vec![
                "Fetch MTGJSON set file",
                "Select all card payloads",
                "Attach card reference provenance",
            ],
        )
    })
}

/// `^Q?\d+$` of the code in capitals: the sets that have a file of their own.
fn has_file(set: &str) -> bool {
    let set = set.to_uppercase();
    let digits = set.strip_prefix('Q').unwrap_or(&set);
    !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit())
}

fn lorcanajson(unit: &str, set: Option<&str>) -> Result<Import, String> {
    const SET: &str = "lorcanajson:lorcana:set:reference-data";
    known(
        "LorcanaJSON",
        &["lorcanajson:lorcana:single-card:reference-data", SET],
        unit,
    )?;
    let has_file = has_file(set.ok_or("LorcanaJSON import planning requires setCode.")?);
    let fetch = if has_file {
        "Fetch LorcanaJSON set file"
    } else {
        "Fetch LorcanaJSON allCards.json for the promo grouping"
    };
    let (payloads, steps, reason) = if unit == SET {
        let mut steps = vec![fetch, "Attach set reference provenance"];
        if has_file {
            steps.push("Use allCards.json only for option discovery");
        }
        (
            Some(1),
            steps,
            "One selected set file contains set metadata and card list.",
        )
    } else {
        (
            None,
            vec![
                fetch,
                "Select all card payloads from the selected set",
                "Attach card reference provenance",
            ],
            "One selected set file contains every card payload for the set.",
        )
    };
    Ok(Import {
        payloads,
        steps,
        usage: Some(Usage {
            reason: if has_file { reason } else { PROMO },
            credit: None,
            degraded: None,
        }),
    })
}

/// `^(?:\d{1,3}|[a-z]{1,3}\d{0,3})$`, in any case.
fn is_lorcast_code(set: &str) -> bool {
    let letters = set.bytes().take_while(u8::is_ascii_alphabetic).count();
    let digits = &set.as_bytes()[letters..];
    letters <= 3
        && digits.len() <= 3
        && letters + digits.len() > 0
        && digits.iter().all(u8::is_ascii_digit)
}

fn lorcast(unit: &str, set: Option<&str>, name: Option<&str>) -> Result<Import, String> {
    const SET: &str = "lorcast:lorcana:set:reference-data";
    known(
        "Lorcast",
        &["lorcast:lorcana:single-card:reference-data", SET],
        unit,
    )?;
    let code = set.ok_or("Lorcast import planning requires setCode.")?;
    if name == Some(code) && !is_lorcast_code(code) {
        return Err(format!(
            "'{code}' is a set name, not a Lorcast set code. Accept the set that provider discovery found, or enter its code."
        ));
    }
    const CACHED: &str = "Prefer cached set payloads for repeat diagnostics";
    let (payloads, steps, reason) = if unit == SET {
        (
            Some(1),
            vec![
                "Fetch Lorcast selected set endpoint",
                "Attach set reference provenance",
                CACHED,
            ],
            "One selected set request returns set metadata.",
        )
    } else {
        (
            None,
            vec![
                "Fetch Lorcast set cards endpoint",
                "Attach card reference provenance",
                CACHED,
            ],
            "One selected-set cards request returns every card payload for the set.",
        )
    };
    Ok(Import {
        payloads,
        steps,
        usage: Some(Usage {
            reason,
            credit: Some(LORCAST.0),
            degraded: Some(LORCAST.1),
        }),
    })
}

fn scryfall(unit: &str, set: Option<&str>) -> Result<Import, String> {
    known(
        "Scryfall",
        &[
            "scryfall:mtg:single-card:reference-data",
            "scryfall:mtg:single-card:image-evidence",
        ],
        unit,
    )?;
    let set = set.ok_or("Scryfall import planning requires setCode, cardId, or exactName.")?;
    if let Some(words) = championship::code_refused(set) {
        return Err(words);
    }
    Ok(import(
        None,
        vec![
            "Search Scryfall prints by set",
            "Attach Scryfall card provenance",
        ],
    ))
}

fn ygoprodeck(unit: &str, set: Option<&str>) -> Result<Import, String> {
    const SET: &str = "ygoprodeck:yugioh:set:reference-data";
    known(
        "YGOPRODeck",
        &["ygoprodeck:yugioh:single-card:reference-data", SET],
        unit,
    )?;
    if unit == SET {
        set.ok_or("YGOPRODeck set import planning requires setName or setCode.")?;
        return Ok(import(
            Some(1),
            vec![
                "Fetch YGOPRODeck card set list",
                "Select set reference",
                "Attach set provenance",
            ],
        ));
    }
    set.ok_or("YGOPRODeck card import planning requires setName, setCode, cardId, or cardName.")?;
    Ok(import(
        None,
        vec![
            "Fetch YGOPRODeck cards by card set",
            "Select card print payloads",
            "Attach card provenance",
        ],
    ))
}

/// `^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$`, in any case.
fn is_ygojson_id(set: &str) -> bool {
    let lengths = set.split('-').map(str::len);
    lengths.eq([8, 4, 4, 4, 12]) && set.bytes().all(|b| b == b'-' || b.is_ascii_hexdigit())
}

fn ygojson(unit: &str, set: Option<&str>, name: Option<&str>) -> Result<Import, String> {
    const SET: &str = "ygojson:yugioh:set:reference-data";
    known(
        "YGOJSON",
        &[SET, "ygojson:yugioh:sealed-product:reference-data"],
        unit,
    )?;
    if unit != SET {
        // A scope names a set, never one product.
        return Err("YGOJSON sealed-product import planning requires sealedProductId.".to_owned());
    }
    let id = set.ok_or("YGOJSON set import planning requires setId.")?;
    if name == Some(id) && !is_ygojson_id(id) {
        return Err(format!(
            "'{id}' is a set name, not a YGOJSON set id. Accept the set that provider discovery found, or enter its id."
        ));
    }
    Ok(import(
        Some(1),
        vec!["Fetch YGOJSON set file", "Attach set reference provenance"],
    ))
}

impl Import {
    /// The estimate as a plan keeps it.
    pub fn estimate(&self) -> Value {
        let usage = self.usage.as_ref();
        json!({
            "targetCount": self.payloads,
            "requestStrategy": usage.map(|_| "bulk-first"),
            "estimatedRequestCount": usage.map(|_| 1),
            "countSource": null,
            "enforcedAdmissionMaximum": null,
            "estimateState": if usage.is_some() { "estimated" } else { "unavailable" },
            "estimateReason": usage.map(|usage| usage.reason),
            "usageCheckState": usage.map(|_| "not-supported"),
            "creditDiagnostic": usage.and_then(|usage| usage.credit),
            "degradedDiagnostic": usage.and_then(|usage| usage.degraded),
            "transportSteps": self.steps,
        })
    }
}
