//! What an operator may set Channels' policies to at the policy console: `decodeValue` of each, which also says what
//! the policy in force is read as. Each refuses in the TypeScript's words, and the first thing that is wrong in its
//! order.

use crate::{
    NAME,
    connector::policy::PACE,
    manual::compose::{BATCH, Dial, LEASE},
    safe,
};
use chase_sets_channels_connection_health_runner::health;
use chase_sets_channels_drift_runner::policy as drift;
use chase_sets_channels_live_export_snapshot_runner::policy as transport;
use chase_sets_channels_outbound_operations_runner::budget;
use chase_sets_policy_documents::{
    Stop,
    governed::{Governed, beside},
};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

type Fields = Map<String, Value>;
type Read<T> = Result<T, Stop>;

pub static GOVERNED: &[Governed] = &[
    of(PACE.key, pace),
    of(drift::KILL_SWITCH, kill_switch),
    of(BATCH.key, batch),
    of(LEASE.key, lease),
    of(transport::KEY, connector),
    of(budget::POLICY_KEY, operations),
    of(drift::KEY, reconciliation),
    of(health::Policy::KEY, connection_health),
    of("channels.ebay-seller-setup-reconciliation", seller_setup),
];

const fn of(key: &'static str, decode: fn(&Value) -> Read<Value>) -> Governed {
    Governed {
        key,
        source: NAME,
        decode,
    }
}

fn refuse<T>(words: impl Into<String>) -> Read<T> {
    Err(Stop::Refused(words.into()))
}

/// A whole number from one to another that was given as a number.
fn whole(value: Option<&Value>, least: i64, most: i64) -> Option<i64> {
    let number = safe(value?.as_f64()?)?;
    (least..=most).contains(&number).then_some(number)
}

/// A value that has these names and no others.
fn exactly<'a, 'n>(
    value: &'a Value,
    mut names: impl ExactSizeIterator<Item = &'n str>,
) -> Option<&'a Fields> {
    let fields = value.as_object()?;
    (fields.len() == names.len() && names.all(|name| fields.contains_key(name))).then_some(fields)
}

/// The only number of a policy that has nothing else.
fn only(value: &Value, dial: &Dial, unnamed: &str, beyond: &str) -> Read<Value> {
    let Some(fields) = exactly(value, [dial.name].into_iter()) else {
        return refuse(unnamed);
    };
    match whole(fields.get(dial.name), dial.least, dial.most) {
        Some(number) => Ok(json!({ dial.name: number })),
        None => refuse(beyond),
    }
}

/// `decodeStagedImportDispatchPolicy`
fn pace(value: &Value) -> Read<Value> {
    const WORDS: &str = "staged-import-policy-unavailable";
    only(value, &PACE, WORDS, WORDS)
}

/// `decodeTcgplayerStagedImportPolicyValue`
fn batch(value: &Value) -> Read<Value> {
    if !value.is_object() {
        return refuse("TCGplayer staged import policy value must be a record.");
    }
    only(
        value,
        &BATCH,
        "TCGplayer staged import policy value must contain only maxRowsPerBatch.",
        "maxRowsPerBatch must be a safe integer from 1 through 1000000.",
    )
}

/// `decodeTcgplayerManualClaimLeasePolicyValue`
fn lease(value: &Value) -> Read<Value> {
    only(
        value,
        &LEASE,
        "TCGplayer manual claim lease policy value must contain only leaseMs.",
        "leaseMs must be a safe integer from 60000 through 7200000.",
    )
}

/// `decodeConnectorPolicy`
fn connector(value: &Value) -> Read<Value> {
    let Some(fields) = value.as_object() else {
        return refuse("connector policy must be an object.");
    };
    let is_known = |field: &String| transport::MEMBERS.iter().any(|(name, ..)| name == field);
    if !fields.keys().all(is_known) {
        return refuse("connector policy contains an unknown field.");
    }
    let read = |(name, least, most): (&str, i64, i64)| {
        let number = match fields.get(name) {
            // It came later, so a policy without it has the launch value.
            None if name == "liveExportIntervalSeconds" => {
                Some(transport::DEFAULT_INTERVAL_SECONDS)
            }
            given => whole(given, least, most),
        };
        let number = number.ok_or_else(|| Stop::refused("invalid-connector-policy"))?;
        Ok((name.to_owned(), number.into()))
    };
    let read: Read<Fields> = transport::MEMBERS.into_iter().map(read).collect();
    read.map(Value::Object)
}

/// Every refusal of `reconciliation/domain/policy.ts`, which is that of its kill switch too.
fn undriven<T>(words: impl AsRef<str>) -> Read<T> {
    refuse(format!(
        "Invalid Channels reconciliation policy: {}",
        words.as_ref()
    ))
}

/// `closed`
fn closed<'a>(value: &'a Value, names: &[&str]) -> Read<&'a Fields> {
    if !value.is_object() {
        return undriven("value must be an object.");
    }
    match exactly(value, names.iter().copied()) {
        Some(fields) => Ok(fields),
        None => undriven(format!("value must contain exactly {}.", names.join(", "))),
    }
}

/// `decodeChannelReconciliationPolicy`
fn reconciliation(value: &Value) -> Read<Value> {
    // The last one came later, so a policy without it has the launch value.
    let (later, ..) = drift::MEMBERS[drift::MEMBERS.len() - 1];
    let is_given = |name: &str| name != later || value.get(later).is_some();
    let names = drift::MEMBERS.map(|(name, ..)| name);
    let named: Vec<&str> = names.into_iter().filter(|name| is_given(name)).collect();
    let fields = closed(value, &named)?;
    let read = |(name, least, most, launch): (&str, i64, i64, i64)| {
        let number = if is_given(name) {
            whole(fields.get(name), least, most)
        } else {
            Some(launch)
        };
        match number {
            Some(number) => Ok((name.to_owned(), number.into())),
            None => undriven(format!("{name} must be an integer from {least} to {most}.")),
        }
    };
    let read: Read<Fields> = drift::MEMBERS.into_iter().map(read).collect();
    read.map(Value::Object)
}

/// `decodeChannelOutboundKillSwitchPolicy`
fn kill_switch(value: &Value) -> Read<Value> {
    const NAMES: [&str; 2] = ["heldProviderKeys", "heldConnectionIds"];
    let fields = closed(value, &NAMES)?;
    let (most, longest) = drift::HELD;
    let read = |name: &str| {
        let held = fields.get(name).and_then(Value::as_array);
        let Some(held) = held.filter(|held| held.len() <= most) else {
            return undriven(format!("{name} must contain at most {most} entries."));
        };
        let is_bounded = |text: &&str| (1..=longest).contains(&js::length(text));
        let texts = held.iter().map(|one| one.as_str().filter(is_bounded));
        let Some(texts) = texts.collect::<Option<Vec<&str>>>() else {
            return undriven(format!("{name} entry is invalid."));
        };
        if !texts.is_sorted_by(|a, b| a.encode_utf16().lt(b.encode_utf16())) {
            return undriven(format!("{name} must be unique and ascending."));
        }
        Ok((name.to_owned(), texts.into()))
    };
    let read: Read<Fields> = NAMES.into_iter().map(read).collect();
    read.map(Value::Object)
}

/// Every refusal of `outbound-sync/domain/policy.ts`.
fn unbudgeted<T>(words: impl AsRef<str>) -> Read<T> {
    refuse(format!(
        "Invalid channels outbound operation budget policy: {}",
        words.as_ref()
    ))
}

/// `closedRecord`, which does not miss a name that is not there.
fn known<'a>(value: &'a Value, names: &[&str], label: &str) -> Read<&'a Fields> {
    let Some(fields) = value.as_object() else {
        return unbudgeted("value must be an object.");
    };
    match beside(fields, names) {
        Some(name) => unbudgeted(format!("{label}.{name} is unknown.")),
        None => Ok(fields),
    }
}

/// `decodeOutboundOperationBudgetPolicy`
fn operations(value: &Value) -> Read<Value> {
    const MULTIPLIER: &str = "incidentMultiplier";
    let names = [MULTIPLIER, "providers"];
    let fields = known(value, &names, "outbound operation budget policy")?;
    let multiplier = fields.get(MULTIPLIER).filter(|value| {
        let number = value.as_f64();
        number.is_some_and(|number| (0.1..=10.0).contains(&number))
    });
    let Some(multiplier) = multiplier else {
        return unbudgeted("incidentMultiplier must be a number from 0.1 to 10.");
    };
    let Some(providers) = fields.get("providers").and_then(Value::as_object) else {
        return unbudgeted("value must be an object.");
    };
    // JavaScript walks the names that are a place in a list before the others, and no provider has such a name.
    let first = beside(providers, &[]).and_then(|first| providers.get_key_value(first));
    let read = first.into_iter().chain(providers).map(|(name, limits)| {
        if !budget::identity_key(name) {
            return unbudgeted(format!("providers.{name} key is invalid."));
        }
        Ok((name.clone(), provider(name, limits)?))
    });
    let providers = read.collect::<Read<Fields>>()?;
    Ok(json!({ MULTIPLIER: multiplier, "providers": providers }))
}

/// What one provider has instead of its usual budget.
fn provider(provider: &str, limits: &Value) -> Read<Value> {
    const BASE: &str = "baseBackoffMs";
    const LONGEST: &str = "maxBackoffMs";
    const DISABLED: &str = "disabled";
    const DAY: i64 = 86_400_000;
    const DIALS: [(&str, i64, i64); 6] = [
        ("maxRequestsPerWindow", 1, 1_000_000),
        ("windowMs", 1_000, DAY),
        ("maxInFlightPerConnection", 1, 1_000),
        ("maxAttempts", 1, 50),
        (BASE, 1, DAY),
        (LONGEST, 1, DAY),
    ];
    let mut names = DIALS.map(|(name, ..)| name).to_vec();
    names.push(DISABLED);
    let fields = known(limits, &names, &format!("providers.{provider}"))?;
    let mut read = Fields::new();
    for (name, least, most) in DIALS {
        let Some(given) = fields.get(name) else {
            continue;
        };
        let Some(number) = whole(Some(given), least, most) else {
            return unbudgeted(format!(
                "{provider}.{name} must be an integer from {least} to {most}."
            ));
        };
        read.insert(name.into(), number.into());
    }
    match fields.get(DISABLED) {
        None => {}
        Some(Value::Bool(is_disabled)) => {
            read.insert(DISABLED.into(), (*is_disabled).into());
        }
        Some(_) => return unbudgeted(format!("{provider}.disabled must be boolean.")),
    }
    let wait = |name, launch| read.get(name).and_then(Value::as_i64).unwrap_or(launch);
    let base = wait(BASE, budget::FALLBACK.base_backoff_ms);
    if wait(LONGEST, budget::FALLBACK.max_backoff_ms) < base {
        return unbudgeted(format!(
            "{provider}.maxBackoffMs must be at least baseBackoffMs."
        ));
    }
    Ok(Value::Object(read))
}

/// `decodeChannelHealthPolicy`
fn connection_health(value: &Value) -> Read<Value> {
    const NAMES: [&str; 3] = [
        "windowSeconds",
        "consecutiveFailureThreshold",
        "failureBudgetCount",
    ];
    const MOST: i64 = 2_592_000;
    let invalid = || Stop::refused("invalid-health-contract");
    let fields = exactly(value, NAMES.into_iter()).ok_or_else(invalid)?;
    let read = |name: &str| {
        let number = whole(fields.get(name), 1, MOST).ok_or_else(invalid)?;
        Ok((name.to_owned(), number.into()))
    };
    let read: Read<Fields> = NAMES.into_iter().map(read).collect();
    read.map(Value::Object)
}

/// `decodeValue` of `ebaySellerSetupReconciliationPolicy`, which has one value and no other.
fn seller_setup(value: &Value) -> Read<Value> {
    let right = json!({
        "cadenceSeconds": 86_400,
        "retryBackoffSeconds": [60, 300, 1_800, 7_200],
        "maxAttempts": 5,
    });
    let names = ["cadenceSeconds", "retryBackoffSeconds", "maxAttempts"];
    let Some(fields) = exactly(value, names.into_iter()) else {
        return refuse("invalid-provider-response");
    };
    // A number is the same however it was written.
    let is_right = |name: &&str| js::stringify(&fields[*name]) == js::stringify(&right[*name]);
    if names.iter().all(is_right) {
        return Ok(right);
    }
    refuse("invalid-selection")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::incumbent_tests::{hash, part};

    fn judged(key: &str, value: Value) -> Result<String, String> {
        let governed = GOVERNED.iter().find(|governed| governed.key == key);
        match (governed.unwrap().decode)(&value) {
            Ok(value) => Ok(js::stringify(&value)),
            Err(Stop::Refused(words)) => Err(words),
            Err(other) => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_pace_is_one_whole_number() {
        let judge = |value| judged("channels.tcgplayer-staged-import-dispatch", value);
        let name = "minimumRequestStartIntervalSeconds";
        for right in [json!(60), json!(600), json!(6e1)] {
            let told = js::stringify(&json!({ name: right }));
            assert_eq!(judge(json!({ name: right })), Ok(told));
        }
        for wrong in [
            json!({ name: 59 }),
            json!({ name: 601 }),
            json!({ name: 60.5 }),
            json!({ name: "60" }),
            json!({ name: 60, "more": 1 }),
            json!({}),
            json!([60]),
        ] {
            let told = judge(wrong.clone()).unwrap_err();
            assert_eq!(told, "staged-import-policy-unavailable", "{wrong}");
        }
    }

    #[test]
    fn what_is_held_is_named_once_and_in_order() {
        let judge = |providers: Value, connections: Value| {
            let value = json!({ "heldConnectionIds": connections, "heldProviderKeys": providers });
            judged("channels.outbound-kill-switch", value)
        };
        // JavaScript compares halves of a character, so this dragon is before the last character of the plane below.
        let held = json!(["a", "b", "\u{1f409}", "\u{ffff}"]);
        let told = json!({ "heldProviderKeys": held, "heldConnectionIds": [] });
        assert_eq!(judge(held, json!([])), Ok(js::stringify(&told)));
        let refused = |words: &str| Err(format!("Invalid Channels reconciliation policy: {words}"));
        let many: Vec<String> = (0..1_001).map(|n| format!("{n:04}")).collect();
        assert!(judge(json!(many[1..]), json!([])).is_ok());
        for (held, words) in [
            (json!(many), "must contain at most 1000 entries."),
            (json!("a"), "must contain at most 1000 entries."),
            (json!(["b", "a", 1]), "entry is invalid."),
            (json!([""]), "entry is invalid."),
            (json!(["\u{1f409}".repeat(65)]), "entry is invalid."),
            (json!(["a", "a"]), "must be unique and ascending."),
            (json!(["b", "a"]), "must be unique and ascending."),
        ] {
            let first = judge(held.clone(), json!(0));
            assert_eq!(first, refused(&format!("heldProviderKeys {words}")));
            let second = judge(json!([]), held);
            assert_eq!(second, refused(&format!("heldConnectionIds {words}")));
        }
        let key = "channels.outbound-kill-switch";
        let all = "value must contain exactly heldProviderKeys, heldConnectionIds.";
        assert_eq!(judged(key, json!({ "heldProviderKeys": [] })), refused(all));
        assert_eq!(judged(key, json!([])), refused("value must be an object."));
    }

    #[test]
    fn a_provider_is_judged_in_the_order_of_the_typescript() {
        let judge = |value| judged("channels.outbound-operation-budget", value);
        let of = |providers: Value| {
            let told = judge(json!({ "incidentMultiplier": 1, "providers": providers }));
            let prefix = "Invalid channels outbound operation budget policy: ";
            told.map_err(|words| words.strip_prefix(prefix).unwrap().to_owned())
        };
        let refused = |words: &str| Err(words.to_owned());
        let limits = json!({ "disabled": false, "maxBackoffMs": 1000, "windowMs": 1e3 });
        let told = r#"{"incidentMultiplier":1,"providers":{"b-2:sandbox":{"windowMs":1000,"maxBackoffMs":1000,"disabled":false},"a:production":{}}}"#;
        assert_eq!(
            of(json!({ "b-2:sandbox": limits, "a:production": {} })),
            Ok(told.into())
        );
        for (providers, words) in [
            (json!([]), "value must be an object."),
            (
                json!({ "a:sandbox": [], "B": {}, "9": 1, "10": 1 }),
                "providers.9 key is invalid.",
            ),
            (
                json!({ "a:sandbox": [], "B": {} }),
                "value must be an object.",
            ),
            (
                json!({ "a:sandbox": { "b": 1, "7": 1, "windowMs": 0 } }),
                "providers.a:sandbox.7 is unknown.",
            ),
            (
                json!({ "a:sandbox": { "maxAttempts": 51, "windowMs": 999 } }),
                "a:sandbox.windowMs must be an integer from 1000 to 86400000.",
            ),
            (
                json!({ "a:sandbox": { "maxAttempts": null } }),
                "a:sandbox.maxAttempts must be an integer from 1 to 50.",
            ),
            (
                json!({ "a:sandbox": { "disabled": 1, "maxBackoffMs": 999 } }),
                "a:sandbox.disabled must be boolean.",
            ),
            (
                json!({ "a:sandbox": { "maxBackoffMs": 999 } }),
                "a:sandbox.maxBackoffMs must be at least baseBackoffMs.",
            ),
            (
                json!({ "a:sandbox": { "baseBackoffMs": 300_001 } }),
                "a:sandbox.maxBackoffMs must be at least baseBackoffMs.",
            ),
        ] {
            assert_eq!(of(providers), refused(words));
        }
        let told = judge(json!({ "incidentMultiplier": 11, "providers": 1 })).unwrap_err();
        assert!(told.ends_with("incidentMultiplier must be a number from 0.1 to 10."));
        let told = judge(json!({ "b": 1, "incidentMultiplier": 11 })).unwrap_err();
        assert!(told.ends_with("outbound operation budget policy.b is unknown."));
    }

    #[test]
    fn what_came_later_may_be_missing() {
        let key = "channels.connector-transport";
        let mut value = json!({
            "leaseMs": 60_000, "pollWindowSeconds": 1, "maxOperationsPerClaim": 1,
            "maxIngestBytes": 1_048_576, "maxIngestRecords": 1,
        });
        let told = judged(key, value.clone()).unwrap();
        assert!(told.ends_with(r#""maxIngestRecords":1,"liveExportIntervalSeconds":21600}"#));
        value["liveExportIntervalSeconds"] = Value::Null;
        let refused = |words: &str| Err(words.to_owned());
        assert_eq!(
            judged(key, value.clone()),
            refused("invalid-connector-policy")
        );
        value["more"] = 1.into();
        let words = "connector policy contains an unknown field.";
        assert_eq!(judged(key, value), refused(words));

        let key = "channels.reconciliation";
        let mut value = json!({
            "cadenceMs": 60_000, "saleLookbackMs": 3_600_000, "backdatingAttentionAfterMs": -0.0,
            "gapPersistenceRuns": 1, "maxListingsPerRun": 1, "maxSaleLinesPerRun": 1,
            "attentionListingLimit": 1,
        });
        let told = judged(key, value.clone()).unwrap();
        assert!(told.contains(r#""backdatingAttentionAfterMs":0,"#));
        assert!(told.ends_with(r#""attentionListingLimit":1,"snapshotMaxAgeMs":86400000}"#));
        let words = "Invalid Channels reconciliation policy: ";
        value["snapshotMaxAgeMs"] = Value::Null;
        let last = "snapshotMaxAgeMs must be an integer from 1 to 7776000000.";
        assert_eq!(
            judged(key, value.clone()),
            refused(&format!("{words}{last}"))
        );
        value["cadenceMs"] = 1.into();
        let first = "cadenceMs must be an integer from 60000 to 86400000.";
        assert_eq!(
            judged(key, value.clone()),
            refused(&format!("{words}{first}"))
        );
        value.as_object_mut().unwrap().shift_remove("cadenceMs");
        let told = judged(key, value).unwrap_err();
        assert!(told.ends_with("attentionListingLimit, snapshotMaxAgeMs."));
    }

    #[test]
    fn the_checks_of_a_setup_are_as_they_are() {
        let judge = |value| judged("channels.ebay-seller-setup-reconciliation", value);
        let of = |cadence: Value, waits: Value| json!({ "maxAttempts": 5, "retryBackoffSeconds": waits, "cadenceSeconds": cadence });
        let waits = json!([60, 300, 1800, 7200]);
        let told =
            r#"{"cadenceSeconds":86400,"retryBackoffSeconds":[60,300,1800,7200],"maxAttempts":5}"#;
        assert_eq!(judge(of(json!(86400.0), waits.clone())), Ok(told.into()));
        for wrong in [
            of(json!("86400"), waits),
            of(json!(86400), json!([60, 300, 1800])),
        ] {
            assert_eq!(judge(wrong), Err("invalid-selection".into()));
        }
        assert_eq!(judge(json!({})), Err("invalid-provider-response".into()));
    }

    #[test]
    fn the_rules_are_those_of_the_typescript() {
        let pins = [
            (
                include_str!("../../../../connector-feed/domain/staged-import-dispatch-policy.ts"),
                "export function decodeStagedImportDispatchPolicy(",
                "\n}\n",
                0x27cf_67fb_6082_c48a,
            ),
            (
                include_str!("../../../../connector-client/domain/extension-records.ts"),
                "export function closedRecord(",
                "\n}\n",
                0x214c_b9b5_13cf_7d5f,
            ),
            (
                include_str!("../../../../reconciliation/domain/policy.ts"),
                "export function decodeChannelReconciliationPolicy(",
                "",
                0xb5a1_066c_73d8_3e0a,
            ),
            (
                include_str!("../../../../tcgplayer-csv/domain/policy.ts"),
                "export function decodeTcgplayerStagedImportPolicyValue(",
                "export const",
                0x628f_5668_9c9d_a6f6,
            ),
            (
                include_str!("../../../../manual-sync/domain/policy.ts"),
                "export function decodeTcgplayerManualClaimLeasePolicyValue(",
                "export const",
                0x91a9_f24a_9514_41f1,
            ),
            (
                include_str!("../../../../connector-feed/domain/policy.ts"),
                "export const connectorPolicyKeys =",
                "",
                0x1fec_76da_3a5a_dbaa,
            ),
            (
                include_str!("../../../../connections/domain/validation.ts"),
                "export function assertClosedRecord(",
                "\n}\n",
                0xbafc_0e3a_91d6_d834,
            ),
            (
                include_str!("../../../../manual-sync/domain/contracts.ts"),
                "  configuredBounds: ",
                "  }),\n",
                0xee46_544b_e2dd_feab,
            ),
            (
                include_str!("../../../../outbound-sync/domain/policy.ts"),
                "export function decodeOutboundOperationBudgetPolicy(",
                "export function",
                0x4d57_d3f3_77c7_a0ed,
            ),
            (
                include_str!("../../../../outbound-sync/domain/policy.ts"),
                "function asRecord(",
                "",
                0x2c5b_0710_5fd5_f7a3,
            ),
            (
                include_str!("../../../../connection-health/domain/codecs.ts"),
                "export function closed(",
                "function count(",
                0xcff8_5a64_6aab_e328,
            ),
            (
                include_str!("../../../../connection-health/domain/codecs.ts"),
                "export function decodeChannelHealthPolicy(",
                "\n}\n",
                0xbed2_d0f5_993e_c467,
            ),
            (
                include_str!("../../../../ebay-connection/domain/setup-reconciliation.ts"),
                "const tuple =",
                "export const ebaySellerSetupFallbackRevision",
                0x605c_e5df_074e_18e7,
            ),
            (
                include_str!("../../../../ebay-connection/domain/oauth.ts"),
                "export function closed(",
                "\n}\n",
                0x43ca_cc9c_701e_ce86,
            ),
        ];
        for (source, from, to, pin) in pins {
            let now = hash(&part(source, from, to));
            assert_eq!(now, pin, "{from} is {now:#018x} now");
        }
    }
}
