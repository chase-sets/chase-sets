use crate::plan::{Activity, Candidate, Change, Insert, Plan, Refusal, Side};
use crate::{PROJECTION, REPLAY, message, plan, should_notify};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use chrono::{SecondsFormat, Utc};
use tokio_postgres::Row;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

/// Source is Marketplace's event store, target Discovery's database, control
/// the group lease.
pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Notifications, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Notifications, endpoints, owner).await
}

/// One leased step of the group's reset and replay (see `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Notifications, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Notifications, endpoints, owner, stream).await
}

// The incumbent's statements (notification-projector.ts and the notification
// outbox), whitespace collapsed. Each is prepared and refused unless
// PostgreSQL infers the parameter types the incumbent binds.

pub const SUPPRESS: &str = "INSERT INTO discovery_product_alert_offer_suppression (account_id, away_stream_version, offers_away) VALUES ($1, $2, $3) ON CONFLICT (account_id) DO UPDATE SET away_stream_version = EXCLUDED.away_stream_version, offers_away = EXCLUDED.offers_away WHERE discovery_product_alert_offer_suppression.away_stream_version < EXCLUDED.away_stream_version";
pub const LIFECYCLE: &str = "UPDATE discovery_product_alert_market_activity SET status = $2, source_stream_version = $3, updated_at = $4 WHERE activity_id = $1 AND source_stream_version < $3";
pub const INSERT_LISTING: &str = "INSERT INTO discovery_product_alert_market_activity (activity_id, market_side, owner_account_id, catalog_catalog_item_id, product_id, selected_options, item_title, item_subtitle, product_summary, price_amount, price_currency_code, source_stream_version, quantity, status, created_at, updated_at) VALUES ($1, 'listing', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'draft', $13, $13) ON CONFLICT (activity_id) DO UPDATE SET owner_account_id = EXCLUDED.owner_account_id, catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id, product_id = EXCLUDED.product_id, selected_options = EXCLUDED.selected_options, item_title = EXCLUDED.item_title, item_subtitle = EXCLUDED.item_subtitle, product_summary = EXCLUDED.product_summary, price_amount = EXCLUDED.price_amount, price_currency_code = EXCLUDED.price_currency_code, source_stream_version = EXCLUDED.source_stream_version, quantity = EXCLUDED.quantity, updated_at = EXCLUDED.updated_at WHERE discovery_product_alert_market_activity.source_stream_version < EXCLUDED.source_stream_version";
pub const INSERT_OFFER: &str = "INSERT INTO discovery_product_alert_market_activity (activity_id, market_side, owner_account_id, catalog_catalog_item_id, product_id, selected_options, item_title, item_subtitle, product_summary, price_amount, price_currency_code, source_stream_version, quantity, status, created_at, updated_at) VALUES ($1, 'offer', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'submitted', $13, $13) ON CONFLICT (activity_id) DO UPDATE SET owner_account_id = EXCLUDED.owner_account_id, catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id, product_id = EXCLUDED.product_id, selected_options = EXCLUDED.selected_options, item_title = EXCLUDED.item_title, item_subtitle = EXCLUDED.item_subtitle, product_summary = EXCLUDED.product_summary, price_amount = EXCLUDED.price_amount, price_currency_code = EXCLUDED.price_currency_code, source_stream_version = EXCLUDED.source_stream_version, quantity = EXCLUDED.quantity, status = EXCLUDED.status, updated_at = EXCLUDED.updated_at WHERE discovery_product_alert_market_activity.source_stream_version < EXCLUDED.source_stream_version";
/// The listing and Offer price updates share this text.
pub const PRICE: &str = "UPDATE discovery_product_alert_market_activity SET price_amount = $2, price_currency_code = $3, source_stream_version = $4, updated_at = $5 WHERE activity_id = $1 AND source_stream_version < $4";
pub const QUANTITY: &str = "UPDATE discovery_product_alert_market_activity SET quantity = $2, updated_at = $3 WHERE activity_id = $1";
pub const ACCEPT: &str = "UPDATE discovery_product_alert_market_activity SET status = 'accepted', updated_at = $2 WHERE activity_id = $1";
pub const MATCH: &str = "INSERT INTO discovery_product_alert_match_notifications (alert_id, activity_id, match_key, source_global_position, notified_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING 1 AS inserted";
pub const ENQUEUE: &str = "INSERT INTO notification_outbox (delivery_id, idempotency_key, channel, message_type, criticality, correlation_id, message_json, channel_json, source_event_id, source_global_position, source_occurred_at, projection_name, status, attempt_count, max_attempts, next_attempt_at, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::bigint, $11, $12, 'pending', 0, $13, $14, $15, $15) ON CONFLICT (delivery_id) DO UPDATE SET message_type = EXCLUDED.message_type, criticality = EXCLUDED.criticality, correlation_id = EXCLUDED.correlation_id, message_json = CASE WHEN notification_outbox.status = 'sent' THEN notification_outbox.message_json ELSE EXCLUDED.message_json END, channel_json = CASE WHEN notification_outbox.status = 'sent' THEN notification_outbox.channel_json ELSE EXCLUDED.channel_json END, source_event_id = EXCLUDED.source_event_id, source_global_position = EXCLUDED.source_global_position, source_occurred_at = EXCLUDED.source_occurred_at, projection_name = EXCLUDED.projection_name, max_attempts = GREATEST(notification_outbox.max_attempts, EXCLUDED.max_attempts), next_attempt_at = CASE WHEN notification_outbox.status = 'sent' THEN notification_outbox.next_attempt_at ELSE LEAST(notification_outbox.next_attempt_at, EXCLUDED.next_attempt_at) END, updated_at = EXCLUDED.updated_at";

/// The incumbent's `loadMarketActivity` with the columns this port uses; the
/// amount is read as PostgreSQL's text, as node-postgres returns numeric.
pub const LOAD: &str = "SELECT activity.activity_id, activity.market_side, activity.owner_account_id, activity.catalog_catalog_item_id, activity.product_id, activity.item_title, activity.product_summary, activity.price_amount::text AS price_amount, activity.price_currency_code, activity.quantity, activity.status, COALESCE(account.status, 'active') AS owner_account_status, COALESCE(suppression.offers_away, FALSE) AS buyer_offers_away, COALESCE(account.seller_listing_availability_status, 'available') AS seller_listing_availability_status FROM discovery_product_alert_market_activity AS activity LEFT JOIN discovery_market_accounts AS account ON account.account_id = activity.owner_account_id LEFT JOIN discovery_product_alert_offer_suppression AS suppression ON suppression.account_id = activity.owner_account_id WHERE activity.activity_id = $1";
/// The incumbent's `loadProductAlertCandidates`, same predicate and no order.
pub const CANDIDATES: &str = "SELECT alert_id, account_id, market_side, threshold_amount::text AS threshold_amount, threshold_currency_code FROM discovery_product_alert_pages WHERE status = 'active' AND market_side = $1 AND product_id = $2 AND updated_at <= $3";

/// The outbox's `DEFAULT_MAX_ATTEMPTS`.
const MAX_ATTEMPTS: i32 = 5;

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// A string the incumbent binds for a `timestamptz`, `numeric` or `jsonb`
/// placeholder. Sent in text format, PostgreSQL parses it exactly as it parses
/// the incumbent's bind.
#[derive(Debug)]
struct TextParameter<'a>(&'a str);

impl ToSql for TextParameter<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::TIMESTAMPTZ | Type::NUMERIC | Type::JSONB)
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, DriverError> {
        out.extend_from_slice(self.0.as_bytes());
        Ok(IsNull::No)
    }
    to_sql_checked!();
}

/// SQL NULL for a text placeholder the incumbent binds null or undefined to.
#[derive(Debug)]
struct Null;

impl ToSql for Null {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::TEXT)
    }
    fn to_sql(&self, _: &Type, _: &mut BytesMut) -> Result<IsNull, DriverError> {
        Ok(IsNull::Yes)
    }
    to_sql_checked!();
}

/// A planned value. Each pairs with exactly one inferred placeholder type.
#[derive(Debug)]
enum Bind<'a> {
    Null,
    Text(&'a str),
    /// Text PostgreSQL parses into a timestamptz, numeric or jsonb.
    Parsed(&'a str),
    Int(i32),
    Big(i64),
    Bool(bool),
}

type Param<'a> = Box<dyn ToSql + Sync + 'a>;

fn bind<'a>(value: &'a Bind<'a>, ty: &Type) -> Result<Param<'a>, Error> {
    Ok(match (value, ty) {
        (Bind::Null, &Type::TEXT) => Box::new(Null),
        (Bind::Text(s), &Type::TEXT) => Box::new(*s),
        (Bind::Parsed(s), &Type::TIMESTAMPTZ | &Type::NUMERIC | &Type::JSONB) => {
            Box::new(TextParameter(s))
        }
        (Bind::Int(v), &Type::INT4) => Box::new(*v),
        (Bind::Big(v), &Type::INT8) => Box::new(*v),
        (Bind::Bool(v), &Type::BOOL) => Box::new(*v),
        _ => return Err(Error::State),
    })
}

fn optional(value: Option<&str>) -> Bind<'_> {
    value.map_or(Bind::Null, Bind::Text)
}

struct Tx<'h, 'a> {
    handler: &'h Handler<'a>,
}

impl Tx<'_, '_> {
    /// Prepares a statement, checks the types the server inferred against
    /// those the incumbent binds, and runs it.
    async fn rows(
        &self,
        sql: &'static str,
        types: &[Type],
        values: &[Bind<'_>],
    ) -> Result<Vec<Row>, Error> {
        let stmt = self.handler.prepare(sql).await?;
        if stmt.params() != types || types.len() != values.len() {
            return Err(Error::State);
        }
        let params = values
            .iter()
            .zip(types)
            .map(|(value, ty)| bind(value, ty))
            .collect::<Result<Vec<_>, _>>()?;
        let refs: Vec<&(dyn ToSql + Sync)> = params.iter().map(|p| p.as_ref()).collect();
        self.handler.query(&stmt, &refs).await
    }

    async fn load(&self, activity: &str) -> Result<Option<Activity>, Error> {
        let rows = self
            .rows(LOAD, &[Type::TEXT], &[Bind::Text(activity)])
            .await?;
        let row = match rows.as_slice() {
            [] => return Ok(None),
            [row] => row,
            _ => return Err(Error::State),
        };
        let get = |i: usize| -> Result<Option<String>, Error> {
            row.try_get(i).map_err(|_| Error::State)
        };
        let req = |i: usize| get(i)?.ok_or(Error::State);
        Ok(Some(Activity {
            activity_id: req(0)?,
            side: Side::parse(&req(1)?).ok_or(Error::State)?,
            owner: get(2)?,
            catalog: req(3)?,
            product: req(4)?,
            title: get(5)?,
            summary: get(6)?,
            price: req(7)?,
            currency: get(8)?,
            quantity: row.try_get(9).map_err(|_| Error::State)?,
            status: req(10)?,
            owner_status: req(11)?,
            offers_away: row.try_get(12).map_err(|_| Error::State)?,
            availability: req(13)?,
        }))
    }

    async fn candidates(&self, next: &Activity, at: &str) -> Result<Vec<Candidate>, Error> {
        let rows = self
            .rows(
                CANDIDATES,
                &[Type::TEXT, Type::TEXT, Type::TIMESTAMPTZ],
                &[
                    Bind::Text(next.side.as_str()),
                    Bind::Text(&next.product),
                    Bind::Parsed(at),
                ],
            )
            .await?;
        rows.iter()
            .map(|row| {
                let get = |i: usize| -> Result<Option<String>, Error> {
                    row.try_get(i).map_err(|_| Error::State)
                };
                Ok(Candidate {
                    alert_id: get(0)?.ok_or(Error::State)?,
                    account_id: get(1)?.ok_or(Error::State)?,
                    side: Side::parse(&get(2)?.ok_or(Error::State)?).ok_or(Error::State)?,
                    threshold: get(3)?,
                    threshold_currency: get(4)?,
                })
            })
            .collect()
    }

    async fn insert(
        &self,
        sql: &'static str,
        activity: &str,
        i: &Insert<'_>,
        version: i32,
        at: &str,
    ) -> Result<(), Error> {
        use Type as T;
        self.rows(
            sql,
            &[
                T::TEXT,
                T::TEXT,
                T::TEXT,
                T::TEXT,
                T::JSONB,
                T::TEXT,
                T::TEXT,
                T::TEXT,
                T::NUMERIC,
                T::TEXT,
                T::INT4,
                T::INT4,
                T::TIMESTAMPTZ,
            ],
            &[
                Bind::Text(activity),
                Bind::Text(&i.owner),
                Bind::Text(&i.catalog),
                Bind::Text(&i.product),
                Bind::Parsed(&i.options),
                optional(i.title),
                optional(i.subtitle),
                optional(i.summary),
                Bind::Parsed(&i.price),
                optional(i.currency),
                Bind::Int(version),
                Bind::Int(i.quantity),
                Bind::Parsed(at),
            ],
        )
        .await
        .map(drop)
    }
}

struct Notifications;

impl Projection for Notifications {
    const REPLAY: Replay = REPLAY;
    // context.json: discovery-product-alert-notification-projection resets by replay alone.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let planned = match plan(row) {
            Ok(Some(planned)) => planned,
            Ok(None) => return Ok(()),
            // A fact the incumbent may apply: stall the group.
            Err(_) => return Err(Error::State),
        };
        // The incumbent binds the stream version to integer columns.
        let version = i32::try_from(row.version).map_err(|_| Error::State)?;
        let at = row.recorded_at.as_str();
        let tx = Tx { handler };
        use Type as T;
        let (activity, creates, change) = match planned {
            Plan::Suppress { account, away } => {
                tx.rows(
                    SUPPRESS,
                    &[T::TEXT, T::INT4, T::BOOL],
                    &[optional(account), Bind::Int(version), Bind::Bool(away)],
                )
                .await?;
                return Ok(());
            }
            Plan::Lifecycle { offer, status } => {
                tx.rows(
                    LIFECYCLE,
                    &[T::TEXT, T::TEXT, T::INT4, T::TIMESTAMPTZ],
                    &[
                        Bind::Text(&offer),
                        Bind::Text(status),
                        Bind::Int(version),
                        Bind::Parsed(at),
                    ],
                )
                .await?;
                return Ok(());
            }
            Plan::Market {
                activity,
                creates,
                change,
            } => (activity, creates, change),
        };
        let previous = tx.load(&activity).await?;
        if !creates && previous.is_none() {
            return Ok(());
        }
        let change = change.map_err(|_| Error::State)?;
        let id = activity.as_str();
        match &change {
            Change::ListingCreated(insert) => {
                tx.insert(INSERT_LISTING, id, insert, version, at).await?
            }
            Change::OfferSubmitted(insert) => {
                tx.insert(INSERT_OFFER, id, insert, version, at).await?
            }
            Change::ListingPrice { price, currency } => {
                let previous = previous.as_ref().ok_or(Error::State)?;
                let price = (*price).unwrap_or(previous.price.as_str());
                tx.rows(
                    PRICE,
                    &[T::TEXT, T::NUMERIC, T::TEXT, T::INT4, T::TIMESTAMPTZ],
                    &[
                        Bind::Text(id),
                        Bind::Parsed(price),
                        optional(*currency),
                        Bind::Int(version),
                        Bind::Parsed(at),
                    ],
                )
                .await
                .map(drop)?
            }
            Change::OfferPrice { price, currency } => tx
                .rows(
                    PRICE,
                    &[T::TEXT, T::NUMERIC, T::TEXT, T::INT4, T::TIMESTAMPTZ],
                    &[
                        Bind::Text(id),
                        Bind::Parsed(price),
                        Bind::Text(currency),
                        Bind::Int(version),
                        Bind::Parsed(at),
                    ],
                )
                .await
                .map(drop)?,
            Change::ListingQuantity(quantity) => {
                let previous = previous.as_ref().ok_or(Error::State)?;
                tx.rows(
                    QUANTITY,
                    &[T::TEXT, T::INT4, T::TIMESTAMPTZ],
                    &[
                        Bind::Text(id),
                        Bind::Int(quantity.unwrap_or(previous.quantity)),
                        Bind::Parsed(at),
                    ],
                )
                .await
                .map(drop)?
            }
            Change::ListingStatus(sql) => tx
                .rows(
                    *sql,
                    &[T::TEXT, T::TIMESTAMPTZ],
                    &[Bind::Text(id), Bind::Parsed(at)],
                )
                .await
                .map(drop)?,
            Change::OfferAccepted => tx
                .rows(
                    ACCEPT,
                    &[T::TEXT, T::TIMESTAMPTZ],
                    &[Bind::Text(id), Bind::Parsed(at)],
                )
                .await
                .map(drop)?,
        }
        let Some(next) = tx.load(&activity).await? else {
            return Ok(());
        };
        let position = row.position.to_string();
        // `event.trace.traceId ?? event.id`
        let correlation = row.trace_id.as_deref().unwrap_or(&row.id);
        for alert in tx.candidates(&next, at).await? {
            if !should_notify(&alert, previous.as_ref(), &next) {
                continue;
            }
            let inserted = tx
                .rows(
                    MATCH,
                    &[T::TEXT, T::TEXT, T::TEXT, T::TEXT, T::TIMESTAMPTZ],
                    &[
                        Bind::Text(&alert.alert_id),
                        Bind::Text(&next.activity_id),
                        Bind::Text(next.side.as_str()),
                        Bind::Text(&position),
                        Bind::Parsed(at),
                    ],
                )
                .await?;
            if inserted.is_empty() {
                continue;
            }
            let message = match message(&alert, &next, correlation) {
                Ok(message) => message,
                // The incumbent's link builder throws a plain error: quarantine.
                Err(Refusal::Link) => return Err(Error::Handler),
                Err(_) => return Err(Error::State),
            };
            // The outbox stamps its rows with the worker's clock, not the fact's.
            let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
            tx.rows(
                ENQUEUE,
                &[
                    T::TEXT,
                    T::TEXT,
                    T::TEXT,
                    T::TEXT,
                    T::TEXT,
                    T::TEXT,
                    T::TEXT,
                    T::TEXT,
                    T::TEXT,
                    T::INT8,
                    T::TIMESTAMPTZ,
                    T::TEXT,
                    T::INT4,
                    T::TIMESTAMPTZ,
                    T::TIMESTAMPTZ,
                ],
                &[
                    Bind::Text(&message.delivery_id),
                    Bind::Text(&message.idempotency_key),
                    Bind::Text("web"),
                    Bind::Text(&message.message_type),
                    Bind::Text("commerce"),
                    Bind::Text(&message.correlation_id),
                    Bind::Text(&message.message_json),
                    Bind::Text(&message.channel_json),
                    Bind::Text(&row.id),
                    Bind::Big(row.position),
                    Bind::Parsed(&row.occurred_at),
                    Bind::Text(PROJECTION),
                    Bind::Int(MAX_ATTEMPTS),
                    Bind::Parsed(&now),
                    Bind::Parsed(&now),
                ],
            )
            .await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binds_only_the_pairings_the_incumbent_issues() {
        for (value, ty) in [
            (Bind::Null, Type::TEXT),
            (Bind::Text("a"), Type::TEXT),
            (Bind::Parsed("2026-01-01T00:00:00.000Z"), Type::TIMESTAMPTZ),
            (Bind::Parsed("12.50"), Type::NUMERIC),
            (Bind::Parsed("[]"), Type::JSONB),
            (Bind::Int(3), Type::INT4),
            (Bind::Big(3), Type::INT8),
            (Bind::Bool(true), Type::BOOL),
        ] {
            assert!(bind(&value, &ty).is_ok(), "{value:?} {ty}");
        }
        for (value, ty) in [
            (Bind::Null, Type::NUMERIC),
            (Bind::Null, Type::TIMESTAMPTZ),
            (Bind::Text("a"), Type::JSONB),
            (Bind::Parsed("a"), Type::TEXT),
            (Bind::Int(3), Type::INT8),
            (Bind::Big(3), Type::INT4),
            (Bind::Bool(true), Type::TEXT),
        ] {
            assert_eq!(
                bind(&value, &ty).err(),
                Some(Error::State),
                "{value:?} {ty}"
            );
        }
    }
}
