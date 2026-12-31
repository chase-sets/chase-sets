//! The accounts at outside services, and where files are kept. Each of these can hold a secret, so none
//! has `Debug`.

use crate::{
    Deployment, Refusal,
    env::{Env, trim},
    refuse,
};

/// Both halves are there or neither: a worker with half an account at Stripe has none.
#[derive(Clone, PartialEq, Eq)]
pub struct Stripe {
    /// For payments.
    pub payments: Option<StripeAccount>,
    /// For payouts and sellers' accounts.
    pub payouts: Option<StripeAccount>,
}

#[derive(Clone, PartialEq, Eq)]
pub struct StripeAccount {
    pub secret_key: String,
    pub api_base: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum KeyMode {
    Absent,
    Test,
    Live,
    Unknown,
}

impl KeyMode {
    fn name(self) -> &'static str {
        match self {
            Self::Absent => "absent",
            Self::Test => "test",
            Self::Live => "live",
            Self::Unknown => "unknown",
        }
    }

    fn of(key: Option<&str>, prefixes: &[&str]) -> Self {
        let Some(key) = key else { return Self::Absent };
        let Some(rest) = prefixes.iter().find_map(|prefix| key.strip_prefix(prefix)) else {
            return Self::Unknown;
        };
        match rest {
            _ if rest.starts_with("test_") => Self::Test,
            _ if rest.starts_with("live_") => Self::Live,
            _ => Self::Unknown,
        }
    }
}

const NO_STRIPE: &str = "STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET, and STRIPE_CONNECT_WEBHOOK_SECRET are required for platform worker payment processing and money movement in production.";
const NO_CONNECT_SECRET: &str = "STRIPE_CONNECT_WEBHOOK_SECRET is required when DEPLOYMENT_ENVIRONMENT=staging; staging must use a distinct Connect webhook secret.";

impl Stripe {
    pub(crate) fn read(
        env: &Env<'_>,
        is_needed: bool,
        deployment: Deployment,
    ) -> Result<Self, Refusal> {
        let secret_key = env.text("STRIPE_SECRET_KEY");
        let publishable_key = env.text("STRIPE_PUBLISHABLE_KEY");
        let webhook = env.text("STRIPE_WEBHOOK_SECRET").is_some();
        let connect_webhook = env.text("STRIPE_CONNECT_WEBHOOK_SECRET").is_some();
        let api_base = env.text("STRIPE_API_BASE_URL");
        env.one_of("STRIPE_CONNECT_ACCOUNTS_API", &[("v1", ()), ("v2", ())])?;
        if deployment == Deployment::Staging && !connect_webhook {
            return refuse(NO_CONNECT_SECRET);
        }
        let is_whole = secret_key.is_some() && publishable_key.is_some() && webhook;
        if is_needed && !(is_whole && connect_webhook) {
            return refuse(NO_STRIPE);
        }
        check_keys(
            secret_key.as_deref(),
            publishable_key.as_deref(),
            deployment,
        )?;
        let account = secret_key.map(|secret_key| StripeAccount {
            secret_key,
            api_base,
        });
        // Outside production one webhook secret may serve both.
        let has_payouts = connect_webhook || (!is_needed && webhook);
        Ok(Self {
            payments: account.clone().filter(|_| is_whole),
            payouts: account.filter(|_| has_payouts),
        })
    }
}

fn check_keys(
    secret: Option<&str>,
    publishable: Option<&str>,
    deployment: Deployment,
) -> Result<(), Refusal> {
    use KeyMode::{Absent, Live, Test, Unknown};
    const SECRET: &str = "STRIPE_SECRET_KEY";
    const PUBLISHABLE: &str = "STRIPE_PUBLISHABLE_KEY";
    let server = KeyMode::of(secret, &["sk_", "rk_"]);
    let public = KeyMode::of(publishable, &["pk_"]);
    let is_restricted = secret.is_some_and(|key| key.starts_with("rk_"));
    let class = match server {
        Absent => "absent",
        Unknown => "unknown",
        Test | Live if is_restricted => "restricted",
        Test | Live => "standard",
    };
    let is_production = deployment == Deployment::Production;
    let (reason, variable) = match (server, public) {
        (Unknown, _) => ("stripe-secret-key-unrecognized", SECRET),
        (_, Unknown) => ("stripe-publishable-key-unrecognized", PUBLISHABLE),
        (Test, Live) | (Live, Test) => ("stripe-key-mode-mismatch", PUBLISHABLE),
        (Live, _) if !is_production => ("stripe-live-key-outside-production", SECRET),
        (_, Live) if !is_production => ("stripe-live-key-outside-production", PUBLISHABLE),
        (Test, _) if is_production => ("stripe-non-live-key-in-production", SECRET),
        (_, Test) if is_production => ("stripe-non-live-key-in-production", PUBLISHABLE),
        _ if is_production && is_restricted => ("stripe-restricted-key-in-production", SECRET),
        _ => return Ok(()),
    };
    Err(Refusal(format!(
        "{variable} was refused by Stripe key classification (reason={reason}, serverKeyMode={}, serverKeyClass={class}, publishableKeyMode={}, deploymentEnvironment={}).",
        server.name(),
        public.name(),
        deployment.name(),
    )))
}

/// The account that buys labels. Without a key none is bought.
#[derive(Clone, PartialEq, Eq)]
pub struct Postage {
    pub api_key: Option<String>,
    pub api_base: Option<String>,
    pub mode: PostageMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PostageMode {
    Test,
    Production,
}

impl Postage {
    /// `Email::read` has refused a worker in production that has no key.
    pub(crate) fn read(env: &Env<'_>) -> Result<Self, Refusal> {
        let modes = [
            ("test", PostageMode::Test),
            ("production", PostageMode::Production),
        ];
        let mode = env.one_of("EASYPOST_MODE", &modes)?;
        Ok(Self {
            api_key: env.text("EASYPOST_API_KEY"),
            api_base: env.text("EASYPOST_API_BASE_URL"),
            mode: mode.unwrap_or(PostageMode::Test),
        })
    }
}

#[derive(Clone, PartialEq, Eq)]
pub enum Email {
    Off,
    Ses {
        region: String,
        access_key_id: String,
        secret_access_key: String,
        from: String,
        configuration_set: String,
        source_arn: String,
    },
    /// Into a file on this machine.
    Kept {
        file: String,
    },
}

const NO_SES: &str = "SES_AWS_REGION, SES_AWS_ACCESS_KEY_ID, SES_AWS_SECRET_ACCESS_KEY, SES_FROM_EMAIL, SES_CONFIGURATION_SET_NAME, and SES_SOURCE_ARN are required when NOTIFICATION_EMAIL_PROVIDER=amazon-ses.";

impl Email {
    /// Also refuses a worker that needs an account for labels and has none, which the TypeScript
    /// worker does between the two halves of this.
    pub(crate) fn read(
        env: &Env<'_>,
        needs_providers: bool,
        is_production: bool,
    ) -> Result<Self, Refusal> {
        #[derive(Clone, Copy)]
        enum Kind {
            Off,
            Ses,
            Kept,
        }
        let kinds = [
            ("noop", Kind::Off),
            ("amazon-ses", Kind::Ses),
            ("local-capture", Kind::Kept),
        ];
        let kind = env.one_of("NOTIFICATION_EMAIL_PROVIDER", &kinds)?;
        if needs_providers && env.text("EASYPOST_API_KEY").is_none() {
            return refuse(
                "EASYPOST_API_KEY is required for platform worker postage label work in production.",
            );
        }
        let ses = || {
            Some(Self::Ses {
                region: env.text("SES_AWS_REGION")?,
                access_key_id: env.text("SES_AWS_ACCESS_KEY_ID")?,
                secret_access_key: env.text("SES_AWS_SECRET_ACCESS_KEY")?,
                from: env.text("SES_FROM_EMAIL")?,
                configuration_set: env.text("SES_CONFIGURATION_SET_NAME")?,
                source_arn: env.text("SES_SOURCE_ARN")?,
            })
        };
        match kind.unwrap_or(Kind::Off) {
            Kind::Off => Ok(Self::Off),
            Kind::Ses => ses().ok_or_else(|| Refusal(NO_SES.to_owned())),
            Kind::Kept if is_production => refuse(
                "NOTIFICATION_EMAIL_PROVIDER=local-capture is only allowed outside production.",
            ),
            Kind::Kept => Ok(Self::Kept {
                file: env.text_or(
                    "LOCAL_EMAIL_CAPTURE_FILE",
                    "artifacts/notifications/local-email-capture.jsonl",
                ),
            }),
        }
    }
}

/// Whether notifications also go to phones. No native part sends any yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MobileMessaging {
    Off,
    Twilio,
}

pub(crate) fn mobile_messaging_kind(env: &Env<'_>) -> Result<MobileMessaging, Refusal> {
    let kinds = [
        ("noop", MobileMessaging::Off),
        ("twilio", MobileMessaging::Twilio),
    ];
    let kind = env.one_of("MOBILE_MESSAGING_PROVIDER", &kinds)?;
    Ok(kind.unwrap_or(MobileMessaging::Off))
}

pub(crate) fn mobile_messaging_account(
    env: &Env<'_>,
    kind: MobileMessaging,
) -> Result<(), Refusal> {
    let needed = [
        "TWILIO_ACCOUNT_SID",
        "TWILIO_AUTH_TOKEN",
        "TWILIO_MESSAGING_SERVICE_SID",
    ];
    if kind == MobileMessaging::Twilio && needed.iter().any(|name| env.text(name).is_none()) {
        return refuse(
            "TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_MESSAGING_SERVICE_SID are required when MOBILE_MESSAGING_PROVIDER=twilio.",
        );
    }
    Ok(())
}

/// Where files are.
#[derive(Clone, PartialEq, Eq)]
pub enum Store {
    Folder {
        root: String,
        public_base: String,
    },
    Bucket {
        bucket: String,
        region: String,
        public_base: String,
        endpoint: Option<String>,
        /// The id and the secret. None leaves them to the machine.
        keys: Option<(String, String)>,
        has_path_style: bool,
    },
}

/// Where the pictures of Catalog's items are.
#[derive(Clone, PartialEq, Eq)]
pub struct CatalogAssets(pub Store);

struct Place<'a> {
    prefix: &'a str,
    root: &'a str,
    public_base: String,
    only_buckets: &'a str,
}

impl Store {
    fn read(env: &Env<'_>, place: Place<'_>, is_production: bool) -> Result<Self, Refusal> {
        let prefix = place.prefix;
        let of = |name: &str| env.text(&format!("{prefix}_{name}"));
        let default = if is_production { "s3" } else { "filesystem" };
        let kind = of("STORAGE_KIND").unwrap_or_else(|| default.to_owned());
        match kind.as_str() {
            "filesystem" if is_production => return refuse(place.only_buckets),
            "filesystem" => {
                return Ok(Self::Folder {
                    root: of("LOCAL_ROOT").unwrap_or_else(|| place.root.to_owned()),
                    public_base: of("PUBLIC_BASE_URL").unwrap_or(place.public_base),
                });
            }
            "s3" => {}
            _ => {
                return Err(Refusal(format!(
                    "{prefix}_STORAGE_KIND must be filesystem or s3."
                )));
            }
        }
        let (Some(bucket), Some(region), Some(public_base)) =
            (of("S3_BUCKET"), of("S3_REGION"), of("PUBLIC_BASE_URL"))
        else {
            return Err(Refusal(format!(
                "{prefix}_S3_BUCKET, {prefix}_S3_REGION, and {prefix}_PUBLIC_BASE_URL are required when {prefix}_STORAGE_KIND=s3."
            )));
        };
        let keys = match (of("S3_ACCESS_KEY_ID"), of("S3_SECRET_ACCESS_KEY")) {
            (Some(id), Some(secret)) => Some((id, secret)),
            (None, None) => None,
            _ => {
                return Err(Refusal(format!(
                    "{prefix}_S3_ACCESS_KEY_ID and {prefix}_S3_SECRET_ACCESS_KEY must be configured together."
                )));
            }
        };
        Ok(Self::Bucket {
            bucket,
            region,
            public_base,
            endpoint: of("S3_ENDPOINT"),
            keys,
            has_path_style: env.flag(&format!("{prefix}_S3_FORCE_PATH_STYLE"), false)?,
        })
    }

    /// In production the files of listings share Catalog's place unless they have their own.
    pub(crate) fn listing_photos(
        env: &Env<'_>,
        port: u16,
        is_production: bool,
        catalog: &Self,
    ) -> Result<Self, Refusal> {
        const PREFIX: &str = "MARKETPLACE_LISTING_PHOTO";
        let kind = env.text("MARKETPLACE_LISTING_PHOTO_STORAGE_KIND");
        if is_production && kind.is_none() {
            return Ok(catalog.clone());
        }
        let place = Place {
            prefix: PREFIX,
            root: "artifacts/marketplace-listing-photos",
            public_base: format!("http://localhost:{port}/marketplace-listing-photos"),
            only_buckets: "MARKETPLACE_LISTING_PHOTO_STORAGE_KIND=s3 is required for Marketplace listing photo storage in production.",
        };
        Self::read(env, place, is_production)
    }
}

impl CatalogAssets {
    pub(crate) fn read(env: &Env<'_>, port: u16, is_production: bool) -> Result<Self, Refusal> {
        let api = env.text_or("PLATFORM_API_URL", &format!("http://localhost:{port}"));
        let api = api.strip_suffix('/').unwrap_or(&api);
        let place = Place {
            prefix: "CATALOG_ASSET",
            root: "artifacts/catalog-assets",
            public_base: format!("{api}/catalog-assets"),
            only_buckets: "CATALOG_ASSET_STORAGE_KIND=s3 is required for Catalog asset storage in production.",
        };
        Store::read(env, place, is_production).map(Self)
    }
}

/// What allows the job that deletes evidence files to do so, as it was declared.
#[derive(Clone, PartialEq, Eq)]
pub struct Evidence {
    pub binding: Option<String>,
    pub instance: Option<String>,
    pub implementation: Option<String>,
}

impl Evidence {
    pub(crate) fn read(env: &Env<'_>) -> Self {
        let of = |name| env.raw(name).filter(|value| !value.is_empty());
        Self {
            binding: of("SUPPORT_EVIDENCE_CLEANUP_BINDING_JSON"),
            instance: of("CHASE_SETS_DEPLOYMENT_INSTANCE"),
            implementation: of("CHASE_SETS_IMPLEMENTATION_SHA"),
        }
    }
}

/// The application at eBay.
#[derive(Clone, PartialEq, Eq)]
pub struct Ebay {
    /// Otherwise eBay's sandbox.
    pub is_production: bool,
    pub client_id: String,
    pub client_secret: String,
    pub redirect_name: String,
}

impl Ebay {
    /// A sandbox application that is not whole is none, and one of production is refused.
    pub(crate) fn read(env: &Env<'_>, is_production: bool) -> Result<Option<Self>, Refusal> {
        const AT_MOST: usize = 2048;
        let is_enabled = env.flag("EBAY_PRODUCTION_CONNECTION_ENABLED", false)?;
        if is_production && !is_enabled {
            return Ok(None);
        }
        let of = |name| {
            let value = env.raw(name)?;
            let is_usable = !trim(&value).is_empty()
                && value.encode_utf16().count() <= AT_MOST
                && !value.contains(['\r', '\n', '\0']);
            is_usable.then_some(value)
        };
        let of_the_other = if is_production { "SBX-" } else { "PRD-" };
        let application = || {
            Some(Self {
                is_production,
                client_id: of("EBAY_APPLICATION_CLIENT_ID")?,
                client_secret: of("EBAY_APPLICATION_CLIENT_SECRET")
                    .filter(|secret| !secret.starts_with(of_the_other))?,
                redirect_name: of("EBAY_OAUTH_RUNAME")?,
            })
        };
        match application() {
            None if is_production => refuse("ebay_production_connection_configuration_invalid"),
            application => Ok(application),
        }
    }
}

/// What sellers may do with the listings they have at eBay.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EbayListings {
    pub labels: bool,
    pub stock: bool,
    pub photos: bool,
    pub comparison: bool,
}

impl EbayListings {
    pub(crate) fn read(env: &Env<'_>) -> Result<Self, Refusal> {
        let of = |name: &str| env.flag(&format!("EBAY_LISTING_{name}_ENABLED"), false);
        Ok(Self {
            labels: of("LABELS")?,
            stock: of("STOCK")?,
            photos: of("PHOTOS")?,
            comparison: of("COMPARISON")?,
        })
    }
}

/// The account at Voyage and how it is asked. Times are in milliseconds.
#[derive(Clone, PartialEq)]
pub struct Voyage {
    pub api_key: Option<String>,
    pub model: String,
    pub batch: f64,
    pub timeout: f64,
    pub attempts: f64,
    pub backoff: f64,
    pub backoff_at_most: f64,
    /// What the operator set about searching by meaning, and about using it when words find nothing.
    pub rollout: Option<String>,
    pub rescue: Option<String>,
}

impl Voyage {
    /// Whether search texts are embedded: there is a key, and the operator did not switch it off.
    pub fn embeds(&self) -> bool {
        self.api_key.is_some() && crate::decisions::is_on(self.rollout.as_deref())
    }

    pub(crate) fn read(env: &Env<'_>) -> Self {
        let of = |name: &str, default| env.positive(&format!("VOYAGE_EMBEDDING_{name}"), default);
        Self {
            api_key: env.text("VOYAGE_API_KEY"),
            model: env.text_or("VOYAGE_EMBEDDING_MODEL", "voyage-4-lite"),
            batch: of("BATCH_SIZE", 128.0),
            timeout: of("TIMEOUT_MS", 15_000.0),
            attempts: of("MAX_ATTEMPTS", 4.0),
            backoff: of("RETRY_BACKOFF_BASE_MS", 500.0),
            backoff_at_most: of("RETRY_BACKOFF_MAX_MS", 10_000.0),
            rollout: env.text("DISCOVERY_SEARCH_EMBEDDINGS"),
            rescue: env.text("DISCOVERY_SEARCH_RESCUE"),
        }
    }
}

/// The merchant account at Google, and how far the worker may go with it.
#[derive(Clone, PartialEq, Eq)]
pub struct GoogleMerchant {
    pub is_on: bool,
    /// Asks Google to check what it is sent and to change nothing.
    pub is_dry: bool,
    pub account: Option<String>,
    pub source: Option<String>,
    pub country: String,
    pub language: String,
    pub label: String,
    /// The variable that holds the credential.
    pub credential_name: Option<String>,
    pub approval: Option<String>,
}

/// Whether it is on, and whether it is dry.
pub(crate) fn merchant_switches(env: &Env<'_>) -> Result<(bool, bool), Refusal> {
    let is_on = env.flag("GOOGLE_MERCHANT_SYNC_ENABLED", false)?;
    Ok((is_on, env.flag("GOOGLE_MERCHANT_DRY_RUN", true)?))
}

impl GoogleMerchant {
    pub(crate) fn read(env: &Env<'_>) -> Self {
        let of = |name: &str| env.text(&format!("GOOGLE_MERCHANT_{name}"));
        let country = of("TARGET_COUNTRY").unwrap_or_else(|| "US".to_owned());
        Self {
            is_on: false,
            is_dry: true,
            account: of("ACCOUNT_ID"),
            source: of("API_DATA_SOURCE_ID"),
            language: of("CONTENT_LANGUAGE").unwrap_or_else(|| "en".to_owned()),
            label: of("FEED_LABEL").unwrap_or_else(|| country.clone()),
            country,
            credential_name: of("CREDENTIAL_SECRET_NAME"),
            approval: of("PRODUCTION_SYNC_APPROVAL_REFERENCE"),
        }
    }

    /// Nothing is checked while it is off.
    pub(crate) fn checked(self, (is_on, is_dry): (bool, bool)) -> Result<Self, Refusal> {
        const PLACEHOLDERS: [&str; 13] = [
            "tbd",
            "todo",
            "none",
            "null",
            "n/a",
            "na",
            "placeholder",
            "example",
            "sample",
            "test",
            "ticket",
            "record",
            "launch-000",
        ];
        let this = Self {
            is_on,
            is_dry,
            ..self
        };
        if !is_on {
            return Ok(this);
        }
        let missing: Vec<_> = [
            ("GOOGLE_MERCHANT_ACCOUNT_ID", &this.account),
            ("GOOGLE_MERCHANT_API_DATA_SOURCE_ID", &this.source),
            (
                "GOOGLE_MERCHANT_CREDENTIAL_SECRET_NAME",
                &this.credential_name,
            ),
        ]
        .into_iter()
        .filter_map(|(name, value)| value.is_none().then_some(name))
        .collect();
        if !missing.is_empty() {
            return Err(Refusal(format!(
                "{} are required when GOOGLE_MERCHANT_SYNC_ENABLED=true.",
                missing.join(", ")
            )));
        }
        let is_country = |text: &[u8]| text.len() == 2 && text.iter().all(u8::is_ascii_uppercase);
        if !is_country(this.country.as_bytes()) {
            return refuse(
                "GOOGLE_MERCHANT_TARGET_COUNTRY must be an ISO 3166-1 alpha-2 country code such as US.",
            );
        }
        let is_word = |text: &[u8]| text.len() == 2 && text.iter().all(u8::is_ascii_lowercase);
        let is_language = match this.language.as_bytes() {
            [word @ .., b'-', a, b] => is_word(word) && is_country(&[*a, *b]),
            word => is_word(word),
        };
        if !is_language {
            return refuse(
                "GOOGLE_MERCHANT_CONTENT_LANGUAGE must be a language code such as en or en-US.",
            );
        }
        let approval = this.approval.as_deref();
        let is_real = |text: &str| {
            text.encode_utf16().count() >= 6
                && !PLACEHOLDERS.contains(&text.to_ascii_lowercase().as_str())
        };
        if approval.is_some_and(|approval| !is_real(approval)) {
            return refuse(
                "GOOGLE_MERCHANT_PRODUCTION_SYNC_APPROVAL_REFERENCE must point to a real external evidence record, not a placeholder.",
            );
        }
        if !is_dry && approval.is_none() {
            return refuse(
                "GOOGLE_MERCHANT_PRODUCTION_SYNC_APPROVAL_REFERENCE is required when GOOGLE_MERCHANT_DRY_RUN=false. Run `pnpm run ops google-shopping:launch-readiness-evidence -- --expected-mode live` and record the passing evidence reference before enabling live Merchant writes.",
            );
        }
        Ok(this)
    }
}
