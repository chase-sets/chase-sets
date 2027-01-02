use super::*;
use chase_sets_platform_worker::{
    dispatchers, durable_jobs, import_batches, realtime_outbox, retention, work_signals,
};
use chase_sets_projection_runner::postgres::sweeps::{CONTROL, Failed};
use std::cell::Cell;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;
use tokio::sync::Notify;

/// A listener for one test, under a name unique to this process.
#[cfg(unix)]
pub(crate) fn bind_test(name: &str) -> (Listener, PathBuf) {
    let path = std::env::temp_dir().join(format!("{name}-{}.sock", std::process::id()));
    (UnixListener::bind(&path).unwrap(), path)
}

#[cfg(windows)]
pub(crate) fn bind_test(name: &str) -> (Listener, PathBuf) {
    let path = PathBuf::from(format!(
        r"\\.\pipe\chase-sets-test-{name}-{}",
        std::process::id()
    ));
    (bind_private(&path).unwrap().0, path)
}

#[cfg(unix)]
pub(crate) async fn connect(path: &Path) -> UnixStream {
    UnixStream::connect(path).await.unwrap()
}

/// Every instance may be taken for a moment; a busy pipe is retried.
#[cfg(windows)]
pub(crate) async fn connect(path: &Path) -> tokio::net::windows::named_pipe::NamedPipeClient {
    const ERROR_PIPE_BUSY: i32 = 231;
    loop {
        match tokio::net::windows::named_pipe::ClientOptions::new().open(path) {
            Ok(client) => return client,
            Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            Err(error) => panic!("{error}"),
        }
    }
}

#[cfg(unix)]
pub(crate) fn unbind(path: &Path) {
    fs::remove_file(path).unwrap();
}

/// A pipe goes away with its last handle.
#[cfg(windows)]
pub(crate) fn unbind(_: &Path) {}

/// Two connected ends whose writer can signal EOF.
#[cfg(unix)]
fn pair() -> (UnixStream, UnixStream) {
    UnixStream::pair().unwrap()
}

#[cfg(windows)]
fn pair() -> (tokio::io::DuplexStream, tokio::io::DuplexStream) {
    tokio::io::duplex(8192)
}

#[cfg(unix)]
const CATEGORY_SOCKET: &str = "/private/test.sock";
#[cfg(windows)]
const CATEGORY_SOCKET: &str = r"\\.\pipe\chase-sets-test";

#[cfg(unix)]
#[test]
fn require_three_distinct_complete_identities() {
    let input = |s: &str| {
        if s == "DISCOVERY_CATEGORY_SOCKET" {
            return Some("/private/test.sock".into());
        }
        let (group, key) = s.strip_prefix("DISCOVERY_CATEGORY_")?.split_once('_')?;
        // No picker or shared group: only Catalog, Discovery and control are bound.
        if !["CATALOG", "DISCOVERY", "CONTROL"].contains(&group) {
            return None;
        }
        let name = group.to_ascii_lowercase();
        Some(match key {
            "URL" => format!("postgresql://{name}:fixture@localhost:5433/test"),
            "ROLE" | "SCHEMA" => name,
            "DATABASE" => "test".into(),
            _ => return None,
        })
    };
    assert!(config::Config::load(input).is_some());
    for key in ["URL", "ROLE", "DATABASE", "SCHEMA"] {
        let omitted = format!("DISCOVERY_CATEGORY_CONTROL_{key}");
        assert!(config::Config::load(|s| input(s).filter(|_| s != omitted)).is_none());
    }
    for (field, value) in [
        ("CONTROL_SCHEMA", "discovery"),
        ("CONTROL_DATABASE", "wrong"),
        ("CATALOG_ROLE", "wrong"),
        ("DISCOVERY_SCHEMA", "pg_catalog"),
        ("SOCKET", "relative.sock"),
        ("SOCKET", "/private/./test.sock"),
        ("MARKER", ""),
    ] {
        assert!(
            config::Config::load(|s| if s == format!("DISCOVERY_CATEGORY_{field}") {
                Some(value.into())
            } else {
                input(s)
            })
            .is_none()
        );
    }
    assert!(config::Config::load(|s| input(&s.replace("CONTROL", "CATALOG"))).is_none());
    assert!(config::Config::load(input).unwrap().search.is_none());

    // The search socket and its alias setting come together, or not at all.
    let with = |socket: Option<&str>, aliases: Option<&str>, marker: bool| {
        config::Config::load(|s| match s {
            "DISCOVERY_SEARCH_SOCKET" => socket.map(String::from),
            "DISCOVERY_SEARCH_ALIASES" => aliases.map(String::from),
            "DISCOVERY_CATEGORY_MARKER" => marker.then(|| "a".repeat(64)),
            // The parity marker requires the fixture's database name.
            _ if marker && (s.ends_with("_DATABASE") || s.ends_with("_URL")) => {
                input(s).map(|v| v.replace("test", "category_runner_parity"))
            }
            _ => input(s),
        })
    };
    let on = with(Some("/private/search.sock"), Some("on"), false).unwrap();
    let search = on.search.unwrap();
    assert_eq!(
        (search.socket.as_str(), search.aliases),
        ("/private/search.sock", true)
    );
    assert!(
        !with(Some("/private/search.sock"), Some("off"), false)
            .unwrap()
            .search
            .unwrap()
            .aliases
    );
    for (socket, aliases) in [
        (Some("/private/search.sock"), None),
        (None, Some("on")),
        (Some("/private/search.sock"), Some("ON")),
        (Some("/private/search.sock"), Some("")),
        (Some("relative.sock"), Some("on")),
        (Some("/private/test.sock"), Some("on")),
        // Another spelling of the category socket, or any path not in normal form.
        (Some("/private//test.sock"), Some("on")),
        (Some("/private/./test.sock"), Some("on")),
        (Some("/private/x/../test.sock"), Some("on")),
        (Some("/private/search.sock/"), Some("on")),
    ] {
        assert!(
            with(socket, aliases, false).is_none(),
            "{socket:?} {aliases:?}"
        );
    }
    let long = format!("/{}", "s".repeat(107));
    assert!(with(Some(&long), Some("on"), false).is_none());
    // The parity marker binds the category fixture's database only.
    assert!(with(None, None, true).is_some());
    assert!(with(Some("/private/search.sock"), Some("on"), true).is_none());
}

async fn send<S: AsyncRead + AsyncWrite + Unpin>(mut stream: S, frame: &str) -> String {
    stream.write_all(frame.as_bytes()).await.unwrap();
    stream.shutdown().await.unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).await.unwrap();
    response
}

#[tokio::test]
async fn probes_and_refusals_never_dispatch() {
    for (frame, expected) in [
        ("live\n", "live\n"),
        ("ready\n", "ready\n"),
        ("fingerprint\n", "fingerprint fixture\n"),
        ("fingerprint\nX", "refused\n"),
        ("", "refused\n"),
        ("search.run\n", "refused\n"),
        ("category.run", "refused\n"),
        ("category.run\n", "refused\n"),
        ("category.run\nX", "refused\n"),
        ("category.run\0", "refused\n"),
        // Another host's fingerprint, a truncation, or trailing input never runs.
        ("category.run fingerprint other\n", "refused\n"),
        ("category.run fingerprint fixture", "refused\n"),
        ("category.run fingerprint fixture\nX", "refused\n"),
        ("category.run  fingerprint fixture\n", "refused\n"),
    ] {
        let (a, b) = pair();
        let (response, dispatch) = tokio::join!(
            send(a, frame),
            request(b, "category.run", None, Arc::from("fingerprint fixture\n"))
        );
        assert_eq!(response, expected);
        assert!(dispatch.is_none());
    }
    let (mut a, b) = pair();
    a.write_all(b"category.run fingerprint fixture\n")
        .await
        .unwrap();
    a.shutdown().await.unwrap();
    assert!(
        request(b, "category.run", None, Arc::from("fingerprint fixture\n"))
            .await
            .is_some()
    );
    // Each socket runs only its own verb. A shorter foreign frame reads to EOF and is
    // refused; a longer one stops at the frame limit and never dispatches either.
    for (verb, frame, outcome) in [
        ("search.run", "search.run fingerprint fixture\n", None),
        (
            "category.run",
            "search.run fingerprint fixture\n",
            Some("refused\n"),
        ),
        ("search.run", "category.run fingerprint fixture\n", Some("")),
    ] {
        let (a, b) = pair();
        let (response, dispatch) = tokio::join!(
            async {
                let mut a = a;
                a.write_all(frame.as_bytes()).await.unwrap();
                a.shutdown().await.unwrap();
                let mut response = String::new();
                if outcome.is_some() {
                    // Unread input makes the host's close a reset; that is still a refusal.
                    let _ = a.read_to_string(&mut response).await;
                }
                response
            },
            request(b, verb, None, Arc::from("fingerprint fixture\n"))
        );
        assert_eq!(dispatch.is_some(), outcome.is_none(), "{verb} {frame}");
        if let Some(expected) = outcome.filter(|expected| !expected.is_empty()) {
            assert_eq!(response, expected);
        }
        assert!(response.is_empty() || response == "refused\n");
    }
}

#[test]
fn fingerprint_attests_build_replay_contract_and_bindings() {
    let input = |s: &str| {
        if s == "DISCOVERY_CATEGORY_SOCKET" {
            return Some(CATEGORY_SOCKET.into());
        }
        let (group, key) = s.strip_prefix("DISCOVERY_CATEGORY_")?.split_once('_')?;
        // No picker or shared group: only Catalog, Discovery and control are bound.
        if !["CATALOG", "DISCOVERY", "CONTROL"].contains(&group) {
            return None;
        }
        let name = group.to_ascii_lowercase();
        Some(match key {
            "URL" => format!("postgresql://{name}_role:fixture@localhost:5433/{name}_db"),
            "ROLE" => format!("{name}_role"),
            "DATABASE" => format!("{name}_db"),
            "SCHEMA" => name,
            _ => return None,
        })
    };
    let binding = config::Config::load(input).unwrap().binding();
    assert_eq!(
        binding,
        "catalog=catalog_db.catalog.catalog_role@localhost:5433 \
         discovery=discovery_db.discovery.discovery_role@localhost:5433 \
         control=control_db.control.control_role@localhost:5433"
    );
    assert_eq!(
        fingerprint(
            "0123abc",
            &chase_sets_discovery_category_runner::REPLAY,
            "",
            &binding
        )
        .unwrap(),
        "fingerprint v1 build=0123abc source=catalog target=discovery \
         subscription=discovery.catalog-category-projection@2 \
         projection=discovery-category-projection@1 \
         checkpoint=discovery-category-projection:catalog:v2 \
         lease=projection-group:discovery.discovery-category-projection \
         events=catalog.catalog-item.archived,catalog.catalog-item.category-assigned,\
         catalog.catalog-item.category-removed,catalog.catalog-item.created,\
         catalog.catalog-item.published,catalog.catalog-item.retired,catalog.category.archived,\
         catalog.category.created,catalog.category.deprecated,catalog.category.published,\
         catalog.category.revised \
         catalog=catalog_db.catalog.catalog_role@localhost:5433 \
         discovery=discovery_db.discovery.discovery_role@localhost:5433 \
         control=control_db.control.control_role@localhost:5433\n"
    );
    // The worker's frame limit bounds the line; an oversized one never starts a host.
    let category = &chase_sets_discovery_category_runner::REPLAY;
    assert!(fingerprint("0123abc", category, "", &"x".repeat(FINGERPRINT_LIMIT)).is_none());
    for build in ["", "a b", "a\nb", "x".repeat(65).as_str()] {
        assert!(fingerprint(build, category, "", &binding).is_none());
    }
    assert!(fingerprint(BUILD, category, "", &binding).is_some());
    let search = &chase_sets_discovery_search_runner::REPLAY;
    let on = fingerprint("0123abc", search, search_setting(true), &binding).unwrap();
    assert!(on.starts_with(
        "fingerprint v1 build=0123abc source=catalog target=discovery \
         subscription=discovery.catalog-search-projection@9 \
         projection=discovery-search-item-projection@2 \
         checkpoint=discovery-search-item-projection:catalog:v9 \
         lease=projection-group:discovery.discovery-search-item-projection \
         events=catalog.blueprint.created,"
    ));
    assert!(on.ends_with(
        ",catalog.reference-record.revised aliases=on \
         catalog=catalog_db.catalog.catalog_role@localhost:5433 \
         discovery=discovery_db.discovery.discovery_role@localhost:5433 \
         control=control_db.control.control_role@localhost:5433\n"
    ));
    let off = fingerprint("0123abc", search, search_setting(false), &binding).unwrap();
    assert_eq!(off, on.replace(" aliases=on ", " aliases=off "));
    assert!(off.len() <= FINGERPRINT_LIMIT);
    // The picker attests its Collections source in place of Catalog.
    let picker_binding = picker_config(&[], false).unwrap().picker_binding().unwrap();
    let picker = fingerprint(
        "0123abc",
        &chase_sets_discovery_saved_list_picker_runner::REPLAY,
        "",
        &picker_binding,
    )
    .unwrap();
    assert_eq!(
        picker,
        "fingerprint v1 build=0123abc source=collections target=discovery \
         subscription=discovery.collections-saved-list-picker-projection@1 \
         projection=discovery-saved-list-picker-projection@1 \
         checkpoint=discovery-saved-list-picker-projection:collections:v1 \
         lease=projection-group:discovery.discovery-saved-list-picker-projection \
         events=collections.saved-list.archived,collections.saved-list.cover-changed,\
         collections.saved-list.created,collections.saved-list.details-changed,\
         collections.saved-list.line-added,collections.saved-list.line-changed,\
         collections.saved-list.line-removed,collections.saved-list.line-reordered,\
         collections.saved-list.visibility-changed \
         collections=collections_db.collections.collections_role@localhost:5433 \
         discovery=discovery_db.discovery.discovery_role@localhost:5433 \
         control=control_db.control.control_role@localhost:5433\n"
    );
    // The allocation attests Inventory, its source and target, and control.
    let group = allocation_group();
    let allocation_binding = allocation_config(&[], false)
        .unwrap()
        .shared_binding(group)
        .unwrap();
    let allocation = fingerprint(
        "0123abc",
        group.replay,
        &streams_setting(group.streams).unwrap(),
        &allocation_binding,
    )
    .unwrap();
    // It reads only Inventory's own streams, and attests that prefix.
    assert_eq!(
        allocation,
        "fingerprint v1 build=0123abc source=inventory target=inventory \
         subscription=inventory.inventory-channel-stock-allocation-projection@1 \
         projection=inventory-channel-stock-allocation-projection@1 \
         checkpoint=inventory-channel-stock-allocation-projection:inventory:v1 \
         lease=projection-group:inventory.inventory-channel-stock-allocation-projection \
         events=inventory.channel-stock-allocation.set streams=inventory. \
         inventory=inventory_db.inventory.inventory_role@localhost:5433 \
         control=control_db.control.control_role@localhost:5433\n"
    );
    assert_eq!(streams_setting(&[]).unwrap(), "");
    assert_eq!(streams_setting(&["a.", "b."]).unwrap(), "streams=a.,b. ");
    for bad in [&[""][..], &["a b"], &["a,b"], &["a\n"]] {
        assert!(streams_setting(bad).is_none(), "{bad:?}");
    }
    assert!(allocation.len() <= FINGERPRINT_LIMIT);
}

#[cfg(unix)]
const PICKER_SOCKET: &str = "/private/picker.sock";
#[cfg(windows)]
const PICKER_SOCKET: &str = r"\\.\pipe\chase-sets-test-picker";
#[cfg(unix)]
const SEARCH_SOCKET: &str = "/private/search.sock";
#[cfg(windows)]
const SEARCH_SOCKET: &str = r"\\.\pipe\chase-sets-test-search";

/// A host with the picker on: four targets with distinct roles and schemas,
/// with `edits` set or removed. The marker renames every database to the
/// category fixture's.
fn picker_config(edits: &[(&str, Option<&str>)], marker: bool) -> Option<config::Config> {
    config::Config::load(|s| {
        if let Some((_, value)) = edits.iter().find(|(key, _)| *key == s) {
            return value.map(String::from);
        }
        if s == "DISCOVERY_CATEGORY_SOCKET" {
            return Some(CATEGORY_SOCKET.into());
        }
        if s == "DISCOVERY_PICKER_SOCKET" {
            return Some(PICKER_SOCKET.into());
        }
        if s == "DISCOVERY_CATEGORY_MARKER" {
            return marker.then(|| "a".repeat(64));
        }
        let (group, key) = s.strip_prefix("DISCOVERY_CATEGORY_")?.split_once('_')?;
        // No shared group: only the picker's Collections joins Catalog, Discovery and control.
        if !["CATALOG", "DISCOVERY", "CONTROL", "COLLECTIONS"].contains(&group) {
            return None;
        }
        let name = group.to_ascii_lowercase();
        let database = if marker {
            "category_runner_parity".into()
        } else {
            format!("{name}_db")
        };
        Some(match key {
            "URL" => format!("postgresql://{name}_role:fixture@localhost:5433/{database}"),
            "ROLE" => format!("{name}_role"),
            "DATABASE" => database,
            "SCHEMA" => name,
            _ => return None,
        })
    })
}

#[test]
fn the_picker_socket_and_its_collections_binding_come_together() {
    let on = picker_config(&[], false).unwrap();
    assert_eq!(on.picker.as_ref().unwrap().socket, PICKER_SOCKET);
    assert!(on.search.is_none());
    // Collections is read, Discovery written and the lease held on control, each
    // under its own role.
    let endpoints = on.picker_endpoints().unwrap();
    assert_eq!(
        [
            &endpoints.collections,
            &endpoints.discovery,
            &endpoints.control
        ]
        .map(|e| (e.role, e.database, e.schema, e.database_comment)),
        [
            ("collections_role", "collections_db", "collections", None),
            ("discovery_role", "discovery_db", "discovery", None),
            ("control_role", "control_db", "control", None),
        ]
    );
    assert_eq!(
        on.picker_binding().unwrap(),
        "collections=collections_db.collections.collections_role@localhost:5433 \
         discovery=discovery_db.discovery.discovery_role@localhost:5433 \
         control=control_db.control.control_role@localhost:5433"
    );
    // The category binding is unchanged by the picker.
    assert!(
        on.binding()
            .starts_with("catalog=catalog_db.catalog.catalog_role@")
    );
    const KEYS: [&str; 4] = [
        "DISCOVERY_CATEGORY_COLLECTIONS_URL",
        "DISCOVERY_CATEGORY_COLLECTIONS_ROLE",
        "DISCOVERY_CATEGORY_COLLECTIONS_DATABASE",
        "DISCOVERY_CATEGORY_COLLECTIONS_SCHEMA",
    ];
    // Neither is the category host alone.
    let off = KEYS.map(|key| (key, None));
    let mut neither = off.to_vec();
    neither.push(("DISCOVERY_PICKER_SOCKET", None));
    let alone = picker_config(&neither, false).unwrap();
    assert!(alone.picker.is_none());
    assert!(alone.picker_binding().is_none());
    assert!(alone.picker_endpoints().is_none());
    // One without the other, or a partial binding, is refused.
    assert!(picker_config(&off, false).is_none());
    for key in KEYS {
        assert!(picker_config(&[(key, None)], false).is_none(), "{key}");
        let mut partial: Vec<_> = KEYS
            .iter()
            .filter(|other| **other != key)
            .map(|other| (*other, None))
            .collect();
        partial.push(("DISCOVERY_PICKER_SOCKET", None));
        assert!(picker_config(&partial, false).is_none(), "{key}");
    }
    let search = [
        ("DISCOVERY_SEARCH_SOCKET", Some(SEARCH_SOCKET)),
        ("DISCOVERY_SEARCH_ALIASES", Some("on")),
    ];
    let both = picker_config(&search, false).unwrap();
    assert_eq!(both.search.unwrap().socket, SEARCH_SOCKET);
    assert_eq!(both.picker.unwrap().socket, PICKER_SOCKET);
    for edits in [
        // Collections shares a role, or a database and schema, with another target.
        &[
            (
                "DISCOVERY_CATEGORY_COLLECTIONS_ROLE",
                Some("discovery_role"),
            ),
            (
                "DISCOVERY_CATEGORY_COLLECTIONS_URL",
                Some("postgresql://discovery_role:fixture@localhost:5433/collections_db"),
            ),
        ][..],
        &[
            (
                "DISCOVERY_CATEGORY_COLLECTIONS_DATABASE",
                Some("catalog_db"),
            ),
            ("DISCOVERY_CATEGORY_COLLECTIONS_SCHEMA", Some("catalog")),
            (
                "DISCOVERY_CATEGORY_COLLECTIONS_URL",
                Some("postgresql://collections_role:fixture@localhost:5433/catalog_db"),
            ),
        ],
        // The URL disagrees with the role it must carry.
        &[(
            "DISCOVERY_CATEGORY_COLLECTIONS_URL",
            Some("postgresql://catalog_role:fixture@localhost:5433/collections_db"),
        )],
        // The picker socket is another service's, or not a private endpoint.
        &[("DISCOVERY_PICKER_SOCKET", Some(CATEGORY_SOCKET))],
        &[
            ("DISCOVERY_SEARCH_SOCKET", Some(SEARCH_SOCKET)),
            ("DISCOVERY_SEARCH_ALIASES", Some("on")),
            ("DISCOVERY_PICKER_SOCKET", Some(SEARCH_SOCKET)),
        ],
        &[("DISCOVERY_PICKER_SOCKET", Some("relative.sock"))],
    ] {
        assert!(picker_config(edits, false).is_none(), "{edits:?}");
    }
    // The parity marker binds the category fixture's database only.
    assert!(picker_config(&neither, true).is_some());
    assert!(picker_config(&[], true).is_none());
}

/// The registered Inventory channel allocation group.
fn allocation_group() -> &'static shared::Group {
    shared::GROUPS
        .iter()
        .find(|group| group.name == "allocation")
        .unwrap()
}

#[test]
fn registered_groups_are_well_formed_and_name_their_own_runner() {
    let names: Vec<_> = shared::GROUPS.iter().map(|group| group.name).collect();
    for (i, group) in shared::GROUPS.iter().enumerate() {
        assert!(shared::valid_name(group.name), "{}", group.name);
        assert!(!["category", "search", "picker"].contains(&group.name));
        assert!(!names[..i].contains(&group.name), "{}", group.name);
        assert!(group.replay.valid(), "{}", group.name);
        assert!(![group.replay.source, group.replay.target].contains(&"control"));
        assert!(streams_setting(group.streams).is_some(), "{}", group.name);
        assert_eq!(
            group.verbs.map(String::from),
            ["run", "recover", "rebuild", "retry"].map(|verb| format!("{}.{verb}", group.name))
        );
    }
    let allocation = allocation_group();
    assert_eq!(
        allocation.replay.subscription,
        chase_sets_inventory_channel_allocation_runner::REPLAY.subscription
    );
    assert_eq!(
        allocation.streams,
        chase_sets_inventory_channel_allocation_runner::STREAM_PREFIXES
    );
    assert_eq!(
        shared::socket_variable("allocation"),
        "NATIVE_HOST_ALLOCATION_SOCKET"
    );
    assert_eq!(
        shared::socket_variable("payment-summary"),
        "NATIVE_HOST_PAYMENT_SUMMARY_SOCKET"
    );
    // The seller metrics runner selects its group by value: each registered
    // name carries that group's own replay contract.
    use chase_sets_marketplace_seller_metrics_runner as metrics;
    // So does the runner of Payments' dispute reports. Notifications' own is a contract
    // beside its source facts group's.
    use chase_sets_payment_dispute_report_runner as disputes;
    // The registry attests the replay its selected group runs, so a name bound
    // to the wrong group fails here.
    for (name, replay) in [
        ("metrics-orders", &metrics::ORDER_REPLAY),
        ("metrics-ships", &metrics::SHIPMENT_REPLAY),
        ("metrics-support", &metrics::SUPPORT_REPLAY),
        ("metrics-disputes", &metrics::DISPUTE_REPLAY),
        ("dispute-holds", &disputes::FULFILLMENT_REPLAY),
        ("dispute-orders", &disputes::ORDERING_REPLAY),
        ("dispute-support", &disputes::SUPPORT_REPLAY),
        (
            "notice-disputes",
            &chase_sets_notification_source_facts_runner::REPLAY,
        ),
    ] {
        let group = shared::GROUPS.iter().find(|g| g.name == name).unwrap();
        assert_eq!(group.replay.subscription, replay.subscription, "{name}");
        assert_eq!(group.replay.checkpoint, replay.checkpoint, "{name}");
        assert_eq!(group.replay.lease, replay.lease, "{name}");
    }
    // The Catalog category group runs its own runner's contract and prefixes.
    let category = shared::GROUPS
        .iter()
        .find(|g| g.name == "catalog-category")
        .unwrap();
    assert_eq!(
        category.replay.subscription,
        chase_sets_catalog_category_runner::REPLAY.subscription
    );
    assert_eq!(
        category.streams,
        chase_sets_catalog_category_runner::STREAM_PREFIXES
    );
    // So does the Catalog field group.
    let field = shared::GROUPS
        .iter()
        .find(|g| g.name == "catalog-field")
        .unwrap();
    assert_eq!(
        field.replay.subscription,
        chase_sets_catalog_field_runner::REPLAY.subscription
    );
    assert_eq!(
        field.streams,
        chase_sets_catalog_field_runner::STREAM_PREFIXES
    );
    // So does the Catalog display template group.
    let template = shared::GROUPS
        .iter()
        .find(|g| g.name == "catalog-template")
        .unwrap();
    assert_eq!(
        template.replay.subscription,
        chase_sets_catalog_display_template_runner::REPLAY.subscription
    );
    assert_eq!(
        template.streams,
        chase_sets_catalog_display_template_runner::STREAM_PREFIXES
    );
    // So does the Catalog blueprint group.
    let blueprint = shared::GROUPS
        .iter()
        .find(|g| g.name == "blueprint")
        .unwrap();
    assert_eq!(
        blueprint.replay.subscription,
        chase_sets_catalog_blueprint_runner::REPLAY.subscription
    );
    assert_eq!(
        blueprint.streams,
        chase_sets_catalog_blueprint_runner::STREAM_PREFIXES
    );
    // So do the Catalog component, dimension, reference data, scope
    // registry, alias, product measures, admin detail page, catalog item and
    // product contents groups.
    for (name, subscription, streams) in [
        (
            "component",
            chase_sets_catalog_component_runner::REPLAY.subscription,
            chase_sets_catalog_component_runner::STREAM_PREFIXES,
        ),
        (
            "dimension",
            chase_sets_catalog_dimension_runner::REPLAY.subscription,
            chase_sets_catalog_dimension_runner::STREAM_PREFIXES,
        ),
        (
            "reference-data",
            chase_sets_catalog_reference_data_runner::REPLAY.subscription,
            chase_sets_catalog_reference_data_runner::STREAM_PREFIXES,
        ),
        (
            "scope-registry",
            chase_sets_catalog_scope_registry_runner::REPLAY.subscription,
            chase_sets_catalog_scope_registry_runner::STREAM_PREFIXES,
        ),
        (
            "admin-blueprint",
            chase_sets_catalog_admin_blueprint_runner::REPLAY.subscription,
            chase_sets_catalog_admin_blueprint_runner::STREAM_PREFIXES,
        ),
        (
            "admin-category",
            chase_sets_catalog_admin_category_runner::REPLAY.subscription,
            chase_sets_catalog_admin_category_runner::STREAM_PREFIXES,
        ),
        (
            "admin-component",
            chase_sets_catalog_admin_component_runner::REPLAY.subscription,
            chase_sets_catalog_admin_component_runner::STREAM_PREFIXES,
        ),
        // The Catalog admin item page group reads its own context.
        (
            "admin-item",
            chase_sets_catalog_admin_item_runner::REPLAY.subscription,
            chase_sets_catalog_admin_item_runner::STREAM_PREFIXES,
        ),
        // The Catalog source observation group reads its own context.
        (
            "source-observe",
            chase_sets_catalog_source_observation_runner::REPLAY.subscription,
            chase_sets_catalog_source_observation_runner::STREAM_PREFIXES,
        ),
        (
            "alias",
            chase_sets_catalog_alias_runner::REPLAY.subscription,
            chase_sets_catalog_alias_runner::STREAM_PREFIXES,
        ),
        (
            "measures",
            chase_sets_catalog_measures_runner::REPLAY.subscription,
            chase_sets_catalog_measures_runner::STREAM_PREFIXES,
        ),
        (
            "catalog-item",
            chase_sets_catalog_item_runner::REPLAY.subscription,
            chase_sets_catalog_item_runner::STREAM_PREFIXES,
        ),
        // The Customer Feedback CSAT invitation group reads its own context.
        (
            "csat-invitation",
            chase_sets_customer_feedback_csat_invitation_runner::REPLAY.subscription,
            chase_sets_customer_feedback_csat_invitation_runner::STREAM_PREFIXES,
        ),
        // The Settlement payout group reads its own context.
        (
            "payouts",
            chase_sets_settlement_payout_runner::REPLAY.subscription,
            chase_sets_settlement_payout_runner::STREAM_PREFIXES,
        ),
        // The Fulfillment shipment email group reads its own context.
        (
            "shipment-email",
            chase_sets_fulfillment_shipment_email_runner::REPLAY.subscription,
            chase_sets_fulfillment_shipment_email_runner::STREAM_PREFIXES,
        ),
        // The Settlement payout email group reads its own context.
        (
            "payout-email",
            chase_sets_settlement_payout_email_runner::REPLAY.subscription,
            chase_sets_settlement_payout_email_runner::STREAM_PREFIXES,
        ),
        // The Settlement wallet group reads its own context.
        (
            "wallets",
            chase_sets_settlement_wallet_runner::REPLAY.subscription,
            chase_sets_settlement_wallet_runner::STREAM_PREFIXES,
        ),
        // The Auth sign-in email group reads its own context.
        (
            "magic-link-email",
            chase_sets_auth_magic_link_email_runner::REPLAY.subscription,
            chase_sets_auth_magic_link_email_runner::STREAM_PREFIXES,
        ),
        // The Ordering order email group reads its own context.
        (
            "order-email",
            chase_sets_ordering_order_email_runner::REPLAY.subscription,
            chase_sets_ordering_order_email_runner::STREAM_PREFIXES,
        ),
        // The Payments refund group reads its own context.
        (
            "refunds",
            chase_sets_payments_refund_runner::REPLAY.subscription,
            chase_sets_payments_refund_runner::STREAM_PREFIXES,
        ),
        // The Settlement protection coverage group reads its own context.
        (
            "coverage",
            chase_sets_settlement_protection_coverage_runner::REPLAY.subscription,
            chase_sets_settlement_protection_coverage_runner::STREAM_PREFIXES,
        ),
        // The Payments wallet funding group reads its own context.
        (
            "wallet-funding",
            chase_sets_payments_wallet_funding_runner::REPLAY.subscription,
            chase_sets_payments_wallet_funding_runner::STREAM_PREFIXES,
        ),
        // The Customer Feedback CSAT analytics group reads its own context.
        (
            "csat-analytics",
            chase_sets_customer_feedback_csat_analytics_runner::REPLAY.subscription,
            chase_sets_customer_feedback_csat_analytics_runner::STREAM_PREFIXES,
        ),
        // The Payments payment email group reads its own context.
        (
            "payment-email",
            chase_sets_payments_payment_email_runner::REPLAY.subscription,
            chase_sets_payments_payment_email_runner::STREAM_PREFIXES,
        ),
        // The Payments refund email group reads its own context.
        (
            "refund-email",
            chase_sets_payments_refund_email_runner::REPLAY.subscription,
            chase_sets_payments_refund_email_runner::STREAM_PREFIXES,
        ),
        (
            "product-contents",
            chase_sets_catalog_product_contents_runner::REPLAY.subscription,
            chase_sets_catalog_product_contents_runner::STREAM_PREFIXES,
        ),
        // The Platform Operations platform feedback group reads its own context.
        (
            "ops-feedback",
            chase_sets_platform_feedback_runner::REPLAY.subscription,
            chase_sets_platform_feedback_runner::STREAM_PREFIXES,
        ),
        // The Support evidence cleanup locator group reads its own context.
        (
            "evidence-locator",
            chase_sets_support_cleanup_locator_runner::REPLAY.subscription,
            chase_sets_support_cleanup_locator_runner::STREAM_PREFIXES,
        ),
        // The Channels eBay setup group reads its own context.
        (
            "ebay-setup",
            chase_sets_channels_ebay_setup_runner::REPLAY.subscription,
            chase_sets_channels_ebay_setup_runner::STREAM_PREFIXES,
        ),
        // The Platform Operations support request page group reads its own context.
        (
            "support-page",
            chase_sets_support_request_page_runner::REPLAY.subscription,
            chase_sets_support_request_page_runner::STREAM_PREFIXES,
        ),
        // The Marketplace offer payment authorization group reads its own context.
        (
            "offer-payment",
            chase_sets_marketplace_offer_payment_authorization_runner::REPLAY.subscription,
            chase_sets_marketplace_offer_payment_authorization_runner::STREAM_PREFIXES,
        ),
        // The Identity founder claim group reads its own context.
        (
            "founder-claim",
            chase_sets_identity_founder_claim_runner::REPLAY.subscription,
            chase_sets_identity_founder_claim_runner::STREAM_PREFIXES,
        ),
        // The Payments payment page group reads its own context.
        (
            "payment-page",
            chase_sets_payments_payment_runner::REPLAY.subscription,
            chase_sets_payments_payment_runner::STREAM_PREFIXES,
        ),
        // The Marketplace managed offer group reads its own context.
        (
            "managed-offer",
            chase_sets_marketplace_managed_offer_runner::REPLAY.subscription,
            chase_sets_marketplace_managed_offer_runner::STREAM_PREFIXES,
        ),
        // The Marketplace offer group reads its own context.
        (
            "offer",
            chase_sets_marketplace_offer_runner::REPLAY.subscription,
            chase_sets_marketplace_offer_runner::STREAM_PREFIXES,
        ),
        // The Pricing recommendation group reads its own context.
        (
            "recommendation",
            chase_sets_pricing_recommendation_runner::REPLAY.subscription,
            chase_sets_pricing_recommendation_runner::STREAM_PREFIXES,
        ),
        // The Marketplace buyer offer policy group reads its own context.
        (
            "offer-policy",
            chase_sets_marketplace_offer_policy_runner::REPLAY.subscription,
            chase_sets_marketplace_offer_policy_runner::STREAM_PREFIXES,
        ),
        // The Marketplace review hold group reads its own context.
        (
            "review-hold",
            chase_sets_marketplace_review_hold_runner::REPLAY.subscription,
            chase_sets_marketplace_review_hold_runner::STREAM_PREFIXES,
        ),
        // The Marketplace review group reads its own context.
        (
            "review",
            chase_sets_marketplace_review_runner::REPLAY.subscription,
            chase_sets_marketplace_review_runner::STREAM_PREFIXES,
        ),
        // The Marketplace review notices read their own context.
        (
            "review-notice",
            chase_sets_marketplace_review_notice_runner::REPLAY.subscription,
            chase_sets_marketplace_review_notice_runner::STREAM_PREFIXES,
        ),
        // The Channels connection group reads its own context.
        (
            "channel-connect",
            chase_sets_channels_connection_runner::REPLAY.subscription,
            chase_sets_channels_connection_runner::STREAM_PREFIXES,
        ),
        // The Channels TCGplayer sync runs read their own context.
        (
            "sync-run",
            chase_sets_channels_sync_run_runner::REPLAY.subscription,
            chase_sets_channels_sync_run_runner::STREAM_PREFIXES,
        ),
        // The Fulfillment channel record group reads its own context.
        (
            "channel-record",
            chase_sets_fulfillment_channel_record_runner::REPLAY.subscription,
            chase_sets_fulfillment_channel_record_runner::STREAM_PREFIXES,
        ),
        // The Fulfillment shipment pages read their own context.
        (
            "shipment-page",
            chase_sets_fulfillment_shipment_page_runner::REPLAY.subscription,
            chase_sets_fulfillment_shipment_page_runner::STREAM_PREFIXES,
        ),
        // The Fulfillment return shipment pages read their own context.
        (
            "return-shipment",
            chase_sets_fulfillment_return_shipment_runner::REPLAY.subscription,
            chase_sets_fulfillment_return_shipment_runner::STREAM_PREFIXES,
        ),
        // The Customer Feedback case group reads its own context.
        (
            "feedback-case",
            chase_sets_customer_feedback_case_runner::REPLAY.subscription,
            chase_sets_customer_feedback_case_runner::STREAM_PREFIXES,
        ),
        // The Customer Feedback case attention group reads its own context.
        (
            "case-attention",
            chase_sets_customer_feedback_attention_runner::REPLAY.subscription,
            chase_sets_customer_feedback_attention_runner::STREAM_PREFIXES,
        ),
        // The Pricing Forecast Ledger group reads its own context.
        (
            "forecast-ledger",
            chase_sets_pricing_forecast_ledger_runner::REPLAY.subscription,
            chase_sets_pricing_forecast_ledger_runner::STREAM_PREFIXES,
        ),
        // The Pricing repricing evaluation group reads its own context.
        (
            "repricing-eval",
            chase_sets_pricing_repricing_evaluation_runner::REPLAY.subscription,
            chase_sets_pricing_repricing_evaluation_runner::STREAM_PREFIXES,
        ),
        // The Platform Operations support request email group reads its own
        // context's durable support. streams.
        (
            "support-email",
            chase_sets_support_request_email_runner::REPLAY.subscription,
            chase_sets_support_request_email_runner::STREAM_PREFIXES,
        ),
        // The Commercial Terms policy document group reads the policy kinds that
        // context decides, each by its own prefix.
        (
            "policy-terms",
            chase_sets_commercial_terms_policy_document_runner::REPLAY.subscription,
            &chase_sets_commercial_terms_policy_document_runner::STREAM_PREFIXES,
        ),
    ] {
        let group = shared::GROUPS.iter().find(|g| g.name == name).unwrap();
        assert_eq!(group.replay.subscription, subscription, "{name}");
        assert_eq!(group.streams, streams, "{name}");
    }
    // The review source groups select their group by value and attest the
    // replay that group's entry points run, so a name bound to the wrong group
    // fails here.
    {
        use chase_sets_marketplace_review_source_runner as review;
        for (name, replay) in [
            ("review-orders", &review::ORDER_REPLAY),
            ("review-ships", &review::SHIPMENT_REPLAY),
            ("review-support", &review::SUPPORT_REPLAY),
        ] {
            let group = shared::GROUPS.iter().find(|g| g.name == name).unwrap();
            assert_eq!(group.replay.subscription, replay.subscription, "{name}");
            assert_eq!(group.replay.checkpoint, replay.checkpoint, "{name}");
            assert_eq!(group.replay.source, replay.source, "{name}");
            assert_eq!(group.replay.target, "marketplace", "{name}");
            assert!(group.streams.is_empty(), "{name}");
            assert!(!group.indexing, "{name}");
        }
    }
    // The Channels publication facts groups select their group by value too, and
    // read another context's facts, or Channels' own, by event type.
    {
        use chase_sets_channel_publication_facts_runner as facts;
        for (name, replay, source) in [
            ("channel-catalog", &facts::CATALOG_REPLAY, "catalog"),
            ("channel-stock", &facts::INVENTORY_REPLAY, "inventory"),
            ("channel-listing", &facts::MARKETPLACE_REPLAY, "marketplace"),
            ("channel-state", &facts::STATE_REPLAY, "channels"),
        ] {
            let group = shared::GROUPS.iter().find(|g| g.name == name).unwrap();
            assert_eq!(group.replay.subscription, replay.subscription, "{name}");
            assert_eq!(group.replay.checkpoint, replay.checkpoint, "{name}");
            assert_eq!(group.replay.source, source, "{name}");
            assert_eq!(group.replay.target, "channels", "{name}");
            assert!(group.streams.is_empty(), "{name}");
        }
    }
    for bad in ["", "-a", "a-", "a--b", "A", "a_b", "a.b", &"a".repeat(17)] {
        assert!(!shared::valid_name(bad), "{bad}");
    }
}

#[cfg(unix)]
const ALLOCATION_SOCKET: &str = "/private/allocation.sock";
#[cfg(windows)]
const ALLOCATION_SOCKET: &str = r"\\.\pipe\chase-sets-test-allocation";

/// A host with the allocation on and the picker off: four targets with
/// distinct roles and schemas, with `edits` set or removed. The marker renames
/// every database to the category fixture's.
fn allocation_config(edits: &[(&str, Option<&str>)], marker: bool) -> Option<config::Config> {
    config::Config::load(|s| {
        if let Some((_, value)) = edits.iter().find(|(key, _)| *key == s) {
            return value.map(String::from);
        }
        if s == "DISCOVERY_CATEGORY_SOCKET" {
            return Some(CATEGORY_SOCKET.into());
        }
        if s == "NATIVE_HOST_ALLOCATION_SOCKET" {
            return Some(ALLOCATION_SOCKET.into());
        }
        if s == "DISCOVERY_CATEGORY_MARKER" {
            return marker.then(|| "a".repeat(64));
        }
        let (group, key) = s.strip_prefix("DISCOVERY_CATEGORY_")?.split_once('_')?;
        // No picker or other group: only the allocation's Inventory joins Catalog, Discovery and control.
        if !["CATALOG", "DISCOVERY", "CONTROL", "INVENTORY"].contains(&group) {
            return None;
        }
        let name = group.to_ascii_lowercase();
        let database = if marker {
            "category_runner_parity".into()
        } else {
            format!("{name}_db")
        };
        Some(match key {
            "URL" => format!("postgresql://{name}_role:fixture@localhost:5433/{database}"),
            "ROLE" => format!("{name}_role"),
            "DATABASE" => database,
            "SCHEMA" => name,
            _ => return None,
        })
    })
}

#[test]
fn the_allocation_socket_and_its_inventory_binding_come_together() {
    let on = allocation_config(&[], false).unwrap();
    let group = allocation_group();
    assert_eq!(on.shared_socket("allocation"), Some(ALLOCATION_SOCKET));
    assert!(on.picker.is_none() && on.search.is_none());
    // Inventory is read and written under the Inventory role and the lease held
    // on control under its own.
    let endpoints = on.shared_endpoints(group).unwrap();
    assert_eq!(
        [&endpoints.source, &endpoints.target, &endpoints.control].map(|e| (
            e.role,
            e.database,
            e.schema,
            e.database_comment
        )),
        [
            ("inventory_role", "inventory_db", "inventory", None),
            ("inventory_role", "inventory_db", "inventory", None),
            ("control_role", "control_db", "control", None),
        ]
    );
    assert_eq!(
        on.shared_binding(group).unwrap(),
        "inventory=inventory_db.inventory.inventory_role@localhost:5433 \
         control=control_db.control.control_role@localhost:5433"
    );
    // The category binding is unchanged by the allocation.
    assert!(
        on.binding()
            .starts_with("catalog=catalog_db.catalog.catalog_role@")
    );
    const KEYS: [&str; 4] = [
        "DISCOVERY_CATEGORY_INVENTORY_URL",
        "DISCOVERY_CATEGORY_INVENTORY_ROLE",
        "DISCOVERY_CATEGORY_INVENTORY_DATABASE",
        "DISCOVERY_CATEGORY_INVENTORY_SCHEMA",
    ];
    // Neither is the category host alone.
    let off = KEYS.map(|key| (key, None));
    let mut neither = off.to_vec();
    neither.push(("NATIVE_HOST_ALLOCATION_SOCKET", None));
    let alone = allocation_config(&neither, false).unwrap();
    assert!(alone.shared.is_empty());
    assert!(alone.shared_binding(group).is_none());
    assert!(alone.shared_endpoints(group).is_none());
    // One without the other, or a partial binding, is refused.
    assert!(allocation_config(&off, false).is_none());
    for key in KEYS {
        assert!(allocation_config(&[(key, None)], false).is_none(), "{key}");
        let mut partial: Vec<_> = KEYS
            .iter()
            .filter(|other| **other != key)
            .map(|other| (*other, None))
            .collect();
        partial.push(("NATIVE_HOST_ALLOCATION_SOCKET", None));
        assert!(allocation_config(&partial, false).is_none(), "{key}");
    }
    // Beside search and the picker, each on its own socket and binding.
    let others = [
        ("DISCOVERY_SEARCH_SOCKET", Some(SEARCH_SOCKET)),
        ("DISCOVERY_SEARCH_ALIASES", Some("on")),
        ("DISCOVERY_PICKER_SOCKET", Some(PICKER_SOCKET)),
        (
            "DISCOVERY_CATEGORY_COLLECTIONS_URL",
            Some("postgresql://collections_role:fixture@localhost:5433/collections_db"),
        ),
        (
            "DISCOVERY_CATEGORY_COLLECTIONS_ROLE",
            Some("collections_role"),
        ),
        (
            "DISCOVERY_CATEGORY_COLLECTIONS_DATABASE",
            Some("collections_db"),
        ),
        ("DISCOVERY_CATEGORY_COLLECTIONS_SCHEMA", Some("collections")),
    ];
    let all = allocation_config(&others, false).unwrap();
    assert_eq!(all.search.as_ref().unwrap().socket, SEARCH_SOCKET);
    assert_eq!(all.picker.as_ref().unwrap().socket, PICKER_SOCKET);
    assert_eq!(all.shared_socket("allocation"), Some(ALLOCATION_SOCKET));
    for edits in [
        // Inventory shares a role, or a database and schema, with another target.
        &[
            ("DISCOVERY_CATEGORY_INVENTORY_ROLE", Some("control_role")),
            (
                "DISCOVERY_CATEGORY_INVENTORY_URL",
                Some("postgresql://control_role:fixture@localhost:5433/inventory_db"),
            ),
        ][..],
        &[
            (
                "DISCOVERY_CATEGORY_INVENTORY_DATABASE",
                Some("discovery_db"),
            ),
            ("DISCOVERY_CATEGORY_INVENTORY_SCHEMA", Some("discovery")),
            (
                "DISCOVERY_CATEGORY_INVENTORY_URL",
                Some("postgresql://inventory_role:fixture@localhost:5433/discovery_db"),
            ),
        ],
        // The URL disagrees with the role it must carry.
        &[(
            "DISCOVERY_CATEGORY_INVENTORY_URL",
            Some("postgresql://catalog_role:fixture@localhost:5433/inventory_db"),
        )],
        // The allocation socket is another service's, or not a private endpoint.
        &[("NATIVE_HOST_ALLOCATION_SOCKET", Some(CATEGORY_SOCKET))],
        &[
            ("DISCOVERY_SEARCH_SOCKET", Some(SEARCH_SOCKET)),
            ("DISCOVERY_SEARCH_ALIASES", Some("on")),
            ("NATIVE_HOST_ALLOCATION_SOCKET", Some(SEARCH_SOCKET)),
        ],
        &[("NATIVE_HOST_ALLOCATION_SOCKET", Some("relative.sock"))],
    ] {
        assert!(allocation_config(edits, false).is_none(), "{edits:?}");
    }
    let mut on_picker_socket = others.to_vec();
    on_picker_socket.push(("NATIVE_HOST_ALLOCATION_SOCKET", Some(PICKER_SOCKET)));
    assert!(allocation_config(&on_picker_socket, false).is_none());
    // The parity marker binds the category fixture's database only.
    assert!(allocation_config(&neither, true).is_some());
    assert!(allocation_config(&[], true).is_none());
}

#[test]
fn each_multi_source_group_binds_its_runners_subscriptions_in_run_order() {
    use chase_sets_projection_runner::Replay;
    fn group(name: &str) -> &'static shared::MultiGroup {
        shared::MULTI_GROUPS
            .iter()
            .find(|group| group.name == name)
            .unwrap()
    }
    fn members(name: &str) -> Vec<(&'static str, &'static str, u32)> {
        group(name)
            .members
            .iter()
            .map(|m| (m.replay.source, m.replay.checkpoint, m.order))
            .collect()
    }
    fn expect(replays: &[(&'static Replay, u32)]) -> Vec<(&'static str, &'static str, u32)> {
        replays
            .iter()
            .map(|(r, order)| (r.source, r.checkpoint, *order))
            .collect()
    }
    use chase_sets_checkout_listing_options_runner as options;
    use chase_sets_checkout_sell_list_runner as sell_list;
    use chase_sets_checkout_seller_accounts_runner as seller;
    use chase_sets_payments_account_risk_runner as risk;
    use chase_sets_settlement_support_hold_runner as hold;
    assert_eq!(
        members("seller-accounts"),
        expect(&[
            (&seller::IDENTITY, seller::ORDER),
            (&seller::MARKETPLACE, seller::ORDER)
        ])
    );
    assert_eq!(
        members("sell-list"),
        expect(&[
            (&sell_list::CHECKOUT, sell_list::CHECKOUT_ORDER),
            (&sell_list::MARKETPLACE, sell_list::MARKETPLACE_ORDER),
            (&sell_list::SETTLEMENT, sell_list::SETTLEMENT_ORDER),
        ])
    );
    assert_eq!(
        members("listing-options"),
        expect(&[
            (&options::CATALOG, options::CATALOG_ORDER),
            (&options::MARKETPLACE, options::MARKETPLACE_ORDER),
            (&options::ORDERING, options::ORDERING_ORDER),
        ])
    );
    assert_eq!(
        members("payments-risk"),
        expect(&[
            (&risk::SETTLEMENT, risk::SETTLEMENT_ORDER),
            (&risk::PAYMENTS, risk::PAYMENTS_ORDER),
        ])
    );
    // Support's source is Platform Operations; the incumbent runs it last.
    assert_eq!(
        members("support-hold"),
        expect(&[
            (&hold::PAYMENTS, hold::PAYMENTS_ORDER),
            (&hold::SETTLEMENT, hold::SETTLEMENT_ORDER),
            (&hold::SUPPORT, hold::SUPPORT_ORDER),
        ])
    );
    assert_eq!(hold::SUPPORT.source, "platform-operations");
    use chase_sets_settlement_support_hold_release_runner as release;
    assert_eq!(
        members("hold-release"),
        expect(&[
            (&release::PAYMENTS, release::PAYMENTS_ORDER),
            (&release::SETTLEMENT, release::SETTLEMENT_ORDER),
            (&release::SUPPORT, release::SUPPORT_ORDER),
        ])
    );
    use chase_sets_discovery_market_projection_runner as market;
    assert_eq!(
        members("market"),
        expect(&[
            (&market::IDENTITY, market::IDENTITY_ORDER),
            (&market::CATALOG, market::CATALOG_ORDER),
            (&market::INVENTORY, market::INVENTORY_ORDER),
            (&market::CHECKOUT, market::CHECKOUT_ORDER),
            (&market::MARKETPLACE, market::MARKETPLACE_ORDER),
            (&market::ORDERING, market::ORDERING_ORDER),
        ])
    );
    use chase_sets_pricing_shipping_evidence_runner as evidence;
    assert_eq!(
        members("ship-evidence"),
        expect(&[
            (&evidence::ORDERING, evidence::ORDERING_ORDER),
            (&evidence::PAYMENTS, evidence::PAYMENTS_ORDER),
            (&evidence::FULFILLMENT, evidence::FULFILLMENT_ORDER),
        ])
    );
    use chase_sets_public_doc_review_runner as doc_review;
    assert_eq!(
        members("doc-review"),
        expect(&[
            (&doc_review::POLICIES, doc_review::POLICIES_ORDER),
            (&doc_review::REVIEWS, doc_review::REVIEWS_ORDER),
        ])
    );
    use chase_sets_collections_saved_list_valuation_runner as valuation;
    assert_eq!(
        members("list-valuation"),
        expect(&[
            (&valuation::LISTS, valuation::LISTS_ORDER),
            (&valuation::ESTIMATES, valuation::ESTIMATES_ORDER),
        ])
    );
    use chase_sets_ordering_review_opportunity_runner as opportunity;
    assert_eq!(
        members("review-opp"),
        expect(&[
            (&opportunity::ORDERING, opportunity::ORDERING_ORDER),
            (&opportunity::FULFILLMENT, opportunity::FULFILLMENT_ORDER),
            (&opportunity::SUPPORT, opportunity::SUPPORT_ORDER),
            (&opportunity::MARKETPLACE, opportunity::MARKETPLACE_ORDER),
        ])
    );
    assert_eq!(opportunity::SUPPORT.source, "platform-operations");
    use chase_sets_ordering_money_timeline_runner as money;
    assert_eq!(
        members("money-timeline"),
        expect(&[
            (&money::PAYMENTS, money::PAYMENTS_ORDER),
            (&money::SUPPORT, money::SUPPORT_ORDER),
            (&money::SETTLEMENT, money::SETTLEMENT_ORDER),
        ])
    );
    assert_eq!(money::SUPPORT.source, "platform-operations");
    use chase_sets_risk_alert_runner as alerts;
    assert_eq!(
        members("risk-alert"),
        expect(&[
            (&alerts::ACCOUNTS, alerts::ACCOUNTS_ORDER),
            (&alerts::MARKETPLACE, alerts::MARKETPLACE_ORDER),
            (&alerts::PAYMENTS, alerts::PAYMENTS_ORDER),
            (&alerts::ACTIONS, alerts::ACTIONS_ORDER),
        ])
    );
    assert_eq!(alerts::ACTIONS.source, "platform-operations");
    use chase_sets_reported_content_runner as reported;
    assert_eq!(
        members("reported-content"),
        expect(&[
            (&reported::PROFILES, reported::PROFILES_ORDER),
            (&reported::MARKETPLACE, reported::MARKETPLACE_ORDER),
            (&reported::OPERATORS, reported::OPERATORS_ORDER),
        ])
    );
    assert_eq!(reported::OPERATORS.source, "platform-operations");
    use chase_sets_account_appeal_interest_runner as appeals;
    assert_eq!(
        members("appeal-interest"),
        expect(&[
            (&appeals::ACCOUNTS, appeals::ACCOUNTS_ORDER),
            (&appeals::LISTINGS, appeals::LISTINGS_ORDER),
        ])
    );
    use chase_sets_seller_compliance_sales_runner as compliance;
    assert_eq!(
        members("compliance-sales"),
        expect(&[
            (&compliance::ORDERS, compliance::ORDERS_ORDER),
            (&compliance::PAYMENTS, compliance::PAYMENTS_ORDER),
        ])
    );
    use chase_sets_public_presence_waitlist_email_runner as waitlist_email;
    assert_eq!(
        members("waitlist-email"),
        expect(&[
            (&waitlist_email::SIGNUPS, waitlist_email::SIGNUPS_ORDER),
            (&waitlist_email::ACCOUNTS, waitlist_email::ACCOUNTS_ORDER),
        ])
    );
    use chase_sets_marketplace_account_page_runner as account_page;
    assert_eq!(
        members("account-page"),
        expect(&[
            (&account_page::IDENTITY, account_page::IDENTITY_ORDER),
            (&account_page::MARKETPLACE, account_page::MARKETPLACE_ORDER),
        ])
    );
    use chase_sets_ordering_marketplace_supply_runner as listing_supply;
    assert_eq!(
        members("listing-supply"),
        expect(&[
            (
                &listing_supply::MARKETPLACE,
                listing_supply::MARKETPLACE_ORDER
            ),
            (&listing_supply::CATALOG, listing_supply::CATALOG_ORDER),
        ])
    );
    use chase_sets_settlement_account_risk_runner as settle_risk;
    assert_eq!(
        members("settle-risk"),
        expect(&[
            (&settle_risk::IDENTITY, settle_risk::IDENTITY_ORDER),
            (&settle_risk::MARKETPLACE, settle_risk::MARKETPLACE_ORDER),
            (&settle_risk::PAYMENTS, settle_risk::PAYMENTS_ORDER),
            (&settle_risk::SETTLEMENT, settle_risk::SETTLEMENT_ORDER),
        ])
    );
    use chase_sets_marketplace_listing_runner as listing_page;
    assert_eq!(
        members("listing-page"),
        expect(&[
            (&listing_page::CATALOG, listing_page::CATALOG_ORDER),
            (&listing_page::MARKETPLACE, listing_page::MARKETPLACE_ORDER),
        ])
    );
    use chase_sets_pricing_market_trades_runner as trades;
    assert_eq!(
        members("market-trades"),
        expect(&[
            (&trades::ORDERING, trades::ORDERING_ORDER),
            (&trades::FULFILLMENT, trades::FULFILLMENT_ORDER),
            (&trades::IDENTITY, trades::IDENTITY_ORDER),
            (&trades::PAYMENTS, trades::PAYMENTS_ORDER),
            (&trades::AUTHENTICITY, trades::AUTHENTICITY_ORDER),
            (&trades::SETTLEMENT, trades::SETTLEMENT_ORDER),
        ])
    );
    use chase_sets_notification_source_facts_runner as notices;
    assert_eq!(
        members("notice-facts"),
        expect(&[
            (&notices::ORDERING, notices::ORDERING_ORDER),
            (&notices::FULFILLMENT, notices::FULFILLMENT_ORDER),
            (&notices::INVENTORY, notices::INVENTORY_ORDER),
            (&notices::SETTLEMENT, notices::SETTLEMENT_ORDER),
            (&notices::MARKETPLACE, notices::MARKETPLACE_ORDER),
            (
                &notices::CUSTOMER_FEEDBACK,
                notices::CUSTOMER_FEEDBACK_ORDER
            ),
            (
                &notices::PLATFORM_OPERATIONS,
                notices::PLATFORM_OPERATIONS_ORDER
            ),
            (&notices::PRICING, notices::PRICING_ORDER),
        ])
    );
    // The agent order webhook group and the seller market evidence group each
    // register their runner's own subscriptions.
    use chase_sets_auth_agent_order_webhook_runner as webhooks;
    use chase_sets_pricing_seller_market_evidence_runner as captures;
    assert_eq!(
        members("order-webhook"),
        expect(&webhooks::REPLAYS.each_ref().map(|(r, order)| (r, *order)))
    );
    assert_eq!(
        members("seller-evidence"),
        expect(&captures::REPLAYS.each_ref().map(|(r, order)| (r, *order)))
    );
    use chase_sets_payments_refund_effect_runner as refund_effects;
    assert_eq!(
        members("cancel-refund"),
        expect(&[
            (
                &refund_effects::CANCELLED_REPLAY,
                refund_effects::CANCELLED_ORDER
            ),
            (
                &refund_effects::CAPTURED_REPLAY,
                refund_effects::CAPTURED_ORDER
            ),
        ])
    );
    assert_eq!(
        members("support-refund"),
        expect(&[
            (
                &refund_effects::REQUESTS_REPLAY,
                refund_effects::REQUESTS_ORDER
            ),
            (&refund_effects::LABELS_REPLAY, refund_effects::LABELS_ORDER),
        ])
    );
    // Only the waitlist-email and account-page subscriptions declare stream prefixes.
    for group in shared::MULTI_GROUPS {
        let streams: Vec<_> = group.members.iter().map(|m| m.streams).collect();
        if group.name == "waitlist-email" {
            assert_eq!(
                streams,
                [
                    waitlist_email::SIGNUP_STREAM_PREFIXES,
                    waitlist_email::ACCOUNT_STREAM_PREFIXES
                ]
            );
        } else if group.name == "account-page" {
            assert_eq!(
                streams,
                [&[][..], account_page::MARKETPLACE_STREAM_PREFIXES]
            );
        } else {
            assert!(streams.iter().all(|s| s.is_empty()), "{}", group.name);
        }
    }
    // Only the market group reads the indexing decision.
    assert_eq!(
        shared::MULTI_GROUPS
            .iter()
            .filter(|group| group.indexing)
            .map(|group| group.name)
            .collect::<Vec<_>>(),
        ["market"]
    );
    assert_eq!(
        shared::indexing_variable("market"),
        "NATIVE_HOST_MARKET_INDEXING"
    );
    // Each runs its members in strictly the order the worker's group sorts them:
    // by manifest order, then by source.
    for group in shared::MULTI_GROUPS {
        assert!(
            group
                .members
                .windows(2)
                .all(|w| (w[0].order, w[0].replay.source) < (w[1].order, w[1].replay.source)),
            "{}",
            group.name
        );
    }
}

#[cfg(unix)]
const FEED_ROW_SOCKET: &str = "/private/feed-row.sock";
#[cfg(windows)]
const FEED_ROW_SOCKET: &str = r"\\.\pipe\chase-sets-test-feed-row";

/// A host with the Google Shopping feed-row group on and its indexing decision.
/// It reads Catalog and writes Discovery, both of which every host binds.
fn feed_row_config(edits: &[(&str, Option<&str>)]) -> Option<config::Config> {
    config::Config::load(|s| {
        if let Some((_, value)) = edits.iter().find(|(key, _)| *key == s) {
            return value.map(String::from);
        }
        match s {
            "DISCOVERY_CATEGORY_SOCKET" => return Some(CATEGORY_SOCKET.into()),
            "NATIVE_HOST_FEED_ROW_SOCKET" => return Some(FEED_ROW_SOCKET.into()),
            "NATIVE_HOST_FEED_ROW_INDEXING" => return Some("on".into()),
            _ => {}
        }
        let (group, key) = s.strip_prefix("DISCOVERY_CATEGORY_")?.split_once('_')?;
        if !["CATALOG", "DISCOVERY", "CONTROL"].contains(&group) {
            return None;
        }
        let name = group.to_ascii_lowercase();
        Some(match key {
            "URL" => format!("postgresql://{name}_role:fixture@localhost:5433/{name}_db"),
            "ROLE" => format!("{name}_role"),
            "DATABASE" => format!("{name}_db"),
            "SCHEMA" => name,
            _ => return None,
        })
    })
}

#[test]
fn the_feed_row_group_comes_with_its_indexing_decision_and_attests_it() {
    use chase_sets_discovery_feed_row_runner as runner;
    // Of the single-source groups, only the feed-row group reads the decision.
    assert_eq!(
        shared::GROUPS
            .iter()
            .filter(|group| group.indexing)
            .map(|group| group.name)
            .collect::<Vec<_>>(),
        ["feed-row"]
    );
    let group = shared::GROUPS
        .iter()
        .find(|group| group.name == "feed-row")
        .unwrap();
    assert_eq!(group.replay.subscription, runner::REPLAY.subscription);
    assert_eq!(group.replay.checkpoint, runner::KEY);
    assert!(group.streams.is_empty());
    assert_eq!(
        shared::indexing_variable(group.name),
        "NATIVE_HOST_FEED_ROW_INDEXING"
    );
    let on = feed_row_config(&[]).unwrap();
    assert_eq!(on.shared_socket("feed-row"), Some(FEED_ROW_SOCKET));
    assert!(on.shared.iter().all(|s| s.indexing));
    let off = feed_row_config(&[("NATIVE_HOST_FEED_ROW_INDEXING", Some("off"))]).unwrap();
    assert!(off.shared.iter().all(|s| !s.indexing));
    // The decision is `on` or `off` and comes with the socket only; a group
    // that does not read it refuses one.
    for value in ["On", "", "true", " on"] {
        assert!(
            feed_row_config(&[("NATIVE_HOST_FEED_ROW_INDEXING", Some(value))]).is_none(),
            "{value:?}"
        );
    }
    assert!(feed_row_config(&[("NATIVE_HOST_FEED_ROW_INDEXING", None)]).is_none());
    assert!(feed_row_config(&[("NATIVE_HOST_FEED_ROW_SOCKET", None)]).is_none());
    assert!(allocation_config(&[("NATIVE_HOST_ALLOCATION_INDEXING", Some("on"))], false).is_none());
    // The fingerprint attests the decision after the events, before the
    // bindings: Catalog, Discovery and control.
    assert_eq!(shared_setting(group, true).unwrap(), "indexing=on ");
    assert_eq!(shared_setting(group, false).unwrap(), "indexing=off ");
    assert_eq!(
        shared_setting(allocation_group(), true).unwrap(),
        streams_setting(allocation_group().streams).unwrap()
    );
    let binding = on.shared_binding(group).unwrap();
    assert_eq!(
        binding,
        ["catalog", "discovery", "control"]
            .map(|name| format!("{name}={name}_db.{name}.{name}_role@localhost:5433"))
            .join(" ")
    );
    let line = fingerprint(
        "build-1",
        group.replay,
        &shared_setting(group, true).unwrap(),
        &binding,
    )
    .unwrap();
    assert!(line.starts_with(
        "fingerprint v1 build=build-1 source=catalog target=discovery \
         subscription=discovery.catalog-google-shopping-feed-row-projection@2 \
         projection=discovery-google-shopping-feed-row-projection@1 \
         checkpoint=discovery-google-shopping-feed-row-projection:catalog:v2 \
         lease=projection-group:discovery.discovery-google-shopping-feed-row-projection \
         events="
    ));
    assert!(line.ends_with(&format!(" indexing=on {binding}\n")));
    assert!(line.len() <= FINGERPRINT_LIMIT);
}

#[cfg(unix)]
const SUPPORT_CANCEL_SOCKET: &str = "/private/support-cancel.sock";
#[cfg(windows)]
const SUPPORT_CANCEL_SOCKET: &str = r"\\.\pipe\chase-sets-test-support-cancel";

/// A host with the Ordering support cancellation reaction on and its appends
/// notifying the wake relay. It reads Platform Operations and appends to Ordering.
fn support_cancel_config(edits: &[(&str, Option<&str>)]) -> Option<config::Config> {
    config::Config::load(|s| {
        if let Some((_, value)) = edits.iter().find(|(key, _)| *key == s) {
            return value.map(String::from);
        }
        match s {
            "DISCOVERY_CATEGORY_SOCKET" => return Some(CATEGORY_SOCKET.into()),
            "NATIVE_HOST_SUPPORT_CANCEL_SOCKET" => return Some(SUPPORT_CANCEL_SOCKET.into()),
            "NATIVE_HOST_SUPPORT_CANCEL_WAKES" => return Some("on".into()),
            _ => {}
        }
        let rest = s.strip_prefix("DISCOVERY_CATEGORY_")?;
        let (group, key) = rest.rsplit_once('_')?;
        if ![
            "CATALOG",
            "DISCOVERY",
            "CONTROL",
            "PLATFORM_OPERATIONS",
            "ORDERING",
        ]
        .contains(&group)
        {
            return None;
        }
        let name = group.to_ascii_lowercase();
        Some(match key {
            "URL" => format!("postgresql://{name}_role:fixture@localhost:5433/{name}_db"),
            "ROLE" => format!("{name}_role"),
            "DATABASE" => format!("{name}_db"),
            "SCHEMA" => name,
            _ => return None,
        })
    })
}

#[test]
fn a_reaction_comes_with_its_wake_decision_and_attests_that_it_is_one() {
    use chase_sets_ordering_support_cancellation_runner as runner;
    assert_eq!(
        shared::GROUPS
            .iter()
            .filter(|group| group.reaction)
            .map(|group| group.name)
            .collect::<Vec<_>>(),
        [
            "support-cancel",
            "hold-reaction",
            "scoring-reaction",
            "moderate-review",
            "moderate-listing",
            "moderate-profile",
            "evidence-erasure",
            "founders-window",
            "founder-number",
            "case-opening",
            "case-delivery",
            "reserve-outcome",
            "payment-capture",
            "offer-accept",
            "offer-batch-end",
            "offer-work",
            "channel-sold",
            "collision-case",
            "measure-publish",
            "instrument-check",
            "account-closure",
            "dispute-submit"
        ]
    );
    let group = shared::GROUPS.iter().find(|g| g.reaction).unwrap();
    assert_eq!(group.replay.subscription, runner::REPLAY.subscription);
    assert_eq!(group.replay.checkpoint, runner::CHECKPOINT);
    assert!(group.streams.is_empty() && !group.indexing);
    assert_eq!(
        shared::wakes_variable(group.name),
        "NATIVE_HOST_SUPPORT_CANCEL_WAKES"
    );
    let on = support_cancel_config(&[]).unwrap();
    assert_eq!(
        on.shared_socket("support-cancel"),
        Some(SUPPORT_CANCEL_SOCKET)
    );
    assert_eq!(on.commit_wakes(), ["ordering"]);
    let off = support_cancel_config(&[("NATIVE_HOST_SUPPORT_CANCEL_WAKES", Some("off"))]).unwrap();
    assert_eq!(
        off.shared_socket("support-cancel"),
        Some(SUPPORT_CANCEL_SOCKET)
    );
    assert!(off.commit_wakes().is_empty());
    // The decision is `on` or `off` and comes with the socket only; a group
    // that is not a reaction refuses one.
    for value in ["On", "", "true", " on"] {
        assert!(
            support_cancel_config(&[("NATIVE_HOST_SUPPORT_CANCEL_WAKES", Some(value))]).is_none(),
            "{value:?}"
        );
    }
    assert!(support_cancel_config(&[("NATIVE_HOST_SUPPORT_CANCEL_WAKES", None)]).is_none());
    assert!(support_cancel_config(&[("NATIVE_HOST_SUPPORT_CANCEL_SOCKET", None)]).is_none());
    assert!(allocation_config(&[("NATIVE_HOST_ALLOCATION_WAKES", Some("on"))], false).is_none());
    assert!(
        allocation_config(&[], false)
            .unwrap()
            .commit_wakes()
            .is_empty()
    );
    // The worker's test pins the same line. The wake decision is not in it: it
    // changes when a consumer hears of an event, never what is stored.
    let setting = shared_setting(group, true).unwrap();
    assert_eq!(setting, "handler=reaction ");
    let binding = on.shared_binding(group).unwrap();
    assert_eq!(off.shared_binding(group).as_deref(), Some(&*binding));
    assert_eq!(
        fingerprint("build-1", group.replay, &setting, &binding).unwrap(),
        "fingerprint v1 build=build-1 source=platform-operations target=ordering \
         subscription=ordering.support-cancellation@1 \
         projection=ordering-support-cancellation@1 \
         checkpoint=ordering-support-cancellation:platform-operations:v1 \
         lease=projection-group:ordering.ordering-support-cancellation \
         events=support.support-request.resolved handler=reaction \
         platform-operations=platform_operations_db.platform_operations.platform_operations_role@localhost:5433 \
         ordering=ordering_db.ordering.ordering_role@localhost:5433 \
         control=control_db.control.control_role@localhost:5433\n"
    );
}

/// Each reaction registers its own subscription, and its wake decision is its
/// target's.
#[test]
fn each_reaction_selects_its_own_subscription_and_wakes_its_target() {
    use chase_sets_catalog_measure_resolution_runner as measures;
    use chase_sets_channel_account_closure_runner as closures;
    use chase_sets_channel_market_evidence_erasure_runner as erasure;
    use chase_sets_commercial_terms_founders_window_runner as founders;
    use chase_sets_customer_feedback_case_reaction_runner as cases;
    use chase_sets_identity_founder_number_runner as numbers;
    use chase_sets_identity_profile_redaction_runner as profiles;
    use chase_sets_marketplace_listing_moderation_runner as listings;
    use chase_sets_marketplace_listing_quantity_runner as quantities;
    use chase_sets_marketplace_managed_offer_request_runner as offers;
    use chase_sets_marketplace_payment_instrument_runner as instruments;
    use chase_sets_marketplace_review_moderation_runner as moderation;
    use chase_sets_marketplace_review_support_runner as runner;
    use chase_sets_ordering_offer_acceptance_runner as accepted;
    use chase_sets_ordering_order_outcome_runner as orders;
    use chase_sets_payments_dispute_submission_runner as disputes;
    use chase_sets_support_hold_collision_runner as collisions;
    const OPERATIONS: &str = "PLATFORM_OPERATIONS";
    for (name, source, target, replay) in [
        (
            "hold-reaction",
            OPERATIONS,
            "marketplace",
            &runner::HOLD_REPLAY,
        ),
        (
            "scoring-reaction",
            OPERATIONS,
            "marketplace",
            &runner::SCORING_REPLAY,
        ),
        (
            "moderate-review",
            OPERATIONS,
            "marketplace",
            &moderation::REPLAY,
        ),
        (
            "moderate-listing",
            OPERATIONS,
            "marketplace",
            &listings::REPLAY,
        ),
        (
            "moderate-profile",
            OPERATIONS,
            "identity",
            &profiles::REPLAY,
        ),
        ("evidence-erasure", "IDENTITY", "channels", &erasure::REPLAY),
        (
            "founders-window",
            "IDENTITY",
            "commercial-terms",
            &founders::REPLAY,
        ),
        (
            "founder-number",
            "MARKETPLACE",
            "identity",
            &numbers::REPLAY,
        ),
        (
            "case-opening",
            "CUSTOMER_FEEDBACK",
            "customer-feedback",
            &cases::OPENING_REPLAY,
        ),
        (
            "case-delivery",
            "NOTIFICATIONS",
            "customer-feedback",
            &cases::DELIVERY_REPLAY,
        ),
        (
            "reserve-outcome",
            "INVENTORY",
            "ordering",
            &orders::RESERVATION_REPLAY,
        ),
        (
            "payment-capture",
            "PAYMENTS",
            "ordering",
            &orders::PAYMENT_REPLAY,
        ),
        ("offer-accept", "MARKETPLACE", "ordering", &accepted::REPLAY),
        (
            "offer-batch-end",
            "CHECKOUT",
            "ordering",
            &accepted::ENDED_REPLAY,
        ),
        ("offer-work", "PRICING", "marketplace", &offers::REPLAY),
        (
            "channel-sold",
            "INVENTORY",
            "marketplace",
            &quantities::REPLAY,
        ),
        (
            "collision-case",
            "INVENTORY",
            "platform-operations",
            &collisions::REPLAY,
        ),
        ("measure-publish", "CATALOG", "catalog", &measures::REPLAY),
        (
            "instrument-check",
            "MARKETPLACE",
            "marketplace",
            &instruments::CHECK_REPLAY,
        ),
        ("account-closure", "IDENTITY", "channels", &closures::REPLAY),
        ("dispute-submit", "PAYMENTS", "payments", &disputes::REPLAY),
    ] {
        let group = shared::GROUPS.iter().find(|g| g.name == name).unwrap();
        let variable = |context: &str| context.to_ascii_uppercase().replace('-', "_");
        // The contexts its deferred work writes too.
        let further: Vec<_> = group.further().collect();
        let expected: &[&str] = match name {
            "account-closure" => &["marketplace", "auth"],
            _ => &[],
        };
        assert_eq!(further, expected, "{name}");
        let owned: Vec<_> = further
            .iter()
            .chain([&target])
            .map(|c| variable(c))
            .collect();
        let contexts: Vec<_> = owned.iter().map(String::as_str).chain([source]).collect();
        let contexts = &contexts[..];
        assert_eq!(group.replay.subscription, replay.subscription);
        assert_eq!(group.replay.checkpoint, replay.checkpoint);
        assert_eq!(group.replay.lease, replay.lease);
        assert!(group.streams.is_empty() && !group.indexing && !group.signals);
        assert_eq!(shared_setting(group, true).unwrap(), "handler=reaction ");
        let on = signalling_config(name, contexts, Some("on")).unwrap();
        assert_eq!(on.commit_wakes(), [target]);
        let off = signalling_config(name, contexts, Some("off")).unwrap();
        assert!(off.commit_wakes().is_empty());
        assert!(signalling_config(name, contexts, None).is_none());
    }
}

/// A group that asks Stripe comes with the worker's account, and no other does.
#[test]
fn a_group_that_asks_stripe_comes_with_its_account() {
    let host = |name: &str, contexts: &[&str], key: Option<&str>| {
        appending_config(name, contexts, Some("on"), key).map(|config| config.stripe.is_some())
    };
    assert_eq!(shared::PAID, ["dispute-submit"]);
    let disputes = |key| host("dispute-submit", &["PAYMENTS"], key);
    assert_eq!(disputes(Some("fixture-key")), Some(true));
    for bad in [None, Some(""), Some("sk test")] {
        assert_eq!(disputes(bad), None, "{bad:?}");
    }
    let other = |key| host("support-cancel", &["PLATFORM_OPERATIONS", "ORDERING"], key);
    assert_eq!(other(None), Some(false));
    assert_eq!(other(Some("fixture-key")), None);
}

/// A host with one group that appends on, given its contexts.
fn signalling_config(name: &str, contexts: &[&str], wakes: Option<&str>) -> Option<config::Config> {
    let key = shared::PAID.contains(&name).then_some("fixture-key");
    appending_config(name, contexts, wakes, key)
}

fn appending_config(
    name: &str,
    contexts: &[&str],
    wakes: Option<&str>,
    stripe: Option<&str>,
) -> Option<config::Config> {
    let (socket, decision) = (shared::socket_variable(name), shared::wakes_variable(name));
    config::Config::load(|s| {
        match s {
            "DISCOVERY_CATEGORY_SOCKET" => return Some(CATEGORY_SOCKET.into()),
            _ if s == socket => return Some(SUPPORT_CANCEL_SOCKET.into()),
            _ if s == decision => return wakes.map(String::from),
            jobs::PREPAID_BALANCE if name == jobs::FUNDING_GROUP => return Some("off".into()),
            jobs::STRIPE_KEY => return stripe.map(String::from),
            _ => {}
        }
        let rest = s.strip_prefix("DISCOVERY_CATEGORY_")?;
        let (group, key) = rest.rsplit_once('_')?;
        if !contexts.contains(&group) && !["CATALOG", "DISCOVERY", "CONTROL"].contains(&group) {
            return None;
        }
        let name = group.to_ascii_lowercase();
        Some(match key {
            "URL" => format!("postgresql://{name}_role:fixture@localhost:5433/{name}_db"),
            "ROLE" => format!("{name}_role"),
            "DATABASE" => format!("{name}_db"),
            "SCHEMA" => name,
            _ => return None,
        })
    })
}

#[test]
fn a_projection_that_signals_comes_with_its_wake_decision_and_attests_nothing_more() {
    use chase_sets_fulfillment_fraud_source_runner as fraud;
    use chase_sets_fulfillment_group_admission_runner as group_admission;
    use chase_sets_fulfillment_order_observation_runner as observations;
    use chase_sets_fulfillment_order_source_runner as orders;
    use chase_sets_fulfillment_tracking_outcome_runner as outcomes;
    use chase_sets_inventory_fulfillment_workflow_runner as returns;
    use chase_sets_inventory_order_reservation_runner as reservations;
    use chase_sets_marketplace_collections_pause_runner as pauses;
    use chase_sets_marketplace_inventory_supply_runner as supply;
    use chase_sets_marketplace_payment_instrument_runner as instruments;
    use chase_sets_ordering_order_page_runner as runner;
    use chase_sets_settlement_coverage_command_runner as coverage;
    use chase_sets_settlement_fulfillment_source_runner as postage;
    use chase_sets_settlement_payment_source_runner as payments;
    use chase_sets_settlement_payout_hold_migration_runner as reviews;
    use chase_sets_settlement_support_hold_facts_runner as holds;
    use chase_sets_settlement_wallet_funding_source_runner as fundings;
    use chase_sets_support_shipment_source_runner as shipments;
    let signalling: Vec<_> = shared::GROUPS.iter().filter(|g| g.signals).collect();
    let expected = [
        (
            "order-page",
            &runner::ORDER_REPLAY,
            runner::ORDER_STREAM_PREFIXES,
            &["ORDERING"][..],
            "streams=ordering. ",
        ),
        (
            "ship-cancel",
            &runner::SHIPMENT_REPLAY,
            &[][..],
            &["FULFILLMENT", "ORDERING"][..],
            "",
        ),
        (
            "hold-facts",
            &holds::REPLAY,
            &[][..],
            &["PLATFORM_OPERATIONS", "SETTLEMENT"][..],
            "",
        ),
        (
            "balance-pause",
            &pauses::REPLAY,
            &[][..],
            &["SETTLEMENT", "MARKETPLACE"][..],
            "",
        ),
        (
            "inventory-supply",
            &supply::REPLAY,
            &[][..],
            &["INVENTORY", "MARKETPLACE"][..],
            "",
        ),
        (
            "payout-hold",
            &reviews::REPLAY,
            &[][..],
            &["IDENTITY", "SETTLEMENT"][..],
            "",
        ),
        (
            "shipped-outcome",
            &outcomes::REPLAY,
            &[][..],
            &["CHANNELS", "FULFILLMENT"][..],
            "",
        ),
        (
            "coverage-reserve",
            &coverage::RESERVE_REPLAY,
            &[][..],
            &["PLATFORM_OPERATIONS", "SETTLEMENT"][..],
            "",
        ),
        (
            "coverage-recover",
            &coverage::RECOVER_REPLAY,
            &[][..],
            &["INVENTORY", "SETTLEMENT"][..],
            "",
        ),
        (
            "returned-stock",
            &returns::RESTOCK_REPLAY,
            &[][..],
            &["FULFILLMENT", "INVENTORY"][..],
            "",
        ),
        (
            "recovered-intake",
            &returns::INTAKE_REPLAY,
            &[][..],
            &["FULFILLMENT", "INVENTORY"][..],
            "",
        ),
        (
            "shipment-source",
            &shipments::REPLAY,
            &[][..],
            &["FULFILLMENT", "PLATFORM_OPERATIONS"][..],
            "",
        ),
        (
            "order-reserve",
            &reservations::REPLAY,
            &[][..],
            &["ORDERING", "INVENTORY", "MARKETPLACE"][..],
            "",
        ),
        (
            "order-dispatch",
            &reservations::DISPATCH_REPLAY,
            &[][..],
            &["FULFILLMENT", "INVENTORY", "MARKETPLACE"][..],
            "",
        ),
        (
            "group-admission",
            &group_admission::REPLAY,
            &[][..],
            &["FULFILLMENT", "ORDERING"][..],
            "",
        ),
        (
            "order-source",
            &orders::REPLAY,
            &[][..],
            &["FULFILLMENT", "ORDERING"][..],
            "",
        ),
        (
            "fraud-hold",
            &fraud::REPLAY,
            &[][..],
            &["FULFILLMENT", "PAYMENTS"][..],
            "",
        ),
        (
            "channel-order",
            &observations::REPLAY,
            &[][..],
            &["CHANNELS", "FULFILLMENT", "ORDERING", "INVENTORY"][..],
            "",
        ),
        (
            "label-postage",
            &postage::REPLAY,
            &[][..],
            &["FULFILLMENT", "SETTLEMENT", "PAYMENTS", "IDENTITY"][..],
            "",
        ),
        (
            "payment-source",
            &payments::REPLAY,
            &[][..],
            &["PAYMENTS", "SETTLEMENT", "IDENTITY"][..],
            "",
        ),
        (
            "funding-source",
            &fundings::REPLAY,
            &[][..],
            &["PAYMENTS", "SETTLEMENT"][..],
            "",
        ),
        (
            "buyer-instrument",
            &instruments::MIRROR_REPLAY,
            &[][..],
            &["PAYMENTS", "MARKETPLACE"][..],
            "",
        ),
    ];
    assert_eq!(signalling.len(), expected.len());
    for (group, (name, replay, streams, contexts, attested)) in signalling.into_iter().zip(expected)
    {
        assert_eq!(group.name, name);
        assert_eq!(group.replay.subscription, replay.subscription);
        assert_eq!(group.replay.checkpoint, replay.checkpoint);
        assert_eq!(group.streams, streams);
        assert!(group.appends() && !group.reaction && !group.indexing);
        let on = signalling_config(name, contexts, Some("on")).unwrap();
        assert_eq!(on.shared_socket(name), Some(SUPPORT_CANCEL_SOCKET));
        assert_eq!(on.commit_wakes(), [replay.target]);
        let off = signalling_config(name, contexts, Some("off")).unwrap();
        assert!(off.commit_wakes().is_empty());
        for refused in [None, Some(""), Some("true")] {
            assert!(signalling_config(name, contexts, refused).is_none());
        }
        // The line is any projection's: the worker's test pins the same one.
        let setting = shared_setting(group, true).unwrap();
        assert_eq!(setting, attested);
        let (source, target) = (replay.source, replay.target);
        let binding = on.shared_binding(group).unwrap();
        let bound = |context: &str| {
            let name = context.replace('-', "_");
            format!("{context}={name}_db.{name}.{name}_role@localhost:5433 ")
        };
        let read = if source == target {
            String::new()
        } else {
            bound(source)
        };
        // A group that opens further contexts binds and attests them after its
        // target, keeps their databases, and is refused without any of them
        // (Catalog's is always bound).
        let further: &[&str] = match name {
            "order-reserve" | "order-dispatch" => &["marketplace"],
            "channel-order" => &["ordering", "catalog", "inventory"],
            "label-postage" => &["payments", "identity"],
            "payment-source" => &["identity"],
            _ => &[],
        };
        assert!(group.further().eq(further.iter().copied()));
        let kept = on.further().unwrap();
        assert_eq!(kept.len(), further.len());
        for ((context, endpoint), expected) in kept.iter().zip(further) {
            assert_eq!(context, expected);
            assert_eq!(endpoint.role, format!("{context}_role"));
            assert_eq!(endpoint.database, format!("{context}_db"));
            let without: Vec<&str> = contexts
                .iter()
                .copied()
                .filter(|bound| !bound.eq_ignore_ascii_case(context))
                .collect();
            assert_eq!(
                signalling_config(name, &without, Some("on")).is_none(),
                *context != "catalog"
            );
        }
        let mut events = replay.event_types.to_vec();
        events.sort_unstable();
        assert_eq!(
            fingerprint("build-1", group.replay, &setting, &binding).unwrap(),
            format!(
                "fingerprint v1 build=build-1 source={source} target={target} \
                 subscription={}@{} projection={}@1 checkpoint={} lease={} events={} {attested}{read}{}{}\
                 control=control_db.control.control_role@localhost:5433\n",
                replay.subscription,
                replay.version,
                replay.projection,
                replay.checkpoint,
                replay.lease,
                events.join(","),
                bound(target),
                further.iter().copied().map(bound).collect::<String>(),
            )
        );
    }
}

/// The host never starts with a line over the limit, so a group whose line does
/// not fit with production's database names could never be handed over.
#[test]
fn every_registered_group_attests_within_the_limit_with_production_names() {
    let bound = |mut contexts: Vec<&str>| {
        let mut seen = Vec::new();
        contexts.retain(|context| {
            let first = !seen.contains(context);
            seen.push(*context);
            first
        });
        let names = contexts.iter().map(|context| {
            let name = context.replace('-', "_");
            let server = format!("{}:25060", "h".repeat(70));
            format!("{context}=chase_sets_production_{name}.public.cs_production_{name}@{server}")
        });
        names.collect::<Vec<_>>().join(" ")
    };
    let build = "b".repeat(64);
    for group in shared::MULTI_GROUPS {
        let mut contexts: Vec<&str> = group.members.iter().map(|m| m.replay.source).collect();
        contexts.push(group.members[0].replay.target);
        contexts.extend(group.reads.iter().chain(&["control"]));
        let line = group_fingerprint(
            &build,
            group.members,
            group.reaction,
            group.indexing.then_some(false),
            &bound(contexts),
        );
        line.expect(group.name);
    }
    for group in shared::GROUPS {
        let setting = shared_setting(group, false).unwrap();
        let binding = bound(vec![group.replay.source, group.replay.target, "control"]);
        let line = fingerprint(&build, group.replay, &setting, &binding);
        line.expect(group.name);
    }
    for job in jobs::JOBS {
        let binding = bound(job.contexts().chain(["control"]).collect());
        let line = job_fingerprint(&build, &job.schedule, i32::MAX, &binding);
        assert!(line.is_some(), "{}", job.name());
    }
    // The idle check names every context a hosted group reads or writes, and its pool.
    let members = shared::MULTI_GROUPS.iter().flat_map(|group| group.members);
    let read = shared::GROUPS
        .iter()
        .map(|group| group.replay)
        .chain(members.map(|member| member.replay))
        .flat_map(|replay| [replay.source, replay.target])
        .collect();
    let pooled = bound(read)
        .split(' ')
        .map(|context| format!("{context}/{}", "p".repeat(63)))
        .collect::<Vec<_>>()
        .join(" ");
    idle_fingerprint(&build, &pooled).expect("the idle check");
}

/// A reaction that reads several sources: every member is one, its host takes the
/// wake decision of its target's appends, and its line attests that it is one
/// after its members.
#[test]
fn a_multi_source_reaction_comes_with_its_wake_decision_and_attests_that_it_is_one() {
    use chase_sets_pricing_repricing_signal_runner as runner;
    use chase_sets_projection_runner::postgres::Projection;
    let reactions: Vec<_> = shared::MULTI_GROUPS
        .iter()
        .filter(|g| g.reaction)
        .map(|g| g.name)
        .collect();
    assert_eq!(
        reactions,
        [
            "repricing-signal",
            "observe-retry",
            "listing-stock",
            "sold-quantity",
            "quantity-claims",
            "desired-state"
        ]
    );
    let group = shared::MULTI_GROUPS.iter().find(|g| g.reaction).unwrap();
    const { assert!(<runner::postgres::CompetingAsks as Projection>::REACTION) };
    const { assert!(<runner::postgres::MarketPrices as Projection>::REACTION) };
    assert!(group.appends() && !group.signals && !group.indexing);
    assert_eq!(
        group
            .members
            .iter()
            .map(|m| (m.replay.checkpoint, m.order, m.streams.len()))
            .collect::<Vec<_>>(),
        [
            (runner::MARKETPLACE_KEY, runner::ASK_ORDER, 0),
            (runner::PRICING_KEY, runner::PRICE_ORDER, 0)
        ]
    );
    let contexts = &["MARKETPLACE", "PRICING"][..];
    let on = signalling_config("repricing-signal", contexts, Some("on")).unwrap();
    assert_eq!(on.commit_wakes(), ["pricing"]);
    let off = signalling_config("repricing-signal", contexts, Some("off")).unwrap();
    assert!(off.commit_wakes().is_empty());
    for refused in [None, Some(""), Some("true")] {
        assert!(signalling_config("repricing-signal", contexts, refused).is_none());
    }
    // The worker's test pins the same line.
    let binding = on.multi_binding(group).unwrap();
    assert_eq!(off.multi_binding(group).as_deref(), Some(&*binding));
    let line =
        |reaction| group_fingerprint("build-1", group.members, reaction, None, &binding).unwrap();
    assert_eq!(
        line(group.reaction),
        "fingerprint v1 build=build-1 target=pricing \
         projection=pricing-repricing-evaluation-reaction@1 \
         lease=projection-group:pricing.pricing-repricing-evaluation-reaction \
         source=marketplace subscription=pricing.repricing-evaluation-reaction@1 \
         checkpoint=pricing-repricing-evaluation-reaction:marketplace:v1 order=31 \
         events=marketplace.listing.auto-unlisted,marketplace.listing.created,\
         marketplace.listing.operator-unlisted,marketplace.listing.paused,\
         marketplace.listing.price-updated,marketplace.listing.published,\
         marketplace.listing.quantity-cap-updated,marketplace.listing.withdrawn \
         source=pricing subscription=pricing.repricing-evaluation-reaction@1 \
         checkpoint=pricing-repricing-evaluation-reaction:pricing:v1 order=32 \
         events=pricing.market-price.estimated handler=reaction \
         marketplace=marketplace_db.marketplace.marketplace_role@localhost:5433 \
         pricing=pricing_db.pricing.pricing_role@localhost:5433 \
         control=control_db.control.control_role@localhost:5433\n"
    );
    assert_eq!(line(false), line(true).replace(" handler=reaction ", " "));
    // It comes before the indexing decision of a group that reads it.
    assert!(
        group_fingerprint("build-1", group.members, true, Some(true), &binding)
            .unwrap()
            .contains(" handler=reaction indexing=on marketplace=")
    );

    // The other one reads its own target beside another context.
    use chase_sets_channels_observation_retry_runner as retry;
    let group = shared::MULTI_GROUPS
        .iter()
        .find(|g| g.name == "observe-retry")
        .unwrap();
    const { assert!(<retry::postgres::Sales as Projection>::REACTION) };
    const { assert!(<retry::postgres::Listings as Projection>::REACTION) };
    assert!(group.appends() && !group.signals && !group.indexing);
    assert_eq!(
        group
            .members
            .iter()
            .map(|m| (m.replay.source, m.replay.checkpoint, m.order))
            .collect::<Vec<_>>(),
        [
            ("inventory", retry::INVENTORY_KEY, retry::SALE_ORDER),
            ("channels", retry::CHANNELS_KEY, retry::LISTING_ORDER)
        ]
    );
    let contexts = &["INVENTORY", "CHANNELS"][..];
    let on = signalling_config(group.name, contexts, Some("on")).unwrap();
    assert_eq!(on.commit_wakes(), ["channels"]);
    assert!(signalling_config(group.name, contexts, None).is_none());
    let binding = on.multi_binding(group).unwrap();
    assert!(
        group_fingerprint("build-1", group.members, group.reaction, None, &binding)
            .unwrap()
            .contains(
                " handler=reaction inventory=inventory_db.inventory.inventory_role@localhost:5433 \
                 channels=channels_db.channels.channels_role@localhost:5433 "
            )
    );

    // The third reads three contexts beside its own.
    use chase_sets_channels_desired_state_runner as desired;
    let group = shared::MULTI_GROUPS
        .iter()
        .find(|g| g.name == "desired-state")
        .unwrap();
    const { assert!(<desired::postgres::Marketplace as Projection>::REACTION) };
    const { assert!(<desired::postgres::Catalog as Projection>::REACTION) };
    const { assert!(<desired::postgres::Inventory as Projection>::REACTION) };
    const { assert!(<desired::postgres::Channels as Projection>::REACTION) };
    assert!(group.appends() && !group.signals && !group.indexing);
    assert_eq!(
        group
            .members
            .iter()
            .map(|m| (m.replay.source, m.replay.checkpoint, m.order))
            .collect::<Vec<_>>(),
        [
            (
                "marketplace",
                desired::MARKETPLACE_KEY,
                desired::MARKETPLACE_ORDER
            ),
            ("catalog", desired::CATALOG_KEY, desired::CATALOG_ORDER),
            (
                "inventory",
                desired::INVENTORY_KEY,
                desired::INVENTORY_ORDER
            ),
            ("channels", desired::CHANNELS_KEY, desired::CHANNELS_ORDER)
        ]
    );
    let contexts = &["MARKETPLACE", "CATALOG", "INVENTORY", "CHANNELS"][..];
    let on = signalling_config(group.name, contexts, Some("on")).unwrap();
    assert_eq!(on.commit_wakes(), ["channels"]);
    assert!(signalling_config(group.name, contexts, None).is_none());
    let binding = on.multi_binding(group).unwrap();
    assert!(
        group_fingerprint("build-1", group.members, group.reaction, None, &binding)
            .unwrap()
            .contains(
                " handler=reaction marketplace=marketplace_db.marketplace.marketplace_role@localhost:5433 \
                 catalog=catalog_db.catalog.catalog_role@localhost:5433 \
                 inventory=inventory_db.inventory.inventory_role@localhost:5433 \
                 channels=channels_db.channels.channels_role@localhost:5433 "
            )
    );
}

/// A multi-source reaction that reads a further context binds and attests it
/// after its target, keeps its database, and is refused without it.
#[test]
fn a_multi_source_reaction_attests_the_context_its_handlers_read() {
    use chase_sets_marketplace_listing_stock_runner as stock;
    use chase_sets_projection_runner::postgres::Projection;
    let reading: Vec<_> = shared::MULTI_GROUPS
        .iter()
        .filter(|g| !g.reads.is_empty())
        .map(|g| (g.name, g.reads))
        .collect();
    assert_eq!(
        reading,
        [
            ("listing-stock", &["commercial-terms"][..]),
            (
                "order-webhook",
                &["ordering", "fulfillment", "identity"][..]
            ),
            ("seller-evidence", &["channels"][..])
        ]
    );
    const { assert!(<stock::postgres::Stock as Projection>::REACTION) };
    const { assert!(<stock::postgres::Listings as Projection>::REACTION) };
    assert_eq!(
        <stock::postgres::Stock as Projection>::READS,
        <stock::postgres::Listings as Projection>::READS
    );
    let group = shared::MULTI_GROUPS
        .iter()
        .find(|g| g.name == "listing-stock")
        .unwrap();
    assert!(group.appends() && !group.signals && !group.indexing);
    let contexts = &["INVENTORY", "MARKETPLACE", "COMMERCIAL_TERMS"][..];
    let on = signalling_config(group.name, contexts, Some("on")).unwrap();
    assert_eq!(on.commit_wakes(), ["marketplace"]);
    assert!(signalling_config(group.name, contexts, None).is_none());
    assert!(signalling_config(group.name, &contexts[..2], Some("on")).is_none());
    let kept = on.further().unwrap();
    assert_eq!(
        kept.iter()
            .map(|(context, bound)| (*context, bound.role, bound.database))
            .collect::<Vec<_>>(),
        [(
            "commercial-terms",
            "commercial_terms_role",
            "commercial_terms_db"
        )]
    );
    // The worker's test pins the same line.
    let binding = on.multi_binding(group).unwrap();
    assert_eq!(
        group_fingerprint("build-1", group.members, group.reaction, None, &binding).unwrap(),
        "fingerprint v1 build=build-1 target=marketplace \
         projection=marketplace-listing-stock-reaction@1 \
         lease=projection-group:marketplace.marketplace-listing-stock-reaction \
         source=inventory subscription=marketplace.listing-stock-reaction@1 \
         checkpoint=marketplace-listing-stock-reaction:inventory:v1 order=96 \
         events=inventory.hold.expired,inventory.hold.released,inventory.item.adjusted \
         source=marketplace subscription=marketplace.self-listing-stock-reaction@1 \
         checkpoint=marketplace-listing-stock-reaction:marketplace:v1 order=96 \
         events=marketplace.listing.published,marketplace.listing.quantity-cap-updated,\
         marketplace.listing.withdrawn handler=reaction \
         inventory=inventory_db.inventory.inventory_role@localhost:5433 \
         marketplace=marketplace_db.marketplace.marketplace_role@localhost:5433 \
         commercial-terms=commercial_terms_db.commercial_terms.commercial_terms_role@localhost:5433 \
         control=control_db.control.control_role@localhost:5433\n"
    );
}

/// A multi-source group that appends nothing names the contexts its handlers
/// read. One that is a member's source is kept for their session, and bound and
/// attested once, as that source.
#[test]
fn a_multi_source_group_attests_once_a_source_its_handlers_read() {
    use chase_sets_auth_agent_order_webhook_runner as webhooks;
    use chase_sets_pricing_seller_market_evidence_runner as evidence;
    // Each with its contexts in the order it attests them.
    for (name, contexts, reads) in [
        (
            "order-webhook",
            &["ORDERING", "FULFILLMENT", "PAYMENTS", "AUTH", "IDENTITY"][..],
            webhooks::READS,
        ),
        (
            "seller-evidence",
            &["CHANNELS", "IDENTITY", "PRICING"][..],
            evidence::READS,
        ),
    ] {
        let group = shared::MULTI_GROUPS
            .iter()
            .find(|g| g.name == name)
            .unwrap();
        assert!(!group.appends() && !group.indexing, "{name}");
        assert_eq!(group.reads, reads, "{name}");
        let source = |context: &&str| group.members.iter().any(|m| m.replay.source == *context);
        assert!(reads.iter().any(source), "{name}");
        let on = signalling_config(name, contexts, None).unwrap();
        assert!(on.commit_wakes().is_empty(), "{name}");
        assert!(signalling_config(name, contexts, Some("on")).is_none());
        for context in contexts {
            let without: Vec<&str> = contexts.iter().copied().filter(|c| c != context).collect();
            assert!(
                signalling_config(name, &without, None).is_none(),
                "{name} without {context}"
            );
        }
        let further = on.further().unwrap();
        let kept: Vec<_> = further.iter().map(|(c, bound)| (*c, bound.role)).collect();
        let roles: Vec<_> = reads.iter().map(|c| format!("{c}_role")).collect();
        let named = reads.iter().copied().zip(roles.iter().map(String::as_str));
        assert_eq!(kept, named.collect::<Vec<_>>());
        let attested: String = contexts
            .iter()
            .map(|c| c.to_ascii_lowercase())
            .map(|c| format!("{c}={c}_db.{c}.{c}_role@localhost:5433 "))
            .collect();
        assert_eq!(
            on.multi_binding(group).unwrap(),
            attested + "control=control_db.control.control_role@localhost:5433"
        );
    }
    // The worker's test pins the same line.
    let group = shared::MULTI_GROUPS
        .iter()
        .find(|g| g.name == "order-webhook")
        .unwrap();
    let contexts = &["ORDERING", "FULFILLMENT", "PAYMENTS", "AUTH", "IDENTITY"][..];
    let on = signalling_config(group.name, contexts, None).unwrap();
    let binding = on.multi_binding(group).unwrap();
    assert_eq!(
        group_fingerprint("build-1", group.members, group.reaction, None, &binding).unwrap(),
        "fingerprint v1 build=build-1 target=auth \
         projection=auth-agent-order-webhook-projection@1 \
         lease=projection-group:auth.auth-agent-order-webhook-projection \
         source=ordering subscription=auth.agent-order-webhook-projection@1 \
         checkpoint=auth-agent-order-webhook-projection:ordering:v1 order=40 \
         events=ordering.order.cancelled,ordering.order.created \
         source=fulfillment subscription=auth.agent-order-webhook-projection@1 \
         checkpoint=auth-agent-order-webhook-projection:fulfillment:v1 order=50 \
         events=fulfillment.shipment.delivered,fulfillment.shipment.dispatched \
         source=payments subscription=auth.agent-order-webhook-projection@1 \
         checkpoint=auth-agent-order-webhook-projection:payments:v1 order=60 \
         events=payments.refund-issued \
         ordering=ordering_db.ordering.ordering_role@localhost:5433 \
         fulfillment=fulfillment_db.fulfillment.fulfillment_role@localhost:5433 \
         payments=payments_db.payments.payments_role@localhost:5433 \
         auth=auth_db.auth.auth_role@localhost:5433 \
         identity=identity_db.identity.identity_role@localhost:5433 \
         control=control_db.control.control_role@localhost:5433\n"
    );
}

/// A multi-source group that signals takes the same decision, whichever member
/// signals, and no projection that does not append takes one.
#[test]
fn a_multi_source_group_that_signals_comes_with_its_wake_decision() {
    let signalling: Vec<_> = shared::MULTI_GROUPS
        .iter()
        .filter(|g| g.signals)
        .map(|g| (g.name, g.members[0].replay.target, g.indexing))
        .collect();
    assert_eq!(
        signalling,
        [
            ("listing-supply", "ordering", false),
            ("cancel-refund", "payments", false),
            ("support-refund", "payments", false)
        ]
    );
    let contexts = &["MARKETPLACE", "ORDERING"][..];
    let on = signalling_config("listing-supply", contexts, Some("on")).unwrap();
    assert_eq!(
        on.multi
            .iter()
            .map(|m| (m.group.name, m.wakes))
            .collect::<Vec<_>>(),
        [("listing-supply", true)]
    );
    assert_eq!(on.commit_wakes(), ["ordering"]);
    let off = signalling_config("listing-supply", contexts, Some("off")).unwrap();
    assert!(off.commit_wakes().is_empty());
    for refused in [None, Some(""), Some("true")] {
        assert!(signalling_config("listing-supply", contexts, refused).is_none());
    }
    let accounts = &["IDENTITY", "MARKETPLACE"][..];
    let plain = signalling_config("account-page", accounts, None).unwrap();
    assert!(plain.commit_wakes().is_empty());
    assert!(signalling_config("account-page", accounts, Some("on")).is_none());
}

/// The registered support affected-line-amount group, which reads Ordering and
/// Payments.
fn affected_line_group() -> &'static shared::MultiGroup {
    shared::MULTI_GROUPS
        .iter()
        .find(|group| group.name == "affected-line")
        .unwrap()
}

#[test]
fn registered_multi_source_groups_are_well_formed_and_name_their_own_runner() {
    use chase_sets_support_affected_line_amount_runner as runner;
    for (i, group) in shared::MULTI_GROUPS.iter().enumerate() {
        assert!(shared::valid_name(group.name), "{}", group.name);
        assert!(!["category", "search", "picker"].contains(&group.name));
        assert!(shared::GROUPS.iter().all(|other| other.name != group.name));
        assert!(
            shared::MULTI_GROUPS[..i]
                .iter()
                .all(|other| other.name != group.name)
        );
        assert!(group.valid(), "{}", group.name);
        for member in group.members {
            assert!(streams_setting(member.streams).is_some(), "{}", group.name);
        }
        assert_eq!(
            group.verbs.map(String::from),
            ["run", "recover", "rebuild", "retry"].map(|verb| format!("{}.{verb}", group.name))
        );
    }
    let group = affected_line_group();
    assert_eq!(
        group
            .members
            .iter()
            .map(|m| (m.replay.checkpoint, m.order))
            .collect::<Vec<_>>(),
        [
            (runner::ORDERING_KEY, runner::ORDERING_ORDER),
            (runner::PAYMENTS_KEY, runner::PAYMENTS_ORDER)
        ]
    );
    assert_eq!(
        shared::socket_variable(group.name),
        "NATIVE_HOST_AFFECTED_LINE_SOCKET"
    );
    // A group of one, a repeated source or checkpoint, members out of manifest
    // order, or members of different groups are refused.
    let member = |replay: &'static chase_sets_projection_runner::Replay, order| shared::Member {
        replay,
        order,
        streams: &[],
    };
    let invalid = |members: Vec<shared::Member>| {
        !shared::MultiGroup {
            members: Box::leak(members.into_boxed_slice()),
            ..*group
        }
        .valid()
    };
    assert!(invalid(vec![member(&runner::ORDERING, 71)]));
    assert!(invalid(vec![
        member(&runner::ORDERING, 71),
        member(&runner::ORDERING, 72)
    ]));
    assert!(invalid(vec![
        member(&runner::ORDERING, 72),
        member(&runner::PAYMENTS, 71)
    ]));
    assert!(invalid(vec![
        member(&runner::ORDERING, 71),
        member(&chase_sets_inventory_channel_allocation_runner::REPLAY, 72)
    ]));
    assert!(!invalid(vec![
        member(&runner::ORDERING, 71),
        member(&runner::PAYMENTS, 71)
    ]));
}

#[cfg(unix)]
const MARKET_SOCKET: &str = "/private/market.sock";
#[cfg(windows)]
const MARKET_SOCKET: &str = r"\\.\pipe\chase-sets-test-market";

/// A host with the market group on and its indexing decision: Identity,
/// Inventory, Checkout, Marketplace and Ordering join Catalog, Discovery and
/// control, each with a distinct role and schema, with `edits` set or removed.
fn market_config(edits: &[(&str, Option<&str>)]) -> Option<config::Config> {
    config::Config::load(|s| {
        if let Some((_, value)) = edits.iter().find(|(key, _)| *key == s) {
            return value.map(String::from);
        }
        match s {
            "DISCOVERY_CATEGORY_SOCKET" => return Some(CATEGORY_SOCKET.into()),
            "NATIVE_HOST_MARKET_SOCKET" => return Some(MARKET_SOCKET.into()),
            "NATIVE_HOST_MARKET_INDEXING" => return Some("on".into()),
            _ => {}
        }
        let (group, key) = s.strip_prefix("DISCOVERY_CATEGORY_")?.split_once('_')?;
        if ![
            "CATALOG",
            "DISCOVERY",
            "CONTROL",
            "IDENTITY",
            "INVENTORY",
            "CHECKOUT",
            "MARKETPLACE",
            "ORDERING",
        ]
        .contains(&group)
        {
            return None;
        }
        let name = group.to_ascii_lowercase();
        Some(match key {
            "URL" => format!("postgresql://{name}_role:fixture@localhost:5433/{name}_db"),
            "ROLE" => format!("{name}_role"),
            "DATABASE" => format!("{name}_db"),
            "SCHEMA" => name,
            _ => return None,
        })
    })
}

#[test]
fn the_market_group_comes_with_its_indexing_decision_and_attests_it() {
    let group = shared::MULTI_GROUPS
        .iter()
        .find(|group| group.name == "market")
        .unwrap();
    let on = market_config(&[]).unwrap();
    assert_eq!(on.multi_socket("market"), Some(MARKET_SOCKET));
    assert!(on.multi.iter().all(|m| m.indexing));
    // Each member reads its own source in member order, and the group writes
    // Discovery under its lease on control.
    let endpoints = on.multi_endpoints(group).unwrap();
    assert_eq!(
        endpoints.sources.iter().map(|e| e.role).collect::<Vec<_>>(),
        [
            "identity_role",
            "catalog_role",
            "inventory_role",
            "checkout_role",
            "marketplace_role",
            "ordering_role"
        ]
    );
    assert_eq!(
        [endpoints.target.role, endpoints.control.role],
        ["discovery_role", "control_role"]
    );
    let off = market_config(&[("NATIVE_HOST_MARKET_INDEXING", Some("off"))]).unwrap();
    assert!(off.multi.iter().all(|m| !m.indexing));
    // The decision is `on` or `off` and comes with the socket only; a group
    // that does not read it refuses one.
    for value in ["On", "", "true", " on"] {
        assert!(
            market_config(&[("NATIVE_HOST_MARKET_INDEXING", Some(value))]).is_none(),
            "{value:?}"
        );
    }
    assert!(market_config(&[("NATIVE_HOST_MARKET_INDEXING", None)]).is_none());
    assert!(market_config(&[("NATIVE_HOST_MARKET_SOCKET", None)]).is_none());
    assert!(
        affected_line_config(&[("NATIVE_HOST_AFFECTED_LINE_INDEXING", Some("on"))], false)
            .is_none()
    );
    // The fingerprint attests the decision after the members, before the
    // bindings: Identity, Catalog, Inventory, Checkout, Marketplace, Ordering,
    // Discovery and control.
    let binding = on.multi_binding(group).unwrap();
    assert_eq!(
        binding,
        [
            "identity",
            "catalog",
            "inventory",
            "checkout",
            "marketplace",
            "ordering",
            "discovery",
            "control"
        ]
        .map(|name| format!("{name}={name}_db.{name}.{name}_role@localhost:5433"))
        .join(" ")
    );
    let line = group_fingerprint("build-1", group.members, false, Some(true), &binding).unwrap();
    assert!(line.starts_with(
        "fingerprint v1 build=build-1 target=discovery \
         projection=discovery-market-projection@2 \
         lease=projection-group:discovery.discovery-market-projection \
         source=identity "
    ));
    assert!(line.ends_with(&format!(" indexing=on {binding}\n")));
    assert_eq!(
        group_fingerprint("build-1", group.members, false, Some(false), &binding).unwrap(),
        line.replace(" indexing=on ", " indexing=off ")
    );
    assert_eq!(
        group_fingerprint("build-1", group.members, false, None, &binding).unwrap(),
        line.replace(" indexing=on ", " ")
    );
}

#[cfg(unix)]
const AFFECTED_LINE_SOCKET: &str = "/private/affected-line.sock";
#[cfg(windows)]
const AFFECTED_LINE_SOCKET: &str = r"\\.\pipe\chase-sets-test-affected-line";

/// A host with the affected-line group on: Ordering, Payments and Platform
/// Operations join Catalog, Discovery and control, each with a distinct role
/// and schema, with `edits` set or removed.
fn affected_line_config(edits: &[(&str, Option<&str>)], marker: bool) -> Option<config::Config> {
    config::Config::load(|s| {
        if let Some((_, value)) = edits.iter().find(|(key, _)| *key == s) {
            return value.map(String::from);
        }
        if s == "DISCOVERY_CATEGORY_SOCKET" {
            return Some(CATEGORY_SOCKET.into());
        }
        if s == "NATIVE_HOST_AFFECTED_LINE_SOCKET" {
            return Some(AFFECTED_LINE_SOCKET.into());
        }
        if s == "DISCOVERY_CATEGORY_MARKER" {
            return marker.then(|| "a".repeat(64));
        }
        let (group, key) = s.strip_prefix("DISCOVERY_CATEGORY_")?.split_once('_')?;
        let (group, key) = match (group, key.split_once('_')) {
            ("PLATFORM", Some(("OPERATIONS", key))) => ("PLATFORM_OPERATIONS", key),
            _ => (group, key),
        };
        if ![
            "CATALOG",
            "DISCOVERY",
            "CONTROL",
            "ORDERING",
            "PAYMENTS",
            "PLATFORM_OPERATIONS",
        ]
        .contains(&group)
        {
            return None;
        }
        let name = group.to_ascii_lowercase();
        let database = if marker {
            "category_runner_parity".into()
        } else {
            format!("{name}_db")
        };
        Some(match key {
            "URL" => format!("postgresql://{name}_role:fixture@localhost:5433/{database}"),
            "ROLE" => format!("{name}_role"),
            "DATABASE" => database,
            "SCHEMA" => name,
            _ => return None,
        })
    })
}

#[test]
fn the_affected_line_socket_and_its_three_bindings_come_together() {
    let on = affected_line_config(&[], false).unwrap();
    let group = affected_line_group();
    assert_eq!(on.multi_socket("affected-line"), Some(AFFECTED_LINE_SOCKET));
    assert!(on.shared.is_empty() && on.picker.is_none() && on.search.is_none());
    // Each member reads its own source, both write Platform Operations, and the
    // group's lease is held on control.
    let endpoints = on.multi_endpoints(group).unwrap();
    type Identity<'a> = (&'a str, &'a str, &'a str, Option<&'a str>);
    fn identity<'a>(e: &chase_sets_projection_runner::postgres::Endpoint<'a>) -> Identity<'a> {
        (e.role, e.database, e.schema, e.database_comment)
    }
    assert_eq!(
        endpoints.sources.iter().map(identity).collect::<Vec<_>>(),
        [
            ("ordering_role", "ordering_db", "ordering", None),
            ("payments_role", "payments_db", "payments", None),
        ]
    );
    assert_eq!(
        [identity(&endpoints.target), identity(&endpoints.control)],
        [
            (
                "platform_operations_role",
                "platform_operations_db",
                "platform_operations",
                None
            ),
            ("control_role", "control_db", "control", None),
        ]
    );
    let binding = on.multi_binding(group).unwrap();
    assert_eq!(
        binding,
        "ordering=ordering_db.ordering.ordering_role@localhost:5433 \
         payments=payments_db.payments.payments_role@localhost:5433 \
         platform-operations=platform_operations_db.platform_operations.platform_operations_role@localhost:5433 \
         control=control_db.control.control_role@localhost:5433"
    );
    // Its fingerprint names the group, each member in order and every binding.
    let line = group_fingerprint("build-1", group.members, false, None, &binding).unwrap();
    assert_eq!(
        line,
        format!(
            "fingerprint v1 build=build-1 target=platform-operations \
             projection=support-affected-line-amount-projection@1 \
             lease=projection-group:platform-operations.support-affected-line-amount-projection \
             source=ordering subscription=support.affected-line-amount-projection@1 \
             checkpoint=support-affected-line-amount-projection:ordering:v1 order=71 \
             events=ordering.order.line-item-amounts-published \
             source=payments subscription=support.affected-line-amount-projection@1 \
             checkpoint=support-affected-line-amount-projection:payments:v1 order=72 \
             events=payments.payment-created {binding}\n"
        )
    );
    assert!(group_fingerprint("bad build", group.members, false, None, &binding).is_none());
    assert!(group_fingerprint("build-1", &[], false, None, &binding).is_none());
    // Without its socket the group is off and none of its bindings is held.
    let keys: Vec<String> = ["ORDERING", "PAYMENTS", "PLATFORM_OPERATIONS"]
        .iter()
        .flat_map(|context| {
            ["URL", "ROLE", "DATABASE", "SCHEMA"]
                .map(|key| format!("DISCOVERY_CATEGORY_{context}_{key}"))
        })
        .collect();
    let mut off: Vec<(&str, Option<&str>)> = keys.iter().map(|key| (key.as_str(), None)).collect();
    off.push(("NATIVE_HOST_AFFECTED_LINE_SOCKET", None));
    let alone = affected_line_config(&off, false).unwrap();
    assert!(alone.multi.is_empty());
    assert!(alone.multi_binding(group).is_none());
    assert!(alone.multi_endpoints(group).is_none());
    // The socket without any one of its bindings, or a binding without the
    // socket, is refused.
    for key in &keys {
        assert!(
            affected_line_config(&[(key, None)], false).is_none(),
            "{key}"
        );
        let mut partial: Vec<_> = keys
            .iter()
            .filter(|other| *other != key)
            .map(|other| (other.as_str(), None))
            .collect();
        partial.push(("NATIVE_HOST_AFFECTED_LINE_SOCKET", None));
        assert!(affected_line_config(&partial, false).is_none(), "{key}");
    }
    // Another service's socket, or the parity marker, is refused.
    assert!(
        affected_line_config(
            &[("NATIVE_HOST_AFFECTED_LINE_SOCKET", Some(CATEGORY_SOCKET))],
            false
        )
        .is_none()
    );
    assert!(affected_line_config(&[], true).is_none());
}

#[test]
fn a_multi_source_retry_frame_names_its_member_and_stream() {
    let fingerprint = "fingerprint fixture\n";
    let frame = |rest: &str| format!("affected-line.retry {rest} {fingerprint}");
    assert_eq!(
        retry_member(
            frame("1 6f2d31").as_bytes(),
            "affected-line.retry",
            2,
            fingerprint
        ),
        Some((1, "o-1".into()))
    );
    assert_eq!(
        retry_member(
            frame("0 6f2d31").as_bytes(),
            "affected-line.retry",
            2,
            fingerprint
        ),
        Some((0, "o-1".into()))
    );
    // A member past the group's, a missing or wide index, or a bad id is refused.
    for rest in [
        "2 6f2d31",
        "6f2d31",
        "01 6f2d31",
        "a 6f2d31",
        "1 6F2D31",
        "1 ",
        "1  6f2d31",
    ] {
        assert_eq!(
            retry_member(
                frame(rest).as_bytes(),
                "affected-line.retry",
                2,
                fingerprint
            ),
            None,
            "{rest}"
        );
    }
    assert_eq!(
        retry_member(
            frame("1 6f2d31").as_bytes(),
            "affected-line.retry",
            2,
            "fingerprint other\n"
        ),
        None
    );
}

#[tokio::test]
async fn a_multi_source_socket_admits_member_retries_only() {
    let fingerprint: Arc<str> = Arc::from("fingerprint fixture\n");
    let verbs = Verbs {
        recover: "affected-line.recover",
        rebuild: "affected-line.rebuild",
        retry: "affected-line.retry",
        members: 2,
    };
    for (frame, expected) in [
        (
            "affected-line.retry 1 6f2d31 fingerprint fixture\n",
            Some(Kind::RetryMember(1, "o-1".into())),
        ),
        // The single-member form names no member.
        ("affected-line.retry 6f2d31 fingerprint fixture\n", None),
        (
            "affected-line.recover fingerprint fixture\n",
            Some(Kind::Recover),
        ),
        ("affected-line.run fingerprint fixture\n", Some(Kind::Run)),
    ] {
        let (mut a, b) = pair();
        a.write_all(frame.as_bytes()).await.unwrap();
        a.shutdown().await.unwrap();
        let admitted = request(b, "affected-line.run", Some(verbs), fingerprint.clone())
            .await
            .map(|(_, kind)| kind);
        assert_eq!(admitted, expected, "{frame}");
    }
}

#[test]
fn multi_source_replies_name_each_member_that_ran() {
    let member = |checkpoint, processed| MemberPass {
        checkpoint_key: "key",
        checkpoint,
        processed,
        blocked: 0,
    };
    assert_eq!(
        reply(Ok(Some(GroupApplied {
            owner_id: "native-affected-line-0".into(),
            fencing_token: 9,
            members: vec![member(41, 3), member(40, 0)],
            waits: false,
        }))),
        "applied native-affected-line-0 9 2 41 3 40 0\n"
    );
    assert_eq!(
        reply(Ok(Some(GroupApplied {
            owner_id: "o".into(),
            fencing_token: 9,
            members: vec![member(41, 3)],
            waits: false,
        }))),
        "applied o 9 1 41 3\n"
    );
    assert_eq!(
        reply(Ok(Some(GroupApplied {
            owner_id: "o".into(),
            fencing_token: 9,
            members: vec![member(41, 0), member(52, 7)],
            waits: true,
        }))),
        "waiting o 9 2 41 0 52 7\n"
    );
    let recovered = |step| {
        reply(Ok(Some(GroupStepped::Recovered(GroupRecovered {
            owner_id: "o".into(),
            fencing_token: 7,
            step,
        }))))
    };
    assert_eq!(recovered(GroupRecovery::Current), "recovery o 7 current\n");
    assert_eq!(recovered(GroupRecovery::Reset), "recovery o 7 reset\n");
    assert_eq!(
        recovered(GroupRecovery::Replayed {
            members: vec![member(41, 300), member(40, 2)]
        }),
        "recovery o 7 replayed 2 41 300 40 2\n"
    );
    assert_eq!(
        recovered(GroupRecovery::Completed {
            members: vec![member(41, 300), member(40, 2)]
        }),
        "recovery o 7 completed 2 41 40\n"
    );
    assert_eq!(reply::<GroupStepped>(Ok(None)), "contended\n");
    assert_eq!(reply::<GroupApplied>(Err(Error::Lease)), "failed\n");
    assert_eq!(reply::<GroupStepped>(Err(Error::Waiting)), "waiting\n");
}

/// A host with every registered job on, on sockets named by their order.
fn job_config(edits: &[(&str, Option<&str>)]) -> Option<config::Config> {
    // Each setting is worked out once: a host reads hundreds, and the tests load many hosts.
    static KNOWN: Mutex<BTreeMap<String, Option<String>>> = Mutex::new(BTreeMap::new());
    config::Config::load(|s| {
        if let Some((_, value)) = edits.iter().find(|(key, _)| *key == s) {
            return value.map(String::from);
        }
        let mut known = KNOWN.lock().unwrap();
        if let Some(value) = known.get(s) {
            return value.clone();
        }
        let value = job_setting(s);
        known.insert(s.to_owned(), value.clone());
        value
    })
}

/// What `job_config` gives a host for one setting.
fn job_setting(s: &str) -> Option<String> {
    if s == "DISCOVERY_CATEGORY_SOCKET" {
        return Some(CATEGORY_SOCKET.into());
    }
    for (i, job) in jobs::JOBS.iter().enumerate() {
        if s == jobs::variable(job.name(), "SOCKET") {
            return Some(job_socket(i));
        }
        if s == jobs::variable(job.name(), "INTERVAL_MS") {
            return Some("60000".into());
        }
        if s == jobs::variable(job.name(), "WAKES") {
            return Some("off".into());
        }
        if job.name() == jobs::ADDRESSED && s == jobs::variable(job.name(), "RECIPIENTS") {
            return Some("usr_b,usr_a".into());
        }
        if job.name() == jobs::SINCE && s == jobs::variable(job.name(), "FROM") {
            return Some("2027-01-15T00:00:00.000Z".into());
        }
    }
    if s == jobs::STRIPE_KEY {
        return Some("fixture-key".into());
    }
    if jobs::CLAIMS.contains(&s) {
        return Some("2".into());
    }
    if s == jobs::PREPAID_BALANCE {
        return Some("off".into());
    }
    if s == jobs::EASYPOST_KEY {
        return Some("fixture-key".into());
    }
    if s == jobs::EASYPOST_MODE {
        return Some("test".into());
    }
    if let Some(i) = jobs::VOYAGE.iter().position(|name| *name == s) {
        return Some(EMBEDS[i].into());
    }
    if let Some(i) = jobs::GOOGLE_SHOPPING.iter().position(|name| *name == s) {
        return Some(QUEUES[i].into());
    }
    if s == jobs::MERCHANT_REACH {
        return Some("dry-run".into());
    }
    if let Some(i) = jobs::MERCHANT.iter().position(|name| *name == s) {
        return Some(MERCHANT[i].into());
    }
    if s == jobs::EBAY_ENVIRONMENT || jobs::ON_REQUEST.iter().any(|asked| asked.variable == s) {
        return Some("off".into());
    }
    if s == jobs::BRINGS_PHOTOS {
        return Some("on".into());
    }
    if s == jobs::EBAY_KEYRING {
        return Some(String::new());
    }
    if jobs::catalog_providers().any(|name| name == s) {
        return Some(String::new());
    }
    let mut stops = jobs::promotion_stops().chain(catalog_imports::settings());
    if stops.any(|name| name == s) {
        return Some(String::new());
    }
    if s == jobs::IMPORTS_FOR {
        return Some("staging".into());
    }
    if jobs::SCRYDEX.contains(&s) {
        return Some(String::new());
    }
    if s == jobs::PROMOTES_IN_PRODUCTION {
        return Some("off".into());
    }
    let mut pictures = [jobs::PICTURES, jobs::PHOTOS].into_iter();
    if let Some(i) = pictures.find_map(|names| names.iter().position(|name| *name == s)) {
        return Some(PICTURES[i].into());
    }
    if s == jobs::EMAIL_PROVIDER {
        return Some("amazon-ses".into());
    }
    if let Some(i) = jobs::SES.iter().position(|name| *name == s) {
        return Some(ACCOUNT[i].into());
    }
    let evidence = jobs::EVIDENCE_BINDING.iter().chain(&jobs::EVIDENCE_BUCKET);
    if let Some((_, value)) = evidence
        .zip(BINDING.iter().chain(&BUCKET))
        .find(|(name, _)| **name == s)
    {
        return Some((*value).into());
    }
    let rest = s.strip_prefix("DISCOVERY_CATEGORY_")?;
    let (group, key) = rest.rsplit_once('_')?;
    let mut contexts = jobs::JOBS
        .iter()
        .flat_map(jobs::HostedJob::contexts)
        .chain(["control"]);
    if !contexts.any(|c| c.to_ascii_uppercase().replace('-', "_") == group) {
        return None;
    }
    let name = group.to_ascii_lowercase();
    Some(match key {
        "URL" => format!("postgresql://{name}_role:fixture@localhost:5433/{name}_db"),
        "ROLE" => format!("{name}_role"),
        "DATABASE" => format!("{name}_db"),
        "SCHEMA" => name,
        _ => return None,
    })
}

/// The settings `jobs::SES` names, in its order.
const ACCOUNT: [&str; 6] = [
    "us-east-1",
    "AKIAFIXTURE",
    "fixture-secret",
    "updates@example.test",
    "fixture-events",
    "arn:aws:ses:us-east-1:000000000000:identity/example.test",
];

/// The settings `jobs::VOYAGE` names, in its order: the incumbent's defaults.
const EMBEDS: [&str; 7] = [
    "fixture-key",
    "voyage-4-lite",
    "128",
    "15000",
    "4",
    "500",
    "10000",
];

/// The settings `jobs::GOOGLE_SHOPPING` names, in its order.
const QUEUES: [&str; 4] = ["dry-run", "100", "25", "200"];

/// The settings `jobs::EVIDENCE_BINDING` and `jobs::EVIDENCE_BUCKET` name, in their order.
const BINDING: [&str; 4] = [
    r#"{"version":1,"environment":"test","deploymentInstance":"[\"support-deployment-instance/v1\",\"fixture\",\"host\"]","bindingId":"fixture-binding","revision":1,"active":true}"#,
    "test",
    r#"["support-deployment-instance/v1","fixture","host"]"#,
    "0123456789abcdef0123456789abcdef01234567",
];
const BUCKET: [&str; 5] = [
    "fixture-evidence",
    "us-east-1",
    "fixture-key",
    "fixture-secret",
    "off",
];

/// The settings `jobs::PICTURES` names, in its order.
const PICTURES: [&str; 8] = [
    "/usr/local/bin/chase-sets-catalog-picture-maker",
    "/app/lib/libvips-cpp.so",
    "https://assets.example.test/catalog",
    "fixture-catalog",
    "us-east-1",
    "fixture-key",
    "fixture-secret",
    "off",
];

/// The settings `jobs::MERCHANT` names, in its order.
const MERCHANT: [&str; 6] = ["123456", "7890", "US", "en", "US", "FIXTURE_CREDENTIAL"];

/// The key of a service account that does not exist, made for these tests: PKCS#8, without
/// its PEM lines.
pub(crate) const SIGNING: &str = "\
    MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDUb8LNjk5GxWiirJnFdQqzSAnU9qMp48K6/G/y\
    Co+2iX4lr86p/T2gFOsuniJ3Ok+4Aj1MWGVDOdzrMW36FMGOzvanx3xgdZawPJobhtWhNp3tVVwJb7iGkfAjPAXA\
    XXAqQVnWUI6K0oyWHkXDHLYVZzWEPlVcjbGRiWCS9b1Iakn/ztbTHaHacgVSuyIXMPvigddPVYiBXAgFTjXE/Whd\
    +ET4oL0KXrNqb8KPsCX3mjtwOHdtmsN97aE40eKifw7i1vRzN41Q/7EF1ET4Ovoi7n5toBIoaSxFe5QCiI7SGMug\
    sChIlla5OBoB84DYSFjdEjW1jwbAK3WLqeUT5kfvAgMBAAECggEAB+6QWHp6w7u1N3W4XB4NozoKW/BFkVfWuoKY\
    b3IjgY5Krn+M+N3iwiplyZzP7qG3vkgfH82hIkxzyjhTQeYqf/mMTiFtrHBXiwcIPgTfzyAp72WjhRqtyiCC1d30\
    3QTgHkPIZe8mE1rfMu+4bRuSVORApEprh4Qm4Cc/+tzAD4cPB4UthsZZYzrgV5MCCQN5qjpgObe7gJDvOUmcSH0q\
    9TsXfs9NbUBCdaLwXvtwatG6NCatJ7xTATReq2c4Qs6CyweYTi8Cbaupn0SCorMBKE5Smdw42ksJBBRuopFuoi7M\
    AA1GTUOpiuwOfvW0kop85hchhbkY0txuX1p5QH64UQKBgQDs7UQZ8GGVXawW4Ysbg4d6/voqPyAmcAWWlMbdrmvu\
    OfUlTEcid0Nxd7evajQnBlYWw2K/pju93jvmeihat3w/icS01x0NJtptQDOfj7upth1YClEcvXFeykzLcK7QS1Bc\
    6zZDtV6kLTJV9I9QVtlDHh++EOHiFx8YQCtYQWOhtwKBgQDlicjgQGFuxINwb19alS2QnM3TwxwK48h/pPWoAX4u\
    QED7RsmFLLfmoKgsDcGGZUW1yvoyjp49BBaYI9bdmOjoFfh6OA5NCjpDJs2/H01tKZohc6W3iOaCJO5DmbCbuqDe\
    JI01zoooE4tsfEPpVvPnVvQuh9d0zVL1A22/de0riQKBgQCsbcEyX4+ldRbZUCw9Sew/x3GpbWeokb5/aKeSjm5e\
    Yi/XhTwACWw8GDTGpTRvcl0VE/26HPE9rY9KnXzhCMiUNV/DfQrXl39AI4luhty9Fp0khd2iXP01T2W0ab3QOf+y\
    oDxN6qGGOp53kBT9EzfrcPEJEqBSOyGWNJ1XDb/E4QKBgEAi58YBNzhEIJXiCLq+xCSMK9bnxYYlb3h7F0kCYcd6\
    nK2ZceWMQTZn3ZWxoklzMq9BL/fAceaKpeWM3hS9DRcMTImZ8CUGnpD03rhwfqnp3e9K6RsHXaEvwIOTBg39b8Wi\
    YPKP63qXO3Xsou0oJq6VVVVLD6DLXkqn0pqU0NhBAoGBAOjEBItASX7IY0L/JzissN1nEolmJwhvArPLmn+hpNzN\
    cA9XC53W+/pMNy0BBuZVJRUwa9xOcxfbujVs/3v3Jbapfa34wzL7DjzcJrJ1XIRWVVl3OdlGfk0IHKjRK4Ak/GtI\
    SEkxKw/5NNUgsdP17W7TC32x+O9bjxYbQAbuy735";

/// A private endpoint beside the category's.
fn job_socket(index: usize) -> String {
    CATEGORY_SOCKET.replace("test", &format!("job-{index}"))
}

#[test]
fn a_job_comes_with_its_interval_its_wake_decision_and_its_context() {
    use chase_sets_auth_revocation_recovery_runner::postgres as revocations;
    use chase_sets_auth_session_closure_recovery_runner::postgres as session_closures;
    use chase_sets_auth_webhook_dispatch_runner::postgres as webhooks;
    use chase_sets_catalog_authoring_jobs_runner::postgres as catalog_authoring;
    use chase_sets_catalog_bulk_review_jobs_runner::postgres as catalog_reviews;
    use chase_sets_catalog_provider_scope_refresh_runner::postgres as provider_scopes;
    use chase_sets_catalog_recompute_jobs_runner::postgres as catalog_recomputes;
    use chase_sets_channels_connection_health_runner::postgres as connection_health;
    use chase_sets_channels_drift_runner::postgres as channel_drift;
    use chase_sets_channels_ebay_card_origins_runner::postgres as ebay_origins;
    use chase_sets_channels_ebay_credential_refresh_runner::postgres as ebay_credentials;
    use chase_sets_channels_ebay_deletion_consumer_runner::postgres as ebay_deletions;
    use chase_sets_channels_ebay_listing_check_runner::postgres as ebay_listings;
    use chase_sets_channels_ebay_listing_comparison_runner::postgres as ebay_comparison;
    use chase_sets_channels_ebay_listing_label_runner::postgres as ebay_labels;
    use chase_sets_channels_ebay_listing_photos_runner::postgres as ebay_photos;
    use chase_sets_channels_ebay_listing_stock_runner::postgres as ebay_stock;
    use chase_sets_channels_ebay_orders_runner::postgres as ebay_orders;
    use chase_sets_channels_ebay_receipt_expiry_runner::postgres as ebay_receipts;
    use chase_sets_channels_ebay_setup_check_runner::postgres as ebay_setups;
    use chase_sets_channels_live_export_snapshot_runner::postgres as live_exports;
    use chase_sets_channels_observation_retry_runner::postgres::due as order_observations;
    use chase_sets_channels_outbound_operations_runner::postgres::pass as channel_outbound;
    use chase_sets_channels_tcgplayer_order_runner::postgres as tcgplayer_orders;
    use chase_sets_customer_feedback_attention_runner::postgres::digest as feedback;
    use chase_sets_discovery_embedding_enrichment_runner::postgres as search_embeddings;
    use chase_sets_discovery_google_shopping_sync_runner::postgres::{
        self as google_shopping, lanes as google_lanes,
    };
    use chase_sets_fulfillment_carrier_event_retry_runner::postgres as carrier_events;
    use chase_sets_fulfillment_postage_operation_runner::postgres as postage;
    use chase_sets_fulfillment_return_label_runner::postgres as return_labels;
    use chase_sets_inventory_channel_sku_rematch_runner::postgres as sku_rematch;
    use chase_sets_inventory_checkout_hold_expiry_runner::postgres as checkout_holds;
    use chase_sets_marketplace_managed_offer_work_runner::postgres as managed_offers;
    use chase_sets_marketplace_review_opportunity_publication_runner::postgres as opportunities;
    use chase_sets_marketplace_review_sweeps_runner::postgres as reviews;
    use chase_sets_marketplace_seller_availability_sweeps_runner::postgres as sweeps;
    use chase_sets_marketplace_unlisted_stock_runner::postgres as unlisted_stock;
    use chase_sets_ordering_api::interrupted as interrupted_orders;
    use chase_sets_ordering_payment_deadline_runner::postgres as payment_deadlines;
    use chase_sets_payments_api::reconciliation as payments;
    use chase_sets_payments_refund_effect_runner::postgres as refund_effects;
    use chase_sets_payments_wallet_funding_outcome_runner::postgres as wallet_fundings;
    use chase_sets_platform_operations_cohort_sweep_runner::postgres as cohorts;
    use chase_sets_platform_operations_gmv_runner::postgres as gmv;
    use chase_sets_pricing_bulk_reprice_jobs_runner::postgres as bulk_reprices;
    use chase_sets_pricing_forecast_ledger_runner::postgres as forecasts;
    use chase_sets_pricing_market_estimate_runner::postgres as market_estimates;
    use chase_sets_pricing_market_rollups_runner::postgres as market_rollups;
    use chase_sets_pricing_recommendation_jobs_runner::postgres as recommendations;
    use chase_sets_pricing_repricing_dry_run_jobs_runner::postgres as dry_runs;
    use chase_sets_pricing_repricing_evaluation_jobs_runner::postgres as repricing_rounds;
    use chase_sets_pricing_repricing_evaluation_runner::postgres as evaluations;
    use chase_sets_pricing_repricing_signal_runner::postgres as repricing;
    use chase_sets_projection_runner::postgres::{job::Job, lane::Lane};
    use chase_sets_settlement_liability_runner::postgres as liability;
    use chase_sets_settlement_payout_check_runner::postgres as payouts;
    use chase_sets_settlement_wallet_sweeps_runner::postgres as wallets;
    use chase_sets_support_evidence_cleanup_runner::postgres as evidence;
    use chase_sets_support_request_page_runner::postgres::deadlines as support;
    assert!(jobs::registry_valid());
    assert_eq!(
        jobs::JOBS
            .iter()
            .map(|j| (j.name(), j.verb))
            .collect::<Vec<_>>(),
        [
            (
                <sweeps::Restores as Job>::SCHEDULE.name,
                "marketplace.seller-availability-restore-sweep.run"
            ),
            (
                <sweeps::AwayStarts as Job>::SCHEDULE.name,
                "marketplace.seller-away-window-start-sweep.run"
            ),
            (
                <reviews::Window as Job>::SCHEDULE.name,
                "marketplace.review-window-sweep.run"
            ),
            (
                <reviews::Reminders as Job>::SCHEDULE.name,
                "marketplace.review-opportunity-reminder-sweep.run"
            ),
            (
                <opportunities::Publication as Job>::SCHEDULE.name,
                "marketplace.review-opportunity-publication.run"
            ),
            (
                <opportunities::Backfill as Job>::SCHEDULE.name,
                "marketplace.review-opportunity-backfill.run"
            ),
            (
                <managed_offers::ManagedOfferWork as Job>::SCHEDULE.name,
                "marketplace.managed-offer-work.run"
            ),
            (
                <managed_offers::ManagedOfferRecovery as Job>::SCHEDULE.name,
                "marketplace.managed-offer-recovery.run"
            ),
            (
                unlisted_stock::UnlistedStock::SCHEDULE.name,
                "marketplace.unlisted-stock-work.run"
            ),
            (
                <wallets::SpendHolds as Job>::SCHEDULE.name,
                "settlement.spend-hold-sweep.run"
            ),
            (
                <wallets::SellerFunds as Job>::SCHEDULE.name,
                "settlement.seller-funds-release.run"
            ),
            (
                <wallets::AccountLinkage as Job>::SCHEDULE.name,
                "settlement.account-linkage-closer.run"
            ),
            (
                <liability::LiabilityReconciliation as Job>::SCHEDULE.name,
                "settlement.liability-reconciliation.run"
            ),
            (
                payouts::PayoutReconciliation::SCHEDULE.name,
                "settlement.payout-reconciliation.run"
            ),
            (
                <payouts::RequestedPayouts as Lane>::SCHEDULE.name,
                "job:settlement.payout-reconciliation-jobs.lane-1.run"
            ),
            (
                payment_deadlines::PaymentDeadlines::SCHEDULE.name,
                "ordering.payment-deadline-sweep.run"
            ),
            (
                payment_deadlines::LostDisputes::SCHEDULE.name,
                "ordering.payment-dispute-lost.run"
            ),
            (
                payment_deadlines::RefundedOrders::SCHEDULE.name,
                "ordering.refunded-order-cancellation.run"
            ),
            (
                interrupted_orders::InterruptedOrders::SCHEDULE.name,
                "ordering.interrupted-order-release.run"
            ),
            (
                refund_effects::RefundDecisions::SCHEDULE.name,
                "payments.refund-decisions.run"
            ),
            (
                payments::PaymentReconciliation::SCHEDULE.name,
                "payments.reconciliation.run"
            ),
            (
                wallet_fundings::WalletFundingReconciliation::SCHEDULE.name,
                "payments.wallet-funding-reconciliation.run"
            ),
            (
                <market_rollups::MarketRollups as Job>::SCHEDULE.name,
                "pricing.market-rollups-closer.run"
            ),
            (
                <repricing::DriftSweep as Job>::SCHEDULE.name,
                "pricing.repricing-drift-sweep.run"
            ),
            (
                <evaluations::ActivityDigest as Job>::SCHEDULE.name,
                "pricing.repricing-activity-digest.run"
            ),
            (
                <forecasts::ForecastGrading as Job>::SCHEDULE.name,
                "pricing.forecast-grading.run"
            ),
            (
                <market_estimates::MarketEstimates as Job>::SCHEDULE.name,
                "pricing.market-estimates-closer.run"
            ),
            (
                <market_estimates::DemandCurves as Job>::SCHEDULE.name,
                "pricing.demand-curve-closer.run"
            ),
            (
                evaluations::DecisionRecovery::SCHEDULE.name,
                "pricing.evaluated-decision-recovery.run"
            ),
            (
                <recommendations::Recommendations as Lane>::SCHEDULE.name,
                "job:pricing.recommendation-jobs.lane-1.run"
            ),
            (
                <repricing_rounds::Evaluations as Lane>::SCHEDULE.name,
                "job:pricing.repricing-evaluation-jobs.lane-1.run"
            ),
            (
                <bulk_reprices::BulkReprices as Lane>::SCHEDULE.name,
                "job:pricing.bulk-reprice-jobs.lane-1.run"
            ),
            (
                <dry_runs::DryRuns as Lane>::SCHEDULE.name,
                "job:pricing.repricing-dry-run-jobs.lane-1.run"
            ),
            (
                <feedback::AttentionDigest as Job>::SCHEDULE.name,
                "customer-feedback.attention-digest.run"
            ),
            (
                support::Deadlines::SCHEDULE.name,
                "platform-operations.support-request-deadline-sweep.run"
            ),
            (
                <gmv::GmvReconciliation as Job>::SCHEDULE.name,
                "platform-operations.gmv-reconciliation.run"
            ),
            (
                <cohorts::CohortSweep as Job>::SCHEDULE.name,
                "platform-operations.seller-compliance-cohort-sweep.run"
            ),
            (
                evidence::EvidenceCleanup::SCHEDULE.name,
                "support-evidence-operation-cleanup.run"
            ),
            (
                return_labels::DeadlineSweep::SCHEDULE.name,
                "fulfillment.return-shipment-deadline-sweep.run"
            ),
            (
                return_labels::PurchaseReconciliation::SCHEDULE.name,
                "fulfillment.return-label-purchase-reconciliation.run"
            ),
            (
                return_labels::SupportLabels::SCHEDULE.name,
                "fulfillment.support-return-labels.run"
            ),
            (
                postage::LabelVoids::SCHEDULE.name,
                "fulfillment.postage-label-void-reconciliation.run"
            ),
            (
                postage::LabelPurchases::SCHEDULE.name,
                "fulfillment.channel-label-purchase-reconciliation.run"
            ),
            (
                postage::PostageOperations::SCHEDULE.name,
                "fulfillment.postage-operation-reconciliation.run"
            ),
            (
                carrier_events::CarrierEventRetry::SCHEDULE.name,
                "fulfillment.carrier-event-retry.run"
            ),
            (
                <connection_health::ConnectorLiveness as Job>::SCHEDULE.name,
                "channels.connector-liveness-sweep.run"
            ),
            (
                ebay_receipts::ReceiptExpiry::SCHEDULE.name,
                "channels.ebay-account-deletion-receipt-expiry.run"
            ),
            (
                search_embeddings::Enrichment::SCHEDULE.name,
                "discovery.search-embedding-enrichment.run"
            ),
            (
                <google_shopping::Maintenance as Job>::SCHEDULE.name,
                "discovery.google-shopping-maintenance.run"
            ),
            (
                <google_shopping::Diagnostics as Job>::SCHEDULE.name,
                "discovery.google-shopping-diagnostics.run"
            ),
            (
                <google_lanes::FullSync as Lane>::SCHEDULE.name,
                "job:discovery.google-shopping-full-sync-jobs.lane-1.run"
            ),
            (
                <google_lanes::IncrementalSync as Lane>::SCHEDULE.name,
                "job:discovery.google-shopping-incremental-sync-jobs.lane-1.run"
            ),
            (
                <google_lanes::DiagnosticsRefresh as Lane>::SCHEDULE.name,
                "job:discovery.google-shopping-diagnostics-jobs.lane-1.run"
            ),
            (
                <order_observations::OrderObservations as Job>::SCHEDULE.name,
                "channels-order-fulfillment-observations.run"
            ),
            (
                tcgplayer_orders::TcgplayerOrders::SCHEDULE.name,
                "channels-tcgplayer-orders.run"
            ),
            (
                live_exports::LiveExportSnapshots::SCHEDULE.name,
                "channels-live-export-snapshots.run"
            ),
            (
                channel_drift::DriftReconciliation::SCHEDULE.name,
                "channels-drift-reconciliation.run"
            ),
            (
                ebay_credentials::CredentialRefresh::SCHEDULE.name,
                "channels.ebay-credential-refresh.run"
            ),
            (
                ebay_setups::SetupCheck::SCHEDULE.name,
                "channels.ebay-seller-setup-reconciliation.run"
            ),
            (
                ebay_deletions::DeletionConsumer::SCHEDULE.name,
                "channels.ebay-account-deletion-consumer.run"
            ),
            (
                ebay_orders::Orders::SCHEDULE.name,
                "channels-ebay-orders.run"
            ),
            (
                channel_outbound::OutboundOperations::SCHEDULE.name,
                "job:channels.outbound-operations.lane-1.run"
            ),
            (
                ebay_listings::ListingChecks::SCHEDULE.name,
                "job:channels.ebay-listing-checks.lane-1.run"
            ),
            (
                ebay_labels::ListingLabels::SCHEDULE.name,
                "job:channels.ebay-listing-labels.lane-1.run"
            ),
            (
                ebay_stock::ListingStock::SCHEDULE.name,
                "job:channels.ebay-listing-stock.lane-1.run"
            ),
            (
                ebay_photos::ListingPhotos::SCHEDULE.name,
                "job:channels.ebay-listing-photos.lane-1.run"
            ),
            (
                ebay_comparison::ListingComparison::SCHEDULE.name,
                "channels.ebay-listing-comparison.run"
            ),
            (
                ebay_origins::CardOrigins::SCHEDULE.name,
                "channels.ebay-card-origins.run"
            ),
            (
                sku_rematch::ChannelSkuRematch::SCHEDULE.name,
                "inventory.channel-sku-rematch.run"
            ),
            (
                checkout_holds::CheckoutHoldExpiry::SCHEDULE.name,
                "inventory.checkout-hold-expiry.run"
            ),
            (
                import_batches::ImportBatches::SCHEDULE.name,
                "job:inventory.import-batch-jobs.lane-1.run"
            ),
            (
                provider_scopes::ScopeRefresh::SCHEDULE.name,
                "catalog.provider-scope-refresh.run"
            ),
            (
                catalog_recomputes::ProductMeasureSweep::SCHEDULE.name,
                "catalog.product-measure-sweep.run"
            ),
            (
                catalog_recomputes::DisplayIdentityRecompute::SCHEDULE.name,
                "catalog.display-identity-recompute.run"
            ),
            (
                <catalog_authoring::Authoring as Lane>::SCHEDULE.name,
                "job:catalog.authoring-bulk-jobs.lane-1.run"
            ),
            (
                <catalog_reviews::BulkReviews as Lane>::SCHEDULE.name,
                "job:catalog.source-observation-bulk-jobs.lane-1.run"
            ),
            (
                <catalog_reviews::SecondBulkReviews as Lane>::SCHEDULE.name,
                "job:catalog.source-observation-bulk-jobs.lane-2.run"
            ),
            (
                <catalog_imports::Imports as Lane>::SCHEDULE.name,
                "job:catalog.source-observation-integration-jobs.lane-1.run"
            ),
            (
                retention::RetentionSweeps::SCHEDULE.name,
                "retention-sweeps.run"
            ),
            (
                durable_jobs::DurableJobs::SCHEDULE.name,
                "durable-jobs.retention.run"
            ),
            (
                work_signals::WorkSignals::SCHEDULE.name,
                "work-signals.cleanup.run"
            ),
            (
                realtime_outbox::Catalog::SCHEDULE.name,
                "catalog.realtime-outbox-cleanup.run"
            ),
            (
                realtime_outbox::Discovery::SCHEDULE.name,
                "discovery.realtime-outbox-cleanup.run"
            ),
            (
                realtime_outbox::Marketplace::SCHEDULE.name,
                "marketplace.realtime-outbox-cleanup.run"
            ),
            (
                realtime_outbox::PlatformOperations::SCHEDULE.name,
                "platform-operations.realtime-outbox-cleanup.run"
            ),
            (
                realtime_outbox::Pricing::SCHEDULE.name,
                "pricing.realtime-outbox-cleanup.run"
            ),
            (
                revocations::RevocationRecovery::SCHEDULE.name,
                "auth.agent-grant-revocation-recovery.run"
            ),
            (
                webhooks::WebhookDispatch::SCHEDULE.name,
                "auth.agent-webhook-dispatcher.run"
            ),
            (
                session_closures::ClosureRecovery::SCHEDULE.name,
                "auth.session-closure-recovery.run"
            ),
            (
                dispatchers::Auth::SCHEDULE.name,
                "auth.notification-dispatcher.run"
            ),
            (
                dispatchers::Discovery::SCHEDULE.name,
                "discovery.notification-dispatcher.run"
            ),
            (
                dispatchers::Fulfillment::SCHEDULE.name,
                "fulfillment.notification-dispatcher.run"
            ),
            (
                dispatchers::Marketplace::SCHEDULE.name,
                "marketplace.notification-dispatcher.run"
            ),
            (
                dispatchers::Notifications::SCHEDULE.name,
                "notifications.notification-dispatcher.run"
            ),
            (
                dispatchers::Ordering::SCHEDULE.name,
                "ordering.notification-dispatcher.run"
            ),
            (
                dispatchers::Payments::SCHEDULE.name,
                "payments.notification-dispatcher.run"
            ),
            (
                dispatchers::PlatformOperations::SCHEDULE.name,
                "platform-operations.notification-dispatcher.run"
            ),
            (
                dispatchers::PublicPresence::SCHEDULE.name,
                "public-presence.notification-dispatcher.run"
            ),
            (
                dispatchers::Settlement::SCHEDULE.name,
                "settlement.notification-dispatcher.run"
            ),
        ]
    );
    // The host's limit covers every job's own.
    for job in jobs::JOBS {
        assert!(job.schedule.pass_timeout < PASS_LIMIT, "{}", job.name());
    }
    let restores = &jobs::JOBS[0];
    let names = ["SOCKET", "INTERVAL_MS", "WAKES"].map(|s| jobs::variable(restores.name(), s));
    let [socket, interval, wakes] = [&names[0], &names[1], &names[2]].map(String::as_str);
    assert_eq!(
        socket,
        "NATIVE_JOB_MARKETPLACE_SELLER_AVAILABILITY_RESTORE_SWEEP_SOCKET"
    );
    // A lane of durable work is named as its incumbent runner is.
    assert_eq!(
        jobs::variable("job:pricing.recommendation-jobs.lane-1", "SOCKET"),
        "NATIVE_JOB_JOB_PRICING_RECOMMENDATION_JOBS_LANE_1_SOCKET"
    );

    let on = job_config(&[]).unwrap();
    assert_eq!(on.jobs.len(), jobs::JOBS.len());
    assert!(on.shared.is_empty() && on.multi.is_empty());
    assert_eq!(on.jobs[0].interval_ms, 60_000);
    assert_eq!(on.jobs[0].socket, job_socket(0));
    // It works under its context's role and is leased on control under its own.
    let (target, control) = on.job_endpoints(restores).unwrap();
    assert_eq!(
        [&target, &control].map(|e| (e.role, e.database, e.schema)),
        [
            ("marketplace_role", "marketplace_db", "marketplace"),
            ("control_role", "control_db", "control"),
        ]
    );
    let binding = on.job_binding(restores).unwrap();
    assert_eq!(
        job_fingerprint("build-1", &restores.schedule, 60_000, &binding).unwrap(),
        "fingerprint v1 build=build-1 job=marketplace.seller-availability-restore-sweep \
         target=marketplace lease=job:marketplace.seller-availability-restore-sweep \
         interval=60000 marketplace=marketplace_db.marketplace.marketplace_role@localhost:5433 \
         control=control_db.control.control_role@localhost:5433\n"
    );
    assert!(job_fingerprint("not a build", &restores.schedule, 60_000, &binding).is_none());

    // Its appends notify the relay only as decided, once for the context.
    assert!(on.commit_wakes().is_empty());
    let named = Some("marketplace");
    let notifying = job_config(&[(wakes, named)]).unwrap();
    assert_eq!(notifying.commit_wakes(), ["marketplace"]);
    let other = jobs::variable(jobs::JOBS[1].name(), "WAKES");
    let both = job_config(&[(wakes, named), (&other, named)]).unwrap();
    assert_eq!(both.commit_wakes(), ["marketplace"]);

    // None of its settings leaves it off; some of them, or a bad one, is refused.
    let alone = job_config(&[(socket, None), (interval, None), (wakes, None)]).unwrap();
    assert_eq!(alone.jobs.len(), jobs::JOBS.len() - 1);
    for setting in [socket, interval, wakes] {
        assert!(job_config(&[(setting, None)]).is_none(), "{setting}");
    }
    for bad in ["", "0", "-1", "+5", "007", "1.5", "60s", "2147483648"] {
        assert!(job_config(&[(interval, Some(bad))]).is_none(), "{bad}");
    }
    assert!(job_config(&[(wakes, Some("true"))]).is_none());
    // Its socket is its own, and a private endpoint.
    for taken in [CATEGORY_SOCKET, job_socket(1).as_str(), "relative.sock"] {
        assert!(job_config(&[(socket, Some(taken))]).is_none(), "{taken}");
    }
    // Its context is bound with it, whole.
    const KEYS: [&str; 4] = [
        "DISCOVERY_CATEGORY_MARKETPLACE_URL",
        "DISCOVERY_CATEGORY_MARKETPLACE_ROLE",
        "DISCOVERY_CATEGORY_MARKETPLACE_DATABASE",
        "DISCOVERY_CATEGORY_MARKETPLACE_SCHEMA",
    ];
    assert!(job_config(&KEYS.map(|key| (key, None))).is_none());
    for key in KEYS {
        assert!(job_config(&[(key, None)]).is_none(), "{key}");
    }
}

/// It may append to its further contexts too. The worker names each whose appends notify the
/// relay.
#[test]
fn a_job_notifies_the_relay_for_each_of_its_contexts_that_is_named() {
    let wakes = jobs::variable("auth.agent-grant-revocation-recovery", "WAKES");
    let woken = |named: &str| Some(job_config(&[(&wakes, Some(named))])?.commit_wakes());
    assert_eq!(
        woken("identity,payments").unwrap(),
        ["identity", "payments"]
    );
    assert_eq!(woken("payments").unwrap(), ["payments"]);
    assert!(woken("off").unwrap().is_empty());
    for bad in [
        "",
        "on",
        "payments,",
        "payments, identity",
        "payments,payments",
        "payments,off",
        "payments,ordering",
        "control",
    ] {
        assert!(woken(bad).is_none(), "{bad}");
    }
}

#[test]
fn only_the_job_that_addresses_people_comes_with_whom() {
    let recipients = jobs::variable(jobs::ADDRESSED, "RECIPIENTS");
    assert_eq!(
        recipients,
        "NATIVE_JOB_CUSTOMER_FEEDBACK_ATTENTION_DIGEST_RECIPIENTS"
    );
    let addressed = |edits: &[(&str, Option<&str>)]| {
        let config = job_config(edits)?;
        let mut jobs = config.jobs.into_iter();
        let job = jobs.find(|j| j.job.name() == jobs::ADDRESSED).unwrap();
        assert!(jobs.all(|j| j.recipients.is_none()));
        job.recipients
    };
    assert_eq!(addressed(&[]).unwrap(), ["usr_b", "usr_a"]);
    // Nobody is an answer; no answer, or a list with a gap, is refused.
    let nobody: Vec<String> = addressed(&[(&recipients, Some(""))]).unwrap();
    assert!(nobody.is_empty());
    for bad in [None, Some(","), Some("usr_a,"), Some("usr_a,,usr_b")] {
        assert!(job_config(&[(&recipients, bad)]).is_none(), "{bad:?}");
    }
    let other = jobs::variable(jobs::JOBS[0].name(), "RECIPIENTS");
    assert!(job_config(&[(&other, Some("usr_a"))]).is_none());
    // They do not come without the job.
    let off = ["SOCKET", "INTERVAL_MS", "WAKES"].map(|s| jobs::variable(jobs::ADDRESSED, s));
    let mut edits: Vec<_> = off.iter().map(|name| (name.as_str(), None)).collect();
    assert!(job_config(&edits).is_none());
    edits.push((&recipients, None));
    assert_eq!(job_config(&edits).unwrap().jobs.len(), jobs::JOBS.len() - 1);
}

#[test]
fn only_the_job_that_acts_on_nothing_from_before_a_time_comes_with_that() {
    let from = jobs::variable(jobs::SINCE, "FROM");
    assert_eq!(from, "NATIVE_JOB_ORDERING_PAYMENT_DISPUTE_LOST_FROM");
    for job in job_config(&[]).unwrap().jobs {
        let own = (job.job.name() == jobs::SINCE).then_some("2027-01-15T00:00:00.000Z");
        assert_eq!(job.from.as_deref(), own);
    }
    for bad in [
        None,
        Some(""),
        Some("2027-01-15"),
        Some("2027-01-15T00:00:00Z"),
    ] {
        assert!(job_config(&[(&from, bad)]).is_none(), "{bad:?}");
    }
    let other = jobs::variable(jobs::JOBS[0].name(), "FROM");
    assert!(job_config(&[(&other, Some("2027-01-15T00:00:00.000Z"))]).is_none());
    // It does not come without the job.
    let off = ["SOCKET", "INTERVAL_MS", "WAKES"].map(|s| jobs::variable(jobs::SINCE, s));
    let mut edits: Vec<_> = off.iter().map(|name| (name.as_str(), None)).collect();
    assert!(job_config(&edits).is_none());
    edits.push((&from, None));
    assert_eq!(job_config(&edits).unwrap().jobs.len(), jobs::JOBS.len() - 1);
}

#[test]
fn only_the_jobs_that_ask_stripe_come_with_its_account() {
    assert!(job_config(&[]).unwrap().stripe.is_some());
    assert!(
        jobs::PAID
            .iter()
            .all(|name| jobs::JOBS.iter().any(|j| j.name() == *name))
    );
    let base = |text| job_config(&[(jobs::STRIPE_BASE, Some(text))]);
    assert!(base("https://stripe.example.test").is_some());
    for bad in ["", "http://stripe.example.test", "https://a@stripe.test"] {
        assert!(base(bad).is_none(), "{bad}");
    }
    for bad in [None, Some(""), Some("sk test")] {
        assert!(job_config(&[(jobs::STRIPE_KEY, bad)]).is_none(), "{bad:?}");
    }
    // It comes with any of them, and not without all.
    let settings = |job: &str| ["SOCKET", "INTERVAL_MS", "WAKES"].map(|s| jobs::variable(job, s));
    let without = |jobs: &[&str], more: &[(&str, Option<&str>)]| {
        let off: Vec<String> = jobs.iter().flat_map(|job| settings(job)).collect();
        let off = off.iter().map(|name| (name.as_str(), None));
        job_config(&off.chain(more.iter().copied()).collect::<Vec<_>>())
    };
    for only in 0..jobs::PAID.len() {
        let mut others = jobs::PAID.to_vec();
        let funding = jobs::FUNDED.contains(&others.remove(only));
        let prepaid = (jobs::PREPAID_BALANCE, funding.then_some("off"));
        assert!(without(&others, &[prepaid]).unwrap().stripe.is_some());
    }
    let off = (jobs::PREPAID_BALANCE, None);
    assert!(without(jobs::PAID, &[off]).is_none());
    let (key, base) = ((jobs::STRIPE_KEY, None), "https://stripe.example.test");
    assert!(without(jobs::PAID, &[off, key]).unwrap().stripe.is_none());
    assert!(without(jobs::PAID, &[off, key, (jobs::STRIPE_BASE, Some(base))]).is_none());
}

#[test]
fn only_the_jobs_and_the_group_that_work_with_added_funds_come_with_the_prepaid_setting() {
    let said = |text| {
        let config = job_config(&[(jobs::PREPAID_BALANCE, text)])?;
        config.prepaid_balance
    };
    assert_eq!(
        (said(Some("on")), said(Some("off"))),
        (Some(true), Some(false))
    );
    for bad in [None, Some(""), Some("true"), Some("On")] {
        assert!(
            job_config(&[(jobs::PREPAID_BALANCE, bad)]).is_none(),
            "{bad:?}"
        );
    }
    let settings = |job: &str| ["SOCKET", "INTERVAL_MS", "WAKES"].map(|s| jobs::variable(job, s));
    // It comes with either job, and not without both.
    let off: Vec<String> = jobs::FUNDED.iter().flat_map(|job| settings(job)).collect();
    for only in off.chunks(3) {
        let others: Vec<_> = off.iter().filter(|name| !only.contains(name)).collect();
        let others: Vec<_> = others.iter().map(|name| (name.as_str(), None)).collect();
        assert_eq!(job_config(&others).unwrap().prepaid_balance, Some(false));
    }
    let mut edits: Vec<_> = off.iter().map(|name| (name.as_str(), None)).collect();
    assert!(job_config(&edits).is_none());
    let (socket, wakes) = (
        shared::socket_variable(jobs::FUNDING_GROUP),
        shared::wakes_variable(jobs::FUNDING_GROUP),
    );
    let mut group = edits.clone();
    group.extend([
        (socket.as_str(), Some("/run/funding.sock")),
        (wakes.as_str(), Some("off")),
    ]);
    group.push((jobs::PREPAID_BALANCE, Some("on")));
    assert_eq!(job_config(&group).unwrap().prepaid_balance, Some(true));
    group.last_mut().unwrap().1 = None;
    assert!(job_config(&group).is_none());
    edits.push((jobs::PREPAID_BALANCE, None));
    assert_eq!(job_config(&edits).unwrap().prepaid_balance, None);
}

#[test]
fn only_the_jobs_that_ask_easypost_come_with_its_account() {
    assert!(job_config(&[]).unwrap().easypost.is_some());
    assert!(
        jobs::POSTAL
            .iter()
            .all(|name| jobs::JOBS.iter().any(|j| j.name() == *name))
    );
    let base = |text| job_config(&[(jobs::EASYPOST_BASE, Some(text))]);
    assert!(base("https://easypost.example.test/v2").is_some());
    for bad in [
        "",
        "http://easypost.example.test/v2",
        "https://a@easypost.test",
    ] {
        assert!(base(bad).is_none(), "{bad}");
    }
    for bad in [None, Some(""), Some("a key"), Some("a:key")] {
        assert!(
            job_config(&[(jobs::EASYPOST_KEY, bad)]).is_none(),
            "{bad:?}"
        );
    }
    for bad in [None, Some(""), Some("live")] {
        assert!(
            job_config(&[(jobs::EASYPOST_MODE, bad)]).is_none(),
            "{bad:?}"
        );
    }
    let mode = |text| job_config(&[(jobs::EASYPOST_MODE, Some(text))]).unwrap();
    let production = mode("production").easypost.unwrap();
    assert_eq!(production.mode(), chase_sets_easypost::Mode::Production);
    // It comes with either job, and not without both.
    let off: Vec<Vec<String>> = jobs::POSTAL
        .iter()
        .map(|job| ["SOCKET", "INTERVAL_MS", "WAKES"].map(|s| jobs::variable(job, s)))
        .map(Vec::from)
        .collect();
    let without = |names: &[String]| -> Vec<(String, Option<&str>)> {
        names.iter().map(|name| (name.clone(), None)).collect()
    };
    let config = |edits: &[(String, Option<&str>)]| {
        let edits: Vec<_> = edits.iter().map(|(n, v)| (n.as_str(), *v)).collect();
        job_config(&edits)
    };
    for one in &off {
        assert!(config(&without(one)).unwrap().easypost.is_some());
    }
    let mut edits = without(&off.concat());
    assert!(config(&edits).is_none());
    edits.push((jobs::EASYPOST_KEY.into(), None));
    assert!(config(&edits).is_none());
    edits.push((jobs::EASYPOST_MODE.into(), None));
    assert!(config(&edits).unwrap().easypost.is_none());
    edits.push((
        jobs::EASYPOST_BASE.into(),
        Some("https://easypost.example.test/v2"),
    ));
    assert!(config(&edits).is_none());
}

/// A keyring as the worker writes it, of one new key.
pub(crate) fn keyring() -> String {
    const DIGITS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut drawn = [0; 42];
    getrandom::fill(&mut drawn).unwrap();
    let key: String = drawn
        .iter()
        .map(|b| char::from(DIGITS[usize::from(b % 64)]))
        .collect();
    // The last of 32 bytes leaves two bits of its digit unused.
    format!(r#"{{"activeKeyId":"one","keys":[{{"keyId":"one","keyBase64":"{key}A="}}]}}"#)
}

#[test]
fn only_the_jobs_that_work_with_ebay_come_with_the_application_and_the_keyring() {
    let registered = |name: &&str| jobs::JOBS.iter().any(|j| j.name() == *name);
    assert!(jobs::SELLING.iter().all(registered));
    let [id, secret, ru_name] = jobs::EBAY;
    let ring = keyring();
    // A worker that has neither says so of both.
    let neither = job_config(&[]).unwrap().ebay.unwrap();
    assert!(neither.ebay.is_none() && neither.keyring.is_none());
    let application = [
        (jobs::EBAY_ENVIRONMENT, Some("sandbox")),
        (id, Some("fixture-client")),
        (secret, Some("SBX-fixture")),
        (ru_name, Some("fixture-name")),
        (jobs::EBAY_KEYRING, Some(ring.as_str())),
    ];
    let whole = job_config(&application).unwrap().ebay.unwrap();
    assert_eq!(
        whole.ebay.unwrap().environment(),
        chase_sets_channels_ebay::Environment::Sandbox
    );
    assert!(whole.keyring.is_some());
    let with = |setting: &str, value: Option<&str>| {
        let edits =
            application.map(|(name, own)| (name, if name == setting { value } else { own }));
        job_config(&edits).is_some()
    };
    assert!(with(jobs::EBAY_KEYRING, Some("")));
    for (setting, bad) in [
        (jobs::EBAY_ENVIRONMENT, Some("off")),
        (jobs::EBAY_ENVIRONMENT, Some("live")),
        // The secret is the sandbox's.
        (jobs::EBAY_ENVIRONMENT, Some("production")),
        (jobs::EBAY_ENVIRONMENT, None),
        (id, Some(" ")),
        (id, None),
        (secret, Some("PRD-fixture")),
        (secret, None),
        (ru_name, Some("a\nb")),
        (ru_name, None),
        (jobs::EBAY_KEYRING, Some("{}")),
        (jobs::EBAY_KEYRING, None),
    ] {
        assert!(!with(setting, bad), "{setting} {bad:?}");
    }
    // It comes with any of the jobs, and not without them all.
    let off: Vec<[String; 3]> = jobs::SELLING
        .iter()
        .map(|job| ["SOCKET", "INTERVAL_MS", "WAKES"].map(|s| jobs::variable(job, s)))
        .collect();
    let without = |names: &[String], more: &[(&'static str, Option<&'static str>)]| {
        let gone = names.iter().map(|name| (name.as_str(), None));
        job_config(&gone.chain(more.iter().copied()).collect::<Vec<_>>())
    };
    let [labels, stock] = jobs::ON_REQUEST.map(|asked| (asked.variable, None));
    for (job, one) in jobs::SELLING.iter().zip(&off) {
        let own = jobs::ON_REQUEST.iter().filter(|asked| asked.job == *job);
        let mut more: Vec<_> = own.map(|asked| (asked.variable, None)).collect();
        if *job == jobs::PHOTOGRAPHING {
            more.extend(photo_settings());
        }
        assert!(without(one, &more).unwrap().ebay.is_some());
    }
    let all = off.concat();
    let without = |left: &[(&'static str, Option<&'static str>)]| {
        without(&all, &[left, &photo_settings()].concat())
    };
    let (environment, ring) = ((jobs::EBAY_ENVIRONMENT, None), (jobs::EBAY_KEYRING, None));
    for left in [
        &[labels, stock][..],
        &[labels, stock, environment],
        &[labels, stock, ring],
        &[labels, environment, ring],
        &[environment, ring],
    ] {
        assert!(without(left).is_none());
    }
    let none = [labels, stock, environment, ring];
    assert!(without(&none).unwrap().ebay.is_none());
    let one = (id, Some("fixture-client"));
    assert!(without(&[labels, stock, environment, ring, one]).is_none());
}

/// Every setting of the job that brings photos, left out.
fn photo_settings() -> Vec<(&'static str, Option<&'static str>)> {
    let alone = [jobs::BRINGS_PHOTOS, jobs::PHOTOS_ENDPOINT];
    let names = alone.into_iter().chain(jobs::PHOTOS);
    names.map(|name| (name, None)).collect()
}

#[test]
fn the_job_that_brings_photos_comes_with_where_they_go_while_sellers_may_ask_for_it() {
    assert!(jobs::SELLING.contains(&jobs::PHOTOGRAPHING));
    let read =
        |edits: &[(&'static str, Option<&'static str>)]| Some(job_config(edits)?.listing_photos);
    assert!(matches!(read(&[]), Some(Some(Some(_)))));
    for name in jobs::PHOTOS {
        for bad in [None, Some(""), Some("not this")] {
            // Any words may be a key.
            let is_key = name.ends_with("_KEY") || name.ends_with("_ID");
            if !is_key || bad != Some("not this") {
                assert!(read(&[(name, bad)]).is_none(), "{name} {bad:?}");
            }
        }
    }
    let endpoint = |text| read(&[(jobs::PHOTOS_ENDPOINT, Some(text))]);
    assert!(endpoint("https://objects.example.test").is_some());
    assert!(endpoint("http://objects.example.test").is_none());
    for bad in [None, Some(""), Some("true")] {
        assert!(read(&[(jobs::BRINGS_PHOTOS, bad)]).is_none(), "{bad:?}");
    }

    // None of it comes while sellers may not ask for it, nor without the job.
    let brings = |value| (jobs::BRINGS_PHOTOS, value);
    // The first of two edits of a setting counts.
    let off = [&[brings(Some("off"))], &photo_settings()[..]].concat();
    assert!(matches!(read(&off), Some(Some(None))));
    let own = ["SOCKET", "INTERVAL_MS", "WAKES"].map(|s| jobs::variable(jobs::PHOTOGRAPHING, s));
    let without = |more: &[(&'static str, Option<&'static str>)]| {
        let gone = own.iter().map(|name| (name.as_str(), None));
        let edits = more.iter().copied().chain(gone);
        let edits: Vec<_> = edits.chain(photo_settings()).collect();
        Some(job_config(&edits)?.listing_photos)
    };
    assert!(matches!(without(&[]), Some(None)));
    assert!(without(&[brings(Some("off"))]).is_none());
    for name in jobs::PHOTOS.into_iter().chain([jobs::PHOTOS_ENDPOINT]) {
        assert!(without(&[(name, Some("on"))]).is_none(), "{name}");
        assert!(
            read(&[&[(name, Some("on"))], &off[..]].concat()).is_none(),
            "{name}"
        );
    }
}

#[test]
fn a_job_sellers_ask_for_comes_with_whether_they_may_and_no_other_does() {
    for (n, asked) in jobs::ON_REQUEST.iter().enumerate() {
        assert!(jobs::SELLING.contains(&asked.job));
        let said = |text| job_config(&[(asked.variable, text)])?.on_request[n];
        assert_eq!(
            (said(Some("on")), said(Some("off"))),
            (Some(true), Some(false))
        );
        for bad in [None, Some(""), Some("true"), Some("On")] {
            assert!(job_config(&[(asked.variable, bad)]).is_none(), "{bad:?}");
        }
        let settings = ["SOCKET", "INTERVAL_MS", "WAKES"].map(|s| jobs::variable(asked.job, s));
        let mut edits: Vec<_> = settings.iter().map(|name| (name.as_str(), None)).collect();
        assert!(job_config(&edits).is_none());
        edits.push((asked.variable, None));
        assert_eq!(job_config(&edits).unwrap().on_request[n], None);
    }
}

#[test]
fn only_the_job_that_asks_voyage_comes_with_its_account() {
    let voyage = job_config(&[]).unwrap().voyage.unwrap();
    assert_eq!(
        *voyage.settings(),
        chase_sets_discovery_voyage::Settings::default()
    );
    assert!(jobs::JOBS.iter().any(|j| j.name() == jobs::EMBEDDING));
    let [key, model, numbers @ ..] = jobs::VOYAGE;
    for bad in [None, Some(""), Some("a key")] {
        assert!(job_config(&[(key, bad)]).is_none(), "{bad:?}");
    }
    for bad in [None, Some(""), Some("a model")] {
        assert!(job_config(&[(model, bad)]).is_none(), "{bad:?}");
    }
    for name in numbers {
        assert!(job_config(&[(name, Some("1"))]).is_some(), "{name}");
        for bad in [
            None,
            Some(""),
            Some("0"),
            Some("-1"),
            Some("+5"),
            Some("1.5"),
        ] {
            assert!(job_config(&[(name, bad)]).is_none(), "{name} {bad:?}");
        }
    }
    // A batch Voyage takes, and a request that ends within a pass.
    let [batch, timeout, ..] = numbers;
    for (name, most, more) in [(batch, "1000", "1001"), (timeout, "45000", "45001")] {
        assert!(job_config(&[(name, Some(most))]).is_some(), "{name}");
        assert!(job_config(&[(name, Some(more))]).is_none(), "{name}");
    }
    // Its key goes to Voyage, or to a stand-in on this machine.
    let base = |text| job_config(&[(jobs::VOYAGE_BASE, Some(text))]);
    assert!(base("http://127.0.0.1:1/v1/embeddings").is_some());
    for bad in [
        "",
        "http://voyage.example.test",
        "https://voyage.example.test",
    ] {
        assert!(base(bad).is_none(), "{bad}");
    }
    // None of it comes without the job.
    let off = ["SOCKET", "INTERVAL_MS", "WAKES"].map(|s| jobs::variable(jobs::EMBEDDING, s));
    let mut edits: Vec<_> = off.iter().map(|name| (name.as_str(), None)).collect();
    assert!(job_config(&edits).is_none());
    edits.extend(jobs::VOYAGE.map(|name| (name, None)));
    assert!(job_config(&edits).unwrap().voyage.is_none());
    for kept in jobs::VOYAGE {
        let mut edits = edits.clone();
        edits.retain(|(name, _)| *name != kept);
        assert!(job_config(&edits).is_none(), "{kept}");
    }
    edits.push((jobs::VOYAGE_BASE, Some("http://127.0.0.1:1/v1/embeddings")));
    assert!(job_config(&edits).is_none());
}

#[test]
fn only_the_jobs_that_queue_work_for_google_come_with_what_they_queue() {
    use chase_sets_discovery_google_shopping_sync_runner::{Mode, Settings};
    assert!(
        jobs::QUEUING
            .iter()
            .all(|name| jobs::JOBS.iter().any(|j| j.name() == *name))
    );
    let given = |edits: &[(&str, Option<&str>)]| job_config(edits).unwrap().google_shopping;
    let settings = |mode| Some(Settings::new(mode, 100.0, 25.0, 200.0));
    assert_eq!(given(&[]), settings(Mode::DryRun));
    let [mode, numbers @ ..] = jobs::GOOGLE_SHOPPING;
    assert_eq!(given(&[(mode, Some("live"))]), settings(Mode::Live));
    // Work is never sent because the worker did not say.
    for bad in [None, Some(""), Some("Live"), Some("test")] {
        assert!(job_config(&[(mode, bad)]).is_none(), "{bad:?}");
    }
    for name in numbers {
        // The worker's own setting is any positive number.
        for good in ["0.5", "1e+21"] {
            assert!(job_config(&[(name, Some(good))]).is_some(), "{name} {good}");
        }
        for bad in [
            None,
            Some(""),
            Some("0"),
            Some("-1"),
            Some("NaN"),
            Some("inf"),
        ] {
            assert!(job_config(&[(name, bad)]).is_none(), "{name} {bad:?}");
        }
    }
    // They come with either job, and not without both.
    let off: Vec<Vec<String>> = jobs::QUEUING
        .iter()
        .map(|job| ["SOCKET", "INTERVAL_MS", "WAKES"].map(|s| jobs::variable(job, s)))
        .map(Vec::from)
        .collect();
    let both = off.concat();
    let without = |names: &[String]| {
        let edits: Vec<_> = names.iter().map(|name| (name.as_str(), None)).collect();
        job_config(&edits)
    };
    for one in &off {
        assert!(without(one).unwrap().google_shopping.is_some());
    }
    assert!(without(&both).is_none());
    let mut edits: Vec<_> = both.iter().map(|name| (name.as_str(), None)).collect();
    edits.extend(jobs::GOOGLE_SHOPPING.map(|name| (name, None)));
    assert!(job_config(&edits).unwrap().google_shopping.is_none());
    for kept in jobs::GOOGLE_SHOPPING {
        let mut edits = edits.clone();
        edits.retain(|(name, _)| *name != kept);
        assert!(job_config(&edits).is_none(), "{kept}");
    }
}

/// One right and one wrong value, at least, of each setting the incumbent's `config.ts`
/// checks. What a live sync may be sent with is above all approved, and a dry run is given
/// nothing to send with.
#[test]
fn only_the_lanes_that_ask_google_come_with_a_merchant_account_the_incumbent_takes() {
    use chase_sets_google_merchant::Mode;
    type Edits<'a> = Vec<(&'a str, Option<&'a str>)>;
    let lanes = jobs::JOBS.iter().filter(|job| job.schedule.is_lane());
    let asking = lanes.filter(|job| job.name().starts_with("job:discovery.google-shopping-"));
    assert_eq!(
        asking.map(|job| job.name()).collect::<Vec<_>>(),
        jobs::MERCHANDISING
    );
    let (reach, approval) = (jobs::MERCHANT_REACH, jobs::MERCHANT_APPROVAL);
    let (key, base) = (jobs::MERCHANT_CREDENTIAL, jobs::MERCHANT_BASE);
    let account = |private: &str| {
        format!(
            r#"{{"client_email":"sync@fixture.test","private_key":"-----BEGIN PRIVATE KEY-----\n{private}\n-----END PRIVATE KEY-----\n"}}"#
        )
    };
    let credential = account(SIGNING);
    let dry: Edits = vec![(reach, Some("dry-run"))];
    let live: Edits = vec![
        (reach, Some("live")),
        (approval, Some("OPS-41")),
        (key, Some(&credential)),
    ];
    let mut off: Edits = jobs::MERCHANT.map(|name| (name, None)).to_vec();
    off.push((reach, Some("off")));
    // The first setting of a name counts.
    let read = |asked, edits: &[(&str, Option<&str>)], reach: &Edits| {
        let edits = [edits, reach].concat();
        config::merchant_account(asked, |name| {
            if let Some((_, value)) = edits.iter().find(|(key, _)| *key == name) {
                return value.map(String::from);
            }
            let known = jobs::MERCHANT.iter().position(|known| *known == name)?;
            Some(MERCHANT[known].into())
        })
    };
    let with = |edits: &[(&str, Option<&str>)], reach: &Edits| {
        read(true, edits, reach).map(|merchant| merchant.expect("a merchant for its lanes"))
    };

    // Whether a live job gets something to ask with, and whether the lanes queue one.
    let far = |reach: &Edits| {
        let merchant = with(&[], reach).unwrap();
        (merchant.client(Mode::Live).is_some(), merchant.mode())
    };
    assert_eq!(far(&off), (true, Mode::DryRun));
    assert_eq!(far(&dry), (false, Mode::DryRun));
    assert_eq!(far(&live), (true, Mode::Live));
    for bad in [None, Some(""), Some("Live"), Some("on")] {
        assert!(with(&[(reach, bad)], &live).is_none(), "{bad:?}");
    }

    let [id, source, country, language, feed_label, secret_name] = jobs::MERCHANT;
    let checks: [(&str, &[&str], &[&str]); 6] = [
        (id, &["9"], &["", "12/34"]),
        (source, &["a_1-b"], &["", "a b"]),
        (country, &["CA"], &["", "us", "USA"]),
        (language, &["de", "en-US"], &["", "EN", "eng", "en-us"]),
        (feed_label, &["US-2"], &["", "U S"]),
        (secret_name, &["ANOTHER_CREDENTIAL"], &[""]),
    ];
    for reach in [&dry, &live] {
        for (name, right, wrong) in checks {
            for right in right {
                assert!(with(&[(name, Some(right))], reach).is_some(), "{right}");
            }
            assert!(with(&[(name, None)], reach).is_none(), "{name}");
            for wrong in wrong {
                assert!(with(&[(name, Some(wrong))], reach).is_none(), "{wrong:?}");
            }
        }
        // A reference that is given has to name a record, in a dry run too.
        assert!(with(&[(approval, Some(" LAUNCH-2026 "))], reach).is_some());
        for wrong in ["", " ", "OPS-4", "tbd", "Placeholder", " launch-000 "] {
            let refused = with(&[(approval, Some(wrong))], reach);
            assert!(refused.is_none(), "{wrong:?}");
        }
    }
    // Only a dry run goes without one.
    assert!(with(&[(approval, None)], &dry).is_some());
    assert!(with(&[(approval, None)], &live).is_none());
    // A live sync has a key to sign in with, and a dry run may not even be given one.
    let malformed = account("AQIDBA==");
    for bad in [None, Some(""), Some("{}"), Some(malformed.as_str())] {
        assert!(with(&[(key, bad)], &live).is_none(), "{bad:?}");
    }
    assert!(with(&[(key, Some(&credential))], &dry).is_none());
    // It goes to Google, or to a stand-in on this machine.
    let here = Some("http://127.0.0.1:1");
    assert!(with(&[(base, here)], &live).is_some());
    assert!(with(&[(base, here)], &dry).is_none());
    for bad in [
        "",
        "http://google.example.test",
        "https://google.example.test",
    ] {
        assert!(with(&[(base, Some(bad))], &live).is_none(), "{bad}");
    }
    // A sync that is off has no account.
    let given = [("7", id), ("OPS-41", approval), (&*credential, key)];
    for (value, name) in given.into_iter().chain([("http://127.0.0.1:1", base)]) {
        assert!(with(&[(name, Some(value))], &off).is_none(), "{name}");
    }

    // They come with any of the lanes, and not without all of them.
    let none: Edits = [vec![(reach, None)], off.clone()].concat();
    let switches: Vec<[String; 3]> = jobs::MERCHANDISING
        .iter()
        .map(|lane| ["SOCKET", "INTERVAL_MS", "WAKES"].map(|s| jobs::variable(lane, s)))
        .collect();
    let without = |lanes: &[[String; 3]], edits: &Edits| {
        let names = lanes.iter().flatten();
        let off: Edits = names.map(|name| (name.as_str(), None)).collect();
        job_config(&[off, edits.clone()].concat())
    };
    for kept in 0..switches.len() {
        let mut others = switches.clone();
        others.remove(kept);
        assert!(without(&others, &live).unwrap().merchant.is_some());
    }
    assert!(without(&switches, &off).is_none());
    assert!(without(&switches, &none).unwrap().merchant.is_none());
    assert!(read(false, &[], &none).unwrap().is_none());
    for (value, name) in given.into_iter().chain([("dry-run", reach)]) {
        let left = read(false, &[(name, Some(value))], &none);
        assert!(left.is_none(), "{name}");
    }
}

/// Leaves out the lane that imports, and what no other job is given.
fn without_imports() -> Vec<(&'static str, Option<&'static str>)> {
    let lane = ["SOCKET", "INTERVAL_MS", "WAKES"]
        .map(|s| &*String::leak(jobs::variable(jobs::IMPORTING, s)));
    let is_its_own = |name: &&str| {
        let mut others = jobs::catalog_providers().chain(jobs::promotion_stops());
        others.all(|other| other != *name)
    };
    let alone = catalog_imports::settings().filter(is_its_own);
    let names = lane.into_iter().chain(alone).chain([jobs::IMPORTS_FOR]);
    let names = names.chain(jobs::SCRYDEX);
    names.map(|name| (name, None)).collect()
}

#[test]
fn only_the_lane_that_imports_comes_with_what_stops_it_and_whose_account_it_asks_for() {
    assert!(jobs::JOBS.iter().any(|j| j.name() == jobs::IMPORTING));
    assert!(job_config(&[]).unwrap().catalog_imports.is_some());
    // One that is missing may have stopped an import.
    assert_eq!(catalog_imports::settings().count(), 15);
    let its_own = [jobs::IMPORTS_FOR].into_iter().chain(jobs::SCRYDEX);
    for name in catalog_imports::settings().chain(its_own) {
        assert!(job_config(&[(name, None)]).is_none(), "{name}");
    }
    let accepts = |name, value| job_config(&[(name, Some(value))]).is_some();
    let mode = "CATALOG_INTEGRATION_WORKER_MODE";
    let stop = "CATALOG_INTEGRATION_IMPORTS_DISABLED";
    assert!(accepts(mode, "disabled") && accepts(stop, "tcgdex"));
    assert!(!accepts(mode, "perhaps") && !accepts(stop, "nobody"));
    assert!(!accepts(jobs::IMPORTS_FOR, " "));

    // An account at Scrydex is a key and a team, and is asked with in staging and production alone.
    let [key, team] = jobs::SCRYDEX;
    let asks = |environment, key_is, team_is| {
        let given = [
            (jobs::IMPORTS_FOR, environment),
            (key, key_is),
            (team, team_is),
        ];
        job_config(&given.map(|(name, value)| (name, Some(value)))).is_some()
    };
    assert!(asks("staging", "fixture", "fixture"));
    assert!(!asks("staging", "fixture", " ") && !asks("staging", "", "fixture"));
    assert!(asks("production", "fixture", "fixture") && asks("production", "", ""));
    assert!(!asks("preview", "fixture", "fixture") && asks("preview", "", ""));

    // The other two keep what they share with it.
    let without = without_imports();
    let others = job_config(&without).unwrap();
    assert!(others.catalog_imports.is_none());
    assert!(others.catalog_providers.is_some() && others.catalog_reviews.is_some());
    assert_eq!(others.jobs.len(), jobs::JOBS.len() - 1);
    assert_eq!(without.len(), 9);
    for (name, _) in &without {
        let mut edits = without.clone();
        edits.retain(|(edited, _)| edited != name);
        assert!(job_config(&edits).is_none(), "{name}");
    }
    // And it keeps what it shares with them.
    let off = [jobs::LISTING, jobs::PROMOTING, jobs::PROMOTING_TOO]
        .map(|job| ["SOCKET", "INTERVAL_MS", "WAKES"].map(|s| jobs::variable(job, s)));
    let mut alone: Vec<_> = off.iter().flatten().map(|s| (s.as_str(), None)).collect();
    let is_shared = |name: &str| catalog_imports::settings().any(|known| known == name);
    let stops = jobs::catalog_providers().chain(jobs::promotion_stops());
    alone.extend(
        stops
            .filter(|name| !is_shared(name))
            .map(|name| (name, None)),
    );
    assert_eq!(alone.len(), 9 + 5 + 2);
    assert!(job_config(&alone).is_none());
    // It brings promoted records up to date, so it is told what stops a promotion too.
    alone.retain(|(name, _)| !jobs::promotion_stops().any(|stop| stop == *name));
    let alone = job_config(&alone).unwrap();
    assert!(alone.catalog_providers.is_none() && alone.catalog_reviews.is_none());
    assert!(alone.catalog_imports.is_some());
}

#[test]
fn only_the_job_that_asks_catalogs_providers_comes_with_what_stops_it() {
    use chase_sets_catalog_provider_scope_refresh_runner::postgres::STOPS;
    assert!(jobs::JOBS.iter().any(|j| j.name() == jobs::LISTING));
    assert!(job_config(&[]).unwrap().catalog_providers.is_some());
    assert_eq!(jobs::catalog_providers().count(), 9);
    // One that is missing may have stopped a provider.
    for name in jobs::catalog_providers() {
        assert!(job_config(&[(name, None)]).is_none(), "{name}");
    }
    let accepts = |name, value| job_config(&[(name, Some(value))]).is_some();
    let (adapters, queries) = (STOPS[0], STOPS[4]);
    assert!(accepts(adapters, "mtgjson") && accepts(queries, "disabled"));
    assert!(!accepts(adapters, "nobody") && !accepts(queries, "perhaps"));
    // None of it comes without the job, but for what the lane that imports is given too.
    let off = ["SOCKET", "INTERVAL_MS", "WAKES"].map(|s| jobs::variable(jobs::LISTING, s));
    let mut edits: Vec<_> = off.iter().map(|name| (name.as_str(), None)).collect();
    edits.extend(without_imports());
    assert!(job_config(&edits).is_none());
    edits.extend(jobs::catalog_providers().map(|name| (name, None)));
    assert!(job_config(&edits).unwrap().catalog_providers.is_none());
    for kept in jobs::catalog_providers() {
        let mut edits = edits.clone();
        edits.retain(|(name, _)| *name != kept);
        assert!(job_config(&edits).is_none(), "{kept}");
    }
}

#[test]
fn only_the_lanes_that_promote_come_with_what_stops_them_and_where_their_pictures_go() {
    use chase_sets_catalog_bulk_review_jobs_runner::promotion::rollout::{Rollout, Work};
    let first = jobs::JOBS.iter().position(|j| j.name() == jobs::PROMOTING);
    let lanes = &jobs::JOBS[first.unwrap()..][..2];
    assert_eq!([lanes[0].name(), lanes[1].name()], jobs::PROMOTIONS);
    let settings = |edits: &[(&str, Option<&str>)]| job_config(edits)?.catalog_reviews;
    let read = settings(&[]).unwrap();
    assert!(read.pictures.is_some());
    assert_eq!(read.promotions, Rollout::default());
    // One that is missing may have stopped a promotion.
    assert_eq!(jobs::promotion_stops().count(), 10);
    for name in jobs::promotion_stops() {
        assert!(job_config(&[(name, None)]).is_none(), "{name}");
    }
    let mode = "CATALOG_INTEGRATION_CONTROL_PLANE_MODE";
    let stop = "CATALOG_INTEGRATION_REAPPLY_DISABLED";
    assert!(job_config(&[(mode, Some("closed"))]).is_none());
    assert!(job_config(&[(stop, Some("nobody"))]).is_none());
    let stopped = settings(&[(stop, Some("tcgdex"))]).unwrap();
    assert_eq!(stopped.promotions, Rollout::default());
    assert_ne!(stopped.reapplies, Rollout::default());
    // Production begins with stops of its own.
    let production = |value| (jobs::PROMOTES_IN_PRODUCTION, value);
    let begun = settings(&[production(Some("on"))]).unwrap();
    let setting = |name: &str| (name == "DEPLOYMENT_ENVIRONMENT").then(|| "production".into());
    assert_eq!(
        begun.promotions,
        Rollout::read(Work::Promotion, setting).unwrap()
    );
    for bad in [None, Some(""), Some("production")] {
        assert!(job_config(&[production(bad)]).is_none(), "{bad:?}");
    }

    for name in jobs::PICTURES {
        for bad in [None, Some(""), Some("not this")] {
            // Any words may be a key.
            let is_key = name.ends_with("_KEY") || name.ends_with("_ID");
            if !is_key || bad != Some("not this") {
                assert!(job_config(&[(name, bad)]).is_none(), "{name} {bad:?}");
            }
        }
    }
    let endpoint = |text| job_config(&[(jobs::PICTURES_ENDPOINT, Some(text))]);
    assert!(endpoint("https://objects.example.test").is_some());
    assert!(endpoint("http://objects.example.test").is_none());

    // The lanes of every runtime keep to these together, so one that is missing is no lane's own guess.
    let [of_all, of_one] = jobs::CLAIMS;
    let both = [(of_all, Some("3")), (of_one, Some("2"))];
    let claims = settings(&both).unwrap().claims.unwrap();
    assert_eq!((claims.workflow, claims.job), (3, 2));
    for name in jobs::CLAIMS {
        for bad in [None, Some(""), Some("1.5"), Some("2147483648")] {
            assert!(job_config(&[(name, bad)]).is_none(), "{name} {bad:?}");
        }
    }

    // None of it comes without one of them, but for the lane that imports, which promotes too.
    let off = jobs::PROMOTIONS
        .map(|lane| ["SOCKET", "INTERVAL_MS", "WAKES"].map(|s| jobs::variable(lane, s)));
    let given = || {
        let alone = [jobs::PROMOTES_IN_PRODUCTION, jobs::PICTURES_ENDPOINT];
        let rest = alone.into_iter().chain(jobs::PICTURES).chain(jobs::CLAIMS);
        jobs::promotion_stops().chain(rest)
    };
    for lane in &off {
        let one: Vec<_> = lane.iter().map(|name| (name.as_str(), None)).collect();
        assert!(settings(&one).is_some());
    }
    let mut without: Vec<_> = off.iter().flatten().map(|s| (s.as_str(), None)).collect();
    let with_imports = job_config(&without).unwrap();
    assert!(with_imports.catalog_reviews.is_none() && with_imports.catalog_imports.is_some());
    without.extend(without_imports());
    assert!(job_config(&without).is_none());
    without.extend(given().map(|name| (name, None)));
    let others = job_config(&without).unwrap();
    assert!(others.catalog_reviews.is_none());
    assert_eq!(others.jobs.len(), jobs::JOBS.len() - 3);
    for name in given() {
        let mut edits = without.clone();
        edits.retain(|(edited, _)| *edited != name);
        edits.push((name, Some("off")));
        assert!(job_config(&edits).is_none(), "{name}");
    }
}

#[test]
fn only_a_job_that_sends_notifications_comes_with_how_it_sends_email() {
    let off: Vec<String> = jobs::JOBS
        .iter()
        .filter(|job| jobs::sends(job.name()))
        .flat_map(|job| ["SOCKET", "INTERVAL_MS", "WAKES"].map(|s| jobs::variable(job.name(), s)))
        .collect();
    assert_eq!(off.len(), 30);
    assert!(job_config(&[]).unwrap().ses.is_some());

    // A worker without a provider sends none, and says so.
    let without = |provider| {
        let mut edits = jobs::SES.map(|name| (name, None)).to_vec();
        edits.push((jobs::EMAIL_PROVIDER, provider));
        edits
    };
    assert!(job_config(&without(Some("noop"))).unwrap().ses.is_none());
    assert!(job_config(&[(jobs::EMAIL_PROVIDER, Some("noop"))]).is_none());
    for bad in [None, Some(""), Some("local-capture"), Some("amazon-ses")] {
        assert!(job_config(&without(bad)).is_none(), "{bad:?}");
    }
    assert!(job_config(&[(jobs::EMAIL_PROVIDER, None)]).is_none());
    for name in jobs::SES {
        for bad in [None, Some("")] {
            assert!(job_config(&[(name, bad)]).is_none(), "{name} {bad:?}");
        }
    }

    // None of it comes without such a job.
    let off: Vec<_> = off.iter().map(|name| (name.as_str(), None)).collect();
    let alone = job_config(&[off.clone(), without(None)].concat()).unwrap();
    assert!(alone.ses.is_none());
    assert_eq!(alone.jobs.len(), jobs::JOBS.len() - 10);
    assert!(job_config(&[off.clone(), without(Some("noop"))].concat()).is_none());
    assert!(job_config(&off).is_none());
}

#[test]
fn only_the_job_that_deletes_evidence_comes_with_what_allows_it_and_the_bucket() {
    assert!(jobs::JOBS.iter().any(|j| j.name() == jobs::DELETING));
    assert!(job_config(&[]).unwrap().evidence.is_some());
    let settings = || jobs::EVIDENCE_BINDING.iter().chain(&jobs::EVIDENCE_BUCKET);
    for name in settings() {
        for bad in [None, Some(""), Some("not this")] {
            assert!(job_config(&[(name, bad)]).is_none(), "{name} {bad:?}");
        }
    }
    // It is for this deployment, and it is active.
    for (from, to) in [
        (r#""environment":"test""#, r#""environment":"staging""#),
        ("host", "another"),
        ("true", "false"),
    ] {
        let declared = BINDING[0].replace(from, to);
        assert_ne!(declared, BINDING[0]);
        assert!(
            job_config(&[(jobs::EVIDENCE_BINDING[0], Some(&declared))]).is_none(),
            "{declared}"
        );
    }
    let in_path = job_config(&[(jobs::EVIDENCE_BUCKET[4], Some("on"))]);
    assert!(in_path.unwrap().evidence.is_some());
    let endpoint = |text| job_config(&[(jobs::EVIDENCE_ENDPOINT, Some(text))]);
    assert!(endpoint("https://objects.example.test").is_some());
    for bad in [
        "",
        "http://objects.example.test",
        "https://objects.example.test/evidence",
    ] {
        assert!(endpoint(bad).is_none(), "{bad}");
    }

    // None of it comes without the job.
    let off = ["SOCKET", "INTERVAL_MS", "WAKES"].map(|s| jobs::variable(jobs::DELETING, s));
    let without: Vec<_> = off
        .iter()
        .map(String::as_str)
        .chain(settings().copied())
        .map(|name| (name, None))
        .collect();
    let alone = job_config(&without).unwrap();
    assert!(alone.evidence.is_none());
    assert_eq!(alone.jobs.len(), jobs::JOBS.len() - 1);
    for name in settings().chain([&jobs::EVIDENCE_ENDPOINT]) {
        let mut edits = without.clone();
        edits.retain(|(edited, _)| edited != name);
        edits.push((name, Some("https://objects.example.test")));
        assert!(job_config(&edits).is_none(), "{name}");
    }
}

/// The retention job binds every context it deletes from. It is refused without
/// one of them, and the ones nothing else works on are refused without it.
#[test]
fn a_job_over_several_contexts_binds_and_attests_them_all() {
    assert!(retention::sweeps().iter().all(|(context, sweeps)| {
        let names: Vec<_> = sweeps.iter().map(|sweep| sweep.runner(context)).collect();
        !names.is_empty()
            && sweeps.iter().all(|sweep| sweep.valid())
            && (1..names.len()).all(|i| !names[..i].contains(&names[i]))
    }));
    let job = jobs::JOBS
        .iter()
        .find(|job| job.name() == "retention-sweeps")
        .unwrap();
    assert_eq!(job.contexts().count(), 1 + retention::FURTHER.len());
    let on = job_config(&[]).unwrap();
    let binding = on.job_binding(job).unwrap();
    let named: Vec<_> = binding
        .split(' ')
        .map(|bound| bound.split_once('=').unwrap().0)
        .collect();
    assert_eq!(named, job.contexts().chain(["control"]).collect::<Vec<_>>());
    // Every further context of the host's jobs. Catalog, this job's target, is
    // among them because the decision recovery works there too.
    let mut further: Vec<_> = on.further().unwrap().iter().map(|(c, _)| *c).collect();
    further.sort_unstable();
    let mut every: Vec<_> = job.contexts().collect();
    every.sort_unstable();
    assert_eq!(further, every);

    const AUTH: [&str; 4] = [
        "DISCOVERY_CATEGORY_AUTH_URL",
        "DISCOVERY_CATEGORY_AUTH_ROLE",
        "DISCOVERY_CATEGORY_AUTH_DATABASE",
        "DISCOVERY_CATEGORY_AUTH_SCHEMA",
    ];
    assert!(job_config(&AUTH.map(|key| (key, None))).is_none());
}

/// Its tasks are named apart, as the worker reads an item, and on contexts the
/// job binds; those of one context follow each other, so they share a session.
#[test]
fn the_durable_job_retention_works_on_the_contexts_it_binds() {
    let job = jobs::JOBS
        .iter()
        .find(|job| job.name() == "durable-jobs.retention")
        .unwrap();
    let tasks = durable_jobs::tasks();
    let mut worked: Vec<_> = tasks.iter().map(|task| task.context).collect();
    worked.dedup();
    let mut bound: Vec<_> = job.contexts().collect();
    bound.sort_unstable();
    worked.sort_unstable();
    assert_eq!(worked, bound);
    let items: Vec<_> = tasks.iter().map(|task| task.item()).collect();
    named_apart(&items);
}

/// The control plane every job has is all this one works on, so it binds no
/// context for it beyond its schedule's.
#[test]
fn the_work_signal_cleanup_works_on_the_control_plane_alone() {
    let job = jobs::JOBS
        .iter()
        .find(|job| job.name() == "work-signals.cleanup")
        .unwrap();
    assert_eq!(job.contexts().collect::<Vec<_>>(), ["catalog"]);
    assert!(work_signals::TASKS.iter().all(|t| t.context == CONTROL));
    named_apart(&work_signals::TASKS.map(|task| task.item()));
}

/// One job for each context with an outbox, so each can be turned on alone.
#[test]
fn a_realtime_outbox_is_cleaned_by_its_own_job() {
    for context in realtime_outbox::CONTEXTS {
        let name = format!("{context}.realtime-outbox-cleanup");
        let job = jobs::JOBS.iter().find(|job| job.name() == name).unwrap();
        assert_eq!(job.contexts().collect::<Vec<_>>(), [*context]);
    }
    let named = |job: &&jobs::HostedJob| job.name().ends_with(".realtime-outbox-cleanup");
    let registered = jobs::JOBS.iter().filter(named).count();
    assert_eq!(registered, realtime_outbox::CONTEXTS.len());
}

fn named_apart(items: &[String]) {
    for (i, item) in items.iter().enumerate() {
        assert!(!items[..i].contains(item), "{item}");
        let named = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || ".-".contains(c);
        // Room for why a task was withheld.
        assert!(item.len() < 64 && item.chars().all(named), "{item}");
    }
}

#[test]
fn job_replies_count_what_was_due_ran_and_acted() {
    assert_eq!(
        reply(Ok(Some(JobPass::Ran {
            due: 5,
            ran: 3,
            acted: 2
        }))),
        "ran 5 3 2\n"
    );
    assert_eq!(reply(Ok(Some(JobPass::NotDue))), "not-due\n");
    assert_eq!(reply(Ok(Some(JobPass::Contended))), "contended\n");
    assert_eq!(reply::<JobPass>(Err(Error::Drain)), "failed\n");

    // Items that failed without ending the pass follow, the first eight by name.
    let failed = |item: &str, code: Option<&str>| Failed {
        item: item.to_owned(),
        code: code.map(str::to_owned),
    };
    let mut done = Done {
        pass: JobPass::Ran {
            due: 12,
            ran: 2,
            acted: 0,
        },
        failed: vec![
            failed("auth.expired-sessions", Some("57014")),
            failed("pricing.captures", None),
        ],
        amounts: Vec::new(),
    };
    assert_eq!(
        reply(Ok(Some(done.clone()))),
        "ran 12 2 0 auth.expired-sessions=57014 pricing.captures=-\n"
    );
    done.failed = vec![failed("a.b", None); 10];
    assert_eq!(
        reply(Ok(Some(done))),
        format!("ran 12 2 0{}\n", " a.b=-".repeat(8))
    );
    assert_eq!(reply(Ok(Some(Done::from(JobPass::NotDue)))), "not-due\n");

    // What a pass measured comes last.
    let mut measured = Done::from(JobPass::Ran {
        due: 1,
        ran: 1,
        acted: 1,
    });
    measured.amounts = vec![
        ("providerAvailableAmount", "248.99".into()),
        ("driftAmount", "-1.01".into()),
    ];
    assert_eq!(
        reply(Ok(Some(measured))),
        "ran 1 1 1 providerAvailableAmount:248.99 driftAmount:-1.01\n"
    );
}

/// Every hosted job's pass becomes a `Done`, and nothing else writes its reply. The worker's
/// own check reads the same file (`native-jobs.test.ts`).
#[test]
fn whatever_a_job_counts_its_reply_is_one_the_worker_accepts() {
    let pass = |due, ran, acted| JobPass::Ran { due, ran, acted };
    let done = |pass, failed: &[(&str, Option<&str>)], amounts: &[(&'static str, &str)]| Done {
        pass,
        failed: failed
            .iter()
            .map(|(item, code)| Failed {
                item: (*item).into(),
                code: code.map(Into::into),
            })
            .collect(),
        amounts: amounts.iter().map(|(n, a)| (*n, (*a).into())).collect(),
    };
    let long = "a".repeat(200);
    let gone = [("a.b", None); 12];
    let most = u64::MAX;
    let words = [
        ("a", Some("57014")),
        ("b", Some("unrenderable")),
        ("c", Some("record-unavailable")),
        ("d", Some("ses-refused-429-TooManyRequestsException")),
        ("e", Some("carrier-refused-500")),
        ("f", Some("one-two-three-four")),
    ];
    let refused = [
        ("a", Some("")),
        ("b", Some("secret")),
        ("c", Some("no-recipient-usr_1")),
        ("d", Some("ses-refused-42")),
        ("e", Some("one-two-three-four-five")),
        ("f", Some("record-unavailable=1")),
        ("g", Some("two words")),
        ("h", Some("ses-refused-429-Type-more")),
    ];
    let items = [
        ("connection/1:2 é", None),
        ("", None),
        (long.as_str(), Some("57014")),
        ("line\nbreak", None),
    ];
    let sums = [
        ("driftAmount", "-1.01"),
        ("drift", "1.00"),
        ("Amount", "1.00"),
        ("aAmount", "1.005"),
        ("bAmount", "+1.00"),
        ("cAmount", "-999999999999.99"),
        ("dAmount", "1.00"),
        ("eAmount", "1.00"),
        ("fAmount", "1.00"),
    ];
    let replies: String = [
        done(JobPass::NotDue, &[("a.b", None)], &[]),
        done(JobPass::Contended, &[], &[]),
        // As its runner counted it.
        done(pass(3, 2, 1), &[("a.b", None)], &[]),
        // More acted than ran, more ran than were due, and more failed than were left.
        done(pass(7, 7, 33), &[], &[]),
        done(pass(1, 0, 3), &[("a.b", None)], &[]),
        done(pass(0, 2, 0), &[], &[]),
        done(pass(2, 1, 1), &gone, &[]),
        done(pass(0, 0, 0), &gone[..1], &[]),
        done(pass(most, most, most), &gone, &[]),
        done(pass(6, 0, 0), &words, &[]),
        done(pass(8, 0, 0), &refused, &[]),
        done(pass(4, 0, 0), &items, &[]),
        done(pass(1, 1, 1), &[], &sums),
    ]
    .into_iter()
    .map(|done| reply(Ok(Some(done))))
    .collect();
    assert_eq!(replies, include_str!("job-replies.txt"));
}

#[cfg(unix)]
const IDLE_SOCKET: &str = "/private/idle.sock";
#[cfg(windows)]
const IDLE_SOCKET: &str = r"\\.\pipe\chase-sets-test-idle";

/// The affected-line host with the idle check on, each context at its pooler.
fn idle_config(edits: &[(&str, Option<&str>)], marker: bool) -> Option<config::Config> {
    let at = |name: &str, pool: &str| {
        (
            format!(
                "DISCOVERY_CATEGORY_{}_POOLED_URL",
                name.to_ascii_uppercase()
            ),
            format!("postgresql://{name}_role:fixture@pooler:25061/{pool}"),
        )
    };
    let on = [
        ("DISCOVERY_IDLE_SOCKET".to_owned(), IDLE_SOCKET.to_owned()),
        at("catalog", "catalog-runtime"),
        at("discovery", "discovery-runtime"),
        at("ordering", "ordering_runtime"),
        at("payments", "payments-runtime"),
        at("platform_operations", "platform-operations-runtime"),
    ];
    let mut all: Vec<(&str, Option<&str>)> = edits.to_vec();
    all.extend(
        on.iter()
            .map(|(key, value)| (key.as_str(), Some(value.as_str()))),
    );
    affected_line_config(&all, marker)
}

/// The idle check comes with the pooled address of every context the hosted groups
/// read or write, and with no other.
#[test]
fn the_idle_check_comes_with_a_pooled_address_for_each_context_its_groups_use() {
    use chase_sets_projection_runner::postgres::idle::{Reader, Watched};
    let off = affected_line_config(&[], false).unwrap();
    assert!(off.idle.is_none() && off.idle_binding().is_none() && off.idle_readers().is_none());

    let on = idle_config(&[], false).unwrap();
    assert_eq!(on.idle.as_ref().unwrap().socket, IDLE_SOCKET);
    let binding = on.idle_binding().unwrap();
    assert_eq!(
        binding,
        "catalog=catalog_db.catalog.catalog_role@pooler:25061/catalog-runtime \
         discovery=discovery_db.discovery.discovery_role@pooler:25061/discovery-runtime \
         ordering=ordering_db.ordering.ordering_role@pooler:25061/ordering_runtime \
         payments=payments_db.payments.payments_role@pooler:25061/payments-runtime \
         platform-operations=platform_operations_db.platform_operations.platform_operations_role@pooler:25061/platform-operations-runtime"
    );
    assert_eq!(
        idle_fingerprint("build-1", &binding).unwrap(),
        format!("fingerprint v1 build=build-1 check=idle {binding}\n")
    );
    assert!(idle_fingerprint("bad build", &binding).is_none());
    // A context that is only read has a head and no group; a group of several sources is
    // one projection with a checkpoint for each.
    let readers = on.idle_readers().unwrap();
    assert_eq!(
        readers.iter().map(Reader::context).collect::<Vec<_>>(),
        [
            "catalog",
            "discovery",
            "ordering",
            "payments",
            "platform-operations"
        ]
    );
    assert_eq!(on.watched("ordering"), Watched::default());
    assert_eq!(
        on.watched("platform-operations"),
        Watched {
            projections: vec!["support-affected-line-amount-projection"],
            checkpoints: vec![
                "support-affected-line-amount-projection:ordering:v1",
                "support-affected-line-amount-projection:payments:v1",
            ],
        }
    );
    // The category group is always hosted.
    assert_eq!(on.watched("discovery").projections.len(), 1);

    let refused = |edits: &[(&str, Option<&str>)]| idle_config(edits, false).is_none();
    // The socket without one of the addresses, or an address without the socket.
    for context in [
        "CATALOG",
        "DISCOVERY",
        "ORDERING",
        "PAYMENTS",
        "PLATFORM_OPERATIONS",
    ] {
        let key = format!("DISCOVERY_CATEGORY_{context}_POOLED_URL");
        assert!(refused(&[(&key, None)]), "{context}");
        assert!(
            affected_line_config(&[(&key, Some("postgresql://a:b@pooler/c"))], false).is_none(),
            "{context}"
        );
    }
    // An address the check does not use: the control plane's, and a context's that no
    // hosted group reads or writes.
    let unused = Some("postgresql://control_role:fixture@pooler:25061/control-runtime");
    assert!(refused(&[(
        "DISCOVERY_CATEGORY_CONTROL_POOLED_URL",
        unused
    )]));
    assert!(refused(&[(
        "DISCOVERY_CATEGORY_INVENTORY_POOLED_URL",
        unused
    )]));
    // Another role, no password, another scheme, or no pool.
    for url in [
        "postgresql://payments_role:fixture@pooler:25061/ordering-runtime",
        "postgresql://ordering_role@pooler:25061/ordering-runtime",
        "https://ordering_role:fixture@pooler:25061/ordering-runtime",
        "postgresql://ordering_role:fixture@pooler:25061/",
        "postgresql://ordering_role:fixture@pooler:25061/a/b",
        "postgresql://ordering_role:fixture@pooler:25061/Ordering",
        "ordering",
    ] {
        assert!(
            refused(&[("DISCOVERY_CATEGORY_ORDERING_POOLED_URL", Some(url))]),
            "{url}"
        );
    }
    // Another service's socket, one that is not private, and the parity marker.
    for socket in [CATEGORY_SOCKET, AFFECTED_LINE_SOCKET, "idle.sock"] {
        assert!(
            refused(&[("DISCOVERY_IDLE_SOCKET", Some(socket))]),
            "{socket}"
        );
    }
    assert!(idle_config(&[], true).is_none());
}

/// The schedule comes with the idle check, the control plane's pooled address, the worker's
/// lease owner and the jobs it admits itself, and with nothing else.
#[test]
fn the_schedule_comes_with_the_idle_check_and_the_control_planes_pooled_address() {
    #[cfg(unix)]
    const SOCKET: &str = "/private/schedule.sock";
    #[cfg(windows)]
    const SOCKET: &str = r"\\.\pipe\chase-sets-test-schedule";
    const CONTROL: &str = "DISCOVERY_CATEGORY_CONTROL_POOLED_URL";
    let on = [
        ("DISCOVERY_SCHEDULE_SOCKET", Some(SOCKET)),
        ("DISCOVERY_SCHEDULE_OWNER", Some("worker-1:7")),
        ("DISCOVERY_SCHEDULE_APART", Some("")),
        ("DISCOVERY_SCHEDULE_DELIVERIES", Some("")),
        (
            CONTROL,
            Some("postgresql://control_role:fixture@pooler:25061/control-runtime"),
        ),
    ];
    let with = |edits: &[(&'static str, Option<&'static str>)]| {
        let kept = on
            .iter()
            .filter(|(key, _)| !edits.iter().any(|(edited, _)| edited == key));
        kept.chain(edits).copied().collect::<Vec<_>>()
    };
    let off = idle_config(&[], false).unwrap();
    assert!(off.schedule.is_none() && off.schedule_binding().is_none());
    assert!(off.schedule_control().is_none());

    let config = idle_config(&on, false).unwrap();
    let schedule = config.schedule.as_ref().unwrap();
    assert_eq!(schedule.socket, SOCKET);
    let binding = config.schedule_binding().unwrap();
    assert_eq!(
        binding,
        config.idle_binding().unwrap()
            + " control=control_db.control.control_role@pooler:25061/control-runtime"
    );
    assert_eq!(
        schedule_fingerprint("build-1", schedule, &binding).unwrap(),
        format!(
            "fingerprint v1 build=build-1 check=schedule owner=worker-1:7 apart= deliveries= {binding}\n"
        )
    );
    let contexts = config.schedule_contexts().unwrap();
    assert_eq!(contexts.len(), 5);
    assert_eq!(contexts[2].0, "ordering");
    assert_eq!(contexts[2].1.schema, "ordering");
    assert_eq!(config.schedule_control().unwrap().role, "control_role");

    let refused =
        |edits: &[(&'static str, Option<&'static str>)]| idle_config(&with(edits), false).is_none();
    for (key, _) in on {
        assert!(refused(&[(key, None)]), "{key}");
    }
    for (key, value) in [
        ("DISCOVERY_SCHEDULE_OWNER", ""),
        ("DISCOVERY_SCHEDULE_OWNER", "worker 1"),
        // Not a job this host runs.
        ("DISCOVERY_SCHEDULE_APART", "search-embeddings"),
        ("DISCOVERY_SCHEDULE_DELIVERIES", "search-embeddings"),
        ("DISCOVERY_SCHEDULE_SOCKET", IDLE_SOCKET),
        (CONTROL, "postgresql://other:fixture@pooler:25061/control"),
    ] {
        assert!(refused(&[(key, Some(value))]), "{key}={value}");
    }
    assert!(affected_line_config(&with(&[]), false).is_none(), "alone");
}

/// A reply is whole only when it ends with `end`; a context that was not read says so.
#[test]
fn an_idle_reply_lists_every_context_and_then_ends() {
    let answer = idle::Answer(vec![
        vec!["head catalog 7".into()],
        vec!["unread ordering".into()],
        vec![
            "head discovery 0".into(),
            "group discovery p 1 active 1 -".into(),
            "member discovery p:catalog:v1 7 7 3 0 0".into(),
        ],
    ]);
    assert_eq!(
        answer.line(),
        "head catalog 7\nunread ordering\nhead discovery 0\n\
         group discovery p 1 active 1 -\nmember discovery p:catalog:v1 7 7 3 0 0\nend\n"
    );
    assert_eq!(idle::Answer(vec![]).line(), "end\n");
}

/// A context that cannot be reached is an answer, so the others' still arrives.
#[tokio::test]
async fn an_unreachable_context_is_answered_as_unread() {
    let unreachable = Some("postgresql://ordering_role:fixture@127.0.0.1:1/ordering-runtime");
    let on = idle_config(
        &[("DISCOVERY_CATEGORY_ORDERING_POOLED_URL", unreachable)],
        false,
    )
    .unwrap();
    let mut readers = on.idle_readers().unwrap();
    readers.retain(|reader| reader.context() == "ordering");
    let answers = join_all(idle::asked(&readers)).await;
    assert_eq!(answers, [["unread ordering"]]);
}

/// A job has no checkpoint to recover, rebuild or retry a stream from.
#[tokio::test]
async fn a_job_socket_admits_only_its_run_verb() {
    let fingerprint: Arc<str> = Arc::from("fingerprint fixture\n");
    let job = &jobs::JOBS[0];
    for (verb, admitted) in [
        (job.verb.to_owned(), true),
        (format!("{}.recover", job.name()), false),
        (format!("{}.rebuild", job.name()), false),
        (format!("{}.retry 6f2d31", job.name()), false),
        (jobs::JOBS[1].verb.to_owned(), false),
    ] {
        let (mut a, b) = pair();
        a.write_all(format!("{verb} fingerprint fixture\n").as_bytes())
            .await
            .unwrap();
        a.shutdown().await.unwrap();
        let kind = request(b, job.verb, None, fingerprint.clone())
            .await
            .map(|(_, kind)| kind);
        assert_eq!(kind, admitted.then_some(Kind::Run), "{verb}");
    }
}

#[test]
fn contention_has_no_applied_receipt() {
    assert_eq!(reply::<Applied>(Ok(None)), "contended\n");
}

#[cfg(unix)]
#[tokio::test]
async fn socket_requires_a_private_owned_directory_and_enforces_owner_only_mode() {
    use std::os::unix::fs::{DirBuilderExt, symlink};
    let dir = std::env::temp_dir().join(format!("category-private-{}", std::process::id()));
    fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let path = dir.join("worker.sock");
    assert!(private_directory(&path, effective_uid() ^ 1).is_err());
    symlink(&dir, dir.join("alias")).unwrap();
    assert!(bind_private(&dir.join("alias/worker.sock")).is_err());
    fs::remove_file(dir.join("alias")).unwrap();
    for mode in [0o770, 0o707] {
        fs::set_permissions(&dir, Permissions::from_mode(mode)).unwrap();
        assert!(bind_private(&path).is_err());
        assert!(!path.exists());
    }
    fs::set_permissions(&dir, Permissions::from_mode(0o700)).unwrap();
    let (_listener, bound) = bind_private(&path).unwrap();
    assert_eq!(fs::symlink_metadata(&path).unwrap().mode() & 0o7777, 0o600);
    assert!(bind_private(&path).is_err());
    remove_bound(&path, &bound).unwrap();
    fs::remove_dir(dir).unwrap();
}

#[derive(Clone, Copy, PartialEq)]
enum Shutdown {
    AfterReplies,
    DuringPass,
    OnCompletion,
}

async fn overlapping(name: &str, count: usize, shutdown: Shutdown, error: Option<Error>) {
    let (listener, path) = bind_test(&format!("category-{name}"));
    let starts = Cell::new(0);
    let admitted = Notify::new();
    let started = Notify::new();
    let release = Notify::new();
    let stop = Notify::new();
    let stopping = Notify::new();
    let run = || {
        let pass = starts.get() + 1;
        starts.set(pass);
        let started = &started;
        let release = &release;
        let stop = &stop;
        async move {
            if pass == 1 {
                started.notify_one();
                release.notified().await;
                if shutdown == Shutdown::OnCompletion {
                    // Shutdown is ready on the next select, before the promoted
                    // group has had a chance to poll its pass.
                    stop.notify_one();
                }
                if let Some(error) = error {
                    return Err(error);
                }
            }
            Ok(Some(Applied {
                owner_id: "test".into(),
                fencing_token: pass,
                checkpoint: pass * 10,
                processed: 1,
            }))
        }
    };
    let server = serve(
        listener,
        "category.run",
        Arc::from("fingerprint fixture\n"),
        run,
        no_recovery(),
        async {
            stop.notified().await;
            stopping.notify_one();
        },
        || {},
        &admitted,
    );
    let client = async {
        let first = tokio::spawn(send(
            connect(&path).await,
            "category.run fingerprint fixture\n",
        ));
        admitted.notified().await;
        started.notified().await;
        let mut queued = Vec::new();
        for _ in 0..count {
            let stream = connect(&path).await;
            queued.push(tokio::spawn(send(
                stream,
                "category.run fingerprint fixture\n",
            )));
            // A completed socket write alone doesn't prove admission to the group.
            admitted.notified().await;
        }
        let before_release = starts.get();
        if shutdown == Shutdown::DuringPass {
            stop.notify_one();
            stopping.notified().await;
        }
        release.notify_one();
        let first = first.await.unwrap();
        let mut replies = Vec::new();
        for task in queued {
            replies.push(task.await.unwrap());
        }
        stop.notify_one();
        (before_release, first, replies)
    };
    let result = timeout(Duration::from_secs(5), async {
        tokio::join!(server, client)
    })
    .await;
    unbind(&path);
    let (done, (before_release, first, replies)) = result.unwrap();
    let retired = error.is_some_and(|error| error != Error::Overrun);
    assert_eq!(done.is_err(), retired);
    assert_eq!(before_release, 1);
    assert_eq!(
        first,
        match error {
            Some(Error::Overrun) => "overrun\n",
            Some(_) => "failed\n",
            None => "applied test 1 10 1\n",
        }
    );
    let follow_up = shutdown == Shutdown::AfterReplies && !retired;
    let expected = if follow_up {
        "applied test 2 20 1\n"
    } else {
        "failed\n"
    };
    assert_eq!(replies, vec![expected; count]);
    assert_eq!(starts.get(), if follow_up { 2 } else { 1 });
}

#[tokio::test]
async fn mid_flight_request_gets_the_next_pass_receipt() {
    overlapping("later", 1, Shutdown::AfterReplies, None).await;
}

#[tokio::test]
async fn mid_flight_requests_share_exactly_one_follow_up() {
    overlapping("group", 4, Shutdown::AfterReplies, None).await;
}

#[tokio::test]
async fn shutdown_fails_the_queued_group_without_starting_it() {
    overlapping("stop", 2, Shutdown::DuringPass, None).await;
}

#[tokio::test]
async fn shutdown_before_first_poll_fails_the_scheduled_group() {
    overlapping("scheduled", 2, Shutdown::OnCompletion, None).await;
}

#[tokio::test]
async fn uncertain_drain_or_lease_retires_the_owner_and_fails_the_queue() {
    overlapping("drain", 2, Shutdown::AfterReplies, Some(Error::Drain)).await;
    overlapping("lease", 2, Shutdown::AfterReplies, Some(Error::Lease)).await;
}

#[tokio::test]
async fn a_pass_that_ran_out_of_time_costs_only_its_own_turn() {
    overlapping("overrun", 2, Shutdown::AfterReplies, Some(Error::Overrun)).await;
}

#[tokio::test]
async fn stop_drains_and_delivers_the_acquired_receipt() {
    let admitted = Notify::new();
    let (listener, path) = bind_test("category-test");
    let started = Notify::new();
    let release = Notify::new();
    let stop = Notify::new();
    let stopping = Notify::new();
    let server = serve(
        listener,
        "category.run",
        Arc::from("fingerprint fixture\n"),
        || async {
            started.notify_one();
            release.notified().await;
            Ok(Some(Applied {
                owner_id: "native-category-test".into(),
                fencing_token: i64::MAX,
                checkpoint: 42,
                processed: 1,
            }))
        },
        no_recovery(),
        async {
            stop.notified().await;
            stopping.notify_one();
        },
        || {},
        &admitted,
    );
    let client = async { send(connect(&path).await, "category.run fingerprint fixture\n").await };
    let terminate = async {
        started.notified().await;
        assert_eq!(send(connect(&path).await, "live\n").await, "live\n");
        stop.notify_one();
        stopping.notified().await;
        release.notify_one();
    };
    let result = timeout(Duration::from_secs(5), async {
        tokio::join!(server, client, terminate)
    })
    .await;
    unbind(&path);
    let (done, response, ()) = result.unwrap();
    assert_eq!(done, Ok(()));
    assert_eq!(
        response,
        "applied native-category-test 9223372036854775807 42 1\n"
    );
}

fn applied(owner: &str, token: i64) -> Outcome {
    Ok(Some(Applied {
        owner_id: owner.into(),
        fencing_token: token,
        checkpoint: token * 10,
        processed: 1,
    }))
}

/// Serves one socket under the pair's shared stop, as the host does.
async fn pair_service<F: Future<Output = Outcome>>(
    listener: Listener,
    verb: &'static str,
    run: impl Fn() -> F,
    stopping: watch::Receiver<bool>,
    stop: Arc<watch::Sender<bool>>,
    stopped: &Notify,
) -> Result<(), ()> {
    serve(
        listener,
        verb,
        Arc::from("fingerprint fixture\n"),
        run,
        no_recovery(),
        wait_stop(stopping),
        || {
            stop.send_replace(true);
            stopped.notify_one();
        },
        &Notify::new(),
    )
    .await
}

/// A test service, boxed as the host boxes its own.
fn boxed<'a, F: Future<Output = Result<(), ()>> + 'a>(
    service: impl FnOnce(watch::Receiver<bool>, Arc<watch::Sender<bool>>) -> F + 'a,
) -> Service<'a> {
    Box::new(move |stopping, stop| Box::pin(service(stopping, stop)))
}

#[tokio::test]
async fn an_uncertain_search_drain_stops_category_after_its_pass_drains() {
    let (category_listener, category_path) = bind_test("pair-drain-category");
    let (search_listener, search_path) = bind_test("pair-drain-search");
    let (started, release) = (Notify::new(), Notify::new());
    let (category_stopped, search_stopped) = (Notify::new(), Notify::new());
    let category_starts = Cell::new(0);
    let served = serve_all(
        watch::Sender::new(false),
        std::future::pending(),
        vec![
            boxed(|stopping, stop| {
                pair_service(
                    category_listener,
                    "category.run",
                    || {
                        category_starts.set(category_starts.get() + 1);
                        async {
                            started.notify_one();
                            release.notified().await;
                            applied("category", 1)
                        }
                    },
                    stopping,
                    stop,
                    &category_stopped,
                )
            }),
            boxed(|stopping, stop| {
                pair_service(
                    search_listener,
                    "search.run",
                    || async { Err(Error::Drain) },
                    stopping,
                    stop,
                    &search_stopped,
                )
            }),
        ],
    );
    let client = async {
        let category = tokio::spawn(send(
            connect(&category_path).await,
            "category.run fingerprint fixture\n",
        ));
        started.notified().await;
        let search = send(
            connect(&search_path).await,
            "search.run fingerprint fixture\n",
        )
        .await;
        // Category stops admitting at once, while its pass is still in flight.
        search_stopped.notified().await;
        category_stopped.notified().await;
        release.notify_one();
        (search, category.await.unwrap())
    };
    let result = timeout(Duration::from_secs(5), async {
        tokio::join!(served, client)
    })
    .await;
    unbind(&category_path);
    unbind(&search_path);
    let (served, (search_reply, category_reply)) = result.unwrap();
    assert_eq!(served, vec![Ok(()), Err(())]);
    assert_eq!(search_reply, "failed\n");
    assert_eq!(category_reply, "applied category 1 10 1\n");
    assert_eq!(category_starts.get(), 1);
}

#[tokio::test]
async fn an_uncertain_picker_drain_stops_category_and_search() {
    let (category_listener, category_path) = bind_test("trio-drain-category");
    let (search_listener, search_path) = bind_test("trio-drain-search");
    let (picker_listener, picker_path) = bind_test("trio-drain-picker");
    let stopped = [Notify::new(), Notify::new(), Notify::new()];
    let served = serve_all(
        watch::Sender::new(false),
        std::future::pending(),
        vec![
            boxed(|stopping, stop| {
                pair_service(
                    category_listener,
                    "category.run",
                    || async { applied("category", 1) },
                    stopping,
                    stop,
                    &stopped[0],
                )
            }),
            boxed(|stopping, stop| {
                pair_service(
                    search_listener,
                    "search.run",
                    || async { applied("search", 1) },
                    stopping,
                    stop,
                    &stopped[1],
                )
            }),
            boxed(|stopping, stop| {
                pair_service(
                    picker_listener,
                    "picker.run",
                    || async { Err(Error::Drain) },
                    stopping,
                    stop,
                    &stopped[2],
                )
            }),
        ],
    );
    let client = async {
        let reply = send(
            connect(&picker_path).await,
            "picker.run fingerprint fixture\n",
        )
        .await;
        for service in &stopped {
            service.notified().await;
        }
        reply
    };
    let result = timeout(Duration::from_secs(5), async {
        tokio::join!(served, client)
    })
    .await;
    for path in [category_path, search_path, picker_path] {
        unbind(&path);
    }
    let (served, reply) = result.unwrap();
    assert_eq!(served, vec![Ok(()), Ok(()), Err(())]);
    assert_eq!(reply, "failed\n");
}

#[tokio::test]
async fn termination_stops_every_service_and_category_alone_serves() {
    let (category_listener, category_path) = bind_test("pair-term-category");
    let (search_listener, search_path) = bind_test("pair-term-search");
    let (picker_listener, picker_path) = bind_test("pair-term-picker");
    let stopped = [Notify::new(), Notify::new(), Notify::new()];
    let all = serve_all(
        watch::Sender::new(false),
        async {},
        vec![
            boxed(|stopping, stop| {
                pair_service(
                    category_listener,
                    "category.run",
                    || async { applied("category", 1) },
                    stopping,
                    stop,
                    &stopped[0],
                )
            }),
            boxed(|stopping, stop| {
                pair_service(
                    search_listener,
                    "search.run",
                    || async { applied("search", 1) },
                    stopping,
                    stop,
                    &stopped[1],
                )
            }),
            boxed(|stopping, stop| {
                pair_service(
                    picker_listener,
                    "picker.run",
                    || async { applied("picker", 1) },
                    stopping,
                    stop,
                    &stopped[2],
                )
            }),
        ],
    );
    assert_eq!(
        timeout(Duration::from_secs(5), all).await.unwrap(),
        vec![Ok(()), Ok(()), Ok(())]
    );
    let (alone, alone_path) = bind_test("pair-term-alone");
    let alone_stopped = Notify::new();
    let single = serve_all(
        watch::Sender::new(false),
        async {},
        vec![boxed(|stopping, stop| {
            pair_service(
                alone,
                "category.run",
                || async { applied("category", 1) },
                stopping,
                stop,
                &alone_stopped,
            )
        })],
    );
    assert_eq!(
        timeout(Duration::from_secs(5), single).await.unwrap(),
        vec![Ok(())]
    );
    for path in [category_path, search_path, picker_path, alone_path] {
        unbind(&path);
    }
}

#[cfg(unix)]
#[tokio::test]
async fn a_failed_bind_removes_the_sockets_bound_before_it() {
    use std::os::unix::fs::DirBuilderExt;
    let dir = std::env::temp_dir().join(format!("pair-bind-{}", std::process::id()));
    fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let (category, search, picker) = (
        dir.join("category.sock"),
        dir.join("search.sock"),
        dir.join("picker.sock"),
    );
    let all = [category.as_path(), search.as_path(), picker.as_path()];
    // Another process still holds the picker name.
    let (_held, held) = bind_private(&picker).unwrap();
    assert!(bind_all(&all).is_err());
    assert!(!category.exists());
    assert!(!search.exists());
    assert!(picker.exists());
    remove_bound(&picker, &held).unwrap();
    let bound = bind_all(&all).unwrap();
    assert_eq!(bound.len(), 3);
    for (path, (_listener, mark)) in all.iter().zip(bound) {
        remove_bound(path, &mark).unwrap();
    }
    let mut alone = bind_all(&all[..1]).unwrap();
    let (_listener, mark) = alone.pop().unwrap();
    assert!(alone.is_empty());
    remove_bound(&category, &mark).unwrap();
    fs::remove_dir(dir).unwrap();
}

#[tokio::test]
async fn each_socket_admits_only_its_own_recovery_step_for_this_host() {
    for (projection, other) in [
        ("category", "search"),
        ("search", "picker"),
        ("picker", "category"),
    ] {
        let run = format!("{projection}.run");
        let verb = format!("{projection}.recover");
        let rebuild = format!("{projection}.rebuild");
        let recover = Some(Verbs {
            recover: Box::leak(verb.clone().into_boxed_str()),
            rebuild: Box::leak(rebuild.clone().into_boxed_str()),
            retry: Box::leak(format!("{projection}.retry").into_boxed_str()),
            members: 1,
        });
        let frames = [
            (
                format!("{verb} fingerprint fixture\n"),
                recover,
                Some(Kind::Recover),
            ),
            (
                format!("{rebuild} fingerprint fixture\n"),
                recover,
                Some(Kind::Rebuild),
            ),
            (format!("{rebuild} fingerprint fixture\n"), None, None),
            (format!("{rebuild} fingerprint other\n"), recover, None),
            (
                format!("{other}.rebuild fingerprint fixture\n"),
                recover,
                None,
            ),
            (
                format!("{run} fingerprint fixture\n"),
                recover,
                Some(Kind::Run),
            ),
            (format!("{verb} fingerprint fixture\n"), None, None),
            (format!("{verb} fingerprint other\n"), recover, None),
            (format!("{verb} fingerprint fixture"), recover, None),
            (format!("{verb} fingerprint fixture\nX"), recover, None),
            (format!("{verb}\n"), recover, None),
            (
                format!("{other}.recover fingerprint fixture\n"),
                recover,
                None,
            ),
            (format!("{other}.run fingerprint fixture\n"), recover, None),
            (
                format!("{projection}.retry 636174616c6f672e6974656d2d37 fingerprint fixture\n"),
                recover,
                Some(Kind::Retry("catalog.item-7".into())),
            ),
            (
                format!("{projection}.retry 636174616c6f672e6974656d2d37 fingerprint fixture\n"),
                None,
                None,
            ),
            (
                format!("{projection}.retry 636174616c6f672e6974656d2d37 fingerprint other\n"),
                recover,
                None,
            ),
            (
                format!("{other}.retry 636174616c6f672e6974656d2d37 fingerprint fixture\n"),
                recover,
                None,
            ),
            // Uppercase, odd-length, empty, NUL and non-UTF-8 ids are refused.
            (
                format!("{projection}.retry 636174616C6F67 fingerprint fixture\n"),
                recover,
                None,
            ),
            (
                format!("{projection}.retry 636 fingerprint fixture\n"),
                recover,
                None,
            ),
            (
                format!("{projection}.retry  fingerprint fixture\n"),
                recover,
                None,
            ),
            (
                format!("{projection}.retry 6100 fingerprint fixture\n"),
                recover,
                None,
            ),
            (
                format!("{projection}.retry ff fingerprint fixture\n"),
                recover,
                None,
            ),
            (
                format!("{projection}.retry fingerprint fixture\n"),
                recover,
                None,
            ),
        ];
        let run: &'static str = Box::leak(run.into_boxed_str());
        for (frame, offered, expected) in frames {
            let (a, b) = pair();
            let (response, dispatch) = tokio::join!(
                async {
                    let mut a = a;
                    a.write_all(frame.as_bytes()).await.unwrap();
                    a.shutdown().await.unwrap();
                    let mut response = String::new();
                    // An admitted request gets no reply until its flight settles.
                    if expected.is_none() {
                        let _ = a.read_to_string(&mut response).await;
                    }
                    response
                },
                request(b, run, offered, Arc::from("fingerprint fixture\n"))
            );
            assert_eq!(dispatch.map(|(_, kind)| kind), expected, "{frame}");
            if expected.is_none() {
                assert!(response.is_empty() || response == "refused\n", "{frame}");
            }
        }
    }
}

#[test]
fn recovery_replies_name_the_owner_fence_and_step() {
    let step = |step| {
        recovery_reply(Ok(Some(Recovered {
            owner_id: "native-category-test".into(),
            fencing_token: 7,
            step,
        })))
    };
    assert_eq!(
        step(Recovery::Current),
        "recovery native-category-test 7 current\n"
    );
    assert_eq!(
        step(Recovery::Reset),
        "recovery native-category-test 7 reset\n"
    );
    assert_eq!(
        step(Recovery::Replayed {
            checkpoint: 40,
            processed: 3
        }),
        "recovery native-category-test 7 replayed 40 3\n"
    );
    assert_eq!(
        step(Recovery::Completed { checkpoint: 40 }),
        "recovery native-category-test 7 completed 40\n"
    );
    assert_eq!(recovery_reply(Ok(None)), "contended\n");
    assert_eq!(recovery_reply(Err(Error::Generation)), "failed\n");
    assert_eq!(recovery_reply(Err(Error::Overrun)), "overrun\n");
}

#[tokio::test]
async fn recovery_and_passes_never_share_a_flight_and_keep_arrival_order() {
    let (listener, path) = bind_test("category-mixed");
    let admitted = Notify::new();
    let (started, release, stop) = (Notify::new(), Notify::new(), Notify::new());
    let order = std::cell::RefCell::new(Vec::new());
    let run = || {
        let pass = order.borrow().len() as i64 + 1;
        order.borrow_mut().push("run");
        let (started, release) = (&started, &release);
        async move {
            if pass == 1 {
                started.notify_one();
                release.notified().await;
            }
            applied("test", pass)
        }
    };
    let recover = |step: Step| {
        let token = order.borrow().len() as i64 + 1;
        order.borrow_mut().push(match step {
            Step::Recover => "recover",
            Step::Rebuild => "rebuild",
            Step::Retry(_) | Step::RetryMember(..) => "retry",
        });
        async move {
            Ok(Some(Stepped::Recovered(Recovered {
                owner_id: "test".into(),
                fencing_token: token,
                step: Recovery::Reset,
            })))
        }
    };
    let server = serve(
        listener,
        "category.run",
        Arc::from("fingerprint fixture\n"),
        run,
        Some((
            Verbs {
                recover: "category.recover",
                rebuild: "category.rebuild",
                retry: "category.retry",
                members: 1,
            },
            recover,
        )),
        stop.notified(),
        || {},
        &admitted,
    );
    let connect = |frame: &'static str| {
        let path = path.clone();
        async move { send(connect(&path).await, frame).await }
    };
    let client = async {
        let first = tokio::spawn(connect("category.run fingerprint fixture\n"));
        admitted.notified().await;
        started.notified().await;
        let recovering = tokio::spawn(connect("category.recover fingerprint fixture\n"));
        admitted.notified().await;
        let later = tokio::spawn(connect("category.run fingerprint fixture\n"));
        admitted.notified().await;
        let also = tokio::spawn(connect("category.recover fingerprint fixture\n"));
        admitted.notified().await;
        let rebuilding = tokio::spawn(connect("category.rebuild fingerprint fixture\n"));
        admitted.notified().await;
        release.notify_one();
        let replies = [
            first.await.unwrap(),
            recovering.await.unwrap(),
            later.await.unwrap(),
            also.await.unwrap(),
            rebuilding.await.unwrap(),
        ];
        stop.notify_one();
        replies
    };
    let result = timeout(Duration::from_secs(5), async {
        tokio::join!(server, client)
    })
    .await;
    unbind(&path);
    let (done, replies) = result.unwrap();
    assert_eq!(done, Ok(()));
    // Both recovery requests arrived during the first pass and share one step,
    // which runs before the pass requested after the first of them. The rebuild
    // never shares the recovery's step: it gets its own, last, as it arrived.
    assert_eq!(
        replies,
        [
            "applied test 1 10 1\n",
            "recovery test 2 reset\n",
            "applied test 3 30 1\n",
            "recovery test 2 reset\n",
            "recovery test 4 reset\n",
        ]
    );
    assert_eq!(*order.borrow(), ["run", "recover", "run", "rebuild"]);
}

#[test]
fn a_retry_frame_names_a_bounded_stream_id() {
    let fingerprint = "fingerprint fixture\n";
    let frame = |hex: &str| format!("category.retry {hex} {fingerprint}");
    // Bytes that are not UTF-8 are refused.
    let invalid = "ab".repeat(STREAM_ID_LIMIT);
    assert_eq!(
        retry_stream(frame(&invalid).as_bytes(), "category.retry", fingerprint),
        None
    );
    let too_long = "61".repeat(STREAM_ID_LIMIT + 1);
    assert_eq!(
        retry_stream(frame(&too_long).as_bytes(), "category.retry", fingerprint),
        None
    );
    let at_limit = "61".repeat(STREAM_ID_LIMIT);
    assert_eq!(
        retry_stream(frame(&at_limit).as_bytes(), "category.retry", fingerprint),
        Some("a".repeat(STREAM_ID_LIMIT))
    );
    // Multibyte UTF-8 is accepted as the event store's text ids are.
    assert_eq!(
        retry_stream(frame("c3a9").as_bytes(), "category.retry", fingerprint),
        Some("\u{e9}".into())
    );
}

#[test]
fn retry_replies_name_the_owner_fence_counts_and_state() {
    use chase_sets_discovery_category_runner::postgres::BlockedStreamRetried;
    let reply = |state| {
        step_reply(Ok(Some(Stepped::Retried(Retried {
            owner_id: "native-category-test".into(),
            fencing_token: 7,
            retry: BlockedStreamRetried {
                state,
                inspected: 3,
                applied: 2,
            },
        }))))
    };
    assert_eq!(
        reply(BlockedStreamRetryState::Resolved),
        "retry native-category-test 7 3 2 resolved\n"
    );
    assert_eq!(
        reply(BlockedStreamRetryState::AlreadyResolved),
        "retry native-category-test 7 3 2 already-resolved\n"
    );
    for (reason, word) in [
        (StillBlocked::Transient, "transient"),
        (StillBlocked::Poison, "poison"),
        (StillBlocked::Deferred, "deferred"),
        (StillBlocked::CascadeIncomplete, "cascade"),
        (StillBlocked::Deadline, "deadline"),
    ] {
        assert_eq!(
            reply(BlockedStreamRetryState::StillBlocked(reason)),
            format!("retry native-category-test 7 3 2 {word}\n")
        );
    }
    assert_eq!(step_reply(Ok(None)), "contended\n");
    assert_eq!(step_reply(Err(Error::Lease)), "failed\n");
    assert_eq!(step_reply(Err(Error::Overrun)), "overrun\n");
}

#[cfg(windows)]
#[test]
fn a_pipe_endpoint_is_a_lowercase_local_pipe_name() {
    fn input<'a>(
        socket: Option<&'a str>,
        search: Option<&'a str>,
    ) -> impl Fn(&str) -> Option<String> + 'a {
        move |s: &str| {
            match s {
                "DISCOVERY_CATEGORY_SOCKET" => return socket.map(String::from),
                "DISCOVERY_SEARCH_SOCKET" => return search.map(String::from),
                "DISCOVERY_SEARCH_ALIASES" => return search.map(|_| "on".into()),
                _ => {}
            }
            let (group, key) = s.strip_prefix("DISCOVERY_CATEGORY_")?.split_once('_')?;
            // No picker or shared group: only Catalog, Discovery and control are bound.
            if !["CATALOG", "DISCOVERY", "CONTROL"].contains(&group) {
                return None;
            }
            let name = group.to_ascii_lowercase();
            Some(match key {
                "URL" => format!("postgresql://{name}:fixture@localhost:5433/test"),
                "ROLE" | "SCHEMA" => name,
                "DATABASE" => "test".into(),
                _ => return None,
            })
        }
    }
    let category = r"\\.\pipe\chase-sets-category-0123abcd";
    let search = r"\\.\pipe\chase-sets-search-0123abcd";
    let loaded = config::Config::load(input(Some(category), Some(search))).unwrap();
    assert_eq!(loaded.socket, category);
    assert_eq!(loaded.search.unwrap().socket, search);
    let long = format!(r"\\.\pipe\{}", "a".repeat(201));
    for socket in [
        r"\\.\pipe\",
        r"\\.\pipe\Chase-Sets",
        r"\\.\pipe\chase_sets",
        r"\\.\pipe\chase.sets",
        r"\\.\pipe\chase\sets",
        r"\\.\pipe\chase/sets",
        r"\\server\pipe\chase-sets",
        r"\\?\pipe\chase-sets",
        r"\\.\PIPE\chase-sets",
        "C:\\chase-sets\\host.sock",
        "/private/test.sock",
        long.as_str(),
    ] {
        assert!(
            config::Config::load(input(Some(socket), None)).is_none(),
            "{socket}"
        );
        assert!(
            config::Config::load(input(Some(category), Some(socket))).is_none(),
            "{socket}"
        );
    }
    // Never the category pipe again.
    assert!(config::Config::load(input(Some(category), Some(category))).is_none());
}

#[cfg(windows)]
#[tokio::test]
async fn a_pipe_admits_only_this_user_and_never_serves_beside_a_squatter() {
    let (listener, path) = bind_test("pipe-owner");
    let only = format!("D:P(A;;FA;;;{})", pipe::user_sid().unwrap());
    assert_eq!(listener.dacl().unwrap(), only);
    // A name some process created first is refused, even this host's own.
    assert!(bind_private(&path).is_err());
    let mut listener = listener;
    let (_server, _client) = tokio::join!(listener.accept(), connect(&path));
    // Each later instance carries the same DACL.
    assert_eq!(listener.dacl().unwrap(), only);
}

#[cfg(windows)]
#[tokio::test]
async fn a_failed_bind_releases_the_pipes_bound_before_it() {
    let name = |kind: &str| {
        PathBuf::from(format!(
            r"\\.\pipe\chase-sets-test-bind-{kind}-{}",
            std::process::id()
        ))
    };
    let (category, search, picker) = (name("category"), name("search"), name("picker"));
    let all = [category.as_path(), search.as_path(), picker.as_path()];
    // Another process still holds the picker name.
    let held = bind_private(&picker).unwrap();
    assert!(bind_all(&all).is_err());
    drop(held);
    // The earlier pipes went away with the failed set, so all of them bind again.
    assert_eq!(bind_all(&all).unwrap().len(), 3);
}

#[tokio::test]
async fn a_newline_ends_a_frame_without_eof_where_pipes_cannot_half_close() {
    let (mut a, mut b) = tokio::io::duplex(64);
    a.write_all(b"live\n").await.unwrap();
    let mut buf = Vec::new();
    read_frame(&mut b, 16, true, &mut buf).await.unwrap();
    assert_eq!(buf, b"live\n");
    // Bytes that arrive with the line stay in the frame, so it is refused.
    a.write_all(b"live\nX").await.unwrap();
    buf.clear();
    read_frame(&mut b, 16, true, &mut buf).await.unwrap();
    assert_eq!(buf, b"live\nX");
    // A frame that never ends stops one byte past its limit.
    a.write_all(&[b'x'; 40]).await.unwrap();
    buf.clear();
    read_frame(&mut b, 16, true, &mut buf).await.unwrap();
    assert_eq!(buf.len(), 17);
}
