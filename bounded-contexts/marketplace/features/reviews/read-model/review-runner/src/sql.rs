//! The incumbent's statements, as `projection.ts` and `scoring-projection.ts`
//! write them. The tests check each against its file.

/// The submitted review's upsert. Its held flag and first contribution read the
/// order's hold page in the same statement.
pub const SUBMITTED_SQL: &str = r#"INSERT INTO marketplace_review_pages (
           review_id,
           order_id,
           author_account_id,
           subject_account_id,
           author_role,
           rating,
           feedback,
           status,
           submitted_at,
           updated_at,
           withdrawn_at,
           revealed_at,
           review_window_expires_at,
           reveal_reason,
           held,
           scoring_disposition,
           scoring_reason_code,
           scoring_policy_version,
           scoring_source_fact_versions,
           scoring_operational_signal,
           rating_contribution_status,
           rating_contribution_version
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, 'active', $8, $8, NULL,
           CASE WHEN $9::timestamptz IS NULL THEN $8::timestamptz ELSE NULL END,
           COALESCE($9::timestamptz, $8::timestamptz),
           CASE WHEN $9::timestamptz IS NULL THEN 'window-expired' ELSE NULL END,
           EXISTS (
             SELECT 1
             FROM marketplace_review_hold_pages AS hold
             WHERE hold.order_id = $2
               AND (
                 ($5 = 'buyer' AND 'buyer-to-seller' = ANY(hold.held_directions))
                 OR ($5 = 'seller' AND 'seller-to-buyer' = ANY(hold.held_directions))
               )
           ),
           $10, $11, $12, $13::jsonb, $14,
           CASE
             WHEN $9::timestamptz IS NULL AND $10 = 'included' AND NOT EXISTS (
               SELECT 1 FROM marketplace_review_hold_pages AS hold
               WHERE hold.order_id = $2
                 AND (($5 = 'buyer' AND 'buyer-to-seller' = ANY(hold.held_directions))
                   OR ($5 = 'seller' AND 'seller-to-buyer' = ANY(hold.held_directions)))
             ) THEN true ELSE false
           END,
           $15::bigint
         )
         ON CONFLICT (review_id) DO UPDATE
         SET rating = EXCLUDED.rating,
             feedback = EXCLUDED.feedback,
             status = EXCLUDED.status,
             held = EXCLUDED.held,
             revealed_at = EXCLUDED.revealed_at,
             review_window_expires_at = EXCLUDED.review_window_expires_at,
             reveal_reason = EXCLUDED.reveal_reason,
             scoring_disposition = EXCLUDED.scoring_disposition,
             scoring_reason_code = EXCLUDED.scoring_reason_code,
             scoring_policy_version = EXCLUDED.scoring_policy_version,
             scoring_source_fact_versions = EXCLUDED.scoring_source_fact_versions,
             scoring_operational_signal = EXCLUDED.scoring_operational_signal,
             rating_contribution_status = EXCLUDED.rating_contribution_status,
             rating_contribution_version = EXCLUDED.rating_contribution_version,
             updated_at = EXCLUDED.updated_at,
             withdrawn_at = EXCLUDED.withdrawn_at"#;

/// An edit, unguarded by version, as the incumbent's.
pub const UPDATED_SQL: &str = r#"UPDATE marketplace_review_pages
         SET rating = $2,
             feedback = $3,
             updated_at = $4,
             rating_contribution_version = $5::bigint
         WHERE review_id = $1
         RETURNING subject_account_id"#;

/// A withdrawal by the author or an operator.
pub const WITHDRAWN_SQL: &str = r#"UPDATE marketplace_review_pages
         SET status = 'withdrawn',
             withdrawn_at = $2,
             updated_at = $2,
             withdrawn_by_actor_type = $3,
             moderation_operator_user_id = $4,
             moderation_reason = $5,
             rating_contribution_status = false,
             rating_contribution_version = $6::bigint
         WHERE review_id = $1
         RETURNING subject_account_id"#;

/// An operator's feedback redaction; the summary keeps the rating.
pub const REDACTED_SQL: &str = r#"UPDATE marketplace_review_pages
         SET feedback = NULL,
             feedback_redacted_at = $2,
             moderation_operator_user_id = $3,
             moderation_reason = $4,
             updated_at = $2
         WHERE review_id = $1"#;

/// The subject's reply.
pub const REPLIED_SQL: &str = r#"UPDATE marketplace_review_pages
         SET reply_id = $2,
             reply_feedback = $3,
             reply_status = 'active',
             reply_submitted_at = $4,
             reply_withdrawn_at = NULL,
             updated_at = $4
         WHERE review_id = $1"#;

/// The reply's withdrawal.
pub const REPLY_WITHDRAWN_SQL: &str = r#"UPDATE marketplace_review_pages
         SET reply_status = 'withdrawn',
             reply_withdrawn_at = $2,
             updated_at = $2
         WHERE review_id = $1"#;

/// The reveal, which only a hidden review takes.
pub const REVEALED_SQL: &str = r#"UPDATE marketplace_review_pages
         SET revealed_at = $2,
             reveal_reason = $3,
             updated_at = $2,
             rating_contribution_status = scoring_disposition = 'included' AND held = false AND status = 'active',
             rating_contribution_version = $4::bigint
         WHERE review_id = $1
           AND revealed_at IS NULL
         RETURNING subject_account_id"#;

/// The order's scoring page; it stores only when no newer fact is stored.
pub const SCORING_SQL: &str = r#"INSERT INTO marketplace_review_scoring_pages (
           order_id,
           buyer_to_seller_disposition,
           buyer_to_seller_reason_code,
           seller_to_buyer_disposition,
           seller_to_buyer_reason_code,
           policy_version,
           source_fact_versions,
           operational_signal,
           last_stream_version,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)
         ON CONFLICT (order_id) DO UPDATE SET
           buyer_to_seller_disposition = EXCLUDED.buyer_to_seller_disposition,
           buyer_to_seller_reason_code = EXCLUDED.buyer_to_seller_reason_code,
           seller_to_buyer_disposition = EXCLUDED.seller_to_buyer_disposition,
           seller_to_buyer_reason_code = EXCLUDED.seller_to_buyer_reason_code,
           policy_version = EXCLUDED.policy_version,
           source_fact_versions = EXCLUDED.source_fact_versions,
           operational_signal = EXCLUDED.operational_signal,
           last_stream_version = EXCLUDED.last_stream_version,
           updated_at = EXCLUDED.updated_at
         WHERE marketplace_review_scoring_pages.last_stream_version <= EXCLUDED.last_stream_version
         RETURNING order_id"#;

/// The stored scoring applied to the order's reviews.
pub const SCORED_REVIEWS_SQL: &str = r#"UPDATE marketplace_review_pages
         SET scoring_disposition = CASE WHEN author_role = 'buyer' THEN $2 ELSE $4 END,
             scoring_reason_code = CASE WHEN author_role = 'buyer' THEN $3 ELSE $5 END,
             scoring_policy_version = $6,
             scoring_source_fact_versions = $7::jsonb,
             scoring_operational_signal = $8,
             rating_contribution_status =
               status = 'active' AND revealed_at IS NOT NULL AND held = false AND
               CASE WHEN author_role = 'buyer' THEN $2 = 'included' ELSE $4 = 'included' END,
             rating_contribution_version = GREATEST(rating_contribution_version, $9::bigint),
             updated_at = GREATEST(updated_at, $10::timestamptz)
         WHERE order_id = $1
         RETURNING subject_account_id"#;
