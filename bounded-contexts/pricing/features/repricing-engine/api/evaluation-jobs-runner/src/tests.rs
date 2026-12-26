//! What a round makes of its listings, without a database.
use crate::{
    policy::Policy,
    round::{
        Evaluated, Job, MOST_BYTES, Market, Outcome, Pause, Plan, State, Step, Turn, direction,
        parts, plans, sellers, turn,
    },
};
use chase_sets_marketplace_listing_command_runner::{Decision, engine::Least};
use chase_sets_pricing_repricing_round_planner::{self as planner, Document, Round, plan_round};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

const RUNTIME_TS: &str = include_str!("../../runtime.ts");
const QUERIES_TS: &str = include_str!("../../../read-model/queries.ts");
const LEASE_TS: &str =
    include_str!("../../../../../../../infrastructure/event-core-postgres/row-lease.ts");

const NOW: &str = "2030-01-15T10:00:00.000Z";
/// `NOW` in milliseconds.
const NOW_MS: i64 = 1_894_701_600_000;
const HOUR: i64 = 3_600_000;
const DAY: &str = "2030-01-15";

fn job() -> Job {
    Job::read(&json!({
        "catalogItemId": "cat_1",
        "productId": "cat_1::",
        "trigger": {
            "kind": "market-price-estimated",
            "eventId": "evt 1/\u{e9}",
            "signalVersion": "3",
            "occurredAt": "2030-01-15T09:59:58.500Z",
        },
    }))
    .unwrap()
}

/// A listing at 10.00 whose policy prices it by its market, or leaves it to `terminal`
/// where `anchor` has no evidence.
fn listing(id: &str, policy: &str, anchor: &str, terminal: &str) -> Value {
    json!({
        "listingId": id,
        "sellerAccountId": format!("acc_{policy}"),
        "catalogItemId": "cat_1",
        "productId": "cat_1::",
        "priceAmount": "10.00",
        "priceCurrencyCode": "USD",
        "quantityCap": 2,
        "listingVersion": 4,
        "listingStatus": "active",
        "pauseReason": null,
        "categoryIds": [],
        "grading": null,
        "createdAt": null,
        "costBasisAmount": null,
        "costBasisCurrencyCode": null,
        "policyId": policy,
        "policyRevision": "2030-01-02 03:04:05.678901+00",
        "rules": [{
            "conditions": [],
            "directive": {
                "currencyCode": "USD",
                "anchorChain": [{ "source": anchor }],
                "guardrails": [],
                "offset": { "mode": "absolute", "amount": "0.00" },
                "floor": { "mode": "absolute", "amount": "1.00" },
                "ceiling": null,
                "tolerance": { "mode": "percent", "percent": 1.5 },
                "rounding": { "mode": "none" },
                "maxMovePercent": null,
                "terminal": { "kind": terminal },
            },
        }],
        "maxChangesPerDay": 5,
        "economics": null,
    })
}

fn with(mut value: Value, changes: Value) -> Value {
    let fields = value.as_object_mut().unwrap();
    fields.extend(changes.as_object().unwrap().clone());
    value
}

/// The plans of a round whose market is at 12.00.
fn planned(listings: Vec<Value>) -> Vec<Plan> {
    let round = Document::<Round>::new(json!({
        "listings": listings,
        "competingAsks": [],
        "marketEstimate": {
            "amount": "12.00", "currencyCode": "USD", "freshUntil": "2030-01-16T00:00:00.000Z",
        },
        "recentSales": [],
        "demandCurve": null,
    }))
    .unwrap();
    let policy = planner::Policy {
        hard_ask_outlier_price_ratio: 10.0,
    };
    let evaluations = plan_round(&round, NOW, &policy).unwrap().evaluations;
    plans(&job(), &round, evaluations).unwrap()
}

/// One policy's: a listing it prices, and one it pauses.
fn plan() -> Plan {
    let listings = vec![
        listing("lst_2", "rpp_1", "market-estimate", "hold"),
        listing("lst_1", "rpp_1", "last-sold", "pause"),
    ];
    let mut plans = planned(listings);
    assert_eq!(plans.len(), 1);
    plans.remove(0)
}

fn evaluated(plan: &Plan, frozen: Option<&str>) -> Evaluated {
    let at = "2030-01-15T10:00:01.000Z";
    let market = Market::default();
    plan.evaluated(&job(), &market, frozen, at).unwrap()
}

/// What the trace of a listing says became of it.
fn said(plan: &Plan, place: usize, frozen: Option<&str>) -> (String, Option<String>) {
    let payload = evaluated(plan, frozen).payloads(None).remove(0);
    let trace = &payload["listings"][place];
    let text = |name: &str| trace[name].as_str().map(str::to_owned);
    (text("outcome").unwrap(), text("skipReason"))
}

#[test]
fn the_policy_is_read_within_its_bounds() {
    let launch = json!({
        "productRoundCooldownMinutes": 30, "pauseResumeStableHours": 12,
        "repauseCooldownHours": 1, "lastSoldFreshForDays": 30, "shippingBasketHistoryDays": 90,
        "hardAskOutlierPriceRatio": 10, "spiralBreakerRounds": 3,
        "spiralBreakerFreezeMinutes": 120,
    });
    assert_eq!(Policy::decode(&launch), Some(Policy::LAUNCH));
    let mut early = launch.clone();
    for name in [
        "shippingBasketHistoryDays",
        "spiralBreakerRounds",
        "spiralBreakerFreezeMinutes",
    ] {
        early.as_object_mut().unwrap().remove(name);
    }
    assert_eq!(Policy::decode(&early), Some(Policy::LAUNCH));
    for refused in [
        json!({ "productRoundCooldownMinutes": 14 }),
        json!({ "pauseResumeStableHours": 73 }),
        json!({ "repauseCooldownHours": -1 }),
        json!({ "lastSoldFreshForDays": 0 }),
        json!({ "shippingBasketHistoryDays": 1.5 }),
        json!({ "hardAskOutlierPriceRatio": "ten" }),
        json!({ "spiralBreakerRounds": 2.5 }),
        json!({ "spiralBreakerFreezeMinutes": 1441 }),
    ] {
        assert_eq!(Policy::decode(&with(launch.clone(), refused)), None);
    }
    assert_eq!(Policy::decode(&json!([])), None);
}

#[test]
fn a_rounds_names_are_the_incumbents() {
    let job = job();
    assert_eq!(
        job.lease(),
        r#"["pricing:product-round","cat_1","cat_1::"]"#
    );
    assert_eq!(plan().evaluation, "evt%201%2F%C3%A9:rpp_1:1893553445678");
    assert_eq!(
        plan().stream(),
        "pricing.repricing-evaluation-evt%201%2F%C3%A9:rpp_1:1893553445678"
    );
    assert_eq!(
        job.price_key("lst_1").as_str(),
        "repricing:evt%201%2F%C3%A9:cat_1%3A%3A:lst_1:price"
    );
    assert_eq!(
        job.key("lst_1", "pause").as_str(),
        "a96df9c1d5d201958116eead02b246f56b8c39a8193229f3f61d25773a21aef2"
    );
    let mut long = job;
    long.product = "x".repeat(480);
    assert_eq!(
        long.price_key("lst_1").as_str(),
        "repricing:sha256:edcd68d1fb23898e1a4158761cb5a19944f30a549089b30b33da274b40956bf6"
    );
}

#[test]
fn a_payload_without_a_time_plans_no_round() {
    let payload = json!({
        "catalogItemId": "cat_1", "productId": "cat_1::",
        "trigger": { "eventId": "evt_1", "occurredAt": "soon" },
    });
    assert_eq!(Job::read(&payload), None);
    assert_eq!(Job::read(&json!({})), None);
}

#[test]
fn a_pause_and_its_end_wait_their_times() {
    let policy = Policy::LAUNCH;
    let plan = plan();
    let [priced, paused] = plan.lines.as_slice() else {
        panic!("{plan:?}");
    };
    let gate = |line: &crate::round::Line, status: &str, pause: Pause| {
        let mut line = line.clone();
        line.planned.status = status.into();
        line.gate(pause, NOW_MS, &policy)
    };
    let since = |hours: i64| Some(NOW_MS - hours * HOUR);
    let none = Pause::default();
    let resumed = |at| Pause {
        resumed: at,
        ..none
    };
    let waits = |at| Pause {
        input_since: at,
        ..none
    };
    assert_eq!(gate(paused, "active", none), Step::Pause);
    assert_eq!(gate(paused, "paused", none), Step::Reset);
    assert_eq!(gate(paused, "active", resumed(since(1))), Step::Pause);
    let soon = resumed(Some(NOW_MS - HOUR + 1));
    assert_eq!(gate(paused, "active", soon), Step::Cooling);
    assert_eq!(gate(paused, "paused", soon), Step::Reset);
    assert_eq!(gate(priced, "active", none), Step::Price);
    assert_eq!(gate(priced, "paused", none), Step::Wait { first: true });
    let early = waits(Some(NOW_MS - 12 * HOUR + 1));
    assert_eq!(gate(priced, "paused", early), Step::Wait { first: false });
    assert_eq!(gate(priced, "paused", waits(since(12))), Step::Resume);
}

#[test]
fn a_listing_is_asked_for_its_price_only_where_it_may_change() {
    let mut plan = plan();
    assert_eq!(plan.priced(), [0]);
    assert_eq!(plan.lines[0].reprice(), Ok(None));
    plan.allow(1);
    let asked = plan.lines[0].reprice().unwrap().unwrap();
    assert_eq!(asked.price.listing, "lst_2");
    assert_eq!((&*asked.price.amount, &*asked.from), ("12.00", "10.00"));
    assert_eq!(asked.least, Least::Share(150));
    plan.lines[0].step = Step::Wait { first: false };
    assert_eq!(plan.lines[0].reprice(), Ok(None));
    plan.lines[0].step = Step::Resume;
    plan.lines[0].currency = None;
    assert_eq!(plan.lines[0].reprice(), Ok(None));
    // The one to pause has no price.
    assert_eq!(plan.lines[1].reprice(), Ok(None));
}

#[test]
fn a_change_reserved_before_is_not_reserved_again() {
    let of = |id: &str| listing(id, "rpp_1", "market-estimate", "hold");
    let mut plan = planned(vec![of("lst_3"), of("lst_1"), of("lst_2")]).remove(0);
    let id = plan.evaluation.clone();
    plan.hold(&json!({}), DAY);
    assert_eq!(plan.missing(), [1, 2, 0]);
    let first = plan.reserved(&json!({}), DAY, 2);
    assert_eq!(
        first,
        json!({ "day": DAY, "listingIds": ["lst_1", "lst_2"] })
    );

    let saved = json!({ id: first });
    plan.hold(&saved, DAY);
    assert_eq!(plan.missing(), [0]);
    plan.allow(0);
    let asks = |plan: &Plan| {
        let asked = plan.lines.iter().map(|line| line.reprice().unwrap());
        asked.map(|asked| asked.is_some()).collect::<Vec<_>>()
    };
    assert_eq!(asks(&plan), [false, true, true]);
    let all = plan.reserved(&saved, DAY, 1);
    assert_eq!(all["listingIds"], json!(["lst_1", "lst_2", "lst_3"]));
    // Those of another day are not of this one's budget.
    plan.hold(&saved, "2030-01-16");
    assert_eq!(plan.missing().len(), 3);
    assert_eq!(asks(&plan), [false, false, false]);

    // What was held before stays used, whatever came of it.
    plan.hold(&saved, DAY);
    plan.allow(1);
    assert_eq!(evaluated(&plan, None).unused, 1);
    plan.lines[0].outcome = Some(Outcome::Applied);
    assert_eq!(evaluated(&plan, None).unused, 0);
}

#[test]
fn a_trace_says_what_became_of_its_listing() {
    let plan = plan();
    let priced = |step, outcome| {
        let mut plan = plan.clone();
        plan.allow(1);
        (plan.lines[0].step, plan.lines[0].outcome) = (step, outcome);
        said(&plan, 0, None)
    };
    let paused = |step, outcome| {
        let mut plan = plan.clone();
        (plan.lines[1].step, plan.lines[1].outcome) = (step, outcome);
        said(&plan, 1, None)
    };
    let skipped = |why: &str| ("skipped".to_owned(), Some(why.to_owned()));
    let (applied, no_op) = (Some(Outcome::Applied), Some(Outcome::NoOp));
    let (conflict, error) = (Some(Outcome::Conflict), Some(Outcome::Error));
    assert_eq!(priced(Step::Price, applied), ("changed".into(), None));
    assert_eq!(priced(Step::Price, no_op), skipped("domain-no-op"));
    assert_eq!(
        priced(Step::Price, conflict),
        skipped("manual-edit-conflict")
    );
    assert_eq!(priced(Step::Price, error), skipped("command-error"));
    assert_eq!(priced(Step::Price, None), skipped("command-error"));
    let wait = Step::Wait { first: false };
    assert_eq!(priced(wait, None), skipped("resume-hysteresis"));
    assert_eq!(said(&plan, 0, None), skipped("budget-exhausted"));

    let asked = ("pause-requested".to_owned(), Some("terminal-pause".into()));
    assert_eq!(paused(Step::Pause, applied), asked);
    assert_eq!(paused(Step::Reset, None), asked);
    assert_eq!(paused(Step::Cooling, None), skipped("repause-cooldown"));
    assert_eq!(
        paused(Step::Pause, conflict),
        skipped("manual-edit-conflict")
    );
    assert_eq!(paused(Step::Pause, error), skipped("command-error"));

    let mut stopped = plan.clone();
    stopped.stopped = true;
    for place in [0, 1] {
        let why = "policy-precondition-failed";
        assert_eq!(said(&stopped, place, None), skipped(why));
        let frozen = said(&stopped, place, Some(NOW));
        assert_eq!(frozen, skipped("spiral-breaker-frozen"));
    }
}

#[test]
fn an_evaluation_is_recorded_as_the_incumbent_records_it() {
    let mut plan = plan();
    plan.allow(1);
    plan.lines[0].outcome = Some(Outcome::Applied);
    let evaluated = evaluated(&plan, None);
    assert_eq!((evaluated.changed, evaluated.listings()), (1, 2));
    let payload = evaluated.payloads(None).remove(0);
    let listings = payload["listings"].as_array().unwrap();
    let kept = without(payload.clone(), "listings");
    assert_eq!(
        kept,
        json!({
            "schemaVersion": 1,
            "evaluationId": plan.evaluation,
            "policyId": "rpp_1",
            "policyRevision": "2030-01-02 03:04:05.678901+00",
            "sellerAccountId": "acc_rpp_1",
            "catalogItemId": "cat_1",
            "productId": "cat_1::",
            "trigger": {
                "kind": "market-price-estimated", "eventId": "evt 1/\u{e9}",
                "signalVersion": "3", "occurredAt": "2030-01-15T09:59:58.500Z",
            },
            "listingsEvaluated": 2,
            "listingsChanged": 1,
            "listingsSkipped": 1,
            "signalToEvaluationLatencyMs": 2500,
            "evaluatedAt": "2030-01-15T10:00:01.000Z",
        })
    );
    let own = &listings[0];
    assert_eq!(own["quantity"], 2);
    assert_eq!(own["priceCurrencyCode"], "USD");
    for absent in [
        "tolerance",
        "action",
        "marketSource",
        "forecasts",
        "frozenUntil",
    ] {
        assert_eq!(own.get(absent), None, "{absent}");
    }

    let until = "2030-01-15T12:00:00.000Z";
    let froze = evaluated.payloads(Some(until)).remove(0);
    let breaker = json!({ "tripped": true, "frozenUntil": until });
    assert_eq!(froze["spiralBreaker"], breaker);
    for trace in froze["listings"].as_array().unwrap() {
        assert_eq!(trace["frozenUntil"], until);
        let flags = trace["flags"].as_array().unwrap();
        assert_eq!(flags.last(), Some(&json!("spiral-breaker")));
    }
    let frozen = plan.evaluated(&job(), &Market::default(), Some(until), NOW);
    let frozen = frozen.unwrap();
    let breaker = json!({ "tripped": false, "frozenUntil": until });
    assert_eq!(frozen.payloads(None)[0]["spiralBreaker"], breaker);
    assert_eq!(frozen.changed, 0);
}

fn without(mut value: Value, name: &str) -> Value {
    value.as_object_mut().unwrap().remove(name);
    value
}

#[test]
fn the_changes_of_a_round_add_up_to_its_direction() {
    let of = |id: &str, policy: &str, amount: &str| {
        let own = listing(id, policy, "market-estimate", "hold");
        with(own, json!({ "priceAmount": amount }))
    };
    let mut plans = planned(vec![
        of("lst_1", "rpp_1", "10.00"),
        of("lst_2", "rpp_2", "15.00"),
    ]);
    let directions = |plans: &[Plan]| {
        let own: Vec<_> = plans.iter().map(|plan| evaluated(plan, None)).collect();
        assert_eq!(sellers(&own), 2);
        direction(&own)
    };
    assert_eq!(directions(&plans), None);
    for plan in &mut plans {
        plan.allow(1);
    }
    plans[0].lines[0].outcome = Some(Outcome::Applied);
    assert_eq!(directions(&plans), Some("up"));
    plans[1].lines[0].outcome = Some(Outcome::Applied);
    assert_eq!(directions(&plans), Some("down"));
}

#[test]
fn the_breaker_trips_on_the_last_round_of_one_direction() {
    let policy = Policy::LAUNCH;
    let state = |rounds, direction: Option<&str>, frozen| State {
        rounds,
        direction: direction.map(str::to_owned),
        frozen,
        updated: String::new(),
    };
    let up = Some("up");
    let of = |state: State, direction| turn(&state, direction, &policy, NOW_MS).unwrap();
    assert_eq!(of(state(0, None, None), up), Turn::Counted(1));
    assert_eq!(of(state(1, up, None), up), Turn::Counted(2));
    assert_eq!(of(state(2, Some("down"), None), up), Turn::Counted(1));
    assert_eq!(of(state(2, up, None), None), Turn::Counted(0));
    let tripped = Turn::Tripped {
        rounds: 3,
        until: "2030-01-15T12:00:00.000Z".into(),
    };
    assert_eq!(of(state(2, up, None), up), tripped);
    assert_eq!(of(state(2, up, Some(NOW_MS)), up), tripped);
    assert_eq!(of(state(2, up, Some(NOW_MS + 1)), up), Turn::Frozen);
}

#[test]
fn a_command_that_is_not_decided_is_an_error() {
    let done = |no_op| Decision::Succeeded { version: 5, no_op };
    assert_eq!(Outcome::from(&done(false)), Outcome::Applied);
    assert_eq!(Outcome::from(&done(true)), Outcome::NoOp);
    let conflict = Decision::Conflict("It changed.".into());
    assert_eq!(Outcome::from(&conflict), Outcome::Conflict);
    let refused = Decision::Refused("No.".into());
    assert_eq!(Outcome::from(&refused), Outcome::Error);
    assert_eq!(Outcome::from(&Decision::Unknown), Outcome::Error);
}

#[test]
fn an_evaluation_too_long_for_one_event_is_recorded_in_several() {
    let own = |at: usize| json!({ "listingId": format!("lst_{at}"), "outcome": "changed" });
    let listings: Vec<_> = (0..5).map(own).collect();
    let whole = json!({
        "evaluationId": "e", "listingsEvaluated": 5, "listingsChanged": 5,
        "listingsSkipped": 0, "listings": listings,
    });
    assert_eq!(parts(whole.clone(), MOST_BYTES), vec![whole.clone()]);
    let parts = parts(whole, 200);
    assert!(parts.len() > 1);
    let mut together = Vec::new();
    for (at, part) in parts.iter().enumerate() {
        assert!(js::stringify(part).len() <= 200, "{part}");
        let id = match at {
            0 => "e".to_owned(),
            _ => format!("e:{}", at + 1),
        };
        assert_eq!(part["evaluationId"], id);
        let own = part["listings"].as_array().unwrap();
        assert_eq!(part["listingsChanged"], own.len());
        together.extend(own.clone());
    }
    assert_eq!(together, listings);
}

fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

fn from<'a>(source: &'a str, start: &str) -> &'a str {
    &source[source.find(start).unwrap_or_else(|| panic!("no {start}"))..]
}

fn between<'a>(source: &'a str, start: &str, to: &str) -> &'a str {
    let rest = from(source, start);
    &rest[..rest.find(to).unwrap_or_else(|| panic!("no {to}"))]
}

/// What the TypeScript job runs, by length and hash. A change to any of these
/// must be read against this port before its pin moves. The planner, the round
/// inputs and Marketplace's commands pin their own.
#[test]
fn the_incumbent_sources_are_the_ones_ported() {
    for (name, text, length, hash) in [
        (
            "job",
            between(
                RUNTIME_TS,
                "  const processNextEvaluationJob: ",
                "\n  return {\n    ...createRepricingDryRunServices(",
            ),
            3837,
            0x7ba5_5b2c_a40b_c626,
        ),
        (
            "round",
            from(RUNTIME_TS, "// The admitted round renews its product lease"),
            32506,
            0xac12_a500_805f_f6b2,
        ),
        (
            "parts",
            include_str!("../../../domain/evaluation-parts.ts"),
            2129,
            0x13f1_5489_081b_decd,
        ),
        (
            "policy",
            include_str!("../../../domain/policy.ts"),
            3525,
            0xe0a4_25f1_02a0_f5f6,
        ),
        (
            "budget",
            include_str!("../../../read-model/daily-change-budget.ts"),
            1571,
            0xd816_1d2e_a680_2278,
        ),
        (
            "product round",
            include_str!("../../../read-model/product-round-state.ts"),
            6130,
            0x58c9_0f31_3203_c97a,
        ),
        (
            "active revision",
            from(
                QUERIES_TS,
                "export async function isRepricingPolicyRevisionActive(",
            ),
            1003,
            0xea08_9e50_6e7d_f590,
        ),
        (
            "expected sales",
            between(
                include_str!("../../../../forecast-ledger/read-model/queries.ts"),
                "/** A year of weeks before",
                "export async function insertForecastLedgerEntries(",
            ),
            1252,
            0xf44f_72ed_8e63_898d,
        ),
        (
            "lease acquire",
            between(
                LEASE_TS,
                "async function acquire(",
                "const transactionCommit",
            ),
            1589,
            0x1050_0fbd_1ef0_2d93,
        ),
        (
            "lease hold",
            from(LEASE_TS, "async function hold<T>("),
            5145,
            0x7b48_a4ec_7ec2_59f0,
        ),
        (
            "trace",
            from(
                include_str!("../../../domain/round.ts"),
                "/**\n * Records the listing beside its evaluation",
            ),
            1471,
            0xcb7b_d143_4c51_6fe4,
        ),
    ] {
        assert_eq!((text.len(), fnv(text)), (length, hash), "{name}");
    }
}
