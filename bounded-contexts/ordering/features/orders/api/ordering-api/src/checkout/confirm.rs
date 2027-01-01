//! A confirm, which makes the orders of a checkout: `createOrdersFromCheckout`.
//!
//! What `CreateOrder` refuses is refused here before anything is claimed. The TypeScript API refuses it
//! after, and then gives back what it claimed.

use super::{
    asked::{Asked, Line},
    claims::{self, Claim, Made, Source},
    holds,
    ordered::{Held, Wanted, ordered},
    plan::{Draft, NOT_NOW, Plan, Ready},
    preview::{Basis, Sources},
    triage::settled,
};
use crate::changes::{Maker, Stop};
use chase_sets_api_mounts::{Answer, Failed, rows};
use chase_sets_event_store::{
    NewEvent, Pool, Session, Stored, Type, column, create_id, room::changes_elsewhere,
};
use chase_sets_ordering_offer_acceptance_runner::{
    AMOUNTS, CREATED, address,
    money::Cents,
    order::{self, Authenticity, Group, Ids, Reservation, Terms},
    plan::{Priced, sort_by_locale, trimmed},
    postgres::CARD_VARIANTS_SQL,
};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

const NOTHING: &str = "No checkout lines are currently fulfillable.";
const CHANGED: &str = "Fulfillment changed. Review the latest checkout preview before continuing.";
const SIGN_IN: &str =
    "Sign in is required to confirm checkout for listings with daily or customer purchase limits.";
const NO_CHECK: &str = "Authenticity check is no longer available for this order.";
pub const STALE: &str =
    "The authenticity check fee changed. Review the updated fee before continuing.";
pub const TOO_LARGE: &str = "This cart is too large to check out at once. Remove some items, check out, and then buy the rest.";

/// What a confirm says beside what a preview does.
struct Confirm {
    /// What the buyer has seen.
    revision: Option<String>,
    is_acknowledged: bool,
    is_guest: bool,
}

/// The orders of a checkout, before anything is claimed for them.
struct Orders {
    group: Group,
    /// Of each order of the group.
    ids: Vec<Ids>,
    terms: Terms,
    /// Units of each listing, in the order everyone claims them.
    units: Vec<(String, i32)>,
    /// What the first line of each listing calls it.
    titles: HashMap<String, String>,
    /// The lines that can be had, as they were asked for.
    wanted: Vec<Wanted>,
}

/// Orders that are being made.
struct Making {
    db: Pool,
    claim: Claim,
    holds: Vec<String>,
    orders: Orders,
    maker: Maker,
}

pub async fn confirm(
    from: &Sources,
    body: &Value,
    is_guest: bool,
    maker: &Maker,
) -> Result<Answer, Stop> {
    let asked = Asked::read(body, true)?;
    let revision = body
        .get("fulfillmentPreviewRevision")
        .and_then(Value::as_str);
    let confirm = Confirm {
        revision: revision.filter(|seen| !seen.is_empty()).map(str::to_owned),
        is_acknowledged: body.get("acknowledgedMaterialChanges") == Some(&Value::Bool(true)),
        is_guest,
    };
    let source = Source {
        kind: asked.source.into(),
        reference: asked.checkout.clone(),
        buyer: maker.account().into(),
    };
    // The first buyer to order with a checkout keeps it, so it has to be the one it was started for.
    let started_for = holds::buyer(&from.checkout, &source.reference).await?;
    if started_for.is_some_and(|buyer| buyer != source.buyer) {
        return Err(Stop::refused(claims::OF_ANOTHER));
    }
    let mut session = from.ordering.session().await?;
    let made = claims::earlier(&mut session, &source, maker).await?;
    drop(session);
    if let Some(made) = made {
        return Ok(told(made, &[], &[]));
    }
    if asked.lines.is_empty() {
        return Err(Stop::refused("Checkout must contain at least one line."));
    }
    let basis = Basis::read(from, asked, &source.buyer).await?;
    let (basis, orders) = basis.work(move |basis| confirm.orders(basis)).await?;
    let making = Making {
        db: from.ordering.clone(),
        claim: Claim {
            source,
            orders: orders.ids.iter().map(|ids| ids.order.clone()).collect(),
        },
        holds: basis.holds.into_iter().map(|hold| hold.id).collect(),
        orders,
        maker: maker.clone(),
    };
    // Apart from the request, so that a caller who leaves does not leave a claim behind. What it stores is not seen
    // by the request, which nobody else may answer from here on.
    changes_elsewhere();
    let made = tokio::spawn(making.run()).await;
    let made = made.map_err(|_| Failed("a confirm panicked".into()))?;
    made.map_err(|stop| match stop {
        Stop::TooLarge(_) => Stop::Answered(Answer::error(
            StatusCode::BAD_REQUEST,
            "cart_too_large",
            TOO_LARGE,
        )),
        stop => stop,
    })
}

impl Confirm {
    fn orders(&self, basis: &Basis) -> Result<Orders, Stop> {
        let Basis {
            asked,
            supply,
            postage,
            ..
        } = basis;
        let preview = basis.preview()?;
        let keys = preview["readyLineKeys"]
            .as_array()
            .ok_or_else(rows::unread)?;
        if keys.is_empty() {
            return Err(Stop::refused(NOTHING));
        }
        let has_changed = self
            .revision
            .as_ref()
            .is_some_and(|seen| preview["revision"] != **seen);
        if has_changed && !self.is_acknowledged {
            return Err(Stop::refused(CHANGED));
        }
        let lines = asked.lines.iter().enumerate();
        let lines = lines.filter(|(at, line)| keys.iter().any(|key| *key == line.key(*at)));
        let lines: Vec<(usize, &Line)> = lines.collect();
        let wanted = lines.iter().map(|(at, line)| Wanted::of(line, *at));
        let wanted = wanted.collect();
        let lines: Vec<&Line> = lines.into_iter().map(|(_, line)| line).collect();
        let ready = settled(supply, &lines)?;
        let plan = basis.plan(&ready)?;
        let units = plan.units();
        let is_limited = |(at, _): &(usize, i64)| supply.listings[*at].is_limited_by_account;
        if self.is_guest && units.iter().any(is_limited) {
            let code = "account_sign_in_required";
            let told = Answer::error(StatusCode::BAD_REQUEST, code, SIGN_IN);
            return Err(Stop::Answered(told));
        }
        let destination = address::normalize(asked.address.as_ref().unwrap_or(&Value::Null));
        let destination =
            destination.map_err(|missing| Stop::Refused(missing.says("Shipping destination")))?;
        basis.taxed(&plan)?;
        let authenticity = opted_in(basis, &plan)?;
        if plan.drafts.is_empty() {
            return Err(Stop::threw(super::NO_ORDERS));
        }
        check(basis, &plan, &ready)?;
        let units = units.into_iter().map(|(at, units)| {
            let units = i32::try_from(units).map_err(|_| rows::unread())?;
            Ok((supply.listings[at].id.clone(), units))
        });
        let mut units = units.collect::<Result<Vec<_>, Failed>>()?;
        sort_by_locale(&mut units, |(listing, _)| listing)?;
        let mut titles = HashMap::new();
        for sold in plan.drafts.iter().flat_map(|draft| &draft.lines) {
            let listing = supply.listings[sold.listing].id.clone();
            let title = || sold.title(supply, &ready).to_owned();
            titles.entry(listing).or_insert_with(title);
        }
        let buyer = &basis.buyer;
        let drafts = plan.drafts.iter().map(|draft| {
            let lines = draft.lines.iter();
            let lines = lines.map(|sold| sold.priced(supply, &ready, buyer, &destination));
            Ok(order::Draft {
                seller: supply.places[draft.place].seller.clone(),
                origin: supply.places[draft.place].origin.clone(),
                in_stock: true,
                lines: lines.collect::<Result<_, _>>()?,
            })
        });
        Ok(Orders {
            ids: plan.drafts.iter().map(ids).collect::<Result<_, _>>()?,
            group: Group {
                buyer: buyer.clone(),
                drafts: drafts.collect::<Result<_, Stop>>()?,
                destination,
            },
            terms: Terms {
                source_type: asked.source,
                source: asked.checkout.clone(),
                option: asked.option,
                authenticity,
                policy: postage.policy.clone(),
                rates: postage.rates.clone(),
                now: basis.now.clone(),
                card_variants: HashMap::new(),
            },
            units,
            titles,
            wanted,
        })
    }
}

/// `resolveAuthenticityCheckOptIn`
fn opted_in(basis: &Basis, plan: &Plan) -> Result<Option<Authenticity>, Stop> {
    let Some(seen) = &basis.asked.check else {
        return Ok(None);
    };
    let quote = basis.check(plan)?.filter(|quote| quote.is_eligible);
    let quote = quote.ok_or_else(|| Stop::refused(NO_CHECK))?;
    if quote.fingerprint() != *seen {
        let mut answer = Answer::error(StatusCode::CONFLICT, "authenticity_fee_quote_stale", STALE);
        answer.body["authenticity_check_offer"] = quote.told();
        return Err(Stop::Answered(answer));
    }
    Ok(Some(quote.kept()))
}

/// What `CreateOrder` refuses of an order that could be planned. The rest of it cannot be otherwise.
fn check(basis: &Basis, plan: &Plan, ready: &[Ready<'_>]) -> Result<(), Stop> {
    let supply = &basis.supply;
    for draft in &plan.drafts {
        let economics = &draft.quote.economics;
        let net = draft.lines.iter().map(|sold| sold.net(supply));
        let net = Cents::sum(net.collect::<Result<Vec<_>, _>>()?)?;
        if net.plus(economics.overage)? < economics.protection_allowance {
            return Err(Stop::refused(NOT_NOW));
        }
    }
    for draft in &plan.drafts {
        let refuse = |is_wrong: bool, says: &str| {
            if is_wrong {
                Err(Stop::refused(says))
            } else {
                Ok(())
            }
        };
        for sold in &draft.lines {
            let title = js::trim(sold.title(supply, ready));
            refuse(
                title.is_empty(),
                "Order lines must include an item title snapshot.",
            )?;
            let options = sold.options(supply, ready);
            let options = trimmed(&options).map_err(|_| rows::unread())?;
            let dimensions: HashSet<&str> =
                options.iter().map(|(dimension, _)| *dimension).collect();
            refuse(
                dimensions.len() < options.len(),
                "Selected options cannot include duplicate dimensions.",
            )?;
            let is_free = supply.listings[sold.listing].price == Cents::default();
            refuse(is_free, "Unit price must be greater than zero.")?;
        }
        refuse(
            supply.places[draft.place].seller == basis.buyer,
            "Buyer and seller accounts must be different for an order.",
        )?;
    }
    Ok(())
}

fn ids(draft: &Draft) -> Result<Ids, Stop> {
    let reservations = draft.reservations.iter().map(|one| {
        Ok(Reservation {
            id: create_id("rsv"),
            item: one.item.clone(),
            quantity: rows::whole(one.units).ok_or_else(rows::unread)?,
            hold: one.hold.clone(),
        })
    });
    Ok(Ids {
        order: create_id("ord"),
        lines: draft.lines.iter().map(|_| create_id("oli")).collect(),
        reservations: reservations.collect::<Result<_, Failed>>()?,
    })
}

impl Making {
    async fn run(mut self) -> Result<Answer, Stop> {
        let mut session = self.db.session().await?;
        if let Some(made) = claims::claim(&mut session, &self.claim).await? {
            return Ok(told(made, &[], &[]));
        }
        let stop = match self.make(&mut session).await {
            Ok(made) => return Ok(made),
            Err(stop) => stop,
        };
        // The connection may be what failed, so this takes another. What cannot be given back now is
        // given back by the next confirm.
        drop(session);
        Err(match self.give_up().await {
            Ok(()) => stop,
            Err(kept) => claims::still_claimed(kept, Some(stop)),
        })
    }

    async fn give_up(&self) -> Result<(), Stop> {
        let mut session = self.db.session().await?;
        claims::give_up(&mut session, &self.claim, None, &self.maker).await
    }

    /// `createOrdersFromPlan`
    async fn make(&mut self, session: &mut Session) -> Result<Answer, Stop> {
        let Self {
            claim,
            orders,
            maker,
            ..
        } = self;
        let holds: Vec<&str> = self.holds.iter().map(String::as_str).collect();
        claims::limits(session, claim, &orders.units, &holds).await?;
        orders.terms.card_variants = card_variants(session, &orders.group).await?;
        let units = order::units(&orders.group, &orders.ids)?;
        claims::units(session, claim, &units, &orders.titles).await?;
        let drafts = || orders.group.drafts.iter().zip(&orders.ids);
        // A seller's orders are taken together or not at all.
        let mut sellers: Vec<(&str, Vec<String>)> = Vec::new();
        for (draft, ids) in drafts() {
            let order = ids.order.clone();
            match sellers
                .iter_mut()
                .find(|(seller, _)| *seller == draft.seller)
            {
                Some((_, orders)) => orders.push(order),
                None => sellers.push((&draft.seller, vec![order])),
            }
        }
        let mut full = Vec::new();
        for (seller, orders) in &sellers {
            if !claims::capacity(session, claim, seller, orders, maker).await? {
                full.push(*seller);
            }
        }
        let made = drafts().filter(|(draft, _)| !full.contains(&&*draft.seller));
        let made = made.map(|(draft, ids)| {
            let [created, amounts] = order::events(&orders.group, draft, ids, &orders.terms)?;
            let event = |kind, payload| NewEvent {
                kind,
                payload,
                metadata: Value::Null,
            };
            Ok((
                ids.order.clone(),
                [event(CREATED, created), event(AMOUNTS, amounts)],
            ))
        });
        let made = made.collect::<Result<Vec<_>, Stop>>()?;
        if made.is_empty() {
            return Err(Stop::refused(NOTHING));
        }
        let held = drafts().filter(|(draft, _)| !full.contains(&&*draft.seller));
        let held = held.flat_map(|(draft, _)| &draft.lines);
        let held = held.map(|line: &Priced| Held {
            listing: &line.listing,
            product: &line.product,
            quantity: line.quantity,
        });
        let lines = ordered(&orders.wanted, held);
        let left_out = drafts().filter(|(draft, _)| full.contains(&&*draft.seller));
        let left_out = left_out.flat_map(|(draft, _)| &draft.lines);
        let listings = left_out.map(|line| line.described["listingId"].as_str().map(str::to_owned));
        let left_out: Option<Vec<String>> = listings.collect();
        let left_out = left_out.ok_or_else(rows::unread)?;
        let stored = claims::store(session, claim, &made, &lines, &left_out, maker).await?;
        let made = Made {
            orders: made.into_iter().map(|(order, _)| order).collect(),
            lines: Some(lines),
        };
        Ok(told(made, &full, &stored))
    }
}

/// `getCardVariants`
async fn card_variants(
    session: &mut Session,
    group: &Group,
) -> Result<HashMap<String, String>, Stop> {
    let lines = group.drafts.iter().flat_map(|draft| &draft.lines);
    let catalog = lines.filter_map(|line: &Priced| line.described["catalogItemId"].as_str());
    let catalog: Vec<&str> = catalog.collect();
    let rows = session
        .query(CARD_VARIANTS_SQL, &[(&catalog, Type::TEXT_ARRAY)])
        .await?;
    let known = rows
        .iter()
        .map(|row| Ok((column(row, 0)?, column(row, 1)?)));
    known.collect()
}

/// `stored` is empty for orders that were there before.
fn told(made: Made, full: &[&str], stored: &[Stored]) -> Answer {
    let mut told = super::told(made);
    told["rejectedSellerAccountIds"] = json!(full);
    if let Some(latest) = stored.iter().map(|event| event.position).max() {
        let latest = latest.to_string();
        let events: Vec<&str> = stored.iter().map(|event| &*event.id).collect();
        told["commitPosition"] = json!(latest);
        told["commitEventIds"] = json!(events);
        told["commitPositions"] = json!([{
            "sourceContextName": crate::NAME,
            "maxGlobalPosition": latest,
            "eventIds": events,
        }]);
    }
    told["status"] = "created".into();
    Answer::new(StatusCode::CREATED, told)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::checkout::{holds::Hold, preview::tests::basis};

    fn address() -> Value {
        json!({
            "name": " Buyer ", "line1": "2 Main", "city": "Reno", "state": "nv",
            "postalCode": "89501",
        })
    }

    fn line(listing: &str, product: &str, quantity: i64) -> Value {
        json!({
            "listingId": listing, "productId": product, "quantity": quantity, "itemTitle": "Asked",
        })
    }

    const FRESH: Confirm = Confirm {
        revision: None,
        is_acknowledged: false,
        is_guest: false,
    };

    fn worked(confirm: &Confirm, asked: &Value, listings: &[Value]) -> Result<Orders, Stop> {
        let mut asked = asked.clone();
        if asked.get("shippingAddress").is_none() {
            asked["shippingAddress"] = address();
        }
        let hold = Hold {
            id: "h_1".into(),
            seller: "acc_0".into(),
            item: "itm_0".into(),
            quantity: 2.0,
        };
        confirm.orders(&basis(&asked, listings, vec![hold]))
    }

    fn refused(confirm: &Confirm, asked: &Value, listings: &[Value]) -> String {
        match worked(confirm, asked, listings) {
            Err(Stop::Refused(says) | Stop::Threw(says)) => says,
            Err(stop) => panic!("{stop:?}"),
            Ok(_) => panic!("orders"),
        }
    }

    #[test]
    fn a_checkout_becomes_an_order_of_each_seller() {
        let lines = json!([line("lst_1", "q", 1), line("lst_0", "p", 2)]);
        let other = json!({ "product_id": "q", "seller_account_id": "acc_a" });
        let orders = worked(&FRESH, &json!({ "lines": lines }), &[json!({}), other]).unwrap();
        let drafts = &orders.group.drafts;
        assert_eq!([&*drafts[0].seller, &*drafts[1].seller], ["acc_0", "acc_a"]);
        assert_eq!(orders.group.destination["name"], "Buyer");
        assert_eq!(
            orders.units,
            [("lst_0".to_owned(), 2), ("lst_1".to_owned(), 1)]
        );
        let [first, second] = &orders.ids[..] else {
            panic!("two orders");
        };
        assert!(first.order.starts_with("ord_") && first.order != second.order);
        assert!(first.lines[0].starts_with("oli_"));
        let reserved = &first.reservations[0];
        assert!(reserved.id.starts_with("rsv_"));
        assert_eq!(
            (reserved.quantity, reserved.hold.as_deref()),
            (2, Some("h_1"))
        );
        assert_eq!(second.reservations[0].hold, None);
        let events = order::events(&orders.group, &drafts[0], first, &orders.terms).unwrap();
        assert_eq!(events[0]["sourceReferenceId"], "chk_1");
        assert_eq!(events[0]["sourceType"], "buy-now");
        assert_eq!(events[0]["totalAmount"], "20.69");
        assert_eq!(events[0]["authenticityPlanSnapshot"], Value::Null);
    }

    #[test]
    fn a_buyer_confirms_what_they_have_seen() {
        let asked = json!({ "lines": [line("lst_0", "p", 1), line("lst_9", "p", 1)] });
        let listings = [json!({})];
        let mut full = asked.clone();
        full["shippingAddress"] = address();
        let same = basis(&full, &listings, Vec::new()).preview().unwrap();
        let seen = |revision: &Value, is_acknowledged| Confirm {
            revision: revision.as_str().map(str::to_owned),
            is_acknowledged,
            is_guest: false,
        };
        assert!(worked(&seen(&same["revision"], false), &asked, &listings).is_ok());
        assert_eq!(
            refused(&seen(&json!("other"), false), &asked, &listings),
            CHANGED
        );
        assert!(worked(&seen(&json!("other"), true), &asked, &listings).is_ok());
    }

    #[test]
    fn what_cannot_be_ordered_says_why() {
        let of = |lines: Value| json!({ "lines": lines });
        let one = || of(json!([line("lst_0", "p", 1)]));
        let says = |listing: Value| refused(&FRESH, &one(), &[listing]);
        assert_eq!(refused(&FRESH, &one(), &[]), NOTHING);
        // An open line is known by its place among those that can be sold, which may be of no line.
        let open = json!({ "productId": "p", "quantity": 1 });
        let gone = line("lst_9", "p", 1);
        let no_orders = "Order source claim must contain at least one valid order id.";
        let failed = worked(&FRESH, &of(json!([gone, open])), &[json!({})]).err();
        assert_eq!(failed, Some(Stop::threw(no_orders)));
        assert_eq!(
            says(json!({ "seller_account_id": "acc_b" })),
            "Buyer and seller accounts must be different for an order."
        );
        let taken = json!({
            "price_amount": "200.00", "marketplace_sales_fee_unit_amount": "200.00",
        });
        assert_eq!(says(taken), NOT_NOW);
        // As if it were not there.
        assert_eq!(says(json!({ "ship_from_address": {} })), NOTHING);
        let twice = json!([
            { "dimensionId": "d", "optionId": "1" },
            { "dimensionId": " d ", "optionId": "2" },
        ]);
        assert_eq!(
            says(json!({ "selected_options": twice })),
            "Selected options cannot include duplicate dimensions."
        );
        assert_eq!(
            says(json!({ "item_title": " " })),
            "Order lines must include an item title snapshot."
        );
        let mut nowhere = one();
        nowhere["shippingAddress"] = json!({});
        assert_eq!(
            refused(&FRESH, &nowhere, &[json!({})]),
            "Shipping destination name is required."
        );
        let guest = Confirm {
            is_guest: true,
            ..FRESH
        };
        let limited = json!({ "max_units_per_day": 3 });
        let Err(Stop::Answered(told)) = worked(&guest, &one(), &[limited]) else {
            panic!("a guest with a limited listing");
        };
        assert_eq!(told.status, StatusCode::BAD_REQUEST);
        assert_eq!(told.body["error"]["code"], "account_sign_in_required");
        assert_eq!(told.body["error"]["message"], SIGN_IN);
        let per_order = json!({ "max_units_per_order": 3 });
        assert!(worked(&guest, &one(), &[per_order]).is_ok());
    }

    #[test]
    fn a_check_costs_what_the_buyer_saw() {
        let with = |quote: &str| {
            json!({
                "lines": [line("lst_0", "p", 1)],
                "authenticityCheckOptIn": { "selected": true, "quoteFingerprint": quote },
            })
        };
        let dear = json!({ "price_amount": "100.00" });
        let quote = "authenticity-check-fee-v1|eligible|100.00|100.00|any|10.00";
        let orders = worked(&FRESH, &with(quote), std::slice::from_ref(&dear)).unwrap();
        let check = orders.terms.authenticity.unwrap();
        assert_eq!(check.fee.to_string(), "10.00");
        let Err(Stop::Answered(stale)) = worked(&FRESH, &with("old"), &[dear]) else {
            panic!("a stale quote");
        };
        assert_eq!(stale.status, StatusCode::CONFLICT);
        assert_eq!(stale.body["error"]["code"], "authenticity_fee_quote_stale");
        assert_eq!(
            stale.body["authenticity_check_offer"]["quote_fingerprint"],
            quote
        );
        assert_eq!(refused(&FRESH, &with(quote), &[json!({})]), NO_CHECK);
    }

    #[test]
    fn an_answer_names_what_was_stored() {
        let stored = |id: &str, position| Stored {
            id: id.into(),
            version: 1,
            position,
            kind: String::new(),
            payload: Value::Null,
            metadata: Value::Null,
            performed_by_user_id: String::new(),
            for_account_id: String::new(),
        };
        let made = |lines| Made {
            orders: vec!["ord_1".into()],
            lines,
        };
        let told_ = told(
            made(Some(json!([{ "lineKey": "cli_1", "quantity": 2 }]))),
            &["acc_1"],
            &[stored("evt_1", 7), stored("evt_2", 9)],
        );
        assert_eq!(told_.status, StatusCode::CREATED);
        assert_eq!(
            told_.body.to_string(),
            r#"{"orderIds":["ord_1"],"orderedLines":[{"lineKey":"cli_1","quantity":2}],"rejectedSellerAccountIds":["acc_1"],"commitPosition":"9","commitEventIds":["evt_1","evt_2"],"commitPositions":[{"sourceContextName":"ordering","maxGlobalPosition":"9","eventIds":["evt_1","evt_2"]}],"status":"created"}"#
        );
        let before = told(made(None), &[], &[]);
        assert_eq!(
            before.body.to_string(),
            r#"{"orderIds":["ord_1"],"rejectedSellerAccountIds":[],"status":"created"}"#
        );
    }
}
