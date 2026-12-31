//! Whether a dispute of its payment holds an order: `read-model/payment-hold.ts`. The pages, the refusals and the
//! purchase of a label all ask here.

/// `orderPaymentHoldSql`: `open` or `lost`, or null where nothing holds the order named by the expression.
#[macro_export]
macro_rules! order_payment_hold {
    ($order:literal) => {
        concat!(
            "(
    SELECT CASE WHEN bool_or(dispute.state = 'open') THEN 'open' WHEN bool_or(dispute.state = 'lost') THEN 'lost' END
    FROM fulfillment_payment_dispute_holds AS dispute WHERE dispute.order_ids @> ARRAY[",
            $order,
            "]
  )"
        )
    };
}

/// `readOrderPaymentHold`, of the order `$1`.
pub const HOLD: &str = concat!(
    "SELECT ",
    order_payment_hold!("$1::text"),
    " AS payment_hold"
);

#[cfg(test)]
mod tests {
    #[test]
    fn the_hold_is_the_incumbent_text() {
        let incumbent =
            include_str!("../../../../read-model/payment-hold.ts").replace("\r\n", "\n");
        let (_, asked) = incumbent
            .split_once("const orderPaymentHoldSql = (orderId: string) => `")
            .unwrap();
        let (asked, rest) = asked.split_once("`;\n").unwrap();
        assert_eq!(
            asked.replace("${orderId}", "$1::text"),
            order_payment_hold!("$1::text")
        );
        assert!(rest.contains(
            "`SELECT ${orderPaymentHoldSql(\"$1::text\")} AS payment_hold`,\n    [orderId],\n"
        ));
    }
}
