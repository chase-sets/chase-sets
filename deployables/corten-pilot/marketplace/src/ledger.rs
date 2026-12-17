//! Inventory's read-only comparison. The platform owns admission, matching and completeness.
use crate::{
    api::Method,
    app::{MANAGE, Shared, read_failed, url},
    auth::{Seller, Viewer},
    items::Raw,
    listing_new::first,
    recovery::valid_attempt,
    text::{Pilot, pilot},
    uploads,
    views::Layout,
};
use corten::{
    Relay, SubmitKey,
    http::{Body, HeaderMap, StatusCode, header},
    i18n::{Currency, DateStyle, parse_timestamp},
    prelude::*,
};
use platform::ui::button::{Button, ButtonSize, ButtonVariant};
use serde::Deserialize;

const API: &str = "/api/inventory/switching-tools";

#[derive(Fields)]
pub struct ActivateFields {
    pub run_id: String,
    #[serde(default)]
    pub old_writer_stopped: bool,
    pub stopped_at: Option<String>,
}

#[derive(Fields)]
pub struct FenceFields {
    pub shadow_batch_id: String,
}

#[derive(Clone, Debug, Default, Deserialize, Route)]
#[route(query)]
pub struct Place {
    pub run: Option<String>,
    pub offset: Option<u32>,
    pub group_offset: Option<u32>,
}

#[derive(Fields)]
#[allow(dead_code)]
struct UploadFields {
    file: String,
    attempt: Option<SubmitKey>,
}

#[derive(Deserialize)]
struct Receipt {
    run: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    status: String,
    run: Option<String>,
    source: Option<String>,
    as_of: Option<String>,
    source_kind: Option<String>,
    imported_at: Option<String>,
    pending_edits: Option<u64>,
    staged: Option<u64>,
    expected: Option<u64>,
    next_part: Option<u64>,
    parts: Option<u64>,
    comparison: Option<Comparison>,
    excluded_units: Option<u64>,
    history: Option<History>,
}
#[derive(Deserialize)]
struct History {
    orders: u64,
    pending: u64,
    receipts: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Comparison {
    units: Units,
    sold_out_unlinked: Option<SoldOutUnlinked>,
    difference_count: u64,
    differences: Vec<Difference>,
    groups: Vec<Group>,
    next: Option<u32>,
    previous: Option<u32>,
    offset: u32,
    group_offset: u32,
    next_group: Option<u32>,
    previous_group: Option<u32>,
}
#[derive(Deserialize)]
struct SoldOutUnlinked {
    count: u64,
    examples: Vec<String>,
}
#[derive(Deserialize)]
struct Units {
    #[serde(default)]
    unresolved: u64,
    #[serde(rename = "agreeingUnits")]
    agreeing_units: u64,
    expected: u64,
    available: i64,
}
#[derive(Deserialize)]
struct Difference {
    reason: String,
    item: Option<String>,
    title: Option<String>,
    printing: Option<String>,
    language: Option<String>,
    #[serde(default)]
    options: Vec<String>,
    sku: Option<String>,
    location: String,
    expected: Option<u64>,
    available: Option<i64>,
    price: Option<String>,
    currency: Option<String>,
}
#[derive(Deserialize)]
struct Group {
    game: String,
    form: String,
    language: String,
    location: String,
    currency: String,
    expected: u64,
    available: i64,
}

pub(crate) async fn page(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::Ledger>,
) -> HtmlResult {
    render(&req, &viewer, &config, &headers, route.place, None).await
}

pub(crate) async fn template(
    _req: Req,
    Caller(Seller(_)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
) -> corten::Result<Relay> {
    let caller = config.platform.caller(&headers, config.proto, None);
    let response = caller
        .request(Method::GET, &format!("{API}/template.csv"), "inventory")
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| corten::Error::new(e).with_status(StatusCode::BAD_GATEWAY))?;
    let mut kept = HeaderMap::new();
    kept.insert(header::CONTENT_TYPE, "text/csv; charset=utf-8".parse().unwrap());
    kept.insert(header::CONTENT_DISPOSITION, "attachment; filename=inventory-ledger.csv".parse().unwrap());
    let bytes = response.bytes().await.map_err(|e| corten::Error::new(e).with_status(StatusCode::BAD_GATEWAY))?;
    Ok(Relay::new(StatusCode::OK, kept, Body::from(bytes)))
}

#[derive(Deserialize)]
struct Refusal {
    error: Problem,
}
#[derive(Deserialize)]
struct Problem {
    reason: String,
    row: Option<u64>,
    part: Option<u64>,
    records: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct CutoverRefusal {
    error: CutoverProblem,
}

#[derive(Deserialize)]
struct CutoverProblem {
    drift: Option<Vec<CutoverDrift>>,
}

#[derive(Deserialize)]
struct CutoverDrift {
    sku: Option<String>,
}
fn problem(t: Pilot, detail: Problem) -> String {
    let fix = match detail.reason.as_str() {
        "portal-header" => t.ledger_portal_header(),
        "portal-empty" => t.ledger_portal_empty(),
        "portal-row" => t.ledger_portal_row(),
        "file-limit" => t.ledger_portal_limit(),
        "ledger-limit" => t.ledger_ledger_limit(),
        "out-of-order" => return t.ledger_order_fix(detail.part.unwrap_or(1)).to_string(),
        "counts" => return t.ledger_counts_fix(detail.part.unwrap_or(1)).to_string(),
        "changed" => return t.ledger_changed_fix(&detail.records.unwrap_or_default().join(", ")).to_string(),
        "duplicate" if detail.records.as_ref().is_some_and(|r| !r.is_empty()) => {
            return t.ledger_duplicates(&detail.records.unwrap_or_default().join(", ")).to_string();
        }
        "quantity" => t.ledger_quantity_fix(),
        "date" => t.ledger_date_fix(),
        "price" => t.ledger_price_fix(),
        "cost" => t.ledger_cost_fix(),
        "identity" => t.ledger_identity_fix(),
        "export" | "export-conflict" => t.ledger_export_fix(),
        "duplicate" => t.ledger_duplicate_fix(),
        "run-limit" => t.ledger_limit(),
        "header" => t.ledger_invalid(),
        _ => t.ledger_conflict(),
    };
    if let Some(line) = detail.row {
        return t.ledger_row(pilot::LedgerRow { line, fix }).to_string();
    }
    fix.to_owned()
}

pub(crate) async fn upload(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    upload: corten::Upload<Raw>,
) -> HtmlResult {
    let f = UploadFields::FIELDS;
    let posted = uploads::read(upload, crate::imports::LIMITS).await;
    let too_large = matches!(&posted, Err(corten::UploadError::TooLarge { .. }))
        || posted.as_ref().is_ok_and(|p| p.over == Some(uploads::Over::FileTooLarge));
    let file = posted.ok().and_then(|p| {
        let attempt = first(&p.fields, f.attempt.as_str());
        if p.over.is_some() || !valid_attempt(&attempt) {
            return None;
        }
        p.files.into_iter().find(|file| file.field == f.file.as_str() && !file.bytes.is_empty()).map(|file| (attempt, file.bytes))
    });
    let t: Pilot = req.t();
    let mut outcome = Err(if too_large { t.ledger_upload_limit() } else { t.ledger_invalid() }.to_owned());
    let mut place = Place::default();
    if let Some((attempt, bytes)) = file {
        let caller = config.platform.caller(&headers, config.proto, None);
        let response = caller
            .request(Method::POST, API, "inventory")
            .header("Content-Type", "text/csv")
            .header("Inventory-Mutation-Attempt", attempt)
            .body(bytes)
            .send()
            .await;
        match response {
            Ok(r) if r.status().is_success() => match r.json::<Receipt>().await {
                Ok(receipt) => {
                    place.run = Some(receipt.run);
                    outcome = Ok(t.ledger_success().to_owned());
                }
                Err(error) => return read_failed(&req, Some(&viewer), error.into(), None),
            },
            Ok(r) if r.status() == StatusCode::PAYLOAD_TOO_LARGE => outcome = Err(t.ledger_upload_limit().to_owned()),
            Ok(r) if matches!(r.status().as_u16(), 400 | 409 | 415) => {
                if let Ok(refusal) = r.json::<Refusal>().await {
                    outcome = Err(problem(t, refusal.error));
                }
            }
            Ok(r) => {
                return read_failed(
                    &req,
                    Some(&viewer),
                    crate::api::ApiError::Status { status: r.status(), code: None, message: String::new() },
                    None,
                );
            }
            Err(error) => return read_failed(&req, Some(&viewer), error.into(), None),
        }
    }
    render(&req, &viewer, &config, &headers, place, Some(outcome)).await
}

pub(crate) async fn activate(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Form(input): Form<ActivateFields>,
) -> HtmlResult {
    let caller = config.platform.caller(&headers, config.proto, None);
    let body = serde_json::json!({
        "runId": input.run_id,
        "oldWriterStopped": input.old_writer_stopped,
        "stoppedAt": input.stopped_at,
    });
    let t: Pilot = req.t();
    let result = caller.request(Method::POST, &format!("{API}/activate"), "inventory").json(&body).send().await;
    let notice = match result {
        Ok(response) if response.status().is_success() => Ok(t.ledger_cutover_started().to_owned()),
        Ok(_response) => Err(t.ledger_cutover_refused().to_owned()),
        Err(_) => Err(t.ledger_cutover_unavailable().to_owned()),
    };
    render(&req, &viewer, &config, &headers, Place { run: Some(input.run_id), ..Place::default() }, Some(notice)).await
}

pub(crate) async fn fence(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Form(input): Form<FenceFields>,
) -> HtmlResult {
    let caller = config.platform.caller(&headers, config.proto, None);
    let body = serde_json::json!({ "shadowBatchId": input.shadow_batch_id });
    let t: Pilot = req.t();
    let result = caller.request(Method::POST, &format!("{API}/fence"), "inventory").json(&body).send().await;
    let notice = match result {
        Ok(response) if response.status().is_success() => Ok(t.ledger_cutover_active().to_owned()),
        Ok(response) => {
            let drift = response
                .json::<CutoverRefusal>()
                .await
                .ok()
                .and_then(|body| body.error.drift)
                .unwrap_or_default()
                .into_iter()
                .filter_map(|entry| entry.sku)
                .collect::<Vec<_>>();
            if drift.is_empty() {
                Err(t.ledger_cutover_refused().to_owned())
            } else {
                Err(t.ledger_cutover_drift(&drift.join(", ")).to_string())
            }
        }
        Err(_) => Err(t.ledger_cutover_unavailable().to_owned()),
    };
    render(&req, &viewer, &config, &headers, Place::default(), Some(notice)).await
}

async fn render(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    place: Place,
    notice: Option<Result<String, String>>,
) -> HtmlResult {
    let caller = config.platform.caller(headers, config.proto, None);
    let mut path = format!("{API}?offset={}&groupOffset={}", place.offset.unwrap_or(0), place.group_offset.unwrap_or(0));
    if let Some(run) = place.run {
        if !valid_attempt(&run) {
            return Err(corten::Error::new(std::io::Error::other("invalid import")).with_status(StatusCode::BAD_REQUEST));
        }
        path.push_str(&format!("&run={run}"));
    }
    let page = match caller.read::<Summary>(&path, "inventory").await {
        Ok(page) => page,
        Err(error) => return read_failed(req, Some(viewer), error, None),
    };
    let t: Pilot = req.t();
    let can_upload = viewer.actor.can(MANAGE);
    let status = if matches!(notice, Some(Err(_))) { StatusCode::UNPROCESSABLE_ENTITY } else { StatusCode::OK };
    if let Some(action) = req.action() {
        return action
            .patch_with_status(status, html! { <LedgerPage t={t} page={&page} notice={notice} can_upload={can_upload} /> });
    }
    req.page_with_status(
        status,
        html! {
            <Layout req={req} viewer={Some(viewer)} title={t.ledger_title()} head="">
                <LedgerPage t={t} page={&page} notice={notice} can_upload={can_upload} />
            </Layout>
        },
    )
}

fn at(page: &Summary, offset: u32, group_offset: u32) -> url::Ledger {
    url::Ledger { place: Place { run: page.run.clone(), offset: Some(offset), group_offset: Some(group_offset) } }
}
fn label(t: Pilot, reason: &str) -> &'static str {
    match reason {
        "duplicate" => t.ledger_duplicate(),
        "quantity" => t.ledger_quantity(),
        "extra" => t.ledger_extra(),
        _ => t.ledger_unresolved(),
    }
}
fn variant(t: Pilot, row: &Difference) -> String {
    let language = row.language.as_deref().map(|code| match code.to_ascii_lowercase().as_str() {
        "en" => t.ledger_en(),
        "ja" => t.ledger_ja(),
        "fr" => t.ledger_fr(),
        "de" => t.ledger_de(),
        "it" => t.ledger_it(),
        "es" => t.ledger_es(),
        "zh" => t.ledger_zh(),
        "ko" => t.ledger_ko(),
        "pt" => t.ledger_pt(),
        _ => code,
    });
    row.options.iter().map(String::as_str).chain(language).collect::<Vec<_>>().join(" · ")
}
fn price(t: Pilot, row: &Difference) -> String {
    match (row.price.as_deref().and_then(platform::money::decimal), row.currency.as_deref().and_then(Currency::parse)) {
        (Some(amount), Some(currency)) => t.money(amount, currency).to_string(),
        (Some(_), None) => {
            format!("{} {}", row.price.as_deref().unwrap_or_default(), row.currency.as_deref().unwrap_or_default())
        }
        _ => t.ledger_unpriced().to_owned(),
    }
}

#[derive(Id)]
pub struct LedgerId;

#[component(css)]
pub fn LedgerPage<'a>(t: Pilot, page: &'a Summary, notice: Option<Result<String, String>>, can_upload: bool) -> impl Patch {
    let f = UploadFields::FIELDS;
    let portal = page.source_kind.as_deref() == Some("tcgplayer-file");
    let expected_label = if portal { t.ledger_portal_expected() } else { t.ledger_expected() };
    html! {
        <section id={LedgerId} class={Page}>
            <a href={url::Imports::default()}>{t.ledger_back()}</a>
            <h1>{t.ledger_title()}</h1>
            if let Some(Err(message)) = &notice { <strong role="alert">{message}</strong> }
            if let Some(Ok(message)) = &notice {
                <p role="status">{if portal {t.ledger_portal_success()}else{message.as_str()}}</p>
            }
            <div class={Panel}>
                <div class={Heading}>
                    <h2>
                        match page.status.as_str() {
                            "review" => { {t.ledger_review()} }
                            "matched" => { {t.ledger_matched()} }
                            "file-compared" => { {t.ledger_portal_done()} }
                            "no-baseline" => { {t.ledger_missing()} }
                            "partial" => {
                                {t.ledger_parts(pilot::LedgerParts{part:page.next_part.unwrap_or(0),parts:page.parts.unwrap_or(0)})}
                            }
                            _ => { {t.ledger_empty()} }
                        }
                    </h2>
                    if page.comparison.is_some() { <a href={at(page,0,0)}>{t.ledger_recheck()}</a> }
                </div>
                if let Some(time)=page.imported_at.as_deref().and_then(parse_timestamp) {
                    <p class={Muted}>{t.ledger_portal_date()} " " {t.date(time,DateStyle::Medium)}</p>
                } else if let (Some(source), Some(time)) = (&page.source, page.as_of.as_deref().and_then(parse_timestamp)) {
                    <p class={Muted}>{source} " · " {t.ledger_exported()} " " {t.date(time, DateStyle::Medium)}</p>
                }
                if let (Some(saved),Some(expected))=(page.staged.filter(|_| !portal),page.expected) {
                    <p>{t.ledger_saved(pilot::LedgerSaved{saved:t.number(saved),expected:t.number(expected)})}</p>
                }
                if let Some(c) = &page.comparison {
                    <dl class={Metrics}>
                        <div>
                            <dt>{expected_label}</dt>
                            <dd>{t.number(c.units.expected)}</dd>
                        </div>
                        <div>
                            <dt>{t.ledger_available()}</dt>
                            <dd>{t.number(c.units.available)}</dd>
                        </div>
                        <div>
                            <dt>{t.ledger_agree()}</dt>
                            <dd>
                                {t.ledger_agreement(pilot::LedgerAgreement{count:t.number(c.units.agreeing_units),total:t.number(c.units.expected)})}
                            </dd>
                        </div>
                        <div>
                            <dt>{t.ledger_attention()}</dt>
                            <dd>{t.number(c.difference_count)}</dd>
                        </div>
                    </dl>
                }
                if portal {
                    <p>{t.ledger_portal_scope()}</p>
                    if let Some(count)=page.comparison.as_ref().map(|c|c.units.unresolved).filter(|n| *n>0) {
                        <p>{t.ledger_portal_unmatched(t.number(count))}</p>
                    }
                    if let Some(count)=page.pending_edits.filter(|n| *n>0) { <p>{t.ledger_portal_pending(t.number(count))}</p> }
                }
                <p>{t.ledger_warning()}</p>
                if let Some(count) = page.excluded_units.filter(|n| *n > 0) {
                    <p class={Muted}>{t.ledger_excluded(t.number(count))}</p>
                }
                if page.comparison.is_some() { <p class={Muted}>{t.ledger_blocked()}</p> }
                if can_upload && page.status == "matched" {
                    <form method="post" action={url::LedgerActivate} data-patch>
                        <input type="hidden" name={ActivateFields::FIELDS.run_id} value={page.run.as_deref().unwrap_or("")}>
                        <label>
                            <input type="checkbox" name={ActivateFields::FIELDS.old_writer_stopped} value="true" required>
                            <span>{t.ledger_old_writer_stopped()}</span>
                        </label>
                        <button type="submit" class={Button{variant:ButtonVariant::Primary,size:ButtonSize::Md}}>
                            {t.ledger_activate()}
                        </button>
                    </form>
                }
            </div>
            if let Some(c) = &page.comparison {
                if !c.differences.is_empty() { <h2>{t.ledger_differences()}</h2> }
                for row in &c.differences {
                    <article class={Row}>
                        <div>
                            if let Some(title) = &row.title { <strong>{title}</strong> }
                            <p>{row.sku.as_deref().unwrap_or(t.ledger_unlinked())}</p>
                            if let Some(printing) = &row.printing { <p class={Muted}>{printing}</p> }
                            <p class={Muted}>{variant(t,row)}</p>
                            <p class={Muted}>{if portal {t.ledger_portal_locations()}else{&row.location}}</p>
                        </div>
                        <div class={Action}>
                            <strong>
                                {match (portal,row.reason.as_str()) {
                                    (true,"duplicate")=>t.ledger_portal_duplicate(),
                                    (true,"unresolved")=>t.ledger_portal_unlinked(),
                                    _=>label(t,&row.reason),
                                }}
                            </strong>
                            if row.reason=="duplicate" {
                                <p>{if portal {t.ledger_portal_fix()}else{t.ledger_deduplicate()}}</p>
                            } else if let Some(id) = &row.item {
                                <p>
                                    <a href={url::StockItem{id,place:Default::default(),check:Default::default()}}>
                                        {t.ledger_check_item()}
                                    </a>
                                </p>
                            } else {
                                <p><a href={url::Inventory::default()}>{t.ledger_find()}</a></p>
                            }
                        </div>
                        <div>
                            <p class={Muted}>{expected_label}</p>
                            {row.expected.map_or_else(||t.ledger_unknown().to_owned(),|n|t.number(n).to_string())}
                        </div>
                        <div>
                            <p class={Muted}>{t.ledger_available()}</p>
                            {row.available.map_or_else(||t.ledger_unknown().to_owned(),|n|t.number(n).to_string())}
                        </div>
                        <div>
                            <p class={Muted}>{t.ledger_price()}</p>
                            {price(t,row)}
                        </div>
                    </article>
                }
                if let Some(group) = c.sold_out_unlinked.as_ref().filter(|g|g.count>0) {
                    <details class={Panel}>
                        <summary>{t.ledger_unlinked_sold(t.number(group.count))}</summary>
                        <p>{t.ledger_unlinked_note()}</p>
                        <p>{t.ledger_unlinked_examples(&group.examples.join(", "))}</p>
                    </details>
                }
                <details class={Panel} open={c.group_offset>0}>
                    <summary>{if portal {t.ledger_portal_totals()}else{t.ledger_totals()}}</summary>
                    for g in &c.groups {
                        <div class={GroupRow}>
                            <span>
                                if g.game.is_empty() && g.form.is_empty() && g.currency.is_empty() {
                                    {t.ledger_unclassified()}
                                } else {
                                    {[&g.game,&g.form,&g.language,&g.currency].into_iter().map(String::as_str).filter(|v|!v.is_empty()).collect::<Vec<_>>().join(" · ")}
                                }
                                if !portal { " · " {&g.location} }
                            </span>
                            <span>{expected_label} ": " {t.number(g.expected)}</span>
                            <span>{t.ledger_available()} ": " {t.number(g.available)}</span>
                        </div>
                    }
                    <nav class={Heading}>
                        if let Some(previous) = c.previous_group {
                            <a href={at(page,c.offset,previous)}>{t.ledger_previous_group()}</a>
                        }
                        if let Some(next) = c.next_group { <a href={at(page,c.offset,next)}>{t.ledger_next_group()}</a> }
                    </nav>
                </details>
                <nav class={Heading}>
                    if let Some(previous) = c.previous { <a href={at(page,previous,c.group_offset)}>{t.ledger_previous()}</a> }
                    if let Some(next) = c.next { <a href={at(page,next,c.group_offset)}>{t.ledger_next()}</a> }
                </nav>
                <details class={Panel}>
                    <summary>{t.ledger_scope()}</summary>
                    <p>{if portal {t.ledger_portal_basis()}else{t.ledger_basis()}}</p>
                    if let Some(h) = page.history.as_ref().filter(|_| !portal) {
                        <p>
                            {t.ledger_history(pilot::LedgerHistory{orders:t.number(h.orders),receipts:t.number(h.receipts),pending:t.number(h.pending)})}
                        </p>
                    }
                </details>
            }
            if can_upload {
                <details class={Panel} open={page.comparison.is_none() || matches!(notice,Some(Err(_)))}>
                    <summary>{if page.comparison.is_some(){t.ledger_new()}else{t.ledger_bring()}}</summary>
                    <form
                        method="post"
                        action={url::Ledger::default()}
                        enctype="multipart/form-data"
                        data-patch
                        class={UploadForm}
                    >
                        {SubmitKey::field(f.attempt)}
                        <p>{t.ledger_instructions()}</p>
                        <details>
                            <summary>{t.ledger_format()}</summary>
                            <a href={url::LedgerTemplate}>{t.ledger_template()}</a>
                            <p>{t.ledger_ledger_limit()}</p>
                            <p>{t.ledger_explain()}</p>
                            <p>{t.ledger_kinds()}</p>
                        </details>
                        <input type="file" name={f.file} accept=".csv,text/csv" required aria-label={t.ledger_file()}>
                        <button type="submit" class={Button{variant:ButtonVariant::Primary,size:ButtonSize::Md}}>
                            {t.ledger_upload()}
                        </button>
                    </form>
                </details>
            }
        </section>
    }
}
