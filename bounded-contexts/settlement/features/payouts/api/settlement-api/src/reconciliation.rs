//! Wallet adjustments whose money did not move as they say: `wallet-adjustment-reconciliation.ts`.

use crate::money;
use chase_sets_api_mounts::Page;
use chase_sets_event_store::{DbError, Row, Session, Type, column, now};
use serde_json::{Value, json};

/// One more than a page, so it is known whether there are more. An age is counted from the whole
/// second, and a time is written as JavaScript writes a `Date`.
const PAGE: &str = "SELECT page.adjustment_id, page.target_account_id, page.status, \
    CASE WHEN page.status = 'approved' AND date_trunc('second', page.approved_at) < $3::timestamptz - interval '30 minutes' \
            THEN to_char(page.approved_at AT TIME ZONE 'UTC', 'Dy Mon DD YYYY HH24:MI:SS') \
        WHEN page.status = 'requested' AND date_trunc('second', page.requested_at) < $3::timestamptz - interval '48 hours' \
            THEN to_char(page.requested_at AT TIME ZONE 'UTC', 'Dy Mon DD YYYY HH24:MI:SS') END, \
    page.posted_ledger_entry_id, \
    EXISTS (SELECT 1 FROM settlement_ledger_entry_pages WHERE ledger_entry_id = page.posted_ledger_entry_id), \
    EXISTS (SELECT 1 FROM settlement_wallet_adjustment_pages AS twin WHERE twin.posted_ledger_entry_id = page.posted_ledger_entry_id AND twin.adjustment_id <> page.adjustment_id), \
    page.direction, page.amount::text, page.available_balance_before::text, page.available_balance_after::text, \
    page.reversed_by_adjustment_id, reversal.adjustment_id IS NOT NULL, \
    COALESCE(reversal.status = 'posted' AND reversal.reversal_of_adjustment_id = page.adjustment_id AND reversal.direction <> page.direction \
        AND reversal.amount = page.amount AND reversal.currency_code = page.currency_code, FALSE), \
    page.reversal_of_adjustment_id, COALESCE(original.reversed_by_adjustment_id = page.adjustment_id, FALSE), \
    COALESCE(page.reversal_of_adjustment_id IN (SELECT reversal_of_adjustment_id FROM settlement_wallet_adjustment_pages WHERE reversal_of_adjustment_id IS NOT NULL \
        GROUP BY reversal_of_adjustment_id HAVING COUNT(*) > 1), FALSE) \
    FROM (SELECT * FROM settlement_wallet_adjustment_pages ORDER BY updated_at DESC, adjustment_id DESC LIMIT $1 + 1 OFFSET $2) AS page \
    LEFT JOIN settlement_wallet_adjustment_pages AS reversal ON reversal.adjustment_id = page.reversed_by_adjustment_id \
    LEFT JOIN settlement_wallet_adjustment_pages AS original ON original.adjustment_id = page.reversal_of_adjustment_id \
    ORDER BY page.updated_at DESC, page.adjustment_id DESC";

/// An adjustment, and what there is of the entries and adjustments it names.
#[derive(Clone, Debug)]
struct Adjustment {
    id: String,
    account: String,
    status: String,
    /// Since when it has waited too long for its approval or its posting.
    waiting: Option<String>,
    entry: Option<String>,
    has_entry: bool,
    shares_entry: bool,
    direction: String,
    amount: String,
    before: Option<String>,
    after: Option<String>,
    reversed_by: Option<String>,
    has_reversal: bool,
    is_reversal_right: bool,
    reverses: Option<String>,
    is_linked_back: bool,
    shares_original: bool,
}

impl Adjustment {
    fn of(row: &Row) -> Result<Self, DbError> {
        Ok(Self {
            id: column(row, 0)?,
            account: column(row, 1)?,
            status: column(row, 2)?,
            waiting: column(row, 3)?,
            entry: column(row, 4)?,
            has_entry: column(row, 5)?,
            shares_entry: column(row, 6)?,
            direction: column(row, 7)?,
            amount: column(row, 8)?,
            before: column(row, 9)?,
            after: column(row, 10)?,
            reversed_by: column(row, 11)?,
            has_reversal: column(row, 12)?,
            is_reversal_right: column(row, 13)?,
            reverses: column(row, 14)?,
            is_linked_back: column(row, 15)?,
            shares_original: column(row, 16)?,
        })
    }

    /// `evaluateWalletAdjustmentReconciliation` of one row, in its order.
    fn findings(&self) -> Result<Vec<Value>, DbError> {
        let mut found = Vec::new();
        let mut find = |finding: &Finding, message: String| {
            found.push(json!({
                "code": finding.code,
                "severity": finding.severity,
                "adjustmentId": self.id,
                "targetAccountId": self.account,
                "message": message,
                "remediation": finding.remediation,
            }));
        };
        if let Some(since) = &self.waiting {
            let since = format!("{since} GMT+0000 (Coordinated Universal Time)");
            if self.status == "approved" {
                find(
                    &NOT_POSTED,
                    format!("Approved {since} but still not posted after 30 minutes."),
                );
            } else {
                find(
                    &STALE,
                    format!(
                        "Requested {since} but still awaiting approval or rejection after 48 hours."
                    ),
                );
            }
        }
        if matches!(self.status.as_str(), "posted" | "reversed") {
            if let Some(entry) = &self.entry {
                if !self.has_entry {
                    find(
                        &NO_ENTRY,
                        format!(
                            "Status is '{}' with posted_ledger_entry_id '{entry}' but no matching wallet ledger entry exists.",
                            self.status
                        ),
                    );
                }
                if self.shares_entry {
                    find(
                        &SHARED_ENTRY,
                        format!(
                            "posted_ledger_entry_id '{entry}' is referenced by more than one Wallet Adjustment."
                        ),
                    );
                }
            }
            if let (Some(before), Some(after)) = (&self.before, &self.after) {
                let sign = if self.direction == "credit" { "" } else { "-" };
                let expected = format!("{sign}{}", self.amount);
                let moved = money::stored(after)? - money::stored(before)?;
                if money::stored(&expected)? != moved {
                    find(
                        &WRONG_DELTA,
                        format!(
                            "Expected balance delta {expected} ({} {}) does not match recorded delta {} ({before} -> {after}).",
                            self.direction,
                            self.amount,
                            money::amount(moved)
                        ),
                    );
                }
            }
        }
        if self.status == "reversed" {
            match &self.reversed_by {
                Some(reversal) if self.has_reversal => {
                    if !self.is_reversal_right {
                        find(
                            &REVERSAL,
                            format!(
                                "Linked reversal '{reversal}' does not match the expected opposite-direction, same-amount, back-referenced posting."
                            ),
                        );
                    }
                }
                _ => find(
                    &REVERSAL,
                    "Status is 'reversed' but its linked reversal adjustment could not be found."
                        .into(),
                ),
            }
        }
        if let Some(original) = &self.reverses {
            if !self.is_linked_back {
                find(
                    &REVERSAL,
                    format!(
                        "Reverses '{original}' but that adjustment does not link back to this reversal."
                    ),
                );
            }
            if self.shares_original {
                find(
                    &REVERSAL,
                    format!(
                        "Original adjustment '{original}' is claimed as reversed by more than one adjustment."
                    ),
                );
            }
        }
        Ok(found)
    }
}

struct Finding {
    code: &'static str,
    severity: &'static str,
    remediation: &'static str,
}

const NOT_POSTED: Finding = Finding {
    code: "approved-not-posted",
    severity: "high",
    remediation: "Resume posting through POST /wallet-adjustments/:id/approve (idempotent) or the incomplete-adjustment sweep. Never post the ledger entry by hand.",
};
const NO_ENTRY: Finding = Finding {
    code: "posted-without-ledger-entry",
    severity: "critical",
    remediation: "Escalate immediately: a posted adjustment has no matching ledger entry. Do not create a manual ledger row; investigate the posting path per the money-operations runbook before any further action on this adjustment.",
};
const SHARED_ENTRY: Finding = Finding {
    code: "duplicate-ledger-linkage",
    severity: "critical",
    remediation: "Escalate immediately: more than one adjustment references the same ledger entry. Investigate before taking any further action on either adjustment.",
};
const WRONG_DELTA: Finding = Finding {
    code: "unexpected-balance-delta",
    severity: "critical",
    remediation: "Escalate immediately: the recorded before/after balance does not match the posted amount and direction. Do not adjust the balance manually; investigate the posting path.",
};
const STALE: Finding = Finding {
    code: "stale-pending-approval",
    severity: "medium",
    remediation: "Route to a second authorized approver for approval or rejection. A request left pending indefinitely is itself a control gap.",
};
const REVERSAL: Finding = Finding {
    code: "reversal-mismatch",
    severity: "high",
    remediation: "Investigate the reversal linkage before taking further action. Do not post a second reversal without first confirming the linked reversal did not already complete.",
};

/// `GET /wallet-adjustments/reconciliation`: the adjustments that changed last, a page at a time.
pub async fn report(db: &mut Session, page: Page) -> Result<Value, DbError> {
    let rows = db
        .query(
            PAGE,
            &[
                (&page.limit, Type::INT8),
                (&page.offset, Type::INT8),
                (&now(), Type::TEXT),
            ],
        )
        .await?;
    let limit = usize::try_from(page.limit).map_err(|_| DbError::Column)?;
    let scanned = &rows[..rows.len().min(limit)];
    let mut findings = Vec::new();
    for row in scanned {
        findings.append(&mut Adjustment::of(row)?.findings()?);
    }
    Ok(json!({
        "findings": findings,
        "scanned": scanned.len(),
        "hasMore": rows.len() > limit,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn posted() -> Adjustment {
        Adjustment {
            id: "wad_1".into(),
            account: "acc_1".into(),
            status: "posted".into(),
            waiting: None,
            entry: Some("led_1".into()),
            has_entry: true,
            shares_entry: false,
            direction: "credit".into(),
            amount: "5.00".into(),
            before: Some("1.00".into()),
            after: Some("6.00".into()),
            reversed_by: None,
            has_reversal: false,
            is_reversal_right: false,
            reverses: None,
            is_linked_back: false,
            shares_original: false,
        }
    }

    fn told(adjustment: &Adjustment) -> Vec<(String, String)> {
        let findings = adjustment.findings().unwrap();
        let text = |finding: &Value, key: &str| finding[key].as_str().unwrap().to_owned();
        findings
            .iter()
            .map(|finding| (text(finding, "code"), text(finding, "message")))
            .collect()
    }

    #[test]
    fn an_adjustment_in_order_is_no_finding() {
        assert_eq!(told(&posted()), []);
        let debit = Adjustment {
            direction: "debit".into(),
            before: Some("1.00".into()),
            after: Some("-4.00".into()),
            ..posted()
        };
        assert_eq!(told(&debit), []);
        let reversed = Adjustment {
            status: "reversed".into(),
            reversed_by: Some("wad_2".into()),
            has_reversal: true,
            is_reversal_right: true,
            ..posted()
        };
        assert_eq!(told(&reversed), []);
        let reversal = Adjustment {
            reverses: Some("wad_0".into()),
            is_linked_back: true,
            ..posted()
        };
        assert_eq!(told(&reversal), []);
        // Nothing is said of the money of one that has not moved any.
        let requested = Adjustment {
            status: "requested".into(),
            has_entry: false,
            after: Some("9.00".into()),
            ..posted()
        };
        assert_eq!(told(&requested), []);
    }

    #[test]
    fn everything_wrong_with_one_adjustment_is_found_in_order() {
        let wrong = Adjustment {
            status: "reversed".into(),
            has_entry: false,
            shares_entry: true,
            direction: "debit".into(),
            after: Some("1.50".into()),
            reversed_by: Some("wad_2".into()),
            reverses: Some("wad_0".into()),
            shares_original: true,
            ..posted()
        };
        let missing = "Status is 'reversed' but its linked reversal adjustment could not be found.";
        let one = |code: &str, message: &str| (code.to_owned(), message.to_owned());
        assert_eq!(
            told(&wrong),
            [
                one(
                    "posted-without-ledger-entry",
                    "Status is 'reversed' with posted_ledger_entry_id 'led_1' but no matching wallet ledger entry exists."
                ),
                one(
                    "duplicate-ledger-linkage",
                    "posted_ledger_entry_id 'led_1' is referenced by more than one Wallet Adjustment."
                ),
                one(
                    "unexpected-balance-delta",
                    "Expected balance delta -5.00 (debit 5.00) does not match recorded delta 0.50 (1.00 -> 1.50)."
                ),
                one("reversal-mismatch", missing),
                one(
                    "reversal-mismatch",
                    "Reverses 'wad_0' but that adjustment does not link back to this reversal."
                ),
                one(
                    "reversal-mismatch",
                    "Original adjustment 'wad_0' is claimed as reversed by more than one adjustment."
                ),
            ]
        );
        let unlike = Adjustment {
            has_reversal: true,
            ..wrong.clone()
        };
        assert_eq!(
            told(&unlike)[3].1,
            "Linked reversal 'wad_2' does not match the expected opposite-direction, same-amount, back-referenced posting."
        );
        let unnamed = Adjustment {
            reversed_by: None,
            has_reversal: true,
            ..wrong
        };
        assert_eq!(told(&unnamed)[3].1, missing);
    }

    #[test]
    fn one_that_waits_too_long_says_since_when() {
        let waiting = |status: &str| Adjustment {
            status: status.into(),
            waiting: Some("Tue Dec 01 2026 00:00:00".into()),
            ..posted()
        };
        let since = "Tue Dec 01 2026 00:00:00 GMT+0000 (Coordinated Universal Time)";
        assert_eq!(
            told(&waiting("approved")),
            [(
                "approved-not-posted".to_owned(),
                format!("Approved {since} but still not posted after 30 minutes.")
            )]
        );
        assert_eq!(
            told(&waiting("requested")),
            [(
                "stale-pending-approval".to_owned(),
                format!(
                    "Requested {since} but still awaiting approval or rejection after 48 hours."
                )
            )]
        );
    }
}
