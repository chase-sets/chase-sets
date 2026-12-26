//! The two commands on a list's stream. Each leaves a receipt on its events, so the same command
//! sent again answers what it did the first time: `runtime.ts`.

use crate::{
    Stop, digest,
    list::{self, Added, Addition, Creation, List, Rejected},
};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Session, StoreError, Stored, append, now, read_stream,
};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

const RECEIPT: &str = "savedListCommandReceipt";
const RECEIPT_SCHEMA: &str = "collections.saved-list-command-receipt.v1";
/// `maximumHistoryEvents`
const MOST_EVENTS: usize = 50_000;
/// The `operationId` of the one line change these routes ask for.
const OPERATION: &str = "discovery-add";
/// What a fingerprint covers since it leaves out the version a command expected.
const SEMANTIC: &str = "semantic-v1";

/// Why a command changed nothing. Its caller is told only that the request is not valid.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refused {
    /// There is no such list, or it is another account's.
    NotOwner,
    /// The list is at this version, not at the one the command is for.
    Conflict(i64),
    /// The id is that of a command which asked for something else.
    Reused,
    /// The domain refuses it, or the list can take no more events.
    Invalid,
}

impl From<Refused> for Stop<Refused> {
    fn from(refused: Refused) -> Self {
        Self::Refused(refused)
    }
}

/// A command that took effect, now or when it was first sent.
#[derive(Debug)]
pub struct Done {
    pub list: List,
    pub version: i64,
    /// `SavedListCommandReceipt`
    pub receipt: Value,
    /// None for the creation of a list.
    pub added: Option<Added>,
    /// What this request stored: nothing when the command was sent before.
    pub stored: Vec<Stored>,
}

impl Done {
    /// `SavedListCommandResult`
    pub fn json(&self) -> Value {
        json!({ "receipt": self.receipt, "savedList": self.list.snapshot(self.version) })
    }

    pub fn is_replay(&self) -> bool {
        self.stored.is_empty()
    }
}

#[derive(Debug)]
pub enum Outcome {
    Done(Box<Done>),
    /// The domain refused the line, and nothing is stored of that.
    Rejected(Rejected),
}

#[derive(Debug, Default)]
pub struct Loaded {
    events: Vec<Stored>,
    list: Option<List>,
}

impl Loaded {
    pub fn version(&self) -> i64 {
        self.events.last().map_or(0, |event| event.version)
    }

    /// The list, for the account it belongs to.
    pub fn owned(&self, account: &str) -> Result<&List, Refused> {
        self.list
            .as_ref()
            .filter(|list| list.owner == account)
            .ok_or(Refused::NotOwner)
    }
}

pub async fn load(db: &mut Session, list: &str) -> Result<Loaded, Stop<Refused>> {
    // No list has such an id.
    if list.starts_with("sharing-") {
        return Ok(Loaded::default());
    }
    let events = match read_stream(db, &stream(list), MOST_EVENTS).await {
        Err(StoreError::TooLong) => return Err(Refused::Invalid.into()),
        events => events?,
    };
    let list = List::told(&events)?;
    Ok(Loaded { events, list })
}

/// `getOwnerSnapshot`: None for a list that was never created.
pub async fn owned(
    db: &mut Session,
    list: &str,
    account: &str,
) -> Result<Option<(List, i64)>, Stop<Refused>> {
    let loaded = load(db, list).await?;
    if loaded.events.is_empty() {
        return Ok(None);
    }
    Ok(Some((loaded.owned(account)?.clone(), loaded.version())))
}

fn stream(list: &str) -> String {
    format!("collections.saved-list-{list}")
}

/// `createSavedList`
pub async fn create(
    db: &mut Session,
    creation: Creation<'_>,
    context: &Context,
) -> Result<Done, Stop<Refused>> {
    let loaded = load(db, creation.list).await?;
    let owner = &context.for_account_id;
    if let Some(done) = created_before(&loaded, creation, owner)? {
        return Ok(done);
    }
    if !loaded.events.is_empty() {
        loaded.owned(owner)?;
        return Err(Refused::Conflict(loaded.version()).into());
    }
    let event = begin(creation, owner, &now())?;
    let receipt = json!({
        "schemaVersion": RECEIPT_SCHEMA,
        "commandId": creation.command,
        "fingerprint": of_creation(creation, owner),
        "outcome": "created",
        "previousVersion": 0,
        "committedVersion": 1,
        "lineResults": [],
    });
    let stored = store(db, creation.list, 0, event, &receipt, context).await?;
    let list = List::told(&stored)?.ok_or(StoreError::History)?;
    Ok(Done {
        list,
        version: 1,
        receipt: told(&receipt, creation.list, false),
        added: None,
        stored,
    })
}

/// The first event of a list, whose id is one of a list's own kind.
fn begin(creation: Creation<'_>, owner: &str, at: &str) -> Result<NewEvent, Refused> {
    list::create(creation, owner, at)
        .filter(|_| creation.list.starts_with("svl_"))
        .ok_or(Refused::Invalid)
}

/// `applyLineChanges` of one Product. The Catalog has said by now that there is such a Product.
pub async fn add(
    db: &mut Session,
    addition: Addition<'_>,
    expected: i64,
    context: &Context,
) -> Result<Outcome, Stop<Refused>> {
    let loaded = load(db, addition.list).await?;
    let owner = &context.for_account_id;
    if let Some(done) = added_before(&loaded, addition, owner)? {
        return Ok(Outcome::Done(Box::new(done)));
    }
    let list = loaded.owned(owner)?;
    if loaded.version() != expected {
        return Err(Refused::Conflict(loaded.version()).into());
    }
    let (event, added, line) = match decide(list, addition, &now()) {
        Ok(decided) => decided,
        Err(rejected) => return Ok(Outcome::Rejected(rejected)),
    };
    if loaded.events.len() >= MOST_EVENTS {
        return Err(Refused::Invalid.into());
    }
    let receipt = json!({
        "schemaVersion": RECEIPT_SCHEMA,
        "commandId": addition.command,
        "fingerprint": of_addition(addition, owner, None),
        "fingerprintScheme": SEMANTIC,
        "outcome": "line-changes-applied",
        "previousVersion": expected,
        "committedVersion": expected + 1,
        "lineResults": line_results(added, &line),
    });
    let stored = store(db, addition.list, expected, event, &receipt, context).await?;
    Ok(Outcome::Done(Box::new(Done {
        list: list.clone().after(&stored)?,
        version: expected + 1,
        receipt: told(&receipt, addition.list, false),
        added: Some(added),
        stored,
    })))
}

/// `list::add`, and `assertNewLineIds`: a new line's id is one the list does not have. An addition that
/// is stored is not held to that when it is decided again.
fn decide(
    list: &List,
    addition: Addition<'_>,
    at: &str,
) -> Result<(NewEvent, Added, String), Rejected> {
    let decided = list::add(list, addition, at)?;
    if decided.1 == Added::Added && list.has_line(&decided.2) {
        return Err(Rejected::InvalidLine);
    }
    Ok(decided)
}

/// `readCreationReceipt`: what the creation did, if it ever did.
pub async fn creation(
    db: &mut Session,
    creation: Creation<'_>,
    account: &str,
) -> Result<Option<Done>, Stop<Refused>> {
    let loaded = load(db, creation.list).await?;
    if !loaded.events.is_empty() {
        loaded.owned(account)?;
    }
    Ok(created_before(&loaded, creation, account)?)
}

/// `readLineChangesReceipt`: what the addition did, if it ever did.
pub async fn addition(
    db: &mut Session,
    addition: Addition<'_>,
    account: &str,
) -> Result<Option<Done>, Stop<Refused>> {
    let loaded = load(db, addition.list).await?;
    if !loaded.events.is_empty() {
        loaded.owned(account)?;
    }
    Ok(added_before(&loaded, addition, account)?)
}

/// Appends the command's one event at the version it was decided on.
async fn store(
    db: &mut Session,
    list: &str,
    expected: i64,
    mut event: NewEvent,
    receipt: &Value,
    context: &Context,
) -> Result<Vec<Stored>, Stop<Refused>> {
    event.metadata = json!({ RECEIPT: receipt });
    let written = append(
        db,
        Append {
            stream: &stream(list),
            expected: Expected::Version(expected),
            context,
            events: &[event],
        },
    )
    .await;
    match written {
        Ok(stored) => Ok(stored),
        Err(StoreError::Conflict) => {
            let current = load(db, list).await?;
            current.owned(&context.for_account_id)?;
            Err(Refused::Conflict(current.version()).into())
        }
        Err(error) => Err(error.into()),
    }
}

/// A command's receipt, and the events that carry it.
struct Prior<'a> {
    receipt: &'a Value,
    previous: usize,
    group: Vec<&'a Stored>,
}

impl Prior<'_> {
    fn says(&self, key: &str, value: &str) -> bool {
        self.receipt.get(key).and_then(Value::as_str) == Some(value)
    }
}

/// `findStoredCommandReceipt`: every event of the command carries the same receipt, and together
/// they are what it says was stored.
fn prior<'a>(events: &'a [Stored], command: &str) -> Result<Option<Prior<'a>>, Refused> {
    let of_command =
        |event: &&Stored| event.payload.get("commandId").and_then(Value::as_str) == Some(command);
    let group: Vec<&Stored> = events.iter().filter(of_command).collect();
    let Some(first) = group.first() else {
        return Ok(None);
    };
    let receipt = first.metadata.get(RECEIPT).ok_or(Refused::Reused)?;
    let whole = |key: &str| receipt.get(key).and_then(Value::as_i64);
    let versions = whole("previousVersion").zip(whole("committedVersion"));
    let (previous, committed) = versions.ok_or(Refused::Reused)?;
    let previous = usize::try_from(previous).map_err(|_| Refused::Reused)?;
    let found = Prior {
        receipt,
        previous,
        group,
    };
    let carried = |(event, version): (&&Stored, i64)| {
        event.version == version
            && event.for_account_id == found.group[0].for_account_id
            && event.metadata.get(RECEIPT) == Some(receipt)
    };
    let is_whole = found.says("commandId", command)
        && found.says("schemaVersion", RECEIPT_SCHEMA)
        && (previous + found.group.len()) as i64 == committed
        && found.group.iter().zip(previous as i64 + 1..).all(carried);
    is_whole.then_some(Some(found)).ok_or(Refused::Reused)
}

/// The creation as it was first carried out, or a refusal when its id did something else.
fn created_before(
    loaded: &Loaded,
    creation: Creation<'_>,
    owner: &str,
) -> Result<Option<Done>, Refused> {
    let Some(prior) = prior(&loaded.events, creation.command)? else {
        return Ok(None);
    };
    let list = loaded.owned(owner)?;
    let event = prior.group[0];
    let at = event.payload.get("createdAt").and_then(Value::as_str);
    let decided = at
        .and_then(|at| list::create(creation, owner, at))
        .ok_or(Refused::Reused)?;
    let same = prior.previous == 0
        && prior.group.len() == 1
        && prior.says("outcome", "created")
        && prior.says("fingerprint", &of_creation(creation, owner))
        && prior.receipt.get("lineResults") == Some(&json!([]))
        && is(event, &decided, owner);
    same.then(|| {
        Some(Done {
            list: list.clone(),
            version: loaded.version(),
            receipt: told(prior.receipt, creation.list, true),
            added: None,
            stored: Vec::new(),
        })
    })
    .ok_or(Refused::Reused)
}

/// `assertLineChangesReceipt`: the addition is decided again on the list as it was, and has to
/// come to the event that is stored.
fn added_before(
    loaded: &Loaded,
    addition: Addition<'_>,
    owner: &str,
) -> Result<Option<Done>, Refused> {
    let Some(prior) = prior(&loaded.events, addition.command)? else {
        return Ok(None);
    };
    let list = loaded.owned(owner)?;
    let fingerprint = if prior.says("fingerprintScheme", SEMANTIC) {
        of_addition(addition, owner, None)
    } else {
        of_addition(addition, owner, Some(prior.previous))
    };
    let event = prior.group[0];
    let at = ["changedAt", "addedAt"]
        .iter()
        .find_map(|key| event.payload.get(key)?.as_str())
        .ok_or(Refused::Reused)?;
    let before = List::told(&loaded.events[..prior.previous])
        .ok()
        .flatten()
        .ok_or(Refused::Reused)?;
    let (decided, added, line) = list::add(&before, addition, at).map_err(|_| Refused::Reused)?;
    let same = prior.group.len() == 1
        && prior.says("outcome", "line-changes-applied")
        && prior.says("fingerprint", &fingerprint)
        && prior.receipt.get("lineResults") == Some(&line_results(added, &line))
        && is(event, &decided, owner);
    same.then(|| {
        Some(Done {
            list: list.clone(),
            version: loaded.version(),
            receipt: told(prior.receipt, addition.list, true),
            added: Some(added),
            stored: Vec::new(),
        })
    })
    .ok_or(Refused::Reused)
}

fn is(stored: &Stored, decided: &NewEvent, owner: &str) -> bool {
    stored.kind == decided.kind
        && stored.payload == decided.payload
        && stored.for_account_id == owner
}

/// `SavedListCommandReceipt`: the stored one without its fingerprint.
fn told(receipt: &Value, list: &str, replayed: bool) -> Value {
    json!({
        "schemaVersion": receipt["schemaVersion"],
        "commandId": receipt["commandId"],
        "listId": list,
        "outcome": receipt["outcome"],
        "previousVersion": receipt["previousVersion"],
        "committedVersion": receipt["committedVersion"],
        "replayed": replayed,
        "lineResults": receipt["lineResults"],
    })
}

fn line_results(added: Added, line: &str) -> Value {
    json!([{ "operationId": OPERATION, "status": added.status(), "lineId": line, "error": null }])
}

/// `fingerprintRequest`
fn fingerprint(kind: &str, input: Value) -> String {
    digest(
        "sha256:",
        &js::identity(&json!({ "kind": kind, "input": input })),
    )
}

fn of_creation(creation: Creation<'_>, owner: &str) -> String {
    let input = json!({
        "commandId": creation.command,
        "listId": creation.list,
        "ownerAccountId": owner,
        "title": creation.title,
    });
    fingerprint("create", input)
}

/// Receipts written before the semantic scheme cover the version the command expected too.
fn of_addition(addition: Addition<'_>, owner: &str, expected: Option<usize>) -> String {
    let mut input = json!({
        "commandId": addition.command,
        "listId": addition.list,
        "ownerAccountId": owner,
        "operations": [{
            "operationId": OPERATION,
            "kind": "add",
            "lineId": addition.line,
            "product": addition.product.json(),
            "trackedQuantity": addition.quantity,
        }],
    });
    match expected {
        None => fingerprint("apply-line-changes:semantic-v1", input),
        Some(version) => {
            input["expectedVersion"] = json!(version);
            fingerprint("apply-line-changes", input)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::product::Product;

    const AT: &str = "2026-12-24T10:00:00.000Z";
    const CREATION: Creation<'static> = Creation {
        command: "slc_new",
        list: "svl_1",
        title: "Caf\u{e9} \"wants\"",
    };

    fn foil() -> Product {
        Product::given(&json!({
            "catalogItemId": "itm_1",
            "productId": "itm_1::finish:foil",
            "selectedOptions": [{ "dimensionId": "finish", "optionId": "foil" }],
        }))
        .unwrap()
    }

    fn addition(product: &Product) -> Addition<'_> {
        Addition {
            command: "slc_add",
            list: "svl_1",
            line: "sll_1",
            product,
            quantity: 2,
        }
    }

    fn stored(version: i64, event: NewEvent, receipt: Value) -> Stored {
        Stored {
            id: format!("evt_{version}"),
            version,
            position: version,
            kind: event.kind.to_owned(),
            payload: event.payload,
            metadata: json!({ RECEIPT: receipt }),
            performed_by_user_id: "usr_1".to_owned(),
            for_account_id: "acc_1".to_owned(),
        }
    }

    fn loaded(events: Vec<Stored>) -> Loaded {
        let list = List::told(&events).unwrap();
        Loaded { events, list }
    }

    fn created() -> Stored {
        let receipt = json!({
            "schemaVersion": RECEIPT_SCHEMA,
            "commandId": "slc_new",
            "fingerprint": of_creation(CREATION, "acc_1"),
            "outcome": "created",
            "previousVersion": 0,
            "committedVersion": 1,
            "lineResults": [],
        });
        stored(1, list::create(CREATION, "acc_1", AT).unwrap(), receipt)
    }

    /// The list after its creation and one addition, whose receipt has this fingerprint.
    fn history(fingerprint: String, scheme: Option<&str>) -> Vec<Stored> {
        let created = created();
        let list = List::told(std::slice::from_ref(&created)).unwrap().unwrap();
        let (event, added, line) = list::add(&list, addition(&foil()), AT).unwrap();
        let mut receipt = json!({
            "schemaVersion": RECEIPT_SCHEMA,
            "commandId": "slc_add",
            "fingerprint": fingerprint,
            "outcome": "line-changes-applied",
            "previousVersion": 1,
            "committedVersion": 2,
            "lineResults": line_results(added, &line),
        });
        if let Some(scheme) = scheme {
            receipt["fingerprintScheme"] = scheme.into();
        }
        vec![created, stored(2, event, receipt)]
    }

    /// The expected values are `fingerprintRequest`'s for the same inputs.
    #[test]
    fn a_fingerprint_is_the_typescript_ones() {
        assert_eq!(
            of_creation(CREATION, "acc_1"),
            "sha256:bebb27e7a73930d660e682b6ed2087016f73beee284fd0e9da4067f7db2f13f0"
        );
        let foil = foil();
        assert_eq!(
            of_addition(addition(&foil), "acc_1", None),
            "sha256:af09a9e5d96eeb2a01028f61febbf5a68d2e36b62d42a75cc476559f6cd15878"
        );
        assert_eq!(
            of_addition(addition(&foil), "acc_1", Some(1)),
            "sha256:9c1cfbf2cb6c1655dc799dd3e1ec120726f63468039832b5ee2fa3f67de9e218"
        );
    }

    #[test]
    fn a_new_list_has_an_id_of_a_list_s_own_kind() {
        let begun = |list| begin(Creation { list, ..CREATION }, "acc_1", AT);
        assert_eq!(begun("svl_1").unwrap().payload["listId"], "svl_1");
        for list in ["", "svl", "sll_1", "SVL_1", " svl_1", "anything"] {
            assert_eq!(begun(list), Err(Refused::Invalid), "{list}");
        }
    }

    #[test]
    fn a_command_sent_again_answers_what_it_did() {
        let foil = foil();
        let semantic = of_addition(addition(&foil), "acc_1", None);
        let older = of_addition(addition(&foil), "acc_1", Some(1));
        for (fingerprint, scheme) in [(semantic, Some(SEMANTIC)), (older, None)] {
            let loaded = loaded(history(fingerprint, scheme));
            let done = added_before(&loaded, addition(&foil), "acc_1")
                .unwrap()
                .unwrap();
            assert!(done.is_replay());
            assert_eq!(done.added, Some(Added::Added));
            let told = done.json();
            assert_eq!(told["receipt"]["replayed"], true);
            assert_eq!(told["receipt"]["lineResults"][0]["lineId"], "sll_1");
            assert_eq!(told["savedList"]["version"], 2);
            let done = created_before(&loaded, CREATION, "acc_1").unwrap().unwrap();
            assert_eq!(done.json()["receipt"]["committedVersion"], 1);
            assert_eq!(done.json()["savedList"]["version"], 2);
        }
        assert!(
            created_before(&Loaded::default(), CREATION, "acc_1")
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn a_new_line_brings_an_id_its_list_does_not_have() {
        let foil = foil();
        let semantic = of_addition(addition(&foil), "acc_1", None);
        let mut events = history(semantic, Some(SEMANTIC));
        let list = List::told(&events).unwrap().unwrap();
        let other = Product {
            item: "itm_2".into(),
            id: "itm_2::".into(),
            options: Vec::new(),
        };
        let of = |command, line, product| Addition {
            command,
            line,
            ..addition(product)
        };
        let added = |addition| decide(&list, addition, AT).map(|(_, added, line)| (added, line));
        assert_eq!(
            added(of("slc_2", "sll_1", &other)),
            Err(Rejected::InvalidLine)
        );
        assert_eq!(
            added(of("slc_2", "sll_2", &other)),
            Ok((Added::Added, "sll_2".into()))
        );
        // The Product's own line takes it, whichever id came with it.
        for line in ["sll_1", "sll_2"] {
            assert_eq!(
                added(of("slc_2", line, &foil)),
                Ok((Added::Merged, "sll_1".into()))
            );
        }

        // What a stream holds already is answered as it was stored.
        let again = of("slc_2", "sll_1", &other);
        let (event, _, line) = list::add(&list, again, AT).unwrap();
        let receipt = json!({
            "schemaVersion": RECEIPT_SCHEMA,
            "commandId": "slc_2",
            "fingerprint": of_addition(again, "acc_1", None),
            "fingerprintScheme": SEMANTIC,
            "outcome": "line-changes-applied",
            "previousVersion": 2,
            "committedVersion": 3,
            "lineResults": line_results(Added::Added, &line),
        });
        events.push(stored(3, event, receipt));
        let done = added_before(&loaded(events), again, "acc_1");
        assert!(done.unwrap().unwrap().is_replay());
    }

    #[test]
    fn an_id_that_did_something_else_is_refused() {
        let foil = foil();
        let semantic = of_addition(addition(&foil), "acc_1", None);
        let events = history(semantic, Some(SEMANTIC));
        let good = loaded(events.clone());
        let more = Addition {
            quantity: 3,
            ..addition(&foil)
        };
        let other_line = Addition {
            line: "sll_2",
            ..addition(&foil)
        };
        let of_creation = Addition {
            command: "slc_new",
            ..addition(&foil)
        };
        for changed in [more, other_line, of_creation] {
            let refused = added_before(&good, changed, "acc_1").unwrap_err();
            assert_eq!(refused, Refused::Reused, "{changed:?}");
        }
        let renamed = Creation {
            title: "Other",
            ..CREATION
        };
        assert_eq!(
            created_before(&good, renamed, "acc_1").unwrap_err(),
            Refused::Reused
        );
        assert_eq!(
            added_before(&good, addition(&foil), "acc_2").unwrap_err(),
            Refused::NotOwner
        );
        // A receipt that does not describe the events it is on proves nothing.
        type Change = fn(&mut Stored);
        let changes: [Change; 6] = [
            |event| event.metadata = json!({}),
            |event| event.metadata[RECEIPT]["committedVersion"] = json!(3),
            |event| event.metadata[RECEIPT]["previousVersion"] = json!(-1),
            |event| event.metadata[RECEIPT]["schemaVersion"] = json!("v0"),
            |event| event.metadata[RECEIPT]["lineResults"][0]["status"] = json!("merged"),
            |event| event.payload["trackedQuantity"] = json!(9),
        ];
        for (at, change) in changes.iter().enumerate() {
            let mut events = events.clone();
            change(&mut events[1]);
            let refused = added_before(&loaded(events), addition(&foil), "acc_1").unwrap_err();
            assert_eq!(refused, Refused::Reused, "change {at}");
        }
    }
}
