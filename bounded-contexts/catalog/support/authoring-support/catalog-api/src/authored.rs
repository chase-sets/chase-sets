//! What Categories, display templates, reference types and reference records have in common. One
//! event writes all there is to know about a record, and a record goes from draft to active, to
//! deprecated and to archived.

use crate::{
    Refused, Stop,
    command::{Commands, Event, Record, Status},
    keys, must, sent,
};
use chase_sets_api_mounts::{Answer, Body, Params};
use http::StatusCode;
use serde::{Serialize, Serializer, ser::SerializeMap};
use serde_json::{Map, Value, json};
use std::marker::PhantomData;

/// The events of a kind of record, and what the names of its streams begin with.
pub struct Events {
    pub stream: &'static str,
    pub created: &'static str,
    pub revised: &'static str,
    pub published: &'static str,
    pub deprecated: &'static str,
    pub archived: &'static str,
}

macro_rules! events {
    ($stream:literal) => {
        $crate::authored::Events {
            stream: $stream,
            created: concat!($stream, ".created"),
            revised: concat!($stream, ".revised"),
            published: concat!($stream, ".published"),
            deprecated: concat!($stream, ".deprecated"),
            archived: concat!($stream, ".archived"),
        }
    };
}

/// The paths of a kind of record.
macro_rules! paths {
    ($all:literal) => {
        pub const ALL: &str = $all;
        pub const ONE: &str = concat!($all, "/{id}");
        pub const PUBLISH: &str = concat!($all, "/{id}/publish");
        pub const DEPRECATE: &str = concat!($all, "/{id}/deprecate");
        pub const ARCHIVE: &str = concat!($all, "/{id}/archive");
    };
}

pub(crate) use {events, paths};

/// A kind of record. A value of it is what a caller writes about one.
pub(crate) trait Kind: Sized + Send + Sync + 'static {
    /// Where all of them are. The other paths begin with it.
    const ALL: &'static str;
    const EVENTS: Events;
    /// What an id begins with, and what a caller names it.
    const ID: (&'static str, &'static str);
    /// What a caller is told one is, and many are.
    const ONE: &'static str;
    const MANY: &'static str;
    /// What an answer says about a record, in its order.
    const MEMBERS: &'static [&'static str];
    /// Events in its streams that leave a record as it is.
    const BESIDE: &'static [&'static str] = &[];
    /// Whether one that was never published can be archived.
    const DRAFTS_END: bool = false;

    /// Puts in what the event that made or revised a record left unsaid. `before` is what the
    /// record said until then.
    fn unsaid(_said: &mut Map<String, Value>, _before: Option<&Map<String, Value>>) {}

    /// Reads a body, before anyone looks at the record.
    fn sent(body: &Value) -> Result<Self, Refused>;

    /// What the event says, once the record is known to take it.
    fn payload(self, now: Option<&Written<Self>>) -> Result<Value, Refused>;

    /// What is wrong with what a caller writes, whatever the record is by now.
    fn holds(&self) -> Result<(), Refused> {
        Ok(())
    }

    /// Whether the record `id` can be this, once it is known to take a change.
    fn suits(&self, _id: &str) -> Result<(), Refused> {
        Ok(())
    }

    /// What has to hold besides, looked at before the status of the record `id` is.
    fn check(
        _commands: &Commands<'_>,
        _id: &str,
        _now: Option<&Written<Self>>,
        _command: &Command<Self>,
    ) -> impl Future<Output = Result<(), Stop>> + Send {
        async { Ok(()) }
    }

    /// The key a command gives the record that is `now` so, if no other may have it.
    fn claims(_command: &Command<Self>, _now: Option<&Written<Self>>) -> Option<String> {
        None
    }
}

/// A record as its events wrote it. What an event does not say, an answer does not either.
#[derive(Debug)]
pub struct Written<K> {
    pub id: String,
    pub status: Status,
    said: Map<String, Value>,
    kind: PhantomData<fn() -> K>,
}

impl<K> Written<K> {
    pub fn said(&self, member: &str) -> Option<&Value> {
        self.said.get(member)
    }

    /// A text it has, or an empty one.
    pub fn text(&self, member: &str) -> &str {
        let text = self.said(member).and_then(Value::as_str);
        text.unwrap_or_default()
    }
}

impl<K: Kind> Serialize for Written<K> {
    fn serialize<S: Serializer>(&self, to: S) -> Result<S::Ok, S::Error> {
        let mut map = to.serialize_map(None)?;
        for member in K::MEMBERS {
            match *member {
                "id" => map.serialize_entry("id", &self.id)?,
                "status" => map.serialize_entry("status", &self.status)?,
                member => {
                    if let Some(said) = self.said.get(member) {
                        map.serialize_entry(member, said)?;
                    }
                }
            }
        }
        map.end()
    }
}

impl<K: Kind> Record for Written<K> {
    fn after(now: Option<Self>, kind: &str, payload: &Value) -> Option<Self> {
        let events = K::EVENTS;
        let written = |id, status, before: Option<&Map<String, Value>>| {
            let mut said = payload.as_object()?.clone();
            K::unsaid(&mut said, before);
            Some(Self {
                id,
                status,
                said,
                kind: PhantomData,
            })
        };
        let Some(now) = now else {
            let id = payload.get(K::ID.1)?.as_str()?.to_owned();
            return written(id, Status::Draft, None).filter(|_| kind == events.created);
        };
        let status = match kind {
            kind if kind == events.revised => {
                return written(now.id, now.status, Some(&now.said));
            }
            kind if kind == events.published => Status::Active,
            kind if kind == events.deprecated => Status::Deprecated,
            kind if kind == events.archived => Status::Archived,
            kind if K::BESIDE.contains(&kind) => now.status,
            _ => return None,
        };
        Some(Self { status, ..now })
    }
}

#[derive(Clone, Debug)]
pub enum Command<K> {
    Create(String, K),
    Revise(K),
    Publish,
    Deprecate,
    Archive,
}

impl<K: Kind> Command<K> {
    pub fn decide(self, now: Option<&Written<K>>) -> Result<Event, Refused> {
        let (one, many, events) = (K::ONE, K::MANY, K::EVENTS);
        if let Self::Create(_, about) | Self::Revise(about) = &self {
            about.holds()?;
        }
        if let Self::Create(id, about) = self {
            must(now.is_none(), &format!("{one} has already been created."))?;
            about.suits(&id)?;
            let mut payload = about.payload(None)?;
            payload[K::ID.1] = id.into();
            return Ok((events.created, payload));
        }
        let now = now.ok_or_else(|| Refused(format!("{one} must be created first.")))?;
        let (from, was, done, event) = match self {
            Self::Create(..) => unreachable!("a record is created above"),
            Self::Revise(about) => {
                let is_over = now.status == Status::Archived;
                must(!is_over, &format!("Archived {many} cannot be revised."))?;
                about.suits(&now.id)?;
                return Ok((events.revised, about.payload(Some(now))?));
            }
            Self::Publish => (Status::Draft, "draft", "published", events.published),
            Self::Deprecate => (Status::Active, "active", "deprecated", events.deprecated),
            Self::Archive if K::DRAFTS_END => {
                let ends = matches!(now.status, Status::Draft | Status::Deprecated);
                let told = format!("Only draft or deprecated {many} can be archived.");
                must(ends, &told)?;
                return Ok((events.archived, json!({})));
            }
            Self::Archive => (
                Status::Deprecated,
                "deprecated",
                "archived",
                events.archived,
            ),
        };
        let told = format!("Only {was} {many} can be {done}.");
        must(now.status == from, &told)?;
        Ok((event, json!({})))
    }
}

/// Which record a request changes, and how. None for a rule that is not about one.
async fn asked<K: Kind>(
    (method, path): (&str, &str),
    params: &Params,
    body: Body,
) -> Result<Option<(String, Command<K>)>, Stop> {
    let id_of = |given: Option<&str>| sent::id(given, K::ID.0, K::ID.1);
    let Some(path) = path.strip_prefix(K::ALL) else {
        return Ok(None);
    };
    if (method, path) == ("POST", "") {
        let body = sent::json(body).await?;
        let id = id_of(body.get(K::ID.1).and_then(Value::as_str))?;
        let create = Command::Create(id.clone(), K::sent(&body)?);
        return Ok(Some((id, create)));
    }
    let id = id_of(Some(params.get("id")))?;
    let command = match (method, path) {
        ("PUT", "/{id}") => Command::Revise(K::sent(&sent::json(body).await?)?),
        ("POST", "/{id}/publish") => Command::Publish,
        ("POST", "/{id}/deprecate") => Command::Deprecate,
        ("POST", "/{id}/archive") => Command::Archive,
        _ => return Ok(None),
    };
    Ok(Some((id, command)))
}

/// Carries out the command behind a rule. None for a rule that is not about a record of the kind.
pub async fn command<K: Kind>(
    commands: &Commands<'_>,
    rule: (&str, &str),
    params: &Params,
    body: Body,
) -> Result<Option<Answer>, Stop> {
    let Some((id, command)) = asked::<K>(rule, params, body).await? else {
        return Ok(None);
    };
    let status = match command {
        Command::Create(..) => StatusCode::CREATED,
        _ => StatusCode::OK,
    };
    let stream = format!("{}-{id}", K::EVENTS.stream);
    let seen = commands.look::<Written<K>>(&stream).await?;
    K::check(commands, &id, seen.now.as_ref(), &command).await?;
    let told = if let Some(key) = K::claims(&command, seen.now.as_ref()) {
        keys::give(commands, (&stream, &id), &key, |now| command.decide(now)).await?
    } else {
        let event = command.decide(seen.now.as_ref())?;
        commands.change(&stream, &id, seen, [event]).await?
    };
    Ok(Some(Answer::new(status, told)))
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// A record, and what becomes of it.
    pub struct Life<K>(pub Option<Written<K>>);

    impl<K: Kind> Life<K> {
        pub fn does(&mut self, command: Command<K>) -> Result<Value, String> {
            let decided = command.decide(self.0.as_ref());
            let (kind, payload) = decided.map_err(|refused| refused.0)?;
            self.0 = Written::after(self.0.take(), kind, &payload);
            assert!(self.0.is_some(), "{kind}");
            Ok(payload)
        }

        /// The record as it is answered.
        pub fn told(&self) -> String {
            serde_json::to_string(&self.0).unwrap()
        }
    }

    /// Takes a new record through everything that can become of it.
    pub fn lives<K: Kind + Clone>(about: K) {
        let (one, many, events) = (K::ONE, K::MANY, K::EVENTS);
        let mut life = Life::<K>(None);
        let refused = life.does(Command::Publish).unwrap_err();
        assert_eq!(refused, format!("{one} must be created first."));
        let create = Command::Create("x_1".into(), about.clone());
        let created = life.does(create.clone()).unwrap();
        assert_eq!(created[K::ID.1], "x_1");
        let refused = life.does(create).unwrap_err();
        assert_eq!(refused, format!("{one} has already been created."));
        for (step, was, done, status) in [
            (Command::Publish, "draft", "published", "active"),
            (Command::Deprecate, "active", "deprecated", "deprecated"),
            (Command::Archive, "deprecated", "archived", "archived"),
        ] {
            assert_eq!(life.does(step.clone()).unwrap(), json!({}));
            let refused = life.does(step).unwrap_err();
            let was = match status {
                "archived" if K::DRAFTS_END => "draft or deprecated",
                _ => was,
            };
            assert_eq!(refused, format!("Only {was} {many} can be {done}."));
            let revised = life.does(Command::Revise(about.clone()));
            if status == "archived" {
                let refused = format!("Archived {many} cannot be revised.");
                assert_eq!(revised, Err(refused));
            } else {
                assert!(revised.unwrap().get(K::ID.1).is_none());
            }
            let now = serde_json::to_value(&life.0).unwrap();
            assert_eq!(now["id"], "x_1");
            assert_eq!(now["status"], status);
        }
        let mut draft = Life::<K>(None);
        draft.does(Command::Create("x_2".into(), about)).unwrap();
        let ended = draft.does(Command::Archive);
        if K::DRAFTS_END {
            assert_eq!(ended.unwrap(), json!({}));
            assert_eq!(draft.0.unwrap().status, Status::Archived);
        } else {
            let refused = format!("Only deprecated {many} can be archived.");
            assert_eq!(ended.unwrap_err(), refused);
        }
        for kind in K::BESIDE {
            let before = life.told();
            life.0 = Written::after(life.0.take(), kind, &json!({}));
            assert_eq!(life.told(), before);
        }
        let named = json!({ K::ID.1: "x_1" });
        let first = |kind: &str| Written::<K>::after(None, kind, &named);
        for kind in [events.revised, events.published].iter().chain(K::BESIDE) {
            assert!(first(kind).is_none(), "{kind}");
        }
        for kind in [events.created, "catalog.renamed"] {
            let now = first(events.created);
            assert!(now.is_some());
            assert!(Written::after(now, kind, &named).is_none(), "{kind}");
        }
    }
}
