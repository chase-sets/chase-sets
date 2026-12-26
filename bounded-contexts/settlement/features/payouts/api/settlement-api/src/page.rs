//! Which part of a list a caller asks for.

use chase_sets_api_mounts::{Answer, Query, coerce};
use http::StatusCode;
use serde_json::json;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Page {
    pub limit: i64,
    pub offset: i64,
}

/// 2^63, which is one more than `BIGINT` holds.
const PAST_EVERY_ROW: f64 = i64::MAX as f64;

impl Page {
    /// A limit held between 1 and `most`, and an offset of at least 0. What is then no whole number
    /// is refused, and so is an offset no table reaches.
    pub fn held(query: &Query, usual: f64, most: f64) -> Result<Self, Answer> {
        let offset = query.get("offset").map_or(0.0, coerce::number_of);
        Ok(Self {
            limit: limit(query, usual, most)?,
            offset: whole(offset.clamp(0.0, f64::INFINITY)).ok_or_else(unread)?,
        })
    }

    /// As the wallet adjustment routes read it: what is out of range is refused, except that a page
    /// has at most 100 rows.
    pub fn strict(query: &Query) -> Result<Self, Answer> {
        let number = |name, usual, least| match query.get(name) {
            None | Some("") => Some(usual),
            Some(text) => Some(coerce::number_of(text))
                .filter(|number| number.fract() == 0.0 && *number >= least),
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
        Ok(Self { limit, offset })
    }
}

/// The limit as `Page::held` reads it, for a list that takes no offset.
pub fn limit(query: &Query, usual: f64, most: f64) -> Result<i64, Answer> {
    let limit = query.get("limit").map_or(usual, coerce::number_of);
    whole(limit.clamp(1.0, most)).ok_or_else(unread)
}

fn whole(number: f64) -> Option<i64> {
    (number.fract() == 0.0 && number < PAST_EVERY_ROW).then_some(number as i64)
}

/// What a caller reads whose limit or offset is none.
fn unread() -> Answer {
    Answer::error(
        StatusCode::BAD_REQUEST,
        "invalid_query",
        "The limit and the offset must be whole numbers.",
    )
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
    fn a_page_is_held_within_its_bounds() {
        let page = |limit, offset| Some(Page { limit, offset });
        for (asked, read) in [
            ("", page(50, 0)),
            ("limit=&offset=", page(1, 0)),
            ("limit=3&offset=7", page(3, 7)),
            ("limit=0&offset=-1", page(1, 0)),
            ("limit=0.5&offset=-0.5", page(1, 0)),
            ("limit=250.5", page(250, 0)),
            ("limit=1e9&offset=1e3", page(250, 1_000)),
            ("limit=Infinity", page(250, 0)),
            ("limit=-Infinity&offset=-Infinity", page(1, 0)),
            ("limit=%207+&offset=0x10", page(7, 16)),
            ("limit=1&limit=2", page(1, 0)),
            (
                "offset=9223372036854774784",
                page(50, 9_223_372_036_854_774_784),
            ),
            ("limit=2.5", None),
            ("limit=ten", None),
            ("offset=1.5", None),
            ("offset=ten", None),
            ("offset=Infinity", None),
            ("offset=9223372036854775807", None),
        ] {
            let told = Page::held(&query(asked), 50.0, 250.0);
            let refusal = told.as_ref().err().map(|answer| answer.status);
            assert_eq!(refusal, read.is_none().then_some(StatusCode::BAD_REQUEST));
            assert_eq!(told.ok(), read, "{asked}");
        }
    }

    #[test]
    fn a_page_out_of_range_is_refused_by_field() {
        for (asked, limit, offset) in [
            ("", 50, 0),
            ("limit=&offset=", 50, 0),
            ("limit=1&offset=2", 1, 2),
            ("limit=1e3&offset=+3", 100, 3),
        ] {
            assert_eq!(Page::strict(&query(asked)), Ok(Page { limit, offset }));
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
            let refused = Page::strict(&query(asked)).unwrap_err();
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
