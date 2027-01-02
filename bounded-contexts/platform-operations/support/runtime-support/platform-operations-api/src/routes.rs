//! The routes themselves: who may call each, and the read or the change behind it. `api.ts` and the
//! route files it mounts.

use crate::{
    NAME, alerts,
    attachments::{self, Files},
    attention, comparisons,
    doc_reviews::{self, Cited},
    evidence, feedback,
    moderation::{self, Target},
    operators, orders,
    participants::{self, Act, Attempt},
    parties::{self, Party},
    policies::{self, Policy},
    queue, remedies, remedy_policy, reported, returned,
    saying::{self, Maker, Step},
    whole,
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Call, Context, Failed, Granted, Hosted, Mount,
    Projection, Refusals, Rule, Setting, Subscription, Waits, coerce,
};
use chase_sets_event_store::{Pool, room::changes_only_databases};
use chase_sets_policy_documents::{self as documents, reads};
use chase_sets_settlement_payout_review_hold::Decider;
use chase_sets_support_evidence_pictures::{Able, BUCKET_SETTINGS, PICTURE_SETTINGS};
use http::Method;
use serde_json::{Value, json};
use std::sync::Arc;

const REPORTED: &str = "/api/experience/reported-content";
const REPORTED_METRICS: &str = "/api/experience/reported-content/metrics";
const REPORTED_ONE: &str = "/api/experience/reported-content/{targetType}/{targetId}";
const ACT: &str = "/api/experience/reported-content/{targetType}/{targetId}/actions";
const TAKE: &str = "/api/experience/reported-content/{targetType}/{targetId}/acknowledge";
const ALERTS: &str = "/api/experience/risk-alerts";
const ALERT_METRICS: &str = "/api/experience/risk-alerts/metrics";
const ALERT: &str = "/api/experience/risk-alerts/{alertId}";
const ALERT_ACT: &str = "/api/experience/risk-alerts/{alertId}/actions";
const FEEDBACK: &str = "/api/experience/platform-feedback";
const FEEDBACK_METRICS: &str = "/api/experience/platform-feedback/metrics";
const FEEDBACK_PROMPT: &str = "/api/experience/platform-feedback/prompt";
const FEEDBACK_EXPORT: &str = "/api/experience/platform-feedback/export";
const FEEDBACK_ONE: &str = "/api/experience/platform-feedback/{id}";
const DISMISS: &str = "/api/experience/platform-feedback/dismiss";
const REVIEW_ALL: &str = "/api/experience/platform-feedback/bulk/review";
const ARCHIVE_ALL: &str = "/api/experience/platform-feedback/bulk/archive";
const NOTE: &str = "/api/experience/platform-feedback/{id}/notes";
const REVIEW: &str = "/api/experience/platform-feedback/{id}/review";
const ARCHIVE: &str = "/api/experience/platform-feedback/{id}/archive";
const TERMS: &str = "/api/platform/commercial-terms-attention";
const DOC_REVIEWS: &str = "/api/platform/public-doc-reviews";
const DOC_REVIEWED: &str =
    "/api/platform/public-doc-reviews/{locale}/{articleSlug}/{policyKey}/confirm";
const RECONCILIATION: &str = "/api/platform/insights/ops/reconciliation-runs";
const LIMITS: &str = "/api/platform/rate-limit-policy";
const LIMIT: &str = "/api/platform/rate-limit-policy/{id}";
const DEADLINES: &str = "/api/platform/support-deadline-policy";
const DEADLINE: &str = "/api/platform/support-deadline-policy/{id}";
const QUEUE: &str = "/api/marketplace/support-requests/ops";
const FLOWS: &str = "/api/marketplace/support-requests/flows";
pub(crate) const PURCHASES: &str = "/api/marketplace/support-requests/purchases";
pub(crate) const SALES: &str = "/api/marketplace/support-requests/sales";
pub(crate) const CASE: &str = "/api/marketplace/support-requests/{id}";
const ORDER: &str = "/api/marketplace/support-requests/orders/{orderId}";
const OPS_CASE: &str = "/api/marketplace/support-requests/ops/{id}";
const DECISION: &str = "/api/marketplace/support-requests/{id}/return-decision";
const OPS_DECISION: &str = "/api/marketplace/support-requests/ops/{id}/return-decision";
const ATTEMPT: &str = "/api/marketplace/support-requests/{id}/participant-attempts/{attemptId}";
const OPEN_CASE: &str = "/api/marketplace/support-requests";
const OPENING: &str = "/api/marketplace/support-requests/participant-attempts/{attemptId}";
const INTAKE: &str =
    "/api/marketplace/support-requests/participant-attempts/{attemptId}/attachments";
const PHOTOS: &str = "/api/marketplace/support-requests/{id}/attachments";
const PHOTO: &str = "/api/marketplace/support-requests/{id}/attachments/{attachmentId}";
const PROOF: &str = "/api/marketplace/support-requests/{id}/evidence";
const RESPOND: &str = "/api/marketplace/support-requests/{id}/responses";
const ACCEPT: &str = "/api/marketplace/support-requests/{id}/offers/{offerId}/accept";
const RESOLVE: &str = "/api/marketplace/support-requests/{id}/resolve";
const DECLINE: &str = "/api/marketplace/support-requests/{id}/offers/{offerId}/decline";
const ESCALATE: &str = "/api/marketplace/support-requests/{id}/escalate";
const CANCEL: &str = "/api/marketplace/support-requests/{id}/cancel";
const CLOSE: &str = "/api/marketplace/support-requests/{id}/close";
const DISPUTE: &str = "/api/marketplace/support-requests/{id}/return-condition-dispute";
const LATE_ONES: &str = "/api/marketplace/support-requests/ops/escalate-overdue";
const OPS_PROOF: &str = "/api/marketplace/support-requests/ops/{id}/evidence";
const OPS_RESPOND: &str = "/api/marketplace/support-requests/ops/{id}/responses";
const OPS_RESOLVE: &str = "/api/marketplace/support-requests/ops/{id}/resolve";
const OPS_ESCALATE: &str = "/api/marketplace/support-requests/ops/{id}/escalate";
const OPS_CANCEL: &str = "/api/marketplace/support-requests/ops/{id}/cancel";
const OPS_CLOSE: &str = "/api/marketplace/support-requests/ops/{id}/close";
const OPS_DELIVER: &str = "/api/marketplace/support-requests/ops/{id}/return-delivery";
const RETURN: &str = "/api/marketplace/support-requests/ops/{id}/return-refund/release";
const PREVIEW: &str = "/api/marketplace/support-requests/ops/{id}/remedy-proposals/preview";
const PROPOSE: &str = "/api/marketplace/support-requests/ops/{id}/remedy-proposals";
const APPROVE: &str = "/api/marketplace/support-requests/ops/{id}/remedy-proposals/approve";
const CORRECT: &str = "/api/marketplace/support-requests/ops/{id}/remedy-corrections";
const EFFECTS: &str = "/api/marketplace/support-requests/ops/{id}/remedies/{remedyId}/effects";
const RETRY: &str =
    "/api/marketplace/support-requests/ops/{id}/remedies/{remedyId}/effects/{effect}/retry";
const WAIVE: &str =
    "/api/marketplace/support-requests/ops/{id}/remedies/{remedyId}/effects/{effect}/override";

/// Knows which accounts an operator belongs to.
const IDENTITY: &str = "identity";
/// Holds an account's payouts for a risk alert.
const SETTLEMENT: &str = "settlement";

const fn read(path: &'static str, access: Access, refusals: Refusals, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access,
        refusals,
        waits,
    }
}

/// Signed out, all of these say what the feedback says.
const fn experience(forbidden: &'static str) -> Refusals {
    Refusals {
        signed_out: Some("Sign in to share platform feedback."),
        forbidden: Some(forbidden),
    }
}

const EXPERIENCE: Refusals = experience("You do not have access to platform feedback.");
const OF_REPORTS: Refusals = experience("You don't have access to reported content.");
const OF_ALERTS: Refusals = experience("You don't have access to risk alerts.");
const OF_DASHBOARD: Refusals = experience("You don't have access to the ops dashboard.");

const REPORTS_VIEW: Access = Access::Permission("reported-content.view");

/// What names nothing it waits for waits for everything the context projects.
const fn of_reports(path: &'static str, refusals: Refusals, waits: Waits) -> Rule {
    read(path, REPORTS_VIEW, refusals, waits)
}

const FOR_REPORTS: Waits = Waits::On(&["reported-content-queue-projection"]);
const FOR_ALERTS: Waits = Waits::On(&["risk-alert-queue-projection"]);

const fn of_feedback(path: &'static str, access: Access) -> Rule {
    let waits = Waits::On(&["experience-platform-feedback-projection"]);
    read(path, access, EXPERIENCE, waits)
}

/// A change looks at what is there, and waits for nothing.
const fn write(method: Method, path: &'static str, access: Access, refusals: Refusals) -> Rule {
    Rule {
        method,
        path,
        access,
        refusals,
        waits: Waits::None,
    }
}

const fn post(path: &'static str, access: Access, refusals: Refusals) -> Rule {
    write(Method::POST, path, access, refusals)
}

const fn change(path: &'static str, access: Access) -> Rule {
    post(path, access, EXPERIENCE)
}

/// The TypeScript has no words for these either. About the help pages it sends no body at all.
const UNSAID: Refusals = Refusals {
    signed_out: None,
    forbidden: None,
};
const POLICIES_VIEW: Access = Access::Permission("platform-policy.view");
const POLICIES_MANAGE: Access = Access::Permission("platform-policy.manage");

const LIMITS_MANAGE: Access = Access::Permission("security.platform.manage");
const OF_LIMITS: Refusals = Refusals {
    signed_out: Some("Authentication required."),
    forbidden: Some("Forbidden."),
};
const DEADLINES_VIEW: Access = Access::Permission("support.platform.view");
const DEADLINES_MANAGE: Access = Access::Permission("support.platform.manage");
const OF_DEADLINES: Refusals = Refusals {
    signed_out: Some("Sign in to manage the support deadline policy."),
    forbidden: Some("You do not have permission to manage the support deadline policy."),
};

const fn put(path: &'static str, access: Access, refusals: Refusals) -> Rule {
    write(Method::PUT, path, access, refusals)
}

const OF_CASES: Refusals = Refusals {
    signed_out: Some("Sign in to manage support requests."),
    forbidden: Some("You do not have permission to manage support requests."),
};

const fn of_cases(path: &'static str, permission: &'static str) -> Rule {
    let waits = Waits::On(&["support-request-projection"]);
    read(path, Access::Permission(permission), OF_CASES, waits)
}

/// The same for a read the context names no projection for.
const fn of_one_case(path: &'static str, permission: &'static str) -> Rule {
    let access = Access::Permission(permission);
    read(path, access, OF_CASES, Waits::All)
}

/// What a buyer or a seller does about a case.
const fn by_party(path: &'static str) -> Rule {
    post(path, Access::Permission("support.manage"), OF_CASES)
}

/// What support does about one.
const fn by_support(path: &'static str) -> Rule {
    post(path, DEADLINES_MANAGE, OF_CASES)
}

/// The same where who may is asked by the handler: a record is kept of whoever may not look at the pictures of
/// a case or add some, and the TypeScript API keeps that of evidence which names any.
const fn by_anyone(path: &'static str) -> Rule {
    post(path, Access::Optional, OF_CASES)
}

/// What becomes of a remedy, for each step of which there is a permission.
const fn of_remedy(path: &'static str, permission: &'static str) -> Rule {
    post(path, Access::Permission(permission), OF_CASES)
}

const APPROVERS: Access = Access::AnyOf(&[remedy_policy::APPROVE, remedy_policy::APPROVE_ELEVATED]);

const FEEDBACK_VIEW: Access = Access::Permission("platform-feedback.view");
const FEEDBACK_EXPORTS: Access = Access::Permission("platform-feedback.export");
const FEEDBACK_MANAGE: Access = Access::Permission("platform-feedback.manage");

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            of_reports(REPORTED, OF_REPORTS, Waits::All),
            of_reports(REPORTED_METRICS, OF_REPORTS, Waits::All),
            of_reports(REPORTED_ONE, OF_REPORTS, FOR_REPORTS),
            post(ACT, REPORTS_VIEW, OF_REPORTS),
            post(TAKE, REPORTS_VIEW, OF_REPORTS),
            of_reports(ALERTS, OF_ALERTS, Waits::All),
            of_reports(ALERT_METRICS, OF_ALERTS, FOR_ALERTS),
            of_reports(ALERT, OF_ALERTS, FOR_ALERTS),
            post(ALERT_ACT, REPORTS_VIEW, OF_ALERTS),
            of_feedback(FEEDBACK, FEEDBACK_VIEW),
            of_feedback(FEEDBACK_METRICS, FEEDBACK_VIEW),
            of_feedback(FEEDBACK_PROMPT, Access::SignedIn),
            of_feedback(FEEDBACK_EXPORT, FEEDBACK_EXPORTS),
            of_feedback(FEEDBACK_ONE, FEEDBACK_VIEW),
            change(FEEDBACK, Access::SignedIn),
            change(DISMISS, Access::SignedIn),
            change(REVIEW_ALL, FEEDBACK_MANAGE),
            change(ARCHIVE_ALL, FEEDBACK_MANAGE),
            change(NOTE, FEEDBACK_MANAGE),
            change(REVIEW, FEEDBACK_MANAGE),
            change(ARCHIVE, FEEDBACK_MANAGE),
            read(TERMS, POLICIES_VIEW, UNSAID, Waits::All),
            read(DOC_REVIEWS, POLICIES_VIEW, UNSAID, Waits::All),
            post(DOC_REVIEWED, POLICIES_MANAGE, UNSAID),
            read(
                RECONCILIATION,
                Access::Permission("insights-dashboards.view"),
                OF_DASHBOARD,
                Waits::All,
            ),
            read(LIMITS, LIMITS_MANAGE, OF_LIMITS, Waits::All),
            read(LIMIT, LIMITS_MANAGE, OF_LIMITS, Waits::All),
            post(LIMITS, LIMITS_MANAGE, OF_LIMITS),
            put(LIMIT, LIMITS_MANAGE, OF_LIMITS),
            read(DEADLINES, DEADLINES_VIEW, OF_DEADLINES, Waits::All),
            read(DEADLINE, DEADLINES_VIEW, OF_DEADLINES, Waits::All),
            post(DEADLINES, DEADLINES_MANAGE, OF_DEADLINES),
            put(DEADLINE, DEADLINES_MANAGE, OF_DEADLINES),
            of_cases(QUEUE, "support.platform.view"),
            of_cases(FLOWS, "support.view"),
            of_cases(PURCHASES, "support.view"),
            of_cases(SALES, "support.view"),
            of_cases(CASE, "support.view"),
            // Of two that fit a path alike the first counts, as in the TypeScript.
            of_one_case(OPENING, "support.view"),
            of_one_case(ATTEMPT, "support.view"),
            of_one_case(ORDER, "support.view"),
            of_one_case(OPS_CASE, "support.platform.view"),
            of_one_case(OPS_DECISION, "support.platform.view"),
            of_one_case(DECISION, "support.view"),
            read(PHOTO, Access::Optional, OF_CASES, Waits::All),
            by_party(OPEN_CASE),
            by_party(INTAKE),
            by_anyone(PHOTOS),
            by_anyone(PROOF),
            by_party(RESPOND),
            by_party(ACCEPT),
            by_party(RESOLVE),
            by_party(DECLINE),
            by_party(ESCALATE),
            by_party(CANCEL),
            by_party(CLOSE),
            by_party(DISPUTE),
            by_support(LATE_ONES),
            by_anyone(OPS_PROOF),
            by_support(OPS_RESPOND),
            by_support(OPS_RESOLVE),
            by_support(OPS_ESCALATE),
            by_support(OPS_CANCEL),
            by_support(OPS_CLOSE),
            by_support(OPS_DELIVER),
            by_support(RETURN),
            of_remedy(PREVIEW, remedy_policy::PROPOSE),
            of_remedy(PROPOSE, remedy_policy::PROPOSE),
            post(APPROVE, APPROVERS, OF_CASES),
            of_remedy(RETRY, remedy_policy::RETRY),
            of_remedy(CORRECT, remedy_policy::CORRECT),
            of_remedy(EFFECTS, remedy_policy::OVERRIDE_RETURN),
            of_remedy(WAIVE, remedy_policy::WAIVE),
        ],
        relayed: &[],

        projections: PROJECTIONS,
    },
    reads: &[IDENTITY, SETTLEMENT],
    settings: &SETTINGS,
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

/// Where the pictures of a case are, and what draws them. Without them the TypeScript API answers.
const SETTINGS: [Setting; 9] = {
    let [kind, bucket, region, endpoint, key, secret, style] = BUCKET_SETTINGS;
    let [maker, library] = PICTURE_SETTINGS;
    [
        optional(kind),
        optional(bucket),
        optional(region),
        optional(endpoint),
        optional(key),
        optional(secret),
        optional(style),
        optional(maker),
        optional(library),
    ]
};

const fn optional(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}

const fn projection(name: &'static str, subscriptions: &'static [Subscription]) -> Projection {
    Projection {
        context: NAME,
        name,
        subscriptions,
    }
}

const fn from(source: &'static str, checkpoint: &'static str) -> Subscription {
    Subscription { source, checkpoint }
}

/// The routes of photos that a host with these settings leaves to the TypeScript API: all without a bucket, and
/// those that take some without the program that draws them.
pub fn photos_left(
    setting: impl Fn(&str) -> Option<String>,
) -> impl Iterator<Item = (Method, &'static str)> {
    let able = Able::of(setting);
    let routes = [
        (able.shows, Method::GET, PHOTO),
        (able.draws, Method::POST, PHOTOS),
        (able.draws, Method::POST, INTAKE),
    ];
    let left = routes.into_iter().filter(|(is_able, ..)| !is_able);
    left.map(|(_, method, path)| (method, path))
}

/// In the order the TypeScript API runs them, which is how it names those that are behind.
pub const PROJECTIONS: &[Projection] = &[
    projection(
        "experience-platform-feedback-projection",
        &[from(
            NAME,
            "experience-platform-feedback-projection:platform-operations:v1",
        )],
    ),
    projection(
        "support-request-projection",
        &[from(
            NAME,
            "support-request-projection:platform-operations:v1",
        )],
    ),
    projection(
        "support-evidence-cleanup-locator-projection",
        &[from(
            NAME,
            "support-evidence-cleanup-locator-projection:platform-operations:v1",
        )],
    ),
    projection(
        "support-request-transactional-email-projection",
        &[from(
            NAME,
            "support-request-transactional-email-projection:platform-operations:v1",
        )],
    ),
    projection(
        "platform-policy-document-projection",
        &[from(
            NAME,
            "platform-policy-document-projection:platform-operations:v1",
        )],
    ),
    projection(
        "commercial-terms-effective-date-attention-projection",
        &[from(
            "commercial-terms",
            "commercial-terms-effective-date-attention-projection:commercial-terms:v1",
        )],
    ),
    projection(
        "public-doc-review-queue-projection",
        &[
            from(
                "commercial-terms",
                "public-doc-review-queue-projection:commercial-terms:v1",
            ),
            from(
                NAME,
                "public-doc-review-queue-projection:platform-operations:v1",
            ),
        ],
    ),
    projection(
        "reported-content-queue-projection",
        &[
            from("identity", "reported-content-queue-projection:identity:v1"),
            from(
                "marketplace",
                "reported-content-queue-projection:marketplace:v1",
            ),
            from(
                NAME,
                "reported-content-queue-projection:platform-operations:v1",
            ),
        ],
    ),
    projection(
        "risk-alert-queue-projection",
        &[
            from("identity", "risk-alert-queue-projection:identity:v1"),
            from("marketplace", "risk-alert-queue-projection:marketplace:v2"),
            from("payments", "risk-alert-queue-projection:payments:v1"),
            from(NAME, "risk-alert-queue-projection:platform-operations:v1"),
        ],
    ),
    projection(
        "support-order-source-projection",
        &[from(
            "ordering",
            "support-order-source-projection:ordering:v1",
        )],
    ),
    projection(
        "support-affected-line-amount-projection",
        &[
            from(
                "ordering",
                "support-affected-line-amount-projection:ordering:v1",
            ),
            from(
                "payments",
                "support-affected-line-amount-projection:payments:v1",
            ),
        ],
    ),
    projection(
        "support-order-refund-source-projection",
        &[
            from(
                "ordering",
                "support-order-refund-source-projection:ordering:v1",
            ),
            from(
                "payments",
                "support-order-refund-source-projection:payments:v1",
            ),
        ],
    ),
    projection(
        "support-inventory-hold-collision",
        &[from(
            "inventory",
            "support-inventory-hold-collision:inventory:v1",
        )],
    ),
    projection(
        "support-payment-dispute-source-projection",
        &[from(
            "payments",
            "support-payment-dispute-source-projection:payments:v1",
        )],
    ),
    projection(
        "support-shipment-source-projection",
        &[from(
            "fulfillment",
            "support-shipment-source-projection:fulfillment:v2",
        )],
    ),
    projection(
        "support-return-label-source-projection",
        &[from(
            "fulfillment",
            "support-return-label-source-projection:fulfillment:v1",
        )],
    ),
    projection(
        "seller-compliance-sales-projection",
        &[
            from("ordering", "seller-compliance-sales-projection:ordering:v1"),
            from("payments", "seller-compliance-sales-projection:payments:v1"),
        ],
    ),
    projection(
        "account-appeal-interest-projection",
        &[
            from("identity", "account-appeal-interest-projection:identity:v1"),
            from(
                "marketplace",
                "account-appeal-interest-projection:marketplace:v1",
            ),
        ],
    ),
    projection(
        "account-appeal-projection",
        &[from(
            NAME,
            "account-appeal-projection:platform-operations:v1",
        )],
    ),
];

struct Routes {
    db: Pool,
    identity: Pool,
    settlement: Pool,
    files: Files,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            identity: hosted.database(IDENTITY),
            settlement: hosted.database(SETTLEMENT),
            files: Files::new(hosted),
        }
    }
}

impl Answers for Routes {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move { self.handle(rule, call).await })
    }

    /// Who looked at a picture is recorded.
    fn stores(&self, rule: &Rule) -> bool {
        rule.path == PHOTO
    }

    fn is_slow(&self, rule: &Rule) -> bool {
        [PHOTOS, INTAKE].contains(&rule.path)
    }

    fn asks_grants(&self, rule: &Rule) -> bool {
        match rule.path {
            PHOTO => self.files.shows(),
            PHOTOS => self.files.draws(),
            _ => false,
        }
    }

    fn answer_granted(
        self: Arc<Self>,
        rule: &'static Rule,
        call: Call,
        acting: Option<Acting>,
        granted: Vec<Granted>,
    ) -> Answering {
        Box::pin(async move {
            let of = acting.map_or_else(String::new, |acting| acting.membership_id);
            let Self { db, files, .. } = &*self;
            let done = match rule.path {
                PHOTO => attachments::show(db, files, call, &of, &granted).await,
                PHOTOS => attachments::upload(db, files, call, &of, &granted).await,
                _ => return self.handle(rule, call).await,
            };
            Ok(attachments::answered(done))
        })
    }
}

impl Routes {
    async fn handle(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        match rule.path {
            _ if rule.method == Method::GET => {}
            LIMITS | LIMIT => return self.set(Policy::Limits, rule, call).await,
            DEADLINES | DEADLINE => return self.set(Policy::Deadlines, rule, call).await,
            OPEN_CASE => return self.open(call).await,
            INTAKE => return Ok(participants::intake::answer(&self.db, &self.files, call).await),
            PROOF | OPS_PROOF => return self.prove(rule, call).await,
            _ => return self.change(rule, call).await,
        }
        if [OPENING, ATTEMPT].contains(&rule.path) {
            return self.find(rule, call).await;
        }
        let (db, query) = (&self.db, &call.query);
        let named = |name| call.params.get(name);
        let of_policy = |policy: Policy| reads::document(db, policy, named("id"), policy.missing());
        match rule.path {
            REPORTED => reported::list(db, query).await,
            REPORTED_METRICS => reported::metrics(db).await,
            REPORTED_ONE => reported::detail(db, named("targetType"), named("targetId")).await,
            ALERTS => alerts::list(db, query).await,
            ALERT_METRICS => alerts::metrics(db).await,
            ALERT => alerts::detail(db, named("alertId")).await,
            FEEDBACK => feedback::list(db, query).await,
            FEEDBACK_METRICS => feedback::metrics(db).await,
            FEEDBACK_PROMPT => feedback::prompt(db, &call.signed_in()?.account_id, query).await,
            FEEDBACK_EXPORT => feedback::export(db, query).await,
            FEEDBACK_ONE => feedback::detail(db, named("id")).await,
            TERMS => attention::read(db).await,
            DOC_REVIEWS => doc_reviews::pending(db).await,
            RECONCILIATION => comparisons::runs(db, query).await,
            LIMITS => reads::current(db, Policy::Limits).await,
            LIMIT => of_policy(Policy::Limits).await,
            DEADLINES => reads::current(db, Policy::Deadlines).await,
            DEADLINE => of_policy(Policy::Deadlines).await,
            QUEUE => queue::list(db, query).await,
            FLOWS => parties::kinds(db).await,
            PURCHASES => {
                parties::requests(db, query, Party::Buyer, &call.signed_in()?.account_id).await
            }
            SALES => {
                parties::requests(db, query, Party::Seller, &call.signed_in()?.account_id).await
            }
            CASE => parties::detail(db, named("id"), &call.signed_in()?.account_id).await,
            ORDER => orders::order(db, named("orderId"), &call.signed_in()?.account_id).await,
            OPS_CASE => whole::detail(db, named("id"), call.signed_in()?).await,
            OPS_DECISION => returned::decision(db, named("id"), None).await,
            DECISION => {
                let party = Some(&*call.signed_in()?.account_id);
                returned::decision(db, named("id"), party).await
            }
            _ => Err(unhandled()),
        }
    }
}

impl Routes {
    /// Makes a policy document, or changes the one the path names.
    async fn set(&self, policy: Policy, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let caller = call.signed_in()?.clone();
        let body = match documents::body::read(call.body).await? {
            Ok(body) => body,
            Err(refused) => return Ok(refused),
        };
        let maker = documents::Maker::new(&caller, call.trace, call.commits);
        let id = (rule.method == Method::PUT).then(|| call.params.get("id"));
        let made = policies::change(&self.db, policy, id, &body, &maker).await;
        made.or_else(documents::Stop::answer)
    }

    async fn change(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let db = &self.db;
        let caller = call.signed_in()?.clone();
        let maker = Maker::new(&caller, call.trace.clone(), call.commits.clone());
        let id = call.params.get("id");
        let target = Target {
            kind: call.params.get("targetType"),
            id: call.params.get("targetId"),
        };
        let act = match rule.path {
            RESPOND => Some(Act::Respond),
            ACCEPT => Some(Act::Accept),
            DECLINE => Some(Act::Decline),
            ESCALATE => Some(Act::Escalate),
            CANCEL => Some(Act::Cancel),
            CLOSE => Some(Act::Close),
            DISPUTE => Some(Act::Dispute),
            _ => None,
        };
        if let Some(act) = act {
            return self.act(act, &maker, call).await;
        }
        match rule.path {
            OPS_CLOSE => {
                return operators::step(db, operators::Step::Close, id, &json!({}), &maker).await;
            }
            RETURN => return remedies::release_return(db, id, &maker).await,
            TAKE => return moderation::acknowledge(db, target, &maker).await,
            DOC_REVIEWED => {
                let cited = Cited {
                    locale: call.params.get("locale"),
                    article: call.params.get("articleSlug"),
                    policy: call.params.get("policyKey"),
                };
                return doc_reviews::confirm(db, cited, &maker).await;
            }
            REVIEW => return saying::step(db, Step::Review, id, &maker).await,
            ARCHIVE => return saying::step(db, Step::Archive, id, &maker).await,
            _ => {}
        }
        let (key, shown) = (call.header("idempotency-key"), call.header("if-match"));
        let body = match call.body.read().await {
            Ok(body) => body,
            Err(refused) => return Ok(refused),
        };
        let step = match rule.path {
            PREVIEW => Some(remedies::Step::Preview),
            PROPOSE => Some(remedies::Step::Propose),
            APPROVE => Some(remedies::Step::Approve),
            RETRY => Some(remedies::Step::Retry),
            CORRECT => Some(remedies::Step::Correct),
            EFFECTS => Some(remedies::Step::Release),
            WAIVE => Some(remedies::Step::Waive),
            _ => None,
        };
        if let Some(step) = step {
            let body = coerce::parse(&body);
            let body = body.ok_or_else(|| Failed("a body is no JSON".into()))?;
            let path = remedies::Path {
                request: id,
                remedy: call.params.get("remedyId"),
                effect: call.params.get("effect"),
            };
            return remedies::step(db, step, path, &body, &caller, &maker).await;
        }
        let step = match rule.path {
            OPS_ESCALATE => Some(operators::Step::Escalate),
            OPS_CANCEL => Some(operators::Step::Cancel),
            OPS_DELIVER => Some(operators::Step::Deliver),
            _ => None,
        };
        if let Some(step) = step {
            // A return may have come without a word of when.
            let is_optional = step == operators::Step::Deliver && !holds_half(&body);
            let body = coerce::parse(&body).or_else(|| is_optional.then(|| json!({})));
            let body = body.ok_or_else(|| Failed("a body is no JSON".into()))?;
            return operators::step(db, step, id, &body, &maker).await;
        }
        if [OPS_RESPOND, OPS_RESOLVE, RESOLVE].contains(&rule.path) {
            let body = coerce::parse(&body);
            let body = body.ok_or_else(|| Failed("a body is no JSON".into()))?;
            return match rule.path {
                OPS_RESPOND => operators::respond(db, id, &body, &maker).await,
                path => operators::resolve(db, id, &body, path == RESOLVE, &maker).await,
            };
        }
        if rule.path == LATE_ONES {
            let body = coerce::parse(&body).unwrap_or_else(|| json!({}));
            return operators::escalate_overdue(db, &body, &maker).await;
        }
        // What staff send may be no JSON, and then says nothing, as in the TypeScript.
        if rule.path == ACT {
            let body = coerce::parse(&body);
            return moderation::act(db, target, body.as_ref(), key, shown.as_deref(), &maker).await;
        }
        if rule.path == ALERT_ACT {
            let said = alerts::Said {
                alert: call.params.get("alertId"),
                body: coerce::parse(&body),
                id: key,
                shown,
                may_hold: caller.may(alerts::HOLDS_MANAGE),
            };
            let decider = Decider {
                settlement: &self.settlement,
                identity: &self.identity,
                user: &caller.user_id,
                account: &caller.account_id,
                maker: &documents::Maker::new(&caller, call.trace, call.commits),
            };
            return alerts::act(db, said, decider, &maker).await;
        }
        let is_of_staff = !matches!(rule.path, FEEDBACK | DISMISS);
        let or_nothing = || (is_of_staff && !holds_half(&body)).then(|| json!({}));
        let body = coerce::parse(&body).or_else(or_nothing);
        let body = body.as_ref();
        match rule.path {
            FEEDBACK => saying::submit(db, body, &maker).await,
            DISMISS => saying::dismiss(db, body, &maker).await,
            REVIEW_ALL => saying::step_all(db, Step::Review, body, &maker).await,
            ARCHIVE_ALL => saying::step_all(db, Step::Archive, body, &maker).await,
            NOTE => saying::note(db, id, body, &maker).await,
            _ => Err(unhandled()),
        }
    }
}

impl Routes {
    /// What became of what a party did.
    async fn find(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let maker = Maker::new(call.signed_in()?, None, call.commits.clone());
        let id = (rule.path == ATTEMPT).then(|| call.params.get("id"));
        let attempt = call.params.get("attemptId");
        Ok(participants::find(&self.db, id, attempt, &call.query, &maker).await)
    }

    /// Evidence of a party or of support. What names files is left to the TypeScript API, whoever sends it.
    async fn prove(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let [key, hash] =
            ["idempotency-key", "x-support-request-hash"].map(|name| call.header(name));
        let read = call.body.read().await;
        let body = read.as_ref().ok().and_then(|body| coerce::parse(body));
        if body.as_ref().is_some_and(evidence::names_files) {
            changes_only_databases();
            return Ok(Answer::relayed());
        }
        let usual = match rule.path {
            PROOF => by_party(PROOF),
            _ => by_support(OPS_PROOF),
        };
        if let Some(refused) = usual.refuse(call.caller.as_ref()) {
            return Ok(refused);
        }
        let caller = call.caller.ok_or_else(unhandled)?;
        let maker = Maker::new(&caller, call.trace, call.commits);
        let id = call.params.get("id");
        let attempt = match (rule.path == PROOF)
            .then(|| Attempt::of(key, hash))
            .transpose()
        {
            Ok(attempt) => attempt,
            Err(refusal) => return Ok(refusal.answer()),
        };
        if let Err(refused) = read {
            return Ok(refused);
        }
        match (attempt, body) {
            (Some(attempt), Some(body)) => {
                let of = [id, ""];
                Ok(participants::act(&self.db, Act::Prove, of, &attempt, &body, &maker).await)
            }
            (None, Some(body)) if body.is_object() => {
                operators::prove(&self.db, id, &body, &maker).await
            }
            _ => saying::answered(Err(saying::Stop::Refused(saying::UNREADABLE))),
        }
    }

    /// Opens a case. One with photos is left to the TypeScript API.
    async fn open(&self, call: Call) -> Result<Answer, Failed> {
        let maker = Maker::new(call.signed_in()?, call.trace.clone(), call.commits.clone());
        let (attempt, body) = match asked(call).await? {
            Ok(asked) => asked,
            Err(refused) => return Ok(refused),
        };
        if participants::names_photos(&body) {
            changes_only_databases();
            return Ok(Answer::relayed());
        }
        Ok(participants::open(&self.db, &attempt, &body, &maker).await)
    }

    /// What a party does.
    async fn act(&self, act: Act, maker: &Maker, call: Call) -> Result<Answer, Failed> {
        let params = call.params.clone();
        let (attempt, body) = match asked(call).await? {
            Ok(asked) => asked,
            Err(refused) => return Ok(refused),
        };
        let of = ["id", "offerId"].map(|name| params.get(name));
        Ok(participants::act(&self.db, act, of, &attempt, &body, maker).await)
    }
}

/// The attempt of a party and what it asks. The attempt is looked at before the body is.
async fn asked(call: Call) -> Result<Result<(Attempt, Value), Answer>, Failed> {
    let [key, hash] = ["idempotency-key", "x-support-request-hash"].map(|name| call.header(name));
    let attempt = match Attempt::of(key, hash) {
        Ok(attempt) => attempt,
        Err(refusal) => return Ok(Err(refusal.answer())),
    };
    let body = match call.body.read().await {
        Ok(body) => body,
        Err(refused) => return Ok(Err(refused)),
    };
    Ok(match coerce::parse(&body) {
        Some(body) => Ok((attempt, body)),
        None => Err(saying::answered(Err(saying::Stop::Refused(
            saying::UNREADABLE,
        )))?),
    })
}

/// Whether a body that could not be read may name half of a surrogate pair. Nothing of it could be stored, and
/// nobody may be told that it was.
fn holds_half(body: &[u8]) -> bool {
    body.windows(3)
        .any(|three| three.eq_ignore_ascii_case(b"\\ud"))
}

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Body, Caller, Commits, Limits, Query};
    use chase_sets_policy_documents::reads::Policy as _;
    use http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
    use std::{collections::HashMap, time::Duration};

    /// Whether a buyer or a seller does something here, who is told of a failure and not only that there was one.
    fn is_of_party(rule: &Rule) -> bool {
        let usual = rule.access == Access::Permission("support.manage") && rule.path != RESOLVE;
        usual || rule.path == PROOF
    }

    /// What a route answers over a database that never does.
    async fn answered(rule: &'static Rule, query: &str) -> Result<Answer, Failed> {
        let body = match rule.path {
            ACT => r#"{"action":"dismiss"}"#.to_owned(),
            ALERT_ACT => r#"{"action":"acknowledge"}"#.to_owned(),
            DEADLINES | DEADLINE => json!({ "flows": Policy::Deadlines.launch() }).to_string(),
            _ => SAID.to_owned(),
        };
        asked(rule, query, body).await
    }

    /// Enough for every other change that has a body.
    const SAID: &str = r#"{"rating":1,"topic":"other","workflow":"offer-submit","sourceRoutePath":"/",
        "body":"One.","feedbackIds":["pfb_1"],"effect":"operator-release","idempotencyKey":"k"}"#;

    async fn asked(rule: &'static Rule, query: &str, body: String) -> Result<Answer, Failed> {
        let may = ["support.manage", "support.platform.manage"];
        called(rule, query, body, Some(&may)).await
    }

    /// The same for a caller with these permissions, or for nobody.
    async fn called(
        rule: &'static Rule,
        query: &str,
        body: String,
        may: Option<&[&'static str]>,
    ) -> Result<Answer, Failed> {
        called_in("sup_1", false, rule, query, body, may).await
    }

    /// The same for one case, where the host has a bucket or none. Nothing is asked of it.
    async fn called_in(
        case: &str,
        has_bucket: bool,
        rule: &'static Rule,
        query: &str,
        body: String,
        may: Option<&[&'static str]>,
    ) -> Result<Answer, Failed> {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let settings = BUCKET_SETTINGS.map(|name| {
            let value = match name.rsplit('_').next() {
                Some("KIND") => "s3",
                Some("ENDPOINT") => "http://127.0.0.1:9",
                Some("STYLE") => "true",
                _ => "any",
            };
            (name, value.to_owned())
        });
        let hosted = Hosted::new(
            HashMap::from([NAME, IDENTITY, SETTLEMENT].map(|name| (name, pool.clone()))),
            settings.into_iter().filter(|_| has_bucket).collect(),
            Arc::new(Limits::new(pool)),
        );
        let caller = may.map(|may| Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: may.to_vec(),
        });
        let path = rule.path.replace("{targetType}", "listing");
        let path = path.replace("{remedyId}", "rmd_1");
        let path = path.replace("{orderId}", "ord_1");
        let path = path.replace("{attemptId}", "0123456789-0123456789_");
        let path = path.replace("{attachmentId}", "sea_1");
        let path = match path.contains("/support-requests/") {
            true => path.replace("{id}", case),
            false => path,
        };
        let key = match rule.path {
            ACT => HeaderValue::from_static("rca_01KDWZ0000000000000000000A"),
            ALERT_ACT => HeaderValue::from_static("raa_01KDWZ0000000000000000000A"),
            _ => HeaderValue::from_static("0123456789-0123456789_"),
        };
        let hash = HeaderValue::from_str(&"0".repeat(64)).unwrap();
        let call = Call {
            caller,
            params: rule.params(&path),
            query: Query::parse(Some(query)),
            headers: HeaderMap::from_iter([
                (HeaderName::from_static("idempotency-key"), key),
                (HeaderName::from_static("x-support-request-hash"), hash),
            ]),
            body: Body::new(async move { Ok(body.into()) }),
            trace: None,
            commits: Commits::default(),
        };
        let routes = (CONTEXT.answers)(&hosted);
        routes.answer_granted(rule, call, None, Vec::new()).await
    }

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        for rule in CONTEXT.mount.rules {
            let hash = format!("requestHash={}", "0".repeat(64));
            let query = match rule.path {
                OPENING => hash,
                ATTEMPT => format!("{hash}&actionKind=close"),
                _ => "workflow=offer-submit".into(),
            };
            let told = answered(rule, &query).await;
            if [PHOTO, PHOTOS, INTAKE].contains(&rule.path) {
                // Without a bucket, or what draws, they are for the TypeScript API.
                assert!(told.unwrap().is_relayed(), "{}", rule.path);
                continue;
            }
            if [OPENING, ATTEMPT].contains(&rule.path) {
                let reason = json!({ "outcome": "unknown", "reason": "authority-unavailable" });
                assert_eq!(told.unwrap().body, reason, "{}", rule.path);
                continue;
            }
            if is_of_party(rule) {
                let told = told.unwrap();
                assert_eq!(
                    told.status,
                    StatusCode::SERVICE_UNAVAILABLE,
                    "{}",
                    rule.path
                );
                assert_eq!(told.body["error"]["code"], "authority-unavailable");
                continue;
            }
            assert!(told.is_err(), "{}", rule.path);
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
        }
    }

    #[tokio::test]
    async fn what_cannot_be_read_is_refused_without_the_database() {
        for (path, query, code) in [
            (REPORTED, "limit=ten", "invalid_query"),
            (ALERTS, "offset=1.5", "invalid_query"),
            (FEEDBACK, "limit=1.5", "invalid_query"),
            (QUEUE, "offset=ten", "invalid_query"),
            (PURCHASES, "limit=ten", "invalid_query"),
            (SALES, "offset=0.5", "invalid_query"),
            (RECONCILIATION, "limit=ten", "invalid_query"),
            (FEEDBACK_PROMPT, "", "validation_failed"),
            (OPENING, "", "invalid-participant-query"),
            (ATTEMPT, "requestHash=0", "invalid-participant-query"),
        ] {
            let mut rules = CONTEXT.mount.rules.iter();
            let rule = rules.find(|rule| rule.path == path).unwrap();
            let refused = answered(rule, query).await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{path}");
            assert_eq!(refused.body["error"]["code"], code, "{path}");
        }
    }

    #[tokio::test]
    async fn a_picture_is_of_a_case_and_for_somebody() {
        let named = |path: &str| {
            let mut rules = CONTEXT.mount.rules.iter();
            rules.find(|rule| rule.path == path).unwrap()
        };
        let all = &["support.view", "support.manage"][..];
        for (path, case, may, status, code) in [
            (PHOTO, "ord_1", None, 404, "not_found"),
            (PHOTOS, "ord_1", Some(all), 404, "not_found"),
            (PHOTO, "sup_1", None, 401, "authentication_required"),
            (PHOTOS, "sup_1", None, 401, "authentication_required"),
            (PHOTO, "sup_1", Some(all), 503, "evidence_unavailable"),
            (
                PHOTO,
                "sup_1",
                Some(&[][..]),
                403,
                "authorization_forbidden",
            ),
        ] {
            let told = called_in(case, true, named(path), "", String::new(), may).await;
            let told = told.unwrap();
            assert_eq!(told.status.as_u16(), status, "{path} {case}");
            assert_eq!(told.body["error"]["code"], code, "{path} {case}");
            let private = HeaderValue::from_static("private, no-store");
            assert_eq!(told.headers, [(http::header::CACHE_CONTROL, private)]);
        }
    }

    #[tokio::test]
    async fn evidence_with_files_is_left_whoever_sends_it() {
        let files = r#"{"attachments":["one"]}"#;
        for path in [PROOF, OPS_PROOF] {
            let mut rules = CONTEXT.mount.rules.iter();
            let rule = rules.find(|rule| rule.path == path).unwrap();
            for may in [
                &["support.view"][..],
                &["support.manage", "support.platform.manage"],
            ] {
                let told = called(rule, "", files.into(), Some(may)).await.unwrap();
                assert!(told.is_relayed(), "{path}");
            }
            assert!(
                called(rule, "", files.into(), None)
                    .await
                    .unwrap()
                    .is_relayed()
            );
            for body in ["{}", "{", "null"] {
                let told = called(rule, "", body.into(), None).await.unwrap();
                assert_eq!(told.status, StatusCode::UNAUTHORIZED, "{path}");
                let told = called(rule, "", body.into(), Some(&["support.view"]))
                    .await
                    .unwrap();
                assert_eq!(told.status, StatusCode::FORBIDDEN, "{path}");
            }
        }
    }

    #[tokio::test]
    async fn a_body_nobody_can_read_changes_nothing() {
        for rule in CONTEXT.mount.rules {
            if rule.method == Method::GET
                || matches!(
                    rule.path,
                    REVIEW | ARCHIVE | TAKE | DOC_REVIEWED | OPS_CLOSE | RETURN | PHOTOS | INTAKE
                )
            {
                continue;
            }
            if matches!(
                rule.path,
                OPS_ESCALATE
                    | OPS_CANCEL
                    | OPS_DELIVER
                    | OPS_RESPOND
                    | OPS_RESOLVE
                    | RESOLVE
                    | PREVIEW
                    | PROPOSE
                    | APPROVE
                    | RETRY
                    | CORRECT
                    | EFFECTS
                    | WAIVE
                    | LATE_ONES
            ) {
                let told = asked(rule, "", "{".into()).await;
                assert!(told.is_err(), "{}", rule.path);
                let told = asked(rule, "", "null".into()).await;
                assert_eq!(told.is_err(), rule.path == LATE_ONES, "{}", rule.path);
                continue;
            }
            if matches!(rule.path, LIMITS | LIMIT | DEADLINES | DEADLINE) {
                // It fails, as in the TypeScript.
                assert!(asked(rule, "", "{".into()).await.is_err());
                let refused = asked(rule, "", "null".into()).await.unwrap();
                assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{}", rule.path);
                continue;
            }
            for body in ["", "{", r#"{"feedbackIds":["\uD83d"],"body":"\ud83d"}"#] {
                let told = asked(rule, "", body.into()).await;
                match rule.path {
                    // The first two say nothing: there is nothing to do, or a feedback to look for.
                    REVIEW_ALL | ARCHIVE_ALL if body.len() < 2 => assert!(told.is_err()),
                    NOTE if body.len() < 2 => assert!(told.is_err()),
                    _ => {
                        let refused = told.unwrap();
                        assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{}", rule.path);
                        assert_eq!(refused.body["error"]["code"], "validation_failed");
                    }
                }
            }
        }
    }
}
