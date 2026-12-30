use crate::{
    absorption::{Absorbed, Counted, Facts, Known, Step, Whole, absorbed, ambiguous, counted},
    history::{Other, READS, Rule},
    policy,
    record::{HISTORY_PULL, Line, Order, Orders, Record},
    sale::{self, Outcome, Sale},
};
use chase_sets_channels_observation_retry_runner::observation::sha256;
use chase_sets_projection_runner::time;
use serde_json::{Value, json};

const ABSORPTION: &str = include_str!("../../../domain/absorption.ts");
const CANARIES: &str = include_str!("../../../../outbound-sync/domain/ready-to-ship-canary.ts");
const CONTRACTS: &str = include_str!("../../../domain/contracts.ts");
const EVIDENCE: &str =
    include_str!("../../../../connector-feed/read-model/seller-market-evidence.ts");
const JOBS: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
const POLICY: &str = include_str!("../../../../reconciliation/domain/policy.ts");
const RECORDER: &str = include_str!("../../../../reconciliation/api/sale-recorder.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const SWITCH: &str = include_str!("../../../read-model/absorption.ts");

const FLAGS: [bool; 2] = [false, true];
const CLASSES: [Option<Absorbed>; 5] = [
    None,
    Some(Absorbed::Sale),
    Some(Absorbed::Interval),
    Some(Absorbed::History),
    Some(Absorbed::Off),
];

fn order_value() -> Value {
    json!({
        "version": 1, "kind": "order", "pullId": "pull-1", "orderNumber": "ORD-1",
        "soldAt": "2026-12-20T10:00:00.1239-06:00", "cancelled": false,
        "lines": [
            { "productId": "11", "skuId": "22", "quantity": 2, "unitPriceAmount": "1.50" },
            { "productId": null, "skuId": null, "quantity": 1, "unitPriceAmount": "0.25" },
        ],
    })
}

fn summary_value() -> Value {
    json!({
        "version": 1, "kind": "summary", "pullId": "pull-1", "totalOrders": 3,
        "pages": [
            { "offset": 0, "count": 2, "totalOrders": 3 },
            { "offset": 2, "count": 1, "totalOrders": 3 },
        ],
        "range": { "from": "2026-12-01T00:00:00Z", "to": "2026-12-20T00:00:00Z" },
        "filter": "all", "completion": "complete", "unknownReason": null,
    })
}

/// The member at `path` replaced, or removed for none.
fn with(value: &Value, path: &str, to: Option<Value>) -> Value {
    let mut value = value.clone();
    let (parent, member) = path.rsplit_once('/').unwrap();
    let parent = value.pointer_mut(parent).unwrap();
    match (parent, to) {
        (Value::Array(items), Some(to)) => items[member.parse::<usize>().unwrap()] = to,
        (Value::Object(members), Some(to)) => drop(members.insert(member.into(), to)),
        (Value::Object(members), None) => drop(members.remove(member)),
        _ => panic!("{path}"),
    }
    value
}

fn read_order(value: &Value) -> Order<'_> {
    match Record::read(value) {
        Some(Record::Order(order)) => order,
        _ => panic!("an order"),
    }
}

/// The references are the incumbent's own for the same records.
#[test]
fn a_record_has_the_incumbents_reference() {
    for (value, reference) in [
        (
            order_value(),
            "tcgo.v1:97f997e4b837d592b10cd9b8a5160b8992dc38511493d8746cc3ce50602da3d6",
        ),
        (
            summary_value(),
            "tcgp.v1:e0717ec0b509f219455e3d288063dda7ca3b7c16a255a739797022a6ba098ae8",
        ),
    ] {
        let record = Record::read(&value).unwrap();
        assert_eq!(record.reference(&value), reference);
        assert_eq!(record.pull(), "pull-1");
    }
}

/// What the incumbent answers for the same change to an order.
#[test]
fn only_the_closed_order_is_read() {
    let order = order_value();
    let long = |of: &str, times| Some(json!(of.repeat(times)));
    for (path, to, read) in [
        ("/version", Some(json!(2)), false),
        ("/version", Some(json!("1")), false),
        ("/version", Some(json!(1.0)), true),
        ("/kind", Some(json!("pull")), false),
        ("/kind", None, false),
        ("/extra", Some(json!(1)), false),
        ("/totalOrders", Some(json!(1)), false),
        ("/pullId", Some(json!("")), false),
        ("/pullId", Some(json!("-a")), false),
        ("/pullId", Some(json!("a b")), false),
        ("/pullId", long("x", 128), true),
        ("/pullId", long("x", 129), false),
        ("/pullId", None, false),
        ("/pullId", Some(json!("a\n")), false),
        ("/orderNumber", Some(json!("A:1._-")), true),
        ("/orderNumber", Some(json!("\u{e9}")), false),
        ("/orderNumber", Some(json!(1)), false),
        ("/soldAt", Some(json!(null)), false),
        ("/cancelled", Some(json!(0)), false),
        ("/cancelled", None, false),
        ("/lines", Some(json!({})), false),
        ("/lines", Some(json!([])), true),
        ("/lines/0/extra", Some(json!(1)), false),
        ("/lines/0/productId", None, false),
        ("/lines/0/productId", Some(json!("0")), false),
        ("/lines/0/productId", Some(json!("01")), false),
        ("/lines/0/productId", long("9", 20), true),
        ("/lines/0/productId", long("9", 21), false),
        ("/lines/0/productId", Some(json!(11)), false),
        ("/lines/0/skuId", Some(json!(null)), true),
        ("/lines/0/skuId", Some(json!("")), false),
        ("/lines/0/quantity", Some(json!(0)), false),
        ("/lines/0/quantity", Some(json!(1.5)), false),
        ("/lines/0/quantity", Some(json!(1_000_000)), true),
        ("/lines/0/quantity", Some(json!(1_000_001)), false),
        ("/lines/0/quantity", Some(json!("1")), false),
        ("/lines/0/unitPriceAmount", Some(json!("0.00")), true),
        ("/lines/0/unitPriceAmount", Some(json!("01.00")), false),
        ("/lines/0/unitPriceAmount", Some(json!("1.5")), false),
        (
            "/lines/0/unitPriceAmount",
            Some(json!("9999999999.99")),
            true,
        ),
        (
            "/lines/0/unitPriceAmount",
            Some(json!("10000000000.00")),
            false,
        ),
        ("/lines/0/unitPriceAmount", Some(json!(1.5)), false),
        ("/lines/0/unitPriceAmount", Some(json!(".50")), false),
        ("/lines/0/unitPriceAmount", Some(json!("1.50\n")), false),
        ("/lines/0", Some(json!(null)), false),
        (
            "/lines",
            Some(vec![order["lines"][1].clone(); 500].into()),
            true,
        ),
        (
            "/lines",
            Some(vec![order["lines"][1].clone(); 501].into()),
            false,
        ),
    ] {
        let changed = with(&order, path, to.clone());
        assert_eq!(Record::read(&changed).is_some(), read, "{path} {to:?}");
    }
}

/// What the incumbent answers for the same change to a summary, except that it
/// takes a list of one known word for the word.
#[test]
fn only_the_closed_summary_is_read() {
    let summary = summary_value();
    let unknown = with(&summary, "/completion", Some(json!("unknown")));
    for (value, path, to, read) in [
        (&summary, "/totalOrders", Some(json!(-1)), false),
        (&summary, "/totalOrders", Some(json!(100_000)), true),
        (&summary, "/totalOrders", Some(json!(100_001)), false),
        (&summary, "/totalOrders", None, false),
        (&summary, "/pages", Some(json!({})), false),
        (&summary, "/pages/0/extra", Some(json!(1)), false),
        (&summary, "/pages/0/count", Some(json!("2")), false),
        (&summary, "/pages/0/offset", None, false),
        (
            &summary,
            "/range/to",
            Some(json!("2026-11-30T00:00:00Z")),
            false,
        ),
        (
            &summary,
            "/range/to",
            Some(json!("2026-12-01T00:00:00Z")),
            true,
        ),
        (&summary, "/range/from", None, false),
        (&summary, "/range/extra", Some(json!(1)), false),
        (&summary, "/range", Some(json!(null)), false),
        (&summary, "/filter", Some(json!("open")), false),
        (&summary, "/filter", Some(json!("shipped")), true),
        (&summary, "/filter", Some(json!(["all"])), false),
        (&summary, "/completion", Some(json!("unknown")), false),
        (&summary, "/unknownReason", Some(json!("page-cap")), false),
        (&summary, "/unknownReason", None, false),
        (&summary, "/lines", Some(json!([])), false),
        (&summary, "/orderNumber", Some(json!("A")), false),
        (
            &unknown,
            "/unknownReason",
            Some(json!("request-failed")),
            true,
        ),
        (&unknown, "/unknownReason", Some(json!("other")), false),
        (&unknown, "/unknownReason", Some(json!(["page-cap"])), false),
    ] {
        let changed = with(value, path, to.clone());
        assert_eq!(Record::read(&changed).is_some(), read, "{path} {to:?}");
    }
}

/// What `new Date(soldAt).toISOString()` gives for each time. The last three are
/// refused.
#[test]
fn a_time_is_read_to_the_millisecond_v8_keeps() {
    for (text, iso) in [
        ("2026-12-20T10:00:00Z", Some("2026-12-20T10:00:00.000Z")),
        ("2026-12-20T10:00:00.1Z", Some("2026-12-20T10:00:00.100Z")),
        (
            "2026-12-20T10:00:00.12399999999Z",
            Some("2026-12-20T10:00:00.123Z"),
        ),
        ("2026-02-31T10:00:00Z", Some("2026-03-03T10:00:00.000Z")),
        ("2026-12-20T24:00:00Z", Some("2026-12-21T00:00:00.000Z")),
        ("2026-12-20T24:00:00.000Z", Some("2026-12-21T00:00:00.000Z")),
        (
            "2026-12-20T10:00:00+23:59",
            Some("2026-12-19T10:01:00.000Z"),
        ),
        (
            "2026-12-20T10:00:00-00:00",
            Some("2026-12-20T10:00:00.000Z"),
        ),
        ("0000-01-01T00:00:00Z", Some("0000-01-01T00:00:00.000Z")),
        ("2026-02-32T10:00:00Z", None),
        ("2026-13-01T00:00:00Z", None),
        ("2026-00-10T00:00:00Z", None),
        ("2026-12-00T00:00:00Z", None),
        ("2026-12-20T24:00:01Z", None),
        ("2026-12-20T10:60:00Z", None),
        ("2026-12-20T10:00:60Z", None),
        ("2026-12-20T10:00:00+24:00", None),
        ("2026-12-20T10:00:00-00:60", None),
        ("2026-12-20T10:00:00", None),
        ("2026-12-20t10:00:00Z", None),
        ("2026-12-20T10:00:00z", None),
        ("2026-12-20", None),
        ("0000-01-01T00:00:00+00:01", None),
        ("9999-12-31T23:59:59-00:01", None),
        ("9999-12-31T24:00:00Z", None),
    ] {
        let value = with(&order_value(), "/soldAt", Some(json!(text)));
        let sold = Record::read(&value).map(|record| match record {
            Record::Order(order) => time::iso(order.sold).unwrap(),
            Record::Summary(_) => panic!("an order"),
        });
        assert_eq!(sold.as_deref(), iso, "{text}");
    }
}

#[test]
fn a_pull_says_why_it_may_have_missed_an_order() {
    let summary = |orders: i64, pages: &[[i64; 3]]| {
        let page = |[offset, count, orders]: &[i64; 3]| json!({ "offset": offset, "count": count, "totalOrders": orders });
        let pages: Vec<Value> = pages.iter().map(page).collect();
        let value = with(&summary_value(), "/totalOrders", Some(json!(orders)));
        with(&value, "/pages", Some(pages.into()))
    };
    let gap = |value: &Value| match Record::read(value) {
        Some(Record::Summary(summary)) => summary.gap,
        _ => panic!("a summary"),
    };
    for (orders, pages, missed) in [
        (3, &[[0, 3, 3]][..], None),
        (0, &[[0, 0, 0]], None),
        (3, &[], Some("missing-page")),
        (0, &[], Some("missing-page")),
        (3, &[[0, 2, 3]], Some("missing-page")),
        (3, &[[0, 4, 3]], Some("missing-page")),
        (3, &[[0, 2, 3], [0, 1, 3]], Some("pagination-drift")),
        (3, &[[1, 2, 3]], Some("pagination-drift")),
        (3, &[[0, 3, 4]], Some("pagination-drift")),
        (3, &[[0, 0, 3]], Some("pagination-drift")),
        (3, &[[0, 3, 3], [3, 0, 3]], Some("pagination-drift")),
        (0, &[[0, 0, 0], [0, 0, 0]], Some("pagination-drift")),
    ] {
        assert_eq!(gap(&summary(orders, pages)), missed, "{orders} {pages:?}");
    }
    let unknown = with(&summary_value(), "/completion", Some(json!("unknown")));
    let unknown = with(&unknown, "/unknownReason", Some(json!("page-cap")));
    assert_eq!(gap(&unknown), Some("page-cap"));

    let (value, stopped) = (summary_value(), unknown);
    let read = |value| match Record::read(value) {
        Some(Record::Summary(summary)) => summary,
        _ => panic!("a summary"),
    };
    let (whole, stopped) = (read(&value), read(&stopped));
    let settled = Orders {
        reads: 3,
        orders: 3,
        gaps: 0,
        unsettled: false,
    };
    // Each is said only when nothing before it is.
    let mut orders = settled;
    let mut reasons = vec![orders.incomplete(std::slice::from_ref(&whole))];
    orders.gaps = 1;
    reasons.push(orders.incomplete(std::slice::from_ref(&whole)));
    orders.unsettled = true;
    reasons.push(orders.incomplete(std::slice::from_ref(&whole)));
    (orders.reads, orders.orders) = (2, 2);
    reasons.push(orders.incomplete(std::slice::from_ref(&whole)));
    orders.reads = 3;
    reasons.push(orders.incomplete(std::slice::from_ref(&whole)));
    reasons.push(orders.incomplete(std::slice::from_ref(&stopped)));
    reasons.push(orders.incomplete(&[whole, stopped]));
    reasons.push(orders.incomplete(&[]));
    assert_eq!(
        reasons,
        [
            None,
            Some("line-gaps"),
            Some("interpretation-pending"),
            Some("detail-missing"),
            Some("order-repeated"),
            Some("page-cap"),
            Some("summary-conflict"),
            Some("summary-missing"),
        ]
    );
}

/// The key, its digest and the digest of the facts are the incumbent's own for
/// the same line.
#[test]
fn a_sale_is_named_and_compared_as_the_incumbent_does() {
    let value = order_value();
    let order = read_order(&value);
    let sold_at = time::iso(order.sold).unwrap();
    let of = |at: usize| Sale::of("acc_1", "con_1", &order, &sold_at, order.lines[at]);
    let sale = of(0).unwrap();
    assert_eq!(
        sale.key,
        json!({
            "version": "v1", "providerKey": "tcgplayer",
            "sellerEnvironmentLineage": r#"["tcgplayer-connector/v1","acc_1","con_1"]"#,
            "orderLineIdentity": r#"["tcgplayer-order-line/v1","ORD-1","11","22"]"#,
        })
    );
    assert_eq!(
        sale.fingerprint,
        "15f37cfd2081c246647e2193f955143bc04df8ffe5253e60a16b4f2fee1d0864"
    );
    assert_eq!(
        sale.facts,
        "d6a9644df528be3d92738adb922a07ab7947424bad3f8f0c5d34ae11ceb8d4ce"
    );
    assert_eq!(
        (sale.sku, sale.sold, sale.line),
        ("22", order.sold, order.lines[0])
    );
    assert!(of(1).is_none());
    assert_eq!(sale::identity(&order.lines[0]), r#"["11","22"]"#);
    assert_eq!(sale::identity(&order.lines[1]), "[null,null]");
}

/// Every combination, against what `saleLineStep` answers for it.
#[test]
fn every_line_takes_the_incumbents_step() {
    let mut steps = String::new();
    for ambiguous in FLAGS {
        for cancelled in FLAGS {
            for recorded in [None, Some(true), Some(false)] {
                for absorbed in CLASSES {
                    for [reread, started] in
                        [[false, false], [false, true], [true, false], [true, true]]
                    {
                        let known = Known {
                            ambiguous,
                            cancelled,
                            recorded,
                            absorbed,
                            reread,
                            started,
                        };
                        steps.push(match known.step() {
                            Step::Unidentified => 'i',
                            Step::Recorded => 'd',
                            Step::Changed => 'c',
                            Step::Record => 'r',
                            Step::Leave => 'l',
                            Step::Refused => 'f',
                        });
                    }
                }
            }
        }
    }
    let known = ["dddddddddddddddddddd", "cccccccccccccccccccc"].concat();
    let unnamed = "iiiiiilllllllllllllliiiiiilllllllllllllliiiiiillllllllllllll";
    let unnamed_and_cancelled = "iiiillllllllllllllll".repeat(3);
    let expected = [
        "rrfrrrfrlrfrlrfrlrfr",
        &known,
        "lrlrlrlrlrlrlrlrlrlr",
        &known,
        unnamed,
        &unnamed_and_cancelled,
    ];
    assert_eq!(steps, expected.concat());
}

/// Every combination, against the digest of what `orderLevelOutcomes` answers.
#[test]
fn an_order_says_what_the_incumbents_says() {
    let mut text = String::new();
    for at in 0..256_usize {
        let bit = |place: usize| at >> (7 - place) & 1;
        for absorbed in CLASSES {
            let whole = Whole {
                cancelled: bit(0) == 1,
                lines: bit(1),
                recorded: bit(2),
                left: bit(3),
                unsure: bit(4),
                settled: bit(5) == 1,
                missing: bit(6) == 1,
                reread: bit(7) == 1,
                absorbed,
            };
            let said = whole.outcomes().into_iter().map(|(gap, reason)| {
                let state = if gap { "gap" } else { "sale" };
                format!("{state}:{}", reason.unwrap_or_default())
            });
            text.push_str(&said.collect::<Vec<_>>().join(","));
            text.push(';');
        }
    }
    assert_eq!(
        sha256(&text),
        "4eec404f39822f41a5b24c1e3d40e08cf541e0cef842f091a5db98ddc7690f78"
    );
}

/// Each letter is what the incumbent answers for the same times.
#[test]
fn a_sale_is_placed_before_or_after_the_cutoff_and_a_count() {
    let mut cut = String::new();
    for from in [None, Some(100)] {
        for interval in [None, Some(50), Some(150)] {
            for sold in [49, 50, 99, 100, 101, 150] {
                cut.push(match absorbed(from, interval, sold) {
                    Absorbed::Sale => 's',
                    Absorbed::Interval => 'i',
                    Absorbed::History => 'h',
                    Absorbed::Off => 'o',
                });
            }
        }
    }
    assert_eq!(cut, "oooooooooooooooooohhhssshiissshhhsss");
    let (lead, count) = (3_600_000, 36_000_000);
    let mut counts = String::new();
    for corrected in [None, Some(count - 1), Some(count + 5)] {
        for sold in [
            count - lead - 1,
            count - lead,
            count - 2,
            count - 1,
            count,
            count + 4,
            count + 5,
        ] {
            counts.push(match counted(count, corrected, sold) {
                Counted::Yes => 'y',
                Counted::Unsure => 'u',
                Counted::No => 'n',
            });
        }
    }
    assert_eq!(counts, "yuuunnnyuuunnnyuuuuun");
}

fn line<'v>(product: Option<&'v str>, sku: Option<&'v str>, quantity: i64) -> Line<'v> {
    Line {
        product,
        sku,
        unit_price: "1.00",
        quantity,
    }
}

fn order<'v>(pull: &'v str, sold: i64, lines: &[Line<'v>]) -> Order<'v> {
    Order {
        pull,
        number: "ORD-1",
        sold,
        cancelled: false,
        lines: lines.to_vec(),
    }
}

/// Each pair is equal when `absorbedLineFacts` renders the same text for both.
#[test]
fn two_reads_sold_the_same_when_the_incumbent_says_so() {
    let card = |quantity| line(Some("1"), Some("2"), quantity);
    let other = line(Some("3"), Some("4"), 1);
    let dearer = Line {
        unit_price: "2.00",
        ..card(2)
    };
    let unnamed = |quantity| line(None, Some("2"), quantity);
    let sold = |sold, lines: &[Line<'static>]| order("a", sold, lines);
    for (one, two, same) in [
        (sold(1, &[card(1), other]), sold(1, &[other, card(1)]), true),
        (sold(1, &[card(1), card(2)]), sold(1, &[card(3)]), true),
        (sold(1, &[card(1), dearer]), sold(1, &[card(3)]), false),
        (
            sold(1, &[unnamed(1), unnamed(2)]),
            sold(1, &[unnamed(3)]),
            false,
        ),
        (sold(1, &[]), sold(2, &[]), false),
        (
            sold(1, &[card(600_000), card(600_000)]),
            sold(1, &[card(1_000_000), card(200_000)]),
            false,
        ),
        (
            sold(1, &[card(600_000), card(600_000), card(1)]),
            sold(1, &[card(600_001), card(600_000)]),
            true,
        ),
    ] {
        assert_eq!(Facts::of(&one) == Facts::of(&two), same, "{one:?} {two:?}");
    }
    let cancelled = Order {
        cancelled: true,
        ..sold(1, &[card(1)])
    };
    assert_eq!(Facts::of(&cancelled), Facts::of(&sold(1, &[card(1)])));

    let lines = [
        card(1),
        dearer,
        line(Some("1"), Some("3"), 1),
        unnamed(1),
        line(Some("1"), None, 1),
    ];
    let named_twice = (0..lines.len()).filter(|at| ambiguous(&lines, *at));
    assert_eq!(named_twice.collect::<Vec<_>>(), [0, 1, 3, 4]);
}

#[test]
fn the_other_reads_of_an_order_decide_what_a_history_read_records() {
    let value = with(&order_value(), "/pullId", Some(json!(HISTORY_PULL)));
    let changed = with(&value, "/lines/0/quantity", Some(json!(3)));
    let order = read_order(&value);
    let line = || vec![r#"["11","22"]"#.to_owned()];
    let read = |pull: &str, sequence, record: &Value| Other {
        pull: Some(pull.into()),
        sequence,
        record: Some(record.clone()),
        ..Other::default()
    };
    let rule = |others: &[Other]| Rule::of(&order, 5, others);
    assert_eq!(rule(&[]), Rule::default());

    // Only a later read of the history takes its place.
    for (pull, sequence, superseded) in [
        (HISTORY_PULL, 6, true),
        (HISTORY_PULL, 4, false),
        ("a", 6, false),
    ] {
        let rule = rule(&[read(pull, sequence, &value)]);
        assert_eq!(rule.superseded, superseded, "{pull} {sequence}");
        assert!(!rule.changed && rule.recorded.is_empty());
    }

    // The order began from a read with a line it began, or from a connector's
    // with a sale, and records no more unless that one sold the same.
    let (none, one) = (Vec::new(), line());
    for (pull, sold, started, began) in [
        (HISTORY_PULL, &none, &one, true),
        (HISTORY_PULL, &one, &none, false),
        ("a", &one, &none, true),
        ("a", &none, &one, true),
        ("a", &none, &none, false),
    ] {
        let of = |record| Other {
            sold: sold.clone(),
            started: started.clone(),
            ..read(pull, 4, record)
        };
        assert!(!rule(&[of(&value)]).changed);
        let differs = rule(&[of(&changed)]);
        assert_eq!(differs.changed, began, "{pull} {sold:?} {started:?}");
        let recorded = sold.len() + started.len();
        assert_eq!(differs.recorded.len(), recorded, "{pull} {sold:?}");
    }
    for record in [
        None,
        Some(summary_value()),
        Some(json!({ "kind": "order" })),
    ] {
        let unread = Other {
            record,
            started: line(),
            ..read("a", 4, &value)
        };
        assert!(rule(&[unread]).changed);
    }

    // More reads than it looks at may hide one that began it.
    let many = |count| vec![read("a", 4, &value); count];
    assert!(!rule(&many(READS)).changed);
    assert!(rule(&many(READS + 1)).changed);
}

#[test]
fn the_policy_is_read_as_the_incumbent_decodes_it() {
    let plain = |text: &str| -> String {
        let text = text.replace(['_', ' ', '\n'], "");
        text.replace(",)", ")")
    };
    let decode = plain(POLICY);
    for (name, least, most) in policy::MEMBERS {
        let bounds = format!("integer(record.{name},{least},{most},\"{name}\"");
        assert!(decode.contains(&bounds), "{bounds}");
    }
    assert!(decode.contains(&format!("policyKey:\"{}\"", policy::KEY)));
    let fallback = policy::backdating_after(None).unwrap();
    assert!(decode.contains(&format!("backdatingAttentionAfterMs:{fallback},")));

    let mut document = json!({});
    for (name, least, _) in policy::MEMBERS {
        document[name] = json!(least);
    }
    let read = |document: &Value| policy::backdating_after(Some(document));
    assert_eq!(read(&document), Some(0));
    let set = |name: &str, to| with(&document, &format!("/{name}"), to);
    assert_eq!(
        read(&set("backdatingAttentionAfterMs", Some(json!(7.0)))),
        Some(7)
    );
    // Older documents say nothing of a snapshot's age, and leave nothing else out.
    for (name, _, most) in policy::MEMBERS {
        assert_eq!(read(&set(name, None)).is_some(), name == "snapshotMaxAgeMs");
        assert!(read(&set(name, Some(json!(most)))).is_some(), "{name}");
        for other in [
            json!(most + 1),
            json!(-1),
            json!(1.5),
            json!("1"),
            json!(null),
        ] {
            assert_eq!(read(&set(name, Some(other))), None, "{name}");
        }
    }
    assert_eq!(read(&set("extra", Some(json!(1)))), None);
    assert_eq!(read(&json!([])), None);
}

#[test]
fn an_outcome_is_stored_with_every_member() {
    let sale = Outcome::sale("a", None).stored();
    let nothing = json!(null);
    assert_eq!(
        sale,
        json!({ "identity": "a", "state": "sale", "reason": nothing, "detail": nothing })
    );
    let gap = Outcome {
        detail: Some("link-not-found"),
        ..Outcome::gap("order", Some("tcgplayer-order-unmapped"))
    };
    assert_eq!(
        gap.stored(),
        json!({
            "identity": "order", "state": "gap",
            "reason": "tcgplayer-order-unmapped", "detail": "link-not-found",
        })
    );
}

/// Every statement is the incumbent's, but for the casts a typed binding needs.
#[cfg(feature = "native-postgres")]
#[test]
fn the_statements_are_the_incumbents() {
    use crate::postgres::*;
    let plain = |sql: &str| {
        let words: Vec<&str> = sql.split_whitespace().collect();
        words.join(" ").replace("::text::jsonb", "::jsonb")
    };
    for (source, statements) in [
        (
            RUNTIME,
            &[
                DUE,
                ACCOUNT,
                LOOKED_AT,
                CURSOR,
                CLAIM,
                FENCE,
                RELEASE,
                CANARY,
                KEEP,
                MOVE,
                PENDING,
                BEGIN,
                FAILED,
                OTHERS,
                CANCELLATION,
                STARTED,
                REMEMBER,
                SETTLE,
                COMPLETE,
                SUMMARIES,
                TOTALS,
                PULL,
            ][..],
        ),
        (EVIDENCE, &[WITHDRAW]),
        (SWITCH, &[CUTOFF]),
        (RECORDER, &[RECEIPT]),
    ] {
        let source = plain(source);
        for sql in statements {
            assert!(source.contains(&plain(sql)), "{sql}");
        }
    }
}

/// The job's schedule is the one Channels declares, and its runner's.
#[cfg(feature = "native-postgres")]
#[test]
fn the_job_is_the_incumbents() {
    use crate::postgres::{FAILURES, TcgplayerOrders};
    assert!(RUNTIME.contains(&format!("const failuresPerPass = {FAILURES};")));
    let schedule = TcgplayerOrders::SCHEDULE;
    assert!(schedule.valid());
    let manifest: Value =
        serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let jobs = manifest["scheduledJobs"].as_array().unwrap();
    let job = jobs.iter().find(|job| job["id"] == json!(schedule.name));
    let job = job.unwrap();
    assert_eq!(manifest["contextName"], json!(schedule.target));
    assert_eq!(
        job["schedule"],
        json!({ "kind": "interval", "intervalMs": 60_000 })
    );
    assert_eq!(job["lockScope"], json!(format!("job:{}", schedule.name)));
    let runner = format!(
        "createScheduledJobRunner(\"{}\", 60_000, input.controlPlane,",
        schedule.name
    );
    assert!(JOBS.contains(&runner));
}

/// The decisions this crate translates. A changed one is read again before its
/// pin is moved.
#[test]
fn the_decisions_are_the_incumbents() {
    let after = |text: &'static str, from: &str| text.split_once(from).unwrap().1;
    let between = |text, from: &str, to: &str| after(text, from).split_once(to).unwrap().0;
    let feed = include_str!("../../../../connector-feed/api/runtime.ts");
    let system = include_str!("../../../../connector-feed/domain/seller-market-evidence.ts");
    for (name, text, pin) in [
        (
            "runtime.ts",
            RUNTIME,
            "689529573a6b164a6b5895546cf331527b307d5fdbff40767f1e327428b973d6",
        ),
        (
            "contracts.ts",
            after(CONTRACTS, "export function assertTcgplayerOrderRecord("),
            "bd0f9c77e0a1263a65dab091c1467c5579cdab431002021292fd3dd2cd5a655c",
        ),
        (
            "absorption.ts",
            between(
                ABSORPTION,
                "export function classifySaleAbsorption(",
                "/** The sale observation an order-history detail stands for.",
            ),
            "768698e2943422e572adebb58a10ed5bbd5d491454f557cfccbe0a18eacb9c69",
        ),
        (
            "absorbedLineFacts",
            after(ABSORPTION, "export function absorbedLineFacts("),
            "8bf563b924baffb9a27953169629d9c658e8dff9cff814a7bf910e06494ee3d9",
        ),
        (
            "readSaleAbsorption",
            between(SWITCH, "export async function readSaleAbsorption(", "\n}\n"),
            "ac4ea543ef217f6399f15344bd8abc12b5b6938b47859c78bd9fd660ae0385d2",
        ),
        (
            "sale-recorder.ts",
            after(RECORDER, "export function channelSaleFingerprint("),
            "1423d5ed97e2d10e8a1c0bf8c9e8914226b70d1fc82ad27feeea1b4c6f139812",
        ),
        (
            "decodeChannelReconciliationPolicy",
            between(
                POLICY,
                "export function decodeChannelReconciliationPolicy(",
                "export function decodeChannelOutboundKillSwitchPolicy(",
            ),
            "c6684ea450cc7555eb760c8052350c78860b5013f9ea3593934cec6b325000cc",
        ),
        (
            "publishSellerMarketEvidenceWithdrawals",
            between(
                EVIDENCE,
                "export async function publishSellerMarketEvidenceWithdrawals(",
                "\n}\n",
            ),
            "d5b5de0a7a1d56a455d5506e1e38bff2bbc4a671e9ab7953a53d5053fcc1fb79",
        ),
        (
            "publishEvidenceWithdrawals",
            between(
                feed,
                "async function publishEvidenceWithdrawals(",
                "async function disconnect(",
            ),
            "ac5d84a22f58f6dc9b1ef30b15ba4d5d83fb3bca7b6b7c65a22771d16ed3d433",
        ),
        (
            "sellerMarketEvidenceEventContext",
            between(
                system,
                "export const sellerMarketEvidenceEventContext",
                "};\n",
            ),
            "e90124154bdf2671d9c786647d994c0ebbdf087d379a0fe97b4748222c54668c",
        ),
        (
            "the job",
            between(
                JOBS,
                "createScheduledJobRunner(\"channels-tcgplayer-orders\"",
                "    // Side by side",
            ),
            "debffdc0d35b3c0caf1d4b1d6ca40327757cca15bd53a2f6d7e3bda3f7fa4ca8",
        ),
        (
            "accountScopedWorkerContext",
            between(JOBS, "export function accountScopedWorkerContext(", "\n}\n"),
            "8599e906068c73d9928486a2d26f56a88a9cadea50f2c207d058fa57012b3674",
        ),
        (
            "createChannelsWorkerExternalChannelSaleRecorder",
            between(
                JOBS,
                "export function createChannelsWorkerExternalChannelSaleRecorder(",
                "\n}\n",
            ),
            "79fd391cc80ddada960d9b7ab4d79441343f9c9930f9183662fdfb084cc86e81",
        ),
    ] {
        assert_eq!(sha256(text), pin, "{name}");
    }
    // Who the sale recorder records a sale for, which it names itself.
    assert!(RECORDER.contains("export const sellerInventoryTenantId = \"tnt_identity\";"));
    assert!(CANARIES.contains("const salePrefix = \"ready-to-ship-canary:\";"));
    assert!(CONTRACTS.contains(&format!("historyAbsorptionPullId = \"{HISTORY_PULL}\"")));
    let bytes = "{ lines: 500, pages: 1000, orders: 100000, bytes: 262144 }";
    assert!(CONTRACTS.contains(&format!("tcgplayerOrderLimits = {bytes}")));
    assert!(ABSORPTION.contains("export const stockCountLeadMs = 3_600_000;"));
}
