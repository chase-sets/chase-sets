//! The fees that change soon. `commercial-terms-attention/api/routes.ts` with
//! `commercial-terms-attention/read-model/queries.ts`.

use crate::list::Row;
use chase_sets_api_mounts::{
    Answer, Failed, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use serde_json::{Value, json};

/// `GET /commercial-terms-attention`
pub async fn read(db: &Pool) -> Result<Answer, Failed> {
    let now = now();
    let sql = "SELECT document_id, document_kind, label, 'upcoming' AS attention_kind, \
            effective_from::text AS attention_at \
        FROM platform_operations_commercial_terms_attention_pages \
        WHERE document_kind = 'schedule' AND status = 'active' AND effective_from > $1::timestamptz \
        UNION ALL \
        SELECT document_id, document_kind, label, 'expiring' AS attention_kind, \
            effective_until::text AS attention_at \
        FROM platform_operations_commercial_terms_attention_pages \
        WHERE document_kind = 'agreement' AND status = 'active' \
            AND effective_from <= $1::timestamptz AND effective_until > $1::timestamptz \
        ORDER BY attention_at ASC, label ASC, document_id ASC";
    let rows = rows::all(db, sql, &[Bind::Text(&now)]).await?;
    let items: Vec<Value> = rows.iter().map(item).collect::<Result<_, _>>()?;
    Ok(Answer::ok(json!({ "items": items })))
}

/// `toAttentionItem`
fn item(row: &Row) -> Result<Value, Failed> {
    let text = |column: &str| row.get(column).and_then(Value::as_str);
    let text = |column| text(column).ok_or_else(rows::unread);
    let (id, document) = (text("document_id")?, text("document_kind")?);
    let (label, when, at) = (
        text("label")?,
        text("attention_kind")?,
        text("attention_at")?,
    );
    let (kind, change) = match when {
        "upcoming" => ("upcoming-schedule", "Effective"),
        _ => ("expiring-override", "Override expires"),
    };
    let day = at.get(..10).unwrap_or(at);
    let page = format!(
        "/commerce/terms?{document}={}",
        coerce::encode_uri_component(id)
    );
    Ok(json!({
        "id": format!("{document}:{id}:{when}"),
        "kind": kind,
        "label": label,
        "detail": format!("{change} {day}"),
        "attentionAt": at,
        "href": page,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_change_says_its_day_and_where_to_look() {
        let told = |document: &str, when: &str, at: &str| {
            let row = json!({
                "document_id": "doc 1/\u{e9}",
                "document_kind": document,
                "label": "Autumn",
                "attention_kind": when,
                "attention_at": at,
            });
            item(row.as_object().unwrap()).unwrap()
        };
        assert_eq!(
            told("schedule", "upcoming", "2027-01-01 00:00:00+00"),
            json!({
                "id": "schedule:doc 1/\u{e9}:upcoming",
                "kind": "upcoming-schedule",
                "label": "Autumn",
                "detail": "Effective 2027-01-01",
                "attentionAt": "2027-01-01 00:00:00+00",
                "href": "/commerce/terms?schedule=doc%201%2F%C3%A9",
            })
        );
        let ends = told("agreement", "expiring", "infinity");
        assert_eq!(ends["kind"], "expiring-override");
        assert_eq!(ends["detail"], "Override expires infinity");
        assert_eq!(ends["href"], "/commerce/terms?agreement=doc%201%2F%C3%A9");
    }
}
