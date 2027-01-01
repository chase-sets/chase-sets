//! How many calls run at once, in all and for each caller: `createMcpToolCallLimiterFromRealtime`. They
//! are counted in the platform's own database, together with those the TypeScript API runs.

use crate::streams::{Held, Streams, Uncounted};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use sha2::{Digest, Sha256};
use std::num::NonZeroU32;

const ALL: &str = "mcp-tool:all-calls";
const ALL_BUSY: &str = "Too many MCP tool calls are already running. Retry shortly.";
const BUSY: &str = "Too many MCP tool calls are already running for this principal.";
const UNCOUNTED: &str = "MCP tool call limiter is unavailable.";

/// How many in all, how many reads for one caller, how many changes, and how many that ask somebody else.
pub const SETTINGS: [&str; 4] = [
    "MCP_MAX_CONCURRENT_TOOL_CALLS",
    "MCP_MAX_CONCURRENT_TOOL_CALLS_PER_PRINCIPAL",
    "MCP_MAX_CONCURRENT_WRITE_TOOL_CALLS_PER_PRINCIPAL",
    "MCP_MAX_CONCURRENT_EXTERNAL_PROVIDER_TOOL_CALLS_PER_PRINCIPAL",
];
const USUAL: [u32; 4] = [100, 8, 2, 2];

/// `McpToolCallLimitKind`
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Kind {
    Read,
    Write,
    Provider,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
            Self::Provider => "external-provider",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Most([NonZeroU32; 4]);

impl Most {
    /// A number that is not whole counts as none, as in the TypeScript API. None is refused by the name of
    /// its setting.
    pub fn read<'a>(setting: impl Fn(&str) -> Option<&'a str>) -> Result<Self, &'static str> {
        let mut most = USUAL.map(|usual| NonZeroU32::new(usual).expect("there is a place"));
        for (most, name) in most.iter_mut().zip(SETTINGS) {
            let Some(told) = setting(name) else { continue };
            let number = told.parse::<f64>().ok();
            let number = number.filter(|number| number.is_finite() && *number > 0.0);
            let number = number.ok_or(name)?;
            if number.fract() == 0.0 {
                *most = NonZeroU32::new(number as u32).ok_or(name)?;
            }
        }
        Ok(Self(most))
    }

    fn of(self, kind: Kind) -> NonZeroU32 {
        let [_, read, write, provider] = self.0;
        match kind {
            Kind::Read => read,
            Kind::Write => write,
            Kind::Provider => provider,
        }
    }
}

/// Where a call arrives. Each has places of its own for a caller, and all of them share those there are.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Door {
    /// `/mcp`
    #[default]
    Own,
    /// `/ucp/mcp`
    Shop,
}

/// Whom a call is counted for. None for what is not known.
#[derive(Clone, Copy, Debug, Default)]
pub struct Principal<'a> {
    pub door: Door,
    pub account: Option<&'a str>,
    pub actor: Option<&'a str>,
    pub grant: Option<&'a str>,
    /// The profile of the agent's platform.
    pub platform: Option<&'a str>,
    pub address: Option<&'a str>,
}

/// `mcpToolCallConnectionKey`
fn key(kind: Kind, of: Principal<'_>) -> String {
    let parts = [
        ("account", of.account),
        ("actor", of.actor),
        ("grant", of.grant),
        ("agent", of.platform),
        ("client", of.address),
    ];
    let parts = parts.into_iter().filter_map(|(name, id)| {
        let id = id.filter(|id| !id.is_empty())?;
        Some(format!("{name}:{id}"))
    });
    let mut who = parts.collect::<Vec<_>>().join("|");
    if who.is_empty() {
        who = "anonymous".into();
    }
    let hash = URL_SAFE_NO_PAD.encode(Sha256::digest(who));
    let door = match of.door {
        Door::Own => "native-mcp",
        Door::Shop => "ucp-mcp",
    };
    format!("mcp-tool:{door}:{}:{hash}", kind.name())
}

pub struct Places {
    pub streams: Streams,
    pub most: Most,
}

/// The two places of one call.
pub struct Taken([Held; 2]);

impl Taken {
    /// Before the caller is answered, whose next call then finds them free.
    pub async fn give_back(self) {
        for held in self.0 {
            held.give_back().await;
        }
    }
}

impl Places {
    /// A place for a call, or why there is none.
    pub async fn take(&self, kind: Kind, of: Principal<'_>) -> Result<Taken, &'static str> {
        let place = async |key: String, most, busy| match self.streams.place(key, most).await {
            Ok(Some(held)) => Ok(held),
            Ok(None) => Err(busy),
            Err(Uncounted) => Err(UNCOUNTED),
        };
        let all = place(ALL.into(), self.most.0[0], ALL_BUSY).await?;
        match place(key(kind, of), self.most.of(kind), BUSY).await {
            Ok(own) => Ok(Taken([own, all])),
            Err(why) => {
                all.give_back().await;
                Err(why)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_caller_is_counted_by_all_that_is_known_of_them() {
        // `createHash("sha256").update("anonymous").digest("base64url")`
        assert_eq!(
            key(Kind::Read, Principal::default()),
            "mcp-tool:native-mcp:read:Lxg6TmRJOvPzd_dF7aUCNjzT5-9uTSZtREdY3gqF_Mg"
        );
        let known = Principal {
            account: Some("acc_1"),
            actor: Some("usr_1"),
            grant: Some(""),
            address: Some("192.0.2.1"),
            ..Principal::default()
        };
        let told = key(Kind::Provider, known);
        let expected =
            URL_SAFE_NO_PAD.encode(Sha256::digest("account:acc_1|actor:usr_1|client:192.0.2.1"));
        assert_eq!(
            told,
            format!("mcp-tool:native-mcp:external-provider:{expected}")
        );
        let shops = Principal {
            door: Door::Shop,
            grant: Some("grt_1"),
            platform: Some("https://agent.example"),
            ..known
        };
        let named =
            "account:acc_1|actor:usr_1|grant:grt_1|agent:https://agent.example|client:192.0.2.1";
        let expected = URL_SAFE_NO_PAD.encode(Sha256::digest(named));
        assert_eq!(
            key(Kind::Write, shops),
            format!("mcp-tool:ucp-mcp:write:{expected}")
        );
    }

    #[test]
    fn the_settings_are_read_as_the_typescript_reads_them() {
        let read = |told: &'static str| Most::read(|name| (name == SETTINGS[1]).then_some(told));
        let of = |most: Most| most.0.map(NonZeroU32::get);
        assert_eq!(of(Most::read(|_| None).unwrap()), USUAL);
        assert_eq!(of(read("3").unwrap()), [100, 3, 2, 2]);
        assert_eq!(of(read("2.5").unwrap()), USUAL);
        for wrong in ["0", "-1", "many", "Infinity"] {
            assert_eq!(read(wrong), Err(SETTINGS[1]), "{wrong}");
        }
    }
}
