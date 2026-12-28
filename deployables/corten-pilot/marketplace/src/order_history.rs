//! Read-only order history. The Channels API decides progress, overlap and file admission.
use crate::{
    api::Method,
    app::{CHANNELS_MANAGE, ORDERS_MANAGE, Shared, read_failed, url},
    auth::{OrderSeller, Viewer},
    clock::Clock,
    items::Raw,
    listing_new::first,
    recovery::valid_attempt,
    text::{Pilot, pilot},
    uploads::{self, Limits},
    views::Layout,
};
use corten::{
    SubmitKey,
    http::{HeaderMap, StatusCode},
    i18n::Currency,
    prelude::*,
};
use platform::{
    callout::Callout,
    fold::{Fold, FoldLine},
    heading::{BackLink, HeadStack, PageTitle, PartTitle},
    numeric_value::MoneyDisplay,
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        button::{Button, ButtonSize, ButtonVariant},
    },
};
use serde::Deserialize;

const HISTORY: &str = "/api/channels/order-history";

#[derive(Clone, Debug, Default, Deserialize, Route)]
#[route(query)]
pub struct Place {
    pub offset: Option<u32>,
}

#[derive(Fields)]
#[allow(dead_code)]
struct HistoryFile {
    file: String,
    attempt: Option<SubmitKey>,
}

#[derive(Deserialize)]
pub struct Summary {
    history: Progress,
    count: u64,
    items: Vec<Row>,
    next: Option<u32>,
    previous: Option<u32>,
}
#[derive(Deserialize)]
struct Progress {
    status: String,
    checked: u64,
    total: Option<u64>,
    percent: Option<u64>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    source: String,
    order_number: String,
    sold_at: String,
    status: String,
    quantity: u64,
    gross: Option<String>,
    item_total: Option<String>,
    fees: Option<String>,
    shipping: Option<String>,
    refund: Option<String>,
}
/// Why a file was refused, as Channels says it: the row counts the heading line as 1.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct Refused {
    reason: String,
    row: Option<u64>,
    column: Option<String>,
}

impl Refused {
    fn of(reason: &str) -> Self {
        Refused { reason: reason.to_owned(), ..Default::default() }
    }

    /// What to say about it. A reason this page does not know, or one without the place it is about,
    /// gets the general words.
    fn words(&self, t: Pilot) -> String {
        let column = self.column.as_deref();
        match (self.reason.as_str(), self.row, column) {
            ("no-file", ..) => t.history_refused_no_file().to_owned(),
            ("too-large", ..) => t.history_refused_too_large().to_owned(),
            ("unreadable", ..) => t.history_refused_unreadable().to_owned(),
            ("empty", ..) => t.history_refused_empty().to_owned(),
            ("too-many-lines", ..) => t.history_refused_too_many_lines().to_owned(),
            ("too-many-orders", ..) => t.history_refused_too_many_orders().to_owned(),
            ("missing-column", _, Some(column)) => t.history_refused_missing_column(column).to_string(),
            ("unknown-column", _, Some(column)) => t.history_refused_unknown_column(column).to_string(),
            ("repeated-column", _, Some(column)) => t.history_refused_repeated_column(column).to_string(),
            ("row-length", Some(row), _) => t.history_refused_row_length(row).to_string(),
            ("order-number", Some(row), _) => t.history_refused_order_number(row).to_string(),
            ("order-time", Some(row), _) => t.history_refused_order_time(row).to_string(),
            ("status", Some(row), _) => t.history_refused_status(row).to_string(),
            ("quantity", Some(row), _) => t.history_refused_quantity(row).to_string(),
            ("currency", Some(row), _) => t.history_refused_currency(row).to_string(),
            ("amount", Some(row), Some(column)) => {
                t.history_refused_amount(pilot::HistoryRefusedAmount { column, row }).to_string()
            }
            ("item-id", Some(row), Some(column)) => {
                t.history_refused_item_id(pilot::HistoryRefusedItemId { column, row }).to_string()
            }
            ("order-mismatch", Some(row), _) => t.history_refused_order_mismatch(row).to_string(),
            _ => t.history_invalid().to_owned(),
        }
    }
}

#[derive(Deserialize)]
struct Refusal {
    error: Refused,
}

#[derive(Deserialize)]
struct Receipt {
    inserted: u64,
    unchanged: u64,
}

pub(crate) async fn page(
    req: Req,
    Caller(OrderSeller(viewer)): Caller<OrderSeller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::OrderHistory>,
) -> HtmlResult {
    render(&req, &viewer, &config, &headers, route.place.offset, None).await
}

pub(crate) async fn upload(
    req: Req,
    Caller(OrderSeller(viewer)): Caller<OrderSeller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    upload: corten::Upload<Raw>,
) -> HtmlResult {
    let f = HistoryFile::FIELDS;
    let posted = uploads::read(upload, Limits { file: 262144, files: 1, whole: 300000 }).await;
    let mut notice = Err(Refused::default());
    let file = posted.ok().and_then(|p| {
        let attempt = first(&p.fields, f.attempt.as_str());
        if p.over.is_some() {
            notice = Err(Refused::of("too-large"));
            return None;
        }
        if !valid_attempt(&attempt) {
            return None;
        }
        let file = p.files.into_iter().find(|file| file.field == f.file.as_str() && !file.bytes.is_empty());
        if file.is_none() {
            notice = Err(Refused::of("no-file"));
        }
        file.map(|file| (attempt, file.bytes))
    });
    if let Some((attempt, bytes)) = file {
        let caller = config.platform.caller(&headers, config.proto, None);
        let response = caller
            .request(Method::POST, HISTORY, "channels")
            .header("Content-Type", "text/csv")
            .header("Idempotency-Key", attempt)
            .body(bytes)
            .send()
            .await;
        match response {
            Ok(r) if r.status().is_success() => match r.json::<Receipt>().await {
                Ok(receipt) => notice = Ok(receipt),
                Err(error) => return read_failed(&req, Some(&viewer), error.into(), None),
            },
            Ok(r) if r.status() == StatusCode::PAYLOAD_TOO_LARGE => notice = Err(Refused::of("too-large")),
            Ok(r) if matches!(r.status().as_u16(), 400 | 415) => {
                notice = Err(r.json::<Refusal>().await.map(|answer| answer.error).unwrap_or_default());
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
    render(&req, &viewer, &config, &headers, None, Some(notice)).await
}

async fn render(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    offset: Option<u32>,
    notice: Option<Result<Receipt, Refused>>,
) -> HtmlResult {
    let clock = Clock::of(req);
    let caller = config.platform.caller(headers, config.proto, None);
    let page = match caller.read::<Summary>(&format!("{HISTORY}?offset={}", offset.unwrap_or(0)), "channels").await {
        Ok(page) => page,
        Err(error) => return read_failed(req, Some(viewer), error, None),
    };
    let t: Pilot = req.t();
    let can_upload = viewer.actor.can(CHANNELS_MANAGE) && viewer.actor.can(ORDERS_MANAGE);
    let refused = notice.as_ref().and_then(|notice| notice.as_ref().err()).map(|refused| refused.words(t));
    let status = if refused.is_some() { StatusCode::UNPROCESSABLE_ENTITY } else { StatusCode::OK };
    let added = notice.and_then(Result::ok).map(|receipt| {
        let added = match receipt.inserted {
            0 => t.history_added_none().to_owned(),
            count => t.history_added(count).to_string(),
        };
        match receipt.unchanged {
            0 => added,
            count => format!("{added} {}", t.history_unchanged(count)),
        }
    });
    if let Some(action) = req.action() {
        return action.patch_with_status(
            status,
            html! {
                <HistoryPage t={t} clock={clock} page={&page} added={&added} refused={&refused} can_upload={can_upload} />
            },
        );
    }
    req.page_with_status(
        status,
        html! {
            <Layout req={req} viewer={Some(viewer)} title={t.history_title()} head="">
                <HistoryPage t={t} clock={clock} page={&page} added={&added} refused={&refused} can_upload={can_upload} />
            </Layout>
        },
    )
}

fn dollars(t: Pilot, value: Option<&str>) -> MoneyDisplay {
    match (value.and_then(platform::money::decimal), Currency::parse("USD")) {
        (Some(value), Some(currency)) => t.money(value, currency).to_string().into(),
        _ => MoneyDisplay::Fallback(t.history_unknown().to_owned()),
    }
}
fn status(t: Pilot, value: &str) -> &'static str {
    match value {
        "shipped" => t.history_shipped(),
        "completed" => t.history_completed(),
        "cancelled" => t.history_cancelled(),
        "delivered" => t.history_delivered(),
        "processing" => t.history_processing(),
        "ready" => t.history_ready(),
        _ => t.history_unknown(),
    }
}
fn at(offset: u32) -> url::OrderHistory {
    url::OrderHistory { place: Place { offset: Some(offset) } }
}

#[derive(Id)]
pub struct HistoryId;
#[derive(Id)]
struct HistoryRefusedId;

/// The imported orders. `added` says what the last file brought in; a `refused` one is answered in
/// its own fold with why, which stays open beside the form it is about.
#[component(css, js)]
pub fn HistoryPage<'a>(
    t: Pilot,
    clock: Clock,
    page: &'a Summary,
    added: &'a Option<String>,
    refused: &'a Option<String>,
    can_upload: bool,
) -> impl Patch {
    let progress = &page.history;
    let f = HistoryFile::FIELDS;
    html! {
        <section id={HistoryId} class={Page}>
            <header class={HeadStack {}}>
                <BackLink href={&url::Sales::default().href()} label={t.history_back()} />
                <h1 class={PageTitle {}}>{t.history_title()}</h1>
            </header>
            <div class={Panel}>
                <div role="status">
                    match progress.status.as_str() {
                        "permission"=> {
                            <strong>{t.history_allow()}</strong>
                            <p>{t.history_prompt()}</p>
                        }
                        "not-connected"|"unpaired"=> { <a href={url::Channels::default()}>{t.history_pair()}</a> }
                        "paused"=> { <p>{t.history_paused()}</p> }
                        "sign-in"=> { <p>{t.history_signin()}</p> }
                        "wrong-seller"=> { <p>{t.history_wrong()}</p> }
                        "sampled"=> { <strong>{t.history_observed()}</strong> }
                        "importing"=> {
                            <strong>{t.history_importing()}</strong>
                            if let (Some(total),Some(percent))=(progress.total,progress.percent) {
                                <p>{t.history_progress(pilot::HistoryProgress{checked:progress.checked,total,percent})}</p>
                            }
                            <a href={url::OrderHistory::default()} on:connect={js::refresh(target,signal)}>
                                {t.history_refresh()}
                            </a>
                        }
                        "waiting"=> { <p>{t.history_waiting()}</p> }
                        _=> { <p>{t.history_delayed()}</p> }
                    }
                </div>
                <p class={Muted}>{t.history_intro()}</p>
                <FoldLine title={t.history_coverage()} open={false}>
                    <p>{t.history_coverage_note()}</p>
                </FoldLine>
            </div>
            if let Some(added)=added { <p class={Callout::SUCCESS} role="status">{added}</p> }
            <h2 class={PartTitle {}}>{t.history_count(page.count)}</h2>
            if page.items.is_empty() { <p>{t.history_empty()}</p> }
            for row in &page.items {
                <article class={Panel}>
                    <div class={Top}>
                        <strong>{t.history_order(&row.order_number)}</strong>
                        if row.source=="connector" {
                            <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                                {t.history_channel()}
                            </span>
                            <span class={Muted}>{t.history_imported()}</span>
                        } else {
                            <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                                {t.history_file_source()}
                            </span>
                        }
                        <span>{clock.day(&row.sold_at)}</span>
                        <strong>{status(t,&row.status)}</strong>
                    </div>
                    <dl class={Facts}>
                        <div>
                            <dt>{t.history_items()}</dt>
                            <dd>{dollars(t,row.item_total.as_deref())}</dd>
                        </div>
                        <div>
                            <dt>{t.history_shipping()}</dt>
                            <dd>{dollars(t,row.shipping.as_deref())}</dd>
                        </div>
                        <div>
                            <dt>{t.history_fees()}</dt>
                            <dd>{dollars(t,row.fees.as_deref())}</dd>
                        </div>
                        <div>
                            <dt>{t.history_refund()}</dt>
                            <dd>{dollars(t,row.refund.as_deref())}</dd>
                        </div>
                        <div>
                            <dt>{t.history_gross()}</dt>
                            <dd>{dollars(t,row.gross.as_deref())}</dd>
                        </div>
                    </dl>
                    <p class={Muted}>{t.history_quantity(row.quantity)}</p>
                </article>
            }
            <nav class={Top}>
                if let Some(previous)=page.previous { <a href={at(previous)}>{t.history_previous()}</a> }
                if let Some(next)=page.next { <a href={at(next)}>{t.history_next()}</a> }
            </nav>
            if can_upload {
                <Fold title={t.history_file()} note={None} open={refused.is_some()}>
                    if let Some(refused) = refused {
                        <div id={HistoryRefusedId} class={Callout::DANGER} role="alert" tabindex="-1" autofocus>
                            <p><strong>{t.history_refused_title()}</strong></p>
                            <p>{refused}</p>
                        </div>
                    }
                    <form
                        method="post"
                        action={url::OrderHistory::default()}
                        data-patch
                        enctype="multipart/form-data"
                        class={UploadForm}
                    >
                        {SubmitKey::field(f.attempt)}
                        <p>{t.history_format()}</p>
                        <code>{t.history_columns()}</code>
                        <p>{t.history_example()}</p>
                        <p>{t.history_statuses()}</p>
                        <input
                            type="file"
                            name={f.file}
                            accept=".csv,text/csv"
                            required
                            aria-label={t.history_file()}
                            aria-invalid={refused.is_some().then_some("true")}
                            aria-describedby={refused.is_some().then_some(HistoryRefusedId)}
                        >
                        <button type="submit" class={Button{variant:ButtonVariant::Outline,size:ButtonSize::Md}}>
                            {t.history_upload()}
                        </button>
                    </form>
                </Fold>
            }
        </section>
    }
}
