//! The body of a policy as a seller sends it, and what is kept of it: the create command of `domain.ts`
//! and `recognizeAuthoringIntent` of `authoring-intent.ts`.

use crate::health::goals::parameters;
use chase_sets_api_mounts::{coerce, money::cents};
use chase_sets_pricing_repricing_round_planner::{Goal, goals};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

/// `REPRICING_POLICY_PERCENT_MAGNITUDE_CAP`
const MOST_PERCENT: f64 = 1_000.0;
/// `Number.MAX_SAFE_INTEGER`
pub const MOST_SAFE: f64 = 9_007_199_254_740_991.0;

/// How far the one knob of each preset goes, and how old a listing has to be for the last of them.
pub const PRESETS: [(&str, [i64; 3]); 4] = [
    ("track-market", [-25, 25, 0]),
    ("beat-lowest", [0, 15, 2]),
    ("premium", [0, 30, 5]),
    ("slow-stock", [0, 30, 10]),
];
pub const AGE_DAYS: [i64; 3] = [14, 180, 45];

/// Why there is no policy of a body.
#[derive(Debug, PartialEq)]
pub enum Refused {
    /// `RepricingPolicyValidationError`, whose words the seller is told.
    Told(String),
    /// A value is of another kind than its place has, which JavaScript stumbles over.
    Unread,
}

type Result<T> = std::result::Result<T, Refused>;

fn told<T>(message: impl Into<String>) -> Result<T> {
    Err(Refused::Told(message.into()))
}

fn holds(holds: bool, message: impl Into<String>) -> Result<()> {
    if holds { Ok(()) } else { told(message) }
}

/// A member of a value, where only nothing at all has none to ask for.
fn member<'a>(of: Option<&'a Value>, name: &str) -> Result<Option<&'a Value>> {
    match of {
        None | Some(Value::Null) => Err(Refused::Unread),
        Some(of) => Ok(of.get(name)),
    }
}

fn is(value: Option<&Value>, text: &str) -> bool {
    value.and_then(Value::as_str) == Some(text)
}

fn number(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64)
}

pub fn whole(value: Option<&Value>, least: f64, most: f64) -> bool {
    number(value).is_some_and(|value| value.fract() == 0.0 && (least..=most).contains(&value))
}

/// `tryMoneyToCents`
pub fn unsigned(amount: &str) -> Option<i64> {
    cents(amount).filter(|_| !amount.starts_with('-'))
}

/// `HH:MM`
fn is_clock(text: &str) -> bool {
    let is_written = text.len() == 5
        && text.bytes().enumerate().all(|(at, byte)| match at {
            2 => byte == b':',
            _ => byte.is_ascii_digit(),
        });
    is_written && text[..2] < *"24" && text[3..] < *"60"
}

/// `Number(value)`, where a comparison asks for it.
fn compared(value: Option<&Value>) -> Result<f64> {
    value.map_or(Ok(f64::NAN), |value| {
        coerce::number(value).ok_or(Refused::Unread)
    })
}

/// The `length` of a value, which is no number for one that has none.
fn length(of: Option<&Value>) -> Result<f64> {
    match of {
        Some(Value::String(text)) => Ok(js::length(text) as f64),
        Some(Value::Array(items)) => Ok(items.len() as f64),
        of => compared(member(of, "length")?),
    }
}

fn items(of: Option<&Value>) -> Result<&[Value]> {
    let items = of.and_then(Value::as_array).ok_or(Refused::Unread)?;
    Ok(items)
}

fn trimmed(value: Option<&Value>) -> Result<&str> {
    let text = value.and_then(Value::as_str).ok_or(Refused::Unread)?;
    Ok(js::trim(text))
}

/// The members a value has of its own. A list or a text has its places.
fn own(value: Option<&Value>) -> Result<Map<String, Value>> {
    let places = |count: usize| (0..count).map(|place| (place.to_string(), Value::Null));
    match value {
        None | Some(Value::Null) => Err(Refused::Unread),
        Some(Value::Object(fields)) => Ok(fields.clone()),
        Some(Value::Array(items)) => Ok(places(items.len()).collect()),
        Some(Value::String(text)) => Ok(places(js::length(text)).collect()),
        Some(_) => Ok(Map::new()),
    }
}

/// The scope, exclusions, rules and daily limit that are kept of a body, with how its seller made it if
/// the body still says what that comes to.
pub fn kept(body: &Value) -> Result<Value> {
    normalized(body, Source::Submitted)
}

/// Previously saved policies could contain an unknown grading. Do not refuse to read them.
pub fn stored(body: &Value) -> Result<Value> {
    normalized(body, Source::Stored)
}

#[derive(Clone, Copy)]
enum Source {
    Submitted,
    Stored,
}

fn normalized(body: &Value, source: Source) -> Result<Value> {
    let rules = rules(body.get("rules"), source)?;
    let scope = scope(body.get("scope"))?;
    let excluded = excluded(body)?;
    together(body, &scope, &excluded, &rules)
}

/// The same with the name, for a policy that is changed. What is wrong with it is said in another order.
pub fn revised(body: &Value) -> Result<Map<String, Value>> {
    let name = trimmed(body.get("name"))?;
    holds(!name.is_empty(), "Repricing policy name must not be blank.")?;
    let scope = scope(body.get("scope"))?;
    let excluded = excluded(body)?;
    let rules = rules(body.get("rules"), Source::Submitted)?;
    let mut revised = Map::from_iter([("name".to_owned(), name.into())]);
    if let Value::Object(kept) = together(body, &scope, &excluded, &rules)? {
        revised.extend(kept);
    }
    Ok(revised)
}

fn excluded(body: &Value) -> Result<Vec<String>> {
    match body.get("excludedListingIds") {
        given if is_falsy(given) => Ok(Vec::new()),
        given => ids(given, "Excluded listing id"),
    }
}

/// The daily limit is looked at last.
fn together(body: &Value, scope: &Value, excluded: &[String], rules: &[Value]) -> Result<Value> {
    let most = body.get("maxChangesPerDay");
    if !whole(most, 1.0, 500.0) {
        return told("Max changes per day must be a whole number between 1 and 500.");
    }
    let mut kept = json!({
        "scope": scope,
        "excludedListingIds": excluded,
        "rules": rules,
        "maxChangesPerDay": most,
    });
    if let Some(source) = made(body)? {
        let intent = json!({
            "version": 1,
            "compilerVersion": 1,
            "source": source,
            "semanticBody": js::identity(&kept),
        });
        kept["authoringIntent"] = intent;
    }
    Ok(kept)
}

pub fn is_falsy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null | Value::Bool(false)) => true,
        Some(Value::String(text)) => text.is_empty(),
        value => number(value) == Some(0.0),
    }
}

/// Each id once, in JavaScript's order: `normalizeIdList`.
fn ids(given: Option<&Value>, name: &str) -> Result<Vec<String>> {
    let given = items(given)?.iter();
    let given = given.map(|id| trimmed(Some(id)).map(str::to_owned));
    let mut ids: Vec<String> = given.collect::<Result<_>>()?;
    let is_said = ids.iter().all(|id| !id.is_empty());
    holds(is_said, format!("{name} entries must not be blank."))?;
    js::sort(&mut ids);
    ids.dedup();
    Ok(ids)
}

fn scope(given: Option<&Value>) -> Result<Value> {
    let some = |ids: Vec<String>, name: &str| {
        let message = format!("{name} must include at least one entry.");
        holds(!ids.is_empty(), message).map(|()| ids)
    };
    let kind = member(given, "kind")?.and_then(Value::as_str);
    match kind {
        Some("all-listings") => Ok(given.cloned().unwrap_or_default()),
        Some("catalog-filter") => {
            let name = "Catalog filter category";
            let ids = some(ids(member(given, "categoryIds")?, name)?, name)?;
            Ok(json!({ "kind": kind, "categoryIds": ids }))
        }
        Some("listing-set") => {
            let name = "Explicit listing set";
            let ids = some(ids(member(given, "listingIds")?, name)?, name)?;
            Ok(json!({ "kind": kind, "listingIds": ids }))
        }
        _ => Err(Refused::Unread),
    }
}

fn rules(given: Option<&Value>, source: Source) -> Result<Vec<Value>> {
    let count = length(given)?;
    holds(
        count > 0.0,
        "A repricing policy must define at least one rule.",
    )?;
    let message = "A repricing policy cannot define more than 20 rules.";
    holds(count <= 20.0, message)?;
    let mut rules = Vec::new();
    for rule in items(given)? {
        let conditions = items(member(Some(rule), "conditions")?)?.iter();
        let conditions: Vec<Value> = conditions
            .map(|given| condition(given, source))
            .collect::<Result<_>>()?;
        let directive = directive(rule.get("directive"))?;
        rules.push(json!({ "conditions": conditions, "directive": directive }));
    }
    let last = rules.len() - 1;
    for (place, rule) in rules.iter().enumerate() {
        let is_for_all = rule["conditions"] == json!([]);
        if place == last {
            let message = "The last rule in a repricing policy's pipeline must be the unconditional default rule.";
            holds(is_for_all, message)?;
        } else {
            let message = "Only the last rule in a repricing policy's pipeline may be unconditional (the default rule).";
            holds(!is_for_all, message)?;
        }
    }
    Ok(rules)
}

fn condition(given: &Value, source: Source) -> Result<Value> {
    let at = |name: &str| given.get(name);
    let some = |name: &str, message: &str| {
        let is_some = number(at(name)).is_some_and(|count| count.fract() == 0.0 && count > 0.0);
        holds(is_some, message)
    };
    match at("type").and_then(Value::as_str) {
        Some("category") => {
            let id = trimmed(at("categoryId"))?;
            let message = "A category condition requires a non-empty category id.";
            holds(!id.is_empty(), message)?;
            return Ok(json!({ "type": "category", "categoryId": id }));
        }
        Some("item-grading") => holds(
            matches!(source, Source::Stored)
                || matches!(
                    at("grading").and_then(Value::as_str),
                    Some("raw" | "graded" | "sealed-wrapper")
                ),
            "Choose a valid item form.",
        )?,
        Some("cost-basis-present" | "cost-basis-absent") => {}
        Some("quantity-at-least") => some(
            "quantity",
            "A quantity-at-least condition requires a positive whole number.",
        )?,
        Some("listing-age-at-least") => some(
            "days",
            "A listing-age-at-least condition requires a positive whole number of days.",
        )?,
        Some("competing-listing-count-at-least") => some(
            "count",
            "A competing-listing-count-at-least condition requires a positive whole number.",
        )?,
        Some("schedule-window") => {
            let days = at("daysOfWeek");
            let message = "A schedule-window condition requires at least one day of week.";
            holds(length(days)? > 0.0, message)?;
            let message = "A schedule-window condition's days of week must be integers between 0 (Sunday) and 6 (Saturday).";
            let are_days = items(days)?.iter().all(|day| whole(Some(day), 0.0, 6.0));
            holds(are_days, message)?;
            for (name, message) in [
                (
                    "startTime",
                    "A schedule-window condition's start time must be HH:MM.",
                ),
                (
                    "endTime",
                    "A schedule-window condition's end time must be HH:MM.",
                ),
            ] {
                let time = coerce::text(at(name)).ok_or(Refused::Unread)?;
                holds(is_clock(&time), message)?;
            }
        }
        _ => return Err(Refused::Unread),
    }
    Ok(given.clone())
}

fn directive(given: Option<&Value>) -> Result<Value> {
    let at = |name: &str| member(given, name);
    let (floor, least) = floor(at("floor")?)?;
    let ceiling = match at("ceiling")? {
        Some(Value::Null) => Value::Null,
        ceiling => {
            let (ceiling, most) = self::ceiling(ceiling)?;
            let message = if floor["mode"] == "absolute" {
                "A rule's floor must be less than its ceiling."
            } else {
                "A rule's cost-basis floor's absolute fallback must be less than its ceiling."
            };
            holds(most.is_none_or(|most| least < most), message)?;
            ceiling
        }
    };
    let moved = at("maxMovePercent")?;
    let is_moved = |most: f64| most > 0.0 && most <= 100.0;
    holds(
        moved == Some(&Value::Null) || number(moved).is_some_and(is_moved),
        "A rule's max move percent must be greater than zero and at most 100.",
    )?;
    let anchors = anchors(at("anchorChain")?)?;
    let currency = at("currencyCode")?;
    let guardrails = match at("guardrails")? {
        None => None,
        given => Some(guardrails(given, &anchors)?),
    };
    let has_preset = |guardrails: &Vec<Value>| {
        let mut thresholds = guardrails.iter().map(|own| &own["thresholdsCents"]);
        thresholds.any(|own| own == "founder-usd")
    };
    if guardrails.as_ref().is_some_and(has_preset) && self::currency(currency)? != "USD" {
        return told("guardrail-preset-requires-usd");
    }
    let mut kept = json!({ "currencyCode": self::currency(currency)?, "anchorChain": anchors });
    if let Some(guardrails) = guardrails {
        kept["guardrails"] = guardrails.into();
    }
    kept["offset"] = offset(at("offset")?)?;
    kept["floor"] = floor;
    kept["ceiling"] = ceiling;
    kept["tolerance"] = tolerance(at("tolerance")?)?;
    kept["rounding"] = rounding(at("rounding")?)?;
    kept["maxMovePercent"] = moved.cloned().unwrap_or_default();
    kept["terminal"] = terminal(at("terminal")?, least)?;
    Ok(kept)
}

/// `normalizeMoneyAmount`: an amount above nothing as it was written, and in cents.
fn amount<'a>(given: Option<&'a Value>, name: &str) -> Result<(&'a str, i64)> {
    let text = trimmed(given)?;
    match unsigned(text) {
        None => told(format!("{name} must be a valid decimal amount.")),
        Some(0) => told(format!("{name} must be greater than zero.")),
        Some(cents) => Ok((text, cents)),
    }
}

/// `normalizePercentMagnitude`
fn percent(given: Option<&Value>, name: &str, least: f64) -> Result<Value> {
    let Some(value) = number(given) else {
        return told(format!("{name} must be a finite number."));
    };
    let message = format!("{name} must be between {least} and {MOST_PERCENT}.");
    holds((least..=MOST_PERCENT).contains(&value), message)?;
    Ok(json!({ "mode": "percent", "percent": value }))
}

/// `normalizeCurrencyCode`
fn currency(given: Option<&Value>) -> Result<String> {
    let code = match given {
        None | Some(Value::Null) => String::new(),
        given => trimmed(given)?.to_uppercase(),
    };
    let is_code = code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_uppercase());
    holds(is_code, "Rule currency code must be a three-letter code.")?;
    Ok(code)
}

/// A floor, with the least it can come to.
fn floor(given: Option<&Value>) -> Result<(Value, i64)> {
    if is(member(given, "mode")?, "absolute") {
        let (text, cents) = amount(member(given, "amount")?, "Floor amount")?;
        return Ok((json!({ "mode": "absolute", "amount": text }), cents));
    }
    let margin = number(member(given, "marginPercent")?).filter(|margin| *margin >= 0.0);
    let Some(margin) = margin else {
        return told("Cost-basis floor margin percent must be zero or greater.");
    };
    let message = format!("Cost-basis floor margin percent must be at most {MOST_PERCENT}.");
    holds(margin <= MOST_PERCENT, message)?;
    let name = "Cost-basis floor absolute fallback amount";
    let (text, cents) = amount(member(given, "absoluteFallbackAmount")?, name)?;
    let floor = json!({
        "mode": "cost-basis-plus-margin",
        "marginPercent": margin,
        "absoluteFallbackAmount": text,
    });
    Ok((floor, cents))
}

/// A ceiling, with what it comes to if that is known.
fn ceiling(given: Option<&Value>) -> Result<(Value, Option<i64>)> {
    if is(member(given, "mode")?, "absolute") {
        let (text, cents) = amount(member(given, "amount")?, "Ceiling amount")?;
        return Ok((json!({ "mode": "absolute", "amount": text }), Some(cents)));
    }
    let given = member(given, "percent")?;
    let is_some = number(given).is_some_and(|percent| percent > 0.0);
    holds(is_some, "Ceiling percent must be greater than zero.")?;
    Ok((percent(given, "Ceiling percent", 0.0)?, None))
}

fn offset(given: Option<&Value>) -> Result<Value> {
    if is(member(given, "mode")?, "percent") {
        return percent(member(given, "percent")?, "Offset percent", -MOST_PERCENT);
    }
    let text = trimmed(member(given, "amount")?)?;
    let message = "Offset amount must be a valid signed decimal amount.";
    holds(cents(text).is_some(), message)?;
    Ok(json!({ "mode": "absolute", "amount": text }))
}

fn tolerance(given: Option<&Value>) -> Result<Value> {
    if is(member(given, "mode")?, "percent") {
        let given = member(given, "percent")?;
        let message = "Tolerance percent must be zero or greater.";
        holds(compared(given)? >= 0.0, message)?;
        return percent(given, "Tolerance percent", 0.0);
    }
    let text = trimmed(member(given, "amount")?)?;
    let message = "Tolerance amount must be a valid non-negative decimal amount.";
    holds(unsigned(text).is_some(), message)?;
    Ok(json!({ "mode": "absolute", "amount": text }))
}

fn rounding(given: Option<&Value>) -> Result<Value> {
    if !is(member(given, "mode")?, "increment") {
        return Ok(given.cloned().unwrap_or_default());
    }
    let name = "Rounding increment amount";
    let (text, _) = amount(member(given, "incrementAmount")?, name)?;
    Ok(json!({ "mode": "increment", "incrementAmount": text }))
}

fn terminal(given: Option<&Value>, floor: i64) -> Result<Value> {
    match member(given, "kind")?.and_then(Value::as_str) {
        Some("hold" | "price-at-floor" | "notify-only") => Ok(given.cloned().unwrap_or_default()),
        Some("pause") => {
            let reason = trimmed(member(given, "reason")?)?;
            let message = "A pause terminal behavior requires a non-empty reason.";
            holds(!reason.is_empty(), message)?;
            Ok(json!({ "kind": "pause", "reason": reason }))
        }
        Some("fallback-price") => {
            let name = "Terminal fallback price amount";
            let (text, cents) = amount(member(given, "amount")?, name)?;
            let message = "Terminal fallback price amount must not be below the rule's floor.";
            holds(cents >= floor, message)?;
            Ok(json!({ "kind": "fallback-price", "amount": text }))
        }
        _ => Err(Refused::Unread),
    }
}

fn anchors(given: Option<&Value>) -> Result<Vec<Value>> {
    let count = length(given)?;
    let message = "A rule's anchor chain must include at least one anchor.";
    holds(count > 0.0, message)?;
    holds(
        count <= 5.0,
        "A rule's anchor chain cannot exceed 5 anchors.",
    )?;
    items(given)?.iter().map(anchor).collect()
}

fn anchor(given: &Value) -> Result<Value> {
    if !given.is_object() && !given.is_array() {
        return Err(Refused::Unread);
    }
    let at = |name: &str| given.get(name);
    let source = at("source");
    let is_ask = is(source, "lowest-competing-ask");
    let strata = at("strata");
    let is_any = is(strata, "any");
    holds(
        strata.is_none() || is_ask && (is_any || is(strata, "hard")),
        "Only lowest-competing-ask anchors support strata hard or any.",
    )?;
    let band = at("band");
    if is_any {
        let of = |name: &str| band.and_then(|band| band.get(name));
        let least = number(of("minPercentOfGround"));
        let is_near = least.is_some_and(|least| (50.0..=100.0).contains(&least));
        holds(
            is(of("ground"), "market-estimate") && is_near,
            "Any-mode anchor requires a market-estimate band with minPercentOfGround between 50 and 100.",
        )?;
        let band = json!({ "ground": "market-estimate", "minPercentOfGround": least });
        return Ok(json!({ "source": source, "strata": "any", "band": band }));
    }
    let message = "Anchor bands are only allowed on lowest-competing-ask with strata any.";
    holds(band.is_none(), message)?;
    if is(source, "curve-objective") {
        let id = at("goalId").and_then(Value::as_str);
        let is_known = goals().iter().any(|goal| Some(goal.id) == id);
        holds(is_known, "goal-unknown")?;
        let version = at("goalVersion");
        // Every goal the planner knows can be chosen.
        let Some(goal) = goal(id, number(version)) else {
            return told("goal-not-selectable");
        };
        let filled = parameters(goal, &own(at("parameters"))?).map_err(|rejected| {
            let rejected = rejected
                .iter()
                .map(|(reason, name)| format!("{reason}: {name}"));
            Refused::Told(rejected.collect::<Vec<_>>().join(", "))
        })?;
        return Ok(json!({
            "source": source, "goalId": id, "goalVersion": goal.version, "parameters": filled,
        }));
    }
    if is(source, "comp-percentile") {
        let own = number(at("percentile")).filter(|own| *own > 0.0 && *own < 100.0);
        let message = "comp-percentile anchor percentile must be between 1 and 99.";
        holds(own.is_some(), message)?;
        return Ok(json!({ "source": source, "percentile": own }));
    }
    Ok(given.clone())
}

fn goal(id: Option<&str>, version: Option<f64>) -> Option<&'static Goal> {
    let is_it = |goal: &&Goal| Some(goal.id) == id && Some(f64::from(goal.version)) == version;
    goals().iter().find(is_it)
}

fn guardrails(given: Option<&Value>, anchors: &[Value]) -> Result<Vec<Value>> {
    let mut seen = Vec::new();
    let mut kept = Vec::new();
    for given in items(given)? {
        let mut given = own(Some(given))?;
        let kind = given.remove("kind");
        let name = match &kind {
            Some(kind) => coerce::string(kind).ok_or(Refused::Unread)?,
            None => "undefined".into(),
        };
        let kind = kind.as_ref().and_then(Value::as_str);
        let is_first = kind.is_none() || !seen.contains(&name);
        holds(is_first, format!("guardrail-duplicate-kind: {name}"))?;
        let settings = match kind {
            Some("market-evidence-floor") => evidence_floor(&given),
            Some("hopeless-forecast-hold") => only(&given, &[]).map(|()| Map::new()),
            Some("shipping-threshold-snap") => shipping(&given),
            _ => return told(format!("guardrail-unknown: {name}")),
        };
        let settings = settings.map_err(|reason| Refused::Told(reason.into()))?;
        let has_goal = || anchors.iter().any(|own| own["source"] == "curve-objective");
        let is_met = name != "hopeless-forecast-hold" || has_goal();
        holds(is_met, "guardrail-requires-curve-objective")?;
        let mut own = Map::from_iter([("kind".to_owned(), name.as_str().into())]);
        own.extend(settings);
        kept.push(own.into());
        seen.push(name);
    }
    Ok(kept)
}

/// Settings, or the code of what is wrong with them.
type Settings = std::result::Result<Map<String, Value>, &'static str>;

const UNKNOWN: &str = "guardrail-parameter-unknown";
const OUT_OF_BOUNDS: &str = "guardrail-parameter-out-of-bounds";

fn only(given: &Map<String, Value>, names: &[&str]) -> std::result::Result<(), &'static str> {
    let is_known = given.keys().all(|name| names.contains(&name.as_str()));
    if is_known { Ok(()) } else { Err(UNKNOWN) }
}

fn evidence_floor(given: &Map<String, Value>) -> Settings {
    only(given, &["percentOfEstimate"])?;
    let percent = number(given.get("percentOfEstimate"));
    let percent = percent.filter(|percent| (50.0..=100.0).contains(percent));
    let percent = percent.ok_or(OUT_OF_BOUNDS)?;
    Ok(Map::from_iter([(
        "percentOfEstimate".into(),
        percent.into(),
    )]))
}

const SHIPPING: [&str; 6] = [
    "enabled",
    "costSource",
    "thresholdsCents",
    "netCostCents",
    "minimumSamples",
    "rangeBps",
];

/// `settings` and `validateParameters` of `shipping-threshold-snap.ts`.
fn shipping(given: &Map<String, Value>) -> Settings {
    only(given, &SHIPPING)?;
    let at = |name: &str| given.get(name);
    let list = |name: &str| at(name).and_then(Value::as_array);
    let from_orders = is(at("costSource"), "orders");
    let bands = match at("thresholdsCents") {
        thresholds if is(thresholds, "founder-usd") => Some(3),
        _ => list("thresholdsCents")
            .filter(|cents| {
                let is_one = |cents| whole(Some(cents), 2.0, MOST_SAFE);
                let is_rising = |pair: &[Value]| pair[0].as_f64() < pair[1].as_f64();
                (1..=16).contains(&cents.len())
                    && cents.iter().all(is_one)
                    && cents.windows(2).all(is_rising)
            })
            .map(Vec::len),
    };
    let costs = list("netCostCents").filter(|costs| {
        let is_one = |cents| whole(Some(cents), -1_000_000.0, 1_000_000.0);
        costs.iter().all(is_one)
    });
    let is_priced = bands.zip(costs).is_some_and(|(bands, costs)| {
        if from_orders {
            bands == 1 && costs.is_empty()
        } else {
            costs.len() == bands + 1
        }
    });
    let is_read = is_priced
        && at("enabled").is_none_or(Value::is_boolean)
        && (from_orders || at("costSource").is_none())
        && whole(at("minimumSamples"), 20.0, MOST_SAFE)
        && whole(at("rangeBps"), 0.0, 10_000.0);
    if is_read {
        Ok(given.clone())
    } else {
        Err(OUT_OF_BOUNDS)
    }
}

/// `authoringBodyKey`: what a body asks for, however it was made.
fn semantic(body: &Value) -> String {
    let excluded = Some(&body["excludedListingIds"]).filter(|ids| !ids.is_null());
    js::identity(&json!({
        "scope": body["scope"],
        "excludedListingIds": excluded.unwrap_or(&json!([])),
        "rules": body["rules"],
        "maxChangesPerDay": body["maxChangesPerDay"],
    }))
}

/// `bindGoalAuthoringIntent`: a body with the goal that is all it aims for, if it is one.
pub fn aimed(mut body: Value) -> Result<Value> {
    let anchor = &body["rules"][0]["directive"]["anchorChain"][0];
    if anchor["source"] != "curve-objective" {
        return Ok(body);
    }
    let intent = json!({
        "version": 1,
        "compilerVersion": 1,
        "source": {
            "kind": "goal",
            "goalId": anchor["goalId"],
            "goalVersion": anchor["goalVersion"],
            "parameters": anchor["parameters"],
        },
        "semanticBody": semantic(&body),
    });
    body["authoringIntent"] = intent;
    if made(&body)?.is_none()
        && let Some(body) = body.as_object_mut()
    {
        body.shift_remove("authoringIntent");
    }
    Ok(body)
}

/// `recognizeAuthoringIntent`: how a seller made a body, if it still is what that comes to. The rules
/// were read before.
fn made(body: &Value) -> Result<Option<&Value>> {
    let intent = &body["authoringIntent"];
    let is_first = |name: &str| intent[name].as_f64() == Some(1.0);
    let semantic = semantic(body);
    if !is_first("version") || !is_first("compilerVersion") || intent["semanticBody"] != semantic {
        return Ok(None);
    }
    let source = &intent["source"];
    let is_made = match source["kind"].as_str() {
        Some("preset") => {
            let is_same = |rules| {
                let of = json!({
                    "scope": body["scope"], "excludedListingIds": [], "rules": rules, "maxChangesPerDay": 250,
                });
                js::identity(&of) == semantic
            };
            preset(source, &body["rules"][0]["directive"])?.is_some_and(is_same)
        }
        Some("goal") => is_goal(source, &body["rules"])?,
        _ => false,
    };
    Ok(is_made.then_some(source))
}

/// `presetInput` and `compilePresetBody`: the body of a policy that a preset comes to, with how it was made.
/// None where the preset or its controls are none an editor has. What else it is given is looked at when the
/// body is previewed or saved.
pub fn compiled(given: &Value) -> Option<Value> {
    let at = |name: &str| given.get(name);
    let name = at("preset")?.as_str()?;
    PRESETS.iter().find(|(known, _)| *known == name)?;
    let days = match at("ageDays") {
        None => json!(AGE_DAYS[2]),
        given if name == "slow-stock" => given?.clone(),
        Some(_) => return None,
    };
    let source = json!({ "kind": "preset", "preset": name, "knob": at("knob")?, "ageDays": days });
    if !at("name")?.is_string() || !at("currencyCode")?.is_string() {
        return None;
    }
    let mode = at("floor")?.get("mode")?.as_str()?;
    if !["absolute", "cost-basis-plus-margin"].contains(&mode) {
        return None;
    }
    let scope = at("scope")?;
    let has = |name: &str| scope.get(name).is_some_and(Value::is_array);
    let is_scope = match scope.get("kind")?.as_str()? {
        "all-listings" => true,
        "catalog-filter" => has("categoryIds"),
        "listing-set" => has("listingIds"),
        _ => false,
    };
    let rules = preset(&source, given).ok()?.filter(|_| is_scope)?;
    let of = json!({
        "scope": scope, "excludedListingIds": [], "maxChangesPerDay": 250, "rules": rules,
    });
    Some(json!({
        "name": at("name"),
        "scope": of["scope"],
        "excludedListingIds": of["excludedListingIds"],
        "maxChangesPerDay": of["maxChangesPerDay"],
        "rules": of["rules"],
        "authoringIntent": {
            "version": 1, "compilerVersion": 1, "source": source, "semanticBody": js::identity(&of),
        },
    }))
}

/// `compilePresetBody`: the rules a preset comes to, with the currency and the floor of a directive.
fn preset(source: &Value, of: &Value) -> Result<Option<Value>> {
    let name = coerce::string(&source["preset"]).ok_or(Refused::Unread)?;
    let known = PRESETS.iter().find(|(known, _)| *known == name);
    let within = |value: &Value, [least, most, _]: [i64; 3]| {
        let value = value.as_f64();
        value.filter(|value| (least as f64..=most as f64).contains(value))
    };
    let knob = known.and_then(|(_, range)| within(&source["knob"], *range));
    let days = within(&source["ageDays"], AGE_DAYS).filter(|days| days.fract() == 0.0);
    let Some((knob, days)) = knob.zip(days) else {
        return Ok(None);
    };
    let anchor = |source: &str| json!({ "source": source });
    let (estimate, ask) = (anchor("market-estimate"), anchor("lowest-competing-ask"));
    let (anchors, percent, tolerance, moved) = match source["preset"].as_str() {
        Some("beat-lowest") => (json!([ask, estimate]), -knob, 1, 20),
        Some("premium") => {
            let percentile = json!({ "source": "comp-percentile", "percentile": 75 });
            (json!([percentile, estimate]), knob, 3, 15)
        }
        name => {
            let anchors = json!([estimate, ask, anchor("last-sold")]);
            match name {
                Some("slow-stock") => (anchors, -knob, 2, 25),
                _ => (anchors, knob, 2, 20),
            }
        }
    };
    let directive = |percent: f64, tolerance: i32, moved: i32| {
        json!({
            "currencyCode": of["currencyCode"],
            "anchorChain": anchors,
            "offset": { "mode": "percent", "percent": percent },
            "floor": of["floor"],
            "ceiling": null,
            "tolerance": { "mode": "percent", "percent": tolerance },
            "rounding": { "mode": "none" },
            "maxMovePercent": moved,
            "terminal": { "kind": "hold" },
        })
    };
    let own = directive(percent, tolerance, moved);
    if source["preset"] != "slow-stock" {
        return Ok(Some(json!([{ "conditions": [], "directive": own }])));
    }
    Ok(Some(json!([
        { "conditions": [{ "type": "listing-age-at-least", "days": days }], "directive": own },
        { "conditions": [], "directive": directive(0.0, 5, 10) },
    ])))
}

/// Whether the rules are the one a goal comes to, with every one of its parameters.
fn is_goal(source: &Value, rules: &Value) -> Result<bool> {
    let Some(given) = source["parameters"].as_object() else {
        return Ok(false);
    };
    let texts = ["goalId", "goalVersion"].map(|name| source.get(name).map(coerce::string));
    if texts.contains(&Some(None)) {
        return Err(Refused::Unread);
    }
    let known = goal(source["goalId"].as_str(), source["goalVersion"].as_f64());
    let filled = known.and_then(|goal| parameters(goal, given).ok());
    let own = js::identity(&source["parameters"]);
    let is_whole = filled.is_some_and(|filled| js::identity(&filled.into()) == own);
    let anchor = &rules[0]["directive"]["anchorChain"][0];
    Ok(is_whole
        && rules.as_array().is_some_and(|rules| rules.len() == 1)
        && rules[0]["conditions"] == json!([])
        && rules[0]["directive"]["anchorChain"]
            .as_array()
            .is_some_and(|anchors| anchors.len() == 1)
        && anchor["source"] == "curve-objective"
        && anchor["goalId"] == source["goalId"]
        && anchor["goalVersion"].as_f64() == source["goalVersion"].as_f64()
        && js::identity(&anchor["parameters"]) == own)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn directive() -> Value {
        json!({
            "currencyCode": " usd ", "anchorChain": [{ "source": "market-estimate", "note": 1 }],
            "offset": { "mode": "absolute", "amount": " -0.50 ", "note": 1 },
            "floor": { "mode": "absolute", "amount": " 1.00 " },
            "ceiling": { "mode": "percent", "percent": 150, "note": 1 },
            "tolerance": { "mode": "percent", "percent": 1 },
            "rounding": { "mode": "increment", "incrementAmount": "0.25 " },
            "maxMovePercent": 20, "terminal": { "kind": "pause", "reason": " Too few " }, "note": 1,
        })
    }

    fn body() -> Value {
        json!({
            "scope": { "kind": "listing-set", "listingIds": ["lst_2 ", "lst_1", "lst_2"], "note": 1 },
            "excludedListingIds": [" lst_9", "lst_10"],
            "rules": [
                { "conditions": [{ "type": "category", "categoryId": " cat_1 ", "note": 1 }], "directive": directive() },
                { "conditions": [], "directive": directive() },
            ],
            "maxChangesPerDay": 250, "name": "Mine",
        })
    }

    /// The body with a value in one place, or without that place.
    fn with(place: &str, value: Option<Value>) -> Value {
        let mut body = body();
        let (of, last) = place.rsplit_once('/').unwrap();
        let of = body.pointer_mut(of).unwrap();
        match (of, value) {
            (Value::Array(of), Some(value)) => of[last.parse::<usize>().unwrap()] = value,
            (of, Some(value)) => of[last] = value,
            (of, None) => drop(of.as_object_mut().unwrap().remove(last)),
        }
        body
    }

    #[test]
    fn an_unknown_grading_can_be_read_but_not_saved() {
        let grading = json!({ "type": "item-grading", "grading": "other" });
        let body = with("/rules/0/conditions/0", Some(grading.clone()));
        assert_eq!(stored(&body).unwrap()["rules"][0]["conditions"][0], grading);
        let refused = || Refused::Told("Choose a valid item form.".into());
        assert_eq!(kept(&body), Err(refused()));
        assert_eq!(revised(&body), Err(refused()));
        // Serde also accepts an externally tagged enum, but the API requires a string.
        let tagged = json!({ "type": "item-grading", "grading": { "raw": null } });
        let body = with("/rules/0/conditions/0", Some(tagged));
        assert_eq!(kept(&body), Err(refused()));
    }

    #[test]
    fn a_body_is_kept_as_it_was_meant() {
        let directive = json!({
            "currencyCode": "USD", "anchorChain": [{ "source": "market-estimate", "note": 1 }],
            "offset": { "mode": "absolute", "amount": "-0.50" }, "floor": { "mode": "absolute", "amount": "1.00" },
            "ceiling": { "mode": "percent", "percent": 150.0 }, "tolerance": { "mode": "percent", "percent": 1.0 },
            "rounding": { "mode": "increment", "incrementAmount": "0.25" }, "maxMovePercent": 20,
            "terminal": { "kind": "pause", "reason": "Too few" },
        });
        let of = json!({
            "scope": { "kind": "listing-set", "listingIds": ["lst_1", "lst_2"] },
            "excludedListingIds": ["lst_10", "lst_9"],
            "rules": [
                { "conditions": [{ "type": "category", "categoryId": "cat_1" }], "directive": directive },
                { "conditions": [], "directive": directive },
            ],
            "maxChangesPerDay": 250,
        });
        let kept = kept(&body()).unwrap();
        assert_eq!(js::stringify(&kept), js::stringify(&of));
    }

    #[test]
    fn what_a_place_is_not_given_is_nothing_or_a_stumble() {
        for (place, value) in [
            ("/excludedListingIds", None),
            ("/excludedListingIds", Some(Value::Null)),
            ("/excludedListingIds", Some(json!(""))),
            ("/excludedListingIds", Some(json!(0))),
            ("/excludedListingIds", Some(json!(false))),
        ] {
            let kept = kept(&with(place, value)).unwrap();
            assert_eq!(kept["excludedListingIds"], json!([]));
        }
        let last = "/rules/1/directive";
        for (place, value) in [
            ("/excludedListingIds".to_owned(), Some(json!("lst_1"))),
            ("/excludedListingIds".to_owned(), Some(json!([1]))),
            ("/scope".to_owned(), None),
            ("/scope".to_owned(), Some(json!("all-listings"))),
            ("/scope".to_owned(), Some(json!({ "kind": "another" }))),
            ("/rules".to_owned(), None),
            ("/rules".to_owned(), Some(json!("ab"))),
            ("/rules/0".to_owned(), Some(json!({}))),
            ("/rules/0/conditions/0".to_owned(), Some(Value::Null)),
            (
                "/rules/0/conditions/0".to_owned(),
                Some(json!({ "type": "category" })),
            ),
            (last.to_owned(), None),
            (format!("{last}/floor"), None),
            (format!("{last}/ceiling"), None),
            (format!("{last}/anchorChain"), Some(json!("ab"))),
            (format!("{last}/guardrails"), Some(Value::Null)),
            (format!("{last}/currencyCode"), Some(json!(840))),
            (format!("{last}/offset/amount"), Some(json!(1))),
            (
                format!("{last}/terminal"),
                Some(json!({ "kind": "another" })),
            ),
            (format!("{last}/terminal"), Some(json!({ "kind": "pause" }))),
        ] {
            let body = with(&place, value);
            assert_eq!(kept(&body), Err(Refused::Unread), "{place}");
        }
        assert_eq!(kept(&json!([])), Err(Refused::Unread));
        assert_eq!(kept(&json!("a")), Err(Refused::Unread));
    }

    #[test]
    fn a_seller_is_told_the_first_thing_that_is_wrong() {
        let last = |name: &str| format!("/rules/1/directive/{name}");
        let anchor = |anchor: Value| (last("anchorChain"), json!([anchor]));
        let goal = |id: &str, version: Value, parameters: Value| {
            anchor(
                json!({ "source": "curve-objective", "goalId": id, "goalVersion": version, "parameters": parameters }),
            )
        };
        let absolute = |amount: &str| json!({ "mode": "absolute", "amount": amount });
        let rule = |name: &str, value: Value| (last(name), value);
        let conditions = |value: Value| ("/rules/0/conditions".to_owned(), json!([value]));
        for ((place, value), message) in [
            (
                ("/maxChangesPerDay".to_owned(), json!("250")),
                "Max changes per day must be a whole number between 1 and 500.",
            ),
            (
                ("/scope/listingIds".to_owned(), json!([])),
                "Explicit listing set must include at least one entry.",
            ),
            (
                ("/scope/listingIds".to_owned(), json!([" "])),
                "Explicit listing set entries must not be blank.",
            ),
            (
                (
                    "/scope".to_owned(),
                    json!({ "kind": "catalog-filter", "categoryIds": [] }),
                ),
                "Catalog filter category must include at least one entry.",
            ),
            (
                ("/excludedListingIds".to_owned(), json!([""])),
                "Excluded listing id entries must not be blank.",
            ),
            (
                ("/rules".to_owned(), json!({})),
                "A repricing policy must define at least one rule.",
            ),
            (
                ("/rules".to_owned(), json!([])),
                "A repricing policy must define at least one rule.",
            ),
            (
                conditions(json!({ "type": "category", "categoryId": " " })),
                "A category condition requires a non-empty category id.",
            ),
            (
                conditions(json!({ "type": "quantity-at-least", "quantity": "1" })),
                "A quantity-at-least condition requires a positive whole number.",
            ),
            (
                rule("floor", absolute("1.001")),
                "Floor amount must be a valid decimal amount.",
            ),
            (
                rule("floor", absolute("0")),
                "Floor amount must be greater than zero.",
            ),
            (
                rule("floor", json!({})),
                "Cost-basis floor margin percent must be zero or greater.",
            ),
            (
                rule("ceiling", absolute("1.00")),
                "A rule's floor must be less than its ceiling.",
            ),
            (
                rule("ceiling", json!({ "mode": "percent", "percent": 1000.5 })),
                "Ceiling percent must be between 0 and 1000.",
            ),
            (
                rule("offset", json!({ "mode": "percent" })),
                "Offset percent must be a finite number.",
            ),
            (
                rule("offset", json!({ "mode": "percent", "percent": -1001 })),
                "Offset percent must be between -1000 and 1000.",
            ),
            (
                rule("tolerance", json!({ "mode": "percent" })),
                "Tolerance percent must be zero or greater.",
            ),
            (
                rule("tolerance", json!({ "mode": "percent", "percent": "2" })),
                "Tolerance percent must be a finite number.",
            ),
            (
                rule("tolerance", json!({ "mode": "percent", "percent": null })),
                "Tolerance percent must be a finite number.",
            ),
            (
                rule("maxMovePercent", json!("20")),
                "A rule's max move percent must be greater than zero and at most 100.",
            ),
            (
                rule("currencyCode", Value::Null),
                "Rule currency code must be a three-letter code.",
            ),
            (
                rule(
                    "terminal",
                    json!({ "kind": "fallback-price", "amount": "0.99" }),
                ),
                "Terminal fallback price amount must not be below the rule's floor.",
            ),
            (
                rule("anchorChain", json!([])),
                "A rule's anchor chain must include at least one anchor.",
            ),
            (
                anchor(json!({ "source": "comp-percentile", "percentile": 100 })),
                "comp-percentile anchor percentile must be between 1 and 99.",
            ),
            (goal("another", json!(1), json!({})), "goal-unknown"),
            (
                goal("target-horizon", json!("1"), json!({})),
                "goal-not-selectable",
            ),
            (
                goal("target-horizon", json!(1), json!({ "horizonDays": 366 })),
                "goal-parameter-out-of-bounds: horizonDays",
            ),
            (
                rule("guardrails", json!([{}])),
                "guardrail-unknown: undefined",
            ),
            (
                rule("guardrails", json!([{ "kind": ["a", 1] }])),
                "guardrail-unknown: a,1",
            ),
            (
                rule(
                    "guardrails",
                    json!([{ "kind": "market-evidence-floor", "a": 1 }]),
                ),
                "guardrail-parameter-unknown",
            ),
            (
                rule("guardrails", json!([{ "kind": "market-evidence-floor" }])),
                "guardrail-parameter-out-of-bounds",
            ),
            (
                rule("guardrails", json!([{ "kind": "hopeless-forecast-hold" }])),
                "guardrail-requires-curve-objective",
            ),
        ] {
            let body = with(&place, Some(value));
            let told = Refused::Told(message.to_owned());
            assert_eq!(kept(&body), Err(told), "{place}");
        }
        // The rules are read before anything else.
        let mut body = with("/rules", Some(json!([])));
        body["scope"] = Value::Null;
        let message = "A repricing policy must define at least one rule.";
        assert_eq!(kept(&body), Err(Refused::Told(message.into())));
    }

    /// A body as the editor sends it, with how it was made.
    fn made_of(source: Value, rules: Value) -> Value {
        let mut body = json!({
            "scope": { "kind": "all-listings" }, "excludedListingIds": [], "rules": rules, "maxChangesPerDay": 250,
        });
        body["authoringIntent"] = json!({
            "version": 1, "compilerVersion": 1, "source": source, "semanticBody": js::identity(&body), "note": 1,
        });
        body
    }

    fn preset_of(name: &str, knob: f64) -> Value {
        let source = json!({ "kind": "preset", "preset": name, "knob": knob, "ageDays": 45 });
        let of =
            json!({ "currencyCode": "USD", "floor": { "mode": "absolute", "amount": "1.00" } });
        let rules = preset(&source, &of).unwrap().unwrap_or_default();
        made_of(source, rules)
    }

    #[test]
    fn a_preset_comes_to_a_body() {
        let given = |change: Value| {
            let mut given = json!({
                "preset": "premium", "knob": 10, "name": "", "currencyCode": "usd ",
                "floor": { "mode": "absolute", "amount": "", "note": 1 },
                "scope": { "kind": "listing-set", "listingIds": [], "note": 1 }, "note": 1,
            });
            for (name, value) in change.as_object().unwrap() {
                match value {
                    Value::Null => drop(given.as_object_mut().unwrap().remove(name)),
                    value => given[name] = value.clone(),
                }
            }
            given
        };
        let body = compiled(&given(json!({}))).unwrap();
        let mut parts = [
            r#"{"name":"","scope":{"kind":"listing-set","listingIds":[],"note":1},"excludedListingIds":[],"#,
            r#""maxChangesPerDay":250,"rules":[{"conditions":[],"directive":{"currencyCode":"usd ","#,
            r#""anchorChain":[{"source":"comp-percentile","percentile":75},{"source":"market-estimate"}],"#,
            r#""offset":{"mode":"percent","percent":10},"floor":{"mode":"absolute","amount":"","note":1},"#,
            r#""ceiling":null,"tolerance":{"mode":"percent","percent":3},"rounding":{"mode":"none"},"#,
            r#""maxMovePercent":15,"terminal":{"kind":"hold"}}}],"authoringIntent":{"version":1,"#,
            r#""compilerVersion":1,"source":{"kind":"preset","preset":"premium","knob":10,"ageDays":45},"#,
        ]
        .concat();
        let semantic = json!({
            "scope": body["scope"], "excludedListingIds": [], "rules": body["rules"], "maxChangesPerDay": 250,
        });
        let semantic = Value::String(js::identity(&semantic));
        parts.push_str(&format!(r#""semanticBody":{semantic}}}}}"#));
        assert_eq!(js::stringify(&body), parts);

        let slow = given(json!({ "preset": "slow-stock", "ageDays": 30 }));
        let slow = compiled(&slow).unwrap();
        assert_eq!(slow["rules"].as_array().unwrap().len(), 2);
        assert_eq!(slow["authoringIntent"]["source"]["ageDays"], 30);
        let still = given(json!({ "preset": "beat-lowest", "knob": 0 }));
        let still = js::stringify(&compiled(&still).unwrap());
        assert!(still.contains(r#""offset":{"mode":"percent","percent":0}"#));
        for change in [
            json!({ "preset": "another" }),
            json!({ "preset": null }),
            json!({ "ageDays": 45 }),
            json!({ "knob": 30.5 }),
            json!({ "knob": "10" }),
            json!({ "knob": -1 }),
            json!({ "preset": "slow-stock", "ageDays": 13 }),
            json!({ "preset": "slow-stock", "ageDays": 45.5 }),
            json!({ "name": null }),
            json!({ "name": 5 }),
            json!({ "currencyCode": 5 }),
            json!({ "floor": "absolute" }),
            json!({ "floor": { "mode": "another" } }),
            json!({ "scope": "all-listings" }),
            json!({ "scope": { "kind": "catalog-filter", "listingIds": [] } }),
            json!({ "scope": { "kind": "listing-set", "listingIds": "lst_1" } }),
        ] {
            assert_eq!(compiled(&given(change.clone())), None, "{change}");
        }
        let mut unsaid = given(json!({ "preset": "slow-stock" }));
        unsaid["ageDays"] = Value::Null;
        assert_eq!(compiled(&unsaid), None);
        assert_eq!(compiled(&json!([])), None);
    }

    fn goal_of(parameters: Value) -> Value {
        let mut directive = directive();
        let source = json!({ "kind": "goal", "goalId": "target-horizon", "goalVersion": 1, "parameters": parameters });
        directive["anchorChain"] = json!([{
            "source": "curve-objective", "goalId": "target-horizon", "goalVersion": 1, "parameters": parameters,
        }]);
        made_of(
            source,
            json!([{ "conditions": [], "directive": directive }]),
        )
    }

    #[test]
    fn how_a_body_was_made_is_kept_while_it_says_the_same() {
        let whole = goal_of(json!({ "horizonDays": 30 }));
        let made = PRESETS.map(|(name, [_, most, _])| preset_of(name, most as f64));
        for body in made.iter().chain([&whole]) {
            let kept = kept(body).unwrap();
            let intent = &kept["authoringIntent"];
            assert_eq!(intent["source"], body["authoringIntent"]["source"]);
            assert_eq!(intent.as_object().unwrap().len(), 4);
            let mut of = kept.clone();
            of.as_object_mut().unwrap().remove("authoringIntent");
            assert_eq!(intent["semanticBody"], js::identity(&of));
        }
        let mut other = preset_of("premium", 5.0);
        other["maxChangesPerDay"] = json!(249);
        let mut later = preset_of("premium", 5.0);
        later["authoringIntent"]["compilerVersion"] = json!(2);
        let mut unlike = preset_of("premium", 5.0);
        unlike["rules"][0]["directive"]["maxMovePercent"] = json!(16);
        let source = unlike["authoringIntent"]["source"].clone();
        let unlike = made_of(source, unlike["rules"].clone());
        let mut far = preset_of("premium", 5.0);
        far["authoringIntent"]["source"]["knob"] = json!(31);
        // A goal's parameter that is left to its default is not all of what it comes to.
        let part = goal_of(json!({}));
        for (whole, is_aimed) in [(&whole, true), (&part, false)] {
            let mut bare = whole.clone();
            bare.as_object_mut().unwrap().remove("authoringIntent");
            let aimed = aimed(bare.clone()).unwrap();
            let intent = aimed.get("authoringIntent");
            assert_eq!(intent.is_some(), is_aimed);
            for name in ["source", "semanticBody"] {
                let own = intent.map(|intent| &intent[name]);
                assert!(own.is_none_or(|own| *own == whole["authoringIntent"][name]));
            }
        }
        for body in [other, later, unlike, far, part] {
            assert!(kept(&body).unwrap().get("authoringIntent").is_none());
        }
    }
}
