//! Inventory import: the header with Inventory, Listings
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
use corten::{i18n::Currency, prelude::*};

use super::{
    EmptyState, Fold,
    inventory_page::{Picker, language},
    listing_new_page::handlers as picker,
    product_options::options_text,
};
use crate::{
    api::{ConnectorShadow, ImportBatch, ImportBatchDetail, ImportRow, segment},
    app::url,
    clock::Clock,
    imports::{
        CheckState, CommitFields, FixFields, Fixing, ImportFields, ImportsScreen, JobNotice, MODES, SOURCES, batch_href,
        check_state, commit_ready, listings_href, resolve_href, unresolved,
    },
    text::{ImportsMsg, InventoryMsg, Pilot},
};
use platform::{
    callout::Callout,
    glyphs,
    heading::{PageTitle, PartTitle},
    surface::{Elevation, Surface},
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        button::{Button, ButtonSize, ButtonVariant},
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

/// What a mode does to the seller's stock.
fn mode_effect(p: Pilot, key: &str) -> &'static str {
    if key == "replace" { p.imports_replace_hint() } else { p.imports_add_hint() }
}

/// What sending the whole file again would do: adding counts stock twice, and either mode can start a second draft.
fn upload_again(p: Pilot, key: &str) -> &'static str {
    if key == "replace" { p.imports_upload_fixed_only_replace() } else { p.imports_upload_fixed_only() }
}

/// A marketplace's name, or the key itself for one the page does not know.
fn provider(t: ImportsMsg, key: &str) -> &str {
    match key {
        "tcgplayer" => t.page_tcgplayer(),
        "ebay" => t.page_ebay(),
        "shopify" => t.page_shopify(),
        "whatnot" => t.page_whatnot(),
        "cardtrader" => t.page_cardtrader(),
        other => other,
    }
}

/// Where a batch stands. One that finished its check is ready only when Inventory says its rows can
/// be imported now, which the batch's own page knows (`can_import`) and a list does not; otherwise
/// it says the check is done.
fn batch_state(p: Pilot, batch: &ImportBatch, can_import: bool) -> (BadgeTone, &'static str) {
    match batch.status.as_str() {
        "uploaded" => (BadgeTone::Neutral, p.imports_status_uploaded()),
        "validating" => (BadgeTone::Info, p.imports_status_checking()),
        "ready-to-commit" if batch.accepted_count == 0 => (BadgeTone::Warning, p.imports_status_none_passed()),
        "ready-to-commit" if can_import => (BadgeTone::Primary, p.imports_status_ready()),
        "ready-to-commit" => (BadgeTone::Neutral, p.imports_status_checked()),
        "committing" => (BadgeTone::Info, p.imports_status_importing()),
        "partial" => (BadgeTone::Warning, p.imports_status_partial()),
        "committed" => (BadgeTone::Success, p.imports_status_imported()),
        "failed-safe" => (BadgeTone::Destructive, p.imports_status_unfinished()),
        "expired" => (BadgeTone::Neutral, p.imports_status_expired()),
        _ => (BadgeTone::Warning, p.imports_status_incomplete()),
    }
}

/// Where a row stands, in the words of the batch's figures.
fn row_state(p: Pilot, row: &ImportRow) -> (BadgeTone, &'static str) {
    match row.status.as_str() {
        "committed" => (BadgeTone::Success, p.imports_status_imported()),
        "accepted" => (BadgeTone::Success, p.imports_row_passed()),
        _ if row.needs_seller => (BadgeTone::Warning, p.imports_row_held()),
        _ => (BadgeTone::Destructive, p.imports_row_problem()),
    }
}

/// What a job says. Inventory names some failures with a code, which is not for the seller: those
/// say what the failure means for their stock instead.
fn job_message(t: ImportsMsg, p: Pilot, job: &JobNotice, importing: bool) -> &str {
    match job.message.as_deref().filter(|message| message.contains(' ')) {
        Some(message) => message,
        None if !job.failed => t.page_import_job_waiting(),
        None if importing => p.imports_failed_import(),
        None => p.imports_failed_check(),
    }
}

/// The seller's draft listings, where an import's drafts show up.
fn drafts() -> url::SellerListings {
    url::SellerListings { place: crate::seller_listings::Place { status: Some("draft".to_owned()), ..Default::default() } }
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
    let clock = Clock::of(req);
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
                    <h1 class={PageTitle {}}>{t.page_inventory_import()}</h1>
                    if detail.is_none() {
                        <p class={Muted}>{t.page_upload_review_and_commit_csv()}</p>
                        <img class={Sorter} src={req.asset(crate::app::Static::SORTER_SVG)} width="520" height="340" alt="">
                    }
                </div>
                <nav class={Actions} aria-label={t.page_inventory_import()}>
                    <a class={Button { variant: ButtonVariant::Ghost, size: ButtonSize::Md }} href={url::Ledger::default()}>
                        {p.ledger_title()}
                    </a>
                    <a class={Button { variant: ButtonVariant::Ghost, size: ButtonSize::Md }} href={url::Inventory::default()}>
                        {t.page_inventory()}
                    </a>
                    <a
                        class={Button { variant: ButtonVariant::Ghost, size: ButtonSize::Md }}
                        href={url::SellerListings::default()}
                    >
                        {t.page_listings()}
                    </a>
                    <a
                        class={Button { variant: ButtonVariant::Ghost, size: ButtonSize::Md }}
                        href={url::Recommendations::default()}
                    >
                        {t.page_pricing()}
                    </a>
                </nav>
            </header>
            <div class={Notices} role="status" aria-live="polite">
                if let Some(error) = &screen.upload.error {
                    <div class={Callout::DANGER} role="alert">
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
                                <p>
                                    <a
                                        class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                                        href="#import-file"
                                    >
                                        {t.page_ebay_replace()}
                                    </a>
                                </p>
                            } else {
                                <p>
                                    <a
                                        class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                                        href="#import-rows"
                                    >
                                        {t.page_ebay_review()}
                                    </a>
                                </p>
                            }
                        } else {
                            <p class={Muted}>{error}</p>
                        }
                    </div>
                }
                if screen.unconfirmed {
                    <div class={Callout::WARNING} role="alert" tabindex="-1" autofocus>
                        if detail.is_some() {
                            <p class={Strong}>{p.imports_commit_unconfirmed()}</p>
                            <p class={Muted}>{p.imports_commit_unconfirmed_text()}</p>
                        } else {
                            <p class={Strong}>{p.imports_upload_unconfirmed()}</p>
                            <p class={Muted}>{p.imports_upload_unconfirmed_text()}</p>
                        }
                        <p>
                            <a
                                class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Sm }}
                                href={&screen.here}
                                data-reload
                            >
                                {p.imports_check_again()}
                            </a>
                        </p>
                    </div>
                }
                if screen.pending {
                    <div class={Callout::INFO}>
                        <p class={Strong}>{t.page_import_still_updating()}</p>
                        <p class={Muted}>{t.route_import_batch_still_updating()}</p>
                    </div>
                }
                if let Some(job) = &screen.job {
                    <div class={if job.failed { Callout::DANGER } else { Callout::INFO }}>
                        <p class={Strong}>{if job.failed { t.page_import_failed() } else { t.page_import_job_running() }}</p>
                        <p class={Muted}>{job_message(t, p, job, detail.is_some())}</p>
                        // A failed job's address keeps every write waiting, so the way on leaves it.
                        match (job.failed, detail) {
                            (false, _) => {
                                <p>
                                    <a
                                        class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Sm }}
                                        href={&screen.here}
                                    >
                                        {p.imports_check_again()}
                                    </a>
                                </p>
                            }
                            (true, Some(detail)) => {
                                <p>
                                    <a
                                        class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Sm }}
                                        href={batch_href(&detail.batch.batch_id, 0)}
                                        data-reload
                                    >
                                        {p.imports_back_to_import()}
                                    </a>
                                </p>
                            }
                            (true, None) => {
                                <p>
                                    <a
                                        class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Sm }}
                                        href={url::Imports::default()}
                                    >
                                        {p.imports_start_new()}
                                    </a>
                                </p>
                            }
                        }
                    </div>
                }
                if screen.locations_unavailable {
                    <div class={Callout::WARNING}>
                        <p class={Strong}>{m.list_storage_location()}</p>
                        <p class={Muted}>{p.imports_locations_unavailable()}</p>
                        <p>
                            <a class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Sm }} href={&screen.here}>
                                {p.imports_check_again()}
                            </a>
                        </p>
                    </div>
                }
                if screen.batches_unavailable {
                    <div class={Callout::WARNING}>
                        <p class={Strong}>{t.page_recent_imports()}</p>
                        <p class={Muted}>{p.imports_batches_unavailable()}</p>
                        <p>
                            <a class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Sm }} href={&screen.here}>
                                {p.imports_check_again()}
                            </a>
                        </p>
                    </div>
                }
            </div>
            if expired {
                <div class={Callout::WARNING}>
                    <p class={Strong}>{t.import_expired_title()}</p>
                    <p class={Muted}>{t.import_expired_description()}</p>
                </div>
            }
            match (detail, shadow) {
                (Some(detail), Some(shadow)) => {
                    <LiveCheck t={t} p={p} clock={clock} m={m} screen={screen} detail={detail} shadow={shadow} />
                }
                (Some(detail), None) => {
                    if let Some(fixing) = &screen.fixing {
                        <FixDialog t={t} p={p} m={m} screen={screen} batch={&detail.batch.batch_id} fixing={fixing} />
                    }
                    <Summary
                        t={t}
                        p={p}
                        clock={clock}
                        screen={screen}
                        batch={&detail.batch}
                        can_import={commit_ready(detail).is_some()}
                    />
                    <Review t={t} p={p} m={m} screen={screen} detail={detail} />
                    if expired || screen.upload.error.is_some() || screen.location_writes_wait() {
                        <UploadForm t={t} p={p} screen={screen} />
                    } else {
                        <div>
                            <a
                                class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                                href={url::Imports::default()}
                            >
                                {t.page_upload_csv()}
                            </a>
                        </div>
                    }
                }
                (None, _) => {
                    <div class={Intake}>
                        <UploadForm t={t} p={p} screen={screen} />
                        if !screen.pending && !screen.batches_unavailable {
                            <Recent t={t} p={p} clock={clock} batches={&screen.batches} />
                        }
                    </div>
                }
            }
            if !screen.upload.ebay_conflict && shadow.is_none() {
                <Fold title={t.import_resume_title()} note={None} open={false}>
                    <p class={Muted}>{t.import_resume_description()}</p>
                </Fold>
            }
        </div>
    }
}

/// The batch's figures (`MarketplaceDashboardPanel`).
#[component(css = ImportsPage)]
fn Summary<'a>(
    t: ImportsMsg,
    p: Pilot,
    clock: Clock,
    screen: &'a ImportsScreen,
    batch: &'a ImportBatch,
    can_import: bool,
) -> impl Render {
    // A location the page could not read is left out, not shown by its id.
    let location = match batch.default_storage_location_id.as_deref() {
        Some(id) => screen.locations.iter().find(|l| l.storage_location_id == id).map(|l| l.name.as_str()),
        None => Some(t.page_no_default_location()),
    };
    let (tone, state) = batch_state(p, batch, can_import);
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
                <h2 id="import-summary-title" class={PartTitle {}}>{t.page_batch_summary()}</h2>
                <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{state}</span>
            </div>
            <dl class={Figures}>
                for (label, value) in figures {
                    <div class={Figure} data-none={(value == 0).then_some("")}>
                        <dt class={Label}>{label}</dt>
                        <dd class={Value}>{value}</dd>
                    </div>
                }
            </dl>
            <dl class={Provenance}>
                <div>
                    <dt>{t.page_source()}</dt>
                    <dd>{source(t, &batch.source_key)}</dd>
                </div>
                <div>
                    <dt>{t.page_mode()}</dt>
                    <dd>{mode(t, &batch.quantity_mode)}</dd>
                </div>
                if let Some(location) = location {
                    <div>
                        <dt>{t.page_default_storage_location()}</dt>
                        <dd>{location}</dd>
                    </div>
                }
                <div>
                    <dt>{p.imports_updated()}</dt>
                    <dd>{clock.moment(&batch.updated_at)}</dd>
                </div>
                <div>
                    <dt>{p.imports_reference()}</dt>
                    <dd>{&batch.batch_id}</dd>
                </div>
            </dl>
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
            <h2 id="import-upload-title" class={PartTitle {}}>{t.page_upload_csv()}</h2>
            <form class={Upload} method="post" action={url::Imports::default()} enctype="multipart/form-data">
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
                        <span class={(Hint, AddHint)}>{p.imports_add_hint()}</span>
                        <span class={(Hint, ReplaceHint)}>{p.imports_replace_hint()}</span>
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
                    <input
                        id="import-file"
                        type="file"
                        name={f.file}
                        accept=".csv,text/csv"
                        aria-describedby="import-csv-hint"
                    >
                </label>
                <div id="import-csv-hint">
                    <p class={(Hint, NativeHint)}>{t.page_csv_description()}</p>
                    <p class={(Hint, NativeHint)}>{p.imports_draft_hint()}</p>
                    <p class={(Hint, EbayHint)}>{t.page_ebay_hint()}</p>
                </div>
                // Open when it holds rows, so a refused paste is in view and its fix link lands on it.
                <Fold title={p.imports_paste_rows()} note={None} open={!u.csv_text.is_empty()}>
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
                    <p class={Hint}>{p.imports_file_or_rows()}</p>
                </Fold>
                <div class={Actions}>
                    <button
                        type="submit"
                        class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }}
                        disabled={screen.location_writes_wait()}
                    >
                        {t.page_validate_import()}
                    </button>
                    <a class={Button { variant: ButtonVariant::Ghost, size: ButtonSize::Md }} href={url::ImportTemplate} download>
                        {t.page_download_native_template()}
                    </a>
                    <a class={Button { variant: ButtonVariant::Ghost, size: ButtonSize::Md }} href={url::ImportExport} download>
                        {t.page_export_current_inventory()}
                    </a>
                </div>
            </form>
        </section>
    }
}

/// A batch's review: the rows that need the seller, Commit, the rows and their pages.
#[component(css = ImportsPage)]
fn Review<'a>(
    t: ImportsMsg,
    p: Pilot,
    m: InventoryMsg,
    screen: &'a ImportsScreen,
    detail: &'a crate::api::ImportBatchDetail,
) -> impl Render {
    let batch = &detail.batch;
    let open = unresolved(detail);
    let ready = commit_ready(detail);
    let shown = detail.rows.len() as u64;
    let previous = (screen.offset > 0).then(|| batch_href(&batch.batch_id, screen.offset.saturating_sub(100)));
    let next = (screen.offset + shown < batch.total_count).then(|| batch_href(&batch.batch_id, screen.offset + 100));
    html! {
        <section
            class={(Section, Surface { elevation: Elevation::Flush })}
            aria-labelledby="import-review-title"
            data-surface-role="imports-review"
        >
            <h2 id="import-review-title" class={PartTitle {}}>{t.page_review_batch()}</h2>
            if let Some(first) = open.first() {
                <div class={(Callout::WARNING, Attention)}>
                    <p class={Strong}>
                        if open.len() == 1 { {p.imports_row_needs_you()} } else { {t.page_rows_need_you(open.len())} }
                    </p>
                    <p class={Muted}>{t.page_resolve_rows_in_place()}</p>
                    <p>
                        <a
                            class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }}
                            href={resolve_href(&batch.batch_id, screen.offset, Some(&first.row_id))}
                        >
                            {t.page_resolve_rows()}
                        </a>
                    </p>
                </div>
            }
            if let Some(count) = ready {
                <div class={(Card, Commit)}>
                    <div class={Next}>
                        <p class={Strong}>
                            if count == 1 { {p.imports_accepted_row_ready()} } else { {t.page_accepted_rows_ready(count)} }
                        </p>
                        <p class={Muted}>{mode_effect(p, &batch.quantity_mode)}</p>
                        if detail.unpriced_count > 0 {
                            <p class={Muted} data-unpriced>{p.imports_unpriced(detail.unpriced_count)}</p>
                        }
                        if batch.committed_count == 0 && !screen.writes_wait() {
                            <p class={Muted}>{t.page_review_row_outcomes_before_creating()}</p>
                        }
                    </div>
                    <form method="post" action={url::ImportCommit { batch: &batch.batch_id }}>
                        {SubmitKey::field(CommitFields::FIELDS.attempt)}
                        // Rows that need the seller come first: while there are any, Fix rows is the
                        // page's one filled button and this is the lesser choice beside it.
                        <button
                            type="submit"
                            class={Button {
                                variant: if open.is_empty() { ButtonVariant::Primary } else { ButtonVariant::Outline },
                                size: ButtonSize::Md,
                            }}
                            disabled={screen.writes_wait()}
                        >
                            {t.page_commit_accepted_rows()}
                        </button>
                    </form>
                </div>
            } else if batch.committed_count > 0 {
                <div class={(Card, Commit)} data-imported>
                    <div class={Next}>
                        <p class={Strong}>{p.imports_imported(batch.committed_count)}</p>
                        if batch.rejected_count > 0 {
                            <p class={Muted}>{upload_again(p, &batch.quantity_mode)}</p>
                        }
                    </div>
                    <p class={Actions}>
                        <a
                            class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                            href={url::Inventory::default()}
                        >
                            {p.imports_view_inventory()}
                        </a>
                        if detail.rows.iter().any(|row| row.committed_listing_id.is_some()) {
                            <a class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }} href={drafts()}>
                                {p.imports_see_drafts()}
                            </a>
                        }
                    </p>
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
                            <th scope="col">{p.imports_item()}</th>
                            <th scope="col">{t.page_status()}</th>
                            <th scope="col" class={End}>{t.page_quantity()}</th>
                            <th scope="col">{t.page_listing_draft()}</th>
                            <th scope="col">{t.page_errors_and_outcomes()}</th>
                        </tr>
                    </thead>
                    <tbody>
                        for row in &detail.rows {
                            <Row t={t} p={p} m={m} row={row} batch={batch} offset={screen.offset} />
                        }
                    </tbody>
                </table>
            }
            if previous.is_some() || next.is_some() {
                <nav class={Actions} aria-label={p.imports_rows()}>
                    if let Some(href) = &previous {
                        <a class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }} href={href}>
                            {t.import_rows_previous()}
                        </a>
                    }
                    if let Some(href) = &next {
                        <a class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }} href={href}>
                            {t.import_rows_next()}
                        </a>
                    }
                </nav>
            }
        </section>
    }
}

/// The quantity the seller's row gives.
fn source_quantity(t: ImportsMsg, row: &ImportRow) -> String {
    row.set_quantity.or(row.quantity_delta).or(row.total_quantity).map_or_else(|| t.page_not_set().to_owned(), |q| q.to_string())
}

/// Those that say something, in one line.
fn line(parts: &[Option<&str>]) -> Option<String> {
    let said: Vec<_> = parts.iter().flatten().map(|part| part.trim()).filter(|part| !part.is_empty()).collect();
    (!said.is_empty()).then(|| said.join(" \u{b7} "))
}

/// The matched item's name, once Inventory has it.
fn item_name(row: &ImportRow) -> Option<&str> {
    row.item_title.as_deref().filter(|title| !title.trim().is_empty())
}

/// What a row is. The matched item's name leads, with its language and what tells it from the card's
/// other printings and conditions, and the seller's own text follows, so a wrong match shows. Without
/// a name the seller's text stands alone. A catalog id is never shown. `check`: a connector's check,
/// whose text is the seller's TCGplayer listing.
#[component(css = ImportsPage)]
fn RowItem<'a>(t: ImportsMsg, p: Pilot, m: InventoryMsg, row: &'a ImportRow, check: bool) -> impl Render {
    let subtitle = row.item_subtitle.as_deref();
    // Some subtitles already say the printing.
    let said = subtitle.unwrap_or_default().to_lowercase();
    let printing = row.card_variant.as_deref().filter(|printing| !said.contains(&printing.trim().to_lowercase()));
    let options = options_text(row.product_summary.as_deref());
    let which = line(&[subtitle, printing, options.as_deref()]);
    let source = row.external_reference.as_ref();
    let words = line(&[source.and_then(|r| r.display_name.as_deref())])
        .or_else(|| line(&[row.seller_sku.as_deref(), row.row_note.as_deref()]));
    // An `account` reference is how Inventory remembers the seller's own SKU, not a marketplace listing.
    let reference = source.filter(|r| r.provider_key != "account");
    let key = reference.map(|r| r.external_key.as_str());
    html! {
        if let Some(title) = item_name(row) {
            <span class={Strong}>
                {title}
                if let Some(code) = &row.item_language_code {
                    {" "}
                    <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{language(m, code)}</span>
                }
            </span>
            if let Some(which) = &which {
                <span class={Small}>{which}</span>
            }
            if let Some(words) = &words {
                <span class={Small}>
                    if check { {p.imports_shadow_own_words(words)} } else { {p.imports_own_words(words)} }
                </span>
            }
        } else {
            <span class={Strong}>{words.as_deref().or(key).unwrap_or(t.page_native_row())}</span>
        }
        if let Some(r) = reference {
            <span class={Small}>
                {t.page_external_reference(crate::text::imports_msg::PageExternalReference {
                    provider: provider(t, &r.provider_key),
                    key: &r.external_key,
                })}
            </span>
        }
    }
}

#[component(css = ImportsPage)]
fn Row<'a>(t: ImportsMsg, p: Pilot, m: InventoryMsg, row: &'a ImportRow, batch: &'a ImportBatch, offset: u64) -> impl Render {
    let quantity = source_quantity(t, row);
    let (tone, state) = row_state(p, row);
    let resolve = row.needs_seller;
    let priced = row.listing_price_amount.as_deref().is_some_and(|amount| !amount.is_empty());
    let listing = row.committed_inventory_item_id.as_deref().filter(|_| row.committed_listing_id.is_none());
    let fix = t.page_resolve_import_row(row.row_number).to_string();
    let fix = item_name(row).map_or_else(|| fix.clone(), |name| format!("{fix}, {name}"));
    html! {
        <tr class={Line} data-review={resolve.then_some("")}>
            <td data-label={t.page_row()}>{row.row_number}</td>
            <td data-label={p.imports_item()}>
                <RowItem t={t} p={p} m={m} row={row} check={false} />
                if row.product_id.is_none() && row.item_title.is_none() {
                    <span class={Small}>{t.page_product_unresolved()}</span>
                }
            </td>
            <td data-label={t.page_status()}>
                <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{state}</span>
            </td>
            <td data-label={t.page_quantity()} class={End}>
                <span>{quantity}</span>
                if row.quantity_mode != batch.quantity_mode {
                    <span class={Small}>{mode(t, &row.quantity_mode)}</span>
                }
            </td>
            <td data-label={t.page_listing_draft()}>
                if priced {
                    <span>{money(t, row.listing_price_amount.as_deref(), row.listing_price_currency_code.as_deref())}</span>
                }
                match row.listing_quantity_cap {
                    Some(cap) => {
                        <span class={Small}>{t.page_cap_quantity(cap)}</span>
                    }
                    None => {
                        <span class={Small}>{t.page_no_draft()}</span>
                    }
                }
            </td>
            <td data-label={t.page_errors_and_outcomes()}>
                if !row.validation_errors.is_empty() {
                    for message in &row.validation_errors {
                        <span class={Small}>{message}</span>
                    }
                    // A problem with no Fix beside it is one this page cannot put right.
                    if !resolve && !matches!(row.status.as_str(), "accepted" | "committed") {
                        <span class={Small}>{p.imports_row_fix_in_file()}</span>
                    }
                } else if row.committed_inventory_item_id.is_none() && row.committed_listing_id.is_none() {
                    // Imported without an item: a count of 0 for something not stocked there.
                    <span class={Small}>
                        {if row.status == "committed" { p.imports_nothing_to_change() } else { t.page_no_outcome_yet() }}
                    </span>
                } else {
                    if row.committed_listing_id.is_some() {
                        <span class={Small}>{p.imports_draft_started()}</span>
                    }
                    if let Some(item) = &row.committed_inventory_item_id {
                        <a
                            class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Sm }}
                            href={url::StockItem { id: item, place: Default::default(), check: Default::default() }}
                        >
                            {p.imports_view_stock()}
                        </a>
                    }
                    if let Some(item) = listing {
                        <a
                            class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Sm }}
                            href={format!("{}?inventoryItemId={}", url::NewListing.href(), segment(item))}
                        >
                            {t.list_create_listing()}
                        </a>
                    }
                }
                if resolve {
                    <a
                        class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Sm }}
                        href={resolve_href(&batch.batch_id, offset, Some(&row.row_id))}
                        aria-label={fix}
                    >
                        {t.page_resolve_row()}
                    </a>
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
    clock: Clock,
    m: InventoryMsg,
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
    let errors = batch.rejected_count.saturating_sub(held);
    // The listings are open when the address asks for them or is on one of their later pages.
    let listed = screen.listings_open || screen.offset > 0;
    let listings_title = p.imports_shadow_listings(&batch.total_count.to_string()).to_string();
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
            class={(Overview, Surface { elevation: Elevation::Process })}
            aria-labelledby="import-check-title"
            data-surface-role="imports-check"
        >
            <div class={BatchHead}>
                <h2 id="import-check-title" class={PartTitle {}}>{p.imports_shadow_title()}</h2>
                <span class={Small}>{p.imports_shadow_checked(&clock.moment(&shadow.captured_at))}</span>
            </div>
            <div class={Callout::INFO}>
                <p class={Strong}>{p.imports_shadow_nothing_applied()}</p>
                <p class={Muted}>{p.imports_shadow_explain()}</p>
            </div>
            if !live {
                <div class={Callout::WARNING}>
                    <p class={Strong}>{p.imports_shadow_replaced()}</p>
                    <p>
                        <a
                            class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Sm }}
                            href={url::Imports::default()}
                        >
                            {p.imports_shadow_recent()}
                        </a>
                    </p>
                </div>
            }
            if let Some((title, hint)) = incomplete {
                <div class={Callout::WARNING} data-check="incomplete">
                    <p class={Strong}>{title}</p>
                    <p class={Muted}>{hint}</p>
                    // A later check is a new batch: the recent imports are where it shows up.
                    if live {
                        <p>
                            <a
                                class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Sm }}
                                href={url::Imports::default()}
                            >
                                {p.imports_shadow_recent()}
                            </a>
                        </p>
                    }
                </div>
            } else if !done && live {
                <div class={Callout::INFO}>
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
            <div class={(Callout::WARNING, Attention, Stacked)}>
                <p class={Strong}>{p.imports_shadow_held(held)}</p>
                <p class={Muted}>{p.imports_shadow_held_hint()}</p>
                <p>
                    <a class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }} href={url::SkuReview::default()}>
                        {p.imports_shadow_review()}
                    </a>
                </p>
            </div>
        }
        if done && live && errors > 0 {
            <div class={Callout::DANGER} data-check="errors">
                <p class={Strong}>{p.imports_shadow_errors_title(errors)}</p>
                <p class={Muted}>{p.imports_shadow_errors_hint()}</p>
                if !listed {
                    <p>
                        <a
                            class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Sm }}
                            href={listings_href(&batch.batch_id, screen.offset)}
                        >
                            {p.imports_shadow_errors_show()}
                        </a>
                    </p>
                }
            </div>
        }
        if done && batch.total_count > 0 {
            <Fold title={&listings_title} note={None} open={listed}>
                <table class={Table}>
                    <thead>
                        <tr>
                            <th scope="col">{t.page_row()}</th>
                            <th scope="col">{p.imports_shadow_listing()}</th>
                            <th scope="col" class={End}>{t.page_quantity()}</th>
                            <th scope="col">{p.imports_shadow_outcome()}</th>
                        </tr>
                    </thead>
                    <tbody>
                        for row in &detail.rows {
                            <CheckRow t={t} p={p} m={m} row={row} live={live} />
                        }
                    </tbody>
                </table>
                if previous.is_some() || next.is_some() {
                    <nav class={Actions} aria-label={p.imports_rows()}>
                        if let Some(href) = &previous {
                            <a class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }} href={href}>
                                {t.import_rows_previous()}
                            </a>
                        }
                        if let Some(href) = &next {
                            <a class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }} href={href}>
                                {t.import_rows_next()}
                            </a>
                        }
                    </nav>
                }
            </Fold>
        }
    }
}

/// A listing in a connector's check, read-only: what it is and what would happen, with Inventory's reasons kept in view. A held listing in the latest check links
/// to the TCGplayer listings review; one in a replaced check does not.
#[component(css = ImportsPage)]
fn CheckRow<'a>(t: ImportsMsg, p: Pilot, m: InventoryMsg, row: &'a ImportRow, live: bool) -> impl Render {
    let quantity = source_quantity(t, row);
    let held = row.held_for_review();
    let (tone, outcome) = match row.status.as_str() {
        "accepted" | "committed" => (BadgeTone::Success, p.imports_shadow_row_matched()),
        _ if held => (BadgeTone::Warning, p.imports_shadow_row_held()),
        _ => (BadgeTone::Destructive, p.imports_shadow_row_error()),
    };
    html! {
        <tr class={Line} data-review={(held && live).then_some("")}>
            <td data-label={t.page_row()}>{row.row_number}</td>
            <td data-label={p.imports_shadow_listing()}>
                <RowItem t={t} p={p} m={m} row={row} check={true} />
            </td>
            <td data-label={t.page_quantity()} class={End}>{quantity}</td>
            <td data-label={p.imports_shadow_outcome()}>
                <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{outcome}</span>
                for message in &row.validation_errors {
                    <span class={Small}>{message}</span>
                }
                if held && live {
                    <a class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Sm }} href={url::SkuReview::default()}>
                        {p.imports_shadow_review()}
                    </a>
                }
            </td>
        </tr>
    }
}

/// The recent imports, each with Open.
#[component(css = ImportsPage)]
fn Recent<'a>(t: ImportsMsg, p: Pilot, clock: Clock, batches: &'a [ImportBatch]) -> impl Render {
    html! {
        <section
            class={(Section, Surface { elevation: Elevation::Flush })}
            aria-labelledby="import-recent-title"
            data-surface-role="imports-recent"
        >
            <h2 id="import-recent-title" class={PartTitle {}}>{t.page_recent_imports()}</h2>
            if batches.is_empty() {
                <EmptyState title={t.page_no_imports_yet()}>
                    <p class={Muted}>{t.page_upload_csv_to_start()}</p>
                </EmptyState>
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
                                    <span class={Strong}>{named(t, p, batch)}</span>
                                    <span class={Small}>{clock.moment(&batch.updated_at)}</span>
                                </td>
                                <td data-label={t.page_status()}>
                                    match &batch.connector_shadow {
                                        Some(shadow) => {
                                            <span
                                                class={Badge {
                                                    tone: if counted(batch) { BadgeTone::Warning } else { BadgeTone::Neutral },
                                                    emphasis: BadgeEmphasis::Soft,
                                                }}
                                            >
                                                {match check_state(batch) {
                                                    _ if shadow.superseded => p.imports_shadow_badge_replaced(),
                                                    CheckState::Reading => p.imports_shadow_badge_checking(),
                                                    CheckState::Partial | CheckState::Unfinished => p.imports_shadow_badge_incomplete(),
                                                    CheckState::Done => p.imports_shadow_badge(),
                                                }}
                                            </span>
                                        }
                                        None => {
                                            let (tone, state) = batch_state(p, batch, false);
                                            <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{state}</span>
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
                                    <a
                                        class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Sm }}
                                        href={batch_href(&batch.batch_id, 0)}
                                        aria-label={p.imports_open_named(&[named(t, p, batch), &clock.moment(&batch.updated_at)].join(", "))}
                                        data-reload
                                    >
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

/// What a recent import is called: where its file came from, or the check nobody started by hand.
fn named(t: ImportsMsg, p: Pilot, batch: &ImportBatch) -> &'static str {
    if batch.connector_shadow.is_some() { p.imports_shadow_source() } else { source(t, &batch.source_key) }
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
    let quantity = source_quantity(t, row);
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
                <h2 id="import-fix-title" class={PartTitle {}}>{t.page_resolve_import_row(row.row_number)}</h2>
                <a ref={back} class={Button { variant: ButtonVariant::Ghost, size: ButtonSize::Sm }} href={&close}>
                    {t.page_close()}
                </a>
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
                    <dt>{p.imports_item()}</dt>
                    <dd>
                        <RowItem t={t} p={p} m={m} row={row} check={false} />
                    </dd>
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
                        class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }}
                        formaction={url::ImportResolve { batch, row: &row.row_id }}
                        disabled={!ready}
                    >
                        {t.page_apply_row_fix()}
                    </button>
                    <a class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }} href={&close}>{t.page_close()}</a>
                </p>
            </form>
        </dialog>
    }
}

#[derive(Id)]
pub struct FixDialogId;

#[derive(Id)]
pub struct FixFormId;
