//! The one read of the Commercial Terms home: `home/api/home-read.ts` and `route.ts`.

use crate::{Listed, Row, agreements, schedules};
use chase_sets_api_mounts::{Answer, Failed, Page, Query, rows};
use chase_sets_event_store::{Pool, now};
use http::StatusCode;
use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use serde_json::{Value, json};
use std::{cmp::Ordering, sync::LazyLock};

pub const INCOMPLETE: &str = "Commercial Terms unavailable";

/// `SOURCE_PAGE_SIZE`. More schedules or agreements than this cannot be told whole.
const WHOLE: Page = Page {
    limit: 250,
    offset: 0,
};

/// `COMMERCIAL_TERMS_SCHEDULE_LAUNCH_VALUES.business`
const LAUNCH_PERCENTAGE: i64 = 850;
const LAUNCH_FIXED: &str = "0.10";
const LAUNCH_SHIPPING: i64 = 500;

static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
    Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
        .expect("the collation of en-US is compiled in")
});

/// `GET /home`
pub async fn read(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let at = now();
    let selected = query.get("schedule").filter(|id| !id.is_empty());
    let schedules = schedules::page(db, WHOLE).await?;
    let agreements = agreements::page(db, None, WHOLE).await?;
    if !(is_whole(&schedules) && is_whole(&agreements)) {
        return Ok(Answer::error(
            StatusCode::SERVICE_UNAVAILABLE,
            "commercial_terms_home_incomplete",
            INCOMPLETE,
        ));
    }
    let home = resolved(&schedules.items, &agreements.items, &at, selected)?;
    Ok(Answer::ok(home))
}

fn is_whole(listed: &Listed) -> bool {
    listed.total <= WHOLE.limit && listed.items.len() as i64 == listed.total
}

/// A schedule or an agreement, by what orders it. Its times are texts of one form, whose order is
/// that of the times.
struct Term<'a> {
    kind: &'static str,
    id: &'a str,
    is_active: bool,
    from: &'a str,
    until: Option<&'a str>,
    updated: &'a str,
    row: &'a Row,
}

impl<'a> Term<'a> {
    fn all(kind: &'static str, id: &str, rows: &'a [Row]) -> Result<Vec<Self>, Failed> {
        let read = |row: &'a Row| {
            let text = |column: &str| row.get(column).and_then(Value::as_str);
            Some(Self {
                kind,
                id: text(id)?,
                is_active: text("status")? == "active",
                from: text("effective_from")?,
                until: text("effective_until"),
                updated: text("updated_at")?,
                row,
            })
        };
        let terms: Option<Vec<_>> = rows.iter().map(read).collect();
        terms.ok_or_else(rows::unread)
    }

    fn is_current(&self, at: &str) -> bool {
        self.is_active && self.until.is_none_or(|until| until > at)
    }

    fn told(&self, at: &str) -> Value {
        let (phase, phase_at) = match self.until {
            _ if self.from > at => ("scheduled", self.from),
            Some(until) if self.kind == "agreement" => ("expiring", until),
            _ => ("in_effect", self.from),
        };
        json!({
            "kind": self.kind,
            "id": self.id,
            "phase": phase,
            "phaseAt": phase_at,
            "item": self.row,
        })
    }
}

/// The schedule that gives a type of account its fees, but for one schedule.
fn in_effect<'a>(
    schedules: &'a [Term<'a>],
    account_type: Option<&Value>,
    at: &str,
    but: Option<&str>,
) -> Option<&'a Row> {
    let latest = |left: &&Term<'_>, right: &&Term<'_>| {
        let by_time = (right.from, right.updated).cmp(&(left.from, left.updated));
        by_time.then_with(|| COLLATOR.compare(right.id, left.id))
    };
    let held = schedules.iter().filter(|it| {
        it.row.get("account_type") == account_type
            && Some(it.id) != but
            && it.is_current(at)
            && it.from <= at
    });
    held.min_by(latest).map(|it| it.row)
}

/// What a form for new terms begins with.
fn starting(schedule: Option<&Row>, at: &str) -> Value {
    let Some(schedule) = schedule else {
        return json!({
            "label": null,
            "marketplace_sales_fee_percentage_bps": LAUNCH_PERCENTAGE,
            "marketplace_sales_fee_fixed_amount": LAUNCH_FIXED,
            "shipping_allowance_percentage_bps": LAUNCH_SHIPPING,
            "status": "active",
            "effective_from": at,
            "effective_until": null,
        });
    };
    let told = |column: &str| schedule.get(column);
    json!({
        "label": told("label"),
        "marketplace_sales_fee_percentage_bps": told("marketplace_sales_fee_percentage_bps"),
        "marketplace_sales_fee_fixed_amount": told("marketplace_sales_fee_fixed_amount"),
        "shipping_allowance_percentage_bps": told("shipping_allowance_percentage_bps"),
        "status": told("status"),
        "effective_from": told("effective_from"),
        "effective_until": told("effective_until"),
    })
}

/// The same for the terms of one account, which follow the schedule's shipping allowance until they
/// state their own.
fn starting_override(schedule: Option<&Row>, at: &str) -> Value {
    let mut terms = starting(schedule, at);
    terms["shipping_allowance_percentage_bps"] = Value::Null;
    terms
}

/// `resolveCommercialTermsHome`
fn resolved(
    schedules: &[Row],
    agreements: &[Row],
    at: &str,
    selected: Option<&str>,
) -> Result<Value, Failed> {
    let schedules = Term::all("schedule", "schedule_id", schedules)?;
    let agreements = Term::all("agreement", "agreement_id", agreements)?;
    let of = |account_type: &str| in_effect(&schedules, Some(&account_type.into()), at, None);
    let (personal, business, enterprise) = (of("personal"), of("business"), of("enterprise"));
    let mut active: Vec<&Term<'_>> = schedules.iter().chain(&agreements).collect();
    active.retain(|it| it.is_current(at));
    active.sort_by(|left, right| match right.from.cmp(left.from) {
        Ordering::Equal => COLLATOR.compare(left.id, right.id),
        order => order,
    });
    let selected = schedules.iter().find(|it| Some(it.id) == selected);
    let comparison =
        selected.and_then(|it| in_effect(&schedules, it.row.get("account_type"), at, Some(it.id)));
    Ok(json!({
        "resolvedAt": at,
        "schedulesInEffect": {
            "personal": personal,
            "business": business,
            "enterprise": enterprise,
        },
        "activeTerms": active.iter().map(|it| it.told(at)).collect::<Vec<_>>(),
        "startingTerms": {
            "schedule": starting(business, at),
            "override": {
                "personal": starting_override(personal, at),
                "business": starting_override(business, at),
                "enterprise": starting_override(enterprise, at),
                "default": starting_override(None, at),
            },
        },
        "scheduleComparison": comparison,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "2026-06-01T00:00:00.000Z";
    const BEFORE: &str = "2026-05-01T00:00:00.000Z";
    const AFTER: &str = "2026-07-01T00:00:00.000Z";

    fn term(id: (&str, &str), account_type: Value, from: &str, until: Option<&str>) -> Row {
        let row = json!({
            id.0: id.1,
            "label": id.1,
            "account_type": account_type,
            "status": "active",
            "effective_from": from,
            "effective_until": until,
            "updated_at": BEFORE,
        });
        row.as_object().unwrap().clone()
    }

    fn schedule(id: &str, account_type: Value, from: &str, until: Option<&str>) -> Row {
        term(("schedule_id", id), account_type, from, until)
    }

    fn home(schedules: &[Row], agreements: &[Row], selected: Option<&str>) -> Value {
        resolved(schedules, agreements, AT, selected).unwrap()
    }

    #[test]
    fn terms_begin_at_their_first_moment_and_end_before_their_last() {
        let begun = schedule("begun", json!("business"), AT, None);
        let ended = schedule("ended", json!("personal"), BEFORE, Some(AT));
        let told = home(&[begun, ended], &[], None);
        assert_eq!(
            told["schedulesInEffect"]["business"]["schedule_id"],
            "begun"
        );
        assert_eq!(told["schedulesInEffect"]["personal"], Value::Null);
        assert_eq!(told["activeTerms"].as_array().unwrap().len(), 1);
        assert_eq!(told["startingTerms"]["schedule"]["label"], "begun");
        assert_eq!(
            told["startingTerms"]["override"]["personal"]["status"],
            "active"
        );
    }

    #[test]
    fn of_two_schedules_the_later_one_holds_and_then_the_one_whose_id_reads_last() {
        let types = || json!("business");
        let mut revised = schedule("c", types(), BEFORE, None);
        revised.insert("updated_at".into(), AT.into());
        let mut schedules = vec![
            schedule("a", types(), BEFORE, None),
            schedule("B", types(), BEFORE, None),
            schedule("b", types(), BEFORE, None),
        ];
        let holds = |schedules: &[Row]| {
            home(schedules, &[], None)["schedulesInEffect"]["business"]["schedule_id"].clone()
        };
        assert_eq!(holds(&schedules), "B");
        schedules.push(revised);
        assert_eq!(holds(&schedules), "c");
        schedules.push(schedule("a2", types(), AT, None));
        assert_eq!(holds(&schedules), "a2");
        schedules.push(schedule("d", types(), AFTER, None));
        assert_eq!(holds(&schedules), "a2");
    }

    #[test]
    fn active_terms_begin_with_the_last_to_start_and_say_where_they_stand() {
        let agreement =
            |id: &str, from: &str, until| term(("agreement_id", id), json!(null), from, until);
        let told = home(
            &[
                schedule("s2", json!("business"), BEFORE, Some(AFTER)),
                schedule("s1", json!("business"), AFTER, None),
            ],
            &[
                agreement("A1", BEFORE, Some(AFTER)),
                agreement("a1", BEFORE, None),
            ],
            None,
        );
        let terms = told["activeTerms"].as_array().unwrap().iter();
        let short = terms.map(|term| json!([term["id"], term["phase"], term["phaseAt"]]));
        assert_eq!(
            short.collect::<Vec<_>>(),
            [
                json!(["s1", "scheduled", AFTER]),
                json!(["a1", "in_effect", BEFORE]),
                json!(["A1", "expiring", AFTER]),
                json!(["s2", "in_effect", BEFORE]),
            ]
        );
    }

    #[test]
    fn a_chosen_schedule_is_compared_with_the_other_one_of_its_type() {
        let schedules = [
            schedule("mine", json!("business"), AFTER, None),
            schedule("held", json!("business"), BEFORE, None),
            schedule("odd", json!(null), BEFORE, None),
            schedule("odder", json!(null), BEFORE, None),
        ];
        for (selected, compared) in [
            (Some("mine"), json!("held")),
            (Some("held"), json!(null)),
            (Some("odder"), json!("odd")),
            (Some("none"), json!(null)),
            (None, json!(null)),
        ] {
            let told = home(&schedules, &[], selected);
            let row = &told["scheduleComparison"];
            assert_eq!(row["schedule_id"], compared, "{selected:?}");
        }
    }
}
