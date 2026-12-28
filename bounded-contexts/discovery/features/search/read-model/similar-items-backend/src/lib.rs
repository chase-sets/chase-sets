//! Discovery's anonymous similar-items read. The caller supplies the feature setting and collation.
use serde::Deserialize;
use serde_json::{Value, json};
use std::cmp::Ordering;

#[cfg(feature = "native-postgres")]
pub mod postgres;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub reference: String,
    pub limit: Option<String>,
    pub semantic: bool,
}

pub enum Select<'a> {
    Source(&'a str),
    Semantic {
        embedding: &'a str,
        id: &'a str,
        slugs: &'a [String],
        names: &'a [String],
        candidates: i64,
    },
    Category {
        id: &'a str,
        slugs: &'a [String],
        names: &'a [String],
        limit: i64,
    },
}
impl Select<'_> {
    pub fn sql(&self) -> &'static str {
        match self {
            Self::Source(_) => include_str!("sql/source.sql"),
            Self::Semantic { .. } => include_str!("sql/semantic.sql"),
            Self::Category { .. } => include_str!("sql/category.sql"),
        }
    }
    pub fn params(&self) -> Value {
        match self {
            Self::Source(key) => json!([key]),
            Self::Semantic {
                embedding,
                id,
                slugs,
                names,
                candidates,
            } => json!([embedding, id, slugs, names, candidates]),
            Self::Category {
                id,
                slugs,
                names,
                limit,
            } => json!([id, slugs, names, limit]),
        }
    }
}

// SQL failures follow Hono's fallback contract. Protocol/decoding errors never earn an empty result.
#[derive(Debug, PartialEq)]
pub enum ReadError {
    Query,
    Invalid,
}
pub trait SimilarRead: Sync {
    fn rows(
        &self,
        select: Select<'_>,
    ) -> impl Future<Output = Result<Vec<Value>, ReadError>> + Send;
}

fn js_space(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}
fn limit(raw: Option<&str>) -> usize {
    let text = raw.unwrap_or("").trim_start_matches(js_space);
    let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
    let end = unsigned.bytes().take_while(u8::is_ascii_digit).count();
    // parseInt(..., 10) can overflow to Infinity, in which case the route defaults to 8.
    let Ok(n) = unsigned[..end].parse::<f64>() else {
        return 8;
    };
    if !n.is_finite() {
        return 8;
    }
    if text.starts_with('-') {
        1
    } else {
        n.clamp(1.0, 8.0) as usize
    }
}
fn strings(v: &Value) -> Vec<String> {
    let mut out = Vec::new();
    for s in v.as_array().into_iter().flatten().filter_map(Value::as_str) {
        if !s.trim_matches(js_space).is_empty() && !out.iter().any(|old| old == s) {
            out.push(s.to_owned())
        }
    }
    out
}
fn field<'a>(v: &'a Value, k: &str) -> Result<&'a str, ReadError> {
    v[k].as_str().ok_or(ReadError::Invalid)
}
fn item(v: &Value) -> Result<Value, ReadError> {
    Ok(json!({
        "catalog_item_id":field(v,"catalog_item_id")?, "slug":field(v,"slug")?, "title":field(v,"title")?,
        "subtitle": v["subtitle"], "card_variant": v["card_variant"], "image_urls":strings(&v["image_urls"]),
        "product_asset_sets": if v["product_asset_sets"].is_array() { v["product_asset_sets"].clone() } else { json!([]) },
        "image_fallback": if v["image_fallback"].is_object() || v["image_fallback"].is_array() { &v["image_fallback"] } else { &Value::Null }
    }))
}
fn ok(items: Vec<Value>, mode: &str) -> Value {
    json!({"status":200, "headers":{"cache-control":"public, max-age=60, stale-while-revalidate=300","content-type":"application/json"},
        "body":{"items":items, "count":items.len(), "mode":mode}})
}
fn fallback_on_query(result: Result<Vec<Value>, ReadError>) -> Result<Vec<Value>, ReadError> {
    match result {
        Err(ReadError::Query) => Ok(vec![]),
        other => other,
    }
}
pub async fn read(
    read: &impl SimilarRead,
    req: &Request,
    compare: impl Fn(&str, &str) -> Ordering,
) -> Result<Value, ReadError> {
    let cap = limit(req.limit.as_deref());
    let sources = fallback_on_query(read.rows(Select::Source(&req.reference)).await)?;
    let Some(source) = sources.first() else {
        return Ok(
            json!({"status":404,"headers":{"content-type":"application/json"},"body":{"error":{"code":"not_found","message":"Item not found."}}}),
        );
    };
    let id = field(source, "catalog_item_id")?;
    let names = strings(&source["category_names"]);
    let slugs = strings(&source["category_slugs"]);
    if let Some(embedding) = source["search_embedding"]
        .as_str()
        .filter(|s| req.semantic && !s.is_empty())
    {
        let rows = fallback_on_query(
            read.rows(Select::Semantic {
                embedding,
                id,
                slugs: &slugs,
                names: &names,
                candidates: (cap * 4).min(32) as i64,
            })
            .await,
        )?;
        if !rows.is_empty() {
            let mut scored = Vec::new();
            for row in &rows {
                let score = row["semantic_similarity"]
                    .as_f64()
                    .ok_or(ReadError::Invalid)?
                    + if row["same_category"].as_bool().ok_or(ReadError::Invalid)? {
                        0.03
                    } else {
                        0.0
                    };
                scored.push((
                    score,
                    field(row, "title")?,
                    field(row, "catalog_item_id")?,
                    item(row)?,
                ));
            }
            scored.sort_by(|a, b| {
                b.0.partial_cmp(&a.0)
                    .unwrap_or(Ordering::Equal)
                    .then_with(|| compare(a.1, b.1))
                    .then_with(|| compare(a.2, b.2))
            });
            return Ok(ok(
                scored.into_iter().take(cap).map(|x| x.3).collect(),
                "semantic",
            ));
        }
    }
    let rows = if slugs.is_empty() && names.is_empty() {
        vec![]
    } else {
        fallback_on_query(
            read.rows(Select::Category {
                id,
                slugs: &slugs,
                names: &names,
                limit: cap as i64,
            })
            .await,
        )?
    };
    Ok(ok(
        rows.iter().map(item).collect::<Result<_, _>>()?,
        if rows.is_empty() { "none" } else { "category" },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn decimal_prefix_and_js_whitespace() {
        for (s, n) in [
            ("2e8", 2),
            ("0x11", 1),
            ("  -23abc", 1),
            ("\u{feff}+03.9", 3),
            ("\u{85}1", 8),
            ("", 8),
            ("+", 8),
            ("22", 8),
        ] {
            assert_eq!(limit(Some(s)), n);
        }
        assert_eq!(limit(Some(&format!("-{}", "9".repeat(310)))), 8);
    }
    #[test]
    fn query_errors_alone_follow_hono_fallback() {
        struct Broken;
        impl SimilarRead for Broken {
            async fn rows(&self, select: Select<'_>) -> Result<Vec<Value>, ReadError> {
                match select {
                    Select::Source("invalid") => Err(ReadError::Invalid),
                    Select::Source("missing") => Err(ReadError::Query),
                    Select::Source(_) => Ok(vec![
                        json!({"catalog_item_id":"s","category_names":["A"],"search_embedding":"[1]"}),
                    ]),
                    Select::Semantic { .. } | Select::Category { .. } => Err(ReadError::Query),
                }
            }
        }
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let get = |s: &str| {
            rt.block_on(read(
                &Broken,
                &Request {
                    reference: s.into(),
                    limit: None,
                    semantic: true,
                },
                str::cmp,
            ))
        };
        assert_eq!(get("invalid"), Err(ReadError::Invalid));
        assert_eq!(get("missing").unwrap()["status"], 404);
        assert_eq!(
            get("s").unwrap()["body"],
            json!({"items":[],"count":0,"mode":"none"})
        );
    }
    #[test]
    fn image_strings_preserve_original_and_non_url_values() {
        assert_eq!(
            strings(&json!(["\u{feff}", 1, null, " a ", "a", " a ", "bad:url"])),
            [" a ", "a", "bad:url"]
        );
        let value=item(&json!({"catalog_item_id":"id","slug":"s","title":"t","image_fallback":[],"product_asset_sets":"x"})).unwrap();
        assert_eq!(value["image_fallback"], json!([]));
        assert_eq!(value["product_asset_sets"], json!([]));
    }
}
