//! What people said of the site itself, and whether to ask someone now. `platform-feedback/api/http.ts`
//! with `platform-feedback/read-model/queries.ts`.

use crate::list::{List, Row, counted, not_found};
use chase_sets_api_mounts::{
    Answer, Bytes, Failed, File, Query,
    csv::{self, Lines, Quotes, Style},
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub const NOT_FOUND: &str = "Platform feedback was not found.";

const FEEDBACK: List = List {
    table: "experience_platform_feedback_pages",
    columns: "feedback_id, user_id, account_id, rating, topic, comment, follow_up_consent, workflow, \
        source_route_path, related_entities, related_entity_key, status, \
        submitted_at::text AS submitted_at, updated_at::text AS updated_at, reviewed_by_user_id, \
        reviewed_at::text AS reviewed_at, archived_by_user_id, archived_at::text AS archived_at, \
        operator_notes",
    rows: "TRUE",
    order: "submitted_at DESC, feedback_id DESC",
    filters: &[
        ("status", "status"),
        ("topic", "topic"),
        ("workflow", "workflow"),
    ],
};

/// `GET /platform-feedback`
pub async fn list(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    FEEDBACK.page(db, query, FEEDBACK.rows).await
}

/// The columns of the file. Each is read as the text the file has.
const EXPORTED: [&str; 7] = [
    "feedback_id",
    "rating",
    "topic",
    "workflow",
    "status",
    "follow_up_consent",
    "submitted_at",
];
/// `PLATFORM_FEEDBACK_EXPORT_LIMIT`
const MOST: usize = 50_000;
/// How many rows one statement reads, and one chunk of the file holds.
const PAGE: usize = 500;
/// The last line of a file that does not hold everything. It has `MOST` then.
pub const CUT: &str = "Only the newest 50,000 are in this file. Filter by status, topic or workflow to export the rest.";
/// `csvCell`
const STYLE: Style = Style {
    quotes: Quotes::Always,
    guarded: &['=', '+', '-', '@'],
};

/// `GET /platform-feedback/export`: the newest the filters let through. Its name says when there are more.
pub async fn export(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let (only, mut binds) = FEEDBACK.asked(query, FEEDBACK.rows);
    binds.push(Bind::Whole(MOST as i64 + 1));
    let sql = format!(
        "SELECT count(*) AS count FROM (SELECT FROM {} WHERE {only} LIMIT ${}) AS found",
        FEEDBACK.table,
        binds.len()
    );
    let is_cut = counted(rows::all(db, &sql, &binds).await?.first(), "count")? > MOST as i64;
    let name = if is_cut {
        format!("chase-sets-platform-feedback-newest-{MOST}.csv")
    } else {
        "chase-sets-platform-feedback.csv".to_owned()
    };
    let from = Reading {
        db: db.clone(),
        query: query.clone(),
        left: MOST,
        after: None,
    };
    let file = File::in_chunks(csv::MEDIA, name, from, Reading::page).await?;
    Ok(Answer::file(file))
}

/// Where a page of the file begins.
struct Reading {
    db: Pool,
    query: Query,
    /// How many more the file takes.
    left: usize,
    /// When the last one told was said, and which it is.
    after: Option<[String; 2]>,
}

impl Reading {
    async fn page(self) -> Result<(Bytes, Option<Self>), Failed> {
        let (mut only, mut binds) = FEEDBACK.asked(&self.query, FEEDBACK.rows);
        if let Some([at, id]) = &self.after {
            binds.extend([Bind::Text(at), Bind::Text(id)]);
            let id = binds.len();
            only += &format!(
                " AND (submitted_at, feedback_id) < (${}::timestamptz, ${id})",
                id - 1
            );
        }
        // One more than is told, which says whether anything follows.
        binds.push(Bind::Whole(self.left.min(PAGE) as i64 + 1));
        let (columns, table) = (
            EXPORTED.map(|column| format!("{column}::text")),
            FEEDBACK.table,
        );
        // The time as it is stored gives the order, not its text.
        let sql = format!(
            "SELECT {} FROM {table} WHERE {only} \
            ORDER BY {table}.submitted_at DESC, {table}.feedback_id DESC LIMIT ${}",
            columns.join(", "),
            binds.len()
        );
        let found = rows::all(&self.db, &sql, &binds).await?;
        let (chunk, next) = told(&found, self.left, self.after.is_none());
        let next = next.map(|(left, after)| Self {
            left,
            after: Some(after),
            ..self
        });
        Ok((chunk, next))
    }
}

/// The lines of a page, and where the next one begins with how many it may still tell. A file that is
/// full while more was found says so, whether or not that was known when its name was sent.
fn told(found: &[Row], left: usize, is_first: bool) -> (Bytes, Option<(usize, [String; 2])>) {
    let most = left.min(PAGE);
    let has_more = found.len() > most;
    let page = &found[..found.len().min(most)];
    let mut lines = if is_first {
        let mut lines = Lines::new(STYLE);
        lines.add(EXPORTED);
        lines
    } else {
        Lines::more(STYLE)
    };
    for row in page {
        lines.add(EXPORTED.map(|column| of(row, column)));
    }
    let left = left - page.len();
    if has_more && left == 0 {
        lines.add([CUT]);
    }
    let last = page.last().filter(|_| has_more && left > 0);
    let next = last.map(|row| ["submitted_at", "feedback_id"].map(|key| of(row, key).to_owned()));
    (lines.into_bytes(), next.map(|after| (left, after)))
}

fn of<'a>(row: &'a Row, column: &str) -> &'a str {
    row.get(column).and_then(Value::as_str).unwrap_or_default()
}

/// `GET /platform-feedback/{id}`
pub async fn detail(db: &Pool, id: &str) -> Result<Answer, Failed> {
    let keys = [("feedback_id", id)];
    let feedback = FEEDBACK.one(db, FEEDBACK.columns, &keys).await?;
    let told = feedback.map(|feedback| Answer::ok(Value::Object(feedback)));
    Ok(told.unwrap_or_else(|| not_found(NOT_FOUND)))
}

/// `GET /platform-feedback/metrics`
pub async fn metrics(db: &Pool) -> Result<Answer, Failed> {
    let sql = "SELECT count(*) AS total, count(*) FILTER (WHERE status = 'new') AS new, \
            count(*) FILTER (WHERE status = 'reviewed') AS reviewed, \
            count(*) FILTER (WHERE status = 'archived') AS archived, \
            round(avg(rating)::numeric, 2)::text AS average \
        FROM experience_platform_feedback_pages";
    let rows = rows::all(db, sql, &[]).await?;
    let row = rows.first();
    Ok(Answer::ok(json!({
        "total_count": counted(row, "total")?,
        "new_count": counted(row, "new")?,
        "reviewed_count": counted(row, "reviewed")?,
        "archived_count": counted(row, "archived")?,
        "average_rating": row.and_then(|row| row.get("average")),
        "by_topic": by(db, "topic").await?,
        "by_workflow": by(db, "workflow").await?,
    })))
}

/// How many there are of each value of a column, and how they rate.
async fn by(db: &Pool, column: &str) -> Result<Vec<Value>, Failed> {
    let sql = format!(
        "SELECT {column} AS key, count(*) AS count, \
            round(avg(rating)::numeric, 2)::text AS average \
        FROM experience_platform_feedback_pages GROUP BY {column} ORDER BY count DESC, key ASC"
    );
    let rows = rows::all(db, &sql, &[]).await?;
    let told = rows.iter().map(|row| {
        let count = counted(Some(row), "count")?;
        Ok(json!({ column: row.get("key"), "count": count, "averageRating": row.get("average") }))
    });
    told.collect()
}

/// `platformFeedbackWorkflows`
pub const WORKFLOWS: [&str; 7] = [
    "checkout-payment",
    "listing-publish",
    "listing-update",
    "offer-submit",
    "offer-accept",
    "inventory-create",
    "inventory-adjust",
];

struct Asked<'a> {
    workflow: &'a str,
    /// What the feedback would be about, where the caller says it.
    about: Option<String>,
}

impl<'a> Asked<'a> {
    fn new(query: &'a Query) -> Option<Self> {
        let named = |name| {
            query
                .get(name)
                .map(js::trim)
                .filter(|text| !text.is_empty())
        };
        let workflow = named("workflow").filter(|workflow| WORKFLOWS.contains(workflow))?;
        let about = named("relatedEntityType").zip(named("relatedEntityId"));
        Some(Self {
            workflow,
            about: about.map(|(kind, id)| format!("{kind}:{id}")),
        })
    }
}

/// `GET /platform-feedback/prompt`
pub async fn prompt(db: &Pool, account: &str, query: &Query) -> Result<Answer, Failed> {
    let Some(asked) = Asked::new(query) else {
        return Ok(Answer::error(
            StatusCode::BAD_REQUEST,
            "validation_failed",
            "Platform feedback workflow is not supported.",
        ));
    };
    let (now, about) = (now(), asked.about.as_deref());
    let reason = if is_sent(db, account, asked.workflow, about, &now).await? {
        "recent-submission"
    } else if is_put_off(db, account, asked.workflow, about, &now).await? {
        "snoozed"
    } else {
        "eligible"
    };
    Ok(Answer::ok(
        json!({ "shouldPrompt": reason == "eligible", "reason": reason }),
    ))
}

const OF_ONE: &str = "account_id = $1 AND workflow = $2 AND related_entity_key";

/// `hasRecentPlatformFeedbackSubmission`: what was said of one thing is said once. Without a thing, one is
/// asked again after 30 days.
pub async fn is_sent(
    db: &Pool,
    account: &str,
    workflow: &str,
    about: Option<&str>,
    now: &str,
) -> Result<bool, Failed> {
    let (about, last) = match about {
        Some(about) => ("= $3", about),
        None => (
            "IS NULL AND submitted_at >= $3::timestamptz - interval '720 hours'",
            now,
        ),
    };
    let sql = format!(
        "SELECT feedback_id FROM experience_platform_feedback_pages WHERE {OF_ONE} {about} LIMIT 1"
    );
    has(db, &sql, &[account, workflow, last]).await
}

/// `hasActivePromptSnooze`
async fn is_put_off(
    db: &Pool,
    account: &str,
    workflow: &str,
    about: Option<&str>,
    now: &str,
) -> Result<bool, Failed> {
    let (about, binds) = match about {
        Some(about) => ("= $3", vec![account, workflow, about, now]),
        None => ("IS NULL", vec![account, workflow, now]),
    };
    let sql = format!(
        "SELECT prompt_id FROM experience_platform_feedback_prompt_pages \
        WHERE {OF_ONE} {about} AND snoozed_until > ${}::timestamptz LIMIT 1",
        binds.len()
    );
    has(db, &sql, &binds).await
}

async fn has(db: &Pool, sql: &str, binds: &[&str]) -> Result<bool, Failed> {
    let binds: Vec<Bind<'_>> = binds.iter().map(|text| Bind::Text(text)).collect();
    let rows: Vec<Row> = rows::all(db, sql, &binds).await?;
    Ok(!rows.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// How many lines tell a feedback, whether the last one says that the file is cut, and what is left.
    fn page(found: usize, left: usize) -> (usize, bool, Option<usize>) {
        let row = |n: usize| {
            let row =
                json!({ "feedback_id": format!("pfb_{n}"), "submitted_at": format!("at {n}") });
            row.as_object().unwrap().clone()
        };
        let found: Vec<Row> = (1..=found).map(row).collect();
        let (chunk, next) = told(&found, left, true);
        let text = String::from_utf8(chunk.to_vec()).unwrap();
        let count = text.lines().filter(|line| line.contains("pfb_")).count();
        if let Some((_, after)) = &next {
            assert_eq!(*after, [format!("at {count}"), format!("pfb_{count}")]);
        }
        let is_cut = text.ends_with(&format!("\n\"{CUT}\""));
        assert_eq!(text.lines().count(), 1 + count + usize::from(is_cut));
        (count, is_cut, next.map(|(left, _)| left))
    }

    #[test]
    fn a_file_is_never_longer_than_the_most_and_says_when_it_is_cut() {
        // All there is.
        assert_eq!(page(0, MOST), (0, false, None));
        assert_eq!(page(PAGE, MOST), (PAGE, false, None));
        assert_eq!(page(PAGE + 1, MOST), (PAGE, false, Some(MOST - PAGE)));
        // The last page a file has room for: just enough, and one that came after they were counted.
        assert_eq!(page(PAGE, PAGE), (PAGE, false, None));
        assert_eq!(page(PAGE + 1, PAGE), (PAGE, true, None));
        assert_eq!(page(3, 3), (3, false, None));
        assert_eq!(page(4, 3), (3, true, None));
    }

    #[test]
    fn a_prompt_is_asked_for_by_what_was_done_and_to_what() {
        for (query, asked) in [
            ("workflow=offer-submit", Some(("offer-submit", None))),
            ("workflow=+offer-submit%09", Some(("offer-submit", None))),
            (
                "workflow=offer-accept&relatedEntityType=+offer&relatedEntityId=off_1+",
                Some(("offer-accept", Some("offer:off_1"))),
            ),
            (
                "workflow=offer-accept&relatedEntityType=offer&relatedEntityId=",
                Some(("offer-accept", None)),
            ),
            (
                "workflow=offer-accept&relatedEntityType=+&relatedEntityId=off_1",
                Some(("offer-accept", None)),
            ),
            ("", None),
            ("workflow=", None),
            ("workflow=Offer-submit", None),
            ("workflow=other&relatedEntityType=offer", None),
        ] {
            let query = Query::parse(Some(query));
            let told = Asked::new(&query);
            let told = told
                .as_ref()
                .map(|asked| (asked.workflow, asked.about.as_deref()));
            assert_eq!(told, asked, "{query:?}");
        }
    }
}
