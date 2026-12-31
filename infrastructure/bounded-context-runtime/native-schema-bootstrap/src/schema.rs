//! The file that `deployables/platform-api/src/schema-export.ts` writes: every database's schema as data.

use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::fmt::Write;

const FORMAT: u32 = 1;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Schema {
    format: u32,
    /// The platform's own database.
    pub control: Database,
    pub contexts: Vec<Database>,
    /// Of all the databases above, so that none can be missing.
    digest: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Database {
    pub name: String,
    /// Applied at each bootstrap, before the migrations.
    pub sql: String,
    pub migrations: Vec<Migration>,
    pub digest: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Migration {
    pub id: String,
    pub description: String,
    pub statements: Vec<Statement>,
    /// There when the migration runs TypeScript: what does the same in an empty database.
    #[serde(default)]
    pub when_empty: Option<Vec<String>>,
    /// Its statements write the ledger row themselves.
    #[serde(default)]
    pub records_itself: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Statement {
    pub sql: String,
    /// The index it makes without a lock.
    #[serde(default)]
    pub builds: Option<String>,
}

/// Why the file cannot be used. Nothing is applied from it.
#[derive(Debug, Eq, PartialEq)]
pub enum Unreadable {
    /// It is not of this format, or cut off.
    Format,
    /// The named database's schema is not the one that was exported.
    Digest(String),
    /// A database is missing, or there is one that was not exported.
    Databases,
}

impl std::fmt::Display for Unreadable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Format => f.write_str("the schema file is not one this program reads"),
            Self::Digest(name) => write!(f, "the schema of {name} is not the one its digest names"),
            Self::Databases => {
                f.write_str("the schema file does not have the databases its digest names")
            }
        }
    }
}

impl std::error::Error for Unreadable {}

impl Schema {
    pub fn read(text: &str) -> Result<Self, Unreadable> {
        let schema: Self = serde_json::from_str(text).map_err(|_| Unreadable::Format)?;
        if schema.format != FORMAT || schema.contexts.is_empty() {
            return Err(Unreadable::Format);
        }
        for database in std::iter::once(&schema.control).chain(&schema.contexts) {
            if database.sql.trim().is_empty() || database.computed_digest() != database.digest {
                return Err(Unreadable::Digest(database.name.clone()));
            }
        }
        if schema.computed_digest() != schema.digest {
            return Err(Unreadable::Databases);
        }
        Ok(schema)
    }

    /// `databasesDigest` of the export: each database's digest, which has its name in it.
    fn computed_digest(&self) -> String {
        let mut hash = Sha256::new();
        count(&mut hash, self.contexts.len());
        for database in std::iter::once(&self.control).chain(&self.contexts) {
            text(&mut hash, &database.digest);
        }
        hex(hash)
    }
}

impl Database {
    /// `schemaDigest` of the export: each part with its length in bytes before it.
    pub(crate) fn computed_digest(&self) -> String {
        let mut hash = Sha256::new();
        text(&mut hash, &self.name);
        text(&mut hash, &self.sql);
        count(&mut hash, self.migrations.len());
        for migration in &self.migrations {
            text(&mut hash, &migration.id);
            text(&mut hash, &migration.description);
            count(&mut hash, migration.statements.len());
            for statement in &migration.statements {
                text(&mut hash, &statement.sql);
                text(&mut hash, statement.builds.as_deref().unwrap_or_default());
            }
            match &migration.when_empty {
                None => hash.update("any;"),
                Some(statements) => {
                    hash.update("empty;");
                    count(&mut hash, statements.len());
                    statements.iter().for_each(|sql| text(&mut hash, sql));
                }
            }
            hash.update(if migration.records_itself {
                "itself;"
            } else {
                "ledger;"
            });
        }
        hex(hash)
    }
}

fn hex(hash: Sha256) -> String {
    hash.finalize().iter().fold(String::new(), |mut hex, byte| {
        let _ = write!(hex, "{byte:02x}");
        hex
    })
}

fn text(hash: &mut Sha256, value: &str) {
    hash.update(format!("{}:", value.len()));
    hash.update(value);
}

fn count(hash: &mut Sha256, value: usize) {
    hash.update(format!("{value};"));
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::{Value, json};

    /// The schema that schema-export.test.ts works the digest out of.
    pub(crate) const DIGEST: &str =
        "901debcd86845d422382e017b9f06cdca7b619647a31c0e58a22273a3aade492";

    pub(crate) fn exported() -> Value {
        json!({
            "name": "cards",
            "sql": "CREATE TABLE cards (name text) -- Pok\u{e9}mon",
            "migrations": [
                { "id": "a", "description": "An index.", "statements": [
                    { "sql": "CREATE INDEX CONCURRENTLY cards_idx ON cards (name)", "builds": "cards_idx" }
                ] },
                { "id": "b", "description": "Data.", "statements": [], "whenEmpty": ["DELETE FROM cards"] },
                { "id": "c", "description": "Itself.", "statements": [{ "sql": "SELECT 1" }], "recordsItself": true }
            ],
            "digest": DIGEST
        })
    }

    /// What schema-export.test.ts works out for that schema as the platform's own and as the only context.
    const DATABASES: &str = "0f94a36b775bbd310a547a2b9be2f9ab18955fea44ad002240f3b90821874fa0";

    fn file(contexts: Value) -> Value {
        json!({ "format": 1, "control": exported(), "contexts": contexts, "digest": DATABASES })
    }

    fn read(file: &Value) -> Result<Schema, Unreadable> {
        Schema::read(&file.to_string())
    }

    #[test]
    fn the_digest_is_the_one_the_export_writes() {
        let schema = read(&file(json!([exported()]))).unwrap();
        assert_eq!(schema.contexts[0].computed_digest(), DIGEST);
        assert_eq!(
            schema.contexts[0].migrations[1]
                .when_empty
                .as_ref()
                .unwrap()
                .len(),
            1
        );
        assert!(schema.control.migrations[2].records_itself);
    }

    #[test]
    fn a_file_that_lost_or_changed_anything_is_refused() {
        let changes: [(&str, Value); 6] = [
            ("/contexts/0/name", json!("decks")),
            ("/contexts/0/sql", json!("CREATE TABLE cards ()")),
            (
                "/contexts/0/migrations/0/statements/0/builds",
                json!("other_idx"),
            ),
            ("/contexts/0/migrations/1/whenEmpty", json!([])),
            ("/contexts/0/migrations/2/recordsItself", json!(false)),
            ("/contexts/0/migrations", json!([])),
        ];
        for (at, value) in changes {
            let mut changed = file(json!([exported()]));
            *changed.pointer_mut(at).unwrap() = value;
            assert!(matches!(read(&changed), Err(Unreadable::Digest(_))), "{at}");
        }
        let mut newer = file(json!([exported()]));
        newer["format"] = json!(2);
        let mut unknown = file(json!([exported()]));
        unknown["contexts"][0]["migrations"][0]["runs"] = json!("this");
        for refused in [newer, unknown, file(json!([]))] {
            assert_eq!(read(&refused).unwrap_err(), Unreadable::Format);
        }
        for contexts in [json!([exported(), exported()]), json!([exported()])] {
            let mut other = file(contexts);
            if other["contexts"].as_array().unwrap().len() == 1 {
                other["digest"] = json!(DIGEST);
            }
            assert_eq!(read(&other).unwrap_err(), Unreadable::Databases);
        }
        let whole = file(json!([exported()])).to_string();
        assert_eq!(
            Schema::read(&whole[..whole.len() - 9]).unwrap_err(),
            Unreadable::Format
        );
    }
}
