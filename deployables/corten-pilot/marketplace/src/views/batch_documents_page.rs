//! A label batch's labels and packing slips. First what is ready (`All 42 labels are ready` or
//! `40 of 42 labels are ready`), then one Print button per label size and provider mode that opens every bought
//! label of that group as one PDF in package order (`Print 40 4x6 test labels`), one per hundred packages
//! in a larger batch (`Print 100 7x3 test labels, packages 101 to 200`), with each package's
//! own label folded under it, then the slip size and Print, then one slip per package: its number,
//! where it goes and where from, and every order it holds with that order's lines, each naming its
//! card's set, number, condition, printing and language as far as they are known, and no prices.
//! Above the slips' Print, the page says how many name no sender and why, with a link to the storage
//! locations for a seller who may open them. The slips themselves say nothing of it.
//! A shipped package says how marking its orders shipped on their channel went, and what is left for
//! the seller to do; the folded list opens when something is.
//! A test label never counts as ready: it says `Test label, not valid for shipping` beside its
//! link and on its slip.
//! A label the seller will not use can be given back from its place in that list, folded under
//! `Void label`; the package then says how that stands and where to buy a new one.
//! One more label for the same order is asked for there too, folded under `Buy another label`: the
//! seller says why, to replace this label or to send a second box, and is taken to its review, which
//! shows the price and is confirmed on its own. It says that the new label goes to the order's address.
//! An eBay order is not offered a second box, and the action says why where that choice would be.
//! A label that a newer one replaced, or that a purchase not yet settled is replacing, says so, links
//! to that purchase and is not offered to mark shipped. The slip of a label for a second box lists
//! no cards and says so.
//!
//! Last comes Mark as shipped, while a package with a real label is not: one button for all of them,
//! with the packages to choose from folded above it, all chosen. One package has its own button in
//! the folded list of labels. A package that could not be marked is named at the top with the
//! reason. Only someone who may manage shipments sees these.
//!
//! On screen each slip is a sheet the shape of its paper; on a phone the sheets fill the width.
//! Printed, only the slips are left, each a page of its own size (`@page batch-documents-page-letter`
//! or `@page batch-documents-page-thermal`).
use corten::prelude::*;
use corten_ui::PrintButton;
use platform::{
    buttons::{outline, primary},
    callout::Callout,
    heading::{BackLink, HeadStack, PageTitle, PartTitle},
};

use super::{Fold, channels_page::provider_word, pick_page::card_details};
use crate::{
    app::url,
    batch_documents::{
        ChannelState, Documents, FromMissing, LeftReason, Notice, Sheet, ShipInput, Slip, SlipLine, SlipOrder, SlipOrderChannel,
    },
    packing_slips::Format,
    postage::PostageInput,
    text::{ChannelsMsg, Pilot, pilot},
};

#[derive(Fields)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct DocumentsFields {
    batch: String,
    format: String,
}

/// The Mark as shipped panel, where the postage page sends a seller whose labels are all printed.
#[derive(Id)]
pub struct ShipPackagesId;

/// A package's place in the list of labels, where voiding its label returns the seller.
#[derive(Id)]
pub struct LabelRowId<'a>(pub &'a str);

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

/// A package as the lists name it: its number and its orders.
fn package_name(t: Pilot, slip: &Slip, total: u64) -> String {
    format!("{}: {}", package_title(t, slip.number, total), orders(t, &slip.orders))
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
pub fn BatchDocumentsPage<'a>(
    t: Pilot,
    c: ChannelsMsg,
    documents: &'a Documents,
    format: Format,
    can_ship: bool,
    can_locate: bool,
    notice: Option<&'a Notice>,
) -> impl Render {
    let fields = DocumentsFields::FIELDS;
    let status = if documents.labels_ready {
        t.postage_docs_ready(documents.label_count).to_string()
    } else {
        t.postage_docs_missing(pilot::PostageDocsMissing { ready: documents.label_count, total: documents.package_count })
            .to_string()
    };
    let sheets = sheet_links(t, &documents.sheets);
    let shipped = documents.packages.iter().filter(|slip| slip.shipped).count() as u64;
    let to_ship: Vec<(&str, &Slip)> = documents
        .packages
        .iter()
        .filter(|slip| can_ship && slip.can_ship)
        .filter_map(|slip| Some((slip.package_id.as_deref()?, slip)))
        .collect();
    let here = url::PostageDocuments { batch: Some(&documents.attempt), format: Some(format.as_str()) };
    let from_missing =
        |why: FromMissing| documents.packages.iter().filter(|slip| slip.ship_from_missing == Some(why)).count() as u64;
    let (from_unset, from_changed) = (from_missing(FromMissing::NotSet), from_missing(FromMissing::Changed));
    html! {
        <div class={Page}>
            <div class={Screen}>
                <header class={HeadStack {}}>
                    <BackLink href={&url::Postage{batch:Some(&documents.attempt)}.href()} label={t.postage_docs_back()} />
                    <h1 class={PageTitle {}}>{t.postage_docs_title()}</h1>
                </header>
                if let Some(notice) = notice { <ShipNotice t={t} documents={documents} notice={notice} /> }
                <p role="status">{status}</p>
                if shipped > 0 {
                    <p>{t.postage_docs_shipped(pilot::PostageDocsShipped{shipped,total:documents.package_count})}</p>
                }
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
                    <h2 class={PartTitle {}}>{t.postage_docs_labels()}</h2>
                    if !documents.sheets.is_empty() {
                        <div class={Actions}>
                            for link in &sheets {
                                if let Some(mode) = link.mode {
                                    <a
                                        class={primary()}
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
                    <Fold
                        title={t.postage_docs_each_label()}
                        note={None}
                        open={documents.sheets.is_empty()
                            || documents.to_mark_shipped_count > 0
                            || documents.packages.iter().any(|slip| slip.void_note.is_some() || slip.replaced || slip.replacing)}
                    >
                        <ol class={Labels}>
                            for slip in &documents.packages {
                                <li id={slip.label_id().map(LabelRowId)}>
                                    <span>{package_name(t, slip, documents.package_count)}</span>
                                    if let Some(reason) = &slip.another {
                                        <span class={Muted}>
                                            {if reason == "replacement" {
                                                t.postage_docs_another_is_replacement()
                                            } else {
                                                t.postage_docs_another_is_box()
                                            }}
                                        </span>
                                    }
                                    if slip.replaced || slip.replacing {
                                        <p class={Note}>
                                            {if slip.replaced {
                                                t.postage_docs_replaced()
                                            } else if slip.replacement_unstarted {
                                                t.postage_docs_replacement_unstarted()
                                            } else {
                                                t.postage_docs_replacing()
                                            }}
                                        </p>
                                        if let Some(by) = slip.replaced_by.as_deref() {
                                            <a href={url::Postage{batch:Some(by)}}>{t.postage_docs_replaced_open()}</a>
                                        }
                                    }
                                    if let Some(note) = &slip.void_note { <p class={Note}>{note}</p> }
                                    if let Some(href) = &slip.label_url {
                                        if slip.test_label { <strong class={Test}>{t.postage_docs_test_label()}</strong> }
                                        <a href={href} target="_blank" rel="noopener">{t.postage_open_label()}</a>
                                    } else if slip.void.is_none() {
                                        <span class={Muted}>{t.postage_docs_no_label()}</span>
                                    } else if can_ship && slip.void.as_deref() != Some("asking") {
                                        <a href={url::Postage{batch:Some(&documents.attempt)}}>{t.postage_docs_buy_again()}</a>
                                    }
                                    if let Some(package_id) = &slip.package_id {
                                        if slip.shipped {
                                            <div class={PackageActions}>
                                                <ShippedPackage
                                                    t={t}
                                                    c={c}
                                                    batch={&documents.attempt}
                                                    package={package_id}
                                                    slip={slip}
                                                    can_retry={can_ship}
                                                />
                                            </div>
                                        } else if can_ship && slip.can_ship {
                                            <form method="post" action={&here}>
                                                <input type="hidden" name={ShipInput::FIELDS.package} value={package_id}>
                                                <button
                                                    class={outline()}
                                                    type="submit"
                                                >
                                                    {t.postage_mark_shipped()}
                                                </button>
                                            </form>
                                        }
                                        if can_ship && slip.can_void {
                                            <div class={Void}>
                                                <Fold title={t.postage_docs_void()} note={None} open={false}>
                                                    <div class={VoidBody}>
                                                        <p class={Muted}>
                                                            {if slip.void_without_refund {
                                                                t.postage_docs_void_hint_no_refund()
                                                            } else if slip.test_label {
                                                                t.postage_docs_void_hint_test()
                                                            } else {
                                                                t.postage_docs_void_hint()
                                                            }}
                                                        </p>
                                                        <form
                                                            method="post"
                                                            action={url::PostageDocumentAction { package: slip.label_id().unwrap_or(package_id), action: "void" }}
                                                        >
                                                            <input type="hidden" name="batch" value={&documents.attempt}>
                                                            if slip.void_without_refund {
                                                                <input type="hidden" name="withoutRefund" value="true">
                                                            }
                                                            <button
                                                                class={outline()}
                                                                type="submit"
                                                            >
                                                                {if slip.void_without_refund {
                                                                    t.postage_docs_void_confirm_no_refund()
                                                                } else {
                                                                    t.postage_docs_void_confirm()
                                                                }}
                                                            </button>
                                                        </form>
                                                    </div>
                                                </Fold>
                                            </div>
                                        }
                                    }
                                    if let Some(record) = slip.record_id.as_deref().filter(|_| can_ship && slip.can_buy_another) {
                                        <AnotherLabel t={t} record={record} reasons={slip.another_reasons.as_deref()} />
                                    }
                                    for order in slip.orders.iter().filter(|_| can_ship) {
                                        if let Some(record) = order.return_record_id.as_deref() {
                                            <a href={url::ReturnLabel { order: Some(record), number: None }}>
                                                {t.postage_return_for(&order.external_order_reference)}
                                            </a>
                                        }
                                    }
                                </li>
                            }
                        </ol>
                    </Fold>
                </section>
                <section class={Panel}>
                    <h2 class={PartTitle {}}>{t.postage_docs_slips()}</h2>
                    if documents.card_details_incomplete {
                        <p class={Attention}>{t.postage_docs_cards_missing()}</p>
                    }
                    if from_missing(FromMissing::Unread) > 0 { <p class={Attention}>{t.postage_docs_from_unread()}</p> }
                    if from_unset > 0 { <p class={Attention}>{t.postage_docs_from_unset(from_unset)}</p> }
                    if from_changed > 0 { <p class={Attention}>{t.postage_docs_from_changed(from_changed)}</p> }
                    if can_locate && from_unset + from_changed > 0 {
                        <a href={url::inventory::Locations::default()}>{t.postage_docs_from_link()}</a>
                    }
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
                            <button class={outline()} type="submit">
                                {t.postage_docs_change_format()}
                            </button>
                        </form>
                        <PrintButton label={t.postage_docs_print()} class={outline()} />
                    </div>
                </section>
                if !to_ship.is_empty() {
                    <section id={ShipPackagesId} class={(Panel, Ship)}>
                        <h2 class={PartTitle {}}>{t.postage_docs_ship()}</h2>
                        <p>{t.postage_docs_ship_ready(to_ship.len() as u64)}</p>
                        <p class={Muted}>{t.postage_docs_ship_hint()}</p>
                        <form class={ShipForm} method="post" action={&here}>
                            <div class={Chosen}>
                                <Fold
                                    title={t.postage_docs_ship_choose()}
                                    note={None}
                                    open={matches!(notice, Some(Notice::NoneChosen))}
                                >
                                    <div>
                                        for (id, slip) in &to_ship {
                                            <label class={Choice}>
                                                <input type="checkbox" name={ShipInput::FIELDS.package} value={*id} checked>
                                                <span>{package_name(t, slip, documents.package_count)}</span>
                                            </label>
                                        }
                                    </div>
                                </Fold>
                            </div>
                            <button class={primary()} type="submit">
                                {t.postage_mark_shipped()}
                            </button>
                        </form>
                    </section>
                }
            </div>
            <div class={Sheets} data-format={format.as_str()}>
                for slip in &documents.packages {
                    <PackageSlip t={t} slip={slip} total={documents.package_count} />
                }
            </div>
        </div>
    }
}

/// Asks for one more label for an order whose label is bought, folded until the seller wants it.
/// It buys nothing: the seller says why and is taken to the label's review, which shows its price
/// and what the sales channel is told, and is confirmed there on its own.
#[component(css = BatchDocumentsPage)]
fn AnotherLabel<'a>(t: Pilot, record: &'a str, reasons: Option<&'a [String]>) -> impl Render {
    let f = PostageInput::FIELDS;
    let offered = |reason: &str| reasons.is_none_or(|reasons| reasons.iter().any(|offered| offered == reason));
    html! {
        <div class={Void}>
            <Fold title={t.postage_docs_another()} note={None} open={false}>
                <div class={VoidBody}>
                    <p class={Muted}>{t.postage_docs_another_hint()}</p>
                    <form method="post" action={url::Postage{batch:None}}>
                        <input type="hidden" name={f.order} value={record}>
                        <input type="hidden" name={f.step} value="review">
                        <fieldset class={Reasons}>
                            <legend>{t.postage_docs_another_why()}</legend>
                            if offered("replacement") {
                                <label class={Choice}>
                                    <input type="radio" name={f.another} value="replacement" required>
                                    <span>{t.postage_docs_another_replacement()}</span>
                                </label>
                            }
                            if offered("second-box") {
                                <label class={Choice}>
                                    <input type="radio" name={f.another} value="second-box" required>
                                    <span>{t.postage_docs_another_box()}</span>
                                </label>
                            } else {
                                <p class={Muted}>{t.postage_docs_another_no_box()}</p>
                            }
                        </fieldset>
                        <p class={Muted}>{t.postage_docs_another_address()}</p>
                        <button class={outline()} type="submit">
                            {t.postage_docs_another_review()}
                        </button>
                    </form>
                </div>
            </Fold>
        </div>
    }
}

/// What did not happen when the seller marked packages shipped, each package by name with why.
#[component(css = BatchDocumentsPage)]
fn ShipNotice<'a>(t: Pilot, documents: &'a Documents, notice: &'a Notice) -> impl Render {
    let name = |id: &str| {
        documents
            .packages
            .iter()
            .find(|slip| slip.package_id.as_deref() == Some(id))
            .map_or_else(|| t.postage_docs_left_gone().to_owned(), |slip| package_name(t, slip, documents.package_count))
    };
    let why = |reason: LeftReason, package: &str| match reason {
        LeftReason::Changed => t.postage_docs_left_changed(package).to_string(),
        LeftReason::Short => t.postage_docs_left_short(package).to_string(),
        LeftReason::TestLabel => t.postage_docs_left_test(package).to_string(),
        LeftReason::NoTracking => t.postage_docs_left_tracking(package).to_string(),
    };
    html! {
        <div class={Callout::WARNING} role="alert" tabindex="-1" autofocus>
            match notice {
                Notice::NoneChosen => { <p>{t.postage_docs_ship_none()}</p> }
                Notice::Unconfirmed => { <p>{t.postage_docs_ship_unconfirmed()}</p> }
                Notice::Left(left) => {
                    <p><strong>{t.postage_docs_left(left.len() as u64)}</strong></p>
                    <ul>
                        for package in left { <li>{why(package.reason, &name(&package.package_id))}</li> }
                    </ul>
                }
            }
        </div>
    }
}

/// A shipped package: one line while its channel has it or is being told, and otherwise each order
/// that is left for the seller, with the tracking number to give the channel.
#[component(css = BatchDocumentsPage)]
fn ShippedPackage<'a>(
    t: Pilot,
    c: ChannelsMsg,
    batch: &'a str,
    package: &'a str,
    slip: &'a Slip,
    can_retry: bool,
) -> impl Render {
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
                        if can_retry && channel.state.can_retry() {
                            <div class={PackageActions}>
                                if channel.state == ChannelState::Reconnect {
                                    <a href={url::Channels::default()}>{t.postage_channel_open()}</a>
                                }
                                <form method="post" action={url::PostageDocumentAction { package, action: "retry" }}>
                                    <input type="hidden" name="batch" value={batch}>
                                    <input type="hidden" name="record" value={&channel.record_id}>
                                    <input type="hidden" name="expectedVersion" value={slip.package_version}>
                                    <input type="hidden" name="idempotencyKey" value={uuid::Uuid::new_v4().to_string()}>
                                    <button class={outline()} type="submit">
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

/// Heads an order's lines with its number and its package's. The table repeats it on every page the
/// lines run on to, so a loose page still says which package it belongs to.
fn order_heading(t: Pilot, order: &SlipOrder, number: u64, total: u64) -> String {
    let order = t.postage_order(&order.external_order_reference).to_string();
    let package = package_title(t, number, total);
    t.picks_variant(pilot::PicksVariant { first: &order, second: &package }).to_string()
}

fn slip_details(t: Pilot, line: &SlipLine) -> Option<String> {
    card_details(
        t,
        &line.item_title,
        line.set_name.as_deref(),
        line.number.as_deref(),
        [line.condition.as_deref(), line.printing.as_deref(), line.language.as_deref()],
    )
}

/// One package's slip: every order it holds, each with its lines.
#[component(css = BatchDocumentsPage)]
fn PackageSlip<'a>(t: Pilot, slip: &'a Slip, total: u64) -> impl Render {
    html! {
        <article class={Sheet} data-theme="light">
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
            if slip.contents_not_listed {
                for order in &slip.orders {
                    <section><h3 class={SectionTitle}>{order_heading(t, order, slip.number, total)}</h3></section>
                }
                <p class={Line}>{t.postage_docs_box_contents()}</p>
            }
            for order in slip.orders.iter().filter(|_| !slip.contents_not_listed) {
                <section>
                    <table class={Items}>
                        <thead>
                            <tr>
                                <th colspan="2" class={SectionTitle}>{order_heading(t, order, slip.number, total)}</th>
                            </tr>
                            <tr>
                                <th scope="col">{t.postage_docs_item()}</th>
                                <th scope="col" class={Qty}>{t.postage_docs_qty()}</th>
                            </tr>
                        </thead>
                        <tbody>
                            for line in &order.lines {
                                <tr>
                                    <td>
                                        {&line.item_title}
                                        if let Some(details) = slip_details(t, line) {
                                            <div class={Details}>{details}</div>
                                        }
                                    </td>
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
