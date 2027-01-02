use crate::admission::{Admission, admission};
use crate::bound;
use crate::budget::{self, Budget, Disposition, EBAY, FALLBACK, Policy};
use crate::holds::{self, KillSwitch, Source};
use crate::{claim_owner, safe_integer, sql};
use serde_json::{Value, json};

const RUNTIME: &str = include_str!("../../runtime.ts");

/// `text` occurs `count` times in `source`.
fn pinned(source: &str, pins: &[(&str, usize)]) {
    for (text, count) in pins {
        assert_eq!(source.matches(text).count(), *count, "{text}");
    }
}

/// A statement as the incumbent writes it, with its interpolations.
fn incumbent(statement: &str) -> String {
    statement
        .replace(sql::QUALIFIED, "${qualifiedOperationColumns()}")
        .replace(sql::COLUMNS, "${outboundOperationSqlColumns}")
}

#[test]
fn the_statements_are_the_incumbent_text() {
    let store = include_str!("../../store.ts");
    assert_eq!(
        store
            .matches(&format!("const operationColumns = `{}`;", sql::COLUMNS))
            .count(),
        1
    );
    pinned(
        RUNTIME,
        &[
            (
                "    .map((column) => `operation.${column.trim()}`)\n    .join(\", \");\n",
                1,
            ),
            (
                "export const outboundOperationSqlColumns = operationColumns;",
                0,
            ),
        ],
    );
    pinned(
        store,
        &[(
            "export const outboundOperationSqlColumns = operationColumns;",
            1,
        )],
    );
    let statements = [
        (sql::INLINE_EXPIRED, 1),
        (sql::BOUND_CANDIDATES, 1),
        (sql::RESERVATION_MEMBERS, 1),
        (sql::UNBOUND_NEWER, 1),
        (sql::UNBOUND_DELETE, 1),
        (sql::UNBOUND_PENDING, 1),
        (sql::CANDIDATES, 1),
        (sql::ACTIVE_INLINE, 1),
        (sql::CLAIM, 1),
        (sql::RATE_REQUESTS, 1),
        (sql::RATE_ENROL, 1),
        (sql::RATE_LOCK, 1),
        (sql::RATE_WINDOW, 1),
        (sql::RETRY, 1),
        (sql::REPLACED, 1),
        (sql::ABANDONED_NEWER, 1),
        (sql::ABANDONED_DELETE, 1),
        (sql::ABANDONED_PENDING, 1),
        (sql::LOCK_ATTEMPTS, 1),
        (sql::TERMINALIZE, 1),
        (sql::CONFIGURATION_BLOCK, 1),
        (sql::BLOCK_LANE, 1),
        (sql::RATE_LIMITED, 1),
        (sql::RATE_SUCCEEDED, 1),
        (sql::SETTLEMENT_RECEIPT, 1),
        (sql::SETTLED, 1),
        (sql::REPORTED_MEMBERS, 1),
        (sql::RAISE_WAITS, 1),
    ];
    for (statement, count) in statements {
        let text = format!("`{}`", incumbent(statement));
        assert_eq!(RUNTIME.matches(&text).count(), count, "{statement}");
    }
}

/// What a pass clears up first, in the incumbent's statements and order.
#[test]
fn the_recovery_is_the_incumbent_text() {
    let write_backs = include_str!("../../tracking-writeback.ts");
    let statements = [
        (
            include_str!("../../order-pull.ts"),
            sql::ORDER_PULLS_EXPIRED,
        ),
        (
            include_str!("../../live-export.ts"),
            sql::LIVE_EXPORTS_EXPIRED,
        ),
        (write_backs, sql::WRITE_BACKS_EXPIRED),
        (write_backs, sql::DISCONNECTED_WRITE_BACKS),
        (
            include_str!("../../ended-connections.ts"),
            sql::DISCONNECTED_LISTINGS,
        ),
        (
            include_str!("../../ready-to-ship-canary.ts"),
            sql::CANARIES_EXPIRED,
        ),
    ];
    for (source, statement) in statements {
        let columns = "${qualifiedColumns(\"operation\")}";
        let text = format!("`{}`", statement.replace(sql::WRITE_BACK_COLUMNS, columns));
        assert_eq!(source.matches(&text).count(), 1, "{statement}");
    }
    let columns: Vec<String> = sql::WRITE_BACK_COLUMNS
        .split(',')
        .map(|column| column.replace("operation.", ""))
        .collect();
    let (head, tail) = columns.split_at(11);
    pinned(
        write_backs,
        &[(
            &format!(
                "const columns = `{},\n  {}`;",
                head.join(","),
                tail.join(",")
            ),
            1,
        )],
    );
    let steps = [
        "        recoverExpiredOrderPulls(db, currentInstant),\n",
        "        recoverExpiredLiveExports(db, currentInstant),\n",
        "        const rows = await recoverExpiredTrackingWriteBacks(db, currentInstant);\n",
        "      const endedWork = await endWorkOfDisconnectedConnections(dependencies, currentInstant);\n",
        "      const expiredCanaries = await expireReadyToShipCanaries(dependencies.db, currentInstant);\n",
        "        ? await recoverExpiredInlineAttempts(dependencies, currentInstant)\n",
        "        ? await recoverExpiredReservationsWithBoundRuns(dependencies, currentInstant)\n",
        "      if (inline.failures.length > 0) throw inline.failures[0];\n",
        "  while (recovered + failed.length < 64) {\n",
        "      if (operationId === undefined || isPgConnectionLevelError(error)) throw error;\n",
    ];
    let at = steps.map(|step| {
        assert_eq!(RUNTIME.matches(step).count(), 1, "{step}");
        RUNTIME.find(step)
    });
    assert!(at.is_sorted());
}

/// How an expired reservation ends with the run bound to it.
#[test]
fn the_bound_recovery_is_the_incumbent_text() {
    let port = include_str!("../../../../tcgplayer-csv/integrations/outbound-sync-settlement.ts");
    let lifecycle = include_str!("../../../../tcgplayer-csv/domain/lifecycle.ts");
    let queries = include_str!("../../../../tcgplayer-csv/read-model/queries.ts");
    assert_eq!(port.matches(&format!("`{}`", sql::RUN_ORIGIN)).count(), 1);
    pinned(
        queries,
        &[
            (
                "    `SELECT * FROM channel_sync_runs WHERE reservation_id=$1${lock ? \" FOR UPDATE\" : \"\"}`,\n",
                1,
            ),
            (
                "  const complete = members.length === row.member_count && digest === row.member_digest;\n",
                1,
            ),
        ],
    );
    pinned(
        RUNTIME,
        &[
            (
                "      if (!boundRun) {\n        for (const row of members.rows) await recoverUnboundExpiredMember(db, row, currentInstant);\n",
                1,
            ),
            ("      if (boundRun.state === \"terminal\") continue;\n", 1),
            (
                "            ? \"application-unknown\"\n            : \"abandoned\",\n        verificationSnapshotId: null,\n        verificationSnapshotGeneration: null,\n        uploadAttemptedAt: null,\n        uploadFileName: null,\n        importSummary: null,\n        stagedReadback: null,\n        context: null,\n",
                1,
            ),
            (
                "      await writeSettlementReceipt(db, reservationId, claimant, boundRun.outcomes, runSettlement, currentInstant);\n",
                1,
            ),
            ("    const kept = reason || recovered ? null : prior;\n", 1),
            (
                "      !instant(run.uploadAttemptedAt) ||\n      Date.parse(run.uploadAttemptedAt) > leaseExpiresAt ||\n      run.outcomes.some((outcome) => outcome.outcome.kind === \"abandoned\")\n",
                1,
            ),
            (
                "    run.submitMayHaveOccurred ||\n    run.uploadAttemptedAt !== null ||\n    run.outcomes.some((outcome) => outcome.outcome.kind === \"outcome-unknown\")\n",
                1,
            ),
        ],
    );
    pinned(
        port,
        &[
            (
                "          leaseExpired: Date.now() >= Date.parse(run.leaseExpiresAt),\n",
                1,
            ),
            (
                "        expectedVersion: input.expectedRunRevision + 1,\n",
                1,
            ),
            (
                "  if (run.state === \"composed\" || run.state === \"claimed\") {\n    return deriveClaimedOperationOutcomes({ ...run, state: \"abandoned\" });\n",
                1,
            ),
        ],
    );
    pinned(
        lifecycle,
        &[
            (
                "      if (run.state !== \"application-unknown\" && run.state !== \"staged-applied\")\n",
                1,
            ),
            (
                "      return { ...fence, outcome: { kind: \"outcome-unknown\" } };\n    }\n    if (member.memberKind === \"already-satisfied\") {\n",
                1,
            ),
            (
                "    // verifyRun already owns the manual snapshot-plus-summary proof.\n    return;\n",
                1,
            ),
            (
                "    if (settlement.toState !== \"application-unknown\" || options.leaseExpired !== true) refuseSettlement();\n",
                1,
            ),
        ],
    );
}

/// How a person ends a run of theirs, and what is kept of a higher quantity that waits.
#[test]
fn a_reported_run_ends_as_the_incumbent_text_says() {
    pinned(
        include_str!("../../../domain/held-raise.ts"),
        &[
            (
                &format!("export const heldRaiseReason = \"{}\";", bound::RAISE_HELD),
                1,
            ),
            (
                &format!("export const raiseRecheckReason = \"{}\";", bound::RECHECK),
                1,
            ),
        ],
    );
    pinned(
        RUNTIME,
        &[
            (
                "    const recovered =\n      operation.lastRejectionCode === raiseRecheckReason ||\n",
                1,
            ),
            (
                "    report.outcome.kind === \"applied\" &&\n    raiseWaits &&\n    linkState === \"applied\" &&\n    (await keepWaitingRaise(db, operation, terminalAt))\n  )\n    return;\n",
                1,
            ),
            (
                "  const { context: _context, stagedReadback, liveReadback, ...identity } = settlement;\n",
                1,
            ),
            (
                "  return stagedReadback === null && liveReadback === undefined\n    ? identity\n",
                1,
            ),
            (
                "    canonicalJson(receipt.claimant) !== canonicalJson(claimant) ||\n    canonicalJson(receipt.outcomes) !== canonicalJson(outcomes) ||\n    canonicalJson(receipt.run_settlement) !== canonicalJson(settlementReceiptRunIdentity(runSettlement))\n",
                1,
            ),
            (
                "            boundRun.state !== input.runSettlement.fromState ||\n            boundRun.revision !== input.runSettlement.expectedRunRevision\n",
                1,
            ),
            (
                "        if (input.runSettlement && (pullMembers.length > 0 || liveMembers.length > 0)) membershipMismatch();\n",
                1,
            ),
        ],
    );
}

/// The claim's own rules: what it skips, and in which order.
#[test]
fn the_claim_is_the_incumbent_text() {
    pinned(
        RUNTIME,
        &[
            (
                "      if (claims.length + configurationBlocked >= 64) break;\n",
                1,
            ),
            (
                "      if (admission.kind === \"blocked\") {\n        await terminalConfigurationBlock(db, candidate, admission.reason, claimedAt);\n",
                1,
            ),
            ("      if (admission.kind !== \"inline\") continue;\n", 1),
            ("      if (additionalHold.held) continue;\n", 1),
            ("      if (resolved.disabled) continue;\n", 1),
            (
                "          resolved.budget.maxRequestsPerWindow /\n            (resolved.incidentMultiplier * Number(providerClaim.rateState.adaptive_divisor)),\n",
                1,
            ),
            (
                "      if (throttledUntil && Date.parse(throttledUntil) > Date.parse(claimedAt)) continue;\n",
                1,
            ),
            (
                "      if (Number(providerClaim.rateState.request_count) + providerClaim.requestCount >= effectiveMax) continue;\n",
                1,
            ),
            (
                "      if (activeClaims >= resolved.budget.maxInFlightPerConnection) continue;\n",
                1,
            ),
            (
                "      if (Number(candidate.attempt_count) >= resolved.budget.maxAttempts) {\n        await terminalConfigurationBlock(db, candidate, \"attempts-exhausted\", claimedAt);\n",
                1,
            ),
            ("      const attemptId = `coa_${randomUUID()}`;\n", 1),
            (
                "      const claimedUntil = new Date(Date.parse(claimedAt) + resolved.budget.maxBackoffMs).toISOString();\n",
                1,
            ),
            (
                "  if (Date.parse(currentInstant) - Date.parse(timestamp(row.window_started_at)!) >= budget.windowMs) {\n",
                1,
            ),
            (
                "  if (!claimOwnerId || claimOwnerId.length > 512) throw new OutboundSyncError(\"invalid-input\");\n",
                1,
            ),
        ],
    );
}

#[test]
fn the_policies_are_the_incumbent_text() {
    pinned(
        include_str!("../../../domain/policy.ts"),
        &[
            (
                "  maxRequestsPerWindow: 60,\n  windowMs: 60_000,\n  maxInFlightPerConnection: 4,\n  maxAttempts: 5,\n  baseBackoffMs: 1_000,\n  maxBackoffMs: 300_000,\n",
                1,
            ),
            (
                "  incidentMultiplier: 1,\n  providers: Object.freeze({}),\n",
                1,
            ),
            (
                "finiteNumber(record.incidentMultiplier, 0.1, 10, \"incidentMultiplier\")",
                1,
            ),
            ("/^[a-z][a-z0-9-]{0,99}:(sandbox|production)$/", 1),
            ("        1,\n        1_000_000,\n", 1),
            ("integer(override.windowMs, 1_000, 86_400_000,", 1),
            ("        1,\n        1_000,\n", 1),
            ("integer(override.maxAttempts, 1, 50,", 1),
            ("integer(override.baseBackoffMs, 1, 86_400_000,", 1),
            ("integer(override.maxBackoffMs, 1, 86_400_000,", 1),
            (
                "    if (effectiveMaxBackoffMs < effectiveBaseBackoffMs) {\n",
                1,
            ),
            (
                "  const compiled = compiledProviders[key] ?? OUTBOUND_OPERATION_BUDGET_FALLBACK;\n",
                1,
            ),
            ("    disabled: override?.disabled ?? false,\n", 1),
        ],
    );
    pinned(
        include_str!("../../../../ebay-publication/domain/profile.ts"),
        &[
            (
                "  maxRequestsPerWindow: 600,\n  windowMs: 60_000,\n  maxInFlightPerConnection: 8,\n  maxAttempts: 50,\n  baseBackoffMs: 30_000,\n  maxBackoffMs: 600_000,\n",
                1,
            ),
            (
                "const environments: readonly ChannelEnvironment[] = [\"sandbox\", \"production\"];",
                1,
            ),
        ],
    );
    pinned(
        include_str!("../../../domain/rejection.ts"),
        &[
            (
                "  if (code === \"rate-limited\" || code === \"provider-unavailable\") {\n    if (attemptCount >= budget.maxAttempts) return { kind: \"terminal\", reason: \"attempts-exhausted\" };\n",
                1,
            ),
            (
                "      delayMs: Math.min(budget.maxBackoffMs, budget.baseBackoffMs * 2 ** Math.min(attemptCount, 10)),\n",
                1,
            ),
            (
                "    case \"validation\":\n    case \"authorization\":\n    case \"conflict\":\n    case \"not-found\":\n      return { kind: \"terminal\", reason: code };\n",
                1,
            ),
        ],
    );
    pinned(
        include_str!("../../../../reconciliation/domain/policy.ts"),
        &[
            ("  policyKey: \"channels.outbound-kill-switch\",", 1),
            (
                "  if (!Array.isArray(value) || value.length > 1_000) invalid(",
                1,
            ),
            (
                "    if (typeof entry !== \"string\" || entry.length < 1 || entry.length > 128) invalid(",
                1,
            ),
            (
                "    strings.some((entry, index) => index > 0 && strings[index - 1]! >= entry)\n",
                1,
            ),
        ],
    );
    pinned(
        include_str!("../../../../../index.ts"),
        &[
            (
                "      if (await readChannelHealthHold(connectionId, db)) sources.push(\"health\");\n",
                1,
            ),
            ("        if (cutover.held) sources.push(\"cutover\");\n", 1),
            (
                "        killSwitch === null ||\n        killSwitch.heldConnectionIds.includes(connectionId) ||\n        killSwitch.heldProviderKeys.includes(providerIdentity.providerKey)\n",
                1,
            ),
            ("        compiledProviderBudgets: ebayOutboundBudgets,\n", 1),
        ],
    );
    pinned(
        include_str!("../../../domain/admission.ts"),
        &[
            (
                "  if (resolved === null) return { kind: \"blocked\", reason: \"provider-descriptor-unregistered\" };\n",
                1,
            ),
            (
                "    liveExport: hold.sources.every((source) => source === \"health\" || source === \"cutover\"),\n    orderPull: hold.sources.every((source) => source === \"health\"),\n",
                1,
            ),
        ],
    );
    pinned(
        include_str!("../../../../tcgplayer-csv/domain/profile.ts"),
        &[("      publication: { execution: \"claimed\" },\n", 1)],
    );
}

fn policy(value: Value) -> Option<Policy> {
    budget::decode(&value)
}

#[test]
fn a_budget_policy_decodes_as_the_incumbent_does() {
    let empty = policy(json!({"incidentMultiplier": 1, "providers": {}})).unwrap();
    assert_eq!(empty, Policy::default());
    let full = policy(json!({"incidentMultiplier": 2.5, "providers": {"ebay:production": {
        "maxRequestsPerWindow": 10, "windowMs": 1000, "maxInFlightPerConnection": 2, "maxAttempts": 3,
        "baseBackoffMs": 5, "maxBackoffMs": 5.0, "disabled": true}}}))
    .unwrap();
    let resolved = budget::resolve(&full, "ebay", "production");
    assert!(resolved.disabled);
    assert_eq!(resolved.incident_multiplier, 2.5);
    assert_eq!(
        resolved.budget,
        Budget {
            max_requests_per_window: 10,
            window_ms: 1000,
            max_in_flight_per_connection: 2,
            max_attempts: 3,
            base_backoff_ms: 5,
            max_backoff_ms: 5,
        }
    );
    // The other environment keeps what is compiled in.
    assert_eq!(budget::resolve(&full, "ebay", "sandbox").budget, EBAY);
    assert_eq!(
        budget::resolve(&full, "tcgplayer", "sandbox").budget,
        FALLBACK
    );
    let partial = policy(
        json!({"incidentMultiplier": 0.1, "providers": {"ebay:sandbox": {"maxAttempts": 7}}}),
    )
    .unwrap();
    let resolved = budget::resolve(&partial, "ebay", "sandbox");
    assert_eq!(
        resolved.budget,
        Budget {
            max_attempts: 7,
            ..EBAY
        }
    );
    assert!(!resolved.disabled);
}

#[test]
fn a_budget_policy_the_incumbent_refuses_is_refused() {
    for refused in [
        json!(null),
        json!([]),
        json!({"incidentMultiplier": 1}),
        json!({"incidentMultiplier": 1, "providers": []}),
        json!({"incidentMultiplier": 1, "providers": {}, "extra": 1}),
        json!({"incidentMultiplier": "1", "providers": {}}),
        json!({"incidentMultiplier": 0.09, "providers": {}}),
        json!({"incidentMultiplier": 10.01, "providers": {}}),
        json!({"providers": {}}),
        json!({"incidentMultiplier": 1, "providers": {"Ebay:production": {}}}),
        json!({"incidentMultiplier": 1, "providers": {"ebay:live": {}}}),
        json!({"incidentMultiplier": 1, "providers": {"1bay:production": {}}}),
        json!({"incidentMultiplier": 1, "providers": {"ebay:production": []}}),
        json!({"incidentMultiplier": 1, "providers": {"ebay:production": {"other": 1}}}),
        json!({"incidentMultiplier": 1, "providers": {"ebay:production": {"maxAttempts": 51}}}),
        json!({"incidentMultiplier": 1, "providers": {"ebay:production": {"maxAttempts": 1.5}}}),
        json!({"incidentMultiplier": 1, "providers": {"ebay:production": {"maxAttempts": null}}}),
        json!({"incidentMultiplier": 1, "providers": {"ebay:production": {"windowMs": 999}}}),
        json!({"incidentMultiplier": 1, "providers": {"ebay:production": {"disabled": 1}}}),
        // Against the fallback's base of 1,000 ms, not the compiled eBay one.
        json!({"incidentMultiplier": 1, "providers": {"ebay:production": {"maxBackoffMs": 999}}}),
        json!({"incidentMultiplier": 1, "providers": {"ebay:production": {"baseBackoffMs": 300001}}}),
    ] {
        assert_eq!(policy(refused.clone()), None, "{refused}");
    }
    let provider = |key: String| {
        let mut providers = serde_json::Map::new();
        providers.insert(key, json!({}));
        policy(json!({"incidentMultiplier": 1, "providers": providers}))
    };
    assert!(provider(format!("{}:production", "a".repeat(100))).is_some());
    assert!(provider(format!("{}:production", "a".repeat(101))).is_none());
}

#[test]
fn a_share_of_the_window_is_the_incumbent_arithmetic() {
    let resolved = |multiplier: f64, max: i64| budget::Resolved {
        disabled: false,
        budget: Budget {
            max_requests_per_window: max,
            ..EBAY
        },
        incident_multiplier: multiplier,
    };
    assert_eq!(resolved(1.0, 600).effective_max(1), 600);
    assert_eq!(resolved(1.0, 600).effective_max(64), 9);
    assert_eq!(resolved(3.0, 10).effective_max(1), 3);
    assert_eq!(resolved(0.1, 10).effective_max(1), 100);
    // 0.1 * 3 is 0.30000000000000004 in a double: 3 / that is just under 10.
    assert_eq!(resolved(0.1, 3).effective_max(3), 9);
    assert_eq!(resolved(10.0, 5).effective_max(64), 1);
}

#[test]
fn a_refusal_goes_on_as_the_incumbent_decides() {
    assert_eq!(
        budget::disposition("rate-limited", 1, &EBAY),
        Disposition::Retry { delay_ms: 60_000 }
    );
    assert_eq!(
        budget::disposition("provider-unavailable", 3, &EBAY),
        Disposition::Retry { delay_ms: 240_000 }
    );
    assert_eq!(
        budget::disposition("provider-unavailable", 5, &EBAY),
        Disposition::Retry { delay_ms: 600_000 }
    );
    assert_eq!(
        budget::disposition("rate-limited", 50, &EBAY),
        Disposition::Terminal("attempts-exhausted")
    );
    assert_eq!(
        budget::disposition("rate-limited", 51, &EBAY),
        Disposition::Terminal("attempts-exhausted")
    );
    for code in ["validation", "authorization", "conflict", "not-found"] {
        assert_eq!(
            budget::disposition(code, 1, &EBAY),
            Disposition::Terminal(code)
        );
        assert!(budget::REJECTION_CODES.contains(&code));
    }
    assert_eq!(
        budget::disposition("other", 1, &EBAY),
        Disposition::Indeterminate
    );
    // Ten doublings at most: 1 ms base, 1,024 ms after ten attempts and after twenty.
    let small = Budget {
        base_backoff_ms: 1,
        max_backoff_ms: 86_400_000,
        ..FALLBACK
    };
    assert_eq!(budget::backoff(10, &small), 1_024);
    assert_eq!(budget::backoff(20, &small), 1_024);
    assert_eq!(budget::backoff(0, &small), 1);
    assert_eq!(
        budget::backoff(
            -1,
            &Budget {
                base_backoff_ms: 3,
                ..small
            }
        ),
        1
    );
}

#[test]
fn successes_in_one_settlement_equal_successes_one_by_one() {
    for threshold in [1, 2, 3, 7, 600] {
        for divisor in 1..=64 {
            for successes in 0..threshold.min(20) {
                for count in 1..=70 {
                    let (mut d, mut s) = (divisor, successes);
                    for _ in 0..count {
                        if s + 1 >= threshold {
                            d = (d / 2).max(1);
                            s = 0;
                        } else {
                            s += 1;
                        }
                    }
                    assert_eq!(
                        budget::after_successes(divisor, successes, count, threshold),
                        (d, s)
                    );
                }
            }
        }
    }
}

#[test]
fn the_kill_switch_decodes_as_the_incumbent_does() {
    let held = holds::decode_kill_switch(
        &json!({"heldProviderKeys": ["ebay"], "heldConnectionIds": ["a", "b"]}),
    );
    assert_eq!(
        held,
        Some(KillSwitch {
            held_provider_keys: vec!["ebay".into()],
            held_connection_ids: vec!["a".into(), "b".into()],
        })
    );
    // Ascending by UTF-16 units: U+FF5E sorts after U+1F600's high surrogate.
    assert!(
        holds::decode_kill_switch(
            &json!({"heldProviderKeys": ["\u{1F600}", "\u{FF5E}"], "heldConnectionIds": []})
        )
        .is_some()
    );
    assert!(
        holds::decode_kill_switch(
            &json!({"heldProviderKeys": ["\u{FF5E}", "\u{1F600}"], "heldConnectionIds": []})
        )
        .is_none()
    );
    let long = "\u{1F600}".repeat(64);
    assert!(
        holds::decode_kill_switch(&json!({"heldProviderKeys": [long], "heldConnectionIds": []}))
            .is_some()
    );
    let longer = format!("{long}a");
    assert!(
        holds::decode_kill_switch(&json!({"heldProviderKeys": [longer], "heldConnectionIds": []}))
            .is_none()
    );
    for refused in [
        json!({"heldProviderKeys": []}),
        json!({"heldProviderKeys": [], "heldConnectionIds": [], "x": []}),
        json!({"heldProviderKeys": ["b", "a"], "heldConnectionIds": []}),
        json!({"heldProviderKeys": ["a", "a"], "heldConnectionIds": []}),
        json!({"heldProviderKeys": [""], "heldConnectionIds": []}),
        json!({"heldProviderKeys": [1], "heldConnectionIds": []}),
        json!({"heldProviderKeys": "a", "heldConnectionIds": []}),
    ] {
        assert_eq!(holds::decode_kill_switch(&refused), None, "{refused}");
    }
    let many: Vec<String> = (0..1_001).map(|n| format!("{n:05}")).collect();
    assert!(
        holds::decode_kill_switch(&json!({"heldProviderKeys": many, "heldConnectionIds": []}))
            .is_none()
    );
}

#[test]
fn a_connection_is_held_by_each_source_in_order() {
    let policy = KillSwitch {
        held_provider_keys: vec!["tcgplayer".into()],
        held_connection_ids: vec!["c1".into()],
    };
    assert_eq!(
        holds::sources(false, false, Some(&policy), "c2", "ebay"),
        vec![]
    );
    assert_eq!(
        holds::sources(true, true, Some(&policy), "c1", "ebay"),
        vec![Source::Health, Source::Cutover, Source::OperatorKill]
    );
    assert_eq!(
        holds::sources(false, false, Some(&policy), "c2", "tcgplayer"),
        vec![Source::OperatorKill]
    );
    // A policy that could not be read holds everything.
    assert_eq!(
        holds::sources(false, false, None, "c2", "ebay"),
        vec![Source::OperatorKill]
    );
    assert_eq!(holds::reads_admitted(&[]), (true, true));
    assert_eq!(holds::reads_admitted(&[Source::Health]), (true, true));
    assert_eq!(
        holds::reads_admitted(&[Source::Health, Source::Cutover]),
        (true, false)
    );
    assert_eq!(
        holds::reads_admitted(&[Source::OperatorKill]),
        (false, false)
    );
}

#[test]
fn the_registry_admits_as_the_worker_composes_it() {
    assert_eq!(
        admission("ebay", "production", Some("production")),
        Some(Admission::Inline)
    );
    assert_eq!(
        admission("ebay", "sandbox", Some("production")),
        Some(Admission::Blocked("provider-descriptor-unregistered"))
    );
    assert_eq!(
        admission("ebay", "production", None),
        Some(Admission::Blocked("provider-descriptor-unregistered"))
    );
    assert_eq!(
        admission("tcgplayer", "sandbox", None),
        Some(Admission::Claimed)
    );
    assert_eq!(
        admission("other-shop", "sandbox", None),
        Some(Admission::Blocked("provider-descriptor-unregistered"))
    );
    for refused in [
        "",
        "Ebay",
        "e_bay",
        "-ebay",
        "ebay-",
        "e--bay",
        &"a".repeat(65),
    ] {
        assert_eq!(
            admission(refused, "production", Some("production")),
            None,
            "{refused}"
        );
    }
    assert_eq!(admission("ebay", "live", Some("live")), None);
}

#[test]
fn numbers_and_owners_follow_javascript() {
    assert_eq!(safe_integer(&json!(5)), Some(5));
    assert_eq!(safe_integer(&json!(5.0)), Some(5));
    assert_eq!(
        safe_integer(&json!(9_007_199_254_740_991_i64)),
        Some(9_007_199_254_740_991)
    );
    assert_eq!(safe_integer(&json!(9_007_199_254_740_992_i64)), None);
    assert_eq!(safe_integer(&json!(1.5)), None);
    assert_eq!(safe_integer(&json!("5")), None);
    assert_eq!(claim_owner("w", "job:l").as_deref(), Some("w:job:l"));
    assert_eq!(
        claim_owner(&"a".repeat(510), "b").map(|o| o.len()),
        Some(512)
    );
    assert_eq!(claim_owner(&"a".repeat(511), "b"), None);
}

use crate::settle::{self, Answer, Link, Plan, Rate as RateEffect, Terminal};

/// The settlement's own rules.
#[test]
fn the_settlement_is_the_incumbent_text() {
    pinned(
        RUNTIME,
        &[
            (
                "        if (disposition.reason === \"attempts-exhausted\") {\n          const linkState = await dependencies.recordOutcome!(db, locked, result);\n          await terminalize(db, locked, \"failed\", \"attempts-exhausted\", result.code, linkState, terminalAt, true);\n",
                1,
            ),
            (
                "        const reason = result.kind === \"rejected\" ? result.code : \"outcome-unknown\";\n        await terminalize(\n          db,\n          locked,\n          \"failed\",\n          reason,\n          result.kind === \"rejected\" ? result.code : null,\n          linkState,\n          terminalAt,\n          true,\n        );\n      }\n      await recordRateResult(db, claim.providerIdentity, result, budget, terminalAt);\n",
                1,
            ),
            ("          linkState === \"link-write-refused\",\n", 2),
            (
                "  if (block) await blockLane(db, operation, terminalReason ?? linkWriteState, terminalAt);\n",
                1,
            ),
            (
                "  if (result.kind === \"rejected\" && result.code === \"rate-limited\") {\n    const throttledUntil = new Date(Date.parse(at) + budget.baseBackoffMs).toISOString();\n",
                1,
            ),
            ("  } else if (result.kind === \"succeeded\") {\n", 1),
            (
                "              new Date(Date.parse(terminalAt) + disposition.delayMs).toISOString(),\n",
                1,
            ),
            (
                "  } catch {\n    return { kind: \"outcome-unknown\" };\n  }\n",
                1,
            ),
        ],
    );
}

#[test]
fn an_answer_settles_as_the_incumbent_does() {
    let end = |succeeded, reason: Option<&str>, rejection: Option<&str>| {
        Plan::End(Terminal {
            succeeded,
            reason: reason.map(Into::into),
            rejection: rejection.map(Into::into),
        })
    };
    let rejected = |code: &str| Answer::Rejected(code.into());
    assert_eq!(
        settle::plan(&Answer::Succeeded, 1, &EBAY),
        (end(true, None, None), RateEffect::Succeeded)
    );
    assert_eq!(
        settle::plan(&Answer::Unknown, 1, &EBAY),
        (
            end(false, Some("outcome-unknown"), None),
            RateEffect::Unchanged
        )
    );
    assert_eq!(
        settle::plan(&rejected("rate-limited"), 2, &EBAY),
        (
            Plan::Retry {
                code: "rate-limited".into(),
                delay_ms: 120_000
            },
            RateEffect::Limited
        )
    );
    assert_eq!(
        settle::plan(&rejected("provider-unavailable"), 1, &EBAY),
        (
            Plan::Retry {
                code: "provider-unavailable".into(),
                delay_ms: 60_000
            },
            RateEffect::Unchanged
        )
    );
    assert_eq!(
        settle::plan(&rejected("rate-limited"), 50, &EBAY),
        (
            end(false, Some("attempts-exhausted"), Some("rate-limited")),
            RateEffect::Limited
        )
    );
    for code in [
        "validation",
        "authorization",
        "conflict",
        "not-found",
        "unheard-of",
    ] {
        assert_eq!(
            settle::plan(&rejected(code), 1, &EBAY),
            (end(false, Some(code), Some(code)), RateEffect::Unchanged)
        );
    }
}

#[test]
fn only_a_refusal_that_may_be_retried_gives_way_to_a_newer_change() {
    let gives_way = |code: &str, attempts| {
        let (plan, _) = settle::plan(&Answer::Rejected(code.into()), attempts, &EBAY);
        plan.replaceable().map(str::to_owned)
    };
    for code in ["rate-limited", "provider-unavailable"] {
        for attempts in [1, 50] {
            assert_eq!(gives_way(code, attempts).as_deref(), Some(code));
        }
    }
    for code in [
        "validation",
        "authorization",
        "conflict",
        "not-found",
        "unheard-of",
    ] {
        assert_eq!(gives_way(code, 50), None, "{code}");
    }
    for answer in [Answer::Succeeded, Answer::Unknown] {
        assert_eq!(settle::plan(&answer, 50, &EBAY).0.replaceable(), None);
    }
    pinned(
        RUNTIME,
        &[(
            "        const retryable = disposition.kind === \"retry\" || disposition.reason === \"attempts-exhausted\";\n        if (retryable && (await endReplacedAttempt(db, locked, result.code, terminalAt))) {\n          await recordRateResult(db, claim.providerIdentity, result, budget, terminalAt);\n          continue;\n",
            1,
        )],
    );
}

#[test]
fn a_lane_stops_on_failure_and_on_a_refused_link() {
    let success = Terminal {
        succeeded: true,
        reason: None,
        rejection: None,
    };
    assert_eq!(success.blocks(Link::Applied), None);
    assert_eq!(
        success.blocks(Link::Refused).as_deref(),
        Some("link-write-refused")
    );
    let failure = Terminal {
        succeeded: false,
        reason: Some("not-found".into()),
        rejection: Some("not-found".into()),
    };
    assert_eq!(failure.blocks(Link::Applied).as_deref(), Some("not-found"));
    assert_eq!(failure.blocks(Link::Refused).as_deref(), Some("not-found"));
}

/// The statement the link's writer runs is the incumbent's text. The rest of it
/// is the desired state crate's.
#[cfg(feature = "native-postgres")]
#[test]
fn the_link_writer_is_the_incumbent_text() {
    use crate::postgres::writers::SOURCE_CONTEXT;
    let recorder = include_str!("../../../integrations/listing-composition.ts");
    pinned(recorder, &[(SOURCE_CONTEXT, 1)]);
    pinned(
        recorder,
        &[
            ("    if (!context) return \"link-write-refused\";\n", 1),
            (
                "    return result.kind === \"applied\" || result.kind === \"unchanged\" ? \"applied\" : \"link-write-refused\";\n",
                1,
            ),
            (
                "        expectedStreamVersion: operation.sourceDesiredStateSequence,\n",
                1,
            ),
        ],
    );
}

/// What a seller takes for a run is chosen and claimed as the store chooses and claims it for one.
#[cfg(feature = "runs")]
#[test]
fn a_reservation_is_the_incumbent_text() {
    use crate::postgres::reserve::{CANDIDATES, CLAIM};
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let store = flat(include_str!("../../store.ts"));
    let chosen = [
        "WHERE operation.connection_id = $1 AND operation.operation_kind = ANY(",
        "AND operation.status = 'pending' AND (operation.next_attempt_at <= $2 OR ",
        "OR (operation.last_rejection_code = 'staged-liveSnapshot' AND operation.staged_hold_revision = operation.revision \
         AND EXISTS (SELECT 1 FROM channel_inventory_snapshots AS live \
         WHERE live.connection_id = operation.connection_id AND live.provider_key = 'tcgplayer' \
         AND live.surface = 'live' AND live.captured_at > operation.staged_hold_at)))",
        "AND lane.blocked_operation_id IS NULL",
        "AND (operation.operation_id IN (SELECT unnest(ARRAY( \
         SELECT DISTINCT ON (earliest.channel_listing_id) earliest.operation_id \
         FROM channel_outbound_operations AS earliest WHERE earliest.connection_id=$1 AND earliest.status='pending' \
         ORDER BY earliest.channel_listing_id, earliest.enqueued_at, \
         CASE earliest.operation_origin WHEN 'reconciliation-repair' THEN 1 ELSE 0 END, earliest.operation_id \
         )))) IS TRUE AND NOT EXISTS ( SELECT 1 FROM channel_outbound_operations AS active \
         WHERE active.connection_id = operation.connection_id \
         AND active.channel_listing_id = operation.channel_listing_id AND active.status = 'in-flight' )",
        "operation.enqueued_at, operation.operation_id LIMIT $3 FOR UPDATE OF operation SKIP LOCKED",
    ];
    for text in chosen {
        assert!(flat(CANDIDATES).contains(text), "{text}");
        assert_eq!(store.matches(text).count(), 1, "{text}");
    }
    // Who is asked for by hand waits for no staged hold and for no raise.
    for text in [
        "OR ($5 = 'manual' AND operation.staged_hold_count > 0) \
         OR (operation.last_rejection_code = $7 AND ($5 = 'manual' OR $8))",
        "const holdsRaises = capabilities !== undefined && ",
        "if (listingKinds.length && !raiseHold) selected = await readCandidates(input.maxOperations);",
        "[heldRaiseReason, raiseRecheckReason], raisesWait, ],",
    ] {
        assert_eq!(store.matches(text).count(), 1, "{text}");
    }
    // The store claims one after another, so it names no table for a column.
    let claimed = flat(CLAIM).replace("operation.", "");
    for (here, there) in [
        (
            "SET status = 'in-flight', revision = revision + 1, attempt_id = ",
            "$2,",
        ),
        (
            "claim_generation = claim_generation + 1, claimant_kind = ",
            "$3, ",
        ),
        (
            "claim_owner_id = ",
            "$4, reservation_id = $5, claimed_until = $6, ",
        ),
        (
            "attempt_count = attempt_count + 1, first_claimed_at = COALESCE(first_claimed_at, ",
            "$7), ",
        ),
        (
            "last_rejection_code = CASE WHEN last_rejection_code = ANY(",
            "$12::text[]) THEN NULL ",
        ),
    ] {
        assert!(claimed.contains(here), "{here}");
        assert!(store.contains(&format!("{here}{there}")), "{here}");
    }
    let contracts = include_str!("../../../domain/contracts.ts");
    let kinds = "outboundOperationKinds = [\"publish\", \"update\", \"delist\"]";
    assert!(contracts.contains(kinds));
}
