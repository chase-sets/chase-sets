use catalog_scope_sync_count_quote::{
    AllocationRow, CurrentCountReads, LatestDebit, OnePieceCardPlanningTarget,
    OnePieceCardScopeKind, OptionCacheQuery, OptionCacheRow, PREPARATION_ALLOCATIONS_SQL,
    PREPARATION_DEBITS_SQL, PreparationAllocationsQuery, PreparationDebitRow,
    PreparationDebitsQuery, PreparationReads, RetainedDebitQuery, RetainedOnePieceCardPlan,
    RetainedPlanningError, USAGE_AUTHORITY_SQL, USAGE_AUTHORITY_UPSERT_SQL, USAGE_HISTORY_SQL,
    USAGE_TOTALS_SQL, UsageAuthorityQuery, UsageAuthorityReads, UsageAuthorityRow,
    UsageHistoryQuery, UsageHistoryRow, UsageTotals, UsageTotalsQuery, read_preparation_quote,
    read_retained_one_piece_card_plan,
};

use super::*;

const AT: &str = "1970-01-01T00:45:00.000Z";
const AFTER_DEBITS: &str = "1970-01-01T00:45:01.000Z";
const DEBIT_ID: &str = "00000000-0000-4000-8000-000000000002";
const NULL_HASH: &str = "74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b";
/// An authority holding only a failed read: the shared "failure only" view.
const CLOSED_EMPTY_HASH: &str = "954c1f6ed6e051755d07181ab5be51a3c78b76ecec73e6747880119a31c76712";
const EMPTY_HASH: &str = "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945";
const EMPTY_AUTHORITY: &str = r#"{"period":null,"resetsAt":null,"allowance":null,"remaining":null,"consumed":null,"overage":0,"checkedAt":null,"failedAt":null}"#;

struct Prep {
    reads: Reads,
    /// One retained usage row after an empty summary; none means no summary.
    usage: Option<Box<RawValue>>,
    totals: Option<UsageTotals>,
    recent: Vec<AllocationRow>,
    held: Vec<AllocationRow>,
    debits: Vec<PreparationDebitRow>,
    since: Vec<Option<i64>>,
    current_count: Option<Box<RawValue>>,
}

impl Default for Prep {
    fn default() -> Self {
        Self {
            reads: fixture(vec![], 0),
            usage: None,
            totals: Some(UsageTotals {
                debits: 0,
                reserved: 0,
            }),
            recent: vec![],
            held: vec![],
            debits: vec![],
            since: vec![],
            current_count: None,
        }
    }
}

const CARD_AT_MS: i64 = 2_700_000;
// Calculated by the incumbent's scrydexCountQuery and countQueryKey.
const CARD_KEY: &str = "319f3a122fc09d7e96bc77b07376b742658adcf82b9cc3ca77e72ca56da68722";
const CARD_FINGERPRINT: &str = "35ccb96c7d80eb99a341f965a7be20997dc3a83c1e6a3ff98a74f3fe7652f6ed";
const CARD_TARGET: OnePieceCardPlanningTarget<'static> = OnePieceCardPlanningTarget {
    scope_record_id: "owned-scope",
    scope_kind: OnePieceCardScopeKind::Set,
    profile_key: "one-piece-single-card",
    profile_version: "version-3",
    mapping_id: "accepted-mapping",
    mapping_version: "version-2",
    provider_set: "OP01",
    language_code: "en",
};

impl CurrentCountReads for Prep {
    type Error = &'static str;

    async fn retained_option_cache(
        &mut self,
        _: OptionCacheQuery,
    ) -> Result<Option<OptionCacheRow>, Self::Error> {
        self.reads.calls.push("card-cache");
        Ok(None)
    }

    async fn retained_latest_debit(
        &mut self,
        query: RetainedDebitQuery<'_>,
    ) -> Result<LatestObservation, Self::Error> {
        self.reads.calls.push("card-count");
        assert_eq!(query.bindings(), [SLOT, CARD_KEY]);
        Ok(LatestObservation {
            read_at_ms: CARD_AT_MS,
            debit: Some(LatestDebit {
                event_id: DEBIT_ID.to_owned(),
                result: self.current_count.take(),
            }),
        })
    }
}

fn card_evidence() -> Value {
    json!({
        "outcome":"complete",
        "evidence": {
            "query": {
                "environment":"staging","accountRevision":"synthetic","providerKey":"scrydex",
                "productDomain":"one-piece","profileKey":"one-piece-single-card","profileVersion":"version-3",
                "unitKey":"scrydex:one-piece:single-card:source-observation-import","kind":"cards",
                "languageCode":"en","parentValue":"OP01","requestFingerprint":CARD_FINGERPRINT,
            },
            "validationKind":"page-1-count","sourceId":DEBIT_ID,
            "totalCount":51,"pageSize":25,"returnedPage":1,"returnedItemCount":25,
            "observedAt":"1970-01-01T00:40:00.000Z","expiresAt":"1970-01-01T00:55:00.000Z",
        },
    })
}

fn card_reads() -> Prep {
    let mut usage = usage();
    usage["observedAt"] = json!("1970-01-01T00:31:00.000Z");
    Prep {
        usage: Some(raw(usage)),
        totals: Some(UsageTotals {
            debits: 15,
            reserved: 11,
        }),
        recent: vec![allocation(5, 1, AT, None)],
        current_count: Some(raw(card_evidence())),
        ..Prep::default()
    }
}

fn plan_card(
    reads: &mut Prep,
    target: OnePieceCardPlanningTarget<'static>,
    final_ms: i64,
) -> Result<Option<RetainedOnePieceCardPlan<'static>>, RetainedPlanningError<&'static str>> {
    let calls = std::cell::Cell::new(0);
    match pin!(read_retained_one_piece_card_plan(
        reads,
        "staging",
        "synthetic",
        target,
        || {
            let next = calls.get() + 1;
            calls.set(next);
            if next > 2 { final_ms } else { CARD_AT_MS }
        }
    ))
    .poll(&mut Context::from_waker(Waker::noop()))
    {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("the in-memory receiver does not suspend"),
    }
}

#[test]
fn card_planning_binds_the_owned_current_count_and_consumes_only_retained_selects() {
    let mut reads = card_reads();
    let plan = plan_card(&mut reads, CARD_TARGET, CARD_AT_MS)
        .unwrap()
        .unwrap();
    assert_eq!(plan.target, CARD_TARGET);
    assert_eq!(plan.count_source, card_evidence()["evidence"]);
    assert_eq!(plan.estimated_request_count, 3);
    assert_eq!(plan.observed_at_ms, 2_400_000);
    assert_eq!(plan.expires_at_ms, 2_760_000);
    assert_eq!(reads.since, [Some(60_000)]);
    assert_eq!(
        reads.reads.calls,
        [
            "usage",
            "usage-history",
            "totals",
            "recent",
            "card-cache",
            "card-count"
        ]
    );
}

#[test]
fn card_planning_refuses_foreign_missing_or_outdated_evidence_and_low_headroom() {
    let mut foreign_count = card_evidence();
    foreign_count["evidence"]["query"]["accountRevision"] = json!("another-account");
    let mut stale = card_evidence();
    stale["evidence"]["expiresAt"] = json!("1970-01-01T00:44:59.999Z");
    for result in [Some(foreign_count), Some(stale), None] {
        let mut reads = card_reads();
        reads.current_count = result.map(raw);
        assert!(
            plan_card(&mut reads, CARD_TARGET, CARD_AT_MS)
                .unwrap()
                .is_none()
        );
    }

    let mut low = card_reads();
    low.totals.as_mut().unwrap().reserved += 1;
    assert!(
        plan_card(&mut low, CARD_TARGET, CARD_AT_MS)
            .unwrap()
            .is_none()
    );

    let mut late = card_reads();
    assert!(
        plan_card(&mut late, CARD_TARGET, 2_760_000)
            .unwrap()
            .is_none()
    );

    let mut failed_usage = usage();
    failed_usage["attemptState"] = json!("unavailable");
    let mut failed = card_reads();
    failed.usage = Some(raw(failed_usage));
    assert!(
        plan_card(&mut failed, CARD_TARGET, CARD_AT_MS)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        failed.reads.calls,
        ["usage", "usage-history", "totals", "recent"]
    );

    let mut invalid = card_reads();
    let target = OnePieceCardPlanningTarget {
        mapping_id: "",
        ..CARD_TARGET
    };
    assert_eq!(
        plan_card(&mut invalid, target, CARD_AT_MS),
        Err(RetainedPlanningError::InvalidTarget)
    );
    assert!(invalid.reads.calls.is_empty());
}

impl RetainedQuoteReads for Prep {
    type Error = &'static str;

    async fn stored_quote(
        &mut self,
        query: StoredQuoteQuery<'_>,
    ) -> Result<Option<Box<RawValue>>, Self::Error> {
        self.reads.stored_quote(query).await
    }
    async fn historical_results(
        &mut self,
        query: HistoricalResultsQuery<'_>,
    ) -> Result<Vec<HistoricalResult>, Self::Error> {
        self.reads.historical_results(query).await
    }
    async fn latest_debits(
        &mut self,
        queries: &[LatestDebitQuery<'_>],
    ) -> Result<Vec<LatestObservation>, Self::Error> {
        self.reads.latest_debits(queries).await
    }
    async fn quote_state(
        &mut self,
        query: QuoteStateQuery<'_>,
    ) -> Result<Option<QuoteStateRow>, Self::Error> {
        self.reads.quote_state(query).await
    }
}

impl UsageAuthorityReads<&'static str> for Prep {
    async fn usage_authority_row(
        &mut self,
        query: UsageAuthorityQuery<'_>,
    ) -> Result<Option<UsageAuthorityRow>, &'static str> {
        self.reads.calls.push("usage");
        assert_eq!(query.bindings(), [SLOT]);
        Ok(self.usage.as_ref().map(|_| UsageAuthorityRow {
            payload: RawValue::from_string(EMPTY_AUTHORITY.to_owned()).unwrap(),
            folded_through: "0".to_owned(),
        }))
    }
    async fn usage_history_after(
        &mut self,
        query: UsageHistoryQuery<'_>,
    ) -> Result<Vec<UsageHistoryRow>, &'static str> {
        self.reads.calls.push("usage-history");
        assert_eq!(query.bindings(), [SLOT, "0"]);
        Ok(self
            .usage
            .take()
            .map(|payload| UsageHistoryRow {
                history_position: "1".to_owned(),
                payload,
                recorded_at: "1970-01-01T00:30:00.000Z".to_owned(),
            })
            .into_iter()
            .collect())
    }
}

impl PreparationReads for Prep {
    async fn usage_totals(
        &mut self,
        query: UsageTotalsQuery<'_>,
    ) -> Result<Option<UsageTotals>, Self::Error> {
        self.reads.calls.push("totals");
        let (slot, since) = query.bindings();
        assert_eq!(slot, SLOT);
        self.since.push(since);
        Ok(self.totals.take())
    }
    async fn allocations(
        &mut self,
        query: PreparationAllocationsQuery<'_>,
    ) -> Result<Vec<AllocationRow>, Self::Error> {
        let (slot, quote, since) = query.bindings();
        assert_eq!(slot, SLOT);
        if quote.is_some() {
            assert_eq!((quote, since), (Some(ID), None));
            self.reads.calls.push("held");
            Ok(std::mem::take(&mut self.held))
        } else {
            assert_eq!(since, Some(900_000));
            self.reads.calls.push("recent");
            Ok(std::mem::take(&mut self.recent))
        }
    }
    async fn quote_debits(
        &mut self,
        query: PreparationDebitsQuery<'_>,
    ) -> Result<Vec<PreparationDebitRow>, Self::Error> {
        self.reads.calls.push("debits");
        assert_eq!(query.bindings(), (SLOT, ID, 10_001));
        Ok(std::mem::take(&mut self.debits))
    }
}

fn prepare(
    reads: &mut Prep,
    environment: &str,
) -> Result<Value, ReadRetainedQuoteError<&'static str>> {
    let slot = CountAccountSlot::from_configuration(environment, "synthetic");
    let owner = owner();
    let mut clocks = [AT, AFTER_DEBITS].into_iter();
    let mut call = pin!(read_preparation_quote(
        reads,
        &slot,
        &owner,
        QuoteId::parse(ID).unwrap(),
        || { clocks.next().expect("two clock reads at most").to_owned() }
    ));
    let Poll::Ready(result) = Future::poll(call.as_mut(), &mut Context::from_waker(Waker::noop()))
    else {
        panic!("the in-memory receiver does not suspend");
    };
    result.map(|value| from_str(value.get()).unwrap())
}

fn usage() -> Value {
    json!({
        "remainingCredits": 33, "totalCredits": 100, "observedAt": "1970-01-01T01:30:00+01:00",
        "attemptState": "checked",
        "billingPeriod": {"startsAt":"1970-01-01T00:00:00Z","endsAt":"1970-02-01T00:00:00Z","overageCreditsConsumed":0}
    })
}

fn allocation(planned: u64, converted: u64, expires: &str, ended: Option<&str>) -> AllocationRow {
    AllocationRow {
        quote_id: Some(ID.to_owned()),
        payload: raw(json!({
            "schemaVersion":"catalog-count-quote-allocation/v1","admission":"whole-quote",
            "plannedCredits": planned, "quoteFingerprint":"a".repeat(64),
            "authorityFingerprint":"authority","expiresAt":expires
        })),
        converted,
        recorded_at: "1970-01-01T00:30:00.000Z".to_owned(),
        ended_at: ended.map(str::to_owned),
    }
}

fn debit(result: Option<Value>) -> PreparationDebitRow {
    PreparationDebitRow {
        event_id: DEBIT_ID.to_owned(),
        scope_record_id: Some("scope".to_owned()),
        count_kind: Some("cards".to_owned()),
        query_key: Some(QUERY_KEY.to_owned()),
        payload: raw(json!({"credits":1,"query":query()})),
        recorded_at: "1970-01-01T00:30:00.000Z".to_owned(),
        result: result.map(raw),
    }
}

#[test]
fn ledger_statements_match_the_incumbent_sql() {
    let incumbent = include_str!("../../../../read-model/count-store.ts");
    let normalize = |sql: &str| sql.split_whitespace().collect::<Vec<_>>().join(" ");
    let incumbent = normalize(incumbent);
    for sql in [
        USAGE_AUTHORITY_SQL,
        USAGE_HISTORY_SQL,
        USAGE_TOTALS_SQL,
        PREPARATION_ALLOCATIONS_SQL,
        PREPARATION_DEBITS_SQL,
    ] {
        assert!(sql.starts_with("SELECT"));
        assert!(incumbent.contains(&normalize(sql)), "{sql}");
    }
    assert!(
        USAGE_AUTHORITY_UPSERT_SQL
            .starts_with("INSERT INTO catalog_scope_sync_count_usage_authority ")
    );
    assert!(incumbent.contains(&normalize(USAGE_AUTHORITY_UPSERT_SQL)));
}

#[test]
fn refuses_nonstaging_and_foreign_quotes_before_ledger_io() {
    for environment in ["production", "development", "Staging", "staging "] {
        let mut f = Prep::default();
        assert_eq!(
            prepare(&mut f, environment),
            Err(ReadRetainedQuoteError::Refused)
        );
        assert!(f.reads.calls.is_empty());
    }
    let mut f = Prep::default();
    f.reads.stored = Some(raw(json!({"owner":"foreign","quote":signed(quote())})));
    assert_eq!(
        prepare(&mut f, "staging"),
        Err(ReadRetainedQuoteError::Refused)
    );
    assert_eq!(f.reads.calls, ["quote"]);
}

#[test]
fn empty_ledger_keeps_unknown_authority_distinct_from_a_complete_empty_debit_list() {
    let mut f = Prep::default();
    let actual = prepare(&mut f, "staging").unwrap();
    assert_eq!(
        f.reads.calls,
        [
            "quote", "history", "state", "usage", "totals", "recent", "held", "debits"
        ]
    );
    assert_eq!(f.since, [None]);
    assert_eq!(
        actual["schemaVersion"],
        "catalog-count-quote-preparation-view/v1"
    );
    assert_eq!(actual["quote"]["state"], "complete");
    assert_eq!(
        actual["currentAuthority"],
        json!({
            "readAt":AT,"usageFingerprint":NULL_HASH,"usageObservedAt":null,"state":"unknown","headroom":null
        })
    );
    assert_eq!(
        actual["admission"],
        json!({"state":"none","plannedCredits":null,"admittedAt":null,"endedAt":null})
    );
    assert_eq!(
        actual["debits"],
        json!({
            "status":"complete","reason":null,"readAt":AFTER_DEBITS,"fingerprint":EMPTY_HASH,"rows":[]
        })
    );
}

#[test]
fn headroom_deducts_only_unreflected_debits_reservations_and_unconverted_active_allocations() {
    let mut f = Prep {
        usage: Some(raw(usage())),
        totals: Some(UsageTotals {
            debits: 5,
            reserved: 8,
        }),
        recent: vec![
            allocation(12, 3, AT, None),
            allocation(11, 0, "1970-01-01T00:44:59.999Z", None),
            allocation(8, 0, AT, Some(AT)),
            allocation(2, 3, AT, None),
        ],
        held: vec![allocation(12, 3, AT, None)],
        ..Prep::default()
    };
    let actual = prepare(&mut f, "staging").unwrap();
    assert_eq!(f.since, [Some(0)]);
    assert_eq!(actual["currentAuthority"]["headroom"], 11);
    assert_eq!(actual["currentAuthority"]["state"], "allowed");
    assert_eq!(
        actual["currentAuthority"]["usageObservedAt"],
        "1970-01-01T01:30:00+01:00"
    );
    assert_eq!(
        actual["admission"],
        json!({
            "state":"active","plannedCredits":12,"admittedAt":"1970-01-01T00:30:00.000Z","endedAt":null
        })
    );

    let mut over = Prep {
        usage: Some(raw(usage())),
        totals: Some(UsageTotals {
            debits: 34,
            reserved: 0,
        }),
        ..Prep::default()
    };
    let actual = prepare(&mut over, "staging").unwrap();
    assert_eq!(actual["currentAuthority"]["headroom"], 0);
    assert_eq!(actual["currentAuthority"]["state"], "allowed");
}

#[test]
fn stale_valid_usage_still_binds_the_lag_window_and_corrupt_usage_does_not() {
    let mut stale = usage();
    stale["observedAt"] = json!("1970-01-01T00:29:59.999Z");
    let mut f = Prep {
        usage: Some(raw(stale)),
        ..Prep::default()
    };
    let actual = prepare(&mut f, "staging").unwrap();
    assert_eq!(f.since, [Some(-1)]);
    assert_eq!(actual["currentAuthority"]["state"], "unknown");
    assert_ne!(actual["currentAuthority"]["usageFingerprint"], NULL_HASH);

    // An unreadable row is a failed read: it closes the authority without a check.
    let mut invalid = usage();
    invalid["billingPeriod"]["unexpected"] = json!(true);
    let mut f = Prep {
        usage: Some(raw(invalid)),
        ..Prep::default()
    };
    let actual = prepare(&mut f, "staging").unwrap();
    assert_eq!(f.since, [None]);
    assert_eq!(actual["currentAuthority"]["state"], "unknown");
    assert_eq!(actual["currentAuthority"]["usageObservedAt"], Value::Null);
    assert_eq!(
        actual["currentAuthority"]["usageFingerprint"],
        CLOSED_EMPTY_HASH
    );
}

#[test]
fn malformed_allocation_makes_authority_unknown_and_duplicate_held_rows_never_look_absent() {
    let mut bad = allocation(1, 0, AT, None);
    bad.quote_id = None;
    let mut f = Prep {
        usage: Some(raw(usage())),
        recent: vec![bad],
        held: vec![allocation(12, 3, AT, None), allocation(12, 3, AT, None)],
        ..Prep::default()
    };
    let actual = prepare(&mut f, "staging").unwrap();
    assert_eq!(actual["currentAuthority"]["headroom"], Value::Null);
    assert_eq!(actual["currentAuthority"]["state"], "unknown");
    assert_eq!(
        actual["admission"],
        json!({"state":"active","plannedCredits":null,"admittedAt":null,"endedAt":null})
    );

    for (ended, state) in [(None, "expired"), (Some(AT), "ended")] {
        let mut f = Prep {
            held: vec![allocation(12, 3, "1970-01-01T00:44:59.999Z", ended)],
            ..Prep::default()
        };
        let actual = prepare(&mut f, "staging").unwrap();
        assert_eq!(actual["admission"]["state"], state);
        assert_eq!(actual["admission"]["plannedCredits"], 12);
        assert_eq!(actual["admission"]["endedAt"], json!(ended));
    }
}

#[test]
fn keeps_readable_debits_and_never_hashes_an_incomplete_ledger() {
    let mut wrong_key = debit(None);
    wrong_key.query_key = Some("b".repeat(64));
    let mut wrong_kind = debit(None);
    wrong_kind.count_kind = Some("sealed".to_owned());
    let wrong_evidence = result("foreign-debit", "1970-01-01T00:20:00Z", AT, query());
    let valid_evidence = result(DEBIT_ID, "1970-01-01T00:20:00Z", AT, query());
    let mut f = Prep {
        debits: vec![
            debit(None),
            wrong_key,
            debit(Some(valid_evidence)),
            wrong_kind,
            debit(Some(wrong_evidence)),
            debit(Some(json!({"outcome":"uncertain","evidence":null}))),
        ],
        ..Prep::default()
    };
    let actual = prepare(&mut f, "staging").unwrap();
    let debits = &actual["debits"];
    assert_eq!(debits["status"], "unknown");
    assert_eq!(debits["reason"], "invalid-row");
    assert_eq!(debits["fingerprint"], Value::Null);
    let rows = debits["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0]["outcome"], "acquiring");
    assert_eq!(rows[1]["outcome"], "complete");
    assert_eq!(rows[1]["observedAt"], "1970-01-01T00:20:00Z");
    assert_eq!(rows[2]["outcome"], "uncertain");
}

#[test]
fn overflow_wins_over_invalid_rows_and_never_projects_past_the_limit() {
    let mut rows: Vec<_> = (0..10_000).map(|_| debit(None)).collect();
    rows[0].scope_record_id = None;
    rows.push(debit(Some(json!({"outcome":"failed","evidence":null}))));
    let mut f = Prep {
        debits: rows,
        ..Prep::default()
    };
    let actual = prepare(&mut f, "staging").unwrap();
    let debits = &actual["debits"];
    assert_eq!(debits["reason"], "overflow");
    assert_eq!(debits["fingerprint"], Value::Null);
    let rows = debits["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 9_999);
    assert!(rows.iter().all(|row| row["outcome"] == "acquiring"));
}
