use super::*;
use serde_json::json;

const AT: &str = "2026-12-24T12:00:00.000Z";

/// The complete history of an order.
fn history<'a>(events: impl IntoIterator<Item = (&'a str, Value)>) -> Vec<Fact> {
    let fact = |((kind, payload), version): ((&str, Value), i64)| Fact {
        id: format!("evt_{version}"),
        stream: "ordering.order-ord_1".into(),
        version,
        position: version,
        kind: format!("ordering.order.{kind}"),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    };
    events.into_iter().zip(1..).map(fact).collect()
}

fn created() -> (&'static str, Value) {
    let order = json!({
        "orderId": "ord_1",
        "buyerAccountId": "acc_buyer",
        "shippingDestinationSnapshot": { "email": " buyer@example.test " },
        "reservationRequests": [{
            "reservationRequestId": "rsv_1",
            "inventoryItemId": "inv_1",
            "sellerAccountId": "acc_seller",
            "quantity": 2,
        }],
    });
    ("created", order)
}

fn held() -> (&'static str, Value) {
    let held = json!({ "orderId": "ord_1", "reservationRequestId": "rsv_1", "holdId": "hld_1" });
    ("reservation-confirmed", held)
}

fn waits() -> (&'static str, Value) {
    ("pending-payment-recorded", json!({ "orderId": "ord_1" }))
}

fn paid() -> (&'static str, Value) {
    let paid = json!({ "orderId": "ord_1" });
    ("ready-for-fulfillment-recorded", paid)
}

#[test]
fn an_order_that_waits_to_be_paid_is_cancelled_with_what_it_holds() {
    let cancelled = json!({
        "orderId": "ord_1",
        "cancelledAt": AT,
        "reason": "payment-deadline",
        "buyerEmail": "buyer@example.test",
        "buyerAccountId": "acc_buyer",
        "statusBeforeCancellation": "pending-payment",
        "reservationRequests": [{
            "reservationRequestId": "rsv_1",
            "inventoryItemId": "inv_1",
            "sellerAccountId": "acc_seller",
            "quantity": 2,
            "holdId": "hld_1",
            "status": "confirmed",
            "rejectionReason": null,
            "releasedAt": null,
        }],
    });
    let history = history([created(), held(), waits()]);
    assert_eq!(cancel(&history, AT), Ok(Some(cancelled)));
}

#[test]
fn no_other_order_is_cancelled() {
    let cancelled = || ("cancelled", json!({ "orderId": "ord_1" }));
    for events in [
        vec![created(), held()],
        vec![created(), held(), waits(), paid()],
        vec![created(), held(), waits(), cancelled()],
    ] {
        assert_eq!(cancel(&history(events), AT), Ok(None));
    }
    // What the incumbent's command throws on.
    let odd = ("renamed", json!({}));
    let nobody = (
        "created",
        json!({ "orderId": null, "reservationRequests": [] }),
    );
    for events in [vec![], vec![waits()], vec![created(), waits(), odd]] {
        assert_eq!(cancel(&history(events), AT), Err(Refused));
    }
    assert_eq!(cancel(&history([nobody, waits()]), AT), Err(Refused));
    let mut unreachable = created();
    unreachable.1["shippingDestinationSnapshot"]["email"] = 5.into();
    assert_eq!(cancel(&history([unreachable, waits()]), AT), Err(Refused));
}

#[test]
fn a_paid_order_whose_payment_was_lost_is_cancelled_with_what_was_packed() {
    let history = history([created(), held(), waits(), paid()]);
    let free = cancel_lost(&history, AT, None).unwrap().unwrap();
    assert_eq!(free["reason"], "payment-dispute-lost");
    assert_eq!(free["statusBeforeCancellation"], "ready-for-fulfillment");
    assert_eq!(free["cancelledAt"], AT);
    assert_eq!(free["reservationRequests"][0]["status"], "confirmed");
    assert!(free.get("packingStartedAt").is_none());
    let since = "2026-12-23T08:00:00.000Z";
    let mut packed = cancel_lost(&history, AT, Some(since)).unwrap().unwrap();
    let packing = packed.as_object_mut().unwrap().remove("packingStartedAt");
    assert_eq!(packing, Some(since.into()));
    assert_eq!(packed, free);
}

#[test]
fn an_order_that_is_not_paid_is_no_lost_one() {
    let cancelled = || ("cancelled", json!({ "orderId": "ord_1" }));
    let gone = history([created(), held(), waits(), paid(), cancelled()]);
    assert_eq!(cancel_lost(&gone, AT, None), Ok(None));
    for events in [vec![], vec![created(), held()], vec![created(), waits()]] {
        assert_eq!(cancel_lost(&history(events), AT, None), Err(Refused));
    }
}

#[test]
fn an_order_that_was_refunded_in_full_is_cancelled_as_a_support_case_would() {
    let paid = history([created(), held(), waits(), paid()]);
    let gone = cancel_refunded(&paid, AT).unwrap().unwrap();
    assert_eq!(gone["reason"], "support-cancel-order");
    assert_eq!(gone["statusBeforeCancellation"], "ready-for-fulfillment");
    assert_eq!(gone["cancelledAt"], AT);
    assert_eq!(gone["reservationRequests"][0]["status"], "confirmed");
    assert!(gone.get("packingStartedAt").is_none());
    // Its facts may say that it was not paid yet, which the incumbent's command accepts too.
    let early = cancel_refunded(&history([created(), waits()]), AT);
    let early = early.unwrap().unwrap();
    assert_eq!(early["statusBeforeCancellation"], "pending-payment");
    let cancelled = ("cancelled", json!({ "orderId": "ord_1" }));
    let again = history([created(), held(), waits(), self::paid(), cancelled]);
    assert_eq!(cancel_refunded(&again, AT), Ok(None));
    for events in [vec![], vec![waits()]] {
        assert_eq!(cancel_refunded(&history(events), AT), Err(Refused));
    }
}

/// The incumbent's, whose line ends depend on the checkout.
fn plain(source: &str) -> String {
    source.replace("\r\n", "\n")
}

/// FNV-1a, to notice when a text this was written from changes.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// This job must follow a change of any of these.
#[test]
fn what_this_was_written_from_has_not_changed() {
    let (from_start, to_end) = ("", "");
    let runtime: &[(&str, &str, u64)] = &[
        (
            "function normalizeSweepNow(",
            "type OrderRuntimeDeps",
            0x3729_9a77_a694_3cd2,
        ),
        (
            "const paymentDeadlineDeferralReasons",
            "type PaymentDeadlineSweepResult",
            0xe5e9_34a3_1c90_298c,
        ),
        (
            "    sweepBreachedPaymentDeadlines: async (",
            "    listPurchases: (",
            0x96e8_1f5c_dd02_b214,
        ),
    ];
    let limits: &[(&str, &str, u64)] = &[
        (
            "export async function releasePurchaseLimitClaimsForOrder(",
            "export type ReleasedPurchaseLimitClaim",
            0x840e_e060_77ff_f61d,
        ),
        (
            "export async function decrementPurchaseLimitUsage(",
            to_end,
            0x31ec_c202_1e5b_8acd,
        ),
    ];
    let list = (
        "type PaymentDeadlineCursor",
        "export type OrderPastPaymentDeadline",
        0x6e40_c9e9_a030_aeb3,
    );
    let command = (
        "    case \"CancelOrder\":",
        "    case \"MarkReadyForFulfillment\":",
        0xea4f_348f_1cdd_95a3,
    );
    let worker = (from_start, to_end, 0x30da_226d_c8ea_f74f);
    let together = (
        "  const cancelOrderAndReleaseLimits = (",
        "  const sellerCapacityAggregate =",
        0x2c84_f525_d46f_1cd0,
    );
    let coverage = (
        "    async readLostPaymentCoverage(",
        "    async readOrderRefundedInFull(",
        0xd684_5d4c_aed1_2cd4,
    );
    let refunded = (
        "    async readOrderRefundedInFull(",
        "    submitDisputeEvidence:",
        0x66ce_9cc9_8503_4c4e,
    );
    let in_full = (
        "export function isOrderRefundedInFull(",
        "function assertRefundOrdersBelongToPayment(",
        0x16c0_fa9e_9b9c_e2b0,
    );
    let answer = (
        "export function paymentDisputeAnswer(",
        to_end,
        0x946d_e999_10db_936f,
    );
    let left = (
        "export function amountNotReturnedByLostDisputes(",
        "function normalizePaymentDisputeEvidenceSummary(",
        0x3ff0_99f0_7bea_ee67,
    );
    for (source, parts) in [
        (include_str!("../../runtime.ts"), runtime),
        (include_str!("../../runtime.ts"), &[together]),
        (
            include_str!("../../lost-dispute-cancellation.ts"),
            &[(from_start, to_end, 0x65be_a157_cf5f_701e)],
        ),
        (
            include_str!("../../refunded-order-cancellation.ts"),
            &[(from_start, to_end, 0xb8a9_621e_a252_5b49)],
        ),
        (
            include_str!("../../../../../../payments/features/payments/api/runtime.ts"),
            &[coverage, refunded],
        ),
        (
            include_str!(
                "../../../../../../payments/features/payments/api/payment-dispute-read.ts"
            ),
            &[answer],
        ),
        (
            include_str!("../../../../../../payments/features/payments/domain/domain.ts"),
            &[left, in_full],
        ),
        (include_str!("../../purchase-limits.ts"), limits),
        (include_str!("../../../read-model/queries.ts"), &[list]),
        (include_str!("../../../domain/domain.ts"), &[command]),
        (
            include_str!("../../../../../support/runtime-support/worker-jobs.ts"),
            &[worker],
        ),
    ] {
        let source = plain(source);
        for (from, until, hash) in parts {
            let start = source.find(from).expect(from);
            let part = &source[start..];
            let end = match *until {
                "" => part.len(),
                until => part.find(until).expect(until),
            };
            assert_eq!(fnv(&part[..end]), *hash, "{from}");
        }
    }
}

#[cfg(feature = "native-postgres")]
mod sql {
    use super::plain;
    use crate::postgres::*;
    use chase_sets_payments_payment_outcome_runner::postgres::{
        ANSWERED,
        BeforeDeadline::{self, *},
        Unverified::{self, *},
    };
    use std::time::{Duration, Instant};

    /// A statement without its spaces and without the types it names for its parameters,
    /// which the incumbent leaves to its driver.
    fn bare(statement: &str) -> String {
        let types = ["::text::timestamptz", "::text::date", "::int"];
        let bare = statement.split_whitespace().collect::<String>();
        let bare = types
            .iter()
            .fold(bare, |bare, named| bare.replace(named, ""));
        bare.replace("::timestamptz", "").replace("::date", "")
    }

    #[test]
    fn the_orders_are_the_incumbent_s_and_so_is_what_they_give_back() {
        let queries = bare(&plain(include_str!("../../../read-model/queries.ts")));
        let select = queries
            .split_once("pastDeadlineCandidateSelect=`")
            .unwrap()
            .1;
        let select = select.split_once('`').unwrap().0;
        for statement in [LIST, STILL] {
            let statement = bare(statement);
            let rest = statement.strip_prefix(select).unwrap();
            let own = format!("`${{pastDeadlineCandidateSelect}}{rest}`");
            assert!(queries.contains(&own), "{rest}");
        }

        let limits = plain(include_str!("../../purchase-limits.ts"));
        assert!(
            limits.contains(
                &GIVE_BACK
                    .replace("::text::date", "::date")
                    .replace("::int", "")
            )
        );
        let (sets, _) = RELEASE.split_once("FROM").unwrap();
        assert!(limits.contains(sets.replace(" AS claim", "").trim_end()));
        let runtime = plain(include_str!("../../runtime.ts"));
        assert!(runtime.contains("PAYMENT_DEADLINE_PASS_BUDGET_MS = 30_000;"));
        assert_eq!(STARTING, Duration::from_secs(30));
        assert!(runtime.contains("OPEN_PAYMENT_RECHECK_MS = 15 * 60 * 1000;"));
        assert_eq!(RECHECK, Duration::from_secs(15 * 60));
        for reason in [
            NOT_APPLIED,
            NOT_RECEIVED,
            NOT_RECORDED,
            OPEN,
            UNREACHABLE,
            UNVERIFIED,
        ] {
            assert!(
                runtime.contains(&format!("\n  \"{reason}\",\n")),
                "{reason}"
            );
        }
    }

    #[test]
    fn the_lost_orders_are_the_incumbent_s() {
        let own = plain(include_str!("../../lost-dispute-cancellation.ts"));
        let text = bare(&own);
        let select = text.split_once("candidateSql=`").unwrap().1;
        let select = select.split_once('`').unwrap().0;
        let group = text.split_once("candidateGroupSql=`").unwrap().1;
        let group = group.split_once('`').unwrap().0;
        // The buyer comes with it here.
        for (statement, ours) in [
            (
                LOST,
                "${candidateSql}AND($3::textISNULLORpage.order_id>$3)${candidateGroupSql}ORDERBYpage.order_idLIMIT$4",
            ),
            (
                CANDIDATE,
                "${candidateSql}ANDpage.order_id=$3${candidateGroupSql}",
            ),
        ] {
            assert!(text.contains(ours), "{ours}");
            let theirs = ours
                .replace("${candidateSql}", select)
                .replace("${candidateGroupSql}", group);
            let statement = bare(statement);
            assert_eq!(statement.replace(",page.buyer_account_id", ""), theirs);
        }
        assert!(own.contains("SETTLE_MS = 5 * 60 * 1000;"));
        assert_eq!(SETTLE_MS, 5 * 60 * 1000);
        assert!(own.contains(&format!("params.limit ?? {BATCH};")));
        let schedule = LostDisputes::SCHEDULE;
        assert!(schedule.valid() && !FURTHER.contains(&schedule.target));
        let worker = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
        assert!(worker.contains(&format!("(\"{}\", 300_000,", schedule.name)));
        for code in [KEPT, UNCLEAR] {
            let words = code.split('-').collect::<Vec<_>>();
            let word = |word: &&str| (2..=20).contains(&word.len());
            assert!((2..=4).contains(&words.len()) && words.iter().all(word));
        }
    }

    #[test]
    fn the_refunded_orders_are_the_incumbent_s() {
        let own = plain(include_str!("../../refunded-order-cancellation.ts"));
        let text = bare(&own);
        let select = text.split_once("candidateSql=`").unwrap().1;
        let select = select.split_once('`').unwrap().0;
        // The buyer comes with it here.
        for (statement, ours) in [
            (
                REFUNDED_ORDERS,
                "${candidateSql}AND($2::textISNULLORpage.order_id>$2)GROUPBYpage.order_idORDERBYpage.order_idLIMIT$3",
            ),
            (
                REFUNDED_ORDER,
                "${candidateSql}ANDpage.order_id=$2GROUPBYpage.order_id",
            ),
        ] {
            assert!(text.contains(&format!("`{ours}`")), "{ours}");
            let theirs = ours.replace("${candidateSql}", select);
            let statement = bare(statement);
            assert_eq!(statement.replace(",page.buyer_account_id", ""), theirs);
        }
        assert!(own.contains("SETTLE_MS = 60_000;"));
        assert_eq!(REFUND_SETTLE_MS, 60_000);
        assert!(own.contains(&format!("params.limit ?? {BATCH};")));
        assert!(own.contains("reason: SUPPORT_CANCEL_ORDER_REASON }"));
        let reaction = include_str!(
            "../../../integrations/support-cancellation/support-cancellation-reaction.ts"
        );
        let reason = format!("SUPPORT_CANCEL_ORDER_REASON = \"{}\";", crate::REFUNDED);
        assert!(reaction.contains(&reason));
        let schedule = RefundedOrders::SCHEDULE;
        assert!(schedule.valid() && !FURTHER.contains(&schedule.target));
        let worker = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
        assert!(worker.contains(&format!("(\"{}\", 60_000,", schedule.name)));
    }

    #[test]
    fn the_first_outcome_is_named_as_the_worker_reads_its_setting() {
        assert!(is_utc_time("2027-01-15T00:00:00.000Z"));
        for odd in [
            "",
            "2027-01-15",
            "2027-01-15T00:00:00Z",
            "2027-01-15T00:00:00.000+00:00",
            "2027-02-30T00:00:00.000Z",
            " 2027-01-15T00:00:00.000Z",
        ] {
            assert!(!is_utc_time(odd), "{odd}");
        }
    }

    #[test]
    fn the_schedule_is_the_incumbent_s_and_the_last_order_has_its_time() {
        let schedule = PaymentDeadlines::SCHEDULE;
        assert!(schedule.valid() && !FURTHER.contains(&schedule.target));
        let worker = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
        assert!(worker.contains(&format!("\"{}\"", schedule.name)));
        assert!(worker.contains(&format!("{{ limit: {BATCH}, ")));
        assert!(STARTING + chase_sets_stripe::LIMIT < ANSWERED);
        assert!(ANSWERED < schedule.pass_timeout);
    }

    #[test]
    fn an_order_is_given_up_only_when_nothing_was_or_can_be_captured() {
        let any = |found: Result<BeforeDeadline, Unverified>| unpaid(found);
        assert_eq!(any(Ok(NotCaptured)), Ok(()));
        for (found, code) in [
            (Ok(Captured), NOT_RECEIVED),
            (Ok(CaptureNotRecorded), NOT_RECORDED),
            (Ok(StillOpen), OPEN),
            (Ok(Unreachable), UNREACHABLE),
            (Err(Unclear("missing-at-stripe")), "missing-at-stripe"),
            (Err(Unasked), TIME_SPENT),
        ] {
            assert_eq!(any(found), Err(code));
            // Without this the worker takes a whole pass for one that failed (`JOB_FAILURE`).
            let words: Vec<_> = code.split('-').collect();
            let word = |word: &&str| {
                (2..=20).contains(&word.len()) && word.bytes().all(|of| of.is_ascii_lowercase())
            };
            let legible = (2..=4).contains(&words.len()) && words.iter().all(word);
            assert!(legible, "{code}");
        }
    }

    #[test]
    fn an_order_whose_payment_is_open_is_left_alone_until_something_changes() {
        let order = |payment: Option<&str>, deadline: &str| Order {
            id: "ord_1".into(),
            buyer: "acc_buyer".into(),
            payment: payment.map(str::to_owned),
            deadline: deadline.into(),
            captured: false,
        };
        let own = order(Some("pay_1"), "soon");
        let now = Instant::now();
        let mut open = OpenPayments::default();
        assert!(!open.left(&own, now));
        open.leave(&own, now);
        let last = now + RECHECK - Duration::from_millis(1);
        assert!(open.left(&own, last));
        assert!(!open.left(&order(Some("pay_2"), "soon"), last));
        assert!(!open.left(&order(Some("pay_1"), "later"), last));
        assert!(!open.left(&order(None, "soon"), last));
        assert!(!open.left(&own, now + RECHECK));
    }
}
