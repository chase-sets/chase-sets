//! Pricing health's page (marketplace's `PricingHealthPage`): the policy and its last check, what to
//! do next, the figures of each currency, the pricing goals compared (a goal is switched to behind a
//! `<dialog>`), and how accurate the platform's forecasts are. A seller reads amounts, times and
//! reasons in plain words first; how each was worked out, and the exact values Pricing checks, are in
//! disclosures under them. Every action is a form and works without a script.
//!
//! Every figure is Pricing's: the page adds nothing up and does not choose a goal. It does not offer a
//! goal Pricing would refuse (one that would price below the floor, the one in use, or any while
//! repricing is halted); Pricing still decides.
use std::collections::BTreeMap;

use corten::{
    i18n::{Currency, DateStyle, Decimal, TimeStyle, parse_timestamp},
    prelude::*,
};
use platform::{
    surface::{Elevation, Surface},
    ui::{
        accordion::Accordion,
        alert::{Alert, AlertEmphasis, AlertVariant},
        badge::{Badge, BadgeEmphasis, BadgeTone},
        button::{Button, ButtonSize, ButtonVariant},
        dialog::{Dialog, DialogFooter, DialogHeader, DialogSize},
        select::Select,
        stats::{Stat, StatTone, Stats, StatsSurface},
        table::{CellLabel, Table, TableLayout},
        visually_hidden::VisuallyHidden,
    },
};

use super::account_home_page::humanized;
use crate::{
    api::{
        ConfigurationReceipt, GoalAnswer, HealthAdvice, HealthCandidate, HealthCount, HealthCurrency, HealthGoal, HealthGrade,
        HealthPolicy, HealthSummary, PricingHealth, RepricingFloor,
    },
    app::url,
    pricing_health::{HealthForm, HealthScreen, Place, Problem},
    text::{Pilot, RepricingMsg, pilot},
};

/// The question a goal's Switch asks, by the goal's check.
#[derive(Id)]
pub struct ApplyGoalDialogId<'a>(pub &'a str);

/// The goals compared, where "What to do next" goes.
#[derive(Id)]
struct PricingGoalsId;

/// A number written to at most `digits` fraction digits, without trailing zeros.
fn decimal(value: f64, digits: usize) -> Option<Decimal> {
    if !value.is_finite() {
        return None;
    }
    let fixed = format!("{value:.digits$}");
    let text = if fixed.contains('.') { fixed.trim_end_matches('0').trim_end_matches('.') } else { &fixed };
    Decimal::parse(text)
}

/// A catalog key's part as `scripts/export.mjs` writes it: `storeWinShare` is `store_win_share`.
fn snake(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 4);
    let mut previous = None::<char>;
    for c in text.chars() {
        if c.is_ascii_uppercase() && previous.is_some_and(|p| p.is_ascii_lowercase() || p.is_ascii_digit()) {
            out.push('_');
        }
        out.push(c.to_ascii_lowercase());
        previous = Some(c);
    }
    out
}

/// The page's words: Pricing's own (a goal's name, a skip reason) and the ones written for this page.
#[derive(Clone, Copy)]
struct Words {
    t: RepricingMsg,
    p: Pilot,
}

impl Words {
    fn missing(self) -> String {
        self.p.health_not_available().to_owned()
    }

    fn number(self, value: f64, digits: usize) -> String {
        decimal(value, digits).map_or_else(|| self.missing(), |d| self.t.number(d).to_string())
    }

    fn percent(self, value: Option<f64>) -> String {
        value.and_then(|v| decimal(v, 6)).map_or_else(|| self.missing(), |d| self.t.percent(d, 2).to_string())
    }

    /// An amount in `currency`, or the amount as it came.
    fn money(self, amount: &str, currency: &str) -> String {
        match (platform::money::decimal(amount), Currency::parse(currency.trim())) {
            (Some(value), Some(currency)) => self.t.money(value, currency).to_string(),
            _ => amount.to_owned(),
        }
    }

    /// An amount Pricing works out as a number, to the cent.
    fn money_of(self, value: f64, currency: &str) -> String {
        if value.is_finite() { self.money(&format!("{value:.2}"), currency) } else { self.missing() }
    }

    /// A time to wait, to a tenth of a day.
    fn days(self, value: f64) -> String {
        let tenth = (value * 10.0).round() / 10.0;
        if tenth < 1.0 {
            self.p.health_under_a_day().to_owned()
        } else if tenth == 1.0 {
            self.p.health_a_day().to_owned()
        } else {
            self.p.health_days(&self.number(tenth, 1)).to_string()
        }
    }

    fn when(self, at: &str) -> String {
        parse_timestamp(at)
            .map_or_else(|| at.to_owned(), |at| self.t.date_time(at, DateStyle::Medium, TimeStyle::Short).to_string())
    }

    /// A calendar day (`2026-10-01`): noon, so no zone moves it to the day before.
    fn day(self, day: &str) -> String {
        parse_timestamp(&format!("{day}T12:00:00.000Z"))
            .map_or_else(|| day.to_owned(), |at| self.t.date(at, DateStyle::Medium).to_string())
    }

    /// Why a listing, or a figure, is left out.
    fn reason(self, value: &str) -> String {
        let p = self.p;
        let known = match value {
            "no-curve" => p.health_reason_no_curve(),
            "stale-curve" => p.health_reason_stale_curve(),
            "currency-mismatch" => p.health_reason_currency_mismatch(),
            "supply-unavailable" => p.health_reason_supply_unavailable(),
            "no-currency" => p.health_reason_no_currency(),
            "zero-quantity" => p.health_reason_zero_quantity(),
            "no-economics" => p.health_reason_no_economics(),
            "no-modeled-listings" => p.health_reason_no_modeled(),
            "non-positive-cycle" => p.health_reason_cycle(),
            "non-positive-net-proceeds" => p.health_reason_proceeds(),
            "non-positive-cost" | "cost-basis-unavailable" => p.health_reason_cost(),
            "provider-unavailable" => p.health_reason_provider(),
            "terms-unavailable" => p.health_reason_terms(),
            "inventory-item-missing" => p.health_reason_item(),
            _ => return self.unlisted(value),
        };
        known.to_owned()
    }

    /// Where a cost or a target came from.
    fn source(self, value: &str) -> String {
        let p = self.p;
        let known = match value {
            "commercial-terms" => p.health_source_terms(),
            "inventory-observation" => p.health_source_inventory(),
            "pricing-observation" => p.health_source_pricing(),
            "policy-owned" => p.health_source_policy(),
            "policy-default" => p.health_source_default(),
            _ => return self.unlisted(value),
        };
        known.to_owned()
    }

    /// A code this page has no words for: the code in words, or that it cannot be shown.
    fn unlisted(self, value: &str) -> String {
        humanized(value).map_or_else(|| self.p.health_reason_unknown().to_owned(), |words| words.to_lowercase())
    }

    /// Why a comparison left prices as they are: a skip reason in the words of a policy's activity.
    fn held(self, value: &str) -> String {
        let key = value.replace('-', "_");
        let none: [(&str, &str); 0] = [];
        let say = |group: &str| self.t.by_key(&format!("activity.{group}.{key}"), &none).map(|m| m.to_string());
        say("skip").or_else(|| say("outcome")).or_else(|| humanized(value)).unwrap_or_else(|| self.missing())
    }

    /// Reasons and how many of each, as one phrase, without the ones that count nothing.
    fn counted(self, values: &BTreeMap<String, u64>, say: impl Fn(&str) -> String) -> Option<String> {
        let each: Vec<String> = values
            .iter()
            .filter(|(_, n)| **n > 0)
            .map(|(value, n)| self.p.health_counted(pilot::HealthCounted { reason: &say(value), count: *n }).to_string())
            .collect();
        (!each.is_empty()).then(|| each.join(", "))
    }

    fn listings_items(self, listings: u64, items: u64) -> String {
        format!("{}, {}", self.p.health_listings(listings), self.p.health_items(items))
    }

    fn moves(self, raised: Option<u64>, lowered: Option<u64>, held: Option<u64>) -> String {
        match (raised, lowered, held) {
            (Some(raised), Some(lowered), Some(held)) => self
                .p
                .health_moves_value(pilot::HealthMovesValue {
                    raised: &self.count(raised),
                    lowered: &self.count(lowered),
                    held: &self.count(held),
                })
                .to_string(),
            _ => self.missing(),
        }
    }

    fn count(self, n: u64) -> String {
        self.t.number(n).to_string()
    }

    fn goal(self, goal: &HealthGoal) -> String {
        self.t
            .by_key(&format!("health.goals.label.{}", goal.goal_id), &goal.parameters)
            .map_or_else(|| self.t.health_goals_label_generic().to_owned(), |m| m.to_string())
    }

    /// The goal a check, a recommendation or a grade names.
    fn goal_named(self, goals: &[HealthGoal], id: &str, version: u64) -> String {
        goals
            .iter()
            .find(|g| g.goal_id == id && g.goal_version == version)
            .map_or_else(|| self.t.health_goals_label_generic().to_owned(), |g| self.goal(g))
    }

    /// What a goal does.
    fn goal_explained(self, goal: &HealthGoal) -> String {
        let t = self.t;
        if let Some(m) = t.by_key(&format!("health.goals.explanation.{}", goal.goal_id), &goal.parameters) {
            return m.to_string();
        }
        let none: [(&str, &str); 0] = [];
        let features: Vec<String> = goal
            .required_curve_features
            .iter()
            .map(|f| t.by_key(&format!("health.goals.feature.{}", snake(f)), &none).map_or_else(|| f.clone(), |m| m.to_string()))
            .collect();
        let parameters: Vec<String> = goal.parameters.iter().map(|(k, v)| format!("{k}: {v}")).collect();
        t.health_goals_explanation_generic(crate::text::repricing_msg::HealthGoalsExplanationGeneric {
            features: &features.join(", "),
            parameters: &parameters.join(", "),
        })
        .to_string()
    }

    /// The policy's price floor, as its summary says it.
    fn floor(self, floor: &RepricingFloor, currency: &str) -> Option<String> {
        match floor {
            RepricingFloor::Absolute { amount } => Some(self.money(amount, currency)),
            RepricingFloor::CostBasisPlusMargin { margin_percent, absolute_fallback_amount } => Some(
                self.t
                    .body_floor_cost_basis_plus_margin(crate::text::repricing_msg::BodyFloorCostBasisPlusMargin {
                        percent: &self.number(*margin_percent, 4),
                        amount: &self.money(absolute_fallback_amount, currency),
                    })
                    .to_string(),
            ),
            RepricingFloor::Other => None,
        }
    }

    /// The policy's other limits a goal keeps, as one phrase.
    fn limits(self, guardrails: Option<&serde_json::Value>) -> Option<String> {
        let each: Vec<String> = guardrails?
            .as_array()?
            .iter()
            .filter(|limit| limit["enabled"].as_bool() != Some(false))
            .filter_map(|limit| match limit["kind"].as_str()? {
                "market-evidence-floor" => {
                    let percent = limit["percentOfEstimate"].as_f64()?;
                    Some(self.p.health_limit_estimate(&self.number(percent, 2)).to_string())
                }
                "hopeless-forecast-hold" => Some(self.p.health_limit_hopeless().to_owned()),
                "shipping-threshold-snap" => Some(self.p.health_limit_shipping().to_owned()),
                other => Some(self.unlisted(other)),
            })
            .collect();
        (!each.is_empty()).then(|| each.join(", "))
    }
}

fn button(variant: ButtonVariant) -> impl ClassList {
    Button { variant, size: ButtonSize::Md }
}

#[component(css)]
pub fn PricingHealthPage<'a>(t: RepricingMsg, p: Pilot, screen: &'a HealthScreen) -> impl Render {
    let w = Words { t, p };
    html! {
        <div class={Page}>
            <header class={Header}>
                <h1 class={Title}>{t.pricing_health()}</h1>
                <p class={Muted}>{p.health_intro()}</p>
                <p><a href={url::Repricing::default()}>{t.health_back()}</a></p>
            </header>
            <Outcome w={w} screen={screen} />
            match &screen.data {
                Some(data) => <Body w={w} data={data} />,
                None => {
                    <div data-pricing-health-failed>
                        <Alert variant={AlertVariant::Destructive} emphasis={AlertEmphasis::Soft}>
                            <strong>{p.health_failed()}</strong>
                            <p>{p.health_failed_text()}</p>
                            <p class={Row}>
                                <a class={button(ButtonVariant::Secondary)} href={&screen.here} data-reload>
                                    {p.health_reload()}
                                </a>
                            </p>
                        </Alert>
                    </div>
                }
            }
        </div>
    }
}

/// What the write just sent came to.
#[component(css = PricingHealthPage)]
fn Outcome<'a>(w: Words, screen: &'a HealthScreen) -> impl Render {
    let p = w.p;
    let problem = screen.problem.map(|problem| match problem {
        Problem::Refused => p.health_refused(),
        Problem::Unconfirmed => p.health_unconfirmed(),
        Problem::NotStarted => p.health_check_failed(),
    });
    html! {
        if let Some(said) = problem {
            <div data-pricing-health-problem>
                <Alert variant={AlertVariant::Destructive} emphasis={AlertEmphasis::Soft}><p>{said}</p></Alert>
            </div>
        }
        match &screen.applied {
            None => {}
            Some(GoalAnswer::Applied(applied)) => {
                let moves = w.moves(Some(applied.movement.raised), Some(applied.movement.lowered), Some(applied.movement.held));
                <div data-pricing-health-applied>
                    <Alert variant={AlertVariant::Success} emphasis={AlertEmphasis::Soft}>
                        <strong>{p.health_applied()}</strong>
                        <p>
                            {p.health_applied_text(pilot::HealthAppliedText { revision: &w.count(applied.revision), moves: &moves })}
                        </p>
                    </Alert>
                </div>
            }
            Some(GoalAnswer::Requested(receipt)) => {
                let revision = w.count(receipt.requested_revision());
                <div role="status" data-pricing-health-requested={receipt.request_key()}>
                    <Alert variant={AlertVariant::Info} emphasis={AlertEmphasis::Soft}>
                        match receipt {
                            ConfigurationReceipt::SupersededByRevision { replacing_revision, .. } => {
                                <strong>{p.health_replaced()}</strong>
                                <p>
                                    {p.health_replaced_text(pilot::HealthReplacedText { revision: &revision, replacement: &w.count(*replacing_revision) })}
                                </p>
                            }
                            _ => {
                                <strong>{p.health_pending()}</strong>
                                <p>{p.health_pending_text(&revision)}</p>
                            }
                        }
                    </Alert>
                </div>
            }
        }
    }
}

#[component(css = PricingHealthPage)]
fn Body<'a>(w: Words, data: &'a PricingHealth) -> impl Render {
    let p = w.p;
    html! {
        if data.policies.is_empty() {
            <Alert variant={AlertVariant::Info} emphasis={AlertEmphasis::Soft}>
                <strong>{p.health_no_policy()}</strong>
                <p>{p.health_no_policy_text()}</p>
                <p class={Row}>
                    <a
                        class={button(ButtonVariant::Primary)}
                        href={url::Repricing { place: crate::repricing::Place::create() }}
                    >
                        {w.t.health_create()}
                    </a>
                </p>
            </Alert>
        } else {
            if data.policies.len() > 1 {
                <form class={Picker} method="get" action={url::PricingHealth::default()}>
                    <label class={Field}>
                        <span class={Label}>{p.health_policy()}</span>
                        <select class={Select {}} name="policyId" required>
                            <option value="" selected={data.target.is_none()}>{w.t.health_choose()}</option>
                            for policy in &data.policies {
                                <option
                                    value={&policy.policy_id}
                                    selected={data.target.as_ref().is_some_and(|t| t.policy_id == policy.policy_id)}
                                >
                                    {&policy.name}
                                </option>
                            }
                        </select>
                    </label>
                    <button type="submit" class={button(ButtonVariant::Secondary)}>{p.health_show()}</button>
                </form>
            }
            match &data.target {
                None => {
                    <Alert variant={AlertVariant::Info} emphasis={AlertEmphasis::Soft}>
                        <strong>{p.health_choose_policy()}</strong>
                    </Alert>
                }
                Some(target) => {
                    <Policy w={w} data={data} target={target} />
                    <Goals w={w} data={data} target={target} />
                    <Grades w={w} data={data} />
                }
            }
        }
    }
}

/// Check prices or Compare goals: a form of its own, for the policy shown.
#[component(css = PricingHealthPage)]
fn Command<'a>(policy: &'a str, intent: &'static str, label: &'a str, primary: bool, disabled: bool) -> impl Render {
    let f = HealthForm::FIELDS;
    let variant = if primary { ButtonVariant::Primary } else { ButtonVariant::Secondary };
    html! {
        <form method="post" action={url::PricingHealth { place: Place::of(policy) }}>
            <input type="hidden" name={f.policy_id} value={policy}>
            <button type="submit" class={button(variant)} name={f.intent} value={intent} disabled={disabled}>{label}</button>
        </form>
    }
}

/// The policy, its last check, what to do next and the figures of each currency.
#[component(css = PricingHealthPage)]
fn Policy<'a>(w: Words, data: &'a PricingHealth, target: &'a HealthPolicy) -> impl Render {
    let p = w.p;
    let checked = data.health.is_some();
    html! {
        <section
            class={(Section, Surface { elevation: Elevation::Process })}
            aria-labelledby="pricing-health-verdict"
            data-surface-role="pricing-verdict"
        >
            <div class={SectionHead}>
                <div class={Tight}>
                    <h2 id="pricing-health-verdict" class={PartTitle}>{&target.name}</h2>
                    if let Some(health) = &data.health {
                        <p class={Muted}>{p.health_checked(&w.when(&health.captured_at))}</p>
                    }
                </div>
                if data.can_compute {
                    <Command
                        policy={&target.policy_id}
                        intent="compute"
                        label={if checked { p.health_check_again() } else { p.health_check() }}
                        primary={!checked}
                        disabled={data.computing}
                    />
                }
            </div>
            if data.computing {
                <div role="status" data-pricing-health-computing>
                    <Alert variant={AlertVariant::Info} emphasis={AlertEmphasis::Soft}>
                        <strong>{p.health_checking()}</strong>
                        <p>
                            {p.health_checking_text()}
                            if checked { " "{p.health_checking_last()} }
                        </p>
                    </Alert>
                </div>
            }
            match &data.health {
                Some(health) => {
                    <Next w={w} data={data} target={target} />
                    <Figures w={w} data={data} health={health} target={target} />
                }
                None => {
                    if !data.computing {
                        <div class={Tight} data-pricing-health-unchecked>
                            <h3 class={SubTitle}>{p.health_unchecked()}</h3>
                            <p class={Muted}>{p.health_unchecked_text()}</p>
                        </div>
                    }
                }
            }
        </section>
    }
}

/// Where "What to do next" goes.
#[derive(Clone, Copy, PartialEq)]
enum Go {
    Goals,
    Edit,
    Policies,
    Nowhere,
}

/// What Pricing recommends, in words: a title, what it rests on and where to go. `None` for a policy
/// with no check, one whose goals cannot be compared, and a kind this page does not know.
fn next_step(w: Words, data: &PricingHealth) -> Option<(String, Vec<String>, Go)> {
    let p = w.p;
    if data.health.is_none() || !comparable(data) {
        return None;
    }
    let compare = HealthAdvice { kind: "compare-goals".into(), ..HealthAdvice::default() };
    let advice = data.recommendation.as_ref().unwrap_or(&compare);
    let count = advice.count.unwrap_or(0);
    let one = |text: &str| vec![text.to_owned()];
    Some(match (advice.kind.as_str(), advice.reason.as_deref()) {
        ("switch", _) => {
            let (id, version) = (advice.goal_id.as_deref()?, advice.goal_version?);
            let mut text = Vec::new();
            if let (Some(delta), Some(currency)) = (advice.delta, &advice.currency) {
                text.push(p.health_next_switch_gain(&w.money_of(delta, currency)).to_string());
            }
            if let Some(wait) = advice.wait_delta.filter(|wait| wait.is_finite()) {
                let days = w.days(wait.abs());
                text.push(if (wait.abs() * 10.0).round() < 10.0 {
                    p.health_next_switch_same().to_owned()
                } else if wait < 0.0 {
                    p.health_next_switch_sooner(&days).to_string()
                } else {
                    p.health_next_switch_later(&days).to_string()
                });
            }
            text.push(p.health_next_switch_moves(&w.moves(advice.raised, advice.lowered, advice.held)).to_string());
            (p.health_next_switch(&w.goal_named(&data.goals, id, version)).to_string(), text, Go::Goals)
        }
        ("attention", Some("economics")) => {
            (p.health_next_costs(count).to_string(), one(p.health_next_costs_text()), Go::Nowhere)
        }
        ("attention", Some("value-at-risk")) => {
            (p.health_next_risk(count).to_string(), one(p.health_next_risk_text()), Go::Goals)
        }
        ("attention", Some("floor-binding")) => {
            (p.health_next_floor(count).to_string(), one(p.health_next_floor_text()), Go::Edit)
        }
        ("attention", Some("stale-curve")) => {
            (p.health_next_stale(count).to_string(), one(p.health_next_stale_text()), Go::Nowhere)
        }
        ("halted", _) => (p.health_next_halted().to_owned(), one(p.health_next_halted_text()), Go::Policies),
        ("no-change", _) => (p.health_next_none().to_owned(), one(p.health_next_none_text()), Go::Nowhere),
        ("compare-goals", _) => (p.health_next_compare().to_owned(), one(p.health_next_compare_text()), Go::Goals),
        ("refresh", _) => (p.health_next_refresh().to_owned(), one(p.health_next_refresh_text()), Go::Goals),
        _ => return None,
    })
}

/// The policy has one rule for all of its listings, so a goal can price them.
fn comparable(data: &PricingHealth) -> bool {
    data.branch.as_deref().unwrap_or("comparison") == "comparison"
}

fn edit_policy(policy: &str) -> url::RepricingPolicy<'_> {
    url::RepricingPolicy { id: policy, place: crate::repricing_policy::Place::edit() }
}

#[component(css = PricingHealthPage)]
fn Next<'a>(w: Words, data: &'a PricingHealth, target: &'a HealthPolicy) -> impl Render {
    let p = w.p;
    next_step(w, data).map(|(title, text, go)| {
        html! {
            <section
                class={(Tight, Surface { elevation: Elevation::Editorial })}
                aria-labelledby="pricing-health-next"
                data-pricing-health-advice={data.recommendation.as_ref().map_or("compare-goals", |r| r.kind.as_str())}
                data-surface-role="pricing-next"
            >
                <h3 id="pricing-health-next" class={Eyebrow}>{p.health_next()}</h3>
                <p class={SubTitle}>{title}</p>
                <p>{text.join(" ")}</p>
                match go {
                    Go::Goals => <p><a href={PricingGoalsId.fragment()}>{p.health_next_review()}</a></p>,
                    Go::Edit => {
                        if data.can_compute {
                            <p><a href={edit_policy(&target.policy_id)}>{p.health_edit()}</a></p>
                        }
                    }
                    Go::Policies => <p><a href={url::Repricing::default()}>{p.health_next_halted_link()}</a></p>,
                    Go::Nowhere => {}
                }
            </section>
        }
    })
}

#[component(css = PricingHealthPage)]
fn Figures<'a>(w: Words, data: &'a PricingHealth, health: &'a HealthSummary, target: &'a HealthPolicy) -> impl Render {
    let p = w.p;
    let several = health.currencies.len() > 1;
    html! {
        <div class={Section} data-pricing-health-summary>
            if health.population.listing_count == 0 {
                <Alert variant={AlertVariant::Info} emphasis={AlertEmphasis::Soft}>
                    <strong>{p.health_empty()}</strong>
                    <p>{p.health_empty_text()}</p>
                    if data.can_compute {
                        <p><a href={edit_policy(&target.policy_id)}>{p.health_edit()}</a></p>
                    }
                </Alert>
            }
            if several {
                <p class={Muted}>{p.health_currency_apart()}</p>
            }
            for (currency, summary) in &health.currencies {
                <CurrencyFigures w={w} currency={currency} summary={summary} named={several} />
            }
            if health.uncategorized.listing_count > 0 {
                <p class={Muted}>{p.health_no_currency(health.uncategorized.listing_count)}</p>
            }
            <Workings w={w} data={data} health={health} target={target} />
        </div>
    }
}

/// A policy's price against the listed one, from the difference Pricing sent.
fn compared(w: Words, delta: &str, currency: &str) -> String {
    let delta = delta.trim();
    let (less, size) = delta.strip_prefix('-').map_or((false, delta), |size| (true, size));
    if size.chars().all(|c| matches!(c, '0' | '.')) {
        return w.p.health_priced_same().to_owned();
    }
    let amount = w.money(size, currency);
    if less { w.p.health_priced_less(&amount).to_string() } else { w.p.health_priced_more(&amount).to_string() }
}

/// One currency's figures. A figure Pricing could not work out is not a card: a line says why.
#[component(css = PricingHealthPage)]
fn CurrencyFigures<'a>(w: Words, currency: &'a str, summary: &'a HealthCurrency, named: bool) -> impl Render {
    let p = w.p;
    let c = &summary.coverage;
    let forecast = c.listing_count > 0;
    let risk = |c: &HealthCount| {
        if c.listing_count == 0 {
            (p.health_risk_none().to_owned(), String::new())
        } else {
            (
                p.health_listings(c.listing_count).to_string(),
                format!("{}, {}", p.health_items(c.unit_count), w.money(&c.value_amount, currency)),
            )
        }
    };
    let slow = risk(&summary.value_at_risk.slow);
    let hopeless = risk(&summary.value_at_risk.hopeless);
    let unknown = summary.value_at_risk.unknown_policy_listing_count;
    let profit = &summary.profit_per_day;
    let tone = |n: u64| if n > 0 { StatTone::Warning } else { StatTone::Neutral };
    let sales_note =
        summary.expected_sales.listing_count.filter(|n| n.is_finite()).map(|n| {
            p.health_sales_note(pilot::HealthSalesNote { expected: &w.number(n, 1), count: c.listing_count }).to_string()
        });
    let slowest = summary.expected_wait.p90_days.filter(|d| *d >= 1.0).map(|d| p.health_wait_note(&w.days(d)).to_string());
    html! {
        <div class={Tight} data-pricing-health-currency={currency}>
            if named {
                <h3 class={SubTitle}>{currency}</h3>
            }
            <dl class={(Stats { surface: StatsSurface::Cards }, FigureRow)}>
                <Stat
                    label={p.health_listed()}
                    value={w.money(&summary.listed_value_amount, currency)}
                    note={w.listings_items(c.listing_total, c.unit_total)}
                    tone={StatTone::Neutral}
                />
                <Stat
                    label={p.health_priced()}
                    value={w.money(&summary.modeled_value_amount, currency)}
                    note={compared(w, &summary.modeled_value_delta_amount, currency)}
                    tone={StatTone::Neutral}
                />
                if forecast {
                    <Stat
                        label={p.health_sales()}
                        value={w.money(&summary.expected_sales.value_amount, currency)}
                        note={sales_note.as_deref().unwrap_or_default()}
                        tone={StatTone::Neutral}
                    />
                    <Stat
                        label={p.health_wait()}
                        value={summary.expected_wait.median_days.map_or_else(|| w.missing(), |d| w.days(d))}
                        note={slowest.as_deref().unwrap_or_default()}
                        tone={StatTone::Neutral}
                    />
                    if let Some(value) = profit.value {
                        <Stat
                            label={p.health_profit()}
                            value={w.money_of(value, currency)}
                            note={p.health_profit_note()}
                            tone={StatTone::Neutral}
                        />
                    }
                    <Stat
                        label={p.health_slow()}
                        value={&slow.0}
                        note={&slow.1}
                        tone={tone(summary.value_at_risk.slow.listing_count)}
                    />
                    <Stat
                        label={p.health_hopeless()}
                        value={&hopeless.0}
                        note={&hopeless.1}
                        tone={tone(summary.value_at_risk.hopeless.listing_count)}
                    />
                }
            </dl>
            if !forecast && c.listing_total > 0 {
                <Alert variant={AlertVariant::Info} emphasis={AlertEmphasis::Soft}>
                    <strong>{p.health_no_forecast()}</strong>
                    <p>{p.health_no_forecast_text()}</p>
                </Alert>
            }
            if summary.curve_age.stale_count > 0 {
                <p data-pricing-health-stale>
                    <span class={Badge { tone: BadgeTone::Warning, emphasis: BadgeEmphasis::Soft }}>
                        {p.health_stale(summary.curve_age.stale_count)}
                    </span>
                </p>
            }
            <div class={Notes}>
                if forecast {
                    <p>
                        {p.health_covered(pilot::HealthCovered { covered: &w.count(c.listing_count), count: c.listing_total })}
                        if let Some(reasons) = w.counted(&c.missing_reasons, |r| w.reason(r)) {
                            " "{p.health_left_out(&reasons)}
                        }
                    </p>
                    if let (None, Some(reason)) = (profit.value, &profit.unavailable_reason) {
                        <p>{p.health_profit_missing(&w.reason(reason))}</p>
                    }
                }
                if unknown > 0 {
                    <p>{p.health_risk_unknown(unknown)}</p>
                }
            </div>
        </div>
    }
}

/// A fact and its value in a disclosure.
#[component(css = PricingHealthPage)]
fn Fact<'a, V: Render>(label: &'a str, value: V) -> impl Render {
    html! {
        <div>
            <dt>{label}</dt>
            <dd>{value}</dd>
        </div>
    }
}

/// How the figures were worked out, and the check they are from.
#[component(css = PricingHealthPage)]
fn Workings<'a>(w: Words, data: &'a PricingHealth, health: &'a HealthSummary, target: &'a HealthPolicy) -> impl Render {
    let p = w.p;
    let several = health.currencies.len() > 1;
    let days = move |value: Option<f64>| value.map_or_else(|| w.missing(), |d| w.days(d));
    html! {
        <details class={(Accordion {}, Fold)} data-pricing-health-workings>
            <summary>{p.health_details()}</summary>
            <div class={Tight}>
                for (currency, summary) in &health.currencies {
                    let c = &summary.coverage;
                    let profit = &summary.profit_per_day;
                    let turn = &summary.capital_turn;
                    if several {
                        <h3 class={SubTitle}>{currency}</h3>
                    }
                    <dl class={Pairs}>
                        <Fact
                            label={p.health_covered_items()}
                            value={p.health_covered_items_value(pilot::HealthCoveredItemsValue { covered: &w.count(c.unit_count), total: &w.count(c.unit_total), share: &w.percent(c.unit_ratio) }).to_string()}
                        />
                        <Fact label={p.health_edge()} value={w.count(c.bound_status_count)} />
                        if let (Some(newest), Some(oldest)) = (summary.curve_age.newest_age_days, summary.curve_age.oldest_age_days) {
                            <Fact
                                label={p.health_age()}
                                value={p.health_age_value(pilot::HealthAgeValue { newest: &w.days(newest), oldest: &w.days(oldest) }).to_string()}
                            />
                        }
                        <Fact label={p.health_costs_known()} value={w.count(profit.economics_listing_count)} />
                        if let Some(reasons) = w.counted(&profit.economics_unavailable_reasons, |r| w.reason(r)) {
                            <Fact label={p.health_costs_missing()} value={reasons} />
                        }
                        if let Some(sources) = w.counted(&profit.cost_basis_source_kinds, |s| w.source(s)) {
                            <Fact label={p.health_costs_from()} value={sources} />
                        }
                        <Fact label={p.health_cycle()} value={days(profit.cycle_days.or(turn.cycle_days))} />
                        <Fact label={p.health_turn()} value={w.percent(turn.value)} />
                        <Fact label={p.health_hurdle()} value={w.percent(turn.daily_return_hurdle)} />
                        if let Some(sources) = w.counted(&turn.daily_return_hurdle_source_kinds, |s| w.source(s)) {
                            <Fact label={p.health_hurdle_from()} value={sources} />
                        }
                    </dl>
                }
                <dl class={Pairs}>
                    <Fact label={p.health_policy_version()} value={w.count(target.version)} />
                    if let Some(run) = &data.run {
                        <Fact label={p.health_finished()} value={w.when(&run.completed_at)} />
                        <Fact label={p.health_check_id()} value={html! { <span class={Code}>{&run.dry_run_id}</span> }} />
                        <Fact label={p.health_fingerprint()} value={html! { <span class={Code}>{&run.body_hash}</span> }} />
                    }
                </dl>
            </div>
        </details>
    }
}

/// The goals this policy can use, compared once Compare goals has run.
#[component(css = PricingHealthPage)]
fn Goals<'a>(w: Words, data: &'a PricingHealth, target: &'a HealthPolicy) -> impl Render {
    let p = w.p;
    let comparable = comparable(data);
    let compared = !data.comparison.is_empty();
    html! {
        <section
            id={PricingGoalsId}
            class={(Section, Target, Surface { elevation: Elevation::Flush })}
            aria-labelledby="pricing-health-compare"
            data-pricing-health-goals
            data-surface-role="pricing-goals"
        >
            <div class={SectionHead}>
                <div class={Tight}>
                    <h2 id="pricing-health-compare" class={PartTitle}>{p.health_goals()}</h2>
                    <p class={Muted}>{p.health_goals_text()}</p>
                </div>
                if data.can_compute && comparable && !data.goals.is_empty() {
                    <Command
                        policy={&target.policy_id}
                        intent="compare"
                        label={if compared { p.health_goals_again() } else { p.health_goals_run() }}
                        primary={!compared && data.health.is_some()}
                        disabled={false}
                    />
                }
            </div>
            if !comparable {
                <Alert variant={AlertVariant::Info} emphasis={AlertEmphasis::Soft}>
                    <strong>{p.health_goals_rules()}</strong>
                    <p>{p.health_goals_rules_text()}</p>
                    if data.can_compute {
                        <p><a href={edit_policy(&target.policy_id)}>{p.health_edit()}</a></p>
                    }
                </Alert>
            }
            if comparable && compared {
                <Comparison w={w} data={data} target={target} />
            } else if data.goals.is_empty() {
                <p class={Muted}>{p.health_goals_none()}</p>
            } else {
                <ul class={GoalList}>
                    for goal in &data.goals {
                        <li>
                            <h3 class={SubTitle}>{w.goal(goal)}</h3>
                            <p class={Muted}>{w.goal_explained(goal)}</p>
                        </li>
                    }
                </ul>
            }
        </section>
    }
}

/// A figure of each currency, a line each, or that there is none.
#[component(css = PricingHealthPage)]
fn Each(w: Words, values: Vec<String>) -> impl Render {
    html! {
        if values.is_empty() {
            <span>{w.p.health_not_available()}</span>
        }
        for value in values {
            <span class={Line}>{value}</span>
        }
    }
}

/// `values` by currency, each named when there is more than one.
fn each<V>(values: Option<&BTreeMap<String, V>>, show: impl Fn(&str, &V) -> Option<String>) -> Vec<String> {
    let several = values.is_some_and(|v| v.len() > 1);
    values
        .into_iter()
        .flatten()
        .filter_map(|(currency, value)| show(currency, value).map(|v| if several { format!("{currency}: {v}") } else { v }))
        .collect()
}

/// The policy as it is, then each goal's check, with the one choice a goal has.
#[component(css = PricingHealthPage)]
fn Comparison<'a>(w: Words, data: &'a PricingHealth, target: &'a HealthPolicy) -> impl Render {
    let p = w.p;
    let manage = data.can_compute;
    let now = data.health.as_ref().map(|health| &health.currencies);
    let same = data.comparison.iter().any(|c| in_use(c, target));
    let done: Vec<&HealthCandidate> = data.comparison.iter().filter(|c| c.status == "completed").collect();
    html! {
        <Table layout={TableLayout::Stack}>
            <table class={Compare}>
                <caption class={VisuallyHidden {}}>{p.health_goals()}</caption>
                <thead>
                    <tr>
                        <th scope="col">{p.health_goal()}</th>
                        <th scope="col">{p.health_value()}</th>
                        <th scope="col">{p.health_wait()}</th>
                        <th scope="col">{p.health_profit()}</th>
                        <th scope="col">{p.health_moves()}</th>
                        if manage {
                            <th scope="col">{p.health_choice()}</th>
                        }
                    </tr>
                </thead>
                <tbody>
                    if let (false, Some(now)) = (same, now) {
                        <tr data-pricing-health-now>
                            <th scope="row" class={GoalCell}>{p.health_goal_now()}</th>
                            <td>
                                <CellLabel>{p.health_value()}</CellLabel>
                                <Each w={w} values={each(Some(now), |cur, c| Some(w.money(&c.modeled_value_amount, cur)))} />
                            </td>
                            <td>
                                <CellLabel>{p.health_wait()}</CellLabel>
                                <Each w={w} values={each(Some(now), |_, c| c.expected_wait.median_days.map(|d| w.days(d)))} />
                            </td>
                            <td>
                                <CellLabel>{p.health_profit()}</CellLabel>
                                <Each
                                    w={w}
                                    values={each(Some(now), |cur, c| c.profit_per_day.value.map(|v| w.money_of(v, cur)))}
                                />
                            </td>
                            <td>
                                <CellLabel>{p.health_moves()}</CellLabel>
                                <span>{p.health_moves_now()}</span>
                            </td>
                            if manage {
                                <td>
                                    <CellLabel>{p.health_choice()}</CellLabel>
                                    <span>{p.health_in_use()}</span>
                                </td>
                            }
                        </tr>
                    }
                    for c in &data.comparison {
                        <Candidate w={w} data={data} c={c} target={target} />
                    }
                </tbody>
            </table>
        </Table>
        if !done.is_empty() {
            <details class={(Accordion {}, Fold)}>
                <summary>{p.health_comparison_details()}</summary>
                <div class={Tight}>
                    for c in done {
                        <h3 class={SubTitle}>{w.goal_named(&data.goals, &c.goal_id, c.goal_version)}</h3>
                        <dl class={Pairs}>
                            <Fact
                                label={p.health_comparison_covered()}
                                value={html! { <Each w={w} values={each(c.coverage.as_ref(), |_, v| Some(w.percent(Some(*v))))} /> }}
                            />
                            <Fact
                                label={p.health_comparison_tenth()}
                                value={html! { <Each w={w} values={each(c.p90_wait_days.as_ref(), |_, v| v.map(|d| w.days(d)))} /> }}
                            />
                            <Fact
                                label={p.health_edge()}
                                value={html! { <Each w={w} values={each(c.bound_status_count.as_ref(), |_, v| Some(w.number(*v, 0)))} /> }}
                            />
                            if let Some(held) = w.counted(&c.held_reasons, |r| w.held(r)) {
                                <Fact label={p.health_comparison_held()} value={held} />
                            }
                            <Fact label={p.health_comparison_checked()} value={w.when(&c.requested_at)} />
                            <Fact label={p.health_comparison_version()} value={w.count(c.goal_version)} />
                            <Fact
                                label={p.health_comparison_fingerprint()}
                                value={html! { <span class={Code}>{&c.body_hash}</span> }}
                            />
                        </dl>
                    }
                </div>
            </details>
        }
    }
}

/// The policy already prices this way: applying the goal would be refused as no change.
fn in_use(c: &HealthCandidate, target: &HealthPolicy) -> bool {
    !c.body_hash.is_empty() && target.body_hash.as_deref() == Some(c.body_hash.as_str())
}

#[component(css = PricingHealthPage)]
fn Candidate<'a>(w: Words, data: &'a PricingHealth, c: &'a HealthCandidate, target: &'a HealthPolicy) -> impl Render {
    let p = w.p;
    let manage = data.can_compute;
    let goal = w.goal_named(&data.goals, &c.goal_id, c.goal_version);
    html! {
        <tr data-pricing-health-candidate={&c.dry_run_id} data-status={&c.status}>
            <th scope="row" class={GoalCell}>{&goal}</th>
            match c.status.as_str() {
                "completed" => {
                    <td>
                        <CellLabel>{p.health_value()}</CellLabel>
                        <Each w={w} values={each(c.value.as_ref(), |cur, v| Some(w.money(v, cur)))} />
                    </td>
                    <td>
                        <CellLabel>{p.health_wait()}</CellLabel>
                        <Each w={w} values={each(c.median_wait_days.as_ref(), |_, v| v.map(|d| w.days(d)))} />
                    </td>
                    <td>
                        <CellLabel>{p.health_profit()}</CellLabel>
                        <Each w={w} values={each(c.profit_per_day.as_ref(), |cur, v| v.map(|v| w.money_of(v, cur)))} />
                    </td>
                    <td>
                        <CellLabel>{p.health_moves()}</CellLabel>
                        <span>{w.moves(c.raised, c.lowered, c.held)}</span>
                    </td>
                    if manage {
                        <td>
                            <CellLabel>{p.health_choice()}</CellLabel>
                            <Choice w={w} data={data} c={c} target={target} goal={&goal} />
                        </td>
                    }
                }
                status => {
                    <td colspan={if manage { "5" } else { "4" }}>
                        {if status == "failed" { p.health_unfinished() } else { p.health_running() }}
                    </td>
                }
            }
        </tr>
    }
}

/// Switch goal, or why this goal cannot be chosen now.
#[component(css = PricingHealthPage)]
fn Choice<'a>(w: Words, data: &'a PricingHealth, c: &'a HealthCandidate, target: &'a HealthPolicy, goal: &'a str) -> impl Render {
    let p = w.p;
    let halted = data.recommendation.as_ref().is_some_and(|r| r.kind == "halted");
    let (own, market) = (c.below_own_floor(), c.below_market_limit());
    html! {
        if in_use(c, target) {
            <span data-pricing-health-choice="in-use">{p.health_in_use()}</span>
        } else if halted {
            <span class={Why} data-pricing-health-choice="halted">{p.health_halt_blocks()}</span>
        } else if data.health.is_none() {
            // Pricing reports a halt only with a current check, so without one a switch may be refused.
            <span class={Why} data-pricing-health-choice="unchecked">{p.health_check_first()}</span>
        } else if own > 0 {
            <span class={Why} data-pricing-health-choice="floor">
                {p.health_floor_blocks(own)}" "<a href={edit_policy(&target.policy_id)}>{p.health_edit()}</a>
            </span>
        } else if market > 0 {
            <span class={Why} data-pricing-health-choice="market">{p.health_market_blocks(market)}</span>
        } else if let Some(hash) = &target.body_hash {
            <button
                type="button"
                class={button(ButtonVariant::Secondary)}
                command="show-modal"
                commandfor={ApplyGoalDialogId(&c.dry_run_id)}
                aria-label={p.health_switch_to(goal).to_string()}
            >
                {p.health_switch()}
            </button>
            <Ask w={w} c={c} target={target} hash={hash} goal={goal} />
        } else {
            <span>{p.health_not_available()}</span>
        }
    }
}

/// The question before a switch: what it covers and what stays, with the exact values Pricing checks
/// in a disclosure.
#[component(css = PricingHealthPage)]
fn Ask<'a>(w: Words, c: &'a HealthCandidate, target: &'a HealthPolicy, hash: &'a str, goal: &'a str) -> impl Render {
    let p = w.p;
    let f = HealthForm::FIELDS;
    let settings = c.parameters.clone().unwrap_or_default();
    let parameters = serde_json::Value::Object(settings.clone()).to_string();
    let settings: Vec<String> = settings.iter().map(|(name, value)| format!("{name}: {value}")).collect();
    let title = format!("pricing-health-apply-{}", c.dry_run_id);
    let currency = c.currency_code.as_deref().unwrap_or_default();
    let floor = c.floor.as_ref().and_then(|floor| w.floor(floor, currency));
    html! {
        <dialog
            id={ApplyGoalDialogId(&c.dry_run_id)}
            class={(Dialog { size: DialogSize::Md }, Question)}
            closedby="any"
            aria-labelledby={&title}
        >
            <div class={DialogHeader {}}><h2 id={&title}>{p.health_ask(goal)}</h2></div>
            if let Some(count) = c.listing_count {
                <p>{p.health_ask_scope(pilot::HealthAskScope { policy: &target.name, count })}</p>
            }
            <p>{p.health_next_switch_moves(&w.moves(c.raised, c.lowered, c.held))}</p>
            if let Some(floor) = &floor {
                <p>{p.health_ask_floor(floor)}</p>
            }
            if let Some(limits) = w.limits(c.guardrails.as_ref()) {
                <p>{p.health_ask_limits(&limits)}</p>
            }
            <p>{p.health_ask_when()}</p>
            <details class={(Accordion {}, Fold)}>
                <summary>{p.health_ask_exact()}</summary>
                <dl class={Pairs}>
                    if !settings.is_empty() {
                        <Fact label={p.health_ask_settings()} value={settings.join(", ")} />
                    }
                    <Fact label={p.health_comparison_version()} value={w.count(c.goal_version)} />
                    <Fact label={p.health_policy_version()} value={w.count(target.version)} />
                    <Fact label={p.health_fingerprint()} value={html! { <span class={Code}>{hash}</span> }} />
                    <Fact
                        label={p.health_comparison_fingerprint()}
                        value={html! { <span class={Code}>{&c.body_hash}</span> }}
                    />
                    <Fact label={p.health_check_id()} value={html! { <span class={Code}>{&c.dry_run_id}</span> }} />
                </dl>
            </details>
            <form class={DialogFooter {}} method="post" action={url::PricingHealth { place: Place::of(&target.policy_id) }}>
                <input type="hidden" name={f.policy_id} value={&target.policy_id}>
                <input type="hidden" name={f.dry_run_id} value={&c.dry_run_id}>
                <input type="hidden" name={f.target_revision} value={target.version.to_string()}>
                <input type="hidden" name={f.target_body_hash} value={hash}>
                <input type="hidden" name={f.candidate_body_hash} value={&c.body_hash}>
                <input type="hidden" name={f.goal_id} value={&c.goal_id}>
                <input type="hidden" name={f.goal_version} value={c.goal_version.to_string()}>
                <input type="hidden" name={f.parameters} value={&parameters}>
                <button
                    type="button"
                    class={button(ButtonVariant::Ghost)}
                    command="close"
                    commandfor={ApplyGoalDialogId(&c.dry_run_id)}
                >
                    {p.health_ask_no()}
                </button>
                <button type="submit" class={button(ButtonVariant::Primary)} name={f.intent} value="apply">
                    {p.health_switch()}
                </button>
            </form>
        </dialog>
    }
}

/// How close the platform's forecasts came, for every seller using each goal.
#[component(css = PricingHealthPage)]
fn Grades<'a>(w: Words, data: &'a PricingHealth) -> impl Render {
    let p = w.p;
    html! {
        <section
            class={(Section, Surface { elevation: Elevation::Flush })}
            aria-labelledby="pricing-health-grades"
            data-surface-role="pricing-grades"
        >
            <div class={Tight}>
                <h2 id="pricing-health-grades" class={PartTitle}>{p.health_grades()}</h2>
                <p class={Muted}>
                    {p.health_grades_text()}
                    if !data.grades.is_empty() { " "{p.health_grade_error_text()} }
                </p>
            </div>
            if data.grades.is_empty() {
                <p>{p.health_grades_none()}</p>
            } else {
                <Table layout={TableLayout::Stack}>
                    <table class={Compare}>
                        <caption class={VisuallyHidden {}}>{p.health_grades()}</caption>
                        <thead>
                            <tr>
                                <th scope="col">{p.health_goal()}</th>
                                <th scope="col">{p.health_grade_method()}</th>
                                <th scope="col">{p.health_grade_period()}</th>
                                <th scope="col">{p.health_grade_expected()}</th>
                                <th scope="col">{p.health_grade_sold()}</th>
                                <th scope="col">{p.health_grade_error()}</th>
                            </tr>
                        </thead>
                        <tbody>
                            for grade in &data.grades { <Grade w={w} goals={&data.goals} grade={grade} /> }
                        </tbody>
                    </table>
                </Table>
            }
        </section>
    }
}

#[component(css = PricingHealthPage)]
fn Grade<'a>(w: Words, goals: &'a [HealthGoal], grade: &'a HealthGrade) -> impl Render {
    let p = w.p;
    let known = goals.iter().find(|g| g.goal_id == grade.goal_id && g.goal_version == grade.goal_version);
    let goal = known
        .map(|g| w.goal(g))
        .or_else(|| humanized(&grade.goal_id))
        .unwrap_or_else(|| w.t.health_goals_label_generic().to_owned());
    let method = match grade.forecast_kind.as_str() {
        "curve" => p.health_grade_curve().to_owned(),
        "buyer-choice" => p.health_grade_buyer().to_owned(),
        "condition-rate" => p.health_grade_condition().to_owned(),
        other => humanized(other).unwrap_or_else(|| w.missing()),
    };
    let values = grade.values.as_ref().filter(|_| grade.status == "disclosed");
    html! {
        <tr>
            <th scope="row" class={GoalCell}>
                {goal}
                <span class={(Line, Small)}>{p.health_version(&w.count(grade.goal_version))}</span>
            </th>
            <td>
                <CellLabel>{p.health_grade_method()}</CellLabel>
                <span>{method}<span class={(Line, Small)}>{&grade.model}</span></span>
            </td>
            <td>
                <CellLabel>{p.health_grade_period()}</CellLabel>
                <span>
                    {p.health_grade_period_value(pilot::HealthGradePeriodValue { days: &w.days(grade.horizon_days), date: &w.day(&grade.closed_on) })}
                </span>
            </td>
            match values {
                Some(v) => {
                    <td>
                        <CellLabel>{p.health_grade_expected()}</CellLabel>
                        <span>{w.percent(v.expected_share)}</span>
                    </td>
                    <td>
                        <CellLabel>{p.health_grade_sold()}</CellLabel>
                        <span>{w.percent(v.sold_share)}</span>
                    </td>
                    <td>
                        <CellLabel>{p.health_grade_error()}</CellLabel>
                        <span>
                            {match (v.brier, v.base_rate_brier) {
                                (Some(error), Some(base)) => p.health_grade_error_value(pilot::HealthGradeErrorValue { error: &w.number(error, 4), base: &w.number(base, 4) }).to_string(),
                                (Some(error), None) => w.number(error, 4),
                                _ => w.missing(),
                            }}
                        </span>
                    </td>
                }
                None => <td colspan="3">{p.health_grades_none()}</td>,
            }
        </tr>
    }
}
