//! An addition an account makes in steps: prepared, confirmed, sent and applied. Each step is kept in a
//! row, so a caller who lost an answer asks what became of the addition instead of making it again.
//! `recovery-runtime.ts`.

use crate::{
    NAME, Stop,
    catalog::{self, Verdict},
    commands::{self, Outcome, Refused},
    digest,
    discovery::{Destination, Surface, tracked},
    intents::Guest,
    list::{Addition, Creation},
    product::{Product, identifier},
    reads::is_time,
};
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use chase_sets_api_mounts::{Answer, Commits, Failed};
use chase_sets_event_store::{
    Context, DbError, Param, Pool, Row, Session, Stored, Type, column, create_id,
};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

macro_rules! operation {
    () => {
        concat!(
            "operation_id, account_id, revision, send_revision, status, draft, request, fingerprint, rejection_code, add_command_id, line_id, intent_id, intent_revision, ",
            iso!("created_at"),
            ", ",
            iso!("terminal_at"),
            ", expires_at <= now()"
        )
    };
}

macro_rules! select {
    ($which:literal) => {
        concat!(
            "SELECT ",
            operation!(),
            " FROM collections_saved_list_operations WHERE ",
            $which
        )
    };
}

/// A change of a row as it was read.
macro_rules! change {
    ($set:literal) => {
        concat!(
            "UPDATE collections_saved_list_operations SET ",
            $set,
            ", revision = revision + 1 WHERE operation_id = $1 AND revision = $2 RETURNING ",
            operation!()
        )
    };
}

macro_rules! saved {
    ($lock:literal) => {
        concat!(
            "SELECT owner_revision, status = 'active' AND expires_at > now(), add_command_id, line_id, catalog_catalog_item_id, product_id, selected_options, source_surface FROM collections_anonymous_saved_list_intents WHERE intent_id = $1 AND (anonymous_owner_fingerprint = $2 OR (anonymous_owner_fingerprint IS NULL AND anonymous_owner_id = $3))",
            $lock
        )
    };
}

const ACTIVATED: &str = "SELECT 1 FROM collections_anonymous_owner_activation WHERE singleton AND activated_at IS NOT NULL";
const FIND: &str = select!("operation_id = $1 AND account_id = $2");
const LOCK: &str = select!("operation_id = $1 AND account_id = $2 FOR UPDATE");
const OF_INTENT: &str = select!("intent_id = $1 FOR UPDATE");
/// In the TypeScript's order, so that two requests of either host never wait for each other.
const OVERDUE: &str = select!(
    "account_id = $1 AND expires_at <= now() ORDER BY expires_at, operation_id LIMIT 500 FOR UPDATE"
);
const PAGE: &str = select!(
    "account_id = $1 AND ($2 IS NULL OR (created_at, operation_id) > ($2::timestamptz, $3)) ORDER BY created_at, operation_id LIMIT 21"
);
const CONFIRM: &str = change!("status = 'confirmed', request = $3::jsonb, fingerprint = $4");
const SEND: &str = change!("status = 'possible-send', send_revision = revision + 1");
/// 720 hours are 30 days in every time zone.
const END: &str = change!(
    "status = $3, rejection_code = $4, terminal_at = now(), expires_at = now() + interval '720 hours'"
);
const FORGET: &str = "DELETE FROM collections_saved_list_operations WHERE operation_id = ANY($1)";

/// A statement of its own, so that the count after it sees what the one before it inserted.
const ONE_AT_A_TIME: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('collections.recovery:' || $1, 0))";
/// Inserts nothing for an account that has 100 under way. A cursor holds milliseconds, so the time a
/// page is ordered by does too.
const INSERT: &str = concat!(
    "INSERT INTO collections_saved_list_operations (operation_id, account_id, status, draft, add_command_id, line_id, intent_id, intent_revision, created_at, expires_at) \
    SELECT $1, $2, 'prepared', $3::jsonb, $4, $5, $6, $7, date_trunc('milliseconds', now()), now() + interval '720 hours' \
    WHERE (SELECT count(*) FROM collections_saved_list_operations WHERE account_id = $2 AND status IN ('prepared', 'confirmed', 'possible-send')) < 100 \
    RETURNING ",
    operation!()
);

const SAVED: &str = saved!("");
const LOCK_SAVED: &str = saved!(" FOR UPDATE");
const CLAIM_SAVED: &str = "UPDATE collections_anonymous_saved_list_intents SET anonymous_owner_fingerprint = $3, status = 'claiming', claimed_account_id = $4, claimed_list_id = $5, claimed_create_command_id = $6, claimed_list_title = $7, claimed_tracked_quantity = $8, owner_revision = owner_revision + 1, updated_at = now() WHERE intent_id = $1 AND owner_revision = $2 AND status = 'active'";
const LOCK_CLAIMED: &str = "SELECT 1 FROM collections_anonymous_saved_list_intents WHERE intent_id = $1 AND claimed_account_id = $2 AND owner_revision = $3 AND status = 'claiming' FOR UPDATE";
const END_CLAIMED: &str = "UPDATE collections_anonymous_saved_list_intents SET status = $4, owner_revision = owner_revision + 1, claimed_at = now(), updated_at = now() WHERE intent_id = $1 AND claimed_account_id = $2 AND owner_revision = $3 AND status = 'claiming'";

/// How many operations a page has.
const SHOWN: usize = 20;

/// Why a step was not taken. Its caller is told the code alone.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refusal {
    /// Guests are not known by their fingerprints alone yet.
    Disabled,
    Invalid,
    Missing,
    Conflict,
    Expired,
    TooMany,
    Catalog,
    /// Another writer changed the list first.
    Overtaken,
    /// The list is another account's, or the id of a command did something else.
    Unproven,
}

impl Refusal {
    pub fn answer(self) -> Answer {
        let (status, code) = match self {
            Self::Disabled => (
                StatusCode::SERVICE_UNAVAILABLE,
                "saved-list-recovery-disabled",
            ),
            Self::Catalog => (
                StatusCode::SERVICE_UNAVAILABLE,
                "saved-list-recovery-catalog-unavailable",
            ),
            Self::Missing => (StatusCode::NOT_FOUND, "saved-list-recovery-not-found"),
            Self::Expired => (StatusCode::GONE, "saved-list-recovery-expired"),
            Self::Conflict => (StatusCode::CONFLICT, "saved-list-recovery-conflict"),
            Self::TooMany => (StatusCode::CONFLICT, "saved-list-recovery-limit"),
            Self::Invalid | Self::Overtaken | Self::Unproven => (
                StatusCode::BAD_REQUEST,
                "saved-list-recovery-invalid-request",
            ),
        };
        Answer::refused(status, code, None)
    }
}

impl From<Refusal> for Stop<Refusal> {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

impl From<Stop<Refused>> for Stop<Refusal> {
    fn from(stop: Stop<Refused>) -> Self {
        stop.map(|refused| match refused {
            Refused::Conflict(_) => Refusal::Overtaken,
            Refused::NotOwner | Refused::Reused => Refusal::Unproven,
            Refused::Invalid => Refusal::Invalid,
        })
    }
}

/// `PrepareSavedListOperation`: what is to be added.
#[derive(Clone, Debug, Eq, PartialEq)]
struct Draft {
    product: Product,
    quantity: i64,
    surface: Surface,
}

impl Draft {
    /// `canonicalDraft`: nothing is coerced.
    fn given(value: &Value) -> Option<Self> {
        Some(Self {
            product: Product::given(value.get("product")?)?,
            quantity: tracked(value.get("trackedQuantity")?.as_f64()?)?,
            surface: Surface::named(value.get("sourceSurface"))?,
        })
    }

    fn json(&self) -> Value {
        json!({
            "product": self.product.json(),
            "trackedQuantity": self.quantity,
            "sourceSurface": self.surface.name(),
        })
    }
}

/// `AddProductToSavedListRequest`: a draft that has its destination.
#[derive(Clone, Debug, Eq, PartialEq)]
struct Request {
    draft: Draft,
    destination: Destination,
    command: String,
    line: String,
}

impl Request {
    fn stored(value: &Value) -> Option<Self> {
        let id = |key: &str| identifier(value.get(key)?);
        Some(Self {
            draft: Draft::given(value)?,
            destination: Destination::exact(value.get("destination")?)?,
            command: id("addCommandId")?,
            line: id("lineId")?,
        })
    }

    fn json(&self) -> Value {
        let mut request = self.draft.json();
        request["destination"] = self.destination.json();
        request["addCommandId"] = json!(self.command);
        request["lineId"] = json!(self.line);
        request
    }

    /// Covers all of it, and whose operation it is of.
    fn fingerprint(&self, account: &str, operation: &str) -> String {
        let destination = match &self.destination {
            Destination::Existing { list } => json!(["existing", list]),
            Destination::New {
                list,
                command,
                title,
            } => json!(["new", list, command, title]),
        };
        let told = json!([
            "collections.addition.v1",
            account,
            operation,
            destination,
            self.draft.product.tuple(),
            self.draft.quantity,
            self.draft.surface.name(),
            self.command,
            self.line,
        ]);
        digest("sha256:v1:", &js::stringify(&told))
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Status {
    Prepared,
    Confirmed,
    /// Its caller may have sent it.
    Sent,
    Applied,
    Rejected,
    Expired,
}

const STATUSES: [(&str, Status); 6] = [
    ("prepared", Status::Prepared),
    ("confirmed", Status::Confirmed),
    ("possible-send", Status::Sent),
    ("applied", Status::Applied),
    ("rejected", Status::Rejected),
    ("expired", Status::Expired),
];

impl Status {
    fn name(self) -> &'static str {
        STATUSES[self as usize].0
    }

    fn read(row: &Row) -> Result<Self, DbError> {
        let name: &str = column(row, 4)?;
        let known = STATUSES.iter().find(|(known, _)| *known == name);
        known.map(|(_, status)| *status).ok_or(DbError::Column)
    }

    fn is_under_way(self) -> bool {
        matches!(self, Self::Prepared | Self::Confirmed | Self::Sent)
    }
}

/// `OperationRow`
#[derive(Clone, Debug)]
struct Operation {
    id: String,
    account: String,
    revision: i32,
    /// The revision it was sent at.
    sent: Option<i32>,
    status: Status,
    draft: Draft,
    request: Option<Request>,
    fingerprint: Option<String>,
    rejection: Option<String>,
    command: String,
    line: String,
    /// The guest's intent it came from, and the revision that has since the claim.
    intent: Option<String>,
    intent_revision: Option<i32>,
    created_at: String,
    terminal_at: Option<String>,
    is_due: bool,
}

impl Operation {
    fn read(row: &Row) -> Result<Self, Failed> {
        let unreadable = || Failed("a stored Saved List operation is not valid".into());
        let request: Option<Value> = column(row, 6)?;
        let request = request.map(|request| Request::stored(&request).ok_or_else(unreadable));
        Ok(Self {
            id: column(row, 0)?,
            account: column(row, 1)?,
            revision: column(row, 2)?,
            sent: column(row, 3)?,
            status: Status::read(row)?,
            draft: Draft::given(&column(row, 5)?).ok_or_else(unreadable)?,
            request: request.transpose()?,
            fingerprint: column(row, 7)?,
            rejection: column(row, 8)?,
            command: column(row, 9)?,
            line: column(row, 10)?,
            intent: column(row, 11)?,
            intent_revision: column(row, 12)?,
            created_at: column(row, 13)?,
            terminal_at: column(row, 14)?,
            is_due: column(row, 15)?,
        })
    }

    async fn find(
        db: &mut Session,
        sql: &str,
        id: &str,
        account: &str,
    ) -> Result<Option<Self>, Failed> {
        let rows = db
            .query(sql, &[(&id, Type::TEXT), (&account, Type::TEXT)])
            .await?;
        rows.first().map(Self::read).transpose()
    }

    /// `insert`, with the ids a guest's intent already has.
    async fn insert(
        db: &mut Session,
        account: &str,
        draft: &Draft,
        saved: Option<&Saved>,
    ) -> Result<Self, Stop<Refusal>> {
        let (command, line) = match saved {
            Some(saved) => (saved.command.clone(), saved.line.clone()),
            None => (create_id("slc"), create_id("sll")),
        };
        db.query(ONE_AT_A_TIME, &[(&account, Type::TEXT)]).await?;
        let rows = db
            .query(
                INSERT,
                &[
                    (&create_id("slo"), Type::TEXT),
                    (&account, Type::TEXT),
                    (&js::stringify(&draft.json()), Type::TEXT),
                    (&command, Type::TEXT),
                    (&line, Type::TEXT),
                    (&saved.map(|saved| &saved.id), Type::TEXT),
                    (&saved.map(|saved| saved.revision), Type::INT4),
                ],
            )
            .await?;
        Ok(Self::read(rows.first().ok_or(Refusal::TooMany)?)?)
    }

    /// The row after a change of it as it was read.
    async fn changed(
        &self,
        db: &mut Session,
        sql: &str,
        values: &[Param<'_>],
    ) -> Result<Self, Stop<Refusal>> {
        let this: [Param<'_>; 2] = [(&self.id, Type::TEXT), (&self.revision, Type::INT4)];
        let rows = db.query(sql, &[&this[..], values].concat()).await?;
        Ok(Self::read(rows.first().ok_or(Refusal::Conflict)?)?)
    }

    /// `confirmRow`: gives the operation its destination. One that has it already has to be asked for
    /// the same.
    async fn confirm(
        self,
        db: &mut Session,
        destination: Destination,
    ) -> Result<Self, Stop<Refusal>> {
        let request = Request {
            draft: self.draft.clone(),
            destination,
            command: self.command.clone(),
            line: self.line.clone(),
        };
        let fingerprint = request.fingerprint(&self.account, &self.id);
        let is_confirmed = self.request.is_some();
        if is_confirmed && self.fingerprint.as_ref() != Some(&fingerprint) {
            return Err(Refusal::Conflict.into());
        }
        if !is_confirmed && (self.status != Status::Prepared || self.is_due) {
            return Err(Refusal::Expired.into());
        }
        if let Destination::Existing { list } = &request.destination {
            let owned = commands::owned(db, list, &self.account).await?;
            owned.ok_or(Refusal::Missing)?;
        }
        if is_confirmed {
            return Ok(self);
        }
        let request = js::stringify(&request.json());
        let values: [Param<'_>; 2] = [(&request, Type::TEXT), (&fingerprint, Type::TEXT)];
        self.changed(db, CONFIRM, &values).await
    }

    /// `lineInput`: what was confirmed. None before that, and a refusal for a request that is not the
    /// one its fingerprint covers, or not of the Product the Catalog is asked about.
    fn addition(&self) -> Result<Option<Addition<'_>>, Refusal> {
        let Some(request) = &self.request else {
            return Ok(None);
        };
        let fingerprint = request.fingerprint(&self.account, &self.id);
        if self.fingerprint != Some(fingerprint) || request.draft != self.draft {
            return Err(Refusal::Conflict);
        }
        Ok(Some(Addition {
            command: &request.command,
            list: request.destination.list(),
            line: &request.line,
            product: &request.draft.product,
            quantity: request.draft.quantity,
        }))
    }

    fn creation(&self) -> Option<Creation<'_>> {
        self.request.as_ref()?.destination.creation()
    }

    /// The receipt the addition left on its list, which alone says that it was made. That of a new
    /// list is proved too.
    async fn receipt(&self, db: &mut Session) -> Result<Option<Value>, Stop<Refusal>> {
        let Some(addition) = self.addition()? else {
            return Ok(None);
        };
        let Some(done) = commands::addition(db, addition, &self.account).await? else {
            return Ok(None);
        };
        if let Some(creation) = self.creation() {
            let created = commands::creation(db, creation, &self.account).await?;
            created.ok_or(Refusal::Conflict)?;
        }
        Ok(Some(done.receipt))
    }

    /// `lockIntent`
    async fn lock_intent(&self, db: &mut Session) -> Result<(), Stop<Refusal>> {
        if self.intent.is_some() {
            let locked = db.query(LOCK_CLAIMED, &self.claimed()).await?;
            locked.first().ok_or(Refusal::Conflict)?;
        }
        Ok(())
    }

    fn claimed(&self) -> [Param<'_>; 3] {
        [
            (&self.intent, Type::TEXT),
            (&self.account, Type::TEXT),
            (&self.intent_revision, Type::INT4),
        ]
    }

    /// Ends the operation, and the guest's intent with it. Both rows are locked by now.
    async fn end(
        &self,
        db: &mut Session,
        status: Status,
        rejection: Option<&str>,
    ) -> Result<Self, Stop<Refusal>> {
        let values: [Param<'_>; 2] = [(&status.name(), Type::TEXT), (&rejection, Type::TEXT)];
        let ended = self.changed(db, END, &values).await?;
        if self.intent.is_some() {
            let status = if status == Status::Applied {
                "claimed"
            } else {
                "expired"
            };
            let status: [Param<'_>; 1] = [(&status, Type::TEXT)];
            let values = [&self.claimed()[..], &status].concat();
            if db.execute(END_CLAIMED, &values).await? != 1 {
                return Err(Refusal::Conflict.into());
            }
        }
        Ok(ended)
    }

    /// Ends one whose time is over by whether the addition was made after all.
    async fn end_overdue(&self, db: &mut Session) -> Result<(), Stop<Refusal>> {
        self.lock_intent(db).await?;
        let status = match self.receipt(db).await? {
            Some(_) => Status::Applied,
            None => Status::Expired,
        };
        self.end(db, status, None).await.map(drop)
    }

    /// `output`: the operation as its account sees it. Without a receipt, what was sent is unknown.
    fn json(&self, receipt: Option<&Value>) -> Value {
        let status = match self.status {
            _ if receipt.is_some() => "applied",
            Status::Prepared | Status::Confirmed if self.is_due => "expired",
            Status::Sent | Status::Applied => "unknown",
            status => status.name(),
        };
        let mut line = json!(self.line);
        let result = receipt.map(|receipt| {
            line = receipt["lineResults"][0]["lineId"].clone();
            let lines = receipt["lineResults"].as_array().into_iter().flatten();
            let told = lines.map(|line| {
                json!({
                    "operationId": line["operationId"],
                    "lineId": line["lineId"],
                    "status": line["status"],
                    "errorCode": null,
                })
            });
            let mut receipt = receipt.clone();
            receipt["lineResults"] = told.collect();
            json!({ "receipt": receipt })
        });
        let lines = match status {
            "applied" | "unknown" | "rejected" => json!([{
                "operationId": self.id,
                "lineId": line,
                "status": status,
                "errorCode": self.rejection.as_ref().filter(|_| status == "rejected"),
            }]),
            _ => json!([]),
        };
        json!({
            "operationId": self.id,
            "revision": self.revision,
            "sendRevision": self.sent,
            "status": status,
            "draft": self.draft.json(),
            "request": self.request.as_ref().map(Request::json),
            "createdAt": self.created_at,
            "terminalAt": self.terminal_at,
            "lineResults": lines,
            "result": result,
        })
    }

    fn cursor(&self) -> String {
        BASE64_URL_SAFE_NO_PAD.encode(js::stringify(&json!([self.created_at, self.id])))
    }
}

/// Where a page ended, for no more than what `Operation::cursor` writes. Either host reads the
/// other's.
fn after(cursor: &str) -> Option<(String, String)> {
    let told = BASE64_URL_SAFE_NO_PAD.decode(cursor).ok()?;
    let told: Value = serde_json::from_slice(&told).ok()?;
    let [at, id] = told.as_array()?.as_slice() else {
        return None;
    };
    let at = at.as_str().filter(|at| is_time(at))?;
    Some((at.to_owned(), identifier(id)?))
}

/// Where a body wants the addition to go. That is checked before any row is read.
fn destination(body: &Value) -> Result<Destination, Refusal> {
    let requested = body.get("destination").and_then(Destination::requested);
    requested.ok_or(Refusal::Invalid)
}

/// Whether a body names this revision, as JavaScript compares the two.
fn names(body: &Value, revision: Option<i32>) -> bool {
    let given = body
        .get("revision")
        .filter(|given| given.is_null() || given.is_number());
    given.is_some_and(|given| given.as_f64() == revision.map(f64::from))
}

/// What a guest kept, as far as an operation takes it over.
#[derive(Clone, Debug)]
struct Saved {
    id: String,
    revision: i32,
    /// Whether it waits for an account to claim it.
    is_waiting: bool,
    command: String,
    line: String,
    /// A draft that lacks its quantity.
    draft: Value,
}

impl Saved {
    async fn find(
        db: &mut Session,
        sql: &str,
        id: &str,
        guest: &Guest,
    ) -> Result<Self, Stop<Refusal>> {
        let rows = db
            .query(
                sql,
                &[
                    (&id, Type::TEXT),
                    (&guest.fingerprint, Type::TEXT),
                    (&guest.id, Type::TEXT),
                ],
            )
            .await?;
        let row = rows.first().ok_or(Refusal::Missing)?;
        Ok(Self {
            id: id.to_owned(),
            revision: column(row, 0)?,
            is_waiting: column(row, 1)?,
            command: column(row, 2)?,
            line: column(row, 3)?,
            draft: json!({
                "product": {
                    "catalogItemId": column::<&str>(row, 4)?,
                    "productId": column::<&str>(row, 5)?,
                    "selectedOptions": column::<Value>(row, 6)?,
                },
                "sourceSurface": column::<&str>(row, 7)?,
            }),
        })
    }
}

/// Ends the transaction as what was done in it ended.
async fn settle<T>(db: &mut Session, done: Result<T, Stop<Refusal>>) -> Result<T, Stop<Refusal>> {
    let stop = match done {
        Ok(done) => {
            db.commit().await?;
            return Ok(done);
        }
        Err(stop) => stop,
    };
    // A connection that cannot roll back is closed, which does. Nothing is tried again on it.
    match (db.rollback().await, stop) {
        (Err(_), Stop::Refused(Refusal::Overtaken)) => Err(Refusal::Conflict.into()),
        (_, stop) => Err(stop),
    }
}

pub struct Recovery {
    pub collections: Pool,
    pub catalog: Pool,
}

impl Recovery {
    /// A connection to Collections, once these operations are on.
    async fn open(&self) -> Result<Session, Stop<Refusal>> {
        let mut db = self.collections.session().await?;
        let activated = db.query(ACTIVATED, &[]).await?;
        activated.first().ok_or(Refusal::Disabled)?;
        Ok(db)
    }

    /// `validateProduct`. Asked while no connection to Collections is held.
    async fn known(&self, product: &Product) -> Result<(), Refusal> {
        match catalog::judge(&self.catalog, product).await {
            Some(Verdict::Exact) => Ok(()),
            Some(_) => Err(Refusal::Invalid),
            None => Err(Refusal::Catalog),
        }
    }

    /// Begins an operation that adds nothing yet, after those whose time is over have ended.
    pub async fn prepare(&self, body: &Value, account: &str) -> Result<Value, Stop<Refusal>> {
        drop(self.open().await?);
        let draft = Draft::given(body).ok_or(Refusal::Invalid)?;
        self.known(&draft.product).await?;
        let mut db = self.collections.session().await?;
        db.begin().await?;
        let ended = end_overdue(&mut db, account).await;
        settle(&mut db, ended).await?;
        db.begin().await?;
        let prepared = Operation::insert(&mut db, account, &draft, None).await;
        Ok(settle(&mut db, prepared).await?.json(None))
    }

    pub async fn confirm(
        &self,
        id: &str,
        body: &Value,
        account: &str,
    ) -> Result<Value, Stop<Refusal>> {
        let mut db = self.open().await?;
        let destination = destination(body)?;
        db.begin().await?;
        let confirmed = confirm(&mut db, id, body, destination, account).await;
        Ok(settle(&mut db, confirmed).await?.json(None))
    }

    /// Says that the caller is about to apply the operation. Only the revision this answers can be
    /// applied.
    pub async fn begin_send(
        &self,
        id: &str,
        body: &Value,
        account: &str,
    ) -> Result<Value, Stop<Refusal>> {
        let mut db = self.open().await?;
        db.begin().await?;
        let begun = begin_send(&mut db, id, body, account).await;
        Ok(settle(&mut db, begun).await?.json(None))
    }

    /// Makes the addition, in one transaction with the row that says what became of it. One that has
    /// been made answers what it did.
    pub async fn apply(
        &self,
        id: &str,
        body: &Value,
        context: &Context,
        commits: &Commits,
    ) -> Result<Value, Stop<Refusal>> {
        let mut db = self.open().await?;
        let before = Operation::find(&mut db, FIND, id, &context.for_account_id).await?;
        let before = before.ok_or(Refusal::Missing)?;
        if before.status == Status::Expired {
            return Err(Refusal::Expired.into());
        }
        if !names(body, before.sent) {
            return Err(Refusal::Conflict.into());
        }
        if before.status == Status::Rejected {
            before.addition()?;
            return Ok(before.json(None));
        }
        if let Some(receipt) = before.receipt(&mut db).await? {
            return Ok(before.json(Some(&receipt)));
        }
        drop(db);
        self.known(&before.draft.product).await?;

        let mut db = self.collections.session().await?;
        let mut is_second = false;
        let applied = loop {
            db.begin().await?;
            let applied = apply(&mut db, &before, context).await;
            match settle(&mut db, applied).await {
                Err(Stop::Refused(Refusal::Overtaken)) if !is_second => is_second = true,
                applied => break applied?,
            }
        };
        commits.record(NAME, &applied.stored);
        Ok(applied.operation.json(applied.receipt.as_ref()))
    }

    /// Null for an operation the account does not have.
    pub async fn get(&self, id: &str, account: &str) -> Result<Value, Stop<Refusal>> {
        let mut db = self.open().await?;
        let Some(operation) = Operation::find(&mut db, FIND, id, account).await? else {
            return Ok(Value::Null);
        };
        let receipt = operation.receipt(&mut db).await?;
        Ok(operation.json(receipt.as_ref()))
    }

    /// The account's operations, oldest first, without asking their lists what became of them.
    pub async fn list(&self, cursor: Option<&str>, account: &str) -> Result<Value, Stop<Refusal>> {
        let mut db = self.open().await?;
        let after = match cursor.filter(|cursor| !cursor.is_empty()) {
            None => None,
            Some(cursor) => Some(after(cursor).ok_or(Refusal::Invalid)?),
        };
        let (at, id) = after.unzip();
        let rows = db
            .query(
                PAGE,
                &[(&account, Type::TEXT), (&at, Type::TEXT), (&id, Type::TEXT)],
            )
            .await?;
        let shown = rows.iter().take(SHOWN).map(Operation::read);
        let shown = shown.collect::<Result<Vec<_>, _>>()?;
        let last = shown.last().filter(|_| rows.len() > SHOWN);
        Ok(json!({
            "items": shown.iter().map(|one| one.json(None)).collect::<Vec<_>>(),
            "nextCursor": last.map(Operation::cursor),
        }))
    }

    /// `reserveAnonymous`: takes over what a guest kept, as an operation that is confirmed at once.
    pub async fn reserve(
        &self,
        guest: Option<&Guest>,
        body: &Value,
        account: &str,
    ) -> Result<Value, Stop<Refusal>> {
        let mut db = self.open().await?;
        let destination = destination(body)?;
        let intent = body.get("intentId").and_then(identifier);
        let (guest, intent) = guest.zip(intent).ok_or(Refusal::Invalid)?;
        let saved = Saved::find(&mut db, SAVED, &intent, guest).await?;
        let mut draft = saved.draft.clone();
        draft["trackedQuantity"] = body.get("trackedQuantity").cloned().unwrap_or_default();
        let draft = Draft::given(&draft).ok_or(Refusal::Invalid)?;
        drop(db);
        self.known(&draft.product).await?;

        let mut db = self.collections.session().await?;
        db.begin().await?;
        let reserved = reserve(&mut db, guest, saved, &draft, destination, account).await;
        Ok(settle(&mut db, reserved).await?.json(None))
    }
}

/// `expire`: ends what is overdue of an account and forgets what ended long ago. One whose list or
/// intent does not bear it out stays as it is.
async fn end_overdue(db: &mut Session, account: &str) -> Result<(), Stop<Refusal>> {
    let overdue = db.query(OVERDUE, &[(&account, Type::TEXT)]).await?;
    let mut ended: Vec<&str> = Vec::new();
    for row in &overdue {
        if !Status::read(row)?.is_under_way() {
            ended.push(column(row, 0)?);
            continue;
        }
        match Operation::read(row)?.end_overdue(db).await {
            Ok(()) | Err(Stop::Refused(Refusal::Conflict | Refusal::Unproven)) => {}
            Err(stop) => return Err(stop),
        }
    }
    db.execute(FORGET, &[(&ended, Type::TEXT_ARRAY)]).await?;
    Ok(())
}

async fn confirm(
    db: &mut Session,
    id: &str,
    body: &Value,
    destination: Destination,
    account: &str,
) -> Result<Operation, Stop<Refusal>> {
    let operation = Operation::find(db, LOCK, id, account).await?;
    let operation = operation.ok_or(Refusal::Missing)?;
    if !names(body, Some(operation.revision)) {
        return Err(Refusal::Conflict.into());
    }
    operation.confirm(db, destination).await
}

async fn begin_send(
    db: &mut Session,
    id: &str,
    body: &Value,
    account: &str,
) -> Result<Operation, Stop<Refusal>> {
    let operation = Operation::find(db, LOCK, id, account).await?;
    let operation = operation.ok_or(Refusal::Missing)?;
    if !names(body, Some(operation.revision)) || operation.status != Status::Confirmed {
        return Err(Refusal::Conflict.into());
    }
    if operation.is_due {
        return Err(Refusal::Expired.into());
    }
    operation.changed(db, SEND, &[]).await
}

/// An operation that was applied, now or before.
struct Applied {
    operation: Operation,
    /// None when the list refused the line.
    receipt: Option<Value>,
    /// What this transaction stored.
    stored: Vec<Stored>,
}

/// What `before` was read as is read again under its lock, since another request may have applied it.
async fn apply(
    db: &mut Session,
    before: &Operation,
    context: &Context,
) -> Result<Applied, Stop<Refusal>> {
    let account = &context.for_account_id;
    let operation = Operation::find(db, LOCK, &before.id, account).await?;
    let operation = operation.ok_or(Refusal::Missing)?;
    if operation.status == Status::Expired {
        return Err(Refusal::Expired.into());
    }
    if operation.sent != before.sent || operation.fingerprint != before.fingerprint {
        return Err(Refusal::Conflict.into());
    }
    if let Some(receipt) = operation.receipt(db).await? {
        return Ok(Applied {
            operation,
            receipt: Some(receipt),
            stored: Vec::new(),
        });
    }
    let addition = operation.addition()?;
    let is_sent = operation.status == Status::Sent && !operation.is_due;
    let addition = addition.filter(|_| is_sent).ok_or(Refusal::Expired)?;
    operation.lock_intent(db).await?;

    let mut stored = Vec::new();
    let version = match operation.creation() {
        Some(creation) => {
            let created = commands::create(db, creation, context).await?;
            stored.extend(created.stored);
            created.version
        }
        None => {
            let owned = commands::owned(db, addition.list, account).await?;
            owned.ok_or(Refusal::Missing)?.1
        }
    };
    let (operation, receipt) = match commands::add(db, addition, version, context).await? {
        Outcome::Done(done) => {
            stored.extend(done.stored);
            let ended = operation.end(db, Status::Applied, None).await?;
            (ended, Some(done.receipt))
        }
        Outcome::Rejected(rejected) => {
            let code = Some(rejected.code());
            (operation.end(db, Status::Rejected, code).await?, None)
        }
    };
    Ok(Applied {
        operation,
        receipt,
        stored,
    })
}

/// The operation of a guest's intent: the one this account has of it, or a new one.
async fn reserve(
    db: &mut Session,
    guest: &Guest,
    before: Saved,
    draft: &Draft,
    destination: Destination,
    account: &str,
) -> Result<Operation, Stop<Refusal>> {
    let rows = db.query(OF_INTENT, &[(&before.id, Type::TEXT)]).await?;
    if let Some(row) = rows.first() {
        let operation = Operation::read(row)?;
        if operation.account != account || operation.draft != *draft {
            return Err(Refusal::Conflict.into());
        }
        return operation.confirm(db, destination).await;
    }
    let mut saved = Saved::find(db, LOCK_SAVED, &before.id, guest).await?;
    if !saved.is_waiting || saved.revision != before.revision {
        return Err(Refusal::Conflict.into());
    }
    let creation = destination.creation();
    let claimed = db
        .execute(
            CLAIM_SAVED,
            &[
                (&saved.id, Type::TEXT),
                (&saved.revision, Type::INT4),
                (&guest.fingerprint, Type::TEXT),
                (&account, Type::TEXT),
                (&destination.list(), Type::TEXT),
                (&creation.map(|creation| creation.command), Type::TEXT),
                (&creation.map(|creation| creation.title), Type::TEXT),
                (&draft.quantity, Type::INT8),
            ],
        )
        .await?;
    if claimed != 1 {
        return Err(Refusal::Conflict.into());
    }
    saved.revision += 1;
    let operation = Operation::insert(db, account, draft, Some(&saved)).await?;
    operation.confirm(db, destination).await
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "2026-12-24T10:00:00.000Z";

    fn draft() -> Draft {
        Draft::given(&json!({
            "product": {
                "catalogItemId": "itm_1",
                "productId": "itm_1::finish:foil",
                "selectedOptions": [{ "dimensionId": "finish", "optionId": "foil" }],
            },
            "trackedQuantity": 2,
            "sourceSurface": "search",
        }))
        .unwrap()
    }

    fn request(destination: Value) -> Request {
        Request {
            draft: draft(),
            destination: Destination::exact(&destination).unwrap(),
            command: "slc_add".into(),
            line: "sll_1".into(),
        }
    }

    fn new() -> Value {
        json!({ "kind": "new", "listId": "svl_1", "createCommandId": "slc_new", "title": "Caf\u{e9} \"wants\"" })
    }

    fn existing() -> Value {
        json!({ "kind": "existing", "listId": "svl_1" })
    }

    fn operation(status: Status, request: Option<Request>) -> Operation {
        Operation {
            id: "slo_1".into(),
            account: "acc_1".into(),
            revision: 3,
            sent: None,
            status,
            draft: draft(),
            fingerprint: request
                .as_ref()
                .map(|one| one.fingerprint("acc_1", "slo_1")),
            request,
            rejection: None,
            command: "slc_add".into(),
            line: "sll_1".into(),
            intent: None,
            intent_revision: None,
            created_at: AT.into(),
            terminal_at: None,
            is_due: false,
        }
    }

    /// The expected values are `savedListFingerprint`'s for the same operations.
    #[test]
    fn a_fingerprint_is_the_typescript_ones() {
        assert_eq!(
            request(new()).fingerprint("acc_1", "slo_1"),
            "sha256:v1:3edee86c1bdc188fdef05b4e695a4dc416d3b9105f58304088dd9cc24a420e64"
        );
        assert_eq!(
            request(existing()).fingerprint("acc_1", "slo_1"),
            "sha256:v1:751b423aa5a1ed87a366abc1844a4de92bb478e1bda326c3ab8f33175ee417f1"
        );
    }

    #[test]
    fn a_draft_and_a_request_are_read_as_they_were_written() {
        for destination in [new(), existing()] {
            let request = request(destination);
            assert_eq!(Draft::given(&request.json()), Some(draft()));
            assert_eq!(Request::stored(&request.json()), Some(request));
        }
        let changed = |key: &str, value: Value| {
            let mut request = request(existing()).json();
            request[key] = value;
            Request::stored(&request)
        };
        assert!(changed("trackedQuantity", json!(1_000_000.0)).is_some());
        for (key, value) in [
            ("product", json!(null)),
            ("trackedQuantity", json!("2")),
            ("trackedQuantity", json!(0)),
            ("trackedQuantity", json!(1.5)),
            ("trackedQuantity", json!(1_000_001)),
            ("sourceSurface", json!("cart")),
            ("destination", json!({ "listId": "svl_1" })),
            ("addCommandId", json!(" slc_add")),
            ("lineId", json!(7)),
        ] {
            assert_eq!(changed(key, value.clone()), None, "{key} {value}");
        }
    }

    #[test]
    fn only_what_was_confirmed_is_an_addition() {
        let prepared = operation(Status::Prepared, None);
        assert!(prepared.addition().unwrap().is_none());
        let confirmed = operation(Status::Confirmed, Some(request(new())));
        let addition = confirmed.addition().unwrap().unwrap();
        assert_eq!(
            (
                addition.command,
                addition.list,
                addition.line,
                addition.quantity
            ),
            ("slc_add", "svl_1", "sll_1", 2)
        );
        assert_eq!(confirmed.creation().unwrap().command, "slc_new");
        type Change = fn(&mut Operation);
        let changes: [Change; 5] = [
            |one| one.fingerprint = None,
            |one| one.id = "slo_2".into(),
            |one| one.account = "acc_2".into(),
            |one| one.request = Some(request(existing())),
            |one| one.draft.quantity = 3,
        ];
        for (at, change) in changes.iter().enumerate() {
            let mut changed = confirmed.clone();
            change(&mut changed);
            assert_eq!(changed.addition().unwrap_err(), Refusal::Conflict, "{at}");
        }
    }

    #[test]
    fn a_status_is_read_by_the_name_it_has() {
        for (at, (name, status)) in STATUSES.into_iter().enumerate() {
            assert_eq!((status as usize, status.name()), (at, name));
        }
        let under_way = STATUSES.map(|(_, status)| status.is_under_way());
        assert_eq!(under_way, [true, true, true, false, false, false]);
    }

    #[test]
    fn an_operation_tells_no_more_than_its_receipt_proves() {
        let told = |status, is_due, receipt: Option<&Value>| {
            let mut operation = operation(status, Some(request(existing())));
            operation.is_due = is_due;
            if status == Status::Rejected {
                operation.rejection = Some("list-archived".into());
            }
            let told = operation.json(receipt);
            let line = &told["lineResults"][0];
            let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
            [
                text(&told["status"]),
                text(&line["status"]),
                text(&line["lineId"]),
                text(&line["errorCode"]),
            ]
        };
        assert_eq!(
            told(Status::Prepared, false, None),
            ["prepared", "", "", ""]
        );
        assert_eq!(told(Status::Prepared, true, None), ["expired", "", "", ""]);
        assert_eq!(told(Status::Confirmed, true, None), ["expired", "", "", ""]);
        assert_eq!(told(Status::Expired, true, None), ["expired", "", "", ""]);
        for status in [Status::Sent, Status::Applied] {
            assert_eq!(
                told(status, true, None),
                ["unknown", "unknown", "sll_1", ""]
            );
        }
        let rejected = ["rejected", "rejected", "sll_1", "list-archived"];
        assert_eq!(told(Status::Rejected, false, None), rejected);
        let receipt = json!({
            "commandId": "slc_add",
            "lineResults": [{ "operationId": "discovery-add", "status": "merged", "lineId": "sll_0", "error": null }],
        });
        for status in [Status::Sent, Status::Rejected] {
            assert_eq!(
                told(status, true, Some(&receipt)),
                ["applied", "applied", "sll_0", ""]
            );
        }
        assert_eq!(
            operation(Status::Sent, None).json(Some(&receipt))["result"],
            json!({
                "receipt": {
                    "commandId": "slc_add",
                    "lineResults": [{ "operationId": "discovery-add", "lineId": "sll_0", "status": "merged", "errorCode": null }],
                },
            })
        );
    }

    #[test]
    fn a_revision_is_compared_as_javascript_does() {
        let is = |given: Value, revision| names(&json!({ "revision": given }), revision);
        assert!(is(json!(3), Some(3)) && is(json!(3.0), Some(3)) && is(json!(null), None));
        assert!(!is(json!("3"), Some(3)) && !is(json!(2), Some(3)) && !is(json!(null), Some(3)));
        assert!(!is(json!("3"), None) && !is(json!(0), None));
        for body in [json!({}), json!([]), json!("revision"), json!(3)] {
            assert!(!names(&body, None) && !names(&body, Some(3)), "{body}");
        }
    }

    /// The text is what the TypeScript's `list` makes of the same row.
    #[test]
    fn a_cursor_is_the_typescript_ones_and_only_that() {
        let cursor = operation(Status::Prepared, None).cursor();
        assert_eq!(cursor, "WyIyMDI2LTEyLTI0VDEwOjAwOjAwLjAwMFoiLCJzbG9fMSJd");
        assert_eq!(after(&cursor), Some((AT.to_owned(), "slo_1".to_owned())));
        for refused in [
            json!([AT]),
            json!([AT, "slo_1", 1]),
            json!([AT, ""]),
            json!(["2026-12-24", "slo_1"]),
            json!(["0999-12-24T10:00:00.000Z", "slo_1"]),
            json!(["+010000-01-01T00:00:00.000Z", "slo_1"]),
            json!(["-000001-01-01T00:00:00.000Z", "slo_1"]),
            json!([7, "slo_1"]),
            json!({}),
        ] {
            let cursor = BASE64_URL_SAFE_NO_PAD.encode(refused.to_string());
            assert_eq!(after(&cursor), None, "{refused}");
        }
        assert_eq!(after("!"), None);
    }
}
