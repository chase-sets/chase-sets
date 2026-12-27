//! `channels-order-fulfillment-observations` as a leased job: every minute the
//! next TCGplayer connections have their order reads interpreted, and an order
//! whose cards had their chance to be matched to stock is accepted without.
use super::*;
use crate::unlinked::SkuName;
use chase_sets_projection_runner::postgres::job::{Job, run_job_fenced};
pub use chase_sets_projection_runner::postgres::job::{JobPass, Schedule};
use chrono::TimeDelta;
use std::collections::HashMap;
use std::num::NonZeroU32;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// The most connections a pass lists, the statement's own limit.
pub(crate) const CONNECTIONS: usize = 20;
/// `ordersAtOnce`.
pub(crate) const ORDERS: i64 = 100;
/// `namedSnapshots`.
pub(crate) const SNAPSHOTS: i64 = 20;
/// `unmatchedWaitMs`: how long an order's cards may still be matched to stock.
const UNMATCHED_WAIT: TimeDelta = TimeDelta::minutes(30);
/// `unnamedWaitMs`: how long an order waits to learn what its cards are called.
const UNNAMED_WAIT: TimeDelta = TimeDelta::days(1);

pub(crate) const DUE: &str = "SELECT connection_id FROM channel_connections
        WHERE provider_key='tcgplayer' AND connection_id>$1 ORDER BY connection_id LIMIT 20";
pub(crate) const SELLER: &str = "SELECT account_id,bindings->0->>'storageLocationId' AS location_id,clock_timestamp()::text AS now
      FROM channel_connections WHERE connection_id=$1 AND provider_key='tcgplayer'";
/// `readUnmatchedOrders`.
pub(crate) const UNMATCHED: &str = "SELECT whole.provider_event_id,whole.record,newest.provider_order_status,newest.sequence::text,
       waiting.first_read_at,orders.revision::text
     FROM (
       SELECT order_reference,min(received_at) AS first_read_at,bool_or(state='refused') AS settled
       FROM channel_fulfillment_observations
       WHERE connection_id=$1
         AND (state IN ('awaiting-sale','sale-absent') OR (state='refused' AND reason='settled-by-seller'))
       GROUP BY order_reference
     ) waiting
     LEFT JOIN channel_fulfillment_orders orders ON orders.connection_id=$1
       AND orders.order_reference=waiting.order_reference
     JOIN LATERAL (
       SELECT observation.provider_event_id,observation.sequence,payload.payload->'records'->0 AS record
       FROM channel_fulfillment_observations observation
       JOIN channel_connector_inbound_payloads payload USING (provider_event_id)
       WHERE observation.connection_id=$1 AND observation.order_reference=waiting.order_reference
         AND payload.payload->'records'->0->>'variant'='full'
       ORDER BY observation.sequence DESC LIMIT 1
     ) whole ON true
     JOIN LATERAL (
       SELECT observation.sequence,payload.payload->'records'->0->'providerOrderStatus' AS provider_order_status
       FROM channel_fulfillment_observations observation
       JOIN channel_connector_inbound_payloads payload USING (provider_event_id)
       WHERE observation.connection_id=$1 AND observation.order_reference=waiting.order_reference
       ORDER BY observation.sequence DESC LIMIT 1
     ) newest ON true
     WHERE (waiting.settled OR waiting.first_read_at<=$2::timestamptz)
       AND orders.accepted_at IS NULL AND (orders.last_sequence IS NULL OR orders.last_sequence<whole.sequence)
       AND NOT (newest.provider_order_status->>'value'=ANY($3::text[]))
     ORDER BY waiting.first_read_at,waiting.order_reference LIMIT $4";
/// `readSkuNames`.
pub(crate) const NAMES: &str = "SELECT sku.id AS sku_id,exported.reference_columns,linked.item_title,linked.inventory_item_id
     FROM unnest($2::text[]) AS sku(id)
     LEFT JOIN LATERAL (
       SELECT entry.reference_columns FROM (
         SELECT snapshot_id,snapshot_generation FROM channel_inventory_snapshots
         WHERE connection_id=$1 AND surface='live' ORDER BY snapshot_generation DESC LIMIT $3
       ) recent JOIN channel_inventory_snapshot_rows entry
         ON entry.snapshot_id=recent.snapshot_id AND entry.external_key='product:'||sku.id
       ORDER BY recent.snapshot_generation DESC LIMIT 1
     ) exported ON true
     LEFT JOIN LATERAL (
       SELECT listing.item_title,listing.inventory_item_id FROM channels_channel_listing_links link
       JOIN channels_listing_publication_facts listing ON listing.listing_id=link.listing_id
       WHERE link.connection_id=$1 AND channel_tcgplayer_listing_sku(link.external_listing_id)=sku.id
         AND NOT (link.last_desired_intent='delist' AND link.publish_state='delisted')
       ORDER BY link.channel_listing_id LIMIT 1
     ) linked ON true";
pub(crate) const READ_ACCEPTED: &str = "UPDATE channel_fulfillment_observations SET state='accepted',reason=NULL,changed_at=$2,revision=revision+1
    WHERE provider_event_id=$1";

/// One leased pass of the job.
pub async fn run_order_observations(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    static WORKER: OrderObservations = OrderObservations::new();
    run_job_fenced(&WORKER, interval_ms, target, control, owner).await
}

/// Public so the host's registry reads its schedule.
///
/// It goes round the connections, and the process keeps its place, as the
/// incumbent's does. A restart begins the round again.
pub struct OrderObservations(Mutex<Place>);

/// Where the next pass goes on.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Place {
    /// The connection it goes on after.
    after: String,
    /// Whether that connection's second half is still to do.
    halfway: bool,
}

/// What a connection has done to it, each half in a transaction of its own, so
/// what was interpreted stands when an order cannot be accepted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Half {
    /// `interpretConnection`.
    Interpret,
    /// `acceptUnmatched`.
    Accept,
}

/// One half of one connection.
#[derive(Debug, PartialEq, Eq)]
pub struct Step {
    connection: String,
    half: Half,
    /// The place once it is done.
    done: Place,
}

impl OrderObservations {
    const fn new() -> Self {
        Self(Mutex::new(Place {
            after: String::new(),
            halfway: false,
        }))
    }

    fn place(&self) -> MutexGuard<'_, Place> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The pass over the connections listed after `place`.
    fn round(&self, place: Place, listed: Vec<String>) -> Vec<Step> {
        let full = listed.len() == CONNECTIONS;
        let step = |connection: String, half| Step {
            done: Place {
                after: connection.clone(),
                halfway: half == Half::Interpret,
            },
            connection,
            half,
        };
        let left = place.halfway.then(|| step(place.after, Half::Accept));
        let halves = |id: String| [step(id.clone(), Half::Interpret), step(id, Half::Accept)];
        let mut steps: Vec<_> = left
            .into_iter()
            .chain(listed.into_iter().flat_map(halves))
            .collect();
        // A page that is not full ends the round.
        if !full {
            let first = Place {
                after: String::new(),
                halfway: false,
            };
            match steps.last_mut() {
                Some(last) => last.done = first,
                None => *self.place() = first,
            }
        }
        steps
    }

    /// Before a step runs, so that a connection that fails, or outlasts the
    /// pass, is not met again until the round comes back to it, and the next
    /// pass goes on after it.
    fn begins(&self, step: &Step) {
        *self.place() = Place {
            after: step.connection.clone(),
            halfway: false,
        };
    }
}

impl Job for OrderObservations {
    const SCHEDULE: Schedule = Schedule {
        name: "channels-order-fulfillment-observations",
        target: "channels",
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(40),
    };
    type Item = Step;

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Self::Item>, Error> {
        let place = self.place().clone();
        let listed = rows(handler, DUE, &[&place.after]).await?;
        let listed = listed
            .iter()
            .map(|row| get(row, 0))
            .collect::<Result<_, _>>()?;
        Ok(self.round(place, listed))
    }

    async fn run(&self, handler: &mut Handler<'_>, step: &Self::Item) -> Result<bool, Error> {
        self.begins(step);
        let changed = match step.half {
            Half::Interpret => interpret_connection(handler, &step.connection).await? > 0,
            Half::Accept => accept_unmatched(handler, &step.connection).await?,
        };
        *self.place() = step.done.clone();
        Ok(changed)
    }
}

/// `acceptUnmatched`: hands over orders whose cards could not be matched to a
/// recorded sale, so the seller can pack them. No stock is taken here: a card
/// matched later still records its sale by itself, once.
async fn accept_unmatched(handler: &mut Handler<'_>, connection: &str) -> Result<bool, Error> {
    let lock = format!("channels.fulfillment:{connection}");
    rows(handler, LOCK, &[&lock]).await?;
    let found = rows(handler, SELLER, &[&connection]).await?;
    let Some(row) = found.first() else {
        return Ok(false);
    };
    // A connection without a location has nowhere to ship from yet.
    let location: Option<&str> = get(row, 1)?;
    let Some(location) = location.filter(|id| !id.is_empty()) else {
        return Ok(false);
    };
    let scope = Scope {
        account: get(row, 0)?,
        connection,
        now: clock(get(row, 2)?)?,
    };
    let before = scope.now - UNMATCHED_WAIT;
    let finished: &[&str] = &observation::FINISHED;
    let orders = rows(
        handler,
        UNMATCHED,
        &[&connection, &before, &finished, &ORDERS],
    )
    .await?;
    let mut accepted = false;
    for row in &orders {
        let record: Value = get(row, 1)?;
        let order = Unmatched {
            read: get(row, 0)?,
            status: get(row, 2)?,
            sequence: number(row, 3)?,
            may_be_named: scope.now - millis(get(row, 4)?)? < UNNAMED_WAIT,
            revision: match get::<Option<&str>>(row, 5)? {
                Some(_) => Some(number(row, 5)?),
                None => None,
            },
        };
        accepted |= order.accept(handler, &scope, &record, location).await?;
    }
    Ok(accepted)
}

/// `UnmatchedOrder`, without its newest whole read.
struct Unmatched {
    /// The event of that read.
    read: String,
    /// What the newest read of any kind says, and its place among them.
    status: Value,
    sequence: i64,
    may_be_named: bool,
    revision: Option<i64>,
}

impl Unmatched {
    /// `acceptUnmatchedOrder`.
    async fn accept(
        &self,
        handler: &mut Handler<'_>,
        scope: &Scope<'_>,
        record: &Value,
        location: &str,
    ) -> Result<bool, Error> {
        let Some(observation) = observation::observation(record).map_err(stopped)? else {
            return Ok(false);
        };
        let Some(full) = &observation.full else {
            return Ok(false);
        };
        let Some(lines) = self
            .lines(handler, scope, &observation, full, location)
            .await?
        else {
            return Ok(false);
        };
        let observation = Observation {
            status: observation::translated(&self.status).ok_or(Error::Handler)?,
            provider_status: &self.status,
            ..observation.clone()
        };
        let accepted = Accepted {
            observation: &observation,
            full,
            lines,
            sequence: self.sequence,
            revision: self.revision,
        };
        accept_order(handler, scope, accepted).await?;
        // Its own read first, so that it is not among those that stop waiting.
        execute(handler, READ_ACCEPTED, &[&self.read, &scope.now]).await?;
        stop_waiting(handler, scope, observation.reference, self.sequence).await?;
        reconcile_attention(handler, scope, observation.reference).await?;
        Ok(true)
    }

    /// What the order's lines are, none while one of them may still be told.
    async fn lines(
        &self,
        handler: &Handler<'_>,
        scope: &Scope<'_>,
        observation: &Observation<'_>,
        full: &Full<'_>,
        location: &str,
    ) -> Result<Option<Vec<Value>>, Error> {
        let names = sku_names(handler, scope, full).await?;
        let mut lines = Vec::with_capacity(full.lines.len());
        let mut unlinked = Vec::new();
        for line in &full.lines {
            if line_identity(observation.reference, line) != line.identity {
                return Ok(None);
            }
            match resolve_line(handler, scope, observation, full, line).await? {
                Lines::Refused(_) => return Ok(None),
                Lines::Resolved(line) => {
                    lines.push(line);
                    continue;
                }
                Lines::Waiting(_) => {}
            }
            let mut sold = json!({
                "saleKey": observation::sale_key(scope.account, scope.connection, line),
                "inventoryItemId": null,
                "quantity": line.quantity,
                "unitPriceAmount": line.unit_price,
            });
            if let Some((location, listed)) = stocked(handler, scope, full, line).await? {
                sold["storageLocationId"] = location.into();
                sold["catalogItemId"] = listed.catalog_item.into();
                sold["productId"] = listed.product.into();
                sold["itemTitle"] = listed.title.into();
                lines.push(sold);
                continue;
            }
            let (title, listing) = match names.get(line.sku).filter(|name| name.named()) {
                Some(name) => name.describe(),
                None if self.may_be_named => return Ok(None),
                None => (
                    format!("TCGplayer {}", line.product),
                    json!({ "condition": null, "singleCard": false }),
                ),
            };
            sold["storageLocationId"] = location.into();
            sold["catalogItemId"] = Value::Null;
            sold["productId"] = Value::Null;
            sold["itemTitle"] = title.into();
            sold["listing"] = listing;
            unlinked.push(lines.len());
            lines.push(sold);
        }
        shelve(&mut lines, &unlinked);
        Ok(Some(lines))
    }
}

/// One package ships from one place, so an unlinked card is packed where the
/// rest of its order is.
fn shelve(lines: &mut [Value], unlinked: &[usize]) {
    let linked = (0..lines.len()).find(|at| !unlinked.contains(at));
    let shelf = linked.and_then(|at| lines[at]["storageLocationId"].as_str());
    if let Some(shelf) = shelf.filter(|shelf| !shelf.is_empty()).map(str::to_owned) {
        for &at in unlinked {
            lines[at]["storageLocationId"] = shelf.as_str().into();
        }
    }
}

/// `readStockedLine`: the location and the item of the seller's own stock of a
/// sold card whose sale was never recorded, none when it is not linked.
async fn stocked(
    handler: &Handler<'_>,
    scope: &Scope<'_>,
    full: &Full<'_>,
    line: &Line<'_>,
) -> Result<Option<(String, Listed)>, Error> {
    let Ok(target) = sale_target(handler, scope, line.sku, full.ordered_at).await? else {
        return Ok(None);
    };
    let listed = listed_item(handler, scope, &target.listing).await?;
    Ok(listed.map(|listed| (target.location, listed)))
}

/// `readSkuNames`.
async fn sku_names(
    handler: &Handler<'_>,
    scope: &Scope<'_>,
    full: &Full<'_>,
) -> Result<HashMap<String, SkuName>, Error> {
    let mut skus: Vec<&str> = full.lines.iter().map(|line| line.sku).collect();
    skus.sort_unstable();
    skus.dedup();
    rows(handler, NAMES, &[&scope.connection, &skus, &SNAPSHOTS])
        .await?
        .iter()
        .map(|row| {
            let columns: Option<Value> = get(row, 1)?;
            Ok((get(row, 0)?, SkuName::new(columns.as_ref(), get(row, 2)?)))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(count: usize) -> Vec<String> {
        (0..count).map(|i| format!("con_{i:02}")).collect()
    }

    fn place(after: &str, halfway: bool) -> Place {
        let after = after.into();
        Place { after, halfway }
    }

    fn step(connection: &str, half: Half, done: Place) -> Step {
        let connection = connection.into();
        Step {
            connection,
            half,
            done,
        }
    }

    #[test]
    fn a_pass_does_both_halves_of_each_connection_and_knows_its_place_after_each() {
        let job = OrderObservations::new();
        assert_eq!(*job.place(), place("", false));
        assert_eq!(
            job.round(place("", false), ids(2)),
            [
                step("con_00", Half::Interpret, place("con_00", true)),
                step("con_00", Half::Accept, place("con_00", false)),
                step("con_01", Half::Interpret, place("con_01", true)),
                // A page that is not full ends the round.
                step("con_01", Half::Accept, place("", false)),
            ]
        );
        let full = job.round(place("", false), ids(20));
        assert_eq!(full.len(), 40);
        assert_eq!(full[39].done, place("con_19", false));
        // Listing moves nothing, unless there is nothing left to do.
        *job.place() = place("con_19", false);
        job.round(place("con_19", false), ids(1));
        assert_eq!(*job.place(), place("con_19", false));
        assert!(job.round(place("con_19", false), Vec::new()).is_empty());
        assert_eq!(*job.place(), place("", false));
    }

    #[test]
    fn a_pass_goes_on_with_the_half_an_earlier_one_left() {
        let job = OrderObservations::new();
        assert_eq!(
            job.round(place("con_01", true), vec!["con_02".into()]),
            [
                step("con_01", Half::Accept, place("con_01", false)),
                step("con_02", Half::Interpret, place("con_02", true)),
                step("con_02", Half::Accept, place("", false)),
            ]
        );
        assert_eq!(
            job.round(place("con_01", true), Vec::new()),
            [step("con_01", Half::Accept, place("", false))]
        );
    }

    #[test]
    fn a_connection_that_fails_keeps_no_other_from_its_turn() {
        let job = OrderObservations::new();
        let steps = job.round(place("", false), ids(3));
        for failed in [&steps[2], &steps[3]] {
            job.begins(failed);
            assert_eq!(*job.place(), place("con_01", false));
        }
        // Not even the last of a page, which would end the round when done.
        job.begins(&steps[5]);
        assert_eq!(*job.place(), place("con_02", false));
    }

    #[test]
    fn an_unlinked_card_is_packed_where_the_rest_of_its_order_is() {
        let at = |lines: &[&str], unlinked: &[usize]| -> Vec<String> {
            let mut lines: Vec<Value> = lines
                .iter()
                .map(|id| json!({ "storageLocationId": id }))
                .collect();
            shelve(&mut lines, unlinked);
            lines
                .iter()
                .map(|line| line["storageLocationId"].as_str().unwrap().into())
                .collect()
        };
        assert_eq!(at(&["home", "a", "b"], &[0]), ["a", "a", "b"]);
        assert_eq!(
            at(&["a", "home", "b", "home"], &[1, 3]),
            ["a", "a", "b", "a"]
        );
        assert_eq!(at(&["home", "home"], &[0, 1]), ["home", "home"]);
        assert_eq!(at(&["", "home"], &[1]), ["", "home"]);
    }
}
