//! The records of what a product line, a series, an expansion and a set are, as the Catalog's home
//! lists them, and the journey of one. `scope-registry/api/route.ts` and `scope-journey.ts`.

use crate::{
    aliases::{self, Candidate},
    dates, order,
    table::{Filter, Row, containing, iso_utc, midnight},
};
use chase_sets_api_mounts::{
    Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashSet;

pub const ALL: &str = "/api/catalog/scope-records";
pub const ONE: &str = "/api/catalog/scope-records/{id}";
pub const JOURNEY: &str = "/api/catalog/scope-records/{id}/journey";
pub const NOT_FOUND: &str = "Catalog Scope Record not found.";

pub const PRODUCT_DOMAINS: [&str; 5] = ["pokemon", "magic", "yugioh", "one-piece", "lorcana"];
pub const KINDS: [&str; 4] = ["product-line", "series", "expansion", "set"];
const STATUSES: [&str; 4] = ["draft", "active", "deprecated", "archived"];

/// A record whose projection has not moved for longer than this says its sync is stale.
pub const STALE_MS: i64 = 14 * 24 * 60 * 60 * 1000;

/// The language a record's own name is in. It needs no alias.
const CANONICAL: &str = "en";

/// `parseInt(text, 10)`. None for a text that begins with no number, and for one without end.
pub fn leading_number(text: &str) -> Option<f64> {
    let text = js::trim(text);
    let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
    let digits = unsigned.find(|letter: char| !letter.is_ascii_digit());
    let digits = &unsigned[..digits.unwrap_or(unsigned.len())];
    let number: f64 = digits
        .parse()
        .ok()
        .filter(|number: &f64| number.is_finite())?;
    Some(if text.starts_with('-') {
        -number
    } else {
        number
    })
}

/// Which rows of a list are asked for: how many, and after how many.
fn page(query: &Query) -> (i64, i64) {
    let number = |name| query.decoded(name).and_then(leading_number);
    let limit = number("limit").map_or(50, |limit| limit.clamp(1.0, 200.0) as i64);
    let offset = number("offset").map_or(0, |offset| offset.clamp(0.0, 10_000.0) as i64);
    (limit, offset)
}

fn filter(query: &Query, with_language: bool) -> Filter {
    let asked = |name| {
        query
            .decoded(name)
            .map(js::trim)
            .filter(|text| !text.is_empty())
    };
    let one_of = |name, all: &[&str]| asked(name).filter(|text| all.contains(text));
    let mut filter = Filter::default();
    for (column, value) in [
        ("product_domain", one_of("productDomain", &PRODUCT_DOMAINS)),
        ("scope_kind", one_of("scopeKind", &KINDS)),
        ("lifecycle_status", one_of("status", &STATUSES)),
        ("reference_record_id", asked("referenceRecordId")),
    ] {
        if let Some(value) = value {
            filter.with(value, |at| format!("{column} = ${at}"));
        }
    }
    if let Some(language) = asked("languageEdition").filter(|_| with_language) {
        filter.with(language, |at| format!("language_editions ? ${at}"));
    }
    if let Some(search) = asked("search") {
        filter.with(containing(search), |at| {
            format!(
                r"(reference_record_key ILIKE ${at} ESCAPE '\' OR name ILIKE ${at} ESCAPE '\' OR official_set_code ILIKE ${at} ESCAPE '\')"
            )
        });
    }
    filter
}

/// What is read of a record, its release date as the midnight that node-postgres makes of a day.
fn select() -> String {
    format!(
        "SELECT scope_record_id, product_domain, scope_kind, reference_type_key, reference_record_id, reference_record_key, name, parent_scope_record_id, product_line_scope_record_id, series_scope_record_id, {}, official_set_code, language_editions, lifecycle_status, {} FROM catalog_scope_records",
        midnight("release_date", "release_date"),
        iso_utc("updated_at", "updated_at")
    )
}

/// `scopeRecordDetailFromRow`
fn told(row: &Row, now: i64) -> Value {
    let updated_at = row["updated_at"].as_str().unwrap_or_default();
    let is_fresh = matches!(time::parse(updated_at), Parsed::Ms(at) if now - at <= STALE_MS);
    json!({
        "scopeRecordId": row["scope_record_id"],
        "productDomain": row["product_domain"],
        "scopeKind": row["scope_kind"],
        "referenceTypeKey": row["reference_type_key"],
        "referenceRecordId": row["reference_record_id"],
        "referenceRecordKey": row["reference_record_key"],
        "name": row["name"],
        "parentScopeRecordId": row["parent_scope_record_id"],
        "productLineScopeRecordId": row["product_line_scope_record_id"],
        "seriesScopeRecordId": row["series_scope_record_id"],
        "releaseDate": row["release_date"],
        "officialSetCode": row["official_set_code"],
        "languageEditions": languages(row),
        "lifecycleStatus": row["lifecycle_status"],
        "updatedAt": updated_at,
        "promotionReadiness": readiness(row),
        "syncFreshness": if is_fresh { "fresh" } else { "stale" },
    })
}

fn languages(row: &Row) -> Vec<&str> {
    let languages = row["language_editions"].as_array();
    let languages = languages.into_iter().flatten();
    languages.filter_map(Value::as_str).collect()
}

/// `catalogScopePromotionReadiness`
fn readiness(row: &Row) -> &'static str {
    match row["lifecycle_status"].as_str() {
        Some("active") => "live",
        Some("deprecated") => "deprecated",
        Some("archived") => "archived",
        _ => "unpublished",
    }
}

/// A page of the records, without what a list can be held to.
pub async fn records(db: &Pool, query: &Query) -> Result<Value, Failed> {
    let held = filter(query, true);
    let (only, mut binds) = (held.sql(), held.binds());
    let count = format!("SELECT COUNT(*)::integer AS total FROM catalog_scope_records{only}");
    let total = rows::all(db, &count, &binds).await?;
    let total = total.first().ok_or_else(rows::unread)?["total"].clone();
    let (limit, offset) = page(query);
    let at = binds.len();
    binds.extend([Bind::Whole(limit), Bind::Whole(offset)]);
    let page = format!(
        "{}{only} ORDER BY product_domain ASC, scope_kind ASC, name ASC LIMIT ${} OFFSET ${}",
        select(),
        at + 1,
        at + 2
    );
    let records = rows::all(db, &page, &binds).await?;
    let now = dates::now();
    let items: Vec<Value> = records.iter().map(|row| told(row, now)).collect();
    Ok(json!({
        "generatedAt": time::iso(now),
        "items": items,
        "total": total,
        "count": items.len(),
    }))
}

pub async fn list(db: &Pool, query: &Query) -> Result<Value, Failed> {
    let mut page = records(db, query).await?;
    // The languages there are to choose from, whichever one is chosen.
    let held = filter(query, false);
    let editions = format!(
        "SELECT DISTINCT edition.value AS language_edition FROM catalog_scope_records CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(language_editions) = 'array' THEN language_editions ELSE '[]'::jsonb END) AS edition(value){} ORDER BY language_edition ASC",
        held.sql()
    );
    let editions = rows::all(db, &editions, &held.binds()).await?;
    let editions: Vec<&Value> = editions
        .iter()
        .map(|row| &row["language_edition"])
        .collect();
    page["facets"] = json!({ "languageEditions": editions });
    Ok(page)
}

async fn row(db: &Pool, id: &str) -> Result<Option<Row>, Failed> {
    let sql = format!("{} WHERE scope_record_id = $1", select());
    Ok(rows::all(db, &sql, &[Bind::Text(id)]).await?.pop())
}

pub async fn one(db: &Pool, id: &str) -> Result<Option<Value>, Failed> {
    let row = row(db, id).await?;
    Ok(row.map(|row| told(&row, dates::now())))
}

/// `countCatalogScopeCandidates`: how many of its cards wait, and for what.
pub const CARDS: &str = "WITH scoped AS MATERIALIZED ( SELECT candidate_id, status, applied_catalog_item_id, identity_json->>'productForm' AS product_form FROM catalog_merge_candidates WHERE scope_record_id = $1 ), left_out AS ( SELECT c.candidate_id FROM scoped c WHERE (c.status = 'stale' AND NOT EXISTS ( SELECT 1 FROM catalog_merge_candidate_observations released_member WHERE released_member.candidate_id = c.candidate_id )) UNION ALL SELECT c.candidate_id FROM scoped c WHERE c.product_form = ANY($2::text[]) AND NOT EXISTS ( SELECT 1 FROM catalog_merge_candidate_observations member LEFT JOIN catalog_source_observations observation ON observation.observation_id = member.observation_id WHERE member.candidate_id = c.candidate_id AND coalesce(observation.normalized->>'kind', '') <> ALL($2::text[]) ) ) SELECT COUNT(*)::integer AS total, (COUNT(*) FILTER ( WHERE status = 'ready' OR (status = 'promoted' AND applied_catalog_item_id IS NULL) ))::integer AS ready, (COUNT(*) FILTER (WHERE status = 'has-conflicts'))::integer AS blocked, (COUNT(*) FILTER (WHERE status = 'stale'))::integer AS stale, (COUNT(*) FILTER (WHERE status = 'promoted' AND applied_catalog_item_id IS NOT NULL))::integer AS promoted FROM scoped WHERE candidate_id NOT IN (SELECT candidate_id FROM left_out)";

/// `referenceObservationKinds`: what is observed of a set and never becomes an item.
pub const REFERENCE_KINDS: [&str; 5] = [
    "magic-set-reference",
    "yugioh-set-reference",
    "yugioh-pack-reference",
    "one-piece-set-reference",
    "lorcana-set-reference",
];

#[derive(Clone, Copy, Debug, Default, Serialize)]
struct Cards {
    total: i64,
    ready: i64,
    blocked: i64,
    stale: i64,
    promoted: i64,
}

impl Cards {
    fn read(row: &Row) -> Option<Self> {
        let number = |name: &str| row.get(name)?.as_i64();
        Some(Self {
            total: number("total")?,
            ready: number("ready")?,
            blocked: number("blocked")?,
            stale: number("stale")?,
            promoted: number("promoted")?,
        })
    }
}

/// One language a set is printed in, and whether its names are linked to the record.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Edition<'a> {
    language_code: &'a str,
    is_canonical: bool,
    link_state: &'static str,
    accepted_alias_count: usize,
    pending_candidates: Vec<&'a Candidate>,
    accepted_candidates: Vec<&'a Candidate>,
}

impl<'a> Edition<'a> {
    fn new(language_code: &'a str, record: &str, candidates: &'a [Candidate]) -> Self {
        let of = |statuses: &[&str]| -> Vec<&'a Candidate> {
            let named = candidates.iter().filter(|one| {
                one.is_of_record(record)
                    && one.alias_language_code == language_code
                    && statuses.contains(&one.review_status.as_str())
            });
            named.collect()
        };
        let (pending, accepted) = (of(&["pending"]), of(&["accepted", "auto-accepted"]));
        let is_canonical = language_code == CANONICAL;
        let link_state = if is_canonical || !accepted.is_empty() {
            "linked"
        } else if !pending.is_empty() {
            "pending-review"
        } else {
            "not-yet-observed"
        };
        Self {
            language_code,
            is_canonical,
            link_state,
            accepted_alias_count: accepted.len(),
            pending_candidates: pending,
            accepted_candidates: accepted,
        }
    }
}

/// Each language once, the canonical one first.
fn ordered(mut languages: Vec<&str>) -> Vec<&str> {
    let mut seen = HashSet::new();
    languages.retain(|language| seen.insert(*language));
    languages.sort_by(|left, right| {
        let first = (*right == CANONICAL).cmp(&(*left == CANONICAL));
        first.then_with(|| order::compare(left, right))
    });
    languages
}

/// Where a record is on its way to published items. `buildCatalogScopeJourneyOverviewReadModel`
struct Journey {
    editions: usize,
    linked: usize,
    pending: usize,
    /// The names in other languages could not be read.
    is_partial: bool,
    readiness: &'static str,
    is_fresh: bool,
    cards: Cards,
}

impl Journey {
    fn cards_need_review(&self) -> bool {
        self.cards.blocked + self.cards.stale > 0
    }

    fn nothing_waits(&self) -> bool {
        self.pending == 0 && !self.cards_need_review() && self.cards.ready == 0
    }

    fn is_complete(&self) -> bool {
        self.cards.total > 0 && self.nothing_waits() && !self.is_partial
    }

    fn is_over(&self) -> bool {
        matches!(self.readiness, "deprecated" | "archived")
    }

    fn condition(&self) -> &'static str {
        if self.editions == 0 {
            "empty"
        } else if self.is_partial {
            "partial-failure"
        } else if self.is_over() {
            "blocked"
        } else if self.pending > 0 || self.cards_need_review() {
            "conflict"
        } else if !self.is_fresh && !self.is_complete() {
            "projection-lag"
        } else {
            "ready"
        }
    }

    fn stages(&self) -> Value {
        let done = |is_done, otherwise| if is_done { "complete" } else { otherwise };
        let has_cards = self.cards.total > 0;
        let candidates = match self.nothing_waits() {
            true => done(has_cards, "upcoming"),
            false => "current",
        };
        let promotion = if self.is_over() {
            "blocked"
        } else if self.cards.ready > 0 {
            "current"
        } else {
            done(has_cards && !self.cards_need_review(), "upcoming")
        };
        json!([
            { "key": "coverage", "status": done(self.editions > 0, "current") },
            { "key": "sync", "status": done(self.is_fresh, "current") },
            { "key": "jobs", "status": done(self.is_fresh, "upcoming") },
            { "key": "candidates", "status": candidates },
            { "key": "promotion", "status": promotion },
        ])
    }

    fn told(&self, scope: &Value) -> Value {
        json!({
            "scopeRecordId": scope["scopeRecordId"],
            "condition": self.condition(),
            "stages": self.stages(),
            "editionCount": self.editions,
            "linkedEditionCount": self.linked,
            "pendingCandidateCount": self.pending,
            "cards": self.cards,
            "complete": self.is_complete(),
            "promotionReadiness": scope["promotionReadiness"],
            "syncFreshness": scope["syncFreshness"],
        })
    }
}

/// `readCatalogScopeJourney`. When the names of a set in other languages cannot be read, the rest is
/// answered all the same and says so.
pub async fn journey(db: &Pool, id: &str) -> Result<Option<Value>, Failed> {
    let Some(row) = row(db, id).await? else {
        return Ok(None);
    };
    let now = dates::now();
    let scope = told(&row, now);
    let cards = rows::all(db, CARDS, &[Bind::Text(id), Bind::Texts(&REFERENCE_KINDS)]).await?;
    let cards = cards
        .first()
        .and_then(Cards::read)
        .ok_or_else(rows::unread)?;
    let languages = languages(&row);
    let count = languages.len();
    let record = row["reference_record_id"].as_str().unwrap_or_default();
    let mut journey = Journey {
        editions: count,
        // The one language of a record is its own.
        linked: count,
        pending: 0,
        is_partial: false,
        readiness: readiness(&row),
        is_fresh: scope["syncFreshness"] == "fresh",
        cards,
    };
    let mut candidates = Vec::new();
    let mut editions = Value::Null;
    if count > 1 {
        match aliases::of_record(db, record).await {
            Ok(read) => candidates = read,
            Err(error) => {
                journey.is_partial = true;
                tracing::warn!(
                    r#type = "catalog.scope-journey.alias-review-failed",
                    scope_record_id = %id,
                    reference_record_id = %record,
                    reason = %error,
                    "The names of a set in other languages could not be read."
                );
            }
        }
        let ordered = ordered(languages);
        let ordered = ordered.into_iter();
        let ordered: Vec<Edition<'_>> = ordered
            .map(|language| Edition::new(language, record, &candidates))
            .collect();
        let linked = ordered.iter().filter(|one| one.link_state == "linked");
        journey.linked = linked.count();
        journey.pending = ordered.iter().map(|one| one.pending_candidates.len()).sum();
        editions = json!({
            "scopeRecordId": scope["scopeRecordId"],
            "referenceRecordId": record,
            "editions": ordered,
        });
    }
    Ok(Some(json!({
        "generatedAt": time::iso(now),
        "scope": scope,
        "languageEditions": editions,
        "languageEditionReviewFailed": journey.is_partial,
        "overview": journey.told(&scope),
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_is_read_as_far_as_it_is_a_number() {
        let page = |query: &str| page(&Query::parse(Some(query)));
        for (query, limit, offset) in [
            ("", 50, 0),
            ("limit=&offset=", 50, 0),
            ("limit=x7&offset=x7", 50, 0),
            ("limit=7rows&offset=8rows", 7, 8),
            ("limit=%20%2B7.9&offset=1e3", 7, 1),
            ("limit=0&offset=-1", 1, 0),
            ("limit=-3&offset=10001", 1, 10_000),
            ("limit=201", 200, 0),
        ] {
            assert_eq!(page(query), (limit, offset), "{query}");
        }
        let endless = "9".repeat(400);
        assert_eq!(page(&format!("limit={endless}&offset={endless}")), (50, 0));
    }

    #[test]
    fn a_list_is_held_to_what_there_is_to_choose_from() {
        let held = |query: &str, with| {
            let query = Query::parse(Some(query));
            let filter = filter(&query, with);
            let values: Vec<String> = filter
                .binds()
                .iter()
                .map(|bind| format!("{bind:?}"))
                .collect();
            (filter.sql(), values.join(" "))
        };
        let query = "search=a%25&languageEdition=+ja+&referenceRecordId=ref_1&status=active&scopeKind=set&productDomain=magic";
        let (sql, values) = held(query, true);
        assert_eq!(
            sql,
            r" WHERE product_domain = $1 AND scope_kind = $2 AND lifecycle_status = $3 AND reference_record_id = $4 AND language_editions ? $5 AND (reference_record_key ILIKE $6 ESCAPE '\' OR name ILIKE $6 ESCAPE '\' OR official_set_code ILIKE $6 ESCAPE '\')"
        );
        assert_eq!(
            values,
            r#"Text("magic") Text("set") Text("active") Text("ref_1") Text("ja") Text("%a\\%%")"#
        );
        let (sql, _) = held(query, false);
        assert!(!sql.contains('?') && sql.contains("name ILIKE $5"), "{sql}");
        let none = "search=+&languageEdition=&status=Active&scopeKind=card&productDomain=chess";
        assert_eq!(held(none, true), (String::new(), String::new()));
    }

    #[test]
    fn a_language_is_there_once_and_the_canonical_one_is_first() {
        assert_eq!(ordered(vec!["ja", "de", "en", "ja"]), ["en", "de", "ja"]);
        assert_eq!(ordered(vec!["ja", "de"]), ["de", "ja"]);
    }

    const FRESH: Journey = Journey {
        editions: 1,
        linked: 1,
        pending: 0,
        is_partial: false,
        readiness: "live",
        is_fresh: true,
        cards: Cards {
            total: 0,
            ready: 0,
            blocked: 0,
            stale: 0,
            promoted: 0,
        },
    };

    #[test]
    fn a_journey_says_what_it_waits_for() {
        let promoted = Cards {
            total: 2,
            promoted: 2,
            ..Cards::default()
        };
        let blocked = Cards {
            total: 2,
            blocked: 1,
            ..Cards::default()
        };
        let ready = Cards {
            total: 2,
            ready: 1,
            ..Cards::default()
        };
        for (journey, condition, stages) in [
            (
                FRESH,
                "ready",
                "complete complete complete upcoming upcoming",
            ),
            (
                Journey {
                    editions: 0,
                    is_partial: true,
                    ..FRESH
                },
                "empty",
                "current complete complete upcoming upcoming",
            ),
            (
                Journey {
                    is_partial: true,
                    readiness: "archived",
                    cards: promoted,
                    ..FRESH
                },
                "partial-failure",
                "complete complete complete complete blocked",
            ),
            (
                Journey {
                    readiness: "deprecated",
                    pending: 1,
                    ..FRESH
                },
                "blocked",
                "complete complete complete current blocked",
            ),
            (
                Journey {
                    pending: 1,
                    cards: promoted,
                    ..FRESH
                },
                "conflict",
                "complete complete complete current complete",
            ),
            (
                Journey {
                    cards: blocked,
                    is_fresh: false,
                    ..FRESH
                },
                "conflict",
                "complete current upcoming current upcoming",
            ),
            (
                Journey {
                    cards: ready,
                    is_fresh: false,
                    ..FRESH
                },
                "projection-lag",
                "complete current upcoming current current",
            ),
            // One that is finished has nothing left to be late with.
            (
                Journey {
                    cards: promoted,
                    is_fresh: false,
                    ..FRESH
                },
                "ready",
                "complete current upcoming complete complete",
            ),
        ] {
            assert_eq!(journey.condition(), condition);
            let told = journey.stages();
            let told = told.as_array().unwrap().iter();
            let told: Vec<&str> = told.map(|one| one["status"].as_str().unwrap()).collect();
            assert_eq!(told.join(" "), stages, "{condition}");
        }
    }
}
