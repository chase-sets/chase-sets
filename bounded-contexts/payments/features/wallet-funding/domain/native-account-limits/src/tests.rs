use super::*;
use serde_json::json;
use std::{
    pin::pin,
    task::{Context, Poll, Waker},
};

const DOMAIN: &str = include_str!("../../account-limits.ts");
const STORED: &str = include_str!("../../../api/account-limits-policy.ts");
const WAIT: &str = include_str!("../../../api/spend-wait.ts");
const QUERIES: &str = include_str!("../../../read-model/queries.ts");
const AGE: &str =
    include_str!("../../../../../../identity/features/accounts/read-model/account-created-at.ts");
const RESOLVER: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/resolver.ts");
const DOCUMENTS: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/queries.ts");

const FUNCTION: &str = "\n}\n";

/// From the one place where a source says `from` to where it next says `to`.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    let length = rest.find(to).unwrap_or_else(|| panic!("no end of {from}"));
    format!("{from}{}", &rest[..length])
}

/// FNV-1a.
fn hash(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// When one of these changes, carry the change over, or see that nothing here depends on it, and then take the hash
/// the failure names.
#[test]
fn the_typescript_is_the_one_this_follows() {
    let pins = [
        (
            DOMAIN,
            "const HOUR_MS = ",
            "\n/** One payment's limits for an account",
            0xb881_660b_1322_3e20,
        ),
        (
            DOMAIN,
            "export function longestSpendWaitMs(",
            FUNCTION,
            0xd70a_3a8c_e0f7_4372,
        ),
        (
            DOMAIN,
            "export function fundingSpendableAt(",
            FUNCTION,
            0xdcf6_b85b_c31f_d116,
        ),
        (
            STORED,
            "export const defaultWalletFundingAccountLimits",
            "\n  schemaSummary:",
            0x5c3d_df60_71f7_0e60,
        ),
        (
            WAIT,
            "export function createFundingSpendWait(",
            "\n/** The same over Payments' own stored policy",
            0x9b2b_82dd_b564_f9c3,
        ),
        (
            WAIT,
            "export function createPaymentsPrepaidSpendWait(",
            FUNCTION,
            0x1345_f429_f65e_550f,
        ),
        (
            QUERIES,
            "export async function walletFundingStartTimes(",
            FUNCTION,
            0x131b_a316_cbbc_80ee,
        ),
        (
            AGE,
            "export function createAccountCreatedAtReader(",
            FUNCTION,
            0xdd8f_aa94_7c27_8804,
        ),
        (
            RESOLVER,
            "  async function resolvePolicy<Value>(",
            "\n  }\n\n  return {",
            0xecf8_65a7_db55_cf30,
        ),
        (
            RESOLVER,
            "export function pickEffectiveCandidate<",
            FUNCTION,
            0xd1a5_7d83_b724_5c94,
        ),
        (
            DOCUMENTS,
            "export async function listActivePolicyDocuments(",
            FUNCTION,
            0xb3fb_1f97_1f82_6e34,
        ),
    ];
    for (source, from, to, pinned) in pins {
        let now = hash(&part(source, from, to));
        assert_eq!(now, pinned, "{from} is {now:#018x}");
    }
}

#[test]
fn a_document_has_the_defaults_for_what_it_leaves_out() {
    let usual = Limits::default();
    for stored in [
        json!({}),
        json!({ "spendWaitHours": {} }),
        json!({ "spendWaitHours": null }),
        json!({ "spendWaitHours": { "card": null } }),
        json!({ "spendWaitHours": { "card": {} } }),
        json!({ "spendWaitHours": { "bank-account": null } }),
        json!({ "spendWaitHours": { "card": {}, "bank-account": {} } }),
    ] {
        assert_eq!(Limits::decode(&stored), Some(usual), "{stored}");
    }
    let whole = json!({
        "maximumBalanceAmount": "1000.00",
        "newAccountDays": 7,
        "newAccountMaximumAmount": "50.00",
        "newAccountRollingThirtyDayMaximumAmount": "50.00",
        "spendWaitHours": {
            "card": { "newAccount": 24.0, "established": 1 },
            "bank-account": { "established": 48 },
        },
    });
    let read = Limits {
        most_held: 100_000,
        new_days: 7,
        new_most: 5_000,
        new_in_all: 5_000,
        card: Wait {
            new: 24,
            established: 1,
        },
        bank: Wait {
            new: 72,
            established: 48,
        },
    };
    assert_eq!(Limits::decode(&whole), Some(read));
}

#[test]
fn a_document_is_closed_and_in_range() {
    for (stored, is_read) in [
        (json!(null), false),
        (json!([]), false),
        (json!("2000.00"), false),
        (json!({ "note": 1 }), false),
        (json!({ "spendWaitHours": { "bank": {} } }), false),
        (json!({ "spendWaitHours": { "card": { "all": 1 } } }), false),
        (json!({ "spendWaitHours": { "bank-account": [] } }), false),
        (
            json!({ "spendWaitHours": { "bank-account": { "newAccount": 721 } } }),
            false,
        ),
        (json!({ "spendWaitHours": [] }), false),
        (json!({ "maximumBalanceAmount": "99999999.99" }), true),
        (json!({ "maximumBalanceAmount": "0.01" }), true),
        (json!({ "maximumBalanceAmount": "100000000.00" }), false),
        (json!({ "maximumBalanceAmount": "5" }), false),
        (json!({ "maximumBalanceAmount": "05.00" }), false),
        (json!({ "maximumBalanceAmount": "0.00" }), false),
        (json!({ "maximumBalanceAmount": ".50" }), false),
        (json!({ "maximumBalanceAmount": "-5.00" }), false),
        (json!({ "maximumBalanceAmount": null }), false),
        (json!({ "maximumBalanceAmount": 5 }), false),
        (json!({ "newAccountDays": 0 }), true),
        (json!({ "newAccountDays": 365 }), true),
        (json!({ "newAccountDays": 366 }), false),
        (json!({ "newAccountDays": -1 }), false),
        (json!({ "newAccountDays": 1.5 }), false),
        (json!({ "newAccountDays": "1" }), false),
        (json!({ "newAccountDays": null }), false),
        (
            json!({ "spendWaitHours": { "card": { "established": 720 } } }),
            true,
        ),
        (
            json!({ "spendWaitHours": { "card": { "established": 721 } } }),
            false,
        ),
        (json!({ "newAccountMaximumAmount": "200.00" }), true),
        (json!({ "newAccountMaximumAmount": "200.01" }), false),
    ] {
        assert_eq!(Limits::decode(&stored).is_some(), is_read, "{stored}");
    }
}

const CREATED_AT: &str = "2026-12-01T00:00:00.000Z";

fn ms(text: &str) -> i64 {
    millis(text).unwrap()
}

#[test]
fn an_account_is_new_for_thirty_days() {
    let limits = Limits::default();
    let created = Some(ms(CREATED_AT));
    assert_eq!(
        limits.new_until(created),
        Some(ms("2026-12-31T00:00:00.000Z"))
    );
    assert!(limits.is_new(created, ms("2026-12-30T23:59:59.999Z")));
    assert!(!limits.is_new(created, ms("2026-12-31T00:00:00.000Z")));
    assert!(limits.is_new(None, ms("2026-12-31T00:00:00.000Z")));
    let never = Limits {
        new_days: 0,
        ..limits
    };
    assert!(!never.is_new(created, ms(CREATED_AT)));
    assert!(!never.is_new(None, ms(CREATED_AT)));
}

/// What the databases hold, and which of them were asked.
#[derive(Default)]
struct Held {
    policy: Option<Value>,
    created: Option<&'static str>,
    /// Each with its method, after when it was.
    started: Vec<(&'static str, &'static str, &'static str)>,
    is_identity_down: bool,
    asked: Vec<&'static str>,
}

impl Reads for Held {
    async fn payments(&mut self, sql: &'static str, params: &[&str]) -> Result<Rows, Unread> {
        if sql == IN_FORCE {
            self.asked.push("policy");
            assert_eq!(params[0], POLICY);
            assert!(millis(params[1]).is_ok());
            let held = self.policy.iter();
            return Ok(held.map(|held| vec![Some(held.to_string())]).collect());
        }
        assert_eq!(sql, STARTED);
        self.asked.push("started");
        let ids: Vec<String> = serde_json::from_str(params[0]).unwrap();
        let of = self.started.iter();
        let of = of.filter(|(id, ..)| ids.iter().any(|own| own == id));
        let texts = |of: [&str; 3]| of.map(|text| Some(text.to_owned())).to_vec();
        Ok(of.map(|(id, at, method)| texts([id, at, method])).collect())
    }

    async fn identity(&mut self, sql: &'static str, params: &[&str]) -> Result<Rows, Unread> {
        assert_eq!((sql, params), (CREATED, &["identity.account-acc_1"][..]));
        self.asked.push("identity");
        if self.is_identity_down {
            return Err("down".into());
        }
        Ok(self
            .created
            .iter()
            .map(|at| vec![Some((*at).into())])
            .collect())
    }
}

/// The result of a future that never waits.
fn done<T>(work: impl Future<Output = T>) -> T {
    match pin!(work).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("it waits"),
    }
}

fn of(held: &mut Held, at: &str, fundings: &[(&str, &str)]) -> Result<Vec<String>, Unread> {
    let told = done(spendable_at(held, "acc_1", at, fundings))?;
    let from = |id: &str| told.from.get(id).cloned();
    let from = |id| from(id).unwrap_or_else(|| told.unread.clone().unwrap());
    Ok(fundings.iter().map(|(id, _)| from(id)).collect())
}

#[test]
fn the_age_at_the_start_of_the_payment_decides() {
    // Started a minute before the account stops being new, and seen captured after that.
    let captured = "2026-12-31T00:05:00.000Z";
    let mut held = Held {
        created: Some("2026-12-01 00:00:00.000999+00"),
        started: vec![
            ("wfp_new", "2026-12-30 23:59:00.5+00", "card"),
            ("wfp_old", "2026-12-31 00:00:00+00", "card"),
        ],
        ..Held::default()
    };
    let fundings = [
        ("wfp_new", captured),
        ("wfp_old", captured),
        ("wfp_unknown", captured),
    ];
    let waits = "2027-01-03T00:05:00.000Z";
    assert_eq!(
        of(&mut held, "2026-12-31T00:06:00.000Z", &fundings),
        Ok(vec![waits.into(), captured.into(), waits.into()])
    );
    assert_eq!(held.asked, ["policy", "started", "identity"]);
}

#[test]
fn nobody_is_asked_about_money_older_than_the_longest_wait() {
    let captured = "2026-12-28T00:00:00.000Z";
    let mut held = Held {
        started: vec![("wfp_1", captured, "card")],
        is_identity_down: true,
        ..Held::default()
    };
    let fundings = [("wfp_1", captured)];
    let from = "2026-12-31T00:00:00.000Z";
    assert_eq!(of(&mut held, from, &fundings), Ok(vec![from.into()]));
    assert_eq!(held.asked, ["policy"]);
    // A millisecond sooner somebody has to say.
    let sooner = "2026-12-30T23:59:59.999Z";
    assert_eq!(of(&mut held, sooner, &fundings), Ok(vec!["down".into()]));
    assert_eq!(held.asked, ["policy", "policy", "started", "identity"]);
}

#[test]
fn the_method_of_the_payment_decides() {
    let waits = json!({
        "card": { "newAccount": 0 },
        "bank-account": { "newAccount": 96, "established": 24 },
    });
    let captured = "2026-12-31T00:00:00.000Z";
    let started = "2026-12-31 00:00:00+00";
    let mut held = Held {
        policy: Some(json!({ "spendWaitHours": waits })),
        created: Some("2026-12-01 00:00:00+00"),
        started: vec![
            ("wfp_card", started, "card"),
            ("wfp_bank", started, "bank-account"),
            ("wfp_young", "2026-12-30 00:00:00+00", "bank-account"),
        ],
        ..Held::default()
    };
    let fundings = ["wfp_card", "wfp_bank", "wfp_young", "wfp_unknown"].map(|id| (id, captured));
    let longest = "2027-01-04T00:00:00.000Z";
    let own = [captured, "2027-01-01T00:00:00.000Z", longest, longest].map(str::to_owned);
    assert_eq!(of(&mut held, captured, &fundings), Ok(own.to_vec()));

    // Without the age only what depends on it is left out.
    held.is_identity_down = true;
    let told = [captured, "down", "down", longest].map(str::to_owned);
    assert_eq!(of(&mut held, captured, &fundings), Ok(told.to_vec()));
    held.asked.clear();
    let told = [fundings[0], fundings[3]];
    assert!(of(&mut held, captured, &told).is_ok());
    assert_eq!(held.asked, ["policy", "started"]);
}

#[test]
fn a_card_that_waits_for_nothing_does_not_wait_for_identity() {
    // The longest wait of its method has passed, though a debit could still wait.
    let waits = json!({ "card": { "newAccount": 24 }, "bank-account": { "newAccount": 72 } });
    let mut held = Held {
        policy: Some(json!({ "spendWaitHours": waits })),
        started: vec![("wfp_1", "2026-12-30 00:00:00+00", "card")],
        is_identity_down: true,
        ..Held::default()
    };
    let fundings = [("wfp_1", "2026-12-30T00:00:00.000Z")];
    let passed = "2026-12-31T00:00:00.000Z";
    assert_eq!(of(&mut held, passed, &fundings), Ok(vec![passed.into()]));
    assert_eq!(held.asked, ["policy", "started"]);
    let sooner = "2026-12-30T23:59:59.999Z";
    assert_eq!(of(&mut held, sooner, &fundings), Ok(vec!["down".into()]));
}

#[test]
fn nobody_is_new_with_no_days() {
    let captured = "2026-12-31T00:00:00.000Z";
    let mut held = Held {
        policy: Some(json!({
            "newAccountDays": 0,
            "spendWaitHours": { "card": { "established": 2 } },
        })),
        started: vec![("wfp_known", "2026-12-31 00:00:00+00", "card")],
        ..Held::default()
    };
    // One nobody knows the start of waits as a new account's all the same.
    let fundings = [("wfp_known", captured), ("wfp_unknown", captured)];
    assert_eq!(
        of(&mut held, captured, &fundings),
        Ok(vec![
            "2026-12-31T02:00:00.000Z".into(),
            "2027-01-03T00:00:00.000Z".into()
        ])
    );
}

#[test]
fn what_cannot_be_read_is_an_error() {
    let at = "2026-12-31T00:00:00.000Z";
    let mut held = Held {
        policy: Some(json!({ "note": 1 })),
        ..Held::default()
    };
    assert_eq!(of(&mut held, at, &[("wfp_1", at)]), Err(INVALID.into()));
    let mut held = Held::default();
    assert!(of(&mut held, at, &[("wfp_1", "soon")]).is_err());
    held.started = vec![("wfp_1", "2026-12-31 00:00:00+00", "cheque")];
    assert!(of(&mut held, at, &[("wfp_1", at)]).is_err());
}
