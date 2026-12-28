use super::*;

const RETENTION_TS: &str = include_str!("../../draft-listing-retention.ts");

/// The template literal that follows a marker found once in a source.
#[cfg(feature = "native-postgres")]
fn literal<'a>(source: &'a str, marker: &str) -> &'a str {
    let (before, after) = source.split_once(marker).unwrap();
    assert!(
        !before.contains(marker) && !after.contains(marker),
        "{marker}"
    );
    after.split('`').nth(1).unwrap()
}

/// What the incumbent calls a scanned row, written as its function is.
fn classified(row: &Handoff<'_>) -> Option<&'static str> {
    let Some(state) = row.outbox_state else {
        if row.row_status != "committed" || !row.has_listing {
            return None;
        }
        return Some(match row.after_lineage {
            None => "ambiguous",
            Some(true) => "orphan",
            Some(false) => "legacy",
        });
    };
    if row.row_status != "committed" {
        return Some("uncommitted");
    }
    if !row.has_listing {
        return Some("ambiguous");
    }
    Some(match state {
        "accepted" if row.acknowledged == Some(true) => "accepted",
        "failed" => "failed",
        "pending" => "pending",
        "sending" => match row.claim_expired {
            None => "ambiguous",
            Some(true) => "reclaimable",
            Some(false) => "sending",
        },
        _ => "ambiguous",
    })
}

#[test]
fn a_missing_or_contradictory_handoff_holds_every_commit_job() {
    // The incumbent's function and the classes that hold, as `classified` and
    // this test have them.
    for part in [
        r#"  if (row.outbox_state === null) {
    if (row.row_status !== "committed" || !row.has_listing) return null;
    // Unknown lineage (a committed listing row without committed_at) is never guessed to be legacy.
    if (row.after_lineage === null) return "ambiguous";
    return row.after_lineage ? "orphan" : "legacy";
  }
  if (row.row_status !== "committed") return "uncommitted";
  if (!row.has_listing) return "ambiguous";
  switch (row.outbox_state) {
    case "accepted":
      return row.acknowledged === true ? "accepted" : "ambiguous";
    case "failed":
      return "failed";
    case "pending":
      return "pending";
    case "sending":
      // Mirrors the drain's reclaim predicate: a sending row without a lease end is never reclaimed.
      if (row.claim_expired === null) return "ambiguous";
      return row.claim_expired ? "reclaimable" : "sending";
    default:
      return "ambiguous";
  }
"#,
        r#"const RETENTION_HOLDING_CLASSES: ReadonlySet<DraftListingHandoffClass> = new Set([
  "orphan",
  "ambiguous",
  "uncommitted",
]);"#,
    ] {
        assert!(RETENTION_TS.contains(part), "{part}");
    }

    const KNOWN: [Option<bool>; 3] = [None, Some(false), Some(true)];
    let mut classes = std::collections::BTreeSet::new();
    for row_status in ["committed", "valid"] {
        for has_listing in [false, true] {
            for outbox_state in [
                None,
                Some("accepted"),
                Some("failed"),
                Some("pending"),
                Some("sending"),
                Some("other"),
            ] {
                for after_lineage in KNOWN {
                    for acknowledged in KNOWN {
                        for claim_expired in KNOWN {
                            let row = Handoff {
                                row_status,
                                has_listing,
                                after_lineage,
                                outbox_state,
                                acknowledged,
                                claim_expired,
                            };
                            let class = classified(&row);
                            let holds =
                                matches!(class, Some("orphan" | "ambiguous" | "uncommitted"));
                            assert_eq!(row.holds_commit_jobs(), holds, "{row:?}");
                            classes.insert(class);
                        }
                    }
                }
            }
        }
    }
    // Every class the incumbent names, and none.
    assert_eq!(classes.len(), 10);
}

#[cfg(feature = "native-postgres")]
mod statements {
    use super::*;
    use crate::postgres::*;
    use chase_sets_projection_runner::postgres::tasks::TERMINAL_JOB_HOURS;

    const RUNTIME_TS: &str = include_str!("../../runtime.ts");
    const LEDGER_TS: &str = include_str!("../../../read-model/ledger.ts");
    const SHADOWS_TS: &str = include_str!("../../../read-model/connector-shadows.ts");
    const KINDS_TS: &str = include_str!("../../../domain/job-kinds.ts");
    const WORKER_TS: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");

    fn expanded(sql: &str) -> String {
        let micros = RETENTION_TS
            .split_once("const UTC_MICROS = `")
            .and_then(|(_, rest)| rest.split_once('`'))
            .unwrap()
            .0;
        let acknowledged = literal(RETENTION_TS, "const DURABLY_ACKNOWLEDGED_SQL = ");
        sql.replace("${UTC_MICROS}", micros)
            .replace("${DURABLY_ACKNOWLEDGED_SQL}", acknowledged)
    }

    #[test]
    fn are_the_incumbent_s() {
        for (native, incumbent) in [
            (
                HEAD,
                literal(
                    RETENTION_TS,
                    "export async function scanInventoryDraftListingHandoffs(",
                ),
            ),
            (PAGE, literal(RETENTION_TS, "const page: {")),
            (
                COMMIT_JOBS,
                literal(
                    RETENTION_TS,
                    "export async function pruneAcknowledgedImportCommitJobs(",
                ),
            ),
            (
                STAGED_INPUTS,
                literal(RUNTIME_TS, "const result = await deps.db.query("),
            ),
            (
                EXPORTS,
                literal(LEDGER_TS, "const expired = await db.query("),
            ),
            (
                REVISIONS,
                literal(LEDGER_TS, "const orphan = await db.query("),
            ),
            (
                REPLACED,
                literal(
                    SHADOWS_TS,
                    "export async function endReplacedConnectorShadowChecks(",
                ),
            ),
            (
                SHADOWS,
                literal(
                    SHADOWS_TS,
                    "export async function removeSupersededConnectorShadows(",
                ),
            ),
        ] {
            assert_eq!(native, expanded(incumbent));
        }
    }

    #[test]
    fn take_as_much_as_the_incumbent_s_do() {
        let has = |source: &str, parts: &[&str]| {
            for part in parts {
                assert!(source.contains(part), "{part}");
            }
        };
        assert_eq!([RESUME_HOURS, TERMINAL_JOB_HOURS], [24, 168]);
        has(
            RETENTION_TS,
            &[
                "DRAFT_LISTING_HANDOFF_RESUME_GRACE_MS = 24 * 60 * 60 * 1_000;",
                &format!("DRAFT_LISTING_HANDOFF_MAX_PAGES = {PAGES};"),
                &format!("const MAX_PAGE_LIMIT = {PAGE_ROWS};"),
                "boundedPositiveInteger(input.pageLimit ?? MAX_PAGE_LIMIT,",
                "boundedPositiveInteger(input.maxPages ?? DRAFT_LISTING_HANDOFF_MAX_PAGES,",
                "cursor.rowId, pageLimit + 1],",
            ],
        );
        has(
            RUNTIME_TS,
            &[
                "since: new Date(completedBefore.getTime() - DRAFT_LISTING_HANDOFF_RESUME_GRACE_MS),",
                "Math.max(1, Math.min(input.limit ?? 500, 5_000))],",
                &format!("Math.max(1, Math.min(input.limit ?? 100, {SHADOWS_AT_ONCE})),"),
            ],
        );
        has(
            WORKER_TS,
            &["stagedInputCreatedBefore = () => new Date(Date.now() - 24 * 60 * 60 * 1000);"],
        );
        has(
            LEDGER_TS,
            &[
                "const deadline = performance.now() + 1000;",
                &format!(
                    "if (((expired.rowCount ?? 0) < {EXPORTS_AT_ONCE} && (orphan.rowCount ?? 0) < {REVISIONS_AT_ONCE}) || performance.now() >= deadline) return deleted;"
                ),
            ],
        );
    }

    #[test]
    fn spare_the_kinds_of_job_with_a_cleanup_of_their_own() {
        let exempt = RUNTIME_TS
            .split_once("retentionExemptJobKinds: [")
            .and_then(|(_, rest)| rest.split_once(']'))
            .unwrap()
            .0;
        let named: Vec<&str> = exempt
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty() && !line.starts_with("//"))
            .collect();
        assert_eq!(
            named,
            [
                "IMPORT_BATCH_JOB_KIND_PRODUCT_RESOLUTION,",
                "IMPORT_BATCH_JOB_KIND_CREATE,",
                "IMPORT_BATCH_JOB_KIND_SNAPSHOT,",
                "IMPORT_BATCH_JOB_KIND_CONNECTOR_SHADOW,",
                "IMPORT_BATCH_JOB_KIND_COMMIT,",
            ]
        );
        let [repair, create, snapshot, shadow, commit] = EXEMPT_JOB_KINDS;
        assert_eq!(commit, COMMIT_JOB_KIND);
        for part in [
            "IMPORT_BATCH_JOB_KIND_CREATE = INVENTORY_IMPORT_CREATE_JOB_KINDS[0];",
            "IMPORT_BATCH_JOB_KIND_SNAPSHOT = INVENTORY_IMPORT_SNAPSHOT_JOB_KIND;",
            "IMPORT_BATCH_JOB_KIND_CONNECTOR_SHADOW = INVENTORY_IMPORT_CONNECTOR_SHADOW_JOB_KIND;",
            "IMPORT_BATCH_JOB_KIND_COMMIT = INVENTORY_IMPORT_COMMIT_JOB_KIND;",
            "IMPORT_BATCH_JOB_KIND_PRODUCT_RESOLUTION = INVENTORY_IMPORT_PRODUCT_RESOLUTION_JOB_KIND;",
        ] {
            assert!(RUNTIME_TS.contains(part), "{part}");
        }
        assert!(KINDS_TS.contains(&format!(
            "INVENTORY_IMPORT_PRODUCT_RESOLUTION_JOB_KIND = \"{repair}\""
        )));
        assert!(KINDS_TS.contains(&format!("INVENTORY_IMPORT_COMMIT_JOB_KIND = \"{commit}\"")));
        let kinds: Vec<&str> = KINDS_TS
            .split_once("INVENTORY_IMPORT_CREATE_JOB_KINDS = [")
            .and_then(|(_, rest)| rest.split_once(']'))
            .unwrap()
            .0
            .split('"')
            .skip(1)
            .step_by(2)
            .collect();
        assert_eq!(kinds, [create, snapshot, shadow]);
    }

    #[test]
    fn are_tasks_of_one_context_each_named_once() {
        let names: Vec<_> = TASKS.iter().map(|task| task.item()).collect();
        assert_eq!(
            names,
            [
                "inventory.import-batch-jobs",
                "inventory.import-commit-jobs",
                "inventory.import-staged-inputs",
                "inventory.import-ledgers",
                "inventory.import-connector-shadows",
            ]
        );
    }
}
