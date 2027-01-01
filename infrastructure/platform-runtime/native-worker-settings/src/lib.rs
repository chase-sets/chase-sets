//! What the platform worker's environment variables say, by the rules of
//! `deployables/platform-worker/src/config.ts` and of the few parts of the product that read one
//! themselves: the same variables, defaults and refusals, but for the differences in the README. A
//! worker that runs without Node reads them here, so one deployment can start either.
//!
//! What only the Node process needs is not read. `tests/cases.json` names it, and why.

mod accounts;
mod contexts;
mod decisions;
mod env;
mod intervals;
mod lanes;
mod work;

pub use accounts::{
    CatalogAssets, Ebay, EbayListings, Email, Evidence, GoogleMerchant, MobileMessaging, Postage,
    PostageMode, Store, Stripe, StripeAccount, Voyage,
};
pub use contexts::{Databases, Named, contexts};
pub use decisions::Decisions;
pub use intervals::Intervals;
pub use work::{GoogleShopping, Operations, Pace, Relay, Turns, Wakes};

use env::Env;
use std::fmt;

/// Why the worker does not start. It names the variable and never its value, but for a name of a
/// projection or of a user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal(pub(crate) String);

impl fmt::Display for Refusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Refusal {}

fn refuse<T>(why: &str) -> Result<T, Refusal> {
    Err(Refusal(why.to_owned()))
}

/// Which part of the product this worker works for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Profile {
    Landing,
    Proof,
    Public,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Deployment {
    Production,
    Staging,
    Preview,
    Test,
    Dev,
    Local,
    RemoteDev,
}

impl Deployment {
    pub(crate) const NAMES: [(&'static str, Self); 7] = [
        ("production", Self::Production),
        ("staging", Self::Staging),
        ("preview", Self::Preview),
        ("test", Self::Test),
        ("dev", Self::Dev),
        ("local", Self::Local),
        ("remote-dev", Self::RemoteDev),
    ];

    pub fn name(self) -> &'static str {
        let name = Self::NAMES.iter().find(|(_, one)| *one == self);
        name.map_or("", |(name, _)| name)
    }

    fn read(env: &Env<'_>) -> Result<Self, Refusal> {
        if let Some(named) = env.one_of("DEPLOYMENT_ENVIRONMENT", &Self::NAMES)? {
            return Ok(named);
        }
        Ok(match env.raw("NODE_ENV").as_deref() {
            Some("production") => Self::Production,
            Some("test") => Self::Test,
            _ => Self::Dev,
        })
    }
}

/// It holds credentials, so it has no `Debug`.
pub struct Settings {
    pub profile: Profile,
    pub deployment: Deployment,
    pub databases: Databases,
    pub port: u16,
    /// None is a worker that names itself.
    pub worker_id: Option<String>,
    pub pace: Pace,
    pub operations: Operations,
    pub wakes: Wakes,
    pub relay: Relay,
    /// As `<target-context>:<projection-name>`.
    pub wakes_ignored_for: Vec<String>,
    /// The groups and jobs it runs, each once. Whether they exist is for who knows them.
    pub groups: Vec<String>,
    pub jobs: Vec<String>,
    pub turns: Turns,
    pub intervals: Intervals,
    /// How many lanes a kind of durable job has, by the variable that says so.
    pub lanes: Vec<(&'static str, f64)>,
    /// None is a worker that cancels no order for a dispute.
    pub lost_dispute_cancellation_from: Option<String>,
    pub attention_recipients: Vec<String>,
    pub recomputes_display_identities: bool,
    pub quotes_taxes_with_a_provider: bool,
    pub asks_catalog_providers_in_windows: bool,
    pub google_shopping: GoogleShopping,
    pub google_merchant: GoogleMerchant,
    pub voyage: Voyage,
    pub stripe: Stripe,
    pub postage: Postage,
    pub email: Email,
    pub mobile_messaging: MobileMessaging,
    pub catalog_assets: CatalogAssets,
    /// Where the files of listings and support requests are.
    pub listing_photos: Store,
    pub evidence: Evidence,
    /// As it was given. Who uses the keys checks them.
    pub channel_keyring: Option<String>,
    pub ebay: Option<Ebay>,
    pub ebay_listings: EbayListings,
    pub rechecks_channel_listings: bool,
    pub decisions: Decisions,
}

impl Settings {
    /// Reads the process's variables with `get`. It refuses the first setting that the TypeScript
    /// worker would refuse.
    pub fn read(get: &dyn Fn(&str) -> Option<String>) -> Result<Self, Refusal> {
        let env = &Env(get);
        let windows = work::windows(env)?;
        let profile = profile(env)?;
        let deployment = Deployment::read(env)?;
        let is_production = deployment == Deployment::Production;
        // A landing worker asks no provider.
        let needs_providers = is_production && profile != Profile::Landing;
        let databases = Databases::read(env, profile)?;
        let port = port(env)?;
        let google_merchant = GoogleMerchant::read(env);
        let google_merchant_switches = accounts::merchant_switches(env)?;
        let mobile_messaging = accounts::mobile_messaging_kind(env)?;
        let stripe = Stripe::read(env, needs_providers, deployment)?;
        let email = Email::read(env, needs_providers, is_production)?;
        accounts::mobile_messaging_account(env, mobile_messaging)?;
        let catalog_assets = CatalogAssets::read(env, port, is_production)?;
        let quotes_taxes_with_a_provider =
            env.flag("TAX_PROVIDER_BACKED_QUOTES_REQUIRED", false)?;
        let listing_photos = Store::listing_photos(env, port, is_production, &catalog_assets.0)?;
        let wakes = Wakes::read(env)?;
        let relay = Relay::read(env)?;
        let wakes_ignored_for = work::ignored_wakes(env)?;
        let groups = work::once(env, "WORKER_NATIVE_PROJECTION_GROUPS", "groups")?;
        let jobs = work::once(env, "WORKER_NATIVE_JOBS", "jobs")?;
        let turns = Turns::read(env)?;
        let lost_dispute_cancellation_from = work::utc_time(env, "LOST_DISPUTE_CANCELLATION_FROM")?;
        let attention_recipients = work::recipients(env)?;
        let recomputes_display_identities =
            env.flag("CATALOG_DISPLAY_IDENTITY_RECOMPUTE_ENABLED", false)?;
        let postage = Postage::read(env)?;
        let ebay = Ebay::read(env, is_production)?;
        let ebay_listings = EbayListings::read(env)?;
        let rechecks_channel_listings = env.flag("CHANNEL_LISTING_RECHECK_ENABLED", false)?;
        let google_merchant = google_merchant.checked(google_merchant_switches)?;
        Ok(Self {
            profile,
            deployment,
            databases,
            port,
            worker_id: env.text("WORKER_ID"),
            pace: Pace::read(env),
            operations: Operations::read(env),
            wakes,
            relay,
            wakes_ignored_for,
            groups,
            jobs,
            turns,
            intervals: Intervals::read(env),
            lanes: lanes::read(env),
            lost_dispute_cancellation_from,
            attention_recipients,
            recomputes_display_identities,
            quotes_taxes_with_a_provider,
            asks_catalog_providers_in_windows: windows,
            google_shopping: GoogleShopping::read(env),
            google_merchant,
            voyage: Voyage::read(env),
            stripe,
            postage,
            email,
            mobile_messaging,
            catalog_assets,
            listing_photos,
            evidence: Evidence::read(env),
            channel_keyring: env
                .raw("CHANNELS_CREDENTIAL_KEYRING_JSON")
                .filter(|keyring| !keyring.is_empty()),
            ebay,
            ebay_listings,
            rechecks_channel_listings,
            decisions: Decisions::read(env),
        })
    }
}

fn profile(env: &Env<'_>) -> Result<Profile, Refusal> {
    match env.text_or("CHASE_SETS_RUNTIME_PROFILE", "public").as_str() {
        "landing" => Ok(Profile::Landing),
        "proof" => Ok(Profile::Proof),
        "public" => Ok(Profile::Public),
        _ => refuse("CHASE_SETS_RUNTIME_PROFILE must be landing, proof, or public."),
    }
}

/// The TypeScript worker takes any text and fails when it listens.
fn port(env: &Env<'_>) -> Result<u16, Refusal> {
    match env.raw("PORT") {
        None => Ok(6183),
        Some(port) => match port.trim().parse() {
            Ok(port) => Ok(port),
            Err(_) => refuse("PORT must be the number of a port."),
        },
    }
}

#[cfg(test)]
mod tests;
