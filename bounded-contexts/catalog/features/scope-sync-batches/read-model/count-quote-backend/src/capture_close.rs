//! Complete an owned, sealed capture with local evidence and one retained receipt.

use std::future::Future;

use serde_json::{
    Value, json,
    value::{RawValue, to_raw_value},
};

use crate::{
    CaptureEvidenceReads, CountAccountSlot, CountCaptureEvidence, CountCaptureJournalError,
    CountCaptureJournalTransaction, CountCapturePhase, CountCaptureRunKey, CountCaptureSealedRun,
    QuoteId,
    capture_schema::{capture_collection, envelope, github_id, id, object, receipt, uuid},
    preparation::bounded_integer,
    read_count_capture_evidence, retain_count_capture_receipt,
    schema::{instant_millis, shape, string},
};

#[derive(Debug, PartialEq, Eq)]
pub struct CountCaptureCloseRefused;

pub struct CountCaptureCompletion {
    run: Value,
    collection: Value,
    sealed: CountCaptureSealedRun,
}

pub const CAPTURE_COMPLETION_EFFECTS_SQL: &str = "SELECT
    (SELECT count(*) FROM catalog_scope_sync_batches)::text AS batches,
    (SELECT count(*) FROM catalog_scope_sync_batches WHERE status IN ('queued','running')
        AND COALESCE((budget->'creditedProviderRequestLimits'->>'scrydex')::bigint, 0) > 0)::text AS reservations,
    (SELECT count(*) FROM catalog_source_observation_integration_durable_jobs WHERE job_kind = 'integration')::text AS jobs,
    (SELECT count(*) FROM catalog_source_observation_integration_durable_jobs WHERE job_kind = 'catalog-sync-scope')::text AS enqueues,
    (SELECT count(*) FROM catalog_source_observation_integration_work_units)::text AS imports";

pub struct CaptureCompletionEffectsRow {
    pub batches: String,
    pub reservations: String,
    pub jobs: String,
    pub enqueues: String,
    pub imports: String,
}

impl CaptureCompletionEffectsRow {
    fn decode(&self, frozen_at: &str) -> Option<Box<RawValue>> {
        let count = |value: &str| {
            value
                .parse::<u32>()
                .ok()
                .filter(|v| i32::try_from(*v).is_ok())
        };
        to_raw_value(&json!({
            "at": frozen_at,
            "batches": count(&self.batches)?,
            "reservations": count(&self.reservations)?,
            "jobs": count(&self.jobs)?,
            "enqueues": count(&self.enqueues)?,
            "imports": count(&self.imports)?,
        }))
        .ok()
    }
}

/// Unlocked reads of the exact retained run and the five local effects counts.
/// No provider, general SQL executor, or mutation is needed before retention.
pub trait CaptureCompletionReads: CaptureEvidenceReads {
    fn sealed_capture(
        &mut self,
        key: CountCaptureRunKey<'_>,
    ) -> impl Future<Output = Result<Option<Box<RawValue>>, Self::Error>> + Send;
    fn completion_effects(
        &mut self,
    ) -> impl Future<Output = Result<Option<CaptureCompletionEffectsRow>, Self::Error>> + Send;
}

#[derive(Debug, PartialEq, Eq)]
pub enum CountCaptureCompletionError<E> {
    Refused,
    Snapshot(E),
    BeginRetention(E),
    Retain(CountCaptureJournalError<E>),
}

/// The host obtains owner and account slot from its authenticated Catalog
/// session/configuration. Open the journal transaction only after deriving a
/// receipt; it rechecks the same owner and seal before appending.
pub async fn complete_owned_count_capture<R, T, B>(
    reads: &mut R,
    slot: &CountAccountSlot,
    owner_hash: &str,
    body: &RawValue,
    now_unix_ms: impl FnOnce() -> i64,
    begin_retention: impl FnOnce() -> B,
) -> Result<Box<RawValue>, CountCaptureCompletionError<R::Error>>
where
    R: CaptureCompletionReads,
    T: CountCaptureJournalTransaction<R::Error>,
    B: Future<Output = Result<T, R::Error>>,
{
    use CountCaptureCompletionError::{BeginRetention, Refused, Retain, Snapshot};
    if !slot.permits_preparation {
        return Err(Refused);
    }
    let input = CountCaptureCompletionRequest::parse(body).ok_or(Refused)?;
    let snapshot = reads
        .sealed_capture(CountCaptureRunKey(&input.run_id))
        .await
        .map_err(Snapshot)?
        .ok_or(Refused)?;
    let completion = input
        .admit(owner_hash, &snapshot, now_unix_ms())
        .ok_or(Refused)?;
    let effects = if completion.run["baseline"].is_null() {
        None
    } else {
        reads
            .completion_effects()
            .await
            .ok()
            .flatten()
            .and_then(|row| row.decode(completion.frozen_at()))
    };
    let evidence = if let Some(quote) = completion.quote_id() {
        read_count_capture_evidence(reads, slot, quote).await.ok()
    } else {
        None
    };
    let receipt = completion
        .assemble_receipt(effects.as_deref(), evidence.as_ref())
        .map_err(|_| Refused)?
        .classify()
        .map_err(|_| Refused)?;
    let transaction = begin_retention().await.map_err(BeginRetention)?;
    retain_count_capture_receipt(transaction, slot, completion.sealed(), receipt.receipt())
        .await
        .map_err(Retain)
}

struct CountCaptureCompletionRequest {
    run_id: String,
    dispatch_id: String,
    runner_run_id: String,
    runner_run_attempt: u64,
    collection: Value,
}

/// The caller derives the owner from its authenticated Catalog session; no
/// identity or tenant information is accepted from the completion body.
pub fn prepare_count_capture_completion(
    slot: &CountAccountSlot,
    owner_hash: &str,
    snapshot: &RawValue,
    body: &RawValue,
    now_ms: i64,
) -> Result<CountCaptureCompletion, CountCaptureCloseRefused> {
    if !slot.permits_preparation {
        return Err(CountCaptureCloseRefused);
    }
    CountCaptureCompletionRequest::parse(body)
        .and_then(|input| input.admit(owner_hash, snapshot, now_ms))
        .ok_or(CountCaptureCloseRefused)
}

impl CountCaptureCompletionRequest {
    fn parse(body: &RawValue) -> Option<Self> {
        let body = object(body)?;
        if !shape(
            &body,
            &[
                "runId",
                "dispatchId",
                "runnerRunId",
                "runnerRunAttempt",
                "collection",
            ],
            &[],
        ) || !uuid(body["runId"])
            || !id(body["dispatchId"])
            || !github_id(body["runnerRunId"])
            || !capture_collection(body["collection"])
        {
            return None;
        }
        Some(Self {
            run_id: string(body["runId"])?,
            dispatch_id: string(body["dispatchId"])?,
            runner_run_id: string(body["runnerRunId"])?,
            runner_run_attempt: bounded_integer(body["runnerRunAttempt"], 1, 1000)?,
            collection: serde_json::from_str(body["collection"].get()).ok()?,
        })
    }

    fn admit(
        self,
        owner_hash: &str,
        snapshot: &RawValue,
        now_ms: i64,
    ) -> Option<CountCaptureCompletion> {
        let sealed = CountCaptureSealedRun::from_snapshot(snapshot, &self.run_id, owner_hash)?;
        let fields = envelope(snapshot)?;
        let expires_at = instant_millis(&string(fields["expiresAt"])?)?;
        let host = object(fields["host"])?;
        let seal = object(fields["seal"])?;
        if now_ms >= expires_at
            || fields["receipt"].get() != "null"
            || self.dispatch_id != string(host["dispatchId"])?
            || self.runner_run_id != string(seal["runnerRunId"])?
            || self.runner_run_attempt != bounded_integer(seal["runnerRunAttempt"], 1, 1000)?
        {
            return None;
        }
        Some(CountCaptureCompletion {
            run: serde_json::to_value(fields).ok()?,
            collection: self.collection,
            sealed,
        })
    }
}

pub struct CountCaptureReceiptDraft(Box<RawValue>);

impl CountCaptureReceiptDraft {
    pub fn evidence(&self) -> &RawValue {
        &self.0
    }
}

impl CountCaptureCompletion {
    pub fn sealed(&self) -> &CountCaptureSealedRun {
        &self.sealed
    }

    pub fn frozen_at(&self) -> &str {
        self.run["frozenAt"]
            .as_str()
            .expect("admitted sealed boundary")
    }

    /// Closure evidence may only query the quote named by the retained run.
    pub fn quote_id(&self) -> Option<QuoteId<'_>> {
        QuoteId::parse(self.run["quote"]["quoteId"].as_str()?)
    }

    /// Missing owned reads stay missing; they do not turn into observed zeroes.
    pub fn assemble_receipt(
        &self,
        final_effects: Option<&RawValue>,
        ledger: Option<&CountCaptureEvidence>,
    ) -> Result<CountCaptureReceiptDraft, CountCaptureCloseRefused> {
        let draft = self
            .draft(final_effects, ledger)
            .ok_or(CountCaptureCloseRefused)?;
        let draft = to_raw_value(&draft).map_err(|_| CountCaptureCloseRefused)?;
        if !receipt::draft(&draft) {
            return Err(CountCaptureCloseRefused);
        }
        Ok(CountCaptureReceiptDraft(draft))
    }

    fn draft(
        &self,
        final_effects: Option<&RawValue>,
        ledger: Option<&CountCaptureEvidence>,
    ) -> Option<Value> {
        let run = &self.run;
        let frozen = &run["frozenAt"];
        let started = &run["admittedAt"];
        let seal = &run["seal"];
        let stopped = seal["from"] == "stopped";
        let mut phases = vec![json!({"phase":"admission","startedAt":started,"endedAt":started})];
        phases.extend(
            run["windows"]
                .as_array()?
                .iter()
                .filter(|v| !v["endedAt"].is_null())
                .cloned(),
        );
        phases.push(json!({"phase":"freeze","startedAt":frozen,"endedAt":frozen}));
        let attribution = json!({
            "dispatchId":run["host"]["dispatchId"], "runnerRunId":seal["runnerRunId"],
            "runnerRunAttempt":seal["runnerRunAttempt"], "runnerSha":run["host"]["runnerSha"],
            "packetHash":run["host"]["packetHash"], "reviewReceiptHash":run["authority"]["review"]["receiptHash"],
            "phases":phases,
        });
        let mut sends = run["sends"].as_array()?.clone();
        for send in &mut sends {
            let usage = &send["usage"];
            send["usage"] = if usage.is_null() {
                Value::Null
            } else {
                json!({"purpose":usage["purpose"],"unitKey":usage["unitKey"]})
            };
            send["outcome"] = json!(if send["status"].is_null() {
                "uncertain"
            } else {
                "response"
            });
        }
        let base_effects = &run["baseline"]["effects"];
        let effects = final_effects.filter(|_| !run["baseline"].is_null()).map(
            |final_effects| json!({"baseline":base_effects,"final":final_effects,"complete":true}),
        );
        let reads = run["reads"].as_array()?;
        let ready = !stopped
            && run["request"].is_null()
            && reads.len() == 2
            && [
                "authority",
                "baseline",
                "quote",
                "acquisition",
                "notice",
                "approvalAt",
                "quoteUsage",
            ]
            .iter()
            .all(|key| !run[*key].is_null())
            && !run["finalNotice"]["readBackAt"].is_null();
        let (Some(effects), Some(ledger)) = (
            effects.as_ref().filter(|_| ready),
            ledger.filter(|v| v.complete),
        ) else {
            let mut evidence = json!({"startedAt":started,"frozenAt":frozen,"sends":sends});
            if let Some(effects) = effects {
                evidence["effects"] = effects;
            }
            return Some(json!({
                "schemaVersion":"scope-sync-count-lifecycle-stop/v1", "attribution":attribution,
                "stoppedAt":frozen,"phase":"freeze",
                "reason":if stopped {"capture-stopped"} else {"missing-observation"},
                "evidence":evidence,
            }));
        };
        full_receipt(
            run,
            reads,
            attribution,
            sends,
            effects,
            ledger,
            &self.collection,
        )
    }
}

fn plan_unit<'a>(read: &'a Value, key: &Value) -> Option<&'a Value> {
    read["plan"]["scopes"].as_array()?.first()?["units"]
        .as_array()?
        .iter()
        .find(|unit| unit["unitKey"] == *key)
}

fn difference(end: &Value, start: &Value) -> Option<i64> {
    Some(instant_millis(end.as_str()?)? - instant_millis(start.as_str()?)?)
}

fn full_receipt(
    run: &Value,
    reads: &[Value],
    attribution: Value,
    sends: Vec<Value>,
    effects: &Value,
    ledger: &CountCaptureEvidence,
    collection: &Value,
) -> Option<Value> {
    let [preview, pre_confirm] = reads else {
        return None;
    };
    let quote = &run["quote"];
    let targets = quote["targets"].as_array()?;
    let baseline = &run["baseline"];
    let started = &run["admittedAt"];
    let mut selection = baseline["selection"].as_object()?.clone();
    selection.remove("scopeRecordVersion");
    let mut units = baseline["units"].as_array()?.clone();
    for unit in &mut units {
        let observed = plan_unit(preview, &unit["unitKey"])?;
        unit["estimate"] = observed["estimate"]["estimatedRequestCount"].clone();
        unit["blockers"] = observed["blockers"].clone();
    }
    let mut consumption = vec![];
    for read in reads {
        for winner in read["winners"].as_array()? {
            let source = &winner["source"];
            let (pages, age_ms) = if source.is_null() {
                (None, None)
            } else {
                let page_size = source["pageSize"].as_u64().filter(|v| *v > 0)?;
                (
                    Some(source["totalCount"].as_u64()?.div_ceil(page_size).max(1)),
                    Some(difference(&winner["readAt"], &source["observedAt"])?),
                )
            };
            let estimate =
                plan_unit(read, &winner["query"]["unitKey"]).map_or(&Value::Null, |unit| {
                    &unit["estimate"]["estimatedRequestCount"]
                });
            consumption.push(json!({
                "phase":read["phase"],"requestId":read["requestId"],"kind":winner["kind"],"query":winner["query"],
                "source":source,"readAt":winner["readAt"],"ageMs":age_ms,"pages":pages,"estimate":estimate,
                "planFingerprint":read["planFingerprint"],
            }));
        }
    }
    let sends_in = |phase: &str| sends.iter().filter(|send| send["phase"] == phase).count();
    let mut usage = run["quoteUsage"].clone();
    usage["bootstrap"] = run["usage"].get("state")?.clone();
    usage["ageMs"] = json!(difference(&run["approvalAt"], &usage["observedAt"])?);
    usage["additionalUsageCredits"] = json!(sends_in("bootstrap"));
    let notice = &run["notice"];
    let final_notice = &run["finalNotice"];
    Some(json!({
        "schemaVersion":"scope-sync-count-lifecycle/v1","attribution":attribution,"authority":run["authority"],
        "startedAt":started,"frozenAt":run["frozenAt"],"selection":selection,
        "access":{"originHost":"admin.staging.chasesets.com","role":"platform-admin",
            "permissions":["catalog.view","catalog.manage"],"ownerMatch":true,"checkedAt":started},
        "units":units,
        "notices":{
            "initial":{"at":notice["recordedAt"],"fingerprint":notice["fingerprint"]},
            "final":{"at":final_notice["recordedAt"],"fingerprint":final_notice["fingerprint"],
                "readBackAt":final_notice["readBackAt"],"readBackFingerprint":final_notice["fingerprint"]},
            "approvalAt":run["approvalAt"],
        },
        "quote":{
            "quoteId":quote["quoteId"],"fingerprint":quote["fingerprint"],"state":run["acquisition"]["state"],
            "membershipFingerprint":quote["membershipFingerprint"],"authorityFingerprint":quote["authority"]["fingerprint"],
            "expiresAt":quote["expiresAt"],"queries":targets.iter().map(|t| &t["query"]).collect::<Vec<_>>(),
            "missingKinds":targets.iter().filter(|t| t["source"].is_null()).map(|t| &t["query"]["kind"]).collect::<Vec<_>>(),
            "reusedKinds":targets.iter().filter(|t| !t["source"].is_null()).map(|t| &t["query"]["kind"]).collect::<Vec<_>>(),
            "plannedCredits":quote["plannedCredits"],"cap":quote["cap"],"perKindBound":1,
        },
        "usage":usage,"acquisitions":ledger.acquisitions,"consumption":consumption,
        "sends":sends,
        "accounting":{
            "possibleSends":{"bootstrap":sends_in("bootstrap"),"acquisition":sends_in("acquisition"),
                "preview":sends_in("preview"),"pre-confirm":sends_in("pre-confirm"),"other":0},
            "total":sends.len(),"debitedCountCredits":ledger.acquisitions.len(),
            "plannedMaximumCredits":quote["plannedCredits"].as_u64()?
                + CountCapturePhase::Preview.cap() as u64
                + CountCapturePhase::PreConfirm.cap() as u64
                + u64::from(usage["bootstrap"] == "persisted"),
        },
        "preConfirm":{
            "comparedFingerprint":pre_confirm["comparedFingerprint"],"currentFingerprint":pre_confirm["planFingerprint"],
            "eligible":pre_confirm["eligible"],"refusal":pre_confirm["refusal"],
            "blockers":pre_confirm["plan"]["blockers"].as_array()?.iter().map(|b| &b["code"]).collect::<Vec<_>>(),
            "effectsCapability":false,
        },
        "effects":effects,"freezeCollection":collection,"stopReasons":[],
    }))
}
