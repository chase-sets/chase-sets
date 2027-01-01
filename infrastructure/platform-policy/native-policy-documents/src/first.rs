//! The document a policy begins with, which each bootstrap makes sure of: `createPolicyDocumentUnlessStored` of
//! `replacement.ts`, and the look before it that every seed of such a policy has.

use crate::{
    CHANGED, CREATED, Change, Definition, Maker, REVISED, Stop, body::Window, change,
    instant::instant, rows,
};
use chase_sets_api_mounts::{Caller, Commits, Failed};
use chase_sets_event_store::{Param, Pool, Type};
use serde_json::Value;

/// Whether a policy has a document in force, or a stored change that its pages do not have yet: what is in force is
/// not known then. Documents of earlier releases have ids nobody can foresee, so a free id alone proves nothing.
const IS_SETTLED: &str = "\
SELECT 1 FROM platform_policy_documents WHERE policy_key = $1 AND status = 'active' \
UNION ALL \
SELECT 1 FROM event_store_events AS stored \
WHERE stored.event_type IN ($2, $3) AND stored.payload->>'policyKey' = $1 AND NOT EXISTS \
  (SELECT 1 FROM platform_policy_document_history AS shown WHERE shown.event_id = stored.event_id) \
LIMIT 1";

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

/// Makes each document whose policy has none in force, and says how many it made. Where the pages are behind, or
/// another run was first, it makes none: one is stored already, which may be out of force by now.
pub async fn make_sure(db: &Pool, all: &[First], author: Author) -> Result<usize, Failed> {
    let maker = Maker::new(&author.into(), None, Commits::default());
    let mut made = 0;
    for first in all {
        let key = first.policy.key;
        let of: [Param<'_>; 3] = [
            (&key, Type::TEXT),
            (&CREATED, Type::TEXT),
            (&REVISED, Type::TEXT),
        ];
        if !rows(db, IS_SETTLED, &of).await?.is_empty() {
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
            Err(Stop::Refused(why)) if why == CHANGED => {}
            Err(Stop::Refused(why)) => return Err(Failed(format!("{key}: {why}"))),
            Err(Stop::Overtaken) => return Err(Failed(format!("{key}: another writer was first"))),
            Err(Stop::Failed(failed)) => return Err(failed),
        }
    }
    Ok(made)
}
