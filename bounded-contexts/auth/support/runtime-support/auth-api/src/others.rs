//! Ending every sign-in of a person but one, or every one from before a time: `features/sign-in/api/other-sign-ins.ts`.
//!
//! None of them lets anybody in from the moment a change to how they sign in is stored, because `stop` is part of
//! that transaction. Their streams end after it. A sign-in the old way that is stored later ends itself.

use crate::changes::{Changes, Command, Ended, Refused, late};
use chase_sets_api_mounts::rows::{self, Bind};
use chase_sets_event_store::{Session, Type, column};

/// `consumeAccountSelectionTokensForUser`: sign-ins for which no account is chosen yet.
const VOID: &str = "UPDATE identity_account_selection_tokens SET consumed_at = now() \
    WHERE user_id = $1 AND consumed_at IS NULL \
        AND ($2::text::timestamptz IS NULL OR created_at <= $2::text::timestamptz)";
/// `listOtherLiveSessionIds`. One that the projection has not reached yet is found by its first event, and one that
/// `stop` cut short by when it would have ended.
const OTHERS: &str = "SELECT tokens.session_id FROM identity_session_tokens AS tokens \
    LEFT JOIN identity_sessions AS sessions ON sessions.session_id = tokens.session_id \
    LEFT JOIN event_store_events AS started ON sessions.session_id IS NULL \
        AND started.stream_id = 'auth.session-' || tokens.session_id AND started.stream_version = 1 \
    WHERE GREATEST(tokens.expires_at, sessions.expires_at, \
            (started.payload->>'expiresAt')::timestamptz) > now() \
        AND ($2::text IS NULL OR tokens.session_id <> $2) \
        AND ($3::text::timestamptz IS NULL OR tokens.created_at <= $3::text::timestamptz) \
        AND COALESCE(sessions.user_id, started.payload->>'userId') = $1 \
        AND COALESCE(sessions.status, 'active') = 'active' \
    ORDER BY tokens.session_id";

/// `stopOtherSignIns`
const STOP: &str = "UPDATE identity_session_tokens \
    SET expires_at = LEAST(expires_at, now()), updated_at = now() WHERE session_id = ANY($1)";

/// Lets nobody in any more by what they had for another sign-in than `but`, in the transaction of the change.
pub async fn stop(session: &mut Session, user: &str, but: &str) -> Result<(), Ended> {
    let anytime = None::<&str>;
    let of = [(&user as _, Type::TEXT), (&anytime as _, Type::TEXT)];
    session.execute(VOID, &of).await.map_err(late)?;
    let of = [
        (&user as _, Type::TEXT),
        (&but as _, Type::TEXT),
        (&anytime as _, Type::TEXT),
    ];
    let others = session.query(OTHERS, &of).await.map_err(late)?;
    let others = others.iter().map(|row| column::<String>(row, 0));
    let others = others.collect::<Result<Vec<_>, _>>()?;
    let of = [(&others as _, Type::TEXT_ARRAY)];
    session.execute(STOP, &of).await.map_err(late)?;
    Ok(())
}

/// Which of them end.
#[derive(Clone, Copy)]
pub enum Which<'a> {
    /// All but this one, and every choice that is not made yet.
    But(&'a str),
    /// All that began by then.
    Before(&'a str),
}

/// How many there were. All are tried before the first that could not be ended is told.
pub async fn end(changes: &Changes<'_>, user: &str, which: Which<'_>) -> Result<usize, Ended> {
    let (but, before) = match which {
        Which::But(session) => (Some(session), None),
        Which::Before(time) => (None, Some(time)),
    };
    rows::all(changes.db, VOID, &[Bind::Text(user), Bind::Maybe(before)]).await?;
    let of = [Bind::Text(user), Bind::Maybe(but), Bind::Maybe(before)];
    let others = rows::all(changes.db, OTHERS, &of).await?;
    let mut failed = None;
    for other in &others {
        let id = other.get("session_id").and_then(|id| id.as_str());
        let id = id.ok_or_else(rows::unread)?;
        match changes.carry_out(id, Command::Revoke).await {
            // It was over in the meantime, so it lets nobody in.
            Ok(_) | Err(Ended::Refused(Refused::NotActive)) => {}
            Err(why) => {
                failed.get_or_insert(why);
            }
        }
    }
    failed.map_or(Ok(others.len()), Err)
}
