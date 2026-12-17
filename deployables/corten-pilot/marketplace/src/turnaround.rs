//! Seller-facing proceeds turnaround (marketplace's `account-desk-turnaround` route).
//!
//! Settlement's wallet is the authoritative, immutable account ledger. This page attributes only
//! sale-proceeds and explicit correction entries, never payout transfers or fees, and keeps each
//! currency separate. The ledger is account-scoped by Settlement and re-reading it is the rebuild
//! operation. Replacement publication is deliberately reported as unavailable: the current API
//! does not expose a sale-to-replacement lot link or a publication confirmation in one read.
use std::collections::BTreeMap;

use corten::{
    extract::State,
    http::{HeaderMap, StatusCode},
    prelude::*,
};

use crate::{
    api::{MoneyCalls as _, PricingHealth, PricingHealthCalls as _, WalletEntry},
    app::{Shared, read_failed, sign_in},
    auth::{PayoutViewer, Viewer},
    text::TurnaroundMsg,
    views::{self, Layout},
};

/// A seller/currency-isolated attribution of immutable Settlement ledger entries.
#[derive(Clone, Debug, Default)]
pub struct CurrencyAttribution {
    pub waiting_proceeds_cents: i64,
    pub available_proceeds_cents: i64,
    pub waiting_corrections_cents: i64,
    pub available_corrections_cents: i64,
    pub invalid_entry_count: u64,
}

impl CurrencyAttribution {
    pub fn waiting_cents(&self) -> i64 {
        self.waiting_proceeds_cents.saturating_add(self.waiting_corrections_cents)
    }

    pub fn available_cents(&self) -> i64 {
        self.available_proceeds_cents.saturating_add(self.available_corrections_cents)
    }

    fn add(&mut self, status: &str, correction: bool, cents: i64) {
        let target = match (status, correction) {
            ("pending", false) => &mut self.waiting_proceeds_cents,
            ("available", false) => &mut self.available_proceeds_cents,
            ("pending", true) => &mut self.waiting_corrections_cents,
            ("available", true) => &mut self.available_corrections_cents,
            _ => return,
        };
        *target = target.saturating_add(cents);
    }
}

/// The endpoint is seller-scoped by the authenticated Settlement account. No currencies are
/// combined. Invalid rows remain visible as an unavailable-row count rather than being guessed.
pub fn attribute(entries: &[WalletEntry]) -> BTreeMap<String, CurrencyAttribution> {
    let mut currencies = BTreeMap::new();
    for entry in entries {
        let kind = entry.kind.trim().to_ascii_lowercase();
        let proceeds = matches!(kind.as_str(), "sale" | "sale-proceeds" | "sale_proceeds");
        let correction = matches!(
            kind.as_str(),
            "adjustment" | "correction" | "payout-reversal" | "payout_reversal" | "refund" | "chargeback"
        );
        if !proceeds && !correction {
            continue;
        }
        let currency = entry.currency_code.trim().to_ascii_uppercase();
        if currency.is_empty() {
            continue;
        }
        let row: &mut CurrencyAttribution = currencies.entry(currency).or_default();
        let Some(cents) = platform::money::cents(&entry.amount) else {
            row.invalid_entry_count = row.invalid_entry_count.saturating_add(1);
            continue;
        };
        row.add(entry.funds_status.trim(), correction, cents);
    }
    currencies
}

/// What the page can show. `pricing` is best effort because Pricing may be unavailable to a
/// payout viewer; this never hides the authoritative Settlement money.
pub struct TurnaroundScreen {
    pub currencies: BTreeMap<String, CurrencyAttribution>,
    pub pricing: Option<PricingHealth>,
    pub pricing_error: bool,
}

async fn render(req: &Req, viewer: &Viewer, config: &Shared, headers: &HeaderMap, status: StatusCode) -> HtmlResult {
    let caller = config.platform.caller(headers, config.proto, None);
    let (wallet, pricing) = tokio::join!(caller.wallet_entries(), caller.pricing_health(None));
    let entries = match wallet {
        Ok(entries) => entries,
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => return sign_in(req),
        Err(error) if error.status().is_some_and(|s| s.is_client_error()) => return read_failed(req, Some(viewer), error, None),
        Err(error) => {
            tracing::warn!("turnaround wallet read failed: {error}");
            return req.page_with_status(
                StatusCode::BAD_GATEWAY,
                html! {
                    <Layout req={req} viewer={Some(viewer)} title="Proceeds turnaround" head={html! {}}>
                        <p>{"Settlement money is temporarily unavailable. Retry this page."}</p>
                    </Layout>
                },
            );
        }
    };
    let pricing_error = pricing.is_err();
    let screen = TurnaroundScreen { currencies: attribute(&entries), pricing: pricing.ok(), pricing_error };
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

/// The proceeds turnaround page. It is read-only and works without JavaScript.
pub(crate) async fn page(
    req: Req,
    Caller(PayoutViewer(viewer)): Caller<PayoutViewer>,
    State(config): State<Shared>,
    headers: HeaderMap,
) -> HtmlResult {
    render(&req, &viewer, &config, &headers, StatusCode::OK).await
}

#[cfg(test)]
mod tests {
    use super::{CurrencyAttribution, attribute};
    use crate::api::WalletEntry;

    fn entry(kind: &str, amount: &str, currency: &str, status: &str) -> WalletEntry {
        WalletEntry {
            kind: kind.into(),
            amount: amount.into(),
            currency_code: currency.into(),
            funds_status: status.into(),
            ..WalletEntry::default()
        }
    }

    #[test]
    fn attributes_sale_money_and_corrections_per_currency() {
        let rows = attribute(&[
            entry("sale-proceeds", "12.34", "usd", "pending"),
            entry("sale", "7.66", "USD", "available"),
            entry("adjustment", "-1.00", "USD", "available"),
            entry("fee", "-2.00", "USD", "available"),
            entry("sale", "8", "EUR", "pending"),
        ]);
        assert_eq!(rows["USD"].waiting_cents(), 1234);
        assert_eq!(rows["USD"].available_cents(), 666);
        assert_eq!(rows["USD"].available_corrections_cents, -100);
        assert_eq!(rows["EUR"].waiting_cents(), 800);
        assert!(!rows.contains_key("EUR "));
    }

    #[test]
    fn invalid_money_is_not_guessed_and_unknown_status_does_not_publish() {
        let rows = attribute(&[
            entry("sale", "1.234", "USD", "pending"),
            entry("sale", "2", "USD", "settling"),
            entry("sale", "3", "USD", "available"),
        ]);
        let usd: &CurrencyAttribution = &rows["USD"];
        assert_eq!(usd.waiting_cents(), 0);
        assert_eq!(usd.available_cents(), 300);
        assert_eq!(usd.invalid_entry_count, 1);
    }
}
