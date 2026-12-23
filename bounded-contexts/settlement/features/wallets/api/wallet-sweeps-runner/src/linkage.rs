//! The account linkage closer's rules: which policy applies, and what the
//! stream of one cluster's linkage says next. A cluster is a payment instrument
//! or an address that several accounts share.
use chase_sets_projection_runner::{Fact, js};
use chase_sets_settlement_clearance_window::number;
use chase_sets_settlement_fulfillment_source_runner::{Stop, wallet::Event};
use serde_json::{Value, json};

pub const POLICY_KEY: &str = "settlement.account-linkage-flags";
const FLAGGED: &str = "settlement.account-linkage.flagged";
const CLEARED: &str = "settlement.account-linkage.cleared";
const SIGNALS: [&str; 2] = ["shared-instrument", "shared-address"];

/// `AccountLinkageFlagPolicyValue`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rules {
    pub minimum: u16,
    pub instrument: bool,
    pub address: bool,
}

/// `ACCOUNT_LINKAGE_FLAG_LAUNCH_POLICY_VALUE`.
pub const LAUNCH: Rules = Rules {
    minimum: 2,
    instrument: true,
    address: true,
};

/// The policy document in force. The incumbent's closer takes the launch policy
/// with none, and with one it cannot decode.
pub fn rules(document: Option<&Value>) -> Rules {
    document.and_then(decode).unwrap_or(LAUNCH)
}

/// `decodeAccountLinkageFlagPolicyValue`.
fn decode(document: &Value) -> Option<Rules> {
    let minimum = number(document.get("minimumClusterSize")?)?;
    if !(2.0..=1000.0).contains(&minimum) || minimum.fract() != 0.0 {
        return None;
    }
    Some(Rules {
        minimum: minimum as u16,
        instrument: document.get("sharedInstrumentEnabled")?.as_bool()?,
        address: document.get("sharedAddressEnabled")?.as_bool()?,
    })
}

/// `accountLinkageStreamId`. The clusters table checks the hash's form.
pub fn stream(hash: &str) -> String {
    format!("settlement.account-linkage-{hash}")
}

/// One cluster's linkage, folded from its whole stream.
#[derive(Debug, Default)]
pub struct Linkage {
    hash: Option<String>,
    signal: Option<String>,
    accounts: Vec<String>,
    flagged: bool,
}

impl Linkage {
    /// A fact that does not read as the incumbent writes it is refused, where
    /// the incumbent would carry what it says on.
    pub fn fold(history: &[Fact]) -> Result<Self, Stop> {
        let mut state = Self::default();
        for fact in history {
            let text = |name| fact.payload.get(name).and_then(Value::as_str);
            state.hash = Some(text("clusterHash").ok_or(Stop::Poison)?.into());
            match fact.kind.as_str() {
                FLAGGED => {
                    let signal = text("signalKind").filter(|s| SIGNALS.contains(s));
                    state.signal = Some(signal.ok_or(Stop::Poison)?.into());
                    let accounts = fact.payload.get("accountIds").and_then(Value::as_array);
                    state.accounts = accounts
                        .and_then(|ids| ids.iter().map(|id| Some(id.as_str()?.into())).collect())
                        .ok_or(Stop::Poison)?;
                    state.flagged = true;
                }
                CLEARED => state.flagged = false,
                _ => return Err(Stop::Poison),
            }
        }
        Ok(state)
    }

    /// `FlagAccountLinkage`: nothing for the accounts already flagged.
    pub fn flag(&self, hash: &str, signal: &str, accounts: &[String]) -> Result<Vec<Event>, Stop> {
        let accounts = normalized(accounts)?;
        self.same_cluster(hash)?;
        if self.signal.as_deref().is_some_and(|kind| kind != signal) {
            return Err(Stop::Poison);
        }
        if self.flagged && self.accounts == accounts {
            return Ok(Vec::new());
        }
        Ok(vec![(FLAGGED, payload(hash, signal, &accounts))])
    }

    /// `ClearAccountLinkage`, which repeats the accounts last flagged.
    pub fn clear(&self, hash: &str) -> Result<Vec<Event>, Stop> {
        self.same_cluster(hash)?;
        if !self.flagged {
            return Ok(Vec::new());
        }
        let signal = self.signal.as_deref().ok_or(Stop::Poison)?;
        let accounts = normalized(&self.accounts)?;
        Ok(vec![(CLEARED, payload(hash, signal, &accounts))])
    }

    fn same_cluster(&self, hash: &str) -> Result<(), Stop> {
        match &self.hash {
            Some(known) if known != hash => Err(Stop::Poison),
            _ => Ok(()),
        }
    }
}

/// `normalizeAccountIds`: at least two, each once, in JavaScript's order.
fn normalized(accounts: &[String]) -> Result<Vec<String>, Stop> {
    let mut accounts: Vec<String> = accounts.iter().map(|id| js::trim(id).into()).collect();
    js::sort(&mut accounts);
    accounts.dedup();
    if accounts.len() < 2 || accounts.iter().any(String::is_empty) {
        return Err(Stop::Poison);
    }
    Ok(accounts)
}

fn payload(hash: &str, signal: &str, accounts: &[String]) -> Value {
    json!({ "clusterHash": hash, "signalKind": signal, "accountIds": accounts })
}
