//! What a user has agreed to: `consents/api/route.ts` and `consents/read-model/queries.ts`.

use crate::list::{List, asked};
use chase_sets_api_mounts::{Answer, Caller, Failed, Query};
use chase_sets_event_store::Pool;

pub const CONSENTS: List = List {
    columns: "consent_id, subject_type, user_id, account_id, policy_key, policy_version, status, recorded_at, \
        withdrawn_at, updated_at, \
        EXISTS ( \
            SELECT 1 FROM identity_consent_current_states c \
            WHERE c.subject_type = h.subject_type \
                AND c.subject_id = CASE WHEN h.subject_type = 'user' THEN h.user_id ELSE h.account_id END \
                AND c.policy_key = h.policy_key AND c.consent_id = h.consent_id \
        ) AS is_current",
    from: "identity_consents h",
    status: "status",
    searched: &["policy_key", "policy_version", "subject_type"],
    order: "recorded_at DESC",
};

/// What the caller's user agreed to for themselves, under any account, and for the caller's account.
const OWN: &str = "((subject_type = 'user' AND user_id = $1) \
    OR (subject_type = 'account' AND user_id = $1 AND account_id = $2))";

/// `GET /consents`
pub async fn all(db: &Pool, caller: &Caller, query: &Query) -> Result<Answer, Failed> {
    let of = [caller.user_id.as_str(), caller.account_id.as_str()];
    CONSENTS
        .page(db, query, Some((OWN, &of)), asked(query, "search"))
        .await
}
