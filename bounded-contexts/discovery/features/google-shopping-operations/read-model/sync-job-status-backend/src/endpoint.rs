use serde_json::Value;

use super::{StatusReadError, StatusReader, read_status};

const MANAGE_PERMISSION: &str = "google-shopping.manage";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StatusRefusal {
    NoActor,
    MissingPermission,
    MissingContext,
    NotFound,
}

impl StatusRefusal {
    pub const fn status(self) -> u16 {
        match self {
            Self::NoActor | Self::MissingContext => 401,
            Self::MissingPermission => 403,
            Self::NotFound => 404,
        }
    }

    pub const fn code(self) -> &'static str {
        match self {
            Self::NoActor | Self::MissingContext => "authentication_required",
            Self::MissingPermission => "authorization_forbidden",
            Self::NotFound => "not_found",
        }
    }

    pub const fn message_key(self) -> &'static str {
        match self {
            Self::NoActor => "discovery.googleShoppingOperations.api.authRequired",
            Self::MissingPermission => "discovery.googleShoppingOperations.api.accessRequired",
            Self::MissingContext => "discovery.googleShoppingOperations.api.authContextRequired",
            Self::NotFound => "discovery.googleShoppingOperations.api.syncJob.notFound",
        }
    }
}

#[derive(Debug, Eq, PartialEq)]
pub enum StatusEndpointError<E> {
    Refused(StatusRefusal),
    /// Internal failure. The host renders its generic server error, not the
    /// reader's error or an ordinary not-found response.
    Read(StatusReadError<E>),
}

/// The host must supply its resolved actor permissions and request context
/// presence, never client claims. The job ID is the decoded route parameter,
/// passed unchanged to the single read after the incumbent access checks.
pub async fn get_job_status<R: StatusReader>(
    reader: &R,
    actor_permissions: Option<&[&str]>,
    has_request_context: bool,
    job_id: &str,
) -> Result<Value, StatusEndpointError<R::Error>> {
    let permissions =
        actor_permissions.ok_or(StatusEndpointError::Refused(StatusRefusal::NoActor))?;
    if !permissions.contains(&MANAGE_PERMISSION) {
        return Err(StatusEndpointError::Refused(
            StatusRefusal::MissingPermission,
        ));
    }
    if !has_request_context {
        return Err(StatusEndpointError::Refused(StatusRefusal::MissingContext));
    }
    read_status(reader, job_id)
        .await
        .map_err(StatusEndpointError::Read)?
        .ok_or(StatusEndpointError::Refused(StatusRefusal::NotFound))
}
