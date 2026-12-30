//! What a stream tells: patches of read models, as `infrastructure/platform-runtime/realtime-outbox-store.ts`
//! hands them on, and the events they are sent in.

use serde::{Deserialize, de::IgnoredAny};
use serde_json::value::RawValue;
use std::{borrow::Cow, collections::HashMap};

/// A patch as it is stored: `isRealtimeProjectionPatch`.
#[derive(Deserialize)]
struct Patch<'a> {
    #[serde(borrow)]
    kind: Cow<'a, str>,
    #[serde(borrow)]
    context: Cow<'a, str>,
    #[serde(borrow)]
    projection: Cow<'a, str>,
    #[serde(borrow)]
    topics: Vec<Cow<'a, str>>,
    #[serde(borrow)]
    changes: &'a RawValue,
}

#[derive(Deserialize)]
struct Change<'a> {
    #[serde(borrow)]
    op: Cow<'a, str>,
    #[serde(borrow)]
    entity: Cow<'a, str>,
    #[serde(borrow)]
    id: Cow<'a, str>,
    #[serde(default)]
    value: Told,
}

/// Whether a change has a value. It may be null.
#[derive(Default)]
struct Told(bool);

impl<'de> Deserialize<'de> for Told {
    fn deserialize<D: serde::Deserializer<'de>>(from: D) -> Result<Self, D::Error> {
        IgnoredAny::deserialize(from).map(|_| Self(true))
    }
}

/// The changes of a patch, each as its text and the record it sums up, or None when it is no patch.
struct Changes<'a> {
    text: &'a str,
    all: Vec<(&'a str, Option<(String, String)>)>,
}

fn changes(patch: &str) -> Option<Changes<'_>> {
    let read: Patch<'_> = serde_json::from_str(patch).ok()?;
    let is_named = read.kind == "projection.patch"
        && !read.context.is_empty()
        && !read.projection.is_empty()
        && read.topics.iter().all(|topic| !topic.is_empty());
    let text = read.changes.get();
    let raw: Vec<&RawValue> = serde_json::from_str(text).ok()?;
    if !is_named || raw.is_empty() {
        return None;
    }
    let change = |raw: &&'_ RawValue| {
        let text = raw.get();
        let change: Change<'_> = serde_json::from_str(text).ok()?;
        let has_value = change.value.0;
        let is_one = match &*change.op {
            "remove" => true,
            "upsert" | "summary" => has_value,
            _ => false,
        };
        (is_one && !change.entity.is_empty() && !change.id.is_empty()).then(|| {
            let summed = (change.op == "summary")
                .then(|| (change.entity.into_owned(), change.id.into_owned()));
            summed
        })
    };
    let summed: Vec<_> = raw.iter().map(change).collect::<Option<_>>()?;
    let all = raw.iter().map(|raw| raw.get()).zip(summed).collect();
    Some(Changes { text, all })
}

/// `compactRealtimeReplayMessages`: of several summaries of one record only the last is told. A patch with
/// nothing left, and what is no patch, is None.
pub fn compact(patches: &[String]) -> Vec<Option<String>> {
    let read: Vec<Option<Changes<'_>>> = patches.iter().map(|patch| changes(patch)).collect();
    let mut left: HashMap<&(String, String), usize> = HashMap::new();
    let summaries = read.iter().flatten().flat_map(|patch| &patch.all);
    for record in summaries.filter_map(|(_, summed)| summed.as_ref()) {
        *left.entry(record).or_default() += 1;
    }
    let told = patches.iter().zip(&read).map(|(patch, read)| {
        let Changes { text, all } = read.as_ref()?;
        let kept: Vec<&str> = all
            .iter()
            .filter(|(_, summed)| {
                let Some(left) = summed.as_ref().and_then(|record| left.get_mut(record)) else {
                    return true;
                };
                *left -= 1;
                *left == 0
            })
            .map(|(change, _)| *change)
            .collect();
        if kept.is_empty() {
            return None;
        }
        if kept.len() == all.len() {
            return Some(patch.clone());
        }
        // The changes are a part of the patch's own text.
        let from = text.as_ptr() as usize - patch.as_ptr() as usize;
        let (before, after) = (&patch[..from], &patch[from + text.len()..]);
        Some(format!("{before}[{}]{after}", kept.join(",")))
    });
    told.collect()
}

/// `writeSSE` of Hono.
pub fn event(told: &mut String, name: &str, data: &str, id: &str) {
    for part in ["event: ", name, "\ndata: "] {
        told.push_str(part);
    }
    // JSON has a line break only where it means nothing.
    told.extend(data.split(['\r', '\n']));
    for part in ["\nid: ", id, "\n\n"] {
        told.push_str(part);
    }
}

/// `writeRealtimeHeartbeat`. A browser waits a second before it connects again.
pub fn heartbeat(id: &str) -> String {
    format!("event: heartbeat\ndata: {{}}\nid: {id}\nretry: 1000\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn patch(changes: &str) -> String {
        format!(
            r#"{{"kind":"projection.patch","context":"discovery","projection":"p","topics":["item:a"],"changes":[{changes}]}}"#
        )
    }

    const SUMMARY: &str = r#"{"op":"summary","entity":"item","id":"a","value":{"n":1,"at":"é]"}}"#;
    const LATER: &str = r#"{"op":"summary","entity":"item","id":"a","value":{"n":2}}"#;
    const REMOVED: &str = r#"{"op":"remove","entity":"item","id":"a"}"#;

    #[test]
    fn only_the_last_summary_of_a_record_is_told() {
        let given = [
            patch(SUMMARY),
            patch(&format!("{SUMMARY},{REMOVED}")),
            patch(&format!("{REMOVED},{LATER}")),
            patch(REMOVED),
        ];
        let told = compact(&given);
        let expected = [
            None,
            Some(patch(REMOVED)),
            Some(given[2].clone()),
            Some(given[3].clone()),
        ];
        assert_eq!(told, expected);
        // Within one patch too, whose other parts keep their order.
        let twice = r#"{"changes":[C],"topics":[],"projection":"p","context":"c","kind":"projection.patch"}"#;
        let given = twice.replace('C', &format!("{SUMMARY},{LATER}"));
        assert_eq!(compact(&[given]), [Some(twice.replace('C', LATER))]);
    }

    #[test]
    fn what_is_no_patch_is_not_told() {
        let null = r#"{"op":"upsert","entity":"item","id":"a","value":null}"#;
        assert!(compact(&[patch(null)])[0].is_some());
        for given in [
            patch(""),
            patch(r#"{"op":"upsert","entity":"item","id":"a"}"#),
            patch(r#"{"op":"remove","entity":"","id":"a"}"#),
            patch(r#"{"op":"remove","entity":"item","id":7}"#),
            patch(r#"{"op":"move","entity":"item","id":"a","value":1}"#),
            patch(&format!("{REMOVED},7")),
            patch(REMOVED).replace("projection.patch", "other"),
            patch(REMOVED).replace("item:a", ""),
            patch(REMOVED).replace("discovery", ""),
            "{}".into(),
            "[".into(),
        ] {
            assert_eq!(compact(std::slice::from_ref(&given)), [None], "{given}");
        }
    }

    #[test]
    fn an_event_has_its_parts_in_hono_s_order() {
        let mut told = String::new();
        event(&mut told, "projection.patch", "{\"a\":\r\n1}", "c1");
        assert_eq!(told, "event: projection.patch\ndata: {\"a\":1}\nid: c1\n\n");
        assert_eq!(heartbeat("c1"), "event: heartbeat\ndata: {}\nid: c1\nretry: 1000\n\n");
    }
}
