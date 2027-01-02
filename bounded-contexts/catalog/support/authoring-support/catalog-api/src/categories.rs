//! Categories: where an item is found, each under at most one other. `features/categories`.

use crate::{
    Refused, Stop,
    authored::{Command, Events, Kind, Written, events, paths},
    command::{Commands, Status},
    first_records::Begun,
    must, sent,
    table::Table,
    text, uses,
};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::collections::{BTreeSet, HashMap};

paths!("/api/catalog/categories");
pub const PREVIEW: &str = "/api/catalog/categories/bulk-lifecycle/preview";
pub const CONFIRM: &str = "/api/catalog/categories/bulk-lifecycle/confirm";
pub const NOT_FOUND: &str = "Category not found.";
/// What a Category says about marketplaces, such as eBay's name for its game.
const FACTS: &str = "marketplaceFacts";
/// `getCategoryItemCounts`
const ITEM_COUNTS: &str = "SELECT membership.category_id, COUNT(*)::integer AS item_count FROM catalog_items AS item CROSS JOIN LATERAL jsonb_array_elements_text(item.category_ids) AS membership(category_id) WHERE item.category_ids ?| $1::text[] AND membership.category_id = ANY($1::text[]) GROUP BY membership.category_id";
/// In UTF-16 units.
const GAME_NAME: usize = 80;

pub static TABLE: Table = Table {
    name: "catalog_admin_category_list_pages",
    detail: Some("catalog_admin_category_detail_pages"),
    id: "category_id",
    plural: "Categories",
    begin: ("publish", "published"),
    drafts_end: true,
    order: "display_order ASC, key ASC, category_id ASC",
    searched: &["key", "name"],
    equal: &[("parent_category_id", "parentCategoryId")],
    flags: &[],
    more: |filter, asked| match asked("hierarchy").as_deref() {
        Some("root") => filter.when("parent_category_id IS NULL"),
        Some("child") => filter.when("parent_category_id IS NOT NULL"),
        _ => {}
    },
};

/// `categorySnapshot`: Categories as agents are told of them, each with how many items are in it.
pub async fn snapshots(db: &Pool, stored: &[Value]) -> Result<Vec<Value>, Failed> {
    let ids = stored.iter().map(|row| row["category_id"].as_str());
    let ids: Vec<&str> = ids.collect::<Option<_>>().ok_or_else(rows::unread)?;
    let counts = match ids.is_empty() {
        true => Vec::new(),
        false => rows::all(db, ITEM_COUNTS, &[Bind::Texts(&ids)]).await?,
    };
    let counts: HashMap<&str, &Value> = counts
        .iter()
        .filter_map(|row| Some((row["category_id"].as_str()?, &row["item_count"])))
        .collect();
    let told = stored.iter().zip(ids).map(|(row, id)| {
        json!({
            "id": id,
            "key": row["key"],
            "name": row["name"],
            "description": row["description"],
            "status": row["status"],
            "itemCount": counts.get(id).map_or_else(|| json!(0), |count| (*count).clone()),
            "nameI18n": row["name_i18n"],
            "descriptionI18n": row["description_i18n"],
            "parentCategoryId": row["parent_category_id"],
            "parentCategory": row["parent_category"],
            "displayOrder": row["display_order"],
            "marketplaceFacts": row["marketplace_facts"],
            "updatedAt": row["updated_at"],
        })
    });
    Ok(told.collect())
}

#[derive(Clone, Debug)]
pub struct Category {
    key: String,
    name: Value,
    description: Value,
    parent: Option<String>,
    /// As it was sent. One that is not there or is null is None.
    display_order: Option<Value>,
    /// None when nothing is said about them.
    facts: Option<Value>,
}

impl Begun for Written<Category> {}

impl Kind for Category {
    const ALL: &'static str = ALL;
    const EVENTS: Events = events!("catalog.category");
    const ID: (&'static str, &'static str) = ("ctg", "categoryId");
    const ONE: &'static str = "Category";
    const MANY: &'static str = "categories";
    const MEMBERS: &'static [&'static str] = &[
        "id",
        "key",
        "name",
        "description",
        "status",
        "parentCategoryId",
        "displayOrder",
        FACTS,
    ];
    const DRAFTS_END: bool = true;

    /// One made without marketplace facts has none, and a revision that names none keeps them.
    fn unsaid(said: &mut Map<String, Value>, before: Option<&Map<String, Value>>) {
        if said.get(FACTS).is_none_or(Value::is_null) {
            let kept = before.and_then(|before| before.get(FACTS)).cloned();
            said.insert(FACTS.into(), kept.unwrap_or_else(|| json!({})));
        }
    }

    fn sent(body: &Value) -> Result<Self, Refused> {
        let name = text::localized(body.get("name"))?;
        let description = text::localized(body.get("description"))?;
        let parent = sent::given(body, "parentCategoryId").filter(|given| *given != "");
        let parent = parent.map(|given| sent::id(given.as_str(), "ctg", "parentCategoryId"));
        Ok(Self {
            parent: parent.transpose()?,
            key: sent::text(body, "key")?,
            name,
            description,
            display_order: sent::given(body, "displayOrder").cloned(),
            facts: body.get(FACTS).map(facts).transpose()?,
        })
    }

    /// `assertParentIsAnother`
    fn suits(&self, id: &str) -> Result<(), Refused> {
        let is_another = self.parent.as_deref() != Some(id);
        must(is_another, "A Category cannot be its own parent.")
    }

    /// A draft is archived while nothing published uses it.
    ///
    /// `assertParentIsNotBelow`: what a Category is under is read from its own stream, so every
    /// stored change counts, whatever the read models have applied. Two changes made at the same
    /// moment do not see each other, and can still close a loop.
    async fn check(
        commands: &Commands<'_>,
        id: &str,
        now: Option<&Written<Self>>,
        command: &Command<Self>,
    ) -> Result<(), Stop> {
        let about = match (command, now) {
            (Command::Create(_, about) | Command::Revise(about), _) => about,
            (Command::Archive, Some(now)) if now.status == Status::Draft => {
                return uses::none(commands.db, uses::CATEGORY, &now.id).await;
            }
            _ => return Ok(()),
        };
        // One that is its own parent is for `suits` to refuse.
        let mut above = about.parent.clone().filter(|parent| parent != id);
        let mut walked = BTreeSet::new();
        while let Some(parent) = above.filter(|parent| !walked.contains(parent)) {
            must(
                parent != id,
                "The parent you chose is already below this Category. Choose another parent, or none.",
            )?;
            let stream = format!("{}-{parent}", Self::EVENTS.stream);
            let seen = commands.look::<Written<Self>>(&stream).await?;
            let next = seen.now.map(|now| now.text("parentCategoryId").to_owned());
            above = next.filter(|next| !next.is_empty());
            walked.insert(parent);
        }
        Ok(())
    }

    /// A revision that names no place in the order keeps the one there is. A new Category says
    /// nothing of marketplaces when there is nothing to say.
    fn payload(self, now: Option<&Written<Self>>) -> Result<Value, Refused> {
        let place = self.display_order.as_ref().map(place).transpose()?;
        let place = match (place, now) {
            (Some(place), _) => Some(place.into()),
            (None, Some(now)) => now.said("displayOrder").cloned(),
            (None, None) => Some(0.into()),
        };
        let mut payload = json!({
            "key": self.key,
            "name": text::with_english(self.name)?,
            "description": self.description,
            "parentCategoryId": self.parent,
        });
        if let Some(place) = place {
            payload["displayOrder"] = place;
        }
        let is_new = now.is_none();
        if let Some(facts) = self.facts.filter(|facts| !is_new || *facts != json!({})) {
            payload[FACTS] = facts;
        }
        Ok(payload)
    }
}

/// `normalizeCategoryMarketplaceFacts`
fn facts(sent: &Value) -> Result<Value, Refused> {
    let known = |sent: &Value, name: &str, only: &str| {
        let told = format!("{name} must be an object.");
        let members = sent.as_object().ok_or(Refused(told))?;
        let is_known = members.keys().all(|key| key == only);
        must(is_known, &format!("{name} has an unknown field."))
    };
    known(sent, "marketplaceFacts", "ebay")?;
    let Some(ebay) = sent.get("ebay") else {
        return Ok(json!({}));
    };
    known(ebay, "marketplaceFacts.ebay", "gameName")?;
    let name = ebay.get("gameName").and_then(Value::as_str);
    let told = "marketplaceFacts.ebay.gameName must be text.";
    let name = js::trim(name.ok_or_else(|| Refused(told.into()))?);
    let fits = (1..=GAME_NAME).contains(&js::length(name));
    must(
        fits,
        &format!("eBay game name must be 1-{GAME_NAME} characters."),
    )?;
    Ok(json!({ "ebay": { "gameName": name } }))
}

/// `categoryDisplayOrder`
fn place(sent: &Value) -> Result<i32, Refused> {
    let place = sent.as_f64().unwrap_or(f64::NAN);
    let is_one =
        place.fract() == 0.0 && (f64::from(i32::MIN)..=f64::from(i32::MAX)).contains(&place);
    must(
        is_one,
        "displayOrder must be a whole number between -2147483648 and 2147483647.",
    )?;
    Ok(place as i32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::authored::tests::{Life, lives};

    fn sent(more: Value) -> Result<Category, Refused> {
        let mut body =
            json!({ "key": " Singles ", "name": "Singles", "parentCategoryId": " ctg_0 " });
        let more = more.as_object().unwrap().clone();
        body.as_object_mut().unwrap().extend(more);
        Category::sent(&body)
    }

    #[test]
    fn a_category_goes_from_draft_to_archived() {
        lives(sent(json!({})).unwrap());
    }

    #[test]
    fn a_category_is_answered_as_it_was_written() {
        let mut life = Life::<Category>(None);
        let create = Command::Create("ctg_1".into(), sent(json!({})).unwrap());
        let created = life.does(create).unwrap();
        assert_eq!(created["displayOrder"], 0);
        assert_eq!(created.get(FACTS), None);
        assert_eq!(
            life.told(),
            r#"{"id":"ctg_1","key":"Singles","name":{"defaultLocale":"en","values":{"en":"Singles"}},"description":{"defaultLocale":"en","values":{}},"status":"draft","parentCategoryId":"ctg_0","displayOrder":0,"marketplaceFacts":{}}"#
        );
    }

    #[test]
    fn a_category_keeps_what_ebay_calls_its_game_until_it_is_told_otherwise() {
        let named = |name: &str| json!({ "ebay": { "gameName": name } });
        let with = |facts: Value| sent(json!({ FACTS: facts })).unwrap();
        let mut life = Life::<Category>(None);
        let create = Command::Create("ctg_1".into(), with(named(" Flesh and Blood\n")));
        let created = life.does(create).unwrap();
        assert_eq!(created[FACTS], named("Flesh and Blood"));
        // One that says nothing of it keeps it, and its event does not repeat it.
        let next = sent(json!({})).unwrap();
        let revised = life.does(Command::Revise(next)).unwrap();
        assert_eq!(revised.get(FACTS), None);
        let told = r#""marketplaceFacts":{"ebay":{"gameName":"Flesh and Blood"}}}"#;
        assert!(life.told().ends_with(told), "{}", life.told());
        let cleared = life.does(Command::Revise(with(json!({})))).unwrap();
        assert_eq!(cleared[FACTS], json!({}));
        assert!(life.told().ends_with(r#""marketplaceFacts":{}}"#));
        let mut other = Life::<Category>(None);
        let created = other.does(Command::Create("ctg_2".into(), with(json!({}))));
        assert_eq!(created.unwrap().get(FACTS), None);
    }

    #[test]
    fn marketplace_facts_are_ebays_name_for_the_game_and_nothing_else() {
        let named = |name: &str| json!({ "ebay": { "gameName": name } });
        for name in ["a".repeat(80), "\u{1f409}".repeat(40)] {
            assert_eq!(facts(&named(&name)), Ok(named(&name)));
        }
        let size = "eBay game name must be 1-80 characters.";
        let text = "marketplaceFacts.ebay.gameName must be text.";
        for (given, told) in [
            (json!(null), "marketplaceFacts must be an object."),
            (json!([]), "marketplaceFacts must be an object."),
            (json!("eBay"), "marketplaceFacts must be an object."),
            (
                json!({ "ebay": 1, "tcgplayer": {} }),
                "marketplaceFacts has an unknown field.",
            ),
            (
                json!({ "ebay": null }),
                "marketplaceFacts.ebay must be an object.",
            ),
            (
                json!({ "ebay": { "gameName": "a", "game": "b" } }),
                "marketplaceFacts.ebay has an unknown field.",
            ),
            (json!({ "ebay": {} }), text),
            (json!({ "ebay": { "gameName": 1 } }), text),
            (named(" \u{feff}"), size),
            (named(&"a".repeat(81)), size),
            (named(&"\u{1f409}".repeat(41)), size),
        ] {
            assert_eq!(facts(&given), Err(Refused(told.into())), "{given}");
        }
    }

    #[test]
    fn a_revision_keeps_the_place_nobody_names_and_not_the_parent() {
        let mut life = Life::<Category>(None);
        let first = sent(json!({ "displayOrder": 7.0 })).unwrap();
        life.does(Command::Create("ctg_1".into(), first)).unwrap();
        let next = sent(json!({ "displayOrder": null, "parentCategoryId": "" })).unwrap();
        let revised = life.does(Command::Revise(next)).unwrap();
        assert_eq!(revised["displayOrder"].to_string(), "7");
        assert_eq!(revised["parentCategoryId"], Value::Null);
        let next = sent(json!({ "displayOrder": -1 })).unwrap();
        let revised = life.does(Command::Revise(next)).unwrap();
        assert_eq!(revised["displayOrder"], -1);
    }

    #[test]
    fn a_place_is_a_whole_number_of_32_bits() {
        assert_eq!(place(&json!(i32::MAX)), Ok(i32::MAX));
        assert_eq!(place(&json!(i32::MIN)), Ok(i32::MIN));
        let told = "displayOrder must be a whole number between -2147483648 and 2147483647.";
        for none in [
            json!(1.5),
            json!("1"),
            json!(true),
            json!([]),
            json!(2_147_483_648_i64),
        ] {
            assert_eq!(place(&none), Err(Refused(told.into())), "{none}");
        }
    }

    #[test]
    fn a_parent_is_another_category_or_none() {
        for none in [json!(1), json!("fld_1"), json!(" "), json!(false)] {
            let refused = sent(json!({ "parentCategoryId": none })).unwrap_err();
            assert_eq!(refused.0, "parentCategoryId must start with ctg_.");
        }
        let none = sent(json!({ "parentCategoryId": null })).unwrap();
        assert!(none.parent.is_none());
        // It is looked at before its place in the order is.
        let itself = sent(json!({ "displayOrder": "1" })).unwrap();
        let mut life = Life::<Category>(None);
        let own = "A Category cannot be its own parent.".to_owned();
        let create = Command::Create("ctg_0".into(), itself.clone());
        assert_eq!(life.does(create), Err(own.clone()));
        life.does(Command::Create("ctg_0".into(), none)).unwrap();
        assert_eq!(life.does(Command::Revise(itself.clone())), Err(own));
        for step in [Command::Publish, Command::Deprecate, Command::Archive] {
            life.does(step).unwrap();
        }
        let over = "Archived categories cannot be revised.".to_owned();
        assert_eq!(life.does(Command::Revise(itself)), Err(over));
    }
}
