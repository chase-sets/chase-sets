//! The API's answers, JSON and files, as the TypeScript API writes them.

use chase_sets_api_mounts::{Answer, File, Rest};
use chase_sets_projection_runner::js;
use corten::{
    Media, ToJson,
    http::{Bytes, HeaderValue, IntoResponse, Response, StatusCode, header},
};
use futures_util::{Stream, stream};

/// An answer as a response, its numbers and text written as `JSON.stringify` writes them.
pub fn response(answer: Answer) -> Response {
    let mut response = match answer.take_file() {
        Some(file) => match saved(file) {
            Some(response) => response,
            None => return internal(),
        },
        None => {
            let mut response = Response::new(js::stringify(&answer.body).into());
            let json = HeaderValue::from_static("application/json");
            response.headers_mut().insert(header::CONTENT_TYPE, json);
            response
        }
    };
    *response.status_mut() = answer.status;
    for (name, value) in answer.headers {
        response.headers_mut().append(name, value);
    }
    response
}

/// A file that its caller saves. None where its name is no header's text.
fn saved(file: File) -> Option<Response> {
    let File {
        media,
        name,
        first,
        rest,
    } = file;
    let name = HeaderValue::try_from(format!("attachment; filename=\"{name}\"")).ok()?;
    let media = match rest {
        None => Media::new(media, first),
        Some(rest) => Media::stream(media, chunks(first, rest)),
    };
    let mut response = media.into_response();
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_DISPOSITION, name);
    Some(response)
}

/// The chunks of a file, each made once the one before is on its way. Corten logs one that fails and
/// ends the connection there, so nobody takes a part of a file for all of it.
fn chunks(first: Bytes, rest: Rest) -> impl Stream<Item = Result<Bytes, String>> + Send + 'static {
    stream::unfold(Some((first, Some(rest))), async |left| {
        let (mut chunk, mut rest) = left?;
        // An empty chunk would say that the body ends.
        while chunk.is_empty() {
            match rest.take()?.next().await {
                Ok((next, left)) => (chunk, rest) = (next, left),
                Err(failed) => return Some((Err(failed.to_string()), None)),
            }
        }
        let sent = chunk;
        let next = rest.map(|rest| (Bytes::new(), Some(rest)));
        Some((Ok(sent), next))
    })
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
    fn a_file_has_a_name_or_is_not_sent() {
        for (name, status) in [("a b.csv", 200), ("a\nb.csv", 500)] {
            let answer = Answer::file(File::whole("text/csv", name, "a"));
            assert_eq!(response(answer).status(), status, "{name:?}");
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
