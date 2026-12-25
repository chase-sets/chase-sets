//! Add to inventory: a seller finds a set or a card, types how many copies they have beside each, and
//! one button counts them all in (Inventory's `stock-intake`). Nothing is added before that button.
//!
//! The cards are Discovery's search, by name. Everything typed is the page's one form, so finding
//! another card or turning the page keeps the counts typed so far, with or without a script. A refused
//! form is drawn again as it was typed. One that got no answer carries the key it was sent with until
//! an answer comes, through any search in between, so sending it again adds nothing twice.
//!
//! What they cost is typed per copy, or once for all of them: a total or a percentage of market value.
//! One cost for all of them is worked out by Inventory and shown for each card first. That page's form
//! carries the market values it was worked out from, so the cost added is the cost that was shown.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/inventory/add` | the search, and a page of its cards with a field for each |
//! | `POST /account/inventory/add` | another search or page with the counts kept, what each card costs, or count everything in |
use corten::{
    http::{HeaderMap, StatusCode},
    i18n::Currency,
    prelude::*,
};
use platform::{
    money::{MAX_CENTS, decimal},
    receipt::Receipt,
};
use std::collections::HashMap;

use crate::{
    api::{
        ApiError, IntakeCard, IntakeChoice, IntakeCommand, IntakeCost, IntakeLine, IntakeUnits, Inventory as _, Location,
        Search as _, SearchItem, StockIntakeCalls as _, segment,
    },
    app::{LISTINGS_MANAGE, LISTINGS_VIEW, MANAGE, Shared, read_failed, sign_in, url},
    auth::{Seller, Viewer},
    channels::noindex,
    recovery::{Failed, Family, attempt_text, failed, valid_attempt},
    text::{Pilot, pilot},
    views::{Layout, StockIntakePage, StockIntakeReview},
};

/// The cards on one page.
pub const CARDS: u64 = 50;
/// The most different cards the API counts in at once, and the most copies of one.
const LINES: usize = 100;
const COPIES: u64 = 10_000;
/// The condition most cards are counted in as.
const CONDITION: &str = "near-mint";
/// The search filters that are a card's set: most games call it one, Pokemon an expansion.
const SETS: [&str; 2] = ["set", "expansion"];

/// What the page is showing: the words and the set (`<filter>.<value>`) searched for, where the
/// page starts, and what the counts are added as.
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct Place {
    pub q: Option<String>,
    pub set: Option<String>,
    pub offset: Option<String>,
    pub condition: Option<String>,
    pub location: Option<String>,
    /// The receipt of the cards just added, so the page's stock counts include them.
    pub after_write: Option<String>,
}

impl Place {
    fn words(&self) -> &str {
        self.q.as_deref().unwrap_or_default().trim()
    }

    fn set(&self) -> Option<(&str, &str)> {
        let (filter, value) = self.set.as_deref()?.split_once('.')?;
        (SETS.contains(&filter) && !value.is_empty()).then_some((filter, value))
    }

    fn start(&self) -> u64 {
        self.offset.as_deref().and_then(|offset| offset.parse().ok()).unwrap_or(0)
    }

    /// The search's query, or none when nothing is asked for.
    fn query(&self) -> Option<String> {
        let (words, set) = (self.words(), self.set());
        if words.is_empty() && set.is_none() {
            return None;
        }
        // Marked as interpreted, so the words are only words and never turn into other filters.
        let mut query = format!("sort=title_asc&includeTotal=true&interpreted=&limit={CARDS}&offset={}", self.start());
        if !words.is_empty() {
            query += &format!("&search={}", segment(words));
        }
        if let Some((filter, value)) = set {
            query += &format!("&reference.{filter}={}", segment(value));
        }
        Some(query)
    }
}

/// The page's form. `intent` is `find` or `add`, and `go` a page's start. `asked`, `asked_set` and
/// `offset` are what the page was showing. `card`, `name` and `count` are one of each for every card, in order,
/// and so are `market` and `shown` once the seller has been shown what each card costs.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct IntakeForm {
    pub key: Option<SubmitKey>,
    /// The key of an earlier add that got no answer, which this one sends again. The runtime gives
    /// `key` a new value once a search is answered, so it cannot carry this itself.
    pub unsure: String,
    pub intent: String,
    pub go: String,
    pub q: String,
    pub asked: String,
    pub set: String,
    pub asked_set: String,
    pub offset: String,
    pub condition: String,
    pub location: String,
    pub cost: String,
    /// What `cost` is (`CostBy`).
    pub cost_by: String,
    pub card: Vec<String>,
    pub name: Vec<String>,
    pub count: Vec<String>,
    /// The market value the card's cost was worked out from, blank when it has none.
    pub market: Vec<String>,
    /// The cost shown for the card, blank when it has none.
    pub shown: Vec<String>,
}

/// What the amount typed as the cost is.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum CostBy {
    /// Dollars for each copy.
    #[default]
    Each,
    /// Dollars for all of them together.
    Total,
    /// A percentage of each card's market value.
    Market,
}

impl CostBy {
    pub const ALL: [Self; 3] = [Self::Each, Self::Total, Self::Market];

    pub fn value(self) -> &'static str {
        match self {
            Self::Each => "each",
            Self::Total => "total",
            Self::Market => "market",
        }
    }

    fn read(text: &str) -> Self {
        Self::ALL.into_iter().find(|by| by.value() == text).unwrap_or_default()
    }
}

/// How many copies of a card the seller typed.
#[derive(Clone, Debug)]
pub struct Counted {
    pub card: String,
    pub name: String,
    pub text: String,
    /// None when the text is not a number of copies the API takes.
    pub copies: Option<u64>,
}

impl IntakeForm {
    /// The counts typed; a blank or a 0 is none.
    fn counted(&self) -> Vec<Counted> {
        let rows = self.card.iter().zip(&self.name).zip(&self.count);
        rows.map(|((card, name), text)| (card, name, text.trim()))
            .filter(|(_, _, text)| !text.is_empty() && text.parse() != Ok(0u64))
            .map(|(card, name, text)| Counted {
                card: card.clone(),
                name: name.clone(),
                text: text.to_owned(),
                copies: text.parse().ok().filter(|copies| *copies <= COPIES),
            })
            .collect()
    }

    /// The market value and the cost shown for each card of `counted`; none when the seller was not shown them.
    fn reviewed(&self, counted: &[Counted]) -> Option<Vec<(Option<String>, Option<String>)>> {
        let rows = [self.card.len(), self.market.len(), self.shown.len()];
        let some = |text: &String| Some(text.clone()).filter(|text| !text.is_empty());
        (!counted.is_empty() && rows == [counted.len(); 3])
            .then(|| self.market.iter().zip(&self.shown).map(|(market, shown)| (some(market), some(shown))).collect())
    }

    /// The page the form asks for: another start, a new search, or the one it was drawn with.
    fn place(&self) -> Place {
        let some = |text: &str| Some(text.trim().to_owned()).filter(|text| !text.is_empty());
        let find = self.intent == "find" && self.go.is_empty();
        let new_words = find && self.q.trim() != self.asked;
        // Another search starts over in every set, unless its set was chosen with it.
        let set = match (find, new_words && self.set == self.asked_set) {
            (true, true) => None,
            (true, false) => some(&self.set),
            _ => some(&self.asked_set),
        };
        let offset = match (find, new_words || self.set != self.asked_set) {
            (true, true) => None,
            (true, false) => some(&self.offset),
            _ if self.go.is_empty() => some(&self.offset),
            _ => some(&self.go),
        };
        Place {
            q: if find { some(&self.q) } else { some(&self.asked) },
            set,
            offset: offset.filter(|offset| offset != "0"),
            condition: some(&self.condition),
            location: some(&self.location),
            after_write: None,
        }
    }
}

/// What the page says about the last form, which added nothing that is known.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Notice {
    /// A count typed is not one.
    Count,
    /// No count was typed.
    Nothing,
    /// More different cards than one form adds, and what their cost was typed as.
    TooMany(CostBy),
    /// The cost typed is not one of its kind.
    Cost(CostBy),
    /// What each card costs could not be worked out.
    Unpriced,
    Location,
    /// The API's reason, and the card it is about.
    Refused {
        card: Option<String>,
        message: String,
    },
    /// No answer, so it is not known whether they were added. Sending it again is safe.
    Unconfirmed,
}

/// What was typed, to draw again.
#[derive(Default)]
struct Typed {
    counted: Vec<Counted>,
    cost: String,
    by: CostBy,
    /// The key of an add that got no answer.
    unsure: String,
}

/// A card found, and what it can be counted in as.
pub struct Card {
    pub item: SearchItem,
    pub choices: Vec<IntakeChoice>,
}

/// A choice of a list: its value, its name, and whether it is the chosen one.
pub struct Pick {
    pub value: String,
    pub label: String,
    pub chosen: bool,
}

pub struct IntakeScreen {
    pub place: Place,
    /// Something was searched for.
    pub asked: bool,
    pub cards: Vec<Card>,
    pub offset: u64,
    pub total: u64,
    pub sets: Vec<Pick>,
    pub conditions: Vec<Pick>,
    pub locations: Vec<Pick>,
    pub cost: String,
    pub by: CostBy,
    pub counted: Vec<Counted>,
    /// The key of an add that got no answer, blank when there is none.
    pub unsure: String,
    pub notice: Option<Notice>,
    /// The seller may add stock (`inventory.manage`).
    pub manage: bool,
    /// Cards were just added, and the seller may put them on sale.
    pub sell: bool,
}

/// What one cost comes to for each card, for the seller to check before anything is added.
pub struct ReviewScreen {
    pub place: Place,
    /// The cost as typed, and as understood.
    pub cost: String,
    pub said: AllCost,
    pub rows: Vec<Reviewed>,
    pub unsure: String,
    pub notice: Option<Notice>,
}

/// One cost for all the cards, in words' terms.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AllCost {
    /// Dollars to share out.
    Total(String),
    /// A percentage, such as `72.5`.
    Market(String),
}

pub struct Reviewed {
    pub counted: Counted,
    /// The market value the cost was worked out from.
    pub market: Option<String>,
    /// What each copy costs, in words.
    pub cost: Option<String>,
}

impl IntakeScreen {
    /// The count typed for a card shown.
    pub fn typed(&self, card: &str) -> Option<&Counted> {
        self.counted.iter().find(|counted| counted.card == card)
    }

    /// Counts typed for cards this page does not show.
    pub fn elsewhere(&self) -> Vec<&Counted> {
        let shown = |card: &str| self.cards.iter().any(|c| c.item.card.catalog_item_id == card && !c.choices.is_empty());
        self.counted.iter().filter(|counted| !shown(&counted.card)).collect()
    }
}

/// The conditions the cards shown come in, once each, with the one the counts are added as.
fn conditions(cards: &[Card], asked: Option<&str>) -> Vec<Pick> {
    let mut found: Vec<Pick> = Vec::new();
    for choice in cards.iter().flat_map(|card| &card.choices) {
        if let (Some(code), Some(label)) = (&choice.code, &choice.label)
            && !found.iter().any(|pick| pick.value == *code)
        {
            found.push(Pick { value: code.clone(), label: label.clone(), chosen: false });
        }
    }
    let at = |code: &str| found.iter().position(|pick| pick.value == code);
    let chosen = asked.and_then(at).or_else(|| at(CONDITION)).unwrap_or(0);
    if let Some(pick) = found.get_mut(chosen) {
        pick.chosen = true;
    }
    found
}

/// What a card is counted in as: its only choice, or the condition asked for.
fn choose<'a>(choices: &'a [IntakeChoice], condition: &str) -> Option<&'a IntakeChoice> {
    match choices {
        [only] => Some(only),
        _ => choices.iter().find(|choice| choice.code.as_deref() == Some(condition)),
    }
}

pub(crate) async fn page(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::AddStock>,
) -> HtmlResult {
    show(&req, &viewer, &config, &headers, route.place, None, Typed::default()).await
}

async fn show(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    place: Place,
    notice: Option<Notice>,
    typed: Typed,
) -> HtmlResult {
    let manage = viewer.actor.can(MANAGE);
    let caller = config.platform.caller(headers, config.proto, None);
    let query = place.query().filter(|_| manage);
    let found = async {
        match &query {
            Some(query) => caller.search(query).await.map(Some),
            None => Ok(None),
        }
    };
    let (found, locations) = tokio::join!(found, caller.locations());
    let (found, locations) = match (found, locations) {
        (Ok(found), Ok(locations)) => (found.unwrap_or_default(), locations.items),
        (Err(error), _) | (_, Err(error)) => return read_failed(req, Some(viewer), error, None),
    };
    let ids: Vec<&str> = found.items.iter().map(|item| item.card.catalog_item_id.as_str()).collect();
    let receipt = Receipt::from_param(place.after_write.as_deref());
    let mut choices = match &receipt {
        Some(_) => config.platform.caller(headers, config.proto, receipt.as_ref()).intake_cards(&ids).await,
        None => caller.intake_cards(&ids).await,
    };
    // The cards were added; their counts are only not readable yet.
    if receipt.is_some() && choices.as_ref().is_err_and(ApiError::catching_up) {
        choices = caller.intake_cards(&ids).await;
    }
    let mut choices: HashMap<String, Vec<IntakeChoice>> = match choices {
        Ok(cards) => cards.into_iter().map(|card| (card.catalog_item_id, card.choices)).collect(),
        Err(error) => return read_failed(req, Some(viewer), error, None),
    };
    let sets = found.facets.iter().filter(|facet| facet.kind == "reference" && SETS.contains(&facet.id.as_str()));
    let sets = sets.flat_map(|facet| facet.values.iter().map(move |value| (facet, value)));
    let sets = sets.map(|(facet, value)| Pick {
        value: format!("{}.{}", facet.id, value.id),
        label: value.label.clone(),
        chosen: place.set() == Some((facet.id.as_str(), value.id.as_str())),
    });
    let sets = sets.collect();
    let cards: Vec<Card> = found
        .items
        .into_iter()
        .map(|item| Card { choices: choices.remove(&item.card.catalog_item_id).unwrap_or_default(), item })
        .collect();
    let locations: Vec<Location> = locations.into_iter().filter(|location| !location.is_archived).collect();
    let only = locations.len() == 1;
    let locations = locations.into_iter().map(|location| Pick {
        chosen: only || place.location.as_deref() == Some(location.storage_location_id.as_str()),
        value: location.storage_location_id,
        label: location.name,
    });
    let screen = IntakeScreen {
        asked: query.is_some(),
        offset: place.start(),
        total: found.total.unwrap_or_default(),
        sets,
        conditions: conditions(&cards, place.condition.as_deref()),
        locations: locations.collect(),
        cards,
        cost: typed.cost,
        by: typed.by,
        counted: typed.counted,
        unsure: typed.unsure,
        notice,
        manage,
        sell: receipt.is_some() && viewer.actor.can(LISTINGS_VIEW) && viewer.actor.can(LISTINGS_MANAGE),
        place,
    };
    let status = match &screen.notice {
        None => StatusCode::OK,
        Some(Notice::Unconfirmed | Notice::Unpriced) => StatusCode::BAD_GATEWAY,
        Some(_) => StatusCode::UNPROCESSABLE_ENTITY,
    };
    let p: Pilot = req.t();
    if let Some(script) = req.action() {
        return script.patch_with_status(status, html! { <StockIntakePage p={p} screen={&screen} /> });
    }
    let page = html! {
        <Layout req={req} viewer={Some(viewer)} title={p.stock_intake_title()} head={noindex()}>
            <StockIntakePage p={p} screen={&screen} />
        </Layout>
    };
    if status == StatusCode::OK { req.page(page) } else { req.page_with_status(status, page) }
}

/// Shows what each card costs. The form it carries adds exactly that.
fn show_review(req: &Req, viewer: &Viewer, screen: &ReviewScreen) -> HtmlResult {
    let status = if screen.notice.is_some() { StatusCode::BAD_GATEWAY } else { StatusCode::OK };
    let p: Pilot = req.t();
    if let Some(script) = req.action() {
        return script.patch_with_status(status, html! { <StockIntakeReview p={p} screen={screen} /> });
    }
    let page = html! {
        <Layout req={req} viewer={Some(viewer)} title={p.stock_intake_title()} head={noindex()}>
            <StockIntakeReview p={p} screen={screen} />
        </Layout>
    };
    if status == StatusCode::OK { req.page(page) } else { req.page_with_status(status, page) }
}

/// What the cards cost, as it is sent.
#[derive(Debug)]
enum Cost {
    None,
    /// Dollars for each copy.
    Each(String),
    All(IntakeCost),
}

/// The cost typed: none when a cost per copy is blank, an error when it is not one of its kind.
fn cost(by: CostBy, text: &str, p: Pilot) -> Result<Cost, Notice> {
    let text = text.trim();
    if text.is_empty() && by == CostBy::Each {
        return Ok(Cost::None);
    }
    let wrong = Notice::Cost(by);
    // A percentage is written like an amount: two decimals are its hundredths.
    let text = match by {
        CostBy::Market if text.contains('$') => return Err(wrong),
        CostBy::Market => text.strip_suffix('%').unwrap_or(text).trim_end(),
        _ => text,
    };
    let cents = p.parse_money(text, Currency::new("USD")).map(|cents| cents.0);
    let cents = cents.filter(|cents| *cents <= MAX_CENTS.unsigned_abs());
    let dollars = |cents: u64| format!("{}.{:02}", cents / 100, cents % 100);
    match (by, cents) {
        (CostBy::Each, Some(cents)) => Ok(Cost::Each(dollars(cents))),
        (CostBy::Total, Some(cents)) => {
            Ok(Cost::All(IntakeCost::Total { total_amount: dollars(cents), currency_code: "USD".to_owned() }))
        }
        (CostBy::Market, Some(rate_bps @ 100..=10_000)) => Ok(Cost::All(IntakeCost::Rate { rate_bps, deduction_cents: 0 })),
        _ => Err(wrong),
    }
}

/// Dollars as the page writes them.
fn dollars(p: Pilot, amount: &str) -> String {
    decimal(amount).map_or_else(|| amount.to_owned(), |amount| p.money(amount, Currency::new("USD")).to_string())
}

fn all_cost(p: Pilot, cost: &IntakeCost) -> AllCost {
    match cost {
        IntakeCost::Total { total_amount, .. } => AllCost::Total(dollars(p, total_amount)),
        IntakeCost::Rate { rate_bps, .. } => {
            let percent = format!("{}.{:02}", rate_bps / 100, rate_bps % 100);
            AllCost::Market(percent.trim_end_matches('0').trim_end_matches('.').to_owned())
        }
    }
}

/// What each copy costs in words, such as `2 at $1.34, 5 at $1.33`; none when it is not known.
fn each(p: Pilot, units: &[IntakeUnits]) -> Option<String> {
    let at = |run: &IntakeUnits| {
        let price = dollars(p, &run.amount);
        p.stock_intake_copies_at(pilot::StockIntakeCopiesAt { count: p.number(run.quantity), price: &price }).to_string()
    };
    match units {
        [] => None,
        [one] => Some(p.stock_intake_each(&dollars(p, &one.amount)).to_string()),
        runs => Some(runs.iter().map(at).collect::<Vec<_>>().join(", ")),
    }
}

pub(crate) async fn act(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Form(form): Form<IntakeForm>,
) -> HtmlResult {
    let p: Pilot = req.t();
    let place = form.place();
    let counted = form.counted();
    let by = CostBy::read(&form.cost_by);
    if form.intent != "add" {
        if counted.is_empty() && form.cost.trim().is_empty() && by == CostBy::Each {
            return req.redirect(&url::AddStock { place });
        }
        let typed = Typed { counted, cost: form.cost, by, unsure: form.unsure };
        return show(&req, &viewer, &config, &headers, place, None, typed).await;
    }
    let attempt = if form.unsure.is_empty() { attempt_text(&form.key).to_owned() } else { form.unsure.clone() };
    let caller = config.platform.caller(&headers, config.proto, None);
    let reviewed = form.reviewed(&counted);
    let mut command = match command(&caller, &form, &counted, &attempt, p).await {
        Ok(command) => command,
        Err(Stopped::Read(error)) => return read_failed(&req, Some(&viewer), error, None),
        Err(Stopped::Refused(notice)) => {
            let typed = Typed { counted, cost: form.cost, by, unsure: form.unsure };
            return show(&req, &viewer, &config, &headers, place, Some(notice), typed).await;
        }
    };
    // One cost for all the cards is only added once the seller has seen what each card costs.
    let review = match (&command.cost, reviewed) {
        (None, _) => None,
        (Some(cost), Some(shown)) => {
            for (line, (market, _)) in command.lines.iter_mut().zip(&shown) {
                line.market_unit_amount = Some(market.clone().into());
            }
            Some((all_cost(p, cost), shown))
        }
        (Some(cost), None) => {
            let costs = match caller.intake_costs(&command.lines, cost).await {
                Ok(costs) if costs.len() == counted.len() => costs,
                answer => {
                    let (card, message) = match answer {
                        Err(refusal) if refusal.error.status() == Some(StatusCode::UNAUTHORIZED) => return sign_in(&req),
                        Err(refusal) => (refusal.card, refusal.error.refusal().map(str::to_owned)),
                        Ok(_) => (None, None),
                    };
                    let card = card.and_then(|card| counted.iter().find(|counted| counted.card == card));
                    let card = card.map(|card| card.name.clone());
                    let notice = message.map_or(Notice::Unpriced, |message| Notice::Refused { card, message });
                    let typed = Typed { counted, cost: form.cost, by, unsure: form.unsure };
                    return show(&req, &viewer, &config, &headers, place, Some(notice), typed).await;
                }
            };
            let rows = counted.into_iter().zip(costs).map(|(counted, cost)| Reviewed {
                counted,
                cost: each(p, &cost.units),
                market: cost.market_unit_amount,
            });
            let screen = ReviewScreen {
                place,
                cost: form.cost,
                said: all_cost(p, cost),
                rows: rows.collect(),
                unsure: form.unsure,
                notice: None,
            };
            return show_review(&req, &viewer, &screen);
        }
    };
    let refusal = match caller.add_stock(&attempt, &command).await {
        Ok((copies, receipt)) => {
            let place = Place { after_write: receipt.map(|receipt| receipt.param()), ..place };
            return req.redirect_with_notice(&url::AddStock { place }, p.stock_intake_added(copies));
        }
        Err(refusal) => refusal,
    };
    let card = refusal.card.and_then(|card| counted.iter().find(|counted| counted.card == card)).map(|card| card.name.clone());
    let message = refusal.error.refusal().unwrap_or_default().to_owned();
    let (notice, unsure) = match failed(&caller, Family::StockIntake, "draft", &attempt, refusal.error).await {
        Failed::Refused(_) => (Notice::Refused { card, message }, String::new()),
        Failed::AppliedBefore => return req.redirect_with_notice(&url::AddStock { place }, p.stock_intake_added_before()),
        Failed::SignIn => return sign_in(&req),
        Failed::Unknown(error) => {
            tracing::warn!("counting stock in was not confirmed: {error}");
            (Notice::Unconfirmed, attempt)
        }
    };
    // Sending it again must send the same costs, so what was shown stays as it was.
    if let (Notice::Unconfirmed, Some((said, shown))) = (&notice, review) {
        let rows = counted.into_iter().zip(shown).map(|(counted, (market, cost))| Reviewed { counted, market, cost });
        let screen =
            ReviewScreen { place, cost: form.cost, said, rows: rows.collect(), unsure, notice: Some(Notice::Unconfirmed) };
        return show_review(&req, &viewer, &screen);
    }
    show(&req, &viewer, &config, &headers, place, Some(notice), Typed { counted, cost: form.cost, by, unsure }).await
}

/// Why nothing was sent.
enum Stopped {
    Refused(Notice),
    Read(ApiError),
}

/// What the form adds, once every count, the location and the cost can be sent.
async fn command(
    caller: &crate::api::Caller<'_>,
    form: &IntakeForm,
    counted: &[Counted],
    attempt: &str,
    p: Pilot,
) -> Result<IntakeCommand, Stopped> {
    let refused = |notice| Err(Stopped::Refused(notice));
    if !valid_attempt(attempt) {
        return refused(Notice::Refused { card: None, message: p.check_attempt().to_owned() });
    }
    if counted.iter().any(|counted| counted.copies.is_none()) {
        return refused(Notice::Count);
    }
    match counted.len() {
        0 => return refused(Notice::Nothing),
        cards if cards > LINES => return refused(Notice::TooMany(CostBy::read(&form.cost_by))),
        _ => {}
    }
    if form.location.is_empty() {
        return refused(Notice::Location);
    }
    let (each, cost) = match cost(CostBy::read(&form.cost_by), &form.cost, p).map_err(Stopped::Refused)? {
        Cost::None => (None, None),
        Cost::Each(amount) => (Some(amount), None),
        Cost::All(cost) => (None, Some(cost)),
    };
    let mut cards: HashMap<String, IntakeCard> = HashMap::new();
    // An id can be long, so a whole form's do not fit in one address.
    for chunk in counted.chunks(CARDS as usize) {
        let ids: Vec<&str> = chunk.iter().map(|counted| counted.card.as_str()).collect();
        let read = caller.intake_cards(&ids).await.map_err(Stopped::Read)?;
        cards.extend(read.into_iter().map(|card| (card.catalog_item_id.clone(), card)));
    }
    let condition = if form.condition.is_empty() { CONDITION } else { &form.condition };
    let mut lines = Vec::with_capacity(counted.len());
    for counted in counted {
        let choice = cards.get(&counted.card).and_then(|card| choose(&card.choices, condition));
        let Some(choice) = choice else {
            let message = p.stock_intake_no_condition().to_owned();
            return refused(Notice::Refused { card: Some(counted.name.clone()), message });
        };
        lines.push(IntakeLine {
            catalog_item_id: counted.card.clone(),
            selected_options: choice.selected_options.clone(),
            quantity: counted.copies.unwrap_or_default(),
            market_unit_amount: None,
        });
    }
    Ok(IntakeCommand {
        storage_location_id: form.location.clone(),
        lines,
        acquisition_cost_currency_code: each.is_some().then(|| "USD".to_owned()),
        acquisition_cost_amount: each,
        cost,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn form(intent: &str) -> IntakeForm {
        IntakeForm {
            intent: intent.into(),
            q: "lotus".into(),
            asked: "lotus".into(),
            set: "set.ref_lea".into(),
            asked_set: "set.ref_lea".into(),
            offset: "50".into(),
            ..IntakeForm::default()
        }
    }

    #[test]
    fn a_new_search_starts_over_and_the_same_one_stays_where_it_is() {
        let at = |form: IntakeForm| {
            let place = form.place();
            let start = place.start();
            (place.q.unwrap_or_default(), place.set.unwrap_or_default(), start)
        };
        assert_eq!(at(form("find")), ("lotus".into(), "set.ref_lea".into(), 50), "Enter in a count finds the same page");
        let words = IntakeForm { q: "time spiral".into(), ..form("find") };
        assert_eq!(at(words), ("time spiral".into(), String::new(), 0));
        let set = IntakeForm { set: "expansion.ref_base".into(), ..form("find") };
        assert_eq!(at(set), ("lotus".into(), "expansion.ref_base".into(), 0));
        let next = IntakeForm { go: "100".into(), q: "typed since".into(), ..form("") };
        assert_eq!(at(next), ("lotus".into(), "set.ref_lea".into(), 100), "a page button pages what is shown");
        let add = IntakeForm { q: "typed since".into(), ..form("add") };
        assert_eq!(at(add), ("lotus".into(), "set.ref_lea".into(), 50));
    }

    #[test]
    fn only_a_set_filter_and_plain_words_reach_the_search() {
        let place = |q: &str, set: &str| Place { q: Some(q.into()), set: Some(set.into()), ..Place::default() };
        let query = place(" black & white ", "set.ref_1").query().unwrap();
        assert!(query.contains("&search=black%20%26%20white") && query.contains("&reference.set=ref_1"), "{query}");
        assert!(query.contains("interpreted=&"), "words stay words: {query}");
        assert!(place("", "price.1").query().is_none(), "not a set");
        assert!(place(" ", "").query().is_none());
    }

    #[test]
    fn a_blank_or_zero_count_is_none_and_a_wrong_one_is_kept() {
        let row = |values: &[&str]| values.iter().map(|value| (*value).to_owned()).collect::<Vec<_>>();
        let form = IntakeForm {
            card: row(&["a", "b", "c", "d", "e"]),
            name: row(&["A", "B", "C", "D", "E"]),
            count: row(&["", "0", " 4 ", "four", "10001"]),
            ..IntakeForm::default()
        };
        let counted: Vec<_> = form.counted().into_iter().map(|c| (c.name, c.copies)).collect();
        assert_eq!(counted, [("C".to_owned(), Some(4)), ("D".to_owned(), None), ("E".to_owned(), None)]);
    }

    #[test]
    fn a_card_is_counted_in_as_the_condition_asked_for_or_its_only_choice() {
        let choice = |code: Option<&str>| IntakeChoice {
            code: code.map(Into::into),
            label: code.map(Into::into),
            selected_options: Vec::new(),
            on_hand: 0,
        };
        let card = [choice(Some("near-mint")), choice(Some("damaged"))];
        assert_eq!(choose(&card, "damaged").and_then(|c| c.code.as_deref()), Some("damaged"));
        assert!(choose(&card, "mint").is_none());
        assert!(choose(&[choice(None)], "damaged").is_some(), "a sealed product has no condition");
        assert!(choose(&[], "near-mint").is_none(), "one that needs more choices is added on its own");
    }
}
