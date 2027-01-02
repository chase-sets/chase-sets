//! The Seller Desk's repricing page (marketplace's `PricingRepricingPolicyListPage` and
//! `PolicyEditorDrawer`'s preset tier): the header with Pricing Health, Recommendations and Create
//! repricing policy, what a write was refused for, the halt with its confirmation, the editor when
//! the address opens it, the policies with Pause and Resume, and the recent dry runs.
//!
//! Every action is a form and works without JavaScript; the editor's controls are a GET form, so
//! its address holds the policy (`repricing`). The page's script applies a choice as it changes.
//! A write's request Pricing did not install, and the account's others, are info banners with
//! marketplace's words (`repricingConfigurationMessage`).
//! A dry run that has not finished is relayed live (`<corten-live>`), and its part says the preview
//! is running with a link to read the page again for a reader without a script. One column on a
//! phone, where the tables are a card per row; the editor's controls beside its preview from
//! 64rem.
use corten::{SubmitKey, i18n::Currency, prelude::*};
use platform::{
    buttons::{destructive, outline, primary},
    callout::Callout,
    fold::Fold,
    heading::{BackLink, Eyebrow, HeadRow, HeadStack, PageTitle, PartTitle, SubTitle},
    numeric_value::{MoneyDisplay, NumericValue},
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        chip::{Chip, Chips},
        empty_state::EmptyState,
        stats::{Stat, StatTone, Stats as KitStats, StatsSurface},
        visually_hidden::VisuallyHidden,
    },
};

use crate::{
    api::{
        ConfigurationReceipt, RepricingActivityListing, RepricingActivityRow, RepricingAnchor, RepricingCategory,
        RepricingCeiling, RepricingCondition, RepricingDryRun, RepricingFloor, RepricingHalt, RepricingOffset,
        RepricingPolicyRow, RepricingPrerequisites, RepricingRounding, RepricingRule, RepricingScope, RepricingScopePreview,
        RepricingTerminal, RepricingTolerance, RepricingTrace,
    },
    app::url,
    clock::Clock,
    repricing::{
        DryRunView, EditorPart, EditorScreen, Floor, Place, Policies, Preset, RepricingScreen, RunEditor, Traces, WriteForm,
        configuration_message,
    },
    repricing_policy::{ALWAYS_COUNTED, FILTERS, Place as PolicyPlace, PolicyForm, PolicyScreen},
    text::{Pilot, RepricingMsg},
};

use super::product_options::options_text;

corten::script::script!(pub mod handlers = "repricing_page.js");

/// The editor's form, which Activate in the dry run's part also posts.
#[derive(Id, Clone, Copy)]
pub struct EditorFormId;
/// A policy's editor's form, or the create editor's opened up, which the dry run's part also posts
/// (its next samples, read again, and the opened editor's Activate).
#[derive(Id, Clone, Copy)]
pub struct ReviseFormId;
/// The dry run's part, which its live relay draws again.
#[derive(Id)]
pub struct DryRunPartId;
/// The halt's confirmation.
#[derive(Id, Clone, Copy)]
pub struct HaltDialogId;
/// A policy's Delete confirmation.
#[derive(Id, Clone, Copy)]
pub struct DeleteDialogId;

/// No arguments, for a message found by its key that takes none.
const NONE: [(&str, &str); 0] = [];

/// A message found by its key, or the key's last part when the catalog has none.
pub(super) fn keyed(t: RepricingMsg, key: &str) -> String {
    t.by_key(key, &NONE).map_or_else(|| key.rsplit('.').next().unwrap_or(key).to_owned(), |m| m.to_string())
}

fn count(t: RepricingMsg, n: u64) -> String {
    t.number(n).to_string()
}

/// An amount in the rule's currency, or the bare amount without one (`formatRepricingMoney`).
fn money(t: RepricingMsg, amount: &str, currency: Option<&str>) -> String {
    match (platform::money::decimal(amount), currency.and_then(|c| Currency::parse(c.trim()))) {
        (Some(value), Some(currency)) => t.money(value, currency).to_string(),
        _ => amount.to_owned(),
    }
}

fn shipping_benefit(t: RepricingMsg, trace: &RepricingTrace, currency: Option<&str>) -> Option<String> {
    let benefit = trace.shipping_benefit.as_ref()?;
    let threshold = money(t, &benefit.threshold, currency);
    let source = match benefit.reason.as_str() {
        "faster-sale" => t.activity_shipping_faster(),
        "both" => t.activity_shipping_both(),
        _ => t.activity_shipping_cost(),
    };
    Some(match &benefit.estimated_gain {
        Some(gain) => t
            .activity_shipping_gain(crate::text::repricing_msg::ActivityShippingGain {
                gain: &money(t, gain, currency),
                source,
                threshold: &threshold,
            })
            .to_string(),
        None => t
            .activity_shipping_small(crate::text::repricing_msg::ActivityShippingSmall { source, threshold: &threshold })
            .to_string(),
    })
}

/// What sold after a listing's last price change near a shipping threshold: the decision, unless the
/// gain line (in `gain_currency`) describes that same snapped price, and the units sold at that price
/// since (observed, not attributed). Amounts are in the currency the price was applied in, never the
/// policy's current rule's, which may since have changed currency or gone. A change recorded without
/// its currency names the decision without amounts and no sales, rather than guess a currency.
fn shipping_outcome(clock: Clock, t: RepricingMsg, row: &RepricingActivityRow, gain_currency: Option<&str>) -> Option<String> {
    let sales = row.shipping_threshold_sales.as_ref()?;
    let currency = sales.currency_code.as_deref().map(str::trim).filter(|c| Currency::parse(c).is_some());
    let gain_names_it = row.trace.shipping_benefit.as_ref().is_some_and(|benefit| {
        sales.decision == "snapped"
            && currency.zip(gain_currency).is_some_and(|(sold, gain)| sold.eq_ignore_ascii_case(gain.trim()))
            && sales.threshold_amount.as_deref() == Some(benefit.threshold.as_str())
            && row.trace.target_price_amount.as_deref() == Some(sales.price_amount.as_str())
    });
    let decision = match (sales.decision.as_str(), &sales.threshold_amount, currency) {
        _ if gain_names_it => None,
        ("snapped", Some(threshold), Some(currency)) => {
            Some(t.activity_shipping_after_snapped(&money(t, threshold, Some(currency))).to_string())
        }
        ("snapped", _, _) => Some(t.activity_shipping_after_snapped_unpriced().to_string()),
        ("kept", _, _) => Some(t.activity_shipping_after_kept().to_string()),
        ("floor", _, _) => Some(t.activity_shipping_after_floor().to_string()),
        _ => None,
    };
    let sold = currency.zip(sales.units).map(|(currency, units)| {
        let price = money(t, &sales.price_amount, Some(currency));
        let date = clock.day(&sales.applied_at);
        if units > 0 {
            t.activity_shipping_sold(crate::text::repricing_msg::ActivityShippingSold {
                count: &count(t, units),
                price: &price,
                date: &date,
            })
            .to_string()
        } else {
            t.activity_shipping_unsold(crate::text::repricing_msg::ActivityShippingUnsold { price: &price, date: &date })
                .to_string()
        }
    });
    let line = [decision, sold].into_iter().flatten().collect::<Vec<_>>().join(" ");
    (!line.is_empty()).then_some(line)
}

/// A policy's status badge: an active policy reads Paused by halt while the halt is engaged
/// (`repricingStatusBadge`).
fn status(t: RepricingMsg, status: &str, halted: bool) -> (&'static str, BadgeTone) {
    match status {
        "active" if halted => (t.shared_status_halt_paused(), BadgeTone::Warning),
        "active" => (t.shared_status_active(), BadgeTone::Success),
        "paused" => (t.shared_status_paused(), BadgeTone::Neutral),
        _ => (t.shared_status_deleted(), BadgeTone::Neutral),
    }
}

/// The scope's words (`repricingScopeLabel`).
fn scope(t: RepricingMsg, scope: Option<&RepricingScope>) -> String {
    match scope {
        Some(RepricingScope::CatalogFilter { category_ids }) => {
            t.shared_scope_catalog_filter(&count(t, category_ids.len() as u64)).to_string()
        }
        Some(RepricingScope::ListingSet { listing_ids }) => {
            t.shared_scope_listing_set(&count(t, listing_ids.len() as u64)).to_string()
        }
        Some(RepricingScope::AllListings) | None => t.shared_scope_all_listings().to_owned(),
    }
}

/// The day's changes against the cap (`repricingBudgetLabel`).
fn budget(t: RepricingMsg, used: u64, cap: Option<u64>) -> String {
    let used = count(t, used);
    match cap {
        Some(cap) => t
            .shared_budget_capped(crate::text::repricing_msg::SharedBudgetCapped { used: &used, cap: &count(t, cap) })
            .to_string(),
        None => t.shared_budget_uncapped(&used).to_string(),
    }
}

fn dry_run_status(t: RepricingMsg, status: &str) -> (&'static str, BadgeTone) {
    match status {
        "queued" => (t.list_dry_runs_status_queued(), BadgeTone::Info),
        "running" => (t.list_dry_runs_status_running(), BadgeTone::Info),
        "completed" => (t.list_dry_runs_status_completed(), BadgeTone::Success),
        _ => (t.list_dry_runs_status_failed(), BadgeTone::Destructive),
    }
}

/// A policy's own page.
fn policy_href(id: &str) -> String {
    url::RepricingPolicy { id, place: PolicyPlace::default() }.href()
}

/// A sample's result: its skip reason when it skipped, else its outcome (`repricingResultCopyKey`).
/// One that a rule's last step decided says there was no starting price, unless the sample names one.
fn result(t: RepricingMsg, trace: &RepricingTrace) -> String {
    let no_start = trace.anchor.is_none();
    match (trace.outcome.as_str(), trace.skip_reason.as_deref()) {
        ("skipped", Some("terminal-hold")) if no_start => t.activity_skip_terminal_hold_no_start().to_owned(),
        ("pause-requested", _) if no_start => t.activity_outcome_pause_requested_no_start().to_owned(),
        ("notify-only", _) if no_start => t.activity_outcome_notify_only_no_start().to_owned(),
        ("skipped", Some(reason)) => keyed(t, &format!("activity.skip.{}", reason.replace('-', "_"))),
        (outcome, _) => keyed(t, &format!("activity.outcome.{}", outcome.replace('-', "_"))),
    }
}

/// The stratum a sample anchored to, in words that never name a competitor
/// (`resolveRepricingAnchorWording`).
fn anchor(t: RepricingMsg, trace: &RepricingTrace) -> String {
    if trace.anchor.is_none() {
        return t.activity_anchor_none().to_owned();
    }
    let wording = trace.anchor.as_ref().map_or_else(
        || t.editor_mode_none().to_owned(),
        |anchor| {
            let key = match anchor.stratum.as_str() {
                "hard-ask" if anchor.source == "comp-percentile" => "activity.stratum.manual_listing_percentile",
                "hard-ask" => "activity.stratum.lowest_manual_listing",
                "any-ask" if trace.flags.iter().any(|f| f == "band-binding") => "activity.stratum.lowest_any_listing_band_floor",
                "any-ask" => "activity.stratum.lowest_any_listing",
                "market-estimate"
                    if trace
                        .exhausted_anchors
                        .iter()
                        .any(|a| matches!(a.source.as_str(), "lowest-competing-ask" | "comp-percentile")) =>
                {
                    "activity.stratum.market_estimate_no_manual_listings"
                }
                "market-estimate" => "activity.stratum.market_estimate",
                "last-sold" => "activity.stratum.last_sold",
                "tcgplayer-market-price" => "activity.stratum.tcgplayer_market_price",
                "tcgplayer-low-price" => "activity.stratum.tcgplayer_low_price",
                "curve-objective" => "activity.anchor.goal_solved",
                _ => return t.editor_mode_none().to_owned(),
            };
            keyed(t, key)
        },
    );
    let source = match trace.market_source.as_deref() {
        Some("seller-tcgplayer") => keyed(t, "activity.market_source.seller_tcgplayer"),
        Some("chase-sets-baseline") => keyed(t, "activity.market_source.chase_sets"),
        _ => String::new(),
    };
    if source.is_empty() { wording } else { format!("{source} · {wording}") }
}

/// Why the seller's own TCGplayer export gave no price, when the rule asked it for one and ended with no
/// starting price.
fn export_price(t: RepricingMsg, trace: &RepricingTrace) -> Option<&'static str> {
    if trace.anchor.is_some() {
        return None;
    }
    let asked = trace.exhausted_anchors.iter().find(|a| a.source.starts_with("tcgplayer-"))?;
    Some(match asked.state.as_deref()? {
        "stale" => t.activity_export_price_stale(),
        "absent" => t.activity_export_price_absent(),
        _ => t.activity_export_price_currency(),
    })
}

/// The price limits a sample met, in words, joined.
fn clamps(t: RepricingMsg, trace: &RepricingTrace) -> String {
    let c = &trace.clamps;
    [
        (c.floor, t.activity_clamp_floor()),
        (c.ceiling, t.activity_clamp_ceiling()),
        (c.max_move, t.activity_clamp_max_move()),
        (c.evidence_floor, t.activity_clamp_evidence_floor()),
        (c.tcgplayer_low, t.activity_clamp_tcgplayer_low()),
    ]
    .into_iter()
    .filter_map(|(met, label)| met.then_some(label))
    .collect::<Vec<_>>()
    .join(", ")
}

/// The currency a sample's rule prices in, from the run's body.
fn rule_currency(run: &RepricingDryRun, rule: usize) -> Option<&str> {
    run.body["rules"].get(rule).and_then(|r| r["directive"]["currencyCode"].as_str())
}

/// The page.
#[component(css)]
pub fn RepricingPage<'a>(t: RepricingMsg, p: Pilot, clock: Clock, screen: &'a RepricingScreen) -> impl Render {
    let editing = screen.editor.is_some();
    let create = url::Repricing { place: Place::create() };
    let health = url::PricingHealth::default();
    let recommendations = url::Recommendations::default().href();
    html! {
        <header class={(HeadRow {}, Header)}>
            <div class={HeadStack {}}>
                <p class={Eyebrow {}}>{t.list_eyebrow()}</p>
                <h1 class={PageTitle {}}>{t.list_caption()}</h1>
                <p class={Muted}>{t.list_description()}</p>
            </div>
            <nav class={Row} aria-label={p.repricing_pages()}>
                <a class={outline()} href={url::Desk}>{p.repricing_desk()}</a>
                <a class={outline()} href={&health}>{t.pricing_health()}</a>
                <a class={outline()} href={&recommendations}>{t.recs_recommendations()}</a>
                if screen.manage && !editing {
                    <a class={primary()} href={&create}>{t.editor_create()}</a>
                }
            </nav>
        </header>
        if let Some((message, details)) = &screen.refusal {
            <div class={Callout::DANGER} role="alert">
                <p class={Strong}>{message}</p>
                if !details.is_empty() {
                    <ul class={Plain}>
                        for detail in details {
                            <li>{detail}</li>
                        }
                    </ul>
                }
            </div>
        }
        <ConfigurationNotes t={t} requested={screen.requested.as_ref()} requests={&screen.requests} />
        <HaltPart
            t={t}
            clock={clock}
            halt={&screen.halt}
            failed={screen.halt_failed}
            manage={screen.manage}
            action={url::Repricing::default().href()}
            intent={WriteForm::FIELDS.intent}
            attempt={WriteForm::FIELDS.attempt}
        />
        if let Some(editor) = &screen.editor {
            <RepricingEditorSection t={t} p={p} clock={clock} part={editor} />
        }
        <PoliciesPart t={t} screen={screen} />
        <DryRunsPart t={t} clock={clock} runs={&screen.dry_runs} />
    }
}

/// What a write's request Pricing did not install is, then the other requests it has not
/// installed (marketplace's info banners, each its `repricingConfigurationMessage`).
#[component(css = RepricingPage)]
pub fn ConfigurationNotes<'a>(
    t: RepricingMsg,
    requested: Option<&'a ConfigurationReceipt>,
    requests: &'a [ConfigurationReceipt],
) -> impl Render {
    html! {
        for request in requested.into_iter().chain(requests) {
            <div class={Callout::INFO} role="status" data-repricing-request={request.request_key()}>
                <p class={Strong}>{configuration_message(t, request)}</p>
            </div>
        }
    }
}

/// The halt: a warning while engaged, and its switch, which asks first (`RepricingHaltControl`).
/// Its confirmation posts `intent` to `action` as a new `attempt`. A halt that could not be read has
/// its switch off.
#[component(css = RepricingPage)]
fn HaltPart<'a>(
    t: RepricingMsg,
    clock: Clock,
    halt: &'a RepricingHalt,
    failed: bool,
    manage: bool,
    action: String,
    intent: FieldName<String>,
    attempt: FieldName<SubmitKey>,
) -> impl Render {
    let engaged = halt.engaged;
    let since = halt.engaged_at.as_deref().map(|at| clock.moment(at)).unwrap_or_default();
    let (title, description) = if engaged {
        (t.shared_halt_engaged_title().to_owned(), t.shared_halt_engaged_description(&since).to_string())
    } else {
        (t.shared_halt_released_title().to_owned(), t.shared_halt_released_description().to_owned())
    };
    let (ask, asked, confirm, value) = if engaged {
        (t.shared_halt_release_title(), t.shared_halt_release_description(), t.shared_halt_release_confirm(), "release-halt")
    } else {
        (t.shared_halt_engage_title(), t.shared_halt_engage_description(), t.shared_halt_engage_confirm(), "engage-halt")
    };
    html! {
        <section
            class={(if engaged { Callout::WARNING } else { Callout::INFO }, Halt)}
            aria-labelledby="repricing-halt-title"
            data-repricing-halt={if engaged { "engaged" } else { "released" }}
        >
            <div class={Tight}>
                <h2 id="repricing-halt-title" class={PartTitle {}}>{&title}</h2>
                <p>{&description}</p>
            </div>
            if manage {
                <button
                    type="button"
                    class={outline()}
                    role="switch"
                    aria-checked={if engaged { "true" } else { "false" }}
                    disabled={failed}
                    command="show-modal"
                    commandfor={HaltDialogId}
                >
                    {t.shared_halt_switch()}
                </button>
            }
        </section>
        // Outside the notice, whose tone and type its text would take.
        if manage {
            <dialog
                id={HaltDialogId}
                class={Dialog}
                aria-labelledby="repricing-halt-ask"
                aria-describedby="repricing-halt-asked"
            >
                <h2 id="repricing-halt-ask" class={PartTitle {}}>{ask}</h2>
                <p id="repricing-halt-asked" class={Muted}>{asked}</p>
                <form class={Actions} method="post" action={&action}>
                    {SubmitKey::field(attempt)}
                    <button type="button" class={outline()} command="close" commandfor={HaltDialogId}>
                        {t.shared_cancel()}
                    </button>
                    <button type="submit" class={destructive()} name={intent} value={value}>{confirm}</button>
                </form>
            </dialog>
        }
    }
}

/// The policies (`DataTable` of name, status, scope, daily changes and Pause or Resume).
#[component(css = RepricingPage)]
fn PoliciesPart<'a>(t: RepricingMsg, screen: &'a RepricingScreen) -> impl Render {
    let f = WriteForm::FIELDS;
    let halted = screen.halt.engaged;
    let (rows, failed, catching_up): (&[RepricingPolicyRow], bool, bool) = match &screen.policies {
        Policies::Read(rows) if !screen.halt_failed => (rows, false, false),
        Policies::CatchingUp => (&[], false, true),
        Policies::Read(_) | Policies::Failed => (&[], true, false),
    };
    html! {
        <section class={Section} aria-labelledby="repricing-policies-title">
            <h2 id="repricing-policies-title" class={PartTitle {}}>{t.list_caption()}</h2>
            if failed {
                <div class={Callout::DANGER} role="alert">
                    <p class={Strong}>{t.list_error_title()}</p>
                    <p>{t.list_error_description()}</p>
                </div>
            } else if catching_up {
                <div class={Callout::INFO} role="status" data-repricing-catching-up="true">
                    <p class={Strong}>{t.shared_catching_up_title()}</p>
                    <p>{t.shared_catching_up_description()}</p>
                </div>
            } else if rows.is_empty() {
                <div data-repricing-policies-empty="true">
                    <EmptyState title={t.list_empty_title()}>
                        <p>{t.list_empty_description()}</p>
                    </EmptyState>
                </div>
            } else {
                <table class={Table} data-repricing-policies="true">
                    <caption class={VisuallyHidden {}}>{t.list_caption()}</caption>
                    <thead>
                        <tr>
                            <th scope="col">{t.list_column_name()}</th>
                            <th scope="col">{t.list_column_status()}</th>
                            <th scope="col">{t.list_column_scope()}</th>
                            <th scope="col">{t.list_column_budget()}</th>
                            if screen.manage {
                                <th scope="col"><span class={VisuallyHidden {}}>{t.list_column_actions()}</span></th>
                            }
                        </tr>
                    </thead>
                    <tbody>
                        for policy in rows {
                            <PolicyRow
                                t={t}
                                policy={policy}
                                halted={halted}
                                manage={screen.manage}
                                intent={f.intent}
                                id_field={f.policy_id}
                                attempt={f.attempt}
                            />
                        }
                    </tbody>
                </table>
            }
        </section>
    }
}

#[component(css = RepricingPage)]
fn PolicyRow<'a>(
    t: RepricingMsg,
    policy: &'a RepricingPolicyRow,
    halted: bool,
    manage: bool,
    intent: FieldName<String>,
    id_field: FieldName<String>,
    attempt: FieldName<SubmitKey>,
) -> impl Render {
    let id = policy.policy_id.as_deref().unwrap_or_default();
    let (label, tone) = status(t, &policy.status, halted);
    let name = policy.name.as_deref().unwrap_or(t.list_unnamed());
    let change = match policy.status.as_str() {
        "active" => Some(("pause-policy", t.shared_pause())),
        "paused" => Some(("resume-policy", t.shared_resume())),
        _ => None,
    };
    html! {
        <tr data-repricing-policy={id}>
            <th scope="row" data-label={t.list_column_name()}><a href={&policy_href(id)}>{name}</a></th>
            <td data-label={t.list_column_status()}>
                <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{label}</span>
            </td>
            <td data-label={t.list_column_scope()}>{scope(t, policy.scope.as_ref())}</td>
            <td data-label={t.list_column_budget()}>{budget(t, policy.changes_used_today, policy.max_changes_per_day)}</td>
            if manage {
                <td class={Act}>
                    if let Some((value, words)) = change {
                        <form method="post" action={url::Repricing::default()}>
                            {SubmitKey::field(attempt)}
                            <input type="hidden" name={id_field} value={id}>
                            <button
                                type="submit"
                                class={outline()}
                                name={intent}
                                value={value}
                                aria-label={format!("{words} {name}")}
                            >
                                {words}
                            </button>
                        </form>
                    }
                </td>
            }
        </tr>
    }
}

/// The recent dry runs (requested, status, listings evaluated).
#[component(css = RepricingPage)]
fn DryRunsPart<'a>(t: RepricingMsg, clock: Clock, runs: &'a [RepricingDryRun]) -> impl Render {
    html! {
        <section class={Section} aria-labelledby="repricing-runs-title">
            <h2 id="repricing-runs-title" class={PartTitle {}}>{t.list_dry_runs_title()}</h2>
            if runs.is_empty() {
                <EmptyState title={t.list_dry_runs_empty_title()}>
                    <p>{t.list_dry_runs_empty_description()}</p>
                </EmptyState>
            } else {
                <table class={Table} data-repricing-dry-runs="true">
                    <caption class={VisuallyHidden {}}>{t.list_dry_runs_caption()}</caption>
                    <thead>
                        <tr>
                            <th scope="col">{t.list_dry_runs_column_requested()}</th>
                            <th scope="col">{t.list_dry_runs_column_status()}</th>
                            <th scope="col" class={Number}>{t.list_dry_runs_column_evaluated()}</th>
                        </tr>
                    </thead>
                    <tbody>
                        for run in runs {
                            <tr>
                                <th scope="row" data-label={t.list_dry_runs_column_requested()}>
                                    {clock.moment(&run.requested_at)}
                                </th>
                                <td data-label={t.list_dry_runs_column_status()}>
                                    <span class={Badge { tone: dry_run_status(t, &run.status).1, emphasis: BadgeEmphasis::Soft }}>
                                        {dry_run_status(t, &run.status).0}
                                    </span>
                                </td>
                                <td class={Number} data-label={t.list_dry_runs_column_evaluated()}>
                                    {run.summary.as_ref().map_or_else(|| t.list_dry_runs_not_finished().to_owned(), |s| count(t, s.listings()))}
                                </td>
                            </tr>
                        }
                    </tbody>
                </table>
            }
        </section>
    }
}

/// The editor (`PolicyEditorDrawer` without a policy): its preset tier at its address, or opened up
/// as a policy's editor over the body it posts; or that it could not read what it starts from.
#[component(css = RepricingPage)]
pub fn RepricingEditorSection<'a>(t: RepricingMsg, p: Pilot, clock: Clock, part: &'a EditorPart) -> impl Patch {
    html! {
        <section
            id={super::repricing_editor::ReviseEditorId}
            class={(Section, Editor)}
            aria-labelledby="repricing-editor-title"
            data-repricing-editor="true"
        >
            <div class={EditorHead}>
                <h2 id="repricing-editor-title" class={PartTitle {}}>{t.editor_create()}</h2>
                <a class={outline()} href={url::Repricing::default()}>{p.repricing_close()}</a>
            </div>
            if let EditorPart::Ready(screen) = part {
                <EditorBody t={t} p={p} clock={clock} screen={screen} />
            } else if let EditorPart::Opened(screen) = part {
                <super::repricing_editor::ReviseBody t={t} p={p} clock={clock} id={None} screen={screen} />
            } else {
                <div class={Callout::DANGER} role="alert">
                    <p class={Strong}>{t.editor_prerequisites_error()}</p>
                    <p><a href={url::Repricing { place: Place::create() }}>{t.editor_retry()}</a></p>
                </div>
            }
        </section>
    }
}

#[component(css = RepricingPage)]
fn EditorBody<'a>(t: RepricingMsg, p: Pilot, clock: Clock, screen: &'a EditorScreen) -> impl Render {
    let e = &screen.editor;
    let f = Place::FIELDS;
    let w = WriteForm::FIELDS;
    let run_id = screen.run.as_ref().map(|run| run.run.dry_run_id.as_str());
    html! {
        if !screen.errors.is_empty() {
            <div class={Callout::DANGER} role="alert" data-repricing-errors="true">
                <p class={Strong}>{t.editor_validation_title()}</p>
                <ul class={Plain}>
                    for error in &screen.errors {
                        <li>{error}</li>
                    }
                </ul>
            </div>
        }
        if let Some(requested) = &screen.requested {
            <div class={Callout::INFO} role="status" data-repricing-request={requested.receipt.request_key()}>
                <p class={Strong}>{configuration_message(t, &requested.receipt)}</p>
            </div>
        }
        <div class={EditorGrid}>
            // A GET form: Apply reads the page for its choices; Preview and Activate post.
            <form
                id={EditorFormId}
                class={EditorForm}
                method="get"
                action={url::Repricing::default()}
                data-keep-place
                on:change={handlers::apply(event)}
            >
                <input type="hidden" name={f.create} value="1">
                if let Some(id) = run_id {
                    <input type="hidden" name={f.dry_run} value={id}>
                }
                <PresetFields
                    t={t}
                    p={p}
                    editor={e}
                    facts={&screen.facts}
                    categories={&screen.categories}
                    names={PresetNames::create()}
                />
                <p class={Row}>
                    <button type="submit" class={outline()} formmethod="post" name={w.intent} value="open-up">
                        {t.editor_open_up()}
                    </button>
                </p>
                <div class={Actions}>
                    <button type="submit" class={outline()} data-repricing-apply="true">
                        {p.repricing_apply()}
                    </button>
                    <button
                        type="submit"
                        class={primary()}
                        formmethod="post"
                        name={w.intent}
                        value="preview"
                        data-repricing-preview="true"
                    >
                        {t.editor_preview_start()}
                    </button>
                </div>
            </form>
            <div class={Tight}>
                <ScopePreview t={t} preview={screen.preview.as_ref()} />
                if let Some(run) = &screen.run {
                    <DryRunSlot t={t} p={p} clock={clock} run={run} />
                }
            </div>
        </div>
    }
}

/// The dry run's part, relayed live until the run finishes.
#[component(css = RepricingPage)]
pub fn DryRunSlot<'a>(t: RepricingMsg, p: Pilot, clock: Clock, run: &'a DryRunView) -> impl Render {
    html! {
        if run.run.finished() {
            {repricing_dry_run_part(clock, t, p, run)}
        } else {
            // Drawn again on each status the run's stream sends (`repricing::live`).
            <corten-live
                class={Live}
                src={&clock.keep(url::RepricingDryRunLive { id: &run.run.dry_run_id, place: run.place.clone() }.href())}
            >
                {repricing_dry_run_part(clock, t, p, run)}
            </corten-live>
        }
    }
}

/// The names the preset controls post in the form that draws them: the create editor's address,
/// or a policy's revise post.
#[derive(Clone, Copy)]
pub struct PresetNames {
    pub name: FieldName<String>,
    pub preset: FieldName<String>,
    pub from: FieldName<String>,
    pub knob: FieldName<String>,
    pub age: FieldName<String>,
    pub above_low: FieldName<String>,
    pub currency: FieldName<String>,
    pub floor: FieldName<String>,
    pub amount: FieldName<String>,
    pub margin: FieldName<String>,
    pub fallback: FieldName<String>,
    pub scope: FieldName<String>,
    pub categories: FieldName<String>,
    pub listings: FieldName<String>,
}

impl PresetNames {
    /// The create editor's, named as its address.
    pub fn create() -> PresetNames {
        let f = Place::FIELDS;
        PresetNames {
            name: f.name,
            preset: f.preset,
            from: f.from,
            knob: f.knob,
            age: f.age,
            above_low: f.above_low,
            currency: f.currency,
            floor: f.floor,
            amount: f.amount,
            margin: f.margin,
            fallback: f.fallback,
            scope: f.scope,
            categories: f.categories,
            listings: f.listings,
        }
    }

    /// A policy's revise post's (`PolicyForm`).
    pub fn revise() -> PresetNames {
        let f = PolicyForm::FIELDS;
        PresetNames {
            name: f.name,
            preset: f.preset,
            from: f.from,
            knob: f.knob,
            age: f.age,
            above_low: f.above_low,
            currency: f.currency,
            floor: f.floor,
            amount: f.amount,
            margin: f.margin,
            fallback: f.fallback,
            scope: f.scope,
            categories: f.categories,
            listings: f.listings,
        }
    }
}

/// What stands for a chosen category the list does not offer, the `number`th of `total` when a
/// control shows several.
pub(super) fn unlisted_category(p: Pilot, number: usize, total: usize) -> String {
    if total < 2 {
        return p.repricing_category_unlisted().to_owned();
    }
    let (number, total) = (number.to_string(), total.to_string());
    p.repricing_category_unlisted_of(crate::text::pilot::RepricingCategoryUnlistedOf { number: &number, total: &total })
        .to_string()
}

/// A preset's controls (the drawer's preset tier): the name, the strategy and its knob, slow
/// stock's age, the currency, the floor and the scope.
#[component(css = RepricingPage)]
pub fn PresetFields<'a>(
    t: RepricingMsg,
    p: Pilot,
    editor: &'a crate::repricing::Editor,
    facts: &'a RepricingPrerequisites,
    categories: &'a [RepricingCategory],
    names: PresetNames,
) -> impl Render {
    let e = editor;
    let controls = e.preset.controls(facts);
    let (min, max) = (controls.knob.min, controls.knob.max);
    let knob_label = match e.preset {
        Preset::Track | Preset::Follow => t.editor_adjust(),
        Preset::Beat => t.editor_undercut(),
        Preset::Premium => t.editor_premium(),
        Preset::Slow => t.editor_markdown(),
    };
    let promise = match e.preset {
        Preset::Track => t.editor_promise_track(),
        Preset::Follow => t.editor_promise_follow_tcgplayer(),
        Preset::Beat => t.editor_promise_beat(),
        Preset::Premium => t.editor_promise_premium(),
        Preset::Slow => t.editor_promise_slow(),
    };
    let scope_kind = match &e.scope {
        RepricingScope::AllListings => "all-listings",
        RepricingScope::CatalogFilter { .. } => "catalog-filter",
        RepricingScope::ListingSet { .. } => "listing-set",
    };
    let chosen =
        |id: &str| matches!(&e.scope, RepricingScope::CatalogFilter { category_ids } if category_ids.iter().any(|c| c == id));
    // A chosen category the list does not offer: drawn checked, so the next post keeps it.
    let unlisted: Vec<&String> = match &e.scope {
        RepricingScope::CatalogFilter { category_ids } => {
            category_ids.iter().filter(|id| !categories.iter().any(|category| &category.id == *id)).collect()
        }
        _ => Vec::new(),
    };
    let listings = match &e.scope {
        RepricingScope::ListingSet { listing_ids } => listing_ids.join(","),
        _ => String::new(),
    };
    let (cost, amount, margin, fallback) = match &e.floor {
        Floor::Absolute { amount } => (false, amount.clone(), "10".to_owned(), String::new()),
        Floor::CostPlus { margin, fallback } => (true, String::new(), margin.to_string(), fallback.clone()),
    };
    let codes = &facts.listing_currency_codes;
    html! {
        <fieldset class={Fieldset}>
            <legend class={PartTitle {}}>{t.editor_presets()}</legend>
            <input type="hidden" name={names.from} value={e.preset.key()}>
            <label class={Field}>
                <span class={Label}>{t.editor_name()}</span>
                <input
                    type="text"
                    name={names.name}
                    value={&e.name}
                    autocomplete="off"
                    data-repricing-name="true"
                >
            </label>
            <label class={Field}>
                <span class={Label}>{t.editor_strategy()}</span>
                <select name={names.preset}>
                    for preset in Preset::offered(facts) {
                        <option value={preset.key()} selected={preset == e.preset}>{preset.title(t)}</option>
                    }
                </select>
                <span class={Hint}>{promise}</span>
            </label>
            <label class={Field}>
                <span class={Label}>{knob_label}</span>
                <input
                    type="number"
                    inputmode="numeric"
                    name={names.knob}
                    value={e.knob.to_string()}
                    min={min.to_string()}
                    max={max.to_string()}
                    step="1"
                >
            </label>
            if let (Some(age), Some(range)) = (e.age, controls.age_days) {
                <label class={Field}>
                    <span class={Label}>{t.editor_age()}</span>
                    <input
                        type="number"
                        inputmode="numeric"
                        name={names.age}
                        value={age.to_string()}
                        min={range.min.to_string()}
                        max={range.max.to_string()}
                        step="1"
                    >
                </label>
            }
            if let Some(on) = e.above_low {
                <div class={Field}>
                    <label class={Check}>
                        <input type="checkbox" name={names.above_low} value="1" checked={on}>
                        <span>{t.editor_low_price_floor()}</span>
                    </label>
                    <span class={Hint}>{t.editor_low_price_floor_help()}</span>
                </div>
            }
            if codes.is_empty() {
                <label class={Field}>
                    <span class={Label}>{t.editor_currency()}</span>
                    <input
                        type="text"
                        name={names.currency}
                        value={&e.currency}
                        maxlength="3"
                        autocapitalize="characters"
                        autocomplete="off"
                    >
                    <span class={Hint}>{t.editor_currency_empty()}</span>
                </label>
            } else {
                <label class={Field}>
                    <span class={Label}>{t.editor_currency()}</span>
                    <select name={names.currency}>
                        <option value="" selected={e.currency.is_empty()}>{t.editor_choose()}</option>
                        // A currency no listing prices in stays chosen, so the next post keeps it.
                        if !e.currency.is_empty() && !codes.contains(&e.currency) {
                            <option value={&e.currency} selected>{&e.currency}</option>
                        }
                        for code in codes {
                            <option value={code} selected={*code == e.currency}>{code}</option>
                        }
                    </select>
                </label>
            }
            <label class={Field}>
                <span class={Label}>{t.editor_floor()}</span>
                <select name={names.floor}>
                    <option value="absolute" selected={!cost}>{t.editor_floor_absolute()}</option>
                    <option value="cost-basis-plus-margin" selected={cost}>{t.editor_floor_cost()}</option>
                </select>
            </label>
            if cost {
                <label class={Field}>
                    <span class={Label}>{t.editor_floor_margin()}</span>
                    <input type="number" inputmode="decimal" name={names.margin} value={&margin} step="any">
                </label>
                <label class={Field}>
                    <span class={Label}>{t.editor_floor_fallback()}</span>
                    <input
                        type="text"
                        inputmode="decimal"
                        name={names.fallback}
                        value={&fallback}
                        autocomplete="off"
                    >
                    <span class={Hint}>{t.editor_floor_cost_help()}</span>
                </label>
            } else {
                <label class={Field}>
                    <span class={Label}>{t.editor_floor_amount()}</span>
                    <input
                        type="text"
                        inputmode="decimal"
                        name={names.amount}
                        value={&amount}
                        autocomplete="off"
                    >
                </label>
            }
            <label class={Field}>
                <span class={Label}>{t.editor_scope()}</span>
                <select name={names.scope}>
                    <option value="all-listings" selected={scope_kind == "all-listings"}>{t.editor_scope_all()}</option>
                    <option value="catalog-filter" selected={scope_kind == "catalog-filter"}>
                        {t.editor_scope_categories()}
                    </option>
                    <option value="listing-set" selected={scope_kind == "listing-set"}>
                        {t.editor_scope_listings()}
                    </option>
                </select>
            </label>
            if scope_kind == "catalog-filter" {
                <fieldset class={Checks}>
                    <legend class={Label}>{t.editor_scope_categories()}</legend>
                    if RepricingCategory::indistinct(categories) {
                        <p class={Hint} data-repricing-categories-unread="true">{p.repricing_category_games_unread()}</p>
                    }
                    for category in categories {
                        <label class={Check}>
                            <input
                                type="checkbox"
                                name={names.categories}
                                value={&category.id}
                                checked={chosen(&category.id)}
                            >
                            <span>{category.label()}</span>
                        </label>
                    }
                    for (n, id) in unlisted.iter().enumerate() {
                        <label class={Check}>
                            <input type="checkbox" name={names.categories} value={*id} checked>
                            <span>{unlisted_category(p, n + 1, unlisted.len())}</span>
                        </label>
                    }
                </fieldset>
            }
            if scope_kind == "listing-set" {
                <label class={Field}>
                    <span class={Label}>{t.editor_scope_listing_ids()}</span>
                    <input type="text" name={names.listings} value={&listings} autocomplete="off">
                </label>
            }
        </fieldset>
    }
}

/// What the scope matches and whose listings those are now (`ScopePreviewPanel`).
#[component(css = RepricingPage)]
pub fn ScopePreview<'a>(t: RepricingMsg, preview: Option<&'a RepricingScopePreview>) -> impl Render {
    html! {
        if let Some(preview) = preview {
            <section class={Card} aria-labelledby="repricing-scope-title" data-repricing-scope="true">
                <h3 id="repricing-scope-title" class={VisuallyHidden {}}>{t.editor_scope()}</h3>
                <dl class={KitStats { surface: StatsSurface::Plain }}>
                    <Stat label={t.editor_scope_matching()} value={count(t, preview.matching)} note="" tone={StatTone::Neutral} />
                    <Stat label={t.editor_scope_governed()} value={count(t, preview.governed)} note="" tone={StatTone::Neutral} />
                </dl>
                if !preview.shadowed_by.is_empty() {
                    <p class={Strong}>{t.editor_scope_shadowed()}</p>
                    <ul class={Plain}>
                        for policy in &preview.shadowed_by {
                            <li>{&policy.name}{": "}{count(t, policy.count)}</li>
                        }
                    </ul>
                }
                if !preview.taken_from.is_empty() {
                    <p class={Strong}>{t.editor_scope_taken()}</p>
                    <ul class={Plain}>
                        for policy in &preview.taken_from {
                            <li>{&policy.name}{": "}{count(t, policy.count)}</li>
                        }
                    </ul>
                }
            </section>
        } else {
            <div class={Callout::DANGER} role="status">
                <p>{t.editor_scope_error()}</p>
            </div>
        }
    }
}

/// The dry run's part, drawn on the page and again by its live relay (`DryRunResult`): the run's
/// state, then, once it completed, its counts, the price change distribution, the samples (100 at
/// a time) and Activate.
pub fn repricing_dry_run_part<'a>(clock: Clock, t: RepricingMsg, p: Pilot, view: &'a DryRunView) -> impl Render + 'a {
    html! { <DryRunPart t={t} p={p} clock={clock} view={view} /> }
}

#[component(css = RepricingPage)]
fn DryRunPart<'a>(t: RepricingMsg, p: Pilot, clock: Clock, view: &'a DryRunView) -> impl Render {
    let run = &view.run;
    let summary = run.summary.as_ref().filter(|_| run.status == "completed");
    let w = WriteForm::FIELDS;
    let flag = move |key: &str| summary.map_or(0, |s| s.total(|counts| counts.flags.get(key).copied()));
    let outcome = move |key: &str| summary.map_or(0, |s| s.total(|counts| counts.outcomes.get(key).copied()));
    let skipped = move |key: &str| summary.map_or(0, |s| s.total(|counts| counts.skip_reasons.get(key).copied()));
    let bucket = move |i: usize| summary.map_or(0, |s| s.total(|counts| counts.delta_buckets.get(&i.to_string()).copied()));
    // A posted editor (a policy's, or the create editor opened up) reads its next samples and the run
    // again by posting its form; the create editor's address holds them.
    let pf = PolicyForm::FIELDS;
    let posted = view.editor != RunEditor::Address;
    let last = match &view.traces {
        Traces::Read(traces) if traces.len() == 100 => traces.last().map(|last| last.listing_id.as_str()),
        _ => None,
    };
    let next = last.map(|last| {
        let mut place = view.place.clone();
        place.after = Some(last.to_owned());
        url::Repricing { place }
    });
    let again = url::Repricing { place: view.place.clone() };
    html! {
        <section id={DryRunPartId} class={(Card, Run)} aria-labelledby="repricing-run-title" data-repricing-run={&run.status}>
            <h3 id="repricing-run-title" class={PartTitle {}}>{t.editor_preview_samples()}</h3>
            if run.status == "failed" {
                <div class={Callout::DANGER} role="alert">
                    <p>{t.editor_preview_failed()}</p>
                </div>
            } else if let Some(summary) = summary {
                <p class={Muted}>
                    {t.editor_preview_completed(crate::text::repricing_msg::EditorPreviewCompleted { time: &clock.moment(run.completed_at.as_deref().unwrap_or(&run.updated_at)), count: summary.listings() })}
                </p>
                if summary.listings() == 0 {
                    <div class={Callout::INFO}><p>{t.editor_preview_empty()}</p></div>
                }
                if summary.drafts.is_some() {
                    <p class={Muted}>{t.editor_preview_drafts_help()}</p>
                }
                if !view.current {
                    <div class={Callout::WARNING} role="status" data-repricing-stale="true">
                        <p>{p.repricing_changed()}</p>
                    </div>
                }
                <dl class={KitStats { surface: StatsSurface::Plain }}>
                    <Stat
                        label={t.editor_preview_evaluated()}
                        value={count(t, summary.listings())}
                        note=""
                        tone={StatTone::Neutral}
                    />
                    <Stat
                        label={t.editor_preview_changed()}
                        value={html! { <span data-repricing-changed="true">{count(t, outcome("changed"))}</span> }}
                        note=""
                        tone={StatTone::Neutral}
                    />
                    <Stat
                        label={t.editor_preview_tolerance()}
                        value={count(t, summary.total(|counts| Some(counts.within_tolerance)))}
                        note=""
                        tone={StatTone::Neutral}
                    />
                </dl>
                <dl class={Facts}>
                    if let Some(drafts) = summary.drafts.as_deref() {
                        <div>
                            <dt>{t.editor_preview_drafts()}</dt>
                            <dd data-repricing-drafts="true">{count(t, drafts.listings_evaluated)}</dd>
                        </div>
                    }
                    <div>
                        <dt>{t.activity_clamp_floor()}</dt>
                        <dd>{count(t, flag("floor-binding"))}</dd>
                    </div>
                    <div>
                        <dt>{t.activity_clamp_ceiling()}</dt>
                        <dd>{count(t, flag("ceiling-binding"))}</dd>
                    </div>
                    <div>
                        <dt>{t.activity_clamp_max_move()}</dt>
                        <dd>{count(t, flag("max-move-binding"))}</dd>
                    </div>
                    if flag("tcgplayer-low-binding") > 0 {
                        <div>
                            <dt>{t.activity_clamp_tcgplayer_low()}</dt>
                            <dd>{count(t, flag("tcgplayer-low-binding"))}</dd>
                        </div>
                    }
                    <div>
                        <dt>{t.editor_preview_paused()}</dt>
                        <dd>{count(t, outcome("pause-requested"))}</dd>
                    </div>
                    <div>
                        <dt>{t.editor_preview_notified()}</dt>
                        <dd>{count(t, outcome("notify-only"))}</dd>
                    </div>
                    <div>
                        <dt>{t.editor_preview_held()}</dt>
                        <dd>{count(t, skipped("terminal-hold"))}</dd>
                    </div>
                </dl>
                <table class={Table}>
                    <caption class={Strong}>{t.editor_preview_buckets()}</caption>
                    <thead>
                        <tr>
                            <th scope="col">{t.editor_preview_delta()}</th>
                            <th scope="col" class={Number}>{t.editor_preview_count()}</th>
                        </tr>
                    </thead>
                    <tbody>
                        for i in 0..9usize {
                            <tr>
                                <th scope="row" data-label={t.editor_preview_delta()}>
                                    {keyed(t, &format!("editor.bucket.{i}"))}
                                </th>
                                <td class={Number} data-label={t.editor_preview_count()}>{count(t, bucket(i))}</td>
                            </tr>
                        }
                    </tbody>
                </table>
                if let Traces::Failed = &view.traces {
                    <div class={Callout::DANGER} role="alert">
                        <p>{t.editor_preview_samples_failed()}</p>
                        <p>
                            if posted {
                                <button
                                    type="submit"
                                    class={outline()}
                                    form={ReviseFormId}
                                    name={pf.intent}
                                    value="apply"
                                >
                                    {t.editor_retry()}
                                </button>
                            } else {
                                <a href={&again}>{t.editor_retry()}</a>
                            }
                        </p>
                    </div>
                }
                if let Traces::Read(traces) = &view.traces {
                    <table class={Table} data-repricing-samples="true">
                        <caption class={Strong}>{t.editor_preview_samples()}</caption>
                        <thead>
                            <tr>
                                <th scope="col">{t.editor_preview_listing()}</th>
                                <th scope="col">{t.editor_preview_result()}</th>
                                <th scope="col">{t.editor_anchor()}</th>
                                <th scope="col" class={Number}>{t.editor_preview_price()}</th>
                                <th scope="col">{t.editor_preview_clamps()}</th>
                            </tr>
                        </thead>
                        <tbody>
                            for trace in traces {
                                <tr>
                                    <th scope="row" class={Code} data-label={t.editor_preview_listing()}>
                                        {&trace.listing_id}
                                        if trace.draft {
                                            <span class={Hint}>{t.editor_preview_draft()}</span>
                                        }
                                    </th>
                                    <td data-label={t.editor_preview_result()}>{result(t, trace)}</td>
                                    <td data-label={t.editor_anchor()}>
                                        <StartingPrice
                                            t={t}
                                            clock={clock}
                                            trace={trace}
                                            currency={rule_currency(run, trace.rule_index)}
                                        />
                                    </td>
                                    <td class={Number} data-label={t.editor_preview_price()}>
                                        <NumericValue
                                            value={&money(t, trace.target_price_amount.as_deref().unwrap_or(&trace.current_price_amount), rule_currency(run, trace.rule_index))}
                                        />
                                        if let Some(amount) = trace.unlimited_target_amount.as_deref() {
                                            <span class={Hint} data-repricing-without-limit="true">
                                                {t.editor_preview_without_limit(&money(t, amount, rule_currency(run, trace.rule_index))).to_string()}
                                            </span>
                                        }
                                        if let Some(reason) = shipping_benefit(t, trace, rule_currency(run, trace.rule_index)) {
                                            <span class={Hint}>{reason}</span>
                                        }
                                    </td>
                                    <td data-label={t.editor_preview_clamps()}>{clamps(t, trace)}</td>
                                </tr>
                            }
                        </tbody>
                    </table>
                    if let Some(last) = last {
                        <p>
                            if posted {
                                <button
                                    type="submit"
                                    class={outline()}
                                    form={ReviseFormId}
                                    name={pf.after}
                                    value={last}
                                >
                                    {t.editor_preview_more()}
                                </button>
                            } else if let Some(next) = &next {
                                <a class={outline()} href={next}>{t.editor_preview_more()}</a>
                            }
                        </p>
                    }
                }
                // A revise saves without a preview (the editor's Save policy).
                if view.editor == RunEditor::Opened {
                    <div class={Actions}>
                        <button
                            type="submit"
                            class={primary()}
                            form={ReviseFormId}
                            name={pf.intent}
                            value="create-policy"
                            disabled={!view.activates()}
                            data-repricing-activate="true"
                        >
                            {t.editor_activate()}
                        </button>
                    </div>
                } else if view.editor == RunEditor::Address {
                    <div class={Actions}>
                        <button
                            type="submit"
                            class={primary()}
                            form={EditorFormId}
                            formmethod="post"
                            name={w.intent}
                            value="create-policy"
                            disabled={!view.activates()}
                            data-repricing-activate="true"
                        >
                            {t.editor_activate()}
                        </button>
                    </div>
                }
            } else {
                <div class={Callout::INFO} role="status">
                    <p class={Strong}>{t.editor_preview_running()}</p>
                    <p class={Reconnecting}>{t.editor_preview_reconnecting()}</p>
                    <noscript>
                        <p>
                            if posted {
                                <button
                                    type="submit"
                                    class={outline()}
                                    form={ReviseFormId}
                                    name={pf.intent}
                                    value="apply"
                                >
                                    {p.repricing_refresh()}
                                </button>
                            } else {
                                <a href={&again}>{p.repricing_refresh()}</a>
                            }
                        </p>
                    </noscript>
                </div>
            }
        </section>
    }
}

/// A number as marketplace writes it into a message: a whole number without a fraction.
pub(super) fn num(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e15 { format!("{}", n as i64) } else { n.to_string() }
}

/// A rule's condition in words (`conditionLabel`). `categories` names its category; `None` when
/// they could not be read.
fn condition(t: RepricingMsg, p: Pilot, condition: &RepricingCondition, categories: Option<&[RepricingCategory]>) -> String {
    match condition {
        RepricingCondition::Category { category_id } => match categories {
            None => p.repricing_category_unread().to_owned(),
            Some(categories) => match categories.iter().find(|category| category.id == *category_id) {
                Some(category) => t.body_condition_category(category.label()).to_string(),
                None => unlisted_category(p, 1, 1),
            },
        },
        RepricingCondition::ItemGrading { grading } if grading == "graded" => t.body_condition_graded().to_owned(),
        RepricingCondition::ItemGrading { .. } => t.body_condition_raw().to_owned(),
        RepricingCondition::QuantityAtLeast { quantity } => t.body_condition_quantity_at_least(&num(*quantity)).to_string(),
        RepricingCondition::ListingAgeAtLeast { days } => t.body_condition_listing_age_at_least(&num(*days)).to_string(),
        RepricingCondition::CostBasisPresent => t.body_condition_cost_basis_present().to_owned(),
        RepricingCondition::CostBasisAbsent => t.body_condition_cost_basis_absent().to_owned(),
        RepricingCondition::CompetingListingCountAtLeast { count } => {
            t.body_condition_competing_listing_count_at_least(*count as u64).to_string()
        }
        RepricingCondition::ScheduleWindow { days_of_week, start_time, end_time } => t
            .body_condition_schedule_window(crate::text::repricing_msg::BodyConditionScheduleWindow {
                start_time,
                end_time,
                day_count: &days_of_week.len().to_string(),
            })
            .to_string(),
        RepricingCondition::Other => p.repricing_unknown_setting().to_owned(),
    }
}

/// A pricing goal in words; one the pilot does not know gets a general name, never its id.
pub(super) fn goal(t: RepricingMsg, id: &str, parameters: &std::collections::BTreeMap<String, f64>) -> String {
    let at = |key: &str| parameters.get(key).map(|n| num(*n)).unwrap_or_default();
    match id {
        "fixed-percentile" => t.goal_fixed_percentile(&at("percentile")).to_string(),
        "target-horizon" => t.goal_target_horizon(&at("horizonDays")).to_string(),
        "profit-per-day" => t.goal_profit_per_day().to_owned(),
        "hold-value" => t.goal_hold_value().to_owned(),
        "cash-target" => t
            .goal_cash_target(crate::text::repricing_msg::GoalCashTarget { amount: &at("amount"), days: &at("days") })
            .to_string(),
        // A goal Pricing added since: a seller never reads its id.
        _ => t.health_goals_label_generic().to_owned(),
    }
}

/// An anchor in words (`anchorLabel`).
fn anchor_words(t: RepricingMsg, p: Pilot, anchor: &RepricingAnchor) -> String {
    match anchor {
        RepricingAnchor::MarketEstimate => t.body_anchor_market_estimate().to_owned(),
        RepricingAnchor::LowestCompetingAsk { strata: Some(strata), band } if strata == "any" => {
            let percent = band.as_ref().map(|band| num(band.min_percent_of_ground)).unwrap_or_default();
            t.body_anchor_lowest_any_listing(&percent).to_string()
        }
        RepricingAnchor::LowestCompetingAsk { .. } => t.body_anchor_lowest_manual_listing().to_owned(),
        RepricingAnchor::CompPercentile { percentile } => t.body_anchor_comp_percentile(&num(*percentile)).to_string(),
        RepricingAnchor::LastSold => t.body_anchor_last_sold().to_owned(),
        RepricingAnchor::TcgplayerMarketPrice => t.body_anchor_tcgplayer_market().to_owned(),
        RepricingAnchor::TcgplayerLowPrice => t.body_anchor_tcgplayer_low().to_owned(),
        RepricingAnchor::CurveObjective { goal_id, parameters } => {
            t.body_anchor_curve_objective(&goal(t, goal_id, parameters)).to_string()
        }
        RepricingAnchor::Other => p.repricing_unknown_setting().to_owned(),
    }
}

/// The anchor chain: each anchor, then the next (`anchorChainLabel`).
fn anchor_chain(t: RepricingMsg, p: Pilot, chain: &[RepricingAnchor]) -> String {
    let mut words = chain.iter().rev().map(|anchor| anchor_words(t, p, anchor));
    let Some(last) = words.next() else {
        return t.activity_anchor_none().to_owned();
    };
    words.fold(last, |rest, first| {
        t.body_anchor_then(crate::text::repricing_msg::BodyAnchorThen { first: &first, rest: &rest }).to_string()
    })
}

/// A rule's summary (`summarizeRepricingRule`): each setting's name and words.
fn rule_summary(
    t: RepricingMsg,
    p: Pilot,
    rule: &RepricingRule,
    categories: Option<&[RepricingCategory]>,
) -> Vec<(&'static str, MoneyDisplay)> {
    let d = &rule.directive;
    let cur = d.currency_code.as_deref();
    let unknown = || p.repricing_unknown_setting().to_owned();
    let when = if rule.conditions.is_empty() {
        t.body_condition_none().to_owned()
    } else {
        rule.conditions.iter().map(|c| condition(t, p, c, categories)).collect::<Vec<_>>().join(" \u{b7} ")
    };
    let offset = match &d.offset {
        RepricingOffset::Percent { percent } => {
            let signed = if *percent > 0.0 { format!("+{}", num(*percent)) } else { num(*percent) };
            t.body_offset_percent(&signed).to_string()
        }
        RepricingOffset::Absolute { amount } => t.body_offset_absolute(&money(t, amount, cur)).to_string(),
        RepricingOffset::Other => unknown(),
    };
    let floor = match &d.floor {
        RepricingFloor::Absolute { amount } => MoneyDisplay::Formatted(money(t, amount, cur)),
        RepricingFloor::CostBasisPlusMargin { margin_percent, absolute_fallback_amount } => MoneyDisplay::Fallback(
            t.body_floor_cost_basis_plus_margin(crate::text::repricing_msg::BodyFloorCostBasisPlusMargin {
                percent: &num(*margin_percent),
                amount: &money(t, absolute_fallback_amount, cur),
            })
            .to_string(),
        ),
        RepricingFloor::Other => MoneyDisplay::Fallback(unknown()),
    };
    let ceiling = match &d.ceiling {
        None => MoneyDisplay::Fallback(t.body_ceiling_none().to_owned()),
        Some(RepricingCeiling::Absolute { amount }) => MoneyDisplay::Formatted(money(t, amount, cur)),
        Some(RepricingCeiling::Percent { percent }) => MoneyDisplay::Fallback(t.body_ceiling_percent(&num(*percent)).to_string()),
        Some(RepricingCeiling::Other) => MoneyDisplay::Fallback(unknown()),
    };
    let tolerance = match &d.tolerance {
        RepricingTolerance::Percent { percent } => t.body_tolerance_percent(&num(*percent)).to_string(),
        RepricingTolerance::Absolute { amount } => t.body_tolerance_absolute(&money(t, amount, cur)).to_string(),
        RepricingTolerance::Other => unknown(),
    };
    let rounding = match &d.rounding {
        RepricingRounding::None => t.body_rounding_none().to_owned(),
        RepricingRounding::Charm => t.body_rounding_charm().to_owned(),
        RepricingRounding::Increment { increment_amount } => {
            t.body_rounding_increment(&money(t, increment_amount, cur)).to_string()
        }
        RepricingRounding::Other => unknown(),
    };
    let max_move = match d.max_move_percent {
        None => t.body_max_move_none().to_owned(),
        Some(percent) => t.body_max_move_percent(&num(percent)).to_string(),
    };
    let terminal = match &d.terminal {
        RepricingTerminal::Hold => t.body_terminal_hold().to_owned(),
        RepricingTerminal::Pause => t.body_terminal_pause().to_owned(),
        RepricingTerminal::FallbackPrice { amount } => t.body_terminal_fallback_price(&money(t, amount, cur)).to_string(),
        RepricingTerminal::PriceAtFloor => t.body_terminal_price_at_floor().to_owned(),
        RepricingTerminal::NotifyOnly => t.body_terminal_notify_only().to_owned(),
        RepricingTerminal::Other => unknown(),
    };
    let words = MoneyDisplay::Fallback;
    let above_low = d.guardrails.iter().any(|limit| limit.kind == "tcgplayer-low-price-floor");
    let mut summary = vec![
        (t.body_rule_when(), words(when)),
        (t.body_rule_anchor(), words(anchor_chain(t, p, &d.anchor_chain))),
        (t.body_rule_offset(), words(offset)),
        (t.body_rule_floor(), floor),
        (t.body_rule_ceiling(), ceiling),
        (t.body_rule_tolerance(), words(tolerance)),
        (t.body_rule_rounding(), words(rounding)),
        (t.body_rule_max_move(), words(max_move)),
        (t.body_rule_terminal(), words(terminal)),
    ];
    if above_low {
        summary.insert(4, (t.body_rule_low_price_floor(), words(t.body_low_price_floor().to_owned())));
    }
    summary
}

/// A filter's name: a skip reason's words, or the filter's own (`repricingActivityFilterCopyKeys`).
fn filter_name(t: RepricingMsg, filter: &str) -> String {
    let own = matches!(filter, "changed" | "paused-for-missing-input" | "floor-binding" | "spiral-breaker");
    let group = if own { "activity.filter_name" } else { "activity.skip" };
    keyed(t, &format!("{group}.{}", filter.replace('-', "_")))
}

/// A sample's outcome tone (`outcomeTone`).
fn outcome_tone(outcome: &str) -> BadgeTone {
    match outcome {
        "changed" => BadgeTone::Success,
        "pause-requested" => BadgeTone::Warning,
        "notify-only" => BadgeTone::Info,
        _ => BadgeTone::Neutral,
    }
}

/// The current price, and the target when it moves (`priceLabel`).
fn price(t: RepricingMsg, trace: &RepricingTrace, currency: Option<&str>) -> String {
    let current = money(t, &trace.current_price_amount, currency);
    match trace.target_price_amount.as_deref() {
        Some(target) if target != trace.current_price_amount => t
            .activity_price_change(crate::text::repricing_msg::ActivityPriceChange {
                current: &current,
                target: &money(t, target, currency),
            })
            .to_string(),
        _ => current,
    }
}

/// Shown instead of a policy while a change just saved is still reaching it
/// (`PricingRepricingPolicyCatchingUpPage`); the page reads itself again in 2 s.
#[component(css = RepricingPage)]
pub fn RepricingPolicyCatchingUp(t: RepricingMsg, refresh: String) -> impl Render {
    html! {
        <header class={(HeadStack {}, Header)}>
            <BackLink href={&url::Repricing::default().href()} label={t.detail_back()} />
            <h1 class={PageTitle {}}>{t.shared_catching_up_title()}</h1>
        </header>
        <div class={Callout::INFO} role="status" data-repricing-catching-up="true">
            <p class={Strong}>{t.shared_catching_up_title()}</p>
            <p>{t.detail_catching_up_description()}</p>
            <p><a href={&refresh}>{t.shared_catching_up_refresh()}</a></p>
        </div>
    }
}

/// A policy's page (`PricingRepricingPolicyDetailPage`): the header with its actions, what a write
/// was refused for, the halt, the settings, the rules and the activity. Every action is a form;
/// Delete and the halt ask first in a dialog. Edit opens the editor on the page
/// (`repricing_editor`), drawn after the halt when the address or a post opens it.
#[component(css = RepricingPage)]
pub fn RepricingPolicyPage<'a>(t: RepricingMsg, p: Pilot, clock: Clock, screen: &'a PolicyScreen) -> impl Render {
    let policy = &screen.policy;
    let (label, tone) = status(t, &policy.status, screen.halt.engaged);
    let name = policy.name.as_deref().unwrap_or(t.list_unnamed());
    let here = policy_href(&screen.id);
    let edit = url::RepricingPolicy { id: &screen.id, place: PolicyPlace::edit() };
    let deletable = policy.status != "deleted";
    let change = match policy.status.as_str() {
        "active" => Some(("pause-policy", t.shared_pause())),
        "paused" => Some(("resume-policy", t.shared_resume())),
        _ => None,
    };
    let f = PolicyForm::FIELDS;
    let cap = policy.max_changes_per_day.map_or_else(|| t.detail_field_cap_none().to_owned(), |cap| count(t, cap));
    let updated = policy.updated_at.as_deref().map(|at| clock.moment(at)).unwrap_or_default();
    let shipping = |index| {
        let active = policy.shipping_terms.iter().find(|terms| terms.rule_index == index)?;
        let status = if active.enabled { t.detail_shipping_on() } else { t.detail_shipping_off() };
        let summary = match active.threshold.as_deref().filter(|v| !v.is_empty()) {
            Some(amount) => t
                .detail_shipping_at(crate::text::repricing_msg::DetailShippingAt {
                    status,
                    threshold: &money(t, amount, Some(&active.currency_code)),
                })
                .to_string(),
            None if active.multiple => status.to_owned(),
            None => match active.suggested_threshold.as_deref() {
                Some(amount) => t
                    .detail_shipping_suggested(crate::text::repricing_msg::DetailShippingSuggested {
                        status: t.detail_shipping_off(),
                        threshold: &money(t, amount, Some(&active.currency_code)),
                    })
                    .to_string(),
                None => t.detail_shipping_none().to_owned(),
            },
        };
        let draft = screen.shipping_refusal.as_ref().filter(|(terms, _)| terms.rule_index == index);
        Some((summary, draft.map_or(active, |(terms, _)| terms), draft.map(|(_, reason)| reason)))
    };
    let settings = [
        (t.detail_field_status(), label.to_owned()),
        (t.detail_field_scope(), scope(t, policy.scope.as_ref())),
        (t.detail_field_exclusions(), count(t, policy.excluded_listing_ids.len() as u64)),
        (t.detail_field_cap(), cap),
        (t.detail_field_budget(), budget(t, screen.changes_used_today, policy.max_changes_per_day)),
        (t.detail_field_updated(), updated),
    ];
    html! {
        <header class={(HeadRow {}, Header)}>
            <div class={HeadStack {}}>
                <BackLink href={&url::Repricing::default().href()} label={t.detail_back()} />
                <h1 class={PageTitle {}}>{name}</h1>
                <p class={Row}>
                    <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }} data-repricing-policy-status={&policy.status}>
                        {label}
                    </span>
                </p>
            </div>
            if screen.manage && deletable {
                <nav class={Row} aria-label={p.repricing_policy_actions()}>
                    <a class={outline()} href={&edit}>{t.editor_revise()}</a>
                    if let Some((value, words)) = change {
                        <form class={Inline} method="post" action={&here}>
                            {SubmitKey::field(f.attempt)}
                            <button type="submit" class={outline()} name={f.intent} value={value}>{words}</button>
                        </form>
                    }
                    <button type="button" class={outline()} command="show-modal" commandfor={DeleteDialogId}>
                        {t.detail_delete()}
                    </button>
                </nav>
                <dialog
                    id={DeleteDialogId}
                    class={Dialog}
                    aria-labelledby="repricing-delete-ask"
                    aria-describedby="repricing-delete-asked"
                >
                    <h2 id="repricing-delete-ask" class={PartTitle {}}>{t.detail_delete_title()}</h2>
                    <p id="repricing-delete-asked" class={Muted}>{t.detail_delete_description()}</p>
                    <form class={Actions} method="post" action={&here}>
                        {SubmitKey::field(f.attempt)}
                        <button type="button" class={outline()} command="close" commandfor={DeleteDialogId}>
                            {t.shared_cancel()}
                        </button>
                        <button type="submit" class={destructive()} name={f.intent} value="delete-policy">
                            {t.detail_delete_confirm()}
                        </button>
                    </form>
                </dialog>
            }
        </header>
        if let Some(details) = &screen.refusal {
            <div class={Callout::DANGER} role="alert">
                <p class={Strong}>{t.shared_action_error_title()}</p>
                <ul class={Plain}>
                    for detail in details {
                        <li>{detail}</li>
                    }
                </ul>
            </div>
        }
        <ConfigurationNotes t={t} requested={screen.requested.as_ref()} requests={&screen.requests} />
        <HaltPart
            t={t}
            clock={clock}
            halt={&screen.halt}
            failed={screen.halt_failed}
            manage={screen.manage}
            action={here.clone()}
            intent={f.intent}
            attempt={f.attempt}
        />
        if let Some(editor) = &screen.editor {
            <super::repricing_editor::ReviseSection t={t} p={p} clock={clock} id={&screen.id} editor={editor} />
        }
        <section class={Section} aria-labelledby="repricing-settings-title">
            <div class={Tight}>
                <h2 id="repricing-settings-title" class={PartTitle {}}>{t.detail_settings_title()}</h2>
                <p class={Muted}>{t.detail_settings_description()}</p>
            </div>
            <dl class={Pairs} data-repricing-policy-settings="true">
                for (key, value) in &settings {
                    <div>
                        <dt>{*key}</dt>
                        <dd>{value}</dd>
                    </div>
                }
            </dl>
        </section>
        <section class={Section} aria-labelledby="repricing-rules-title">
            <div class={Tight}>
                <h2 id="repricing-rules-title" class={PartTitle {}}>{t.detail_rules_title()}</h2>
                <p class={Muted}>{t.detail_rules_description()}</p>
            </div>
            <ol class={Rules} data-repricing-policy-rules="true">
                for (index, rule) in policy.rules.iter().enumerate() {
                    <li class={Card}>
                        <h3 class={SubTitle {}}>{t.body_rule(&(index + 1).to_string())}</h3>
                        <dl class={Pairs}>
                            for (key, value) in rule_summary(t, p, rule, screen.categories.as_deref()) {
                                <div>
                                    <dt>{key}</dt>
                                    <dd>{&value}</dd>
                                </div>
                            }
                        </dl>
                        if let Some((summary, terms, error)) = shipping(index) {
                            <Fold title={&t.detail_shipping_title(&summary).to_string()} note={None} open={error.is_some()}>
                                <p class={Muted}>{t.detail_shipping_hint()}</p>
                                if !terms.multiple {
                                    if let (Some(threshold), Some(below), Some(above)) = (&terms.suggested_threshold, &terms.suggested_below, &terms.suggested_above) {
                                        <p class={Strong}>
                                            {t.detail_shipping_suggestion(crate::text::repricing_msg::DetailShippingSuggestion {
                                                threshold: &money(t,threshold,Some(&terms.currency_code)),
                                                below: &money(t,below,Some(&terms.currency_code)),
                                                above: &money(t,above,Some(&terms.currency_code)),
                                            })}
                                        </p>
                                    }
                                    if let (Some(needed), Some(minimum), Some(maximum)) = (terms.nearby_sales_needed, &terms.nearby_minimum, &terms.nearby_maximum) {
                                        <p class={Strong}>
                                            {t.detail_shipping_nearby(crate::text::repricing_msg::DetailShippingNearby {
                                                count: needed,
                                                minimum: &money(t,minimum,Some(&terms.currency_code)),
                                                maximum: &money(t,maximum,Some(&terms.currency_code)),
                                            })}
                                        </p>
                                    } else if let Some(source) = terms.cost_source.as_deref() {
                                        <p class={Strong}>
                                            {match source {
                                                "orders" => t.detail_shipping_orders(),
                                                "waiting" => t.detail_shipping_waiting(),
                                                _ => t.detail_shipping_manual(),
                                            }}
                                        </p>
                                    }
                                    if terms.evidence_unavailable == Some(true) {
                                        <p class={Hint}>{t.detail_shipping_unavailable()}</p>
                                    }
                                    if let (Some(observed), Some(total)) = (terms.observed_orders, terms.eligible_orders) {
                                        <p class={Hint}>
                                            {t.detail_shipping_coverage(crate::text::repricing_msg::DetailShippingCoverage {
                                                observed: &count(t, observed), total: &count(t, total),
                                            })}
                                        </p>
                                    }
                                    if let (Some(below), Some(above)) = (&terms.observed_below, &terms.observed_above) {
                                        <p class={Hint}>
                                            {t.detail_shipping_estimates(crate::text::repricing_msg::DetailShippingEstimates {
                                                below: &money(t,below,Some(&terms.currency_code)),
                                                above: &money(t,above,Some(&terms.currency_code)),
                                            })}
                                        </p>
                                    }
                                }
                                if screen.manage && deletable {
                                    <form class={Tight} method="post" action={&here} data-patch>
                                        {SubmitKey::field(f.attempt)}
                                        <input type="hidden" name={f.intent} value="shipping-terms">
                                        <input type="hidden" name={f.shipping_revision} value={terms.revision.to_string()}>
                                        <input type="hidden" name={f.shipping_rule} value={index.to_string()}>
                                        if let Some(reason) = error {
                                            <p class={Callout::DANGER} role="alert">{reason}</p>
                                        }
                                        <label class={Check}>
                                            <input type="checkbox" name={f.shipping_enabled} value="yes" checked={terms.enabled}>
                                            <span>{t.detail_shipping_enabled()}</span>
                                        </label>
                                        if terms.multiple {
                                            <p class={Hint}>{t.detail_shipping_multiple()}</p>
                                        } else {
                                            <div class={ShippingAmounts}>
                                                <label class={Field}>
                                                    <span>{t.detail_shipping_threshold(&terms.currency_code)}</span>
                                                    <input
                                                        name={f.threshold}
                                                        type="number"
                                                        min="0.02"
                                                        step="0.01"
                                                        inputmode="decimal"
                                                        value={terms.threshold.as_deref().filter(|v| !v.is_empty()).or(terms.suggested_threshold.as_deref()).unwrap_or_default()}
                                                        required
                                                    >
                                                </label>
                                                <label class={Field}>
                                                    <span>{t.detail_shipping_below()}</span>
                                                    <input
                                                        name={f.cost_below}
                                                        type="number"
                                                        step="0.01"
                                                        inputmode="decimal"
                                                        value={terms.cost_below.as_deref().unwrap_or_default()}
                                                        placeholder={terms.observed_below.as_deref().unwrap_or_default()}
                                                    >
                                                </label>
                                                <label class={Field}>
                                                    <span>{t.detail_shipping_above()}</span>
                                                    <input
                                                        name={f.cost_above}
                                                        type="number"
                                                        step="0.01"
                                                        inputmode="decimal"
                                                        value={terms.cost_above.as_deref().unwrap_or_default()}
                                                        placeholder={terms.observed_above.as_deref().unwrap_or_default()}
                                                    >
                                                </label>
                                            </div>
                                            <p class={Hint}>{t.detail_shipping_costs()}</p>
                                        }
                                        <div class={Row}>
                                            <button class={primary()} type="submit">{t.detail_shipping_save()}</button>
                                        </div>
                                    </form>
                                }
                            </Fold>
                        }
                    </li>
                }
            </ol>
        </section>
        <ActivityPart t={t} clock={clock} screen={screen} />
    }
}

/// The policy's activity (`PricingRepricingActivityPanel`): the three counts always shown, a link per
/// filter that has something (and the one chosen), the rows by the name of what they sell, and Show
/// more activity. Each is an address, so it works without a script.
#[component(css = RepricingPage)]
fn ActivityPart<'a>(t: RepricingMsg, clock: Clock, screen: &'a PolicyScreen) -> impl Render {
    let at = |filter: Option<&str>, after: Option<&str>| {
        url::RepricingPolicy {
            id: &screen.id,
            place: PolicyPlace { filter: filter.map(str::to_owned), after: after.map(str::to_owned), ..PolicyPlace::default() },
        }
        .href()
    };
    let counts = screen.activity.as_ref().map(|page| &page.filter_counts);
    let rows: &[RepricingActivityRow] = screen.activity.as_ref().map_or(&[], |page| &page.rows);
    let next = screen.activity.as_ref().and_then(|page| page.next.as_deref());
    let currency = |rule: usize| screen.policy.rules.get(rule).and_then(|r| r.directive.currency_code.as_deref());
    let found = |filter: &str| counts.and_then(|counts| counts.get(filter)).copied().unwrap_or_default();
    let counted = |filter: &str| count(t, found(filter));
    let stats: Vec<(String, String)> = ALWAYS_COUNTED.iter().map(|f| (filter_name(t, f), counted(f))).collect();
    let chips: Vec<(String, String, bool)> = FILTERS
        .iter()
        .filter(|f| found(f) > 0 || screen.filter == Some(**f))
        .map(|f| {
            (
                at(Some(f), None),
                t.activity_filter_label(crate::text::repricing_msg::ActivityFilterLabel {
                    label: &filter_name(t, f),
                    count: &counted(f),
                })
                .to_string(),
                screen.filter == Some(*f),
            )
        })
        .collect();
    let shown = counts.is_some();
    html! {
        <section
            class={Section}
            aria-labelledby="repricing-activity-title"
            data-repricing-activity-filter={screen.filter.unwrap_or("all")}
        >
            <div class={Tight}>
                <h2 id="repricing-activity-title" class={PartTitle {}}>{t.activity_title()}</h2>
                <p class={Muted}>{t.activity_description()}</p>
            </div>
            if shown {
                <dl class={KitStats { surface: StatsSurface::Cards }} data-repricing-activity-counts="true">
                    for (name, value) in &stats {
                        <Stat label={name.as_str()} value={value.as_str()} note="" tone={StatTone::Neutral} />
                    }
                </dl>
                <nav class={Chips {}} aria-label={t.activity_filters_label()}>
                    <a
                        class={Chip {}}
                        href={&at(None, None)}
                        aria-current={screen.filter.is_none().then_some("true")}
                    >
                        {t.activity_filter_all()}
                    </a>
                    for (href, label, current) in &chips {
                        <a class={Chip {}} href={href} aria-current={current.then_some("true")}>
                            {label}
                        </a>
                    }
                </nav>
            }
            if screen.activity.is_none() {
                <div class={Callout::DANGER} role="alert">
                    <p class={Strong}>{t.activity_error_title()}</p>
                    <p>{t.activity_error_description()}</p>
                </div>
            } else if rows.is_empty() {
                <div data-repricing-activity-empty="true">
                    <EmptyState title={t.activity_empty_title()}>
                        <p>{t.activity_empty_description()}</p>
                    </EmptyState>
                </div>
            } else {
                <table class={Table} data-repricing-activity="true">
                    <caption class={VisuallyHidden {}}>{t.activity_caption()}</caption>
                    <thead>
                        <tr>
                            <th scope="col">{t.activity_column_listing()}</th>
                            <th scope="col">{t.activity_column_result()}</th>
                            <th scope="col">{t.activity_column_anchor()}</th>
                            <th scope="col" class={Number}>{t.activity_column_price()}</th>
                            <th scope="col">{t.activity_column_clamps()}</th>
                            <th scope="col">{t.activity_column_evaluated()}</th>
                        </tr>
                    </thead>
                    <tbody>
                        for row in rows {
                            <tr data-repricing-activity-row={&row.listing_id}>
                                <th scope="row" data-label={t.activity_column_listing()}>
                                    <ActivityListing t={t} row={row} />
                                </th>
                                <td data-label={t.activity_column_result()}>
                                    <span class={Badge { tone: outcome_tone(&row.trace.outcome), emphasis: BadgeEmphasis::Soft }}>
                                        {result(t, &row.trace)}
                                    </span>
                                    if row.affected_listing_count > 0 {
                                        " "
                                        <span class={Badge { tone: BadgeTone::Warning, emphasis: BadgeEmphasis::Soft }}>
                                            {t.activity_frozen(row.affected_listing_count)}
                                        </span>
                                        if let Some(until) = &row.frozen_until {
                                            <span class={Hint}>{t.activity_frozen_until(&clock.moment(until))}</span>
                                        }
                                    }
                                </td>
                                <td data-label={t.activity_column_anchor()}>
                                    <StartingPrice
                                        t={t}
                                        clock={clock}
                                        trace={&row.trace}
                                        currency={currency(row.trace.rule_index)}
                                    />
                                </td>
                                <td class={Number} data-label={t.activity_column_price()}>
                                    <NumericValue value={&price(t, &row.trace, currency(row.trace.rule_index))} />
                                    if let Some(reason) = shipping_benefit(t, &row.trace, currency(row.trace.rule_index)) {
                                        <span class={Hint}>{reason}</span>
                                    }
                                    if let Some(outcome) = shipping_outcome(clock, t, row, currency(row.trace.rule_index)) {
                                        <span class={Hint} data-shipping-outcome="true">{outcome}</span>
                                    }
                                </td>
                                <td data-label={t.activity_column_clamps()}>{clamps(t, &row.trace)}</td>
                                <td data-label={t.activity_column_evaluated()}>{clock.moment(&row.evaluated_at)}</td>
                            </tr>
                        }
                    </tbody>
                </table>
            }
            if let Some(next) = next.filter(|_| screen.activity.is_some()) {
                <p class={Row}>
                    <a class={outline()} href={&at(screen.filter, Some(next))}>{t.activity_more()}</a>
                </p>
            }
        </section>
    }
}

/// What a result's price started from, and beneath a last sold price the sales it is the middle of.
#[component(css = RepricingPage)]
fn StartingPrice<'a>(t: RepricingMsg, clock: Clock, trace: &'a RepricingTrace, currency: Option<&'a str>) -> impl Render {
    let sales: Vec<String> = trace
        .anchor
        .iter()
        .flat_map(|anchor| &anchor.sales)
        .map(|sale| {
            t.activity_anchor_sale(crate::text::repricing_msg::ActivityAnchorSale {
                amount: &money(t, &sale.amount, currency),
                date: &clock.day(&sale.sold_at),
            })
            .to_string()
        })
        .collect();
    html! {
        {anchor(t, trace)}
        for sale in &sales {
            <span class={Hint} data-repricing-sale="true">{sale}</span>
        }
        if let Some(reason) = export_price(t, trace) {
            <span class={Hint} data-repricing-export-price="true">{reason}</span>
        }
        if let Some(at) = trace.anchor.as_ref().and_then(|anchor| anchor.exported_at.as_deref()) {
            <span class={Hint} data-repricing-exported="true">{t.activity_export_price_taken(&clock.moment(at)).to_string()}</span>
        }
    }
}

/// What a row's listing sells: its title opens the listing, with the item's subtitle and options
/// beneath. A listing Marketplace does not have says so and has nothing to open.
#[component(css = RepricingPage)]
fn ActivityListing<'a>(t: RepricingMsg, row: &'a RepricingActivityRow) -> impl Render {
    let open = url::SellerListing { id: &row.listing_id, place: Default::default() };
    html! {
        match &row.listing {
            RepricingActivityListing::Found { title, subtitle, product_summary } => {
                <a class={ListingLink} href={open}>{title.as_deref().unwrap_or(t.activity_listing_unnamed())}</a>
                if let Some(subtitle) = subtitle {
                    <span class={Hint}>{subtitle}</span>
                }
                if let Some(options) = options_text(product_summary.as_deref()) {
                    <span class={Hint}>{options}</span>
                }
            }
            RepricingActivityListing::Missing => <span class={Muted}>{t.activity_listing_missing()}</span>,
            RepricingActivityListing::Unavailable => {
                <a class={ListingLink} href={open}>{t.activity_listing_unnamed()}</a>
            }
        }
    }
}
