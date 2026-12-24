use super::*;

fn found(wallets: &str, payouts: &str, available: i64) -> (String, String, String, &'static str) {
    let found = reconcile(wallets, payouts, available).unwrap();
    assert_eq!(found.tolerance, "1.00");
    let status = found.status();
    (found.available, found.obligation, found.drift, status)
}

#[test]
fn a_shortfall_beyond_the_tolerance_is_an_alarm() {
    for (wallets, payouts, available, held, obligation, drift, status) in [
        ("100.00", "50.00", 15_000, "150.00", "150.00", "0.00", "ok"),
        ("100.00", "50.00", 20_000, "200.00", "150.00", "50.00", "ok"),
        // A whole tolerance short is still within it.
        ("100.00", "50.00", 14_900, "149.00", "150.00", "-1.00", "ok"),
        (
            "100.00",
            "50.00",
            14_899,
            "148.99",
            "150.00",
            "-1.01",
            "shortfall-alarm",
        ),
        // Sellers may owe the platform, and Stripe may hold less than nothing.
        ("-20.05", "0.00", 0, "0.00", "-20.05", "20.05", "ok"),
        (
            "0.00",
            "0.00",
            -101,
            "-1.01",
            "0.00",
            "-1.01",
            "shortfall-alarm",
        ),
        ("0.00", "0.00", -5, "-0.05", "0.00", "-0.05", "ok"),
    ] {
        let expected = (held.into(), obligation.into(), drift.into(), status);
        assert_eq!(found(wallets, payouts, available), expected);
    }
}

#[test]
fn an_amount_the_incumbent_refuses_gives_nothing() {
    let most = "9999999999.99";
    assert_eq!(found(most, "0.00", LARGEST - TOLERANCE).3, "ok");
    for (wallets, payouts, available) in [
        // The largest balance has no room for the tolerance.
        (most, "0.00", LARGEST),
        ("10000000000.00", "0.00", 0),
        (most, "0.01", 0),
        (most, "0.00", -1),
        ("0.00", "0.00", LARGEST + 1),
        ("0.00", "0.00", i64::MIN),
        ("99999999999999999999.00", "0.00", 0),
        ("NaN", "0.00", 0),
        ("Infinity", "0.00", 0),
        ("", "0.00", 0),
        ("1", "0.00", 0),
        ("1.0", "0.00", 0),
        ("1.000", "0.00", 0),
        ("--1.00", "0.00", 0),
        ("1.+1", "0.00", 0),
        (".00", "0.00", 0),
    ] {
        let none = reconcile(wallets, payouts, available);
        assert_eq!(none, None, "{wallets} {payouts} {available}");
    }
}

#[test]
fn the_limits_are_the_incumbent_s() {
    let money = include_str!("../../../../../../../contracts/primitives/money.ts");
    assert!(money.contains(&format!("\"{}\"", amount(LARGEST))));
    let incumbent = include_str!("../../../read-model/liability-reconciliation.ts");
    let tolerance = amount(TOLERANCE);
    assert!(incumbent.contains(&format!("TOLERANCE_AMOUNT = \"{tolerance}\";")));
    assert!(incumbent.contains("> 0 ? \"shortfall-alarm\" : \"ok\";"));
}

#[cfg(feature = "native-postgres")]
mod sql {
    use crate::postgres::*;
    use chase_sets_projection_runner::postgres::job::Job;

    /// The statements are the incumbent's own but for the casts that carry a
    /// numeric or a time as text.
    #[test]
    fn the_statements_are_the_incumbent_s() {
        let incumbent =
            include_str!("../../../read-model/liability-reconciliation.ts").replace("\r\n", "\n");
        assert!(incumbent.contains(SNAPSHOT));
        let untyped = ["numeric", "timestamptz"]
            .iter()
            .fold(RECORD.to_owned(), |sql, kind| {
                sql.replace(&format!("::text::{kind}"), "")
            });
        assert!(incumbent.contains(&untyped));
        assert!(include_str!("../../runtime.ts").contains("createId(\"rec\")"));
    }

    #[test]
    fn the_schedule_is_the_incumbent_s_and_waits_for_stripe() {
        let schedule = LiabilityReconciliation::SCHEDULE;
        assert!(schedule.valid());
        let worker = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
        assert!(worker.contains(&format!("\"{}\",", schedule.name)));
        assert!(worker.contains("return result.status === \"shortfall-alarm\" ? 1 : 0;"));
        let logged = crate::reconcile("250.00", "0.00", 24_899)
            .unwrap()
            .amounts();
        assert_eq!(logged.len(), worker.matches("Amount: result.").count());
        for (name, _) in &logged {
            assert!(worker.contains(&format!("{name}: result.{name},")));
        }
        let values: Vec<_> = logged.iter().map(|(_, amount)| amount.as_str()).collect();
        assert_eq!(values, ["250.00", "248.99", "-1.01"]);
        let call = chase_sets_stripe::LIMIT.as_secs();
        assert!(call < u64::from(schedule.idle_transaction_seconds.get()));
        // The shared job runner starts no item once half of the pass has gone.
        assert!(call < schedule.pass_timeout.as_secs() / 2);
    }
}
