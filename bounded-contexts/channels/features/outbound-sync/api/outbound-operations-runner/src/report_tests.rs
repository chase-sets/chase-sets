//! What a report is settled by: the incumbent's words and statements.
use crate::sql;

const RUNTIME: &str = include_str!("../../runtime.ts");
const EXPORTS: &str = include_str!("../../live-export.ts");
const WRITE_BACKS: &str = include_str!("../../tracking-writeback.ts");
const IN_PLACE: &str = include_str!("../../listings-in-place.ts");
const BASIS: &str = include_str!("../../../../connector-feed/domain/staged-live-basis.ts");
const HOLDS: &str = include_str!("../../staged-holds.ts");
const ASKED: &str = include_str!("../../../domain/live-export-codec.ts");
const RUN_ENDS: &str = include_str!("../../../../tcgplayer-csv/domain/lifecycle.ts");
const RUN_PORT: &str =
    include_str!("../../../../tcgplayer-csv/integrations/outbound-sync-settlement.ts");
const INDEX: &str = include_str!("../../../../../index.ts");

/// The source from `from`, which it has once, to before the next `to`.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    let (part, _) = rest.split_once(to).unwrap();
    format!("{from}{part}")
}

/// FNV-1a.
fn hash(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// When one of these parts changes, carry the change over, or see that nothing here depends on it, and then take the
/// hash the failure names.
#[test]
fn a_report_is_settled_as_the_incumbent_text_says() {
    let whole = "\n}\n";
    let pins = [
        (
            RUNTIME,
            "    reportClaimedOperationOutcomes: async (",
            "\n    },\n",
            0x7059_5a7c_2e2f_fc6d,
        ),
        (
            RUNTIME,
            "async function settleClaimedMember(",
            whole,
            0xf6f8_ce5d_032a_4c26,
        ),
        (
            IN_PLACE,
            "export async function readInPlaceEvidence(",
            whole,
            0x9549_e7dc_ad00_0596,
        ),
        (
            RUNTIME,
            "function isListingOutcome(",
            "\nasync function writeSettlementReceipt(",
            0x36ac_a625_1f60_8080,
        ),
        (
            EXPORTS,
            "export function assertLiveExportReportFence(",
            whole,
            0x4e28_29c0_8b91_bae7,
        ),
        (
            EXPORTS,
            "export async function settleLiveExportMember(",
            whole,
            0xcaa0_1970_b5b2_7b21,
        ),
        (EXPORTS, "function mapRow(", whole, 0xfc5e_3997_ef18_daca),
        (
            ASKED,
            "export function assertLiveExportPayloadStructure(",
            whole,
            0xe5f6_867d_4f45_58d9,
        ),
        (
            WRITE_BACKS,
            "export function assertTrackingWriteBackReportFence(",
            whole,
            0x53aa_9cea_5b1a_5e96,
        ),
        (
            WRITE_BACKS,
            "export async function settleTrackingWriteBack(",
            whole,
            0x56bc_24c2_bb13_493e,
        ),
        (
            INDEX,
            "        recordTrackingWriteBackOutcome: async (",
            "\n        },\n",
            0x9ed0_f95b_467d_9965,
        ),
        (
            RUNTIME,
            "function settlementReceiptRunIdentity(",
            whole,
            0x3642_b99b_182d_8696,
        ),
        (
            RUNTIME,
            "function assertBoundRunIdentity(",
            whole,
            0x0f49_c2e2_110f_13b1,
        ),
        (
            RUN_ENDS,
            "function assertConnectorReadbackSettlement(",
            whole,
            0xfd51_deda_7717_bc29,
        ),
        (
            RUN_PORT,
            "    lockBoundRun: async (",
            "\n    },\n",
            0x7726_4f95_7aed_9968,
        ),
        (
            RUN_PORT,
            "    settleBoundRun: async (",
            "\n    },\n",
            0x927e_604a_d0a2_99ab,
        ),
        (
            RUN_PORT,
            "function toBoundRun(",
            "\nasync function readRunOriginContext(",
            0x436a_af6e_b223_eeb1,
        ),
    ];
    for (source, from, to, pin) in pins {
        let found = hash(&part(source, from, to));
        assert_eq!(found, pin, "{from} is {found:#x}");
    }
}

#[test]
fn the_statements_of_a_report_are_the_incumbent_text() {
    let columns = |source: &str| part(source, "const columns = `", "`;");
    for (source, statement) in [
        (EXPORTS, sql::RESERVED_EXPORTS),
        (EXPORTS, sql::EXPORT_ENDED),
        (WRITE_BACKS, sql::RESERVED_WRITE_BACKS),
        (WRITE_BACKS, sql::WRITE_BACK_RELEASED),
        (WRITE_BACKS, sql::WRITE_BACK_ENDED),
        (HOLDS, sql::SESSION_RECOVERED),
        (RUNTIME, sql::HOLD_STAMPED),
    ] {
        let told = match statement.starts_with("SELECT operation_id") {
            true => {
                let all = columns(source);
                let (_, all) = all.split_once('`').unwrap();
                statement.replace(all, "${columns}")
            }
            false => statement.to_owned(),
        };
        let source = source.replace('\r', "");
        let is_there = ['`', '"'].map(|quote| source.contains(&format!("{quote}{told}{quote}")));
        assert!(is_there.contains(&true), "{told}");
    }
    let written = part(IN_PLACE, "const writtenAtSql = \"", "\";");
    let (_, written) = written.split_once('"').unwrap();
    let in_place = IN_PLACE
        .replace('\r', "")
        .replace("${writtenAtSql}", written);
    for statement in [sql::IDENTITY, sql::IN_PLACE, sql::FOUND_IN_PLACE] {
        assert!(in_place.contains(&format!("`{statement}`")), "{statement}");
    }
    let (_, lane) = sql::LANE_TAKES.split_once("WHERE ").unwrap();
    assert!(sql::BLOCK_LANE.ends_with(lane));
}

/// How old an export may be that shows a change, and how far its clock may run ahead.
#[cfg(feature = "runs")]
#[test]
fn an_export_shows_a_change_for_as_long_as_it_does_to_the_incumbent() {
    use crate::postgres::in_place::{OLDEST_SECONDS, SKEW_SECONDS};
    let source = BASIS.replace('_', "");
    for (name, seconds) in [
        ("stagedLiveBasisMaxAgeSeconds", OLDEST_SECONDS),
        ("stagedLiveBasisFutureSkewSeconds", SKEW_SECONDS),
    ] {
        let is_so = format!("export const {name} = {seconds};");
        assert!(source.contains(&is_so), "{is_so}");
    }
}
