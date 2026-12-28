//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{CONTEXT, batches, listing, listings, public};
use chase_sets_api_mounts::{Access, Waits};
use chase_sets_marketplace_listing_runner::LISTING;
use http::Method;
use serde_json::Value;

const API: &str = include_str!("../../../../../api.ts");
const INDEX: &str = include_str!("../../../../../index.ts");
const ROUTES: &str = include_str!("../../route.ts");
const PAGES: &str = include_str!("../../page-query.ts");
const ERRORS: &str = include_str!("../../listing-errors.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const QUERIES: &str = include_str!("../../../read-model/queries.ts");
const STORED_PHOTOS: &str = include_str!("../../../read-model/stored-photos.ts");
const RESOLVER: &str = include_str!("../../evidence-requirement-resolver.ts");
const TOLD: &str = include_str!("../../evidence-readiness.ts");
const READINESS: &str = include_str!("../../../domain/listing-evidence-readiness.ts");
const COVERAGE: &str = include_str!("../../../domain/evidence-coverage.ts");
const VALUES: &str = include_str!("../../../domain/public-values.ts");
const GALLERY: &str = include_str!("../../../domain/evidence-gallery.ts");
const DOMAIN: &str = include_str!("../../../domain/domain.ts");
const TARGET_PRICE: &str = include_str!("../../../domain/target-price.ts");
const TARGETS: &str = include_str!("../../target-runtime.ts");
const QUESTION: &str = include_str!("../../target-validation.ts");
const RECOVERY: &str = include_str!("../../listing-recovery.ts");
const BATCHES: &str = include_str!("../../listing-batch.ts");
const ATTEMPTS: &str = include_str!("../../listing-attempt.ts");
const CONTRACTS: &str = include_str!("../../../ui/contracts.ts");
const ATTEMPT_CONTRACTS: &str = include_str!("../../../../mutation-recovery/domain/contracts.ts");
const POLICY: &str = include_str!("../../../../listing-evidence-policy/domain/policy.ts");
const POLICIES: &str = include_str!("../../../../listing-evidence-policy/api/runtime.ts");
const RESOLVED: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/resolver.ts");
const DOCUMENTS: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/queries.ts");
const STREAM: &str = include_str!("../../../../../../../contracts/event-core/complete-stream.ts");
const LISTS: &str =
    include_str!("../../../../../../../infrastructure/event-core-postgres/list-query.ts");
const REVIEW_API: &str = include_str!("../../../../reviews/api/http.ts");
const METRICS_API: &str = include_str!("../../../../seller-metrics/api/http.ts");
const OFFER_ROUTES: &str = include_str!("../../../../offers/api/route.ts");
const OFFER_POLICY_ROUTES: &str = include_str!("../../../../offer-policy/api/route.ts");
const OFFER_PAYMENT_ROUTES: &str =
    include_str!("../../../../offer-payment-authorization/api/route.ts");
const CONSENT_ROUTES: &str =
    include_str!("../../../../offer-payment-consent/api/activation-route.ts");
const ATTEMPT_ROUTES: &str = include_str!("../../../../mutation-recovery/api/route.ts");
const DESK_ROUTES: &str = include_str!("../../../../seller-desk/api/route.ts");
const UNLISTED_ROUTES: &str = include_str!("../../../../unlisted-stock/api/route.ts");
const REPORT_ROUTES: &str = include_str!("../../../../reports/api/route.ts");
const GATE_ROUTES: &str = include_str!("../../listing-gate-policy-route.ts");
const EVIDENCE_POLICY_ROUTES: &str =
    include_str!("../../../../listing-evidence-policy/api/route.ts");
const REVIEW_ROUTES: &str = include_str!("../../../../reviews/api/route.ts");
const METRICS_ROUTES: &str = include_str!("../../../../seller-metrics/api/route.ts");
const WORDS: &str =
    include_str!("../../../../../../../contracts/localization/locales/en/marketplace.ts");
const CONTEXT_JSON: &str = include_str!("../../../../../context.json");
const WORKERS: &str = include_str!("../../../../../tests/worker-graph.contract.json");

/// From the one place where a source says `from` to where it next says `to`, or to its end.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    let length = match to {
        "" => rest.len(),
        to => rest.find(to).unwrap_or_else(|| panic!("no end of {from}")),
    };
    format!("{from}{}", &rest[..length])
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
            PAGES,
            "function parsePage(",
            "\n}\n",
            0xff76_d7e6_3e0e_2290,
        ),
        (ROUTES, "const momentSchema", "\n}\n", 0x1ec9_4e57_370c_8632),
        (
            STORED_PHOTOS,
            "export function readStoredListingPhotos(",
            "",
            0xf455_c961_beb1_8d2d,
        ),
        (
            ROUTES,
            "function requireListingAccess(",
            "\n}\n",
            0x66c4_ee2f_f7bf_0133,
        ),
        (
            ROUTES,
            "app.get(\"/listings/target-prices\", async (c) => {",
            "\n  });\n",
            0x6195_eb90_80bb_081c,
        ),
        (
            ROUTES,
            "app.get(\"/listings\", async (c) => {",
            "\n  });\n",
            0x9664_a1fd_0f5b_eb72,
        ),
        (
            ROUTES,
            "app.get(\"/listing-inventory\", async (c) => {",
            "\n  });\n",
            0x0fde_fb80_455b_85d1,
        ),
        (
            ROUTES,
            "app.get(\"/supply-locations/exists\", async (c) => {",
            "\n  });\n",
            0x80c6_0d71_a99d_de87,
        ),
        (
            ROUTES,
            "app.get(\"/listing-availability\", async (c) => {",
            "\n  });\n",
            0xdc9e_8cee_62fd_23ed,
        ),
        (
            ROUTES,
            "app.get(\"/order-capacity\", async (c) => {",
            "\n  });\n",
            0x5b9e_e040_8034_5c61,
        ),
        (
            ROUTES,
            "app.get(\"/listings/fee-lock-report\", async (c) => {",
            "\n  });\n",
            0x8394_c09f_fb77_5331,
        ),
        (
            ROUTES,
            "app.get(\"/listings/:id\", async (c) => {",
            "\n  });\n",
            0x5cf3_6401_24c7_1eb5,
        ),
        (
            ROUTES,
            "app.get(\"/listings/:id/evidence-coverage\", async (c) => {",
            "\n  });\n",
            0x2ae5_10be_bcf7_04ae,
        ),
        (
            ROUTES,
            "app.get(\"/listings/:id/fee-history\", async (c) => {",
            "\n  });\n",
            0xe817_b713_ac26_8bf5,
        ),
        (
            ROUTES,
            "app.get(\"/listings/batch/:batchId\", async (c) => {",
            "\n  });\n",
            0x8bc0_16d7_fcff_d49d,
        ),
        (
            ROUTES,
            "app.get(\"/products/:productId/market-summary\", async (c) => {",
            "\n  });\n",
            0xa8e1_cd50_ceed_75f4,
        ),
        (
            ROUTES,
            "app.get(\"/products/:productId/listings\", async (c) => {",
            "\n  });\n",
            0x1e2a_14b0_a394_29e1,
        ),
        (
            ERRORS,
            "export function listingErrorResponse(",
            "\n}\n",
            0x3433_8663_58a0_66ba,
        ),
        (
            QUERIES,
            "function copyGradedCard(",
            "\nexport type MarketplaceListingFeeLockReportRow",
            0x6054_5b01_dd69_ac3c,
        ),
        (
            QUERIES,
            "export const MARKETPLACE_ITEM_LISTINGS_DEFAULT_PAGE_SIZE",
            "\ntype MarketplacePublicListingQueryRow",
            0x2e5b_fdf3_da6b_9fe6,
        ),
        (
            QUERIES,
            "function normalizeBadgeArray(",
            "\n}\n",
            0x8e62_8f5f_f3b9_2f32,
        ),
        (
            QUERIES,
            "function mapListingRow(",
            "\n}\n",
            0x2730_463e_12e4_6f6f,
        ),
        (
            QUERIES,
            "export async function listSellerInventoryItemSupply(",
            "\n}\n",
            0xeadf_64c0_62d4_53fa,
        ),
        (
            QUERIES,
            "export async function hasSellerSupplyLocationNamed(",
            "\n}\n",
            0xcf18_33e7_26ef_1aa3,
        ),
        (
            QUERIES,
            "const SELLER_LISTING_STATUSES",
            "\nexport type MarketplaceDueSellerAvailabilityRestoreRow",
            0x46de_ce7e_aa0e_dc9b,
        ),
        (
            QUERIES,
            "export async function getMarketplaceAccountRisk(",
            "\n}\n",
            0xfa65_1406_48c3_bbc1,
        ),
        (
            QUERIES,
            "export async function listSellerListingFeeLockReport(",
            "\n}\n",
            0x8554_c286_fe2c_305e,
        ),
        (
            QUERIES,
            "export async function getSellerListing(",
            "",
            0x888b_02ca_1efd_faff,
        ),
        (
            LISTS,
            "export function escapeLikePattern(",
            "\n}\n",
            0x98c7_f3e3_e71a_a15c,
        ),
        (
            RUNTIME,
            "  async function loadOwnedListingState(",
            "\n  }\n",
            0xd626_e201_fc09_b62d,
        ),
        (
            RUNTIME,
            "  async function resolveEvidenceRequirementsForListing(",
            "\n  }\n",
            0x8f35_840e_2eec_5f63,
        ),
        (
            RUNTIME,
            "  async function evaluateListingReadiness(",
            "\n  }\n",
            0x6c17_bfc3_19f8_4b77,
        ),
        (
            RUNTIME,
            "  function stringField(",
            "\n  function createListing(",
            0x05de_a449_82ca_7f78,
        ),
        (
            RUNTIME,
            "    getListingReadiness: async (",
            "\n    },\n",
            0xa190_cfe7_817f_8aef,
        ),
        (
            RUNTIME,
            "    listSellerListings: (params) =>",
            "\n    getListingEvidenceCoverage",
            0x8a05_b292_cc70_f36b,
        ),
        (
            RUNTIME,
            "    getListingEvidenceCoverage: async (",
            "\n    },\n",
            0x79ef_57d4_2239_a80a,
        ),
        (
            RUNTIME,
            "    listSellerListingFeeHistory: async (",
            "\n    },\n",
            0x7765_1dfe_d010_f03b,
        ),
        (
            RUNTIME,
            "    listItemListings: (productId, listingId) =>",
            "\n    getInventoryItemSupply:",
            0xc0fe_be8f_1d40_aec1,
        ),
        (RESOLVER, "function stringList(", "", 0x81c7_7259_441a_4dc8),
        (
            TOLD,
            "function readinessLocaleKey(",
            "",
            0xdc70_8d2d_dc8c_3844,
        ),
        (
            READINESS,
            "function sellerTrustRequirementIsMet(",
            "",
            0xb995_64bb_538e_d109,
        ),
        (
            COVERAGE,
            "export function evidenceCoverageCodeLocaleKey(",
            "",
            0x333f_0a18_3afb_067c,
        ),
        (
            VALUES,
            "export function isRecord(",
            "",
            0xf214_075a_46c6_569e,
        ),
        (
            GALLERY,
            "function publicAsset(",
            "\n/**\n * Buyer-safe projection",
            0xc6b1_6a3f_adad_bffe,
        ),
        (
            DOMAIN,
            "export function listingPhotoAssetRevision(",
            "\n}\n",
            0x9090_e6d1_6b07_d8ae,
        ),
        (
            DOMAIN,
            "    case \"marketplace.listing.created\":",
            "\n    case \"marketplace.listing.price-updated\"",
            0xed94_456c_cfa1_39e0,
        ),
        (
            DOMAIN,
            "    case \"marketplace.listing.photos-added\":",
            "\n    case \"marketplace.listing.evidence-requirements-refreshed\"",
            0xdb57_17e8_cce2_f019,
        ),
        (
            DOMAIN,
            "export function hydrateStoredListingPhoto(",
            "\nfunction normalizeListingPhotoAssetSet(",
            0xb3f9_e850_e792_6220,
        ),
        (
            TARGET_PRICE,
            "export function listingPriceTargetKey(",
            "\n}\n",
            0x4340_79e1_9e41_cb7d,
        ),
        (
            TARGETS,
            "  async function owned(",
            "\n  }\n",
            0x4fe3_f93f_c89d_0e30,
        ),
        (
            TARGETS,
            "    async readAcceptedListingTargetPrices(",
            "\n    },\n",
            0x14cb_b284_4226_ba74,
        ),
        (QUESTION, "const identity =", ";\n", 0xfe5a_64d7_e3d0_5e17),
        (
            QUESTION,
            "export const readAcceptedListingTargetPricesSchema",
            "",
            0x272d_56d3_c27a_7452,
        ),
        (
            RECOVERY,
            "function reentryFor(",
            "\nexport function createListingRecovery(",
            0x586f_df24_fcc6_c943,
        ),
        (
            BATCHES,
            "const LISTING_BATCH_FACT",
            "\nexport type ListingBatchEntry",
            0xd349_7b5d_8f14_a88f,
        ),
        (
            BATCHES,
            "function batchKeyFingerprint(",
            "\nfunction entryFor(",
            0x2d60_5ddd_bb62_d644,
        ),
        (
            BATCHES,
            "export async function lookupListingBatch(",
            "\n}\n",
            0xebec_9831_24f9_30c7,
        ),
        (
            ATTEMPTS,
            "function ownerStream(",
            "\n}\n",
            0xabdd_cd4e_577e_f040,
        ),
        (
            ATTEMPTS,
            "function terminalEventTypes(",
            "\n}\n",
            0x8243_2d6a_79a1_39d1,
        ),
        (
            ATTEMPTS,
            "function recordedAttemptMatches(",
            "\n}\n",
            0x1938_a473_266b_2796,
        ),
        (
            ATTEMPTS,
            "async function readRecordedAttempt(",
            "\n}\n",
            0xce7c_0b48_5ed7_4eb9,
        ),
        (
            ATTEMPTS,
            "export function createListingMutationLookup(",
            "\n}\n",
            0x9ece_de38_0343_f1e9,
        ),
        (
            CONTRACTS,
            "export const listingRecoveryReferenceSchema",
            "\nexport type ListingRecoveryReference",
            0xea69_b4fc_c488_4e77,
        ),
        (
            CONTRACTS,
            "export const listingRecoveryIdentitySchema",
            "\nexport type ListingRecoveryIdentity",
            0xe818_17b9_6e8a_b62f,
        ),
        (
            ATTEMPT_CONTRACTS,
            "export const marketplaceAttemptIdSchema",
            ";\n",
            0x3395_244a_9e12_ced4,
        ),
        (
            ATTEMPT_CONTRACTS,
            "export const recoveryHashSchema",
            ";\n",
            0x5d5e_60ed_e18d_ac09,
        ),
        (
            ATTEMPT_CONTRACTS,
            "const identity =",
            ";\n",
            0xbc97_a000_fdad_9508,
        ),
        (
            ATTEMPT_CONTRACTS,
            "export function marketplaceRecoveryTargetKind(",
            "\n}\n",
            0x1322_bc82_f35e_6746,
        ),
        (
            POLICY,
            "function assert(condition",
            "",
            0xf13a_d4bc_52c6_7b5e,
        ),
        (
            POLICIES,
            "function documentVersion(",
            "\n}\n",
            0xa27d_fc1f_58e2_371f,
        ),
        (
            POLICIES,
            "    async evaluate(",
            "\n    },\n",
            0xbbe7_faff_e729_39fe,
        ),
        (
            DOCUMENTS,
            "export async function listActivePolicyDocuments(",
            "\n}\n",
            0xb3fb_1f97_1f82_6e34,
        ),
        (
            RESOLVED,
            "export function pickEffectiveCandidate<",
            "",
            0x1811_7bf3_7274_a71d,
        ),
        (
            STREAM,
            "export async function readCompleteStream(",
            "",
            0xd157_9ac6_9d8f_7d4a,
        ),
    ];
    let moved: Vec<String> = pins
        .iter()
        .filter_map(|&(source, from, to, pin)| {
            let now = hash(&part(source, from, to));
            (now != pin).then(|| format!("{from} {now:#018x}"))
        })
        .collect();
    assert_eq!(moved, [""; 0]);
}

/// The words of a list that is written once, between two marks.
fn listed(source: &str, from: &str, to: &str) -> Vec<String> {
    let list = part(source, from, to);
    let words = list.split('"').skip(1).step_by(2);
    words.map(str::to_owned).collect()
}

#[test]
fn a_command_is_named_in_the_same_words() {
    let families = listed(BATCHES, "const listingBatchFamilies = [", "]");
    assert_eq!(
        families,
        batches::FAMILIES.each_ref().map(|family| family.name)
    );
    let commands = part(BATCHES, "export const listingRecoveryCommands = {", "\n}");
    let commands = commands.lines().skip(1).map(|line| {
        let (intent, command) = line.trim().split_once(": ").unwrap();
        let command = command.trim_matches(['[', ']', ',']);
        let mut words = command.split(", ").map(|word| word.trim_matches('"'));
        let mut next = || words.next().unwrap();
        (intent.trim_matches('"'), next(), next(), next() == "true")
    });
    let commands: Vec<_> = commands.collect();
    assert_eq!(commands, batches::COMMANDS);
}

/// The page of listings a command reads back is the row this reads for its seller.
#[test]
fn a_listing_is_read_with_the_same_columns() {
    let columns = listings::COLUMNS;
    let whole = format!("SELECT {columns} FROM marketplace_listing_pages WHERE listing_id = $1");
    assert_eq!(whole, LISTING);
}

const BASE: &str = "/api/marketplace";

/// Photos from the file store, and what is told of offers, reviews, policies and the seller's desk.
const LEFT: [&str; 26] = [
    "/api/marketplace/account/listings/{id}/photos/{photoId}/jpeg",
    "/api/marketplace/account/offer-payment",
    "/api/marketplace/account/offer-policies",
    "/api/marketplace/account/offer-policies/{id}",
    "/api/marketplace/account/offers/matches",
    "/api/marketplace/account/offers/matches/{id}",
    "/api/marketplace/account/offers/matches/{id}/terms-preview",
    "/api/marketplace/account/offers/public/{id}",
    "/api/marketplace/account/offers/submitted",
    "/api/marketplace/account/offers/submitted/{id}",
    "/api/marketplace/account/seller-attention-queue",
    "/api/marketplace/account/seller-metrics",
    "/api/marketplace/account/unlisted-stock",
    "/api/marketplace/account/unlisted-stock/items",
    "/api/marketplace/accounts/{accountId}/behavioral-metrics-chips",
    "/api/marketplace/accounts/{accountId}/review-summary",
    "/api/marketplace/accounts/{accountId}/reviews",
    "/api/marketplace/listing-evidence-policy",
    "/api/marketplace/listing-evidence-policy/selectors",
    "/api/marketplace/listing-gate-policy",
    "/api/marketplace/listing-gate-policy/{id}",
    "/api/marketplace/mutation-attempts/{attemptId}",
    "/api/marketplace/reviews/{id}",
    "/api/marketplace/reviews/opportunities/orders/{orderId}",
    "/api/marketplace/reviews/received",
    "/api/marketplace/reviews/written",
];

/// Each mount of the context, the function that builds it, and the file that has it.
const MOUNTS: [(&str, &str); 3] = [
    ("buildMarketplaceApi", API),
    ("buildReviewApi", REVIEW_API),
    ("buildSellerMetricsApi", METRICS_API),
];

/// The function that registers the routes of each part, and the file that has it.
const PARTS: [(&str, &str); 17] = [
    ("createMarketplaceMutationRecoveryRoutes", ATTEMPT_ROUTES),
    ("createBuyerOfferPolicyRoutes", OFFER_POLICY_ROUTES),
    (
        "createOfferPaymentAuthorizationRoutes",
        OFFER_PAYMENT_ROUTES,
    ),
    ("createAccountSubmittedOfferRoutes", OFFER_ROUTES),
    ("createAccountListingRoutes", ROUTES),
    ("createAccountOfferMatchRoutes", OFFER_ROUTES),
    ("createSellerAttentionQueueRoutes", DESK_ROUTES),
    ("createUnlistedStockRoutes", UNLISTED_ROUTES),
    ("createPublicListingRoutes", ROUTES),
    ("createMarketplaceReportRoutes", REPORT_ROUTES),
    ("createListingGatePolicyRoutes", GATE_ROUTES),
    ("createListingEvidencePolicyRoutes", EVIDENCE_POLICY_ROUTES),
    ("createOfferPaymentConsentActivationRoutes", CONSENT_ROUTES),
    ("createAccountReviewRoutes", REVIEW_ROUTES),
    ("createPublicReputationRoutes", REVIEW_ROUTES),
    ("createAccountSellerMetricsRoutes", METRICS_ROUTES),
    ("createPublicSellerMetricsRoutes", METRICS_ROUTES),
];

/// The paths a function registers a `GET` for, with its parameters as a rule writes them.
fn reads(under: &str, code: &str) -> Vec<String> {
    let registered = code.split("app.get(").skip(1);
    registered
        .map(|rest| {
            let path = rest.split('"').nth(1).unwrap();
            let segments = path
                .split('/')
                .map(|segment| match segment.strip_prefix(':') {
                    Some(name) => format!("{{{name}}}"),
                    None => segment.to_owned(),
                });
            let path = segments.collect::<Vec<_>>().join("/");
            let under = under.trim_end_matches('/');
            format!("{BASE}{under}{}", path.trim_end_matches('/'))
        })
        .collect()
}

/// A read the TypeScript gains must be moved here, or be left to it on purpose.
#[test]
fn every_read_is_here_or_left_on_purpose() {
    let mount = format!("mountPath: \"{BASE}\"");
    let built = INDEX.split(&mount).skip(1).map(|mount| {
        let (_, router) = mount.split_once("router: ").unwrap();
        router.split_once('(').unwrap().0
    });
    let built: Vec<&str> = built.collect();
    assert_eq!(built, MOUNTS.map(|(name, _)| name));
    let mut offered = Vec::new();
    let mut mounted = Vec::new();
    for (name, source) in MOUNTS {
        let routes = part(source, &format!("export function {name}("), "\n}\n");
        // One that registers a route itself would be missed below.
        assert!(!routes.contains("app.get("), "{name}");
        let routes: String = routes.split_whitespace().collect();
        for route in routes.split("app.route(\"").skip(1) {
            let (under, rest) = route.split_once("\",").unwrap();
            let (function, _) = rest.split_once('(').unwrap();
            let mut parts = PARTS.iter();
            let (_, source) = parts
                .find(|(name, _)| *name == function)
                .unwrap_or_else(|| panic!("{function} is not known here"));
            let code = part(source, &format!("export function {function}("), "\n}\n");
            offered.extend(reads(under, &code));
            mounted.push(function.to_owned());
        }
    }
    assert_eq!(mounted, PARTS.map(|(name, _)| name));
    offered.sort_unstable();
    let rules = CONTEXT.mount.rules;
    for left in LEFT {
        assert!(!rules.iter().any(|rule| takes(rule.path, left)), "{left}");
    }
    let here = rules.iter().map(|rule| {
        assert_eq!(rule.method, Method::GET);
        rule.path
    });
    let mut here: Vec<&str> = here.chain(LEFT).collect();
    here.sort_unstable();
    assert_eq!(here, offered);
}

/// Whether a path is one a pattern stands for, whose parameters begin with a brace or a colon.
fn takes(pattern: &str, path: &str) -> bool {
    let (wanted, given) = (pattern.split('/'), path.split('/'));
    wanted.clone().count() == given.clone().count()
        && wanted
            .zip(given)
            .all(|(wanted, given)| wanted.starts_with(['{', ':']) || wanted == given)
}

/// Of the reads here only those of a product ask nobody who they are.
#[test]
fn a_read_asks_for_what_its_handler_asks_for() {
    for rule in CONTEXT.mount.rules {
        let path = rule.path.strip_prefix(BASE).unwrap();
        let path = path.strip_prefix("/account").unwrap_or(path);
        let path = path.replace('{', ":").replace('}', "");
        let handler = part(ROUTES, &format!("app.get(\"{path}\", "), "\n  });\n");
        let asks = handler.contains("requireListingAccess(c, \"listings.view\")");
        let wanted = match rule.access {
            Access::Open => false,
            access => {
                assert_eq!(access, Access::Permission("listings.view"), "{path}");
                true
            }
        };
        assert_eq!(asks, wanted, "{path}");
    }
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

/// What a read can wait for is what the workers run for the context, its reactions included. None of
/// it is applied inside a request, which this host could not do. Their order is the one
/// `sortProjectionGroups` gives them, by the first of the runners of each, and an answer names those
/// that are behind in it.
#[test]
fn the_projections_are_those_the_workers_run() {
    let graph = json(WORKERS);
    let mut runners: Vec<&Value> = list(&graph["runners"]).iter().collect();
    let order = |runner: &Value| runner["order"].as_i64().unwrap();
    let first = |name: &Value| {
        let runners = list(&graph["runners"]).iter();
        let own = runners.filter(|runner| runner["projectionName"] == *name);
        own.map(order).min()
    };
    runners.sort_by_key(|runner| {
        let name = |key: &str| runner[key].as_str().unwrap();
        (
            first(&runner["projectionName"]),
            name("projectionName"),
            order(runner),
            name("sourceContextName"),
        )
    });
    let run: Vec<[&str; 4]> = runners
        .into_iter()
        .map(|runner| {
            assert_eq!(runner["inlineApply"], false);
            let names = [
                "targetContextName",
                "projectionName",
                "sourceContextName",
                "checkpointKey",
            ];
            names.map(|name| runner[name].as_str().unwrap())
        })
        .collect();
    let followed: Vec<[&str; 4]> = CONTEXT
        .mount
        .projections
        .iter()
        .flat_map(|it| {
            it.subscriptions
                .iter()
                .map(|of| [it.context, it.name, of.source, of.checkpoint])
        })
        .collect();
    assert_eq!(followed, run);
}

/// A read waits for the projections that `context.json` names by a table for every pattern its path
/// fits, and for all of them where it fits none.
#[test]
fn a_read_waits_for_what_the_context_names() {
    let context = json(CONTEXT_JSON);
    let mounts = list(&context["apiMounts"]);
    assert_eq!(mounts.len(), MOUNTS.len());
    assert!(mounts.iter().all(|mount| mount["mountPath"] == BASE));
    let routes = mounts.iter();
    let routes = routes.filter_map(|mount| mount["readFreshnessRoutes"].as_array());
    let routes: Vec<&Value> = routes.flatten().collect();
    let owner = |table: &Value| {
        let mut groups = list(&context["projectionGroups"]).iter();
        let group = groups.find(|group| list(&group["ownedTables"]).contains(table));
        group.unwrap()["projectionName"].as_str().unwrap()
    };
    let mut named = 0;
    for rule in CONTEXT.mount.rules {
        let path = rule.path.strip_prefix(BASE).unwrap();
        let fits = |route: &&&Value| takes(route["routePath"].as_str().unwrap(), path);
        let mut owners = Vec::new();
        for one in routes
            .iter()
            .filter(fits)
            .flat_map(|route| list(&route["dependencies"]))
        {
            assert!(one["targetContextName"].is_null(), "{path}");
            let owner = owner(&one["readModelTable"]);
            if !owners.contains(&owner) {
                owners.push(owner);
            }
        }
        match rule.waits {
            Waits::On(on) => assert_eq!(on, owners, "{path}"),
            waits => {
                assert_eq!(waits, Waits::All, "{path}");
                assert!(owners.is_empty(), "{path}");
            }
        }
        named += usize::from(!owners.is_empty());
    }
    assert_eq!(named, 8);
}

#[test]
fn a_caller_reads_the_same_words() {
    let words = WORDS.split_whitespace().collect::<Vec<_>>().join(" ");
    let rule = &CONTEXT.mount.rules[0];
    for (key, told) in [
        (
            "features.listings.api.route.authentication.required",
            rule.refusals.signed_out.unwrap(),
        ),
        (
            "features.listings.api.route.forbidden",
            rule.refusals.forbidden.unwrap(),
        ),
        (
            "features.listings.api.route.listing.not.found",
            listing::NOT_FOUND,
        ),
        (
            "features.listings.api.route.error.queryInvalid",
            crate::UNREAD,
        ),
        ("listingRecovery.attemptInvalid", batches::REFUSED),
    ] {
        let line = format!("\"marketplace.{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    }
    let page = format!(
        "export const MARKETPLACE_ITEM_LISTINGS_DEFAULT_PAGE_SIZE = {};",
        public::PAGE
    );
    assert_eq!(QUERIES.matches(&page).count(), 1);
}
