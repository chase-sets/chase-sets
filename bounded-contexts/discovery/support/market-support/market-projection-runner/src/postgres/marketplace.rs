//! Marketplace's listing, seller availability, offer, review, review scoring
//! and review hold facts.
use super::bind::{Bind, execute, field, first_text, part, query, stream_id, string};
use super::market::{
    emit_account_market_patches, emit_listing_patch, emit_offer_patch, emit_seller_listing_patches,
    refresh_feed_row, refresh_seller_feed_rows, remember_slug_redirect,
};
use crate::listing_json::{listing_json_object, listing_json_object_parameter};
use crate::{MARKETPLACE, MARKETPLACE_ORDER, scoring};
use chase_sets_discovery_projection_slugs::create_marketplace_slug;
use chase_sets_projection_runner::{
    Fact, Replay, js,
    postgres::{Error, Handler, Projection},
};
use serde_json::Value;

mod sql;
use sql::*;

const LISTING_STREAM_PREFIX: &str = "marketplace.listing-";

pub struct Marketplace {
    pub indexing: bool,
}

impl Projection for Marketplace {
    const REPLAY: Replay = MARKETPLACE;
    const ORDER: u32 = MARKETPLACE_ORDER;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let data = &row.payload;
        let recorded = || Bind::text(&row.recorded_at);
        let version = || Bind::int(row.version);
        match row.kind.as_str() {
            "marketplace.listing.created" => self.listing_created(handler, row).await,
            "marketplace.listing.price-updated" => {
                let listing = stream_id(row, LISTING_STREAM_PREFIX)?;
                let binds = [
                    Bind::text(listing),
                    Bind::value(field(data, "priceAmount")?)?,
                    Bind::value(field(data, "priceCurrencyCode")?)?,
                    version(),
                    Bind::value(field(data, "shippingAllowancePercentageBps")?)?,
                    recorded(),
                ];
                execute(handler, PRICE_UPDATED, &binds).await?;
                self.refresh_listing(handler, row, listing, "price").await
            }
            "marketplace.listing.quantity-cap-updated" => {
                let listing = stream_id(row, LISTING_STREAM_PREFIX)?;
                let limits = field(data, "purchaseLimits")?;
                let binds = [
                    Bind::text(listing),
                    Bind::value(field(data, "quantityCap")?)?,
                    Bind::value(field(data, "shippingAllowancePercentageBps")?)?,
                    // `purchaseLimits !== undefined`: a JSON null counts.
                    Bind::bool(limits.is_some()),
                    Bind::value(optional(limits, "maxUnitsPerOrder"))?,
                    Bind::value(optional(limits, "maxUnitsPerDay"))?,
                    Bind::value(optional(limits, "maxUnitsPerCustomerAccount"))?,
                    recorded(),
                ];
                execute(handler, QUANTITY_CAP_UPDATED, &binds).await?;
                self.refresh_listing(handler, row, listing, "availability")
                    .await
            }
            "marketplace.listing.purchase-limits-updated" => {
                let listing = stream_id(row, LISTING_STREAM_PREFIX)?;
                let limits = field(data, "purchaseLimits")?;
                let binds = [
                    Bind::value(field_of(limits, "maxUnitsPerOrder")?)?,
                    Bind::value(field_of(limits, "maxUnitsPerDay")?)?,
                    Bind::value(field_of(limits, "maxUnitsPerCustomerAccount")?)?,
                    recorded(),
                    Bind::text(listing),
                ];
                execute(handler, PURCHASE_LIMITS_UPDATED, &binds).await?;
                self.refresh_listing(handler, row, listing, "eligibility")
                    .await
            }
            "marketplace.listing.certification-number-set" => {
                let listing = stream_id(row, LISTING_STREAM_PREFIX)?;
                // A plain Error when it is not a non-empty string.
                let number = match field(data, "certificationNumber")? {
                    Some(Value::String(n)) if !n.is_empty() => n,
                    _ => return Err(Error::Handler),
                };
                let binds = [Bind::text(listing), Bind::text(number), recorded()];
                execute(handler, CERTIFICATION_NUMBER_SET, &binds).await?;
                emit_listing_patch(handler, row, listing).await
            }
            "marketplace.listing.published" => self.listing_status(handler, row, "active").await,
            "marketplace.listing.paused"
            | "marketplace.listing.auto-unlisted"
            | "marketplace.listing.operator-unlisted" => {
                self.listing_status(handler, row, "paused").await
            }
            "marketplace.listing.withdrawn" => self.listing_status(handler, row, "withdrawn").await,
            "marketplace.seller-listing-availability.disabled" => {
                let account = field(data, "accountId")?;
                let binds = [
                    Bind::value(account)?,
                    Bind::text("unavailable"),
                    Bind::value(field(data, "reasonCategory")?)?,
                    Bind::value(field(data, "availableAgainOn")?)?,
                    Bind::value(field(data, "availableAgainAt")?)?,
                    recorded(),
                ];
                self.availability(handler, row, account, &binds).await
            }
            "marketplace.seller-listing-availability.enabled" => {
                let account = field(data, "accountId")?;
                let binds = [
                    Bind::value(account)?,
                    Bind::text("available"),
                    Bind::Null,
                    Bind::Null,
                    Bind::Null,
                    recorded(),
                ];
                self.availability(handler, row, account, &binds).await
            }
            "marketplace.offer.submitted" => {
                let offer = field(data, "offerId")?;
                let options = match field(data, "selectedOptions")? {
                    Some(options @ Value::Array(_)) => js::stringify(options),
                    _ => "[]".to_owned(),
                };
                let binds = [
                    Bind::value(offer)?,
                    Bind::value(field(data, "buyerAccountId")?)?,
                    Bind::value(field(data, "catalogItemId")?)?,
                    Bind::value(field(data, "productId")?)?,
                    Bind::value(field(data, "itemTitle")?)?,
                    Bind::value(field(data, "itemSubtitle")?)?,
                    Bind::Text(options),
                    Bind::value(field(data, "productSummary")?)?,
                    Bind::value(field(data, "priceAmount")?)?,
                    Bind::value(field(data, "priceCurrencyCode")?)?,
                    version(),
                    Bind::value(field(data, "quantityRequested")?)?,
                    Bind::text("submitted"),
                    Bind::Null,
                    Bind::Null,
                    recorded(),
                    recorded(),
                ];
                execute(handler, OFFER_SUBMITTED, &binds).await?;
                offer_patch(handler, row, offer).await
            }
            "marketplace.offer.price-updated" => {
                let offer = field(data, "offerId")?;
                let binds = [
                    Bind::value(offer)?,
                    Bind::value(field(data, "priceAmount")?)?,
                    Bind::value(field(data, "priceCurrencyCode")?)?,
                    version(),
                    recorded(),
                ];
                if query(handler, OFFER_PRICE_UPDATED, &binds)
                    .await?
                    .is_empty()
                {
                    return Ok(());
                }
                offer_patch(handler, row, offer).await
            }
            "marketplace.offer.paused" => offer_lifecycle(handler, row, "paused").await,
            "marketplace.offer.resumed" => offer_lifecycle(handler, row, "submitted").await,
            "marketplace.offer.withdrawn" => offer_lifecycle(handler, row, "withdrawn").await,
            "marketplace.offer.accepted" => {
                let offer = field(data, "offerId")?;
                let seller = field(data, "sellerAccountId")?;
                let binds = [
                    Bind::value(offer)?,
                    Bind::value(seller)?,
                    Bind::value(field(data, "acceptedAt")?)?,
                    version(),
                ];
                if query(handler, OFFER_ACCEPTED, &binds).await?.is_empty() {
                    return Ok(());
                }
                let line = [Bind::value(seller)?, Bind::value(offer)?];
                execute(handler, ACCEPTED_SELL_LIST_LINE, &line).await?;
                offer_patch(handler, row, offer).await
            }
            "marketplace.review.submitted" => review_submitted(handler, row).await,
            "marketplace.review.updated" => {
                let at = field(data, "updatedAt")?;
                let binds = [
                    Bind::value(field(data, "rating")?)?,
                    Bind::value(field(data, "feedback")?)?,
                    Bind::value(at)?,
                    Bind::value(field(data, "reviewId")?)?,
                ];
                let subject = first_text(&query(handler, REVIEW_UPDATED, &binds).await?, 0)?;
                reputation(handler, row, subject, at).await
            }
            "marketplace.review.withdrawn" => {
                let at = field(data, "withdrawnAt")?;
                let binds = [
                    Bind::text("withdrawn"),
                    Bind::value(at)?,
                    Bind::value(field(data, "reviewId")?)?,
                ];
                let subject = first_text(&query(handler, REVIEW_WITHDRAWN, &binds).await?, 0)?;
                reputation(handler, row, subject, at).await
            }
            "marketplace.review.revealed" => {
                let at = field(data, "revealedAt")?;
                let binds = [Bind::value(field(data, "reviewId")?)?, Bind::value(at)?];
                let subject = first_text(&query(handler, REVIEW_REVEALED, &binds).await?, 0)?;
                reputation(handler, row, subject, at).await
            }
            "marketplace.review.feedback-redacted" => {
                let binds = [
                    Bind::value(field(data, "reviewId")?)?,
                    Bind::value(field(data, "redactedAt")?)?,
                ];
                execute(handler, FEEDBACK_REDACTED, &binds).await.map(drop)
            }
            "marketplace.review.reply-submitted" => {
                let binds = [
                    Bind::value(field(data, "reviewId")?)?,
                    Bind::value(field(data, "replyId")?)?,
                    Bind::value(field(data, "feedback")?)?,
                    Bind::value(field(data, "submittedAt")?)?,
                ];
                let subject = first_text(&query(handler, REPLY_SUBMITTED, &binds).await?, 0)?;
                reply_patches(handler, row, subject).await
            }
            "marketplace.review.reply-withdrawn" => {
                let binds = [
                    Bind::value(field(data, "reviewId")?)?,
                    Bind::value(field(data, "withdrawnAt")?)?,
                ];
                let subject = first_text(&query(handler, REPLY_WITHDRAWN, &binds).await?, 0)?;
                reply_patches(handler, row, subject).await
            }
            "marketplace.review-scoring.disposition-projected.v1" => {
                scoring_projected(handler, row).await
            }
            "marketplace.review-hold.placed"
            | "marketplace.review-hold.extended"
            | "marketplace.review-hold.reduced"
            | "marketplace.review-hold.released"
            | "marketplace.review-hold.terminal-recorded" => {
                let at = field(data, "lifecycleAt")?;
                let binds = [
                    Bind::value(field(data, "orderId")?)?,
                    Bind::value(field(data, "heldDirections")?)?,
                    Bind::value(at)?,
                ];
                let rows = query(handler, REVIEW_HOLD, &binds).await?;
                for subject in distinct_subjects(&rows)? {
                    refresh_reputation(handler, &subject, Bind::value(at)?).await?;
                    emit_account_market_patches(handler, row, &Bind::text(&subject)).await?;
                }
                Ok(())
            }
            _ => Err(Error::State),
        }
    }
}

/// `value?.key` on an optional payload object: undefined unless an object
/// carries the key.
fn optional<'v>(value: Option<&'v Value>, key: &str) -> Option<&'v Value> {
    value.and_then(Value::as_object).and_then(|o| o.get(key))
}

/// `value.key`: a TypeError on null or undefined.
fn field_of<'v>(value: Option<&'v Value>, key: &str) -> Result<Option<&'v Value>, Error> {
    match value {
        None => Err(Error::Handler),
        Some(value) => field(value, key),
    }
}

/// `emitOfferPatch(db, event, data.offerId)`, keyed `offer:${offerId}`.
async fn offer_patch(
    handler: &Handler<'_>,
    row: &Fact,
    offer: Option<&Value>,
) -> Result<(), Error> {
    let offer = string(offer)?;
    emit_offer_patch(handler, row, offer, &format!("offer:{offer}")).await
}

/// `projectOfferLifecycleStatus`.
async fn offer_lifecycle(handler: &Handler<'_>, row: &Fact, status: &str) -> Result<(), Error> {
    let offer = field(&row.payload, "offerId")?;
    let binds = [
        Bind::value(offer)?,
        Bind::text(status),
        Bind::int(row.version),
        Bind::text(&row.recorded_at),
    ];
    if query(handler, OFFER_LIFECYCLE, &binds).await?.is_empty() {
        return Ok(());
    }
    offer_patch(handler, row, offer).await
}

/// `refreshAccountReputation`.
async fn refresh_reputation(
    handler: &Handler<'_>,
    account: &str,
    updated_at: Bind,
) -> Result<(), Error> {
    execute(handler, REPUTATION, &[Bind::text(account), updated_at])
        .await
        .map(drop)
}

/// A review change's reputation refresh and patches, when the update
/// returned a subject (`typeof subjectAccountId === "string"`).
async fn reputation(
    handler: &Handler<'_>,
    row: &Fact,
    subject: Option<String>,
    at: Option<&Value>,
) -> Result<(), Error> {
    let Some(subject) = subject else {
        return Ok(());
    };
    refresh_reputation(handler, &subject, Bind::value(at)?).await?;
    emit_account_market_patches(handler, row, &Bind::text(&subject)).await
}

/// A reply's account patches when the update returned a non-empty subject.
async fn reply_patches(
    handler: &Handler<'_>,
    row: &Fact,
    subject: Option<String>,
) -> Result<(), Error> {
    match subject {
        Some(subject) if !subject.is_empty() => {
            emit_account_market_patches(handler, row, &Bind::text(&subject)).await
        }
        _ => Ok(()),
    }
}

/// `new Set(rows.map((row) => row.subject_account_id))`, in first-seen order.
/// The column is NOT NULL.
fn distinct_subjects(rows: &[tokio_postgres::Row]) -> Result<Vec<String>, Error> {
    let mut subjects: Vec<String> = Vec::new();
    for row in rows {
        let subject: String = row.try_get(0).map_err(|_| Error::State)?;
        if !subjects.contains(&subject) {
            subjects.push(subject);
        }
    }
    Ok(subjects)
}

async fn review_submitted(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    let data = &row.payload;
    // `normalizeMarketplaceReviewSubmittedScoring(event.data)` reads the
    // payload's fields; a null payload throws there.
    let snapshot = match data {
        Value::Object(record) => scoring::submitted(record),
        Value::Null => return Err(Error::Handler),
        _ => scoring::submitted(&serde_json::Map::new()),
    };
    let subject = field(data, "subjectAccountId")?;
    let submitted_at = field(data, "submittedAt")?;
    let binds = [
        Bind::value(field(data, "reviewId")?)?,
        Bind::value(field(data, "orderId")?)?,
        Bind::value(field(data, "authorAccountId")?)?,
        Bind::value(subject)?,
        Bind::value(field(data, "authorRole")?)?,
        Bind::value(field(data, "rating")?)?,
        Bind::value(field(data, "feedback")?)?,
        Bind::value(submitted_at)?,
        Bind::text(&snapshot.disposition),
        Bind::text(&snapshot.reason),
        Bind::text(&snapshot.policy_version),
        Bind::Text(js::stringify(&snapshot.source_fact_versions)),
        snapshot
            .operational_signal
            .as_deref()
            .map_or(Bind::Null, Bind::text),
    ];
    execute(handler, REVIEW_SUBMITTED, &binds).await?;
    // The account patches key their topics by the subject.
    let subject = string(subject)?;
    refresh_reputation(handler, subject, Bind::value(submitted_at)?).await?;
    emit_account_market_patches(handler, row, &Bind::text(subject)).await
}

async fn scoring_projected(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    let fact = scoring::fact(&row.payload).ok_or(Error::Handler)?;
    let (buyer, seller) = (&fact.buyer_to_seller, &fact.seller_to_buyer);
    let signal = buyer
        .operational_signal
        .as_deref()
        .or(seller.operational_signal.as_deref());
    let binds = [
        Bind::text(&fact.order_id),
        Bind::text(&buyer.disposition),
        Bind::text(&buyer.reason),
        Bind::text(&seller.disposition),
        Bind::text(&seller.reason),
        Bind::text(&buyer.policy_version),
        Bind::Text(js::stringify(&buyer.source_fact_versions)),
        signal.map_or(Bind::Null, Bind::text),
        Bind::int(row.version),
        Bind::text(&fact.projected_at),
    ];
    let rows = query(handler, SCORING_PROJECTED, &binds).await?;
    for subject in distinct_subjects(&rows)? {
        refresh_reputation(handler, &subject, Bind::text(&fact.projected_at)).await?;
        emit_account_market_patches(handler, row, &Bind::text(&subject)).await?;
    }
    Ok(())
}

impl Marketplace {
    /// `refreshGoogleShoppingListing`, then `emitListingPatch`.
    async fn refresh_listing(
        &self,
        handler: &mut Handler<'_>,
        row: &Fact,
        listing: &str,
        reason: &'static str,
    ) -> Result<(), Error> {
        refresh_feed_row(handler, row, listing, reason, self.indexing).await?;
        emit_listing_patch(handler, row, listing).await
    }

    /// `transitionStatus` on the stream's listing, then its visibility refresh.
    async fn listing_status(
        &self,
        handler: &mut Handler<'_>,
        row: &Fact,
        status: &str,
    ) -> Result<(), Error> {
        let listing = stream_id(row, LISTING_STREAM_PREFIX)?;
        let binds = [
            Bind::text(status),
            Bind::text(&row.recorded_at),
            Bind::text(listing),
        ];
        execute(handler, LISTING_STATUS, &binds).await?;
        self.refresh_listing(handler, row, listing, "visibility")
            .await
    }

    async fn availability(
        &self,
        handler: &mut Handler<'_>,
        row: &Fact,
        account: Option<&Value>,
        binds: &[Bind],
    ) -> Result<(), Error> {
        execute(handler, AVAILABILITY, binds).await?;
        let reason = "seller-availability";
        refresh_seller_feed_rows(handler, row, Bind::value(account)?, reason, self.indexing)
            .await?;
        emit_seller_listing_patches(handler, row, Bind::value(account)?).await
    }

    async fn listing_created(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let data = &row.payload;
        let listing = field(data, "listingId")?;
        let product = field(data, "productId")?;
        let catalog = field(data, "catalogItemId")?;
        let item = field(data, "inventoryItemId")?;
        // `createSlugBase` throws a TypeError on a non-string id.
        let listing_id = listing.and_then(Value::as_str).ok_or(Error::Handler)?;
        let product_id = product.and_then(Value::as_str).ok_or(Error::Handler)?;
        let parts = [
            part(field(data, "itemTitle")?)?,
            part(field(data, "itemSubtitle")?)?,
            part(field(data, "productSummary")?)?,
        ];
        let listing_slug = create_marketplace_slug(&parts, listing_id);
        let product_slug = create_marketplace_slug(&parts, product_id);
        // `listingJsonObject(snapshot) ?? load(...)`, bound as
        // `listingJsonObjectParameter`: the object's JSON text, or SQL NULL.
        let measures = match listing_json_object(field(data, "productMeasureSnapshot")?)
            .map_err(|_| Error::State)?
        {
            Some(snapshot) => Some(snapshot),
            None => {
                let binds = [Bind::value(catalog)?, Bind::value(product)?];
                let stored = first_text(&query(handler, PRODUCT_MEASURES, &binds).await?, 0)?;
                // The incumbent reads the jsonb value itself, so a stored JSON
                // text is parsed once more, as a listing column's would be.
                let stored = match stored {
                    Some(text) => {
                        Some(serde_json::from_str::<Value>(&text).map_err(|_| Error::State)?)
                    }
                    None => None,
                };
                listing_json_object(stored.as_ref()).map_err(|_| Error::State)?
            }
        };
        let measures = measures.map(|snapshot| js::stringify(&Value::Object(snapshot)));
        let current = query(handler, CURRENT_SLUGS, &[Bind::text(listing_id)]).await?;
        let current_listing_slug = first_text(&current, 0)?;
        let current_product_slug = first_text(&current, 1)?;
        let options = match field(data, "selectedOptions")? {
            Some(options @ Value::Array(_)) => options.clone(),
            _ => Value::Array(vec![]),
        };
        let graded =
            listing_json_object_parameter(field(data, "gradedCard")?).map_err(|_| Error::State)?;
        let limits = field(data, "purchaseLimits")?;
        let allowance = match field(data, "shippingAllowancePercentageBps")? {
            None | Some(Value::Null) => Bind::int(500),
            value => Bind::value(value)?,
        };
        let binds = [
            Bind::text(listing_id),
            Bind::text(&listing_slug),
            Bind::text(&product_slug),
            Bind::value(field(data, "accountId")?)?,
            Bind::value(item)?,
            Bind::value(catalog)?,
            Bind::text(product_id),
            Bind::value(field(data, "itemTitle")?)?,
            Bind::value(field(data, "itemSubtitle")?)?,
            Bind::json(Some(&options)),
            Bind::value(field(data, "productSummary")?)?,
            measures.as_deref().map_or(Bind::Null, Bind::text),
            graded.as_deref().map_or(Bind::Null, Bind::text),
            Bind::value(field(data, "storageLocationName")?)?,
            Bind::value(field(data, "shipFromCode")?)?,
            Bind::value(field(data, "priceAmount")?)?,
            Bind::value(field(data, "priceCurrencyCode")?)?,
            Bind::int(row.version),
            allowance,
            Bind::value(field(data, "quantityCap")?)?,
            Bind::value(optional(limits, "maxUnitsPerOrder"))?,
            Bind::value(optional(limits, "maxUnitsPerDay"))?,
            Bind::value(optional(limits, "maxUnitsPerCustomerAccount"))?,
            Bind::Null,
            Bind::Null,
            Bind::text("draft"),
            Bind::text(&row.recorded_at),
            Bind::text(&row.recorded_at),
        ];
        execute(handler, LISTING_CREATED, &binds).await?;
        // The recomputed listings are not patched here.
        query(handler, LISTING_SUPPLY, &[Bind::value(item)?]).await?;
        let at = &row.recorded_at;
        let listing_bind = Bind::text(listing_id);
        let product_bind = Bind::text(product_id);
        let previous = current_listing_slug.as_deref();
        remember_slug_redirect(
            handler,
            "listing",
            listing_bind,
            previous,
            &listing_slug,
            at,
        )
        .await?;
        let previous = current_product_slug.as_deref();
        remember_slug_redirect(
            handler,
            "product",
            product_bind,
            previous,
            &product_slug,
            at,
        )
        .await?;
        self.refresh_listing(handler, row, listing_id, "listing-created")
            .await
    }
}
