//! Why a connection's operations wait: `readAdditionalOutboundHold` in
//! Channels' `index.ts`, and the `channels.outbound-kill-switch` policy it
//! reads (`reconciliation/domain/policy.ts`).
use serde_json::Value;

pub const KILL_SWITCH_KEY: &str = "channels.outbound-kill-switch";

/// `ChannelOutboundKillSwitchPolicyValue`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct KillSwitch {
    pub held_provider_keys: Vec<String>,
    pub held_connection_ids: Vec<String>,
}

/// `decodeChannelOutboundKillSwitchPolicy`. None where it throws.
pub fn decode_kill_switch(raw: &Value) -> Option<KillSwitch> {
    let record = raw.as_object()?;
    let keys = ["heldProviderKeys", "heldConnectionIds"];
    if record.len() != keys.len() || keys.iter().any(|key| !record.contains_key(*key)) {
        return None;
    }
    Some(KillSwitch {
        held_provider_keys: sorted(record.get("heldProviderKeys")?)?,
        held_connection_ids: sorted(record.get("heldConnectionIds")?)?,
    })
}

/// `boundedSortedStrings`: at most 1,000 texts of 1 to 128 UTF-16 units,
/// strictly ascending by UTF-16 units.
fn sorted(value: &Value) -> Option<Vec<String>> {
    let entries = value.as_array().filter(|entries| entries.len() <= 1_000)?;
    let mut texts: Vec<String> = Vec::with_capacity(entries.len());
    for entry in entries {
        let text = entry.as_str()?;
        let units = text.encode_utf16().count();
        if !(1..=128).contains(&units) {
            return None;
        }
        if let Some(last) = texts.last()
            && last.encode_utf16().cmp(text.encode_utf16()) != std::cmp::Ordering::Less
        {
            return None;
        }
        texts.push(text.to_owned());
    }
    Some(texts)
}

/// A source of `AdditionalOutboundHold`, in the order the incumbent lists them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    Health,
    Cutover,
    OperatorKill,
}

/// The sources holding one connection. `kill_switch` is None where the
/// policy could not be resolved, which holds every connection as an operator's
/// stop would.
pub fn sources(
    health: bool,
    cutover: bool,
    kill_switch: Option<&KillSwitch>,
    connection: &str,
    provider: &str,
) -> Vec<Source> {
    let mut held = Vec::new();
    if health {
        held.push(Source::Health);
    }
    if cutover {
        held.push(Source::Cutover);
    }
    let killed = kill_switch.is_none_or(|policy| {
        policy.held_connection_ids.iter().any(|id| id == connection)
            || policy.held_provider_keys.iter().any(|key| key == provider)
    });
    if killed {
        held.push(Source::OperatorKill);
    }
    held
}

/// `readsAdmittedUnderHold`: whether the Live export and the order pull may
/// still read under these sources.
pub fn reads_admitted(sources: &[Source]) -> (bool, bool) {
    let live = sources
        .iter()
        .all(|source| matches!(source, Source::Health | Source::Cutover));
    let pull = sources.iter().all(|source| *source == Source::Health);
    (live, pull)
}
