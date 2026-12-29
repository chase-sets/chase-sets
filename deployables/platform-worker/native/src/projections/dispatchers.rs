//! The jobs that send what each context's outbox holds: the worker's
//! `<context>.notification-dispatcher` runners
//! (bounded-contexts/notifications/support/runtime-support/worker-jobs.ts).
//! native-jobs.test.ts holds the contexts to the incumbent's.
use chase_sets_customer_feedback_case_reaction_runner::{Delivery, postgres::deliverable};
use chase_sets_notification_dispatch_runner::{
    FollowUp,
    postgres::{Done, Endpoint, Error, Mailer, dispatcher, run_dispatcher},
};
use chase_sets_projection_runner::postgres::{Handler, job::Schedule};

/// The contexts a dispatcher opens beyond its own and the control plane: the feed
/// and its preferences, and the cases follow-ups are about.
pub const FURTHER: &[&str] = &["notifications", "customer-feedback"];
/// Those of the dispatcher that works on Notifications itself.
pub const FEEDBACK: &[&str] = &["customer-feedback"];

macro_rules! dispatchers {
    ($($job:ident, $run:ident => $context:literal;)*) => {$(
        pub struct $job;

        impl $job {
            pub const SCHEDULE: Schedule =
                dispatcher(concat!($context, ".notification-dispatcher"), $context);
        }

        pub async fn $run(
            interval_ms: i32,
            target: Endpoint<'_>,
            control: Endpoint<'_>,
            owner: &str,
        ) -> Result<Done, Error> {
            run(&$job::SCHEDULE, interval_ms, target, control, owner).await
        }
    )*};
}

dispatchers! {
    Auth, run_auth => "auth";
    Discovery, run_discovery => "discovery";
    Fulfillment, run_fulfillment => "fulfillment";
    Marketplace, run_marketplace => "marketplace";
    Notifications, run_notifications => "notifications";
    Ordering, run_ordering => "ordering";
    Payments, run_payments => "payments";
    PlatformOperations, run_platform_operations => "platform-operations";
    PublicPresence, run_public_presence => "public-presence";
    Settlement, run_settlement => "settlement";
}

/// Asks Customer Feedback whether a follow-up may still be sent.
async fn leave(handler: &Handler<'_>, follow_up: &FollowUp<'_>) -> Result<bool, Error> {
    let delivery = Delivery {
        recipient: follow_up.recipient,
        channel: follow_up.channel,
        template: follow_up.template,
        consent_version: follow_up.consent_version,
    };
    deliverable(handler, follow_up.case, delivery).await
}

/// Without an account the host was told that the worker sends no email.
async fn run(
    schedule: &Schedule,
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let mailer = chase_sets_ses_email::kept().map_or(Mailer::Noop, Mailer::Ses);
    run_dispatcher(schedule, interval_ms, target, control, owner, mailer, leave).await
}
