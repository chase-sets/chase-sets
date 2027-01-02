//! What a seller answers about their TCGplayer listings: the changes of
//! `channel-sku-links/api/route.ts`, with `answer`, `startOver`, `setIgnored` and `setFormAssertion` of its
//! `runtime.ts` and the statements of `read-model/store.ts`.
//!
//! Each names the revision it answers, so the same one again finds it changed. None has an event:
//! the links are the seller's own, and nobody else follows them.

use crate::{
    channel_skus::{self, PRINTING},
    column,
    mutations::{LOCK, text as bind},
    printings::Confirmation,
    review_looks::{self, Look, Seen},
};
use chase_sets_api_mounts::{Answer, Body, Call, Failed, coerce, rows};
use chase_sets_event_store::{Param, Pool, Row, Session, Type, now};
use chase_sets_inventory_channel_sku_rematch_runner::{
    editions::names_only_edition,
    links::{
        ASKED_FORM, Card, GRADED, ITEM, REFERENCES, REOPEN_FORMS, STATE_FORM, Written,
        printing_lock,
    },
    resolution::{Form, Resolution, Statement, resolve},
    selection::{Choice, Schema, choices_json, read_choices},
    vocabulary::{Facts, shared_printing},
};
use chase_sets_inventory_order_reservation_runner::stock::whole;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

const ALL_RAW: &str = "all-raw";
const MARKED: &str = "raw-except-marked";
pub const ASSERTIONS: [&str; 3] = [ALL_RAW, "some-graded", MARKED];

macro_rules! link {
    () => {
        "SELECT sku_id, state, reason, facts::text AS facts, catalog_item_id, dimension_id, \
            question_options::text AS question_options, seller_selection::text AS seller_selection, \
            seller_marked_slab, ignored, revision, listing->>'number' AS listing_number \
        FROM inventory_channel_sku_links WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = "
    };
}
pub const LINK: &str = concat!(link!(), "$2");
/// The same of several.
pub const LINKS: &str = concat!(link!(), "ANY($2::text[])");
const SCHEMA: &str = "SELECT product_schema::text AS product_schema FROM inventory_catalog_items WHERE catalog_item_id = $1";
/// `writeChannelSkuResolution` for an answer, or for one that is taken back with an earlier mark as a slab.
/// The facts of the link stay as they are.
pub const WRITE: &str = "UPDATE inventory_channel_sku_links SET \
        state = $4, reason = $5, catalog_item_id = $6, dimension_id = $7, \
        selected_options = $8::text::jsonb, product_id = $9, seller_selection = $10::text::jsonb, \
        question_options = $11::text::jsonb, form_evidence = $12::text::jsonb, raw_candidate = $13::text::jsonb, \
        seller_marked_slab = (seller_marked_slab AND NOT $16::boolean) OR $14::boolean, revision = revision + 1, \
        updated_at = $15::text::timestamptz \
    WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = $2 AND revision = $3";
/// `setChannelSkuLinkIgnored`. A listing included again under an answered statement is asked about
/// by itself.
pub const IGNORE: &str = "UPDATE inventory_channel_sku_links AS link SET \
        ignored = $4, \
        reason = CASE WHEN NOT $4 AND $6 AND link.reason = 'confirm-raw-listings' \
            THEN 'choose-form' ELSE link.reason END, \
        raw_candidate = CASE WHEN NOT $4 AND $6 AND link.reason = 'confirm-raw-listings' \
            THEN NULL ELSE link.raw_candidate END, \
        claim_generation = CASE WHEN NOT $4 AND $6 AND link.reason = 'confirm-raw-listings' \
            THEN link.claim_generation + 1 ELSE link.claim_generation END, \
        revision = link.revision + 1, updated_at = $5::text::timestamptz \
    WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.sku_id = $2 AND link.revision = $3";

const SAID: &str = "SELECT assertion, \
        to_char(asserted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS asserted_at, revision \
    FROM inventory_channel_sku_form_assertions WHERE account_id = $1 AND provider_key = 'tcgplayer'";
pub const SAY: &str = "UPDATE inventory_channel_sku_form_assertions \
    SET assertion = $2, asserted_at = CASE WHEN $2::text IS NULL THEN NULL ELSE $3::text::timestamptz END, \
        asserted_by = CASE WHEN $2::text IS NULL THEN NULL ELSE $4 END, revision = revision + 1, \
        updated_at = $3::text::timestamptz \
    WHERE account_id = $1 AND provider_key = 'tcgplayer' RETURNING revision";

pub const NEW_FENCES: &str = "INSERT INTO inventory_channel_sku_fences (account_id, provider_key, sku_id) \
    SELECT $1, 'tcgplayer', fence.sku_id FROM unnest($2::text[]) WITH ORDINALITY AS fence(sku_id, position) \
    ORDER BY fence.position ON CONFLICT (account_id, provider_key, sku_id) DO NOTHING";
pub const FENCES: &str = "SELECT sku_id FROM inventory_channel_sku_fences \
    WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[]) \
    ORDER BY length(sku_id), sku_id FOR UPDATE";
pub const HELD: &str = "SELECT sku_id, revision, ignored FROM inventory_channel_sku_links \
    WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[]) \
        AND state = 'needs-you' AND reason = 'confirm-raw-listings' \
    ORDER BY length(sku_id), sku_id FOR UPDATE";

/// Which links a statement decides: those that wait for it, those it matched, and those it matched
/// or asked about one by one.
const WAITING: &str = "state = 'needs-you' AND reason = 'confirm-raw-listings'";
const CONFIRMED: &str = "state = 'matched' AND form_evidence->>'source' = 'seller-confirmed-raw'";
const DECIDED: &str = "((state = 'matched' AND form_evidence->>'source' = 'seller-confirmed-raw') \
    OR (state = 'needs-you' AND reason = 'choose-form'))";

/// `mayBeSlabSql`: the seller marked it as a slab, or, unless they say that all are raw, stocks a graded
/// unit of its card.
macro_rules! may_be_slab {
    (all_raw) => {
        "link.seller_marked_slab"
    };
    () => {
        "(link.seller_marked_slab OR EXISTS (SELECT 1 FROM inventory_items AS graded_item \
            WHERE graded_item.account_id = link.account_id \
                AND graded_item.catalog_catalog_item_id = link.catalog_item_id \
                AND graded_item.graded_card IS NOT NULL AND graded_item.total_quantity > 0))"
    };
}
macro_rules! asked_alone {
    () => {
        "UPDATE inventory_channel_sku_links AS link SET \
            reason = 'choose-form', raw_candidate = NULL, \
            claim_generation = link.claim_generation + 1, revision = link.revision + 1, \
            updated_at = $3::text::timestamptz \
        WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.sku_id = ANY($2::text[]) \
            AND link.state = 'needs-you' AND link.reason = 'confirm-raw-listings' AND NOT link.ignored"
    };
}
/// What changed after the reviewer saw it.
pub const ASK_CHANGED: &str = asked_alone!();
/// What may be a slab by now, although a raw product was found for it.
pub const ASK_SLABS: &str = concat!(asked_alone!(), " AND ", may_be_slab!());
pub const ASK_MARKED: &str = concat!(asked_alone!(), " AND ", may_be_slab!(all_raw));
/// A listing becomes its raw product, or is matched again where none was found.
pub const PROMOTE: &str = "UPDATE inventory_channel_sku_links SET \
        state = CASE WHEN raw_candidate IS NULL THEN 'matching' ELSE 'matched' END, \
        reason = NULL, \
        product_id = raw_candidate->>'productId', \
        selected_options = COALESCE(raw_candidate->'selectedOptions', '[]'::jsonb), \
        form_evidence = CASE WHEN raw_candidate IS NULL THEN NULL ELSE jsonb_build_object( \
            'source', 'seller-confirmed-raw', 'assertion', $4::text, 'assertedAt', $3::text, \
            'dimensionId', dimension_id, 'optionIds', question_options) END, \
        catalog_item_id = CASE WHEN raw_candidate IS NULL THEN NULL ELSE catalog_item_id END, \
        dimension_id = NULL, question_options = '[]'::jsonb, raw_candidate = NULL, \
        attempts = CASE WHEN raw_candidate IS NULL THEN 0 ELSE attempts END, \
        next_attempt_at = CASE WHEN raw_candidate IS NULL THEN $3::text::timestamptz ELSE next_attempt_at END, \
        claim_generation = claim_generation + 1, revision = revision + 1, updated_at = $3::text::timestamptz \
    WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[]) \
        AND state = 'needs-you' AND reason = 'confirm-raw-listings' AND NOT ignored";
macro_rules! taken_back {
    () => {
        "UPDATE inventory_channel_sku_links AS link SET \
            state = 'needs-you', reason = 'choose-form', \
            dimension_id = link.form_evidence->>'dimensionId', question_options = link.form_evidence->'optionIds', \
            product_id = NULL, selected_options = '[]'::jsonb, raw_candidate = NULL, \
            claim_generation = link.claim_generation + 1, revision = link.revision + 1, \
            updated_at = $3::text::timestamptz \
        WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.sku_id = ANY($2::text[]) \
            AND link.state = 'matched' AND link.form_evidence->>'source' = 'seller-confirmed-raw' AND "
    };
}
/// Another raw statement: what may be a slab by now is no longer matched by it.
pub const TAKE_BACK: &str = concat!(taken_back!(), may_be_slab!());
pub const TAKE_BACK_MARKED: &str = concat!(taken_back!(), may_be_slab!(all_raw));
/// And the rest is matched by the new one.
pub const RENEW: &str = "UPDATE inventory_channel_sku_links SET \
        form_evidence = form_evidence || jsonb_build_object('assertion', $4::text, 'assertedAt', $3::text), \
        revision = revision + 1, updated_at = $3::text::timestamptz \
    WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[]) \
        AND state = 'matched' AND form_evidence->>'source' = 'seller-confirmed-raw'";
/// No raw statement any more: what it matched waits for the next one, and keeps its raw product.
pub const REOPEN: &str = "UPDATE inventory_channel_sku_links SET \
        state = 'needs-you', reason = 'confirm-raw-listings', \
        raw_candidate = jsonb_build_object('productId', product_id, 'selectedOptions', selected_options), \
        dimension_id = form_evidence->>'dimensionId', question_options = form_evidence->'optionIds', \
        product_id = NULL, selected_options = '[]'::jsonb, form_evidence = NULL, \
        claim_generation = claim_generation + 1, revision = revision + 1, updated_at = $3::text::timestamptz \
    WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[]) \
        AND state = 'matched' AND form_evidence->>'source' = 'seller-confirmed-raw'";
/// So does what was asked about by itself, unless it may be a slab.
pub const RETURN: &str = concat!(
    "UPDATE inventory_channel_sku_links AS link SET \
        reason = 'confirm-raw-listings', \
        claim_generation = link.claim_generation + 1, revision = link.revision + 1, \
        updated_at = $3::text::timestamptz \
    WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.sku_id = ANY($2::text[]) \
        AND link.state = 'needs-you' AND link.reason = 'choose-form' AND NOT ",
    may_be_slab!()
);

/// Why an answer is not taken: the code a screen has words for, and the reason beside it.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Why {
    /// The listing or the statement is no longer the one that was answered about.
    Changed,
    NotAsked,
    NotAllowed,
    /// Its reviewer was not shown all that it would say something about.
    Unseen,
    /// The card stands for another printing already, or may.
    AnotherPrinting,
    /// Another listing that may be the card is not read yet.
    StillMatching,
    /// There is stock of the card whose printing nobody knows.
    OtherStock,
}

impl Why {
    pub fn reason(self) -> &'static str {
        match self {
            Self::Changed => "changed",
            Self::NotAsked => "not-asked",
            Self::NotAllowed => "option-not-allowed",
            Self::Unseen => "unseen",
            Self::AnotherPrinting => "another-printing",
            Self::StillMatching => "still-matching",
            Self::OtherStock => "other-stock",
        }
    }

    fn answer(self) -> Answer {
        let code = match self {
            Self::Unseen => "channel_sku_unseen",
            // To ask again does not help, and a screen sees only the code.
            Self::AnotherPrinting => "channel_sku_another_printing",
            _ => channel_skus::REFUSED,
        };
        Answer::new(
            StatusCode::CONFLICT,
            json!({ "error": { "code": code }, "reason": self.reason() }),
        )
    }
}

type Told = Result<Value, Why>;

fn answered(told: Told) -> Answer {
    told.map_or_else(Why::answer, Answer::ok)
}

/// The fields of a body. None of one that is no JSON object.
pub async fn fields(body: Body) -> Result<Option<Map<String, Value>>, Answer> {
    let body = match body.read().await {
        Ok(body) => body,
        // One that is too large is told as such.
        Err(unread) if unread.status == StatusCode::PAYLOAD_TOO_LARGE => return Err(unread),
        Err(_) => return Ok(None),
    };
    Ok(match coerce::parse(&body) {
        Some(Value::Object(fields)) => Some(fields),
        _ => None,
    })
}

pub fn misread() -> Answer {
    Answer::refused(StatusCode::BAD_REQUEST, channel_skus::REFUSED, None)
}

/// One that can be read and says what nothing can be.
pub fn invalid() -> Answer {
    Answer::new(
        StatusCode::BAD_REQUEST,
        json!({ "error": { "code": channel_skus::REFUSED }, "reason": "invalid" }),
    )
}

pub fn parsed(json: &str) -> Result<Value, Failed> {
    serde_json::from_str(json).map_err(|_| rows::unread())
}

/// A transaction of a change. What it did is kept where it says so, a refusal included.
async fn done(
    db: &Pool,
    work: impl AsyncFnOnce(&mut Session) -> Result<Told, Failed>,
) -> Result<Answer, Failed> {
    let mut session = db.session().await?;
    session.begin().await?;
    let told = work(&mut session).await?;
    session.commit().await?;
    Ok(answered(told))
}

/// The seller's statement about the form of their listings.
struct Said {
    assertion: Option<String>,
    at: Option<String>,
    revision: i64,
}

impl Said {
    /// `lockChannelSkuFormAssertion`: held for the rest of the transaction.
    async fn hold(db: &mut Session, account: &str, how: &str) -> Result<Self, Failed> {
        db.execute(STATE_FORM, &[bind(&account)]).await?;
        let rows = db
            .query(&format!("{SAID} FOR {how}"), &[bind(&account)])
            .await?;
        let row = rows.first().ok_or_else(rows::unread)?;
        Ok(Self {
            assertion: column(row, "assertion")?,
            at: column(row, "asserted_at")?,
            revision: column(row, "revision")?,
        })
    }

    /// `sameAssertion`: revision 0 is a statement nobody made, whether it has a row or not.
    fn is(&self, revision: i64) -> bool {
        self.revision == revision
            || (revision == 0 && self.assertion.is_none() && self.revision == 1)
    }

    fn is_raw(&self) -> bool {
        self.assertion.as_deref().is_some_and(is_raw)
    }

    fn is_all_raw(&self) -> bool {
        self.assertion.as_deref() == Some(ALL_RAW)
    }
}

/// `isRawDefault`
fn is_raw(assertion: &str) -> bool {
    [ALL_RAW, MARKED].contains(&assertion)
}

/// `POST /channel-skus/tcgplayer/{skuId}/ignore`
pub async fn ignore(db: &Pool, call: Call, sku: &str) -> Result<Answer, Failed> {
    let account = call.signed_in()?.account_id.clone();
    let body = match fields(call.body).await {
        Ok(body) => body.unwrap_or_default(),
        Err(unread) => return Ok(unread),
    };
    let ignored = body.get("ignored").and_then(Value::as_bool);
    let revision = body.get("revision").filter(|revision| revision.is_number());
    let (Some(ignored), Some(revision)) = (ignored, revision) else {
        return Ok(misread());
    };
    let Some(revision) = whole(revision) else {
        return Ok(Why::Changed.answer());
    };
    done(db, async |db| {
        let said = Said::hold(db, &account, "SHARE").await?;
        let is_raw = said.is_raw();
        let at = now();
        let binds: [Param<'_>; 6] = [
            bind(&account),
            bind(&sku),
            (&revision, Type::INT8),
            (&ignored, Type::BOOL),
            bind(&at),
            (&is_raw, Type::BOOL),
        ];
        let written = db.execute(IGNORE, &binds).await?;
        if written != 1 {
            return Ok(Err(Why::Changed));
        }
        // A question of its form is answered by then, so it is matched again.
        let mut reopened = 0;
        if !ignored && said.is_all_raw() {
            let skus: &[&str] = &[sku];
            let binds = [bind(&account), (&skus, Type::TEXT_ARRAY), bind(&at)];
            reopened = i64::try_from(db.execute(REOPEN_FORMS, &binds).await?).unwrap_or_default();
        }
        let revision = revision + 1 + reopened;
        let told = json!({ "kind": "saved", "ignored": ignored, "revision": revision });
        Ok(Ok(told))
    })
    .await
}

/// `POST /channel-skus/tcgplayer/{skuId}/answer`
pub async fn answer(db: &Pool, call: Call, sku: &str) -> Result<Answer, Failed> {
    let account = call.signed_in()?.account_id.clone();
    let body = match fields(call.body).await {
        Ok(body) => body.unwrap_or_default(),
        Err(unread) => return Ok(unread),
    };
    let option = body.get("optionId").and_then(Value::as_str);
    let revision = body.get("revision").filter(|revision| revision.is_number());
    let (Some(option), Some(revision)) = (option, revision) else {
        return Ok(misread());
    };
    let Some(revision) = whole(revision) else {
        return Ok(Why::Changed.answer());
    };
    done(db, async |db| {
        let links = db.query(LINK, &[bind(&account), bind(&sku)]).await?;
        let asked = match Asked::read(links.first(), revision, option)? {
            Ok(asked) => asked,
            Err(why) => return Ok(Err(why)),
        };
        let became = choose(db, [&account, sku], asked, option, false).await?;
        let told = |state| json!({ "kind": "answered", "state": state, "revision": revision + 1 });
        Ok(became.map(told))
    })
    .await
}

/// `POST /channel-skus/tcgplayer/{skuId}/start-over`: takes back all that the seller answered about a
/// listing, a mark as a slab included, and decides it anew.
pub async fn start_over(db: &Pool, call: Call, sku: &str) -> Result<Answer, Failed> {
    let account = call.signed_in()?.account_id.clone();
    let body = match fields(call.body).await {
        Ok(body) => body.unwrap_or_default(),
        Err(unread) => return Ok(unread),
    };
    let Some(revision) = body.get("revision").filter(|revision| revision.is_number()) else {
        return Ok(misread());
    };
    let Some(revision) = whole(revision) else {
        return Ok(Why::Changed.answer());
    };
    done(db, async |db| {
        let links = db.query(LINK, &[bind(&account), bind(&sku)]).await?;
        let Some(row) = links.first() else {
            return Ok(Err(Why::Changed));
        };
        if column::<i64>(row, "revision")? != revision {
            return Ok(Err(Why::Changed));
        }
        let facts: Option<&str> = column(row, "facts")?;
        let answers = parsed(column(row, "seller_selection")?)?;
        let is_decided = column::<&str>(row, "state")? != "matching" && !column(row, "ignored")?;
        let has_answers = answers.as_array().is_some_and(|all| !all.is_empty());
        let Some(facts) = facts.filter(|_| is_decided && has_answers) else {
            return Ok(Err(Why::NotAsked));
        };
        let afresh = Afresh {
            revision,
            facts: Facts::read(&parsed(facts)?).ok_or_else(rows::unread)?,
            number: column(row, "listing_number")?,
            seller: Vec::new(),
            is_marked: false,
            marks_slab: false,
            forgets_slab: true,
            is_one_of_many: false,
        };
        let became = afresh.decide(db, [&account, sku]).await?;
        let told = |state| json!({ "kind": "answered", "state": state, "revision": revision + 1 });
        Ok(became.map(told))
    })
    .await
}

/// A listing as its question was asked.
pub struct Asked {
    revision: i64,
    dimension: String,
    /// What was chosen for it before, without this dimension.
    seller: Vec<Choice>,
    card: Option<String>,
    /// Whether the question is what form the card has.
    is_of_form: bool,
    is_marked: bool,
    facts: Facts,
    number: Option<String>,
}

impl Asked {
    /// The question an option answers, or why it answers none.
    pub fn read(
        row: Option<&Row>,
        revision: i64,
        option: &str,
    ) -> Result<Result<Self, Why>, Failed> {
        let Some(row) = row else {
            return Ok(Err(Why::Changed));
        };
        if column::<i64>(row, "revision")? != revision {
            return Ok(Err(Why::Changed));
        }
        let state: &str = column(row, "state")?;
        let dimension: Option<String> = column(row, "dimension_id")?;
        let dimension = dimension.filter(|dimension| state == "needs-you" && !dimension.is_empty());
        let facts: Option<&str> = column(row, "facts")?;
        let (Some(dimension), Some(facts)) = (dimension, facts) else {
            return Ok(Err(Why::NotAsked));
        };
        let options = parsed(column(row, "question_options")?)?;
        if !options
            .as_array()
            .is_some_and(|all| all.iter().any(|one| one == option))
        {
            return Ok(Err(Why::NotAllowed));
        }
        let reason: Option<&str> = column(row, "reason")?;
        let chosen = read_choices(&parsed(column(row, "seller_selection")?)?);
        let chosen = chosen.map_err(|_| rows::unread())?.into_iter();
        Ok(Ok(Self {
            revision,
            seller: chosen
                .filter(|choice| choice.dimension != dimension)
                .collect(),
            dimension,
            card: column(row, "catalog_item_id")?,
            is_of_form: reason
                .is_some_and(|why| ["confirm-raw-listings", "choose-form"].contains(&why)),
            is_marked: column(row, "seller_marked_slab")?,
            facts: Facts::read(&parsed(facts)?).ok_or_else(rows::unread)?,
            number: column(row, "listing_number")?,
        }))
    }
}

/// `answerQuestion`: the state a listing has with this option.
pub async fn choose(
    db: &mut Session,
    link: [&str; 2],
    mut asked: Asked,
    option: &str,
    is_one_of_many: bool,
) -> Result<Result<&'static str, Why>, Failed> {
    let mut marks_slab = false;
    // Which printing a listing has is no question of the card's own.
    if asked.dimension != PRINTING {
        let Some(code) = code(db, &asked, option).await? else {
            return Ok(Err(Why::NotAllowed));
        };
        marks_slab = asked.is_of_form && js::trim(&code).to_lowercase() != "raw";
    }
    asked.seller.push(Choice {
        dimension: asked.dimension.clone(),
        option: option.to_owned(),
    });
    let afresh = Afresh {
        revision: asked.revision,
        facts: asked.facts,
        number: asked.number,
        seller: asked.seller,
        is_marked: asked.is_marked,
        marks_slab,
        forgets_slab: false,
        is_one_of_many,
    };
    afresh.decide(db, link).await
}

/// A listing that is decided again, and what its seller answers about it from now on.
struct Afresh {
    revision: i64,
    facts: Facts,
    number: Option<String>,
    seller: Vec<Choice>,
    /// As a slab, before.
    is_marked: bool,
    marks_slab: bool,
    /// An earlier mark is taken back.
    forgets_slab: bool,
    is_one_of_many: bool,
}

impl Afresh {
    /// `resolveAndWrite`: the state the listing has now. What its link follows from is held until it is
    /// written, so none of it can change meanwhile.
    async fn decide(
        &self,
        db: &mut Session,
        [account, sku]: [&str; 2],
    ) -> Result<Result<&'static str, Why>, Failed> {
        let Self { facts, seller, .. } = self;
        // One that was confirmed earlier counts as well: Catalog can have moved the listing to another card since.
        let confirms = seller.iter().any(|one| one.dimension == PRINTING);
        let number = self.number.as_deref().filter(|number| !number.is_empty());
        let may_settle = names_only_edition(number, &facts.printing);

        let said = Said::hold(db, account, "SHARE").await?;
        let shared = shared_printing(&facts.printing);
        let binds = [bind(&facts.sku), bind(&facts.product), bind(&shared)];
        let rows = db.query(REFERENCES, &binds).await?;
        let row = rows.first().ok_or_else(rows::unread)?;
        let (exact, options) = (
            column::<Option<String>>(row, "exact_item")?,
            column::<Option<String>>(row, "exact_options")?,
        );
        let options = options.filter(|_| exact.is_some());
        let mapped: Option<String> = column(row, "product_item")?;
        let mut card = match exact.or_else(|| mapped.clone()) {
            None => None,
            Some(id) => {
                // Two printings never come onto one card at once, whichever host is asked.
                if confirms || may_settle {
                    db.execute(LOCK, &[bind(&printing_lock(account, &id))])
                        .await?;
                }
                let rows = db.query(ITEM, &[bind(&id)]).await?;
                let card = |row| -> Result<_, Failed> {
                    let card = Card {
                        id,
                        status: column(row, "status")?,
                        language: column(row, "language_code")?,
                        schema: column(row, "product_schema")?,
                        variant: column(row, "card_variant")?,
                        number: column(row, "card_number")?,
                        blueprint: column(row, "blueprint_id")?,
                    };
                    card.target(options.as_deref(), mapped)
                        .map_err(|_| rows::unread())
                };
                rows.first().map(card).transpose()?
            }
        };
        // A statement about every listing outweighs a graded copy in stock.
        let holds_graded = match card.as_ref().filter(|_| !said.is_all_raw()) {
            None => false,
            Some(card) => {
                let rows = db
                    .query(GRADED, &[bind(&account), bind(&card.item)])
                    .await?;
                column(rows.first().ok_or_else(rows::unread)?, "held")?
            }
        };
        let raw = said.assertion.filter(|assertion| is_raw(assertion));
        let form = Form {
            raw: raw.zip(said.at).map(|(assertion, asserted_at)| Statement {
                assertion,
                asserted_at,
            }),
            may_be_slab: holds_graded || self.is_marked || self.marks_slab,
        };
        let mut resolution = resolve(facts, card.as_ref(), seller, &form, number);
        let is_settled = matches!(
            resolution,
            Resolution::Matched {
                settled_by_card: true,
                ..
            }
        );
        let is_held = is_settled || confirms && !matches!(resolution, Resolution::Excluded(_));
        if let Some(card) = card.as_mut().filter(|_| is_held) {
            let confirmation = Confirmation {
                account,
                card: &card.item,
                number: card.number.as_deref(),
                sku,
                printing: &facts.printing,
                is_one_of_many: self.is_one_of_many,
            };
            if let Some(why) = confirmation.refusal(db).await? {
                if confirms {
                    return Ok(Err(why));
                }
                // Nobody confirmed what the card alone says, so the seller is asked.
                card.holds_other_printing = true;
                resolution = resolve(facts, Some(card), seller, &form, number);
            }
        }
        let answer = Written::of(resolution);
        let state = answer.state;
        let item = card.map(|card| card.item);
        let is_written = self.write(db, [account, sku], answer, item).await?;
        Ok(is_written.then_some(state).ok_or(Why::Changed))
    }

    async fn write(
        &self,
        db: &mut Session,
        [account, sku]: [&str; 2],
        answer: Written,
        item: Option<String>,
    ) -> Result<bool, Failed> {
        let (selected, options) = (answer.selected.to_string(), answer.options.to_string());
        let seller = choices_json(&self.seller).to_string();
        let evidence = answer.evidence.map(|evidence| evidence.to_string());
        let raw = answer.raw.map(|raw| raw.to_string());
        let at = now();
        let binds: [Param<'_>; 16] = [
            bind(&account),
            bind(&sku),
            (&self.revision, Type::INT8),
            bind(&answer.state),
            bind(&answer.reason),
            bind(&item),
            bind(&answer.dimension),
            bind(&selected),
            bind(&answer.product),
            bind(&seller),
            bind(&options),
            bind(&evidence),
            bind(&raw),
            (&self.marks_slab, Type::BOOL),
            bind(&at),
            (&self.forgets_slab, Type::BOOL),
        ];
        Ok(db.execute(WRITE, &binds).await? == 1)
    }
}

/// The code of the option that was chosen, where the card still allows it.
async fn code(db: &mut Session, asked: &Asked, option: &str) -> Result<Option<String>, Failed> {
    let Some(card) = asked.card.as_deref().filter(|card| !card.is_empty()) else {
        return Ok(None);
    };
    let rows = db.query(SCHEMA, &[bind(&card)]).await?;
    let schema = rows
        .first()
        .map(|row| column::<Option<&str>>(row, "product_schema"));
    let schema = schema.transpose()?.flatten().map(parsed).transpose()?;
    let schema = Schema::read(schema.as_ref()).map_err(|_| rows::unread())?;
    let dimension = schema
        .as_ref()
        .and_then(|schema| schema.dimension(&asked.dimension));
    let mut allowed = dimension
        .into_iter()
        .flat_map(|dimension| &dimension.allowed);
    Ok(allowed
        .find(|one| one.id == option)
        .map(|one| one.code.clone()))
}

/// `POST /channel-skus/tcgplayer/form`: the one answer for every listing, or none any more.
pub async fn say(db: &Pool, call: Call) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let body = match fields(call.body).await {
        Ok(body) => body.unwrap_or_default(),
        Err(unread) => return Ok(unread),
    };
    let assertion = match body.get("assertion") {
        Some(Value::Null) => Some(None),
        Some(Value::String(assertion)) => Some(Some(assertion.as_str())),
        _ => None,
    };
    let look = match body.get("look") {
        None | Some(Value::Null) => Some(None),
        Some(Value::String(look)) => Some(Some(look.as_str())),
        Some(_) => None,
    };
    let revision = body.get("revision").filter(|revision| revision.is_number());
    let (Some(assertion), Some(look), Some(revision)) = (assertion, look, revision) else {
        return Ok(misread());
    };
    let revision = whole(revision).filter(|revision| *revision >= 0);
    let is_known = assertion.is_none_or(|assertion| ASSERTIONS.contains(&assertion));
    let (Some(revision), true) = (revision, is_known) else {
        return Ok(invalid());
    };
    let saying = Saying {
        account: &caller.account_id,
        by: &caller.user_id,
        assertion,
        revision,
        // Anything else names no look.
        look: look.filter(|look| review_looks::is_look(look)),
        at: now(),
    };
    done(db, async |db| saying.make(db).await).await
}

struct Saying<'a> {
    account: &'a str,
    by: &'a str,
    assertion: Option<&'a str>,
    /// Of the statement it replaces.
    revision: i64,
    look: Option<&'a str>,
    at: String,
}

/// What a listing that waits becomes when its seller says that they are raw.
#[derive(Debug, Default, PartialEq)]
struct Parts {
    confirm: Vec<String>,
    /// Changed after its reviewer saw it.
    ask: Vec<String>,
    has_unseen: bool,
}

/// `partitionHeldChannelSkus`, of each listing its SKU, its revision and whether it is set aside.
/// Without what a reviewer saw, all of them are confirmed.
fn parts(held: impl IntoIterator<Item = (String, i64, bool)>, seen: Option<&Seen>) -> Parts {
    let mut parts = Parts::default();
    for (sku, revision, is_ignored) in held {
        if is_ignored {
            continue;
        }
        match seen.map(|seen| seen.get(&sku)) {
            None => parts.confirm.push(sku),
            Some(None) => parts.has_unseen = true,
            Some(Some(shown)) if *shown == revision => parts.confirm.push(sku),
            Some(Some(_)) => parts.ask.push(sku),
        }
    }
    parts
}

impl Saying<'_> {
    /// `setChannelSkuFormAssertion`
    async fn make(&self, db: &mut Session) -> Result<Told, Failed> {
        let account = self.account;
        let before = Said::hold(db, account, "UPDATE").await?;
        if !before.is(self.revision) {
            return Ok(Err(Why::Changed));
        }
        let mut look = None;
        if self.assertion == Some(MARKED) {
            look = match self.look {
                Some(id) => Look::named(db, account, id, &self.at).await?,
                None => None,
            };
            let is_theirs = |look: &Look| look.is_whole(self.by, before.revision);
            if !look.as_ref().is_some_and(is_theirs) {
                return Ok(Err(Why::Unseen));
            }
        }
        let (was_raw, is_raw) = (before.is_raw(), self.assertion.is_some_and(is_raw));
        let affected = match (was_raw, is_raw) {
            (false, false) => None,
            (false, true) => Some(WAITING),
            (true, true) => Some(CONFIRMED),
            (true, false) => Some(DECIDED),
        };
        // That answers the questions whether a listing is raw or a slab, too.
        let all_raw = self.assertion == Some(ALL_RAW);
        let skus = match affected {
            None => Vec::new(),
            Some(affected) => {
                let answered = if all_raw { ASKED_FORM } else { "false" };
                let sql = format!(
                    "SELECT sku_id FROM inventory_channel_sku_links \
                     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND ({affected} OR ({answered})) \
                     ORDER BY length(sku_id), sku_id"
                );
                let rows = db.query(&sql, &[bind(&account)]).await?;
                let skus = rows.iter().map(|row| column(row, "sku_id"));
                skus.collect::<Result<Vec<String>, _>>()?
            }
        };
        let of = |skus| -> [Param<'_>; 2] { [bind(&self.account), (skus, Type::TEXT_ARRAY)] };
        if !skus.is_empty() {
            db.execute(NEW_FENCES, &of(&skus)).await?;
            db.query(FENCES, &of(&skus)).await?;
        }
        let mut held = Parts::default();
        if !was_raw && is_raw {
            let rows = db.query(HELD, &of(&skus)).await?;
            let links = rows.iter().map(|row| {
                let revision = column(row, "revision")?;
                Ok((column(row, "sku_id")?, revision, column(row, "ignored")?))
            });
            let links = links.collect::<Result<Vec<_>, Failed>>()?;
            held = parts(links, look.as_ref().map(|look| &look.seen));
        }
        // Nothing has changed yet, and the look stays its reviewer's.
        if held.has_unseen {
            return Ok(Err(Why::Unseen));
        }
        if let Some(look) = &look {
            look.forget(db).await?;
        }
        let binds = [
            bind(&account),
            bind(&self.assertion),
            bind(&self.at),
            bind(&self.by),
        ];
        let rows = db.query(SAY, &binds).await?;
        let revision: i64 = column(rows.first().ok_or_else(rows::unread)?, "revision")?;

        let mut moved = 0;
        if !skus.is_empty() {
            let (slabs, taken_back) = match all_raw {
                true => (ASK_MARKED, TAKE_BACK_MARKED),
                false => (ASK_SLABS, TAKE_BACK),
            };
            let mut steps: Vec<(&str, &Vec<String>)> = match (was_raw, is_raw) {
                (false, _) => vec![
                    (ASK_CHANGED, &held.ask),
                    (slabs, &held.confirm),
                    (PROMOTE, &held.confirm),
                ],
                (true, true) => vec![(taken_back, &skus), (RENEW, &skus)],
                (true, false) => vec![(REOPEN, &skus), (RETURN, &skus)],
            };
            if all_raw {
                steps.push((REOPEN_FORMS, &skus));
            }
            for (sql, skus) in steps {
                let [account, skus] = of(skus);
                let mut binds = vec![account, skus, bind(&self.at)];
                if [PROMOTE, RENEW].contains(&sql) {
                    binds.push(bind(&self.assertion));
                }
                moved += db.execute(sql, &binds).await?;
            }
        }
        Ok(Ok(
            json!({ "kind": "saved", "revision": revision, "moved": moved }),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_rest_is_raw_only_where_it_was_shown() {
        let held = |links: &[(&str, i64, bool)]| {
            let links = links.iter().copied();
            let links =
                links.map(|(sku, revision, is_ignored)| (sku.to_owned(), revision, is_ignored));
            links.collect::<Vec<_>>()
        };
        let links = held(&[("1", 2, false), ("2", 5, false), ("3", 1, true)]);
        let seen = Seen::from([("1".to_owned(), 2), ("2".to_owned(), 4)]);
        let one = |sku: &str| vec![sku.to_owned()];
        assert_eq!(
            parts(links.clone(), Some(&seen)),
            Parts {
                confirm: one("1"),
                ask: one("2"),
                has_unseen: false,
            }
        );
        let all = parts(links.clone(), None);
        assert_eq!((all.confirm.len(), all.ask.len()), (2, 0));
        let unseen = parts(links, Some(&Seen::from([("1".to_owned(), 2)])));
        assert!(unseen.has_unseen);
        // One that is set aside is nothing to have missed.
        assert_eq!(
            parts(held(&[("3", 1, true)]), Some(&seen)),
            Parts::default()
        );
    }

    #[test]
    fn a_statement_is_told_by_its_revision() {
        let said = |assertion: Option<&str>, revision| Said {
            assertion: assertion.map(str::to_owned),
            at: None,
            revision,
        };
        for (statement, revision, is_it) in [
            (said(None, 1), 0, true),
            (said(None, 1), 1, true),
            (said(Some(ALL_RAW), 1), 0, false),
            (said(None, 2), 0, false),
            (said(None, 2), 2, true),
        ] {
            assert_eq!(statement.is(revision), is_it, "{revision}");
        }
        assert!(said(Some(MARKED), 1).is_raw() && said(Some(ALL_RAW), 1).is_raw());
        assert!(!said(Some("some-graded"), 1).is_raw() && !said(None, 1).is_raw());
    }

    #[test]
    fn a_refusal_has_a_code_a_screen_has_words_for() {
        for (why, code, reason) in [
            (Why::Changed, "channel_sku_refused", "changed"),
            (Why::NotAsked, "channel_sku_refused", "not-asked"),
            (Why::NotAllowed, "channel_sku_refused", "option-not-allowed"),
            (Why::Unseen, "channel_sku_unseen", "unseen"),
            (
                Why::AnotherPrinting,
                "channel_sku_another_printing",
                "another-printing",
            ),
        ] {
            let told = why.answer();
            assert_eq!(told.status, StatusCode::CONFLICT);
            assert_eq!(
                told.body,
                json!({ "error": { "code": code }, "reason": reason })
            );
        }
    }
}
