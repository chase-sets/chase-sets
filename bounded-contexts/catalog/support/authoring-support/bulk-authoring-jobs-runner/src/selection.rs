//! Which records a job is about: those its asker chose, or the ones a filter of
//! their list finds.
use crate::{Unread, unique};
use serde_json::{Map, Value};

/// `BulkSelection`.
#[derive(Debug, Clone, PartialEq)]
pub enum Selection<'a> {
    Ids(Vec<&'a str>),
    /// The query of a list, which may name none of its members. Only a job that an
    /// earlier release queued has one.
    Filter(Option<&'a Map<String, Value>>),
}

impl<'a> Selection<'a> {
    /// `selection` as the job stores it, or None for a job without one.
    pub fn read(selection: Option<&'a Value>) -> Result<Option<Self>, Unread> {
        let Some(selection) = selection.filter(|value| !value.is_null()) else {
            return Ok(None);
        };
        if selection.get("mode").and_then(Value::as_str) != Some("ids") {
            let query = selection.get("query").and_then(Value::as_object);
            return Ok(Some(Self::Filter(query)));
        }
        let ids = selection.get("ids").and_then(Value::as_array);
        let ids = ids.ok_or(Unread)?.iter().map(Value::as_str);
        let ids: Option<_> = ids.collect();
        Ok(Some(Self::Ids(ids.ok_or(Unread)?)))
    }
}

/// `selectedTotal`: how many records a job names. One with a filter counts as one until
/// its records are found, and once it ended.
pub fn total(payload: &Value) -> i64 {
    match Selection::read(payload.get("selection")) {
        Ok(Some(Selection::Ids(ids))) => unique(ids).len().try_into().unwrap_or(i64::MAX),
        _ => 1,
    }
}

/// How a member of a list's query is bound. Each bind is a text, or null where the
/// asker did not filter by it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Bind {
    Text(&'static str),
    /// One of two words. Any other does not filter.
    Either(&'static str, [&'static str; 2]),
    /// A text to find anywhere in what is searched, whatever its case.
    Search(&'static str),
    /// A text to match whole, whatever its case, if the other member is given too.
    Beside(&'static str, &'static str),
}
use Bind::{Beside, Either, Search, Text};

const FLAG: [&str; 2] = ["true", "false"];

impl Bind {
    pub fn of(self, query: Option<&Map<String, Value>>) -> Result<Option<String>, Unread> {
        // An empty text is as good as none.
        let text = |member: &str| match query.and_then(|query| query.get(member)) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(text)) => Ok(Some(text.as_str()).filter(|text| !text.is_empty())),
            Some(_) => Err(Unread),
        };
        Ok(match self {
            Text(member) => text(member)?.map(str::to_owned),
            Either(member, words) => text(member)?
                .filter(|word| words.contains(word))
                .map(str::to_owned),
            Search(member) => text(member)?.map(|text| format!("%{}%", escaped(text))),
            Beside(member, other) => text(other)?.and(text(member)?).map(escaped),
        })
    }
}

/// `escapeLikePattern`.
fn escaped(text: &str) -> String {
    let mut pattern = String::with_capacity(text.len());
    for c in text.chars() {
        if matches!(c, '\\' | '%' | '_') {
            pattern.push('\\');
        }
        pattern.push(c);
    }
    pattern
}

/// The list an asker filters records by, and where a job reads those it found.
#[derive(Debug, PartialEq, Eq)]
pub struct List {
    /// The ids a filter finds, as the list's own query gives them.
    pub find: &'static str,
    /// What `find` binds after a record's status and the text its asker looks for.
    pub binds: &'static [Bind],
    /// The id, label and status of the records with these ids.
    pub load: &'static str,
}

impl List {
    /// What `find` binds, in its order.
    pub fn values(
        &self,
        query: Option<&Map<String, Value>>,
    ) -> Result<Vec<Option<String>>, Unread> {
        let common = [Text("status"), Search("search")];
        let binds = common.iter().chain(self.binds);
        binds.map(|bind| bind.of(query)).collect()
    }
}

/// The statements on a table whose records have a key and a name, and what it lists of them when no
/// status is asked for.
macro_rules! list {
    ($table:literal, $id:literal, $order:literal, $binds:tt) => {
        list!($table, $id, $order, "true", $binds)
    };
    (
        $table:literal, $id:literal, $order:literal, $unasked:literal,
        [$($bind:expr => $filter:literal),* $(,)?]
    ) => {
        List {
            find: concat!(
                "SELECT ", $id, " FROM ", $table,
                " WHERE (status = $1 OR ($1::text IS NULL AND ", $unasked, "))",
                " AND ($2::text IS NULL OR key ILIKE $2 ESCAPE '\\' OR name ILIKE $2 ESCAPE '\\')",
                $(" AND (", $filter, ")",)*
                " ORDER BY ", $order
            ),
            binds: &[$($bind),*],
            load: concat!(
                "SELECT ", $id, ", COALESCE(NULLIF(name, ''), key), status FROM ", $table,
                " WHERE ", $id, " = ANY($1::text[])"
            ),
        }
    };
}

pub const DIMENSIONS: List = list!("catalog_dimensions", "dimension_id", "key ASC", [
    Text("valueKind") => "$3::text IS NULL OR value_kind = $3",
]);
pub const FIELDS: List = list!("catalog_fields", "field_id", "key ASC", [
    Text("valueType") => "$3::text IS NULL OR value_type = $3",
    Either("filterable", FLAG) => "$4::text IS NULL OR filterable = ($4 = 'true')",
    Either("searchable", FLAG) => "$5::text IS NULL OR searchable = ($5 = 'true')",
    Either("sortable", FLAG) => "$6::text IS NULL OR sortable = ($6 = 'true')",
]);
pub const COMPONENTS: List = list!("catalog_components", "component_id", "key ASC", [
    Either("hasFieldRules", FLAG) =>
        "$3::text IS NULL OR (jsonb_array_length(field_rules) > 0) = ($3 = 'true')",
    Either("hasDimensionRules", FLAG) =>
        "$4::text IS NULL OR (jsonb_array_length(dimension_rules) > 0) = ($4 = 'true')",
]);
pub const BLUEPRINTS: List = list!("catalog_blueprints", "blueprint_id", "key ASC", "status <> 'archived'", [
    Either("hasFieldRules", FLAG) =>
        "$3::text IS NULL OR (jsonb_array_length(field_rules) > 0) = ($3 = 'true')",
    Either("hasDimensionRules", FLAG) =>
        "$4::text IS NULL OR (jsonb_array_length(dimension_rules) > 0) = ($4 = 'true')",
    Either("hasComponents", FLAG) =>
        "$5::text IS NULL OR (jsonb_array_length(component_ids) > 0) = ($5 = 'true')",
]);
pub const CATEGORIES: List = list!(
    "catalog_admin_category_list_pages",
    "category_id",
    "display_order ASC, key ASC, category_id ASC",
    "status <> 'archived'",
    [
        Text("parentCategoryId") => "$3::text IS NULL OR parent_category_id = $3",
        Either("hierarchy", ["root", "child"]) =>
            "$4::text IS NULL OR (parent_category_id IS NULL) = ($4 = 'root')",
    ]
);
pub const REFERENCE_TYPES: List = list!("catalog_reference_types", "reference_type_id", "name ASC", [
    Text("attributeKey") => "$3::text IS NULL OR attribute_keys @> jsonb_build_array($3)",
]);
pub const REFERENCE_RECORDS: List = list!(
    "catalog_reference_records",
    "reference_record_id",
    "name ASC",
    [
        Text("typeKey") => "$3::text IS NULL OR type_key = $3",
        Text("relationshipType") => "$4::text IS NULL OR relationships @> jsonb_build_array(jsonb_build_object('relationshipType', $4))",
        Text("relatedReferenceId") => "$5::text IS NULL OR relationships @> jsonb_build_array(jsonb_build_object('referenceId', $5))",
        Text("attributeKey") => "$6::text IS NULL OR attributes ? $6",
        Beside("attributeValue", "attributeKey") =>
            "$7::text IS NULL OR attributes->>$6 ILIKE $7 ESCAPE '\\'",
    ]
);

/// `listCatalogItemIds` and `listCatalogItemBulkRows`.
pub const ITEMS: List = List {
    find: "SELECT item.catalog_item_id
     FROM catalog_admin_catalog_item_list_pages AS item
     WHERE (item.status = $1 OR ($1::text IS NULL AND item.status <> 'archived'))
       AND ($2::text IS NULL
         OR item.catalog_item_id = $11
         OR item.title ILIKE $2 ESCAPE '\\'
         OR item.subtitle ILIKE $2 ESCAPE '\\'
         OR item.tags::text ILIKE $2 ESCAPE '\\'
         OR EXISTS (
           SELECT FROM catalog_admin_catalog_item_detail_pages AS detail
           WHERE detail.catalog_item_id = item.catalog_item_id
             AND detail.description ILIKE $2 ESCAPE '\\'
         )
         OR EXISTS (
           SELECT FROM catalog_external_product_references AS source
           WHERE source.catalog_item_id = item.catalog_item_id
             AND (source.provider_key ILIKE $2 ESCAPE '\\' OR source.external_key ILIKE $2 ESCAPE '\\')
         )
         OR EXISTS (
           SELECT FROM catalog_external_catalog_item_references AS source
           WHERE source.catalog_item_id = item.catalog_item_id
             AND (source.provider_key ILIKE $2 ESCAPE '\\' OR source.external_key ILIKE $2 ESCAPE '\\')
         ))
       AND ($3::text IS NULL OR item.blueprint_id = $3)
       AND ($4::text IS NULL OR item.tags @> jsonb_build_array($4))
       AND ($5::text IS NULL OR item.language_code = $5)
       AND ($6::text IS NULL OR (item.blueprint_id IS NULL) = ($6 = 'missing'))
       AND ($7::text IS NULL
         OR EXISTS (
           SELECT FROM catalog_external_product_references AS source
           WHERE source.catalog_item_id = item.catalog_item_id AND source.provider_key = $7
         )
         OR EXISTS (
           SELECT FROM catalog_external_catalog_item_references AS source
           WHERE source.catalog_item_id = item.catalog_item_id AND source.provider_key = $7
         ))
       AND ($8::text IS NULL OR (
         EXISTS (
           SELECT FROM catalog_external_product_references AS source
           WHERE source.catalog_item_id = item.catalog_item_id
         )
         OR EXISTS (
           SELECT FROM catalog_external_catalog_item_references AS source
           WHERE source.catalog_item_id = item.catalog_item_id
         )
       ) = ($8 = 'true'))
       AND ($9::text IS NULL OR EXISTS (
         SELECT FROM catalog_admin_catalog_item_detail_pages AS detail
         WHERE detail.catalog_item_id = item.catalog_item_id
           AND (jsonb_array_length(detail.image_urls) > 0 OR jsonb_array_length(detail.product_asset_sets) > 0)
       ) = ($9 = 'true'))
       AND ($10::text IS NULL OR EXISTS (
         SELECT FROM catalog_admin_catalog_item_detail_pages AS detail
         JOIN catalog_blueprints AS blueprint ON blueprint.blueprint_id = detail.blueprint_id
         CROSS JOIN LATERAL jsonb_array_elements(blueprint.field_rules) AS rule
         WHERE detail.catalog_item_id = item.catalog_item_id
           AND (rule->>'required')::boolean IS TRUE
           AND NOT EXISTS (
             SELECT FROM jsonb_array_elements(detail.field_values) AS field_value
             WHERE field_value->>'fieldId' = rule->>'fieldId'
           )
       ) = ($10 = 'true'))
     ORDER BY item.title ASC",
    binds: &[
        Text("blueprintId"),
        Text("tag"),
        Text("language"),
        Either("blueprintState", ["missing", "assigned"]),
        Text("source"),
        Either("hasSourceReferences", FLAG),
        Either("hasImages", FLAG),
        Either("missingRequiredFields", FLAG),
        // The whole id of an item, as part of one would find nearly all.
        Text("search"),
    ],
    load: "SELECT catalog_item_id, title, status
     FROM catalog_admin_catalog_item_list_pages
     WHERE catalog_item_id = ANY($1::text[])",
};
