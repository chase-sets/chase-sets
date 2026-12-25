use crate::{OPERATOR_CANCELLED, Owner, ReadStage, list::plan_failed, status_from_row};
use serde_json::{Value, json};

const OWNER: Owner<'static> = Owner {
    tenant: "tenant",
    account: "account",
    user: "user",
};

fn failed(kind: &str, payload: Value, message: &str) -> Value {
    json!({
        "job_id": "job_fixture",
        "job_kind": kind,
        "status": "failed",
        "payload": payload,
        "progress": { "phase": "cancelled", "completed": 1, "total": 3 },
        "result": null,
        "error_message": message,
        "event_context": {
            "tenantId": OWNER.tenant,
            "audit": { "forAccountId": OWNER.account, "performedByUserId": OWNER.user },
        },
    })
}

fn deferral(message: &str) -> Value {
    failed(
        "merge-candidate-defer",
        json!({ "scopeRecordId": "scope_fixture" }),
        message,
    )
}

#[test]
fn a_cancel_is_known_by_the_message_the_incumbent_stores() {
    let contracts = include_str!("../../../api/source-observation-runtime-contracts.ts");
    let name = "export const OPERATOR_CANCELLED_MERGE_CANDIDATE_BULK_JOB_MESSAGE";
    assert!(contracts.contains(&format!("{name} = {OPERATOR_CANCELLED:?};")));
}

#[test]
fn a_cancelled_candidate_job_reads_the_same_by_id_and_in_the_failed_list() {
    let row = deferral(OPERATOR_CANCELLED);
    let job = status_from_row(ReadStage::MergeCandidate, OWNER, &row)
        .unwrap()
        .expect("owned job");
    assert_eq!(job["status"], "cancelled");
    assert_eq!(job["errorMessage"], Value::Null);
    assert_eq!(job["cancellation"], json!({ "done": 1, "left": 2 }));
    assert_eq!(job["progress"], row["progress"]);
    let list = plan_failed(Some("scope_fixture"), OWNER).unwrap();
    assert_eq!(list.finish(&[row]).unwrap()["items"], json!([job]));
}

#[test]
fn any_other_failed_job_stays_failed_with_its_message() {
    let observation = json!({ "action": "defer", "scope": {} });
    for (stage, row) in [
        (ReadStage::MergeCandidate, deferral("Synthetic failure.")),
        (
            ReadStage::Observation,
            failed("defer", observation, OPERATOR_CANCELLED),
        ),
    ] {
        let job = status_from_row(stage, OWNER, &row).unwrap().expect("job");
        assert_eq!(job["status"], "failed");
        assert_eq!(job["errorMessage"], row["error_message"]);
        assert!(job.get("cancellation").is_none());
    }
}
