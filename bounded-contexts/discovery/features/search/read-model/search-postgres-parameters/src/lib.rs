//! Encode Discovery's fixed search-plan bindings and decode the fixed
//! lexical result. This crate cannot connect, prepare or execute SQL.

pub mod hydration;
pub mod items;
pub mod read_port;
mod rows;
pub use rows::PreparedRows;

use bytes::BytesMut;
use chase_sets_discovery_search_paging::Binding;
use postgres_types::{Format, IsNull, Kind, ToSql, Type};
use std::{error::Error, fmt};

type DriverError = Box<dyn Error + Sync + Send>;

#[derive(Debug, PartialEq, Eq)]
pub enum BindError {
    Arity,
    Type { index: usize },
    Value { index: usize },
}

impl fmt::Display for BindError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Arity => out.write_str("Discovery search parameter count changed"),
            Self::Type { index } => write!(
                out,
                "Discovery search parameter {index} has an unexpected type"
            ),
            Self::Value { index } => {
                write!(out, "Discovery search parameter {index} cannot be encoded")
            }
        }
    }
}

impl Error for BindError {}

pub struct Parameter<'a> {
    binding: &'a Binding,
    prepared: &'a Type,
    index: usize,
}

impl fmt::Debug for Parameter<'_> {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.debug_struct("DiscoverySearchParameter")
            .field("index", &self.index)
            .finish_non_exhaustive()
    }
}

/// Return no encoders unless the entire parameter description matches.
/// `vector_halfvec` must come from a trusted lookup of the installed vector
/// extension's type on this same server, never from request text or inference.
pub fn bind_parameters<'a>(
    bindings: &'a [Binding],
    prepared: &'a [Type],
    vector_halfvec: Option<&Type>,
) -> Result<Vec<Parameter<'a>>, BindError> {
    if bindings.len() != prepared.len() {
        return Err(BindError::Arity);
    }
    bindings
        .iter()
        .zip(prepared)
        .enumerate()
        .map(|(offset, (binding, prepared))| {
            let index = offset + 1;
            let expected = match binding {
                Binding::Text(_) => Some(Type::TEXT),
                Binding::TextArray(_) => Some(Type::TEXT_ARRAY),
                Binding::Numeric(_) => Some(Type::NUMERIC),
                Binding::Jsonb(_) => Some(Type::JSONB),
                Binding::TimestampTz(_) => Some(Type::TIMESTAMPTZ),
                Binding::Halfvec(_) => vector_halfvec.filter(|ty| is_halfvec(ty)).cloned(),
                Binding::Integer(_) => Some(Type::INT4),
                Binding::Bigint(_) => Some(Type::INT8),
                Binding::Float4(_) => Some(Type::FLOAT4),
                Binding::Float8(_) => Some(Type::FLOAT8),
            };
            if expected.as_ref() != Some(prepared) {
                return Err(BindError::Type { index });
            }
            if !encodable(binding) {
                return Err(BindError::Value { index });
            }
            Ok(Parameter {
                binding,
                prepared,
                index,
            })
        })
        .collect()
}

fn encodable(binding: &Binding) -> bool {
    match binding {
        Binding::Text(text)
        | Binding::Numeric(text)
        | Binding::Jsonb(text)
        | Binding::TimestampTz(text)
        | Binding::Halfvec(text) => !text.contains('\0'),
        Binding::TextArray(values) => values.iter().all(|text| !text.contains('\0')),
        Binding::Float4(value) | Binding::Float8(value) => value.is_finite(),
        Binding::Integer(_) | Binding::Bigint(_) => true,
    }
}

fn is_halfvec(ty: &Type) -> bool {
    ty.name() == "halfvec" && matches!(ty.kind(), Kind::Simple)
}

impl ToSql for Parameter<'_> {
    fn accepts(ty: &Type) -> bool {
        // The trait predicate is type-only. to_sql still checks the exact
        // prepared type captured for this binding, including extension OID.
        [
            Type::TEXT,
            Type::TEXT_ARRAY,
            Type::NUMERIC,
            Type::JSONB,
            Type::TIMESTAMPTZ,
            Type::INT4,
            Type::INT8,
            Type::FLOAT4,
            Type::FLOAT8,
        ]
        .contains(ty)
            || is_halfvec(ty)
    }

    fn encode_format(&self, _: &Type) -> Format {
        match self.binding {
            Binding::TextArray(_) | Binding::Integer(_) | Binding::Bigint(_) => Format::Binary,
            _ => Format::Text,
        }
    }

    fn to_sql(&self, ty: &Type, out: &mut BytesMut) -> Result<IsNull, DriverError> {
        if ty != self.prepared {
            return Err(BindError::Type { index: self.index }.into());
        }
        match self.binding {
            Binding::TextArray(values) => return values.to_sql(ty, out),
            Binding::Integer(value) => return value.to_sql(ty, out),
            Binding::Bigint(value) => return value.to_sql(ty, out),
            Binding::Text(text)
            | Binding::Numeric(text)
            | Binding::Jsonb(text)
            | Binding::TimestampTz(text)
            | Binding::Halfvec(text) => out.extend_from_slice(text.as_bytes()),
            Binding::Float4(value) | Binding::Float8(value) => {
                out.extend_from_slice(ryu_js::Buffer::new().format_finite(*value).as_bytes());
            }
        }
        Ok(IsNull::No)
    }

    postgres_types::to_sql_checked!();
}
