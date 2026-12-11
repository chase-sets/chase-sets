#[path = "support/capture_planner.rs"]
mod planner;
use planner::Fixture;

use catalog_scope_sync_count_quote::{
    CapturePlannerObservation, CapturePlannerReadMode, CapturedPlannerRead,
    PlannerObservationRefused, capture_count_planner_read,
};
use serde_json::{
    Value, from_str, json,
    value::{RawValue, to_raw_value},
};

impl Fixture {
    fn project(
        &self,
        mode: CapturePlannerReadMode<'_>,
    ) -> Result<CapturedPlannerRead, PlannerObservationRefused> {
        let grounded = self.resolved();
        let request = match mode {
            CapturePlannerReadMode::Preview => self.expected["requestId"].as_str().unwrap(),
            CapturePlannerReadMode::PreConfirm { .. } => {
                self.confirmation["requestId"].as_str().unwrap()
            }
        };
        capture_count_planner_read(
            request,
            mode,
            CapturePlannerObservation {
                preview: &grounded.preview,
                plans: &grounded
                    .plans
                    .iter()
                    .map(Box::as_ref)
                    .collect::<Vec<&RawValue>>(),
                winners: &grounded
                    .winners
                    .iter()
                    .map(Box::as_ref)
                    .collect::<Vec<&RawValue>>(),
            },
        )
    }
}

fn decode(raw: &RawValue) -> Value {
    from_str(raw.get()).unwrap()
}

#[test]
fn projects_the_incumbent_preview_and_preconfirm_evidence_from_one_observation() {
    let f = Fixture::incumbent();
    let projected = f.project(CapturePlannerReadMode::Preview).unwrap();
    assert_eq!(decode(&projected.evidence), f.expected);
    assert_eq!(
        projected.response.get(),
        to_raw_value(&f.preview).unwrap().get()
    );
    assert!(!projected.evidence.get().contains("provider-sample-omitted"));
    let compared = f.preview["planFingerprint"].as_str().unwrap();
    let confirmed = f
        .project(CapturePlannerReadMode::PreConfirm {
            compared_fingerprint: compared,
        })
        .unwrap();
    let mut expected = f.expected.as_object().unwrap().clone();
    expected.extend(f.confirmation.as_object().unwrap().clone());
    assert_eq!(decode(&confirmed.evidence), Value::Object(expected));
    assert_eq!(
        decode(&confirmed.response),
        json!({
            "comparedFingerprint":compared,"currentFingerprint":compared,
            "eligible":true,"effectsCapability":false,"refusal":null
        })
    );
}

#[test]
fn preconfirm_derives_stale_before_blocked_and_preserves_distinct_wire_codes() {
    let mut f = Fixture::incumbent();
    f.preview["confirmAllowed"] = json!(false);
    f.preview["status"] = json!("blocked");
    f.preview["blockers"] = json!([{
        "code":"low-credits","scopeRecordId":null,"providerKey":"scrydex","message":"drop me"
    }]);
    let blocked = f.project(CapturePlannerReadMode::Preview).unwrap();
    assert_eq!(
        decode(&blocked.evidence)["refusal"],
        "scope-sync-batch-blocked"
    );
    assert!(!blocked.evidence.get().contains("drop me"));
    assert_eq!(decode(&blocked.response), f.preview);
    let fingerprint = f.preview["planFingerprint"].as_str().unwrap();
    let blocked = f
        .project(CapturePlannerReadMode::PreConfirm {
            compared_fingerprint: fingerprint,
        })
        .unwrap();
    assert_eq!(
        decode(&blocked.evidence)["refusal"],
        "scope-sync-batch-blocked"
    );
    assert_eq!(
        decode(&blocked.response)["refusal"],
        "scope_sync_batch_blocked"
    );
    let stale = f
        .project(CapturePlannerReadMode::PreConfirm {
            compared_fingerprint: &"0".repeat(64),
        })
        .unwrap();
    assert_eq!(
        decode(&stale.evidence)["refusal"],
        "scope-sync-batch-stale-preview"
    );
    assert_eq!(
        decode(&stale.response)["refusal"],
        "scope_sync_batch_stale_preview"
    );
    assert_eq!(decode(&stale.response)["effectsCapability"], false);
}

#[test]
fn refuses_incomplete_duplicate_unselected_or_merely_id_matching_winners() {
    use CapturePlannerReadMode::Preview;
    let mut missing = Fixture::incumbent();
    missing.winners.pop();
    assert_eq!(
        missing.project(Preview).unwrap_err(),
        PlannerObservationRefused
    );

    let mut duplicate = Fixture::incumbent();
    duplicate.winners[0] = duplicate.winners[1].clone();
    assert_eq!(
        duplicate.project(Preview).unwrap_err(),
        PlannerObservationRefused
    );

    let mut altered = Fixture::incumbent();
    // This still names the identical source ID, query, unit, and count.
    altered.winners[0]["source"]["observedAt"] = json!("2026-10-13T07:00:00.000Z");
    assert_eq!(
        altered.project(Preview).unwrap_err(),
        PlannerObservationRefused
    );

    let mut unselected = Fixture::incumbent();
    let participation = &mut unselected.scopes[0]["participationPreview"];
    participation["units"][2]["selected"] = json!(false);
    participation["units"][2]["estimate"]
        .as_object_mut()
        .unwrap()
        .remove("countSource");
    unselected.scopes[0]["profileVersions"]
        .as_array_mut()
        .unwrap()
        .pop();
    unselected.scopes[0]["providerUnitCount"] = json!(2);
    unselected.winners[0]["source"] = Value::Null;
    // The durable shape permits a null winner without a retained source;
    // the live observation still has to belong to a selected unit.
    assert_eq!(
        unselected.project(Preview).unwrap_err(),
        PlannerObservationRefused
    );
}

#[test]
fn retains_a_null_selected_winner_and_complete_cache_without_page_one_facts() {
    let mut f = Fixture::incumbent();
    let units = f.scopes[0]["participationPreview"]["units"]
        .as_array_mut()
        .unwrap();
    units[2]["estimate"]
        .as_object_mut()
        .unwrap()
        .remove("countSource");
    f.winners[0]["source"] = Value::Null;
    assert_eq!(f.winners[0]["query"]["kind"], "sealed");
    let cache = f.winners[1]["source"].as_object_mut().unwrap();
    cache.insert("validationKind".into(), json!("complete-cache"));
    cache.remove("returnedPage");
    cache.remove("returnedItemCount");
    units[1]["estimate"]["countSource"] = f.winners[1]["source"].clone();
    let read = f.project(CapturePlannerReadMode::Preview).unwrap();
    let evidence = decode(&read.evidence);
    assert_eq!(
        evidence["winners"][0]["source"]["validationKind"],
        "complete-cache"
    );
    assert!(
        evidence["winners"][0]["source"]
            .get("returnedPage")
            .is_none()
    );
    assert!(evidence["winners"][1]["source"].is_null());
    assert!(evidence["plan"]["scopes"][0]["units"][2]["estimate"]["countSourceId"].is_null());
}
