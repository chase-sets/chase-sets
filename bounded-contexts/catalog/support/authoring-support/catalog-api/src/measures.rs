//! The sizes the Catalog's products have, and which products have each: `product-measures/api/route.ts`,
//! `profiles.ts` and `domain/profile.ts`. A change and the row every reader of a size uses are
//! stored together, one change at a time, so each is judged against every other profile.

use crate::{
    NAME, Refused, Stop,
    command::{Commands, Event, Record, Seen, not_stored},
    keys::Open,
    measure_impact::{Row, impact},
    measure_sent::{self, Asked, Changes, Command},
    must, sent,
};
use chase_sets_api_mounts::{Answer, Body, Params, coerce, rows::unread};
use chase_sets_event_store::{Param, Pool, Session, StoreError, Type, column};
use chase_sets_projection_runner::{js, postgres::row::node_row};
use http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Number, Value, json};
use std::collections::HashSet;

pub mod first;

pub const ALL: &str = "/api/catalog/product-measure-profiles";
pub const PREVIEW: &str = "/api/catalog/product-measure-profiles/preview";
pub const ONE: &str = "/api/catalog/product-measure-profiles/{id}";
pub const ARCHIVE: &str = "/api/catalog/product-measure-profiles/{id}/archive";

const STREAM: &str = "catalog.product-measure-profile-";
const CREATED: &str = "catalog.product-measure-profile.created";
const REVISED: &str = "catalog.product-measure-profile.revised";
const ARCHIVED: &str = "catalog.product-measure-profile.archived";

const NOT_FOUND: &str = "Product Measure Profile was not found.";

/// The status of a profile that matches Field values, which a reader that does not know them skips.
const BY_FIELD: &str = "active-by-field";

const LOCK: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('catalog.product-measure-profiles', 0))";

const LISTED: &str = r#"SELECT *, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at FROM catalog_product_measure_profiles ORDER BY precedence ASC, key ASC"#;

/// `saveProductMeasureProfile`
const SAVE: &str = "INSERT INTO catalog_product_measure_profiles (profile_id, key, name, status, match_blueprint_id, match_category_ids, match_selected_options, measure_snapshot, precedence, match_field_values, updated_at) VALUES ($1, $2, $3, $10, $4, $5::text::jsonb, $6::text::jsonb, $7::text::jsonb, $8, $9::text::jsonb, now()) ON CONFLICT (profile_id) DO UPDATE SET key = EXCLUDED.key, name = EXCLUDED.name, status = EXCLUDED.status, match_blueprint_id = EXCLUDED.match_blueprint_id, match_category_ids = EXCLUDED.match_category_ids, match_selected_options = EXCLUDED.match_selected_options, measure_snapshot = EXCLUDED.measure_snapshot, precedence = EXCLUDED.precedence, match_field_values = EXCLUDED.match_field_values, updated_at = EXCLUDED.updated_at";

/// `assertMatchesExist`
const MISSING: &str = "SELECT 'Blueprint ' || id AS named FROM unnest($1::text[]) AS id
WHERE NOT EXISTS (SELECT 1 FROM catalog_blueprints WHERE blueprint_id = id AND status <> 'archived')
UNION ALL
SELECT 'Category ' || id FROM unnest($2::text[]) AS id
WHERE NOT EXISTS (SELECT 1 FROM catalog_categories WHERE category_id = id AND status <> 'archived')
UNION ALL
SELECT 'Field ' || id FROM unnest($3::text[]) AS id
WHERE NOT EXISTS (SELECT 1 FROM catalog_fields WHERE field_id = id AND status <> 'archived')
UNION ALL
SELECT 'Option ' || named.option_id || ' of Dimension ' || named.dimension_id
FROM unnest($4::text[], $5::text[]) AS named (dimension_id, option_id)
WHERE NOT EXISTS (
  SELECT 1 FROM catalog_dimension_options AS option
  JOIN catalog_dimensions AS dimension ON dimension.dimension_id = option.dimension_id
  WHERE option.dimension_id = named.dimension_id AND option.option_id = named.option_id
    AND dimension.status <> 'archived'
)";

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Choice {
    dimension_id: String,
    option_id: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct FieldValue {
    field_id: String,
    value: String,
}

fn usual() -> i64 {
    100
}

/// `ProductMeasureProfile`. The lowest precedence wins.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Profile {
    profile_id: String,
    key: String,
    name: String,
    #[serde(default)]
    match_blueprint_id: Option<String>,
    #[serde(default)]
    match_category_ids: Vec<String>,
    #[serde(default)]
    match_selected_options: Vec<Choice>,
    #[serde(default)]
    match_field_values: Vec<FieldValue>,
    #[serde(default = "usual")]
    precedence: i64,
    unit_length_inches: Number,
    unit_width_inches: Number,
    unit_height_inches: Number,
    unit_weight_ounces: Number,
    physical_flags: Vec<String>,
    stack_behavior: String,
    confidence: String,
}

fn trimmed(text: &str) -> String {
    js::trim(text).to_owned()
}

fn once<'a>(items: impl IntoIterator<Item = &'a String>) -> bool {
    let mut seen = HashSet::new();
    items.into_iter().all(|item| seen.insert(item))
}

/// `^[a-z0-9]+(?:-[a-z0-9]+)*$`, and short, since every measure names it.
fn is_key(key: &str) -> bool {
    let is_part = |part: &str| {
        let mut bytes = part.bytes();
        !part.is_empty() && bytes.all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
    };
    key.len() <= 80 && key.split('-').all(is_part)
}

impl Profile {
    /// One that says nothing yet.
    fn blank(id: &str) -> Self {
        let none = || Number::from(0);
        Self {
            profile_id: id.to_owned(),
            key: String::new(),
            name: String::new(),
            match_blueprint_id: None,
            match_category_ids: vec![],
            match_selected_options: vec![],
            match_field_values: vec![],
            precedence: usual(),
            unit_length_inches: none(),
            unit_width_inches: none(),
            unit_height_inches: none(),
            unit_weight_ounces: none(),
            physical_flags: vec![],
            stack_behavior: String::new(),
            confidence: String::new(),
        }
    }

    /// Takes over what a request says of it.
    fn with(mut self, changes: Changes) -> Self {
        fn set<T>(place: &mut T, value: Option<T>) {
            if let Some(value) = value {
                *place = value;
            }
        }
        let options = changes.options.map(|options| {
            let options = options.into_iter();
            let options = options.map(|(dimension_id, option_id)| Choice {
                dimension_id,
                option_id,
            });
            options.collect()
        });
        let fields = changes.fields.map(|fields| {
            let fields = fields.into_iter();
            let fields = fields.map(|(field_id, value)| FieldValue { field_id, value });
            fields.collect()
        });
        set(&mut self.key, changes.key);
        set(&mut self.name, changes.name);
        set(&mut self.match_blueprint_id, changes.blueprint);
        set(&mut self.match_category_ids, changes.categories);
        set(&mut self.match_selected_options, options);
        set(&mut self.match_field_values, fields);
        set(&mut self.precedence, changes.precedence);
        set(&mut self.unit_length_inches, changes.length);
        set(&mut self.unit_width_inches, changes.width);
        set(&mut self.unit_height_inches, changes.height);
        set(&mut self.unit_weight_ounces, changes.weight);
        set(&mut self.physical_flags, changes.flags);
        set(&mut self.stack_behavior, changes.stack);
        set(&mut self.confidence, changes.confidence);
        self
    }

    /// `normalizeProfile`
    fn normalized(mut self) -> Result<Self, Refused> {
        for text in [&mut self.profile_id, &mut self.key, &mut self.name] {
            *text = trimmed(text);
        }
        let blueprint = self.match_blueprint_id.as_deref().map(trimmed);
        self.match_blueprint_id = blueprint.filter(|id| !id.is_empty());
        for id in &mut self.match_category_ids {
            *id = trimmed(id);
        }
        for option in &mut self.match_selected_options {
            option.dimension_id = trimmed(&option.dimension_id);
            option.option_id = trimmed(&option.option_id);
        }
        for field in &mut self.match_field_values {
            field.field_id = trimmed(&field.field_id);
        }
        must(
            !self.profile_id.is_empty(),
            "Product Measure Profile requires an id.",
        )?;
        must(
            is_key(&self.key),
            "Product Measure Profile key must be at most 80 lowercase letters, digits and single hyphens.",
        )?;
        must(
            !self.name.is_empty(),
            "Product Measure Profile requires a name.",
        )?;
        must(
            self.precedence.unsigned_abs() <= 1_000_000,
            "Product Measure Profile precedence must be a whole number between -1000000 and 1000000.",
        )?;
        for (label, value) in [
            ("length", &self.unit_length_inches),
            ("width", &self.unit_width_inches),
            ("height", &self.unit_height_inches),
            ("weight", &self.unit_weight_ounces),
        ] {
            let is_some = value.as_f64().is_some_and(|value| value > 0.0);
            must(
                is_some,
                &format!("Product Measure Profile {label} must be more than zero."),
            )?;
        }
        must(
            once(&self.physical_flags),
            "Product Measure Profile physical flags must be unique.",
        )?;
        self.matches_something()?;
        Ok(self)
    }

    fn matches_something(&self) -> Result<(), Refused> {
        let (categories, options, fields) = (
            &self.match_category_ids,
            &self.match_selected_options,
            &self.match_field_values,
        );
        let is_named = self.match_blueprint_id.is_some()
            || !(categories.is_empty() && options.is_empty() && fields.is_empty());
        must(
            is_named,
            "Product Measure Profile must name a Blueprint, Category, Field value or Option. Otherwise it matches every Product.",
        )?;
        let is_said = |text: &String| !text.is_empty();
        let is_whole = categories.iter().all(is_said)
            && (options.iter()).all(|one| is_said(&one.dimension_id) && is_said(&one.option_id))
            && (fields.iter()).all(|one| is_said(&one.field_id) && is_said(&one.value));
        must(
            is_whole,
            "Product Measure Profile matches must not be empty.",
        )?;
        must(
            once(categories),
            "Product Measure Profile Categories must be unique.",
        )?;
        must(
            once(options.iter().map(|option| &option.dimension_id)),
            "Product Measure Profile can name one Option per Dimension.",
        )?;
        must(
            once(fields.iter().map(|field| &field.field_id)),
            "Product Measure Profile can name one value per Field.",
        )
    }

    /// What of it a measure tells, other than how it is known.
    fn is_sized_as(&self, other: &Self) -> bool {
        let sizes = |profile: &Self| {
            [
                profile.unit_length_inches.clone(),
                profile.unit_width_inches.clone(),
                profile.unit_height_inches.clone(),
                profile.unit_weight_ounces.clone(),
            ]
        };
        sizes(self) == sizes(other)
            && self.physical_flags == other.physical_flags
            && self.stack_behavior == other.stack_behavior
    }

    /// `ProductMeasureSnapshot`, without the Product it is of.
    fn measure(&self, revision: i64) -> Value {
        json!({
            "measureVersion": format!("{}:v{revision}", self.key),
            "unitLengthInches": self.unit_length_inches,
            "unitWidthInches": self.unit_width_inches,
            "unitHeightInches": self.unit_height_inches,
            "unitWeightOunces": self.unit_weight_ounces,
            "physicalFlags": self.physical_flags,
            "stackBehavior": self.stack_behavior,
            "source": "profile",
            "confidence": self.confidence,
        })
    }
}

/// `ProductMeasureProfileState`, with the profile as its last event tells it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct State {
    status: &'static str,
    profile: Value,
    /// Counts the sizes the profile has had. Orders and Listings name the one they recorded.
    measure_revision: i64,
}

impl State {
    fn profile(&self) -> Result<Profile, StoreError> {
        Profile::deserialize(&self.profile).map_err(|_| StoreError::History)
    }

    fn is_archived(&self) -> bool {
        self.status == "archived"
    }
}

impl Record for State {
    fn after(now: Option<Self>, kind: &str, payload: &Value) -> Option<Self> {
        match kind {
            CREATED | REVISED => {
                // Told in the shape of today, whatever an earlier event had no member for.
                let stored = payload.get("profile")?;
                let profile = Profile::deserialize(stored).map(|profile| json!(profile));
                Some(Self {
                    status: "active",
                    profile: profile.unwrap_or_else(|_| stored.clone()),
                    measure_revision: payload.get("measureRevision")?.as_i64()?,
                })
            }
            ARCHIVED => now.map(|now| Self {
                status: "archived",
                ..now
            }),
            _ => None,
        }
    }
}

fn told(kind: &'static str, profile: &Profile, revision: i64) -> Event {
    let payload = json!({ "profile": profile, "measureRevision": revision });
    (kind, payload)
}

/// `decideProductMeasureProfile`. None where the profile is already as asked.
fn decide(
    now: Option<(&State, &Profile)>,
    id: &str,
    command: Command,
) -> Result<Option<Event>, Refused> {
    let known = || now.ok_or_else(|| Refused(NOT_FOUND.into()));
    match command {
        Command::Create(changes) => {
            let profile = Profile::blank(id).with(changes).normalized()?;
            let Some((state, current)) = now else {
                return Ok(Some(told(CREATED, &profile, 1)));
            };
            let id = &profile.profile_id;
            must(
                !state.is_archived() && *current == profile,
                &format!(
                    "Product Measure Profile {id} already exists with other values. Revise it, or use a new id."
                ),
            )?;
            Ok(None)
        }
        Command::Revise(changes) => {
            let (state, current) = known()?;
            must(
                !state.is_archived(),
                "An archived Product Measure Profile cannot be revised.",
            )?;
            let is_known = changes.confidence.is_some();
            let profile = current.clone().with(changes).normalized()?;
            if profile == *current {
                return Ok(None);
            }
            let is_sized = profile.is_sized_as(current);
            must(
                is_sized || is_known,
                "Say how the new size and weight are known: give the confidence with them.",
            )?;
            let is_measured_anew = !is_sized || profile.confidence != current.confidence;
            let revision = state.measure_revision + i64::from(is_measured_anew);
            Ok(Some(told(REVISED, &profile, revision)))
        }
        Command::Archive => {
            let (state, current) = known()?;
            let archived = json!({ "profileId": current.profile_id });
            Ok((!state.is_archived()).then_some((ARCHIVED, archived)))
        }
    }
}

/// `listProductMeasureProfiles`, in the order they match.
async fn listed(db: &mut Session) -> Result<Vec<Map<String, Value>>, Stop> {
    let stored = db.query(LISTED, &[]).await?;
    let rows = stored.iter().map(|row| {
        let row = node_row(row).ok().and_then(readable);
        row.ok_or_else(|| unread().into())
    });
    rows.collect()
}

/// A row with what a profile matches as lists of what can match.
fn readable(mut row: Map<String, Value>) -> Option<Map<String, Value>> {
    let list = |name: &str| {
        let list = row.get(name).and_then(Value::as_array);
        list.map_or(&[][..], Vec::as_slice).iter()
    };
    let categories = list("match_category_ids").map(|id| match id {
        Value::Null => Some("null".into()),
        id => coerce::text(Some(id)),
    });
    let categories: Vec<String> = categories.collect::<Option<_>>()?;
    let pairs = |name: &str, [first, second]: [&str; 2]| {
        let entries = list(name).filter_map(|entry| {
            let (one, other) = (entry.get(first)?.as_str()?, entry.get(second)?.as_str()?);
            Some(json!({ first: one, second: other }))
        });
        Value::Array(entries.collect())
    };
    let options = pairs("match_selected_options", ["dimensionId", "optionId"]);
    let fields = pairs("match_field_values", ["fieldId", "value"]);
    row.insert("match_category_ids".into(), json!(categories));
    row.insert("match_selected_options".into(), options);
    row.insert("match_field_values".into(), fields);
    Some(row)
}

pub async fn list(db: &Pool) -> Result<Value, Stop> {
    let items = listed(&mut db.session().await?).await?;
    let count = items.len();
    Ok(json!({ "items": items, "total": count, "count": count }))
}

/// Of what a profile names, what it did not name before.
fn added<'a, T: PartialEq>(next: &'a [T], now: Option<&'a [T]>) -> impl Iterator<Item = &'a T> {
    let is_known = move |one: &T| now.is_some_and(|now| now.contains(one));
    next.iter().filter(move |one| !is_known(one))
}

/// Checks what a change names for the first time: a profile stays editable after something it
/// already names was archived.
async fn are_there(db: &mut Session, next: &Profile, now: Option<&Profile>) -> Result<(), Stop> {
    let named = next.match_blueprint_id.as_deref();
    let is_new = named != now.and_then(|now| now.match_blueprint_id.as_deref());
    let blueprint: Vec<&str> = named.filter(|_| is_new).into_iter().collect();
    let categories = now.map(|now| &now.match_category_ids[..]);
    let categories = added(&next.match_category_ids, categories);
    let categories: Vec<&str> = categories.map(String::as_str).collect();
    let fields = now.map(|now| &now.match_field_values[..]);
    let fields = added(&next.match_field_values, fields);
    let fields: Vec<&str> = fields.map(|field| field.field_id.as_str()).collect();
    let options = now.map(|now| &now.match_selected_options[..]);
    let options = added(&next.match_selected_options, options);
    let (dimensions, options): (Vec<&str>, Vec<&str>) = options
        .map(|option| (option.dimension_id.as_str(), option.option_id.as_str()))
        .unzip();
    let binds: [Param<'_>; 5] = [
        (&blueprint, Type::TEXT_ARRAY),
        (&categories, Type::TEXT_ARRAY),
        (&fields, Type::TEXT_ARRAY),
        (&dimensions, Type::TEXT_ARRAY),
        (&options, Type::TEXT_ARRAY),
    ];
    let missing = db.query(MISSING, &binds).await?;
    let missing = missing.iter().map(|row| column(row, 0));
    let missing = missing.collect::<Result<Vec<String>, _>>()?;
    let told = format!(
        "Product Measure Profile names records that do not exist or are archived: {}.",
        missing.join(", ")
    );
    Ok(must(missing.is_empty(), &told)?)
}

/// `saveProductMeasureProfile`
async fn save(db: &mut Session, profile: &Profile, state: &State) -> Result<(), Stop> {
    let categories = js::stringify(&json!(profile.match_category_ids));
    let options = js::stringify(&json!(profile.match_selected_options));
    let fields = js::stringify(&json!(profile.match_field_values));
    let measure = js::stringify(&profile.measure(state.measure_revision));
    let status = if !state.is_archived() && !profile.match_field_values.is_empty() {
        BY_FIELD
    } else {
        state.status
    };
    let precedence = i32::try_from(profile.precedence).map_err(|_| unread())?;
    let binds: [Param<'_>; 10] = [
        (&profile.profile_id, Type::TEXT),
        (&profile.key, Type::TEXT),
        (&profile.name, Type::TEXT),
        (&profile.match_blueprint_id, Type::TEXT),
        (&categories, Type::TEXT),
        (&options, Type::TEXT),
        (&measure, Type::TEXT),
        (&precedence, Type::INT4),
        (&fields, Type::TEXT),
        (&status, Type::TEXT),
    ];
    db.execute(SAVE, &binds).await?;
    Ok(())
}

fn rows(listed: Vec<Map<String, Value>>) -> Result<Vec<Row>, Stop> {
    let listed = listed.into_iter().map(Value::Object).collect();
    Ok(chase_sets_api_mounts::rows::read(Value::Array(listed))?)
}

/// Carries out a command, or tells what it would do and stores nothing.
async fn change(commands: &Commands<'_>, asked: Asked, is_preview: bool) -> Result<Value, Stop> {
    let Open(mut db) = Open::begin(commands.db).await?;
    db.batch(LOCK).await?;
    let stream = format!("{STREAM}{}", asked.id);
    let seen = Seen::<State>::on(&mut db, &stream).await?;
    let current = seen.now.as_ref().map(State::profile).transpose()?;
    let is_archival = asked.command == Command::Archive;
    let now = seen.now.as_ref().zip(current.as_ref());
    let event = decide(now, &asked.id, asked.command)?;
    let state = match &event {
        Some((kind, payload)) => State::after(seen.now.clone(), kind, payload),
        None => seen.now.clone(),
    };
    let state = state.ok_or(StoreError::History)?;
    let profile = state.profile()?;
    must(
        profile.profile_id == asked.id,
        "Product Measure Profile id does not match its command.",
    )?;
    let before = rows(listed(&mut db).await?)?;
    let mut others = before.iter();
    if let Some(holder) = others.find(|row| row.key == profile.key && row.profile_id != asked.id) {
        let told = format!(
            "Product Measure Profile key \"{}\" belongs to \"{}\" ({}).",
            profile.key, holder.name, holder.profile_id
        );
        return Err(Refused(told).into());
    }
    if !is_archival {
        are_there(&mut db, &profile, current.as_ref()).await?;
    }
    save(&mut db, &profile, &state).await?;
    let after = rows(listed(&mut db).await?)?;
    let impact = impact(&mut db, &asked.id, &before, &after).await?;
    let mut version = seen.version;
    if is_preview {
        db.rollback().await?;
    } else {
        impact.is_accepted(&asked.id, &asked.accepted)?;
        if let Some(event) = event {
            let stored = commands.append_on(&mut db, &stream, version, [event]);
            let stored = stored.await?;
            db.commit()
                .await
                .map_err(|error| not_stored(error.into()))?;
            commands.commits.record(NAME, &stored);
            version = stored.last().map_or(version, |event| event.version);
        } else {
            db.commit().await?;
        }
    }
    Ok(json!({
        "id": asked.id,
        "version": version,
        "status": state.status,
        "snapshot": state,
        "impact": impact,
    }))
}

pub async fn command(
    commands: &Commands<'_>,
    rule: (&str, &str),
    params: &Params,
    body: Body,
) -> Result<Option<Answer>, Stop> {
    // One that is not JSON says nothing.
    let sent = sent::any(body).await?;
    let sent = sent.unwrap_or_else(|| Value::Object(Map::new()));
    let id = params.get("id");
    sent::without_nul(&json!(id))?;
    let asked = match rule {
        ("POST", ALL) => measure_sent::create(&sent)?,
        ("POST", PREVIEW) => measure_sent::preview(&sent)?,
        ("PUT", ONE) => measure_sent::about("revise", id, sent)?,
        ("POST", ARCHIVE) => measure_sent::about("archive", id, sent)?,
        _ => return Ok(None),
    };
    let told = change(commands, asked, rule.1 == PREVIEW).await?;
    let status = match rule.1 {
        ALL => StatusCode::CREATED,
        _ => StatusCode::OK,
    };
    Ok(Some(Answer::new(status, told)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn whole() -> Value {
        json!({
            "profileId": "pmp_1", "key": " shirt ", "name": "Shirt", "matchBlueprintId": "bpr_1",
            "matchSelectedOptions": [{ "dimensionId": "dim_1", "optionId": " chc_1" }],
            "matchFieldValues": [{ "fieldId": "fld_1", "value": " wool " }],
            "unitLengthInches": 12.0, "unitWidthInches": 10.5, "unitHeightInches": 1,
            "unitWeightOunces": 6, "physicalFlags": ["bendable"],
            "stackBehavior": "stackable-height", "confidence": "measured",
        })
    }

    fn with(name: &str, value: Value) -> Value {
        let mut sent = whole();
        sent[name] = value;
        sent
    }

    /// What a command makes of a profile, as its events are read from the database.
    fn after(now: Option<&State>, asked: Asked) -> Result<Option<State>, String> {
        let current = now.map(|now| now.profile().unwrap());
        let event = decide(now.zip(current.as_ref()), &asked.id, asked.command);
        let event = event.map_err(|refused| refused.0)?;
        Ok(event.map(|(kind, payload)| {
            let mut members: Vec<_> = payload.as_object().unwrap().clone().into_iter().collect();
            members.reverse();
            let payload = Value::Object(members.into_iter().collect());
            State::after(now.cloned(), kind, &payload).unwrap()
        }))
    }

    fn created() -> State {
        let made = after(None, measure_sent::create(&whole()).unwrap());
        made.unwrap().unwrap()
    }

    fn revised(now: &State, changes: Value) -> Result<Option<State>, String> {
        after(
            Some(now),
            measure_sent::about("revise", "pmp_1", changes).unwrap(),
        )
    }

    #[test]
    fn a_new_profile_has_what_it_was_not_given() {
        let State {
            status,
            profile,
            measure_revision,
        } = created();
        assert_eq!((status, measure_revision), ("active", 1));
        assert_eq!(
            js::stringify(&profile),
            r#"{"profileId":"pmp_1","key":"shirt","name":"Shirt","matchBlueprintId":"bpr_1","matchCategoryIds":[],"matchSelectedOptions":[{"dimensionId":"dim_1","optionId":"chc_1"}],"matchFieldValues":[{"fieldId":"fld_1","value":" wool "}],"precedence":100,"unitLengthInches":12,"unitWidthInches":10.5,"unitHeightInches":1,"unitWeightOunces":6,"physicalFlags":["bendable"],"stackBehavior":"stackable-height","confidence":"measured"}"#
        );
    }

    #[test]
    fn an_earlier_profile_is_told_in_the_shape_of_today() {
        let mut profile = created().profile;
        let whole = profile.clone();
        for member in ["matchFieldValues", "precedence"] {
            profile.as_object_mut().unwrap().remove(member);
        }
        let payload = json!({ "profile": profile, "measureRevision": 1 });
        let told = State::after(None, CREATED, &payload).unwrap().profile;
        assert_eq!(told["matchFieldValues"], json!([]));
        assert_eq!(told["precedence"], whole["precedence"]);
    }

    #[test]
    fn the_same_again_changes_nothing() {
        let now = created();
        let again = after(Some(&now), measure_sent::create(&whole()).unwrap());
        assert_eq!(again, Ok(None));
        assert_eq!(revised(&now, json!({ "name": " Shirt" })), Ok(None));
        let archive = || measure_sent::about("archive", "pmp_1", json!({})).unwrap();
        let archived = after(Some(&now), archive()).unwrap().unwrap();
        assert_eq!(archived.status, "archived");
        assert_eq!(after(Some(&archived), archive()), Ok(None));
        let other = measure_sent::create(&with("name", "T-shirt".into())).unwrap();
        for (state, asked) in [
            (&now, other),
            (&archived, measure_sent::create(&whole()).unwrap()),
        ] {
            let refused = after(Some(state), asked).unwrap_err();
            assert!(refused.starts_with("Product Measure Profile pmp_1 already exists"));
        }
        let refused = revised(&archived, json!({})).unwrap_err();
        assert_eq!(
            refused,
            "An archived Product Measure Profile cannot be revised."
        );
    }

    #[test]
    fn a_new_size_counts_only_with_how_it_is_known() {
        let now = created();
        let told = |changes: Value| revised(&now, changes).map(|now| now.unwrap().measure_revision);
        assert_eq!(told(json!({ "name": "T-shirt" })), Ok(1));
        assert_eq!(told(json!({ "confidence": "provider" })), Ok(2));
        assert_eq!(
            told(json!({ "unitWeightOunces": 7, "confidence": "measured" })),
            Ok(2)
        );
        for size in [
            json!({ "unitWeightOunces": 7 }),
            json!({ "physicalFlags": [] }),
        ] {
            let refused = told(size).unwrap_err();
            assert!(refused.starts_with("Say how the new size and weight are known"));
        }
    }

    #[test]
    fn a_profile_that_cannot_be_one_is_told_why() {
        let pair = |id: &str| json!({ "dimensionId": "dim_1", "optionId": id });
        for (name, value, told) in [
            ("key", json!("a--b"), "key must be at most 80"),
            ("key", json!("a".repeat(81)), "key must be at most 80"),
            ("name", json!(" "), "requires a name."),
            (
                "precedence",
                json!(-1_000_001),
                "precedence must be a whole number",
            ),
            (
                "unitHeightInches",
                json!(0),
                "height must be more than zero.",
            ),
            (
                "physicalFlags",
                json!(["metal", "metal"]),
                "physical flags must be unique.",
            ),
            (
                "matchCategoryIds",
                json!(["ctg_1", "ctg_1 "]),
                "Categories must be unique.",
            ),
            (
                "matchSelectedOptions",
                json!([pair("chc_1"), pair("chc_2")]),
                "can name one Option per Dimension.",
            ),
            (
                "matchFieldValues",
                json!([{ "fieldId": "fld_1", "value": "" }]),
                "matches must not be empty.",
            ),
        ] {
            let asked = measure_sent::create(&with(name, value)).unwrap();
            let refused = after(None, asked).unwrap_err();
            assert!(refused.contains(told), "{refused}");
        }
        let nothing =
            json!({ "matchBlueprintId": null, "matchSelectedOptions": [], "matchFieldValues": [] });
        let refused = revised(&created(), nothing).unwrap_err();
        assert!(refused.ends_with("Otherwise it matches every Product."));
        let archive = measure_sent::about("archive", "pmp_1", json!({})).unwrap();
        assert_eq!(after(None, archive), Err(NOT_FOUND.into()));
    }

    #[test]
    fn a_row_tells_only_what_can_match() {
        let row = json!({
            "profile_id": "pmp_1", "match_category_ids": ["ctg_1", 7, null],
            "match_selected_options": [{ "optionId": "chc_1", "dimensionId": "dim_1", "x": 1 }, null, {}],
            "match_field_values": null, "precedence": 1,
        });
        let row = readable(row.as_object().unwrap().clone()).unwrap();
        assert_eq!(
            js::stringify(&Value::Object(row)),
            r#"{"profile_id":"pmp_1","match_category_ids":["ctg_1","7","null"],"match_selected_options":[{"dimensionId":"dim_1","optionId":"chc_1"}],"match_field_values":[],"precedence":1}"#
        );
    }
}
