//! Commercial Terms (`CommercialTermsHomePage`). Top to bottom: the header with its two create links,
//! the fee lock banner, the load and write banners, the published seller fee schedule, and the
//! active and scheduled terms as cards (one column on a phone, more as the width allows). A sheet
//! opens over the page as an open `<dialog>` closed by a link back to the page; corten-ui's dialog
//! makes it modal with JavaScript. Every form is a plain post or get; the script only re-reads Create
//! account override when its account changes, which a button does without it.
use corten::{
    i18n::{DateStyle, TimeStyle, parse_timestamp},
    prelude::*,
};
use platform::callout::Callout;
use platform::{
    buttons::{outline, primary},
    heading::{Eyebrow, HeadRow, HeadStack, LeadTitle, PageTitle, PartTitle, SubTitle},
    numeric_value::MoneyDisplay,
    ui::table::{CellLabel, Table as KitTable, TableLayout},
};

use crate::{
    commerce::{
        money_display, percent,
        terms::{
            AccountOption, Agreement, Fees, HistoryItem, Phase, Published, Schedule, Sheet, Term, TermsForm, TermsScreen, url,
        },
    },
    text::{Com, Pilot},
    views::toned_by_name,
};

/// The open sheet's title, which names it.
#[derive(Id)]
pub struct TermsSheetTitleId;

/// The moment itself, with its zone: terms start and end at an hour, not on a day.
fn moment(t: Com, at: &str) -> String {
    parse_timestamp(at).map_or_else(|| at.to_owned(), |at| t.date_time(at, DateStyle::Medium, TimeStyle::Short).to_string())
}

/// A value that is words or a date, beside the ones that are figures.
fn words(text: impl Into<String>) -> MoneyDisplay {
    MoneyDisplay::Fallback(text.into())
}

/// The fee as "rate + fixed".
fn fee(t: Com, bps: i64, fixed: &str) -> MoneyDisplay {
    format!("{} + {}", percent(bps), money_display(t, fixed, "USD").text()).into()
}

/// A Shipping Allowance, or that the override follows the schedule when it states none.
fn allowance(t: Com, bps: Option<i64>) -> MoneyDisplay {
    bps.map_or_else(|| words(t.ct_follows_schedule()), |bps| percent(bps).into())
}

/// When terms end, or that they have no end.
fn until(t: Com, fees: &Fees) -> String {
    fees.effective_until.as_deref().map_or_else(|| t.ct_open_ended().to_owned(), |at| moment(t, at))
}

/// When published terms started, or None when they don't say.
fn published_from(t: Com, published: &Published) -> String {
    published.effective_from.as_deref().map_or_else(|| t.ct_none().to_owned(), |at| moment(t, at))
}

/// An effective window, "from \u{2013} until".
fn window(t: Com, fees: &Fees) -> String {
    format!("{} \u{2013} {}", moment(t, &fees.effective_from), until(t, fees))
}

fn source(t: Com, published: &Published) -> &'static str {
    if published.source == "policy" { t.ct_published_policy() } else { t.ct_fallback_policy() }
}

fn href(open: url::Open) -> String {
    url::Terms { open }.href()
}

#[component]
fn TermsBadge<'a>(words: &'a str, tone: &'static str) -> impl Render {
    html! { <span class={toned_by_name(tone)}>{words}</span> }
}

/// A term's status, in the words its form offers it by. One the form does not offer is shown as it is.
fn status(t: Com, code: &str) -> &str {
    match code {
        "active" => t.ct_active(),
        "inactive" => t.ct_inactive(),
        other => other,
    }
}

/// The kinds of account a schedule is for, as the API names them and in words.
fn account_types(t: Com) -> [(&'static str, &'static str); 3] {
    [("personal", t.ct_personal()), ("business", t.ct_business()), ("enterprise", t.ct_enterprise())]
}

/// What a revision did, from its event's type (`commercial-terms.schedule.revised`).
fn revision(p: Pilot, event: &str) -> &str {
    match event.rsplit('.').next() {
        Some("created") => p.terms_history_created(),
        Some("revised") => p.terms_history_revised(),
        _ => event,
    }
}

/// Two sets of terms side by side (`ComparisonModule`).
#[component(css = TermsPage)]
fn TermsCompare<'a>(
    t: Com,
    title: &'a str,
    left: &'a str,
    right: &'a str,
    rows: Vec<(&'a str, MoneyDisplay, MoneyDisplay)>,
) -> impl Render {
    html! {
        <section class={Part}>
            <h3 class={SubTitle {}}>{title}</h3>
            <div class={crate::views::TableSheet::FRAMED}>
                <KitTable layout={TableLayout::Stack}>
                    <table aria-label={title}>
                        <thead>
                            <tr>
                                <th scope="col">{t.ct_term()}</th>
                                <th scope="col">{left}</th>
                                <th scope="col">{right}</th>
                            </tr>
                        </thead>
                        <tbody>
                            for (label, a, b) in rows {
                                <tr>
                                    <th scope="row">{label}</th>
                                    <td class={Words}>
                                        <CellLabel>{left}</CellLabel>
                                        {a}
                                    </td>
                                    <td class={Words}>
                                        <CellLabel>{right}</CellLabel>
                                        {b}
                                    </td>
                                </tr>
                            }
                        </tbody>
                    </table>
                </KitTable>
            </div>
        </section>
    }
}

/// A schedule's or override's revisions (`RevisionHistory`).
#[component(css = TermsPage)]
fn TermsHistory<'a>(t: Com, p: Pilot, history: &'a [HistoryItem]) -> impl Render {
    html! {
        <section class={Part}>
            <h3 class={SubTitle {}}>{t.ct_revision_history()}</h3>
            if history.is_empty() {
                <p class={Muted}>{t.ct_no_revision_history()}</p>
            } else {
                <ol class={Timeline}>
                    for item in history {
                        <li>
                            <p class={Strong}>
                                {t.ct_history_event_status(crate::text::com::CtHistoryEventStatus { event_type: revision(p, &item.event_type), status: status(t, &item.status) })}
                            </p>
                            <p class={Muted}>{t.ct_history_actor(&item.actor_user_id)}</p>
                            <p class={Small}>{moment(t, &item.recorded_at)}</p>
                        </li>
                    }
                </ol>
            }
        </section>
    }
}

/// An instant as its field holds it: in UTC, without the zone (`instant` puts it back).
/// What is no time stays as it was typed.
fn utc_field(at: &str) -> &str {
    let at = at.trim();
    at.strip_suffix('Z').filter(|time| time.parse::<jiff::civil::DateTime>().is_ok()).unwrap_or(at)
}

/// The fee fields every form shares (`TermsFields`). A schedule always states a Shipping
/// Allowance; an override's may be left blank to follow the schedule.
#[component(css = TermsPage)]
fn TermsFields<'a>(t: Com, p: Pilot, form: &'a TermsForm, submit: &'a str, follows_schedule_when_blank: bool) -> impl Render {
    let f = TermsForm::FIELDS;
    html! {
        <label class={Field}><span>{t.ct_label()}</span><input type="text" name={f.label} value={&form.label} required></label>
        <label class={Field}>
            <span>{t.ct_marketplace_fee_bps()}</span>
            <input
                type="number"
                name={f.marketplace_sales_fee_percentage_bps}
                value={&form.marketplace_sales_fee_percentage_bps}
                min="0"
                max="10000"
                required
            >
            <span class={Small}>{p.terms_bps_hint()}</span>
        </label>
        <label class={Field}>
            <span>{t.ct_marketplace_fixed_amount()}</span>
            <input
                type="text"
                name={f.marketplace_sales_fee_fixed_amount}
                value={&form.marketplace_sales_fee_fixed_amount}
                inputmode="decimal"
                required
            >
        </label>
        <label class={Field}>
            <span>{t.ct_shipping_allowance_bps()}</span>
            <input
                type="number"
                name={f.shipping_allowance_percentage_bps}
                value={&form.shipping_allowance_percentage_bps}
                min="0"
                max="10000"
                required={!follows_schedule_when_blank}
            >
            if follows_schedule_when_blank {
                <span class={Small}>{t.ct_shipping_allowance_follows_schedule_hint()}</span>
            }
        </label>
        <label class={Field}>
            <span>{t.ct_status()}</span>
            <select name={f.status} required>
                <option value="active" selected={form.status == "active"}>{t.ct_active()}</option>
                <option value="inactive" selected={form.status == "inactive"}>{t.ct_inactive()}</option>
            </select>
        </label>
        <label class={Field}>
            <span>{t.ct_effective_from()}</span>
            <input type="datetime-local" step="0.001" name={f.effective_from} value={utc_field(&form.effective_from)} required>
            <span class={Small}>{p.terms_utc_hint()}</span>
        </label>
        <label class={Field}>
            <span>{t.ct_effective_until()}</span>
            <input type="datetime-local" step="0.001" name={f.effective_until} value={utc_field(&form.effective_until)}>
            <span class={Small}>{p.terms_until_hint()}</span>
        </label>
        <button type="submit" class={primary()}>{submit}</button>
    }
}

/// Why the last write was not saved.
#[component(css = TermsPage)]
fn NotSaved<'a>(t: Com, error: &'a str) -> impl Render {
    html! {
        <div class={Callout::DANGER} role="alert" tabindex="-1" autofocus>
            <p class={Strong}>{t.ct_change_rejected()}</p>
            <p>{error}</p>
        </div>
    }
}

/// A sheet over the page (`ResponsiveEditSheet`), closed by a link back to it. A refused write is
/// said here, since the sheet covers the page.
#[component(css = TermsPage)]
fn TermsSheet<'a, C: Render>(
    t: Com,
    title: &'a str,
    description: Option<&'a str>,
    close: &'a str,
    error: Option<&'a str>,
    children: C,
) -> impl Render {
    let back = refs();
    let page = url::Terms::default().href();
    html! {
        <dialog
            class={Drawer}
            open
            aria-labelledby={TermsSheetTitleId}
            on:connect={corten_ui::dialog::modalClosedBy(target, back, signal)}
        >
            <header class={Head}>
                <div>
                    <h2 id={TermsSheetTitleId} class={LeadTitle {}}>{title}</h2>
                    if let Some(description) = description {
                        <p>{description}</p>
                    }
                </div>
                <a ref={back} class={Close} href={&page} aria-label={close}>"\u{d7}"</a>
            </header>
            if let Some(error) = error {
                <NotSaved t={t} error={error} />
            }
            {children}
        </dialog>
    }
}

/// The facts a sheet starts with (`KeyValueList`).
#[component(css = TermsPage)]
fn TermsFacts(rows: Vec<(&'static str, MoneyDisplay)>) -> impl Render {
    html! {
        <dl class={FactList}>
            for (key, value) in rows {
                <div>
                    <dt>{key}</dt>
                    <dd>{value}</dd>
                </div>
            }
        </dl>
    }
}

#[component(css = TermsPage)]
fn ScheduleSheet<'a>(
    t: Com,
    p: Pilot,
    schedule: &'a Schedule,
    active: Option<&'a Schedule>,
    sent: Option<&'a TermsForm>,
    error: Option<&'a str>,
) -> impl Render {
    let f = TermsForm::FIELDS;
    let fees = &schedule.fees;
    let form = sent.cloned().unwrap_or_else(|| TermsForm::from_fees(fees));
    let none = || words(t.ct_none());
    let kind = account_types(t).into_iter().find(|(code, _)| *code == schedule.account_type);
    let kind = kind.map_or(schedule.account_type.as_str(), |(_, words)| words);
    let rows = vec![
        (t.ct_label(), active.map_or_else(none, |a| words(&a.fees.label)), words(&fees.label)),
        (
            t.ct_marketplace_fee(),
            active.map_or_else(none, |a| {
                fee(t, a.fees.marketplace_sales_fee_percentage_bps, &a.fees.marketplace_sales_fee_fixed_amount)
            }),
            fee(t, fees.marketplace_sales_fee_percentage_bps, &fees.marketplace_sales_fee_fixed_amount),
        ),
        (
            t.ct_shipping_allowance(),
            active.map_or_else(none, |a| allowance(t, a.fees.shipping_allowance_percentage_bps)),
            allowance(t, fees.shipping_allowance_percentage_bps),
        ),
        (t.ct_effective_window(), active.map_or_else(none, |a| words(window(t, &a.fees))), words(window(t, fees))),
    ];
    let facts = vec![
        (t.ct_status(), words(status(t, &fees.status))),
        (t.ct_account_type(), words(kind)),
        (t.ct_effective_from(), words(moment(t, &fees.effective_from))),
        (t.ct_effective_until(), words(until(t, fees))),
    ];
    html! {
        <TermsSheet
            t={t}
            title={&fees.label}
            description={Some(t.ct_schedule_sheet_description())}
            close={t.ct_close_schedule()}
            error={error}
        >
            <TermsFacts rows={facts} />
            <TermsCompare
                t={t}
                title={t.ct_compare_active_schedule()}
                left={t.ct_active_schedule()}
                right={t.ct_selected_revision()}
                rows={rows}
            />
            <TermsHistory t={t} p={p} history={&schedule.history} />
            <section class={Part}>
                <h3 class={SubTitle {}}>{t.ct_revise_schedule()}</h3>
                <form class={Form} method="post">
                    <input type="hidden" name={f.intent} value="revise-schedule">
                    <input type="hidden" name={f.id} value={&schedule.schedule_id}>
                    <TermsFields
                        t={t}
                        p={p}
                        form={&form}
                        submit={t.ct_save_schedule_revision()}
                        follows_schedule_when_blank={false}
                    />
                </form>
            </section>
        </TermsSheet>
    }
}

#[component(css = TermsPage)]
fn AgreementSheet<'a>(
    t: Com,
    p: Pilot,
    agreement: &'a Agreement,
    published: Option<&'a Published>,
    sent: Option<&'a TermsForm>,
    error: Option<&'a str>,
) -> impl Render {
    let f = TermsForm::FIELDS;
    let fees = &agreement.fees;
    let form = sent.cloned().unwrap_or_else(|| TermsForm::from_fees(fees));
    let facts = vec![
        (t.ct_account(), words(format!("{} ({})", agreement.account(), agreement.account_id))),
        (t.ct_status(), words(status(t, &fees.status))),
        (t.ct_effective_from(), words(moment(t, &fees.effective_from))),
        (t.ct_effective_until(), words(until(t, fees))),
    ];
    html! {
        <TermsSheet
            t={t}
            title={&fees.label}
            description={Some(t.ct_agreement_sheet_description())}
            close={t.ct_close_agreement()}
            error={error}
        >
            <TermsFacts rows={facts} />
            if let Some(published) = published {
                <TermsCompare
                    t={t}
                    title={t.ct_compare_published_schedule()}
                    left={source(t, published)}
                    right={t.ct_account_override()}
                    rows={vec![
                        (t.ct_label(), words(&published.value.label), words(&fees.label)),
                        (
                            t.ct_marketplace_fee(),
                            fee(t, published.value.marketplace_sales_fee_percentage_bps, &published.value.marketplace_sales_fee_fixed_amount),
                            fee(t, fees.marketplace_sales_fee_percentage_bps, &fees.marketplace_sales_fee_fixed_amount),
                        ),
                        (
                            t.ct_shipping_allowance(),
                            percent(published.value.shipping_allowance_percentage_bps).into(),
                            allowance(t, fees.shipping_allowance_percentage_bps),
                        ),
                        (t.ct_marketplace_fee_cap(), money_display(t, &published.value.marketplace_sales_fee_cap_amount, "USD"), words(t.ct_none())),
                        (t.ct_effective_from(), words(published_from(t, published)), words(moment(t, &fees.effective_from))),
                    ]}
                />
            }
            <TermsHistory t={t} p={p} history={&agreement.history} />
            <section class={Part}>
                <h3 class={SubTitle {}}>{t.ct_revise_override()}</h3>
                <form class={Form} method="post">
                    <input type="hidden" name={f.intent} value="revise-agreement">
                    <input type="hidden" name={f.id} value={&agreement.agreement_id}>
                    <TermsFields
                        t={t}
                        p={p}
                        form={&form}
                        submit={t.ct_save_account_override()}
                        follows_schedule_when_blank={true}
                    />
                </form>
            </section>
        </TermsSheet>
    }
}

#[component(css = TermsPage)]
fn CreateScheduleSheet<'a>(t: Com, p: Pilot, form: TermsForm, account_type: &'a str, error: Option<&'a str>) -> impl Render {
    let f = TermsForm::FIELDS;
    let kinds = account_types(t);
    html! {
        <TermsSheet t={t} title={t.ct_create_schedule()} description={None} close={t.ct_close_create_schedule()} error={error}>
            <form class={Form} method="post">
                <input type="hidden" name={f.intent} value="create-schedule">
                <label class={Field}>
                    <span>{t.ct_account_type()}</span>
                    <select name={f.account_type} required>
                        for (value, words) in kinds {
                            <option value={value} selected={account_type == value}>{words}</option>
                        }
                    </select>
                </label>
                <TermsFields t={t} p={p} form={form} submit={t.ct_save_schedule()} follows_schedule_when_blank={false} />
            </form>
        </TermsSheet>
    }
}

/// Create account override. The account's select belongs to the save form, so a save always sends
/// the account on screen. Choosing an account re-reads the starting terms for it, through the
/// page's script; without one a button does, which says so: it replaces what was typed.
#[component(css = TermsPage, js = TermsPage)]
fn CreateAgreementSheet<'a>(
    t: Com,
    p: Pilot,
    form: TermsForm,
    accounts: &'a [AccountOption],
    chosen_account: &'a str,
    error: Option<&'a str>,
) -> impl Render {
    let f = TermsForm::FIELDS;
    html! {
        <TermsSheet
            t={t}
            title={t.ct_create_account_override()}
            description={Some(t.ct_create_account_override_description())}
            close={t.ct_close_create_override()}
            error={error}
        >
            <form class={Form} method="post">
                <input type="hidden" name={f.intent} value="create-agreement">
                <label class={Field}>
                    <span>{t.ct_account()}</span>
                    <select name={f.account_id} required on:change={js::prefill(target)}>
                        for option in accounts {
                            <option value={&option.account_id} selected={option.account_id == chosen_account}>
                                {t.ct_account_option(crate::text::com::CtAccountOption { display_name: &option.display_name, account_type: &option.account_type })}
                            </option>
                        }
                    </select>
                </label>
                <TermsFields t={t} p={p} form={form} submit={t.ct_save_account_override()} follows_schedule_when_blank={true} />
                <button type="submit" class={(outline(), Unscripted)} name={f.review} value="account" formnovalidate>
                    {p.terms_start_from_account()}
                </button>
            </form>
        </TermsSheet>
    }
}

/// An active or scheduled term (`CommercialTermCardView`).
#[component(css = TermsPage)]
fn TermCard<'a>(t: Com, term: &'a Term) -> impl Render {
    let fees = term.fees();
    let (phase, at) = term.phase();
    let when = match phase {
        Phase::Scheduled => t.ct_effective(&moment(t, at)).to_string(),
        Phase::Expiring => t.ct_override_expires(&moment(t, at)).to_string(),
        Phase::InEffect => t.ct_effective_since(&moment(t, at)).to_string(),
    };
    // admin-web's `term.phase === "scheduled" ? "warning" : "success"`: every active term is active.
    let tone = if phase == Phase::Scheduled { "warning" } else { "success" };
    let (open, subtitle, account) = match term {
        Term::Schedule { id, item, .. } => (
            url::Open { schedule: Some(id.clone()), ..url::Open::default() },
            t.ct_schedule_for(&item.account_type).to_string(),
            None,
        ),
        Term::Agreement { id, item, .. } => {
            (url::Open { agreement: Some(id.clone()), ..url::Open::default() }, item.account(), Some(item.account_id.clone()))
        }
    };
    html! {
        <li class={Term}>
            <TermsBadge words={status(t, &fees.status)} tone={tone} />
            <h3 class={SubTitle {}}>{&fees.label}</h3>
            <p class={Muted}>{subtitle}</p>
            if let Some(account) = account {
                <p class={(Small, Words)}>{account}</p>
            }
            <p class={Strong}>{when}</p>
            <p class={Small}>{fee(t, fees.marketplace_sales_fee_percentage_bps, &fees.marketplace_sales_fee_fixed_amount)}</p>
            <a class={outline()} href={href(open)}>{t.ct_review()}</a>
        </li>
    }
}

#[component(css, js)]
pub fn TermsPage<'a>(t: Com, p: Pilot, screen: &'a TermsScreen) -> impl Render {
    let error = screen.error.as_deref();
    let sent = |intent: &str| screen.sent.as_ref().filter(|s| s.intent == intent);
    let list = screen.home.as_ref().map_or(&[][..], |home| &home.active_terms);
    let asked = match &screen.sheet {
        Sheet::CreateAgreement { account } => account.as_deref(),
        _ => None,
    };
    let chosen_account = sent("create-agreement").map_or_else(|| chosen(&screen.accounts, asked), |s| s.account_id.as_str());
    html! {
        <div class={Page}>
            <header class={HeadRow {}}>
                <div class={HeadStack {}}>
                    <p class={Eyebrow {}}>{t.ct_eyebrow()}</p>
                    <h1 class={PageTitle {}}>{t.ct_title()}</h1>
                    <p class={Muted}>{t.ct_description()}</p>
                </div>
                <div class={Actions}>
                    <a
                        class={outline()}
                        href={href(url::Open { create: Some("schedule".into()), ..url::Open::default() })}
                    >
                        {t.ct_create_schedule()}
                    </a>
                    <a class={primary()} href={href(url::Open { create: Some("agreement".into()), ..url::Open::default() })}>
                        {t.ct_create_account_override()}
                    </a>
                </div>
            </header>
            <div class={Callout::WARNING} role="note">
                <p class={Strong}>{t.ct_fee_lock_title()}</p>
                <p>{t.ct_fee_lock_description()}</p>
            </div>
            if let Some(error) = &screen.load_error {
                <div class={Callout::DANGER} role="alert">
                    <p class={Strong}>{t.ct_unavailable()}</p>
                    <p>{error}</p>
                </div>
            }
            if let (Sheet::None, Some(error)) = (&screen.sheet, &screen.error) {
                <NotSaved t={t} error={error} />
            }
            if screen.catching_up {
                <p class={Callout::INFO} role="status">{crate::views::saved_unseen(p)}</p>
            }
            if let Some(published) = &screen.published {
                <section class={(Panel, Featured)} aria-labelledby="ct-published">
                    <TermsBadge
                        words={source(t, published)}
                        tone={if published.source == "policy" { "success" } else { "warning" }}
                    />
                    <h2 class={PartTitle {}} id="ct-published">{&published.value.label}</h2>
                    <TermsFacts
                        rows={vec![
                            (t.ct_marketplace_fee(), fee(t, published.value.marketplace_sales_fee_percentage_bps, &published.value.marketplace_sales_fee_fixed_amount)),
                            (t.ct_marketplace_fee_cap(), money_display(t, &published.value.marketplace_sales_fee_cap_amount, "USD")),
                            (t.ct_shipping_allowance(), percent(published.value.shipping_allowance_percentage_bps).into()),
                            (t.ct_effective_from(), words(published_from(t, published))),
                        ]}
                    />
                </section>
            }
            <section class={Part} aria-labelledby="ct-active">
                <h2 class={PartTitle {}} id="ct-active">{t.ct_active_and_scheduled()}</h2>
                <ul class={Cards}>
                    for term in list {
                        <TermCard t={t} term={term} />
                    }
                </ul>
            </section>
            match &screen.sheet {
                Sheet::Schedule(schedule) => {
                    <ScheduleSheet
                        t={t}
                        p={p}
                        error={error}
                        schedule={schedule}
                        active={screen.home.as_ref().and_then(|home| home.schedule_comparison.as_ref())}
                        sent={sent("revise-schedule")}
                    />
                }
                Sheet::Agreement(agreement) => {
                    <AgreementSheet
                        t={t}
                        p={p}
                        error={error}
                        agreement={agreement}
                        published={screen.published.as_ref()}
                        sent={sent("revise-agreement")}
                    />
                }
                Sheet::CreateSchedule => {
                    if let Some(home) = &screen.home {
                        <CreateScheduleSheet
                            t={t}
                            p={p}
                            error={error}
                            form={sent("create-schedule").cloned().unwrap_or_else(|| TermsForm::starting(&home.starting_terms.schedule, t.ct_new_schedule()))}
                            account_type={sent("create-schedule").map_or("business", |s| s.account_type.as_str())}
                        />
                    }
                }
                Sheet::CreateAgreement { .. } => {
                    <CreateAgreementSheet
                        t={t}
                        p={p}
                        error={error}
                        form={sent("create-agreement").cloned().unwrap_or_else(|| {
                            let kind = screen.accounts.iter().find(|a| a.account_id == chosen_account).map(|a| a.account_type.as_str());
                            match &screen.home {
                                Some(home) => TermsForm::starting(home.starting_terms.overrides.for_type(kind), t.ct_new_override()),
                                None => TermsForm::default(),
                            }
                        })}
                        accounts={&screen.accounts}
                        chosen_account={chosen_account}
                    />
                }
                Sheet::None => {}
            }
        </div>
    }
}

/// The account Create account override opens on: the one asked for when it can have an override,
/// else the first (admin-web's `firstAccountId`).
fn chosen<'a>(accounts: &'a [AccountOption], asked: Option<&str>) -> &'a str {
    accounts
        .iter()
        .find(|a| Some(a.account_id.as_str()) == asked)
        .or_else(|| accounts.first())
        .map_or("", |a| a.account_id.as_str())
}
