//! Reported Content's and Risk Alerts' pages, which share this stylesheet. The moderation queue
//! (`ReportedContentAdminListPage`): its three counts, the status and target filters, and the queue
//! as a table that stacks on a phone; and a target's page (`ReportedContentAdminDetailPage`): its
//! queue facts and moderation form beside its report history from 64rem, stacked below that. The
//! form's buttons each send their action, as admin-web's do, so it works without a script. Both
//! show the target's response: its severity, its two deadlines, who answers for it and its state.
use corten::{
    i18n::{DateStyle, TimeStyle, parse_timestamp},
    prelude::*,
};
use platform::callout::{Callout, CalloutApart};
use platform::{
    buttons::{destructive, outline, primary},
    heading::PartTitle,
    ui::{
        badge::BadgeTone,
        empty_state::EmptyState,
        stats::{Stat, StatTone, Stats as KitStats, StatsSurface},
        table::{CellLabel, Table as KitTable, TableLayout},
    },
};
use serde_json::{Map, Value};

use crate::{
    reported::{
        ACKNOWLEDGE, ActionForm, ItemScreen, QueueItem, QueueScreen, STATUSES, TARGET_TYPES, actions,
        risk::{self, AlertScreen, KINDS, RiskAlert, RisksScreen, url as risk_url},
        seen, url,
    },
    text::{Ops, Pilot},
    views::{RecordId, small, toned},
};

/// A status's words, else the status as it is (admin-web's `statusLabel`).
pub fn status(t: Ops, value: &str) -> String {
    match value {
        "needs-review" => t.reported_status_needs_review(),
        "auto-unlisted" => t.reported_status_auto_unlisted(),
        "dismissed" => t.reported_status_dismissed(),
        "seller-contact-requested" => t.reported_status_seller_contact_requested(),
        "manually-unlisted" => t.reported_status_manually_unlisted(),
        "suspension-escalated" => t.reported_status_suspension_escalated(),
        "review-withdrawn" => t.reported_status_review_withdrawn(),
        "review-feedback-redacted" => t.reported_status_review_feedback_redacted(),
        "review-reply-withdrawn" => t.reported_status_review_reply_withdrawn(),
        "account-contact-requested" => t.reported_status_account_contact_requested(),
        "profile-display-name-redacted" => t.reported_status_profile_display_name_redacted(),
        other => return other.to_owned(),
    }
    .to_owned()
}

/// A target type's words, else the type as it is.
pub fn target_type(t: Ops, value: &str) -> String {
    match value {
        "listing" => t.reported_target_listing(),
        "review" => t.reported_target_review(),
        "account-profile" => t.reported_target_account_profile(),
        other => return other.to_owned(),
    }
    .to_owned()
}

/// What a target's page is about. The read has no name for the target, only its type and its id.
fn detail_title(t: Ops, value: &str) -> &str {
    match value {
        "listing" => t.reported_detail_title_listing(),
        "review" => t.reported_detail_title_review(),
        "account-profile" => t.reported_detail_title_account_profile(),
        other => other,
    }
}

/// An action's button, as a refusal names it.
pub fn action_name(t: Ops, value: &str) -> &'static str {
    if value == ACKNOWLEDGE { t.reported_acknowledge() } else { action(t, value).0 }
}

/// An action's button and the words the last action is told with (`actionPresentation`), and
/// whether it is a danger.
fn action(t: Ops, value: &str) -> (&'static str, &'static str, bool) {
    match value {
        "dismiss" => (t.reported_action_dismiss(), t.reported_action_label_dismiss(), false),
        "contact-seller" => (t.reported_action_contact_seller(), t.reported_action_label_contact_seller(), false),
        "contact-account" => (t.reported_action_contact_account(), t.reported_action_label_contact_account(), false),
        "unlist" => (t.reported_action_unlist(), t.reported_action_label_unlist(), true),
        "withdraw-review" => (t.reported_action_withdraw_review(), t.reported_action_label_withdraw_review(), true),
        "redact-review-feedback" => {
            (t.reported_action_redact_review_feedback(), t.reported_action_label_redact_review_feedback(), true)
        }
        "withdraw-review-reply" => {
            (t.reported_action_withdraw_review_reply(), t.reported_action_label_withdraw_review_reply(), true)
        }
        "redact-profile-display-name" => {
            (t.reported_action_redact_profile_display_name(), t.reported_action_label_redact_profile_display_name(), true)
        }
        _ => (t.reported_action_escalate(), t.reported_action_label_escalate(), true),
    }
}

pub fn when(t: Ops, at: Option<&str>) -> String {
    at.and_then(parse_timestamp)
        .map_or_else(|| t.reported_not_set().to_owned(), |at| t.date_time(at, DateStyle::Medium, TimeStyle::Short).to_string())
}

/// Who took an action, to the person signed in as `me`. The read has their id and no name.
pub fn person<'a>(t: Ops, by: Option<&'a str>, me: &str) -> &'a str {
    match by {
        Some(by) if by == me => t.reported_person_you(),
        Some(by) => by,
        None => t.reported_person_unknown(),
    }
}

/// A severity's words, else the severity as it is.
fn severity(t: Ops, value: &str) -> String {
    match value {
        "critical" => t.reported_severity_critical(),
        "high" => t.reported_severity_high(),
        "standard" => t.reported_severity_standard(),
        other => return other.to_owned(),
    }
    .to_owned()
}

/// The response's state (admin-web's `responseLabel`): disposed once it is closed, else overdue,
/// else acknowledged, else open.
fn response(t: Ops, item: &QueueItem) -> &'static str {
    if !item.response_open {
        t.reported_response_disposed()
    } else if item.overdue {
        t.reported_response_overdue()
    } else if item.acknowledged_at.is_some() {
        t.reported_response_acknowledged()
    } else {
        t.reported_response_open()
    }
}

/// The policy that set the response's deadlines, as admin-web shows it.
fn policy(item: &QueueItem) -> &str {
    item.policy_code.as_deref().or(item.policy_revision.as_deref()).unwrap_or("policy-incomplete")
}

fn reasons(item: &QueueItem) -> String {
    item.reasons.iter().map(|r| format!("{} ({})", r.reason, r.count)).collect::<Vec<_>>().join(", ")
}

/// A status's pill (`statusTone`).
#[component(css = ReportedPage)]
fn StatusPill<'a>(t: Ops, value: &'a str) -> impl Render {
    let words = status(t, value);
    html! {
        match value {
            "dismissed" => <span class={(toned(BadgeTone::Neutral), Whole)}>{&words}</span>,
            "auto-unlisted" => <span class={(toned(BadgeTone::Warning), Whole)}>{&words}</span>,
            "manually-unlisted" | "suspension-escalated" | "review-withdrawn" | "review-feedback-redacted"
            | "review-reply-withdrawn" | "profile-display-name-redacted" => <span class={(toned(BadgeTone::Destructive), Whole)}>{&words}</span>,
            _ => <span class={(toned(BadgeTone::Primary), Whole)}>{&words}</span>,
        }
    }
}

#[component(css)]
pub fn ReportedPage<'a>(t: Ops, screen: &'a QueueScreen) -> impl Render {
    let f = url::Filters::FIELDS;
    let status_now = screen.status.as_deref().unwrap_or("all");
    let target_now = screen.target_type.as_deref().unwrap_or("all");
    let m = &screen.metrics;
    html! {
        <crate::views::PageHeader
            eyebrow={t.reported_eyebrow()}
            title={t.reported_title()}
            description={t.reported_description()}
        />
        <dl class={(KitStats { surface: StatsSurface::Cards }, Counts)}>
            <Stat label={t.reported_total()} value={m.total_count} note="" tone={StatTone::Neutral} />
            <Stat label={t.reported_needs_review()} value={m.needs_review_count} note="" tone={StatTone::Neutral} />
            <Stat label={t.reported_auto_unlisted()} value={m.auto_unlisted_count} note="" tone={StatTone::Neutral} />
        </dl>
        <section class={Part}>
            <h2 class={PartTitle {}}>{t.reported_filters()}</h2>
            <form class={Filters} method="get" action={url::Reported::default()}>
                <label class={Field}>
                    <span>{t.reported_status()}</span>
                    <select name={f.status}>
                        <option value="all" selected={status_now == "all"}>{t.reported_all_statuses()}</option>
                        for value in STATUSES {
                            <option value={value} selected={value == status_now}>{status(t, value)}</option>
                        }
                    </select>
                </label>
                <label class={Field}>
                    <span>{t.reported_target_type()}</span>
                    <select name={f.target_type}>
                        <option value="all" selected={target_now == "all"}>{t.reported_all_targets()}</option>
                        for value in TARGET_TYPES {
                            <option value={value} selected={value == target_now}>{target_type(t, value)}</option>
                        }
                    </select>
                </label>
                <button type="submit" class={outline()}>{t.reported_apply_filters()}</button>
            </form>
        </section>
        <section class={Part}>
            <h2 class={PartTitle {}}>{t.reported_queue()}</h2>
            if screen.queue.items.is_empty() {
                <EmptyState title={t.reported_empty_title()}>
                    <p>{t.reported_empty_description()}</p>
                </EmptyState>
            } else {
                <div class={crate::views::TableSheet::FRAMED.tight()}>
                    <KitTable layout={TableLayout::Stack}>
                        <table class={Table} aria-label={t.reported_queue()}>
                            <thead>
                                <tr>
                                    <th scope="col">{t.reported_severity()}</th>
                                    <th scope="col">{t.reported_acknowledge_due()}</th>
                                    <th scope="col">{t.reported_disposition_due()}</th>
                                    <th scope="col">{t.reported_accountable_role()}</th>
                                    <th scope="col">{t.reported_response_state()}</th>
                                    <th scope="col">{t.reported_status()}</th>
                                    <th scope="col">{t.reported_target()}</th>
                                    <th scope="col">{t.reported_reports()}</th>
                                    <th scope="col">{t.reported_reasons()}</th>
                                    <th scope="col">{t.reported_last_reported()}</th>
                                    <th scope="col">{t.reported_action()}</th>
                                </tr>
                            </thead>
                            <tbody>
                                for item in &screen.queue.items {
                                    <tr>
                                        <td>
                                            <CellLabel>{t.reported_severity()}</CellLabel>
                                            {severity(t, &item.severity)}
                                        </td>
                                        <td>
                                            <CellLabel>{t.reported_acknowledge_due()}</CellLabel>
                                            {when(t, item.acknowledge_due_at.as_deref())}
                                        </td>
                                        <td>
                                            <CellLabel>{t.reported_disposition_due()}</CellLabel>
                                            {when(t, item.disposition_due_at.as_deref())}
                                        </td>
                                        <td class={Words}>
                                            <CellLabel>{t.reported_accountable_role()}</CellLabel>
                                            {&item.accountable_role}
                                        </td>
                                        <td>
                                            <CellLabel>{t.reported_response_state()}</CellLabel>
                                            {response(t, item)}
                                        </td>
                                        <td>
                                            <CellLabel>{t.reported_status()}</CellLabel>
                                            <StatusPill t={t} value={&item.status} />
                                        </td>
                                        <td class={Words}>
                                            <CellLabel>{t.reported_target()}</CellLabel>
                                            <span class={Strong}>{target_type(t, &item.target_type)}</span>
                                            <RecordId t={t} place="queue" row={&item.target_id} id={&item.target_id} />
                                        </td>
                                        <td>
                                            <CellLabel>{t.reported_reports()}</CellLabel>
                                            {item.report_count}
                                        </td>
                                        <td class={Words}>
                                            <CellLabel>{t.reported_reasons()}</CellLabel>
                                            {reasons(item)}
                                        </td>
                                        <td>
                                            <CellLabel>{t.reported_last_reported()}</CellLabel>
                                            {when(t, item.last_reported_at.as_deref())}
                                        </td>
                                        <td>
                                            <CellLabel>{t.reported_action()}</CellLabel>
                                            <a
                                                class={small::outline()}
                                                href={url::Item { target_type: &item.target_type, target_id: &item.target_id, after_write: None }}
                                            >
                                                {t.reported_open()}
                                            </a>
                                        </td>
                                    </tr>
                                }
                            </tbody>
                        </table>
                    </KitTable>
                </div>
            }
            <p class={Muted}>
                {t.reported_count_summary(crate::text::ops::ReportedCountSummary { count: screen.queue.count, total: screen.queue.total })}
            </p>
        </section>
    }
}

/// A fact of the target.
#[component(css = ReportedPage)]
fn Fact<'a>(label: &'a str, value: &'a str) -> impl Render {
    html! {
        <div>
            <dt>{label}</dt>
            <dd>{value}</dd>
        </div>
    }
}

/// A fact that is an id, to copy. `row` names it: an account profile's id is its owner's too.
#[component(css = ReportedPage)]
fn IdFact<'a>(t: Ops, row: &'static str, label: &'a str, id: Option<&'a str>) -> impl Render {
    html! {
        <div>
            <dt>{label}</dt>
            <dd>
                if let Some(id) = id {
                    <RecordId t={t} place="fact" row={row} id={id} />
                } else {
                    {t.reported_not_set()}
                }
            </dd>
        </div>
    }
}

/// That the last action got no answer, and the page to check, beside this one so that the note
/// stays where it was typed.
#[component]
fn Unconfirmed<'a>(t: Ops, words: &'a str, here: &'a str) -> impl Render {
    html! {
        <div class={(Callout::WARNING, CalloutApart {})} role="alert" tabindex="-1" autofocus>
            <p>{words}</p>
            <p>
                <a class={outline()} href={here} target="_blank" rel="noreferrer">{t.reported_action_unconfirmed_check()}</a>
            </p>
        </div>
    }
}

/// The latest action on a target or an alert: what and when (`words`), the note it was saved with, and
/// whose it was.
#[component(css = ReportedPage)]
fn LatestAction<'a>(t: Ops, words: &'a str, note: Option<&'a str>, person: &'a str) -> impl Render {
    html! {
        <div class={ReportCard}>
            <p class={Strong}>{words}</p>
            <p class={Words}>
                if let Some(note) = note {
                    {t.reported_last_action_note(note)}
                } else {
                    {t.reported_last_action_no_note()}
                }
            </p>
            <p class={(Muted, Words)}>{t.reported_last_action_person(person)}</p>
        </div>
    }
}

#[component(css = ReportedPage)]
pub fn ItemPage<'a>(t: Ops, p: Pilot, me: &'a str, screen: &'a ItemScreen) -> impl Render {
    let item = &screen.item;
    let kind = target_type(t, &item.target_type);
    let f = ActionForm::FIELDS;
    let here = url::Item { target_type: &item.target_type, target_id: &item.target_id, after_write: None };
    html! {
        let title = detail_title(t, &item.target_type);
        let last = item.last_action.as_deref().map(|a| t.reported_last_action(crate::text::ops::ReportedLastAction { action: action(t, a).1, timestamp: &when(t, item.last_action_at.as_deref()) }).to_string());
        <platform::section::BackHeader
            href={&url::Reported::default().href()}
            back={t.reported_back()}
            title={title}
            description={t.reported_detail_description()}
        />
        if let Some(href) = &screen.marketplace_href {
            <div class={Links}>
                <a class={outline()} href={href} target="_blank" rel="noreferrer">{t.reported_open_marketplace_target()}</a>
            </div>
        }
        if let Some(refusal) = &screen.refusal {
            <p class={(Callout::DANGER, CalloutApart {})} role="alert" tabindex="-1" autofocus>{refusal}</p>
        }
        if let Some(words) = &screen.unconfirmed {
            <Unconfirmed t={t} words={words} here={&here.href()} />
        }
        if screen.catching_up {
            <p class={(Callout::INFO, CalloutApart {})} role="status">{crate::views::saved_unseen(p)}</p>
        }
        <div class={Panels}>
            <section class={Panel}>
                <h2 class={PartTitle {}}>{t.reported_queue_item()}</h2>
                <dl class={Facts}>
                    <Fact label={t.reported_target_type()} value={&kind} />
                    <IdFact t={t} row="target" label={t.reported_target_id()} id={Some(&item.target_id)} />
                    <Fact label={t.reported_severity()} value={&severity(t, &item.severity)} />
                    <Fact label={t.reported_acknowledge_due()} value={&when(t, item.acknowledge_due_at.as_deref())} />
                    <Fact label={t.reported_disposition_due()} value={&when(t, item.disposition_due_at.as_deref())} />
                    <Fact label={t.reported_accountable_role()} value={&item.accountable_role} />
                    <Fact label={t.reported_response_state()} value={response(t, item)} />
                    <Fact label={t.reported_response_policy()} value={policy(item)} />
                    <Fact label={t.reported_status()} value={&status(t, &item.status)} />
                    <IdFact t={t} row="owner" label={t.reported_owner_account()} id={item.target_owner_account_id.as_deref()} />
                    <Fact label={t.reported_reports()} value={&item.report_count.to_string()} />
                    <Fact label={t.reported_distinct_reporters()} value={&item.distinct_reporter_count.to_string()} />
                    <Fact label={t.reported_first_reported()} value={&when(t, item.first_reported_at.as_deref())} />
                    <Fact label={t.reported_last_reported()} value={&when(t, item.last_reported_at.as_deref())} />
                    <Fact label={t.reported_auto_unlisted_at()} value={&when(t, item.auto_unlisted_at.as_deref())} />
                </dl>
                if let Some(last) = &last {
                    <LatestAction
                        t={t}
                        words={last}
                        note={item.last_action_note.as_deref()}
                        person={person(t, item.last_action_by_user_id.as_deref(), me)}
                    />
                }
                <form class={Moderate} method="post" action={&here}>
                    <input type="hidden" name={f.action_id} value={&screen.action_id}>
                    <input type="hidden" name={f.seen} value={seen(item.last_action_at.as_deref())}>
                    if item.acknowledgeable() {
                        <div class={Actions}>
                            <button type="submit" class={primary()} name={f.action} value={ACKNOWLEDGE}>
                                {t.reported_acknowledge()}
                            </button>
                        </div>
                    }
                    <label class={Field}>
                        <span>{t.reported_action_note()}</span>
                        <textarea name={f.note} rows="3" maxlength="1000">{&screen.note}</textarea>
                    </label>
                    <div class={Actions}>
                        for value in actions(&item.target_type) {
                            let (button, _, danger) = action(t, value);
                            if danger {
                                <button type="submit" class={destructive()} name={f.action} value={value.as_str()}>
                                    {button}
                                </button>
                            } else {
                                <button type="submit" class={outline()} name={f.action} value={value.as_str()}>
                                    {button}
                                </button>
                            }
                        }
                    </div>
                    <p class={Muted}>{t.reported_review_actions_require_note()}</p>
                </form>
            </section>
            <section class={Panel}>
                <h2 class={PartTitle {}}>{t.reported_report_history()}</h2>
                <ul class={Reports}>
                    for report in &item.reports {
                        let who = if report.reporter_kind == "account" {
                            t.reported_reporter_kind_account()
                        } else {
                            t.reported_reporter_kind_visitor()
                        };
                        <li class={ReportCard}>
                            <p class={Strong}>{&report.reason}</p>
                            <p class={Words}>{report.details.as_deref().unwrap_or(t.reported_no_details())}</p>
                            <p class={Muted}>
                                {t.reported_report_attribution(crate::text::ops::ReportedReportAttribution { reporter_kind: who, timestamp: &when(t, Some(&report.submitted_at)) })}
                            </p>
                        </li>
                    }
                </ul>
            </section>
        </div>
    }
}

// Risk Alerts. Its pages share this file's stylesheet, so they live in this file until the pin has
// `css = path::Owner` (todd-skelton/corten#431).

/// A risk alert status's words, else the status as it is.
pub fn risk_status(t: Ops, value: &str) -> String {
    match value {
        "needs-review" => t.risk_status_needs_review(),
        "manual-payout-review-requested" => t.risk_status_manual_payout_review_requested(),
        "acknowledged" => t.risk_status_acknowledged(),
        other => return other.to_owned(),
    }
    .to_owned()
}

/// An alert kind's words, else the kind as it is.
pub fn alert_kind(t: Ops, value: &str) -> String {
    match value {
        "chargeback-velocity" => t.risk_kind_chargeback_velocity(),
        "new-seller-listing-velocity" => t.risk_kind_listing_velocity(),
        "review-velocity" => t.risk_kind_review_velocity(),
        "young-buyer-spend-velocity" => t.risk_kind_buyer_spend_velocity(),
        other => return other.to_owned(),
    }
    .to_owned()
}

/// A response's words, else the response as it is.
pub fn risk_action(t: Ops, value: &str) -> String {
    match value {
        "acknowledge" => t.risk_action_acknowledge(),
        "request-manual-payout-review" => t.risk_action_request_manual_payout_review(),
        other => return other.to_owned(),
    }
    .to_owned()
}

fn risk_when(t: Ops, at: Option<&str>) -> String {
    at.and_then(parse_timestamp)
        .map_or_else(|| t.risk_not_set().to_owned(), |at| t.date_time(at, DateStyle::Medium, TimeStyle::Short).to_string())
}

fn yes_no(t: Ops, value: bool) -> &'static str {
    if value { t.risk_yes() } else { t.risk_no() }
}

/// A value of the evidence or the threshold as admin-web shows it (`String(value)`): text as it
/// is, anything else as JSON.
fn shown(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

fn evidence(alert: &RiskAlert) -> String {
    alert.evidence.iter().map(|(key, value)| format!("{key}: {}", shown(value))).collect::<Vec<_>>().join(", ")
}

#[component]
fn RiskPill<'a>(t: Ops, value: &'a str) -> impl Render {
    let words = risk_status(t, value);
    html! {
        if value == "needs-review" {
            <span class={toned(BadgeTone::Warning)}>{&words}</span>
        } else {
            <span class={toned(BadgeTone::Neutral)}>{&words}</span>
        }
    }
}

#[component(css = ReportedPage)]
pub fn RisksPage<'a>(t: Ops, screen: &'a RisksScreen) -> impl Render {
    let f = risk_url::Filters::FIELDS;
    let status_now = screen.status.as_deref().unwrap_or("all");
    let kind_now = screen.alert_kind.as_deref().unwrap_or("all");
    let m = &screen.metrics;
    html! {
        <crate::views::PageHeader eyebrow={t.risk_eyebrow()} title={t.risk_title()} description={t.risk_description()} />
        <dl class={(KitStats { surface: StatsSurface::Cards }, Counts)}>
            <Stat label={t.risk_total()} value={m.total_count} note="" tone={StatTone::Neutral} />
            <Stat label={t.risk_needs_review()} value={m.needs_review_count} note="" tone={StatTone::Neutral} />
            <Stat
                label={t.risk_manual_payout_review_candidates()}
                value={m.manual_payout_review_candidate_count}
                note=""
                tone={StatTone::Neutral}
            />
        </dl>
        <section class={Part}>
            <h2 class={PartTitle {}}>{t.risk_filters()}</h2>
            <form class={Filters} method="get" action={risk_url::Risks::default()}>
                <label class={Field}>
                    <span>{t.risk_status()}</span>
                    <select name={f.status}>
                        <option value="all" selected={status_now == "all"}>{t.risk_all_statuses()}</option>
                        for value in risk::STATUSES {
                            <option value={value} selected={value == status_now}>{risk_status(t, value)}</option>
                        }
                    </select>
                </label>
                <label class={Field}>
                    <span>{t.risk_alert_kind()}</span>
                    <select name={f.alert_kind}>
                        <option value="all" selected={kind_now == "all"}>{t.risk_all_kinds()}</option>
                        for value in KINDS {
                            <option value={value} selected={value == kind_now}>{alert_kind(t, value)}</option>
                        }
                    </select>
                </label>
                <button type="submit" class={outline()}>{t.risk_apply_filters()}</button>
            </form>
        </section>
        <section class={Part}>
            <h2 class={PartTitle {}}>{t.risk_queue()}</h2>
            if screen.queue.items.is_empty() {
                <EmptyState title={t.risk_empty_title()}>
                    <p>{t.risk_empty_description()}</p>
                </EmptyState>
            } else {
                <div class={crate::views::TableSheet::FRAMED.tight()}>
                    <KitTable layout={TableLayout::Stack}>
                        <table class={Table} aria-label={t.risk_queue()}>
                            <thead>
                                <tr>
                                    <th scope="col">{t.risk_status()}</th>
                                    <th scope="col">{t.risk_alert_kind()}</th>
                                    <th scope="col">{t.risk_account()}</th>
                                    <th scope="col">{t.risk_manual_payout_review_candidate()}</th>
                                    <th scope="col">{t.risk_evidence()}</th>
                                    <th scope="col">{t.risk_last_triggered()}</th>
                                    <th scope="col">{t.risk_action()}</th>
                                </tr>
                            </thead>
                            <tbody>
                                for alert in &screen.queue.items {
                                    <tr>
                                        <td>
                                            <CellLabel>{t.risk_status()}</CellLabel>
                                            <RiskPill t={t} value={&alert.status} />
                                        </td>
                                        <td>
                                            <CellLabel>{t.risk_alert_kind()}</CellLabel>
                                            {alert_kind(t, &alert.alert_kind)}
                                        </td>
                                        <td class={Words}>
                                            <CellLabel>{t.risk_account()}</CellLabel>
                                            {&alert.account_id}
                                        </td>
                                        <td>
                                            <CellLabel>{t.risk_manual_payout_review_candidate()}</CellLabel>
                                            {yes_no(t, alert.manual_payout_review_candidate)}
                                        </td>
                                        <td class={Words}>
                                            <CellLabel>{t.risk_evidence()}</CellLabel>
                                            {evidence(alert)}
                                        </td>
                                        <td>
                                            <CellLabel>{t.risk_last_triggered()}</CellLabel>
                                            {risk_when(t, alert.last_triggered_at.as_deref())}
                                        </td>
                                        <td>
                                            <CellLabel>{t.risk_action()}</CellLabel>
                                            <a
                                                class={small::outline()}
                                                href={risk_url::Alert { alert_id: &alert.alert_id, after_write: None }}
                                            >
                                                {t.risk_open()}
                                            </a>
                                        </td>
                                    </tr>
                                }
                            </tbody>
                        </table>
                    </KitTable>
                </div>
            }
            <p class={Muted}>
                {t.risk_count_summary(crate::text::ops::RiskCountSummary { count: screen.queue.count, total: screen.queue.total })}
            </p>
        </section>
    }
}

/// A fact of the alert.
#[component(css = ReportedPage)]
fn RiskFact<'a>(label: &'a str, value: &'a str) -> impl Render {
    html! {
        <div>
            <dt>{label}</dt>
            <dd>{value}</dd>
        </div>
    }
}

/// The evidence's or the threshold's entries.
#[component(css = ReportedPage)]
fn Entries<'a>(entries: &'a Map<String, Value>) -> impl Render {
    html! {
        <dl class={Facts}>
            for (key, value) in entries {
                <div>
                    <dt>{key}</dt>
                    <dd class={Words}>{shown(value)}</dd>
                </div>
            }
        </dl>
    }
}

#[component(css = ReportedPage)]
pub fn AlertPage<'a>(t: Ops, p: Pilot, me: &'a str, screen: &'a AlertScreen) -> impl Render {
    let alert = &screen.alert;
    let kind = alert_kind(t, &alert.alert_kind);
    let f = ActionForm::FIELDS;
    let here = risk_url::Alert { alert_id: &alert.alert_id, after_write: None };
    html! {
        let title = t.risk_detail_title(&kind).to_string();
        let last = alert.last_action.as_deref().map(|a| t.risk_last_action(crate::text::ops::RiskLastAction { action: &risk_action(t, a), timestamp: &risk_when(t, alert.last_action_at.as_deref()) }).to_string());
        <platform::section::BackHeader
            href={&risk_url::Risks::default().href()}
            back={t.risk_back()}
            title={&title}
            description={t.risk_detail_description()}
        />
        if let Some(refusal) = &screen.refusal {
            <p class={(Callout::DANGER, CalloutApart {})} role="alert" tabindex="-1" autofocus>{refusal}</p>
        }
        if let Some(words) = &screen.unconfirmed {
            <Unconfirmed t={t} words={words} here={&here.href()} />
        }
        if screen.catching_up {
            <p class={(Callout::INFO, CalloutApart {})} role="status">{crate::views::saved_unseen(p)}</p>
        }
        <div class={Panels}>
            <section class={Panel}>
                <h2 class={PartTitle {}}>{t.risk_queue_item()}</h2>
                <dl class={Facts}>
                    <RiskFact label={t.risk_status()} value={&risk_status(t, &alert.status)} />
                    <RiskFact label={t.risk_alert_kind()} value={&kind} />
                    <RiskFact label={t.risk_account()} value={&alert.account_id} />
                    <RiskFact label={t.risk_severity()} value={&alert.severity} />
                    <RiskFact
                        label={t.risk_manual_payout_review_candidate()}
                        value={yes_no(t, alert.manual_payout_review_candidate)}
                    />
                    <RiskFact label={t.risk_first_triggered()} value={&risk_when(t, alert.first_triggered_at.as_deref())} />
                    <RiskFact label={t.risk_last_triggered()} value={&risk_when(t, alert.last_triggered_at.as_deref())} />
                </dl>
                if let Some(last) = &last {
                    <LatestAction
                        t={t}
                        words={last}
                        note={alert.last_action_note.as_deref()}
                        person={person(t, alert.last_action_by_user_id.as_deref(), me)}
                    />
                }
                <form class={Moderate} method="post" action={&here}>
                    <input type="hidden" name={f.action_id} value={&screen.action_id}>
                    <input type="hidden" name={f.seen} value={seen(alert.last_action_at.as_deref())}>
                    <label class={Field}>
                        <span>{t.risk_action_note()}</span>
                        <span class={Muted}>{t.risk_action_note_limit(risk::NOTE_MAX)}</span>
                        <textarea name={f.note} rows="3" maxlength={risk::NOTE_MAX}>{&screen.note}</textarea>
                    </label>
                    <div class={Actions}>
                        if alert.manual_payout_review_candidate {
                            <button
                                type="submit"
                                class={destructive()}
                                name={f.action}
                                value="request-manual-payout-review"
                            >
                                {t.risk_action_request_manual_payout_review()}
                            </button>
                        }
                        <button type="submit" class={outline()} name={f.action} value="acknowledge">
                            {t.risk_action_acknowledge()}
                        </button>
                    </div>
                </form>
            </section>
            <section class={Panel}>
                <h2 class={PartTitle {}}>{t.risk_evidence()}</h2>
                <Entries entries={&alert.evidence} />
            </section>
            <section class={Panel}>
                <h2 class={PartTitle {}}>{t.risk_threshold()}</h2>
                <Entries entries={&alert.threshold} />
            </section>
        </div>
    }
}
