//! Correct a graded card (`/account/inventory/items/{id}/correct`): its company, grade or certification
//! number, without adding it again. Inventory ends the card's listings, moves it to an item with the right
//! details and makes a new draft, in steps that can be asked for again; the page says where it stands.
//!
//! The correction carries no attempt: the same details sent twice are the same correction, and Inventory
//! answers with the item it made the first time.
use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use platform::api::segment;
use serde::{Deserialize, Serialize};

use crate::{
    api::Method,
    app::{LISTINGS_MANAGE, MANAGE, Shared, read_failed, sign_in, url},
    auth::{Seller, Viewer},
    text::Pilot,
    views::{CorrectCardPage, Layout},
};

/// What Inventory says about the card (`SlabCorrectionView`).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Correction {
    pub title: Option<String>,
    pub subtitle: Option<String>,
    pub company: String,
    pub grade: String,
    pub certification_number: Option<String>,
    pub choices: Vec<Choice>,
    /// Why it can't be corrected.
    pub refusal: Option<String>,
    pub earlier_item_id: Option<String>,
    pub later_item_id: Option<String>,
    pub listing: Listing,
    pub channels: Channels,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    pub company_option_id: String,
    pub company: String,
    pub grade_option_id: String,
    pub grade: String,
    pub current: bool,
}

impl Choice {
    /// The select's value: both options.
    pub fn value(&self) -> String {
        format!("{}|{}", self.company_option_id, self.grade_option_id)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub listing_id: Option<String>,
    /// A draft can be made from the listing that ended, or the one that was made lacks its photos.
    pub unfinished: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Channels {
    /// It came from the seller's own eBay listing, which Chase Sets does not change.
    pub own_listing: bool,
    /// The connected eBay account where its listings can be checked.
    pub ebay_connection_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Details<'a> {
    company_option_id: &'a str,
    grade_option_id: &'a str,
    certification_number: Option<&'a str>,
}

#[derive(Deserialize)]
#[serde(tag = "outcome", rename_all = "kebab-case")]
enum Outcome {
    #[serde(rename_all = "camelCase")]
    Refused {
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    Corrected {
        item_id: String,
    },
}

/// The form's fields. `DRAFT` as the intent makes the draft again; the other fields are then empty.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct CorrectInput {
    pub intent: String,
    pub choice: String,
    pub number: String,
}
pub const DRAFT: &str = "draft";

/// What came of the last request, for the page that answers it.
#[derive(Default)]
pub struct Answer {
    /// What was typed, drawn again.
    pub input: Option<CorrectInput>,
    /// The listing here may have ended just now, and the channels have not heard of it.
    pub unconfirmed: bool,
    pub errors: Errors,
}

pub(crate) async fn page(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::CorrectCard<'_>>,
) -> HtmlResult {
    show(&req, &viewer, &config, &headers, &route.id, Answer::default(), StatusCode::OK).await
}

pub(crate) async fn write(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::CorrectCard<'_>>,
    Form(input): Form<CorrectInput>,
) -> HtmlResult {
    let id: &str = &route.id;
    let p: Pilot = req.t();
    let caller = config.platform.caller(&headers, config.proto, None);
    let mut answer = Answer::default();
    let mut status = StatusCode::UNPROCESSABLE_ENTITY;
    let error = if input.intent == DRAFT {
        let request = caller.request(Method::POST, &format!("{}/draft", path(id)), "inventory").json(&serde_json::json!({}));
        match caller.write::<Listing>(request).await {
            Ok((listing, _)) if !listing.unfinished => {
                // A card without a listing before has no draft to check now.
                let notice =
                    if listing.listing_id.is_some() { p.correct_card_draft_made() } else { p.correct_card_done() };
                return req.redirect_with_notice(&url::CorrectCard { id }, notice);
            }
            Ok(_) => {
                answer.errors.add_form(p.correct_card_draft_unfinished());
                None
            }
            Err(error) => Some(error),
        }
    } else {
        let f = CorrectInput::FIELDS;
        let number = input.number.trim();
        let sent = match input.choice.split_once('|') {
            Some((company_option_id, grade_option_id)) => {
                let details =
                    Details { company_option_id, grade_option_id, certification_number: (!number.is_empty()).then_some(number) };
                let request = caller.request(Method::POST, &path(id), "inventory").json(&details);
                caller.write::<Outcome>(request).await.map(|(outcome, _)| outcome)
            }
            None => Ok(Outcome::Refused { reason: "card".to_owned() }),
        };
        answer.input = Some(input);
        match sent {
            Ok(Outcome::Corrected { item_id }) => {
                return req.redirect_with_notice(&url::CorrectCard { id: &item_id }, p.correct_card_done());
            }
            Ok(Outcome::Refused { reason }) => {
                match reason.as_str() {
                    "certificate" => answer.errors.add(f.number, p.correct_card_refused_certificate()),
                    "card" => answer.errors.add(f.choice, p.correct_card_refused_card()),
                    "unconfirmed" => answer.unconfirmed = true,
                    "unchanged" => answer.errors.add_form(p.correct_card_refused_unchanged()),
                    // The page reads the card again and says why it can't be corrected any more.
                    _ => {}
                }
                None
            }
            Err(error) => Some(error),
        }
    };
    match error {
        None => {}
        Some(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => return sign_in(&req),
        Some(error) if matches!(error.status(), Some(StatusCode::FORBIDDEN | StatusCode::NOT_FOUND)) => {
            return read_failed(&req, Some(&viewer), error, None);
        }
        Some(error) => {
            tracing::warn!("a card's correction got no answer: {error}");
            status = StatusCode::BAD_GATEWAY;
            answer.errors.add_form(p.correct_card_unsure());
        }
    }
    show(&req, &viewer, &config, &headers, id, answer, status).await
}

fn path(id: &str) -> String {
    format!("/api/inventory/items/{}/slab-correction", segment(id))
}

async fn show(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    id: &str,
    answer: Answer,
    status: StatusCode,
) -> HtmlResult {
    let card = match config.platform.caller(headers, config.proto, None).read::<Correction>(&path(id), "inventory").await {
        Ok(card) => card,
        Err(error) => return read_failed(req, Some(viewer), error, None),
    };
    let p: Pilot = req.t();
    // The card itself may not show why by now.
    let mut answer = answer;
    if answer.unconfirmed && card.refusal.is_none() {
        answer.errors.add_form(p.correct_card_refused_unconfirmed());
    }
    let can_write = can_correct(viewer);
    req.page_with_status(
        status,
        html! {
            <Layout
                req={req}
                viewer={Some(viewer)}
                title={p.correct_card_title()}
                head={html! { <meta name="robots" content="noindex"> }}
            >
                <CorrectCardPage p={p} id={id} card={&card} answer={&answer} can_write={can_write} />
            </Layout>
        },
    )
}

/// A correction changes stock and listings.
pub fn can_correct(viewer: &Viewer) -> bool {
    viewer.actor.can(MANAGE) && viewer.actor.can(LISTINGS_MANAGE)
}
