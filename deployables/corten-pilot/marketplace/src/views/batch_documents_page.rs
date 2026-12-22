//! A label batch's labels and packing slips. First what is ready (`All 42 labels are ready` or
//! `40 of 42 labels are ready`), then one Print button per label size and provider mode that opens every bought
//! label of that group as one PDF in package order (`Print 40 4x6 test labels`), one per hundred packages
//! in a larger batch (`Print 100 7x3 test labels, packages 101 to 200`), with each package's
//! own label folded under it, then the slip size and Print, then one slip per package: its number,
//! where it goes and where from, and every order it holds with that order's lines and no prices.
//! A shipped package says how marking its orders shipped on their channel went, and what is left for
//! the seller to do; the folded list opens when something is.
//! A test label never counts as ready: it says `Test label, not valid for shipping` beside its
//! link and on its slip.
//!
//! On screen each slip is a sheet the shape of its paper; on a phone the sheets fill the width.
//! Printed, only the slips are left, each a page of its own size (`@page batch-documents-page-letter`
//! or `@page batch-documents-page-thermal`).
use corten::prelude::*;
use corten_ui::PrintButton;
use platform::ui::button::{Button, ButtonSize, ButtonVariant};

use super::channels_page::provider_word;
use crate::{
    app::url,
    batch_documents::{ChannelState, Documents, Sheet, Slip, SlipOrder, SlipOrderChannel},
    packing_slips::Format,
    text::{ChannelsMsg, Pilot, pilot},
};

#[derive(Fields)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct DocumentsFields {
    batch: String,
    format: String,
}

fn package_title(t: Pilot, number: u64, total: u64) -> String {
    t.postage_docs_package(pilot::PostageDocsPackage { number, total }).to_string()
}

/// The package's orders: `Order 1234`, or `Orders 1234, 1240` for a combined package.
fn orders(t: Pilot, orders: &[SlipOrder]) -> String {
    match orders {
        [one] => t.postage_order(&one.external_order_reference).to_string(),
        many => t
            .postage_orders(&many.iter().map(|order| order.external_order_reference.as_str()).collect::<Vec<_>>().join(", "))
            .to_string(),
    }
}

fn known_sheet_mode(mode: &Option<String>) -> Option<&str> {
    mode.as_deref().filter(|mode| matches!(*mode, "test" | "production"))
}

/// One sheet's Print button: what it prints and, when the batch prints in parts of a hundred
/// packages, which packages. Its `part` is sent only past the first, as the API reads no part as 1.
struct SheetLink<'a> {
    sheet: &'a Sheet,
    mode: Option<&'a str>,
    part: Option<String>,
    text: String,
}

fn sheet_links<'a>(t: Pilot, sheets: &'a [Sheet]) -> Vec<SheetLink<'a>> {
    let parts = sheets.iter().any(|sheet| sheet.part.is_some_and(|part| part > 1));
    sheets
        .iter()
        .map(|sheet| {
            let mode = known_sheet_mode(&sheet.mode);
            let size = sheet.size.as_str();
            let count = sheet.count;
            let text = match mode {
                Some("test") => t.postage_docs_sheet_test(pilot::PostageDocsSheetTest { count, size }).to_string(),
                Some(_) => t.postage_docs_sheet_production(pilot::PostageDocsSheetProduction { count, size }).to_string(),
                None => t.postage_docs_sheet(pilot::PostageDocsSheet { count, size }).to_string(),
            };
            let text = match (parts, sheet.first_package, sheet.last_package) {
                (true, Some(first), Some(last)) => {
                    t.postage_docs_sheet_range(pilot::PostageDocsSheetRange { sheet: &text, first, last }).to_string()
                }
                _ => text,
            };
            SheetLink { sheet, mode, part: sheet.part.filter(|part| *part > 1).map(|part| part.to_string()), text }
        })
        .collect()
}

/// The page.
#[component(css)]
pub fn BatchDocumentsPage<'a>(t: Pilot, c: ChannelsMsg, documents: &'a Documents, format: Format) -> impl Render {
    let fields = DocumentsFields::FIELDS;
    let status = if documents.labels_ready {
        t.postage_docs_ready(documents.label_count).to_string()
    } else {
        t.postage_docs_missing(pilot::PostageDocsMissing { ready: documents.label_count, total: documents.package_count })
            .to_string()
    };
    let sheets = sheet_links(t, &documents.sheets);
    html! {
        <div class={Page}>
            <div class={Screen}>
                <a href={url::Postage{batch:Some(&documents.attempt)}}>{t.postage_docs_back()}</a>
                <h1 class={Title}>{t.postage_docs_title()}</h1>
                <p role="status">{status}</p>
                if documents.test_label_count > 0 {
                    <p class={Test}>{t.postage_docs_tests(documents.test_label_count)}</p>
                }
                if documents.to_mark_shipped_count > 0 {
                    <p class={Attention}>{t.postage_docs_to_mark(documents.to_mark_shipped_count)}</p>
                }
                if documents.omitted_count > 0 {
                    <p class={Muted}>{t.postage_docs_omitted(documents.omitted_count)}</p>
                }
                <section class={Panel}>
                    <h2>{t.postage_docs_labels()}</h2>
                    if !documents.sheets.is_empty() {
                        <div class={Actions}>
                            for link in &sheets {
                                if let Some(mode) = link.mode {
                                    <a
                                        class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}}
                                        href={url::PostageLabels{batch:Some(&documents.attempt),size:Some(&link.sheet.size),mode:Some(mode),part:link.part.as_deref()}}
                                        target="_blank"
                                        rel="noopener"
                                    >
                                        {&link.text}
                                    </a>
                                } else {
                                    <span>{&link.text}</span>
                                }
                            }
                        </div>
                    }
                    <details class={Each} open={documents.sheets.is_empty() || documents.to_mark_shipped_count > 0}>
                        <summary>{t.postage_docs_each_label()}</summary>
                        <ol class={Labels}>
                            for slip in &documents.packages {
                                <li>
                                    <span>
                                        {package_title(t, slip.number, documents.package_count)}": "{orders(t, &slip.orders)}
                                    </span>
                                    if let Some(href) = &slip.label_url {
                                        if slip.test_label { <strong class={Test}>{t.postage_docs_test_label()}</strong> }
                                        <a href={href} target="_blank" rel="noopener">{t.postage_open_label()}</a>
                                    } else {
                                        <span class={Muted}>{t.postage_docs_no_label()}</span>
                                    }
                                    if !slip.test_label {
                                        if let Some(package_id) = &slip.package_id {
                                            <div class={PackageActions}>
                                                if slip.shipped {
                                                    <ShippedPackage
                                                        t={t}
                                                        c={c}
                                                        batch={&documents.attempt}
                                                        package={package_id}
                                                        slip={slip}
                                                    />
                                                } else if slip.packing_state.as_deref() == Some("packed") {
                                                    <span class={Muted}>{t.postage_package_packed()}</span>
                                                    <form
                                                        method="post"
                                                        action={url::PostageDocumentAction { package: package_id, action: "dispatch" }}
                                                    >
                                                        <input type="hidden" name="batch" value={&documents.attempt}>
                                                        <input type="hidden" name="expectedVersion" value={slip.package_version}>
                                                        <input type="hidden" name="idempotencyKey" value={&documents.attempt}>
                                                        <button
                                                            class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}}
                                                            type="submit"
                                                        >
                                                            {t.postage_mark_shipped()}
                                                        </button>
                                                    </form>
                                                } else {
                                                    <form
                                                        method="post"
                                                        action={url::PostageDocumentAction { package: package_id, action: "pack" }}
                                                    >
                                                        <input type="hidden" name="batch" value={&documents.attempt}>
                                                        <input type="hidden" name="expectedVersion" value={slip.package_version}>
                                                        <input type="hidden" name="idempotencyKey" value={&documents.attempt}>
                                                        <button
                                                            class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}}
                                                            type="submit"
                                                        >
                                                            {t.postage_pack_package()}
                                                        </button>
                                                    </form>
                                                }
                                            </div>
                                        }
                                    }
                                </li>
                            }
                        </ol>
                    </details>
                </section>
                <section class={Panel}>
                    <h2>{t.postage_docs_slips()}</h2>
                    <div class={Actions}>
                        <form class={Chooser} method="get" action={url::PostageDocuments{batch:None,format:None}}>
                            <input type="hidden" name={fields.batch} value={&documents.attempt}>
                            <label class={Field}>
                                <span>{t.postage_docs_format()}</span>
                                <select name={fields.format}>
                                    <option value={Format::Letter.as_str()} selected={format == Format::Letter}>
                                        {t.postage_docs_letter()}
                                    </option>
                                    <option value={Format::Thermal.as_str()} selected={format == Format::Thermal}>
                                        {t.postage_docs_thermal()}
                                    </option>
                                </select>
                            </label>
                            <button class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}} type="submit">
                                {t.postage_docs_change_format()}
                            </button>
                        </form>
                        <PrintButton label={t.postage_docs_print()} class={Print} />
                    </div>
                </section>
            </div>
            <div class={Sheets} data-format={format.as_str()}>
                for slip in &documents.packages {
                    <PackageSlip t={t} slip={slip} total={documents.package_count} />
                }
            </div>
        </div>
    }
}

/// A shipped package: one line while its channel has it or is being told, and otherwise each order
/// that is left for the seller, with the tracking number to give the channel.
#[component(css = BatchDocumentsPage)]
fn ShippedPackage<'a>(t: Pilot, c: ChannelsMsg, batch: &'a str, package: &'a str, slip: &'a Slip) -> impl Render {
    let told: Vec<(&SlipOrder, &SlipOrderChannel)> =
        slip.orders.iter().filter_map(|order| Some((order, order.channel.as_ref()?))).collect();
    let left: Vec<_> = told.iter().filter(|(_, channel)| !channel.state.settled()).copied().collect();
    let several = slip.orders.len() > 1;
    html! {
        if left.is_empty() {
            <span class={Muted}>
                {match told.iter().find(|(_, channel)| channel.state == ChannelState::Sending).or(told.first()) {
                    None => t.postage_package_shipped().to_string(),
                    Some((_, channel)) => channel_note(t, c, channel),
                }}
            </span>
        } else {
            <div class={Left}>
                if let Some(number) = &slip.tracking_number { <p class={Muted}>{t.postage_tracking(number)}</p> }
                for (order, channel) in left {
                    <div>
                        if several { <strong>{t.postage_order(&order.external_order_reference)}</strong> }
                        <p>{channel_note(t, c, channel)}</p>
                        if channel.state.can_retry() {
                            <div class={PackageActions}>
                                if channel.state == ChannelState::Reconnect {
                                    <a href={url::Channels::default()}>{t.postage_channel_open()}</a>
                                }
                                <form method="post" action={url::PostageDocumentAction { package, action: "retry" }}>
                                    <input type="hidden" name="batch" value={batch}>
                                    <input type="hidden" name="record" value={&channel.record_id}>
                                    <input type="hidden" name="expectedVersion" value={slip.package_version}>
                                    <input type="hidden" name="idempotencyKey" value={uuid::Uuid::new_v4().to_string()}>
                                    <button class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}} type="submit">
                                        {t.postage_channel_retry()}
                                    </button>
                                </form>
                            </div>
                        }
                    </div>
                }
            </div>
        }
    }
}

fn channel_note(t: Pilot, c: ChannelsMsg, channel: &SlipOrderChannel) -> String {
    let name = provider_word(c, &channel.provider_key);
    match channel.state {
        ChannelState::Sending => t.postage_channel_sending(name).to_string(),
        ChannelState::Sent => t.postage_channel_sent(name).to_string(),
        ChannelState::Refused => t.postage_channel_refused(name).to_string(),
        ChannelState::Reconnect => t.postage_channel_reconnect(name).to_string(),
        ChannelState::Check => t.postage_channel_check(name).to_string(),
        ChannelState::Manual => t.postage_channel_manual(name).to_string(),
    }
}

/// One package's slip: every order it holds, each with its lines.
#[component(css = BatchDocumentsPage)]
fn PackageSlip<'a>(t: Pilot, slip: &'a Slip, total: u64) -> impl Render {
    html! {
        <article class={Sheet}>
            <header class={SheetHeader}>
                <h2 class={SheetTitle}>{t.postage_docs_packing_slip()}</h2>
                <div class={Reference}>{package_title(t, slip.number, total)}</div>
            </header>
            if slip.test_label { <p class={Test}>{t.postage_docs_test_label()}</p> }
            <section class={Addresses}>
                if let Some(to) = &slip.ship_to {
                    <div>
                        <h3 class={SectionTitle}>{t.postage_docs_ship_to()}</h3>
                        for line in to.lines() { <div class={Line}>{line}</div> }
                    </div>
                }
                if let Some(from) = &slip.ship_from {
                    <div>
                        <h3 class={SectionTitle}>{t.postage_docs_ship_from()}</h3>
                        for line in from.lines() { <div class={Line}>{line}</div> }
                    </div>
                }
            </section>
            for order in &slip.orders {
                <section>
                    <h3 class={SectionTitle}>{t.postage_order(&order.external_order_reference)}</h3>
                    <table class={Items}>
                        <thead>
                            <tr>
                                <th scope="col">{t.postage_docs_item()}</th>
                                <th scope="col" class={Qty}>{t.postage_docs_qty()}</th>
                            </tr>
                        </thead>
                        <tbody>
                            for line in &order.lines {
                                <tr>
                                    <td>{&line.item_title}</td>
                                    <td class={Qty}>{line.quantity}</td>
                                </tr>
                            }
                        </tbody>
                    </table>
                </section>
            }
            <footer><p class={Footer}>{t.postage_docs_no_prices()}</p></footer>
        </article>
    }
}
