use super::*;

#[test]
fn a_key_stands_for_the_stream_of_one_sign_in() {
    assert_eq!(
        stream("session/ses_1").as_deref(),
        Some("auth.session-ses_1")
    );
    for other in ["session/", "delegation/gnt_1", "session"] {
        assert_eq!(stream(other), None);
    }
    let epochs = include_str!("../../owner-epochs.ts");
    for text in [
        "const prefix = \"auth.session-\";",
        "`session/${streamId.slice(prefix.length)}`",
        "sessionEndingEventTypes = [\"auth.session.revoked\", \"auth.session.expired\"] as const;",
    ] {
        assert!(epochs.contains(text), "{text}");
    }
}

#[test]
fn an_item_is_a_hash_of_its_key() {
    // printf session/ses_1 | sha256sum
    assert_eq!(item("session/ses_1").len(), 64);
    assert_ne!(item("session/ses_1"), item("session/ses_2"));
    assert!(!item("session/ses_1").contains("ses_"));
}

#[cfg(feature = "native-postgres")]
mod sql {
    use crate::postgres::*;

    fn holds(source: &str, text: &str) {
        let plain = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(plain(source).contains(&plain(text)), "{text}");
    }

    #[test]
    fn the_statements_and_the_limits_are_the_incumbent_s() {
        let recovery = include_str!("../../closure-recovery.ts");
        holds(recovery, KEYS);
        for limit in [
            "const PAGE_KEYS = 2_000;",
            "const PASS_PAGES = 10;",
            "const PASS_FAILURES = 5;",
        ] {
            holds(recovery, limit);
        }
        assert_eq!((PAGE, PAGES, FAILURES), (2_000, 10, 5));
        let epochs = include_str!("../../owner-epochs.ts");
        holds(epochs, FIRST);
        holds(
            epochs,
            "!== \"auth.session.started\" || Number(rows.rows[0]?.stream_version) !== 1",
        );
    }

    /// The order of the steps, which the parity spec compares by what they leave.
    #[test]
    fn a_closure_takes_the_incumbent_s_steps() {
        let epochs = include_str!("../../owner-epochs.ts");
        holds(
            epochs,
            "if ((await epochs.status(key)).status === \"OPEN\") return true;
            try {
              if ((await epochs.driveClosure(key)).pendingConsumers.length) return false;
              await epochs.installClosure(key);
              return true;",
        );
        let recovery = include_str!("../../closure-recovery.ts");
        holds(
            recovery,
            "for (let page = 0; page < PASS_PAGES && failures < PASS_FAILURES; page += 1) {
              const rows = await readPage();
              for (const { key, open } of rows) {
                if (failures >= PASS_FAILURES) break;
                after = key;
                if (!open) continue;
                if (await epochs.closeEndedSession(key).catch(() => false)) closed += 1;
                else failures += 1;
              }
              if (rows.length < PAGE_KEYS && failures < PASS_FAILURES) {
                after = \"\";
                break;
              }
            }
            if (failures) throw new Error(\"session_closure_recovery_pending\");",
        );
    }

    #[test]
    fn the_schedule_is_the_incumbent_s() {
        let schedule = ClosureRecovery::SCHEDULE;
        assert!(schedule.valid());
        let jobs = include_str!("../../../../../support/runtime-support/session-closure-jobs.ts");
        holds(jobs, &format!("\"{}\", 60_000,", schedule.name));
        assert!(!FURTHER.contains(&schedule.target));
    }
}
