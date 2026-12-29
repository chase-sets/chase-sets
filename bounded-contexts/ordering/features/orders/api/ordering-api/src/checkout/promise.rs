//! When an order is expected to arrive: `fulfillment-delivery-promise.ts`, without holidays and with the
//! usual cutoff, as every caller asks it.

use crate::changes::Stop;
use chase_sets_event_store::{Param, Session, Type, column};
use chase_sets_projection_runner::{js, time};
use serde_json::{Value, json};

const CUTOFF: &str = "16:00";
const CUTOFF_MINUTE: i32 = 16 * 60;
const REMOTE: [&str; 7] = ["AK", "HI", "PR", "VI", "GU", "MP", "AS"];
const EASTERN: [&str; 19] = [
    "CT", "DE", "FL", "GA", "MA", "MD", "ME", "MI", "NC", "NH", "NJ", "NY", "OH", "PA", "RI", "SC",
    "VA", "VT", "WV",
];
const MOUNTAIN: [&str; 7] = ["AZ", "CO", "ID", "MT", "NM", "UT", "WY"];
const PACIFIC: [&str; 4] = ["CA", "NV", "OR", "WA"];
const ZONES: [&str; 7] = [
    "UTC",
    "America/Anchorage",
    "Pacific/Honolulu",
    "America/Los_Angeles",
    "America/Denver",
    "America/New_York",
    "America/Chicago",
];

/// The day and the minute it is in each zone, in their order.
const CLOCKS: &str = "\
SELECT moment.local::date - '1970-01-01'::date,
       (EXTRACT(hour FROM moment.local) * 60 + EXTRACT(minute FROM moment.local))::integer
FROM unnest($1) WITH ORDINALITY AS zone (name, place)
CROSS JOIN LATERAL (SELECT $2::timestamptz AT TIME ZONE zone.name AS local) AS moment
ORDER BY zone.place";

/// What a seller's calendar and clock show.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Clock {
    /// Since 1970.
    day: i64,
    minute: i32,
}

/// One for each zone a seller can be in.
#[derive(Debug)]
pub struct Clocks(Vec<Clock>);

impl Clocks {
    pub async fn read(session: &mut Session, now: &str) -> Result<Self, Stop> {
        let of: [Param<'_>; 2] = [(&&ZONES[..], Type::TEXT_ARRAY), (&now, Type::TEXT)];
        let rows = session.query(CLOCKS, &of).await?;
        let clocks = rows.iter().map(|row| {
            let day: i32 = column(row, 0)?;
            let minute = column(row, 1)?;
            Ok::<_, Stop>(Clock {
                day: day.into(),
                minute,
            })
        });
        clocks.collect::<Result<_, _>>().map(Self)
    }
}

/// What a promise is made of.
pub struct Shipment<'a> {
    pub option: &'a str,
    pub packages: i64,
    pub levels: Vec<String>,
    /// As it is normalized.
    pub from: &'a Value,
    /// As the caller gave it, once there is one.
    pub to: Option<&'a Value>,
    pub is_checked: bool,
}

fn text<'a>(address: &'a Value, name: &str) -> &'a str {
    address[name].as_str().unwrap_or_default()
}

fn upper(address: &Value, name: &str) -> String {
    js::trim(text(address, name)).to_uppercase()
}

/// Its place in [`ZONES`].
fn zone(from: &Value) -> usize {
    let state = upper(from, "state");
    let is_in = |states: &[&str]| states.contains(&state.as_str());
    match state.as_str() {
        _ if upper(from, "country") != "US" => 0,
        "AK" => 1,
        "HI" => 2,
        _ if is_in(&PACIFIC) => 3,
        _ if is_in(&MOUNTAIN) => 4,
        _ if is_in(&EASTERN) => 5,
        _ => 6,
    }
}

/// 1970 began on a Thursday.
fn is_business(day: i64) -> bool {
    !matches!((day + 4).rem_euclid(7), 0 | 6)
}

/// This day, or the first business day after it.
fn business(mut day: i64) -> i64 {
    while !is_business(day) {
        day += 1;
    }
    day
}

fn after(day: i64, days: i64) -> i64 {
    (0..days).fold(day, |day, _| business(day + 1))
}

fn label(day: i64) -> String {
    let (year, month, day) = time::civil_from_days(day);
    format!("{year:04}-{month:02}-{day:02}")
}

/// The address's city and state, or what stands for them.
fn region(address: Option<&Value>, usual: &str) -> String {
    let Some(address) = address else {
        return usual.to_owned();
    };
    let parts = ["city", "state"].map(|name| text(address, name));
    let parts: Vec<_> = parts
        .into_iter()
        .filter(|part| !js::trim(part).is_empty())
        .collect();
    let country = js::trim(text(address, "country"));
    match parts.join(", ") {
        parts if !parts.is_empty() => parts,
        _ if country.is_empty() => usual.to_owned(),
        _ => country.to_owned(),
    }
}

impl Shipment<'_> {
    /// `transitWindow`: the business days it takes at least and at most, and why.
    fn window(&self) -> (i64, i64, String) {
        let (least, most) = match self.option {
            "priority" => (1, 3),
            "expedited" => (2, 4),
            _ => (4, 7),
        };
        let nowhere = Value::Null;
        let to = self.to.unwrap_or(&nowhere);
        let countries = (upper(self.from, "country"), upper(to, "country"));
        let states = (upper(self.from, "state"), upper(to, "state"));
        let is_abroad =
            !countries.0.is_empty() && !countries.1.is_empty() && countries.0 != countries.1;
        let (least, most, basis) = if is_abroad {
            (least + 2, most + 4, "cross-border")
        } else if REMOTE.contains(&states.1.as_str()) {
            (least + 2, most + 4, "remote-region")
        } else if !states.0.is_empty() && states.0 == states.1 {
            (least, least.max(most - 1), "same-state")
        } else {
            (least, most, "domestic")
        };
        if self.is_checked {
            // It goes by the facility that checks it.
            return (least + 2, most + 4, format!("{basis}, authenticity check"));
        }
        (least, most, basis.to_owned())
    }

    /// `createFulfillmentDeliveryPromise`
    pub fn promise(&self, clocks: &Clocks) -> Value {
        let zone = zone(self.from);
        let clock = clocks.0[zone];
        let (least, most, transit) = self.window();
        let packages = self.packages.max(1);
        let handling = if packages > 1 { 2 } else { 1 };
        let is_today = is_business(clock.day) && clock.minute < CUTOFF_MINUTE;
        let packing = if is_today || !is_business(clock.day) {
            business(clock.day)
        } else {
            business(clock.day + 1)
        };
        let handoff = after(packing, handling);
        let mut levels: Vec<String> = Vec::new();
        for level in &self.levels {
            let level = level.replace('-', " ");
            if !level.is_empty() && !levels.contains(&level) {
                levels.push(level);
            }
        }
        let from = region(Some(self.from), "origin");
        let to = region(self.to, "destination");
        let cutoff = if packing == clock.day {
            "before cutoff"
        } else {
            "after cutoff/weekend/holiday handoff"
        };
        let many = |count: i64| if count == 1 { "" } else { "s" };
        let basis = format!(
            "{packages} package{} from {from} to {to}; fulfillment cutoff {CUTOFF} {}; {handling} seller handling day{} {cutoff} plus {least}-{most} business transit days ({transit}).",
            many(packages),
            ZONES[zone],
            many(handling),
        );
        json!({
            "earliestDate": label(after(handoff, least)),
            "latestDate": label(after(handoff, most)),
            "minimumTransitDays": least,
            "maximumTransitDays": most,
            "handlingDays": handling,
            "packageCount": packages,
            "shipFromRegion": from,
            "serviceLevel": levels.join(", "),
            "promiseOwner": "fulfillment",
            "promiseSource": "fulfillment-promise-policy",
            "promiseConfidence": "estimated",
            "cutoffTimeLocal": CUTOFF,
            "packingStartDate": label(packing),
            "carrierHandoffDate": label(handoff),
            "basis": basis,
        })
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// The same time in every zone, by the date.
    pub fn clocks(year: i64, month: i64, day: i64, minute: i32) -> Clocks {
        let day = time::days_from_civil(year, month, day);
        Clocks(vec![Clock { day, minute }; ZONES.len()])
    }

    fn at(city: &str, state: &str, country: &str) -> Value {
        json!({ "city": city, "state": state, "country": country })
    }

    fn shipment<'a>(from: &'a Value, to: Option<&'a Value>) -> Shipment<'a> {
        Shipment {
            option: "standard",
            packages: 1,
            levels: ["tracked-parcel", "signature-required", "tracked-parcel"]
                .map(str::to_owned)
                .into(),
            from,
            to,
            is_checked: false,
        }
    }

    #[test]
    fn a_promise_counts_business_days_from_the_cutoff() {
        let (troy, reno) = (at("Troy", "NY", "US"), at("Reno", "NV", "US"));
        let promise = |clocks: Clocks| shipment(&troy, Some(&reno)).promise(&clocks);
        // 2026-01-02 was a Friday.
        let told = promise(clocks(2026, 1, 2, 959));
        let dates = |told: &Value| {
            [
                "packingStartDate",
                "carrierHandoffDate",
                "earliestDate",
                "latestDate",
            ]
            .map(|name| told[name].as_str().unwrap().to_owned())
        };
        assert_eq!(
            dates(&told),
            ["2026-01-02", "2026-01-05", "2026-01-09", "2026-01-14"]
        );
        assert_eq!(told["serviceLevel"], "tracked parcel, signature required");
        assert_eq!(
            told["basis"],
            "1 package from Troy, NY to Reno, NV; fulfillment cutoff 16:00 America/New_York; 1 seller handling day before cutoff plus 4-7 business transit days (domestic)."
        );
        let monday = ["2026-01-05", "2026-01-06", "2026-01-12", "2026-01-15"];
        assert_eq!(dates(&promise(clocks(2026, 1, 2, 960))), monday);
        let told = promise(clocks(2026, 1, 3, 0));
        assert_eq!(dates(&told), monday);
        let basis = told["basis"].as_str().unwrap();
        assert!(basis.contains(" after cutoff/weekend/holiday handoff "));
    }

    #[test]
    fn a_window_goes_by_where_it_is_sent() {
        let from = at("Troy", "NY", "US");
        let window = |option, to: Option<&Value>, is_checked| {
            let shipment = Shipment {
                option,
                is_checked,
                ..shipment(&from, to)
            };
            shipment.window()
        };
        let told = |least, most, basis: &str| (least, most, basis.to_owned());
        let same = at("Utica", " ny", "us");
        assert_eq!(window("standard", None, false), told(4, 7, "domestic"));
        assert_eq!(
            window("priority", Some(&same), false),
            told(1, 2, "same-state")
        );
        let abroad = at("Paris", "NY", "FR");
        assert_eq!(
            window("expedited", Some(&abroad), false),
            told(4, 8, "cross-border")
        );
        let remote = at("Juneau", "AK", "");
        assert_eq!(
            window("standard", Some(&remote), false),
            told(6, 11, "remote-region")
        );
        let checked = told(6, 11, "domestic, authenticity check");
        assert_eq!(window("standard", None, true), checked);
    }

    #[test]
    fn a_seller_is_in_the_zone_of_their_state() {
        for (state, country, name) in [
            ("NY", "US", "America/New_York"),
            ("ca", " us", "America/Los_Angeles"),
            ("CO", "US", "America/Denver"),
            ("AK", "US", "America/Anchorage"),
            ("HI", "US", "Pacific/Honolulu"),
            ("TX", "US", "America/Chicago"),
            ("NY", "CA", "UTC"),
        ] {
            assert_eq!(ZONES[zone(&at("", state, country))], name);
        }
        assert_eq!(region(None, "destination"), "destination");
        assert_eq!(region(Some(&at(" ", "", " CA ")), "origin"), "CA");
        assert_eq!(region(Some(&at("Troy ", "", "US")), "origin"), "Troy ");
        assert_eq!(region(Some(&at("", "", "")), "origin"), "origin");
    }
}
