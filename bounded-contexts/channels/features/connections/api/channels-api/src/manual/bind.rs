//! What a statement of the TypeScript's is given, as its client gives it.

use bytes::BytesMut;
use chase_sets_event_store::{Param, ToSql, Type};
use std::error::Error;
use tokio_postgres::types::{Format, IsNull, to_sql_checked};

/// A value as text, or none, which PostgreSQL reads as whatever its place in the statement is.
#[derive(Debug)]
pub struct Said<'a>(pub Option<&'a str>);

impl Said<'_> {
    pub fn all<'a>(said: &'a [Said<'a>]) -> Vec<Param<'a>> {
        let params = said.iter().map(|said| said as &(dyn ToSql + Sync));
        params.map(|said| (said, Type::UNKNOWN)).collect()
    }
}

impl Said<'_> {
    /// A list of texts, as the server writes an array of them.
    pub fn list(texts: Vec<&str>) -> String {
        let quoted = texts.into_iter().map(|text| {
            let text = text.replace('\\', "\\\\").replace('"', "\\\"");
            format!("\"{text}\"")
        });
        format!("{{{}}}", quoted.collect::<Vec<_>>().join(","))
    }
}

impl<'a> From<&'a str> for Said<'a> {
    fn from(text: &'a str) -> Self {
        Self(Some(text))
    }
}

impl ToSql for Said<'_> {
    fn accepts(ty: &Type) -> bool {
        *ty == Type::UNKNOWN
    }

    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }

    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, Box<dyn Error + Sync + Send>> {
        let Some(text) = self.0 else {
            return Ok(IsNull::Yes);
        };
        out.extend_from_slice(text.as_bytes());
        Ok(IsNull::No)
    }

    to_sql_checked!();
}
