//! Which contexts a worker works for, and where their databases are.

use crate::{Profile, Refusal, env::Env, refuse};

/// Every context the worker can work for, in the order of its registry.
const ALL: [&str; 20] = [
    "auth",
    "authenticity",
    "catalog",
    "channels",
    "checkout",
    "collections",
    "commercial-terms",
    "customer-feedback",
    "discovery",
    "fulfillment",
    "identity",
    "inventory",
    "marketplace",
    "notifications",
    "ordering",
    "payments",
    "platform-operations",
    "pricing",
    "public-presence",
    "settlement",
];

const LANDING: [&str; 8] = [
    "auth",
    "catalog",
    "fulfillment",
    "identity",
    "marketplace",
    "ordering",
    "platform-operations",
    "public-presence",
];

pub fn contexts(profile: Profile) -> &'static [&'static str] {
    match profile {
        Profile::Landing => &LANDING,
        Profile::Proof | Profile::Public => &ALL,
    }
}

/// A context and the address of its database.
#[derive(Clone, PartialEq, Eq)]
pub struct Named {
    pub context: &'static str,
    pub url: String,
}

/// Each address holds a password, so there is no `Debug`.
pub struct Databases {
    /// The control plane, at its pooler where there is one.
    pub control: String,
    /// The database of each context that has no address of its own.
    pub shared: Option<String>,
    /// At their poolers.
    pub contexts: Vec<Named>,
    /// Past the poolers, for what a pooler cannot do.
    pub direct: Vec<Named>,
    pub direct_control: Option<String>,
    /// Where the relay listens for commits.
    pub listeners: Vec<Named>,
    /// Where the worker listens for work.
    pub signals: Option<String>,
}

fn variable(prefix: &str, context: &str) -> String {
    let context = context.replace('-', "_").to_ascii_uppercase();
    format!("{prefix}_{context}")
}

impl Databases {
    pub(crate) fn read(env: &Env<'_>, profile: Profile) -> Result<Self, Refusal> {
        let named = |prefix: &str, contexts: &[&'static str]| {
            let urls = contexts.iter().filter_map(|context| {
                let url = env.text(&variable(prefix, context))?;
                Some(Named { context, url })
            });
            urls.collect::<Vec<_>>()
        };
        let shared = env.text("DATABASE_URL");
        let control = env.text("PLATFORM_CONTROL_DATABASE_URL");
        let Some(control) = control.or_else(|| shared.clone()) else {
            return refuse("PLATFORM_CONTROL_DATABASE_URL or DATABASE_URL is required.");
        };
        let own = contexts(profile);
        let contexts = named("DATABASE_URL", own);
        if shared.is_none() && contexts.len() < own.len() {
            let is_missing =
                |context: &&&str| !contexts.iter().any(|named| named.context == **context);
            let missing = own.iter().filter(is_missing);
            let missing: Vec<_> = missing
                .map(|context| variable("DATABASE_URL", context))
                .collect();
            return Err(Refusal(format!(
                "DATABASE_URL or per-context database URLs are required. Missing: {}.",
                missing.join(", ")
            )));
        }
        Ok(Self {
            control,
            shared,
            contexts,
            direct: named("BOOTSTRAP_DATABASE_URL", &ALL),
            direct_control: env.text("BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL"),
            listeners: named("WORKER_LISTENER_DATABASE_URL", own),
            signals: env.text("PLATFORM_WORK_SIGNAL_DATABASE_URL"),
        })
    }
}
