//! Inventory import, after Inventory's `import-batch-page.tsx`: the header with Inventory, Listings
//! and Pricing; what the last import said (its refusal, a batch still updating, a running or failed
//! job) and which of the page's reads it is without (the storage locations, the recent imports),
//! each with Check again. An open batch starts with its counts and review, not another upload.
//! The entry page pairs the upload with recent work.
//!
//! The writes' buttons are disabled while they wait (`ImportsScreen::writes_wait`). The row
//! resolution drawer stays modal: marketplace made its `SideSheet` non-modal so the shared
//! submission recovery outside it stays reachable, and here a submit the drawer gets no answer for
//! is said inside it (`corten_ui::dialog::failed`).
//!
//! A connector's check of the seller's live TCGplayer listings (`LiveCheck`) is never applied: its
//! counts first, then the listings behind a fold, read-only, with no Commit, fix or upload. Rows
//! waiting on the seller send them to the TCGplayer listings review.
//!
//! Labelled cards become table rows on wider screens.
use corten::{
    i18n::{Currency, DateStyle, TimeStyle, parse_timestamp},
    prelude::*,
};

use super::{inventory_page::Picker, listing_new_page::handlers as picker};
use crate::{
    api::{ConnectorShadow, ImportBatch, ImportBatchDetail, ImportRow, segment},
    app::url,
    imports::{
        CheckState, CommitFields, FixFields, Fixing, ImportFields, ImportsScreen, MODES, SOURCES, batch_href, check_state,
        commit_ready, listings_href, resolve_href, unresolved,
    },
    text::{ImportsMsg, InventoryMsg, Pilot},
};
use platform::{
    glyphs,
    surface::{Elevation, Surface},
    ui::{
        icon::Icon,
        motion::{Effect, Motion},
    },
};

/// A source's name (`localizedImportSourceLabel`).
fn source(t: ImportsMsg, key: &str) -> &'static str {
    match key {
        "saved-list" => t.page_saved_list(),
        "tcgplayer-csv" => t.page_tcgplayer_csv(),
        "ebay-csv" => t.page_ebay_csv(),
        "shopify-csv" => t.page_shopify_csv(),
        "whatnot-csv" => t.page_whatnot_csv(),
        "cardtrader-csv" => t.page_cardtrader_csv(),
        _ => t.page_chase_sets_csv(),
    }
}

fn mode(t: ImportsMsg, key: &str) -> &'static str {
    if key == "replace" { t.page_replace_stock() } else { t.page_add_stock() }
}

/// A row's status tone (`statusTone`).
fn tone(status: &str) -> &'static str {
    match status {
        "accepted" | "committed" => "success",
        "rejected" => "danger",
        _ => "neutral",
    }
}

/// A listing price (`money`): the amount in its currency, Incomplete without a currency.
fn money(t: ImportsMsg, amount: Option<&str>, currency: Option<&str>) -> String {
    match (amount.filter(|a| !a.is_empty()), currency.filter(|c| !c.is_empty())) {
        (Some(_), None) => t.page_listing_price_incomplete().to_owned(),
        (Some(amount), Some(code)) => match (platform::money::decimal(amount), Currency::parse(code.trim())) {
            (Some(decimal), Some(currency)) => t.money(decimal, currency).to_string(),
            _ => format!("{amount} {code}"),
        },
        _ => t.page_not_set().to_owned(),
    }
}

/// The page.
#[component(css)]
pub fn ImportsPage<'a>(req: &'a Req, t: ImportsMsg, p: Pilot, m: InventoryMsg, screen: &'a ImportsScreen) -> impl Render {
    let detail = screen.detail.as_ref();
    let expired = detail.is_some_and(|d| d.batch.status == "expired");
    let shadow = screen.shadow();
    html! {
        <div class={(Page, Motion { effect: Effect::Controls })}>
            <header class={Header}>
                <div class={Heading}>
                    <p class={Eyebrow}>
                        <Icon glyph={glyphs::STORE} />
                        {t.page_seller()}
                    </p>
                    <h1 class={Title}>{t.page_inventory_import()}</h1>
                    if detail.is_none() {
                        <p class={Muted}>{t.page_upload_review_and_commit_csv()}</p>
                        <img class={Sorter} src={req.asset(crate::app::Static::SORTER_SVG)} width="520" height="340" alt="">
                    }
                </div>
                <nav class={Actions} aria-label={t.page_inventory_import()}>
                    <a class={(Button, Secondary)} href={url::Ledger::default()}>{p.ledger_title()}</a>
                    <a class={(Button, Secondary)} href={url::Inventory::default()}>{t.page_inventory()}</a>
                    <a class={(Button, Secondary)} href={url::SellerListings::default()}>{t.page_listings()}</a>
                    <a class={(Button, Ghost)} href={url::Recommendations::default()}>{t.page_pricing()}</a>
                </nav>
            </header>
            <div class={Notices} role="status" aria-live="polite">
                if let Some(error) = &screen.upload.error {
                    <div class={Notice} data-tone="danger" role="alert">
                        <p class={Strong}>
                            {if screen.upload.ebay_conflict { t.page_ebay_conflict() } else { t.page_import_failed() }}
                        </p>
                        if screen.upload.ebay_conflict {
                            <ul class={(Muted, Conflicts)}>
                                for problem in error.lines() {
                                    <li>{problem}</li>
                                }
                            </ul>
                            if screen.upload.csv_text.is_empty() {
                                <p><a class={(Button, Secondary)} href="#import-file">{t.page_ebay_replace()}</a></p>
                            } else {
                                <p><a class={(Button, Secondary)} href="#import-rows">{t.page_ebay_review()}</a></p>
                            }
                        } else {
                            <p class={Muted}>{error}</p>
                        }
                    </div>
                }
                if screen.pending {
                    <div class={Notice} data-tone="info">
                        <p class={Strong}>{t.page_import_still_updating()}</p>
                        <p class={Muted}>{t.route_import_batch_still_updating()}</p>
                    </div>
                }
                if let Some(job) = &screen.job {
                    <div class={Notice} data-tone={if job.failed { "danger" } else { "info" }}>
                        <p class={Strong}>{if job.failed { t.page_import_failed() } else { t.page_import_job_running() }}</p>
                        <p class={Muted}>{job.message.as_deref().unwrap_or(t.page_import_job_waiting())}</p>
                        <p><a class={(Button, Secondary, Small)} href={&screen.here}>{t.recovery_check()}</a></p>
                    </div>
                }
                if screen.locations_unavailable {
                    <div class={Notice} data-tone="warning">
                        <p class={Strong}>{m.list_storage_location()}</p>
                        <p class={Muted}>{p.imports_locations_unavailable()}</p>
                        <p><a class={(Button, Secondary, Small)} href={&screen.here}>{t.recovery_check()}</a></p>
                    </div>
                }
                if screen.batches_unavailable {
                    <div class={Notice} data-tone="warning">
                        <p class={Strong}>{t.page_recent_imports()}</p>
                        <p class={Muted}>{p.imports_batches_unavailable()}</p>
                        <p><a class={(Button, Secondary, Small)} href={&screen.here}>{t.recovery_check()}</a></p>
                    </div>
                }
            </div>
            if expired {
                <div class={Notice} data-tone="warning">
                    <p class={Strong}>{t.import_expired_title()}</p>
                    <p class={Muted}>{t.import_expired_description()}</p>
                </div>
            }
            match (detail, shadow) {
                (Some(detail), Some(shadow)) => {
                    <LiveCheck t={t} p={p} screen={screen} detail={detail} shadow={shadow} />
                }
                (Some(detail), None) => {
                    if let Some(fixing) = &screen.fixing {
                        <FixDialog t={t} p={p} m={m} screen={screen} batch={&detail.batch.batch_id} fixing={fixing} />
                    }
                    <Summary t={t} batch={&detail.batch} />
                    <Review t={t} p={p} screen={screen} detail={detail} />
                    if expired || screen.upload.error.is_some() || screen.location_writes_wait() {
                        <UploadForm t={t} p={p} screen={screen} />
                    } else {
                        <div><a class={(Button, Secondary)} href={url::Imports::default()}>{t.page_upload_csv()}</a></div>
                    }
                }
                (None, _) => {
                    <div class={Intake}>
                        <UploadForm t={t} p={p} screen={screen} />
                        if !screen.pending && !screen.batches_unavailable {
                            <Recent t={t} p={p} batches={&screen.batches} />
                        }
                    </div>
                }
            }
            if !screen.upload.ebay_conflict && shadow.is_none() {
                <details class={Fold}>
                    <summary>{t.import_resume_title()}</summary>
                    <p class={Muted}>{t.import_resume_description()}</p>
                </details>
            }
        </div>
    }
}

/// The batch's figures (`MarketplaceDashboardPanel`).
#[component(css = ImportsPage)]
fn Summary<'a>(t: ImportsMsg, batch: &'a ImportBatch) -> impl Render {
    let location = batch.default_storage_location_id.as_deref().unwrap_or(t.page_no_default_location());
    let figures = [
        (t.page_total_rows(), batch.total_count),
        (t.page_accepted(), batch.accepted_count),
        (t.page_rejected(), batch.rejected_count),
        (t.page_committed(), batch.committed_count),
    ];
    html! {
        <section
            class={(Overview, Surface { elevation: Elevation::Process })}
            aria-labelledby="import-summary-title"
            data-surface-role="imports-summary"
        >
            <div class={BatchHead}>
                <h2 id="import-summary-title" class={PartTitle}>{t.page_batch_summary()}</h2>
                <span class={Small}>{&batch.batch_id}</span>
            </div>
            <dl class={Figures}>
                for (label, value) in figures {
                    <div class={Figure}>
                        <dt class={Label}>{label}</dt>
                        <dd class={Value}>{value}</dd>
                    </div>
                }
            </dl>
            <dl class={Provenance}>
                <div>
                    <dt>{t.page_source()}</dt>
                    <dd>{source(t, &batch.source_key)} " · " {t.page_adapter_version(batch.adapter_version)}</dd>
                </div>
                <div>
                    <dt>{t.page_mode()}</dt>
                    <dd>{mode(t, &batch.quantity_mode)}</dd>
                </div>
                <div>
                    <dt>{t.page_default_storage_location()}</dt>
                    <dd>{location}</dd>
                </div>
            </dl>
            <p class={Muted}>{t.page_review_row_outcomes_before_creating()}</p>
        </section>
    }
}

/// Upload CSV: a file, or rows pasted, validated as a new batch.
#[component(css = ImportsPage)]
fn UploadForm<'a>(t: ImportsMsg, p: Pilot, screen: &'a ImportsScreen) -> impl Render {
    let f = ImportFields::FIELDS;
    let u = &screen.upload;
    html! {
        <section
            class={(Section, Surface { elevation: Elevation::Editorial })}
            aria-labelledby="import-upload-title"
            data-surface-role="imports-upload"
        >
            <h2 id="import-upload-title" class={PartTitle}>{t.page_upload_csv()}</h2>
            <form class={Card} method="post" action={url::Imports::default()} enctype="multipart/form-data">
                {SubmitKey::field(f.attempt)}
                <div class={Pair}>
                    <label class={Field}>
                        <span class={Label}>{t.page_import_source()}</span>
                        <select name={f.source_key}>
                            for key in SOURCES {
                                <option value={key} selected={u.source_key == key}>{source(t, key)}</option>
                            }
                        </select>
                    </label>
                    <label class={Field}>
                        <span class={Label}>{t.page_quantity_mode()}</span>
                        <select name={f.quantity_mode}>
                            for key in MODES {
                                <option value={key} selected={u.quantity_mode == key}>{mode(t, key)}</option>
                            }
                        </select>
                    </label>
                </div>
                <label class={Field}>
                    <span class={Label}>{t.page_default_storage_location()}</span>
                    <select name={f.default_storage_location_id}>
                        <option value="" selected={u.default_storage_location_id.is_empty()}>{t.page_choose_location()}</option>
                        for location in &screen.locations {
                            <option
                                value={&location.storage_location_id}
                                selected={location.storage_location_id == u.default_storage_location_id}
                            >
                                {&location.name}
                            </option>
                        }
                    </select>
                </label>
                <label class={Field}>
                    <span class={Label}>{t.page_csv_file()}</span>
                    <input id="import-file" type="file" name={f.file} accept=".csv,text/csv">
                </label>
                <label class={Field}>
                    <span class={Label}>{t.page_csv_rows_input()}</span>
                    <textarea
                        id="import-rows"
                        name={f.csv_text}
                        rows="8"
                        placeholder={t.page_csv_placeholder()}
                        aria-describedby="import-csv-hint"
                        spellcheck="false"
                    >
                        {&u.csv_text}
                    </textarea>
                </label>
                <div id="import-csv-hint">
                    <p class={(Hint, NativeHint)}>{t.page_csv_description()}</p>
                    <p class={(Hint, EbayHint)}>{t.page_ebay_hint()}</p>
                </div>
                <div class={Actions}>
                    <button type="submit" class={Button} disabled={screen.location_writes_wait()}>
                        {t.page_validate_import()}
                    </button>
                    if let Some(latest) = screen.latest() {
                        <a class={(Button, Ghost)} href={batch_href(latest, 0)} data-reload>{t.page_latest_batch()}</a>
                    }
                    <a class={(Button, Ghost)} href={url::ImportTemplate} download>{t.page_download_native_template()}</a>
                    <a class={(Button, Ghost)} href={url::ImportExport} download>{t.page_export_current_inventory()}</a>
                </div>
                <p class={Hint}>{p.imports_file_or_rows()}</p>
            </form>
        </section>
    }
}

/// A batch's review: the rows that need the seller, Commit, the rows and their pages.
#[component(css = ImportsPage)]
fn Review<'a>(t: ImportsMsg, p: Pilot, screen: &'a ImportsScreen, detail: &'a crate::api::ImportBatchDetail) -> impl Render {
    let batch = &detail.batch;
    let open = unresolved(detail);
    let ready = commit_ready(detail);
    let shown = detail.rows.len() as u64;
    let previous = (screen.offset > 0).then(|| batch_href(&batch.batch_id, screen.offset.saturating_sub(100)));
    let next = (screen.offset + shown < batch.total_count).then(|| batch_href(&batch.batch_id, screen.offset + 100));
    html! {
        <section
            class={(Section, Surface { elevation: Elevation::Tinted })}
            aria-labelledby="import-review-title"
            data-surface-role="imports-review"
        >
            <h2 id="import-review-title" class={PartTitle}>{t.page_review_batch()}</h2>
            if let Some(first) = open.first() {
                <div class={(Notice, Attention)} data-tone="warning">
                    <p class={Strong}>
                        if open.len() == 1 { {p.imports_row_needs_you()} } else { {t.page_rows_need_you(open.len())} }
                    </p>
                    <p class={Muted}>{t.page_resolve_rows_in_place()}</p>
                    <p>
                        <a class={Button} href={resolve_href(&batch.batch_id, screen.offset, Some(&first.row_id))}>
                            {t.page_resolve_rows()}
                        </a>
                    </p>
                </div>
            }
            if let Some(count) = ready {
                <div class={(Card, Commit)}>
                    <p class={Strong}>
                        if count == 1 { {p.imports_accepted_row_ready()} } else { {t.page_accepted_rows_ready(count)} }
                    </p>
                    <form method="post" action={url::ImportCommit { batch: &batch.batch_id }}>
                        {SubmitKey::field(CommitFields::FIELDS.attempt)}
                        <button type="submit" class={Button} disabled={screen.writes_wait()}>
                            {t.page_commit_accepted_rows()}
                        </button>
                        <span class={Muted}>{&batch.batch_id} " · " {mode(t, &batch.quantity_mode)}</span>
                    </form>
                </div>
            }
            if detail.rows.is_empty() {
                <div class={Empty}>
                    <p class={Strong}>{t.page_no_rows()}</p>
                    <p class={Muted}>{t.page_upload_csv_to_review_rows()}</p>
                </div>
            } else {
                <table class={Table}>
                    <thead>
                        <tr>
                            <th scope="col">{t.page_row()}</th>
                            <th scope="col">{t.page_status()}</th>
                            <th scope="col">{t.page_source()}</th>
                            <th scope="col">{t.page_catalog_item()}</th>
                            <th scope="col" class={End}>{t.page_quantity()}</th>
                            <th scope="col">{t.page_listing_draft()}</th>
                            <th scope="col">{t.page_errors_and_outcomes()}</th>
                        </tr>
                    </thead>
                    <tbody>
                        for row in &detail.rows {
                            <Row
                                t={t}
                                row={row}
                                batch={&batch.batch_id}
                                offset={screen.offset}
                                resolve={row.needs_seller}
                            />
                        }
                    </tbody>
                </table>
            }
            if previous.is_some() || next.is_some() {
                <nav class={Actions} aria-label={p.imports_rows()}>
                    if let Some(href) = &previous {
                        <a class={(Button, Secondary)} href={href}>{t.import_rows_previous()}</a>
                    }
                    if let Some(href) = &next {
                        <a class={(Button, Secondary)} href={href}>{t.import_rows_next()}</a>
                    }
                </nav>
            }
        </section>
    }
}

/// Keep the exact source identity and quantity with the row while the seller chooses a match.
fn source_row(t: ImportsMsg, row: &ImportRow) -> (&str, String, String) {
    let reference = row.external_reference.as_ref();
    let name = reference.and_then(|r| r.display_name.as_deref().or(Some(r.external_key.as_str()))).unwrap_or(t.page_native_row());
    let detail = match reference {
        Some(r) => t
            .page_external_reference(crate::text::imports_msg::PageExternalReference {
                provider: &r.provider_key,
                key: &r.external_key,
            })
            .to_string(),
        None => row.row_fingerprint.clone(),
    };
    let quantity = row
        .set_quantity
        .or(row.quantity_delta)
        .or(row.total_quantity)
        .map_or_else(|| t.page_not_set().to_owned(), |q| q.to_string());
    (name, detail, quantity)
}

#[component(css = ImportsPage)]
fn Row<'a>(t: ImportsMsg, row: &'a ImportRow, batch: &'a str, offset: u64, resolve: bool) -> impl Render {
    let (name, detail, quantity) = source_row(t, row);
    let cap = match row.listing_quantity_cap {
        Some(cap) => t.page_cap_quantity(cap).to_string(),
        None => t.page_no_draft().to_owned(),
    };
    let listing = row.committed_inventory_item_id.as_deref().filter(|_| row.committed_listing_id.is_none());
    html! {
        <tr class={Line} data-review={resolve.then_some("")}>
            <td data-label={t.page_row()}>{row.row_number}</td>
            <td data-label={t.page_status()}>
                <span class={Badge} data-tone={tone(&row.status)}>{&row.status}</span>
                <span class={Small}>{&row.resolution_status}</span>
            </td>
            <td data-label={t.page_source()}>
                <span class={Strong}>{name}</span>
                <span class={Small}>{detail}</span>
            </td>
            <td data-label={t.page_catalog_item()}>
                <span class={Strong}>{row.catalog_item_id.as_deref().unwrap_or(t.page_not_set())}</span>
                <span class={Small}>{row.product_id.as_deref().unwrap_or(t.page_product_unresolved())}</span>
            </td>
            <td data-label={t.page_quantity()} class={End}>
                <span>{quantity}</span>
                <span class={Small}>{mode(t, &row.quantity_mode)}</span>
            </td>
            <td data-label={t.page_listing_draft()}>
                <span>{money(t, row.listing_price_amount.as_deref(), row.listing_price_currency_code.as_deref())}</span>
                <span class={Small}>{cap}</span>
            </td>
            <td data-label={t.page_errors_and_outcomes()}>
                if resolve {
                    <a class={(Button, Small)} href={resolve_href(batch, offset, Some(&row.row_id))}>{t.page_resolve_row()}</a>
                }
                if !row.validation_errors.is_empty() {
                    for message in &row.validation_errors {
                        <span class={Small}>{message}</span>
                    }
                } else if row.committed_inventory_item_id.is_none() && row.committed_listing_id.is_none() {
                    <span class={Small}>{t.page_no_outcome_yet()}</span>
                } else {
                    if let Some(item) = &row.committed_inventory_item_id {
                        <span class={Small}>{t.page_inventory_item_created(item)}</span>
                    }
                    if let Some(item) = listing {
                        <a
                            class={(Button, Ghost, Small)}
                            href={format!("{}?inventoryItemId={}", url::NewListing.href(), segment(item))}
                        >
                            {t.list_create_listing()}
                        </a>
                    }
                    if let Some(listing) = &row.committed_listing_id {
                        <span class={Small}>{t.page_draft_listing_created(listing)}</span>
                    }
                }
            </td>
        </tr>
    }
}

/// A connector's check of the seller's live TCGplayer listings, which nothing applies: when it was
/// captured and what it would change, then the one next step (the TCGplayer listings review, when
/// listings are held), then the listings themselves behind a fold. Counts are Inventory's: matched
/// its accepted rows, held its held rows, errors the other rejected ones. Only a check that was read
/// whole shows them; one still being read says so, and one that did not finish or missed listings
/// says it is incomplete, with nothing counted, and points to the recent imports, where the next
/// check appears. A replaced check offers nothing to act on.
#[component(css = ImportsPage)]
fn LiveCheck<'a>(
    t: ImportsMsg,
    p: Pilot,
    screen: &'a ImportsScreen,
    detail: &'a ImportBatchDetail,
    shadow: &'a ConnectorShadow,
) -> impl Render {
    let batch = &detail.batch;
    let held = detail.held_count;
    let state = check_state(batch);
    let done = state == CheckState::Done;
    let live = !shadow.superseded;
    let figures = [
        (p.imports_shadow_matched(), batch.accepted_count, "success"),
        (p.imports_shadow_held_label(), held, "warning"),
        (p.imports_shadow_errors(), batch.rejected_count.saturating_sub(held), "danger"),
    ];
    let shown = detail.rows.len() as u64;
    let previous = (screen.offset > 0).then(|| listings_href(&batch.batch_id, screen.offset.saturating_sub(100)));
    let next = (screen.offset + shown < batch.total_count).then(|| listings_href(&batch.batch_id, screen.offset + 100));
    let incomplete = match state {
        CheckState::Partial => Some((p.imports_shadow_partial(), p.imports_shadow_partial_hint())),
        CheckState::Unfinished => Some((p.imports_shadow_unfinished(), p.imports_shadow_unfinished_hint())),
        CheckState::Reading | CheckState::Done => None,
    };
    html! {
        <section
            class={(Overview, Surface { elevation: Elevation::Spotlight })}
            aria-labelledby="import-check-title"
            data-surface-role="imports-check"
        >
            <div class={BatchHead}>
                <h2 id="import-check-title" class={PartTitle}>{p.imports_shadow_title()}</h2>
                <span class={Small}>{p.imports_shadow_checked(&when(t, &shadow.captured_at))}</span>
            </div>
            <div class={Notice} data-tone="info">
                <p class={Strong}>{p.imports_shadow_nothing_applied()}</p>
                <p class={Muted}>{p.imports_shadow_explain()}</p>
            </div>
            if !live {
                <div class={Notice} data-tone="warning">
                    <p class={Strong}>{p.imports_shadow_replaced()}</p>
                    <p><a class={(Button, Secondary, Small)} href={url::Imports::default()}>{p.imports_shadow_recent()}</a></p>
                </div>
            }
            if let Some((title, hint)) = incomplete {
                <div class={Notice} data-tone="warning" data-check="incomplete">
                    <p class={Strong}>{title}</p>
                    <p class={Muted}>{hint}</p>
                    // A later check is a new batch: the recent imports are where it shows up.
                    if live {
                        <p>
                            <a class={(Button, Secondary, Small)} href={url::Imports::default()}>{p.imports_shadow_recent()}</a>
                        </p>
                    }
                </div>
            } else if !done && live {
                <div class={Notice} data-tone="info">
                    <p class={Muted}>{p.imports_shadow_checking()}</p>
                </div>
            }
            if done {
                <dl class={(Figures, CheckFigures)}>
                    for (label, value, tone) in figures {
                        <div class={Figure} data-tone={(value > 0).then_some(tone)}>
                            <dt class={Label}>{label}</dt>
                            <dd class={Value}>{value}</dd>
                        </div>
                    }
                </dl>
            }
        </section>
        if done && live && held > 0 {
            <div class={(Notice, Attention)} data-tone="warning">
                <p class={Strong}>{p.imports_shadow_held(held)}</p>
                <p class={Muted}>{p.imports_shadow_held_hint()}</p>
                <p><a class={Button} href={url::SkuReview::default()}>{p.imports_shadow_review()}</a></p>
            </div>
        }
        if done && batch.total_count > 0 {
            <details class={Fold} open={screen.listings_open || screen.offset > 0}>
                <summary>{p.imports_shadow_listings(&batch.total_count.to_string())}</summary>
                <table class={Table}>
                    <thead>
                        <tr>
                            <th scope="col">{t.page_row()}</th>
                            <th scope="col">{p.imports_shadow_listing()}</th>
                            <th scope="col">{t.page_catalog_item()}</th>
                            <th scope="col" class={End}>{t.page_quantity()}</th>
                            <th scope="col">{p.imports_shadow_outcome()}</th>
                        </tr>
                    </thead>
                    <tbody>
                        for row in &detail.rows {
                            <CheckRow t={t} p={p} row={row} live={live} />
                        }
                    </tbody>
                </table>
                if previous.is_some() || next.is_some() {
                    <nav class={Actions} aria-label={p.imports_rows()}>
                        if let Some(href) = &previous {
                            <a class={(Button, Secondary)} href={href}>{t.import_rows_previous()}</a>
                        }
                        if let Some(href) = &next {
                            <a class={(Button, Secondary)} href={href}>{t.import_rows_next()}</a>
                        }
                    </nav>
                }
            </details>
        }
    }
}

/// A listing in a connector's check, read-only: what it is, what it would link to, and what
/// would happen, with Inventory's reasons kept in view. A held listing in the latest check links
/// to the TCGplayer listings review; one in a replaced check does not.
#[component(css = ImportsPage)]
fn CheckRow<'a>(t: ImportsMsg, p: Pilot, row: &'a ImportRow, live: bool) -> impl Render {
    let (name, detail, quantity) = source_row(t, row);
    let held = row.held_for_review();
    let (tone, outcome) = match row.status.as_str() {
        "accepted" | "committed" => ("success", p.imports_shadow_row_matched()),
        _ if held => ("warning", p.imports_shadow_row_held()),
        _ => ("danger", p.imports_shadow_row_error()),
    };
    html! {
        <tr class={Line} data-review={(held && live).then_some("")}>
            <td data-label={t.page_row()}>{row.row_number}</td>
            <td data-label={p.imports_shadow_listing()}>
                <span class={Strong}>{name}</span>
                <span class={Small}>{detail}</span>
            </td>
            <td data-label={t.page_catalog_item()}>
                <span class={Strong}>{row.catalog_item_id.as_deref().unwrap_or(t.page_not_set())}</span>
                <span class={Small}>{row.product_id.as_deref().unwrap_or(t.page_product_unresolved())}</span>
            </td>
            <td data-label={t.page_quantity()} class={End}>{quantity}</td>
            <td data-label={p.imports_shadow_outcome()}>
                <span><span class={Badge} data-tone={tone}>{outcome}</span></span>
                for message in &row.validation_errors {
                    <span class={Small}>{message}</span>
                }
                if held && live {
                    <a class={(Button, Secondary, Small)} href={url::SkuReview::default()}>{p.imports_shadow_review()}</a>
                }
            </td>
        </tr>
    }
}

/// The recent imports, each with Open.
#[component(css = ImportsPage)]
fn Recent<'a>(t: ImportsMsg, p: Pilot, batches: &'a [ImportBatch]) -> impl Render {
    html! {
        <section
            class={(Section, Surface { elevation: Elevation::Tinted })}
            aria-labelledby="import-recent-title"
            data-surface-role="imports-recent"
        >
            <h2 id="import-recent-title" class={PartTitle}>{t.page_recent_imports()}</h2>
            if batches.is_empty() {
                <div class={Empty}>
                    <p class={Strong}>{t.page_no_imports_yet()}</p>
                    <p class={Muted}>{t.page_upload_csv_to_start()}</p>
                </div>
            } else {
                <table class={(Table, History)}>
                    <thead>
                        <tr>
                            <th scope="col">{t.page_batch()}</th>
                            <th scope="col">{t.page_status()}</th>
                            <th scope="col" class={End}>{t.page_accepted()}</th>
                            <th scope="col" class={End}>{t.page_rejected()}</th>
                            <th scope="col">{t.page_actions()}</th>
                        </tr>
                    </thead>
                    <tbody>
                        for batch in batches {
                            <tr class={Line}>
                                <td data-label={t.page_batch()}>
                                    <span class={Strong}>{&batch.batch_id}</span>
                                    if batch.connector_shadow.is_some() {
                                        <span class={Small}>{p.imports_shadow_source()}</span>
                                    }
                                    <span class={Small}>{when(t, &batch.updated_at)}</span>
                                </td>
                                <td data-label={t.page_status()}>
                                    match &batch.connector_shadow {
                                        Some(shadow) => {
                                            <span class={Badge} data-tone={if counted(batch) { "warning" } else { "neutral" }}>
                                                {match check_state(batch) {
                                                    _ if shadow.superseded => p.imports_shadow_badge_replaced(),
                                                    CheckState::Reading => p.imports_shadow_badge_checking(),
                                                    CheckState::Partial | CheckState::Unfinished => p.imports_shadow_badge_incomplete(),
                                                    CheckState::Done => p.imports_shadow_badge(),
                                                }}
                                            </span>
                                        }
                                        None => {
                                            <span
                                                class={Badge}
                                                data-tone={if batch.status == "committed" { "success" } else { "neutral" }}
                                            >
                                                {&batch.status}
                                            </span>
                                        }
                                    }
                                </td>
                                if counted(batch) {
                                    <td data-label={t.page_accepted()} class={End}>{batch.accepted_count}</td>
                                    <td data-label={t.page_rejected()} class={End}>{batch.rejected_count}</td>
                                } else {
                                    <td data-label={t.page_accepted()} class={End}>
                                        <span class={Small}>{p.imports_shadow_not_counted()}</span>
                                    </td>
                                    <td data-label={t.page_rejected()} class={End}>
                                        <span class={Small}>{p.imports_shadow_not_counted()}</span>
                                    </td>
                                }
                                <td data-label={t.page_actions()}>
                                    // A batch starts a new review at its summary, not at the upload page's scroll offset.
                                    <a class={(Button, Secondary, Small)} href={batch_href(&batch.batch_id, 0)} data-reload>
                                        {t.page_open()}
                                    </a>
                                </td>
                            </tr>
                        }
                    </tbody>
                </table>
            }
        </section>
    }
}

/// Whether a recent batch's totals are final: every batch a person started, and a connector's check
/// once it was read whole. One still being read or one that did not finish counts nothing yet.
fn counted(batch: &ImportBatch) -> bool {
    batch.connector_shadow.is_none() || check_state(batch) == CheckState::Done
}

fn when(t: ImportsMsg, at: &str) -> String {
    parse_timestamp(at).map_or_else(|| at.to_owned(), |at| t.date_time(at, DateStyle::Medium, TimeStyle::Short).to_string())
}

/// The row resolution drawer (`SideSheet` with `ImportRowResolutionForm`), drawn open on the batch
/// page and modal once it joins the page; Close and Escape go back to the batch. One form whose
/// action is the batch page with the drawer open on the row: the picker's steps (its buttons are
/// `formmethod="get"`) read it again, as a page without a script and in place with one, and Apply
/// alone posts, to the resolve route (its `formaction`). A submit that gets no answer is said in
/// the drawer (`corten_ui::dialog::failed`), where the page's toaster is covered.
#[component(css = ImportsPage)]
fn FixDialog<'a>(
    t: ImportsMsg,
    p: Pilot,
    /// The picker's words: the inventory page's.
    m: InventoryMsg,
    screen: &'a ImportsScreen,
    batch: &'a str,
    fixing: &'a Fixing,
) -> impl Render {
    let f = FixFields::FIELDS;
    let row = &fixing.row;
    let (name, reference, quantity) = source_row(t, row);
    let close = resolve_href(batch, screen.offset, None);
    let here = resolve_href(batch, screen.offset, Some(&row.row_id));
    let (back, said) = refs();
    // Only a location still in use can take a row (`canApplyRowFix`): an archived one is not
    // offered, so a row kept there asks for another.
    let live: Vec<_> = screen.locations.iter().filter(|location| !location.is_archived).collect();
    let ready = fixing.ready().is_some() && !screen.location_writes_wait();
    html! {
        <dialog
            id={FixDialogId}
            class={(Dialog, Motion {effect: Effect::Sheet})}
            aria-labelledby="import-fix-title"
            aria-describedby="import-fix-progress"
            open
            on:connect={corten_ui::dialog::modalClosedBy(target, back, signal)}
            on:corten:error={corten_ui::dialog::failed(event, target, said)}
        >
            <div class={DialogHead}>
                <h2 id="import-fix-title" class={PartTitle}>{t.page_resolve_import_row(row.row_number)}</h2>
                <a ref={back} class={(Button, Ghost, Small)} href={&close}>{t.page_close()}</a>
            </div>
            <p id="import-fix-progress" class={Muted}>
                {t.page_resolve_progress(crate::text::imports_msg::PageResolveProgress { position: fixing.position, total: fixing.total })}
            </p>
            if !row.validation_errors.is_empty() {
                <ul class={Errors}>
                    for message in &row.validation_errors {
                        <li class={Small}>{message}</li>
                    }
                </ul>
            }
            if let Some(error) = &fixing.error {
                <p class={ErrorText} role="alert">{error}</p>
            }
            <dl class={Original}>
                <div>
                    <dt>{t.page_source()}</dt>
                    <dd>{name}<span class={Small}>{&reference}</span></dd>
                </div>
                <div>
                    <dt>{t.page_quantity()}</dt>
                    <dd>{quantity}<span class={Small}>{mode(t, &row.quantity_mode)}</span></dd>
                </div>
            </dl>
            <div role="alert">
                <p class={ErrorText} ref={said} hidden>{p.shell_not_sent()}</p>
            </div>
            <form
                id={FixFormId}
                class={Fix}
                method="post"
                action={&here}
                data-patch
                on:change={picker::redraw(event)}
                on:input={picker::find(event)}
            >
                <input type="hidden" name={f.offset} value={screen.offset.to_string()}>
                <input type="hidden" name="resolveRowId" value={&row.row_id}>
                <input type="hidden" name={f.expected_row_version} value={&row.row_version}>
                <input type="hidden" name={f.expected_row_fingerprint} value={&row.row_fingerprint}>
                {SubmitKey::field(f.attempt)}
                <Picker t={m} p={p} draft={&fixing.draft} catalog={&fixing.catalog} />
                <label class={Field}>
                    <span class={Label}>{m.list_storage_location()}</span>
                    <select name={f.storage_location_id} required>
                        <option
                            value=""
                            selected={!live.iter().any(|location| location.storage_location_id == fixing.storage_location_id)}
                        >
                            {t.page_choose_location()}
                        </option>
                        for location in &live {
                            <option
                                value={&location.storage_location_id}
                                selected={location.storage_location_id == fixing.storage_location_id}
                            >
                                {&location.name}
                            </option>
                        }
                    </select>
                </label>
                <p class={Actions}>
                    <button
                        type="submit"
                        class={Button}
                        formaction={url::ImportResolve { batch, row: &row.row_id }}
                        disabled={!ready}
                    >
                        {t.page_apply_row_fix()}
                    </button>
                    <a class={(Button, Secondary)} href={&close}>{t.page_close()}</a>
                </p>
            </form>
        </dialog>
    }
}

#[derive(Id)]
pub struct FixDialogId;

#[derive(Id)]
pub struct FixFormId;
