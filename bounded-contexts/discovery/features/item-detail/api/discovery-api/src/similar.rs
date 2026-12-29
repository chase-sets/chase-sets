//! The items like one, by what the search index holds of them.

use crate::told;
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind, unread},
};
use chase_sets_discovery_similar_items::{ReadError, Request, Select, SimilarRead, read};
use chase_sets_event_store::Pool;
use discovery_seller_overlay::{collation::EnglishOfferCollation, projection::OfferCollation};
use http::{HeaderValue, header::CACHE_CONTROL};
use serde_json::Value;
use std::sync::OnceLock;

pub const EMBEDDINGS: &str = "DISCOVERY_SEARCH_EMBEDDINGS";

/// Whether items may be compared by their meaning, or only by their category. The TypeScript API
/// needs a provider's key for the first. This host has none, so it has to be told.
pub fn by_meaning(setting: Option<&str>) -> bool {
    setting.is_some_and(|value| value.trim().eq_ignore_ascii_case("enabled"))
}

/// The view the statements name. No environment has it, so each brings along what it stands for.
const RELATION: &str = include_str!("similar_items_relation.sql");

fn over_the_table(statement: &str) -> String {
    let named = statement.replace(
        "public.discovery_similar_items_",
        "discovery_similar_items_",
    );
    format!("{RELATION}{named}")
}

struct Reads<'a> {
    db: &'a Pool,
    /// Why the answer cannot be told.
    failed: OnceLock<Failed>,
}

impl Reads<'_> {
    async fn found(&self, select: Select<'_>) -> Result<Vec<Value>, Failed> {
        let sql = over_the_table(select.sql());
        let (texts, slugs, names, most) = match select {
            Select::Source(reference) => (vec![reference], &[][..], &[][..], None),
            Select::Semantic {
                embedding,
                id,
                slugs,
                names,
                candidates,
            } => (vec![embedding, id], slugs, names, Some(candidates)),
            Select::Category {
                id,
                slugs,
                names,
                limit,
            } => (vec![id], slugs, names, Some(limit)),
        };
        let slugs: Vec<&str> = slugs.iter().map(String::as_str).collect();
        let names: Vec<&str> = names.iter().map(String::as_str).collect();
        let mut binds: Vec<Bind<'_>> = texts.into_iter().map(Bind::Text).collect();
        if let Some(most) = most {
            binds.extend([Bind::Texts(&slugs), Bind::Texts(&names), Bind::Whole(most)]);
        }
        let found = rows::all(self.db, &sql, &binds).await?;
        Ok(found.into_iter().map(Value::Object).collect())
    }
}

impl SimilarRead for Reads<'_> {
    /// Items that cannot be compared by their meaning are still compared by their category. Any
    /// other failure is one of the answer.
    async fn rows(&self, select: Select<'_>) -> Result<Vec<Value>, ReadError> {
        let is_by_meaning = matches!(select, Select::Semantic { .. });
        self.found(select).await.map_err(|failed| {
            if is_by_meaning {
                return ReadError::Query;
            }
            self.failed.get_or_init(|| failed);
            ReadError::Invalid
        })
    }
}

/// What was found is anyone's, and may be kept for a while.
pub async fn items(
    db: &Pool,
    collation: &EnglishOfferCollation,
    semantic: bool,
    reference: &str,
    limit: Option<&str>,
) -> Result<Answer, Failed> {
    let reads = Reads {
        db,
        failed: OnceLock::new(),
    };
    let request = Request {
        reference: reference.to_owned(),
        limit: limit.map(str::to_owned),
        semantic,
    };
    let compare = |left: &str, right: &str| collation.compare_text(left, right);
    let reply = read(&reads, &request, compare).await;
    reply_of(reply.map_err(|_| reads.failed.into_inner().unwrap_or_else(unread))?)
}

fn reply_of(mut reply: Value) -> Result<Answer, Failed> {
    let status = reply["status"].as_u64().and_then(|it| it.try_into().ok());
    let mut answer = told(status.ok_or_else(unread)?, reply["body"].take())?;
    if let Some(kept) = reply["headers"][CACHE_CONTROL.as_str()].as_str() {
        let kept = HeaderValue::from_str(kept).map_err(|_| unread())?;
        answer.headers.push((CACHE_CONTROL, kept));
    }
    Ok(answer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_discovery_search_paging::lexical::card_variant_column;
    use serde_json::json;

    #[test]
    fn items_are_compared_by_meaning_only_where_that_is_turned_on() {
        for on in ["enabled", " Enabled "] {
            assert!(by_meaning(Some(on)), "{on}");
        }
        assert!(!by_meaning(None));
        for off in ["", "disabled", " OFF ", "False", "0", "kill", "1", "enable"] {
            assert!(!by_meaning(Some(off)), "{off}");
        }
    }

    /// The statements read what the view would show, from the table behind it.
    #[test]
    fn the_statements_read_what_the_reader_view_shows() {
        const VIEW: &str =
            include_str!("../../../../search/read-model/similar-items-reader-views.ts");
        let view = VIEW.replace('\r', "");
        let (_, view) = view
            .split_once("discovery_similar_items_reader\nWITH (")
            .unwrap();
        let (body, _) = view.split_once("`;").unwrap();
        let (_, body) = body.split_once(") AS\n").unwrap();
        let printing = card_variant_column("");
        let (_, printing) = printing.split_once("(SELECT ").unwrap();
        let (printing, _) = printing.split_once(" FROM ").unwrap();
        let printing = printing.replace("printed.", "discovery_search_items.");
        let body = body.replace(
            "${cardVariantValueSql(\"discovery_search_items\")}",
            &printing,
        );
        let shown =
            format!("WITH discovery_similar_items_reader AS NOT MATERIALIZED (\n{body}\n)\n");
        assert_eq!(RELATION.replace('\r', ""), shown);

        let sql = over_the_table(Select::Source("a").sql());
        assert!(!sql.contains("public.discovery_similar_items_reader"));
    }

    #[test]
    fn only_what_was_found_may_be_kept() {
        let kept = "public, max-age=60";
        let body = json!({"items": [], "count": 0, "mode": "none"});
        let found = json!({"status": 200, "headers": {"cache-control": kept}, "body": body});
        let answer = reply_of(found).unwrap();
        assert_eq!(
            answer.headers,
            [(CACHE_CONTROL, HeaderValue::from_static(kept))]
        );
        assert_eq!(answer.body, body);
        let missing = json!({"status": 404, "headers": {}, "body": {}});
        assert!(reply_of(missing).unwrap().headers.is_empty());
    }
}
