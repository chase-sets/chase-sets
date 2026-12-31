//! Categories: where an item is found, each under at most one other. `features/categories`.

use crate::{
    Refused, Stop,
    authored::{Command, Events, Kind, Written, events, paths},
    command::{Commands, Status},
    must, sent,
    table::Table,
    text, uses,
};
use serde_json::{Value, json};
use std::collections::BTreeSet;

paths!("/api/catalog/categories");
pub const PREVIEW: &str = "/api/catalog/categories/bulk-lifecycle/preview";
pub const CONFIRM: &str = "/api/catalog/categories/bulk-lifecycle/confirm";
pub const NOT_FOUND: &str = "Category not found.";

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

#[derive(Clone, Debug)]
pub struct Category {
    key: String,
    name: Value,
    description: Value,
    parent: Option<String>,
    /// As it was sent. One that is not there or is null is None.
    display_order: Option<Value>,
}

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
    ];
    const DRAFTS_END: bool = true;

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

    /// A revision that names no place in the order keeps the one there is.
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
        Ok(payload)
    }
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
        assert_eq!(
            life.told(),
            r#"{"id":"ctg_1","key":"Singles","name":{"defaultLocale":"en","values":{"en":"Singles"}},"description":{"defaultLocale":"en","values":{}},"status":"draft","parentCategoryId":"ctg_0","displayOrder":0}"#
        );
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
