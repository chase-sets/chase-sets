use super::*;

fn compared(trades: &str, ledger: &str) -> (String, Option<String>, &'static str) {
    let Comparison {
        delta,
        ratio,
        status,
    } = compare(trades, ledger).unwrap();
    (delta, ratio, status)
}

#[test]
fn a_ledger_inside_the_band_is_ok() {
    for (trades, ledger, delta, ratio, status) in [
        // The incumbent's own cases.
        ("1000.00", "950.00", "50.00", "0.0500", "ok"),
        ("1000.00", "1000.00", "0.00", "0.0000", "ok"),
        ("1000.00", "1000.01", "-0.01", "-0.0000", "drift-alarm"),
        ("1000.00", "590.00", "410.00", "0.4100", "drift-alarm"),
        ("1000.00", "600.00", "400.00", "0.4000", "ok"),
        ("100.00", "59.99", "40.01", "0.4001", "drift-alarm"),
        // Exact ties round away from zero.
        ("32.00", "31.00", "1.00", "0.0313", "ok"),
        ("32.00", "33.00", "-1.00", "-0.0313", "drift-alarm"),
        // The amounts' own difference is a double's.
        ("0.30", "0.10", "0.20", "0.6667", "drift-alarm"),
        ("-10.00", "-9.00", "-1.00", "0.1000", "ok"),
        (
            "999999999999.99",
            "0.00",
            "999999999999.99",
            "1.0000",
            "drift-alarm",
        ),
        ("NaN", "1.00", "NaN", "NaN", "ok"),
    ] {
        let expected = (delta.into(), Some(ratio.into()), status);
        assert_eq!(compared(trades, ledger), expected, "{trades} {ledger}");
    }
}

#[test]
fn a_month_without_trades_has_no_ratio() {
    let none = |delta: &str, status| (delta.to_owned(), None, status);
    assert_eq!(compared("0.00", "0.00"), none("0.00", "ok"));
    assert_eq!(compared("0.00", "10.00"), none("-10.00", "drift-alarm"));
    assert_eq!(compare("", "0.00"), None);
}

#[test]
fn the_band_is_the_incumbent_s() {
    let policy = include_str!("../../reconciliation-policy.ts");
    assert!(policy.contains(&format!("maxLedgerOverGmvRatio: {MAX_LEDGER_OVER_GMV},")));
    assert!(policy.contains(&format!("maxUndershootRatio: {MAX_UNDERSHOOT},")));
}

#[cfg(feature = "native-postgres")]
mod sql {
    use crate::postgres::*;
    use chase_sets_projection_runner::postgres::job::Job;

    fn normal(text: &str) -> String {
        text.replace("\r\n", "\n")
    }

    /// The statements are the incumbents' own but for the casts that carry a
    /// numeric or a time as text.
    #[test]
    fn the_statements_are_the_incumbents() {
        let ours = |sql: &str| sql.replace("::numeric(14, 2)::text", "::numeric(14, 2)");
        let pricing = normal(include_str!(
            "../../../../../../pricing/features/market-rollups/read-model/platform-queries.ts"
        ));
        assert!(pricing.contains(&ours(TRADES)));
        let settlement = normal(include_str!(
            "../../../../../../settlement/features/wallets/read-model/queries.ts"
        ));
        assert!(settlement.contains(&ours(LEDGER)));
        let record = normal(include_str!("../../ops-queries.ts"));
        let untyped = ["numeric", "timestamptz"]
            .iter()
            .fold(RECORD.to_owned(), |sql, kind| {
                sql.replace(&format!("::text::{kind}"), "")
            });
        assert!(record.contains(&untyped));
        assert!(record.contains("createId(\"gmvrec\")"));
    }

    #[test]
    fn the_schedule_is_the_incumbent_s() {
        let schedule = GmvReconciliation::SCHEDULE;
        assert!(schedule.valid());
        let worker = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
        assert!(worker.contains(&format!("\"{}\",", schedule.name)));
        assert!(schedule.name.starts_with(schedule.target));
        assert_eq!(FURTHER, ["pricing", "settlement"]);
    }
}
