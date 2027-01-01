//! Changes to where a seller keeps stock: the writes of `storage-locations/api/route.ts`, its
//! `runtime.ts` and `domain.ts`.

use crate::mutations::{self, Making, Step, Stop, Work, closed, event, text as bind};
use chase_sets_api_mounts::{Answer, Call, Failed, coerce, rows};
use chase_sets_event_store::{Pool, Stored, Type, create_id, read_stream};
use chase_sets_projection_runner::{js, postgres::row::node_row};
use http::StatusCode;
use serde_json::{Map, Value, json};

const FIELDS: [&str; 5] = [
    "name",
    "description",
    "shipFromCode",
    "shipFromAddress",
    "isArchived",
];
pub const ADDRESS: [&str; 10] = [
    "name",
    "company",
    "line1",
    "line2",
    "city",
    "state",
    "postalCode",
    "country",
    "phone",
    "email",
];
/// What an address cannot do without.
pub const NEEDED: [&str; 6] = ["name", "line1", "city", "state", "postalCode", "country"];
/// More events than any place will ever have.
const MOST: usize = 10_000;

pub const CREATED: &str = "inventory.storage-location.created";
pub const UPDATED: &str = "inventory.storage-location.updated";
pub const ARCHIVED: &str = "inventory.storage-location.archived";

pub const NOT_FOUND: &str = "Storage location not found.";
pub const NOT_CREATED: &str = "Storage location must be created first.";
pub const IS_ARCHIVED: &str = "Archived storage locations cannot be updated.";

pub const FOUND: &str = "SELECT is_archived FROM inventory_storage_locations \
    WHERE storage_location_id = $1 AND account_id = $2";
/// The time an event was stored, which is all a row takes from it that its payload does not say.
macro_rules! stored_at {
    ($place:literal, $version:literal) => {
        concat!(
            "(SELECT recorded_at FROM event_store_events WHERE stream_id = 'inventory.storage-location-' || ",
            $place,
            " AND stream_version = ",
            $version,
            ")"
        )
    };
}
/// `buildStorageLocationProjectionHandlers`. The worker applies the same events again later, which
/// changes nothing.
const ADD: &str = concat!(
    "INSERT INTO inventory_storage_locations (storage_location_id, account_id, name, description, ship_from_code, \
        ship_from_address, is_archived, updated_at) \
    VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, false, ",
    stored_at!("$1", "$7"),
    ") ON CONFLICT (storage_location_id) DO UPDATE \
    SET account_id = EXCLUDED.account_id, name = EXCLUDED.name, description = EXCLUDED.description, \
        ship_from_code = EXCLUDED.ship_from_code, ship_from_address = EXCLUDED.ship_from_address, \
        is_archived = false, updated_at = EXCLUDED.updated_at"
);
const CHANGE: &str = concat!(
    "UPDATE inventory_storage_locations \
    SET name = $2, description = $3, ship_from_code = $4, ship_from_address = $5::text::jsonb, updated_at = ",
    stored_at!("$1", "$6"),
    " WHERE storage_location_id = $1"
);
const ARCHIVE: &str = concat!(
    "UPDATE inventory_storage_locations SET is_archived = true, updated_at = ",
    stored_at!("$1", "$2"),
    " WHERE storage_location_id = $1"
);

/// What `inventoryMutationBoundary` asks of a place.
fn is_accepted(body: &Map<String, Value>) -> bool {
    let is_flag = body.get("isArchived").is_none_or(Value::is_boolean);
    let address = body.get("shipFromAddress").unwrap_or(&Value::Null);
    is_flag && (address.is_null() || closed(address, &ADDRESS).is_some())
}

/// A place as a seller describes it, with the space around each text left out.
#[derive(Clone, Debug, PartialEq)]
pub struct Place {
    name: String,
    description: Option<String>,
    code: String,
    address: Value,
    is_archived: bool,
}

fn optional(text: &str) -> Option<String> {
    let text = js::trim(text);
    (!text.is_empty()).then(|| text.to_owned())
}

/// `String(value ?? "")`, which throws for some objects.
fn text(value: Option<&Value>) -> Result<String, Failed> {
    let text = coerce::text(value).ok_or_else(|| Failed("a field that has no text".into()))?;
    Ok(js::trim(&text).to_owned())
}

impl Place {
    pub fn read(body: &Value) -> Result<Self, Failed> {
        let description = body.get("description").and_then(Value::as_str);
        Ok(Self {
            name: text(body.get("name"))?,
            description: description.and_then(optional),
            code: text(body.get("shipFromCode"))?,
            address: address(body.get("shipFromAddress").unwrap_or(&Value::Null))?,
            is_archived: body["isArchived"] == true,
        })
    }

    /// `normalizeInventoryMutationIntent`. A new place has no id yet.
    fn intent(&self, account: &str, id: Option<&str>, is_archived: bool) -> Value {
        let mut intent = self.told();
        intent["accountId"] = js::trim(account).into();
        if let Some(id) = id {
            intent["storageLocationId"] = js::trim(id).into();
            intent["isArchived"] = is_archived.into();
        }
        intent
    }

    fn told(&self) -> Value {
        json!({
            "name": self.name,
            "description": self.description,
            "shipFromCode": self.code,
            "shipFromAddress": self.address,
        })
    }

    /// The same for an event, whose address has to be whole: `normalizeAddressSnapshot`.
    fn payload(&self, id: &str) -> Result<Value, Failed> {
        if NEEDED.iter().any(|name| self.address[*name] == "") {
            return Err(Failed("a ship-from address that is not whole".into()));
        }
        let mut payload = self.told();
        payload["storageLocationId"] = id.into();
        Ok(payload)
    }
}

/// `parseShipFromAddress`, then what an intent and an event both make of it.
pub fn address(source: &Value) -> Result<Value, Failed> {
    let mut address = Map::new();
    for name in ADDRESS {
        let given = source.get(name).filter(|given| !given.is_null());
        let value = match name {
            "country" => given.map_or(Ok("US".to_owned()), |given| text(Some(given)))?,
            _ => text(given)?,
        };
        let value = match name {
            "country" => value.to_uppercase().into(),
            _ if NEEDED.contains(&name) => value.into(),
            _ => optional(&value).into(),
        };
        address.insert(name.to_owned(), value);
    }
    address.insert("verification".to_owned(), Value::Null);
    Ok(address.into())
}

/// `POST /storage-locations`
pub async fn create(dbs: [&Pool; 2], call: Call) -> Result<Answer, Failed> {
    made(dbs, call, None, StatusCode::CREATED).await
}

/// `PATCH /storage-locations/{id}`
pub async fn update(dbs: [&Pool; 2], call: Call, id: &str) -> Result<Answer, Failed> {
    made(dbs, call, Some(id), StatusCode::OK).await
}

async fn made(
    dbs: [&Pool; 2],
    call: Call,
    id: Option<&str>,
    status: StatusCode,
) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let named = call.header(mutations::NAMED);
    let (attempt, body) = match mutations::asked(call.body, named, &FIELDS, is_accepted).await {
        Ok(asked) => asked,
        Err(refused) => return Ok(refused),
    };
    let place = Place::read(&body)?;
    let account = &caller.account_id;
    let mut making = Making::new(dbs, &caller, call.trace, Some(&attempt), &call.commits, 0);
    let done = async {
        loop {
            let mut work = making.begin().await?;
            let done = match id {
                None => add(&mut work, account, &place, "").await,
                Some(id) => change(&mut work, account, id, &place).await,
            };
            if let Some(done) = making.finish(work, done).await? {
                return Ok::<_, Stop>(done);
            }
        }
    };
    match done.await {
        Ok(told) => {
            let told = json!({ "id": told["storageLocationId"], "version": told["version"] });
            Ok(Answer::new(status, told))
        }
        Err(stop) => stop.answer(),
    }
}

fn result(id: &str, version: i64) -> Value {
    json!({ "storageLocationId": id, "version": version })
}

pub fn stream(id: &str) -> String {
    format!("inventory.storage-location-{id}")
}

/// `createStorageLocation`, as a change or as a part of one.
pub async fn add(
    work: &mut Work<'_>,
    account: &str,
    place: &Place,
    path: &str,
) -> Result<Value, Stop> {
    let step = Step {
        path,
        family: "location-create",
        target: "draft",
        intent: place.intent(account, None, false),
    };
    if let Some(told) = work.accept(&step).await? {
        return Ok(told);
    }
    let id = create_id("loc");
    let mut payload = place.payload(&id)?;
    payload["accountId"] = account.into();
    let version = work.append(stream(&id), 0, event(CREATED, payload)).await?;
    let address = js::stringify(&place.address);
    let binds = [
        bind(&id),
        bind(&account),
        bind(&place.name),
        bind(&place.description),
        bind(&place.code),
        bind(&address),
        (&version, Type::INT8),
    ];
    work.session().execute(ADD, &binds).await?;
    let told = result(&id, version);
    work.complete(&step, &told).await?;
    Ok(told)
}

/// `updateStorageLocation`: the place is told anew, and put away after that when it is asked for.
async fn change(
    work: &mut Work<'_>,
    account: &str,
    id: &str,
    place: &Place,
) -> Result<Value, Stop> {
    let family = if place.is_archived {
        "location-archive"
    } else {
        "location-update"
    };
    let step = Step {
        path: "",
        family,
        target: id,
        intent: place.intent(account, Some(id), place.is_archived),
    };
    if let Some(told) = work.accept(&step).await? {
        return Ok(told);
    }
    let binds = [bind(&id), bind(&account)];
    let rows = work.session().query(FOUND, &binds).await?;
    let row = rows.first().ok_or(Stop::refused(NOT_FOUND))?;
    let row = node_row(row).map_err(|_| rows::unread())?;
    let is_away = row["is_archived"] == true;

    let updating = Step {
        path: "/update",
        family: "location-update",
        target: id,
        intent: place.intent(account, Some(id), false),
    };
    let mut version = match work.accept(&updating).await? {
        Some(told) => told["version"]
            .as_i64()
            .ok_or(Stop::refused(mutations::UNPROVED))?,
        None => {
            let history = read_stream(work.session(), &stream(id), MOST).await?;
            let named = held(&history)?;
            let payload = place.payload(&named)?;
            let version = history.len() as i64;
            let version = work
                .append(stream(id), version, event(UPDATED, payload))
                .await?;
            let address = js::stringify(&place.address);
            let binds = [
                bind(&named),
                bind(&place.name),
                bind(&place.description),
                bind(&place.code),
                bind(&address),
                (&version as _, Type::INT8),
            ];
            work.session().execute(CHANGE, &binds).await?;
            work.complete(&updating, &json!({ "version": version }))
                .await?;
            version
        }
    };
    if place.is_archived && !is_away {
        let archiving = Step {
            path: "/archive",
            family: "location-archive",
            target: id,
            intent: place.intent(account, Some(id), true),
        };
        version = match work.accept(&archiving).await? {
            Some(told) => told["version"]
                .as_i64()
                .ok_or(Stop::refused(mutations::UNPROVED))?,
            None => {
                let payload = json!({ "storageLocationId": id });
                let version = work
                    .append(stream(id), version, event(ARCHIVED, payload))
                    .await?;
                let binds = [bind(&id), (&version as _, Type::INT8)];
                work.session().execute(ARCHIVE, &binds).await?;
                work.complete(&archiving, &json!({ "version": version }))
                    .await?;
                version
            }
        };
    }
    let told = result(id, version);
    work.complete(&step, &told).await?;
    Ok(told)
}

/// The id of the place a stream holds, which can be told anew: `evolveStorageLocation`.
fn held(history: &[Stored]) -> Result<String, Stop> {
    let (mut id, mut is_archived) = (None, false);
    for event in history {
        match event.kind.as_str() {
            CREATED => {
                id = event.payload["storageLocationId"].as_str();
                is_archived = false;
            }
            UPDATED => {}
            ARCHIVED => is_archived = true,
            _ => return Err(Failed("a stored event is not one of a place".into()).into()),
        }
    }
    let id = id.ok_or(Stop::refused(NOT_CREATED))?;
    if is_archived {
        return Err(Stop::refused(IS_ARCHIVED));
    }
    Ok(id.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn address(change: impl FnOnce(&mut Value)) -> Value {
        let mut address = json!({
            "name": " Shop ", "company": " ", "line1": "1 Main St", "city": "Austin", "state": "TX",
            "postalCode": 78701, "country": " us", "phone": null,
        });
        change(&mut address);
        address
    }

    fn place(address: Value) -> Place {
        let body = json!({
            "name": "\u{a0}Back room ", "description": "", "shipFromCode": 7, "shipFromAddress": address,
        });
        Place::read(&body).unwrap()
    }

    #[test]
    fn a_place_is_told_without_the_space_around_it() {
        let told = place(address(|_| ()));
        assert_eq!(
            told.payload("loc_1").unwrap().to_string(),
            concat!(
                r#"{"name":"Back room","description":null,"shipFromCode":"7","shipFromAddress":{"name":"Shop","#,
                r#""company":null,"line1":"1 Main St","line2":null,"city":"Austin","state":"TX","postalCode":"78701","#,
                r#""country":"US","phone":null,"email":null,"verification":null},"storageLocationId":"loc_1"}"#
            )
        );
        // What was not said is empty, and only a text is a description.
        let bare = Place::read(&json!({ "description": 5 })).unwrap();
        assert_eq!((bare.name.as_str(), bare.code.as_str()), ("", ""));
        assert_eq!((bare.description, bare.is_archived), (None, false));
        assert_eq!(bare.address["country"], "US");
    }

    #[test]
    fn an_address_is_whole_or_no_event_has_it() {
        for name in NEEDED {
            let place = place(address(|address| address[name] = " ".into()));
            assert!(place.payload("loc_1").is_err(), "{name}");
        }
        for name in ["company", "line2", "phone", "email"] {
            let place = place(address(|address| address[name] = " x ".into()));
            assert_eq!(
                place.payload("loc_1").unwrap()["shipFromAddress"][name],
                "x"
            );
        }
        // It has no text in JavaScript either.
        let odd = json!({ "name": { "toString": 1 } });
        assert!(Place::read(&odd).is_err());
    }

    #[test]
    fn an_intent_says_which_place_only_when_there_is_one() {
        let place = place(address(|_| ()));
        let added = place.intent(" acc_1 ", None, false);
        assert_eq!(added["accountId"], "acc_1");
        assert!(added.get("storageLocationId").is_none() && added.get("isArchived").is_none());
        let changed = place.intent("acc_1", Some("loc_1"), true);
        assert_eq!(changed["storageLocationId"], "loc_1");
        assert_eq!(changed["isArchived"], true);
    }

    #[test]
    fn a_place_is_told_anew_until_it_is_put_away() {
        let stored = |kind: &str| Stored {
            id: "evt_1".into(),
            version: 1,
            position: 1,
            kind: kind.into(),
            payload: json!({ "storageLocationId": "loc_1" }),
            metadata: Value::Null,
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        };
        let held = |kinds: &[&str]| {
            let history: Vec<Stored> = kinds.iter().map(|kind| stored(kind)).collect();
            held(&history)
        };
        assert_eq!(held(&[CREATED, UPDATED]), Ok("loc_1".into()));
        assert_eq!(held(&[]), Err(Stop::refused(NOT_CREATED)));
        assert_eq!(
            held(&[CREATED, ARCHIVED, UPDATED]),
            Err(Stop::refused(IS_ARCHIVED))
        );
        assert!(matches!(held(&[CREATED, "other"]), Err(Stop::Failed(_))));
    }
}
