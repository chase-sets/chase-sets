//! The stream that says which Item a key belongs to. `promotion-target-discovery.ts`, its first half.
use super::{
    Entry, Refusal, alike,
    approval::{is_sha256, js_safe},
    item::Written,
    keys::{Key, is_one},
    text,
};
use serde_json::{Value, json};
use std::collections::HashSet;

pub const BOUND: &str = "catalog.promotion-target.bound";
const RELEASED: &str = "catalog.promotion-target.released";
const CONFLICT: &str = "promotion-target-conflicting-binding";
const INVALID: &str = "promotion-target-invalid-binding";

/// `PromotionTargetBinding`
#[derive(Debug, Clone, PartialEq)]
pub struct Binding {
    pub key: Key,
    pub target: String,
    pub execution: Option<Execution>,
}

/// What a plan writes to its Item, and after which of the Item's events.
#[derive(Debug, Clone, PartialEq)]
pub struct Execution {
    /// As it is stored.
    pub told: Value,
    pub fingerprint: String,
    pub baseline: usize,
    /// What each command writes.
    pub batches: Vec<Vec<Written>>,
}

impl Execution {
    pub fn new(fingerprint: &str, baseline: usize, batches: Vec<Vec<Written>>) -> Self {
        let told =
            |Written { kind, payload }: &Written| json!({ "eventType": kind, "payload": payload });
        let batch = |batch: &Vec<Written>| Value::from_iter(batch.iter().map(told));
        let told = json!({
            "planFingerprint": fingerprint,
            "baselineVersion": baseline,
            "batches": Value::from_iter(batches.iter().map(batch)),
        });
        Self {
            told,
            fingerprint: fingerprint.to_owned(),
            baseline,
            batches,
        }
    }

    fn read(told: &Value) -> Option<Self> {
        let fingerprint = text(told, "planFingerprint").filter(|of| is_sha256(of))?;
        let baseline = told.get("baselineVersion")?.as_u64()?;
        let batches = told
            .get("batches")?
            .as_array()
            .filter(|of| of.len() <= 1000)?;
        let written = |event: &Value| {
            let kind = text(event, "eventType").filter(|kind| is_one(kind, 256))?;
            let payload = event.get("payload").filter(|payload| payload.is_object())?;
            Some(Written {
                kind: kind.to_owned().into(),
                payload: payload.clone(),
            })
        };
        let batch = |batch: &Value| -> Option<Vec<Written>> {
            let batch = batch.as_array().filter(|batch| batch.len() <= 100)?;
            batch.iter().map(written).collect()
        };
        let is_whole = told.as_object()?.len() == 3 && baseline <= js_safe();
        Some(Self {
            told: told.clone(),
            fingerprint: fingerprint.to_owned(),
            baseline: usize::try_from(baseline).ok().filter(|_| is_whole)?,
            batches: batches.iter().map(batch).collect::<Option<_>>()?,
        })
    }

    pub fn expected(&self) -> impl Iterator<Item = &Written> {
        self.batches.iter().flatten()
    }

    /// Whether its Item holds all of it, where it was to be.
    pub fn is_complete(&self, history: &[Entry]) -> bool {
        let held = history.get(self.baseline..).unwrap_or_default();
        let expected: Vec<_> = self.expected().collect();
        held.len() >= expected.len() && expected.iter().zip(held).all(|(one, held)| one.is(held))
    }
}

/// What an event of such a stream binds the key to, if it does.
pub fn bound_by(entry: &Entry) -> Result<Option<Binding>, Refusal> {
    Ok(Change::read(entry)?.and_then(|(change, ..)| match change {
        Change::Bound(binding) => Some(binding),
        Change::Released(..) => None,
    }))
}

/// One event of such a stream.
enum Change {
    Bound(Binding),
    /// From an Item.
    Released(Key, String),
}

impl Change {
    fn key(&self) -> &Key {
        match self {
            Self::Bound(binding) => &binding.key,
            Self::Released(key, _) => key,
        }
    }

    /// With its version and its generation, or None for an event that is none.
    fn read(entry: &Entry) -> Result<Option<(Self, u64, u64)>, Refusal> {
        let is_bound = match entry.kind.as_str() {
            BOUND => true,
            RELEASED => false,
            _ => return Ok(None),
        };
        let of = &entry.payload;
        let known: &[&str] = match is_bound {
            true => &[
                "version",
                "key",
                "targetId",
                "operationId",
                "generation",
                "execution",
            ],
            false => &[
                "version",
                "key",
                "previousTargetId",
                "operationId",
                "generation",
                "reason",
            ],
        };
        let read = || {
            let members = of.as_object()?;
            let version = of["version"].as_u64().filter(|of| [1, 2].contains(of))?;
            let generation = of["generation"].as_u64()?;
            let is_whole = (1..=js_safe()).contains(&generation)
                && members
                    .keys()
                    .all(|member| known.contains(&member.as_str()))
                && text(of, "operationId").is_some_and(|id| is_one(id, 2048));
            let target = text(of, known[2]).filter(|id| is_whole && is_one(id, 2048))?;
            let key = Key::read(&of["key"]).ok()?;
            let change = if is_bound {
                let execution = match of.get("execution") {
                    Some(execution) => Some(Execution::read(execution)?),
                    None => None,
                };
                let target = target.to_owned();
                Self::Bound(Binding {
                    key,
                    target,
                    execution,
                })
            } else {
                text(of, "reason").filter(|reason| is_one(reason, 512))?;
                Self::Released(key, target.to_owned())
            };
            Some((change, version, generation))
        };
        read().map(Some).ok_or(Refusal::plain(INVALID))
    }
}

/// `foldPromotionTargetBinding`
pub fn fold(stream: &str, history: &[Entry]) -> Result<Option<Binding>, Refusal> {
    let mut now: Option<Binding> = None;
    for (at, entry) in history.iter().enumerate() {
        let (change, version, generation) = Change::read(entry)?.ok_or(INVALID)?;
        let key = change.key();
        let own = match version {
            1 => key.retained_stream()?,
            _ => key.stream()?,
        };
        let is_canonical = version == 1 || key.canonical()? == *key;
        let before = now.as_ref().map(|now| now.target.as_str());
        let follows = match &change {
            Change::Bound(next) => before.is_none_or(|before| before == next.target),
            Change::Released(_, target) => before == Some(target.as_str()),
        };
        if own != stream || !is_canonical || generation != at as u64 + 1 || !follows {
            return Err(CONFLICT.into());
        }
        now = match change {
            Change::Bound(next) => Some(next),
            Change::Released(..) => None,
        };
    }
    Ok(now)
}

/// `isReleasedFromTargets` of the history of the key's own stream: whether what it says last of
/// any of these Items is that the key was taken from it.
pub fn is_released(key: &Key, targets: &HashSet<&str>, history: &[Entry]) -> Result<bool, Refusal> {
    let identity = key.identity()?;
    for entry in history.iter().rev() {
        let Some((change, ..)) = Change::read(entry)? else {
            return Ok(false);
        };
        if change.key().identity()? != identity {
            return Ok(false);
        }
        match change {
            Change::Bound(now) if targets.contains(now.target.as_str()) => return Ok(false),
            Change::Released(_, from) if targets.contains(from.as_str()) => return Ok(true),
            _ => {}
        }
    }
    Ok(false)
}

/// The event that binds a key to an Item.
pub fn bound(
    key: &Key,
    target: &str,
    operation: &str,
    generation: usize,
    execution: Option<&Execution>,
) -> Written {
    let mut payload = json!({
        "version": 2,
        "key": key.value(),
        "targetId": target,
        "operationId": operation,
        "generation": generation,
    });
    if let Some(execution) = execution {
        payload["execution"] = execution.told.clone();
    }
    Written {
        kind: BOUND.into(),
        payload,
    }
}

/// The event that takes a key from an Item.
pub fn released(
    key: &Key,
    from: &str,
    operation: &str,
    generation: usize,
    reason: &str,
) -> Written {
    Written {
        kind: RELEASED.into(),
        payload: json!({
            "version": 2,
            "key": key.value(),
            "previousTargetId": from,
            "operationId": operation,
            "generation": generation,
            "reason": reason,
        }),
    }
}

/// Whether two of the same plan are the same.
pub fn same(left: &Execution, right: Option<&Execution>) -> bool {
    right.is_some_and(|right| alike(&left.told, &right.told))
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub fn member(id: &str) -> Key {
        Key::Member(id.into())
    }

    pub fn entry(written: Written) -> Entry {
        written.stored()
    }

    fn released(key: &Key, target: &str, generation: usize) -> Entry {
        Entry {
            kind: RELEASED.into(),
            payload: json!({
                "version": 2, "key": key.value(), "previousTargetId": target,
                "operationId": "op", "generation": generation, "reason": "r",
            }),
            corrects: None,
            at: None,
        }
    }

    #[test]
    fn a_key_has_one_item_until_it_is_taken_from_it() {
        let key = member("o");
        let stream = key.stream().unwrap();
        let bind = |target, generation| entry(bound(&key, target, "op", generation, None));
        let history = [
            bind("a", 1),
            bind("a", 2),
            released(&key, "a", 3),
            bind("b", 4),
        ];
        let target = |history: &[Entry]| fold(&stream, history).map(|now| now.map(|of| of.target));
        assert_eq!(target(&history), Ok(Some("b".into())));
        assert_eq!(target(&history[..3]), Ok(None));
        for wrong in [
            vec![bind("a", 1), bind("b", 2)],
            vec![bind("a", 2)],
            vec![released(&key, "a", 1)],
            vec![bind("a", 1), released(&key, "b", 2)],
        ] {
            assert_eq!(target(&wrong), Err(CONFLICT.into()));
        }
        assert_eq!(fold("other", &history[..1]), Err(CONFLICT.into()));
        let mut unknown = bind("a", 1);
        unknown.payload["more"] = 1.into();
        assert_eq!(target(&[unknown]), Err(INVALID.into()));

        let of = |targets: &[&'static str], history: &[Entry]| {
            is_released(&key, &targets.iter().copied().collect(), history).unwrap()
        };
        assert!(of(&["a"], &history) && !of(&["b"], &history) && !of(&["a", "b"], &history));
        assert!(!of(&["a"], &history[..2]) && !of(&["c"], &history));
    }

    #[test]
    fn an_older_binding_is_where_its_key_was_written_as_it_came() {
        let key = Key::read(&json!({
            "level": "item", "providerKey": "P", "externalKey": " Card ",
        }))
        .unwrap();
        let mut old = entry(bound(&key, "a", "op", 1, None));
        assert_eq!(
            fold(&key.stream().unwrap(), &[old.clone()]),
            Err(CONFLICT.into())
        );
        old.payload["version"] = 1.into();
        let read = fold(&key.retained_stream().unwrap(), &[old]).unwrap();
        assert_eq!(read.unwrap().key, key);
    }

    #[test]
    fn what_a_plan_writes_is_read_back_and_compared() {
        let one = |kind: &'static str| Written {
            kind: kind.into(),
            payload: json!({ "a": 1 }),
        };
        let execution = Execution::new(&"a".repeat(64), 1, vec![vec![one("x"), one("y")], vec![]]);
        assert_eq!(Execution::read(&execution.told), Some(execution.clone()));
        let entries = ["w", "x", "y", "z"].map(|kind| entry(one(kind)));
        assert!(execution.is_complete(&entries));
        assert!(!execution.is_complete(&entries[..2]) && !execution.is_complete(&entries[1..]));
        assert!(!execution.is_complete(&[]));
        assert!(same(&execution, Some(&execution)) && !same(&execution, None));
    }
}
