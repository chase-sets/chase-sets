//! The API's JSON answers, as the TypeScript API writes them.

use chase_sets_api_mounts::Answer;
use chase_sets_projection_runner::js;
use corten::{
    ToJson,
    http::{Body, HeaderValue, Response, StatusCode, header},
};

/// An answer as a response, its numbers and text written as `JSON.stringify` writes them.
pub fn response(answer: Answer) -> Response {
    response_of(answer, Body::from)
}

/// The same, with what `body` makes of the text.
pub fn response_of(mut answer: Answer, body: impl FnOnce(String) -> Body) -> Response {
    if answer.is_empty() {
        let mut response = Response::new(Body::empty());
        *response.status_mut() = answer.status;
        for (name, value) in answer.headers {
            response.headers_mut().append(name, value);
        }
        return response;
    }
    let text = answer
        .take_written()
        .unwrap_or_else(|| js::stringify(&answer.body));
    drop(answer.body);
    let mut response = Response::new(body(text));
    *response.status_mut() = answer.status;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    for (name, value) in answer.headers {
        headers.append(name, value);
    }
    response
}

pub fn failure(status: StatusCode, code: &str, message: &str) -> Response {
    response(Answer::error(status, code, message))
}

/// Any failure nothing else explains. What went wrong stays in the log.
pub fn internal() -> Response {
    failure(
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal_error",
        "Internal server error.",
    )
}

#[derive(ToJson)]
pub struct Failure {
    error: Detail,
}

#[derive(ToJson)]
struct Detail {
    code: &'static str,
    message: String,
}

/// What the caller is told of something Corten itself refuses under an owned route: a write
/// another site sent, the deadline, a handler that panicked.
fn told(status: StatusCode, message: &str) -> (&'static str, &str) {
    match status {
        StatusCode::FORBIDDEN => ("forbidden", message),
        StatusCode::NOT_FOUND => ("not_found", message),
        StatusCode::METHOD_NOT_ALLOWED => ("method_not_allowed", message),
        StatusCode::PAYLOAD_TOO_LARGE => ("payload_too_large", message),
        StatusCode::SERVICE_UNAVAILABLE => ("unavailable", "The request took too long."),
        status if status.is_client_error() => ("invalid_request", message),
        _ => ("internal_error", "Internal server error."),
    }
}

/// For [`corten::Api::errors`].
pub fn shape(status: StatusCode, message: &str) -> Failure {
    let (code, message) = told(status, message);
    Failure {
        error: Detail {
            code,
            message: message.to_owned(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unexplained_failure_says_nothing_about_itself() {
        assert_eq!(
            told(
                StatusCode::INTERNAL_SERVER_ERROR,
                "password authentication failed"
            ),
            ("internal_error", "Internal server error.")
        );
        assert_eq!(
            told(StatusCode::SERVICE_UNAVAILABLE, "db-7 is down"),
            ("unavailable", "The request took too long.")
        );
        assert_eq!(
            told(StatusCode::FORBIDDEN, "Cross-site write."),
            ("forbidden", "Cross-site write.")
        );
    }
}
