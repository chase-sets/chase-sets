//! Automatic offer prices, on the buyer's offers and on one offer's page: a policy that keeps the
//! chosen offers' prices with the Market Price, up to each offer's limit.
//!
//! What the last step did comes first, then a new price to check before it is turned on, then the
//! policies that price these offers, a card each with its Pause, its Stop and its change, then the
//! form for a new one behind its title. Every step is its own form and works without a script. Stop is
//! permanent, so it asks first. While a result could not be confirmed every step is off, and the page
//! offers to read it again. A reader without `offers.manage` sees the policies and no step; with
//! nothing to show, the part is not drawn.
use std::collections::BTreeMap;

use corten::{form::HintId, prelude::*};
use platform::{
    buttons::{outline, primary},
    heading::{PartTitle, SubTitle},
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        badge::{Badge, BadgeEmphasis, BadgeTone},
        checkbox::Checkbox,
        field::Field,
        input::Input,
    },
};

use super::{
    Fold,
    account_frame::{AskFirst, ConfirmDialog, Fact, FactList, RecordActions},
    form_fields::{FormBody, FormFields},
    record_card::{RecordCard, RecordCards},
    submitted_offers_page::{item, money},
};
use crate::{
    api::{OfferPolicy, PolicyOutcome, PolicyPreview, PolicyTerms, SubmittedOffer},
    app::url,
    market_following::{self as mf, Following, Problem},
    submitted_offers::{OfferPlace, Place},
    text::{Pilot, pilot},
};

/// The part, for the addresses that open it.
#[derive(Id, Clone, Copy)]
pub struct AutomaticPricesId;
/// An offer's limit and the percent below the market, each named by its form too.
#[derive(Id, Clone, Copy)]
struct LimitId<'a>(&'a str);
#[derive(Id, Clone, Copy)]
struct BelowId<'a>(&'a str);

/// The page the part is on: its steps post beside it, and a policy opens on it.
#[derive(Clone, Copy)]
pub enum On<'a> {
    /// The list, in the place it shows.
    List(&'a Place),
    /// One offer's page.
    Offer(&'a str),
}

impl On<'_> {
    /// Where the steps post.
    fn steps(self) -> String {
        match self {
            On::List(place) => url::SubmittedOffersFollowing { place: Place { policy: None, ..place.clone() } }.href(),
            On::Offer(id) => url::SubmittedOfferFollowing { id }.href(),
        }
    }

    /// This page, with `policy` opened.
    fn open(self, policy: Option<&str>) -> String {
        let policy = policy.map(str::to_owned);
        match self {
            On::List(place) => url::SubmittedOffers { place: Place { policy, ..place.clone() } }.at(AutomaticPricesId).href(),
            On::Offer(id) => {
                url::SubmittedOffer { id, place: OfferPlace { after_write: None, policy } }.at(AutomaticPricesId).href()
            }
        }
    }

    /// The page shows only some of the buyer's offers.
    fn partial(self) -> bool {
        match self {
            On::List(place) => place.status().is_some(),
            On::Offer(_) => true,
        }
    }
}

/// The item an offer is for, or that it is another of the buyer's.
fn title(p: Pilot, offers: &[SubmittedOffer], id: &str) -> String {
    offers.iter().find(|o| o.offer_id == id).map_or_else(|| p.automatic_prices_unnamed_offer().to_owned(), item)
}

/// How the price is set against the market.
fn rule(p: Pilot, bps: i64) -> String {
    match bps {
        0 => p.automatic_prices_matches().to_owned(),
        bps => p.automatic_prices_below(&mf::percent(bps)).to_string(),
    }
}

/// Why sellers could not accept an offer at the price a preview looked for.
fn held(p: Pilot, reason: &str) -> &'static str {
    match reason {
        "market-price-unavailable" => p.automatic_prices_held_missing(),
        "market-price-currency-mismatch" => p.automatic_prices_held_currency(),
        "market-price-stale" => p.automatic_prices_held_stale(),
        "target-below-minimum" => p.automatic_prices_held_low(),
        _ => p.automatic_prices_held_unknown(),
    }
}

/// The Market Price a preview read for an offer.
fn market_price(p: Pilot, outcome: &PolicyOutcome) -> Option<String> {
    let market = outcome.result.evidence.get("marketPrice")?.as_object()?;
    let text = |key: &str| market.get(key).and_then(serde_json::Value::as_str);
    Some(p.automatic_prices_market_now(&money(p, text("amount")?, text("currencyCode")?)).to_string())
}

/// What an offer's price becomes, against what it is now.
fn becomes(p: Pilot, preview: &PolicyPreview, outcome: &PolicyOutcome, offers: &[SubmittedOffer]) -> String {
    let result = &outcome.result;
    let next = match (result.status.as_str(), result.unit_item_amount.as_deref()) {
        ("target", Some(amount)) => money(p, amount, &preview.terms.currency),
        _ => return held(p, result.reason.as_deref().unwrap_or_default()).to_owned(),
    };
    let now = offers.iter().find(|o| o.offer_id == outcome.offer_id).and_then(|o| {
        let currency = o.price_currency_code.as_deref()?;
        Some(money(p, &o.price_amount, currency))
    });
    match now {
        Some(now) if now == next => p.automatic_prices_now_same(&now).to_string(),
        Some(now) => p.automatic_prices_now_to(pilot::AutomaticPricesNowTo { now: &now, next: &next }).to_string(),
        None => p.automatic_prices_next(&next).to_string(),
    }
}

/// A policy's form: the policy it is for, the offers it may price and what it starts from.
struct Setup<'a> {
    policy: String,
    version: u64,
    offers: Vec<&'a SubmittedOffer>,
    /// The offers the policy prices already. They stay with it for good, so they are not a choice.
    kept: Vec<&'a str>,
    chosen: Vec<String>,
    limits: BTreeMap<String, String>,
    below: String,
    /// It draws a refused step again.
    refused: bool,
}

/// The form for `policy`, or for a new one. It starts from what a refused step sent, else from the
/// policy's own terms, else from the page's one offer.
fn setup<'a>(following: &'a Following, offers: &'a [SubmittedOffer], policy: Option<&'a OfferPolicy>) -> Setup<'a> {
    let terms_of = |terms: &'a PolicyTerms| terms.offers.iter().map(|o| o.offer_id.as_str()).collect::<Vec<_>>();
    let kept = policy.and_then(|p| p.authority.as_ref()).map(terms_of).unwrap_or_default();
    let bound = following.bound();
    let offers: Vec<&SubmittedOffer> = offers
        .iter()
        .filter(|o| o.status == "submitted")
        .filter(|o| !bound.contains(&o.offer_id.as_str()) || kept.contains(&o.offer_id.as_str()))
        .collect();
    let posted = following.posted.as_ref().filter(|_| match policy {
        Some(policy) => policy.policy_id == following.asked,
        None => following.policy.is_none(),
    });
    let terms = policy.and_then(|p| p.preview.as_ref().map(|v| &v.terms).or(p.authority.as_ref()));
    let (chosen, limits, below) = match (posted, terms) {
        (Some(posted), _) => (posted.offers.clone(), posted.caps.clone(), posted.adjustment.clone()),
        (None, Some(terms)) => (
            terms.offers.iter().map(|o| o.offer_id.clone()).collect(),
            terms.offers.iter().map(|o| (o.offer_id.clone(), o.maximum_unit_item_amount.clone())).collect(),
            mf::percent(terms.adjustment_bps),
        ),
        (None, None) => {
            let only = if let [only] = offers.as_slice() { vec![only.offer_id.clone()] } else { Vec::new() };
            (only, BTreeMap::new(), "0".to_owned())
        }
    };
    Setup {
        policy: policy.and_then(|p| p.policy_id.clone()).unwrap_or_else(|| following.draft_id.clone()),
        version: policy.map_or(0, |p| p.version),
        offers,
        kept,
        chosen,
        limits,
        below,
        refused: posted.is_some(),
    }
}

/// Whether a policy still prices an offer on the page that is not over.
fn in_use(policy: &OfferPolicy, offers: &[SubmittedOffer]) -> bool {
    let priced = |id: &str| policy.authority.iter().any(|a| a.offers.iter().any(|o| o.offer_id == id));
    offers.iter().any(|o| matches!(o.status.as_str(), "submitted" | "paused") && priced(&o.offer_id))
}

/// The part. `offers` are the page's, and `manage` is whether the reader may take the steps.
#[component(css)]
pub fn MarketFollowing<'a>(
    p: Pilot,
    following: &'a Following,
    offers: &'a [SubmittedOffer],
    manage: bool,
    on: On<'a>,
) -> impl Render {
    let opened = following.policy.as_ref();
    let is_opened = |policy: &OfferPolicy| opened.is_some_and(|o| o.policy_id == policy.policy_id);
    let cards: Vec<&OfferPolicy> =
        following.policies.iter().filter(|p| p.status() != "draft" && (is_opened(p) || in_use(p, offers))).collect();
    let review = opened
        .filter(|_| manage && following.problem.is_none())
        .and_then(|policy| Some((policy, policy.preview.as_ref().filter(|preview| preview.outcomes.is_some())?)));
    // A policy never turned on is no card: its form is the one for a new policy, begun already.
    let draft = opened.filter(|p| p.status() == "draft");
    let new = setup(following, offers, draft);
    let begins = manage && !new.offers.is_empty();
    let begun = draft.is_some() && review.is_some();
    let drawn = !cards.is_empty() || following.problem.is_some() || review.is_some() || begins;
    html! {
        if drawn {
            <section id={AutomaticPricesId} class={Following} aria-labelledby="automatic-prices-title">
                <div class={Heading}>
                    <h2 id="automatic-prices-title" class={PartTitle {}}>{p.automatic_prices_title()}</h2>
                    <p class={About}>{p.automatic_prices_about()}</p>
                </div>
                if let Some(problem) = following.problem {
                    <Trouble
                        p={p}
                        problem={problem}
                        posted={following.posted.is_some()}
                        again={on.open(following.asked.as_deref())}
                    />
                }
                if let Some((policy, preview)) = review {
                    <Review p={p} policy={policy} preview={preview} offers={offers} on={on} />
                }
                if begins && begun {
                    <Fold title={p.automatic_prices_change_choices()} note={None} open={false}>
                        <PolicyForm p={p} setup={&new} on={on} held={following.blocked()} />
                    </Fold>
                }
                if !cards.is_empty() {
                    <RecordCards>
                        for policy in &cards {
                            <PolicyCard p={p} policy={policy} following={following} offers={offers} manage={manage} on={on} />
                        }
                    </RecordCards>
                }
                if begins && !begun {
                    <Fold title={p.automatic_prices_set_up()} note={None} open={new.refused || draft.is_some()}>
                        <PolicyForm p={p} setup={&new} on={on} held={following.blocked()} />
                    </Fold>
                }
            </section>
        }
    }
}

/// Why the last step was not taken, or the policy not opened.
#[component(css = MarketFollowing)]
fn Trouble(p: Pilot, problem: Problem, posted: bool, again: String) -> impl Render {
    let (variant, text) = match problem {
        Problem::Missing => (AlertVariant::Warning, p.automatic_prices_problem_missing()),
        Problem::Invalid if posted => (AlertVariant::Destructive, p.automatic_prices_problem_form()),
        Problem::Invalid => (AlertVariant::Destructive, p.automatic_prices_problem_refused()),
        Problem::TooMany => (AlertVariant::Destructive, p.automatic_prices_problem_offer_limit()),
        Problem::Stale => (AlertVariant::Warning, p.automatic_prices_problem_stale()),
        Problem::Ambiguous => (AlertVariant::Warning, p.automatic_prices_problem_unconfirmed()),
    };
    html! {
        <div class={Trouble} tabindex="-1" autofocus>
            <Alert variant={variant} emphasis={AlertEmphasis::Soft}>
                <strong>{text}</strong>
                if problem == Problem::Ambiguous {
                    <p><a href={&again}>{p.automatic_prices_check_again()}</a></p>
                }
            </Alert>
        </div>
    }
}

/// What a price would do, checked before it is turned on: the rule, each offer's new price with its
/// limit, and the consent that turning it on needs.
#[component(css = MarketFollowing)]
fn Review<'a>(
    p: Pilot,
    policy: &'a OfferPolicy,
    preview: &'a PolicyPreview,
    offers: &'a [SubmittedOffer],
    on: On<'a>,
) -> impl Render {
    let terms = &preview.terms;
    let changes = policy.status() == "active";
    let limit = |id: &str| {
        let offer = terms.offers.iter().find(|o| o.offer_id == id)?;
        Some(p.automatic_prices_limit(&money(p, &offer.maximum_unit_item_amount, &terms.currency)).to_string())
    };
    html! {
        <section class={Review} aria-labelledby="automatic-price-review">
            <h3 id="automatic-price-review" class={SubTitle {}}>
                {if changes { p.automatic_prices_review_change_title() } else { p.automatic_prices_review_title() }}
            </h3>
            <p class={Rule}>{rule(p, terms.adjustment_bps)}</p>
            <ul class={Outcomes}>
                for outcome in preview.outcomes.iter().flatten() {
                    <li>
                        <p class={Item}>{title(p, offers, &outcome.offer_id)}</p>
                        <p>{becomes(p, preview, outcome, offers)}</p>
                        <p class={Hint}>
                            if let Some(market) = market_price(p, outcome) {
                                {market}
                                " "
                            }
                            {limit(&outcome.offer_id)}
                        </p>
                    </li>
                }
            </ul>
            <form class={Form} method="post" action={on.steps()}>
                <Operation step="authorize" policy={policy.policy_id.as_deref().unwrap_or_default()} version={policy.version} />
                <input type="hidden" name={mf::PREVIEW} value={&preview.preview_id}>
                <Checkbox label={p.automatic_prices_consent()}>
                    <input type="checkbox" name={mf::CONSENT} value="true" required>
                </Checkbox>
                <RecordActions>
                    <button class={primary()} type="submit">
                        {if changes { p.automatic_prices_save_change() } else { p.automatic_prices_turn_on() }}
                    </button>
                </RecordActions>
            </form>
        </section>
    }
}

/// One policy: its rule, whether it is on, the offers it prices with their limits, and its steps. When
/// it prices an offer this page does not show, it is changed on the whole list instead, and not at all
/// when that list does not reach the offer either: new terms would leave it out for good.
#[component(css = MarketFollowing)]
fn PolicyCard<'a>(
    p: Pilot,
    policy: &'a OfferPolicy,
    following: &'a Following,
    offers: &'a [SubmittedOffer],
    manage: bool,
    on: On<'a>,
) -> impl Render {
    let id = policy.policy_id.as_deref().unwrap_or_default();
    let (status, held) = (policy.status(), following.blocked());
    let (tone, word, about) = match status {
        "active" => (BadgeTone::Success, p.automatic_prices_on(), p.automatic_prices_on_about()),
        "paused" => (BadgeTone::Warning, p.automatic_prices_paused(), p.automatic_prices_paused_about()),
        _ => (BadgeTone::Neutral, p.automatic_prices_stopped(), p.automatic_prices_stopped_about()),
    };
    let stopped = !matches!(status, "active" | "paused");
    let terms = policy.authority.as_ref();
    let name = terms.map_or_else(|| p.automatic_prices_title().to_owned(), |terms| rule(p, terms.adjustment_bps));
    let limits: Vec<(String, String)> = terms
        .iter()
        .flat_map(|terms| {
            terms.offers.iter().map(|o| {
                let limit = p.automatic_prices_limit(&money(p, &o.maximum_unit_item_amount, &terms.currency)).to_string();
                (title(p, offers, &o.offer_id), limit)
            })
        })
        .collect();
    let change = setup(following, offers, Some(policy));
    // New terms can only name open offers, and one they leave out could never be accepted again.
    let waits = offers.iter().any(|o| o.status == "paused" && change.kept.contains(&o.offer_id.as_str()));
    let unlisted = change.kept.iter().any(|kept| offers.iter().all(|o| o.offer_id != *kept));
    let elsewhere = unlisted && on.partial();
    let changes = match status {
        "paused" => (p.automatic_prices_turn_on_again(), p.automatic_prices_turn_back_on()),
        _ => (p.automatic_prices_change_this(), p.automatic_prices_change()),
    };
    let all = Place::default();
    let dialog = format!("stop-automatic-price-{id}");
    html! {
        <RecordCard
            name={name}
            retired={stopped}
            badges={html! { <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{word}</span> }}
        >
            <p>{about}</p>
            if !limits.is_empty() {
                <FactList>
                    for (offer, limit) in &limits {
                        <Fact name={offer} value={limit} />
                    }
                </FactList>
            }
            if manage && !stopped {
                <RecordActions>
                    if status == "active" {
                        <form method="post" action={on.steps()}>
                            <Operation step="pause" policy={id} version={policy.version} />
                            <button class={outline()} type="submit" disabled={held}>{p.automatic_prices_pause()}</button>
                        </form>
                    }
                    if elsewhere && !waits {
                        <a class={outline()} href={On::List(&all).open(Some(id))}>{changes.1}</a>
                    }
                    <AskFirst id={&dialog} label={p.automatic_prices_stop()} />
                </RecordActions>
                if waits {
                    <p class={Hint}>{p.automatic_prices_resume_first()}</p>
                } else if unlisted && !elsewhere {
                    <p class={Hint}>{p.automatic_prices_not_listed()}</p>
                } else if !unlisted && !change.offers.is_empty() {
                    <Fold title={changes.0} note={None} open={change.refused}>
                        <PolicyForm p={p} setup={&change} on={on} held={held} />
                    </Fold>
                }
                <ConfirmDialog
                    p={p}
                    id={&dialog}
                    title={p.automatic_prices_stop_title()}
                    text={p.automatic_prices_stop_about()}
                    action={on.steps()}
                    confirm={p.automatic_prices_stop_confirm()}
                    held={held}
                >
                    <Operation step="stop" policy={id} version={policy.version} />
                    <input type="hidden" name={mf::CONFIRM_STOP} value="true">
                </ConfirmDialog>
            }
        </RecordCard>
    }
}

/// The offers to price and each one's limit, then how far below the market, then Review: nothing
/// changes until what it found is turned on. An offer's limit is asked for once the offer is chosen.
#[component(css = MarketFollowing)]
fn PolicyForm<'a>(p: Pilot, setup: &'a Setup<'a>, on: On<'a>, held: bool) -> impl Render {
    // A new policy's id changes each time the page is drawn, so its form is named for what it is.
    let form = if setup.version == 0 { "new" } else { setup.policy.as_str() };
    let below = BelowId(form);
    // On an offer's own page there is nothing to choose between.
    let fixed = |id: &str| setup.kept.contains(&id) || matches!(on, On::Offer(_));
    let offers: Vec<_> = setup
        .offers
        .iter()
        .map(|offer| {
            let id = offer.offer_id.as_str();
            let now = money(p, &offer.price_amount, offer.price_currency_code.as_deref().unwrap_or_default());
            let limit = setup.limits.get(id).unwrap_or(&offer.price_amount);
            (*offer, id, now, limit, format!("{form}-{id}"))
        })
        .collect();
    html! {
        <form class={Form} method="post" action={on.steps()}>
            <Operation step="preview" policy={&setup.policy} version={setup.version} />
            <FormBody held={held}>
                for (offer, id, now, limit, key) in &offers {
                    <div class={Offer}>
                        if fixed(id) {
                            <input type="hidden" name={mf::OFFER} value={*id}>
                        } else {
                            <Checkbox
                                label={&p.automatic_prices_include(pilot::AutomaticPricesInclude { title: &item(offer), amount: now }).to_string()}
                            >
                                <input
                                    type="checkbox"
                                    name={mf::OFFER}
                                    value={*id}
                                    checked={setup.chosen.iter().any(|chosen| chosen == id)}
                                >
                            </Checkbox>
                        }
                        <div class={Limit}>
                            <Field
                                id={LimitId(key)}
                                label={&p.automatic_prices_limit_label(&item(offer)).to_string()}
                                hint={p.automatic_prices_limit_hint(now)}
                                error=""
                            >
                                <input
                                    id={LimitId(key)}
                                    class={Input {}}
                                    name={mf::cap_field(id)}
                                    inputmode="decimal"
                                    value={*limit}
                                    aria-describedby={HintId(&LimitId(key))}
                                >
                            </Field>
                        </div>
                    </div>
                }
                <FormFields>
                    <Field id={below} label={p.automatic_prices_below_label()} hint={p.automatic_prices_below_hint()} error="">
                        <input
                            id={below}
                            class={Input {}}
                            name={mf::ADJUSTMENT}
                            inputmode="decimal"
                            value={&setup.below}
                            aria-describedby={HintId(&below)}
                        >
                    </Field>
                </FormFields>
                <RecordActions>
                    <button class={primary()} type="submit">{p.automatic_prices_review()}</button>
                </RecordActions>
            </FormBody>
        </form>
    }
}

/// A step's hidden fields: the step, the policy and its version, and the attempt and operation it
/// sends, a new pair for each form.
#[component]
fn Operation<'a>(step: &'static str, policy: &'a str, version: u64) -> impl Render {
    let attempt = uuid::Uuid::new_v4().to_string();
    let operation = uuid::Uuid::new_v4().to_string();
    html! {
        <input type="hidden" name={mf::STEP} value={step}>
        <input type="hidden" name={mf::POLICY} value={policy}>
        <input type="hidden" name={mf::VERSION} value={version}>
        <input type="hidden" name={mf::ATTEMPT} value={attempt}>
        <input type="hidden" name={mf::OPERATION} value={operation}>
    }
}
