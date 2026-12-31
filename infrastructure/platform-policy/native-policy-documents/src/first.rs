//! The document a policy begins with, which each bootstrap makes sure of: `createPolicyDocumentUnlessStored` of
//! `replacement.ts`, and the look before it that every seed of such a policy has.

use crate::{
    CHANGED, Change, Definition, Maker, Stop, body::Window, change, instant::instant, rows,
};
use chase_sets_api_mounts::{Caller, Commits, Failed};
use chase_sets_event_store::{Pool, Type};
use serde_json::Value;

const HAS_ONE: &str = "\
SELECT document_id FROM platform_policy_documents WHERE policy_key = $1 AND status = 'active' LIMIT 1";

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

/// Makes each document whose policy has none in force, and says how many it made. The table can be behind: then the
/// id is taken, and the document is there already.
pub async fn make_sure(db: &Pool, all: &[First], author: Author) -> Result<usize, Failed> {
    let maker = Maker::new(&author.into(), None, Commits::default());
    let mut made = 0;
    for first in all {
        let key = first.policy.key;
        if !rows(db, HAS_ONE, &[(&key, Type::TEXT)]).await?.is_empty() {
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
