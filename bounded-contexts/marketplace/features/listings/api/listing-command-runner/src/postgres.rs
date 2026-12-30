//! Each command decided and written in one transaction of Marketplace's
//! database, under the claim of another context's job.
use crate::{
    Creation, Decision, Key, Listed, Price, Sent,
    attempt::Attempt,
    create::{self, Supply},
    price,
};
use chase_sets_marketplace_inventory_draft_consumer_runner::{
    draft::Described,
    postgres::{describe, identified},
};
use chase_sets_marketplace_inventory_supply_runner::{
    listing,
    policy::Snapshot,
    postgres::{CREATED, Catalog, Offered, column, read, required},
};
pub use chase_sets_marketplace_listing_stock_runner::postgres::TERMS;
use chase_sets_marketplace_listing_stock_runner::{postgres::terms, terms::Terms};
use chase_sets_projection_runner::{
    Fact,
    postgres::{
        Audit, Error, Handler,
        append::{self, Context, Decided, now},
        lane::{Claim, Halt},
    },
    time::{self, Parsed},
};
use serde_json::{Value, json};

mod batch;
mod engine;
pub mod stock;
pub use batch::{Target, size};
pub use engine::{pause, publish};

/// The context the commands write. The host must have named it and `TERMS`, and
/// the lane that sends them names it as its `Lane::TERMINALS`.
pub const TARGET: &str = "marketplace";

/// How often a command is decided before its job is left to try again.
const TRIES: usize = 3;

/// `getInventoryItemSupply` for a seller, without the item's stock and the
/// Catalog's part, which `describe` reads.
pub(crate) const SUPPLY: &str = "SELECT
       item.catalog_catalog_item_id,
       item.product_id,
       item.selected_options,
       item.graded_card,
       location.name AS storage_location_name,
       location.ship_from_code,
       location.ship_from_address
     FROM marketplace_supply_items AS item
     INNER JOIN marketplace_supply_locations AS location
       ON location.storage_location_id = item.storage_location_id
     WHERE item.item_id = $1
       AND item.account_id = $2";

/// `applyBulkListingPriceUpdates` for one seller, and but for `Prices::batch` one
/// listing at a time and without a batch.
pub struct Prices {
    seller: String,
    /// The terms in force for the seller, and when they were asked for.
    terms: Terms,
    at: String,
}

impl Prices {
    pub async fn open(claim: &mut Claim<'_, '_>, seller: &str) -> Result<Self, Halt> {
        let (terms, at) = again(claim, async |handler: &mut Handler<'_>| {
            let at = now()?;
            Ok((in_force(handler, seller, &at).await?, at))
        })
        .await?;
        let seller = seller.to_owned();
        Ok(Self { seller, terms, at })
    }

    /// Gives a listing its price, unless `judge` answers for the listing as it is
    /// or an earlier send of `key` did it.
    pub async fn update<T>(
        &self,
        claim: &mut Claim<'_, '_>,
        key: &Key,
        price: &Price,
        judge: impl Fn(Option<&Listed>) -> Option<T>,
    ) -> Result<Sent<T>, Halt> {
        let attempt = Attempt::price(&self.seller, key, price);
        let quoted = price::quote(&self.terms, 1, &price.amount, &self.at).map(|_| ());
        let updated = again(claim, async |handler: &mut Handler<'_>| {
            let stream = match found(handler, &self.seller, &price.listing, &judge).await? {
                Ok(stream) => stream,
                Err(answer) => return Ok(answer),
            };
            let decision = match &attempt {
                Some(attempt) => {
                    update(handler, &self.seller, &stream, attempt, price, &quoted).await?
                }
                None => Decision::Unknown,
            };
            Ok(stream.decided(decision))
        });
        settled(updated.await)
    }
}

/// `createListing`: lists an item at the id `asked` names, unless `judge` answers
/// for the listing that has it, an earlier send of `key` did it, or a listing is
/// there already.
pub async fn create<T>(
    claim: &mut Claim<'_, '_>,
    seller: &str,
    key: &Key,
    asked: &Creation,
    judge: impl Fn(Option<&Listed>) -> Option<T>,
) -> Result<Sent<T>, Halt> {
    let attempt = Attempt::create(seller, key, asked);
    let created = again(claim, async |handler: &mut Handler<'_>| {
        let stream = match found(handler, seller, &asked.listing, &judge).await? {
            Ok(stream) => stream,
            Err(answer) => return Ok(answer),
        };
        let decision = match &attempt {
            Some(attempt) => match list(handler, seller, &stream, attempt, asked).await {
                Err(Fault::Failed(error)) => return Err(error),
                Err(Fault::Decided(decision)) | Ok(decision) => decision,
            },
            None => Decision::Unknown,
        };
        Ok(stream.decided(decision))
    });
    settled(created.await)
}

/// A listing's stream, as the command found it.
struct Stream {
    id: String,
    history: Vec<Fact>,
}

impl Stream {
    fn decided<T>(&self, decision: Decision) -> Sent<T> {
        Sent::Decided {
            seen: version(&self.history),
            decision,
        }
    }
}

/// The stream of `listing`, or the end of the command where `judge` answers for what
/// the seller has there. It is not asked about a listing that cannot be read.
async fn found<T>(
    handler: &mut Handler<'_>,
    seller: &str,
    listing: &str,
    judge: impl Fn(Option<&Listed>) -> Option<T>,
) -> Result<Result<Stream, Sent<T>>, Error> {
    let id = format!("{}{listing}", listing::STREAM);
    let history = handler.target_stream(&id).await?;
    let Ok(listed) = price::listed(&history, listing, seller) else {
        return Ok(Err(Sent::UNKNOWN));
    };
    Ok(match judge(listed.as_ref()) {
        Some(answer) => Err(Sent::Judged(answer)),
        None => Ok(Stream { id, history }),
    })
}

/// What became of a command whose transaction ended so. A lasting failure of its
/// own, as over a listing that cannot be read, was rolled back. It says nothing
/// the seller could read, and nothing of the job's other commands.
fn settled<T>(ended: Result<Sent<T>, Halt>) -> Result<Sent<T>, Halt> {
    match ended {
        Err(Halt::Error(Error::Handler | Error::State)) => Ok(Sent::UNKNOWN),
        ended => ended,
    }
}

/// Decides again where a stream moved or the end of the transaction is not
/// confirmed: `work` begins with what an earlier try did. `Claim::elsewhere` settles
/// a reservation in the way itself, and one it cannot settle yet is
/// `Error::Unsettled`.
async fn again<T>(
    claim: &mut Claim<'_, '_>,
    work: impl AsyncFn(&mut Handler<'_>) -> Result<T, Error>,
) -> Result<T, Halt> {
    let mut left = TRIES;
    loop {
        left -= 1;
        let done = claim
            .elsewhere(TARGET, async |handler: &mut Handler<'_>| {
                work(handler).await
            })
            .await;
        match done {
            Err(Halt::Error(Error::Database)) if left > 0 => {}
            done => return done,
        }
    }
}

/// `sellerSystemContext`: a job's command is the seller's, by the system's hand.
fn context(seller: &str) -> Context {
    Context {
        audit: Audit {
            performed_by_user_id: "usr_identity_system".into(),
            for_account_id: seller.into(),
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

/// The terms in force for a seller at `now`. None for an account that cannot
/// have any.
async fn in_force(handler: &Handler<'_>, seller: &str, now: &str) -> Result<Terms, Error> {
    match terms(handler, seller, now).await {
        Err(Error::Handler) => Ok(Terms::default()),
        terms => terms,
    }
}

/// What an earlier send of `attempt` did to the stream with this `history`.
async fn receipt(
    handler: &Handler<'_>,
    stream: &Stream,
    attempt: &Attempt,
) -> Result<Option<Decision>, Error> {
    let Stream { id, history } = stream;
    let stamped = handler.stamped(id, history, &attempt.prefix()).await?;
    Ok(attempt.receipt(history, &stamped))
}

fn stamp(attempt: &Attempt) -> append::Attempt {
    append::Attempt {
        prefix: attempt.prefix(),
        metadata: attempt.metadata(),
    }
}

async fn update(
    handler: &mut Handler<'_>,
    seller: &str,
    stream: &Stream,
    attempt: &Attempt,
    price: &Price,
    quoted: &Result<(), Decision>,
) -> Result<Decision, Error> {
    if let Some(done) = receipt(handler, stream, attempt).await? {
        return Ok(done);
    }
    let Stream { id, history } = stream;
    let loaded = version(history);
    let payload = match price::decide(history, seller, price, quoted.clone()) {
        Err(decision) => return Ok(decision),
        Ok(None) => {
            return Ok(Decision::Succeeded {
                version: loaded,
                no_op: true,
            });
        }
        Ok(Some(payload)) => payload,
    };
    let kind = price::UPDATED;
    let updated = [Decided { kind, payload }];
    handler
        .append_attempt(&context(seller), id, loaded, &stamp(attempt), &updated)
        .await?;
    Ok(Decision::Succeeded {
        version: loaded + 1,
        no_op: false,
    })
}

/// Why nothing is listed.
enum Fault {
    Decided(Decision),
    Failed(Error),
}

impl From<Decision> for Fault {
    fn from(decision: Decision) -> Self {
        Self::Decided(decision)
    }
}

impl From<Error> for Fault {
    fn from(error: Error) -> Self {
        Self::Failed(error)
    }
}

async fn list(
    handler: &mut Handler<'_>,
    seller: &str,
    stream: &Stream,
    attempt: &Attempt,
    asked: &Creation,
) -> Result<Decision, Fault> {
    if let Some(done) = receipt(handler, stream, attempt).await? {
        return Ok(done);
    }
    let Stream { id, history } = stream;
    if !history.is_empty() {
        return Ok(create::standing(history, seller));
    }
    let own = prepare(handler, seller, asked, false).await?;
    let Prepared {
        supply,
        described,
        lock,
        evidence,
        ..
    } = &own;
    let payload = create::created(asked, seller, supply, described, lock, evidence)?;

    let capacity = listing::capacity_stream(&asked.item).map_err(|_| Decision::Unknown)?;
    let (loaded, unregistered) = registry(handler, &capacity, asked).await?;
    let context = context(seller);
    if !unregistered.is_empty() {
        let registered = Decided {
            kind: listing::REGISTERED,
            payload: json!({ "inventoryItemId": asked.item, "listingIds": unregistered }),
        };
        handler
            .append(&context, &capacity, loaded, &[registered])
            .await?;
    }
    let kind = create::CREATED;
    let created = [Decided { kind, payload }];
    handler
        .append_attempt(&context, id, 0, &stamp(attempt), &created)
        .await?;
    Ok(Decision::Succeeded {
        version: 1,
        no_op: false,
    })
}

/// What is known of an item, its seller and the policy now.
struct Prepared {
    supply: Supply,
    described: Described,
    /// The terms in force for the seller, and when they were asked for.
    terms: Terms,
    resolved: String,
    lock: Value,
    evidence: Snapshot,
}

/// What the event of a listing is made from. The steps keep the incumbent's order,
/// which decides what is refused first. Identity is asked for a seller Commercial Terms
/// does not have yet where the command `asks` it.
async fn prepare(
    handler: &Handler<'_>,
    seller: &str,
    asked: &Creation,
    asks: bool,
) -> Result<Prepared, Fault> {
    let supply = supply(handler, seller, &asked.item).await?;
    let supply = supply.ok_or_else(|| Decision::refused(create::NO_ITEM))?;
    let described = describe(handler, &asked.item).await?;
    if !create::kept(&described.measure) {
        return Err(Decision::refused(create::UNMEASURED).into());
    }
    price::check(&asked.amount)?;
    let resolved = now()?;
    let mut terms = in_force(handler, seller, &resolved).await?;
    if asks && terms.account.is_none() {
        terms.account = identified(handler, seller).await?;
    }
    let lock = price::quote(&terms, asked.cap, &asked.amount, &resolved)?;

    let evaluated = now()?;
    let Parsed::Ms(at) = time::parse(&evaluated) else {
        return Err(Error::State.into());
    };
    let options = supply.options().ok_or(Decision::Unknown)?;
    let offered = Offered {
        account: seller,
        catalog_item: &supply.catalog_item,
        product: &supply.product,
        options: Some(&options),
        graded: supply.graded(),
        price: &asked.amount,
    };
    let evidence = required(handler, &offered, &evaluated, at, Catalog::Known)
        .await?
        .snapshot;
    let evidence = evidence.ok_or(Decision::Unknown)?;
    drop(options);
    Ok(Prepared {
        supply,
        described,
        terms,
        resolved,
        lock,
        evidence,
    })
}

async fn supply(handler: &Handler<'_>, seller: &str, item: &str) -> Result<Option<Supply>, Error> {
    let statement = handler.prepare(SUPPLY).await?;
    let rows = handler.query(&statement, &[&item, &seller]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    Ok(Some(Supply {
        catalog_item: column(row, 0)?,
        product: column(row, 1)?,
        options: column(row, 2)?,
        card: column::<Option<Value>>(row, 3)?.unwrap_or_default(),
        location: column(row, 4)?,
        ship_from: column(row, 5)?,
        address: column(row, 6)?,
    }))
}

/// The version of the item's registry and the listings it has to be told of,
/// the new one among them.
async fn registry(
    handler: &Handler<'_>,
    capacity: &str,
    asked: &Creation,
) -> Result<(i64, Vec<String>), Fault> {
    let history = handler.target_stream(capacity).await?;
    let known = listing::registry(&history, &asked.item).map_err(|_| Decision::Unknown)?;
    let mut ids = vec![asked.listing.clone()];
    if known.is_empty() {
        for row in &read(handler, CREATED, &asked.item).await? {
            ids.push(column(row, 0)?);
        }
    }
    let mut ids = listing::listings(ids).map_err(|_| Decision::Unknown)?;
    ids.retain(|id| !known.contains(id));
    Ok((version(&history), ids))
}
