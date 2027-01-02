//! The TypeScript this crate follows. When one of these parts changes, carry the change over, or see that nothing
//! here depends on it, and then take the hash the failure names.

const EVENT_STORE: &str = include_str!("../../event-store.ts");
const TYPES: &str = include_str!("../../types.ts");
const PREFIXES: &str = include_str!("../../stream-prefix-filter.ts");
const STORAGE: &str = include_str!("../../../../contracts/event-core/storage.ts");
const COMPLETE_STREAM: &str = include_str!("../../../../contracts/event-core/complete-stream.ts");
const TYPED_IDS: &str = include_str!("../../../../contracts/primitives/typed-ids.ts");

/// From the one place where a source says `from` to where it next says `to`.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    let length = rest.find(to).unwrap_or_else(|| panic!("no end of {from}"));
    format!("{from}{}", &rest[..length])
}

/// FNV-1a.
fn hash(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[test]
fn the_typescript_is_the_one_this_follows() {
    let pins = [
        (
            part(
                EVENT_STORE,
                "export const EVENT_STORE_MAX_PAYLOAD_BYTES",
                ";\n",
            ),
            0xc97e_f4c3_7c41_ef66,
        ),
        (
            part(
                EVENT_STORE,
                "export const EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY",
                ";\n",
            ),
            0x6f4d_2929_5c42_401d,
        ),
        (
            part(
                EVENT_STORE,
                "  const upsertStreamSql = `",
                "\n  const readStreamOmittingPayloadsSql",
            ),
            0xf630_c1b6_b46b_c7a5,
        ),
        (
            part(EVENT_STORE, "function appendEventsToStream(", "\n}\n"),
            0x39fc_cca4_f5d7_c8eb,
        ),
        (
            part(EVENT_STORE, "function appendEventsToStreams(", "\n}\n"),
            0x1997_dc8f_8818_1c94,
        ),
        (
            part(
                EVENT_STORE,
                "async function assertStreamExpectedVersionInTransaction(",
                "\n}\n",
            ),
            0xf410_4d24_7e4c_e71b,
        ),
        (
            part(EVENT_STORE, "function buildInsertEventsSql(", "\n}\n"),
            0xcced_e1c0_8258_803d,
        ),
        (
            part(EVENT_STORE, "function buildInsertEventsParams(", "\n}\n"),
            0x0491_043c_088b_0988,
        ),
        (
            part(EVENT_STORE, "function assertExpectedVersion(", "\n}\n"),
            0x45c5_4e11_c16d_67d3,
        ),
        (
            part(EVENT_STORE, "function assertEventPayloadSizes(", "\n}\n"),
            0xc4ba_4c1a_3629_5516,
        ),
        (
            part(EVENT_STORE, "function normalizeEventStoreError(", "\n}\n"),
            0x2b72_9518_efc3_97cb,
        ),
        (
            part(EVENT_STORE, "function createDefaultEventId(", "\n}\n"),
            0x4332_bdd4_b1c7_c7da,
        ),
        (
            part(
                EVENT_STORE,
                "  const readStream = async (",
                "\n    readStreamInTransaction:",
            ),
            0xe778_a33a_519a_e4c9,
        ),
        (
            part(EVENT_STORE, "function mapDbEventRow(", "\n}\n"),
            0x3d84_e3a3_0cbb_4052,
        ),
        (
            part(EVENT_STORE, "function toIsoUtcTimestamp(", "\n}\n"),
            0xba71_6ca5_f5b3_e47c,
        ),
        // `appendToStreamInTransaction` to the end of `appendToStreams`: what is sent, and when.
        (
            part(
                EVENT_STORE,
                "    appendToStreamInTransaction: async (",
                "\n    appendToStreamsIndependently:",
            ),
            0xf01b_f52a_9161_4322,
        ),
        (
            part(
                EVENT_STORE,
                "export const EVENT_STORE_WAKE_NOTIFICATION_KIND",
                "\n// Keep event reads",
            ),
            0x8e06_b74d_5a66_aec3,
        ),
        (
            part(
                EVENT_STORE,
                "async function enqueueEventStoreWakeNotificationInTransaction(",
                "\nexport function parseEventStoreWakeNotificationEnvelope(",
            ),
            0x7684_42ca_0a28_2a56,
        ),
        (
            part(
                TYPES,
                "export const POSTGRES_RETRYABLE_TRANSIENT_CODES",
                ";\n",
            ),
            0x60f7_8436_ed4a_faea,
        ),
        (
            part(TYPES, "function isPgRetryableTransientError(", "\n}\n"),
            0x4b4c_4270_43ae_1cb8,
        ),
        (
            part(PREFIXES, "function streamContextName(", "\n}\n"),
            0x0565_7083_c4d1_c298,
        ),
        (
            part(PREFIXES, "function streamCategory(", "\n}\n"),
            0xa25d_709d_173c_75be,
        ),
        (
            part(
                STORAGE,
                "export const EVENT_STORE_READ_PAGE_SIZE_MAX",
                ";\n",
            ),
            0xce3d_bff7_9aa8_aa30,
        ),
        (
            part(
                COMPLETE_STREAM,
                "export async function readCompleteStream(",
                "\nfunction assertPositiveSafeInteger(",
            ),
            0x81b6_7097_21da_4775,
        ),
        (
            part(TYPED_IDS, "export function createId<", "\n}\n"),
            0x6ba6_3434_71c6_3645,
        ),
        (
            part(TYPED_IDS, "export function parseStrictTypedUlid<", "\n}\n"),
            0x2f6a_782b_0c36_c850,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter(|(text, pin)| hash(text) != *pin)
        .map(|(text, _)| format!("{:#018x} {}", hash(text), text.lines().next().unwrap()))
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}
