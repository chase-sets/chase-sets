//! Whose picture an Item shows: `promotion/operator-picture.ts`. An event does not say who wrote it,
//! but only promotions write the sizes of a picture.
use super::{
    Entry,
    discovery::Evidence,
    item::{ASSETS_SET, IMAGES_SET, Written},
    list, text,
};
use serde_json::Value;
use std::collections::HashSet;

fn addresses(entry: &Entry) -> &[Value] {
    list(&entry.payload, "imageUrls")
}

/// `showsOperatorPicture`: whether an operator was the last to give this Item a picture's address or
/// to take it away. No promotion gives it another one then.
pub fn shows(evidence: &Evidence, item: &str) -> bool {
    let history = evidence.item_history(item);
    // A plan that was begun has chosen its picture, and only it can be finished.
    let is_picture = |event: &&Written| event.kind == IMAGES_SET || event.kind == ASSETS_SET;
    let mut bindings = evidence.bindings.values().flatten();
    if bindings.any(|bound| {
        bound.execution.as_ref().is_some_and(|execution| {
            history.len() < execution.baseline + execution.expected().count()
                && execution.expected().any(|event| is_picture(&event))
        })
    }) {
        return false;
    }
    if removed(history) {
        return true;
    }
    let Some(last) = history.iter().rfind(|entry| entry.kind == IMAGES_SET) else {
        return false;
    };

    let mut provided = HashSet::new();
    for entry in history.iter().filter(|entry| entry.kind == ASSETS_SET) {
        for set in list(&entry.payload, "productAssetSets") {
            let all = std::iter::once(&set["source"]).chain(list(set, "variants"));
            provided.extend(all.filter_map(|size| text(size, "publicUrl")));
        }
    }
    for record in evidence.sources.values().flat_map(|of| &of.revisions) {
        let named = list(record.facts(), "imageUrls").iter();
        provided.extend(named.filter_map(Value::as_str));
    }
    let mut shown = addresses(last).iter();
    !shown.all(|url| url.as_str().is_some_and(|url| provided.contains(url)))
}

/// `operatorRemovedAddress`: whether the last address was taken away, and by no promotion, which
/// would have taken the sizes away right after.
pub fn removed(history: &[Entry]) -> bool {
    let is_address = |entry: &Entry| entry.kind == IMAGES_SET;
    let Some(last) = history.iter().rposition(is_address) else {
        return false;
    };
    let mut before = history[..last].iter().filter(|entry| is_address(entry));
    let is_emptied = |next: &Entry| {
        next.kind == ASSETS_SET && list(&next.payload, "productAssetSets").is_empty()
    };
    addresses(&history[last]).is_empty()
        && before.any(|entry| !addresses(entry).is_empty())
        && !history.get(last + 1).is_some_and(is_emptied)
}

#[cfg(test)]
mod tests;
