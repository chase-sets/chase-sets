//! The account's shipments: the buyer's list and a shipment's page.
//!
//! The list: the heading, then each shipment as a card (its reference and status, who it is from,
//! how many items, its tracking number and Open shipment). One column, two from 80rem.
//!
//! A shipment opens with where it is now: its status in words, one sentence on what happens next
//! and its progress (packing, shipping, delivery). A shipment that stopped (cancelled, returned, a
//! problem) shows no later step. Then what is inside, any problems and the shipping details.
//!
//! The buyer reads only what helps them receive it. The seller also gets the plan's one next
//! action beside the status (Buy label as a form of its own), where it goes, what the order's
//! postage policy requires in words, why a label could not be bought and its refund, the other
//! actions the API's plan allows, each folded until it is wanted, and a folded label history that
//! keeps the provider's codes for support. Two columns from 64rem.
//!
//! Every action is a form, so the page works without a script; the script remembers each form's
//! attempt before it is sent, and asks the page about a record it does not settle (`restore`).
use corten::{
    i18n::{Currency, Decimal},
    prelude::*,
};
use platform::{
    callout::Callout,
    fold::Fold,
    heading::{BackLink, HeadStack, LeadTitle, PageTitle, PartTitle, SubTitle},
    numeric_value::MoneyDisplay,
    surface::{Elevation, Surface},
    ui::{
        accordion::Accordion,
        alert::{Alert, AlertEmphasis, AlertVariant},
        badge::{Badge, BadgeEmphasis, BadgeTone},
        button::{Button, ButtonSize, ButtonVariant},
        empty_state::EmptyState,
        input::Input,
        select::Select,
        steps::{Step, StepState, Steps, StepsLayout},
        textarea::Textarea,
    },
};

use super::{
    command_center_page::{action_label, action_value, exception_label, exception_types},
    order_page::display_reference,
    packing_page::{Pending, WriteForm, address_lines, handlers, status_label},
    printing_line::PrintingLine,
    product_options::options,
};
use crate::{
    api::{
        AddressSnapshot, PostageOperation, PostagePolicySnapshot, PostageProviderEvent, ShipmentAction, ShipmentCard,
        ShipmentDetail, Side,
    },
    app::{FULFILLMENT_MANAGE, url},
    auth::Viewer,
    clock::Clock,
    packing::{AttemptInput, Outcome},
    shipments::{ActionInput, ListScreen, SalePlace, ShipmentScreen},
    text::{Pilot, ShipmentsMsg, pilot},
};

/// How a status reads at a glance.
fn tone(status: &str) -> BadgeTone {
    match status {
        "delivered" => BadgeTone::Success,
        "exception" => BadgeTone::Warning,
        "dispatched" | "label-attached" => BadgeTone::Info,
        _ => BadgeTone::Neutral,
    }
}

/// The steps a shipment has finished, of packing, shipping and delivery; `None` for one that
/// stopped, which has no next step to draw.
fn finished(status: &str) -> Option<usize> {
    match status {
        "awaiting-package" | "packing" => Some(0),
        "awaiting-label" | "label-attached" => Some(1),
        "dispatched" => Some(2),
        "delivered" => Some(3),
        _ => None,
    }
}

/// A shipping speed's words; one this page does not know is shown as it was sent.
pub(super) fn speed(p: Pilot, value: &str) -> &str {
    match value {
        "standard" => p.shipment_speeds_standard(),
        "expedited" => p.shipment_speeds_expedited(),
        "priority" => p.shipment_speeds_priority(),
        "insured" => p.shipment_speeds_insured(),
        other => other,
    }
}

/// A postage service's words.
fn service(t: ShipmentsMsg, p: Pilot, value: &str) -> &str {
    if value.eq_ignore_ascii_case("first") {
        return p.shipment_letter_service();
    }
    services(t).into_iter().find(|(code, _)| *code == value).map_or(value, |(_, words)| words)
}

/// A label's state in words.
fn label_state(p: Pilot, status: &str) -> &str {
    match status {
        "not-purchased" => p.shipment_labels_not_purchased(),
        "purchased" => p.shipment_labels_purchased(),
        "void-requested" => p.shipment_labels_void_requested(),
        "voided" => p.shipment_labels_voided(),
        "void-rejected" => p.shipment_labels_void_rejected(),
        "purchase-error" => p.shipment_labels_purchase_error(),
        other => other,
    }
}

/// The buyer's list.
#[component(css = ShipmentPage)]
pub fn ShipmentList<'a>(t: ShipmentsMsg, p: Pilot, screen: &'a ListScreen) -> impl Render {
    let shipments = &screen.shipments.items;
    html! {
        <div class={Page}>
            <header class={Heading}>
                <h1 class={PageTitle {}}>{t.shipments_shipments()}</h1>
                <p class={Muted}>{t.list_track_the_post_payment_shipping_workflow()}</p>
            </header>
            if shipments.is_empty() {
                <EmptyState title={t.shipments_no_shipments_yet()}>
                    <p>{t.shipments_shipments_appear_here_once_a_paid()}</p>
                </EmptyState>
            } else {
                <ul class={Cards}>
                    for shipment in shipments {
                        <li><ShipmentCardView t={t} p={p} shipment={shipment} /></li>
                    }
                </ul>
            }
        </div>
    }
}

/// Which shipment a card in the list is about, for its link.
#[derive(Id)]
struct ShipmentCardId<'a>(&'a str);

/// A shipment in the list.
#[component(css = ShipmentPage)]
fn ShipmentCardView<'a>(t: ShipmentsMsg, p: Pilot, shipment: &'a ShipmentCard) -> impl Render {
    let title = t.list_shipment(&shipment.display_reference).to_string();
    let open = url::Shipment { id: &shipment.shipment_id }.href();
    let status = shipment.status.as_str();
    html! {
        <article class={(Panel, Surface { elevation: Elevation::Outlined })}>
            <div class={Row}>
                <h2 id={ShipmentCardId(&shipment.shipment_id)} class={SubTitle {}}>{&title}</h2>
                <span class={Badge { tone: tone(status), emphasis: BadgeEmphasis::Soft }}>{status_label(t, status)}</span>
            </div>
            <div>
                if let Some(seller) = &shipment.seller_display_name {
                    <p class={Muted}>{p.shipment_from(seller)}</p>
                }
                <p class={Muted}>{p.shipment_items(shipment.total_quantity)}</p>
                if let Some(tracking) = &shipment.tracking_identifier {
                    <p class={Muted}>{t.list_tracking_title(tracking)}</p>
                }
            </div>
            <p class={Row}>
                <a
                    class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                    href={&open}
                    aria-describedby={ShipmentCardId(&shipment.shipment_id)}
                >
                    {t.list_open_shipment()}
                </a>
            </p>
        </article>
    }
}

/// A fact: its label and its value.
type Fact = (String, MoneyDisplay);

fn fact(label: &str, value: impl Into<String>) -> Fact {
    (label.trim_end().trim_end_matches(':').to_owned(), MoneyDisplay::Fallback(value.into()))
}

/// "Required" or "Not required" (`formatPostagePolicyRequirement`).
fn required(t: ShipmentsMsg, required: bool) -> &'static str {
    if required { t.detail_policy_required() } else { t.detail_policy_not_required() }
}

/// A policy's reasons, or that it recorded none (`formatPostagePolicyReasons`).
fn reasons(t: ShipmentsMsg, reasons: &[String]) -> String {
    if reasons.is_empty() { t.detail_policy_no_reasons().to_owned() } else { reasons.join(", ") }
}

fn or_not_recorded(t: ShipmentsMsg, value: Option<&str>) -> String {
    value.unwrap_or(t.detail_not_recorded_yet()).to_owned()
}

/// A diagnostic's "true" or "false" as Required or Not required (`formatDiagnosticBoolean`).
fn diagnostic_boolean(t: ShipmentsMsg, value: Option<&str>) -> &'static str {
    match value {
        Some("true") => t.detail_policy_required(),
        Some("false") => t.detail_policy_not_required(),
        _ => t.detail_not_recorded_yet(),
    }
}

/// An amount in the shipment's postage currency, or as it was sent when that has no money format.
fn amount(t: ShipmentsMsg, s: &ShipmentDetail, value: Decimal) -> String {
    let currency = s.postage_currency.as_deref().unwrap_or("USD");
    match Currency::parse(currency) {
        Some(currency) => t.money(value, currency).to_string(),
        None => format!("{value} {currency}"),
    }
}

/// The order's postage policy, when the shipment carries one.
fn policy(s: &ShipmentDetail) -> Option<&PostagePolicySnapshot> {
    s.shipping_plan_snapshot.as_ref().and_then(|plan| plan.postage_policy_snapshot.as_ref())
}

/// What the order's postage policy requires of the seller, in words.
fn requirements(t: ShipmentsMsg, p: Pilot, s: &ShipmentDetail) -> Vec<String> {
    let Some(policy) = policy(s) else { return Vec::new() };
    let mut needs = Vec::new();
    if policy.parcel_required {
        needs.push(p.shipment_needs_parcel().to_owned());
    }
    if policy.signature_required {
        needs.push(p.shipment_needs_signature().to_owned());
    }
    if policy.insurance_required {
        let insured = policy.insured_value_amount.as_deref().and_then(|value| value.parse::<Decimal>().ok());
        needs.push(match insured {
            Some(value) => p.shipment_needs_insurance_for(amount(t, s, value)).to_string(),
            None => p.shipment_needs_insurance().to_owned(),
        });
    }
    needs
}

/// Why a disputed payment keeps a shipment from being packed or shipped, for its seller: a title and
/// what it means. None when nothing holds it.
pub(super) fn held(p: Pilot, hold: Option<&str>) -> Option<(&'static str, &'static str)> {
    hold.map(|hold| match hold {
        "lost" => (p.shipment_held_lost_title(), p.shipment_held_lost()),
        _ => (p.shipment_held_open_title(), p.shipment_held_open()),
    })
}

/// The one sentence under a shipment's status: what is happening, or what the reader does next.
fn said(clock: Clock, p: Pilot, s: &ShipmentDetail, side: Side, next: Option<ShipmentAction>) -> Option<String> {
    let words = match (side, s.status.as_str()) {
        // The plan leads with these two only when the order behind the shipment was cancelled.
        (Side::Seller, _) if next == Some(ShipmentAction::VoidLabel) => p.shipment_said_order_cancelled_label(),
        (Side::Seller, _) if next == Some(ShipmentAction::CancelShipment) => p.shipment_said_order_cancelled(),
        // It can't be packed or labelled now, and why is said right under this.
        (Side::Seller, "awaiting-package" | "packing" | "awaiting-label") if s.payment_hold.is_some() => return None,
        (Side::Buyer, "awaiting-package") => p.shipment_said_buyer_awaiting_package(),
        (Side::Buyer, "packing") => p.shipment_said_buyer_packing(),
        (Side::Buyer, "awaiting-label") => p.shipment_said_buyer_awaiting_label(),
        (Side::Buyer, "label-attached") => p.shipment_said_buyer_label_attached(),
        (Side::Seller, "awaiting-package") => p.shipment_said_awaiting_package(),
        (Side::Seller, "packing") => p.shipment_said_packing(),
        (Side::Seller, "awaiting-label") => p.shipment_said_awaiting_label(),
        // Its label may be waiting to be voided, which leaves nothing to send yet.
        (Side::Seller, "label-attached") if next == Some(ShipmentAction::Dispatch) => p.shipment_said_label_attached(),
        (_, "dispatched") => p.shipment_said_dispatched(),
        (_, "delivered") => match s.delivered_at.as_deref() {
            Some(at) => return Some(p.shipment_said_delivered_at(clock.moment(at)).to_string()),
            None => p.shipment_said_delivered(),
        },
        (_, "cancelled") => p.shipment_said_cancelled(),
        (Side::Buyer, "returned") => p.shipment_said_returned(),
        (Side::Seller, "returned") => p.shipment_said_seller_returned(),
        (_, "exception") => p.shipment_said_exception(),
        _ => return None,
    };
    Some(words.to_owned())
}

/// The carrier's own page for a tracking number. Only USPS, the one carrier whose labels are bought
/// here; another carrier's number is shown without a link.
fn tracking_page(s: &ShipmentDetail) -> Option<String> {
    let number = s.tracking_identifier.as_deref()?;
    let usps = s.carrier_name.as_deref().is_some_and(|name| name.eq_ignore_ascii_case("usps"));
    usps.then(|| {
        let number = percent_encoding::utf8_percent_encode(number, percent_encoding::NON_ALPHANUMERIC);
        format!("https://tools.usps.com/go/TrackConfirmAction?tLabels={number}")
    })
}

/// The shipment's page.
#[component(css)]
pub fn ShipmentPage<'a>(t: ShipmentsMsg, p: Pilot, clock: Clock, viewer: &'a Viewer, screen: &'a ShipmentScreen) -> impl Render {
    let s = &screen.shipment;
    let side = screen.side;
    let seller = matches!(side, Side::Seller);
    let title = t.detail_shipment(&s.display_reference).to_string();
    let order = display_reference(&s.order_id);
    let (back, description) = match side {
        Side::Buyer => {
            let seller = s.seller_display_name.as_deref().unwrap_or(&s.seller_account_id);
            (url::Shipments.href(), p.shipment_order_from(pilot::ShipmentOrderFrom { order: &order, seller }).to_string())
        }
        Side::Seller => {
            let buyer = s.buyer_display_name.as_deref().unwrap_or(&s.buyer_account_id);
            (
                url::SaleShipments::default().href(),
                p.shipment_order_for(pilot::ShipmentOrderFor { order: &order, buyer }).to_string(),
            )
        }
    };
    // Who may only look at shipments is offered no action.
    let manages = seller && viewer.actor.can(FULFILLMENT_MANAGE);
    let next = s.action_plan.as_ref().and_then(|plan| plan.primary);
    let others: Vec<ShipmentAction> = s
        .action_plan
        .iter()
        .flat_map(|plan| plan.disclosed.iter().copied())
        .filter(|a| !matches!(a, ShipmentAction::StartPacking | ShipmentAction::CompletePacking | ShipmentAction::Other))
        .collect();
    html! {
        <div class={Page}>
            <header class={HeadStack {}}>
                <BackLink href={&back} label={t.detail_back()} />
                <h1 class={PageTitle {}}>{&title}</h1>
                <p class={Muted}>{&description}</p>
            </header>
            if seller {
                <ShipmentStatus t={t} p={p} viewer={viewer} id={&s.shipment_id} outcome={&screen.outcome} />
            }
            <Now t={t} p={p} clock={clock} viewer={viewer} screen={screen} next={next} manages={manages} />
            <div class={Columns}>
                <div class={Column}>
                    if manages && next == Some(ShipmentAction::BuyLabel) {
                        <BuyLabel t={t} p={p} viewer={viewer} screen={screen} />
                    }
                    // What went wrong is what the reader came for, so it is above what the package holds.
                    if !s.exceptions.is_empty() {
                        <Problems t={t} clock={clock} s={s} />
                    }
                    <Inside t={t} p={p} s={s} />
                </div>
                <div class={Column}>
                    if seller {
                        <Destination t={t} p={p} s={s} />
                    }
                    <Shipping t={t} p={p} s={s} side={side} />
                    if manages && !others.is_empty() {
                        <OtherActions t={t} p={p} viewer={viewer} screen={screen} actions={&others} />
                    }
                </div>
            </div>
            if seller {
                <History t={t} p={p} shipment={s} />
            }
        </div>
    }
}

/// The seller's page of a shipment while its latest change cannot be shown.
#[component(css = ShipmentPage)]
pub fn SalePending<'a>(
    t: ShipmentsMsg,
    p: Pilot,
    viewer: &'a Viewer,
    id: &'a str,
    outcome: &'a Outcome,
    late: bool,
) -> impl Render {
    html! {
        let place = SalePlace { check: Some(outcome.settles().to_owned()), ..SalePlace::default() };
        let refresh = url::SaleShipment { id, place }.href();
        <Pending t={t} p={p} outcome={outcome} late={late} refresh={&refresh}>
            <ShipmentStatus t={t} p={p} viewer={viewer} id={id} outcome={outcome} />
        </Pending>
    }
}

/// Where the shipment is now: its status, one sentence, its progress and the reader's next step.
#[component(css = ShipmentPage)]
fn Now<'a>(
    t: ShipmentsMsg,
    p: Pilot,
    clock: Clock,
    viewer: &'a Viewer,
    screen: &'a ShipmentScreen,
    next: Option<ShipmentAction>,
    manages: bool,
) -> impl Render {
    let s = &screen.shipment;
    let seller = matches!(screen.side, Side::Seller);
    let writes = screen.outcome.writes();
    let start = url::PackingStart { id: &s.shipment_id }.href();
    let packing = url::Packing { id: &s.shipment_id, place: Default::default() }.href();
    let slip = crate::packing_slips::href(&s.shipment_id);
    let track = tracking_page(s);
    let sentence = said(clock, p, s, screen.side, next);
    // Once the order is cancelled there is nothing to wait for: the label is voided and the shipment closed.
    let closing = matches!(next, Some(ShipmentAction::VoidLabel | ShipmentAction::CancelShipment));
    let held = held(p, s.payment_hold.as_deref()).filter(|_| !closing);
    let names = [p.shipment_steps_packing(), p.shipment_steps_shipping(), p.shipment_steps_delivery()];
    let progress: Vec<Step<'_>> = finished(&s.status)
        .into_iter()
        .flat_map(|done| {
            names.into_iter().enumerate().map(move |(i, label)| Step {
                label,
                description: None,
                link: None,
                state: match i.cmp(&done) {
                    std::cmp::Ordering::Less => StepState::Done(p.steps_done()),
                    std::cmp::Ordering::Equal => StepState::Current,
                    std::cmp::Ordering::Greater => StepState::Todo(p.steps_not_started()),
                },
            })
        })
        .collect();
    html! {
        <section
            class={(Panel, Surface { elevation: Elevation::Process })}
            data-surface-role="shipment-status"
            data-status={&s.status}
            aria-labelledby="shipment-now"
        >
            <div class={Heading}>
                <h2 id="shipment-now" class={LeadTitle {}}>{status_label(t, &s.status)}</h2>
                if let Some(sentence) = &sentence {
                    <p>{sentence}</p>
                }
            </div>
            if let Some((title, text)) = held {
                <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}>
                    <strong>{title}</strong>
                    <p>{text}</p>
                </Alert>
            }
            if !progress.is_empty() {
                <Steps label={p.shipment_steps_title()} layout={StepsLayout::Row} steps={&progress} />
            }
            <div class={Row}>
                if manages {
                    match next {
                        Some(ShipmentAction::StartPacking) => {
                            <WriteForm
                                p={p}
                                viewer={viewer}
                                id={&s.shipment_id}
                                action={&start}
                                attempt={AttemptInput::FIELDS.attempt}
                                enabled={writes}
                            >
                                <button type="submit" class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }}>
                                    {t.detail_start_packing()}
                                </button>
                            </WriteForm>
                        }
                        Some(ShipmentAction::CompletePacking) => {
                            <a class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }} href={&packing}>
                                {t.detail_resume_packing()}
                            </a>
                        }
                        // Buy label has fields of its own, under the status.
                        None | Some(ShipmentAction::BuyLabel | ShipmentAction::Other) => {
                        }
                        Some(action) => {
                            <ActionForm p={p} viewer={viewer} id={&s.shipment_id} writes={writes}>
                                <ActionButton
                                    variant={ButtonVariant::Primary}
                                    action={action}
                                    label={action_label(t, action).unwrap_or_default()}
                                />
                            </ActionForm>
                        }
                    }
                }
                if let Some(track) = &track {
                    <a
                        class={Button {
                            variant: if seller { ButtonVariant::Outline } else { ButtonVariant::Primary },
                            size: ButtonSize::Md,
                        }}
                        href={track}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={p.shipment_track_new_tab()}
                    >
                        {p.shipment_track()}
                    </a>
                }
                if seller {
                    if let Some(label) = &s.label_document_url {
                        <a
                            class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                            href={label}
                            target="_blank"
                            rel="noopener"
                            aria-label={p.shipment_open_label_new_tab()}
                        >
                            {p.shipment_open_label()}
                        </a>
                    }
                    <a
                        class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                        href={&slip}
                        target="_blank"
                        rel="noopener"
                        aria-label={t.detail_print_packing_slip_new_tab()}
                    >
                        {t.detail_print_packing_slip()}
                    </a>
                }
            </div>
            if seller {
                <LabelNews p={p} s={s} />
            }
        </section>
    }
}

/// What went wrong with the label, and what became of its refund.
#[component(css = ShipmentPage)]
fn LabelNews<'a>(p: Pilot, s: &'a ShipmentDetail) -> impl Render {
    let refund = s.label_refund_status.as_deref().map(|status| match status {
        "submitted" => p.shipment_refund_submitted(),
        "refunded" => p.shipment_refund_refunded(),
        "rejected" => p.shipment_refund_rejected(),
        other => other,
    });
    html! {
        if let Some(error) = &s.label_error_message {
            <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}>
                <strong>{p.shipment_label_failed()}</strong>
                <p>{error}</p>
            </Alert>
        }
        if let Some(refund) = refund {
            <Alert variant={AlertVariant::Neutral} emphasis={AlertEmphasis::Soft}>
                <strong>{p.shipment_refund_title()}</strong>
                <p>{refund}</p>
                if let Some(reference) = &s.label_refund_reference {
                    <p>{p.shipment_reference(reference)}</p>
                }
            </Alert>
        } else if let Some(unanswered) = void_unanswered(p, s) {
            <Alert variant={AlertVariant::Neutral} emphasis={AlertEmphasis::Outline}>
                <strong>{p.shipment_refund_title()}</strong>
                <p>{unanswered}</p>
            </Alert>
        }
        for status in s.postage_label_operations.iter().filter_map(|o| unused_label(p, o)) {
            <Alert variant={AlertVariant::Neutral} emphasis={AlertEmphasis::Soft}>
                <strong>{p.shipment_unused_label_title()}</strong>
                <p>{status}</p>
                <p>{p.shipment_unused_label_cost()}</p>
            </Alert>
        }
    }
}

/// What became of a void whose answer the carrier was not heard to give. The label still reads as
/// bought until the refund is looked up, which then shows as any other refund, or until nobody here
/// can look it up any more. None once the package left with the label.
fn void_unanswered(p: Pilot, s: &ShipmentDetail) -> Option<&'static str> {
    if s.status != "label-attached" || s.label_status != "purchased" {
        return None;
    }
    // Newest first: a void from before the last purchase was of an earlier label. One refused because
    // another was under way did nothing, so it hides neither.
    let last = s
        .postage_label_operations
        .iter()
        .filter(|o| o.closed_reason.as_deref() != Some("active-target-conflict"))
        .find(|o| matches!(o.operation_kind.as_str(), "void-label" | "purchase-usps-label"))
        .filter(|o| o.operation_kind == "void-label")?;
    if last.status == "ambiguous" {
        Some(p.shipment_refund_checking())
    } else if last.closed_reason.as_deref() == Some("postage-account-changed") {
        Some(p.shipment_refund_account_changed())
    } else {
        None
    }
}

/// What becomes of a label that was bought for the shipment but never used, because it had been
/// cancelled or had another label by then. None for any other operation, and for a label it did use.
fn unused_label(p: Pilot, operation: &PostageOperation) -> Option<&'static str> {
    if operation.operation_kind != "orphan-label-void" {
        return None;
    }
    match operation.refund_status.as_deref() {
        Some("submitted") => Some(p.shipment_unused_label_submitted()),
        Some("refunded") => Some(p.shipment_unused_label_refunded()),
        Some("rejected") => Some(p.shipment_unused_label_rejected()),
        _ if operation.closed_reason.as_deref() == Some("postage-account-changed") => {
            Some(p.shipment_unused_label_account_changed())
        }
        _ if operation.status == "failed-safe" => None,
        _ => Some(p.shipment_unused_label_asking()),
    }
}

/// What the package holds. Each line leads with how many, where the hand that packs it looks first;
/// more than one is marked, since that is the count that gets missed.
#[component(css = ShipmentPage)]
fn Inside<'a>(t: ShipmentsMsg, p: Pilot, s: &'a ShipmentDetail) -> impl Render {
    html! {
        <section class={(Panel, Surface { elevation: Elevation::Outlined })} aria-labelledby="shipment-lines">
            <h2 id="shipment-lines" class={PartTitle {}}>{t.detail_lines()}</h2>
            <ul class={(Lines, Packed)}>
                for line in &s.lines {
                    <li>
                        <p class={Count} data-many={(line.quantity > 1).then_some("")}>{p.shipment_line_count(line.quantity)}</p>
                        <div class={What}>
                            <p class={Strong}>{&line.item_title}</p>
                            if let Some(subtitle) = &line.item_subtitle {
                                <p class={Muted}>{subtitle}</p>
                            }
                            <PrintingLine
                                printing={line.card_variant.as_deref()}
                                said={line.item_subtitle.as_deref()}
                                lead={false}
                            />
                            if line.product_summary.is_some() {
                                <ul class={Chips}>
                                    for option in &options(line.product_summary.as_deref()) {
                                        <li class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                                            {option}
                                        </li>
                                    }
                                </ul>
                            }
                        </div>
                    </li>
                }
            </ul>
        </section>
    }
}

/// What went wrong with the shipment, the newest as the API orders them.
#[component(css = ShipmentPage)]
fn Problems<'a>(t: ShipmentsMsg, clock: Clock, s: &'a ShipmentDetail) -> impl Render {
    html! {
        <section class={(Panel, Surface { elevation: Elevation::Outlined })} aria-labelledby="shipment-exceptions">
            <h2 id="shipment-exceptions" class={PartTitle {}}>{t.detail_exceptions()}</h2>
            <ul class={Lines}>
                for problem in &s.exceptions {
                    <li>
                        <p class={Strong}>{exception_label(t, &problem.exception_type)}</p>
                        if let Some(notes) = &problem.notes {
                            <p>{notes}</p>
                        }
                        <p class={Muted}>{t.detail_raised_at()}{clock.moment(&problem.raised_at)}</p>
                    </li>
                }
            </ul>
        </section>
    }
}

/// Where the seller sends it, and what the order requires of the postage.
#[component(css = ShipmentPage)]
fn Destination<'a>(t: ShipmentsMsg, p: Pilot, s: &'a ShipmentDetail) -> impl Render {
    let address = s.shipping_destination_snapshot.as_ref().map(address_lines).unwrap_or_default();
    let needs = requirements(t, p, s);
    html! {
        if !address.is_empty() || !needs.is_empty() {
            <section class={(Panel, Surface { elevation: Elevation::Outlined })} aria-labelledby="shipment-destination">
                <h2 id="shipment-destination" class={PartTitle {}}>{p.shipment_ship_to()}</h2>
                if !address.is_empty() {
                    <address class={Address}>
                        for line in &address {
                            <span>{line}</span>
                        }
                    </address>
                }
                if !needs.is_empty() {
                    <div>
                        <p class={Strong}>{p.shipment_needs()}</p>
                        <ul class={Needs}>
                            for need in &needs {
                                <li>{need}</li>
                            }
                        </ul>
                    </div>
                }
            </section>
        }
    }
}

/// How it ships: only what is known. The label, its service and what it cost are the seller's.
#[component(css = ShipmentPage)]
fn Shipping<'a>(t: ShipmentsMsg, p: Pilot, s: &'a ShipmentDetail, side: Side) -> impl Render {
    let letter = s.shipping_plan_snapshot.as_ref().is_some_and(|plan| plan.letter());
    let tracking = match s.tracking_identifier.as_deref() {
        Some(number) => number,
        None if letter => p.shipment_letter_tracking(),
        None => p.shipment_no_tracking(),
    };
    let mut facts = vec![fact(p.shipment_tracking(), tracking)];
    if let Some(carrier) = &s.carrier_name {
        facts.push(fact(p.shipment_carrier(), carrier.clone()));
    }
    if !s.shipping_option.is_empty() {
        facts.push(fact(p.shipment_speed(), speed(p, &s.shipping_option)));
    }
    if matches!(side, Side::Seller) {
        if let Some(level) = &s.postage_service_level {
            facts.push(fact(p.shipment_service(), service(t, p, level)));
        }
        facts.push(fact(p.shipment_label(), label_state(p, &s.label_status)));
        if let Some(cents) = s.postage_amount_cents {
            let postage = MoneyDisplay::Formatted(amount(t, s, Decimal::new(i128::from(cents), 2)));
            facts.push((p.shipment_postage().to_owned(), postage));
        }
    }
    if let Some(count) = s.package_count {
        facts.push(fact(p.shipment_packages(), t.number(count).to_string()));
    }
    html! {
        <section class={(Panel, Surface { elevation: Elevation::Outlined })} aria-labelledby="shipment-details">
            <h2 id="shipment-details" class={PartTitle {}}>{p.shipment_details()}</h2>
            <Facts facts={&facts} />
        </section>
    }
}

/// A list of facts.
#[component(css = ShipmentPage)]
fn Facts<'a>(facts: &'a [Fact]) -> impl Render {
    html! {
        <dl class={Facts}>
            for (label, value) in facts {
                <div>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                </div>
            }
        </dl>
    }
}

/// The label's record, folded: what the order's policy decided, each label operation and each
/// event the provider sent, in the codes support asks for.
#[component(css = ShipmentPage)]
fn History<'a>(t: ShipmentsMsg, p: Pilot, shipment: &'a ShipmentDetail) -> impl Render {
    let s = shipment;
    let mut facts = Vec::new();
    if let Some(reference) = &s.label_reference {
        facts.push(fact(t.detail_label_reference(), reference.clone()));
    }
    if let Some(code) = &s.label_error_code {
        facts.push(fact(t.detail_label_status(), format!("{} ({code})", s.label_status)));
    }
    if let Some(name) = &s.postage_provider_name {
        let mode = s.postage_provider_mode.as_deref().unwrap_or("");
        let named = crate::text::shipments_msg::DetailProviderNameMode { provider_name: name, provider_mode: mode };
        facts.push(fact(t.detail_provider_outcome(), t.detail_provider_name_mode(named).to_string()));
    }
    if let Some(policy) = policy(s) {
        facts.extend([
            fact(t.detail_postage_policy_version(), policy.policy_version.clone()),
            fact(t.detail_parcel_required(), required(t, policy.parcel_required)),
            fact(t.detail_parcel_reasons(), reasons(t, &policy.parcel_reasons)),
            fact(t.detail_signature_required(), required(t, policy.signature_required)),
            fact(t.detail_signature_reasons(), reasons(t, &policy.signature_reasons)),
            fact(t.detail_insurance_required(), required(t, policy.insurance_required)),
            fact(t.detail_insurance_reasons(), reasons(t, &policy.insurance_reasons)),
            fact(t.detail_insured_value(), or_not_recorded(t, policy.insured_value_amount.as_deref())),
            fact(t.detail_shipping_evidence_tier(), policy.shipping_evidence_tier.clone()),
        ]);
    }
    let any = !facts.is_empty() || !s.postage_label_operations.is_empty() || !s.postage_provider_events.is_empty();
    html! {
        if any {
            <Fold title={p.shipment_history_title()} note={None} open={false}>
                <div class={RecordList}>
                    <p class={Muted}>{p.shipment_history_description()}</p>
                    if !facts.is_empty() {
                        <Facts facts={&facts} />
                    }
                    for operation in &s.postage_label_operations {
                        <Operation t={t} operation={operation} />
                    }
                    if !s.postage_provider_events.is_empty() {
                        <h3 class={SubTitle {}}>{t.detail_provider_events()}</h3>
                        for event in &s.postage_provider_events {
                            <Event t={t} event={event} />
                        }
                    }
                </div>
            </Fold>
        }
    }
}

/// A label operation: what it asked the provider for, the address override and its error.
#[component(css = ShipmentPage)]
fn Operation<'a>(t: ShipmentsMsg, operation: &'a PostageOperation) -> impl Render {
    let o = operation;
    let value = |v: &Option<String>| or_not_recorded(t, v.as_deref());
    let heading = t
        .detail_operation_kind_status(crate::text::shipments_msg::DetailOperationKindStatus {
            operation_kind: &o.operation_kind,
            status: &o.status,
        })
        .to_string();
    let facts = vec![
        fact(t.detail_usps_service(), value(&o.requested_service_level)),
        fact(t.detail_delivery_confirmation(), value(&o.requested_delivery_confirmation)),
        fact(t.detail_insurance_amount(), value(&o.requested_insurance_amount)),
        fact(t.detail_mailpiece_class(), value(&o.requested_mailpiece_class)),
        fact(t.detail_postage_policy_version(), value(&o.policy_version)),
        fact(t.detail_parcel_required(), diagnostic_boolean(t, o.parcel_required.as_deref())),
        fact(t.detail_signature_required(), diagnostic_boolean(t, o.signature_required.as_deref())),
        fact(t.detail_insurance_required(), diagnostic_boolean(t, o.insurance_required.as_deref())),
        fact(t.detail_insured_value(), value(&o.insured_value_amount)),
        fact(t.detail_shipping_evidence_tier(), value(&o.shipping_evidence_tier)),
    ];
    let override_note = o.address_override_changed_side.as_ref().map(|side| match &o.address_override_reason {
        Some(reason) => t
            .detail_address_override_with_reason(crate::text::shipments_msg::DetailAddressOverrideWithReason { side, reason })
            .to_string(),
        None => t.detail_address_override_with_side(side).to_string(),
    });
    html! {
        <div class={Record}>
            <h3 class={SubTitle {}}>{&heading}</h3>
            <p class={Muted}>{&o.operation_key}</p>
            <Facts facts={&facts} />
            if let Some(note) = &override_note {
                <p class={Muted}>{note}</p>
            }
            if let Some(error) = &o.error_message {
                <p>{error}</p>
            }
        </div>
    }
}

/// An event the postage provider sent.
#[component(css = ShipmentPage)]
fn Event<'a>(t: ShipmentsMsg, event: &'a PostageProviderEvent) -> impl Render {
    let e = event;
    let value = |v: &Option<String>| or_not_recorded(t, v.as_deref());
    html! {
        let title = t.detail_provider_event_kind_status(crate::text::shipments_msg::DetailProviderEventKindStatus { event_kind: &e.event_kind, status: &e.status }).to_string();
        let facts = vec![
        fact(t.detail_postage_provider(), t.detail_provider_name_mode(crate::text::shipments_msg::DetailProviderNameMode { provider_name: &e.provider_name, provider_mode: &e.provider_mode }).to_string()),
        fact(t.detail_tracking(), value(&e.tracking_identifier)),
        fact(t.detail_provider_processing_result(), value(&e.processing_result)),
        fact(t.detail_provider_status_detail(), value(&e.status_detail)),
    ];
        <div class={Record}>
            <p class={Strong}>{&title}</p>
            <Facts facts={&facts} />
        </div>
    }
}

/// What the last action did, and the browser's record of an action it could not confirm: the page
/// asks the API about one it does not settle, and while the API cannot say, the seller may check
/// again or forget it (with the script).
#[component(css = ShipmentPage)]
fn ShipmentStatus<'a>(t: ShipmentsMsg, p: Pilot, viewer: &'a Viewer, id: &'a str, outcome: &'a Outcome) -> impl Render {
    let (check_form, check_attempt) = refs();
    let account = viewer.actor.account_id.as_str();
    let page = url::SaleShipment { id, place: SalePlace::default() }.href();
    let again = match outcome {
        Outcome::Uncertain(attempt) => {
            url::SaleShipment { id, place: SalePlace { check: Some(attempt.clone()), ..SalePlace::default() } }.href()
        }
        _ => String::new(),
    };
    let check = handlers::Check { form: check_form, attempt: check_attempt };
    html! {
        <div class={Status} on:connect={handlers::restore(check, account, id, outcome.settles(), outcome.unsettled())}>
            match outcome {
                Outcome::Refused { message, .. } => {
                    <div class={Callout::DANGER} role="alert" tabindex="-1" autofocus>
                        <p class={Strong}>{t.sales_route_action_failed()}</p>
                        <p>{if message.is_empty() { p.packing_not_applied() } else { message.as_str() }}</p>
                    </div>
                }
                Outcome::Uncertain(attempt) => {
                    <div class={Callout::WARNING} role="alert" tabindex="-1" autofocus>
                        <p class={Strong}>{p.packing_center_unconfirmed_title()}</p>
                        <p>{p.packing_center_unconfirmed()}</p>
                        <p class={Row}>
                            <a class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }} href={&again}>
                                {p.packing_check()}
                            </a>
                            <button
                                type="button"
                                class={Button { variant: ButtonVariant::Ghost, size: ButtonSize::Md }}
                                hidden
                                on:connect={handlers::reveal(target)}
                                on:click={handlers::discard(account, id, attempt.as_str(), p.packing_discard_confirmation(), &page)}
                            >
                                {p.packing_discard()}
                            </button>
                        </p>
                    </div>
                }
                _ => {}
            }
            <form ref={check_form} method="get" action={&page} hidden>
                <input type="hidden" ref={check_attempt} name={SalePlace::FIELDS.check} value="">
            </form>
        </div>
    }
}

/// The actions the plan allows besides the next one, each folded until it is wanted; a refused one is
/// open, with what was typed.
#[component(css = ShipmentPage)]
fn OtherActions<'a>(
    t: ShipmentsMsg,
    p: Pilot,
    viewer: &'a Viewer,
    screen: &'a ShipmentScreen,
    actions: &'a [ShipmentAction],
) -> impl Render {
    let s = &screen.shipment;
    let sent = screen.sent.as_ref();
    html! {
        <section class={(Panel, Surface { elevation: Elevation::Outlined })} aria-labelledby="shipment-actions">
            <h2 id="shipment-actions" class={PartTitle {}}>{p.shipment_other_actions()}</h2>
            <div>
                for action in actions {
                    <details
                        class={Accordion {}}
                        name="shipment-action"
                        data-action={action_value(*action)}
                        open={sent.and_then(|i| i.intent) == Some(*action)}
                    >
                        <summary>{action_label(t, *action).unwrap_or_default()}</summary>
                        <ActionForm p={p} viewer={viewer} id={&s.shipment_id} writes={screen.outcome.writes()}>
                            <ActionBody t={t} p={p} s={s} action={*action} sent={sent} />
                        </ActionForm>
                    </details>
                }
            </div>
        </section>
    }
}

/// An action's form: the attempt (`SubmitKey`) the script remembers before it is sent; off while
/// an action is uncertain.
#[component(css = ShipmentPage)]
fn ActionForm<'a, C: Render>(p: Pilot, viewer: &'a Viewer, id: &'a str, writes: bool, children: C) -> impl Render {
    let unavailable = refs();
    let account = viewer.actor.account_id.as_str();
    let action = url::SaleShipment { id, place: SalePlace::default() }.href();
    html! {
        <form class={Write} method="post" action={&action} on:submit={handlers::remember(event, account, id, unavailable)}>
            {SubmitKey::field(ActionInput::FIELDS.attempt)}
            <p ref={unavailable} class={Unavailable} role="alert" tabindex="-1" hidden>{p.packing_storage_unavailable()}</p>
            <fieldset class={Controls} disabled={!writes}>{children}</fieldset>
        </form>
    }
}

/// A text field of the label form: its words, its name, what it holds, whether it is required
/// and its input type.
type Entry = (&'static str, FieldName<String>, String, bool, &'static str);

/// What a field holds: what a refused form sent, else the shipment's value.
fn kept(sent: Option<&Option<String>>, value: Option<&str>) -> String {
    match sent {
        Some(Some(sent)) => sent.clone(),
        _ => value.unwrap_or_default().to_owned(),
    }
}

/// An address's fields (`AddressFields`), from the shipment's snapshot.
fn address_rows(t: ShipmentsMsg, sender: bool, address: Option<&AddressSnapshot>, sent: Option<&ActionInput>) -> Vec<Entry> {
    let a = address.cloned().unwrap_or_default();
    let f = ActionInput::FIELDS;
    let v = |pick: fn(&ActionInput) -> &Option<String>, value: &Option<String>| kept(sent.map(pick), value.as_deref());
    if sender {
        vec![
            (t.detail_sender_name(), f.sender_name, v(|i| &i.sender_name, &a.name), true, "text"),
            (t.detail_sender_company(), f.sender_company, v(|i| &i.sender_company, &a.company), false, "text"),
            (t.detail_sender_street(), f.sender_street1, v(|i| &i.sender_street1, &a.line1), true, "text"),
            (t.detail_sender_street_2(), f.sender_street2, v(|i| &i.sender_street2, &a.line2), false, "text"),
            (t.detail_sender_city(), f.sender_city, v(|i| &i.sender_city, &a.city), true, "text"),
            (t.detail_sender_state(), f.sender_state, v(|i| &i.sender_state, &a.state), true, "text"),
            (t.detail_sender_zip(), f.sender_postal_code, v(|i| &i.sender_postal_code, &a.postal_code), true, "text"),
            (t.detail_sender_country(), f.sender_country, v(|i| &i.sender_country, &a.country), true, "text"),
            (t.detail_sender_phone(), f.sender_phone, v(|i| &i.sender_phone, &a.phone), false, "tel"),
            (t.detail_sender_email(), f.sender_email, v(|i| &i.sender_email, &a.email), false, "email"),
        ]
    } else {
        vec![
            (t.detail_recipient_name(), f.recipient_name, v(|i| &i.recipient_name, &a.name), true, "text"),
            (t.detail_recipient_company(), f.recipient_company, v(|i| &i.recipient_company, &a.company), false, "text"),
            (t.detail_recipient_street(), f.recipient_street1, v(|i| &i.recipient_street1, &a.line1), true, "text"),
            (t.detail_recipient_street_2(), f.recipient_street2, v(|i| &i.recipient_street2, &a.line2), false, "text"),
            (t.detail_recipient_city(), f.recipient_city, v(|i| &i.recipient_city, &a.city), true, "text"),
            (t.detail_recipient_state(), f.recipient_state, v(|i| &i.recipient_state, &a.state), true, "text"),
            (t.detail_recipient_zip(), f.recipient_postal_code, v(|i| &i.recipient_postal_code, &a.postal_code), true, "text"),
            (t.detail_recipient_country(), f.recipient_country, v(|i| &i.recipient_country, &a.country), true, "text"),
            (t.detail_recipient_phone(), f.recipient_phone, v(|i| &i.recipient_phone, &a.phone), false, "tel"),
            (t.detail_recipient_email(), f.recipient_email, v(|i| &i.recipient_email, &a.email), false, "email"),
        ]
    }
}

/// The package's sizes (length, width and height in inches, weight in ounces), 7, 5, 1 and 4
/// unless a refused form sent others.
fn package_rows(t: ShipmentsMsg, sent: Option<&ActionInput>) -> Vec<Entry> {
    let f = ActionInput::FIELDS;
    let v = |pick: fn(&ActionInput) -> &Option<String>, value: &str| kept(sent.map(pick), Some(value));
    vec![
        (t.detail_length_in(), f.package_length_inches, v(|i| &i.package_length_inches, "7"), true, "number"),
        (t.detail_width_in(), f.package_width_inches, v(|i| &i.package_width_inches, "5"), true, "number"),
        (t.detail_height_in(), f.package_height_inches, v(|i| &i.package_height_inches, "1"), true, "number"),
        (t.detail_weight_oz(), f.package_weight_ounces, v(|i| &i.package_weight_ounces, "4"), true, "number"),
    ]
}

/// The USPS services a parcel's label may be bought with, by EasyPost's names, which a bought label keeps.
fn services(t: ShipmentsMsg) -> [(&'static str, &'static str); 4] {
    [
        ("GroundAdvantage", t.detail_usps_ground_advantage()),
        ("Priority", t.detail_usps_priority_mail()),
        ("Express", t.detail_usps_priority_mail_express()),
        ("MediaMail", t.detail_usps_media_mail()),
    ]
}

/// What a folded action asks for, what it does and its button.
#[component(css = ShipmentPage)]
fn ActionBody<'a>(
    t: ShipmentsMsg,
    p: Pilot,
    s: &'a ShipmentDetail,
    action: ShipmentAction,
    sent: Option<&'a ActionInput>,
) -> impl Render {
    let f = ActionInput::FIELDS;
    let problem = sent
        .map(|i| i.exception_type.as_str())
        .filter(|v| !v.is_empty())
        .or(s.current_exception_type.as_deref())
        .unwrap_or("carrier-delay");
    let known = exception_types(t).iter().any(|(value, _)| *value == problem);
    let notes = match sent {
        Some(i) => i.notes.clone(),
        None => s.current_exception_notes.clone().unwrap_or_default(),
    };
    let reason = sent.map(|i| i.reason.as_str()).unwrap_or_default();
    let words = match action {
        ShipmentAction::VoidLabel => p.shipment_notes_void(),
        ShipmentAction::RecordDelivery => p.shipment_notes_deliver(),
        ShipmentAction::Return => p.shipment_notes_return(),
        ShipmentAction::RaiseException => p.shipment_notes_problem(),
        ShipmentAction::CancelShipment => p.shipment_said_order_cancelled(),
        _ => "",
    };
    // Voiding and cancelling take something away; the rest record what happened.
    let variant = match action {
        ShipmentAction::VoidLabel | ShipmentAction::CancelShipment => ButtonVariant::Destructive,
        _ => ButtonVariant::Outline,
    };
    html! {
        if !words.is_empty() {
            <p class={Muted}>{words}</p>
        }
        match action {
            ShipmentAction::Return => {
                <label class={Field}>
                    <span>{t.detail_return_notes()}</span>
                    <textarea class={Textarea {}} name={f.reason} rows="3">{reason}</textarea>
                </label>
            }
            ShipmentAction::RaiseException => {
                <label class={Field}>
                    <span>{t.detail_exception_type()}</span>
                    <select class={Select {}} name={f.exception_type} required>
                        for (value, words) in exception_types(t) {
                            <option value={value} selected={value == problem}>{words}</option>
                        }
                        if !known {
                            <option value={problem} selected>{problem}</option>
                        }
                    </select>
                </label>
                <label class={Field}>
                    <span>{t.detail_notes()}</span>
                    <textarea class={Textarea {}} name={f.notes} rows="3">{&notes}</textarea>
                </label>
            }
            _ => {}
        }
        <ActionButton variant={variant} action={action} label={action_label(t, action).unwrap_or_default()} />
    }
}

/// The label form: the service and the package, then the two addresses, folded to a line each while
/// nothing is missing from them. A letter is planned with the order, so it is one button.
#[component(css = ShipmentPage)]
fn BuyLabel<'a>(t: ShipmentsMsg, p: Pilot, viewer: &'a Viewer, screen: &'a ShipmentScreen) -> impl Render {
    let s = &screen.shipment;
    let f = ActionInput::FIELDS;
    let action = ShipmentAction::BuyLabel;
    let sent = screen.sent.as_ref().filter(|i| i.intent == Some(action));
    let letter = s.shipping_plan_snapshot.as_ref().is_some_and(|plan| plan.letter());
    let chosen = sent
        .map(|i| i.service_level.as_str())
        .filter(|v| !v.is_empty())
        .or(s.postage_service_level.as_deref())
        .unwrap_or("GroundAdvantage");
    let sender = s.shipping_origin_snapshot.as_ref().map(|a| address_rows(t, true, Some(a), sent));
    let recipient = address_rows(t, false, s.shipping_destination_snapshot.as_ref(), sent);
    let package = package_rows(t, sent);
    let override_reason = sent.map(|i| i.override_reason.as_str()).unwrap_or_default();
    let line = |address: Option<&AddressSnapshot>| address.map(address_lines).unwrap_or_default().join(", ");
    let (from, to) = (line(s.shipping_origin_snapshot.as_ref()), line(s.shipping_destination_snapshot.as_ref()));
    html! {
        <section
            class={(Panel, Surface { elevation: Elevation::Elevated })}
            data-surface-role="buy-label"
            aria-labelledby="shipment-label"
        >
            <h2 id="shipment-label" class={PartTitle {}}>{p.shipment_buy_title()}</h2>
            <ActionForm p={p} viewer={viewer} id={&s.shipment_id} writes={screen.outcome.writes()}>
                if letter {
                    <div>
                        <p class={Strong}>{t.detail_letter_mailpiece()}</p>
                        <p class={Muted}>{t.detail_letter_mailpiece_description()}</p>
                    </div>
                    <input type="hidden" name={f.service_level} value="First">
                    <ActionButton
                        variant={ButtonVariant::Primary}
                        action={action}
                        label={t.detail_purchase_letter_mail_label()}
                    />
                } else {
                    <label class={Field}>
                        <span>{t.detail_usps_service()}</span>
                        <select class={Select {}} name={f.service_level} required>
                            for (value, words) in services(t) {
                                <option value={value} selected={value == chosen}>{words}</option>
                            }
                        </select>
                    </label>
                    <fieldset class={Group}>
                        <legend>{p.shipment_buy_package()}</legend>
                        <Inputs rows={&package} />
                    </fieldset>
                    <div class={Addresses}>
                        if let Some(sender) = &sender {
                            <AddressFields
                                p={p}
                                title={p.shipment_buy_from()}
                                line={&from}
                                rows={sender}
                                changed={sent.is_some()}
                            />
                        }
                        <AddressFields p={p} title={p.shipment_buy_to()} line={&to} rows={&recipient} changed={sent.is_some()} />
                    </div>
                    <label class={Field}>
                        <span>{t.detail_override_reason()}</span>
                        <textarea class={Textarea {}} name={f.override_reason} rows="2" aria-describedby="address-reason">
                            {override_reason}
                        </textarea>
                        <span id="address-reason" class={Muted}>{p.shipment_buy_reason_hint()}</span>
                    </label>
                    <ActionButton variant={ButtonVariant::Primary} action={action} label={t.detail_purchase_usps_label()} />
                }
            </ActionForm>
        </section>
    }
}

/// An address of the label form under its one line, open when a field it needs is empty or a
/// refused form changed it. While a needed field is empty the stylesheet keeps the fields in sight.
#[component(css = ShipmentPage)]
fn AddressFields<'a>(p: Pilot, title: &'a str, line: &'a str, rows: &'a [Entry], changed: bool) -> impl Render {
    let missing = rows.iter().any(|(_, _, value, required, _)| *required && value.trim().is_empty());
    html! {
        <details class={(Accordion {}, AddressGroup)} open={missing || changed}>
            <summary>
                <span class={AddressLine}>
                    <span class={Strong}>{title}</span>
                    if !line.is_empty() {
                        <span class={Muted}>{line}</span>
                    }
                    <span class={Missing}>{p.shipment_buy_missing()}</span>
                </span>
            </summary>
            <Inputs rows={rows} />
        </details>
    }
}

/// Text fields, two to a row from 48rem.
#[component(css = ShipmentPage)]
fn Inputs<'a>(rows: &'a [Entry]) -> impl Render {
    html! {
        <div class={Fields}>
            for (words, name, value, required, kind) in rows {
                <label class={Field}>
                    <span>{*words}</span>
                    if *kind == "number" {
                        <input
                            class={Input {}}
                            type="number"
                            name={*name}
                            value={value}
                            required={*required}
                            min="0.1"
                            step="0.1"
                            inputmode="decimal"
                        >
                    } else {
                        <input class={Input {}} type={*kind} name={*name} value={value} required={*required}>
                    }
                </label>
            }
        </div>
    }
}

/// An action's button.
#[component(css = ShipmentPage)]
fn ActionButton(variant: ButtonVariant, action: ShipmentAction, label: &'static str) -> impl Render {
    html! {
        <button
            type="submit"
            class={Button { variant, size: ButtonSize::Md }}
            name={ActionInput::FIELDS.intent}
            value={action_value(action)}
        >
            {label}
        </button>
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_shipment_that_stopped_has_no_next_step() {
        assert_eq!(finished("packing"), Some(0));
        assert_eq!(finished("label-attached"), Some(1));
        assert_eq!(finished("delivered"), Some(3));
        for stopped in ["cancelled", "returned", "exception", "a-status-added-later"] {
            assert_eq!(finished(stopped), None, "{stopped}");
        }
    }

    #[test]
    fn a_shipment_whose_order_was_cancelled_says_so_before_its_status() {
        use corten::i18n::Messages as _;
        let (p, clock) = (Pilot::for_locale("en"), Clock::written_in(None));
        let packed = ShipmentDetail { status: "label-attached".into(), ..Default::default() };
        let says = |next| said(clock, p, &packed, Side::Seller, next).unwrap();
        assert!(says(Some(ShipmentAction::VoidLabel)).starts_with("The order was cancelled. Void the label"));
        assert!(says(Some(ShipmentAction::CancelShipment)).starts_with("The order was cancelled. Don’t send"));
        assert_eq!(says(Some(ShipmentAction::Dispatch)), "Mark it shipped once the carrier has it.");
        assert_eq!(said(clock, p, &packed, Side::Seller, None), None, "a label being voided is not one to send");
        assert_eq!(said(clock, p, &packed, Side::Buyer, None).unwrap(), "It’s packed and labeled. The seller sends it next.");
    }

    #[test]
    fn only_a_usps_number_links_to_its_carriers_page() {
        let sent = |carrier: Option<&str>, number: Option<&str>| ShipmentDetail {
            carrier_name: carrier.map(str::to_owned),
            tracking_identifier: number.map(str::to_owned),
            ..Default::default()
        };
        assert_eq!(
            tracking_page(&sent(Some("USPS"), Some("9400 1&x"))).as_deref(),
            Some("https://tools.usps.com/go/TrackConfirmAction?tLabels=9400%201%26x")
        );
        assert_eq!(tracking_page(&sent(Some("UPS"), Some("1Z"))), None);
        assert_eq!(tracking_page(&sent(None, Some("1Z"))), None);
        assert_eq!(tracking_page(&sent(Some("USPS"), None)), None);
    }

    #[test]
    fn a_void_the_carrier_has_not_answered_is_told_until_the_refund_shows() {
        let p = Pilot::for_locale("en");
        let operation = |kind: &str, status: &str| PostageOperation {
            operation_kind: kind.into(),
            status: status.into(),
            ..Default::default()
        };
        let told_of = |status: &str, label: &str, operations: Vec<PostageOperation>| {
            let shipment = ShipmentDetail {
                status: status.into(),
                label_status: label.into(),
                postage_label_operations: operations,
                ..Default::default()
            };
            void_unanswered(p, &shipment)
        };
        let told = |status: &str, label: &str, operation| told_of(status, label, vec![operation]);
        let lost = || operation("void-label", "ambiguous");
        assert_eq!(told("label-attached", "purchased", lost()), Some(p.shipment_refund_checking()));
        let gone = || PostageOperation {
            closed_reason: Some("postage-account-changed".into()),
            ..operation("void-label", "failed-safe")
        };
        assert_eq!(told("label-attached", "purchased", gone()), Some(p.shipment_refund_account_changed()));
        // The earlier label's void says nothing about the one bought since, listed newest first.
        let bought = || operation("purchase-usps-label", "effect-applied");
        assert_eq!(told_of("label-attached", "purchased", vec![bought(), gone(), bought()]), None);
        let unused = operation("orphan-label-void", "effect-applied");
        assert_eq!(
            told_of("label-attached", "purchased", vec![unused, gone(), bought()]),
            Some(p.shipment_refund_account_changed())
        );
        // Another press of Void while the first is unanswered is refused, and leaves the notice.
        let refused =
            PostageOperation { closed_reason: Some("active-target-conflict".into()), ..operation("void-label", "failed-safe") };
        assert_eq!(told_of("label-attached", "purchased", vec![refused, lost(), bought()]), Some(p.shipment_refund_checking()));
        // Once the answer is known the shipment's own refund says it.
        assert_eq!(told("awaiting-label", "void-requested", lost()), None);
        assert_eq!(told("label-attached", "purchased", operation("void-label", "effect-applied")), None);
        assert_eq!(told("label-attached", "purchased", operation("purchase-usps-label", "ambiguous")), None);
        // The package is on its way with the label.
        assert_eq!(told("dispatched", "purchased", lost()), None);
    }
}
