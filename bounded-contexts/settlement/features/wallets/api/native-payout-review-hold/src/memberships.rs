//! Which accounts an operator belongs to, whichever one they are signed in to: `operator-accounts.ts`, with
//! `createIdentityUserAccountsReader` of Identity. Nobody decides about money of their own.

use crate::NAME;
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{Param, Pool, Type, column};
use serde_json::Value;

pub const PROJECTION: &str = "identity-membership-projection";
/// `membershipCheckpointKey`
pub const CHECKPOINT: &str = "identity-membership-projection:identity:v1";

/// Of Identity's database: the accounts, and whether one of them can be missing. That is one statement, so that rows
/// and their state are read together.
pub const ACCOUNTS: &str = "SELECT json_build_object('account_ids',
           ARRAY(
             SELECT DISTINCT account_id
             FROM identity_user_memberships
             WHERE user_id = $1 AND status <> 'revoked'
             ORDER BY account_id
           ), 'accounts_unknown',
           (NOT EXISTS (
    SELECT 1
    FROM event_projection_group_generations AS generation
    WHERE generation.target_context_name = $2
      AND generation.projection_name = $3
      AND generation.state = 'active'
  ) OR EXISTS (
    SELECT 1
    FROM unnest($4::text[]) AS requested(checkpoint_key)
    LEFT JOIN event_subscription_checkpoints AS checkpoint
      ON checkpoint.checkpoint_key = requested.checkpoint_key
    LEFT JOIN event_projection_recovery_markers AS recovery
      ON recovery.projection_kind = 'subscription'
     AND recovery.projection_key = requested.checkpoint_key
    WHERE CASE
      WHEN checkpoint.last_global_position > 0
        THEN recovery.last_global_position IS NULL OR recovery.last_global_position < checkpoint.last_global_position
      ELSE recovery.last_global_position IS NULL AND (
      SELECT application.updated_at
      FROM event_subscription_applications AS application
      WHERE application.projection_key = requested.checkpoint_key AND application.status = 'applied'
      ORDER BY application.updated_at
      LIMIT 1
    ) IS NOT NULL
    END
  ))
           OR EXISTS (
             SELECT 1
             FROM event_projection_blocked_streams AS stopped
             JOIN event_store_events AS event ON event.stream_id = stopped.stream_id
             WHERE stopped.projection_key = ANY($4::text[])
               AND stopped.state IN ('blocked', 'retrying')
               AND event.event_type = 'identity.membership.granted'
               AND event.payload->>'userId' = $1
           ))";

/// What an operator is told when nobody can say which accounts are theirs.
pub const UNREAD: &str = "We could not check which accounts you belong to, so nothing was changed. Try again in a few minutes.";
pub const UNREAD_CODE: &str = "operator_accounts_unavailable";

/// `readOperatorAccounts`: none while one of them can be missing. The account they are signed in to is always
/// theirs, so an answer without it is not complete either.
fn complete(told: &Value, signed_in: Option<&str>) -> Option<Vec<String>> {
    if told["accounts_unknown"] != false {
        return None;
    }
    let accounts = told["account_ids"].as_array()?.iter();
    let accounts: Option<Vec<String>> = accounts
        .map(|account| account.as_str().map(str::to_owned))
        .collect();
    let is_complete = |accounts: &Vec<String>| {
        !accounts.is_empty()
            && signed_in.is_none_or(|own| accounts.iter().any(|account| account == own))
    };
    accounts.filter(is_complete)
}

async fn read(identity: &Pool, user: &str) -> Result<Value, Failed> {
    let mut session = identity.session().await?;
    let checkpoints = [CHECKPOINT].as_slice();
    let of: [Param<'_>; 4] = [
        (&user, Type::TEXT),
        (&"identity", Type::TEXT),
        (&PROJECTION, Type::TEXT),
        (&checkpoints, Type::TEXT_ARRAY),
    ];
    let rows = session.query(ACCOUNTS, &of).await?;
    let told = rows.first().map(|row| column(row, 0)).transpose()?;
    Ok(told.unwrap_or_default())
}

/// The accounts of a person, or none while they cannot be told.
pub async fn of(identity: &Pool, user: &str, signed_in: Option<&str>) -> Option<Vec<String>> {
    match read(identity, user).await {
        Ok(told) => {
            let accounts = complete(&told, signed_in);
            if accounts.is_none() {
                tracing::warn!(
                    context = NAME,
                    "An operator's memberships are not complete."
                );
            }
            accounts
        }
        Err(Failed(error)) => {
            tracing::warn!(context = NAME, %error, "An operator's memberships could not be read.");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accounts_are_told_only_when_all_of_them_are() {
        let both = json!(["acc_1", "acc_2"]);
        let told = |accounts: &Value, unknown: Value| json!({ "account_ids": accounts, "accounts_unknown": unknown });
        let whole = Some(vec!["acc_1".to_owned(), "acc_2".to_owned()]);
        for (told, signed_in, right) in [
            (told(&both, json!(false)), None, whole.clone()),
            (told(&both, json!(false)), Some("acc_2"), whole),
            (told(&both, json!(false)), Some("acc_3"), None),
            (told(&both, json!(true)), Some("acc_1"), None),
            (told(&both, Value::Null), None, None),
            (told(&json!([]), json!(false)), None, None),
            (Value::Null, None, None),
        ] {
            assert_eq!(complete(&told, signed_in), right, "{told} {signed_in:?}");
        }
    }
}
