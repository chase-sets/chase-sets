//! How reliably a seller ships and keeps to an order: `route.ts` and `queries.ts` of the seller's metrics.
//!
//! The worker counts them again with each event of the seller. Once a count is older than the days it is
//! of, it is counted again here, as of now, by the worker's own statements.

use crate::{Row, counted, documents};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_marketplace_seller_metrics_runner::{
    self as runner, Counts, ORDER_COUNTS_SQL, SELLER_CANCELLED, SHIPMENT_COUNTS_SQL,
    SUPPORT_COUNTS_SQL,
    policy::{self, LAUNCH, Outcome, Policy},
};
use serde_json::{Value, json};

/// The columns are in the order in which the worker writes them.
const SUMMARY: &str = "SELECT seller_account_id, window_days, orders_created_count, \
    seller_cancelled_count, cancellation_rate::text AS cancellation_rate, \
    shipments_dispatched_count, shipments_on_time_count, \
    on_time_shipment_rate::text AS on_time_shipment_rate, disputes_resolved_count, \
    disputes_against_seller_count, dispute_rate::text AS dispute_rate, \
    missing_responsibility_count, computed_at::text AS computed_at, \
    updated_at::text AS updated_at, \
    computed_at < $2::text::timestamptz - make_interval(days => window_days) AS window_has_passed \
    FROM marketplace_seller_metrics_summary_pages WHERE seller_account_id = $1";

/// `GET /account/seller-metrics`
pub async fn own(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let told = summary(db, account).await?.map(Value::Object);
    Ok(Answer::ok(told.unwrap_or_else(|| uncounted(account))))
}

/// `GET /accounts/{accountId}/behavioral-metrics-chips`: what a buyer is told of a seller, which is
/// never a rate, and nothing where there are too few orders or shipments to tell.
pub async fn chips(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let policy = in_force(db, &now()).await?;
    let summary = match policy.buyer_facing_chips_enabled {
        true => summary(db, account).await?,
        false => None,
    };
    let least = policy.min_display_order_count;
    let told = |count, rate, holds| match &summary {
        Some(summary) => chip(summary, least, count, rate, holds),
        None => Ok(None),
    };
    let ships = told(
        "shipments_dispatched_count",
        "on_time_shipment_rate",
        |rate| rate >= 0.9,
    )?;
    let cancels = told("orders_created_count", "cancellation_rate", |rate| {
        rate <= 0.05
    })?;
    let disputes = told("orders_created_count", "dispute_rate", |rate| rate <= 0.02)?;
    Ok(Answer::ok(json!({
        "sellerAccountId": account,
        "shipsOnTime": ships,
        "lowCancellationRate": cancels,
        "lowDisputeRate": disputes,
    })))
}

/// Whether a rate holds. None where it is of fewer than `least`, or of nothing.
fn chip(
    summary: &Row,
    least: i64,
    count: &str,
    rate: &str,
    holds: fn(f64) -> bool,
) -> Result<Option<bool>, Failed> {
    let is_enough = counted(Some(summary), count)? >= least;
    let rate = match summary.get(rate) {
        Some(Value::String(rate)) => Some(rate.parse().map_err(|_| rows::unread())?),
        Some(Value::Null) => None,
        _ => return Err(rows::unread()),
    };
    Ok(rate.filter(|_| is_enough).map(holds))
}

async fn summary(db: &Pool, account: &str) -> Result<Option<Row>, Failed> {
    let now = now();
    let found = rows::all(db, SUMMARY, &[Bind::Text(account), Bind::Text(&now)]).await?;
    let Some(mut summary) = found.into_iter().next() else {
        return Ok(None);
    };
    match summary.remove("window_has_passed") {
        Some(Value::Bool(false)) => Ok(Some(summary)),
        Some(Value::Bool(true)) => {
            let policy = in_force(db, &now).await?;
            let counts = counts(db, account, &policy, &now).await?;
            recounted(&mut summary, account, &policy, &counts, &now)?;
            Ok(Some(summary))
        }
        _ => Err(rows::unread()),
    }
}

/// A summary with what the worker would write in it now. When it was last written stays.
fn recounted(
    summary: &mut Row,
    account: &str,
    policy: &Policy,
    counts: &Counts,
    now: &str,
) -> Result<(), Failed> {
    let written = runner::summary(account, policy.window_days, counts, now);
    let written = written.ok_or_else(|| Failed("a seller's orders were counted twice".into()))?;
    for ((_, told), written) in summary.iter_mut().zip(written) {
        *told = match written {
            Some(number) if told.is_number() => {
                number.parse::<i64>().map_err(|_| rows::unread())?.into()
            }
            written => written.into(),
        };
    }
    Ok(())
}

async fn counts(db: &Pool, account: &str, policy: &Policy, now: &str) -> Result<Counts, Failed> {
    let of = [
        Bind::Text(account),
        Bind::Text(now),
        Bind::Whole(policy.window_days),
    ];
    let and = |last| [of[0], of[1], of[2], last];
    let orders = counted_by(db, ORDER_COUNTS_SQL, &and(Bind::Text(SELLER_CANCELLED))).await?;
    let hours = Bind::Whole(policy.dispatch_window_hours);
    let shipments = counted_by(db, SHIPMENT_COUNTS_SQL, &and(hours)).await?;
    let support = counted_by(db, SUPPORT_COUNTS_SQL, &of).await?;
    Ok(Counts {
        orders_created: count(&orders, "orders_created_count")?,
        seller_cancelled: count(&orders, "seller_cancelled_count")?,
        shipments_dispatched: count(&shipments, "shipments_dispatched_count")?,
        shipments_on_time: count(&shipments, "shipments_on_time_count")?,
        resolved: count(&support, "resolved_count")?,
        resolved_orders: count(&support, "resolved_order_count")?,
        seller_responsible_orders: count(&support, "seller_responsible_order_count")?,
        missing_responsibility: count(&support, "missing_responsibility_count")?,
    })
}

async fn counted_by(db: &Pool, sql: &str, binds: &[Bind<'_>]) -> Result<Row, Failed> {
    let found = rows::all(db, &stated(sql), binds).await?;
    found.into_iter().next().ok_or_else(rows::unread)
}

/// A statement of the worker's, which leaves the kinds of its parameters to the database. They are named
/// here: a time is text, and a number is wider than an interval takes.
fn stated(sql: &str) -> String {
    sql.replace("$2::timestamptz", "$2::text::timestamptz")
        .replace("=> $3)", "=> $3::bigint::integer)")
        .replace("=> $4)", "=> $4::bigint::integer)")
}

fn count(row: &Row, column: &str) -> Result<i32, Failed> {
    let count = counted(Some(row), column)?;
    i32::try_from(count).map_err(|_| rows::unread())
}

/// The policy at `now`, or the one the TypeScript is compiled with.
async fn in_force(db: &Pool, now: &str) -> Result<Policy, Failed> {
    match documents::in_force(db, policy::POLICY_KEY, now).await? {
        None => Ok(LAUNCH),
        Some(found) => match policy::decode(&found.value) {
            Outcome::Value(policy) => Ok(policy),
            _ => Err(documents::unread()),
        },
    }
}

/// A seller nothing was counted of.
fn uncounted(account: &str) -> Value {
    json!({
        "seller_account_id": account,
        "window_days": 0,
        "orders_created_count": 0,
        "seller_cancelled_count": 0,
        "cancellation_rate": null,
        "shipments_dispatched_count": 0,
        "shipments_on_time_count": 0,
        "on_time_shipment_rate": null,
        "disputes_resolved_count": 0,
        "disputes_against_seller_count": 0,
        "dispute_rate": null,
        "missing_responsibility_count": 0,
        "computed_at": null,
        "updated_at": null,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_projection_runner::js;

    fn row(value: Value) -> Row {
        let Value::Object(row) = value else {
            panic!("no row")
        };
        row
    }

    fn stored() -> Row {
        row(json!({
            "seller_account_id": "acc_1",
            "window_days": 90,
            "orders_created_count": 20,
            "seller_cancelled_count": 9,
            "cancellation_rate": "0.4500",
            "shipments_dispatched_count": 9,
            "shipments_on_time_count": 9,
            "on_time_shipment_rate": "1.0000",
            "disputes_resolved_count": 1,
            "disputes_against_seller_count": 1,
            "dispute_rate": "0.0500",
            "missing_responsibility_count": 1,
            "computed_at": "2026-01-01 00:00:00+00",
            "updated_at": "2026-01-02 00:00:00+00",
        }))
    }

    #[test]
    fn a_count_that_is_too_old_is_told_in_the_same_columns() {
        let counts = Counts {
            orders_created: 3,
            seller_cancelled: 1,
            missing_responsibility: 2,
            ..Counts::default()
        };
        let policy = Policy {
            window_days: 30,
            ..LAUNCH
        };
        let mut told = stored();
        recounted(
            &mut told,
            "acc_1",
            &policy,
            &counts,
            "2026-12-01T00:00:00.000Z",
        )
        .unwrap();
        assert_eq!(
            js::stringify(&Value::Object(told)),
            js::stringify(&json!({
                "seller_account_id": "acc_1",
                "window_days": 30,
                "orders_created_count": 3,
                "seller_cancelled_count": 1,
                "cancellation_rate": "0.3333",
                "shipments_dispatched_count": 0,
                "shipments_on_time_count": 0,
                "on_time_shipment_rate": null,
                "disputes_resolved_count": 0,
                "disputes_against_seller_count": 0,
                "dispute_rate": "0.0000",
                "missing_responsibility_count": 2,
                "computed_at": "2026-12-01T00:00:00.000Z",
                "updated_at": "2026-01-02 00:00:00+00",
            }))
        );
        let twice = Counts {
            seller_responsible_orders: 1,
            ..counts
        };
        assert!(recounted(&mut stored(), "acc_1", &policy, &twice, "").is_err());
    }

    #[test]
    fn a_seller_nothing_was_counted_of_is_told_in_the_same_columns() {
        let names = |row: &Row| row.keys().cloned().collect::<Vec<_>>();
        assert_eq!(names(&row(uncounted("acc_1"))), names(&stored()));
    }

    #[test]
    fn a_rate_of_too_few_is_no_chip() {
        let told = |least, count, rate, holds| chip(&stored(), least, count, rate, holds).unwrap();
        let (ships, rate) = ("shipments_dispatched_count", "on_time_shipment_rate");
        assert_eq!(told(9, ships, rate, |rate| rate >= 0.9), Some(true));
        assert_eq!(told(10, ships, rate, |rate| rate >= 0.9), None);
        let (orders, rate) = ("orders_created_count", "cancellation_rate");
        assert_eq!(told(20, orders, rate, |rate| rate <= 0.05), Some(false));
        let mut unrated = stored();
        unrated[rate] = Value::Null;
        assert_eq!(chip(&unrated, 1, orders, rate, |_| true), Ok(None));
        unrated[rate] = 0.5.into();
        assert!(chip(&unrated, 1, orders, rate, |_| true).is_err());
    }

    #[test]
    fn the_workers_statements_take_what_is_sent_here() {
        for (sql, numbers) in [
            (ORDER_COUNTS_SQL, 1),
            (SHIPMENT_COUNTS_SQL, 2),
            (SUPPORT_COUNTS_SQL, 1),
        ] {
            let stated = stated(sql);
            assert_eq!(stated.matches("$2::text::timestamptz").count(), 1, "{sql}");
            assert_eq!(stated.matches("$2").count(), 1, "{sql}");
            assert_eq!(
                stated.matches("::bigint::integer)").count(),
                numbers,
                "{sql}"
            );
            assert_eq!(sql.matches("=> $").count(), numbers, "{sql}");
        }
    }
}
