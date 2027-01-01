//! The Sell List (Checkout's `CheckoutSellListPage`): the account gate for a guest, what registration
//! did with the guest's list, the latest seller confirmation, the page still catching up with a
//! write, the readiness notices, each line as a card, the bulk bar and Continue to seller checkout,
//! and the sale checkout summary.
//!
//! Continue posts one form (`SellListFormId`); each line's fields belong to it by their `form`
//! attribute, since each card also has its own forms (Remove, the evidence's). A line's offers and
//! terms fold under its card (`<details>`, where marketplace opens a side sheet), so its offer boxes and
//! its listing fields are in the page, and sent, whether the seller opened it or not. No script:
//! the bulk bar shows once an offer is checked (`:has()`; without it, always), Decline selected asks
//! first in a `<dialog>` its button opens (`command="show-modal"`), and Clear selection resets the form.
//! One column on a phone with the expected payout and Continue in a bar at the bottom; the cards
//! two across from 40rem, the summary beside them from 64rem.
use corten::{
    i18n::{Currency, Decimal},
    prelude::*,
};
use platform::{
    buttons::{ghost, outline, primary},
    callout::{Callout, CalloutBeside},
    heading::{Eyebrow, HeadRow, HeadStack, PageTitle, PartTitle},
    numeric_value::MoneyDisplay,
    theme::gap_3,
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        empty_state::EmptyState,
        phone_summary::PhoneSummary,
        stack::{Gap, Stack as KitStack},
    },
};

use super::{photo_checks::PhotoChecks, printing_line::PrintingLine, product_options::options_text};
use crate::{
    api::{ListingEvidence, OfferReview, SellListConfirmation, SellTerms},
    app::url,
    cart_attempt::State as Attempted,
    clock::Clock,
    listing_new::USD,
    printing::named,
    sell_list::{
        AttemptNotice, Declined, Line, LineForm, LineReadiness, Merged, Pick, ReadinessDetail, ReadinessLabel, Recovery,
        RecoveryLabel, SellListScreen, Surface, support_reference,
    },
    text::{Pilot, SellListMsg},
};

/// Continue to seller checkout's form, which every line's fields belong to.
#[derive(Id, Clone, Copy)]
pub struct SellListFormId;

/// A line's place on the page, which the way to fix it leads to.
#[derive(Id, Clone, Copy)]
pub struct SellListEntryId<'a>(pub &'a str);
/// Decline selected's dialog.
#[derive(Id, Clone, Copy)]
pub struct DeclineDialogId;

fn usd() -> Currency {
    Currency::parse("USD").expect("USD")
}

/// Cents in the request's locale, in US dollars (marketplace's sell list writes every amount so).
fn dollars(t: SellListMsg, cents: i64) -> String {
    t.money(Decimal::new(i128::from(cents), 2), usd()).to_string()
}

/// A total in cents, or not quoted yet when it is not known.
fn total(t: SellListMsg, cents: Option<i64>) -> MoneyDisplay {
    cents.map_or_else(|| MoneyDisplay::Fallback(t.page_not_quoted_yet().to_owned()), |c| MoneyDisplay::Formatted(dollars(t, c)))
}

/// An amount the API sent (`formatMoney`): none is "-", one that is not money as it was sent.
fn amount(t: SellListMsg, amount: Option<&str>) -> MoneyDisplay {
    match amount {
        None => MoneyDisplay::Fallback("-".to_owned()),
        Some(text) => platform::money::cents(text)
            .map_or_else(|| MoneyDisplay::Fallback(text.to_owned()), |c| MoneyDisplay::Formatted(dollars(t, c))),
    }
}

/// An amount from an offer's terms: none is not quoted yet.
fn quoted(t: SellListMsg, amount: Option<&str>) -> MoneyDisplay {
    match amount {
        None => MoneyDisplay::Fallback(t.page_not_quoted_yet().to_owned()),
        some => self::amount(t, some),
    }
}

/// A payout requirement code in words (`payoutRequirementLabel`).
fn requirement(t: SellListMsg, code: &str) -> &'static str {
    match code {
        "provider-onboarding" => t.page_payout_requirement_onboarding(),
        "seller-agreement" => t.page_payout_requirement_agreement(),
        "external_account" | "bank account" => t.page_payout_requirement_bank_account(),
        "individual.verification.document" => t.page_payout_requirement_identity_documents(),
        _ => t.page_payout_requirement_other(),
    }
}

fn cents(amount: Option<&str>) -> i64 {
    amount.and_then(platform::money::cents).unwrap_or(0)
}

fn times(amount: Option<&str>, quantity: u64) -> i64 {
    cents(amount).saturating_mul(i64::try_from(quantity).unwrap_or(i64::MAX))
}

fn percent(t: SellListMsg, bps: i64) -> String {
    t.percent(Decimal::new(i128::from(bps), 4), 2).to_string()
}

/// A shipping allowance: its amount on `basis` cents and its share.
fn allowance(t: SellListMsg, basis: i64, bps: Option<i64>) -> MoneyDisplay {
    match bps {
        None => MoneyDisplay::Fallback("-".to_owned()),
        Some(bps) => MoneyDisplay::Formatted(format!(
            "{} ({})",
            dollars(t, (basis.saturating_mul(bps) + 5_000).div_euclid(10_000)),
            percent(t, bps)
        )),
    }
}

/// A change in cents (`formatMoneyDelta`).
fn delta(t: SellListMsg, cents: i64) -> MoneyDisplay {
    match cents.signum() {
        0 => MoneyDisplay::Fallback(t.page_no_change().to_owned()),
        1 => MoneyDisplay::Formatted(format!("+{}", dollars(t, cents))),
        _ => MoneyDisplay::Formatted(format!("-{}", dollars(t, -cents))),
    }
}

fn buyer(t: SellListMsg, name: Option<&str>) -> String {
    name.map(str::trim).filter(|n| !n.is_empty()).map_or_else(|| t.page_buyer().to_owned(), str::to_owned)
}

fn coverage(t: SellListMsg, code: &str) -> &'static str {
    match code {
        "min-photo-count-unmet" => t.coverage_min_photo_count_unmet(),
        "slot-view-mismatch" => t.coverage_slot_view_mismatch(),
        "slot-dimensions-too-small" => t.coverage_slot_dimensions_too_small(),
        "slot-expired" => t.coverage_slot_expired(),
        "duplicate-source" => t.coverage_duplicate_source(),
        _ => t.coverage_slot_missing(),
    }
}

fn view_label(t: SellListMsg, view: Option<&str>) -> &'static str {
    match view {
        Some("front") => t.page_evidence_view_front(),
        Some("back") => t.page_evidence_view_back(),
        Some("slab") => t.page_evidence_view_slab(),
        Some("condition") => t.page_evidence_view_condition(),
        _ => t.page_evidence_photo(),
    }
}

fn label(t: SellListMsg, label: ReadinessLabel) -> &'static str {
    match label {
        ReadinessLabel::Ready => t.page_ready(),
        ReadinessLabel::EvidenceNeedsAction => t.page_evidence_needs_action(),
        ReadinessLabel::NeedsRefresh => t.page_needs_refresh(),
        ReadinessLabel::NeedsAction => t.page_needs_action(),
    }
}

fn detail(t: SellListMsg, p: Pilot, readiness: &LineReadiness) -> String {
    match &readiness.detail {
        ReadinessDetail::EvidenceUnavailable => t.page_evidence_unavailable().to_owned(),
        ReadinessDetail::Unmet(codes) => codes.iter().map(|c| coverage(t, c)).collect::<Vec<_>>().join(" "),
        ReadinessDetail::StandardPreview => p.sell_list_standard_preview().to_owned(),
        ReadinessDetail::SelectedOffer => t.page_selected_offer_ready_detail().to_owned(),
        ReadinessDetail::SmartMatch(n) => t.page_smart_match_ready_detail(*n as u64).to_string(),
        ReadinessDetail::Fallback => t.page_fallback_listing_ready_detail().to_owned(),
        ReadinessDetail::FallbackForm => t.page_fallback_listing_form_ready_detail().to_owned(),
        ReadinessDetail::OfferTermsNeedRefresh => t.page_offer_terms_need_refresh().to_owned(),
        ReadinessDetail::ChooseSaleAction => t.page_choose_sale_action_before_checkout().to_owned(),
        ReadinessDetail::Message(message) => message.clone(),
    }
}

/// A seller confirmation's status (`formatStatus`); an unknown one with its words capitalized.
pub(crate) fn status(t: SellListMsg, status: &str) -> String {
    let status = if status.trim().is_empty() { "not-attempted" } else { status.trim() };
    let known = match status {
        "accepted-offer" => t.page_latest_confirmation_status_accepted_offer(),
        "accepted-smart-match" => t.page_latest_confirmation_status_accepted_smart_match(),
        "completed" => t.page_latest_confirmation_status_completed(),
        "failed" => t.page_latest_confirmation_status_failed(),
        "handoff-recorded" => t.page_latest_confirmation_status_handoff_recorded(),
        "kept-in-sell-list" => t.page_latest_confirmation_status_kept_in_sell_list(),
        "mixed" => t.page_latest_confirmation_status_mixed(),
        "not-attempted" => t.page_latest_confirmation_status_not_attempted(),
        "partial" => t.page_latest_confirmation_status_partial(),
        "pending-downstream" => t.page_latest_confirmation_status_pending_downstream(),
        "published-listing" => t.page_latest_confirmation_status_published_listing(),
        "skipped" => t.page_latest_confirmation_status_skipped(),
        _ => "",
    };
    if !known.is_empty() {
        return known.to_owned();
    }
    status
        .split('-')
        .filter(|p| !p.is_empty())
        .map(|p| {
            let mut c = p.chars();
            c.next().map_or_else(String::new, |f| f.to_uppercase().chain(c).collect())
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// The page.
#[component(css)]
pub fn SellListPage<'a>(t: SellListMsg, p: Pilot, clock: Clock, screen: &'a SellListScreen) -> impl Render {
    let desk = screen.surface == Surface::DeskOffers;
    let back = format!("{}?registrationReturn=seller-checkout", url::SellList::PATH);
    let register = crate::register::href(&back);
    let sign_in = crate::app::sign_in_back_to(&back).map(|u| u.to_string()).unwrap_or_default();
    let continue_label = if screen.account { t.page_continue_to_seller_checkout() } else { t.page_create_account_to_continue() };
    html! {
        <header class={(HeadRow {}, Header)}>
            <div class={HeadStack {}}>
                if desk {
                    <p class={Eyebrow {}}>{t.page_seller_desk()}</p>
                }
                <h1 class={PageTitle {}}>{if desk { t.page_offers_and_sell_list() } else { t.page_sell_list() }}</h1>
                <p class={Muted}>{t.page_simple_review_description()}</p>
            </div>
        </header>
        <div class={Notices}>
            if !screen.account && !screen.lines.is_empty() {
                <div class={Callout::INFO}>
                    <p class={Strong}>{t.page_account_gate_title()}</p>
                    <p>{t.page_account_gate_description()}</p>
                    <p class={Row}>
                        <a class={primary()} href={&register}>{t.page_create_account()}</a>
                        <a class={outline()} href={&sign_in}>{t.page_sign_in()}</a>
                    </p>
                </div>
            }
            if screen.registration {
                if screen.merged == Some(Merged::Failed) {
                    <div class={Callout::WARNING}>
                        <p class={Strong}>{t.page_registration_return_merge_issue_title()}</p>
                        <p>{t.route_sell_list_request_failed()}</p>
                    </div>
                } else if let Some(Merged::Lines(count)) = screen.merged.filter(|m| matches!(m, Merged::Lines(n) if *n > 0)) {
                    <div class={Callout::SUCCESS}>
                        <p class={Strong}>{t.page_registration_return_merged_title()}</p>
                        <p>{t.page_registration_return_merged_description(count)}</p>
                    </div>
                } else {
                    <div class={Callout::INFO}>
                        <p class={Strong}>{t.page_registration_return_review_title()}</p>
                        <p>{t.page_registration_return_review_description()}</p>
                    </div>
                }
            }
            if let Some(message) = &screen.notice {
                <div class={Callout::WARNING} role="alert" tabindex="-1" autofocus>
                    <p class={Strong}>{t.page_checkout_issue()}</p>
                    <p>{message}</p>
                </div>
            }
            if let Some(attempt) = &screen.attempt {
                <AttemptBanner t={t} p={p} screen={screen} attempt={attempt} />
            }
            <super::AtOrderLimit p={p} limit={screen.order_limit} />
        </div>
        if matches!(screen.recovery, Some(Recovery::Pending | Recovery::ConfirmationPending)) {
            <div class={(Card, Tinted)} role="status">
                <p class={Badges}>
                    <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                        {t.page_sell_list_update_pending()}
                    </span>
                </p>
                <p class={Strong}>{t.page_sell_list_update_pending_title()}</p>
                <p class={Muted}>
                    {if screen.recovery == Some(Recovery::ConfirmationPending) {
                        t.route_seller_confirmation_pending_fresh_write()
                    } else {
                        t.route_sell_list_pending_fresh_write()
                    }}
                </p>
                <p class={Row}>
                    <a class={outline()} href={screen.surface.path()}>{t.page_refresh_sell_list()}</a>
                    if !screen.lines.is_empty() {
                        <button class={primary()} type="button" disabled>{continue_label}</button>
                    }
                </p>
            </div>
        } else if screen.lines.is_empty() && screen.recovery == Some(Recovery::Missing) {
            <EmptyState title={t.page_sell_list_update_missing_title()}>
                <p class={Muted}>{t.route_sell_list_missing_after_fresh_write()}</p>
                <p class={Row}>
                    <a class={outline()} href={screen.surface.path()}>{t.page_refresh_sell_list()}</a>
                    <a class={primary()} href={url::Search::PATH}>{t.page_browse_products()}</a>
                </p>
            </EmptyState>
        } else if screen.lines.is_empty() {
            <EmptyState title={t.page_your_sell_list_is_empty()}>
                <p class={Muted}>{t.page_add_selected_offers_or_products()}</p>
                <p class={Row}><a class={primary()} href={url::Search::PATH}>{t.page_browse_products()}</a></p>
            </EmptyState>
        } else {
            <Review t={t} p={p} clock={clock} screen={screen} continue_label={continue_label} />
        }
        if let Some(confirmation) = &screen.confirmation {
            <ConfirmationPanel t={t} clock={clock} confirmation={confirmation} />
        }
    }
}

/// A line write not known to have applied, or applied in part: what it came to, and the same
/// write to send again (marketplace's `SellListAttemptBoundary`). Decline selected's offers are
/// named by their lines' items, each with what its decline came to.
#[component(css = SellListPage)]
fn AttemptBanner<'a>(t: SellListMsg, p: Pilot, screen: &'a SellListScreen, attempt: &'a AttemptNotice) -> impl Render {
    let title = if attempt.state == Attempted::Partial { t.attempt_partial() } else { t.attempt_ambiguous() };
    let offer = |id: &str| {
        let line = screen.lines.iter().find(|l| l.row.offer_id.as_deref() == Some(id));
        line.map_or_else(|| id.to_owned(), |l| named(&l.row.item_title, l.row.card_variant.as_deref()))
    };
    html! {
        <div class={Callout::WARNING} role="alert" tabindex="-1" autofocus>
            <p class={Strong}>{title}</p>
            if let Some(message) = &attempt.message {
                <p>{message}</p>
            }
            for message in attempt.not_applied.iter().flatten() {
                <p>{message}</p>
            }
            if !attempt.declines.is_empty() {
                <dl class={Facts} aria-label={p.sell_list_results()}>
                    for (id, declined) in &attempt.declines {
                        <div>
                            <dt>{offer(id)}</dt>
                            <dd>
                                {match declined {
                                    Declined::Yes => p.sell_list_declined(),
                                    Declined::Unconfirmed => p.sell_list_unconfirmed(),
                                    Declined::NotSent => p.sell_list_not_sent(),
                                }}
                            </dd>
                        </div>
                    }
                </dl>
            }
            <form class={Row} method="post" action={screen.surface.path()}>
                for (name, value) in &attempt.resend {
                    <input type="hidden" name={name} value={value}>
                }
                <button class={primary()} type="submit">{t.attempt_retry()}</button>
            </form>
        </div>
    }
}

/// The lines, the readiness and the summary.
#[component(css = SellListPage)]
fn Review<'a>(t: SellListMsg, p: Pilot, clock: Clock, screen: &'a SellListScreen, continue_label: &'a str) -> impl Render {
    let totals = screen.totals();
    let blocked = screen.blocked();
    let (recovery_href, recovery) = screen.recovery();
    let renewable = screen.renewable().filter(|_| recovery == RecoveryLabel::Resolve);
    let recovery_label = match recovery {
        RecoveryLabel::SetUpPayouts => t.page_set_up_payouts(),
        RecoveryLabel::Resolve => t.page_resolve_items(),
        RecoveryLabel::KeepSelling => t.page_keep_selling(),
    };
    // A line write not known to have applied holds the page's writes until it is sent again
    // (`SellListAttemptBoundary`).
    let held = screen.attempt.is_some();
    let can = screen.can_continue() && !held;
    let here = screen.surface.path();
    let any_offer = screen.lines.iter().any(|l| !l.picks.is_empty());
    let payout_value = match screen.payout.as_ref().map(|p| p.status.as_str()) {
        _ if !screen.account => t.page_sign_in_required(),
        Some("ready") => t.page_ready(),
        Some("pending") => t.page_payout_verification_pending(),
        Some("restricted") => t.page_payout_restricted(),
        Some(_) => t.page_setup_required(),
        None => t.page_unavailable(),
    };
    let payout_amount = total(t, totals.payout);
    // What a sale adds to the seller's balance is not a payout, which is a transfer to their bank.
    let payout_label = if totals.all_offers { p.sell_list_you_get_all() } else { p.sell_list_you_get() };
    let offer_prices = screen.offer_prices();
    let payout_ready = screen.payout_ready();
    // Each requirement once, in the order Settlement sent them.
    let mut requirements: Vec<&str> = Vec::new();
    for code in screen.payout.iter().flat_map(|p| &p.missing_requirements) {
        let label = requirement(t, code);
        if !requirements.contains(&label) {
            requirements.push(label);
        }
    }
    let held_back = blocked > 0 || !payout_ready;
    html! {
        <form id={SellListFormId} class={Hidden} method="post" action={here}>
            {SubmitKey::field(LineForm::FIELDS.attempt_id)}
        </form>
        <div class={Layout}>
            <div class={Main}>
                <PhoneSummary title={t.page_sale_checkout_summary()} note={None} amount={&payout_amount}>
                    <Summary
                        t={t}
                        p={p}
                        totals={&totals}
                        offer_prices={offer_prices}
                        payout={(!payout_ready).then_some(payout_value)}
                        payout_label={payout_label}
                        payout_amount={&payout_amount}
                    />
                </PhoneSummary>
                if held_back {
                    <div class={Callout::WARNING}>
                        if blocked == 1 {
                            <p class={Strong}>{t.page_some_items_need_action()}</p>
                            <p>{t.page_resolve_one_before_seller_checkout(1u64)}</p>
                        } else if blocked > 0 {
                            <p class={Strong}>{t.page_some_items_need_action()}</p>
                            <p>{t.page_resolve_before_seller_checkout(blocked as u64)}</p>
                        } else {
                            <p class={Strong}>{t.page_offer_acceptance_unavailable()}</p>
                            <p>{t.page_payout_blocks_acceptance()}</p>
                        }
                    </div>
                }
                if screen.account && !payout_ready {
                    <div class={(Callout::WARNING, CalloutBeside {})}>
                        <div class={Tight}>
                            <p class={Strong}>{t.page_payout_setup_required()}</p>
                            <p>
                                {match screen.payout.as_ref().map(|p| p.status.as_str()) {
                                    Some("pending") => t.page_payout_pending_description(),
                                    Some("restricted") => t.page_payout_restricted_description(),
                                    Some(_) => t.page_payout_setup_required_description(),
                                    None => t.page_payout_readiness_unavailable_description(),
                                }}
                            </p>
                            for label in &requirements {
                                <p>{*label}</p>
                            }
                            if screen.review_seller_agreement {
                                <a class={outline()} href={crate::consents::review(screen.surface.key())}>
                                    {p.account_pages_agreements_link()}
                                </a>
                            }
                            if blocked > 0 {
                                <p>{t.page_payout_blocks_acceptance()}</p>
                            }
                        </div>
                        <a class={outline()} href={screen.payout_setup_href()}>{t.page_set_up_payouts()}</a>
                    </div>
                }
                <section class={Section} aria-labelledby="sell-list-items-title">
                    <h2 id="sell-list-items-title" class={PartTitle {}}>{t.page_review_items()}</h2>
                    <ul class={Cards}>
                        for line in &screen.lines {
                            <LineCard
                                t={t}
                                p={p}
                                clock={clock}
                                line={line}
                                surface={screen.surface}
                                selectable={screen.account}
                                held={held}
                            />
                        }
                    </ul>
                </section>
                <div class={Dock}>
                    if any_offer && screen.account {
                        <div class={Bulk}>
                            <p class={Row}>
                                <button
                                    class={primary()}
                                    type="submit"
                                    form={SellListFormId}
                                    name="intent"
                                    value="review-sell-list-checkout"
                                    formnovalidate
                                    disabled={!can}
                                >
                                    {t.page_accept_selected()}
                                </button>
                                <button
                                    class={outline()}
                                    type="button"
                                    command="show-modal"
                                    commandfor={DeclineDialogId}
                                    disabled={held}
                                >
                                    {t.page_decline_selected()}
                                </button>
                                <button class={outline()} type="reset" form={SellListFormId}>
                                    {t.page_clear_selection()}
                                </button>
                            </p>
                            <dialog id={DeclineDialogId} class={Dialog} aria-labelledby="decline-title">
                                <h2 id="decline-title" class={PartTitle {}}>{t.page_decline_selected_title()}</h2>
                                <p class={Muted}>{t.page_decline_selected_description()}</p>
                                <p class={Row}>
                                    <button
                                        class={outline()}
                                        type="button"
                                        command="close"
                                        commandfor={DeclineDialogId}
                                    >
                                        {t.page_decline_selected_cancel()}
                                    </button>
                                    <button
                                        class={primary()}
                                        type="submit"
                                        form={SellListFormId}
                                        name="intent"
                                        value="decline-sell-list-offers"
                                        formnovalidate
                                    >
                                        {t.page_decline_selected()}
                                    </button>
                                </p>
                            </dialog>
                        </div>
                    }
                    <div class={Cta}>
                        <p class={Total}>
                            <span class={Big}>{&payout_amount}</span>
                            <span class={Hint}>{payout_label}</span>
                        </p>
                        <button
                            class={primary()}
                            type="submit"
                            form={SellListFormId}
                            name="intent"
                            value="review-sell-list-checkout"
                            disabled={!can}
                        >
                            {continue_label}
                        </button>
                        // A phone has no summary column, so the way forward sits under the button it explains.
                        if !can {
                            <RecoveryLink line={renewable} href={&recovery_href} label={recovery_label} dock={true} />
                        }
                    </div>
                </div>
            </div>
            <aside class={Aside} aria-label={t.page_sale_checkout_summary()}>
                <div class={Card}>
                    <h2 class={PartTitle {}}>{t.page_sale_checkout_summary()}</h2>
                    <Summary
                        t={t}
                        p={p}
                        totals={&totals}
                        offer_prices={offer_prices}
                        payout={(!payout_ready).then_some(payout_value)}
                        payout_label={payout_label}
                        payout_amount={&payout_amount}
                    />
                    <button
                        class={primary()}
                        type="submit"
                        form={SellListFormId}
                        name="intent"
                        value="review-sell-list-checkout"
                        disabled={!can}
                    >
                        {continue_label}
                    </button>
                    <RecoveryLink line={renewable} href={&recovery_href} label={recovery_label} dock={false} />
                </div>
            </aside>
        </div>
    }
}

/// The other way forward: to `line` when it is put right on this page, else to `href`. The phone's
/// is in the dock.
#[component(css = SellListPage)]
fn RecoveryLink<'a>(line: Option<&'a Line>, href: &'a str, label: &'a str, dock: bool) -> impl Render {
    let mark = dock.then_some("");
    html! {
        if let Some(line) = line {
            <a class={outline()} href={SellListEntryId(&line.row.line_id).fragment()} data-sell-list-recovery={mark}>{label}</a>
        } else {
            <a class={outline()} href={href} data-sell-list-recovery={mark}>{label}</a>
        }
    }
}

/// The sale checkout summary (marketplace's `PriceBreakdown`). The money rows above the total add
/// up to it: the offers at their prices (`offer_prices`, known only when they do add up) less the
/// sales fees. What new listings would bring is not part of that sum, so it stands below it.
#[component(css = SellListPage)]
fn Summary<'a>(
    t: SellListMsg,
    p: Pilot,
    totals: &'a crate::sell_list::Totals,
    offer_prices: Option<i64>,
    payout: Option<&'a str>,
    payout_label: &'a str,
    payout_amount: &'a MoneyDisplay,
) -> impl Render {
    html! {
        <dl class={Facts}>
            <div>
                <dt>{t.page_items()}</dt>
                <dd>{totals.quantity}</dd>
            </div>
            if let Some(prices) = offer_prices {
                <div>
                    <dt>{p.sell_list_offer_prices()}</dt>
                    <dd>{total(t, Some(prices))}</dd>
                </div>
                <div>
                    <dt>{t.page_estimated_sales_fees()}</dt>
                    <dd>{total(t, totals.fees.map(|fees| -fees))}</dd>
                </div>
            } else {
                <div>
                    <dt>{t.page_estimated_sales_fees()}</dt>
                    <dd>{total(t, totals.fees)}</dd>
                </div>
            }
            if let Some(payout) = payout {
                <div>
                    <dt>{t.page_payout_readiness()}</dt>
                    <dd>{payout}</dd>
                </div>
            }
            <div class={Sum}>
                <dt>{payout_label}</dt>
                <dd>{payout_amount}</dd>
            </div>
        </dl>
        <p class={Hint}>{t.page_payout_basis()}</p>
        if totals.future_listing_gross != Some(0) {
            <dl class={Facts}>
                <div>
                    <dt>{t.page_future_listing_gross()}</dt>
                    <dd>{total(t, totals.future_listing_gross)}</dd>
                </div>
            </dl>
            <p class={Hint}>{p.sell_list_listings_apart()}</p>
        }
        <p class={Hint}>{t.page_no_commitment_until_review()}</p>
    }
}

/// A line's card: what it is, what it needs, and its actions: its offers and terms folded, then Remove.
#[component(css = SellListPage)]
fn LineCard<'a>(
    t: SellListMsg,
    p: Pilot,
    clock: Clock,
    line: &'a Line,
    surface: Surface,
    selectable: bool,
    held: bool,
) -> impl Render {
    let row = &line.row;
    let ready = &line.readiness;
    let best = line.best();
    let offers = line.picks.len();
    let subtitle = row.item_subtitle.clone().or_else(|| options_text(row.product_summary.as_deref()));
    let net = match best {
        Some((_, Some(net))) => dollars(t, net),
        _ => t.page_not_quoted_yet().to_owned(),
    };
    let best_offer = best.map(|(pick, _)| amount(t, pick.price.as_deref()));
    let terms = line.offer_review.as_ref().and_then(|r| r.terms.as_ref());
    let comparison = line.offer_review.as_ref().and_then(|r| r.comparison.as_ref()).and_then(|c| match c.status.as_str() {
        "changed" => Some(p.sell_list_changed()),
        "final-unavailable" => Some(t.page_terms_comparison_final_unavailable_inline()),
        _ => None,
    });
    let name = named(&row.item_title, row.card_variant.as_deref());
    let review_label = t.page_review_item_offers_and_terms(&name).to_string();
    html! {
        <li
            id={SellListEntryId(&row.line_id)}
            class={Entry}
            tabindex={(!ready.ready).then_some("-1")}
            data-ready={if ready.ready { "true" } else { "false" }}
        >
            <div class={Top}>
                // The title beside it says what it is, so the photo adds no words.
                if let Some(src) = line.thumbnail() {
                    <img class={Thumb} src={src} alt="" width="96" height="96" loading="lazy" decoding="async">
                }
                <div class={Tight}>
                    <p class={Badges}>
                        <span
                            class={Badge { tone: if row.is_offer() { BadgeTone::Success } else { BadgeTone::Info }, emphasis: BadgeEmphasis::Soft }}
                        >
                            {if row.is_offer() { t.page_selected_offer() } else { t.page_product_line() }}
                        </span>
                        <span
                            class={Badge { tone: if ready.ready { BadgeTone::Success } else { BadgeTone::Warning }, emphasis: BadgeEmphasis::Soft }}
                        >
                            {label(t, ready.label)}
                        </span>
                    </p>
                    <h3 class={Strong}>{&row.item_title}</h3>
                    if let Some(subtitle) = &subtitle {
                        <p class={Hint}>{subtitle}</p>
                    }
                    <PrintingLine printing={row.card_variant.as_deref()} said={subtitle.as_deref()} lead={false} />
                </div>
            </div>
            <p class={Big}>
                {if offers > 1 { t.page_best_offer_net(&net).to_string() } else { p.sell_list_line_gets(&net).to_string() }}
            </p>
            // A line whose offers are ready says so in its badge; the rest say what they need.
            if !matches!(ready.detail, ReadinessDetail::SelectedOffer | ReadinessDetail::SmartMatch(_)) {
                <p class={Muted}>{detail(t, p, ready)}</p>
            }
            if let Some(comparison) = comparison {
                <p class={Muted}>{comparison}</p>
            }
            if row.is_offer() {
                <dl class={Facts}>
                    <div>
                        <dt>{t.page_buyer()}</dt>
                        <dd>{buyer(t, row.buyer_display_name.as_deref())}</dd>
                    </div>
                    <div>
                        <dt>{t.page_quantity()}</dt>
                        <dd>{row.quantity}</dd>
                    </div>
                    <div>
                        <dt>{t.page_offer()}</dt>
                        <dd>{amount(t, row.offer_price_amount.as_deref())}</dd>
                    </div>
                    <div>
                        <dt>{t.page_seller_net()}</dt>
                        <dd>{quoted(t, terms.map(|t| t.seller_net_unit_amount.as_str()))}</dd>
                    </div>
                </dl>
            } else {
                <dl class={Facts}>
                    <div>
                        <dt>{t.page_quantity()}</dt>
                        <dd>{row.quantity}</dd>
                    </div>
                    <div>
                        <dt>{t.page_matching_offers()}</dt>
                        <dd>
                            {if line.matched() > 0 {
                                t.page_matching_offer_quantity(line.matched()).to_string()
                            } else {
                                t.page_no_ready_matching_offers().to_owned()
                            }}
                        </dd>
                    </div>
                    if let Some(best_offer) = &best_offer {
                        <div>
                            <dt>{t.page_best_offer()}</dt>
                            <dd>{best_offer}</dd>
                        </div>
                    }
                    if row.minimum_listing_price_amount.is_some() {
                        <div>
                            <dt>{t.page_minimum_listing_price()}</dt>
                            <dd>{amount(t, row.minimum_listing_price_amount.as_deref())}</dd>
                        </div>
                    }
                    <div>
                        <dt>{t.page_inventory()}</dt>
                        <dd>
                            {match line.default_inventory() {
                                Some(i) => t.page_inventory_option_label(crate::text::sell_list_msg::PageInventoryOptionLabel { location: &i.storage_location_name, ship_from: &i.ship_from_code, quantity: i.available_quantity }).to_string(),
                                None => t.page_inventory_required().to_owned(),
                            }}
                        </dd>
                    </div>
                </dl>
            }
            if let Some(fingerprint) = terms.and_then(|t| t.fee_quote_fingerprint.as_deref()) {
                <input
                    type="hidden"
                    form={SellListFormId}
                    name={format!("offerFeeQuoteFingerprint:{}", row.line_id)}
                    value={fingerprint}
                >
            }
            for o in line.product_review.iter().flat_map(|r| &r.offers) {
                <input
                    type="hidden"
                    form={SellListFormId}
                    name={format!("productOfferId:{}", row.line_id)}
                    value={&o.offer.offer_id}
                >
                <input
                    type="hidden"
                    form={SellListFormId}
                    name={format!("productOfferFeeQuoteFingerprint:{}:{}", row.line_id, o.offer.offer_id)}
                    value={o.terms.fee_quote_fingerprint.as_deref().unwrap_or_default()}
                >
            }
            <div class={Actions}>
                if let Some(other) = line.renewable() {
                    <form method="post" action={surface.path()}>
                        <input type="hidden" name="intent" value="add-selected-offer">
                        <input type="hidden" name="offerId" value={row.offer_id.as_deref()}>
                        {SubmitKey::field(LineForm::FIELDS.attempt_id)}
                        <button class={outline()} type="submit" disabled={held}>
                            {if other { p.sell_list_use_listing() } else { p.sell_list_use_changed_offer() }}
                        </button>
                    </form>
                } else if !ready.ready && row.is_offer() {
                    if let Some(setup) = line.setup_href() {
                        <a class={outline()} href={setup}>{t.page_create_matching_listing()}</a>
                    }
                }
                if !ready.ready && !row.is_offer() && offers == 0 {
                    if let Some(setup) = line.setup_href() {
                        <a class={outline()} href={setup}>{t.page_create_listing()}</a>
                    }
                    if let Some(inventory) = line.inventory_href() {
                        <a class={ghost()} href={inventory}>{t.page_add_inventory()}</a>
                    }
                }
                <details class={More}>
                    <summary class={outline()} aria-label={&review_label}>
                        {t.page_review_offers_and_terms()}
                    </summary>
                    <div class={(KitStack { gap: Gap::App }, gap_3(), Stack)}>
                        <p class={Hint}>{t.page_drawer_description()}</p>
                        if !line.picks.is_empty() {
                            <ul class={Picks}>
                                for pick in &line.picks {
                                    <PickOption t={t} pick={pick} selectable={selectable} />
                                }
                            </ul>
                        }
                        if let Some(review) = &line.offer_review {
                            <OfferTerms t={t} p={p} clock={clock} review={review} quantity={row.quantity} />
                            if let Some(evidence) = &review.evidence {
                                <Evidence t={t} p={p} evidence={evidence.as_ref()} surface={surface} held={held} />
                            }
                        }
                        if !row.is_offer() {
                            <ProductAction t={t} p={p} line={line} surface={surface} held={held} />
                        }
                    </div>
                </details>
                <form method="post" action={surface.path()}>
                    <input type="hidden" name="intent" value="remove-sell-list-line">
                    <input type="hidden" name="lineId" value={&row.line_id}>
                    {SubmitKey::field(LineForm::FIELDS.attempt_id)}
                    <button
                        class={ghost()}
                        type="submit"
                        disabled={held}
                        aria-label={format!("{}: {name}", t.page_remove())}
                    >
                        {t.page_remove()}
                    </button>
                </form>
            </div>
        </li>
    }
}

/// An offer to pick for Accept selected or Decline selected; a guest's is only shown, since
/// accepting and declining are an account's.
#[component(css = SellListPage)]
fn PickOption<'a>(t: SellListMsg, pick: &'a Pick, selectable: bool) -> impl Render {
    let who = buyer(t, pick.buyer.as_deref());
    html! {
        <li class={OfferPick}>
            if selectable {
                <label class={Choose}>
                    <input type="checkbox" form={SellListFormId} name="bulkOfferId" value={&pick.offer_id}>
                    <span class={Tight}>
                        <span class={Strong}>{t.page_select_offer(&who)}</span>
                        <span class={Hint}>{t.page_offer_quantity(pick.quantity)}</span>
                    </span>
                </label>
            } else {
                <p class={Tight}>
                    <span class={Strong}>{&who}</span>
                    <span class={Hint}>{t.page_offer_quantity(pick.quantity)}</span>
                </p>
            }
            <dl class={Facts}>
                <div>
                    <dt>{t.page_offer()}</dt>
                    <dd>{amount(t, pick.price.as_deref())}</dd>
                </div>
                <div>
                    <dt>{t.page_marketplace_fee()}</dt>
                    <dd>{quoted(t, pick.fee.as_deref())}</dd>
                </div>
                <div>
                    <dt>{t.page_seller_net()}</dt>
                    <dd>{quoted(t, pick.net.as_deref())}</dd>
                </div>
                <div>
                    <dt>{t.page_shipping_allowance()}</dt>
                    <dd>
                        {if pick.net.is_none() {
                            MoneyDisplay::Fallback(t.page_not_quoted_yet().to_owned())
                        } else {
                            allowance(t, cents(pick.basis.as_deref()), pick.allowance_bps)
                        }}
                    </dd>
                </div>
            </dl>
        </li>
    }
}

/// A selected offer's terms: the standard terms beside the seller's, and the estimated payout's
/// facts (marketplace's `TermsComparison` and `SellListTermsReferenceInfo`).
#[component(css = SellListPage)]
fn OfferTerms<'a>(t: SellListMsg, p: Pilot, clock: Clock, review: &'a OfferReview, quantity: u64) -> impl Render {
    let standard = review.comparison.as_ref().and_then(|c| c.standard_preview.as_ref());
    let shown = review.terms.as_ref().or(standard);
    html! {
        if let Some(terms) = shown {
            <div class={Pair}>
                <div class={(Card, Tinted)}>
                    <p class={Strong}>{t.page_standard_terms()}</p>
                    <TermsFacts t={t} terms={standard.unwrap_or(terms)} />
                </div>
                <div class={(Card, Tinted)}>
                    <p class={Strong}>{t.page_seller_terms()}</p>
                    if let Some(final_terms) = &review.terms {
                        <TermsFacts t={t} terms={final_terms} />
                    } else {
                        <dl class={Facts}>
                            <div>
                                <dt>{t.page_marketplace_fee()}</dt>
                                <dd>{t.page_not_quoted_yet()}</dd>
                            </div>
                            <div>
                                <dt>{t.page_seller_net()}</dt>
                                <dd>{t.page_not_quoted_yet()}</dd>
                            </div>
                            <div>
                                <dt>{t.page_shipping_allowance()}</dt>
                                <dd>{t.page_not_quoted_yet()}</dd>
                            </div>
                        </dl>
                    }
                </div>
            </div>
            <Payout t={t} p={p} clock={clock} review={review} terms={terms} quantity={quantity} />
        }
    }
}

#[component(css = SellListPage)]
fn TermsFacts<'a>(t: SellListMsg, terms: &'a SellTerms) -> impl Render {
    html! {
        <dl class={Facts}>
            <div>
                <dt>{t.page_marketplace_fee()}</dt>
                <dd>{amount(t, Some(&terms.marketplace_sales_fee_unit_amount))}</dd>
            </div>
            <div>
                <dt>{t.page_seller_net()}</dt>
                <dd>{amount(t, Some(&terms.seller_net_unit_amount))}</dd>
            </div>
            <div>
                <dt>{t.page_shipping_allowance()}</dt>
                <dd>{allowance(t, cents(Some(&terms.basis_amount)), terms.shipping_allowance_percentage_bps)}</dd>
            </div>
        </dl>
    }
}

/// What the seller gets for the line's quantity, with its facts, and the comparison with the
/// standard estimate after registration.
#[component(css = SellListPage)]
fn Payout<'a>(
    t: SellListMsg,
    p: Pilot,
    clock: Clock,
    review: &'a OfferReview,
    terms: &'a SellTerms,
    quantity: u64,
) -> impl Render {
    let source = terms.source_label.clone().unwrap_or_else(|| {
        if terms.agreement_id.is_some() { t.page_seller_specific_terms() } else { t.page_standard_terms() }.to_owned()
    });
    let basis = times(Some(&terms.basis_amount), quantity);
    let quoted = terms.resolved_at.as_deref().map_or_else(|| t.page_just_now().to_owned(), |at| clock.moment(at));
    let comparison = review.comparison.as_ref();
    let standard = comparison.and_then(|c| c.standard_preview.as_ref());
    let final_terms = review.terms.as_ref();
    let net_delta = match (final_terms, standard) {
        (Some(f), Some(s)) => times(Some(&f.seller_net_unit_amount), quantity) - times(Some(&s.seller_net_unit_amount), quantity),
        _ => 0,
    };
    let line = comparison.map(|c| match c.status.as_str() {
        "same" => t.page_terms_comparison_same_line(),
        "standard-preview-unavailable" => t.page_terms_comparison_standard_unavailable_line(),
        "final-unavailable" => t.page_terms_comparison_final_unavailable_line(),
        _ if net_delta < 0 => p.sell_list_worse(),
        _ if net_delta > 0 => p.sell_list_better(),
        _ => t.page_terms_comparison_changed_line(),
    });
    html! {
        <section class={(Card, Tinted)} aria-label={p.sell_list_detail_label()}>
            <p class={Strong}>{p.sell_list_detail_title()}</p>
            <p class={Hint}>{p.sell_list_detail_source(&source)}</p>
            <p class={Hint}>{t.page_estimated_payout_facts()}</p>
            <dl class={Facts}>
                <div>
                    <dt>{t.page_sales_fee()}</dt>
                    <dd>{total(t, Some(times(Some(&terms.marketplace_sales_fee_unit_amount), quantity)))}</dd>
                </div>
                if terms.shipping_allowance_percentage_bps.is_some() {
                    <div>
                        <dt>{t.page_shipping_allowance()}</dt>
                        <dd>{allowance(t, basis, terms.shipping_allowance_percentage_bps)}</dd>
                    </div>
                }
                <div>
                    <dt>{t.page_terms_source()}</dt>
                    <dd>{&source}</dd>
                </div>
                <div>
                    <dt>{t.page_quote_time()}</dt>
                    <dd>{quoted}</dd>
                </div>
            </dl>
            if comparison.is_some() {
                <p class={Hint}>{t.page_standard_estimate_comparison()}</p>
                <dl class={Facts}>
                    <div>
                        <dt>{t.page_standard_estimate()}</dt>
                        <dd>
                            {standard.map_or_else(
                                || MoneyDisplay::Fallback(t.page_unavailable().to_owned()),
                                |s| total(t, Some(times(Some(&s.seller_net_unit_amount), quantity))),
                            )}
                        </dd>
                    </div>
                    <div>
                        <dt>{p.sell_list_on_your_terms()}</dt>
                        <dd>
                            {final_terms.map_or_else(
                                || MoneyDisplay::Fallback(t.page_refresh_needed().to_owned()),
                                |f| total(t, Some(times(Some(&f.seller_net_unit_amount), quantity))),
                            )}
                        </dd>
                    </div>
                    if let (Some(f), Some(s)) = (final_terms, standard) {
                        <div>
                            <dt>{p.sell_list_difference()}</dt>
                            <dd>{delta(t, net_delta)}</dd>
                        </div>
                        <div>
                            <dt>{t.page_sales_fee_change()}</dt>
                            <dd>
                                {delta(t, times(Some(&f.marketplace_sales_fee_unit_amount), quantity) - times(Some(&s.marketplace_sales_fee_unit_amount), quantity))}
                            </dd>
                        </div>
                        <div>
                            <dt>{t.page_shipping_allowance_change()}</dt>
                            <dd>
                                {match f.shipping_allowance_percentage_bps.unwrap_or(0) - s.shipping_allowance_percentage_bps.unwrap_or(0) {
                                    0 => t.page_no_change().to_owned(),
                                    d if d > 0 => format!("+{}", percent(t, d)),
                                    d => format!("-{}", percent(t, -d)),
                                }}
                            </dd>
                        </div>
                        if comparison.is_some_and(|c| c.changed_fields.iter().any(|f| f == "terms-source")) {
                            <div>
                                <dt>{t.page_final_terms_source()}</dt>
                                <dd>{&source}</dd>
                            </div>
                        }
                    }
                </dl>
            }
            if terms.standard() {
                <p class={Hint}>{t.page_public_standard_terms_line1()}</p>
                <p class={Hint}>{t.page_public_standard_terms_line2()}</p>
            } else {
                <p class={Hint}>{t.page_registered_terms_line1()}</p>
            }
            if let Some(line) = line {
                <p class={Hint}>{line}</p>
            }
        </section>
    }
}

/// The photos a listing needs: which are still missing, its photos (each unmatched one with Classify),
/// and Add photo while it is not complete (`SellListOfferEvidenceReview`). Classify and Add photo
/// wait, as the page's other writes do, while a write is held.
#[component(css = SellListPage)]
fn Evidence<'a>(t: SellListMsg, p: Pilot, evidence: Option<&'a ListingEvidence>, surface: Surface, held: bool) -> impl Render {
    html! {
        if let Some(e) = evidence {
            <EvidenceReview t={t} p={p} e={e} surface={surface} held={held} />
        } else {
            <p class={Hint}>{t.page_evidence_unavailable()}</p>
        }
    }
}

#[component(css = SellListPage)]
fn EvidenceReview<'a>(t: SellListMsg, p: Pilot, e: &'a ListingEvidence, surface: Surface, held: bool) -> impl Render {
    let matched: Vec<&str> = e.coverage.slots.iter().filter_map(|s| s.matched_photo_id.as_deref()).collect();
    let slots = &e.requirements.required_slots;
    html! {
        <section class={(Card, Tinted)} aria-label={t.page_evidence_required()}>
            <p class={Row}>
                <span class={Strong}>{t.page_evidence_required()}</span>
                <span
                    class={Badge { tone: if e.coverage.complete { BadgeTone::Success } else { BadgeTone::Warning }, emphasis: BadgeEmphasis::Soft }}
                >
                    {if e.coverage.complete { t.page_evidence_complete() } else { t.page_evidence_needs_action() }}
                </span>
            </p>
            <PhotoChecks p={p} coverage={&e.coverage} requirements={&e.requirements} />
            <p class={Hint}>
                <a href={crate::seller_listing::at(&e.listing_id, None, None).href()}>{t.page_evidence_listing()}</a>
            </p>
            <ul class={Photos}>
                for photo in e.evidence.iter().filter(|p| p.status == "active") {
                    <li class={Tight}>
                        if let Some(src) = photo.thumbnail() {
                            <img
                                class={Thumb}
                                src={src}
                                alt={photo.alt_text.as_deref().unwrap_or(view_label(t, photo.view_kind.as_deref()))}
                                width="96"
                                height="96"
                                loading="lazy"
                                decoding="async"
                            >
                        }
                        <span class={Hint}>{view_label(t, photo.view_kind.as_deref())}</span>
                        if !matched.contains(&photo.photo_id.as_str()) && !slots.is_empty() {
                            <form class={Tight} method="post" action={surface.path()}>
                                <input type="hidden" name="intent" value="classify-listing-evidence">
                                <input type="hidden" name="listingId" value={&e.listing_id}>
                                <input type="hidden" name="photoId" value={&photo.photo_id}>
                                <label class={Field}>
                                    <span class={Hint}>{t.page_evidence_classify()}</span>
                                    <select name="classification">
                                        for slot in slots {
                                            <option value={format!("{}::{}", slot.slot_id, slot.view_kind)}>
                                                {view_label(t, Some(&slot.view_kind))}
                                            </option>
                                        }
                                    </select>
                                </label>
                                <button class={outline()} type="submit" disabled={held}>
                                    {t.page_evidence_classify_action()}
                                </button>
                            </form>
                        }
                    </li>
                }
            </ul>
            if !e.coverage.complete {
                <form class={Tight} method="post" action={url::SellListEvidence} enctype="multipart/form-data">
                    <input type="hidden" name="surface" value={surface.key()}>
                    <input type="hidden" name="listingId" value={&e.listing_id}>
                    <label class={Field}>
                        <span class={Strong}>{t.page_evidence_add()}</span>
                        <span class={Hint}>{t.page_evidence_photo_description()}</span>
                        <input type="file" name="listingPhoto" accept="image/jpeg,image/png,image/webp" required>
                    </label>
                    <button class={outline()} type="submit" disabled={held}>{t.page_evidence_add_action()}</button>
                </form>
            }
        </section>
    }
}

/// A product line's pre-checkout action: its Smart Match offers, each one's evidence, and what the
/// rest of the quantity does, with a listing's inventory and its price in dollars. The price is
/// required while a listing is the default, as marketplace's page requires it whenever there is
/// inventory; Keep in Sell List then needs it too until a script or the
/// browser can make a field required for one choice (todd-skelton/corten#269).
#[component(css = SellListPage)]
fn ProductAction<'a>(t: SellListMsg, p: Pilot, line: &'a Line, surface: Surface, held: bool) -> impl Render {
    let row = &line.row;
    let inventory = line.default_inventory();
    let fallback = line.fallback_default();
    let required = fallback == "create-listing";
    let id = &row.line_id;
    html! {
        <section class={(Card, Tinted)} aria-label={t.page_pre_checkout_action()}>
            <p class={Strong}>{t.page_pre_checkout_action()}</p>
            for o in line.product_review.iter().flat_map(|r| &r.offers) {
                <div class={Tight}>
                    <p class={Row}>
                        <span class={Badge { tone: BadgeTone::Success, emphasis: BadgeEmphasis::Soft }}>
                            {t.page_use_smart_match_offer(&buyer(t, o.offer.buyer_display_name.as_deref()))}
                        </span>
                        <span class={Hint}>
                            {p.sell_list_match_offer(crate::text::pilot::SellListMatchOffer { quantity: o.offer.quantity_requested, amount: amount(t, Some(&o.terms.seller_net_unit_amount)).text() })}
                        </span>
                    </p>
                    if let Some(evidence) = &o.evidence {
                        <Evidence t={t} p={p} evidence={evidence.as_ref()} surface={surface} held={held} />
                    }
                </div>
            }
            if line.picks.is_empty() {
                <p class={Hint}>{t.page_no_smart_match_offers_available()}</p>
            }
            <div class={Fields}>
                <label class={Field}>
                    <span class={Hint}>{t.page_remaining_quantity_action()}</span>
                    <select form={SellListFormId} name={format!("fallbackMode:{id}")}>
                        <option value="none" selected={fallback == "none"}>
                            {if line.matched() > 0 { t.page_keep_remaining_in_sell_list() } else { t.page_keep_in_sell_list() }}
                        </option>
                        <option value="create-listing" selected={fallback == "create-listing"} disabled={inventory.is_none()}>
                            {t.page_create_listing_for_remaining()}
                        </option>
                    </select>
                </label>
                <label class={Field}>
                    <span class={Hint}>{t.page_ship_from_inventory()}</span>
                    <select form={SellListFormId} name={format!("inventoryItemId:{id}")}>
                        if inventory.is_none() {
                            <option value="">{t.page_choose_inventory()}</option>
                        }
                        for item in &line.inventory {
                            <option value={&item.item_id} selected={inventory.is_some_and(|i| i.item_id == item.item_id)}>
                                {t.page_inventory_option_label(crate::text::sell_list_msg::PageInventoryOptionLabel { location: &item.storage_location_name, ship_from: &item.ship_from_code, quantity: item.available_quantity })}
                            </option>
                        }
                    </select>
                </label>
                <label class={Field}>
                    <span class={Hint}>{p.listing_new_price()}</span>
                    <input
                        form={SellListFormId}
                        name={format!("priceAmount:{id}")}
                        inputmode="decimal"
                        value={row.minimum_listing_price_amount.as_deref().unwrap_or_default()}
                        required={required}
                    >
                </label>
                <input type="hidden" form={SellListFormId} name={format!("priceCurrencyCode:{id}")} value={USD}>
                <input
                    type="hidden"
                    form={SellListFormId}
                    name={format!("quantityCap:{id}")}
                    value={line.quantity_cap().to_string()}
                >
            </div>
        </section>
    }
}

/// The latest seller confirmation, under the list: its reference and time, what it came to, any line it
/// did not finish, and where to follow the sale. What happens after it (labels, payout) is the
/// sale's own page's to say: the statuses recorded with it are never updated.
#[component(css = SellListPage)]
fn ConfirmationPanel<'a>(t: SellListMsg, clock: Clock, confirmation: &'a SellListConfirmation) -> impl Render {
    let summary = &confirmation.handoff_summary;
    let counts = [
        (t.page_latest_confirmation_accepted_offers(), summary.accepted_offer_count),
        (t.page_latest_confirmation_listings_published(), summary.published_listing_count),
    ];
    let unfinished = || summary.line_outcomes.iter().filter(|o| o.status != "completed");
    html! {
        <section class={(Card, Latest)} aria-labelledby="sell-list-confirmation-title">
            <div class={Tight}>
                <h2 id="sell-list-confirmation-title" class={PartTitle {}}>{t.page_latest_confirmation_title()}</h2>
                <p class={Hint}>
                    {support_reference(&confirmation.confirmation_id)} " · " {clock.moment(&confirmation.confirmed_at)}
                </p>
            </div>
            <dl class={Facts}>
                for (name, count) in counts.into_iter().filter(|(_, count)| *count > 0) {
                    <div>
                        <dt>{name}</dt>
                        <dd>{count}</dd>
                    </div>
                }
            </dl>
            if unfinished().next().is_some() {
                <ul class={Outcomes}>
                    for outcome in unfinished() {
                        <li>
                            <p class={Strong}>{&outcome.item_title}</p>
                            <p class={Hint}>{&outcome.detail}</p>
                        </li>
                    }
                </ul>
            }
            <p class={Row}>
                <a class={outline()} href={url::Sales::default()}>
                    {t.page_latest_confirmation_view_committed_sales()}
                </a>
                <a class={outline()} href={url::SaleShipments::default()}>
                    {t.page_latest_confirmation_view_sale_shipments()}
                </a>
                <a class={ghost()} href={url::SupportList::default()}>
                    {t.page_latest_confirmation_open_support()}
                </a>
            </p>
        </section>
    }
}
