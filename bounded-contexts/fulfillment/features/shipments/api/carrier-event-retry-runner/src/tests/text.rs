//! The TypeScript this crate follows. Where one of these texts changes, so may what belongs here.
const RUNTIME: &str = include_str!("../../../runtime.ts");
const RETRY: &str = include_str!("../../../../read-model/carrier-event-retry.ts");
const AUTHORITY: &str = include_str!("../../../../read-model/postage-operation-authority.ts");
const INGESTION: &str = include_str!("../../../../../return-shipments/api/tracking-ingestion.ts");
const RETURNS: &str = include_str!("../../../../../return-shipments/read-model/queries.ts");
const JOBS: &str = include_str!("../../../../../../support/runtime-support/worker-jobs.ts");
const SERVICES: &str = include_str!("../../../../../../support/runtime-support/services.ts");

#[test]
fn the_rules_are_the_incumbent_text() {
    // Each is from its first mark up to its second.
    let pins = [
        (
            RETRY,
            "export const carrierEventRetryMinutes",
            "\n\nexport type",
            0x0f3f_c9f1_117e_d01a,
        ),
        (
            RETRY,
            "async function listDueCarrierEvents(",
            "\n}\n",
            0x97f1_1c7a_8c3c_7923,
        ),
        (
            RETRY,
            "export async function retryUnmatchedCarrierEvents(",
            "\n}\n",
            0x3163_00a4_3169_d4ac,
        ),
        (
            RUNTIME,
            "async function findSubjectForPostageProviderEvent(",
            "\n}\n",
            0x1a43_2328_782a_8c15,
        ),
        (
            RUNTIME,
            "function withStoredShipmentState(",
            "\n}\n",
            0xc8a7_5a95_e6c8_d70d,
        ),
        (
            RUNTIME,
            "function showsLabelOf(",
            "\n}\n",
            0xf4bc_95cc_f1cf_4468,
        ),
        (
            RUNTIME,
            "async function recordProcessedPostageProviderEvent(",
            "\n}\n",
            0xc0fd_54ef_821a_1879,
        ),
        (
            RUNTIME,
            "async function applyPostageProviderTrackingEvent(",
            "\n}\n",
            0xf382_505a_8ff8_77a9,
        ),
        (
            RUNTIME,
            "function normalizeProviderRefundStatus(",
            "\n}\n",
            0xe9ba_c805_23d5_7385,
        ),
        (
            RUNTIME,
            "async function recordMatchedVoidRefund(",
            "\n}\n",
            0xbd0a_b8c7_7c15_d1a2,
        ),
        (
            RUNTIME,
            "async function applyPostageProviderRefundEvent(",
            "\n}\n",
            0x4c96_0f43_fe8f_01f2,
        ),
        (
            RUNTIME,
            "function isExceptionTrackingStatus(",
            "\n}\n",
            0xe4e3_d2c1_c602_dfaa,
        ),
        (
            RUNTIME,
            "function classifyShipmentException(",
            "\n}\n",
            0xef4c_97da_f41f_77ac,
        ),
        (
            RUNTIME,
            "  async function settleReservedCarrierEvent(",
            "\n  }\n",
            0xbb20_6f6f_7431_8494,
        ),
        (
            AUTHORITY,
            "export async function quarantineShipmentTenantBinding(",
            "\n}\n",
            0x6655_d8f8_5627_b108,
        ),
        (
            AUTHORITY,
            "export async function recordPostageVoidOperationTerminal(",
            "\n}\n",
            0xa99f_33d2_1284_95a5,
        ),
        (
            INGESTION,
            "export function classifyReturnShipmentTrackingStatus(",
            "\n}\n",
            0xfd04_82a5_822c_0950,
        ),
        (
            INGESTION,
            "function isExceptionStatus(",
            "\n}\n",
            0x4583_7e78_a0bc_a1f5,
        ),
        (
            INGESTION,
            "function classifyReturnException(",
            "\n}\n",
            0xe78d_0ddc_ed47_d76e,
        ),
        (
            INGESTION,
            "export function returnTrackingIdempotencyKey(",
            "\n}\n",
            0x7d33_5652_5cc6_4e9d,
        ),
        (
            INGESTION,
            "export function buildReturnShipmentTrackingCommand(",
            "\n}\n",
            0x3eb3_83a6_7fd2_4e23,
        ),
        (
            INGESTION,
            "function returnTrackingPayloadHash(",
            "\n}\n",
            0xdf04_4dd8_a6a4_a93d,
        ),
        (
            INGESTION,
            "async function reserveReturnTrackingEvent(",
            "\n}\n",
            0xa361_f98e_5165_4c06,
        ),
        (
            INGESTION,
            "async function recordProcessedReturnTrackingEvent(",
            "\n}\n",
            0x0bf5_3208_4a28_26b8,
        ),
        (
            INGESTION,
            "export async function processReturnShipmentTrackingEvent(",
            "\n}\n",
            0xd3b3_0e67_2b15_2135,
        ),
        (
            RETURNS,
            "export async function findReturnShipmentForTracking(",
            "\n}\n",
            0x3be2_7687_dc37_5888,
        ),
        (
            JOBS,
            "const SYSTEM_CONTEXT",
            "\n};\n",
            0xa2a2_28da_8eb2_225b,
        ),
        (
            JOBS,
            "  const type = \"fulfillment.carrier-event-retry\";",
            "\n}\n",
            0xd8e7_1dfe_7316_f99f,
        ),
        (
            SERVICES,
            "    returnTrackingFallback: async",
            "\n    },\n",
            0x6353_96cd_e189_14c6,
        ),
    ];
    let moved = pins.iter().filter_map(|&(text, from, to, pin)| {
        let text = text.replace('\r', "");
        let start = text.find(from).expect(from);
        let end = start + text[start..].find(to).expect(from);
        let hash = text[start..end]
            .bytes()
            .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
            });
        (hash != pin).then(|| format!("{from}|{hash:#018x}"))
    });
    assert_eq!(moved.collect::<Vec<_>>(), Vec::<String>::new());
}

/// Which shipment an event is about is asked with the incumbent's own words.
#[cfg(feature = "native-postgres")]
#[test]
fn a_subject_is_found_as_the_incumbent_finds_it() {
    let subject = crate::postgres::SUBJECT;
    let candidates = subject.split("     SELECT DISTINCT ON").next().unwrap();
    assert!(RUNTIME.replace('\r', "").contains(candidates));
}
