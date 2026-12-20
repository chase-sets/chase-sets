//! Catalog-owned read of the projected merge candidates. This accepts the
//! host's resolved permissions and first decoded query values, not an
//! HTTP header, a connection, or arbitrary SQL.

use std::borrow::Cow;

use super::{InvalidCount, MAX_SAFE_INTEGER, assemble, query_text};

const PRODUCT_LINE_ID: &str = "coalesce(so.source_payload->>'productLineId', so.source_payload->'detail'->>'productLineId', so.normalized->>'productLineId', so.normalized->'mergeIdentity'->>'productLineId')";
const PRODUCT_LINE_NAME: &str = "coalesce(so.source_payload->>'productLineName', so.source_payload->'detail'->>'productLineName', so.normalized->>'productLineName', so.normalized->'mergeIdentity'->>'productLineName')";

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Bind<'q> {
    Text(Cow<'q, str>),
    Integer(i64),
}

#[derive(Debug, Eq, PartialEq)]
pub struct Select<'q> {
    pub sql: String,
    pub parameters: Vec<Bind<'q>>,
}

#[derive(Debug, Eq, PartialEq)]
pub struct Plan<'q> {
    pub count: Select<'q>,
    pub page: Select<'q>,
}

#[derive(Debug, Eq, PartialEq)]
pub enum Refusal {
    AuthenticationRequired,
    Forbidden,
}

pub fn plan<'q>(
    permissions: Option<&[&str]>,
    query: impl Fn(&str) -> Option<&'q str>,
) -> Result<Plan<'q>, Refusal> {
    let permissions = permissions.ok_or(Refusal::AuthenticationRequired)?;
    if !permissions.contains(&"catalog.view") {
        return Err(Refusal::Forbidden);
    }
    let mut parameters = Vec::new();
    let mut clauses = Vec::new();
    let status = query("status").filter(|status| {
        matches!(
            *status,
            "ready" | "has-conflicts" | "stale" | "deferred" | "rejected" | "promoted"
        )
    });
    for (value, column, operation) in [
        (status, "c.status", "="),
        (query_text(query("syncRunId")), "c.sync_run_ids_json", "?"),
        (
            query_text(query("identityFingerprint")),
            "c.identity_fingerprint",
            "=",
        ),
        (query_text(query("scopeRecordId")), "c.scope_record_id", "="),
        (
            query_text(query("matchedCatalogItemId")),
            "c.matched_catalog_item_id",
            "=",
        ),
    ] {
        if let Some(value) = value {
            parameters.push(Bind::Text(Cow::Borrowed(value)));
            clauses.push(format!("{column} {operation} ${}", parameters.len()));
        }
    }
    if let Some(search) = query_text(query("search")) {
        let mut pattern = String::from("%");
        for ch in search.chars() {
            if matches!(ch, '\\' | '%' | '_') {
                pattern.push('\\');
            }
            pattern.push(ch);
        }
        pattern.push('%');
        parameters.push(Bind::Text(Cow::Owned(pattern)));
        let index = parameters.len();
        let columns = [
            "c.candidate_id",
            "c.identity_fingerprint",
            "c.scope_record_id",
            "(c.proposed_catalog_item_facts_json->>'name')",
            "coalesce(c.proposed_catalog_item_facts_json->>'setName', c.proposed_catalog_item_facts_json->>'expansionName')",
            "(c.identity_json->>'collectorNumber')",
            "c.matched_catalog_item_id",
        ];
        let predicates = columns.map(|column| format!(r"{column} ILIKE ${index} ESCAPE '\'"));
        clauses.push(format!("({})", predicates.join(" OR ")));
    }
    let mut scope = Vec::new();
    for (key, column) in [
        ("provider", "so.provider_key"),
        ("language", "so.language_code"),
        ("productLineId", PRODUCT_LINE_ID),
        ("productLineName", PRODUCT_LINE_NAME),
    ] {
        if let Some(value) = query_text(query(key)) {
            parameters.push(Bind::Text(Cow::Borrowed(value)));
            scope.push(format!("{column} = ${}", parameters.len()));
        }
    }
    if let Some(expansion) = query_text(query("expansionId")).or_else(|| query_text(query("setId")))
    {
        parameters.push(Bind::Text(Cow::Borrowed(expansion)));
        let index = parameters.len();
        let names = ["setId", "expansionId", "setName", "expansionName"];
        let predicates = names.map(|name| format!("(so.normalized->>'{name}') = ${index}"));
        scope.push(format!("({})", predicates.join(" OR ")));
    }
    if !scope.is_empty() {
        let predicate = scope.join(" AND ");
        clauses.push(format!(
            "EXISTS (
    SELECT 1
    FROM catalog_merge_candidate_observations scoped_mco
    JOIN catalog_source_observations so ON so.observation_id = scoped_mco.observation_id
    WHERE scoped_mco.candidate_id = c.candidate_id
      AND {predicate}
  )"
        ));
    }
    let filter = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    let count = Select {
        sql: format!("SELECT COUNT(*) as count FROM catalog_merge_candidates c {filter}"),
        parameters: parameters.clone(),
    };
    let limit_index = parameters.len() + 1;
    let offset_index = limit_index + 1;
    let sql = format!(
        r#"SELECT c.candidate_id,
                          c.scope_record_id,
                          c.identity_fingerprint,
                          c.sync_run_ids_json,
                          c.status,
                          c.status_reason,
                          c.identity_json || jsonb_build_object(
                            'printedProductName', coalesce(c.proposed_catalog_item_facts_json->>'name', ''),
                            'setName', coalesce(c.proposed_catalog_item_facts_json->>'setName', c.proposed_catalog_item_facts_json->>'expansionName'),
                            'productLineName', coalesce(c.proposed_catalog_item_facts_json->>'productLineName', '')
                          ) AS identity_json,
                          c.matched_catalog_item_id,
                          c.matched_product_ids_json,
                          c.proposed_catalog_item_facts_json,
                          c.proposed_external_catalog_item_references_json,
                          c.proposed_external_product_references_json,
                          c.conflicts_json,
                          c.warnings_json,
                          c.field_provenance_json,
                          c.promotion_intent,
                          to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
                          to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at,
                          to_char(c.stale_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS stale_at,
                          c.last_stream_version::integer AS last_stream_version,
                          c.applied_catalog_item_id,
                          c.applied_mode,
                          c.application_approval_version::integer AS application_approval_version,
                          c.application_plan_fingerprint,
                          COALESCE(m.observation_count, 0)::integer AS observation_count,
                          COALESCE(m.membership_json, '[]'::jsonb) AS membership_json
                   FROM catalog_merge_candidates c
                   LEFT JOIN LATERAL (
                     SELECT COUNT(*)::integer AS observation_count,
                            jsonb_agg(
                              jsonb_build_object(
                                'observationId', observation_id,
                                'syncRunId', sync_run_id,
                                'providerKey', provider_key,
                                'externalKey', external_key,
                                'sourceRecordHash', source_record_hash,
                                'sourceProfileKey', source_profile_key,
                                'sourceProfileVersion', source_profile_version,
                                'sourceMappingFingerprint', source_mapping_fingerprint,
                                'observedAt', observed_at,
                                'addedAt', added_at
                              )
                              ORDER BY observation_id ASC
                            ) AS membership_json
                     FROM catalog_merge_candidate_observations
                     WHERE candidate_id = c.candidate_id
                   ) m ON true
                   {filter}
                   ORDER BY c.updated_at DESC, c.candidate_id ASC
                   LIMIT ${limit_index} OFFSET ${offset_index}"#
    );
    parameters.push(Bind::Integer(
        decimal_prefix(query("limit"))
            .filter(|limit| *limit > 0)
            .map_or(50, |limit| limit.min(500)),
    ));
    parameters.push(Bind::Integer(
        decimal_prefix(query("offset"))
            .unwrap_or(0)
            .clamp(0, 10_000),
    ));
    Ok(Plan {
        count,
        page: Select { sql, parameters },
    })
}

fn decimal_prefix(value: Option<&str>) -> Option<i64> {
    // The route uses parseInt(value, 10), not Number(value) as the separate
    // observation list does. Only exact safe integer results are admitted.
    let mut bytes = query_text(value)?.bytes().peekable();
    let negative = bytes.peek() == Some(&b'-');
    if matches!(bytes.peek(), Some(b'+' | b'-')) {
        bytes.next();
    }
    let mut magnitude = 0_i64;
    let mut found = false;
    for digit in bytes.take_while(u8::is_ascii_digit) {
        found = true;
        magnitude = magnitude * 10 + i64::from(digit - b'0');
        if magnitude > MAX_SAFE_INTEGER {
            return None;
        }
    }
    found.then_some(if negative { -magnitude } else { magnitude })
}

#[derive(Debug, Eq, PartialEq)]
pub struct Page<T> {
    pub items: Vec<T>,
    pub total: i64,
}

/// Merge Candidate list has only items and total, unlike Observation list.
pub fn reply<T>(total: Option<i64>, items: Vec<T>) -> Result<Page<T>, InvalidCount> {
    let response = assemble(total, items)?;
    Ok(Page {
        items: response.items,
        total: response.total,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_missing_and_out_of_range_counts_without_collapsing_the_page_total() {
        assert_eq!(reply::<()>(None, vec![]), Err(InvalidCount::Missing));
        assert_eq!(reply::<()>(Some(-1), vec![]), Err(InvalidCount::OutOfRange));
        assert_eq!(
            reply::<()>(Some(MAX_SAFE_INTEGER + 1), vec![]),
            Err(InvalidCount::OutOfRange)
        );
        assert_eq!(
            reply(Some(5), vec!["item"]),
            Ok(Page {
                items: vec!["item"],
                total: 5
            })
        );
    }
}
