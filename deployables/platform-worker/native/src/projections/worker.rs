//! What a worker without Node gives its own host: from the settings that say which groups and jobs it
//! runs, the variables `config.rs` reads. The rules are those by which the TypeScript worker starts the
//! host (`nativeHostParts` and `startDiscoveryCategoryNative`), with two differences. That worker keeps
//! a part the host cannot serve and runs it itself; this one has nobody to leave it to, so it does not
//! start. And it always serves search, the Saved List picker, the idle check and the schedule, which
//! are switches there.

use crate::{
    catalog_imports,
    config::{self, Config, identifier, owner_name, pool_name},
    jobs::{self, HostedJob, JOBS},
    shared::{self, GROUPS, Group, MULTI_GROUPS, MultiGroup},
};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::rollout::{ENVIRONMENT, Rollout, Work};
use chase_sets_catalog_provider_scope_refresh_runner::postgres as provider_scopes;
use chase_sets_channels_ebay::Keyring;
use chase_sets_discovery_voyage::{self as voyage, Voyage};
use chase_sets_easypost::{EasyPost, Mode};
use chase_sets_object_storage::{Bucket, Settings as BucketSettings};
use chase_sets_ses_email::{Ses, Settings as SesSettings};
use chase_sets_stripe::Stripe;
use chase_sets_support_evidence_cleanup_runner::{Binding, Scope};
use chase_sets_worker_settings::{
    Deployment, Email, MobileMessaging, Named, PostageMode, Profile, Settings, Store,
};
use std::{collections::BTreeMap, time::Duration};
use url::Url;

/// Variables of the host, by name.
type Given = BTreeMap<String, String>;

/// The program that makes a picture's sizes and the libvips it does so with, where the image has them.
const PICTURE_MAKER: &str = "/usr/local/bin/chase-sets-catalog-picture-maker";
const PICTURE_LIBRARY: &str = "/app/lib/libvips-cpp.so";
/// Where the chart mounts a preview release's own Postgres CA into its worker.
const PREVIEW_POSTGRES_CA: &str = "/var/run/secrets/chase-sets/preview-postgres/ca.crt";
/// The port of a deployed database's transaction pools.
const POOLER: u16 = 25_061;

/// Names the deployment. Some parts read it, and what a connection trusts depends on it.
const DEPLOYED: &str = "DEPLOYMENT_ENVIRONMENT";
/// How many lanes of imports the worker has.
const IMPORT_LANES: &str = "SOURCE_OBSERVATION_INTEGRATION_JOB_LANE_COUNT";
/// How many lanes promote sets, and how many records they all may have claimed at a time: of every
/// job together and of one.
const PROMOTION_LANES: &str = "SOURCE_OBSERVATION_BULK_JOB_LANE_COUNT";
const PROMOTION_CLAIMS: [&str; 2] = [
    "SOURCE_OBSERVATION_BULK_JOB_WORKFLOW_MAX_ACTIVE_CLAIMS",
    "SOURCE_OBSERVATION_BULK_JOB_MAX_ACTIVE_CLAIMS_PER_JOB",
];

const GROUPS_LISTED: &str = "WORKER_NATIVE_PROJECTION_GROUPS";
const JOBS_LISTED: &str = "WORKER_NATIVE_JOBS";

pub struct Worker<'a> {
    pub settings: &'a Settings,
    /// Its own variables, for what a part reads by the variable's own name.
    pub env: &'a dyn Fn(&str) -> Option<String>,
    /// Its lease owner id.
    pub owner: &'a str,
    /// The directory of the host's sockets.
    pub sockets: &'a str,
    /// Whether the image has a file.
    pub has_file: &'a dyn Fn(&str) -> bool,
}

/// What the host is started with.
pub struct Start {
    pub given: Given,
    /// The listed jobs that run in no worker with these settings, as in the TypeScript one: for a switch
    /// that is off, an interval that is none, or an account there is no need for.
    pub left_out: Vec<&'static str>,
}

/// A part the worker was told to run and cannot, and why in a word.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Refused {
    pub part: String,
    pub reason: &'static str,
}

fn refused(part: &str, reason: &'static str) -> Refused {
    let part = part.to_owned();
    Refused { part, reason }
}

#[derive(Clone, Copy)]
enum Part {
    Group(&'static Group),
    Multi(&'static MultiGroup),
    Job(&'static HostedJob, i32),
}

impl Part {
    fn name(self) -> &'static str {
        match self {
            Self::Group(group) => group.name,
            Self::Multi(group) => group.name,
            Self::Job(job, _) => job.name(),
        }
    }

    /// The contexts a group follows and writes. A job is asked for on its own.
    fn follows(self) -> Vec<&'static str> {
        match self {
            Self::Group(group) => vec![group.replay.source, group.replay.target],
            Self::Multi(group) => {
                let members = group.members.iter().map(|member| member.replay);
                members
                    .flat_map(|replay| [replay.source, replay.target])
                    .collect()
            }
            Self::Job(..) => Vec::new(),
        }
    }

    fn contexts(self) -> Vec<&'static str> {
        let mut contexts = self.follows();
        match self {
            Self::Group(group) => contexts.extend(group.further()),
            Self::Multi(group) => contexts.extend(group.reads),
            Self::Job(job, _) => contexts.extend(job.contexts()),
        }
        contexts
    }
}

/// Something a part does not run without.
struct Need {
    reason: &'static str,
    of: fn(&str) -> bool,
    /// None is a worker that does not have it, or has it in a form the host refuses.
    given: fn(&Worker<'_>) -> Option<Given>,
}

/// The groups whose runner makes orders and knows no tax on them.
const UNTAXED: [&str; 2] = ["offer-accept", "offer-batch-end"];

/// The first of them that a part lacks is why it is refused.
const NEEDS: [Need; 14] = [
    Need {
        reason: "untaxed-orders",
        of: |name| UNTAXED.contains(&name),
        given: |worker| {
            let settings = worker.settings;
            let is_taxed = settings.deployment == Deployment::Production
                && settings.quotes_taxes_with_a_provider;
            (!is_taxed).then(Given::new)
        },
    },
    Need {
        reason: "stripe",
        of: |name| shared::PAID.contains(&name) || jobs::PAID.contains(&name),
        given: stripe,
    },
    Need {
        reason: "easypost",
        of: |name| jobs::POSTAL.contains(&name),
        given: easypost,
    },
    Need {
        reason: "voyage",
        of: |name| name == jobs::EMBEDDING,
        given: voyage,
    },
    Need {
        reason: "google-shopping",
        of: |name| jobs::QUEUING.contains(&name),
        given: google_shopping,
    },
    Need {
        reason: "google-merchant",
        of: |name| jobs::MERCHANDISING.contains(&name),
        given: google_merchant,
    },
    Need {
        reason: "email",
        of: jobs::sends,
        given: email,
    },
    Need {
        reason: "catalog-providers",
        of: |name| name == jobs::LISTING,
        given: catalog_providers,
    },
    Need {
        reason: "catalog-pictures",
        of: jobs::promotes,
        given: |worker| {
            // The host counts no picture it asks for against a window.
            let has_windows = worker.settings.asks_catalog_providers_in_windows;
            let store = &worker.settings.catalog_assets.0;
            (!has_windows)
                .then(|| pictures(worker, store, jobs::PICTURES, jobs::PICTURES_ENDPOINT))?
        },
    },
    Need {
        reason: "catalog-promotions",
        of: jobs::promotes,
        given: catalog_promotions,
    },
    Need {
        reason: "catalog-imports",
        of: |name| name == jobs::IMPORTING,
        given: catalog_imports,
    },
    Need {
        reason: "evidence",
        of: |name| name == jobs::DELETING,
        given: evidence,
    },
    Need {
        reason: "ebay",
        of: |name| jobs::SELLING.contains(&name),
        given: ebay,
    },
    Need {
        reason: "listing-pictures",
        of: |name| name == jobs::PHOTOGRAPHING,
        given: |worker| {
            let brings = worker.settings.ebay_listings.photos;
            let store = &worker.settings.listing_photos;
            let mut given = match brings {
                true => pictures(worker, store, jobs::PHOTOS, jobs::PHOTOS_ENDPOINT)?,
                false => Given::new(),
            };
            given.insert(jobs::BRINGS_PHOTOS.to_owned(), on_or_off(brings));
            config::listing_photos(true, |name| given.get(name).cloned())?;
            Some(given)
        },
    },
];

impl Worker<'_> {
    /// The host's variables, or every part that cannot run.
    pub fn start(&self) -> Result<Start, Vec<Refused>> {
        if self.settings.profile == Profile::Landing {
            return Err(vec![refused("host", "profile")]);
        }
        let mut missing = Vec::new();
        let mut left_out = Vec::new();
        let listed = self.listed(&mut missing, &mut left_out);
        let mut given = self.own();
        let needs = NEEDS.each_ref().map(|need| {
            let is_needed = listed.iter().any(|part| (need.of)(part.name()));
            is_needed.then(|| (need.given)(self))
        });
        let mut served = Vec::new();
        for part in listed {
            let mut of = NEEDS.iter().zip(&needs);
            let lacks = of.find(|(need, given)| (need.of)(part.name()) && **given == Some(None));
            match lacks {
                Some((need, _)) => missing.push(refused(part.name(), need.reason)),
                None => served.push(part),
            }
        }
        given.extend(needs.into_iter().flatten().flatten().flatten());

        let local = match self.development_ca() {
            Ok(ca) => ca,
            Err(refused) => {
                missing.push(refused);
                None
            }
        };
        // No worker starts with keys that it cannot read, whether a job here needs them or not.
        let keyring = self.settings.channel_keyring.as_ref();
        if keyring.is_some_and(|keyring| Keyring::read(Some(keyring)).is_err()) {
            missing.push(refused("host", "keyring"));
        }
        let mut bound = Bound::default();
        let direct = |context: &str| self.direct(context);
        if !bound.take(&["catalog", "discovery", "control"], direct) {
            // Nothing can be said of the rest: each part would need one of these.
            missing.push(refused("host", "binding"));
        } else {
            if !bound.take(&["collections"], direct) {
                missing.push(refused("picker", "binding"));
            }
            served.retain(|part| {
                let is_bound = bound.take(&part.contexts(), direct);
                if !is_bound {
                    missing.push(refused(part.name(), "binding"));
                }
                is_bound
            });
        }

        let is_local = local.is_some();
        let pools = self.pools(&served, &bound, is_local);
        if pools.is_none() {
            missing.push(refused("native-idle-check", "binding"));
            // They read how far those who show a set's cards are at the same addresses.
            let waiting = served.iter().map(|part| part.name());
            let waiting = waiting.filter(|name| jobs::PROMOTIONS.contains(name));
            missing.extend(waiting.map(|name| refused(name, "idle-check")));
        }
        let control = self.pool("control", &bound, is_local);
        if pools.is_none() || control.is_none() || !owner_name(self.owner) {
            missing.push(refused("native-schedule", "binding"));
        }
        if !missing.is_empty() {
            missing.sort();
            missing.dedup();
            return Err(missing);
        }

        let addresses = pools.into_iter().flatten();
        for (context, url) in addresses.chain(control.map(|url| ("control", url))) {
            given.insert(config::pooled_variable(context), url);
        }
        given.extend(bound.given());
        for (i, part) in served.iter().enumerate() {
            given.extend(self.part(*part, i));
        }
        let jobs = |of: fn(&str) -> bool| {
            let names = served.iter().filter_map(|part| match part {
                Part::Job(job, _) => of(job.name()).then(|| job.name()),
                _ => None,
            });
            names.collect::<Vec<_>>().join(",")
        };
        given.insert("DISCOVERY_SCHEDULE_APART".into(), jobs(is_apart));
        given.insert("DISCOVERY_SCHEDULE_DELIVERIES".into(), jobs(delivers));
        if let Some(ca) = local {
            let deployment = self.settings.deployment.name();
            given.insert(DEPLOYED.into(), deployment.into());
            given.insert("CHASE_SETS_DEV_POSTGRES_CA".into(), ca);
        }
        // Whatever is left that the host does not take has no name of its own.
        if Config::load(|name| given.get(name).cloned()).is_none() {
            return Err(vec![refused("host", "configuration")]);
        }
        Ok(Start { given, left_out })
    }

    /// The groups and jobs the settings name, without the jobs no worker runs with these settings.
    fn listed(&self, missing: &mut Vec<Refused>, left_out: &mut Vec<&'static str>) -> Vec<Part> {
        let mut listed = Vec::new();
        for name in &self.settings.groups {
            let group = GROUPS.iter().find(|group| group.name == name);
            let multi = MULTI_GROUPS.iter().find(|group| group.name == name);
            let part = group.map(Part::Group).or(multi.map(Part::Multi));
            match part {
                Some(part) => listed.push(part),
                None => missing.push(refused(GROUPS_LISTED, "unknown")),
            }
        }
        for name in &self.settings.jobs {
            let Some(job) = JOBS.iter().find(|job| job.name() == name) else {
                missing.push(refused(JOBS_LISTED, "unknown"));
                continue;
            };
            let interval = interval(job.name(), self.settings);
            match interval {
                Some(interval) if self.runs(job.name()) => match whole(interval.floor().max(1.0)) {
                    Some(interval) => listed.push(Part::Job(job, interval)),
                    None => missing.push(refused(name, "interval")),
                },
                _ => left_out.push(job.name()),
            }
        }
        listed
    }

    /// Whether the TypeScript worker runs the job that this native one stands for.
    pub fn composes(&self, name: &str) -> bool {
        interval(name, self.settings).is_some() && self.runs(name)
    }

    /// Whether any worker with these settings runs this job.
    fn runs(&self, name: &str) -> bool {
        let settings = self.settings;
        let sells = settings.ebay.is_some();
        match name {
            jobs::EMBEDDING => settings.voyage.embeds(),
            name if jobs::QUEUING.contains(&name) => settings.google_merchant.is_on,
            "catalog.display-identity-recompute" => settings.recomputes_display_identities,
            "channels.ebay-card-origins"
            | "channels.ebay-credential-refresh"
            | "job:channels.ebay-listing-labels.lane-1"
            | "job:channels.ebay-listing-stock.lane-1"
            | jobs::PHOTOGRAPHING => sells,
            "channels.ebay-listing-comparison" => sells && settings.ebay_listings.comparison,
            jobs::DELETING => self.may_delete_evidence(),
            jobs::SINCE => settings.lost_dispute_cancellation_from.is_some(),
            jobs::PROMOTING_TOO => self.lanes(PROMOTION_LANES) >= 2.0,
            _ => true,
        }
    }

    /// How many lanes, or claims of theirs, the variable of this name asks for.
    pub fn lanes(&self, variable: &str) -> f64 {
        let mut lanes = self.settings.lanes.iter();
        let count = lanes.find(|(name, _)| *name == variable);
        count.map_or(1.0, |(_, count)| *count)
    }

    fn may_delete_evidence(&self) -> bool {
        // Files in a folder are for development.
        let has_place = match &self.settings.listing_photos {
            Store::Bucket { .. } => true,
            Store::Folder { .. } => is_development(self.settings.deployment),
        };
        has_place && self.evidence_binding().is_some()
    }

    fn evidence_binding(&self) -> Option<Binding> {
        let evidence = &self.settings.evidence;
        let scope = Scope {
            environment: self.settings.deployment.name(),
            instance: evidence.instance.as_deref(),
            implementation: evidence.implementation.as_deref(),
        };
        Binding::parse(evidence.binding.as_deref(), scope).ok()
    }

    /// What the host has whatever it serves. How it trusts a database's certificate, and which site the
    /// waitlist's emails link to, also depend on variables that it reads from its own process
    /// (`TRUST_ENVIRONMENT` and `CHASE_SETS_PUBLIC_ORIGIN` in the TypeScript worker), so this is enough
    /// only for a host in the worker's process, not for a child of it.
    fn own(&self) -> Given {
        let socket = |name: &str| format!("{}/{name}.sock", self.sockets);
        let aliases = self.settings.decisions.searches_aliases;
        let given = variables([
            ("DISCOVERY_CATEGORY_SOCKET", socket("host")),
            ("DISCOVERY_SEARCH_SOCKET", socket("search")),
            ("DISCOVERY_SEARCH_ALIASES", on_or_off(aliases)),
            ("DISCOVERY_PICKER_SOCKET", socket("picker")),
            ("DISCOVERY_IDLE_SOCKET", socket("idle")),
            ("DISCOVERY_SCHEDULE_SOCKET", socket("schedule")),
            ("DISCOVERY_SCHEDULE_OWNER", self.owner.to_owned()),
        ]);
        let deployed = (self.env)(DEPLOYED);
        and(given, DEPLOYED, deployed.as_deref())
    }

    /// The variables of one part, the `i`th.
    fn part(&self, part: Part, i: usize) -> Given {
        let socket = format!("{}/part-{i}.sock", self.sockets);
        let settings = self.settings;
        let wakes = |context: &&str| settings.decisions.announced.contains(context);
        let group = |name: &str, target: &str, appends: bool, is_indexed: bool| {
            let mut given = Given::from([(shared::socket_variable(name), socket.clone())]);
            if appends {
                given.insert(shared::wakes_variable(name), on_or_off(wakes(&target)));
            }
            if is_indexed {
                let indexed = on_or_off(settings.decisions.is_indexed);
                given.insert(shared::indexing_variable(name), indexed);
            }
            if name == jobs::FUNDING_GROUP {
                given.extend(self.prepaid_balance());
            }
            given
        };
        match part {
            Part::Group(one) => group(one.name, one.replay.target, one.appends(), one.indexing),
            Part::Multi(many) => {
                let target = many.members.first().map_or("", |one| one.replay.target);
                group(many.name, target, many.appends(), many.indexing)
            }
            Part::Job(job, interval) => {
                let name = job.name();
                let named = job.contexts().filter(wakes).collect::<Vec<_>>();
                let named = match named.as_slice() {
                    [] => "off".to_owned(),
                    named => named.join(","),
                };
                let mut given = Given::from([
                    (jobs::variable(name, "SOCKET"), socket),
                    (jobs::variable(name, "INTERVAL_MS"), interval.to_string()),
                    (jobs::variable(name, "WAKES"), named),
                ]);
                if name == jobs::ADDRESSED {
                    let recipients = settings.attention_recipients.join(",");
                    given.insert(jobs::variable(name, "RECIPIENTS"), recipients);
                }
                if let Some(from) = &settings.lost_dispute_cancellation_from
                    && name == jobs::SINCE
                {
                    given.insert(jobs::variable(name, "FROM"), from.clone());
                }
                if jobs::FUNDED.contains(&name) {
                    given.extend(self.prepaid_balance());
                }
                for (asked, may) in jobs::ON_REQUEST
                    .iter()
                    .zip([settings.ebay_listings.labels, settings.ebay_listings.stock])
                {
                    if asked.job == name {
                        given.insert(asked.variable.to_owned(), on_or_off(may));
                    }
                }
                given
            }
        }
    }

    fn prepaid_balance(&self) -> Given {
        let keeps = self.settings.decisions.keeps_added_funds;
        variables([(jobs::PREPAID_BALANCE, on_or_off(keeps))])
    }

    /// The CA of a development stack's Postgres, which only such a stack may name.
    fn development_ca(&self) -> Result<Option<String>, Refused> {
        let ca = (self.env)("CHASE_SETS_DEV_POSTGRES_CA");
        let ca = ca.map(|ca| ca.trim().to_owned());
        match ca.filter(|ca| !ca.is_empty()) {
            Some(ca) if is_development(self.settings.deployment) && ca.starts_with('/') => {
                Ok(Some(ca))
            }
            Some(_) => Err(refused("host", "development-ca")),
            None => Ok(None),
        }
    }

    /// The binding of a context past its pooler.
    fn direct(&self, context: &str) -> Option<Bind> {
        let databases = &self.settings.databases;
        let url = match context {
            "control" => databases.direct_control.as_deref(),
            context => address(&databases.direct, context),
        };
        Bind::new(self.reached(url?))
    }

    /// The addresses at which the idle check and the schedule read what the groups follow.
    fn pools(
        &self,
        served: &[Part],
        bound: &Bound,
        is_local: bool,
    ) -> Option<BTreeMap<&'static str, String>> {
        // The picker is refused by itself where its lists have no address.
        let picker = &chase_sets_discovery_saved_list_picker_runner::REPLAY;
        let has_picker = bound.0.contains_key(picker.source);
        let search = [
            &chase_sets_discovery_category_runner::REPLAY,
            &chase_sets_discovery_search_runner::REPLAY,
        ];
        let search = search
            .into_iter()
            .chain(has_picker.then_some(picker))
            .flat_map(|replay| [replay.source, replay.target]);
        let followed = search.chain(served.iter().flat_map(|part| part.follows()));
        followed
            .map(|context| Some((context, self.pool(context, bound, is_local)?)))
            .collect()
    }

    /// A context's address at its pooler, for the role of its binding. A development stack has no pooler.
    fn pool(&self, context: &str, bound: &Bound, is_local: bool) -> Option<String> {
        let bind = bound.0.get(context)?;
        if is_local {
            return Some(bind.url.clone());
        }
        let databases = &self.settings.databases;
        let url = match context {
            "control" => Some(databases.control.as_str()),
            context => address(&databases.contexts, context),
        };
        let url = self.reached(url?);
        let parsed = postgres(&url)?;
        let deployment = self.settings.deployment;
        let is_deployed = matches!(deployment, Deployment::Staging | Deployment::Production);
        let is_pool = pool_name(parsed.path().strip_prefix('/')?)
            && parsed.username() == bind.role
            && (!is_deployed || parsed.port() == Some(POOLER));
        is_pool.then_some(url)
    }

    /// An address as the host reaches it. A preview release's own Postgres is given in plaintext, while
    /// the host connects only verified: it gets the same one over TLS, against the CA of the release.
    fn reached(&self, url: &str) -> String {
        let host = (self.env)("CHASE_SETS_PREVIEW_POSTGRES_HOST").filter(|host| !host.is_empty());
        let is_preview = self.settings.deployment == Deployment::Preview;
        match (host, Url::parse(url)) {
            (Some(host), Ok(mut parsed))
                if is_preview
                    && parsed.host_str() == Some(&host)
                    && parsed.query() == Some("sslmode=disable") =>
            {
                parsed
                    .query_pairs_mut()
                    .clear()
                    .append_pair("sslmode", "verify-full")
                    .append_pair("sslrootcert", PREVIEW_POSTGRES_CA)
                    .append_pair("uselibpqcompat", "true");
                parsed.into()
            }
            _ => url.to_owned(),
        }
    }
}

/// How often a job runs, in milliseconds. None is a job that is switched off.
fn interval(name: &str, settings: &Settings) -> Option<f64> {
    let set = &settings.intervals;
    match name {
        "marketplace.seller-availability-restore-sweep" => set.seller_return,
        "marketplace.seller-away-window-start-sweep" => set.seller_away,
        "marketplace.review-window-sweep" => set.review_window,
        "marketplace.review-opportunity-reminder-sweep" => set.review_reminder,
        "settlement.spend-hold-sweep" => set.spend_hold,
        "settlement.seller-funds-release" => set.seller_funds,
        "settlement.account-linkage-closer" => set.account_linkage,
        "settlement.liability-reconciliation" => set.liability_reconciliation,
        "settlement.payout-reconciliation" => set.payout_reconciliation,
        "ordering.payment-deadline-sweep" => set.payment_deadline,
        jobs::SINCE => Some(300_000.0),
        "payments.refund-decisions"
        | "payments.reconciliation"
        | "payments.wallet-funding-reconciliation" => set.payment_reconciliation,
        "pricing.market-rollups-closer"
        | "pricing.repricing-drift-sweep"
        | "pricing.repricing-activity-digest"
        | "pricing.forecast-grading"
        | "pricing.market-estimates-closer"
        | "pricing.demand-curve-closer" => set.market_rollups,
        "customer-feedback.attention-digest" => set.feedback_digest,
        "platform-operations.support-request-deadline-sweep" => set.support_deadline,
        "platform-operations.gmv-reconciliation" => set.gmv_reconciliation,
        "support-evidence-operation-cleanup" => set.support_evidence,
        "channels.connector-liveness-sweep" => set.connector_liveness,
        "discovery.search-embedding-enrichment" => set.search_embeddings,
        "discovery.google-shopping-maintenance" => set.shopping_maintenance,
        "discovery.google-shopping-diagnostics" => set.shopping_diagnostics,
        "catalog.provider-scope-refresh" => set.provider_scopes,
        "work-signals.cleanup" => Some(settings.wakes.cleanup),
        "fulfillment.support-return-labels" | "channels.ebay-seller-setup-reconciliation" => {
            Some(5_000.0)
        }
        "fulfillment.return-shipment-deadline-sweep"
        | "fulfillment.return-label-purchase-reconciliation"
        | "fulfillment.postage-label-void-reconciliation"
        | "fulfillment.channel-label-purchase-reconciliation"
        | "fulfillment.postage-operation-reconciliation"
        | "fulfillment.carrier-event-retry" => Some(300_000.0),
        "channels.ebay-credential-refresh" => Some(450_000.0),
        "channels.ebay-card-origins" => Some(30_000.0),
        "channels.ebay-account-deletion-receipt-expiry" => Some(1_800_000.0),
        "channels.ebay-account-deletion-consumer"
        | "retention-sweeps"
        | "durable-jobs.retention" => Some(3_600_000.0),
        "marketplace.review-opportunity-publication"
        | "marketplace.managed-offer-work"
        | "marketplace.unlisted-stock-work"
        | "inventory.channel-sku-rematch"
        | "auth.agent-grant-revocation-recovery"
        | "auth.agent-webhook-dispatcher" => Some(1_000.0),
        name if name.starts_with("job:") || jobs::sends(name) => Some(1_000.0),
        _ => Some(60_000.0),
    }
}

/// Whether a pass of this job may take from seconds to a minute, since it is long or waits on a server
/// outside our databases. It takes the worker's other admission, so it holds back no projection.
fn is_apart(name: &str) -> bool {
    name.starts_with("job:")
        || jobs::sends(name)
        || jobs::POSTAL.contains(&name)
        || name.ends_with(jobs::ALONE)
        || [
            "marketplace.unlisted-stock-work",
            "settlement.payout-reconciliation",
            "ordering.payment-deadline-sweep",
            jobs::SINCE,
            "ordering.refunded-order-cancellation",
            "ordering.interrupted-order-release",
            "payments.refund-decisions",
            "payments.reconciliation",
            "payments.wallet-funding-reconciliation",
            "pricing.market-rollups-closer",
            "pricing.repricing-drift-sweep",
            "pricing.repricing-activity-digest",
            "pricing.forecast-grading",
            "pricing.market-estimates-closer",
            "pricing.demand-curve-closer",
            "support-evidence-operation-cleanup",
            "fulfillment.carrier-event-retry",
            "discovery.search-embedding-enrichment",
            "channels-tcgplayer-orders",
            "channels-live-export-snapshots",
            "channels-drift-reconciliation",
            "channels.ebay-credential-refresh",
            "channels.ebay-seller-setup-reconciliation",
            "channels.ebay-account-deletion-consumer",
            "channels-ebay-orders",
            "channels.ebay-listing-comparison",
            "channels.ebay-card-origins",
            "inventory.channel-sku-rematch",
            "inventory.checkout-hold-expiry",
            "catalog.provider-scope-refresh",
            "catalog.product-measure-sweep",
            "catalog.display-identity-recompute",
            "auth.agent-webhook-dispatcher",
            "auth.session-closure-recovery",
        ]
        .contains(&name)
}

/// Whether a pass of this job, which runs apart, delivers what somebody waits for: mail, or an agent's
/// order update.
fn delivers(name: &str) -> bool {
    jobs::sends(name) || name == "auth.agent-webhook-dispatcher"
}

/// A binding of the host: an address and what it says of the role and the database.
struct Bind {
    url: String,
    role: String,
    database: String,
}

impl Bind {
    fn new(url: String) -> Option<Self> {
        let parsed = postgres(&url)?;
        let role = parsed.username().to_owned();
        let database = parsed.path().strip_prefix('/')?.to_owned();
        let is_named = identifier(&role) && identifier(&database);
        is_named.then_some(Self {
            url,
            role,
            database,
        })
    }
}

/// The host's bindings by context. No two may share a role or a database.
#[derive(Default)]
struct Bound(BTreeMap<&'static str, Bind>);

impl Bound {
    /// Takes the bindings of these contexts, or none of them.
    fn take(&mut self, contexts: &[&'static str], bind: impl Fn(&str) -> Option<Bind>) -> bool {
        let mut new: BTreeMap<&'static str, Bind> = BTreeMap::new();
        for context in contexts {
            if self.0.contains_key(context) || new.contains_key(context) {
                continue;
            }
            let Some(one) = bind(context) else {
                return false;
            };
            let mut others = self.0.values().chain(new.values());
            if others.any(|other| other.role == one.role || other.database == one.database) {
                return false;
            }
            new.insert(context, one);
        }
        self.0.append(&mut new);
        true
    }

    fn given(self) -> Given {
        let bindings = self.0.into_iter().flat_map(|(context, bind)| {
            let context = context.to_ascii_uppercase().replace('-', "_");
            [
                ("URL", bind.url),
                ("ROLE", bind.role),
                ("DATABASE", bind.database),
                ("SCHEMA", "public".to_owned()),
            ]
            .map(|(name, value)| (format!("DISCOVERY_CATEGORY_{context}_{name}"), value))
        });
        bindings.collect()
    }
}

/// An address of a Postgres database with a password, none of which parsing would drop.
fn postgres(url: &str) -> Option<Url> {
    let is_plain = url.bytes().all(|byte| byte.is_ascii_graphic());
    let parsed = Url::parse(url).ok().filter(|_| is_plain)?;
    let is_postgres = matches!(parsed.scheme(), "postgres" | "postgresql");
    let has_password = parsed
        .password()
        .is_some_and(|password| !password.is_empty());
    (is_postgres && has_password && parsed.host_str().is_some()).then_some(parsed)
}

fn address<'a>(named: &'a [Named], context: &str) -> Option<&'a str> {
    let named = named.iter().find(|named| named.context == context)?;
    Some(&named.url)
}

fn is_development(deployment: Deployment) -> bool {
    matches!(
        deployment,
        Deployment::Dev | Deployment::Local | Deployment::Test
    )
}

fn on_or_off(is_on: bool) -> String {
    if is_on { "on" } else { "off" }.to_owned()
}

/// A whole number the host takes: at least one, and no more than a Postgres integer holds.
fn whole(number: f64) -> Option<i32> {
    let is_whole = number.fract() == 0.0 && (1.0..=f64::from(i32::MAX)).contains(&number);
    is_whole.then_some(number as i32)
}

fn variables<const N: usize>(values: [(&str, String); N]) -> Given {
    values.map(|(name, value)| (name.to_owned(), value)).into()
}

/// Those of them that are there.
fn and(mut given: Given, name: &str, value: Option<&str>) -> Given {
    if let Some(value) = value {
        given.insert(name.to_owned(), value.to_owned());
    }
    given
}

/// The account money moves on. While payments or payouts are a stand-in, there is none.
fn stripe(worker: &Worker<'_>) -> Option<Given> {
    let accounts = &worker.settings.stripe;
    accounts.payments.as_ref()?;
    let account = accounts.payouts.as_ref()?;
    let base = account.api_base.as_deref();
    Stripe::new(&account.secret_key, base)?;
    let given = variables([(jobs::STRIPE_KEY, account.secret_key.clone())]);
    Some(and(given, jobs::STRIPE_BASE, base))
}

fn easypost(worker: &Worker<'_>) -> Option<Given> {
    let postage = &worker.settings.postage;
    let key = postage.api_key.clone()?;
    let base = postage.api_base.as_deref();
    let mode = match postage.mode {
        PostageMode::Test => "test",
        PostageMode::Production => "production",
    };
    EasyPost::new(&key, base, Mode::named(mode)?)?;
    let given = variables([
        (jobs::EASYPOST_KEY, key),
        (jobs::EASYPOST_MODE, mode.to_owned()),
    ]);
    Some(and(given, jobs::EASYPOST_BASE, base))
}

fn voyage(worker: &Worker<'_>) -> Option<Given> {
    let account = &worker.settings.voyage;
    let key = account.api_key.clone()?;
    let numbers = [
        account.batch,
        account.timeout,
        account.attempts,
        account.backoff,
        account.backoff_at_most,
    ];
    let mut whole = numbers.map(whole).into_iter();
    let mut next = || u32::try_from(whole.next()??).ok();
    let [batch, timeout, attempts, backoff, longest_backoff] =
        [next()?, next()?, next()?, next()?, next()?];
    let millis = |number: u32| Duration::from_millis(number.into());
    let settings = voyage::Settings {
        model: account.model.clone(),
        batch: batch.try_into().ok()?,
        timeout: millis(timeout),
        attempts,
        backoff: millis(backoff),
        longest_backoff: millis(longest_backoff),
    };
    Voyage::new(&key, None, settings)?;
    let numbers = [batch, timeout, attempts, backoff, longest_backoff].map(|n| n.to_string());
    let values = [key, account.model.clone()].into_iter().chain(numbers);
    Some(
        jobs::VOYAGE
            .map(str::to_owned)
            .into_iter()
            .zip(values)
            .collect(),
    )
}

fn google_shopping(worker: &Worker<'_>) -> Option<Given> {
    let merchant = &worker.settings.google_merchant;
    let shopping = worker.settings.google_shopping;
    let mode = if merchant.is_dry { "dry-run" } else { "live" };
    let values = [
        mode.to_owned(),
        shopping.maintenance_batch.to_string(),
        shopping.refresh_days.to_string(),
        shopping.diagnostics_batch.to_string(),
    ];
    let names = jobs::GOOGLE_SHOPPING.map(str::to_owned);
    merchant
        .is_on
        .then(|| names.into_iter().zip(values).collect())
}

/// The lanes run while the sync is off too, and then ask nothing.
fn google_merchant(worker: &Worker<'_>) -> Option<Given> {
    let merchant = &worker.settings.google_merchant;
    let given = if merchant.is_on {
        let reach = if merchant.is_dry { "dry-run" } else { "live" };
        let secret_name = merchant.credential_name.clone()?;
        let credential = (worker.env)(&secret_name).filter(|_| !merchant.is_dry);
        let values = [
            merchant.account.clone()?,
            merchant.source.clone()?,
            merchant.country.clone(),
            merchant.language.clone(),
            merchant.label.clone(),
            secret_name,
        ];
        let names = jobs::MERCHANT.map(str::to_owned);
        let mut given: Given = names.into_iter().zip(values).collect();
        given.insert(jobs::MERCHANT_REACH.to_owned(), reach.to_owned());
        let given = and(given, jobs::MERCHANT_APPROVAL, merchant.approval.as_deref());
        and(given, jobs::MERCHANT_CREDENTIAL, credential.as_deref())
    } else {
        variables([(jobs::MERCHANT_REACH, "off".to_owned())])
    };
    config::merchant_account(true, |name| given.get(name).cloned())??;
    Some(given)
}

/// The host keeps no email in a file and sends no text messages.
fn email(worker: &Worker<'_>) -> Option<Given> {
    if worker.settings.mobile_messaging != MobileMessaging::Off {
        return None;
    }
    match &worker.settings.email {
        Email::Off => Some(variables([(jobs::EMAIL_PROVIDER, "noop".to_owned())])),
        Email::Kept { .. } => None,
        Email::Ses {
            region,
            access_key_id,
            secret_access_key,
            from,
            configuration_set,
            source_arn,
        } => {
            let settings = SesSettings {
                region,
                access_key_id,
                secret_access_key,
                from_email: from,
                configuration_set,
                source_arn,
            };
            Ses::new(settings, None)?;
            let values = [
                region,
                access_key_id,
                secret_access_key,
                from,
                configuration_set,
                source_arn,
            ];
            let names = jobs::SES.map(str::to_owned).into_iter();
            let mut given: Given = names.zip(values.map(Clone::clone)).collect();
            given.insert(jobs::EMAIL_PROVIDER.to_owned(), "amazon-ses".to_owned());
            Some(given)
        }
    }
}

/// What an operator set about asking the providers, each by its own name, set or not.
fn catalog_providers(worker: &Worker<'_>) -> Option<Given> {
    let mut given = as_set(worker, provider_scopes::STOPS);
    let windows = worker.settings.asks_catalog_providers_in_windows;
    given.insert(provider_scopes::WINDOWS.to_owned(), windows.to_string());
    let get = |name: &str| match name {
        DEPLOYED => (worker.env)(DEPLOYED),
        name => given.get(name).cloned(),
    };
    provider_scopes::Settings::read(get, None).ok()?;
    Some(given)
}

/// What they set about promoting the providers' records.
fn catalog_promotions(worker: &Worker<'_>) -> Option<Given> {
    let mut given = as_set(worker, jobs::promotion_stops());
    let text = |name: &str| {
        let value = (worker.env)(name).map(|value| value.trim().to_lowercase());
        value.filter(|value| !value.is_empty())
    };
    let deployed = text(DEPLOYED).or_else(|| text("NODE_ENV"));
    let is_production = deployed.as_deref() == Some("production");
    for work in [Work::Promotion, Work::Reapply] {
        let setting = |name: &str| match name {
            ENVIRONMENT => Some(if is_production { "production" } else { "other" }.to_owned()),
            name => given.get(name).cloned(),
        };
        Rollout::read(work, setting).ok()?;
    }
    given.insert(
        jobs::PROMOTES_IN_PRODUCTION.to_owned(),
        on_or_off(is_production),
    );
    // At least one, as the TypeScript lanes round it.
    for (name, variable) in jobs::CLAIMS.into_iter().zip(PROMOTION_CLAIMS) {
        let most = worker.lanes(variable).floor().max(1.0);
        given.insert(name.to_owned(), whole(most)?.to_string());
    }
    Some(given)
}

/// What they set about the imports. The host asks Scrydex nothing yet, so where it may be asked the
/// TypeScript worker keeps the lane. So it does with more lanes than one: each sees to the batches
/// before its jobs, and only one runtime may.
fn catalog_imports(worker: &Worker<'_>) -> Option<Given> {
    let text = |name: &str| {
        let value = (worker.env)(name).map(|value| value.trim().to_owned());
        value.filter(|value| !value.is_empty())
    };
    let has_more = worker.lanes(IMPORT_LANES) != 1.0;
    if has_more || text("SCRYDEX_API_KEY").is_some() {
        return None;
    }
    let mut given = as_set(worker, catalog_imports::settings());
    let windows = worker.settings.asks_catalog_providers_in_windows;
    given.insert(provider_scopes::WINDOWS.to_owned(), windows.to_string());
    let deployed = text(DEPLOYED).or_else(|| text("NODE_ENV"));
    let deployed = deployed.unwrap_or_else(|| "runtime".to_owned());
    given.insert(jobs::IMPORTS_FOR.to_owned(), deployed);
    catalog_imports::Settings::read(|name| given.get(name).cloned())?;
    Some(given)
}

fn as_set(worker: &Worker<'_>, names: impl IntoIterator<Item = &'static str>) -> Given {
    let names = names.into_iter();
    names
        .map(|name| (name.to_owned(), (worker.env)(name).unwrap_or_default()))
        .collect()
}

/// Where the host makes and keeps pictures: in a bucket with keys of its own, with the image's maker.
fn pictures(worker: &Worker<'_>, store: &Store, names: [&str; 8], endpoint: &str) -> Option<Given> {
    let Store::Bucket {
        bucket,
        region,
        public_base,
        endpoint: at,
        keys: Some((id, secret)),
        has_path_style,
    } = store
    else {
        return None;
    };
    if ![PICTURE_MAKER, PICTURE_LIBRARY]
        .into_iter()
        .all(worker.has_file)
    {
        return None;
    }
    let values = [
        PICTURE_MAKER,
        PICTURE_LIBRARY,
        public_base,
        bucket,
        region,
        id,
        secret,
        if *has_path_style { "on" } else { "off" },
    ];
    let pairs = names.into_iter().zip(values);
    let given = pairs
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect();
    let given = and(given, endpoint, at.as_deref());
    config::studio(names, endpoint, |name| given.get(name).cloned())?;
    Some(given)
}

/// What allows the host to delete evidence files, as it was declared, and their bucket.
fn evidence(worker: &Worker<'_>) -> Option<Given> {
    let evidence = &worker.settings.evidence;
    worker.evidence_binding()?;
    let Store::Bucket {
        bucket,
        region,
        endpoint,
        keys: Some((id, secret)),
        has_path_style,
        ..
    } = &worker.settings.listing_photos
    else {
        return None;
    };
    let settings = BucketSettings {
        bucket,
        region,
        endpoint: endpoint.as_deref(),
        access_key_id: id,
        secret_access_key: secret,
        path_style: *has_path_style,
    };
    Bucket::new(settings)?;
    let binding = [
        evidence.binding.as_deref()?,
        worker.settings.deployment.name(),
        evidence.instance.as_deref()?,
        evidence.implementation.as_deref()?,
    ];
    let path_style = if *has_path_style { "on" } else { "off" };
    let place = [bucket, region, id, secret, path_style];
    let binding = jobs::EVIDENCE_BINDING.into_iter().zip(binding);
    let place = jobs::EVIDENCE_BUCKET.into_iter().zip(place);
    let given = binding
        .chain(place)
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect();
    Some(and(given, jobs::EVIDENCE_ENDPOINT, endpoint.as_deref()))
}

/// The application at eBay and the keys of sellers' credentials, or that there are none.
fn ebay(worker: &Worker<'_>) -> Option<Given> {
    let keyring = worker.settings.channel_keyring.clone().unwrap_or_default();
    let mut given = variables([(jobs::EBAY_KEYRING, keyring)]);
    let environment = match &worker.settings.ebay {
        None => "off",
        Some(ebay) => {
            let values = [&ebay.client_id, &ebay.client_secret, &ebay.redirect_name];
            let names = jobs::EBAY.map(str::to_owned).into_iter();
            given.extend(names.zip(values.map(Clone::clone)));
            if ebay.is_production {
                "production"
            } else {
                "sandbox"
            }
        }
    };
    given.insert(jobs::EBAY_ENVIRONMENT.to_owned(), environment.to_owned());
    config::ebay_custody(true, |name| given.get(name).cloned())??;
    Some(given)
}

#[cfg(all(test, unix))]
#[path = "worker_tests.rs"]
pub(crate) mod tests;
