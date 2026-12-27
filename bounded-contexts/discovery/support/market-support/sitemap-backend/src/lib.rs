mod sql;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const PAGE_SIZE: u32 = 5000;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Items,
    Categories,
    Sellers,
    Listings,
    Sets,
}

const KINDS: [Kind; 5] = [
    Kind::Items,
    Kind::Categories,
    Kind::Sellers,
    Kind::Listings,
    Kind::Sets,
];

impl Kind {
    fn path_column(self) -> (&'static str, &'static str) {
        match self {
            Self::Items => ("items", "slug"),
            Self::Categories => ("categories", "slug"),
            Self::Sellers => ("accounts", "seller_slug"),
            Self::Listings => ("listings", "listing_slug"),
            Self::Sets => ("sets", "slug"),
        }
    }
}

// Number(string) accepts unsigned binary, octal and hexadecimal as well as decimal.
// Keep the leading significand and round once, even for inputs wider than u64.
fn radix_number(s: &str, bits: u32) -> Option<f64> {
    if s.is_empty() {
        return None;
    }
    let mut n = 0_u64;
    let mut len = 0_i32;
    let mut round = false;
    let mut sticky = false;
    for c in s.chars() {
        let digit = c.to_digit(1 << bits)?;
        for i in (0..bits).rev() {
            let bit = (digit >> i) & 1;
            if len == 0 && bit == 0 {
                continue;
            }
            len = len.saturating_add(1);
            match len {
                1..=53 => n = n * 2 + u64::from(bit),
                54 => round = bit != 0,
                _ => sticky |= bit != 0,
            }
        }
    }
    n += u64::from(round && (sticky || n & 1 != 0));
    Some(n as f64 * 2.0_f64.powi((len - 53).max(0)))
}

fn page_number(raw: &str) -> Option<f64> {
    let s = raw.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
    let n = match s.as_bytes() {
        [b'0', b'x' | b'X', ..] => radix_number(&s[2..], 4)?,
        [b'0', b'b' | b'B', ..] => radix_number(&s[2..], 1)?,
        [b'0', b'o' | b'O', ..] => radix_number(&s[2..], 3)?,
        _ => s.parse().ok()?,
    };
    (n.is_finite() && n >= 1.0 && n.fract() == 0.0).then_some(n)
}

#[derive(Deserialize)]
#[serde(tag = "route", rename_all = "lowercase")]
pub enum Request {
    Counts,
    Page { kind: String, page: String },
}

pub enum Read {
    Counts,
    Page(Kind, f64),
    Invalid,
}

impl Request {
    pub fn plan(self) -> Read {
        match self {
            Request::Counts => Read::Counts,
            Request::Page { kind, page } => {
                match (serde_json::from_value(json!(kind)), page_number(&page)) {
                    (Ok(kind), Some(page)) => Read::Page(kind, (page - 1.0) * f64::from(PAGE_SIZE)),
                    _ => Read::Invalid,
                }
            }
        }
    }
}

#[derive(Serialize)]
pub struct Statement {
    sql: &'static str,
    params: Vec<Value>,
}

impl Statement {
    pub fn sql(&self) -> &str {
        self.sql
    }

    /// The whole numbers of a page.
    pub fn params(&self) -> &[Value] {
        &self.params
    }
}

impl Read {
    pub fn statements(&self) -> Vec<Statement> {
        match *self {
            Read::Counts => KINDS
                .map(|k| Statement {
                    sql: k.count_sql(),
                    params: vec![],
                })
                .into(),
            Read::Page(kind, offset) => vec![Statement {
                sql: kind.page_sql(),
                // pg stringifies a non-finite numeric binding rather than sending NULL.
                params: vec![
                    json!(PAGE_SIZE),
                    if offset.is_finite() {
                        json!(offset)
                    } else {
                        json!("Infinity")
                    },
                ],
            }],
            Read::Invalid => vec![],
        }
    }

    pub fn response(&self, batches: Vec<Vec<Value>>) -> Result<Value, &'static str> {
        let (status, body) = match *self {
            Read::Invalid if batches.is_empty() => (
                400,
                json!({"error": {"code":"invalid_request","message":"Invalid sitemap entity kind or page."}}),
            ),
            Read::Counts if batches.len() == KINDS.len() => {
                let mut body = json!({});
                for (kind, rows) in KINDS.into_iter().zip(batches) {
                    let count = match rows.first().and_then(|r| r.get("count")) {
                        None | Some(Value::Null) => 0,
                        Some(value) => value
                            .as_str()
                            .ok_or("expected text count")?
                            .parse::<u64>()
                            .map_err(|_| "invalid count")?,
                    };
                    body[serde_json::to_value(kind).unwrap().as_str().unwrap()] = json!(count);
                }
                (200, body)
            }
            Read::Page(kind, _) if batches.len() == 1 => {
                let (prefix, column) = kind.path_column();
                let items = batches[0]
                    .iter()
                    .map(|row| {
                        let slug = row[column].as_str().ok_or("expected slug")?;
                        let updated_at = row["updated_at"].as_str().ok_or("expected timestamp")?;
                        Ok(json!({"path":format!("/{prefix}/{slug}"),"updated_at":updated_at}))
                    })
                    .collect::<Result<Vec<_>, &'static str>>()?;
                (200, json!({"items":items,"count":items.len()}))
            }
            _ => return Err("wrong sitemap batch count"),
        };
        Ok(
            json!({"status":status,"contentType":"application/json","cacheControl":null,"body":body}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_parameters_follow_number_not_parse_int() {
        for raw in [
            "1",
            "01",
            "+1",
            "1.",
            "10e-1",
            "0x01",
            "0o1",
            "0b1",
            "\u{feff}1 ",
        ] {
            assert_eq!(page_number(raw), Some(1.0), "{raw}");
        }
        for raw in [
            "0", "-1", "1.2", "1a", "NaN", "inf", "1e309", "0x", "-0b1", "",
        ] {
            assert_eq!(page_number(raw), None, "{raw}");
        }
        assert_eq!(page_number("0x20000000000003"), Some(9007199254740996.0));
        assert_eq!(
            Read::Page(Kind::Sets, 5000.0).statements()[0].params,
            vec![json!(5000), json!(5000.0)]
        );
    }
}
