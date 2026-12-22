use crate::facts::{
    self, Capture, MEMBERSHIP_INVALID, Order, PAYOUT_FIELDS, Refund, Sale, capture_anomalies,
    distinct_order_ids, filled, whole_order_ids,
};
use crate::sql::{
    CAPTURED_VERSION_SQL, INSERT_ORDER_FACT_SQL, INSERT_SALE_SQL, LOCK_ORDER_SQL, MEMBERSHIP_SQL,
    ORDER_FACT_SQL, ORDER_PAYMENTS_SQL, REFUND_OBSERVED_SQL, SALE_SQL, UPDATE_ORDER_FACT_SQL,
    UPDATE_SALE_SQL,
};
use crate::{
    ORDER_CANCELLED, ORDER_CREATED, ORDERS, ORDERS_ORDER, PAYMENT_CAPTURED, PAYMENT_REFUNDED,
    PAYMENTS, PAYMENTS_ORDER, Stop,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, GroupApplied, GroupRecovered,
    GroupRecovery, MemberPass, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay, js,
    postgres::{self, Handler, Projection, row::node_row},
    recovery::Reset,
};
use serde_json::{Map, Value};
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

/// The group's source endpoints, one per member in its order.
pub struct Sources<'a> {
    pub ordering: Endpoint<'a>,
    pub payments: Endpoint<'a>,
}

impl<'a> Sources<'a> {
    fn members(self) -> [Endpoint<'a>; 2] {
        [self.ordering, self.payments]
    }
}

/// Ordering, then Payments under the group lease, each from its own source
/// endpoint. None means contention. The result is returned only once the
/// drain and the lease release are confirmed.
pub async fn run_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        (Orders, Payments),
        &sources.members(),
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's replay-only reset and replay over its two
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        (Orders, Payments),
        &sources.members(),
        target,
        control,
        owner,
        request,
    )
    .await
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint` (see the shared runner's `retry_group_fenced`).
pub async fn retry_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_group_fenced(
        (Orders, Payments),
        &sources.members(),
        target,
        control,
        owner,
        checkpoint,
        stream,
    )
    .await
}

/// A value bound as node-postgres binds it: in text format, with null and
/// undefined as SQL NULL, for the types the server infers for the statement's
/// placeholders.
struct TextBind<'a>(Option<&'a str>);

impl std::fmt::Debug for TextBind<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TextBind")
    }
}
impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(
            *ty,
            Type::TEXT | Type::BOOL | Type::INT4 | Type::INT8 | Type::TIMESTAMPTZ | Type::JSONB
        )
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(
        &self,
        _: &Type,
        out: &mut BytesMut,
    ) -> Result<IsNull, Box<dyn std::error::Error + Sync + Send>> {
        Ok(match self.0 {
            None => IsNull::Yes,
            Some(s) => {
                out.extend_from_slice(s.as_bytes());
                IsNull::No
            }
        })
    }
    to_sql_checked!();
}

/// The placeholder types PostgreSQL infers for a statement, as runs of one
/// type in placeholder order.
type Runs = &'static [(Type, usize)];

const ORDER_RUNS: Runs = &[
    (Type::TEXT, 11),
    (Type::JSONB, 1),
    (Type::INT4, 1),
    (Type::INT8, 2),
    (Type::TIMESTAMPTZ, 1),
    (Type::TEXT, 1),
    (Type::TIMESTAMPTZ, 1),
];
const SALE_RUNS: Runs = &[
    (Type::TEXT, 4),
    (Type::TIMESTAMPTZ, 1),
    (Type::TEXT, 10),
    (Type::INT8, 15),
    (Type::TIMESTAMPTZ, 1),
    (Type::JSONB, 5),
    (Type::INT4, 1),
    (Type::TIMESTAMPTZ, 1),
    (Type::INT8, 4),
    (Type::TIMESTAMPTZ, 2),
];

/// Each statement, its placeholders and the ones its update adds.
const STATEMENTS: [(&str, Runs, Runs); 11] = [
    (LOCK_ORDER_SQL, &[(Type::TEXT, 1)], &[]),
    (ORDER_FACT_SQL, &[(Type::TEXT, 1)], &[]),
    (SALE_SQL, &[(Type::TEXT, 2)], &[]),
    (MEMBERSHIP_SQL, &[(Type::TEXT, 1)], &[]),
    (CAPTURED_VERSION_SQL, &[(Type::TEXT, 1)], &[]),
    (REFUND_OBSERVED_SQL, &[(Type::TEXT, 1)], &[]),
    (INSERT_SALE_SQL, SALE_RUNS, &[]),
    (
        UPDATE_SALE_SQL,
        SALE_RUNS,
        &[(Type::BOOL, 1), (Type::INT8, 1)],
    ),
    (ORDER_PAYMENTS_SQL, &[(Type::TEXT, 1)], &[]),
    (INSERT_ORDER_FACT_SQL, ORDER_RUNS, &[]),
    (UPDATE_ORDER_FACT_SQL, ORDER_RUNS, &[(Type::INT8, 1)]),
];

fn placeholders(sql: &str) -> Option<Vec<Type>> {
    let (_, shared, added) = STATEMENTS.iter().find(|(known, ..)| *known == sql)?;
    Some(
        shared
            .iter()
            .chain(added.iter())
            .flat_map(|(ty, count)| std::iter::repeat_n(ty.clone(), *count))
            .collect(),
    )
}

type Columns = Map<String, Value>;

/// Prepares one of this port's statements with the types it was written for,
/// and binds the values as text.
macro_rules! bound {
    ($handler:expr, $sql:expr, $values:expr, |$stmt:ident, $params:ident| $run:expr) => {{
        let $stmt = $handler.prepare($sql).await?;
        let types = placeholders($sql).ok_or(Error::State)?;
        if $values.len() != types.len() || $stmt.params() != types {
            return Err(Error::State);
        }
        let binds: Vec<TextBind<'_>> = $values.iter().map(|v| TextBind(v.as_deref())).collect();
        let $params: Vec<&(dyn ToSql + Sync)> =
            binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
        $run
    }};
}

/// The rows as node-postgres hands them to the incumbent.
async fn read(
    handler: &Handler<'_>,
    sql: &'static str,
    keys: &[&str],
) -> Result<Vec<Columns>, Error> {
    let values: Vec<Option<String>> = keys.iter().map(|key| Some((*key).to_owned())).collect();
    bound!(handler, sql, values, |stmt, params| handler
        .query(&stmt, &params)
        .await?
        .iter()
        .map(node_row)
        .collect())
}

async fn write(
    handler: &Handler<'_>,
    sql: &'static str,
    values: Vec<Option<String>>,
) -> Result<u64, Error> {
    bound!(handler, sql, values, |stmt, params| handler
        .execute(&stmt, &params)
        .await)
}

/// A throw in the incumbent handler quarantines the stream on both sides. A
/// row the incumbent's page read refuses itself, or a value this port does
/// not evaluate, stalls the member.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::Coercion(_) => Error::State,
    }
}

fn column<'a>(row: &'a Columns, name: &str) -> Result<&'a Value, Error> {
    row.get(name).ok_or(Error::State)
}

fn text(row: &Columns, name: &str) -> Result<Option<String>, Error> {
    match column(row, name)? {
        Value::Null => Ok(None),
        Value::String(text) => Ok(Some(text.clone())),
        _ => Err(Error::State),
    }
}

/// An int8, which node-postgres hands over as text.
fn whole(row: &Columns, name: &str) -> Result<Option<i64>, Error> {
    text(row, name)?
        .map(|text| text.parse().map_err(|_| Error::State))
        .transpose()
}

fn small(row: &Columns, name: &str) -> Result<i32, Error> {
    column(row, name)?
        .as_i64()
        .and_then(|value| value.try_into().ok())
        .ok_or(Error::State)
}

/// `asStringArray`.
fn strings(row: &Columns, name: &str) -> Result<Vec<String>, Error> {
    Ok(column(row, name)?
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| item.as_str().map(str::to_owned))
        .collect())
}

fn each<const N: usize, T>(
    names: [&str; N],
    read: impl Fn(&str) -> Result<T, Error>,
) -> Result<[T; N], Error> {
    let mut out = Vec::with_capacity(N);
    for name in names {
        out.push(read(name)?);
    }
    out.try_into().map_err(|_| Error::State)
}

const ORDER_MONEY_COLUMNS: [&str; 9] = [
    "item_subtotal_amount",
    "shipping_charge_amount",
    "shipping_allowance_amount",
    "sales_tax_amount",
    "authenticity_fee_amount",
    "protection_amount",
    "protection_allowance_amount",
    "protection_overage_amount",
    "order_total_amount",
];
/// `PAYOUT_FIELDS`' columns.
const PAYOUT_COLUMNS: [&str; PAYOUT_FIELDS.len()] = [
    "capture_marketplace_sales_fee_amount",
    "capture_seller_item_net_amount",
    "capture_shipping_allowance_amount",
    "capture_seller_shipping_payout_amount",
    "capture_protection_amount",
    "capture_protection_allowance_amount",
    "capture_protection_overage_amount",
    "capture_seller_payout_amount",
];
/// `storedMoneyTuple`'s columns.
const CENTS_COLUMNS: [&str; 13] = [
    "item_gross_cents",
    "shipping_charge_cents",
    "sales_tax_cents",
    "authenticity_fee_cents",
    "protection_cents",
    "protection_allowance_cents",
    "protection_overage_cents",
    "order_total_cents",
    "marketplace_sales_fee_cents",
    "seller_item_net_cents",
    "shipping_allowance_cents",
    "seller_shipping_payout_cents",
    "seller_payout_cents",
];

/// A stored row with the revision its update compares and its last change.
struct Stored<T> {
    fact: T,
    revision: String,
    changed_at: String,
}

fn stored<T>(row: &Columns, fact: T) -> Result<Stored<T>, Error> {
    Ok(Stored {
        fact,
        revision: text(row, "revision")?.ok_or(Error::State)?,
        changed_at: text(row, "changed_at")?.ok_or(Error::State)?,
    })
}

fn order_row(row: &Columns) -> Result<Stored<Order>, Error> {
    let order = Order {
        seller: text(row, "seller_account_id")?,
        money: each(ORDER_MONEY_COLUMNS, |name| text(row, name))?,
        inputs: column(row, "classification_inputs")?.clone(),
        inputs_version: small(row, "classification_inputs_version")?,
        created: whole(row, "order_created_source_version")?,
        cancelled: whole(row, "order_cancelled_source_version")?,
        cancelled_at: text(row, "cancelled_at")?,
    };
    stored(row, order)
}

fn sale_row(row: &Columns) -> Result<Stored<Sale>, Error> {
    let sale = Sale {
        seller: text(row, "seller_account_id")?,
        state: text(row, "sale_state")?.ok_or(Error::State)?,
        occurred_at: text(row, "occurred_at")?,
        currency: text(row, "currency_code")?,
        payout_seller: text(row, "capture_payout_seller_account_id")?,
        payout: each(PAYOUT_COLUMNS, |name| column(row, name).cloned())?,
        money: each(CENTS_COLUMNS, |name| whole(row, name))?,
        refunded: whole(row, "refunded_order_total_cents")?,
        cap: whole(row, "order_refund_cap_cents")?,
        refund_observed_at: text(row, "refund_observed_at")?,
        atomic: strings(row, "capture_atomic_anomalies")?,
        anomalies: strings(row, "capture_anomalies")?,
        refund_anomalies: strings(row, "refund_anomalies")?,
        mismatches: strings(row, "reconciliation_mismatches")?,
        inputs: column(row, "classification_inputs")?.clone(),
        inputs_version: small(row, "classification_inputs_version")?,
        cancelled_at: text(row, "cancelled_at")?,
        created: whole(row, "order_created_source_version")?,
        cancelled: whole(row, "order_cancelled_source_version")?,
        captured: whole(row, "payment_captured_source_version")?,
        refund_version: whole(row, "payment_refunded_source_version")?,
    };
    stored(row, sale)
}

/// `isStaleGroupVersion`.
fn stale(stored: Option<i64>, observed: i64) -> bool {
    stored.is_some_and(|stored| stored >= observed)
}

/// `latestObservationInstant` over instants in `toISOString` form.
fn latest<'a>(instants: impl IntoIterator<Item = Option<&'a str>>) -> Result<String, Error> {
    let mut last = "";
    for at in instants.into_iter().flatten() {
        if at.len() != 24 || !at.ends_with('Z') {
            return Err(Error::State);
        }
        last = last.max(at);
    }
    Ok(last.to_owned())
}

async fn lock_order(handler: &Handler<'_>, order: &str) -> Result<(), Error> {
    let values = [Some(order.to_owned())];
    bound!(handler, LOCK_ORDER_SQL, values, |stmt, params| handler
        .query(&stmt, &params)
        .await
        .map(|_| ()))
}

async fn order_fact(handler: &Handler<'_>, order: &str) -> Result<Option<Stored<Order>>, Error> {
    let rows = read(handler, ORDER_FACT_SQL, &[order]).await?;
    rows.first().map(order_row).transpose()
}

async fn sale(
    handler: &Handler<'_>,
    payment: &str,
    order: &str,
) -> Result<Option<Stored<Sale>>, Error> {
    let rows = read(handler, SALE_SQL, &[payment, order]).await?;
    rows.first().map(sale_row).transpose()
}

/// One text column of every row.
async fn ids(
    handler: &Handler<'_>,
    sql: &'static str,
    key: &str,
    name: &str,
) -> Result<Vec<String>, Error> {
    let rows = read(handler, sql, &[key]).await?;
    rows.iter()
        .map(|row| text(row, name)?.ok_or(Error::State))
        .collect()
}

/// `writeSaleRow`, for the sale the order's locked row and the retained
/// capture and refund make.
async fn write_sale(
    handler: &Handler<'_>,
    (payment, order_id): (&str, &str),
    order: Option<&Stored<Order>>,
    existing: Option<&Stored<Sale>>,
    (capture, refund): (Capture, Refund),
    recorded_at: &str,
) -> Result<(), Error> {
    let next = Sale::of(order.map(|order| &order.fact), capture, refund);
    let observed = latest([
        Some(recorded_at),
        existing.map(|row| row.changed_at.as_str()),
        order.map(|row| row.changed_at.as_str()),
    ])?;
    let facts = next.binds().map_err(stopped)?;
    let mut values = vec![Some(payment.to_owned()), Some(order_id.to_owned())];
    values.extend(facts.iter().cloned());
    values.push(Some(observed.clone()));
    values.push(next.completed().then_some(observed));
    let Some(existing) = existing else {
        write(handler, INSERT_SALE_SQL, values).await?;
        return Ok(());
    };
    let material = facts != existing.fact.binds().map_err(stopped)?;
    values.push(Some(material.to_string()));
    values.push(Some(existing.revision.clone()));
    compared(write(handler, UPDATE_SALE_SQL, values).await?)
}

/// The incumbent throws when another writer moved the row's revision.
fn compared(rows: u64) -> Result<(), Error> {
    if rows == 0 {
        return Err(Error::Handler);
    }
    Ok(())
}

/// An order's created or cancelled event: its fact row, then every sale of it.
async fn apply_order(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    let created = match row.kind.as_str() {
        ORDER_CREATED => true,
        ORDER_CANCELLED => false,
        _ => return Ok(()),
    };
    let data = row.payload.as_object().ok_or(Error::State)?;
    let order = filled(data.get("orderId")).ok_or(Error::Handler)?;
    lock_order(handler, order).await?;
    let existing = order_fact(handler, order).await?;
    let fact = existing.as_ref().map(|row| &row.fact);
    let seen = fact.and_then(|fact| {
        if created {
            fact.created
        } else {
            fact.cancelled
        }
    });
    if stale(seen, row.version) {
        return Ok(());
    }
    let next = if created {
        facts::order_created(data, fact, row.version).map_err(stopped)?
    } else {
        facts::order_cancelled(data, fact.cloned(), &row.occurred_at, row.version)
    };
    let mut values = vec![Some(order.to_owned())];
    values.extend(next.binds());
    values.push(Some(row.recorded_at.clone()));
    match &existing {
        None => {
            write(handler, INSERT_ORDER_FACT_SQL, values).await?;
        }
        Some(existing) => {
            values.push(Some(existing.revision.clone()));
            compared(write(handler, UPDATE_ORDER_FACT_SQL, values).await?)?;
        }
    }
    let fact = order_fact(handler, order).await?;
    for payment in ids(handler, ORDER_PAYMENTS_SQL, order, "payment_id").await? {
        let Some(existing) = sale(handler, &payment, order).await? else {
            continue;
        };
        let retained = (existing.fact.capture(), existing.fact.refund());
        write_sale(
            handler,
            (&payment, order),
            fact.as_ref(),
            Some(&existing),
            retained,
            &row.recorded_at,
        )
        .await?;
    }
    Ok(())
}

async fn apply_payment(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    match row.kind.as_str() {
        PAYMENT_CAPTURED => captured(handler, row).await,
        PAYMENT_REFUNDED => refunded(handler, row).await,
        _ => Ok(()),
    }
}

async fn captured(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    let data = row.payload.as_object().ok_or(Error::State)?;
    let payment = filled(data.get("paymentId")).ok_or(Error::Handler)?;
    let retained = read(handler, CAPTURED_VERSION_SQL, &[payment]).await?;
    let retained = retained
        .first()
        .map(|row| whole(row, "source_version"))
        .transpose()?
        .flatten();
    if stale(retained, row.version) {
        return Ok(());
    }
    let atomic = capture_anomalies(data);
    let members = distinct_order_ids(data.get("orderIds"));
    let mut orders = members.clone();
    if whole_order_ids(data.get("orderIds")) {
        for order in ids(handler, REFUND_OBSERVED_SQL, payment, "order_id").await? {
            if !orders.contains(&order) {
                orders.push(order);
            }
        }
    }
    js::sort(&mut orders);
    for order in &orders {
        lock_order(handler, order).await?;
        let fact = order_fact(handler, order).await?;
        let existing = sale(handler, payment, order).await?;
        let held = existing.as_ref().map(|row| &row.fact);
        let facts = if members.contains(order) {
            if stale(held.and_then(|sale| sale.captured), row.version) {
                continue;
            }
            (
                facts::capture(data, order, &atomic, &row.occurred_at, row.version),
                held.map(Sale::refund).unwrap_or_default(),
            )
        } else {
            // A refunded order the payment's capture does not name.
            match held {
                Some(sale)
                    if sale.refund_version.is_some()
                        && !sale
                            .refund_anomalies
                            .iter()
                            .any(|a| a == MEMBERSHIP_INVALID) =>
                {
                    (sale.capture(), sale.refund().outside_membership())
                }
                _ => continue,
            }
        };
        write_sale(
            handler,
            (payment, order),
            fact.as_ref(),
            existing.as_ref(),
            facts,
            &row.recorded_at,
        )
        .await?;
    }
    Ok(())
}

async fn refunded(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    let data = row.payload.as_object().ok_or(Error::State)?;
    let payment = filled(data.get("paymentId")).ok_or(Error::Handler)?;
    let membership = ids(handler, MEMBERSHIP_SQL, payment, "order_id").await?;
    // No captured order yet: membership is not knowable, and is not judged.
    let membership = (!membership.is_empty()).then_some(membership);
    let mut orders = distinct_order_ids(data.get("orderIds"));
    js::sort(&mut orders);
    for order in &orders {
        lock_order(handler, order).await?;
        let fact = order_fact(handler, order).await?;
        let existing = sale(handler, payment, order).await?;
        let held = existing.as_ref().map(|row| &row.fact);
        if stale(held.and_then(|sale| sale.refund_version), row.version) {
            continue;
        }
        let facts = (
            held.map(Sale::capture).unwrap_or_default(),
            facts::refund(
                data,
                order,
                membership.as_deref(),
                &row.occurred_at,
                row.version,
            ),
        );
        write_sale(
            handler,
            (payment, order),
            fact.as_ref(),
            existing.as_ref(),
            facts,
            &row.recorded_at,
        )
        .await?;
    }
    Ok(())
}

macro_rules! member {
    ($name:ident, $replay:expr, $order:expr, $apply:ident) => {
        struct $name;
        impl Projection for $name {
            const REPLAY: Replay = $replay;
            const ORDER: u32 = $order;
            // context.json: the group resets by replay alone, over its two subscriptions.
            const RESET: Option<Reset> = Some(Reset::ReplayOnly);
            async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
                $apply(handler, row).await
            }
        }
    };
}
member!(Orders, ORDERS, ORDERS_ORDER, apply_order);
member!(Payments, PAYMENTS, PAYMENTS_ORDER, apply_payment);
