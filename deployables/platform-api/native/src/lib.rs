//! The platform API's native host. It answers the bounded contexts it is told to and relays every
//! other request to the TypeScript API. README.md lists what a request passes and how a context
//! moves here and back.

mod agent_commerce;
pub mod agent_grant_revocation;
mod agent_tools;
mod authenticity_cases;
pub mod caller;
pub mod config;
mod errors;
mod files;
mod freshness;
#[cfg(test)]
mod incumbent_tests;
mod local_files;
mod native;
mod observe;
pub mod ownership;
mod pages;
pub mod policy_console;
pub mod preview_databases;
mod realtime;
pub mod relay;
pub mod release_bootstrap;
pub mod release_start;
pub mod schema_apply;
pub mod schema_look;
pub mod seed;
pub mod session_capability;
pub mod streams;
mod unported;
pub mod wakes;
pub mod workers_stopped;

use chase_sets_api_mounts::Context;
use chase_sets_platform_control_api::health;
use corten::{App, Routes};
use native::Native;
use observe::{Handovers, Observed};
use relay::Relay;
use std::{io, time::Duration};
use streams::Streams;
use tokio::net::TcpListener;

/// Shorter than the three seconds the chart lets Kubernetes wait.
const READY_WITHIN: Duration = Duration::from_millis(2_500);

/// Every context this build can answer. Which of them it does answer is configuration.
pub static CONTEXTS: &[&Context] = &[
    &chase_sets_agent_authorizations_api::CONTEXT,
    &agent_commerce::CONTEXT,
    &chase_sets_agent_documents_api::CONTEXT,
    &agent_tools::CONTEXT,
    &chase_sets_auth_api::CONTEXT,
    &authenticity_cases::CONTEXT,
    &chase_sets_catalog_api::CONTEXT,
    &chase_sets_catalog_promotions_api::CONTEXT,
    &chase_sets_catalog_providers_api::CONTEXT,
    &chase_sets_channels_api::connector::CONTEXT,
    &chase_sets_channels_api::CONTEXT,
    &chase_sets_checkout_api::CONTEXT,
    &chase_sets_collections_api::CONTEXT,
    &chase_sets_commercial_terms_api::CONTEXT,
    &chase_sets_customer_feedback_api::CONTEXT,
    &chase_sets_discovery_api::CONTEXT,
    &chase_sets_ebay_deletion_api::CONTEXT,
    &chase_sets_ebay_seller_api::CONTEXT,
    &chase_sets_fulfillment_api::CONTEXT,
    &chase_sets_identity_api::CONTEXT,
    &chase_sets_inventory_api::CONTEXT,
    &local_files::CONTEXT,
    &chase_sets_marketplace_api::CONTEXT,
    &chase_sets_notifications_api::CONTEXT,
    &chase_sets_notifications_api::webhooks::CONTEXT,
    &chase_sets_operator_session_api::CONTEXT,
    &chase_sets_ordering_api::CONTEXT,
    &chase_sets_payments_api::CONTEXT,
    &chase_sets_platform_control_api::CONTEXT,
    &chase_sets_platform_control_api::health::CONTEXT,
    &chase_sets_platform_operations_api::CONTEXT,
    &policy_console::CONTEXT,
    &chase_sets_pricing_api::CONTEXT,
    &chase_sets_public_presence_api::CONTEXT,
    &realtime::CONTEXT,
    &chase_sets_seller_desk_api::CONTEXT,
    &chase_sets_settlement_api::CONTEXT,
];

/// The app once each context has done what it does at a start, and not served yet.
pub struct Started {
    app: App,
    streams: Option<Streams>,
}

/// Starts each context. Where one of them cannot, nothing is served.
pub async fn started(config: config::Config) -> Result<Started, String> {
    let native = Native::new(&config);
    native.begin().await?;
    let (app, streams) = built(config, native);
    Ok(Started { app, streams })
}

impl Started {
    /// Serves the app until the process is told to stop, and then until all that it holds is given back.
    pub async fn serve(self, listeners: Vec<TcpListener>) -> io::Result<()> {
        let served = corten::serve_wrapped(listeners, caller::caller, self.app).await;
        if let Some(streams) = self.streams {
            streams.finish().await;
        }
        served
    }
}

/// The app with the relay outside everything else it does. For tests: it leaves out what the contexts do at a start.
pub fn app(config: config::Config) -> App {
    let native = Native::new(&config);
    built(config, native).0
}

/// The tools and resources of agents that a host with these settings answers, and those it could but leaves to the
/// TypeScript API. None where it leaves all of `/mcp`. For tests.
pub fn called(config: &config::Config) -> Option<[Vec<&'static str>; 2]> {
    Native::new(config).called()
}

fn built(config: config::Config, native: Native) -> (App, Option<Streams>) {
    for (route, reason) in &config.handed_back {
        tracing::warn!(
            r#type = "platform-api.native.handed-back",
            route,
            reason,
            "A route of an enabled context stays with the TypeScript API."
        );
    }
    if config.is_alone {
        tracing::warn!(
            r#type = "platform-api.native.alone",
            "The TypeScript API is asked nothing. What only it answers is refused."
        );
    }
    chase_sets_event_store::watch(observe::stored);
    if let Some(stripe) = config.stripe {
        chase_sets_stripe::keep(stripe);
    }
    let asked = native.clone();
    let app = App::new(Routes::new())
        .ready(move || {
            let asked = asked.clone();
            async move { asked.is_ready().await }
        })
        .ready_within(READY_WITHIN)
        .task("health", |signal| async move {
            signal.aborted().await;
            health::stop();
        });
    let streams = native.streams();
    let app = match streams.clone() {
        Some(streams) => app.task("streams", |signal| async move {
            signal.aborted().await;
            streams.stop().await;
        }),
        None => app,
    };
    let app = app
        .api(|api| native::routes::api(api).errors(errors::shape))
        .api(|api| native::well_known::api(api).errors(errors::shape))
        .api(|api| native::agents::api(api).errors(errors::shape))
        .api(|api| native::shopping::api(api).errors(errors::shape))
        .api(|api| native::assets::api(api).errors(errors::shape))
        .api(|api| native::photos::api(api).errors(errors::shape))
        .api(|api| native::extension::api(api).errors(errors::shape))
        .api(|api| {
            let slow = native::slow::api(api).errors(errors::shape);
            slow.deadline(native::SLOWLY)
        })
        .layer(Observed::for_service())
        .layer(chase_sets_observability::SpansWithRemoteParent)
        .layer(Relay::new(
            config.upstream,
            config.ownership,
            native,
            Handovers::for_service(config.is_alone),
        ));
    (app, streams)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::lists_handled_events;

    /// `native-handled-events.test.ts` compares the list with the TypeScript subscriptions, and this
    /// the names here with the list. A context that lists nothing waits for checkpoints.
    #[test]
    fn a_context_that_lists_handled_events_lists_them_for_every_subscription() {
        let mut listed = 0;
        for mount in CONTEXTS.iter().map(|context| context.mount) {
            for projection in mount.projections {
                for subscription in projection.subscriptions {
                    match lists_handled_events(projection.context, subscription.checkpoint) {
                        Some(is_there) => {
                            assert!(is_there, "{} {}", mount.name, subscription.checkpoint);
                            listed += 1;
                        }
                        None => break,
                    }
                }
            }
        }
        assert!(listed > 0);
    }
}
