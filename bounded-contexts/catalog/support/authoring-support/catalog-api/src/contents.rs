//! What a sealed product holds: the lines of a container, each with the item it names and what the
//! Catalog says about it. `features/product-contents`.

use crate::{
    Refused, Stop,
    command::{Commands, conflict},
    lines::{
        Item, Known, Line, Options, as_json, canonical, fact, given_options, normalized, written,
    },
    must, sent,
    table::Row,
};
use chase_sets_api_mounts::{
    Answer, Body, Failed, Params, Query,
    rows::{self, Bind, unread},
};
use chase_sets_catalog_product_contents_runner::{
    self as runner, LOCK_SQL, RESOLVED, STREAM_PREFIX, Statement, UPSERT_SQL,
};
use chase_sets_catalog_product_selection::applicability;
use chase_sets_event_store::{
    DbError, Param, Pool, Row as Event, Session, StoreError, Type, column, fold_stream, now,
};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::{collections::HashSet, sync::LazyLock};

pub const ALL: &str = "/api/catalog/product-contents";
pub const TYPES: &str = "/api/catalog/product-contents/content-types";
pub const POLICIES: &str = "/api/catalog/product-contents/inclusion-policies";
pub const CONTAINER: &str = "/api/catalog/product-contents/containers/{id}";
pub const AUTHORING: &str = "/api/catalog/product-contents/containers/{id}/authoring";
pub const CONTAINED: &str = "/api/catalog/product-contents/contained/{id}";

const REPLACED: &str = "catalog.product-contents.replaced";
const REMOVED: &str = "catalog.product-contents.removed";
/// A container's events from one on.
const SINCE: &str = "SELECT stream_version, event_type, payload FROM event_store_events \
    WHERE stream_id = $1 AND stream_version >= $2 ORDER BY stream_version";

/// The text the read model gives for a column of time.
macro_rules! iso {
    ($column:literal) => {
        concat!(
            "to_char(",
            $column,
            r#" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "#,
            $column
        )
    };
}

const TYPE_ROWS: &str = concat!(
    "SELECT content_type_id, key, display_name, status, sort_order, ",
    "discovery_search_weight::float8 AS discovery_search_weight, ",
    iso!("updated_at"),
    " FROM catalog_product_content_types ORDER BY sort_order ASC, key ASC"
);
const POLICY_ROWS: &str = concat!(
    "SELECT inclusion_policy_id, key, display_name, status, sort_order, ",
    iso!("updated_at"),
    " FROM catalog_product_content_inclusion_policies ORDER BY sort_order ASC, key ASC"
);

macro_rules! line_rows {
    ($column:literal) => {
        concat!(
            "SELECT line_id, container_catalog_item_id, container_selected_options, ",
            "container_product_id, contained_catalog_item_id, contained_selected_options, ",
            "contained_product_id, quantity, content_type_id, content_type_display_name, ",
            "content_type_discovery_search_weight::float8 AS content_type_discovery_search_weight, ",
            "inclusion_policy_id, inclusion_policy_display_name, provenance, resolution_status, ",
            "target_lifecycle_status, resolved_fact_hash, resolver_version, ",
            iso!("resolved_at"),
            ", ",
            iso!("updated_at"),
            " FROM catalog_resolved_product_contents WHERE ",
            $column,
            " = $1 ORDER BY content_type_id ASC, line_id ASC"
        )
    };
}

const LINES_IN: &str = line_rows!("container_catalog_item_id");
const LINES_WITH: &str = line_rows!("contained_catalog_item_id");

/// Every product that is in another one, and the one it is in.
const EDGES: &str = "SELECT container_catalog_item_id, container_product_id, contained_catalog_item_id, contained_product_id FROM catalog_resolved_product_contents WHERE contained_catalog_item_id IS NOT NULL";
/// `loadCatalogProductRow`, for several items.
const ITEMS: &str = "SELECT item.catalog_item_id, item.status, COALESCE(blueprint.dimension_rules, '[]'::jsonb) AS dimension_rules, COALESCE(blueprint.canonical_dimension_order, '[]'::jsonb) AS canonical_dimension_order FROM catalog_items AS item LEFT JOIN catalog_blueprints AS blueprint ON blueprint.blueprint_id = item.blueprint_id WHERE item.catalog_item_id = ANY($1::text[])";

const PLACES: &str =
    "($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, now())";
const TEXT_PLACES: &str = "($1, $2, $3::text::jsonb, $4, $5, $6::text::jsonb, $7, $8::text::integer, $9, $10::text::jsonb, $11::text::numeric, $12, $13::text::jsonb, $14::text::jsonb, $15, $16, $17, $18::text::integer, $19::text::timestamptz, now())";
/// The projection's own statement. It binds every value as text, and a session says so.
static UPSERT: LazyLock<String> = LazyLock::new(|| UPSERT_SQL.replacen(PLACES, TEXT_PLACES, 1));

/// Answers a read. None for a rule that is not one.
pub async fn read(
    db: &Pool,
    path: &str,
    params: &Params,
    query: &Query,
) -> Result<Option<Answer>, Stop> {
    let id = params.get("id");
    Ok(Some(Answer::ok(match path {
        TYPES | POLICIES | CONTAINER | CONTAINED => listed(db, path, id).await?,
        AUTHORING => {
            let given = query.decoded("containerSelectedOptions");
            authoring(db, id, given.map(Value::from).as_ref()).await?
        }
        _ => return Ok(None),
    })))
}

/// The list one of these paths has.
pub async fn listed(db: &Pool, path: &str, id: &str) -> Result<Value, Failed> {
    let items = match path {
        TYPES => types(db).await?,
        POLICIES => policies(db).await?,
        CONTAINER => lines(db, LINES_IN, id).await?,
        _ => lines(db, LINES_WITH, id).await?,
    };
    let count = items.len();
    Ok(json!({ "items": items, "total": count, "count": count }))
}

/// What a container was last said to hold with the options that are given.
pub async fn authoring(db: &Pool, id: &str, given: Option<&Value>) -> Result<Value, Stop> {
    Ok(look(db, id, given_options(given)?).await?.snapshot())
}

async fn types(db: &Pool) -> Result<Vec<Value>, Failed> {
    let rows = rows::all(db, TYPE_ROWS, &[]).await?;
    let read = rows.into_iter().map(|mut row| {
        let weight = sent::as_written(&row["discovery_search_weight"]);
        row.insert("discovery_search_weight".into(), weight);
        named(row)
    });
    Ok(read.collect())
}

async fn policies(db: &Pool) -> Result<Vec<Value>, Failed> {
    let rows = rows::all(db, POLICY_ROWS, &[]).await?;
    Ok(rows.into_iter().map(named).collect())
}

fn named(mut row: Row) -> Value {
    let name = text_map(&row["display_name"]);
    row.insert("display_name".into(), name);
    row.into()
}

async fn lines(db: &Pool, sql: &str, id: &str) -> Result<Vec<Value>, Failed> {
    let rows = rows::all(db, sql, &[Bind::Text(id)]).await?;
    Ok(rows.iter().map(line).collect())
}

/// `resolvedProductContentRowFromDb`
fn line(row: &Row) -> Value {
    let policy = &row["inclusion_policy_display_name"];
    json!({
        "lineId": row["line_id"],
        "containerCatalogItemId": row["container_catalog_item_id"],
        "containerSelectedOptions": stored_options(&row["container_selected_options"]),
        "containerProductId": row["container_product_id"],
        "containedCatalogItemId": row["contained_catalog_item_id"],
        "containedSelectedOptions": stored_options(&row["contained_selected_options"]),
        "containedProductId": row["contained_product_id"],
        "quantity": row["quantity"],
        "contentTypeId": row["content_type_id"],
        "contentTypeDisplayName": text_map(&row["content_type_display_name"]),
        "contentTypeDiscoverySearchWeight": sent::as_written(&row["content_type_discovery_search_weight"]),
        "inclusionPolicyId": row["inclusion_policy_id"],
        "inclusionPolicyDisplayName": if policy.is_null() { Value::Null } else { text_map(policy) },
        "provenance": if is_object(&row["provenance"]) { row["provenance"].clone() } else { json!({}) },
        "resolutionStatus": row["resolution_status"],
        "targetLifecycleStatus": row["target_lifecycle_status"],
        "resolvedFactHash": row["resolved_fact_hash"],
        "resolverVersion": row["resolver_version"],
        "resolvedAt": row["resolved_at"],
        "updatedAt": row["updated_at"],
    })
}

/// `typeof value === "object"`, which a list is too.
fn is_object(value: &Value) -> bool {
    value.is_object() || value.is_array()
}

fn text_map(stored: &Value) -> Value {
    if is_object(stored) {
        return stored.clone();
    }
    json!({ "defaultLocale": "en", "values": {} })
}

/// `selectedOptionsFromUnknown`
fn stored_options(stored: &Value) -> Value {
    if stored.is_null() {
        return Value::Null;
    }
    let entries = stored.as_array().into_iter().flatten();
    let options = entries.filter_map(|entry| {
        let dimension = entry.get("dimensionId")?.as_str()?;
        let option = entry.get("optionId")?.as_str()?;
        Some(json!({ "dimensionId": dimension, "optionId": option }))
    });
    options.collect()
}

/// A container and a choice of its options as their stream has them.
struct Seen {
    container: String,
    options: Options,
    version: i64,
    retained: Option<Retained>,
    /// Whether a fact after the retained one says of its options what nobody can read.
    is_unread: bool,
}

/// The last fact about the same choice of options, and its version.
struct Retained {
    fact: Map<String, Value>,
    version: i64,
}

impl Seen {
    fn new(container: String, options: Options) -> Self {
        Self {
            container,
            options,
            version: 0,
            retained: None,
            is_unread: false,
        }
    }

    /// The next event of the container: `readProductContentsAuthoringState`.
    fn take(&mut self, kind: &str, payload: &Value) {
        self.version += 1;
        if kind != RESOLVED {
            return;
        }
        match retained_options(payload.get("containerSelectedOptions")) {
            None => self.is_unread = true,
            Some(options) if options == self.options => {
                if let Value::Object(fact) = payload {
                    let (fact, version) = (fact.clone(), self.version);
                    self.retained = Some(Retained { fact, version });
                    self.is_unread = false;
                }
            }
            Some(_) => {}
        }
    }

    /// What was seen, once the last event is `version`. None may be missing before it.
    fn until(self, version: i64) -> Result<Self, StoreError> {
        if self.is_unread || self.version != version {
            return Err(StoreError::History);
        }
        Ok(self)
    }

    fn snapshot(&self) -> Value {
        let lines = self.retained.as_ref().map(|retained| &retained.fact);
        let lines = lines.and_then(|fact| fact.get("lines"));
        let lines = lines.filter(|lines| !lines.is_null()).cloned();
        json!({
            "containerCatalogItemId": self.container,
            "containerSelectedOptions": as_json(self.options.as_deref()),
            "lines": lines.unwrap_or_else(|| json!([])),
            "version": self.version,
        })
    }
}

/// The options a stored fact is about. None when they cannot be read.
fn retained_options(said: Option<&Value>) -> Option<Options> {
    match said {
        None | Some(Value::Null) => Some(None),
        Some(said) => normalized(Some(written(said.as_array()?)?)).ok(),
    }
}

async fn look(db: &Pool, container: &str, options: Options) -> Result<Seen, Stop> {
    let options = normalized(options)?;
    let container = js::trim(container);
    must(
        !container.is_empty(),
        "Product Contents require a container Catalog Item.",
    )?;
    let stream = format!("{STREAM_PREFIX}{container}");
    let mut seen = Seen::new(container.to_owned(), options);
    let mut db = db.session().await?;
    let version = fold_stream(&mut db, &stream, |kind, payload| {
        seen.take(kind, payload);
        Ok::<_, StoreError>(())
    });
    let version = version.await??;
    Ok(seen.until(version)?)
}

/// What a caller wants a container to hold.
struct Wanted {
    container: String,
    options: Options,
    lines: Vec<Line>,
    version: i64,
}

impl Wanted {
    fn sent(id: &str, body: &Value, removes: bool) -> Result<Self, Refused> {
        let lines = body.get("lines").filter(|_| !removes);
        let lines = lines.and_then(Value::as_array).into_iter().flatten();
        Ok(Self {
            container: sent::id(Some(id), "cat", "containerCatalogItemId")?,
            options: given_options(body.get("containerSelectedOptions"))?,
            lines: lines.map(Line::sent).collect::<Result<_, _>>()?,
            version: expected(body.get("expectedVersion"))?,
        })
    }
}

/// `toExpectedVersion`
fn expected(sent: Option<&Value>) -> Result<i64, Refused> {
    let told = "Product Contents expectedVersion must be a non-negative safe integer.";
    let version = sent.and_then(sent::version);
    version.ok_or_else(|| Refused(told.into()))
}

/// Carries out the command behind a rule. None for a rule that is not about contents.
pub async fn command(
    commands: &Commands<'_>,
    rule: (&str, &str),
    params: &Params,
    body: Body,
) -> Result<Option<Answer>, Stop> {
    let event = match rule {
        ("PUT", CONTAINER) => REPLACED,
        ("DELETE", CONTAINER) => REMOVED,
        _ => return Ok(None),
    };
    // A body that is not JSON is read as one that says nothing.
    let body = sent::any(body).await?.unwrap_or_default();
    let wanted = Wanted::sent(params.get("id"), &body, event == REMOVED)?;
    Ok(Some(replace(commands, wanted, event).await?))
}

/// `replaceProductContents`
async fn replace(
    commands: &Commands<'_>,
    wanted: Wanted,
    event: &'static str,
) -> Result<Answer, Stop> {
    let seen = look(commands.db, &wanted.container, wanted.options).await?;
    if wanted.version != seen.version {
        let told = "Product Contents changed since the authoring snapshot.";
        return Err(Stop::Told(conflict(told)));
    }
    // The projection stops at such an id, so it is refused before there is an event with one.
    let options = seen.options.iter().flatten();
    let is_plain = |id: &str| id.bytes().all(|byte| (0x20..=0x7e).contains(&byte));
    must(
        options.clone().all(|one| is_plain(&one.dimension_id)),
        "A dimensionId is written in printable ASCII.",
    )?;

    let fact = resolved(commands.db, &wanted.lines, &seen).await?;
    if let Some(retained) = seen.retained
        && identity(&retained.fact) == identity(&fact)
    {
        let statements = runner::statements(&retained.fact).map_err(|_| StoreError::History)?;
        save(commands.db, &retained.fact, retained.version, &statements).await?;
        return Ok(answer(retained.fact, seen.version));
    }

    // Nothing that can be known before the append is left to go wrong after it.
    let statements = runner::statements(&fact).map_err(|_| unread())?;
    let count = fact["lines"].as_array().map_or(0, Vec::len);
    let said = json!({
        "containerCatalogItemId": fact["containerCatalogItemId"],
        "containerSelectedOptions": fact["containerSelectedOptions"],
        "lineCount": count,
    });
    let events = [(event, said), (RESOLVED, fact.clone().into())];
    let stream = format!("{STREAM_PREFIX}{}", seen.container);
    // This command has no receipt: it writes the rows it changes itself.
    commands.append(&stream, seen.version, events).await?;
    let version = seen.version + 2;
    save(commands.db, &fact, version, &statements).await?;
    Ok(answer(fact, version))
}

fn answer(mut fact: Map<String, Value>, version: i64) -> Answer {
    fact.insert("version".into(), version.into());
    Answer::ok(fact.into())
}

/// What a fact says, whenever it was resolved: `productContentsContentIdentity`.
fn identity(fact: &Map<String, Value>) -> String {
    let mut content = fact.clone();
    content.retain(|name, _| name != "resolvedAt" && name != "resolvedFactHash");
    canonical(&content.into())
}

/// `buildResolvedFact`
async fn resolved(db: &Pool, lines: &[Line], seen: &Seen) -> Result<Map<String, Value>, Stop> {
    let contained = lines.iter().filter_map(|line| line.item.as_deref());
    let mut ids: Vec<&str> = contained.chain([seen.container.as_str()]).collect();
    ids.sort_unstable();
    ids.dedup();
    let items = rows::all(db, ITEMS, &[Bind::Texts(&ids)]).await?;
    let items = items.into_iter().map(|row| {
        let item: Item = rows::read(row.into())?;
        Ok((item.catalog_item_id.clone(), item))
    });
    let mut known = Known {
        items: items.collect::<Result<_, Failed>>()?,
        ..Known::default()
    };
    let container = known.items.get(&seen.container);
    let container = container
        .ok_or_else(|| Refused("Product Contents container Catalog Item was not found.".into()))?;
    must(
        container.status != "removed",
        "Product Contents container cannot be a removed draft.",
    )?;

    // What a container was said to hold can be cleared after its rules have changed.
    let cleared = seen.retained.as_ref().filter(|_| lines.is_empty());
    let mut options = Vec::new();
    for line in lines {
        options.extend(normalized(line.options.clone())?.into_iter().flatten());
    }
    if cleared.is_none() {
        options.extend(seen.options.iter().flatten().cloned());
    }
    let mut named = HashSet::new();
    options.retain(|one| named.insert((one.dimension_id.clone(), one.option_id.clone())));
    let rules = applicability(&mut db.session().await?, &options).await?;
    known.applicability =
        rules.ok_or_else(|| Refused("Invalid Product Contents option applicability.".into()))?;
    if !lines.is_empty() {
        known.types = active(types(db).await?);
        known.policies = active(policies(db).await?);
    }
    if lines.iter().any(|line| line.item.is_some()) {
        let edges = rows::all(db, EDGES, &[]).await?.into_iter();
        let edges = edges.map(|row| rows::read(row.into()));
        known.edges = edges.collect::<Result<_, _>>()?;
    }
    let cleared = cleared.map(|retained| retained.fact.get("containerProductId"));
    let cleared = cleared.map(|product| product.cloned().unwrap_or_default());
    let container = (seen.container.as_str(), seen.options.as_deref());
    Ok(fact(container, cleared, lines, &known, &now())?)
}

fn active(rows: Vec<Value>) -> Vec<Value> {
    let rows = rows.into_iter();
    rows.filter(|row| row["status"] == "active").collect()
}

/// `replaceResolvedProductContents`: writes the lines of a fact unless a newer one is stored.
async fn save(
    db: &Pool,
    fact: &Map<String, Value>,
    version: i64,
    statements: &[Statement],
) -> Result<(), Stop> {
    let mut db = db.session().await?;
    db.begin().await?;
    let saved = rewrite(&mut db, fact, version, statements).await;
    if saved.is_ok() {
        db.commit().await?;
    } else {
        // A connection that cannot roll back is closed, which does.
        let _ = db.rollback().await;
    }
    saved
}

async fn rewrite(
    db: &mut Session,
    fact: &Map<String, Value>,
    version: i64,
    statements: &[Statement],
) -> Result<(), Stop> {
    let target = runner::target(fact).map_err(|_| StoreError::History)?;
    db.query(LOCK_SQL, &[(&target.lock, Type::TEXT)]).await?;
    // The fact was stored at `version`, so none before it can be the last about these options.
    let params: [Param<'_>; 2] = [(&target.stream, Type::TEXT), (&version, Type::INT8)];
    let history = db.query(SINCE, &params).await?;
    let event = |row: &Event| -> Result<_, DbError> {
        Ok(runner::Stored {
            version: column(row, 0)?,
            kind: column(row, 1)?,
            payload: column(row, 2)?,
        })
    };
    let history: Vec<_> = history.iter().map(event).collect::<Result<_, _>>()?;
    if !runner::writes(&target, &history, version).map_err(|_| StoreError::History)? {
        return Ok(());
    }
    for statement in statements {
        let sql = match statement.sql {
            UPSERT_SQL => UPSERT.as_str(),
            sql => sql,
        };
        let values = statement.values.iter();
        let values: Vec<Param<'_>> = values.map(|value| (value as _, Type::TEXT)).collect();
        db.execute(sql, &values).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(entries: &[(&str, &str)]) -> Value {
        let entries = entries.iter();
        let entries = entries
            .map(|(dimension, option)| json!({ "dimensionId": dimension, "optionId": option }));
        entries.collect()
    }

    fn seen(asked: Value, history: &[(&str, Value)]) -> Result<Seen, StoreError> {
        let options = retained_options(Some(&asked)).unwrap();
        let mut seen = Seen::new("cat_1".into(), options);
        for (kind, payload) in history {
            seen.take(kind, payload);
        }
        seen.until(history.len() as i64)
    }

    #[test]
    fn a_container_is_seen_by_the_last_fact_about_the_same_options() {
        let pack = options(&[("dim_b", "chc_1"), ("dim_a", "chc_2")]);
        let same = options(&[("dim_a", " chc_2 "), ("dim_b", "chc_1"), ("dim_c", " ")]);
        let fact = |options: &Value, line: &str| json!({ "containerSelectedOptions": options, "lines": [line] });
        let history = [
            (REPLACED, json!({})),
            (RESOLVED, fact(&pack, "a")),
            (REPLACED, json!({})),
            (RESOLVED, fact(&Value::Null, "b")),
        ];
        for (asked, line, version) in [(same.clone(), "a", 2), (Value::Null, "b", 4)] {
            let seen = seen(asked, &history).unwrap();
            assert_eq!(seen.snapshot()["lines"], json!([line]));
            assert_eq!(seen.snapshot()["version"], 4);
            assert_eq!(seen.retained.unwrap().version, version);
        }
        // No options is one product, and saying nothing about them is all of them.
        let none = seen(json!([]), &history).unwrap();
        assert!(none.retained.is_none());
        assert_eq!(
            none.snapshot().to_string(),
            r#"{"containerCatalogItemId":"cat_1","containerSelectedOptions":[],"lines":[],"version":4}"#
        );
        // A fact that cannot be read matters only to who has to look past it.
        let mut history = history.to_vec();
        history.insert(2, (RESOLVED, fact(&json!([{}]), "c")));
        assert!(seen(Value::Null, &history).is_ok());
        assert_eq!(seen(same, &history).err(), Some(StoreError::History));
        // Nor is a history whole that is shorter than its last event says.
        let seen = Seen::new("cat_1".into(), None);
        assert_eq!(seen.until(1).err(), Some(StoreError::History));
    }

    #[test]
    fn a_version_is_a_whole_number_javascript_keeps() {
        assert_eq!(expected(Some(&json!(0))), Ok(0));
        assert_eq!(expected(Some(&json!(7.0))), Ok(7));
        let most = 9_007_199_254_740_991_i64;
        assert_eq!(expected(Some(&json!(most))), Ok(most));
        let told = "Product Contents expectedVersion must be a non-negative safe integer.";
        for none in [
            json!(null),
            json!("1"),
            json!(-1),
            json!(0.5),
            json!(most + 1),
            json!(true),
        ] {
            assert_eq!(expected(Some(&none)), Err(Refused(told.into())), "{none}");
        }
        assert!(expected(None).is_err());
    }

    #[test]
    fn a_removal_says_nothing_about_lines() {
        let body = json!({ "expectedVersion": 1, "lines": [{ "containedCatalogItemId": "x" }] });
        assert!(Wanted::sent("cat_1", &body, true).unwrap().lines.is_empty());
        let refused = Wanted::sent("cat_1", &body, false).err().unwrap();
        assert_eq!(refused.0, "containedCatalogItemId must start with cat_.");
    }

    #[test]
    fn a_fact_is_the_same_whenever_it_was_resolved() {
        let fact = |fact: Value| fact.as_object().unwrap().clone();
        let one = fact(
            json!({ "resolvedAt": "a", "lines": [{ "a": 1, "b": 2 }], "resolvedFactHash": "x" }),
        );
        let same = fact(json!({ "lines": [{ "b": 2.0, "a": 1 }], "resolvedAt": "b" }));
        assert_eq!(identity(&one), identity(&same));
        let other = fact(json!({ "lines": [{ "b": 3, "a": 1 }] }));
        assert_ne!(identity(&one), identity(&other));
    }

    #[test]
    fn a_row_is_told_as_the_line_it_is() {
        let row = json!({
            "container_selected_options": null, "contained_selected_options": [{ "dimensionId": "dim_1", "optionId": "chc_1", "more": 1 }, null, { "dimensionId": 1 }],
            "content_type_display_name": "x", "content_type_discovery_search_weight": 2.0,
            "inclusion_policy_display_name": null, "provenance": 7,
        });
        let mut row = row.as_object().unwrap().clone();
        for name in [
            "line_id",
            "container_catalog_item_id",
            "container_product_id",
            "contained_catalog_item_id",
            "contained_product_id",
            "quantity",
            "content_type_id",
            "inclusion_policy_id",
            "resolution_status",
            "target_lifecycle_status",
            "resolved_fact_hash",
            "resolver_version",
            "resolved_at",
            "updated_at",
        ] {
            row.insert(name.into(), name.into());
        }
        let told = line(&row);
        assert_eq!(told["containerSelectedOptions"], Value::Null);
        let kept = options(&[("dim_1", "chc_1")]);
        assert_eq!(told["containedSelectedOptions"], kept);
        let nameless = json!({ "defaultLocale": "en", "values": {} });
        assert_eq!(told["contentTypeDisplayName"], nameless);
        assert_eq!(told["contentTypeDiscoverySearchWeight"].to_string(), "2");
        assert_eq!(told["inclusionPolicyDisplayName"], Value::Null);
        assert_eq!(told["provenance"], json!({}));
        assert_eq!(told["resolvedAt"], "resolved_at");
        assert_eq!(told.as_object().unwrap().len(), 20);
    }

    #[test]
    fn the_projections_statement_takes_text() {
        assert_eq!(UPSERT_SQL.matches(PLACES).count(), 1);
        assert_eq!(UPSERT.matches(TEXT_PLACES).count(), 1);
        for at in 1..=19 {
            assert_eq!(
                UPSERT.matches(&format!("${at}")).count(),
                UPSERT_SQL.matches(&format!("${at}")).count()
            );
        }
    }
}
