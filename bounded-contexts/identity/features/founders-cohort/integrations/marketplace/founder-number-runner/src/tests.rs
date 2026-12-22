use super::*;

const ACC: &str = "acc_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const AT: &str = "2026-12-02T10:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "any".into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: "2026-12-02T10:00:01.000Z".into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn listed() -> Fact {
    fact(LISTED, json!({ "listingId": "lst_1", "accountId": ACC }))
}

fn event(kind: &str, payload: Value) -> Fact {
    fact(&format!("identity.account.{kind}"), payload)
}

fn created(id: Value) -> Fact {
    event("created", json!({ "accountId": id, "name": "Seller" }))
}

fn opened() -> Fact {
    event("founders-window-opened", json!({}))
}

fn claim(account: &str, number: Value) -> Fact {
    fact(
        CLAIMED,
        json!({ "accountId": account, "founderNumber": number }),
    )
}

/// What a fact decides for a founder whose window opened, with these later
/// account events and this cohort.
fn over(row: &Fact, later: Vec<Fact>, cohort: &[Fact]) -> Result<Option<Decision>, Stop> {
    let history: Vec<Fact> = [created(json!(ACC)), opened()]
        .into_iter()
        .chain(later)
        .collect();
    let command = command(row)?.unwrap();
    let account = command.founder(&history)?.unwrap();
    command.decide(&account, cohort)
}

fn badge(number: Value) -> Option<Value> {
    Some(json!({ "badgeKey": "founding-account", "founderNumber": number }))
}

#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    assert!(REPLAY.valid());
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(found.len(), 1);
    let s = found[0];
    assert_eq!(s["subscriptionName"], json!(SUBSCRIPTION));
    assert_eq!(s["handlerKind"], json!("reaction"));
    assert_eq!(s["sourceContextName"], json!(REPLAY.source));
    assert_eq!(s["targetContextName"], json!(REPLAY.target));
    assert_eq!(s["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(s["checkpointKey"], json!(CHECKPOINT));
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
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(
        CHECKPOINT,
        format!("{PROJECTION}:{}:v{}", REPLAY.source, REPLAY.version)
    );
    assert_eq!(
        LEASE,
        format!("projection-group:{}.{PROJECTION}", REPLAY.target)
    );
}

/// Identity declares a replay-only reaction group that owns no table.
#[test]
fn the_context_declares_the_reaction_and_its_reset() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let named = |list: &str, key: &str| -> Vec<Value> {
        context[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g[key] == json!(PROJECTION))
            .cloned()
            .collect()
    };
    let groups = named("projectionGroups", "projectionName");
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["handlerKind"], json!("reaction"));
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let reactions = named("eventReactions", "reactionName");
    assert_eq!(reactions.len(), 1);
    assert_eq!(reactions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(reactions[0]["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(reactions[0]["eventTypes"], json!(EVENT_TYPES));
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let reaction = include_str!("../../founder-claim-reaction.ts");
    let runtime = include_str!("../../../../api/runtime.ts");
    let cohort = include_str!("../../../../domain/domain.ts");
    let accounts = include_str!("../../../../../accounts/api/runtime.ts");
    let account = include_str!("../../../../../accounts/domain/domain.ts");
    let fences = include_str!("../../../../../account-management/api/fences.ts");
    let epochs = include_str!("../../../../../accounts/api/owner-epochs.ts");
    let pins = [
        (
            reaction,
            "function eventContext(",
            "",
            0xd348_af00_ea78_be9e,
        ),
        (
            runtime,
            "const FOUNDERS_COHORT_STREAM_ID",
            "const MAX_CONCURRENCY_RETRIES",
            0x392e_a3de_e8fd_94c3,
        ),
        (
            runtime,
            "  async function claimFounderNumber(",
            "",
            0x1c4c_63ee_c7af_4ea6,
        ),
        (
            cohort,
            "export const FOUNDERS_COHORT_CAP",
            "export type QualifyingActType",
            0x8198_ac93_9a6b_9c94,
        ),
        (
            cohort,
            "export const decideFoundersCohort",
            "",
            0x3059_6370_7598_2860,
        ),
        (
            accounts,
            "    getAccountState: async",
            "    projectors: [",
            0xa7fa_ffe4_d1ed_8e5a,
        ),
        (
            account,
            "    case \"AssignAccountBadge\":",
            "    case \"RemoveAccountBadge\":",
            0x6aaa_ebc3_4209_9d83,
        ),
        (
            account,
            "function requireCreatedAccount(",
            "\n}\n",
            0x101d_664a_88ff_7c23,
        ),
        (
            fences,
            "export function eligibilityScopeKeys(",
            "  if (streamId.startsWith(\"identity.membership-\"))",
            0x5b84_b91d_64f1_6426,
        ),
        (
            fences,
            "export async function lockEligibilityScopes(",
            "async function connectBounded(",
            0x3723_c6c5_8043_7611,
        ),
        (
            fences,
            "function isFencedStream(",
            "async function enforceLegacyEligibility(",
            0xd804_b67d_e0b1_8d54,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let start = text.find(from).unwrap_or_else(|| panic!("{from}"));
            let end = match *to {
                "" => text.len(),
                to => start + text[start..].find(to).unwrap_or_else(|| panic!("{to}")),
            };
            let hash = text[start..end]
                .bytes()
                .filter(|b| *b != b'\r')
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from} {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
    // A badge leaves every authority Identity issues unchanged, so its owner
    // epochs enrol nothing for one.
    assert!(epochs.contains("\"identity.account.badge-assigned\": \"unchanged\","));
}

#[test]
fn a_listing_claims_for_its_seller_and_an_offer_for_its_buyer() {
    let offered = fact(
        OFFERED,
        json!({ "offerId": " ofr_1\u{feff}", "buyerAccountId": ACC, "sellerAccountId": "acc_2" }),
    );
    for (row, act, id) in [
        (listed(), "listing-created", "lst_1"),
        (offered, "offer-submitted", "ofr_1"),
    ] {
        assert_eq!(
            over(&row, vec![], &[claim("acc_2", json!(1))]),
            Ok(Some(Decision {
                claimed: Some(json!({
                    "accountId": ACC,
                    "founderNumber": 2,
                    "qualifyingActType": act,
                    "qualifyingActId": id,
                    "claimedAt": AT,
                })),
                assigned: badge(json!(2)),
            }))
        );
    }
    let row = listed();
    let command = command(&row).unwrap().unwrap();
    assert_eq!(command.stream(), format!("identity.account-{ACC}"));
    assert_eq!(
        command.scope("tnt_1"),
        Some(json!(["identity", "tnt_1", "account", ACC]))
    );
}

#[test]
fn an_account_id_that_names_no_stream_claims_nothing() {
    let read = |payload| command(&fact(LISTED, payload)).map(|command| command.is_some());
    for data in [
        json!({}),
        json!({ "accountId": null }),
        json!({ "accountId": 4 }),
    ] {
        assert_eq!(read(data), Ok(false));
    }
    assert_eq!(read(json!({ "accountId": [ACC] })), Err(Stop::Unported));
    assert_eq!(read(json!([])), Err(Stop::Data));
    assert_eq!(
        command(&fact("marketplace.listing.revised", json!([]))),
        Ok(None)
    );
    // The incumbent fences only a generated account id.
    let row = fact(LISTED, json!({ "accountId": "other" }));
    assert_eq!(command(&row).unwrap().unwrap().scope("tnt_1"), None);
}

#[test]
fn only_a_known_account_whose_window_opened_is_a_founder() {
    let row = listed();
    let command = command(&row).unwrap().unwrap();
    let founder = |history: &[Fact]| command.founder(history).map(|account| account.is_some());
    assert_eq!(founder(&[created(json!(ACC)), opened()]), Ok(true));
    for history in [
        vec![],
        vec![opened()],
        vec![created(json!(ACC))],
        vec![created(json!(null)), opened()],
        vec![created(json!("")), opened()],
        vec![created(json!(0)), opened()],
        vec![created(json!(false)), opened()],
    ] {
        assert_eq!(founder(&history), Ok(false));
    }
    assert_eq!(founder(&[event("archived", json!({}))]), Err(Stop::Poison));
    let unread = [event("badge-assigned", json!({ "badgeKey": 4 }))];
    assert_eq!(founder(&unread), Err(Stop::Unported));
}

#[test]
fn a_founder_keeps_one_number_and_one_badge() {
    let assigned = || event("badge-assigned", json!({ "badgeKey": FOUNDING }));
    let held = [
        claim("acc_2", json!(1)),
        claim(ACC, json!(2.0)),
        claim(ACC, json!(3)),
    ];
    // The first claim's number is the badge's, even for an act with no id.
    let row = fact(LISTED, json!({ "accountId": ACC }));
    assert_eq!(
        over(&row, vec![], &held),
        Ok(Some(Decision {
            claimed: None,
            assigned: badge(json!(2.0))
        }))
    );
    assert_eq!(
        over(&row, vec![assigned()], &held),
        Ok(Some(Decision {
            claimed: None,
            assigned: None
        }))
    );
    // A badge an operator gave leaves the number to be claimed.
    let decided = over(&listed(), vec![assigned()], &[]).unwrap().unwrap();
    assert!(decided.claimed.is_some());
    assert_eq!(decided.assigned, None);
}

#[test]
fn the_five_hundredth_number_is_the_last() {
    let mut cohort: Vec<Fact> = (1..CAP)
        .map(|n| claim(&format!("acc_{n}"), json!(n)))
        .collect();
    let last = over(&listed(), vec![], &cohort).unwrap().unwrap();
    assert_eq!(last.claimed.unwrap()["founderNumber"], json!(500));
    cohort.push(fact("identity.founders-cohort.other", json!({})));
    assert_eq!(over(&listed(), vec![], &cohort), Ok(None));
    // Whoever holds a number still gets the badge.
    cohort[7] = claim(ACC, json!(8));
    assert_eq!(
        over(&listed(), vec![], &cohort),
        Ok(Some(Decision {
            claimed: None,
            assigned: badge(json!(8))
        }))
    );
}

#[test]
fn what_the_incumbent_throws_quarantines() {
    for id in [json!(null), json!(4), json!(""), json!(" \n")] {
        let row = fact(LISTED, json!({ "accountId": ACC, "listingId": id }));
        assert_eq!(over(&row, vec![], &[]), Err(Stop::Poison));
    }
    let row = fact(LISTED, json!({ "accountId": ACC }));
    assert_eq!(over(&row, vec![], &[]), Err(Stop::Poison));
    let closed = || vec![event("closed", json!({}))];
    assert_eq!(over(&listed(), closed(), &[]), Err(Stop::Poison));
    let suspended = vec![event("suspended", json!({}))];
    assert!(over(&listed(), suspended, &[]).unwrap().is_some());
    for number in [json!(null), json!("1"), json!(0), json!(-1), json!(1.5)] {
        assert_eq!(
            over(&listed(), vec![], &[claim(ACC, number)]),
            Err(Stop::Poison)
        );
    }
    let unnumbered = [fact(CLAIMED, json!({ "accountId": ACC }))];
    assert_eq!(over(&listed(), vec![], &unnumbered), Err(Stop::Poison));
}
