//! Seller-facing proceeds turnaround (`/account/desk/turnaround`).
//!
//! The composed seller report is not available yet. In particular, settlement wallet rows are
//! not channel sale proceeds for the sellers this report targets. The page therefore exposes the
//! existing quantity proxy and an explicit unknown for cash-to-publication timing rather than
//! presenting an unrelated wallet balance as turnaround evidence.

use corten::{
    extract::State,
    http::{HeaderMap, StatusCode},
    prelude::*,
};

use crate::{
    api::{PricingHealth, PricingHealthCalls as _},
    app::Shared,
    auth::{DeskSeller, Viewer},
    text::TurnaroundMsg,
    views::{self, Layout},
};

/// What the page can show. Pricing is best effort; the cash report is deliberately explicit
/// about its unavailable source until the platform API composes channel sales, receipt lots and
/// listing publication facts in one seller-scoped read.
pub struct TurnaroundScreen {
    pub pricing: Option<PricingHealth>,
    pub pricing_error: bool,
}

async fn render(req: &Req, viewer: &Viewer, config: &Shared, headers: &HeaderMap, status: StatusCode) -> HtmlResult {
    let caller = config.platform.caller(headers, config.proto, None);
    let pricing = caller.pricing_health(None).await;
    let pricing_error = pricing.is_err();
    if let Err(error) = &pricing {
        tracing::warn!("turnaround quantity proxy read failed: {error}");
    }
    let screen = TurnaroundScreen { pricing: pricing.ok(), pricing_error };
    let t: TurnaroundMsg = req.t();
    req.page_with_status(
        status,
        html! {
            <Layout req={req} viewer={Some(viewer)} title={t.title()} head={html! {}}>
                <views::TurnaroundPage t={t} screen={&screen} />
            </Layout>
        },
    )
}

/// The read-only proceeds turnaround page. It works without JavaScript and never calls a
/// provider or treats Settlement wallet balances as channel-sale proceeds.
pub(crate) async fn page(
    req: Req,
    Caller(DeskSeller(viewer)): Caller<DeskSeller>,
    State(config): State<Shared>,
    headers: HeaderMap,
) -> HtmlResult {
    render(&req, &viewer, &config, &headers, StatusCode::OK).await
}
