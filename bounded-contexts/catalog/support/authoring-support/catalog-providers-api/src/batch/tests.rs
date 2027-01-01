use std::collections::HashMap;

use super::*;

/// What features/scope-sync-batches/api/native-batch-cases.test.ts writes.
const CASES: &str = include_str!("cases.ndjson");

fn text(row: &Value, name: &str) -> String {
    row[name].as_str().unwrap_or_default().to_owned()
}

fn record(row: &Value) -> Record {
    Record {
        id: text(row, "scope_record_id"),
        version: text(row, "updated_at"),
        status: text(row, "lifecycle_status"),
        kind: text(row, "scope_kind"),
        domain: text(row, "product_domain"),
    }
}

fn accepted(row: &Value) -> Accepted {
    let unit = text(row, "unit_key");
    Accepted {
        mapping: Mapping {
            scope_record_id: text(row, "scope_record_id"),
            unit_key: js::trim(&unit).to_owned(),
            mapping_id: text(row, "mapping_id"),
            mapping_version: text(row, "updated_at"),
            disposition: row["disposition"].as_str().map(str::to_owned),
            ..Mapping::default()
        },
        unit,
        review: text(row, "review_status"),
    }
}

fn list<T>(of: &Value, read: impl Fn(&Value) -> T) -> Vec<T> {
    of.as_array().unwrap().iter().map(read).collect()
}

#[test]
fn a_batch_is_previewed_as_the_typescript_does() {
    let mut seen = HashMap::<String, usize>::new();
    for line in CASES.lines() {
        let case: Value = serde_json::from_str(line).unwrap();
        let name = &case["name"];
        let chosen = match Chosen::read(&case["sent"]) {
            Ok(chosen) => chosen,
            Err(Refused(told)) => {
                assert_eq!(json!(told), case["refused"], "{name}");
                *seen.entry("refused".into()).or_default() += 1;
                continue;
            }
        };
        assert_eq!(case["refused"], Value::Null, "{name}");
        let records = list(&case["records"], record);
        let mappings = list(&case["mappings"], accepted);
        let (mut plans, mut excluded) = (Vec::new(), Vec::new());
        for record in &records {
            let wanted = Wanted::of(record, &mappings, &chosen.selection);
            let needed = &case["needed"][&record.id];
            assert_eq!(
                wanted.is_mapped(),
                needed.is_array(),
                "{name}: {}",
                record.id
            );
            let needed = needed.as_array().into_iter().flatten();
            let needed: Vec<String> = needed.map(|unit| unit.as_str().unwrap().into()).collect();
            let planned = &case["planned"][&record.id];
            let scope = wanted.scope(&needed);
            assert_eq!(scope, planned["scope"], "{name}: {}", record.id);
            match wanted.told(&needed, scope, planned["plan"].clone()) {
                Told::Planned(plan) => plans.push(plan),
                Told::Excluded(one) => excluded.push(one),
            }
        }
        let told: Vec<Value> = plans
            .iter()
            .map(|Plan(plan)| {
                let mut plan = plan.clone();
                plan.as_object_mut()
                    .unwrap()
                    .shift_remove("participationPreview");
                plan
            })
            .collect();
        // As text, because the order of the members is kept too.
        assert_eq!(json!(told).to_string(), case["plans"].to_string(), "{name}");
        let preview = preview(&chosen, &plans, &excluded, "2027-01-06T07:08:09.010Z");
        assert_eq!(preview.to_string(), case["preview"].to_string(), "{name}");
        *seen.entry(text(&preview, "status")).or_default() += 1;
    }
    assert_eq!(seen.len(), 4, "{seen:?}");
}

#[test]
fn what_a_scope_needs_is_told_by_its_plan() {
    let plan = json!({ "units": [
        { "unitKey": "one", "requirement": "required" },
        { "unitKey": "two", "requirement": "optional" },
        { "unitKey": "three", "requirement": "required" },
    ] });
    assert_eq!(needed(&plan), ["one", "three"]);
}

fn wants(more: Value) -> Value {
    let mut sent =
        json!({ "selection": { "mode": "ids", "scopeRecordIds": [] }, "planFingerprint": " p " });
    for (name, value) in more.as_object().unwrap() {
        sent[name] = value.clone();
    }
    sent
}

#[test]
fn a_confirmation_names_the_plan_and_the_preview_it_is_of() {
    let read = |more| Confirmed::read(&wants(more));
    let plain = read(json!({ "previewedAt": "soon" })).unwrap().unwrap();
    assert_eq!(
        (plain.fingerprint.as_str(), plain.previewed_at),
        ("p", None)
    );
    let again = |at: Value| read(json!({ "importAgain": true, "previewedAt": at }));
    let at = again(json!(" 2027-03-02T05:04:05.6789+02:00 "))
        .unwrap()
        .unwrap();
    assert_eq!(at.previewed_at.as_deref(), Some("2027-03-02T03:04:05.678Z"));
    // Only the TypeScript API knows whether these are times.
    assert!(again(json!("Jan 2 2027")).unwrap().is_none());
    assert!(again(json!("soon")).unwrap().is_none());
    for (more, told) in [
        (
            json!({ "planFingerprint": " " }),
            "planFingerprint is required.",
        ),
        (
            json!({ "planFingerprint": 1 }),
            "planFingerprint is required.",
        ),
        (
            json!({ "importAgain": true, "previewedAt": 5 }),
            "previewedAt is required to import again. Send the preview's resolvedAt.",
        ),
    ] {
        assert_eq!(read(more).unwrap_err(), Refused(told.into()));
    }
}

#[test]
fn a_batch_starts_only_as_it_was_looked_at() {
    let confirmed = Confirmed::read(&wants(json!({}))).unwrap().unwrap();
    let code = |plan: &str, is_allowed: bool| {
        let current = json!({ "planFingerprint": plan, "confirmAllowed": is_allowed });
        confirmed.refusal(&current).map(|(code, _)| code)
    };
    assert_eq!(code("p", true), None);
    assert_eq!(code("p", false), Some("scope_sync_batch_blocked"));
    assert_eq!(code("q", false), Some("scope_sync_batch_stale_preview"));
}
