//! Platform Operations' `platform-operations.gmv-reconciliation` as a leased
//! scheduled job. It compares the last whole month's trades in Pricing with the
//! sale credits in Settlement's ledger and records the result. See the README for
//! what differs from the incumbent.
use chase_sets_projection_runner::js;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// `GMV_RECONCILIATION_DRIFT_BAND`: how far the ledger may lie above the trades,
/// and how far below, as fractions of the trades.
const MAX_LEDGER_OVER_GMV: f64 = 0.0;
const MAX_UNDERSHOOT: f64 = 0.4;

/// What one month's two totals say, as the incumbent writes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Comparison {
    pub delta: String,
    /// The delta as a fraction of the trades. None when there were none.
    pub ratio: Option<String>,
    pub status: &'static str,
}

/// `computeGmvReconciliation` over two totals as Postgres writes a numeric.
/// None when either is not a number's text.
pub fn compare(trades: &str, ledger: &str) -> Option<Comparison> {
    let (trades, ledger): (f64, f64) = (trades.parse().ok()?, ledger.parse().ok()?);
    let delta = trades - ledger;
    let (ratio, drifted) = if trades == 0.0 {
        (None, ledger != 0.0)
    } else {
        let ratio = delta / trades;
        let drifted = ratio < -MAX_LEDGER_OVER_GMV || ratio > MAX_UNDERSHOOT;
        (Some(to_fixed_4(ratio)), drifted)
    };
    Some(Comparison {
        delta: js::to_fixed_2(delta),
        ratio,
        status: if drifted { "drift-alarm" } else { "ok" },
    })
}

/// `Number.prototype.toFixed(4)` of any ratio of two stored totals. The sign is
/// kept on a ratio that rounds to zero, and a total that is not a number gives one.
fn to_fixed_4(ratio: f64) -> String {
    if ratio.is_nan() {
        "NaN".into()
    } else if ratio < 0.0 {
        format!("-{}", js::to_fixed_4(-ratio))
    } else {
        js::to_fixed_4(ratio)
    }
}
