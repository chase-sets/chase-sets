//! Disputes whose report never arrived: `missed-dispute-reports.ts`. Stripe lists its own reports for all payments at
//! once, so it is asked once an hour however many payments there are. A report goes the way a delivery goes, under its
//! own id, and whichever of the two comes second changes nothing.

use super::{Delivery, Ear, Trouble};
use chase_sets_api_mounts::reports::{Class, occurred_at};
use chase_sets_event_store::{DbError, Param, Type, column, create_id};
use chase_sets_projection_runner::time;
use chase_sets_stripe::events::{self, Happened};
use serde_json::{Value, json};
use std::collections::HashSet;

const KIND: &str = "processor-dispute-reports";
const MINUTE: i64 = 60 * 1_000;
const HOUR: i64 = 60 * MINUTE;
/// How long Stripe keeps its reports.
const LOOK_BACK: i64 = 30 * 24 * HOUR;
/// A report this new is most likely still on its way.
const DELIVERY: i64 = 15 * MINUTE;
/// A payment of ours is on record long before this. A report that still names none is not about one.
const UNKNOWN: i64 = 24 * HOUR;
/// Each report can take a few requests to Stripe.
const AT_ONCE: usize = 20;

/// `hasReconciliationRunSince`
const ASKED: &str = "\
SELECT 1 FROM payments_reconciliation_runs
WHERE kind = $1 AND completed_at > $2::text::timestamptz
LIMIT 1";

/// `listRecordedProviderEvents`
const RECEIVED: &str = "\
SELECT provider_event_id FROM payments_provider_webhook_events
WHERE provider_event_id = ANY($1::text[])";

/// `listProviderEventsLeftOut`
const LEFT_OUT: &str = "\
SELECT DISTINCT left_out.provider_event_id
FROM payments_reconciliation_runs AS runs,
  jsonb_array_elements_text(runs.summary -> 'left_out') AS left_out (provider_event_id)
WHERE runs.kind = $1 AND runs.completed_at > $2::text::timestamptz";

/// `recordPaymentReconciliationRun`
const RECORD: &str = "\
INSERT INTO payments_reconciliation_runs (
  reconciliation_run_id, kind, checked_count, attention_count, status, summary, started_at, completed_at
) VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, $7::text::timestamptz, $7::text::timestamptz)
ON CONFLICT (reconciliation_run_id) DO NOTHING";

/// `MissedDisputeReports`, of a lookup that asked Stripe.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Found {
    /// How many reports were never recorded.
    pub missed: usize,
    pub recorded: Vec<String>,
    /// Those that name no payment of ours yet. They are looked at again for a day.
    pub waiting: Vec<String>,
    /// What an operator is told: the report, where it is about one, and why.
    pub attention: Vec<(Option<String>, String)>,
}

impl Found {
    fn told(&mut self, id: &str, reason: impl Into<String>) {
        self.attention.push((Some(id.to_owned()), reason.into()));
    }
}

/// `listDisputeReports` as this host reads them, the oldest first. None where one of them cannot be read.
fn read(mut reports: Vec<Value>) -> Option<Vec<Delivery>> {
    reports.reverse();
    let mut deliveries = Vec::new();
    for raw in &reports {
        let event = events::read(raw).ok()?;
        // The time of whatever is about something is read there.
        let at = match &raw["data"]["object"] {
            Value::Null => continue,
            _ => occurred_at(&raw["created"]).ok()?,
        };
        let Some(event) = event.filter(|event| event.happened == Happened::Disputed) else {
            continue;
        };
        let id = raw["id"].as_str().unwrap_or_default().to_owned();
        deliveries.push(Delivery { id, at, event });
    }
    Some(deliveries)
}

/// `reportsForThisLookup`: at most as many as one lookup takes in, the oldest first. When more wait, each hour starts
/// further on, so the ones that keep failing do not use up every lookup.
fn turn<T>(mut missed: Vec<T>, now: i64) -> Vec<T> {
    let count = missed.len();
    if count <= AT_ONCE {
        return missed;
    }
    let hour = now.div_euclid(HOUR) as usize;
    let start = hour * AT_ONCE % count;
    let end = start + AT_ONCE;
    let wrapped = end.saturating_sub(count);
    missed.truncate(end);
    let mut taken = missed.split_off(start);
    missed.truncate(wrapped);
    missed.append(&mut taken);
    missed
}

fn moment(ms: i64) -> String {
    time::iso(ms).unwrap_or_default()
}

impl Ear<'_> {
    /// Takes in the disputes whose report never arrived. None when Stripe was asked within the last hour. It begins on
    /// no further report once `goes_on` says so, and tells that there were more.
    pub async fn look_up_disputes(
        &self,
        now: i64,
        goes_on: &dyn Fn() -> bool,
    ) -> Result<Option<Found>, DbError> {
        let since = moment(now - HOUR);
        let of: [Param<'_>; 2] = [(&KIND, Type::TEXT), (&since, Type::TEXT)];
        let is_asked = !self.db.session().await?.query(ASKED, &of).await?.is_empty();
        if is_asked {
            return Ok(None);
        }
        let mut found = Found::default();
        let (from, until) = (now - LOOK_BACK, now - DELIVERY);
        let listed = self
            .stripe
            .dispute_reports(from.div_euclid(1_000), until.div_euclid(1_000))
            .await
            .ok();
        let listed = listed.and_then(|(reports, is_all)| Some((read(reports)?, is_all)));
        let Some((reports, is_all)) = listed else {
            // Without an answer the next pass asks again instead of an hour later.
            let reason = "dispute-reports-not-listed".to_owned();
            found.attention.push((None, reason));
            return Ok(Some(found));
        };
        if !is_all {
            let reason = "dispute-report-list-incomplete".to_owned();
            found.attention.push((None, reason));
        }
        let done = self.done_with(&reports, &moment(from)).await?;
        let missed = reports.into_iter().filter(|it| !done.contains(&it.id));
        let missed: Vec<Delivery> = missed.collect();
        found.missed = missed.len();
        let mut left_out = Vec::new();
        for report in turn(missed, now) {
            if !goes_on() {
                let reason = "dispute-reports-cut-short".to_owned();
                found.attention.push((None, reason));
                break;
            }
            let id = report.id.as_str();
            match self.handle(&report).await {
                Ok(told) if !told.is_ignored => found.recorded.push(report.id),
                // The delivery itself came meanwhile.
                Ok(told) if told.class == Some(Class::Repeated) => {}
                // Its place in the inbox keeps this one out of the next lookup.
                Ok(_) => found.told(id, "dispute-of-another-payment"),
                Err(Trouble::Unknown) => {
                    let is_new = match time::parse(&report.at) {
                        time::Parsed::Ms(at) => now - at < UNKNOWN,
                        _ => false,
                    };
                    if is_new {
                        found.waiting.push(report.id);
                    } else {
                        found.told(id, "dispute-of-no-payment");
                        left_out.push(report.id);
                    }
                }
                // One that cannot be recorded keeps none of the others back.
                Err(trouble) => {
                    let cause = trouble.cause();
                    found.told(id, format!("dispute-report-not-recorded:{cause}"));
                }
            }
        }
        self.record_lookup(&found, &left_out, &moment(now)).await?;
        Ok(Some(found))
    }

    /// The reports that are in the inbox, or that an earlier lookup left out for good.
    async fn done_with(
        &self,
        reports: &[Delivery],
        since: &String,
    ) -> Result<HashSet<String>, DbError> {
        let ids: Vec<&str> = reports.iter().map(|report| report.id.as_str()).collect();
        let mut db = self.db.session().await?;
        let mut rows = db.query(RECEIVED, &[(&ids, Type::TEXT_ARRAY)]).await?;
        let of: [Param<'_>; 2] = [(&KIND, Type::TEXT), (since, Type::TEXT)];
        rows.extend(db.query(LEFT_OUT, &of).await?);
        rows.iter().map(|row| column(row, 0)).collect()
    }

    async fn record_lookup(
        &self,
        found: &Found,
        left_out: &[String],
        at: &String,
    ) -> Result<(), DbError> {
        let attention = found
            .attention
            .iter()
            .map(|(id, reason)| json!({ "provider_event_id": id, "reason": reason }));
        let summary = json!({
            "recorded": found.recorded,
            "waiting": found.waiting,
            "left_out": left_out,
            "attention": attention.collect::<Vec<_>>(),
        });
        let status = if found.attention.is_empty() {
            "completed"
        } else {
            "attention-required"
        };
        let count = |many: usize| i32::try_from(many).unwrap_or(i32::MAX);
        let of: [Param<'_>; 7] = [
            (&create_id("rec"), Type::TEXT),
            (&KIND, Type::TEXT),
            (&count(found.missed), Type::INT4),
            (&count(found.attention.len()), Type::INT4),
            (&status, Type::TEXT),
            (&summary.to_string(), Type::TEXT),
            (at, Type::TEXT),
        ];
        self.db.session().await?.execute(RECORD, &of).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn at_most_twenty_are_taken_and_each_hour_starts_further_on() {
        let all = |count: usize| (0..count).collect::<Vec<_>>();
        assert_eq!(turn(all(0), HOUR), all(0));
        assert_eq!(turn(all(20), 7 * HOUR), all(20));
        assert_eq!(turn(all(45), 0), all(20));
        assert_eq!(turn(all(45), HOUR + 1), (20..40).collect::<Vec<_>>());
        // The wrapped ones are older than those before them.
        let wrapped: Vec<usize> = (0..15).chain(40..45).collect();
        assert_eq!(turn(all(45), 2 * HOUR), wrapped);
        for hour in 0..50 {
            let taken = turn(all(21), hour * HOUR);
            assert_eq!(taken.len(), 20, "{hour}");
            assert!(taken.is_sorted(), "{hour} {taken:?}");
        }
    }

    #[test]
    fn reports_are_read_from_the_oldest_on_and_all_or_none() {
        let report = |id: &str, told: &str, created: Value| {
            let object = json!({ "id": "dp_1", "payment_intent": "pi_1", "status": "lost" });
            json!({ "id": id, "type": told, "created": created, "data": { "object": object } })
        };
        let closed = "charge.dispute.closed";
        let ids = |reports: Vec<Value>| {
            let read = read(reports)?;
            Some(read.into_iter().map(|it| it.id).collect::<Vec<_>>())
        };
        let listed = vec![
            report("evt_3", closed, json!(3)),
            report("evt_2", "charge.dispute.funds_withdrawn", json!(2)),
            json!({ "id": "evt_x", "type": closed, "created": "never" }),
            report("evt_1", closed, json!(1)),
        ];
        assert_eq!(ids(listed), Some(vec!["evt_1".into(), "evt_3".into()]));
        let untimed = vec![
            report("evt_3", closed, json!(3)),
            report("evt_2", closed, json!(1e15)),
        ];
        assert_eq!(ids(untimed), None);
        let mut unreadable = report("evt_1", closed, json!(1));
        unreadable["data"]["object"]["status"] = json!(4);
        assert_eq!(ids(vec![unreadable]), None);
    }
}
