use crate::listing::{self, COMMITTED, Listing, PAUSED, PUBLISHED, REFRESHED, REGISTERED, Status};
use crate::policy::{self, Document, Facts, Policy, Snapshot};
use crate::{Plan, REPLAY, Statement as Planned, Stop, Then, launch, readiness, statement};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay, js,
    postgres::{
        self, Audit, Handler, Projection,
        append::{Append, Context, Decided, now},
    },
    recovery::Reset,
    time::{self, Parsed},
};
use serde_json::{Value, json};
use tokio_postgres::Row;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(InventorySupply, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(InventorySupply, endpoints, owner).await
}

/// One leased step of the group's replay-only recovery (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(InventorySupply, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(InventorySupply, endpoints, owner, stream).await
}

/// `getInventoryItemSupply`, for the quantity alone. An item without its
/// location has none.
pub const SUPPLY: &str = "SELECT (item.total_quantity::bigint - active_holds.held_quantity)::bigint
     FROM marketplace_supply_items AS item
     INNER JOIN marketplace_supply_locations AS location
       ON location.storage_location_id = item.storage_location_id
     LEFT JOIN LATERAL (
       SELECT COALESCE(SUM(supply_hold.quantity), 0)::integer AS held_quantity
       FROM marketplace_supply_holds AS supply_hold
       WHERE supply_hold.item_id = item.item_id
         AND supply_hold.status = 'active'
     ) AS active_holds ON TRUE
     WHERE item.item_id = $1";

/// `discoverInventoryListingIds`: the listings created for an item before any
/// was registered. Each id is what follows the stream's 20 character prefix.
pub const CREATED: &str = "SELECT substr(stream_id, 21) FROM event_store_events
     WHERE event_type = 'marketplace.listing.created'
       AND starts_with(stream_id, 'marketplace.listing-')
       AND payload->'inventoryItemId' = to_jsonb($1::text)";

/// `listActivePolicyDocuments`, with each window in the whole milliseconds a
/// JavaScript date holds. An infinite bound has none.
const POLICIES: &str = "SELECT document_id, value,
       CASE WHEN isfinite(effective_from) THEN floor(extract(epoch FROM effective_from) * 1000)::bigint END,
       effective_until IS NOT NULL,
       CASE WHEN isfinite(effective_until) THEN floor(extract(epoch FROM effective_until) * 1000)::bigint END
     FROM platform_policy_documents
     WHERE policy_key = $1
       AND status = 'active'
     ORDER BY effective_from DESC, updated_at DESC, document_id DESC";

/// `documentVersion`: how many times the document was written.
const VERSION: &str =
    "SELECT count(*) FROM platform_policy_document_history WHERE document_id = $1";

const CATALOG: &str = "SELECT blueprint_id, category_ids
       FROM marketplace_catalog_items
      WHERE catalog_item_id = $1";

/// The same with whether some of the item's Catalog facts may still be missing: the copy is replayed or lost its
/// rows, the item's own stream stopped, or no publication of it arrived. One statement, because a reset commits its
/// mark together with the emptied tables.
const CATALOG_ARRIVED: &str = "SELECT item.blueprint_id, item.category_ids,
       COALESCE(item.status, 'draft') = 'draft'
         OR NOT EXISTS (
           SELECT 1
           FROM event_projection_group_generations AS generation
           WHERE generation.target_context_name = 'marketplace'
             AND generation.projection_name = 'marketplace-catalog-item-projection'
             AND generation.state = 'active'
         )
         OR EXISTS (
           SELECT 1
           FROM unnest(ARRAY['marketplace-catalog-item-projection:catalog:v4']) AS requested(checkpoint_key)
           LEFT JOIN event_subscription_checkpoints AS checkpoint
             ON checkpoint.checkpoint_key = requested.checkpoint_key
           LEFT JOIN event_projection_recovery_markers AS recovery
             ON recovery.projection_kind = 'subscription'
            AND recovery.projection_key = requested.checkpoint_key
           WHERE CASE
             WHEN checkpoint.last_global_position > 0
               THEN recovery.last_global_position IS NULL
                 OR recovery.last_global_position < checkpoint.last_global_position
             ELSE recovery.last_global_position IS NULL AND (
               SELECT application.updated_at
               FROM event_subscription_applications AS application
               WHERE application.projection_key = requested.checkpoint_key AND application.status = 'applied'
               ORDER BY application.updated_at
               LIMIT 1
             ) IS NOT NULL
           END
         )
         OR EXISTS (
           SELECT 1
           FROM event_projection_blocked_streams AS stopped
           WHERE stopped.projection_key = 'marketplace-catalog-item-projection:catalog:v4'
             AND stopped.stream_id = 'catalog.item-' || $1::text
             AND stopped.state IN ('blocked', 'retrying')
         )
     FROM (SELECT) AS one
     LEFT JOIN (
       SELECT blueprint_id, category_ids, status
       FROM marketplace_catalog_items
       WHERE catalog_item_id = $1
     ) AS item ON true";

const ACCOUNT: &str = "SELECT rating_count_as_seller::bigint, badges
       FROM marketplace_account_pages
      WHERE account_id = $1";

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(
            *ty,
            Type::TEXT | Type::INT4 | Type::INT8 | Type::NUMERIC | Type::JSONB | Type::TIMESTAMPTZ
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

/// Runs one planned statement and returns its rows (none for a statement
/// without RETURNING).
pub async fn run(handler: &Handler<'_>, planned: &Planned) -> Result<Vec<Row>, Error> {
    let stmt = handler.prepare(planned.sql).await?;
    if stmt.params().len() != planned.values.len() || !stmt.params().iter().all(TextBind::accepts) {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = planned
        .values
        .iter()
        .map(|v| TextBind(v.as_deref()))
        .collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &refs).await
}

/// The rows one read keyed by a text returns.
pub async fn read(handler: &Handler<'_>, sql: &'static str, key: &str) -> Result<Vec<Row>, Error> {
    let stmt = handler.prepare(sql).await?;
    handler.query(&stmt, &[&key]).await
}

pub fn column<'a, T: tokio_postgres::types::FromSql<'a>>(
    row: &'a Row,
    index: usize,
) -> Result<T, Error> {
    row.try_get(index).map_err(|_| Error::State)
}

/// `stringList`: the strings of a stored list.
fn strings(list: &Value) -> Vec<String> {
    let entries = list.as_array().into_iter().flatten();
    entries
        .filter_map(|entry| entry.as_str().map(str::to_owned))
        .collect()
}

fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Stall => Error::State,
        Stop::Poison => Error::Handler,
    }
}

/// `createMarketplaceSystemContext`: Marketplace's own user acts under the
/// tenant every listing of a seller is stored under. The fact's own tenant, audit
/// and trace are left behind.
pub fn system(account: &str) -> Context {
    Context {
        audit: Audit {
            performed_by_user_id: "usr_marketplace_system".into(),
            for_account_id: account.into(),
            tenant_id: "tnt_identity".into(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    }
}

fn version(history: &[Fact]) -> i64 {
    history.last().map_or(0, |event| event.version)
}

/// A listing with the stream it was folded from.
struct Held {
    listing: Listing,
    history: Vec<Fact>,
}

/// One item's listings while a fact reconciles them, or a command puts one of them
/// on sale. Every append is made on the reader's own transaction, so what was read
/// stays true but for what is written here, where the incumbent reads it all again
/// before each command.
pub struct Shelf {
    item: String,
    /// The capacity registry's stream and the version it is at.
    pub stream: String,
    pub version: i64,
    /// The listings a registry with none is given first.
    unregistered: Vec<String>,
    listings: Vec<Held>,
    supply: i64,
    /// The caps of the active listings, in id order until one recovers.
    active: Vec<i64>,
}

impl Shelf {
    /// `None` for an item with no supply row, which has nothing to reconcile.
    pub async fn load(handler: &Handler<'_>, item: &str) -> Result<Option<Self>, Error> {
        let rows = read(handler, SUPPLY, item).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let supply = column(row, 0)?;
        let stream = listing::capacity_stream(item).map_err(stopped)?;
        let history = handler.target_stream(&stream).await?;
        let mut ids = listing::registry(&history, item).map_err(stopped)?;
        let mut unregistered = Vec::new();
        if ids.is_empty() {
            let created = read(handler, CREATED, item).await?;
            let created = created
                .iter()
                .map(|row| column(row, 0))
                .collect::<Result<_, _>>()?;
            ids = listing::listings(created).map_err(stopped)?;
            unregistered.clone_from(&ids);
        }
        let mut listings = Vec::new();
        for id in &ids {
            let history = handler
                .target_stream(&format!("{}{id}", listing::STREAM))
                .await?;
            if let Some(listing) = Listing::fold(&history, id, item).map_err(stopped)? {
                listings.push(Held { listing, history });
            }
        }
        let on_sale = |held: &&Held| held.listing.status == Status::Active;
        Ok(Some(Self {
            active: listings
                .iter()
                .filter(on_sale)
                .map(|h| h.listing.cap)
                .collect(),
            item: item.to_owned(),
            stream,
            version: version(&history),
            unregistered,
            listings,
            supply,
        }))
    }

    /// `reconcileInventoryCapacity`.
    pub async fn reconcile(&mut self, handler: &mut Handler<'_>) -> Result<(), Error> {
        // Chosen before anything is paused: a listing paused here waits for the
        // next fact.
        let waiting: Vec<usize> = (0..self.listings.len())
            .filter(|&at| self.listings[at].listing.recovers())
            .collect();
        for at in (0..self.listings.len()).rev() {
            if listing::fit(&self.active, self.supply) {
                break;
            }
            if self.listings[at].listing.status != Status::Active {
                continue;
            }
            let paused = Decided {
                kind: PAUSED,
                payload: json!({ "reason": listing::CAPACITY }),
            };
            self.commit(handler, at, &[paused]).await?;
            // The last one on sale, as this goes backwards.
            self.active.pop();
        }
        for at in waiting {
            let mut active = self.active.clone();
            active.push(self.listings[at].listing.cap);
            if !listing::fit(&active, self.supply) {
                continue;
            }
            let Held { listing, history } = &self.listings[at];
            match recovery(handler, listing, history).await? {
                Recovers::Publish(events) => {
                    self.commit(handler, at, &events).await?;
                    self.active = active;
                }
                Recovers::Waits(block) => {
                    if let Some(payload) = self.listings[at].listing.blocked(block) {
                        let paused = Decided {
                            kind: PAUSED,
                            payload,
                        };
                        self.commit(handler, at, &[paused]).await?;
                    }
                }
            }
        }
        Ok(())
    }

    /// Whether `listing` can go on sale again beside those that are.
    pub fn takes(&self, listing: &Listing) -> bool {
        let mut caps = self.active.clone();
        caps.push(listing.cap);
        listing::fit(&caps, self.supply)
    }

    /// Whether the item has a listing that is not withdrawn, on sale or not.
    pub fn listed(&self) -> bool {
        let mut listings = self.listings.iter();
        listings.any(|held| held.listing.status != Status::Withdrawn)
    }

    /// Whether `listing` is among the item's.
    pub fn holds(&self, listing: &str) -> bool {
        self.listings.iter().any(|held| held.listing.id == listing)
    }

    /// `unofferedQuantity`: how many of the item its listings on sale leave.
    pub fn left(&self) -> i64 {
        self.supply - self.active.iter().sum::<i64>()
    }

    /// What the registry is told of the listings it does not know yet, `listing`
    /// among them.
    pub fn registered(&self, listing: &str) -> Option<Decided> {
        let mut unregistered = self.unregistered.clone();
        if !self.holds(listing) {
            unregistered.push(listing.to_owned());
            js::sort(&mut unregistered);
        }
        (!unregistered.is_empty()).then(|| Decided {
            kind: REGISTERED,
            payload: json!({ "inventoryItemId": self.item, "listingIds": unregistered }),
        })
    }

    /// What the registry is told when `listing` changes, first of the listings it
    /// does not know yet.
    pub fn registration(&self, listing: &Listing) -> Vec<Decided> {
        let mut told: Vec<_> = self.registered(&listing.id).into_iter().collect();
        told.push(Decided {
            kind: COMMITTED,
            payload: json!({
                "inventoryItemId": self.item,
                "listingId": listing.id,
                "quantityCap": listing.cap,
            }),
        });
        told
    }

    /// How many of the item there are to sell, whatever its listings offer.
    pub fn supply(&self) -> i64 {
        self.supply
    }

    /// The caps on sale of the item's listings but `listing`.
    pub fn beside(&self, listing: &str) -> Vec<i64> {
        let others = self.listings.iter().map(|held| &held.listing);
        others
            .filter(|other| other.id != listing && other.status == Status::Active)
            .map(|other| other.cap)
            .collect()
    }

    /// `commitCapacityBoundListingCommand`'s append. Each listing is written at
    /// most once for a fact, at the version it was read.
    async fn commit(
        &mut self,
        handler: &mut Handler<'_>,
        at: usize,
        events: &[Decided],
    ) -> Result<(), Error> {
        let Held { listing, history } = &self.listings[at];
        let context = system(&listing.account);
        let stream = format!("{}{}", listing::STREAM, listing.id);
        let capacity = self.registration(listing);
        let writes = [
            Append {
                stream: &self.stream,
                loaded: self.version,
                events: &capacity,
            },
            Append {
                stream: &stream,
                loaded: version(history),
                events,
            },
        ];
        handler.append_all(&context, &writes).await?;
        self.unregistered.clear();
        self.version += i64::try_from(capacity.len()).map_err(|_| Error::State)?;
        Ok(())
    }
}

enum Recovers {
    Publish([Decided; 2]),
    /// What the listing waits for.
    Waits(&'static str),
}

/// What a native listing, which `history` was folded into, is given to go on
/// sale again, or to say what it waits for where it cannot yet.
pub async fn recovered(
    handler: &Handler<'_>,
    listing: &Listing,
    history: &[Fact],
) -> Result<Vec<Decided>, Error> {
    Ok(match recovery(handler, listing, history).await? {
        Recovers::Publish(events) => events.into(),
        Recovers::Waits(block) => {
            let paused = |payload| Decided {
                kind: PAUSED,
                payload,
            };
            listing.blocked(block).map(paused).into_iter().collect()
        }
    })
}

/// `inventoryCapacityRecoveryEvents`.
async fn recovery(
    handler: &Handler<'_>,
    listing: &Listing,
    history: &[Fact],
) -> Result<Recovers, Error> {
    let Some(price) = listing.price().map_err(stopped)? else {
        return Ok(Recovers::Waits("price-incomplete"));
    };
    if !listing.measured() {
        return Ok(Recovers::Waits("shipping-measure-missing"));
    }
    let seller = format!(
        "marketplace.seller-listing-availability-{}",
        listing.account
    );
    let seller = handler.target_stream(&seller).await?;
    if listing::away(&seller).map_err(stopped)? {
        return Ok(Recovers::Waits("seller-away"));
    }
    let now = now()?;
    let Some(evidence) = evidence(handler, listing, history, price, &now).await? else {
        return Ok(Recovers::Waits("publication-unavailable"));
    };
    if !evidence.ready {
        return Ok(Recovers::Waits("evidence-incomplete"));
    }
    if !listing.certified() {
        return Ok(Recovers::Waits("publication-unavailable"));
    }
    Ok(Recovers::Publish([
        refreshed(evidence.requirements),
        published(listing, &now),
    ]))
}

/// What the policy in force asks of a listing, and whether its photos and its
/// seller satisfy it.
pub struct Evidence {
    /// `ListingEvidenceRequirementSnapshot`.
    pub requirements: Value,
    pub ready: bool,
}

/// `RefreshListingEvidenceRequirements`.
pub fn refreshed(requirements: Value) -> Decided {
    Decided {
        kind: REFRESHED,
        payload: json!({ "evidenceRequirements": requirements }),
    }
}

/// `PublishListing` at `now`.
pub fn published(listing: &Listing, now: &str) -> Decided {
    Decided {
        kind: PUBLISHED,
        payload: json!({
            "listingId": listing.id,
            "sellerAccountId": listing.account,
            "publishedAt": now,
        }),
    }
}

/// `resolveEvidenceRequirementsForListing` and `evaluateListingReadiness` at
/// `now`, for the listing `history` was folded into, which is about to go on sale.
/// `None` where the incumbent throws because it cannot tell what the listing needs,
/// or cannot before the item's Catalog facts arrive.
pub async fn evidence(
    handler: &Handler<'_>,
    listing: &Listing,
    history: &[Fact],
    price: &str,
    now: &str,
) -> Result<Option<Evidence>, Error> {
    let named = |id: &Option<String>| id.clone().filter(|id| !id.is_empty());
    let (Some(catalog_item), Some(product)) =
        (named(&listing.catalog_item), named(&listing.product))
    else {
        return Ok(None);
    };

    let Parsed::Ms(at) = time::parse(now) else {
        return Err(Error::State);
    };
    let options = listing.options().map_err(stopped)?;
    let offered = Offered {
        account: &listing.account,
        catalog_item: &catalog_item,
        product: &product,
        options: options.as_deref(),
        graded: listing.graded(),
        price,
    };
    let Required {
        snapshot,
        reviews,
        badges,
    } = required(handler, &offered, now, at, Catalog::Arrived).await?;
    let Some(snapshot) = snapshot else {
        return Ok(None);
    };
    let photos = readiness::photos(history).map_err(stopped)?;
    let ready = readiness::ready(&snapshot.requirements, &photos, reviews, &badges, at);
    Ok(Some(Evidence {
        requirements: snapshot.stored,
        ready: ready.map_err(stopped)?,
    }))
}

/// A listing as the evidence policy selects on it.
pub struct Offered<'a> {
    pub account: &'a str,
    pub catalog_item: &'a str,
    pub product: &'a str,
    /// `None` for a listing that never recorded them.
    pub options: Option<&'a [(&'a str, &'a str)]>,
    pub graded: bool,
    pub price: &'a str,
}

/// How sure Marketplace has to be of the item's Blueprint and Categories.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Catalog {
    /// A rule that asks for one that is not known does not match.
    Known,
    /// `requireCatalogFacts`: such a rule stops the listing while one may still
    /// arrive. For what puts a listing on sale or sells it.
    Arrived,
}

/// What the policy asks of a listing, and the seller's standing it was asked
/// with.
pub struct Required {
    /// `None` where the incumbent throws (see `Policy::snapshot` and `Policy::awaits`).
    pub snapshot: Option<Snapshot>,
    pub reviews: i64,
    pub badges: Vec<String>,
}

/// The policy in force at `now`, which is `at` in milliseconds, applied to the
/// listing with what Marketplace knows of its Catalog Item and its seller.
pub async fn required(
    handler: &Handler<'_>,
    offered: &Offered<'_>,
    now: &str,
    at: i64,
    catalog: Catalog,
) -> Result<Required, Error> {
    let known = match catalog {
        Catalog::Known => CATALOG,
        Catalog::Arrived => CATALOG_ARRIVED,
    };
    let known = read(handler, known, offered.catalog_item).await?;
    let (blueprint, categories) = match known.first() {
        Some(row) => (
            column::<Option<String>>(row, 0)?,
            strings(&column::<Option<Value>>(row, 1)?.unwrap_or_default()),
        ),
        None => (None, Vec::new()),
    };
    let is_pending = match (catalog, known.first()) {
        (Catalog::Arrived, Some(row)) => column::<bool>(row, 2)?,
        _ => false,
    };
    let account = read(handler, ACCOUNT, offered.account).await?;
    let (reviews, badges) = match account.first() {
        Some(row) => (column::<i64>(row, 0)?, strings(&column::<Value>(row, 1)?)),
        None => (0, Vec::new()),
    };
    let (policy, document) = current(handler, at).await?;
    let facts = Facts {
        catalog_item: offered.catalog_item,
        product: offered.product,
        blueprint: blueprint.as_deref(),
        categories: &categories,
        options: offered.options,
        graded: offered.graded,
        price: offered.price,
        reviews,
        badges: &badges,
    };
    let snapshot = match is_pending && policy.awaits(&facts) != Some(false) {
        true => None,
        false => policy.snapshot(&document, &facts, now).map_err(stopped)?,
    };
    Ok(Required {
        snapshot,
        reviews,
        badges,
    })
}

/// `resolvePolicy` at `at`, in milliseconds: the first active document whose
/// window covers it, or the policy the incumbent is compiled with.
async fn current(handler: &Handler<'_>, at: i64) -> Result<(Policy, Document), Error> {
    for row in &read(handler, POLICIES, policy::KEY).await? {
        let from = column::<Option<i64>>(row, 2)?.ok_or(Error::State)?;
        let until = match column::<bool>(row, 3)? {
            true => Some(column::<Option<i64>>(row, 4)?.ok_or(Error::State)?),
            false => None,
        };
        if from > at || until.is_some_and(|until| until <= at) {
            continue;
        }
        let id: String = column(row, 0)?;
        let written = read(handler, VERSION, &id).await?;
        let written = column(written.first().ok_or(Error::State)?, 0)?;
        let document = Document {
            id: Some(id),
            version: Some(written),
        };
        let policy = Policy::read(&column(row, 1)?).map_err(stopped)?;
        return Ok((policy, document));
    }
    let launch = serde_json::from_str(launch::POLICY).map_err(|_| Error::State)?;
    let policy = Policy::read(&launch).map_err(stopped)?;
    Ok((policy, Document::default()))
}

/// Public so the host's registry reads that this group signals.
pub struct InventorySupply;
impl Projection for InventorySupply {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. Every write is version guarded, and a replay
    // reconciles each item to the supply it has now.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    // The incumbent registers a projection whose handler appends, not a
    // reaction, so its ledger records no output position.
    const SIGNALS: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(Plan { first, then }) = statement(row).map_err(stopped)? else {
            return Ok(());
        };
        let rows = run(handler, &first).await?;
        let item = match then {
            Then::Nothing => None,
            Then::Reconcile(item) => item,
            // RETURNING item_id, a NOT NULL text column.
            Then::ReconcileReturned => match rows.first() {
                Some(row) => Some(column::<String>(row, 0)?).filter(|item| !item.is_empty()),
                None => None,
            },
        };
        // No row has a null item, so there is no supply to reconcile.
        let Some(item) = item else {
            return Ok(());
        };
        match Shelf::load(handler, &item).await? {
            Some(mut shelf) => shelf.reconcile(handler).await,
            None => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        assert!(matches!(stopped(Stop::Stall), Error::State));
    }

    #[test]
    fn it_signals_and_is_not_a_reaction() {
        const { assert!(InventorySupply::SIGNALS && !InventorySupply::REACTION) }
        assert!(InventorySupply::STREAM_PREFIXES.is_empty());
    }

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("{}"));
        assert!(matches!(bind.encode_format(&Type::JSONB), Format::Text));
        assert!(matches!(
            bind.to_sql(&Type::JSONB, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"{}");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        assert!(!TextBind::accepts(&Type::BOOL));
    }

    #[test]
    fn the_created_search_takes_the_id_after_the_prefix() {
        assert_eq!(listing::STREAM.len(), 20);
        assert!(CREATED.contains(listing::STREAM) && CREATED.contains("substr(stream_id, 21)"));
    }
}
