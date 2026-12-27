//! What the wallet adjustment routes take: their own pages, and ids by prefix.

use chase_sets_api_mounts::{Answer, Page, Query, coerce, rows::whole};
use http::StatusCode;
use serde_json::json;

/// As the wallet adjustment routes read it: what is out of range is refused, except that a page
/// has at most 100 rows.
pub fn strict(query: &Query) -> Result<Page, Answer> {
    let number = |name, usual, least| match query.get(name) {
        None | Some("") => Some(usual),
        Some(text) => {
            Some(coerce::number_of(text)).filter(|number| number.fract() == 0.0 && *number >= least)
        }
    };
    let limit = number("limit", 50.0, 1.0)
        .and_then(|limit| whole(limit.min(100.0)))
        .ok_or_else(|| {
            invalid(
                "limit",
                "invalid_limit",
                "Limit must be a positive whole number.",
            )
        })?;
    let offset = number("offset", 0.0, 0.0).and_then(whole).ok_or_else(|| {
        invalid(
            "offset",
            "invalid_offset",
            "Offset must be a non-negative whole number.",
        )
    })?;
    Ok(Page { limit, offset })
}

/// One field a wallet adjustment route does not take.
pub fn invalid(field: &str, code: &str, message: &str) -> Answer {
    refused(message, field, code, message)
}

/// An id trimmed. Only its prefix is looked at.
pub fn id<'a>(given: &'a str, prefix: &str, field: &str) -> Result<&'a str, Answer> {
    let given = chase_sets_projection_runner::js::trim(given);
    if given
        .strip_prefix(prefix)
        .is_some_and(|rest| rest.starts_with('_'))
    {
        return Ok(given);
    }
    Err(refused(
        &format!("{field} must start with {prefix}_."),
        field,
        "invalid_id_prefix",
        &format!("Expected an ID starting with {prefix}_."),
    ))
}

fn refused(message: &str, field: &str, code: &str, detail: &str) -> Answer {
    let details = json!([{ "field": field, "code": code, "message": detail }]);
    let body = json!({ "error": {
        "code": "validation_failed",
        "message": message,
        "details": details,
    }});
    Answer::new(StatusCode::BAD_REQUEST, body)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn query(text: &str) -> Query {
        Query::parse(Some(text))
    }

    #[test]
    fn a_page_out_of_range_is_refused_by_field() {
        for (asked, limit, offset) in [
            ("", 50, 0),
            ("limit=&offset=", 50, 0),
            ("limit=1&offset=2", 1, 2),
            ("limit=1e3&offset=+3", 100, 3),
        ] {
            assert_eq!(strict(&query(asked)), Ok(Page { limit, offset }));
        }
        for (asked, code) in [
            ("limit=0", "invalid_limit"),
            ("limit=1.5", "invalid_limit"),
            ("limit=ten&offset=ten", "invalid_limit"),
            ("limit=Infinity", "invalid_limit"),
            ("limit=%20", "invalid_limit"),
            ("offset=-1", "invalid_offset"),
            ("offset=0.5", "invalid_offset"),
            ("offset=Infinity", "invalid_offset"),
            ("offset=9223372036854775807", "invalid_offset"),
        ] {
            let refused = strict(&query(asked)).unwrap_err();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST);
            assert_eq!(refused.body["error"]["details"][0]["code"], code, "{asked}");
        }
    }

    #[test]
    fn an_id_is_known_by_its_prefix_alone() {
        assert_eq!(id(" acc_1\u{feff}", "acc", "accountId"), Ok("acc_1"));
        assert_eq!(id("acc_", "acc", "accountId"), Ok("acc_"));
        for refused in ["", "acc", "ACC_1", "wad_1"] {
            let told = id(refused, "acc", "accountId").unwrap_err();
            assert_eq!(
                told.body,
                json!({ "error": {
                    "code": "validation_failed",
                    "message": "accountId must start with acc_.",
                    "details": [{
                        "field": "accountId",
                        "code": "invalid_id_prefix",
                        "message": "Expected an ID starting with acc_.",
                    }],
                }})
            );
        }
    }
}
