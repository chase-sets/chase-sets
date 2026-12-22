//! The incumbent's statements, verbatim from `projection.ts` in its order.
pub const LOCK_ORDER_SQL: &str = r"SELECT pg_advisory_xact_lock(hashtextextended('platform-operations:seller-compliance-sales:order:' || $1::text, 0))";
pub const ORDER_FACT_SQL: &str = r"SELECT * FROM platform_operations_seller_compliance_order_facts WHERE order_id = $1 FOR UPDATE";
pub const SALE_SQL: &str = r"SELECT * FROM platform_operations_seller_compliance_sales
     WHERE payment_id = $1 AND order_id = $2
     FOR UPDATE";
pub const MEMBERSHIP_SQL: &str = r"SELECT order_id FROM platform_operations_seller_compliance_sales
     WHERE payment_id = $1 AND payment_captured_source_version IS NOT NULL
     ORDER BY order_id ASC";
pub const CAPTURED_VERSION_SQL: &str = r"SELECT MAX(payment_captured_source_version) AS source_version
     FROM platform_operations_seller_compliance_sales
     WHERE payment_id = $1";
pub const REFUND_OBSERVED_SQL: &str = r"SELECT order_id FROM platform_operations_seller_compliance_sales
     WHERE payment_id = $1 AND payment_refunded_source_version IS NOT NULL
     ORDER BY order_id ASC";
pub const INSERT_SALE_SQL: &str = r"INSERT INTO platform_operations_seller_compliance_sales (
         payment_id, order_id, seller_account_id, sale_state, occurred_at, currency_code,
         capture_payout_seller_account_id,
         capture_marketplace_sales_fee_amount, capture_seller_item_net_amount,
         capture_shipping_allowance_amount, capture_seller_shipping_payout_amount,
         capture_protection_amount, capture_protection_allowance_amount,
         capture_protection_overage_amount, capture_seller_payout_amount,
         item_gross_cents, shipping_charge_cents, sales_tax_cents, authenticity_fee_cents,
         protection_cents, protection_allowance_cents, protection_overage_cents, order_total_cents,
         marketplace_sales_fee_cents, seller_item_net_cents, shipping_allowance_cents,
         seller_shipping_payout_cents, seller_payout_cents,
         refunded_order_total_cents, order_refund_cap_cents, refund_observed_at,
         capture_atomic_anomalies, capture_anomalies, refund_anomalies, reconciliation_mismatches,
         classification_inputs, classification_inputs_version, cancelled_at,
         order_created_source_version, order_cancelled_source_version,
         payment_captured_source_version, payment_refunded_source_version,
         revision, change_sequence, recorded_at, changed_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19,
         $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31,
         $32::jsonb, $33::jsonb, $34::jsonb, $35::jsonb, $36::jsonb, $37, $38, $39, $40, $41, $42,
         1, nextval('platform_operations_seller_compliance_sales_change_seq'), $44, $43
       )";
pub const UPDATE_SALE_SQL: &str = r"UPDATE platform_operations_seller_compliance_sales SET
       seller_account_id = $3, sale_state = $4, occurred_at = $5, currency_code = $6,
       capture_payout_seller_account_id = $7,
       capture_marketplace_sales_fee_amount = $8, capture_seller_item_net_amount = $9,
       capture_shipping_allowance_amount = $10, capture_seller_shipping_payout_amount = $11,
       capture_protection_amount = $12, capture_protection_allowance_amount = $13,
       capture_protection_overage_amount = $14, capture_seller_payout_amount = $15,
       item_gross_cents = $16, shipping_charge_cents = $17, sales_tax_cents = $18,
       authenticity_fee_cents = $19, protection_cents = $20, protection_allowance_cents = $21,
       protection_overage_cents = $22, order_total_cents = $23, marketplace_sales_fee_cents = $24,
       seller_item_net_cents = $25, shipping_allowance_cents = $26,
       seller_shipping_payout_cents = $27, seller_payout_cents = $28,
       refunded_order_total_cents = $29, order_refund_cap_cents = $30, refund_observed_at = $31,
       capture_atomic_anomalies = $32::jsonb, capture_anomalies = $33::jsonb,
       refund_anomalies = $34::jsonb, reconciliation_mismatches = $35::jsonb,
       classification_inputs = $36::jsonb, classification_inputs_version = $37, cancelled_at = $38,
       order_created_source_version = $39, order_cancelled_source_version = $40,
       payment_captured_source_version = $41, payment_refunded_source_version = $42,
       revision = platform_operations_seller_compliance_sales.revision + 1,
       change_sequence = CASE
         WHEN $45 THEN nextval('platform_operations_seller_compliance_sales_change_seq')
         ELSE platform_operations_seller_compliance_sales.change_sequence
       END,
       recorded_at = COALESCE(platform_operations_seller_compliance_sales.recorded_at, $44),
       changed_at = CASE WHEN $45 THEN $43 ELSE platform_operations_seller_compliance_sales.changed_at END
     WHERE payment_id = $1 AND order_id = $2 AND revision = $46";
pub const ORDER_PAYMENTS_SQL: &str = r"SELECT payment_id FROM platform_operations_seller_compliance_sales WHERE order_id = $1 ORDER BY payment_id ASC";
pub const INSERT_ORDER_FACT_SQL: &str = r"INSERT INTO platform_operations_seller_compliance_order_facts (
         order_id, seller_account_id, item_subtotal_amount, shipping_charge_amount,
         shipping_allowance_amount, sales_tax_amount, authenticity_fee_amount, protection_amount,
         protection_allowance_amount, protection_overage_amount, order_total_amount,
         classification_inputs, classification_inputs_version,
         order_created_source_version, order_cancelled_source_version, cancelled_at, lifecycle_state,
         revision, first_observed_at, changed_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16, $17, 1, $18, $18
       )";
pub const UPDATE_ORDER_FACT_SQL: &str = r"UPDATE platform_operations_seller_compliance_order_facts SET
       seller_account_id = $2, item_subtotal_amount = $3, shipping_charge_amount = $4,
       shipping_allowance_amount = $5, sales_tax_amount = $6, authenticity_fee_amount = $7,
       protection_amount = $8, protection_allowance_amount = $9, protection_overage_amount = $10,
       order_total_amount = $11, classification_inputs = $12::jsonb, classification_inputs_version = $13,
       order_created_source_version = $14, order_cancelled_source_version = $15,
       cancelled_at = $16, lifecycle_state = $17,
       revision = platform_operations_seller_compliance_order_facts.revision + 1,
       changed_at = GREATEST(platform_operations_seller_compliance_order_facts.changed_at, $18)
     WHERE order_id = $1 AND revision = $19";
