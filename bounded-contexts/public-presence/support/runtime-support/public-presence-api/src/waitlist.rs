//! Who signed up for the waitlist, and how many. `waitlist/read-model/queries.ts`.

use crate::waves::Wave;
use chase_sets_api_mounts::{
    Answer, Failed, File, Page, Query, coerce,
    csv::{self, Lines, Quotes, Style},
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::{
    sync::{Mutex, PoisonError},
    time::{Duration, Instant},
};

const EVERY: &str = "public_presence_waitlist_signups";

/// The signups people made: every row [`is_release_check`] does not claim. What counts or ranks
/// signups reads this and not the table.
pub const REAL: &str = "(SELECT * FROM public_presence_waitlist_signups \
    WHERE NOT (email LIKE 'ops+%@chasesets.com' OR email LIKE 'ops+%@chasesets.test'))";

/// `isSyntheticWaitlistEmail`: a release check signed up with this address.
pub fn is_release_check(email: &str) -> bool {
    let at = ["@chasesets.com", "@chasesets.test"];
    email.starts_with("ops+") && at.iter().any(|domain| email.ends_with(domain))
}

const COLUMNS: &str = "s.signup_id, s.email, s.role, s.interests, \
    s.email_consent_accepted_at::text AS email_consent_accepted_at, \
    s.marketing_consent_accepted_at::text AS marketing_consent_accepted_at, \
    s.referred_by_signup_id, s.page_path, s.referrer, s.utm_source, s.utm_medium, \
    s.utm_campaign, s.utm_content, s.utm_term, s.games, s.has_store_link, s.store_url, \
    s.inventory_size, s.submitted_at::text AS submitted_at, s.updated_at::text AS updated_at, \
    coalesce(r.referral_count, 0)::int4 AS referral_count";

/// What a request asks of the list: where to look, the conditions, and the texts they name.
#[derive(Debug, PartialEq)]
struct Asked {
    from: &'static str,
    only: String,
    texts: Vec<String>,
}

impl Asked {
    /// Lets through what `condition` holds for, which has `$` where it names the text.
    fn by(&mut self, text: String, condition: &str) {
        self.texts.push(text);
        let place = format!("${}", self.texts.len());
        self.only += &format!(" AND {}", condition.replace('$', &place));
    }

    fn binds(&self) -> Vec<Bind<'_>> {
        self.texts.iter().map(|text| Bind::Text(text)).collect()
    }

    fn of(query: &Query) -> Self {
        let wanted = |name| query.get(name).unwrap_or_default();
        let one = |name| Some(wanted(name)).filter(|one| !one.is_empty() && *one != "all");
        let mut asked = Self {
            from: REAL,
            only: "TRUE".into(),
            texts: Vec::new(),
        };
        if let Some(role) = one("role") {
            asked.by(role.to_owned(), "role = $");
        }
        if let Some(interest) = one("interest") {
            asked.by(json!([interest]).to_string(), "interests @> $::jsonb");
        }
        let search = js::trim(wanted("search")).to_lowercase();
        if is_release_check(&search) {
            // The one way to look the signup of a release check up is to name its whole address.
            asked.from = EVERY;
            asked.by(search, "email = $");
        } else if !wanted("search").is_empty() {
            let like = format!("%{}%", escaped(&search));
            asked.by(like, r"LOWER(email) LIKE $ ESCAPE '\'");
        }
        asked
    }
}

/// `escapeLikePattern`
fn escaped(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for one in text.chars() {
        if matches!(one, '\\' | '%' | '_') {
            escaped.push('\\');
        }
        escaped.push(one);
    }
    escaped
}

/// `GET /admin/waitlist`
pub async fn list(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let page = match Page::held(query, 100.0, 500.0) {
        Ok(page) => page,
        Err(refusal) => return Ok(refusal),
    };
    let asked = Asked::of(query);
    let Asked { from, only, .. } = &asked;
    let sql = format!("SELECT count(*)::int4 AS total FROM {from} AS signups WHERE {only}");
    let total = rows::all(db, &sql, &asked.binds()).await?;
    let total = total.first().and_then(|row| row.get("total")).cloned();
    let items = signups(db, query, &asked, &page).await?;
    let count = items.len();
    Ok(Answer::ok(json!({
        "items": items,
        "total": total.ok_or_else(rows::unread)?,
        "count": count,
    })))
}

/// The columns of the file.
pub const EXPORTED: [&str; 16] = [
    "email",
    "role",
    "interests",
    "page_path",
    "referrer",
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "referred_by_signup_id",
    "referral_count",
    "games",
    "has_store_link",
    "store_url",
    "inventory_size",
    "submitted_at",
    "updated_at",
];
/// How many signups the file has at most.
pub const MOST_EXPORTED: i64 = 500;

/// `GET /admin/waitlist/export`
pub async fn export(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let page = Page {
        limit: MOST_EXPORTED,
        offset: 0,
    };
    let signups = signups(db, query, &Asked::of(query), &page).await?;
    let mut lines = Lines::new(Style {
        quotes: Quotes::Always,
        guarded: &[],
    });
    lines.add(EXPORTED);
    for signup in &signups {
        let cells = EXPORTED.iter().map(|column| cell(&signup[*column]));
        lines.add(cells.collect::<Option<Vec<_>>>().ok_or_else(rows::unread)?);
    }
    let name = "chase-sets-waitlist.csv";
    let file = File::whole(csv::MEDIA, name, lines.into_bytes());
    Ok(Answer::file(file))
}

/// `csvCell`: what a list holds stands between semicolons. None where JavaScript throws.
fn cell(value: &Value) -> Option<String> {
    match value {
        Value::Array(parts) => {
            let parts = parts.iter().map(|part| coerce::text(Some(part)));
            Some(parts.collect::<Option<Vec<_>>>()?.join("; "))
        }
        value => coerce::text(Some(value)),
    }
}

/// A page of the signups that are asked for.
async fn signups(
    db: &Pool,
    query: &Query,
    asked: &Asked,
    page: &Page,
) -> Result<Vec<Map<String, Value>>, Failed> {
    let Asked { from, only, .. } = asked;
    let mut binds = asked.binds();
    let by_referrals = match query.get("sort") {
        Some("referrals") => "referral_count DESC, ",
        _ => "",
    };
    let place = binds.len();
    binds.extend([Bind::Whole(page.limit), Bind::Whole(page.offset)]);
    let (limit, offset) = (place + 1, place + 2);
    let sql = format!(
        "SELECT {COLUMNS} FROM {from} AS s \
        LEFT JOIN (SELECT referred_by_signup_id, count(*) AS referral_count FROM {REAL} AS signups \
            WHERE referred_by_signup_id IS NOT NULL GROUP BY referred_by_signup_id) AS r \
            ON r.referred_by_signup_id = s.signup_id \
        WHERE {only} ORDER BY {by_referrals}updated_at DESC, signup_id DESC \
        LIMIT ${limit} OFFSET ${offset}"
    );
    rows::all(db, &sql, &binds).await
}

/// `GET /admin/waitlist/metrics`
pub async fn metrics(db: &Pool, waves: &[Wave]) -> Result<Answer, Failed> {
    let sql = format!(
        "SELECT count(*)::int4 AS total, \
            count(*) FILTER (WHERE role = 'buy')::int4 AS buy, \
            count(*) FILTER (WHERE role = 'sell')::int4 AS sell, \
            count(*) FILTER (WHERE role = 'both')::int4 AS both_ways, \
            count(*) FILTER (WHERE admitted_wave = 1)::int4 AS wave_1, \
            count(*) FILTER (WHERE admitted_wave = 2)::int4 AS wave_2, \
            count(*) FILTER (WHERE admitted_wave = 3)::int4 AS wave_3 \
        FROM {REAL} AS signups"
    );
    let rows = rows::all(db, &sql, &[]).await?;
    let row = rows.first().ok_or_else(rows::unread)?;
    let fill = waves.iter().map(|wave| {
        json!({
            "waveNumber": wave.number,
            "admittedCount": row.get(&format!("wave_{}", wave.number)),
            "capacity": wave.invites,
        })
    });
    Ok(Answer::ok(json!({
        "total_count": row.get("total"),
        "buy_count": row.get("buy"),
        "sell_count": row.get("sell"),
        "both_count": row.get("both_ways"),
        "wave_fill": fill.collect::<Vec<_>>(),
    })))
}

/// `WAITLIST_COUNTER_CACHE_TTL_MS`, from the start of the read.
const KEPT: Duration = Duration::from_secs(60);
/// `WAITLIST_COUNTER_DISPLAY_BUCKET`
pub const BUCKET: i64 = 25;

/// How many signed up, as a visitor is told it. Kept, so that visitors do not count the table each.
#[derive(Debug, Default)]
pub struct Count(Mutex<Option<(Instant, Option<i64>)>>);

impl Count {
    /// `GET /waitlist/count`
    pub async fn read(&self, db: &Pool) -> Result<Answer, Failed> {
        let now = Instant::now();
        let shown = match self.kept(now) {
            Some(shown) => shown,
            None => {
                let sql = format!("SELECT count(*)::int4 AS total FROM {REAL} AS signups");
                let rows = rows::all(db, &sql, &[]).await?;
                let total = rows.first().and_then(|row| row.get("total")?.as_i64());
                self.keep(now, shown(total.ok_or_else(rows::unread)?))
            }
        };
        Ok(Answer::ok(json!({ "displayCount": shown })))
    }

    fn kept(&self, now: Instant) -> Option<Option<i64>> {
        let kept = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let (read, shown) = (*kept)?;
        (now.saturating_duration_since(read) < KEPT).then_some(shown)
    }

    fn keep(&self, read: Instant, shown: Option<i64>) -> Option<i64> {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = Some((read, shown));
        shown
    }
}

/// `roundDownWaitlistCounterForDisplay`: nothing until there is a bucket full.
fn shown(count: i64) -> Option<i64> {
    let shown = count - count % BUCKET;
    (shown > 0).then_some(shown)
}

/// A whole number a statement counted under a name.
pub fn counted(row: &serde_json::Map<String, Value>, name: &str) -> Result<i64, Failed> {
    let count = row.get(name).and_then(Value::as_i64);
    count.ok_or_else(rows::unread)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_list_is_asked_for_by_who_signed_up_and_for_what() {
        for (query, from, only, texts) in [
            ("", REAL, "TRUE", &[][..]),
            ("role=all&interest=all&search=", REAL, "TRUE", &[]),
            ("role=&interest=", REAL, "TRUE", &[]),
            (
                "role=sell&interest=a%22b&search=%20A_b%25%5C%20",
                REAL,
                r"TRUE AND role = $1 AND interests @> $2::jsonb AND LOWER(email) LIKE $3 ESCAPE '\'",
                &["sell", r#"["a\"b"]"#, r"%a\_b\%\\%"],
            ),
            (
                "search=%20",
                REAL,
                r"TRUE AND LOWER(email) LIKE $1 ESCAPE '\'",
                &["%%"],
            ),
            (
                "search=%20Ops%2B1%40ChaseSets.com%20",
                EVERY,
                "TRUE AND email = $1",
                &["ops+1@chasesets.com"],
            ),
            (
                "role=buy&search=ops%2B%40chasesets.test",
                EVERY,
                "TRUE AND role = $1 AND email = $2",
                &["buy", "ops+@chasesets.test"],
            ),
            (
                "search=ops%2B1%40chasesets.co",
                REAL,
                r"TRUE AND LOWER(email) LIKE $1 ESCAPE '\'",
                &["%ops+1@chasesets.co%"],
            ),
        ] {
            let wanted = Asked {
                from,
                only: only.into(),
                texts: texts.iter().map(|text| (*text).to_owned()).collect(),
            };
            assert_eq!(Asked::of(&Query::parse(Some(query))), wanted, "{query}");
        }
    }

    #[test]
    fn a_cell_holds_a_text_or_a_list_of_them() {
        for (value, told) in [
            (json!(null), ""),
            (json!("=a"), "=a"),
            (json!(3), "3"),
            (json!(false), "false"),
            (json!([]), ""),
            (json!(["a", null, "b;"]), "a; ; b;"),
            (json!({ "a": 1 }), "[object Object]"),
        ] {
            assert_eq!(cell(&value).as_deref(), Some(told), "{value}");
        }
    }

    #[test]
    fn a_visitor_is_told_of_whole_buckets_only() {
        for (count, told) in [
            (0, None),
            (24, None),
            (25, Some(25)),
            (49, Some(25)),
            (50, Some(50)),
            (1_249, Some(1_225)),
        ] {
            assert_eq!(shown(count), told, "{count}");
        }
    }

    #[test]
    fn a_count_is_kept_for_a_minute_also_when_there_is_nothing_to_tell() {
        let (count, start) = (Count::default(), Instant::now());
        assert_eq!(count.kept(start), None);
        for shown in [None, Some(25)] {
            assert_eq!(count.keep(start, shown), shown);
            let last = start + KEPT - Duration::from_millis(1);
            assert_eq!(count.kept(last), Some(shown));
            assert_eq!(count.kept(start + KEPT), None);
        }
    }
}
