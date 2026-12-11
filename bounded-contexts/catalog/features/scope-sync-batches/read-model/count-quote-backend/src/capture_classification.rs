//! The Catalog receipt's causal classification, not proof of live authority.

use std::collections::HashSet;

use serde_json::{
    Value, json,
    value::{RawValue, to_raw_value},
};

use crate::{
    CountCapturePhase, CountCaptureReceiptDraft, capture_schema::receipt,
    fingerprint::canonical_json, schema::instant_millis,
};

const MAX_RECEIPT_BYTES: usize = 128_000;
const FRESH_MS: i64 = 900_000;
const RUN_LIFETIME_MS: i64 = 35 * 24 * 60 * 60 * 1000;
const CARDS: u8 = 1;
const SEALED: u8 = 2;
const BOTH: u8 = CARDS | SEALED;
const PHASES: [&str; 8] = [
    "admission",
    "baseline",
    "bootstrap",
    "quote",
    "acquisition",
    "preview",
    "pre-confirm",
    "freeze",
];
const PLANNER: [(&str, CountCapturePhase); 2] = [
    ("preview", CountCapturePhase::Preview),
    ("pre-confirm", CountCapturePhase::PreConfirm),
];
const SEND_PHASES: [&str; 4] = ["bootstrap", "acquisition", "preview", "pre-confirm"];
const CARD_UNIT: &str = "scrydex:one-piece:single-card:source-observation-import";
const SEALED_UNIT: &str = "scrydex:one-piece:sealed-product:source-observation-import";
const SET_UNIT: &str = "scrydex:one-piece:set:reference-data";
const UNIT_KEYS: [&str; 3] = [SET_UNIT, CARD_UNIT, SEALED_UNIT];

#[derive(Debug, PartialEq, Eq)]
pub enum CaptureClassificationRefused {
    InvalidReceipt,
    ReceiptLeak,
}

impl CaptureClassificationRefused {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidReceipt => "receipt-invalid",
            Self::ReceiptLeak => "receipt-leak",
        }
    }
}

pub struct CountCaptureClassifiedReceipt(Box<RawValue>);

impl CountCaptureClassifiedReceipt {
    pub fn receipt(&self) -> &RawValue {
        &self.0
    }
}

impl CountCaptureReceiptDraft {
    pub fn classify(self) -> Result<CountCaptureClassifiedReceipt, CaptureClassificationRefused> {
        classify_count_capture_draft(self.evidence())
    }
}

/// Recompute the two acceptance outcomes; refuse caller-provided classification.
/// The completion path has no caller-supplied secret marker list, but still
/// applies the incumbent's generic receipt leak check before returning bytes.
pub fn classify_count_capture_draft(
    raw: &RawValue,
) -> Result<CountCaptureClassifiedReceipt, CaptureClassificationRefused> {
    use CaptureClassificationRefused::{InvalidReceipt, ReceiptLeak};
    if raw.get().len() > MAX_RECEIPT_BYTES {
        return Err(InvalidReceipt);
    }
    let mut value: Value = serde_json::from_str(raw.get()).map_err(|_| InvalidReceipt)?;
    let canonical = canonical_json(raw).map_err(|_| InvalidReceipt)?;
    if leaks(&canonical) || decoded_leaks(&value) {
        return Err(ReceiptLeak);
    }
    if !receipt::draft(raw) {
        return Err(InvalidReceipt);
    }
    let findings = if value["schemaVersion"] == "scope-sync-count-lifecycle-stop/v1" {
        stop_findings(&value).ok_or(InvalidReceipt)?
    } else {
        full_findings(&value)
    };
    value["classification"] = findings.classification();
    let raw = to_raw_value(&value).map_err(|_| InvalidReceipt)?;
    if canonical_json(&raw).map_err(|_| InvalidReceipt)?.len() > MAX_RECEIPT_BYTES
        || !receipt::retained(&raw)
    {
        return Err(InvalidReceipt);
    }
    Ok(CountCaptureClassifiedReceipt(raw))
}

struct Finding {
    failed: bool,
    reason: String,
    scope: u8,
}

#[derive(Default)]
struct Findings(Vec<Finding>);

impl Findings {
    fn fail(&mut self, reason: impl Into<String>, scope: u8) {
        self.0.push(Finding {
            failed: true,
            reason: reason.into(),
            scope,
        });
    }
    fn miss(&mut self, reason: impl Into<String>, scope: u8) {
        self.0.push(Finding {
            failed: false,
            reason: reason.into(),
            scope,
        });
    }
    fn outcome(&self, scope: u8) -> Value {
        let mut reasons = Vec::new();
        let mut failed = false;
        for f in self.0.iter().filter(|f| f.scope & scope != 0) {
            failed |= f.failed;
            let reason = f.reason.as_str();
            if !reasons.contains(&reason) {
                reasons.push(reason);
            }
        }
        json!({"verdict":if failed {"FAILED"} else if reasons.is_empty() {"CONFORMING"} else {"INCOMPLETE"},
               "reasons":reasons})
    }
    fn classification(&self) -> Value {
        let mut all = self.outcome(BOTH);
        all["acceptance"] = json!({"9431-ac7":self.outcome(CARDS),"9424-ac5":self.outcome(SEALED)});
        all
    }
}

fn list(value: &Value) -> &[Value] {
    value.as_array().expect("admitted array")
}
fn str_value(value: &Value) -> &str {
    value.as_str().expect("admitted string")
}
fn number(value: &Value) -> i64 {
    value.as_f64().expect("admitted bounded integer") as i64
}
fn at(value: &Value) -> i64 {
    instant_millis(str_value(value)).expect("admitted instant")
}
fn within(value: &Value, from: &Value, to: &Value) -> bool {
    let n = at(value);
    at(from) <= n && n <= at(to)
}
fn distinct_text<'a>(values: impl Iterator<Item = &'a str>) -> usize {
    values.collect::<HashSet<_>>().len()
}
fn sends_in<'a>(sends: &'a [Value], phase: &str) -> Vec<&'a Value> {
    sends.iter().filter(|send| send["phase"] == phase).collect()
}

fn js_space(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000D}' | ' ' | '\u{00A0}' | '\u{1680}' | '\u{2000}'..='\u{200A}'
        | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}')
}

fn leaks(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "chase_sets_session",
        "authorization",
        "x-api-key",
        "x-team-id",
        "set-cookie",
        "storagestate",
        "data:image",
        "http://",
        "https://",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
        || lower
            .match_indices("bearer")
            .any(|(i, _)| lower[i + 6..].chars().next().is_some_and(js_space))
        || lower.match_indices("basic").any(|(i, _)| {
            let mut suffix = lower[i + 5..].chars();
            suffix.next().is_some_and(js_space)
                && suffix
                    .take_while(|c| c.is_ascii_alphanumeric() || "+/=".contains(*c))
                    .take(8)
                    .count()
                    == 8
        })
}

fn decoded_leaks(value: &Value) -> bool {
    match value {
        Value::String(text) => leaks(text),
        Value::Array(values) => values.iter().any(decoded_leaks),
        Value::Object(fields) => fields.iter().any(|(key, value)| {
            let lower = key.to_ascii_lowercase();
            [
                "password",
                "cookie",
                "authorization",
                "secret",
                "token",
                "session",
                "rawpayload",
                "credential",
            ]
            .iter()
            .any(|marker| lower.contains(marker))
                || leaks(key)
                || decoded_leaks(value)
        }),
        _ => false,
    }
}

fn send_succeeded(send: &Value) -> bool {
    send["outcome"] == "response"
        && !send["status"].is_null()
        && (200..300).contains(&number(&send["status"]))
        && !send["respondedAt"].is_null()
        && at(&send["respondedAt"]) >= at(&send["debitedAt"])
}

fn effects_unchanged(effects: &Value) -> bool {
    ["batches", "reservations", "jobs", "enqueues", "imports"]
        .iter()
        .all(|k| number(&effects["final"][*k]) == number(&effects["baseline"][*k]))
        && at(&effects["baseline"]["at"]) <= at(&effects["final"]["at"])
}

fn stop_findings(receipt: &Value) -> Option<Findings> {
    let evidence = &receipt["evidence"];
    let stopped = at(&receipt["stoppedAt"]);
    let sends = evidence["sends"].as_array().map_or(&[][..], Vec::as_slice);
    if ["startedAt", "frozenAt"]
        .iter()
        .any(|k| !evidence[*k].is_null() && at(&evidence[*k]) > stopped)
        || sends
            .iter()
            .enumerate()
            .any(|(i, s)| number(&s["sequence"]) != i as i64 + 1 || at(&s["debitedAt"]) > stopped)
    {
        return None;
    }
    let mut findings = Findings::default();
    let reason = str_value(&receipt["reason"]);
    if [
        "capture-stopped",
        "send-uncertain",
        "unexpected-effects",
        "receipt-leak",
    ]
    .contains(&reason)
    {
        findings.fail(reason, BOTH);
    } else {
        findings.miss(reason, BOTH);
    }
    if !evidence["effects"].is_null() && !effects_unchanged(&evidence["effects"]) {
        findings.fail("unexpected-effects", BOTH);
    }
    if sends.iter().any(|send| !send_succeeded(send)) {
        findings.fail("send-uncertain", BOTH);
    }
    Some(findings)
}

fn collection_binds(collection: &Value, deployment: &Value) -> bool {
    let binding = &collection["binding"];
    collection["outcome"] == "bound"
        && !binding.is_null()
        && at(&collection["createdFrom"])
            <= (at(&deployment["startedAt"]) - RUN_LIFETIME_MS).div_euclid(1000) * 1000
        && ["runId", "jobId", "sha", "digest"]
            .iter()
            .all(|k| binding[*k] == deployment[*k])
        && ["attempt", "stepNumber"]
            .iter()
            .all(|k| number(&binding[*k]) == number(&deployment[*k]))
}

pub(super) fn authority_bound(authority: &Value, now: i64) -> bool {
    let deployment = &authority["deployment"];
    let pods = &authority["pods"];
    let budget = &authority["budget"];
    let collection = &authority["collection"];
    let dispatched = at(&authority["dispatchedAt"]);
    let pod_observation = at(&pods["observedAt"]);
    let collected = at(&collection["collectedAt"]);
    let digest = format!("@{}", str_value(&deployment["digest"]));
    authority["runnerSha"] == authority["review"]["head"]
        && authority["runnerSha"] == deployment["sha"]
        && deployment["logSha"] == deployment["sha"]
        && deployment["logDigest"] == deployment["digest"]
        && at(&deployment["startedAt"]) < at(&deployment["completedAt"])
        && at(&deployment["completedAt"]) <= dispatched
        && ["admin", "api"].iter().all(|name| {
            let key = format!("{name}Replicas");
            list(&pods["ready"])
                .iter()
                .filter(|pod| pod["component"] == *name)
                .count() as i64
                == number(&pods[key])
        })
        && list(&pods["ready"]).iter().all(|pod| {
            ["image", "imageId"]
                .iter()
                .all(|key| str_value(&pod[*key]).ends_with(&digest))
        })
        && number(&budget["remainingCredits"])
            - number(&budget["unreflectedCredits"])
            - number(&budget["reservedCredits"])
            >= number(&budget["totalCap"])
        && [
            dispatched,
            at(&budget["observedAt"]),
            pod_observation,
            collected,
        ]
        .iter()
        .all(|time| (0..=FRESH_MS).contains(&(now - time)))
        && dispatched <= pod_observation
        && pod_observation <= collected
        && collection_binds(collection, deployment)
}

fn unit_for<'a>(receipt: &'a Value, unit: &str) -> Option<&'a Value> {
    list(&receipt["units"])
        .iter()
        .find(|u| u["unitKey"] == unit)
}

fn query_for<'a>(quote: &'a Value, kind: &str) -> Option<&'a Value> {
    list(&quote["queries"]).iter().find(|q| q["kind"] == kind)
}

fn phase<'a>(receipt: &'a Value, name: &str) -> Option<&'a Value> {
    list(&receipt["attribution"]["phases"])
        .iter()
        .find(|p| p["phase"] == name)
}

fn in_phase(receipt: &Value, name: &str, time: &Value) -> bool {
    phase(receipt, name).is_some_and(|p| within(time, &p["startedAt"], &p["endedAt"]))
}

fn full_findings(receipt: &Value) -> Findings {
    let mut findings = Findings::default();
    let attribution = &receipt["attribution"];
    let authority = &receipt["authority"];
    let started = &receipt["startedAt"];
    let frozen = &receipt["frozenAt"];
    let notices = &receipt["notices"];
    let approval = &notices["approvalAt"];
    let quote = &receipt["quote"];
    let usage = &receipt["usage"];
    let sends = list(&receipt["sends"]);
    let accounting = &receipt["accounting"];
    let pre_confirm = &receipt["preConfirm"];
    let effects = &receipt["effects"];

    for reason in list(&receipt["stopReasons"]) {
        findings.fail(str_value(reason), BOTH);
    }
    if !authority_bound(authority, at(started)) {
        findings.fail("authority-unbound", BOTH);
    }
    if ["dispatchId", "runnerSha", "packetHash"]
        .iter()
        .any(|k| attribution[*k] != authority[*k])
        || attribution["reviewReceiptHash"] != authority["review"]["receiptHash"]
    {
        findings.fail("attribution-mismatch", BOTH);
    }
    if !(0..=FRESH_MS).contains(&(at(frozen) - at(started))) {
        findings.fail("capture-time", BOTH);
    }
    let windows = list(&attribution["phases"]);
    let phase_index = |window: &Value| {
        PHASES
            .iter()
            .position(|p| window["phase"] == *p)
            .expect("admitted phase")
    };
    if windows.windows(2).any(|pair| {
        phase_index(&pair[0]) >= phase_index(&pair[1])
            || at(&pair[1]["startedAt"]) < at(&pair[0]["endedAt"])
    }) || windows.iter().any(|window| {
        at(&window["startedAt"]) > at(&window["endedAt"])
            || !within(&window["startedAt"], started, frozen)
            || !within(&window["endedAt"], started, frozen)
    }) {
        findings.fail("phase-order", BOTH);
    }
    for name in [
        "admission",
        "baseline",
        "quote",
        "preview",
        "pre-confirm",
        "freeze",
    ] {
        if phase(receipt, name).is_none() {
            findings.miss(format!("{name}-phase-missing"), BOTH);
        }
    }
    let initial = &notices["initial"]["at"];
    let final_notice = &notices["final"];
    if !within(initial, started, &final_notice["at"])
        || !within(&final_notice["readBackAt"], &final_notice["at"], approval)
        || !within(approval, &final_notice["readBackAt"], frozen)
        || final_notice["readBackFingerprint"] != final_notice["fingerprint"]
    {
        findings.fail("notice-order", BOTH);
    }
    let access = &receipt["access"];
    if access["ownerMatch"] != true
        || distinct_text(list(&access["permissions"]).iter().map(str_value)) != 2
        || !within(&access["checkedAt"], started, initial)
    {
        findings.fail("access-unproven", BOTH);
    }

    let missing = list(&quote["missingKinds"]);
    let reused = list(&quote["reusedKinds"]);
    let planned = number(&quote["plannedCredits"]);
    if distinct_text(
        list(&receipt["units"])
            .iter()
            .map(|u| str_value(&u["unitKey"])),
    ) != UNIT_KEYS.len()
        || distinct_text(
            list(&quote["queries"])
                .iter()
                .map(|q| str_value(&q["kind"])),
        ) != 2
        || distinct_text(missing.iter().chain(reused).map(str_value)) != 2
        || missing.len() + reused.len() != 2
        || number(&quote["cap"]) != planned
        || planned != missing.len() as i64
        || [("cards", CARD_UNIT), ("sealed", SEALED_UNIT)]
            .iter()
            .any(
                |(kind, key)| match (query_for(quote, kind), unit_for(receipt, key)) {
                    (Some(query), Some(unit)) => {
                        query["accountRevision"] != receipt["selection"]["accountRevision"]
                            || query["profileKey"] != unit["profileKey"]
                            || query["profileVersion"] != unit["profileVersion"]
                    }
                    _ => true,
                },
            )
    {
        findings.fail("membership-or-cap", BOTH);
    }
    if quote["state"] == "failed"
        || quote["state"] == "uncertain"
        || at(&quote["expiresAt"]) < at(approval)
    {
        findings.fail("quote-state", BOTH);
    }
    let bootstrap = usage["bootstrap"] == "persisted";
    let remaining_run =
        planned + (CountCapturePhase::Preview.cap() + CountCapturePhase::PreConfirm.cap()) as i64;
    let planned_maximum = i64::from(bootstrap) + remaining_run;
    if usage["bootstrap"] == "refused"
        || usage["persisted"] != true
        || usage["remainingCredits"].is_null()
        || number(&usage["remainingCredits"])
            - number(&usage["unreflectedCredits"])
            - number(&usage["reservedCredits"])
            - number(&usage["additionalUsageCredits"])
            < remaining_run
        || number(&usage["ageMs"]) != at(approval) - at(&usage["observedAt"])
    {
        findings.fail("usage-headroom", BOTH);
    }
    if usage["creditState"] == "unknown" || usage["creditState"] == "exhausted" {
        findings.fail("usage-authority", BOTH);
    }
    if usage["totalCredits"].is_null()
        || usage["remainingCredits"].is_null()
        || number(&usage["remainingCredits"]) > number(&usage["totalCredits"])
    {
        findings.fail("usage-balance", BOTH);
    }
    if (pre_confirm["eligible"] == true) != pre_confirm["refusal"].is_null() {
        findings.fail("pre-confirm-eligibility", BOTH);
    }

    if sends.iter().any(|send| send["category"] == "other") {
        findings.fail("unexpected-send", BOTH);
    }
    let bootstrap_sends = sends_in(sends, "bootstrap");
    if bootstrap_sends.len() != usize::from(bootstrap)
        || bootstrap_sends
            .iter()
            .any(|s| s["category"] != "usage" || s["usage"]["purpose"] != "bootstrap")
    {
        findings.fail("bootstrap-mismatch", BOTH);
    }
    let acquisition = sends_in(sends, "acquisition");
    let run_cap: usize = [
        CountCapturePhase::Bootstrap,
        CountCapturePhase::Acquisition,
        CountCapturePhase::Preview,
        CountCapturePhase::PreConfirm,
    ]
    .iter()
    .map(|p| p.cap())
    .sum();
    if acquisition.len() as i64 > planned
        || acquisition
            .iter()
            .any(|s| s["category"] != "cards" && s["category"] != "sealed")
        || ["cards", "sealed"].iter().any(|kind| {
            acquisition
                .iter()
                .filter(|s| s["category"] == *kind)
                .count()
                > 1
        })
        || sends.iter().filter(|s| s["category"] == "usage").count()
            > run_cap - CountCapturePhase::Acquisition.cap()
    {
        findings.fail("phase-cap", BOTH);
    }
    for (planner, plan_phase) in PLANNER {
        let phase_sends = sends_in(sends, planner);
        let planning: Vec<_> = phase_sends
            .iter()
            .filter(|s| s["category"] == "usage")
            .copied()
            .collect();
        let keys: HashSet<_> = planning
            .iter()
            .map(|s| {
                (
                    s["usage"]["purpose"].as_str(),
                    s["usage"]["unitKey"].as_str(),
                )
            })
            .collect();
        if phase_sends.len() > plan_phase.cap()
            || phase_sends
                .iter()
                .any(|s| s["category"] != "usage" && s["category"] != "other")
            || planning.iter().any(|s| {
                s["usage"].is_null()
                    || if s["usage"]["purpose"] == "readiness" {
                        !s["usage"]["unitKey"].is_null()
                    } else {
                        s["usage"]["purpose"] != "planImport" || s["usage"]["unitKey"].is_null()
                    }
            })
            || keys.len() != planning.len()
        {
            findings.fail("usage-subcap", BOTH);
        }
        if distinct_text(phase_sends.iter().map(|s| str_value(&s["requestId"]))) != 1
            || UNIT_KEYS.iter().any(|key| {
                !planning
                    .iter()
                    .any(|s| s["usage"]["purpose"] == "planImport" && s["usage"]["unitKey"] == *key)
            })
        {
            findings.miss(format!("{planner}-planning-sends"), BOTH);
        }
    }
    if sends
        .iter()
        .enumerate()
        .any(|(i, s)| number(&s["sequence"]) != i as i64 + 1 || !send_succeeded(s))
    {
        findings.fail("send-uncertain", BOTH);
    }
    if sends.iter().any(|s| {
        !within(&s["debitedAt"], initial, frozen)
            || (!s["respondedAt"].is_null() && at(&s["respondedAt"]) > at(frozen))
            || !in_phase(receipt, str_value(&s["phase"]), &s["debitedAt"])
            || (s["category"] != "usage" && at(&s["debitedAt"]) < at(approval))
    }) {
        findings.fail("send-time", BOTH);
    }
    let counted = &accounting["possibleSends"];
    if SEND_PHASES.iter().any(|name| {
        number(&counted[*name])
            != sends
                .iter()
                .filter(|s| s["phase"] == *name && s["category"] != "other")
                .count() as i64
    }) || number(&counted["other"])
        != sends.iter().filter(|s| s["category"] == "other").count() as i64
        || number(&accounting["total"]) != sends.len() as i64
        || number(&accounting["debitedCountCredits"])
            != list(&receipt["acquisitions"])
                .iter()
                .filter(|row| row["reused"] == false)
                .count() as i64
        || number(&accounting["debitedCountCredits"]) != acquisition.len() as i64
        || number(&accounting["plannedMaximumCredits"]) != planned_maximum
        || planned_maximum > run_cap as i64
    {
        findings.fail("accounting-mismatch", BOTH);
    }
    if effects["complete"] == false {
        findings.miss("effects-unknown", BOTH);
    } else if !effects_unchanged(effects) {
        findings.fail("unexpected-effects", BOTH);
    }
    if !within(&effects["baseline"]["at"], started, initial)
        || at(&effects["final"]["at"]) < at(frozen)
    {
        findings.fail("effects-time", BOTH);
    }
    if !collection_binds(&receipt["freezeCollection"], &authority["deployment"])
        || at(&receipt["freezeCollection"]["collectedAt"]) < at(frozen)
    {
        findings.miss("freeze-unknown-or-drift", BOTH);
    }
    if pre_confirm["comparedFingerprint"] != pre_confirm["currentFingerprint"] {
        findings.fail("fingerprint-changed", BOTH);
    }
    for (kind, unit, consumer, owner) in [
        ("cards", CARD_UNIT, CARDS, CARDS),
        ("sealed", SEALED_UNIT, SEALED, BOTH),
    ] {
        check_kind(
            &mut findings,
            receipt,
            &acquisition,
            kind,
            unit,
            consumer,
            owner,
        );
    }
    findings
}

fn check_kind(
    findings: &mut Findings,
    receipt: &Value,
    acquisition_sends: &[&Value],
    kind: &str,
    unit_key: &str,
    consumed_by: u8,
    acquired_by: u8,
) {
    let quote = &receipt["quote"];
    let query = query_for(quote, kind);
    let acquired: Vec<_> = list(&receipt["acquisitions"])
        .iter()
        .filter(|row| row["kind"] == kind)
        .collect();
    let acquisition = acquired.first().copied();
    let approval = &receipt["notices"]["approvalAt"];
    let frozen = &receipt["frozenAt"];
    let pre_confirm = &receipt["preConfirm"];
    if acquired.len() > 1
        || acquisition.is_some_and(|a| {
            query != Some(&a["evidence"]["query"])
                || a["evidence"]["query"]["kind"] != kind
                || a["debitId"] != a["evidence"]["sourceId"]
                || a["quoteId"] != quote["quoteId"]
                || (a["reused"] == true) != list(&quote["reusedKinds"]).iter().any(|k| k == kind)
                || (a["reused"] == true) == a["priorReceiptHash"].is_null()
                || a["outcome"] != "complete"
        })
    {
        findings.fail(format!("{kind}-acquisition-mismatch"), acquired_by);
    }
    if acquisition
        .is_some_and(|a| a["reused"] == false && at(&a["debitedAt"]) > at(&quote["expiresAt"]))
    {
        findings.fail(format!("{kind}-debit-after-expiry"), acquired_by);
    }
    if list(&quote["missingKinds"]).iter().any(|k| k == kind) {
        let mut sent = acquisition_sends
            .iter()
            .filter(|s| s["category"] == kind)
            .copied();
        match (acquisition, sent.next(), sent.next()) {
            (Some(a), Some(send), None) if a["reused"] == false => {
                let response = if send["respondedAt"].is_null() {
                    frozen
                } else {
                    &send["respondedAt"]
                };
                if send["requestFingerprint"] != a["evidence"]["query"]["requestFingerprint"]
                    || !within(&a["debitedAt"], approval, &send["debitedAt"])
                    || at(&a["evidence"]["observedAt"]) < at(response)
                {
                    findings.fail(format!("{kind}-acquisition-send-join"), acquired_by);
                }
            }
            _ => findings.miss(format!("{kind}-acquisition-missing"), acquired_by),
        }
    }

    for (planner, _) in PLANNER {
        let mut rows = list(&receipt["consumption"])
            .iter()
            .filter(|row| row["phase"] == planner && row["kind"] == kind);
        let row = match (rows.next(), rows.next()) {
            (Some(row), None) if !row["source"].is_null() => row,
            _ => {
                findings.miss(format!("{planner}-{kind}-source"), consumed_by);
                continue;
            }
        };
        let source = &row["source"];
        let unit = unit_for(receipt, unit_key);
        let pages = ((number(&source["totalCount"]) as u64)
            .div_ceil(number(&source["pageSize"]) as u64) as i64)
            .max(1);
        let sends = sends_in(list(&receipt["sends"]), planner);
        if sends
            .first()
            .is_none_or(|send| row["requestId"] != send["requestId"])
        {
            findings.fail("consumption-request-mismatch", consumed_by);
        }
        if row["planFingerprint"]
            != pre_confirm[if planner == "preview" {
                "comparedFingerprint"
            } else {
                "currentFingerprint"
            }]
        {
            findings.fail("fingerprint-changed", consumed_by);
        }
        let age = at(&row["readAt"]) - at(&source["observedAt"]);
        let matches_number = |v: &Value, n| !v.is_null() && number(v) == n;
        if query != Some(&row["query"])
            || query != Some(&source["query"])
            || unit.is_none_or(|u| !matches_number(&u["estimate"], pages))
            || !within(&row["readAt"], approval, frozen)
            || !in_phase(receipt, planner, &row["readAt"])
            || !(0..=FRESH_MS).contains(&age)
            || at(&row["readAt"]) > at(&source["expiresAt"])
            || !matches_number(&row["ageMs"], age)
            || !matches_number(&row["pages"], pages)
            || !matches_number(&row["estimate"], pages)
        {
            findings.fail("consumed-source-mismatch", consumed_by);
        }
        if source["validationKind"] != "page-1-count" {
            findings.miss(format!("{planner}-{kind}-page1"), consumed_by);
            continue;
        }
        let Some(acquisition) =
            acquisition.filter(|a| a["evidence"]["sourceId"] == source["sourceId"])
        else {
            findings.miss(format!("{planner}-{kind}-writer-join"), consumed_by);
            continue;
        };
        let writer = &acquisition["evidence"];
        if ["query", "observedAt", "expiresAt"]
            .iter()
            .any(|k| writer[*k] != source[*k])
            || ["totalCount", "pageSize", "returnedItemCount"]
                .iter()
                .any(|k| number(&writer[*k]) != number(&source[*k]))
        {
            findings.fail(format!("{kind}-writer-mismatch"), acquired_by);
        }
    }
}
