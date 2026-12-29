//! Which part of a list a caller asks for.

use crate::{Answer, Query, coerce, rows::whole};
use http::StatusCode;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Page {
    pub limit: i64,
    pub offset: i64,
}

impl Page {
    /// A limit held between 1 and `most`, and an offset of at least 0. What is then no whole number
    /// is refused, and so is an offset no table reaches.
    pub fn held(query: &Query, usual: f64, most: f64) -> Result<Self, Answer> {
        let offset = query.get("offset").map_or(0.0, coerce::number_of);
        Ok(Self {
            limit: Self::limit(query, usual, most)?,
            offset: whole(offset.clamp(0.0, f64::INFINITY)).ok_or_else(unread)?,
        })
    }

    /// The limit as `Page::held` reads it, for a list that takes no offset.
    pub fn limit(query: &Query, usual: f64, most: f64) -> Result<i64, Answer> {
        let limit = query.get("limit").map_or(usual, coerce::number_of);
        whole(limit.clamp(1.0, most)).ok_or_else(unread)
    }

    /// A limit held between 1 and `most`, and an offset of at least 0, where both were written as
    /// whole numbers a double holds exactly. None otherwise, and the caller says so in its own words.
    pub fn exact(query: &Query, usual: f64, most: f64) -> Option<Self> {
        let read = |name, usual| {
            let number = query.get(name).map_or(usual, coerce::number_of);
            (number.fract() == 0.0 && number.abs() <= MAX_SAFE).then_some(number)
        };
        let (limit, offset) = (read("limit", usual)?, read("offset", 0.0)?);
        Some(Self {
            limit: whole(limit.clamp(1.0, most))?,
            offset: whole(offset.max(0.0))?,
        })
    }
}

/// `Number.MAX_SAFE_INTEGER`
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

/// What a caller reads whose limit or offset is none.
fn unread() -> Answer {
    Answer::error(
        StatusCode::BAD_REQUEST,
        "invalid_query",
        "The limit and the offset must be whole numbers.",
    )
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
    fn an_exact_page_is_asked_for_in_whole_numbers() {
        let page = |limit, offset| Some(Page { limit, offset });
        for (asked, read) in [
            ("", page(50, 0)),
            ("limit=&offset=", page(1, 0)),
            ("limit=3&offset=7", page(3, 7)),
            ("limit=0&offset=-1", page(1, 0)),
            ("limit=1e9&offset=1e3", page(250, 1_000)),
            ("limit=%207+&offset=0x10", page(7, 16)),
            ("limit=3.0&offset=-0", page(3, 0)),
            ("offset=9007199254740991", page(50, 9_007_199_254_740_991)),
            ("offset=9007199254740992", None),
            ("limit=9007199254740992", None),
            ("limit=0.5", None),
            ("limit=250.5", None),
            ("limit=ten", None),
            ("limit=Infinity", None),
            ("offset=-1.5", None),
            ("offset=-Infinity", None),
        ] {
            assert_eq!(Page::exact(&query(asked), 50.0, 250.0), read, "{asked}");
        }
    }
}
