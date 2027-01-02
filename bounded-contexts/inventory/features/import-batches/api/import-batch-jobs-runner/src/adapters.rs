//! What a row's columns say, in the words an import has for them
//! (domain/import-source-adapters.ts): every source has its own columns, and
//! `import_sources.json` tells which of them is what.
use crate::{
    selection::{is_alike, plain},
    snapshot::{Intent, Reference, SourceRow},
    validation::number,
};
use chase_sets_projection_runner::js;
use serde_json::Value;
use std::{collections::HashSet, sync::LazyLock};

/// `inventoryImportSourceProfiles`, as the API answers them.
pub static PROFILES: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("import_sources.json")).expect("the profiles are JSON")
});

/// The most copies of a listing an export may show.
const MOST: i64 = 1_000_000;
/// `customTcgplayerListingReason`
pub const CUSTOM: &str = "Custom TCGplayer listings have no TCGplayer SKU to link.";

/// A row's columns and their texts, in the order its file or its stored copy has them.
pub type Columns<'a> = [(&'a str, &'a str)];
type Values = Vec<(String, String)>;

/// Why a row's columns come to nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Unread {
    /// No source is called that.
    Source,
    /// It is not a row of its source, which its seller reads in these words.
    Row(String),
}

/// `profile.nativePassthrough`: whether a source is in Chase Sets' own words, and not a
/// marketplace's file.
pub fn is_native(source: &str) -> bool {
    profile(source).is_some_and(|profile| profile["nativePassthrough"] == true)
}

fn profile(source: &str) -> Option<&'static Value> {
    let mut profiles = list(&PROFILES);
    profiles.find(|profile| profile["sourceKey"] == source)
}

/// `normalize` of one row. `location` is where its stock goes if the row does not say.
pub fn normalize(
    source: &str,
    number: i32,
    columns: &Columns<'_>,
    location: Option<&str>,
) -> Result<SourceRow, Unread> {
    let profile = profile(source).ok_or(Unread::Source)?;
    let place = place(profile, columns);
    let location = js::trim(location.unwrap_or_default());
    let live = match source {
        "tcgplayer-csv" => live(number, columns, place, location)?,
        _ => None,
    };
    let is_live = live.is_some();
    let mut values = live.unwrap_or_else(|| mapped(profile, columns, place, location));
    let kept = values.iter().filter(|_| is_live);
    let kept: Vec<_> = kept.map(|(key, value)| (&**key, &**value)).collect();
    // Of a Live export only its stock is kept, and nothing else it says.
    let columns = if is_live { &kept } else { columns };
    let name = if is_live {
        read(&values, "rowNote").unwrap_or_default().to_owned()
    } else {
        joined(&values, texts(profile, "displayNameValueKeys"))
    };
    let references = references(profile, columns, &values, js::trim(&name));
    let options = options(profile, columns);
    let fingerprint = fingerprint(source, number, &values, &references, &options);
    values.sort_by(|(a, _), (b, _)| (a.len(), a).cmp(&(b.len(), b)));
    Ok(SourceRow {
        number,
        values,
        references,
        options,
        fingerprint,
    })
}

fn list(of: &Value) -> impl Iterator<Item = &Value> {
    of.as_array().into_iter().flatten()
}

fn texts<'a>(of: &'a Value, key: &str) -> impl Iterator<Item = &'a str> {
    list(&of[key]).filter_map(Value::as_str)
}

fn read<'a>(values: &'a Values, key: &str) -> Option<&'a str> {
    let mut values = values.iter();
    let (_, value) = values.find(|(name, _)| name == key)?;
    Some(value)
}

/// Puts a value over what a row says under that name.
pub fn set(values: &mut Values, key: &str, value: String) {
    match values.iter_mut().find(|(name, _)| name == key) {
        Some((_, kept)) => *kept = value,
        None => values.push((key.into(), value)),
    }
}

fn is_blank(text: &str) -> bool {
    js::trim(text).is_empty()
}

/// `valueByHeader`: the first column of one of these names that is filled. An empty one may stand
/// beside it.
fn filled<'a>(
    columns: &Columns<'a>,
    names: impl Iterator<Item = &'static str>,
    is_described: bool,
) -> &'a str {
    let names: Vec<_> = names.collect();
    let mut columns = columns.iter().filter(|(_, text)| !is_blank(text));
    let column = columns.find(|(column, _)| {
        let column = if is_described { bare(column) } else { column };
        names.iter().any(|name| is_alike(name, column))
    });
    column.map_or("", |(_, text)| js::trim(text))
}

/// What eBay calls one of a card's descriptors: `CD:Grade - (ID: 27502)` is its grade.
fn bare(column: &str) -> &str {
    let is_descriptor = |mark: &str| ["cd", "cda"].iter().any(|of| mark.eq_ignore_ascii_case(of));
    let Some((_, name)) = column.split_once(':').filter(|of| is_descriptor(of.0)) else {
        return column;
    };
    let numbered = || {
        let name = js::trim(name).strip_suffix(')')?;
        let id = name.trim_end_matches(|c: char| c.is_ascii_digit());
        let mark = id.trim_end_matches(js::is_whitespace);
        let at = mark.len().checked_sub("(ID:".len())?;
        let is_id = id.len() < name.len() && mark.get(at..)?.eq_ignore_ascii_case("(ID:");
        is_id.then(|| &mark[..at])
    };
    numbered().unwrap_or(name)
}

/// `storageLocationName`: where the row says it is kept, by the profile's first name for it.
fn place<'a>(profile: &'static Value, columns: &Columns<'a>) -> &'a str {
    let names = texts(profile, "storageLocationNameHeaders");
    let mut places = names.map(|name| filled(columns, [name].into_iter(), false));
    places.find(|place| !place.is_empty()).unwrap_or_default()
}

/// `mappedValue` of each value the profile names, and the row's note.
fn mapped(profile: &'static Value, columns: &Columns<'_>, place: &str, location: &str) -> Values {
    let mut values: Values = Vec::new();
    if profile["nativePassthrough"] == true {
        let columns = columns.iter();
        values.extend(columns.map(|(name, text)| ((*name).into(), (*text).into())));
    }
    if !place.is_empty() {
        set(&mut values, "storageLocation", place.into());
    }
    for mapping in list(&profile["values"]) {
        let key = mapping["targetKey"].as_str().unwrap_or_default();
        let of = |key: &str| read(&values, key).unwrap_or_default();
        let own = columns.iter().find(|(name, _)| *name == key);
        let own = read(&values, key).or(own.map(|(_, text)| *text));
        let is_graded = matches!(key, "ebayGrader" | "ebayCertificate");
        let is_placed = mapping["defaultFromInput"].is_null() || !is_blank(of("storageLocation"));
        let mut others = texts(mapping, "fallbackValueKeys").map(of);
        let given = [
            own.unwrap_or_default(),
            mapping["copyFrom"].as_str().map(of).unwrap_or_default(),
            filled(columns, texts(mapping, "headers"), is_graded),
            if is_placed { "" } else { location },
            others.find(|text| !is_blank(text)).unwrap_or_default(),
        ];
        let given = given.into_iter().find(|text| !text.is_empty());
        let given = given.unwrap_or_default();
        let value = match mapping["transform"].as_str() {
            Some("decimal") => ungrouped(&given.replace('$', "")),
            Some("integer") => ungrouped(given),
            Some("positive-integer-or-empty") if !is_positive(given) => String::new(),
            Some("positive-integer-or-empty") => given.into(),
            _ => js::trim(given).into(),
        };
        set(&mut values, key, value);
    }
    let noted = match &profile["rowNoteValueKeys"] {
        Value::Null => "displayNameValueKeys",
        _ => "rowNoteValueKeys",
    };
    if texts(profile, noted).next().is_some() {
        let note = joined(&values, texts(profile, noted));
        set(&mut values, "rowNote", note);
    }
    values
}

/// `displayName`.
fn joined(values: &Values, keys: impl Iterator<Item = &'static str>) -> String {
    let said = keys.filter_map(|key| read(values, key));
    let said: Vec<_> = said.filter(|text| !text.is_empty()).collect();
    said.join(" | ")
}

/// `Number(value) > 0`
fn is_positive(text: &str) -> bool {
    let text = js::trim(text);
    matches!(text, "Infinity" | "+Infinity") || number(text).is_some_and(|number| number > 0.0)
}

fn is_digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

/// `integerText`: commas are left out only where they separate thousands, so that "10,50" is not
/// read as 1050.
fn ungrouped(text: &str) -> String {
    let text = js::trim(text);
    let (whole, cents) = text.split_once('.').unwrap_or((text, "0"));
    let (first, groups) = whole.split_once(',').unwrap_or((whole, ""));
    let first = first.strip_prefix('-').unwrap_or(first);
    let is_grouped = is_digits(first)
        && first.len() <= 3
        && !first.starts_with('0')
        && groups.split(',').all(|of| is_digits(of) && of.len() == 3)
        && is_digits(cents);
    if is_grouped {
        text.replace(',', "")
    } else {
        text.into()
    }
}

/// `externalReferences`.
fn references(
    profile: &'static Value,
    columns: &Columns<'_>,
    values: &Values,
    name: &str,
) -> Vec<Reference> {
    let mut seen = HashSet::new();
    let reference = |candidate: &'static Value| {
        let of = |key: &str| candidate[key].as_str().unwrap_or_default();
        let said = match candidate["valueKey"].as_str() {
            Some(key) => js::trim(read(values, key).unwrap_or_default()),
            None => filled(columns, texts(candidate, "headers"), false),
        };
        let key = format!("{}{said}", of("externalKeyPrefix")).to_lowercase();
        let provider = of("providerKey").to_owned();
        let is_new = !said.is_empty() && seen.insert(format!("{provider}:{key}"));
        is_new.then(|| Reference {
            provider,
            key,
            name: (!name.is_empty()).then(|| name.into()),
            intent: Intent::read(of("targetIntent")),
        })
    };
    let candidates = list(&profile["externalReferenceCandidates"]);
    candidates.filter_map(reference).collect()
}

/// `selectedOptionCandidates`: what the source calls a dimension, and the option it gives for it.
fn options(profile: &'static Value, columns: &Columns<'_>) -> Vec<(String, String)> {
    let inferred = list(&profile["selectedOptionInference"]).map(|rule| {
        let dimension = rule["dimensionKey"].as_str().unwrap_or_default();
        (dimension, filled(columns, texts(rule, "headers"), false))
    });
    let is_native = profile["nativePassthrough"] == true;
    let named = columns.iter().filter(|_| is_native).filter_map(|column| {
        let (mark, dimension) = js::trim(column.0).split_at_checked("option:".len())?;
        let is_option = mark.eq_ignore_ascii_case("option:");
        is_option.then(|| (js::trim(dimension), js::trim(column.1)))
    });
    let mut seen = HashSet::new();
    let said = inferred.chain(named);
    let said = said.filter(|(dimension, option)| !dimension.is_empty() && !option.is_empty());
    let said = said.filter(|(dimension, option)| seen.insert([plain(dimension), plain(option)]));
    said.map(|(dimension, option)| (dimension.into(), option.into()))
        .collect()
}

/// `hasTcgplayerLiveColumns`
fn is_live(mut names: impl Iterator<Item = impl AsRef<str>>) -> bool {
    names.any(|name| ["tcgplayerid", "addtoquantity"].contains(&name.as_ref()))
}

/// `refusedRow`: a row that is not read keeps its number and why, and in a Live export that it is one of
/// those.
pub fn refused(source: &str, number: i32, columns: &Columns<'_>, why: &str) -> SourceRow {
    let mut values = vec![("importSkipReason".to_owned(), why.to_owned())];
    if source == "tcgplayer-csv" && is_live(columns.iter().map(|(name, _)| plain(name))) {
        values.push(("pendingQuantityDelta".into(), "0".into()));
    }
    SourceRow {
        number,
        fingerprint: fingerprint(source, number, &values, &[], &[]),
        values,
        references: Vec::new(),
        options: Vec::new(),
    }
}

/// `fingerprint`: what a row is told apart by when its seller corrects it.
fn fingerprint(
    source: &str,
    number: i32,
    values: &Values,
    references: &[Reference],
    options: &[(String, String)],
) -> String {
    let references = references.iter().map(|of| {
        let intent = of.intent.map_or("", Intent::as_str);
        format!("{}:{}:{intent}", of.provider, of.key)
    });
    let options = options.iter();
    let options =
        options.map(|(dimension, option)| format!("{}:{}", plain(dimension), plain(option)));
    let mut options: Vec<_> = options.collect();
    options.sort();
    let mut parts = vec![
        source.to_owned(),
        number.to_string(),
        references.collect::<Vec<_>>().join(","),
        options.join(","),
    ];
    let said = [
        "catalogItemId",
        "storageLocationId",
        "totalQuantity",
        "acquisitionOccurredAt",
        "listingPriceAmount",
        "listingPriceCurrencyCode",
    ];
    parts.extend(said.map(|key| read(values, key).unwrap_or_default().to_owned()));
    parts.join("|")
}

/// `liveStockValues`: what a TCGplayer Live export says of a listing, or nothing for another file of
/// theirs. A row that was read before has only these values left.
fn live(
    number: i32,
    columns: &Columns<'_>,
    place: &str,
    location: &str,
) -> Result<Option<Values>, Unread> {
    let kept = |key: &str| columns.iter().find(|(name, _)| *name == key);
    let named = columns.iter();
    let named: Vec<_> = named
        .map(|(name, text)| (plain(name), js::trim(text)))
        .collect();
    let is_retained = !is_live(named.iter().map(|(name, _)| name));
    let was_read = kept("pendingQuantityDelta").is_some() && kept("tcgplayerSku").is_some();
    if is_retained && !was_read {
        return Ok(None);
    }
    // Of two columns that read as the same, the last one counts.
    let any = |keys: &[&str]| {
        let last = |key: &&str| {
            let column = named.iter().rev().find(|(name, _)| name == key);
            column.map(|(_, text)| *text)
        };
        keys.iter().find_map(last)
    };
    let said = |keys: &[&str]| any(keys).unwrap_or_default();
    let filled = |keys: &[&str]| {
        let mut texts = keys.iter().map(|key| said(&[key]));
        texts.find(|text| !text.is_empty()).unwrap_or_default()
    };
    let mut values: Values = Vec::new();
    let mut tell = |key: &str, value: &str| values.push((key.into(), value.into()));
    let own = said(&["storagelocationid"]);
    let is_told = !own.is_empty() || !place.is_empty();
    tell("storageLocationId", if is_told { own } else { location });
    if !place.is_empty() {
        tell("storageLocation", place);
    }
    let condition = said(&["condition"]);
    tell("condition", condition);
    let (title, set) = (filled(&["productname", "title"]), said(&["setname"]));
    let noted = |parts: [&str; 3]| {
        let parts = parts.into_iter().filter(|part| !part.is_empty());
        parts.collect::<Vec<_>>().join(" | ")
    };
    let id = filled(&["tcgplayercustomlistingid", "tcgplayerid", "tcgplayersku"]);
    if id.strip_prefix("C-").is_some_and(is_digits) {
        let label = noted([id, title, set]);
        for (key, value) in [
            ("tcgplayerCustomListingId", id),
            ("tcgplayerSku", ""),
            ("tcgplayerProductId", ""),
            ("totalQuantity", "0"),
            ("sourceQuantity", "0"),
            ("pendingQuantityDelta", "0"),
            ("lowPriceAmount", ""),
            ("marketPriceAmount", ""),
            ("askingPriceAmount", ""),
            ("sourcePriceAmount", ""),
            ("importSkipReason", CUSTOM),
        ] {
            tell(key, value);
        }
        let note =
            format!("Not imported: custom TCGplayer listing {label} has no TCGplayer SKU to link.");
        tell("rowNote", &note);
        return Ok(Some(values));
    }
    let refused = |reason: &str| {
        Unread::Row(format!(
            "Invalid TCGplayer Live stock row {number}: {reason}."
        ))
    };
    let names = |id: &str| is_digits(id) && !id.starts_with('0');
    let product = said(&["tcgplayerproductid", "productid"]);
    if !names(id) || !(product.is_empty() || names(product)) {
        return Err(refused("invalid-input"));
    }
    let count = |text: &str, least: i64| {
        let size = text.strip_prefix('-').unwrap_or(text);
        let count: Option<i64> = (size == "0" || names(size)).then(|| text.parse().ok())?;
        count.filter(|count| (least..=MOST).contains(count))
    };
    let total = count(said(&["totalquantity"]), 0);
    let added = any(&["addtoquantity", "pendingquantitydelta"]).unwrap_or("0");
    let (Some(total), Some(added)) = (total, count(added, -MOST)) else {
        return Err(refused("invalid-integer"));
    };
    let asking = said(&["tcgmarketplaceprice", "askingpriceamount"]);
    // The column a source's price is kept in holds no more.
    let price = cents(asking).filter(|cents| *cents < 1_000_000_000_000);
    let price = price.map(|cents| format!("{}.{:02}", cents / 100, cents % 100));
    let note = if is_retained {
        kept("rowNote").map_or("", |(_, note)| *note).to_owned()
    } else {
        noted([title, set, condition])
    };
    let (total, added) = (total.to_string(), added.to_string());
    for (key, value) in [
        ("tcgplayerSku", id),
        ("tcgplayerProductId", product),
        ("totalQuantity", &total),
        ("sourceQuantity", &total),
        ("pendingQuantityDelta", &added),
        ("lowPriceAmount", said(&["tcglowprice", "lowpriceamount"])),
        (
            "marketPriceAmount",
            said(&["tcgmarketprice", "marketpriceamount"]),
        ),
        ("askingPriceAmount", asking),
        ("sourcePriceAmount", price.as_deref().unwrap_or_default()),
        ("rowNote", &note),
    ] {
        tell(key, value);
    }
    Ok(Some(values))
}

/// `parseTcgplayerMoneyToMinorUnits`: an amount in cents, if it is whole in them.
fn cents(text: &str) -> Option<i64> {
    let (whole, rest) = text.split_once('.').unwrap_or((text, "0"));
    let is_whole = whole == "0" || (is_digits(whole) && !whole.starts_with('0'));
    let (cents, less) = rest.split_at_checked(2).unwrap_or((rest, ""));
    let is_money = is_whole && is_digits(rest) && less.bytes().all(|digit| digit == b'0');
    let cents = is_money.then(|| format!("{whole}{cents:0<2}").parse().ok())?;
    cents.filter(|cents: &i64| *cents <= 9_007_199_254_740_991)
}
