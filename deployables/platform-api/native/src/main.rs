//! The platform API's native host. The platform image holds it, and no chart or ingress starts it.

use chase_sets_platform_api::{CONTEXTS, app, caller::caller, config::Config};
use std::{env, io, process::ExitCode};

/// The TypeScript API's own default. `PORT` overrides it.
const DEFAULT_PORT: u16 = 6_182;

async fn run() -> Result<(), String> {
    let config = Config::from(|name| env::var(name).ok(), CONTEXTS)
        .map_err(|refused| refused.to_string())?;
    let stopped = |error: io::Error| format!("the server stopped: {}", error.kind());
    let listeners = corten::listeners(DEFAULT_PORT).await.map_err(stopped)?;
    corten::serve_wrapped(listeners, caller, app(config))
        .await
        .map_err(stopped)
}

#[tokio::main]
async fn main() -> ExitCode {
    let telemetry = chase_sets_observability::init("platform-api", env!("CARGO_PKG_VERSION"));
    if telemetry.is_none() {
        tracing_subscriber::fmt().with_writer(io::stderr).init();
    }
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(reason) => {
            tracing::error!(
                r#type = "platform-api.native.stopped",
                reason,
                "Platform API native host stopped."
            );
            ExitCode::FAILURE
        }
    }
}
