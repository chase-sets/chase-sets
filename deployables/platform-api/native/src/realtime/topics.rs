//! What a page may listen to, who may, and which contexts tell it: the five contexts' topic manifests and
//! `infrastructure/platform-runtime/realtime-topic-policy.ts`.

use chase_sets_api_mounts::{Caller, Query, Readers};
use chase_sets_projection_runner::js;
use std::collections::BTreeSet;

/// `DEFAULT_MAX_TOPICS_PER_STREAM` and `MAX_TOPIC_LENGTH`
const MOST: usize = 16;
const LONGEST: usize = 160;

/// A context that keeps patches, and what its topics are: these, and those that begin with one of these.
pub struct Keeper {
    pub name: &'static str,
    pub exact: &'static [&'static str],
    pub prefixes: &'static [&'static str],
}

impl Keeper {
    const fn of(
        name: &'static str,
        exact: &'static [&'static str],
        prefixes: &'static [&'static str],
    ) -> Self {
        Self {
            name,
            exact,
            prefixes,
        }
    }

    fn has(&self, topic: &str) -> bool {
        self.exact.contains(&topic) || self.prefixes.iter().any(|kind| topic.starts_with(kind))
    }
}

/// The contexts that keep patches, in their order.
pub static KEEPERS: [Keeper; 5] = [
    Keeper::of("catalog", &[], &["catalog:admin:"]),
    Keeper::of(
        "discovery",
        &[MARKET],
        &["item:", "listing:", "public-account:"],
    ),
    Keeper::of("marketplace", &[], &["account:"]),
    Keeper::of("platform-operations", &[ATTENTION], &[]),
    Keeper::of("pricing", &[], &["item:"]),
];

const MARKET: &str = "public:market";
/// `OPERATIONS_ATTENTION_REALTIME_TOPIC`
const ATTENTION: &str = "platform-operations:admin:operations-attention";
/// `catalogAdminRealtimeSurfaces`
const SURFACES: [&str; 11] = [
    "blueprints",
    "catalog-aliases",
    "catalog-items",
    "categories",
    "components",
    "dimensions",
    "display-templates",
    "fields",
    "reference-records",
    "reference-types",
    "source-observations",
];

/// Whose topic it is, and what its reader has to have.
#[derive(Debug, Eq, PartialEq)]
enum Kind<'a> {
    Public,
    Staff(&'static str),
    Account(&'a str, &'static [&'static str]),
}

/// `TOPIC_ID_PATTERN`
fn is_id(text: &str) -> bool {
    text.len() <= 128
        && text.starts_with(|c: char| c.is_ascii_alphanumeric())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
}

/// None for a topic that no context has.
fn kind(topic: &str) -> Option<Kind<'_>> {
    if topic.len() > LONGEST {
        return None;
    }
    let parts: Vec<&str> = topic.split(':').collect();
    match parts[..] {
        _ if topic == MARKET => Some(Kind::Public),
        _ if topic == ATTENTION => Some(Kind::Staff("projection-operations.view")),
        ["item" | "listing" | "public-account", id] if is_id(id) => Some(Kind::Public),
        ["catalog", "admin", surface] if SURFACES.contains(&surface) => {
            Some(Kind::Staff("catalog.view"))
        }
        ["account", id, page] if is_id(id) => {
            let needed: &[&str] = match page {
                "listings" => &["listings.view"],
                "offers" => &["offers.view"],
                "offer-matches" => &["offers.view", "listings.view"],
                _ => return None,
            };
            Some(Kind::Account(id, needed))
        }
        _ => None,
    }
}

/// What one stream listens to.
#[derive(Debug, Eq, PartialEq)]
pub struct Topics {
    /// In their order, each once.
    pub names: Vec<String>,
    /// The contexts that tell them, in their order.
    pub stores: Vec<&'static str>,
    pub readers: Readers,
}

/// The topics a query names, in their order and each once.
pub fn named(query: &Query) -> BTreeSet<&str> {
    let listed = query.all("topics").flat_map(|topics| topics.split(','));
    let named = query.all("topic").chain(listed).map(js::trim);
    named.filter(|topic| !topic.is_empty()).collect()
}

/// The topics a query asks for. None when there is none or too many, when one does not exist or belongs to
/// the other route, or when the caller may not have it.
pub fn asked(query: &Query, of_account: bool, caller: Option<&Caller>) -> Option<Topics> {
    let names = named(query);
    if names.is_empty() || names.len() > MOST {
        return None;
    }
    let mut needed: Vec<&'static str> = Vec::new();
    for topic in &names {
        match kind(topic)? {
            Kind::Account(id, all) if of_account => {
                caller.filter(|caller| caller.account_id == id)?;
                needed.extend(all);
            }
            Kind::Public if !of_account => {}
            Kind::Staff(permission) if !of_account => needed.push(permission),
            _ => return None,
        }
    }
    if !needed
        .iter()
        .all(|one| caller.is_some_and(|caller| caller.may(one)))
    {
        return None;
    }
    let tells = |keeper: &Keeper| {
        let is_one = names.iter().any(|topic| keeper.has(topic));
        is_one.then_some(keeper.name)
    };
    Some(Topics {
        stores: KEEPERS.iter().filter_map(tells).collect(),
        names: names.into_iter().map(str::to_owned).collect(),
        readers: if needed.is_empty() {
            Readers::Anyone
        } else {
            Readers::WithAll(needed)
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn caller(permissions: &[&'static str]) -> Caller {
        Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: permissions.to_vec(),
        }
    }

    fn found(query: &str, of_account: bool, caller: Option<&Caller>) -> Option<Topics> {
        asked(&Query::parse(Some(query)), of_account, caller)
    }

    #[test]
    fn a_page_has_each_topic_once_and_in_order() {
        let query =
            "topics=public:market,%20,item:cat_1&topic=+item:cat_1+&topic=listing:lst.1&topic=";
        let topics = found(query, false, None).unwrap();
        assert_eq!(
            topics.names,
            ["item:cat_1", "listing:lst.1", "public:market"]
        );
        assert_eq!(topics.stores, ["discovery", "pricing"]);
        assert_eq!(topics.readers, Readers::Anyone);
        let topics = found("topic=public-account:acc_9", false, None).unwrap();
        assert_eq!(topics.stores, ["discovery"]);
    }

    #[test]
    fn topics_that_do_not_exist_and_too_many_are_refused() {
        let many = |count: usize| {
            let all: Vec<String> = (0..count).map(|n| format!("topic=item:c{n}")).collect();
            all.join("&")
        };
        assert!(found(&many(16), false, None).is_some());
        assert!(found(&many(17), false, None).is_none());
        let id = "a".repeat(129);
        for query in [
            "",
            "topic=",
            "topics=,",
            "topic=item:",
            "topic=item:-a",
            "topic=item:a:b",
            "topic=item:%C3%A9",
            &format!("topic=item:{id}"),
            "topic=public:other",
            "topic=item:a&topic=nothing",
            "topic=account:acc_1",
            "topic=account:acc_1:sales",
            "topic=catalog:admin:everything",
        ] {
            let all = caller(&["catalog.view", "listings.view", "offers.view"]);
            assert_eq!(found(query, false, Some(&all)), None, "{query}");
            assert_eq!(found(query, true, Some(&all)), None, "{query}");
        }
        assert!(found(&format!("topic=item:{}", "a".repeat(128)), false, None).is_some());
    }

    #[test]
    fn an_account_s_pages_need_all_their_permissions_and_their_own_route() {
        let matches = "topic=account:acc_1:offer-matches";
        let both = caller(&["listings.view", "offers.view"]);
        let topics = found(matches, true, Some(&both)).unwrap();
        assert_eq!(topics.stores, ["marketplace"]);
        let needed = Readers::WithAll(vec!["offers.view", "listings.view"]);
        assert_eq!(topics.readers, needed);
        assert!(
            found(
                "topic=account:acc_1:offers",
                true,
                Some(&caller(&["offers.view"]))
            )
            .is_some()
        );
        for (query, of_account, caller) in [
            (matches, true, None),
            (matches, true, Some(caller(&["listings.view"]))),
            (matches, true, Some(caller(&["offers.view"]))),
            (matches, false, Some(both.clone())),
            ("topic=account:acc_2:offers", true, Some(both.clone())),
            (
                "topic=account:acc_1:offers&topic=item:a",
                true,
                Some(both.clone()),
            ),
            ("topic=item:a", true, Some(both)),
        ] {
            assert_eq!(found(query, of_account, caller.as_ref()), None, "{query}");
        }
    }

    #[test]
    fn staff_topics_need_their_permission() {
        for (topic, permission, store) in [
            ("catalog:admin:fields", "catalog.view", "catalog"),
            (
                ATTENTION,
                "projection-operations.view",
                "platform-operations",
            ),
        ] {
            let query = format!("topic={topic}");
            let topics = found(&query, false, Some(&caller(&[permission]))).unwrap();
            assert_eq!(topics.stores, [store]);
            assert_eq!(topics.readers, Readers::WithAll(vec![permission]));
            assert_eq!(found(&query, false, Some(&caller(&["orders.view"]))), None);
            assert_eq!(found(&query, false, None), None);
            assert_eq!(found(&query, true, Some(&caller(&[permission]))), None);
        }
    }
}
