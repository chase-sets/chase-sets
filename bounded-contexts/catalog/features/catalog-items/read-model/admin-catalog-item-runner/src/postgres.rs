use crate::history::{self, Blueprint, Event, Item, ItemReference, ProductReference, References};
use crate::identity::{self, Alias, Identity, PUBLISHABLE, ReferenceEvent, Resolver, Template};
use crate::pages::{self, Binds, Names};
use crate::sql::*;
use crate::{
    ALIAS_RESOLVED, Action, CHUNK, Collation, Dependents, ITEM_CHANGED, MAX_REFERENCE_DEPTH,
    OWNED_TABLES, PROJECTION, REPLAY, STREAM_PREFIXES, Stop, TEMPLATE_CHANGED, TRUNCATE,
    blueprints, invalidation, plan, repeats, unique,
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
    Row, Statement,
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
        TEMPLATE_TARGETS_SQL => &const { [Type::TEXT, Type::INT8, Type::INT8] },
        ITEM_ALIASES_SQL | REFERENCE_ALIASES_SQL => &const { [Type::TEXT_ARRAY, Type::TEXT_ARRAY] },
        ITEMS_OF_BLUEPRINTS_SQL
        | PAGE_VERSIONS_SQL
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
        let writes = run(handler, row, action).await?;
        let stmts = prepared(handler, &writes).await?;
        let texts: Vec<_> = writes.iter().map(|(_, binds)| texts(binds)).collect();
        let refs: Vec<_> = texts.iter().map(|texts| refs(texts)).collect();
        let sent = stmts.iter().zip(refs.iter().map(Vec::as_slice));
        let sent: Vec<_> = sent.collect();
        // The item's next fact, in this same transaction, tells the same screens of the item.
        if handler.may_leave() {
            return handler.all(&sent).await.map(drop);
        }
        // The fact's wrapper records its patch after the handler, in the
        // same transaction, whatever the handler wrote.
        let (key, topic, patch) = invalidation(row);
        let topics = [topic];
        realtime::record_behind(
            handler,
            &sent,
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

/// A statement and its binds.
type Asked = (&'static str, Vec<Option<String>>);

/// Does what the fact asks for, up to the writes it returns: nothing is read after those,
/// so they can go together with the fact's patch.
async fn run(handler: &Handler<'_>, row: &Fact, action: Action) -> Result<Vec<Asked>, Error> {
    match action {
        Action::Created { id, parent } => {
            execute(handler, PARENT_SQL, &parent).await?;
            refresh_ids(handler, row, vec![id], ITEM_CHANGED).await
        }
        Action::Aliases(id) => refresh_ids(handler, row, vec![id], ALIAS_RESOLVED).await,
        Action::Item { id, enqueue } => {
            let queued = enqueue
                .then(|| queue(row, std::slice::from_ref(&id), ITEM_CHANGED))
                .flatten();
            // The item's next fact, in this same transaction, refreshes them again.
            if handler.may_leave() {
                return Ok(queued.into_iter().collect());
            }
            from_history(handler, row, &id, queued).await
        }
        Action::Removed(id) => Ok(vec![
            (REMOVE_LIST_PAGE_SQL, vec![Some(id.clone())]),
            (REMOVE_DETAIL_PAGE_SQL, vec![Some(id)]),
        ]),
        Action::Template { revised } => {
            let binds = [
                Some(row.stream.clone()),
                Some(row.version.to_string()),
                Some(if revised { "2" } else { "1" }.to_owned()),
            ];
            let targets = rows(handler, TEMPLATE_TARGETS_SQL, &binds).await?;
            let targets = targets
                .iter()
                .map(|row| Ok((get(row, 0)?, get(row, 1)?)))
                .collect::<Result<Vec<_>, Error>>()?;
            let items = match blueprints(&targets) {
                Some(of) => ids(handler, ITEMS_OF_BLUEPRINTS_SQL, &[Some(list(&of))]).await?,
                None => ids(handler, ALL_ITEMS_SQL, &[]).await?,
            };
            Ok(queue(row, &items, TEMPLATE_CHANGED).into_iter().collect())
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
    /// `rows` of each, in their order. None needs another's answer, so a source may send
    /// them all at once.
    fn rows_all(
        &self,
        asked: &[(&'static str, Vec<Bind<'_>>)],
    ) -> impl Future<Output = Result<Vec<Vec<Row>>, Error>> {
        async move {
            let mut answers = Vec::with_capacity(asked.len());
            for (sql, binds) in asked {
                answers.push(self.rows(sql, binds).await?);
            }
            Ok(answers)
        }
    }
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
    async fn rows_all(
        &self,
        asked: &[(&'static str, Vec<Bind<'_>>)],
    ) -> Result<Vec<Vec<Row>>, Error> {
        let sql: Vec<_> = asked.iter().map(|(sql, _)| *sql).collect();
        let stmts = self.prepare_all(&sql).await?;
        let fits = |(stmt, (_, binds)): (&Statement, &(_, Vec<Bind<'_>>))| {
            stmt.params().iter().eq(binds.iter().map(|(_, ty)| ty))
        };
        if !stmts.iter().zip(asked).all(fits) {
            return Err(Error::State);
        }
        let values: Vec<Vec<_>> = asked
            .iter()
            .map(|(_, binds)| binds.iter().map(|(value, _)| *value).collect())
            .collect();
        let sent = stmts.iter().zip(values.iter().map(Vec::as_slice));
        self.all(&sent.collect::<Vec<_>>()).await
    }
}

fn texts(binds: &[Option<String>]) -> Vec<TextBind<'_>> {
    binds.iter().map(|bind| TextBind(bind.as_deref())).collect()
}

fn refs<'a>(texts: &'a [TextBind<'_>]) -> Vec<&'a (dyn ToSql + Sync)> {
    texts.iter().map(|text| text as _).collect()
}

/// The texts with the types their placeholders have in this port.
fn typed<'a>(sql: &str, texts: &'a [TextBind<'_>]) -> Result<Vec<Bind<'a>>, Error> {
    let types = params(sql).filter(|types| types.len() == texts.len());
    let typed = texts.iter().zip(types.ok_or(Error::State)?);
    Ok(typed.map(|(text, ty)| (text as _, ty.clone())).collect())
}

/// Runs a statement this port has with text binds.
async fn rows(
    source: &impl Rows,
    sql: &'static str,
    binds: &[Option<String>],
) -> Result<Vec<Row>, Error> {
    source.rows(sql, &typed(sql, &texts(binds))?).await
}

/// Statements that need nothing of each other's answers.
#[derive(Default)]
struct Questions(Vec<Asked>);

/// What `Questions` were answered, by the number each was given.
struct Answers(Vec<Vec<Row>>);

impl Questions {
    fn ask(&mut self, sql: &'static str, binds: Vec<Option<String>>) -> Option<usize> {
        self.0.push((sql, binds));
        Some(self.0.len() - 1)
    }

    /// Asks nothing about no keys.
    fn about<K: AsRef<str>>(&mut self, sql: &'static str, keys: &[K]) -> Option<usize> {
        if keys.is_empty() {
            return None;
        }
        self.ask(sql, vec![Some(list(keys))])
    }

    async fn answers(&self, source: &impl Rows) -> Result<Answers, Error> {
        let texts: Vec<_> = self.0.iter().map(|(_, binds)| texts(binds)).collect();
        let asked = self.0.iter().zip(&texts);
        let asked = asked.map(|((sql, _), texts)| Ok((*sql, typed(sql, texts)?)));
        let asked = asked.collect::<Result<Vec<_>, Error>>()?;
        let answers = source.rows_all(&asked).await?;
        if answers.len() != asked.len() {
            return Err(Error::State);
        }
        Ok(Answers(answers))
    }
}

impl Answers {
    fn of(&self, number: Option<usize>) -> &[Row] {
        number.map_or(&[], |number| &self.0[number])
    }

    /// `loadNameMap`: a two-column map, or nothing for no ids.
    fn map(&self, number: Option<usize>) -> Result<HashMap<String, String>, Error> {
        let rows = self.of(number).iter();
        rows.map(|row| Ok((get(row, 0)?, get(row, 1)?))).collect()
    }
}

/// Prepares statements with text binds, refusing a placeholder of another type.
async fn prepared(handler: &Handler<'_>, asked: &[Asked]) -> Result<Vec<Statement>, Error> {
    let sql: Vec<_> = asked.iter().map(|(sql, _)| *sql).collect();
    let stmts = handler.prepare_all(&sql).await?;
    let fits = |(stmt, (sql, binds)): (&Statement, &Asked)| {
        Some(stmt.params()) == params(sql) && stmt.params().len() == binds.len()
    };
    if !stmts.iter().zip(asked).all(fits) {
        return Err(Error::State);
    }
    Ok(stmts)
}

/// Runs these in their order, sent at once.
async fn run_all(handler: &Handler<'_>, asked: &[Asked]) -> Result<Vec<Vec<Row>>, Error> {
    let stmts = prepared(handler, asked).await?;
    let texts: Vec<_> = asked.iter().map(|(_, binds)| texts(binds)).collect();
    let refs: Vec<_> = texts.iter().map(|texts| refs(texts)).collect();
    let sent = stmts.iter().zip(refs.iter().map(Vec::as_slice));
    handler.all(&sent.collect::<Vec<_>>()).await
}

/// Runs a write with text binds, refusing a placeholder of another type.
async fn execute(
    handler: &Handler<'_>,
    sql: &'static str,
    binds: &[Option<String>],
) -> Result<(), Error> {
    run_all(handler, &[(sql, binds.to_vec())]).await.map(drop)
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

/// `enqueueCatalogItemDisplayIdentityRecomputeWork`, or nothing for no items.
fn queue(row: &Fact, items: &[String], reason: &str) -> Option<Asked> {
    let items = unique(
        items
            .iter()
            .map(|id| js::trim(id))
            .filter(|id| !id.is_empty()),
    );
    if items.is_empty() {
        return None;
    }
    let binds = vec![
        Some(list(&items)),
        Some(reason.to_owned()),
        Some(row.kind.clone()),
        Some(row.stream.clone()),
        Some(row.recorded_at.clone()),
    ];
    Some((ENQUEUE_SQL, binds))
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
) -> Result<Vec<Asked>, Error> {
    if let Some((sql, binds)) = queue(row, &items, reason) {
        execute(handler, sql, &binds).await?;
    }
    refresh(handler, &unique(items.iter().map(String::as_str))).await?;
    Ok(Vec::new())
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
        let mut questions = Questions::default();
        let [rows, products, others] = [ITEMS_SQL, PRODUCT_REFERENCES_SQL, ITEM_REFERENCES_SQL]
            .map(|sql| questions.about(sql, chunk));
        let answers = questions.answers(handler).await?;
        let items: Vec<Item> = answers
            .of(rows)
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
        for row in answers.of(products) {
            let products = &mut references.entry(get(row, 0)?).or_default().products;
            products.push(ProductReference {
                provider: get(row, 1)?,
                external: get(row, 2)?,
                options: json(row, 3)?,
                updated_at: time(row, 4)?,
            });
        }
        for row in answers.of(others) {
            let items = &mut references.entry(get(row, 0)?).or_default().items;
            items.push(ItemReference {
                provider: get(row, 1)?,
                external: get(row, 2)?,
                updated_at: time(row, 3)?,
            });
        }
        let mut questions = Questions::default();
        let asked = Found::ask(&mut questions, &items, For::Pages);
        let answers = questions.answers(handler).await?;
        let found = Found::read(handler, &answers, &asked, shared.collation).await?;
        let writes = pages_of(&shared, &found, &items, &references)?;
        run_all(handler, &writes).await?;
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
/// it at this fact, which the item's own row may not hold yet. `queued` is written
/// ahead of everything else.
async fn from_history(
    handler: &Handler<'_>,
    row: &Fact,
    id: &str,
    queued: Option<Asked>,
) -> Result<Vec<Asked>, Error> {
    let binds = vec![Some(row.stream.clone()), Some(row.version.to_string())];
    let history = (ITEM_HISTORY_SQL, binds);
    let asked: Vec<Asked> = queued.into_iter().chain([history]).collect();
    let answers = run_all(handler, &asked).await?;
    let events: Vec<Event> = answers
        .last()
        .ok_or(Error::State)?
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
        if later.is_none() {
            return refreshed;
        }
        let writes = refreshed.map_err(alone)?;
        run_all(handler, &writes).await.map_err(alone)?;
    }
    Ok(Vec::new())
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

/// The writes that refresh it.
async fn refresh_item(
    handler: &Handler<'_>,
    item: Item,
    references: References,
) -> Result<Vec<Asked>, Error> {
    let references = HashMap::from([(item.id.clone(), references)]);
    let items = [item];
    let mut questions = Questions::default();
    let shared = Shared::ask(&mut questions, &direct_references(&items[0].fields));
    let asked = Found::ask(&mut questions, &items, For::Pages);
    let answers = questions.answers(handler).await?;
    let shared = Shared::read(&answers, &shared)?;
    let found = Found::read(handler, &answers, &asked, shared.collation).await?;
    pages_of(&shared, &found, &items, &references)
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
        let mut questions = Questions::default();
        let asked = Self::ask(&mut questions, direct);
        Self::read(&questions.answers(source).await?, &asked)
    }

    /// Asks for the templates, then for the records' aliases.
    fn ask(questions: &mut Questions, direct: &[String]) -> Vec<Option<usize>> {
        let direct = unique(direct.iter().map(String::as_str));
        let mut asked = vec![questions.ask(TEMPLATES_SQL, Vec::new())];
        for chunk in direct.chunks(CHUNK) {
            asked.push(questions.ask(REFERENCE_ALIASES_SQL, alias_binds(chunk)));
        }
        asked
    }

    fn read(answers: &Answers, asked: &[Option<usize>]) -> Result<Self, Error> {
        let (templates, records) = asked.split_first().ok_or(Error::State)?;
        let collation = Collation::new().map_err(stopped)?;
        let templates = answers
            .of(*templates)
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
        let mut aliases = HashMap::new();
        for chunk in records {
            aliases.extend(display_aliases(answers.of(*chunk), collation)?);
        }
        Ok(Self {
            templates,
            aliases,
            collation,
        })
    }
}

fn alias_binds(targets: &[String]) -> Vec<Option<String>> {
    vec![Some(list(targets)), Some(list(&PUBLISHABLE))]
}

/// The alias the display policy chooses for each target these rows are about.
fn display_aliases(rows: &[Row], collation: Collation) -> Result<HashMap<String, Alias>, Error> {
    let mut candidates: HashMap<String, Vec<Alias>> = HashMap::new();
    for row in rows {
        candidates.entry(get(row, 0)?).or_default().push(Alias {
            text: get(row, 1)?,
            normalized: get(row, 2)?,
            language: get(row, 3)?,
            kind: get(row, 4)?,
            confidence: get(row, 5)?,
        });
    }
    Ok(candidates
        .into_iter()
        .filter_map(|(target, aliases)| Some((target, identity::select_alias(aliases, collation)?)))
        .collect())
}

/// What items are shown with: their own aliases, and the definitions and records
/// their rows name.
struct Found {
    aliases: HashMap<String, Alias>,
    /// The fields' keys.
    definitions: HashMap<String, String>,
    /// The records as their own events leave them, for the identities.
    records: HashMap<String, identity::Record>,
    names: Names,
    /// The projected records, for the pages. The incumbent reads them once every
    /// identity is resolved, so what is wrong with one counts only then.
    page_records: Result<HashMap<String, pages::Record>, Error>,
}

#[derive(Clone, Copy, PartialEq)]
enum For {
    Pages,
    /// Without what only the pages show.
    Identities,
    /// Nor the items' own aliases, which the caller has.
    GivenAliases,
}

/// The numbers of `Found`'s questions.
struct Finding {
    aliases: Option<usize>,
    definitions: Option<usize>,
    blueprints: Option<usize>,
    fields: Option<usize>,
    categories: Option<usize>,
    graphs: Graphs,
}

impl Found {
    /// Asks for all that takes no other answer.
    fn ask(questions: &mut Questions, items: &[Item], what: For) -> Finding {
        let fields = || items.iter().flat_map(|item| &item.fields);
        let keys = || fields().map(|entry| entry.field.as_str());
        let of_pages = |keys| if what == For::Pages { keys } else { Vec::new() };
        let aliases = (what != For::GivenAliases).then(|| {
            let targets: Vec<String> = items.iter().map(|item| item.id.clone()).collect();
            questions.ask(ITEM_ALIASES_SQL, alias_binds(&targets))
        });
        let defined = unique(keys().filter(|field| !field.is_empty()));
        let definitions = questions.about(FIELD_KEYS_SQL, &defined);
        let blueprints = unique(items.iter().filter_map(|item| item.blueprint.named()));
        let blueprints = questions.about(BLUEPRINT_NAMES_SQL, &of_pages(blueprints));
        let names = questions.about(FIELD_NAMES_SQL, &of_pages(unique(keys())));
        let categories = items.iter().flat_map(|item| &item.categories);
        let categories = unique(categories.map(String::as_str));
        let categories = questions.about(CATEGORY_NAMES_SQL, &of_pages(categories));
        let direct = fields().filter_map(|entry| identity::reference_id(entry.value.as_ref()));
        let shown = fields().filter_map(|entry| pages::reference_id(entry.value.as_ref()));
        Finding {
            aliases: aliases.flatten(),
            definitions,
            blueprints,
            fields: names,
            categories,
            graphs: Graphs::ask(questions, &unique(direct), &of_pages(unique(shown))),
        }
    }

    async fn read(
        source: &impl Rows,
        answers: &Answers,
        asked: &Finding,
        collation: Collation,
    ) -> Result<Self, Error> {
        let aliases = display_aliases(answers.of(asked.aliases), collation)?;
        let definitions = answers.map(asked.definitions)?;
        let names = Names {
            blueprints: answers.map(asked.blueprints)?,
            fields: answers.map(asked.fields)?,
            categories: answers.map(asked.categories)?,
        };
        let (records, page_records) = asked.graphs.read(source, answers).await?;
        Ok(Self {
            aliases,
            definitions,
            records,
            names,
            page_records,
        })
    }

    /// The items' identities, each behind the alias held for its id.
    fn identities(
        &self,
        shared: &Shared,
        items: &[Item],
        aliases: &HashMap<String, Alias>,
    ) -> Result<Vec<Identity>, Error> {
        let resolver = Resolver {
            definitions: &self.definitions,
            templates: &shared.templates,
            records: &self.records,
            reference_aliases: &shared.aliases,
            collation: shared.collation,
        };
        let identity = |item: &Item| resolver.identity(item, aliases.get(&item.id));
        items
            .iter()
            .map(|item| identity(item).map_err(stopped))
            .collect()
    }
}

/// `refreshCatalogAdminCatalogItemPagesForRows`: its writes, in their order.
fn pages_of(
    shared: &Shared,
    found: &Found,
    items: &[Item],
    references: &HashMap<String, References>,
) -> Result<Vec<Asked>, Error> {
    let identities = found.identities(shared, items, &found.aliases)?;
    let records = found.page_records.as_ref().map_err(|error| *error)?;
    let shown = || items.iter().zip(&identities);
    let stored: Vec<Binds> = shown()
        .map(|(item, identity)| pages::identity(item, identity))
        .collect();
    let listed: Vec<Binds> = shown()
        .map(|(item, identity)| pages::list(item, identity, &found.names))
        .collect();
    let none = References::default();
    let detailed: Vec<Binds> = shown()
        .map(|(item, identity)| {
            let references = references.get(&item.id).unwrap_or(&none);
            pages::detail(item, identity, &found.names, references, records)
        })
        .collect();
    Ok(vec![
        (PERSIST_IDENTITIES_SQL, columns(&stored)),
        (LIST_UPSERT_SQL, columns(&listed)),
        (DETAIL_UPSERT_SQL, columns(&detailed)),
    ])
}

/// The display identities these items resolve to now, in their order, for a caller
/// that compares the stored ones with them.
pub async fn resolve(source: &impl Rows, items: &[Item]) -> Result<Vec<Identity>, Error> {
    let fields = items
        .iter()
        .flat_map(|item| direct_references(&item.fields));
    let shared = Shared::load(source, &fields.collect::<Vec<_>>()).await?;
    identities(source, &shared, items, None).await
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
    let items = std::slice::from_ref(item);
    let mut identities = identities(source, &shared, items, Some(&aliases)).await?;
    identities.pop().ok_or(Error::State)
}

/// `resolveCatalogItemDisplayIdentities`, behind the aliases given or else the
/// items' own.
async fn identities(
    source: &impl Rows,
    shared: &Shared,
    items: &[Item],
    given: Option<&HashMap<String, Alias>>,
) -> Result<Vec<Identity>, Error> {
    let what = given.map_or(For::Identities, |_| For::GivenAliases);
    let mut questions = Questions::default();
    let asked = Found::ask(&mut questions, items, what);
    let answers = questions.answers(source).await?;
    let found = Found::read(source, &answers, &asked, shared.collation).await?;
    found.identities(shared, items, given.unwrap_or(&found.aliases))
}

/// The records that items name and, a level of relationships at a time, those that these
/// name. Each level is read both ways at once.
struct Graphs {
    /// The resolver's `loadReferenceRecordRowsByGraph`: the records' own events.
    history: Option<usize>,
    /// The pages' `loadReferenceRecordRowsByGraph`: the projected records.
    projected: Option<usize>,
}

type Records = (
    HashMap<String, identity::Record>,
    Result<HashMap<String, pages::Record>, Error>,
);

impl Graphs {
    fn ask(questions: &mut Questions, history: &[String], projected: &[String]) -> Self {
        Self {
            history: questions.about(REFERENCE_HISTORY_SQL, history),
            projected: questions.about(PAGE_REFERENCES_SQL, projected),
        }
    }

    /// Goes on from the first level's answers.
    async fn read(&self, source: &impl Rows, first: &Answers) -> Result<Records, Error> {
        let mut records = (HashMap::new(), Ok(HashMap::new()));
        let (mut history, mut projected) = self.add(first, &mut records)?;
        for _ in 0..MAX_REFERENCE_DEPTH {
            if history.is_empty() && projected.is_empty() {
                break;
            }
            let mut questions = Questions::default();
            let level = Self::ask(&mut questions, &history, &projected);
            let answers = questions.answers(source).await?;
            (history, projected) = level.add(&answers, &mut records)?;
        }
        Ok(records)
    }

    /// Adds a level's records and returns those that the next one reads, each way.
    fn add(
        &self,
        answers: &Answers,
        (records, projected): &mut Records,
    ) -> Result<(Vec<String>, Vec<String>), Error> {
        let events: Vec<ReferenceEvent> = answers
            .of(self.history)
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
        let mut history = unique(related.iter().map(String::as_str));
        history.retain(|id| !records.contains_key(id));

        let shown = match projected {
            Ok(known) => page_records(answers.of(self.projected), known),
            Err(_) => Ok(Vec::new()),
        };
        let shown = shown.unwrap_or_else(|error| {
            *projected = Err(error);
            Vec::new()
        });
        Ok((history, shown))
    }
}

/// Adds the projected records of these rows and returns those they name that are not
/// known yet.
fn page_records(
    rows: &[Row],
    records: &mut HashMap<String, pages::Record>,
) -> Result<Vec<String>, Error> {
    let mut related = Vec::new();
    for row in rows {
        let record = pages::Record {
            id: get(row, 0)?,
            type_key: get(row, 1)?,
            key: get(row, 2)?,
            name: get(row, 3)?,
            attributes: json(row, 4)?,
            relationships: json(row, 5)?,
            status: get(row, 6)?,
        };
        related.extend(record.related().map_err(stopped)?);
        records.insert(record.id.clone(), record);
    }
    let mut next = unique(related.iter().map(String::as_str));
    next.retain(|id| !records.contains_key(id));
    Ok(next)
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
