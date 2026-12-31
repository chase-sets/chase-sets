use crate::history::{self, Blueprint, Event, Item, ItemReference, ProductReference, References};
use crate::identity::{self, Alias, Identity, PUBLISHABLE, ReferenceEvent, Resolver, Template};
use crate::pages::{self, Binds, Names};
use crate::sql::*;
use crate::{
    ALIAS_RESOLVED, Action, CHUNK, Collation, Dependents, ITEM_CHANGED, MAX_REFERENCE_DEPTH,
    OWNED_TABLES, PROJECTION, REPLAY, STREAM_PREFIXES, Stop, TEMPLATE_CHANGED, TRUNCATE,
    invalidation, plan, repeats, unique,
};
use bytes::BytesMut;
use chase_sets_catalog_reference_data_runner::catalog_topic;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay, js,
    postgres::{
        self, Handler, Projection,
        realtime::{self, Patch},
    },
    recovery::Reset,
};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
};
use tokio_postgres::{
    Row,
    types::{Format, FromSql, IsNull, ToSql, Type, to_sql_checked},
};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(AdminItems, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(AdminItems, endpoints, owner).await
}

/// One leased step of the group's truncating reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(AdminItems, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(AdminItems, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

const PARENT_PARAMS: [Type; 10] = [
    Type::TEXT,
    Type::TEXT,
    Type::JSONB,
    Type::TEXT,
    Type::JSONB,
    Type::TEXT,
    Type::JSONB,
    Type::TEXT,
    Type::TIMESTAMPTZ,
    Type::INT8,
];
const LIST_PARAMS: [Type; 15] = [
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TIMESTAMPTZ_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TIMESTAMPTZ_ARRAY,
    Type::INT8_ARRAY,
];
const DETAIL_PARAMS: [Type; 24] = [
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TIMESTAMPTZ_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TIMESTAMPTZ_ARRAY,
    Type::INT8_ARRAY,
];
const IDENTITY_PARAMS: [Type; 12] = [
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::INT4_ARRAY,
    Type::TIMESTAMPTZ_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
];

/// The placeholder types of a statement this port runs.
fn params(sql: &str) -> Option<&'static [Type]> {
    Some(match sql {
        PARENT_SQL => &PARENT_PARAMS,
        LIST_UPSERT_SQL => &LIST_PARAMS,
        DETAIL_UPSERT_SQL => &DETAIL_PARAMS,
        PERSIST_IDENTITIES_SQL => &IDENTITY_PARAMS,
        ENQUEUE_SQL => {
            &const {
                [
                    Type::TEXT_ARRAY,
                    Type::TEXT,
                    Type::TEXT,
                    Type::TEXT,
                    Type::TIMESTAMPTZ,
                ]
            }
        }
        ALL_ITEMS_SQL | TEMPLATES_SQL => &[],
        REMOVE_LIST_PAGE_SQL | REMOVE_DETAIL_PAGE_SQL | BY_BLUEPRINT_SQL => &const { [Type::TEXT] },
        BY_FIELD_SQL | BY_CATEGORY_SQL => &const { [Type::JSONB] },
        ITEM_HISTORY_SQL => &const { [Type::TEXT, Type::INT8] },
        ITEM_ALIASES_SQL | REFERENCE_ALIASES_SQL => &const { [Type::TEXT_ARRAY, Type::TEXT_ARRAY] },
        PAGE_VERSIONS_SQL
        | DELETE_LIST_PAGES_SQL
        | DELETE_DETAIL_PAGES_SQL
        | BY_REFERENCES_SQL
        | RELATED_REFERENCES_SQL
        | FIELD_KEYS_SQL
        | BLUEPRINT_NAMES_SQL
        | FIELD_NAMES_SQL
        | CATEGORY_NAMES_SQL
        | ITEMS_SQL
        | ITEM_FIELD_VALUES_SQL
        | PRODUCT_REFERENCES_SQL
        | ITEM_REFERENCES_SQL
        | PAGE_REFERENCES_SQL
        | REFERENCE_HISTORY_SQL => &const { [Type::TEXT_ARRAY] },
        _ => return None,
    })
}

/// One value sent in text format, as node-postgres sends every bind: a text,
/// JSON text for jsonb, a time's or number's text, or an array's literal.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(
            *ty,
            Type::TEXT
                | Type::JSONB
                | Type::TIMESTAMPTZ
                | Type::INT8
                | Type::TEXT_ARRAY
                | Type::TIMESTAMPTZ_ARRAY
                | Type::INT8_ARRAY
                | Type::INT4_ARRAY
        )
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, DriverError> {
        Ok(match self.0 {
            None => IsNull::Yes,
            Some(text) => {
                out.extend_from_slice(text.as_bytes());
                IsNull::No
            }
        })
    }
    to_sql_checked!();
}

/// node-postgres's array literal: every element quoted, NULL bare.
fn literal<'a>(elements: impl IntoIterator<Item = Option<&'a str>>) -> String {
    let mut out = String::from("{");
    for (at, element) in elements.into_iter().enumerate() {
        if at > 0 {
            out.push(',');
        }
        match element {
            None => out.push_str("NULL"),
            Some(text) => {
                out.push('"');
                for c in text.chars() {
                    if matches!(c, '"' | '\\') {
                        out.push('\\');
                    }
                    out.push(c);
                }
                out.push('"');
            }
        }
    }
    out.push('}');
    out
}

fn list<T: AsRef<str>>(elements: &[T]) -> String {
    literal(elements.iter().map(|element| Some(element.as_ref())))
}

/// The rows' columns, each as an array literal.
fn columns(rows: &[Binds]) -> Vec<Option<String>> {
    let width = rows.first().map_or(0, Vec::len);
    (0..width)
        .map(|column| Some(literal(rows.iter().map(|row| row[column].as_deref()))))
        .collect()
}

/// A throw in the incumbent quarantines the stream on both sides. A row the
/// incumbent's page read refuses itself, or a shape this port does not
/// follow, stalls the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::Unported(_) => Error::State,
    }
}

struct AdminItems;
impl Projection for AdminItems {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(action) = plan(row).map_err(stopped)? else {
            return Ok(());
        };
        run(handler, row, action).await?;
        // The fact's wrapper records its patch after the handler, in the
        // same transaction, whatever the handler wrote.
        let (key, topic, patch) = invalidation(row);
        let topics = [topic];
        realtime::record_with(
            handler,
            &Patch {
                source_global_position: row.position,
                projection_name: PROJECTION,
                patch_key: &key,
                topics: &topics,
                recorded_at: &row.recorded_at,
                patch: &patch,
            },
            catalog_topic,
        )
        .await
    }
    fn leaves(&self, row: &Fact, next: &Fact) -> bool {
        repeats(row, next)
    }
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
}

async fn run(handler: &Handler<'_>, row: &Fact, action: Action) -> Result<(), Error> {
    match action {
        Action::Created { id, parent } => {
            execute(handler, PARENT_SQL, &parent).await?;
            refresh_ids(handler, row, vec![id], ITEM_CHANGED).await
        }
        Action::Aliases(id) => refresh_ids(handler, row, vec![id], ALIAS_RESOLVED).await,
        Action::Item { id, enqueue } => {
            if enqueue {
                queue(handler, row, std::slice::from_ref(&id), ITEM_CHANGED).await?;
            }
            // The item's next fact, in this same transaction, refreshes them again.
            if handler.may_leave() {
                return Ok(());
            }
            from_history(handler, row, &id).await
        }
        Action::Removed(id) => {
            let id = [Some(id)];
            execute(handler, REMOVE_LIST_PAGE_SQL, &id).await?;
            execute(handler, REMOVE_DETAIL_PAGE_SQL, &id).await
        }
        Action::Templates => {
            let items = ids(handler, ALL_ITEMS_SQL, &[]).await?;
            queue(handler, row, &items, TEMPLATE_CHANGED).await
        }
        Action::Dependents(dependents, reason) => {
            let items = match dependents {
                Dependents::Blueprint(id) => ids(handler, BY_BLUEPRINT_SQL, &[Some(id)]).await?,
                Dependents::Category(contains) => {
                    ids(handler, BY_CATEGORY_SQL, &[Some(contains)]).await?
                }
                Dependents::Field(contains) => {
                    ids(handler, BY_FIELD_SQL, &[Some(contains)]).await?
                }
                Dependents::Reference(id) => by_reference(handler, id.as_deref()).await?,
            };
            refresh_ids(handler, row, items, reason).await
        }
    }
}

/// A value and the type its placeholder has to have.
pub type Bind<'a> = (&'a (dyn ToSql + Sync), Type);

/// Where an item's display identity is resolved from: a group's or a job's
/// transaction, or whatever else reads Catalog's tables.
pub trait Rows {
    fn rows(
        &self,
        sql: &'static str,
        binds: &[Bind<'_>],
    ) -> impl Future<Output = Result<Vec<Row>, Error>>;
}

impl Rows for Handler<'_> {
    /// Refuses a placeholder of another type.
    async fn rows(&self, sql: &'static str, binds: &[Bind<'_>]) -> Result<Vec<Row>, Error> {
        let stmt = self.prepare(sql).await?;
        if !stmt.params().iter().eq(binds.iter().map(|(_, ty)| ty)) {
            return Err(Error::State);
        }
        let values: Vec<_> = binds.iter().map(|(value, _)| *value).collect();
        self.query(&stmt, &values).await
    }
}

/// Runs a statement this port has with text binds.
async fn rows(
    source: &impl Rows,
    sql: &'static str,
    binds: &[Option<String>],
) -> Result<Vec<Row>, Error> {
    let types = params(sql).filter(|types| types.len() == binds.len());
    let types = types.ok_or(Error::State)?;
    let texts: Vec<_> = binds.iter().map(|v| TextBind(v.as_deref())).collect();
    let typed = texts.iter().zip(types);
    let binds: Vec<Bind<'_>> = typed.map(|(text, ty)| (text as _, ty.clone())).collect();
    source.rows(sql, &binds).await
}

/// Runs a write with text binds, refusing a placeholder of another type.
async fn execute(
    handler: &Handler<'_>,
    sql: &'static str,
    binds: &[Option<String>],
) -> Result<(), Error> {
    let stmt = handler.prepare(sql).await?;
    if Some(stmt.params()) != params(sql) || stmt.params().len() != binds.len() {
        return Err(Error::State);
    }
    let binds: Vec<_> = binds.iter().map(|v| TextBind(v.as_deref())).collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|bind| bind as _).collect();
    handler.execute(&stmt, &refs).await.map(drop)
}

/// A column, refusing one of another type.
fn get<'a, T: FromSql<'a>>(row: &'a Row, column: usize) -> Result<T, Error> {
    row.try_get(column).map_err(|_| Error::Database)
}

/// A jsonb column read as text.
fn json(row: &Row, column: usize) -> Result<serde_json::Value, Error> {
    history::json(get(row, column)?).map_err(stopped)
}

/// A time's text, refusing one whose ISO text the incumbent writes otherwise.
fn time(row: &Row, column: usize) -> Result<String, Error> {
    if get::<Option<bool>>(row, column + 1)? != Some(true) {
        return Err(Error::State);
    }
    get(row, column)
}

/// The first column of a statement's rows.
async fn ids(
    handler: &Handler<'_>,
    sql: &'static str,
    binds: &[Option<String>],
) -> Result<Vec<String>, Error> {
    rows(handler, sql, binds)
        .await?
        .iter()
        .map(|row| get(row, 0))
        .collect()
}

/// `loadNameMap`: a two-column map, or nothing for no ids.
async fn map<'a>(
    source: &impl Rows,
    sql: &'static str,
    keys: impl IntoIterator<Item = &'a str>,
) -> Result<HashMap<String, String>, Error> {
    let keys = unique(keys);
    if keys.is_empty() {
        return Ok(HashMap::new());
    }
    rows(source, sql, &[Some(list(&keys))])
        .await?
        .iter()
        .map(|row| Ok((get(row, 0)?, get(row, 1)?)))
        .collect()
}

/// `enqueueCatalogItemDisplayIdentityRecomputeWork`.
async fn queue(
    handler: &Handler<'_>,
    row: &Fact,
    items: &[String],
    reason: &str,
) -> Result<(), Error> {
    let items = unique(
        items
            .iter()
            .map(|id| js::trim(id))
            .filter(|id| !id.is_empty()),
    );
    if items.is_empty() {
        return Ok(());
    }
    let binds = [
        Some(list(&items)),
        Some(reason.to_owned()),
        Some(row.kind.clone()),
        Some(row.stream.clone()),
        Some(row.recorded_at.clone()),
    ];
    execute(handler, ENQUEUE_SQL, &binds).await
}

/// `findReferenceRecordIdsByRelatedReferenceGraph`, then
/// `findCatalogItemIdsByReferenceRecords`.
async fn by_reference(handler: &Handler<'_>, id: Option<&str>) -> Result<Vec<String>, Error> {
    let mut found: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut frontier = literal([id]);
    for _ in 0..MAX_REFERENCE_DEPTH {
        let related = ids(handler, RELATED_REFERENCES_SQL, &[Some(frontier)]).await?;
        let next: Vec<String> = related
            .into_iter()
            .filter(|record| seen.insert(record.clone()))
            .collect();
        frontier = list(&next);
        let done = next.is_empty();
        found.extend(next);
        if done {
            break;
        }
    }
    let records = std::iter::once(id).chain(found.iter().map(|record| Some(record.as_str())));
    ids(handler, BY_REFERENCES_SQL, &[Some(literal(records))]).await
}

/// `refreshCatalogItemIds`.
async fn refresh_ids(
    handler: &Handler<'_>,
    row: &Fact,
    items: Vec<String>,
    reason: &str,
) -> Result<(), Error> {
    queue(handler, row, &items, reason).await?;
    refresh(handler, &unique(items.iter().map(String::as_str))).await
}

/// `refreshCatalogAdminCatalogItemPagesForItems`, a chunk of items at a time.
/// The first pass makes the incumbent's checks over every item and finds the
/// reference records whose aliases every item's identity sees; the second
/// writes.
pub async fn refresh(handler: &Handler<'_>, items: &[String]) -> Result<(), Error> {
    let mut held: Vec<&String> = Vec::with_capacity(items.len());
    let mut direct: Vec<String> = Vec::new();
    for chunk in items.chunks(CHUNK) {
        let mut versions: HashMap<String, i64> = HashMap::new();
        for row in rows(handler, ITEM_FIELD_VALUES_SQL, &[Some(list(chunk))]).await? {
            versions.insert(get(&row, 0)?, get(&row, 1)?);
            let fields = history::fields(&json(&row, 2)?).map_err(stopped)?;
            direct.extend(direct_references(&fields));
        }
        let (present, missing): (Vec<&String>, Vec<&String>) =
            chunk.iter().partition(|id| versions.contains_key(*id));
        if !missing.is_empty() {
            let missing = [Some(list(&missing))];
            execute(handler, DELETE_LIST_PAGES_SQL, &missing).await?;
            execute(handler, DELETE_DETAIL_PAGES_SQL, &missing).await?;
        }
        if present.is_empty() {
            continue;
        }
        for page in rows(handler, PAGE_VERSIONS_SQL, &[Some(list(&present))]).await? {
            let (id, version): (String, i64) = (get(&page, 0)?, get(&page, 1)?);
            // The item projection has not applied a fact the page holds yet:
            // the incumbent throws a transient error and its group retries.
            if versions.get(&id).is_some_and(|item| version > *item) {
                return Err(Error::Source);
            }
        }
        held.extend(present);
    }
    if held.is_empty() {
        return Ok(());
    }
    let shared = Shared::load(handler, &direct).await?;
    let collected: HashSet<&str> = direct.iter().map(String::as_str).collect();
    for chunk in held.chunks(CHUNK) {
        let keys = [Some(list(chunk))];
        let items: Vec<Item> = rows(handler, ITEMS_SQL, &keys)
            .await?
            .iter()
            .map(item)
            .collect::<Result<_, _>>()?;
        // Another transaction deleted one since the first pass, or changed the
        // records it names: the incumbent reads the rows once.
        if items.len() != chunk.len()
            || !items
                .iter()
                .all(|item| names_only(&item.fields, &collected))
        {
            return Err(Error::Source);
        }
        let mut references: HashMap<String, References> = HashMap::new();
        for row in rows(handler, PRODUCT_REFERENCES_SQL, &keys).await? {
            let products = &mut references.entry(get(&row, 0)?).or_default().products;
            products.push(ProductReference {
                provider: get(&row, 1)?,
                external: get(&row, 2)?,
                options: json(&row, 3)?,
                updated_at: time(&row, 4)?,
            });
        }
        for row in rows(handler, ITEM_REFERENCES_SQL, &keys).await? {
            let items = &mut references.entry(get(&row, 0)?).or_default().items;
            items.push(ItemReference {
                provider: get(&row, 1)?,
                external: get(&row, 2)?,
                updated_at: time(&row, 3)?,
            });
        }
        write(handler, &shared, &items, &references).await?;
    }
    Ok(())
}

/// A row of `ITEMS_SQL`.
fn item(row: &Row) -> Result<Item, Error> {
    Ok(Item {
        id: get(row, 0)?,
        language: get(row, 1)?,
        title_i18n: json(row, 2)?,
        title: get(row, 3)?,
        subtitle_i18n: json(row, 4)?,
        subtitle: get(row, 5)?,
        description_i18n: json(row, 6)?,
        description: get(row, 7)?,
        blueprint: get::<Option<String>>(row, 8)?.map_or(Blueprint::Null, Blueprint::Id),
        status: get(row, 9)?,
        fields: history::fields(&json(row, 10)?).map_err(stopped)?,
        categories: crate::strings(&json(row, 11)?),
        tags: json(row, 12)?,
        image_urls: json(row, 13)?,
        product_asset_sets: json(row, 14)?,
        image_fallback: json(row, 15)?,
        updated_at: time(row, 16)?,
        version: get(row, 18)?,
    })
}

/// `enqueueItemAndRefreshFromEvent`'s refresh: the item as its stream leaves
/// it at this fact, which the item's own row may not hold yet.
async fn from_history(handler: &Handler<'_>, row: &Fact, id: &str) -> Result<(), Error> {
    let binds = [Some(row.stream.clone()), Some(row.version.to_string())];
    let events: Vec<Event> = rows(handler, ITEM_HISTORY_SQL, &binds)
        .await?
        .iter()
        .map(|event| {
            Ok(Event {
                id: get(event, 0)?,
                kind: get(event, 1)?,
                payload: json(event, 2)?,
                version: get(event, 3)?,
            })
        })
        .collect::<Result<_, Error>>()?;
    let collation = Collation::new().map_err(stopped)?;
    let at = |fact: &Fact| {
        let version = usize::try_from(fact.version).unwrap_or(usize::MAX);
        let events = events.get(..version).unwrap_or(&events);
        history::item(
            events,
            id,
            &fact.id,
            fact.version,
            &fact.recorded_at,
            collation,
        )
        .map_err(stopped)
    };
    let last = at(row)?;
    let left = handler.left().iter().map(at).collect::<Result<Vec<_>, _>>();
    let mut versions = left.map_err(alone)?.into_iter().chain([last]).peekable();
    while let Some((item, references)) = versions.next() {
        let later = versions.peek().map(|(later, _)| later);
        // Only a record that an item names can refuse one version of it and not the
        // next. So a version is passed over while the next still names its records.
        if later.is_some_and(|later| named(&item).is_subset(&named(later))) {
            continue;
        }
        let refreshed = refresh_item(handler, item, references).await;
        match later {
            Some(_) => refreshed.map_err(alone)?,
            None => refreshed?,
        }
    }
    Ok(())
}

/// Rejects the page, not this fact, for a fact that left its refresh to this one:
/// each then runs in a transaction of its own and answers for itself.
fn alone(error: Error) -> Error {
    match error {
        Error::Handler => Error::State,
        error => error,
    }
}

/// Every record an item's field values name, for its identity or its pages.
fn named(item: &Item) -> HashSet<&str> {
    let values = || item.fields.iter().map(|entry| entry.value.as_ref());
    let pages = values().filter_map(pages::reference_id);
    values()
        .filter_map(identity::reference_id)
        .chain(pages)
        .collect()
}

async fn refresh_item(
    handler: &Handler<'_>,
    item: Item,
    references: References,
) -> Result<(), Error> {
    let shared = Shared::load(handler, &direct_references(&item.fields)).await?;
    let references = HashMap::from([(item.id.clone(), references)]);
    write(handler, &shared, &[item], &references).await
}

/// The records an item's field values name, as its display identity reads them.
fn direct_references(fields: &[history::FieldValue]) -> Vec<String> {
    fields
        .iter()
        .filter_map(|entry| identity::reference_id(entry.value.as_ref()))
        .map(str::to_owned)
        .collect()
}

/// Whether the first pass already collected every record the field values name.
fn names_only(fields: &[history::FieldValue], collected: &HashSet<&str>) -> bool {
    direct_references(fields)
        .iter()
        .all(|record| collected.contains(record.as_str()))
}

/// What every item of a refresh resolves with.
struct Shared {
    templates: Vec<Template>,
    /// The display alias of each record some item of the refresh names. The
    /// incumbent looks up no alias for a record only reached through another.
    aliases: HashMap<String, Alias>,
    collation: Collation,
}

impl Shared {
    async fn load(source: &impl Rows, direct: &[String]) -> Result<Self, Error> {
        let collation = Collation::new().map_err(stopped)?;
        let templates = rows(source, TEMPLATES_SQL, &[])
            .await?
            .iter()
            .map(|row| {
                Ok(Template {
                    key: get(row, 0)?,
                    target_kind: get(row, 1)?,
                    target_id: get(row, 2)?,
                    priority: get(row, 3)?,
                    title: get(row, 4)?,
                    subtitle: get(row, 5)?,
                    required: json(row, 6)?,
                })
            })
            .collect::<Result<_, Error>>()?;
        let direct = unique(direct.iter().map(String::as_str));
        let mut aliases = HashMap::new();
        for chunk in direct.chunks(CHUNK) {
            aliases.extend(display_aliases(source, REFERENCE_ALIASES_SQL, chunk, collation).await?);
        }
        Ok(Self {
            templates,
            aliases,
            collation,
        })
    }
}

/// The alias the display policy chooses for each of these targets.
async fn display_aliases(
    source: &impl Rows,
    sql: &'static str,
    targets: &[String],
    collation: Collation,
) -> Result<HashMap<String, Alias>, Error> {
    let mut candidates: HashMap<String, Vec<Alias>> = HashMap::new();
    let binds = [Some(list(targets)), Some(list(&PUBLISHABLE))];
    for row in rows(source, sql, &binds).await? {
        candidates.entry(get(&row, 0)?).or_default().push(Alias {
            text: get(&row, 1)?,
            normalized: get(&row, 2)?,
            language: get(&row, 3)?,
            kind: get(&row, 4)?,
            confidence: get(&row, 5)?,
        });
    }
    Ok(candidates
        .into_iter()
        .filter_map(|(target, aliases)| Some((target, identity::select_alias(aliases, collation)?)))
        .collect())
}

/// `refreshCatalogAdminCatalogItemPagesForRows`.
async fn write(
    handler: &Handler<'_>,
    shared: &Shared,
    items: &[Item],
    references: &HashMap<String, References>,
) -> Result<(), Error> {
    let identities = identities(handler, shared, items).await?;
    let shown = || items.iter().zip(&identities);
    let bound: Vec<Binds> = shown()
        .map(|(item, identity)| pages::identity(item, identity))
        .collect();
    execute(handler, PERSIST_IDENTITIES_SQL, &columns(&bound)).await?;

    let fields = || items.iter().flat_map(|item| &item.fields);
    let names = Names {
        blueprints: map(
            handler,
            BLUEPRINT_NAMES_SQL,
            items.iter().filter_map(|item| item.blueprint.named()),
        )
        .await?,
        fields: map(
            handler,
            FIELD_NAMES_SQL,
            fields().map(|entry| entry.field.as_str()),
        )
        .await?,
        categories: map(
            handler,
            CATEGORY_NAMES_SQL,
            items
                .iter()
                .flat_map(|item| item.categories.iter().map(String::as_str)),
        )
        .await?,
    };
    let direct = fields().filter_map(|entry| pages::reference_id(entry.value.as_ref()));
    let records = page_records(handler, unique(direct)).await?;

    let bound: Vec<Binds> = shown()
        .map(|(item, identity)| pages::list(item, identity, &names))
        .collect();
    execute(handler, LIST_UPSERT_SQL, &columns(&bound)).await?;
    let none = References::default();
    let bound: Vec<Binds> = shown()
        .map(|(item, identity)| {
            let references = references.get(&item.id).unwrap_or(&none);
            pages::detail(item, identity, &names, references, &records)
        })
        .collect();
    execute(handler, DETAIL_UPSERT_SQL, &columns(&bound)).await
}

/// The display identities these items resolve to now, in their order, for a caller
/// that compares the stored ones with them.
pub async fn resolve(source: &impl Rows, items: &[Item]) -> Result<Vec<Identity>, Error> {
    let fields = items
        .iter()
        .flat_map(|item| direct_references(&item.fields));
    let shared = Shared::load(source, &fields.collect::<Vec<_>>()).await?;
    identities(source, &shared, items).await
}

/// An item as its row is now.
pub async fn stored(source: &impl Rows, id: &str) -> Result<Option<Item>, Error> {
    let found = rows(source, ITEMS_SQL, &[Some(list(&[id]))]).await?;
    found.first().map(item).transpose()
}

/// The display identity an item resolves to as its row is now. None without a row.
pub async fn resolve_stored(source: &impl Rows, id: &str) -> Result<Option<Identity>, Error> {
    match stored(source, id).await? {
        Some(item) => Ok(resolve(source, &[item]).await?.pop()),
        None => Ok(None),
    }
}

/// The display identity of an item behind this alias, for a caller that has chosen
/// it already: the alias rows can be behind what it has just written. None shows no
/// alias.
pub async fn resolve_behind(
    source: &impl Rows,
    item: &Item,
    alias: Option<&Alias>,
) -> Result<Identity, Error> {
    let shared = Shared::load(source, &direct_references(&item.fields)).await?;
    let given = alias.map(|alias| (item.id.clone(), alias.clone()));
    let aliases = given.into_iter().collect();
    let mut identities = resolved(source, &shared, std::slice::from_ref(item), &aliases).await?;
    identities.pop().ok_or(Error::State)
}

/// `resolveCatalogItemDisplayIdentities`.
async fn identities(
    source: &impl Rows,
    shared: &Shared,
    items: &[Item],
) -> Result<Vec<Identity>, Error> {
    let targets: Vec<String> = items.iter().map(|item| item.id.clone()).collect();
    let aliases = display_aliases(source, ITEM_ALIASES_SQL, &targets, shared.collation).await?;
    resolved(source, shared, items, &aliases).await
}

/// The items' identities, each behind the alias held for its id.
async fn resolved(
    source: &impl Rows,
    shared: &Shared,
    items: &[Item],
    aliases: &HashMap<String, Alias>,
) -> Result<Vec<Identity>, Error> {
    let fields = || items.iter().flat_map(|item| &item.fields);
    let definitions = map(
        source,
        FIELD_KEYS_SQL,
        fields()
            .map(|entry| entry.field.as_str())
            .filter(|field| !field.is_empty()),
    )
    .await?;
    let direct = fields().filter_map(|entry| identity::reference_id(entry.value.as_ref()));
    let records = history_records(source, unique(direct)).await?;
    let resolver = Resolver {
        definitions: &definitions,
        templates: &shared.templates,
        records: &records,
        reference_aliases: &shared.aliases,
        collation: shared.collation,
    };
    items
        .iter()
        .map(|item| {
            resolver
                .identity(item, aliases.get(&item.id))
                .map_err(stopped)
        })
        .collect()
}

/// The resolver's `loadReferenceRecordRowsByGraph`: the records' own events,
/// a level of relationships at a time.
async fn history_records(
    source: &impl Rows,
    mut frontier: Vec<String>,
) -> Result<HashMap<String, identity::Record>, Error> {
    let mut records = HashMap::new();
    for _ in 0..=MAX_REFERENCE_DEPTH {
        if frontier.is_empty() {
            break;
        }
        let events: Vec<ReferenceEvent> =
            rows(source, REFERENCE_HISTORY_SQL, &[Some(list(&frontier))])
                .await?
                .iter()
                .map(|row| {
                    Ok(ReferenceEvent {
                        record: get(row, 0)?,
                        version: get(row, 1)?,
                        kind: get(row, 2)?,
                        payload: json(row, 3)?,
                    })
                })
                .collect::<Result<_, Error>>()?;
        let mut related = Vec::new();
        for record in identity::records(&events).map_err(stopped)? {
            related.extend(record.relationships.iter().filter_map(|r| r.record.clone()));
            records.insert(record.id.clone(), record);
        }
        frontier = unique(related.iter().map(String::as_str));
        frontier.retain(|id| !records.contains_key(id));
    }
    Ok(records)
}

/// The pages' `loadReferenceRecordRowsByGraph`: the projected records.
async fn page_records(
    handler: &Handler<'_>,
    mut frontier: Vec<String>,
) -> Result<HashMap<String, pages::Record>, Error> {
    let mut records = HashMap::new();
    for _ in 0..=MAX_REFERENCE_DEPTH {
        if frontier.is_empty() {
            break;
        }
        let mut related = Vec::new();
        for row in rows(handler, PAGE_REFERENCES_SQL, &[Some(list(&frontier))]).await? {
            let record = pages::Record {
                id: get(&row, 0)?,
                type_key: get(&row, 1)?,
                key: get(&row, 2)?,
                name: get(&row, 3)?,
                attributes: json(&row, 4)?,
                relationships: json(&row, 5)?,
                status: get(&row, 6)?,
            };
            related.extend(record.related().map_err(stopped)?);
            records.insert(record.id.clone(), record);
        }
        frontier = unique(related.iter().map(String::as_str));
        frontier.retain(|id| !records.contains_key(id));
    }
    Ok(records)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_refresh_retries_an_item_that_names_another_record_by_its_second_read() {
        let fields = history::fields(&json!([
            { "fieldId": "f_set", "value": { "referenceId": "r_1" } },
            { "fieldId": "f_name", "value": "Charizard" },
        ]))
        .unwrap();
        assert!(names_only(&fields, &HashSet::from(["r_1", "r_2"])));
        assert!(!names_only(&fields, &HashSet::from(["r_2"])));
        assert!(names_only(&[], &HashSet::new()));
    }
}
