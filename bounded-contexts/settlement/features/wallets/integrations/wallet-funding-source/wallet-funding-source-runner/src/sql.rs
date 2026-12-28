//! The incumbent's statements on the kept facts (`createKeptWalletFundingFactStore`),
//! byte for byte, except that what it puts into them is written out.

/// Keeps a fact, or holds it when a reason is given.
pub const KEEP: &str = r#"INSERT INTO settlement_wallet_funding_kept_facts (
           event_id, event_type, account_id, funding_id, event_data, event_context, held_reason
         ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)
         ON CONFLICT (event_id) DO NOTHING"#;
/// One account's waiting facts, in arrival order.
pub const WAITING: &str = r#"SELECT jsonb_build_object(
           'eventId', event_id,
           'eventType', event_type,
           'accountId', account_id,
           'fundingId', funding_id,
           'data', event_data,
           'context', event_context
         ) AS fact FROM settlement_wallet_funding_kept_facts
         WHERE account_id = $1 AND held_reason IS NULL ORDER BY kept_sequence ASC"#;
/// The accounts whose waiting facts may be tried now.
pub const DUE: &str = r#"SELECT account_id FROM (
           SELECT DISTINCT ON (account_id) account_id, kept_sequence, next_attempt_at
           FROM settlement_wallet_funding_kept_facts
           WHERE held_reason IS NULL
           ORDER BY account_id ASC, kept_sequence ASC
         ) oldest
         WHERE next_attempt_at IS NULL OR next_attempt_at <= $2::timestamptz
         ORDER BY next_attempt_at ASC NULLS FIRST, kept_sequence ASC
         LIMIT $1"#;
/// Whether an account still waits after a failure.
pub const WAITS: &str = r#"SELECT COALESCE(next_attempt_at > $2::timestamptz, false) AS waits
         FROM settlement_wallet_funding_kept_facts
         WHERE account_id = $1 AND held_reason IS NULL
         ORDER BY kept_sequence ASC LIMIT 1"#;
/// Records why an account's oldest waiting fact could not be applied.
pub const FAILED: &str = r#"UPDATE settlement_wallet_funding_kept_facts
         SET attempt_count = attempt_count + 1,
             next_attempt_at = $2::timestamptz
               + make_interval(secs => LEAST($4::int, $3::int * power(2, LEAST(attempt_count, 20)))),
             last_failure_reason = $5
         WHERE event_id = (
           SELECT event_id FROM settlement_wallet_funding_kept_facts
           WHERE account_id = $1 AND held_reason IS NULL
           ORDER BY kept_sequence ASC LIMIT 1
         )"#;
/// The fundings of an account that are held as a whole.
pub const HELD_FUNDINGS: &str = r#"SELECT DISTINCT ON (funding_id) funding_id, held_reason
         FROM settlement_wallet_funding_kept_facts
         WHERE account_id = $1 AND held_reason IS NOT NULL AND held_reason <> $2
         ORDER BY funding_id ASC, kept_sequence ASC"#;
/// Marks a waiting fact as being applied.
pub const BEGIN: &str = r#"UPDATE settlement_wallet_funding_kept_facts
           SET applying_until = $2::timestamptz + make_interval(secs => $3::int)
           WHERE event_id = $1 AND held_reason IS NULL
           RETURNING event_id"#;
/// Why a fact could not be marked.
pub const HELD: &str =
    "SELECT held_reason FROM settlement_wallet_funding_kept_facts WHERE event_id = $1";
/// Holds a waiting fact.
pub const HOLD: &str = r#"UPDATE settlement_wallet_funding_kept_facts SET held_reason = $2
         WHERE event_id = $1 AND held_reason IS NULL"#;
/// Removes an applied fact, and says so when an operator had set it aside.
pub const REMOVE: &str = r#"WITH removed AS (
           DELETE FROM settlement_wallet_funding_kept_facts WHERE event_id = $1
           RETURNING event_id, event_type, account_id, funding_id, held_reason
         )
         INSERT INTO settlement_wallet_funding_kept_fact_actions (event_id, event_type, account_id, funding_id, action, fact_count, operator_user_id, reason, acted_at)
         SELECT event_id, event_type, account_id, funding_id, 'applied', 1, NULL, $3, $2::timestamptz
         FROM removed WHERE held_reason = $4"#;
