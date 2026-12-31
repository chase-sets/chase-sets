//! A commit: one unit for each row its seller asked for, which puts the row into
//! stock and asks for its draft listing (`processNextCommitBatchWorkUnit` and
//! `commitSingleRow` of api/runtime.ts).
use super::{
    batch, certificate, column,
    create::OPEN,
    cutover::SHADOW,
    execute, failed, now_ms, progress, query,
    records::{Stored, held_links},
    stock::{self, Unclear},
};
use crate::{
    commit::{Adjustment, Draft, NewItem, Origin, Received, Refused, made},
    gate::{Gate, skus},
    input::{Asked, Input, Terms},
    matching::Records,
    plan::{self, ABOVE, Entry, MOST, Plan, Setting, Short, Target, insufficient, short},
    selection::{product, read_choices},
    snapshot::Mode,
};
use chase_sets_inventory_draft_listing_message::Authority;
use chase_sets_inventory_order_reservation_runner::{
    postgres::{Scope, snapshot},
    receipt::Attempt,
};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Error, Handler,
        append::{Context, Decided, now},
        lane::{
            Claim, DurableJobStatus, Ended, Halt, Held, Lane, Parent, Record, Unit, UnitEnd,
            UnitState,
        },
    },
};
use serde_json::{Value, json};
use std::{
    cell::Cell,
    sync::{Arc, Mutex, PoisonError},
};
use tokio_postgres::types::ToSql;

const FAMILY: &str = "import-commit-row";
/// As long as a unit's claim. The row's ends with its transaction.
const CLAIM_MS: &str = "120000";

/// Why a commit stopped, as its unit and its job keep it.
const NO_CONTEXT: &str = "import_commit_missing_event_context";
const EXPORT: &str = "import_commit_refused_connector_shadow";

/// What its asker reads of that.
pub(crate) fn words(code: Option<&str>) -> &'static str {
    match code {
        Some(NO_CONTEXT) => "Import commit context is unavailable.",
        Some(EXPORT) => {
            "This import was checked automatically from your TCGplayer listings to show how they match the Catalog. It is never applied."
        }
        _ => "Import row commit failed; reconciliation is required.",
    }
}

/// `loadCommitInput`, of a batch the seller still has, without its rows.
const INPUT: &str = "SELECT input.snapshot_hash, input.row_count, batch.source_key
     FROM inventory_import_commit_inputs AS input
     JOIN inventory_import_batches AS batch
       ON batch.batch_id = input.batch_id AND batch.account_id = input.account_id
     WHERE input.input_id = $1 AND input.account_id = $2 AND input.batch_id = $3
       AND input.tenant_id = $4 AND input.actor_user_id = $5 AND input.snapshot_version = 1
       AND jsonb_typeof(input.accepted_rows) = 'array'";
const INPUT_ROWS: &str = "SELECT entry.value FROM inventory_import_commit_inputs AS input
     CROSS JOIN LATERAL jsonb_array_elements(input.accepted_rows) WITH ORDINALITY AS entry(value, position)
     WHERE input.input_id = $1
     ORDER BY entry.position";
/// Gives a job back the attempt of a look that only gave it its units, before it is
/// queued again (`handOffClaim`).
const REFUND: &str = "UPDATE inventory_import_batch_jobs
     SET attempt_count = GREATEST(attempt_count - 1, 0) WHERE job_id = $1";
/// The units of a commit's rows, as the incumbent enqueues them.
const FILL: &str = "INSERT INTO inventory_import_batch_work_units
       (job_id, unit_id, unit_kind, state, payload, created_at, updated_at)
     SELECT $1, entry.value->>'row_id', 'commit-row-v1', 'queued',
       jsonb_build_object('rowNumber', entry.value->'row_number'), now(), now()
     FROM inventory_import_commit_inputs AS input
     CROSS JOIN LATERAL jsonb_array_elements(input.accepted_rows) AS entry(value)
     WHERE input.input_id = $2
     ON CONFLICT (job_id, unit_id) DO NOTHING";
pub(crate) const CLAIM: &str = "UPDATE inventory_import_batch_rows
           SET commit_generation = commit_generation + 1,
               commit_claim_token = $3,
               commit_claimed_until = clock_timestamp() + ($4::text || ' milliseconds')::interval,
               updated_at = clock_timestamp()
           WHERE row_id = $1 AND batch_id = $2
             AND (status = 'accepted' OR status = 'committed')
             AND (status = 'committed' OR commit_claim_token IS NULL OR commit_claimed_until <= clock_timestamp()
                  OR commit_claim_token = $3)
           RETURNING status, committed_inventory_item_id, committed_listing_id, commit_generation";
const ORIGIN: &str = "SELECT name, ship_from_code, ship_from_address
     FROM inventory_storage_locations
     WHERE storage_location_id = $1 AND account_id = $2";
/// `enqueueInventoryDraftListingMessage`.
pub(crate) const OFFER: &str = "INSERT INTO inventory_import_draft_listing_outbox
       (message_id, tenant_id, account_id, performed_by_user_id, import_batch_id, import_row_id, message)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
     ON CONFLICT (message_id) DO NOTHING";
pub(crate) const COMMITTED: &str = "UPDATE inventory_import_batch_rows
         SET status = 'committed', committed_inventory_item_id = $2, committed_listing_id = $3,
             committed_at = COALESCE(committed_at, $4::text::timestamptz),
             commit_claim_token = NULL, commit_claimed_until = NULL, updated_at = clock_timestamp()
         WHERE row_id = $1 AND batch_id = $5
           AND ($6::text IS NULL OR (commit_claim_token = $6 AND commit_claimed_until > clock_timestamp()))";
pub(crate) const COUNTED: &str = "UPDATE inventory_import_batches
         SET committed_count = committed_count + 1,
             status = CASE
               WHEN accepted_count > 0 AND committed_count + 1 = accepted_count THEN 'committed'
               ELSE 'uploaded'
             END,
             updated_at = clock_timestamp()
         WHERE batch_id = $1 AND account_id = $2
         RETURNING committed_count, accepted_count, status";
const CODE: &str = "SELECT error_message FROM inventory_import_batch_work_units
     WHERE job_id = $1 AND unit_id = $2";
pub(crate) const PENDING: &str = "SELECT count(*)::integer AS pending
             FROM inventory_import_batch_work_units
             WHERE job_id = $1
               AND state NOT IN ('completed', 'failed', 'skipped')";
/// The units of a commit, and whether each of them and its row say that the row is
/// in stock, or that it was refused as its item could not give up the stock
/// (`censusImportCommitParent` of read-model/queries.ts).
const CENSUS: &str = "SELECT unit.unit_id, unit.payload->'rowNumber' AS row_number,
       (unit.unit_kind = 'commit-row-v1'
         AND unit.claim_owner_id IS NULL AND unit.claim_token IS NULL AND unit.claimed_until IS NULL
         AND unit.result->>'rowId' = unit.unit_id AND outcome.batch_id = $2
         AND unit.result->>'status' = outcome.status
         AND (unit.state = 'completed' AND outcome.status = 'committed'
             AND outcome.commit_generation >= 1 AND outcome.committed_at IS NOT NULL
           OR unit.state = 'skipped' AND outcome.status = 'rejected'
             AND outcome.committed_at IS NULL)) IS TRUE AS settled
     FROM inventory_import_batch_work_units AS unit
     LEFT JOIN inventory_import_batch_rows AS outcome ON outcome.row_id = unit.unit_id
     WHERE unit.job_id = $1";

impl From<Refused> for Error {
    fn from(Refused: Refused) -> Self {
        Self::Handler
    }
}

/// Why a row was not put into stock. Nothing is written of it.
pub(super) enum Undone {
    /// It alone is refused, in these words, and the rest of the commit goes on.
    Refused(String),
    /// So is one whose item has a history that does not add up, once it was read
    /// twice: a hold placed between two of its reads looks the same.
    Unreadable,
    Halt(Halt),
}

impl From<Halt> for Undone {
    fn from(halt: Halt) -> Self {
        Self::Halt(halt)
    }
}

impl From<Error> for Undone {
    fn from(error: Error) -> Self {
        Self::Halt(error.into())
    }
}

impl From<Refused> for Undone {
    fn from(refused: Refused) -> Self {
        Error::from(refused).into()
    }
}

/// The rows of the commit that was worked on last, under its job. There may be tens
/// of thousands, so they are read and checked once rather than for each of them.
static LAST: Mutex<Option<(String, Arc<Input>)>> = Mutex::new(None);

fn last() -> std::sync::MutexGuard<'static, Option<(String, Arc<Input>)>> {
    LAST.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Lets go of the rows of a commit that is over.
pub(super) fn forget() {
    *last() = None;
}

fn known(job: &str) -> Option<Arc<Input>> {
    let last = last();
    let (of, input) = last.as_ref()?;
    (of == job).then(|| Arc::clone(input))
}

/// What the job was asked to commit, and its rows as they are stored.
async fn stored(
    handler: &Handler<'_>,
    job: &Record,
) -> Result<(Asked, Vec<tokio_postgres::Row>), Error> {
    let named = |id: &Value| match id.as_str() {
        Some(id) if !id.is_empty() => Ok(id.to_owned()),
        _ => Err(Error::State),
    };
    let id = named(&job.payload["commit"]["inputId"])?;
    let account = named(&job.payload["accountId"])?;
    let batch = named(&job.payload["batchId"])?;
    let audit = job.context().ok_or(Error::State)?.audit;
    let (tenant, actor) = (&audit.tenant_id, &audit.performed_by_user_id);
    let found = query(handler, INPUT, &[&id, &account, &batch, tenant, actor]).await?;
    let found = found.first().ok_or(Error::State)?;
    let rows: i32 = column(found, "row_count")?;
    let asked = Asked {
        source: column(found, "source_key")?,
        hash: column(found, "snapshot_hash")?,
        rows: usize::try_from(rows).map_err(|_| Error::State)?,
        account,
        batch,
    };
    Ok((asked, query(handler, INPUT_ROWS, &[&id]).await?))
}

/// Checks those rows, and keeps them for the job's other units.
fn checked(
    job: &Record,
    (asked, rows): (Asked, Vec<tokio_postgres::Row>),
) -> Result<Arc<Input>, Error> {
    let rows = rows.iter();
    let rows = rows.map(|row| row.try_get(0).map_err(|_| Error::Handler));
    let input = Arc::new(Input::read(asked, rows)?);
    *last() = Some((job.id.clone(), Arc::clone(&input)));
    Ok(input)
}

/// The rows the job commits.
async fn input(claim: &mut Claim<'_, '_>) -> Result<Arc<Input>, Halt> {
    let job = claim.job().clone();
    if let Some(input) = known(&job.id) {
        return Ok(input);
    }
    let read = async |held: &mut Held<'_, '_>| Ok(stored(held, &job).await?);
    // Checking them takes a while, so no transaction is open for that.
    let stored = claim.on(read).await?;
    Ok(checked(&job, stored)?)
}

/// Cuts the job into its units.
pub(super) async fn cut(claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
    let input = input(claim).await?;
    let job = claim.job().clone();
    let work = async |held: &mut Held<'_, '_>| {
        fill(held, &job).await?;
        // Its units may all have ended while it waited to be claimed again.
        if held.all_ended().await? {
            let parent = proven(held, &job, &input, None).await?;
            return held.conclude(&parent).await;
        }
        execute(held, REFUND, &[&job.id]).await?;
        held.requeue().await
    };
    claim.on(work).await
}

/// Gives each row of the job that has none a unit. Returns how many it gave.
async fn fill(handler: &Handler<'_>, job: &Record) -> Result<u64, Error> {
    let input = job.payload["commit"]["inputId"].as_str();
    let input = input.ok_or(Error::State)?;
    execute(handler, FILL, &[&job.id, &input]).await
}

/// Commits the unit's row, all of it with the end of the unit, or refuses the row.
pub(super) async fn store(lane: &impl Lane, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
    let job = claim.job().clone();
    let context = job.context();
    let context = context.ok_or_else(|| Halt::Fail(NO_CONTEXT.into()))?;
    let input = input(claim).await?;
    let unit = claim.unit().cloned().ok_or(Error::State)?;
    let row = Row::new(&context, &input, &unit)?;
    // A job that ended meanwhile puts nothing more into stock.
    let open = async |held: &mut Held<'_, '_>| {
        let open = query(held, OPEN, &[&job.id]).await?;
        Ok::<_, Halt>(!open.is_empty())
    };
    let end = async |held: &mut Held<'_, '_>, state, status: Option<&str>| {
        let result = status.map(|status| json!({ "rowId": unit.id, "status": status }));
        let end = UnitEnd {
            state,
            result: result.as_ref(),
            message: None,
        };
        held.finish(lane, end).await
    };
    let undone = Cell::new(None);
    let commit = async |held: &mut Held<'_, '_>| {
        undone.set(None);
        if !open(held).await? {
            return end(held, UnitState::Skipped, None).await;
        }
        match row.commit(held).await {
            Ok(()) => end(held, UnitState::Completed, Some("committed")).await,
            Err(Undone::Halt(halt)) => Err(halt),
            // Only undoes what the row wrote.
            Err(why) => {
                undone.set(Some(why));
                Err(Halt::Fail(String::new()))
            }
        }
    };
    let mut read = 0;
    let message = loop {
        let ended = claim.on(&commit).await;
        let undone = undone
            .take()
            .filter(|_| matches!(ended, Err(Halt::Fail(_))));
        match undone {
            Some(Undone::Refused(message)) => break message,
            Some(Undone::Unreadable) if read == 0 => read += 1,
            Some(Undone::Unreadable) => break plan::UNREADABLE.to_owned(),
            Some(Undone::Halt(_)) | None => return ended,
        }
    };
    let refusal = [(unit.id.clone(), message)];
    let refuse = async |held: &mut Held<'_, '_>| {
        if !open(held).await? {
            return end(held, UnitState::Skipped, None).await;
        }
        stock::refuse(held, row.batch, &refusal).await?;
        end(held, UnitState::Skipped, Some("rejected")).await
    };
    claim.on(refuse).await
}

/// One row being committed.
struct Row<'a> {
    scope: Scope,
    /// Its receipt. What it does to an item has another, as a step of this one.
    attempt: Attempt,
    account: &'a str,
    batch: &'a str,
    id: &'a str,
    token: &'a str,
    terms: Option<&'a Terms>,
    /// What it stocks, of which `settings` are all of the file's rows that set it.
    target: Option<Target>,
    settings: &'a [Setting],
}

impl<'a> Row<'a> {
    fn new(context: &Context, input: &'a Input, unit: &'a Unit) -> Result<Self, Error> {
        let Asked { account, batch, .. } = &input.asked;
        let (id, token) = (unit.id.as_str(), unit.token());
        if context.audit.for_account_id != *account || js::trim(account) != account {
            return Err(Error::Handler);
        }
        let intent = json!({
            "accountId": account,
            "batchId": js::trim(batch),
            "rowId": js::trim(id),
            "claimToken": js::trim(token),
        });
        let source = format!("{batch}:{id}:{token}");
        let row = input.rows.get(id).ok_or(Error::State)?;
        let target = row.terms.as_ref().and_then(|terms| {
            let Terms {
                item,
                product,
                location,
                ..
            } = terms;
            plan::target([item.as_deref(), product.as_deref(), location.as_deref()])
        });
        let settings = target
            .as_ref()
            .and_then(|target| input.settings.get(target));
        Ok(Self {
            scope: Scope::new(context, account)?,
            attempt: Attempt::new(&source, FAMILY, FAMILY, id, &intent),
            account,
            batch,
            id,
            token,
            terms: row.terms.as_ref(),
            target,
            settings: settings.map(Vec::as_slice).unwrap_or_default(),
        })
    }

    async fn commit(&self, handler: &mut Handler<'_>) -> Result<(), Undone> {
        let Self { scope, attempt, .. } = self;
        if scope.begin(handler, attempt).await?.is_some() {
            return Ok(());
        }
        // Nothing at all is written of a Live export.
        if !query(handler, SHADOW, &[&self.batch]).await?.is_empty() {
            return Err(Halt::Fail(EXPORT.into()).into());
        }
        let claim: [&(dyn ToSql + Sync); 4] = [&self.id, &self.batch, &self.token, &CLAIM_MS];
        let claimed = query(handler, CLAIM, &claim).await?;
        let claimed = claimed.first().ok_or(Error::Handler)?;
        let (item, listing) = match column(claimed, "status")? {
            "committed" => (
                column(claimed, "committed_inventory_item_id")?,
                column(claimed, "committed_listing_id")?,
            ),
            _ => self.place(handler).await?,
        };
        let result =
            json!({ "status": "committed", "inventoryItemId": item, "listingId": listing });
        Ok(scope.complete(handler, attempt, &result).await?)
    }

    /// Puts the row into stock and asks for its draft listing. It returns the ids of
    /// the item and the listing, of those it has.
    async fn place(
        &self,
        handler: &mut Handler<'_>,
    ) -> Result<(Option<String>, Option<String>), Undone> {
        let terms = self.terms.ok_or(Refused)?;
        let target = self.target.as_ref().ok_or(Refused)?;
        let (item, quantity) = self.stock(handler, terms, target).await?;
        let at = match &terms.committed_at {
            Some(at) => at.clone(),
            None => now()?,
        };
        let listing = match &item {
            Some(item) if terms.offers() && quantity > 0 => {
                Some(self.offer(handler, terms, item, quantity, &at).await?)
            }
            _ => terms.listing.clone(),
        };
        let (id, batch) = (&self.id, &self.batch);
        let committed: [&(dyn ToSql + Sync); 6] = [id, &item, &listing, &at, batch, &self.token];
        one(handler, COMMITTED, &committed).await?;
        one(handler, COUNTED, &[batch, &self.account]).await?;
        Ok((item, listing))
    }

    /// Writes the row's stock (`applyRowStock`): the item that a draft listing of it
    /// starts with, if it has one, and how many of it.
    async fn stock(
        &self,
        handler: &mut Handler<'_>,
        terms: &Terms,
        target: &Target,
    ) -> Result<(Option<String>, i64), Undone> {
        let (account, batch) = (self.account, self.batch);
        let [catalog_item, product, _] = target;
        // The seller's links hold until the stock is written.
        let links = held_links(handler, account, &skus(&terms.references)).await?;
        let gate = Gate::of(&terms.references, &links);
        if gate.refuses(Some(catalog_item), Some(product)).is_some() {
            return Err(Refused.into());
        }
        let entries = stock::locked(handler, account, target).await?;
        if terms.mode == Mode::Add {
            let delta = terms.delta.unwrap_or(0);
            let entry = plan::add(&entries, delta, terms.card).map_err(Undone::Refused)?;
            let Some(entry) = entry else {
                return self.receive(handler, terms, target, delta).await;
            };
            self.change(handler, terms, vec![(entry, delta)]).await?;
            return Ok((Some(entry.item.clone()), delta.max(0)));
        }
        let quantity = terms.set.unwrap_or(0);
        let mut plans = plan::plan(self.settings, &entries);
        match plans.remove(self.id).ok_or(Refused)? {
            Plan::Refuse { message, graded } => {
                let row = self.id.to_owned();
                let refused = Unclear {
                    row,
                    message,
                    graded,
                };
                let told = stock::told(handler, batch, vec![refused]).await?;
                let (_, message) = told.into_iter().next().ok_or(Error::State)?;
                Err(Undone::Refused(message))
            }
            Plan::Create => self.receive(handler, terms, target, quantity).await,
            Plan::Keep(entry) => {
                let left = entry.as_ref().map_or(0, |entry| entry.total);
                Ok((entry.map(|entry| entry.item), quantity.min(left)))
            }
            Plan::Set { entries, rows } => {
                let item = entries.first().map(|entry| entry.item.clone());
                if rows.len() > 1
                    && stock::imported_meanwhile(handler, batch, self.settings, &rows).await?
                {
                    return Ok((item, quantity));
                }
                let changes = entries.iter().map(|entry| (entry, quantity - entry.total));
                let changes: Vec<_> = changes.collect();
                let delta = changes.iter().map(|(_, delta)| i128::from(*delta)).sum();
                if let Some(short) = short(&entries, delta) {
                    return Err(Undone::Refused(insufficient(terms.mode, &short)));
                }
                self.change(handler, terms, changes).await?;
                Ok((item, quantity))
            }
        }
    }

    const fn records<'b, 'h>(&'b self, handler: &'b Handler<'h>) -> Stored<'b, 'h> {
        Stored {
            handler,
            account: self.account,
        }
    }

    /// Makes an item of this many, or nothing of none.
    async fn receive(
        &self,
        handler: &mut Handler<'_>,
        terms: &Terms,
        [catalog_item, _, location]: &Target,
        quantity: i64,
    ) -> Result<(Option<String>, i64), Undone> {
        if quantity <= 0 {
            return Ok((None, 0));
        }
        if quantity > MOST {
            return Err(Undone::Refused(ABOVE.into()));
        }
        let choices = read_choices(&terms.options);
        let schema = match terms.slab {
            Some(_) => self.records(handler).item(catalog_item).await?,
            None => None,
        };
        let schema = schema.as_ref().and_then(|item| item.schema.as_ref());
        let slab = terms.slab.as_ref();
        let id = made(self.id, "inv");
        let item = NewItem {
            id: &id,
            account: self.account,
            catalog_item,
            location,
            received: &Received::of(terms, quantity, now_ms()?)?,
            number: slab.and_then(|slab| slab.stated(schema, &choices)),
        };
        self.create(handler, &item, &terms.options).await?;
        Ok((Some(id), quantity))
    }

    /// Changes these entries by so many each, in one order for every import, so that
    /// two that empty the same entries do not wait on each other.
    async fn change(
        &self,
        handler: &mut Handler<'_>,
        terms: &Terms,
        mut changes: Vec<(&Entry, i64)>,
    ) -> Result<(), Undone> {
        changes.retain(|(_, delta)| *delta != 0);
        changes.sort_by(|(one, _), (other, _)| one.item.cmp(&other.item));
        for (at, (entry, delta)) in changes.into_iter().enumerate() {
            let received = match delta {
                1.. => Some(Received::of(terms, delta, now_ms()?)?),
                _ => None,
            };
            let change = Adjustment {
                item: &entry.item,
                account: self.account,
                mode: terms.mode,
                delta,
                received: received.as_ref(),
            };
            let step = match at {
                0 => "item".to_owned(),
                at => format!("item-{}", at + 1),
            };
            self.adjust(handler, &step, &change).await?;
        }
        Ok(())
    }

    /// `createItem` of inventory-items/api/runtime.ts.
    async fn create(
        &self,
        handler: &mut Handler<'_>,
        item: &NewItem<'_>,
        options: &Value,
    ) -> Result<(), Undone> {
        let intent = item.intent(options)?;
        let step = self.attempt.step("item", "item-create", item.id, &intent);
        if self.scope.begin(handler, &step).await?.is_some() {
            return Ok(());
        }
        let records = self.records(handler);
        if records.archived(item.location).await? != Some(false) {
            return Err(Refused.into());
        }
        let card = records.item(item.catalog_item).await?;
        let card = card.filter(|card| card.active).ok_or(Refused)?;
        let schema = card.schema.as_ref();
        let product = product(item.catalog_item, schema, &read_choices(options));
        let product = product.map_err(|_| Refused)?;
        let grade = schema.map(|schema| schema.graded(&product.choices));
        let grade = grade.transpose().map_err(|_| Refused)?.flatten();
        let stream = format!("inventory.item-{}", item.id);
        let history = handler.target_stream(&stream).await?;
        let known = history.iter();
        let mut known = known.filter(|event| event.kind == "inventory.item.created");
        let version = match (history.last(), known.next()) {
            (Some(last), Some(_)) => last.version,
            (Some(_), None) => return Err(Refused.into()),
            (None, _) => {
                let payload = item.created(&product, grade.as_ref());
                let graded = Some(&payload["gradedCard"]);
                certificate::claim(handler, self.account, item.id, graded).await?;
                let created = Decided {
                    kind: "inventory.item.created",
                    payload,
                };
                let context = &self.scope.context;
                handler.append(context, &stream, 0, &[created]).await?;
                1
            }
        };
        let result = json!({ "itemId": item.id, "version": version });
        Ok(self.scope.complete(handler, &step, &result).await?)
    }

    /// `adjustItem` of inventory-items/api/runtime.ts.
    async fn adjust(
        &self,
        handler: &mut Handler<'_>,
        step: &str,
        change: &Adjustment<'_>,
    ) -> Result<(), Undone> {
        let (item, intent) = (change.item, change.intent());
        let step = self.attempt.step(step, "item-adjust", item, &intent);
        if self.scope.begin(handler, &step).await?.is_some() {
            return Ok(());
        }
        // The item's own history decides. What was read of it may be behind.
        let context = &self.scope.context;
        let tenant = &context.audit.tenant_id;
        let stock = match snapshot(handler, tenant, self.account, item).await {
            Err(Error::Handler) => return Err(Undone::Unreadable),
            stock => stock?.ok_or(Refused)?,
        };
        let left = stock.item.total + change.delta;
        let short = Short::of(left.into(), stock.held.into(), change.delta.into());
        if let Some(short) = short {
            return Err(Undone::Refused(insufficient(change.mode, &short)));
        }
        if stock.item.total <= 0 && left > 0 {
            certificate::claim(handler, self.account, item, None).await?;
        }
        let version = stock.item.version;
        let adjusted = Decided {
            kind: "inventory.item.adjusted",
            payload: change.adjusted(),
        };
        let stream = format!("inventory.item-{item}");
        handler
            .append(context, &stream, version, &[adjusted])
            .await?;
        let result = json!({ "itemId": item, "version": version + 1 });
        Ok(self.scope.complete(handler, &step, &result).await?)
    }

    /// Leaves Marketplace a message that asks for the draft listing, and returns the
    /// listing's id.
    async fn offer(
        &self,
        handler: &Handler<'_>,
        terms: &Terms,
        item: &str,
        quantity: i64,
        at: &str,
    ) -> Result<String, Error> {
        let origin = query(handler, ORIGIN, &[&terms.location, &self.account]).await?;
        let origin = origin.first().ok_or(Refused)?;
        let origin = Origin {
            name: column(origin, "name")?,
            code: column(origin, "ship_from_code")?,
            address: column(origin, "ship_from_address")?,
        };
        let draft = Draft {
            batch: self.batch,
            row: self.id,
            item,
            quantity,
            committed_at: at,
            origin: &origin,
        };
        let audit = &self.scope.context.audit;
        let authority = Authority {
            tenant_id: audit.tenant_id.clone(),
            account_id: self.account.to_owned(),
            performed_by_user_id: audit.performed_by_user_id.clone(),
        };
        let message = draft.message(terms, &authority)?;
        let asked: [&(dyn ToSql + Sync); 7] = [
            &message.id(),
            &authority.tenant_id,
            &authority.account_id,
            &authority.performed_by_user_id,
            &self.batch,
            &self.id,
            message.json(),
        ];
        query(handler, OFFER, &asked).await?;
        Ok(message.listing)
    }
}

/// A write of exactly one row.
async fn one(
    handler: &Handler<'_>,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<(), Error> {
    match execute(handler, sql, params).await? {
        1 => Ok(()),
        _ => Err(Refused.into()),
    }
}

/// What the job says once one of its units ended.
pub(super) async fn parent(held: &Held<'_, '_>, ended: UnitState) -> Result<Parent, Halt> {
    let job = held.job();
    let unit = held.unit().ok_or(Error::State)?;
    if ended == UnitState::Failed {
        let code = query(held, CODE, &[&job.id, &unit.id]).await?;
        let code: Option<&str> = column(code.first().ok_or(Error::State)?, "error_message")?;
        return Ok(Parent {
            progress: failed(job, words(code)),
            result: None,
            status: DurableJobStatus::Failed,
        });
    }
    let input = known(&job.id).ok_or(Error::State)?;
    Ok(match pending(held, job).await? {
        0 => proven(held, job, &input, Some(unit)).await?,
        left => {
            let done = input.rows.len().saturating_sub(left);
            going(job, &input, done, Some(unit))
        }
    })
}

/// How many units of a job have not ended.
pub(super) async fn pending(handler: &Handler<'_>, job: &Record) -> Result<usize, Error> {
    let pending = query(handler, PENDING, &[&job.id]).await?;
    let pending: i32 = column(pending.first().ok_or(Error::State)?, "pending")?;
    usize::try_from(pending).map_err(|_| Error::State)
}

/// What the job says while it has rows left, and which was its last.
fn going(job: &Record, input: &Input, done: usize, last: Option<&Unit>) -> Parent {
    let (rows, last) = (json!(input.rows.len()), last.map(|unit| unit.id.as_str()));
    Parent {
        progress: progress("processing", done, &rows, last, "Committing rows."),
        // The incumbent stores a null for a job that has none yet.
        result: Some(job.result.clone().unwrap_or_default()),
        status: DurableJobStatus::Running,
    }
}

/// What an open commit says whose units have all ended.
pub(super) async fn ended(handler: &Handler<'_>, job: &Record) -> Result<Parent, Error> {
    let input = match known(&job.id) {
        Some(input) => input,
        None => checked(job, stored(handler, job).await?)?,
    };
    proven(handler, job, &input, None).await
}

/// What the job says at its end: that each row it was asked to commit is in stock or
/// was refused, by its unit and by the batch. A job that was cut in part goes on with the rest of
/// its rows.
async fn proven(
    handler: &Handler<'_>,
    job: &Record,
    input: &Input,
    last: Option<&Unit>,
) -> Result<Parent, Error> {
    let Asked { account, batch, .. } = &input.asked;
    let units = query(handler, CENSUS, &[&job.id, batch]).await?;
    for unit in &units {
        let row = input.rows.get(column::<&str>(unit, "unit_id")?);
        let row = row.ok_or(Error::State)?;
        let number: Option<Value> = column(unit, "row_number")?;
        if number != Some(json!(row.number)) || !column::<bool>(unit, "settled")? {
            return Err(Error::State);
        }
    }
    if units.len() < input.rows.len() && fill(handler, job).await? != 0 {
        return Ok(going(job, input, units.len(), last));
    }
    if units.is_empty() || units.len() != input.rows.len() {
        return Err(Error::State);
    }
    let batch = batch::read_page(handler, batch, account).await?;
    let batch = batch.ok_or(Error::State)?;
    let (rows, words) = (units.len(), "Commit completed.");
    Ok(Parent {
        progress: progress("completed", rows, &json!(rows), None, words),
        result: Some(json!({ "batch": batch })),
        status: DurableJobStatus::Completed,
    })
}

/// The result of a unit that failed.
pub(super) fn unit_failed(unit: &Unit, code: &str) -> Option<Value> {
    (code != NO_CONTEXT).then(|| json!({ "rowId": unit.id, "status": "rejected" }))
}
