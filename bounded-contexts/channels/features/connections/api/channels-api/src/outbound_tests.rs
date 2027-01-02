//! These routes ask nobody but the databases, and eBay to end what a seller allowed. What reaches further has to be let
//! in here first.

use std::{fs, path::Path};

const MANIFEST: &str = include_str!("../Cargo.toml");
const LOCK: &str = include_str!("../Cargo.lock");

/// The sources by name, each without its tests.
fn sources(directory: &Path, found: &mut Vec<(String, String)>) {
    for entry in fs::read_dir(directory).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_str().unwrap().to_owned();
        if path.is_dir() {
            sources(&path, found);
        } else if !name.ends_with("tests.rs") {
            let source = fs::read_to_string(&path).unwrap().replace('\r', "");
            let code = source.split("\n#[cfg(test)]\nmod tests {").next().unwrap();
            found.push((name, code.to_owned()));
        }
    }
}

#[test]
fn only_the_client_of_ebay_speaks_http() {
    let (_, rest) = MANIFEST.split_once("[dependencies]").unwrap();
    let (own, _) = rest.split_once("[dev-dependencies]").unwrap();
    let own = own.lines().filter_map(|line| line.split_once(" = "));
    assert_eq!(
        own.map(|(name, _)| name).collect::<Vec<_>>(),
        [
            "base64",
            "bytes",
            "chase-sets-api-mounts",
            // What a client is given, and who belongs to an account.
            "chase-sets-auth-request-actor",
            "chase-sets-channels-connection-health-runner",
            "chase-sets-channels-connection-runner",
            "chase-sets-channels-desired-state-runner",
            "chase-sets-channels-drift-runner",
            // How a connector's pairing and a connection to eBay end, and the client that asks eBay.
            "chase-sets-channels-ebay",
            // What a seller chose for eBay.
            "chase-sets-channels-ebay-setup-check-runner",
            // How a link to a TCGplayer listing is read.
            "chase-sets-channels-live-export-snapshot-runner",
            // How an order is read that is to be packed, and what of it is a sale.
            "chase-sets-channels-observation-retry-runner",
            // Without what asks eBay, which its `runs` leaves out.
            "chase-sets-channels-outbound-operations-runner",
            "chase-sets-channels-sync-run-runner",
            "chase-sets-channels-tcgplayer-order-runner",
            "chase-sets-event-store",
            // Keeps what a SKU is.
            "chase-sets-inventory-channel-sku-rematch-runner",
            "chase-sets-marketplace-inbound-clamp-releaser",
            // They write what is given them, by the connections the host opened.
            "chase-sets-owner-writes",
            "chase-sets-policy-documents",
            "chase-sets-projection-runner",
            "getrandom",
            // The names of headers and statuses alone.
            "http",
            "serde_json",
            "sha2",
            // Threads to read a file on, and how a value is written into a statement.
            "tokio",
            "tokio-postgres",
            // What went wrong goes to the host's own log.
            "tracing",
            // How an address to return to is read.
            "url",
        ]
    );
    let locked: Vec<_> = LOCK
        .lines()
        .filter_map(|line| line.strip_prefix("name = \"")?.strip_suffix('"'))
        .collect();
    assert!(locked.contains(&"tokio-postgres"));
    for client in [
        "attohttpc",
        "awc",
        "curl",
        "h2",
        "h3",
        "isahc",
        "minreq",
        "native-tls",
        "surf",
        "tungstenite",
        "ureq",
    ] {
        assert!(!locked.contains(&client), "{client}");
    }
    // The one client is that of eBay's crate, and what it is made of is there for it alone.
    let users = |client: &str| -> Vec<&str> {
        let is_used = |package: &&str| {
            let (_, needs) = package.split_once("dependencies = [").unwrap_or_default();
            let mut needs = needs
                .lines()
                .filter_map(|line| line.trim().strip_prefix('"'));
            needs.any(|need| need.split([' ', '"']).next() == Some(client))
        };
        let packages = LOCK.split("[[package]]").filter(is_used);
        let named = |package: &'static str| package.split('"').nth(1).unwrap();
        packages.map(named).collect()
    };
    assert_eq!(users("reqwest"), ["chase-sets-channels-ebay"]);
    assert_eq!(users("hyper"), ["hyper-rustls", "hyper-util", "reqwest"]);
    assert_eq!(users("hyper-util"), ["hyper-rustls", "reqwest"]);
    assert_eq!(users("quinn"), ["reqwest"]);
}

/// eBay is asked for one thing, in one place.
#[test]
fn ebay_is_asked_to_end_what_a_seller_allowed_and_nothing_else() {
    let mut found = Vec::new();
    sources(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
        &mut found,
    );
    let having = |text: &str| -> Vec<&str> {
        let has = |(_, source): &&(String, String)| source.contains(text);
        let mut names: Vec<_> = found
            .iter()
            .filter(has)
            .map(|(name, _)| name.as_str())
            .collect();
        names.sort_unstable();
        names
    };
    // Which environment it is, and the one request.
    assert_eq!(having("custody.ebay"), ["ebay.rs", "revoking.rs"]);
    assert_eq!(having("ebay.revoke("), ["revoking.rs"]);
    // The crates that could ask eBay more are used for nothing that does.
    for (name, source) in &found {
        let all = source.matches("setup_check_runner::").count();
        let read = source.matches("setup_check_runner::postgres::selection;");
        assert_eq!(all, read.count(), "{name}");
        let has_ebay = source.contains("chase_sets_channels_ebay::");
        assert!(!has_ebay || !source.contains("kept("), "{name}");
    }
    let (_, revoking) = found
        .iter()
        .find(|(name, _)| name == "revoking.rs")
        .unwrap();
    assert_eq!(revoking.matches("ebay.").count(), 1);
}

#[test]
fn no_route_opens_a_connection_or_starts_a_program() {
    let mut found = Vec::new();
    sources(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
        &mut found,
    );
    assert!(found.iter().any(|(name, _)| name == "routes.rs"));
    assert!(found.iter().any(|(name, _)| name == "postage.rs"));
    let mut addresses = Vec::new();
    for (name, source) in &found {
        // How a row is read, and the statements of a connection's health, which open nothing.
        let source = source.replace("postgres::row::node_row", "");
        let source = source.replace("connection_health_runner::postgres::{", "");
        let source = source.replace("use tokio_postgres::types::{", "");
        // How the credential of a connection to eBay and its seller's choice are read.
        let source = source.replace("    postgres::{Credential, current},\n", "");
        let source = source.replace("    postgres::Credential,\n", "");
        let source = source.replace("{Custody, postgres::granted, settings", "");
        let source = source.replace("setup_check_runner::postgres::selection;", "");
        // What the worker's runners do in a transaction this API lends them.
        let mut source = source;
        for runner in [
            "chase_sets_channels_outbound_operations_runner",
            "chase_sets_inventory_channel_sku_rematch_runner",
            "chase_sets_marketplace_inbound_clamp_releaser",
            "chase_sets_projection_runner",
        ] {
            for used in ["{", "reserve::{", "record::{", "Handler;"] {
                source = source.replace(&format!("use {runner}::postgres::{used}"), "");
            }
        }
        for word in [
            "::net",
            "net::",
            "TcpStream",
            "UdpSocket",
            "UnixStream",
            "process::",
            "unsafe",
            // Every database it reads is one the host opened.
            "Pool::",
            "postgres",
        ] {
            assert!(!source.contains(word), "{word} in {name}");
        }
        for scheme in ["http://", "https://", "ws://", "wss://"] {
            addresses.extend(source.matches(scheme).map(|_| name.as_str()));
        }
    }
    addresses.sort_unstable();
    // Where the browser returns to in the seller's extension, and the link to the seller's own portal.
    // An answer tells them, and nothing here calls them.
    assert_eq!(addresses, ["grants.rs", "grants.rs", "sales.rs"]);
    let (_, sales) = found.iter().find(|(name, _)| name == "sales.rs").unwrap();
    assert_eq!(sales.matches("PORTAL").count(), 3);
    assert_eq!(sales.matches("const SITE: &str = PORTAL;").count(), 1);
    assert_eq!(sales.matches("then_some(PORTAL)").count(), 1);
}
