//! The TypeScript this crate follows. Where one of these texts changes, so may what belongs here.
const RUNTIME: &str = include_str!("../../../runtime.ts");
const RETRY: &str = include_str!("../../../../read-model/carrier-event-retry.ts");
const AUTHORITY: &str = include_str!("../../../../read-model/postage-operation-authority.ts");
const INGESTION: &str = include_str!("../../../../../return-shipments/api/tracking-ingestion.ts");
const RETURNS: &str = include_str!("../../../../../return-shipments/read-model/queries.ts");
const JOBS: &str = include_str!("../../../../../../support/runtime-support/worker-jobs.ts");
const REFUNDS: &str = include_str!("../../../../read-model/undecided-label-refunds.ts");
const EASYPOST: &str =
    include_str!("../../../../../../../../infrastructure/easypost-postage/index.ts");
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
        (
            REFUNDS,
            "const quietDays = 3;",
            "\n\nexport type",
            0x6b4f_6055_c6f3_8f4f,
        ),
        (
            REFUNDS,
            "async function claimNextUndecidedLabelRefund(",
            "\n}\n",
            0xfd23_7fee_4d3f_22ee,
        ),
        (
            REFUNDS,
            "export async function settleUndecidedLabelRefunds(",
            "\n}\n",
            0x1b7a_b5d5_55df_d2fe,
        ),
        (
            RUNTIME,
            "  function fromAnotherPostageAccount(",
            "\n  }\n",
            0x3953_0c81_72e0_4edb,
        ),
        (
            RUNTIME,
            "async function reservePostageProviderEvent(",
            "\n}\n",
            0x23a2_60bc_1c8c_17b7,
        ),
        (
            RUNTIME,
            "    settleUndecidedLabelRefunds: async (context)",
            "\n    },\n",
            0x2afb_24b0_e83f_75e1,
        ),
        (
            JOBS,
            "export function createFulfillmentPostageLabelVoidReconciliationRunners(",
            "\n}\n",
            0x14f1_626d_e606_84c6,
        ),
        (
            EASYPOST,
            "    readUspsShipmentRefund: (",
            "\n",
            0xa9a1_7b34_0aeb_3ed5,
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
    let subject = crate::event::SUBJECT;
    let candidates = subject.split("     SELECT DISTINCT ON").next().unwrap();
    assert!(RUNTIME.replace('\r', "").contains(candidates));
}

/// The refunds that are asked about, in the words of the incumbent's own statement.
#[cfg(feature = "native-postgres")]
#[test]
fn a_refund_to_ask_about_is_taken_as_the_incumbent_takes_it() {
    use crate::postgres::label_voids::{
        ATTENTION_DAYS, MOST, MOST_FAILED, QUIET_DAYS, REST_DAYS, TAKE,
    };
    let text = REFUNDS.replace('\r', "");
    let ours = TAKE.split("     RETURNING").next().unwrap();
    let ours = ours
        .replace("gen_random_uuid()::text", "$1")
        .replace("days => $3", "days => $4");
    let ours = ours.replacen("make_interval(days => $1)", "make_interval(days => $2)", 1);
    assert!(text.contains(ours.trim_end()), "{ours}");
    for (name, value) in [
        ("quietDays", QUIET_DAYS as usize),
        ("daysBetweenLooks", REST_DAYS as usize),
        ("attentionDays", ATTENTION_DAYS as usize),
        ("mostAskedEachPass", MOST),
        ("mostFailuresEachPass", MOST_FAILED),
    ] {
        assert!(text.contains(&format!("const {name} = {value};")), "{name}");
    }
}

#[cfg(feature = "native-postgres")]
#[test]
fn a_decision_is_stored_as_the_carrier_s_own_message_would_be() {
    use crate::{
        Told,
        postgres::label_voids::{Decision, is_applied},
    };
    use serde_json::json;
    let told = Decision {
        id: "refund-check:pop_1:2026-12-20T10:00:00.000Z".into(),
        mode: "test",
        reference: "rf_\"1\"",
        parcel: "shp_1",
        status: "refunded",
        at: "2026-12-20T10:00:00.000Z",
    };
    // The names in order, and those the message leaves out as null.
    assert_eq!(
        told.sealed(),
        r#"{"eventKind":"refund-status","occurredAt":"2026-12-20T10:00:00.000Z","payload":{},"providerMode":"test","providerName":"easypost","providerObjectReference":"rf_\"1\"","schemaVersion":1,"status":"refunded","statusDetail":null,"trackingIdentifier":null}"#
    );
    let event = told.event();
    let read = Told::read(&event).unwrap();
    assert_eq!((read.id, read.kind), (&*told.id, "refund-status"));
    assert_eq!(read.names(), (None, Some("shp_1")));
    assert_eq!(read.news().reference, "rf_\"1\"");
    assert_eq!(event["occurredAt"], json!(told.at));
    for (result, applied) in [
        ("refund-refunded", true),
        ("refund-rejected", true),
        ("terminal-refund-status-ignored", true),
        ("terminal-refund-status-conflict", false),
        ("unmatched", false),
        ("authority-mismatch", false),
    ] {
        assert_eq!(is_applied(result), applied, "{result}");
    }
}
