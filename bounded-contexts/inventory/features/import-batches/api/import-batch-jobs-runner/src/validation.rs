//! What an import's row comes to, without what is looked up for it
//! (`createInventoryImportRowValidator` of api/runtime.ts).
use crate::{
    selection::{Choice, value_called},
    snapshot::{Intent, Mode, Reference, SourceRow},
};
use chase_sets_projection_runner::{
    js,
    time::{days_from_civil, days_in_month},
};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

/// The largest amount a row's column holds.
const MOST_MONEY: f64 = 9_999_999_999.99;

/// What of its import a row is read with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Import {
    pub mode: Mode,
    /// Whether the file is in Chase Sets' own words, and not a marketplace's.
    pub native: bool,
    /// Milliseconds since the epoch.
    pub now: i64,
}

/// How the row's product was found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Resolution {
    Native,
    Resolved,
    Unresolved,
}

impl Resolution {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Native => "native",
            Self::Resolved => "resolved",
            Self::Unresolved => "unresolved",
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Quantity {
    pub delta: Option<i32>,
    pub set: Option<i32>,
}

impl Quantity {
    /// `displayQuantity`.
    pub fn shown(&self) -> Option<i32> {
        self.delta.or(self.set)
    }
}

/// What the row asks for beside its product and where it goes.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Terms {
    pub acquired_at: Option<String>,
    pub cost: Option<String>,
    pub cost_currency: Option<String>,
    pub price: Option<String>,
    pub price_currency: Option<String>,
    pub cap: Option<i32>,
    pub source_price: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Validated {
    pub reference: Option<Reference>,
    pub quantity: Quantity,
    /// `totalQuantity`, which is 0 for a row its source leaves out.
    pub total: Option<i32>,
    pub resolution: Resolution,
    pub item: Option<String>,
    pub product: Option<String>,
    pub choices: Vec<Choice>,
    pub location: Option<String>,
    pub terms: Terms,
    pub sku: Option<String>,
    pub note: Option<String>,
    /// What the seller has to correct. A row with none is accepted.
    pub errors: Vec<String>,
    /// Whether it waits for the seller's TCGplayer listing review.
    pub held: bool,
}

impl Validated {
    pub fn status(&self) -> &'static str {
        if self.errors.is_empty() {
            "accepted"
        } else {
            "rejected"
        }
    }

    /// A row its source says to leave out, for the reason it gives.
    pub fn skipped(row: &SourceRow) -> Option<Self> {
        let reason = clean(row, "importSkipReason")?;
        Some(Self {
            reference: None,
            quantity: Quantity::default(),
            total: Some(0),
            resolution: Resolution::Unresolved,
            item: None,
            product: None,
            choices: Vec::new(),
            location: clean(row, "storageLocationId").map(str::to_owned),
            terms: Terms::default(),
            sku: None,
            note: clean(row, "rowNote").map(str::to_owned),
            errors: vec![reason.to_owned()],
            held: false,
        })
    }
}

/// A value of the row that says something, trimmed.
pub fn clean<'a>(row: &'a SourceRow, key: &str) -> Option<&'a str> {
    row.value(key).map(js::trim).filter(|text| !text.is_empty())
}

/// `optionEntries`.
pub fn choices(row: &SourceRow) -> Vec<Choice> {
    let choice = |(key, value): &(String, String)| {
        let (dimension, option) = (key.strip_prefix("option:")?, js::trim(value));
        (!option.is_empty()).then(|| Choice {
            dimension: dimension.to_owned(),
            option: option.to_owned(),
        })
    };
    row.values.iter().filter_map(choice).collect()
}

/// `normalizeExternalReferences`.
pub fn references(row: &SourceRow) -> Vec<Reference> {
    let lower = |text: &str| js::trim(text).to_lowercase();
    let mut references: Vec<Reference> = Vec::new();
    for stored in &row.references {
        let (provider, key) = (lower(&stored.provider), lower(&stored.key));
        // As `provider:key`, which two different pairs can share.
        let same = |before: &Reference| {
            format!("{}:{}", before.provider, before.key) == format!("{provider}:{key}")
        };
        if references.iter().any(same) {
            continue;
        }
        let name = stored.name.as_deref().map(js::trim);
        references.push(Reference {
            name: name.filter(|name| !name.is_empty()).map(str::to_owned),
            intent: stored.intent,
            provider,
            key,
        });
    }
    references
}

/// The references in the order they are looked up: a barcode names the same
/// product everywhere, so it goes before what one seller or provider calls it.
pub fn candidates(references: &[Reference]) -> Vec<&Reference> {
    let barcode = |of: &&Reference| of.intent == Some(Intent::Gtin) && gtin(&of.key).is_some();
    let mut candidates: Vec<_> = references.iter().collect();
    candidates.sort_by_key(|of| !barcode(of));
    candidates
}

/// `normalizeGtin`: a barcode of 8, 12, 13 or 14 digits as 14, if its last digit
/// checks the others.
pub fn gtin(text: &str) -> Option<String> {
    let digits: String = text.chars().filter(char::is_ascii_digit).collect();
    if !matches!(digits.len(), 8 | 12 | 13 | 14) {
        return None;
    }
    let digit = |byte: u8| u32::from(byte - b'0');
    let (check, body) = digits.as_bytes().split_last()?;
    let weights = [3, 1].into_iter().cycle();
    let sum: u32 = body
        .iter()
        .rev()
        .zip(weights)
        .map(|(of, by)| digit(*of) * by)
        .sum();
    ((10 - sum % 10) % 10 == digit(*check)).then(|| format!("{digits:0>14}"))
}

/// `sellerSkuFromAccountSkuReference`: the seller's SKU, as the row writes it if
/// that is the same one.
pub fn seller_sku(reference: &Reference, row: &SourceRow) -> Option<String> {
    let named = js::trim(reference.key.strip_prefix("sku:")?);
    let written = clean(row, "sellerSku").filter(|sku| sku.to_lowercase() == named);
    let sku = written.unwrap_or(named);
    (!sku.is_empty()).then(|| sku.to_owned())
}

/// Of a seller's SKU they have not mapped.
pub fn unmapped(sku: &str) -> String {
    format!("Seller SKU '{sku}' is not mapped for this account.")
}

/// `accountSkuMappingConflictMessage`.
pub fn ambiguous(sku: &str, mappings: &[(String, Vec<Choice>)]) -> String {
    let options = |choices: &[Choice]| {
        let options = choices
            .iter()
            .map(|of| format!("{}:{}", of.dimension, of.option));
        options.collect::<Vec<_>>().join("|")
    };
    let choice = |(item, choices): &(String, Vec<Choice>)| match choices.as_slice() {
        [] => format!("{item} (no options)"),
        choices => format!("{item} ({})", options(choices)),
    };
    let choices: Vec<_> = mappings.iter().map(choice).collect();
    let choices = choices.join(", ");
    format!("Seller SKU '{sku}' has multiple mappings for this account: {choices}.")
}

/// Of a row none of whose references is known here.
pub fn unknown(references: &[Reference]) -> String {
    if references.len() == 1 {
        return "External product reference is not mapped to a Chase Sets catalog item.".into();
    }
    let named = references
        .iter()
        .map(|of| format!("{}:{}", of.provider, of.key));
    let named = named.collect::<Vec<_>>().join(", ");
    format!("External product references are not mapped to Chase Sets catalog items: {named}.")
}

/// `storageLocationLabelForRow`.
pub fn location_name(row: &SourceRow) -> Option<&str> {
    let names = [
        "storageLocation",
        "Storage Location Name",
        "Location",
        "Location Name",
    ];
    value_called(row, &names)
}

/// `storageLocationNameKey`: the same for two spellings of one name, which differ
/// in case or the spaces around it alone.
fn spelled(name: &str) -> String {
    let name: String = js::trim(name).nfc().collect();
    name.to_lowercase()
}

/// `storageLocationNameWords`: the words and numbers of a name, by which another
/// location is suggested and never used.
fn words(name: &str) -> String {
    // `\p{L}` and `\p{M}` make words, `\p{N}` numbers. The squared and circled
    // letters are symbols, though alphabetic.
    let number = |c: char| -> Option<bool> {
        let symbol = ('\u{1f130}'..='\u{1f189}').contains(&c);
        let letter = is_combining_mark(c) || (c.is_alphabetic() && !symbol);
        (c.is_numeric() || letter).then(|| c.is_numeric())
    };
    let name: String = name.nfkc().collect();
    let (mut words, mut last) = (String::new(), None);
    for c in name.to_lowercase().chars() {
        let kind = number(c);
        if kind.is_some() {
            if kind != last && !words.is_empty() {
                words.push(' ');
            }
            words.push(c);
        }
        last = kind;
    }
    words
}

/// `resolveStorageLocationIdByLabel`, among the seller's `(id, name)` that are not
/// archived.
pub fn located(name: &str, locations: &[(String, String)]) -> Result<String, String> {
    let said = spelled(name);
    let mut matches = locations.iter().filter(|(_, name)| spelled(name) == said);
    match (matches.next(), matches.next()) {
        (Some((id, _)), None) => return Ok(id.clone()),
        (Some(_), Some(_)) => {
            return Err(format!(
                "Storage location '{name}' is ambiguous. Use storageLocationId instead."
            ));
        }
        (None, _) => {}
    }
    let (said, names) = (words(name), locations.iter().map(|(_, name)| name.as_str()));
    let close = names
        .clone()
        .filter(|name| !said.is_empty() && words(name) == said);
    let close: Vec<_> = close.map(|name| format!("'{name}'")).collect();
    let names = names.collect::<Vec<_>>().join(", ");
    let rest = if !close.is_empty() {
        format!("Did you mean {}? Use the exact name.", close.join(" or "))
    } else if names.is_empty() {
        "There are no active storage locations.".into()
    } else {
        format!("Valid active storage locations: {names}.")
    };
    Err(format!("Storage location '{name}' was not found. {rest}"))
}

/// `importedQuantity`.
pub fn quantity(row: &SourceRow, mode: Mode, errors: &mut Vec<String>) -> Quantity {
    let mut refuse = |message: &str| {
        errors.push(message.into());
        Quantity::default()
    };
    let Some(value) = clean(row, "totalQuantity") else {
        return refuse("totalQuantity is required.");
    };
    let Some(count) = whole(value) else {
        return refuse("totalQuantity must be a whole number.");
    };
    let Some(count) = integer(count) else {
        return refuse("totalQuantity is too large.");
    };
    match mode {
        Mode::Replace if count < 0 => {
            refuse("replace imports require totalQuantity to be zero or greater.")
        }
        Mode::Replace => Quantity {
            delta: None,
            set: Some(count),
        },
        Mode::Add if count == 0 => {
            refuse("add imports require totalQuantity to be a non-zero whole number.")
        }
        Mode::Add => Quantity {
            delta: Some(count),
            set: None,
        },
    }
}

impl Terms {
    /// The rest of `validateRow`, of a row that shows `quantity`.
    pub fn read(
        row: &SourceRow,
        import: Import,
        quantity: Option<i32>,
        errors: &mut Vec<String>,
    ) -> Self {
        let code = |text: &&str| text.len() == 3 && text.bytes().all(|of| of.is_ascii_alphabetic());
        let (cost, currency) = (
            clean(row, "acquisitionCostAmount"),
            clean(row, "acquisitionCostCurrencyCode"),
        );
        let mut terms = Self {
            cost: amount(cost, "acquisitionCostAmount", Least::Zero, errors),
            cost_currency: currency
                .filter(code)
                .filter(|code| code.bytes().all(|of| of.is_ascii_uppercase()))
                .map(str::to_owned),
            ..Self::default()
        };
        if cost.is_some() != currency.is_some() {
            errors.push(
                "acquisitionCostAmount and acquisitionCostCurrencyCode must be supplied together."
                    .into(),
            );
        }
        if currency.is_some() && terms.cost_currency.is_none() {
            errors.push(
                "acquisitionCostCurrencyCode must be an uppercase three-letter ISO-4217 code."
                    .into(),
            );
        }
        // A row that adds no stock never uses its purchase date.
        let stocks = quantity.unwrap_or(1) > 0;
        if let Some(at) = clean(row, "acquisitionOccurredAt").filter(|_| stocks) {
            match acquired(at, import.now) {
                Ok(()) => terms.acquired_at = Some(at.to_owned()),
                Err(refusal) => errors.push(refusal.into()),
            }
        }
        // A marketplace's file always has a currency and takes its cap from the
        // quantity, so there a draft takes a price and stock to sell.
        let mut unsaid = Vec::new();
        let given = clean(row, "listingPriceAmount");
        let usable = amount(given, "price", Least::Cent, &mut unsaid).is_some();
        if !import.native && given.is_some() && !usable && stocks {
            errors.push(
                "We can't use this price. Write it as a number above 0, such as 10.50 or 1,050.00."
                    .into(),
            );
        }
        let drafts = import.native || (usable && quantity.unwrap_or(0) > 0);
        let listing = |key: &str| clean(row, key).filter(|_| drafts);
        let (price, currency, cap) = (
            listing("listingPriceAmount"),
            listing("listingPriceCurrencyCode"),
            listing("listingQuantityCap"),
        );
        terms.price = amount(price, "listingPriceAmount", Least::Cent, errors);
        terms.price_currency = currency.filter(code).map(str::to_ascii_uppercase);
        if let Some(cap) = cap {
            match whole(cap).filter(|cap| *cap > 0.0).map(integer) {
                Some(Some(cap)) => terms.cap = Some(cap),
                Some(None) => errors.push("listingQuantityCap is too large.".into()),
                None => errors.push("listingQuantityCap must be a positive whole number.".into()),
            }
        }
        // A marketplace's source price is a copy of the price refused above.
        let source_price = clean(row, "sourcePriceAmount");
        let told = if import.native {
            &mut *errors
        } else {
            &mut unsaid
        };
        terms.source_price = amount(source_price, "sourcePriceAmount", Least::Zero, told);
        if price.is_none() && currency.is_none() && cap.is_none() {
            return terms;
        }
        if price.is_none() {
            errors.push("listingPriceAmount is required when listingQuantityCap is set.".into());
        }
        if cap.is_none() {
            errors.push("listingQuantityCap is required when listingPriceAmount is set.".into());
        }
        let refusal = match (currency, import.native) {
            (Some(_), _) if terms.price_currency.is_some() => None,
            (None, true) => {
                Some("listingPriceCurrencyCode is required when listingPriceAmount is set.")
            }
            (None, false) => Some(
                "This price needs a currency. Put a code such as USD in the file's Currency column.",
            ),
            (Some(_), true) => {
                Some("listingPriceCurrencyCode must be a three-letter ISO-4217 code.")
            }
            (Some(_), false) => Some(
                "The currency for this price isn't valid. Put a three-letter code such as USD in the file's Currency column.",
            ),
        };
        errors.extend(refusal.map(str::to_owned));
        if terms
            .cap
            .zip(quantity)
            .is_some_and(|(cap, total)| cap > total)
        {
            errors.push("listingQuantityCap cannot exceed totalQuantity.".into());
        }
        terms
    }
}

/// The least an amount may be.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Least {
    Zero,
    Cent,
}

/// `optionalMoneyAmount` and `moneyAmount`.
fn amount(
    value: Option<&str>,
    name: &str,
    least: Least,
    errors: &mut Vec<String>,
) -> Option<String> {
    let written = money(value?).filter(|amount| least == Least::Zero || *amount > 0.0);
    let refusal = match written {
        Some(amount) if amount <= MOST_MONEY => return Some(js::to_fixed_2(amount)),
        Some(_) => "is too large.",
        None if least == Least::Zero => "must be a zero-or-greater decimal amount.",
        None => "must be a positive decimal amount.",
    };
    errors.push(format!("{name} {refusal}"));
    None
}

/// `MONEY_PATTERN`: digits, and at most two more after a point.
fn money(text: &str) -> Option<f64> {
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|of| of.is_ascii_digit());
    let (whole, cents) = text.split_once('.').unwrap_or((text, "0"));
    let written = digits(whole) && digits(cents) && cents.len() <= 2;
    text.parse().ok().filter(|_| written)
}

/// A whole number that a row's column holds.
fn integer(count: f64) -> Option<i32> {
    // Whole and in range, so nothing of it is lost.
    (count.abs() <= f64::from(i32::MAX)).then_some(count as i32)
}

/// `Number` of a trimmed text, if that is whole.
fn whole(text: &str) -> Option<f64> {
    let based = [(["0x", "0X"], 16), (["0o", "0O"], 8), (["0b", "0B"], 2)];
    for (prefixes, base) in based {
        let mut prefixes = prefixes.into_iter();
        if let Some(digits) = prefixes.find_map(|prefix| text.strip_prefix(prefix)) {
            let sum =
                |sum: f64, c: char| Some(sum * f64::from(base) + f64::from(c.to_digit(base)?));
            let number = digits.chars().try_fold(0.0, sum)?;
            return (!digits.is_empty() && number.is_finite()).then_some(number);
        }
    }
    let decimal = |byte: u8| byte.is_ascii_digit() || b"+-.eE".contains(&byte);
    let number: f64 = text.bytes().all(decimal).then(|| text.parse().ok())??;
    (number.is_finite() && number.fract() == 0.0).then_some(number)
}

/// `optionalAcquisitionOccurredAt`: why a purchase instant cannot be right.
pub fn acquired(text: &str, now: i64) -> Result<(), &'static str> {
    let Instant { at, real, ahead } = instant(text)
        .ok_or("acquisitionOccurredAt must be a valid timezone-bearing RFC3339 instant.")?;
    // 1900-01-01T00:00:00Z.
    if at < -2_208_988_800_000 {
        Err("Purchase date is before 1900. Check the year.")
    } else if !real {
        Err("Purchase date isn't a real date. Check the day and month.")
    } else if ahead > 15 {
        Err("Purchase date has a time zone that doesn't exist. Check the end of the date.")
    } else if at > now {
        Err("Purchase date is in the future. Check the date.")
    } else {
        Ok(())
    }
}

struct Instant {
    /// Milliseconds since the epoch.
    at: i64,
    /// Whether the calendar has its day. V8 takes a 31st of any month.
    real: bool,
    /// The hours of its offset, which V8 takes up to 23.
    ahead: u32,
}

/// `Date.parse` of an RFC 3339 instant.
fn instant(text: &str) -> Option<Instant> {
    let (local, rest) = text.split_at_checked(19)?;
    let digits = |text: &str| -> Option<u32> {
        let written = text.bytes().all(|byte| byte.is_ascii_digit());
        written.then(|| text.parse().ok())?
    };
    let part = |from: usize, to: usize| digits(local.get(from..to)?);
    let marks = [(4, b'-'), (7, b'-'), (10, b'T'), (13, b':'), (16, b':')];
    if marks
        .iter()
        .any(|(at, mark)| local.as_bytes()[*at] != *mark)
    {
        return None;
    }
    let (year, month, day) = (part(0, 4)?, part(5, 7)?, part(8, 10)?);
    let (hour, minute, second) = (part(11, 13)?, part(14, 16)?, part(17, 19)?);
    let (fraction, zone) = match rest.strip_prefix('.') {
        Some(rest) => {
            let end = rest.bytes().position(|byte| !byte.is_ascii_digit())?;
            (1..=9).contains(&end).then(|| rest.split_at(end))?
        }
        None => ("", rest),
    };
    let (ahead, past) = if zone == "Z" {
        (0, 0)
    } else {
        let (hours, minutes) = zone.strip_prefix(['+', '-'])?.split_once(':')?;
        let two = hours.len() == 2 && minutes.len() == 2;
        two.then(|| Some((digits(hours)?, digits(minutes)?)))??
    };
    let east = if zone.starts_with('-') { -1 } else { 1 };
    let midnight = hour == 24 && minute + second == 0 && fraction.bytes().all(|of| of == b'0');
    let read = (1..=12).contains(&month)
        && (1..=31).contains(&day)
        && (hour < 24 || midnight)
        && minute < 60
        && second < 60
        && ahead < 24
        && past < 60;
    read.then(|| {
        let [year, month, day] = [year, month, day].map(i64::from);
        let [hour, minute, second] = [hour, minute, second].map(i64::from);
        let minutes = hour * 60 + minute - east * i64::from(ahead * 60 + past);
        // V8 keeps the first three digits of a fraction.
        let millis = format!("{fraction:0<3}")[..3].parse::<i64>().unwrap_or(0);
        Instant {
            // Counts on from the month's first, so a 31st of a shorter month too.
            at: days_from_civil(year, month, day) * 86_400_000
                + (minutes * 60 + second) * 1000
                + millis,
            real: day <= days_in_month(year, month),
            ahead,
        }
    })
}
