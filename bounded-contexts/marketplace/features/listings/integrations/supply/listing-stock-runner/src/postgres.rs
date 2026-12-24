use crate::follower::Follower;
use crate::terms::{self, Account, Policy};
use crate::{LISTINGS, ORDER, STOCK, SUPPLY_KEY, Stop, Subject};
use chase_sets_marketplace_inventory_supply_runner::{
    listing::{self, COMMITTED, Listing, REGISTERED, Status},
    postgres::{CREATED, SUPPLY, system},
};
pub use chase_sets_projection_runner::postgres::{
    BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, GroupApplied, GroupRecovered,
    GroupRecovery, MemberPass, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay, js,
    postgres::{
        self, Handler, Projection,
        append::{self, Append, Decided},
    },
    recovery::Reset,
    time::{self, Parsed},
};
use chrono::DateTime;
use serde_json::json;
use tokio_postgres::{Row, types::FromSql};

const RAISED: &str = "marketplace.listing.quantity-cap-updated";
/// The context whose fee terms added units are locked at.
const TERMS: &str = "commercial-terms";
/// `MARKETPLACE_SALES_FEE_SCHEDULE_POLICY_KEY`.
pub(crate) const SCHEDULE_KEY: &str = "commercial-terms.marketplace-sales-fee-schedule";

// The Commercial Terms statements keep the incumbent's text; the tests compare
// them with it.
const HOLD: &str = "SELECT item_id FROM marketplace_supply_holds WHERE hold_id = $1";
pub(crate) const ACCOUNT: &str = "SELECT account_id, account_type, status,
            founders_window_started_at::text,
            founders_window_ends_at::text
     FROM commercial_terms_account_pages
     WHERE account_id = $1";
pub(crate) const SCHEDULE: &str = "SELECT
       document_id AS schedule_id,
       value->>'label' AS label,
       (value->>'marketplaceSalesFeePercentageBps')::integer AS marketplace_sales_fee_percentage_bps,
       value->>'marketplaceSalesFeeFixedAmount' AS marketplace_sales_fee_fixed_amount,
       value->>'marketplaceSalesFeeCapAmount' AS marketplace_sales_fee_cap_amount,
       (value->>'shippingAllowancePercentageBps')::integer AS shipping_allowance_percentage_bps,
       updated_at::text AS updated_at
     FROM platform_policy_documents
     WHERE policy_key = $1
       AND status = 'active'
       AND effective_from <= $2
       AND (effective_until IS NULL OR effective_until > $2)
     ORDER BY effective_from DESC, updated_at DESC, document_id DESC
     LIMIT 2";
pub(crate) const AGREEMENT: &str = "SELECT
       document_id AS agreement_id,
       (value->>'marketplaceSalesFeePercentageBps')::integer AS marketplace_sales_fee_percentage_bps,
       value->>'marketplaceSalesFeeFixedAmount' AS marketplace_sales_fee_fixed_amount,
       (value->>'shippingAllowancePercentageBps')::integer AS shipping_allowance_percentage_bps
     FROM platform_policy_documents
     WHERE policy_key = $1
       AND status = 'active'
       AND effective_from <= $2
       AND (effective_until IS NULL OR effective_until > $2)
     ORDER BY effective_from DESC, updated_at DESC, document_id DESC
     LIMIT 2";

/// Inventory, then Marketplace's own listings under the group lease, each from
/// its own source endpoint. None means contention. The result is returned only
/// once the drain and the lease release are confirmed.
pub async fn run_group_fenced(
    inventory: Endpoint<'_>,
    marketplace: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    let sources = [inventory, marketplace];
    postgres::run_group_fenced((Stock, Listings), &sources, target, control, owner).await
}

/// One leased step of the group's replay-only reset and replay over both
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    inventory: Endpoint<'_>,
    marketplace: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    let sources = [inventory, marketplace];
    postgres::recover_group_fenced((Stock, Listings), &sources, target, control, owner, request)
        .await
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint` (see the shared runner's `retry_group_fenced`).
pub async fn retry_group_fenced(
    inventory: Endpoint<'_>,
    marketplace: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    let sources = [inventory, marketplace];
    let members = (Stock, Listings);
    postgres::retry_group_fenced(
        members, &sources, target, control, owner, checkpoint, stream,
    )
    .await
}

/// Public so the host's registry reads that this group is a reaction and what
/// it reads.
pub struct Stock;
impl Projection for Stock {
    const REPLAY: Replay = STOCK;
    const ORDER: u32 = ORDER;
    // context.json: the group resets by replay alone. A replay raises nothing
    // that already offers everything in stock.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    const READS: &'static [&'static str] = &[TERMS];
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let subject = crate::subject(row).map_err(stopped)?;
        // The stock is the supply projection's, so the fact waits for it, as the
        // incumbent's dependency wait does.
        if !handler.target_projection_applied(SUPPLY_KEY).await? {
            return Err(Error::Source);
        }
        follow(handler, subject).await
    }
}

/// Public so the host's registry reads that this group is a reaction.
pub struct Listings;
impl Projection for Listings {
    const REPLAY: Replay = LISTINGS;
    const ORDER: u32 = ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    const READS: &'static [&'static str] = &[TERMS];
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        follow(handler, crate::subject(row).map_err(stopped)?).await
    }
}

fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Stall => Error::State,
        Stop::Poison => Error::Handler,
    }
}

async fn follow(handler: &mut Handler<'_>, subject: Subject<'_>) -> Result<(), Error> {
    match subject {
        Subject::Nothing => Ok(()),
        Subject::Item(item) => raise_item(handler, item).await,
        Subject::Hold(hold) => {
            let item: Option<String> = match read(handler, HOLD, hold).await?.first() {
                Some(row) => column(row, 0)?,
                None => None,
            };
            match item.filter(|item| !item.is_empty()) {
                Some(item) => raise_item(handler, &item).await,
                None => Ok(()),
            }
        }
        Subject::Listing(id) => {
            let Some(held) = Held::load(handler, id, None).await? else {
                return Ok(());
            };
            if !held.follows() {
                return Ok(());
            }
            let registry = Registry::load(handler, &held.item).await?;
            raise(handler, registry, id, vec![held]).await
        }
        Subject::Beside(id) => match Held::load(handler, id, None).await? {
            Some(held) => raise_item(handler, &held.item).await,
            None => Ok(()),
        },
    }
}

/// The rows one read keyed by a text returns.
async fn read(handler: &Handler<'_>, sql: &'static str, key: &str) -> Result<Vec<Row>, Error> {
    let statement = handler.prepare(sql).await?;
    handler.query(&statement, &[&key]).await
}

fn column<'a, T: FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::State)
}

/// A listing with the version it was folded at.
struct Held {
    listing: Listing,
    follower: Follower,
    item: String,
    version: i64,
}

impl Held {
    /// The listing `id`, of `item` where the caller knows it. `None` for one
    /// that was never created, which the incumbent folds into a draft.
    async fn load(
        handler: &Handler<'_>,
        id: &str,
        item: Option<&str>,
    ) -> Result<Option<Self>, Error> {
        let stream = format!("{}{id}", listing::STREAM);
        let history = handler.target_stream(&stream).await?;
        let Some(follower) = Follower::fold(&history).map_err(stopped)? else {
            return Ok(None);
        };
        let Some(item) = item.or(follower.item()).map(str::to_owned) else {
            return Ok(None);
        };
        let listing = Listing::fold(&history, id, &item).map_err(stopped)?;
        Ok(listing.map(|listing| Self {
            version: version(&history),
            listing,
            follower,
            item,
        }))
    }

    fn on_sale(&self) -> bool {
        self.listing.status == Status::Active
    }

    /// Whether more stock raises it.
    fn follows(&self) -> bool {
        self.on_sale() && self.follower.follows
    }
}

fn version(history: &[Fact]) -> i64 {
    history.last().map_or(0, |event| event.version)
}

/// An item's capacity registry.
struct Registry {
    stream: String,
    version: i64,
    /// The listings registered for the item, in id order.
    known: Vec<String>,
}

impl Registry {
    async fn load(handler: &Handler<'_>, item: &str) -> Result<Self, Error> {
        let stream = listing::capacity_stream(item).map_err(stopped)?;
        let history = handler.target_stream(&stream).await?;
        Ok(Self {
            known: listing::registry(&history, item).map_err(stopped)?,
            version: version(&history),
            stream,
        })
    }
}

/// `raiseListingsFollowingStock`. The incumbent raises each listing in turn, but
/// the first takes everything that is left, so no other one follows it.
async fn raise_item(handler: &mut Handler<'_>, item: &str) -> Result<(), Error> {
    let registry = Registry::load(handler, item).await?;
    let mut held = Vec::with_capacity(registry.known.len());
    for id in &registry.known {
        held.extend(Held::load(handler, id, Some(item)).await?);
    }
    let Some(first) = held.iter().find(|held| held.follows()) else {
        return Ok(());
    };
    let id = first.listing.id.clone();
    raise(handler, registry, &id, held).await
}

/// `commitCapacityBoundListingCommand` for the "follow-stock" intent: the listing
/// `id`, which is among `held` and follows stock, takes what the item's other
/// listings on sale leave.
async fn raise(
    handler: &mut Handler<'_>,
    registry: Registry,
    id: &str,
    mut held: Vec<Held>,
) -> Result<(), Error> {
    let at = held.iter().position(|held| held.listing.id == id);
    let item = held[at.ok_or(Error::State)?].item.clone();
    let mut ids = registry.known.clone();
    if ids.is_empty() {
        let created = read(handler, CREATED, &item).await?;
        ids = created
            .iter()
            .map(|row| column(row, 0))
            .collect::<Result<_, _>>()?;
    }
    ids.push(id.to_owned());
    let ids = listing::listings(ids).map_err(stopped)?;
    if held.len() == 1 {
        for other in ids.iter().filter(|other| *other != id) {
            held.extend(Held::load(handler, other, Some(&item)).await?);
        }
    }

    // The incumbent refuses an item it has no stock of.
    let supply = read(handler, SUPPLY, &item).await?;
    let supply: i64 = column(supply.first().ok_or(Error::Handler)?, 0)?;
    let offered = held.iter().filter(|held| held.on_sale());
    let added = supply - offered.map(|held| held.listing.cap).sum::<i64>();
    if added <= 0 {
        return Ok(());
    }
    let own = held.iter().find(|held| held.listing.id == id);
    let own = own.ok_or(Error::State)?;
    let raised = own.listing.cap + added;
    let price = own.follower.price().map_err(stopped)?;
    let tranche = tranche(handler, added, &own.listing.account, price).await?;
    let payload = own.follower.raise(own.listing.cap, raised, tranche);
    let payload = payload.map_err(stopped)?;

    let mut capacity = Vec::new();
    let unregistered: Vec<_> = ids
        .iter()
        .filter(|id| !registry.known.contains(id))
        .collect();
    if !unregistered.is_empty() {
        capacity.push(Decided {
            kind: REGISTERED,
            payload: json!({ "inventoryItemId": item, "listingIds": unregistered }),
        });
    }
    capacity.push(Decided {
        kind: COMMITTED,
        payload: json!({ "inventoryItemId": item, "listingId": id, "quantityCap": raised }),
    });
    let stream = format!("{}{id}", listing::STREAM);
    let kind = RAISED;
    let writes = [
        Append {
            stream: &registry.stream,
            loaded: registry.version,
            events: &capacity,
        },
        Append {
            stream: &stream,
            loaded: own.version,
            events: &[Decided { kind, payload }],
        },
    ];
    handler
        .append_all(&system(&own.listing.account), &writes)
        .await
}

/// `quoteListingTerms`, from Commercial Terms' own tables, for `units` more.
async fn tranche(
    handler: &Handler<'_>,
    units: i64,
    account: &str,
    price: &str,
) -> Result<serde_json::Value, Error> {
    let now = append::now()?;
    let Parsed::Ms(ms) = time::parse(&now) else {
        return Err(Error::State);
    };
    let at = DateTime::from_timestamp_millis(ms).ok_or(Error::State)?;
    let agreement_key = agreement_key(account).ok_or(Error::Handler)?;
    let read = async |terms: &postgres::contexts::Reader| {
        let accounts = terms.rows(ACCOUNT, &[&account]).await?;
        let schedules = terms.rows(SCHEDULE, &[&SCHEDULE_KEY, &at]).await?;
        let agreements = terms.rows(AGREEMENT, &[&agreement_key, &at]).await?;
        Ok((accounts, schedules, agreements))
    };
    let (accounts, schedules, agreements) = handler.read_context(TERMS, read).await?;
    // The incumbent asks Identity for an account Commercial Terms does not have
    // yet. The fact waits for it here.
    let row = accounts.first().ok_or(Error::Source)?;
    // Overlapping terms are refused.
    if schedules.len() > 1 || agreements.len() > 1 {
        return Err(Error::Handler);
    }
    let account = Account {
        kind: column(row, 1)?,
        status: column(row, 2)?,
        founders: (column(row, 3)?, column(row, 4)?),
    };
    let schedule = |row: &Row| {
        Ok::<_, Error>(Policy {
            id: column(row, 0)?,
            bps: column(row, 2)?,
            fixed: column(row, 3)?,
            cap: column(row, 4)?,
            shipping: column(row, 5)?,
        })
    };
    let agreement = |row: &Row| {
        Ok::<_, Error>(Policy {
            id: column(row, 0)?,
            bps: column(row, 1)?,
            fixed: column(row, 2)?,
            cap: None,
            shipping: column(row, 3)?,
        })
    };
    let schedule = schedules.first().map(schedule).transpose()?;
    let agreement = agreements.first().map(agreement).transpose()?;
    terms::tranche(
        units,
        price,
        &account,
        schedule.as_ref(),
        agreement.as_ref(),
        &now,
    )
    .map_err(stopped)
}

/// `commercialTermsAgreementPolicyKey`, which refuses an account by another name.
pub(crate) fn agreement_key(account: &str) -> Option<String> {
    let account = js::trim(account);
    let key = account.to_lowercase().replace('_', "-");
    let named = account.starts_with("acc_");
    named.then(|| format!("commercial-terms.agreement.{key}"))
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
    fn both_members_react_and_read_commercial_terms() {
        const { assert!(Stock::REACTION && Listings::REACTION) }
        assert_eq!(Stock::READS, ["commercial-terms"]);
        assert_eq!(Listings::READS, Stock::READS);
    }

    #[test]
    fn an_agreement_is_keyed_by_its_account() {
        assert_eq!(
            agreement_key(" acc_01ABC_d ").unwrap(),
            "commercial-terms.agreement.acc-01abc-d"
        );
        for refused in [" ", "usr_1", "ACC_1"] {
            assert_eq!(agreement_key(refused), None, "{refused}");
        }
    }

    /// Whitespace aside, each statement is the one the incumbent runs.
    #[test]
    fn each_statement_is_the_incumbents() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let reaction = flat(include_str!("../../listing-stock-reaction.ts"));
        assert!(reaction.contains(&flat(HOLD)));
        let terms = flat(include_str!(
            "../../../../../../../commercial-terms/features/resolutions/read-model/resolve.ts"
        ));
        for sql in [ACCOUNT, SCHEDULE, AGREEMENT] {
            assert!(terms.contains(&flat(sql)), "{sql}");
        }
        let policy = include_str!(
            "../../../../../../../commercial-terms/features/marketplace-sales-fee/domain/policy.ts"
        );
        assert!(policy.contains(&format!("\"{SCHEDULE_KEY}\"")));
    }
}
