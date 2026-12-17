//! Seller-facing proceeds turnaround (`/account/desk/turnaround`).
//!
//! Inventory attributes each channel sale's proceeds, first in, first out and in integer cents, to
//! replacement stock bought after it and to the listing that stock reached
//! (`GET /api/inventory/turnaround`). The page shows that report and, separately and labelled as
//! such, Pricing's existing quantity estimate. It never treats Settlement wallet balances as
//! channel sale proceeds.

use corten::{
    extract::State,
    http::{HeaderMap, StatusCode},
    prelude::*,
};

use crate::{
    api::{PricingHealth, PricingHealthCalls as _, Turnaround, TurnaroundCalls as _},
    app::Shared,
    auth::{DeskSeller, Viewer},
    text::TurnaroundMsg,
    views::{self, Layout},
};

/// What the page can show. Each read is independent: one failing leaves the other on the page.
/// The report is Inventory's, so a role without `inventory.view` is told so instead of reading it.
pub struct TurnaroundScreen {
    /// `None` when the read failed or was not made (`report_hidden`).
    pub report: Option<Turnaround>,
    pub report_hidden: bool,
    pub pricing: Option<PricingHealth>,
    pub pricing_error: bool,
}

async fn render(req: &Req, viewer: &Viewer, config: &Shared, headers: &HeaderMap, status: StatusCode) -> HtmlResult {
    let caller = config.platform.caller(headers, config.proto, None);
    let report_hidden = !viewer.actor.can(crate::app::VIEW);
    let report = async { if report_hidden { None } else { Some(caller.turnaround().await) } };
    let (report, pricing) = tokio::join!(report, caller.pricing_health(None));
    if let Some(Err(error)) = &report {
        tracing::warn!("proceeds turnaround read failed: {error}");
    }
    if let Err(error) = &pricing {
        tracing::warn!("turnaround quantity proxy read failed: {error}");
    }
    let screen = TurnaroundScreen {
        report: report.and_then(Result::ok),
        report_hidden,
        pricing_error: pricing.is_err(),
        pricing: pricing.ok(),
    };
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
/// provider.
pub(crate) async fn page(
    req: Req,
    Caller(DeskSeller(viewer)): Caller<DeskSeller>,
    State(config): State<Shared>,
    headers: HeaderMap,
) -> HtmlResult {
    render(&req, &viewer, &config, &headers, StatusCode::OK).await
}
