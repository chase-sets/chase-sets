use chase_sets_discovery_account_detail::{Account, Details, Request, response};
use serde::Deserialize;
use std::io;

#[derive(Deserialize)]
#[serde(tag = "step", rename_all = "lowercase")]
enum Step {
    Lookup {
        request: Request,
    },
    Followups {
        request: Request,
        account: Option<Account>,
    },
    Response {
        account: Option<Account>,
        details: Option<Details>,
    },
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let input = serde_json::from_reader(io::stdin().lock())?;
    let out = io::stdout().lock();
    match input {
        Step::Lookup { request } => serde_json::to_writer(out, &request.lookup())?,
        Step::Followups { request, account } => {
            serde_json::to_writer(out, &request.followups(account.as_ref()))?
        }
        Step::Response { account, details } => {
            serde_json::to_writer(out, &response(account, details)?)?
        }
    }
    Ok(())
}
