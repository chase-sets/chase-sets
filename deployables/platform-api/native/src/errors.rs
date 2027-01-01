//! The API's JSON answers and texts, as the TypeScript API writes them.

use crate::relay::Holding;
use chase_sets_api_mounts::{Answer, agent_answers};
use chase_sets_projection_runner::js;
use corten::{
    ToJson,
    http::{Body, HeaderValue, Response, StatusCode, header},
};

/// An answer as a response, its numbers and text written as `JSON.stringify` writes them.
pub fn response(answer: Answer) -> Response {
    response_of(answer, false, Body::from)
}

/// The same, with what `body` makes of the text. An agent is told only what one may know.
pub fn response_of(
    mut answer: Answer,
    is_agents: bool,
    body: impl FnOnce(String) -> Body,
) -> Response {
    let (body, media_type) = match answer.take_plain() {
        Some(text) if text.is_empty() => (Body::empty(), None),
        Some(text) => {
            // Corten makes its own shape of a refusal in plain text, unless its body is one that Corten
            // does not look into.
            let body = body(text);
            let own = Body::new(Holding { body, held: () });
            (own, Some("text/plain; charset=UTF-8"))
        }
        None => {
            let text = match answer.take_written() {
                Some(text) if is_agents => agent_answers::clean_text(&text).unwrap_or(text),
                Some(text) => text,
                None => {
                    if is_agents {
                        agent_answers::clean(&mut answer.body);
                    }
                    js::stringify(&answer.body)
                }
            };
            drop(answer.body);
            (body(text), Some("application/json"))
        }
    };
    let mut response = Response::new(body);
    *response.status_mut() = answer.status;
    let headers = response.headers_mut();
    if let Some(media_type) = media_type {
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(media_type));
    }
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
    fn an_answer_is_json_a_text_or_nothing() {
        let kind = |answer| {
            let response = response(answer);
            let kind = response.headers().get(header::CONTENT_TYPE);
            let kind = kind.map(|kind| kind.to_str().unwrap().to_owned());
            (response.status().as_u16(), kind)
        };
        let named = |kind: &str| Some(kind.to_owned());
        let json = Answer::ok(serde_json::Value::Null);
        assert_eq!(kind(json), (200, named("application/json")));
        let text = Answer::text(StatusCode::BAD_REQUEST, "No.");
        assert_eq!(kind(text), (400, named("text/plain; charset=UTF-8")));
        assert_eq!(kind(Answer::no_content()), (204, None));
    }

    #[tokio::test]
    async fn an_agent_is_told_no_secret_and_everybody_else_what_is_answered() {
        let secret = r#"{"payment":{"processor_client_secret":"pi_1_secret_2"}}"#;
        let clean = r#"{"payment":{"processor_client_secret":null}}"#;
        let value = || Answer::ok(serde_json::from_str(secret).unwrap());
        let written = || Answer::written(secret.to_owned());
        for (answer, is_agents, expected) in [
            (value(), true, clean),
            (written(), true, clean),
            (value(), false, secret),
            (written(), false, secret),
        ] {
            let response = response_of(answer, is_agents, Body::from);
            let body = corten::extract::bytes_up_to(response.into_body(), 1_000).await;
            assert_eq!(body.unwrap().unwrap(), expected);
        }
    }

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
