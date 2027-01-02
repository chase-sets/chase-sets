//! These routes ask nobody but the databases. What reaches further has to be let in here first.

use std::{fs, path::Path, process::Command};

const MANIFEST: &str = include_str!("../Cargo.toml");

/// Every crate that is compiled into this one. The lock file says less: it also names what other crates ask of these.
fn built_from() -> Vec<String> {
    let manifest = concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml");
    let tree = Command::new(env!("CARGO"))
        .args(["tree", "--locked", "--offline", "--all-features"])
        .args(["--edges", "normal,build", "--prefix", "none"])
        .args(["--format", "{p}", "--manifest-path", manifest])
        .output()
        .unwrap();
    let told = String::from_utf8_lossy(&tree.stderr);
    assert!(tree.status.success(), "{told}");
    let names = String::from_utf8(tree.stdout).unwrap();
    let names = names.lines().filter_map(|line| line.split(' ').next());
    names.map(str::to_owned).collect()
}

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
fn nothing_it_is_built_from_speaks_http() {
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
            // How a connector's pairing ends, without its client, which its `provider` leaves out.
            "chase-sets-channels-ebay",
            // How a link to a TCGplayer listing is read.
            "chase-sets-channels-live-export-snapshot-runner",
            // How an order is read that is to be packed, and what of it is a sale.
            "chase-sets-channels-observation-retry-runner",
            // Without what asks eBay, which its `runs` leaves out.
            "chase-sets-channels-outbound-operations-runner",
            "chase-sets-channels-sync-run-runner",
            "chase-sets-channels-tcgplayer-order-runner",
            "chase-sets-event-store",
            // What a SKU was matched to, by the connections the host opened.
            "chase-sets-inventory-channel-sku-read-port",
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
    let built_from = built_from();
    let has = |name: &str| built_from.iter().any(|each| each == name);
    assert!(has("tokio-postgres"));
    for client in [
        "attohttpc",
        "awc",
        "curl",
        "h2",
        "h3",
        "hyper",
        "hyper-util",
        "isahc",
        "minreq",
        "native-tls",
        "quinn",
        "reqwest",
        "surf",
        "tungstenite",
        "ureq",
    ] {
        assert!(!has(client), "{client}");
    }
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
        // What the worker's runners do in a transaction this API lends them.
        let mut source = source;
        for runner in [
            "chase_sets_channels_outbound_operations_runner",
            "chase_sets_inventory_channel_sku_read_port",
            "chase_sets_inventory_channel_sku_rematch_runner",
            "chase_sets_marketplace_inbound_clamp_releaser",
            "chase_sets_projection_runner",
        ] {
            for used in ["{", "reserve::{", "record::{", "Handler;", "decided;"] {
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
    // An answer tells them, and nothing here calls them. The address of a photo in a seller's file is
    // only kept.
    assert_eq!(
        addresses,
        ["grants.rs", "grants.rs", "sales.rs", "sheet.rs"]
    );
    let (_, sales) = found.iter().find(|(name, _)| name == "sales.rs").unwrap();
    assert_eq!(sales.matches("PORTAL").count(), 3);
    assert_eq!(sales.matches("const SITE: &str = PORTAL;").count(), 1);
    assert_eq!(sales.matches("then_some(PORTAL)").count(), 1);
}
