//! The Seller Desk's money page (Settlement's marketplace `account-desk-money` route): the
//! wallet's balances and the next payout at a glance, the payouts to look at (one that failed, or
//! one to check the status of), Request a payout (a preview with its fees, then Confirm or change
//! it) or why there is none to request, every payout, and what moved the balance, with a balance
//! correction's breakdown when the address names one (`?drawer=wallet-adjustment&entity=`).
//! A payout's own page (Settlement's `account-desk-payout`): where it stands and what to do about
//! it, its amounts and its progress, read after the request whose receipt the address carries.
//! Settlement's old addresses move for good to these.
//!
//! When the next payout arrives, which payouts are blocked and whether a payout can be requested
//! are Settlement's answers, read with the payouts. When Settlement's summary did not see every
//! payout it leaves the first two out, and the page says the summary is incomplete.
//!
//! Every write posts to the page, as marketplace's form action does. Preview, Edit, Retry and
//! Check status draw the page with what they did, as marketplace's action data does. Confirm
//! requests the payout with the form's `SubmitKey` as its `Idempotency-Key` (marketplace sends none),
//! so a request sent again after a lost answer is the same payout, and goes to the payout's page,
//! read after it. Unlike marketplace's route, the page sends no Stripe Connect CSP:
//! nothing on it embeds Stripe (payout setup is its own page, `payout_setup`).
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/desk/money?<place>` | the page, with a wallet adjustment's breakdown open |
//! | `POST /account/desk/money` | `preview-payout`, `edit-payout`, `confirm-payout`, `retry`, `run-reconciliation` |
//! | `GET /account/desk/payouts/{id}?requested=1&afterWrite=` | the payout (`202` while Settlement catches up with the request) |
//! | `GET /account/payouts`, `/account/settlement` | `301` to the money page, with the query |
//! | `GET /account/payouts/{id}` | `301` to the payout's page, with the query |
//! | `GET /account/wallet/adjustments/{reference}` | `301` to the money page with the adjustment open |
//! | `GET /account/payouts/setup` | `301` to payout setup (`payout_setup`), with the query |
use crate::recovery::attempt_text;
use std::time::Duration;

use corten::{
    http::{HeaderMap, StatusCode, Uri},
    i18n::Currency,
    prelude::*,
};
use platform::{post_write::Surface, receipt::Receipt};

use serde::Serialize;

use crate::{
    api::{
        ApiError, FundingCalls as _, MoneyCalls as _, Payout, PayoutAmount, PayoutPreview, PayoutSummary, QuickAmounts, Wallet,
        WalletAdjustment, WalletEntry,
    },
    app::{LISTINGS_VIEW, ORDERS_VIEW, PAYOUTS_RECONCILE, PAYOUTS_REQUEST, PAYOUTS_SETUP, Shared, read_failed, sign_in, url},
    auth::{PayoutViewer, Viewer},
    clock::Clock,
    recovery::valid_attempt,
    text::{MoneyMsg, Pilot},
    views::{self, Layout},
};

/// What the page's address carries: the wallet adjustment whose breakdown is open
/// (marketplace's `drawer=wallet-adjustment&entity=<reference>`).
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct Place {
    pub drawer: Option<String>,
    pub entity: Option<String>,
}

impl Place {
    /// The page with the adjustment `reference`'s breakdown open.
    pub fn adjustment(reference: &str) -> Place {
        Place { drawer: Some(ADJUSTMENT_DRAWER.into()), entity: Some(reference.into()) }
    }

    /// The adjustment the address opens, if it names one.
    fn opened(&self) -> Option<&str> {
        match self.drawer.as_deref() {
            Some(ADJUSTMENT_DRAWER) => self.entity.as_deref().map(str::trim).filter(|e| !e.is_empty()),
            _ => None,
        }
    }
}

/// The Money dashboard's post-write reports (marketplace's `MONEY_DASHBOARD_POST_WRITE_TELEMETRY`).
const MONEY: Surface = Surface {
    context: "settlement",
    surface: "account-desk-money",
    route_id: "account-desk-money",
    route_template: "/account/desk/money",
};

/// A payout page's (`PAYOUT_DETAIL_POST_WRITE_TELEMETRY`).
const PAYOUT: Surface = Surface {
    context: "settlement",
    surface: "account-desk-payout",
    route_id: "account-desk-payout",
    route_template: "/account/desk/payouts/:payoutId",
};

const ADJUSTMENT_DRAWER: &str = "wallet-adjustment";

/// The page's forms, in marketplace's names: the write (`intent`), a quick amount or a typed one,
/// the note, and Confirm's attempt.
#[derive(Clone, Debug, Default, Fields)]
#[serde(rename_all = "camelCase", default)]
pub struct MoneyInput {
    pub intent: String,
    pub quick_amount: String,
    pub amount: String,
    pub note: String,
    pub attempt: Option<SubmitKey>,
}

impl MoneyInput {
    fn note(&self) -> Option<String> {
        Some(self.note.trim().to_owned()).filter(|n| !n.is_empty())
    }
}

/// What the account may do on the page beyond reading it.
#[derive(Clone, Copy, Debug, Default, Serialize)]
pub struct May {
    pub request: bool,
    pub setup: bool,
    pub reconcile: bool,
    /// Open a sale's page, so a sale's money links to it.
    pub sales: bool,
    /// Add money by card: Payments says the account can now.
    pub add_funds: bool,
    /// Ask for added money back on the original payment method, and follow those refunds.
    pub withdraw: bool,
}

/// An amount and a note Request a payout's form shows again (marketplace's `draft`).
#[derive(Clone, Debug, Default, Serialize)]
pub struct Draft {
    pub amount: String,
    pub note: Option<String>,
}

/// A previewed payout waiting for Confirm (marketplace's `confirmation`).
#[derive(Clone, Debug, Serialize)]
pub struct Confirmation {
    pub amount: String,
    pub note: Option<String>,
    pub preview: PayoutPreview,
}

/// What the last write did (marketplace's `MoneyDashboardActionState`).
#[derive(Clone, Debug, Default, Serialize)]
pub struct Said {
    pub error: Option<String>,
    pub draft: Option<Draft>,
    pub confirmation: Option<Confirmation>,
    /// Whether it asked Settlement to check the payouts' status.
    pub checking: bool,
}

/// The page: what the API read and what the last write did. The next payout, the blocked ones and
/// whether a payout can be requested are Settlement's answers, in `summary`.
#[derive(Serialize, ToJson)]
pub struct MoneyScreen {
    pub wallet: Wallet,
    pub entries: Vec<WalletEntry>,
    pub summary: PayoutSummary,
    pub quick_amounts: QuickAmounts,
    pub adjustment: Option<WalletAdjustment>,
    /// Payments' answer to whether the account can add money, with its limits.
    pub funding: Option<crate::api::FundingAvailability>,
    pub bank_payments: Vec<crate::api::Funding>,
    pub may: May,
    pub said: Said,
}

impl MoneyScreen {
    /// Whether payout setup is unfinished, by Settlement's reasons a payout is unavailable.
    pub fn setup_incomplete(&self) -> bool {
        self.summary.availability.unavailable_reasons.iter().any(|code| code == "payout-setup-incomplete")
    }
}

/// Marketplace's one currency, in which a typed amount is read.
const USD: Currency = Currency::new("USD");

/// The amount a preview is for: a quick amount Settlement resolves, or the typed one read as money
/// in the page's locale (`$1,299.50` in en) and written as the API takes it; text that is not
/// money is sent as typed, for Settlement to refuse in its words.
fn payout_amount(t: MoneyMsg, input: &MoneyInput) -> PayoutAmount {
    match input.quick_amount.as_str() {
        "minimum" => PayoutAmount::Selection("minimum"),
        "available" => PayoutAmount::Selection("available"),
        _ => PayoutAmount::Typed(match t.parse_money(input.amount.trim(), USD) {
            Some(cents) => format!("{}.{:02}", cents.0 / 100, cents.0 % 100),
            None => input.amount.trim().to_owned(),
        }),
    }
}

pub(crate) async fn page(
    req: Req,
    Caller(PayoutViewer(viewer)): Caller<PayoutViewer>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::money::Money>,
) -> HtmlResult {
    let place = route.place;
    render(&req, &viewer, &config, &headers, &place, Said::default(), StatusCode::OK).await
}

#[allow(clippy::too_many_arguments)]
async fn render(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    place: &Place,
    said: Said,
    status: StatusCode,
) -> HtmlResult {
    let clock = Clock::of(req);
    let caller = config.platform.caller(headers, config.proto, None);
    let adjustment = async {
        match place.opened() {
            Some(reference) => caller.wallet_adjustment(reference).await,
            None => Ok(None),
        }
    };
    let bank_payments = async {
        if !crate::add_funds::may(&viewer.actor) {
            return Vec::new();
        }
        // Keep a route back to a debit even if it took the last of the account's room.
        let mut payments = caller.fundings().await.unwrap_or_else(|error| {
            tracing::warn!("could not read bank payments in progress: {error}");
            Vec::new()
        });
        let now = std::time::SystemTime::now();
        payments.retain(|f| {
            let recent_failure = f.bank_failure.is_some()
                && f.bank_failed_at
                    .as_deref()
                    .and_then(corten::i18n::parse_timestamp)
                    .is_some_and(|at| now.duration_since(at).unwrap_or_default().as_secs() < 14 * 86_400);
            f.payment_method_category.as_deref() == Some("bank-account")
                && f.captured_at.is_none()
                && (f.status.as_deref() == Some("authorized") || recent_failure)
        });
        payments
    };
    let (wallet, entries, summary, quick_amounts, adjustment, funding, bank_payments) = tokio::join!(
        caller.balances(),
        caller.wallet_entries(),
        caller.payouts(),
        caller.payout_quick_amounts(),
        adjustment,
        crate::add_funds::standing(config, headers, &viewer.actor),
        bank_payments,
    );
    let read = (|| Ok::<_, ApiError>((wallet?, entries?, summary?, quick_amounts?, adjustment?)))();
    let (wallet, entries, summary, quick_amounts, adjustment) = match read {
        Ok(read) => read,
        Err(error) => return read_failed(req, Some(viewer), error, None),
    };
    let actor = &viewer.actor;
    let may = May {
        request: actor.can(PAYOUTS_REQUEST),
        setup: actor.can(PAYOUTS_SETUP),
        reconcile: actor.can(PAYOUTS_RECONCILE),
        sales: actor.can(ORDERS_VIEW) && actor.can(LISTINGS_VIEW),
        add_funds: funding.as_ref().is_some_and(|funding| funding.available),
        withdraw: crate::add_funds::may(actor),
    };
    let screen = MoneyScreen { wallet, entries, summary, quick_amounts, adjustment, funding, bank_payments, may, said };
    let t: MoneyMsg = req.t();
    let view = html! { <views::MoneyPage t={t} p={req.t()} clock={clock} screen={&screen} /> };
    let page = html! {
        <Layout req={req} viewer={Some(viewer)} title={t.page_marketplace_title()} head={()}>{view}</Layout>
    };
    if status == StatusCode::OK { req.screen(&screen, page) } else { req.page_with_status(status, page) }
}

/// Preview, Edit, Confirm, Retry and Check status (marketplace's action intents).
pub(crate) async fn write(
    req: Req,
    Caller(PayoutViewer(viewer)): Caller<PayoutViewer>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Form(input): Form<MoneyInput>,
) -> HtmlResult {
    let (t, p): (MoneyMsg, Pilot) = (req.t(), req.t());
    let (req, viewer, config, headers) = (&req, &viewer, &config, &headers);
    let here = Place::default();
    let draw = |said: Said, status: StatusCode| render(req, viewer, config, headers, &here, said, status);
    let draft = || Draft { amount: input.amount.trim().to_owned(), note: input.note() };
    let refused = |message: String, draft: Option<Draft>| Said { error: Some(message), draft, ..Said::default() };
    let caller = config.platform.caller(headers, config.proto, None);
    match input.intent.as_str() {
        "preview-payout" | "edit-payout" | "confirm-payout" if !viewer.actor.can(PAYOUTS_REQUEST) => {
            draw(refused(p.money_no_request().to_owned(), None), StatusCode::FORBIDDEN).await
        }
        "retry" | "run-reconciliation" if !viewer.actor.can(PAYOUTS_RECONCILE) => {
            draw(refused(p.money_no_check().to_owned(), None), StatusCode::FORBIDDEN).await
        }
        "preview-payout" => match caller.preview_payout(&payout_amount(t, &input)).await {
            Ok(preview) => {
                let confirmation = Confirmation { amount: preview.requested_amount.clone(), note: input.note(), preview };
                draw(Said { confirmation: Some(confirmation), ..Said::default() }, StatusCode::OK).await
            }
            Err(error) => match failed(req, &error) {
                Some(answer) => answer,
                None => draw(refused(message(p, &error), Some(draft())), StatusCode::UNPROCESSABLE_ENTITY).await,
            },
        },
        "edit-payout" => draw(Said { draft: Some(draft()), ..Said::default() }, StatusCode::OK).await,
        "confirm-payout" => {
            if !valid_attempt(attempt_text(&input.attempt)) {
                return draw(refused(p.check_attempt().to_owned(), Some(draft())), StatusCode::UNPROCESSABLE_ENTITY).await;
            }
            let amount = input.amount.trim();
            match caller.request_payout(attempt_text(&input.attempt), amount, input.note().as_deref()).await {
                Ok((id, receipt)) => {
                    MONEY.navigated(receipt.as_ref(), None);
                    let place = PayoutPlace { requested: Some("1".into()), after_write: receipt.map(|r| r.param()) };
                    req.redirect(&url::DeskPayout { id: &id, place })
                }
                // The payout may exist. The same attempt sent again is the same payout, and a 5xx keeps
                // the form's key for the resend. A 5xx that says nothing was started is a refusal below.
                Err(error)
                    if error.refusal().is_none() && error.status().is_none_or(|status| status.is_server_error()) =>
                {
                    tracing::warn!("a payout request could not be confirmed: {error}");
                    let title = p.error_failed_title();
                    let view = views::failed(title, p.money_unconfirmed());
                    let head = html! { <meta name="robots" content="noindex"> };
                    req.page_with_status(
                        StatusCode::BAD_GATEWAY,
                        html! { <Layout req={req} viewer={Some(viewer)} title={title} head={head}>{view}</Layout> },
                    )
                }
                Err(error) => match failed(req, &error) {
                    Some(answer) => answer,
                    None => draw(refused(message(p, &error), Some(draft())), StatusCode::UNPROCESSABLE_ENTITY).await,
                },
            }
        }
        "retry" | "run-reconciliation" => match caller.run_payout_reconciliation().await {
            Ok(_) => draw(Said { checking: true, ..Said::default() }, StatusCode::OK).await,
            Err(error) => match failed(req, &error) {
                Some(answer) => answer,
                None => draw(refused(message(p, &error), None), StatusCode::UNPROCESSABLE_ENTITY).await,
            },
        },
        // Marketplace's `onUnknownIntent`: the page again.
        _ => req.redirect(&url::Money { place: here.clone() }),
    }
}

/// A payout page's address: `requested=1` after Request a payout, and the receipt of the request
/// the read waits for.
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
#[serde(rename_all = "camelCase")]
pub struct PayoutPlace {
    pub requested: Option<String>,
    pub after_write: Option<String>,
}

/// A payout's page: the payout, whether it was just requested (marketplace's `requestSuccess`), and
/// whether the viewer may change where payouts go.
#[derive(Serialize, ToJson)]
pub struct PayoutScreen {
    pub payout: Payout,
    pub requested: bool,
    pub may_setup: bool,
}

/// A payout's page (marketplace's `account-desk-payout` loader). One the account has not is a 404;
/// one a request's receipt names that Settlement has not caught up to says it is being prepared
/// (`202`) and reads again.
pub(crate) async fn payout(
    req: Req,
    Caller(PayoutViewer(viewer)): Caller<PayoutViewer>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::payout::DeskPayout<'_>>,
) -> HtmlResult {
    let clock = Clock::of(&req);
    let (id, place) = (route.id, route.place);
    let receipt = Receipt::from_param(place.after_write.as_deref());
    let caller = config.platform.caller(&headers, config.proto, receipt.as_ref());
    let read = caller.payout(&id).await;
    PAYOUT.read_found(&read, receipt.is_some());
    let payout = match read {
        Ok(Some(payout)) => payout,
        Ok(None) if receipt.is_some() => return preparing(&req, &viewer),
        Ok(None) => return Err(corten::Error::status(StatusCode::NOT_FOUND)),
        Err(error) if receipt.is_some() && error.catching_up() => return preparing(&req, &viewer),
        Err(error) => return read_failed(&req, Some(&viewer), error, None),
    };
    let screen =
        PayoutScreen { payout, requested: place.requested.as_deref() == Some("1"), may_setup: viewer.actor.can(PAYOUTS_SETUP) };
    let t: MoneyMsg = req.t();
    let view = html! { <views::PayoutPage t={t} p={req.t()} clock={clock} screen={&screen} /> };
    req.screen(
        &screen,
        html! {
            <Layout req={&req} viewer={Some(&viewer)} title={t.route_payout_marketplace()} head={()}>{view}</Layout>
        },
    )
}

/// A requested payout Settlement has not caught up to (marketplace's `SettlementPayoutDetailRecoveryPage`).
fn preparing(req: &Req, viewer: &Viewer) -> HtmlResult {
    let p: Pilot = req.t();
    let head = html! {
        <meta name="robots" content="noindex">
        {ReadAgain { after: Duration::from_secs(2) }}
    };
    req.page_with_status(
        StatusCode::ACCEPTED,
        html! {
            <Layout req={req} viewer={Some(viewer)} title={p.money_payout_preparing()} head={head}>
                <views::PayoutPreparing p={p} />
            </Layout>
        },
    )
}

/// `to` with the query the old address had.
fn moved_with(req: &Req, to: String, uri: &Uri) -> HtmlResult {
    let to = match uri.query() {
        Some(query) if !query.is_empty() => format!("{to}?{query}"),
        _ => to,
    };
    let to: Uri = to.parse().map_err(corten::Error::new)?;
    req.moved(&to)
}

/// `/account/payouts` and `/account/settlement`: the money page.
pub(crate) async fn legacy_payouts(req: Req, uri: Uri) -> HtmlResult {
    moved_with(&req, url::Money::default().href(), &uri)
}

/// `/account/payouts/{id}`: the payout's page.
pub(crate) async fn legacy_payout(
    req: Req,
    uri: Uri,
    Params(route): Params<crate::app::url::home::LegacyPayout<'_>>,
) -> HtmlResult {
    let id = route.id;
    moved_with(&req, url::DeskPayout { id: &id, place: PayoutPlace::default() }.href(), &uri)
}

/// `/account/payouts/setup`: payout setup.
pub(crate) async fn legacy_payout_setup(req: Req, uri: Uri) -> HtmlResult {
    moved_with(&req, crate::payout_setup::PATH.to_owned(), &uri)
}

/// `/account/wallet/adjustments/{reference}`: the money page with the adjustment's breakdown open.
pub(crate) async fn legacy_adjustment(
    req: Req,
    Params(route): Params<crate::app::url::home::LegacyAdjustment<'_>>,
) -> HtmlResult {
    let reference = route.reference;
    req.moved(&url::Money { place: Place::adjustment(&reference) })
}

/// A refusal that is not the page's to draw: a session that ended, or an API that did not answer.
fn failed(req: &Req, error: &ApiError) -> Option<HtmlResult> {
    match error.status() {
        Some(StatusCode::UNAUTHORIZED) => Some(sign_in(req)),
        Some(status) if status.is_client_error() || error.refusal().is_some() => None,
        _ => Some(Err(corten::Error::new(error.to_string()).with_status(StatusCode::BAD_GATEWAY))),
    }
}

/// Settlement's words for a refusal, or the page's own.
fn message(p: Pilot, error: &ApiError) -> String {
    error.refusal().unwrap_or(p.money_failed_note()).to_owned()
}
