//! Shared admission and lease lifecycle for Platform streaming transports.

pub mod realtime_stream_lease;

#[cfg(feature = "tokio-host")]
pub mod stream_tasks;
