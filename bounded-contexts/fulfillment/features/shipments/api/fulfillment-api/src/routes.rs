//! The routes themselves: who may call each, and the read or the change behind it. `api.ts` and the
//! route files it mounts.

use crate::{
    NAME,
    changes::{self, Step},
    command_center, preferences, recovery, returns,
    setup::{self, Owner},
    shipments::{self, Side},
};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Projection, Refusals,
    Rule, Subscription, Waits,
};
use chase_sets_event_store::Pool;
use http::{Method, StatusCode};
use std::sync::Arc;

const BOUGHT: &str = "/api/marketplace/account/shipments";
const ONE_BOUGHT: &str = "/api/marketplace/account/shipments/{id}";
const SOLD: &str = "/api/marketplace/account/sales/shipments";
const COMMAND_CENTER: &str = "/api/marketplace/account/sales/shipments/command-center";
const PACKING_SLIPS: &str = "/api/marketplace/account/sales/shipments/packing-slips";
const ONE_SOLD: &str = "/api/marketplace/account/sales/shipments/{id}";
const RECOVERY: &str = "/api/marketplace/account/sales/shipments/{id}/mutation-recovery";
const START: &str = "/api/marketplace/account/sales/shipments/{id}/packing/start";
const LINE: &str = "/api/marketplace/account/sales/shipments/{id}/packing/lines/{lineId}";
const PACK: &str = "/api/marketplace/account/sales/shipments/{id}/pack";
const LABEL: &str = "/api/marketplace/account/sales/shipments/{id}/label";
const DISPATCH: &str = "/api/marketplace/account/sales/shipments/{id}/dispatch";
const DELIVER: &str = "/api/marketplace/account/sales/shipments/{id}/deliver";
const EXCEPTION: &str = "/api/marketplace/account/sales/shipments/{id}/exception";
const CANCEL: &str = "/api/marketplace/account/sales/shipments/{id}/cancel";
const RETURN: &str = "/api/marketplace/account/sales/shipments/{id}/return";
const PREFERENCES: &str = "/api/marketplace/account/sales/channel-shipping-preferences";
const SETUP: &str = "/api/marketplace/account/seller-shipping-setup";
const GUEST_SETUP: &str = "/api/marketplace/guest/seller-shipping-setup";
const INTAKE: &str = "/api/marketplace/operations/return-intake";
const EXPECTED: &str = "/api/marketplace/operations/return-intake/resolve";

const ORDERING: &str = "ordering";
/// The list a guest sells from, which Checkout's server names.
const GUEST_LIST: &str = "x-checkout-anonymous-sell-list-id";
/// What the session of a guest who buys may do. No other session has it.
const GUEST: &str = "guest-checkout.manage";

/// What `context.json` names for one shipment of a sale, whose path takes its neighbours' as well.
const SHIPMENTS: Waits = Waits::On(&["fulfillment-shipment-projection"]);

const VIEW: Access = Access::Permission("fulfillment.view");
const WORDS: Refusals = Refusals {
    signed_out: Some("Authentication required."),
    forbidden: Some("Forbidden."),
};
/// What only those who work at a facility may see.
pub(crate) const TAKE_IN: Access = Access::Permission("return-intake.view");
const INTAKE_WORDS: Refusals = Refusals {
    signed_out: Some("Authentication is required."),
    forbidden: Some("Return intake access is required."),
};
const NO_WORDS: Refusals = Refusals {
    signed_out: None,
    forbidden: None,
};

const fn rule(path: &'static str, access: Access, refusals: Refusals, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access,
        refusals,
        waits,
    }
}

const fn read(path: &'static str, waits: Waits) -> Rule {
    rule(path, VIEW, WORDS, waits)
}

/// A read that refuses for itself: it has something to say first, or a header on every answer.
const fn refusing(path: &'static str, waits: Waits) -> Rule {
    rule(path, Access::Optional, NO_WORDS, waits)
}

/// A change looks at the shipment's own events, so it waits for nothing. It refuses for itself, because
/// it looks for its key first.
const fn change(path: &'static str) -> Rule {
    Rule {
        method: Method::POST,
        path,
        access: Access::Optional,
        refusals: NO_WORDS,
        waits: Waits::None,
    }
}

/// Who may change a shipment, once the key of the change can be read.
pub(crate) static MANAGES: Rule = Rule {
    method: Method::POST,
    path: ONE_SOLD,
    access: Access::Permission("fulfillment.manage"),
    refusals: WORDS,
    waits: Waits::None,
};
/// Who may ask what became of a change, once its key can be read.
pub(crate) static RECOVERS: Rule = read(RECOVERY, SHIPMENTS);
/// Who may see how an account ships its channel orders.
static PREFERS: Rule = rule(PREFERENCES, VIEW, NO_WORDS, Waits::All);

/// Each source a projection reads, with the version its checkpoint carries.
macro_rules! projections {
    ($($name:literal: $source:literal $version:literal;)+) => {
        &[$(Projection {
            context: NAME,
            name: $name,
            subscriptions: &[Subscription {
                source: $source,
                checkpoint: concat!($name, ":", $source, ":", $version),
            }],
        }),+]
    };
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            read(BOUGHT, Waits::All),
            read(ONE_BOUGHT, Waits::All),
            read(SOLD, Waits::All),
            read(COMMAND_CENTER, SHIPMENTS),
            read(PACKING_SLIPS, SHIPMENTS),
            read(ONE_SOLD, SHIPMENTS),
            refusing(RECOVERY, SHIPMENTS),
            change(START),
            change(LINE),
            change(PACK),
            change(LABEL),
            change(DISPATCH),
            change(DELIVER),
            change(EXCEPTION),
            change(CANCEL),
            change(RETURN),
            refusing(PREFERENCES, Waits::All),
            refusing(SETUP, Waits::All),
            rule(GUEST_SETUP, Access::Open, NO_WORDS, Waits::All),
            rule(INTAKE, TAKE_IN, INTAKE_WORDS, Waits::All),
            rule(EXPECTED, TAKE_IN, INTAKE_WORDS, Waits::All),
        ],
        relayed: &[],
        // In the order the TypeScript API runs them, which is how it names those that are behind.
        projections: projections! {
            "fulfillment-shipment-projection": "fulfillment" "v1";
            "fulfillment-shipment-transactional-email-projection": "fulfillment" "v1";
            "fulfillment-return-shipment-projection": "fulfillment" "v1";
            "fulfillment-channel-record-projection": "fulfillment" "v1";
            "fulfillment-account-projection": "identity" "v1";
            "fulfillment-order-group-admission-subscription": "ordering" "v1";
            "fulfillment-order-source-projection": "ordering" "v1";
            "fulfillment-payment-fraud-source-projection": "payments" "v1";
            "fulfillment-support-return-source-projection": "platform-operations" "v2";
            "fulfillment-channel-observation-subscription": "channels" "v1";
            "fulfillment-channel-tracking-writeback-subscription": "channels" "v1";
        },
    },
    // For the postage policy in force.
    reads: &[ORDERING],
    settings: &[],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    db: Pool,
    ordering: Pool,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            ordering: hosted.database(ORDERING),
        }
    }
}

impl Answers for Routes {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move { self.handle(rule, call).await })
    }
}

impl Routes {
    async fn handle(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        if rule.method == Method::POST {
            return self.change(rule, call).await;
        }
        match rule.path {
            RECOVERY => return self.recovery(call).await,
            PREFERENCES => return self.preferences(call).await,
            SETUP => return Ok(self.setup(call).await),
            GUEST_SETUP => return Ok(self.guest_setup(call).await),
            _ => {}
        }
        let (db, query, id) = (&self.db, &call.query, call.params.get("id"));
        let account = &call.signed_in()?.account_id;
        match rule.path {
            BOUGHT => shipments::page(db, Side::Buyer, account, query).await,
            ONE_BOUGHT => shipments::single(db, Side::Buyer, account, id).await,
            SOLD => shipments::page(db, Side::Seller, account, query).await,
            COMMAND_CENTER => command_center::read(db, account).await,
            PACKING_SLIPS => shipments::packing_slips(db, account, query.get("shipmentIds")).await,
            ONE_SOLD => shipments::single(db, Side::Seller, account, id).await,
            INTAKE => returns::queue(db, query).await,
            EXPECTED => returns::resolve(db, query).await,
            _ => Err(unhandled()),
        }
    }

    async fn change(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let key = match key(&call) {
            Ok(key) => key,
            Err(refused) => return Ok(refused),
        };
        if let Some(refused) = MANAGES.refuse(call.caller.as_ref()) {
            return Ok(refused);
        }
        let step = match rule.path {
            START => Step::Start,
            LINE => Step::Line,
            PACK => Step::Pack,
            LABEL => Step::Label,
            DISPATCH => Step::Dispatch,
            DELIVER => Step::Deliver,
            EXCEPTION => Step::Except,
            CANCEL => Step::Cancel,
            RETURN => Step::Return,
            _ => return Err(unhandled()),
        };
        changes::make(&self.db, call, &key, step).await
    }

    async fn recovery(&self, call: Call) -> Result<Answer, Failed> {
        let key = match key(&call) {
            Ok(key) => key,
            Err(refused) => return Ok(refused),
        };
        if let Some(refused) = RECOVERS.refuse(call.caller.as_ref()) {
            return Ok(refused);
        }
        let shipment = call.params.get("id");
        Ok(recovery::read(&self.db, call.signed_in()?, shipment, &key).await)
    }

    async fn preferences(&self, call: Call) -> Result<Answer, Failed> {
        if let Some(refused) = PREFERS.refuse(call.caller.as_ref()) {
            return Ok(preferences::private(refused));
        }
        preferences::read(&self.db, &self.ordering, &call.signed_in()?.account_id).await
    }

    async fn setup(&self, call: Call) -> Answer {
        if !call.query.is_empty() {
            return setup::invalid();
        }
        match call.caller.as_ref().filter(|caller| !caller.may(GUEST)) {
            Some(caller) => setup::read(&self.db, Owner::account(&caller.account_id)).await,
            None => setup::forbidden(),
        }
    }

    async fn guest_setup(&self, call: Call) -> Answer {
        let list = call.header(GUEST_LIST).filter(|_| call.query.is_empty());
        setup::read(&self.db, list.as_deref().and_then(Owner::anonymous)).await
    }
}

/// The key a change is sent with, or what is said without one that can be read.
fn key(call: &Call) -> Result<String, Answer> {
    let key = call.header("idempotency-key");
    key.filter(|key| recovery::is_key(key)).ok_or_else(|| {
        let (status, code) = (StatusCode::BAD_REQUEST, "invalid_idempotency_key");
        Answer::error(status, code, recovery::NO_KEY)
    })
}

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Body, Caller, Commits, Limits, Query};
    use http::{HeaderMap, HeaderValue};
    use std::{collections::HashMap, time::Duration};

    const KEY: &str = "3f0c2a5e-1b7d-4c9a-8e21-0a1b2c3d4e5f";

    fn caller(permission: &'static str) -> Caller {
        Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: vec![permission],
        }
    }

    /// What a route answers over a database that never does.
    async fn answered(rule: &'static Rule, query: &str) -> Result<Answer, Failed> {
        let headers = [("idempotency-key", KEY), (GUEST_LIST, "anon_1")];
        let mut caller = caller("fulfillment.view");
        caller.permissions.push("fulfillment.manage");
        answered_to(rule, query, Some(caller), &headers).await
    }

    async fn answered_to(
        rule: &'static Rule,
        query: &str,
        caller: Option<Caller>,
        headers: &[(&'static str, &'static str)],
    ) -> Result<Answer, Failed> {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let hosted = Hosted::new(
            HashMap::from([(NAME, pool.clone()), (ORDERING, pool.clone())]),
            HashMap::new(),
            Arc::new(Limits::new(pool)),
        );
        let mut given = HeaderMap::new();
        for (name, value) in headers {
            given.append(*name, HeaderValue::from_static(value));
        }
        let call = Call {
            caller,
            params: rule.params(&rule.path.replace("{id}", "shp_1")),
            query: Query::parse(Some(query)),
            headers: given,
            body: Body::new(async { Ok("{}".into()) }),
            trace: None,
            commits: Commits::default(),
        };
        (CONTEXT.answers)(&hosted).answer(rule, call).await
    }

    fn rule_of(path: &str) -> &'static Rule {
        let mut rules = CONTEXT.mount.rules.iter();
        rules.find(|rule| rule.path == path).unwrap()
    }

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        for rule in CONTEXT.mount.rules {
            let query = match rule.path {
                PACKING_SLIPS => "shipmentIds=shp_1",
                INTAKE | EXPECTED => "facilityId=fac_1&identifier=9400",
                _ => "",
            };
            let told = answered(rule, query).await;
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
            // Some have words of their own for it.
            let code = match rule.path {
                _ if rule.method == Method::POST => Some((400, "validation_failed")),
                RECOVERY => Some((409, "mutation_recovery_unavailable")),
                SETUP | GUEST_SETUP => Some((503, "source-unavailable")),
                _ => None,
            };
            let told = told.ok().map(|told| {
                let code = told.body["error"]["code"].as_str().map(str::to_owned);
                (told.status.as_u16(), code)
            });
            let code = code.map(|(status, code)| (status, Some(code.to_owned())));
            assert_eq!(told, code, "{}", rule.path);
        }
    }

    /// What is said first, and what every answer of a route carries.
    #[tokio::test]
    async fn a_read_that_refuses_for_itself_does_so_in_order() {
        let view = || Some(caller("fulfillment.view"));
        let other = || Some(caller("fulfillment.manage"));
        let guest = || Some(caller(GUEST));
        let (key, bad_key) = (("idempotency-key", KEY), ("idempotency-key", "1"));
        let (list, bad_list) = ((GUEST_LIST, "anon_1"), (GUEST_LIST, "acc_1"));
        let kept = |answer: &Answer| {
            let header = answer.headers.first();
            header.map(|(_, value)| value.to_str().unwrap().to_owned())
        };
        for (path, query, caller, headers, status, code, cache) in [
            (
                RECOVERY,
                "",
                None,
                vec![],
                400,
                "invalid_idempotency_key",
                None,
            ),
            (
                RECOVERY,
                "",
                view(),
                vec![bad_key],
                400,
                "invalid_idempotency_key",
                None,
            ),
            (
                RECOVERY,
                "",
                view(),
                vec![key, key],
                400,
                "invalid_idempotency_key",
                None,
            ),
            (
                RECOVERY,
                "",
                None,
                vec![key],
                401,
                "authentication_required",
                None,
            ),
            (
                RECOVERY,
                "",
                other(),
                vec![key],
                403,
                "authorization_forbidden",
                None,
            ),
            (
                PREFERENCES,
                "",
                None,
                vec![],
                401,
                "authentication_required",
                Some("private, no-store"),
            ),
            (
                PREFERENCES,
                "",
                other(),
                vec![],
                403,
                "authorization_forbidden",
                Some("private, no-store"),
            ),
            (
                SETUP,
                "a",
                None,
                vec![],
                400,
                "invalid-input",
                Some("no-store"),
            ),
            (SETUP, "", None, vec![], 403, "forbidden", Some("no-store")),
            (
                SETUP,
                "",
                guest(),
                vec![],
                403,
                "forbidden",
                Some("no-store"),
            ),
            (
                GUEST_SETUP,
                "a=1",
                None,
                vec![list],
                400,
                "invalid-input",
                Some("no-store"),
            ),
            (
                GUEST_SETUP,
                "",
                None,
                vec![],
                400,
                "invalid-input",
                Some("no-store"),
            ),
            (
                GUEST_SETUP,
                "",
                None,
                vec![bad_list],
                400,
                "invalid-input",
                Some("no-store"),
            ),
            (
                GUEST_SETUP,
                "",
                None,
                vec![list, list],
                400,
                "invalid-input",
                Some("no-store"),
            ),
        ] {
            let told = answered_to(rule_of(path), query, caller, &headers)
                .await
                .unwrap();
            assert_eq!(told.status.as_u16(), status, "{path} {query}");
            assert_eq!(told.body["error"]["code"], code, "{path} {query}");
            assert_eq!(kept(&told).as_deref(), cache, "{path} {query}");
            // Only the first has words for who may not ask.
            let is_told = !told.body["error"]["message"].is_null();
            assert_eq!(is_told, path == RECOVERY, "{path} {query}");
        }
    }

    /// A change asks for its key before it asks who the caller is, and for the caller before its body.
    #[tokio::test]
    async fn a_change_refuses_in_order() {
        let changes = CONTEXT.mount.rules.iter();
        let changes = changes.filter(|rule| rule.method == Method::POST);
        assert_eq!(changes.clone().count(), 9);
        for rule in changes {
            for (caller, key, status, code) in [
                (None, "1", 400, "invalid_idempotency_key"),
                (None, KEY, 401, "authentication_required"),
                (
                    Some(caller("fulfillment.view")),
                    KEY,
                    403,
                    "authorization_forbidden",
                ),
            ] {
                let headers = [("idempotency-key", key)];
                let told = answered_to(rule, "", caller, &headers).await.unwrap();
                assert_eq!(told.status.as_u16(), status, "{}", rule.path);
                assert_eq!(told.body["error"]["code"], code, "{}", rule.path);
            }
        }
    }

    #[tokio::test]
    async fn what_cannot_be_read_is_refused_without_the_database() {
        let many = (0..101).map(|n| format!("shp_{n}")).collect::<Vec<_>>();
        let many = format!("shipmentIds={}", many.join(","));
        for (path, query, code) in [
            (BOUGHT, "limit=ten", "invalid_query"),
            (SOLD, "offset=1.5", "invalid_query"),
            (PACKING_SLIPS, "", "validation_failed"),
            (PACKING_SLIPS, "shipmentIds=%20,,", "validation_failed"),
            (PACKING_SLIPS, &many, "validation_failed"),
            (INTAKE, "", "validation_failed"),
            (INTAKE, "facilityId=%20", "validation_failed"),
            (EXPECTED, "facilityId=fac_1", "validation_failed"),
            (
                EXPECTED,
                "facilityId=fac_1&identifier=%09",
                "validation_failed",
            ),
            (EXPECTED, "identifier=9400", "validation_failed"),
        ] {
            let refused = answered(rule_of(path), query).await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{path} {query}");
            assert_eq!(refused.body["error"]["code"], code, "{path} {query}");
        }
    }
}
