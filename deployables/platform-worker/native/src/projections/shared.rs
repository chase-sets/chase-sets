//! The groups the host can serve through the shared projection runner's
//! endpoints (a source, a target and the control plane). Each is off unless the
//! worker configures its socket, `NATIVE_HOST_<NAME>_SOCKET`, together with the
//! bindings of the contexts its replay contract names.
use chase_sets_projection_runner::{
    Replay,
    postgres::{Applied, Endpoints, Error, Recovered, Request, Retried},
};
use std::{future::Future, pin::Pin};

pub type Boxed<'a, T> = Pin<Box<dyn Future<Output = Result<Option<T>, Error>> + 'a>>;

/// One registered group: the socket name it is served under, its replay
/// contract and the stream prefixes it reads, and its leased entry points.
pub struct Group {
    pub name: &'static str,
    pub replay: &'static Replay,
    pub streams: &'static [&'static str],
    /// Its run, recover, rebuild and retry verbs: `<name>.run` and so on.
    pub verbs: [&'static str; 4],
    pub run: for<'a> fn(Endpoints<'a>, &'a str) -> Boxed<'a, Applied>,
    pub recover: for<'a> fn(Endpoints<'a>, &'a str, Request) -> Boxed<'a, Recovered>,
    pub retry: for<'a> fn(Endpoints<'a>, &'a str, &'a str) -> Boxed<'a, Retried>,
}

macro_rules! groups {
    ($($name:literal => $runner:ident, streams: $streams:expr;)*) => {
        pub const GROUPS: &[Group] = &[$({
            use $runner as runner;
            fn run<'a>(e: Endpoints<'a>, owner: &'a str) -> Boxed<'a, Applied> {
                Box::pin(runner::postgres::run_fenced(e, owner))
            }
            fn recover<'a>(e: Endpoints<'a>, owner: &'a str, request: Request) -> Boxed<'a, Recovered> {
                Box::pin(runner::postgres::recover_fenced(e, owner, request))
            }
            fn retry<'a>(e: Endpoints<'a>, owner: &'a str, stream: &'a str) -> Boxed<'a, Retried> {
                Box::pin(runner::postgres::retry_fenced(e, owner, stream))
            }
            Group {
                name: $name,
                replay: &runner::REPLAY,
                streams: $streams,
                verbs: [
                    concat!($name, ".run"),
                    concat!($name, ".recover"),
                    concat!($name, ".rebuild"),
                    concat!($name, ".retry"),
                ],
                run,
                recover,
                retry,
            }
        }),*];
    };
}

// A name is lowercase letters, digits and single hyphens. `streams` must be the
// runner's own Projection::STREAM_PREFIXES; the worker compares the attested
// line with its subscription, so a wrong value refuses rather than misapplies.
groups! {
    "allocation" => chase_sets_inventory_channel_allocation_runner,
        streams: chase_sets_inventory_channel_allocation_runner::STREAM_PREFIXES;
}

/// The environment variable that carries a group's socket.
pub fn socket_variable(name: &str) -> String {
    format!(
        "NATIVE_HOST_{}_SOCKET",
        name.to_ascii_uppercase().replace('-', "_")
    )
}

/// The environment prefix of a context's binding: `DISCOVERY_CATEGORY_<CONTEXT>_`.
pub fn binding_prefix(context: &str) -> String {
    format!(
        "DISCOVERY_CATEGORY_{}_",
        context.to_ascii_uppercase().replace('-', "_")
    )
}

/// A registered name: lowercase ASCII letters and digits in hyphen-separated
/// words, so it is one fingerprint and owner token.
pub fn valid_name(name: &str) -> bool {
    (1..=40).contains(&name.len())
        && name.split('-').all(|w| {
            !w.is_empty()
                && w.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
}
