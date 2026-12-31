//! Packing a shipment: the heading, the three
//! steps, what the last write did, the stage's banner (start, the packing lock, packed), then the
//! item checklist (the scan, each line with its count and controls) beside the shipment's details
//! (its summary, where it goes, the packing slip), and while packing the footer that finishes it.
//!
//! Every control is a form, so the page works without a script; with one, a line's or the scan's
//! answer replaces only what it changed (`PackingParts`). Two columns from 64rem, one on a phone,
//! where the footer stays at the bottom of the screen; every control is at least 2.75rem tall.
use corten::{
    prelude::*,
    view::{AttrValue, Id},
};
use corten_ui::CopyButton;

use super::{
    order_page::display_reference,
    printing_line::PrintingLine,
    product_options::options,
    shipment_page::{held, speed},
};
use crate::{
    api::{AddressSnapshot, ShipmentDetail, ShipmentLine},
    app::url,
    auth::Viewer,
    clock::Clock,
    packing::{AttemptInput, LineInput, LineState, Outcome, PackInput, PackingScreen, ScanInput, Scanned, short_reference},
    text::{Pilot, ShipmentsMsg},
};
use platform::{
    buttons::{outline, primary},
    callout::{Callout, CalloutBeside},
    heading::{BackLink, HeadStack, PageTitle, PartTitle, SubTitle},
    search::{SearchBox, SearchGlyph},
    theme::gap_1,
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        progress::{Progress as KitProgress, ProgressSize, ProgressTone},
        stack::{Gap, StackStart},
        steps::{Step as KitStep, StepState, Steps as KitSteps, StepsLayout},
    },
};

corten::script::script!(pub mod handlers = "packing.js");

/// A line's item: a line write's answer replaces it, and Finish goes back to it.
#[derive(Id)]
pub struct PackingLineId<'a>(pub &'a str);

/// A line's references in full, which each Copy copies (the page shows their last eight).
#[derive(Id, Clone, Copy)]
pub struct LineReferenceId<'a>(pub &'a str);
#[derive(Id, Clone, Copy)]
pub struct OrderLineReferenceId<'a>(pub &'a str);
#[derive(Id, Clone, Copy)]
pub struct ProductReferenceId<'a>(pub &'a str);

/// Where the shipment goes, as Copy address copies it (a line each).
#[derive(Id, Clone, Copy)]
pub struct ShipToId;

/// The parts a line write replaces.
#[derive(Id)]
pub struct PackingStatusId;
#[derive(Id)]
pub struct PackingScanId;
#[derive(Id)]
pub struct PackingProgressId;
#[derive(Id)]
pub struct PackingFooterId;

/// A status's words (`statusLabel`).
pub(super) fn status_label(t: ShipmentsMsg, status: &str) -> String {
    match status {
        "awaiting-package" => t.packing_status_awaiting_package(),
        "packing" => t.packing_status_packing(),
        "awaiting-label" => t.packing_status_awaiting_label(),
        "label-attached" => t.packing_status_label_attached(),
        "cancelled" => t.packing_status_cancelled(),
        "dispatched" => t.packing_status_dispatched(),
        "delivered" => t.packing_status_delivered(),
        "returned" => t.packing_status_returned(),
        "exception" => t.packing_status_exception(),
        other => other,
    }
    .to_owned()
}

/// A status's badge tone (`statusTone`).
fn status_tone(status: &str) -> BadgeTone {
    match status {
        "packing" | "awaiting-label" | "label-attached" | "dispatched" => BadgeTone::Primary,
        "delivered" => BadgeTone::Success,
        "cancelled" => BadgeTone::Destructive,
        "returned" | "exception" => BadgeTone::Warning,
        _ => BadgeTone::Neutral,
    }
}

/// Where it goes, a line each (`addressLines`). The API's snapshot may be empty (`{}`), so each
/// part may be missing.
pub(super) fn address_lines(address: &AddressSnapshot) -> Vec<String> {
    let part = |value: &Option<String>| value.as_deref().map(str::trim).unwrap_or_default().to_owned();
    let place = format!("{}, {} {}", part(&address.city), part(&address.state), part(&address.postal_code));
    let place = place.trim_matches(|c: char| c == ',' || c.is_whitespace()).to_owned();
    [part(&address.name), part(&address.company), part(&address.line1), part(&address.line2), place, part(&address.country)]
        .into_iter()
        .filter(|line| !line.is_empty())
        .collect()
}

/// What the page knows of the shipment's stage.
struct Stage {
    awaiting: bool,
    packing: bool,
    packed: bool,
}

fn stage(s: &ShipmentDetail) -> Stage {
    Stage {
        awaiting: s.status == "awaiting-package",
        packing: s.status == "packing",
        packed: s.package_status == "packed" || s.status == "awaiting-label",
    }
}

/// How many are packed in all, and whether every line is.
fn counted(s: &ShipmentDetail) -> (u64, bool) {
    let packed = s.lines.iter().map(ShipmentLine::packed).sum();
    (packed, s.lines.iter().all(|line| line.packed() >= line.quantity))
}

/// What a page says while it cannot show a shipment's latest change: that it will, or once it has
/// waited long enough (`late`), that the change is saved, or for a refused step that there is one.
pub(super) fn behind(t: ShipmentsMsg, p: Pilot, outcome: &Outcome, late: bool) -> (&'static str, &'static str) {
    match outcome {
        _ if !late => (t.pack_route_update_pending_title(), t.pack_route_update_pending_description()),
        Outcome::Refused { .. } => (p.packing_behind_title(), p.packing_behind()),
        _ => (p.packing_saved_title(), p.packing_saved()),
    }
}

/// A shipment's page while its latest change cannot be shown: what it says, what became of the last
/// write (`children`), and once it has waited long enough the link that asks again (`refresh`). It
/// offers no step, since the one it would offer may be the one just made.
#[component(css = PackingPage)]
pub(super) fn Pending<'a, C: Render>(
    t: ShipmentsMsg,
    p: Pilot,
    outcome: &'a Outcome,
    late: bool,
    refresh: &'a str,
    children: C,
) -> impl Render {
    // The command center.
    let back = url::SaleShipments::default().href();
    let (title, description) = behind(t, p, outcome, late);
    html! {
        <div class={Page}>
            <platform::section::BackHeader href={&back} back={t.packing_back()} title={title} description={description} />
            {children}
            if late {
                <p class={Actions}><a class={primary()} href={refresh}>{p.packing_refresh()}</a></p>
            }
        </div>
    }
}

/// The packing page, or while it cannot show the shipment's latest change, the page that says so.
#[component(css)]
pub fn PackingPage<'a>(
    t: ShipmentsMsg,
    p: Pilot,
    clock: Clock,
    viewer: &'a Viewer,
    id: &'a str,
    screen: &'a PackingScreen,
) -> impl Render {
    // The command center.
    let back = url::SaleShipments::default().href();
    html! {
        if let Some(s) = &screen.shipment {
            <PackingView t={t} p={p} clock={clock} viewer={viewer} id={id} screen={screen} s={s} back={&back} />
        } else {
            let place = crate::packing::Place { check: Some(screen.outcome.settles().to_owned()), ..Default::default() };
            let refresh = url::Packing { id, place }.href();
            <Pending t={t} p={p} outcome={&screen.outcome} late={screen.late} refresh={&refresh}>
                <PackingStatus t={t} p={p} viewer={viewer} id={id} outcome={&screen.outcome} />
            </Pending>
        }
    }
}

#[component(css = PackingPage)]
fn PackingView<'a>(
    t: ShipmentsMsg,
    p: Pilot,
    clock: Clock,
    viewer: &'a Viewer,
    id: &'a str,
    screen: &'a PackingScreen,
    s: &'a ShipmentDetail,
    back: &'a str,
) -> impl Render {
    let at = stage(s);
    let buyer = s.buyer_display_name.as_deref().unwrap_or(&s.buyer_account_id);
    let description = t
        .packing_description(crate::text::shipments_msg::PackingDescription {
            order_reference: &display_reference(&s.order_id),
            buyer,
        })
        .to_string();
    let step = |current: bool, done: bool| {
        if done {
            StepState::Done(p.steps_done())
        } else if current {
            StepState::Current
        } else {
            StepState::Todo(p.steps_not_started())
        }
    };
    let steps = [
        KitStep {
            label: t.packing_step_review(),
            description: Some(t.packing_step_review_description()),
            link: None,
            state: step(at.awaiting, !at.awaiting),
        },
        KitStep {
            label: t.packing_step_pack(),
            description: Some(t.packing_step_pack_description()),
            link: None,
            state: step(at.packing, at.packed),
        },
        KitStep {
            label: t.packing_step_finish(),
            description: Some(t.packing_step_finish_description()),
            link: None,
            state: step(false, at.packed),
        },
    ];
    let started = s.packing_started_at.as_deref().unwrap_or(&s.updated_at);
    let started = clock.known_moment(started).unwrap_or_else(|| t.packing_not_recorded().to_owned());
    let writes = screen.writes();
    let held = held(p, s.payment_hold.as_deref());
    let start = url::PackingStart { id }.href();
    let shipment = url::SaleShipment { id, place: Default::default() }.href();
    html! {
        <div class={Page}>
            <header class={HeadStack {}}>
                <BackLink href={back} label={t.packing_back()} />
                <h1 class={PageTitle {}}>{t.packing_title()}</h1>
                <p class={Muted}>{&description}</p>
            </header>
            <KitSteps label={t.packing_title()} layout={StepsLayout::Row} steps={&steps} />
            <PackingStatus t={t} p={p} viewer={viewer} id={id} outcome={&screen.outcome} />
            if let Some((title, text)) = held {
                <div class={Callout::WARNING} role="note">
                    <p class={Strong}>{title}</p>
                    <p class={Muted}>{text}</p>
                </div>
            }
            if at.awaiting && held.is_none() {
                <div class={(Callout::INFO, CalloutBeside {})}>
                    <div class={(StackStart { gap: Gap::App }, gap_1())}>
                        <p class={Strong}>{t.packing_ready_title()}</p>
                        <p class={Muted}>{t.packing_ready_description()}</p>
                    </div>
                    <WriteForm
                        p={p}
                        viewer={viewer}
                        id={id}
                        action={&start}
                        attempt={AttemptInput::FIELDS.attempt}
                        enabled={writes}
                    >
                        <button type="submit" class={primary()}>{t.packing_start_packing()}</button>
                    </WriteForm>
                </div>
            }
            if at.packing {
                <div class={Callout::INFO} role="note">
                    <p class={Strong}>{t.packing_locked_title()}</p>
                    <p class={Muted}>{t.packing_locked_description(&started)}</p>
                </div>
            }
            if at.packed && held.is_none() {
                <div class={(Callout::SUCCESS, CalloutBeside {})}>
                    <div class={(StackStart { gap: Gap::App }, gap_1())}>
                        <p class={Strong}>{t.packing_packed_title()}</p>
                        <p class={Muted}>{t.packing_packed_description()}</p>
                    </div>
                    <a class={primary()} href={&shipment}>{t.packing_continue_to_label()}</a>
                </div>
            }
            <div class={Workstation}>
                <section class={Checklist} aria-labelledby="packing-checklist">
                    <div class={(StackStart { gap: Gap::App }, gap_1())}>
                        <h2 id="packing-checklist" class={PartTitle {}}>{t.packing_item_checklist()}</h2>
                        <p class={Muted}>{t.packing_item_checklist_description()}</p>
                    </div>
                    <Progress t={t} s={s} />
                    if at.packing && held.is_none() {
                        <Scan t={t} p={p} viewer={viewer} id={id} screen={screen} enabled={writes} />
                    }
                    <ul class={Lines}>
                        for line in &s.lines {
                            <LineItem t={t} p={p} viewer={viewer} id={id} s={s} line={line} screen={screen} />
                        }
                    </ul>
                    if at.packing && held.is_none() {
                        <Footer t={t} p={p} viewer={viewer} id={id} s={s} enabled={writes} />
                    }
                </section>
                <aside class={Rail} aria-labelledby="packing-details">
                    <div class={(StackStart { gap: Gap::App }, gap_1())}>
                        <h2 id="packing-details" class={PartTitle {}}>{t.packing_shipment_details()}</h2>
                        <p class={Muted}>{p.shipment_items(s.total_quantity)}</p>
                    </div>
                    <Details t={t} p={p} s={s} />
                </aside>
            </div>
        </div>
    }
}

/// What a line write changes, as a patch: the status, the scan, the line, the progress and the
/// footer.
#[component(css = PackingPage)]
pub fn PackingParts<'a>(t: ShipmentsMsg, p: Pilot, viewer: &'a Viewer, id: &'a str, screen: &'a PackingScreen) -> impl Patch {
    let s = screen.shipment.as_ref().expect("a patch is drawn from a shipment read");
    let line = screen.line.as_ref().and_then(|(line, _)| s.lines.iter().find(|l| &l.line_id == line));
    let writes = screen.writes();
    let packing = stage(s).packing;
    html! {
        <PackingStatus t={t} p={p} viewer={viewer} id={id} outcome={&screen.outcome} />
        if packing {
            <Scan t={t} p={p} viewer={viewer} id={id} screen={screen} enabled={writes} />
        }
        if let Some(line) = line {
            <LineItem t={t} p={p} viewer={viewer} id={id} s={s} line={line} screen={screen} />
        }
        <Progress t={t} s={s} />
        if packing {
            <Footer t={t} p={p} viewer={viewer} id={id} s={s} enabled={writes} />
        }
    }
}

/// What the last write did, and the browser's record of a write it could not confirm: the page
/// asks the API about one it does not settle, and while the API cannot say, the seller may check
/// again or forget it (with the script).
#[component(css = PackingPage)]
fn PackingStatus<'a>(t: ShipmentsMsg, p: Pilot, viewer: &'a Viewer, id: &'a str, outcome: &'a Outcome) -> impl Patch {
    let (check_form, check_attempt) = refs();
    let account = viewer.actor.account_id.as_str();
    let page = url::Packing { id, place: Default::default() }.href();
    let again = match outcome {
        Outcome::Uncertain(attempt) => {
            url::Packing { id, place: crate::packing::Place { check: Some(attempt.clone()), ..Default::default() } }.href()
        }
        _ => String::new(),
    };
    let check = handlers::Check { form: check_form, attempt: check_attempt };
    html! {
        <div
            id={PackingStatusId}
            class={Status}
            on:connect={handlers::restore(check, account, id, outcome.settles(), outcome.unsettled())}
        >
            match outcome {
                Outcome::Refused { message, .. } => {
                    <div class={Callout::DANGER} role="alert" tabindex="-1" autofocus>
                        <p class={Strong}>{t.packing_error()}</p>
                        <p class={Muted}>{if message.is_empty() { p.packing_not_applied() } else { message.as_str() }}</p>
                    </div>
                }
                Outcome::Uncertain(attempt) => {
                    <div class={Callout::WARNING} role="alert" tabindex="-1" autofocus>
                        <p class={Strong}>{p.packing_unconfirmed_title()}</p>
                        <p class={Muted}>{p.packing_unconfirmed()}</p>
                        <p class={Actions}>
                            <a class={outline()} href={&again}>{p.packing_check()}</a>
                            <button
                                type="button"
                                class={outline()}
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
                <input type="hidden" ref={check_attempt} name="check" value="">
            </form>
        </div>
    }
}

/// A write's form: the attempt (`SubmitKey`) the script remembers before it is sent, off while a
/// write is uncertain. A `data-patch` form: with the script the answer replaces what it changed.
#[component(css = PackingPage)]
pub(super) fn WriteForm<'a, A: AttrValue, C: Render>(
    p: Pilot,
    viewer: &'a Viewer,
    id: &'a str,
    action: A,
    attempt: FieldName<SubmitKey>,
    enabled: bool,
    children: C,
) -> impl Render {
    let unavailable = refs();
    let account = viewer.actor.account_id.as_str();
    html! {
        <form
            class={Write}
            method="post"
            action={action}
            data-patch
            on:submit={handlers::remember(event, account, id, unavailable)}
        >
            {SubmitKey::field(attempt)}
            <p ref={unavailable} class={Unavailable} role="alert" tabindex="-1" hidden>{p.packing_storage_unavailable()}</p>
            <fieldset class={Controls} disabled={!enabled}>{children}</fieldset>
        </form>
    }
}

/// "{checked} of {total} items packed", as a bar; once packed, all of them.
#[component(css = PackingPage)]
fn Progress<'a>(t: ShipmentsMsg, s: &'a ShipmentDetail) -> impl Patch {
    let at = stage(s);
    let (packed, all) = counted(s);
    let total = s.total_quantity;
    let checked = if at.packed { total } else { packed };
    let percent = if at.packed { 100 } else { (checked * 100 + total / 2).checked_div(total).unwrap_or(0) };
    let label = t.packing_progress(crate::text::shipments_msg::PackingProgress { checked, total }).to_string();
    html! {
        <div id={PackingProgressId} class={Progress}>
            if at.packing || at.packed {
                <div class={ProgressHead}>
                    <span id="packing-progress-label">{&label}</span>
                    <span class={Strong}>{t.packing_progress_percent(percent)}</span>
                </div>
                <progress
                    class={KitProgress { size: ProgressSize::Md, tone: if all || at.packed { ProgressTone::Success } else { ProgressTone::Primary } }}
                    max="100"
                    value={percent}
                    aria-labelledby="packing-progress-label"
                ></progress>
            }
        </div>
    }
}

/// Scan or search: one more packed of the line it names.
#[component(css = PackingPage)]
fn Scan<'a>(t: ShipmentsMsg, p: Pilot, viewer: &'a Viewer, id: &'a str, screen: &'a PackingScreen, enabled: bool) -> impl Patch {
    let f = ScanInput::FIELDS;
    let action = url::PackingScan { id }.href();
    let title = |line: &str| {
        let line = screen.shipment.as_ref().and_then(|s| s.lines.iter().find(|l| l.line_id == line));
        line.map(ShipmentLine::name).unwrap_or_default()
    };
    let feedback = screen.scan.as_ref().map(|(scanned, line)| match scanned {
        Scanned::Matched => ("success", t.packing_scan_matched(title(line)).to_string()),
        Scanned::Complete => ("warning", t.packing_scan_already_complete(title(line)).to_string()),
        Scanned::Ambiguous => ("warning", t.packing_scan_ambiguous().to_owned()),
        Scanned::None => ("danger", t.packing_scan_no_match().to_owned()),
    });
    let receipt = screen.after_write.as_deref().unwrap_or("");
    html! {
        <div id={PackingScanId} class={Scan}>
            <WriteForm p={p} viewer={viewer} id={id} action={&action} attempt={f.attempt} enabled={enabled}>
                <input type="hidden" name={f.after_write} value={receipt}>
                <label class={Label} for="packing-scan-code">{t.packing_scan_label()}</label>
                <p class={Muted} id="packing-scan-note">{t.packing_scan_description()}</p>
                <div class={ScanRow}>
                    <span class={(SearchBox {}, ScanBox)}>
                        <SearchGlyph />
                        <input
                            id="packing-scan-code"
                            name={f.code}
                            type="search"
                            autocomplete="off"
                            required
                            placeholder={t.packing_scan_placeholder()}
                            aria-describedby="packing-scan-note packing-scan-feedback"
                        >
                    </span>
                    <button type="submit" class={outline()}>{t.packing_scan_confirm()}</button>
                </div>
            </WriteForm>
            <p
                id="packing-scan-feedback"
                class={Feedback}
                data-tone={feedback.as_ref().map_or("", |(tone, _)| *tone)}
                role="status"
            >
                {feedback.as_ref().map_or("", |(_, text)| text.as_str())}
            </p>
        </div>
    }
}

/// A line (`PackingLine`): its title, options and count; while packing, a box that packs all of it
/// or none, and for more than one, a step down and up; its references.
#[component(css = PackingPage)]
fn LineItem<'a>(
    t: ShipmentsMsg,
    p: Pilot,
    viewer: &'a Viewer,
    id: &'a str,
    s: &'a ShipmentDetail,
    line: &'a ShipmentLine,
    screen: &'a PackingScreen,
) -> impl Patch {
    let at = stage(s);
    let packed = if at.packed { line.quantity } else { line.packed() };
    let checked = packed >= line.quantity;
    let state = screen.line.as_ref().filter(|(l, _)| *l == line.line_id).map(|(_, state)| state);
    let (state_name, state_text) = match state {
        Some(LineState::Failed(message)) => {
            ("error", if message.is_empty() { t.packing_line_save_failed().to_owned() } else { message.clone() })
        }
        Some(LineState::Matched) => ("matched", t.packing_line_matched().to_owned()),
        Some(LineState::Saved) => ("saved", t.packing_line_saved().to_owned()),
        None => ("idle", String::new()),
    };
    let summary = line.product_summary.as_deref().or(Some(t.packing_standard()));
    let name = line.name();
    let action = url::PackingLine { id, line: &line.line_id }.href();
    let f = LineInput::FIELDS;
    let enabled = at.packing && screen.writes();
    html! {
        <li id={PackingLineId(&line.line_id)} class={LineItem} data-state={state_name} data-checked={checked}>
            <WriteForm p={p} viewer={viewer} id={id} action={&action} attempt={f.attempt} enabled={enabled}>
                <button
                    type="submit"
                    class={Check}
                    name={f.quantity}
                    value={if checked { 0 } else { line.quantity }}
                    role="checkbox"
                    aria-checked={if checked { "true" } else { "false" }}
                    aria-label={t.packing_line_checked(crate::text::shipments_msg::PackingLineChecked { quantity: line.quantity, title: &name })}
                ></button>
                <div class={LineText}>
                    <p class={Strong}>{&line.item_title}</p>
                    if let Some(subtitle) = &line.item_subtitle {
                        <p class={Muted}>{subtitle}</p>
                    }
                    <PrintingLine printing={line.card_variant.as_deref()} said={line.item_subtitle.as_deref()} lead={false} />
                    <ul class={Chips}>
                        for option in options(summary) {
                            <li class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{option}</li>
                        }
                    </ul>
                </div>
                <div class={Count}>
                    <p class={Strong}>{format!("\u{d7}{}", line.quantity)}</p>
                    <p class={Muted}>
                        {t.packing_line_quantity_detail(crate::text::shipments_msg::PackingLineQuantityDetail { packed, total: line.quantity })}
                    </p>
                    if line.quantity > 1 {
                        <div class={Stepper}>
                            <button
                                type="submit"
                                class={Step}
                                name={f.quantity}
                                value={packed.saturating_sub(1)}
                                disabled={packed == 0}
                                aria-label={t.packing_line_quantity_decrease(&name)}
                            >
                                "\u{2212}"
                            </button>
                            <span class={StepValue} aria-hidden="true">{packed}</span>
                            <button
                                type="submit"
                                class={Step}
                                name={f.quantity}
                                value={packed + 1}
                                disabled={packed >= line.quantity}
                                aria-label={t.packing_line_quantity_increase(&name)}
                            >
                                "+"
                            </button>
                        </div>
                    }
                </div>
            </WriteForm>
            if !state_text.is_empty() {
                <p class={LineState} data-state={state_name} role={if state_name == "error" { "alert" } else { "status" }}>
                    {&state_text}
                </p>
            }
            <dl class={References}>
                <ReferenceRow
                    t={t}
                    p={p}
                    label={t.packing_line_reference_label()}
                    value={&line.line_id}
                    id={LineReferenceId(&line.line_id)}
                />
                <ReferenceRow
                    t={t}
                    p={p}
                    label={t.packing_order_line_reference_label()}
                    value={&line.order_line_id}
                    id={OrderLineReferenceId(&line.line_id)}
                />
                <ReferenceRow
                    t={t}
                    p={p}
                    label={t.packing_product_reference_label()}
                    value={&line.product_id}
                    id={ProductReferenceId(&line.line_id)}
                />
            </dl>
        </li>
    }
}

/// A reference: its label, its last eight characters (the whole in its title), and Copy
/// (corten-ui's, shown with the script), which copies the whole from a hidden element.
#[component(css = PackingPage)]
fn ReferenceRow<'a, I: Id + Copy>(t: ShipmentsMsg, p: Pilot, label: &'a str, value: &'a str, id: I) -> impl Render {
    html! {
        <div class={Reference}>
            <dt>{label}</dt>
            <dd>
                <span title={value}>{short_reference(value)}</span>
                <span id={id} hidden>{value}</span>
                <CopyButton text={id} label={t.packing_copy_reference()} copied={p.packing_copied()} class={Copy} />
            </dd>
        </div>
    }
}

/// The footer while packing: how many are packed, what Finish waits for, the
/// packing slip, the package count and Finish packing, off until every line is packed.
#[component(css = PackingPage)]
fn Footer<'a>(t: ShipmentsMsg, p: Pilot, viewer: &'a Viewer, id: &'a str, s: &'a ShipmentDetail, enabled: bool) -> impl Patch {
    let (packed, all) = counted(s);
    let f = PackInput::FIELDS;
    let action = url::Pack { id }.href();
    let slip = crate::packing_slips::href(&s.shipment_id);
    html! {
        <div id={PackingFooterId} class={Footer}>
            <div class={(StackStart { gap: Gap::App }, gap_1())}>
                <p class={Strong}>
                    {t.packing_progress(crate::text::shipments_msg::PackingProgress { checked: packed, total: s.total_quantity })}
                </p>
                // A phone's short bar still says why Finish is off.
                <p class={(Muted, all.then_some(Wider))} id="packing-finish-note">
                    {if all { t.packing_complete_ready() } else { t.packing_complete_disabled() }}
                </p>
            </div>
            <WriteForm p={p} viewer={viewer} id={id} action={&action} attempt={f.attempt} enabled={enabled}>
                <div class={FooterRow}>
                    <a
                        class={(outline(), Wider)}
                        href={&slip}
                        target="_blank"
                        rel="noopener"
                        aria-label={t.packing_print_packing_slip_new_tab()}
                    >
                        {t.packing_print_packing_slip()}
                    </a>
                    <label class={Field}>
                        <span class={Label}>{t.packing_package_count()}</span>
                        <input
                            class={Number}
                            type="number"
                            name={f.package_count}
                            required
                            min="1"
                            step="1"
                            inputmode="numeric"
                            value={s.package_count.unwrap_or(1)}
                        >
                    </label>
                    <button type="submit" class={primary()} disabled={!all} aria-describedby="packing-finish-note">
                        {t.packing_complete_packing()}
                    </button>
                </div>
            </WriteForm>
        </div>
    }
}

/// The shipment's details (the page's rail): its summary, where it goes, and the packing slip.
#[component(css = PackingPage)]
fn Details<'a>(t: ShipmentsMsg, p: Pilot, s: &'a ShipmentDetail) -> impl Render {
    let buyer = s.buyer_display_name.as_deref().unwrap_or(&s.buyer_account_id);
    let address = s.shipping_destination_snapshot.as_ref().map(address_lines).unwrap_or_default();
    let copied = address.join("\n");
    let slip = crate::packing_slips::href(&s.shipment_id);
    let (note, label) = refs();
    html! {
        <div class={Cards}>
            <div class={Card}>
                <h3 class={SubTitle {}}>{t.packing_fulfillment_summary()}</h3>
                <dl class={Facts}>
                    <div>
                        <dt>{t.packing_shipment_reference_label()}</dt>
                        <dd>{&s.display_reference}</dd>
                    </div>
                    <div>
                        <dt>{t.packing_status()}</dt>
                        <dd>
                            <span class={Badge { tone: status_tone(&s.status), emphasis: BadgeEmphasis::Soft }}>
                                {status_label(t, &s.status)}
                            </span>
                        </dd>
                    </div>
                    <div>
                        <dt>{t.packing_buyer()}</dt>
                        <dd>{buyer}</dd>
                    </div>
                    <div>
                        <dt>{t.packing_shipping_option()}</dt>
                        <dd>{speed(p, &s.shipping_option)}</dd>
                    </div>
                    <div>
                        <dt>{t.packing_items()}</dt>
                        <dd>{p.shipment_items(s.total_quantity)}</dd>
                    </div>
                </dl>
            </div>
            <div class={Card}>
                <h3 class={SubTitle {}}>{t.packing_ship_to()}</h3>
                <address class={Address}>
                    for line in &address {
                        <span>{line}</span>
                    }
                </address>
                <span id={ShipToId} hidden>{&copied}</span>
                <CopyButton text={ShipToId} label={t.packing_copy_address()} copied={p.packing_copied()} class={Copy} />
            </div>
            <div class={Card}>
                <a
                    class={outline()}
                    href={&slip}
                    target="_blank"
                    rel="noopener"
                    aria-label={t.packing_print_packing_slip_new_tab()}
                    on:click={handlers::slip(target, label, note, t.packing_print_packing_slip_again(), t.packing_print_packing_slip_again_new_tab(), t.packing_packing_slip_opened())}
                >
                    <span ref={label}>{t.packing_print_packing_slip()}</span>
                </a>
                <p ref={note} class={Muted}>{t.packing_packing_slip_ready()}</p>
            </div>
        </div>
    }
}

#[cfg(test)]
mod tests {
    use super::{BadgeTone, address_lines, status_tone};
    use crate::api::AddressSnapshot;

    #[test]
    fn an_address_reads_a_line_each_without_empty_ones() {
        let address = AddressSnapshot {
            name: Some("Ash Ketchum".into()),
            company: Some(" ".into()),
            line1: Some("1 Route Rd".into()),
            city: Some("Pallet".into()),
            state: Some("KS".into()),
            postal_code: Some("66002".into()),
            country: Some("US".into()),
            ..AddressSnapshot::default()
        };
        assert_eq!(address_lines(&address), ["Ash Ketchum", "1 Route Rd", "Pallet, KS 66002", "US"]);
        assert!(address_lines(&AddressSnapshot::default()).is_empty(), "the API's empty snapshot");
    }

    #[test]
    fn a_status_reads_as_marketplace_tones_it() {
        assert_eq!(status_tone("packing"), BadgeTone::Primary);
        assert_eq!(status_tone("cancelled"), BadgeTone::Destructive);
        assert_eq!(status_tone("awaiting-package"), BadgeTone::Neutral);
    }
}
