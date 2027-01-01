//! What a projection says that a change depends on, once it can be believed: `projectionPredicate` of
//! `account-management/api/fences.ts`.
//!
//! It can be when it has applied every event of its own that is stored by now, has refused none, and is not
//! being made anew. Until the transaction ends nobody makes it anew either.

use crate::{NAME, consents::FOR_USER, members};
use chase_sets_api_mounts::Failed;
use chase_sets_event_core_postgres_read_model::read_gap_safe_event_store_head;
use chase_sets_event_store::{DbError, Session, Type, column};

/// Why a projection says nothing.
#[derive(Debug)]
pub enum Unsure {
    /// It cannot be believed now.
    Behind,
    Failed(Failed),
}

impl From<DbError> for Unsure {
    fn from(error: DbError) -> Self {
        Self::Failed(error.into())
    }
}

/// Whoever resets a projection or puts another in its place takes these rows first.
const GENERATION: &str = "SELECT g.active_generation FROM event_projection_group_generations g \
    JOIN event_projection_group_revisions v USING (target_context_name, projection_name) \
    WHERE g.target_context_name = $1 AND g.projection_name = $2 \
      AND g.state = 'active' AND g.rebuilding_generation IS NULL AND v.projection_revision = 1 \
    FOR SHARE OF g, v";

/// Whether it can be believed, before what it says.
const HEALTH: &str = "SELECT EXISTS ( \
      SELECT 1 FROM event_subscription_checkpoints c \
      JOIN event_projection_recovery_markers r \
        ON r.projection_kind = 'subscription' AND r.projection_key = c.checkpoint_key \
      JOIN event_projection_group_revisions v \
        ON v.target_context_name = $1 AND v.projection_name = c.projection_name \
      JOIN event_projection_group_generations g \
        ON g.target_context_name = v.target_context_name AND g.projection_name = v.projection_name \
      WHERE c.checkpoint_key = $3 AND c.projection_name = $2 AND c.source_context_name = $1 \
        AND c.subscription_version = 1 \
        AND (c.last_global_position >= $4 OR NOT EXISTS ( \
          SELECT 1 FROM event_store_events e \
          WHERE e.global_position > c.last_global_position AND e.global_position <= $4 \
            AND e.event_type = ANY($5))) \
        AND r.last_global_position >= c.last_global_position \
        AND v.projection_revision = 1 AND g.state = 'active' AND g.rebuilding_generation IS NULL \
    ) AND NOT EXISTS ( \
      SELECT 1 FROM event_projection_poison_events \
      WHERE projection_key = $3 AND global_position <= $4 AND state <> 'resolved' \
    ) AND NOT EXISTS ( \
      SELECT 1 FROM event_projection_blocked_streams \
      WHERE projection_key = $3 AND first_blocked_global_position <= $4 AND state <> 'resolved' \
    ) AND NOT EXISTS ( \
      SELECT 1 FROM event_subscription_applications \
      WHERE projection_key = $3 AND global_position <= $4 AND status <> 'applied' \
    ) AS healthy, ";

/// A question to a projection that reads the events of this context alone, in its first revision.
pub struct Asked {
    pub projection: &'static str,
    /// The events it handles.
    pub events: &'static [&'static str],
    /// One text for each row. Its parameters begin at `$6`.
    pub sql: &'static str,
}

const CONSENT_EVENTS: &[&str] = &["identity.consent.recorded", "identity.consent.withdrawn"];

/// Which consent counts now for a person in an account and a policy.
pub const PERSONAL_CONSENT: Asked = Asked {
    projection: "identity-consent-projection",
    events: CONSENT_EVENTS,
    sql: "SELECT consent_id FROM identity_consents \
        WHERE subject_type = 'user' AND user_id = $6 AND account_id = $7 AND policy_key = $8 \
        ORDER BY recorded_at DESC, consent_id DESC LIMIT 1",
};

/// And for an account.
pub const SHARED_CONSENT: Asked = Asked {
    projection: "identity-consent-current-state-projection",
    events: CONSENT_EVENTS,
    sql: "SELECT consent_id FROM identity_consent_current_states \
        WHERE subject_type = $6 AND subject_id = $7 AND policy_key = $8",
};

/// How many owners an account has.
pub const OWNERS: Asked = Asked {
    projection: "identity-membership-projection",
    events: &[
        members::GRANTED,
        members::ROLE_CHANGED,
        members::REVOKED,
        members::REINSTATED,
    ],
    sql: "SELECT count(*)::text FROM identity_memberships \
        WHERE account_id = $6 AND role_key = 'owner' AND status = 'active'",
};

/// What it says, in the open transaction of a change.
pub async fn ask(
    session: &mut Session,
    asked: &Asked,
    about: &[&str],
) -> Result<Vec<String>, Unsure> {
    let head = head(session).await?;
    let group = [
        (&NAME as _, Type::TEXT),
        (&asked.projection as _, Type::TEXT),
    ];
    if session.query(GENERATION, &group).await?.len() != 1 {
        return Err(Unsure::Behind);
    }
    let checkpoint = format!("{}:{NAME}:v1", asked.projection);
    let sql = format!("{HEALTH} ARRAY({}) AS told", asked.sql);
    let mut params = Vec::from(group);
    params.push((&checkpoint, Type::TEXT));
    params.push((&head, Type::INT8));
    params.push((&asked.events, Type::TEXT_ARRAY));
    for text in about {
        params.push((text, Type::TEXT));
    }
    let rows = session.query(&sql, &params).await?;
    let row = rows.first().ok_or(Unsure::Behind)?;
    if !column::<bool>(row, 0)? {
        return Err(Unsure::Behind);
    }
    Ok(column(row, 1)?)
}

/// Which consent counts now, for what `consents::about` says of one and the account it was given in.
pub async fn current_consent(
    session: &mut Session,
    [sort, subject, policy]: [&str; 3],
    account: &str,
) -> Result<Vec<String>, Unsure> {
    if sort == FOR_USER {
        ask(session, &PERSONAL_CONSENT, &[subject, account, policy]).await
    } else {
        ask(session, &SHARED_CONSENT, &[sort, subject, policy]).await
    }
}

/// How many active owners an account has.
pub async fn owners_of(session: &mut Session, account: &str) -> Result<u64, Unsure> {
    let told = ask(session, &OWNERS, &[account]).await?;
    let count = told.first().and_then(|count| count.parse().ok());
    count.ok_or(Unsure::Behind)
}

/// Where the events end now. Nobody appends while that is looked at, so it is done in a savepoint, whose end
/// lets them go on.
async fn head(session: &mut Session) -> Result<i64, Unsure> {
    const BEGIN: &str = "SAVEPOINT identity_head; SET LOCAL statement_timeout = '2s'";
    const END: &str = "ROLLBACK TO SAVEPOINT identity_head; RELEASE SAVEPOINT identity_head";
    session.batch(BEGIN).await?;
    let asked = &mut *session;
    // It owns what it asks, or the compiler does not see that a request may move between threads.
    let head = read_gap_safe_event_store_head(|sql: &str, fence: i64, table: &str| {
        let (session, sql, table) = (asked, sql.to_owned(), table.to_owned());
        async move {
            let params = [(&fence as _, Type::INT8), (&table as _, Type::TEXT)];
            let rows = session.query(&sql, &params).await?;
            rows.first().map_or(Ok(None), |row| column(row, 0))
        }
    });
    let unknown = |_| Unsure::Failed(Failed("the end of the events cannot be told".into()));
    let head = head.await.map_err(unknown)?;
    session.batch(END).await?;
    Ok(head.global_position())
}
