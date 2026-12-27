//! Saving a Product from the search or its own page: into a list of the caller's account, or aside
//! for a guest until an account claims it. `discovery-runtime.ts` and `route.ts`.

use crate::{
    NAME, Stop,
    analytics::{self, Signal},
    catalog::{self, Verdict},
    commands::{self, Done, Outcome, Refused},
    intents::{Claiming, Guest, Intent, Saving, Status},
    list::{Added, Addition, Creation, LONGEST_TITLE, List, MOST_TRACKED},
    product::{Product, identifier, required},
    reads,
};
use chase_sets_api_mounts::{Answer, Commits, coerce};
use chase_sets_event_store::{Context, Pool, Session, create_id, is_id};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

/// Why a request was refused, as its caller is told.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refusal {
    Request,
    Product,
    ProductRetired,
    ProductMissing,
    Catalog,
    ListMissing,
    ListUnavailable,
    IntentMissing,
    IntentExpired,
    IntentClaimed,
    TooManyIntents,
}

impl Refusal {
    pub fn answer(self) -> Answer {
        let (status, code, message) = match self {
            Self::Request => (
                StatusCode::BAD_REQUEST,
                "invalid-request",
                "The Saved List request is invalid. Review your choices and try again.",
            ),
            Self::Product => (
                StatusCode::BAD_REQUEST,
                "invalid-product",
                "Choose an exact Product and Options before adding it to a Saved List.",
            ),
            Self::ProductRetired => (
                StatusCode::CONFLICT,
                "product-retired",
                "This Product is retired and cannot be added to a Saved List.",
            ),
            Self::ProductMissing => (
                StatusCode::NOT_FOUND,
                "product-not-found",
                "This Product could not be found. Choose another Product.",
            ),
            Self::Catalog => (
                StatusCode::SERVICE_UNAVAILABLE,
                "catalog-unavailable",
                "Product validation is temporarily unavailable. Try again shortly.",
            ),
            Self::ListMissing => (
                StatusCode::NOT_FOUND,
                "list-not-found",
                "This Saved List could not be found.",
            ),
            Self::ListUnavailable => (
                StatusCode::CONFLICT,
                "list-unavailable",
                "This Product could not be added to the Saved List. Review the List and try again.",
            ),
            Self::IntentMissing => (
                StatusCode::NOT_FOUND,
                "intent-not-found",
                "This Saved List addition could not be found. Save the Product again.",
            ),
            Self::IntentExpired => (
                StatusCode::GONE,
                "intent-expired",
                "This Saved List addition expired. Save the Product again.",
            ),
            Self::IntentClaimed => (
                StatusCode::CONFLICT,
                "intent-already-claimed",
                "This Saved List addition has already been claimed.",
            ),
            Self::TooManyIntents => (
                StatusCode::CONFLICT,
                "intent-limit-reached",
                "Too many Saved List additions are waiting. Finish registration before saving another Product.",
            ),
        };
        Answer::error(status, code, message)
    }
}

impl From<Refusal> for Stop<Refusal> {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

impl From<Stop<Refused>> for Stop<Refusal> {
    fn from(stop: Stop<Refused>) -> Self {
        stop.map(|_| Refusal::Request)
    }
}

/// Where a Product was saved from.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Surface {
    Search,
    ItemDetail,
}

impl Surface {
    pub fn name(self) -> &'static str {
        match self {
            Self::Search => "search",
            Self::ItemDetail => "item-detail",
        }
    }

    pub fn named(value: Option<&Value>) -> Option<Self> {
        match value?.as_str()? {
            "search" => Some(Self::Search),
            "item-detail" => Some(Self::ItemDetail),
            _ => None,
        }
    }
}

/// The list a Product goes to: one there is, or one to make.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Destination {
    Existing {
        list: String,
    },
    New {
        list: String,
        command: String,
        title: String,
    },
}

impl Destination {
    /// `parseDestination`: whatever does not ask for a new list names one there is.
    fn given(value: Option<&Value>) -> Option<Self> {
        let value = value?;
        let list = id(value, "svl", "listId")?;
        if value.get("kind").and_then(Value::as_str) != Some("new") {
            return Some(Self::Existing { list });
        }
        Some(Self::New {
            list,
            command: id(value, "slc", "createCommandId")?,
            title: text(value, "title")?,
        })
    }

    /// `requestedDestination` of the recovery operations: exact, and with whole ids.
    pub fn requested(value: &Value) -> Option<Self> {
        Self::exact(value).filter(|destination| {
            let creation = destination.creation();
            is_id("svl", destination.list())
                && creation.is_none_or(|creation| is_id("slc", creation.command))
        })
    }

    /// `canonicalDestination`, as an operation keeps it: nothing is coerced, and only a title may have
    /// spaces around it. An operation kept before command ids had to be whole is read too.
    pub fn exact(value: &Value) -> Option<Self> {
        let id = |key: &str| identifier(value.get(key)?);
        let list = id("listId")?;
        match value.get("kind")?.as_str()? {
            "existing" => Some(Self::Existing { list }),
            "new" => Some(Self::New {
                list,
                command: id("createCommandId")?,
                title: required(value.get("title")?.as_str()?, LONGEST_TITLE)
                    .filter(|title| !title.contains('\0'))?,
            }),
            _ => None,
        }
    }

    /// With the title of a new list as the list keeps it. None for one it cannot have.
    fn titled(mut self) -> Option<Self> {
        if let Self::New { title, .. } = &mut self {
            *title = required(title, LONGEST_TITLE)?;
        }
        Some(self)
    }

    pub fn list(&self) -> &str {
        match self {
            Self::Existing { list } | Self::New { list, .. } => list,
        }
    }

    /// The command that makes the list. None for one there is.
    pub fn creation(&self) -> Option<Creation<'_>> {
        match self {
            Self::Existing { .. } => None,
            Self::New {
                list,
                command,
                title,
            } => Some(Creation {
                command,
                list,
                title,
            }),
        }
    }

    pub fn json(&self) -> Value {
        match self {
            Self::Existing { list } => json!({ "kind": "existing", "listId": list }),
            Self::New {
                list,
                command,
                title,
            } => json!({
                "kind": "new",
                "listId": list,
                "createCommandId": command,
                "title": title,
            }),
        }
    }
}

/// `String(body[key] ?? "")`. None where that throws, and for a text PostgreSQL cannot keep.
fn text(body: &Value, key: &str) -> Option<String> {
    coerce::text(body.get(key)).filter(|text| !text.contains('\0'))
}

/// `parseStrictTypedUlid(parseText(body[key]), kind)`
fn id(body: &Value, kind: &str, key: &str) -> Option<String> {
    text(body, key).filter(|text| is_id(kind, text))
}

/// `Number(body[key])`
fn number(body: &Value, key: &str) -> Option<f64> {
    body.get(key).map_or(Some(f64::NAN), coerce::number)
}

/// `normalizeTrackedQuantity`: a whole number a list can track.
pub fn tracked(quantity: f64) -> Option<i64> {
    let is_tracked = quantity.fract() == 0.0 && (1.0..=MOST_TRACKED as f64).contains(&quantity);
    is_tracked.then_some(quantity as i64)
}

/// `AddProductToSavedListRequest`, as far as a body shows it without asking anyone.
#[derive(Debug)]
pub struct Wanted {
    destination: Destination,
    command: String,
    line: String,
    product: Product,
    quantity: f64,
    surface: Surface,
}

impl Wanted {
    pub fn given(body: &Value) -> Option<Self> {
        Some(Self {
            destination: Destination::given(body.get("destination"))?,
            command: id(body, "slc", "addCommandId")?,
            line: id(body, "sll", "lineId")?,
            product: Product::given(body.get("product")?)?,
            quantity: number(body, "trackedQuantity")?,
            surface: Surface::named(body.get("sourceSurface"))?,
        })
    }
}

/// `CreateAnonymousSavedListIntentRequest`
#[derive(Debug)]
pub struct Kept {
    path: String,
    surface: Surface,
    product: Product,
    summary: Option<String>,
}

impl Kept {
    pub fn given(body: &Value) -> Option<Self> {
        let path = text(body, "sourcePath")?;
        let path = js::trim(&path);
        if !path.starts_with('/') || path.starts_with("//") || js::length(path) > 2_000 {
            return None;
        }
        let summary = text(body, "productSummary")?;
        let summary = first_units(js::trim(&summary), 500);
        Some(Self {
            path: path.to_owned(),
            surface: Surface::named(body.get("sourceSurface"))?,
            product: Product::given(body.get("product")?)?,
            summary: Some(summary).filter(|summary| !summary.is_empty()),
        })
    }
}

/// `text.slice(0, most)` as PostgreSQL is sent it: half a pair becomes a replacement character.
fn first_units(text: &str, most: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(most).collect();
    String::from_utf16_lossy(&units)
}

/// What the body of a claim asks for.
#[derive(Debug)]
pub struct Claim {
    destination: Destination,
    quantity: f64,
}

impl Claim {
    pub fn given(body: &Value) -> Option<Self> {
        Surface::named(body.get("sourceSurface"))?;
        Some(Self {
            destination: Destination::given(body.get("destination"))?,
            quantity: number(body, "trackedQuantity")?,
        })
    }
}

/// `SavedListAdditionResponse`
fn response(added: &Done, list: &str, title: &str, label: &str, is_claimed: bool) -> Value {
    json!({
        "command": added.json(),
        "listId": list,
        "title": title,
        "lineStatus": added.added.map(Added::status),
        "alreadyClaimed": is_claimed,
        "analyticsLabel": label,
    })
}

const GUEST_CLAIMED: &str = "saved-list.guest-intent-claimed";

pub struct Discovery {
    pub collections: Pool,
    pub catalog: Pool,
}

impl Discovery {
    /// `validateProduct`. Asked while no connection to Collections is held, so no request waits for
    /// a second connection with a first in hand.
    async fn known(&self, product: &Product) -> Result<(), Refusal> {
        match catalog::judge(&self.catalog, product).await {
            Some(Verdict::Exact) => Ok(()),
            Some(Verdict::Other) => Err(Refusal::Product),
            Some(Verdict::Missing) => Err(Refusal::ProductMissing),
            Some(Verdict::Retired) => Err(Refusal::ProductRetired),
            Some(Verdict::Unavailable) | None => Err(Refusal::Catalog),
        }
    }

    /// `createAnonymousIntent`
    pub async fn keep(&self, guest: &Guest, kept: &Kept) -> Result<Value, Stop<Refusal>> {
        self.known(&kept.product).await?;
        let saving = Saving {
            path: &kept.path,
            surface: kept.surface,
            product: &kept.product,
            summary: kept.summary.as_deref(),
        };
        let mut db = self.collections.session().await?;
        let intent = Intent::save(&mut db, guest, saving).await?;
        Ok(json!({
            "intent": intent.json(),
            "analyticsLabel": "saved-list.guest-intent-created",
        }))
    }

    /// `addProduct`, with what is counted of it.
    pub async fn add(
        &self,
        wanted: Wanted,
        context: &Context,
        commits: &Commits,
    ) -> Result<(Value, Vec<Signal>), Stop<Refusal>> {
        self.known(&wanted.product).await?;
        let quantity = tracked(wanted.quantity).ok_or(Refusal::Request)?;
        let destination = wanted.destination.titled().ok_or(Refusal::Request)?;
        let list = destination.list();
        let addition = Addition {
            command: &wanted.command,
            list,
            line: &wanted.line,
            product: &wanted.product,
            quantity,
        };
        let mut db = self.collections.session().await?;
        if reads::is_line_elsewhere(&mut db, &wanted.line, list).await? {
            return Err(Refusal::Request.into());
        }
        let made = make(&mut db, &destination, addition, None, context, commits).await?;
        let label = match (&destination, made.added.added) {
            (Destination::New { .. }, _) => "saved-list.created-and-added",
            (_, Some(Added::Merged)) => "saved-list.merged",
            _ => "saved-list.added",
        };
        let signals = analytics::of_addition(&made.added, made.created.as_ref(), wanted.surface);
        Ok((
            response(&made.added, list, &made.title, label, false),
            signals,
        ))
    }

    /// `prepareAnonymousClaim`: what an account needs to claim a guest's addition.
    pub async fn prepare(
        &self,
        guest: &Guest,
        intent: &str,
        account: &str,
    ) -> Result<Value, Stop<Refusal>> {
        let mut db = self.collections.session().await?;
        let intent = Intent::open(&mut db, guest, intent, account).await?;
        let recent = reads::recent(&mut db, account).await?;
        let begun = intent.destination();
        let list = match &begun {
            Some(begun) => begun.list().to_owned(),
            None => create_id("svl"),
        };
        let creation = match &begun {
            Some(Destination::New { command, .. }) => command.clone(),
            _ => create_id("slc"),
        };
        Ok(json!({
            "intent": intent.json(),
            "recentLists": recent,
            "tokens": {
                "addCommandId": intent.command,
                "lineId": intent.line,
                "newListId": list,
                "newListCommandId": creation,
            },
            "resumeDestination": begun.as_ref().map(Destination::json),
        }))
    }

    /// `claimAnonymousIntent`. The row is set aside before the list changes and completed after, so
    /// a claim that was cut off goes on with the ids it had when it is sent again.
    pub async fn claim(
        &self,
        guest: &Guest,
        intent: &str,
        claim: Claim,
        context: &Context,
        commits: &Commits,
    ) -> Result<Value, Stop<Refusal>> {
        let account = &context.for_account_id;
        let mut db = self.collections.session().await?;
        let intent = Intent::open(&mut db, guest, intent, account).await?;
        let quantity = tracked(claim.quantity).ok_or(Refusal::Request)?;
        let destination = claim.destination.titled().ok_or(Refusal::Request)?;
        if intent.status != Status::Active && !intent.is_claimed_as(account, &destination, quantity)
        {
            return Err(Refusal::IntentClaimed.into());
        }
        let list = destination.list();
        let addition = Addition {
            command: &intent.command,
            list,
            line: &intent.line,
            product: &intent.product,
            quantity,
        };
        if intent.status == Status::Claimed {
            let added = claimed(&mut db, &destination, addition, account).await?;
            return Ok(response(
                &added,
                list,
                &added.list.title,
                GUEST_CLAIMED,
                true,
            ));
        }
        if let Destination::Existing { list } = &destination {
            active(&mut db, list, account).await?;
        }
        drop(db);
        self.known(&intent.product).await?;

        let mut db = self.collections.session().await?;
        let mut claiming =
            Claiming::begin(&mut db, &intent, account, &destination, quantity).await?;
        let made = make(
            &mut db,
            &destination,
            addition,
            Some(&mut claiming),
            context,
            commits,
        )
        .await?;
        let response = response(&made.added, list, &made.title, GUEST_CLAIMED, false);
        claiming.complete(&mut db, &response).await?;
        Ok(response)
    }
}

/// An addition that has been made.
struct Made {
    created: Option<Done>,
    added: Box<Done>,
    title: String,
}

/// `performAddition` of a Product the Catalog has. A list that another writer changed first is tried
/// once more.
async fn make(
    db: &mut Session,
    destination: &Destination,
    addition: Addition<'_>,
    mut claiming: Option<&mut Claiming>,
    context: &Context,
    commits: &Commits,
) -> Result<Made, Stop<Refusal>> {
    let (created, title, current) = match destination.creation() {
        None => {
            let (list, version) = active(db, destination.list(), &context.for_account_id).await?;
            (None, list.title, version)
        }
        Some(creation) => {
            let done = commands::create(db, creation, context).await?;
            commits.record(NAME, &done.stored);
            if done.list.is_archived() {
                return Err(Refusal::ListMissing.into());
            }
            let version = done.version;
            (Some(done), creation.title.to_owned(), version)
        }
    };
    let remembered = claiming.as_ref().and_then(|claiming| claiming.expected);
    let mut expected = remembered.unwrap_or(current);
    let mut is_second = false;
    let added = loop {
        if let Some(claiming) = claiming.as_deref_mut() {
            claiming.remember(db, expected).await?;
        }
        match commands::add(db, addition, expected, context).await {
            Ok(Outcome::Done(done)) => break done,
            Ok(Outcome::Rejected(_)) => return Err(Refusal::ListUnavailable.into()),
            Err(Stop::Refused(Refused::Conflict(current))) if !is_second => {
                expected = current;
                is_second = true;
            }
            Err(stop) => return Err(stop.into()),
        }
    };
    commits.record(NAME, &added.stored);
    Ok(Made {
        created,
        added,
        title,
    })
}

/// A list of this account that still takes Products, and its version.
async fn active(db: &mut Session, list: &str, account: &str) -> Result<(List, i64), Stop<Refusal>> {
    commands::owned(db, list, account)
        .await?
        .filter(|(list, _)| !list.is_archived())
        .ok_or_else(|| Refusal::ListMissing.into())
}

/// What a claim that has ended did, by the receipts it left.
async fn claimed(
    db: &mut Session,
    destination: &Destination,
    addition: Addition<'_>,
    account: &str,
) -> Result<Done, Stop<Refusal>> {
    let added = commands::addition(db, addition, account)
        .await?
        .ok_or(Refusal::ListUnavailable)?;
    if let Some(creation) = destination.creation() {
        commands::creation(db, creation, account)
            .await?
            .ok_or(Refusal::ListUnavailable)?;
    }
    Ok(added)
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIST: &str = "svl_01H00000000000000000000001";
    const LINE: &str = "sll_01H00000000000000000000001";
    const COMMAND: &str = "slc_01H00000000000000000000001";

    fn product() -> Value {
        json!({ "catalogItemId": "itm_1", "productId": "itm_1::", "selectedOptions": [] })
    }

    fn new(list: &str, command: &str, title: &str) -> Value {
        json!({ "kind": "new", "listId": list, "createCommandId": command, "title": title })
    }

    #[test]
    fn a_destination_names_a_whole_list_id_and_a_whole_command_id() {
        let read = |value: Value| Destination::given(Some(&value)).map(|read| read.json());
        let existing = json!({ "kind": "existing", "listId": LIST });
        for value in [
            existing.clone(),
            json!({ "listId": LIST }),
            json!({ "kind": "x", "listId": [LIST], "title": 7 }),
        ] {
            assert_eq!(read(value), Some(existing.clone()));
        }
        let made = new(LIST, COMMAND, " T ");
        assert_eq!(read(made.clone()), Some(made));
        let untitled = json!({ "kind": "new", "listId": LIST, "createCommandId": COMMAND });
        assert_eq!(read(untitled), Some(new(LIST, COMMAND, "")));
        assert_eq!(Destination::given(None), None);
        for refused in [
            json!(null),
            json!([]),
            json!("new"),
            json!({}),
            json!({ "listId": "" }),
            json!({ "listId": "svl_1" }),
            json!({ "listId": LINE }),
            json!({ "listId": format!(" {LIST}") }),
            json!({ "listId": { "toString": 1 } }),
            json!({ "kind": "new", "listId": LIST, "title": "T" }),
            json!({ "kind": "new", "listId": LIST, "createCommandId": 7, "title": "T" }),
            new("svl_1", COMMAND, "T"),
            new(LIST, "", "T"),
            new(LIST, "slc_1", "T"),
            new(LIST, LINE, "T"),
            new(LIST, &format!(" {COMMAND}"), "T"),
            new(LIST, "slc_\u{0}", "T"),
            new(LIST, COMMAND, "\u{0}"),
        ] {
            assert_eq!(read(refused.clone()), None, "{refused}");
        }
    }

    #[test]
    fn a_recovery_operation_s_destination_is_taken_as_it_is() {
        let read = |value: Value| Destination::exact(&value).map(|read| read.json());
        assert_eq!(
            read(new("svl_1", "slc_1", " T ")),
            Some(new("svl_1", "slc_1", "T"))
        );
        let existing = json!({ "kind": "existing", "listId": "svl_1" });
        assert_eq!(read(existing.clone()), Some(existing.clone()));
        // Only one a caller names has to have whole ids.
        let requested = |value: Value| Destination::requested(&value).map(|read| read.json());
        assert_eq!(requested(existing), None);
        assert_eq!(
            requested(new(LIST, COMMAND, " T ")),
            Some(new(LIST, COMMAND, "T"))
        );
        assert_eq!(requested(new(LIST, COMMAND, " ")), None);
        assert_eq!(requested(new(LIST, "slc_1", "T")), None);
        assert_eq!(requested(new("svl_1", COMMAND, "T")), None);
        for refused in [
            json!(null),
            json!([]),
            json!({ "listId": "svl_1" }),
            json!({ "kind": "other", "listId": "svl_1" }),
            json!({ "kind": "existing", "listId": " svl_1" }),
            json!({ "kind": "existing", "listId": 7 }),
            json!({ "kind": "new", "listId": "svl_1", "createCommandId": "slc_1" }),
            new("svl_1", "", "T"),
            new("svl_1", "slc_1", " "),
            new("svl_1", "slc_1", "a\0b"),
            new("svl_1", "slc_1", &"x".repeat(121)),
        ] {
            assert_eq!(read(refused.clone()), None, "{refused}");
        }
    }

    #[test]
    fn a_new_list_has_the_title_it_will_keep() {
        let titled = |title: &str| {
            let read = Destination::given(Some(&new(LIST, COMMAND, title))).unwrap();
            read.titled().map(|read| read.json())
        };
        assert_eq!(titled(" T "), Some(new(LIST, COMMAND, "T")));
        for refused in ["", " ", &"x".repeat(121)] {
            assert_eq!(titled(refused), None);
        }
        let existing = Destination::Existing { list: LIST.into() };
        assert_eq!(existing.clone().titled(), Some(existing));
    }

    #[test]
    fn a_quantity_is_a_whole_number_a_list_can_track() {
        let read = |value: Value| number(&json!({ "q": value }), "q").map(tracked);
        for (value, quantity) in [
            (json!(1), 1),
            (json!("2"), 2),
            (json!([3]), 3),
            (json!(1e6), 1_000_000),
        ] {
            assert_eq!(read(value), Some(Some(quantity)));
        }
        for refused in [
            json!(0),
            json!(null),
            json!(1.5),
            json!(-1),
            json!(1_000_001),
            json!("x"),
            json!({}),
        ] {
            assert_eq!(read(refused), Some(None));
        }
        assert_eq!(read(json!({ "toString": 1 })), None);
        assert_eq!(number(&json!({}), "q").map(tracked), Some(None));
    }

    #[test]
    fn a_guest_keeps_a_page_of_this_site_and_a_short_summary() {
        let body = |path: &str, summary: Value| {
            json!({
                "sourcePath": path,
                "sourceSurface": "search",
                "product": product(),
                "productSummary": summary,
            })
        };
        let kept = Kept::given(&body(" /search ", json!(null))).unwrap();
        assert_eq!((kept.path.as_str(), kept.summary), ("/search", None));
        let summary = |text: &str| Kept::given(&body("/", json!(text))).unwrap().summary;
        assert_eq!(summary("  "), None);
        assert_eq!(summary(" Foil ").as_deref(), Some("Foil"));
        // 499 units and then a pair, of which one half fits.
        let long = "x".repeat(499);
        assert_eq!(
            summary(&format!("{long}\u{1f600}")),
            Some(format!("{long}\u{fffd}"))
        );
        let longest = "/x".repeat(1_001);
        for refused in [
            "",
            "search",
            "//evil.example",
            "https://a.example",
            &longest,
        ] {
            assert!(Kept::given(&body(refused, json!(null))).is_none());
        }
        let mut other = body("/search", json!(null));
        other["sourceSurface"] = json!("cart");
        assert!(Kept::given(&other).is_none());
    }

    #[test]
    fn an_addition_names_everything_it_is_about() {
        let whole = json!({
            "destination": { "listId": LIST },
            "addCommandId": COMMAND,
            "lineId": LINE,
            "product": product(),
            "trackedQuantity": 1,
            "sourceSurface": "item-detail",
        });
        assert!(Wanted::given(&whole).is_some());
        let without = |key: &str| {
            let mut without = whole.clone();
            without.as_object_mut().unwrap().shift_remove(key);
            Wanted::given(&without)
        };
        for key in [
            "destination",
            "addCommandId",
            "lineId",
            "product",
            "sourceSurface",
        ] {
            assert!(without(key).is_none(), "{key}");
        }
        // Not a quantity either, which is said after the Catalog has been asked.
        assert!(without("trackedQuantity").is_some());
        for (key, value) in [
            ("addCommandId", json!("slc_1")),
            ("addCommandId", json!(LINE)),
            ("addCommandId", json!(format!(" {COMMAND}"))),
            ("addCommandId", json!(7)),
            ("lineId", json!("sll_1")),
            ("lineId", json!(LIST)),
        ] {
            let mut changed = whole.clone();
            changed[key] = value;
            assert!(Wanted::given(&changed).is_none(), "{changed}");
        }
        for body in [json!(null), json!({}), json!([]), json!("body")] {
            assert!(Wanted::given(&body).is_none());
            assert!(Kept::given(&body).is_none());
            assert!(Claim::given(&body).is_none());
        }
    }
}
