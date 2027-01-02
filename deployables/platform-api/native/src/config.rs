//! What this process reads from its environment. Anything it cannot use stops it before it
//! listens: a host that guessed would answer for the wrong server.

use crate::{
    agent_commerce::{self, NAME as AGENT_COMMERCE},
    agent_tools::{Most, NAME as AGENT_TOOLS, grants_rule},
    authenticity_cases, local_files,
    ownership::{Ownership, OwnershipRefused},
    realtime,
    relay::{Upstream, UpstreamRefused},
    streams::{self, Control},
    wakes::Wakes,
};
use chase_sets_agent_authorizations_api::NAME as AGENT_AUTHORIZATIONS;
use chase_sets_agent_documents_api::{NAME as AGENT_DOCUMENTS, PublicKeys, SIGNING_KEYS};
use chase_sets_api_mounts::{Context, Patience, Relayed};
use chase_sets_auth_api::persona;
use chase_sets_catalog_promotions_api::{
    ACTIVATED, ADMITTED, NAME as CATALOG_PROMOTIONS, QUEUED, REAPPLY, SYNCED, Work, is_open,
};
use chase_sets_catalog_providers_api::{NAME as CATALOG_PROVIDERS, tells_connections};
use chase_sets_event_store::{
    Limits,
    room::{SIZES, Sizes},
};
use chase_sets_notifications_api::webhooks;
use chase_sets_operator_session_api::NAME as OPERATOR_SESSION;
use chase_sets_platform_operations_api::policy_console::NAME as POLICY_CONSOLE;
use chase_sets_realtime_lease::realtime_stream_lease::Limits as Places;
use chase_sets_seller_desk_api::NAME as SELLER_DESK;
use chase_sets_stripe::{
    Stripe, accounts::AccountsApi, is_live_publishable, key_kind, webhooks::Secrets,
};
use corten::http::Method;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fmt,
    num::NonZeroU32,
    time::Duration,
};

/// The contexts this process answers, separated by commas. Unset, it answers none and relays all.
pub const CONTEXTS: &str = "PLATFORM_API_NATIVE_CONTEXTS";
/// Single routes of those contexts handed back to the TypeScript API.
pub const EXCEPT: &str = "PLATFORM_API_NATIVE_EXCEPT";
/// The TypeScript API.
pub const UPSTREAM: &str = "PLATFORM_API_UPSTREAM";
/// What becomes of the requests this process does not answer. Unset, the TypeScript API answers them. `refused`
/// shows what would be missing without it.
const RELAYS: &str = "PLATFORM_API_RELAYS";
/// How much memory the answers under way may hold together, in MiB. Unset, half of what the chart gives
/// this process. A process that is given more can be told so here.
const ANSWERS: &str = "PLATFORM_API_NATIVE_ANSWERS_MIB";
/// Corten's own setting: the names it answers to. An owned route refuses any other.
const HOSTS: &str = "HOSTS";

/// Where staging may have a service of its own look suggestions up. Only the TypeScript API asks it, so
/// with it set the route below is not native.
const SUGGESTION_READER: &str = "DISCOVERY_SUGGESTION_READER_ORIGIN";
const SUGGESTIONS: &str = "/api/marketplace/items/suggest";
/// The search that asks Voyage what words mean, which takes a key.
const SEARCH: &str = "/api/marketplace/items";

/// The platform's own database, where the open streams of every process are counted. Without it, or
/// where the TypeScript API counts them elsewhere, streams stay with that API.
const CONTROL: &str = "PLATFORM_CONTROL_DATABASE_URL";
const LIMITER: &str = "REALTIME_STREAM_LIMITER";
const PLACE_MS: &str = "REALTIME_STREAM_LEASE_TTL_MS";
const RENEWAL_MS: &str = "REALTIME_STREAM_LEASE_RENEW_INTERVAL_MS";
/// With it the TypeScript API signs what a page names as the last it had. This host reads no signature,
/// so those streams then stay with that API.
const CURSOR_SECRET: &str = "REALTIME_CURSOR_SIGNING_SECRET";

/// The secret key of the platform's account at Stripe, under the name the native worker reads it by, and another
/// address than Stripe's own, for a stand-in on this machine. Without a key the routes that ask Stripe stay with
/// the TypeScript API.
const STRIPE_KEY: &str = "NATIVE_STRIPE_SECRET_KEY";
const STRIPE_BASE: &str = "NATIVE_STRIPE_API_BASE_URL";
/// What browsers are told of the same account.
const PUBLISHABLE_KEY: &str = "STRIPE_PUBLISHABLE_KEY";
/// Which of Stripe's interfaces the payout accounts are kept with, as the TypeScript API is told it.
const STRIPE_ACCOUNTS: &str = "STRIPE_CONNECT_ACCOUNTS_API";
const ASKING_STRIPE: &[&[(Method, &str)]] = &[
    chase_sets_settlement_api::ASKING_STRIPE,
    chase_sets_payments_api::ASKING_STRIPE,
    chase_sets_checkout_api::ASKING_STRIPE,
];
/// The databases that only the changes of a context read, by its name. Its `reads` name them too. Where the TypeScript
/// API makes all of its changes, this host starts without them.
const READ_BY_CHANGES: &[(&str, &[&str])] = &[
    (
        chase_sets_checkout_api::NAME,
        chase_sets_checkout_api::READ_BY_CHANGES,
    ),
    (
        chase_sets_inventory_api::NAME,
        chase_sets_inventory_api::READ_BY_CHANGES,
    ),
    (
        chase_sets_marketplace_api::NAME,
        chase_sets_marketplace_api::READ_BY_CHANGES,
    ),
];

/// What only the changes of this context read, as [`READ_BY_CHANGES`] has it.
fn read_by_changes(context: &str) -> &'static [&'static str] {
    let named = READ_BY_CHANGES.iter().find(|(name, _)| *name == context);
    named.map_or(&[], |(_, databases)| databases)
}

/// What Stripe signs its reports of payouts and payout accounts with, and what it signed them with before, separated
/// by commas. Without the first those reports stay with the TypeScript API, which may take another secret for it.
const CONNECT_SECRET: &str = "STRIPE_CONNECT_WEBHOOK_SECRET";
const CONNECT_SECRETS_BEFORE: &str = "STRIPE_CONNECT_WEBHOOK_SECRET_PREVIOUS";
/// The same of its reports of payments.
const PAYMENTS_SECRET: &str = "STRIPE_WEBHOOK_SECRET";
const PAYMENTS_SECRETS_BEFORE: &str = "STRIPE_WEBHOOK_SECRET_PREVIOUS";
/// The same of requests that are set apart by what they ask.
const ASKED_OF_STRIPE: &[&Relayed] = &[&chase_sets_payments_api::ASKED_OF_STRIPE];

/// Which deployment this is.
pub const ENVIRONMENT: &str = "DEPLOYMENT_ENVIRONMENT";

/// The TypeScript API reaches a preview's Postgres in plaintext. The connector here is always verified,
/// against the certificate authority the chart mounts for that release.
const PREVIEW_PLAINTEXT: &str = "?sslmode=disable";
const PREVIEW_VERIFIED: &str = "?sslmode=verify-full&sslrootcert=/var/run/secrets/chase-sets/preview-postgres/ca.crt&uselibpqcompat=true";

/// The address as the connector takes it. It still refuses every server but the preview's own.
pub fn verified(url: String, environment: Option<&str>) -> String {
    match url.strip_suffix(PREVIEW_PLAINTEXT) {
        Some(target) if environment == Some("preview") => format!("{target}{PREVIEW_VERIFIED}"),
        _ => url,
    }
}

/// The address of a context's database, for a command that runs in place of the host. None where it is not set.
pub fn database_address(
    setting: &impl Fn(&str) -> Option<String>,
    context: &str,
) -> Option<String> {
    let url = setting(&database_setting(context))?;
    let url = url.trim();
    let environment = setting(ENVIRONMENT);
    (!url.is_empty()).then(|| verified(url.to_owned(), environment.as_deref().map(str::trim)))
}

/// What every native context needs beside its own database: who is calling, and the rate limits.
pub const AUTH: &str = "auth";
pub const IDENTITY: &str = "identity";
pub const PLATFORM_OPERATIONS: &str = "platform-operations";
/// The platform's own database, which is no context's.
pub const PLATFORM_CONTROL: &str = "control";

/// The setting that says where the database of a context is, or the platform's own.
pub(crate) fn database_setting(name: &str) -> String {
    if name == PLATFORM_CONTROL || CONTROLLED.contains(&name) {
        return chase_sets_platform_control_api::DATABASE.to_owned();
    }
    let context = name.replace('-', "_").to_ascii_uppercase();
    format!("DATABASE_URL_{context}")
}

/// The mounts that are no context and have no database of their own, and the context that reads none here.
const NO_DATABASE: [&str; 16] = [
    AGENT_AUTHORIZATIONS,
    AGENT_COMMERCE,
    AGENT_DOCUMENTS,
    AGENT_TOOLS,
    CATALOG_PROMOTIONS,
    CATALOG_PROVIDERS,
    chase_sets_channels_api::connector::NAME,
    chase_sets_ebay_deletion_api::NAME,
    chase_sets_ebay_seller_api::NAME,
    OPERATOR_SESSION,
    POLICY_CONSOLE,
    SELLER_DESK,
    authenticity_cases::NAME,
    local_files::NAME,
    realtime::NAME,
    webhooks::NAME,
];
/// The mounts that are no context, and have the control database as their own.
const CONTROLLED: [&str; 2] = [
    chase_sets_platform_control_api::NAME,
    chase_sets_platform_control_api::health::NAME,
];

/// The databases of the contexts the enabled handlers read, and how their connections are kept.
/// The names, defaults and fallback are the TypeScript API's.
pub struct Databases {
    pub urls: BTreeMap<&'static str, String>,
    /// Those that only changes read which the TypeScript API makes. Their handlers are made all the same.
    pub left_out: BTreeSet<&'static str>,
    pub limits: Limits,
}

impl fmt::Debug for Databases {
    /// Without the addresses, which hold passwords.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Databases")
            .field("contexts", &self.urls.keys())
            .field("left_out", &self.left_out)
            .field("limits", &self.limits)
            .finish()
    }
}

pub struct Config {
    pub upstream: Upstream,
    /// Whether this process answers alone, and refuses what it would relay.
    pub is_alone: bool,
    pub ownership: Ownership,
    /// The routes another setting leaves to the TypeScript API, and why.
    pub handed_back: Vec<(&'static str, &'static str)>,
    /// Empty when no context is enabled.
    pub databases: Databases,
    /// What the enabled contexts read of the environment themselves.
    pub settings: HashMap<&'static str, String>,
    pub patience: Patience,
    /// How much answers may hold.
    pub room: Sizes,
    pub wakes: Wakes,
    /// None where streams stay with the TypeScript API.
    pub streams: Option<Control>,
    /// None where the routes that ask Stripe stay with the TypeScript API.
    pub stripe: Option<Stripe>,
}

impl fmt::Debug for Config {
    /// Of the settings the names only, since one may be a key.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Config")
            .field("upstream", &self.upstream)
            .field("is_alone", &self.is_alone)
            .field("ownership", &self.ownership)
            .field("handed_back", &self.handed_back)
            .field("databases", &self.databases)
            .field("settings", &self.settings.keys())
            .field("patience", &self.patience)
            .field("room", &self.room)
            .field("wakes", &self.wakes)
            .finish()
    }
}

#[derive(Debug, Eq, PartialEq)]
pub enum ConfigRefused {
    MissingUpstream,
    Upstream(UpstreamRefused),
    Ownership(OwnershipRefused),
    /// Without the public name every owned route would answer 421.
    MissingHosts,
    MissingDatabase(String),
    /// A setting that an enabled context needs.
    MissingSetting(&'static str),
    /// A setting that an enabled context cannot use, and why. The reason holds nothing of the value.
    UnusableSetting(&'static str, &'static str),
    NotPositive(&'static str),
    NotBoolean(&'static str),
    /// A place would end before it is renewed.
    RenewedTooLate,
    /// The keys of a Stripe account, or its address, cannot be used here.
    Stripe(StripeRefused),
}

/// Why, without a word of the key: `stripeKeyRefusal`.
#[derive(Debug, Eq, PartialEq)]
pub enum StripeRefused {
    NoSecretKey,
    NoPublishableKey,
    /// One is for tests and the other is live.
    Mismatch,
    LiveOutsideProduction,
    TestInProduction,
    RestrictedInProduction,
    Address,
    Accounts,
}

impl fmt::Display for StripeRefused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoSecretKey => write!(f, "{STRIPE_KEY} is no secret key of Stripe's"),
            Self::NoPublishableKey => {
                write!(f, "{PUBLISHABLE_KEY} is no publishable key of Stripe's")
            }
            Self::Mismatch => write!(
                f,
                "one of {STRIPE_KEY} and {PUBLISHABLE_KEY} is for tests and the other is live"
            ),
            Self::LiveOutsideProduction => write!(f, "{STRIPE_KEY} is live outside production"),
            Self::TestInProduction => write!(f, "{STRIPE_KEY} is for tests in production"),
            Self::RestrictedInProduction => write!(f, "{STRIPE_KEY} is restricted in production"),
            Self::Address => write!(f, "{STRIPE_BASE} is no address a key may be sent to"),
            Self::Accounts => write!(f, "{STRIPE_ACCOUNTS} must be v1 or v2"),
        }
    }
}

/// The account a key is for, where it may be used: as `loadStripeProviderConfig` refuses them, in its order.
fn stripe(
    key: &str,
    base: Option<&str>,
    publishable: Option<&str>,
    is_production: bool,
) -> Result<Stripe, StripeRefused> {
    let kind = key_kind(key).ok_or(StripeRefused::NoSecretKey)?;
    if let Some(publishable) = publishable {
        let is_live = is_live_publishable(publishable).ok_or(StripeRefused::NoPublishableKey)?;
        if is_live != kind.is_live {
            return Err(StripeRefused::Mismatch);
        }
    }
    match (is_production, kind.is_live) {
        (false, true) => Err(StripeRefused::LiveOutsideProduction),
        (true, false) => Err(StripeRefused::TestInProduction),
        (true, true) if kind.is_restricted => Err(StripeRefused::RestrictedInProduction),
        _ => match Stripe::new(key, base) {
            Some(stripe) => Ok(stripe),
            None if Stripe::new(key, None).is_none() => Err(StripeRefused::NoSecretKey),
            None => Err(StripeRefused::Address),
        },
    }
}

impl fmt::Display for ConfigRefused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingUpstream => write!(f, "{UPSTREAM} is not set"),
            Self::Upstream(refused) => write!(f, "{UPSTREAM}: {refused}"),
            Self::Ownership(refused) => write!(f, "{CONTEXTS} or {EXCEPT}: {refused}"),
            Self::MissingHosts => write!(
                f,
                "{HOSTS} must name the hosts the native contexts are called by"
            ),
            Self::MissingDatabase(name) => write!(f, "neither {name} nor DATABASE_URL is set"),
            Self::MissingSetting(name) => write!(f, "{name} is not set"),
            Self::UnusableSetting(name, why) => write!(f, "{name} {why}"),
            Self::NotPositive(name) => write!(f, "{name} must be a positive number"),
            Self::NotBoolean(name) => write!(f, "{name} must be true or false"),
            Self::RenewedTooLate => write!(f, "{RENEWAL_MS} must be less than {PLACE_MS}"),
            Self::Stripe(refused) => write!(f, "{refused}"),
        }
    }
}

impl Config {
    pub fn from(
        var: impl Fn(&str) -> Option<String>,
        known: &[&'static Context],
    ) -> Result<Self, ConfigRefused> {
        let set = |name: &str| {
            var(name)
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
        };
        let positive = |name: &'static str| {
            set(name)
                .map(|value| {
                    let parsed: Option<f64> = value.parse().ok();
                    parsed
                        .filter(|number| number.is_finite() && *number > 0.0)
                        .ok_or(ConfigRefused::NotPositive(name))
                })
                .transpose()
        };
        let duration = |name: &'static str| {
            positive(name)?
                .map(|ms| {
                    Duration::try_from_secs_f64(ms / 1_000.0)
                        .map_err(|_| ConfigRefused::NotPositive(name))
                })
                .transpose()
        };
        let ms = Duration::from_millis;
        // `getBooleanEnv`, off when unset.
        let is_on = |name: &'static str| {
            let value = set(name).map(|value| value.to_ascii_lowercase());
            match value.as_deref() {
                None | Some("0" | "false" | "no" | "off") => Ok(false),
                Some("1" | "true" | "yes" | "on") => Ok(true),
                Some(_) => Err(ConfigRefused::NotBoolean(name)),
            }
        };

        let upstream = set(UPSTREAM)
            .ok_or(ConfigRefused::MissingUpstream)?
            .parse()
            .map_err(ConfigRefused::Upstream)?;
        let is_alone = match set(RELAYS).as_deref() {
            None => false,
            Some("refused") => true,
            Some(_) => {
                let why = "must be refused, or not set";
                return Err(ConfigRefused::UnusableSetting(RELAYS, why));
            }
        };
        let mut ownership = Ownership::new(
            known,
            &set(CONTEXTS).unwrap_or_default(),
            &set(EXCEPT).unwrap_or_default(),
        )
        .map_err(ConfigRefused::Ownership)?;
        let is_elsewhere = set(SUGGESTION_READER).is_some();
        let cannot_search = !chase_sets_discovery_api::can_search(set);
        let wrong = "its settings lack a key or are wrong";
        let handed_back = [
            (
                is_elsewhere,
                Method::GET,
                SUGGESTIONS,
                "another service answers it",
            ),
            (cannot_search, Method::GET, SEARCH, wrong),
            (cannot_search, Method::POST, agent_commerce::SEARCH, wrong),
            (cannot_search, Method::POST, agent_commerce::TALK, wrong),
        ];
        let handed_back = handed_back
            .into_iter()
            .filter(|(is_so, method, path, _)| *is_so && ownership.hand_back(method, path))
            .map(|(_, _, path, why)| (path, why))
            .collect();
        if !is_open(Work::Promotion, set) {
            ownership.hand_back(&Method::POST, ADMITTED);
        }
        let [may_import, may_reapply] =
            [Work::Import, Work::Reapply].map(|work| is_open(work, set));
        if !may_reapply {
            ownership.hand_back(&Method::POST, REAPPLY);
        }
        if !may_import {
            ownership.hand_back(&Method::POST, SYNCED);
        }
        // One route for both kinds of job.
        if !may_import || !may_reapply {
            ownership.hand_back(&Method::POST, QUEUED);
        }
        if !is_open(Work::Activation, set) {
            ownership.hand_back(&Method::POST, ACTIVATED);
        }

        let photos = chase_sets_platform_operations_api::photos_left(set);
        for (method, path) in photos.chain(chase_sets_fulfillment_api::pictures_left(set)) {
            ownership.hand_back(&method, path);
        }
        let makes_changes = ownership.makes_changes(chase_sets_inventory_api::NAME);
        for (method, path) in chase_sets_inventory_api::corrections_left(makes_changes, set) {
            ownership.hand_back(&method, path);
        }

        // No host outside staging starts with the setting, whatever it answers. In staging a text that is no digest
        // matters only to one that answers the route.
        let mut leave = || ownership.hand_back(&Method::POST, persona::PERSONA);
        match persona::is_open(set) {
            Ok(true) => {}
            Ok(false) => {
                leave();
            }
            Err((name, why)) => {
                if leave() || why == persona::ELSEWHERE {
                    return Err(ConfigRefused::UnusableSetting(name, why));
                }
            }
        }

        // Only the mount that asks the Catalog's providers knows how they stand.
        let mut named = ownership.contexts().iter();
        let has_providers = named.any(|one| one.mount.name == CATALOG_PROVIDERS);
        if !has_providers || !tells_connections(set) {
            ownership.hand_back(&Method::GET, chase_sets_platform_control_api::CONNECTIONS);
        }

        if set(CURSOR_SECRET).is_some() {
            ownership.hand_back(&Method::GET, realtime::ACCOUNT);
            ownership.hand_back(&Method::GET, realtime::PUBLIC);
        }

        let environment = set(ENVIRONMENT);
        let stripe = set(STRIPE_KEY)
            .map(|key| {
                let (base, publishable) = (set(STRIPE_BASE), set(PUBLISHABLE_KEY));
                let is_production = environment.as_deref() == Some("production");
                let accounts = match set(STRIPE_ACCOUNTS) {
                    None => AccountsApi::default(),
                    Some(name) => AccountsApi::named(&name).ok_or(StripeRefused::Accounts)?,
                };
                let stripe = stripe(&key, base.as_deref(), publishable.as_deref(), is_production)?;
                let mut stripe = stripe.with_accounts(accounts);
                let secrets = |now, before| {
                    let now = set(now)?;
                    let before = set(before).unwrap_or_default();
                    let before = before.split(',').map(str::trim);
                    let secrets = before.filter(|secret| !secret.is_empty());
                    Some(Secrets::new(std::iter::once(&*now).chain(secrets)))
                };
                if let Some(connect) = secrets(CONNECT_SECRET, CONNECT_SECRETS_BEFORE) {
                    stripe = stripe.hearing(connect);
                }
                if let Some(payments) = secrets(PAYMENTS_SECRET, PAYMENTS_SECRETS_BEFORE) {
                    stripe = stripe.hearing_payments(payments);
                }
                Ok(stripe)
            })
            .transpose()
            .map_err(ConfigRefused::Stripe)?;
        if stripe.is_none() {
            for (method, path) in ASKING_STRIPE.iter().copied().flatten() {
                ownership.hand_back(method, path);
            }
            for asked in ASKED_OF_STRIPE {
                ownership.lacks_setting(asked);
            }
        } else {
            for asked in ASKED_OF_STRIPE {
                ownership.take_over(asked);
            }
        }

        if stripe.as_ref().and_then(Stripe::connect).is_none() {
            ownership.hand_back(&Method::POST, chase_sets_settlement_api::WEBHOOK);
        }
        if stripe.as_ref().and_then(Stripe::payments).is_none() {
            ownership.hand_back(&Method::POST, chase_sets_payments_api::WEBHOOK);
        }
        if !chase_sets_payments_api::is_told_here(stripe.as_ref(), environment.as_deref()) {
            ownership.hand_back(&Method::GET, chase_sets_payments_api::MODE);
        }

        let verified = |url: String| verified(url, environment.as_deref());
        let whole = |name: &'static str, usual: u32| {
            let given = positive(name)?.map_or(usual, |number| number as u32);
            NonZeroU32::new(given).ok_or(ConfigRefused::NotPositive(name))
        };
        let is_counted_here = !ownership.contexts().is_empty()
            && set(LIMITER).is_none_or(|limiter| limiter == "postgres");
        let streams = match set(CONTROL).filter(|_| is_counted_here) {
            Some(url) => {
                let control = Control {
                    url: verified(url),
                    limits: Places {
                        global: whole("REALTIME_MAX_ACTIVE_STREAMS", 1_000)?,
                        per_connection: whole("REALTIME_MAX_ACTIVE_STREAMS_PER_CONNECTION_KEY", 6)?,
                        ttl_ms: whole(PLACE_MS, 30_000)?,
                    },
                    renew_ms: whole(RENEWAL_MS, 10_000)?,
                };
                if control.renew_ms >= control.limits.ttl_ms {
                    return Err(ConfigRefused::RenewedTooLate);
                }
                Some(control)
            }
            None => {
                for route in streams::ROUTES {
                    ownership.hand_back(&Method::GET, route);
                }
                None
            }
        };
        // Who holds the streams tells of them.
        let is_held = |path| ownership.answered().any(|rule| rule.path == path);
        if ![realtime::ACCOUNT, realtime::PUBLIC]
            .into_iter()
            .all(is_held)
        {
            ownership.hand_back(&Method::GET, realtime::STATUS);
        }

        let mut urls = BTreeMap::new();
        let mut left_out = BTreeSet::new();
        if !ownership.contexts().is_empty() {
            if set(HOSTS).is_none() {
                return Err(ConfigRefused::MissingHosts);
            }
            let shared = set("DATABASE_URL");
            let mut read = Vec::new();
            for context in ownership.contexts() {
                let name = context.mount.name;
                let unread = if ownership.makes_changes(name) {
                    &[]
                } else {
                    read_by_changes(name)
                };
                left_out.extend(unread);
                read.extend(context.reads.iter().filter(|one| !unread.contains(one)));
                // Some read the databases of others, and the rest have none.
                read.extend((!NO_DATABASE.contains(&name)).then_some(name));
            }
            read.extend([AUTH, IDENTITY, PLATFORM_OPERATIONS]);
            left_out.retain(|name| !read.contains(name));
            for context in read {
                let own = database_setting(context);
                let url = set(&own)
                    .or_else(|| shared.clone())
                    .ok_or(ConfigRefused::MissingDatabase(own))?;
                urls.insert(context, verified(url));
            }
        }
        let mut settings = HashMap::new();
        for setting in ownership.contexts().iter().flat_map(|one| one.settings) {
            match set(setting.name) {
                Some(value) => _ = settings.insert(setting.name, value),
                None if setting.is_needed => {
                    return Err(ConfigRefused::MissingSetting(setting.name));
                }
                None => {}
            }
        }
        if let Some(keys) = settings.get(SIGNING_KEYS) {
            PublicKeys::read(keys)
                .map_err(|why| ConfigRefused::UnusableSetting(SIGNING_KEYS, why))?;
        }
        webhooks::Settings::read(|name| settings.get(name).map(String::as_str))
            .map_err(|(name, why)| ConfigRefused::UnusableSetting(name, why))?;
        chase_sets_ebay_deletion_api::Settings::read(|name| settings.get(name).map(String::as_str))
            .map_err(|(name, why)| ConfigRefused::UnusableSetting(name, why))?;
        chase_sets_ebay_seller_api::Settings::read(|name| settings.get(name).map(String::as_str))
            .map_err(|(name, why)| ConfigRefused::UnusableSetting(name, why))?;
        Most::read(|name| settings.get(name).map(String::as_str))
            .map_err(ConfigRefused::NotPositive)?;
        grants_rule(|name| settings.get(name).map(String::as_str))
            .map_err(|(name, why)| ConfigRefused::UnusableSetting(name, why))?;
        agent_commerce::window(|name| settings.get(name).map(String::as_str))
            .map_err(ConfigRefused::NotPositive)?;
        let limits = Limits {
            connections: positive("DATABASE_POOL_MAX")?.map_or(10, |most| most.max(1.0) as usize),
            idle: duration("DATABASE_POOL_IDLE_TIMEOUT_MS")?.unwrap_or(ms(30_000)),
            wait: duration("DATABASE_POOL_CONNECTION_TIMEOUT_MS")?.unwrap_or(ms(5_000)),
            idle_transaction: Some(
                duration("DATABASE_POOL_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS")?
                    .unwrap_or(ms(15_000)),
            ),
        };
        let patience = Patience {
            timeout: duration("READ_CONSISTENCY_TIMEOUT_MS")?.unwrap_or(ms(2_500)),
            poll: duration("READ_CONSISTENCY_POLL_INTERVAL_MS")?.unwrap_or(ms(75)),
            handled_events_only: is_on("READ_CONSISTENCY_HANDLED_EVENTS_ENABLED")?,
        };
        let room = match set(ANSWERS) {
            None => SIZES,
            Some(mib) => {
                let mib: Option<usize> = mib.parse().ok();
                mib.and_then(|mib| mib.checked_mul(1024 * 1024))
                    .and_then(Sizes::of)
                    .ok_or(ConfigRefused::UnusableSetting(
                        ANSWERS,
                        "must be a whole number of MiB, 64 or more",
                    ))?
            }
        };
        ownership.has_room(room);
        Ok(Self {
            upstream,
            is_alone,
            ownership,
            handed_back,
            databases: Databases {
                urls,
                left_out,
                limits,
            },
            settings,
            patience,
            room,
            wakes: Wakes::from(var),
            streams,
            stripe,
        })
    }
}

#[cfg(test)]
mod tests {
    mod stripe;

    use super::*;
    use chase_sets_api_mounts::{Access, Mount, Refusals, Rule, Setting, Waits};
    use corten::http::{HeaderMap, HeaderValue, header::CONTENT_LENGTH};

    static LISTS: Context = Context {
        mount: &Mount {
            name: "saved-lists",
            rules: &[Rule {
                method: Method::GET,
                path: "/api/lists",
                access: Access::SignedIn,
                refusals: Refusals {
                    signed_out: None,
                    forbidden: None,
                },
                waits: Waits::None,
            }],
            relayed: &[],
            projections: &[],
        },
        reads: &["catalog"],
        settings: &[
            Setting {
                name: "PHOTO_BASE_URL",
                is_needed: true,
            },
            Setting {
                name: "PHOTO_STORAGE",
                is_needed: false,
            },
        ],
        answers: |_| unreachable!("nothing is answered here"),
    };

    const RELAYED: (&str, &str) = (UPSTREAM, "http://platform-api:8080");
    const URL: &str = "postgresql://api:hidden@control:5432/control?sslmode=disable";
    const NATIVE: [(&str, &str); 5] = [
        RELAYED,
        (CONTEXTS, "saved-lists"),
        (HOSTS, "chasesets.test"),
        ("DATABASE_URL", "postgresql://api:secret@shared:5432/all"),
        ("PHOTO_BASE_URL", " https://photos.test "),
    ];

    fn config(vars: &[(&str, &str)]) -> Result<Config, ConfigRefused> {
        Config::from(
            |name| {
                vars.iter()
                    .rfind(|(key, _)| *key == name)
                    .map(|(_, value)| (*value).to_owned())
            },
            &[&LISTS],
        )
    }

    fn with(more: &[(&str, &str)]) -> Result<Config, ConfigRefused> {
        config(&[&NATIVE, more].concat())
    }

    #[test]
    fn it_relays_everything_and_needs_no_database_until_told_otherwise() {
        for more in [&[][..], &[(CONTEXTS, " "), (EXCEPT, "")]] {
            let relay_only = config(&[&[RELAYED], more].concat()).unwrap();
            assert!(relay_only.ownership.contexts().is_empty());
            assert!(relay_only.databases.urls.is_empty());
            assert!(relay_only.settings.is_empty());
        }
    }

    #[test]
    fn it_refuses_what_it_does_not_answer_only_when_told_to() {
        let told = |value| config(&[RELAYED, (RELAYS, value)]);
        assert!(!config(&[RELAYED]).unwrap().is_alone);
        assert!(!told(" ").unwrap().is_alone);
        assert!(told("refused").unwrap().is_alone);
        for wrong in ["true", "Refused", "allowed"] {
            let why = "must be refused, or not set";
            assert_eq!(
                told(wrong).unwrap_err(),
                ConfigRefused::UnusableSetting(RELAYS, why)
            );
        }
    }

    #[test]
    fn a_native_context_brings_every_database_its_requests_need() {
        let own = (
            "DATABASE_URL_SAVED_LISTS",
            "postgresql://api@lists:5432/lists",
        );
        let native = with(&[
            own,
            ("DATABASE_POOL_MAX", "4"),
            ("READ_CONSISTENCY_TIMEOUT_MS", "900"),
        ])
        .unwrap();
        let databases: Vec<_> = native.databases.urls.keys().copied().collect();
        assert_eq!(
            databases,
            [
                "auth",
                "catalog",
                "identity",
                "platform-operations",
                "saved-lists"
            ]
        );
        assert_eq!(native.databases.urls["saved-lists"], own.1);
        assert_eq!(native.databases.urls["catalog"], NATIVE[3].1);
        assert_eq!(native.databases.limits.connections, 4);
        assert_eq!(native.databases.limits.wait, Duration::from_secs(5));
        assert_eq!(native.patience.timeout, Duration::from_millis(900));
        assert_eq!(
            native.settings,
            HashMap::from([("PHOTO_BASE_URL", "https://photos.test".to_owned())])
        );
        // The databases' addresses and the settings, of which any may hold a secret.
        let said = format!("{native:?}");
        assert!(said.contains("PHOTO_BASE_URL"));
        for hidden in ["secret", "shared", "photos.test"] {
            assert!(!said.contains(hidden), "{hidden}");
        }
    }

    #[test]
    fn the_platforms_own_database_has_a_setting_of_its_own() {
        assert_eq!(
            database_setting(PLATFORM_CONTROL),
            "PLATFORM_CONTROL_DATABASE_URL"
        );
        assert_eq!(database_setting("saved-lists"), "DATABASE_URL_SAVED_LISTS");
        let told = |more: &[(&str, &str)]| {
            let vars = [&NATIVE[..], &[(CONTEXTS, "marketplace")], more].concat();
            let var = |name: &str| {
                let found = vars.iter().rfind(|(key, _)| *key == name);
                found.map(|(_, value)| (*value).to_owned())
            };
            let config = Config::from(var, crate::CONTEXTS).unwrap();
            config.databases.urls[PLATFORM_CONTROL].clone()
        };
        let own = "postgresql://api@control:5432/control";
        assert_eq!(told(&[("PLATFORM_CONTROL_DATABASE_URL", own)]), own);
        assert_eq!(told(&[]), told(&[("DATABASE_URL_CONTROL", own)]));
    }

    #[test]
    fn the_control_database_has_a_name_of_its_own() {
        let started = |more: &[(&str, &str)]| {
            let enabled = (CONTEXTS, "platform-control,platform-health");
            let vars = [&NATIVE[..], &[enabled], more].concat();
            let var = |name: &str| {
                let found = vars.iter().rfind(|(key, _)| *key == name);
                found.map(|(_, value)| (*value).to_owned())
            };
            Config::from(var, crate::CONTEXTS).map(|told| {
                let [url, same] = CONTROLLED.map(|name| told.databases.urls[name].clone());
                assert_eq!(url, same);
                url
            })
        };
        let own = "postgresql://api@control:5432/control";
        assert_eq!(
            started(&[(chase_sets_platform_control_api::DATABASE, own)]).unwrap(),
            own
        );
        assert_eq!(started(&[]).unwrap(), NATIVE[3].1);
        // Every context's own address says nothing of it.
        let names = chase_sets_platform_control_api::CONTEXT.reads.iter();
        let names: Vec<_> = names
            .map(|name| {
                format!(
                    "DATABASE_URL_{}",
                    name.replace('-', "_").to_ascii_uppercase()
                )
            })
            .chain(["DATABASE_URL_PLATFORM_CONTROL".to_owned()])
            .collect();
        let others = names.iter().map(|name| (name.as_str(), own));
        let without: Vec<_> = others.chain([("DATABASE_URL", "")]).collect();
        assert_eq!(
            started(&without).unwrap_err(),
            ConfigRefused::MissingDatabase(chase_sets_platform_control_api::DATABASE.into())
        );
    }

    #[test]
    fn agent_documents_need_no_database_and_only_public_keys() {
        let started = |keys: Option<&str>| {
            let var = |name: &str| {
                let value = match name {
                    UPSTREAM => RELAYED.1,
                    CONTEXTS => AGENT_DOCUMENTS,
                    HOSTS => "chasesets.test",
                    "DATABASE_URL_AUTH"
                    | "DATABASE_URL_IDENTITY"
                    | "DATABASE_URL_PLATFORM_OPERATIONS" => NATIVE[3].1,
                    SIGNING_KEYS => return keys.map(str::to_owned),
                    _ => return None,
                };
                Some(value.to_owned())
            };
            Config::from(var, crate::CONTEXTS)
        };
        let public = format!(
            r#""kty":"EC","crv":"P-256","kid":"merchant-1","x":"{0}","y":"{0}""#,
            "a".repeat(43)
        );
        let with_keys = started(Some(&format!("[{{{public}}}]"))).unwrap();
        assert!(with_keys.settings.contains_key(SIGNING_KEYS));
        assert!(!format!("{:?}", with_keys.databases).contains(AGENT_DOCUMENTS));
        assert!(started(None).unwrap().settings.is_empty());

        // A key pair, which holds everything a public key does.
        for member in ["d", "p", "q", "dp", "dq", "qi", "oth", "k"] {
            let refused = started(Some(&format!(r#"[{{{public},"{member}":"sealed"}}]"#)));
            let refused = refused.unwrap_err();
            assert!(
                matches!(refused, ConfigRefused::UnusableSetting(SIGNING_KEYS, _)),
                "{member}"
            );
            let said = format!("{refused} {refused:?}");
            assert!(!said.contains("sealed") && !said.contains("merchant-1"));
        }
    }

    #[test]
    fn a_provider_s_secret_is_needed_and_never_shown() {
        let started = |more: &[(&str, &str)]| {
            let vars = [&NATIVE[..], &[(CONTEXTS, webhooks::NAME)], more].concat();
            let var = |name: &str| {
                let found = vars.iter().rfind(|(key, _)| *key == name);
                found.map(|(_, value)| (*value).to_owned())
            };
            Config::from(var, crate::CONTEXTS)
        };
        let databases = started(&[]).unwrap().databases.urls;
        let databases: Vec<_> = databases.into_keys().collect();
        let needed = ["auth", "identity", "notifications", "platform-operations"];
        assert_eq!(databases, needed);
        let twilio = ("MOBILE_MESSAGING_PROVIDER", "twilio");
        // No rule may have this text in its path: the settings are shown with their contexts.
        let token = ("TWILIO_AUTH_TOKEN", "never-to-be-shown");
        let told = started(&[twilio, token]).unwrap();
        assert_eq!(told.settings[token.0], token.1);
        let said = format!("{told:?}");
        assert!(said.contains(token.0) && !said.contains(token.1), "{said}");
        for (more, wrong) in [
            (&[twilio][..], token.0),
            (&[("MOBILE_MESSAGING_PROVIDER", "sealed")], twilio.0),
            (
                &[
                    twilio,
                    token,
                    ("TWILIO_WEBHOOK_SIGNATURE_REQUIRED", "false"),
                ],
                "TWILIO_WEBHOOK_SIGNATURE_REQUIRED",
            ),
        ] {
            let refused = started(more).unwrap_err();
            assert!(matches!(refused, ConfigRefused::UnusableSetting(name, _) if name == wrong));
            assert!(!format!("{refused} {refused:?}").contains(token.1));
        }
    }

    #[test]
    fn what_proves_an_address_to_ebay_is_checked_and_never_shown() {
        const ADDRESS: &str = "https://example.com/api/channels-webhooks/ebay/account-deletion";
        let sealed = "sealed".repeat(6);
        let token = ("EBAY_ACCOUNT_DELETION_VERIFICATION_TOKEN", sealed.as_str());
        let address = ("EBAY_ACCOUNT_DELETION_ENDPOINT", ADDRESS);
        let started = |more: &[(&str, &str)]| {
            let name = (CONTEXTS, chase_sets_ebay_deletion_api::NAME);
            let vars = [&NATIVE[..], &[name], more].concat();
            let var = |name: &str| {
                let found = vars.iter().rfind(|(key, _)| *key == name);
                found.map(|(_, value)| (*value).to_owned())
            };
            Config::from(var, crate::CONTEXTS)
        };
        let told = started(&[token, address]).unwrap();
        let databases: Vec<_> = told.databases.urls.keys().copied().collect();
        assert_eq!(
            databases,
            ["auth", "channels", "identity", "platform-operations"]
        );
        let said = format!("{told:?}");
        assert!(said.contains(token.0) && !said.contains(token.1), "{said}");
        for (more, wrong) in [
            (&[token][..], address.0),
            (&[address], token.0),
            (&[token, (address.0, "https://127.0.0.1/sealed")], address.0),
        ] {
            let refused = started(more).unwrap_err();
            assert!(matches!(refused, ConfigRefused::UnusableSetting(name, _) if name == wrong));
            assert!(!format!("{refused} {refused:?}").contains("sealed"));
        }
    }

    #[test]
    fn only_a_preview_reaches_its_plaintext_database_over_a_verified_connection() {
        let plain = "postgresql://api:secret@preview-postgres:5432/all?sslmode=disable";
        let url = |more: &[(&str, &str)]| {
            let config = with(&[&[("DATABASE_URL", plain)], more].concat()).unwrap();
            config.databases.urls["catalog"].clone()
        };
        assert_eq!(
            url(&[("DEPLOYMENT_ENVIRONMENT", "preview")]),
            "postgresql://api:secret@preview-postgres:5432/all?sslmode=verify-full\
             &sslrootcert=/var/run/secrets/chase-sets/preview-postgres/ca.crt&uselibpqcompat=true"
        );
        assert_eq!(url(&[("DEPLOYMENT_ENVIRONMENT", "staging")]), plain);
        assert_eq!(url(&[]), plain);
        let managed = "postgresql://api:secret@managed:25061/all?sslmode=verify-full";
        let preview = [
            ("DATABASE_URL", managed),
            ("DEPLOYMENT_ENVIRONMENT", "preview"),
        ];
        assert_eq!(url(&preview), managed);
    }

    #[test]
    fn a_command_reaches_a_preview_as_the_host_does() {
        let plain = " postgresql://api:secret@preview-postgres:5432/all?sslmode=disable ";
        let address = |environment: &str, url: &str| {
            let setting = |name: &str| match name {
                "DATABASE_URL_AUTH" => Some(url.to_owned()),
                ENVIRONMENT => Some(environment.to_owned()),
                _ => None,
            };
            assert_eq!(database_address(&setting, "catalog"), None);
            database_address(&setting, AUTH)
        };
        let preview = address("preview", plain).unwrap();
        assert!(preview.starts_with("postgresql://") && preview.ends_with(PREVIEW_VERIFIED));
        assert_eq!(address("staging", plain).as_deref(), Some(plain.trim()));
        assert_eq!(address("preview", " "), None);
    }

    #[test]
    fn a_read_waits_by_handled_events_only_when_it_is_told_to() {
        const NAME: &str = "READ_CONSISTENCY_HANDLED_EVENTS_ENABLED";
        let told = |value| with(&[(NAME, value)]).map(|told| told.patience.handled_events_only);
        assert!(!with(&[]).unwrap().patience.handled_events_only);
        for value in ["", "false", "Off", "0", "no"] {
            assert_eq!(told(value), Ok(false), "{value}");
        }
        for value in ["true", " ON ", "1", "yes"] {
            assert_eq!(told(value), Ok(true), "{value}");
        }
        assert_eq!(told("maybe"), Err(ConfigRefused::NotBoolean(NAME)));
    }

    fn built(contexts: &str, more: &[(&str, &str)]) -> Config {
        let vars = [&NATIVE[..], &[(CONTEXTS, contexts)], more].concat();
        let var = |name: &str| {
            let mut set = vars.iter().rev();
            let found = set.find(|(key, _)| *key == name);
            found.map(|(_, value)| (*value).to_owned())
        };
        Config::from(var, crate::CONTEXTS).unwrap()
    }

    fn native(path: &str, contexts: &str, more: &[(&str, &str)]) -> bool {
        let owned = built(contexts, more).ownership;
        let route = owned.route(&Method::GET, path, None, &HeaderMap::new());
        route.is_some()
    }

    #[test]
    fn a_search_is_native_only_with_what_it_needs_to_search_by_meaning() {
        const KEY: (&str, &str) = ("VOYAGE_API_KEY", "fixture-voyage-key");
        for (more, is_native) in [
            (&[][..], false),
            (&[("VOYAGE_API_KEY", " ")], false),
            (&[KEY], true),
            (
                &[KEY, ("DISCOVERY_QUERY_EMBEDDING_TIMEOUT_MS", "soon")],
                false,
            ),
            (&[("DISCOVERY_SEARCH_EMBEDDINGS", "disabled")], true),
            (&[("DISCOVERY_SEARCH_RESCUE", "off")], true),
        ] {
            let config = built("discovery", more);
            assert_eq!(native(SEARCH, "discovery", more), is_native);
            let told: Vec<_> = config.handed_back.iter().map(|(path, _)| *path).collect();
            assert_eq!(told, if is_native { vec![] } else { vec![SEARCH] });
            assert!(!format!("{config:?}").contains(KEY.1));
            // An agent's search asks the same.
            let more = [&[("CHASE_SETS_CHECKOUT_CLOSED", "false")][..], more].concat();
            let config = built("agent-commerce", &more);
            let told: Vec<_> = config.handed_back.iter().map(|(path, _)| *path).collect();
            let expected = if is_native {
                vec![]
            } else {
                vec![agent_commerce::SEARCH, agent_commerce::TALK]
            };
            assert_eq!(told, expected);
        }
        assert!(built("", &[]).handed_back.is_empty());
        let except = [(EXCEPT, "GET /api/marketplace/items")];
        assert!(built("discovery", &except).handed_back.is_empty());
        assert!(native("/api/marketplace/items/a", "discovery", &[]));
    }

    #[test]
    fn suggestions_another_service_looks_up_are_not_native() {
        let another = [(SUGGESTION_READER, "http://suggestions:8080")];
        assert!(native(SUGGESTIONS, "discovery", &[]));
        assert!(native(
            SUGGESTIONS,
            "discovery",
            &[(SUGGESTION_READER, " ")]
        ));
        assert!(!native(SUGGESTIONS, "discovery", &another));
        assert!(native("/api/marketplace/items/a", "discovery", &another));
        assert!(!native(SUGGESTIONS, "", &another));
        let except = [another[0], (EXCEPT, "GET /api/marketplace/items/suggest")];
        assert!(!native(SUGGESTIONS, "discovery", &except));
    }

    #[test]
    fn the_mounts_beside_the_catalog_need_its_database_and_no_other_of_their_own() {
        for (name, databases) in [(CATALOG_PROMOTIONS, 4), (CATALOG_PROVIDERS, 4)] {
            let asked = |setting: &str| {
                let told = match setting {
                    CONTEXTS => name,
                    "DATABASE_URL" => return None,
                    "DATABASE_URL_CATALOG"
                    | "DATABASE_URL_AUTH"
                    | "DATABASE_URL_IDENTITY"
                    | "DATABASE_URL_PLATFORM_OPERATIONS" => "postgresql://api@own:5432/one",
                    _ => NATIVE.iter().find(|(key, _)| *key == setting)?.1,
                };
                Some(told.to_owned())
            };
            let config = Config::from(asked, crate::CONTEXTS).unwrap();
            assert_eq!(config.databases.urls.len(), databases, "{name}");
        }
    }

    /// A mount that is no context waits for the projections of one, in that context's database. One that is may have
    /// reads that name a projection of another.
    #[test]
    fn every_read_that_waits_has_the_database_it_waits_in() {
        let (mut beside, mut several) = (Vec::new(), Vec::new());
        for context in crate::CONTEXTS {
            let mount = context.mount;
            if mount.rules.iter().all(|rule| rule.waits == Waits::None) {
                continue;
            }
            let var = |name: &str| {
                let is_needed = |one: &Setting| one.is_needed && one.name == name;
                let told = match name {
                    CONTEXTS => mount.name,
                    _ if context.settings.iter().any(is_needed) => "true",
                    _ => NATIVE.iter().find(|(key, _)| *key == name)?.1,
                };
                Some(told.to_owned())
            };
            let config = Config::from(var, crate::CONTEXTS).unwrap();
            let waits_in: Vec<_> = mount.projections.iter().map(|one| one.context).collect();
            if waits_in.windows(2).any(|two| two[0] != two[1]) {
                assert!(
                    waits_in.contains(&mount.name),
                    "{} waits elsewhere",
                    mount.name
                );
                several.push(mount.name);
            }
            let reactions = mount.rules.iter().filter_map(|rule| match rule.waits {
                Waits::Through { reaction, .. } => Some(reaction.source),
                Waits::None | Waits::On(_) | Waits::All => None,
            });
            for name in waits_in.iter().copied().chain(reactions) {
                let is_there = config.databases.urls.contains_key(name);
                assert!(is_there, "{} waits in {name}", mount.name);
            }
            if !waits_in.is_empty() && !waits_in.contains(&mount.name) {
                beside.push((mount.name, waits_in[0]));
            }
        }
        assert_eq!(several, ["payments"]);
        beside.sort_unstable();
        assert_eq!(
            beside,
            [
                (CATALOG_PROVIDERS, "catalog"),
                (chase_sets_channels_api::connector::NAME, "channels"),
                (chase_sets_ebay_deletion_api::NAME, "channels"),
                (chase_sets_ebay_seller_api::NAME, "channels"),
                (chase_sets_platform_control_api::NAME, PLATFORM_OPERATIONS),
                (POLICY_CONSOLE, PLATFORM_OPERATIONS),
                (SELLER_DESK, "marketplace"),
            ]
        );
    }

    /// How a host starts that answers Checkout, with every database but Pricing's.
    fn without_pricing(except: &'static str) -> Result<Config, ConfigRefused> {
        let asked = |setting: &str| {
            let told = match setting {
                CONTEXTS => "checkout",
                EXCEPT => except,
                "DATABASE_URL" | "DATABASE_URL_PRICING" => return None,
                _ if setting.starts_with("DATABASE_URL_") => "postgresql://api@own:5432/one",
                "STRIPE_PUBLISHABLE_KEY" | "CHASE_SETS_CHECKOUT_CLOSED" => "something",
                _ => NATIVE.iter().find(|(key, _)| *key == setting)?.1,
            };
            Some(told.to_owned())
        };
        Config::from(asked, crate::CONTEXTS)
    }

    #[test]
    fn a_database_that_only_changes_read_is_needed_once_one_of_them_is_made_here() {
        let config = without_pricing("checkout:writes").unwrap();
        let unread = chase_sets_checkout_api::READ_BY_CHANGES;
        assert!(unread.contains(&"pricing"));
        assert_eq!(
            config.databases.left_out,
            BTreeSet::from_iter(unread.iter().copied())
        );
        assert!(
            unread
                .iter()
                .all(|name| !config.databases.urls.contains_key(name))
        );

        // All of them, and all but one.
        for except in ["", "POST /api/marketplace/account/checkout-sessions"] {
            assert_eq!(
                without_pricing(except).unwrap_err(),
                ConfigRefused::MissingDatabase("DATABASE_URL_PRICING".into()),
                "{except}"
            );
        }
    }

    /// Another context reads the same database whether or not it makes changes.
    #[test]
    fn a_database_that_another_context_reads_is_opened_all_the_same() {
        let asked = |setting: &str| {
            let told = match setting {
                CONTEXTS => "checkout,collections,fulfillment",
                EXCEPT => "checkout:writes,collections:writes,fulfillment:writes",
                "STRIPE_PUBLISHABLE_KEY" | "CHASE_SETS_CHECKOUT_CLOSED" => "something",
                _ => NATIVE.iter().find(|(key, _)| *key == setting)?.1,
            };
            Some(told.to_owned())
        };
        let databases = Config::from(asked, crate::CONTEXTS).unwrap().databases;
        assert!(databases.urls.contains_key("pricing"));
        assert!(!databases.left_out.contains("pricing"));
    }

    #[test]
    fn what_only_changes_read_is_named_by_its_context_and_waited_for_by_none() {
        for (name, databases) in READ_BY_CHANGES {
            let context = crate::CONTEXTS.iter().find(|one| one.mount.name == *name);
            let context = context.unwrap();
            let subscriptions = context.mount.projections.iter();
            let sources: Vec<_> = subscriptions
                .flat_map(|projection| projection.subscriptions)
                .map(|one| one.source)
                .collect();
            for database in *databases {
                assert!(context.reads.contains(database), "{name} and {database}");
                assert!(!sources.contains(database), "{name} waits for {database}");
            }
        }
    }

    #[test]
    fn the_policy_console_needs_the_database_of_every_context_with_policies() {
        let owners = crate::policy_console::CONTEXT.reads;
        let config = |without: Option<&str>| {
            let asked = |setting: &str| {
                let own = |context: &&str| database_setting(context) == setting;
                let told = match setting {
                    CONTEXTS => POLICY_CONSOLE,
                    "DATABASE_URL" => return None,
                    _ if without.is_some_and(|context| own(&context)) => return None,
                    _ if owners.iter().any(own) => "postgresql://api@own:5432/one",
                    "DATABASE_URL_AUTH" => "postgresql://api@own:5432/one",
                    _ => NATIVE.iter().find(|(key, _)| *key == setting)?.1,
                };
                Some(told.to_owned())
            };
            Config::from(asked, crate::CONTEXTS)
        };
        // With Auth's.
        let urls = config(None).unwrap().databases.urls;
        assert_eq!(urls.len(), owners.len() + 1);
        for context in owners {
            assert!(config(Some(context)).is_err(), "{context}");
        }
    }

    #[test]
    fn connections_to_providers_are_native_only_where_it_is_known_how_they_stand() {
        const KEY: [(&str, &str); 3] = [
            ("SCRYDEX_API_KEY", "a"),
            ("SCRYDEX_TEAM_ID", "b"),
            ("DEPLOYMENT_ENVIRONMENT", "staging"),
        ];
        const MISSING: (&str, &str) = ("NATIVE_SCRYDEX_CREDENTIALS", "missing");
        let native = |contexts: &str, more: &[(&str, &str)]| {
            let vars = [&NATIVE[..], &[(CONTEXTS, contexts)], more].concat();
            let var = |name: &str| {
                let found = vars.iter().rev().find(|(key, _)| *key == name);
                found.map(|(_, value)| (*value).to_owned())
            };
            let owned = Config::from(var, crate::CONTEXTS).unwrap().ownership;
            let path = chase_sets_platform_control_api::CONNECTIONS;
            owned
                .route(&Method::GET, path, None, &HeaderMap::new())
                .is_some()
        };
        let both = "platform-control,catalog-providers";
        assert!(native(both, &KEY));
        assert!(native(both, &[MISSING]));
        assert!(!native(both, &[]));
        assert!(!native(both, &KEY[1..]));
        assert!(!native(both, &[KEY[0], KEY[1]]));
        assert!(!native("platform-control", &KEY));
        assert!(!native("platform-control", &[MISSING]));
    }

    #[test]
    fn promotions_of_many_are_native_only_where_nothing_stops_any() {
        let native = |more: &'static str, value: &'static str, path: &str| {
            let var = |name: &str| {
                let own = [(CONTEXTS, "catalog-promotions"), (more, value)];
                let mut set = own.into_iter().chain(NATIVE);
                Some(set.find(|(key, _)| *key == name)?.1.to_owned())
            };
            let owned = Config::from(var, crate::CONTEXTS).unwrap().ownership;
            let none = HeaderMap::new();
            owned.route(&Method::POST, path, None, &none).is_some()
        };
        let preview = "/api/catalog/source-observations/bulk-promote/preview";
        for (name, value, is_native) in [
            ("CATALOG_INTEGRATION_CONTROL_PLANE_MODE", "open", true),
            (
                "CATALOG_INTEGRATION_CONTROL_PLANE_MODE",
                "dry-run-only",
                false,
            ),
            ("CATALOG_INTEGRATION_PROMOTION_DISABLED", "tcgdex", false),
            ("DEPLOYMENT_ENVIRONMENT", "production", false),
        ] {
            assert_eq!(native(name, value, ADMITTED), is_native, "{name}");
            // It has stops of its own.
            let is_native = is_native || name == "CATALOG_INTEGRATION_PROMOTION_DISABLED";
            assert_eq!(native(name, value, REAPPLY), is_native, "{name}");
            assert!(native(name, value, preview), "{name}");
        }
        // What starts an import, and the route that also reads anew what was promoted.
        for (name, value, natives) in [
            ("CATALOG_INTEGRATION_CONTROL_PLANE_MODE", "open", [true; 3]),
            (
                "CATALOG_INTEGRATION_CONTROL_PLANE_MODE",
                "dry-run-only",
                [false; 3],
            ),
            (
                "CATALOG_INTEGRATION_REAPPLY_DISABLED",
                "tcgdex",
                [false, true, false],
            ),
            (
                "CATALOG_INTEGRATION_IMPORTS_DISABLED",
                "tcgdex",
                [true, false, false],
            ),
            (
                "CATALOG_INTEGRATION_PROMOTION_DISABLED",
                "tcgdex",
                [true; 3],
            ),
            ("DEPLOYMENT_ENVIRONMENT", "production", [false; 3]),
        ] {
            let told = [REAPPLY, SYNCED, QUEUED].map(|path| native(name, value, path));
            assert_eq!(told, natives, "{name}");
        }
    }

    #[test]
    fn photos_are_native_only_with_a_place_to_keep_them_and_a_program_to_draw_them() {
        let shown = [
            "/api/marketplace/support-requests/case/attachments/one",
            "/api/marketplace/operations/return-intake/evidence/one",
        ];
        let taken = [
            "/api/marketplace/support-requests/case/attachments",
            "/api/marketplace/support-requests/participant-attempts/one/attachments",
            "/api/marketplace/operations/return-intake/evidence",
        ];
        let native = |more: &[(&str, &str)]| {
            let owned = built("fulfillment,platform-operations", more).ownership;
            // One of unknown length is relayed for that alone.
            let sent = HeaderMap::from_iter([(CONTENT_LENGTH, HeaderValue::from_static("0"))]);
            let is_native =
                |method: &Method, path: &str| owned.route(method, path, None, &sent).is_some();
            // What a case is does not depend on any of it.
            let case = "/api/marketplace/support-requests/case";
            assert!(is_native(&Method::GET, case));
            (
                shown.map(|path| is_native(&Method::GET, path)),
                taken.map(|path| is_native(&Method::POST, path)),
            )
        };
        let bucket = [
            ("MARKETPLACE_LISTING_PHOTO_STORAGE_KIND", "s3"),
            ("MARKETPLACE_LISTING_PHOTO_S3_BUCKET", "photos"),
            ("MARKETPLACE_LISTING_PHOTO_S3_REGION", "auto"),
            ("MARKETPLACE_LISTING_PHOTO_S3_ACCESS_KEY_ID", "id"),
            ("MARKETPLACE_LISTING_PHOTO_S3_SECRET_ACCESS_KEY", "secret"),
        ];
        let here = std::env::temp_dir();
        let here = here.to_str().unwrap();
        let program = [
            ("NATIVE_LISTING_PICTURE_MAKER", here),
            ("NATIVE_LISTING_PICTURE_LIBRARY", here),
        ];
        assert_eq!(native(&[]), ([false; 2], [false; 3]));
        assert_eq!(native(&program), ([false; 2], [false; 3]));
        assert_eq!(native(&bucket), ([true; 2], [false; 3]));
        assert_eq!(
            native(&[&bucket[..], &program].concat()),
            ([true; 2], [true; 3])
        );
    }

    #[test]
    fn a_graded_card_is_corrected_here_only_where_its_photos_can_go_along() {
        const ITEM: &str = "/api/inventory/items/one";
        let native = |more: &[(&str, &str)]| {
            let owned = built("inventory", more).ownership;
            let is_native = |(method, rest): (Method, &str)| {
                let path = format!("{ITEM}/slab-correction{rest}");
                owned
                    .route(&method, &path, None, &HeaderMap::new())
                    .is_some()
            };
            // What an item is does not depend on any of it.
            let item = owned.route(&Method::GET, ITEM, None, &HeaderMap::new());
            assert!(item.is_some());
            let routes = [
                (Method::GET, ""),
                (Method::POST, ""),
                (Method::POST, "/draft"),
            ];
            routes.map(is_native)
        };
        let bucket = [
            ("MARKETPLACE_LISTING_PHOTO_STORAGE_KIND", "s3"),
            ("MARKETPLACE_LISTING_PHOTO_S3_BUCKET", "photos"),
            ("MARKETPLACE_LISTING_PHOTO_S3_REGION", "auto"),
            ("MARKETPLACE_LISTING_PHOTO_S3_ACCESS_KEY_ID", "id"),
            ("MARKETPLACE_LISTING_PHOTO_S3_SECRET_ACCESS_KEY", "secret"),
            (
                "MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL",
                "https://localhost",
            ),
        ];
        assert_eq!(native(&[]), [false; 3]);
        assert_eq!(native(&bucket[..5]), [false; 3]);
        assert_eq!(native(&bucket), [true; 3]);
        let but = |except| native(&[&bucket[..], &[(EXCEPT, except)]].concat());
        // What a card can become is asked of databases that only who makes changes opens.
        assert_eq!(but("inventory:writes"), [false; 3]);
        let one = "POST /api/inventory/items/{id}/slab-correction";
        assert_eq!(but(one), [true, false, true]);
    }

    #[test]
    fn only_staging_starts_with_the_sign_in_of_the_drill() {
        const DIGEST: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        const OURS: (&str, &str) = ("PLATFORM_INTERNAL_AUTH_SECRET", "fixture-internal-secret");
        let started = |contexts: &'static str, name: &str, digest: &str| {
            let (contexts, except) = contexts.split_once(" without ").unwrap_or((contexts, ""));
            let more = [(CONTEXTS, contexts), (EXCEPT, except), OURS];
            let vars = [&NATIVE[..], &more].concat();
            let var = |asked: &str| match asked {
                ENVIRONMENT => Some(name.to_owned()),
                persona::VERIFIER => Some(digest.to_owned()),
                _ => {
                    let mut set = vars.iter().rev();
                    let found = set.find(|(key, _)| *key == asked);
                    found.map(|(_, value)| (*value).to_owned())
                }
            };
            Config::from(var, crate::CONTEXTS)
        };
        let is_native = |config: &Config| {
            let none = HeaderMap::new();
            let route = config
                .ownership
                .route(&Method::POST, persona::PERSONA, None, &none);
            route.is_some()
        };
        let refused = |why| ConfigRefused::UnusableSetting(persona::VERIFIER, why);
        // Without the setting any environment starts, and leaves the route to the TypeScript API.
        for name in ["staging", "production", "preview", ""] {
            for digest in ["", "  "] {
                let config = started("auth", name, digest).unwrap();
                assert!(!is_native(&config), "{name}");
            }
        }
        assert!(is_native(&started("auth", "staging", DIGEST).unwrap()));
        assert!(!is_native(&started("", "staging", DIGEST).unwrap()));
        for name in [
            "production",
            "preview",
            "test",
            "Staging",
            "staging-2",
            "",
            " ",
        ] {
            for contexts in ["auth", "auth without auth:writes", "", "collections"] {
                for digest in [DIGEST, "no digest"] {
                    let why = started(contexts, name, digest).unwrap_err();
                    assert_eq!(why, refused(persona::ELSEWHERE), "{name:?} {contexts:?}");
                }
            }
        }
        for wrong in [
            &DIGEST[1..],
            &DIGEST.to_uppercase(),
            &DIGEST.replace('0', "g"),
        ] {
            let why = started("auth", "staging", wrong).unwrap_err();
            assert_eq!(why, refused(persona::MALFORMED));
            for contexts in ["", "auth without auth:writes"] {
                assert!(!is_native(&started(contexts, "staging", wrong).unwrap()));
            }
            assert!(!format!("{why:?} {why}").contains(wrong));
        }
        let config = started("auth", "staging", DIGEST).unwrap();
        assert!(!format!("{config:?}").contains(DIGEST));
    }

    #[test]
    fn streams_are_native_only_where_they_can_be_counted() {
        let told = |more: &[(&str, &str)]| {
            let all = "catalog,discovery,inventory,platform-control,pricing,realtime,settlement";
            let set = [
                (CONTEXTS, all),
                ("CHASE_SETS_TRUST_FORWARDED_HEADERS", "true"),
            ];
            let vars = [&NATIVE[..], &set, more].concat();
            let var = |name: &str| {
                let mut set = vars.iter().rev();
                let found = set.find(|(key, _)| *key == name);
                found.map(|(_, value)| (*value).to_owned())
            };
            Config::from(var, crate::CONTEXTS)
        };
        for left in [
            "GET /api/realtime/account/events",
            "GET /api/realtime/public/events",
        ] {
            let one_is_left = told(&[(CONTROL, URL), (EXCEPT, left)]).unwrap().ownership;
            let none = HeaderMap::new();
            let status = one_is_left.route(&Method::GET, realtime::STATUS, None, &none);
            assert!(status.is_none(), "{left}");
        }
        for (more, is_native) in [
            (&[][..], false),
            (&[(CONTROL, " ")], false),
            (&[(CONTROL, URL)], true),
            (&[(CONTROL, URL), (LIMITER, "postgres")], true),
            (&[(CONTROL, URL), (LIMITER, "memory")], false),
            (&[(CONTROL, URL), (CONTEXTS, "")], false),
        ] {
            let config = told(more).unwrap();
            assert_eq!(config.streams.is_some(), is_native, "{more:?}");
            // Who holds the streams tells of them.
            for route in streams::ROUTES.iter().chain([&realtime::STATUS]) {
                let path = route.replace(['{', '}'], "");
                let none = HeaderMap::new();
                let owned = config.ownership.route(&Method::GET, &path, None, &none);
                assert_eq!(owned.is_some(), is_native, "{more:?} {path}");
            }
        }
        let signed = told(&[(CONTROL, URL), (CURSOR_SECRET, "hidden")]).unwrap();
        assert!(!format!("{signed:?}").contains("hidden"));
        for route in streams::ROUTES.iter().chain([&realtime::STATUS]) {
            let path = route.replace(['{', '}'], "");
            let owned = signed
                .ownership
                .route(&Method::GET, &path, None, &HeaderMap::new());
            let is_realtime =
                [realtime::ACCOUNT, realtime::PUBLIC, realtime::STATUS].contains(route);
            assert_eq!(owned.is_some(), !is_realtime, "{path}");
        }
        let usual = told(&[(CONTROL, URL)]).unwrap();
        assert!(!format!("{usual:?}").contains("hidden"));
        let usual = usual.streams.unwrap();
        let of = |control: &Control| {
            let Places {
                global,
                per_connection,
                ttl_ms,
            } = control.limits;
            [global, per_connection, ttl_ms, control.renew_ms].map(NonZeroU32::get)
        };
        assert_eq!(usual.url, URL);
        assert_eq!(of(&usual), [1_000, 6, 30_000, 10_000]);
        let set = [
            (CONTROL, URL),
            ("DEPLOYMENT_ENVIRONMENT", "preview"),
            ("REALTIME_MAX_ACTIVE_STREAMS", "40"),
            ("REALTIME_MAX_ACTIVE_STREAMS_PER_CONNECTION_KEY", "4"),
            (PLACE_MS, "9000"),
            (RENEWAL_MS, "3000"),
        ];
        let given = told(&set).unwrap().streams.unwrap();
        assert!(given.url.ends_with(PREVIEW_VERIFIED));
        assert_eq!(of(&given), [40, 4, 9_000, 3_000]);
        let late = [(CONTROL, URL), (PLACE_MS, "9000")];
        assert_eq!(told(&late).unwrap_err(), ConfigRefused::RenewedTooLate);
        for wrong in ["0", "-1", "many", "0.5"] {
            let refused = told(&[(CONTROL, URL), (PLACE_MS, wrong)]).unwrap_err();
            assert_eq!(refused, ConfigRefused::NotPositive(PLACE_MS), "{wrong}");
        }
    }

    #[test]
    fn a_transaction_that_stalls_always_has_a_limit() {
        const NAME: &str = "DATABASE_POOL_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS";
        let limit = |more: &[_]| with(more).map(|told| told.databases.limits.idle_transaction);
        for unset in [&[][..], &[(NAME, " ")]] {
            assert_eq!(limit(unset), Ok(Some(Duration::from_secs(15))));
        }
        assert_eq!(
            limit(&[(NAME, "900")]),
            Ok(Some(Duration::from_millis(900)))
        );
        for wrong in ["0", "-1", "soon"] {
            assert_eq!(
                limit(&[(NAME, wrong)]),
                Err(ConfigRefused::NotPositive(NAME))
            );
        }
    }

    #[test]
    fn the_places_for_agents_are_positive_numbers() {
        const OPEN: (&str, &str) = ("CHASE_SETS_CHECKOUT_CLOSED", "false");
        // The last of the changes' settings is how old a signature may be.
        let ages = agent_commerce::CHANGES
            .last()
            .map(|last| (AGENT_COMMERCE, last.name));
        let places = crate::agent_tools::SETTINGS
            .into_iter()
            .flat_map(|name| [AGENT_TOOLS, AGENT_COMMERCE].map(|mount| (mount, name)));
        for (mount, name) in places.chain(ages) {
            for (told, is_good) in [("3", true), ("0", false), ("-1", false), ("many", false)] {
                let vars = [&NATIVE[..], &[(CONTEXTS, mount), OPEN, (name, told)]].concat();
                let var = |name: &str| {
                    let found = vars.iter().rfind(|(key, _)| *key == name);
                    found.map(|(_, value)| (*value).to_owned())
                };
                let started = Config::from(var, crate::CONTEXTS).map(drop);
                let expected = is_good
                    .then_some(())
                    .ok_or(ConfigRefused::NotPositive(name));
                assert_eq!(started, expected, "{name} {told}");
            }
        }
    }

    #[test]
    fn it_does_not_start_on_a_setting_it_cannot_use() {
        assert_eq!(config(&[]).unwrap_err(), ConfigRefused::MissingUpstream);
        assert_eq!(
            config(&[(UPSTREAM, "https://platform-api")]).unwrap_err(),
            ConfigRefused::Upstream(UpstreamRefused)
        );
        assert!(matches!(
            config(&[RELAYED, (CONTEXTS, "list")]).unwrap_err(),
            ConfigRefused::Ownership(_)
        ));
        assert!(matches!(
            config(&[RELAYED, (EXCEPT, "GET /api/lists")]).unwrap_err(),
            ConfigRefused::Ownership(_)
        ));
        assert_eq!(
            with(&[(HOSTS, "")]).unwrap_err(),
            ConfigRefused::MissingHosts
        );
        assert_eq!(
            with(&[
                ("DATABASE_URL", ""),
                ("DATABASE_URL_CATALOG", "postgresql://a@b/c")
            ])
            .unwrap_err(),
            ConfigRefused::MissingDatabase("DATABASE_URL_SAVED_LISTS".into())
        );
        assert_eq!(
            with(&[("PHOTO_BASE_URL", " ")]).unwrap_err(),
            ConfigRefused::MissingSetting("PHOTO_BASE_URL")
        );
        for wrong in ["0", "-1", "ten", "Infinity"] {
            assert_eq!(
                with(&[("DATABASE_POOL_MAX", wrong)]).unwrap_err(),
                ConfigRefused::NotPositive("DATABASE_POOL_MAX")
            );
        }
        for wrong in ["63", "64.5", "-64", "much", "99999999999999999999"] {
            assert!(
                matches!(
                    with(&[(ANSWERS, wrong)]).unwrap_err(),
                    ConfigRefused::UnusableSetting(ANSWERS, _)
                ),
                "{wrong}"
            );
        }
        assert_eq!(with(&[]).unwrap().room, SIZES);
        let twice = with(&[(ANSWERS, "128")]).unwrap().room;
        assert_eq!(Some(twice), Sizes::of(128 * 1024 * 1024));
        // More than a duration holds.
        assert_eq!(
            with(&[("READ_CONSISTENCY_TIMEOUT_MS", "1e300")]).unwrap_err(),
            ConfigRefused::NotPositive("READ_CONSISTENCY_TIMEOUT_MS")
        );
    }
}
