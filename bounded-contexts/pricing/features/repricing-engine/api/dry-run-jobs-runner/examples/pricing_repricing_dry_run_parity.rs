//! Runs passes of the lane for `repricing-dry-run-native-parity.db.test.ts` over its
//! marked loopback database. The first line in names the logins; every other line in
//! asks for a pass, and each line out says whether it found a job.
//! Connection fields are never written out.
// As in the crate itself.
#![recursion_limit = "256"]

use std::{
    collections::HashMap,
    io::{self, BufRead, Write},
};

use chase_sets_pricing_repricing_dry_run_jobs_runner::postgres::{
    Endpoint, FURTHER, JobPass, run_dry_runs,
};
use chase_sets_projection_runner::postgres::contexts::keep;
use serde::Deserialize;
use serde_json::Value;
use url::Url;

const DB: &str = "pricing_repricing_dry_run_parity";

#[derive(Deserialize)]
struct Fixture {
    marker: String,
    /// The address of each context's login.
    logins: HashMap<String, String>,
}

/// A context's login, whose role and schema bear one name.
struct Login {
    url: String,
    name: String,
    comment: String,
}

impl Login {
    fn new(fixture: &Fixture, context: &str) -> Option<Self> {
        let url = fixture.logins.get(context)?.clone();
        let name = format!("{DB}_{}", context.replace('-', "_"));
        let address = Url::parse(&url).ok()?;
        let own = address.host_str() == Some("localhost")
            && address.port().is_some_and(|port| port != 5432)
            && address.path().strip_prefix('/') == Some(DB)
            && address.username() == name;
        let comment = format!("{DB}:{}", fixture.marker);
        own.then_some(Self { url, name, comment })
    }

    fn endpoint(&self) -> Endpoint<'_> {
        Endpoint {
            url: &self.url,
            database: DB,
            role: &self.name,
            schema: &self.name,
            database_comment: Some(&self.comment),
        }
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut lines = io::stdin().lock().lines();
    let fixture: Fixture = serde_json::from_str(&lines.next().ok_or("no fixture")??)?;
    let login = |context| Login::new(&fixture, context).ok_or("fixture refused");
    let (target, control) = (login("pricing")?, login("control")?);
    let further = FURTHER
        .iter()
        .map(|context| login(context))
        .collect::<Result<Vec<_>, _>>()?;
    assert!(keep(
        FURTHER
            .iter()
            .copied()
            .zip(further.iter().map(Login::endpoint))
    ));
    let mut out = io::stdout().lock();
    for line in lines {
        serde_json::from_str::<Value>(&line?)?;
        // Due again a millisecond on, which opening the sessions takes.
        let answer = match run_dry_runs(1, target.endpoint(), control.endpoint(), DB).await {
            Ok(done) => match done.pass {
                JobPass::Ran { due: 0, .. } => "idle".into(),
                JobPass::Ran { .. } => "ran".into(),
                pass => format!("{pass:?}"),
            },
            Err(error) => format!("{error:?}"),
        };
        serde_json::to_writer(&mut out, &answer)?;
        writeln!(out)?;
    }
    Ok(())
}
