//! `POST /items/{id}/detach-promotion-target-references`: an operator takes keys from an item, so
//! that another one can have them. `features/catalog-items/api/route.ts`. Agents ask for the same by a tool.

use crate::store::{Catalog, Fault};
use chase_sets_api_mounts::Body;
use chase_sets_catalog_api::{
    Refused,
    requests::{Stop, any, id},
};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::{
    Refusal,
    detach::{Kept, detach},
    keys::Key,
};
use chase_sets_event_store::{Context, Pool, Stored};
use serde_json::{Value, json};

const MOST: usize = 50;
const NO_LIST: &str = "Send a list of at most 50 references to release.";
const NO_KEY: &str =
    "A reference needs a level of item or product, a provider key and an external key.";

pub struct Asked {
    pub item: String,
    pub keys: Vec<Key>,
}

/// Why nothing was taken.
#[derive(Debug)]
pub enum Undone {
    Kept(Kept),
    /// What is stored allows no decision.
    Unread(Refusal),
    Stopped(Stop),
}

impl From<Fault> for Undone {
    fn from(fault: Fault) -> Self {
        match fault {
            Fault::Refused(refusal) => Self::Unread(refusal),
            fault => Self::Stopped(fault.into()),
        }
    }
}

impl From<Stop> for Undone {
    fn from(stop: Stop) -> Self {
        Self::Stopped(stop)
    }
}

/// What the route tells.
impl From<Undone> for Stop {
    fn from(undone: Undone) -> Self {
        match undone {
            Undone::Kept(kept) => told(kept).into(),
            Undone::Unread(refusal) => Fault::Refused(refusal).into(),
            Undone::Stopped(stop) => stop,
        }
    }
}

impl Asked {
    pub async fn read(item: &str, body: Body) -> Result<Self, Stop> {
        let item = id(Some(item), "cat", "itemId")?;
        let sent = any(body).await?.unwrap_or_default();
        let keys = keys(&sent)?;
        Ok(Self { item, keys })
    }
}

/// The keys as every other reader of them writes them. One of nothing but blanks is none.
fn keys(sent: &Value) -> Result<Vec<Key>, Refused> {
    let sent = sent.get("references").and_then(Value::as_array);
    let sent = sent.filter(|sent| sent.len() <= MOST);
    let sent = sent.ok_or_else(|| Refused(NO_LIST.into()))?;
    let key = |sent| {
        let key = Key::read(sent).and_then(|key| key.canonical()).ok();
        let key = key.filter(|key| !matches!(key, Key::Member(_)));
        key.ok_or_else(|| Refused(NO_KEY.into()))
    };
    sent.iter().map(key).collect()
}

/// `DETACH_REFUSALS`, and what the item itself refuses.
fn told(kept: Kept) -> Refused {
    let told = match kept {
        Kept::Unknown => "This Catalog Item does not exist, so nothing was released.",
        Kept::Elsewhere => {
            "Imports count this reference as another Catalog Item's, so nothing was released. Use Unlink to take it off this item."
        }
        Kept::Unfinished => {
            "An import started writing this Catalog Item and did not finish, so nothing was released. Run that import again, then try again."
        }
        Kept::Refused(words) => return Refused(words),
    };
    Refused(told.into())
}

/// The answer, and what was stored for it.
pub async fn carry_out(
    db: &Pool,
    context: &Context,
    Asked { item, keys }: &Asked,
) -> Result<(Value, Vec<Stored>), Undone> {
    let mut catalog = Catalog::open(db).await?;
    let operation = catalog.operation().await?;
    let taken = detach(&mut catalog, item, keys, &operation).await?;
    let taken = taken.map_err(Undone::Kept)?;
    let stored = match taken.writes.as_slice() {
        [] => Vec::new(),
        writes => catalog.write(context, writes).await?,
    };
    let told = |keys: &[Key]| Value::from_iter(keys.iter().map(Key::value));
    let (detached, unlinked) = (told(&taken.detached), told(&taken.unlinked));
    let answer = json!({ "itemId": item, "detached": detached, "unlinked": unlinked });
    Ok((answer, stored))
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// What a caller is told of each reason that has words of its own.
    pub fn refusals() -> Vec<String> {
        let all = [Kept::Unknown, Kept::Elsewhere, Kept::Unfinished];
        let mut all: Vec<_> = all.into_iter().map(|kept| told(kept).0).collect();
        all.extend([NO_LIST.to_owned(), NO_KEY.to_owned()]);
        all
    }

    fn refused(sent: Value) -> String {
        keys(&sent).unwrap_err().0
    }

    #[test]
    fn a_list_of_keys_is_read_as_the_index_has_them() {
        let one = json!({ "level": "item", "providerKey": " TCGdex", "externalKey": "Base-1 " });
        let read = keys(&json!({ "references": [one, one] })).unwrap();
        let value = json!({ "level": "item", "providerKey": "tcgdex", "externalKey": "base-1" });
        assert_eq!(
            read.iter().map(Key::value).collect::<Vec<_>>(),
            [value.clone(), value]
        );
        assert!(keys(&json!({ "references": [] })).unwrap().is_empty());
        assert!(keys(&json!({ "references": vec![one; MOST] })).is_ok());
    }

    #[test]
    fn anything_else_is_told_what_is_missing() {
        for none in [
            json!(null),
            json!([]),
            json!({}),
            json!({ "references": {} }),
        ] {
            assert_eq!(refused(none), NO_LIST);
        }
        let key = |level: &str, external: &str| json!({ "level": level, "providerKey": "p", "externalKey": external });
        assert_eq!(
            refused(json!({ "references": vec![key("item", "a"); MOST + 1] })),
            NO_LIST
        );
        let mut more = key("item", "a");
        more["more"] = 1.into();
        for none in [
            json!(null),
            json!("item"),
            key("other", "a"),
            key("item", ""),
            key("product", " "),
            key("item", &"a".repeat(2049)),
            more,
            json!({ "level": "member", "observationId": "obs_1" }),
        ] {
            assert_eq!(refused(json!({ "references": [none] })), NO_KEY);
        }
    }
}
