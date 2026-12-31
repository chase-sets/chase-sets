//! A Support Request's participant page (Platform Operations' `SupportRequestDetailPage` and
//! `ParticipantRoute`): the header with Back to support, what the last write did, Check status while
//! an attempt's outcome is not known, who acts next with the deadline's countdown, the overview,
//! the evidence prompts, the offer, the seller's response and Request support review, Cancel case,
//! the resolution, and the timeline.
//!
//! Every form posts to the page with the form's `SubmitKey` as its attempt; while an attempt's
//! outcome is not known the forms' fieldsets are off. A partial refund's amount shows when the
//! response's select picks it (`:has`; without `:has` it always shows) and is corten-ui's
//! `RequiredWhen`, so with its script the browser requires it for a partial refund and leaves it
//! out otherwise (todd-skelton/corten#269); the handler still checks it is there. One column on a phone; a key and its value side by side from 40rem.
use corten::{i18n::Currency, prelude::*};
use corten_ui::RequiredWhen;
use platform::{
    buttons::{destructive, outline, primary},
    callout::Callout,
    heading::{BackLink, HeadRow, HeadStack, PageTitle, PartTitle},
    numeric_value::NumericValue,
    ui::badge::{Badge, BadgeEmphasis},
};

use super::{
    on_marketplace, on_public,
    order_page::display_reference,
    support_list_page::{
        RemedyStatus, case_status, ending_next, ending_reason, ending_title, postage, refund_timing, resolution as outcome,
    },
};
use crate::{
    api::{ReturnCheck, ReturnShipping, ReturnStage, SupportChecklistItem, SupportOffer, SupportRequest},
    app::url,
    clock::Clock,
    support::{Draft, Moment, Role, SupportInput, SupportScreen, prompt_types, terminal},
    text::{Pilot, SupportMsg},
};

const NONE: [(&str, &str); 0] = [];

/// What the viewer is asked for, where Who acts next sends them.
#[derive(Id, Clone, Copy)]
pub struct SupportPromptsTitleId;

/// The viewer's next action, where Who acts next sends them.
#[derive(Id, Clone, Copy)]
pub struct SupportActionsTitleId;

/// What accepting an offer does, which Accept offer is described by.
#[derive(Id, Clone, Copy)]
struct OfferAcceptAboutId;

/// What declining an offer does, which Decline offer is described by.
#[derive(Id, Clone, Copy)]
struct OfferDeclineAboutId;

/// What cancelling a case does, which Cancel case is described by.
#[derive(Id, Clone, Copy)]
struct CancelAboutId;

/// What the viewer has to do next, by the part of the page it is in.
#[derive(Clone, Copy)]
enum ToDo {
    Prompts,
    Offer,
    Respond,
    Review,
}

/// The first thing the page asks of the viewer while the case waits on them, as the page orders them.
fn to_do(screen: &SupportScreen) -> Option<ToDo> {
    if screen.next_actor != Some(screen.viewer_role) || terminal(&screen.request.status) {
        None
    } else if !screen.prompts.is_empty() {
        Some(ToDo::Prompts)
    } else if screen.offer_decision {
        Some(ToDo::Offer)
    } else if !screen.responses.is_empty() {
        Some(ToDo::Respond)
    } else if screen.review {
        Some(ToDo::Review)
    } else {
        None
    }
}

/// An amount the API sent, in USD as marketplace shows it (`formatMoney(amount, "USD")`).
fn usd(t: SupportMsg, amount: &str) -> String {
    match platform::money::decimal(amount) {
        Some(amount) => t.money(amount, Currency::new("USD")).to_string(),
        None => amount.to_owned(),
    }
}

/// A catalog entry by a code with dashes (`evidence_type.photo`), or the code itself.
fn coded(t: SupportMsg, group: &str, code: &str) -> String {
    t.by_key(&format!("page.{group}.{}", code.replace('-', "_")), &NONE).map_or_else(|| code.to_owned(), |m| m.to_string())
}

/// The case's status (`statusLabel`): anything unknown is Open.
pub(super) fn status(t: SupportMsg, status: &str) -> &'static str {
    match status {
        "waiting-on-buyer" => t.page_status_waiting_on_buyer(),
        "waiting-on-seller" => t.page_status_waiting_on_seller(),
        "ready-for-support" => t.page_status_ready_for_support(),
        "resolved" => t.page_status_resolved(),
        "closed" => t.page_status_closed(),
        "cancelled" => t.page_status_cancelled(),
        _ => t.page_status_open(),
    }
}

/// Who acts next, in words (`actionTitle`).
fn next_title(t: SupportMsg, screen: &SupportScreen) -> String {
    let request = &screen.request;
    if terminal(&request.status) {
        return status(t, &request.status).to_owned();
    }
    match screen.next_actor {
        Some(next) if next == screen.viewer_role => t.page_next_you().to_owned(),
        // It has no deadline for now.
        Some(Role::Seller) if request.seller_response_paused => t.page_status_waiting_on_seller().to_owned(),
        Some(Role::Support) => t.page_next_support().to_owned(),
        Some(Role::Buyer) => t.page_next_waiting(t.page_party_buyer()).to_string(),
        _ => t.page_next_waiting(t.page_party_seller()).to_string(),
    }
}

/// What the last write did (`actionResultMessage`).
fn result(t: SupportMsg, action: Option<&str>) -> Option<&'static str> {
    Some(match action? {
        "evidence" => t.page_action_result_evidence(),
        "response" => t.page_action_result_response(),
        "offerAccepted" => t.page_action_result_offer_accepted(),
        "offerDeclined" => t.page_action_result_offer_declined(),
        "escalated" => t.page_action_result_escalated(),
        "cancelled" => t.page_action_result_cancelled(),
        _ => return None,
    })
}

/// A timeline entry's title (`timelineItems`).
fn moment_title(t: SupportMsg, kind: &str) -> &'static str {
    match kind {
        "opened" => t.page_timeline_opened(),
        "evidence" => t.page_timeline_evidence(),
        "response" => t.page_timeline_response(),
        "offer" => t.page_timeline_offer(),
        "offer-accepted" => t.page_timeline_offer_accepted(),
        "offer-declined" => t.page_timeline_offer_declined(),
        "escalated" => t.page_timeline_escalated(),
        "resolved" => t.page_timeline_resolved(),
        _ => t.page_timeline_closed(),
    }
}

/// A case the platform has not caught up with after the write that led here: what the write did, and
/// that the page reads the case again on its own.
#[component(css = SupportPage)]
pub fn SupportPending<'a>(t: SupportMsg, p: Pilot, action: Option<&'a str>) -> impl Render {
    html! {
        <div class={HeadStack {}}>
            <BackLink href={&url::SupportList::default().href()} label={t.page_back()} />
            <h1 class={PageTitle {}}>{p.support_pending_title()}</h1>
        </div>
        <div class={(Callout::SUCCESS, Notices)} role="status">
            if let Some(done) = result(t, action) {
                <p class={Strong}>{done}</p>
            }
            <p>{p.support_pending()}</p>
        </div>
    }
}

/// The page.
#[component(css)]
pub fn SupportPage<'a>(t: SupportMsg, p: Pilot, clock: Clock, screen: &'a SupportScreen) -> impl Render {
    let request = &screen.request;
    let over = terminal(&request.status);
    let acts = screen.next_actor == Some(screen.viewer_role);
    let tone = if over {
        Callout::SUCCESS
    } else if acts && screen.countdown.as_ref().is_some_and(|c| c.overdue) {
        Callout::DANGER
    } else if acts {
        Callout::WARNING
    } else {
        Callout::INFO
    };
    let reference = if request.display_reference.is_empty() { &request.support_request_id } else { &request.display_reference };
    let said = &screen.said;
    let done = result(t, screen.action.as_deref());
    let paused = !over && request.seller_response_paused && screen.next_actor == Some(Role::Seller);
    let actions = screen.offer_decision || !screen.responses.is_empty() || screen.review;
    html! {
        <header class={(HeadRow {}, Header)}>
            <div class={HeadStack {}}>
                <BackLink href={&url::SupportList::default().href()} label={t.page_back()} />
                <h1 class={PageTitle {}}>{&request.flow.title}</h1>
                <p class={Muted}>{reference}</p>
            </div>
        </header>
        <div class={Notices} role="status" aria-live="polite">
            if let Some(error) = &said.error {
                <div class={Callout::DANGER} tabindex="-1" autofocus>
                    <p class={Strong}>{error}</p>
                </div>
            }
            if let Some(done) = done {
                <div class={Callout::SUCCESS}>
                    <p class={Strong}>{done}</p>
                </div>
            }
            if let Some(recovery) = &said.recovery {
                <div class={Callout::WARNING} data-support-recovery>
                    <h2 class={PartTitle {}} tabindex="-1" autofocus={said.error.is_none()}>{t.attempt_check_before_retry()}</h2>
                    <p>{t.attempt_ambiguous()}</p>
                    <form method="post" action={url::SupportCase { id: &request.support_request_id, place: Default::default() }}>
                        <input type="hidden" name={SupportInput::FIELDS.intent} value="check-status">
                        <input type="hidden" name={SupportInput::FIELDS.account} value={&screen.account}>
                        <input type="hidden" name={SupportInput::FIELDS.check_kind} value={&recovery.action_kind}>
                        <input type="hidden" name={SupportInput::FIELDS.check_attempt} value={&recovery.attempt}>
                        <input type="hidden" name={SupportInput::FIELDS.check_hash} value={&recovery.hash}>
                        <button type="submit" class={primary()}>{t.attempt_check_status()}</button>
                    </form>
                </div>
            }
        </div>
        <section class={(tone, Next)} aria-labelledby="support-next-title">
            <h2 id="support-next-title" class={PartTitle {}}>{next_title(t, screen)}</h2>
            if !over {
                match &screen.countdown {
                    Some(c) => {
                        <p>
                            <span class={Strong}>
                                if c.overdue {
                                    {t.deadline_overdue(crate::text::support_msg::DeadlineOverdue { value: c.value, unit: c.unit })}
                                } else {
                                    {t.deadline_due(crate::text::support_msg::DeadlineDue { value: c.value, unit: c.unit })}
                                }
                            </span>
                            " "
                            <span class={Muted}>
                                {screen.deadline.as_deref().map_or_else(|| t.not_applicable().to_owned(), |at| clock.moment(at))}
                            </span>
                        </p>
                    }
                    None if paused => {
                        <p>{if acts { p.support_paused_yours() } else { p.support_paused_seller() }}</p>
                    }
                    None => { <p class={Muted}>{t.deadline_none()}</p> }
                }
            }
            // What the flow does by itself is about the other party's turn: the one who has to act
            // is sent to what they do, and a case that is over has nothing left to happen.
            match to_do(screen) {
                Some(ToDo::Prompts) => {
                    <p><a class={Link} href={SupportPromptsTitleId.fragment()}>{t.page_prompts_title()}</a></p>
                }
                Some(ToDo::Offer) => {
                    <p><a class={Link} href={SupportActionsTitleId.fragment()}>{t.page_offer_title()}</a></p>
                }
                Some(ToDo::Respond) => {
                    <p><a class={Link} href={SupportActionsTitleId.fragment()}>{t.page_response_title()}</a></p>
                }
                Some(ToDo::Review) => {
                    <p><a class={Link} href={SupportActionsTitleId.fragment()}>{t.page_review_submit()}</a></p>
                }
                None if !over && !acts && !paused => { <p>{&request.flow.automation_summary}</p> }
                None => { {()} }
            }
        </section>
        if let Some(ending) = &request.return_ending {
            <section class={(Callout::WARNING, Next)} aria-labelledby="support-return-title">
                <h2 id="support-return-title" class={PartTitle {}}>{ending_title(t, ending)}</h2>
                <p>{ending_reason(t, clock, ending, screen.viewer_role)}</p>
                if screen.viewer_role == Role::Buyer {
                    <p>{t.ending_buyer_refund_not_sent()}</p>
                }
                match ending_next(t, clock, ending, &request.order_id) {
                    (next, Some((href, words))) => {
                        <p class={Strong}>{next}</p>
                        <p><a class={outline()} href={&href}>{words}</a></p>
                    }
                    (next, None) => { <p class={Strong}>{next}</p> }
                }
            </section>
        }
        if let Some((shipping, stage)) = request.open_return() {
            <OpenReturn t={t} p={p} clock={clock} request={request} shipping={shipping} stage={stage} role={screen.viewer_role} />
        }
        <section class={Section} aria-labelledby="support-overview-title">
            <h2 id="support-overview-title" class={PartTitle {}}>{t.page_overview_title()}</h2>
            <dl class={Facts}>
                <div>
                    <dt>{t.page_overview_order()}</dt>
                    <dd>
                        match screen.viewer_role {
                            Role::Buyer => {
                                <a class={Link} href={url::Purchase { id: &request.order_id, after: Default::default() }}>
                                    {display_reference(&request.order_id)}
                                </a>
                            }
                            Role::Seller => {
                                <a class={Link} href={url::Sale { id: &request.order_id, after: Default::default() }}>
                                    {display_reference(&request.order_id)}
                                </a>
                            }
                            Role::Support => { {display_reference(&request.order_id)} }
                        }
                    </dd>
                </div>
                <div>
                    <dt>{t.page_overview_status()}</dt>
                    <dd>
                        <span
                            class={Badge { tone: case_status(t, &request.status, screen.viewer_role).1, emphasis: BadgeEmphasis::Soft }}
                        >
                            {case_status(t, &request.status, screen.viewer_role).0}
                        </span>
                    </dd>
                </div>
                <div>
                    <dt>{t.page_overview_opened()}</dt>
                    <dd>{clock.moment(&request.opened_at)}</dd>
                </div>
            </dl>
        </section>
        if !screen.prompts.is_empty() {
            <section class={Section} aria-labelledby="support-prompts-title">
                <h2 id={SupportPromptsTitleId} class={PartTitle {}} tabindex="-1">{t.page_prompts_title()}</h2>
                <p class={Muted}>{t.page_prompts_description()}</p>
                for item in &screen.prompts {
                    <EvidencePrompt t={t} screen={screen} item={item} />
                }
            </section>
        }
        if actions {
            <section class={Section} aria-labelledby="support-actions-title">
                <h2 id={SupportActionsTitleId} class={PartTitle {}} tabindex="-1">{t.page_actions_title()}</h2>
                if let Some(offer) = request.pending_offer.as_ref().filter(|_| screen.offer_decision) {
                    <OfferDecision t={t} screen={screen} offer={offer} />
                }
                if !screen.responses.is_empty() {
                    <ResponseForm t={t} screen={screen} />
                }
                if screen.review {
                    <form method="post" action={url::SupportCase { id: &request.support_request_id, place: Default::default() }}>
                        <fieldset class={Plain} disabled={!screen.writes()}>
                            <input type="hidden" name={SupportInput::FIELDS.intent} value="escalate">
                            <input type="hidden" name={SupportInput::FIELDS.account} value={&screen.account}>
                            {SubmitKey::field(SupportInput::FIELDS.attempt)}
                            <button type="submit" class={outline()}>{t.page_review_submit()}</button>
                        </fieldset>
                    </form>
                }
            </section>
        }
        if screen.cancel {
            <section class={Section} aria-labelledby="support-cancel-title">
                <h2 id="support-cancel-title" class={PartTitle {}}>{t.page_cancel_section_title()}</h2>
                <CancelForm t={t} screen={screen} />
            </section>
        }
        if let Some(resolution) = &request.resolution {
            <section class={Section} aria-labelledby="support-resolution-title">
                <h2 id="support-resolution-title" class={PartTitle {}}>{t.page_resolution_title()}</h2>
                <dl class={(Facts, Card)}>
                    <div>
                        <dt>{t.page_resolution_outcome()}</dt>
                        <dd>{outcome(t, &resolution.resolution_type)}</dd>
                    </div>
                    <div>
                        <dt>{t.page_resolution_summary()}</dt>
                        <dd>{&resolution.summary}</dd>
                    </div>
                    if let Some(refund) = &resolution.refund_amount {
                        <div>
                            <dt>{t.page_resolution_refund_amount()}</dt>
                            <dd><NumericValue value={&usd(t, refund)} /></dd>
                        </div>
                        <div>
                            <dt>{t.page_resolution_refund_progress()}</dt>
                            <dd>{refund_progress(t, p, request)}</dd>
                        </div>
                    }
                </dl>
                if let Some(status) = request.customer_remedy_status.as_ref().filter(|_| request.return_ending.is_none()) {
                    <RemedyStatus t={t} status={status} role={screen.viewer_role} ended={false} />
                }
            </section>
        }
        <section class={Section} aria-labelledby="support-timeline-title">
            <h2 id="support-timeline-title" class={PartTitle {}}>{t.page_timeline_title()}</h2>
            <p class={Muted}>{t.page_timeline_description()}</p>
            <ol class={Timeline} aria-label={t.page_timeline_aria_label()}>
                for moment in &screen.timeline {
                    <TimelineEntry t={t} clock={clock} request={request} moment={moment} />
                }
            </ol>
        </section>
    }
}

/// A return that is still going: what the viewer does about it, its tracking and who pays its postage. The
/// buyer's label is here, with the day to ship by.
#[component(css = SupportPage)]
fn OpenReturn<'a>(
    t: SupportMsg,
    p: Pilot,
    clock: Clock,
    request: &'a SupportRequest,
    shipping: &'a ReturnShipping,
    stage: ReturnStage,
    role: Role,
) -> impl Render {
    let buyer = role == Role::Buyer;
    // A remedy sends its refund on its own terms, which `refund_timing` says.
    let waits = request.return_check().filter(|_| !request.remedy_decides());
    // A remedy can have the item sent to Chase Sets instead of the seller.
    let to_platform =
        request.customer_remedy_status.as_ref().is_some_and(|s| s.return_directive.as_deref() == Some("return-to-platform"));
    let title = match (stage, buyer) {
        (ReturnStage::MakingLabel, true) => t.shipping_buyer_making(),
        (ReturnStage::MakingLabel, false) => t.shipping_seller_making(),
        (ReturnStage::ToSend, true) => t.shipping_buyer_send(),
        (ReturnStage::ToSend, false) => t.shipping_seller_waiting(),
        (ReturnStage::OnItsWay, _) => t.shipping_on_its_way(),
        (ReturnStage::Back, true) if waits == Some(ReturnCheck::Disputed) => p.support_check_reported_title_buyer(),
        (ReturnStage::Back, false) if waits == Some(ReturnCheck::Disputed) => p.support_check_reported_title(),
        (ReturnStage::Back, _) if waits == Some(ReturnCheck::Refused) => p.support_check_refused_title(),
        (ReturnStage::Back, true) if !to_platform => p.support_check_back_buyer(),
        (ReturnStage::Back, _) => t.shipping_back(),
    };
    let refused = waits == Some(ReturnCheck::Refused);
    // The buyer's postage comes off a refund, and a refused one leaves none.
    let no_postage = stage == ReturnStage::MakingLabel || (refused && shipping.cost_payer == "buyer");
    // What the refund waits for once the item is back.
    let refund_after = request.return_refund_release_due_at.as_deref().map(|at| clock.moment(at));
    // While a proposed remedy that ran out holds the refund, its carrier's delivery isn't recorded, so the item
    // can be back with nothing said yet about the check.
    let unsent = stage == ReturnStage::Back && request.remedy_ran_out();
    let check = match (waits, buyer, &refund_after) {
        (Some(ReturnCheck::Disputed), true, _) => Some(p.support_check_buyer_reported().to_owned()),
        (Some(ReturnCheck::Disputed), false, _) => Some(p.support_check_seller_reported().to_owned()),
        (Some(ReturnCheck::Refused), true, _) => Some(p.support_check_buyer_refused().to_owned()),
        (Some(ReturnCheck::Refused), false, _) => Some(p.support_check_seller_refused().to_owned()),
        (_, true, _) if unsent => Some(p.support_check_buyer_unsent().to_owned()),
        (_, false, _) if unsent => Some(p.support_check_seller_unsent().to_owned()),
        (Some(ReturnCheck::Open), true, Some(at)) => Some(p.support_check_buyer_after(at).to_string()),
        (Some(ReturnCheck::Open), false, Some(at)) => Some(p.support_check_seller_after(at).to_string()),
        _ => None,
    };
    let ship_by = shipping.ship_by_deadline_at.as_deref().filter(|_| stage == ReturnStage::ToSend).map(|at| clock.moment(at));
    let label = shipping.label_document_url.as_deref().filter(|_| buyer && stage == ReturnStage::ToSend);
    html! {
        <section
            class={(if buyer && stage == ReturnStage::ToSend { Callout::WARNING } else { Callout::INFO }, Next)}
            aria-labelledby="support-return-title"
        >
            <h2 id="support-return-title" class={PartTitle {}}>{title}</h2>
            if let Some(by) = &ship_by {
                <p class={Strong}>if buyer { {t.shipping_buyer_ship_by(by)} } else { {t.shipping_seller_ship_by(by)} }</p>
            }
            if let Some(check) = &check {
                <p>{check}</p>
            }
            if waits == Some(ReturnCheck::Disputed) {
                <p>{if buyer { p.support_check_buyer_if_refused() } else { p.support_check_seller_if_refused() }}</p>
            }
            if refused {
                <p>{if buyer { p.support_check_buyer_refused_next() } else { p.support_check_seller_refused_next() }}</p>
                <p><a class={outline()} href={&on_public("/contact")}>{p.support_check_refused_contact()}</a></p>
            }
            if stage == ReturnStage::MakingLabel {
                <p>{if buyer { t.shipping_buyer_making_about() } else { t.remedy_next_action_none() }}</p>
            }
            if let Some(href) = label {
                <p><a class={primary()} href={&on_marketplace(href)}>{t.shipping_open_label()}</a></p>
            }
            if let Some(tracking) = &shipping.tracking_identifier {
                <p>{t.shipping_tracking(tracking)}</p>
            }
            if buyer && stage != ReturnStage::MakingLabel && check.is_none() {
                <p>{request.customer_remedy_status.as_ref().map_or(t.shipping_buyer_refund_after(), |s| refund_timing(t, s))}</p>
            }
            if !no_postage {
                <p class={Muted}>{postage(t, shipping)}</p>
            }
        </section>
    }
}

/// A refund's progress (`ResolutionSummary`): the remedy's case presentation while one runs, what it waits
/// for while the item comes back, and otherwise where to follow it.
fn refund_progress(t: SupportMsg, p: Pilot, request: &SupportRequest) -> String {
    if request.return_ending.is_some() {
        t.ending_refund_progress().to_owned()
    } else if request.remedy.as_ref().is_some_and(|r| !r.is_null()) {
        coded(t, "resolution.progress", &request.case_presentation)
    } else {
        match request.open_return() {
            _ if request.return_check() == Some(ReturnCheck::Disputed)
                || (request.return_check().is_some() && request.remedy_decides()) =>
            {
                p.support_check_progress()
            }
            _ if request.return_check() == Some(ReturnCheck::Refused) => p.support_check_refused_progress(),
            Some((_, ReturnStage::Back)) if request.remedy_ran_out() => p.support_check_unsent(),
            Some((_, ReturnStage::Back)) => t.page_resolution_refund_waits_check(),
            Some(_) => t.page_resolution_refund_waits_return(),
            None => t.page_resolution_refund_pending(),
        }
        .to_owned()
    }
}

/// The draft a refusal left for `form`, if it is this one.
fn draft<'a>(screen: &'a SupportScreen, form: &str) -> Option<&'a Draft> {
    screen.said.draft.as_ref().filter(|d| d.form == form)
}

/// An evidence prompt (`EvidencePrompt`): the item, its evidence types and a summary. None when
/// support's note is all it takes.
#[component(css = SupportPage)]
fn EvidencePrompt<'a>(t: SupportMsg, screen: &'a SupportScreen, item: &'a SupportChecklistItem) -> impl Render {
    let f = SupportInput::FIELDS;
    let types: Vec<&str> = prompt_types(item).collect();
    let typed = draft(screen, &format!("evidence:{}", item.key));
    let picked = typed.map_or(types.first().copied().unwrap_or_default(), |d| d.evidence_type.as_str());
    let summary = typed.map_or("", |d| d.summary.as_str());
    html! {
        if !types.is_empty() {
            <form
                class={(Card, Form)}
                method="post"
                action={url::SupportCase { id: &screen.request.support_request_id, place: Default::default() }}
            >
                <fieldset class={Plain} disabled={!screen.writes()}>
                    <legend class={Strong}>{&item.label}</legend>
                    <p class={Muted}>{t.page_prompt_description()}</p>
                    <input type="hidden" name={f.intent} value="evidence">
                    <input type="hidden" name={f.account} value={&screen.account}>
                    <input type="hidden" name={f.item} value={&item.key}>
                    {SubmitKey::field(f.attempt)}
                    <label class={Field}>
                        <span class={Label}>{t.page_evidence_type()}</span>
                        <select name={f.evidence_type} required>
                            for kind in types.iter() {
                                <option value={*kind} selected={picked == *kind}>{coded(t, "evidence_type", kind)}</option>
                            }
                        </select>
                    </label>
                    <label class={Field}>
                        <span class={Label}>{t.page_evidence_summary()}</span>
                        <textarea name={f.summary} rows="3" required maxlength="4000">{summary}</textarea>
                    </label>
                    <div class={End}>
                        <button type="submit" class={primary()}>{t.page_evidence_submit()}</button>
                    </div>
                </fieldset>
            </form>
        }
    }
}

/// The seller's response (`ResponseForm`): its type, a partial refund's amount and a summary.
#[component(css = SupportPage)]
fn ResponseForm<'a>(t: SupportMsg, screen: &'a SupportScreen) -> impl Render {
    let f = SupportInput::FIELDS;
    let typed = draft(screen, "response");
    let picked = typed.map_or(screen.responses.first().map(String::as_str).unwrap_or_default(), |d| d.response_type.as_str());
    let (refund, summary) = typed.map_or(("", ""), |d| (d.refund_amount.as_str(), d.summary.as_str()));
    html! {
        <form
            class={(Card, Form)}
            method="post"
            action={url::SupportCase { id: &screen.request.support_request_id, place: Default::default() }}
        >
            <fieldset class={Plain} disabled={!screen.writes()}>
                <legend class={Strong}>{t.page_response_title()}</legend>
                <p class={Muted}>{t.page_response_description()}</p>
                <input type="hidden" name={f.intent} value="response">
                <input type="hidden" name={f.account} value={&screen.account}>
                {SubmitKey::field(f.attempt)}
                <label class={Field}>
                    <span class={Label}>{t.page_response_type()}</span>
                    <select name={f.response_type} required>
                        for kind in &screen.responses {
                            <option value={kind} selected={picked == kind}>{coded(t, "response_type", kind)}</option>
                        }
                    </select>
                </label>
                if screen.responses.iter().any(|r| r == "offer-partial-refund") {
                    <div class={Refund}>
                        <RequiredWhen control={f.response_type} values={&["offer-partial-refund"]}>
                            <label class={Field}>
                                <span class={Label}>{t.page_response_refund_amount()}</span>
                                <input
                                    type="text"
                                    name={f.refund_amount}
                                    value={refund}
                                    inputmode="decimal"
                                    placeholder="0.00"
                                    autocomplete="off"
                                >
                            </label>
                        </RequiredWhen>
                    </div>
                }
                <label class={Field}>
                    <span class={Label}>{t.page_response_summary()}</span>
                    <textarea name={f.summary} rows="3" required maxlength="4000">{summary}</textarea>
                </label>
                <div class={End}>
                    <button type="submit" class={primary()}>{t.page_response_submit()}</button>
                </div>
            </fieldset>
        </form>
    }
}

/// The pending offer (`OfferDecision`): its outcome and amount, Accept offer and Decline offer.
#[component(css = SupportPage)]
fn OfferDecision<'a>(t: SupportMsg, screen: &'a SupportScreen, offer: &'a SupportOffer) -> impl Render {
    let f = SupportInput::FIELDS;
    let here = || url::SupportCase { id: &screen.request.support_request_id, place: Default::default() };
    html! {
        <div class={Card} data-support-offer={&offer.offer_id}>
            <p class={Strong}>{t.page_offer_title()}</p>
            <p class={Muted}>{&offer.summary}</p>
            <dl class={Facts}>
                <div>
                    <dt>{t.page_offer_outcome()}</dt>
                    <dd>{outcome(t, &offer.resolution_type)}</dd>
                </div>
                <div>
                    <dt>{t.page_offer_amount()}</dt>
                    <dd>
                        match &offer.refund_amount {
                            Some(amount) => { <NumericValue value={&usd(t, amount)} /> }
                            None => { {t.page_not_applicable()} }
                        }
                    </dd>
                </div>
            </dl>
            <div class={Row}>
                <form method="post" action={here()}>
                    <fieldset class={Plain} disabled={!screen.writes()}>
                        <input type="hidden" name={f.intent} value="accept-offer">
                        <input type="hidden" name={f.account} value={&screen.account}>
                        <input type="hidden" name={f.offer_id} value={&offer.offer_id}>
                        {SubmitKey::field(f.attempt)}
                        <button type="submit" class={primary()} aria-describedby={OfferAcceptAboutId}>
                            {t.page_offer_accept()}
                        </button>
                    </fieldset>
                </form>
                <form method="post" action={here()}>
                    <fieldset class={Plain} disabled={!screen.writes()}>
                        <input type="hidden" name={f.intent} value="decline-offer">
                        <input type="hidden" name={f.account} value={&screen.account}>
                        <input type="hidden" name={f.offer_id} value={&offer.offer_id}>
                        {SubmitKey::field(f.attempt)}
                        <button type="submit" class={outline()} aria-describedby={OfferDeclineAboutId}>
                            {t.page_offer_decline()}
                        </button>
                    </fieldset>
                </form>
            </div>
            <p class={Muted}>
                <span id={OfferAcceptAboutId}>{t.page_offer_accept_about()}</span>
                " "
                <span id={OfferDeclineAboutId}>{t.page_offer_decline_about()}</span>
            </p>
        </div>
    }
}

/// Cancel case (`CancelCaseForm`): the reason.
#[component(css = SupportPage)]
fn CancelForm<'a>(t: SupportMsg, screen: &'a SupportScreen) -> impl Render {
    let f = SupportInput::FIELDS;
    let reason = draft(screen, "cancel").map_or("", |d| d.reason.as_str());
    html! {
        <form
            class={(Card, Form)}
            method="post"
            action={url::SupportCase { id: &screen.request.support_request_id, place: Default::default() }}
        >
            <fieldset class={Plain} disabled={!screen.writes()}>
                <legend class={Strong}>{t.page_cancel_title()}</legend>
                <p id={CancelAboutId} class={Muted}>{t.page_cancel_about()}</p>
                <input type="hidden" name={f.intent} value="cancel">
                <input type="hidden" name={f.account} value={&screen.account}>
                {SubmitKey::field(f.attempt)}
                <label class={Field}>
                    <span class={Label}>{t.page_cancel_reason()}</span>
                    <textarea name={f.reason} rows="2" required maxlength="4000">{reason}</textarea>
                </label>
                <div class={End}>
                    <button type="submit" class={destructive()} aria-describedby={CancelAboutId}>
                        {t.page_cancel_submit()}
                    </button>
                </div>
            </fieldset>
        </form>
    }
}

/// A timeline entry: what happened, when, and what was said.
#[component(css = SupportPage)]
fn TimelineEntry<'a>(t: SupportMsg, clock: Clock, request: &'a SupportRequest, moment: &'a Moment) -> impl Render {
    let description = match moment.kind {
        "opened" => Some(t.page_timeline_opened_by(&request.opened_by_role).to_string()),
        _ => moment.description.clone(),
    };
    html! {
        <li class={Entry} data-support-moment={&moment.id}>
            <p class={Strong}>{moment_title(t, moment.kind)}</p>
            <p class={Muted}><time datetime={&moment.at}>{clock.moment(&moment.at)}</time></p>
            if let Some(description) = &description {
                <p>{description}</p>
            }
        </li>
    }
}
