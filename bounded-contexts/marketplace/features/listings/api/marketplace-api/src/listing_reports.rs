//! What reports of a listing come to: where enough of them come from enough reporters within so many days, the
//! listing goes off sale. `repairListingThreshold` of the reports' `runtime.ts`, by the policy of
//! `listing-report-auto-unlist-policy.ts`.

use crate::{
    Row,
    attempts::Trouble,
    changes::{Maker, Stop, event},
    documents, listing_changes,
    reports::{Kept, fingerprint},
    streams,
};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{
    AppendIdentified, Expected, Identified, Pool, Stored, create_id, now,
};
use chase_sets_marketplace_inventory_supply_runner::listing::STREAM;
use chase_sets_marketplace_listing_moderation_runner::{self as moderation, Decision, Reported};
use chase_sets_projection_runner::{
    Fact,
    time::{self, Parsed},
};
use serde_json::Value;
use std::collections::HashSet;

pub const KEY: &str = "marketplace.listing-report-auto-unlist";

const DAY: i64 = 24 * 60 * 60 * 1000;

/// How often a listing that changes meanwhile is looked at.
const PASSES: usize = 3;

/// Every report of a listing, in the order they were stored.
const REPORTS: &str = "SELECT payload->'reportId' AS id, payload->'submittedAt' AS at, \
    payload->'reporterKind' AS kind, payload->'reporterKey' AS reporter, \
    COALESCE(payload->'recovery', 'null'::jsonb) <> 'null'::jsonb AS is_named \
    FROM event_store_events WHERE event_type = 'marketplace.report.submitted' \
    AND payload->'targetType' = '\"listing\"'::jsonb AND payload->'targetId' = to_jsonb($1::text) \
    ORDER BY global_position";

/// How many reporters within how many days take a listing off sale.
#[derive(Debug, PartialEq)]
struct Policy {
    reporters: i64,
    days: i64,
}

/// What the TypeScript is compiled with.
const USUAL: Policy = Policy {
    reporters: 3,
    days: 7,
};

impl Policy {
    async fn in_force(db: &Pool) -> Result<Self, Failed> {
        match documents::in_force(db, KEY, &now()).await? {
            Some(found) => Self::read(&found.value).ok_or_else(documents::unread),
            None => Ok(USUAL),
        }
    }

    /// `decodeMarketplaceListingReportAutoUnlistPolicyValue`
    fn read(value: &Value) -> Option<Self> {
        let value = value.as_object().filter(|value| value.len() == 2)?;
        let whole = |name, least, most| {
            let number = value.get(name)?.as_f64()?;
            let is_one = number.fract() == 0.0 && (least..=most).contains(&number);
            is_one.then_some(number as i64)
        };
        Some(Self {
            reporters: whole("distinctReporterThreshold", 2.0, 100.0)?,
            days: whole("windowDays", 1.0, 90.0)?,
        })
    }
}

/// What the reports of a listing come to.
#[derive(Debug, PartialEq)]
pub struct Counted {
    pub reporters: i64,
    pub enough: i64,
    /// Whether the report that was counted for took the listing off sale.
    pub is_unlisted: bool,
    /// What took it off sale just now, for the answer to name.
    pub stored: Vec<Stored>,
}

/// A report that can take the listing off sale.
#[derive(Debug, PartialEq)]
struct Enough {
    id: String,
    at: String,
    ms: i64,
}

fn ms(at: &str) -> Option<i64> {
    match time::parse(at) {
        Parsed::Ms(ms) => Some(ms),
        _ => None,
    }
}

/// How many reported it since `since`, and each report from the one on with which they were enough.
fn counted(reports: &[Row], enough: i64, since: i64) -> Result<(i64, Vec<Enough>), Stop> {
    let mut reporters = HashSet::new();
    let mut eligible = Vec::new();
    for report in reports {
        let said = |name: &str| report.get(name).and_then(Value::as_str);
        let Some((at, ms)) = said("at").and_then(|at| Some((at, ms(at)?))) else {
            continue;
        };
        if ms < since {
            continue;
        }
        let (Some(id), Some(reporter)) = (said("id"), said("reporter")) else {
            return Err(Stop::Attempt(Trouble::ReportsIncomplete));
        };
        reporters.insert(if report.get("is_named") == Some(&true.into()) {
            reporter.to_owned()
        } else {
            // It was stored before reporters were known by their fingerprints alone.
            let name = ["account:", "visitor:"]
                .into_iter()
                .find_map(|kind| reporter.strip_prefix(kind));
            fingerprint(said("kind").unwrap_or_default(), name.unwrap_or(reporter))
        });
        if reporters.len() as i64 >= enough {
            eligible.push(Enough {
                id: id.to_owned(),
                at: at.to_owned(),
                ms,
            });
        }
    }
    Ok((reporters.len() as i64, eligible))
}

/// Counts the reports of `listing` for the one that was just made or found, and takes the listing off sale where
/// they are enough.
pub async fn settle(
    db: &Pool,
    maker: &Maker,
    listing: &str,
    report: &Kept,
) -> Result<Counted, Stop> {
    let policy = Policy::in_force(db).await?;
    let reports = rows::all(db, REPORTS, &[Bind::Text(listing)]).await?;
    let at = ms(&report.at).ok_or(Stop::Attempt(Trouble::ReportIncomplete))?;
    let since = at - policy.days * DAY;
    let (reporters, eligible) = counted(&reports, policy.reporters, since)?;
    let mut counted = Counted {
        reporters,
        enough: policy.reporters,
        is_unlisted: false,
        stored: Vec::new(),
    };
    if !eligible.is_empty() {
        (counted.is_unlisted, counted.stored) =
            unlisted(db, maker, listing, &report.id, &eligible, &counted).await?;
    }
    Ok(counted)
}

async fn unlisted(
    db: &Pool,
    maker: &Maker,
    listing: &str,
    report: &str,
    eligible: &[Enough],
    counted: &Counted,
) -> Result<(bool, Vec<Stored>), Stop> {
    let stream = format!("{STREAM}{listing}");
    let mut passes = PASSES;
    loop {
        passes -= 1;
        let facts = streams::whole(db, &stream, None).await?.facts;
        let (is_unlisted, removal) =
            step(&facts, report, eligible, counted, &create_id("lea")).map_err(unread)?;
        let Some(Decision { kind, payload }) = removal else {
            return Ok((is_unlisted, Vec::new()));
        };
        let is_for_this = payload["reportId"] == *report;
        let events = [Identified {
            id: create_id("evt"),
            event: event(kind, payload),
        }];
        let append = AppendIdentified {
            stream: &stream,
            expected: Expected::Version(facts.len() as i64),
            context: &maker.context,
            events: &events,
        };
        match listing_changes::closing(db, listing, &[append]).await {
            Ok(stored) => return Ok((is_unlisted || is_for_this, stored)),
            Err(listing_changes::Stop::Overtaken | listing_changes::Stop::Awaited(_))
                if passes > 0 => {}
            Err(listing_changes::Stop::Awaited(why)) => return Err(Failed(why.into()).into()),
            Err(listing_changes::Stop::Failed(failed)) => return Err(failed.into()),
            Err(_) => return Err(Stop::Overtaken),
        }
    }
}

/// Whether `report` has taken the listing off sale before, and what does so now.
fn step(
    facts: &[Fact],
    report: &str,
    eligible: &[Enough],
    counted: &Counted,
    id: &str,
) -> Result<(bool, Option<Decision>), moderation::Stop> {
    let listing = moderation::fold(facts)?;
    let is_unlisted = listing.is_removed_for(report);
    let Some(activated) = listing.activated.filter(|_| listing.active) else {
        return Ok((is_unlisted, None));
    };
    let activated = &facts[activated].occurred_at;
    let since = ms(activated).ok_or(moderation::Stop::Time)?;
    let unapplied = || {
        eligible
            .iter()
            .filter(|one| !listing.is_removed_for(&one.id))
    };
    // One made before the listing went on sale takes it off again only for its own reporter, whose attempt
    // broke off.
    let source = unapplied()
        .find(|one| one.ms >= since)
        .or_else(|| unapplied().find(|one| one.id == report));
    let Some(source) = source else {
        return Ok((is_unlisted, None));
    };
    let reported = Reported {
        report: &source.id,
        at: if source.ms < since {
            activated
        } else {
            &source.at
        },
        count: counted.reporters,
        threshold: counted.enough,
    };
    Ok((is_unlisted, moderation::unlist(&listing, reported, id)?))
}

/// What is logged of events no command writes. No value is in it.
pub fn unread(_: moderation::Stop) -> Stop {
    Failed("a listing's events could not be read".into()).into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::listing::tests::{created, facts};
    use serde_json::json;

    const ONE: &str = "rpt_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const TWO: &str = "rpt_01ARZ3NDEKTSV4RRFFQ69G5FAW";
    const LEA: &str = "lea_01ARZ3NDEKTSV4RRFFQ69G5FAV";

    #[test]
    fn a_policy_says_both_numbers_within_their_limits() {
        assert_eq!(
            USUAL,
            Policy::read(&json!({ "distinctReporterThreshold": 3, "windowDays": 7.0 })).unwrap()
        );
        for (reporters, days) in [(2, 1), (100, 90)] {
            let value = json!({ "distinctReporterThreshold": reporters, "windowDays": days });
            assert_eq!(Policy::read(&value), Some(Policy { reporters, days }));
        }
        for value in [
            json!({ "distinctReporterThreshold": 1, "windowDays": 7 }),
            json!({ "distinctReporterThreshold": 101, "windowDays": 7 }),
            json!({ "distinctReporterThreshold": 3, "windowDays": 91 }),
            json!({ "distinctReporterThreshold": 3, "windowDays": 1.5 }),
            json!({ "distinctReporterThreshold": "3", "windowDays": 7 }),
            json!({ "distinctReporterThreshold": 3 }),
            json!({ "distinctReporterThreshold": 3, "windowDays": 7, "more": 1 }),
            json!([]),
        ] {
            assert_eq!(Policy::read(&value), None, "{value}");
        }
    }

    fn report(id: &str, reporter: &str, at: &str) -> Row {
        let row = json!({ "id": id, "at": at, "kind": "visitor", "reporter": reporter, "is_named": true });
        row.as_object().unwrap().clone()
    }

    #[test]
    fn each_reporter_counts_once_within_the_window() {
        let since = ms("2026-12-01T00:00:00.000Z").unwrap();
        let named = fingerprint("visitor", "anon_1");
        let mut older = report("r3", "visitor:anon_1", "2026-12-02T00:00:00.000Z");
        older.insert("is_named".into(), false.into());
        let reports = [
            report("r0", "visitor:0", "2026-11-30T23:59:59.999Z"),
            report("r1", "visitor:0", "yesterday"),
            report("r2", &named, "2026-12-01T00:00:00.000Z"),
            older,
            report("r4", "visitor:b", "2026-12-03T00:00:00.000Z"),
            report("r5", &named, "2026-12-04T00:00:00.000Z"),
        ];
        let (reporters, eligible) = counted(&reports, 2, since).unwrap();
        assert_eq!(reporters, 2);
        let ids: Vec<_> = eligible.iter().map(|one| &*one.id).collect();
        assert_eq!(ids, ["r4", "r5"]);
        assert_eq!(counted(&reports, 3, since), Ok((2, Vec::new())));
        let mut nameless = report("r6", "x", "2026-12-04T00:00:00.000Z");
        nameless.insert("reporter".into(), Value::Null);
        assert_eq!(
            counted(&[nameless], 2, since),
            Err(Stop::Attempt(Trouble::ReportsIncomplete))
        );
    }

    fn enough(id: &str, at: &str) -> Enough {
        Enough {
            id: id.into(),
            at: at.into(),
            ms: ms(at).unwrap(),
        }
    }

    const COUNTED: Counted = Counted {
        reporters: 4,
        enough: 3,
        is_unlisted: false,
        stored: Vec::new(),
    };

    /// Everything of a listing here happened as December began.
    #[test]
    fn a_listing_goes_off_sale_for_the_first_report_since_it_went_on_sale() {
        let after = "2026-12-02T00:00:00.000Z";
        let before = "2026-11-30T00:00:00.000Z";
        let on_sale = facts(&[("created", created()), ("published", json!({}))]);
        let step = |facts: &[Fact], report, eligible: &[Enough]| {
            step(facts, report, eligible, &COUNTED, LEA).unwrap()
        };
        let (is_unlisted, removal) = step(&on_sale, TWO, &[enough(ONE, after), enough(TWO, after)]);
        let removal = removal.unwrap();
        assert!(!is_unlisted);
        assert_eq!(removal.payload["reportId"], ONE);
        assert_eq!(removal.payload["reportCount"], 4);
        assert_eq!(removal.payload["autoUnlistedAt"], after);

        // Older ones only finish what they began themselves.
        let (_, none) = step(&on_sale, TWO, &[enough(ONE, before)]);
        assert_eq!(none, None);
        let (_, own) = step(&on_sale, ONE, &[enough(ONE, before)]);
        let own = own.unwrap().payload;
        assert_eq!(own["autoUnlistedAt"], "2026-12-01T00:00:00.000Z");

        let gone = facts(&[
            ("created", created()),
            ("published", json!({})),
            ("auto-unlisted", removal.payload.clone()),
        ]);
        assert_eq!(step(&gone, ONE, &[enough(ONE, after)]), (true, None));
        assert_eq!(step(&gone, TWO, &[enough(TWO, after)]), (false, None));
        let back = facts(&[
            ("created", created()),
            ("published", json!({})),
            ("auto-unlisted", removal.payload),
            ("published", json!({})),
        ]);
        assert_eq!(step(&back, ONE, &[enough(ONE, after)]), (true, None));
        assert_eq!(
            step(
                &facts(&[("created", created())]),
                ONE,
                &[enough(ONE, after)]
            ),
            (false, None)
        );
    }
}
