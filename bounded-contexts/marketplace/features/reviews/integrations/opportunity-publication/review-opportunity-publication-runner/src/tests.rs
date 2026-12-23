use super::*;

const PUBLICATION_TS: &str = include_str!("../../publication.ts");
const PROOF_TS: &str = include_str!("../../source-proof.ts");
const FACTS_TS: &str =
    include_str!("../../../../../../../../contracts/event-core/review-opportunity-facts.ts");
const JOBS_TS: &str = include_str!("../../../../../../support/runtime-support/worker-jobs.ts");

const NOW: &str = "2030-01-15T00:01:00.000Z";

/// Every source projection's position, with its place in `SOURCES` as its
/// generation. The database returns them in no particular order.
fn rows(positions: [i64; 8]) -> Vec<(String, i64, String)> {
    let row = |(place, ((name, ..), at)): (usize, (&(&str, &str, i32), i64))| {
        ((*name).to_owned(), at, (place + 1).to_string())
    };
    let mut rows: Vec<_> = SOURCES.iter().zip(positions).enumerate().map(row).collect();
    rows.reverse();
    rows
}

fn proof() -> Proof {
    proven(certified(&rows([5, 6, 7, 8, 9, 10, 11, 12])).unwrap(), 11).unwrap()
}

fn direction() -> Direction {
    Direction {
        eligible: "2030-01-01 09:30:00.25+00".into(),
        deadline: "2030-03-02 04:30:00-05".into(),
        state: "allowed".into(),
        held: false,
        review: None,
        revealed: None,
    }
}

fn snapshot() -> Snapshot {
    Snapshot {
        buyer: "acc_b".into(),
        seller: "acc_s".into(),
        from_buyer: Some(direction()),
        from_seller: None,
    }
}

#[test]
fn a_proof_needs_every_projection_and_none_behind_what_it_must_have_seen() {
    let level = [5, 6, 7, 7, 7, 7, 11, 11];
    let sources = certified(&rows(level)).unwrap();
    assert_eq!(sources.generation, "1:2:3:4:5:6:7:8");
    assert_eq!(proven(sources.clone(), 11).unwrap().sources, [5, 6, 7]);
    assert_eq!(proven(sources, 12), None);
    for local in [6, 7] {
        let mut behind = level;
        behind[local] = 10;
        assert_eq!(proven(certified(&rows(behind)).unwrap(), 11), None);
    }
    for reaction in 3..6 {
        let mut behind = level;
        behind[reaction] = 6;
        assert_eq!(certified(&rows(behind)), None, "{reaction}");
    }
    let mut short = rows(level);
    short.pop();
    assert_eq!(certified(&short), None);
    short.push(("another-projection".into(), 11, "1".into()));
    assert_eq!(certified(&short), None);
}

#[test]
fn a_fact_names_both_directions_and_what_certified_them() {
    let mut both = snapshot();
    both.from_seller = Some(Direction {
        state: "held".into(),
        held: true,
        review: Some("rev_1".into()),
        revealed: Some("2030-01-02 00:00:00.123456+00".into()),
        ..direction()
    });
    let written = fact("ord_1", "3", &both, &proof(), NOW).unwrap();
    let expected = json!({
        "factSchemaVersion": 1, "orderId": "ord_1", "generation": "3",
        "sourceGeneration": "1:2:3:4:5:6:7:8",
        "provenance": { "ordering": "5", "fulfillment": "6", "support": "7", "marketplace": "11" },
        "generatedAt": NOW, "buyerAccountId": "acc_b", "sellerAccountId": "acc_s",
        "buyerToSeller": {
            "authorRole": "buyer", "eligibleAt": "2030-01-01T09:30:00.250Z",
            "effectiveDeadlineAt": "2030-03-02T09:30:00.000Z", "submissionState": "allowed",
            "held": false, "activeReviewId": null, "activeReviewRevealedAt": null,
        },
        "sellerToBuyer": {
            "authorRole": "seller", "eligibleAt": "2030-01-01T09:30:00.250Z",
            "effectiveDeadlineAt": "2030-03-02T09:30:00.000Z", "submissionState": "held",
            "held": true, "activeReviewId": "rev_1",
            "activeReviewRevealedAt": "2030-01-02T00:00:00.123Z",
        },
    });
    assert_eq!(written, expected);

    // Once the order's source is gone, its parties are those last published.
    let gone = Snapshot::gone(&written).unwrap();
    let last = fact("ord_1", "4", &gone, &proof(), NOW).unwrap();
    assert_eq!(last["buyerAccountId"], "acc_b");
    assert_eq!(last["sellerAccountId"], "acc_s");
    assert_eq!(last["buyerToSeller"], Value::Null);
    assert_eq!(last["sellerToBuyer"], Value::Null);
    assert_eq!(Snapshot::gone(&json!({ "buyerAccountId": "acc_b" })), None);
}

#[test]
fn a_snapshot_the_fact_guard_refuses_is_not_written() {
    let written = |order: &str, change: &dyn Fn(&mut Snapshot)| {
        let mut snapshot = snapshot();
        change(&mut snapshot);
        fact(order, "1", &snapshot, &proof(), NOW).is_some()
    };
    // JavaScript measures a text in UTF-16 units.
    let long = "\u{1f600}".repeat(128);
    assert!(written(&long, &|_| {}));
    assert!(!written(&format!("{long}a"), &|_| {}));
    assert!(!written("", &|_| {}));
    assert!(!written("ord_1", &|order| order.buyer.clear()));
    assert!(!written("ord_1", &|order| order.seller.clear()));
    let party = |change: &dyn Fn(&mut Direction)| {
        written("ord_1", &|order| change(order.from_buyer.as_mut().unwrap()))
    };
    assert!(party(&|side| side.state = "expired".into()));
    assert!(!party(&|side| side.state = "closed".into()));
    assert!(!party(&|side| side.review = Some(String::new())));
    assert!(!party(&|side| side.eligible = "infinity".into()));
    assert!(!party(&|side| side.deadline = "infinity".into()));
    assert!(!party(&|side| side.revealed = Some("-infinity".into())));
}

#[test]
fn the_sources_are_the_incumbent_list() {
    let listed: String = SOURCES
        .iter()
        .map(|(name, source, version)| format!("  [\"{name}\", \"{source}\", {version}],\n"))
        .collect();
    let list = format!("opportunitySourceProjections = [\n{listed}] as const;");
    assert!(PROOF_TS.replace('\r', "").contains(&list));
    let (name, source, version) = SOURCES[2];
    let bound = json!({ "name": name, "source": source, "version": version });
    assert_eq!(expected_sources()[2], bound);
    assert!(FACTS_TS.contains(&format!("reviewOpportunityFactType = \"{CHANGED}\"")));
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_statements_are_the_incumbent_text() {
    use postgres::*;
    let source = format!("{PUBLICATION_TS}{PROOF_TS}").replace('\r', "");
    for sql in [
        HOLD,
        PROOF,
        HEAD,
        PICK,
        ORDER,
        DIRECTIONS,
        ACKNOWLEDGE,
        START,
        CURSOR,
        PAGE,
        MARK,
        ADVANCE,
    ] {
        let sql = sql.replace("::text::jsonb", "::jsonb");
        assert_eq!(source.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    // What is due is what the pick would find.
    let condition = |sql: &str| {
        let from = sql.find("WHERE generation").unwrap();
        let end = from + sql[from..].find("work.order_id))").unwrap();
        let words: Vec<_> = sql[from..end].split_whitespace().collect();
        words.join(" ")
    };
    assert_eq!(condition(PENDING), condition(PICK));
}

/// The incumbent's text this port was written from. A change there changes what
/// the jobs write, so port it before moving its pin.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            PUBLICATION_TS,
            "export function opportunitySlot(",
            "\n}\n",
            0xaf2d_4873_e2c3_b38e,
        ),
        (
            PUBLICATION_TS,
            "async function readSnapshot(",
            "\n}\n",
            0x0122_be10_5848_6ba1,
        ),
        (
            PUBLICATION_TS,
            "    async run(context) {",
            "\n    },\n",
            0x11ee_90d3_15c4_25cb,
        ),
        (
            PUBLICATION_TS,
            "    async backfill() {",
            "\n    },\n",
            0x3365_3fc3_cc72_cff1,
        ),
        (
            PROOF_TS,
            "export async function readOpportunitySourceProof(",
            "\n}\n",
            0xd8b8_547d_1f5d_5021,
        ),
        (FACTS_TS, "function closed(", "\n}\n", 0x63a7_228c_2c45_b0b5),
        (FACTS_TS, "function text(", "\n}\n", 0x5af9_3372_3144_fa8e),
        (
            FACTS_TS,
            "export function isReviewOpportunityPosition(",
            "\n}\n",
            0xca6c_b9c1_cbe8_9d26,
        ),
        (
            FACTS_TS,
            "function instant(",
            "\n}\n",
            0x616f_5d52_843f_3d17,
        ),
        (FACTS_TS, "function slot(", "\n}\n", 0xa542_71e3_faad_6137),
        (
            FACTS_TS,
            "export function isReviewOpportunityChangedV1(",
            "\n}\n",
            0xcc0f_cbc7_d1ca_5575,
        ),
        (
            JOBS_TS,
            "const SYSTEM_CONTEXT",
            "\n};\n",
            0xa2a2_28da_8eb2_225b,
        ),
        (
            JOBS_TS,
            "      createScheduledJobRunner(\"marketplace.review-opportunity-publication\"",
            "\n      ),\n",
            0x366e_d61f_8ac0_7826,
        ),
        (
            JOBS_TS,
            "      createScheduledJobRunner(\"marketplace.review-opportunity-backfill\"",
            "\n      ),\n",
            0xa288_0401_1da4_1a5d,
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
