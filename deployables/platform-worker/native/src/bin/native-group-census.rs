//! Read-only shadow census for a native projection cutover: rebuilds the named
//! registered groups from the start of a deployed environment's stored facts
//! into a disposable target and control plane, with the same runner code the
//! host serves, and reports how each rebuild ended. Every source session is
//! read-only for its whole life (`read_only_sources`), so the deployed
//! environment is only read. A context a group's handlers read beside the fact is
//! read when it is one of the sources given. stdin carries one JSON document:
//! `{"groups": [...], "sources": {context: url}, "target": url, "control": url,
//! "indexing": bool?, "prepaidBalance": bool?, "stepLimit": n?,
//! "timeLimitSeconds": n?}`. stdout carries one JSON document with each group's outcome, step count, processed events and checkpoints, each
//! reference table it copied with its row count, and each kind of stream it
//! copied with its event count and how many events the source has gained since
//! (`later`, null if it could not be counted). No URL, payload, stream or event identifier is ever written.
// As in the library.
#![recursion_limit = "256"]

use chase_sets_projection_runner::postgres::{
    Endpoint, Endpoints, Error, GroupRecovered, GroupRecovery, Recovered, Recovery, Request,
    contexts, copy_reference_rows, copy_stream_history, count_stream_history, read_only_sources,
};
use serde_json::{Map, Value, json};
// The host's registry; this tool uses only each group's replay contract and recovery.
use chase_sets_platform_worker::jobs::{FUNDING_GROUP, prepaid_balance};
use chase_sets_platform_worker::shared::{GROUPS, Group, MULTI_GROUPS, MultiGroup, Sources};
use std::io::{self, Read, Write};
use std::process::ExitCode;
use std::time::{Duration, Instant};
use url::Url;

const INPUT_LIMIT: u64 = 64 * 1024;
const OWNER: &str = "native-census";
/// The schema every deployed context role writes (the worker's host targets).
const SCHEMA: &str = "public";
const DEFAULT_STEP_LIMIT: u64 = 100_000;
/// Longer than any job that runs a census.
const TIME_LIMIT_MAX_SECONDS: u64 = 24 * 60 * 60;
/// Tables a seed, the API or the worker writes outside any event stream that a
/// group reads or its rows reference by foreign key, by group: the census copies
/// them from the group's deployed target context, which it only reads, before it
/// rebuilds the group into the empty target. Groups whose parent rows come from
/// another projection group name that group first instead.
const REFERENCE: &[(&str, &[&str])] = &[
    (
        "product-contents",
        &[
            "catalog_product_content_types",
            "catalog_product_content_inclusion_policies",
        ],
    ),
    // Its items and their Blueprints come from their own groups, named first.
    ("measure-publish", &["catalog_product_measure_profiles"]),
    // Which evidence was sent. A report has no account at Stripe, so it stops at a dispute
    // whose evidence was not. What it is made of comes from payment-orders and
    // dispute-evidence, which go first.
    ("dispute-submit", &["payments_provider_idempotency_keys"]),
    // When the worker started label postage.
    (
        "label-postage",
        &["settlement_marketplace_label_postage_activation"],
    ),
];

/// The streams a group's handler reads from its target context's event store,
/// by group and stream prefix: those of its own context beside the fact it
/// applies, or those it folds before it appends to them. The disposable event
/// store starts empty, so the census copies them from the deployed target
/// context, which it only reads, before it rebuilds any group. The copy holds
/// what the deployed group already appended, so a rebuild meets it as a deployed
/// replay would.
const HISTORY: &[(&str, &[&str])] = &[
    (
        "admin-item",
        &["catalog.item-", "catalog.reference-record-"],
    ),
    ("product-contents", &["catalog.product-contents-"]),
    ("measure-publish", &["catalog.product-measures-"]),
    ("ebay-setup", &["channels.connection-"]),
    // No binding, pairing or other row of a seller's channels is stored here. A closed
    // account's TCGplayer connection that is still open fails it: Marketplace would have to
    // end it too, which is no source here and refuses writes when another group reads it.
    ("account-closure", &["channels.connection-"]),
    // Its offers' streams and their policies' (marketplace.offer-policy-).
    ("offer", &["marketplace.offer-"]),
    ("offer-work", &["marketplace.offer-work-"]),
    ("moderate-listing", &["marketplace.listing-"]),
    ("moderate-review", &["marketplace.review-"]),
    ("hold-reaction", &["marketplace.review-hold-"]),
    ("scoring-reaction", &["marketplace.review-scoring-"]),
    (
        "balance-pause",
        &["marketplace.seller-listing-availability-"],
    ),
    (
        "inventory-supply",
        &[
            "marketplace.listing-",
            "marketplace.inventory-listing-capacity-",
            "marketplace.seller-listing-availability-",
        ],
    ),
    (
        "channel-sold",
        &[
            "marketplace.listing-",
            "marketplace.inventory-listing-capacity-",
            "marketplace.seller-listing-availability-",
        ],
    ),
    (
        "sold-quantity",
        &[
            "marketplace.listing-",
            "marketplace.inventory-listing-capacity-",
            "marketplace.seller-listing-availability-",
        ],
    ),
    // It appends nothing here: no source is Commercial Terms, which a listing
    // that stock raises needs, so one such listing fails it.
    (
        "listing-stock",
        &[
            "marketplace.listing-",
            "marketplace.inventory-listing-capacity-",
        ],
    ),
    (
        "channel-record",
        &["fulfillment.channel-fulfillment-record-"],
    ),
    ("shipped-outcome", &["fulfillment.channel-package-"]),
    ("order-source", &["fulfillment.shipment-"]),
    ("fraud-hold", &["fulfillment.shipment-"]),
    ("group-admission", &["fulfillment.shipment-"]),
    // Not every context its package plan reads is a source here, so a report
    // without its record fails.
    (
        "channel-order",
        &["fulfillment.channel-fulfillment-record-"],
    ),
    // No connection is stored here, so a report interprets no read.
    ("observe-retry", &["channels.order-fulfillment-"]),
    // Its listings' links and its reconciliation scopes (channels.channel-listing-
    // reconciliation-scope-). A listing composes only from facts a group rebuilt
    // earlier in the report stored. No eBay binding or scan is stored here, so no
    // eBay listing is in scope.
    ("desired-state", &["channels.channel-listing-"]),
    ("reserve-outcome", &["ordering.order-"]),
    ("payment-capture", &["ordering.order-"]),
    // It reads the order pages for an offer it already ordered, so order-page
    // goes first. No supply is stored here: an offer without an order is refused.
    ("offer-accept", &["ordering.seller-capacity-"]),
    // It orders the offers offer-accept recorded, so that goes first.
    ("offer-batch-end", &["ordering.seller-capacity-"]),
    ("support-cancel", &["ordering.order-"]),
    ("order-page", &["ordering.seller-capacity-"]),
    ("ship-cancel", &["ordering.seller-capacity-"]),
    ("listing-supply", &["ordering.seller-capacity-"]),
    ("moderate-profile", &["identity.account-"]),
    (
        "founder-number",
        // The cohort is the one stream identity.founders-cohort-global.
        &["identity.account-", "identity.founders-cohort-"],
    ),
    (
        "founders-window",
        &[
            "commercial-terms.agreement-",
            "commercial-terms.policy-window-",
        ],
    ),
    ("case-opening", &["customer-feedback.feedback-case-"]),
    (
        "case-delivery",
        &[
            "customer-feedback.feedback-case-",
            "customer-feedback.attention-digest-outcome-",
        ],
    ),
    ("returned-stock", &["inventory.restock-decision-"]),
    ("recovered-intake", &["inventory.recovered-item-"]),
    (
        "order-reserve",
        &[
            "inventory.reservation-",
            "inventory.item-",
            "inventory.hold-",
            "inventory.restock-decision-",
        ],
    ),
    // It takes out what order-reserve holds, so that group goes first.
    ("order-dispatch", &["inventory.item-", "inventory.hold-"]),
    // Platform Operations names its support streams `support.`.
    ("collision-case", &["support.support-request-"]),
    ("shipment-source", &["support.support-request-"]),
    ("coverage-reserve", &["settlement.protection-reserve-"]),
    ("coverage-recover", &["settlement.protection-reserve-"]),
    ("payout-hold", &["settlement.payout-review-hold-"]),
    ("hold-facts", &["settlement.support-hold-lifecycle-"]),
    ("label-postage", &["settlement.wallet-"]),
    (
        "payment-source",
        &["settlement.wallet-", "settlement.protection-reserve-"],
    ),
    ("funding-source", &["settlement.wallet-"]),
    (
        "buyer-instrument",
        &["marketplace.buyer-payment-instrument-mirror-"],
    ),
    // It checks an authorization against the payment methods buyer-instrument
    // copied, so that group goes first.
    (
        "instrument-check",
        &["marketplace.offer-payment-authorization-"],
    ),
    // They read the payment pages and the orders, so payment-page and payment-orders go
    // first. A decision that misses either waits, and is no failure.
    ("cancel-refund", &["payments.payment-", "payments.refund-"]),
    ("support-refund", &["payments.payment-", "payments.refund-"]),
    ("dispute-submit", &["payments.payment-"]),
];

fn history(name: &str) -> &'static [&'static str] {
    HISTORY
        .iter()
        .find(|(group, _)| *group == name)
        .map_or(&[], |(_, prefixes)| prefixes)
}

/// Every prefix the named groups read, each stream under one of them: of two
/// that overlap, only the shorter.
fn histories(names: &[&str]) -> Vec<&'static str> {
    let named: Vec<&'static str> = names
        .iter()
        .flat_map(|name| history(name))
        .copied()
        .collect();
    let mut prefixes = Vec::new();
    for prefix in &named {
        let covered = named
            .iter()
            .any(|other| other != prefix && prefix.starts_with(other));
        if !covered && !prefixes.contains(prefix) {
            prefixes.push(*prefix);
        }
    }
    prefixes
}

fn reference(name: &str) -> &'static [&'static str] {
    REFERENCE
        .iter()
        .find(|(group, _)| *group == name)
        .map_or(&[], |(_, tables)| tables)
}

/// A context URL's endpoint: its role and database, as the host derives them.
struct Binding {
    url: String,
    role: String,
    database: String,
}

impl Binding {
    fn parse(value: &Value) -> Option<Self> {
        let url = value.as_str()?;
        let parsed = Url::parse(url).ok()?;
        let role = parsed.username();
        let database = parsed.path().strip_prefix('/')?;
        let plain = |s: &str| {
            !s.is_empty()
                && s.len() <= 63
                && s.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        };
        (plain(role) && plain(database)).then(|| Binding {
            url: url.to_owned(),
            role: role.to_owned(),
            database: database.to_owned(),
        })
    }

    fn endpoint(&self) -> Endpoint<'_> {
        Endpoint {
            url: &self.url,
            database: &self.database,
            role: &self.role,
            schema: SCHEMA,
            database_comment: None,
        }
    }
}

enum Selected {
    Single(&'static Group),
    Multi(&'static MultiGroup),
}

impl Selected {
    fn find(name: &str) -> Option<Self> {
        GROUPS
            .iter()
            .find(|g| g.name == name)
            .map(Selected::Single)
            .or_else(|| {
                MULTI_GROUPS
                    .iter()
                    .find(|g| g.name == name)
                    .map(Selected::Multi)
            })
    }
    fn target(&self) -> Option<&'static str> {
        match self {
            Selected::Single(g) => Some(g.replay.target),
            Selected::Multi(g) => g.members.first().map(|m| m.replay.target),
        }
    }
    fn sources(&self) -> Vec<&'static str> {
        match self {
            Selected::Single(g) => vec![g.replay.source],
            Selected::Multi(g) => g.members.iter().map(|m| m.replay.source).collect(),
        }
    }
    /// The contexts its handlers read beside the fact.
    fn reads(&self) -> &'static [&'static str] {
        match self {
            Selected::Single(g) => g.reads,
            Selected::Multi(g) => g.reads,
        }
    }
    /// Whether its writes settle requests in another context.
    fn settles(&self) -> bool {
        matches!(self, Selected::Single(g) if g.terminals.is_some())
    }
}

/// The contexts the groups' handlers read, each once, for sessions that refuse
/// writes. A group that settles requests would write through the session kept for
/// its context, so a report that names one keeps none.
fn reads(selected: &[Selected]) -> Vec<&'static str> {
    let mut contexts = Vec::new();
    if selected.iter().any(Selected::settles) {
        return contexts;
    }
    for context in selected.iter().flat_map(Selected::reads) {
        if !contexts.contains(context) {
            contexts.push(*context);
        }
    }
    contexts
}

/// One step's progress: whether the rebuild finished, and the events it applied.
enum Progress {
    Done(Vec<i64>),
    More(u64),
}

fn single_step(step: Recovered) -> Progress {
    match step.step {
        Recovery::Current => Progress::Done(vec![]),
        Recovery::Completed { checkpoint } => Progress::Done(vec![checkpoint]),
        Recovery::Reset => Progress::More(0),
        Recovery::Replayed { processed, .. } => Progress::More(processed),
    }
}

fn group_step(step: GroupRecovered) -> Progress {
    match step.step {
        GroupRecovery::Current => Progress::Done(vec![]),
        GroupRecovery::Completed { members } => {
            Progress::Done(members.iter().map(|m| m.checkpoint).collect())
        }
        GroupRecovery::Reset => Progress::More(0),
        GroupRecovery::Replayed { members } => {
            Progress::More(members.iter().map(|m| m.processed).sum())
        }
    }
}

fn error_name(error: Error) -> &'static str {
    match error {
        Error::Identity => "identity",
        Error::Session => "session",
        Error::Lease => "lease",
        Error::Source => "source",
        Error::Generation => "generation",
        Error::Recovery => "recovery",
        Error::State => "stalled",
        Error::Handler => "handler",
        Error::TransactionBudget => "transaction-budget",
        Error::Overrun => "overrun",
        Error::Unsettled => "unsettled",
        Error::Waiting => "waiting",
        Error::Database => "database",
        Error::Cursor => "cursor",
        Error::Drain => "drain",
    }
}

fn whole_ms(took: Duration) -> u64 {
    u64::try_from(took.as_millis()).unwrap_or(u64::MAX)
}

async fn census(input: Value) -> Option<Value> {
    let names: Vec<&str> = input
        .get("groups")?
        .as_array()?
        .iter()
        .map(Value::as_str)
        .collect::<Option<_>>()?;
    if names.is_empty() || names.len() > 32 {
        return None;
    }
    let selected: Vec<Selected> = names
        .iter()
        .map(|name| Selected::find(name))
        .collect::<Option<_>>()?;
    // One disposable target holds one context's read model.
    let target_context = selected.first()?.target()?;
    if selected.iter().any(|s| s.target() != Some(target_context)) {
        return None;
    }
    let sources = input.get("sources")?.as_object()?;
    let mut bound: Vec<(&str, Binding)> = Vec::new();
    for (context, url) in sources {
        bound.push((context.as_str(), Binding::parse(url)?));
    }
    let source = |context: &str| bound.iter().find(|(c, _)| *c == context).map(|(_, b)| b);
    for s in &selected {
        if s.sources().iter().any(|c| source(c).is_none()) {
            return None;
        }
    }
    // The deployed target context, whose streams the copy reads.
    if !histories(&names).is_empty() && source(target_context).is_none() {
        return None;
    }
    let target = Binding::parse(input.get("target")?)?;
    let control = Binding::parse(input.get("control")?)?;
    let indexing = match input.get("indexing") {
        None => None,
        Some(v) => Some(v.as_bool()?),
    };
    let limit = match input.get("stepLimit") {
        None => DEFAULT_STEP_LIMIT,
        Some(v) => v
            .as_u64()
            .filter(|n| (1..=DEFAULT_STEP_LIMIT).contains(n))?,
    };
    // No step starts past it, so a slow rebuild still reports how far it came.
    let deadline = match input.get("timeLimitSeconds") {
        None => None,
        Some(v) => Some(
            Instant::now()
                + Duration::from_secs(
                    v.as_u64()
                        .filter(|n| (1..=TIME_LIMIT_MAX_SECONDS).contains(n))?,
                ),
        ),
    };
    // The group that turns wallet fundings into added funds decides nothing before it
    // is told whether the environment holds them.
    let prepaid = input.get("prepaidBalance").and_then(Value::as_bool);
    if names.contains(&FUNDING_GROUP) != prepaid.is_some()
        || prepaid.is_some_and(|on| !prepaid_balance(on))
    {
        return None;
    }
    // Before any session: every source session from here on refuses writes.
    read_only_sources();
    let read = reads(&selected)
        .into_iter()
        .filter_map(|context| Some((context, source(context)?.endpoint())));
    if !contexts::keep(read) {
        return None;
    }
    let mut results = Vec::new();
    let mut copied: Vec<Value> = Vec::new();
    // Before any rebuild, so a group that appends writes past every copied position.
    let mut copies: Vec<(&str, Endpoint<'_>, u64)> = Vec::new();
    let mut unread = None;
    for prefix in histories(&names) {
        let from = source(target_context)?.endpoint();
        match copy_stream_history(from, target.endpoint(), prefix).await {
            Ok(events) => copies.push((prefix, from, events)),
            Err(error) => {
                unread.get_or_insert(error);
            }
        }
    }
    for (name, group) in names.iter().zip(&selected) {
        let mut request = Request::Rebuild;
        let mut steps = 0u64;
        let mut processed = 0u64;
        let (mut took, mut longest) = (Duration::ZERO, Duration::ZERO);
        let mut entry = Map::new();
        entry.insert("group".into(), json!(name));
        // Without its history a group would refuse facts the deployed runner applies.
        let mut refused = unread.filter(|_| !history(name).is_empty());
        for table in reference(name) {
            if copied.iter().any(|c| c["table"] == *table) {
                continue;
            }
            let from = source(target_context)?.endpoint();
            match copy_reference_rows(from, target.endpoint(), table).await {
                Ok(rows) => copied.push(json!({"table": table, "rows": rows})),
                Err(error) => {
                    refused = Some(error);
                    break;
                }
            }
        }
        let outcome = loop {
            if let Some(error) = refused {
                break json!({"outcome": "failed", "error": error_name(error)});
            }
            if steps == limit {
                break json!({"outcome": "step-limit"});
            }
            if deadline.is_some_and(|at| Instant::now() >= at) {
                break json!({"outcome": "time-limit"});
            }
            steps += 1;
            let began = Instant::now();
            let step = match group {
                Selected::Single(g) => {
                    // A group that reads the indexing decision runs only with one.
                    let decision = match (g.indexing, indexing) {
                        (true, Some(d)) => d,
                        (true, None) => break json!({"outcome": "indexing-required"}),
                        (false, _) => false,
                    };
                    let endpoints = Endpoints {
                        source: source(g.replay.source)?.endpoint(),
                        target: target.endpoint(),
                        control: control.endpoint(),
                    };
                    (g.recover)(endpoints, OWNER, decision, request)
                        .await
                        .map(|r| r.map(single_step))
                }
                Selected::Multi(g) => {
                    // A group that reads the indexing decision runs only with one.
                    let decision = match (g.indexing, indexing) {
                        (true, Some(d)) => d,
                        (true, None) => break json!({"outcome": "indexing-required"}),
                        (false, _) => false,
                    };
                    let endpoints = Sources {
                        sources: g
                            .members
                            .iter()
                            .map(|m| source(m.replay.source).map(Binding::endpoint))
                            .collect::<Option<_>>()?,
                        target: target.endpoint(),
                        control: control.endpoint(),
                    };
                    (g.recover)(&endpoints, OWNER, decision, request)
                        .await
                        .map(|r| r.map(group_step))
                }
            };
            let step_took = began.elapsed();
            took += step_took;
            longest = longest.max(step_took);
            match step {
                Ok(None) => break json!({"outcome": "contended"}),
                Ok(Some(Progress::Done(checkpoints))) => {
                    break json!({"outcome": "completed", "checkpoints": checkpoints});
                }
                Ok(Some(Progress::More(n))) => {
                    processed = processed.saturating_add(n);
                    request = Request::Recover;
                }
                Err(error) => break json!({"outcome": "failed", "error": error_name(error)}),
            }
        };
        if let Value::Object(fields) = outcome {
            entry.extend(fields);
        }
        entry.insert("steps".into(), json!(steps));
        entry.insert("processed".into(), json!(processed));
        entry.insert("milliseconds".into(), json!(whole_ms(took)));
        entry.insert("longestStepMilliseconds".into(), json!(whole_ms(longest)));
        results.push(Value::Object(entry));
    }
    // A fact committed after its stream was copied is replayed against a stream
    // that ends before it, so a refusal of it says nothing about the port.
    let mut history = Vec::new();
    for (prefix, from, events) in copies {
        // Null when the count is unknown: the rebuilds above still count.
        let now = count_stream_history(from, prefix).await.ok();
        let later = now.and_then(|now| now.checked_sub(events));
        history.push(json!({"streams": prefix, "events": events, "later": later}));
    }
    Some(
        json!({"target": target_context, "groups": results, "reference": copied, "history": history}),
    )
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    std::panic::set_hook(Box::new(|_| {}));
    let mut input = Vec::new();
    if io::stdin()
        .take(INPUT_LIMIT + 1)
        .read_to_end(&mut input)
        .is_err()
        || input.len() as u64 > INPUT_LIMIT
    {
        return ExitCode::FAILURE;
    }
    let Ok(value) = serde_json::from_slice::<Value>(&input) else {
        return ExitCode::FAILURE;
    };
    drop(input);
    let Some(report) = census(value).await else {
        return ExitCode::from(2);
    };
    let mut out = io::stdout().lock();
    if serde_json::to_writer(&mut out, &report).is_err() || out.write_all(b"\n").is_err() {
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;

    impl Selected {
        fn appends(&self) -> bool {
            match self {
                Selected::Single(g) => g.appends(),
                Selected::Multi(g) => g.appends(),
            }
        }
    }

    #[test]
    fn each_history_is_of_a_registered_group_that_reads_its_target_context() {
        for (i, (name, prefixes)) in HISTORY.iter().enumerate() {
            assert!(!HISTORY[..i].iter().any(|(n, _)| n == name), "{name}");
            let group = Selected::find(name).expect(name);
            let target = group.target().expect(name);
            // The plan exports the target context only for a group that reads
            // it as a source or appends to it.
            assert!(
                group.sources().contains(&target) || group.appends(),
                "{name}"
            );
            assert!(!prefixes.is_empty(), "{name}");
            let context = match target {
                "platform-operations" => "support",
                context => context,
            };
            for prefix in *prefixes {
                assert_eq!(
                    prefix.split_once('.').map(|(context, _)| context),
                    Some(context),
                    "{name}"
                );
            }
        }
        assert!(history("catalog-item").is_empty());
    }

    #[test]
    fn every_group_that_appends_names_the_streams_it_folds() {
        let names = GROUPS.iter().map(|g| g.name);
        for name in names.chain(MULTI_GROUPS.iter().map(|g| g.name)) {
            let appends = Selected::find(name).expect(name).appends();
            // These reactions write rows and append no event.
            let rows_only =
                ["evidence-erasure", "repricing-signal", "quantity-claims"].contains(&name);
            assert_eq!(
                appends && history(name).is_empty(),
                rows_only,
                "{name}: name the streams it folds in HISTORY"
            );
        }
    }

    #[test]
    fn no_stream_is_copied_twice() {
        let reviews = ["hold-reaction", "moderate-review", "scoring-reaction"];
        assert_eq!(histories(&reviews), ["marketplace.review-"]);
        assert_eq!(
            histories(&["offer-work", "offer", "moderate-listing"]),
            ["marketplace.offer-", "marketplace.listing-"]
        );
        assert_eq!(
            histories(&["reserve-outcome", "payment-capture"]),
            ["ordering.order-"]
        );
        assert_eq!(
            histories(&["hold-reaction", "scoring-reaction"]),
            ["marketplace.review-hold-", "marketplace.review-scoring-"]
        );
        assert!(histories(&["catalog-item"]).is_empty());
    }

    #[test]
    fn a_report_reads_its_groups_contexts_unless_one_settles_requests_elsewhere() {
        let contexts = |names: &[&str]| {
            let selected: Vec<_> = names.iter().map(|n| Selected::find(n).expect(n)).collect();
            reads(&selected)
        };
        assert_eq!(contexts(&["seller-evidence"]), ["channels"]);
        assert_eq!(
            contexts(&["order-webhook"]),
            ["ordering", "fulfillment", "identity"]
        );
        assert_eq!(
            contexts(&["order-source", "channel-order", "channel-order"]),
            ["ordering", "catalog", "inventory"]
        );
        assert!(contexts(&["catalog-item"]).is_empty());
        // Its request terminals are Marketplace's.
        for settling in ["order-reserve", "order-dispatch"] {
            assert!(Selected::find(settling).unwrap().settles());
            assert!(contexts(&[settling, "seller-evidence"]).is_empty());
        }
    }

    #[test]
    fn each_reference_belongs_to_a_registered_group_that_reads_its_target_context() {
        for (name, tables) in REFERENCE {
            let group = Selected::find(name).expect(name);
            let target = group.target().expect(name);
            // The plan exports the target context only for such a group.
            assert!(
                group.sources().contains(&target) || group.appends(),
                "{name}"
            );
            assert!(!tables.is_empty(), "{name}");
            for (i, table) in tables.iter().enumerate() {
                assert!(!tables[..i].contains(table), "{name} names {table} twice");
            }
        }
        assert_eq!(reference("product-contents").len(), 2);
        assert_eq!(reference("label-postage").len(), 1);
        assert_eq!(reference("measure-publish").len(), 1);
        assert_eq!(reference("dispute-submit").len(), 1);
        assert!(reference("catalog-item").is_empty());
    }
}
