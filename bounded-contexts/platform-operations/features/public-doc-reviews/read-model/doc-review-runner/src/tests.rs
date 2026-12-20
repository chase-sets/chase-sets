use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const CONTRACT: &str = include_str!("../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../context.json");

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "platform-policy.document-pol_1".into(),
        version: 2,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn step(kind: &str, data: Value) -> Step {
    plan(&fact(kind, data)).unwrap()
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn runner<'a>(contract: &'a Value, replay: &Replay) -> &'a Value {
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| {
            r["projectionName"] == json!(replay.projection)
                && r["sourceContextName"] == json!(replay.source)
        })
        .collect();
    let [s] = found.as_slice() else {
        panic!("one {} runner", replay.source);
    };
    s
}

/// The replays are the incumbent subscriptions as Platform Operations' worker
/// graph declares them, so a change there fails here.
#[test]
fn replays_both_incumbent_subscriptions_in_manifest_order() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    for (replay, events, order) in [
        (POLICIES, &POLICIES_EVENT_TYPES[..], POLICIES_ORDER),
        (REVIEWS, &REVIEWS_EVENT_TYPES[..], REVIEWS_ORDER),
    ] {
        let s = runner(&contract, &replay);
        assert!(replay.valid());
        assert_eq!(
            replay.lease,
            format!("projection-group:platform-operations.{PROJECTION}")
        );
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{}:v1", replay.source)
        );
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(s["checkpointBatchSize"], json!(100));
        assert_eq!(s["order"], json!(order));
        assert_eq!(replay.checkpoint_stride.get(), 100);
        assert!(matches!(replay.cascades, Cascades::Disabled));
        for unset in [
            "projectionCascadeChunkSize",
            "projectionTransactionTimeoutMs",
            "projectionStatementTimeoutMs",
            "streamPrefixes",
        ] {
            assert_eq!(s[unset], json!("<undefined>"), "{unset}");
        }
        assert_eq!(s["inlineApply"], json!(false));
        assert_eq!(s["eventTypes"], json!(events));
        assert_eq!(replay.event_types, events);
        let handlers: Vec<&str> = s["handlers"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(handlers, events);
    }
    const { assert!(POLICIES_ORDER < REVIEWS_ORDER) };
}

/// Platform Operations declares a replay-only group over the one table,
/// required during bootstrap, with Commercial Terms mounted only when present,
/// and registers each source's own handler set.
#[test]
fn the_context_declares_the_group_reset_and_table() {
    let manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    let groups: Vec<&Value> = manifest["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    let [group] = groups.as_slice() else {
        panic!("one public doc review group");
    };
    assert_eq!(
        group["sourceContextNames"],
        json!([POLICIES.source, REVIEWS.source])
    );
    assert_eq!(
        group["optionalSourceContextNames"],
        json!([POLICIES.source])
    );
    assert!(group.get("projectionRevision").is_none());
    assert_eq!(group["resetStrategy"], json!("replay-only"));
    assert_eq!(group["requiredDuringBootstrap"], json!(true));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    let subscriptions: Vec<&Value> = manifest["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 2);
    for (s, replay, events, mount) in [
        (
            subscriptions[0],
            POLICIES,
            &POLICIES_EVENT_TYPES[..],
            Some("when-mounted"),
        ),
        (subscriptions[1], REVIEWS, &REVIEWS_EVENT_TYPES[..], None),
    ] {
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["eventTypes"], json!(events));
        assert_eq!(s.get("sourceContextMount").and_then(Value::as_str), mount);
        assert!(s.get("streamPrefixes").is_none());
        assert!(s.get("filterToEventTypes").is_none());
        assert_eq!(s["projectionHandlerSetNames"], json!([PROJECTION]));
    }
    let index = include_str!("../../../../../index.ts");
    for (source, builder) in [
        (
            "commercial-terms",
            "buildCommercialTermsPublicDocReviewProjectionHandlers",
        ),
        (
            "platform-operations",
            "buildPlatformOperationsPublicDocReviewProjectionHandlers",
        ),
    ] {
        assert_eq!(
            index
                .matches(&format!(
                    "        \"{source}.{PROJECTION}\": () =>\n          {builder}(services.db),\n"
                ))
                .count(),
            1,
            "{source}"
        );
    }
}

/// The incumbent's handlers, byte for byte: each statement, its binds and
/// the order they are evaluated in.
#[test]
fn the_handlers_are_the_incumbent_text() {
    let source = include_str!("../../projection.ts");
    assert_eq!(
        source,
        INCUMBENT
            .replace("<FLAG_SQL>", FLAG_SQL)
            .replace("<CONFIRM_SQL>", CONFIRM_SQL)
    );
    // The contract the incumbent imports is the one this crate compiles in.
    let index = include_str!("../../../../../../../contracts/public-docs/index.ts");
    assert_eq!(
        index
            .matches("export { publicHelpArticlePolicyCitations } from \"./generated/help-article-policy-citations\";\n")
            .count(),
        1
    );
}

const INCUMBENT: &str = r##"import type { ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { publicHelpArticlePolicyCitations } from "@chase-sets/public-docs";

export function buildCommercialTermsPublicDocReviewProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return {
    "platform-policy.document.revised": async (event) => {
      const data = event.data as { documentId: string; policyKey: string };
      const linkedArticles = publicHelpArticlePolicyCitations.filter((article) =>
        article.citedPolicies.some((policyKey) => policyKey === data.policyKey),
      );

      for (const article of linkedArticles) {
        await db.query(
          `<FLAG_SQL>`,
          [
            article.locale,
            article.slug,
            article.title,
            article.href,
            data.policyKey,
            data.documentId,
            event.id,
            event.timing.recordedAt,
          ],
        );
      }
    },
  };
}

export function buildPlatformOperationsPublicDocReviewProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return {
    "platform-operations.public-doc-article-review.confirmed": async (event) => {
      const data = event.data as {
        locale: string;
        articleSlug: string;
        policyKey: string;
        policyRevisionEventId: string;
        operatorUserId: string;
        confirmedAt: string;
      };
      await db.query(
        `<CONFIRM_SQL>`,
        [
          data.locale,
          data.articleSlug,
          data.policyKey,
          data.policyRevisionEventId,
          data.confirmedAt,
          data.operatorUserId,
        ],
      );
    },
  };
}
"##;

/// The compiled list reads in full: one article per `slug` in the file, each
/// with its four texts and at least one cited policy (the generator keeps only
/// articles that cite one).
#[test]
fn the_compiled_citations_read_in_full() {
    let source = include_str!(
        "../../../../../../../contracts/public-docs/generated/help-article-policy-citations.ts"
    );
    // The compiled mirror is the contract, byte for byte.
    assert_eq!(include_str!("help-article-policy-citations.txt"), source);
    let all = articles().unwrap();
    assert!(!all.is_empty());
    assert_eq!(all.len(), source.matches("    slug: ").count());
    for article in all {
        for text in [
            &article.slug,
            &article.locale,
            &article.title,
            &article.href,
        ] {
            assert!(!text.is_empty(), "{article:?}");
        }
        assert!(article.href.starts_with('/'), "{article:?}");
        assert!(!article.cited_policies.is_empty(), "{article:?}");
    }
}

fn wrap(literal: &str) -> String {
    format!(
        "// Generated.\n\nexport const publicHelpArticlePolicyCitations = {literal} as const satisfies readonly PublicHelpArticlePolicyCitation[];\n"
    )
}

#[test]
fn the_citation_reader_reads_prettier_literals_and_refuses_the_rest() {
    let read = |literal: &str| citations::read(&wrap(literal));
    assert_eq!(
        read(
            r#"[
  {
    slug: "a",
    locale: 'en',
    title: 'Say "hi"\'s',
    "href": "/h\\\u00e9\n",
    citedPolicies: ["p.one", 'p.two',],
  },
]"#
        ),
        Ok(vec![Article {
            slug: "a".into(),
            locale: "en".into(),
            title: "Say \"hi\"'s".into(),
            href: "/h\\\u{e9}\n".into(),
            cited_policies: vec!["p.one".into(), "p.two".into()],
        }])
    );
    assert_eq!(read("[]"), Ok(vec![]));
    let article = |fields: &str| format!("[{{ {fields} }}]");
    let full = r#"slug: "a", locale: "en", title: "t", href: "/a", citedPolicies: ["p"]"#;
    assert!(read(&article(full)).is_ok());
    for refused in [
        "{}".to_owned(),
        "[1]".to_owned(),
        "[\"a\"]".to_owned(),
        article(r#"slug: "a", locale: "en", title: "t", href: "/a""#),
        article(&format!("{full}, extra: \"x\"")),
        article(&format!("{full}, slug: \"b\"")),
        article(r#"slug: "a", locale: "en", title: 3, href: "/a", citedPolicies: ["p"]"#),
        article(r#"slug: "a", locale: "en", title: "t", href: "/a", citedPolicies: [1]"#),
        article(r#"slug: "a", locale: "en", title: "t", href: "/a", citedPolicies: "p""#),
        article(r#"slug: `a`, locale: "en", title: "t", href: "/a", citedPolicies: ["p"]"#),
        article(r#"slug: "a\x41", locale: "en", title: "t", href: "/a", citedPolicies: ["p"]"#),
        article(r#"slug: "\u12g4", locale: "en", title: "t", href: "/a", citedPolicies: ["p"]"#),
        article(r#"slug: "\u+123", locale: "en", title: "t", href: "/a", citedPolicies: ["p"]"#),
        "[".to_owned(),
        "[{ slug \"a\" }]".to_owned(),
    ] {
        assert!(read(&refused).is_err(), "{refused}");
    }
    // JSON.stringify escapes a lone surrogate; a pair is its character.
    // node-postgres sends a lone surrogate's text as U+FFFD, and a cited policy
    // holding one can equal no stored key.
    assert_eq!(
        read(
            r#"[{ slug: "a\ud83d\ude00", locale: "en", title: "x\ud800y\udc00", href: "/\ud83d\ude00", citedPolicies: ["p\udfff", "q", "\ud83d\ude00"] }]"#
        ),
        Ok(vec![Article {
            slug: "a\u{1f600}".into(),
            locale: "en".into(),
            title: "x\u{fffd}y\u{fffd}".into(),
            href: "/\u{1f600}".into(),
            cited_policies: vec!["q".into(), "\u{1f600}".into()],
        }])
    );
    assert_eq!(
        read(r#"[{ slug: "a", locale: "en", title: "t", href: "/a", citedPolicies: ["\ud800"] }]"#)
            .unwrap()[0]
            .cited_policies,
        Vec::<String>::new()
    );
    assert_eq!(
        read(r#"[{ slug: "a", locale: "en", title: "\ufffd", href: "/a", citedPolicies: ["\ufffd"] }]"#)
            .unwrap()[0]
            .cited_policies,
        vec!["\u{fffd}".to_owned()]
    );
    assert!(citations::read("export const other = [];").is_err());
    assert!(
        citations::read("export const publicHelpArticlePolicyCitations = [] as const;\n").is_err()
    );
}

fn first_cited() -> (&'static str, Vec<&'static Article>) {
    let all = articles().unwrap();
    let key = all[0].cited_policies[0].as_str();
    let cited = all
        .iter()
        .filter(|a| a.cited_policies.iter().any(|p| p == key))
        .collect();
    (key, cited)
}

#[test]
fn a_revision_flags_every_article_that_cites_the_policy_in_order() {
    let (key, cited) = first_cited();
    let Step::Run(statements) = step(
        REVISED,
        json!({ "documentId": "pol_1", "policyKey": key, "value": {} }),
    ) else {
        panic!("revision did not run");
    };
    assert_eq!(statements.len(), cited.len());
    for (statement, article) in statements.iter().zip(&cited) {
        assert_eq!(
            statement,
            &Statement {
                sql: FLAG_SQL,
                values: vec![
                    s(&article.locale),
                    s(&article.slug),
                    s(&article.title),
                    s(&article.href),
                    s(key),
                    s("pol_1"),
                    s("evt_1"),
                    s(AT),
                ],
            }
        );
    }
    // The key is compared by `===`: another key, a padded key or a value
    // that is not a string cites nothing.
    for policy in [
        json!("commercial-terms.unknown"),
        json!(format!(" {key}")),
        json!([key]),
        json!(null),
        json!(7),
    ] {
        assert_eq!(
            step(
                REVISED,
                json!({ "documentId": "pol_1", "policyKey": policy })
            ),
            Step::Run(vec![]),
            "{policy}"
        );
    }
    assert_eq!(step(REVISED, json!({})), Step::Run(vec![]));
}

#[test]
fn a_revision_binds_its_document_as_node_postgres_does() {
    let (key, _) = first_cited();
    let document = |id: Value| {
        let Step::Run(statements) = step(REVISED, json!({ "documentId": id, "policyKey": key }))
        else {
            panic!("revision did not run");
        };
        statements[0].values[5].clone()
    };
    assert_eq!(document(json!(12.50)), s("12.5"));
    assert_eq!(document(json!(true)), s("true"));
    assert_eq!(document(json!(null)), None);
    assert_eq!(
        document(json!(["a\"b", null, ["c"]])),
        s(r#"{"a\"b",NULL,{"c"}}"#)
    );
    assert_eq!(
        document(json!({ "b": 1, "10": { "z": 2, "1": 3 } })),
        s(r#"{"10":{"1":3,"z":2},"b":1}"#)
    );
    let mut absent = fact(REVISED, json!({ "policyKey": key }));
    absent.recorded_at = "2026-12-02T00:00:00Z".into();
    let Some(Step::Run(statements)) = plan(&absent) else {
        panic!("revision did not run");
    };
    assert_eq!(statements[0].values[5], None);
    assert_eq!(statements[0].values[7], s("2026-12-02T00:00:00Z"));
}

#[test]
fn a_confirmation_updates_the_flag_it_names() {
    assert_eq!(
        step(
            CONFIRMED,
            json!({
                "locale": "en",
                "articleSlug": "order-protection",
                "policyKey": "platform-operations.support-deadlines",
                "policyRevisionEventId": "evt_0",
                "operatorUserId": "usr_1",
                "confirmedAt": "2026-12-03T00:00:00.000Z",
                "extra": true,
            })
        ),
        Step::Run(vec![Statement {
            sql: CONFIRM_SQL,
            values: vec![
                s("en"),
                s("order-protection"),
                s("platform-operations.support-deadlines"),
                s("evt_0"),
                s("2026-12-03T00:00:00.000Z"),
                s("usr_1"),
            ],
        }])
    );
    assert_eq!(
        step(
            CONFIRMED,
            json!({ "locale": 1, "articleSlug": ["a"], "policyKey": { "k": null }, "operatorUserId": false })
        ),
        Step::Run(vec![Statement {
            sql: CONFIRM_SQL,
            values: vec![
                s("1"),
                s(r#"{"a"}"#),
                s(r#"{"k":null}"#),
                None,
                None,
                s("false")
            ],
        }])
    );
}

#[test]
fn other_types_and_payloads_that_are_not_objects() {
    assert_eq!(
        plan(&fact("platform-policy.document.created", json!({}))),
        None
    );
    for kind in [REVISED, CONFIRMED] {
        for payload in [json!(null), json!([]), json!("x"), json!(1)] {
            assert_eq!(
                step(kind, payload.clone()),
                Step::Stall("payload"),
                "{kind} {payload}"
            );
        }
    }
}
