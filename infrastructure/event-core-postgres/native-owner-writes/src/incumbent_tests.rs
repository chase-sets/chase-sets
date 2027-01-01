//! The TypeScript this crate follows. When one of these parts changes, carry the change over, or see that nothing
//! here depends on it, and then take the hash the failure names.

const EPOCHS: &str = include_str!("../../configuration-epoch.ts");
const EPOCH_RULES: &str = include_str!("../../../../contracts/event-core/configuration-epoch.ts");
const PREDICATES: &str = include_str!("../../owner-predicate-enrollment.ts");
const RESERVATIONS: &str = include_str!("../../owner-stream-reservation.ts");
const RESERVATION_RULES: &str =
    include_str!("../../../../contracts/event-core/owner-stream-reservation.ts");
const TYPES: &str = include_str!("../../types.ts");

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
                EPOCHS,
                "export async function withConfigurationEpochTransaction<",
                "\nconst withPgTransaction",
            ),
            0xf44b_57b9_6374_b6f0,
        ),
        // The limits, the locks and the digest, to the check of a store's identity.
        (
            part(
                EPOCHS,
                "export const CONFIGURATION_EPOCH_STEP_TIMEOUT_MS",
                "\nexport async function initializeConfigurationConsumer(",
            ),
            0xfa62_e9ab_9695_9353,
        ),
        (
            part(EPOCHS, "async function closeConsumer(", "\n}\n"),
            0x8a61_955a_8d10_ba8e,
        ),
        // `beginClosureInTransaction` and `installClosureInTransaction`.
        (
            part(
                EPOCHS,
                "export function createPostgresConfigurationEpochStore(",
                "\n    async captureGrantInTransaction(",
            ),
            0x599f_f6a8_3b44_dabf,
        ),
        (
            part(
                EPOCHS,
                "    async driveClosure(",
                "\n/** Consumer-local only",
            ),
            0xeea2_6ded_4e48_8d6e,
        ),
        (
            part(
                EPOCH_RULES,
                "export type ConfigurationEpochRecord =",
                "\nexport type ConfigurationEpochHistory",
            ),
            0xde90_3147_c904_3641,
        ),
        // The errors, to the status of a closure.
        (
            part(
                EPOCH_RULES,
                "export class ConfigurationEpochError",
                "\nexport function captureConfigurationGrant(",
            ),
            0xdaaa_86d3_7067_9c65,
        ),
        (
            part(PREDICATES, "export function ownerPredicateKey(", "\n}\n"),
            0x4f6d_3c1a_22fd_5977,
        ),
        (
            part(
                PREDICATES,
                "class OwnerPredicateSettlementRequired",
                "\nfunction pendingOriginalTerminalSettlement(",
            ),
            0xdaf0_d47e_d8ac_f14e,
        ),
        (
            part(
                PREDICATES,
                "\nfunction pendingOriginalTerminalSettlement(",
                "\n}\n",
            ),
            0x5de3_20f0_8795_e0db,
        ),
        (
            part(RESERVATIONS, "const OWNER_LOCK_SQL", ";\n"),
            0x126b_041a_1448_b62f,
        ),
        (
            part(RESERVATIONS, "const TERMINAL_LOCK_SQL", ";\n"),
            0xcf94_e249_9923_4923,
        ),
        // The lock, the opening, the settling and the last step of a generation.
        (
            part(
                RESERVATIONS,
                "export async function lockOwnerStreamInvalidationsInTransaction(",
                "\nexport async function openRequestTerminalInTransaction(",
            ),
            0xa370_f24f_c421_eb1a,
        ),
        (
            part(
                RESERVATIONS,
                "async function readLockedTerminal(",
                "\nexport async function assertExactPreparationTime(",
            ),
            0xb8ea_c146_6983_4af5,
        ),
        (
            part(RESERVATIONS, "function mapReservation(", "\n}\n"),
            0x7c44_b5f6_ce38_546e,
        ),
        (
            part(RESERVATIONS, "function mapTerminal(", "\n}\n"),
            0x45ba_9d50_e01b_b607,
        ),
        (
            part(
                RESERVATION_RULES,
                "function assertText(",
                "\nexport type MemoryReservationConfig",
            ),
            0x2a8c_2673_01fa_6cf0,
        ),
        (
            part(
                TYPES,
                "export const POSTGRES_RETRYABLE_TRANSIENT_CODES",
                ";\n",
            ),
            0x60f7_8436_ed4a_faea,
        ),
        // A COMMIT without an answer.
        (
            part(
                TYPES,
                "const unknownCommitOutcomes",
                "\nconst transactionBegin",
            ),
            0x8783_80e0_314d_dcce,
        ),
        (
            part(
                TYPES,
                "    const commit = await client.query(\"COMMIT\")",
                "\n    ended = true;",
            ),
            0xd026_2f94_bc0e_9fbe,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter(|(text, pin)| hash(text) != *pin)
        .map(|(text, _)| format!("{:#018x} {}", hash(text), text.lines().next().unwrap()))
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}
