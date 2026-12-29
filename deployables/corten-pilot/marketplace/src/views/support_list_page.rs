//! The account's support page (Platform Operations' `SupportRequestListPage`): the header, what the
//! last post said, Report a problem (the intake's three steps for an order, or where to start
//! one), the buyer's and the seller's cases with their resolution's progress, and what usually
//! happens for each problem. A side without cases is left out while the other has some.
//!
//! The intake's first two steps are GET forms to the page (a step and its choices are the
//! address); the last posts the address with the photos. The affected items are corten-ui's
//! `CheckboxGroup`, so with its script the browser stops Continue with no item at the group
//! (todd-skelton/corten#272); without it, Continue with no item draws the items step again and
//! says so, as the server always checks. A table is a list of cards on a phone, each cell with its
//! column's name, and a table from 48rem.
use std::time::SystemTime;

use corten::{
    i18n::{Currency, parse_timestamp},
    prelude::*,
};
use corten_ui::CheckboxGroup;
use platform::{
    buttons::{outline, primary},
    callout::Callout,
    fold::FoldLine,
    heading::{HeadStack, PageTitle, PartTitle},
    theme::gap_2,
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        checkboxes::Checkboxes,
        empty_state::EmptyState,
        stack::{Gap, Stack as KitStack},
    },
};

use super::{on_marketplace, on_public, order_page::display_reference, product_options::options_text, support_page};
use crate::{
    api::{
        CustomerRemedyStatus, RemedyState, ReturnEnding, ReturnNextStep, ReturnShipping, ReturnStage, SupportCaseRow,
        SupportFlowSummary,
    },
    app::url,
    clock::Clock,
    support::{Role, countdown, terminal},
    support_list::{Intake, OpenInput, PICTURES, Photos, Step, SupportListScreen, checklist},
    text::SupportMsg,
};

/// The case already open for the order, where View existing case goes.
#[derive(Id)]
pub struct ExistingCaseId;

/// An amount the API sent in `currency` (`formatMoney`), or as it came.
fn money(t: SupportMsg, amount: &str, currency: &str) -> String {
    let currency = if currency.trim().is_empty() { "USD" } else { currency.trim() };
    match (platform::money::decimal(amount), Currency::parse(currency)) {
        (Some(amount), Some(currency)) => t.money(amount, currency).to_string(),
        _ => amount.to_owned(),
    }
}

/// Whether a case with `status` waits on `role`.
fn waits_on(status: &str, role: Role) -> bool {
    matches!((status, role), ("waiting-on-buyer", Role::Buyer) | ("waiting-on-seller", Role::Seller))
}

/// A case's status as `role` reads it, and its badge's tone: the one that waits on them stands out.
pub(super) fn case_status(t: SupportMsg, status: &str, role: Role) -> (&'static str, BadgeTone) {
    match status {
        _ if waits_on(status, role) => (t.list_status_waiting_on_you(), BadgeTone::Warning),
        "resolved" | "closed" => (support_page::status(t, status), BadgeTone::Success),
        _ => (support_page::status(t, status), BadgeTone::Neutral),
    }
}

/// A code without a label, in words: `ready-for-fulfillment` is Ready for fulfillment.
fn words(code: &str) -> String {
    let mut text = code.replace(['-', '_'], " ");
    if let Some(first) = text.get_mut(..1) {
        first.make_ascii_uppercase();
    }
    text
}

/// A case's problem: its flow's title.
fn issue(flows: &[SupportFlowSummary], flow_type: &str) -> String {
    flows.iter().find(|f| f.flow_type == flow_type).map_or_else(|| words(flow_type), |f| f.title.clone())
}

/// A case's outcome (`resolutionLabel`).
pub(super) fn resolution(t: SupportMsg, resolution: &str) -> String {
    match resolution {
        "full-refund" => t.resolution_full_refund(),
        "partial-refund" => t.resolution_partial_refund(),
        "return-for-refund" => t.resolution_return_for_refund(),
        "replacement" => t.resolution_replacement(),
        "cancel-order" => t.resolution_cancel_order(),
        "no-action" => t.resolution_no_action(),
        "support-reviewed" => t.resolution_support_reviewed(),
        other => return words(other),
    }
    .to_owned()
}

/// What a flow usually ends with.
fn usual_outcome(t: SupportMsg, flow: &SupportFlowSummary) -> String {
    match flow.default_resolution.as_str() {
        "support-reviewed" => t.list_support_decides().to_owned(),
        outcome => resolution(t, outcome),
    }
}

/// A flow's seller response window, or support's.
fn window(t: SupportMsg, flow: &SupportFlowSummary) -> String {
    match flow.seller_response_hours {
        Some(hours) => t.list_hours(hours).to_string(),
        None => t.list_support_owned().to_owned(),
    }
}

/// The page.
#[component(css)]
pub fn SupportListPage<'a>(t: SupportMsg, p: Pilot, clock: Clock, screen: &'a SupportListScreen) -> impl Render {
    let said = &screen.said;
    let opened = screen.ask.opened.as_deref().filter(|o| !o.is_empty());
    let none = screen.buyer.is_empty() && screen.seller.is_empty();
    html! {
        <header class={(HeadStack {}, Header)}>
            <h1 class={PageTitle {}}>{t.list_title()}</h1>
            <p class={Muted}>{t.list_description()}</p>
        </header>
        <div class={Notices} role="status" aria-live="polite">
            if let Some(opened) = opened {
                <div class={Callout::SUCCESS}>
                    <p class={Strong}>{t.list_open_success(&display_reference(opened))}</p>
                </div>
            }
            if let Some(error) = &said.error {
                <div class={Callout::DANGER} tabindex="-1" autofocus>
                    <p class={Strong}>{error}</p>
                    match said.photos {
                        Some(Photos::ChooseAgain) => { <p>{t.list_photos_choose_again()}</p> }
                        Some(Photos::StartAgain) => { <p>{t.list_photos_send_again()}</p> }
                        None => {}
                    }
                </div>
            }
            if let Some(error) = &screen.lookup_error {
                <div class={Callout::DANGER}>
                    <p class={Strong}>{error}</p>
                </div>
            }
            if let Some(recovery) = &said.open {
                <div class={Callout::WARNING}>
                    <h2 class={PartTitle {}} tabindex="-1" autofocus={said.error.is_none()}>{t.attempt_check_before_retry()}</h2>
                    <p>{t.attempt_ambiguous()}</p>
                    <form
                        method="post"
                        action={url::SupportList { ask: screen.ask.at(Step::Review) }}
                        enctype="multipart/form-data"
                    >
                        <input type="hidden" name={OpenInput::FIELDS.intent} value="check-status">
                        <input type="hidden" name={OpenInput::FIELDS.account} value={&screen.account}>
                        <input type="hidden" name={OpenInput::FIELDS.check_attempt} value={&recovery.attempt}>
                        <input type="hidden" name={OpenInput::FIELDS.check_hash} value={&recovery.hash}>
                        <button type="submit" class={primary()}>{t.attempt_check_status()}</button>
                    </form>
                </div>
            }
        </div>
        <section class={Section} aria-labelledby="support-open-title">
            <div class={Tight}>
                <h2 id="support-open-title" class={PartTitle {}}>{t.list_open_title()}</h2>
                // Where to start one is for who has not: with an order chosen, the steps say what is next.
                if screen.intake.is_none() {
                    <p class={Muted}>{t.list_open_description()}</p>
                }
            </div>
            match &screen.intake {
                Some(intake) => { <IntakePanel t={t} screen={screen} intake={intake} /> }
                None => {
                    <div class={Card}>
                        <p>{t.list_intake_from_order()}</p>
                        <p class={Row}>
                            <a class={primary()} href={url::Purchases::default()}>{t.list_intake_purchases()}</a>
                            <a class={outline()} href={url::Sales::default()}>{t.list_intake_sales()}</a>
                        </p>
                    </div>
                }
            }
        </section>
        if screen.cases_unread {
            <section class={Section} aria-labelledby="support-cases-title">
                <h2 id="support-cases-title" class={PartTitle {}}>{t.list_cases()}</h2>
                <p>{t.list_cases_unread()} " " <a class={Link} href={url::SupportList::default()}>{t.list_cases_reload()}</a></p>
            </section>
        } else if none {
            <section class={Section} aria-labelledby="support-cases-title">
                <h2 id="support-cases-title" class={PartTitle {}}>{t.list_cases()}</h2>
                <EmptyState title={t.list_no_requests()}>
                    <p class={Muted}>{t.list_no_requests_description()}</p>
                </EmptyState>
            </section>
        }
        if !screen.buyer.is_empty() {
            <section class={Section} aria-labelledby="support-buyer-title">
                <h2 id="support-buyer-title" class={PartTitle {}}>{t.list_buyer_requests()}</h2>
                <CaseTable t={t} p={p} clock={clock} rows={&screen.buyer} flows={&screen.flows} role={Role::Buyer} now={screen.now} />
            </section>
        }
        if !screen.seller.is_empty() {
            <section class={Section} aria-labelledby="support-seller-title">
                <h2 id="support-seller-title" class={PartTitle {}}>{t.list_seller_requests()}</h2>
                <CaseTable t={t} p={p} clock={clock} rows={&screen.seller} flows={&screen.flows} role={Role::Seller} now={screen.now} />
            </section>
        }
        <section class={Section} aria-labelledby="support-flows-title">
            <div class={Tight}>
                <h2 id="support-flows-title" class={PartTitle {}}>{t.list_available_flows()}</h2>
                <p class={Muted}>{t.list_available_flows_description()}</p>
            </div>
            <FoldLine title={t.list_available_flows_show()} open={false}>
                <table class={Table}>
                    <thead>
                        <tr>
                            <th scope="col">{t.list_flow()}</th>
                            <th scope="col">{t.list_default_outcome()}</th>
                            <th scope="col">{t.list_response_window()}</th>
                        </tr>
                    </thead>
                    <tbody>
                        for flow in &screen.flows {
                            <tr>
                                <td><span class={Strong}>{&flow.title}</span></td>
                                <td data-label={t.list_default_outcome()}>{usual_outcome(t, flow)}</td>
                                <td data-label={t.list_response_window()}>{window(t, flow)}</td>
                            </tr>
                        }
                    </tbody>
                </table>
            </FoldLine>
        </section>
    }
}

/// The buyer's or the seller's cases (`SupportRequestTable`), at least one.
#[component(css = SupportListPage)]
fn CaseTable<'a>(
    t: SupportMsg,
    p: Pilot,
    clock: Clock,
    rows: &'a [SupportCaseRow],
    flows: &'a [SupportFlowSummary],
    role: Role,
    now: SystemTime,
) -> impl Render {
    html! {
        <table class={(Table, Cases)}>
            <thead>
                <tr>
                    <th scope="col">{t.list_case()}</th>
                    <th scope="col">{t.list_status()}</th>
                    <th scope="col">{t.list_next_deadline()}</th>
                    <th scope="col">{t.list_resolution()}</th>
                </tr>
            </thead>
            <tbody>
                for row in rows {
                    <CaseRow t={t} p={p} clock={clock} row={row} flows={flows} role={role} now={now} />
                }
            </tbody>
        </table>
    }
}

/// A case in a side's list. Urgent is said to the one the case waits on, the checklist while
/// something on it is left to do, and the deadline as how long is left before its date.
#[component(css = SupportListPage)]
fn CaseRow<'a>(
    t: SupportMsg,
    p: Pilot,
    clock: Clock,
    row: &'a SupportCaseRow,
    flows: &'a [SupportFlowSummary],
    role: Role,
    now: SystemTime,
) -> impl Render {
    let reference = if row.display_reference.is_empty() { &row.support_request_id } else { &row.display_reference };
    let (done, required) = checklist(row);
    let (status, tone) = case_status(t, &row.status, role);
    let over = terminal(&row.status);
    let urgent = row.priority == "urgent" && !over && waits_on(&row.status, role);
    let left = row.next_deadline.as_deref().and_then(parse_timestamp).filter(|_| !over).map(|due| countdown(due, now));
    html! {
        <tr>
            <td>
                <div class={Tight}>
                    <a class={(Link, Strong)} href={url::SupportCase { id: &row.support_request_id, place: Default::default() }}>
                        {issue(flows, &row.flow_type)} " " <span class={Reference}>{reference}</span>
                    </a>
                    <span class={(Small, Muted)}>{t.list_order_reference(&display_reference(&row.order_id))}</span>
                </div>
            </td>
            <td data-label={t.list_status()}>
                <div class={Tight}>
                    <p class={Row}>
                        <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{status}</span>
                        if urgent {
                            <span class={Badge { tone: BadgeTone::Destructive, emphasis: BadgeEmphasis::Soft }}>
                                {t.list_urgent()}
                            </span>
                        }
                    </p>
                    if done < required && !over {
                        <span class={(Small, Muted)}>
                            {t.list_checklist_summary(crate::text::support_msg::ListChecklistSummary { satisfied: done, required })}
                        </span>
                    }
                </div>
            </td>
            <td data-label={t.list_next_deadline()}>
                match left {
                    Some(c) => {
                        <div class={Tight}>
                            <span class={Strong}>
                                if c.overdue {
                                    {t.deadline_overdue(crate::text::support_msg::DeadlineOverdue { value: c.value, unit: c.unit })}
                                } else {
                                    {t.deadline_due(crate::text::support_msg::DeadlineDue { value: c.value, unit: c.unit })}
                                }
                            </span>
                            <span class={(Small, Muted)}>
                                {row.next_deadline.as_deref().map_or_else(|| t.list_not_applicable().to_owned(), |at| clock.moment(at))}
                            </span>
                        </div>
                    }
                    None => {
                        {row.next_deadline.as_deref().map_or_else(|| t.list_not_applicable().to_owned(), |at| clock.moment(at))}
                    }
                }
            </td>
            <td data-label={t.list_resolution()}>
                if row.customer_remedy_status.is_none() && row.return_shipping.is_none() {
                    <span class={Muted}>{if over { t.list_resolution_in_case() } else { t.list_resolution_none() }}</span>
                } else {
                    <div class={(KitStack { gap: Gap::App }, gap_2(), Stack)}>
                        if let Some(status) = &row.customer_remedy_status {
                            <RemedyStatus t={t} status={status} role={role} ended={row.return_ending.is_some()} />
                        }
                        if let Some(ending) = &row.return_ending {
                            <EndedReturn t={t} clock={clock} ending={ending} order={&row.order_id} role={role} />
                        } else if let Some(shipping) = &row.return_shipping {
                            <ReturnShippingStatus t={t} clock={clock} shipping={shipping} role={role} />
                        }
                        if let Some(by) = row.check_by().filter(|_| role == Role::Seller) {
                            <p class={(Small, Strong)}>{p.support_check_list_by(&clock.moment(by))}</p>
                        }
                    </div>
                }
            </td>
        </tr>
    }
}

/// The state's title and tone, and whether it is the end.
fn remedy_title(t: SupportMsg, state: RemedyState) -> (&'static str, BadgeTone) {
    match state {
        RemedyState::Proposed => (t.remedy_state_proposed(), BadgeTone::Neutral),
        RemedyState::AwaitingCoverage => (t.remedy_state_awaiting_coverage(), BadgeTone::Warning),
        RemedyState::LabelReady => (t.remedy_state_label_ready(), BadgeTone::Warning),
        RemedyState::InTransit => (t.remedy_state_in_transit(), BadgeTone::Neutral),
        RemedyState::AwaitingIntake => (t.remedy_state_awaiting_intake(), BadgeTone::Neutral),
        RemedyState::RefundSubmitted => (t.remedy_state_refund_submitted(), BadgeTone::Neutral),
        RemedyState::RefundConfirmed => (t.remedy_state_refund_confirmed(), BadgeTone::Success),
        RemedyState::ReconciliationPending => (t.remedy_state_reconciliation_pending(), BadgeTone::Neutral),
        RemedyState::Completed => (t.remedy_state_completed(), BadgeTone::Success),
        RemedyState::Expired => (t.remedy_state_expired(), BadgeTone::Destructive),
        RemedyState::CarrierException => (t.remedy_state_carrier_exception(), BadgeTone::Destructive),
        RemedyState::RefundFailure => (t.remedy_state_refund_failure(), BadgeTone::Destructive),
        RemedyState::ManualReview => (t.remedy_state_manual_review(), BadgeTone::Warning),
        RemedyState::ReturnEnded => (t.remedy_state_return_ended(), BadgeTone::Warning),
        RemedyState::InProgress => (t.remedy_state_in_progress(), BadgeTone::Neutral),
    }
}

/// What the remedy gives, in the role's words (`outcomeCopy`).
fn outcome(t: SupportMsg, status: &CustomerRemedyStatus) -> String {
    let amount = money(t, &status.amount, &status.currency_code);
    let seller = money(t, &status.seller_amount, &status.allocation_currency_code);
    let platform = money(t, &status.platform_amount, &status.allocation_currency_code);
    match status.outcome.as_str() {
        "underReview" => t.remedy_outcome_under_review(&amount).to_string(),
        "fullRefund" => t.remedy_outcome_full_refund(&amount).to_string(),
        "partialRefund" => t.remedy_outcome_partial_refund(&amount).to_string(),
        "sellerFunded" => t.remedy_seller_allocation_seller_funded(&seller).to_string(),
        "completedCovered" => t
            .remedy_seller_allocation_completed_covered(crate::text::support_msg::RemedySellerAllocationCompletedCovered {
                seller_amount: &seller,
                platform_amount: &platform,
            })
            .to_string(),
        _ => t
            .remedy_seller_allocation_covered(crate::text::support_msg::RemedySellerAllocationCovered {
                seller_amount: &seller,
                platform_amount: &platform,
            })
            .to_string(),
    }
}

/// What the buyer is told about coverage (`coverageCopy`).
fn coverage(t: SupportMsg, status: &CustomerRemedyStatus) -> Option<String> {
    match status.coverage.as_deref() {
        Some("full") => Some(t.remedy_coverage_full().to_owned()),
        Some("partial") => {
            Some(t.remedy_coverage_partial(&money(t, &status.platform_amount, &status.allocation_currency_code)).to_string())
        }
        _ => None,
    }
}

/// Where the item goes back to (`returnCopy`).
fn return_copy(t: SupportMsg, status: &CustomerRemedyStatus, role: Role) -> &'static str {
    match (status.return_directive.as_deref(), role) {
        (Some("return-to-platform"), Role::Buyer) => t.remedy_return_buyer_platform(),
        (Some("return-to-platform"), _) => t.remedy_return_seller_platform(),
        (Some("return-to-seller"), Role::Buyer) => t.remedy_return_buyer_seller(),
        (Some("return-to-seller"), _) => t.remedy_return_seller_seller(),
        _ => t.remedy_return_none(),
    }
}

/// When the refund can be submitted (`refundTimingCopy`).
pub(super) fn refund_timing(t: SupportMsg, status: &CustomerRemedyStatus) -> &'static str {
    match status.refund_trigger.as_deref() {
        Some("carrier-accepted") => t.remedy_refund_timing_carrier_accepted(),
        Some("delivered") => t.remedy_refund_timing_delivered(),
        Some("facility-intake") => t.remedy_refund_timing_intake(),
        Some("operator-release") => t.remedy_refund_timing_review(),
        _ => t.remedy_refund_timing_immediate(),
    }
}

/// What the role does next (`nextActionCopy`).
fn next_action(t: SupportMsg, status: &CustomerRemedyStatus) -> Option<&'static str> {
    Some(match status.next_action.as_deref()? {
        "ship" => t.remedy_next_action_ship(),
        "waitForLabel" => t.remedy_next_action_wait_for_label(),
        "followSupport" => t.remedy_next_action_follow_support(),
        "refundFailure" => t.remedy_next_action_refund_failure(),
        _ => t.remedy_next_action_none(),
    })
}

/// A case's remedy as its buyer or seller sees it (`CustomerRemedyStatus`), from the list read's
/// projection.
#[component(css = SupportListPage)]
pub(super) fn RemedyStatus<'a>(t: SupportMsg, status: &'a CustomerRemedyStatus, role: Role, ended: bool) -> impl Render {
    let (title, tone) = remedy_title(t, status.state);
    // Once the return ended nothing moves any more, unless a refund is proposed that asks for no return.
    let over = status.state == RemedyState::ReturnEnded || ended && status.return_directive.as_deref() != Some("no-return");
    html! {
        <div class={(KitStack { gap: Gap::App }, gap_2(), Stack)}>
            <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{title}</span>
            <p class={(Small, Strong)}>{outcome(t, status)}</p>
            if let Some(next) = next_action(t, status).filter(|_| !status.terminal) {
                <div class={Next}>
                    <p class={(Small, Muted)}>{t.remedy_next_action_label()}</p>
                    <p class={(Small, Strong)}>{next}</p>
                </div>
            }
            <FoldLine title={t.remedy_details()} open={false}>
                <div class={Tight}>
                    if let Some(coverage) = coverage(t, status) {
                        <p class={Small}>{coverage}</p>
                    }
                    if status.no_fault_finding {
                        <p class={(Small, Muted)}>{t.remedy_coverage_no_fault_finding()}</p>
                    }
                    if !over {
                        <p class={(Small, Muted)}>{return_copy(t, status, role)}</p>
                        <p class={(Small, Muted)}>{refund_timing(t, status)}</p>
                    }
                    <a class={(Link, Small)} href={&on_public("/help/buying/order-protection#platform-covered-resolutions")}>
                        {t.remedy_policy_link()}
                    </a>
                </div>
            </FoldLine>
        </div>
    }
}

/// What an ended return is called.
pub(super) fn ending_title(t: SupportMsg, ending: &ReturnEnding) -> &'static str {
    if ending.reason == "label-failed" { t.ending_title_label_failed() } else { t.ending_title() }
}

/// Why it ended, in the role's words.
pub(super) fn ending_reason(t: SupportMsg, clock: Clock, ending: &ReturnEnding, role: Role) -> String {
    let by = || clock.moment(&ending.ship_by_deadline_at);
    match (ending.reason.as_str(), role) {
        ("label-failed", Role::Buyer) => t.ending_buyer_label_failed().to_owned(),
        ("label-failed", _) => t.ending_seller_label_failed().to_owned(),
        ("no-label", Role::Buyer) => t.ending_buyer_no_label().to_owned(),
        ("no-label", _) => t.ending_seller_no_label().to_owned(),
        ("not-shipped", Role::Buyer) => t.ending_buyer_not_shipped(&by()).to_string(),
        ("not-shipped", _) => t.ending_seller_not_shipped(&by()).to_string(),
        (_, Role::Buyer) => t.ending_buyer_cancelled().to_owned(),
        _ => t.ending_seller_cancelled().to_owned(),
    }
}

/// What its reader does next, and the link that does it (its address and words).
pub(super) fn ending_next(t: SupportMsg, clock: Clock, ending: &ReturnEnding, order: &str) -> (String, Option<(String, String)>) {
    let report = |flow: &str| {
        let ask =
            crate::support_list::Ask { order_id: Some(order.to_owned()), flow: Some(flow.to_owned()), ..Default::default() };
        url::SupportList { ask }.href().to_string()
    };
    match &ending.next_step {
        None => (t.remedy_next_action_none().to_owned(), None),
        Some(ReturnNextStep::WaitForSupport) => (t.ending_next_wait().to_owned(), None),
        Some(ReturnNextStep::NewerRequest { support_request_id, display_reference }) => {
            let href = url::SupportCase { id: support_request_id, place: Default::default() }.href().to_string();
            (t.ending_next_newer().to_owned(), Some((href, t.ending_next_newer_link(display_reference).to_string())))
        }
        Some(ReturnNextStep::ReportAgain { flow_type, report_by }) => {
            let words = match report_by {
                Some(by) => t.ending_next_report_until(&clock.moment(by)).to_string(),
                None => t.ending_next_report().to_owned(),
            };
            (words, Some((report(flow_type), t.ending_next_report_link().to_owned())))
        }
        Some(ReturnNextStep::AskSupport { flow_type }) => {
            (t.ending_next_ask_support().to_owned(), Some((report(flow_type), t.ending_next_ask_support_link().to_owned())))
        }
    }
}

/// A return that ended without the item (`ReturnEndingStatus`), in place of its label and postage.
#[component(css = SupportListPage)]
fn EndedReturn<'a>(t: SupportMsg, clock: Clock, ending: &'a ReturnEnding, order: &'a str, role: Role) -> impl Render {
    let (next, link) = ending_next(t, clock, ending, order);
    html! {
        <div class={(KitStack { gap: Gap::App }, gap_2(), Stack)}>
            <span class={Badge { tone: BadgeTone::Warning, emphasis: BadgeEmphasis::Soft }}>{ending_title(t, ending)}</span>
            <p class={Small}>{ending_reason(t, clock, ending, role)}</p>
            if role == Role::Buyer {
                <p class={Small}>{t.ending_buyer_refund_not_sent()}</p>
            }
            <p class={(Small, Strong)}>{next}</p>
            if let Some((href, words)) = &link {
                <a class={(Link, Small)} href={href}>{words}</a>
            }
        </div>
    }
}

/// Who the return's postage is taken from.
pub(super) fn postage(t: SupportMsg, shipping: &ReturnShipping) -> String {
    if shipping.cost_payer != "buyer" {
        return t.shipping_seller_pays().to_owned();
    }
    let amount = shipping
        .postage_amount_cents
        .map(|cents| {
            money(
                t,
                &format!("{}.{:02}", cents / 100, (cents % 100).abs()),
                shipping.postage_currency.as_deref().unwrap_or("USD"),
            )
        })
        .unwrap_or_default();
    t.shipping_buyer_pays(&amount).to_string()
}

/// A case's return shipment (`ReturnShippingStatus`).
#[component(css = SupportListPage)]
fn ReturnShippingStatus<'a>(t: SupportMsg, clock: Clock, shipping: &'a ReturnShipping, role: Role) -> impl Render {
    // No label is on its way, so nobody pays for one: it failed, or the return ended before it had one.
    let closed = shipping.label_status == "failed"
        || shipping.label_status == "pending" && matches!(shipping.status.as_str(), "cancelled" | "expired");
    let (tone, label) = match shipping.label_status.as_str() {
        "voided" => (BadgeTone::Neutral, t.shipping_voided()),
        "ready" if shipping.status == "delivered" => (BadgeTone::Success, t.shipping_delivered()),
        "ready" => (BadgeTone::Info, t.shipping_ready()),
        _ if closed => (BadgeTone::Neutral, t.shipping_closed()),
        _ => (BadgeTone::Neutral, t.shipping_pending()),
    };
    let ship_by =
        shipping.ship_by_deadline_at.as_deref().filter(|_| role == Role::Buyer && shipping.stage() == Some(ReturnStage::ToSend));
    let label_url = shipping.label_document_url.as_deref().filter(|_| role == Role::Buyer && shipping.label_status == "ready");
    html! {
        <div class={(KitStack { gap: Gap::App }, gap_2(), Stack)}>
            <p class={(Small, Strong)}>{t.shipping_title()}</p>
            <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{label}</span>
            if let Some(href) = label_url {
                <a class={(Link, Small)} href={&on_marketplace(href)}>{t.shipping_open_label()}</a>
            }
            if let Some(by) = ship_by {
                <p class={Small}>{t.shipping_buyer_ship_by(&clock.moment(by))}</p>
            }
            if let Some(tracking) = &shipping.tracking_identifier {
                <p class={Small}>{t.shipping_tracking(tracking)}</p>
            }
            if !closed {
                <p class={(Small, Muted)}>{postage(t, shipping)}</p>
            }
        </div>
    }
}

/// Report a problem for an order (`SupportRequestOpenPanel`): the case already open for it, or the
/// order and its three steps.
#[component(css = SupportListPage)]
fn IntakePanel<'a>(t: SupportMsg, screen: &'a SupportListScreen, intake: &'a Intake) -> impl Render {
    let order = &intake.order;
    let currency = order.lines.first().map_or("USD", |l| l.currency_code.as_str());
    let current = Step::ALL.iter().position(|s| *s == intake.step).unwrap_or(0);
    let role = if order.opened_by_role == "seller" { Role::Seller } else { Role::Buyer };
    html! {
        if let Some(existing) = order.existing_open_request.as_ref().filter(|_| intake.duplicate) {
            <div class={Callout::WARNING}>
                <p class={Strong}>{t.list_duplicate_title()}</p>
                <p>{t.list_duplicate_description()}</p>
                <p><a class={outline()} href={ExistingCaseId.fragment()}>{t.list_duplicate_view()}</a></p>
            </div>
            <div class={Card} id={ExistingCaseId}>
                <p class={Row}>
                    <a
                        class={(Link, Strong)}
                        href={url::SupportCase { id: &existing.support_request_id, place: Default::default() }}
                    >
                        if existing.display_reference.is_empty() {
                            {&existing.support_request_id}
                        } else {
                            {&existing.display_reference}
                        }
                    </a>
                    <span class={Badge { tone: case_status(t, &existing.status, role).1, emphasis: BadgeEmphasis::Soft }}>
                        {case_status(t, &existing.status, role).0}
                    </span>
                </p>
                <p class={Muted}>{issue(&screen.flows, &existing.flow_type)}</p>
            </div>
        } else {
            <div class={Card}>
                <p class={Row}>
                    <span class={Strong}>{t.list_order_reference(&display_reference(&order.order_id))}</span>
                    <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{words(&order.status)}</span>
                    <span class={Muted}>{money(t, &order.total_amount, currency)}</span>
                </p>
                <ol class={Steps}>
                    for (i, step) in Step::ALL.iter().enumerate() {
                        if i == current {
                            <li data-state="current" aria-current="step">{step_title(t, *step)}</li>
                        } else {
                            <li data-state={if i < current { "complete" } else { "upcoming" }}>{step_title(t, *step)}</li>
                        }
                    }
                </ol>
                match intake.step {
                    Step::Items => { <ItemsStep t={t} intake={intake} /> }
                    Step::Issue => { <IssueStep t={t} intake={intake} /> }
                    Step::Review => { <ReviewStep t={t} screen={screen} intake={intake} /> }
                }
            </div>
        }
    }
}

fn step_title(t: SupportMsg, step: Step) -> &'static str {
    match step {
        Step::Items => t.list_intake_items(),
        Step::Issue => t.list_intake_issue(),
        Step::Review => t.list_intake_review(),
    }
}

/// The address's order and flow, which a step's GET form sends again.
#[component(css = SupportListPage)]
fn Kept<'a>(intake: &'a Intake, flow: bool, lines: bool) -> impl Render {
    html! {
        <input type="hidden" name="orderId" value={&intake.order.order_id}>
        if flow {
            if let Some(flow) = &intake.flow {
                <input type="hidden" name="flow" value={&flow.flow_type}>
            }
        }
        if lines {
            for line in &intake.lines {
                <input type="hidden" name="line" value={line}>
            }
        }
    }
}

/// The affected items (a GET form).
#[component(css = SupportListPage)]
fn ItemsStep<'a>(t: SupportMsg, intake: &'a Intake) -> impl Render {
    let lines = &intake.order.lines;
    html! {
        <form class={Form} method="get" action={url::SupportList::default()}>
            <Kept intake={intake} flow={true} lines={false} />
            <h3 class={PartTitle {}}>{t.list_intake_items()}</h3>
            if lines.is_empty() {
                <div class={Callout::INFO}><p>{t.list_intake_whole_order()}</p></div>
            } else {
                <Checkboxes>
                    <CheckboxGroup legend={t.list_intake_items_label()} missing={t.list_intake_items_description()}>
                        if intake.choose_items {
                            <p id="support-items-hint" class={(Small, Danger)} role="alert">
                                {t.list_intake_items_description()}
                            </p>
                        } else {
                            <p id="support-items-hint" class={(Small, Muted)}>{t.list_intake_items_description()}</p>
                        }
                        for line in lines {
                            <label class={Choice}>
                                <input
                                    type="checkbox"
                                    name="line"
                                    value={&line.line_id}
                                    checked={intake.lines.contains(&line.line_id)}
                                >
                                <span class={Tight}>
                                    <span>
                                        {t.list_intake_item_label(crate::text::support_msg::ListIntakeItemLabel { title: &line.item_title, quantity: line.quantity, amount: &money(t, &line.amount, &line.currency_code) })}
                                    </span>
                                    if let Some(summary) = &options_text(line.product_summary.as_deref()) {
                                        <span class={(Small, Muted)}>{summary}</span>
                                    }
                                </span>
                            </label>
                        }
                    </CheckboxGroup>
                </Checkboxes>
            }
            <div class={End}>
                <button type="submit" class={primary()} name="step" value="issue">{t.list_intake_continue()}</button>
            </div>
        </form>
    }
}

/// The issue (a GET form): the flows the order's party may open.
#[component(css = SupportListPage)]
fn IssueStep<'a>(t: SupportMsg, intake: &'a Intake) -> impl Render {
    let chosen = intake.flow.as_ref().map(|f| f.flow_type.as_str());
    html! {
        <form class={Form} method="get" action={url::SupportList::default()}>
            <Kept intake={intake} flow={false} lines={true} />
            <h3 class={PartTitle {}}>{t.list_intake_issue()}</h3>
            <fieldset class={Plain}>
                <legend class={Strong}>{t.list_intake_issue_label()}</legend>
                for flow in &intake.flows {
                    <label class={Choice}>
                        <input
                            type="radio"
                            name="flow"
                            value={&flow.flow_type}
                            checked={chosen == Some(flow.flow_type.as_str())}
                            required
                        >
                        <span class={Tight}>
                            <span>{&flow.title}</span>
                            <span class={(Small, Muted)}>{&flow.automation_summary}</span>
                        </span>
                    </label>
                }
            </fieldset>
            <div class={End}>
                <button type="submit" class={outline()} name="step" value="items" formnovalidate>
                    {t.list_intake_back()}
                </button>
                <button type="submit" class={primary()} name="step" value="review">{t.list_intake_continue()}</button>
            </div>
        </form>
    }
}

/// The outcome and the photos (the post that opens the case).
#[component(css = SupportListPage)]
fn ReviewStep<'a>(t: SupportMsg, screen: &'a SupportListScreen, intake: &'a Intake) -> impl Render {
    let f = OpenInput::FIELDS;
    let batch = &intake.batch;
    let here = url::SupportList { ask: screen.ask.at(Step::Review) };
    let count = if intake.lines.is_empty() { intake.order.lines.len() } else { intake.lines.len() };
    html! {
        if let Some(flow) = &intake.flow {
            <h3 class={PartTitle {}}>{t.list_intake_review()}</h3>
            <dl class={(Facts, Inset)}>
                <div>
                    <dt>{t.list_issue()}</dt>
                    <dd class={Strong}>{&flow.title}</dd>
                </div>
                <div>
                    <dt>{t.list_default_outcome()}</dt>
                    <dd>{usual_outcome(t, flow)}</dd>
                </div>
                <div>
                    <dt>{t.list_intake_seller_window()}</dt>
                    <dd>{window(t, flow)}</dd>
                </div>
                <div>
                    <dt>{t.list_intake_automatic_outcome()}</dt>
                    <dd>{&flow.automation_summary}</dd>
                </div>
            </dl>
            <p class={Muted}>{t.list_intake_affected_count(count)}</p>
            if let Some(days) = flow.post_delivery_open_window_days {
                <p class={Muted}>{t.list_open_post_delivery_window(days)}</p>
            }
            <p>
                <a class={Link} href={&on_public("/help/buying/order-protection")}>{t.list_order_protection_terms_link()}</a>
            </p>
            <form class={Form} method="post" action={here.clone()} enctype="multipart/form-data">
                <fieldset class={Plain} disabled={!screen.said.writes()}>
                    <input type="hidden" name={f.intent} value="open">
                    <input type="hidden" name={f.account} value={&screen.account}>
                    <input type="hidden" name={f.attempt} value={&batch.attempt}>
                    <input type="hidden" name={f.operation} value={&batch.operation}>
                    <input type="hidden" name={f.uncertain} value={if batch.uncertain { "true" } else { "false" }}>
                    for reference in &batch.refs {
                        <input type="hidden" name={f.refs} value={reference}>
                    }
                    if !batch.refs.is_empty() {
                        <p>{t.list_photos_recovered()}</p>
                    } else if intake.photos {
                        <label class={Field}>
                            <span class={Label}>{t.attachments_add()}</span>
                            <span class={(Small, Muted)}>{t.attachments_description()}</span>
                            <input
                                type="file"
                                name={f.attachments}
                                accept={PICTURES}
                                multiple
                                required
                            >
                        </label>
                    }
                    <div class={End}>
                        <a class={outline()} href={url::SupportList { ask: screen.ask.at(Step::Issue) }}>
                            {t.list_intake_back()}
                        </a>
                        <button type="submit" class={primary()}>{t.list_intake_submit()}</button>
                    </div>
                </fieldset>
            </form>
            if batch.recovered() || screen.said.error.is_some() {
                <form method="post" action={here} enctype="multipart/form-data">
                    <input type="hidden" name={f.intent} value="new-batch">
                    <input type="hidden" name={f.account} value={&screen.account}>
                    <button type="submit" class={outline()}>{t.list_photos_new_batch()}</button>
                </form>
            }
        }
    }
}
