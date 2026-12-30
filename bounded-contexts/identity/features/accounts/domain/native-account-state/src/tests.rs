use super::*;
use serde_json::json;

fn event(kind: &str, payload: Value) -> (String, Value) {
    (format!("identity.account.{kind}"), payload)
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let domain = include_str!("../../domain.ts");
    let facts =
        include_str!("../../../../../../../contracts/event-core/public-event-payloads/identity.ts");
    let pins = [
        (
            domain,
            "export const initialAccountState",
            "export const accountBadgeKeys",
            0xee7c_6f71_4a7b_6dcf,
        ),
        (
            domain,
            "export const evolveAccount",
            "// An account's legal",
            0xe329_9b1b_9c50_4661,
        ),
        (
            domain,
            "export function parseAccountEnforcementData",
            "function parseNewAccountEnforcementData",
            0x987a_9e63_cde5_2e04,
        ),
        (
            domain,
            "function parseAccountEnforcementReference(",
            "function normalizeIsoTimestamp(",
            0xe90a_a90b_51dc_030b,
        ),
        (
            domain,
            "function sortAccountBadges(",
            "",
            0x385d_7c39_4a2e_ef69,
        ),
        (
            facts,
            "export const accountEnforcementReasonCodes",
            "export type AccountEnforcementReference ",
            0xa5cd_d7e8_5bec_8b1f,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let start = text.find(from).unwrap();
            let end = match *to {
                "" => text.len(),
                to => start + text[start..].find(to).unwrap(),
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
}

/// What a read tells of an account whose row is not there yet.
#[test]
fn what_an_account_shows_folds_as_the_incumbents() {
    let created = event(
        "created",
        json!({ "accountId": "acc_1", "name": "Seller", "accountType": "personal", "displayName": "Shop" }),
    );
    let assigned = |key: &str| event("badge-assigned", json!({ "badgeKey": key }));
    let founder = event(
        "badge-assigned",
        json!({ "badgeKey": FOUNDING, "founderNumber": 7 }),
    );
    let window = event(
        "founders-window-opened",
        json!({ "betaAccessStartedAt": "1", "foundersWindowEndsAt": "2" }),
    );
    let renamed = event(
        "profile-updated",
        json!({ "name": "Seller Two", "displayName": "Shop Two" }),
    );
    let mut history = vec![
        created,
        assigned("trusted-seller"),
        founder,
        assigned("trusted-seller"),
        // Without a number the one that is there stays.
        assigned(FOUNDING),
        window,
        renamed,
    ];
    let removed = event("badge-removed", json!({ "badgeKey": FOUNDING }));
    let told = |history: &[(String, Value)]| {
        let account = fold(history.iter().map(|(kind, data)| (kind.as_str(), data))).unwrap();
        json!([
            account.name,
            account.account_type,
            account.display_name,
            account.badges,
            account.founder_number,
            account
                .window
                .map(|window| [window.started_at, window.ends_at]),
        ])
    };
    assert_eq!(
        told(&history),
        json!([
            "Seller Two",
            "personal",
            "Shop Two",
            [FOUNDING, "trusted-seller"],
            7,
            ["1", "2"]
        ])
    );
    history.push(removed);
    assert_eq!(
        told(&history),
        json!([
            "Seller Two",
            "personal",
            "Shop Two",
            ["trusted-seller"],
            null,
            ["1", "2"]
        ])
    );
    history.push(history[0].clone());
    assert_eq!(
        told(&history),
        json!(["Seller", "personal", "Shop", [], null, null])
    );
}

/// The profile redaction runner's tests cover the rest of the enforcement records.
#[test]
fn an_enforcement_may_name_any_support_request() {
    let suspended = |request: Value| {
        let history = [
            event("created", json!({ "accountId": "acc_1", "name": "Seller" })),
            event(
                "suspended",
                json!({ "enforcement": {
                    "version": 1,
                    "enforcementActionId": "enf_01ARZ3NDEKTSV4RRFFQ69G5FAV",
                    "reason": "policy-violation",
                    "reference": { "kind": "support-request", "supportRequestId": request },
                } }),
            ),
        ];
        fold(history.iter().map(|(kind, data)| (kind.as_str(), data)))
            .map(|account| account.status == Status::Suspended)
    };
    for request in [
        "sup_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        "sup_0123456789abcdef0123456789",
        "sup_seed_case_1",
    ] {
        assert_eq!(suspended(json!(request)), Ok(true), "{request}");
    }
    for request in [json!("sup_1"), json!("sup_seed_"), json!(1), Value::Null] {
        assert_eq!(
            suspended(request.clone()),
            Err(Refused::Throws),
            "{request}"
        );
    }
}

#[test]
fn the_window_and_the_founding_badge_fold_as_the_incumbents() {
    let created = || event("created", json!({ "accountId": "acc_1", "name": "Seller" }));
    let opened = || event("founders-window-opened", json!({}));
    let badge = |kind: &str, key: Value| event(kind, json!({ "badgeKey": key }));
    let read = |history: Vec<(String, Value)>| {
        fold(history.iter().map(|(kind, data)| (kind.as_str(), data))).map(|account| {
            (
                account.id.cloned(),
                account.founders_window,
                account.founding,
            )
        })
    };
    let id = Some(json!("acc_1"));
    assert_eq!(read(vec![]), Ok((Some(Value::Null), false, false)));
    assert_eq!(read(vec![created()]), Ok((id.clone(), false, false)));
    let assigned = || badge("badge-assigned", json!(FOUNDING));
    assert_eq!(
        read(vec![created(), opened(), assigned(), assigned()]),
        Ok((id.clone(), true, true))
    );
    // Another badge is neither assigned as this one nor removes it.
    let other = json!("trusted-seller");
    assert_eq!(
        read(vec![created(), badge("badge-assigned", other.clone())]),
        Ok((id.clone(), false, false))
    );
    assert_eq!(
        read(vec![created(), assigned(), badge("badge-removed", other)]),
        Ok((id.clone(), false, true))
    );
    let removed = badge("badge-removed", json!(FOUNDING));
    assert_eq!(
        read(vec![created(), assigned(), removed]),
        Ok((id.clone(), false, false))
    );
    // A creation starts over.
    assert_eq!(
        read(vec![created(), opened(), assigned(), created()]),
        Ok((id, false, false))
    );
    assert_eq!(
        read(vec![event("archived", json!({}))]),
        Err(Refused::Throws)
    );
    assert_eq!(
        read(vec![badge("badge-assigned", json!(4))]),
        Err(Refused::Unported)
    );
}
