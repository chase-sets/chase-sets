//! A Saved List as its events tell it, and the two commands a caller of these routes can cause:
//! `domain.ts`.

use crate::product::{Product, required};
use chase_sets_event_store::{NewEvent, StoreError, Stored};
use serde_json::{Value, json};

const CREATED: &str = "collections.saved-list.created";
const DETAILS_CHANGED: &str = "collections.saved-list.details-changed";
const ARCHIVED: &str = "collections.saved-list.archived";
const VISIBILITY_CHANGED: &str = "collections.saved-list.visibility-changed";
const COVER_CHANGED: &str = "collections.saved-list.cover-changed";
const LINE_ADDED: &str = "collections.saved-list.line-added";
const LINE_CHANGED: &str = "collections.saved-list.line-changed";
const LINE_REMOVED: &str = "collections.saved-list.line-removed";
const LINE_REORDERED: &str = "collections.saved-list.line-reordered";

const MOST_LINES: usize = 10_000;
pub const MOST_TRACKED: i64 = 1_000_000;
pub const LONGEST_TITLE: usize = 120;

#[derive(Clone, Debug, Eq, PartialEq)]
struct Line {
    id: String,
    product: Product,
    quantity: i64,
    notes: Option<String>,
    tags: Vec<String>,
    added_at: String,
    changed_at: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct List {
    id: String,
    pub owner: String,
    pub title: String,
    description: Option<String>,
    visibility: String,
    archived_at: Option<String>,
    cover: Option<String>,
    lines: Vec<Line>,
    created_at: String,
    changed_at: String,
}

/// An event's data, read strictly.
struct Data<'a>(&'a Value);

impl Data<'_> {
    fn text(&self, key: &str) -> Option<String> {
        self.0.get(key)?.as_str().map(str::to_owned)
    }

    /// The outer None is a value that is neither a text nor null.
    fn nullable(&self, key: &str) -> Option<Option<String>> {
        match self.0.get(key)? {
            Value::Null => Some(None),
            value => value.as_str().map(|text| Some(text.to_owned())),
        }
    }

    fn texts(&self, key: &str) -> Option<Vec<String>> {
        let texts = self.0.get(key)?.as_array()?.iter();
        texts.map(|text| text.as_str().map(str::to_owned)).collect()
    }

    fn whole(&self, key: &str) -> Option<i64> {
        self.0.get(key)?.as_i64()
    }
}

impl List {
    /// The list its whole stream tells, or None for a stream with no events. An event this code
    /// does not know, or cannot read, is a history it must not add to.
    pub fn told(events: &[Stored]) -> Result<Option<Self>, StoreError> {
        let Some((first, rest)) = events.split_first() else {
            return Ok(None);
        };
        let list = Self::created(first).ok_or(StoreError::History)?;
        list.after(rest).map(Some)
    }

    fn created(event: &Stored) -> Option<Self> {
        let data = data(event).filter(|_| event.kind == CREATED)?;
        let created_at = data.text("createdAt")?;
        Some(Self {
            id: data.text("listId")?,
            owner: data.text("ownerAccountId")?,
            title: data.text("title")?,
            description: data.nullable("description")?,
            visibility: data.text("visibility")?,
            archived_at: None,
            cover: None,
            lines: Vec::new(),
            changed_at: created_at.clone(),
            created_at,
        })
    }

    fn evolve(&mut self, event: &Stored) -> Option<()> {
        let data = data(event)?;
        let at = match event.kind.as_str() {
            LINE_ADDED => "addedAt",
            ARCHIVED => "archivedAt",
            _ => "changedAt",
        };
        let at = data.text(at)?;
        match event.kind.as_str() {
            DETAILS_CHANGED => {
                self.title = data.text("title")?;
                self.description = data.nullable("description")?;
            }
            ARCHIVED => self.archived_at = Some(at.clone()),
            VISIBILITY_CHANGED => self.visibility = data.text("visibility")?,
            COVER_CHANGED => self.cover = data.nullable("lineId")?,
            LINE_ADDED => self.lines.push(Line {
                id: data.text("lineId")?,
                product: Product::stored(data.0.get("product")?)?,
                quantity: data.whole("trackedQuantity")?,
                notes: data.nullable("privateNotes")?,
                tags: data.texts("privateTags")?,
                added_at: at.clone(),
                changed_at: at.clone(),
            }),
            LINE_CHANGED => {
                let id = data.text("lineId")?;
                let quantity = data.whole("trackedQuantity")?;
                let (notes, tags) = (data.nullable("privateNotes")?, data.texts("privateTags")?);
                for line in self.lines.iter_mut().filter(|line| line.id == id) {
                    line.quantity = quantity;
                    line.notes.clone_from(&notes);
                    line.tags.clone_from(&tags);
                    line.changed_at.clone_from(&at);
                }
            }
            LINE_REMOVED => {
                let id = data.text("lineId")?;
                self.cover.take_if(|cover| *cover == id);
                self.lines.retain(|line| line.id != id);
            }
            LINE_REORDERED => {
                let (id, after) = (data.text("lineId")?, data.nullable("afterLineId")?);
                let position =
                    |lines: &[Line], id: &str| lines.iter().position(|line| line.id == id);
                let Some(from) = position(&self.lines, &id) else {
                    return Some(());
                };
                let line = self.lines.remove(from);
                let to = after.and_then(|after| position(&self.lines, &after));
                self.lines.insert(to.map_or(0, |after| after + 1), line);
            }
            _ => return None,
        }
        self.changed_at = at;
        Some(())
    }

    /// The list with these later events.
    pub fn after(mut self, events: &[Stored]) -> Result<Self, StoreError> {
        for event in events {
            self.evolve(event).ok_or(StoreError::History)?;
        }
        Ok(self)
    }

    pub fn is_archived(&self) -> bool {
        self.archived_at.is_some()
    }

    pub fn line_count(&self) -> usize {
        self.lines.len()
    }

    pub fn has_line(&self, id: &str) -> bool {
        self.lines.iter().any(|line| line.id == id)
    }

    /// `toSavedListOwnerSnapshot`
    pub fn snapshot(&self, version: i64) -> Value {
        let line = |(position, line): (usize, &Line)| {
            json!({
                "lineId": line.id,
                "product": line.product.json(),
                "trackedQuantity": line.quantity,
                "privateNotes": line.notes,
                "privateTags": line.tags,
                "addedAt": line.added_at,
                "changedAt": line.changed_at,
                "position": position,
            })
        };
        json!({
            "contractVersion": 1,
            "identity": { "listId": self.id, "ownerAccountId": self.owner },
            "title": self.title,
            "description": self.description,
            "visibility": self.visibility,
            "lifecycle": if self.is_archived() { "archived" } else { "active" },
            "cover": self.cover.as_ref().map(|line| json!({ "lineId": line })),
            "membership": {
                "orderedLineIds": self.lines.iter().map(|line| &line.id).collect::<Vec<_>>(),
                "lineCount": self.lines.len(),
                "trackedUnitCount": self.lines.iter().map(|line| line.quantity).sum::<i64>(),
            },
            "lines": self.lines.iter().enumerate().map(line).collect::<Vec<_>>(),
            "createdAt": self.created_at,
            "changedAt": self.changed_at,
            "archivedAt": self.archived_at,
            "version": version,
        })
    }
}

/// `upcastSavedListEvent`: the only schema version there is, which an event may leave out.
fn data(event: &Stored) -> Option<Data<'_>> {
    let version = event.payload.get("eventSchemaVersion");
    version
        .is_none_or(|version| version.as_i64() == Some(1))
        .then_some(Data(&event.payload))
}

#[derive(Clone, Copy, Debug)]
pub struct Creation<'a> {
    pub command: &'a str,
    pub list: &'a str,
    pub title: &'a str,
}

/// One Product to add, or to add to the line that already has it.
#[derive(Clone, Copy, Debug)]
pub struct Addition<'a> {
    pub command: &'a str,
    pub list: &'a str,
    pub line: &'a str,
    pub product: &'a Product,
    pub quantity: i64,
}

/// `SavedListLineChangeErrorCode`, as far as an addition of a Product the Catalog knows can have
/// one.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Rejected {
    Archived,
    InvalidLine,
    TooManyLines,
    TooManyUnits,
}

impl Rejected {
    pub fn code(self) -> &'static str {
        match self {
            Self::Archived => "list-archived",
            Self::InvalidLine => "invalid-line",
            Self::TooManyLines => "line-limit-reached",
            Self::TooManyUnits => "quantity-limit-exceeded",
        }
    }
}

/// What an addition did.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Added {
    Added,
    Merged,
}

impl Added {
    pub fn status(self) -> &'static str {
        match self {
            Self::Added => "added",
            Self::Merged => "merged",
        }
    }
}

fn is_command(id: &str) -> bool {
    id.starts_with("slc_")
}

/// `CreateSavedList`. None for an id or a title the domain refuses.
pub fn create(creation: Creation<'_>, owner: &str, at: &str) -> Option<NewEvent> {
    let title = required(creation.title, LONGEST_TITLE).filter(|_| is_command(creation.command))?;
    Some(NewEvent {
        kind: CREATED,
        payload: json!({
            "eventSchemaVersion": 1,
            "commandId": creation.command,
            "listId": creation.list,
            "ownerAccountId": owner,
            "title": title,
            "description": null,
            "visibility": "private",
            "createdAt": at,
        }),
        metadata: Value::Null,
    })
}

/// `AddSavedListLine`, with the line it is about.
pub fn add(
    list: &List,
    addition: Addition<'_>,
    at: &str,
) -> Result<(NewEvent, Added, String), Rejected> {
    if list.is_archived() {
        return Err(Rejected::Archived);
    }
    let product = addition
        .product
        .kept()
        .filter(|_| is_command(addition.command) && addition.quantity > 0)
        .ok_or(Rejected::InvalidLine)?;
    if addition.quantity > MOST_TRACKED {
        return Err(Rejected::TooManyUnits);
    }
    let mut payload = json!({
        "eventSchemaVersion": 1,
        "commandId": addition.command,
        "listId": list.id,
    });
    if let Some(line) = list.lines.iter().find(|line| line.product.id == product.id) {
        if line.product.kept().as_ref() != Some(&product) {
            return Err(Rejected::InvalidLine);
        }
        let quantity = line.quantity + addition.quantity;
        if quantity > MOST_TRACKED {
            return Err(Rejected::TooManyUnits);
        }
        payload["lineId"] = json!(line.id);
        payload["trackedQuantity"] = json!(quantity);
        payload["privateNotes"] = json!(line.notes);
        payload["privateTags"] = json!(line.tags);
        payload["changedAt"] = json!(at);
        payload["changeKind"] = json!("merged");
        let event = NewEvent {
            kind: LINE_CHANGED,
            payload,
            metadata: Value::Null,
        };
        return Ok((event, Added::Merged, line.id.clone()));
    }
    if list.lines.len() >= MOST_LINES {
        return Err(Rejected::TooManyLines);
    }
    payload["lineId"] = json!(addition.line);
    payload["product"] = product.json();
    payload["trackedQuantity"] = json!(addition.quantity);
    payload["privateNotes"] = Value::Null;
    payload["privateTags"] = json!([]);
    payload["addedAt"] = json!(at);
    let event = NewEvent {
        kind: LINE_ADDED,
        payload,
        metadata: Value::Null,
    };
    Ok((event, Added::Added, addition.line.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "2026-12-24T10:00:00.000Z";
    const LATER: &str = "2026-12-24T11:00:00.000Z";

    fn product(item: &str) -> Product {
        Product {
            item: item.to_owned(),
            id: format!("{item}::"),
            options: Vec::new(),
        }
    }

    fn addition<'a>(line: &'a str, product: &'a Product, quantity: i64) -> Addition<'a> {
        Addition {
            command: "slc_2",
            list: "svl_1",
            line,
            product,
            quantity,
        }
    }

    /// A stream under construction.
    struct Told(Vec<Stored>);

    impl Told {
        fn new() -> Self {
            let creation = Creation {
                command: "slc_1",
                list: "svl_1",
                title: " Wants ",
            };
            let mut told = Self(Vec::new());
            told.push(create(creation, "acc_1", AT).unwrap());
            told
        }

        fn push(&mut self, event: NewEvent) {
            self.event(event.kind, event.payload);
        }

        fn event(&mut self, kind: &str, payload: Value) {
            let version = self.0.len() as i64 + 1;
            self.0.push(Stored {
                id: format!("evt_{version}"),
                version,
                position: version,
                kind: kind.to_owned(),
                payload,
                metadata: json!({}),
                performed_by_user_id: "usr_1".to_owned(),
                for_account_id: "acc_1".to_owned(),
            });
        }

        fn add(&mut self, line: &str, item: &str, quantity: i64) -> Added {
            let (event, added, _) =
                add(&self.list(), addition(line, &product(item), quantity), AT).unwrap();
            self.push(event);
            added
        }

        fn list(&self) -> List {
            List::told(&self.0).unwrap().unwrap()
        }

        fn order(&self) -> Vec<String> {
            self.list().lines.into_iter().map(|line| line.id).collect()
        }
    }

    #[test]
    fn a_new_list_is_private_and_empty() {
        let told = Told::new();
        assert_eq!(told.0[0].payload["title"], "Wants");
        assert_eq!(
            told.list().snapshot(1),
            json!({
                "contractVersion": 1,
                "identity": { "listId": "svl_1", "ownerAccountId": "acc_1" },
                "title": "Wants",
                "description": null,
                "visibility": "private",
                "lifecycle": "active",
                "cover": null,
                "membership": { "orderedLineIds": [], "lineCount": 0, "trackedUnitCount": 0 },
                "lines": [],
                "createdAt": AT,
                "changedAt": AT,
                "archivedAt": null,
                "version": 1,
            })
        );
        for (command, title) in [
            ("cmd_1", "Wants"),
            ("slc_1", " "),
            ("slc_1", &"x".repeat(LONGEST_TITLE + 1)),
        ] {
            let refused = Creation {
                command,
                list: "svl_1",
                title,
            };
            assert_eq!(create(refused, "acc_1", AT), None);
        }
    }

    #[test]
    fn a_product_the_list_has_is_merged_into_its_line() {
        let mut told = Told::new();
        assert_eq!(told.add("sll_1", "itm_1", 2), Added::Added);
        assert_eq!(told.add("sll_2", "itm_2", 1), Added::Added);
        let list = told.list();
        let (event, added, line) =
            add(&list, addition("sll_3", &product("itm_1"), 3), LATER).unwrap();
        assert_eq!((added, line.as_str()), (Added::Merged, "sll_1"));
        assert_eq!(event.payload["trackedQuantity"], 5);
        assert_eq!(event.payload["changeKind"], "merged");
        told.push(event);
        let snapshot = told.list().snapshot(4);
        assert_eq!(snapshot["membership"]["trackedUnitCount"], 6);
        assert_eq!(snapshot["lines"][0]["changedAt"], LATER);
        assert_eq!(snapshot["lines"][0]["addedAt"], AT);
        assert_eq!(snapshot["lines"][1]["position"], 1);
        assert_eq!(snapshot["changedAt"], LATER);
    }

    #[test]
    fn a_line_the_domain_refuses_has_its_code() {
        let mut told = Told::new();
        told.add("sll_1", "itm_1", MOST_TRACKED);
        let list = told.list();
        let (one, two) = (product("itm_1"), product("itm_2"));
        let why = |list: &List, addition| add(list, addition, AT).unwrap_err().code();
        assert_eq!(
            why(&list, addition("sll_2", &one, 1)),
            "quantity-limit-exceeded"
        );
        assert_eq!(
            why(&list, addition("sll_2", &two, MOST_TRACKED + 1)),
            "quantity-limit-exceeded"
        );
        assert_eq!(why(&list, addition("sll_2", &two, 0)), "invalid-line");
        let command = Addition {
            command: "cmd_2",
            ..addition("sll_2", &two, 1)
        };
        assert_eq!(why(&list, command), "invalid-line");
        let mut conflicting = product("itm_1");
        conflicting.options = Product::given(&json!({
            "catalogItemId": "itm_1",
            "productId": "itm_1::",
            "selectedOptions": [{ "dimensionId": "a", "optionId": "b" }],
        }))
        .unwrap()
        .options;
        assert_eq!(
            why(&list, addition("sll_2", &conflicting, 1)),
            "invalid-line"
        );
        let mut full = list.clone();
        full.lines = vec![full.lines[0].clone(); MOST_LINES];
        assert_eq!(why(&full, addition("sll_2", &two, 1)), "line-limit-reached");
        told.event(ARCHIVED, json!({ "archivedAt": LATER }));
        assert_eq!(
            why(&told.list(), addition("sll_2", &two, 1)),
            "list-archived"
        );
        assert_eq!(told.list().snapshot(3)["lifecycle"], "archived");
    }

    #[test]
    fn every_other_event_is_followed_too() {
        let mut told = Told::new();
        for (line, item) in [("a", "itm_1"), ("b", "itm_2"), ("c", "itm_3")] {
            told.add(line, item, 1);
        }
        let moved = |line: &str, after: Value| json!({ "lineId": line, "afterLineId": after, "changedAt": LATER });
        told.event(LINE_REORDERED, moved("a", json!("c")));
        assert_eq!(told.order(), ["b", "c", "a"]);
        told.event(LINE_REORDERED, moved("c", Value::Null));
        assert_eq!(told.order(), ["c", "b", "a"]);
        told.event(LINE_REORDERED, moved("b", json!("gone")));
        assert_eq!(told.order(), ["b", "c", "a"]);
        told.event(LINE_REORDERED, moved("gone", Value::Null));
        assert_eq!(told.order(), ["b", "c", "a"]);
        told.event(COVER_CHANGED, json!({ "lineId": "c", "changedAt": LATER }));
        told.event(
            LINE_CHANGED,
            json!({ "lineId": "b", "trackedQuantity": 4, "privateNotes": "n", "privateTags": ["t"], "changedAt": LATER }),
        );
        told.event(
            VISIBILITY_CHANGED,
            json!({ "visibility": "public", "changedAt": LATER }),
        );
        told.event(
            DETAILS_CHANGED,
            json!({ "eventSchemaVersion": 1, "title": "New", "description": "d", "changedAt": LATER }),
        );
        let snapshot = told.list().snapshot(12);
        assert_eq!(snapshot["cover"], json!({ "lineId": "c" }));
        assert_eq!(snapshot["lines"][0]["privateNotes"], "n");
        assert_eq!(snapshot["lines"][0]["privateTags"], json!(["t"]));
        assert_eq!(
            (
                &snapshot["title"],
                &snapshot["description"],
                &snapshot["visibility"]
            ),
            (&json!("New"), &json!("d"), &json!("public"))
        );
        told.event(LINE_REMOVED, json!({ "lineId": "c", "changedAt": LATER }));
        assert_eq!(told.order(), ["b", "a"]);
        assert_eq!(told.list().snapshot(13)["cover"], Value::Null);
    }

    #[test]
    fn a_history_that_cannot_be_read_is_never_added_to() {
        assert_eq!(List::told(&[]), Ok(None));
        let broken = |kind: &str, payload: Value| {
            let mut told = Told::new();
            told.event(kind, payload);
            List::told(&told.0)
        };
        for (kind, payload) in [
            ("collections.saved-list.renamed", json!({ "changedAt": AT })),
            (CREATED, json!({ "changedAt": AT })),
            (ARCHIVED, json!({})),
            (
                ARCHIVED,
                json!({ "archivedAt": AT, "eventSchemaVersion": 2 }),
            ),
            (COVER_CHANGED, json!({ "changedAt": AT })),
            (LINE_ADDED, json!({ "lineId": "a", "addedAt": AT })),
        ] {
            assert_eq!(broken(kind, payload), Err(StoreError::History), "{kind}");
        }
        let told = Told::new();
        assert_eq!(
            List::told(&told.0[..1]).map(|list| list.is_some()),
            Ok(true)
        );
        let mut late = Told(Vec::new());
        late.event(ARCHIVED, json!({ "archivedAt": AT }));
        assert_eq!(List::told(&late.0), Err(StoreError::History));
    }
}
