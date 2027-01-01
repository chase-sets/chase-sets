//! Photos for a case that is not opened yet: `POST /support-requests/participant-attempts/:attemptId/attachments`
//! with `stageParticipantIntakeAttachments` of `support-requests/api/runtime.ts`. The upload is bound to what its
//! attempt will open, so photos taken for one order are never those of another.

use super::{Halt, NO_ATTEMPT, Refusal, is_word, opening};
use crate::{
    NAME,
    attachment_store::Storing,
    attachments::{
        self, FAILED, Files, NOT_NOW, Sent, Stop, Told, deferred, drawn, named_upload, owner,
    },
    evidence_access::NO_CASE,
    flows,
    orders::{self, ORDER},
    saying::{MOST, Maker, event, id_of},
};
use chase_sets_api_mounts::{
    Answer, Call, Failed,
    form::{Entry, Form},
    rows::{self, Bind},
};
use chase_sets_event_store::{
    Append, Expected, Pool, StoreError, append, read_to_head, room::changes_only_databases,
};
use http::StatusCode;
use serde_json::{Value, json};

pub const BOUND: &str = "support.participant-intake.bound";
/// Its upload is for another order, kind of case or lines, or nobody but support opens such a case.
pub const UNKNOWN: Told = Told(
    StatusCode::BAD_REQUEST,
    "attachment_reference_unknown",
    "These photos cannot be submitted. Start a new photo batch and re-upload them.",
);

impl From<Halt> for Stop {
    /// The code of an attempt that is refused is also what is said of it here.
    fn from(halt: Halt) -> Self {
        match halt {
            Halt::Refused(Refusal(status, code)) => Self::Told(Answer::error(status, code, code)),
            halt => Self::Told(halt.answer()),
        }
    }
}

/// What the attempt will open, as the form of its photos says it.
fn asked(form: &Form<'_>) -> Result<opening::Wish, Halt> {
    let lines = form.all("affectedLineIds").map(|line| match line {
        Entry::Field(line) => line.into_owned(),
        Entry::File(_) => "[object File]".into(),
    });
    let lines: Vec<String> = lines.collect();
    opening::Wish::of(&json!({
        "orderId": form.text("orderId"),
        "flowType": form.text("flowType"),
        "affectedLineIds": (!lines.is_empty()).then_some(lines),
    }))
}

/// Takes the photos of somebody who is about to open a case.
pub async fn take(db: &Pool, files: &Files, call: Call) -> Result<Answer, Stop> {
    let caller = call.signed_in().map_err(|_| FAILED)?;
    let maker = Maker::new(caller, call.trace.clone(), call.commits.clone());
    let attempt = call.params.get("attemptId").to_owned();
    let (pictures, bucket) = files.taking().await?;
    changes_only_databases();
    let operation = named_upload(&call.headers)?;
    let sent = Sent::read(&call.headers, call.body).await?;
    let form = sent.form()?;
    let is_same = form.get("attemptId") == Some(Entry::Field(attempt.as_str().into()));
    if !is_same || !is_word(&attempt, 22..=128) {
        return Err(Halt::from(NO_ATTEMPT).into());
    }
    let wish = asked(&form)?;
    allowed(db, &wish, &maker).await?;
    // What is bound is stored, so the photos are drawn before, and what is wrong with them is told after.
    let drawn = deferred(drawn(pictures, &form).await)?;
    drop(form);
    drop(sent);

    let context = &maker.context;
    let named = json!([context.tenant_id, context.for_account_id, attempt]);
    let case = id_of("sup", &named);
    bind(db, &case, &operation, &wish.canonical(), &maker).await?;
    let storing = Storing {
        db,
        bucket,
        maker: &maker,
        owner: owner(&maker, &case, &operation),
    };
    if storing.load().await?.operation.has_unsettled_put() {
        return Err(NOT_NOW.into());
    }
    let drawn = drawn.map_err(Stop::Told)?;
    let kept = storing.store(&drawn).await?;
    Ok(Answer::new(StatusCode::CREATED, kept))
}

/// Whether this account may open such a case for the order.
async fn allowed(db: &Pool, wish: &opening::Wish, maker: &Maker) -> Result<(), Stop> {
    let failed = |_: Failed| FAILED;
    let order = rows::all(db, ORDER, &[Bind::Text(&wish.order)]).await;
    let order = order.map_err(|_| FAILED)?.into_iter().next();
    let order = order.ok_or(NO_CASE)?;
    let role = orders::role(&order, &maker.context.for_account_id).ok_or(NO_CASE)?;
    let flow = flows::named(Some(&json!(wish.flow))).map_err(failed)?;
    let by = flow["openedBy"].as_array().into_iter().flatten();
    if !by.into_iter().any(|by| by == role) {
        return Err(UNKNOWN.into());
    }
    match opening::chosen(&order, wish.lines.as_deref()) {
        Ok(_) => Ok(()),
        Err(Halt::Refused(_)) => Err(FAILED.into()),
        Err(halt) => Err(halt.into()),
    }
}

/// Binds the upload to what its attempt opens, once.
async fn bind(
    db: &Pool,
    case: &str,
    operation: &str,
    binding: &str,
    maker: &Maker,
) -> Result<(), Told> {
    let stream = format!("support.participant-intake-{case}-{operation}");
    let mut session = db.session().await.map_err(|_| FAILED)?;
    let bound = read_to_head(&mut session, &stream, MOST).await;
    if bound.map_err(|_| FAILED)?.is_empty() {
        let appending = Append {
            stream: &stream,
            expected: Expected::Version(0),
            context: &maker.context,
            events: &[event(BOUND, json!({ "binding": binding }))],
        };
        match append(&mut session, appending).await {
            Ok(stored) => maker.commits.record(NAME, &stored),
            Err(StoreError::Conflict) => {}
            Err(_) => return Err(FAILED),
        }
    }
    let bound = read_to_head(&mut session, &stream, MOST).await;
    let bound = bound.map_err(|_| FAILED)?;
    let [bound] = &bound[..] else {
        return Err(UNKNOWN);
    };
    let is_ours = bound.tenant_id == maker.context.tenant_id
        && bound.event.for_account_id == maker.context.for_account_id
        && bound.event.kind == BOUND
        && bound.event.payload.get("binding").and_then(Value::as_str) == Some(binding);
    is_ours.then_some(()).ok_or(UNKNOWN)
}

/// `take`, as its route answers.
pub async fn answer(db: &Pool, files: &Files, call: Call) -> Answer {
    attachments::answered(take(db, files, call).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn form(parts: &[(&str, &str)]) -> String {
        let part = |(name, text): &(&str, &str)| {
            format!("--b\r\ncontent-disposition: form-data; name=\"{name}\"\r\n\r\n{text}\r\n")
        };
        parts.iter().map(part).collect::<String>() + "--b--"
    }

    fn read(parts: &[(&str, &str)]) -> Result<String, Halt> {
        let body = form(parts);
        let form = Form::read("multipart/form-data; boundary=b", body.as_bytes()).unwrap();
        asked(&form).map(|wish| wish.canonical())
    }

    #[test]
    fn an_upload_is_bound_to_what_its_attempt_opens() {
        let order = ("orderId", "ord_1");
        let flow = ("flowType", " product-damaged");
        assert_eq!(
            read(&[order, flow]).unwrap(),
            r#"{"version":1,"actionKind":"open-support-request","payload":{"orderId":"ord_1","flowType":"product-damaged","affectedLineIds":null}}"#
        );
        let lines = [("affectedLineIds", "oli_2"), ("affectedLineIds", "oli_1")];
        assert_eq!(
            read(&[order, lines[0], flow, lines[1]]).unwrap(),
            r#"{"version":1,"actionKind":"open-support-request","payload":{"orderId":"ord_1","flowType":"product-damaged","affectedLineIds":["oli_2","oli_1"]}}"#
        );
        for (parts, code, words) in [
            (&[flow][..], "invalid-participant-text", None),
            (&[("orderId", "sup_1"), flow], "invalid-order-id", None),
            (
                &[order, lines[0], lines[0], flow],
                "invalid-participant-list",
                None,
            ),
            (
                &[order, ("flowType", "other")],
                "validation_failed",
                Some(opening::NO_FLOW),
            ),
        ] {
            let Stop::Told(told) = Stop::from(read(parts).unwrap_err()) else {
                panic!("it goes elsewhere");
            };
            assert_eq!(told.status, StatusCode::BAD_REQUEST);
            let words = words.unwrap_or(code);
            assert_eq!(
                told.body,
                json!({ "error": { "code": code, "message": words } })
            );
        }
    }
}
