//! The help pages to look at again since the policy they cite changed. `public-doc-reviews/api/routes.ts`
//! with `public-doc-reviews/api/runtime.ts` and `public-doc-reviews/read-model/queries.ts`.

use crate::{
    list::Row,
    saying::{Maker, event},
};
use chase_sets_api_mounts::{Answer, Failed, rows};
use chase_sets_event_store::{Append, Expected, Pool, Type, append, column, now};
use chase_sets_projection_runner::time::{self, Parsed};
use http::StatusCode;
use serde_json::{Value, json};

const PENDING: &str = "SELECT locale, article_slug, article_title, article_href, policy_key, \
        policy_document_id, policy_revision_event_id, flagged_at::text AS flagged_at \
    FROM platform_operations_public_doc_review_queue_pages \
    WHERE status = 'needs-review' \
    ORDER BY flagged_at ASC, article_slug ASC, policy_key ASC";

const CHANGED_BY: &str = "SELECT policy_revision_event_id \
    FROM platform_operations_public_doc_review_queue_pages \
    WHERE locale = $1 AND article_slug = $2 AND policy_key = $3 AND status = 'needs-review'";

const CONFIRMED: &str = "platform-operations.public-doc-article-review.confirmed";
const DAY: i64 = 86_400_000;

/// `GET /public-doc-reviews`
pub async fn pending(db: &Pool) -> Result<Answer, Failed> {
    let rows = rows::all(db, PENDING, &[]).await?;
    let Parsed::Ms(now) = time::parse(&now()) else {
        return Err(Failed("the clock tells no time".into()));
    };
    let items = rows.iter().map(|row| item(row, now));
    let items: Vec<Value> = items.collect::<Result<_, _>>()?;
    Ok(Answer::ok(json!({ "items": items })))
}

/// `toQueueItem`
fn item(row: &Row, now: i64) -> Result<Value, Failed> {
    let text = |column: &str| row.get(column).and_then(Value::as_str);
    let text = |column| text(column).ok_or_else(rows::unread);
    let flagged = text("flagged_at")?;
    let days = match time::parse(flagged) {
        Parsed::Ms(at) => Some((now - at).div_euclid(DAY).max(0)),
        Parsed::NaN => None,
        Parsed::Unknown => return Err(rows::unread()),
    };
    Ok(json!({
        "locale": text("locale")?,
        "articleSlug": text("article_slug")?,
        "articleTitle": text("article_title")?,
        "articleHref": text("article_href")?,
        "policyKey": text("policy_key")?,
        "policyDocumentId": text("policy_document_id")?,
        "policyRevisionEventId": text("policy_revision_event_id")?,
        "flaggedAt": flagged,
        "ageDays": days,
    }))
}

/// A help page, and the policy it cites.
#[derive(Clone, Copy)]
pub struct Cited<'a> {
    pub locale: &'a str,
    pub article: &'a str,
    pub policy: &'a str,
}

/// `POST /public-doc-reviews/{locale}/{articleSlug}/{policyKey}/confirm`
pub async fn confirm(db: &Pool, cited: Cited<'_>, maker: &Maker) -> Result<Answer, Failed> {
    let Cited {
        locale,
        article,
        policy,
    } = cited;
    let mut session = db.session().await?;
    let named = [
        (&locale as _, Type::TEXT),
        (&article as _, Type::TEXT),
        (&policy as _, Type::TEXT),
    ];
    let rows = session.query(CHANGED_BY, &named).await?;
    let Some(row) = rows.first() else {
        let error = json!({ "error": { "code": "not_found" } });
        return Ok(Answer::new(StatusCode::NOT_FOUND, error));
    };
    let revision: String = column(row, 0)?;
    let confirmed = json!({
        "locale": locale,
        "articleSlug": article,
        "policyKey": policy,
        "policyRevisionEventId": revision,
        "operatorUserId": maker.operator(),
        "confirmedAt": now(),
    });
    let appending = Append {
        stream: &format!("platform-operations.public-doc-review-{locale}-{article}-{policy}"),
        expected: Expected::Any,
        context: &maker.context,
        events: &[event(CONFIRMED, confirmed)],
    };
    // The answer tells of no event, as the TypeScript's does not.
    append(&mut session, appending).await?;
    Ok(Answer::ok(json!({ "confirmed": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_says_for_how_many_whole_days_it_waits() {
        let told = |flagged: &str| {
            let row = json!({
                "locale": "en",
                "article_slug": "sales-fees",
                "article_title": "Fees",
                "article_href": "/sales-fees",
                "policy_key": "commercial-terms.fees",
                "policy_document_id": "pol_1",
                "policy_revision_event_id": "evt_1",
                "flagged_at": flagged,
            });
            let Parsed::Ms(now) = time::parse("2026-12-31T00:00:00.000Z") else {
                panic!("no time");
            };
            item(row.as_object().unwrap(), now)
        };
        assert_eq!(
            told("2026-12-29 00:00:00.000999+00").unwrap(),
            json!({
                "locale": "en",
                "articleSlug": "sales-fees",
                "articleTitle": "Fees",
                "articleHref": "/sales-fees",
                "policyKey": "commercial-terms.fees",
                "policyDocumentId": "pol_1",
                "policyRevisionEventId": "evt_1",
                "flaggedAt": "2026-12-29 00:00:00.000999+00",
                "ageDays": 2,
            })
        );
        for (flagged, days) in [
            ("2026-12-29 00:00:00.001+00", json!(1)),
            ("2026-12-30 23:59:59+00", json!(0)),
            ("2027-02-01 00:00:00+00", json!(0)),
            ("infinity", Value::Null),
        ] {
            assert_eq!(told(flagged).unwrap()["ageDays"], days, "{flagged}");
        }
    }

    #[test]
    fn a_row_that_lacks_something_is_not_told() {
        assert_eq!(item(&Row::new(), 0), Err(rows::unread()));
    }
}
