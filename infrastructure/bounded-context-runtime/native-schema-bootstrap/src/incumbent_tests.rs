//! The TypeScript this crate follows. When it changes, carry the change over, or see that nothing here
//! depends on it, and then take the hash the failure names.

use crate::{
    apply::{
        INVALID_INDEXES_SQL, LEDGER, LEDGER_SQL, LOCK_HOLDERS_SQL, LOG_TABLES_SQL,
        UNLOGGED_TABLES_SQL,
    },
    lock::NAMESPACE,
};

const SCHEMA: &str = include_str!("../../schema.ts");
const CONTROL_PLANE: &str = include_str!("../../../platform-runtime/control-plane.ts");

/// FNV-1a.
fn hash(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[test]
fn the_typescript_is_the_one_this_follows() {
    let schema = SCHEMA.replace('\r', "");
    let control = CONTROL_PLANE.replace('\r', "");
    let pins: [(&str, &str, &str, u64); 8] = [
        // Waits and tries.
        (
            &schema,
            "const DATABASE_RETRY_DELAY_MS",
            "const PROJECTION_STATUS_REFRESH",
            0x4c97_7234_d7b0_a72b,
        ),
        (
            &schema,
            "export async function waitForDatabase(",
            "export function composeModuleSchemaSql",
            0xe5c7_a5e7_d93a_aec1,
        ),
        (
            &schema,
            "export async function applyContextSchema(",
            "\nfunction schemaBootstrapLockTimeoutSetting(",
            0x3d30_5843_f458_4397,
        ),
        (
            &schema,
            "function classifyPostgresSchemaBootstrapRetryableError(",
            "async function querySchemaBootstrapLock(",
            0xa39c_84f9_3792_d50a,
        ),
        (
            &schema,
            "async function querySchemaBootstrapLock(",
            "function schemaBootstrapAdvisoryLockDescription(",
            0x6fe7_9afc_d941_7feb,
        ),
        (
            &schema,
            "async function applySchemaMigration(",
            "function concurrentlyRefusingMigrationClient(",
            0x55b5_a456_c94d_a520,
        ),
        (
            &control,
            "export function platformControlPlaneSchemaMigrationSql(",
            "export async function bootstrapPlatformControlPlane(",
            0x351d_06dc_664b_0aa9,
        ),
        (
            &control,
            "export async function bootstrapPlatformControlPlane(",
            "\n/**",
            0x7bc5_aae8_0322_9dd5,
        ),
    ];
    let mut moved = Vec::new();
    for (source, from, to, expected) in pins {
        let start = source
            .find(from)
            .unwrap_or_else(|| panic!("{from} is gone"));
        let length = source[start..]
            .find(to)
            .unwrap_or_else(|| panic!("{to} is gone"));
        let found = hash(&source[start..start + length]);
        if found != expected {
            moved.push(format!("{from} {found:#x}"));
        }
    }
    assert!(moved.is_empty(), "{moved:#?}");
}

#[test]
fn both_runtimes_ask_the_same_and_take_the_same_lock() {
    let schema = SCHEMA
        .replace('\r', "")
        .replace("${SCHEMA_MIGRATIONS_TABLE}", LEDGER)
        .replace(r"\\", r"\");
    for sql in [
        INVALID_INDEXES_SQL,
        LEDGER_SQL,
        LOCK_HOLDERS_SQL,
        LOG_TABLES_SQL,
        UNLOGGED_TABLES_SQL,
    ] {
        assert!(schema.contains(&format!("`{sql}`")), "{sql}");
    }
    let name = |name: &str, value: &str| schema.contains(&format!("{name} = \"{value}\";"));
    assert!(name("SCHEMA_BOOTSTRAP_ADVISORY_LOCK_NAMESPACE", NAMESPACE));
    assert!(name("SCHEMA_MIGRATIONS_TABLE", LEDGER));
    let lock = "hashtextextended(($1::text || ':' || current_database()), 0)) AS acquired";
    assert!(schema.contains(lock));
}
