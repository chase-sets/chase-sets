//! The incumbent's statements, byte for byte, in the order its file holds them.

/// `refreshSharedInstrumentClusters`: the clusters an account's active instruments share.
pub const INSTRUMENT_REFRESH: &str = r#"INSERT INTO settlement_account_risk_sources (
       account_id,
       shared_instrument_cluster_count,
       revision,
       updated_at
     )
     SELECT
       $1,
       COUNT(DISTINCT account_instruments.instrument_cluster_key)::integer,
       1,
       $2
     FROM settlement_account_instrument_risk_sources account_instruments
     WHERE account_instruments.account_id = $1
       AND account_instruments.active = TRUE
       AND account_instruments.instrument_cluster_key IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM settlement_account_instrument_risk_sources linked_instruments
         WHERE linked_instruments.instrument_cluster_key = account_instruments.instrument_cluster_key
           AND linked_instruments.active = TRUE
           AND linked_instruments.account_id <> $1
       )
     ON CONFLICT (account_id) DO UPDATE SET
       shared_instrument_cluster_count = EXCLUDED.shared_instrument_cluster_count,
       revision = settlement_account_risk_sources.revision + 1,
       updated_at = EXCLUDED.updated_at"#;

/// `refreshInstrumentClusterAccounts`: the accounts an instrument cluster names.
pub const INSTRUMENT_ACCOUNTS: &str = r#"SELECT DISTINCT account_id
     FROM settlement_account_instrument_risk_sources
     WHERE instrument_cluster_key = $1
       AND active = TRUE"#;

/// `refreshSharedAddressClusters`: the clusters an account's active addresses share.
pub const ADDRESS_REFRESH: &str = r#"INSERT INTO settlement_account_risk_sources (
       account_id,
       shared_address_cluster_count,
       revision,
       updated_at
     )
     SELECT
       $1,
       COUNT(DISTINCT account_addresses.address_cluster_key)::integer,
       1,
       $2
     FROM settlement_account_address_risk_sources account_addresses
     WHERE account_addresses.account_id = $1
       AND account_addresses.active = TRUE
       AND account_addresses.address_cluster_key IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM settlement_account_address_risk_sources linked_addresses
         WHERE linked_addresses.address_cluster_key = account_addresses.address_cluster_key
           AND linked_addresses.active = TRUE
           AND linked_addresses.account_id <> $1
       )
     ON CONFLICT (account_id) DO UPDATE SET
       shared_address_cluster_count = EXCLUDED.shared_address_cluster_count,
       revision = settlement_account_risk_sources.revision + 1,
       updated_at = EXCLUDED.updated_at"#;

/// `refreshAddressClusterAccounts`: the accounts an address cluster names.
pub const ADDRESS_ACCOUNTS: &str = r#"SELECT DISTINCT account_id
     FROM settlement_account_address_risk_sources
     WHERE address_cluster_key = $1
       AND active = TRUE"#;

/// `refreshAccountReviews`: the account's countable reviews as a seller.
pub const REVIEW_REFRESH: &str = r#"INSERT INTO settlement_account_risk_sources (
       account_id,
       review_count,
       average_rating,
       revision,
       updated_at
     )
     SELECT
       $1,
       COUNT(*)::integer,
       CASE WHEN COUNT(*) = 0 THEN NULL ELSE ROUND(AVG(rating)::numeric, 2) END,
       1,
       $2
     FROM settlement_account_review_sources
     INNER JOIN settlement_order_trust_signal_sources trust_source
       ON trust_source.order_id = settlement_account_review_sources.order_id
      AND trust_source.seller_account_id = settlement_account_review_sources.subject_account_id
      AND trust_source.trust_signal_eligible = TRUE
     WHERE subject_account_id = $1
       AND status = 'active'
       AND author_role = 'buyer'
       AND revealed_at IS NOT NULL
       AND held = false
       AND scoring_disposition = 'included'
     ON CONFLICT (account_id) DO UPDATE SET
       review_count = EXCLUDED.review_count,
       average_rating = EXCLUDED.average_rating,
       revision = settlement_account_risk_sources.revision + 1,
       updated_at = EXCLUDED.updated_at"#;

/// `updateBadge`.
pub const BADGE: &str = r#"INSERT INTO settlement_account_risk_sources (
       account_id,
       trusted_seller,
       revision,
       updated_at
     ) VALUES ($1, $2, 1, $3)
     ON CONFLICT (account_id) DO UPDATE SET
       trusted_seller = EXCLUDED.trusted_seller,
       revision = settlement_account_risk_sources.revision + 1,
       updated_at = EXCLUDED.updated_at"#;

pub const ACCOUNT_CREATED: &str = r#"INSERT INTO settlement_account_risk_sources (
           account_id,
           account_created_at,
           revision,
           updated_at
         ) VALUES ($1, $2, 1, $2)
         ON CONFLICT (account_id) DO UPDATE SET
           account_created_at = COALESCE(settlement_account_risk_sources.account_created_at, EXCLUDED.account_created_at),
           revision = settlement_account_risk_sources.revision + 1,
           updated_at = EXCLUDED.updated_at"#;

/// An address added and an address updated share this text.
pub const ADDRESS_WRITTEN: &str = r#"INSERT INTO settlement_account_address_risk_sources (
           account_id,
           shipping_address_id,
           address_cluster_key,
           active,
           updated_at
         ) VALUES ($1, $2, $3, TRUE, $4)
         ON CONFLICT (account_id, shipping_address_id) DO UPDATE SET
           address_cluster_key = EXCLUDED.address_cluster_key,
           active = TRUE,
           updated_at = EXCLUDED.updated_at"#;

/// The key an update or an archive replaces.
pub const ADDRESS_PREVIOUS: &str = r#"SELECT address_cluster_key
         FROM settlement_account_address_risk_sources
         WHERE account_id = $1
           AND shipping_address_id = $2"#;

pub const ADDRESS_ARCHIVED: &str = r#"UPDATE settlement_account_address_risk_sources
         SET active = FALSE,
             updated_at = $3
         WHERE account_id = $1
           AND shipping_address_id = $2"#;

/// Both payout review hold facts share this text.
pub const PAYOUT_HOLD: &str = r#"INSERT INTO settlement_account_risk_sources (
         account_id, payout_review_hold, payout_review_hold_stream_version, revision, updated_at
       ) VALUES ($1, $2, $3, 1, $4)
       ON CONFLICT (account_id) DO UPDATE SET
         payout_review_hold = EXCLUDED.payout_review_hold,
         payout_review_hold_stream_version = EXCLUDED.payout_review_hold_stream_version,
         revision = settlement_account_risk_sources.revision + 1,
         updated_at = EXCLUDED.updated_at
       WHERE settlement_account_risk_sources.payout_review_hold_stream_version < EXCLUDED.payout_review_hold_stream_version"#;

pub const REVIEW_SUBMITTED: &str = r#"INSERT INTO settlement_account_review_sources (
           review_id,
           order_id,
           subject_account_id,
           author_role,
           rating,
           status,
           updated_at,
           scoring_disposition,
           scoring_reason_code,
           scoring_policy_version,
           scoring_source_fact_versions,
           scoring_operational_signal
         ) VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $8, $9, $10::jsonb, $11)
         ON CONFLICT (review_id) DO UPDATE SET
           order_id = EXCLUDED.order_id,
           subject_account_id = EXCLUDED.subject_account_id,
           author_role = EXCLUDED.author_role,
           rating = EXCLUDED.rating,
           status = EXCLUDED.status,
           scoring_disposition = EXCLUDED.scoring_disposition,
           scoring_reason_code = EXCLUDED.scoring_reason_code,
           scoring_policy_version = EXCLUDED.scoring_policy_version,
           scoring_source_fact_versions = EXCLUDED.scoring_source_fact_versions,
           scoring_operational_signal = EXCLUDED.scoring_operational_signal,
           updated_at = EXCLUDED.updated_at"#;

pub const REVIEW_UPDATED: &str = r#"UPDATE settlement_account_review_sources
         SET rating = $2,
             updated_at = $3
         WHERE review_id = $1
         RETURNING subject_account_id"#;

pub const REVIEW_WITHDRAWN: &str = r#"UPDATE settlement_account_review_sources
         SET status = 'withdrawn',
             updated_at = $2
         WHERE review_id = $1
         RETURNING subject_account_id"#;

pub const REVIEW_REVEALED: &str = r#"UPDATE settlement_account_review_sources
         SET revealed_at = $2
         WHERE review_id = $1
           AND revealed_at IS NULL
         RETURNING subject_account_id"#;

pub const REVIEW_SCORED: &str = r#"UPDATE settlement_account_review_sources
         SET scoring_disposition = CASE WHEN author_role = 'buyer' THEN $2 ELSE $4 END,
             scoring_reason_code = CASE WHEN author_role = 'buyer' THEN $3 ELSE $5 END,
             scoring_policy_version = $6,
             scoring_source_fact_versions = $7::jsonb,
             scoring_operational_signal = $8,
             last_scoring_stream_version = $9,
             updated_at = GREATEST(updated_at, $10::timestamptz)
         WHERE order_id = $1
           AND last_scoring_stream_version <= $9
         RETURNING subject_account_id"#;

/// The five review hold facts share this text.
pub const REVIEW_HELD: &str = r#"UPDATE settlement_account_review_sources
             SET held = CASE WHEN author_role = 'buyer'
               THEN 'buyer-to-seller' = ANY($2::text[])
               ELSE 'seller-to-buyer' = ANY($2::text[])
             END,
                 updated_at = GREATEST(updated_at, $3::timestamptz)
             WHERE order_id = $1
             RETURNING subject_account_id"#;

pub const FRAUD_WARNING: &str = r#"INSERT INTO settlement_account_risk_sources (
           account_id,
           stripe_fraud_flag,
           stripe_fraud_flagged_at,
           stripe_fraud_signal_count,
           revision,
           updated_at
         ) VALUES ($1, TRUE, $2, 1, 1, $2)
         ON CONFLICT (account_id) DO UPDATE SET
           stripe_fraud_flag = TRUE,
           stripe_fraud_flagged_at = COALESCE(
             settlement_account_risk_sources.stripe_fraud_flagged_at,
             EXCLUDED.stripe_fraud_flagged_at
           ),
           stripe_fraud_signal_count = settlement_account_risk_sources.stripe_fraud_signal_count + 1,
           revision = settlement_account_risk_sources.revision + 1,
           updated_at = EXCLUDED.updated_at"#;

pub const FRAUD_REVIEW_OPENED: &str = r#"INSERT INTO settlement_account_risk_sources (
           account_id,
           stripe_fraud_flag,
           stripe_fraud_flagged_at,
           stripe_review_open_count,
           revision,
           updated_at
         ) VALUES ($1, TRUE, $2, 1, 1, $2)
         ON CONFLICT (account_id) DO UPDATE SET
           stripe_fraud_flag = TRUE,
           stripe_fraud_flagged_at = COALESCE(
             settlement_account_risk_sources.stripe_fraud_flagged_at,
             EXCLUDED.stripe_fraud_flagged_at
           ),
           stripe_review_open_count = settlement_account_risk_sources.stripe_review_open_count + 1,
           revision = settlement_account_risk_sources.revision + 1,
           updated_at = EXCLUDED.updated_at"#;

pub const FRAUD_REVIEW_CLOSED: &str = r#"INSERT INTO settlement_account_risk_sources (
           account_id,
           stripe_fraud_flag,
           stripe_review_open_count,
           revision,
           updated_at
         ) VALUES ($1, $2, 0, 1, $3)
         ON CONFLICT (account_id) DO UPDATE SET
           stripe_fraud_flag = CASE
             WHEN $2 = FALSE AND settlement_account_risk_sources.stripe_fraud_signal_count = 0 THEN FALSE
             ELSE settlement_account_risk_sources.stripe_fraud_flag
           END,
           stripe_review_open_count = GREATEST(0, settlement_account_risk_sources.stripe_review_open_count - 1),
           revision = settlement_account_risk_sources.revision + 1,
           updated_at = EXCLUDED.updated_at"#;

/// The key a published instrument replaces.
pub const INSTRUMENT_PREVIOUS: &str = r#"SELECT instrument_cluster_key
           FROM settlement_account_instrument_risk_sources
           WHERE account_id = $1
             AND instrument_id = $2"#;

pub const INSTRUMENT_WRITTEN: &str = r#"INSERT INTO settlement_account_instrument_risk_sources (
             account_id,
             instrument_id,
             instrument_cluster_key,
             active,
             updated_at
           ) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (account_id, instrument_id) DO UPDATE SET
             instrument_cluster_key = EXCLUDED.instrument_cluster_key,
             active = EXCLUDED.active,
             updated_at = EXCLUDED.updated_at"#;
