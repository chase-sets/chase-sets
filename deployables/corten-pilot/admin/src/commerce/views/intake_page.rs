//! Return Intake's station (`FacilityIntakePage`). Top to bottom: the header with the connection
//! status, the banners, the facility form (before a facility is open), the scan, six figures (one
//! column on a phone, two from 40rem, three from 64rem), then the scanned package beside its form
//! (stacked on a phone) or the unidentified-package form, the queue and the unidentified packages,
//! each table's rows a block of labelled lines on a phone. Every form is a plain post or get; the script only
//! says when the station is offline (and disables its submits, as admin-web does) and prints.
use corten::{
    form::DrawZone,
    i18n::{DateStyle, TimeStyle, parse_timestamp},
    prelude::*,
};
use platform::callout::Callout;
use platform::{
    buttons::{outline, primary},
    heading::{Eyebrow, HeadRow, HeadStack, PageTitle, PartTitle},
    search::{SearchBox, SearchGlyph},
    ui::{
        badge::BadgeTone,
        stats::{Stat, StatTone, Stats as KitStats, StatsSurface},
        table::{CellLabel, Table as KitTable, TableLayout},
        visually_hidden::VisuallyHidden,
    },
};

use crate::{
    commerce::intake::{IntakeForm, Shipment, StationScreen, duration, url},
    text::{Com, Pilot},
    views::toned,
};

/// A time as the queue shows it, else the API's text, else `missing`.
fn when(t: Com, at: Option<&str>, missing: &str) -> String {
    match at {
        Some(at) => parse_timestamp(at)
            .map_or_else(|| at.to_owned(), |when| t.date_time(when, DateStyle::Medium, TimeStyle::Short).to_string()),
        None => missing.to_owned(),
    }
}

/// One choice of a select: its value and its words.
type Choice = (&'static str, &'static str);

fn discrepancies(t: Com) -> [Choice; 7] {
    [
        ("expected", t.ri_discrepancy_expected()),
        ("missing", t.ri_discrepancy_missing()),
        ("extra", t.ri_discrepancy_extra()),
        ("substituted", t.ri_discrepancy_substituted()),
        ("damaged", t.ri_discrepancy_damaged()),
        ("empty-package", t.ri_discrepancy_empty_package()),
        ("unreadable", t.ri_discrepancy_unreadable()),
    ]
}

fn package_conditions(t: Com) -> [Choice; 5] {
    [
        ("intact", t.ri_condition_intact()),
        ("damaged", t.ri_condition_damaged()),
        ("opened", t.ri_condition_opened()),
        ("empty", t.ri_condition_empty()),
        ("unreadable", t.ri_condition_unreadable()),
    ]
}

fn seal_conditions(t: Com) -> [Choice; 5] {
    [
        ("intact", t.ri_condition_intact()),
        ("broken", t.ri_condition_broken()),
        ("missing", t.ri_condition_missing()),
        ("not-applicable", t.ri_condition_not_applicable()),
        ("unreadable", t.ri_condition_unreadable()),
    ]
}

fn dispositions(t: Com) -> [Choice; 3] {
    [
        ("completed", t.ri_disposition_complete()),
        ("quarantine", t.ri_disposition_quarantine()),
        ("manual-review", t.ri_disposition_manual_review()),
    ]
}

#[component(css = IntakePage)]
fn Select<'a>(label: &'a str, name: corten::FieldName<String>, choices: &'a [Choice], chosen: &'a str) -> impl Render {
    html! {
        <label class={Field}>
            <span>{label}</span>
            <select name={name} required>
                for (value, words) in choices {
                    <option value={*value} selected={*value == chosen}>{*words}</option>
                }
            </select>
        </label>
    }
}

/// The receipt fields both custody forms share: station, time (in `zone`, named under it, which
/// the form sends back), conditions, weight, custody ID.
#[component(css = IntakePage)]
fn Receipt<'a>(t: Com, p: Pilot, zone: &'a DrawZone, form: &'a IntakeForm) -> impl Render {
    let f = IntakeForm::FIELDS;
    html! {
        <label class={Field}>
            <span>{t.ri_facility_station()}</span>
            <input type="text" name={f.station_id} value={&form.station_id} required autocomplete="off">
        </label>
        {zone.field(f.zone)}
        <label class={Field}>
            <span>{t.ri_receipt_timestamp()}</span>
            <small class={Muted}>{p.intake_received_hint()}</small>
            <input type="datetime-local" name={f.received_at} value={&form.received_at} required>
            <small>{zone.name()}</small>
        </label>
        <Select
            label={t.ri_package_condition()}
            name={f.package_condition}
            choices={&package_conditions(t)}
            chosen={&form.package_condition}
        />
        <Select
            label={t.ri_seal_condition()}
            name={f.seal_condition}
            choices={&seal_conditions(t)}
            chosen={&form.seal_condition}
        />
        <label class={Field}>
            <span>{t.ri_measured_weight()}</span>
            <input
                type="number"
                name={f.measured_weight_ounces}
                value={&form.measured_weight_ounces}
                min="0.1"
                step="0.1"
                inputmode="decimal"
            >
        </label>
        <label class={Field}>
            <span>{t.ri_internal_custody_identifier()}</span>
            <input type="text" name={f.custody_identifier} value={&form.custody_identifier} required autocomplete="off">
        </label>
    }
}

/// The photo field; `again` when the form was refused, since its photos are gone.
#[component(css = IntakePage)]
fn Photos<'a>(p: Pilot, label: &'a str, description: &'a str, again: bool) -> impl Render {
    let f = IntakeForm::FIELDS;
    html! {
        <label class={Field}>
            <span>{label}</span>
            <small class={Muted}>{description}</small>
            if again {
                <small>{p.intake_photos_again()}</small>
            }
            <input type="file" name={f.evidence} accept="image/jpeg,image/png,image/webp" capture="environment" multiple required>
        </label>
    }
}

/// The scanned package's facts.
#[component(css = IntakePage)]
fn Summary<'a>(t: Com, shipment: &'a Shipment) -> impl Render {
    let intake = shipment.intake();
    let items = shipment.items();
    let package = shipment.package();
    html! {
        <dl class={Facts}>
            <div>
                <dt>{t.ri_return_shipment()}</dt>
                <dd>{&shipment.return_shipment_id}</dd>
            </div>
            <div>
                <dt>{t.ri_tracking()}</dt>
                <dd>{shipment.tracking_identifier.as_deref().unwrap_or(t.ri_not_available())}</dd>
            </div>
            <div>
                <dt>{t.ri_order()}</dt>
                <dd>{&shipment.order_id}</dd>
            </div>
            <div>
                <dt>{t.ri_expected_items()}</dt>
                <dd>{items.as_deref().unwrap_or(t.ri_no_item_summary())}</dd>
            </div>
            <div>
                <dt>{t.ri_package()}</dt>
                <dd>{package.as_deref().unwrap_or(t.ri_no_package_measurements())}</dd>
            </div>
            <div>
                <dt>{t.ri_safe_handling()}</dt>
                <dd>{shipment.handling().unwrap_or(t.ri_safe_handling_fallback())}</dd>
            </div>
            <div>
                <dt>{t.ri_carrier_delivered()}</dt>
                <dd>{when(t, shipment.delivered_at.as_deref(), t.ri_not_recorded())}</dd>
            </div>
            <div>
                <dt>{t.ri_facility_intake()}</dt>
                <dd>{when(t, shipment.received_at.as_deref(), t.ri_not_completed())}</dd>
            </div>
            if let Some(intake) = &intake {
                <div>
                    <dt>{t.ri_disposition()}</dt>
                    <dd>{&intake.disposition}</dd>
                </div>
                <div>
                    <dt>{t.ri_custody_identifier()}</dt>
                    <dd>{intake.custody_identifier.as_deref().unwrap_or(t.ri_not_assigned())}</dd>
                </div>
            }
        </dl>
    }
}

#[component(css, js)]
pub fn IntakePage<'a>(t: Com, p: Pilot, zone: &'a DrawZone, screen: &'a StationScreen, typed: &'a IntakeForm) -> impl Render {
    let f = IntakeForm::FIELDS;
    let open = !screen.facility_id.is_empty();
    // The page starts at what was refused, or ready for the next scan.
    let refused = screen.error.is_some();
    let here = url::Intake {
        station: url::Station {
            facility_id: open.then(|| screen.facility_id.clone()),
            identifier: (!screen.identifier.is_empty()).then(|| screen.identifier.clone()),
            ..url::Station::default()
        },
    };
    let station = url::Intake {
        station: url::Station { facility_id: open.then(|| screen.facility_id.clone()), ..url::Station::default() },
    };
    let status = match screen.result.as_deref() {
        Some("duplicate") => Some(t.ri_status_duplicate()),
        Some("completed") => Some(t.ri_status_completed()),
        Some("unidentified") => Some(t.ri_status_unidentified()),
        Some("reconciled") => Some(t.ri_status_reconciled()),
        Some("corrected") => Some(t.ri_status_corrected()),
        _ => None,
    };
    let intake = screen.resolved.as_ref().and_then(Shipment::intake);
    let review = intake.as_ref().is_some_and(|i| i.disposition == "quarantine" || i.disposition == "manual-review");
    let version = screen.expected_version.map(|v| v.to_string()).unwrap_or_default();
    // Each form is drawn as it was refused, or new. A package received meanwhile takes a correction,
    // which is another form than the one that was typed.
    let scanned = screen.resolved.as_ref().map(|shipment| shipment.return_shipment_id.as_str());
    let kept = |intent: &str| {
        let same = typed.intent == intent && (intent == "unidentified" || scanned == Some(typed.return_shipment_id.trim()));
        same.then(|| typed.clone())
    };
    let (completing, recording) = (kept("complete"), kept("unidentified"));
    let (complete_again, record_again) = (completing.is_some(), recording.is_some());
    let complete = completing.unwrap_or_else(|| IntakeForm {
        quantity: "1".to_owned(),
        owner: t.ri_eyebrow().to_owned(),
        next_action: t.ri_complete_custody_handoff().to_owned(),
        ..IntakeForm::default()
    });
    let record = recording.unwrap_or_else(|| IntakeForm {
        owner: t.ri_eyebrow().to_owned(),
        next_action: t.ri_hold_for_review().to_owned(),
        ..IntakeForm::default()
    });
    let correct = kept("correct").unwrap_or_default();
    let reconcile = |package: &str| {
        let same = typed.intent == "reconcile" && typed.unidentified_package_id.trim() == package;
        if same { (typed.return_shipment_id.as_str(), typed.reason.as_str()) } else { ("", "") }
    };
    html! {
        <div class={Station} on:connect={js::watch(target, signal)}>
            <header class={HeadRow {}}>
                <div class={HeadStack {}}>
                    <p class={Eyebrow {}}>{t.ri_eyebrow()}</p>
                    <h1 class={PageTitle {}}>{t.ri_title()}</h1>
                    <p class={Muted}>{t.ri_description()}</p>
                </div>
                <div class={Connection} role="status" aria-live="polite">
                    <span class={(toned(BadgeTone::Success), Online)}>{t.ri_online()}</span>
                    <span class={(toned(BadgeTone::Destructive), Offline)}>{t.ri_offline()}</span>
                    <p class={(Muted, OfflineNote)}>{t.ri_offline_description()}</p>
                </div>
            </header>
            if let Some(error) = &screen.error {
                <div class={Callout::DANGER} role="alert" tabindex="-1" autofocus>
                    <p class={Strong}>{t.ri_not_saved()}</p>
                    <p>{error}</p>
                    <a class={outline()} href={&here}>{t.ri_reload_current_state()}</a>
                </div>
            }
            if let Some(status) = status {
                <p class={Callout::SUCCESS} role="status">{status}</p>
            }
            if screen.catching_up {
                <p class={Callout::INFO} role="status">{crate::views::saved_unseen(p)}</p>
            }
            if !open {
                <section class={Card}>
                    <h2 class={PartTitle {}}>{t.ri_choose_facility()}</h2>
                    <p class={Muted}>{t.ri_choose_facility_description()}</p>
                    <form class={Inline} method="get" action={url::Intake::default()}>
                        <label class={Field}>
                            <span>{t.ri_facility_identifier()}</span>
                            <input type="text" name="facilityId" required autofocus={!refused} autocomplete="off">
                        </label>
                        <button type="submit" class={primary()}>{t.ri_open_facility_station()}</button>
                    </form>
                </section>
            }
            <form class={(Card, Inline)} method="get" action={url::Intake::default()}>
                <input type="hidden" name="facilityId" value={&screen.facility_id}>
                <label class={Field}>
                    <span>{t.ri_scan_label()}</span>
                    <small class={Muted}>{t.ri_scan_description()}</small>
                    <span class={SearchBox {}}>
                        <SearchGlyph />
                        <input
                            type="search"
                            name="identifier"
                            value={&screen.identifier}
                            placeholder={t.ri_scan_placeholder()}
                            autocomplete="off"
                            spellcheck="false"
                            required
                            autofocus={open && !refused}
                            disabled={!open}
                        >
                    </span>
                </label>
                <button type="submit" class={if screen.resolved.is_none() { primary() } else { outline() }} disabled={!open}>
                    {t.ri_resolve_package()}
                </button>
            </form>
            <dl class={KitStats { surface: StatsSurface::Cards }}>
                <Stat
                    label={t.ri_metric_delivered_not_intaken()}
                    value={screen.metrics.delivered_not_intaken_count}
                    note=""
                    tone={StatTone::Neutral}
                />
                <Stat
                    label={t.ri_metric_oldest_waiting()}
                    value={duration(screen.metrics.oldest_delivered_not_intaken_age_seconds)}
                    note=""
                    tone={StatTone::Neutral}
                />
                <Stat
                    label={t.ri_metric_discrepancy_rate()}
                    value={format!("{}%", (screen.metrics.discrepancy_rate * 100.0).round())}
                    note=""
                    tone={StatTone::Neutral}
                />
                <Stat
                    label={t.ri_metric_unidentified()}
                    value={screen.metrics.unidentified_package_count}
                    note=""
                    tone={StatTone::Neutral}
                />
                <Stat
                    label={t.ri_metric_duplicate_scans()}
                    value={screen.metrics.duplicate_scan_count}
                    note=""
                    tone={StatTone::Neutral}
                />
                <Stat
                    label={t.ri_metric_average_latency()}
                    value={duration(screen.metrics.average_intake_latency_seconds)}
                    note=""
                    tone={StatTone::Neutral}
                />
            </dl>
            if let Some(shipment) = &screen.resolved {
                <div class={Workstation}>
                    <section class={Card}>
                        <h2 class={PartTitle {}}>{t.ri_expected_package()}</h2>
                        <p class={Muted}>{t.ri_expected_package_description()}</p>
                        <Summary t={t} shipment={shipment} />
                        if intake.is_some() {
                            <button
                                type="button"
                                class={outline()}
                                hidden
                                on:connect={js::reveal(target)}
                                on:click={js::print()}
                            >
                                {t.ri_print_custody_identifier()}
                            </button>
                        }
                    </section>
                    if let Some(intake) = &intake {
                        <section class={Card}>
                            <h2 class={PartTitle {}}>{t.ri_existing_result()}</h2>
                            <p class={Muted}>{t.ri_existing_result_description()}</p>
                            if review {
                                <span class={toned(BadgeTone::Warning)}>{t.ri_exception_routed()}</span>
                                <div class={Callout::WARNING} role="status">
                                    <p class={Strong}>{t.ri_routed_to(&intake.disposition)}</p>
                                    <p>{t.ri_duplicate_description()}</p>
                                </div>
                            } else {
                                <span class={toned(BadgeTone::Success)}>{t.ri_complete()}</span>
                                <div class={Callout::INFO} role="status">
                                    <p class={Strong}>{t.ri_double_scan_prevention()}</p>
                                    <p>{t.ri_duplicate_description()}</p>
                                </div>
                            }
                            <form class={Form} method="post" action={&here} enctype="multipart/form-data">
                                <input type="hidden" name={f.intent} value="correct">
                                <input type="hidden" name={f.facility_id} value={&screen.facility_id}>
                                <input type="hidden" name={f.return_shipment_id} value={&shipment.return_shipment_id}>
                                <input type="hidden" name={f.expected_version} value={&version}>
                                <label class={Field}>
                                    <span>{t.ri_correction_reason()}</span>
                                    <textarea name={f.reason} rows="3" required>{&correct.reason}</textarea>
                                </label>
                                <label class={Field}>
                                    <span>{t.ri_corrected_owner()}</span>
                                    <input type="text" name={f.owner} value={&correct.owner}>
                                </label>
                                <label class={Field}>
                                    <span>{t.ri_corrected_next_action()}</span>
                                    <input type="text" name={f.next_action} value={&correct.next_action}>
                                </label>
                                <label class={Field}>
                                    <span>{t.ri_corrected_custody_identifier()}</span>
                                    <input
                                        type="text"
                                        name={f.custody_identifier}
                                        value={&correct.custody_identifier}
                                        autocomplete="off"
                                    >
                                </label>
                                <button type="submit" class={primary()}>{t.ri_record_correction()}</button>
                            </form>
                        </section>
                    } else {
                        <section class={Card}>
                            <h2 class={PartTitle {}}>{t.ri_record_custody()}</h2>
                            <p class={Muted}>{t.ri_record_custody_description()}</p>
                            <form
                                class={Form}
                                method="post"
                                action={&here}
                                enctype="multipart/form-data"
                                aria-describedby="intake-help"
                            >
                                <input type="hidden" name={f.intent} value="complete">
                                <input type="hidden" name={f.return_shipment_id} value={&shipment.return_shipment_id}>
                                <input type="hidden" name={f.facility_id} value={&screen.facility_id}>
                                <input type="hidden" name={f.expected_version} value={&version}>
                                <input type="hidden" name={f.idempotency_key} value={&screen.form_token}>
                                <div class={Grid}>
                                    <Receipt t={t} p={p} zone={zone} form={&complete} />
                                </div>
                                <Photos
                                    p={p}
                                    label={t.ri_custody_evidence()}
                                    description={t.ri_evidence_description()}
                                    again={complete_again}
                                />
                                <div class={Grid}>
                                    <Select
                                        label={t.ri_observed_state()}
                                        name={f.discrepancy_type}
                                        choices={&discrepancies(t)}
                                        chosen={&complete.discrepancy_type}
                                    />
                                    <Select
                                        label={t.ri_disposition()}
                                        name={f.disposition}
                                        choices={&dispositions(t)}
                                        chosen={&complete.disposition}
                                    />
                                    <label class={Field}>
                                        <span>{t.ri_expected_item_reference()}</span>
                                        <input
                                            type="text"
                                            name={f.expected_item_reference}
                                            value={&complete.expected_item_reference}
                                        >
                                    </label>
                                    <label class={Field}>
                                        <span>{t.ri_observed_item_reference()}</span>
                                        <input
                                            type="text"
                                            name={f.observed_item_reference}
                                            value={&complete.observed_item_reference}
                                        >
                                    </label>
                                    <label class={Field}>
                                        <span>{t.ri_quantity()}</span>
                                        <input
                                            type="number"
                                            name={f.quantity}
                                            min="1"
                                            step="1"
                                            value={&complete.quantity}
                                            inputmode="numeric"
                                            required
                                        >
                                    </label>
                                    <label class={Field}>
                                        <span>{t.ri_owner()}</span>
                                        <input type="text" name={f.owner} value={&complete.owner} required>
                                    </label>
                                </div>
                                <label class={Field}>
                                    <span>{t.ri_next_action()}</span>
                                    <input type="text" name={f.next_action} value={&complete.next_action} required>
                                </label>
                                <label class={Field}>
                                    <span>{t.ri_condition_notes()}</span>
                                    <textarea name={f.notes} rows="3">{&complete.notes}</textarea>
                                </label>
                                <p id="intake-help" role="note" class={Muted}>{t.ri_physical_truth_reminder()}</p>
                                <button type="submit" class={primary()}>{t.ri_complete_facility_intake()}</button>
                            </form>
                        </section>
                    }
                </div>
            } else if open {
                <section class={Card}>
                    <h2 class={PartTitle {}}>{t.ri_unidentified_exception()}</h2>
                    <p class={Muted}>{t.ri_unidentified_exception_description()}</p>
                    <form class={Form} method="post" action={&here} enctype="multipart/form-data">
                        <input type="hidden" name={f.intent} value="unidentified">
                        <input type="hidden" name={f.facility_id} value={&screen.facility_id}>
                        <input type="hidden" name={f.idempotency_key} value={&screen.form_token}>
                        <div class={Grid}>
                            <Receipt t={t} p={p} zone={zone} form={&record} />
                            <label class={Field}>
                                <span>{t.ri_exception_owner()}</span>
                                <input type="text" name={f.owner} value={&record.owner} required>
                            </label>
                        </div>
                        <Photos
                            p={p}
                            label={t.ri_package_evidence()}
                            description={t.ri_package_evidence_description()}
                            again={record_again}
                        />
                        <label class={Field}>
                            <span>{t.ri_identification_notes()}</span>
                            <textarea name={f.notes} rows="3">{&record.notes}</textarea>
                        </label>
                        <label class={Field}>
                            <span>{t.ri_next_action()}</span>
                            <input type="text" name={f.next_action} value={&record.next_action} required>
                        </label>
                        <button type="submit" class={outline()}>{t.ri_record_unidentified()}</button>
                    </form>
                </section>
            }
            <section class={Card}>
                <h2 class={PartTitle {}}>{t.ri_queue()}</h2>
                <p class={Muted}>{t.ri_queue_description()}</p>
                <div class={crate::views::TableSheet::PLAIN}>
                    <KitTable layout={TableLayout::Stack}>
                        <table class={Table}>
                            <caption class={VisuallyHidden {}}>{t.ri_queue_caption()}</caption>
                            <thead>
                                <tr>
                                    <th scope="col">{t.ri_return_shipment()}</th>
                                    <th scope="col">{t.ri_tracking()}</th>
                                    <th scope="col">{t.ri_status()}</th>
                                    <th scope="col">{t.ri_delivered()}</th>
                                    <th scope="col">{t.ri_received()}</th>
                                </tr>
                            </thead>
                            <tbody>
                                for item in &screen.queue {
                                    <tr>
                                        <td class={Words}>
                                            <CellLabel>{t.ri_return_shipment()}</CellLabel>
                                            {&item.return_shipment_id}
                                        </td>
                                        <td class={Words}>
                                            <CellLabel>{t.ri_tracking()}</CellLabel>
                                            {item.tracking_identifier.as_deref().unwrap_or("\u{2014}")}
                                        </td>
                                        <td>
                                            <CellLabel>{t.ri_status()}</CellLabel>
                                            {&item.status}
                                        </td>
                                        <td>
                                            <CellLabel>{t.ri_delivered()}</CellLabel>
                                            {when(t, item.delivered_at.as_deref(), "\u{2014}")}
                                        </td>
                                        <td>
                                            <CellLabel>{t.ri_received()}</CellLabel>
                                            {when(t, item.received_at.as_deref(), "\u{2014}")}
                                        </td>
                                    </tr>
                                }
                            </tbody>
                        </table>
                    </KitTable>
                </div>
            </section>
            <section class={Card}>
                <h2 class={PartTitle {}}>{t.ri_unidentified_packages()}</h2>
                <p class={Muted}>{t.ri_unidentified_description()}</p>
                <div class={crate::views::TableSheet::PLAIN}>
                    <KitTable layout={TableLayout::Stack}>
                        <table class={Table}>
                            <caption class={VisuallyHidden {}}>{t.ri_unidentified_caption()}</caption>
                            <thead>
                                <tr>
                                    <th scope="col">{t.ri_custody_identifier()}</th>
                                    <th scope="col">{t.ri_received()}</th>
                                    <th scope="col">{t.ri_condition()}</th>
                                    <th scope="col">{t.ri_reconciled_return_shipment()}</th>
                                    <th scope="col">{t.ri_reconcile()}</th>
                                </tr>
                            </thead>
                            <tbody>
                                for item in &screen.unidentified {
                                    let (return_shipment, reason) = reconcile(&item.unidentified_package_id);
                                    <tr>
                                        <td class={Words}>
                                            <CellLabel>{t.ri_custody_identifier()}</CellLabel>
                                            {&item.custody_identifier}
                                        </td>
                                        <td>
                                            <CellLabel>{t.ri_received()}</CellLabel>
                                            {when(t, Some(&item.received_at), "\u{2014}")}
                                        </td>
                                        <td>
                                            <CellLabel>{t.ri_condition()}</CellLabel>
                                            {&item.package_condition}
                                        </td>
                                        <td class={Words}>
                                            <CellLabel>{t.ri_reconciled_return_shipment()}</CellLabel>
                                            {item.return_shipment_id.as_deref().unwrap_or(t.ri_awaiting_reconciliation())}
                                        </td>
                                        <td>
                                            <CellLabel>{t.ri_reconcile()}</CellLabel>
                                            if item.return_shipment_id.is_some() {
                                                {t.ri_complete()}
                                            } else {
                                                <form class={Form} method="post" action={&station} enctype="multipart/form-data">
                                                    <input type="hidden" name={f.intent} value="reconcile">
                                                    <input type="hidden" name={f.facility_id} value={&screen.facility_id}>
                                                    <input
                                                        type="hidden"
                                                        name={f.unidentified_package_id}
                                                        value={&item.unidentified_package_id}
                                                    >
                                                    <label class={Field}>
                                                        <span>{t.ri_return_shipment()}</span>
                                                        <input
                                                            type="text"
                                                            name={f.return_shipment_id}
                                                            value={return_shipment}
                                                            required
                                                            autocomplete="off"
                                                        >
                                                    </label>
                                                    <label class={Field}>
                                                        <span>{t.ri_reason()}</span>
                                                        <input type="text" name={f.reason} value={reason} required>
                                                    </label>
                                                    <button type="submit" class={outline()}>{t.ri_reconcile()}</button>
                                                </form>
                                            }
                                        </td>
                                    </tr>
                                }
                            </tbody>
                        </table>
                    </KitTable>
                </div>
            </section>
        </div>
    }
}
