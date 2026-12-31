//! Whether a projection has applied the events of a write that its checkpoint has not passed yet:
//! `areSubscribedReceiptEventsApplied`. Only for a projection that is applied inside the request
//! that writes its events, which [`Selection::is_inline`] says.

use crate::handled::Selection;
use chase_sets_event_store::{DbError, Param, Pool, Type, column};
use std::fmt::Write;

/// The one statement, without what a subscription says of streams.
const BEFORE: &str = "\
WITH receipt_events AS MATERIALIZED (
  SELECT event_id, stream_id, stream_context_name, event_type
  FROM event_store_events
  WHERE event_id = ANY($2::text[])
),
subscribed_events AS MATERIALIZED (
  SELECT event_id, stream_id
  FROM receipt_events
  WHERE event_type = ANY($3::text[])";
const AFTER: &str = "
)
SELECT
  NOT EXISTS (
    SELECT 1
    FROM unnest($2::text[]) AS receipt_id(event_id)
    LEFT JOIN receipt_events AS stored_event
      ON stored_event.event_id = receipt_id.event_id
    WHERE stored_event.event_id IS NULL
  )
  AND NOT EXISTS (
    SELECT 1
    FROM subscribed_events AS event
    LEFT JOIN event_subscription_applications AS application
      ON application.projection_key = $1
     AND application.event_id = event.event_id
    LEFT JOIN event_projection_blocked_streams AS blocked_stream
      ON blocked_stream.projection_key = $1
     AND blocked_stream.stream_id = event.stream_id
     AND blocked_stream.state IN ('blocked', 'retrying')
    LEFT JOIN event_projection_poison_events AS poison_event
      ON poison_event.projection_key = $1
     AND poison_event.event_id = event.event_id
     AND poison_event.state IN ('blocked', 'retrying')
    WHERE application.status IS DISTINCT FROM 'applied'
       OR blocked_stream.projection_key IS NOT NULL
       OR poison_event.projection_key IS NOT NULL
  ) AS fresh";

/// True only when every one of `events` is stored and each that the subscription selects is applied.
/// A write that names no events proves nothing.
pub(crate) async fn are_applied(
    db: &Pool,
    checkpoint: &str,
    events: &[String],
    selection: &Selection,
) -> Result<bool, DbError> {
    if events.is_empty() {
        return Ok(false);
    }
    let types = selection.types();
    let (sql, streams) = statement(&selection.prefixes());
    let mut params: Vec<Param<'_>> = vec![
        (&checkpoint, Type::TEXT),
        (&events, Type::TEXT_ARRAY),
        (&types, Type::TEXT_ARRAY),
    ];
    params.extend(streams.iter().map(|text| (text as _, Type::TEXT)));
    let rows = db.session().await?.query(&sql, &params).await?;
    rows.first().map_or(Ok(false), |row| column(row, 0))
}

/// The statement for these streams, or for every stream, and the texts it takes after the third.
fn statement(prefixes: &[&str]) -> (String, Vec<String>) {
    let mut texts = Vec::new();
    let mut bound = |text: String| {
        texts.push(text);
        texts.len() + 3
    };
    let streams: Vec<String> = prefixes
        .iter()
        .map(|prefix| {
            let mut said = String::from("(");
            // `normalizedStreamPrefixContextName`
            if let Some((context, _)) = prefix.split_once('.').filter(|(name, _)| !name.is_empty())
            {
                let at = bound(context.to_owned());
                let _ = write!(said, "stream_context_name = ${at} AND ");
            }
            let at = bound(escaped(prefix));
            let _ = write!(said, "stream_id LIKE ${at} || '%' ESCAPE '\\')");
            said
        })
        .collect();
    let mut sql = BEFORE.to_owned();
    if !streams.is_empty() {
        let _ = write!(sql, "\n    AND ({})", streams.join(" OR "));
    }
    sql.push_str(AFTER);
    (sql, texts)
}

/// `escapeLikePattern`
fn escaped(prefix: &str) -> String {
    let mut text = String::with_capacity(prefix.len());
    for c in prefix.chars() {
        if matches!(c, '\\' | '%' | '_') {
            text.push('\\');
        }
        text.push(c);
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    const TYPESCRIPT: &str = include_str!("../../subscription-store.ts");

    fn words(text: &str) -> String {
        text.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    #[test]
    fn the_statement_is_the_typescript_s() {
        let source = TYPESCRIPT.replace('\r', "");
        let (_, rest) = source
            .split_once("export async function areSubscribedReceiptEventsApplied(")
            .unwrap();
        let (_, rest) = rest.split_once('`').unwrap();
        // The predicates are joined inside the template, by a text of its own.
        let (before, rest) = rest
            .split_once("${subscriptionPredicates.join(\"\\n         AND \")}")
            .unwrap();
        let (after, _) = rest.split_once('`').unwrap();
        let said = |streams: &str| {
            words(&format!(
                "{before} event_type = ANY($3::text[]){streams} {after}"
            ))
        };
        assert_eq!(words(&statement(&[]).0), said(""));
        let (sql, texts) = statement(&["checkout.", "plain", ".odd"]);
        assert_eq!(
            words(&sql),
            said(
                " AND ((stream_context_name = $4 AND stream_id LIKE $5 || '%' ESCAPE '\\') \
                 OR (stream_id LIKE $6 || '%' ESCAPE '\\') OR (stream_id LIKE $7 || '%' ESCAPE '\\'))"
            )
        );
        assert_eq!(texts, ["checkout", "checkout.", "plain", ".odd"]);
    }

    #[test]
    fn a_prefix_is_no_pattern() {
        assert_eq!(escaped(r"a_b%c\d"), r"a\_b\%c\\d");
    }
}
