//! Shape of the incumbent's retained full and early-stop lifecycle receipts.
//! This is not the verifier that classifies causal evidence or observes live authority.

use serde_json::{from_str, value::RawValue};

use super::{
    array, authority, boolean, bounded, count, effects, github_id, id, nullable, object, planner,
    record, sha, uuid,
};
use crate::{
    CountCaptureUnit,
    fingerprint::Fields,
    schema::{hex64, instant, one_of},
};

const PHASES: &[&str] = &[
    "admission",
    "baseline",
    "bootstrap",
    "quote",
    "acquisition",
    "preview",
    "pre-confirm",
    "freeze",
];
const STOPS: &[&str] = &[
    "authority-unbound",
    "deployment-unknown",
    "source-unavailable",
    "missing-observation",
    "run-expired",
    "capture-stopped",
    "send-uncertain",
    "unexpected-effects",
    "receipt-leak",
];
const KINDS: &[&str] = &["cards", "sealed"];
const COUNT_CAP: u64 = 2;
const RUN_CAP: u64 = 11;

type Check = fn(&RawValue) -> bool;
const EVIDENCE: &[(&str, Check)] = &[
    ("attribution", full_attribution),
    ("authority", authority::envelope),
    ("startedAt", instant),
    ("frozenAt", instant),
    ("selection", selection),
    ("access", access),
    ("units", |v| array(v, 3..=3, unit)),
    ("notices", notices),
    ("quote", quote),
    ("usage", usage),
    ("acquisitions", |v| array(v, 0..=2, acquisition)),
    ("consumption", |v| array(v, 0..=4, consumption)),
    ("sends", |v| array(v, 0..=RUN_CAP as usize, send)),
    ("accounting", accounting),
    ("preConfirm", pre_confirm),
    ("effects", effect_change),
    ("freezeCollection", authority::collection),
];

pub(crate) fn retained(raw: &RawValue) -> bool {
    receipt(raw, true)
}

pub(crate) fn draft(raw: &RawValue) -> bool {
    receipt(raw, false)
}

fn receipt(raw: &RawValue, classified: bool) -> bool {
    let Some(fields) = object(raw) else {
        return false;
    };
    let Some(version) = fields.get("schemaVersion") else {
        return false;
    };
    if classified {
        if !valid(&fields, "classification", classification) {
            return false;
        }
    } else if fields.contains_key("classification") {
        return false;
    }
    let classification_fields = usize::from(classified);
    if one_of(version, &["scope-sync-count-lifecycle/v1"]) {
        fields.len() == EVIDENCE.len() + 2 + classification_fields
            && EVIDENCE
                .iter()
                .all(|(key, check)| valid(&fields, key, *check))
            && valid(&fields, "stopReasons", |v| {
                array(v, 0..=STOPS.len(), |v| one_of(v, STOPS))
            })
    } else {
        one_of(version, &["scope-sync-count-lifecycle-stop/v1"])
            && fields.len() == 6 + classification_fields
            && valid(&fields, "attribution", |v| attribution(v, true))
            && valid(&fields, "stoppedAt", instant)
            && valid(&fields, "phase", |v| one_of(v, PHASES))
            && valid(&fields, "reason", |v| one_of(v, STOPS))
            && valid(&fields, "evidence", |v| {
                object(v).is_some_and(|evidence| {
                    evidence.iter().all(|(name, value)| {
                        EVIDENCE
                            .iter()
                            .any(|(key, check)| name == key && check(value))
                    })
                })
            })
    }
}

fn valid(fields: &Fields<'_>, name: &str, check: impl FnOnce(&RawValue) -> bool) -> bool {
    fields.get(name).is_some_and(|v| check(v))
}

pub(crate) struct ReceiptBoundary {
    pub frozen_at: String,
    pub runner_run_id: String,
    pub runner_run_attempt: u64,
}

/// The stop receipt's stoppedAt is not the seal. Only its explicit evidence can
/// supply the frozen boundary required by the journal.
pub(crate) fn retention_boundary(raw: &RawValue) -> Option<ReceiptBoundary> {
    if !retained(raw) {
        return None;
    }
    let fields = object(raw)?;
    let frozen_at = match fields.get("frozenAt") {
        Some(frozen_at) => crate::schema::string(frozen_at)?,
        None => crate::schema::string(object(fields["evidence"])?.get("frozenAt")?)?,
    };
    let attribution = object(fields["attribution"])?;
    Some(ReceiptBoundary {
        frozen_at,
        runner_run_id: crate::schema::string(attribution["runnerRunId"])?,
        runner_run_attempt: crate::preparation::bounded_integer(
            attribution["runnerRunAttempt"],
            1,
            1000,
        )?,
    })
}

fn full_attribution(raw: &RawValue) -> bool {
    attribution(raw, false)
}

fn attribution(raw: &RawValue, early_stop: bool) -> bool {
    record(
        raw,
        &[
            "dispatchId",
            "runnerRunId",
            "runnerRunAttempt",
            "runnerSha",
            "packetHash",
            "reviewReceiptHash",
            "phases",
        ],
        |f| {
            let attributed = |raw: &RawValue, check: Check| {
                if early_stop {
                    nullable(raw, check)
                } else {
                    check(raw)
                }
            };
            attributed(f["dispatchId"], id)
                && github_id(f["runnerRunId"])
                && bounded(f["runnerRunAttempt"], 1, 1000)
                && sha(f["runnerSha"])
                && attributed(f["packetHash"], hex64)
                && attributed(f["reviewReceiptHash"], hex64)
                && array(f["phases"], 0..=PHASES.len(), |v| {
                    record(v, &["phase", "startedAt", "endedAt"], |phase| {
                        one_of(phase["phase"], PHASES)
                            && instant(phase["startedAt"])
                            && instant(phase["endedAt"])
                    })
                })
        },
    )
}

fn classification(raw: &RawValue) -> bool {
    let outcome = |v: &RawValue| record(v, &["verdict", "reasons"], outcome_fields);
    record(raw, &["verdict", "reasons", "acceptance"], |f| {
        outcome_fields(f)
            && record(f["acceptance"], &["9431-ac7", "9424-ac5"], |a| {
                outcome(a["9431-ac7"]) && outcome(a["9424-ac5"])
            })
    })
}

fn outcome_fields(f: &Fields<'_>) -> bool {
    one_of(f["verdict"], &["CONFORMING", "INCOMPLETE", "FAILED"])
        && array(f["reasons"], 0..=100, id)
}

fn selection(raw: &RawValue) -> bool {
    record(
        raw,
        &[
            "scopeRecordId",
            "accountRevision",
            "productDomain",
            "parentValue",
            "languageCode",
        ],
        |f| {
            id(f["scopeRecordId"])
                && id(f["accountRevision"])
                && one_of(f["productDomain"], &["one-piece"])
                && one_of(f["parentValue"], &["OP01"])
                && one_of(f["languageCode"], &["en"])
        },
    )
}

fn access(raw: &RawValue) -> bool {
    record(
        raw,
        &[
            "originHost",
            "role",
            "permissions",
            "ownerMatch",
            "checkedAt",
        ],
        |f| {
            one_of(f["originHost"], &["admin.staging.chasesets.com"])
                && one_of(f["role"], &["platform-admin"])
                && array(f["permissions"], 2..=2, |v| {
                    one_of(v, &["catalog.view", "catalog.manage"])
                })
                && boolean(f["ownerMatch"])
                && instant(f["checkedAt"])
        },
    )
}

fn unit_key(raw: &RawValue) -> bool {
    from_str::<CountCaptureUnit>(raw.get()).is_ok()
}

fn unit(raw: &RawValue) -> bool {
    record(
        raw,
        &[
            "unitKey",
            "profileKey",
            "profileVersion",
            "mappingId",
            "mappingVersion",
            "setCoordinate",
            "estimate",
            "blockers",
        ],
        |f| {
            unit_key(f["unitKey"])
                && id(f["profileKey"])
                && id(f["profileVersion"])
                && id(f["mappingId"])
                && instant(f["mappingVersion"])
                && one_of(f["setCoordinate"], &["OP01"])
                && nullable(f["estimate"], count)
                && array(f["blockers"], 0..=100, id)
        },
    )
}

fn notices(raw: &RawValue) -> bool {
    record(raw, &["initial", "final", "approvalAt"], |f| {
        instant(f["approvalAt"])
            && record(f["initial"], &["at", "fingerprint"], |n| {
                instant(n["at"]) && hex64(n["fingerprint"])
            })
            && record(
                f["final"],
                &["at", "fingerprint", "readBackAt", "readBackFingerprint"],
                |n| {
                    instant(n["at"])
                        && hex64(n["fingerprint"])
                        && instant(n["readBackAt"])
                        && hex64(n["readBackFingerprint"])
                },
            )
    })
}

fn quote(raw: &RawValue) -> bool {
    record(
        raw,
        &[
            "quoteId",
            "fingerprint",
            "state",
            "membershipFingerprint",
            "authorityFingerprint",
            "expiresAt",
            "queries",
            "missingKinds",
            "reusedKinds",
            "plannedCredits",
            "cap",
            "perKindBound",
        ],
        |f| {
            uuid(f["quoteId"])
                && hex64(f["fingerprint"])
                && one_of(
                    f["state"],
                    &[
                        "quoted",
                        "approved",
                        "acquiring",
                        "complete",
                        "failed",
                        "uncertain",
                    ],
                )
                && hex64(f["membershipFingerprint"])
                && hex64(f["authorityFingerprint"])
                && instant(f["expiresAt"])
                && array(f["queries"], 2..=2, planner::capture_query)
                && array(f["missingKinds"], 0..=2, |v| one_of(v, KINDS))
                && array(f["reusedKinds"], 0..=2, |v| one_of(v, KINDS))
                && bounded(f["plannedCredits"], 0, COUNT_CAP)
                && bounded(f["cap"], 0, COUNT_CAP)
                && bounded(f["perKindBound"], 1, 1)
        },
    )
}

pub(crate) fn usage(raw: &RawValue) -> bool {
    record(
        raw,
        &[
            "bootstrap",
            "creditState",
            "totalCredits",
            "remainingCredits",
            "usedCredits",
            "observedAt",
            "ageMs",
            "providerUpdatedAt",
            "lagCategory",
            "unreflectedCredits",
            "reservedCredits",
            "additionalUsageCredits",
            "persisted",
        ],
        |f| {
            one_of(f["bootstrap"], &["skipped", "persisted", "refused"])
                && one_of(
                    f["creditState"],
                    &["available", "low", "exhausted", "unknown"],
                )
                && ["totalCredits", "remainingCredits", "usedCredits"]
                    .iter()
                    .all(|k| nullable(f[*k], count))
                && instant(f["observedAt"])
                && age(f["ageMs"])
                && nullable(f["providerUpdatedAt"], instant)
                && one_of(
                    f["lagCategory"],
                    &[
                        "within-provider-window",
                        "beyond-provider-window",
                        "documented-window",
                        "unobserved",
                    ],
                )
                && [
                    "unreflectedCredits",
                    "reservedCredits",
                    "additionalUsageCredits",
                ]
                .iter()
                .all(|key| count(f[*key]))
                && boolean(f["persisted"])
        },
    )
}

fn age(raw: &RawValue) -> bool {
    bounded(raw, 0, 900_000)
}

pub(crate) fn acquisition(raw: &RawValue) -> bool {
    record(
        raw,
        &[
            "evidence",
            "debitId",
            "quoteId",
            "kind",
            "debitedAt",
            "credits",
            "outcome",
            "reused",
            "priorReceiptHash",
            "method",
        ],
        |f| {
            planner::count_source(f["evidence"], true)
                && id(f["debitId"])
                && uuid(f["quoteId"])
                && one_of(f["kind"], KINDS)
                && instant(f["debitedAt"])
                && bounded(f["credits"], 1, 1)
                && one_of(
                    f["outcome"],
                    &["acquiring", "complete", "failed", "uncertain"],
                )
                && boolean(f["reused"])
                && nullable(f["priorReceiptHash"], hex64)
                && one_of(f["method"], &["GET"])
        },
    )
}

fn consumption(raw: &RawValue) -> bool {
    record(
        raw,
        &[
            "phase",
            "requestId",
            "kind",
            "query",
            "source",
            "readAt",
            "ageMs",
            "pages",
            "estimate",
            "planFingerprint",
        ],
        |f| {
            let positive_count = |v: &RawValue| bounded(v, 1, i32::MAX as u64);
            one_of(f["phase"], &["preview", "pre-confirm"])
                && id(f["requestId"])
                && one_of(f["kind"], KINDS)
                && planner::capture_query(f["query"])
                && nullable(f["source"], |v| planner::count_source(v, false))
                && instant(f["readAt"])
                && nullable(f["ageMs"], age)
                && nullable(f["pages"], positive_count)
                && nullable(f["estimate"], positive_count)
                && hex64(f["planFingerprint"])
        },
    )
}

fn send(raw: &RawValue) -> bool {
    record(
        raw,
        &[
            "sequence",
            "phase",
            "requestId",
            "category",
            "usage",
            "requestFingerprint",
            "debitedAt",
            "respondedAt",
            "status",
            "outcome",
        ],
        |f| {
            bounded(f["sequence"], 1, RUN_CAP)
                && one_of(
                    f["phase"],
                    &["bootstrap", "acquisition", "preview", "pre-confirm"],
                )
                && id(f["requestId"])
                && one_of(f["category"], &["usage", "cards", "sealed", "other"])
                && nullable(f["usage"], |v| {
                    record(v, &["purpose", "unitKey"], |u| {
                        one_of(u["purpose"], &["bootstrap", "readiness", "planImport"])
                            && nullable(u["unitKey"], unit_key)
                    })
                })
                && hex64(f["requestFingerprint"])
                && instant(f["debitedAt"])
                && nullable(f["respondedAt"], instant)
                && nullable(f["status"], |v| bounded(v, 100, 599))
                && one_of(f["outcome"], &["response", "uncertain"])
        },
    )
}

fn accounting(raw: &RawValue) -> bool {
    const SENDS: &[&str] = &[
        "bootstrap",
        "acquisition",
        "preview",
        "pre-confirm",
        "other",
    ];
    record(
        raw,
        &[
            "possibleSends",
            "total",
            "debitedCountCredits",
            "plannedMaximumCredits",
        ],
        |f| {
            record(f["possibleSends"], SENDS, |s| {
                SENDS.iter().all(|key| bounded(s[*key], 0, RUN_CAP))
            }) && bounded(f["total"], 0, RUN_CAP)
                && bounded(f["debitedCountCredits"], 0, COUNT_CAP)
                && bounded(f["plannedMaximumCredits"], 0, RUN_CAP)
        },
    )
}

fn pre_confirm(raw: &RawValue) -> bool {
    record(
        raw,
        &[
            "comparedFingerprint",
            "currentFingerprint",
            "eligible",
            "refusal",
            "blockers",
            "effectsCapability",
        ],
        |f| {
            hex64(f["comparedFingerprint"])
                && hex64(f["currentFingerprint"])
                && boolean(f["eligible"])
                && nullable(f["refusal"], id)
                && array(f["blockers"], 0..=100, id)
                && f["effectsCapability"].get() == "false"
        },
    )
}

fn effect_change(raw: &RawValue) -> bool {
    record(raw, &["baseline", "final", "complete"], |f| {
        effects(f["baseline"]) && effects(f["final"]) && boolean(f["complete"])
    })
}
