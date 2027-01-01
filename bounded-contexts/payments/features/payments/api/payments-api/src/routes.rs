//! The routes themselves: who may call each, and what is behind it. `api.ts` and the route files of
//! the two features it mounts for an account.

use crate::{
    NAME,
    availability::{self, Rules, Sources},
    changes::{Changer, grant},
    checkout::Checkout,
    chosen, fees,
    funding::{self, till::Till},
    methods::{self, View},
    mode, orders, payments, refreshed, removed, resumed,
    setups::Desk,
    starts::{self, Starter},
    webhook::{self, Ear},
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Asked, Call, Context, Failed, Hosted, Limit,
    Limiter, Mount, Projection, Refusals, Relayed, Rule, Setting, Subscription, Waits, coerce,
    sites::{MARKETPLACE, Sites, TRUSTS_PROXY},
};
use chase_sets_event_store::{Pool, room::changes_only_databases};
use chase_sets_marketplace_public_gallery::{
    Base, CATALOG_BASE, ENVIRONMENT, PHOTO_BASE, PHOTO_STORAGE, PROFILE,
};
use chase_sets_stripe::Stripe;
use http::{Method, StatusCode};
use std::sync::Arc;

const ORDER_INPUTS: &str = "/api/marketplace/account/order-inputs";
const USABLE_METHODS: &str = "/api/marketplace/account/checkout/saved-instruments";
const STATUS: &str = "/api/marketplace/account/checkout/status";
pub(crate) const PREVIEW: &str = "/api/marketplace/account/checkout/preview-status";
const RECOVERY: &str = "/api/marketplace/account/checkout/recovery";
const START: &str = "/api/marketplace/account/checkout/payment-start/{sessionId}";
const FEES: &str = "/api/marketplace/account/marketplace-checkout-fee-policy";
const METHODS: &str = "/api/marketplace/account/payment-methods";
/// Where a payment is started, and where an account tries again after one that did not succeed.
const PAYMENTS: &str = "/api/marketplace/account/payments";
const RECOVER: &str = "/api/marketplace/account/checkout/recover";
const PAYMENT: &str = "/api/marketplace/account/payments/{id}";
pub(crate) const TIMELINE: &str = "/api/marketplace/account/payments/{id}/timeline";
const FUNDINGS: &str = "/api/marketplace/account/wallet-fundings";
const FUNDING: &str = "/api/marketplace/account/wallet-fundings/{fundingId}";
const CHECK: &str = "/api/marketplace/account/wallet-fundings/{fundingId}/check";
const REFUNDS: &str = "/api/marketplace/account/wallet-fundings/{fundingId}/refunds";
const DEFAULT: &str = "/api/marketplace/account/payment-methods/{instrumentId}/default";
const REMOVE: &str = "/api/marketplace/account/payment-methods/{instrumentId}/remove";
const REFRESH: &str = "/api/marketplace/account/payment-methods/reconcile";
/// Where the setup of another method begins.
pub(crate) const SETUPS: &str = "/api/marketplace/account/payment-methods/setup-sessions";
pub(crate) const SETUP_OVER: &str =
    "/api/marketplace/account/payment-methods/setup-sessions/{processorSetupReference}/reconcile";

/// Where an operator puts a refund that was set aside back in line.
const RESUME: &str = "/api/marketplace/admin/refunds/{refundId}/resume";

/// The changes that ask Stripe. The host answers them when it has an account there, and leaves them to the TypeScript
/// API otherwise.
pub const ASKING_STRIPE: &[(Method, &str)] = &[
    (Method::POST, REMOVE),
    (Method::POST, REFRESH),
    (Method::POST, SETUPS),
    (Method::POST, SETUP_OVER),
    (Method::POST, RESUME),
    (Method::POST, FUNDINGS),
    (Method::POST, CHECK),
    (Method::POST, REFUNDS),
    (Method::POST, PAYMENTS),
    (Method::POST, RECOVER),
];

/// A read of a payment that also asks Stripe how it stands. The host answers it when it has an account there, and
/// leaves it to the TypeScript API otherwise.
pub const ASKED_OF_STRIPE: Relayed = Relayed {
    method: Method::GET,
    path: PAYMENT,
    asked: Some(Asked::Query("readProcessorStatus", "1")),
};

/// Where Stripe reports payments and saved payment methods. The host leaves it to the TypeScript API unless it was
/// also told how those reports are signed ([`Stripe::hearing_payments`]).
pub const WEBHOOK: &str = "/api/payments/provider/webhooks";

/// How the platform is set up with Stripe. The host leaves it to the TypeScript API unless it does all of that itself
/// ([`mode::is_told_here`]).
pub const MODE: &str = "/api/marketplace/payment-provider-mode";

/// Whether an account can add to its balance now.
const AVAILABILITY: &str = "/api/marketplace/account/wallet-fundings/availability";

pub(crate) const PUBLISHABLE_KEY: &str = "STRIPE_PUBLISHABLE_KEY";
/// Whether nobody may check out yet.
const CLOSED: &str = "CHASE_SETS_CHECKOUT_CLOSED";
pub(crate) const TERMS: &str = "commercial-terms";
const SETTLEMENT: &str = "settlement";
const IDENTITY: &str = "identity";

const REFUSALS: Refusals = Refusals {
    signed_out: Some("Authentication required."),
    forbidden: Some("Forbidden."),
};

pub(crate) const fn read(path: &'static str, access: Access, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access,
        refusals: REFUSALS,
        waits,
    }
}

/// Refused with a code alone.
const UNTOLD: Refusals = Refusals {
    signed_out: None,
    forbidden: None,
};

const fn of_fundings(path: &'static str, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access: BUYER,
        refusals: UNTOLD,
        waits,
    }
}

/// A change looks at what is there, and waits for nothing.
const fn change_for(path: &'static str, access: Access, refusals: Refusals) -> Rule {
    Rule {
        method: Method::POST,
        path,
        access,
        refusals,
        waits: Waits::None,
    }
}

const OWNER: Access = Access::Permission("orders.manage");

const fn change_of_fundings(path: &'static str) -> Rule {
    change_for(path, OWNER, UNTOLD)
}

/// A change of saved methods.
const fn change(path: &'static str) -> Rule {
    change_for(path, OWNER, REFUSALS)
}

/// A payment is started by whoever may buy, with an account or as a guest.
const fn start(path: &'static str) -> Rule {
    let access = Access::AnyOf(&["orders.manage", GUEST]);
    change_for(path, access, REFUSALS)
}

const fn optional(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}

const BUYER: Access = Access::Permission("orders.view");
pub(crate) const BUYER_OR_GUEST: Access = Access::AnyOf(&["orders.view", GUEST]);
const GUEST: &str = "guest-checkout.manage";

/// What a person agreed to in an account, as Identity's database says it.
pub(crate) const AGREED: &str = "identity-consent-projection";
/// Where each agreement stands now, one row for an account.
pub(crate) const AGREED_LAST: &str = "identity-consent-current-state-projection";
/// What an account is, and whether it may be used.
pub(crate) const ACCOUNTS: &str = "identity-account-projection";

/// Each source a projection reads, with the version its checkpoint carries. One of another context names that.
macro_rules! projections {
    (@) => { NAME };
    (@ $context:ident) => { $context };
    ($($name:literal $(in $context:ident)?: $($source:literal $version:literal),+;)+) => {
        &[$(Projection {
            context: projections!(@ $($context)?),
            name: $name,
            subscriptions: &[$(Subscription {
                source: $source,
                checkpoint: concat!($name, ":", $source, ":", $version),
            }),+],
        }),+]
    };
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            read(ORDER_INPUTS, BUYER_OR_GUEST, Waits::All),
            read(USABLE_METHODS, BUYER_OR_GUEST, Waits::All),
            // A buyer who just agreed to the Terms of Service is told what that changes.
            read(
                STATUS,
                BUYER_OR_GUEST,
                Waits::On(&["payments-order-input-projection", AGREED]),
            ),
            read(PREVIEW, BUYER_OR_GUEST, Waits::On(&[AGREED])),
            read(
                RECOVERY,
                BUYER_OR_GUEST,
                Waits::On(&[
                    "payments-order-input-projection",
                    "payments-payment-projection",
                    AGREED,
                ]),
            ),
            read(START, BUYER_OR_GUEST, Waits::All),
            read(FEES, BUYER_OR_GUEST, Waits::All),
            read(METHODS, BUYER, Waits::All),
            read(
                PAYMENT,
                BUYER_OR_GUEST,
                Waits::On(&["payments-payment-projection"]),
            ),
            read(TIMELINE, BUYER_OR_GUEST, Waits::All),
            of_fundings(FUNDINGS, Waits::All),
            // So is one who just agreed to the Payments Terms.
            of_fundings(
                AVAILABILITY,
                Waits::On(&["payments-wallet-funding-projection", ACCOUNTS, AGREED_LAST]),
            ),
            of_fundings(FUNDING, Waits::All),
            Rule {
                method: Method::GET,
                path: MODE,
                access: Access::Open,
                refusals: UNTOLD,
                waits: Waits::All,
            },
            change_of_fundings(FUNDINGS),
            change_of_fundings(CHECK),
            change_of_fundings(REFUNDS),
            change(DEFAULT),
            change(REMOVE),
            change(REFRESH),
            change(SETUPS),
            change(SETUP_OVER),
            start(PAYMENTS),
            start(RECOVER),
            Rule {
                method: Method::POST,
                path: RESUME,
                access: Access::Permission("support.remedies.retry"),
                refusals: REFUSALS,
                waits: Waits::None,
            },
            Rule {
                method: Method::POST,
                path: WEBHOOK,
                access: Access::Open,
                refusals: UNTOLD,
                waits: Waits::None,
            },
        ],
        relayed: &[ASKED_OF_STRIPE],
        // In the order the TypeScript API runs them, which is how it names those that are behind.
        projections: projections! {
            "identity-account-projection" in IDENTITY: "identity" "v1";
            "identity-consent-projection" in IDENTITY: "identity" "v1";
            "identity-consent-current-state-projection" in IDENTITY: "identity" "v1";
            "payments-payment-projection": "payments" "v1";
            "payments-payment-transactional-email-projection": "payments" "v1";
            "payments-refund-projection": "payments" "v1";
            "payments-refund-transactional-email-projection": "payments" "v1";
            "payments-wallet-funding-projection": "payments" "v1";
            "platform-policy-document-projection": "payments" "v1";
            "payments-order-input-projection": "ordering" "v3";
            "payments-fulfillment-dispute-evidence-source-projection": "fulfillment" "v1";
            "payments-order-cancellation-refund-effect": "ordering" "v1", "payments" "v1";
            "payments-account-risk-source-projection": "payments" "v1", "settlement" "v1";
            "payments-dispute-evidence-submission": "payments" "v1";
            "payments-support-refund-effect": "fulfillment" "v1", "platform-operations" "v1";
        },
    },
    // The last two only for the waits, which look there for the events of a change that Payments handles.
    reads: &[TERMS, SETTLEMENT, IDENTITY, "ordering", "fulfillment"],
    settings: &[
        Setting {
            name: PUBLISHABLE_KEY,
            is_needed: true,
        },
        Setting {
            name: CLOSED,
            is_needed: true,
        },
        optional(PHOTO_BASE),
        optional(PHOTO_STORAGE),
        optional(ENVIRONMENT),
        optional(CATALOG_BASE),
        optional(PROFILE),
        optional(availability::RUNTIME),
        optional(availability::PREPAID),
        optional(availability::APPROVED),
        optional(availability::REFERENCE),
        optional(availability::ACCOUNTS),
        optional("CHASE_SETS_RATE_LIMITS_DISABLED"),
        optional("CHASE_SETS_RATE_LIMIT_PAYMENTS_CARD_DECLINE_FINGERPRINT_MAX"),
        optional("CHASE_SETS_RATE_LIMIT_PAYMENTS_CARD_DECLINE_FINGERPRINT_WINDOW_MS"),
        optional("CHASE_SETS_RATE_LIMIT_PAYMENTS_CARD_DECLINE_FINGERPRINT_DISABLED"),
        optional("CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_ACCOUNT_MAX"),
        optional("CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_ACCOUNT_WINDOW_MS"),
        optional("CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_ACCOUNT_DISABLED"),
        optional("CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_IP_MAX"),
        optional("CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_IP_WINDOW_MS"),
        optional("CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_IP_DISABLED"),
        TRUSTS_PROXY,
        MARKETPLACE,
    ],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    payments: Pool,
    terms: Pool,
    settlement: Pool,
    sites: Sites,
    identity: Pool,
    funding: Rules,
    photos: Option<Base>,
    publishable_key: Option<String>,
    environment: Option<String>,
    declines: Limit,
    /// How often payments may be started for one account, and from one address.
    starts: [(&'static str, Limiter); 2],
    /// Nobody may start one yet.
    is_closed: bool,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            payments: hosted.database(NAME),
            terms: hosted.database(TERMS),
            settlement: hosted.database(SETTLEMENT),
            sites: Sites::of(hosted),
            identity: hosted.database(IDENTITY),
            funding: Rules::of(|name| hosted.setting(name), ENVIRONMENT),
            photos: Base::configured(|name| hosted.setting(name)),
            publishable_key: hosted.setting(PUBLISHABLE_KEY).map(str::to_owned),
            environment: hosted.setting(ENVIRONMENT).map(str::to_owned),
            declines: webhook::declines::USUAL
                .configured(webhook::declines::KEY, |name| hosted.setting(name)),
            starts: starts::LIMITS.map(|(surface, key, usual)| {
                let limit = usual.configured(key, |name| hosted.setting(name));
                (surface, Limiter::new(surface, limit))
            }),
            is_closed: starts::is_closed(hosted.setting(CLOSED)),
        }
    }
}

impl Answers for Routes {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        self.answer_acting(rule, call, None)
    }

    fn answer_acting(
        self: Arc<Self>,
        rule: &'static Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Answering {
        Box::pin(async move {
            let (db, acting) = (&self.payments, acting.as_ref());
            match rule.path {
                DEFAULT => chosen::choose(db, call, acting).await,
                REMOVE => removed::remove(db, stripe()?, call, acting).await,
                REFRESH => refreshed::refresh(db, stripe()?, call).await,
                SETUPS => {
                    let key = self.publishable_key.as_deref();
                    self.desk()?.begin(call, acting, self.sites, key).await
                }
                SETUP_OVER => self.desk()?.finish(call).await,
                RESUME => resumed::resume(db, stripe()?, call).await,
                CHECK | REFUNDS => self.fund(rule, call, acting).await,
                FUNDINGS if rule.method == Method::POST => self.fund(rule, call, acting).await,
                PAYMENTS | RECOVER => self.start(rule, call, acting).await,
                WEBHOOK => self.hear(call).await,
                MODE => Ok(mode::told(
                    chase_sets_stripe::kept(),
                    self.environment.as_deref(),
                )),
                _ => self.handle(rule, call).await,
            }
        })
    }
}

impl Routes {
    fn desk(&self) -> Result<Desk<'_>, Failed> {
        Ok(Desk {
            db: &self.payments,
            stripe: stripe()?,
        })
    }

    /// A person adds money by card, asks how that stands or has some paid back. An agent may only read.
    async fn fund(
        &self,
        rule: &Rule,
        call: Call,
        acting: Option<&Acting>,
    ) -> Result<Answer, Failed> {
        // Stripe is asked for something only once that is stored, and otherwise only read.
        changes_only_databases();
        if grant(acting).is_some() {
            let (status, code) = (StatusCode::FORBIDDEN, "funding_agent_forbidden");
            return Ok(Answer::refused(status, code, None));
        }
        let till = Till {
            payments: &self.payments,
            settlement: &self.settlement,
            identity: &self.identity,
            terms: &self.terms,
            stripe: stripe()?,
            rules: &self.funding,
            publishable_key: self.publishable_key.as_deref(),
            context: Changer::of(&self.payments, &call)?.context,
            commits: call.commits,
        };
        let id = call.params.get("fundingId");
        if rule.path == CHECK {
            return till.check(id).await;
        }
        let body = match call.body.read().await {
            Ok(body) => coerce::parse(&body).unwrap_or_default(),
            Err(refused) => return Ok(refused),
        };
        Ok(match rule.path {
            REFUNDS => till.refund(id, &body).await,
            _ => till.create(&body).await,
        })
    }

    /// Somebody pays for their orders. Stripe is asked for the payment only once it is stored.
    async fn start(
        &self,
        rule: &Rule,
        call: Call,
        acting: Option<&Acting>,
    ) -> Result<Answer, Failed> {
        changes_only_databases();
        let caller = call.signed_in()?;
        let is_guest = caller.may(GUEST);
        let user = caller.user_id.clone();
        let keys = [format!("account:{}", caller.account_id), call.address()];
        for ((surface, limiter), key) in self.starts.iter().zip(keys) {
            if let Some(seconds) = limiter.limited_as_made(&key) {
                return Ok(starts::limited(surface, starts::TOO_MANY, seconds));
            }
        }
        // `createCheckoutClosedMiddleware`: before anything is looked at, stored or asked of Stripe.
        if self.is_closed {
            tracing::info!(
                r#type = "checkout_closed_refusal",
                route = rule.path,
                method = %rule.method,
                actorKind = acting.map_or("", |acting| acting.role_key.as_str()),
                "checkout_closed_refusal"
            );
            return Ok(starts::not_open());
        }
        let starter = Starter {
            db: &self.payments,
            identity: &self.identity,
            user: &user,
            terms: &self.terms,
            stripe: stripe()?,
            declines: self.declines,
            publishable_key: self.publishable_key.as_deref(),
            context: Changer::of(&self.payments, &call)?.context,
            commits: call.commits.clone(),
        };
        let buyer = starts::Buyer::of(&call, self.sites, is_guest);
        let body = match call.body.read().await {
            Ok(body) => coerce::parse(&body),
            Err(refused) => return Ok(refused),
        };
        let body = body.ok_or_else(|| Failed("the body of a request is no JSON".into()))?;
        match rule.path {
            PAYMENTS if body.is_null() => Err(Failed("the body of a request says nothing".into())),
            PAYMENTS => starter.create(&buyer, &body).await,
            _ => starter.recover(&buyer, &body).await,
        }
    }

    /// What Stripe tells by itself. Nobody is signed in: the signature says who sent it.
    async fn hear(&self, call: Call) -> Result<Answer, Failed> {
        changes_only_databases();
        let signature = call.header("stripe-signature");
        let body = match call.body.read().await {
            Ok(body) => body,
            Err(refused) => return Ok(refused),
        };
        let stripe = stripe()?;
        let secrets = stripe
            .payments()
            .ok_or_else(|| Failed("nothing says how Stripe signs its reports".into()))?;
        let ear = Ear {
            db: &self.payments,
            settlement: Some((&self.settlement, self.funding.is_held)),
            stripe,
            declines: self.declines,
            commits: &call.commits,
        };
        Ok(ear.hear(secrets, &body, signature.as_deref()).await)
    }

    async fn handle(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let db = &self.payments;
        let caller = call.signed_in()?;
        let account = &caller.account_id;
        let id = call.params.get("id");
        let checkout = Checkout {
            payments: db,
            settlement: &self.settlement,
            identity: &self.identity,
            terms: &self.terms,
            user: &caller.user_id,
            account,
        };
        match rule.path {
            ORDER_INPUTS => orders::inputs(db, self.photos.as_ref(), account, &call.query).await,
            USABLE_METHODS => methods::list(db, account, View::Checkout).await,
            STATUS => checkout.status(&call.query).await,
            PREVIEW => checkout.preview(&call.query).await,
            RECOVERY => checkout.recovery(&call.query).await,
            START => payments::start(db, account, call.params.get("sessionId")).await,
            FEES => fees::policy(&self.terms).await,
            METHODS => methods::list(db, account, View::Management).await,
            PAYMENT => {
                let asks = call.query.get("readProcessorStatus") == Some("1");
                let stripe = asks.then(stripe).transpose()?;
                payments::single(db, stripe, self.publishable_key.as_deref(), account, id).await
            }
            TIMELINE => payments::timeline(db, account, id).await,
            FUNDINGS => funding::list(db, account).await,
            AVAILABILITY => {
                let sources = Sources {
                    payments: db,
                    settlement: &self.settlement,
                    identity: &self.identity,
                };
                availability::read(sources, &self.funding, account).await
            }
            FUNDING => funding::single(db, account, call.params.get("fundingId")).await,
            _ => Err(unhandled()),
        }
    }
}

/// The account a request that asks Stripe is here for.
pub(crate) fn stripe() -> Result<&'static Stripe, Failed> {
    chase_sets_stripe::kept().ok_or_else(|| Failed("no account at Stripe was named".into()))
}

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::changes;
    use chase_sets_api_mounts::{Body, Caller, Commits, Limits, Query};
    use http::HeaderMap;
    use std::{collections::HashMap, time::Duration};

    /// What a route answers over databases that never do.
    async fn answered(rule: &'static Rule, query: &str) -> Result<Answer, Failed> {
        asked(rule, &rule.path.replace("{id}", "pay_1"), query, "").await
    }

    async fn asked(
        rule: &'static Rule,
        path: &str,
        query: &str,
        body: &'static str,
    ) -> Result<Answer, Failed> {
        let settings = HashMap::from([(availability::PREPAID, "true".to_owned())]);
        with(settings, rule, path, query, body).await
    }

    async fn with(
        settings: HashMap<&'static str, String>,
        rule: &'static Rule,
        path: &str,
        query: &str,
        body: &'static str,
    ) -> Result<Answer, Failed> {
        send(told(settings), rule, path, query, body).await
    }

    fn told(settings: HashMap<&'static str, String>) -> Arc<dyn Answers> {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let hosted = Hosted::new(
            HashMap::from([NAME, TERMS, SETTLEMENT, IDENTITY].map(|name| (name, pool.clone()))),
            settings,
            Arc::new(Limits::new(pool)),
        );
        (CONTEXT.answers)(&hosted)
    }

    async fn send(
        answers: Arc<dyn Answers>,
        rule: &'static Rule,
        path: &str,
        query: &str,
        body: &'static str,
    ) -> Result<Answer, Failed> {
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: vec!["orders.view"],
        };
        let call = Call {
            caller: Some(caller),
            params: rule.params(path),
            query: Query::parse(Some(query)),
            headers: HeaderMap::new(),
            body: Body::new(async move { Ok(body.into()) }),
            trace: None,
            commits: Commits::default(),
        };
        answers.answer(rule, call).await
    }

    const FUNDED: &str = "wfp_01H00000000000000000000001";

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        for rule in CONTEXT.mount.rules {
            // How the process is set up is stored nowhere.
            if rule.method != Method::GET || rule.path == MODE {
                continue;
            }
            let path = rule.path.replace("{id}", "pay_1");
            let path = path.replace("{fundingId}", FUNDED);
            let told = asked(rule, &path, "orderId=ord_1", "").await;
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
            assert!(told.is_err(), "{}", rule.path);
        }
    }

    #[tokio::test]
    async fn a_process_without_an_account_does_not_say_how_it_is_set_up() {
        let told = asked(rule(MODE), MODE, "", "").await.unwrap();
        assert_eq!(told.status, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(told.body["error"]["code"], mode::UNAVAILABLE);
    }

    #[tokio::test]
    async fn no_money_is_added_while_nobody_holds_it() {
        let told = with(HashMap::new(), rule(AVAILABILITY), AVAILABILITY, "", "").await;
        assert_eq!(
            told.unwrap().body.to_string(),
            r#"{"available":false,"reason":"funding_prepaid_balance_off"}"#
        );
    }

    #[tokio::test]
    async fn no_payment_is_started_unless_checkout_is_said_to_be_open() {
        for (said, is_open) in [
            (None, false),
            (Some("true"), false),
            (Some("perhaps"), false),
            (Some("false"), true),
            (Some("OFF"), true),
        ] {
            let settings: HashMap<_, _> = said
                .map(|said| (CLOSED, said.to_owned()))
                .into_iter()
                .collect();
            for path in [PAYMENTS, RECOVER] {
                // Not even what is no request is looked at.
                let told = with(settings.clone(), rule(path), path, "", "{").await;
                assert_eq!(told == Ok(starts::not_open()), !is_open, "{path} {said:?}");
            }
        }
        let told = starts::not_open();
        assert_eq!(told.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            told.body.to_string(),
            r#"{"error":{"code":"checkout_closed","message":"Checkout is closed until public launch."}}"#
        );
    }

    #[tokio::test]
    async fn who_asks_too_often_is_told_so_while_checkout_is_closed() {
        let answers = told(HashMap::new());
        let ask = || send(answers.clone(), rule(PAYMENTS), PAYMENTS, "", "");
        for _ in 0..10 {
            assert_eq!(ask().await, Ok(starts::not_open()));
        }
        let status = ask().await.map(|told| told.status);
        assert_eq!(status, Ok(StatusCode::TOO_MANY_REQUESTS));
    }

    fn rule(path: &str) -> &'static Rule {
        let mut rules = CONTEXT.mount.rules.iter();
        rules.find(|rule| rule.path == path).unwrap()
    }

    #[tokio::test]
    async fn what_is_no_funding_s_id_is_not_found_without_the_database() {
        for id in [
            "",
            "wfp_1",
            "pay_01H00000000000000000000001",
            &FUNDED.to_lowercase(),
        ] {
            let path = FUNDING.replace("{fundingId}", id);
            let told = asked(rule(FUNDING), &path, "", "").await.unwrap();
            assert_eq!(told.status, StatusCode::NOT_FOUND, "{id}");
            assert_eq!(
                told.body.to_string(),
                r#"{"error":{"code":"funding_not_found"}}"#
            );
        }
    }

    #[tokio::test]
    async fn a_method_is_only_chosen_for_the_account_and_the_change_that_are_named() {
        let choose = |method: &'static str, body| async move {
            let path = DEFAULT.replace("{instrumentId}", method);
            let told = asked(rule(DEFAULT), &path, "", body).await.unwrap();
            let error = &told.body["error"];
            (
                told.status.as_u16(),
                error["message"].as_str().unwrap().to_owned(),
            )
        };
        for body in [
            "",
            "{",
            "null",
            "[]",
            r#""acc_1""#,
            r#"{"accountId":"acc_2","attemptId":"0f4c1b1e-7f1a-4a5e-9b1c-0123456789ab"}"#,
        ] {
            let right = (409, changes::OTHER_ACCOUNT.to_owned());
            assert_eq!(choose("sci_1", body).await, right, "{body}");
        }
        for body in [
            r#"{"accountId":"acc_1"}"#,
            r#"{"accountId":"acc_1","attemptId":5}"#,
            r#"{"accountId":"acc_1","attemptId":"0F4C1B1E-7F1A-4A5E-9B1C-0123456789AB"}"#,
        ] {
            // It is looked at before the method is.
            let right = (400, changes::NO_ATTEMPT.to_owned());
            assert_eq!(choose("%20", body).await, right, "{body}");
        }
        let whole = r#"{"accountId":"acc_1","attemptId":"0f4c1b1e-7f1a-4a5e-9b1c-0123456789ab"}"#;
        let right = (400, changes::NO_METHOD.to_owned());
        assert_eq!(choose("%20", whole).await, right);
        let right = (503, changes::UNCONFIRMED.to_owned());
        assert_eq!(choose("sci_1", whole).await, right);
    }

    #[tokio::test]
    async fn orders_that_are_not_named_are_refused_without_the_database() {
        let mut rules = CONTEXT.mount.rules.iter();
        let rule = rules.find(|rule| rule.path == ORDER_INPUTS).unwrap();
        for query in ["", "orderIds=%20,", "orderId=%20"] {
            let refused = answered(rule, query).await.unwrap();
            assert_eq!(refused.status, StatusCode::NOT_FOUND, "{query}");
            assert_eq!(refused.body["error"]["code"], "validation_failed");
        }
    }
}
