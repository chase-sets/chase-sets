use crate::live_export::{DUE_PER_PASS, Export, Position, Scan, Schedule, fits_lease, next};
use crate::sql;
use chase_sets_channels_live_export_snapshot_runner::policy::{self, Exports};
use serde_json::json;

const PRODUCER: &str = include_str!("../../live-export.ts");
const PULLS: &str = include_str!("../../order-pull.ts");
const INDEX: &str = include_str!("../../../../../index.ts");
const HOUR: i64 = 3_600_000;

fn once(source: &str, texts: &[&str]) {
    for text in texts {
        assert_eq!(source.matches(text).count(), 1, "{text}");
    }
}

fn policy() -> Exports {
    policy::exports(None).unwrap()
}

/// `liveExportWantedSql` for a connection and an instant, written out.
fn wanted(connection: &str, at: &str) -> String {
    let source = include_str!("../../../read-model/unconfirmed-listings.ts");
    once(
        source,
        &[
            "  liveReadAfterSeconds: 300,\n",
            "  earlyExportEverySeconds: 1800,\n",
        ],
    );
    let (_, body) = source
        .split_once("export function liveExportWantedSql(connectionId: string, at: string): string {\n  return `")
        .unwrap();
    let (body, _) = body.split_once("`;\n}").unwrap();
    body.replace("${connectionId}", connection)
        .replace("${at}", at)
        .replace("${unconfirmedChanges.liveReadAfterSeconds}", "300")
        .replace("${unconfirmedChanges.earlyExportEverySeconds}", "1800")
}

#[test]
fn the_schedule_is_the_incumbent_text() {
    let due = sql::LIVE_EXPORTS_DUE.replace(
        &wanted("connection.connection_id", "$1::timestamptz"),
        "${liveExportWantedSql(\"connection.connection_id\", \"$1::timestamptz\")}",
    );
    let early = sql::LIVE_EXPORT_WANTED.replace(
        &wanted("$1::text", "$2::timestamptz"),
        "${liveExportWantedSql(\"$1::text\", \"$2::timestamptz\")}",
    );
    let statements = [
        due.as_str(),
        early.as_str(),
        sql::LIVE_EXPORT_CONNECTION,
        sql::LIVE_EXPORT_PAIRING,
        sql::LIVE_EXPORT_SCHEDULE,
        sql::LIVE_EXPORT_LIVE,
        sql::LIVE_EXPORT_ADVANCE,
        sql::LIVE_EXPORT_ENROL,
        sql::LIVE_EXPORT_INSERT,
    ];
    let mut last = 0;
    for statement in statements {
        let text = format!("`{statement}`");
        assert_eq!(PRODUCER.matches(&text).count(), 1, "{statement}");
        // `early` is second here and read after the schedule there.
        if statement != early {
            let at = PRODUCER.find(&text).unwrap();
            assert!(at > last, "{statement}");
            last = at;
        }
    }
    once(
        PRODUCER,
        &[
            "const dueConnectionsPerTick = 100;\n",
            "  if (!liveExportFitsLease(liveExportBounds.budgetMs, policy.leaseMs)) return 0;\n",
            "  if (!row || row.status !== \"active\" || row.provider_key !== \"tcgplayer\") return false;\n",
            "  if (admission.kind !== \"claimed\") return false;\n",
            "  if (!readsAdmittedUnderHold(hold).liveExport) return false;\n",
            "  if (paired.rows.length !== 1) return false;\n",
            "    if (!wanted.rows[0]?.wanted) return false;\n",
            "  if (live.rows.length) return false;\n",
            "  const generation = current ? Number(current.generation) + 1 : 1;\n",
            "    current && !early\n",
            "  const nextDueAt = new Date(Date.parse(boundary) + intervalMs).toISOString();\n",
            "    if (current) throw new OutboundSyncError(\"stale-fence\");\n    return false;\n",
            "    scan.advance(from, completed && candidates.rows.length < dueConnectionsPerTick ? null : examined);\n",
        ],
    );
    once(
        PULLS,
        &[
            "  return Date.parse(schedule.nextDueAt) <= instant && Date.parse(schedule.lastScheduledAt) + pollWindowMs <= instant;\n",
            "  return new Date(start + Math.floor(elapsed / pollWindowMs) * pollWindowMs).toISOString();\n",
            "        after === null ? { lap: from.lap + 1, step: 0, after } : { lap: from.lap, step: from.step + 1, after };\n",
            "      if (next.lap > position.lap || (next.lap === position.lap && next.step > position.step)) position = next;\n",
        ],
    );
    assert_eq!(DUE_PER_PASS, 100);
}

/// `scheduleDueOrderPulls` writes nothing without an authority, and nothing that
/// runs gives it one. Once something does, that scheduler has to be ported too.
#[test]
fn no_deployment_schedules_order_pulls() {
    const AUTHORITY: &str = "resolveTcgplayerOrderPullAuthority";
    once(
        INDEX,
        &[
            "    /** Governed TCGplayer order-pull authority; absent until bound, which denies scheduling. */\n",
            "          resolveAuthority: ports.resolveTcgplayerOrderPullAuthority ?? (async () => null),\n",
        ],
    );
    assert_eq!(INDEX.matches(AUTHORITY).count(), 2);
    let hosts = [
        include_str!("../../../../../../../deployables/platform-worker/src/main.ts"),
        include_str!("../../../../../../../deployables/platform-api/src/app.ts"),
    ];
    for host in hosts {
        assert!(host.contains("readInventoryCutoverHold: "));
        assert!(!host.contains(AUTHORITY));
    }
    once(
        PULLS,
        &[
            "\n  const preflight = resolveOrderPullBudget(authority);\n",
            "  if (budget.kind !== \"fits\") return 0;\n",
        ],
    );
    let codec = include_str!("../../../domain/order-pull-codec.ts");
    once(
        codec,
        &[
            "    assertOrderPullAuthority(authority);\n    if (plan) assertPlan(plan, authority);\n  } catch {\n    return { kind: \"refused\", reason: \"authority-unknown\" };\n",
        ],
    );
}

/// The ids and digests are what the incumbent gives for the same exports.
#[test]
fn an_export_is_the_one_the_incumbent_asks_for() {
    let first = Export::of("chc_1", 1, &policy()).unwrap();
    assert_eq!(
        first.operation,
        "cxp_288f8245900bae5ed2f9f426c8dc5644ba5fc182"
    );
    assert_eq!(
        first.export,
        "cxpl_288f8245900bae5ed2f9f426c8dc5644ba5fc182"
    );
    assert_eq!(
        first.digest,
        "7f0f5d28fb3146e5dc76d99dc339b5bdb6ea1ee227e35c7374ce1f797cbc217f"
    );
    let limits = json!({
        "leaseMs": 60_000, "pollWindowSeconds": 1, "maxOperationsPerClaim": 1,
        "maxIngestBytes": 1_048_576, "maxIngestRecords": 10, "liveExportIntervalSeconds": 60,
    });
    let small = policy::exports(Some(&limits)).unwrap();
    let other = Export::of("chc \"\u{e9}\" \u{1f600}", 7, &small).unwrap();
    assert_eq!(
        other.operation,
        "cxp_0dbb507e819c6274d7bdd07c7829f01ede465c83"
    );
    assert_eq!(
        other.digest,
        "3175704e3cc77d4509a28171fc4124ac8575977f8468bc4e876bc202d66c02ed"
    );
    for refused in ["", " \u{feff}", &"c".repeat(513)] {
        assert_eq!(Export::of(refused, 1, &small), None);
    }
    assert!(Export::of(&"c".repeat(512), 1, &small).is_some());
}

#[test]
fn a_claim_must_outlast_an_export() {
    assert!(fits_lease(policy().lease_ms));
    assert!(fits_lease(140_001));
    assert!(!fits_lease(140_000));
}

#[test]
fn a_due_export_keeps_to_its_times() {
    let schedule = |generation, last| Schedule {
        generation,
        next_due: last + HOUR,
        last,
    };
    assert_eq!(next(None, 5, HOUR), Some(schedule(1, 5)));
    let current = schedule(1, 5);
    assert!(!current.due(5 + HOUR - 1, HOUR));
    assert!(current.due(5 + HOUR, HOUR));
    // Late, the next keeps the hour it was due on, and the missed ones are not made up.
    assert_eq!(
        next(Some(current), 5 + HOUR + 9, HOUR),
        Some(schedule(2, 5 + HOUR))
    );
    assert_eq!(
        next(Some(current), 5 + 3 * HOUR + 9, HOUR),
        Some(schedule(2, 5 + 3 * HOUR))
    );
    // One read ahead of its time starts over from now.
    assert_eq!(next(Some(current), 77, HOUR), Some(schedule(2, 77)));
    // A longer interval holds at once and a shorter one brings nothing forward.
    assert!(!current.due(5 + HOUR, 2 * HOUR));
    assert!(!current.due(5 + HOUR / 2, HOUR / 2));
    let last = schedule((1 << 53) - 1, 5);
    assert_eq!(next(Some(last), 5 + HOUR, HOUR), None);
}

#[test]
fn the_scan_goes_on_after_the_last_connection() {
    let scan = Scan::new();
    let first = scan.current();
    assert_eq!(first, Position::default());
    scan.advance(&first, Some("b".into()));
    let second = scan.current();
    assert_eq!(second.after.as_deref(), Some("b"));
    // A pass that began before the last one ended moves nothing back.
    scan.advance(&first, Some("a".into()));
    assert_eq!(scan.current(), second);
    scan.advance(&second, None);
    let lap = scan.current();
    assert_eq!(lap.after, None);
    scan.advance(&second, Some("c".into()));
    assert_eq!(scan.current(), lap);
}
