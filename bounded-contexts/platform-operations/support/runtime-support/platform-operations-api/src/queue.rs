//! The support requests an operator works through. `listSupportOperationsQueue` of
//! `support-requests/read-model/queries.ts`.

use crate::{
    cases::{self, CONTESTED},
    list::{Row, counted},
};
use chase_sets_api_mounts::{
    Answer, Failed, Page, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_projection_runner::js;
use chase_sets_support_request_page_runner::{clock::DUE, deadlines::FLOWS};
use serde_json::json;

pub const STATUSES: [&str; 7] = [
    "open",
    "waiting-on-buyer",
    "waiting-on-seller",
    "ready-for-support",
    "resolved",
    "closed",
    "cancelled",
];
pub const PRIORITIES: [&str; 2] = ["normal", "urgent"];

/// The kinds of case.
pub fn flows() -> [&'static str; 12] {
    FLOWS.map(|flow| flow.name)
}

/// What a return waits for: the step's name, its gate, and since when a case is in it.
const RETURN_STEPS: [(&str, &str, &str); 3] = [
    (
        "delivery",
        "awaiting-return-delivery",
        "(resolution->>'resolvedAt')::timestamptz",
    ),
    ("check", "awaiting-return-inspection", "return_delivered_at"),
    (
        "decision",
        "return-condition-disputed",
        "return_condition_disputed_at",
    ),
];

/// Some time to act by has passed.
fn is_late() -> String {
    format!(
        "{DUE} <= $1::timestamptz \
        OR support_review_due_at <= $1::timestamptz \
        OR seller_condition_attestation_due_at <= $1::timestamptz"
    )
}

/// What a request asks of the queue: the conditions, and the texts they name after the time at `$1`.
#[derive(Debug, Default, PartialEq)]
struct Asked {
    only: String,
    texts: Vec<String>,
    /// What the list is ordered by before anything else, with its comma.
    first: String,
}

impl Asked {
    /// Lets through what `condition` holds for, which has `$` where it names the text.
    fn by(&mut self, text: String, condition: &str) {
        self.texts.push(text);
        let place = format!("${}", self.texts.len() + 1);
        self.only += &format!(" AND {}", condition.replace('$', &place));
    }

    /// A filter with a value nobody knows is as if it were absent.
    fn of(query: &Query) -> Self {
        let mut asked = Self::default();
        let wanted = |name: &str| query.get(name).unwrap_or_default();
        let one_of = |name: &str, known: &[&str]| {
            let wanted = wanted(name);
            known.contains(&wanted).then(|| wanted.to_owned())
        };
        let mut has_view = true;
        if wanted("status") == "unresolved" {
            asked.only += " AND status IN ('open', 'waiting-on-buyer', 'waiting-on-seller', \
                'ready-for-support')";
        } else if let Some(status) = one_of("status", &STATUSES) {
            asked.by(status, "status = $");
        } else {
            has_view = false;
        }
        if let Some(priority) = one_of("priority", &PRIORITIES) {
            asked.by(priority, "priority = $");
        }
        let search = js::trim(wanted("search"));
        if !search.is_empty() {
            has_view = true;
            asked.by(
                format!("%{}%", escaped(search)),
                r"(support_request_id ILIKE $ ESCAPE '\' OR display_reference ILIKE $ ESCAPE '\'
                    OR order_id ILIKE $ ESCAPE '\' OR buyer_account_id ILIKE $ ESCAPE '\'
                    OR seller_account_id ILIKE $ ESCAPE '\')",
            );
        }
        if let Some(flow) = one_of("flowType", &flows()) {
            asked.by(flow, "flow_type = $");
        }
        if wanted("contested") == "true" {
            asked.only += &format!(" AND {CONTESTED}");
        }
        if wanted("overdue") == "true" {
            asked.only += &format!(" AND ({})", is_late());
        }
        let step = wanted("returnStep");
        if let Some((_, gate, since)) = RETURN_STEPS.iter().find(|known| known.0 == step) {
            has_view = true;
            asked.only += &format!(" AND return_refund_gate_status = '{gate}'");
            asked.first = format!("{since} ASC NULLS LAST, ");
        }
        // Who asks for no status or step and searches for nothing is told what needs support now.
        if !has_view {
            asked.only += &format!(
                " AND ((status NOT IN ('resolved', 'closed', 'cancelled') \
                        AND (priority = 'urgent' OR {} OR status = 'ready-for-support')) \
                    OR return_refund_gate_status = 'return-condition-disputed' \
                    OR case_presentation = 'action-required')",
                is_late()
            );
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

/// `GET /support-requests/ops`
pub async fn list(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let page = match Page::held(query, 50.0, 250.0) {
        Ok(page) => page,
        Err(refusal) => return Ok(refusal),
    };
    let now = now();
    let (rows, total) = page_of(db, Asked::of(query), &now, page).await?;
    let items = rows.into_iter().map(|mut told| {
        let deadline = cases::deadline(&told)?;
        told.insert("operatorPolicy".into(), json!({ "deadlineAt": deadline }));
        Ok(told)
    });
    let items = items.collect::<Result<Vec<_>, Failed>>()?;
    let count = items.len();
    Ok(Answer::ok(
        json!({ "items": items, "total": total, "count": count }),
    ))
}

/// The requests that need support now, as the queue shows them first, and how many there are.
pub async fn waiting(db: &Pool, now: &str, limit: i64) -> Result<(Vec<Row>, i64), Failed> {
    let asked = Asked::of(&Query::default());
    page_of(db, asked, now, Page { limit, offset: 0 }).await
}

/// The requests without an end that are late, as the queue shows them first, and how many there are.
pub async fn late(db: &Pool, now: &str, limit: i64) -> Result<(Vec<Row>, i64), Failed> {
    let asked = Asked::of(&Query::parse(Some("status=unresolved&overdue=true")));
    page_of(db, asked, now, Page { limit, offset: 0 }).await
}

async fn page_of(
    db: &Pool,
    Asked { only, texts, first }: Asked,
    now: &str,
    page: Page,
) -> Result<(Vec<Row>, i64), Failed> {
    let mut binds = vec![Bind::Text(now)];
    binds.extend(texts.iter().map(|text| Bind::Text(text)));
    // Every parameter has its type, also where no condition names the time.
    let only = format!("$1::timestamptz IS NOT NULL{only}");
    let count = format!("SELECT count(*) AS count FROM support_request_pages WHERE {only}");
    let total = counted(rows::all(db, &count, &binds).await?.first(), "count")?;
    let place = binds.len();
    binds.extend([Bind::Whole(page.limit), Bind::Whole(page.offset)]);
    let items = format!(
        "{} WHERE {only} \
        ORDER BY {first}CASE WHEN {CONTESTED} THEN 0 ELSE 1 END, \
            LEAST(COALESCE({DUE}, 'infinity'::timestamptz), \
                COALESCE(support_review_due_at, 'infinity'::timestamptz), \
                COALESCE(seller_condition_attestation_due_at, 'infinity'::timestamptz)) ASC, \
            CASE WHEN priority = 'urgent' THEN 0 ELSE 1 END, updated_at ASC, \
            support_request_id ASC \
        LIMIT ${} OFFSET ${}",
        cases::select(""),
        place + 1,
        place + 2
    );
    let at = cases::millis(now)?;
    let rows = rows::all(db, &items, &binds).await?.into_iter();
    let rows = rows.map(|row| cases::compatible(row, at));
    Ok((rows.collect::<Result<_, Failed>>()?, total))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(query: &str) -> Asked {
        Asked::of(&Query::parse(Some(query)))
    }

    #[test]
    fn a_filter_nobody_knows_is_none() {
        let usual = asked("");
        assert!(usual.only.contains("'action-required'"));
        assert_eq!(usual.texts, [""; 0]);
        for query in [
            "status=&priority=&search=%20&flowType=&contested=1&overdue=TRUE",
            "status=all&priority=high&flowType=nothing&contested=&overdue=false",
            "status=%20open&priority=Urgent",
            "returnStep=constructor",
            "returnStep=Decision",
            "returnStep=",
        ] {
            assert_eq!(asked(query), usual, "{query}");
        }
    }

    #[test]
    fn a_step_of_a_return_opens_the_whole_of_it_the_longest_wait_first() {
        for (step, gate, since) in RETURN_STEPS {
            let asked = asked(&format!("returnStep={step}&status=closed"));
            assert_eq!(
                asked.only,
                format!(" AND status = $2 AND return_refund_gate_status = '{gate}'")
            );
            assert_eq!(asked.texts, ["closed"]);
            assert_eq!(asked.first, format!("{since} ASC NULLS LAST, "));
        }
        let alone = asked("returnStep=decision");
        assert_eq!(
            alone.only,
            " AND return_refund_gate_status = 'return-condition-disputed'"
        );
        assert_eq!(asked("status=closed").first, "");
    }

    #[test]
    fn a_status_or_a_search_opens_the_whole_of_it() {
        for (query, texts) in [
            ("status=closed", vec!["closed"]),
            ("status=unresolved", vec![]),
            ("search=%20SUP_1%25%5C%20", vec![r"%SUP\_1\%\\%"]),
            (
                "status=open&priority=urgent&search=a&flowType=refund-status",
                vec!["open", "urgent", "%a%", "refund-status"],
            ),
        ] {
            let asked = asked(query);
            assert_eq!(asked.texts, texts, "{query}");
            assert!(!asked.only.contains("'action-required'"), "{query}");
            for place in 2..texts.len() + 2 {
                assert!(
                    asked.only.contains(&format!("= ${place}"))
                        || asked.only.contains(&format!("LIKE ${place} "))
                );
            }
        }
        assert!(asked("priority=urgent").only.contains("'action-required'"));
    }
}
