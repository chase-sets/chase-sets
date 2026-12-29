//! Loads and plans the pages of `round-inputs-native-parity.db.test.ts` from its
//! marked loopback database. The first line in names the logins; every other
//! line in is a page, and each line out its rounds or why it has none. A page that
//! names a seller's stock is answered with what each item would be listed at.
//! Connection fields are never written out.

use std::{
    cell::RefCell,
    collections::HashMap,
    io::{self, BufRead, Write},
    num::NonZeroU32,
    time::Duration,
};

use chase_sets_pricing_economics_resolver::postgres::TERMS;
use chase_sets_pricing_repricing_round_inputs::{
    Product,
    opening::Stock,
    postgres::{INVENTORY, Loaded, Policy, load, opening_prices},
    private_curve::Policies,
};
use chase_sets_pricing_repricing_round_planner::plan_round;
use chase_sets_projection_runner::{
    js,
    postgres::{
        Endpoint, Error, Handler,
        contexts::keep,
        job::{Job, JobPass, Schedule, run_job_fenced},
    },
};
use serde::Deserialize;
use serde_json::{Value, json};
use url::Url;

const DB: &str = "pricing_round_inputs_parity";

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

/// A seller's stock that is not listed.
#[derive(Deserialize)]
struct Unlisted {
    seller: String,
    stock: Vec<Stock>,
}

/// A page to load in a transaction of Pricing's.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    captured_at: String,
    #[serde(default)]
    products: Vec<Product>,
    #[serde(default)]
    opening: Option<Unlisted>,
    policy: Policy,
    /// What the curves of a seller's own market are built by.
    private: Policies,
    #[serde(skip)]
    answer: RefCell<Value>,
}

impl Page {
    fn planned(&self, Loaded { round, withheld }: &Loaded) -> Value {
        let (member, answer) = match plan_round(round, &self.captured_at, &self.policy.plan) {
            Ok(planned) => ("evaluations", json!(planned.evaluations)),
            Err(refusal) => ("thrown", refusal.to_string().into()),
        };
        json!({ "inputs": round.json(), "withheld": withheld, member: answer })
    }
}

impl Job for Page {
    const SCHEDULE: Schedule = Schedule {
        name: "pricing.round-inputs-parity",
        target: "pricing",
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(40),
    };
    type Item = ();

    async fn due(&self, _: &mut Handler<'_>) -> Result<Vec<()>, Error> {
        Ok(vec![()])
    }

    async fn run(&self, handler: &mut Handler<'_>, _: &()) -> Result<bool, Error> {
        let at = &self.captured_at;
        if let Some(Unlisted { seller, stock }) = &self.opening {
            let own = opening_prices(handler, seller, stock, at, &self.policy, &self.private);
            self.answer.replace(match own.await? {
                Ok(prices) => json!({ "prices": prices }),
                Err(code) => json!({ "withheld": code }),
            });
            return Ok(true);
        }
        let rounds = load(handler, &self.products, at, &self.policy, &self.private).await?;
        let answer = rounds.iter().map(|own| self.planned(own)).collect();
        self.answer.replace(answer);
        Ok(true)
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut lines = io::stdin().lock().lines();
    let fixture: Fixture = serde_json::from_str(&lines.next().ok_or("no fixture")??)?;
    let login = |context| Login::new(&fixture, context).ok_or("fixture refused");
    let (target, control) = (login("pricing")?, login("control")?);
    let (terms, inventory) = (login(TERMS)?, login(INVENTORY)?);
    assert!(keep([
        (TERMS, terms.endpoint()),
        (INVENTORY, inventory.endpoint())
    ]));
    let mut out = io::stdout().lock();
    for line in lines {
        let page: Page = serde_json::from_str(&line?)?;
        // Due again a millisecond on, which opening the sessions takes.
        let pass = run_job_fenced(&page, 1, target.endpoint(), control.endpoint(), DB).await;
        let answer = match pass {
            Ok(JobPass::Ran { ran: 1, .. }) => page.answer.take(),
            Ok(pass) => json!(format!("{pass:?}")),
            Err(error) => json!(format!("{error:?}")),
        };
        writeln!(out, "{}", js::identity(&answer))?;
    }
    Ok(())
}
