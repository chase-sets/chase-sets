//! One message accepted in one transaction of Marketplace's database.
use crate::{
    Authority, Message, Refused, address,
    draft::{self, Described, Found, ShipsFrom},
    receipt::{self, Source, Stored},
    supply::{Recorded, Row as Supply, options},
};
use chase_sets_marketplace_inventory_supply_runner::{
    Statement, listing,
    postgres::{CREATED, Catalog, Offered, Required, column, read, required, run},
    truthy,
};
use chase_sets_marketplace_listing_stock_runner::{
    postgres::{TERMS, terms},
    terms::Account,
};
pub use chase_sets_projection_runner::postgres::Error;
use chase_sets_projection_runner::{
    js,
    postgres::{
        Audit, Handler,
        append::{Attempt, Context, Decided, now},
        predicate::named,
        steps::Steps,
    },
    time::{self, Parsed},
};
use serde_json::{Value, json};
use std::cell::Cell;
use tokio_postgres::{Row, types::ToSql};

/// The context the draft and its receipt are written in.
pub const TARGET: &str = "marketplace";
/// The context asked for a seller Commercial Terms does not know yet.
pub const IDENTITY: &str = "identity";
/// Every other context a message is accepted with, which the host must name.
pub const READS: [&str; 2] = [TERMS, IDENTITY];

pub(crate) const MIGRATION: &str = "20261019_marketplace_inventory_draft_receipts_v1";
pub(crate) const READY: &str = "SELECT EXISTS (SELECT 1 FROM bounded_context_schema_migrations WHERE migration_id = $1)
       AND EXISTS (SELECT 1 FROM pg_trigger AS receipt_trigger
         JOIN pg_class AS receipt ON receipt.oid = receipt_trigger.tgrelid
         WHERE receipt_trigger.tgrelid = 'marketplace_inventory_draft_receipts'::regclass
           AND receipt_trigger.tgname = 'marketplace_inventory_draft_receipts_immutable'
           AND receipt_trigger.tgenabled = 'O' AND NOT receipt_trigger.tgisinternal AND receipt.relpersistence = 'p') AS ready";
pub(crate) const MESSAGE_LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
/// `loadReceipt`, with the time in the whole milliseconds a JavaScript date holds.
const RECEIPT: &str = "SELECT tenant_id, account_id, performed_by_user_id, listing_id, intent_hash, receipt,
       CASE WHEN isfinite(accepted_at) THEN floor(extract(epoch FROM accepted_at) * 1000)::bigint END
     FROM marketplace_inventory_draft_receipts WHERE message_id = $1";
pub(crate) const KEEP: &str = "INSERT INTO marketplace_inventory_draft_receipts
           (message_id, tenant_id, account_id, performed_by_user_id, listing_id, intent_hash, receipt, accepted_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)";

// What `lockOwnerStreamInvalidationsInTransaction` and an append of nothing do.
const BOUND: &str =
    "SELECT set_config('statement_timeout', '5s', true), set_config('lock_timeout', '5s', true)";
const OWNER_LOCK: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('owner_stream:' || $1::text, 0))";
const ENSURE_HEAD: &str = "INSERT INTO event_store_streams (stream_id, current_version, updated_at) VALUES ($1, 0, $2::text::timestamptz) ON CONFLICT (stream_id) DO NOTHING";
const LOCK_HEAD: &str =
    "SELECT current_version FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";
const DRAFT: &str =
    "SELECT event_type, tenant_id, for_account_id, performed_by_user_id, stream_version, payload
     FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version LIMIT 2";

/// A location Inventory's facts have reached keeps its values, because the message can be older.
pub(crate) const LOCATION: &str = "INSERT INTO marketplace_supply_locations (
         storage_location_id,
         account_id,
         name,
         ship_from_code,
         ship_from_address,
         is_archived,
         last_stream_version,
         updated_at
       ) VALUES ($1, $2, $3, $4, $5, false, 0, now())
       ON CONFLICT (storage_location_id) DO UPDATE SET
         name = CASE WHEN marketplace_supply_locations.last_stream_version > 0 THEN marketplace_supply_locations.name ELSE EXCLUDED.name END,
         ship_from_code = CASE WHEN marketplace_supply_locations.last_stream_version > 0 THEN marketplace_supply_locations.ship_from_code ELSE EXCLUDED.ship_from_code END,
         ship_from_address = CASE WHEN marketplace_supply_locations.last_stream_version > 0 THEN marketplace_supply_locations.ship_from_address ELSE EXCLUDED.ship_from_address END,
         is_archived = CASE WHEN marketplace_supply_locations.last_stream_version > 0 THEN marketplace_supply_locations.is_archived ELSE false END,
         last_stream_version = COALESCE(marketplace_supply_locations.last_stream_version, 0),
         updated_at = CASE WHEN marketplace_supply_locations.last_stream_version > 0 THEN marketplace_supply_locations.updated_at ELSE EXCLUDED.updated_at END
       WHERE marketplace_supply_locations.account_id = EXCLUDED.account_id
       RETURNING storage_location_id";
pub(crate) const ITEM: &str = "INSERT INTO marketplace_supply_items (
         item_id,
         account_id,
         catalog_catalog_item_id,
         product_id,
         selected_options,
         graded_card,
         storage_location_id,
         total_quantity,
         acquisition_cost_amount,
         acquisition_cost_currency_code,
         last_stream_version,
         updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
       ON CONFLICT (item_id) DO UPDATE SET
         catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
         product_id = EXCLUDED.product_id,
         selected_options = EXCLUDED.selected_options,
         graded_card = EXCLUDED.graded_card,
         storage_location_id = EXCLUDED.storage_location_id,
         total_quantity = EXCLUDED.total_quantity,
         acquisition_cost_amount = EXCLUDED.acquisition_cost_amount,
         acquisition_cost_currency_code = EXCLUDED.acquisition_cost_currency_code,
         last_stream_version = EXCLUDED.last_stream_version,
         updated_at = EXCLUDED.updated_at
       WHERE marketplace_supply_items.account_id = EXCLUDED.account_id
         AND marketplace_supply_items.last_stream_version < EXCLUDED.last_stream_version
       RETURNING item_id";
pub(crate) const OWNED: &str =
    "SELECT item_id FROM marketplace_supply_items WHERE item_id = $1 AND account_id = $2";
/// What `getInventoryItemSupply` has of the item itself.
pub(crate) const SUPPLIED: &str =
    "SELECT item.catalog_catalog_item_id, item.product_id, item.selected_options, item.graded_card,
       location.name, location.ship_from_code, location.ship_from_address
     FROM marketplace_supply_items AS item
     INNER JOIN marketplace_supply_locations AS location
       ON location.storage_location_id = item.storage_location_id
     WHERE item.item_id = $1
       AND item.account_id = $2";
/// What `getInventoryItemSupply` has of the item's Catalog Item. The last two
/// columns are `supplyProductColumnsSql`.
pub(crate) const DESCRIBED: &str = "SELECT
       catalog_item.language_code AS item_language_code,
       catalog_item.title AS item_title,
       catalog_item.subtitle AS item_subtitle,
       (
        CASE
          WHEN catalog_item.product_schema IS NULL THEN NULL
          ELSE (
            SELECT string_agg(part, ' | ' ORDER BY ordinality)
            FROM (
              SELECT
                ordinality,
                COALESCE(dimension->>'dimensionName', dimension->>'dimensionId') || ': ' ||
                COALESCE(
                  option->'labels'->0->>'value',
                  option->>'code',
                  selection->>'optionId'
                ) AS part
              FROM jsonb_array_elements(item.selected_options) WITH ORDINALITY AS selected(selection, ordinality)
              LEFT JOIN LATERAL (
                SELECT dimension
                FROM jsonb_array_elements(COALESCE(catalog_item.product_schema->'dimensions', '[]'::jsonb)) AS dimension
                WHERE dimension->>'dimensionId' = selection->>'dimensionId'
              ) matched_dimension ON TRUE
              LEFT JOIN LATERAL (
                SELECT option
                FROM jsonb_array_elements(COALESCE(matched_dimension.dimension->'allowedOptions', '[]'::jsonb)) AS option
                WHERE option->>'optionId' = selection->>'optionId'
              ) matched_choice ON TRUE
            ) parts
          )
        END
      ) AS product_summary,
      (
        SELECT measure
        FROM jsonb_array_elements(COALESCE(catalog_item.product_measure_snapshots, '[]'::jsonb)) AS measure
        WHERE measure->>'productId' = item.product_id
        LIMIT 1
      ) AS product_measure_snapshot
     FROM marketplace_supply_items AS item
     LEFT JOIN marketplace_catalog_items AS catalog_item
       ON catalog_item.catalog_item_id = item.catalog_catalog_item_id
     WHERE item.item_id = $1";
/// Whether one of these listings is there and was not removed.
pub(crate) const LISTED: &str = "SELECT EXISTS (SELECT 1 FROM unnest($1::text[]) AS other(stream_id)
     WHERE EXISTS (SELECT 1 FROM event_store_events AS event
         WHERE event.stream_id = other.stream_id AND event.event_type = 'marketplace.listing.created')
       AND NOT EXISTS (SELECT 1 FROM event_store_events AS event
         WHERE event.stream_id = other.stream_id AND event.event_type = 'marketplace.listing.withdrawn'))";
/// An account's history, as Identity's own repository loads it.
const HISTORY: &str = "SELECT event_type, payload FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version";

/// Why a transaction is given up.
enum Fault {
    Refused(Refused),
    Failed(Error),
}

impl From<Refused> for Fault {
    fn from(refused: Refused) -> Self {
        Self::Refused(refused)
    }
}

impl From<Error> for Fault {
    fn from(error: Error) -> Self {
        Self::Failed(error)
    }
}

/// `accept`: the receipt of the message `input`, delivered for `authority`, which
/// is the one it was given before if it was accepted already.
///
/// `recorded` is what Inventory recorded of the item (see `Recorded`), and `None`
/// for an item Inventory does not have for that account.
///
/// Only a lost lease or an unconfirmed end of a transaction on the job's own
/// context is an error, and ends the pass. Where Marketplace's own commit is not
/// confirmed the message is refused as failed: the next delivery finds the
/// receipt, or accepts it then. So is one whose listing a repricing request still
/// has reserved once that request was asked to end.
pub async fn accept(
    steps: &mut Steps<'_>,
    input: &Value,
    authority: &Authority,
    recorded: Option<&Value>,
) -> Result<Result<Value, Refused>, Error> {
    let Some(message) = Message::read(input, authority) else {
        return Ok(Err(Refused::Conflict));
    };
    let refused = Cell::new(Refused::Failed);
    let accepted = steps
        .on_settling(TARGET, TARGET, async |handler| {
            refused.set(Refused::Failed);
            match receive(handler, &message, recorded).await {
                Ok(receipt) => Ok(receipt),
                Err(Fault::Failed(error)) => Err(error),
                Err(Fault::Refused(why)) => {
                    refused.set(why);
                    // Any error rolls the transaction back.
                    Err(Error::Handler)
                }
            }
        })
        .await;
    match accepted {
        Ok(receipt) => Ok(Ok(receipt)),
        Err(error @ (Error::Lease | Error::Drain)) => Err(error),
        Err(_) => Ok(Err(refused.get())),
    }
}

async fn receive(
    handler: &mut Handler<'_>,
    message: &Message,
    recorded: Option<&Value>,
) -> Result<Value, Fault> {
    let ready = read(handler, READY, MIGRATION).await?;
    if !column::<bool>(ready.first().ok_or(Error::State)?, 0)? {
        return Err(Refused::NotReady.into());
    }
    // Two deliveries of one message take turns, and the second replays.
    let lock = format!("inventory-draft:{}", message.listing);
    read(handler, MESSAGE_LOCK, &lock).await?;
    if let Some(row) = read(handler, RECEIPT, message.id()).await?.first() {
        let given = receipt::replay(message, &stored(row)?);
        return Ok(given.ok_or(Refused::Conflict)?);
    }

    // The predicate before either head, as the incumbent takes them.
    rows(handler, BOUND, &[]).await?;
    let predicate = named("repricing-listing", &[&message.listing]);
    read(handler, OWNER_LOCK, &predicate).await?;
    let capacity = listing::capacity_stream(&message.snapshot.inventory_item_id);
    let capacity = capacity.map_err(|_| Refused::Failed)?;
    let stream = format!("{}{}", listing::STREAM, message.listing);
    head(handler, &capacity).await?;
    let version = head(handler, &stream).await?;

    let (fingerprint, source) = match inspect(handler, message, &stream, version).await? {
        Some(fingerprint) => (fingerprint, Source::LegacyDraft),
        None => {
            let fingerprint = create(handler, message, recorded, &capacity, &stream).await?;
            (fingerprint, Source::Message)
        }
    };
    let at = now()?;
    let given = receipt::build(message, &fingerprint, &at, source).ok_or(Refused::Failed)?;
    keep(handler, message, &given, at).await?;
    Ok(given)
}

async fn rows(
    handler: &Handler<'_>,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<Vec<Row>, Error> {
    let statement = handler.prepare(sql).await?;
    handler.query(&statement, params).await
}

fn authority(row: &Row, from: usize) -> Result<Authority, Error> {
    Ok(Authority {
        tenant_id: column(row, from)?,
        account_id: column(row, from + 1)?,
        performed_by_user_id: column(row, from + 2)?,
    })
}

fn stored(row: &Row) -> Result<Stored, Error> {
    Ok(Stored {
        authority: authority(row, 0)?,
        listing: column(row, 3)?,
        intent: column(row, 4)?,
        receipt: column(row, 5)?,
        accepted: column(row, 6)?,
    })
}

/// The version of a stream whose head stays locked until the transaction ends.
async fn head(handler: &Handler<'_>, stream: &str) -> Result<i64, Error> {
    rows(handler, ENSURE_HEAD, &[&stream, &now()?]).await?;
    let head = read(handler, LOCK_HEAD, stream).await?;
    column(head.first().ok_or(Error::State)?, 0)
}

/// `inspectDraft` of what is there before the message: `None` for nothing, or
/// the fee fingerprint of an untouched draft.
async fn inspect(
    handler: &Handler<'_>,
    message: &Message,
    stream: &str,
    version: i64,
) -> Result<Option<String>, Fault> {
    let events = read(handler, DRAFT, stream).await?;
    let event = match events.as_slice() {
        [] if version == 0 => return Ok(None),
        [event] if version == 1 => event,
        _ => return Err(Refused::Conflict.into()),
    };
    let found = Found {
        kind: column(event, 0)?,
        authority: authority(event, 1)?,
        version: column(event, 4)?,
        payload: column(event, 5)?,
    };
    let fingerprint = draft::untouched(message, &found);
    Ok(Some(fingerprint.ok_or(Refused::Conflict)?))
}

/// `createBatchDraftListingFromInventorySnapshot`: the draft's fee fingerprint.
/// The steps keep the incumbent's order, which decides what is refused first.
async fn create(
    handler: &mut Handler<'_>,
    message: &Message,
    recorded: Option<&Value>,
    capacity: &str,
    stream: &str,
) -> Result<String, Fault> {
    let snapshot = &message.snapshot;
    let account = &message.authority.account_id;
    let recorded = Recorded::read(recorded.ok_or(Refused::Failed)?)?;
    supply(handler, message, &recorded).await?;
    if draft::made(snapshot) {
        unlisted(handler, message, capacity).await?;
    }
    let row = supplied(handler, message).await?;
    let described = describe(handler, &snapshot.inventory_item_id).await?;
    if !matches!(described.measure, Value::Object(_) | Value::Array(_)) {
        return Err(Refused::Unmeasured.into());
    }

    let resolved = now()?;
    let terms = terms(handler, account, &resolved).await?;
    let seller = match &terms.account {
        Some(seller) => seller.clone(),
        None => identified(handler, account).await?.ok_or(Refused::Failed)?,
    };
    let (units, price) = (snapshot.quantity_cap, &snapshot.price_amount);
    let lock = terms.tranche(units, price, &seller, &resolved);
    let lock = lock.map_err(|_| Refused::Failed)?;
    let fingerprint = lock["feeQuoteFingerprint"].as_str().ok_or(Error::State)?;
    let fingerprint = fingerprint.to_owned();

    let evaluated = now()?;
    let Parsed::Ms(at) = time::parse(&evaluated) else {
        return Err(Error::State.into());
    };
    let chosen = row.options.iter();
    let options: Vec<_> = chosen
        .map(|(dimension, option)| (&**dimension, &**option))
        .collect();
    let offered = Offered {
        account,
        catalog_item: &row.catalog_item,
        product: &row.product,
        options: Some(&options),
        graded: matches!(row.card, Value::Object(_) | Value::Array(_)),
        price,
    };
    let Required {
        snapshot: asked, ..
    } = required(handler, &offered, &evaluated, at, Catalog::Known).await?;
    let asked = asked.ok_or(Refused::Failed)?;

    let (version, unregistered) = registry(handler, message, capacity).await?;
    let graded = draft::imported(&row.card, snapshot, &asked.certificates)?;
    let faithful = draft::faithful(&recorded.card, &graded) && row.is_of(message);
    let options = row.selected();
    let ships = ShipsFrom {
        address: address::normalize(&row.ships.address).ok_or(Refused::Failed)?,
        ..row.ships
    };
    let (lock, asked) = (&lock, &asked.stored);
    let payload = draft::created(message, &ships, &described, options, graded, lock, asked);
    let context = Context {
        audit: Audit {
            performed_by_user_id: message.authority.performed_by_user_id.clone(),
            for_account_id: account.clone(),
            tenant_id: message.authority.tenant_id.clone(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    };
    if !unregistered.is_empty() {
        let registered = Decided {
            kind: listing::REGISTERED,
            payload: json!({
                "inventoryItemId": snapshot.inventory_item_id,
                "listingIds": unregistered,
            }),
        };
        handler
            .append(&context, capacity, version, &[registered])
            .await?;
    }
    let (prefix, metadata) = draft::attempt(message);
    let attempt = Attempt { prefix, metadata };
    let kind = draft::CREATED;
    handler
        .append_attempt(&context, stream, 0, &attempt, &[Decided { kind, payload }])
        .await?;
    // The incumbent finds this by reading its own draft back.
    if !faithful {
        return Err(Refused::Conflict.into());
    }
    Ok(fingerprint)
}

/// `upsertBatchInventorySnapshot`: the location as the message has it, and the item
/// as Inventory recorded it, unless either row is another account's. An item's row
/// that is as new already stays as it is.
async fn supply(
    handler: &Handler<'_>,
    message: &Message,
    recorded: &Recorded,
) -> Result<(), Fault> {
    let snapshot = &message.snapshot;
    let account = &message.authority.account_id;
    let location = Statement {
        sql: LOCATION,
        values: vec![
            Some(snapshot.storage_location_id.clone()),
            Some(account.clone()),
            Some(snapshot.storage_location_name.clone()),
            Some(snapshot.ship_from_code.clone()),
            Some(js::stringify(&snapshot.ship_from_address)),
        ],
    };
    let item = Statement {
        sql: ITEM,
        values: vec![
            Some(snapshot.inventory_item_id.clone()),
            Some(account.clone()),
            Some(recorded.catalog_item.clone()),
            Some(recorded.product.clone()),
            // An item recorded before selections were kept has none of its own.
            Some(js::stringify(message.options())),
            truthy(&recorded.card).then(|| js::stringify(&recorded.card)),
            Some(recorded.location.clone()),
            Some(recorded.quantity.to_string()),
            recorded.cost.0.clone(),
            recorded.cost.1.clone(),
            Some(recorded.version.to_string()),
        ],
    };
    if run(handler, &location).await?.is_empty() {
        return Err(Refused::Failed.into());
    }
    if !run(handler, &item).await?.is_empty() {
        return Ok(());
    }
    // The account's row is as new already, or the row is another account's.
    let owned = rows(handler, OWNED, &[&snapshot.inventory_item_id, account]).await?;
    if owned.is_empty() {
        return Err(Refused::Failed.into());
    }
    Ok(())
}

/// The row the draft is made from, whoever wrote it.
async fn supplied(handler: &Handler<'_>, message: &Message) -> Result<Supply, Fault> {
    let item = &message.snapshot.inventory_item_id;
    let found = rows(handler, SUPPLIED, &[item, &message.authority.account_id]).await?;
    let row = found.first().ok_or(Refused::Failed)?;
    Ok(Supply {
        catalog_item: column(row, 0)?,
        product: column(row, 1)?,
        options: options(&column(row, 2)?).ok_or(Refused::Failed)?,
        card: column::<Option<Value>>(row, 3)?.unwrap_or_default(),
        ships: ShipsFrom {
            name: column(row, 4)?,
            code: column(row, 5)?,
            address: column(row, 6)?,
        },
    })
}

/// What Marketplace's copy of the Catalog says of an item it has.
pub async fn describe(handler: &Handler<'_>, item: &str) -> Result<Described, Error> {
    let rows = read(handler, DESCRIBED, item).await?;
    let row = rows.first().ok_or(Error::State)?;
    Ok(Described {
        language: column(row, 0)?,
        title: column(row, 1)?,
        subtitle: column(row, 2)?,
        summary: column(row, 3)?,
        measure: column::<Option<Value>>(row, 4)?.unwrap_or_default(),
    })
}

/// The seller as Identity has it, or `None` for one it does not know. The host must
/// have named `IDENTITY`.
pub async fn identified(handler: &Handler<'_>, account: &str) -> Result<Option<Account>, Error> {
    let stream = format!("identity.account-{account}");
    let history = handler
        .read_context(IDENTITY, async |identity| {
            let rows = identity.rows(HISTORY, &[&stream]).await?;
            let event =
                |row: &Row| Ok::<(String, Value), Error>((column(row, 0)?, column(row, 1)?));
            rows.iter().map(event).collect::<Result<Vec<_>, _>>()
        })
        .await?;
    Ok(draft::seller(&history).unwrap_or_default())
}

/// `assertItemUnlisted`: the draft of an item its own row made can come late, and its seller
/// may have listed the item meanwhile. Every listing of such an item is in its registry.
async fn unlisted(handler: &Handler<'_>, message: &Message, capacity: &str) -> Result<(), Fault> {
    let history = handler.target_stream(capacity).await?;
    let known = listing::registry(&history, &message.snapshot.inventory_item_id);
    let mut others = known.map_err(|_| Refused::Failed)?;
    others.retain(|id| *id != message.listing);
    if others.is_empty() {
        return Ok(());
    }
    let streams: Vec<_> = others
        .iter()
        .map(|id| format!("{}{id}", listing::STREAM))
        .collect();
    let listed = rows(handler, LISTED, &[&streams]).await?;
    if column::<bool>(listed.first().ok_or(Error::State)?, 0)? {
        return Err(Refused::Rejected.into());
    }
    Ok(())
}

/// The version of the item's registry and the listings it has to be told of,
/// this one among them.
async fn registry(
    handler: &Handler<'_>,
    message: &Message,
    capacity: &str,
) -> Result<(i64, Vec<String>), Fault> {
    let item = &message.snapshot.inventory_item_id;
    let history = handler.target_stream(capacity).await?;
    let known = listing::registry(&history, item).map_err(|_| Refused::Failed)?;
    let mut ids = vec![message.listing.clone()];
    if known.is_empty() {
        for row in &read(handler, CREATED, item).await? {
            ids.push(column(row, 0)?);
        }
    }
    let mut ids = listing::listings(ids).map_err(|_| Refused::Failed)?;
    ids.retain(|id| !known.contains(id));
    Ok((history.last().map_or(0, |event| event.version), ids))
}

async fn keep(
    handler: &Handler<'_>,
    message: &Message,
    given: &Value,
    at: String,
) -> Result<(), Error> {
    let authority = &message.authority;
    let statement = Statement {
        sql: KEEP,
        values: vec![
            Some(message.id().to_owned()),
            Some(authority.tenant_id.clone()),
            Some(authority.account_id.clone()),
            Some(authority.performed_by_user_id.clone()),
            Some(message.listing.clone()),
            Some(message.intent.clone()),
            Some(js::stringify(given)),
            Some(at),
        ],
    };
    run(handler, &statement).await.map(drop)
}
