//! The incumbent's `extensionDiagnostics` (admin-control-plane-overview.ts,
//! `extensionDiagnosticsFor`): value-free lines saying why an
//! operator-extension child failed. Every token is re-checked against the
//! closed vocabularies of sealed-products/response-shape.ts and
//! answer-contract.ts, since the stored result is not re-validated on read; a
//! token outside them drops its line.

use serde::de::Error as _;
use serde_json::Value;

const ORIGINS: [&str; 4] = [
    "recheck-refused",
    "extension-reported",
    "sealed-parts-abandoned",
    "deadline-expired",
];
const ENDPOINT_CODES: [&str; 9] = [
    "http-not-success",
    "non-json",
    "body-cap-exceeded",
    "timeout",
    "network-error",
    "invalid-response",
    "unavailable",
    "refused",
    "invalid-product-line-id",
];
const STAGES: [&str; 5] = [
    "search",
    "detail",
    "search-match",
    "detail-identity",
    "post",
];
const KINDS: [&str; 7] = [
    "missing", "null", "string", "number", "boolean", "array", "object",
];
const ISSUE_CODES: [&str; 11] = [
    "invalid_type",
    "too_big",
    "too_small",
    "invalid_format",
    "not_multiple_of",
    "unrecognized_keys",
    "invalid_union",
    "invalid_key",
    "invalid_element",
    "invalid_value",
    "custom",
];
const MAX_ISSUES: usize = 8;
const UNLISTED: &str = "unlisted";

const SUMMARY: &str = "results[].results[]";
const SUMMARY_KEYS: [&str; 16] = [
    "productId",
    "productName",
    "productLineId",
    "productLineName",
    "productTypeId",
    "setId",
    "setName",
    "setUrlName",
    "rarityName",
    "sealed",
    "productStatusId",
    "customAttributes",
    "customAttributes.number",
    "customAttributes.releaseDate",
    "customAttributes.cardType",
    "customAttributes.cardType[]",
];
const SEARCH_HEAD: [&str; 6] = [
    "$",
    "errors",
    "errors[]",
    "results",
    "results[]",
    "results[].results",
];
const SEARCH_AGGREGATION_PATHS: [&str; 7] = [
    "results[].aggregations",
    "results[].aggregations.productTypeName",
    "results[].aggregations.productTypeName[]",
    "results[].aggregations.productTypeName[].value",
    "results[].aggregations.productTypeName[].count",
    "results[].aggregations.productTypeName[].urlValue",
    "results[].aggregations.productTypeName[].isActive",
];
const SEARCH_TAIL: [&str; 2] = ["results[].totalResults", "results[].resultId"];
const DETAIL_PATHS: [&str; 33] = [
    "$",
    "productTypeName",
    "rarityName",
    "sealed",
    "productName",
    "setId",
    "setCode",
    "productId",
    "setName",
    "productLineId",
    "productStatusId",
    "productLineName",
    "customAttributes",
    "customAttributes.number",
    "customAttributes.releaseDate",
    "customAttributes.cardType",
    "customAttributes.cardType[]",
    "customAttributes.detailNote",
    "customAttributes.barcode",
    "customAttributes.gtin",
    "customAttributes.upc",
    "customAttributes.packCount",
    "barcode",
    "gtin",
    "upc",
    "formattedAttributes",
    "formattedAttributes.Artist",
    "skus",
    "skus[]",
    "skus[].sku",
    "skus[].condition",
    "skus[].variant",
    "skus[].language",
];
const IDENTITY_KEYS: [&str; 4] = ["productLineId", "productLineName", "setId", "setName"];
const POST_HEAD: [&str; 5] = [
    "$",
    "contractVersion",
    "observedAt",
    "products",
    "products[]",
];

/// `isSealedShapePath`: the fixed marker or one of the stage's listed paths.
fn listed(stage: &str, path: &str) -> bool {
    let keyed = |prefix: &str, keys: &[&str]| {
        path.strip_prefix(prefix)
            .and_then(|rest| rest.strip_prefix('.'))
            .is_some_and(|key| keys.contains(&key))
    };
    path == UNLISTED
        || match stage {
            "search" => {
                SEARCH_HEAD.contains(&path)
                    || path == SUMMARY
                    || SEARCH_AGGREGATION_PATHS.contains(&path)
                    || keyed(SUMMARY, &SUMMARY_KEYS)
                    || SEARCH_TAIL.contains(&path)
            }
            "detail" => DETAIL_PATHS.contains(&path),
            "search-match" => path == SUMMARY || keyed(SUMMARY, &IDENTITY_KEYS),
            "detail-identity" => path == "productId" || IDENTITY_KEYS.contains(&path),
            "post" => POST_HEAD.contains(&path) || keyed("products[]", &DETAIL_PATHS[1..]),
            _ => false,
        }
}

/// JavaScript truthiness of a parsed JSON value.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn string(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str)
}

/// The lines of the first failed outcome's truthy `extensionFailure`, in the
/// incumbent's order; None when it yields none. Where the incumbent would throw
/// reading a malformed stored detail (a `responseShape` that is neither an
/// array nor a string, or a null issue within the cap), this fails too.
pub(super) fn lines<'a>(
    outcomes: impl IntoIterator<Item = (&'a str, Option<&'a Value>)>,
) -> Result<Option<Vec<String>>, serde_json::Error> {
    let Some(detail) = outcomes
        .into_iter()
        .find(|(status, detail)| *status == "failed" && detail.is_some_and(truthy))
        .and_then(|(_, detail)| detail)
    else {
        return Ok(None);
    };
    // A truthy primitive or array has none of these members.
    let Value::Object(detail) = detail else {
        return Ok(None);
    };
    let mut lines = Vec::new();
    if let Some(origin) = string(detail.get("origin")).filter(|o| ORIGINS.contains(o)) {
        lines.push(origin.to_owned());
    }
    if let Some(code) = string(detail.get("endpointCode")).filter(|c| ENDPOINT_CODES.contains(c)) {
        lines.push(format!("endpoint {code}"));
    }
    let issues: &[Value] = match detail.get("responseShape") {
        None | Some(Value::Null) => &[],
        Some(Value::Array(issues)) => &issues[..issues.len().min(MAX_ISSUES)],
        // A string's characters name no stage.
        Some(Value::String(_)) => &[],
        Some(_) => return Err(serde_json::Error::custom("responseShape cannot be sliced")),
    };
    for issue in issues {
        let issue = match issue {
            Value::Null => return Err(serde_json::Error::custom("null response-shape issue")),
            Value::Object(issue) => issue,
            _ => continue,
        };
        let (Some(stage), Some(path), Some(code), Some(received)) = (
            string(issue.get("stage")).filter(|s| STAGES.contains(s)),
            string(issue.get("path")),
            string(issue.get("issue")).filter(|c| ISSUE_CODES.contains(c)),
            string(issue.get("received")).filter(|k| KINDS.contains(k)),
        ) else {
            continue;
        };
        if listed(stage, path) {
            lines.push(format!("{stage} {path} {code} ({received})"));
        }
    }
    Ok((!lines.is_empty()).then_some(lines))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SHAPE: &str = include_str!(
        "../../../../../operator-session/domain/extension/sealed-products/response-shape.ts"
    );
    const ANSWER: &str = include_str!(
        "../../../../../operator-session/domain/extension/sealed-products/answer-contract.ts"
    );
    const OVERVIEW: &str = include_str!("../../../../api/admin/admin-control-plane-overview.ts");

    /// The string literals of the TypeScript array that follows `anchor`.
    fn literals(source: &str, anchor: &str) -> Vec<String> {
        let start = source.find(anchor).expect(anchor) + anchor.len();
        let body = &source[start..];
        // The array closes at the first bracket outside quotes that is not nested.
        let (mut depth, mut quoted, mut end) = (0usize, false, None);
        for (index, character) in body.char_indices() {
            match character {
                '"' => quoted = !quoted,
                '[' if !quoted => depth += 1,
                ']' if !quoted && depth == 0 => {
                    end = Some(index);
                    break;
                }
                ']' if !quoted => depth -= 1,
                _ => {}
            }
        }
        body[..end.expect("array end")]
            .split('"')
            .skip(1)
            .step_by(2)
            .map(str::to_owned)
            .collect()
    }

    #[test]
    fn vocabularies_match_the_incumbent() {
        let shape = SHAPE.replace("\r\n", "\n");
        assert_eq!(
            literals(&shape, "export const sealedShapeStages = ["),
            STAGES
        );
        assert_eq!(literals(&shape, "export const sealedShapeKinds = ["), KINDS);
        assert_eq!(
            literals(&shape, "export const sealedShapeIssueCodes = ["),
            ISSUE_CODES
        );
        assert!(shape.contains("export const sealedShapeLimits = { maxIssues: 8 } as const;"));
        assert!(shape.contains("export const sealedShapeUnlistedPath = \"unlisted\";"));
        assert!(shape.contains("const summary = \"results[].results[]\";"));
        assert_eq!(literals(&shape, "const detailPaths = ["), DETAIL_PATHS);
        assert_eq!(literals(&shape, "const identityKeys = ["), IDENTITY_KEYS);
        // The search list is its head, the summary, the summary's keys and its tail.
        let search = literals(&shape, "const searchPaths = [");
        assert_eq!(
            search,
            [
                &SEARCH_HEAD[..],
                &SEARCH_AGGREGATION_PATHS[..],
                &SUMMARY_KEYS[..],
                &SEARCH_TAIL[..],
            ]
            .concat()
        );
        assert!(shape.contains("  summary,\n  \"results[].aggregations\",\n"));
        assert!(
            shape.contains("].map((key) => `${summary}.${key}`),\n  \"results[].totalResults\",")
        );
        assert!(shape.contains(
            "\"search-match\": [summary, ...identityKeys.map((key) => `${summary}.${key}`)],"
        ));
        assert!(shape.contains(
            "export const sealedDetailIdentityKeys = [\"productId\", ...identityKeys] as const;"
        ));
        assert!(shape.contains("  \"detail-identity\": sealedDetailIdentityKeys,\n"));
        assert!(shape.contains("  post: [\n    \"$\",\n    \"contractVersion\",\n    \"observedAt\",\n    \"products\",\n    \"products[]\",\n    ...detailPaths.filter((path) => path !== \"$\").map((path) => `products[].${path}`),\n  ],"));
        assert!(shape.contains(
            "return path === sealedShapeUnlistedPath || sealedShapePaths[stage].includes(path);"
        ));
        let answer = ANSWER.replace("\r\n", "\n");
        assert_eq!(
            literals(&answer, "export const sealedAnswerEndpointCodes = ["),
            ENDPOINT_CODES
        );
        let overview = OVERVIEW.replace("\r\n", "\n");
        assert_eq!(
            literals(
                &overview,
                "const extensionFailureOrigins: ReadonlySet<string> = new Set(["
            ),
            ORIGINS
        );
    }

    fn run(detail: Value) -> Result<Option<Vec<String>>, serde_json::Error> {
        lines([("failed", Some(&detail))])
    }

    #[test]
    fn keeps_only_closed_tokens_in_order() {
        let detail = json!({
            "origin": "extension-reported",
            "endpointCode": "invalid-response",
            "responseShape": [
                {"stage": "search", "path": "results[].results[].setName", "issue": "invalid_type", "received": "number"},
                {"stage": "post", "path": "products[].skus[].sku", "issue": "too_big", "received": "string"},
                {"stage": "post", "path": "products[].$", "issue": "custom", "received": "object"},
                {"stage": "detail", "path": "unlisted", "issue": "custom", "received": "missing"},
                {"stage": "detail-identity", "path": "productId", "issue": "provider", "received": "string"},
                {"stage": "search-match", "path": "results[].results[].productName", "issue": "custom", "received": "string"},
                "text",
                {"stage": "search-match", "path": "results[].results[]", "issue": "custom", "received": "value"},
                {"stage": "detail-identity", "path": "setName", "issue": "custom", "received": "null"},
            ]
        });
        assert_eq!(
            run(detail).unwrap(),
            Some(vec![
                "extension-reported".to_owned(),
                "endpoint invalid-response".to_owned(),
                "search results[].results[].setName invalid_type (number)".to_owned(),
                "post products[].skus[].sku too_big (string)".to_owned(),
                "detail unlisted custom (missing)".to_owned(),
            ])
        );
    }

    #[test]
    fn takes_the_first_truthy_failed_detail() {
        let unknown = json!({"origin": "timeout"});
        let known = json!({"origin": "deadline-expired"});
        let imported = json!({"origin": "recheck-refused"});
        let zero = json!(0);
        let outcomes = [
            ("imported", Some(&imported)),
            ("failed", Some(&zero)),
            ("failed", None),
            ("failed", Some(&unknown)),
            ("failed", Some(&known)),
        ];
        // The first truthy failed detail has an unknown origin: no lines, and the
        // later detail is not consulted.
        assert_eq!(lines(outcomes).unwrap(), None);
        let text = json!("deadline-expired");
        assert_eq!(
            lines([("failed", Some(&text)), ("failed", Some(&known))]).unwrap(),
            None
        );
        assert_eq!(
            lines([("failed", Some(&known))]).unwrap(),
            Some(vec!["deadline-expired".to_owned()])
        );
    }

    #[test]
    fn fails_where_the_incumbent_throws() {
        assert!(run(json!({"responseShape": {"stage": "search"}})).is_err());
        assert!(run(json!({"responseShape": 3})).is_err());
        assert!(run(json!({"responseShape": true})).is_err());
        assert!(run(json!({"responseShape": [null]})).is_err());
        assert_eq!(run(json!({"responseShape": "search"})).unwrap(), None);
        // Past the cap, an issue is never read.
        let mut shape = vec![json!({"stage": "x"}); MAX_ISSUES];
        shape.push(Value::Null);
        assert_eq!(run(json!({"responseShape": shape})).unwrap(), None);
    }
}
