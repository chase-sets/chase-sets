//! Ending every sign-in of a person but one, or every one from before a time: `features/sign-in/api/other-sign-ins.ts`.
//!
//! It is only called once a change to how they sign in is stored. A sign-in the old way that was done before is
//! found here, and a later one ends itself.

use crate::changes::{Changes, Command, Ended, Refused};
use chase_sets_api_mounts::rows::{self, Bind};

/// `consumeAccountSelectionTokensForUser`: sign-ins for which no account is chosen yet.
const VOID: &str = "UPDATE identity_account_selection_tokens SET consumed_at = now() \
    WHERE user_id = $1 AND consumed_at IS NULL \
        AND ($2::text::timestamptz IS NULL OR created_at <= $2::text::timestamptz)";
/// `listOtherLiveSessionIds`. One that the projection has not reached yet is found by its first event.
const OTHERS: &str = "SELECT tokens.session_id FROM identity_session_tokens AS tokens \
    LEFT JOIN identity_sessions AS sessions ON sessions.session_id = tokens.session_id \
    LEFT JOIN event_store_events AS started ON sessions.session_id IS NULL \
        AND started.stream_id = 'auth.session-' || tokens.session_id AND started.stream_version = 1 \
    WHERE tokens.expires_at > now() AND ($2::text IS NULL OR tokens.session_id <> $2) \
        AND ($3::text::timestamptz IS NULL OR tokens.created_at <= $3::text::timestamptz) \
        AND COALESCE(sessions.user_id, started.payload->>'userId') = $1 \
        AND COALESCE(sessions.status, 'active') = 'active' \
    ORDER BY tokens.session_id";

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
