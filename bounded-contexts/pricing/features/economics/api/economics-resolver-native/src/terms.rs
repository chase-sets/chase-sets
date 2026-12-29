use chase_sets_pricing_economics_override_runner::FACT_NAMES;
use chase_sets_projection_runner::js;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::{
    fact::{MAX_CENTS, fact, hash, named},
    instant::Instant,
    overhead::Overhead,
};

/// `MARKETPLACE_SALES_FEE_SCHEDULE_POLICY_KEY`.
pub(crate) const SCHEDULE_KEY: &str = "commercial-terms.marketplace-sales-fee-schedule";
/// `DEFAULT_SHIPPING_ALLOWANCE_PERCENTAGE_BPS`.
const SHIPPING_ALLOWANCE_BPS: i64 = 500;

/// `commercialTermsAgreementPolicyKey`, or None for an id it refuses.
pub(crate) fn agreement_key(account_id: &str) -> Option<String> {
    let id = js::trim(account_id);
    id.starts_with("acc_").then(|| {
        let id = id.to_lowercase().replace('_', "-");
        format!("commercial-terms.agreement.{id}")
    })
}

/// An account's row of `commercial_terms_account_pages`, its times as
/// PostgreSQL writes them.
#[derive(Debug, Deserialize)]
pub(crate) struct Account {
    pub account_type: String,
    pub status: String,
    pub founders_window_started_at: Option<String>,
    pub founders_window_ends_at: Option<String>,
}

/// The rates of a fee schedule, or of an account's own agreement.
#[derive(Debug, Deserialize)]
pub(crate) struct Rates {
    pub document_id: String,
    pub marketplace_sales_fee_percentage_bps: Option<i64>,
    pub marketplace_sales_fee_fixed_amount: Option<String>,
    /// A schedule's alone.
    #[serde(default)]
    pub marketplace_sales_fee_cap_amount: Option<String>,
    pub shipping_allowance_percentage_bps: Option<i64>,
}

/// What Commercial Terms charges an account for each unit it sells.
#[derive(Debug)]
pub(crate) struct Terms {
    pub fee: Overhead,
    shipping_bps: i64,
    source: Value,
}

impl Account {
    /// Whether the account sells at all. Without that no record gives it terms.
    pub fn sells(&self) -> bool {
        self.status == "active"
            && ["personal", "business", "enterprise"].contains(&self.account_type.as_str())
    }

    /// Whether the founders window covers `at`, from its start until its end.
    /// None when that cannot be told: the end is read once the window has begun.
    fn in_founders_window(&self, at: &Instant) -> Option<bool> {
        let (Some(from), Some(until)) = (
            self.founders_window_started_at.as_deref(),
            self.founders_window_ends_at.as_deref(),
        ) else {
            return Some(false);
        };
        Some(Instant::stored(from)?.ms() <= at.ms() && Instant::stored(until)?.ms() > at.ms())
    }
}

impl Rates {
    fn charge_nothing(&self) -> bool {
        self.marketplace_sales_fee_percentage_bps == Some(0)
            && self.marketplace_sales_fee_fixed_amount.as_deref() == Some("0.00")
    }
}

impl Terms {
    /// `resolveListingTermsBasis`, with what the Economics provider asks of it,
    /// from every document in force at `at`. None: the terms are unavailable.
    pub fn resolve(
        account: &Account,
        schedules: &[Rates],
        agreements: &[Rates],
        at: &Instant,
    ) -> Option<Self> {
        // Two in force at once contradict each other.
        if !account.sells() || schedules.len() > 1 || agreements.len() > 1 {
            return None;
        }
        let (schedule, agreement) = (schedules.first(), agreements.first());
        if schedule.is_none() && agreement.is_none()
            || account.in_founders_window(at)? && !agreement.is_some_and(Rates::charge_nothing)
            || agreement.is_some_and(|own| !named(&own.document_id))
        {
            return None;
        }
        // An agreement says what it changes, and the schedule the rest.
        let stated = || agreement.into_iter().chain(schedule);
        let share = |bps: Option<i64>, standard| {
            let bps = bps.unwrap_or(standard);
            (0..=10_000).contains(&bps).then_some(bps)
        };
        let fee = stated().find_map(|rates| rates.marketplace_sales_fee_percentage_bps);
        let fee_bps = share(fee, 0)?;
        let shipping = stated().find_map(|rates| rates.shipping_allowance_percentage_bps);
        let shipping_bps = share(shipping, SHIPPING_ALLOWANCE_BPS)?;
        let fixed = stated()
            .find_map(|rates| rates.marketplace_sales_fee_fixed_amount.as_deref())
            .unwrap_or("0.00");
        let cap = schedule
            .filter(|_| agreement.is_none())
            .and_then(|own| own.marketplace_sales_fee_cap_amount.as_deref());
        let agreement_id = agreement.map(|own| &own.document_id);
        let revision = hash(&json!({
            "scheduleId": schedule.map(|own| &own.document_id),
            "agreementId": agreement_id,
            "marketplaceSalesFeePercentageBps": fee_bps,
            "marketplaceSalesFeeFixedAmount": fixed,
            "marketplaceSalesFeeCapAmount": cap,
            "shippingAllowancePercentageBps": shipping_bps,
        }));
        Some(Self {
            fee: Overhead::new(fee_bps, fixed, cap)?,
            shipping_bps,
            source: json!({
                "kind": "commercial-terms",
                "agreementId": agreement_id,
                "revision": revision,
            }),
        })
    }

    /// Whether Commercial Terms quotes a price in cents: it refuses a fee above
    /// the price.
    pub fn quote(&self, price: i64) -> bool {
        self.fee.uncapped(price) <= MAX_CENTS && self.fee.capped(price) <= i128::from(price)
    }

    /// The facts the terms state at `at`.
    pub fn facts(&self, currency: &str, at: &Instant) -> Map<String, Value> {
        let stated = |value: Value| fact(value, self.source.clone(), at);
        let mut facts = self.fee.facts(&FACT_NAMES[..3], currency, stated);
        facts.insert(FACT_NAMES[6].to_owned(), stated(self.shipping_bps.into()));
        facts
    }
}
