//! The TypeScript of the reads over several contexts. When one of the pinned parts changes, carry the change
//! over, or see that nothing here depends on it, and then take the hash the failure names.

use super::{hash, part};

const OPS_HTTP: &str = include_str!(
    "../../../../../../../../bounded-contexts/platform-operations/features/insights-dashboards/api/ops-http.ts"
);
const TRADES: &str = include_str!(
    "../../../../../../../../bounded-contexts/pricing/features/market-rollups/read-model/platform-queries.ts"
);
const OFFER_HTTP: &str = include_str!(
    "../../../../../../../../bounded-contexts/platform-operations/features/offer-economics/api/offer-economics-http.ts"
);
const OFFER_AGENTS: &str = include_str!(
    "../../../../../../../../bounded-contexts/platform-operations/features/offer-economics/api/mcp.ts"
);
const OFFER: &str = include_str!(
    "../../../../../../../../bounded-contexts/platform-operations/features/offer-economics/api/offer-economics-runtime.ts"
);
const OFFER_POLICY: &str = include_str!(
    "../../../../../../../../bounded-contexts/platform-operations/features/offer-economics/read-model/offer-economics-policy.ts"
);
const LISTED: &str = include_str!(
    "../../../../../../../../bounded-contexts/marketplace/features/listings/read-model/queries.ts"
);
const TERMS: &str = include_str!(
    "../../../../../../../../bounded-contexts/commercial-terms/features/resolutions/read-model/resolve.ts"
);
const RESERVE: &str = include_str!(
    "../../../../../../../../bounded-contexts/settlement/features/wallets/read-model/protection-reserve-summary.ts"
);
const LOOKUP_ROUTE: &str = include_str!(
    "../../../../../../../../bounded-contexts/platform-operations/features/support-reference-lookup/api/route.ts"
);
const LOOKUP: &str = include_str!(
    "../../../../../../../../bounded-contexts/platform-operations/features/support-reference-lookup/api/runtime.ts"
);
const LOOKUPS: &str = include_str!(
    "../../../../../../../../bounded-contexts/platform-operations/features/support-reference-lookup/api/cross-context.ts"
);
const SERVICES: &str = include_str!(
    "../../../../../../../../bounded-contexts/platform-operations/support/runtime-support/services.ts"
);
const REFERENCE: &str =
    include_str!("../../../../../../../../contracts/primitives/support-reference.ts");
const ORDER: &str = include_str!(
    "../../../../../../../../bounded-contexts/ordering/features/orders/read-model/support-lookup.ts"
);
const SHIPMENT: &str = include_str!(
    "../../../../../../../../bounded-contexts/fulfillment/features/shipments/read-model/support-lookup.ts"
);
const PAYOUT: &str = include_str!(
    "../../../../../../../../bounded-contexts/settlement/features/payouts/read-model/support-lookup.ts"
);
const ADJUSTMENT: &str = include_str!(
    "../../../../../../../../bounded-contexts/settlement/features/wallets/read-model/wallet-adjustment-support-lookup.ts"
);
const CHECKOUT: &str = include_str!(
    "../../../../../../../../bounded-contexts/checkout/features/support-lookup/api/runtime.ts"
);
const CONFIRMATION: &str = include_str!(
    "../../../../../../../../bounded-contexts/checkout/features/sell-list/read-model/support-reference.ts"
);
const QUEUE_ROUTE: &str = include_str!(
    "../../../../../../../../bounded-contexts/platform-operations/features/operations-attention-queue/api/route.ts"
);
const QUEUE: &str = include_str!(
    "../../../../../../../../bounded-contexts/platform-operations/features/operations-attention-queue/read-model/attention-queue.ts"
);
const QUEUE_ORDER: &str = include_str!(
    "../../../../../../../../bounded-contexts/platform-operations/features/operations-attention-queue/read-model/ordering.ts"
);
const QUEUE_SOURCES: &str = include_str!(
    "../../../../../../../../bounded-contexts/platform-operations/features/operations-attention-queue/read-model/sources.ts"
);
const LATE: &str = include_str!(
    "../../../../../../../../bounded-contexts/ordering/features/orders/read-model/queries.ts"
);
const FRAUD: &str = include_str!(
    "../../../../../../../../bounded-contexts/payments/features/payments/read-model/fraud-signals.ts"
);

const CONNECTIONS_ROUTE: &str = include_str!(
    "../../../../../../../../bounded-contexts/platform-operations/features/provider-connections/api/routes.ts"
);
const CONNECTIONS_ACCESS: &str = include_str!(
    "../../../../../../../../bounded-contexts/platform-operations/features/provider-connections/api/access.ts"
);
const CONNECTIONS: &str = include_str!(
    "../../../../../../../../bounded-contexts/platform-operations/features/provider-connections/api/runtime.ts"
);
const CONNECTIONS_AGE: &str = include_str!(
    "../../../../../../../../bounded-contexts/platform-operations/features/provider-connections/api/freshness.ts"
);
const CONNECTIONS_SOURCES: &str = include_str!(
    "../../../../../../../../bounded-contexts/platform-operations/features/provider-connections/api/cross-context.ts"
);
const SELLERS: &str = include_str!(
    "../../../../../../../../bounded-contexts/channels/features/connections/read-model/operator-read-source.ts"
);
const SELLERS_HEALTH: &str = include_str!(
    "../../../../../../../../bounded-contexts/channels/features/connection-health/read-model/store.ts"
);
const WORDS: &str = include_str!(
    "../../../../../../../../contracts/localization/locales/en/platform-operations.ts"
);

/// To the end of a file where there is no text it ends before.
#[test]
fn the_typescript_of_the_reads_is_the_one_this_follows() {
    let pins = [
        (
            CONNECTIONS_ROUTE,
            "export function createProviderConnectionsRoutes(",
            "",
            0x9218_55f3_1f8b_a0f2,
        ),
        (
            CONNECTIONS_ACCESS,
            "export function requireProviderConnectionsActor(",
            "",
            0xd6c8_dc1e_2d35_e19f,
        ),
        (
            CONNECTIONS,
            "async function readSection(",
            "",
            0x0d45_3974_a3a1_118b,
        ),
        (
            CONNECTIONS_AGE,
            "function timestampMillis(",
            "",
            0xa4e7_5b9c_5c8d_df8b,
        ),
        (
            CONNECTIONS_SOURCES,
            "export function createProviderConnectionsCrossContext(",
            "",
            0xcc53_7579_6c51_8f6b,
        ),
        (SELLERS, "const pageSize = 100;", "", 0x4830_686b_c16b_2dcd),
        (
            SELLERS_HEALTH,
            "export async function readOperatorHealthSummaries(",
            "\n}\n",
            0xb06d_9ae4_2f4c_815c,
        ),
        (
            OFFER_AGENTS,
            "function readOptionalText(",
            "",
            0x114e_330e_f212_fe5e,
        ),
        (
            OPS_HTTP,
            "function requireActor(",
            "",
            0xad45_7a9c_8f22_0b56,
        ),
        (
            TRADES,
            "function getPlatformGmvSeries(",
            "\n}\n",
            0xc19b_e3b1_10d2_4454,
        ),
        (
            TRADES,
            "function toPlatformGmvSeriesPoint(",
            "\n}\n",
            0xc7ff_6dae_a7da_a462,
        ),
        (
            TRADES,
            "function getPlatformKpiSummary(",
            "\n}\n",
            0x7469_ee94_4454_433e,
        ),
        (
            TRADES,
            "function getPlatformLiquiditySummary(",
            "\n}\n",
            0xc4b1_2388_5144_23dc,
        ),
        (
            TRADES,
            "function getSellerCohortGmvSummary(",
            "\n}\n",
            0x8acb_8895_8df1_7ac8,
        ),
        (
            TRADES,
            "function getSellerCohortWeeklyGmv(",
            "\n}\n",
            0x3ec6_416a_8ba5_2e64,
        ),
        (
            TRADES,
            "function getTopCatalogItemsByGmv(",
            "\n}\n",
            0x71cf_b3b4_108a_fed4,
        ),
        (
            OFFER_HTTP,
            "function requireActor(",
            "",
            0x0121_dbac_d92b_6c48,
        ),
        (
            OFFER,
            "function createOfferEconomicsRuntime(",
            "\n}\n",
            0x5a40_4cce_6153_bf77,
        ),
        (
            OFFER_POLICY,
            "function computeWeeklySellThrough(",
            "",
            0xdf26_631c_c0f9_e300,
        ),
        (
            LISTED,
            "function getLockedFeeListingCohortSummary(",
            "\n}\n",
            0x72c1_2219_adca_5ea8,
        ),
        (
            TERMS,
            "async function getActiveSchedule(",
            "\n}\n",
            0xac6c_6bdf_210e_959e,
        ),
        (
            TERMS,
            "function resolveStandardScheduleTerms(",
            "\n}\n",
            0x86bf_6810_ce3e_c7bd,
        ),
        (
            RESERVE,
            "function getProtectionReserveSummary(",
            "\n}\n",
            0x2a67_a77d_ade4_a82c,
        ),
        (
            LOOKUP_ROUTE,
            "function requireAccess(",
            "",
            0x0e31_d224_4033_eb70,
        ),
        (
            LOOKUP,
            "function resolveSupportReference(",
            "\n}\n",
            0xcca6_a5c4_630f_29d0,
        ),
        (
            LOOKUPS,
            "function createSupportReferenceLookupCrossContext(",
            "",
            0x383a_4b62_c5f4_b735,
        ),
        (
            SERVICES,
            "const ownSupportReferenceLookup:",
            "\n  };\n",
            0xc5ba_f044_c9da_b3c3,
        ),
        (
            REFERENCE,
            "const TYPED_ID_CONTEXT_BY_PREFIX:",
            "",
            0xb929_3633_9596_d0d1,
        ),
        (
            ORDER,
            "const supportLookupSelect",
            "",
            0x9039_7431_6e01_6310,
        ),
        (
            SHIPMENT,
            "const supportLookupSelect",
            "",
            0xa438_9d07_8d06_0f33,
        ),
        (
            PAYOUT,
            "const supportLookupSelect",
            "",
            0x6bf6_df50_7389_21ba,
        ),
        (
            ADJUSTMENT,
            "const supportLookupSelect",
            "",
            0x3746_360f_05dc_1f3d,
        ),
        (
            CHECKOUT,
            "async function lookupCheckoutSupportReference(",
            "",
            0x4de0_a4ac_ecb1_eb6f,
        ),
        (
            CONFIRMATION,
            "const SELL_LIST_CONFIRMATION_SUPPORT_PREFIX",
            "",
            0x6c3c_a10b_63f9_f506,
        ),
        (
            QUEUE_ROUTE,
            "const QUEUE_READ_LIMIT",
            "",
            0x4f8b_7745_935a_871f,
        ),
        (
            QUEUE,
            "function buildOperationsAttentionItem(",
            "",
            0x3dca_4996_8d94_76f7,
        ),
        (
            QUEUE_ORDER,
            "export const OPERATIONS_ATTENTION_SEVERITY_RANK",
            "",
            0x84aa_14e7_1459_13df,
        ),
        (
            QUEUE_SOURCES,
            "export function canViewOperationsAttentionSource(",
            "",
            0xeb02_28ff_ca50_3782,
        ),
        (
            LATE,
            "function listOrdersPastPaymentDeadline(",
            "\n}\n",
            0x2863_717b_75aa_e529,
        ),
        (
            LATE,
            "function listOrdersHeldAfterLostDispute(",
            "\n}\n",
            0x9f02_6dc8_ad9b_83cd,
        ),
        (FRAUD, "const fraudSignalKinds", "", 0xc413_fcb9_685c_2b51),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(source, from, to, pinned)| {
            let part = match *to {
                "" => to_the_end(source, from),
                to => part(source, from, to),
            };
            let hash = hash(&part);
            (hash != *pinned).then(|| format!("{from} is {hash:#x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

#[test]
fn who_may_not_see_the_connections_is_told_so_in_the_same_words() {
    let words = WORDS.replace('\r', "");
    for (name, says) in [
        ("authenticationRequired", crate::connections::SIGNED_OUT),
        ("forbidden", crate::connections::FORBIDDEN),
    ] {
        let name = format!("  \"platformOperations.providerConnections.{name}\":");
        let (_, rest) = words.split_once(&name).unwrap();
        assert!(
            rest.trim_start().starts_with(&format!("\"{says}\",\n")),
            "{name}"
        );
    }
}

#[test]
fn two_fees_at_once_are_refused_with_the_same_words() {
    assert!(TERMS.contains(&format!("\"{}\"", crate::economics::OVERLAPPING)));
}

fn to_the_end(source: &str, from: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    format!("{from}{rest}")
}
