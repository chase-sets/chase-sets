//! Many cards counted in at once, all or none, and what one cost comes to for each of them:
//! `stock-intake-route.ts`, `stock-intake-request.ts`, `stock-intake.ts` and `domain/intake-cost.ts`.

use crate::{
    acquired::{self, Acquired},
    adjustments::{self, NOT_WHOLE},
    cards, digest, distinct,
    mutations::{self, Attempt, Making, Step, Stop, Work, closed, text},
    new_items::{self, Item, NO_AMOUNT, NO_CARD, NO_PAIR, NOT_ACTIVE, Price},
    receipt_cost::{Cost, unsigned},
    reductions::NOT_VALID,
    selection::{self, Kind, Product},
    stock, text as words_of,
};
use chase_sets_api_mounts::{
    Answer, Call, Caller, Commits, Failed, coerce, money,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, Session, Trace, Type, column};
use chase_sets_inventory_order_reservation_runner::stock::whole;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::collections::HashMap;

const FIELDS: [&str; 5] = [
    "storageLocationId",
    "lines",
    "acquisitionCostAmount",
    "acquisitionCostCurrencyCode",
    "cost",
];
const PREVIEW: [&str; 2] = ["lines", "cost"];
/// The last of them is only sent with what is counted in.
const LINE: [&str; 4] = [
    "catalogItemId",
    "selectedOptions",
    "quantity",
    "marketUnitAmount",
];
const OPTION: [&str; 2] = ["dimensionId", "optionId"];
const COST: [&str; 5] = [
    "kind",
    "currencyCode",
    "totalAmount",
    "rateBps",
    "deductionCents",
];
const RATE: [&str; 3] = ["kind", "rateBps", "deductionCents"];
const MARKET_RATE: &str = "market-rate-v2";
const LINES: usize = 100;
const COPIES: i64 = 10_000;
/// `MONEY_AMOUNT_MAX_CENTS`
const MOST_CENTS: i128 = 999_999_999_999;

pub const NOT_CLOSED: &str = "Invalid Inventory request.";
pub const NO_LINES: &str = "Invalid stock intake lines.";
pub const NO_LINE: &str = "Invalid stock intake line.";
pub const NO_OPTIONS: &str = "Invalid selected options.";
pub const NO_COST: &str = "Invalid receipt cost.";
pub const NO_RATE: &str = "Send both the rate and the deduction.";
pub const NO_TOTAL: &str = "Send a total cost or a rate of market value.";
pub const BELOW_ZERO: &str = "The total cost cannot be below zero.";
pub const NO_VALUE: &str = "Send a market value above zero, or null when the card has none.";
pub const NOTHING: &str = "Count in at least one card.";
pub const TOO_MANY: &str = "Count in at most 100 cards at a time.";
pub const NOT_COUNTED: &str = "Count between 1 and 10000 copies.";
pub const GRADED: &str = "Add a graded card on its own, so its certification number is kept.";
pub const TWO_COSTS: &str =
    "Send one cost for the cards: per copy, a total or a rate of market value.";
pub const ONLY_WITH_A_COST: &str = "A market value is only sent with a cost for all the cards.";
pub const NO_BASIS: &str =
    "Send the market value the cost was worked out from, or null when the card has none.";
pub const TOO_DEAR: &str =
    "These copies cost more in total than we can record. Check the cost and the number of copies.";

/// The item each product is kept on in a place: the oldest, where there are several.
const KEPT: &str = "SELECT DISTINCT ON (product_id) product_id, item_id FROM inventory_items \
    WHERE account_id = $1 AND storage_location_id = $2 AND product_id = ANY($3::text[]) \
    ORDER BY product_id, created_at ASC, item_id ASC";
/// In Pricing's database.
const PRICES: &str = "SELECT estimate.catalog_catalog_item_id AS catalog_item_id, estimate.product_id, \
        estimate.amount::text AS amount, estimate.currency_code, \
        floor(extract(epoch FROM estimate.fresh_until) * 1000)::bigint AS fresh_until \
    FROM (SELECT DISTINCT catalog_item_id, product_id \
        FROM unnest($1::text[], $2::text[]) AS selected(catalog_item_id, product_id)) AS selected \
    JOIN pricing_market_price_estimates AS estimate \
        ON estimate.catalog_catalog_item_id = selected.catalog_item_id \
            AND estimate.product_id = selected.product_id";

/// One cost for all the cards: `StockIntakeCost`.
#[derive(Clone, Debug, PartialEq)]
enum Shared {
    /// To be shared out, and not below zero.
    Total {
        is_actual: bool,
        currency: String,
        cents: i64,
    },
    /// Of what each card is worth.
    Rate { rate_bps: i64, deduction_cents: i64 },
}

impl Shared {
    /// `parseStockIntakeCost`
    fn read(given: &Value) -> Result<Self, &'static str> {
        let fields = closed(given, &COST).ok_or(NOT_CLOSED)?;
        if fields.get("kind").is_some_and(|kind| kind == MARKET_RATE) {
            closed(given, &RATE).ok_or(NOT_CLOSED)?;
            if !RATE.iter().all(|name| fields.contains_key(*name)) {
                return Err(NO_RATE);
            }
            let mut rate = given.clone();
            rate["marketUnitAmount"] = "0.01".into();
            return match Cost::read(&rate) {
                Some(Cost::MarketRate {
                    rate_bps,
                    deduction_cents,
                    ..
                }) => Ok(Self::Rate {
                    rate_bps,
                    deduction_cents,
                }),
                _ => Err(NO_COST),
            };
        }
        match Cost::read(given).ok_or(NO_COST)? {
            Cost::Total { cents, .. } if cents < 0 => Err(BELOW_ZERO),
            Cost::Total {
                is_actual,
                currency,
                cents,
            } => Ok(Self::Total {
                is_actual,
                currency,
                cents,
            }),
            _ => Err(NO_TOTAL),
        }
    }

    fn intent(&self) -> Value {
        match self {
            Self::Total {
                is_actual,
                currency,
                cents,
            } => share(*is_actual, currency, *cents).intent(),
            Self::Rate {
                rate_bps,
                deduction_cents,
            } => json!({
                "kind": MARKET_RATE, "rateBps": rate_bps, "deductionCents": deduction_cents,
            }),
        }
    }

    fn currency(&self) -> &str {
        match self {
            Self::Total { currency, .. } => currency,
            Self::Rate { .. } => "USD",
        }
    }

    /// `stockIntakeReceiptCosts`
    fn of(&self, lines: &[Checked]) -> Vec<Cost> {
        match self {
            Self::Total {
                is_actual,
                currency,
                cents,
            } => {
                let by_value = is_by_value(lines);
                let weights = lines.iter().map(|line| {
                    let value = line.market.filter(|_| by_value).unwrap_or(1);
                    i128::from(line.quantity) * i128::from(value)
                });
                let shares = shared(*cents, &weights.collect::<Vec<_>>()).into_iter();
                shares
                    .map(|cents| share(*is_actual, currency, cents))
                    .collect()
            }
            Self::Rate {
                rate_bps,
                deduction_cents,
            } => {
                let of_value = |line: &Checked| {
                    let Some(cents) = line.market else {
                        return Cost::Unknown;
                    };
                    let part = (i128::from(cents) * i128::from(*rate_bps) + 5_000) / 10_000;
                    // The rate is the whole at most, so its part is no more than the value.
                    let part = i64::try_from(part).unwrap_or(cents);
                    Cost::MarketRate {
                        cents,
                        rate_bps: *rate_bps,
                        deduction_cents: (*deduction_cents).min(part),
                    }
                };
                lines.iter().map(of_value).collect()
            }
        }
    }
}

fn share(is_actual: bool, currency: &str, cents: i64) -> Cost {
    Cost::Total {
        is_actual,
        currency: currency.to_owned(),
        cents,
    }
}

/// `stockIntakeCostBasis`: a total is shared by value where every card has one, else by copy.
fn is_by_value(lines: &[Checked]) -> bool {
    lines.iter().all(|line| line.market.is_some())
}

/// `allocateMoneyByLargestRemainder`
fn shared(total: i64, weights: &[i128]) -> Vec<i64> {
    let whole: i128 = weights.iter().sum();
    if whole == 0 || total == 0 {
        return vec![0; weights.len()];
    }
    let parts = weights.iter().map(|weight| i128::from(total) * weight);
    let parts: Vec<(i128, i128)> = parts.map(|part| (part / whole, part % whole)).collect();
    // No share is more than the total.
    let mut shares: Vec<i64> = parts.iter().map(|(share, _)| *share as i64).collect();
    let left = total - shares.iter().sum::<i64>();
    let mut order: Vec<usize> = (0..parts.len()).collect();
    order.sort_by_key(|at| std::cmp::Reverse(parts[*at].1));
    for at in order.into_iter().take(usize::try_from(left).unwrap_or(0)) {
        shares[at] += 1;
    }
    shares
}

/// A card as a body names it.
#[derive(Debug)]
struct Line {
    card: String,
    options: Vec<Value>,
    quantity: Value,
    /// What one copy is worth in cents, or that nobody knows. The outer none says nothing.
    market: Option<Option<i64>>,
}

/// `validateLines`
fn lines(given: Option<&Value>, known: &[&str]) -> Result<Vec<Line>, &'static str> {
    let given = given.and_then(Value::as_array).ok_or(NO_LINES)?;
    given.iter().map(|line| Line::read(line, known)).collect()
}

impl Line {
    fn read(line: &Value, known: &[&str]) -> Result<Self, &'static str> {
        let fields = closed(line, known).ok_or(NOT_CLOSED)?;
        let card = fields.get("catalogItemId").and_then(Value::as_str);
        let quantity = fields.get("quantity");
        let (Some(card), Some(quantity @ Value::Number(_))) = (card, quantity) else {
            return Err(NO_LINE);
        };
        let options = fields.get("selectedOptions").and_then(Value::as_array);
        let options = options.ok_or(NO_OPTIONS)?;
        if options
            .iter()
            .any(|option| closed(option, &OPTION).is_none())
        {
            return Err(NOT_CLOSED);
        }
        let market = match fields.get("marketUnitAmount") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(value) => {
                let cents = value.as_str().and_then(unsigned);
                Some(Some(cents.filter(|cents| *cents > 0).ok_or(NO_VALUE)?))
            }
        };
        Ok(Self {
            card: card.to_owned(),
            options: options.clone(),
            quantity: quantity.clone(),
            market,
        })
    }

    /// The card with the product its options make, where the card may be counted in like this.
    fn check(&self, card: Option<&Card>) -> Result<Checked, Stop> {
        let card = card.ok_or(Stop::refused(NO_CARD))?;
        if card.status != "active" {
            return Err(Stop::refused(NOT_ACTIVE));
        }
        let quantity = whole(&self.quantity).filter(|quantity| (1..=COPIES).contains(quantity));
        let quantity = quantity.ok_or(Stop::refused(NOT_COUNTED))?;
        let unread = |_| rows::unread();
        let options = selection::stored(Some(&Value::from(self.options.clone())));
        let schema = card.schema.as_ref();
        let product = selection::product(&self.card, schema, &options).map_err(unread)?;
        let product = product.map_err(Stop::refused)?;
        if selection::kind(schema, &product.selection).map_err(unread)? != Kind::Raw {
            return Err(Stop::refused(GRADED));
        }
        Ok(Checked {
            card: self.card.clone(),
            product,
            quantity,
            market: self.market.flatten(),
        })
    }
}

struct Card {
    status: String,
    schema: Option<Value>,
}

/// A card that can be counted in.
#[derive(Debug)]
struct Checked {
    card: String,
    product: Product,
    quantity: i64,
    market: Option<i64>,
}

/// A refusal names the card it is of. Anything else stays what it is.
fn blamed(stop: Stop, at: usize, card: &str) -> Stop {
    let Stop::Refused(message) = stop else {
        return stop;
    };
    let told = json!({
        "error": {
            "code": "stock_intake_line_refused",
            "message": message,
            "line": { "index": at, "catalogItemId": card },
        },
    });
    Stop::Told(Box::new(Answer::new(StatusCode::BAD_REQUEST, told)))
}

/// `checkLines`: every card before anything is worked out or stored.
async fn check(db: &mut Session, lines: &[Line]) -> Result<Vec<Checked>, Stop> {
    if lines.is_empty() {
        return Err(Stop::refused(NOTHING));
    }
    if lines.len() > LINES {
        return Err(Stop::refused(TOO_MANY));
    }
    let asked = distinct(lines.iter().map(|line| line.card.as_str()));
    let of = [(&asked as _, Type::TEXT_ARRAY)];
    let mut known = HashMap::new();
    for row in &db.query(cards::CARDS, &of).await? {
        let id: String = column(row, 0)?;
        let card = Card {
            status: column(row, 1)?,
            schema: column(row, 2)?,
        };
        known.insert(id, card);
    }
    let lines = lines.iter().enumerate().map(|(at, line)| {
        let checked = line.check(known.get(&line.card));
        checked.map_err(|stop| blamed(stop, at, &line.card))
    });
    lines.collect()
}

/// `receiptFacts`: what the receipt of each card records.
fn facts(lines: &[Checked], costs: &[Cost]) -> Result<Vec<Value>, Stop> {
    let facts = lines.iter().zip(costs).enumerate();
    let facts = facts.map(|(at, (line, cost))| {
        let fact = cost.fact(line.quantity);
        let total = fact["totalCents"].as_str();
        let total = total.and_then(|total| total.parse::<i128>().ok());
        if total.is_some_and(|total| total > MOST_CENTS) {
            return Err(blamed(Stop::refused(TOO_DEAR), at, &line.card));
        }
        Ok(fact)
    });
    facts.collect()
}

/// The cents a fact tells as a text.
fn cents(told: &Value) -> Option<i64> {
    told.as_str()?.parse().ok()
}

/// `POST /stock-intake/cost-preview`. It asks, and changes nothing.
pub async fn preview([db, pricing]: [&Pool; 2], call: Call) -> Result<Answer, Failed> {
    call.signed_in()?;
    let body = match call.body.read().await {
        Ok(body) => coerce::parse(&body).unwrap_or_default(),
        Err(unread) if unread.status == StatusCode::PAYLOAD_TOO_LARGE => return Ok(unread),
        Err(_) => Value::Null,
    };
    match worked_out(db, pricing, &body).await {
        Ok(told) => Ok(Answer::ok(told)),
        Err(stop) => stop.answer(),
    }
}

/// `previewIntakeCost`, of a body that may be of any shape.
pub async fn worked_out(db: &Pool, pricing: &Pool, body: &Value) -> Result<Value, Stop> {
    let body = closed(body, &PREVIEW).ok_or(Stop::refused(NOT_CLOSED))?;
    let asked = lines(body.get("lines"), &LINE[..3]).map_err(Stop::refused)?;
    let cost = Shared::read(body.get("cost").unwrap_or(&Value::Null)).map_err(Stop::refused)?;
    // The connection is given back before Pricing is asked.
    let mut lines = {
        let mut db = db.session().await?;
        check(&mut db, &asked).await?
    };
    let is_rate = matches!(cost, Shared::Rate { .. });
    match prices(pricing, &lines).await {
        Ok(prices) => {
            for line in &mut lines {
                let of = (line.card.clone(), line.product.id.clone());
                line.market = prices.get(&of).copied();
            }
        }
        // A total can be shared by copy without them. A rate has nothing else to go by.
        Err(failed) if is_rate => return Err(failed.into()),
        Err(failed) => tracing::warn!(
            r#type = "inventory.stock-intake.market-values-read-failed",
            reason = %failed,
            "Pricing did not tell what the cards of a stock intake are worth."
        ),
    }
    let facts = facts(&lines, &cost.of(&lines))?;
    let basis = if is_by_value(&lines) {
        "market-value"
    } else {
        "quantity"
    };
    let told = lines.iter().zip(&facts).map(|(line, fact)| {
        let runs = fact["allocation"].as_array().into_iter().flatten();
        let units = runs.map(|run| {
            let each = cents(&run["unitCents"]).map(money::amount);
            json!({ "quantity": run["quantity"], "amount": each })
        });
        json!({
            "catalogItemId": line.card,
            "quantity": line.quantity,
            "marketUnitAmount": line.market.map(money::amount),
            "status": fact["status"],
            "totalAmount": cents(&fact["totalCents"]).map(money::amount),
            "units": units.collect::<Vec<_>>(),
        })
    });
    Ok(json!({
        "splitBy": (!is_rate).then_some(basis),
        "currencyCode": cost.currency(),
        "lines": told.collect::<Vec<_>>(),
    }))
}

/// `loadCurrentMarketAmounts`: what a copy of each product is worth in US cents. One that has no
/// price, or none that is still current, is not there.
async fn prices(
    pricing: &Pool,
    lines: &[Checked],
) -> Result<HashMap<(String, String), i64>, Failed> {
    let cards: Vec<&str> = lines.iter().map(|line| line.card.as_str()).collect();
    let products: Vec<&str> = lines.iter().map(|line| line.product.id.as_str()).collect();
    let binds = [Bind::Texts(&cards), Bind::Texts(&products)];
    let rows = rows::all(pricing, PRICES, &binds).await?;
    let now = acquired::clock()? as f64;
    let mut prices = HashMap::new();
    for row in &rows {
        let fresh = row.get("fresh_until").and_then(coerce::number);
        let is_current = fresh.ok_or_else(rows::unread)? >= now;
        let cents = unsigned(words_of(row, "amount")?).filter(|cents| *cents > 0);
        let is_told = is_current && words_of(row, "currency_code")? == "USD";
        if let Some(cents) = cents.filter(|_| is_told) {
            let card = words_of(row, "catalog_item_id")?.to_owned();
            prices.insert((card, words_of(row, "product_id")?.to_owned()), cents);
        }
    }
    Ok(prices)
}

/// What a body that is whole asks for.
#[derive(Debug)]
pub struct Asked {
    pub place: String,
    lines: Vec<Line>,
    amount: Option<String>,
    currency: Option<String>,
    cost: Option<Shared>,
}

/// `validateStockIntakeRequest`
fn is_accepted(body: &Map<String, Value>) -> bool {
    let cost = body.get("cost");
    lines(body.get("lines"), &LINE).is_ok() && cost.is_none_or(|cost| Shared::read(cost).is_ok())
}

impl Asked {
    /// Of a body that may be of any shape, whose first fault is told.
    pub fn checked(body: &Value) -> Result<Self, Stop> {
        closed(body, &FIELDS).ok_or(Stop::refused(NOT_CLOSED))?;
        Self::read(body)
    }

    fn read(body: &Value) -> Result<Self, Stop> {
        let place = body.get("storageLocationId");
        let place = coerce::text(place.filter(|place| !place.is_null()));
        let words = |name: &str| new_items::optional(body[name].as_str()).map(str::to_owned);
        let cost = body.get("cost").map(Shared::read);
        Ok(Self {
            place: place.ok_or_else(|| Failed("a field that has no text".into()))?,
            lines: lines(body.get("lines"), &LINE).map_err(Stop::refused)?,
            amount: words("acquisitionCostAmount"),
            currency: words("acquisitionCostCurrencyCode"),
            cost: cost.transpose().map_err(Stop::refused)?,
        })
    }

    /// `normalizeInventoryMutationIntent`
    fn intent(&self, account: &str) -> Result<Value, Stop> {
        let lines = self.lines.iter().map(|line| {
            let options = new_items::ordered(&line.options)?;
            let quantity = whole(&line.quantity).ok_or(Stop::refused(NOT_WHOLE))?;
            if quantity < 1 {
                return Err(Stop::refused(NOT_VALID));
            }
            let mut told = json!({
                "catalogItemId": js::trim(&line.card),
                "selectedOptions": options,
                "quantity": quantity,
            });
            if let Some(market) = line.market {
                told["marketUnitAmount"] = market.map(money::amount).into();
            }
            Ok(told)
        });
        let mut intent = json!({
            "accountId": js::trim(account),
            "storageLocationId": js::trim(&self.place),
            "lines": lines.collect::<Result<Vec<_>, _>>()?,
        });
        if let Some(cost) = &self.cost {
            intent["cost"] = cost.intent();
        }
        let amount = self.amount.as_deref().map(|amount| {
            let cents = unsigned(amount).ok_or(Stop::refused(NO_AMOUNT))?;
            Ok::<_, Stop>(money::amount(cents))
        });
        intent["acquisitionCostAmount"] = amount.transpose()?.into();
        intent["acquisitionCostCurrencyCode"] = self.currency.as_deref().into();
        Ok(intent)
    }

    /// What each copy cost, where that is told.
    fn unit(&self) -> Result<Option<Cost>, Stop> {
        let unit = match (&self.amount, &self.currency) {
            (None, None) => return Ok(None),
            (Some(amount), Some(currency)) => json!({
                "kind": "actual", "unitAmount": amount, "currencyCode": currency,
            }),
            _ => return Err(Stop::refused(NO_PAIR)),
        };
        let unit = Cost::read(&unit).ok_or(Stop::refused(NO_COST))?;
        if self.cost.is_some() {
            return Err(Stop::refused(TWO_COSTS));
        }
        Ok(Some(unit))
    }

    /// A value only ever comes from the body, so the cost is the one the seller was shown.
    fn has_values(&self) -> Result<(), Stop> {
        for (at, line) in self.lines.iter().enumerate() {
            let message = match (&self.cost, line.market) {
                (None, Some(_)) => ONLY_WITH_A_COST,
                (Some(Shared::Rate { .. }), None) => NO_BASIS,
                _ => continue,
            };
            return Err(blamed(Stop::refused(message), at, &line.card));
        }
        Ok(())
    }
}

/// `POST /stock-intake`
pub async fn count_in(dbs: [&Pool; 2], call: Call) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let named = call.header(mutations::NAMED);
    let (attempt, body) = match mutations::asked(call.body, named, &FIELDS, is_accepted).await {
        Ok(asked) => asked,
        Err(refused) => return Ok(refused),
    };
    let asked = match Asked::read(&body) {
        Ok(asked) => asked,
        Err(stop) => return stop.answer(),
    };
    match made(dbs, &caller, call.trace, &call.commits, &attempt, &asked).await {
        Ok(told) => Ok(Answer::new(StatusCode::CREATED, told)),
        Err(stop) => stop.answer(),
    }
}

/// Counts the cards in under the name of the change, and answers what it came to then or before.
pub async fn made(
    dbs: [&Pool; 2],
    caller: &Caller,
    trace: Option<Trace>,
    commits: &Commits,
    attempt: &Attempt,
    asked: &Asked,
) -> Result<Value, Stop> {
    let mut making = Making::new(dbs, caller, trace, Some(attempt), commits, 0);
    loop {
        let mut work = making.begin().await?;
        let done = make(&mut work, &caller.account_id, asked).await;
        if let Some(mut told) = making.finish(work, done).await? {
            told["status"] = "added".into();
            return Ok(told);
        }
    }
}

async fn make(work: &mut Work<'_>, account: &str, asked: &Asked) -> Result<Value, Stop> {
    let step = Step {
        path: "",
        family: "stock-intake",
        target: "draft",
        intent: asked.intent(account)?,
    };
    if let Some(told) = work.accept(&step).await? {
        return Ok(told);
    }
    let unit = asked.unit()?;
    let place = &asked.place;
    new_items::open_place(work, account, place).await?;
    let lines = check(work.session(), &asked.lines).await?;
    asked.has_values()?;
    let costs = match (&asked.cost, &unit) {
        (Some(cost), _) => Some(cost.of(&lines)),
        (None, Some(unit)) => Some(vec![unit.clone(); lines.len()]),
        (None, None) => None,
    };
    let facts = costs.as_deref().map(|costs| facts(&lines, costs));
    let facts = facts.transpose()?;

    let mut kept = kept(work, account, place, &lines).await?;
    let mut added = Vec::new();
    for (at, line) in lines.iter().enumerate() {
        let product = &line.product.id;
        let (id, is_there) = match kept.get(product) {
            Some(id) => (id.clone(), true),
            None => {
                let id = item_id(account, product, place);
                // The stock list may be behind it.
                let history = stock::history(work, &stock::stream(&id)).await?;
                (id, !history.is_empty())
            }
        };
        let cost = costs.as_ref().map(|costs| &costs[at]);
        let done = if is_there {
            adjustments::count_in(work, account, &id, line.quantity, cost).await
        } else {
            let fact = facts.as_ref().map(|facts| &facts[at]);
            let price = fact.and_then(|fact| dearest(fact, unit.is_some()));
            begin(work, [account, &id, place], line, price.as_ref(), cost).await
        };
        done.map_err(|stop| blamed(stop, at, &line.card))?;
        added.push(json!({
            "catalogItemId": line.card, "itemId": id, "quantity": line.quantity, "created": !is_there,
        }));
        kept.insert(product.clone(), id);
    }
    let result = json!({
        "storageLocationId": place,
        "quantityAdded": lines.iter().map(|line| line.quantity).sum::<i64>(),
        "lines": added,
    });
    work.complete(&step, &result).await?;
    Ok(result)
}

/// `findStockItemsByProduct`
async fn kept(
    work: &mut Work<'_>,
    account: &str,
    place: &str,
    lines: &[Checked],
) -> Result<HashMap<String, String>, Stop> {
    let products: Vec<&str> = lines.iter().map(|line| line.product.id.as_str()).collect();
    let products = (&products as _, Type::TEXT_ARRAY);
    let of = [text(&account), text(&place), products];
    let mut kept = HashMap::new();
    for row in &work.session().query(KEPT, &of).await? {
        kept.insert(column(row, 0)?, column(row, 1)?);
    }
    Ok(kept)
}

/// `stockIntakeItemId`: the same product in the same place is the same item.
fn item_id(account: &str, product: &str, place: &str) -> String {
    let of = js::stringify(&json!([account, product, place]));
    format!("inv_intake_{}", &digest(&of)[..24])
}

/// What an item's own cost is: that of its dearest copy. A share of nothing is no cost to price from,
/// but a cost of zero for each copy is one.
fn dearest(fact: &Value, is_unit: bool) -> Option<Price> {
    let cents = cents(&fact["allocation"].get(0)?["unitCents"])?;
    let currency = fact["currencyCode"].as_str()?.to_owned();
    (is_unit || cents != 0).then_some(Price { cents, currency })
}

async fn begin(
    work: &mut Work<'_>,
    [account, id, place]: [&str; 3],
    line: &Checked,
    price: Option<&Price>,
    cost: Option<&Cost>,
) -> Result<(), Stop> {
    let acquired = Acquired::read(None)?;
    let of = [line.card.as_str(), place];
    let raw = Value::Null;
    let item = Item::untold(of, &line.product, &raw, line.quantity, &acquired);
    let item = item.bought(price, cost);
    new_items::store(work, account, id, &item).await.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(quantity: i64, market: Option<i64>) -> Checked {
        Checked {
            card: "cat_1".into(),
            product: Product {
                id: "cat_1".into(),
                selection: Vec::new(),
            },
            quantity,
            market,
        }
    }

    #[test]
    fn a_total_is_shared_to_the_cent() {
        const MOST: i64 = 999_999_999_999;
        for (total, weights, told) in [
            (1000, vec![1, 1, 1], vec![334, 333, 333]),
            (1001, vec![1, 1, 1], vec![334, 334, 333]),
            (100, vec![1, 2, 3], vec![17, 33, 50]),
            (1, vec![1, 5, 5], vec![0, 1, 0]),
            (0, vec![1, 2], vec![0, 0]),
            (5, vec![0, 0], vec![0, 0]),
            (5, vec![], vec![]),
            (MOST, vec![10_000 * i128::from(MOST), 1], vec![MOST, 0]),
        ] {
            assert_eq!(shared(total, &weights), told, "{total} {weights:?}");
        }
    }

    #[test]
    fn a_cost_is_shared_by_value_only_where_every_card_has_one() {
        let total = json!({ "kind": "estimated", "currencyCode": "EUR", "totalAmount": "9" });
        let total = Shared::read(&total).unwrap();
        let of = |cents: [i64; 2]| cents.map(|cents| share(false, "EUR", cents));
        let lines = [line(2, Some(100)), line(1, Some(700))];
        assert_eq!(total.of(&lines), of([200, 700]));
        let lines = [line(2, Some(100)), line(1, None)];
        assert_eq!(total.of(&lines), of([600, 300]));
    }

    /// Its deduction takes no more than there is.
    #[test]
    fn a_rate_says_nothing_of_a_card_nobody_knows_the_value_of() {
        let rate = json!({ "kind": MARKET_RATE, "rateBps": 5000, "deductionCents": 30 });
        let rate = Shared::read(&rate).unwrap();
        let of = |cents, deduction_cents| Cost::MarketRate {
            cents,
            rate_bps: 5000,
            deduction_cents,
        };
        let lines = [line(1, Some(101)), line(1, Some(9)), line(1, None)];
        assert_eq!(rate.of(&lines), [of(101, 30), of(9, 5), Cost::Unknown]);
    }

    #[test]
    fn an_items_own_cost_is_that_of_its_dearest_copy() {
        let price = |cost: Cost, is_unit| {
            let price = dearest(&cost.fact(3), is_unit);
            price.map(|price| (price.cents, price.currency))
        };
        let usd = |cents| Some((cents, "USD".to_owned()));
        assert_eq!(price(share(true, "USD", 1000), false), usd(334));
        assert_eq!(price(share(true, "USD", 0), false), None);
        assert_eq!(price(share(true, "USD", 0), true), usd(0));
        assert_eq!(price(Cost::Unknown, false), None);
    }

    #[test]
    fn a_shared_cost_is_a_total_or_a_rate() {
        let usd = |kind: &str, more: Value| {
            let mut cost = json!({ "kind": kind, "currencyCode": "USD" });
            let fields = cost.as_object_mut().unwrap();
            fields.extend(more.as_object().unwrap().clone());
            cost
        };
        let rate = |more: Value| {
            let mut cost = json!({ "kind": MARKET_RATE });
            let fields = cost.as_object_mut().unwrap();
            fields.extend(more.as_object().unwrap().clone());
            cost
        };
        for (cost, message) in [
            (json!(null), NOT_CLOSED),
            (json!([]), NOT_CLOSED),
            (json!({ "kind": "unknown", "note": 1 }), NOT_CLOSED),
            (usd("actual", json!({ "unitAmount": "1" })), NOT_CLOSED),
            (rate(json!({ "currencyCode": "USD" })), NOT_CLOSED),
            (rate(json!({ "rateBps": 1 })), NO_RATE),
            (rate(json!({ "deductionCents": 1 })), NO_RATE),
            (
                rate(json!({ "rateBps": null, "deductionCents": 1 })),
                NO_COST,
            ),
            (
                rate(json!({ "rateBps": 10_001, "deductionCents": 1 })),
                NO_COST,
            ),
            (json!({}), NO_COST),
            (json!({ "kind": "unknown" }), NO_TOTAL),
            (usd("actual", json!({})), NO_COST),
            (usd("free", json!({ "totalAmount": "1" })), NO_COST),
            (usd("actual", json!({ "totalAmount": 1 })), NO_COST),
            (usd("actual", json!({ "totalAmount": "-0.01" })), BELOW_ZERO),
        ] {
            assert_eq!(Shared::read(&cost), Err(message), "{cost}");
        }
        let zero = usd("actual", json!({ "totalAmount": "-0" }));
        let told = json!({ "kind": "actual", "currencyCode": "USD", "totalAmount": "0.00" });
        assert_eq!(Shared::read(&zero).unwrap().intent(), told);
        let told = r#"{"kind":"market-rate-v2","rateBps":1,"deductionCents":0}"#;
        let read = Shared::read(&rate(json!({ "rateBps": 1.0, "deductionCents": 0 })));
        assert_eq!(read.unwrap().intent().to_string(), told);
    }

    #[test]
    fn a_line_is_refused_for_its_first_fault() {
        let whole = json!({ "catalogItemId": "cat_1", "quantity": 1, "selectedOptions": [] });
        let with = |name: &str, value: Value| {
            let mut line = whole.clone();
            line[name] = value;
            json!([whole, line])
        };
        for (given, message) in [
            (json!(null), NO_LINES),
            (json!({}), NO_LINES),
            (json!([1]), NOT_CLOSED),
            (with("note", json!(1)), NOT_CLOSED),
            (with("catalogItemId", json!(1)), NO_LINE),
            (with("quantity", json!("1")), NO_LINE),
            (with("selectedOptions", json!("[]")), NO_OPTIONS),
            (with("selectedOptions", json!([{ "id": 1 }])), NOT_CLOSED),
            (with("marketUnitAmount", json!(1)), NO_VALUE),
            (with("marketUnitAmount", json!("0")), NO_VALUE),
            (with("marketUnitAmount", json!("-1")), NO_VALUE),
        ] {
            assert_eq!(lines(Some(&given), &LINE).unwrap_err(), message, "{given}");
        }
        let given = with("marketUnitAmount", json!(" 1.5 "));
        let told = lines(Some(&given), &LINE).unwrap();
        assert_eq!((told[0].market, told[1].market), (None, Some(Some(150))));
        assert_eq!(lines(Some(&given), &LINE[..3]).unwrap_err(), NOT_CLOSED);
        assert_eq!(lines(None, &LINE).unwrap_err(), NO_LINES);
    }

    fn asked(more: &Value) -> Asked {
        let options = json!([{ "dimensionId": "b", "optionId": "y" }, { "dimensionId": "a", "optionId": "x" }]);
        let mut body = json!({
            "storageLocationId": " loc_1",
            "lines": [{
                "catalogItemId": "cat_1 ", "quantity": 2.0, "marketUnitAmount": "7", "selectedOptions": options,
            }],
        });
        let fields = body.as_object_mut().unwrap();
        fields.extend(more.as_object().unwrap().clone());
        Asked::read(&body).unwrap()
    }

    #[test]
    fn an_intent_says_a_value_and_a_cost_only_where_a_body_does() {
        let intent = |more: Value| asked(&more).intent("acc_1");
        let cost = json!({ "kind": "actual", "currencyCode": "USD", "totalAmount": "5" });
        let more =
            json!({ "cost": cost, "acquisitionCostAmount": 5, "acquisitionCostCurrencyCode": " " });
        assert_eq!(
            intent(more).unwrap().to_string(),
            concat!(
                r#"{"accountId":"acc_1","storageLocationId":"loc_1","lines":[{"catalogItemId":"cat_1","#,
                r#""selectedOptions":[{"dimensionId":"a","optionId":"x"},{"dimensionId":"b","optionId":"y"}],"#,
                r#""quantity":2,"marketUnitAmount":"7.00"}],"#,
                r#""cost":{"kind":"actual","currencyCode":"USD","totalAmount":"5.00"},"#,
                r#""acquisitionCostAmount":null,"acquisitionCostCurrencyCode":null}"#
            )
        );
        let paid = json!({ "acquisitionCostAmount": "1", "acquisitionCostCurrencyCode": "usd " });
        let told = intent(paid).unwrap();
        assert_eq!(told["acquisitionCostAmount"], "1.00");
        assert_eq!(told["acquisitionCostCurrencyCode"], "usd");
        assert!(told.get("cost").is_none());
        let of = |quantity: Value| json!({ "lines": [{ "catalogItemId": "c", "quantity": quantity, "selectedOptions": [] }] });
        for (more, message) in [
            (json!({ "acquisitionCostAmount": "one" }), NO_AMOUNT),
            (of(json!(0.5)), NOT_WHOLE),
            (of(json!(0)), NOT_VALID),
        ] {
            assert_eq!(intent(more), Err(Stop::refused(message)));
        }
    }

    #[test]
    fn the_cards_have_one_cost_at_most() {
        let unit = |more: &Value| asked(more).unit();
        let refused = |message| Err(Stop::refused(message));
        let cost = json!({ "kind": "actual", "currencyCode": "USD", "totalAmount": "5" });
        assert_eq!(unit(&json!({ "cost": cost })), Ok(None));
        let mut paid = json!({ "acquisitionCostAmount": "1" });
        assert_eq!(unit(&paid), refused(NO_PAIR));
        paid["acquisitionCostCurrencyCode"] = "usd".into();
        assert_eq!(unit(&paid), refused(NO_COST));
        paid["acquisitionCostCurrencyCode"] = "USD".into();
        let each = Cost::Unit {
            currency: "USD".into(),
            cents: 100,
        };
        assert_eq!(unit(&paid), Ok(Some(each)));
        paid["cost"] = cost;
        assert_eq!(unit(&paid), refused(TWO_COSTS));
    }

    #[test]
    fn a_refusal_names_the_card_it_is_of() {
        let stop = asked(&json!({})).has_values().unwrap_err();
        let told = stop.answer().unwrap();
        assert_eq!(told.status, StatusCode::BAD_REQUEST);
        let line = json!({ "index": 0, "catalogItemId": "cat_1 " });
        let code = "stock_intake_line_refused";
        let error = json!({ "code": code, "message": ONLY_WITH_A_COST, "line": line });
        assert_eq!(told.body, json!({ "error": error }));
        let other = Stop::Overtaken(mutations::OVERTAKEN.into());
        assert_eq!(blamed(other.clone(), 1, "cat_1"), other);
        let dear = Cost::Unit {
            currency: "USD".into(),
            cents: 999_999_999_999,
        };
        let costs = [dear.clone(), dear];
        assert!(facts(&[line_of(1)], &costs).is_ok());
        let Err(Stop::Told(told)) = facts(&[line_of(1), line_of(2)], &costs) else {
            panic!("more than an amount can hold");
        };
        assert_eq!(told.body["error"]["line"]["index"], 1);
    }

    fn line_of(quantity: i64) -> Checked {
        line(quantity, None)
    }

    /// The id is what `stockIntakeItemId` makes of the same.
    #[test]
    fn an_item_is_named_by_whose_it_is_what_it_is_and_where() {
        let id = item_id("acc_1", "cat_1::form:raw", "loc_1");
        assert_eq!(id, "inv_intake_861685d9608f6443fa451a1c");
    }
}
