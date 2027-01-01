//! What buyers and sellers say of each other, and what an account is rated: `queries.ts` of the reviews.
//!
//! A review stays unseen by the one it is about until it is revealed, and while it is held. That one is
//! told of it without its rating and its words, its author reads all of it, and nobody else is told.

use crate::{Row, counted, routes::REPUTATION_VIEW};
use chase_sets_api_mounts::{
    Answer, Caller, Failed, Page, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use http::{HeaderValue, StatusCode, header};
use serde_json::{Value, json};

pub const MISSING: &str = "Review not found.";
pub const NOTHING_TO_REVIEW: &str = "Review opportunity not found.";

/// The account's reviews a list is of.
struct Of {
    chosen: &'static str,
    /// Whether the account may not read all of them yet.
    is_blind: bool,
    /// What the author was in the order where the account was its seller, and where it was its buyer.
    authors: [&'static str; 2],
}

/// Those anyone may read.
const PUBLIC: Of = Of {
    chosen: "page.subject_account_id = $1 AND page.status = 'active' \
        AND page.revealed_at IS NOT NULL AND page.held = false",
    is_blind: false,
    authors: ["buyer", "seller"],
};

const WRITTEN: Of = Of {
    chosen: "page.author_account_id = $1",
    is_blind: false,
    authors: ["seller", "buyer"],
};

const RECEIVED: Of = Of {
    chosen: "page.subject_account_id = $1",
    is_blind: true,
    authors: ["buyer", "seller"],
};

/// When the one a review is about may not read it.
const UNSEEN: &str = "(page.revealed_at IS NULL OR page.held)";

/// Who reads a review, which decides what is told of it.
#[derive(Clone, Copy)]
enum Reader {
    Anyone,
    /// The account it is about, in the list anyone may read.
    Subject,
    /// Its author or the account it is about, in their own lists.
    Party,
}

/// `sharedReviewColumns`. A column of a review is told to anyone only when it is named here.
const SHARED: &str = "page.review_id, page.author_account_id, \
    author.display_name AS author_display_name, page.subject_account_id, \
    subject.display_name AS subject_display_name, page.author_role, page.status, page.submitted_at, \
    page.updated_at, page.revealed_at, page.scoring_disposition, page.feedback_redacted_at, \
    CASE page.reply_status WHEN 'active' THEN page.reply_feedback END AS reply_feedback, \
    page.reply_status, page.reply_submitted_at";

/// `reviewPartyColumns`
const PARTY: &str =
    "page.order_id, page.withdrawn_at, page.held, page.withdrawn_by_actor_type, page.reply_id";

/// A review, without its rating and its words where `unseen` says so.
fn select(reader: Reader, unseen: Option<&str>) -> String {
    let words = ["rating", "feedback"].map(|column| match unseen {
        Some(unseen) => {
            format!("CASE WHEN {unseen} THEN NULL ELSE page.{column} END AS {column}")
        }
        None => format!("page.{column}"),
    });
    let words = words.join(", ");
    let columns = match reader {
        Reader::Anyone => format!("{SHARED}, {words}"),
        Reader::Subject => format!("{SHARED}, {words}, page.order_id"),
        Reader::Party => format!("{SHARED}, {PARTY}, {words}"),
    };
    format!(
        "SELECT {columns} FROM marketplace_review_pages AS page \
         LEFT JOIN marketplace_review_account_sources AS author \
         ON author.account_id = page.author_account_id \
         LEFT JOIN marketplace_review_account_sources AS subject \
         ON subject.account_id = page.subject_account_id"
    )
}

/// `GET /accounts/{accountId}/reviews`. The account itself is told which order each is of.
pub async fn public(
    db: &Pool,
    caller: Option<&Caller>,
    account: &str,
    query: &Query,
) -> Result<Answer, Failed> {
    let is_own =
        caller.is_some_and(|caller| caller.account_id == account && caller.may(REPUTATION_VIEW));
    let reader = if is_own {
        Reader::Subject
    } else {
        Reader::Anyone
    };
    let mut answer = list(db, &PUBLIC, reader, account, query).await?;
    if answer.status == StatusCode::OK {
        // It is not the same for everyone.
        let unkept = HeaderValue::from_static("private, no-store");
        answer.headers.push((header::CACHE_CONTROL, unkept));
    }
    Ok(answer)
}

/// `GET /reviews/written`
pub async fn written(db: &Pool, account: &str, query: &Query) -> Result<Answer, Failed> {
    list(db, &WRITTEN, Reader::Party, account, query).await
}

/// `GET /reviews/received`
pub async fn received(db: &Pool, account: &str, query: &Query) -> Result<Answer, Failed> {
    list(db, &RECEIVED, Reader::Party, account, query).await
}

async fn list(
    db: &Pool,
    of: &Of,
    reader: Reader,
    account: &str,
    query: &Query,
) -> Result<Answer, Failed> {
    let page = match Page::held(query, 50.0, 250.0) {
        Ok(page) => page,
        Err(refused) => return Ok(refused),
    };
    let mut chosen = of.chosen.to_owned();
    let mut binds = vec![Bind::Text(account)];
    if let Some(author) = of.author(query.get("role")) {
        chosen += " AND page.author_role = $2";
        binds.push(Bind::Text(author));
    }
    let count =
        format!("SELECT COUNT(*) AS count FROM marketplace_review_pages AS page WHERE {chosen}");
    let total = counted(rows::all(db, &count, &binds).await?.first(), "count")?;
    let sql = format!(
        "{} WHERE {chosen} ORDER BY page.updated_at DESC, page.review_id DESC LIMIT ${} OFFSET ${}",
        select(reader, of.is_blind.then_some(UNSEEN)),
        binds.len() + 1,
        binds.len() + 2
    );
    binds.extend([Bind::Whole(page.limit), Bind::Whole(page.offset)]);
    let items = rows::all(db, &sql, &binds).await?;
    let items = items.into_iter().map(Value::Object).collect();
    Ok(Answer::ok(crate::page::<Value>(items, total)))
}

impl Of {
    /// What the author was, where a caller asks for the account as a seller or as a buyer. Any other word
    /// asks for both.
    fn author(&self, role: Option<&str>) -> Option<&'static str> {
        let [of_seller, of_buyer] = self.authors;
        match role {
            Some("seller") => Some(of_seller),
            Some("buyer") => Some(of_buyer),
            _ => None,
        }
    }
}

/// `GET /reviews/{id}`: to its author and to the one it is about.
pub async fn single(db: &Pool, account: &str, id: &str) -> Result<Answer, Failed> {
    let unseen = format!("{UNSEEN} AND page.subject_account_id = $2");
    let sql = format!(
        "{} WHERE page.review_id = $1 \
         AND (page.author_account_id = $2 OR page.subject_account_id = $2)",
        select(Reader::Party, Some(&unseen))
    );
    let found = rows::all(db, &sql, &[Bind::Text(id), Bind::Text(account)]).await?;
    Ok(first(found, MISSING))
}

/// `GET /accounts/{accountId}/review-summary`. An account nobody has reviewed is told as such, whether
/// there is one or not.
pub async fn summary(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let sql = format!(
        "SELECT summary.account_id, account.display_name AS account_display_name, {}, {}, \
         summary.updated_at::text AS updated_at \
         FROM marketplace_review_summary_pages AS summary \
         LEFT JOIN marketplace_review_account_sources AS account \
         ON account.account_id = summary.account_id WHERE summary.account_id = $1",
        rated("seller"),
        rated("buyer")
    );
    let found = rows::all(db, &sql, &[Bind::Text(account)]).await?;
    let told = found.into_iter().next().map(Value::Object);
    Ok(Answer::ok(told.unwrap_or_else(|| unrated(account))))
}

/// `resolveAccountIdBySlug`: whose shop has an address.
pub async fn named(db: &Pool, slug: &str) -> Result<Option<String>, Failed> {
    let sql = "SELECT account_id FROM marketplace_review_account_sources WHERE slug = $1 LIMIT 1";
    let found = rows::all(db, sql, &[Bind::Text(slug)]).await?;
    let account = found.first().map(|row| crate::text(row, "account_id"));
    Ok(account.transpose()?.map(str::to_owned))
}

/// The columns of what an account is rated as a `role`.
fn rated(role: &str) -> String {
    let counts = COUNTS.map(|count| format!("summary.{count}_as_{role}"));
    format!(
        "summary.average_rating_as_{role}::text AS average_rating_as_{role}, {}",
        counts.join(", ")
    )
}

const COUNTS: [&str; 7] = [
    "review_count",
    "rating_count",
    "rating_1_count",
    "rating_2_count",
    "rating_3_count",
    "rating_4_count",
    "rating_5_count",
];

fn unrated(account: &str) -> Value {
    let mut told = json!({ "account_id": account, "account_display_name": null });
    for role in ["seller", "buyer"] {
        told[format!("average_rating_as_{role}")] = Value::Null;
        for count in COUNTS {
            told[format!("{count}_as_{role}")] = 0.into();
        }
    }
    told["updated_at"] = Value::Null;
    told
}

/// Whom the caller may review for an order, and until when.
const OPPORTUNITY: &str = "SELECT eligibility.order_id, eligibility.subject_account_id, \
    subject.display_name AS subject_display_name, eligibility.author_role, eligibility.eligible_at, \
    active.review_id AS active_review_id, \
    active.revealed_at::text AS active_review_revealed_at, \
    eligibility.effective_deadline_at::text AS window_expires_at, eligibility.submission_state, \
    CASE WHEN eligibility.submission_state = 'held' THEN 'feedback-on-hold' ELSE NULL END AS hold_reason, \
    (active.review_id IS NULL AND eligibility.submission_state = 'expired') AS window_expired \
    FROM marketplace_review_eligibility_pages AS eligibility \
    INNER JOIN marketplace_review_order_sources AS order_source \
    ON order_source.order_id = eligibility.order_id \
    LEFT JOIN marketplace_review_account_sources AS subject \
    ON subject.account_id = eligibility.subject_account_id \
    LEFT JOIN marketplace_review_pages AS active \
    ON active.order_id = eligibility.order_id \
    AND active.author_account_id = eligibility.author_account_id \
    AND active.subject_account_id = eligibility.subject_account_id \
    AND active.status = 'active' \
    WHERE eligibility.order_id = $1 AND eligibility.author_account_id = $2 \
    AND ((eligibility.author_role = 'buyer' \
    AND order_source.buyer_account_id = eligibility.author_account_id \
    AND order_source.seller_account_id = eligibility.subject_account_id) \
    OR (eligibility.author_role = 'seller' \
    AND order_source.seller_account_id = eligibility.author_account_id \
    AND order_source.buyer_account_id = eligibility.subject_account_id))";

/// `GET /reviews/opportunities/orders/{orderId}`
pub async fn opportunity(db: &Pool, account: &str, order: &str) -> Result<Answer, Failed> {
    let binds = [Bind::Text(order), Bind::Text(account)];
    let found = rows::all(db, OPPORTUNITY, &binds).await?;
    Ok(first(found, NOTHING_TO_REVIEW))
}

fn first(found: Vec<Row>, missing: &str) -> Answer {
    match found.into_iter().next() {
        Some(row) => Answer::ok(Value::Object(row)),
        None => Answer::error(StatusCode::NOT_FOUND, "not_found", missing),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_role_is_the_accounts_own_and_not_the_authors() {
        for (of, seller, buyer) in [
            (&PUBLIC, "buyer", "seller"),
            (&RECEIVED, "buyer", "seller"),
            (&WRITTEN, "seller", "buyer"),
        ] {
            assert_eq!(of.author(Some("seller")), Some(seller), "{}", of.chosen);
            assert_eq!(of.author(Some("buyer")), Some(buyer), "{}", of.chosen);
            for role in [None, Some(""), Some("Seller"), Some(" buyer")] {
                assert_eq!(of.author(role), None, "{role:?}");
            }
        }
    }

    #[test]
    fn a_review_that_is_not_revealed_keeps_its_rating_and_its_words() {
        let told = select(Reader::Party, None);
        assert!(told.contains(" page.rating, page.feedback FROM "), "{told}");
        assert!(!told.contains("CASE WHEN"), "{told}");
        let blind = select(Reader::Party, Some(UNSEEN));
        for column in ["rating", "feedback"] {
            let hidden = format!(
                "CASE WHEN (page.revealed_at IS NULL OR page.held) THEN NULL ELSE page.{column} END AS {column}"
            );
            assert_eq!(blind.matches(&hidden).count(), 1, "{blind}");
            assert!(!blind.contains(&format!("page.{column},")), "{blind}");
        }
        // The author reads its own, and what anyone reads was revealed and is not held.
        for (of, is_blind, chosen) in [
            (&WRITTEN, false, "page.author_account_id = $1"),
            (&RECEIVED, true, "page.subject_account_id = $1"),
            (&PUBLIC, false, "page.revealed_at IS NOT NULL"),
            (&PUBLIC, false, "page.held = false"),
        ] {
            assert_eq!(of.is_blind, is_blind, "{chosen}");
            assert!(of.chosen.contains(chosen), "{chosen}");
        }
    }

    #[test]
    fn each_reader_is_told_what_is_named_for_it() {
        let named = |reader| {
            let sql = select(reader, None);
            let (columns, _) = sql.split_once(" FROM ").unwrap();
            let columns = columns.split(", ").map(|column| {
                let (_, name) = column.rsplit_once(['.', ' ']).unwrap();
                name.to_owned()
            });
            columns.collect::<Vec<_>>()
        };
        let anyone = named(Reader::Anyone);
        assert_eq!(
            anyone,
            [
                "review_id",
                "author_account_id",
                "author_display_name",
                "subject_account_id",
                "subject_display_name",
                "author_role",
                "status",
                "submitted_at",
                "updated_at",
                "revealed_at",
                "scoring_disposition",
                "feedback_redacted_at",
                "reply_feedback",
                "reply_status",
                "reply_submitted_at",
                "rating",
                "feedback",
            ]
        );
        let more = |reader| {
            let mut named = named(reader);
            named.retain(|name| !anyone.contains(name));
            named
        };
        assert_eq!(more(Reader::Subject), ["order_id"]);
        assert_eq!(
            more(Reader::Party),
            [
                "order_id",
                "withdrawn_at",
                "held",
                "withdrawn_by_actor_type",
                "reply_id",
            ]
        );
        // What a reply said is told while it stands.
        assert_eq!(SHARED.matches("page.reply_feedback").count(), 1);
        assert!(SHARED.contains("WHEN 'active' THEN page.reply_feedback END"));
    }

    #[test]
    fn an_account_nobody_reviewed_is_told_by_the_same_names() {
        let told = unrated("acc_1");
        let names: Vec<&str> = told
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(names.len(), 19);
        assert_eq!(names[..2], ["account_id", "account_display_name"]);
        assert_eq!(names[18], "updated_at");
        let columns = format!("{}, {}", rated("seller"), rated("buyer"));
        let columns = columns.split(", ").map(|column| {
            let (_, name) = column.rsplit_once(['.', ' ']).unwrap();
            name
        });
        assert_eq!(columns.collect::<Vec<_>>(), names[2..18]);
    }
}
