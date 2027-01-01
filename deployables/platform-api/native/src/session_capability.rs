//! `chase-sets-platform-api report-session-generation-capability <file>`: what this build knows of sign-ins that end
//! together, in the words of the TypeScript command of the same name. The receipt that
//! `scripts/agent-grant-revocation-release.mjs` takes asks that one in every pod; nothing runs this one yet. It asks no
//! database: the file is the schema exported with this release.

use crate::schema_look::schema_in;
use chase_sets_schema_bootstrap::Database;
use serde::Serialize;

/// The argument that asks for this in place of the host.
pub const COMMAND: &str = "report-session-generation-capability";
/// `SESSION_GENERATION_CAPABILITY_VERSION`. It stands for what `chase_sets_auth_request_actor` refuses and for what
/// `chase_sets_auth_api` stores a start against, so it is raised only after both follow. Their own`n/// `incumbent_tests.rs` hold the TypeScript of those checks and starts.
const VERSION: u8 = 1;
/// The database whose migrations are told.
const AUTH: &str = "auth";

/// `SessionGenerationCapabilityReport`
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report<'a> {
    schema_version: &'static str,
    capability_version: u8,
    commit: Option<String>,
    release: Option<String>,
    schema_ledger: Vec<&'a str>,
}

/// Whether it could be told. `arguments` are those after [`COMMAND`], `say` is for the report and `complain` for why
/// there is none.
pub fn run(
    arguments: &[String],
    setting: impl Fn(&str) -> Option<String>,
    say: impl Fn(String),
    complain: impl Fn(String),
) -> bool {
    let told = match arguments {
        [file] => report(file, setting),
        _ => Err("revocation_activation_arguments_invalid".into()),
    };
    match told {
        Ok(line) => {
            say(line);
            true
        }
        Err(why) => {
            complain(why);
            false
        }
    }
}

fn report(file: &str, setting: impl Fn(&str) -> Option<String>) -> Result<String, String> {
    let schema = schema_in(file)?;
    let auth = schema.contexts.iter().find(|context| context.name == AUTH);
    let auth = auth.ok_or("the schema file has no database of sign-ins.")?;
    // The file has those of the runtime, which every context gets, before a context's own.
    let is_own = |id: &str| {
        let has = |context: &Database| context.migrations.iter().any(|it| it.id == id);
        !schema.contexts.iter().all(has)
    };
    let own = auth.migrations.iter().map(|it| it.id.as_str());
    let named = |name: &str| setting(name).filter(|value| !value.is_empty());
    serde_json::to_string(&Report {
        schema_version: "auth-session-generation-capability/v1",
        capability_version: VERSION,
        commit: named("CHASE_SETS_IMPLEMENTATION_SHA"),
        release: named("CHASE_SETS_DEPLOYMENT_INSTANCE"),
        schema_ledger: own.filter(|id| is_own(id)).collect(),
    })
    .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn nothing_is_reported_without_the_one_file_that_was_exported() {
        let manifest = concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml");
        for (arguments, why) in [
            (&[][..], "revocation_activation_arguments_invalid"),
            (&["a", "b"], "revocation_activation_arguments_invalid"),
            (&["no such file"], "the schema file cannot be read"),
            (&[manifest], "the schema file is not one"),
        ] {
            let arguments: Vec<_> = arguments.iter().map(|it| (*it).to_owned()).collect();
            let complaints = RefCell::new(Vec::new());
            let say = |line: String| panic!("{line}");
            let complain = |line| complaints.borrow_mut().push(line);
            assert!(!run(&arguments, |_| None, say, complain));
            let complaints = complaints.into_inner();
            assert_eq!(complaints.len(), 1);
            assert!(complaints[0].starts_with(why), "{complaints:?}");
        }
    }
}
