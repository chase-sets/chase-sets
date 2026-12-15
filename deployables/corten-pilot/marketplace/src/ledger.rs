//! Inventory's read-only comparison. The platform owns admission, matching and completeness.
use crate::{
    api::Method,
    app::{MANAGE, Shared, read_failed, url},
    auth::{Seller, Viewer},
    items::Raw,
    listing_new::first,
    recovery::valid_attempt,
    text::{Pilot, pilot},
    uploads::{self, Limits},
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

#[derive(Clone, Debug, Default, Deserialize, Route)]
#[route(query)]
pub struct Place {
    pub run: Option<String>,
    pub offset: Option<u32>,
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
    staged: Option<u64>,
    expected: Option<u64>,
    next_part: Option<u64>,
    parts: Option<u64>,
    comparison: Option<Comparison>,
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
    difference_count: u64,
    differences: Vec<Difference>,
    groups: Vec<Group>,
    next: Option<u32>,
    previous: Option<u32>,
}
#[derive(Deserialize)]
struct Units {
    agree: u64,
    expected: u64,
    available: i64,
}
#[derive(Deserialize)]
struct Difference {
    reason: String,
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

pub(crate) async fn upload(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    upload: corten::Upload<Raw>,
) -> HtmlResult {
    let f = UploadFields::FIELDS;
    let posted = uploads::read(upload, Limits { file: 1048576, files: 1, whole: 1100000 }).await;
    let file = posted.ok().and_then(|p| {
        let attempt = first(&p.fields, f.attempt.as_str());
        if p.over.is_some() || !valid_attempt(&attempt) {
            return None;
        }
        p.files.into_iter().find(|file| file.field == f.file.as_str() && !file.bytes.is_empty()).map(|file| (attempt, file.bytes))
    });
    let t: Pilot = req.t();
    let mut outcome = Err(t.ledger_invalid());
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
                    outcome = Ok(t.ledger_success());
                }
                Err(error) => return read_failed(&req, Some(&viewer), error.into(), None),
            },
            Ok(r) if r.status().as_u16() == 409 => outcome = Err(t.ledger_conflict()),
            Ok(r) if matches!(r.status().as_u16(), 400 | 413 | 415) => {}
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

async fn render(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    place: Place,
    notice: Option<Result<&'static str, &'static str>>,
) -> HtmlResult {
    let caller = config.platform.caller(headers, config.proto, None);
    let mut path = format!("{API}?offset={}", place.offset.unwrap_or(0));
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

fn at(page: &Summary, offset: u32) -> url::Ledger {
    url::Ledger { place: Place { run: page.run.clone(), offset: Some(offset) } }
}
fn label(t: Pilot, reason: &str) -> &'static str {
    match reason {
        "duplicate" => t.ledger_duplicate(),
        "quantity" => t.ledger_quantity(),
        "extra" => t.ledger_extra(),
        _ => t.ledger_unresolved(),
    }
}
fn price(t: Pilot, row: &Difference) -> String {
    match (row.price.as_deref().and_then(platform::money::decimal), row.currency.as_deref().and_then(Currency::parse)) {
        (Some(amount), Some(currency)) => t.money(amount, currency).to_string(),
        _ => t.ledger_unpriced().to_owned(),
    }
}

#[derive(Id)]
pub struct LedgerId;

#[component(css)]
pub fn LedgerPage<'a>(
    t: Pilot,
    page: &'a Summary,
    notice: Option<Result<&'static str, &'static str>>,
    can_upload: bool,
) -> impl Patch {
    let f = UploadFields::FIELDS;
    html! {
        <section id={LedgerId} class={Page}>
            <a href={url::Imports::default()}>{t.ledger_back()}</a>
            <h1>{t.ledger_title()}</h1>
            if let Some(Err(message)) = notice { <strong role="alert">{message}</strong> }
            if let Some(Ok(message)) = notice { <p role="status">{message}</p> }
            <div class={Panel}>
                <div class={Heading}>
                    <h2>
                        match page.status.as_str() {
                            "review" => { {t.ledger_review()} }
                            "matched" => { {t.ledger_matched()} }
                            "no-baseline" => { {t.ledger_missing()} }
                            "partial" => {
                                {t.ledger_parts(pilot::LedgerParts{part:page.next_part.unwrap_or(0),parts:page.parts.unwrap_or(0)})}
                            }
                            _ => { {t.ledger_empty()} }
                        }
                    </h2>
                    if page.comparison.is_some() { <a href={at(page,0)}>{t.ledger_recheck()}</a> }
                </div>
                if let (Some(source), Some(time)) = (&page.source, page.as_of.as_deref().and_then(parse_timestamp)) {
                    <p class={Muted}>{source} " · " {t.ledger_exported()} " " {t.date(time, DateStyle::Medium)}</p>
                }
                if let (Some(saved),Some(expected))=(page.staged,page.expected) {
                    <p>{t.ledger_saved(pilot::LedgerSaved{saved,expected})}</p>
                }
                if let Some(c) = &page.comparison {
                    <dl class={Metrics}>
                        <div>
                            <dt>{t.ledger_expected()}</dt>
                            <dd>{c.units.expected}</dd>
                        </div>
                        <div>
                            <dt>{t.ledger_available()}</dt>
                            <dd>{c.units.available}</dd>
                        </div>
                        <div>
                            <dt>{t.ledger_agree()}</dt>
                            <dd>{c.units.agree}</dd>
                        </div>
                        <div>
                            <dt>{t.ledger_attention()}</dt>
                            <dd>{c.difference_count}</dd>
                        </div>
                    </dl>
                }
                <p>{t.ledger_warning()}</p>
                if page.comparison.is_some() { <p class={Muted}>{t.ledger_blocked()}</p> }
            </div>
            if let Some(c) = &page.comparison {
                if !c.differences.is_empty() { <h2>{t.ledger_differences()}</h2> }
                for row in &c.differences {
                    <article class={Row}>
                        <div>
                            <strong>{row.sku.as_deref().unwrap_or(t.ledger_unlinked())}</strong>
                            <p class={Muted}>{&row.location}</p>
                        </div>
                        <strong>{label(t,&row.reason)}</strong>
                        <div>
                            <p class={Muted}>{t.ledger_expected()}</p>
                            {row.expected.map_or_else(||t.ledger_unknown().to_owned(),|n|n.to_string())}
                        </div>
                        <div>
                            <p class={Muted}>{t.ledger_available()}</p>
                            {row.available.map_or_else(||t.ledger_unknown().to_owned(),|n|n.to_string())}
                        </div>
                        <div>
                            <p class={Muted}>{t.ledger_price()}</p>
                            {price(t,row)}
                        </div>
                    </article>
                }
                <details class={Panel}>
                    <summary>{t.ledger_totals()}</summary>
                    for g in &c.groups {
                        <div class={GroupRow}>
                            <span>
                                if g.game.is_empty() {
                                    {t.ledger_unclassified()}
                                } else {
                                    {&g.game} " · " {&g.form} " · " {&g.language} " · " {&g.currency}
                                }
                                " · " {&g.location}
                            </span>
                            <span>{t.ledger_expected()} ": " {g.expected}</span>
                            <span>{t.ledger_available()} ": " {g.available}</span>
                        </div>
                    }
                </details>
                <nav class={Heading}>
                    if let Some(previous) = c.previous { <a href={at(page,previous)}>{t.ledger_previous()}</a> }
                    if let Some(next) = c.next { <a href={at(page,next)}>{t.ledger_next()}</a> }
                </nav>
                <details class={Panel}>
                    <summary>{t.ledger_scope()}</summary>
                    <p>{t.ledger_basis()}</p>
                    if let Some(h) = &page.history {
                        <p>{t.ledger_history(pilot::LedgerHistory{orders:h.orders,receipts:h.receipts,pending:h.pending})}</p>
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
                        <a href={url::LedgerTemplate}>{t.ledger_template()}</a>
                        <details>
                            <summary>{t.ledger_format()}</summary>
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
