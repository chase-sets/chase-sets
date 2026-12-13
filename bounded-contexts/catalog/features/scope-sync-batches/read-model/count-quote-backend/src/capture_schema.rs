//! Structural validation of the retained v1 capture envelope. Validation of
//! the deployment observation as live authority is a separate operation.

use serde_json::{from_str, value::RawValue};

use crate::{
    CountCapturePhase, CountCaptureUnit,
    billing_period::billing_period,
    fingerprint::Fields,
    preparation::{SAFE_INTEGER, bounded_integer},
    schema::{hex64, instant, one_of, quote, shape, string, target, valid_uuid},
};

mod authority;
pub(super) mod planner;
pub(super) mod receipt;

pub(super) fn capture_collection(raw: &RawValue) -> bool {
    authority::collection(raw)
}

pub(super) fn capture_authority(raw: &RawValue) -> bool {
    authority::envelope(raw)
}

pub(super) fn envelope(raw: &RawValue) -> Option<Fields<'_>> {
    let mut row = object(raw)?;
    const REQUIRED: &[&str] = &[
        "schemaVersion",
        "runId",
        "ownerHash",
        "admittedAt",
        "expiresAt",
        "status",
        "scopeRecordId",
        "host",
        "phases",
        "request",
        "sends",
        "baseline",
        "notice",
        "usage",
    ];
    const DEFAULT_NULL: &[&str] = &[
        "periodLedger",
        "authority",
        "quote",
        "quoteUsage",
        "budget",
        "quoteReadBackAt",
        "finalNotice",
        "approvalAt",
        "acquisition",
        "frozenAt",
        "seal",
        "receipt",
    ];
    const DEFAULT_ARRAY: &[&str] = &["reads", "windows"];
    // All twelve nullable history fields and both arrays keep the same v1
    // defaults. Never turn an explicit malformed field into its default.
    for field in DEFAULT_NULL {
        row.entry((*field).into())
            .or_insert_with(|| literal("null"));
    }
    for field in DEFAULT_ARRAY {
        row.entry((*field).into()).or_insert_with(|| literal("[]"));
    }
    if row.len() != REQUIRED.len() + DEFAULT_NULL.len() + DEFAULT_ARRAY.len()
        || !REQUIRED.iter().all(|key| row.contains_key(*key))
        || !bounded(row["schemaVersion"], 1, 1)
        || !uuid(row["runId"])
        || !hex64(row["ownerHash"])
        || !instant(row["admittedAt"])
        || !instant(row["expiresAt"])
        || !one_of(row["status"], &["open", "stopped", "frozen"])
        || !id(row["scopeRecordId"])
        || !host(row["host"])
        || !nullable(row["baseline"], baseline)
        || !nullable(row["notice"], initial_notice)
        || !nullable(row["usage"], retained_usage)
        || !nullable(row["periodLedger"], period_ledger)
        || !nullable(row["authority"], authority::envelope)
        || !nullable(row["quote"], quote_value)
        || !nullable(row["quoteUsage"], quote_usage)
        || !nullable(row["budget"], budget)
        || !nullable(row["quoteReadBackAt"], instant)
        || !nullable(row["finalNotice"], final_notice)
        || !nullable(row["approvalAt"], instant)
        || !nullable(row["acquisition"], quote_value)
        || !nullable(row["frozenAt"], instant)
        || !nullable(row["seal"], seal)
        || !array(row["windows"], 0..=6, window)
        || !array(row["reads"], 0..=2, planner::read)
        || !nullable(row["receipt"], receipt::retained)
    {
        return None;
    }
    // The journal separately checks phases, request, and send invariants.
    Some(row)
}

pub(super) fn object(raw: &RawValue) -> Option<Fields<'_>> {
    from_str(raw.get()).ok()
}

pub(self) fn record(
    raw: &RawValue,
    keys: &[&str],
    check: impl FnOnce(&Fields<'_>) -> bool,
) -> bool {
    object(raw).is_some_and(|fields| shape(&fields, keys, &[]) && check(&fields))
}

fn literal(value: &'static str) -> &'static RawValue {
    from_str(value).expect("fixed JSON literal")
}

fn nullable(raw: &RawValue, validate: impl FnOnce(&RawValue) -> bool) -> bool {
    raw.get() == "null" || validate(raw)
}

pub(self) fn array(
    raw: &RawValue,
    length: std::ops::RangeInclusive<usize>,
    check: impl FnMut(&RawValue) -> bool,
) -> bool {
    from_str::<Vec<&RawValue>>(raw.get())
        .is_ok_and(|values| length.contains(&values.len()) && values.into_iter().all(check))
}

pub(super) fn id(raw: &RawValue) -> bool {
    string(raw).is_some_and(|value| {
        (1..=128).contains(&value.len())
            && value.as_bytes()[0].is_ascii_alphanumeric()
            && value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
    })
}

pub(self) fn sha(raw: &RawValue) -> bool {
    string(raw).is_some_and(|value| value.len() == 40 && lower_hex(&value))
}

pub(self) fn digest(raw: &RawValue) -> bool {
    string(raw).is_some_and(|value| {
        value
            .strip_prefix("sha256:")
            .is_some_and(|digest| digest.len() == 64 && lower_hex(digest))
    })
}

fn lower_hex(value: &str) -> bool {
    value
        .bytes()
        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(super) fn github_id(raw: &RawValue) -> bool {
    string(raw).is_some_and(|value| {
        (1..=20).contains(&value.len())
            && !value.starts_with('0')
            && value.bytes().all(|byte| byte.is_ascii_digit())
    })
}

pub(self) fn bounded(raw: &RawValue, min: u64, max: u64) -> bool {
    bounded_integer(raw, min, max).is_some()
}

pub(self) fn count(raw: &RawValue) -> bool {
    bounded(raw, 0, i32::MAX as u64)
}

fn boolean(raw: &RawValue) -> bool {
    matches!(raw.get(), "true" | "false")
}

pub(super) fn uuid(raw: &RawValue) -> bool {
    string(raw).is_some_and(|value| valid_uuid(&value))
}

fn host(raw: &RawValue) -> bool {
    record(
        raw,
        &[
            "fingerprint",
            "dispatchId",
            "packetHash",
            "runnerSha",
            "deployment",
            "netCredits",
        ],
        |f| {
            hex64(f["fingerprint"])
                && id(f["dispatchId"])
                && hex64(f["packetHash"])
                && sha(f["runnerSha"])
                && count(f["netCredits"])
                && record(f["deployment"], &["runId", "jobId", "sha", "digest"], |d| {
                    id(d["runId"]) && id(d["jobId"]) && sha(d["sha"]) && digest(d["digest"])
                })
        },
    )
}

fn retained_authority(raw: &RawValue) -> bool {
    record(raw, &["fingerprint", "headroom", "allowed"], |f| {
        hex64(f["fingerprint"]) && nullable(f["headroom"], count) && boolean(f["allowed"])
    })
}

fn effects(raw: &RawValue) -> bool {
    const COUNTS: &[&str] = &["batches", "reservations", "jobs", "enqueues", "imports"];
    record(
        raw,
        &[
            "at",
            "batches",
            "reservations",
            "jobs",
            "enqueues",
            "imports",
        ],
        |f| instant(f["at"]) && COUNTS.iter().all(|key| count(f[*key])),
    )
}

fn selection(raw: &RawValue) -> bool {
    record(
        raw,
        &[
            "scopeRecordId",
            "scopeRecordVersion",
            "accountRevision",
            "productDomain",
            "parentValue",
            "languageCode",
        ],
        |f| {
            id(f["scopeRecordId"])
                && instant(f["scopeRecordVersion"])
                && id(f["accountRevision"])
                && one_of(f["productDomain"], &["one-piece"])
                && one_of(f["parentValue"], &["OP01"])
                && one_of(f["languageCode"], &["en"])
        },
    )
}

pub(super) fn baseline(raw: &RawValue) -> bool {
    record(
        raw,
        &[
            "recordedAt",
            "selection",
            "units",
            "countAuthority",
            "effects",
        ],
        |f| {
            instant(f["recordedAt"])
                && selection(f["selection"])
                && retained_authority(f["countAuthority"])
                && effects(f["effects"])
                && from_str::<Vec<&RawValue>>(f["units"].get()).is_ok_and(|units| {
                    use CountCaptureUnit::{Cards, Sealed, Set};
                    units.len() == 3
                        && units
                            .into_iter()
                            .zip([Set, Cards, Sealed])
                            .all(|(unit, key)| {
                                record(
                                    unit,
                                    &[
                                        "unitKey",
                                        "profileKey",
                                        "profileVersion",
                                        "mappingId",
                                        "mappingVersion",
                                        "setCoordinate",
                                    ],
                                    |u| {
                                        from_str::<CountCaptureUnit>(u["unitKey"].get()).ok()
                                            == Some(key)
                                            && id(u["profileKey"])
                                            && id(u["profileVersion"])
                                            && id(u["mappingId"])
                                            && instant(u["mappingVersion"])
                                            && one_of(u["setCoordinate"], &["OP01"])
                                    },
                                )
                            })
                })
        },
    )
}

fn initial_notice(raw: &RawValue) -> bool {
    record(raw, &["recordedAt", "fingerprint", "body"], |f| {
        instant(f["recordedAt"])
            && hex64(f["fingerprint"])
            && record(
                f["body"],
                &[
                    "kind",
                    "environment",
                    "selection",
                    "host",
                    "caps",
                    "overage",
                    "countDebits",
                    "baselineFingerprint",
                ],
                |body| {
                    one_of(body["kind"], &["initial"])
                        && one_of(body["environment"], &["staging"])
                        && selection(body["selection"])
                        && host(body["host"])
                        && record(
                            body["caps"],
                            &[
                                "count",
                                "usage",
                                "total",
                                "bootstrap",
                                "preview",
                                "preConfirm",
                                "otherProviders",
                            ],
                            |caps| {
                                [
                                    ("count", 2),
                                    ("usage", 9),
                                    ("total", 11),
                                    ("bootstrap", 1),
                                    ("preview", 4),
                                    ("preConfirm", 4),
                                    ("otherProviders", 0),
                                ]
                                .into_iter()
                                .all(|(key, expected)| bounded(caps[key], expected, expected))
                            },
                        )
                        && one_of(body["overage"], &["refused"])
                        && one_of(body["countDebits"], &["separate-from-batch-reservation"])
                        && hex64(body["baselineFingerprint"])
                },
            )
    })
}

fn retained_usage(raw: &RawValue) -> bool {
    record(
        raw,
        &["recordedAt", "state", "required", "authority"],
        |f| {
            instant(f["recordedAt"])
                && one_of(f["state"], &["skipped", "persisted"])
                && count(f["required"])
                && retained_authority(f["authority"])
        },
    )
}

fn period_ledger(raw: &RawValue) -> bool {
    record(raw, &["plannedCredits", "decision", "terminal"], |f| {
        count(f["plannedCredits"])
            && nullable(f["decision"], period_decision)
            && nullable(f["terminal"], |raw| {
                record(raw, &["outcome", "at", "unreflectedCredits"], |t| {
                    one_of(t["outcome"], &["complete", "refused", "uncertain"])
                        && instant(t["at"])
                        && count(t["unreflectedCredits"])
                })
            })
    })
}

pub(super) fn period_decision(raw: &RawValue) -> bool {
    record(
        raw,
        &[
            "admitted",
            "reason",
            "runId",
            "observedAt",
            "period",
            "consumedCredits",
            "unreflectedCredits",
            "plannedCredits",
        ],
        |d| {
            boolean(d["admitted"])
                && nullable(d["reason"], |v| one_of(v, &["usage-period-cap"]))
                && string(d["runId"]).is_some()
                && nullable(d["observedAt"], instant)
                && nullable(d["period"], |v| billing_period(v).is_some())
                && nullable(d["consumedCredits"], |v| bounded(v, 0, SAFE_INTEGER))
                && nullable(d["unreflectedCredits"], |v| bounded(v, 0, SAFE_INTEGER))
                && bounded(d["plannedCredits"], 0, SAFE_INTEGER)
        },
    )
}

fn quote_value(raw: &RawValue) -> bool {
    object(raw).is_some_and(|fields| quote(&fields))
}

fn quote_usage(raw: &RawValue) -> bool {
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
                    .into_iter()
                    .all(|key| nullable(f[key], count))
                && instant(f["observedAt"])
                && bounded(f["ageMs"], 0, 900_000)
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
                .into_iter()
                .all(|key| count(f[key]))
                && boolean(f["persisted"])
        },
    )
}

fn provider_limits(raw: &RawValue, min: u64, max: u64) -> bool {
    object(raw).is_some_and(|f| {
        shape(&f, &[], &["scrydex"]) && f.get("scrydex").is_none_or(|v| bounded(v, min, max))
    })
}

pub(super) fn budget(raw: &RawValue) -> bool {
    record(
        raw,
        &[
            "maxScopesPerTurn",
            "defaultProviderConcurrency",
            "providerConcurrency",
            "providerRequestLimits",
            "creditedProviderRequestLimits",
            "providerFailureThreshold",
        ],
        |f| {
            bounded(f["maxScopesPerTurn"], 1, 25)
                && bounded(f["defaultProviderConcurrency"], 1, 20)
                && provider_limits(f["providerConcurrency"], 1, 20)
                && provider_limits(f["providerRequestLimits"], 0, 1_000_000)
                && provider_limits(f["creditedProviderRequestLimits"], 0, 1_000_000)
                && bounded(f["providerFailureThreshold"], 1, 100)
        },
    )
}

fn final_notice(raw: &RawValue) -> bool {
    record(
        raw,
        &["recordedAt", "fingerprint", "readBackAt", "body"],
        |f| {
            instant(f["recordedAt"])
                && hex64(f["fingerprint"])
                && nullable(f["readBackAt"], instant)
                && record(
                    f["body"],
                    &[
                        "quoteId",
                        "fingerprint",
                        "membershipFingerprint",
                        "authority",
                        "expiresAt",
                        "plannedCount",
                        "serverCap",
                        "perKindBound",
                        "plannedKinds",
                        "reused",
                        "usage",
                        "remainingPreview",
                        "remainingPreConfirm",
                        "remainingTotal",
                        "host",
                        "countDebits",
                    ],
                    |b| {
                        uuid(b["quoteId"])
                            && hex64(b["fingerprint"])
                            && hex64(b["membershipFingerprint"])
                            && retained_authority(b["authority"])
                            && instant(b["expiresAt"])
                            && bounded(b["plannedCount"], 0, 2)
                            && bounded(b["serverCap"], 0, 2)
                            && bounded(b["perKindBound"], 1, 1)
                            && array(b["plannedKinds"], 0..=2, |kind| {
                                one_of(kind, &["cards", "sealed"])
                            })
                            && array(b["reused"], 0..=2, target)
                            && quote_usage(b["usage"])
                            && bounded(b["remainingPreview"], 4, 4)
                            && bounded(b["remainingPreConfirm"], 4, 4)
                            && bounded(b["remainingTotal"], 0, 10)
                            && host(b["host"])
                            && one_of(b["countDebits"], &["separate-from-batch-reservation"])
                    },
                )
        },
    )
}

fn window(raw: &RawValue) -> bool {
    record(raw, &["phase", "startedAt", "endedAt"], |f| {
        from_str::<CountCapturePhase>(f["phase"].get()).is_ok()
            && instant(f["startedAt"])
            && nullable(f["endedAt"], instant)
    })
}

pub(super) fn seal(raw: &RawValue) -> bool {
    record(raw, &["from", "runnerRunId", "runnerRunAttempt"], |f| {
        one_of(f["from"], &["open", "stopped"])
            && github_id(f["runnerRunId"])
            && bounded(f["runnerRunAttempt"], 1, 1000)
    })
}
