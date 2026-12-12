use std::collections::HashSet;

use indexmap::IndexMap;
use serde_json::Value;

use crate::{
    DecodeError::InvalidPayload,
    envelope::{Decoded, array, truthy},
    localized::{entries, trim_subtitle as trim},
};

#[derive(Default)]
pub struct Aliases<'a> {
    pub buckets: [String; 4],
    pub identity: Vec<&'a str>,
}

fn weight(alias: &Value, kind: &str) -> Decoded<usize> {
    if alias["confidence"] == "generated" {
        return Ok(3);
    }
    let base = match kind {
        "official-equivalent" => 0,
        "set-equivalent" | "series-equivalent" => usize::from(alias["confidence"] != "exact"),
        "species-name" => 1,
        "provider-localized-name" | "literal-translation" => 2,
        "romanization" | "generated-translation" => 3,
        _ => return Err(InvalidPayload("aliasType")),
    };
    Ok((base + usize::from(truthy(&alias["broad"]))).min(3))
}

pub fn collect(map: &Value, enabled: bool) -> Decoded<Aliases<'_>> {
    let mut result = Aliases::default();
    if !enabled {
        return Ok(result);
    }
    let mut hashes = HashSet::new();
    let mut strongest = IndexMap::<&str, usize>::new();
    for alias in entries(map).into_iter().flat_map(|(_, v)| array(v)) {
        let (Some(raw), Some(kind)) = (alias["aliasText"].as_str(), alias["aliasType"].as_str())
        else {
            continue;
        };
        // The term builder sees even aliases eliminated by hash or weight.
        result.identity.push(raw);
        let text = trim(raw);
        if text.is_empty() {
            continue;
        }
        let hash = alias.get("aliasHash");
        if hash.is_some_and(|v| !v.is_null() && !v.is_string()) {
            return Err(InvalidPayload("aliasHash"));
        }
        if !hashes.insert(hash) {
            continue;
        }
        let tier = weight(alias, kind)?;
        let best = strongest.entry(text).or_insert(tier);
        *best = (*best).min(tier);
    }
    for (text, tier) in strongest {
        let bucket = &mut result.buckets[tier];
        if !bucket.is_empty() {
            bucket.push(' ');
        }
        bucket.push_str(text);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn deduplicate_before_promoting_without_reordering() {
        let map = json!({"fr":[
            {"aliasType":"species-name","aliasText":" A ","aliasHash":"1","broad":true},
            {"aliasType":"official-equivalent","aliasText":"B","aliasHash":"2"}],
            "en":[{"aliasType":"official-equivalent","aliasText":"A","aliasHash":"3"},
            {"aliasType":"official-equivalent","aliasText":"C","aliasHash":"3"}]});
        let aliases = collect(&map, true).unwrap();
        assert_eq!(aliases.buckets, ["A B", "", "", ""]);
        assert_eq!(aliases.identity, [" A ", "B", "A", "C"]);
        assert!(collect(&map, false).unwrap().identity.is_empty());
    }

    #[test]
    fn refuse_unrecognized_active_weights() {
        let map = json!({"de":[{"aliasType":"unknown","aliasText":"sample"}]});
        assert!(collect(&map, true).is_err());
        assert!(collect(&map, false).is_ok());
    }
}
