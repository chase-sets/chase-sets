//! The document a policy begins with, which each bootstrap makes sure of: `createFirstPolicyDocument` of
//! `replacement.ts`, for a policy of which nothing was ever stored.

use crate::{
    CHANGED, CREATED, Change, Definition, Maker, REVISED, Stop, body::Window, change,
    instant::instant, rows,
};
use chase_sets_api_mounts::{Caller, Commits, Failed};
use chase_sets_event_store::{Param, Pool, Type};
use serde_json::Value;

/// Whether anything was ever stored of a policy. The pages can be behind, and documents of earlier releases have ids
/// that nobody can foresee, so neither an empty page nor a free id says that there is none.
const WAS_MADE: &str = "\
SELECT 1 FROM event_store_events WHERE event_type IN ($2, $3) AND payload->>'policyKey' = $1 LIMIT 1";

/// `hasStoredPolicyDocument`.
async fn was_made(db: &Pool, key: &str) -> Result<bool, Failed> {
    let of: [Param<'_>; 3] = [
        (&key, Type::TEXT),
        (&CREATED, Type::TEXT),
        (&REVISED, Type::TEXT),
    ];
    Ok(!rows(db, WAS_MADE, &of).await?.is_empty())
}

/// What a context's own code says of a policy, as a document in force from one day on.
pub struct First {
    pub policy: Definition,
    pub value: Value,
    pub from: &'static str,
}

/// Who a context says has made it.
#[derive(Clone, Copy, Debug)]
pub struct Author {
    pub tenant: &'static str,
    pub user: &'static str,
    pub account: &'static str,
}

impl From<Author> for Caller {
    fn from(author: Author) -> Self {
        Self {
            tenant_id: author.tenant.into(),
            user_id: author.user.into(),
            account_id: author.account.into(),
            permissions: Vec::new(),
        }
    }
}

/// Makes each document of whose policy nothing is stored, and says how many it made. One that was taken out of force
/// since, or was only drafted, stays out.
pub async fn make_sure(db: &Pool, all: &[First], author: Author) -> Result<usize, Failed> {
    let maker = Maker::new(&author.into(), None, Commits::default());
    let mut made = 0;
    for first in all {
        let key = first.policy.key;
        if was_made(db, key).await? {
            continue;
        }
        let begins =
            instant(first.from).ok_or_else(|| Failed(format!("{key} begins at no time")))?;
        let window = Window {
            from: first.from.into(),
            until: None,
            begins,
            ends: None,
        };
        let to = Change {
            is_active: true,
            window: &window,
            value: &first.value,
        };
        match change(db, first.policy, None, &to, &maker).await {
            Ok(_) => made += 1,
            Err(Stop::Failed(failed)) => return Err(failed),
            Err(Stop::Refused(why)) if why != CHANGED => {
                return Err(Failed(format!("{key}: {why}")));
            }
            // Another writer was first. The store says the same of a lock that took too long and of a statement that
            // was cancelled, and then nobody has stored a document.
            Err(Stop::Refused(_) | Stop::Overtaken) => {
                if !was_made(db, key).await? {
                    return Err(Failed(format!("{key}: not stored, and by nobody else")));
                }
            }
        }
    }
    Ok(made)
}
