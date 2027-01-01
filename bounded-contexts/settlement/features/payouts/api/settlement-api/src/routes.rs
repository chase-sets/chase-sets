//! The routes themselves: who may call each, and the read behind it. `api.ts` and the route files of
//! the features it mounts.

use crate::{
    NAME, Stop,
    adjusting::Adjuster,
    adjustments::{self, Asked},
    asking, attention, collections,
    fundings::{self, Named},
    health,
    holds::{self, Decision},
    jobs, kept, milliseconds,
    onboarding::{self, Applicant},
    operations,
    operator::Operator,
    page, payouts,
    policies::{self, Policy},
    prepaid, preview, readiness, reconciliation,
    reported::Books,
    request::{self, Requester},
    setup::Seller,
    status, support_holds, wallet,
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Call, Caller, Commits, Context, Failed, Hosted,
    Mount, Page, Projection, Refusals, Rule, Setting, Subscription, Waits, coerce, job_events,
};
use chase_sets_event_store::{Pool, now, room::changes_only_databases};
use chase_sets_payments_account_limits::Pools;
use chase_sets_payments_api::reviewing::Reviewer;
use chase_sets_policy_documents::{self as documents, reads};
use chase_sets_projection_runner::js;
use chase_sets_stripe::Stripe;
use http::{Method, StatusCode};
use serde_json::json;
use std::sync::Arc;

const STATUS: &str = "/api/settlement/account-status";
pub(crate) const WALLET: &str = "/api/settlement/wallet";
pub(crate) const ENTRIES: &str = "/api/settlement/wallet/entries";
const OWN_ADJUSTMENT: &str = "/api/settlement/wallet/adjustments/{reference}";
const READINESS: &str = "/api/settlement/payout-readiness";
const PROGRESS: &str = "/api/settlement/payout-setup/progress";
pub(crate) const PAYOUTS: &str = "/api/settlement/payouts";
pub(crate) const PAYOUT: &str = "/api/settlement/payouts/{id}";
const TIMELINE: &str = "/api/settlement/payouts/{id}/timeline";
const QUICK_AMOUNTS: &str = "/api/settlement/payouts/quick-amounts";
const QUOTE: &str = "/api/settlement/payouts/preview";
const UNFINISHED: &str = "/api/settlement/payouts/reconciliation";
const RUNS: &str = "/api/settlement/payouts/reconciliation/runs";
const RUN: &str = "/api/settlement/payouts/reconciliation/run";
const JOB: &str = "/api/settlement/payouts/reconciliation/jobs/{jobId}";
const JOB_EVENTS: &str = "/api/settlement/payouts/reconciliation/jobs/{jobId}/events";
const KEYS: &str = "/api/settlement/payouts/provider-idempotency";
const FORECAST: &str = "/api/settlement/payouts/platform-balance-forecast";
const MONEY: &str = "/api/settlement/money-health";
/// Where a seller is shown Stripe's forms for their payout account.
const BEGIN: &str = "/api/settlement/payout-setup/embedded-session";
const MANAGE: &str = "/api/settlement/payout-setup/account-management-embedded-session";
const NOTIFY: &str = "/api/settlement/payout-setup/notification-banner-session";
pub(crate) const REFRESH: &str = "/api/settlement/payout-setup/refresh";
const PROVIDER: &str = "/api/settlement/provider-health";
/// Where Stripe reports payouts and payout accounts. The host leaves it to the TypeScript API unless it was also
/// told how those reports are signed ([`Stripe::hearing`]).
pub const WEBHOOK: &str = "/api/settlement/provider/money-movement/webhooks";
const HOLD: &str = "/api/settlement/accounts/{accountId}/payout-review-hold";
pub(crate) const SUPPORT_HOLDS: &str = "/api/settlement/accounts/{accountId}/support-holds";
pub(crate) const RELEASE: &str =
    "/api/settlement/accounts/{accountId}/support-holds/{supportRequestId}/release";
const ADJUSTMENTS: &str = "/api/settlement/wallet-adjustments";
const ADJUSTMENT: &str = "/api/settlement/wallet-adjustments/{adjustmentId}";
const REPORT: &str = "/api/settlement/wallet-adjustments/reconciliation";
const SUMMARY: &str = "/api/settlement/wallet-adjustments/accounts/{accountId}/summary";
const OF_ACCOUNT: &str = "/api/settlement/wallet-adjustments/accounts/{accountId}/adjustments";
const LEDGER: &str = "/api/settlement/wallet-adjustments/accounts/{accountId}/ledger";
const FUNDINGS: &str = "/api/settlement/wallet/prepaid-funding-candidates";
const FUNDING: &str = "/api/settlement/wallet/prepaid-funding-candidates/{fundingId}";
const PREPAID: &str = "/api/settlement/wallet/prepaid/accounts/{accountId}";
pub(crate) const ATTENTION: &str = "/api/settlement/wallet/prepaid/attention";
pub(crate) const SET_ASIDE: &str = "/api/settlement/wallet/prepaid/kept-facts/{eventId}/set-aside";
pub(crate) const PUT_BACK: &str = "/api/settlement/wallet/prepaid/kept-facts/{eventId}/return";
const ACKNOWLEDGE: &str =
    "/api/settlement/wallet/prepaid/funding-refund-attention/{fundingId}/{index}/acknowledge";
const RECHECK: &str =
    "/api/settlement/wallet/prepaid/funding-refunds/{fundingId}/{refundId}/recheck";
const SETTLE_OUTSIDE: &str =
    "/api/settlement/wallet/prepaid/funding-refunds/{fundingId}/{refundId}/settle-outside-refund";
const COLLECTIONS: &str = "/api/settlement/wallet/negative-balances/evaluate-collections";
const PREVIEW: &str = "/api/settlement/wallet-adjustments/preview";
const APPROVE: &str = "/api/settlement/wallet-adjustments/{adjustmentId}/approve";
const REJECT: &str = "/api/settlement/wallet-adjustments/{adjustmentId}/reject";
const REVERSE: &str = "/api/settlement/wallet-adjustments/{adjustmentId}/reverse";
const CLEARANCES: &str = "/api/settlement/clearance-policy";
const CLEARANCE: &str = "/api/settlement/clearance-policy/{id}";
const BOUNDS: &str = "/api/settlement/payout-bounds-policy";
const BOUND: &str = "/api/settlement/payout-bounds-policy/{id}";

/// The routes that ask Stripe, or say how it is connected. The host leaves them to the TypeScript API unless it was
/// given an account of its own there (`chase_sets_stripe::keep`).
pub const ASKING_STRIPE: &[(Method, &str)] = &[
    (Method::GET, FORECAST),
    (Method::GET, MONEY),
    (Method::GET, PROVIDER),
    (Method::POST, QUOTE),
    (Method::POST, PAYOUTS),
    (Method::POST, BEGIN),
    (Method::POST, MANAGE),
    (Method::POST, NOTIFY),
    (Method::POST, REFRESH),
    (Method::POST, RECHECK),
    (Method::POST, SETTLE_OUTSIDE),
];

/// The accounts that were closed and those an operator belongs to are in its database.
pub(crate) const IDENTITY: &str = "identity";

/// Where the money that accounts add by card waits for a person.
const PAYMENTS: &str = "payments";

/// `PREPAID_BALANCE_SETTING`. It is on when it is exactly `true`.
pub(crate) const PREPAID_BALANCE: &str = "SETTLEMENT_PREPAID_BALANCE_ENABLED";

/// Opens an operator's reads, and every account's payouts in them.
const EVERY_ACCOUNT: &str = "payouts.platform.view";
const RECONCILE: &str = "payouts.reconcile";
const HOLDS: &str = "payout-review-holds.manage";

const PAYOUT_PAGES: Waits = Waits::On(&["settlement-payout-projection"]);
const READINESS_PAGES: Waits = Waits::On(&["settlement-payout-readiness-projection"]);

const REFUSALS: Refusals = Refusals {
    signed_out: Some("Authentication required."),
    forbidden: Some("Forbidden."),
};

/// Of the routes that say no words.
const UNSAID: Refusals = Refusals {
    signed_out: None,
    forbidden: None,
};

const fn read(path: &'static str, access: Access, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access,
        refusals: REFUSALS,
        waits,
    }
}

const fn of_policy(path: &'static str) -> Rule {
    read(path, Access::Permission(EVERY_ACCOUNT), Waits::All)
}

/// A change looks at what is there, and waits for nothing.
const fn change(method: Method, path: &'static str, permission: &'static str) -> Rule {
    Rule {
        method,
        path,
        access: Access::Permission(permission),
        refusals: REFUSALS,
        waits: Waits::None,
    }
}

const fn set(method: Method, path: &'static str) -> Rule {
    change(method, path, "payouts.manage")
}

const fn reconcile(path: &'static str) -> Rule {
    change(Method::POST, path, RECONCILE)
}

const fn decide(method: Method, path: &'static str) -> Rule {
    Rule {
        method,
        path,
        access: Access::Permission(HOLDS),
        refusals: UNSAID,
        waits: Waits::None,
    }
}

/// Of holds, which two permissions open.
const fn of_holds(path: &'static str) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access: Access::SignedIn,
        refusals: UNSAID,
        waits: Waits::All,
    }
}

const fn adjust(path: &'static str, permission: &'static str) -> Rule {
    change(Method::POST, path, permission)
}

const fn own(path: &'static str, waits: Waits) -> Rule {
    read(path, Access::Permission("payouts.view"), waits)
}

const fn of_adjustments(path: &'static str) -> Rule {
    read(
        path,
        Access::Permission("wallet-adjustments.view"),
        Waits::All,
    )
}

/// The routes [`EVERY_ACCOUNT`] opens as well as a permission of their own.
fn own_permission(path: &str) -> Option<&'static str> {
    match path {
        UNFINISHED | RUNS | JOB | JOB_EVENTS | FORECAST | MONEY | PROVIDER => Some(RECONCILE),
        HOLD | SUPPORT_HOLDS => Some(HOLDS),
        _ => None,
    }
}

/// Each source a projection reads, with the version its checkpoint carries.
macro_rules! projections {
    ($($name:literal: $($source:literal $version:literal),+;)+) => {
        &[$(Projection {
            context: NAME,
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
            own(STATUS, Waits::All),
            own(WALLET, Waits::All),
            own(ENTRIES, Waits::All),
            own(OWN_ADJUSTMENT, Waits::All),
            own(READINESS, READINESS_PAGES),
            own(PROGRESS, Waits::All),
            own(PAYOUTS, Waits::All),
            own(PAYOUT, PAYOUT_PAGES),
            own(TIMELINE, Waits::All),
            own(QUICK_AMOUNTS, PAYOUT_PAGES),
            change(Method::POST, QUOTE, "payouts.request"),
            change(Method::POST, PAYOUTS, "payouts.request"),
            change(Method::POST, BEGIN, "payouts.setup"),
            change(Method::POST, MANAGE, "payouts.setup"),
            change(Method::POST, NOTIFY, "payouts.view"),
            change(Method::POST, REFRESH, "payouts.setup"),
            read(UNFINISHED, Access::SignedIn, PAYOUT_PAGES),
            read(RUNS, Access::SignedIn, Waits::All),
            reconcile(RUN),
            read(JOB, Access::SignedIn, Waits::All),
            read(JOB_EVENTS, Access::SignedIn, Waits::All),
            read(KEYS, Access::Permission(RECONCILE), PAYOUT_PAGES),
            read(FORECAST, Access::SignedIn, PAYOUT_PAGES),
            read(MONEY, Access::SignedIn, Waits::All),
            read(PROVIDER, Access::SignedIn, Waits::All),
            Rule {
                method: Method::POST,
                path: WEBHOOK,
                access: Access::Open,
                refusals: UNSAID,
                waits: Waits::None,
            },
            of_holds(HOLD),
            decide(Method::POST, HOLD),
            decide(Method::DELETE, HOLD),
            of_holds(SUPPORT_HOLDS),
            decide(Method::POST, RELEASE),
            of_adjustments(ADJUSTMENTS),
            of_adjustments(ADJUSTMENT),
            of_adjustments(REPORT),
            of_adjustments(SUMMARY),
            of_adjustments(OF_ACCOUNT),
            of_adjustments(LEDGER),
            own(FUNDINGS, Waits::All),
            own(FUNDING, Waits::All),
            read(PREPAID, Access::Permission(RECONCILE), Waits::All),
            read(ATTENTION, Access::Permission(RECONCILE), Waits::All),
            reconcile(SET_ASIDE),
            reconcile(PUT_BACK),
            reconcile(ACKNOWLEDGE),
            reconcile(RECHECK),
            reconcile(SETTLE_OUTSIDE),
            reconcile(COLLECTIONS),
            adjust(PREVIEW, "wallet-adjustments.create"),
            adjust(ADJUSTMENTS, "wallet-adjustments.create"),
            adjust(APPROVE, "wallet-adjustments.approve"),
            adjust(REJECT, "wallet-adjustments.approve"),
            adjust(REVERSE, "wallet-adjustments.reverse"),
            of_policy(CLEARANCES),
            of_policy(CLEARANCE),
            set(Method::POST, CLEARANCES),
            set(Method::PUT, CLEARANCE),
            of_policy(BOUNDS),
            of_policy(BOUND),
            set(Method::POST, BOUNDS),
            set(Method::PUT, BOUND),
        ],
        relayed: &[],
        projections: projections! {
            "settlement-wallet-projection": "settlement" "v1";
            "settlement-protection-coverage-projection": "settlement" "v1";
            "settlement-payout-readiness-projection": "settlement" "v1";
            "settlement-payout-projection": "settlement" "v1";
            "settlement-payout-transactional-email-projection": "settlement" "v1";
            "platform-policy-document-projection": "settlement" "v1";
            "settlement-payment-input-projection": "payments" "v3";
            "settlement-support-hold-projection": "payments" "v1", "settlement" "v1", "platform-operations" "v1";
            "settlement-support-hold-release-projection": "payments" "v1", "settlement" "v2", "platform-operations" "v1";
            "settlement-liability-allocation-reserve-projection": "platform-operations" "v1";
            "settlement-wallet-funding-source-projection": "payments" "v1";
            "settlement-account-risk-source-projection": "identity" "v1", "marketplace" "v3", "payments" "v1", "settlement" "v1";
            "settlement-payout-review-hold-migration": "identity" "v1";
            "settlement-inventory-recovery-workflow": "inventory" "v1";
            "settlement-support-hold-lifecycle-projection": "platform-operations" "v1";
        },
    },
    // The last two only for the waits, which look there for the events of a change that Settlement handles.
    reads: &[IDENTITY, PAYMENTS, "marketplace", "inventory"],
    settings: &[Setting {
        name: PREPAID_BALANCE,
        is_needed: false,
    }],
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

struct Routes {
    settlement: Pool,
    identity: Pool,
    payments: Pool,
    is_prepaid_on: bool,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            settlement: hosted.database(NAME),
            identity: hosted.database(IDENTITY),
            payments: hosted.database(PAYMENTS),
            is_prepaid_on: hosted.setting(PREPAID_BALANCE) == Some("true"),
        }
    }

    /// Everything a request says is looked at before a connection is taken.
    async fn handle(&self, rule: &Rule, call: Call) -> Result<Answer, Stop> {
        let caller = call.signed_in()?;
        let account = caller.account_id.as_str();
        let reads_every_account = caller.may(EVERY_ACCOUNT);
        let is_refused = own_permission(rule.path)
            .is_some_and(|permission| !reads_every_account && !caller.may(permission));
        if is_refused {
            return Err(Stop::Refused(Answer::refused(
                StatusCode::FORBIDDEN,
                "authorization_forbidden",
                rule.refusals.forbidden,
            )));
        }
        let of = (!reads_every_account).then_some(account);
        let may_request = caller.may("payouts.request");
        let (query, pool) = (&call.query, &self.settlement);
        let given = |name| call.params.get(name);
        if rule.path == JOB_EVENTS {
            let id = given("jobId");
            operations::job(&mut pool.session().await?, of, id).await?;
            let key = format!("account:{account}");
            // What let the caller in, which also says whose jobs they read.
            let access = Access::Permission(match of {
                Some(_) => "payouts.reconcile",
                None => EVERY_ACCOUNT,
            });
            let feed = job_events::feed(&call, key, operations::watched(pool, of, id));
            return Ok(Answer::feed(feed.while_may(access)));
        }
        // Who says when money added by card stops waiting.
        let waits = Pools {
            payments: &self.payments,
            identity: &self.identity,
        };
        Ok(Answer::ok(match rule.path {
            STATUS => status::read(pool, waits, account, may_request).await?,
            WALLET => wallet::own(pool, waits, account).await?,
            ENTRIES => {
                let page = Page::held(query, 50.0, 250.0)?;
                wallet::own_entries(&mut pool.session().await?, account, page).await?
            }
            OWN_ADJUSTMENT => {
                let reference = given("reference");
                wallet::own_adjustment(&mut pool.session().await?, account, reference).await?
            }
            READINESS => {
                let readiness = readiness::read(&mut pool.session().await?, account).await?;
                readiness.with_decision(milliseconds(&now())?)?
            }
            PROGRESS => readiness::read(&mut pool.session().await?, account)
                .await?
                .progress(),
            PAYOUTS => {
                let page = Page::held(query, 50.0, 250.0)?;
                payouts::all(&mut pool.session().await?, account, page, may_request).await?
            }
            PAYOUT => payouts::single(&mut pool.session().await?, account, given("id")).await?,
            TIMELINE => payouts::timeline(&mut pool.session().await?, account, given("id")).await?,
            QUICK_AMOUNTS => payouts::quick_amounts(&mut pool.session().await?, account).await?,
            UNFINISHED => {
                let limit = Page::limit(query, 100.0, 500.0)?;
                let filter = query.get("filter");
                operations::unfinished(&mut pool.session().await?, of, filter, limit).await?
            }
            RUNS => {
                let limit = Page::limit(query, 25.0, 100.0)?;
                operations::runs(&mut pool.session().await?, limit).await?
            }
            JOB => operations::job(&mut pool.session().await?, of, given("jobId")).await?,
            KEYS => {
                let limit = Page::limit(query, 25.0, 100.0)?;
                operations::keys(&mut pool.session().await?, of, limit).await?
            }
            FORECAST => health::forecast(pool, stripe()?).await?,
            MONEY => health::money(pool, &self.identity, stripe()?, of).await?,
            PROVIDER => health::provider(),
            HOLD => holds::read(&mut pool.session().await?, given("accountId")).await?,
            SUPPORT_HOLDS => {
                support_holds::all(&mut pool.session().await?, given("accountId")).await?
            }
            ADJUSTMENTS => {
                let asked = Asked::among_all(query)?;
                adjustments::all(&mut pool.session().await?, &asked).await?
            }
            ADJUSTMENT => {
                let id = page::id(given("adjustmentId"), "wad", "adjustmentId")?;
                adjustments::single(&mut pool.session().await?, id).await?
            }
            REPORT => {
                let page = page::strict(query)?;
                reconciliation::report(&mut pool.session().await?, page).await?
            }
            SUMMARY => {
                let id = page::id(given("accountId"), "acc", "accountId")?;
                adjustments::wallet_of(&mut pool.session().await?, id).await?
            }
            OF_ACCOUNT => {
                let asked = Asked::of_one(given("accountId"), query)?;
                adjustments::all(&mut pool.session().await?, &asked).await?
            }
            LEDGER => {
                let id = page::id(given("accountId"), "acc", "accountId")?;
                let page = page::strict(query)?;
                wallet::entries(&mut pool.session().await?, id, page).await?
            }
            FUNDINGS => {
                let asked = prepaid::Asked::read(query)?;
                prepaid::all(&mut pool.session().await?, account, &asked).await?
            }
            FUNDING => {
                let funding = given("fundingId");
                prepaid::single(&mut pool.session().await?, account, funding).await?
            }
            PREPAID => {
                let id = page::id(given("accountId"), "acc", "accountId")?;
                prepaid::of_account(&mut pool.session().await?, id).await?
            }
            ATTENTION => {
                let asked = attention::Asked::read(query)
                    .ok_or_else(|| Failed("an offset is past every row".into()))?;
                attention::read(pool, &self.payments, self.is_prepaid_on, &asked).await?
            }
            _ => return Err(unhandled().into()),
        }))
    }
}

/// Whether answering it may change something at Stripe or be told by it, so that no other host answers it as well.
fn asks_stripe(rule: &Rule) -> bool {
    let mut asking = ASKING_STRIPE.iter();
    rule.path == WEBHOOK
        || asking.any(|(method, path)| rule.method == *method && rule.path == *path)
}

/// The account these routes are here for.
pub(crate) fn stripe() -> Result<&'static Stripe, Failed> {
    chase_sets_stripe::kept().ok_or_else(|| Failed("no account at Stripe was named".into()))
}

impl Routes {
    /// What a policy is, one document of it, or a change to either.
    async fn policy(&self, policy: Policy, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let db = &self.settlement;
        let id = rule.path.ends_with("/{id}").then(|| call.params.get("id"));
        if rule.method == Method::GET {
            return match id {
                None => reads::current(db, policy).await,
                Some(id) => reads::document(db, policy, id, policies::NOT_FOUND).await,
            };
        }
        let maker =
            documents::Maker::new(call.signed_in()?, call.trace.clone(), call.commits.clone());
        let body = match documents::body::read(call.body).await? {
            Ok(body) => body,
            Err(refused) => return Ok(refused),
        };
        let made = policies::change(db, policy, id, &body, &maker).await;
        made.or_else(documents::Stop::answer)
    }
}

/// Under whose name something is stored.
fn context(caller: &Caller, call: &Call) -> chase_sets_event_store::Context {
    chase_sets_event_store::Context {
        tenant_id: caller.tenant_id.clone(),
        performed_by_user_id: caller.user_id.clone(),
        for_account_id: caller.account_id.clone(),
        trace: call.trace.clone(),
    }
}

impl Routes {
    /// What a payout would cost a seller, and what is in its way.
    async fn quote(&self, call: Call) -> Result<Answer, Stop> {
        let caller = call.signed_in()?.clone();
        let (context, commits) = (context(&caller, &call), call.commits.clone());
        let body = call.body.read().await?;
        let body = coerce::parse(&body)
            .ok_or_else(|| Failed("a body is no request for a payout".into()))?;
        let seller = Seller {
            account: &caller.account_id,
            books: self.books(&context, &commits)?,
        };
        let asked = preview::Amount::read(&body)?;
        Ok(Answer::ok(seller.preview(&asked).await?))
    }

    /// Pays a seller out.
    async fn pay_out(&self, call: Call) -> Result<Answer, Stop> {
        let caller = call.signed_in()?.clone();
        let (context, commits) = (context(&caller, &call), call.commits.clone());
        let key = call.header("idempotency-key");
        let body = call.body.read().await?;
        let body = coerce::parse(&body)
            .ok_or_else(|| Failed("a body is no request for a payout".into()))?;
        let books = self.books(&context, &commits)?;
        let seller = Seller {
            account: &caller.account_id,
            books,
        };
        let told = match request::Asked::read(&body, key.as_deref()) {
            Ok(asked) => (Requester { seller, books }).request(&asked).await,
            Err(why) => Err(why),
        };
        match told {
            Err(Stop::Failed(why)) => Ok(request::unconfirmed(&why, key.as_deref())),
            told => told,
        }
    }

    /// Where Stripe's money is written down, in the name of `context`.
    fn books<'a>(
        &'a self,
        context: &'a chase_sets_event_store::Context,
        commits: &'a Commits,
    ) -> Result<Books<'a>, Failed> {
        Ok(Books {
            db: &self.settlement,
            stripe: stripe()?,
            context,
            commits,
        })
    }

    /// Has a seller's payout account made, shown or looked at again.
    async fn set_up(
        &self,
        rule: &Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Stop> {
        let caller = call.signed_in()?.clone();
        let (context, commits) = (context(&caller, &call), call.commits.clone());
        let applicant = Applicant {
            seller: Seller {
                account: &caller.account_id,
                books: self.books(&context, &commits)?,
            },
        };
        let is_a_refresh = rule.path == REFRESH;
        match rule.path {
            MANAGE => return applicant.manage(acting.as_ref()).await,
            NOTIFY => return applicant.notify().await,
            _ => {}
        }
        let body = asking::body(call.body).await?;
        let email = self.email(&caller.user_id).await;
        let asked = onboarding::Asked::read(&body, email, is_a_refresh)?;
        if is_a_refresh {
            applicant.refresh(&asked).await
        } else {
            applicant.begin(&asked).await
        }
    }

    /// `resolveCurrentActorPrimaryEmail`: nobody waits for an address that cannot be read.
    async fn email(&self, user: &str) -> Option<String> {
        let email = chase_sets_identity_api::primary_email(&self.identity, user).await;
        let email = email.unwrap_or_else(|_| {
            tracing::warn!("Where a seller is reached could not be read.");
            None
        })?;
        let email = js::trim(&email);
        (!email.is_empty()).then(|| email.to_owned())
    }

    /// What Stripe tells by itself. Nobody is signed in: the signature says who sent it.
    async fn hear(&self, call: Call) -> Result<Answer, Stop> {
        let signature = call.header("stripe-signature");
        let body = call.body.read().await?;
        let secrets = stripe()?
            .connect()
            .ok_or_else(|| Failed("nothing says how Stripe signs its reports".into()))?;
        let context = chase_sets_event_store::Context {
            tenant_id: "tnt_identity".into(),
            performed_by_user_id: "usr_identity_system".into(),
            for_account_id: "acc_identity_system".into(),
            trace: None,
        };
        let books = self.books(&context, &call.commits)?;
        Ok(books.hear(secrets, &body, signature.as_deref()).await)
    }

    /// What an operator does about a refund of added money that waits for a person. What they say is looked at before
    /// the ids are.
    async fn review(&self, rule: &Rule, call: Call) -> Result<Answer, Stop> {
        let context = context(call.signed_in()?, &call);
        let body = coerce::parse(&call.body.read().await?).unwrap_or_default();
        let reason = kept::stated(&body).ok_or_else(kept::invalid)?;
        let given = |name| call.params.get(name);
        let request = fundings::Request {
            reviewer: Reviewer {
                payments: &self.payments,
                settlement: &self.settlement,
                is_held: self.is_prepaid_on,
                context: &context,
                commits: &call.commits,
            },
            funding: given("fundingId"),
            reason: &reason,
        };
        match rule.path {
            ACKNOWLEDGE => {
                let index = fundings::index(given("index")).ok_or_else(kept::invalid)?;
                request.acknowledge(index).await
            }
            RECHECK => request.recheck(stripe()?, given("refundId")).await,
            SETTLE_OUTSIDE => {
                let named = Named::read(&body).ok_or_else(kept::invalid)?;
                let refund = given("refundId");
                request.settle_outside(stripe()?, refund, &named).await
            }
            _ => Err(unhandled().into()),
        }
    }

    /// What an operator does about payouts, about accounts that owe money, and about facts that wait to be
    /// applied to a wallet.
    async fn operate(&self, rule: &Rule, call: Call) -> Result<Answer, Stop> {
        let operator = Operator::of(&call, self.settlement.clone(), self.identity.clone())?;
        if matches!(rule.path, SET_ASIDE | PUT_BACK) {
            let reason = kept::reason(call.body).await?;
            let event = call.params.get("eventId");
            return if rule.path == SET_ASIDE {
                operator.set_aside(event, &reason).await
            } else {
                operator.put_back(event, &reason).await
            };
        }
        let body = coerce::parse(&call.body.read().await?).unwrap_or_else(|| json!({}));
        match rule.path {
            HOLD => {
                let decision = if rule.method == Method::DELETE {
                    Decision::Release
                } else {
                    Decision::Place
                };
                let account = call.params.get("accountId");
                operator.hold(account, decision, &body).await
            }
            RELEASE => {
                let (account, request) = (
                    call.params.get("accountId"),
                    call.params.get("supportRequestId"),
                );
                operator.release_support_hold(account, request, &body).await
            }
            RUN => {
                let limit = jobs::limit(&body)
                    .ok_or_else(|| Failed("a body is no request for a run".into()))?;
                operator.run(limit).await
            }
            COLLECTIONS => {
                let asked = collections::Asked::read(&body)
                    .ok_or_else(|| Failed("a body is no request to evaluate collections".into()))?;
                Ok(Answer::ok(operator.evaluate_collections(&asked).await?))
            }
            _ => Err(unhandled().into()),
        }
    }

    /// What an operator does to wallet adjustments. Nothing is stored for the ones that move money, and no id is
    /// looked at, before the operator has signed in lately.
    async fn adjust(
        &self,
        rule: &Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Stop> {
        let adjuster = Adjuster::of(&call, self.settlement.clone(), self.identity.clone())?;
        if matches!(rule.path, ADJUSTMENTS | APPROVE | REVERSE) {
            adjuster.step_up(acting.as_ref()).await?;
        }
        let key = call.header("idempotency-key");
        if matches!(rule.path, PREVIEW | ADJUSTMENTS) {
            let body = asking::body(call.body).await?;
            if rule.path == PREVIEW {
                let told = adjuster.preview(&asking::Money::read(&body)?).await?;
                return Ok(Answer::ok(told));
            }
            let asked = asking::Asked::read(&body, key.as_deref(), adjuster.user())?;
            let adjuster = adjuster.for_account(asked.money.account.to_owned());
            let made = adjuster.create(&asked).await?;
            return Ok(Answer::new(StatusCode::CREATED, made));
        }
        let id = page::id(call.params.get("adjustmentId"), "wad", "adjustmentId")?;
        let account = adjuster.account_of(id).await?;
        let adjuster = adjuster.for_account(account);
        let body = asking::body(call.body).await?;
        match rule.path {
            APPROVE => {
                asking::approval(&body)?;
                Ok(Answer::ok(adjuster.approve(id).await?))
            }
            REJECT => {
                let rejected = adjuster.reject(id, asking::rejection(&body)?).await?;
                Ok(Answer::ok(rejected))
            }
            REVERSE => {
                let asked = adjuster.reverse(id, asking::reversal(&body)?).await?;
                Ok(Answer::new(StatusCode::CREATED, asked))
            }
            _ => Err(unhandled().into()),
        }
    }
}

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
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
            if rule.method != Method::GET && !asks_stripe(rule) {
                changes_only_databases();
            }
            let policy = match rule.path {
                CLEARANCES | CLEARANCE => Some(Policy::Clearance),
                BOUNDS | BOUND => Some(Policy::Bounds),
                _ => None,
            };
            if let Some(policy) = policy {
                return self.policy(policy, rule, call).await;
            }
            let told = match (&rule.method, rule.path) {
                (&Method::GET, _) => self.handle(rule, call).await,
                (_, QUOTE) => self.quote(call).await,
                (_, PAYOUTS) => self.pay_out(call).await,
                (_, WEBHOOK) => self.hear(call).await,
                (_, BEGIN | MANAGE | NOTIFY | REFRESH) => self.set_up(rule, call, acting).await,
                (_, ACKNOWLEDGE | RECHECK | SETTLE_OUTSIDE) => self.review(rule, call).await,
                (_, PREVIEW | ADJUSTMENTS | APPROVE | REJECT | REVERSE) => {
                    self.adjust(rule, call, acting).await
                }
                _ => self.operate(rule, call).await,
            };
            match told {
                Ok(answer) => Ok(answer),
                Err(Stop::Refused(refused)) => Ok(refused),
                Err(Stop::Failed(failed)) => Err(failed),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Body, Caller, Commits, Limits, Query};
    use http::HeaderMap;
    use std::{collections::HashMap, time::Duration};

    /// What a route answers over a database that never does.
    async fn answered(
        rule: &'static Rule,
        path: &str,
        query: &str,
        permissions: &[&'static str],
    ) -> Result<Answer, Failed> {
        let body = r#"{"holdVersion":1,"processor_refund_references":["re_1"],"maximumAmount":"5","reason":"No.","targetAccountId":"acc_1","direction":"credit","amount":"5","reasonCode":"goodwill-cash-credit"}"#;
        asked(rule, path, query, permissions, body).await
    }

    async fn asked(
        rule: &'static Rule,
        path: &str,
        query: &str,
        permissions: &[&'static str],
        body: &'static str,
    ) -> Result<Answer, Failed> {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let hosted = Hosted::new(
            HashMap::from([
                (NAME, pool.clone()),
                (IDENTITY, pool.clone()),
                (PAYMENTS, pool.clone()),
            ]),
            HashMap::new(),
            Arc::new(Limits::new(pool)),
        );
        let call = Call {
            caller: Some(Caller {
                tenant_id: "tnt_1".into(),
                user_id: "usr_1".into(),
                account_id: "acc_1".into(),
                permissions: permissions.to_vec(),
            }),
            params: rule.params(path),
            query: Query::parse(Some(query)),
            headers: HeaderMap::new(),
            body: Body::new(async move { Ok(body.into()) }),
            trace: None,
            commits: Commits::default(),
        };
        (CONTEXT.answers)(&hosted).answer(rule, call).await
    }

    fn rule(path: &str) -> &'static Rule {
        let mut rules = CONTEXT.mount.rules.iter();
        rules.find(|rule| rule.path == path).unwrap()
    }

    /// The path of a rule with ids its handler takes.
    fn filled(rule: &Rule) -> String {
        rule.path
            .replace("{accountId}", "acc_2")
            .replace("{supportRequestId}", "sup_1")
            .replace("{adjustmentId}", "wad_1")
            .replace("{reference}", "WAD-1")
            .replace("{jobId}", "job_1")
            .replace("{fundingId}", "wfp_1")
            .replace("{eventId}", "evt_1")
            .replace("{refundId}", "wfr_1")
            .replace("{index}", "0")
            .replace("{id}", "pay_1")
    }

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        for rule in CONTEXT.mount.rules {
            let told = answered(rule, &filled(rule), "", &[EVERY_ACCOUNT]).await;
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
            // The first tells what is always so. Whose accounts an operator decides about is asked before
            // anything else, and nobody can say here.
            let is_unread = |told: &Answer| told.status == StatusCode::SERVICE_UNAVAILABLE;
            let decides = rule.path == HOLD && rule.method != Method::GET;
            assert_eq!(told.as_ref().is_ok_and(is_unread), decides, "{}", rule.path);
            let is_told = decides || rule.path == PROVIDER;
            assert_eq!(told.is_ok(), is_told, "{}", rule.path);
        }
    }

    #[test]
    fn what_asks_stripe_is_a_route_here() {
        for (method, path) in ASKING_STRIPE {
            let mut rules = CONTEXT.mount.rules.iter();
            assert!(rules.any(|rule| rule.method == method && rule.path == *path));
        }
    }

    #[tokio::test]
    async fn a_policy_is_not_set_by_a_body_nobody_can_read() {
        let changes = CONTEXT.mount.rules.iter();
        for rule in changes.filter(|rule| rule.access == Access::Permission("payouts.manage")) {
            let path = filled(rule);
            assert!(asked(rule, &path, "", &[], "{").await.is_err());
            let refused = asked(rule, &path, "", &[], "null").await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{}", rule.path);
            // The proof has its own way to be changed, and nothing is asked of the database for it.
            let proof = rule.path.replace("{id}", policies::PROOF);
            let told = asked(rule, &proof, "", &[], r#"{"maximumAmount":"5"}"#).await;
            if rule.method == Method::PUT {
                let told = told.unwrap();
                assert_eq!(told.body["error"]["message"], policies::OF_PROOF);
            }
        }
    }

    /// The host lets every caller through to these, so the refusal is the handler's.
    #[tokio::test]
    async fn a_route_that_two_permissions_open_refuses_who_has_neither() {
        let mut opened = Vec::new();
        for rule in CONTEXT.mount.rules {
            if rule.access != Access::SignedIn {
                continue;
            }
            let own = own_permission(rule.path).unwrap();
            let others = ["payouts.view", "payouts.manage", "wallet-adjustments.view"];
            let told = answered(rule, &filled(rule), "limit=ten", &others).await;
            let refused = told.unwrap();
            assert_eq!(refused.status, StatusCode::FORBIDDEN, "{}", rule.path);
            assert_eq!(refused.body["error"]["code"], "authorization_forbidden");
            let words = refused.body["error"]["message"].as_str();
            assert_eq!(words, rule.refusals.forbidden, "{}", rule.path);
            for permission in [own, EVERY_ACCOUNT] {
                let told = answered(rule, &filled(rule), "", &[permission]).await;
                let is_always_so = rule.path == PROVIDER;
                assert_eq!(
                    told.is_ok(),
                    is_always_so,
                    "{} with {permission}",
                    rule.path
                );
            }
            opened.push((rule.path, own));
        }
        assert_eq!(
            opened,
            [
                (UNFINISHED, "payouts.reconcile"),
                (RUNS, "payouts.reconcile"),
                (JOB, "payouts.reconcile"),
                (JOB_EVENTS, "payouts.reconcile"),
                (FORECAST, "payouts.reconcile"),
                (MONEY, "payouts.reconcile"),
                (PROVIDER, "payouts.reconcile"),
                (HOLD, "payout-review-holds.manage"),
                (SUPPORT_HOLDS, "payout-review-holds.manage"),
            ]
        );
    }

    #[tokio::test]
    async fn what_cannot_be_asked_for_is_refused_without_the_database() {
        let unnamed = |path: &str| path.replace("{accountId}", "x");
        for (path, given, query, code) in [
            (ENTRIES, ENTRIES.to_owned(), "limit=ten", "invalid_query"),
            (PAYOUTS, PAYOUTS.to_owned(), "offset=0.5", "invalid_query"),
            (
                UNFINISHED,
                UNFINISHED.to_owned(),
                "limit=ten",
                "invalid_query",
            ),
            (RUNS, RUNS.to_owned(), "limit=ten", "invalid_query"),
            (KEYS, KEYS.to_owned(), "limit=ten", "invalid_query"),
            (
                ADJUSTMENTS,
                ADJUSTMENTS.to_owned(),
                "limit=0",
                "validation_failed",
            ),
            (REPORT, REPORT.to_owned(), "offset=-1", "validation_failed"),
            (
                ADJUSTMENT,
                ADJUSTMENT.replace("{adjustmentId}", "acc_1"),
                "",
                "validation_failed",
            ),
            (SUMMARY, unnamed(SUMMARY), "", "validation_failed"),
            (OF_ACCOUNT, unnamed(OF_ACCOUNT), "", "validation_failed"),
            (LEDGER, unnamed(LEDGER), "", "validation_failed"),
            (LEDGER, filled(rule(LEDGER)), "limit=0", "validation_failed"),
        ] {
            let told = answered(rule(path), &given, query, &[EVERY_ACCOUNT]).await;
            let refused = told.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{given}?{query}");
            assert_eq!(refused.body["error"]["code"], code, "{given}?{query}");
        }
    }
}
