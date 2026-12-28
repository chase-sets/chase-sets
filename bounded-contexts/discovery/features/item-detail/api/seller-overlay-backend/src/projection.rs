//! Compose Discovery's owned, fixed SELECTs into the seller-overlay read port.

use std::{cmp::Ordering, future::Future};

use serde_json::{Map, Value};

use crate::{
    SellerOverlay, SellerOverlayRead, SellerOverlayReader,
    offer_matches::{
        AccountOfferMatchRow, InvalidOfferMatch, map_offer_matches, read_offer_matches,
    },
    seller_supply::{SellerSupplyReads, map_seller_supply},
};

pub struct BoundSelect<'a, const N: usize> {
    sql: &'static str,
    params: [&'a str; N],
}

impl<'a, const N: usize> BoundSelect<'a, N> {
    pub(crate) fn new(sql: &'static str, params: [&'a str; N]) -> Self {
        Self { sql, params }
    }

    pub fn sql(&self) -> &'static str {
        self.sql
    }

    pub fn params(&self) -> &[&'a str; N] {
        &self.params
    }
}

pub trait SellerOverlaySelects {
    type Error;

    fn rows<const N: usize>(
        &self,
        statement: BoundSelect<'_, N>,
    ) -> impl Future<Output = Result<Vec<Map<String, Value>>, Self::Error>>;
}

pub trait OfferCollation {
    /// Compare using the incumbent's localeCompare collation.
    fn compare_text(&self, left: &str, right: &str) -> Ordering;
}

impl<C: OfferCollation> OfferCollation for &C {
    fn compare_text(&self, left: &str, right: &str) -> Ordering {
        (*self).compare_text(left, right)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum ProjectionError<E> {
    Read(E),
    InvalidReferenceRow,
    InvalidOfferTimestamp,
    InvalidStockRow,
    InvalidOfferMatch(InvalidOfferMatch),
}

pub struct SellerOverlayProjection<S, C> {
    selects: S,
    collation: C,
}

impl<S, C> SellerOverlayProjection<S, C> {
    pub fn new(selects: S, collation: C) -> Self {
        Self { selects, collation }
    }
}

impl<S: SellerOverlaySelects, C: OfferCollation> SellerOverlayReader
    for SellerOverlayProjection<S, C>
{
    type Error = ProjectionError<S::Error>;

    async fn resolve_catalog_item_id(
        &self,
        reference: &str,
    ) -> Result<Option<String>, Self::Error> {
        // The overlay uses only the canonical identity, not the rest of the
        // public item-detail response or market summary.
        let statement = BoundSelect::new(include_str!("sql/item_reference.sql"), [reference]);
        let rows = self
            .selects
            .rows(statement)
            .await
            .map_err(ProjectionError::Read)?;
        rows.first()
            .map(|row| {
                row.get("catalog_item_id")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .ok_or(ProjectionError::InvalidReferenceRow)
            })
            .transpose()
    }

    async fn read_seller_overlay(
        &self,
        read: SellerOverlayRead<'_>,
    ) -> Result<SellerOverlay, Self::Error> {
        let offers = self
            .selects
            .rows(read_offer_matches(&read))
            .await
            .map_err(ProjectionError::Read)?;
        let supply = SellerSupplyReads::for_overlay(&read);
        let inventory = self
            .selects
            .rows(supply.inventory)
            .await
            .map_err(ProjectionError::Read)?;
        let stock = self
            .selects
            .rows(supply.stock_location)
            .await
            .map_err(ProjectionError::Read)?;
        let selected_listing = match supply.selected_listing {
            Some(statement) => self
                .selects
                .rows(statement)
                .await
                .map_err(ProjectionError::Read)?
                .into_iter()
                .next(),
            None => None,
        };

        // As in the incumbent, query failures cannot become empty collections.
        let stock_exists = stock
            .first()
            .map(|row| {
                row.get("exists")
                    .and_then(Value::as_bool)
                    .ok_or(ProjectionError::InvalidStockRow)
            })
            .transpose()?;
        let offers = offers
            .into_iter()
            .map(|mut fields| {
                // SQL supplies the epoch key; preserve created_at on the wire.
                // Date.parse has millisecond precision and refuses values
                // outside the ECMAScript Date range.
                const DATE_LIMIT_MS: i64 = 8_640_000_000_000_000;
                let created_at_millis = fields
                    .remove("rank_created_at_ms")
                    .and_then(|key| key.as_i64())
                    .filter(|ms| (-DATE_LIMIT_MS..=DATE_LIMIT_MS).contains(ms))
                    .ok_or(ProjectionError::InvalidOfferTimestamp)?;
                Ok(AccountOfferMatchRow {
                    fields,
                    created_at_millis,
                })
            })
            .collect::<Result<Vec<_>, _>>()?;
        let offers = map_offer_matches(offers, |left, right| {
            self.collation.compare_text(left, right)
        })
        .map_err(ProjectionError::InvalidOfferMatch)?;
        let supply = map_seller_supply(inventory, stock_exists, selected_listing);
        Ok(SellerOverlay {
            account_offer_matches: offers,
            seller_inventory_items: supply.inventory,
            has_listing_stock_location: supply.has_listing_stock_location,
            selected_seller_listing: supply.selected_listing,
        })
    }
}
