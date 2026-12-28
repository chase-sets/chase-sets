//! What a return label costs the buyer, kept as it is reported. No label decides a refund.
use super::{Error, Group, delivery, first, run, stopped, with};
use crate::{
    Data, LABEL_READY, LABEL_REQUESTED, LABEL_VOIDED, Statement, Stop, data, money, optional, text,
};
use chase_sets_projection_runner::{Fact, js, postgres::Handler};
use serde_json::Value;

const REQUESTED: &str = "INSERT INTO payments_return_label_sources (
       return_shipment_id, support_request_id, cost_payer, updated_at
     ) VALUES ($1, $2, $3, $4)
     ON CONFLICT (return_shipment_id) DO NOTHING";
const READY: &str = "WITH source AS (
       UPDATE payments_return_label_sources
       SET postage_amount = $2::numeric,
           currency_code = $3,
           label_status = 'ready',
           updated_at = $4
       WHERE return_shipment_id = $1
       RETURNING support_request_id, cost_payer
     )
     UPDATE payments_support_refund_effects effect
     SET return_shipping_deduction_amount = $2::numeric,
         updated_at = $4
     WHERE effect.support_request_id = (SELECT support_request_id FROM source)
       AND (SELECT cost_payer FROM source) = 'buyer'
       AND effect.status IN ('awaiting-return', 'return-received', 'return-condition-disputed')";
const VOIDED: &str = "WITH source AS (
       UPDATE payments_return_label_sources
       SET postage_amount = 0,
           label_status = 'voided',
           updated_at = $2
       WHERE return_shipment_id = $1
       RETURNING support_request_id, cost_payer
     )
     UPDATE payments_support_refund_effects effect
     SET return_shipping_deduction_amount = 0,
         updated_at = $2
     WHERE effect.support_request_id = (SELECT support_request_id FROM source)
       AND (SELECT cost_payer FROM source) = 'buyer'
       AND effect.status IN ('awaiting-return', 'return-received', 'return-condition-disputed')";
const REQUEST_OF: &str = "SELECT support_request_id
     FROM payments_return_label_sources
     WHERE return_shipment_id = $1";

pub async fn apply(handler: &Handler<'_>, fact: &Fact) -> Result<(), Error> {
    let Some(planned) = plan(fact).map_err(stopped)? else {
        return Ok(());
    };
    if let Some(shipment) = planned.values[0]
        .as_deref()
        .filter(|_| planned.sql != REQUESTED)
    {
        turn(handler, shipment).await?;
    }
    run(handler, &planned).await.map(drop)
}

/// `takeReturnLabelTurn`: a decision copies the postage of a label that is ready, so it and
/// the label's report take turns.
async fn turn(handler: &Handler<'_>, shipment: &str) -> Result<(), Error> {
    let source = first(handler, &with(REQUEST_OF, [shipment])).await?;
    let request = source.as_ref().map(|row| text(row, "support_request_id"));
    match request.transpose().map_err(stopped)? {
        Some(request) if !request.is_empty() => {
            delivery::in_turn(handler, Group::Support, request).await
        }
        _ => Ok(()),
    }
}

fn plan(fact: &Fact) -> Result<Option<Statement>, Stop> {
    let data = data(fact)?;
    let own = |field| text(data, field);
    let shipment = own("returnShipmentId")?;
    Ok(match &*fact.kind {
        LABEL_REQUESTED => {
            let request = own("supportRequestId")?;
            let values = [shipment, request, own("costPayer")?, own("requestedAt")?];
            Some(with(REQUESTED, values))
        }
        LABEL_READY => Some(Statement {
            sql: READY,
            values: vec![
                Some(shipment.to_owned()),
                Some(money(postage(data)?)?),
                optional(data, "postageCurrency")?.map(str::to_owned),
                Some(own("readyAt")?.to_owned()),
            ],
        }),
        LABEL_VOIDED => {
            let refunded = js::trim(own("refundStatus")?).to_lowercase() == "refunded";
            let at = own("voidedAt")?;
            refunded.then(|| with(VOIDED, [shipment, at]))
        }
        _ => return Err(Stop::Data),
    })
}

fn postage(data: &Data) -> Result<i64, Stop> {
    match data.get("postageAmountCents") {
        None | Some(Value::Null) => Ok(0),
        Some(cents) => cents.as_i64().filter(|cents| *cents >= 0).ok_or(Stop::Data),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::fact;
    use serde_json::json;

    #[test]
    fn the_statements_are_the_incumbent_s() {
        let source = include_str!("../../../support/support-refund-effect-projection.ts");
        let source = crate::tests::flat(source);
        for sql in [REQUESTED, READY, VOIDED, REQUEST_OF] {
            assert!(source.contains(&crate::tests::flat(sql)), "{sql}");
        }
    }

    #[test]
    fn a_label_says_what_it_costs_and_a_void_counts_once_it_is_refunded() {
        let ready = json!({
            "returnShipmentId": "rsh_1", "postageAmountCents": 512,
            "postageCurrency": "usd", "readyAt": "2026-01-01T00:00:00.000Z",
        });
        let planned = plan(&fact(LABEL_READY, ready)).unwrap().unwrap();
        assert_eq!(planned.values[1].as_deref(), Some("5.12"));
        let free = json!({
            "returnShipmentId": "rsh_1", "postageAmountCents": null,
            "postageCurrency": null, "readyAt": "2026-01-01T00:00:00.000Z",
        });
        let planned = plan(&fact(LABEL_READY, free)).unwrap().unwrap();
        assert_eq!(planned.values[1].as_deref(), Some("0.00"));
        assert_eq!(planned.values[2], None);
        for (status, counts) in [
            ("refunded", true),
            (" Refunded ", true),
            ("submitted", false),
        ] {
            let voided = json!({
                "returnShipmentId": "rsh_1", "refundStatus": status,
                "voidedAt": "2026-01-01T00:00:00.000Z",
            });
            let planned = plan(&fact(LABEL_VOIDED, voided)).unwrap();
            assert_eq!(planned.is_some(), counts, "{status}");
        }
    }
}
