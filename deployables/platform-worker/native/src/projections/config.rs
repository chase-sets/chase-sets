use crate::shared::{self, GROUPS, Group, MULTI_GROUPS, MultiGroup, Sources};
use crate::{
    catalog_imports,
    jobs::{self, HostedJob, JOBS},
};
use chase_sets_catalog_bulk_review_jobs_runner::{
    postgres::{
        self as catalog_reviews,
        pictures::{Studio, StudioSettings},
    },
    promotion::rollout::{ENVIRONMENT, Rollout, Work},
};
use chase_sets_catalog_provider_scope_refresh_runner::postgres as provider_scopes;
use chase_sets_channels_ebay::{Custody, Ebay, Environment, Keyring};
use chase_sets_discovery_category_runner::postgres::{Endpoint, Endpoints, Error};
use chase_sets_discovery_google_shopping_sync_runner as google;
use chase_sets_discovery_saved_list_picker_runner::postgres::Endpoints as PickerEndpoints;
use chase_sets_discovery_search_runner::postgres::Endpoints as SearchEndpoints;
use chase_sets_discovery_voyage::{self as voyage, Voyage};
use chase_sets_easypost::{EasyPost, Mode};
use chase_sets_google_merchant::{self as merchant, Approval, Merchant};
use chase_sets_object_storage::{Bucket, Settings as BucketSettings};
use chase_sets_projection_runner::{
    Replay,
    postgres::{
        Endpoints as SharedEndpoints,
        idle::{Reader, Watched},
    },
};
use chase_sets_projection_schedule::postgres::Address;
use chase_sets_ses_email::{Ses, Settings};
use chase_sets_stripe::Stripe;
use chase_sets_support_evidence_cleanup_runner::{Binding, Scope};
#[cfg(unix)]
use std::path::{Component, Path, PathBuf};
use std::{sync::Arc, time::Duration};
use tokio::time::{sleep, timeout};
use url::Url;

struct Target {
    url: String,
    /// The URL's server address: not secret, and attested with the names.
    server: String,
    role: String,
    database: String,
    schema: String,
}

impl Target {
    fn endpoint<'a>(&'a self, comment: Option<&'a str>) -> Endpoint<'a> {
        Endpoint {
            url: &self.url,
            database: &self.database,
            role: &self.role,
            schema: &self.schema,
            database_comment: comment,
        }
    }
}

/// The search projection's private socket and the alias contribution setting
/// the worker resolved for it. Both or neither are configured.
pub struct Search {
    pub socket: String,
    pub aliases: bool,
}

/// The Saved List picker projection's private socket. It reads Collections, so
/// the host then holds that binding too; socket and binding come together.
pub struct Picker {
    pub socket: String,
}

/// A registered shared group the worker configured, and its private socket. The
/// host then holds the bindings of the contexts its replay contract names. A
/// group that reads the marketplace indexing decision comes with it; any other
/// is `false` and attests none. A group that appends (a reaction, or a projection
/// that signals) comes with whether its appends notify the wake relay; any other
/// group is `false`.
pub struct Shared {
    pub group: &'static Group,
    pub socket: String,
    pub indexing: bool,
    pub wakes: bool,
}

/// A registered multi-source group the worker configured, and its private
/// socket. The host then holds the bindings of every member's source and of
/// the group's target. A group that reads the marketplace indexing decision
/// comes with it; any other is `false` and attests none. So does one that
/// appends, with whether its appends notify the wake relay.
pub struct Multi {
    pub group: &'static MultiGroup,
    pub socket: String,
    pub indexing: bool,
    pub wakes: bool,
}

/// A registered scheduled job the worker configured: its private socket, its
/// interval and which of its contexts' appends notify the wake relay. All three
/// come together, with the binding of every context it works on. So do the
/// recipients of the job that addresses people; any other has none.
pub struct Scheduled {
    pub job: &'static HostedJob,
    pub socket: String,
    pub interval_ms: i32,
    pub wakes: Vec<&'static str>,
    pub recipients: Option<Vec<String>>,
    /// What its question about waiting rows compares them with, if it has such a one.
    pub compared: Option<String>,
    pub from: Option<String>,
}

/// The idle check's private socket, and how it reaches each context the hosted groups
/// read or write: through the context's pooler. They come together. It is not a
/// projection, so nothing here decides what a pass does.
pub struct Idle {
    pub socket: String,
    pooled: Vec<(&'static str, Pooled)>,
}

/// The schedule's private socket and what it needs besides the idle check's addresses: the
/// control plane at its pooler, the worker's own lease owner id, under which the host
/// admits its passes, the jobs that take another admission than the groups, and those among
/// them that deliver and take a third.
pub struct Scheduling {
    pub socket: String,
    pub owner: String,
    pub apart: Vec<&'static str>,
    pub deliveries: Vec<&'static str>,
    control: Pooled,
}

/// A context's address at its pooler, which knows the database by the pool's name. The
/// role and the database behind it are those of the context's own binding.
struct Pooled {
    url: String,
    server: String,
    pool: String,
}

impl Pooled {
    /// `url` must name the role of the binding itself.
    fn new(url: String, target: &Target) -> Option<Self> {
        let parsed = Url::parse(&url).ok()?;
        let pool = parsed.path().strip_prefix('/')?.to_owned();
        if !pool_name(&pool)
            || !matches!(parsed.scheme(), "postgresql" | "postgres")
            || parsed.username() != target.role
            || parsed.password()?.is_empty()
        {
            return None;
        }
        let server = format!("{}:{}", parsed.host_str()?, parsed.port().unwrap_or(5432));
        Some(Self { url, server, pool })
    }

    /// The database, schema and role of a binding's passes, and where it is read through.
    fn attested(&self, name: &str, t: &Target) -> String {
        format!(
            "{name}={}.{}.{}@{}/{}",
            t.database, t.schema, t.role, self.server, self.pool
        )
    }

    fn address<'a>(&'a self, target: &'a Target) -> Address<'a> {
        Address {
            url: &self.url,
            database: &target.database,
            role: &target.role,
            schema: &target.schema,
        }
    }
}

pub struct Config {
    pub socket: String,
    pub search: Option<Search>,
    pub picker: Option<Picker>,
    pub shared: Vec<Shared>,
    pub multi: Vec<Multi>,
    pub jobs: Vec<Scheduled>,
    pub idle: Option<Idle>,
    pub schedule: Option<Scheduling>,
    /// The account the groups and jobs that ask Stripe use: present exactly with one of them.
    pub stripe: Option<Stripe>,
    /// Whether Settlement holds added funds: present exactly with a job or the group that
    /// works by it.
    pub prepaid_balance: Option<bool>,
    /// The account the jobs that ask EasyPost use: present exactly with one of them.
    pub easypost: Option<EasyPost>,
    /// The account the job that asks Voyage uses: present exactly with it.
    pub voyage: Option<Voyage>,
    /// What the jobs that queue work for Google queue: present exactly with one of them.
    pub google_shopping: Option<google::Settings>,
    /// The account the lanes that ask Google use, and how far they may go: present exactly
    /// with one of them.
    pub merchant: Option<Merchant>,
    /// The eBay application and the keyring of the jobs that work with sellers' eBay
    /// accounts, as far as the worker has them: present exactly with one of them.
    pub ebay: Option<Custody>,
    /// Whether sellers may ask for what each of these jobs does with their eBay listings, custom
    /// labels or a list to choose stock from: each present exactly with its job.
    pub on_request: [Option<bool>; jobs::ON_REQUEST.len()],
    /// Where the job that brings the photos of sellers' eBay listings makes and keeps them, or
    /// None inside while sellers may not ask for that: present exactly with it.
    pub listing_photos: Option<Option<jobs::PhotoStudio>>,
    /// How the job that asks Catalog's providers may ask them: present exactly with it.
    pub catalog_providers: Option<provider_scopes::Settings>,
    /// What the lanes that promote the providers' records may promote and where they keep their
    /// pictures: present exactly with one of them.
    pub catalog_reviews: Option<catalog_reviews::Settings>,
    /// What the lane that imports the providers' records may ask and import, and where it keeps
    /// their pictures: present exactly with it.
    pub catalog_imports: Option<catalog_imports::Settings>,
    /// The account the jobs that send notifications email with. None with one of
    /// them is a worker that sends no email.
    pub ses: Option<Ses>,
    /// What allows the job that deletes evidence files to do so, and the bucket they are
    /// in: present exactly with that job.
    pub evidence: Option<(Binding, Bucket)>,
    targets: [Target; 3],
    /// The bindings beyond Catalog, Discovery and control, by context name.
    contexts: Vec<(&'static str, Target)>,
    comment: Option<String>,
}

/// Every context the host can bind beyond Catalog, Discovery and control: the
/// picker's Collections, each registered group's source and target and the
/// further contexts it opens, and each registered job's. None of them may be the
/// control plane.
fn optional_contexts() -> Option<Vec<&'static str>> {
    let mut contexts = vec!["collections"];
    let multi = MULTI_GROUPS
        .iter()
        .flat_map(|group| group.members)
        .map(|member| member.replay);
    let named = GROUPS
        .iter()
        .map(|group| group.replay)
        .chain(multi)
        .flat_map(|replay| [replay.source, replay.target])
        .chain(GROUPS.iter().flat_map(|group| group.further()))
        .chain(
            MULTI_GROUPS
                .iter()
                .flat_map(|group| group.reads.iter().copied()),
        )
        .chain(JOBS.iter().flat_map(HostedJob::contexts));
    for context in named {
        if context == "control" {
            return None;
        }
        if context != "catalog" && context != "discovery" && !contexts.contains(&context) {
            contexts.push(context);
        }
    }
    Some(contexts)
}

/// Each registered group is well formed and named apart from the others and
/// from the dedicated services, and names each further context it opens once and
/// none its runner already holds a session on. The handlers of a multi-source
/// group may also read one of its sources, over a session of their own.
fn registry_valid() -> bool {
    GROUPS.iter().enumerate().all(|(i, group)| {
        shared::valid_name(group.name)
            && group.further().enumerate().all(|(i, context)| {
                ![group.replay.source, group.replay.target, "discovery"].contains(&context)
                    && !group.further().take(i).any(|other| other == context)
            })
            && !["category", "search", "picker"].contains(&group.name)
            && group.replay.valid()
            && GROUPS[..i].iter().all(|other| other.name != group.name)
    }) && MULTI_GROUPS.iter().enumerate().all(|(i, group)| {
        shared::valid_name(group.name)
            && !["category", "search", "picker"].contains(&group.name)
            && group.valid()
            && group.reads.iter().enumerate().all(|(i, context)| {
                *context != "discovery"
                    && group.members.iter().all(|m| m.replay.target != *context)
                    && !group.reads[..i].contains(context)
            })
            && GROUPS.iter().all(|other| other.name != group.name)
            && MULTI_GROUPS[..i]
                .iter()
                .all(|other| other.name != group.name)
    })
}

/// An absolute socket path in normal form (no `.`, `..`, repeated or trailing
/// separators), so two distinct strings never name the same socket.
#[cfg(unix)]
fn socket_path(socket: &str) -> bool {
    let path = Path::new(socket);
    path.is_absolute()
        && socket.len() <= 107
        && path
            .components()
            .all(|part| matches!(part, Component::RootDir | Component::Normal(_)))
        && path.components().collect::<PathBuf>().as_os_str() == socket
}

/// A named pipe on this machine. Pipe names ignore case, so only lowercase
/// letters, digits and hyphens: two distinct strings never name the same pipe.
#[cfg(windows)]
fn socket_path(socket: &str) -> bool {
    socket.strip_prefix(r"\\.\pipe\").is_some_and(|name| {
        (1..=200).contains(&name.len())
            && name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    })
}

/// The environment variable that carries a context's pooled address.
pub fn pooled_variable(context: &str) -> String {
    let name = context.to_ascii_uppercase().replace('-', "_");
    format!("DISCOVERY_CATEGORY_{name}_POOLED_URL")
}

pub fn identifier(s: &str) -> bool {
    (1..=63).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        && !s.starts_with("pg_")
}

/// A pool's name, which unlike a database's may have hyphens.
pub fn pool_name(s: &str) -> bool {
    (1..=63).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
}

/// A worker's lease owner id, which one word of a fingerprint carries.
pub fn owner_name(s: &str) -> bool {
    (1..=255).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_graphic())
}

/// The contract of every subscription the host serves passes for.
fn replays<'a>(
    search: &'a Option<Search>,
    picker: &'a Option<Picker>,
    shared: &'a [Shared],
    multi: &'a [Multi],
) -> impl Iterator<Item = &'static Replay> + 'a {
    [&chase_sets_discovery_category_runner::REPLAY]
        .into_iter()
        .chain(
            search
                .iter()
                .map(|_| &chase_sets_discovery_search_runner::REPLAY),
        )
        .chain(
            picker
                .iter()
                .map(|_| &chase_sets_discovery_saved_list_picker_runner::REPLAY),
        )
        .chain(shared.iter().map(|s| s.group.replay))
        .chain(
            multi
                .iter()
                .flat_map(|m| m.group.members)
                .map(|member| member.replay),
        )
}

/// The address of a stand-in for a service, which may only be on this machine: what goes to
/// it carries the service's key. None refuses the host; `Some(None)` is the service itself.
fn stand_in(address: Option<String>) -> Option<Option<String>> {
    let Some(address) = address else {
        return Some(None);
    };
    let url = Url::parse(&address).ok()?;
    let here = matches!(url.host_str()?, "localhost" | "127.0.0.1" | "[::1]");
    here.then_some(Some(address))
}

/// The merchant account of the lanes that ask Google, if there are any. None for anything the
/// incumbent's configuration refuses, above all a live sync nobody approved, and for a setting
/// that has no use: an account while the sync is off, or a credential that would not be sent.
pub fn merchant_account(
    asked: bool,
    get: impl Fn(&str) -> Option<String>,
) -> Option<Option<Merchant>> {
    let reach = get(jobs::MERCHANT_REACH);
    let account = jobs::MERCHANT.map(&get);
    let approval = get(jobs::MERCHANT_APPROVAL);
    let credential = get(jobs::MERCHANT_CREDENTIAL);
    let base = stand_in(get(jobs::MERCHANT_BASE))?;
    let others = [&approval, &credential, &base];
    let alone = account.iter().chain(others).all(Option::is_none);
    let named = |reach: &str| {
        let [
            Some(account),
            Some(data_source),
            Some(country),
            Some(language),
            Some(feed_label),
            Some(secret_name),
        ] = &account
        else {
            return None;
        };
        let settings = merchant::Settings {
            account,
            data_source,
            country,
            language,
            feed_label,
            secret_name,
        };
        // One that is given names a record, in a dry run too.
        let approval = match &approval {
            Some(reference) => Some(Approval::recorded(reference)?),
            None => None,
        };
        match (reach, approval, &credential, &base) {
            ("dry-run", _, None, None) => Merchant::dry_run(settings),
            ("live", Some(approval), Some(credential), base) => {
                Merchant::live(settings, approval, credential, base.as_deref())
            }
            _ => None,
        }
    };
    match reach.as_deref() {
        None if !asked && alone => Some(None),
        Some("off") if asked && alone => Some(Some(Merchant::off())),
        Some(reach) if asked => named(reach).map(Some),
        _ => None,
    }
}

/// What the jobs that work with sellers' eBay accounts use, if there are any. The worker says
/// of both the application and the keyring that it has none, so one that went missing on the
/// way refuses the host.
pub fn ebay_custody(asked: bool, get: impl Fn(&str) -> Option<String>) -> Option<Option<Custody>> {
    let environment = get(jobs::EBAY_ENVIRONMENT);
    let application = jobs::EBAY.map(&get);
    let keyring = get(jobs::EBAY_KEYRING);
    if !asked {
        let alone = [&environment, &keyring].into_iter().chain(&application);
        return alone.into_iter().all(Option::is_none).then_some(None);
    }
    let ebay = match (environment?.as_str(), &application) {
        ("off", [None, None, None]) => None,
        (named, [Some(id), Some(secret), Some(ru_name)]) => {
            let environment = Environment::named(named)?;
            Some(Ebay::read(environment, Some(id), Some(secret), Some(ru_name), true).ok()??)
        }
        _ => return None,
    };
    let keyring = Keyring::read(Some(&keyring?)).ok()?;
    Some(Some(Custody { ebay, keyring }))
}

/// What a job's question about waiting rows compares them with: the model a search text has a
/// vector of, or whether sellers may ask for what it does.
fn compared(job: &str, get: impl Fn(&str) -> Option<String>) -> Option<String> {
    let may_ask = |variable: &str| get(variable).map(|may| (may == "on").to_string());
    let asked = jobs::ON_REQUEST.iter().find(|asked| asked.job == job);
    match job {
        jobs::EMBEDDING => get(jobs::VOYAGE[1]),
        jobs::PHOTOGRAPHING => may_ask(jobs::BRINGS_PHOTOS),
        _ => may_ask(asked?.variable),
    }
}

/// Where pictures are made and kept, as the worker names it.
struct Pictures {
    values: [String; 7],
    endpoint: Option<String>,
    path_style: bool,
}

impl Pictures {
    /// None unless every one of `names` is given.
    fn read(
        names: [&str; 8],
        endpoint: &str,
        get: impl Fn(&str) -> Option<String>,
    ) -> Option<Self> {
        let [values @ .., path_style] = names;
        let mut read = <[String; 7]>::default();
        for (value, name) in read.iter_mut().zip(values) {
            *value = get(name)?;
        }
        Some(Self {
            values: read,
            endpoint: get(endpoint),
            path_style: on_or_off(&get(path_style)?)?,
        })
    }

    /// The maker, its library, the address anyone reads the bucket at, and the bucket.
    fn parts(&self) -> (PathBuf, PathBuf, &str, BucketSettings<'_>) {
        let [
            maker,
            library,
            public_url,
            bucket,
            region,
            access_key_id,
            secret_access_key,
        ] = &self.values;
        let bucket = BucketSettings {
            bucket,
            region,
            endpoint: self.endpoint.as_deref(),
            access_key_id,
            secret_access_key,
            path_style: self.path_style,
        };
        (maker.into(), library.into(), public_url, bucket)
    }
}

fn on_or_off(text: &str) -> Option<bool> {
    match text {
        "on" => Some(true),
        "off" => Some(false),
        _ => None,
    }
}

/// Where the job that brings the photos of sellers' eBay listings makes and keeps them, if it is
/// hosted. While sellers may not ask for that it is given no place.
pub fn listing_photos(
    asked: bool,
    get: impl Fn(&str) -> Option<String>,
) -> Option<Option<Option<jobs::PhotoStudio>>> {
    let brings = match get(jobs::BRINGS_PHOTOS) {
        Some(brings) if asked => Some(on_or_off(&brings)?),
        None if !asked => None,
        _ => return None,
    };
    if brings != Some(true) {
        let mut place = jobs::PHOTOS.iter().chain([&jobs::PHOTOS_ENDPOINT]);
        return place
            .all(|name| get(name).is_none())
            .then_some(brings.map(|_| None));
    }
    let place = Pictures::read(jobs::PHOTOS, jobs::PHOTOS_ENDPOINT, get)?;
    let (maker, library, public_url, bucket) = place.parts();
    let studio = jobs::PhotoStudio::new(jobs::PhotoSettings {
        maker,
        library,
        bucket,
        public_url,
    })?;
    Some(Some(Some(studio)))
}

/// Where the Catalog's pictures are made and kept.
pub fn studio(
    names: [&str; 8],
    endpoint: &str,
    get: impl Fn(&str) -> Option<String>,
) -> Option<Studio> {
    let place = Pictures::read(names, endpoint, get)?;
    let (maker, library, public_url, bucket) = place.parts();
    Studio::new(StudioSettings {
        maker,
        library,
        bucket,
        public_url,
        stand_in: None,
    })
}

/// What the lanes that promote the providers' records go by, if one is hosted. The worker keeps
/// them to itself where a provider send window may be armed.
fn catalog_promotions(
    asked: bool,
    get: impl Fn(&str) -> Option<String>,
) -> Option<Option<catalog_reviews::Settings>> {
    let production = get(jobs::PROMOTES_IN_PRODUCTION);
    // Each stop is given, set or not: one that is missing may have stopped a promotion.
    if jobs::promotion_stops().any(|name| get(name).is_some() != asked) {
        return None;
    }
    if !asked {
        let place = jobs::PICTURES.iter().chain([&jobs::PICTURES_ENDPOINT]);
        let mut place = place.chain(&jobs::CLAIMS);
        let alone = production.is_none() && place.all(|name| get(name).is_none());
        return alone.then_some(None);
    }
    let environment = match production?.as_str() {
        "on" => "production",
        "off" => "other",
        _ => return None,
    };
    let stops = |work| {
        let setting = |name: &str| match name {
            ENVIRONMENT => Some(environment.into()),
            name => get(name),
        };
        Rollout::read(work, setting).ok()
    };
    let claims = |name| i32::try_from(jobs::whole(&get(name)?)?).ok();
    let [workflow, job] = jobs::CLAIMS.map(claims);
    let studio = studio(jobs::PICTURES, jobs::PICTURES_ENDPOINT, &get)?;
    Some(Some(catalog_reviews::Settings {
        windows: false,
        promotions: stops(Work::Promotion)?,
        reapplies: stops(Work::Reapply)?,
        pictures: Some(Arc::new(studio)),
        claims: Some(catalog_reviews::Claims {
            workflow: workflow?,
            job: job?,
        }),
        // The host's own connections go with it (`promotion_readers`).
        brake: None,
    }))
}

impl Config {
    pub fn load(get: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let socket = get("DISCOVERY_CATEGORY_SOCKET")?;
        if !socket_path(&socket) {
            return None;
        }
        let search = match (
            get("DISCOVERY_SEARCH_SOCKET"),
            get("DISCOVERY_SEARCH_ALIASES"),
        ) {
            (None, None) => None,
            (Some(path), Some(aliases)) if socket_path(&path) && path != socket => Some(Search {
                socket: path,
                aliases: match aliases.as_str() {
                    "on" => true,
                    "off" => false,
                    _ => return None,
                },
            }),
            _ => return None,
        };
        let comment = match get("DISCOVERY_CATEGORY_MARKER") {
            None => None,
            Some(s) if s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()) => {
                Some(format!("category-runner-parity:{s}"))
            }
            _ => return None,
        };
        let target = |name: &str| {
            let field = |key: &str| get(&format!("DISCOVERY_CATEGORY_{name}_{key}"));
            let role = field("ROLE")?;
            let database = field("DATABASE")?;
            let schema = field("SCHEMA")?;
            let url = field("URL")?;
            let parsed = Url::parse(&url).ok()?;
            // Expectations come from the host, never from the URL. The connector
            // enforces verified transport; Session checks the actual SQL identity.
            if ![&role, &database, &schema].iter().all(|s| identifier(s))
                || !matches!(parsed.scheme(), "postgresql" | "postgres")
                || parsed.username() != role
                || parsed.path().strip_prefix('/')? != database
                || parsed.password()?.is_empty()
                || (comment.is_some()
                    && (database != "category_runner_parity"
                        || parsed.host_str() != Some("localhost")
                        || !matches!(parsed.port(), Some(p) if p != 0 && p != 5432)))
            {
                return None;
            }
            let server = format!("{}:{}", parsed.host_str()?, parsed.port().unwrap_or(5432));
            Some(Target {
                url,
                server,
                role,
                database,
                schema,
            })
        };
        let targets = [target("CATALOG")?, target("DISCOVERY")?, target("CONTROL")?];
        if !registry_valid() || !jobs::registry_valid() {
            return None;
        }
        let picker = get("DISCOVERY_PICKER_SOCKET").map(|socket| Picker { socket });
        // A group's indexing decision comes only with its socket, and only to a
        // group that reads it; one without the other is refused.
        let decision = |socket: Option<String>, indexing: Option<String>, reads: bool| match (
            socket, indexing, reads,
        ) {
            (None, None, _) => Ok(None),
            (Some(socket), None, false) => Ok(Some((socket, false))),
            (Some(socket), Some(indexing), true) => match indexing.as_str() {
                "on" => Ok(Some((socket, true))),
                "off" => Ok(Some((socket, false))),
                _ => Err(()),
            },
            _ => Err(()),
        };
        let mut shared: Vec<Shared> = Vec::new();
        for group in GROUPS {
            let socket = get(&shared::socket_variable(group.name));
            let indexing = get(&shared::indexing_variable(group.name));
            // So does the wake decision of a group that appends.
            let wakes = get(&shared::wakes_variable(group.name));
            let wakes = decision(socket.clone(), wakes, group.appends()).ok()?;
            if let Some((socket, indexing)) = decision(socket, indexing, group.indexing).ok()? {
                shared.push(Shared {
                    group,
                    socket,
                    indexing,
                    wakes: wakes.is_some_and(|(_, on)| on),
                });
            }
        }
        let mut multi: Vec<Multi> = Vec::new();
        for group in MULTI_GROUPS {
            let socket = get(&shared::socket_variable(group.name));
            let indexing = get(&shared::indexing_variable(group.name));
            let wakes = get(&shared::wakes_variable(group.name));
            let wakes = decision(socket.clone(), wakes, group.appends()).ok()?;
            if let Some((socket, indexing)) = decision(socket, indexing, group.indexing).ok()? {
                multi.push(Multi {
                    group,
                    socket,
                    indexing,
                    wakes: wakes.is_some_and(|(_, on)| on),
                });
            }
        }
        let mut jobs: Vec<Scheduled> = Vec::new();
        for job in JOBS {
            let setting = |setting: &str| get(&jobs::variable(job.name(), setting));
            let (recipients, from) = (setting("RECIPIENTS"), setting("FROM"));
            match (setting("SOCKET"), setting("INTERVAL_MS"), setting("WAKES")) {
                (None, None, None) if recipients.is_none() && from.is_none() => {}
                (Some(socket), Some(interval), Some(wakes))
                    if recipients.is_some() == (job.name() == jobs::ADDRESSED)
                        && from.is_some() == (job.name() == jobs::SINCE)
                        && from.as_deref().is_none_or(jobs::is_utc_time) =>
                {
                    jobs.push(Scheduled {
                        job,
                        socket,
                        interval_ms: jobs::interval(&interval)?,
                        wakes: jobs::wakes(job, &wakes)?,
                        recipients: match recipients {
                            Some(text) => Some(jobs::recipients(&text)?),
                            None => None,
                        },
                        compared: compared(job.name(), &get),
                        from,
                    })
                }
                _ => return None,
            }
        }
        let paid = jobs.iter().any(|j| jobs::PAID.contains(&j.job.name()))
            || shared.iter().any(|s| shared::PAID.contains(&s.group.name));
        let stripe = match (get(jobs::STRIPE_KEY), get(jobs::STRIPE_BASE)) {
            (Some(key), base) if paid => Some(Stripe::new(&key, base.as_deref())?),
            (None, None) if !paid => None,
            _ => return None,
        };
        let funding = jobs.iter().any(|j| jobs::FUNDED.contains(&j.job.name()))
            || shared.iter().any(|s| s.group.name == jobs::FUNDING_GROUP);
        let prepaid_balance = match get(jobs::PREPAID_BALANCE).as_deref() {
            Some("on") if funding => Some(true),
            Some("off") if funding => Some(false),
            None if !funding => None,
            _ => return None,
        };
        let postal = jobs.iter().any(|j| jobs::POSTAL.contains(&j.job.name()));
        let easypost =
            match [jobs::EASYPOST_KEY, jobs::EASYPOST_MODE, jobs::EASYPOST_BASE].map(&get) {
                [Some(key), Some(mode), base] if postal => {
                    Some(EasyPost::new(&key, base.as_deref(), Mode::named(&mode)?)?)
                }
                [None, None, None] if !postal => None,
                _ => return None,
            };
        let embeds = jobs.iter().any(|j| j.job.name() == jobs::EMBEDDING);
        let voyage_base = stand_in(get(jobs::VOYAGE_BASE))?;
        let voyage = match jobs::VOYAGE.map(&get) {
            [
                Some(key),
                Some(model),
                Some(batch),
                Some(timeout),
                Some(attempts),
                Some(backoff),
                Some(longest_backoff),
            ] if embeds => {
                let millis = |text: &str| Some(Duration::from_millis(jobs::whole(text)?.into()));
                let settings = voyage::Settings {
                    model,
                    batch: jobs::whole(&batch)?.try_into().ok()?,
                    timeout: millis(&timeout)?,
                    attempts: jobs::whole(&attempts)?,
                    backoff: millis(&backoff)?,
                    longest_backoff: millis(&longest_backoff)?,
                };
                Some(Voyage::new(&key, voyage_base.as_deref(), settings)?)
            }
            settings if !embeds && settings.iter().chain([&voyage_base]).all(Option::is_none) => {
                None
            }
            _ => return None,
        };
        let queues = jobs.iter().any(|j| jobs::QUEUING.contains(&j.job.name()));
        let google_shopping = match jobs::GOOGLE_SHOPPING.map(&get) {
            [Some(mode), Some(maintenance), Some(days), Some(diagnostics)] if queues => {
                Some(google::Settings::new(
                    google::Mode::named(&mode)?,
                    jobs::number(&maintenance)?,
                    jobs::number(&days)?,
                    jobs::number(&diagnostics)?,
                ))
            }
            settings if !queues && settings.iter().all(Option::is_none) => None,
            _ => return None,
        };
        let hosts = |name| jobs.iter().any(|j| j.job.name() == name);
        let (lists, imports) = (hosts(jobs::LISTING), hosts(jobs::IMPORTING));
        let promotes = jobs.iter().any(|j| jobs::promotes(j.job.name()));
        // Each is given, set or not: one that is missing may have stopped a provider. Some are
        // for more than one of these jobs.
        let wanted = |name| {
            lists && jobs::catalog_providers().any(|known| known == name)
                || imports && catalog_imports::settings().any(|known| known == name)
                || promotes && jobs::promotion_stops().any(|known| known == name)
        };
        let mut known = jobs::catalog_providers().chain(catalog_imports::settings());
        if known.any(|name| get(name).is_some() != wanted(name)) {
            return None;
        }
        let catalog_providers = if lists {
            Some(provider_scopes::Settings::read(&get, None).ok()?)
        } else {
            None
        };
        let promotions = catalog_promotions(promotes, &get)?;
        if get(jobs::IMPORTS_FOR).is_some() != imports {
            return None;
        }
        let catalog_imports = match &promotions {
            Some(promotions) if imports => {
                let studio = promotions.pictures.clone()?;
                Some(catalog_imports::Settings::read(&get)?.with_pictures(studio))
            }
            _ => None,
        };
        let catalog_reviews = promotions.filter(|_| jobs::PROMOTIONS.into_iter().any(hosts));
        let sends = jobs.iter().any(|j| jobs::sends(j.job.name()));
        let asks = |job: &Scheduled| jobs::MERCHANDISING.contains(&job.job.name());
        let merchant = merchant_account(jobs.iter().any(asks), &get)?;
        let sells = jobs.iter().any(|j| jobs::SELLING.contains(&j.job.name()));
        let ebay = ebay_custody(sells, &get)?;
        let mut on_request = [None; jobs::ON_REQUEST.len()];
        for (kept, asked) in on_request.iter_mut().zip(&jobs::ON_REQUEST) {
            let listed = jobs.iter().any(|j| j.job.name() == asked.job);
            *kept = match get(asked.variable).as_deref() {
                Some("on") if listed => Some(true),
                Some("off") if listed => Some(false),
                None if !listed => None,
                _ => return None,
            };
        }
        let brings = jobs.iter().any(|j| j.job.name() == jobs::PHOTOGRAPHING);
        let listing_photos = listing_photos(brings, &get)?;
        let ses = match (get(jobs::EMAIL_PROVIDER).as_deref(), jobs::SES.map(&get)) {
            (None, settings) if !sends && settings.iter().all(Option::is_none) => None,
            (Some("noop"), settings) if sends && settings.iter().all(Option::is_none) => None,
            (
                Some("amazon-ses"),
                [
                    Some(region),
                    Some(access_key_id),
                    Some(secret_access_key),
                    Some(from_email),
                    Some(configuration_set),
                    Some(source_arn),
                ],
            ) if sends => {
                let settings = Settings {
                    region: &region,
                    access_key_id: &access_key_id,
                    secret_access_key: &secret_access_key,
                    from_email: &from_email,
                    configuration_set: &configuration_set,
                    source_arn: &source_arn,
                };
                Some(Ses::new(settings, None)?)
            }
            _ => return None,
        };
        let deletes = jobs.iter().any(|j| j.job.name() == jobs::DELETING);
        let evidence = match (
            jobs::EVIDENCE_BINDING.map(&get),
            jobs::EVIDENCE_BUCKET.map(&get),
            get(jobs::EVIDENCE_ENDPOINT),
        ) {
            (binding, bucket, None)
                if !deletes && binding.iter().chain(&bucket).all(Option::is_none) =>
            {
                None
            }
            (
                [
                    Some(declared),
                    Some(environment),
                    Some(instance),
                    Some(implementation),
                ],
                [
                    Some(bucket),
                    Some(region),
                    Some(access_key_id),
                    Some(secret_access_key),
                    Some(path_style),
                ],
                endpoint,
            ) if deletes => {
                let scope = Scope {
                    environment: &environment,
                    instance: Some(&instance),
                    implementation: Some(&implementation),
                };
                let settings = BucketSettings {
                    bucket: &bucket,
                    region: &region,
                    endpoint: endpoint.as_deref(),
                    access_key_id: &access_key_id,
                    secret_access_key: &secret_access_key,
                    path_style: match path_style.as_str() {
                        "on" => true,
                        "off" => false,
                        _ => return None,
                    },
                };
                let binding = Binding::parse(Some(&declared), scope).ok()?;
                Some((binding, Bucket::new(settings)?))
            }
            _ => return None,
        };
        let idle_socket = get("DISCOVERY_IDLE_SOCKET");
        let schedule_socket = get("DISCOVERY_SCHEDULE_SOCKET");
        // Every further socket is a private endpoint of its own.
        let sockets: Vec<&str> = search
            .iter()
            .map(|s| s.socket.as_str())
            .chain(picker.iter().map(|p| p.socket.as_str()))
            .chain(shared.iter().map(|s| s.socket.as_str()))
            .chain(multi.iter().map(|m| m.socket.as_str()))
            .chain(jobs.iter().map(|j| j.socket.as_str()))
            .chain(idle_socket.as_deref())
            .chain(schedule_socket.as_deref())
            .collect();
        for (i, path) in sockets.iter().enumerate() {
            if !socket_path(path) || *path == socket || sockets[..i].contains(path) {
                return None;
            }
        }
        // The selected services' contexts are bound, each once; a binding no
        // selected service reads is refused, and so is a partial one.
        let selected: Vec<&str> = picker
            .iter()
            .map(|_| "collections")
            .chain(
                shared
                    .iter()
                    .flat_map(|s| [s.group.replay.source, s.group.replay.target])
                    .chain(shared.iter().flat_map(|s| s.group.further())),
            )
            .chain(
                multi
                    .iter()
                    .flat_map(|m| m.group.members)
                    .flat_map(|member| [member.replay.source, member.replay.target])
                    .chain(multi.iter().flat_map(|m| m.group.reads.iter().copied())),
            )
            .chain(jobs.iter().flat_map(|j| j.job.contexts()))
            .collect();
        let mut contexts = Vec::new();
        for context in optional_contexts()? {
            let name = context.to_ascii_uppercase().replace('-', "_");
            if selected.contains(&context) {
                contexts.push((context, target(&name)?));
            } else if ["URL", "ROLE", "DATABASE", "SCHEMA"]
                .iter()
                .any(|key| get(&format!("DISCOVERY_CATEGORY_{name}_{key}")).is_some())
            {
                return None;
            }
        }
        let all = targets.iter().chain(contexts.iter().map(|(_, t)| t));
        for (i, a) in all.clone().enumerate() {
            if all
                .clone()
                .take(i)
                .any(|b| a.role == b.role || (a.database == b.database && a.schema == b.schema))
            {
                return None;
            }
        }
        // With the idle check, each context a hosted group reads or writes comes with its
        // pooled address, and no other does.
        let mut pooled = Vec::new();
        let bound = [("catalog", &targets[0]), ("discovery", &targets[1])]
            .into_iter()
            .chain(contexts.iter().map(|(name, target)| (*name, target)));
        let mut unread = Vec::new();
        // The schedule reads through the idle check's addresses, and the control plane's.
        let schedule = match (
            schedule_socket,
            get("DISCOVERY_SCHEDULE_OWNER"),
            get("DISCOVERY_SCHEDULE_APART"),
            get("DISCOVERY_SCHEDULE_DELIVERIES"),
        ) {
            (None, None, None, None) => {
                unread.push("control");
                None
            }
            (Some(socket), Some(owner), Some(apart), Some(deliveries))
                if idle_socket.is_some() && owner_name(&owner) =>
            {
                let named = |listed: &str| {
                    let names = listed.split(',').filter(|name| !name.is_empty());
                    let hosted = |name| jobs.iter().find(|j| j.job.name() == name);
                    let names = names.map(|name| Some(hosted(name)?.job.name()));
                    names.collect::<Option<Vec<_>>>()
                };
                let (apart, deliveries) = (named(&apart)?, named(&deliveries)?);
                if !deliveries.iter().all(|name| apart.contains(name)) {
                    return None;
                }
                Some(Scheduling {
                    socket,
                    owner,
                    apart,
                    deliveries,
                    control: Pooled::new(get(&pooled_variable("control"))?, &targets[2])?,
                })
            }
            _ => return None,
        };
        for (context, target) in bound {
            let read = replays(&search, &picker, &shared, &multi)
                .any(|replay| [replay.source, replay.target].contains(&context));
            if idle_socket.is_none() || !read {
                unread.push(context);
                continue;
            }
            let url = get(&pooled_variable(context))?;
            pooled.push((context, Pooled::new(url, target)?));
        }
        unread.extend(
            optional_contexts()?
                .into_iter()
                .filter(|context| !contexts.iter().any(|(name, _)| name == context)),
        );
        if unread
            .iter()
            .any(|context| get(&pooled_variable(context)).is_some())
        {
            return None;
        }
        pooled.sort_by_key(|(context, _)| *context);
        let idle = idle_socket.map(|socket| Idle { socket, pooled });
        // The parity marker selects the category fixture's database only.
        if comment.is_some()
            && (search.is_some()
                || picker.is_some()
                || !shared.is_empty()
                || !multi.is_empty()
                || !jobs.is_empty()
                || idle.is_some())
        {
            return None;
        }
        Some(Self {
            socket,
            search,
            picker,
            shared,
            multi,
            jobs,
            idle,
            schedule,
            stripe,
            prepaid_balance,
            easypost,
            voyage,
            google_shopping,
            merchant,
            ebay,
            on_request,
            listing_photos,
            catalog_providers,
            catalog_reviews,
            catalog_imports,
            ses,
            evidence,
            targets,
            contexts,
            comment,
        })
    }

    /// The database binding the host attests: names and server address, never
    /// credentials or connection parameters.
    pub fn binding(&self) -> String {
        let [catalog, discovery, control] = &self.targets;
        [
            ("catalog", catalog),
            ("discovery", discovery),
            ("control", control),
        ]
        .map(|(name, t)| format!("{name}={}.{}.{}@{}", t.database, t.schema, t.role, t.server))
        .join(" ")
    }

    /// A bound context's target: Catalog, Discovery or a selected service's.
    fn bound(&self, context: &str) -> Option<&Target> {
        let [catalog, discovery, _] = &self.targets;
        match context {
            "catalog" => Some(catalog),
            "discovery" => Some(discovery),
            _ => self
                .contexts
                .iter()
                .find(|(name, _)| *name == context)
                .map(|(_, target)| target),
        }
    }

    /// The database of each further context the selected groups and jobs open a
    /// session on, once. None: one of them is not bound.
    pub fn further(&self) -> Option<Vec<(&'static str, Endpoint<'_>)>> {
        let mut further: Vec<(&str, Endpoint<'_>)> = Vec::new();
        let groups = self.shared.iter().flat_map(|s| s.group.further());
        let multi = self
            .multi
            .iter()
            .flat_map(|m| m.group.reads.iter().copied());
        let jobs = self.jobs.iter().flat_map(|j| j.job.further.iter().copied());
        for context in groups.chain(multi).chain(jobs) {
            if !further.iter().any(|(named, _)| *named == context) {
                let target = self.bound(context)?;
                further.push((context, target.endpoint(self.comment.as_deref())));
            }
        }
        Some(further)
    }

    /// A projection's attested binding: its source, its target when that is
    /// another database, and the control plane that holds its lease.
    fn attest(&self, source: &str, target: &str) -> Option<String> {
        self.attest_all(&[source, target])
    }

    /// The attested binding of each named context once, in the order given,
    /// then the control plane.
    fn attest_all(&self, contexts: &[&str]) -> Option<String> {
        let [_, _, control] = &self.targets;
        let mut named: Vec<(&str, &Target)> = Vec::new();
        for (i, context) in contexts.iter().enumerate() {
            if !contexts[..i].contains(context) {
                named.push((context, self.bound(context)?));
            }
        }
        named.push(("control", control));
        Some(
            named
                .iter()
                .map(|(name, t)| {
                    format!("{name}={}.{}.{}@{}", t.database, t.schema, t.role, t.server)
                })
                .collect::<Vec<_>>()
                .join(" "),
        )
    }

    /// The picker's attested binding: its Collections source in place of Catalog.
    pub fn picker_binding(&self) -> Option<String> {
        self.picker.as_ref()?;
        self.attest("collections", "discovery")
    }

    /// A selected shared group's socket.
    pub fn shared_socket(&self, name: &str) -> Option<&str> {
        self.shared
            .iter()
            .find(|s| s.group.name == name)
            .map(|s| s.socket.as_str())
    }

    /// The contexts a selected group or job appends to whose appends notify the
    /// wake relay, each once.
    pub fn commit_wakes(&self) -> Vec<String> {
        let shared = self
            .shared
            .iter()
            .filter(|s| s.wakes)
            .map(|s| s.group.replay.target);
        // A multi-source group's members share its target.
        let multi = self
            .multi
            .iter()
            .filter(|m| m.wakes)
            .filter_map(|m| m.group.members.first())
            .map(|m| m.replay.target);
        let jobs = self.jobs.iter().flat_map(|j| j.wakes.iter().copied());
        let mut contexts: Vec<String> = Vec::new();
        for target in shared.chain(multi).chain(jobs) {
            if !contexts.iter().any(|c| c == target) {
                contexts.push(target.to_owned());
            }
        }
        contexts
    }

    /// A selected shared group's attested binding.
    pub fn shared_binding(&self, group: &Group) -> Option<String> {
        self.shared_socket(group.name)?;
        let mut contexts = vec![group.replay.source, group.replay.target];
        contexts.extend(group.further());
        self.attest_all(&contexts)
    }

    /// A selected shared group reads its source and writes its target under
    /// their own roles, with its own lease on the control plane.
    pub fn shared_endpoints(&self, group: &Group) -> Option<SharedEndpoints<'_>> {
        self.shared_socket(group.name)?;
        let [_, _, control] = &self.targets;
        let comment = self.comment.as_deref();
        Some(SharedEndpoints {
            source: self.bound(group.replay.source)?.endpoint(comment),
            target: self.bound(group.replay.target)?.endpoint(comment),
            control: control.endpoint(comment),
        })
    }

    /// A selected multi-source group's socket.
    pub fn multi_socket(&self, name: &str) -> Option<&str> {
        self.multi
            .iter()
            .find(|m| m.group.name == name)
            .map(|m| m.socket.as_str())
    }

    /// A selected multi-source group's attested binding: each member's source
    /// in member order, the group's target, the further contexts it reads, then
    /// the control plane, each once.
    pub fn multi_binding(&self, group: &MultiGroup) -> Option<String> {
        self.multi_socket(group.name)?;
        let mut contexts: Vec<&str> = group.members.iter().map(|m| m.replay.source).collect();
        contexts.push(group.members.first()?.replay.target);
        contexts.extend(group.reads);
        self.attest_all(&contexts)
    }

    /// A selected multi-source group reads each member's source and writes its
    /// target under their own roles, with its one lease on the control plane.
    pub fn multi_endpoints(&self, group: &MultiGroup) -> Option<Sources<'_>> {
        self.multi_socket(group.name)?;
        let [_, _, control] = &self.targets;
        let comment = self.comment.as_deref();
        Some(Sources {
            sources: group
                .members
                .iter()
                .map(|m| self.bound(m.replay.source).map(|t| t.endpoint(comment)))
                .collect::<Option<_>>()?,
            target: self
                .bound(group.members.first()?.replay.target)?
                .endpoint(comment),
            control: control.endpoint(comment),
        })
    }

    /// The idle check's attested binding: each context it reads, in name order, as the
    /// database, schema and role of its passes, and the pooler and pool it is read
    /// through.
    pub fn idle_binding(&self) -> Option<String> {
        let named = self
            .idle
            .as_ref()?
            .pooled
            .iter()
            .map(|(name, pooled)| Some(pooled.attested(name, self.bound(name)?)));
        Some(named.collect::<Option<Vec<_>>>()?.join(" "))
    }

    /// The schedule's attested binding: the idle check's, then the control plane's.
    pub fn schedule_binding(&self) -> Option<String> {
        let control = &self.schedule.as_ref()?.control;
        let [_, _, target] = &self.targets;
        Some(self.idle_binding()? + " " + &control.attested("control", target))
    }

    /// The control plane as the schedule reaches it.
    pub fn schedule_control(&self) -> Option<Address<'_>> {
        let [_, _, target] = &self.targets;
        Some(self.schedule.as_ref()?.control.address(target))
    }

    /// Every context a hosted group reads or writes, as the schedule reaches it.
    pub fn schedule_contexts(&self) -> Option<Vec<(&'static str, Address<'_>)>> {
        let pooled = self.idle.as_ref()?.pooled.iter();
        pooled
            .map(|(name, pooled)| Some((*name, pooled.address(self.bound(name)?))))
            .collect()
    }

    /// What reads each of those contexts, with the groups that write it.
    pub fn idle_readers(&self) -> Option<Vec<Reader<'_>>> {
        let mut readers = Vec::new();
        for (context, pooled) in &self.idle.as_ref()?.pooled {
            let endpoint = Endpoint {
                url: &pooled.url,
                ..self.bound(context)?.endpoint(None)
            };
            readers.push(Reader::new(context, endpoint, self.watched(context))?);
        }
        Some(readers)
    }

    /// The hosted groups that write a context, and their checkpoints.
    pub fn watched(&self, context: &str) -> Watched {
        let mut watched = Watched::default();
        for replay in replays(&self.search, &self.picker, &self.shared, &self.multi)
            .filter(|replay| replay.target == context)
        {
            if !watched.projections.contains(&replay.projection) {
                watched.projections.push(replay.projection);
            }
            watched.checkpoints.push(replay.checkpoint);
        }
        watched
    }

    /// A job's attested binding: its contexts, then the control plane.
    pub fn job_binding(&self, job: &HostedJob) -> Option<String> {
        self.attest_all(&job.contexts().collect::<Vec<_>>())
    }

    /// The context a job works on and the control plane that holds its lease and
    /// schedule, each under its own role.
    pub fn job_endpoints(&self, job: &HostedJob) -> Option<(Endpoint<'_>, Endpoint<'_>)> {
        let [_, _, control] = &self.targets;
        let comment = self.comment.as_deref();
        Some((
            self.bound(job.schedule.target)?.endpoint(comment),
            control.endpoint(comment),
        ))
    }

    pub fn endpoints(&self) -> Endpoints<'_> {
        let [catalog, discovery, control] = &self.targets;
        let comment = self.comment.as_deref();
        Endpoints {
            catalog: catalog.endpoint(comment),
            discovery: discovery.endpoint(comment),
            control: control.endpoint(comment),
        }
    }

    /// The same three bindings: the search projection reads Catalog and writes
    /// Discovery under the same roles, with its own lease on the control plane.
    pub fn search_endpoints(&self) -> SearchEndpoints<'_> {
        let Endpoints {
            catalog,
            discovery,
            control,
        } = self.endpoints();
        SearchEndpoints {
            catalog,
            discovery,
            control,
        }
    }

    /// The picker reads Collections and writes Discovery under the Discovery
    /// role, with its own lease on the control plane.
    pub fn picker_endpoints(&self) -> Option<PickerEndpoints<'_>> {
        self.picker.as_ref()?;
        let Endpoints {
            discovery, control, ..
        } = self.endpoints();
        Some(PickerEndpoints {
            collections: self.bound("collections")?.endpoint(self.comment.as_deref()),
            discovery,
            control,
        })
    }

    pub async fn verify(&self) -> Result<(), ()> {
        let further = self.contexts.iter().map(|(_, target)| target);
        self.answers(self.targets.iter().chain(further)).await
    }

    /// The control plane alone, without which a host with a schedule can do nothing.
    pub async fn verify_control(&self) -> Result<(), ()> {
        self.answers(self.targets[2..].iter()).await
    }

    /// Every other database, each of which such a host checks for itself.
    pub fn databases(&self) -> impl Iterator<Item = (&'static str, Endpoint<'_>)> {
        let [catalog, discovery, _] = &self.targets;
        [("catalog", catalog), ("discovery", discovery)]
            .into_iter()
            .chain(self.contexts.iter().map(|(name, target)| (*name, target)))
            .map(|(name, target)| (name, target.endpoint(self.comment.as_deref())))
    }

    async fn answers<'a>(
        &self,
        targets: impl Iterator<Item = &'a Target> + Clone,
    ) -> Result<(), ()> {
        for delay in [0, 200, 800] {
            sleep(Duration::from_millis(delay)).await;
            let verify = async {
                for target in targets.clone() {
                    target.endpoint(self.comment.as_deref()).verify().await?;
                }
                Ok(())
            };
            match timeout(Duration::from_secs(16), verify).await {
                Ok(Ok(())) => return Ok(()),
                Ok(Err(Error::Session)) => continue,
                _ => return Err(()),
            }
        }
        Err(())
    }
}
