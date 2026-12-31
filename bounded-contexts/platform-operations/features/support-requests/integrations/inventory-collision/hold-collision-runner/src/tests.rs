use super::policy::{Candidate, FLOWS, LAUNCH_REVIEW_HOURS, Outcome, POLICY_KEY, resolve};
use super::*;

const AT: &str = "2026-12-01T00:00:00.000Z";
const CONTRACT: &str = include_str!("../../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../../context.json");
const REACTION: &str = include_str!("../../inventory-collision-reaction.ts");
const RUNTIME: &str = include_str!("../../../../api/runtime.ts");
const DOMAIN: &str = include_str!("../../../../domain/domain.ts");
const COMMON: &str = include_str!("../../../../domain/common.ts");
const RESPONSIBILITY: &str = include_str!("../../../../domain/responsibility.ts");
const CATALOG: &str = include_str!("../../../../domain/flow-catalog.ts");
const DEADLINES: &str = include_str!("../../../../domain/support-deadline-policy.ts");
const RESOLVER: &str =
    include_str!("../../../../../../../../infrastructure/platform-policy/resolver.ts");
const DOCUMENTS: &str =
    include_str!("../../../../../../../../infrastructure/platform-policy/queries.ts");
const MONEY: &str = include_str!("../../../../../../../../contracts/primitives/money.ts");
const LINE_AMOUNTS: &str =
    include_str!("../../../../../../../../contracts/primitives/affected-line-item-amount.ts");
const TYPED_IDS: &str = include_str!("../../../../../../../../contracts/primitives/typed-ids.ts");

/// `deterministicSupportId` of `inventory.reservation.released:res_1`, from Node.
const DIGEST: &str = "fb3a723279c3b68661f9fd90ce";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "inventory.reservation-res_1".into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

/// `base` with members replaced; a member given as null is stored null.
fn with(mut base: Value, extra: Value) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        base[key] = value.clone();
    }
    base
}

fn without(mut base: Value, member: &str) -> Value {
    base.as_object_mut().unwrap().remove(member).unwrap();
    base
}

fn displaced(extra: Value) -> Value {
    with(
        json!({
            "orderId": " ord_1 ", "sellerAccountId": "acc_seller", "reservationRequestId": "res_1",
            "holdId": "hld_1", "releasedAt": AT, "releaseReason": "hold-collision",
        }),
        extra,
    )
}

fn order() -> Order {
    Order {
        id: "ord_1".into(),
        buyer: "acc_buyer".into(),
        seller: "acc_seller".into(),
        total: "20.50".into(),
        delivered: None,
        return_context: json!([]),
        lines: json!([
            { "lineId": "line_1", "amount": "12.50", "currencyCode": "USD" },
            { "lineId": "line_2", "amount": "8", "currencyCode": " usd " },
        ]),
    }
}

/// What the commands append over `history`, in the runner's order.
fn react(
    data: Value,
    order: &Order,
    history: &[(&str, Value)],
) -> Result<Vec<(&'static str, Value)>, Stop> {
    let row = fact(RELEASED, data);
    let release = release(&row)?.expect("a displaced order");
    release.sold_by(order)?;
    let collision = release.collision(order, LAUNCH_REVIEW_HOURS)?;
    let history: Vec<_> = history
        .iter()
        .map(|(kind, payload)| fact(kind, payload.clone()))
        .collect();
    let mut case = fold(&history)?;
    let mut appended = Vec::new();
    for command in COMMANDS {
        for decision in command(&collision, case.as_ref())? {
            case = evolve(case, decision.kind, &decision.payload)?;
            appended.push((decision.kind, decision.payload));
        }
    }
    Ok(appended)
}

fn first() -> Vec<(&'static str, Value)> {
    react(displaced(json!({})), &order(), &[]).unwrap()
}

fn after(history: &[(&str, Value)]) -> Result<Vec<(&'static str, Value)>, Stop> {
    react(displaced(json!({})), &order(), history)
}

#[test]
fn the_replay_matches_the_worker_graph_contract_and_the_context() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    let context: Value = serde_json::from_str(MANIFEST).unwrap();
    let named = |within: &Value, list: &str, key: &str| -> Value {
        let found: Vec<_> = within[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|entry| entry[key] == json!(REPLAY.projection))
            .collect();
        assert_eq!(found.len(), 1);
        found[0].clone()
    };
    assert!(REPLAY.valid());
    let s = named(&contract, "runners", "projectionName");
    assert_eq!(s["subscriptionName"], json!(REPLAY.subscription));
    assert_eq!(s["handlerKind"], json!("reaction"));
    assert_eq!(s["sourceContextName"], json!(REPLAY.source));
    assert_eq!(s["targetContextName"], json!(REPLAY.target));
    assert_eq!(s["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(s["checkpointKey"], json!(REPLAY.checkpoint));
    assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
    assert_eq!(
        s["checkpointBatchSize"],
        json!(REPLAY.checkpoint_stride.get())
    );
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
        "streamPrefixes",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(REPLAY.event_types));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:{}.{}", REPLAY.target, REPLAY.projection)
    );
    let g = named(&context, "projectionGroups", "projectionName");
    assert_eq!(g["handlerKind"], json!("reaction"));
    assert_eq!(g["resetStrategy"], json!("replay-only"));
    assert_eq!(g["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(g["sourceContextNames"], json!([REPLAY.source]));
    // A worker without Inventory runs without this group.
    assert_eq!(g["optionalSourceContextNames"], json!([REPLAY.source]));
    assert_eq!(g["requiredDuringBootstrap"], json!(false));
    assert!(g.get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let r = named(&context, "eventReactions", "reactionName");
    assert_eq!(r["sourceContextName"], json!(REPLAY.source));
    assert_eq!(r["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(r["eventTypes"], json!(REPLAY.event_types));
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (REACTION, "", "", 0x83dd_8b1a_1357_ef48),
        (
            RUNTIME,
            "function normalizeOrderId(",
            "export type SupportRequestServices",
            0xe2c8_4d21_6e72_9420,
        ),
        (
            RUNTIME,
            "  const { commandHandler: aggregateCommandHandler }",
            "  const references =",
            0x920f_e37d_0423_bc78,
        ),
        (
            RUNTIME,
            "  const commandHandler: SupportRequestServices[\"commandHandler\"]",
            "  async function resolvePlatformRemedyPolicy(",
            0x5fb5_bcc3_2c82_91f6,
        ),
        (
            RUNTIME,
            "async function getOrderSource(",
            "function assertParticipantRole(",
            0x96bf_2844_f3ec_71b4,
        ),
        (
            RUNTIME,
            "function selectAffectedLineItems(",
            "async function requireAccountSupportRequest(",
            0x2e66_1f03_b5fa_8fbf,
        ),
        (
            RUNTIME,
            "    openAutomatedSellerCannotFulfillRequest: async",
            "      return { supportRequestId, version: result.version };",
            0xd4cb_63aa_af41_aa45,
        ),
        (
            DOMAIN,
            "function addHours(",
            "function appendAutomaticRemedyEvents(",
            0xaa16_604d_b206_819b,
        ),
        (
            DOMAIN,
            "function statusForOpenedRequest(",
            "function addSellerConditionAttestationChecklist(",
            0x5ef0_db1f_2c03_8880,
        ),
        (
            DOMAIN,
            "function isRefundReleaseResolution(",
            "function normalizeResponse(",
            0x4470_2fc2_6c9f_43aa,
        ),
        (
            DOMAIN,
            "function resolutionsMatch(",
            "    case \"RecordSupportResponse\": {",
            0xb0b9_ee66_4e57_e578,
        ),
        (
            DOMAIN,
            "    case \"ResolveSupportRequest\": {",
            "    case \"ProposeSupportRemedy\": {",
            0x94dc_2e3c_40d8_a763,
        ),
        (
            DOMAIN,
            "export const evolveSupportRequest:",
            "",
            0xb2b0_26c4_5afa_c71e,
        ),
        (
            COMMON,
            "export function assert(",
            "export function assertSupportEvidenceReferences(",
            0xa0c7_9c3c_f5e2_d8aa,
        ),
        (
            DEADLINES,
            "export const MIN_SUPPORT_DEADLINE_HOURS",
            "function withCompiledOpenWindows(",
            0x1d26_40c7_5aeb_ae0b,
        ),
        (
            DEADLINES,
            "export function resolveSupportFlowDeadlineHours(",
            "",
            0xae61_7143_15ad_a8a3,
        ),
        (LINE_AMOUNTS, "", "", 0x8493_2e59_322d_6fc1),
        (
            TYPED_IDS,
            "export function parseTypedId<",
            "/**\n * Parses a canonical typed ULID",
            0x2227_ea39_b690_e4d7,
        ),
        (
            RESPONSIBILITY,
            "export function getSupportResponsibilityReasonDefinitions(",
            "export function acceptedOfferResponsibilityFact(",
            0x7550_c8dd_0d26_1df8,
        ),
        (
            RESPONSIBILITY,
            "export function normalizeSupportResolutionForReplay(",
            "",
            0x8650_52f7_bdcc_df5b,
        ),
        (
            CATALOG,
            "    flowType: \"seller-cannot-fulfill\",",
            "    defaultResolution:",
            0xea34_5f5e_8efe_c00c,
        ),
        (
            CATALOG,
            "export function createChecklist(",
            "export function includesEvidenceType(",
            0x1b47_f1c8_9356_ce56,
        ),
        (
            RESOLVER,
            "  async function resolvePolicy<Value>(",
            "export function createFreshPolicyWindowSource",
            0xcbbe_67ed_5a2a_93eb,
        ),
        (
            RESOLVER,
            "export function pickEffectiveCandidate<",
            "",
            0x1811_7bf3_7274_a71d,
        ),
        (
            DOCUMENTS,
            "function timestampToIso(",
            "export async function getPolicyDocument(",
            0xd44e_8a9c_b905_2b59,
        ),
        (
            MONEY,
            "export const MONEY_AMOUNT_MAX_CENTS",
            "function toIntegerBigInt(",
            0x23d1_9bf3_0f49_8811,
        ),
        (
            MONEY,
            "export function centsToMoneyAmount(",
            "export function centsToSignedMoneyAmount(",
            0x1ec0_14e9_042d_8e27,
        ),
        (
            MONEY,
            "export function sumMoneyAmounts(",
            "export function sumSignedMoneyAmounts(",
            0x19ec_c87c_5ebe_5dfc,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let text = text.replace('\r', "");
            let start = text.find(from).unwrap();
            let end = match *to {
                "" => text.len(),
                to => start + text[start..].find(to).unwrap(),
            };
            let hash = text[start..end]
                .bytes()
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from}|{to} {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

#[test]
fn the_flows_are_the_catalog() {
    let catalog = CATALOG
        .split_once("export const supportFlowCatalog = [")
        .unwrap()
        .1;
    let catalog = catalog.split_once("] as const satisfies").unwrap().0;
    let entries: Vec<_> = catalog.split("    flowType: \"").skip(1).collect();
    assert_eq!(entries.len(), FLOWS.len());
    for (entry, flow) in entries.iter().zip(&FLOWS) {
        assert_eq!(entry.split('"').next(), Some(flow.name));
        let set = |name: &str| {
            let rest = entry.split_once(&format!("\n    {name}: ")).unwrap().1;
            rest.split_once(',').unwrap().0
        };
        assert_eq!(
            flow.responds,
            set("sellerResponseHours") != "null",
            "{}",
            flow.name
        );
        let window = match set("postDeliveryOpenWindowDays") {
            "null" => None,
            "ITEM_PROBLEM_OPEN_WINDOW_DAYS" => Some(30),
            other => panic!("{other}"),
        };
        assert_eq!(flow.window, window, "{}", flow.name);
        if flow.name == policy::FLOW {
            assert_eq!(set("supportReviewHours"), LAUNCH_REVIEW_HOURS.to_string());
        }
    }
    assert!(CATALOG.contains("export const ITEM_PROBLEM_OPEN_WINDOW_DAYS = 30;"));
    assert!(DEADLINES.contains(&format!("policyKey: \"{POLICY_KEY}\"")));
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_reads_are_the_incumbent_queries() {
    let words = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    assert!(words(RUNTIME).contains(&format!("`{}`", words(postgres::ORDER_SOURCE))));
    // Only the value and the window of a document are read.
    let active = policy::ACTIVE_SQL
        .strip_prefix("SELECT value, effective_from, effective_until")
        .unwrap();
    assert!(words(DOCUMENTS).contains(&words(active)));
}

#[test]
fn a_displaced_order_opens_attests_and_resolves_its_case() {
    let request = format!("sup_{DIGEST}");
    let item = json!({
        "key": "seller-cannot-fulfill", "label": "Seller confirms the order cannot be fulfilled.",
        "ownerRole": "seller", "evidenceTypes": ["seller-attestation"], "required": true,
        "satisfiedAt": null,
    });
    assert_eq!(
        first(),
        [
            (
                OPENED,
                json!({
                    "supportRequestId": request, "orderId": "ord_1", "orderTotalAmount": "20.50",
                    "buyerAccountId": "acc_buyer", "sellerAccountId": "acc_seller",
                    "flowType": "seller-cannot-fulfill", "status": "ready-for-support",
                    "priority": "urgent", "openedByAccountId": "acc_seller",
                    "openedByRole": "seller", "openedAt": AT, "deliveredAt": null,
                    "postDeliveryOpenWindowDays": null, "sellerResponseDueAt": null,
                    "supportReviewDueAt": "2026-12-01T12:00:00.000Z",
                    "sellerConditionAttestationDueAt": null, "orderReturnContext": [],
                    "returnInvestigation": null, "checklist": [item],
                }),
            ),
            (
                LINES_RECORDED,
                json!({
                    "supportRequestId": request,
                    "affectedLineItems": [
                        { "lineId": "line_1", "amount": "12.50", "currencyCode": "usd" },
                        { "lineId": "line_2", "amount": "8.00", "currencyCode": "usd" },
                    ],
                }),
            ),
            (
                EVIDENCE_SUBMITTED,
                json!({
                    "supportRequestId": request,
                    "evidence": {
                        "evidenceId": format!("sev_{DIGEST}"),
                        "submittedByAccountId": "acc_seller", "submittedByRole": "seller",
                        "evidenceType": "seller-attestation",
                        "summary": "Authorized Honor Offline released inventory reservation res_1 (hold hld_1); the seller cannot fulfill this order.",
                        "occurredAt": AT, "submittedAt": AT, "attachments": [],
                    },
                    "status": "ready-for-support", "priority": "urgent",
                    "sellerConditionAttestationDueAt": null, "returnInvestigation": null,
                    "updatedChecklist": [with(item, json!({ "satisfiedAt": AT }))],
                }),
            ),
            (
                RESOLVED,
                json!({
                    "supportRequestId": request, "orderId": "ord_1",
                    "buyerAccountId": "acc_buyer", "sellerAccountId": "acc_seller",
                    "flowType": "seller-cannot-fulfill",
                    "resolution": {
                        "resolutionType": "cancel-order",
                        "summary": "Automatically cancelled because an authorized Honor Offline decision released the order reservation.",
                        "refundAmount": null, "resolvedByAccountId": null, "resolvedByRole": null,
                        "resolvedAt": AT, "responsibility": "seller",
                        "evidenceBasis": {
                            "type": "deterministic-policy", "reference": "inventory.honor-offline.v1",
                        },
                        "responsibilityReasonCode": "seller-cannot-fulfill.seller-unable-to-fulfill",
                    },
                    "autoCloseDueAt": "2026-12-08T00:00:00.000Z",
                }),
            ),
        ]
    );
}

#[test]
fn a_repeated_release_only_adds_what_its_case_lacks() {
    let all = first();
    assert_eq!(after(&all), Ok(vec![]));
    for held in [2, 3] {
        assert_eq!(after(&all[..held]), Ok(all[held..].to_vec()), "{held}");
    }
    // An opened case is not given its lines again.
    let resumed = after(&all[..1]).unwrap();
    let kinds: Vec<_> = resumed.iter().map(|(kind, _)| *kind).collect();
    assert_eq!(kinds, [EVIDENCE_SUBMITTED, RESOLVED]);
    // The order's page and the hours in force do not matter to a case that holds
    // them already. Who sold it to whom, and when it was released, do.
    let moved = Order {
        total: "none".into(),
        lines: json!({}),
        ..order()
    };
    assert_eq!(react(displaced(json!({})), &moved, &all), Ok(vec![]));
    let bought = Order {
        buyer: "acc_other".into(),
        ..order()
    };
    assert_eq!(
        react(displaced(json!({})), &bought, &all),
        Err(Stop::Poison)
    );
    let later = displaced(json!({ "releasedAt": "2026-12-01T00:00:00Z" }));
    assert_eq!(react(later, &order(), &all), Err(Stop::Poison));
    let held = displaced(json!({ "holdId": "hld_2" }));
    assert_eq!(react(held, &order(), &all), Err(Stop::Poison));
}

#[test]
fn a_case_that_moved_on_is_refused_or_kept() {
    let all = first();
    let event = |name: &str, payload: Value| {
        let kind: &'static str =
            Box::leak(format!("support.support-request.{name}").into_boxed_str());
        (kind, payload)
    };
    // The attestation of a case that is over is accepted only if it holds it.
    for over in ["closed", "cancelled"] {
        for held in [2, 3, 4] {
            let mut history = all[..held].to_vec();
            history.push(event(over, json!({ "supportRequestId": "sup_1" })));
            assert_eq!(after(&history), Err(Stop::Poison), "{over} after {held}");
        }
    }
    let escalated = |held: usize| {
        let mut history = all[..held].to_vec();
        history.push(event("escalated", json!({ "escalatedAt": AT })));
        history
    };
    assert_eq!(after(&escalated(2)), Err(Stop::Poison));
    assert_eq!(after(&escalated(4)), Err(Stop::Poison));
    // Another resolution, and one stored before responsibility was.
    let resolution = all[3].1["resolution"].clone();
    for other in [
        with(resolution.clone(), json!({ "resolvedByRole": "support" })),
        without(resolution, "responsibility"),
    ] {
        let mut history = all[..3].to_vec();
        history.push((RESOLVED, json!({ "resolution": other })));
        assert_eq!(after(&history), Err(Stop::Poison));
    }
    // The same one keeps its own amount, and its lines are not read again.
    let kept = with(
        all[3].1["resolution"].clone(),
        json!({ "refundAmount": "5.00" }),
    );
    let mut history = all[..3].to_vec();
    let unread = json!([{ "lineId": "line_1", "amount": "ten", "currencyCode": "usd" }]);
    history.push((LINES_RECORDED, json!({ "affectedLineItems": unread })));
    assert_eq!(after(&history), Err(Stop::Poison));
    history.push((RESOLVED, json!({ "resolution": kept })));
    assert_eq!(after(&history), Ok(vec![]));
    // What changes nothing here leaves the case as it was.
    let mut history = all.clone();
    history.extend(QUIET.map(|kind| (kind, json!({}))));
    history.push((CSAT_OUTCOME, json!({})));
    assert_eq!(after(&history), Ok(vec![]));
    // The evidence keeps the status a response left, unless the buyer owed it.
    for (status, due, kept) in [
        (json!("waiting-on-seller"), json!(AT), "waiting-on-seller"),
        (json!("waiting-on-buyer"), json!(AT), "waiting-on-seller"),
        (json!("waiting-on-buyer"), json!(null), "ready-for-support"),
        (json!(null), json!(null), "open"),
    ] {
        let opened = with(all[0].1.clone(), json!({ "sellerResponseDueAt": due }));
        let history = [
            (OPENED, opened),
            event("response-recorded", json!({ "status": status })),
        ];
        assert_eq!(after(&history).unwrap()[0].1["status"], json!(kept));
    }
    let owed = json!([{
        "ownerRole": "buyer", "evidenceTypes": [], "required": true, "satisfiedAt": null,
    }]);
    let history = [
        (OPENED, with(all[0].1.clone(), json!({ "checklist": owed }))),
        event("offer-declined", json!({ "status": "waiting-on-buyer" })),
        event("offer-accepted", json!({})),
    ];
    assert_eq!(
        after(&history).unwrap()[0].1["status"],
        json!("waiting-on-buyer")
    );
    let listing = |item: Value| {
        let opened = with(all[0].1.clone(), json!({ "checklist": [item] }));
        after(&[(OPENED, opened)])
    };
    for item in [json!(null), json!({ "satisfiedAt": null })] {
        assert_eq!(listing(item), Err(Stop::Shape));
    }
    // Any other item has no `satisfiedAt` that is null, and is kept.
    let kept = listing(json!("item")).unwrap();
    assert_eq!(kept[0].1["updatedChecklist"], json!(["item"]));
}

#[test]
fn only_a_hold_collision_is_read() {
    let skipped = |kind: &str, data: Value| release(&fact(kind, data)).map(|found| found.is_none());
    for reason in [
        json!("order-cancelled"),
        json!(null),
        json!(["hold-collision"]),
    ] {
        let data = json!({ "releaseReason": reason, "orderId": 5 });
        assert_eq!(skipped(RELEASED, data), Ok(true));
    }
    assert_eq!(skipped(RELEASED, json!({})), Ok(true));
    assert_eq!(
        skipped("inventory.reservation.confirmed", json!([])),
        Ok(true)
    );
    assert_eq!(skipped(RELEASED, json!([])), Err(Stop::Data));
    for id in [
        json!(null),
        json!(5),
        json!("  "),
        json!("sup_1"),
        json!("ORD_1"),
    ] {
        assert_eq!(
            skipped(RELEASED, displaced(json!({ "orderId": id }))),
            Err(Stop::Poison)
        );
    }
}

#[test]
fn a_release_that_cannot_be_acted_on_is_refused() {
    let refused = |extra: Value| react(displaced(extra), &order(), &[]).unwrap_err();
    for seller in [json!("acc_other"), json!(" acc_seller "), json!(null)] {
        assert_eq!(refused(json!({ "sellerAccountId": seller })), Stop::Poison);
    }
    for at in [json!(null), json!("")] {
        assert_eq!(refused(json!({ "releasedAt": at })), Stop::Poison);
    }
    for (name, value) in [
        ("releasedAt", json!(5)),
        ("releasedAt", json!("yesterday")),
        ("releasedAt", json!("9999-12-31T23:00:00Z")),
        ("reservationRequestId", json!(5)),
        ("holdId", json!(null)),
    ] {
        assert_eq!(
            refused(json!({ name: value })),
            Stop::Shape,
            "{name} {value}"
        );
    }
    let at = "2026-12-01T02:00:00+02:00";
    let offset = react(displaced(json!({ "releasedAt": at })), &order(), &[]).unwrap();
    assert_eq!(offset[0].1["openedAt"], json!(at));
    assert_eq!(
        offset[0].1["supportReviewDueAt"],
        json!("2026-12-01T12:00:00.000Z")
    );
}

#[test]
fn the_order_page_is_normalized_as_the_incumbent_does() {
    let opened = |order: Order| react(displaced(json!({})), &order, &[]);
    let delivered = Some("2026-11-01 10:00:00.5+00".to_owned());
    let shown = opened(Order {
        delivered: delivered.clone(),
        ..order()
    })
    .unwrap();
    assert_eq!(shown[0].1["deliveredAt"], json!(delivered));
    let infinite = Order {
        delivered: Some("infinity".into()),
        ..order()
    };
    assert_eq!(opened(infinite), Err(Stop::Poison));
    assert_eq!(
        opened(Order {
            total: "-1.00".into(),
            ..order()
        }),
        Err(Stop::Poison)
    );

    let bare = opened(Order {
        lines: json!([]),
        ..order()
    })
    .unwrap();
    let kinds: Vec<_> = bare.iter().map(|(kind, _)| *kind).collect();
    assert_eq!(kinds, [OPENED, EVIDENCE_SUBMITTED, RESOLVED]);
    let line = |id: &str, amount: &str, currency: &str| json!({ "lineId": id, "amount": amount, "currencyCode": currency });
    for lines in [
        json!([line("a", "1.00", "")]),
        json!([line(" ", "1.00", "usd")]),
        json!([line("a", "-1.00", "usd")]),
        json!([line("a", "1.00", "usd"), line(" a ", "2.00", "usd")]),
        // Opened and attested, then refused by the resolution.
        json!([line("a", "1.00", "usd"), line("b", "2.00", "eur")]),
        json!([line("a", "9999999999.99", "usd"), line("b", "0.01", "usd")]),
    ] {
        assert_eq!(
            opened(Order {
                lines: lines.clone(),
                ..order()
            }),
            Err(Stop::Poison),
            "{lines}"
        );
    }
}

#[test]
fn a_return_context_line_is_normalized_as_the_incumbent_does() {
    let base = json!({
        "lineId": " line_1 ", "listingId": "lst_1", "itemTitle": " Card ",
        "productSummary": "  ", "quantity": 2.9, "gradedCard": null,
    });
    let read = |line: Value| return_context(&json!([line])).map(|mut lines| lines.remove(0));
    assert_eq!(
        read(base.clone()).unwrap(),
        json!({
            "lineId": "line_1", "listingId": "lst_1", "itemTitle": "Card",
            "productSummary": null, "quantity": 2.0, "gradedCard": null,
        })
    );
    for (quantity, stored) in [
        (json!(0), json!(1.0)),
        (json!(-3), json!(1.0)),
        (json!(null), json!(1)),
        (json!(true), json!(1)),
        (json!({}), json!(null)),
    ] {
        let line = with(base.clone(), json!({ "quantity": quantity }));
        assert_eq!(read(line).unwrap()["quantity"], stored, "{quantity}");
    }
    assert_eq!(
        read(without(base.clone(), "quantity")).unwrap()["quantity"],
        json!(null)
    );
    assert_eq!(
        read(with(base.clone(), json!({ "quantity": "2" }))),
        Err(Stop::Shape)
    );
    let card = json!({ "gradingCompany": " PSA ", "grade": "10", "certificationNumber": " 12 " });
    let graded = read(with(base.clone(), json!({ "gradedCard": card }))).unwrap();
    assert_eq!(
        graded["gradedCard"],
        json!({ "gradingCompany": "PSA", "grade": "10", "certificationNumber": "12" })
    );
    for (name, value) in [
        ("gradedCard", json!({ "gradingCompany": "PSA" })),
        ("gradedCard", json!("PSA 10")),
        ("lineId", json!(5)),
        ("itemTitle", json!(" ")),
        ("productSummary", json!(5)),
    ] {
        let line = with(base.clone(), json!({ name: value }));
        assert_eq!(read(line), Err(Stop::Poison), "{name} {value}");
    }
    assert_eq!(return_context(&json!(null)), Ok(vec![]));
    assert_eq!(return_context(&json!({})), Err(Stop::Poison));
}

#[test]
fn a_stream_folds_as_the_incumbent_does() {
    let all = first();
    let read =
        |kind: &str, payload: Value| fold(&[fact(OPENED, all[0].1.clone()), fact(kind, payload)]);
    assert_eq!(fold(&[]), Ok(None));
    // Nothing before the opening opens the case or outlives it.
    assert_eq!(
        fold(&[fact(EVIDENCE_SUBMITTED, all[2].1.clone())]),
        Ok(None)
    );
    let restarted = [2, 0].map(|at| fact(all[at].0, all[at].1.clone()));
    assert_eq!(fold(&restarted), fold(&restarted[1..]));
    assert_eq!(
        read("support.support-request.reopened", json!({})),
        Err(Stop::Poison)
    );
    assert_eq!(read(QUIET[0], json!([])), Err(Stop::Poison));
    assert_eq!(read(RESOLVED, json!({})), Err(Stop::Shape));
    assert_eq!(
        read(EVIDENCE_SUBMITTED, json!({ "evidence": null })),
        Err(Stop::Shape)
    );
    assert_eq!(fold(&[fact(OPENED, json!({}))]), Err(Stop::Shape));
}

/// The launch document with `extra` replacing members of one flow.
fn document(flow: &str, extra: Value) -> Value {
    let mut value: Value = FLOWS
        .iter()
        .map(|flow| {
            let response = if flow.responds {
                json!(48)
            } else {
                json!(null)
            };
            let hours = json!({ "sellerResponseHours": response, "supportReviewHours": 24 });
            (flow.name.to_owned(), hours)
        })
        .collect();
    value[flow] = with(value[flow].clone(), extra);
    value
}

fn in_force(value: Value) -> Outcome {
    let candidate = Candidate {
        value,
        from_ms: Some(0),
        until_ms: Some(None),
    };
    resolve(&[candidate], 5)
}

#[test]
fn the_policy_in_force_sets_the_review_hours() {
    assert_eq!(resolve(&[], 5), Outcome::Hours(12));
    let hours = |hours: Value| {
        in_force(document(
            policy::FLOW,
            json!({ "supportReviewHours": hours }),
        ))
    };
    for (value, read) in [(json!(4), 4), (json!(336), 336), (json!(24.0), 24)] {
        assert_eq!(hours(value), Outcome::Hours(read));
    }
    for refused in [
        json!(3),
        json!(337),
        json!(4.5),
        json!(null),
        json!(true),
        json!({}),
    ] {
        assert_eq!(hours(refused.clone()), Outcome::Throw, "{refused}");
    }
    for unread in [json!("24"), json!([24])] {
        assert_eq!(hours(unread.clone()), Outcome::Unknown, "{unread}");
    }
}

#[test]
fn a_policy_with_any_refused_flow_is_refused_whole() {
    for refused in [json!(null), json!([]), json!("x"), json!({})] {
        assert_eq!(in_force(refused.clone()), Outcome::Throw, "{refused}");
    }
    for flow in &FLOWS {
        let launch = document(flow.name, json!({}));
        assert_eq!(in_force(without(launch, flow.name)), Outcome::Throw);
        let read = |extra: Value| in_force(document(flow.name, extra));
        let answers = |given: bool| {
            if given {
                Outcome::Hours(24)
            } else {
                Outcome::Throw
            }
        };
        assert_eq!(
            read(json!({ "sellerResponseHours": 48 })),
            answers(flow.responds)
        );
        assert_eq!(
            read(json!({ "sellerResponseHours": null })),
            answers(!flow.responds)
        );
        // The window the value once held is the catalog's or refused.
        for days in [json!(null), json!(30), json!(31), json!("30")] {
            let kept = days == flow.window.map_or(json!(null), |days| json!(days));
            assert_eq!(
                read(json!({ "postDeliveryOpenWindowDays": days })),
                answers(kept)
            );
        }
    }
}

#[test]
fn the_latest_document_whose_window_covers_now_is_in_force() {
    let candidate = |hours: i64, from, until| Candidate {
        value: document(policy::FLOW, json!({ "supportReviewHours": hours })),
        from_ms: from,
        until_ms: until,
    };
    let to_come = || candidate(10, Some(6), Some(None));
    let ended = || candidate(11, Some(3), Some(Some(5)));
    let current = || candidate(13, Some(5), Some(Some(6)));
    let older = || candidate(14, Some(1), Some(None));
    assert_eq!(
        resolve(&[to_come(), ended(), current(), older()], 5),
        Outcome::Hours(13)
    );
    assert_eq!(
        resolve(&[to_come(), ended()], 5),
        Outcome::Hours(LAUNCH_REVIEW_HOURS)
    );
    for unread in [
        candidate(10, None, Some(None)),
        candidate(10, Some(0), None),
    ] {
        assert_eq!(resolve(&[unread, current()], 5), Outcome::Unknown);
    }
}
