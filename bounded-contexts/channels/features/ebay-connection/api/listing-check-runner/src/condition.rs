//! What eBay calls the condition a card is in, and the certificate of a slab
//! (`domain/condition.ts`).
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::HashMap;
use unicode_normalization::UnicodeNormalization;

const CONDITION: &str = "dim_seed_condition";
const COMPANY: &str = "dim_seed_grading_company";
const GRADE: &str = "dim_seed_grade";

/// eBay's trading card scale has four steps.
const UNGRADED: &str = "USED_VERY_GOOD";
const STEP: &str = "40001";
const STEPS: [(&str, &str); 7] = [
    ("chc_seed_condition_pristine", "400010"),
    ("chc_seed_condition_mint", "400010"),
    ("chc_seed_condition_near_mint", "400010"),
    ("chc_seed_condition_excellent", "400015"),
    ("chc_seed_condition_good", "400016"),
    ("chc_seed_condition_poor", "400017"),
    ("chc_seed_condition_damaged", "400017"),
];
const GRADED: &str = "LIKE_NEW";
/// eBay's descriptor of who graded a card.
pub const GRADER: &str = "27501";
const GRADERS: [(&str, &str); 6] = [
    ("chc_seed_grading_company_psa", "275010"),
    ("chc_seed_grading_company_bgs", "275013"),
    ("chc_seed_grading_company_cgc", "275015"),
    ("chc_seed_grading_company_sgc", "275016"),
    ("chc_seed_grading_company_tag", "2750115"),
    ("chc_seed_grading_company_ace", "2750119"),
];
/// Its descriptor of the grade.
pub const AWARDED: &str = "27502";
/// Its descriptor of the certificate's number.
pub const CERTIFICATE: &str = "27503";
const GRADES: [(&str, &str); 13] = [
    ("chc_seed_grade_pristine_10", "275020"),
    ("chc_seed_grade_gem_mint_10", "275020"),
    ("chc_seed_grade_mint_95", "275021"),
    ("chc_seed_grade_mint_9", "275022"),
    ("chc_seed_grade_nm_mt_85", "275023"),
    ("chc_seed_grade_nm_mt_8", "275024"),
    ("chc_seed_grade_nm_7", "275026"),
    ("chc_seed_grade_ex_6", "275028"),
    ("chc_seed_grade_ex_5", "2750210"),
    ("chc_seed_grade_vg_4", "2750212"),
    ("chc_seed_grade_good_3", "2750214"),
    ("chc_seed_grade_good_2", "2750216"),
    ("chc_seed_grade_poor_1", "2750218"),
];

/// A condition as eBay states it (`EbayCondition`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Condition {
    pub condition: String,
    /// The ids of its descriptors, each with the id of its value.
    pub descriptors: Vec<(String, String)>,
}

/// The options a stored selection names, as pairs of a dimension and an option
/// (`parseSelections`).
pub fn chosen(options: &Value) -> Vec<(String, String)> {
    let named = |option: &Value, name: &str| option.get(name)?.as_str().map(str::to_owned);
    let options = options.as_array().into_iter().flatten();
    options
        .filter_map(|option| Some((named(option, "dimensionId")?, named(option, "optionId")?)))
        .collect()
}

/// eBay's condition for a product with these options, as pairs of a dimension and an
/// option. One without a condition or a grade to choose, such as a sealed box, is sold
/// new. None where eBay has no known equivalent: nothing is matched or claimed then.
pub fn of(options: &[(String, String)], graded: bool) -> Option<Condition> {
    let chosen: HashMap<&str, &str> = options
        .iter()
        .map(|(dimension, option)| (dimension.as_str(), option.as_str()))
        .collect();
    let value = |dimension: &str, values: &[(&str, &'static str)]| {
        let option = chosen.get(dimension)?;
        let found = values.iter().find(|(name, _)| name == option)?;
        Some(found.1.to_owned())
    };
    if graded {
        let company = value(COMPANY, &GRADERS)?;
        let awarded = value(GRADE, &GRADES)?;
        return Some(Condition {
            condition: GRADED.to_owned(),
            descriptors: vec![(GRADER.to_owned(), company), (AWARDED.to_owned(), awarded)],
        });
    }
    if chosen.is_empty() {
        return Some(Condition {
            condition: "NEW".to_owned(),
            descriptors: Vec::new(),
        });
    }
    Some(Condition {
        condition: UNGRADED.to_owned(),
        descriptors: vec![(STEP.to_owned(), value(CONDITION, &STEPS)?)],
    })
}

/// The lower steps of the raw scale, as eBay's category for cards of no game has them and as
/// the one for card games does.
const OTHER_STEPS: [(&str, &str); 3] = [
    ("400011", "400015"),
    ("400012", "400016"),
    ("400013", "400017"),
];
/// Graders eBay lists for card games only: PCA, PCG, Ace, TCG and ARK.
const GAME_GRADERS: [&str; 5] = ["2750111", "2750118", "2750119", "2750121", "2750122"];

/// The same condition in eBay's category for cards of no game. None when it does not have it
/// (`ebayOtherCardCondition`).
pub fn of_no_game(known: &Condition) -> Option<Condition> {
    let mut descriptors = known.descriptors.clone();
    for (id, value) in &mut descriptors {
        if id == GRADER && GAME_GRADERS.contains(&value.as_str()) {
            return None;
        }
        let other = OTHER_STEPS
            .iter()
            .find(|(_, game)| id == STEP && value == game);
        if let Some((other, _)) = other {
            *value = (*other).to_owned();
        }
    }
    Some(Condition {
        condition: known.condition.clone(),
        descriptors,
    })
}

/// One comparable value for a condition and its descriptors, whichever side states it and in
/// whichever category (`ebayConditionKey`).
pub fn key(condition: &str, descriptors: &[(String, String)]) -> String {
    if descriptors.is_empty() {
        return condition.to_owned();
    }
    let in_a_game = |(id, value): &(String, String)| {
        let game = OTHER_STEPS
            .iter()
            .find(|(other, _)| id == STEP && value == other);
        let value = game.map_or(value.as_str(), |(_, game)| *game);
        (id.clone(), value.to_owned())
    };
    let mut sorted: Vec<_> = descriptors.iter().map(in_a_game).collect();
    // As JavaScript sorts a list of pairs: by their text.
    sorted.sort_by_cached_key(|(id, value)| -> Vec<u16> {
        format!("{id},{value}").encode_utf16().collect()
    });
    let mut parts = vec![json!(condition)];
    parts.extend(sorted.into_iter().map(|(id, value)| json!([id, value])));
    Value::Array(parts).to_string()
}

/// The same value for a condition that a seller's mapping names. A text that is no such value
/// stays as it is (`ebayMappedConditionKey`).
pub fn mapped_key(target: String) -> String {
    if !target.starts_with('[') {
        return target;
    }
    match serde_json::from_str::<Vec<Value>>(&target).as_deref() {
        Ok([Value::String(condition), stated @ ..]) if !stated.is_empty() => {
            let pairs = stated.iter().map(|pair| match pair.as_array()?.as_slice() {
                [Value::String(id), Value::String(value)] => Some((id.clone(), value.clone())),
                _ => None,
            });
            let pairs: Option<Vec<_>> = pairs.collect();
            pairs.map_or(target, |pairs| key(condition, &pairs))
        }
        _ => target,
    }
}

/// The same value for a card listing that states only its descriptors, which eBay allows
/// with one condition each. None when it states none.
pub fn card_key(descriptors: &[(String, String)]) -> Option<String> {
    let graded = descriptors
        .iter()
        .any(|(id, _)| id == GRADER || id == AWARDED);
    let condition = if graded { GRADED } else { UNGRADED };
    (!descriptors.is_empty()).then(|| key(condition, descriptors))
}

/// The condition a key names without its descriptors, and whether each of those has a value
/// (`readEbayConditionKey`).
pub fn stated(key: &str) -> (String, bool) {
    let Ok(Value::Array(parts)) = serde_json::from_str(key) else {
        return (key.to_owned(), true);
    };
    let named = parts.first().and_then(Value::as_str).unwrap_or_default();
    (
        named.to_owned(),
        parts.iter().skip(1).all(|pair| pair[1] != ""),
    )
}

/// Whether a card is sold in this condition, which needs its details to be compared.
pub fn card(condition: &str) -> bool {
    condition == GRADED || condition == UNGRADED
}

/// A slab's certificate as a comparable value (`ebayCertificate`).
pub fn certificate(value: Option<&str>) -> Option<String> {
    let normal: String = value?.nfkc().collect();
    let mut text = normal.to_uppercase();
    text.retain(|c| !js::is_whitespace(c));
    let text = text.strip_prefix('#').unwrap_or(&text);
    (!text.is_empty()).then(|| text.to_owned())
}

/// Text without a real number ("N/A", "0") identifies nothing.
pub fn identifying(certificate: Option<&str>) -> Option<&str> {
    certificate.filter(|text| text.contains(|c| matches!(c, '1'..='9')))
}
