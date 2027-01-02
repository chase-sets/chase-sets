//! The reader's clock: every moment and day a marketplace page shows is written here, in the zone the
//! reader is in, with the zone named as they name it (`Oct 29, 2026, 8:00 AM CDT`). A page takes one
//! [`Clock`] from its request and hands it to what it draws, so a page and its live parts agree. A page
//! that does not know the zone writes UTC and says so. On that first page, a part a button or form
//! redraws is already in the browser's zone, and names it.
//!
//! A calendar date (a release date, the day a payout is estimated for) is the same day for everyone:
//! [`Clock::calendar_day`] moves it to no zone.
use std::{
    collections::HashMap,
    sync::{LazyLock, PoisonError, RwLock},
    time::SystemTime,
};

use corten::{
    form::DrawZone,
    i18n::{DateStyle, Day, MonthStyle, Offset, TimeStyle, parse_timestamp},
    prelude::*,
};
use jiff::{Timestamp, tz::TimeZone};
use percent_encoding::{NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use platform::session::Appearance;

use crate::text::Pilot;

/// The query field that carries a page's zone to its live stream ([`Clock::keep`]): a browser asks for
/// a stream with no header of ours, so its address is the one place to say it.
const DRAWN_IN: &str = "clock";

/// The zones pages have been drawn in, by their database name, so a [`Clock`] is copied into the
/// parts and streams that write with it. The database's own names bound it, not what a cookie says.
static ZONES: LazyLock<RwLock<HashMap<String, &'static TimeZone>>> = LazyLock::new(RwLock::default);

/// The zone an IANA name (`America/Chicago`) names, with its daylight saving rules.
fn named(name: &str) -> Option<&'static TimeZone> {
    let zone = TimeZone::get(name).ok()?;
    let name = zone.iana_name()?;
    if let Some(kept) = ZONES.read().unwrap_or_else(PoisonError::into_inner).get(name) {
        return Some(kept);
    }
    let name = name.to_owned();
    Some(*ZONES.write().unwrap_or_else(PoisonError::into_inner).entry(name).or_insert_with(|| Box::leak(Box::new(zone))))
}

/// Writes moments and days in one zone.
#[derive(Clone, Copy)]
pub struct Clock {
    words: Pilot,
    /// `None` writes UTC.
    zone: Option<&'static TimeZone>,
    /// The browser said its zone with this request, so the ones after it say the same.
    told: bool,
}

impl Clock {
    /// The reader's zone: the one the browser says, else the one their account keeps when this request
    /// already read it, else UTC. No read is made for it: that is the session's first page, and a
    /// browser that never says its zone has UTC on the ones after.
    pub fn of(req: &Req) -> Self {
        let words = req.t();
        let here = req.zone();
        if here.is_known() {
            return Clock { words, zone: named(DrawZone::from(here).name()), told: true };
        }
        Clock { words, zone: Appearance::fresh_zone(req).and_then(|zone| named(&zone)), told: false }
    }

    /// A live stream's: the zone its page was drawn in ([`Clock::keep`]), else the reader's. Only a
    /// stream's handler asks here. A page would let a link choose the zone its reader sees a deadline in.
    pub fn of_stream(req: &Req) -> Self {
        match drawn_in(&Appearance::return_to(req)) {
            Some(zone) => Clock { words: req.t(), zone: Some(zone), told: false },
            None => Clock::of(req),
        }
    }

    /// The same, in the zone a page's day forms are drawn in, so its text and its forms agree.
    pub fn in_zone(self, zone: &DrawZone) -> Self {
        let zone = named(zone.name());
        let same = self.zone.zip(zone).is_some_and(|(here, there)| std::ptr::eq(here, there));
        Clock { zone, told: self.told && same, ..self }
    }

    /// A clock for a test of a part that is drawn without a request; `None` is UTC.
    #[cfg(test)]
    pub fn written_in(zone: Option<&str>) -> Self {
        let zone = zone.map(|zone| named(zone).expect("a zone the database names"));
        Clock { words: Pilot::for_locale("en"), zone, told: false }
    }

    /// A moment the API sent, with its zone; the text itself when it is not one.
    pub fn moment(self, at: &str) -> String {
        self.known_moment(at).unwrap_or_else(|| at.to_owned())
    }

    /// The day a moment falls on; the text itself when it is not one.
    pub fn day(self, at: &str) -> String {
        self.known_day(at).unwrap_or_else(|| at.to_owned())
    }

    /// A moment with its zone, or nothing when the text is not one.
    pub fn known_moment(self, at: &str) -> Option<String> {
        let at = parse_timestamp(at)?;
        let (offset, zone) = self.at(at);
        let text = self.words.date_time(at, DateStyle::Medium, TimeStyle::Short).zone(offset).to_string();
        Some(match (zone, text.rsplit_once(' ')) {
            (Some(zone), Some((moment, _))) => format!("{moment} {zone}"),
            _ => text,
        })
    }

    /// The day a moment falls on, or nothing when the text is not one.
    pub fn known_day(self, at: &str) -> Option<String> {
        let at = parse_timestamp(at)?;
        Some(self.words.date(at, DateStyle::Medium).zone(self.at(at).0).to_string())
    }

    /// When an account's record says something happened: its moment, or that it is not known.
    pub fn recorded_moment(self, at: &str) -> String {
        self.known_moment(at).unwrap_or_else(|| self.words.account_pages_date_unknown().to_owned())
    }

    /// The day an account's record says something happened, or that it is not known.
    pub fn recorded_day(self, at: &str) -> String {
        self.known_day(at).unwrap_or_else(|| self.words.account_pages_date_unknown().to_owned())
    }

    /// The month a moment falls in (`October 2026`), or nothing when the text is not one.
    pub fn known_month(self, at: &str) -> Option<String> {
        let at = parse_timestamp(at)?;
        Some(self.words.date(at, MonthStyle::Long).zone(self.at(at).0).to_string())
    }

    /// A calendar date (`2026-10-01`, or a timestamp that starts with one), the same in every zone; the
    /// text itself when it is not one.
    pub fn calendar_day(self, day: &str) -> String {
        let date = day.get(..10).and_then(|date| date.parse::<Day>().ok());
        date.map_or_else(|| day.to_owned(), |date| self.words.date(date, DateStyle::Medium).to_string())
    }

    /// The day a moment falls on, as a date field takes it (`2026-10-01`).
    pub fn field_day(self, at: &str) -> Option<String> {
        let at = Timestamp::try_from(parse_timestamp(at)?).ok()?;
        Some(self.zone.unwrap_or(&TimeZone::UTC).to_datetime(at).date().to_string())
    }

    /// The address of the page's live stream. Before the browser has said its zone, it carries the one
    /// this page is drawn in: the stream is asked for after, and would draw its parts in another.
    pub fn keep(self, href: String) -> String {
        if self.told {
            return href;
        }
        let zone = self.zone.and_then(TimeZone::iana_name).unwrap_or("UTC");
        let join = if href.contains('?') { '&' } else { '?' };
        format!("{href}{join}{DRAWN_IN}={}", utf8_percent_encode(zone, NON_ALPHANUMERIC))
    }

    /// The offset at an instant, and what people there call it then (`CDT` in July, `CST` in January).
    /// A zone whose clock has no such name is written by its offset (`GMT+5`).
    fn at(self, at: SystemTime) -> (Offset, Option<String>) {
        let Some((zone, at)) = self.zone.zip(Timestamp::try_from(at).ok()) else {
            return (Offset::seconds(0), None);
        };
        let info = zone.to_offset_info(at);
        let name = info.abbreviation();
        let named = name.bytes().all(|b| b.is_ascii_alphabetic()).then(|| name.to_owned());
        (Offset::seconds(info.offset().seconds()), named)
    }
}

/// The zone a page says it was drawn in, from its live stream's address.
fn drawn_in(address: &str) -> Option<&'static TimeZone> {
    let (_, query) = address.split_once('?')?;
    let value = query.split('&').find_map(|field| field.strip_prefix(DRAWN_IN)?.strip_prefix('='))?;
    named(&percent_decode_str(value).decode_utf8().ok()?)
}

#[cfg(test)]
mod tests {
    use std::{fs, path::Path};

    use super::*;

    const CHICAGO: Option<&str> = Some("America/Chicago");

    #[test]
    fn a_moment_is_written_in_the_readers_zone_on_either_side_of_a_clock_change() {
        let chicago = Clock::written_in(CHICAGO);
        // Summer time ends on 1 November at 7:00 UTC: 1:59 AM CDT is followed by 1:00 AM CST.
        assert_eq!(chicago.moment("2026-11-01T06:59:00.000Z"), "Nov 1, 2026, 1:59 AM CDT");
        assert_eq!(chicago.moment("2026-11-01T07:00:00.000Z"), "Nov 1, 2026, 1:00 AM CST");
        // It starts on 8 March at 8:00 UTC: 1:59 AM CST is followed by 3:00 AM CDT.
        assert_eq!(chicago.moment("2026-03-08T07:59:00.000Z"), "Mar 8, 2026, 1:59 AM CST");
        assert_eq!(chicago.moment("2026-03-08T08:00:00.000Z"), "Mar 8, 2026, 3:00 AM CDT");
        // The zone's rules at that moment decide, not the ones in force now.
        assert_eq!(chicago.moment("2026-10-29T13:00:00.000Z"), "Oct 29, 2026, 8:00 AM CDT");
        assert_eq!(chicago.moment("2026-12-29T14:00:00.000Z"), "Dec 29, 2026, 8:00 AM CST");
        let london = Clock::written_in(Some("Europe/London"));
        assert_eq!(london.moment("2026-07-01T12:00:00Z"), "Jul 1, 2026, 1:00 PM BST");
        assert_eq!(london.moment("2026-12-01T12:00:00Z"), "Dec 1, 2026, 12:00 PM GMT");
    }

    #[test]
    fn a_zone_without_a_name_people_use_is_written_by_its_offset() {
        let kathmandu = Clock::written_in(Some("Asia/Kathmandu"));
        assert_eq!(kathmandu.moment("2026-07-01T12:00:00Z"), "Jul 1, 2026, 5:45 PM GMT+5:45");
        let bogota = Clock::written_in(Some("America/Bogota"));
        assert_eq!(bogota.moment("2026-07-01T12:00:00Z"), "Jul 1, 2026, 7:00 AM GMT-5");
    }

    /// As Chase Sets' `formatDateTime` writes it in `en`.
    #[test]
    fn a_page_without_a_zone_writes_utc_and_says_so() {
        for utc in [Clock::written_in(None), Clock::written_in(Some("UTC"))] {
            assert_eq!(utc.moment("2026-03-22T12:00:00.000Z"), "Mar 22, 2026, 12:00 PM UTC");
            assert_eq!(utc.moment("2026-02-23T21:26:00.000Z"), "Feb 23, 2026, 9:26 PM UTC", "formatDateTime's own test");
            assert_eq!(utc.moment("2026-01-05T00:05:00Z"), "Jan 5, 2026, 12:05 AM UTC");
            assert_eq!(utc.moment("2026-03-22 12:00:00+00"), "Mar 22, 2026, 12:00 PM UTC", "timestamptz text");
            assert_eq!(utc.moment("2026-03-22T07:00:00-05:00"), "Mar 22, 2026, 12:00 PM UTC", "in UTC");
        }
    }

    #[test]
    fn a_day_is_the_readers_and_a_calendar_date_is_everyones() {
        let (chicago, utc) = (Clock::written_in(CHICAGO), Clock::written_in(None));
        // 9 PM on 31 October in Chicago.
        let late = "2026-11-01T02:00:00.000Z";
        assert_eq!((chicago.day(late).as_str(), utc.day(late).as_str()), ("Oct 31, 2026", "Nov 1, 2026"));
        assert_eq!(chicago.known_month(late).as_deref(), Some("October 2026"));
        assert_eq!(utc.known_month(late).as_deref(), Some("November 2026"));
        for day in ["2026-11-01", "2026-11-01T00:00:00.000Z"] {
            assert_eq!(chicago.calendar_day(day), "Nov 1, 2026");
        }
    }

    #[test]
    fn text_that_is_no_time_is_shown_as_sent_or_as_not_known() {
        let clock = Clock::written_in(CHICAGO);
        assert_eq!(
            (clock.moment("soon"), clock.day("soon"), clock.calendar_day("soon")),
            ("soon".into(), "soon".into(), "soon".into())
        );
        assert_eq!((clock.known_moment("soon"), clock.known_day(""), clock.known_month("2026-11")), (None, None, None));
        assert_eq!(clock.recorded_moment(""), clock.recorded_day("soon"));
        assert!(!clock.recorded_moment("").is_empty());
    }

    #[test]
    fn a_live_stream_is_asked_for_in_its_pages_zone_until_the_browser_says_its_own() {
        let chicago = Clock::written_in(CHICAGO);
        let address = chicago.keep("/account/offers/live".into());
        assert_eq!(address, "/account/offers/live?clock=America%2FChicago");
        assert_eq!(drawn_in(&address).and_then(TimeZone::iana_name), CHICAGO);
        assert_eq!(chicago.keep("/live?page=2".into()), "/live?page=2&clock=America%2FChicago");
        assert_eq!(Clock::written_in(None).keep("/live".into()), "/live?clock=UTC");
        assert_eq!(Clock { told: true, ..chicago }.keep("/live".into()), "/live");
        for unknown in ["/live", "/live?clocks=UTC", "/live?clock=", "/live?clock=Mars%2FOlympus", "/live?clock=%FF"] {
            assert!(drawn_in(unknown).is_none(), "{unknown}");
        }
    }

    #[test]
    fn a_zone_is_kept_once_however_its_name_is_written() {
        let kept = named("America/Chicago").unwrap();
        for written in ["america/chicago", "AMERICA/CHICAGO"] {
            assert!(std::ptr::eq(kept, named(written).unwrap()), "{written}");
        }
    }

    /// Every moment and day is written by [`Clock`]. A page that formats one itself writes it in UTC,
    /// which is how a deadline was shown before this.
    #[test]
    fn no_page_formats_a_moment_itself() {
        const FORMATS: [&str; 6] = [".date(", ".date_time(", "DateStyle", "TimeStyle", "MonthStyle", "strftime("];
        /// What reads or sends a day instead of showing one.
        const NOT_SHOWN: [(&str, &str); 3] = [
            // The first instant of a picked day, as Marketplace's API takes it.
            ("seller_listings.rs", r#"at.strftime("%Y-%m-%dT%H:%M:%S")"#),
            // The days a price chart asks Pricing for.
            ("items.rs", "time::OffsetDateTime::now_utc().date()"),
            // The day release dates are compared with.
            ("games.rs", r#"jiff::Timestamp::now().strftime("%Y-%m-%d")"#),
        ];
        fn scan(dir: &Path, read: &mut usize, found: &mut Vec<String>) {
            for entry in fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    scan(&path, read, found);
                    continue;
                }
                let name = path.file_name().unwrap().to_str().unwrap();
                if path.extension().is_none_or(|kind| kind != "rs") || ["clock.rs", "tests.rs"].contains(&name) {
                    continue;
                }
                *read += 1;
                for (at, line) in fs::read_to_string(&path).unwrap().lines().enumerate() {
                    let allowed = NOT_SHOWN.iter().any(|(file, text)| *file == name && line.contains(text));
                    if !allowed && FORMATS.iter().any(|format| line.contains(format)) {
                        found.push(format!("{name}:{}: {}", at + 1, line.trim()));
                    }
                }
            }
        }
        let (mut read, mut found) = (0, Vec::new());
        scan(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut read, &mut found);
        assert!(read > 50, "the pages were read ({read} files)");
        assert!(found.is_empty(), "write these with clock::Clock, in the reader's zone:\n{}", found.join("\n"));
    }
}
