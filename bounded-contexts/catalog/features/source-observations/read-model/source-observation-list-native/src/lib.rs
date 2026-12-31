pub mod detail;
pub mod evidence;
pub mod impact;
#[cfg(test)]
mod incumbent_tests;
pub mod merge_candidates;
pub mod product_contents;
pub mod promotion;

const LIST_COLUMNS: &str = r#"observation_id,
       sync_run_id,
       provider_key,
       external_key,
       source_url,
       language_code,
       source_record_hash,
       to_char(source_updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS source_updated_at,
       to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS observed_at,
       source_profile_key,
       source_profile_version,
       source_mapping_fingerprint,
       normalized,
       status,
       status_reason,
       promoted_catalog_item_id,
       promoted_reference_record_id,
       to_char(promoted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS promoted_at,
       promotion_profile_key,
       promotion_profile_version,
       promotion_plan_fingerprint,
       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at"#;

const PRODUCT_LINE: &str = "coalesce(source_payload->>'productLineId', source_payload->'detail'->>'productLineId', normalized->>'productLineId', normalized->'mergeIdentity'->>'productLineId')";
const ELIGIBLE: &[&str] = &["observed", "changed"];
const MAX_SAFE_INTEGER: i64 = (1_i64 << 53) - 1;

/// Decoded first-value query parameters after the HTTP adapter's Number coercion.
/// No actor, database authority, or application routing is carried in this read.
#[derive(Debug, Default)]
pub struct ListInput<'a> {
    pub provider: Option<&'a str>,
    pub source: Option<&'a str>,
    pub language: Option<&'a str>,
    pub product_line_id: Option<&'a str>,
    pub series_id: Option<&'a str>,
    pub expansion_id: Option<&'a str>,
    pub set_id: Option<&'a str>,
    pub status: Option<&'a str>,
    pub search: Option<&'a str>,
    pub limit: Option<f64>,
    pub offset: Option<f64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Parameter<'a> {
    Text(&'a str),
    TextArray(&'static [&'static str]),
    Integer(i64),
}

#[derive(Debug, Eq, PartialEq)]
pub struct Select<'a> {
    pub sql: String,
    pub parameters: Vec<Parameter<'a>>,
}

#[derive(Debug, Eq, PartialEq)]
pub struct ListPlan<'a> {
    pub count: Select<'a>,
    pub page: Select<'a>,
}

fn query_text(value: Option<&str>) -> Option<&str> {
    // String.prototype.trim excludes NEL, and includes BOM.
    value
        .map(|value| {
            value.trim_matches(|c| {
                matches!(
                    c,
                    '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}'
                        | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}'
                        | '\u{205f}' | '\u{3000}' | '\u{feff}'
                )
            })
        })
        .filter(|value| !value.is_empty())
}

fn pagination(value: Option<f64>, default: i64, min: i64, max: i64) -> i64 {
    // The mounted incumbent discards Number(query) || undefined before clamping.
    match value {
        Some(value) if value.is_finite() && value != 0.0 => {
            value.trunc().clamp(min as f64, max as f64) as i64
        }
        _ => default,
    }
}

/// The conditions of a list, and what they are bound to. `statuses` stand for the one asked for.
fn filter<'a>(
    input: &ListInput<'a>,
    statuses: Option<&'static [&'static str]>,
) -> (String, Vec<Parameter<'a>>) {
    let provider = query_text(input.provider).or_else(|| query_text(input.source));
    let expansion = query_text(input.expansion_id).or_else(|| query_text(input.set_id));
    let mut terms = Vec::new();
    let mut bindings = Vec::new();
    for (column, value) in [
        ("provider_key", provider),
        ("language_code", query_text(input.language)),
        (PRODUCT_LINE, query_text(input.product_line_id)),
        ("normalized->>'seriesId'", query_text(input.series_id)),
    ] {
        if let Some(value) = value {
            bindings.push(Parameter::Text(value));
            terms.push(format!("{column} = ${}", bindings.len()));
        }
    }
    if let Some(value) = expansion {
        bindings.push(Parameter::Text(value));
        let coordinate = bindings.len();
        let term = if provider == Some("tcgdex") {
            ["setId", "expansionId", "setName", "expansionName"]
                .map(|key| format!("LOWER(normalized->>'{key}') = LOWER(${coordinate})"))
                .join(" OR ")
        } else {
            ["setId", "expansionId", "setName"]
                .map(|key| format!("(normalized->>'{key}') = ${coordinate}"))
                .join(" OR ")
        };
        terms.push(format!("({term})"));
    }
    let status = query_text(input.status);
    let eligible = (status == Some("eligible")).then_some(ELIGIBLE);
    match (statuses.or(eligible), status) {
        (Some(statuses), _) => {
            bindings.push(Parameter::TextArray(statuses));
            terms.push(format!("status = ANY(${}::text[])", bindings.len()));
        }
        (None, Some(status)) => {
            bindings.push(Parameter::Text(status));
            terms.push(format!("status = ${}", bindings.len()));
        }
        (None, None) => {}
    }
    if let Some(search) = query_text(input.search) {
        bindings.push(Parameter::Text(search));
        terms.push(format!(
            "to_tsvector('simple', coalesce(normalized->>'name', '') || ' ' || coalesce(normalized->>'expansionName', normalized->>'setName', '') || ' ' || external_key) @@ plainto_tsquery('simple', ${})",
            bindings.len()
        ));
    }
    let filter = if terms.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", terms.join(" AND "))
    };
    (filter, bindings)
}

/// `reviewableStatusesForScope`
fn reviewed(input: &ListInput<'_>) -> Option<&'static [&'static str]> {
    match query_text(input.status) {
        None | Some("eligible") => Some(ELIGIBLE),
        Some("observed") => Some(&["observed"]),
        Some("changed") => Some(&["changed"]),
        Some("promoted") => Some(&["promoted"]),
        Some(_) => None,
    }
}

/// `listSourceObservationIdsForPromotion`: what is left to review of those a filter finds, the last
/// observed first. None for a status that nothing to review has.
pub fn reviewable(input: ListInput<'_>) -> Option<Select<'_>> {
    let (filter, parameters) = filter(&input, Some(reviewed(&input)?));
    let sql = format!(
        "SELECT observation_id FROM catalog_source_observations {filter} ORDER BY observed_at DESC"
    );
    Some(Select { sql, parameters })
}

pub fn plan(input: ListInput<'_>) -> ListPlan<'_> {
    let (filter, mut bindings) = filter(&input, None);
    let count = Select {
        sql: format!("SELECT COUNT(*) as count FROM catalog_source_observations {filter}"),
        parameters: bindings.clone(),
    };
    let limit_index = bindings.len() + 1;
    let offset_index = bindings.len() + 2;
    let sql = format!(
        "SELECT {LIST_COLUMNS}\n                   FROM catalog_source_observations\n                   {filter}\n                   ORDER BY observed_at DESC, observation_id ASC\n                   LIMIT ${limit_index} OFFSET ${offset_index}"
    );
    bindings.push(Parameter::Integer(pagination(input.limit, 50, 1, 500)));
    bindings.push(Parameter::Integer(pagination(input.offset, 0, 0, 10_000)));
    ListPlan {
        count,
        page: Select {
            sql,
            parameters: bindings,
        },
    }
}

#[derive(Debug, Eq, PartialEq)]
pub struct ListResponse<T> {
    pub items: Vec<T>,
    pub total: i64,
    pub count: usize,
}

#[derive(Debug, Eq, PartialEq)]
pub enum InvalidCount {
    Missing,
    OutOfRange,
}

/// The page and count are independent reads in the incumbent. Keep total
/// separate from page length, including when a concurrent change separates them.
pub fn assemble<T>(total: Option<i64>, items: Vec<T>) -> Result<ListResponse<T>, InvalidCount> {
    let total = total.ok_or(InvalidCount::Missing)?;
    if !(0..=MAX_SAFE_INTEGER).contains(&total) {
        return Err(InvalidCount::OutOfRange);
    }
    Ok(ListResponse {
        count: items.len(),
        items,
        total,
    })
}
