use std::{error::Error, fmt};

use chase_sets_discovery_search_paging::lexical::{
    LexicalListProjection, LexicalRankTransport, SearchRow,
};
use postgres_types::{FromSql, Type};
use serde_json::{Number, Value};
use time::OffsetDateTime;

use crate::{PreparedRows, rows::Column};

/// The fixed item projections for list, point and semantic reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ItemListShape {
    Ordinary,
    RankedText,
    Structured,
    Semantic,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ItemRowError {
    UnsupportedProjection,
    Width,
    Column { index: usize },
    Value { index: usize },
    Content,
}

impl fmt::Display for ItemRowError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnsupportedProjection => out.write_str("Discovery native rank requires text"),
            Self::Width => out.write_str("Discovery lexical result column count changed"),
            Self::Column { index } => {
                write!(out, "Discovery lexical result column {index} changed")
            }
            Self::Value { index } => write!(
                out,
                "Discovery lexical result column {index} cannot be read"
            ),
            Self::Content => out.write_str("Discovery lexical result has invalid content"),
        }
    }
}

impl Error for ItemRowError {}

impl TryFrom<LexicalListProjection> for ItemListShape {
    type Error = ItemRowError;

    fn try_from(projection: LexicalListProjection) -> Result<Self, Self::Error> {
        match projection {
            LexicalListProjection::Ordinary => Ok(Self::Ordinary),
            LexicalListProjection::Ranked(LexicalRankTransport::PostgresText) => {
                Ok(Self::RankedText)
            }
            LexicalListProjection::Ranked(LexicalRankTransport::Incumbent) => {
                Err(ItemRowError::UnsupportedProjection)
            }
        }
    }
}

const ITEM_HEAD: &[Column] = &[
    ("catalog_item_id", Type::TEXT, false),
    ("slug", Type::TEXT, false),
    ("language_code", Type::TEXT, false),
    ("title_i18n", Type::JSONB, false),
    ("title", Type::TEXT, false),
    ("subtitle_i18n", Type::JSONB, true),
    ("subtitle", Type::TEXT, true),
];
const BADGES: &[Column] = &[("display_badges", Type::JSONB, false)];
const DESCRIPTION: &[Column] = &[
    ("description_i18n", Type::JSONB, false),
    ("description", Type::TEXT, false),
];
const ITEM_IDENTITY: &[Column] = &[
    ("blueprint_id", Type::TEXT, true),
    ("blueprint_name", Type::TEXT, true),
    ("status", Type::TEXT, false),
    ("category_names", Type::JSONB, false),
    ("category_slugs", Type::JSONB, false),
    ("tags", Type::JSONB, false),
    ("image_urls", Type::JSONB, false),
    ("product_asset_sets", Type::JSONB, false),
    ("image_fallback", Type::JSONB, true),
];
const LIST_MARKET: &[Column] = &[
    ("lowest_price_amount", Type::TEXT, true),
    ("lowest_price_currency_code", Type::TEXT, true),
    ("visible_quantity", Type::INT4, true),
];
const UPDATED_AT: &[Column] = &[("updated_at", Type::TIMESTAMPTZ, false)];
const SEMANTIC: &[Column] = &[("semantic_similarity", Type::FLOAT8, false)];
const CARD_VARIANT: &[Column] = &[("card_variant", Type::TEXT, true)];

const RANKED: &[Column] = &[
    ("search_rank", Type::TEXT, true),
    ("search_base_match", Type::BOOL, true),
    ("search_title_identity", Type::TEXT, true),
    ("search_exact_tier", Type::INT4, false),
];

impl ItemListShape {
    fn layout(self) -> impl Iterator<Item = &'static Column> + Clone {
        let (first, second) = if matches!(self, Self::Semantic) {
            (DESCRIPTION, BADGES)
        } else {
            (BADGES, DESCRIPTION)
        };
        let market = match self {
            Self::Ordinary | Self::RankedText => LIST_MARKET,
            Self::Structured | Self::Semantic => &[],
        };
        let trailing = match self {
            Self::RankedText => RANKED,
            Self::Semantic => SEMANTIC,
            Self::Ordinary | Self::Structured => &[],
        };
        ITEM_HEAD
            .iter()
            .chain(first)
            .chain(second)
            .chain(ITEM_IDENTITY)
            .chain(market)
            .chain(UPDATED_AT)
            .chain(trailing)
            .chain(CARD_VARIANT)
    }
}

/// Check the full description before executing the item read, including
/// statements that go on to return no hits.
pub fn prepare_items<'a>(
    shape: ItemListShape,
    columns: impl IntoIterator<Item = (&'a str, &'a Type)>,
) -> Result<PreparedRows<SearchRow>, ItemRowError> {
    PreparedRows::new(shape.layout().cloned(), columns, Ok)
}

/// Binary driver value for the fixed item layout. PostgreSQL text ranks and
/// decimal prices stay strings here. The Discovery page decodes the rank
/// once for both its public JSON number and cursor.
pub struct ItemCell(Value);

impl ItemCell {
    pub(super) fn into_value(self) -> Value {
        self.0
    }
}

impl<'a> FromSql<'a> for ItemCell {
    fn from_sql(ty: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn Error + Sync + Send>> {
        let value = match *ty {
            Type::TEXT => Value::String(String::from_sql(ty, raw)?),
            Type::JSONB => {
                let mut value = Value::from_sql(ty, raw)?;
                normalize_json_numbers(&mut value);
                value
            }
            Type::INT4 => Value::Number(i32::from_sql(ty, raw)?.into()),
            Type::INT8 => Value::String(i64::from_sql(ty, raw)?.to_string()),
            Type::BOOL => Value::Bool(bool::from_sql(ty, raw)?),
            Type::TEXT_ARRAY => Value::Array(
                Vec::<String>::from_sql(ty, raw)?
                    .into_iter()
                    .map(Value::String)
                    .collect(),
            ),
            Type::FLOAT8 => {
                // JSON.stringify emits null for a non-finite similarity.
                Number::from_f64(f64::from_sql(ty, raw)?).map_or(Value::Null, Value::Number)
            }
            Type::TIMESTAMPTZ => {
                Value::String(iso_milliseconds(OffsetDateTime::from_sql(ty, raw)?))
            }
            _ => return Err("unexpected Discovery lexical result type".into()),
        };
        Ok(Self(value))
    }

    fn accepts(ty: &Type) -> bool {
        [
            Type::TEXT,
            Type::JSONB,
            Type::INT4,
            Type::INT8,
            Type::BOOL,
            Type::TEXT_ARRAY,
            Type::FLOAT8,
            Type::TIMESTAMPTZ,
        ]
        .contains(ty)
    }
}

fn iso_milliseconds(value: OffsetDateTime) -> String {
    let year = value.year();
    let year = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else {
        format!("{year:+07}")
    };
    format!(
        "{year}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        u8::from(value.month()),
        value.day(),
        value.hour(),
        value.minute(),
        value.second(),
        value.millisecond(),
    )
}

fn normalize_json_numbers(value: &mut Value) {
    match value {
        Value::Number(number) => {
            // node-postgres parses JSONB with JSON.parse. JSON.stringify then
            // serializes the binary64 value (including overflow as null).
            *value = match number.as_f64() {
                Some(float) => {
                    let mut buffer = ryu_js::Buffer::new();
                    Value::Number(
                        buffer
                            .format_finite(float)
                            .parse()
                            .expect("finite JavaScript floats are JSON numbers"),
                    )
                }
                None => Value::Null,
            };
        }
        Value::Array(items) => items.iter_mut().for_each(normalize_json_numbers),
        Value::Object(fields) => fields.values_mut().for_each(normalize_json_numbers),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_discovery_search_paging::lexical::{
        LexicalRequest, card_variant_column, compile_structured_lookup, semantic,
    };
    use serde_json::json;

    fn description(shape: ItemListShape) -> Vec<(&'static str, &'static Type)> {
        shape.layout().map(|(name, ty, _)| (*name, ty)).collect()
    }

    fn decode_item<'a, E>(
        shape: ItemListShape,
        columns: impl IntoIterator<Item = (&'a str, &'a Type)>,
        get: impl FnMut(usize) -> Result<Option<ItemCell>, E>,
    ) -> Result<SearchRow, ItemRowError> {
        prepare_items(shape, columns)?.decode(get)
    }

    #[test]
    fn empty_point_hits_require_the_actual_prepared_result_description() {
        let shape = ItemListShape::Structured;
        let rows = prepare_items(shape, description(shape))
            .unwrap()
            .decode_all::<(), ()>([], |_, _| panic!("no cells in an empty result"))
            .unwrap();
        assert!(rows.is_empty());
        assert!(matches!(
            prepare_items(shape, description(ItemListShape::Ordinary)),
            Err(ItemRowError::Column { .. } | ItemRowError::Width)
        ));
    }

    #[test]
    fn native_lexical_decoder_uses_only_the_planned_projection() {
        assert_eq!(
            ItemListShape::try_from(LexicalListProjection::Ordinary),
            Ok(ItemListShape::Ordinary)
        );
        assert_eq!(
            ItemListShape::try_from(LexicalListProjection::Ranked(
                LexicalRankTransport::PostgresText
            )),
            Ok(ItemListShape::RankedText)
        );
        assert_eq!(
            ItemListShape::try_from(LexicalListProjection::Ranked(
                LexicalRankTransport::Incumbent
            )),
            Err(ItemRowError::UnsupportedProjection)
        );
    }

    #[test]
    fn point_and_semantic_layouts_match_the_actual_compiled_projections() {
        let request: LexicalRequest =
            serde_json::from_value(json!({"search": "SV 0007/198"})).unwrap();
        let point = compile_structured_lookup(&request).unwrap().unwrap();
        let filtered: LexicalRequest =
            serde_json::from_value(json!({"search": "SV 0007/198", "tag": "rare"})).unwrap();
        // Without a filter the items come out of a nested select, whose columns the outer one keeps.
        let rescue = semantic::compile(&request, &[0.25; 1024], 2).unwrap();
        let nearest = rescue.sql().strip_prefix("SELECT * FROM (").unwrap();
        let every_match = semantic::compile(&filtered, &[0.25; 1024], 2).unwrap();
        for (shape, sql, id) in [
            (
                ItemListShape::Structured,
                point.sql(),
                "discovery_search_items.catalog_item_id",
            ),
            (ItemListShape::Semantic, nearest, "item.catalog_item_id"),
            (
                ItemListShape::Semantic,
                every_match.sql(),
                "item.catalog_item_id",
            ),
        ] {
            // The printing is a nested select with its own commas and FROM.
            let sql = sql.replacen(&card_variant_column(id), "card_variant", 1);
            let source_projection = sql
                .strip_prefix("SELECT ")
                .unwrap()
                .split_once("FROM ")
                .unwrap()
                .0;
            let from_query = source_projection.split(',').map(|field| {
                let field = field.trim();
                if let Some((_, alias)) = field.rsplit_once(" AS ") {
                    alias
                } else {
                    field.strip_prefix("item.").unwrap_or(field)
                }
            });
            let from_decoder = shape.layout().map(|(name, _, _)| *name);
            assert!(from_decoder.eq(from_query), "{shape:?}");
        }
    }

    #[test]
    fn semantic_similarity_is_a_json_number_or_null_not_a_rank_transport_string() {
        let real = 0.625_f64.to_be_bytes();
        let nonfinite = f64::NAN.to_be_bytes();
        assert_eq!(
            ItemCell::from_sql(&Type::FLOAT8, &real).unwrap().0,
            json!(0.625)
        );
        assert!(
            ItemCell::from_sql(&Type::FLOAT8, &nonfinite)
                .unwrap()
                .0
                .is_null()
        );
        let mut columns = description(ItemListShape::Semantic);
        let index = columns
            .iter()
            .position(|(name, _)| *name == "semantic_similarity")
            .unwrap();
        columns[index].1 = &Type::TEXT;
        assert_eq!(
            decode_item::<()>(ItemListShape::Semantic, columns, |_| panic!(
                "wrong similarity type"
            )),
            Err(ItemRowError::Column { index })
        );
    }

    #[test]
    fn requires_the_complete_native_layout_before_any_cell_read() {
        let mut columns = description(ItemListShape::RankedText);
        let rank = columns
            .iter()
            .position(|(name, _)| *name == "search_rank")
            .unwrap();
        columns[rank].1 = &Type::FLOAT4;
        let decode = |columns| {
            decode_item::<()>(ItemListShape::RankedText, columns, |_| {
                panic!("must reject the entire description before reading")
            })
        };
        assert_eq!(
            decode(columns.clone()),
            Err(ItemRowError::Column { index: rank }),
        );
        columns[rank] = ("search_rank", &Type::TEXT);
        columns.swap(0, 1);
        assert_eq!(decode(columns), Err(ItemRowError::Column { index: 0 }));
        // The other shape differs first where the rank columns start.
        assert_eq!(
            decode(description(ItemListShape::Ordinary)),
            Err(ItemRowError::Column { index: rank }),
        );
        let mut short = description(ItemListShape::RankedText);
        short.pop();
        assert_eq!(decode(short), Err(ItemRowError::Width));
        let mut excess = description(ItemListShape::RankedText);
        excess.push(("unexpected", &Type::BOOL));
        assert_eq!(decode(excess), Err(ItemRowError::Width));
    }

    #[test]
    fn maps_fixed_binary_cells_and_never_turns_price_or_rank_into_rounded_values() {
        let columns = description(ItemListShape::RankedText);
        let stamp = 123_456_i64.to_be_bytes();
        let item = decode_item(
            ItemListShape::RankedText,
            columns.iter().copied(),
            |index| {
                let (name, ty) = columns[index];
                let bytes: &[u8] = match name {
                    "catalog_item_id" => b"cat_a",
                    "lowest_price_amount" => b"9007199254740993.01",
                    "search_rank" => b"0.1",
                    "search_exact_tier" => &[0, 0, 0, 1],
                    "search_base_match" => &[1],
                    "updated_at" => &stamp,
                    "card_variant" => b"Reverse Foil",
                    "subtitle" | "subtitle_i18n" | "visible_quantity" => return Ok(None),
                    _ if ty == &Type::JSONB => b"\x01[]",
                    _ => b"",
                };
                ItemCell::from_sql(ty, bytes).map(Some)
            },
        )
        .unwrap();
        assert_eq!(item["catalog_item_id"], json!("cat_a"));
        assert_eq!(item["subtitle"], Value::Null);
        assert_eq!(item["subtitle_i18n"], Value::Null);
        assert_eq!(item["visible_quantity"], Value::Null);
        assert_eq!(item["lowest_price_amount"], json!("9007199254740993.01"));
        assert_eq!(item["search_rank"], json!("0.1"));
        assert_eq!(item["search_base_match"], json!(true));
        assert_eq!(item["search_exact_tier"], json!(1));
        assert_eq!(item["card_variant"], json!("Reverse Foil"));
        assert_eq!(item["updated_at"], json!("2000-01-01T00:00:00.123Z"));
        assert_eq!(
            decode_item::<()>(
                ItemListShape::RankedText,
                description(ItemListShape::RankedText),
                |_| Ok(None)
            ),
            Err(ItemRowError::Value { index: 0 }),
        );
    }

    #[test]
    fn keeps_jsonb_numbers_and_pre_epoch_timestamps_in_the_incumbent_representation() {
        let value = ItemCell::from_sql(&Type::JSONB, b"\x01{\"numbers\":[9007199254740993,0.1,9]}")
            .unwrap()
            .0;
        assert_eq!(value["numbers"][0].as_f64(), Some(9_007_199_254_740_992.0));
        assert_eq!(value["numbers"][0].to_string(), "9007199254740992");
        assert_eq!(value["numbers"][1], json!(0.1));
        assert_eq!(value["numbers"][2], json!(9));
        assert!(ItemCell::from_sql(&Type::JSONB, b"\x02[]").is_err());
        assert!(!ItemCell::accepts(&Type::FLOAT4));

        let negative = ItemCell::from_sql(&Type::TIMESTAMPTZ, &(-1_i64).to_be_bytes())
            .unwrap()
            .0;
        assert_eq!(negative, json!("1999-12-31T23:59:59.999Z"));
        assert!(ItemCell::from_sql(&Type::TIMESTAMPTZ, &[0; 7]).is_err());
    }

    #[test]
    fn jsonb_rounds_wide_integers_and_decimals_without_rounding_string_values() {
        let value = ItemCell::from_sql(
            &Type::JSONB,
            b"\x01[18446744073709551617,-9223372036854775809,0.12345678901234567890123456789,1e400,-1e-400,[-0,1e-7,\"1.00\"]]",
        )
        .unwrap()
        .0;
        // JSON.stringify(JSON.parse(...)) for the same nested value.
        assert_eq!(
            value.to_string(),
            r#"[18446744073709552000,-9223372036854776000,0.12345678901234568,null,0,[0,1e-7,"1.00"]]"#,
        );
    }
}
