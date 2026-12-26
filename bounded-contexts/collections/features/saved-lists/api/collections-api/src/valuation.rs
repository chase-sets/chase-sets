//! What a list is worth by Pricing's estimates: `valuation.ts` over the rows of `queries.ts`. Amounts are
//! whole cents throughout.

use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{DbError, Row, Session, Type, column};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

/// `asOf` is this host's clock, as in TypeScript, and the comparison is the database's.
const SOURCE: &str = "SELECT list.visibility, line.line_id, line.catalog_catalog_item_id, line.product_id, line.tracked_quantity, \
    estimate.estimate_version, estimate.amount::text, (estimate.amount * 100)::int8, (estimate.band_low_amount * 100)::int8, (estimate.band_high_amount * 100)::int8, estimate.currency_code, estimate.confidence, estimate.estimated_at::text, floor(extract(epoch FROM estimate.estimated_at) * 1000)::int8, estimate.fresh_until::text, estimate.fresh_until >= $3::text::timestamptz, estimate.disclosure \
    FROM collections_saved_list_valuation_lists AS list \
    LEFT JOIN collections_saved_list_valuation_lines AS line ON line.list_id = list.list_id AND line.active \
    LEFT JOIN collections_saved_list_market_estimates AS estimate ON estimate.catalog_catalog_item_id = line.catalog_catalog_item_id AND estimate.product_id = line.product_id \
    WHERE list.list_id = $1 AND list.owner_account_id = $2 ORDER BY line.line_id";
/// The one currency a list is valued in.
const CURRENCY: &str = "usd";

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Count {
    pub lines: usize,
    pub units: i64,
}

impl Count {
    fn json(self) -> Value {
        json!({ "lines": self.lines, "units": self.units })
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Coverage {
    pub priced: Count,
    pub total: Count,
    pub missing: Count,
    pub stale: Count,
    pub low_confidence: Count,
}

#[derive(Clone, Debug)]
struct Estimate {
    version: String,
    amount: String,
    cents: i64,
    band: Option<(i64, i64)>,
    currency: String,
    confidence: String,
    estimated_at: String,
    estimated_ms: i64,
    fresh_until: String,
    is_fresh: bool,
    disclosure: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Standing {
    Priced,
    /// Too old to show, but its age is.
    Stale,
    Missing,
}

impl Standing {
    fn name(self) -> &'static str {
        match self {
            Self::Priced => "priced",
            Self::Stale => "stale",
            Self::Missing => "missing",
        }
    }
}

impl Estimate {
    /// `classifyMarketEstimateForDisplay` for the account the list belongs to.
    fn standing(&self) -> Result<Standing, Failed> {
        if !["public", "account"].contains(&self.disclosure.as_str()) {
            return Ok(Standing::Missing);
        }
        let currency = js::trim(&self.currency).to_lowercase();
        if currency.len() != 3 || !currency.bytes().all(|byte| byte.is_ascii_lowercase()) {
            return Err(unreadable());
        }
        Ok(if currency != CURRENCY {
            Standing::Missing
        } else if self.is_fresh {
            Standing::Priced
        } else {
            Standing::Stale
        })
    }
}

#[derive(Clone, Debug)]
struct Line {
    id: String,
    item: String,
    product: String,
    quantity: i32,
    estimate: Option<Estimate>,
}

impl Line {
    fn read(row: &Row) -> Result<Self, DbError> {
        let version: Option<String> = column(row, 5)?;
        let estimate = match version.filter(|version| !version.is_empty()) {
            None => None,
            Some(version) => Some(Estimate {
                version,
                amount: column(row, 6)?,
                cents: column(row, 7)?,
                band: column::<Option<i64>>(row, 8)?.zip(column(row, 9)?),
                currency: column(row, 10)?,
                confidence: column(row, 11)?,
                estimated_at: column(row, 12)?,
                estimated_ms: column(row, 13)?,
                fresh_until: column(row, 14)?,
                is_fresh: column(row, 15)?,
                disclosure: column(row, 16)?,
            }),
        };
        Ok(Self {
            id: column(row, 1)?,
            item: column(row, 2)?,
            product: column(row, 3)?,
            quantity: column(row, 4)?,
            estimate,
        })
    }
}

fn unreadable() -> Failed {
    Failed("a stored market estimate is not valid".into())
}

/// `formatCents` of an amount, which is never negative.
fn amount(cents: i128) -> Result<String, Failed> {
    let cents = u128::try_from(cents).map_err(|_| unreadable())?;
    Ok(format!("{}.{:02}", cents / 100, cents % 100))
}

fn band((low, high): (i128, i128)) -> Result<Value, Failed> {
    Ok(json!({ "lowAmount": amount(low)?, "highAmount": amount(high)? }))
}

/// The list's worth for its own account, with how much of the list it covers. None for a list the
/// account does not have.
pub async fn of(
    db: &mut Session,
    list: &str,
    account: &str,
    valued_at: &str,
) -> Result<Option<(Value, Coverage)>, Failed> {
    let rows = db
        .query(
            SOURCE,
            &[
                (&list, Type::TEXT),
                (&account, Type::TEXT),
                (&valued_at, Type::TEXT),
            ],
        )
        .await?;
    let Some(first) = rows.first() else {
        return Ok(None);
    };
    let visibility: String = column(first, 0)?;
    let mut lines = Vec::with_capacity(rows.len());
    for row in &rows {
        // A list without lines is one row that holds none.
        if column::<Option<&str>>(row, 1)?.is_some() {
            lines.push(Line::read(row)?);
        }
    }
    let (summary, valued, coverage) = value(&lines, valued_at)?;
    let snapshot = json!({
        "contractVersion": 1,
        "listId": list,
        "visibility": visibility,
        "summary": summary,
        "lines": valued,
    });
    Ok(Some((snapshot, coverage)))
}

/// `calculateSavedListValuation`
fn value(lines: &[Line], valued_at: &str) -> Result<(Value, Vec<Value>, Coverage), Failed> {
    let mut coverage = Coverage::default();
    let mut valued = Vec::with_capacity(lines.len());
    let mut total: Option<i128> = None;
    // None once a priced line has no band, since a total of some bands would claim too much.
    let mut total_band = Some((0_i128, 0_i128));
    let mut earliest: Option<&Estimate> = None;
    for line in lines {
        let standing = match &line.estimate {
            Some(estimate) => estimate.standing()?,
            None => Standing::Missing,
        };
        let units = i64::from(line.quantity);
        let count = |count: &mut Count| {
            count.lines += 1;
            count.units += units;
        };
        count(&mut coverage.total);
        count(match standing {
            Standing::Priced => &mut coverage.priced,
            Standing::Stale => &mut coverage.stale,
            Standing::Missing => &mut coverage.missing,
        });
        let shown = line
            .estimate
            .as_ref()
            .filter(|_| standing != Standing::Missing);
        let mut of_line = json!({
            "lineId": line.id,
            "catalogItemId": line.item,
            "productId": line.product,
            "trackedQuantity": line.quantity,
            "status": standing.name(),
            "unitEstimateAmount": null,
            "estimatedValueAmount": null,
            "estimatedValueBand": null,
            "currencyCode": null,
            "confidence": shown.map(|estimate| &estimate.confidence),
            "estimatedAt": shown.map(|estimate| &estimate.estimated_at),
            "freshUntil": shown.map(|estimate| &estimate.fresh_until),
            "estimateVersion": shown.map(|estimate| &estimate.version),
        });
        if let Some(estimate) = shown.filter(|_| standing == Standing::Priced) {
            if estimate.confidence == "low" {
                count(&mut coverage.low_confidence);
            }
            let times = |cents: i64| i128::from(cents) * i128::from(units);
            let worth = times(estimate.cents);
            let worth_band = estimate.band.map(|(low, high)| (times(low), times(high)));
            of_line["unitEstimateAmount"] = json!(estimate.amount);
            of_line["estimatedValueAmount"] = json!(amount(worth)?);
            of_line["estimatedValueBand"] = worth_band.map(band).transpose()?.into();
            of_line["currencyCode"] = json!(estimate.currency.to_lowercase());
            total = Some(total.unwrap_or(0) + worth);
            total_band = total_band
                .zip(worth_band)
                .map(|(sum, of_line)| (sum.0 + of_line.0, sum.1 + of_line.1));
            if earliest.is_none_or(|earliest| estimate.estimated_ms < earliest.estimated_ms) {
                earliest = Some(estimate);
            }
        }
        valued.push(of_line);
    }
    let total_band = total_band.filter(|_| total.is_some());
    let summary = json!({
        "estimatedTotalAmount": total.map(amount).transpose()?,
        "estimatedTotalBand": total_band.map(band).transpose()?,
        "currencyCode": CURRENCY,
        "coverage": {
            "priced": coverage.priced.json(),
            "total": coverage.total.json(),
            "missing": coverage.missing.json(),
            "stale": coverage.stale.json(),
            "lowConfidence": coverage.low_confidence.json(),
        },
        "estimateAsOf": earliest.map(|estimate| &estimate.estimated_at),
        "valuedAt": valued_at,
    });
    Ok((summary, valued, coverage))
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "2026-07-13T12:00:00.000Z";

    fn estimate(cents: i64) -> Estimate {
        Estimate {
            version: "estimate-1".into(),
            amount: amount(cents.into()).unwrap(),
            cents,
            band: Some((cents - 50, cents + 50)),
            currency: "USD".into(),
            confidence: "high".into(),
            estimated_at: "2026-07-13 10:00:00+00".into(),
            estimated_ms: 10,
            fresh_until: "2026-07-14 10:00:00+00".into(),
            is_fresh: true,
            disclosure: "account".into(),
        }
    }

    fn line(quantity: i32, estimate: Option<Estimate>) -> Line {
        Line {
            id: "sll_1".into(),
            item: "itm_1".into(),
            product: "itm_1::".into(),
            quantity,
            estimate,
        }
    }

    fn counts(coverage: Coverage) -> [(usize, i64); 5] {
        [
            coverage.priced,
            coverage.total,
            coverage.missing,
            coverage.stale,
            coverage.low_confidence,
        ]
        .map(|count| (count.lines, count.units))
    }

    #[test]
    fn a_list_is_worth_what_its_priced_lines_are() {
        let earlier = Estimate {
            confidence: "low".into(),
            estimated_at: "2026-07-13 09:00:00+00".into(),
            estimated_ms: 9,
            ..estimate(1_000)
        };
        let stale = Estimate {
            is_fresh: false,
            ..estimate(900)
        };
        let lines = [
            line(3, Some(estimate(250))),
            line(2, None),
            line(4, Some(stale)),
            line(1, Some(earlier)),
        ];
        let (summary, valued, coverage) = value(&lines, AT).unwrap();
        assert_eq!(counts(coverage), [(2, 4), (4, 10), (1, 2), (1, 4), (1, 1)]);
        assert_eq!(summary["estimatedTotalAmount"], "17.50");
        assert_eq!(
            summary["estimatedTotalBand"],
            json!({ "lowAmount": "15.50", "highAmount": "19.50" })
        );
        assert_eq!(summary["estimateAsOf"], "2026-07-13 09:00:00+00");
        assert_eq!(valued[0]["estimatedValueAmount"], "7.50");
        assert_eq!(valued[0]["currencyCode"], "usd");
        assert_eq!(valued[1]["confidence"], Value::Null);
        assert_eq!(valued[2]["status"], "stale");
        assert_eq!(valued[2]["estimatedValueAmount"], Value::Null);
        assert_eq!(valued[2]["freshUntil"], "2026-07-14 10:00:00+00");
    }

    #[test]
    fn nothing_known_is_no_amount_rather_than_zero() {
        for lines in [&[][..], &[line(5, None)]] {
            let (summary, _, _) = value(lines, AT).unwrap();
            assert_eq!(summary["estimatedTotalAmount"], Value::Null);
            assert_eq!(summary["estimatedTotalBand"], Value::Null);
            assert_eq!(summary["estimateAsOf"], Value::Null);
        }
        let without_band = Estimate {
            band: None,
            ..estimate(100)
        };
        let lines = [line(1, Some(estimate(100))), line(1, Some(without_band))];
        let (summary, valued, _) = value(&lines, AT).unwrap();
        assert_eq!(summary["estimatedTotalAmount"], "2.00");
        assert_eq!(summary["estimatedTotalBand"], Value::Null);
        assert_eq!(valued[1]["estimatedValueBand"], Value::Null);
    }

    #[test]
    fn an_estimate_is_shown_to_whom_it_is_disclosed_in_the_list_s_currency() {
        let standing = |change: fn(&mut Estimate)| {
            let mut estimate = estimate(100);
            change(&mut estimate);
            estimate.standing()
        };
        assert_eq!(standing(|_| ()), Ok(Standing::Priced));
        assert_eq!(
            standing(|one| one.disclosure = "public".into()),
            Ok(Standing::Priced)
        );
        assert_eq!(
            standing(|one| one.disclosure = "internal".into()),
            Ok(Standing::Missing)
        );
        assert_eq!(
            standing(|one| one.currency = " eur".into()),
            Ok(Standing::Missing)
        );
        assert_eq!(standing(|one| one.is_fresh = false), Ok(Standing::Stale));
        assert_eq!(
            standing(|one| one.currency = "dollar".into()),
            Err(unreadable())
        );
    }

    #[test]
    fn the_largest_list_has_an_exact_worth() {
        let most = Estimate {
            band: None,
            ..estimate(999_999_999_999)
        };
        let lines = vec![line(1_000_000, Some(most)); 10_000];
        let (summary, _, _) = value(&lines, AT).unwrap();
        assert_eq!(summary["estimatedTotalAmount"], "99999999999900000000.00");
        assert_eq!(amount(-1), Err(unreadable()));
    }
}
