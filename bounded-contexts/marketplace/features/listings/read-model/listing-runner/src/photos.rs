//! `transformListingPhotos`'s edits. The photo events carry deltas, so the
//! incumbent rehydrates the stored array, applies one and writes it back.
use crate::Stop;
use chase_sets_projection_runner::js;
use serde_json::Value;
use std::collections::HashMap;

/// One photo edit. A photo id is `None` when the payload omits it: the
/// incumbent compares `undefined`, which a photo without an id matches.
#[derive(Debug, PartialEq)]
pub enum Edit {
    /// `photo-classified`: the matching photos take these members, and lose
    /// one the payload omits (a spread `undefined` that `JSON.stringify` drops).
    Classify {
        photo: Option<Value>,
        fields: Vec<(&'static str, Option<Value>)>,
    },
    /// `photo-replaced`: the matching photos become `replaced`, then the new
    /// photo is appended.
    Replace { photo: Option<Value>, with: Value },
    /// `photo-removed`: the matching photos become `removed`.
    Remove { photo: Option<Value> },
    /// `photos-reordered`: each photo whose `String(photoId)` is a listed
    /// string id takes its last index as `sortOrder`.
    Reorder { order: HashMap<String, usize> },
}

impl Edit {
    /// Only a string id can equal `String(photo.photoId)`; a later duplicate
    /// wins, as it does in the incumbent's `Map`.
    pub fn reorder(ids: &[Value]) -> Self {
        Self::Reorder {
            order: ids
                .iter()
                .enumerate()
                .filter_map(|(index, id)| id.as_str().map(|id| (id.to_owned(), index)))
                .collect(),
        }
    }
}

/// The edited photos' JSON. `evidence` is the stored column, which the
/// incumbent reads as none unless it is an array.
pub fn edit(evidence: &Value, edit: &Edit) -> Result<String, Stop> {
    let photos: &[Value] = match evidence {
        Value::Array(photos) => photos,
        _ => &[],
    };
    // Every edit reads `photo.photoId` of each photo, which throws on null.
    if photos.iter().any(Value::is_null) {
        return Err(Stop::Poison("evidence"));
    }
    let mut out = Vec::with_capacity(photos.len() + 1);
    for photo in photos {
        let id = photo.as_object().and_then(|fields| fields.get("photoId"));
        let (matched, index) = match edit {
            Edit::Classify { photo, .. } | Edit::Replace { photo, .. } | Edit::Remove { photo } => {
                (strict_equal(id, photo.as_ref()), None)
            }
            Edit::Reorder { order } => {
                let index = order.get(&string(id));
                (index.is_some(), index)
            }
        };
        if !matched {
            out.push(photo.clone());
            continue;
        }
        let Value::Object(fields) = photo else {
            return Err(Stop::Spread);
        };
        let mut fields = fields.clone();
        match edit {
            Edit::Classify { fields: set, .. } => {
                for (name, value) in set {
                    match value {
                        Some(value) => fields.insert((*name).to_owned(), value.clone()),
                        None => fields.remove(*name),
                    };
                }
            }
            Edit::Replace { .. } => {
                fields.insert("status".to_owned(), Value::from("replaced"));
            }
            Edit::Remove { .. } => {
                fields.insert("status".to_owned(), Value::from("removed"));
            }
            Edit::Reorder { .. } => {
                fields.insert("sortOrder".to_owned(), Value::from(index.copied()));
            }
        }
        out.push(Value::Object(fields));
    }
    if let Edit::Replace { with, .. } = edit {
        out.push(with.clone());
    }
    Ok(js::stringify(&Value::Array(out)))
}

/// `===` between two parsed values: `undefined` only equals itself, and an
/// array or object never equals a separately parsed one.
fn strict_equal(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(Value::Number(a)), Some(Value::Number(b))) => a.as_f64() == b.as_f64(),
        (Some(Value::Array(_) | Value::Object(_)), _) => false,
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

/// JavaScript's `String(value)` of a parsed value.
fn string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_owned(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => string(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_owned(),
        Some(other) => js::stringify(other),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn edited(evidence: Value, change: Edit) -> Result<Value, Stop> {
        edit(&evidence, &change).map(|text| serde_json::from_str(&text).unwrap())
    }

    #[test]
    fn a_classified_photo_takes_or_loses_each_member() {
        let change = || Edit::Classify {
            photo: Some(json!("p1")),
            fields: vec![("slotId", Some(json!("front"))), ("altText", None)],
        };
        assert_eq!(
            edited(
                json!([{"photoId": "p1", "altText": "a", "url": "u"}, {"photoId": "p2", "altText": "b"}]),
                change()
            ),
            Ok(
                json!([{"photoId": "p1", "slotId": "front", "url": "u"}, {"photoId": "p2", "altText": "b"}])
            )
        );
        // Evidence that is not an array is read as none.
        assert_eq!(edited(json!({"photoId": "p1"}), change()), Ok(json!([])));
        assert_eq!(edited(Value::Null, change()), Ok(json!([])));
    }

    #[test]
    fn a_replaced_photo_is_kept_and_the_new_one_appended() {
        assert_eq!(
            edited(
                json!([{"photoId": 1, "status": "active"}, {"photoId": "1"}]),
                Edit::Replace {
                    photo: Some(json!(1.0)),
                    with: json!({"photoId": "p3"})
                }
            ),
            Ok(json!([{"photoId": 1, "status": "replaced"}, {"photoId": "1"}, {"photoId": "p3"}]))
        );
    }

    #[test]
    fn an_omitted_photo_id_matches_the_photos_without_one() {
        let remove = |photo| Edit::Remove { photo };
        assert_eq!(
            edited(json!([{"url": "u"}, {"photoId": null}]), remove(None)),
            Ok(json!([{"url": "u", "status": "removed"}, {"photoId": null}]))
        );
        assert_eq!(
            edited(json!([{"photoId": null}]), remove(Some(Value::Null))),
            Ok(json!([{"photoId": null, "status": "removed"}]))
        );
        // Two parsed arrays are never the same value.
        assert_eq!(
            edited(json!([{"photoId": ["p"]}]), remove(Some(json!(["p"])))),
            Ok(json!([{"photoId": ["p"]}]))
        );
        assert_eq!(edited(json!(["text"]), remove(None)), Err(Stop::Spread));
        assert_eq!(
            edited(json!(["text"]), remove(Some(json!("p1")))),
            Ok(json!(["text"]))
        );
    }

    #[test]
    fn a_reorder_takes_the_last_index_of_each_string_id() {
        assert_eq!(
            edited(
                json!([{"photoId": "a"}, {"photoId": 7}, {"photoId": "c", "sortOrder": 4}, {"photoId": ["x", null]}]),
                Edit::reorder(&[json!("a"), json!("7"), json!(8), json!("a"), json!("x,")])
            ),
            Ok(json!([
                {"photoId": "a", "sortOrder": 3},
                {"photoId": 7, "sortOrder": 1},
                {"photoId": "c", "sortOrder": 4},
                {"photoId": ["x", null], "sortOrder": 4}
            ]))
        );
    }

    #[test]
    fn a_null_photo_throws_whatever_the_edit() {
        for change in [
            Edit::Remove { photo: None },
            Edit::reorder(&[]),
            Edit::Replace {
                photo: None,
                with: Value::Null,
            },
        ] {
            assert_eq!(
                edited(json!(["text", null]), change),
                Err(Stop::Poison("evidence"))
            );
        }
    }
}
