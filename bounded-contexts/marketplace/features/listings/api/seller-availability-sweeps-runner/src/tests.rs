use super::*;

const QUERIES_TS: &str = include_str!("../../../read-model/queries.ts");
const RUNTIME_TS: &str = include_str!("../../runtime.ts");
const DOMAIN_TS: &str = include_str!("../../../domain/seller-listing-availability.ts");
const JOBS_TS: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");

const AWAY: &str = "2030-01-05T00:00:00.000Z";
const NOW: &str = "2030-01-05T00:01:00.000Z";

fn history(events: &[(&str, Value)]) -> Vec<Fact> {
    let fact = |(index, (kind, payload)): (usize, &(&str, Value))| Fact {
        id: format!("evt_{index}"),
        stream: stream("acc_1"),
        version: index as i64 + 1,
        position: index as i64 + 1,
        kind: (*kind).to_owned(),
        payload: payload.clone(),
        recorded_at: AWAY.into(),
        occurred_at: AWAY.into(),
        trace_id: None,
    };
    events.iter().enumerate().map(fact).collect()
}

fn away(until: Value) -> Value {
    json!({
        "accountId": "acc_1", "reasonCategory": "travel", "availableAgainOn": "2030-01-05",
        "availableAgainAt": until, "disabledAt": "2030-01-01T00:00:00.000Z", "disabledBy": "seller",
    })
}

fn due(side: Side) -> Restore {
    Restore {
        account: "acc_1".into(),
        side,
        due: "2030-01-05 00:00:00+00".into(),
    }
}

#[test]
fn a_side_resumes_only_at_the_instant_that_was_read_as_due() {
    let both = history(&[
        (DISABLED, away(AWAY.into())),
        (OFFERS_DISABLED, away(AWAY.into())),
    ]);
    let data = json!({ "accountId": "acc_1", "enabledAt": NOW, "enabledBy": "scheduled" });
    for (side, kind) in [(Side::Listings, ENABLED), (Side::Offers, OFFERS_ENABLED)] {
        let resumed = restore(&both, &due(side), NOW);
        assert_eq!(resumed, Ok(vec![(kind, data.clone())]));
    }
    let later = json!("2030-01-06T00:00:00.000Z");
    let mut legacy = away(Value::Null);
    legacy.as_object_mut().unwrap().remove("availableAgainAt");
    for events in [
        vec![],
        vec![(DISABLED, away(AWAY.into())), (ENABLED, json!({}))],
        vec![(DISABLED, away(AWAY.into())), (DISABLED, away(later))],
        vec![(DISABLED, away(Value::Null))],
        vec![(DISABLED, legacy)],
        vec![(OFFERS_DISABLED, away(AWAY.into()))],
    ] {
        let kept = restore(&history(&events), &due(Side::Listings), NOW);
        assert_eq!(kept, Ok(vec![]));
    }
    // The payload names the trimmed account, the stream the stored one.
    let padded = Restore {
        account: " acc_1\u{a0}".into(),
        ..due(Side::Listings)
    };
    assert_eq!(restore(&both, &padded, NOW), Ok(vec![(ENABLED, data)]));
    let blank = Restore {
        account: " ".into(),
        ..due(Side::Listings)
    };
    assert_eq!(restore(&both, &blank, NOW), Err(Stop::Refused));
    let unknown = history(&[("marketplace.seller-listing-availability.else", json!({}))]);
    let refused = restore(&unknown, &due(Side::Offers), NOW);
    assert_eq!(refused, Err(Stop::Refused));
}

fn window(scope: Option<&str>, ends: Value) -> Value {
    let mut data = json!({
        "accountId": "acc_1", "startsAt": AWAY, "endsAt": ends, "reasonCategory": "travel",
        "scheduledAt": "2030-01-01T00:00:00.000Z",
    });
    if let Some(scope) = scope {
        data["scope"] = scope.into();
    }
    data
}

fn starting(scope: &str, ends: Option<&str>) -> AwayStart {
    AwayStart {
        account: "acc_1".into(),
        starts: "2030-01-05 00:00:00+00".into(),
        ends: ends.map(str::to_owned),
        reason: Some("travel".into()),
        scope: Some(scope.into()),
    }
}

#[test]
fn a_window_starts_the_sides_it_covers_from_its_own_start() {
    let ends = "2030-01-09T12:00:00.000Z";
    let row_ends = Some("2030-01-09 12:00:00+00");
    let data = json!({
        "accountId": "acc_1", "reasonCategory": "travel", "availableAgainOn": "2030-01-09",
        "availableAgainAt": ends, "disabledAt": "2030-01-05 00:00:00+00", "disabledBy": "scheduled",
    });
    for (stored, scope, kinds) in [
        (None, "listings", &[DISABLED][..]),
        (Some("listings"), "listings", &[DISABLED]),
        (Some("offers"), "offers", &[OFFERS_DISABLED]),
        (Some("both"), "both", &[DISABLED, OFFERS_DISABLED]),
    ] {
        let events = history(&[(WINDOW_SCHEDULED, window(stored, ends.into()))]);
        let expected: Decided = kinds.iter().map(|kind| (*kind, data.clone())).collect();
        assert_eq!(start(&events, &starting(scope, row_ends)), Ok(expected));
    }
    // With no planned return both of its members are null.
    let open = history(&[(WINDOW_SCHEDULED, window(None, Value::Null))]);
    let events = start(&open, &starting("listings", None)).unwrap();
    assert_eq!(events[0].1["availableAgainOn"], Value::Null);
    assert_eq!(events[0].1["availableAgainAt"], Value::Null);
}

#[test]
fn a_window_that_changed_or_ended_since_it_was_read_starts_nothing() {
    let scheduled = || (WINDOW_SCHEDULED, window(Some("both"), Value::Null));
    let command = starting("both", None);
    let mut moved = scheduled();
    moved.1["startsAt"] = "2030-01-06T00:00:00.000Z".into();
    let mut other = scheduled();
    other.1["reasonCategory"] = "audit".into();
    let ending = window(Some("both"), "2030-01-09T00:00:00.000Z".into());
    for events in [
        vec![],
        vec![scheduled(), (WINDOW_CANCELLED, json!({}))],
        vec![scheduled(), (DISABLED, away(Value::Null))],
        vec![scheduled(), (OFFERS_DISABLED, away(Value::Null))],
        vec![(WINDOW_SCHEDULED, window(Some("offers"), Value::Null))],
        vec![moved],
        vec![other],
        vec![(WINDOW_SCHEDULED, ending)],
    ] {
        assert_eq!(start(&history(&events), &command), Ok(vec![]));
    }
    // Neither of these ends it.
    let events = [
        scheduled(),
        (COMMITMENT_CHECKED, json!({})),
        (ENABLED, json!({})),
    ];
    assert_eq!(start(&history(&events), &command).unwrap().len(), 2);
}

#[test]
fn an_internal_pause_keeps_the_offers_part_of_a_window() {
    let mut pause = away(Value::Null);
    pause["preserveOtherSide"] = true.into();
    for scope in ["both", "offers"] {
        let events = history(&[
            (WINDOW_SCHEDULED, window(Some(scope), Value::Null)),
            (DISABLED, pause.clone()),
        ]);
        assert_eq!(start(&events, &starting("both", None)), Ok(vec![]));
        let started = start(&events, &starting("offers", None)).unwrap();
        assert_eq!(started.len(), 1);
        assert_eq!(started[0].0, OFFERS_DISABLED);
    }
    let events = history(&[
        (WINDOW_SCHEDULED, window(None, Value::Null)),
        (DISABLED, pause),
    ]);
    assert_eq!(start(&events, &starting("listings", None)), Ok(vec![]));
}

/// The command schedules a window only while both sides are available, but the
/// decision does not rely on that. A side away just so is left alone.
#[test]
fn a_side_already_away_just_so_is_left_alone() {
    let ends = "2030-01-09T12:00:00.000Z";
    let paused = |on: Option<Value>, until: Value| {
        let mut data = away(until);
        match on {
            Some(on) => data["availableAgainOn"] = on,
            None => drop(data.as_object_mut().unwrap().remove("availableAgainOn")),
        }
        history(&[
            (DISABLED, data),
            (WINDOW_SCHEDULED, window(None, ends.into())),
        ])
    };
    let command = starting("listings", Some("2030-01-09 12:00:00+00"));
    let same = paused(Some("2030-01-09".into()), ends.into());
    assert_eq!(start(&same, &command), Ok(vec![]));
    for events in [
        paused(Some("2030-01-08".into()), ends.into()),
        paused(None, ends.into()),
        paused(Some("2030-01-09".into()), Value::Null),
    ] {
        assert_eq!(start(&events, &command).unwrap().len(), 1);
    }
}

#[test]
fn a_window_that_ends_before_it_starts_is_refused() {
    let events = history(&[(WINDOW_SCHEDULED, window(None, AWAY.into()))]);
    let command = starting("listings", Some("2030-01-05 00:00:00+00"));
    assert_eq!(start(&events, &command), Err(Stop::Refused));
}

#[test]
fn instants_compare_by_value_and_an_unread_time_stops() {
    let iso = json!(AWAY);
    for (a, b, expected) in [
        (Some("2030-01-05 00:00:00+00"), Some(&iso), Ok(true)),
        (Some("2030-01-04 18:00:00-06"), Some(&iso), Ok(true)),
        (Some("infinity"), Some(&iso), Ok(false)),
        (None, Some(&Value::Null), Ok(true)),
        (None, None, Ok(true)),
        (None, Some(&iso), Ok(false)),
        (Some("05/01/2030"), Some(&iso), Err(Stop::Time)),
        (Some(AWAY), Some(&json!(7)), Err(Stop::Time)),
    ] {
        assert_eq!(same_instant(a, b), expected, "{a:?} {b:?}");
    }
    assert_eq!(instant(Some("infinity")), Err(Stop::Refused));
    assert_eq!(instant(Some(" ")), Ok(None));
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_due_reads_are_the_incumbent_text() {
    let source = QUERIES_TS.replace('\r', "");
    for sql in [postgres::RESTORES, postgres::STARTS] {
        let sql = sql.replace("$1::text::timestamptz", "$1::timestamptz");
        assert_eq!(source.matches(&format!("`{sql}`,\n")).count(), 1, "{sql}");
    }
}

/// The incumbent's text this port was written from. A change there changes what
/// the sweeps append, so port it before moving its pin.
#[test]
fn the_rules_are_the_incumbent_text() {
    let restores = "        \"marketplace.seller-availability-restore-sweep\",";
    let starts = "        \"marketplace.seller-away-window-start-sweep\",";
    let disable = "    case \"DisableSellerListingAvailability\": {";
    let enable = "    case \"EnableSellerListingAvailability\": {";
    let pins = [
        (
            QUERIES_TS,
            "export async function listDueSellerAvailabilityRestores(",
            "\n}\n",
            0xd63e_a439_0fc2_eee9,
        ),
        (
            QUERIES_TS,
            "export async function listDueSellerAwayWindowStarts(",
            "\n}\n",
            0x41fb_a85a_71ce_125e,
        ),
        (
            DOMAIN_TS,
            "function assert(",
            "\nexport const decide",
            0xd16a_9181_66ea_7546,
        ),
        (DOMAIN_TS, disable, "\n    case ", 0x615b_142e_3540_e78d),
        (DOMAIN_TS, enable, "\n    case ", 0x7995_19e0_6a45_73b3),
        (
            DOMAIN_TS,
            "export const evolveSellerListingAvailability",
            "\n};\n",
            0xd0fc_385f_b2bd_685b,
        ),
        (
            RUNTIME_TS,
            "    sweepDueSellerAvailabilityRestores: async",
            "\n    },\n",
            0x28f0_1e42_df31_5c85,
        ),
        (
            RUNTIME_TS,
            "    sweepDueSellerAwayWindowStarts: async",
            "\n    },\n",
            0x8ae6_b95d_ba7f_0003,
        ),
        (
            JOBS_TS,
            "const SYSTEM_CONTEXT",
            "\n};\n",
            0xa2a2_28da_8eb2_225b,
        ),
        (JOBS_TS, restores, "\n      ),\n", 0xc680_fb50_d441_9ddd),
        (JOBS_TS, starts, "\n      ),\n", 0x4985_a18d_aacc_4168),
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
