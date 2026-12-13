#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};
use std::fmt::Write;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationScopeQuery {
    pub provider: Option<String>,
    pub source: Option<String>,
    pub language: Option<String>,
    pub product_line_id: Option<String>,
    pub series_id: Option<String>,
    pub expansion_id: Option<String>,
    pub set_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ScopeListRead<'a> {
    pub sql: String,
    pub values: Vec<&'a str>,
}

const SELECT: &str = r#"SELECT
       provider_key,
       language_code,
       expansion_id,
       expansion_name,
       series_id,
       series_name,
       product_line_id,
       product_line_name,
       total_observations,
       observed_observations,
       changed_observations,
       promoted_observations,
       rejected_observations,
       to_char(first_observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS first_observed_at,
       to_char(latest_observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS latest_observed_at,
       to_char(latest_source_updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS latest_source_updated_at
     FROM catalog_source_observation_integration_scope_summaries"#;

/// Plan the fixed summary read for an already admitted Catalog viewer.
pub fn scope_list_read(query: &IntegrationScopeQuery) -> ScopeListRead<'_> {
    let mut sql = SELECT.to_owned();
    let mut values = Vec::new();
    for (column, value) in [
        (
            "provider_key",
            query.provider.as_deref().or(query.source.as_deref()),
        ),
        ("language_code", query.language.as_deref()),
        ("product_line_id", query.product_line_id.as_deref()),
        ("series_id", query.series_id.as_deref()),
        (
            "expansion_id",
            query.expansion_id.as_deref().or(query.set_id.as_deref()),
        ),
    ] {
        if let Some(value) = value.map(trim_query).filter(|value| !value.is_empty()) {
            sql.push_str(if values.is_empty() {
                " WHERE "
            } else {
                " AND "
            });
            values.push(value);
            write!(sql, "{column} = ${}", values.len()).expect("String writes cannot fail");
        }
    }
    sql.push_str(" ORDER BY latest_observed_at DESC, provider_key ASC, language_code ASC");
    ScopeListRead { sql, values }
}

// Match ECMAScript String.trim(): FEFF is whitespace, but 0085 is not.
fn trim_query(value: &str) -> &str {
    value.trim_matches(|c| {
        matches!(
            c,
            '\u{0009}'..='\u{000d}'
                | ' '
                | '\u{00a0}'
                | '\u{1680}'
                | '\u{2000}'..='\u{200a}'
                | '\u{2028}'..='\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
        )
    })
}

#[derive(Debug, Deserialize, Serialize)]
pub struct IntegrationScopeRow {
    pub provider_key: String,
    pub language_code: String,
    pub expansion_id: String,
    pub expansion_name: String,
    pub series_id: String,
    pub series_name: String,
    pub product_line_id: String,
    pub product_line_name: String,
    pub total_observations: i32,
    pub observed_observations: i32,
    pub changed_observations: i32,
    pub promoted_observations: i32,
    pub rejected_observations: i32,
    pub first_observed_at: String,
    pub latest_observed_at: String,
    pub latest_source_updated_at: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct IntegrationScopePage {
    pub items: Vec<IntegrationScopeRow>,
    pub total: usize,
    pub count: usize,
}

impl From<Vec<IntegrationScopeRow>> for IntegrationScopePage {
    fn from(items: Vec<IntegrationScopeRow>) -> Self {
        let count = items.len();
        Self {
            items,
            count,
            total: count,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_primary_values_suppress_aliases() {
        let query = IntegrationScopeQuery {
            provider: Some(" ".into()),
            source: Some("ignored".into()),
            expansion_id: Some("".into()),
            set_id: Some("ignored".into()),
            ..Default::default()
        };
        let read = scope_list_read(&query);
        assert!(!read.sql.contains(" WHERE "));
        assert!(read.values.is_empty());
    }

    #[test]
    fn filters_use_fixed_predicate_order_and_keep_literal_case() {
        let query = IntegrationScopeQuery {
            source: Some("\u{feff}TcGdEx\u{feff}".into()),
            language: Some("\u{0085}en".into()),
            product_line_id: Some(" game ".into()),
            series_id: Some(" series ".into()),
            set_id: Some(" Set ".into()),
            ..Default::default()
        };
        let read = scope_list_read(&query);
        assert_eq!(
            read.values,
            ["TcGdEx", "\u{0085}en", "game", "series", "Set"]
        );
        assert!(read.sql.ends_with("WHERE provider_key = $1 AND language_code = $2 AND product_line_id = $3 AND series_id = $4 AND expansion_id = $5 ORDER BY latest_observed_at DESC, provider_key ASC, language_code ASC"));
    }
}
