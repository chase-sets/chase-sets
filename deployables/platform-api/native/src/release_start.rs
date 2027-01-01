//! `chase-sets-platform-api release-start`: what a release does first in the platform's own database, once its schema
//! is there and while no worker runs. Nothing runs it yet. The log can be public, so a line holds counts and names of
//! settings, and never an address.

use crate::config::{PLATFORM_CONTROL, database_setting, verified};
use chase_sets_event_store::{DbError, Limits, Pool};
use chase_sets_platform_control_api::release;
use std::time::Duration;

/// The argument that asks for this in place of the host.
pub const COMMAND: &str = "release-start";
const MARK: &str = "[release-start]";

/// Told by [`crate::workers_stopped`]: the deployments of which no pod is left.
const GONE: &str = "CHASE_SETS_QUIESCED_DEPLOYMENTS";
/// What every platform worker calls itself.
const WORKER: &str = "platform-worker";

const LIMITS: Limits = Limits {
    connections: 1,
    idle: Duration::from_secs(30),
    wait: Duration::from_secs(10),
    idle_transaction: Some(Duration::from_secs(15)),
};

/// `quiescedDeploymentsIncludePlatformWorker`: a deployment's name begins with its release's.
fn names_the_worker(gone: &str) -> bool {
    gone.split(',').map(str::trim).any(|name| {
        name.strip_suffix(WORKER)
            .is_some_and(|release| release.is_empty() || release.ends_with('-'))
    })
}

/// Whether all of it is done. What was done stays when a later step fails, and a further run does the rest.
pub async fn run(setting: impl Fn(&str) -> Option<String>, say: impl Fn(String)) -> bool {
    let say = |line: &str| say(format!("{MARK} {line}"));
    let name = database_setting(PLATFORM_CONTROL);
    let Some(url) = setting(&name).filter(|url| !url.trim().is_empty()) else {
        say(&format!("failed: {name} is not set."));
        return false;
    };
    let url = verified(
        url.trim().to_owned(),
        setting("DEPLOYMENT_ENVIRONMENT").as_deref(),
    );
    let is_gone = setting(GONE).is_some_and(|gone| names_the_worker(&gone));
    match started(&Pool::new(&url, LIMITS), is_gone, say).await {
        Ok(()) => true,
        Err(error) => {
            say(&format!("failed: {error}."));
            false
        }
    }
}

async fn started(pool: &Pool, is_gone: bool, say: impl Fn(&str)) -> Result<(), DbError> {
    let mut db = pool.session().await?;
    let lost = release::requeue_lost(&mut db).await?;
    say(&format!(
        "{lost} projection operations whose worker was gone wait again or are cancelled"
    ));
    if is_gone {
        release::workers_gone(&mut db, WORKER).await?;
        say("it is stored that no worker of an earlier release runs");
    } else {
        say("nobody has said that the workers are gone, so nothing is stored about them");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn a_worker_is_known_by_the_end_of_its_deployments_name() {
        for (gone, is_worker) in [
            ("", false),
            (" , ", false),
            ("platform-worker", true),
            ("chase-sets-platform-worker", true),
            ("other, chase-sets-platform-worker ", true),
            ("notplatform-worker", false),
            ("chase-sets-platform-worker-2", false),
        ] {
            assert_eq!(names_the_worker(gone), is_worker, "{gone}");
        }
    }

    #[tokio::test]
    async fn it_needs_an_address_and_does_not_tell_it() {
        for (url, said) in [
            (
                None,
                "[release-start] failed: PLATFORM_CONTROL_DATABASE_URL is not set.",
            ),
            (
                Some(" "),
                "[release-start] failed: PLATFORM_CONTROL_DATABASE_URL is not set.",
            ),
        ] {
            let lines = RefCell::new(Vec::new());
            let setting = |_: &str| url.map(str::to_owned);
            assert!(!run(setting, |line| lines.borrow_mut().push(line)).await);
            assert_eq!(lines.take(), [said]);
        }
        let lines = RefCell::new(Vec::new());
        let setting = |_: &str| Some("postgresql://me:hidden@nowhere.invalid/none".to_owned());
        assert!(!run(setting, |line| lines.borrow_mut().push(line)).await);
        let said = lines.take().join("\n");
        assert!(said.contains("failed") && !said.contains("hidden") && !said.contains("nowhere"));
    }
}
