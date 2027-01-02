//! A round over every assigned listing of one product, from `round.ts`.

use std::collections::HashMap;

use serde_json::{Map, Value, json};

use crate::{
    Result,
    curve::Curve,
    evaluate::{Entry, Evaluation},
    goals::Goal,
    input::{Anchor, Directive, Guardrail, Listing, Policy, Round, Rule},
    js,
    market::Market,
    matching::{Selection, Subject},
    portfolio::{Assignment, Member, Plan},
};

/// What a round decided.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Planned {
    /// One for each listing, in the round's order.
    pub evaluations: Vec<Evaluation>,
    /// The Portfolio Plans behind them, which `planRepricingRound` drops.
    pub plans: Vec<Plan>,
}

/// The listings one plan decides together: those of one policy that anchor on
/// one goal with one set of parameters.
struct Group<'a> {
    goal: &'static Goal,
    parameters: &'a Map<String, Value>,
    currency: &'a str,
    members: Vec<Member<'a>>,
    /// Where each listing's chain reaches the goal, by listing id.
    anchors: HashMap<&'a str, usize>,
}

/// `planRepricingRound`: the next price of every listing, from inputs captured
/// once.
pub fn plan_round(round: &Round, captured_at: &str, policy: &Policy) -> Result<Planned> {
    if round.listings.is_empty() {
        return Ok(Planned::default());
    }
    let market = Market::new(round, captured_at, policy)?;
    let product = round.demand_curve.as_ref().map(Curve::new).transpose()?;
    let own = round
        .seller_market_curves
        .iter()
        .map(|(listing_id, curve)| Ok((listing_id.as_str(), Curve::new(curve)?)))
        .collect::<Result<HashMap<_, _>>>()?;
    let entries: Vec<_> = round
        .listings
        .iter()
        .map(|listing| {
            Entry::new(Subject {
                listing,
                market: &market,
                curve: own.get(listing.listing_id.as_str()).or(product.as_ref()),
            })
        })
        .collect();

    let mut groups: Vec<Group> = Vec::new();
    let mut places = HashMap::new();
    for entry in &entries {
        let Some(reach) = entry.reach()? else {
            continue;
        };
        let key = js::identity(&json!([
            entry.listing().policy_id,
            reach.currency,
            reach.goal.id,
            reach.goal.version,
            reach.parameters,
        ]));
        let place = *places.entry(key).or_insert(groups.len());
        if place == groups.len() {
            groups.push(Group {
                goal: reach.goal,
                parameters: reach.parameters,
                currency: reach.currency,
                members: Vec::new(),
                anchors: HashMap::new(),
            });
        }
        let group = &mut groups[place];
        group
            .anchors
            .insert(reach.member.listing_id, reach.anchor_index);
        group.members.push(reach.member);
    }
    let mut plans = Vec::with_capacity(groups.len());
    let mut anchors = Vec::with_capacity(groups.len());
    for group in groups {
        plans.push(
            group
                .goal
                .plan_portfolio(group.currency, group.members, group.parameters)?,
        );
        anchors.push(group.anchors);
    }
    let mut assignments = HashMap::new();
    for (plan, anchors) in plans.iter().zip(&anchors) {
        for listing in &plan.outcome.listings {
            let listing_id = listing.listing_id.as_str();
            let Some(anchor_index) = anchors.get(listing_id).copied() else {
                continue;
            };
            assignments.insert(
                listing_id,
                Assignment {
                    plan_id: &plan.plan_id,
                    anchor_index,
                    listing,
                },
            );
        }
    }

    let evaluations = entries
        .iter()
        .map(|entry| {
            let listing_id = entry.listing().listing_id.as_str();
            entry.evaluate(assignments.get(listing_id).copied())
        })
        .collect::<Result<_>>()?;
    Ok(Planned { evaluations, plans })
}

/// `readsDemandCurve`: whether any rule prices or guards by the product's Demand
/// Curve.
pub fn reads_demand_curve(rules: &[Rule]) -> bool {
    rules.iter().any(|rule| {
        let anchored = |anchor: &Anchor| matches!(anchor, Anchor::CurveObjective { .. });
        let guarded = |guardrail: &Guardrail| match guardrail {
            Guardrail::ShippingThresholdSnap(_) => guardrail.uses_shipping(),
            _ => true,
        };
        rule.directive.anchor_chain.iter().any(anchored)
            || rule.directive.guardrails.iter().any(guarded)
    })
}

/// `marketSource`: whose market the rules of a listing read, where they read one the
/// round has.
pub fn market_source(round: &Round, listing: &Listing) -> Option<&'static str> {
    if !reads_demand_curve(&listing.rules) {
        None
    } else if round.seller_market_curves.contains_key(&listing.listing_id) {
        Some("seller-tcgplayer")
    } else {
        round.demand_curve.as_ref().map(|_| "chase-sets-baseline")
    }
}

/// `requiresGoalEconomics`: whether the rule a listing matches prices or guards
/// by its Economics. Matching never reads them.
pub fn requires_goal_economics(
    round: &Round,
    listing: &Listing,
    captured_at: &str,
    policy: &Policy,
) -> Result<bool> {
    if !listing
        .rules
        .iter()
        .any(|rule| needs_economics(&rule.directive))
    {
        return Ok(false);
    }
    let market = Market::new(round, captured_at, policy)?;
    let subject = Subject {
        listing,
        market: &market,
        curve: None,
    };
    let matched = subject.matched()?;
    Ok(matches!(matched, Selection::Rule(rule) if needs_economics(rule.directive)))
}

fn needs_economics(directive: &Directive) -> bool {
    let anchored = |anchor: &Anchor| match anchor {
        Anchor::CurveObjective {
            goal_id,
            goal_version,
            ..
        } => Goal::find(goal_id, *goal_version).is_some_and(|goal| goal.requires_economics),
        _ => false,
    };
    directive.guardrails.iter().any(Guardrail::uses_shipping)
        || directive.anchor_chain.iter().any(anchored)
}
