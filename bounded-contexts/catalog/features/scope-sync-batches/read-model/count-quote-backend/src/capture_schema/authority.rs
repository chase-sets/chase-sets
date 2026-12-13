use serde_json::value::RawValue;

use super::{array, bounded, count, digest, github_id, id, nullable, record, sha};
use crate::{
    billing_period::period_reserve_fields,
    preparation::bounded_integer,
    schema::{hex64, instant, instant_millis, one_of, string},
};

const COLLECTION_REASONS: &[&str] = &[
    "http-failure",
    "malformed-response",
    "inventory-truncated",
    "inventory-changed",
    "inventory-cap",
    "inventory-duplicate",
    "selected-job-missing",
    "selected-job-unexecuted",
    "deploy-log-unbound",
    "deploy-image-mismatch",
    "deployment-capability-unknown",
    "staging-mutation-overlap",
    "authority-invalid",
];

pub(super) fn envelope(raw: &RawValue) -> bool {
    record(
        raw,
        &[
            "dispatchId",
            "dispatchedAt",
            "packetHash",
            "runnerSha",
            "review",
            "budget",
            "deployment",
            "pods",
            "collection",
        ],
        |f| {
            id(f["dispatchId"])
                && instant(f["dispatchedAt"])
                && hex64(f["packetHash"])
                && sha(f["runnerSha"])
                && record(f["review"], &["head", "receiptHash", "dispatchId"], |r| {
                    sha(r["head"]) && hex64(r["receiptHash"]) && id(r["dispatchId"])
                })
                && budget(f["budget"])
                && deployment(f["deployment"])
                && pods(f["pods"])
                && collection(f["collection"])
        },
    )
}

fn budget(raw: &RawValue) -> bool {
    use crate::schema::shape;
    let Some(f) = super::object(raw) else {
        return false;
    };
    shape(
        &f,
        &[
            "withinAllowance",
            "remainingCredits",
            "unreflectedCredits",
            "reservedCredits",
            "observedAt",
            "countCap",
            "usageCap",
            "totalCap",
        ],
        &["periodReserve"],
    ) && f["withinAllowance"].get() == "true"
        && count(f["remainingCredits"])
        && count(f["unreflectedCredits"])
        && count(f["reservedCredits"])
        && instant(f["observedAt"])
        && bounded(f["countCap"], 2, 2)
        && bounded(f["usageCap"], 9, 9)
        && bounded(f["totalCap"], 11, 11)
        && f.get("periodReserve")
            .is_none_or(|raw| period_reserve_fields(raw).is_some())
}

fn printable(raw: &RawValue, min: u8, max_len: usize) -> bool {
    string(raw).is_some_and(|value| {
        (1..=max_len).contains(&value.len())
            && value.bytes().all(|byte| (min..=b'~').contains(&byte))
    })
}

fn attempt(raw: &RawValue) -> bool {
    bounded(raw, 1, 1000)
}

fn deployment(raw: &RawValue) -> bool {
    record(
        raw,
        &[
            "environment",
            "runId",
            "attempt",
            "jobId",
            "jobName",
            "stepNumber",
            "stepName",
            "conclusion",
            "startedAt",
            "completedAt",
            "sha",
            "digest",
            "logSha",
            "logDigest",
        ],
        |d| {
            one_of(d["environment"], &["staging"])
                && github_id(d["runId"])
                && attempt(d["attempt"])
                && github_id(d["jobId"])
                && printable(d["jobName"], b' ', 256)
                && attempt(d["stepNumber"])
                && printable(d["stepName"], b' ', 256)
                && one_of(d["conclusion"], &["success"])
                && instant(d["startedAt"])
                && instant(d["completedAt"])
                && sha(d["sha"])
                && digest(d["digest"])
                && sha(d["logSha"])
                && digest(d["logDigest"])
        },
    )
}

fn pods(raw: &RawValue) -> bool {
    record(
        raw,
        &["observedAt", "adminReplicas", "apiReplicas", "ready"],
        |p| {
            instant(p["observedAt"])
                && bounded(p["adminReplicas"], 1, 100)
                && bounded(p["apiReplicas"], 1, 100)
                && array(p["ready"], 2..=200, |raw| {
                    record(raw, &["component", "image", "imageId"], |r| {
                        one_of(r["component"], &["admin", "api"])
                            && printable(r["image"], b'!', 512)
                            && printable(r["imageId"], b'!', 512)
                    })
                })
        },
    )
}

pub(super) fn collection(raw: &RawValue) -> bool {
    record(
        raw,
        &[
            "collectedAt",
            "outcome",
            "reason",
            "binding",
            "createdFrom",
            "runCount",
            "attemptCount",
            "jobCount",
            "pageCount",
            "definitionCount",
            "nonMutatingJobCount",
        ],
        |c| {
            const COUNTS: &[&str] = &[
                "runCount",
                "attemptCount",
                "jobCount",
                "definitionCount",
                "nonMutatingJobCount",
            ];
            let times = |key| string(c[key]).and_then(|time| instant_millis(&time));
            let (Some(from), Some(to)) = (times("createdFrom"), times("collectedAt")) else {
                return false;
            };
            let is_bound = one_of(c["outcome"], &["bound"]);
            if from > to
                || !one_of(c["outcome"], &["bound", "unknown"])
                || is_bound != (c["reason"].get() == "null")
                || is_bound != (c["binding"].get() != "null")
                || !nullable(c["reason"], |reason| one_of(reason, COLLECTION_REASONS))
                || !nullable(c["binding"], binding)
                || !COUNTS.iter().all(|key| count(c[*key]))
                || !bounded(c["pageCount"], 0, 10_000)
            {
                return false;
            }
            if !is_bound {
                return true;
            }
            let n = |key| bounded_integer(c[key], 0, i32::MAX as u64).expect("bounded counts");
            let (runs, attempts, jobs, pages, definitions, non_mutating) = (
                n("runCount"),
                n("attemptCount"),
                n("jobCount"),
                n("pageCount"),
                n("definitionCount"),
                n("nonMutatingJobCount"),
            );
            runs >= 1
                && attempts >= 1
                && jobs >= 1
                && non_mutating < jobs
                && definitions <= 2 * non_mutating
                && (non_mutating == 0 || definitions >= 1)
                && pages >= runs.div_ceil(100) + 2 * attempts + 1 + definitions
        },
    )
}

fn binding(raw: &RawValue) -> bool {
    record(
        raw,
        &["runId", "attempt", "jobId", "stepNumber", "sha", "digest"],
        |b| {
            github_id(b["runId"])
                && attempt(b["attempt"])
                && github_id(b["jobId"])
                && attempt(b["stepNumber"])
                && sha(b["sha"])
                && digest(b["digest"])
        },
    )
}
