//! `chase-sets-platform-api activate-agent-grant-revocation --support|--status`: what the release script asks the
//! TypeScript command of the same name in a pod, and in the same words. It never turns anything on. Nothing runs it yet.
//!
//! What it tells goes into a public log, so a failure is one code and what kind of failure it is.

use crate::config::database_setting;
use chase_sets_agent_authorizations_api::release::{Untold, status};
use chase_sets_event_store::{DbError, Limits, Pool};
use chase_sets_managed_postgres::{ConnectionError, connect};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::timeout;

/// The argument that asks for this in place of the host.
pub const COMMAND: &str = "activate-agent-grant-revocation";
const SUPPORT: &str = "--support";
const STATUS: &str = "--status";
/// `AGENT_GRANT_REVOCATION_SUPPORT_VERSION`
const VERSION: u8 = 1;

const WAIT: Duration = Duration::from_secs(10);
const LIMITS: Limits = Limits {
    connections: 1,
    idle: Duration::from_secs(30),
    wait: WAIT,
    idle_transaction: Some(Duration::from_secs(15)),
};

/// A code the release script knows, and what kind of failure it stands for.
#[derive(Clone, Debug, Eq, PartialEq)]
struct Refusal {
    code: &'static str,
    category: &'static str,
    /// The database's own code for it.
    state: Option<String>,
}

const fn refusal(code: &'static str, category: &'static str) -> Refusal {
    Refusal {
        code,
        category,
        state: None,
    }
}

const NOT_HERE: Refusal = refusal("revocation_activation_refused", "unknown");
const UNREAD: Refusal = refusal("revocation_status_database_read_failed", "unknown");
const DATABASE: &str = "database_connectivity";
const NO_LOGIN: Refusal = refusal("revocation_status_database_auth_failed", DATABASE);
const NO_CONNECTION: Refusal = refusal("revocation_status_database_connection_failed", DATABASE);

impl Refusal {
    /// `statusFailure` of the code PostgreSQL refused a statement with.
    fn of(state: String) -> Self {
        let refused = match &*state {
            "42501" => refusal(
                "revocation_status_database_permission_denied",
                "schema_permission",
            ),
            "42P01" | "42703" | "3F000" => refusal(
                "revocation_status_database_schema_missing",
                "schema_permission",
            ),
            "57014" => refusal("revocation_status_database_query_cancelled", "application"),
            _ => UNREAD,
        };
        Self {
            state: Some(state),
            ..refused
        }
    }

    /// `activationDiagnostic`. No release is named, because none is asked about.
    fn told(&self, setting: impl Fn(&str) -> Option<String>) -> Value {
        let number = |name: &str| {
            let text = setting(name).unwrap_or_default();
            let is_one = !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
            is_one.then_some(text)
        };
        let run = number("GITHUB_RUN_ID").zip(number("GITHUB_RUN_ATTEMPT"));
        let run = run.map_or("unknown/unknown".into(), |(id, attempt)| {
            format!("{id}/{attempt}")
        });
        json!({
            "schemaVersion": "agent-grant-revocation-diagnostic/v1",
            "evidenceId": run,
            "environment": "unknown",
            "releaseCommit": "unknown",
            "imageDigest": "unknown",
            "identity": { "state": "unknown" },
            "sqlstateClass": self.state.as_deref().and_then(|state| state.get(..2)).unwrap_or("unknown"),
            "code": self.code,
            "failureCategory": self.category,
        })
    }
}

/// Whether it could be told. `arguments` are those after [`COMMAND`], `say` is for what was asked and `complain` for why
/// it is not told.
pub async fn run(
    arguments: &[String],
    setting: impl Fn(&str) -> Option<String>,
    say: impl Fn(String),
    complain: impl Fn(String),
) -> bool {
    let arguments: Vec<&str> = arguments.iter().map(String::as_str).collect();
    let told = match arguments.as_slice() {
        [SUPPORT, ..] => Ok(json!({ "supportVersion": VERSION })),
        [STATUS] => ask(&setting).await,
        [] => {
            complain(
                "The TypeScript command of this name turns revocations on, not this one.".into(),
            );
            Err(NOT_HERE)
        }
        [first, ..] => Err(refusal(
            "revocation_activation_arguments_invalid",
            if *first == STATUS {
                "application"
            } else {
                "unknown"
            },
        )),
    };
    match told {
        Ok(told) => say(told.to_string()),
        Err(refused) => {
            complain(refused.code.into());
            complain(refused.told(setting).to_string());
            return false;
        }
    }
    true
}

async fn ask(setting: impl Fn(&str) -> Option<String>) -> Result<Value, Refusal> {
    let url = setting(&database_setting("identity")).filter(|url| !url.trim().is_empty());
    let Some(url) = url else {
        return Err(refusal("revocation_activation_database_missing", DATABASE));
    };
    match status(&Pool::new(&url, LIMITS)).await {
        Ok(told) => Ok(told),
        Err(Untold::Unproven) => Err(refusal("revocation_support_floor", "application")),
        Err(Untold::Db(DbError::Refused(state))) => Err(Refusal::of(state)),
        // A pool does not tell one from the other, and only one of them passes by itself.
        Err(Untold::Db(DbError::Unavailable)) => match timeout(WAIT, connect(&url)).await {
            Ok(Err(ConnectionError::LoginRefused)) => Err(NO_LOGIN),
            _ => Err(NO_CONNECTION),
        },
        Err(Untold::Db(DbError::Lost)) => Err(NO_CONNECTION),
        Err(Untold::Db(DbError::Column) | Untold::Unread) => Err(UNREAD),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// Whether it is fine, what it says and what it complains of.
    async fn told(arguments: &[&str], settings: &[(&str, &str)]) -> (bool, String, Vec<String>) {
        let (said, complaints) = (RefCell::new(Vec::new()), RefCell::new(Vec::new()));
        let arguments: Vec<String> = arguments.iter().map(|one| (*one).to_owned()).collect();
        let setting = |name: &str| {
            let found = settings.iter().find(|(known, _)| *known == name);
            found.map(|(_, value)| (*value).to_owned())
        };
        let (say, complain) = (
            |line: String| said.borrow_mut().push(line),
            |line: String| complaints.borrow_mut().push(line),
        );
        let is_fine = run(&arguments, setting, say, complain).await;
        (
            is_fine,
            said.into_inner().join("\n"),
            complaints.into_inner(),
        )
    }

    #[tokio::test]
    async fn it_tells_what_it_supports_without_a_database() {
        for arguments in [&["--support"][..], &["--support", "more"]] {
            let (is_fine, said, complaints) = told(arguments, &[]).await;
            assert!(is_fine && complaints.is_empty());
            assert_eq!(said, r#"{"supportVersion":1}"#);
        }
    }

    #[tokio::test]
    async fn it_turns_nothing_on_and_takes_no_other_arguments() {
        let identity = [("DATABASE_URL_IDENTITY", "postgresql://nowhere.invalid/none")];
        let (is_fine, said, complaints) = told(&[], &identity).await;
        assert!(!is_fine && said.is_empty());
        assert!(complaints[0].contains("TypeScript"));
        assert_eq!(complaints[1], "revocation_activation_refused");
        let refused = "revocation_activation_arguments_invalid";
        for (arguments, category) in [
            (&["--status", "more"][..], "application"),
            (&["status"], "unknown"),
        ] {
            let (is_fine, said, complaints) = told(arguments, &identity).await;
            assert!(!is_fine && said.is_empty());
            assert_eq!(complaints[0], refused);
            let diagnostic: Value = serde_json::from_str(&complaints[1]).unwrap();
            assert_eq!(diagnostic["failureCategory"], category);
        }
    }

    #[tokio::test]
    async fn a_failure_names_the_run_and_no_address() {
        let run = [("GITHUB_RUN_ID", "12"), ("GITHUB_RUN_ATTEMPT", "3")];
        let (_, _, complaints) = told(&["--status"], &run).await;
        assert_eq!(complaints[0], "revocation_activation_database_missing");
        assert!(complaints[1].contains(r#""evidenceId":"12/3""#));
        let hidden = "postgresql://me:hidden@nowhere.invalid/none";
        let settings = [("GITHUB_RUN_ID", "12 "), ("DATABASE_URL_IDENTITY", hidden)];
        let (is_fine, _, complaints) = told(&["--status"], &settings).await;
        assert!(!is_fine);
        assert_eq!(complaints[0], NO_CONNECTION.code);
        assert!(complaints[1].contains(r#""evidenceId":"unknown/unknown""#));
        assert!(!complaints.concat().contains("nowhere"));
    }

    #[test]
    fn what_the_database_refuses_has_a_code_of_its_own() {
        for (state, code, category, class) in [
            (
                "42501",
                "revocation_status_database_permission_denied",
                "schema_permission",
                "42",
            ),
            (
                "3F000",
                "revocation_status_database_schema_missing",
                "schema_permission",
                "3F",
            ),
            (
                "57014",
                "revocation_status_database_query_cancelled",
                "application",
                "57",
            ),
            ("XX000", UNREAD.code, "unknown", "XX"),
        ] {
            let told = Refusal::of(state.into()).told(|_| None);
            assert_eq!(told["code"], code);
            assert_eq!(told["failureCategory"], category);
            assert_eq!(told["sqlstateClass"], class);
        }
    }
}
