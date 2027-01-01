//! What waits for a person in the work on Prepaid Balance, across accounts: `wallets/api/prepaid-attention.ts`,
//! `listOpenPrepaidItems` of `wallets/read-model/queries.ts`, and Payments' `wallet-funding/api/refund-attention.ts`.

use crate::objects;
use chase_sets_api_mounts::{Failed, Query, coerce::number_of, rows};
use chase_sets_event_store::{DbError, Param, Pool, Row, Session, Type, column};
use serde_json::{Value, json};

const ITEMS: &str = concat!(
    "SELECT ",
    object!(
        account_id,
        item_kind,
        item_id,
        funding_id,
        refund_id,
        amount text,
        fee_amount text,
        status,
        reason,
        opened_at time,
        closed_at time,
        updated_at time,
    ),
    " FROM settlement_wallet_prepaid_items WHERE status IN ('active', 'open', 'pending') \
    ORDER BY opened_at ASC, account_id ASC, item_kind ASC, item_id ASC LIMIT $1 OFFSET $2"
);

const TOTALS: &str = "\
SELECT \
    (SELECT COUNT(*) FROM settlement_wallet_prepaid_items WHERE status IN ('active', 'open', 'pending')), \
    (SELECT COUNT(*) FROM settlement_wallet_funding_kept_facts), \
    (SELECT COUNT(*) FROM settlement_wallet_funding_kept_facts WHERE held_reason IS NOT NULL), \
    (SELECT COUNT(*) FROM settlement_wallet_funding_kept_facts WHERE held_reason IS NULL AND attempt_count > 0), \
    (SELECT COUNT(*) FROM settlement_wallet_funding_kept_fact_actions)";

/// A fact that is held with its funding names nobody itself, so whoever last set the funding aside is told.
const HELD: &str = concat!(
    "SELECT ",
    object!(
        event_id,
        event_type,
        account_id,
        funding_id,
        held_reason,
        operator_user_id,
        operator_action_at time,
        kept_at time,
        set_aside,
    ),
    " FROM settlement_wallet_funding_kept_facts kept \
    LEFT JOIN LATERAL ( \
        SELECT CASE WHEN action.operator_user_id IS NOT NULL THEN json_build_object('by', action.operator_user_id, \
            'reason', action.reason, 'at', ",
    iso!("action.acted_at"),
    ") END AS set_aside \
        FROM settlement_wallet_funding_kept_fact_actions action \
        WHERE kept.held_reason = 'set-aside-by-operator' AND action.account_id = kept.account_id \
            AND action.funding_id = kept.funding_id AND action.action = 'set-aside' \
        ORDER BY action.action_sequence DESC LIMIT 1 \
    ) aside ON true \
    WHERE held_reason IS NOT NULL ORDER BY kept_sequence ASC LIMIT $1 OFFSET $2"
);

const FAILING: &str = concat!(
    "SELECT ",
    object!(
        event_id,
        event_type,
        account_id,
        funding_id,
        attempt_count,
        next_attempt_at time,
        last_failure_reason,
        applying_until time,
        kept_at time,
    ),
    " FROM settlement_wallet_funding_kept_facts WHERE held_reason IS NULL AND attempt_count > 0 \
    ORDER BY attempt_count DESC, kept_sequence ASC LIMIT $1 OFFSET $2"
);

const ACTIONS: &str = concat!(
    "SELECT json_build_object('action_id', action_sequence::text, 'action', action, 'event_id', event_id, \
        'event_type', event_type, 'account_id', account_id, 'funding_id', funding_id, 'fact_count', fact_count, \
        'by', operator_user_id, 'reason', reason, 'at', ",
    iso!("acted_at"),
    ") FROM settlement_wallet_funding_kept_fact_actions ORDER BY action_sequence DESC LIMIT $1 OFFSET $2"
);

/// `ITEMS` of Payments, whose database it is asked of.
macro_rules! matters {
    () => {
        "
  WITH recorded AS (
    SELECT p.funding_id, p.account_id, 'recorded' AS kind, a.value->>'reason' AS reason,
      COALESCE(a.value->'observation'->>'refundId', a.value->'reservation'->>'refundId') AS refund_id,
      a.value->'observation'->>'processorRefundReference' AS processor_refund_reference,
      a.value->'observation'->>'status' AS status,
      p.state->'refunds'->COALESCE(a.value->'observation'->>'refundId', a.value->'reservation'->>'refundId')
        ->>'status' AS operation_status,
      COALESCE(a.value->'observation'->>'at', a.value->>'at') AS at,
      (a.ordinality - 1)::int AS attention_index,
      CASE WHEN jsonb_typeof(a.value->'acknowledgement') = 'object' THEN a.value->'acknowledgement' END
        AS acknowledgement,
      NULL::jsonb AS other_refunds
    FROM payments_wallet_funding_pages p,
      jsonb_array_elements(COALESCE(p.state->'refundAttention', '[]'::jsonb)) WITH ORDINALITY AS a(value, ordinality)
  ), waiting AS (
    SELECT p.funding_id, p.account_id, 'waiting' AS kind,
      CASE WHEN jsonb_typeof(r.value->'unverifiedSuccess') = 'object'
        THEN 'refund-success-after-failure-unverified' ELSE r.value->>'exception' END AS reason,
      r.key AS refund_id,
      r.value->>'processorRefundReference' AS processor_refund_reference,
      r.value->>'status' AS status,
      r.value->>'status' AS operation_status,
      r.value->>'updatedAt' AS at,
      NULL::int AS attention_index,
      CASE WHEN jsonb_typeof(r.value->'unverifiedSuccess') IS DISTINCT FROM 'object'
          AND jsonb_typeof(r.value->'recheck') = 'object'
          AND r.value->'recheck'->>'at' >= COALESCE(r.value->'otherRefunds'->>'at', r.value->>'updatedAt')
        THEN r.value->'recheck' END AS acknowledgement,
      CASE WHEN jsonb_typeof(r.value->'otherRefunds') = 'object' THEN r.value->'otherRefunds' END AS other_refunds
    FROM payments_wallet_funding_pages p, jsonb_each(COALESCE(p.state->'refunds', '{}'::jsonb)) r
    WHERE r.value->>'exception' = 'create-rejected-unknown-live-refund'
      OR jsonb_typeof(r.value->'unverifiedSuccess') = 'object'
  ), unanswered AS (
    SELECT c.funding_id, c.account_id, 'waiting' AS kind, 'funding-returned-money-unknown' AS reason,
      NULL::text AS refund_id, NULL::text AS processor_refund_reference, NULL::text AS status,
      NULL::text AS operation_status,
      to_char(c.returned_money_unanswered_since AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS at,
      NULL::int AS attention_index, NULL::jsonb AS acknowledgement, NULL::jsonb AS other_refunds
    FROM payments_wallet_funding_creation_reservations c
    WHERE c.returned_money_unanswered_since <= now() - interval '6 hours'
  ), items AS (SELECT * FROM recorded UNION ALL SELECT * FROM waiting UNION ALL SELECT * FROM unanswered)"
    };
}
#[cfg(test)]
pub const MATTERS: &str = matters!();

const MATTER_TOTALS: &str = concat!(
    matters!(),
    " SELECT count(*) FILTER (WHERE acknowledgement IS NULL), \
        count(*) FILTER (WHERE acknowledgement IS NULL AND kind = 'recorded'), \
        count(*) FILTER (WHERE acknowledgement IS NOT NULL) \
    FROM items"
);

const MATTER_PAGE: &str = concat!(
    matters!(),
    " SELECT ",
    object!(
        funding_id,
        account_id,
        kind,
        reason,
        refund_id,
        processor_refund_reference,
        status,
        operation_status,
        at,
        attention_index,
        acknowledgement,
        other_refunds,
    ),
    " FROM items WHERE $3 OR acknowledgement IS NULL \
    ORDER BY at DESC NULLS LAST, funding_id ASC, refund_id ASC NULLS LAST, reason ASC LIMIT $1 OFFSET $2"
);

/// Which part of each list is asked for.
#[derive(Debug, Eq, PartialEq)]
pub struct Asked {
    limit: i64,
    items: i64,
    held: i64,
    failing: i64,
    actions: i64,
    with_acknowledged: bool,
}

impl Asked {
    /// What is no number asks for nothing in particular, and a fraction is cut off. None for an offset that no
    /// table reaches, which the database refuses.
    pub fn read(query: &Query) -> Option<Self> {
        let whole = |name, usual| {
            let number = query.get(name).map_or(usual, number_of).trunc();
            if number.is_nan() || number == 0.0 {
                usual
            } else {
                number
            }
        };
        let from = |name| rows::whole(whole(name, 0.0).max(0.0));
        Some(Self {
            limit: held(whole("limit", 50.0)),
            items: from("offset")?,
            held: from("held_offset")?,
            failing: from("failing_offset")?,
            actions: from("actions_offset")?,
            with_acknowledged: query.get("include_acknowledged") == Some("true"),
        })
    }

    /// The same of numbers that are whole: how many, and after how many open items, held facts, failing facts and
    /// actions.
    pub fn of(limit: Option<f64>, after: [Option<f64>; 4]) -> Option<Self> {
        let [items, held_facts, failing, actions] =
            after.map(|after| rows::whole(after.unwrap_or(0.0)));
        Some(Self {
            limit: held(limit.unwrap_or(50.0)),
            items: items?,
            held: held_facts?,
            failing: failing?,
            actions: actions?,
            with_acknowledged: false,
        })
    }
}

fn held(limit: f64) -> i64 {
    limit.clamp(1.0, 200.0) as i64
}

/// `GET /wallet/prepaid/attention`. Settlement's own items are told also when Payments' cannot be read.
pub async fn read(
    settlement: &Pool,
    payments: &Pool,
    is_enabled: bool,
    asked: &Asked,
) -> Result<Value, Failed> {
    let mut told = own(&mut settlement.session().await?, is_enabled, asked).await?;
    let (status, refunds) = match of_payments(payments, asked).await {
        Ok(refunds) => ("ok", refunds),
        Err(Failed(why)) => {
            tracing::error!(%why, "Refunds of added funds that wait for a person not read.");
            ("unavailable", Value::Null)
        }
    };
    told["wallet_funding_refund_attention_status"] = status.into();
    told["wallet_funding_refund_attention"] = refunds;
    Ok(told)
}

/// `readPrepaidAttention`: what Settlement knows of it.
pub async fn own(db: &mut Session, is_enabled: bool, asked: &Asked) -> Result<Value, Failed> {
    let items = page(db, ITEMS, asked.limit, asked.items).await?;
    let count = items.len();
    let [open, kept, held, failing, actions] = counted(&db.query(TOTALS, &[]).await?)?;
    Ok(json!({
        "prepaid_balance_enabled": is_enabled,
        "kept_funding_fact_count": kept,
        "held_funding_fact_count": held,
        "held_funding_facts": page(db, HELD, asked.limit, asked.held).await?,
        "failing_funding_fact_count": failing,
        "failing_funding_facts": page(db, FAILING, asked.limit, asked.failing).await?,
        "kept_funding_fact_action_count": actions,
        "kept_funding_fact_actions": page(db, ACTIONS, asked.limit, asked.actions).await?,
        "items": items,
        "total": open,
        "count": count,
    }))
}

async fn page(db: &mut Session, sql: &str, limit: i64, offset: i64) -> Result<Vec<Value>, DbError> {
    let params: [Param<'_>; 2] = [(&limit, Type::INT8), (&offset, Type::INT8)];
    objects(&db.query(sql, &params).await?)
}

/// The numbers in the only row there is.
fn counted<const N: usize>(rows: &[Row]) -> Result<[i64; N], DbError> {
    let row = rows.first().ok_or(DbError::Column)?;
    let mut counts = [0; N];
    for (index, count) in counts.iter_mut().enumerate() {
        *count = column(row, index)?;
    }
    Ok(counts)
}

/// `listWalletFundingRefundAttention`
async fn of_payments(payments: &Pool, asked: &Asked) -> Result<Value, Failed> {
    let mut db = payments.session().await?;
    let [total, recorded, acknowledged] = counted(&db.query(MATTER_TOTALS, &[]).await?)?;
    let params: [Param<'_>; 3] = [
        (&asked.limit, Type::INT8),
        (&asked.items, Type::INT8),
        (&asked.with_acknowledged, Type::BOOL),
    ];
    let matters = objects(&db.query(MATTER_PAGE, &params).await?)?;
    let items: Option<Vec<Value>> = matters.iter().map(matter).collect();
    let items = items.ok_or_else(rows::unread)?;
    Ok(json!({
        "total": total,
        "recorded_count": recorded,
        "acknowledged_count": acknowledged,
        "count": items.len(),
        "items": items,
    }))
}

/// A text, or null for anything else.
fn text(value: &Value) -> Value {
    if value.is_string() {
        value.clone()
    } else {
        Value::Null
    }
}

/// One matter as the route tells it. None where JavaScript fails to look at it.
fn matter(row: &Value) -> Option<Value> {
    let others = &row["other_refunds"];
    let foreign = match others["foreignRefunds"].as_array() {
        None => Value::Null,
        Some(refunds) => refunds.iter().map(foreign).collect::<Option<_>>()?,
    };
    Some(json!({
        "kind": row["kind"],
        "funding_id": row["funding_id"],
        "account_id": row["account_id"],
        "refund_id": row["refund_id"],
        "reason": row["reason"],
        "processor_refund_reference": row["processor_refund_reference"],
        "status": row["status"],
        "operation_status": row["operation_status"],
        "at": row["at"],
        "attention_index": row["attention_index"],
        "acknowledgement": acknowledgement(&row["acknowledgement"]),
        "foreign_refunds": foreign,
        "live_refund_total": text(&others["liveRefundTotal"]),
    }))
}

fn acknowledgement(stored: &Value) -> Value {
    let [by, reason, at] = ["by", "reason", "at"].map(|name| text(&stored[name]));
    if by.is_null() || reason.is_null() || at.is_null() {
        return Value::Null;
    }
    json!({ "by": by, "reason": reason, "at": at })
}

/// A refund of the payment that its funding did not make.
fn foreign(refund: &Value) -> Option<Value> {
    if refund.is_null() {
        return None;
    }
    let told = |name: &str, otherwise: &str| match text(&refund[name]) {
        Value::Null => otherwise.into(),
        text => text,
    };
    Some(json!({
        "processor_refund_reference": told("processorRefundReference", ""),
        "amount": text(&refund["amount"]),
        "currency_code": text(&refund["currencyCode"]),
        "status": told("status", "unknown"),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_is_read_as_javascript_reads_it() {
        let read = |text: &str| Asked::read(&Query::parse(Some(text)));
        let limit = |text: &str| read(&format!("limit={text}")).unwrap().limit;
        for (text, right) in [
            ("", 50),
            ("0", 50),
            ("ten", 50),
            ("0.9", 50),
            ("-1", 1),
            ("1.9", 1),
            ("0x10", 16),
            ("201", 200),
            ("Infinity", 200),
            ("-Infinity", 1),
        ] {
            assert_eq!(limit(text), right, "{text}");
        }
        let query =
            "offset=1&held_offset=2.9&failing_offset=-3&actions_offset=x&include_acknowledged=TRUE";
        let right = Asked {
            limit: 50,
            items: 1,
            held: 2,
            failing: 0,
            actions: 0,
            with_acknowledged: false,
        };
        assert_eq!(read(query), Some(right));
        for name in ["offset", "held_offset", "failing_offset", "actions_offset"] {
            for past in ["Infinity", "9223372036854775808", "1e30"] {
                assert_eq!(read(&format!("{name}={past}")), None, "{name} {past}");
            }
        }
        assert!(read("include_acknowledged=true").unwrap().with_acknowledged);
    }

    #[test]
    fn what_is_stored_otherwise_is_told_as_nothing() {
        let row = json!({
            "acknowledgement": { "by": "usr_1", "reason": 5, "at": "2026-12-01T00:00:00.000Z" },
            "other_refunds": { "foreignRefunds": [{ "amount": 5, "status": null }, 7], "liveRefundTotal": 5 },
        });
        let told = matter(&row).unwrap();
        assert_eq!(told["acknowledgement"], Value::Null);
        assert_eq!(told["live_refund_total"], Value::Null);
        let nobody = json!({
            "processor_refund_reference": "",
            "amount": null,
            "currency_code": null,
            "status": "unknown",
        });
        assert_eq!(told["foreign_refunds"], json!([nobody, nobody]));
        let row = json!({ "other_refunds": { "foreignRefunds": [null] } });
        assert_eq!(matter(&row), None);
        assert_eq!(matter(&json!({})).unwrap()["foreign_refunds"], Value::Null);
    }
}
