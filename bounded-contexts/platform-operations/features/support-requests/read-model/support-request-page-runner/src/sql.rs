//! The incumbent's statements, verbatim.

/// What a remedy fact reads of its page first.
pub const LOAD_SQL: &str = r#"SELECT status, resolution, remedy, remedy_approval, deferred_remedy_effect_facts
     FROM support_request_pages
     WHERE support_request_id = $1"#;
/// What every remedy fact writes (`writeRemedyProjection`).
pub const REMEDY_SQL: &str = r#"UPDATE support_request_pages
     SET remedy = $2::jsonb,
         deferred_remedy_effect_facts = $3::jsonb,
         case_presentation = $4,
         closure_eligible = $5,
         closure_blocking_reasons = $6::jsonb,
          next_remedy_action = $7,
          remedy_repair_guidance = $8::jsonb,
          remedy_approval = $9::jsonb,
          updated_at = GREATEST(updated_at, $10::timestamptz),
          auto_close_due_at = CASE WHEN $11::boolean THEN $12::timestamptz ELSE auto_close_due_at END
     WHERE support_request_id = $1"#;
/// A new case, or the same one again over its page.
pub const OPENED_SQL: &str = r#"INSERT INTO support_request_pages (
           support_request_id,
           order_id,
           buyer_account_id,
           seller_account_id,
           flow_type,
           status,
           priority,
           opened_by_account_id,
           opened_by_role,
           opened_at,
           updated_at,
           seller_response_due_at,
           support_review_due_at,
           seller_condition_attestation_due_at,
           order_return_context,
           return_investigation,
           checklist,
           evidence,
           responses,
           offers,
           pending_offer,
           resolution,
           closed_at,
           cancellation_reason,
           display_reference
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11, $12, $13,
           $14::jsonb, $15::jsonb, $16::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, NULL, NULL, NULL, NULL, $17
         )
         ON CONFLICT (support_request_id) DO UPDATE
          SET status = EXCLUDED.status,
             priority = EXCLUDED.priority,
             updated_at = EXCLUDED.updated_at,
             seller_response_due_at = EXCLUDED.seller_response_due_at,
             support_review_due_at = EXCLUDED.support_review_due_at,
             seller_condition_attestation_due_at = EXCLUDED.seller_condition_attestation_due_at,
             order_return_context = EXCLUDED.order_return_context,
             return_investigation = EXCLUDED.return_investigation,
             checklist = EXCLUDED.checklist"#;
/// Evidence, appended.
pub const EVIDENCE_SQL: &str = r#"UPDATE support_request_pages
         SET status = $2,
             priority = $3,
             updated_at = $4,
             seller_condition_attestation_due_at = $5,
             return_investigation = $6::jsonb,
             checklist = $7::jsonb,
             evidence = evidence || $8::jsonb
         WHERE support_request_id = $1"#;
/// The line items a case is about.
pub const AFFECTED_SQL: &str = r#"UPDATE support_request_pages
         SET affected_line_items = $2::jsonb
         WHERE support_request_id = $1"#;
/// A response, with the offer it may carry.
pub const RESPONSE_SQL: &str = r#"UPDATE support_request_pages
         SET status = $2,
             updated_at = $3,
             responses = responses || $4::jsonb,
             offers = CASE WHEN $5::jsonb IS NULL THEN offers ELSE offers || jsonb_build_array($5::jsonb) END,
             pending_offer = $5::jsonb
         WHERE support_request_id = $1"#;
/// An accepted offer replaces its own entry.
pub const OFFER_ACCEPTED_SQL: &str = r#"UPDATE support_request_pages
         SET updated_at = $3,
             offers = COALESCE(
               (
                 SELECT jsonb_agg(CASE WHEN offer ->> 'offerId' = $2 THEN $4::jsonb ELSE offer END)
                 FROM jsonb_array_elements(offers) offer
               ),
               '[]'::jsonb
             ),
             pending_offer = NULL
         WHERE support_request_id = $1"#;
/// A declined offer replaces its own entry.
pub const OFFER_DECLINED_SQL: &str = r#"UPDATE support_request_pages
         SET status = $2,
             updated_at = $4,
             offers = COALESCE(
               (
                 SELECT jsonb_agg(CASE WHEN offer ->> 'offerId' = $3 THEN $5::jsonb ELSE offer END)
                 FROM jsonb_array_elements(offers) offer
               ),
               '[]'::jsonb
             ),
             pending_offer = NULL
         WHERE support_request_id = $1"#;
/// A case handed to support.
pub const ESCALATED_SQL: &str = r#"UPDATE support_request_pages
         SET status = 'ready-for-support',
             updated_at = $2,
             escalated_at = $2,
             escalated_by_account_id = $3,
             escalated_by_role = $4,
             escalation_reason = $5
         WHERE support_request_id = $1"#;
/// A decision.
pub const RESOLVED_SQL: &str = r#"UPDATE support_request_pages
         SET status = 'resolved',
             updated_at = $2,
             resolution = $3::jsonb,
             auto_close_due_at = $4,
             return_refund_gate_status = $5,
             case_presentation = 'decision-made',
             closure_eligible = true,
             closure_blocking_reasons = '[]'::jsonb
         WHERE support_request_id = $1"#;
/// A closed case.
pub const CLOSED_SQL: &str = r#"UPDATE support_request_pages
         SET status = 'closed',
             updated_at = $2,
             closed_at = $2,
             case_presentation = 'closed',
             closure_eligible = false
         WHERE support_request_id = $1"#;
/// A cancelled case.
pub const CANCELLED_SQL: &str = r#"UPDATE support_request_pages
         SET status = 'cancelled',
             updated_at = $2,
             closed_at = $2,
             cancellation_reason = $3
         WHERE support_request_id = $1"#;
/// The seller was reminded to respond.
pub const RESPONSE_REMINDER_SQL: &str = r#"UPDATE support_request_pages
         SET seller_response_reminder_sent_at = $2
         WHERE support_request_id = $1"#;
/// Support was reminded to review.
pub const REVIEW_REMINDER_SQL: &str = r#"UPDATE support_request_pages
         SET support_review_reminder_sent_at = $2
         WHERE support_request_id = $1"#;
/// A return arrived, which starts its inspection.
pub const RETURN_DELIVERED_SQL: &str = r#"UPDATE support_request_pages
         SET return_refund_gate_status = 'awaiting-return-inspection',
             return_delivered_at = $2,
             return_refund_release_due_at = $3
         WHERE support_request_id = $1"#;
/// The seller disputed the return.
pub const RETURN_DISPUTED_SQL: &str = r#"UPDATE support_request_pages
         SET return_refund_gate_status = 'return-condition-disputed',
             return_condition_disputed_at = $2
         WHERE support_request_id = $1"#;
/// The refund a return held was released.
pub const RETURN_RELEASED_SQL: &str = r#"UPDATE support_request_pages
         SET return_refund_gate_status = 'return-refund-released'
         WHERE support_request_id = $1"#;

/// Support decided on a return.
pub const RETURN_DECIDED_SQL: &str = r#"UPDATE support_request_pages
         SET return_refund_gate_status = $2
         WHERE support_request_id = $1"#;

/// Every statement this port runs, with its placeholder count.
pub const STATEMENTS: [(&str, usize); 18] = [
    (LOAD_SQL, 1),
    (REMEDY_SQL, 12),
    (OPENED_SQL, 17),
    (EVIDENCE_SQL, 8),
    (AFFECTED_SQL, 2),
    (RESPONSE_SQL, 5),
    (OFFER_ACCEPTED_SQL, 4),
    (OFFER_DECLINED_SQL, 5),
    (ESCALATED_SQL, 5),
    (RESOLVED_SQL, 5),
    (CLOSED_SQL, 2),
    (CANCELLED_SQL, 3),
    (RESPONSE_REMINDER_SQL, 2),
    (REVIEW_REMINDER_SQL, 2),
    (RETURN_DELIVERED_SQL, 3),
    (RETURN_DISPUTED_SQL, 2),
    (RETURN_RELEASED_SQL, 1),
    (RETURN_DECIDED_SQL, 2),
];
