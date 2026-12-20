//! Generated from the incumbent's statement text; `tests.rs` pins each one.

pub const ORDER_CREATED_SQL: &str = r#"INSERT INTO marketplace_review_order_sources (
           order_id,
           buyer_account_id,
           seller_account_id,
           status,
           created_at,
           updated_at,
           cancelled_at,
           ready_for_fulfillment_at,
           buyer_email
         ) VALUES ($1, $2, $3, 'pending-reservation', $4, $4, NULL, NULL, $5)
         ON CONFLICT (order_id) DO UPDATE SET
           buyer_account_id = EXCLUDED.buyer_account_id,
           seller_account_id = EXCLUDED.seller_account_id,
           status = EXCLUDED.status,
           updated_at = EXCLUDED.updated_at,
           cancelled_at = EXCLUDED.cancelled_at,
           buyer_email = EXCLUDED.buyer_email"#;

pub const ORDER_PENDING_SQL: &str = r#"UPDATE marketplace_review_order_sources
         SET status = 'pending-payment',
             updated_at = $2
         WHERE order_id = $1"#;

pub const ORDER_CANCELLED_SQL: &str = r#"UPDATE marketplace_review_order_sources
         SET status = 'cancelled',
             cancelled_at = $2,
             updated_at = $2
         WHERE order_id = $1"#;

pub const ORDER_READY_SQL: &str = r#"UPDATE marketplace_review_order_sources
         SET status = 'ready-for-fulfillment',
             ready_for_fulfillment_at = $2,
             updated_at = $2
         WHERE order_id = $1"#;

pub const SHIPMENT_CREATED_SQL: &str = r#"INSERT INTO marketplace_review_shipment_sources (
           shipment_id,
           order_id,
           status,
           created_at,
           updated_at,
           dispatched_at,
           delivered_at,
           returned_at,
           exception_raised_at
         ) VALUES ($1, $2, 'awaiting-package', $3, $3, NULL, NULL, NULL, NULL)
         ON CONFLICT (shipment_id) DO UPDATE SET
           order_id = EXCLUDED.order_id,
           updated_at = EXCLUDED.updated_at"#;

pub const SHIPMENT_DISPATCHED_SQL: &str = r#"UPDATE marketplace_review_shipment_sources
         SET status = 'dispatched',
             dispatched_at = $2,
             updated_at = $2
         WHERE shipment_id = $1"#;

pub const SHIPMENT_DELIVERED_SQL: &str = r#"UPDATE marketplace_review_shipment_sources
         SET status = 'delivered',
             delivered_at = $2,
             updated_at = $2
         WHERE shipment_id = $1"#;

pub const SHIPMENT_RETURNED_SQL: &str = r#"UPDATE marketplace_review_shipment_sources
         SET status = 'returned',
             returned_at = $2,
             updated_at = $2
         WHERE shipment_id = $1"#;

pub const SHIPMENT_EXCEPTION_SQL: &str = r#"UPDATE marketplace_review_shipment_sources
         SET status = 'exception',
             exception_raised_at = $2,
             updated_at = $2
         WHERE shipment_id = $1"#;

pub const SUPPORT_OPENED_SQL: &str = r#"INSERT INTO marketplace_review_support_request_sources (
           support_request_id,
           order_id,
           status,
           responsibility,
           resolution_type,
           review_directions,
           opened_at,
           updated_at,
           cancelled_at,
           resolved_at
         ) VALUES ($1, $2, 'open', NULL, NULL, $4, $3, $3, NULL, NULL)
         ON CONFLICT (support_request_id) DO UPDATE
         SET order_id = EXCLUDED.order_id,
             status = CASE
               WHEN GREATEST(
                 COALESCE(marketplace_review_support_request_sources.resolved_at, '-infinity'::timestamptz),
                 COALESCE(marketplace_review_support_request_sources.cancelled_at, '-infinity'::timestamptz)
               ) >= EXCLUDED.opened_at
                 THEN marketplace_review_support_request_sources.status
               ELSE 'open'
             END,
             responsibility = CASE
               WHEN GREATEST(
                 COALESCE(marketplace_review_support_request_sources.resolved_at, '-infinity'::timestamptz),
                 COALESCE(marketplace_review_support_request_sources.cancelled_at, '-infinity'::timestamptz)
               ) >= EXCLUDED.opened_at
                 THEN marketplace_review_support_request_sources.responsibility
               ELSE NULL
             END,
             resolution_type = CASE
               WHEN GREATEST(
                 COALESCE(marketplace_review_support_request_sources.resolved_at, '-infinity'::timestamptz),
                 COALESCE(marketplace_review_support_request_sources.cancelled_at, '-infinity'::timestamptz)
               ) >= EXCLUDED.opened_at
                 THEN marketplace_review_support_request_sources.resolution_type
               ELSE NULL
             END,
             review_directions = EXCLUDED.review_directions,
             opened_at = CASE
               WHEN EXCLUDED.opened_at > COALESCE(marketplace_review_support_request_sources.cancelled_at, '-infinity'::timestamptz)
                 AND EXCLUDED.opened_at > COALESCE(marketplace_review_support_request_sources.resolved_at, '-infinity'::timestamptz)
                 THEN EXCLUDED.opened_at
               ELSE COALESCE(marketplace_review_support_request_sources.opened_at, EXCLUDED.opened_at)
             END,
             updated_at = GREATEST(marketplace_review_support_request_sources.updated_at, EXCLUDED.updated_at),
             cancelled_at = CASE
               WHEN EXCLUDED.opened_at > COALESCE(marketplace_review_support_request_sources.cancelled_at, '-infinity'::timestamptz)
                 AND EXCLUDED.opened_at > COALESCE(marketplace_review_support_request_sources.resolved_at, '-infinity'::timestamptz)
                 THEN NULL
               ELSE marketplace_review_support_request_sources.cancelled_at
             END,
             resolved_at = CASE
               WHEN EXCLUDED.opened_at > COALESCE(marketplace_review_support_request_sources.cancelled_at, '-infinity'::timestamptz)
                 AND EXCLUDED.opened_at > COALESCE(marketplace_review_support_request_sources.resolved_at, '-infinity'::timestamptz)
                 THEN NULL
               ELSE marketplace_review_support_request_sources.resolved_at
             END"#;

pub const SUPPORT_CANCELLED_SQL: &str = r#"INSERT INTO marketplace_review_support_request_sources (
           support_request_id,
           order_id,
           status,
           responsibility,
           resolution_type,
           review_directions,
           opened_at,
           updated_at,
           cancelled_at,
           resolved_at
         ) VALUES ($1, $2, 'cancelled', NULL, NULL, ARRAY['buyer-to-seller', 'seller-to-buyer']::text[], NULL, $3, $3, NULL)
         ON CONFLICT (support_request_id) DO UPDATE
         SET order_id = EXCLUDED.order_id,
             status = CASE
               WHEN EXCLUDED.cancelled_at >= COALESCE(marketplace_review_support_request_sources.opened_at, '-infinity'::timestamptz)
                 AND EXCLUDED.cancelled_at >= GREATEST(
                   COALESCE(marketplace_review_support_request_sources.resolved_at, '-infinity'::timestamptz),
                   COALESCE(marketplace_review_support_request_sources.cancelled_at, '-infinity'::timestamptz)
                 ) THEN 'cancelled'
               ELSE marketplace_review_support_request_sources.status
             END,
             responsibility = CASE
               WHEN EXCLUDED.cancelled_at >= COALESCE(marketplace_review_support_request_sources.opened_at, '-infinity'::timestamptz)
                 THEN NULL
               ELSE marketplace_review_support_request_sources.responsibility
             END,
             resolution_type = CASE
               WHEN EXCLUDED.cancelled_at >= COALESCE(marketplace_review_support_request_sources.opened_at, '-infinity'::timestamptz)
                 THEN NULL
               ELSE marketplace_review_support_request_sources.resolution_type
             END,
             updated_at = GREATEST(marketplace_review_support_request_sources.updated_at, EXCLUDED.updated_at),
             cancelled_at = CASE
               WHEN EXCLUDED.cancelled_at >= COALESCE(marketplace_review_support_request_sources.opened_at, '-infinity'::timestamptz)
                 AND EXCLUDED.cancelled_at >= COALESCE(marketplace_review_support_request_sources.resolved_at, '-infinity'::timestamptz)
                 THEN EXCLUDED.cancelled_at
               ELSE marketplace_review_support_request_sources.cancelled_at
             END,
             resolved_at = CASE
               WHEN EXCLUDED.cancelled_at >= COALESCE(marketplace_review_support_request_sources.opened_at, '-infinity'::timestamptz)
                 AND EXCLUDED.cancelled_at >= COALESCE(marketplace_review_support_request_sources.resolved_at, '-infinity'::timestamptz)
                 THEN NULL
               ELSE marketplace_review_support_request_sources.resolved_at
             END"#;

pub const SUPPORT_RESOLVED_SQL: &str = r#"INSERT INTO marketplace_review_support_request_sources (
           support_request_id,
           order_id,
           status,
           responsibility,
           resolution_type,
           review_directions,
           opened_at,
           updated_at,
           cancelled_at,
           resolved_at
         ) VALUES ($1, $2, 'resolved', $3, $4, ARRAY['buyer-to-seller', 'seller-to-buyer']::text[], NULL, $5, NULL, $5)
         ON CONFLICT (support_request_id) DO UPDATE
         SET order_id = EXCLUDED.order_id,
             status = CASE
               WHEN EXCLUDED.resolved_at >= COALESCE(marketplace_review_support_request_sources.opened_at, '-infinity'::timestamptz)
                 AND EXCLUDED.resolved_at >= GREATEST(
                   COALESCE(marketplace_review_support_request_sources.resolved_at, '-infinity'::timestamptz),
                   COALESCE(marketplace_review_support_request_sources.cancelled_at, '-infinity'::timestamptz)
                 ) THEN 'resolved'
               ELSE marketplace_review_support_request_sources.status
             END,
             responsibility = CASE
               WHEN EXCLUDED.resolved_at >= COALESCE(marketplace_review_support_request_sources.opened_at, '-infinity'::timestamptz)
                 AND EXCLUDED.resolved_at >= COALESCE(marketplace_review_support_request_sources.cancelled_at, '-infinity'::timestamptz)
                 THEN EXCLUDED.responsibility
               ELSE marketplace_review_support_request_sources.responsibility
             END,
             resolution_type = CASE
               WHEN EXCLUDED.resolved_at >= COALESCE(marketplace_review_support_request_sources.opened_at, '-infinity'::timestamptz)
                 AND EXCLUDED.resolved_at >= COALESCE(marketplace_review_support_request_sources.cancelled_at, '-infinity'::timestamptz)
                 THEN EXCLUDED.resolution_type
               ELSE marketplace_review_support_request_sources.resolution_type
             END,
             updated_at = GREATEST(marketplace_review_support_request_sources.updated_at, EXCLUDED.updated_at),
             cancelled_at = CASE
               WHEN EXCLUDED.resolved_at >= COALESCE(marketplace_review_support_request_sources.opened_at, '-infinity'::timestamptz)
                 AND EXCLUDED.resolved_at >= COALESCE(marketplace_review_support_request_sources.cancelled_at, '-infinity'::timestamptz)
                 THEN NULL
               ELSE marketplace_review_support_request_sources.cancelled_at
             END,
             resolved_at = CASE
               WHEN EXCLUDED.resolved_at >= COALESCE(marketplace_review_support_request_sources.opened_at, '-infinity'::timestamptz)
                 AND EXCLUDED.resolved_at >= COALESCE(marketplace_review_support_request_sources.cancelled_at, '-infinity'::timestamptz)
                 THEN EXCLUDED.resolved_at
               ELSE marketplace_review_support_request_sources.resolved_at
             END"#;

pub const REMEDY_SQL: &str = r#"INSERT INTO marketplace_review_remedy_sources (
           support_request_id,
           remedy_id,
           coverage_id,
           remedy_kind,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (support_request_id) DO UPDATE
         SET remedy_id = EXCLUDED.remedy_id,
             coverage_id = EXCLUDED.coverage_id,
             remedy_kind = EXCLUDED.remedy_kind,
             updated_at = EXCLUDED.updated_at"#;

pub const REMEDY_ORDER_SQL: &str = r#"SELECT order_id
         FROM marketplace_review_support_request_sources
         WHERE support_request_id = $1"#;

pub const ORDER_READ_SQL: &str = r#"SELECT buyer_account_id, seller_account_id, cancelled_at::text AS cancelled_at
     FROM marketplace_review_order_sources
     WHERE order_id = $1"#;

pub const DELIVERED_READ_SQL: &str = r#"SELECT MIN(delivered_at)::text AS delivered_at
     FROM marketplace_review_shipment_sources
     WHERE order_id = $1
       AND delivered_at IS NOT NULL"#;

pub const SUPPORT_READ_SQL: &str = r#"SELECT
       support.status,
       support.responsibility,
       support.resolution_type,
       support.resolved_at::text AS resolved_at,
       remedy.remedy_id,
       remedy.coverage_id,
       remedy.remedy_kind,
       support.review_directions
     FROM marketplace_review_support_request_sources AS support
     LEFT JOIN marketplace_review_remedy_sources AS remedy
       ON remedy.support_request_id = support.support_request_id
     WHERE support.order_id = $1"#;

pub const CLOCK_READ_SQL: &str = r#"SELECT
         eligible_at::text AS eligible_at,
         effective_deadline_at::text AS effective_deadline_at,
         submission_state,
         hold_started_at::text AS hold_started_at,
         paused_remaining_ms::text AS paused_remaining_ms,
         reminder_armed_at::text AS reminder_armed_at,
         reminder_notified_at::text AS reminder_notified_at,
         hold_cycle
       FROM marketplace_review_eligibility_pages
       WHERE order_id = $1
         AND author_account_id = $2
         AND subject_account_id = $3"#;

pub const ELIGIBILITY_UPSERT_SQL: &str = r#"INSERT INTO marketplace_review_eligibility_pages (
         order_id,
         author_account_id,
         subject_account_id,
         author_role,
         eligible_at,
         effective_deadline_at,
         submission_state,
         hold_started_at,
         paused_remaining_ms,
         reminder_armed_at,
         reminder_notified_at,
         hold_cycle,
         updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (order_id, author_account_id, subject_account_id) DO UPDATE
       SET author_role = EXCLUDED.author_role,
           eligible_at = EXCLUDED.eligible_at,
           effective_deadline_at = EXCLUDED.effective_deadline_at,
           submission_state = EXCLUDED.submission_state,
           hold_started_at = EXCLUDED.hold_started_at,
           paused_remaining_ms = EXCLUDED.paused_remaining_ms,
           reminder_armed_at = EXCLUDED.reminder_armed_at,
           reminder_notified_at = EXCLUDED.reminder_notified_at,
           hold_cycle = EXCLUDED.hold_cycle,
           updated_at = EXCLUDED.updated_at"#;

pub const ELIGIBILITY_DELETE_SQL: &str = r#"DELETE FROM marketplace_review_eligibility_pages
     WHERE order_id = $1
       AND author_account_id = $2
       AND subject_account_id = $3"#;

pub const SUBJECT_READ_SQL: &str =
    r#"SELECT display_name FROM marketplace_review_account_sources WHERE account_id = $1"#;

pub const DELIVERED_ORDER_SQL: &str = r#"SELECT order_id
         FROM marketplace_review_shipment_sources
         WHERE shipment_id = $1
           AND status = 'delivered'"#;

pub const BUYER_EMAIL_SQL: &str = r#"SELECT buyer_email
     FROM marketplace_review_order_sources
     WHERE order_id = $1"#;

pub const OUTBOX_SQL: &str = r#"INSERT INTO notification_outbox (
             delivery_id,
             idempotency_key,
             channel,
             message_type,
             criticality,
             correlation_id,
             message_json,
             channel_json,
             source_event_id,
             source_global_position,
             source_occurred_at,
             projection_name,
             status,
             attempt_count,
             max_attempts,
             next_attempt_at,
             created_at,
             updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::bigint, $11, $12, 'pending', 0, $13, $14, $15, $15)
           ON CONFLICT (delivery_id) DO UPDATE SET
             message_type = EXCLUDED.message_type,
             criticality = EXCLUDED.criticality,
             correlation_id = EXCLUDED.correlation_id,
             message_json = CASE
               WHEN notification_outbox.status = 'sent' THEN notification_outbox.message_json
               ELSE EXCLUDED.message_json
             END,
             channel_json = CASE
               WHEN notification_outbox.status = 'sent' THEN notification_outbox.channel_json
               ELSE EXCLUDED.channel_json
             END,
             source_event_id = EXCLUDED.source_event_id,
             source_global_position = EXCLUDED.source_global_position,
             source_occurred_at = EXCLUDED.source_occurred_at,
             projection_name = EXCLUDED.projection_name,
             max_attempts = GREATEST(notification_outbox.max_attempts, EXCLUDED.max_attempts),
             next_attempt_at = CASE
               WHEN notification_outbox.status = 'sent' THEN notification_outbox.next_attempt_at
               ELSE LEAST(notification_outbox.next_attempt_at, EXCLUDED.next_attempt_at)
             END,
             updated_at = EXCLUDED.updated_at"#;
