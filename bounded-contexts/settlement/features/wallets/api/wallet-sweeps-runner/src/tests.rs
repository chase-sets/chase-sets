use super::linkage::{LAUNCH, Linkage, Rules, rules};
use super::*;
use serde_json::json;

const QUERIES_TS: &str = include_str!("../../../read-model/queries.ts");
const RUNTIME_TS: &str = include_str!("../../runtime.ts");
const LINKAGE_TS: &str = include_str!("../../../domain/account-linkage.ts");
const LINKAGE_POLICY_TS: &str = include_str!("../../../domain/account-linkage-policy.ts");
const LINKAGE_FACTS_TS: &str =
    include_str!("../../../../../../../contracts/event-core/account-linkage-facts.ts");
const LINKAGE_RUNTIME_TS: &str = include_str!("../../account-linkage-runtime.ts");
#[cfg(feature = "native-postgres")]
const LINKAGE_QUERIES_TS: &str =
    include_str!("../../../integrations/account-risk-source/account-linkage-queries.ts");
const JOBS_TS: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
const POLICY_TS: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/queries.ts");
const RESOLVER_TS: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/resolver.ts");
const SUBSCRIPTIONS_TS: &str =
    include_str!("../../../../../../../infrastructure/bounded-context-runtime/subscriptions.ts");
const SUBSCRIPTION_STORE_TS: &str = include_str!(
    "../../../../../../../infrastructure/bounded-context-runtime/subscription-store.ts"
);

const WRITTEN: &str = "2030-01-01T00:00:00.000Z";
const NOW: &str = "2030-01-15T00:01:00.000Z";

/// A wallet's stream: opened, then these events.
fn history(events: &[(&str, Value)]) -> Vec<Fact> {
    let opened = json!({ "accountId": "acc_1", "currencyCode": "usd", "openedAt": WRITTEN });
    let all = [("opened", opened)]
        .into_iter()
        .chain(events.iter().cloned());
    let fact = |(index, (kind, payload)): (usize, (&str, Value))| Fact {
        id: format!("evt_{index}"),
        stream: "settlement.wallet-acc_1".into(),
        version: index as i64 + 1,
        position: index as i64 + 1,
        kind: format!("settlement.wallet.{kind}"),
        payload,
        recorded_at: WRITTEN.into(),
        occurred_at: WRITTEN.into(),
        trace_id: None,
    };
    all.enumerate().map(fact).collect()
}

fn entry(direction: &str, amount: &str, funds: &str) -> (&'static str, Value) {
    let data = json!({
        "accountId": "acc_1", "ledgerEntryId": format!("led_{funds}"), "kind": "sale",
        "direction": direction, "amount": amount, "currencyCode": "usd", "fundsStatus": funds,
        "orderId": "ord_1", "paymentId": "pay_1", "payoutId": null, "description": null,
        "postedAt": WRITTEN,
    });
    ("ledger-entry-posted", data)
}

fn placed() -> (&'static str, Value) {
    let data = json!({
        "accountId": "acc_1", "holdId": "hold_1", "paymentId": "pay_1", "amount": "12.50",
        "currencyCode": "usd", "placedAt": WRITTEN, "expiresAt": WRITTEN,
    });
    ("spend-hold-placed", data)
}

#[test]
fn an_expired_hold_is_released_once() {
    let now = json!(NOW);
    let events = expire(&history(&[placed()]), "hold_1", &now).unwrap();
    let expected = json!({
        "accountId": "acc_1", "holdId": "hold_1", "paymentId": "pay_1", "amount": "12.50",
        "reason": "expired", "releasedAt": NOW,
    });
    assert_eq!(
        events,
        [("settlement.wallet.spend-hold-released", expected.clone())]
    );
    let released = ("spend-hold-released", expected);
    let quiet = history(&[placed(), released]);
    assert_eq!(expire(&quiet, "hold_1", &now), Ok(vec![]));
    assert_eq!(expire(&history(&[]), "hold_1", &now), Ok(vec![]));
    // A row whose wallet has no stream.
    assert_eq!(expire(&[], "hold_1", &now), Err(Stop::Poison));
}

#[test]
fn a_matured_credit_becomes_available_once() {
    let now = json!(NOW);
    let pending = entry("credit", "40.00", "pending");
    let events = mature(
        &history(std::slice::from_ref(&pending)),
        "led_pending",
        &now,
    )
    .unwrap();
    let cleared = json!({
        "accountId": "acc_1", "ledgerEntryId": "led_pending", "amount": "40.00",
        "availableAt": NOW,
    });
    let recorded = "settlement.wallet.ledger-entry-available-recorded";
    assert_eq!(events, [(recorded, cleared.clone())]);
    let again = history(&[
        pending.clone(),
        ("ledger-entry-available-recorded", cleared),
    ]);
    assert_eq!(mature(&again, "led_pending", &now), Ok(vec![]));
    // It lifts an overdrawn wallet out of its negative balance.
    let owed = json!({ "accountId": "acc_1", "balanceAmount": "-15.00", "enteredAt": WRITTEN });
    let overdrawn = history(&[
        pending,
        entry("debit", "15.00", "available"),
        ("negative-balance-entered", owed),
    ]);
    let events = mature(&overdrawn, "led_pending", &now).unwrap();
    let recovered = json!({ "accountId": "acc_1", "balanceAmount": "25.00", "recoveredAt": NOW });
    assert_eq!(events.len(), 2);
    assert_eq!(
        events[1],
        ("settlement.wallet.negative-balance-recovered", recovered)
    );
}

#[test]
fn a_credit_the_incumbent_refuses_is_refused() {
    let now = json!(NOW);
    let debit = history(&[entry("debit", "1.00", "pending")]);
    assert_eq!(mature(&debit, "led_pending", &now), Err(Stop::Poison));
    assert_eq!(
        mature(&history(&[]), "led_pending", &now),
        Err(Stop::Poison)
    );
    assert_eq!(mature(&[], "led_pending", &now), Err(Stop::Poison));
}

#[test]
fn the_document_in_force_or_the_launch_policy_decides() {
    assert_eq!(clearance(None), Ok(ClearancePolicy::launch()));
    let document = json!({
        "baseClearanceDays": 1, "extendedClearanceDays": 10, "highValueThresholdAmount": "99.5",
    });
    let policy = clearance(Some(document)).unwrap();
    assert_eq!(policy.base_clearance_days, 1);
    assert_eq!(policy.extended_clearance_days, 10);
    assert_eq!(policy.high_value_threshold_amount, "99.50");
    // One that does not decode ends the sweep. It never falls back.
    assert_eq!(clearance(Some(json!({}))), Err(Stop::Poison));
    assert_eq!(clearance(Some(Value::Null)), Err(Stop::Poison));
}

/// A cluster's linkage stream of these events.
fn linkage(events: &[(&str, Value)]) -> Result<Linkage, Stop> {
    let mut facts = history(&vec![("", Value::Null); events.len()]);
    facts.truncate(events.len());
    for (fact, (kind, payload)) in facts.iter_mut().zip(events) {
        fact.kind = format!("settlement.account-linkage.{kind}");
        fact.payload = payload.clone();
    }
    Linkage::fold(&facts)
}

fn flagged(accounts: Value) -> Value {
    json!({ "clusterHash": "h", "signalKind": "shared-address", "accountIds": accounts })
}

fn ids(accounts: &[&str]) -> Vec<String> {
    accounts.iter().map(|id| id.to_string()).collect()
}

#[test]
fn a_cluster_is_flagged_for_each_new_set_of_accounts_and_cleared_once() {
    let flag =
        |state: &Linkage, accounts: &[&str]| state.flag("h", "shared-address", &ids(accounts));
    let kind = |name: &str| format!("settlement.account-linkage.{name}");
    let new = linkage(&[]).unwrap();
    // Trimmed, each once, in the order of their UTF-16 code units.
    let events = flag(&new, &["\u{ff61}", " acc_2", "\u{1f600}", "acc_2", "acc_1"]).unwrap();
    let sorted = flagged(json!(["acc_1", "acc_2", "\u{1f600}", "\u{ff61}"]));
    assert_eq!(events.len(), 1);
    assert_eq!(
        (events[0].0.to_owned(), &events[0].1),
        (kind("flagged"), &sorted)
    );
    assert_eq!(new.clear("h"), Ok(vec![]));

    let pair = flagged(json!(["acc_1", "acc_2"]));
    let up = linkage(&[("flagged", pair.clone())]).unwrap();
    assert_eq!(flag(&up, &["acc_2", "acc_1"]), Ok(vec![]));
    assert_eq!(flag(&up, &["acc_1", "acc_3"]).unwrap().len(), 1);
    let events = up.clear("h").unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(
        (events[0].0.to_owned(), &events[0].1),
        (kind("cleared"), &pair)
    );

    let down = linkage(&[("flagged", pair.clone()), ("cleared", pair)]).unwrap();
    assert_eq!(down.clear("h"), Ok(vec![]));
    assert_eq!(flag(&down, &["acc_1", "acc_2"]).unwrap().len(), 1);
}

#[test]
fn a_linkage_the_incumbent_refuses_is_refused() {
    let pair = ids(&["acc_1", "acc_2"]);
    let new = linkage(&[]).unwrap();
    for accounts in [
        &["acc_1"][..],
        &["acc_1", " acc_1"],
        &["acc_1", "acc_2", " "],
    ] {
        assert_eq!(
            new.flag("h", "shared-address", &ids(accounts)),
            Err(Stop::Poison)
        );
    }
    let up = linkage(&[("flagged", flagged(json!(["acc_1", "acc_2"])))]).unwrap();
    assert_eq!(up.flag("h", "shared-instrument", &pair), Err(Stop::Poison));
    assert_eq!(up.flag("other", "shared-address", &pair), Err(Stop::Poison));
    assert_eq!(up.clear("other"), Err(Stop::Poison));
    for (kind, payload) in [
        ("flagged", flagged(json!("acc_1"))),
        ("flagged", flagged(json!(["acc_1", 2]))),
        (
            "flagged",
            json!({ "clusterHash": "h", "signalKind": "other", "accountIds": [] }),
        ),
        ("cleared", json!({})),
        ("renamed", flagged(json!(["acc_1", "acc_2"]))),
    ] {
        assert!(linkage(&[(kind, payload)]).is_err(), "{kind}");
    }
}

#[test]
fn a_linkage_policy_that_does_not_decode_is_the_launch_policy() {
    let document = |minimum: Value| {
        json!({
            "minimumClusterSize": minimum,
            "sharedInstrumentEnabled": false, "sharedAddressEnabled": true,
        })
    };
    assert_eq!(rules(None), LAUNCH);
    for (minimum, expected) in [
        (json!(3), 3),
        (json!("1e3"), 1000),
        (json!("0x3e8"), 1000),
        (json!([" 5 "]), 5),
        (json!(2.0), 2),
    ] {
        let expected = Rules {
            minimum: expected,
            instrument: false,
            address: true,
        };
        assert_eq!(rules(Some(&document(minimum))), expected);
    }
    for minimum in [
        json!(1),
        json!(1001),
        json!(2.5),
        json!("NaN"),
        json!("infinity"),
        json!({}),
        json!([2, 3]),
        Value::Null,
    ] {
        assert_eq!(rules(Some(&document(minimum))), LAUNCH);
    }
    let mut unset = document(json!(3));
    unset["sharedAddressEnabled"] = json!("true");
    assert_eq!(rules(Some(&unset)), LAUNCH);
    assert_eq!(rules(Some(&json!({}))), LAUNCH);
    assert_eq!(rules(Some(&json!([3]))), LAUNCH);
}

#[cfg(feature = "native-postgres")]
#[test]
fn only_the_last_cluster_of_a_page_moves_the_cursor() {
    use postgres::linkage::{After, after};
    assert_eq!(after(0, 500), After::Keep);
    assert_eq!(after(498, 500), After::Keep);
    assert_eq!(after(499, 500), After::Save);
    assert_eq!(after(0, 2), After::Keep);
    assert_eq!(after(1, 2), After::Reset);
    assert_eq!(after(498, 499), After::Reset);
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_linkage_statements_are_the_incumbent_text() {
    use postgres::linkage::{BRANCHES, CREATE, CURSOR, MARK, RESET, SAVE, listing};
    let source = LINKAGE_QUERIES_TS.replace('\r', "");
    let has = |sql: &str| {
        let sql = sql
            .replace("$1::text::bigint", "$1")
            .replace("$1::text::integer", "$1::integer")
            .replace("$4::text::timestamptz", "$4");
        assert_eq!(source.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    };
    for sql in [CURSOR, SAVE, RESET, MARK] {
        has(sql);
    }
    // The server makes the hash the incumbent binds as $3.
    let (columns, rest) = CREATE.split_once("encode(").unwrap();
    let (_, rest) = rest.split_once("'hex')").unwrap();
    has(&format!("{columns}$3{rest}").replace("$3::text::timestamptz", "$4"));
    for branch in BRANCHES {
        has(branch);
    }
    let [instrument, address, neither] = BRANCHES;
    for (rules, eligible) in [
        (LAUNCH, format!("{instrument}\nUNION ALL\n{address}")),
        (
            Rules {
                address: false,
                ..LAUNCH
            },
            instrument.into(),
        ),
        (
            Rules {
                instrument: false,
                ..LAUNCH
            },
            address.into(),
        ),
        (
            Rules {
                instrument: false,
                address: false,
                ..LAUNCH
            },
            neither.into(),
        ),
    ] {
        has(&listing(rules).replace(&eligible, "${eligibleSql}"));
    }
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_statements_are_the_incumbent_text() {
    let source = QUERIES_TS.replace('\r', "");
    for sql in [postgres::EXPIRED, postgres::MATURED] {
        let sql = sql
            .replace("$1::text::timestamptz", "$1::timestamptz")
            .replace("$3::text::timestamptz", "$3::timestamptz")
            .replace("$4::text::numeric", "$4::numeric");
        assert_eq!(source.matches(&format!("`{sql}`,\n")).count(), 1, "{sql}");
    }
    let extension = "\nconst WAITING_PAYMENT_HOLD_EXTENSION_MS = 14 * 24 * 60 * 60 * 1000;\n";
    assert_eq!(source.matches(extension).count(), 1);
    assert_eq!(postgres::WAITING_PAYMENT_MS, 14 * 24 * 60 * 60 * 1000);
}

#[cfg(feature = "native-postgres")]
#[test]
fn a_release_that_waits_names_its_reasons_from_the_third_pass_in_a_row() {
    use chase_sets_projection_runner::postgres::sweeps::Failed;
    use postgres::holds::named;
    use std::sync::atomic::AtomicU32;
    let held = AtomicU32::new(0);
    let reasons = [Failed {
        item: "support-holds.payments".into(),
        code: Some("blocked-streams".into()),
    }];
    for _ in 0..2 {
        assert_eq!(named(&held, &reasons), []);
        assert_eq!(named(&held, &reasons), []);
        assert_eq!(named(&held, &reasons), reasons);
        assert_eq!(named(&held, &reasons), reasons);
        // One that may release starts the count again.
        assert_eq!(named(&held, &[]), []);
    }
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_release_waits_for_every_source_of_the_projection() {
    use postgres::holds::{FURTHER, SOURCES};
    for source in &SOURCES {
        assert!(source.valid());
        assert_eq!(
            (source.target, source.projection, source.revision),
            ("settlement", "settlement-support-hold-projection", 1)
        );
    }
    let named = SOURCES.map(|source| source.source);
    assert_eq!(named, ["payments", "settlement", "platform-operations"]);
    assert_eq!(FURTHER, ["payments", "platform-operations"]);
}

/// The incumbent's text this port was written from. A change there changes what
/// the jobs write, so port it before moving its pin. The fulfillment source
/// runner pins the wallet's own commands.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            QUERIES_TS,
            "export async function listExpiredActiveSpendHolds(",
            "\n}\n",
            0x935a_62a7_036b_9880,
        ),
        (
            QUERIES_TS,
            "export async function listPendingCreditEntriesMaturedBy(",
            "\n}\n",
            0x8f23_5742_1b99_d994,
        ),
        (
            RUNTIME_TS,
            "  async function resolveClearancePolicy(",
            "\n  }\n",
            0x24eb_9371_dcdb_472e,
        ),
        (
            RUNTIME_TS,
            "  async function releaseSpendHoldImpl(",
            "\n  }\n",
            0x8ce6_c7d4_9fba_8192,
        ),
        (
            RUNTIME_TS,
            "    async sweepExpiredSpendHolds(",
            "\n    },\n",
            0xc78c_da43_1bae_990d,
        ),
        (
            RUNTIME_TS,
            "    async releaseMaturePendingSaleCredits(",
            "\n    },\n",
            0x47bc_5e48_caf9_30eb,
        ),
        (
            LINKAGE_TS,
            "export const initialAccountLinkageState",
            "\n};\n",
            0x00ac_7f7b_79ab_6244,
        ),
        (
            LINKAGE_TS,
            "export const decideAccountLinkage",
            "\n};\n",
            0xbe0d_9a7b_e9b4_0b57,
        ),
        (
            LINKAGE_TS,
            "export const evolveAccountLinkage",
            "\n};\n",
            0x844d_4866_0097_bb3e,
        ),
        (
            LINKAGE_TS,
            "function assertSameCluster(",
            "\n}\n",
            0x138a_83f4_9917_786e,
        ),
        (
            LINKAGE_TS,
            "function sameAccountSet(",
            "\n}\n",
            0x069d_47a1_c5c4_fd94,
        ),
        (
            LINKAGE_TS,
            "export function accountLinkageStreamId(",
            "\n}\n",
            0x6f6b_8030_7b42_b130,
        ),
        (
            LINKAGE_POLICY_TS,
            "export const ACCOUNT_LINKAGE_FLAG_LAUNCH_POLICY_VALUE",
            "\n};\n",
            0xa2e2_a8b0_8ccf_d4a4,
        ),
        (
            LINKAGE_POLICY_TS,
            "const MIN_CLUSTER_SIZE",
            "\n});\n",
            0xf495_359a_9717_837e,
        ),
        (
            LINKAGE_FACTS_TS,
            "export const accountLinkageFactTypes",
            "\n} as const;\n",
            0xc1ea_0e6f_cea8_66ef,
        ),
        (
            LINKAGE_FACTS_TS,
            "export function normalizeAccountLinkageClusterHash(",
            "\nexport function normalizeAccountLinkageClearedPayload(",
            0x9cbc_35af_b21d_ef78,
        ),
        (
            LINKAGE_RUNTIME_TS,
            "const ACCOUNT_LINKAGE_SYSTEM_CONTEXT",
            "\nconst MAX_CONCURRENCY_RETRIES",
            0x1c86_a197_631a_998d,
        ),
        (
            LINKAGE_RUNTIME_TS,
            "  async function resolvePolicy(",
            "\n  }\n",
            0x7c64_e196_6db0_1411,
        ),
        (
            LINKAGE_RUNTIME_TS,
            "    runAccountLinkageCloser: async",
            "\n    },\n",
            0xf5d7_7268_ebdf_d67e,
        ),
        (
            JOBS_TS,
            "        \"settlement.account-linkage-closer\",",
            "\n      ),\n",
            0x33e5_8751_dc22_400d,
        ),
        (
            JOBS_TS,
            "const SYSTEM_CONTEXT",
            "\n};\n",
            0xa2a2_28da_8eb2_225b,
        ),
        (
            JOBS_TS,
            "        \"settlement.seller-funds-release\",",
            "\n      ),\n",
            0x33f9_42aa_b080_c722,
        ),
        (
            JOBS_TS,
            "const SUPPORT_HOLD_PROJECTION",
            "\ntype CreateSettlementSellerFundsReleaseRunnersConfig",
            0xef55_9929_0b8b_a5aa,
        ),
        (
            SUBSCRIPTIONS_TS,
            "    readBacklog: async () => {",
            "\n    },\n",
            0xff22_adb5_4918_522c,
        ),
        (
            SUBSCRIPTION_STORE_TS,
            "function parseSubscriptionCheckpointRecoveryState(",
            "\n}\n",
            0x752c_24ae_e600_a5ec,
        ),
        (
            SUBSCRIPTION_STORE_TS,
            "export async function loadProjectionErrorSummary(",
            "\n}\n",
            0x76be_cd01_83c3_5c96,
        ),
        (
            SUBSCRIPTION_STORE_TS,
            "export async function estimateApplicableLag(",
            "\n}\n",
            0x7b6c_8d3a_c302_172b,
        ),
        (
            JOBS_TS,
            "        \"settlement.spend-hold-sweep\",",
            "\n      ),\n",
            0x4d69_8721_b9ea_6ce5,
        ),
        (
            POLICY_TS,
            "export async function listActivePolicyDocuments(",
            "\n}\n",
            0xb3fb_1f97_1f82_6e34,
        ),
        (
            POLICY_TS,
            "function timestampToIso(",
            "\n}\n",
            0xfb08_6691_7f05_b37d,
        ),
        (
            RESOLVER_TS,
            "export function pickEffectiveCandidate<",
            "\n}\n",
            0xd1a5_7d83_b724_5c94,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let text = text.replace('\r', "");
            let start = text.find(from).unwrap();
            let end = start + text[start..].find(to).unwrap();
            let hash = text[start..end]
                .bytes()
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from}|{hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}
