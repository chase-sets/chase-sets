//! The seller's command center: the heading, what the last action did, the shipments with a
//! problem, what the sales-channel orders need, then each other bucket with shipments in it, in the
//! API's order, or that nothing needs the seller.
//! Each shipment is a card named by what is in it, with its status, buyer, the day it was
//! paid, its reference and any exception, its one next action, the others under More actions, and
//! Open shipment. Only the first thing to do on the page is a filled button (`Lead`).
//!
//! Every action is a form, so the page works without a script; the script remembers each form's
//! attempt before it is sent, and asks the page about a record it does not settle (`restoreAny`).
//! The cards are a column on a phone; from 64rem a shipment is one row across the page. Every
//! control is at least 2.75rem tall.
use corten::prelude::*;
use platform::{
    buttons::{ghost, outline, primary},
    callout::Callout,
    glyphs,
    heading::{Eyebrow, HeadRow, HeadStack, PageTitle, PartTitle, SubTitle},
    theme::gap_1,
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        button::Button,
        empty_state::EmptyState,
        icon::Icon,
        stack::{Gap, StackStart},
    },
};

use super::{
    batch_documents_page::ShipPackagesId,
    packing_page::{behind, handlers, status_label},
    postage_page::orders,
    shipment_page::held,
};
use crate::{
    api::{CommandCenter, CommandCenterBucket, CommandCenterItem, ShipmentAction},
    app::{FULFILLMENT_MANAGE, url},
    auth::Viewer,
    clock::Clock,
    command_center::{ActionInput, CenterScreen, Place},
    packing::Outcome,
    postage::{Unfinished, Work},
    printing,
    text::{Pilot, ShipmentsMsg, pilot},
};

/// The word an action is posted as (`ShipmentActionName`).
pub(super) fn action_value(action: ShipmentAction) -> &'static str {
    match action {
        ShipmentAction::StartPacking => "start-packing",
        ShipmentAction::CompletePacking => "complete-packing",
        ShipmentAction::BuyLabel => "buy-label",
        ShipmentAction::VoidLabel => "void-label",
        ShipmentAction::CancelShipment => "cancel-shipment",
        ShipmentAction::Dispatch => "dispatch",
        ShipmentAction::RecordDelivery => "record-delivery",
        ShipmentAction::Return => "return",
        ShipmentAction::RaiseException => "raise-exception",
        ShipmentAction::Other => "",
    }
}

/// An action's words (`actionLabel`); one the pilot does not know has none and is not drawn.
pub(super) fn action_label(t: ShipmentsMsg, action: ShipmentAction) -> Option<&'static str> {
    Some(match action {
        ShipmentAction::StartPacking => t.center_action_start_packing(),
        ShipmentAction::CompletePacking => t.center_action_complete_packing(),
        ShipmentAction::BuyLabel => t.center_action_buy_label(),
        ShipmentAction::VoidLabel => t.center_action_void_label(),
        ShipmentAction::CancelShipment => t.center_action_cancel_shipment(),
        ShipmentAction::Dispatch => t.center_action_dispatch(),
        ShipmentAction::RecordDelivery => t.center_action_record_delivery(),
        ShipmentAction::Return => t.center_action_return(),
        ShipmentAction::RaiseException => t.center_action_raise_exception(),
        ShipmentAction::Other => return None,
    })
}

/// The bucket of shipments with a problem.
const PROBLEMS: &str = "exceptions";

/// The buckets with shipments in them: the one with problems (`urgent`), or the rest.
fn waiting(center: &CommandCenter, urgent: bool) -> impl Iterator<Item = &CommandCenterBucket> {
    center.buckets.iter().filter(move |bucket| bucket.count > 0 && (bucket.id == PROBLEMS) == urgent)
}

/// Where the page's one filled button is: the first thing to do, in the order the page draws them. A
/// problem that offers no action is read, not pressed, so the next thing leads.
#[derive(Clone, Copy, PartialEq)]
enum Lead<'a> {
    Shipment(&'a str),
    Channel,
    Nothing,
}

impl<'a> Lead<'a> {
    fn of(t: ShipmentsMsg, center: Option<&'a CommandCenter>, work: Option<&Work>) -> Self {
        let first = |urgent| {
            center
                .into_iter()
                .flat_map(move |center| waiting(center, urgent))
                .flat_map(|bucket| &bucket.items)
                .find(|item| item.plan.primary.is_some_and(|action| action_label(t, action).is_some()))
                .map(|item| Self::Shipment(&item.shipment_id))
        };
        let channel = work.filter(|work| !work.unfinished.is_empty() || work.ready_count > 0).map(|_| Self::Channel);
        first(true).or(channel).or_else(|| first(false)).unwrap_or(Self::Nothing)
    }
}

/// The page's one filled button, or the outline the same action has anywhere else.
fn step(leads: bool) -> Button {
    if leads { primary() } else { outline() }
}

/// A bucket's words (`bucketTitle`); one the pilot does not know is named as the API names it.
fn bucket_title(t: ShipmentsMsg, id: &str) -> &str {
    match id {
        PROBLEMS => t.center_bucket_exceptions(),
        "ready-to-dispatch" => t.center_bucket_ready_to_dispatch(),
        "needs-label" => t.center_bucket_needs_label(),
        "needs-packing" => t.center_bucket_needs_packing(),
        other => other,
    }
}

/// A status's badge tone on the command center (`statusTone`).
fn status_tone(status: &str) -> BadgeTone {
    match status {
        "exception" => BadgeTone::Warning,
        "label-attached" => BadgeTone::Primary,
        "awaiting-label" => BadgeTone::Info,
        _ => BadgeTone::Neutral,
    }
}

/// The exception types a seller may raise, in the order the select offers them.
pub(super) fn exception_types(t: ShipmentsMsg) -> [(&'static str, &'static str); 5] {
    [
        ("carrier-delay", t.center_exception_carrier_delay()),
        ("damaged-package", t.center_exception_damaged()),
        ("lost-in-transit", t.center_exception_lost()),
        ("return-to-sender", t.center_exception_return_to_sender()),
        ("other", t.center_exception_other()),
    ]
}

/// An exception type's words, or the type as the API names it.
pub(super) fn exception_label(t: ShipmentsMsg, kind: &str) -> String {
    exception_types(t).iter().find(|(value, _)| *value == kind).map_or_else(|| kind.to_owned(), |(_, label)| (*label).to_owned())
}

/// The card's title: its first item with its printing and how many more lines it has, as a sale's card has it, or its
/// reference when the API names no item.
fn item_title(t: ShipmentsMsg, p: Pilot, item: &CommandCenterItem) -> String {
    let with_printing = |first: &str| printing::named(first, item.first_item_card_variant.as_deref());
    match (named(item), item.line_count) {
        (None, _) => t.center_shipment(&item.display_reference).to_string(),
        (Some(first), 0 | 1) => with_printing(first),
        (Some(first), lines) => format!("{} {}", with_printing(first), p.shipment_more_items(p.number(lines - 1))),
    }
}

/// The title of its first line, when the API has one.
fn named(item: &CommandCenterItem) -> Option<&str> {
    item.first_item_title.as_deref().map(str::trim).filter(|title| !title.is_empty())
}

/// The quiet line under it: the day its order was paid, and its reference unless that is the title.
fn item_caption(t: ShipmentsMsg, p: Pilot, clock: Clock, item: &CommandCenterItem) -> String {
    let paid = clock.known_day(&item.observed_at).map(|day| p.shipment_paid_on(&day).to_string());
    let reference = named(item).map(|_| t.center_shipment(&item.display_reference).to_string());
    paid.into_iter().chain(reference).collect::<Vec<_>>().join(" \u{b7} ")
}

/// The command center, or while it is catching up with an
/// action, the page that says so.
#[component(css)]
pub fn CommandCenterPage<'a>(
    t: ShipmentsMsg,
    p: Pilot,
    clock: Clock,
    viewer: &'a Viewer,
    screen: &'a CenterScreen,
) -> impl Render {
    let writes = screen.outcome.writes();
    let work = screen.channel.as_ref().filter(|work| work.any());
    // Ready orders carry these two themselves, where the seller is told about them.
    let links = work.is_none_or(|work| work.ready_count == 0);
    let lead = Lead::of(t, screen.center.as_ref(), work);
    html! {
        <div class={Page}>
            <header class={HeadRow {}}>
                <div class={HeadStack {}}>
                    <p class={Eyebrow {}}>{t.center_eyebrow()}</p>
                    <h1 class={PageTitle {}}>{t.center_title()}</h1>
                    <p class={Muted}>{t.center_description()}</p>
                </div>
                if links {
                    <div class={Actions}>
                        <a class={outline()} href={url::PickList}>{p.picks_title()}</a>
                        <a class={outline()} href={url::Postage{batch:None}}>{p.postage_title()}</a>
                    </div>
                }
            </header>
            <CenterStatus t={t} p={p} viewer={viewer} screen={screen} />
            if screen.center.is_none() {
                let (title, description) = behind(t, p, &screen.outcome, screen.late);
                <div class={Callout::INFO} role="status">
                    <p class={Strong}>{title}</p>
                    <p class={Muted}>{description}</p>
                    if screen.late {
                        let place = Place {
                            check: Some(screen.outcome.settles().to_owned()),
                            shipment: Some(screen.shipment.clone()),
                            ..Place::default()
                        };
                        <p class={Actions}>
                            <a class={outline()} href={url::SaleShipments { place }}>{p.packing_refresh()}</a>
                        </p>
                    }
                </div>
            }
            if screen.channel.is_none() {
                <div class={Callout::WARNING} role="status">
                    <p class={Strong}>{p.channel_work_unknown()}</p>
                    <p class={Muted}>{p.channel_work_unknown_next()}</p>
                </div>
            }
            // The page says the most urgent come first, so a shipment with a problem is above the channel orders.
            if let Some(center) = &screen.center {
                for bucket in waiting(center, true) {
                    <Bucket t={t} p={p} clock={clock} viewer={viewer} bucket={bucket} writes={writes} lead={lead} />
                }
            }
            if let Some(work) = work {
                <ChannelWork p={p} work={work} manages={viewer.actor.can(FULFILLMENT_MANAGE)} leads={lead == Lead::Channel} />
            }
            match &screen.center {
                None => {}
                Some(center) if center.total_needing_attention == 0 => {
                    // Only when the channel orders are known to need nothing either.
                    if screen.channel.is_some() && work.is_none() {
                        <EmptyState title={t.center_empty_title()}>
                            <p>{t.center_empty_description()}</p>
                        </EmptyState>
                    }
                }
                Some(center) => {
                    for bucket in waiting(center, false) {
                        <Bucket t={t} p={p} clock={clock} viewer={viewer} bucket={bucket} writes={writes} lead={lead} />
                    }
                }
            }
        </div>
    }
}

/// What the sales-channel orders need, in the order a seller finishes a day: bought packages to mark
/// shipped, batches with labels still to buy or check, orders ready to ship, then those to fix.
#[component(css = CommandCenterPage)]
fn ChannelWork<'a>(p: Pilot, work: &'a Work, manages: bool, leads: bool) -> impl Render {
    let (to_ship, to_buy): (Vec<&Unfinished>, Vec<&Unfinished>) =
        work.unfinished.iter().partition(|batch| batch.to_ship_count > 0);
    let batches = to_ship.into_iter().chain(to_buy).enumerate();
    html! {
        <section class={Bucket} aria-labelledby="channel-orders">
            <h2 id="channel-orders" class={PartTitle {}}>{p.channel_work_title()}</h2>
            <ul class={Cards}>
                for (at, batch) in batches { <BatchCard p={p} batch={batch} manages={manages} leads={leads && at == 0} /> }
                if work.ready_count > 0 {
                    <li class={Card}>
                        <p class={SubTitle {}}>{p.channel_work_ready(work.ready_count)}</p>
                        <p class={Muted}>{p.channel_work_units(work.ready_quantity)}</p>
                        <div class={Actions}>
                            <a class={step(leads && work.unfinished.is_empty())} href={url::PickList}>{p.channel_work_pick()}</a>
                            if manages {
                                <a class={outline()} href={url::Postage{batch:None}}>{p.postage_title()}</a>
                            }
                        </div>
                    </li>
                }
                if work.blocked_count > 0 {
                    <li class={Card}>
                        <p class={SubTitle {}}>{p.channel_work_blocked(work.blocked_count)}</p>
                        <p class={Muted}>{p.channel_work_blocked_next()}</p>
                        <div class={Actions}>
                            <a class={outline()} href={url::PickList}>{p.channel_work_fix()}</a>
                        </div>
                    </li>
                }
                if work.needs_owner {
                    <li class={Card}><p class={SubTitle {}}>{p.picks_needs_owner()}</p></li>
                }
            </ul>
        </section>
    }
}

/// A label batch to finish: its orders, how far it got, and its next step.
#[component(css = CommandCenterPage)]
fn BatchCard<'a>(p: Pilot, batch: &'a Unfinished, manages: bool, leads: bool) -> impl Render {
    let ship = manages && batch.to_ship_count > 0;
    html! {
        <li class={Card}>
            <p class={SubTitle {}}>{orders(p, &batch.orders)}</p>
            <p class={Muted}>
                {p.channel_work_bought(pilot::ChannelWorkBought{bought:batch.bought_count,total:batch.package_count})}
            </p>
            if batch.checking_count > 0 {
                <p class={Muted}>{p.postage_checking_count(batch.checking_count)}</p>
            }
            <div class={Actions}>
                if ship {
                    <a
                        class={step(leads)}
                        href={url::PostageDocuments{batch:Some(&batch.attempt),format:None}.at(ShipPackagesId)}
                    >
                        {p.postage_to_ship(batch.to_ship_count)}
                    </a>
                    <a class={ghost()} href={url::Postage{batch:Some(&batch.attempt)}}>{p.postage_open_batch()}</a>
                } else {
                    <a class={step(leads)} href={url::Postage{batch:Some(&batch.attempt)}}>{p.postage_open_batch()}</a>
                }
            </div>
        </li>
    }
}

#[component(css = CommandCenterPage)]
fn Bucket<'a>(
    t: ShipmentsMsg,
    p: Pilot,
    clock: Clock,
    viewer: &'a Viewer,
    bucket: &'a CommandCenterBucket,
    writes: bool,
    lead: Lead<'a>,
) -> impl Render {
    let heading = format!("bucket-{}", bucket.id);
    let title = t
        .center_bucket_with_count(crate::text::shipments_msg::CenterBucketWithCount {
            bucket: bucket_title(t, &bucket.id),
            count: bucket.count,
        })
        .to_string();
    html! {
        <section class={Bucket} aria-labelledby={&heading}>
            <div class={(StackStart { gap: Gap::App }, gap_1())}>
                <h2 id={&heading} class={PartTitle {}}>{&title}</h2>
                // The API puts the gravest problem first, so only the other buckets are by age alone.
                if bucket.id != PROBLEMS && bucket.items.len() > 1 { <p class={Muted}>{p.shipment_oldest_first()}</p> }
            </div>
            <ul class={Shipments}>
                for item in &bucket.items {
                    <ItemCard
                        t={t}
                        p={p}
                        clock={clock}
                        viewer={viewer}
                        item={item}
                        writes={writes}
                        leads={lead == Lead::Shipment(&item.shipment_id)}
                    />
                }
            </ul>
        </section>
    }
}

/// What a shipment's row is about, for the links that say the same on every row.
#[derive(Id)]
struct ShipmentTitleId<'a>(&'a str);

/// A shipment's card (`CommandCenterItemCard`).
#[component(css = CommandCenterPage)]
fn ItemCard<'a>(
    t: ShipmentsMsg,
    p: Pilot,
    clock: Clock,
    viewer: &'a Viewer,
    item: &'a CommandCenterItem,
    writes: bool,
    leads: bool,
) -> impl Render {
    let id = item.shipment_id.as_str();
    let buyer = item.buyer_display_name.as_deref().filter(|b| !b.is_empty()).unwrap_or(t.center_buyer_unknown());
    let open = url::SaleShipment { id, place: Default::default() }.href();
    let caption = item_caption(t, p, clock, item);
    let tracking = item.tracking_identifier.as_deref().filter(|tracking| !tracking.is_empty());
    let disclosed: Vec<(ShipmentAction, &str)> =
        item.plan.disclosed.iter().filter_map(|a| action_label(t, *a).map(|label| (*a, label))).collect();
    // With a next action left, the order was cancelled and the shipment only needs closing.
    let held = held(p, item.payment_hold.as_deref()).filter(|_| item.plan.primary.is_none());
    html! {
        <li class={Card}>
            <div class={(StackStart { gap: Gap::App }, gap_1())}>
                <h3 id={ShipmentTitleId(id)} class={SubTitle {}}>{item_title(t, p, item)}</h3>
                <span class={Badge { tone: status_tone(&item.status), emphasis: BadgeEmphasis::Soft }}>
                    {status_label(t, &item.status)}
                </span>
            </div>
            <div>
                <p class={Muted}>{buyer}{" · "}{p.shipment_items(item.total_quantity)}</p>
                if !caption.is_empty() { <p class={Muted}>{&caption}</p> }
                if let Some(tracking) = tracking { <p class={Muted}>{t.center_tracking_title(tracking)}</p> }
            </div>
            if let Some(kind) = item.current_exception_type.as_deref() {
                <div class={(Callout::WARNING, Trouble)} role="note">
                    <p class={Strong}>{exception_label(t, kind)}</p>
                    <p class={Muted}>{item.current_exception_notes.as_deref().unwrap_or(t.center_exception_no_notes())}</p>
                </div>
            }
            if let Some((title, text)) = held {
                <div class={(Callout::WARNING, Trouble)} role="note">
                    <p class={Strong}>{title}</p>
                    <p class={Muted}>{text}</p>
                </div>
            }
            <div class={CardActions}>
                <Primary t={t} p={p} viewer={viewer} item={item} writes={writes} leads={leads} />
                if !disclosed.is_empty() {
                    <details class={More}>
                        <summary class={ghost()} aria-describedby={ShipmentTitleId(id)}>
                            {t.center_more_actions()}
                            <Icon glyph={glyphs::CHEVRON_DOWN} />
                        </summary>
                        <div class={MoreActions}>
                            for (action, label) in disclosed {
                                <Disclosed t={t} p={p} viewer={viewer} id={id} action={action} label={label} writes={writes} />
                            }
                        </div>
                    </details>
                }
                <a class={ghost()} href={&open} aria-describedby={ShipmentTitleId(id)}>{t.center_open_shipment()}</a>
            </div>
        </li>
    }
}

/// The one next action (`PrimaryAction`): packing's open the packing page, which keeps its
/// checklist; any other is a form.
#[component(css = CommandCenterPage)]
fn Primary<'a>(
    t: ShipmentsMsg,
    p: Pilot,
    viewer: &'a Viewer,
    item: &'a CommandCenterItem,
    writes: bool,
    leads: bool,
) -> impl Render {
    let id = item.shipment_id.as_str();
    let next = item.plan.primary.and_then(|a| action_label(t, a).map(|label| (a, label)));
    let packing = url::Packing { id, place: Default::default() }.href();
    let f = ActionInput::FIELDS;
    html! {
        match next {
            Some((ShipmentAction::StartPacking | ShipmentAction::CompletePacking, label)) => {
                <a class={step(leads)} href={&packing}>{label}</a>
            }
            Some((action, label)) => {
                <ActionForm p={p} viewer={viewer} id={id} writes={writes}>
                    <button type="submit" class={step(leads)} name={f.intent} value={action_value(action)}>{label}</button>
                </ActionForm>
            }
            None => {}
        }
    }
}

/// An action under More actions (`DisclosedAction`): Raise exception with its type and notes,
/// any other a button.
#[component(css = CommandCenterPage)]
fn Disclosed<'a>(
    t: ShipmentsMsg,
    p: Pilot,
    viewer: &'a Viewer,
    id: &'a str,
    action: ShipmentAction,
    label: &'a str,
    writes: bool,
) -> impl Render {
    let f = ActionInput::FIELDS;
    let kind = format!("exception-type-{id}");
    let notes = format!("exception-notes-{id}");
    html! {
        <ActionForm p={p} viewer={viewer} id={id} writes={writes}>
            if action == ShipmentAction::RaiseException {
                <label class={Label} for={&kind}>{t.center_exception_type()}</label>
                <select id={&kind} name={f.exception_type}>
                    for (value, words) in exception_types(t) {
                        <option value={value} selected={value == "carrier-delay"}>{words}</option>
                    }
                </select>
                <label class={Label} for={&notes}>{t.center_exception_notes()}</label>
                <textarea id={&notes} name={f.notes} rows="2"></textarea>
            }
            <button type="submit" class={outline()} name={f.intent} value={action_value(action)}>{label}</button>
        </ActionForm>
    }
}

/// An action's form: the attempt (`SubmitKey`) the script remembers before it is sent, and the
/// shipment; off while an action is uncertain.
#[component(css = CommandCenterPage)]
fn ActionForm<'a, C: Render>(p: Pilot, viewer: &'a Viewer, id: &'a str, writes: bool, children: C) -> impl Render {
    let unavailable = refs();
    let account = viewer.actor.account_id.as_str();
    let f = ActionInput::FIELDS;
    let action = url::SaleShipments::default().href();
    html! {
        <form class={Write} method="post" action={&action} on:submit={handlers::remember(event, account, id, unavailable)}>
            {SubmitKey::field(f.attempt)}
            <input type="hidden" name={f.shipment} value={id}>
            <p ref={unavailable} class={Unavailable} role="alert" tabindex="-1" hidden>{p.packing_storage_unavailable()}</p>
            <fieldset class={Controls} disabled={!writes}>{children}</fieldset>
        </form>
    }
}

/// What the last action did, and the browser's records of actions it could not confirm: the page
/// asks the API about one it does not settle, and while the API cannot say, the seller may check
/// again or forget it (with the script).
#[component(css = CommandCenterPage)]
fn CenterStatus<'a>(t: ShipmentsMsg, p: Pilot, viewer: &'a Viewer, screen: &'a CenterScreen) -> impl Render {
    let (check_form, check_attempt, check_shipment) = refs();
    let account = viewer.actor.account_id.as_str();
    let shipment = screen.shipment.as_str();
    let page = url::SaleShipments::default().href();
    let again = match &screen.outcome {
        Outcome::Uncertain(attempt) => url::SaleShipments {
            place: Place { check: Some(attempt.clone()), shipment: Some(shipment.to_owned()), ..Place::default() },
        }
        .href(),
        _ => String::new(),
    };
    let f = Place::FIELDS;
    let check = handlers::CheckAny { form: check_form, attempt: check_attempt, shipment: check_shipment };
    html! {
        <div
            class={Status}
            on:connect={handlers::restoreAny(check, account, shipment, screen.outcome.settles(), screen.outcome.unsettled())}
        >
            match &screen.outcome {
                Outcome::Refused { message, .. } => {
                    <div class={Callout::DANGER} role="alert" tabindex="-1" autofocus>
                        <p class={Strong}>{t.center_action_failed()}</p>
                        <p class={Muted}>{if message.is_empty() { p.packing_not_applied() } else { message.as_str() }}</p>
                    </div>
                }
                Outcome::Uncertain(attempt) => {
                    <div class={Callout::WARNING} role="alert" tabindex="-1" autofocus>
                        <p class={Strong}>{p.packing_center_unconfirmed_title()}</p>
                        <p class={Muted}>{p.packing_center_unconfirmed()}</p>
                        <p class={Actions}>
                            <a class={outline()} href={&again}>{p.packing_check()}</a>
                            <button
                                type="button"
                                class={outline()}
                                hidden
                                on:connect={handlers::reveal(target)}
                                on:click={handlers::discard(account, shipment, attempt.as_str(), p.packing_discard_confirmation(), &page)}
                            >
                                {p.packing_discard()}
                            </button>
                        </p>
                    </div>
                }
                Outcome::Applied(_) if screen.center.is_some() => {
                    <p class={Callout::SUCCESS} role="status">{p.packing_center_applied()}</p>
                }
                _ => {}
            }
            <form ref={check_form} method="get" action={&page} hidden>
                <input type="hidden" ref={check_attempt} name={f.check} value="">
                <input type="hidden" ref={check_shipment} name={f.shipment} value="">
            </form>
        </div>
    }
}

#[cfg(test)]
mod tests {
    use corten::i18n::Messages as _;

    use super::{item_caption, item_title};
    use crate::{
        api::CommandCenterItem,
        clock::Clock,
        text::{Pilot, ShipmentsMsg},
    };

    #[test]
    fn a_shipment_is_named_by_its_first_item_and_by_its_reference_only_without_one() {
        let (t, p) = (ShipmentsMsg::for_locale("en"), Pilot::for_locale("en"));
        let clock = Clock::written_in(None);
        let item = |first: Option<&str>, line_count: u64, observed_at: &str| CommandCenterItem {
            display_reference: "SHP-1".to_owned(),
            first_item_title: first.map(str::to_owned),
            line_count,
            observed_at: observed_at.to_owned(),
            ..CommandCenterItem::default()
        };
        let paid = "2026-11-02T10:00:00.000Z";
        let shown = |item: &CommandCenterItem| (item_title(t, p, item), item_caption(t, p, clock, item));
        let words = |title: &str, caption: &str| (title.to_owned(), caption.to_owned());
        assert_eq!(shown(&item(Some("Pikachu"), 1, paid)), words("Pikachu", "Paid Nov 2, 2026 · Shipment SHP-1"));
        assert_eq!(shown(&item(Some("Pikachu"), 3, paid)).0, "Pikachu +2 more");
        let foil = |line_count: u64| CommandCenterItem {
            first_item_card_variant: Some("Reverse Holofoil".to_owned()),
            ..item(Some("Pikachu"), line_count, paid)
        };
        assert_eq!(shown(&foil(1)).0, "Pikachu, Reverse Holofoil");
        assert_eq!(shown(&foil(3)).0, "Pikachu, Reverse Holofoil +2 more");
        assert_eq!(shown(&item(None, 0, paid)), words("Shipment SHP-1", "Paid Nov 2, 2026"));
        assert_eq!(shown(&item(Some(" "), 1, "")), words("Shipment SHP-1", ""));
        // The day it is where the seller is.
        let evening = item(Some("Pikachu"), 1, "2026-11-02T03:00:00.000Z");
        assert_eq!(item_caption(t, p, Clock::written_in(Some("America/Chicago")), &evening), "Paid Nov 1, 2026 · Shipment SHP-1");
    }
}
