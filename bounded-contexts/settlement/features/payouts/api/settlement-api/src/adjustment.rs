//! One wallet adjustment, as its own stream has it: what each command decides, and the row an operator is
//! told. `wallets/domain/wallet-adjustment.ts` and `snapshotFromState` of `wallet-adjustment-runtime.ts`.

use crate::{Stop, conflict, rules::Controls};
use chase_sets_api_mounts::{Answer, Failed, money};
use chase_sets_event_store::NewEvent;
use chase_sets_settlement_fulfillment_source_runner::wallet::signed_cents;
use chase_sets_settlement_payout_runner::display_reference;
use http::StatusCode;
use serde_json::{Value, json};

const REQUESTED: &str = "settlement.wallet-adjustment.requested";
const FIRST_APPROVED: &str = "settlement.wallet-adjustment.first-approval-recorded.v1";
const APPROVED: &str = "settlement.wallet-adjustment.approved";
const REJECTED: &str = "settlement.wallet-adjustment.rejected";
const POSTED: &str = "settlement.wallet-adjustment.posted";
const REVERSED: &str = "settlement.wallet-adjustment.reversed";

/// `WALLET_ADJUSTMENT_REASON_CODES`
pub const REASONS: [&str; 10] = [
    "transaction-correction",
    "refund-correction",
    "fee-correction",
    "dispute-resolution",
    "fraud-recovery",
    "support-resolution",
    "legal-obligation",
    "goodwill-cash-credit",
    "operational-error",
    OTHER,
];

/// The one reason that says nothing by itself.
const OTHER: &str = "other-with-required-detail";

/// An error answer whose reason has a code of its own.
pub fn coded(code: &str, message: &str) -> Stop {
    let details = json!([{ "code": code, "message": message }]);
    let error = json!({ "code": "conflict", "message": message, "details": details });
    Stop::Refused(Answer::new(StatusCode::CONFLICT, json!({ "error": error })))
}

pub fn direction(is_credit: bool) -> &'static str {
    if is_credit { "credit" } else { "debit" }
}

/// `RequestWalletAdjustmentCommand`
pub struct Request<'a> {
    pub id: &'a str,
    pub account: &'a str,
    pub is_credit: bool,
    pub cents: i64,
    pub reason: &'a str,
    pub explanation: Option<&'a str>,
    pub evidence: &'a [String],
    pub by: &'a str,
    /// The adjustment it takes back.
    pub reverses: Option<&'a str>,
}

impl Request<'_> {
    /// What is stored of one nobody has asked for yet.
    pub fn event(&self, at: &str) -> Result<NewEvent, Stop> {
        if self.reason == OTHER && self.explanation.is_none() {
            return Err(conflict(
                "Wallet Adjustment reason 'other-with-required-detail' requires a free-text explanation.",
            ));
        }
        Ok(NewEvent {
            kind: REQUESTED,
            payload: json!({
                "adjustmentId": self.id,
                "targetAccountId": self.account,
                "direction": direction(self.is_credit),
                "amount": money::amount(self.cents),
                "currencyCode": "usd",
                "reasonCode": self.reason,
                "explanation": self.explanation,
                "evidenceReferences": self.evidence,
                "reversalOfAdjustmentId": self.reverses,
                "requestedBy": self.by,
                "requestedAt": at,
                "selfBenefiting": false,
            }),
            metadata: Value::Null,
        })
    }
}

/// `ApproveWalletAdjustmentCommand`: the approval of one person. What needs two of them is approved twice.
pub struct Approval<'a> {
    pub by: &'a str,
    /// Whether the account is that person's own.
    pub is_own: bool,
    pub controls: &'a Controls,
    /// Whether it leaves the account owing money.
    pub overdraws: bool,
}

/// The money an adjustment moves.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Moved<'a> {
    pub account: &'a str,
    pub is_credit: bool,
    pub cents: i64,
    pub reason: &'a str,
}

/// `WalletAdjustmentState`, kept as the row it is told as.
#[derive(Clone, Debug, PartialEq)]
pub struct Adjustment(Value);

impl Default for Adjustment {
    fn default() -> Self {
        Self(json!({
            "adjustment_id": null,
            "status": null,
            "target_account_id": null,
            "display_reference": null,
            "direction": null,
            "amount": null,
            "currency_code": null,
            "reason_code": null,
            "explanation": null,
            "evidence_references": [],
            "reversal_of_adjustment_id": null,
            "reversed_by_adjustment_id": null,
            "requested_by": null,
            "requested_at": null,
            "self_benefiting": false,
            "approved_by": null,
            "approved_at": null,
            "elevation_required": false,
            "elevation_reasons": [],
            "elevation_approved_by": null,
            "creates_or_increases_negative_balance": false,
            "reversal_after_funds_settled": false,
            "high_value_credit_threshold_amount": null,
            "high_value_debit_threshold_amount": null,
            "recent_auth_max_age_minutes": null,
            "rejected_by": null,
            "rejected_at": null,
            "rejection_reason": null,
            "posted_ledger_entry_id": null,
            "posted_at": null,
            "available_balance_before": null,
            "available_balance_after": null,
            "reversed_at": null,
            "updated_at": null,
        }))
    }
}

fn odd() -> Failed {
    Failed("a stored event is not one of a wallet adjustment".into())
}

/// The next event of the stream.
fn next(kind: &'static str, payload: Value) -> Result<Option<NewEvent>, Stop> {
    Ok(Some(NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    }))
}

impl Adjustment {
    /// `evolveWalletAdjustment`
    pub fn apply(&mut self, kind: &str, payload: &Value) -> Result<(), Failed> {
        let (status, at, columns): (_, _, &[(&str, &str)]) = match kind {
            REQUESTED => (
                Some("requested"),
                "requestedAt",
                &[
                    ("adjustment_id", "adjustmentId"),
                    ("target_account_id", "targetAccountId"),
                    ("direction", "direction"),
                    ("amount", "amount"),
                    ("currency_code", "currencyCode"),
                    ("reason_code", "reasonCode"),
                    ("explanation", "explanation"),
                    ("evidence_references", "evidenceReferences"),
                    ("reversal_of_adjustment_id", "reversalOfAdjustmentId"),
                    ("requested_by", "requestedBy"),
                    ("requested_at", "requestedAt"),
                    ("self_benefiting", "selfBenefiting"),
                ],
            ),
            // Where it stands is as it was: one more person has to approve it.
            FIRST_APPROVED => (
                None,
                "approvedAt",
                &[
                    ("approved_by", "approvedBy"),
                    ("approved_at", "approvedAt"),
                    ("elevation_reasons", "elevationReasons"),
                    (
                        "creates_or_increases_negative_balance",
                        "createsOrIncreasesNegativeBalance",
                    ),
                    ("reversal_after_funds_settled", "reversalAfterFundsSettled"),
                ],
            ),
            APPROVED => (
                Some("approved"),
                "approvedAt",
                &[
                    ("approved_by", "approvedBy"),
                    ("approved_at", "approvedAt"),
                    ("elevation_required", "elevationRequired"),
                    ("elevation_reasons", "elevationReasons"),
                    ("elevation_approved_by", "elevationApprovedBy"),
                    (
                        "creates_or_increases_negative_balance",
                        "createsOrIncreasesNegativeBalance",
                    ),
                    ("reversal_after_funds_settled", "reversalAfterFundsSettled"),
                ],
            ),
            REJECTED => (
                Some("rejected"),
                "rejectedAt",
                &[
                    ("rejected_by", "rejectedBy"),
                    ("rejected_at", "rejectedAt"),
                    ("rejection_reason", "rejectionReason"),
                ],
            ),
            POSTED => (
                Some("posted"),
                "postedAt",
                &[
                    ("posted_ledger_entry_id", "ledgerEntryId"),
                    ("posted_at", "postedAt"),
                    ("available_balance_before", "availableBalanceBefore"),
                    ("available_balance_after", "availableBalanceAfter"),
                ],
            ),
            REVERSED => (
                Some("reversed"),
                "reversedAt",
                &[
                    ("reversed_by_adjustment_id", "reversalAdjustmentId"),
                    ("reversed_at", "reversedAt"),
                ],
            ),
            _ => return Err(odd()),
        };
        if kind == REQUESTED {
            *self = Self::default();
        }
        for (column, name) in columns {
            self.0[*column] = payload[*name].clone();
        }
        if kind == REQUESTED {
            let id = payload["adjustmentId"].as_str().ok_or_else(odd)?;
            self.0["display_reference"] = display_reference(id).into();
        }
        if kind == FIRST_APPROVED {
            self.0["elevation_required"] = true.into();
        }
        if matches!(kind, FIRST_APPROVED | APPROVED) {
            let controls = &payload["controls"];
            for (column, name) in [
                (
                    "high_value_credit_threshold_amount",
                    "highValueCreditThresholdAmount",
                ),
                (
                    "high_value_debit_threshold_amount",
                    "highValueDebitThresholdAmount",
                ),
                ("recent_auth_max_age_minutes", "recentAuthMaxAgeMinutes"),
            ] {
                self.0[column] = controls[name].clone();
            }
        }
        if let Some(status) = status {
            self.0["status"] = status.into();
        }
        self.0["updated_at"] = payload[at].clone();
        Ok(())
    }

    /// Where it stands. None for one nobody has asked for.
    pub fn status(&self) -> Option<&str> {
        self.0["status"].as_str()
    }

    /// `snapshotFromState`
    pub fn told(self) -> Result<Value, Stop> {
        if self.status().is_none() {
            return Err(conflict(MISSING));
        }
        Ok(self.0)
    }

    pub fn text(&self, column: &str) -> Option<&str> {
        self.0[column].as_str()
    }

    pub fn overdraws(&self) -> bool {
        self.0["creates_or_increases_negative_balance"] == true
    }

    pub fn moved(&self) -> Result<Moved<'_>, Failed> {
        let text = |column| self.text(column).ok_or_else(odd);
        Ok(Moved {
            account: text("target_account_id")?,
            is_credit: text("direction")? == "credit",
            cents: signed_cents(text("amount")?).ok_or_else(odd)?,
            reason: text("reason_code")?,
        })
    }

    /// Only a requested one is decided on.
    fn is_decided(&self, already: &str, words: [&str; 2]) -> Result<bool, Stop> {
        let [nothing, late] = words;
        match self.status() {
            None => Err(conflict(nothing)),
            Some(status) if status == already => Ok(true),
            Some("requested") => Ok(false),
            Some(_) => Err(conflict(late)),
        }
    }

    /// `assertMayApproveWalletAdjustment`: neither who asked for it, nor anybody whose own account it is.
    pub fn may_approve(&self, by: &str, is_own: bool) -> Result<(), Stop> {
        if self.text("requested_by") == Some(by) {
            return Err(conflict(
                "A Wallet Adjustment cannot be approved by its requester.",
            ));
        }
        if self.0["self_benefiting"] == true {
            return Err(coded(
                "self_benefiting_blocked",
                "A self-benefiting Wallet Adjustment is blocked outright and cannot be approved.",
            ));
        }
        if is_own {
            return Err(coded(
                "approver_account_blocked",
                "You can't approve a Wallet Adjustment on your own account.",
            ));
        }
        Ok(())
    }

    /// One approval. The first of the two that some need leaves it requested, and nothing is said of the same
    /// person's second one.
    pub fn approve(&self, approval: &Approval<'_>, at: &str) -> Result<Option<NewEvent>, Stop> {
        let words = [
            "Wallet Adjustment must be requested before approval.",
            "Only a requested Wallet Adjustment can be approved.",
        ];
        if self.is_decided("approved", words)? {
            return Ok(None);
        }
        self.may_approve(approval.by, approval.is_own)?;
        let moved = self.moved()?;
        let takes_back = self.text("reversal_of_adjustment_id").is_some();
        let is_high = approval.controls.is_high(moved.is_credit, moved.cents);
        let reasons = elevation(is_high, approval.overdraws, takes_back);
        let mut payload = json!({
            "adjustmentId": self.0["adjustment_id"],
            "approvedAt": at,
            "controls": approval.controls.told(),
            "createsOrIncreasesNegativeBalance": approval.overdraws,
            "reversalAfterFundsSettled": takes_back,
        });
        let first = self.text("approved_by");
        if first == Some(approval.by) {
            return Ok(None);
        }
        payload["approvedBy"] = first.unwrap_or(approval.by).into();
        if first.is_none() && !reasons.is_empty() {
            payload["elevationReasons"] = json!(reasons);
            return next(FIRST_APPROVED, payload);
        }
        // What was a reason for the first of two still is one for the second.
        let mut all = self.0["elevation_reasons"].clone();
        let known = all.as_array_mut().ok_or_else(odd)?;
        for reason in reasons {
            if !known.iter().any(|known| known == reason) {
                known.push(reason.into());
            }
        }
        payload["elevationRequired"] = first.is_some().into();
        payload["elevationReasons"] = all;
        payload["elevationApprovedBy"] = json!(first.map(|_| approval.by));
        next(APPROVED, payload)
    }

    pub fn reject(
        &self,
        by: &str,
        reason: Option<&str>,
        at: &str,
    ) -> Result<Option<NewEvent>, Stop> {
        let words = [
            "Wallet Adjustment must be requested before rejection.",
            "Only a requested Wallet Adjustment can be rejected.",
        ];
        if self.is_decided("rejected", words)? {
            return Ok(None);
        }
        if self.text("requested_by") == Some(by) {
            return Err(conflict(
                "A Wallet Adjustment cannot be rejected by its requester.",
            ));
        }
        let payload = json!({
            "adjustmentId": self.0["adjustment_id"],
            "rejectedBy": by,
            "rejectedAt": at,
            "rejectionReason": reason,
        });
        next(REJECTED, payload)
    }

    /// Says that its entry is in the wallet, and what was available before and after it.
    pub fn post(
        &self,
        entry: &str,
        [before, after]: [i64; 2],
        at: &str,
    ) -> Result<Option<NewEvent>, Stop> {
        match self.status() {
            None => {
                return Err(conflict(
                    "Wallet Adjustment must be requested before posting.",
                ));
            }
            Some("posted") => return Ok(None),
            Some("approved") => {}
            Some(_) => return Err(conflict(NOT_APPROVED)),
        }
        let payload = json!({
            "adjustmentId": self.0["adjustment_id"],
            "ledgerEntryId": entry,
            "postedAt": at,
            "availableBalanceBefore": money::amount(before),
            "availableBalanceAfter": money::amount(after),
        });
        next(POSTED, payload)
    }

    /// Says that this other adjustment took it back, for who asked for that one.
    pub fn reverse(&self, reversal: &Self, at: &str) -> Result<Option<NewEvent>, Stop> {
        match self.status() {
            None => {
                return Err(conflict(
                    "Wallet Adjustment must be posted before reversal.",
                ));
            }
            Some("reversed") => return Ok(None),
            Some("posted") => {}
            Some(_) => return Err(conflict(NOT_POSTED)),
        }
        let payload = json!({
            "adjustmentId": self.0["adjustment_id"],
            "reversalAdjustmentId": reversal.0["adjustment_id"],
            "reversedBy": reversal.0["requested_by"],
            "reversedAt": at,
        });
        next(REVERSED, payload)
    }
}

pub const MISSING: &str = "Wallet Adjustment does not exist.";
pub const NOT_APPROVED: &str = "Only an approved Wallet Adjustment can be posted.";
pub const NOT_POSTED: &str = "Only a posted Wallet Adjustment can be reversed.";

/// `elevationReasonsFor`: why two people have to approve it.
pub fn elevation(is_high: bool, overdraws: bool, takes_back: bool) -> Vec<&'static str> {
    [
        (is_high, "high-value"),
        (overdraws, "negative-balance"),
        (takes_back, "reversal-after-settlement"),
    ]
    .into_iter()
    .filter_map(|(is_so, reason)| is_so.then_some(reason))
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rules::Rules;
    use chase_sets_policy_documents::reads::Policy as _;
    use chase_sets_projection_runner::js;

    const AT: &str = "2030-01-01T00:00:00.000Z";
    const ID: &str = "wad_0123456789abcdef0123456789";

    fn asked() -> Request<'static> {
        Request {
            id: ID,
            account: "acc_1",
            is_credit: false,
            cents: 1_250,
            reason: "fee-correction",
            explanation: None,
            evidence: &[],
            by: "usr_1",
            reverses: None,
        }
    }

    fn controls() -> Controls {
        Controls::of(&Rules::Controls.launch()).unwrap()
    }

    fn refusal<T>(told: Result<T, Stop>) -> Value {
        match told {
            Err(Stop::Refused(refused)) => {
                assert_eq!(refused.status, StatusCode::CONFLICT);
                refused.body["error"].clone()
            }
            Err(Stop::Failed(failed)) => panic!("{failed}"),
            Ok(_) => panic!("it was not refused"),
        }
    }

    /// The same one after what was decided, and the text of the event.
    fn after(held: &Adjustment, decided: Result<Option<NewEvent>, Stop>) -> (Adjustment, String) {
        let event = decided.unwrap().unwrap();
        let mut held = held.clone();
        held.apply(event.kind, &event.payload).unwrap();
        (held, js::stringify(&event.payload))
    }

    fn requested(asked: &Request<'_>) -> Adjustment {
        let event = asked.event(AT).map(Some);
        after(&Adjustment::default(), event).0
    }

    fn reversal() -> Adjustment {
        requested(&Request {
            id: "wad_2",
            by: "usr_9",
            reverses: Some(ID),
            ..asked()
        })
    }

    fn approval(controls: &Controls) -> Approval<'_> {
        Approval {
            by: "usr_2",
            is_own: false,
            controls,
            overdraws: false,
        }
    }

    #[test]
    fn one_goes_from_a_request_to_its_reversal() {
        let controls = controls();
        let event = asked().event(AT).map(Some);
        let (held, event) = after(&Adjustment::default(), event);
        assert_eq!(
            event,
            r#"{"adjustmentId":"wad_0123456789abcdef0123456789","targetAccountId":"acc_1","direction":"debit","amount":"12.50","currencyCode":"usd","reasonCode":"fee-correction","explanation":null,"evidenceReferences":[],"reversalOfAdjustmentId":null,"requestedBy":"usr_1","requestedAt":"2030-01-01T00:00:00.000Z","selfBenefiting":false}"#
        );
        assert_eq!(
            held.moved(),
            Ok(Moved {
                account: "acc_1",
                is_credit: false,
                cents: 1_250,
                reason: "fee-correction",
            })
        );

        let (held, event) = after(&held, held.approve(&approval(&controls), AT));
        assert_eq!(
            event,
            r#"{"adjustmentId":"wad_0123456789abcdef0123456789","approvedAt":"2030-01-01T00:00:00.000Z","controls":{"highValueCreditThresholdAmount":"500.00","highValueDebitThresholdAmount":"500.00","recentAuthMaxAgeMinutes":15},"createsOrIncreasesNegativeBalance":false,"reversalAfterFundsSettled":false,"approvedBy":"usr_2","elevationRequired":false,"elevationReasons":[],"elevationApprovedBy":null}"#
        );
        assert!(held.approve(&approval(&controls), AT).unwrap().is_none());

        let (held, event) = after(&held, held.post("led_1", [250, -1_000], AT));
        assert_eq!(
            event,
            r#"{"adjustmentId":"wad_0123456789abcdef0123456789","ledgerEntryId":"led_1","postedAt":"2030-01-01T00:00:00.000Z","availableBalanceBefore":"2.50","availableBalanceAfter":"-10.00"}"#
        );
        assert!(held.post("led_1", [0, 0], AT).unwrap().is_none());

        let reversal = reversal();
        let (held, event) = after(&held, held.reverse(&reversal, AT));
        assert_eq!(
            event,
            r#"{"adjustmentId":"wad_0123456789abcdef0123456789","reversalAdjustmentId":"wad_2","reversedBy":"usr_9","reversedAt":"2030-01-01T00:00:00.000Z"}"#
        );
        assert!(held.reverse(&reversal, AT).unwrap().is_none());
        assert_eq!(
            js::stringify(&held.told().unwrap()),
            r#"{"adjustment_id":"wad_0123456789abcdef0123456789","status":"reversed","target_account_id":"acc_1","display_reference":"WAD-23456789","direction":"debit","amount":"12.50","currency_code":"usd","reason_code":"fee-correction","explanation":null,"evidence_references":[],"reversal_of_adjustment_id":null,"reversed_by_adjustment_id":"wad_2","requested_by":"usr_1","requested_at":"2030-01-01T00:00:00.000Z","self_benefiting":false,"approved_by":"usr_2","approved_at":"2030-01-01T00:00:00.000Z","elevation_required":false,"elevation_reasons":[],"elevation_approved_by":null,"creates_or_increases_negative_balance":false,"reversal_after_funds_settled":false,"high_value_credit_threshold_amount":"500.00","high_value_debit_threshold_amount":"500.00","recent_auth_max_age_minutes":15,"rejected_by":null,"rejected_at":null,"rejection_reason":null,"posted_ledger_entry_id":"led_1","posted_at":"2030-01-01T00:00:00.000Z","available_balance_before":"2.50","available_balance_after":"-10.00","reversed_at":"2030-01-01T00:00:00.000Z","updated_at":"2030-01-01T00:00:00.000Z"}"#
        );
    }

    #[test]
    fn one_that_is_rejected_stays_so() {
        let held = requested(&asked());
        let (held, event) = after(&held, held.reject("usr_2", Some("No."), AT));
        assert_eq!(
            event,
            r#"{"adjustmentId":"wad_0123456789abcdef0123456789","rejectedBy":"usr_2","rejectedAt":"2030-01-01T00:00:00.000Z","rejectionReason":"No."}"#
        );
        assert!(held.reject("usr_2", None, AT).unwrap().is_none());
        let controls = controls();
        for (told, message) in [
            (
                held.approve(&approval(&controls), AT),
                "Only a requested Wallet Adjustment can be approved.",
            ),
            (held.post("led_1", [0, 0], AT), NOT_APPROVED),
            (held.reverse(&reversal(), AT), NOT_POSTED),
        ] {
            assert_eq!(refusal(told)["message"], message);
        }
    }

    #[test]
    fn nothing_is_decided_of_one_nobody_asked_for() {
        let (none, controls) = (Adjustment::default(), controls());
        for (told, message) in [
            (
                none.approve(&approval(&controls), AT),
                "Wallet Adjustment must be requested before approval.",
            ),
            (
                none.reject("usr_2", None, AT),
                "Wallet Adjustment must be requested before rejection.",
            ),
            (
                none.post("led_1", [0, 0], AT),
                "Wallet Adjustment must be requested before posting.",
            ),
            (
                none.reverse(&reversal(), AT),
                "Wallet Adjustment must be posted before reversal.",
            ),
        ] {
            assert_eq!(refusal(told)["message"], message);
        }
        assert_eq!(refusal(none.told())["message"], MISSING);
    }

    #[test]
    fn who_asks_for_one_does_not_decide_on_it() {
        let (held, controls) = (requested(&asked()), controls());
        let own = Approval {
            by: "usr_1",
            ..approval(&controls)
        };
        assert_eq!(
            refusal(held.approve(&own, AT))["message"],
            "A Wallet Adjustment cannot be approved by its requester."
        );
        assert_eq!(
            refusal(held.reject("usr_1", None, AT))["message"],
            "A Wallet Adjustment cannot be rejected by its requester."
        );
        // Nor does anybody of money that is their own.
        let of_own = Approval {
            is_own: true,
            ..approval(&controls)
        };
        let told = refusal(held.approve(&of_own, AT));
        assert_eq!(told["details"][0]["code"], "approver_account_blocked");
        // An earlier release let an operator ask for their own.
        let asked = asked().event(AT).map(|mut event| {
            event.payload["selfBenefiting"] = true.into();
            Some(event)
        });
        let held = after(&Adjustment::default(), asked).0;
        for approval in [approval(&controls), of_own] {
            let told = refusal(held.approve(&approval, AT));
            assert_eq!(told["details"][0]["code"], "self_benefiting_blocked");
        }
    }

    #[test]
    fn two_people_approve_what_matters_more() {
        let controls = controls();
        let evidence = ["a".to_owned()];
        for (cents, overdraws, reverses, reasons) in [
            (49_999, false, None, json!([])),
            (50_000, false, None, json!(["high-value"])),
            (1, true, None, json!(["negative-balance"])),
            (
                1,
                false,
                Some("wad_2"),
                json!(["reversal-after-settlement"]),
            ),
            (
                50_000,
                true,
                Some("wad_2"),
                json!([
                    "high-value",
                    "negative-balance",
                    "reversal-after-settlement"
                ]),
            ),
        ] {
            let held = requested(&Request {
                cents,
                reverses,
                evidence: &evidence,
                ..asked()
            });
            let by = |held: &Adjustment, by, overdraws| {
                let approval = Approval {
                    by,
                    overdraws,
                    ..approval(&controls)
                };
                held.approve(&approval, AT)
            };
            let (first, event) = after(&held, by(&held, "usr_2", overdraws));
            if reasons == json!([]) {
                assert_eq!(first.status(), Some("approved"));
                continue;
            }
            let event: Value = serde_json::from_str(&event).unwrap();
            assert_eq!(event["elevationReasons"], reasons);
            let row = first.clone().told().unwrap();
            assert_eq!(row["status"], "requested");
            assert_eq!(row["approved_by"], "usr_2");
            assert_eq!(row["elevation_required"], true);
            assert_eq!(row["elevation_approved_by"], Value::Null);
            assert_eq!(row["recent_auth_max_age_minutes"], 15);
            // The same person adds nothing, and who asked for it still approves nothing.
            assert!(by(&first, "usr_2", overdraws).unwrap().is_none());
            refusal(by(&first, "usr_1", overdraws));
            let (second, _) = after(&first, by(&first, "usr_3", overdraws));
            let row = second.told().unwrap();
            assert_eq!(row["status"], "approved");
            assert_eq!(row["approved_by"], "usr_2");
            assert_eq!(row["elevation_approved_by"], "usr_3");
            assert_eq!(row["elevation_reasons"], reasons);
        }
    }

    #[test]
    fn a_second_approval_keeps_the_reasons_of_the_first() {
        let controls = controls();
        let held = requested(&Request {
            cents: 50_000,
            ..asked()
        });
        let (first, _) = after(&held, held.approve(&approval(&controls), AT));
        // The balance fell since, and the threshold is higher now.
        let later = Controls {
            debit: 90_000,
            ..controls
        };
        let second = Approval {
            by: "usr_3",
            overdraws: true,
            ..approval(&later)
        };
        let (held, event) = after(&first, first.approve(&second, AT));
        assert_eq!(
            event,
            r#"{"adjustmentId":"wad_0123456789abcdef0123456789","approvedAt":"2030-01-01T00:00:00.000Z","controls":{"highValueCreditThresholdAmount":"500.00","highValueDebitThresholdAmount":"900.00","recentAuthMaxAgeMinutes":15},"createsOrIncreasesNegativeBalance":true,"reversalAfterFundsSettled":false,"approvedBy":"usr_2","elevationRequired":true,"elevationReasons":["high-value","negative-balance"],"elevationApprovedBy":"usr_3"}"#
        );
        assert!(held.overdraws());
        // One that is first approved may still be rejected, by either of them.
        let (held, _) = after(&first, first.reject("usr_2", None, AT));
        assert_eq!(held.status(), Some("rejected"));
    }

    #[test]
    fn a_reason_that_says_nothing_needs_words() {
        let other = |explanation| Request {
            reason: OTHER,
            explanation,
            ..asked()
        };
        assert_eq!(
            refusal(other(None).event(AT))["message"],
            "Wallet Adjustment reason 'other-with-required-detail' requires a free-text explanation."
        );
        assert!(other(Some("A.")).event(AT).is_ok());
    }

    #[test]
    fn an_event_nobody_here_writes_is_a_failure() {
        for (kind, payload) in [("a.b", json!({})), (REQUESTED, json!({}))] {
            let mut held = Adjustment::default();
            assert_eq!(held.apply(kind, &payload), Err(odd()));
        }
    }
}
