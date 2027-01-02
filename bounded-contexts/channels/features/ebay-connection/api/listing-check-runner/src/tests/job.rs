//! The statements, limits and stored texts this job has its own copy of.
use super::{MOVE_TS, SENDING_TS, flat, nothing_found};
use crate::{
    matching::Scope,
    postgres::{
        ListingChecks,
        asking::{self, Intent, Limit, Used, deferred},
        budget::{self, SETTLE, SPEND, Spent, spent},
        check::{
            self, BEGIN_MOVE, INTERRUPT, LEAST, LOOKS, MOVED, MOVING, READ, SAVE, SAVE_MOVE,
            SETTLE as WAIT,
        },
        context,
        judging::{CHECK, FACTS, LISTED},
        listings::{
            self, AWAIT, DROP, POSTPONE, POSTPONE_ALL, PUBLISHED, REFUSE, REMEMBER, STARTED,
            backoff,
        },
        sales::{self, END, READS, SETTLED},
        state::{HEAD, LINK_VERSION, fence, places},
        stock::STOCK,
    },
};
use chase_sets_channels_ebay::CALLING;
use chase_sets_channels_ebay_setup_runner::{Chosen, Pair, Selection};
use serde_json::{Value, json};
use std::time::Duration;

const CHECKS_TS: &str = include_str!("../../../../read-model/listing-checks.ts");
const BUDGET_TS: &str = include_str!("../../../../read-model/listing-census-budget.ts");
const LEGACY_TS: &str = include_str!("../../../../domain/legacy-listings.ts");
const MATCHES_TS: &str = include_str!("../../../../read-model/listing-matches.ts");
const CHECKING_TS: &str = include_str!("../../../listing-matches.ts");
const LISTINGS_TS: &str =
    include_str!("../../../../../ebay-publication/read-model/new-listings.ts");
const ORDERS_TS: &str = include_str!("../../../../../ebay-orders/read-model/store.ts");
const JOBS_TS: &str = include_str!("../../../../../../support/runtime-support/worker-jobs.ts");

fn found(source: &str, texts: &[&str]) {
    let source = flat(source);
    for text in texts {
        let text = flat(text);
        assert!(source.contains(&text), "{text}");
    }
}

#[test]
fn a_check_is_kept_with_the_incumbents_statements() {
    let lease = |sql: &str| sql.replace("$2::text::uuid", "$2");
    let claim = check::CLAIM
        .replace("lease_id=gen_random_uuid()", "lease_id=$1")
        .replace("lease_id::text AS lease", "lease_id AS lease")
        .replace("census_reservation::text", "census_reservation");
    let finish = lease(check::FINISH)
        .replace("$3::text::jsonb", "$3")
        .replace("$5::text::jsonb", "$5::jsonb");
    let interrupt = lease(INTERRUPT)
        .replace("$3::text='incomplete'", "$3='incomplete'")
        .replace("$4::text::jsonb", "$4::jsonb");
    let begin_move = lease(BEGIN_MOVE)
        .replace("$4::text::jsonb", "$4::jsonb")
        .replace("$5::text::jsonb", "$5");
    let save_move = lease(SAVE_MOVE).replace("$3::text::jsonb", "$3::jsonb");
    found(
        CHECKS_TS,
        &[
            &claim,
            &lease(SAVE),
            &begin_move,
            &save_move,
            &finish,
            &interrupt,
        ],
    );
}

#[test]
fn calls_are_reserved_and_spent_as_the_incumbent_does() {
    let reservation = |sql: &str| sql.replace("$1::text::uuid", "$1");
    // Made in the statement here, and for the one kind of read that reserves here.
    let reserve = budget::RESERVE
        .replace("$2", "$4")
        .replace("$1", "$2")
        .replace("gen_random_uuid()", "$1")
        .replace("'review'", "$3")
        .replace(" RETURNING reservation_id::text", "");
    found(
        BUDGET_TS,
        &[
            &reservation(SPEND),
            &reservation(SETTLE),
            &reserve,
            budget::LOCK,
            &format!("const budgetLock = \"{}\";", budget::LOCKED),
            budget::USED,
            "const deferrals = censusDeferrals(usage, intent, limits, kept); const refusing = mayWait ? ",
        ],
    );
    found(
        LEGACY_TS,
        &[
            "export const maximumLegacyPages = 30;",
            "return { checks, longChecks: checks * 4, calls: checks * 10 - kept * callsPerCheck };",
            "appCallsPerDay: 2000, callsPerCheck: maximumLegacyPages + 3, windowSeconds: 24 * 60 * 60, };",
            "if (usage.appCalls + limits.callsPerCheck > limits.appCallsPerDay) deferrals.push(\"app-daily\"); const day = dayOf(limits, kept); if (usage.sellerChecks + kept >= (usage.sellerCalls < day.calls ? day.longChecks : day.checks)) deferrals.push(\"seller-daily\"); if (intent === \"scan\" && ",
            "return censusDeferrals(usage, intent, limits, kept)[0] ?? null;",
        ],
    );
    assert_eq!((budget::APP_CALLS, budget::CALLS), (2000, 33));
    assert_eq!(budget::WINDOW_SECONDS, 24.0 * 60.0 * 60.0);
    assert_eq!(spent(1967, 33, (11, 341), 12, 2000), None);
    assert_eq!(spent(1967, 33, (12, 372), 12, 2000), Some(Spent::Seller));
    assert_eq!(spent(1967, 33, (12, 120), 12, 2000), Some(Spent::Seller));
    assert_eq!(spent(1967, 33, (47, 119), 12, 2000), None);
    assert_eq!(spent(1967, 33, (48, 119), 12, 2000), Some(Spent::Seller));
    assert_eq!(spent(1968, 33, (12, 372), 12, 2000), Some(Spent::App));
    assert_eq!(spent(967, 33, (1, 33), 2, 1000), None);
    assert_eq!(spent(967, 33, (2, 66), 2, 1000), Some(Spent::Seller));
    assert_eq!(spent(967, 33, (7, 19), 2, 1000), None);
    assert_eq!(spent(968, 33, (0, 0), 2, 1000), Some(Spent::App));
}

#[test]
fn a_check_is_asked_for_with_the_incumbents_statements() {
    let text = |sql: &str| sql.replace("$6::text::uuid", "$6");
    found(
        CHECKS_TS,
        &[
            &asking::STANDS.replace("::text FROM", " FROM"),
            &text(asking::ASK),
            asking::TOLD,
            asking::GOES_ON,
            "return rows[0]?.moving === false;",
            "(row.account_id === target.accountId && (row.state !== \"checking\" || row.fence !== fence) && (request.action.intent === \"scan\" || row.state === \"complete\"));",
            "if (starts && census) { const { intent } = request.action; const reserved = await reserveListingCensus(db, bindingId, intent, census, mayWait, checksKept(intent)); if (\"deferred\" in reserved) return reserved;",
            "if (starts && row?.census_reservation) await settleListingCensus(db, row.census_reservation);",
            "if (reservation) await settleListingCensus(db, reservation);",
            "const row = rows[0]; if (request && !row?.same) throw new EbaySetupError(\"generation-conflict\"); if (!row) return null; if (!row.current) return row.state === \"complete\" ? null : { state: \"failed\", checked: row.checked, total: row.total, reason: \"generation-conflict\" }; if (row.result) return row.result; if (row.state !== \"checking\") throw new EbaySetupError(\"incomplete\");",
            "...(move && !move.looks ? { moving: { done: move.moved.length + move.refused.length + move.unclear.length, of: move.listings.length, }, } : {}),",
        ],
    );
    let reserve = asking::RESERVE
        .replace("$3", "$4")
        .replace("$2", "$3")
        .replace("$1", "$2")
        .replace("gen_random_uuid()", "$1")
        .replace(" RETURNING reservation_id::text", "");
    found(
        BUDGET_TS,
        &[
            asking::USED,
            asking::AFTER_SCAN,
            asking::AFTER_CHECKS,
            &asking::AFTER_CALLS.replace("$2::bigint", "$2"),
            &reserve,
            "[limits.windowSeconds, callsToExpire]",
            "[bindingId, limits.windowSeconds, kept, day.calls, day.longChecks, day.checks]",
            "const callsToExpire = usage.appCalls + limits.callsPerCheck - limits.appCallsPerDay; let last: Date | null = null; for (const deferred of deferrals) { const at = await nextCensusAt(db, bindingId, deferred, limits, kept, callsToExpire); if (!at) return undefined; if (!last || at > last) last = at; } return last?.toISOString();",
            "const deferrals = censusDeferrals(usage, intent, limits, kept); const [reason] = deferrals; return reason ? { reason, at: await censusStartsAt(db, bindingId, deferrals, limits, kept, usage) } : null;",
            "const refusing = mayWait ? deferrals.filter((deferral) => deferral !== \"seller-cooldown\") : deferrals; const [deferred] = refusing; const waits = !deferred && deferrals.length > 0; if (deferred) {",
            "deferredAt: await censusStartsAt(db, bindingId, refusing, limits, kept, usage),",
            "managementAvailable: censusDeferral(usage, \"manage\", limits) === null,",
            "waitSeconds: waits ? Math.ceil(limits.cooldownSeconds - usage.sinceScanSeconds!) : 0 };",
        ],
    );
}

#[test]
fn a_sellers_last_checks_of_the_day_finish_what_was_begun() {
    found(
        LEGACY_TS,
        &[
            "cooldownSeconds: 120, sellerChecksPerDay: 24, appCallsPerDay: 2000,",
            "return intent === \"manage\" ? 0 : intent === \"adopt\" ? 1 : 2;",
            "if (intent === \"scan\" && usage.sinceScanSeconds !== null && usage.sinceScanSeconds < limits.cooldownSeconds) deferrals.push(\"seller-cooldown\"); return deferrals;",
        ],
    );
    let of = |app_calls, checks, calls, since_scan| Used {
        app_calls,
        checks,
        calls,
        since_scan,
    };
    let said = |used: Used| {
        let all = [Intent::Scan, Intent::Review, Intent::Adopt, Intent::Manage];
        let leaves = [2, 2, 1, 0];
        let said = all
            .iter()
            .zip(leaves)
            .map(|(intent, leaves)| deferred(&used, *intent, leaves))
            .map(|limits| limits.first().map_or("", |limit| limit.as_str()));
        said.collect::<Vec<_>>().join(" ")
    };
    assert_eq!(said(of(1967, 0, 0, None)), "   ");
    assert_eq!(said(of(1968, 0, 0, Some(1.0))), ["app-daily"; 4].join(" "));
    assert_eq!(said(of(0, 1, 33, Some(119.9))), "seller-cooldown   ");
    assert_eq!(said(of(0, 1, 33, Some(120.0))), "   ");
    // Ten calls for each of the 24, less the worst case of those that are left for later.
    assert_eq!(said(of(0, 93, 173, None)), "   ");
    assert_eq!(said(of(0, 94, 173, None)), "seller-daily seller-daily  ");
    assert_eq!(
        said(of(0, 95, 173, None)),
        "seller-daily seller-daily seller-daily "
    );
    assert_eq!(said(of(0, 96, 173, None)), ["seller-daily"; 4].join(" "));
    assert_eq!(said(of(0, 22, 174, None)), "seller-daily seller-daily  ");
    assert_eq!(
        said(of(0, 23, 207, None)),
        "seller-daily seller-daily seller-daily "
    );
    assert_eq!(said(of(0, 24, 240, None)), ["seller-daily"; 4].join(" "));
    // All that refuse one count for when it can begin, in the order in which one of them is named.
    let all = of(1968, 23, 240, Some(1.0));
    let (app, seller, cooldown) = (Limit::App, Limit::Seller, Limit::Cooldown);
    assert_eq!(deferred(&all, Intent::Scan, 2), [app, seller, cooldown]);
    assert_eq!(deferred(&all, Intent::Adopt, 1), [app, seller]);
    assert_eq!(deferred(&all, Intent::Manage, 0), [app]);
    let few = of(1968, 1, 33, Some(1.0));
    assert_eq!(deferred(&few, Intent::Scan, 2), [app, cooldown]);
}

#[test]
fn stock_scans_and_links_are_read_with_the_incumbents_statements() {
    let stock = STOCK
        .replace("$3::text::jsonb", "$3::jsonb")
        .replace(r"'\s'", r"'\\s'");
    found(MATCHES_TS, &[&stock, HEAD, LINK_VERSION]);
}

#[test]
fn new_listings_are_kept_with_the_incumbents_statements() {
    // The lease is made in the statement here, and is no parameter of it.
    let claim = flat(listings::CLAIM)
        .replace("claim AS (SELECT gen_random_uuid() AS lease), ", "")
        .replace("$3", "$4")
        .replace("$2", "$3")
        .replace("$1", "$2")
        .replace(",claim.lease::text AS lease", "")
        .replace(",lease FROM taken", " FROM taken")
        .replace("lease_id=claim.lease", "lease_id=$1")
        .replace("FROM due,claim", "FROM due");
    let lease = |sql: &str| sql.replace("$3::text::uuid", "$3");
    found(
        LISTINGS_TS,
        &[
            &claim,
            &lease(listings::START),
            &lease(REFUSE),
            &lease(POSTPONE),
            &lease(AWAIT),
            &POSTPONE_ALL.replace("$2::text::uuid", "$2"),
            &lease(DROP),
            CHECK,
            LISTED,
            &REMEMBER.replace("$2::text::jsonb", "$2::jsonb"),
            FACTS,
        ],
    );
    found(ORDERS_TS, &[READS, sales::START, SETTLED, END]);
}

#[test]
fn the_limits_are_the_incumbents() {
    found(
        CHECKING_TS,
        &[
            "if (job.restarts >= 3) throw new EbaySetupError(\"inventory-changing\");",
            "if (job.remainingMs <= 0) throw new EbaySetupError(\"check-timeout\");",
            "if (job.attempts > 3) throw new EbaySetupError(\"incomplete\");",
            "AbortSignal.timeout(Math.min(60000, job.remainingMs))",
            "AbortSignal.timeout(moveRequestMs)",
            "const moveRequestMs = 45_000;",
            "const settleSeconds = 10;",
            "if (open.length && move.looks < maximumLooks) {",
            "streamId: \"channels.ebay-listing-check-\" + job.lease,",
            "\"channels.ebay-listing-scan-\" + binding.binding_id",
        ],
    );
    found(
        SENDING_TS,
        &[
            "const maximumAttempts = 12;",
            "const setupWaitSeconds = 600;",
            "const parallelListings = 5;",
            "const startForMs = 45_000;",
            "{ rows: 100, leaseSeconds: 300 }",
            "Math.min(30 * 2 ** row.attempts, 1800)",
            "postponeConnection(deps.db, claim, 120)",
        ],
    );
    found(
        JOBS_TS,
        &["workflowName: \"channels.ebay-listing-checks\", laneCount: 1,"],
    );
    assert_eq!([1, 5, 6, 12].map(backoff), [60.0, 960.0, 1800.0, 1800.0]);
    found(MOVE_TS, &["export const maximumLooks = 3;"]);
    assert_eq!((MOVING, WAIT, LOOKS), (Duration::from_secs(45), 10, 3));
    let schedule = ListingChecks::SCHEDULE;
    assert!(schedule.valid());
}

#[test]
fn what_ebay_is_asked_ends_with_time_left_to_record_it() {
    let pass = ListingChecks::SCHEDULE.pass_timeout;
    let recording = Duration::from_secs(5);
    // The host ends any pass at 75 seconds.
    assert!(pass <= Duration::from_secs(70));
    assert!(READ + recording <= pass);
    // What is done before eBay is asked to move listings has this long at least.
    assert!(MOVING + Duration::from_secs(20) <= MOVED);
    assert!(MOVED + recording <= pass);
    assert!(LEAST + recording < MOVING);
    // What eBay has of a listing's SKU, its item and its offer, and then its sale.
    assert!(STARTED + 3 * CALLING + recording <= pass);
    assert!(PUBLISHED + CALLING + recording <= pass);
}

#[test]
fn what_a_check_stands_on_is_stored_as_the_incumbent_writes_it() {
    found(
        CHECKING_TS,
        &["JSON.stringify([scope, rowId, current.version, census, version])"],
    );
    let scope = Scope {
        connection_id: "conn".into(),
        binding_id: "seller".into(),
        setup_generation: 2,
        writable: true,
    };
    let stored = |scan: &str| {
        let scope =
            r#"{"connectionId":"conn","bindingId":"seller","setupGeneration":2,"writable":true}"#;
        Ok(format!(r#"[{scope},"row","7",true,{scan}]"#))
    };
    assert_eq!(fence(&scope, "row", 7, true, Some(12)), stored("\"12\""));
    // An array has null where the incumbent's version is undefined.
    assert_eq!(fence(&scope, "row", 7, true, None), stored("null"));
}

#[test]
fn a_scan_is_committed_with_the_incumbents_members() {
    let names = |scan: Value| -> Vec<String> {
        let mut names: Vec<_> = scan.as_object().unwrap().keys().cloned().collect();
        names.sort_unstable();
        names
    };
    let mut scan = nothing_found();
    let known = [
        "assigned",
        "bindingId",
        "connectionId",
        "dismissed",
        "heldItems",
        "heldProducts",
        "legacy",
        "proof",
        "setupGeneration",
        "unidentified",
    ];
    assert_eq!(names(serde_json::to_value(&scan).unwrap()), known);
    scan.adopted.push("123".into());
    assert_eq!(names(serde_json::to_value(&scan).unwrap())[0], "adopted");
}

#[test]
fn a_request_is_done_in_the_name_it_was_stored_with() {
    let stored = json!({
        "tenantId": "tnt",
        "audit": { "performedByUserId": "usr", "forAccountId": "acc" },
    });
    let read = context(&stored).unwrap();
    let audit = &read.audit;
    let said = [
        &audit.tenant_id,
        &audit.performed_by_user_id,
        &audit.for_account_id,
    ];
    assert_eq!(said, ["tnt", "usr", "acc"]);
    for unreadable in [
        json!(null),
        json!({ "tenantId": "tnt" }),
        json!({ "tenantId": "tnt", "audit": { "performedByUserId": "usr" } }),
        json!({ "tenantId": 7, "audit": stored["audit"] }),
    ] {
        assert!(context(&unreadable).is_none(), "{unreadable}");
    }
}

#[test]
fn a_sellers_places_name_both_locations() {
    let place = |storage: &str, id: &str| Pair {
        storage: storage.into(),
        location: Chosen {
            id: id.into(),
            fingerprint: "secret".into(),
        },
    };
    let setup = Selection {
        connection: "conn".into(),
        generation: 1,
        policies: Vec::new(),
        locations: vec![place("storage-1", "store"), place("storage-2", "store")],
    };
    let read: Value = serde_json::from_str(&places(&setup)).unwrap();
    let pair =
        |storage: &str| json!({ "merchantLocationKey": "store", "storageLocationId": storage });
    assert_eq!(read, json!([pair("storage-1"), pair("storage-2")]));
}
