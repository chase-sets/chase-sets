//! The TypeScript this crate follows. Where one of these texts changes, so may what belongs here.
const WORKER: &str = include_str!("../../../worker.ts");
const STORE: &str = include_str!("../../../../read-model/store.ts");
const BATCH: &str = include_str!("../../../../domain/batch.ts");
const RUNS: &str = include_str!(
    "../../../../../source-observations/api/source-observation-catalog-sync-run-runtime.ts"
);
const FAILURES: &str =
    include_str!("../../../../../source-observations/domain/extension-request-failures.ts");
#[cfg(feature = "native-postgres")]
const CONTRACTS: &str =
    include_str!("../../../../../source-observations/api/source-observation-runtime-contracts.ts");

#[test]
fn the_rules_are_the_incumbent_text() {
    // Each is from its first mark up to its second.
    let pins = [
        (
            WORKER,
            "  async function processNext(",
            "\n  }\n",
            0x1582_3236_8797_fdd8,
        ),
        (
            WORKER,
            "  async function processClaim(",
            "\n  }\n",
            0x331f_bdf4_6541_20c1,
        ),
        (
            WORKER,
            "function scopeSyncRunFailureDiagnostic(",
            "\n}\n",
            0xb095_a5d7_343f_b882,
        ),
        (
            WORKER,
            "function knownHttpStatusDiagnostic(",
            "\n}\n",
            0x1248_3474_6d5a_8fef,
        ),
        (
            FAILURES,
            "export const extensionRequestFailures = [",
            "\n] as const",
            0x74b3_93f8_a5be_c68b,
        ),
        (
            STORE,
            "  async function recordTerminal(",
            "\n  }\n",
            0xed5e_d578_261a_d062,
        ),
        (
            STORE,
            "  async function refreshBatchStatus(",
            "\n  }\n",
            0xd887_e280_43c7_9a9c,
        ),
        (
            STORE,
            "async function claimCandidate(",
            "\n}\n",
            0xea97_9632_cec8_aede,
        ),
        (
            BATCH,
            "export function scopeSyncBatchStatusFromUnits(",
            "\n}\n",
            0xb90f_f253_8b69_d2ad,
        ),
        (
            BATCH,
            "export function providerConcurrencyAvailable(",
            "\n}\n",
            0xa8b4_cc08_919c_aeeb,
        ),
        (
            RUNS,
            "  async function getCatalogSyncRun(",
            "\n  }\n",
            0x5bd5_3831_2bcc_f110,
        ),
    ];
    let moved = pins.iter().filter_map(|&(text, from, to, pin)| {
        let text = text.replace('\r', "");
        let start = text.find(from).unwrap();
        let end = start + text[start..].find(to).unwrap();
        let hash = text[start..end]
            .bytes()
            .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
            });
        (hash != pin).then(|| format!("{from}|{hash:#018x}"))
    });
    assert_eq!(moved.collect::<Vec<_>>(), Vec::<String>::new());
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_words_are_the_incumbents() {
    use crate::postgres::{CANCELLED, NOT_FOUND};
    assert!(CONTRACTS.contains(&format!(
        "OPERATOR_CANCELLED_INTEGRATION_IMPORT_MESSAGE = {CANCELLED:?};"
    )));
    assert!(WORKER.contains(&format!("throw new Error({NOT_FOUND:?})")));
}
