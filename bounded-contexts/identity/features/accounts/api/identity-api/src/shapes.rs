//! What an event of an owner has to say to be believed: `validateOwnerEvent` of `domain/owner-event.ts`.

use crate::attempts::{closed, is_digest};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use chase_sets_reported_content_facts::strict_ulid;
use serde_json::Value;

/// `ROLE_KEYS`, from the one that may do least. Nobody can give the last.
pub const ROLES: [&str; 5] = [
    "viewer",
    "fulfillment",
    "manager",
    "owner",
    "platform-admin",
];

type Check = fn(&Value) -> bool;
/// A field, whether it has to be there, and what it may be.
type Field = (&'static str, bool, Check);

/// Whether this is an event of a person, an account, an invitation, a membership, an address, a consent or a key,
/// with what one says and no more.
pub fn is_event(kind: &str, payload: &Value) -> bool {
    let kind = kind.strip_prefix("identity.");
    match kind.and_then(|kind| kind.split_once('.')) {
        Some(("user", kind)) => is_users(kind, payload),
        Some(("account", kind)) => is_accounts(kind, payload),
        Some(("invitation", kind)) => is_invitations(kind, payload),
        Some(("membership", kind)) => is_memberships(kind, payload),
        Some(("shipping-address", kind)) => is_addresses(kind, payload),
        Some(("consent", kind)) => is_consents(kind, payload),
        Some(("api-key", kind)) => is_keys(kind, payload),
        _ => false,
    }
}

fn is_users(kind: &str, payload: &Value) -> bool {
    const NAMES: [Field; 3] = [
        ("displayName", true, text),
        ("givenName", true, text),
        ("familyName", true, text),
    ];
    match kind {
        "created" => {
            let [display, given, family] = NAMES;
            object(
                payload,
                &[
                    ("userId", true, text),
                    display,
                    given,
                    family,
                    ("primaryEmail", true, text_or_null),
                    ("primaryContactMethod", false, contact),
                ],
            )
        }
        "profile-updated" => object(payload, &NAMES),
        "contact-method-added" => object(
            payload,
            &[
                ("contactMethodId", true, text),
                ("contactMethodType", true, way),
                ("value", true, text),
            ],
        ),
        "contact-method-verified" => object(
            payload,
            &[
                ("contactMethodId", true, text),
                ("verifiedAt", true, instant),
            ],
        ),
        "auth-method-enabled" | "auth-method-disabled" => {
            object(payload, &[("authMethod", true, text)])
        }
        "password-credential-attached" | "passkey-registered" => {
            object(payload, &[("credentialId", true, text)])
        }
        "social-login-linked" => object(
            payload,
            &[
                ("providerName", true, text),
                ("providerSubject", true, text),
                ("email", true, text),
                ("linkedAt", true, instant),
            ],
        ),
        "suspended" | "reactivated" => object(payload, &[]),
        _ => false,
    }
}

/// What an enforcement says is looked at more closely where an account is folded from its events.
fn is_accounts(kind: &str, payload: &Value) -> bool {
    match kind {
        "created" => object(
            payload,
            &[
                ("accountId", true, text),
                ("name", true, text),
                ("accountType", true, sort),
                ("displayName", true, text),
            ],
        ),
        "profile-updated" => object(
            payload,
            &[("name", true, text), ("displayName", true, text)],
        ),
        "display-name-redacted" => object(
            payload,
            &[
                ("actionId", true, redaction),
                ("operatorUserId", true, text),
            ],
        ),
        "suspended" | "reactivated" | "closed" => closed(payload, &["enforcement"]).is_some(),
        "badge-assigned" => object(
            payload,
            &[("badgeKey", true, text), ("founderNumber", false, founder)],
        ),
        "badge-removed" => object(payload, &[("badgeKey", true, text)]),
        "founders-window-opened" => object(
            payload,
            &[
                ("betaAccessStartedAt", true, instant),
                ("foundersWindowEndsAt", true, instant),
                ("recipientEmail", false, text),
            ],
        ),
        _ => false,
    }
}

fn is_invitations(kind: &str, payload: &Value) -> bool {
    match kind {
        "created" => object(
            payload,
            &[
                ("invitationId", true, text),
                ("accountId", true, text),
                ("email", true, text),
                ("roleKey", true, role),
                ("expiresAt", true, instant),
            ],
        ),
        "resent" => object(payload, &[("expiresAt", true, instant)]),
        "acceptance-token-issued" => object(
            payload,
            &[("tokenHash", true, text), ("expiresAt", true, instant)],
        ),
        "accepted" => object(
            payload,
            &[("userId", true, text), ("acceptedAt", true, instant)],
        ),
        "cancelled" | "declined" | "expired" => object(payload, &[]),
        _ => false,
    }
}

fn is_memberships(kind: &str, payload: &Value) -> bool {
    match kind {
        "granted" => object(
            payload,
            &[
                ("membershipId", true, text),
                ("userId", true, text),
                ("accountId", true, text),
                ("roleKey", true, role),
            ],
        ),
        "role-changed" => object(payload, &[("roleKey", true, role)]),
        "revoked" | "reinstated" => object(payload, &[]),
        _ => false,
    }
}

fn is_addresses(kind: &str, payload: &Value) -> bool {
    let (account, id) = (
        ("accountId", true, text as Check),
        ("shippingAddressId", true, text as Check),
    );
    let written = |at: &'static str| {
        let (label, address) = (
            ("label", true, text as Check),
            ("address", true, place as Check),
        );
        let is_usual = ("isDefault", true, Value::is_boolean as Check);
        let at = (at, true, instant as Check);
        object(payload, &[account, id, label, address, is_usual, at])
    };
    match kind {
        "added" => written("addedAt"),
        "updated" => written("updatedAt"),
        "default-set" => object(payload, &[account, id, ("setAt", true, instant)]),
        "archived" => object(
            payload,
            &[
                account,
                id,
                ("promotedDefaultShippingAddressId", true, text_or_null),
                ("archivedAt", true, instant),
            ],
        ),
        _ => false,
    }
}

/// `addressFields`
const PLACE: [Field; 10] = [
    ("name", true, text),
    ("company", false, text_or_null),
    ("line1", true, text),
    ("line2", false, text_or_null),
    ("city", true, text),
    ("state", true, text),
    ("postalCode", true, text),
    ("country", true, text),
    ("phone", false, text_or_null),
    ("email", false, text_or_null),
];

/// An address, with what a provider said of it.
pub fn place(value: &Value) -> bool {
    let mut fields = PLACE.to_vec();
    fields.push(("verification", false, |value| {
        value.is_null() || verified(value)
    }));
    object(value, &fields)
}

fn verified(value: &Value) -> bool {
    let status: Check = |value| {
        one_of(
            value,
            &["verified", "corrected", "unverified", "undeliverable"],
        )
    };
    let decision: Check = |value| {
        let known = [
            "accepted-suggested",
            "kept-original",
            "provider-unavailable",
        ];
        value.is_null() || one_of(value, &known)
    };
    let messages: Check = |value| {
        let messages = value.as_array().filter(|messages| messages.len() <= 100);
        messages.is_some_and(|messages| messages.iter().all(text))
    };
    object(
        value,
        &[
            ("status", true, status),
            ("source", true, text),
            ("checkedAt", true, instant),
            ("buyerDecision", false, decision),
            ("suggestedAddress", false, |value| {
                value.is_null() || object(value, &PLACE)
            }),
            ("messages", false, messages),
        ],
    )
}

/// `consentFields`, and when.
fn is_consents(kind: &str, payload: &Value) -> bool {
    let at = match kind {
        "recorded" => "recordedAt",
        "withdrawn" => "withdrawnAt",
        _ => return false,
    };
    object(
        payload,
        &[
            ("consentId", true, text),
            ("subjectType", true, subject),
            ("userId", true, text_or_null),
            ("accountId", true, text_or_null),
            ("policyKey", true, text),
            ("policyVersion", true, text),
            (at, true, instant),
        ],
    )
}

fn is_keys(kind: &str, payload: &Value) -> bool {
    match kind {
        "created" => object(
            payload,
            &[
                ("apiKeyId", true, text),
                ("userId", true, text),
                ("name", true, text),
                ("keyPrefix", true, text),
            ],
        ),
        "rotated" => object(payload, &[("keyPrefix", true, text)]),
        "revoked" => object(payload, &[]),
        "used" => object(payload, &[("usedAt", true, instant)]),
        "verifier-recorded" => object(
            payload,
            &[("keyPrefix", true, text), ("secretHash", true, proof)],
        ),
        _ => false,
    }
}

fn object(value: &Value, fields: &[Field]) -> bool {
    let names: Vec<&str> = fields.iter().map(|(name, ..)| *name).collect();
    closed(value, &names).is_some_and(|given| {
        let mut fields = fields.iter();
        fields.all(|(name, is_needed, is_valid)| given.get(*name).map_or(!is_needed, is_valid))
    })
}

fn contact(value: &Value) -> bool {
    object(
        value,
        &[
            ("contactMethodId", true, text),
            ("type", true, way),
            ("value", true, text),
            ("verifiedAt", false, instant_or_null),
        ],
    )
}

fn text(value: &Value) -> bool {
    value.as_str().is_some_and(|text| js::length(text) <= 2_000)
}

fn text_or_null(value: &Value) -> bool {
    value.is_null() || text(value)
}

fn one_of(value: &Value, known: &[&str]) -> bool {
    value.as_str().is_some_and(|value| known.contains(&value))
}

fn way(value: &Value) -> bool {
    one_of(value, &["email", "phone"])
}

fn sort(value: &Value) -> bool {
    one_of(value, &["personal", "business", "enterprise"])
}

fn subject(value: &Value) -> bool {
    one_of(value, &["user", "account"])
}

fn role(value: &Value) -> bool {
    one_of(value, &ROLES)
}

fn redaction(value: &Value) -> bool {
    value.as_str().is_some_and(|id| strict_ulid(id, "rca"))
}

fn founder(value: &Value) -> bool {
    let number = value.as_f64();
    number.is_some_and(|number| number.fract() == 0.0 && (1.0..=500.0).contains(&number))
}

fn proof(value: &Value) -> bool {
    value.as_str().is_some_and(is_digest)
}

fn instant(value: &Value) -> bool {
    value.as_str().and_then(instant_ms).is_some()
}

fn instant_or_null(value: &Value) -> bool {
    value.is_null() || instant(value)
}

/// When a text says it is, in milliseconds: `isInstant`, for the years 1000 to 9999.
pub fn instant_ms(text: &str) -> Option<i64> {
    let fraction = text.get(19..).and_then(|rest| rest.strip_prefix('.'));
    let digits = |rest: &str| rest.bytes().take_while(u8::is_ascii_digit).count();
    // What is parsed may also be as PostgreSQL writes it.
    let is_one = text.as_bytes().get(10) == Some(&b'T')
        && !text.ends_with('z')
        && fraction.map_or(0, digits) <= 3;
    match time::parse(text) {
        Parsed::Ms(at) if is_one => Some(at),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn is(kind: &str, payload: &Value) -> bool {
        is_event(&format!("identity.{kind}"), payload)
    }

    fn account() -> Value {
        json!({
            "accountId": "acc_1",
            "name": "Shop",
            "accountType": "business",
            "displayName": "Shop",
        })
    }

    fn redacted() -> Value {
        json!({ "actionId": "rca_01HZX3J5K7M9N1P3Q5R7S9T1V3", "operatorUserId": "usr_1" })
    }

    fn window() -> Value {
        json!({
            "betaAccessStartedAt": "2026-12-01T00:00:00Z",
            "foundersWindowEndsAt": "2026-12-31T00:00:00.5+02:00",
        })
    }

    fn invited() -> Value {
        json!({
            "invitationId": "ivt_1",
            "accountId": "acc_1",
            "email": "",
            "roleKey": "platform-admin",
            "expiresAt": "2026-12-31T00:00:00Z",
        })
    }

    fn joined(role: &str) -> Value {
        json!({
            "membershipId": "mbr_1",
            "userId": "usr_1",
            "accountId": "acc_1",
            "roleKey": role,
        })
    }

    /// An address that says everything one can.
    fn added() -> Value {
        let suggested = json!({
            "name": "Nobody", "company": null, "line1": "1 Nowhere Lane", "line2": "", "city": "Nowhere",
            "state": "ZZ", "postalCode": "00000", "country": "US", "phone": null,
        });
        let mut address = suggested.clone();
        address["verification"] = json!({
            "status": "corrected",
            "source": "x",
            "checkedAt": "2026-12-31T00:00:00Z",
            "buyerDecision": null,
            "suggestedAddress": suggested,
            "messages": ["x"],
        });
        json!({
            "accountId": "acc_1",
            "shippingAddressId": "adr_1",
            "label": "Home",
            "address": address,
            "isDefault": false,
            "addedAt": "2026-12-31T00:00:00Z",
        })
    }

    #[test]
    fn an_address_says_where_it_is_and_what_is_known_of_it() {
        let kind = "shipping-address.added";
        assert!(is(kind, &added()));
        let mut plain = added();
        plain["address"]["verification"] = Value::Null;
        assert!(is(kind, &plain));
        for (at, value) in [
            ("/label", Value::Null),
            ("/isDefault", json!("false")),
            ("/addedAt", json!("today")),
            ("/address", json!({})),
            ("/address/city", Value::Null),
            ("/address/phone", json!(5)),
            ("/address/verification", json!({})),
            ("/address/verification/status", json!("fine")),
            ("/address/verification/buyerDecision", json!("none")),
            ("/address/verification/messages", json!([5])),
            ("/address/verification/messages", json!(vec!["x"; 101])),
            (
                "/address/verification/suggestedAddress",
                json!({ "name": "x" }),
            ),
        ] {
            let mut payload = added();
            *payload.pointer_mut(at).unwrap() = value;
            assert!(!is(kind, &payload), "{at}");
        }
        let mut more = added();
        more["address"]["note"] = json!("x");
        assert!(!is(kind, &more));
        assert!(!is("shipping-address.updated", &added()));
        let archived = json!({
            "accountId": "acc_1",
            "shippingAddressId": "adr_1",
            "promotedDefaultShippingAddressId": null,
            "archivedAt": "2026-12-31T00:00:00Z",
        });
        assert!(is("shipping-address.archived", &archived));
        assert!(!is("shipping-address.default-set", &archived));
    }

    fn badge(number: Value) -> Value {
        json!({ "badgeKey": "x", "founderNumber": number })
    }

    fn consent(at: &str) -> Value {
        json!({
            "consentId": "cns_1",
            "subjectType": "user",
            "userId": "usr_1",
            "accountId": null,
            "policyKey": "terms-of-service",
            "policyVersion": "1",
            at: "2026-12-31T00:00:00Z",
        })
    }

    fn key() -> Value {
        json!({ "apiKeyId": "key_1", "userId": "usr_1", "name": "", "keyPrefix": "key_1" })
    }

    fn proof(length: usize) -> Value {
        json!({ "keyPrefix": "key_1", "secretHash": "a".repeat(length) })
    }

    #[test]
    fn an_event_says_what_one_of_its_kind_does() {
        for (kind, payload) in [
            ("account.created", account()),
            ("account.display-name-redacted", redacted()),
            ("account.suspended", json!({})),
            ("account.badge-assigned", json!({ "badgeKey": "x" })),
            ("account.badge-assigned", badge(json!(500))),
            ("account.badge-removed", json!({ "badgeKey": "x" })),
            ("account.founders-window-opened", window()),
            ("invitation.created", invited()),
            ("invitation.expired", json!({})),
            ("membership.granted", joined("platform-admin")),
            ("membership.role-changed", json!({ "roleKey": "owner" })),
            ("membership.revoked", json!({})),
            ("membership.reinstated", json!({})),
            ("api-key.created", key()),
            ("api-key.rotated", json!({ "keyPrefix": "key_1" })),
            ("api-key.revoked", json!({})),
            ("api-key.used", json!({ "usedAt": "2026-12-31T00:00:00Z" })),
            ("api-key.verifier-recorded", proof(64)),
            ("consent.recorded", consent("recordedAt")),
            ("consent.withdrawn", consent("withdrawnAt")),
        ] {
            assert!(is(kind, &payload), "{kind}");
        }
    }

    #[test]
    fn an_event_that_says_anything_else_is_none() {
        let but = |mut of: Value, field: &str, value: Value| {
            of[field] = value;
            of
        };
        let short = json!("rca_1");
        for (kind, payload) in [
            (
                "account.created",
                but(account(), "accountType", json!("shop")),
            ),
            ("account.created", but(account(), "more", json!(1))),
            (
                "account.display-name-redacted",
                but(redacted(), "actionId", short),
            ),
            ("account.suspended", json!({ "why": "x" })),
            ("account.suspended", json!([])),
            ("account.badge-assigned", badge(json!(0))),
            ("account.badge-assigned", badge(json!(1.5))),
            ("account.badge-assigned", badge(Value::Null)),
            (
                "account.founders-window-opened",
                but(window(), "recipientEmail", Value::Null),
            ),
            ("account.renamed", json!({})),
            (
                "invitation.created",
                but(invited(), "roleKey", json!("clerk")),
            ),
            (
                "invitation.created",
                but(invited(), "expiresAt", json!("tomorrow")),
            ),
            ("invitation.accepted", json!({ "userId": "usr_1" })),
            ("invitation.cancelled", json!({ "why": "x" })),
            ("consent.recorded", consent("withdrawnAt")),
            ("consent.withdrawn", consent("recordedAt")),
            (
                "consent.recorded",
                but(consent("recordedAt"), "subjectType", json!("shop")),
            ),
            (
                "consent.recorded",
                but(consent("recordedAt"), "policyKey", Value::Null),
            ),
            ("consent.activated", consent("recordedAt")),
            ("membership.granted", joined("clerk")),
            (
                "membership.granted",
                but(joined("viewer"), "more", json!(1)),
            ),
            ("membership.role-changed", json!({})),
            ("membership.role-changed", json!({ "roleKey": " owner" })),
            ("membership.revoked", json!({ "why": "x" })),
            ("membership.reinstated", Value::Null),
            ("membership.moved", json!({})),
            ("api-key.created", but(key(), "name", Value::Null)),
            ("api-key.created", but(key(), "secret", json!("x"))),
            ("api-key.rotated", json!({})),
            ("api-key.revoked", json!({ "why": "x" })),
            ("api-key.used", json!({ "usedAt": "today" })),
            ("api-key.verifier-recorded", proof(63)),
            (
                "api-key.verifier-recorded",
                but(proof(64), "secretHash", json!("A1".repeat(32))),
            ),
            ("api-key.expired", json!({})),
            ("user", json!({})),
        ] {
            assert!(!is(kind, &payload), "{kind}");
        }
        assert!(!is_event("user.suspended", &json!({})));
    }
}
