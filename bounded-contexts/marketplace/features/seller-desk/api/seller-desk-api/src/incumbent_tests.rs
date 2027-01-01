//! The TypeScript whose answer this route gives. When one of these tests fails, compare the changed
//! TypeScript with this crate before the new value goes in. What the crates of the other contexts read for
//! the list is pinned there.

use crate::{
    agents::{MOST, PERMISSIONED, UNREADABLE},
    queue::{SEVERITIES, SOURCES, Source},
    routes::{CONTEXT, NEEDED, PATIENCE},
    sources::{CONFIRMING, OPEN_OFFERS, UNEXPLAINED, WAITING_LISTINGS},
};

const QUEUE: &str = include_str!("../../../../../../../contracts/seller-attention-queue/index.ts");
const DESK: &str = include_str!("../../../../../../../contracts/seller-desk/index.ts");
const APP: &str = include_str!("../../../../../../../deployables/platform-api/src/app.ts");
const LABELS: &str = include_str!("../../../../../../../contracts/http/money-status.ts");
const ROUTE: &str = include_str!("../../route.ts");
const TOOL: &str = include_str!("../../mcp.ts");
const RUNTIME: &str = include_str!("../../../read-model/runtime.ts");
const MOUNTED: &str = include_str!("../../../../../../marketplace/api.ts");
const SERVICES: &str =
    include_str!("../../../../../../marketplace/support/runtime-support/services.ts");
const OFFERS: &str = include_str!(
    "../../../../../../marketplace/features/offers/read-model/seller-attention-source.ts"
);
const LISTINGS: &str = include_str!(
    "../../../../../../marketplace/features/listings/read-model/seller-attention-source.ts"
);
const SHIPMENTS: &str = include_str!(
    "../../../../../../fulfillment/features/shipments/read-model/seller-attention-source.ts"
);
const CHANNEL_ORDERS: &str = include_str!(
    "../../../../../../fulfillment/features/channel-fulfillment/read-model/seller-attention-source.ts"
);
const IMPORTS: &str = include_str!(
    "../../../../../../inventory/features/import-batches/read-model/seller-attention-source.ts"
);
const PAYOUTS: &str = include_str!(
    "../../../../../../settlement/features/payouts/read-model/seller-attention-source.ts"
);
const SUMMARY: &str =
    include_str!("../../../../../../settlement/features/payouts/read-model/payout-summary.ts");
const CHANNELS: &str = include_str!(
    "../../../../../../channels/features/connection-attention/read-model/attention-source.ts"
);
const REPRICING: &str = include_str!(
    "../../../../../../pricing/features/repricing-engine/read-model/seller-attention-source.ts"
);

/// From the one place where a source says `from` to where it next says `to`, or to its end.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    let end = match to {
        "" => rest.len(),
        to => rest.find(to).unwrap_or_else(|| panic!("no end of {from}")),
    };
    format!("{from}{}", &rest[..end])
}

/// FNV-1a.
fn hash(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[test]
fn the_typescript_is_the_one_this_follows() {
    let pins = [
        (
            ROUTE,
            "export function createSellerAttentionQueueRoutes(",
            "",
            0x920b_1db8_0572_78f2,
        ),
        (TOOL, "function withheldSources(", "", 0xf323_485e_94d5_2cb9),
        (
            RUNTIME,
            "export function createSellerAttentionQueueRuntime(",
            "",
            0x8168_86c2_b1a7_df4a,
        ),
        (
            SERVICES,
            "= createSellerAttentionQueueRuntime([",
            "]);",
            0x1ac6_cf5e_1e49_efa6,
        ),
        (
            APP,
            "  const sellerAttentionSources = [",
            "\n  ];\n",
            0x83f5_685f_adae_3fad,
        ),
        (
            QUEUE,
            "const TEMPORARY_OWNER_ROUTE_FALLBACKS",
            "\n};\n",
            0xb923_5545_60a6_94e6,
        ),
        (
            QUEUE,
            "export function resolveSellerAttentionDeepLink(",
            "\n}\n",
            0x564c_1c62_48fa_f42c,
        ),
        (
            QUEUE,
            "export function buildSellerAttentionItem(",
            "\n}\n",
            0x4bb1_02ca_4c41_9a02,
        ),
        (
            QUEUE,
            "export function isSellerAttentionItem(",
            "\n}\n",
            0xaab6_d727_b03c_1282,
        ),
        (
            QUEUE,
            "async function loadSource(",
            "\n}\n",
            0x292e_391e_68a1_19a4,
        ),
        (
            QUEUE,
            "function emptyBySource(",
            "\n}\n",
            0xd260_f3a7_f3bb_8d64,
        ),
        (QUEUE, "function rollup(", "\n}\n", 0x3e3e_66f2_2890_9d31),
        (
            QUEUE,
            "export async function aggregateSellerAttentionQueue(",
            "",
            0xaedd_7455_4a46_f480,
        ),
        (DESK, "function toTime(", "\n}\n", 0x2efc_1f71_6023_7008),
        (
            DESK,
            "export function compareSellerAttentionItems(",
            "\n}\n",
            0x7d4b_b466_f410_9a2f,
        ),
        (
            OFFERS,
            "export function toOfferResponseAttentionItems(",
            "",
            0xffc0_49f6_e118_aced,
        ),
        (
            LISTINGS,
            "export function toListingActionAttentionItems(",
            "",
            0x90fa_4c67_55a3_f767,
        ),
        (
            SHIPMENTS,
            "export function createShipByAttentionSourceFromReadModel(",
            "",
            0x8d9e_5b33_286c_1afa,
        ),
        (
            CHANNEL_ORDERS,
            "const WORK_WAIT_MS",
            "",
            0xef02_d4ef_d946_cc4a,
        ),
        (
            IMPORTS,
            "export function toImportResolutionAttentionItems(",
            "",
            0xd4e0_87a7_52a5_1eb0,
        ),
        (
            PAYOUTS,
            "export function selectBlockedPayoutAttentionRows(",
            "",
            0x8cc2_8205_8cc7_cd92,
        ),
        (
            CHANNELS,
            "export function createChannelActionAttentionSource(",
            "",
            0x6efa_d14b_91f0_cfc3,
        ),
        (
            REPRICING,
            "export function toRepricingAttentionItems(",
            "",
            0x8f98_6188_24f4_fe53,
        ),
    ];
    let moved: Vec<String> = pins
        .into_iter()
        .filter_map(|(source, from, to, pin)| {
            let now = hash(&part(source, from, to));
            (now != pin).then(|| format!("{from} {now:#018x}"))
        })
        .collect();
    assert_eq!(moved, [""; 0]);
}

#[test]
fn a_statement_is_the_typescript_one() {
    for (statement, source) in [(OPEN_OFFERS, OFFERS), (WAITING_LISTINGS, LISTINGS)] {
        let source = source.replace('\r', "");
        assert!(source.contains(&format!("`{statement}`")));
    }
}

/// What a source of the contract says for one of its members.
fn member<'a>(of: &'a str, name: &str) -> &'a str {
    let (_, rest) = of.split_once(&format!("    {name}: \"")).expect(name);
    rest.split_once('"').unwrap().0
}

#[test]
fn the_sources_are_those_of_the_contract() {
    let listed = part(
        DESK,
        "export const SELLER_ATTENTION_SOURCES:",
        "\n] as const;",
    );
    let listed: Vec<&str> = listed.split("\n  {\n").skip(1).collect();
    assert_eq!(listed.len(), SOURCES.len());
    let ranks = part(
        DESK,
        "export const SELLER_ATTENTION_SOURCE_PRIORITY:",
        "\n};\n",
    );
    let own = part(QUEUE, "const TEMPORARY_OWNER_ROUTE_FALLBACKS", "\n};\n");
    for (told, source) in listed.into_iter().zip(SOURCES) {
        let Source {
            id,
            entity,
            surface,
            href,
            priority,
            ..
        } = source;
        assert_eq!(member(told, "id"), *id);
        assert_eq!(member(told, "entity"), *entity);
        assert_eq!(member(told, "target"), *surface);
        assert!(
            ranks.contains(&format!("\n  \"{id}\": {priority},")),
            "{id}"
        );
        let route = match own.split_once(&format!("\n  \"{id}\": \"")) {
            Some((_, rest)) => rest.split_once('"').unwrap().0.to_owned(),
            None => {
                let desk = DESK.replace('\r', "");
                let (_, of) = desk
                    .split_once(&format!("\n    id: \"{surface}\",\n"))
                    .expect(surface);
                let (_, route) = of.split_once("\n    routePath: ").unwrap();
                match route.split_once(",\n").unwrap().0 {
                    "null" => format!("/account/desk?drawer={surface}&entity=:id"),
                    route => route.trim_matches('"').to_owned(),
                }
            }
        };
        let named = route
            .split_once(':')
            .map(|(before, _)| format!("{before}{{}}"));
        assert_eq!(named.unwrap_or(route), *href, "{id}");
    }
    let ranks = part(
        DESK,
        "export const SELLER_ATTENTION_SEVERITY_RANK:",
        "\n};\n",
    );
    for (severity, rank) in SEVERITIES.into_iter().zip([3, 2, 1]) {
        assert!(ranks.contains(&format!("\n  {severity}: {rank},")));
    }
}

#[test]
fn the_route_asks_for_what_the_typescript_asks_for() {
    let needed = part(ROUTE, "const REQUIRED_PERMISSIONS = [", "] as const;");
    let needed: Vec<&str> = needed.split('"').skip(1).step_by(2).collect();
    assert_eq!(needed, NEEDED);
    let [rule] = CONTEXT.mount.rules else {
        panic!("one route");
    };
    let path = rule.path.strip_prefix("/api/marketplace").unwrap();
    assert!(MOUNTED.contains(&format!(
        "app.route(\"{path}\", createSellerAttentionQueueRoutes("
    )));
    let patience = format!("const WORK_WAIT_MS = {}_000;", PATIENCE.as_secs());
    assert!(CHANNEL_ORDERS.contains(&patience));
}

#[test]
fn a_payout_says_the_typescript_words() {
    let why = format!("const unexplainedPayoutFailure = \"{}\";", UNEXPLAINED.0);
    assert!(SUMMARY.contains(&why));
    assert!(PAYOUTS.contains(&format!("? \"{}\" :", UNEXPLAINED.1)));
    assert!(LABELS.contains(&format!("\"{CONFIRMING}\"")));
}

#[test]
fn an_agent_is_told_the_typescript_words() {
    let left_out = part(TOOL, "const PERMISSIONED_SOURCES = [", "] as const;");
    let listed = PERMISSIONED.map(|(source, permission, why)| {
        let id = source.id;
        format!("  {{ id: \"{id}\", permission: \"{permission}\", reason: \"{why}\" }},\n")
    });
    assert_eq!(
        left_out,
        format!("const PERMISSIONED_SOURCES = [\n{}", listed.concat())
    );
    assert!(TOOL.contains(&format!(
        "const UNREADABLE_SOURCE_REASON = \"{UNREADABLE}\";"
    )));
    assert!(TOOL.contains(&format!("const MAX_ATTENTION_ITEMS = {MOST};")));
    // Those that the tool asks for itself are the route's without the two that it leaves out.
    let asked = part(
        TOOL,
        "const SELLER_ATTENTION_PERMISSIONS = [",
        "] as const;",
    );
    let asked: Vec<&str> = asked.split('"').skip(1).step_by(2).collect();
    let needed = NEEDED.into_iter().filter(|it| *it != "channels.view");
    assert_eq!(asked, needed.collect::<Vec<_>>());
}
